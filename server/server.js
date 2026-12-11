#!/usr/bin/env node
'use strict';
/*
 * Fast-charge bench - zero-dependency Node.js web server.
 *
 * Responsibilities:
 *   - serve the static web dashboard from ../web
 *   - expose the JSON API used by the page (and by external verifiers)
 *   - keep the cell state (N=80 shell concentration field) persisted to
 *     DATA_DIR/state.json so it survives process/container restarts
 *   - orchestrate the stateless C++ solver core for N=40 and N=80 shells
 *
 * The numerical core is entirely in C++ (../core/solver.cpp). This file only
 * does HTTP, persistence and grid orchestration.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = process.env.WEB_DIR || path.join(ROOT, 'web');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const CANON_N = 80;
const GRIDS = [40, 80];
const DEFAULTS = { Imax: 2.0, target: 0.8, lower: 0.02, upper: 0.9, x0: 0.1 };

function resolveCoreBin() {
    if (process.env.CORE_BIN && fs.existsSync(process.env.CORE_BIN)) return process.env.CORE_BIN;
    const candidates = [
        path.join(ROOT, 'core', 'solver'),
        path.join(ROOT, 'core', 'build', 'solver'),
    ];
    for (const c of candidates) if (fs.existsSync(c)) return c;
    return process.env.CORE_BIN || candidates[0];
}
const CORE_BIN = resolveCoreBin();
const CORE_AVAILABLE = fs.existsSync(CORE_BIN);

// ---------------------------------------------------------------------------
// Persistent cell state
// ---------------------------------------------------------------------------

function shellWeights(n) {
    const w = new Array(n);
    for (let i = 0; i < n; ++i) {
        const a = i / n, b = (i + 1) / n;
        w[i] = b * b * b - a * a * a;
    }
    return w;
}
const W80 = shellWeights(CANON_N);

function socOf(profile) {
    let s = 0;
    for (let i = 0; i < profile.length; ++i) s += W80[i] * profile[i];
    return s;
}

function freshState(x0 = DEFAULTS.x0) {
    const now = new Date().toISOString();
    return {
        version: 1,
        N: CANON_N,
        x0,
        profile: new Array(CANON_N).fill(x0),
        soc: x0,
        surface: x0,
        createdAt: now,
        updatedAt: now,
        log: [{ at: now, type: 'init', x0, note: 'initial uniform state' }],
    };
}

function loadState() {
    try {
        const raw = fs.readFileSync(STATE_FILE, 'utf8');
        const st = JSON.parse(raw);
        if (!st || !Array.isArray(st.profile) || st.profile.length !== CANON_N) {
            throw new Error('state profile must have ' + CANON_N + ' shells');
        }
        st.N = CANON_N;
        st.soc = socOf(st.profile);
        if (!Array.isArray(st.log)) st.log = [];
        return st;
    } catch (e) {
        if (e.code === 'ENOENT') {
            const st = freshState();
            saveStateSync(st);
            return st;
        }
        const backup = STATE_FILE + '.corrupt-' + Date.now();
        try { fs.copyFileSync(STATE_FILE, backup); } catch (_) { /* ignore */ }
        console.error('[state] unreadable state file (' + e.message + '); backup at ' + backup);
        const st = freshState();
        saveStateSync(st);
        return st;
    }
}

function saveStateSync(st) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STATE_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
}

let state = loadState();

// Serialise state-mutating requests so concurrent segment submissions cannot
// lose updates (read-modify-write of state.json).
let mutationChain = Promise.resolve();
function withStateLock(fn) {
    const run = mutationChain.then(() => fn());
    mutationChain = run.catch(() => { /* keep chain alive */ });
    return run;
}

function publicState() {
    return {
        version: state.version,
        N: state.N,
        x0: state.x0,
        profile: state.profile.slice(),
        soc: state.soc,
        surface: state.surface,
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
        log: state.log.slice(-100),
        window: [DEFAULTS.lower, DEFAULTS.upper],
        grids: GRIDS,
        defaults: DEFAULTS,
        persistedFile: STATE_FILE,
    };
}

