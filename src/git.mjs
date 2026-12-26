import { execFileSync } from 'node:child_process';

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}
export function show(cwd, ref, path) {
  try { return git(cwd, 'show', `${ref}:${path}`); } catch { return null; }
}

// [{status:'A'|'M'|'D'|'R', path, oldPath, added:[{line,text}], removed:[text], gone:[line in the old file]}]
export function changes(cwd, base, head) {
  const raw = git(cwd, 'diff', '--name-status', '-z', '-M', base, head).split('\0');
  const files = [];
  for (let i = 0; i < raw.length - 1;) {
    const s = raw[i++][0];
    if (s === 'R' || s === 'C') { const oldPath = raw[i++]; files.push({ status: s === 'C' ? 'A' : 'R', oldPath, path: raw[i++] }); }
    else { const path = raw[i++]; files.push({ status: s === 'T' ? 'M' : s, path, oldPath: path }); }
  }
  for (const f of files) {
    const paths = f.status === 'R' ? [f.oldPath, f.path] : [f.path];
    Object.assign(f, parseHunks(git(cwd, '-c', 'core.quotepath=off', 'diff', '-U0', '-M', '--no-color', '--no-ext-diff', base, head, '--', ...paths)));
  }
  return files;
}

export function parseHunks(diff) {
  const added = [], removed = [], gone = [], was = new Map();
  let n = 0, o = 0, inHunk = false, minus = [], plus = [];
  const close = () => { pair(minus, plus, was); minus = []; plus = []; };
  for (const l of diff.split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m || l.startsWith('diff --git')) close();
    if (m) { o = +m[1]; n = +m[2]; inHunk = true; continue; }
    if (l.startsWith('diff --git')) { inHunk = false; continue; }
    if (!inHunk) continue;
    if (l[0] === '+') { added.push({ line: n, text: l.slice(1) }); plus.push([n++, l.slice(1)]); }
    else if (l[0] === '-') { removed.push(l.slice(1)); gone.push(o++); minus.push(l.slice(1)); }
  }
  close();
  return { added, removed, gone, was };
}

const tokens = (s) => s.match(/\w+|\s+|[^\w\s]/g) ?? [];

/** The parts of a line that were in the old one too, in the same order: [[from, to, which word of the old line], ...]. */
export function kept(old, line) {
  const a = tokens(old.trim()).filter((t) => t.trim()), b = [];
  for (const m of line.matchAll(/\w+|[^\w\s]/g)) b.push([m[0], m.index]);
  const best = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i][j] = a[i] === b[j][0] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j][0] && best[i][j] === best[i + 1][j + 1] + 1) { out.push([b[j][1], b[j][1] + a[i].length, i]); i++; j++; }
    else if (best[i + 1][j] >= best[i][j + 1]) i++; else j++;
  }
  return Object.assign(out, { words: a.length });
}

// Which old line each new one is a rewrite of, if it still is mostly the same.
function pair(minus, plus, was) {
  if (!minus.length || minus.length * plus.length > 250_000) return;
  const words = (s) => tokens(s).filter((t) => t.trim()), old = minus.map((text) => [text, words(text)]);
  for (const [n, text] of plus) {
    const now = words(text), count = new Map();
    for (const w of now) count.set(w, (count.get(w) ?? 0) + 1);
    let best = 0, from = null;
    for (const [t, ws] of old) {
      const left = new Map(count); let same = 0;
      for (const w of ws) if (left.get(w) > 0) { left.set(w, left.get(w) - 1); same++; }
      const score = same / Math.max(ws.length, now.length);
      if (score > best) { best = score; from = t; }
    }
    if (best >= 0.5) was.set(n, from);
  }
}
