// Company mode: one central repo, thin workflows everywhere else.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url)), read = (p) => readFileSync(join(root, p), 'utf8');
const made = []; after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'wt-org-')); made.push(d); return d; };
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' }).toString();
const init = (cwd, ...a) => spawnSync('node', [join(root, 'src/cli.mjs'), 'init', ...a], { cwd, encoding: 'utf8' });

test('init --from writes two filled-in workflows and no copy of the gate', () => {
  const d = tmp(); git(d, 'init', '-q');
  assert.equal(init(d, '--from', 'acme/watertight@v1', '--runner', 'self-hosted,linux').status, 0);
  const g = readFileSync(join(d, '.github/workflows/watertight.yml'), 'utf8'), r = readFileSync(join(d, '.github/workflows/watertight-report.yml'), 'utf8');
  assert.match(g, /uses: acme\/watertight@v1\n/); assert.match(r, /uses: acme\/watertight\/report@v1\n/);
  for (const f of [g, r]) { assert.match(f, /runs-on: \[self-hosted, linux\]\n/); assert.ok(!f.includes('__')); }
  assert.match(g, /draft == false/); assert.match(r, /statuses: write/); assert.ok(!existsSync(join(d, '.watertight')));
});
test('init refuses values that are not a repo reference or a label', () => {
  const d = tmp(); git(d, 'init', '-q');
  for (const a of [['--from', 'acme'], ['--from', 'a/b@v1\n  evil: x'], ['--from', 'a/b@v1', '--runner', 'x]\ny'], ['--runner', 'big']]) assert.equal(init(d, ...a).status, 2, a.join(' '));
  assert.ok(!existsSync(join(d, '.github')));
});
test('the shared report action is the same code as the standalone workflow', () => {
  const js = (s) => s.split('script: |\n')[1].split('\n').map((l) => l.trim()).join('\n').trim();
  assert.equal(js(read('report/action.yml')), js(read('templates/watertight-report.yml')));
});
test('the shared action judges a merge commit using its own copy of the gate', () => {
  const step = read('action.yml').split('run: |\n')[1].split('\n').map((l) => l.slice(8)).join('\n');
  const run = (d) => { const out = tmp(); const r = spawnSync('bash', ['-e', '-c', step], { cwd: d, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '', GITHUB_ACTION_PATH: root, RUNNER_TEMP: out, CI: 'true' } }); return { ...r, out }; };
  const d = tmp(), put = (o) => { for (const [k, v] of Object.entries(o)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); } git(d, 'add', '-A'); git(d, 'commit', '-qm', 'c'); };
  const t = (b) => `import test from 'node:test';import assert from 'node:assert/strict';import { f } from './f.js';\ntest('t', () => { ${b} });\n`;
  git(d, 'init', '-qb', 'main');
  put({ 'package.json': '{"type":"module","scripts":{"test":"node --test"}}', 'f.js': 'export const f = (n) => n;\n', 'f.test.js': t('assert.equal(f(1), 1);'), 'watertight.config.json': '{"criteria":{"repeat":1}}' });
  const merge = (body) => { git(d, 'checkout', '-q', '-B', 'pr', 'main'); put({ 'f.js': 'export const f = (n) => n;\nexport const g = (n) => (n >= 10 ? 0 : n);\n', 'f.test.js': t('assert.equal(f(1), 1);'), 'g.test.js': t(body).replace('{ f }', '{ g }') }); git(d, 'checkout', '-q', '--detach', 'main'); git(d, 'merge', '-q', '--no-ff', 'pr', '-m', 'm'); };
  const good = 'assert.equal(g(1), 1); assert.equal(g(9), 9); assert.equal(g(10), 0);';
  merge(good); assert.match(run(d).stdout, /not judged/);
  git(d, 'checkout', '-q', 'main'); put({ '.github/workflows/watertight.yml': 'name: Watertight\n' });
  merge(good); const ok = run(d); assert.equal(ok.status, 0, ok.stdout + ok.stderr); assert.ok(existsSync(join(ok.out, 'watertight-out/report.md')));
  merge('g(10); assert.equal(g(1), 1);'); assert.equal(run(d).status, 1);
});

test('both modes read the linked issue with the same code', () => {
  const js = (s) => s.split('- name: Read the linked issue')[1].split('script: |\n')[1].split(/\n\s*- name:/)[0].split('\n').map((l) => l.trim()).join('\n');
  assert.equal(js(read('action.yml')), js(read('templates/watertight.yml')));
});
