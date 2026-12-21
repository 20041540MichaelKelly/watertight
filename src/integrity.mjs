// Did the PR change the things that judge it? Purely a diff read: nothing is executed.
import { isTest } from './detect.mjs';

const SKIP = /\b(describe|it|test|suite|context)\.(skip|only|todo|fixme)\b|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|\bt\.Skip(Now|f)?\(|@(pytest\.mark\.(skip|skipif|xfail)|unittest\.skip)|\bpytest\.skip\(/;
const ASSERT = /\b(expect|assert\w*|should|require\.\w+|t\.(Error|Fatal)f?|self\.assert\w+)\b\s*[.(\s]/;
const SUPPRESS = /@ts-(ignore|nocheck|expect-error)|eslint-disable|\/\/\s*nolint|#\s*(noqa|type:\s*ignore)|istanbul ignore|c8 ignore|v8 ignore|watertight-ignore/;
export const GATE = /^(\.watertight\/|watertight\.config\.json$|\.github\/workflows\/watertight[^/]*$)/;
const JUDGES = /^\.github\/|(^|\/)(jest|vitest|playwright|cypress|eslint|babel)\.config\.[^/]+$|(^|\/)\.eslintrc|(^|\/)tsconfig[^/]*\.json$|(^|\/)(pytest\.ini|tox\.ini|\.golangci\.ya?ml|CODEOWNERS)$/;

export function integrity(files) {
  const found = [], add = (level, f, line, what, fix) => found.push({ level, path: f.path, line, what, fix });
  const srcDeleted = files.some((f) => f.status === 'D' && !isTest(f.path));
  for (const f of files) {
    if (GATE.test(f.path) || GATE.test(f.oldPath)) add('fail', f, 1, 'This PR edits the gate that is judging it.', 'Move this change to its own PR and have a repo admin merge it.');
    else if (JUDGES.test(f.path)) add('warn', f, 1, 'This PR changes CI, lint or test configuration.', 'A person should confirm no check got weaker.');
    if (isTest(f.path)) {
      if (f.status === 'D') { add(srcDeleted ? 'warn' : 'fail', f, 1, 'Test file deleted' + (srcDeleted ? ' alongside source code.' : ' while the code it covers stays.'), 'Restore it, or delete the code it tests in the same PR.'); continue; }
      for (const l of f.added) if (SKIP.test(l.text)) add('fail', f, l.line, `Test disabled or narrowed: \`${l.text.trim().slice(0, 80)}\``, 'Remove the skip/only, or fix the test.');
      const minus = f.removed.filter((t) => ASSERT.test(t)).length, plus = f.added.filter((l) => ASSERT.test(l.text)).length;
      if (minus > plus) add('warn', f, f.added[0]?.line ?? 1, `${minus - plus} fewer assertion line${minus - plus > 1 ? 's' : ''} than before.`, 'Confirm the removed checks are covered elsewhere.');
    }
    if (f.status !== 'D' && !/\.(md|mdx|txt)$/.test(f.path)) for (const l of f.added) if (SUPPRESS.test(l.text)) add('warn', f, l.line, `Check suppressed: \`${l.text.trim().slice(0, 80)}\``, 'Fix the underlying problem, or say why it is safe.');
  }
  return found;
}
