// Behaviour checks against the running app: HTTP requests for backends, real Chrome for UIs.
// Chrome is driven over its DevTools protocol, so there is nothing to install.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv, killTree } from './exec.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function withApp(cfg, cwd, fn) {
  let log = '', exited = null;
  const p = spawn('bash', ['-c', cfg.start], { cwd: join(cwd, cfg.dir ?? '.'), env: childEnv(cfg.env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => { log = (log + d).slice(-20_000); }); p.stderr.on('data', (d) => { log = (log + d).slice(-20_000); });
  p.on('exit', (c) => { exited = c ?? 1; });
  try {
    if (await answers(cfg.url)) return { started: false, log: `Something else is already answering on ${cfg.url}` };
    const until = Date.now() + (cfg.startSeconds ?? 60) * 1000;
    for (;;) {
      if (exited !== null) return { started: false, log: log || `start command exited with code ${exited}` };
      if (await answers(cfg.url + (cfg.readyPath ?? '/'))) break;
      if (Date.now() > until) return { started: false, log: log || 'The app never answered.' };
      await sleep(200);
    }
    return { started: true, results: await fn() };
  } finally { killTree(p.pid); await sleep(150); }
}
async function answers(url) { try { await fetch(url, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; } }

export async function httpProbe(base, r) {
  const problems = [];
  try {
    const res = await fetch(base + r.path, { method: r.method ?? 'GET', redirect: 'manual', signal: AbortSignal.timeout(15_000),
      headers: { ...(r.json !== undefined ? { 'content-type': 'application/json' } : {}), ...r.headers }, body: r.json !== undefined ? JSON.stringify(r.json) : r.body });
    const text = await res.text(), want = r.status ?? 200;
    if (res.status !== want) problems.push(`status ${res.status}, expected ${want}`);
    if (r.contains && !text.includes(r.contains)) problems.push(`body does not contain "${r.contains}"`);
    if (r.expectJson !== undefined) {
      let got; try { got = JSON.parse(text); } catch { problems.push('body is not JSON'); }
      if (got !== undefined) { const d = subset(r.expectJson, got); if (d) problems.push(d); }
    }
    if (problems.length) problems.push(`got: ${text.slice(0, 200)}`);
  } catch (e) { problems.push(`request failed: ${e.message}`); }
  return { name: r.name ?? `${r.method ?? 'GET'} ${r.path}`, ok: !problems.length, problems };
}
function subset(want, got, at = '$') {
  if (want === null || typeof want !== 'object') return Object.is(want, got) ? null : `${at} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`;
  if (Array.isArray(want) && (!Array.isArray(got) || got.length !== want.length)) return `${at} should be an array of ${want.length}`;
  if (got === null || typeof got !== 'object') return `${at} is ${JSON.stringify(got)}, expected an object`;
  for (const k of Object.keys(want)) { const d = subset(want[k], got[k], `${at}.${k}`); if (d) return d; }
  return null;
}

export function findChrome() {
  return [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && existsSync(p)) ?? null;
}

export async function openChrome() {
  const dir = mkdtempSync(join(tmpdir(), 'wt-chrome-'));
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-dev-shm-usage', '--window-size=1280,800', '--no-proxy-server'];
  if (process.getuid?.() === 0 || process.env.CI) args.push('--no-sandbox'); // runners block Chrome's sandbox; pages opened are the repo's own app
  const p = spawn(findChrome(), [...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  const url = await new Promise((ok, no) => {
    let s = ''; const t = setTimeout(() => no(new Error('Chrome did not start: ' + s.slice(-400))), 30_000);
    p.stderr.on('data', (d) => { s += d; const m = /DevTools listening on (ws:\S+)/.exec(s); if (m) { clearTimeout(t); ok(m[1]); } });
    p.on('exit', () => { clearTimeout(t); no(new Error('Chrome exited: ' + s.slice(-400))); });
  });
  const ws = new WebSocket(url); await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('Could not connect to Chrome')); });
  let id = 0; const waiting = new Map(), listeners = new Set();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); } else for (const l of listeners) l(m); };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { waiting.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  return { send, listeners, close() { try { ws.close(); } catch { /* closing */ } killTree(p.pid); setTimeout(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }), 100); } };
}

export async function pageProbe(chrome, base, pg, shotPath) {
  const problems = [], { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => chrome.send(m, p, sessionId);
  const allowed = (pg.allowErrors ?? []).concat('favicon.ico'), note = (t) => { if (!allowed.some((a) => t.includes(a)) && !problems.includes(t)) problems.push(t); };
  const on = (m) => {
    if (m.sessionId !== sessionId) return; const p = m.params;
    if (m.method === 'Runtime.exceptionThrown') note('uncaught error: ' + (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).split('\n')[0]);
    if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') note('console.error: ' + p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200));
    if (m.method === 'Network.responseReceived' && p.response.status >= 400) note(`${p.response.status} from ${p.response.url}`);
    if (m.method === 'Network.loadingFailed' && !p.canceled) note(`request failed: ${p.errorText}`);
  };
  chrome.listeners.add(on);
  try {
    await Promise.all([S('Runtime.enable'), S('Network.enable'), S('Page.enable')]);
    if (pg.width) await S('Emulation.setDeviceMetricsOverride', { width: pg.width, height: pg.height ?? 800, deviceScaleFactor: 1, mobile: pg.width < 600 });
    const nav = await S('Page.navigate', { url: base + pg.path });
    if (nav.errorText) problems.push('page did not load: ' + nav.errorText);
    const evalJs = async (expression) => { const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] ?? 'script error'); return r.result.value; };
    const until = async (expression, ms = 5000) => { const end = Date.now() + ms; for (;;) { try { if (await evalJs(expression)) return true; } catch { /* page still settling */ } if (Date.now() > end) return false; await sleep(100); } };
    await until('document.readyState === "complete"', 15_000);
    const q = JSON.stringify;
    for (const s of pg.steps ?? []) {
      const sel = s.click ?? s.fill;
      if (!(await until(`!!document.querySelector(${q(sel)})`))) { problems.push(`step: nothing matches "${sel}"`); break; }
      if (s.click) await evalJs(`document.querySelector(${q(sel)}).click()`);
      else { await evalJs(`(()=>{const e=document.querySelector(${q(sel)});e.focus();e.select?.()})()`); await S('Input.insertText', { text: String(s.value) }); }
    }
    for (const t of [pg.expectText ?? []].flat()) if (!(await until(`document.body.innerText.includes(${q(t)})`))) problems.push(`text not visible: "${t}"`);
    for (const s of [pg.expectSelector ?? []].flat()) if (!(await until(`!!document.querySelector(${q(s)})?.getClientRects().length`))) problems.push(`not rendered: ${s}`);
    if (!(await evalJs('document.body.innerText.trim().length > 0 || !!document.querySelector("canvas,svg,img")'))) problems.push('page rendered blank');
    await sleep(300); // let late errors arrive
    if (pg.width && (await evalJs('document.documentElement.scrollWidth > innerWidth + 1'))) problems.push(`page scrolls sideways at ${pg.width}px wide`);
    if (shotPath) writeFileSync(shotPath, Buffer.from((await S('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  } catch (e) { problems.push(e.message); } finally { chrome.listeners.delete(on); await chrome.send('Target.closeTarget', { targetId }).catch(() => {}); }
  return { name: pg.name ?? `page ${pg.path}`, ok: !problems.length, problems, screenshot: shotPath };
}
