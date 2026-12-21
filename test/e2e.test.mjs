// Each test builds a real git repo, opens a "PR", and runs the whole gate on it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { prove } from '../src/gates.mjs';
import { findChrome } from '../src/probe.mjs';

const made = []; after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const PKG = JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --test' } });
const BASE = { 'package.json': PKG, 'fee.js': 'export const fee = (n) => n;\n', 'fee.test.js': t(`assert.equal(fee(5), 5);`), 'watertight.config.json': '{"criteria":{"repeat":2}}' };
function t(body, imp = 'fee') { return `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${imp} } from './fee.js';\ntest('t', () => {\n  ${body}\n});\n`; }

async function pr(base, change, opts = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'wt-test-')); made.push(repo);
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'pipe' }).toString();
  const put = (fs) => { for (const [p, c] of Object.entries(fs)) { if (c === null) rmSync(join(repo, p)); else { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), c); } } g('add', '-A'); g('commit', '-qm', 'c'); };
  g('init', '-qb', 'main'); put(base); g('checkout', '-qb', 'pr'); put(change);
  const r = await prove({ repo, base: 'main', ...opts });
  assert.equal(g('status', '--porcelain'), '', 'the repo is left untouched'); assert.equal(g('worktree', 'list').trim().split('\n').length, 1);
  return { ...r, g: Object.fromEntries(r.gates.map((x) => [x.id, x])) };
}
const FEE = 'export const fee = (n) => {\n  if (n > 100) {\n    return n - 10;\n  }\n  return n;\n};\n';
const GOOD = t(`assert.equal(fee(5), 5); assert.equal(fee(100), 100); assert.equal(fee(101), 91);`);

test('a well tested change passes', async () => {
  const r = await pr(BASE, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.gates, null, 1)); assert.equal(r.g.mutation.stats.survived, 0);
});
test('tests that run the code without checking it fail', async () => {
  const r = await pr(BASE, { 'fee.js': FEE, 'fee.test.js': t(`assert.equal(fee(5), 5); fee(101);`) });
  assert.equal(r.verdict, 'fail'); assert.equal(r.g.tests.status, 'pass'); assert.equal(r.g.mutation.status, 'fail');
  assert.equal(r.g.failtopass.status, 'fail'); assert.ok(r.g.mutation.failures[0].before);
});
test('a failing test is reported and later checks are blocked, not passed', async () => {
  const r = await pr(BASE, { 'fee.js': 'export const fee = (n) => n + 1;\n' });
  assert.equal(r.verdict, 'fail'); assert.match(r.g.tests.failures[0].output, /6 !== 5/); assert.equal(r.g.mutation.status, 'unknown');
});
test('flaky tests are called flaky', async () => {
  const mark = join(tmpdir(), `wt-flake-${process.pid}`); made.push(mark);
  const r = await pr(BASE, { 'fee.js': FEE, 'fee.test.js': GOOD, 'z.test.js': `import test from 'node:test';import fs from 'node:fs';test('z',()=>{if(fs.existsSync(${JSON.stringify(mark)}))throw new Error('second run');fs.writeFileSync(${JSON.stringify(mark)},'')});` });
  assert.match(r.g.tests.failures[0].what, /Flaky/);
});
test('a PR cannot lower the bar it is judged by', async () => {
  const r = await pr(BASE, { 'fee.js': FEE, 'fee.test.js': t(`assert.equal(fee(5), 5); fee(101);`), 'watertight.config.json': '{"criteria":{"mutationScore":0,"failToPass":false}}' });
  assert.equal(r.criteria.mutationScore, 0.8); assert.equal(r.g.integrity.status, 'fail'); assert.equal(r.g.mutation.status, 'fail');
});
test('gutting the test script does not help', async () => {
  const r = await pr(BASE, { 'fee.js': FEE, 'package.json': PKG.replace('node --test', 'true') });
  assert.equal(r.verdict, 'fail'); assert.equal(r.g.mutation.status, 'fail');
});
test('code with no test command fails', async () => {
  const r = await pr({ 'package.json': '{"name":"x"}', 'a.js': 'let a = 1;\n' }, { 'a.js': 'let a = 2;\n' });
  assert.equal(r.verdict, 'fail'); assert.match(r.g.tests.failures[0].what, /no test command/);
});
test('refactor: same behaviour passes, changed behaviour fails', async () => {
  const base = { ...BASE, 'fee.js': FEE, 'fee.test.js': GOOD };
  const ok = await pr(base, { 'fee.js': 'export const fee = (n) => (n > 100 ? n - 10 : n);\n' }, { intent: 'refactor' });
  assert.equal(ok.verdict, 'pass', JSON.stringify(ok.gates, null, 1));
  const no = await pr(base, { 'fee.js': FEE.replace('100', '50'), 'fee.test.js': t(`assert.equal(fee(5), 5); assert.equal(fee(50), 50); assert.equal(fee(51), 41);`) }, { intent: 'refactor' });
  assert.equal(no.g.failtopass.status, 'fail'); assert.match(no.g.failtopass.failures[0].what, /previous version/);
});
test('always-commands run whatever the PR touches', async () => {
  const r = await pr({ ...BASE, 'watertight.config.json': '{"always":[{"name":"schema","run":"echo bad schema; exit 3"}]}' }, { 'README.md': 'hi' });
  assert.equal(r.verdict, 'fail'); assert.match(r.g.commands.failures[0].what, /schema.*code 3/); assert.match(r.g.commands.failures[0].output, /bad schema/);
});
test('docs-only changes do not claim to be proven by tests', async () => {
  const r = await pr(BASE, { 'README.md': 'hi' });
  assert.equal(r.g.tests.status, 'none'); assert.equal(r.g.mutation.status, 'none'); assert.equal(r.verdict, 'pass');
});
test('python: isolated installs, good and weak tests', async () => {
  const base = { 'pyproject.toml': '[project]\nname="p"\nversion="0"\n', 'p.py': 'def f(n):\n    return n\n', 'test_p.py': 'import unittest\nfrom p import f\nclass T(unittest.TestCase):\n    def test_f(self):\n        self.assertEqual(f(1), 1)\n', 'watertight.config.json': '{"projects":{".":{"install":false}},"criteria":{"repeat":1}}' };
  const code = 'def f(n):\n    if n > 9 and n < 20:\n        return 0\n    return n\n';
  const good = await pr(base, { 'p.py': code, 'test_p.py': base['test_p.py'] + '        self.assertEqual([f(9), f(10), f(19), f(20)], [9, 0, 0, 20])\n' });
  assert.equal(good.verdict, 'pass', JSON.stringify(good.gates, null, 1));
  const weak = await pr(base, { 'p.py': code, 'test_p.py': base['test_p.py'] + '        self.assertIsNotNone(f(10))\n' });
  assert.equal(weak.verdict, 'fail');
});

