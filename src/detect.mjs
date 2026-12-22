// Decides what kind of file each change is, and which commands prove each project.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const TEST = [/\.(test|spec|cy)\.[cm]?[jt]sx?$/, /_test\.(go|py)$/, /(^|\/)test_[^/]+\.py$/, /(^|\/)conftest\.py$/, /(^|\/)(__tests__|__mocks__|__snapshots__|tests?|e2e|cypress|testdata|fixtures)\//, /\.snap$/];
const SOURCE = /\.([cm]?[jt]sx?|go|py|vue|svelte)$/;
const UI = /\.(tsx|jsx|vue|svelte|css|scss|sass|less|html)$/;
const CONFIGISH = /(^|\/)([^/]+\.config\.[cm]?[jt]s|\.eslintrc[^/]*)$|\.d\.ts$/;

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
    if (!map.typecheck && has('tsconfig.json') && deps.typescript) p.commands.typecheck = 'npx --no-install tsc --noEmit';
  } else if (has('go.mod')) {
    p.kind = 'go';
    p.commands = { lint: 'go vet ./...', build: 'go build ./...', test: 'go test ./...' };
  } else if (MANIFESTS.slice(2).some(has)) {
    p.kind = 'python';
    const text = MANIFESTS.slice(2).concat('requirements-dev.txt').filter(has).map((f) => readFileSync(join(root, dir, f), 'utf8')).join('\n');
    const extra = /^\s*(dev|tests?)\s*=\s*\[/m.exec(text)?.[1];
    const what = [has('requirements.txt') && '-r requirements.txt', has('requirements-dev.txt') && '-r requirements-dev.txt', (has('pyproject.toml') && /^\[(project|build-system)\]/m.test(text) || has('setup.py')) && (extra ? `-e '.[${extra}]'` : '-e .')].filter(Boolean).join(' ');
    if (what) p.install = { dir, cmd: `python3 -m venv --system-site-packages .venv && .venv/bin/python -m pip install -q ${what}` };
    p.commands.test = /pytest/.test(text) || has('pytest.ini') ? 'python3 -m pytest -q' : 'python3 -m unittest';
    if (/ruff/.test(text)) p.commands.lint = 'python3 -m ruff check .';
    if (/mypy/.test(text)) p.commands.typecheck = 'python3 -m mypy .';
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
  return { ...p, commands, install: o.install === false ? null : o.install ? { dir: p.dir, cmd: o.install } : p.install, mutationTest: o.mutationTest };
}
