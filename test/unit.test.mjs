import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, generate, mask, pick } from '../src/mutate.mjs';
import { integrity } from '../src/integrity.mjs';
import { isSource, isTest, isUi, loadConfig } from '../src/detect.mjs';
import { parseHunks } from '../src/git.mjs';
import { annotations, markdown } from '../src/report.mjs';

const muts = (path, src, lines = src.split('\n').map((_, i) => i + 1)) => generate(path, src, lines).byLine.flat().map((x) => apply(src, x));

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
  for (const p of ['a.test.tsx', 'x_test.go', 'tests/a.py', 'src/__tests__/a.js']) assert.ok(isTest(p) && !isSource(p), p);
  for (const p of ['a.tsx', 'main.go', 'latest/a.py', 'contest.js']) assert.ok(isSource(p), p);
  assert.ok(isUi('a.css') && isUi('a.tsx') && !isUi('a.go') && !isSource('vite.config.ts'));
});
test('hunk line numbers, including lines that look like headers', () => {
  assert.deepEqual(parseHunks('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,0 +5,2 @@\n+++ y\n+b'), { added: [{ line: 5, text: '++ y' }, { line: 6, text: 'b' }], removed: [] });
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