function appendLog(entry) {
    state.log.push(Object.assign({ at: new Date().toISOString() }, entry));
    if (state.log.length > 200) state.log = state.log.slice(-200);
    state.updatedAt = new Date().toISOString();
}

// ---------------------------------------------------------------------------
// C++ core process wrapper (stateless JSON protocol)
// ---------------------------------------------------------------------------

function callCore(reqObj) {
    return new Promise((resolve, reject) => {
        if (!CORE_AVAILABLE) {
            reject(new Error('C++ solver binary not found at ' + CORE_BIN +
                ' (build it with `make -C core` or set CORE_BIN)'));
            return;
        }
        let child;
        try {
            child = spawn(CORE_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (e) { reject(e); return; }
        let out = '', err = '';
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
            reject(new Error('solver core timeout (30s)'));
        }, 30000);
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { err += d.toString('utf8'); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (!out.trim()) {
                reject(new Error('solver core produced no JSON (exit ' + code + '): ' + err.slice(0, 300)));
                return;
            }
            try {
                resolve(JSON.parse(out));
            } catch (e) {
                reject(new Error('solver core returned invalid JSON: ' + out.slice(0, 400)));
            }
        });
        child.stdin.write(JSON.stringify(reqObj));
        child.stdin.end();
    });
}

async function computeBothGrids(spec) {
    // spec: {source:{type:'state'} | {x0} | {profile}, Imax, target, lower, upper}
    const base = {
        cmd: spec.cmd || 'plan',
        Imax: spec.Imax,
        target: spec.target,
        lower: spec.lower,
        upper: spec.upper,
    };
    const calls = GRIDS.map((N) => {
        const req = Object.assign({ N }, base);
        if (spec.source.type === 'profile') req.profile = spec.source.profile;
        else if (spec.source.type === 'x0') req.x0 = spec.source.x0;
        else req.profile = state.profile.slice(); // canonical N=80; core resamples for N=40
        return callCore(req).then((r) => ({ N, r }));
    });
    const results = await Promise.all(calls);
    const byN = {};
    for (const { N, r } of results) byN[N] = r;
    return { grid40: byN[40], grid80: byN[80] };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', (chunk) => {
            data += chunk;
            if (data.length > 8 * 1024 * 1024) {
                reject(new Error('request body too large'));
                req.destroy();
            }
        });
        req.on('end', () => {
            if (!data.trim()) return resolve({});
            try { resolve(JSON.parse(data)); }
            catch (e) { reject(new Error('invalid JSON body: ' + e.message)); }
        });
        req.on('error', reject);
    });
}

