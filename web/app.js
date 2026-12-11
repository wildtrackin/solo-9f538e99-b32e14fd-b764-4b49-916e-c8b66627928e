/* Fast-charge bench dashboard - vanilla JS, no dependencies. */
'use strict';

const $ = (id) => document.getElementById(id);

const TOL = { total: 0.002, switch: 0.002, finalI: 0.01, balance: 1e-9 };
const EXPECT = { c1: { total: 0.446, sw: 0.271, i: 0.50 }, c2: { total: 0.282 }, c3: { total: 0.296 } };

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
async function api(path, opts = {}) {
    const res = await fetch(path, {
        method: opts.method || 'GET',
        headers: { 'Content-Type': 'application/json' },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* non-json */ }
    if (!res.ok && data && data.error) throw new Error(data.error);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return data;
}

function fmt(v, d = 3) {
    if (v === null || v === undefined || Number.isNaN(v)) return '–';
    return Number(v).toFixed(d);
}
function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function hhmmss(iso) {
    try { return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }); }
    catch (_) { return ''; }
}

// ---------------------------------------------------------------------------
// Canvas chart helpers
// ---------------------------------------------------------------------------
function setupCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || cv.width;
    const h = cv.clientHeight || cv.height;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
}

function niceTicks(min, max, n = 4) {
    if (min === max) { min -= 1; max += 1; }
    const span = max - min;
    const step0 = span / n;
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const norm = step0 / mag;
    const step = (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag;
    const lo = Math.ceil(min / step) * step;
    const ticks = [];
    for (let v = lo; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toFixed(12)));
    return { ticks, step };
}

