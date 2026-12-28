import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { candidates, grid } from '../src/behaviour.mjs';
import { apply, bare, elsewhere, generate, mask, newNames, pick } from '../src/mutate.mjs';
import { integrity } from '../src/integrity.mjs';
import { detectProject, poetryTests, runner, isSource, isTest, isUi, loadConfig } from '../src/detect.mjs';
import { failing, fresh, holds, namesakes, quickTests } from '../src/gates.mjs';
import { managers } from '../src/exec.mjs';
import { parseHunks } from '../src/git.mjs';
import { annotations, markdown } from '../src/report.mjs';

const muts = (path, src, lines = src.split('\n').map((_, i) => i + 1)) => generate(path, src, lines).byLine.flat().map((x) => apply(src, x));

test('only the part of a line that is new counts against a change', () => {
  const { added, was } = parseHunks('diff --git a/x b/x\n@@ -1,3 +1,4 @@\n-  i, _, ok = f(i, true, x > 1)\n-if (a) {\n-go(1)\n+    i, value, ok = f(i, true, x > 2)\n+if (a) {\n+quite = different + 1\n+  go(1);');
  assert.deepEqual(added.map((l) => was.get(l.line)), ['  i, _, ok = f(i, true, x > 1)', 'if (a) {', undefined, 'go(1)']);
  const parts = (old, now) => { const ms = generate('a.go', now, [1], new Map([[1, old]])).byLine[0] ?? []; return Object.fromEntries(ms.map((x) => [x.label, !!x.old])); };
  assert.deepEqual(parts('  x = f(i, true, 1)', '    y = f(i, true, 1)'), { 'true → false': true, '1 → 2': true });
  assert.deepEqual(parts('x = f(i, true, 1)', 'x = f(i, true, 10)'), { 'true → false': true, '10 → 11': false });
  assert.deepEqual(parts('x = a < b', 'x = a <= b'), { '<= → <': false });
  assert.deepEqual(parts('x = a && b', 'x = a && b'), { '&& → ||': true });
  assert.deepEqual(parts('if a && b {', 'if a {'), { 'condition negated': false });
  assert.deepEqual(parts('if ok(a) {', '\tif ok(a) {'), { 'condition negated': true });
  assert.deepEqual(generate('a.go', 'x = a && b && c', [1], new Map([[1, 'x = a && b']])).byLine[0].filter((x) => x.old).length, 1);
  assert.deepEqual(parts('i, _, ok = f(i, true, x > 1)', 'i, value, ok = f(i, true, x > 2)'), { 'true → false': true, '> → >=': true, '2 → 3': false });
});

