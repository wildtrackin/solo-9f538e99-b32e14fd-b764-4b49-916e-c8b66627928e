#!/usr/bin/env node
/*
 * Optional browser smoke test for the dashboard.
 *
 * It drives the real page in headless Chromium:
 *   - loads / and checks the health indicator turns green
 *   - clicks "运行全部" in the acceptance panel and waits for 4/4 PASS
 *   - submits 3C x 0.2h and checks the rejection banner appears
 *   - saves screenshots and a JSON report (console errors included)
 *
 * Playwright is NOT a project dependency (the server needs none). Install it
 * anywhere and point PLAYWRIGHT_PKG at its module directory, e.g.:
 *   npm i playwright@1.49.1 && npx playwright install chromium
 *   PLAYWRIGHT_PKG=/path/to/node_modules/playwright \
 *     node test/ui_smoke.mjs --base http://127.0.0.1:8080 --out /tmp/ui-smoke
 */
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

function arg(name, def) {
    const i = process.argv.indexOf('--' + name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const BASE = arg('base', process.env.BENCH_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const OUT = arg('out', process.env.SOLO_CHECK_OUTPUT_DIR || path.join('/tmp', 'ui-smoke-' + process.pid));
const PKG = process.env.PLAYWRIGHT_PKG || '';
fs.mkdirSync(OUT, { recursive: true });

const require = createRequire(import.meta.url);
let chromium;
try {
    if (PKG) {
        // PKG is an absolute path to the playwright package directory (or index.js).
        const pw = require(PKG.endsWith('.js') ? PKG : path.join(PKG, 'index.js'));
        chromium = pw.chromium;
    } else {
        ({ chromium } = await import('playwright'));
    }
    if (!chromium) throw new Error('playwright export "chromium" missing');
} catch (e) {
    console.log('SKIP: playwright not available (' + e.message + '). Install with `npm i playwright` and `npx playwright install chromium`.');
    process.exit(2);
}

const report = { base: BASE, out: OUT, consoleErrors: [], pageErrors: [], steps: [], pass: false };
const log = (m) => { console.log(m); report.steps.push(m); };

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.on('console', (msg) => { if (msg.type() === 'error') report.consoleErrors.push(msg.text()); });
page.on('pageerror', (e) => report.pageErrors.push(String(e && e.stack || e)));

try {
    await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForFunction(() => {
        const t = document.getElementById('health-text');
        return t && /服务正常/.test(t.textContent);
    }, { timeout: 15000 });
    log('health indicator green');
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(OUT, '01-landing.png'), fullPage: true });

    // Run the in-page acceptance regression panel.
    await page.click('#btn-accept-all');
    await page.waitForFunction(() => {
        const s = document.getElementById('accept-summary');
        return s && s.classList.contains('show') && /4\/4/.test(s.textContent);
    }, { timeout: 60000 });
    const summary = await page.textContent('#accept-summary');
    log('acceptance panel: ' + summary.trim());
    const verdicts = await page.$$eval('#accept-body tr .verdict', (els) => els.map((e) => e.textContent.trim()));
    report.verdicts = verdicts;
    log('verdicts: ' + JSON.stringify(verdicts));
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT, '02-acceptance.png'), fullPage: true });

    // Rejection UX: 3C x 0.2h from reset 0.1.
    await page.click('#btn-plan-reset01'); // leaves state at uniform 0.1 and shows c1 plan
    await page.waitForFunction(() => document.getElementById('plan-summary') && !document.getElementById('plan-summary').hidden, { timeout: 15000 });
    await page.fill('#seg-I', '3');
    await page.fill('#seg-tau', '0.2');
    await page.click('#btn-segment');
    await page.waitForFunction(() => {
        const f = document.getElementById('seg-feedback');
        return f && f.classList.contains('bad') && /拒收/.test(f.textContent);
    }, { timeout: 15000 });
    const fb = await page.textContent('#seg-feedback');
    log('rejection banner: ' + fb.replace(/\s+/g, ' ').slice(0, 220));
    report.rejectionBanner = fb.replace(/\s+/g, ' ').trim();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, '03-rejection.png'), fullPage: true });

    // Plan cards populated (fine grid values).
    report.metrics = await page.evaluate(() => ({
        total: document.getElementById('m-total').textContent,
        switch: document.getElementById('m-switch').textContent,
        finalI: document.getElementById('m-finalI').textContent,
        g40: [document.getElementById('g40-total').textContent, document.getElementById('g40-switch').textContent, document.getElementById('g40-finalI').textContent],
        g80: [document.getElementById('g80-total').textContent, document.getElementById('g80-switch').textContent, document.getElementById('g80-finalI').textContent],
    }));
    log('metrics: ' + JSON.stringify(report.metrics));

    const allPass = verdicts.every((v) => /PASS/.test(v)) &&
        report.consoleErrors.length === 0 && report.pageErrors.length === 0 &&
        /拒收/.test(report.rejectionBanner || '');
    report.pass = !!allPass;
} catch (e) {
    report.fatal = String(e && e.stack || e);
    log('SMOKE FAILURE: ' + report.fatal);
    try { await page.screenshot({ path: path.join(OUT, 'error.png'), fullPage: true }); } catch (_) {}
} finally {
    await browser.close();
    fs.writeFileSync(path.join(OUT, 'ui_smoke_report.json'), JSON.stringify(report, null, 2));
    console.log('report -> ' + path.join(OUT, 'ui_smoke_report.json'));
    process.exit(report.pass ? 0 : 1);
}
