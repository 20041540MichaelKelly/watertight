// Decides what kind of file each change is, and which commands prove each project.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { quote } from './exec.mjs';

const TEST = [/\.(test|spec|cy)(-d)?\.[cm]?[jt]sx?$/, /(^|\/)tests?\.[cm]?[jt]sx?$/, /(^|\/)specs?\/.*\.[cm]?[jt]sx?$/, /_test\.(go|py|ts)$/, /(^|\/)test_[^/]+\.py$/, /(^|\/)conftest\.py$/, /(^|\/)(__tests__|__mocks__|__snapshots__|tests?|e2e|cypress|testdata|fixtures)\//, /\.snap$/];
const SOURCE = /\.([cm]?[jt]sx?|go|py|vue|svelte)$/;
const UI = /\.(tsx|jsx|vue|svelte|css|scss|sass|less|html)$/;
const CONFIGISH = /(^|\/)([^/]+\.config\.[cm]?[jt]s|\.eslintrc[^/]*)$|\.d\.[cm]?ts$|(^|\/)(bench(marks?)?|examples?)\//;

export const isTest = (p) => TEST.some((r) => r.test(p));
export const isSource = (p) => SOURCE.test(p) && !isTest(p) && !CONFIGISH.test(p);
export const isUi = (p) => UI.test(p) && !isTest(p);

const MANIFESTS = ['package.json', 'go.mod', 'pyproject.toml', 'setup.py', 'requirements.txt'];

export function projectDirFor(root, file) {
  let d = dirname(file);
  for (;;) {
    if (MANIFESTS.some((m) => existsSync(join(root, d, m)))) return d;
    if (d === '.') return null;
    d = dirname(d);
  }
}

function lockDir(root, dir) {
  const locks = { 'pnpm-lock.yaml': 'pnpm install --frozen-lockfile', 'yarn.lock': 'yarn install --frozen-lockfile', 'package-lock.json': 'npm ci --no-audit --no-fund', 'npm-shrinkwrap.json': 'npm ci --no-audit --no-fund' };
  for (let d = dir; ; d = dirname(d)) {
    for (const [f, cmd] of Object.entries(locks)) if (existsSync(join(root, d, f))) return { dir: d, cmd };
    if (d === '.') return null;
  }
}

function section(toml, name) {
  const lines = toml.split('\n'), at = lines.findIndex((l) => l.replace(/\s|#.*/g, '') === `[${name}]`);
  if (at < 0) return [];
  const rest = lines.slice(at + 1), end = rest.findIndex((l) => /^\[/.test(l));
  return rest.slice(0, end < 0 ? undefined : end);
}
const pip = (what, own, groups, pytest, more) => `python3 -m venv ${own ? '' : '--system-site-packages '}.venv && .venv/bin/python -m pip install -q ${groups.length ? `'pip>=25.1' && .venv/bin/python -m pip install -q ` : ''}${[what, ...more.map(quote)].join(' ')}${own && pytest ? ' pytest' : ''}`;

// Poetry keeps what the tests need in a table of its own, with its own way of writing versions, which pip cannot read.
export function poetryTests(toml) {
  return ['tool.poetry.group.dev.dependencies', 'tool.poetry.group.test.dependencies', 'tool.poetry.group.tests.dependencies', 'tool.poetry.dev-dependencies'].flatMap((n) => section(toml, n)).map((l) => {
    const m = /^\s*["']?([\w.-]+)["']?\s*=\s*(?:["']([^"']*)["']|\{(.*)\})/.exec(l); if (!m || /\b(git|path|url)\s*=/.test(m[3] ?? '')) return null;
    const v = (m[2] ?? /version\s*=\s*["']([^"']*)["']/.exec(m[3])?.[1] ?? '*').trim(), extras = /extras\s*=\s*\[([^\]]*)\]/.exec(m[3] ?? '')?.[1].replace(/["'\s]/g, '');
    return m[1] + (extras ? `[${extras}]` : '') + v.split(',').map((x) => version(x.trim())).filter(Boolean).join(',');
  }).filter(Boolean);
}
function version(v) {
  const n = v.replace(/^[\^~]/, '').split('.').map(Number);
  if (v === '*' || v === '') return '';
  if (/^[\^~]\d+(\.\d+)*$/.test(v)) { const k = v[0] === '~' ? Math.min(1, n.length - 1) : Math.max(0, n.findIndex((x) => x > 0)); return `>=${n.join('.')},<${n.slice(0, k).concat(n[k] + 1).join('.')}`; }
  return /^\d/.test(v) ? `==${v}` : v;
}

// The lists in one section of a pyproject.toml that hold what the tests need.
function named(toml, name) {
  // A table can also be written a line at a time in the one above it: optional-dependencies.tests = [
  const [above, last] = name.split('.'), dotted = last ? section(toml, above).map((l) => new RegExp(`^\\s*${last}\\s*\\.\\s*["']?(dev|tests?|testing)["']?\\s*=\\s*\\[`).exec(l)?.[1]).filter(Boolean) : [];
  return dotted.concat(section(toml, name).map((l) => /^\s*["']?(dev|tests?|testing)["']?\s*=\s*\[/.exec(l)?.[1]).filter(Boolean));
}

const TAKES = /^(-c|-r|--(config|project|projects|root|dir|environment|env|pool|mode|import|require|loader|conditions|setupFiles|globals|rootDir|preset))$/;
/**
 * The part of a test script that runs the tests, as { name, cmd }, ready for file names to be added. Scripts often lint
 * and check types first, or call each other. Asking a few test files one thing needs none of that.
 */
export function runner(script, scripts = {}, deep = 0) {
  for (const part of (script ?? '').split(/\s*(?:&&|;)\s*/)) {
    const words = part.trim().split(/\s+/), front = [];
    while (/^\w+=/.test(words[0]) || words[0] === 'cross-env') { const w = words.shift(); if (w !== 'cross-env') front.push(w); }
    const by = /^(npm|pnpm|yarn|bun|npx|bunx)$/.test(words[0]) ? words.shift() : null;
    if (by) while (/^(run|exec|-s|--silent|--no-install|--)$/.test(words[0])) words.shift();
    if (by && scripts[words[0]] && deep < 3) { const r = runner(scripts[words[0]], scripts, deep + 1); if (r) return { ...r, cmd: [...front, r.cmd].join(' ') }; continue; }
    const flags = (ws, drop) => { const out = []; for (let i = 0; i < ws.length; i++) if (ws[i][0] === '-' && !drop.test(ws[i])) { out.push(ws[i]); if (TAKES.test(ws[i]) && ws[i + 1]) out.push(ws[++i]); } return out; };
    const [first, ...rest] = words, tell = (name, ...cmd) => ({ name, cmd: [...front, ...cmd].join(' ') });
    if (first === 'vitest') return tell('vitest', 'vitest run', ...flags(rest, /^--(run|watch|typecheck|coverage|ui)\b|^-w$/));
    if (first === 'jest') return tell('jest', 'jest', ...flags(rest, /^--(watch|coverage)|^--findRelatedTests/));
    if (first === 'node') {
      const i = rest.findIndex((w) => /(^|\/)jest(\.js)?$/.test(w)); if (i >= 0) return tell('jest', 'node', ...rest.slice(0, i + 1), ...flags(rest.slice(i + 1), /^--(watch|coverage)/));
      if (rest.includes('--test')) return tell('node', 'node', ...flags(rest, /^--(watch|experimental-test-coverage|test-coverage)/));
    }
  }
  return null;
}

// Commands for one project directory, read from the tree at `root`.
export function detectProject(root, dir) {
  const has = (f) => existsSync(join(root, dir, f));
  const p = { dir, kind: 'unknown', install: null, commands: {} };
  if (has('package.json')) {
    let pkg = {};
    try { pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')); } catch { p.broken = 'package.json is not valid JSON'; }
    const s = pkg.scripts ?? {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    p.kind = 'node';
    const lock = lockDir(root, dir);
    if (lock) p.install = lock;
    else if (Object.keys(deps).length) p.install = { dir, cmd: 'npm install --no-audit --no-fund' };
    const pick = (...names) => names.find((n) => s[n]);
    const map = { lint: pick('lint'), typecheck: pick('typecheck', 'type-check', 'tsc', 'check-types'), build: pick('build'), test: pick('test:ci', 'test:unit', 'test'), e2e: pick('test:e2e', 'e2e') };
    for (const [k, n] of Object.entries(map)) if (n) p.commands[k] = `npm run -s ${n}`;
    if (/no test specified/.test(s[map.test] ?? '')) delete p.commands.test;
    p.runner = runner(s[map.test], s);
    if (!map.typecheck && has('tsconfig.json') && deps.typescript) p.commands.typecheck = 'npx --no-install tsc --noEmit';
  } else if (has('go.mod')) {
    p.kind = 'go';
    p.commands = { lint: 'go vet ./...', build: 'go build ./...', test: 'go test ./...' };
  } else if (MANIFESTS.slice(2).some(has)) {
    p.kind = 'python';
    const text = MANIFESTS.slice(2).concat('requirements-dev.txt').filter(has).map((f) => readFileSync(join(root, dir, f), 'utf8')).join('\n');
    const toml = has('pyproject.toml') ? readFileSync(join(root, dir, 'pyproject.toml'), 'utf8') : '';
    const extras = named(toml, 'project.optional-dependencies'), groups = named(toml, 'dependency-groups');
    const files = ['requirements.txt', ...['dev', 'test', 'tests'].flatMap((n) => [`requirements-${n}.txt`, `${n}-requirements.txt`, `requirements/${n}.txt`])].filter(has);
    const what = [...files.map((f) => `-r ${f}`), ...groups.map((g) => `--group ${g}`), (/^\[(project|build-system)\]/m.test(toml) || has('setup.py')) && (extras.length ? `-e '.[${extras}]'` : '-e .')].filter(Boolean).join(' ');
    // Dependency groups need pip 25.1, which is newer than what many Pythons ship with.
    const pytest = /pytest/.test(text) || has('pytest.ini') || files.some((f) => /pytest/.test(readFileSync(join(root, dir, f), 'utf8')));
    // A project that lists its test tools gets only those. One that does not may be counting on what the machine has.
    const own = extras.length || groups.length || files.some((f) => f !== 'requirements.txt');
    const poetry = poetryTests(toml);
    // A lock file says exactly which versions the project is tested with. The newest ones may not suit it.
    if (has('uv.lock') && /^\[project\]/m.test(toml)) p.install = { dir, cmd: `if command -v uv > /dev/null; then UV_PYTHON_DOWNLOADS=never uv sync -q --frozen --python python3 ${[...groups.map((g) => `--group ${g}`), ...extras.map((e) => `--extra ${e}`)].join(' ')} && (.venv/bin/python -c 'import pytest' 2> /dev/null || uv pip install -q --python .venv/bin/python pytest); else ${pip(what, own, groups, pytest, poetry)}; fi` };
    else if (what) p.install = { dir, cmd: pip(what, own || poetry.length, groups, pytest, poetry) };
    p.commands.test = pytest ? 'python3 -m pytest -q' : 'python3 -m unittest';
    if (/ruff/.test(text)) p.commands.lint = 'python3 -m ruff check --no-fix .';
    const scoped = section(toml, 'tool.mypy').some((l) => /^\s*(files|packages|modules)\s*=/.test(l)) || has('mypy.ini') && /^\s*(files|packages|modules)\s*=/m.test(readFileSync(join(root, dir, 'mypy.ini'), 'utf8'));
    if (/mypy/.test(text)) p.commands.typecheck = `python3 -m mypy${scoped ? '' : ' .'}`;
  }
  return p;
}

export const DEFAULTS = {
  projects: {},        // { "web": { "install": "...", "commands": { "test": "...", "lint": false }, "mutationTest": "npx vitest related --run {file}" } }
  prepare: [],         // ["yarn build:shared"]  runs from the repo root after installing, in every checkout
  always: [],          // [{ "name": "schema check", "run": "npx prisma validate", "dir": "." }]  runs whatever the PR touches
  existingBehaviour: 'approve', // 'approve': a person confirms when existing answers or screens change. 'show': only report it.
  requireExamples: false,       // true: every PR must link an issue that contains examples of the right answer
  selfApprove: false,           // true: the PR author may approve their own changes (for people working alone)
  criteria: { repeat: 3, mutationScore: 0.8, maxMutants: 40, mutationMinutes: 15, commandMinutes: 10, failToPass: true, uiNeedsProbe: false },
};

export function loadConfig(text) {
  const c = text ? JSON.parse(text) : {};
  const known = Object.keys(DEFAULTS), bad = Object.keys(c).filter((k) => !known.includes(k) && k !== '$schema');
  const badC = Object.keys(c.criteria ?? {}).filter((k) => !(k in DEFAULTS.criteria));
  if (bad.length || badC.length) throw new Error(`watertight.config.json has unknown keys: ${[...bad, ...badC.map((k) => 'criteria.' + k)].join(', ')}`);
  return { ...DEFAULTS, ...c, criteria: { ...DEFAULTS.criteria, ...c.criteria } };
}

export function applyOverrides(p, config) {
  const o = config.projects[p.dir];
  if (!o) return p;
  const commands = { ...p.commands, ...o.commands };
  for (const k of Object.keys(commands)) if (!commands[k]) delete commands[k];
  return { ...p, commands, ...(o.commands?.test ? { runner: runner(o.commands.test) } : {}), install: o.install === false ? null : o.install ? { dir: p.dir, cmd: o.install } : p.install, mutationTest: o.mutationTest };
}
