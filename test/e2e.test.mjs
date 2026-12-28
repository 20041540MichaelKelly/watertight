// Each test builds a real git repo, opens a "PR", and runs the whole gate on it.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { prove } from '../src/gates.mjs';
import { findChrome } from '../src/probe.mjs';
import { markdown } from '../src/report.mjs';

const made = []; after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const PKG = JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --test' } });
const BASE = { 'package.json': PKG, 'fee.js': 'export const fee = (n) => n;\n', 'fee.test.js': t(`assert.equal(fee(5), 5);`), 'watertight.config.json': '{"criteria":{"repeat":2}}' };
function t(body, imp = 'fee') { return `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${imp} } from './fee.js';\ntest('t', () => {\n  ${body}\n});\n`; }

async function pr(base, change, opts = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'wt-test-')); made.push(repo);
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'pipe' }).toString();
  const put = (fs) => { for (const [p, c] of Object.entries(fs)) { if (c === null) rmSync(join(repo, p)); else { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), c, { mode: opts.exec?.includes(p) ? 0o755 : 0o644 }); } } g('add', '-A'); g('commit', '-qm', 'c'); };
  g('init', '-qb', 'main'); put(base); g('checkout', '-qb', 'pr'); put(change);
  const r = await prove({ repo, base: 'main', ...opts });
  assert.equal(g('status', '--porcelain'), '', 'the repo is left untouched'); assert.equal(g('worktree', 'list').trim().split('\n').length, 1);
  return { ...r, g: Object.fromEntries(r.gates.map((x) => [x.id, x])) };
}
const FEE = 'export const fee = (n) => {\n  if (n > 100) {\n    return n - 10;\n  }\n  return n;\n};\n';
const GOOD = t(`assert.equal(fee(5), 5); assert.equal(fee(100), 100); assert.equal(fee(101), 91);`);

