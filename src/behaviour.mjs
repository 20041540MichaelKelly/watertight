// What does the code do, whatever its tests say? Calls the old and the new version of each changed
// function with the same inputs and compares the answers. No test written in the PR is involved.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mask } from './mutate.mjs';
import { quote, sh } from './exec.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const langOf = (p) => (/\.py$/.test(p) ? 'py' : /\.go$/.test(p) ? 'go' : /\.[cm]?[jt]sx?$/.test(p) ? 'js' : null);

function close(m, open) { // index of the bracket matching m[open]
  const want = { '(': ')', '{': '}', '[': ']' }[m[open]]; let d = 0;
  for (let i = open; i < m.length; i++) { if (m[i] === m[open]) d++; else if (m[i] === want && --d === 0) return i; }
  return -1;
}
export function splitTop(s, m = s) {
  const out = []; let d = 0, from = 0;
  for (let i = 0; i < m.length; i++) { if ('([{<'.includes(m[i])) d++; else if (')]}>'.includes(m[i]) && m[i - 1] !== '=') d--; else if (m[i] === ',' && d === 0) { out.push(s.slice(from, i)); from = i + 1; } }
  if (s.slice(from).trim()) out.push(s.slice(from)); return out.map((x) => x.trim());
}

// [{name, params:[{name,type}], body, exported, isAsync}] for top-level functions.
export function functionsIn(src, lang) {
  const m = mask(src, lang), out = [];
  if (lang === 'go') {
    for (const h of m.matchAll(/^func ([A-Za-z_]\w*)\(/gm)) {
      const o = h.index + h[0].length - 1, c = close(m, o); if (c < 0) continue;
      const b = m.indexOf('{', c), e = b < 0 ? -1 : close(m, b); if (e < 0 || /\n/.test(m.slice(c, b))) continue;
      const params = []; let wait = [];
      for (const p of splitTop(src.slice(o + 1, c), m.slice(o + 1, c))) { const x = /^(\w+)\s+(.+)$/s.exec(p); if (x) { params.push(...wait.map((name) => ({ name, type: x[2] })), { name: x[1], type: x[2] }); wait = []; } else wait.push(p); }
      out.push({ name: h[1], params, returns: src.slice(c + 1, b).trim(), body: src.slice(h.index, e + 1), exported: true });
    }
  } else if (lang === 'js') {
    for (const h of m.matchAll(/^(export\s+(?:default\s+)?)?(?:(async)\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:(async)\s+)?\(/gm)) {
      const o = h.index + h[0].length - 1, c = close(m, o); if (c < 0) continue;
      let e; const arrow = !!h[5], rest = m.slice(c + 1);
      if (arrow) { const a = /^\s*(?::[^=]*?)?=>\s*/.exec(rest); if (!a) continue; const s = c + 1 + a[0].length; if (m[s] === '{') e = close(m, s); else { e = s; let d = 0; for (; e < m.length; e++) { if ('([{'.includes(m[e])) d++; else if (')]}'.includes(m[e])) d--; else if (d === 0 && (m[e] === ';' || (m[e] === '\n' && !/^\s*[.?:&|+*/-]/.test(m.slice(e + 1))))) break; } } }
      else { const b = m.indexOf('{', c); e = b < 0 ? -1 : close(m, b); }
      if (e < 0) continue;
      const params = splitTop(src.slice(o + 1, c), m.slice(o + 1, c)).map((p) => { const x = /^([A-Za-z_$][\w$]*)(\?)?\s*(?::\s*([^=]+?))?\s*(=.*)?$/s.exec(p); return x ? { name: x[1], type: x[3] ?? (x[4] ? guess(x[4].slice(1).trim()) : 'any') } : { name: p, type: 'unsupported' }; });
      out.push({ name: h[3] ?? h[5], params, body: src.slice(h.index, e + 1), start: h.index, end: e + 1, exported: !!(h[1] ?? h[4]) && !/default/.test(h[1] ?? ''), isAsync: !!(h[2] ?? h[6]) });
    }
  }
  return out;
}
function oneOf(type) {
  const t = type.trim(), wrapped = /^(?:typing\.|t\.)?(Optional|Union)\[(.+)\]$/s.exec(t);
  if (wrapped) return [...splitTop(wrapped[2]).flatMap(oneOf), ...(wrapped[1] === 'Optional' ? ['None'] : [])];
  const out = []; let d = 0, q = '', from = 0;
  for (let i = 0; i < t.length; i++) { if (q) { if (t[i] === q) q = ''; } else if (`'"`.includes(t[i])) q = t[i]; else if ('([{<'.includes(t[i])) d++; else if (')]}>'.includes(t[i]) && t[i - 1] !== '=') d--; else if (t[i] === '|' && d === 0) { out.push(t.slice(from, i)); from = i + 1; } }
  return [...out, t.slice(from)].map((x) => x.trim()).filter(Boolean);
}
const guess = (v) => (/^-?\d/.test(v) ? 'number' : /^(true|false)$/.test(v) ? 'boolean' : /^['"`]/.test(v) ? 'string' : 'unsupported');

// Inputs worth trying: small values, plus every constant the code mentions and its neighbours.
export function candidates(type, lits, lang) {
  // One of several types: some values of each, leaving out any that cannot be made up.
  const either = lang === 'go' ? [] : oneOf(type);
  if (either.length > 1 && !either.every((x) => /^['"]/.test(x))) {
    const each = either.map((x) => (/^(null|undefined|None)$/.test(x) ? [null] : candidates(x, lits, lang))).filter(Boolean);
    return each.some((l) => l.some((v) => v !== null)) ? each.flatMap((l) => l.slice(0, Math.max(4, Math.floor(16 / each.length)))) : null;
  }
  const t = type.replace(/\s+/g, ''), ns = [...new Set([0, 1, 100, ...lits.nums.flatMap((n) => [n - 1, n, n + 1, n * 2])])], neg = [...new Set([...ns.slice(0, 3), -1, 1.5, ...ns.slice(3)])];
  const cap = (a) => (a.length <= 16 ? a : [...a.slice(0, 5), ...a.slice(5).filter((_, i, r) => i % Math.ceil(r.length / 11) === 0)]);
  if (/^(number|int|int64|int32|float|float64|float32|any)$/.test(t)) return cap(/float|number/.test(t) ? neg : neg.filter(Number.isInteger));
  if (/^(uint|uint64|uint32)$/.test(t)) return cap(ns.filter((n) => n >= 0 && Number.isInteger(n)));
  if (/^(boolean|bool)$/.test(t)) return [true, false];
  if (/^(string|str)$/.test(t)) return [...new Set(['', 'a', 'Hello World', ' x ', ...lits.strs])].slice(0, 10);
  if (lang === 'js' && /^(['"][^'"]*['"]\|?)+$/.test(t)) return t.split('|').filter(Boolean).map((s) => s.slice(1, -1));
  const arr = /^\[\](.+)$/.exec(t) ?? /^(.+)\[\]$/.exec(t) ?? /^list\[(.+)\]$/.exec(t);
  if (arr) { const inner = candidates(arr[1], lits, lang); return inner && [[], inner.slice(0, 1), inner.slice(0, 4), inner.slice(-5)]; }
  return null;
}
export function literals(...bodies) {
  const nums = [], strs = [];
  for (const b of bodies.filter(Boolean)) {
    const noStr = b.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (s) => { if (s.length > 2 && s.length < 42 && !s.includes('\\')) strs.push(s.slice(1, -1)); return ' '; });
    for (const n of noStr.matchAll(/(?<![\w.])\d[\d_]*(?:\.\d+)?(?![\w.])/g)) { const v = Number(n[0].replaceAll('_', '')); if (v < 1e9) nums.push(v); }
  }
  return { nums: [...new Set(nums)].slice(0, 8), strs: [...new Set(strs)] };
}
export function grid(lists, max = 240) {
  const total = lists.reduce((n, l) => n * l.length, 1), out = [], seen = new Set();
  const add = (is) => { const k = is.join(); if (!seen.has(k) && out.length < max) { seen.add(k); out.push(lists.map((l, i) => l[is[i]])); } };
  const at = (k) => { let i = k; return lists.map((l) => { const v = i % l.length; i = Math.floor(i / l.length); return v; }); };
  if (total <= max) { for (let k = 0; k < total; k++) add(at(k)); return out; }
  // Too many to ask them all. Every value is asked about at least twice, beside different company, and the rest are spread out.
  for (const round of [0, 1]) for (let j = 0; j < lists.length; j++) for (let v = 0; v < lists[j].length; v++) add(lists.map((l, i) => (i === j ? v : (v * (i + 1) + round + (round ? j : 0)) % l.length)));
  for (let k = 0, n = 0; out.length < max && n < max * 20; n++) { k = (k + 0.6180339887498949) % 1; add(at(Math.floor(k * total))); }
  return out;
}

// Calling unknown code with made-up inputs is only safe if it cannot touch anything. Refuse everything else.
const JS_IMPURE = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|localStorage|sessionStorage|indexedDB|require|eval|Function|Deno|Bun|globalThis|document|window|navigator)\b|\bprocess\.(?!env\b)|\bimport\s*\(|\bDate\.now\b|\bnew Date\(\s*\)|\bMath\.random\b|\bcrypto\b|\bset(Timeout|Interval)\b/;
const NODE_IO = /from\s*['"](node:)?(fs|fs\/promises|child_process|net|http|http2|https|dgram|tls|cluster|worker_threads|dns|vm|os|process|inspector)['"]/;
const GO_OK = new Set(['fmt', 'strings', 'strconv', 'math', 'sort', 'errors', 'unicode', 'unicode/utf8', 'slices', 'maps', 'bytes', 'regexp', 'math/bits', 'cmp', 'html', 'net/url', 'path']);

function closure(fns, name) { // the function and every same-package function it can reach
  const by = new Map(fns.map((f) => [f.name, f])), seen = new Set(), todo = [name];
  while (todo.length) { const f = by.get(todo.pop()); if (!f || seen.has(f)) continue; seen.add(f); for (const w of f.body.matchAll(/[A-Za-z_$][\w$]*/g)) if (by.has(w[0]) && !seen.has(by.get(w[0]))) todo.push(w[0]); }
  return [...seen];
}
export function goImpure(files, name) {
  const fns = files.flatMap((s) => functionsIn(s, 'go')), imports = files.flatMap((s) => [...s.matchAll(/^\s*(?:import\s+)?(?:([\w.]+)\s+)?"([^"\n]+)"\s*$/gm)].map((x) => [x[1] ?? x[2].split('/').at(-1), x[2]]));
  for (const f of closure(fns, name)) {
    const m = mask(f.body, 'go');
    if (/\bgo\s|<-|\bpanic\(|\bprintln\(|\bunsafe\b|fmt\.(Print|Scan|Fprint)/.test(m)) return 'it does I/O or starts goroutines';
    for (const x of m.matchAll(/\b([A-Za-z_]\w*)\.\w+/g)) { const im = imports.find(([n]) => n === x[1]); if (im ? !GO_OK.has(im[1]) : !new RegExp(`\\b${x[1]}\\b\\s*(,\\s*\\w+\\s*)*(:=|\\s[\\w*\\[])|\\bvar\\s+${x[1]}\\b`).test(m)) return `it uses ${x[0]}`; }
  }
  return null;
}
function jsImpure(texts, name) {
  const all = texts.flatMap((s) => functionsIn(s, 'js'));
  if (texts.some((s) => NODE_IO.test(s))) return 'its module uses Node I/O';
  for (const f of closure(all, name)) { const x = JS_IMPURE.exec(mask(f.body, 'js')); if (x) return `it uses ${x[0].trim()}`; }
  for (const s of texts) { let top = mask(s, 'js'); for (const f of functionsIn(s, 'js').reverse()) top = top.slice(0, f.start) + top.slice(f.end); const x = JS_IMPURE.exec(top); if (x) return `loading its module uses ${x[0].trim()}`; }
  return null;
}

// Runs calls = [{name, args}] against one version of a file. Returns { ok, out: ["json"...] } or { ok:false, why }.
export async function callAll({ root, dir, path, calls, env, goFiles }) {
  const lang = langOf(path), tmp = mkdtempSync(join(tmpdir(), 'wt-call-')), names = [...new Set(calls.map((c) => c.name))];
  try {
    if (lang === 'go') {
      const pkgDir = dirname(join(root, path)), src = readFileSync(join(root, path), 'utf8'), pkg = /^package (\w+)/m.exec(src)?.[1], fns = goFiles.flatMap((s) => functionsIn(s, 'go'));
      for (const n of names) { const w = goImpure(goFiles, n); if (w) return { ok: false, why: w }; }
      const lit = (v, t) => (Array.isArray(v) ? `${t}{${v.map((x) => lit(x, t.slice(2))).join(', ')}}` : JSON.stringify(v)), file = join(pkgDir, 'zz_watertight_test.go');
      const lines = calls.map((c) => { const f = fns.find((x) => x.name === c.name); return `\twtTry(func() []any { return wtAll(${c.name}(${c.args.map((a, i) => lit(a, f.params[i]?.type.replace(/^\.\.\./, '[]') ?? '')).join(', ')})) })`; });
      writeFileSync(file, `package ${pkg}\n\nimport (\n\twtj "encoding/json"\n\twtf "fmt"\n\twtt "testing"\n)\n\nfunc wtAll(v ...any) []any { return v }\nfunc wtTry(f func() []any) {\n\tdefer func() {\n\t\tif r := recover(); r != nil {\n\t\t\twtf.Println("WT>\\"panics\\"")\n\t\t}\n\t}()\n\tv := f()\n\tfor i := range v {\n\t\tif e, ok := v[i].(error); ok && e != nil {\n\t\t\tv[i] = "error: " + e.Error()\n\t\t}\n\t}\n\tvar b []byte\n\tvar err error\n\tif len(v) == 1 {\n\t\tb, err = wtj.Marshal(v[0])\n\t} else {\n\t\tb, err = wtj.Marshal(v)\n\t}\n\tif err != nil {\n\t\tb, _ = wtj.Marshal(wtf.Sprint(v...))\n\t}\n\twtf.Println("WT>" + string(b))\n}\n\nfunc TestZZWatertight(t *wtt.T) {\n${lines.join('\n')}\n}\n`);
      const r = await sh(`go test -count=1 -run '^TestZZWatertight$' -v .`, { cwd: pkgDir, timeoutMs: 120_000, env }); rmSync(file, { force: true });
      return collect(r, calls.length);
    }
    writeFileSync(join(tmp, 'calls.json'), JSON.stringify(calls));
    if (lang === 'py') return collect(await sh(`python3 ${quote(join(HERE, 'driver.py'))} call ${quote(join(root, dir))} ${quote(join(root, path))} ${quote(join(tmp, 'calls.json'))}`, { cwd: tmp, timeoutMs: 30_000, env }), calls.length);
    const b = await sh(`node ${quote(join(HERE, 'driver.mjs'))} bundle ${quote(join(root, dir))} ${quote(join(root, path))} ${quote(tmp)}`, { cwd: join(root, dir), timeoutMs: 60_000, env });
    if (!b.ok) return { ok: false, why: 'it could not be loaded on its own' };
    const texts = JSON.parse(readFileSync(join(tmp, 'inputs.json'), 'utf8')).map((p) => readFileSync(p, 'utf8'));
    for (const n of names) { const w = jsImpure(texts, n); if (w) return { ok: false, why: w }; }
    const entry = existsSync(join(tmp, 'bundle.mjs')) ? join(tmp, 'bundle.mjs') : join(root, path);
    // The permission flag blocks file writes and child processes even if the checks above missed something.
    return collect(await sh(`node --permission --allow-fs-read='*' --no-warnings ${quote(join(HERE, 'driver.mjs'))} call ${quote(entry)} ${quote(join(tmp, 'calls.json'))}`, { cwd: tmp, timeoutMs: 30_000, env }), calls.length);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
function collect(r, n) {
  const out = r.out.split('\n').filter((l) => l.startsWith('WT>')).map((l) => l.slice(3));
  return out.length === n ? { ok: true, out } : { ok: false, why: r.timedOut ? 'it did not finish in time' : 'it could not be run on its own' };
}
export const showCall = (name, args) => `${name}(${args.map((a) => JSON.stringify(a)).join(', ')})`;
export const siblings = (list, read, path) => list.filter((p) => dirname(p) === dirname(path) && p.endsWith('.go') && !p.endsWith('_test.go')).map(read).filter(Boolean);
export const pyList = async (file, env) => { const r = await sh(`python3 ${quote(join(HERE, 'driver.py'))} list ${quote(file)}`, { timeoutMs: 20_000, env }); try { return JSON.parse(r.out.split('\n').find((l) => l.startsWith('WT>')).slice(3)); } catch { return []; } };
export { basename };