test('lines that depend on which version or system runs them are known', () => {
  const at = (s) => [...elsewhere(s.split('\n'))];
  assert.deepEqual(at('import sys\nif sys.version_info < (3, 15):\n    x = 1\n\n    y = 2\nelse:\n    x = 3\nz = 4'), [2, 3, 4, 5, 6, 7]);
  assert.deepEqual(at("const win = process.platform === 'win32';\nif (process.platform === 'win32') {\n  a();\n} else {\n  b();\n}\nc();"), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(at('if platform == 1:\n    x = 1'), []);
  assert.deepEqual(generate('a.py', 'if PY_3_15_PLUS:\n    a = b + c\nd = e + f', [1, 2, 3]).byLine.map((l) => !!l[0].elsewhere), [true, true, false]);
});

test('operators inside strings, comments, templates and regexes are left alone', () => {
  assert.deepEqual(muts('a.js', `const s = "a && b"; // x > 1 && y\n/* true */\nconst r = /a&&b/;`), []);
  assert.deepEqual(muts('a.py', `s = "a and b"  # True\n"""\nx and y\n"""`), []);
  assert.deepEqual(muts('a.go', 's := `a && b`'), []);
});
test('code inside template placeholders is still mutated', () => {
  assert.deepEqual(muts('a.js', 'const s = `n: ${a && b} && c`;'), ['const s = `n: ${a || b} && c`;']);
});
test('masking keeps every offset and newline', () => {
  const s = 'a = `x${b}`; "q\\"r" // z\nc';
  const m = mask(s, 'js'); assert.equal(m.length, s.length); assert.equal(m.indexOf('\n'), s.indexOf('\n')); assert.equal(m.at(-1), 'c');
});
test('only changed lines are mutated', () => {
  assert.deepEqual(muts('a.js', 'x = a && b;\ny = c && d;', [2]), ['x = a && b;\ny = c || d;']);
});
test('JSX: handlers, disabled flags and apostrophes in text', () => {
  const out = muts('a.tsx', `<button disabled={busy} onClick={() => go()}>Don't stop</button>`);
  assert.ok(out.includes(`<button disabled={!(busy)} onClick={() => go()}>Don't stop</button>`));
  assert.ok(out.includes(`<button disabled={busy} onClick={undefined}>Don't stop</button>`));
});
test('generics and arrows are not mistaken for comparisons', () => {
  assert.deepEqual(muts('a.ts', 'const m = new Map<string, Foo>();\nconst f = (x: A) => x;'), []);
});
test('log lines and imports are skipped', () => {
  assert.deepEqual(muts('a.js', `import a from 'a';\nconsole.log(a + 1);`), []);
});
test('go and python conditions', () => {
  assert.ok(muts('a.go', '\tif a && b >= 2 {').includes('\tif !(a && b >= 2) {'));
  assert.ok(muts('a.py', 'if a and b:').includes('if not (a and b):'));
  assert.ok(muts('a.py', '    return a').includes('    return None'));
});
test('an ignore comment needs a reason', () => {
  assert.equal(generate('a.js', '// watertight-ignore-next-line: same either way\nx = a && b;', [2]).ignored.length, 1);
  assert.equal(generate('a.js', '// watertight-ignore-next-line\nx = a && b;', [2]).byLine.length, 1);
});
test('a cap spreads over lines before doubling up', () => {
  const l = [1, 2, 3, 4].map((n) => [{ line: n, k: 0 }, { line: n, k: 1 }]);
  assert.deepEqual(pick(l, 2).map((x) => x.line), [1, 3]);
  assert.deepEqual(pick(l, 5).map((x) => x.k), [0, 0, 0, 0, 1]);
  assert.equal(pick(l, 99).length, 8);
});
test('file kinds', () => {
  for (const p of ['a.test.tsx', 'x_test.go', 'tests/a.py', 'src/__tests__/a.js', 'test.js', 'index.test-d.ts', 'spec/a.js', 'url_test.ts']) assert.ok(isTest(p) && !isSource(p), p);
  for (const p of ['a.tsx', 'main.go', 'latest/a.py', 'contest.js', 'spec/api.go']) assert.ok(isSource(p), p);
  assert.ok(isUi('a.css') && isUi('a.tsx') && !isUi('a.go') && !isSource('vite.config.ts'));
  for (const p of ['bench/index.js', 'examples/a.ts', 'index.d.mts']) assert.ok(!isSource(p) && !isTest(p), p);
});
test('python: what the tests need is found wherever the project lists it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-py-')), cmd = (files) => { rmSync(dir, { recursive: true, force: true }); for (const [f, t] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), t); } return detectProject(dir, '.').install?.cmd ?? ''; };
  const P = '[project]\nname = "x"\n';
  assert.match(cmd({ 'pyproject.toml': P + '[dependency-groups]\ndev = [\n  "ruff",\n]\ntests = ["pytest"]\ndocs = ["sphinx"]\n' }), /venv \.venv .*pip>=25\.1.*--group dev --group tests -e \. pytest$/);
  assert.match(cmd({ 'pyproject.toml': P + '[project.optional-dependencies]\ntest = ["pytest"]\nhttp2 = ["h2"]\n' }), /-e '\.\[test\]' pytest$/);
  assert.match(cmd({ 'pyproject.toml': P + 'optional-dependencies.tests = [\n  "pytest",\n]\n' }), /-e '\.\[tests\]' pytest$/);
  assert.match(cmd({ 'setup.py': '', 'requirements/tests.txt': 'pytest' }), /-r requirements\/tests\.txt -e \. pytest$/);
  assert.match(cmd({ 'pyproject.toml': P + '[tool.x]\ntest = ["a"]\n' }), /--system-site-packages .*-q -e \.$/);
  rmSync(dir, { recursive: true, force: true });
});
test('a change of words is told from a change of code', () => {
  assert.equal(bare('// a\nf("//x"); // b\n', 'js'), 'f("//x");'); assert.equal(bare('/* a\nb */ f(1)\n', 'js'), 'f(1)'); assert.notEqual(bare('x = `// a`', 'js'), bare('x = `// b`', 'js'));
  assert.equal(bare('# a\ndef f():\n    return "#1"  # b\n', 'py'), 'def f():\n    return "#1"'); assert.notEqual(bare('if a:\n  b()\nc()', 'py'), bare('if a:\n  b()\n  c()', 'py'));
});
test('new functions are found by name, and edited ones are not new', () => {
  const n = (path, src, old = '') => newNames(path, src, src.split('\n').map((_, i) => i + 1), old);
  assert.deepEqual(n('a.go', 'func (r *Router) Omit(v bool) *Router {\n\treturn r\n}'), ['Omit']); assert.deepEqual(n('a.py', 'async def go(x):'), ['go']);
  assert.deepEqual(n('a.ts', 'export const pay = async (x) => x;\n  static make(a: string): B {\n  if (a) {\n// function no() {'), ['pay', 'make']);
  assert.deepEqual(n('a.ts', 'export function fee(n: number | null) {', 'export function fee(n: number) {'), []);
});
test('python: locked versions are used, and what Poetry lists is understood', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-uv-'));
  writeFileSync(join(dir, 'uv.lock'), ''); writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "x"\n[dependency-groups]\ntests = ["pytest"]\n');
  const { cmd } = detectProject(dir, '.').install; assert.match(cmd, /uv sync -q --frozen --python python3 --group tests/); assert.match(cmd, /else python3 -m venv \.venv .*--group tests -e \. pytest; fi$/);
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(poetryTests('[tool.poetry.group.dev.dependencies]\npytest = "^8.1"\nblack = "*"\nmypy = "~1.2.3"\nold = "^0.4.2"\nx = { version = ">=2,<3", extras = ["a", "b"] }\nmine = { path = "../mine" }\npin = "1.2"\n[tool.other]\nz = "1"\n'),
    ['pytest>=8.1,<9', 'black', 'mypy>=1.2.3,<1.3', 'old>=0.4.2,<0.5', 'x[a,b]>=2,<3', 'pin==1.2']);
});
test('either of several types gets values of each', () => {
  const c = (t, l) => candidates(t, { nums: [], strs: [] }, l);
  for (const [t, l] of [['float | str', 'py'], ['Union[float, str]', 'py'], ['number | string', 'js']]) assert.ok(c(t, l).includes(1.5) && c(t, l).includes('a'), t);
  assert.ok(c('Optional[int]', 'py').includes(null)); assert.ok(c('number | Money', 'js').includes(1)); assert.equal(c('Money | null', 'js'), null); assert.deepEqual(c(`'a' | 'b'`, 'js'), ['a', 'b']);
});
test('no value is left out when there are too many combinations to ask', () => {
  const n = (k) => Array.from({ length: k }, (_, i) => i);
  for (const sizes of [[16, 2, 2, 10], [16, 16, 16], [240, 3], [7, 5, 3, 11]]) {
    const g = grid(sizes.map(n)); assert.equal(g.length, 240); assert.equal(new Set(g.map(String)).size, 240);
    sizes.forEach((k, i) => assert.equal(new Set(g.map((a) => a[i])).size, k, `${sizes} at ${i}`));
  }
  assert.equal(grid([n(3), n(4)]).length, 12);
});
test('a run is as good as the one before it if only the same tests fail', () => {
  const r = (out, more = {}) => ({ ok: false, timedOut: false, out, ...more });
  const was = 'FAILED tests/a.py::test_x[1] - AssertionError: 3 != 4\n1 failed, 9 passed in 1.2s\n';
  assert.ok(holds(r('FAILED tests/a.py::test_x[1] - KeyError\n1 failed, 9 passed in 3.4s\n'), was));
  assert.ok(!holds(r('FAILED tests/a.py::test_x[1] - KeyError\nFAILED tests/a.py::test_y - E\n'), was));
  assert.ok(!holds(r('INTERNALERROR> crashed before any test ran\n'), was)); assert.ok(!holds(r(was, { timedOut: true }), was)); assert.ok(!holds(r(was), undefined)); assert.ok(holds(r('', { ok: true }), undefined));
  assert.ok(holds(r('--- FAIL: TestA (0.20s)\nFAIL\tex.com/a\t0.3s\n'), '--- FAIL: TestA (0.01s)\nFAIL\tex.com/a\t0.1s\n')); assert.ok(!holds(r('--- FAIL: TestA (0.20s)\n--- FAIL: TestB (0.20s)\n'), '--- FAIL: TestA (0.01s)\n'));
  assert.equal(failing('not ok 3 - a\nok 4 - b\n').size, 1);
});
test('the tests a change touches can be run by themselves, where the way to ask is known', () => {
  const go = { kind: 'go', commands: { test: 'go test ./...' } }, node = (script, dir = '.') => ({ dir, kind: 'node', runner: runner(script), commands: { test: 'npm run -s test' } }), own = 'export PATH="$PWD/./node_modules/.bin:$PATH"; ';
  assert.equal(quickTests(go, ['a/x_test.go'], () => 'func TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}\nfunc help() {}'), "go test -run '^(TestA|TestB)$' './a'");
  assert.equal(quickTests({ kind: 'python', commands: { test: 'python3 -m pytest -q' } }, ['tests/test_a.py'], () => ''), "python3 -m pytest -q 'tests/test_a.py'");
  assert.equal(quickTests(node('vitest'), ['a.test.ts'], () => ''), own + "vitest run 'a.test.ts'"); assert.equal(quickTests(node('xo && ava'), ['test.js'], () => ''), null); assert.equal(quickTests(go, [], () => ''), null);
  assert.match(quickTests(node('jest', 'packages/a'), ['a.test.ts'], () => ''), /^export PATH="\$PWD\/\.\/node_modules\/\.bin:\$PWD\/\.\.\/node_modules\/\.bin:\$PWD\/\.\.\/\.\.\/node_modules\/\.bin:\$PATH"; jest 'a\.test\.ts'$/);
  // With no test to name, the ones that load what changed.
  assert.equal(quickTests(node('vitest run'), [], () => '', ['src/a.ts']), own + "vitest related --run 'src/a.ts'"); assert.equal(quickTests(node('jest -i'), [], () => '', ['a.js']), own + "jest -i --findRelatedTests 'a.js'");
  assert.equal(quickTests(node('node --test'), [], () => '', ['a.js']), null); assert.equal(quickTests(go, [], () => '', ['b/x.go']), "go test './b'");
});
test('the runner is found behind linters, other scripts and settings', () => {
  const cmd = (...a) => runner(...a)?.cmd;
  assert.equal(cmd('pnpm lint && vitest run --typecheck', { lint: 'eslint .' }), 'vitest run'); assert.equal(cmd('yarn lint && yarn testonly', { lint: 'eslint .', testonly: 'vitest run --project sync --coverage' }), 'vitest run --project sync');
  assert.equal(cmd('cross-env NODE_ENV=test jest --config j.json src --coverage'), 'NODE_ENV=test jest --config j.json'); assert.equal(cmd('TZ=UTC npm run -s unit', { unit: 'A=1 npx jest' }), 'TZ=UTC A=1 jest');
  assert.equal(cmd('node --experimental-vm-modules node_modules/jest/bin/jest.js src'), 'node --experimental-vm-modules node_modules/jest/bin/jest.js'); assert.equal(cmd('node --import tsx --test test/*.test.ts'), 'node --import tsx --test');
  for (const s of ['mocha test', 'npm run test', 'echo vitest', '', undefined]) assert.equal(runner(s, { test: s }), null);
  assert.deepEqual(namesakes(['src/attr/_make.py', 'lib/Url.ts'], ['tests/test_make.py', 'tests/test_x.py', 'test/url.spec.ts', 'test/url-parse.test.ts', 'make_test.go']), ['tests/test_make.py', 'test/url.spec.ts', 'make_test.go']);
});
test('only new complaints count: moved lines, times and downloads do not', () => {
  const was = 'go: downloading x v1\n/w/base/a.js:3:1 unused b\nFound 1 error.\n1.23s';
  assert.deepEqual(fresh('/w/head/a.js:9:1 unused b\nFound 1 error.\n4.5s', was, ['/w/head', '/w/base']), []);
  assert.deepEqual(fresh('/w/head/a.js:9:1 unused b\n/w/head/a.js:12:1 unused b\nFound 2 errors.', was, ['/w/head', '/w/base']), ['/a.js:12:1 unused b']);
});
test('hunk line numbers, including lines that look like headers', () => {
  assert.deepEqual(parseHunks('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,0 +5,2 @@\n+++ y\n+b'), { added: [{ line: 5, text: '++ y' }, { line: 6, text: 'b' }], removed: [], gone: [], was: new Map() });
  assert.deepEqual(parseHunks('diff --git a/x b/x\n@@ -7,2 +7 @@\n-a\n-b\n+c').gone, [7, 8]);
});
const file = (path, added = [], o = {}) => ({ path, oldPath: path, status: 'M', added: added.map((text, i) => ({ line: i + 1, text })), removed: [], ...o });
test('integrity', () => {
  const lv = (...f) => integrity(f).map((x) => x.level);
  assert.deepEqual(lv(file('a.test.js', ["it.skip('x', () => {})"])), ['fail']);
  assert.deepEqual(lv(file('a_test.go', ['\tt.Skip("later")'])), ['fail']);
  assert.deepEqual(lv(file('a.test.js', [], { status: 'D' })), ['fail']);
  assert.deepEqual(lv(file('a.test.js', [], { status: 'D' }), file('a.js', [], { status: 'D' })), ['warn']);
  assert.deepEqual(lv(file('watertight.config.json')), ['fail']);
  assert.deepEqual(lv(file('.github/workflows/ci.yml')), ['warn']);
  assert.deepEqual(lv(file('a.ts', ['// @ts-ignore'])), ['warn']);
  assert.deepEqual(lv(file('a.test.js', ['x'], { removed: ['expect(a).toBe(1)'] })), ['ask']);
  assert.deepEqual(lv(file('a.js', ['list.only(x)', 'items.skip(2)'])), []);
});
test('config typos are errors, not silent defaults', () => {
  assert.throws(() => loadConfig('{"criteria":{"mutationscore":0.1}}'), /mutationscore/);
  assert.equal(loadConfig('{"criteria":{"repeat":5}}').criteria.mutationScore, 0.8);
  assert.deepEqual(loadConfig("{\"prepare\":[\"yarn build:shared\"]}").prepare, ["yarn build:shared"]);
});
test('hostile output cannot break out of the report or the annotations', () => {
  const r = { verdict: 'fail', head: 'a'.repeat(40), base: 'b'.repeat(40), ms: 1, notChecked: [], gates: [{ id: 'x', title: 'T', status: 'fail', summary: 's', failures: [{ path: 'a,b.js', line: 1, what: 'w\n::warning::x', output: '```\n# hi' }] }] };
  assert.ok(markdown(r).includes('````\n   ```\n   # hi\n   ````'));
  assert.equal(annotations(r).join('\n').split('\n').length, 1);
});