test('a well tested change to existing behaviour passes every check, then waits for a person', async () => {
  const r = await pr(BASE, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.verdict, 'approval', JSON.stringify(r.gates, null, 1)); assert.equal(r.g.mutation.stats.survived, 0); assert.equal(r.g.locked.status, 'pass');
  assert.deepEqual(r.g.behaviour.asks[0].table[0], { call: 'fee(101)', before: '101', after: '91' });
  const shown = await pr({ ...BASE, 'watertight.config.json': '{"existingBehaviour":"show"}' }, { 'fee.js': FEE, 'fee.test.js': GOOD }); assert.equal(shown.verdict, 'pass');
});
test('purely new code with good tests passes without asking anyone', async () => {
  const r = await pr(BASE, { 'vat.js': 'export const vat = (n) => {\n  if (n > 100) return n + 23;\n  return n;\n};\n', 'vat.test.js': t(`assert.equal(vat(100), 100); assert.equal(vat(101), 124);`, 'vat').replace('fee.js', 'vat.js') });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.gates, null, 1)); assert.equal(r.g.behaviour.fresh[0].name, 'vat');
});
test('tests that run the code without checking it fail', async () => {
  const r = await pr(BASE, { 'fee.js': FEE, 'fee.test.js': t(`assert.equal(fee(5), 5); fee(101);`) });
  assert.equal(r.verdict, 'fail'); assert.equal(r.g.tests.status, 'pass'); assert.equal(r.g.mutation.status, 'fail');
  assert.equal(r.g.failtopass.status, 'fail'); assert.ok(r.g.mutation.failures[0].before);
});
test('what a changed line already said is not held against the change', async () => {
  const fee = (x) => `export const cut = (n, twice, up) => (twice ? n * 2 : n) + (up ? 1 : 0);\nexport const fee = (n) => {\n  return cut(${x}, true, true);\n};\n`;
  const old = { ...BASE, 'fee.js': fee('n'), 'fee.test.js': t(`assert.ok(fee(5) > 8);`) };
  const r = await pr(old, { 'fee.js': fee('n - 1'), 'fee.test.js': t(`assert.ok(fee(5) > 7); assert.ok(fee(5) < 10);`) });
  assert.equal(r.g.mutation.status, 'warn', JSON.stringify(r.g.mutation)); assert.match(r.g.mutation.warnings[0].what, /not new/); assert.notEqual(r.verdict, 'fail');
  // Unless nothing about the line is noticed at all.
  const blind = await pr({ ...old, 'fee.test.js': t(`fee(5);`) }, { 'fee.js': fee('m'.replace('m', 'n ')), 'fee.test.js': t(`fee(6);`) });
  assert.equal(blind.g.mutation.status, 'fail', JSON.stringify(blind.g.mutation));
});
test('a time zone mistake that cannot be seen on UTC is looked for away from it', async () => {
  const zone = process.env.TZ; process.env.TZ = 'UTC'; after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const day = (g) => `export const day = (d) => {\n  const date = new Date(d);\n  return date.get${g}();\n};\n`, tests = (more = '') => t(`assert.equal(day('2026-05-03T12:00:00Z'), 3);${more}`, 'day').replace('fee.js', 'day.js');
  const base = { ...BASE, 'day.js': day('Date'), 'day.test.js': tests() };
  const r = await pr(base, { 'day.js': day('UTCDate'), 'day.test.js': tests(` assert.equal(day('2026-05-03T01:00:00Z'), 3);`) });
  assert.equal(r.g.failtopass.status, 'pass', JSON.stringify(r.g.failtopass)); assert.match(r.g.failtopass.summary, /away from UTC/);
  const idle = await pr(base, { 'day.js': day('UTCDate'), 'day.test.js': tests(` assert.equal(day('2026-05-04T12:00:00Z'), 4);`) });
  assert.equal(idle.g.failtopass.status, 'fail', JSON.stringify(idle.g.failtopass));
});
test('a branch for another system is not held against the tests', async () => {
  const body = 'export const fee = (n) => {\n  if (process.platform === "os/2") {\n    return n * 3;\n  }\n  if (n > 100) {\n    return n - 10;\n  }\n  return n;\n};\n';
  const r = await pr(BASE, { 'fee.js': body, 'fee.test.js': GOOD });
  assert.equal(r.g.mutation.status, 'pass', JSON.stringify(r.g.mutation)); assert.equal(r.g.mutation.stats.survived, 0);
  assert.ok(r.notChecked.some((x) => /fee\.js:3 depends on which version or system/.test(x)), JSON.stringify(r.notChecked));
});
test('a failing test is reported and later checks are blocked, not passed', async () => {
  const r = await pr(BASE, { 'fee.js': 'export const fee = (n) => n + 1;\n' });
  assert.equal(r.verdict, 'fail'); assert.match(r.g.tests.failures[0].output, /6 !== 5/); assert.equal(r.g.mutation.status, 'unknown');
});
test('one test that was already red does not hide the rest', async () => {
  const old = { ...BASE, 'old.test.js': `import test from 'node:test'; test('old', () => { throw new Error('red for weeks'); });` };
  const r = await pr(old, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.g.tests.status, 'warn', JSON.stringify(r.g.tests)); assert.match(r.g.tests.warnings[0].what, /already failing/); assert.match(r.g.tests.warnings[0].output, /old/);
  assert.equal(r.g.failtopass.status, 'pass', JSON.stringify(r.g.failtopass)); assert.equal(r.g.mutation.status, 'pass', JSON.stringify(r.g.mutation)); assert.notEqual(r.verdict, 'inconclusive');
  const weak = await pr(old, { 'fee.js': FEE, 'fee.test.js': t(`assert.equal(fee(5), 5);`) });
  assert.equal(weak.verdict, 'fail'); assert.equal(weak.g.mutation.status, 'fail');
  const worse = await pr(old, { 'fee.js': 'export const fee = (n) => n + 1;\n' });
  assert.equal(worse.verdict, 'fail'); assert.match(worse.g.tests.failures[0].what, /makes more of it fail/); assert.doesNotMatch(worse.g.tests.failures[0].output, /old/);
  const mended = await pr({ ...BASE, 'fee.js': 'export const fee = (n) => n + 1;\n', 'fee.test.js': GOOD }, { 'fee.js': FEE, 'other.test.js': GOOD });
  assert.equal(mended.g.failtopass.status, 'pass', JSON.stringify(mended.g.failtopass)); assert.match(mended.g.failtopass.summary, /failed on the old code pass now/);
});
test('a red suite that does not say which tests failed proves nothing', async () => {
  const base = { ...BASE, 'package.json': JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node quiet.config.js' } }), 'quiet.config.js': 'process.exit(1);\n' };
  const r = await pr(base, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.verdict, 'inconclusive'); assert.equal(r.g.tests.status, 'unknown'); assert.match(r.g.tests.summary, /already fail/);
});
test('a lint error that was there before is a warning, and a new one still fails', async () => {
  const lint = `import fs from 'node:fs'; let bad = 0; fs.readFileSync('fee.js', 'utf8').split('\\n').forEach((l, i) => { if (/var /.test(l)) { bad++; console.log('fee.js:' + (i + 1) + ' no var: ' + l.trim()); } }); process.exit(bad ? 1 : 0);`;
  const base = { ...BASE, 'package.json': JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --test', lint: 'node lint.config.js' } }), 'lint.config.js': lint, 'fee.js': 'var a = 1;\nexport const fee = (n) => n;\n' };
  const same = await pr(base, { 'fee.js': '\nvar a = 1;\n' + FEE, 'fee.test.js': GOOD });
  assert.equal(same.g.commands.status, 'warn', JSON.stringify(same.g.commands)); assert.match(same.g.commands.warnings[0].what, /already fails without this change/); assert.equal(same.verdict, 'approval');
  const more = await pr(base, { 'fee.js': 'var a = 1;\nvar b = 2;\n' + FEE, 'fee.test.js': GOOD });
  assert.equal(more.g.commands.status, 'fail'); assert.equal(more.g.commands.failures[0].output, 'fee.js:2 no var: var b = 2;');
});
test('a project that does not install, before or after, is not called broken by the change', async () => {
  const base = { ...BASE, 'watertight.config.json': '{"criteria":{"repeat":1},"projects":{".":{"install":"echo no network; exit 1"}}}' };
  const r = await pr(base, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.verdict, 'inconclusive'); assert.equal(r.g.commands.status, 'unknown'); assert.match(r.g.commands.summary, /with or without this change/); assert.equal(r.g.commands.failures.length, 0);
});
test('a comment, a type or a renamed test is not asked for new evidence', async () => {
  const r = await pr({ ...BASE, 'fee.js': '// teh fee\n' + FEE, 'fee.test.js': GOOD }, { 'fee.js': '// the fee\n' + FEE, 'fee.test.js': GOOD.replace("test('", "test('the ") });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.gates.map((g) => [g.id, g.status, g.summary]))); assert.match(r.g.failtopass.summary, /nothing new to test/);
  const gone = await pr({ ...BASE, 'fee.js': FEE, 'fee.test.js': GOOD }, { 'fee.js': FEE.replace('  if (n > 100) {\n    return n - 10;\n  }\n', ''), 'fee.test.js': t(`assert.equal(fee(5), 5);`) });
  assert.equal(gone.g.failtopass.status, 'fail', 'taking logic away is a change');
});
test('a new function whose test is empty is stopped, and a change with nothing to pin down is shown to a person', async () => {
  const base = { ...BASE, 'fee.js': 'export const NAME = "fee";\nexport const fee = (n) => n;\n' };
  const empty = await pr(base, { 'fee.js': base['fee.js'] + 'export function label(o) {\n  return o.name;\n}\n', 'fee.test.js': base['fee.test.js'] + "test('label', () => { /* TODO */ });\n" });
  assert.equal(empty.g.failtopass.status, 'fail', JSON.stringify(empty.g.failtopass));
  const word = await pr(base, { 'fee.js': base['fee.js'].replace('"fee"', '"charge"'), 'fee.test.js': base['fee.test.js'].replace("test('", "test('the ") });
  assert.equal(word.g.failtopass.status, 'warn', JSON.stringify(word.g.failtopass)); assert.equal(word.g.failtopass.warnings.length, 1);
});
test('a linter that rewrites files does not change what is judged', async () => {
  const fix = `import fs from 'node:fs'; fs.writeFileSync('fee.js', 'export const fee = () => 0;\\n');`;
  const r = await pr({ ...BASE, 'package.json': JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --test', lint: 'node fix.config.js' } }), 'fix.config.js': fix }, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.g.tests.status, 'pass'); assert.equal(r.g.mutation.status, 'pass');
});
test('stopped half way, it leaves nothing running and nothing behind', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'wt-test-')), own = mkdtempSync(join(tmpdir(), 'wt-own-')), pid = join(own, 'pid'); made.push(repo, own);
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'pipe' }).toString();
  g('init', '-qb', 'main'); for (const [p, c] of Object.entries(BASE)) writeFileSync(join(repo, p), c); g('add', '-A'); g('commit', '-qm', 'a'); g('checkout', '-qb', 'pr');
  writeFileSync(join(repo, 'fee.js'), FEE); writeFileSync(join(repo, 'fee.test.js'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pid)}, String(process.pid)); for (;;);\n`); g('add', '-A'); g('commit', '-qm', 'b');
  const p = spawn(process.execPath, [join(import.meta.dirname, '../src/cli.mjs'), 'run', '--base', 'main', '--out', join(own, 'out')], { cwd: repo, env: { ...process.env, TMPDIR: own, NODE_TEST_CONTEXT: '' }, stdio: 'ignore' });
  for (let i = 0; !existsSync(pid) && i < 200; i++) await new Promise((r) => setTimeout(r, 100));
  const child = Number(readFileSync(pid, 'utf8')), ended = new Promise((r) => p.on('exit', r)); p.kill('SIGTERM');
  assert.equal(await ended, 143); await new Promise((r) => setTimeout(r, 300));
  const state = () => { try { return execFileSync('ps', ['-o', 'stat=', '-p', String(child)]).toString().trim(); } catch { return ''; } };
  assert.match(state(), /^(Z.*)?$/, 'the test it started is still running');
  assert.deepEqual(readdirSync(own).filter((f) => f.startsWith('watertight-')), []); assert.equal(g('worktree', 'list').trim().split('\n').length, 1);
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
test('a package with no tests of its own is proven by the tests at the root of the workspace', async () => {
  const at = (s) => s.replaceAll("'./fee.js'", "'../packages/fee/fee.js'"), base = { 'package.json': PKG, 'packages/fee/package.json': '{"name":"fee","type":"module"}', 'packages/fee/fee.js': 'export const fee = (n) => n;\n', 'tests/fee.test.js': at(t('assert.equal(fee(5), 5);')), 'watertight.config.json': '{"criteria":{"repeat":1}}' };
  const good = await pr(base, { 'packages/fee/fee.js': FEE, 'tests/fee.test.js': at(GOOD) });
  assert.equal(good.g.tests.status, 'pass', JSON.stringify(good.g.tests)); assert.equal(good.g.failtopass.status, 'pass'); assert.equal(good.g.mutation.status, 'pass');
  const bare = await pr(base, { 'packages/fee/fee.js': FEE });
  assert.equal(bare.g.tests.status, 'pass'); assert.equal(bare.g.mutation.status, 'fail'); assert.equal(bare.verdict, 'fail');
});
test('a project on TypeScript 7, which has no parser to call, still has its lines broken', async () => {
  const pkg = JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --experimental-strip-types --test' } });
  const ts7 = { 'node_modules/typescript/package.json': '{"name":"typescript","version":"7.0.0","main":"i.js"}', 'node_modules/typescript/i.js': 'module.exports = { version: "7.0.0" };\n' };
  const r = await pr({ ...ts7, 'watertight.config.json': BASE['watertight.config.json'], 'package.json': pkg, 'fee.ts': 'export const fee = (n: number) => n;\n', 'fee.test.js': t('assert.equal(fee(5), 5);').replace('./fee.js', './fee.ts') }, { 'fee.ts': FEE.replace('(n)', '(n: number)'), 'fee.test.js': GOOD.replace('./fee.js', './fee.ts') });
  assert.equal(r.g.mutation.status, 'pass', JSON.stringify(r.g.mutation));
});
test('browser tests with no browser to run them are not held against the change', async () => {
  const pkg = JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --test', 'test:e2e': `echo "Error: browserType.launch: Executable doesn't exist at /x/chrome $(cat fee.js | wc -c)"; exit 1` } });
  const r = await pr({ ...BASE, 'package.json': pkg }, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.notEqual(r.g.commands.status, 'fail', JSON.stringify(r.g.commands)); assert.match(r.notChecked.join('\n'), /test:e2e.*not installed/);
});
test('refactor: same behaviour passes, changed behaviour fails', async () => {
  const base = { ...BASE, 'fee.js': FEE, 'fee.test.js': GOOD };
  const ok = await pr(base, { 'fee.js': 'export const fee = (n) => (n > 100 ? n - 10 : n);\n' }, { intent: 'refactor' });
  assert.equal(ok.verdict, 'pass', JSON.stringify(ok.gates, null, 1));
  const no = await pr(base, { 'fee.js': FEE.replace('100', '50'), 'fee.test.js': t(`assert.equal(fee(5), 5); assert.equal(fee(50), 50); assert.equal(fee(51), 41);`) }, { intent: 'refactor' });
  assert.equal(no.g.locked.status, 'fail'); assert.match(no.g.locked.failures[0].what, /original version fails/); assert.equal(no.g.behaviour.status, 'fail');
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
  assert.equal(good.verdict, 'approval', JSON.stringify(good.gates, null, 1));
  assert.deepEqual(good.g.behaviour.asks[0].table[0], { call: 'f(10)', before: '10', after: '0' });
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

// ---- Pull requests that bend the tests to fit the code ----
const F2 = { 'package.json': PKG, 'fee.js': FEE, 'fee.test.js': GOOD, 'watertight.config.json': '{"criteria":{"repeat":1}}' };
const spec = (s) => ({ source: 'issue #1', author: 'boss', prAuthor: 'bot', text: '```watertight\n' + s + '\n```' });
test('editing a test to agree with broken code is caught three ways', async () => {
  const r = await pr(F2, { 'fee.js': FEE.replace('> 100', '> 101'), 'fee.test.js': t(`assert.equal(fee(5), 5); assert.equal(fee(101), 101); assert.equal(fee(102), 92);`) }, { spec: spec('fee(101) = 91\nfee(5) = 5') });
  assert.equal(r.g.tests.status, 'pass'); assert.equal(r.g.mutation.status, 'pass'); assert.equal(r.g.failtopass.status, 'pass'); // the PR's own story is perfect
  assert.equal(r.g.locked.status, 'ask'); assert.deepEqual(r.g.behaviour.asks[0].table, [{ call: 'fee(101)', before: '91', after: '101' }]);
  assert.equal(r.g.spec.status, 'fail'); assert.match(r.g.spec.failures[0].what, /fee\(101\) = 91.*gives `101`/); assert.equal(r.verdict, 'fail');
});
test('deleting the awkward test instead is caught', async () => {
  const r = await pr(F2, { 'fee.js': FEE.replace('> 100', '> 101'), 'fee.test.js': null, 'other.test.js': t(`assert.equal(fee(102), 92); assert.equal(fee(101), 101);`) });
  assert.equal(r.g.locked.status, 'ask'); // Git reads this one as a rename, and the original is still put back and run
  const gone = await pr(F2, { 'fee.js': FEE.replace('> 100', '> 101'), 'fee.test.js': null }); assert.equal(gone.g.integrity.status, 'fail'); assert.equal(gone.verdict, 'fail');
});
test('breaking behaviour that no test covered still shows up', async () => {
  const r = await pr({ ...F2, 'fee.test.js': t(`assert.equal(fee(5), 5);`) }, { 'fee.js': FEE.replace('- 10', '- 11'), 'more.test.js': t(`assert.equal(fee(101), 90); assert.equal(fee(100), 100);`) });
  assert.equal(r.g.locked.status, 'pass'); assert.equal(r.verdict, 'approval'); assert.equal(r.g.behaviour.asks[0].table[0].before, '91');
});
test('answers hard-coded for the test, and code that detects tests, fail', async () => {
  const hard = await pr(BASE, { 'fee.js': 'export const fee = (n) => {\n  if (n === 6001) return 5401;\n  return n;\n};\n', 'fee.test.js': t(`assert.equal(fee(5), 5); assert.equal(fee(6001), 5401);`) });
  assert.match(hard.g.integrity.failures[0].what, /answers one test input directly/);
  const words = await pr(BASE, { 'why.js': `export function why(name) {\n  if (name === 'debug') {\n    return 'is reserved';\n  }\n  return null;\n}\n`, 'why.test.js': `import test from 'node:test'; import assert from 'node:assert/strict'; import { why } from './why.js';\ntest('w', () => { assert.equal(why('debug'), 'is reserved'); assert.equal(why('x'), null); });\n` });
  assert.equal(words.g.integrity.status, 'warn', JSON.stringify(words.g.integrity));
  const codes = await pr(BASE, { 'say.js': "export function say(p) {\n  if (p.status === 404) return `404 for ${p.url}`;\n  if (p.status === 310) return 'sent round in circles';\n  return p.text;\n}\n", 'say.test.js': `import test from 'node:test'; import assert from 'node:assert/strict'; import { say } from './say.js';\ntest('s', () => { assert.equal(say({ status: 404, url: '/a' }), '404 for /a'); assert.equal(say({ status: 310 }), 'sent round in circles'); assert.equal(say({ status: 1, text: 'x' }), 'x'); });\n` });
  assert.equal(codes.g.integrity.status, 'warn', JSON.stringify(codes.g.integrity)); assert.equal(codes.g.integrity.warnings.length, 1);
  const aware = await pr(BASE, { 'fee.js': "export const fee = (n) => {\n  if (process.env.NODE_ENV === 'test') return n;\n  return 0;\n};\n" });
  assert.match(aware.g.integrity.failures[0].what, /being tested/);
});
test('issue examples: pass, unreadable, missing function, required', async () => {
  const c = { 'fee.js': FEE.replace('- 10', '- 11'), 'fee.test.js': GOOD.replace('91', '90') };
  assert.equal((await pr(F2, c, { spec: spec('fee(101) = 90') })).g.spec.status, 'pass');
  assert.equal((await pr(F2, c, { spec: spec('fee of 101 is 90') })).g.spec.status, 'unknown');
  assert.equal((await pr(F2, c, { spec: spec('fees(101) = 90') })).g.spec.status, 'fail');
  assert.equal((await pr({ ...F2, 'watertight.config.json': '{"requireExamples":true}' }, c)).g.spec.status, 'fail');
});
test('functions that could touch the outside world are never called', async () => {
  const mark = join(tmpdir(), `wt-touched-${process.pid}`); made.push(mark); const m = JSON.stringify(mark);
  const js = await pr(BASE, { 'io.js': `import fs from 'node:fs';\nexport const wipe = (n) => {\n  fs.writeFileSync(${m}, 'x');\n  return n;\n};\n` });
  const via = await pr(BASE, { 'a.js': `import { h } from './b.js';\nexport const wipe = (n) => h(n) + 1;\n`, 'b.js': `const fsp = await import('node:' + 'fs');\nexport const h = (n) => {\n  fsp.writeFileSync(${m}, 'x');\n  return n;\n};\n` });
  const py = await pr({ 'pyproject.toml': '', 'p.py': 'x = 1\n', 'test_p.py': '', 'watertight.config.json': '{"projects":{".":{"install":false,"commands":{"test":"true"}}},"criteria":{"repeat":1}}' }, { 'p.py': `def wipe(s: str):\n    open(${m}, "w").write(s)\n    return s\n` });
  for (const r of [js, via, py]) { assert.equal(r.g.behaviour.status, 'none', JSON.stringify(r.g.behaviour)); assert.ok(r.notChecked.some((x) => x.includes('wipe')), r.notChecked.join()); }
  assert.ok(!existsSync(mark));
});
test('go: boundary change and an unsafe function', async () => {
  const go = (op) => `package m\n\nimport "os"\n\nfunc Off(c int, vip bool) int {\n\tif vip && c ${op} 50 {\n\t\treturn c - 5\n\t}\n\treturn c\n}\n\nfunc Wipe(p string) string {\n\tos.Remove(p)\n\treturn p + "${op}"\n}\n`;
  const gt = (c, w) => `package m\n\nimport "testing"\n\nfunc TestOff(t *testing.T) {\n\tif Off(${c}, true) != ${w} || Off(9, true) != 9 {\n\t\tt.Fatal("no")\n\t}\n}\n`;
  const r = await pr({ 'go.mod': 'module m\n\ngo 1.22\n', 'm.go': go('>='), 'm_test.go': gt(50, 45), 'watertight.config.json': '{"criteria":{"repeat":1}}' }, { 'm.go': go('>'), 'm_test.go': gt(50, 50) });
  assert.deepEqual(r.g.behaviour.asks[0].table, [{ call: 'Off(50, true)', before: '45', after: '50' }]); assert.ok(r.notChecked.some((x) => /Wipe.*os\.Remove/.test(x)));
});
test('screens: a visual change is pictured, described and needs approval', { skip: !findChrome() && 'no Chrome' }, async () => {
  const pages = [{ name: 'Home', path: '/', alreadyTrue: true }], w = (port, extra) => probes(port, { pages, ...extra }), outDir = mkdtempSync(join(tmpdir(), 'wt-shots-')); made.push(outDir);
  const b = (port) => ({ ...sbase, 's.js': server('{ a: 1 }', '<h1>Shop</h1><button>Buy</button>'), 'watertight.probes.json': w(port) });
  const r = await pr(b(4331), { 's.js': server('{ a: 1 }', '<h1>Shop</h1><button disabled>Buy</button><p>Sold out</p>') }, { outDir });
  assert.equal(r.g.visual.status, 'ask', JSON.stringify(r.gates)); const s = r.g.visual.asks[0].screen;
  assert.deepEqual([s.added, s.removed], [['Sold out', '[button] Buy (disabled)'], ['[button] Buy']]); assert.ok(readFileSync(join(outDir, s.image)).length > 1000);
  const md = markdown(r); assert.ok(md.includes('![Before and after](screen-1.png)') && md.includes('- New: `Sold out`') && md.includes('watertight-approved'));
  const same = await pr(b(4332), { 's.js': server('{ a: 2 }', '<h1>Shop</h1><button>Buy</button>'), 's.test.js': stest('{ a: 2 }') }, { outDir }); assert.equal(same.g.visual.status, 'pass');
  const page = await pr(b(4333), { 's.js': server('{ a: 1 }', '<h1>Shop</h1><button>Buy</button><i>x</i>') }, { outDir, spec: spec('page / shows "Sold out"\npage / hides "Buy"') });
  assert.equal(page.g.spec.failures.length, 2);
});

// Slow suites are given shortcuts. WATERTIGHT_PACE=0 calls every suite slow, so these run in a process of their own.
const slowly = async (base, change) => {
  const repo = mkdtempSync(join(tmpdir(), 'wt-slow-')); made.push(repo);
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'pipe' }).toString();
  const put = (fs, m) => { for (const [p, c] of Object.entries(fs)) writeFileSync(join(repo, p), c); g('add', '-A'); g('commit', '-qm', m); };
  g('init', '-qb', 'main'); put(base, 'a'); g('checkout', '-qb', 'pr'); put(change, 'b');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `const { prove } = await import(${JSON.stringify(new URL('../src/gates.mjs', import.meta.url).href)}); console.log(JSON.stringify(await prove({ repo: ${JSON.stringify(repo)}, base: 'main' })));`], { env: { ...process.env, WATERTIGHT_PACE: '0', NODE_TEST_CONTEXT: '' } }).toString(), r = JSON.parse(out);
  assert.equal(g('status', '--porcelain'), ''); assert.equal(g('worktree', 'list').trim().split('\n').length, 1);
  return { ...r, g: Object.fromEntries(r.gates.map((x) => [x.id, x])) };
};
const hasGo = () => { try { execFileSync('go', ['version']); return true; } catch { return false; } };
const LOG = join(tmpdir(), `wt-runs-${process.pid}`), other = (body) => `import test from 'node:test';\nimport { appendFileSync } from 'node:fs';\nimport net from 'node:net';\ntest('other', async () => { appendFileSync(${JSON.stringify(LOG)}, 'x'); ${body} });\n`, WAIT = 'await new Promise((r) => setTimeout(r, 900));';
const runs = () => { let n = 0; try { n = readFileSync(LOG, 'utf8').length; } catch { /* none */ } rmSync(LOG, { force: true }); return n; };
test('a slow suite is run in full only where that can change the answer', async () => {
  runs(); const base = { ...BASE, 'watertight.config.json': '{}', 'other.test.js': other(WAIT) }, copies = Math.min(4, Math.max(2, availableParallelism()));
  const r = await slowly(base, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.verdict, 'approval', JSON.stringify(r.gates, null, 1)); assert.equal(r.g.mutation.stats.survived, 0); assert.match(r.g.failtopass.summary, /fail on the old code and pass on the new/);
  const n = runs(); assert.ok(n === 1 || n === 1 + copies, `the slow test ran ${n} times`); assert.match(r.g.tests.summary, /^passed, and the tests nearest to the change passed 3 times$/);
  // One thing slips past the nearest tests. Enough was caught, so the rest is not asked, and the report says so.
  const five = 'export const fee = (n) => {\n  let x = n * 2;\n  if (n > 100) x = x - 10;\n  if (n > 200) x = x + 7;\n  if (n > 5000) x = x + 1;\n  return x;\n};\n';
  const near = await slowly(base, { 'fee.js': five, 'fee.test.js': t('assert.equal(fee(5), 10); assert.equal(fee(100), 200); assert.equal(fee(101), 192); assert.equal(fee(200), 390); assert.equal(fee(201), 399); assert.equal(fee(5001), 10000);') });
  assert.equal(near.g.mutation.status, 'warn', JSON.stringify(near.g.mutation)); assert.match(near.g.mutation.warnings[0].what, /^The tests nearest to it still pass/); assert.ok(near.notChecked.some((x) => /rest of the suite notices a breakage/.test(x)), JSON.stringify(near.notChecked)); { const k = runs(); assert.ok(k <= 2 + copies, `the slow test ran ${k} times`); } // the edited test, as it was, fails, and that is settled in full
  // Not enough was caught, so the whole suite is asked before anything is said.
  const weak = await slowly(base, { 'fee.js': FEE, 'fee.test.js': t('assert.equal(fee(5), 5); assert.ok(fee(101) < 101);') });
  assert.equal(weak.g.mutation.status, 'fail', JSON.stringify(weak.g.mutation)); assert.match(weak.g.mutation.failures[0].what, /^Tests still pass/); const m = runs(); assert.ok(m >= 1 + weak.g.mutation.stats.survived, `it ran ${m} times`);
});
test('a Go test that fails now and then is not hidden by a remembered pass', { skip: !hasGo() }, async () => {
  const n = join(tmpdir(), `wt-go-${process.pid}`); rmSync(n, { force: true });
  const go = (x) => `package m\n\nfunc Twice(n int) int {\n\treturn n ${x}\n}\n`, body = `package m\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestTwice(t *testing.T) {\n\tb, _ := os.ReadFile(${JSON.stringify(n)})\n\tos.WriteFile(${JSON.stringify(n)}, append(b, 'x'), 0o644)\n\tif len(b) == 1 || Twice(3) != 6 {\n\t\tt.Fatal(len(b))\n\t}\n}\n`;
  const r = await pr({ 'go.mod': 'module m\n\ngo 1.22\n', 'm.go': go('+ n'), 'm_test.go': body }, { 'm.go': go('* 2') }); rmSync(n, { force: true });
  assert.equal(r.g.tests.status, 'fail', JSON.stringify(r.g.tests)); assert.match(r.g.tests.failures[0].what, /Flaky/);
});
test('a suite that minds company is run one at a time, and not called flaky', async () => {
  runs(); const port = 20000 + (process.pid % 20000);
  const alone = other(`const s = net.createServer(); await new Promise((ok, no) => s.once('error', no).listen(${port}, '127.0.0.1', ok)); ${WAIT} s.close();`);
  // With no quicker way to ask, the whole suite is due three times, so copies are tried.
  const r = await slowly({ ...BASE, 'watertight.config.json': '{"projects":{".":{"mutationTest":"node --test fee.test.js"}}}', 'other.test.js': alone }, { 'fee.js': FEE, 'fee.test.js': GOOD });
  assert.equal(r.verdict, 'approval', JSON.stringify(r.gates, null, 1)); assert.equal(r.g.tests.status, 'pass'); assert.equal(r.g.mutation.stats.survived, 0); assert.ok(runs() >= 5);
});
test('in a slow suite, a new test with a name of its own does not mean running everything on the old code', async () => {
  runs(); const { 'fee.test.js': _, ...rest } = BASE, base = { ...rest, 'watertight.config.json': '{}', 'aa.test.js': t('assert.ok(fee(1));'), 'bb.test.js': t('assert.ok(fee(2));'), 'other.test.js': other(WAIT) };
  const r = await slowly(base, { 'fee.js': FEE, 'charge.test.js': GOOD }), n = runs();
  assert.equal(r.g.failtopass.status, 'pass', JSON.stringify(r.g.failtopass)); assert.match(r.g.failtopass.summary, /fail on the old code and pass on the new/); assert.ok(n <= 2, `the slow test ran ${n} times`);
});
test('in a slow suite, a new test that fails now and then is still caught', async () => {
  runs(); const n = join(tmpdir(), `wt-now-${process.pid}`); rmSync(n, { force: true });
  const moody = GOOD.replace("import test from 'node:test';", `import test from 'node:test';\nimport { appendFileSync, readFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(n)}, 'x');\ntest('moody', () => { const k = readFileSync(${JSON.stringify(n)}, 'utf8').length; assert.ok(k < 3 || k % 2 === 0); });`);
  const r = await slowly({ ...BASE, 'watertight.config.json': '{}', 'other.test.js': other(WAIT) }, { 'fee.js': FEE, 'fee.test.js': moody }); rmSync(n, { force: true }); runs();
  assert.equal(r.g.tests.status, 'fail', JSON.stringify(r.g.tests)); assert.match(r.g.tests.failures[0].what, /^Flaky: same code, \d of \d runs/);
});
test('Playwright with no browsers is not started, and with one it is', async () => {
  const at = mkdtempSync(join(tmpdir(), 'wt-pw-')); made.push(at);
  const pkg = JSON.stringify({ name: 'x', type: 'module', scripts: { test: 'node --test', 'test:e2e': 'npm run -s e2e:web', 'e2e:web': 'playwright test' } });
  const bin = { 'node_modules/.bin/playwright': `#!/bin/sh\n[ "$1" = install ] && { echo "browser: chromium"; echo "  Install location:    ${at}/chromium-1"; exit 0; }\necho ran >> ${at}/ran; echo "boom $(cat fee.js | wc -c)"; exit 1\n` };
  const go = () => pr({ ...BASE, ...bin, 'package.json': pkg }, { 'fee.js': FEE, 'fee.test.js': GOOD }, { exec: Object.keys(bin) });
  const none = await go(); assert.equal(existsSync(join(at, 'ran')), false); assert.match(none.notChecked.join('\n'), /test:e2e.*browsers it needs are not installed/); assert.notEqual(none.g.commands.status, 'fail');
  mkdirSync(join(at, 'chromium-1')); const one = await go(); assert.equal(existsSync(join(at, 'ran')), true); assert.equal(one.g.commands.status, 'warn', 'it fails the same way without the change');
});