function drawChart(cv, cfg) {
    if (!cv) return;
    const { ctx, w, h } = setupCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    const compact = !!cfg.compact;
    const hasRight = (cfg.series || []).some((s) => s.axis === 'right');
    const M = compact ? { l: 36, r: hasRight ? 34 : 8, t: 8, b: 18 }
                      : { l: 50, r: hasRight ? 50 : 14, t: 14, b: 30 };
    const pw = w - M.l - M.r, ph = h - M.t - M.b;

    const allX = [];
    const allY = [];
    const allY2 = [];
    for (const s of cfg.series || []) {
        for (const [x, y] of s.points) {
            allX.push(x);
            (s.axis === 'right' ? allY2 : allY).push(y);
        }
    }
    for (const hl of cfg.hlines || []) allY.push(hl.y);
    let xMin = cfg.xMin ?? (allX.length ? Math.min(...allX) : 0);
    let xMax = cfg.xMax ?? (allX.length ? Math.max(...allX) : 1);
    if (xMax === xMin) xMax = xMin + 1;
    let yMin = cfg.yMin ?? (allY.length ? Math.min(...allY) : 0);
    let yMax = cfg.yMax ?? (allY.length ? Math.max(...allY) : 1);
    if (cfg.yLock0) yMin = Math.min(yMin, 0);
    if (yMax === yMin) { yMax += 1; yMin -= 1; }
    if (!cfg.yMin && !cfg.yMax) {
        const pad = (yMax - yMin) * 0.08; yMin -= pad; yMax += pad;
    }
    let y2Min = cfg.y2Min ?? (allY2.length ? Math.min(...allY2) : 0);
    let y2Max = cfg.y2Max ?? (allY2.length ? Math.max(...allY2) : 1);
    if (y2Max === y2Min) y2Max = y2Min + 1;
    if (!cfg.y2Min && !cfg.y2Max && allY2.length) { const p = (y2Max - y2Min) * 0.1; y2Min -= p; y2Max += p; }

    const X = (x) => M.l + (x - xMin) / (xMax - xMin) * pw;
    const Y = (y) => M.t + ph - (y - yMin) / (yMax - yMin) * ph;
    const Y2 = (y) => M.t + ph - (y - y2Min) / (y2Max - y2Min) * ph;

    // plot clip
    ctx.save();
    ctx.beginPath(); ctx.rect(M.l, M.t, pw, ph); ctx.clip();

    // phase shading
    for (const sh of cfg.shades || []) {
        ctx.fillStyle = sh.color;
        const x1 = X(Math.max(sh.from, xMin)), x2 = X(Math.min(sh.to, xMax));
        if (x2 > x1) ctx.fillRect(x1, M.t, x2 - x1, ph);
    }

    // grid + left ticks
    const yt = niceTicks(yMin, yMax, compact ? 3 : 4);
    ctx.font = `${compact ? 9 : 10.5}px ui-monospace, Menlo, monospace`;
    ctx.textBaseline = 'middle';
    for (const tv of yt.ticks) {
        const yy = Y(tv);
        ctx.strokeStyle = '#eef2f7'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(M.l, yy); ctx.lineTo(M.l + pw, yy); ctx.stroke();
        ctx.fillStyle = '#8294ab'; ctx.textAlign = 'right';
        ctx.fillText(cfg.yFmt ? cfg.yFmt(tv) : tv.toFixed(2), M.l - 6, yy);
    }
    // right ticks
    if (hasRight) {
        const y2t = niceTicks(y2Min, y2Max, 3);
        for (const tv of y2t.ticks) {
            const yy = Y2(tv);
            ctx.fillStyle = '#a78bfa'; ctx.textAlign = 'left';
            ctx.fillText(cfg.y2Fmt ? cfg.y2Fmt(tv) : tv.toFixed(1), M.l + pw + 6, yy);
        }
    }
    // x ticks
    const xt = niceTicks(xMin, xMax, compact ? 3 : 5);
    ctx.textBaseline = 'top'; ctx.textAlign = 'center';
    for (const tv of xt.ticks) {
        const xx = X(tv);
        ctx.strokeStyle = '#eef2f7';
        ctx.beginPath(); ctx.moveTo(xx, M.t); ctx.lineTo(xx, M.t + ph); ctx.stroke();
        ctx.fillStyle = '#8294ab';
        ctx.fillText(cfg.xFmt ? cfg.xFmt(tv) : tv.toFixed(2), xx, M.t + ph + 5);
    }

    // horizontal reference lines
    for (const hl of cfg.hlines || []) {
        const yy = Y(hl.y);
        ctx.strokeStyle = hl.color || '#94a3b8';
        ctx.lineWidth = hl.width || 1.4;
        ctx.setLineDash(hl.dash ? [5, 4] : []);
        ctx.beginPath(); ctx.moveTo(M.l, yy); ctx.lineTo(M.l + pw, yy); ctx.stroke();
        ctx.setLineDash([]);
        if (hl.label && !compact) {
            ctx.fillStyle = hl.color || '#94a3b8'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
            ctx.font = '10.5px sans-serif';
            ctx.fillText(hl.label, M.l + 6, yy - 2);
        }
    }
    // vertical markers
    for (const vl of cfg.vlines || []) {
        const xx = X(vl.x);
        ctx.strokeStyle = vl.color || '#7c3aed'; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(xx, M.t); ctx.lineTo(xx, M.t + ph); ctx.stroke();
        ctx.setLineDash([]);
        if (vl.label) {
            ctx.fillStyle = vl.color || '#7c3aed'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
            ctx.font = 'bold 10px sans-serif';
            ctx.fillText(vl.label, xx, M.t + 2);
        }
    }

    // series
    for (const s of cfg.series || []) {
        if (!s.points.length) continue;
        const yMap = s.axis === 'right' ? Y2 : Y;
        if (s.fill) {
            ctx.beginPath();
            s.points.forEach(([x, y], i) => { const px = X(x), py = yMap(y); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
            const lastX = X(s.points[s.points.length - 1][0]);
            const firstX = X(s.points[0][0]);
            ctx.lineTo(lastX, Y(cfg.yBaseline ?? yMin)); ctx.lineTo(firstX, Y(cfg.yBaseline ?? yMin));
            ctx.closePath(); ctx.fillStyle = s.fill; ctx.fill();
        }
        ctx.beginPath();
        s.points.forEach(([x, y], i) => { const px = X(x), py = yMap(y); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
        ctx.strokeStyle = s.color; ctx.lineWidth = s.width || 2;
        ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        ctx.setLineDash(s.dash ? [5, 4] : []);
        ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.restore();

    // axis titles
    if (cfg.xLabel && !compact) {
        ctx.fillStyle = '#4a5a72'; ctx.font = '11.5px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillText(cfg.xLabel, M.l + pw / 2, h - 1);
    }
    if (cfg.yLabel && !compact) {
        ctx.save();
        ctx.fillStyle = '#4a5a72'; ctx.font = '11.5px sans-serif'; ctx.textAlign = 'center';
        ctx.translate(12, M.t + ph / 2); ctx.rotate(-Math.PI / 2);
        ctx.fillText(cfg.yLabel, 0, 0); ctx.restore();
    }
}

function drawGauge(cv, frac) {
    const { ctx, w, h } = setupCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 9;
    ctx.lineWidth = 12; ctx.lineCap = 'round';
    ctx.strokeStyle = '#e4ecf5';
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    const f = Math.max(0, Math.min(1, frac));
    if (f > 0) {
        const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
        grad.addColorStop(0, '#0e94b8'); grad.addColorStop(1, '#1d4ed8');
        ctx.strokeStyle = grad;
        ctx.beginPath(); ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * f); ctx.stroke();
    }
    // 0.9 tick marker
    const a = -Math.PI / 2 + Math.PI * 2 * 0.9;
    ctx.strokeStyle = '#b91c1c'; ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * (r - 8), cy + Math.sin(a) * (r - 8));
    ctx.lineTo(cx + Math.cos(a) * (r + 8), cy + Math.sin(a) * (r + 8));
    ctx.stroke();
}

// ---------------------------------------------------------------------------
// State rendering
// ---------------------------------------------------------------------------
function renderState(st) {
    $('soc-value').textContent = fmt(st.soc, 3);
    $('state-x0').textContent = fmt(st.x0, 2);
    $('state-surface').textContent = fmt(st.surface, 3);
    $('state-tag').textContent = 'N=' + st.N + ' 细档';
    drawGauge($('soc-gauge'), st.soc);

    const prof = st.profile || [];
    const pts = prof.map((x, i) => [(i + 0.5) / prof.length, x]);
    drawChart($('profile-chart'), {
        series: [{ points: pts, color: '#0b6e8f', width: 2.2, fill: 'rgba(14,148,184,0.12)' }],
        hlines: [
            { y: 0.9, color: '#b91c1c', dash: true, label: '析锂上限 0.9' },
            { y: 0.02, color: '#b45309', dash: true, label: '下限 0.02' },
        ],
        yMin: 0, yMax: 1, yLock0: true,
        xMin: 0, xMax: 1,
        xFmt: (v) => v.toFixed(1), yFmt: (v) => v.toFixed(1),
        xLabel: '径向坐标 r（无量纲）', yLabel: 'x',
    });

    const body = $('log-body');
    const logs = (st.log || []).slice().reverse().slice(0, 60);
    body.innerHTML = logs.map((e) => {
        let op = '', detail = '';
        const t = hhmmss(e.at);
        if (e.type === 'init') { op = '<span class="op init">初始化</span>'; detail = '均匀 x₀=' + fmt(e.x0, 2); }
        else if (e.type === 'reset') { op = '<span class="op reset">复位</span>'; detail = '均匀 x₀=' + fmt(e.x0, 2) + '，状态已持久化'; }
        else if (e.type === 'segment') {
            const cls = e.accepted ? 'seg-ok' : 'seg-bad';
            op = `<span class="op ${cls}">段 ${esc(e.I)}C×${esc(e.tau)}h</span>`;
            detail = e.accepted
                ? `接受 · SOC ${fmt(e.socBefore, 3)}→${fmt(e.socAfter, 3)} · 表面max ${fmt(e.surfaceMax, 3)} · 守恒误差 ${e.balanceErr.toExponential(1)}`
                : '拒收（表面越界），状态不变';
        }
        return `<tr><td class="t-time">${t}</td><td>${op}</td><td>${detail}</td></tr>`;
    }).join('') || '<tr><td colspan="3" class="muted">暂无记录</td></tr>';
}

async function refreshState() {
    const data = await api('/api/state');
    renderState(data.state);
    return data.state;
}

function feedback(kind, title, detailHtml) {
    const el = $('seg-feedback');
    el.className = 'feedback show ' + kind;
    el.innerHTML = `<b>${esc(title)}</b>${detailHtml || ''}`;
}
function clearFeedback() { const el = $('seg-feedback'); el.className = 'feedback'; el.innerHTML = ''; }

// ---------------------------------------------------------------------------
// Plan rendering
// ---------------------------------------------------------------------------
function planMetrics(g) {
    return {
        total: g.total ?? g.total_h,
        sw: g.switchTime ?? g.switch_h,
        i: g.finalI ?? g.final_rate_c,
    };
}

function renderPlan(planResp) {
    window.__lastPlan = planResp;
    const g80 = planResp.grid80, g40 = planResp.grid40;
    if (!g80 || !g80.ok) throw new Error('细档求解失败');
    const m80 = planMetrics(g80), m40 = g40 && g40.ok ? planMetrics(g40) : null;

    $('plan-summary').hidden = false;
    $('m-total').textContent = fmt(m80.total, 3);
    $('m-switch').textContent = m80.sw === null || m80.sw === undefined ? '—' : fmt(m80.sw, 3);
    $('m-finalI').textContent = fmt(m80.i, 2);

    $('g80-total').textContent = fmt(m80.total, 3);
    $('g80-switch').textContent = m80.sw == null ? '—' : fmt(m80.sw, 3);
    $('g80-finalI').textContent = fmt(m80.i, 2);
    if (m40) {
        $('g40-total').textContent = fmt(m40.total, 3);
        $('g40-switch').textContent = m40.sw == null ? '—' : fmt(m40.sw, 3);
        $('g40-finalI').textContent = fmt(m40.i, 2);
    } else {
        $('g40-total').textContent = '求解失败';
    }

    const traj80 = g80.traj || [];
    const xsPts = traj80.map((r) => [r[0], r[2]]);
    const socPts = traj80.map((r) => [r[0], r[1]]);
    const iPts = traj80.map((r) => [r[0], r[3]]);
    const sw = m80.sw;
    const xMax = traj80.length ? traj80[traj80.length - 1][0] : 1;
    const iMax = Math.max(planResp.params ? planResp.params.Imax : 2, ...iPts.map((p) => p[1]), 0.1) * 1.08;

    const commonHL = [
        { y: 0.9, color: '#b91c1c', dash: true },
        { y: 0.02, color: '#b45309', dash: true },
    ];
    const shades = sw != null ? [
        { from: 0, to: sw, color: 'rgba(29,78,216,0.05)' },
        { from: sw, to: xMax, color: 'rgba(124,58,237,0.06)' },
    ] : [];
    const vlines = sw != null ? [{ x: sw, color: '#7c3aed', label: '切换' }] : [];

    drawChart($('plan-chart'), {
        series: [
            { points: socPts, color: '#1d4ed8', width: 2.4 },
            { points: xsPts, color: '#b91c1c', width: 2.2 },
            { points: iPts, color: '#7c3aed', width: 2, axis: 'right', dash: false },
        ],
        hlines: commonHL, vlines, shades,
        yMin: 0, yMax: 1, yLock0: true,
        y2Min: 0, y2Max: iMax,
        xMin: 0, xMax,
        xFmt: (v) => v.toFixed(2), yFmt: (v) => v.toFixed(1), y2Fmt: (v) => v.toFixed(1),
        xLabel: '时间 t (h)', yLabel: 'SOC / x',
    });
    $('plan-chart-wrap').hidden = false;

    // compact per-grid charts: surface + SOC on left, I on right
    const compactCfg = (g, fine) => {
        const tr = g.traj || [];
        const mx = tr.length ? tr[tr.length - 1][0] : 1;
        const swT = g.switchTime;
        return {
            compact: true,
            series: [
                { points: tr.map((r) => [r[0], r[1]]), color: '#1d4ed8', width: 1.6 },
                { points: tr.map((r) => [r[0], r[2]]), color: '#b91c1c', width: 1.6 },
                { points: tr.map((r) => [r[0], r[3]]), color: '#7c3aed', width: 1.4, axis: 'right' },
            ],
            hlines: [{ y: 0.9, color: '#b91c1c', dash: true }],
            vlines: swT != null ? [{ x: swT, color: '#7c3aed' }] : [],
            yMin: 0, yMax: 1, y2Min: 0, y2Max: (g.Imax || 2) * 1.1,
            xMin: 0, xMax: mx,
            xFmt: (v) => v.toFixed(1), yFmt: (v) => v.toFixed(0), y2Fmt: (v) => v.toFixed(0),
        };
    };
    if (g40 && g40.ok) drawChart($('chart-40'), compactCfg(g40, false));
    drawChart($('chart-80'), compactCfg(g80, true));
}

function drawSegmentTrace(g80) {
    window.__lastSeg = g80;
    const tr = g80.trace || [];
    if (!tr.length) return;
    drawChart($('seg-chart'), {
        series: [
            { points: tr.map((r) => [r[0], r[1]]), color: '#1d4ed8', width: 2 },
            { points: tr.map((r) => [r[0], r[2]]), color: '#b91c1c', width: 2.4 },
        ],
        hlines: [
            { y: 0.9, color: '#b91c1c', dash: true, label: '0.9' },
            { y: 0.02, color: '#b45309', dash: true, label: '0.02' },
        ],
        yMin: 0, yMax: 1, yLock0: true,
        xMin: 0, xMax: tr[tr.length - 1][0],
        xFmt: (v) => v.toFixed(2), yFmt: (v) => v.toFixed(2),
        xLabel: '时间 t (h)', yLabel: '浓度',
    });
    $('seg-trace-wrap').hidden = false;
}

// ---------------------------------------------------------------------------
// Acceptance scenarios (driven through the real HTTP API)
// ---------------------------------------------------------------------------
function setCaseRow(id, state, gotHtml, verdictHtml) {
    const row = document.querySelector(`tr[data-case="${id}"]`);
    if (!row) return;
    row.classList.remove('running', 'pass', 'fail');
    if (state) row.classList.add(state);
    if (gotHtml !== undefined) row.querySelector('.got').innerHTML = gotHtml;
    if (verdictHtml !== undefined) row.querySelector('.verdict').innerHTML = verdictHtml;
}
const badge = (kind, text) => `<span class="badge badge-${kind}">${text}</span>`;

async function runCase(cid) {
    setCaseRow(cid, 'running', '运行中…', badge('run', '运行中'));
    try {
        if (cid === 'c1') {
            await api('/api/reset', { method: 'POST', body: { x0: 0.1 } });
            const p = await api('/api/plan', { method: 'POST', body: { Imax: 2, target: 0.8 } });
            renderPlan(p);
            const m = planMetrics(p.grid80);
            const ok = Math.abs(m.total - EXPECT.c1.total) <= TOL.total &&
                       Math.abs(m.sw - EXPECT.c1.sw) <= TOL.switch &&
                       Math.abs(m.i - EXPECT.c1.i) <= TOL.finalI;
            setCaseRow('c1', ok ? 'pass' : 'fail',
                `${fmt(m.total, 3)} / ${fmt(m.sw, 3)} / ${fmt(m.i, 2)}`,
                badge(ok ? 'pass' : 'fail', ok ? 'PASS' : 'FAIL'));
            await refreshState();
            return ok;
        }
        if (cid === 'c2') {
            await api('/api/reset', { method: 'POST', body: { x0: 0.4 } });
            const p = await api('/api/plan', { method: 'POST', body: { Imax: 2, target: 0.8 } });
            renderPlan(p);
            const m = planMetrics(p.grid80);
            const ok = Math.abs(m.total - EXPECT.c2.total) <= TOL.total;
            setCaseRow('c2', ok ? 'pass' : 'fail', `${fmt(m.total, 3)} h`,
                badge(ok ? 'pass' : 'fail', ok ? 'PASS' : 'FAIL'));
            await refreshState();
            return ok;
        }
        if (cid === 'c3') {
            await api('/api/reset', { method: 'POST', body: { x0: 0.1 } });
            const seg = await api('/api/segment', { method: 'POST', body: { I: 2, tau: 0.15 } });
            if (!seg.ok) throw new Error('2C×0.15h 应被接受但被拒收');
            const balanceOk = Math.abs(seg.balanceErr) <= TOL.balance;
            const p = await api('/api/plan', { method: 'POST', body: { Imax: 2, target: 0.8 } });
            renderPlan(p);
            drawSegmentTrace(seg.grid80);
            const m = planMetrics(p.grid80);
            const ok = seg.accepted && balanceOk && Math.abs(m.total - EXPECT.c3.total) <= TOL.total;
            setCaseRow('c3', ok ? 'pass' : 'fail',
                `试算 ${fmt(m.total, 3)} h<br>守恒差 ${seg.balanceErr.toExponential(1)}`,
                badge(ok ? 'pass' : 'fail', ok ? 'PASS' : 'FAIL'));
            await refreshState();
            return ok;
        }
        if (cid === 'c4') {
            await api('/api/reset', { method: 'POST', body: { x0: 0.1 } });
            const before = await api('/api/state');
            const beforeProf = JSON.stringify(before.state.profile);
            let resp;
            try {
                resp = await api('/api/segment', { method: 'POST', body: { I: 3, tau: 0.2 } });
            } catch (e) {
                // Server may answer non-2xx; our server returns 200 with ok:false.
                resp = { ok: false, error: e.message };
            }
            const after = await api('/api/state');
            const unchanged = JSON.stringify(after.state.profile) === beforeProf &&
                              Math.abs(after.state.soc - before.state.soc) < 1e-12;
            const r80 = resp.grid80 || {};
            const rejected = resp && resp.ok === false && resp.rejected === true;
            const ok = rejected && unchanged;
            setCaseRow('c4', ok ? 'pass' : 'fail',
                `拒收 smax=${fmt(r80.surfaceMax, 3)}<br>越界时刻=${fmt(r80.crossTime, 3)}h<br>状态${unchanged ? '未变' : '已变!'}`,
                badge(ok ? 'pass' : 'fail', ok ? 'PASS' : 'FAIL'));
            await refreshState();
            return ok;
        }
    } catch (e) {
        setCaseRow(cid, 'fail', esc(e.message), badge('fail', 'ERROR'));
        return false;
    }
}

async function runAllAcceptance() {
    const btn = $('btn-accept-all');
    btn.disabled = true; btn.textContent = '运行中…';
    const ids = ['c1', 'c2', 'c3', 'c4'];
    const results = [];
    for (const id of ids) results.push(await runCase(id));
    const nPass = results.filter(Boolean).length;
    const sum = $('accept-summary');
    sum.classList.add('show', nPass === ids.length ? 'all-pass' : 'has-fail');
    sum.textContent = `验收回归：${nPass}/${ids.length} 项通过（容差 时长 ±0.002 h、倍率 ±0.01 C、电量守恒 ≤1e-9；双档并列，以 N=80 为准）。`;
    btn.disabled = false; btn.textContent = '运行全部';
    return nPass === ids.length;
}

// ---------------------------------------------------------------------------
// Wire up controls
// ---------------------------------------------------------------------------
$('btn-reset').addEventListener('click', async () => {
    const x0 = Number($('reset-x0').value);
    const btn = $('btn-reset'); btn.disabled = true;
    clearFeedback();
    try {
        if (!Number.isFinite(x0) || x0 < 0 || x0 > 1) throw new Error('x₀ 必须在 [0,1] 内');
        const r = await api('/api/reset', { method: 'POST', body: { x0 } });
        renderState(r.state);
        feedback('ok', `已复位为均匀 x₀=${fmt(x0, 2)}`, '<div class="fb-detail">新状态已写入持久化文件，重启服务/容器后仍在。</div>');
    } catch (e) {
        feedback('bad', '复位失败', `<div class="fb-detail">${esc(e.message)}</div>`);
    } finally { btn.disabled = false; }
});

$('btn-seg-fill').addEventListener('click', () => { $('seg-I').value = 2; $('seg-tau').value = 0.15; });

$('btn-segment').addEventListener('click', async () => {
    const I = Number($('seg-I').value);
    const tau = Number($('seg-tau').value);
    const btn = $('btn-segment'); btn.disabled = true;
    clearFeedback();
    try {
        if (!Number.isFinite(I) || !Number.isFinite(tau) || tau <= 0)
            throw new Error('请输入有效的 I 与 τ>0');
        const r = await api('/api/segment', { method: 'POST', body: { I, tau } });
        if (r.ok && r.accepted) {
            renderState(r.state);
            drawSegmentTrace(r.grid80);
            feedback('ok', `段已接受并存为新状态（${I}C × ${tau}h）`,
                `<div class="fb-detail">SOC ${fmt(r.grid80.socBefore, 4)} → ${fmt(r.grid80.socAfter, 4)}；` +
                `表面区间 [${fmt(r.grid80.surfaceMin, 3)}, ${fmt(r.grid80.surfaceMax, 3)}]；` +
                `SOC−(x₀+累计电量) 误差 ${r.balanceErr.toExponential(2)}（≤1e-9）</div>`);
        } else {
            renderState(r.state);
            if (r.grid80) drawSegmentTrace(r.grid80);
            const g = r.grid80 || {};
            feedback('bad', `段被拒收：${r.message || '表面浓度越界'}`,
                `<div class="fb-detail">细档 N=80：表面 max=${fmt(g.surfaceMax, 4)}（上限 0.9），` +
                `首次越界 t≈${fmt(g.crossTime, 3)} h；状态未改变。` +
                `N=40 对照 max=${fmt(r.grid40 && r.grid40.surfaceMax, 4)}。</div>`);
        }
    } catch (e) {
        feedback('bad', '提交失败', `<div class="fb-detail">${esc(e.message)}</div>`);
    } finally { btn.disabled = false; }
});

$('btn-plan').addEventListener('click', async () => {
    const Imax = Number($('plan-imax').value);
    const target = Number($('plan-target').value);
    const btn = $('btn-plan'); btn.disabled = true; btn.textContent = '试算中…';
    try {
        const r = await api('/api/plan', { method: 'POST', body: { Imax, target } });
        renderPlan(r);
        renderState(r.state);
        const m = planMetrics(r.grid80);
        feedback('info', `试算完成（从当前持久化状态起，未改状态）`,
            `<div class="fb-detail">N=80：总时长 ${fmt(m.total, 4)} h，转保持 ${m.sw == null ? '—' : fmt(m.sw, 4)} h，末倍率 ${fmt(m.i, 4)} C；` +
            `N=40：${fmt(planMetrics(r.grid40).total, 4)} h。</div>`);
    } catch (e) {
        feedback('bad', '试算失败', `<div class="fb-detail">${esc(e.message)}</div>`);
    } finally { btn.disabled = false; btn.textContent = '从当前状态试算'; }
});

$('btn-plan-reset01').addEventListener('click', async () => {
    const btn = $('btn-plan-reset01'); btn.disabled = true;
    try {
        await api('/api/reset', { method: 'POST', body: { x0: 0.1 } });
        $('reset-x0').value = 0.1;
        const r = await api('/api/plan', { method: 'POST', body: { Imax: 2, target: 0.8 } });
        renderPlan(r);
        renderState(r.state);
        feedback('info', '已复位 x₀=0.1 并完成试算（题面算例 1）',
            `<div class="fb-detail">细档结果：总时长 ${fmt(planMetrics(r.grid80).total, 3)} h（期望 0.446±0.002），` +
            `转保持 ${fmt(planMetrics(r.grid80).sw, 3)} h（期望 0.271±0.002），末倍率 ${fmt(planMetrics(r.grid80).i, 2)} C（期望 0.50±0.01）。</div>`);
    } catch (e) {
        feedback('bad', '算例失败', `<div class="fb-detail">${esc(e.message)}</div>`);
    } finally { btn.disabled = false; }
});

$('btn-refresh-state').addEventListener('click', () => refreshState().catch(() => {}));
$('btn-accept-all').addEventListener('click', runAllAcceptance);
document.querySelectorAll('#accept-body tr[data-case]').forEach((tr) => {
    tr.style.cursor = 'pointer';
    tr.title = '点击单独运行该算例';
    tr.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        runCase(tr.dataset.case);
    });
});

// ---------------------------------------------------------------------------
// Health + clock + initial load + redraw on resize
// ---------------------------------------------------------------------------
async function pollHealth() {
    const dot = $('health-dot'), txt = $('health-text');
    try {
        const h = await api('/api/health');
        dot.className = 'dot dot-ok';
        txt.textContent = h.core.available ? '服务正常 · C++ 核心就绪' : '服务正常 · 核心二进制缺失';
    } catch (_) {
        dot.className = 'dot dot-bad';
        txt.textContent = '无法连接服务';
    }
}
setInterval(() => { $('clock').textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }); }, 1000);
$('clock').textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });

let resizeTimer = null;
window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
        // Redraw charts with the last responses; state profile/gauge re-render.
        refreshState().catch(() => {});
        if (window.__lastPlan) renderPlan(window.__lastPlan);
        if (window.__lastSeg) drawSegmentTrace(window.__lastSeg);
    }, 180);
});

(async function init() {
    await pollHealth();
    try { await refreshState(); } catch (e) {
        feedback('bad', '状态加载失败', `<div class="fb-detail">${esc(e.message)}</div>`);
    }
    pollHealth();
})();
setInterval(pollHealth, 10000);