function num(v, def) {
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlPath) {
    let rel = urlPath;
    if (rel === '/') rel = '/index.html';
    const filePath = path.normalize(path.join(WEB_DIR, rel));
    if (!filePath.startsWith(WEB_DIR + path.sep) && filePath !== WEB_DIR) {
        res.writeHead(403); res.end('Forbidden'); return;
    }
    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found: ' + urlPath);
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
        });
        res.end(data);
    });
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
    const p = url.pathname;

    if (req.method === 'GET' && (p === '/api/health' || p === '/api/healthz')) {
        return sendJson(res, 200, {
            ok: true,
            service: 'fast-charge-bench',
            core: { bin: CORE_BIN, available: CORE_AVAILABLE, language: 'C++17' },
            grids: GRIDS,
            canonicalGrid: CANON_N,
            defaults: DEFAULTS,
            stateFile: STATE_FILE,
            stateExists: fs.existsSync(STATE_FILE),
            uptimeSec: Math.round(process.uptime()),
        });
    }

    if (req.method === 'GET' && (p === '/api/state' || p === '/api/cell')) {
        return sendJson(res, 200, { ok: true, state: publicState() });
    }

    // POST /api/reset  {x0}
    if (req.method === 'POST' && (p === '/api/reset' || p === '/api/reset-cell' || p === '/api/cell/reset')) {
        const body = await readBody(req);
        const x0 = num(body.x0 ?? body.initial ?? body.x, DEFAULTS.x0);
        if (!Number.isFinite(x0) || x0 < 0 || x0 > 1)
            return sendJson(res, 400, { ok: false, error: 'x0 must be a number in [0,1]' });
        const result = await withStateLock(() => {
            state = freshState(x0);
            appendLog({ type: 'reset', x0 });
            saveStateSync(state);
            return { ok: true, state: publicState() };
        });
        return sendJson(res, 200, result);
    }

    // POST /api/segment  {I, tau}  (aliases: current/rate, duration/time)
    if (req.method === 'POST' && (p === '/api/segment' || p === '/api/submit-segment' || p === '/api/segments')) {
        const body = await readBody(req);
        const I = num(body.I ?? body.current ?? body.rate ?? body.C, NaN);
        const tau = num(body.tau ?? body.duration ?? body.time ?? body.t, NaN);
        const lower = num(body.lower, DEFAULTS.lower);
        const upper = num(body.upper, DEFAULTS.upper);
        if (!Number.isFinite(I) || !Number.isFinite(tau) || tau <= 0)
            return sendJson(res, 400, { ok: false, error: 'segment requires finite I (C-rate) and tau > 0 (hours)' });
        if (!(lower < upper) || lower < 0 || upper > 1)
            return sendJson(res, 400, { ok: false, error: 'invalid surface window [lower, upper]' });

        const before = publicState();
        // Run the segment on both grids from the canonical N=80 field; the
        // core conservatively projects it for the N=40 display grid. The
        // fine N=80 verdict is authoritative for acceptance and persistence.
        const r80 = await callCore({ cmd: 'segment', N: 80, profile: state.profile.slice(), I, tau, lower, upper });
        const r40 = await callCore({ cmd: 'segment', N: 40, profile: state.profile.slice(), I, tau, lower, upper });

        if (!r80.ok)
            return sendJson(res, 502, { ok: false, error: 'core failure: ' + (r80.error || 'unknown'), grid80: r80 });

        if (!r80.accepted) {
            // Rejection: state must remain byte-for-byte the same logical state.
            return sendJson(res, 200, {
                ok: false,
                rejected: true,
                accepted: false,
                reason: r80.reason,
                message: '段 (' + I + 'C, ' + tau + 'h) 途中表面浓度越出 [' + lower + ', ' + upper + ']，已拒收，状态不变。',
                request: { I, tau, lower, upper },
                grid40: r40,
                grid80: r80,
                state: before,
            });
        }

        const persisted = await withStateLock(() => {
            state.profile = r80.profile;
            state.N = CANON_N;
            state.soc = r80.socAfter;
            state.surface = r80.surfaceEnd;
            appendLog({
                type: 'segment', I, tau, accepted: true,
                socBefore: r80.socBefore, socAfter: r80.socAfter,
                charge: r80.charge, balanceErr: r80.balanceErr,
                surfaceMin: r80.surfaceMin, surfaceMax: r80.surfaceMax,
                surfaceEnd: r80.surfaceEnd,
            });
            saveStateSync(state);
            return publicState();
        });

        return sendJson(res, 200, {
            ok: true,
            accepted: true,
            request: { I, tau, lower, upper },
            balanceErr: r80.balanceErr,
            state: persisted,
            grid40: r40,
            grid80: r80,
        });
    }

    // POST /api/plan  {x0? | profile?, Imax, target, lower, upper}
    if (req.method === 'POST' && (p === '/api/plan' || p === '/api/charge-plan' || p === '/api/calculate' || p === '/api/plan-charge')) {
        const body = await readBody(req);
        return handlePlanBody(body, res);
    }

    // GET /api/plan?x0=0.1&Imax=2&target=0.8  (from persisted state when x0 absent)
    if (req.method === 'GET' && (p === '/api/plan' || p === '/api/charge-plan')) {
        const q = url.searchParams;
        const body = {
            Imax: num(q.get('Imax') ?? q.get('imax'), DEFAULTS.Imax),
            target: num(q.get('target'), DEFAULTS.target),
            lower: num(q.get('lower'), DEFAULTS.lower),
            upper: num(q.get('upper'), DEFAULTS.upper),
        };
        const x0 = q.get('x0');
        if (x0 !== null && x0 !== '') body.x0 = num(x0, DEFAULTS.x0);
        return handlePlanBody(body, res);
    }

    if (p.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: 'unknown API route: ' + p });
    }
    serveStatic(req, res, p);
}

