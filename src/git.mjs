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
  const added = [], removed = [], gone = [];
  let n = 0, o = 0, inHunk = false;
  for (const l of diff.split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m) { o = +m[1]; n = +m[2]; inHunk = true; continue; }
    if (l.startsWith('diff --git')) { inHunk = false; continue; }
    if (!inHunk) continue;
    if (l[0] === '+') added.push({ line: n++, text: l.slice(1) });
    else if (l[0] === '-') { removed.push(l.slice(1)); gone.push(o++); }
  }
  return { added, removed, gone };
}