const server = (json, html = '<h1>hi</h1>') => `import http from 'node:http';\nexport const body = () => (${json});\nif (process.argv[2]) http.createServer((q, s) => { if (q.url === '/api') { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify(body())); } else { s.setHeader('content-type', 'text/html'); s.end(${JSON.stringify(html)}); } }).listen(process.argv[2], '127.0.0.1');\n`;
const stest = (v) => `import test from 'node:test';import assert from 'node:assert/strict';import { body } from './s.js';\ntest('b', () => assert.deepEqual(body(), ${v}));\n`;
const sbase = { 'package.json': PKG, 's.js': server('{ a: 1 }'), 's.test.js': stest('{ a: 1 }'), 'watertight.config.json': '{"criteria":{"repeat":1}}' };
const probes = (port, o) => JSON.stringify({ start: `node s.js ${port}`, url: `http://127.0.0.1:${port}`, startSeconds: 10, ...o });
test('backend probes: new behaviour, wrong answers, and probes that prove nothing', async () => {
  const c = { 's.js': server('{ a: 2 }'), 's.test.js': stest('{ a: 2 }') };
  const go = (port, requests) => pr(sbase, { ...c, 'watertight.probes.json': probes(port, { requests }) });
  assert.equal((await go(4311, [{ path: '/api', expectJson: { a: 2 } }])).g.probes.status, 'pass');
  assert.match((await go(4312, [{ path: '/api', expectJson: { a: 3 } }])).g.probes.failures[0].what, /\$\.a is 2, expected 3/);
  assert.match((await go(4313, [{ path: '/api' }])).g.probes.failures[0].what, /also passes on the old code/);
});
test('UI probes: a page that crashes in the browser fails even with green unit tests', { skip: !findChrome() && 'no Chrome' }, async () => {
  const html = '<h1>Shop</h1><button onclick="document.querySelector(\'h1\').textContent=\'Sold\'">Buy</button>';
  const go = (port, h) => pr(sbase, { 's.js': server('{ a: 2 }', h), 's.test.js': stest('{ a: 2 }'), 'watertight.probes.json': probes(port, { pages: [{ name: 'buy', path: '/', steps: [{ click: 'button' }], expectText: 'Sold' }] }) });
  assert.equal((await go(4321, html)).g.probes.status, 'pass');
  const bad = await go(4322, html + '<script>undefinedThing.x</script>');
  assert.equal(bad.verdict, 'fail'); assert.match(bad.g.probes.failures[0].what, /undefinedThing is not defined/);
});