async function handlePlanBody(body, res) {
    const Imax = num(body.Imax ?? body.imax ?? body.maxRate ?? body.rateCap, DEFAULTS.Imax);
    const target = num(body.target ?? body.targetSoc, DEFAULTS.target);
    const lower = num(body.lower, DEFAULTS.lower);
    const upper = num(body.upper, DEFAULTS.upper);
    if (!Number.isFinite(Imax) || Imax <= 0) return sendJson(res, 400, { ok: false, error: 'Imax must be > 0' });
    if (!Number.isFinite(target) || target <= 0 || target > 1) return sendJson(res, 400, { ok: false, error: 'target must be in (0,1]' });
    if (!(lower < upper) || lower < 0 || upper > 1) return sendJson(res, 400, { ok: false, error: 'invalid surface window' });

    let source;
    if (body.profile && Array.isArray(body.profile)) {
        source = { type: 'profile', profile: body.profile.map(Number) };
    } else if (body.x0 !== undefined && body.x0 !== null && body.x0 !== '') {
        const x0 = Number(body.x0);
        if (!Number.isFinite(x0) || x0 < 0 || x0 > 1)
            return sendJson(res, 400, { ok: false, error: 'x0 must be in [0,1]' });
        source = { type: 'x0', x0 };
    } else {
        source = { type: 'state' };
    }

    let grids;
    try {
        grids = await computeBothGrids({ cmd: 'plan', source, Imax, target, lower, upper });
    } catch (e) {
        return sendJson(res, 502, { ok: false, error: e.message });
    }
    const g40 = grids.grid40, g80 = grids.grid80;
    if (!g80.ok) return sendJson(res, 502, { ok: false, error: 'core plan failure: ' + (g80.error || ''), grid80: g80 });

    // Trial calculation never mutates the persisted state.
    return sendJson(res, 200, {
        ok: true,
        authoritative: '80',
        source: source.type,
        params: { Imax, target, lower, upper },
        result: summarizePlan(g80),
        grid40: g40,
        grid80: g80,
        state: publicState(),
    });
}

function summarizePlan(g) {
    return {
        N: g.N,
        total_h: g.total,
        switch_h: g.switchTime === null || g.switchTime === undefined ? null : g.switchTime,
        final_rate_c: g.finalI,
        soc_end: g.socEnd,
        soc_at_switch: g.socAtSwitch,
        had_hold: g.hadHold,
        traj: g.traj,
    };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    Promise.resolve()
        .then(() => handleApi(req, res, url))
        .catch((e) => {
            console.error('[server] handler error:', e);
            if (!res.headersSent) {
                const msg = String((e && e.message) || e);
                if (/invalid JSON body/i.test(msg)) return sendJson(res, 400, { ok: false, error: msg });
                if (/body too large/i.test(msg)) return sendJson(res, 413, { ok: false, error: msg });
                return sendJson(res, 500, { ok: false, error: msg });
            }
            try { res.end(); } catch (_) { /* ignore */ }
        });
});

server.on('clientError', (err, socket) => {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (_) { /* ignore */ }
});

server.listen(PORT, HOST, () => {
    console.log('==============================================================');
    console.log(' Fast-charge bench listening on http://' + HOST + ':' + PORT);
    console.log(' web root : ' + WEB_DIR);
    console.log(' data dir : ' + DATA_DIR + ' (state.json persists across restarts)');
    console.log(' C++ core : ' + CORE_BIN + (CORE_AVAILABLE ? ' [found]' : ' [MISSING]'));
    console.log(' grids    : ' + GRIDS.join(' / ') + ' shells (fine N=80 authoritative)');
    console.log('==============================================================');
});

function shutdown(sig) {
    console.log('\n[server] received ' + sig + ', shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