test('a project gets the Yarn or pnpm its package.json names', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-pm-')), bin = join(root, 'bin'), was = process.env.PATH, put = (p, t) => { mkdirSync(join(root, p, '..'), { recursive: true }); writeFileSync(join(root, p), t); chmodSync(join(root, p), 0o755); };
  try {
    put('bin/yarn', '#!/bin/sh'); put('bin/corepack', '#!/bin/sh\ntouch "$3/yarn"');
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    const at = (pkg, dir) => { put('p/package.json', pkg); return managers(join(root, 'p'), dir); };
    assert.equal(at('{}'), ''); assert.equal(at('{"packageManager":"yarn@1.22.19"}'), '');
    const d = at('{"packageManager": "yarn@4.10.0+sha512.8d"}'); assert.match(d, /watertight-bin-/);
    mkdirSync(join(root, 'p/packages/a'), { recursive: true }); assert.equal(at('{"packageManager":"pnpm@10.0.0"}', 'packages/a'), d);
    put('bin/pnpm', '#!/bin/sh'); assert.equal(at('{"packageManager":"pnpm@10.0.0"}'), '');
    put('p/.yarn/releases/yarn-4.cjs', ''); assert.equal(at('{"packageManager":"yarn@4.10.0"}'), '');
  } finally { process.env.PATH = was; rmSync(root, { recursive: true, force: true }); }
});
test('numbers and booleans in a type are left alone', () => {
  const labels = (t) => generate('a.ts', t, [1]).byLine.flat().map((x) => x.label);
  for (const t of ['function near(parts: Part[], by: 1 | -1): string[] {', 'type Side = 1 | 2;', 'const a = x as 1 | 2;']) assert.deepEqual(labels(t), [], t);
  assert.deepEqual(labels('const f = flags | 4;'), ['4 → 5']); assert.deepEqual(labels('let q: true | null = go(3);'), ['3 → 4']); assert.deepEqual(labels('const z = ok ? 1 : 2;'), ['1 → 2', '2 → 3']);
});
