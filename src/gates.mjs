import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { changes, git, show } from './git.mjs';
import { applyOverrides, detectProject, isSource, isTest, isUi, loadConfig, projectDirFor } from './detect.mjs';
import { integrity } from './integrity.mjs';
import { apply, bare, generate, newNames, pick } from './mutate.mjs';
import { compareViews, findChrome, httpProbe, openChrome, pageProbe, withApp } from './probe.mjs';
import { callAll, candidates, functionsIn, grid, langOf, literals, pyList, showCall, siblings } from './behaviour.mjs';
import { parseSpec, matches } from './spec.mjs';
import { COREPACK, folder, managers, quote, sh } from './exec.mjs';

const ABOUT_TIME = /time|date|zone|\butc|\blocal|clock|hour|\bday/i;
const MISSING = /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import|does not provide an export|is not exported|undefined: \w|has no field or method|ImportError|ModuleNotFoundError|AttributeError: module|is not a function|is not defined/;
const tail = (s, n = 25) => s.replace(/\u001b\[[0-9;]*m/g, '').trimEnd().split('\n').slice(-n).join('\n').slice(-3000);
// Each worktree gets its own Python environment, or an editable install of one would shadow the other.
const venv = (root, dir) => { const bin = join(root, dir, '.venv', 'bin'), js = managers(root, dir), on = [existsSync(bin) && bin, js].filter(Boolean); return on.length ? { PATH: [...on, process.env.PATH].join(':'), ...(js ? COREPACK : {}) } : undefined; };
// What the new version prints that the old one did not. Line numbers and times move by themselves, so numbers are not compared.
export function fresh(now, was, roots = []) {
  const NOISE = /^\s*$|^(go: (downloading|finding)|npm (warn|notice|info)|Downloading |Collecting |Installing |Found \d+ (error|problem)|\W*\d+ problems?)/i;
  const lines = (s) => { s = s.replace(/\u001b\[[0-9;]*m/g, ''); for (const r of roots) s = s.replaceAll(r, ''); return s.split('\n').filter((l) => !NOISE.test(l)); };
  const key = (l) => l.replace(/\d+(\.\d+)?/g, 'N').trim(), seen = new Map();
  for (const l of lines(was)) seen.set(key(l), (seen.get(key(l)) ?? 0) + 1);
  return lines(now).filter((l) => { const n = seen.get(key(l)) ?? 0; if (n) seen.set(key(l), n - 1); return !n; });
}
// How test runners name a test that failed: jest, vitest, mocha, node, ava, pytest, unittest and go.
const FAILED = /^\s*(not ok \d|✕|✖|✗|✘|×|●|FAIL(ED)?\b|ERROR(S?:| )|--- FAIL|\d+\) \S|\[fail\])/;
// The tests a run says failed. What went wrong in them is left out, because the words change from run to run.
export function failing(out) {
  const n = new Map();
  for (const l of out.replace(/\u001b\[[0-9;]*m/g, '').split('\n')) if (FAILED.test(l)) { const k = l.replace(/^(\s*(FAILED|ERROR) \S+) - .*/, '$1').replace(/\(?\d+(\.\d+)?\s*m?s\)?|\d+(\.\d+)?/g, 'N').trim(); n.set(k, (n.get(k) ?? 0) + 1); }
  return n;
}
/** Whether a run is as good as can be asked: it passes, or it fails only the tests that failed before this change. */
export function holds(r, before) {
  if (r.ok || !before || r.timedOut) return r.ok;
  const was = failing(before), now = failing(r.out);
  return now.size > 0 && [...now].every(([k, n]) => n <= (was.get(k) ?? 0));
}
// A command that runs only some test files, for runners whose way of choosing is known.
export function quickTests(p, files, read, related = []) {
  const mine = files.filter((f) => /\.(py|go|[cm]?[jt]sx?)$/.test(f)), list = mine.map(quote).join(' '); if (mine.length > 40) return null;
  if (p.kind === 'go') {
    const names = [...new Set(mine.flatMap((f) => [...read(f).matchAll(/^func (Test\w+)\(/gm)].map((m) => m[1])))], dirs = (fs) => [...new Set(fs.map((f) => './' + dirname(f)))].map(quote).join(' ');
    return names.length && names.length <= 80 ? `go test -run ${quote(`^(${names.join('|')})$`)} ${dirs(mine)}` : related.length ? `go test ${dirs(related)}` : null;
  }
  if (p.kind === 'python') return mine.length && /pytest/.test(p.commands.test) ? `${p.commands.test} ${list}` : null;
  const r = p.runner; if (!r || !mine.length && !(related.length && r.name !== 'node')) return null;
  const ask = mine.length ? list : related.map(quote).join(' '), cmd = mine.length ? r.cmd : r.name === 'jest' ? `${r.cmd} --findRelatedTests` : r.cmd.replace('vitest run', 'vitest related --run');
  // The project's own tools, from here up to the root of the repository.
  const bins = ['.', ...(p.dir === '.' ? [] : p.dir.split('/').map((_, i) => '../'.repeat(i + 1).slice(0, -1)))].map((d) => `$PWD/${d}/node_modules/.bin`);
  return `export PATH="${bins.join(':')}:$PATH"; ${cmd} ${ask}`;
}
const stem = (f) => f.split('/').at(-1).replace(/\.[^.]+$/, '').replace(/^_+|^(test|spec)[_.-]|[_.-]?(test|spec|tests)$/gi, '').replace(/^_+/, '').toLowerCase();
/** Test files named after one of the changed source files. */
export const namesakes = (src, tests) => { const want = new Set(src.map(stem)); return tests.filter((t) => want.has(stem(t))); };
// How slow a suite has to be before it is worth saving on. The tests of this tool set it to nothing.
const PACE = Number(process.env.WATERTIGHT_PACE ?? 1);
const TESTFILE = /[._-](test|spec)s?\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/;
const ABSENT = /Executable doesn't exist at |No module named ['"]?(ruff|mypy|pytest)\b|: command not found|could not determine executable to run/;
const at = (p, cmd) => (p.dir === '.' ? cmd : `${cmd}   (in ${p.dir})`);

// Seaworthy passes its own list, which replaces the config's so the steps are not run twice.
function prepareSteps(config) {
  const fromEnv = process.env.WATERTIGHT_PREPARE;
  if (!fromEnv) return config.prepare;
  try { return JSON.parse(fromEnv); } catch (e) { throw new Error(`WATERTIGHT_PREPARE is not a JSON list of commands: ${e.message}`); }
}

export async function prove({ repo, base: baseRef, head: headRef = 'HEAD', intent = 'change', spec = null, outDir, log = () => {} }) {
  const t0 = Date.now(), head = git(repo, 'rev-parse', headRef + '^{commit}').trim();
  const base = git(repo, 'merge-base', baseRef, head).trim();
  // Criteria always come from the base branch, so a PR cannot lower its own bar.
  const cfgText = show(repo, base, 'watertight.config.json'), config = loadConfig(cfgText), C = config.criteria;
  const files = changes(repo, base, head), gates = [], notChecked = [];
  const gate = (id, title, status, summary, extra = {}) => { gates.push({ id, title, status, summary, failures: [], ...extra }); log(`${{ pass: '✓', fail: '✗', warn: '!', ask: '✋', none: '–', unknown: '?' }[status]} ${title}: ${summary}`); };
  const done = () => {
    const s = gates.map((g) => g.status);
    const verdict = s.includes('fail') ? 'fail' : s.includes('unknown') ? 'inconclusive' : s.includes('ask') ? 'approval' : s.includes('pass') ? 'pass' : 'inconclusive';
    return { verdict, base, head, intent, configured: !!cfgText, criteria: C, files: files.map(({ path, status }) => ({ path, status })), gates, notChecked, ms: Date.now() - t0 };
  };

  const found = integrity(files), bad = found.filter((f) => f.level === 'fail'), asks = found.filter((f) => f.level === 'ask');
  gate('integrity', 'Tests and CI not weakened', bad.length ? 'fail' : asks.length ? 'ask' : found.length ? 'warn' : 'pass',
    bad.length ? `${bad.length} problem${bad.length > 1 ? 's' : ''}` : found.length ? `${found.length} thing${found.length > 1 ? 's' : ''} for a person to confirm` : 'no skipped tests, suppressions or CI edits',
    { failures: bad, asks, warnings: found.filter((f) => f.level === 'warn') });

  const tmp = folder('watertight-'), H = join(tmp, 'head'), B = join(tmp, 'base');
  try {
    git(repo, 'worktree', 'add', '--detach', H, head); git(repo, 'worktree', 'add', '--detach', B, base);
    const allSrc = files.filter((f) => f.status !== 'D' && isSource(f.path)), src = allSrc.filter((f) => projectDirFor(H, f.path) !== null), removedSrc = files.filter((f) => f.status === 'D' && isSource(f.path));
    const tests = files.filter((f) => isTest(f.path)), ui = files.filter((f) => isUi(f.path));
    const dirs = [...new Set([...src, ...tests, ...ui, ...removedSrc].map((f) => projectDirFor(H, f.path)))];
    // A manifest or lockfile change can break a project without touching its source.
    for (const f of files) if (f.status !== 'D' && /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|go\.(mod|sum)|pyproject\.toml|requirements\.txt|tsconfig[^/]*\.json)$/.test(f.path)) { const d = projectDirFor(H, f.path); if (d !== null && !dirs.includes(d)) dirs.push(d); }
    const projects = dirs.filter((d) => d !== null).map((d) => applyOverrides(detectProject(H, d), config));
    // Workspaces often keep every test at the root. A package with no test command of its own is proven by the nearest folder above it that has one.
    const homes = new Map(), proves = (root, d) => !!applyOverrides(detectProject(root, d), config).commands.test;
    const testedBy = (root, path) => {
      const own = projectDirFor(root, path); if (own === null) return null;
      const key = `${root}\0${own}`; if (homes.has(key)) return homes.get(key);
      let d = own; while (d !== null && !proves(root, d)) d = d === '.' ? null : projectDirFor(root, d);
      homes.set(key, d ?? own); return d ?? own;
    };
    for (const f of src) { const d = testedBy(H, f.path); if (!projects.some((p) => p.dir === d)) projects.push(applyOverrides(detectProject(H, d), config)); }
    for (const f of allSrc) if (projectDirFor(H, f.path) === null) notChecked.push(`${f.path}: no package.json, go.mod or Python project found above it.`);
    const orphan = allSrc.length - src.length;
    const cmdMs = C.commandMinutes * 60_000;
    const run = (root, dir, cmd, timeoutMs = cmdMs) => sh(cmd, { cwd: join(root, dir), timeoutMs, env: venv(root, dir) });

    // 1. Every command, whatever the stack.
    const rows = [], cmdFails = [], cmdWarns = [], installed = new Set(); let uninstallable = false;
    const record = (label, r) => { rows.push({ label, ok: r.ok, ms: r.ms }); if (!r.ok) cmdFails.push({ what: `\`${label}\` ${r.timedOut ? 'timed out' : `exited with code ${r.code}`}`, output: tail(r.out), fix: 'Run the same command locally and fix the first error it prints.' }); return r.ok; };
    const steps = prepareSteps(config), prepared = new Map();
    // Builds and generated clients git does not keep: run once per checkout, after its install.
    const runSteps = async (root) => {
      for (const cmd of steps) { const r = await run(root, '.', cmd); if (!r.ok) return { ...r, label: `prepare: ${cmd}` }; }
      return null;
    };
    const prepare = (root) => { if (!prepared.has(root)) prepared.set(root, runSteps(root)); return prepared.get(root); };
    const install = async (root, p) => {
      let r = null;
      if (p.install && !installed.has(root + p.install.dir)) { installed.add(root + p.install.dir); r = await run(root, p.install.dir, p.install.cmd); if (!r.ok) return r; }
      return (await prepare(root)) ?? r;
    };
    // The old version of a project, ready to run, or nothing if it had none.
    const olds = new Map();
    const before = (p) => { if (!olds.has(p.dir)) olds.set(p.dir, (async () => {
      const bp = existsSync(join(B, p.dir)) ? applyOverrides(detectProject(B, p.dir), config) : null;
      if (!bp || bp.broken) return null;
      const ins = await install(B, bp); return { ...bp, ready: !ins || ins.ok, ins };
    })()); return olds.get(p.dir); };
    const suites = new Map(), oldSuite = (p, bp) => { if (!suites.has(p.dir)) suites.set(p.dir, run(B, p.dir, bp.commands.test)); return suites.get(p.dir); };
    // A command that fails is this change's doing only if it did not fail in the same way before.
    const judged = async (label, r, was) => {
      if (r.ok || r.timedOut) return record(label, r);
      if (ABSENT.test(r.out)) { notChecked.push(`\`${label}\`: the tool is not installed.`); return true; }
      const old = await was();
      if (!old || old.ok || old.timedOut) return record(label, r);
      const news = fresh(r.out, old.out, [H, B]);
      if (news.length) return record(label, { ...r, out: news.join('\n') });
      rows.push({ label, ok: false, ms: r.ms, note: 'failed before too' });
      cmdWarns.push({ what: `\`${label}\` already fails without this change`, output: tail(r.out), fix: 'Not caused here, so it does not count against this change. It hides new problems until someone fixes it.' });
      return true;
    };
    // Playwright without its browsers takes minutes to fail every test. It can say in a second where it would look for them.
    const rowless = (p, k) => notChecked.push(`\`${at(p, p.commands[k])}\`: the browsers it needs are not installed.`);
    const noBrowser = async (p) => {
      let s; try { s = JSON.parse(readFileSync(join(H, p.dir, 'package.json'), 'utf8')).scripts ?? {}; } catch { return false; }
      const all = (name, deep = 0) => deep > 4 || !s[name] ? '' : s[name] + ' ' + [...s[name].matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:-\S+\s+)*([\w:.-]+)/g)].map((m) => all(m[1], deep + 1)).join(' ');
      const text = all(/([\w:.-]+)$/.exec(p.commands.e2e)?.[1]); if (!/\bplaywright\s+test\b/.test(text) || /\bplaywright\s+install\b/.test(text)) return false;
      const r = await run(H, p.dir, 'npx --no-install playwright install --dry-run', 60_000), places = [...r.out.matchAll(/Install location:\s+(\S.*)/g)].map((m) => m[1].trim()).filter((d) => /(chromium|firefox|webkit)/.test(d));
      return r.ok && places.length > 0 && !places.some((d) => existsSync(d));
    };
    for (const p of projects) {
      if (p.broken) { cmdFails.push({ what: `${p.dir}: ${p.broken}`, fix: 'Fix the file.' }); continue; }
      const ins = await install(H, p); p.ready = !ins || ins.ok;
      if (ins && !ins.ok) {
        const bp = await before(p), label = at(p, ins.label ?? p.install.cmd);
        if (bp && !bp.ready) { uninstallable = true; rows.push({ label, ok: false, ms: ins.ms }); cmdWarns.push({ what: `\`${label}\` fails, with or without this change`, output: tail(ins.out), fix: 'Nothing about this change can be shown until the project installs here.' }); } else record(label, ins);
        continue;
      }
      if (ins) record(at(p, ins.label ?? p.install.cmd), ins);
      for (const k of ['lint', 'typecheck', 'build', ...Object.keys(p.commands).filter((k) => !['lint', 'typecheck', 'build', 'test'].includes(k))]) {
        if (k === 'e2e' && p.commands[k] && await noBrowser(p)) { rowless(p, k); continue; }
        if (p.commands[k]) await judged(at(p, p.commands[k]), await run(H, p.dir, p.commands[k]), async () => { const bp = await before(p); return bp?.ready && bp.commands[k] ? run(B, p.dir, bp.commands[k]) : null; }); else if (['lint', 'typecheck'].includes(k) && p.kind !== 'go') notChecked.push(`${k} for \`${p.dir}\`: no command found.`);
      }
    }
    // The team asked for these by name, so they must pass even if they were already failing.
    for (const a of config.always) record(a.name ?? a.run, await run(H, a.dir ?? '.', a.run));
    // A linter or build may have rewritten the files under test.
    const kept = files.filter((f) => f.status !== 'D').map((f) => f.path);
    if (kept.length) git(H, 'checkout', '-q', '--force', head, '--', ...kept);
    if (!rows.length && !cmdFails.length) gate('commands', 'Commands pass', 'none', src.length ? 'no lint, typecheck or build command found' : 'no runnable code changed');
    else gate('commands', 'Commands pass', cmdFails.length ? 'fail' : uninstallable ? 'unknown' : cmdWarns.length ? 'warn' : 'pass', uninstallable && !cmdFails.length ? 'the project does not install here, with or without this change' : `${rows.filter((r) => r.ok).length} of ${rows.length} passed`, { failures: cmdFails, warnings: cmdWarns, rows });

    // What to break later is settled here, because how much there is decides whether copies are worth making.
    const planned = plan();
    function plan() {
      const lines = [], ignored = [];
      for (const f of src) { const g = generate(f.path, readFileSync(join(H, f.path), 'utf8'), f.added.map((l) => l.line), f.was); lines.push(...g.byLine); ignored.push(...g.ignored); }
      const part = (old) => lines.map((l) => l.filter((x) => !!x.old === old)).filter((l) => l.length), chosen = pick(part(false), C.maxMutants);
      chosen.push(...pick(part(true), C.maxMutants - chosen.length));
      return { chosen, ignored, total: lines.reduce((n, l) => n + l.length, 0) };
    }
    // Go remembers a pass and gives it again without running anything, which would hide a flaky test.
    const suite = (root, p) => run(root, p.dir, p.kind === 'go' ? `export GOFLAGS="$GOFLAGS -count=1"; ${p.commands.test}` : p.commands.test);
    const inside = (p, path) => (p.dir === '.' ? path : path.slice(p.dir.length + 1)), text = (root, p) => (f) => readFileSync(join(root, p.dir, f), 'utf8');
    // The tests likeliest to notice a change: the ones that came with it, and the ones named after what it touches.
    async function soonest(p) {
      if (p.mutationTest || !(p.testMs > 3000 * PACE)) return null;
      const own = tests.filter((f) => f.status !== 'D' && testedBy(H, f.path) === p.dir).map((f) => f.path), changed = src.filter((f) => testedBy(H, f.path) === p.dir).map((f) => f.path);
      const all = namesakes(changed, git(H, 'ls-files', '--', p.dir).split('\n').filter((f) => isTest(f) && !own.includes(f) && testedBy(H, f) === p.dir));
      for (const list of all.length ? [[...own, ...all], own] : [own]) {
        const cmd = quickTests(p, list.map((f) => inside(p, f)), text(H, p), changed.map((f) => inside(p, f))); if (!cmd) continue;
        const r = await run(H, p.dir, cmd);
        if (holds(r, p.before) && r.ms < p.testMs * 0.7) return { cmd, ms: r.ms };
      }
      return null;
    }
    /**
     * Makes copies of the new version and runs the suite in all of them at the same time. If every one passes, the
     * suite does not mind company, and the rest of the work is shared out between them. If not, nothing is held
     * against the change: the copies are left alone, and everything runs one at a time.
     */
    async function together(p) {
      const n = planned.chosen.filter((x) => testedBy(H, x.path) === p.dir).length, many = Math.min(4, Math.max(2, availableParallelism()), Math.max(2, n));
      if (p.quick === undefined) p.quick = await soonest(p);
      // The rest of the runs are due if it passed, and copies take a while to set up.
      if (n * (p.quick?.ms ?? p.testMs) + (p.before || nearby(p) ? 0 : (C.repeat - 1) * p.testMs) < 40_000 * PACE) return [];
      const made = await Promise.all(Array.from({ length: many - 1 }, async (_, i) => {
        const root = join(tmp, `copy${i + 1}`);
        if (!existsSync(root)) git(repo, 'worktree', 'add', '--detach', root, head);
        const ins = await install(root, p); if (ins && !ins.ok) return null;
        return !p.commands.build || (await run(root, p.dir, p.commands.build)).ok ? root : null;
      }));
      const roots = [H, ...made.filter(Boolean)]; if (roots.length < 2) return [];
      for (const root of roots) if (kept.length) git(root, 'checkout', '-q', '--force', head, '--', ...kept);
      // In a slow suite only the nearest tests are tried side by side, so they alone may be shared out, and a full run gets the machine to itself.
      p.alone = !!nearby(p);
      const rs = p.alone ? [] : await Promise.all(roots.map((root) => suite(root, p))), soon = p.quick ? await Promise.all(roots.map((root) => run(root, p.dir, p.quick.cmd))) : [];
      if (![...rs, ...soon].every((r) => holds(r, p.before))) return [];
      p.roots = roots; p.testMs = Math.max(p.testMs, ...rs.map((r) => r.ms));
      return rs;
    }

    // A change makes its own tests flaky, and seldom the thousands of others. So a slow suite is run once, and the tests nearest to the change are the ones repeated.
    function nearby(p) { return !p.before && p.testMs > 60_000 * PACE && p.quick; }

    // 2. The suite passes, and passes every time.
    const tf = [], trows = [], known = []; let green = true, blind = false;
    for (const p of projects) {
      const code = src.some((f) => testedBy(H, f.path) === p.dir);
      if (!p.ready) { green = false; continue; }
      if (!p.commands.test) { if (code) { green = false; tf.push({ what: `\`${p.dir}\` has no test command, so nothing here can be proven.`, fix: 'Add a `test` script, or set one in watertight.config.json.' }); } continue; }
      const rs = [await suite(H, p)]; p.testMs = rs[0].ms;
      if (rs[0].ok && p.testMs > 60_000 * PACE) p.quick = await soonest(p);
      const near = rs[0].ok && C.repeat > 1 && nearby(p) ? [{ ok: true }] : null; // it passed once to become the quick one
      if (rs[0].ok) await together(p).then((more) => near || rs.push(...more));
      while (near && near.length < C.repeat && near.at(-1).ok) near.push(await run(H, p.dir, p.quick.cmd));
      if (near && !near.at(-1).ok) {
        green = false; p.green = false; trows.push({ label: at(p, p.quick.cmd), ok: false, ms: p.testMs, note: `${near.length - 1}/${near.length} runs passed` });
        tf.push({ what: `Flaky: same code, ${near.length - 1} of ${near.length} runs of \`${at(p, p.quick.cmd)}\` passed.`, output: tail(near.at(-1).out), fix: 'Look for shared state, real clocks, random data or unawaited work.' }); continue;
      }
      while (!near && rs.length < C.repeat && (rs[0].ok || rs.length < 2)) rs.push(await suite(H, p));
      const ok = rs.filter((r) => r.ok).length; p.testMs = Math.max(p.testMs, ...rs.map((r) => r.ms)); p.green = ok === rs.length;
      trows.push({ label: at(p, p.commands.test), ok: p.green, ms: p.testMs, note: near ? `passed, and the tests nearest to the change passed ${near.length} times` : `${ok}/${rs.length} runs passed` });
      if (!p.green) { const sofar = green; green = false; const r = rs.find((x) => !x.ok), bp = ok || r.timedOut ? null : await before(p);
        const was = bp?.ready && bp.commands.test ? await oldSuite(p, bp) : null;
        const worse = was && !was.ok && !was.timedOut ? fresh(r.out, was.out, [H, B]).filter((l) => FAILED.test(l)) : null;
        if (worse?.length) { tf.push({ what: `\`${at(p, p.commands.test)}\` was already failing, and this change makes more of it fail`, output: worse.slice(0, 20).join('\n'), fix: 'Fix the ones listed here. The others were failing before.' }); continue; }
        // The rest of the suite can still be asked, as long as the runner says which tests failed.
        if (worse && rs.every((x) => holds(x, was.out))) {
          p.before = was.out; p.green = true; green = sofar; const n = failing(was.out);
          await together(p);
          known.push({ what: `${n.size > 1 ? 'Some tests were' : 'A test was'} already failing without this change`, output: [...n.keys()].slice(0, 10).join('\n'), fix: 'Nothing to do with this change. Everything else was still checked.' }); continue;
        }
        if (worse) { blind = true; known.push({ what: `\`${at(p, p.commands.test)}\` already fails without this change`, output: tail(r.out), fix: 'Until it passes on the main branch, it cannot show anything about this change.' }); continue; }
        tf.push({ what: ok ? `Flaky: same code, ${ok} of ${rs.length} runs of \`${at(p, p.commands.test)}\` passed.` : `\`${at(p, p.commands.test)}\` ${r.timedOut ? 'timed out' : 'fails'}.`, output: tail(r.out), fix: ok ? 'Look for shared state, real clocks, random data or unawaited work.' : 'Fix the failing test or the code it caught.' }); }
    }
    gate('tests', `Tests pass ${C.repeat} times in a row`, tf.length ? 'fail' : blind ? 'unknown' : known.length ? 'warn' : trows.length ? 'pass' : green ? 'none' : 'unknown', tf.length ? `${tf.length} problem${tf.length > 1 ? 's' : ''}` : blind ? 'they already fail without this change' : known.length ? 'all but the ones that failed before' : trows.length ? trows.map((r) => r.note).join(', ') : green ? 'no tests to run' : 'blocked by a failed install', { failures: tf, warnings: known, rows: trows });

    // Tests written before this PR did not know what the PR would do, so they cannot have been bent to fit it.
    await locked();
    async function locked() {
      const id = 'locked', title = 'Original tests still pass';
      if (!src.length && !removedSrc.length) return gate(id, title, 'none', 'no source changed');
      if (!green) return gate(id, title, 'unknown', 'blocked: tests must pass first');
      const items = []; let edited = 0;
      for (const p of projects) {
        const old = tests.filter((f) => f.status !== 'A' && testedBy(f.status === 'D' ? B : H, f.path) === p.dir);
        if (!old.length || !p.commands.test) continue;
        edited += old.length;
        for (const f of old) { putRaw(H, base, f.oldPath); if (f.oldPath !== f.path) rmSync(join(H, f.path), { force: true }); }
        // The other tests have been run already, so the edited ones are asked on their own first.
        const own = old.filter((f) => TESTFILE.test(f.oldPath)), cmd = p.testMs > 3000 * PACE && own.length && quickTests(p, own.map((f) => inside(p, f.oldPath)), text(H, p)), soon = cmd && await run(H, p.dir, cmd);
        // If they fail, and pass on their own on the old code, it is the new code that breaks them.
        const alone = soon && !soon.ok && !soon.timedOut && (await before(p))?.ready && (await run(B, p.dir, cmd)).ok;
        // Anything might read a fixture, so if one was edited, passing takes the whole suite.
        const r = soon?.ok && own.length === old.length || alone ? soon : await run(H, p.dir, p.commands.test);
        for (const f of old) { if (f.status === 'D' || f.oldPath !== f.path) rmSync(join(H, f.oldPath), { force: true }); if (f.status !== 'D') putRaw(H, head, f.path); }
        if (!holds(r, p.before)) { const f = old.find((x) => r.out.includes(x.path.split('/').at(-1))) ?? old[0]; items.push({ path: f.path, line: f.added[0]?.line ?? 1, what: `This PR ${f.status === 'D' ? 'deleted' : 'edited'} ${old.map((x) => '`' + x.path + '`').join(', ')}. The original version fails on the new code.`, ...(f.removed.length ? { before: f.removed[0].trim(), after: f.added[0]?.text.trim() ?? '(removed)' } : {}), output: tail(r.out, 14), fix: intent === 'refactor' ? 'A refactor should pass the tests it started with.' : 'Fix the code. If the old expectation really is out of date, a person has to say so.' }); }
      }
      gate(id, title, !items.length ? 'pass' : intent === 'refactor' ? 'fail' : 'ask', items.length ? 'the PR changed tests that its own code breaks' : edited ? `${edited} edited test file${edited > 1 ? 's' : ''}, and the original version${edited > 1 ? 's pass' : ' passes'} too` : 'no existing test was edited', intent === 'refactor' ? { failures: items } : { asks: items });
    }
    // Raw bytes, so snapshots and binary fixtures survive the round trip.
    function putRaw(root, ref, p) { mkdirSync(dirname(join(root, p)), { recursive: true }); git(root, 'checkout', '-q', ref, '--', p); git(root, 'reset', '-q', '--', p); }

    // What the source changes amount to: 'words' for comments alone, 'logic' for anything a test could be asked to pin down
    // (a condition, a number, a new function), and 'code' for the rest, such as a type or a renamed option.
    function weight() {
      if (removedSrc.length) return 'logic';
      const does = (path, text, lines) => { const g = generate(path, text, lines); return g.byLine.length || g.ignored.length; };
      let most = 'words';
      for (const f of src) {
        const now = show(repo, head, f.path), was = f.status === 'A' ? '' : show(repo, base, f.oldPath), added = f.added.map((l) => l.line), lang = /\.py$/.test(f.path) ? 'py' : /\.go$/.test(f.path) ? 'go' : 'js';
        if (was && bare(now, lang) === bare(was, lang)) continue;
        if (does(f.path, now, added) || was && does(f.oldPath, was, f.gone) || newNames(f.path, now, added, was).length) return 'logic';
        most = 'code';
      }
      return most;
    }

    // 3. The tests know about this change: they must fail when only the code is taken away.
    await failToPass();
    // Tests of the same thing, or else two that live beside the new ones: if those pass on the old code, it can be tested.
    function control(p, asked) {
      const there = git(B, 'ls-files', '--', p.dir).split('\n').filter((f) => TESTFILE.test(f) && testedBy(B, f) === p.dir), same = namesakes([...src, ...removedSrc].map((f) => f.oldPath ?? f.path), there);
      return same.length ? same : there.filter((f) => dirname(f) === dirname(asked[0].path)).slice(0, 2);
    }
    async function failToPass() {
      const id = 'failtopass', title = 'New tests fail without the change';
      if (intent === 'refactor') return gate(id, title, 'none', 'judged as a refactor');
      if (!C.failToPass) return gate(id, title, 'none', 'turned off in config');
      if (!src.length && !removedSrc.length) return gate(id, title, 'none', 'no source changed');
      const w = weight(); if (w === 'words') return gate(id, title, 'none', 'only comments changed, so there is nothing new to test');
      if (!green) return gate(id, title, 'unknown', 'blocked: tests must pass first');
      const res = [], fails = [], warns = []; let blocked = 0;
      const fresh = () => { git(B, 'checkout', '-q', '--force', base); git(B, 'clean', '-fdq', '-e', 'node_modules', '-e', '.venv'); };
      const failed = (r) => (MISSING.test(r.out) ? 'they fail on the old code, but only because the new code is missing there (weak evidence)' : 'they fail on the old code and pass on the new');
      for (const p of projects) {
        const mine = tests.filter((f) => testedBy(f.status === 'D' ? B : H, f.path) === p.dir), hasSrc = [...src, ...removedSrc].some((f) => testedBy(f.status === 'D' ? B : H, f.path) === p.dir);
        if (!hasSrc || !p.commands.test) continue;
        const live = mine.filter((f) => f.status !== 'D');
        if (!live.length) { warns.push({ what: `\`${p.dir}\`: code changed but no test did.`, fix: 'Fine if existing tests already pin these lines (see the next check). Otherwise add one.' }); continue; }
        const bp = await before(p);
        if (!bp?.commands.test) { res.push(`\`${p.dir}\` had no test command before this PR`); continue; }
        if (!bp.ready) { blocked++; notChecked.push(`fail-to-pass for \`${p.dir}\`: the base branch does not install.`); continue; }
        // The changed tests on their own, before and after: if they pass as they were and fail as they are, that settles it.
        const asked = live.filter((f) => TESTFILE.test(f.path)); // the others go along with them
        if (p.testMs > 3000 * PACE && asked.length) {
          // If they are all new, others that should pass there show that the old code can be tested at all.
          const edited = asked.filter((f) => f.status !== 'A').map((f) => f.oldPath), was = edited.length ? edited : control(p, asked);
          const one = was.length && quickTests(bp, was.map((f) => inside(p, f)), text(B, p));
          if (one && (await run(B, p.dir, one)).ok) {
            for (const f of live) { put(B, f.path, show(repo, head, f.path)); if (f.oldPath !== f.path) rmSync(join(B, f.oldPath), { force: true }); }
            const two = quickTests(bp, asked.map((f) => inside(p, f.path)), text(B, p)), r = two && await run(B, p.dir, two, Math.max(60_000, p.testMs * 4)); fresh();
            if (r && !r.ok) { res.push(failed(r)); continue; }
          }
        }
        if (!holds(await oldSuite(p, bp), p.before)) { res.push('tests that failed on the old code pass now'); continue; }
        for (const f of live) { put(B, f.path, show(repo, head, f.path)); if (f.oldPath !== f.path) rmSync(join(B, f.oldPath), { force: true }); }
        // On the old code a new test may never end: the change may be what ends it.
        const long = Math.max(60_000, (p.testMs ?? 0) * 4), r = await run(B, p.dir, bp.commands.test, long);
        // Machines that run checks are on UTC, where a mistake with time zones cannot be seen.
        const away = 'export TZ=America/New_York; ', zoned = holds(r, p.before) && ABOUT_TIME.test([...src, ...removedSrc].flatMap((f) => [...f.removed, ...f.added.map((l) => l.text)]).join('\n'))
          && !holds(await run(B, p.dir, away + bp.commands.test, long), p.before) && holds(await run(H, p.dir, away + p.commands.test, long), p.before);
        fresh();
        if (zoned) res.push('away from UTC, they fail on the old code and pass on the new');
        else if (holds(r, p.before)) (w === 'logic' ? fails : warns).push({ path: live[0].path, line: live[0].added[0]?.line ?? 1, what: `The new tests pass on the old code too, so they do not test this change: ${live.map((f) => '`' + f.path + '`').join(', ')}.`, fix: 'Assert the behaviour that is new. If nothing should change, label the PR `refactor`.' });
        else res.push(failed(r));
      }
      gate(id, title, fails.length ? 'fail' : blocked ? 'unknown' : warns.length ? 'warn' : res.length ? 'pass' : 'none', fails.length ? 'the evidence does not depend on the change' : blocked ? 'base branch is not healthy enough to compare' : [...new Set(res)].join('; ') || (warns.length ? 'needs a look' : 'nothing to compare'), { failures: fails, warnings: warns });
    }
    function put(root, p, text) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); }

    // 4. Break each changed line on purpose. Tests that stay green are not checking it.
    await mutation();
    async function mutation() {
      const id = 'mutation', title = 'Tests notice when changed lines break';
      if (!src.length) return gate(id, title, 'none', 'no source changed');
      if (!green) return gate(id, title, 'unknown', 'blocked: tests must pass first');
      const { chosen, ignored, total } = planned, still = (x) => (x.near ? 'The tests nearest to it still pass' : 'Tests still pass');
      const warnings = ignored.map((x) => ({ ...x, what: `Excluded from this check by the author: ${x.reason}` }));
      if (!chosen.length) return gate(id, title, warnings.length ? 'warn' : 'none', 'the changed lines have no logic to break', { warnings });
      const end = Date.now() + C.mutationMinutes * 60_000, killed = [], alive = [], invalid = [], elsewhere = [], before = [];
      // In a slow suite the full run comes last, for what the likeliest tests let through, and only if it can still matter.
      const later = [], one = async (p, x, root, full) => {
        const file = join(root, x.path), orig = readFileSync(file, 'utf8');
        x.before = orig.split('\n')[x.line - 1].trim();
        try {
          const mut = apply(orig, x); writeFileSync(file, mut); x.after = mut.split('\n')[x.line - 1].trim();
          // Code that does not compile proves nothing, so it is thrown away rather than counted as caught.
          if (!full && !(await valid(p, root, x.path))) { invalid.push(x); return; }
          const rel = p.dir === '.' ? x.path : x.path.slice(p.dir.length + 1);
          const cmd = p.mutationTest ? p.mutationTest.replaceAll('{file}', quote(rel)) : eager(p, p.commands.test), slack = p.roots ? 2 : 1;
          // The tests that came with the change are the likeliest to notice, so a slow suite is only run in full if they do not.
          let r = p.quick && !full && await run(root, p.dir, eager(p, p.quick.cmd), p.quick.ms * 3 * slack + 5000);
          if (r && holds(r, p.before)) { later.push(x); return; }
          r ||= await run(root, p.dir, cmd, Math.max(10_000, p.testMs * 3 + 5000));
          (holds(r, p.before) ? (x.elsewhere ? elsewhere : x.old ? before : alive) : unbuilt(p, r) ? invalid : killed).push(x);
        } finally { writeFileSync(file, orig); }
      };
      for (const p of projects) {
        const queue = chosen.filter((x) => testedBy(H, x.path) === p.dir); if (!queue.length) continue;
        if (p.quick === undefined) p.quick = await soonest(p);
        const share = (list, full, go = () => true) => Promise.all((full && p.alone ? [H] : p.roots ?? [H]).map(async (root) => { while (list.length && Date.now() <= end && go()) await one(p, list.shift(), root, full); }));
        const sofar = killed.length; await share(queue, false);
        // Once enough has been caught, the rest of a slow suite cannot change the answer, and the report says it was not asked.
        const slow = later.length * p.testMs / (p.alone ? 1 : p.roots?.length ?? 1) > 20_000 * PACE, open = later.filter((x) => !x.old && !x.elsewhere).length, first = killed.length - sofar;
        const settled = () => slow && first > 0 && !queue.length && killed.length - sofar >= C.mutationScore * (first + open);
        later.sort((a, b) => !!a.old - !!b.old || chosen.indexOf(a) - chosen.indexOf(b));
        await share(later, true, () => !settled());
        if (settled()) for (const x of later) { x.near = true; (x.elsewhere ? elsewhere : x.old ? before : alive).push(x); }
        later.length = 0;
      }
      for (const list of [alive, before]) list.sort((a, b) => chosen.indexOf(a) - chosen.indexOf(b));
      // If nothing at all was noticed, the tests do not reach these lines, whichever part of them is new.
      if (!killed.length && !alive.length) alive.push(...before.splice(0));
      const tried = killed.length + alive.length, score = tried ? killed.length / tried : 0, cut = chosen.length - tried - invalid.length - elsewhere.length - before.length;
      if (total > chosen.length) notChecked.push(`${total - chosen.length} further possible breakages (the cap is ${C.maxMutants}).`);
      for (const line of new Set(elsewhere.map((x) => `${x.path}:${x.line}`))) notChecked.push(`${line} depends on which version or system it runs on, and the tests ran on one.`);
      if (cut) notChecked.push(`${cut} planned breakages: the ${C.mutationMinutes}-minute budget ran out.`);
      for (const [x, ...more] of Object.values(Object.groupBy(before, (x) => `${x.path}:${x.line}`))) warnings.push({ path: x.path, line: x.line, what: `${still(x)} when this line is broken (${[x, ...more].map((m) => m.label).join('; ')}). That part of the line is not new, so it does not count against this change.`, before: x.before, after: x.after || '(line removed)', fix: 'Add an assertion that fails for the broken version, if this matters here.' });
      const near = [...alive, ...before].filter((x) => x.near).length; if (near) notChecked.push(`Whether the rest of the suite notices ${near === 1 ? 'a breakage' : `${near} breakages`} that the tests nearest to this change let through. Enough were caught without it.`);
      const perLine = Object.values(Object.groupBy(alive, (x) => `${x.path}:${x.line}`));
      const failures = perLine.map(([x, ...more]) => ({ path: x.path, line: x.line, what: `${still(x)} when this line is broken (${x.label}).${more.length ? ` Also uncaught here: ${more.map((m) => m.label).join('; ')}.` : ''}`, before: x.before, after: x.after || '(line removed)', fix: 'Add an assertion that fails for the broken version.' }));
      const ok = score >= C.mutationScore, enough = tried && cut <= tried;
      const sum = `${killed.length} of ${tried} deliberate breakages caught (${Math.round(score * 100)}%, needs ${Math.round(C.mutationScore * 100)}%)`;
      if (!tried && elsewhere.length && !cut) return gate(id, title, 'none', 'what changed only matters on another version or system', { warnings });
      gate(id, title, !tried ? 'unknown' : !ok ? 'fail' : !enough ? 'unknown' : alive.length || warnings.length ? 'warn' : 'pass', tried ? sum : 'no breakage produced valid code', { ...(ok ? { warnings: [...failures, ...warnings] } : { failures, warnings }), stats: { killed: killed.length, survived: alive.length, invalid: invalid.length, possible: total } });
    }
    // One failure is enough to know that a breakage was noticed.
    function eager(p, cmd) {
      if (p.before) return cmd;
      return p.kind === 'python' && /\bpytest\b/.test(cmd) ? `export PYTEST_ADDOPTS="$PYTEST_ADDOPTS -x"; ${cmd}` : p.kind === 'go' ? cmd.replace(/^go test /, 'go test -failfast ') : cmd;
    }
    // Go says so itself when it fails because the code does not compile.
    function unbuilt(p, r) { return p.kind === 'go' && r.out.split('\n').some((l) => /^FAIL\s.*\[(build|setup) failed\]/.test(l) && !(p.before ?? '').includes(l)); }
    async function valid(p, root, path) {
      if (p.kind === 'go') return !p.mutationTest || (await run(root, p.dir, 'go build ./... && go test -run XXX_NONE ./...')).ok;
      if (p.kind === 'python') return (await sh(`python3 -c "import ast,sys;ast.parse(open(sys.argv[1]).read())" ${quote(join(root, path))}`)).ok;
      if (/\.[cm]?js$/.test(path)) return (await sh(`node --check ${quote(join(root, path))}`)).ok;
      // TypeScript 7 no longer comes with a parser to call, so Node's own is used where it can read the file.
      const js = `const fs=require('fs'),f=process.argv[2],s=fs.readFileSync(f,'utf8');let t;try{t=require(require.resolve('typescript',{paths:[process.argv[1]]}))}catch{}if(t&&t.transpileModule)process.exit(t.transpileModule(s,{fileName:f,reportDiagnostics:true,compilerOptions:{jsx:1}}).diagnostics.length?1:0);const strip=require('module').stripTypeScriptTypes;if(!t||!strip||!/\\.[cm]?ts$/.test(f))process.exit(0);try{strip(s)}catch(e){process.exit(e.code==='ERR_INVALID_TYPESCRIPT_SYNTAX'?1:0)}`;
      return (await sh(`node -e ${quote(js)} ${quote(join(root, p.dir))} ${quote(join(root, path))}`)).ok;
    }

    // 5. What the code does now against what it did before. No test is involved.
    await behaviour();
    async function behaviour() {
      const id = 'behaviour', title = 'Old and new code compared', rows = [];
      const mine = src.filter((f) => langOf(f.path)); if (!mine.length) return gate(id, title, 'none', 'no source changed');
      const listed = Object.fromEntries([['H', H], ['B', B]].map(([k, root]) => [k, git(root, 'ls-files').split('\n')])), rd = (root) => (p) => { try { return readFileSync(join(root, p), 'utf8'); } catch { return null; } };
      let budget = 12;
      for (const f of mine) {
        const p = projects.find((q) => q.dir === projectDirFor(H, f.path)), lang = langOf(f.path); if (p.ready === false) continue;
        const now = lang === 'py' ? await pyList(join(H, f.path), venv(H, p.dir)) : functionsIn(rd(H)(f.path), lang), was = f.status === 'A' ? [] : lang === 'py' ? await pyList(join(B, f.oldPath), venv(B, p.dir)) : functionsIn(rd(B)(f.oldPath) ?? '', lang);
        for (const fn of now) {
          const old = was.find((o) => o.name === fn.name), label = `\`${fn.name}\` in \`${f.path}\``;
          if (old?.body === fn.body || !fn.exported || (lang === 'js' && /^[A-Z]/.test(fn.name) && /x$/.test(f.path)) || (lang === 'go' && (!fn.returns || /^(main|init)$/.test(fn.name)))) continue;
          const skip = (why) => notChecked.push(`Old and new answers from ${label}: ${why}.`);
          if (fn.isAsync) { skip('it is async'); continue; } if (fn.impure) { skip(fn.impure); continue; }
          if (budget-- <= 0) { skip('the limit is 12 functions per PR'); continue; }
          const comparable = old && old.params.length <= fn.params.length && old.params.every((x, i) => x.type === fn.params[i].type), ps = comparable && lang !== 'go' ? old.params : fn.params;
          const lits = literals(fn.body, old?.body), lists = ps.map((x) => candidates(x.type, lits, lang)), odd = ps.find((_, i) => !lists[i]);
          if (odd) { skip(`it takes ${odd.type === 'unsupported' ? 'an argument' : '`' + odd.type + '`'} this tool cannot make up`); continue; }
          const calls = grid(lists).map((args) => ({ name: fn.name, args })), go = (root, path, list) => callAll({ root, dir: p.dir, path, calls, env: venv(root, p.dir), goFiles: lang === 'go' ? siblings(list, rd(root), path) : [] });
          const a = await go(H, f.path, listed.H); if (!a.ok) { skip(a.why); continue; }
          // Put calls near the constants in the code first: that is where mistakes live.
          const near = (c) => (c.args.some((v) => lits.nums.includes(v)) ? 0 : 1), size = (c) => c.args.reduce((n, v) => n + (typeof v === 'number' ? Math.abs(v) + (v < 0 ? 1e9 : 0) : 0), 0);
          const order = calls.map((_, i) => i).sort((x, y) => near(calls[x]) - near(calls[y]) || size(calls[x]) - size(calls[y])), sample = (is, b) => is.slice(0, 5).map((i) => ({ call: showCall(fn.name, calls[i].args), before: b?.[i], after: a.out[i] }));
          if (!old) { rows.push({ path: f.path, name: fn.name, kind: 'new', samples: sample(order), total: calls.length }); continue; }
          if (!comparable || (lang === 'go' && old.params.length !== fn.params.length)) { rows.push({ path: f.path, name: fn.name, kind: 'signature', samples: sample(order), total: calls.length }); continue; }
          if (lang !== 'go') { const bp = applyOverrides(detectProject(B, p.dir), config), ins = await install(B, bp); if (ins && !ins.ok) { skip('the base branch does not install'); continue; } }
          const b = await go(B, f.oldPath, listed.B); if (!b.ok) { skip(`on the base branch, ${b.why}`); continue; }
          const diff = order.filter((i) => a.out[i] !== b.out[i]);
          rows.push({ path: f.path, line: f.added[0]?.line, name: fn.name, kind: diff.length ? 'changed' : 'same', samples: sample(diff, b.out), differ: diff.length, total: calls.length });
        }
      }
      const ch = rows.filter((x) => x.kind === 'changed'), fresh = rows.filter((x) => x.kind === 'new' || x.kind === 'signature');
      if (!rows.length) return gate(id, title, 'none', 'no changed function could be called on its own');
      const items = ch.map((x) => ({ path: x.path, line: x.line, what: `\`${x.name}\` gives a different answer for ${x.differ} of ${x.total} inputs.`, table: x.samples, fix: intent === 'refactor' ? 'A refactor should not change any answer.' : 'Check that each of these is what was asked for.' }));
      const status = !ch.length ? 'pass' : intent === 'refactor' ? 'fail' : config.existingBehaviour === 'show' ? 'warn' : 'ask';
      gate(id, title, status, ch.length ? `${ch.length} existing function${ch.length > 1 ? 's' : ''} answer${ch.length > 1 ? '' : 's'} differently` : [rows.length - fresh.length && `${rows.length - fresh.length} rewritten, same answers`, fresh.length && `${fresh.length} new`].filter(Boolean).join(', '), { [status === 'fail' ? 'failures' : status === 'ask' ? 'asks' : 'warnings']: items, fresh });
    }

    // 6. The running app: probes, and before and after pictures of every page.
    const wanted = parseSpec(spec?.text), specPages = wanted.filter((w) => w.kind === 'page'), specResults = [];
    await app();
    async function app() {
      const id = 'probes', title = 'Running app behaves', vtitle = 'Screens compared', text = show(repo, head, 'watertight.probes.json'), prevText = show(repo, base, 'watertight.probes.json');
      if (!text && prevText) return gate(id, title, 'fail', 'the probes file was deleted', { failures: [{ what: 'watertight.probes.json was deleted.', fix: 'Restore it.' }] });
      let cfg, auto = false;
      if (text) { try { cfg = JSON.parse(text); } catch (e) { return gate(id, title, 'fail', 'watertight.probes.json is not valid JSON', { failures: [{ what: e.message, fix: 'Fix the JSON.' }] }); } }
      else if (ui.length || specPages.length) { cfg = autoApp(); auto = !!cfg; }
      if (!cfg) {
        const hint = { what: `${ui.length} UI file${ui.length > 1 ? 's' : ''} changed and nothing opened the app in a browser.`, fix: 'Add a page to watertight.probes.json.' };
        return ui.length ? gate(id, title, C.uiNeedsProbe ? 'fail' : 'warn', 'no way to start the app is set up', C.uiNeedsProbe ? { failures: [hint] } : { warnings: [hint] }) : gate(id, title, 'none', 'no probes set up');
      }
      if (!src.length && !ui.length && !removedSrc.length) return gate(id, title, 'none', 'no app code changed');
      if (projects.some((p) => p.ready === false)) return gate(id, title, 'unknown', 'blocked by a failed install');
      const prev = prevText ? JSON.parse(prevText) : {}, key = JSON.stringify, all = (c) => [...(c.requests ?? []).map((x) => ({ t: 'http', x })), ...(c.pages ?? []).map((x) => ({ t: 'page', x }))];
      const old = new Set(all(prev).map(key)), now = all(cfg), nowSet = new Set(now.map(key));
      const dropped = [...old].filter((k) => !nowSet.has(k)).map((k) => ({ path: 'watertight.probes.json', line: 1, what: `Existing probe removed or edited: **${JSON.parse(k).x.name ?? JSON.parse(k).x.path}**`, fix: 'Confirm the app is meant to behave differently here.' }));
      for (const w of specPages) now.push({ t: 'page', spec: w, x: { name: w.text, path: w.path, ...(w.not ? { rejectText: w.expect } : { expectText: w.expect }) } });
      if (now.some((n) => n.t === 'page') && !findChrome()) { if (!auto) return gate(id, title, 'unknown', 'Chrome not found on this machine', { asks: dropped }); notChecked.push('What the UI looks like: Chrome was not found on this machine.'); return gate(id, title, 'warn', 'Chrome not found on this machine'); }
      const pd = applyOverrides(detectProject(H, cfg.dir ?? '.'), config), exec = (root, twice) => withApp(cfg, root, async () => {
        const chrome = now.some((n) => n.t === 'page') ? await openChrome() : null, out = [];
        try { for (const n of now) out.push(n.t === 'http' ? await httpProbe(cfg.url, n.x) : await pageProbe(chrome, cfg.url, n.x, { twice })); } finally { chrome?.close(); }
        return out;
      });
      const hi = await install(H, pd); if (hi && !hi.ok) return gate(id, title, 'fail', 'the app does not install', { failures: [{ what: 'Install failed.', output: tail(hi.out) }] });
      const r = await exec(H, true);
      if (!r.started) { const f = { what: `\`${cfg.start}\` did not serve ${cfg.url}`, output: tail(r.log), fix: auto ? 'Tell Watertight how to start the app in watertight.probes.json.' : 'Start it locally with the same command.' }; return gate(id, title, auto ? 'warn' : 'fail', 'the app did not start', auto ? { warnings: [f] } : { failures: [f] }); }
      const bd = existsSync(join(B, cfg.dir ?? '.')) ? applyOverrides(detectProject(B, cfg.dir ?? '.'), config) : null, bi = bd && await install(B, bd);
      const b = !bd || (bi && !bi.ok) ? { started: false } : await exec(B, false);
      now.forEach((n, i) => { if (n.spec) specResults.push({ w: n.spec, ok: r.results[i].ok, why: r.results[i].problems.join('; ') }); });
      const issues = r.results.filter((x, i) => !x.ok && !now[i].spec).map((x) => ({ what: `**${x.name}**: ${x.problems[0]}`, output: x.problems.slice(1).join('\n') || undefined, fix: 'Reproduce it with the app running locally.' })), failures = auto ? [] : issues, warnings = auto ? issues : [];
      // New probes get the same treatment as new tests: they have to fail on the old code.
      const fresh = now.map((n, i) => i).filter((i) => !auto && !now[i].spec && !old.has(key(now[i])) && !now[i].x.alreadyTrue); let fresher = '';
      if (fresh.length && !failures.length && intent !== 'refactor') {
        if (b.started) { for (const i of fresh.filter((k) => b.results[k].ok)) failures.push({ path: 'watertight.probes.json', line: 1, what: `**${b.results[i].name}** also passes on the old code, so it does not test this change.`, fix: 'Check for something new, or mark it `"alreadyTrue": true` if it guards existing behaviour.' }); fresher = `, ${fresh.filter((k) => !b.results[k].ok).length} of ${fresh.length} new ones fail on the old code`; }
        else notChecked.push('Whether new probes fail on the old code: the base branch app did not start.');
      }
      const mineOnly = r.results.filter((_, i) => !now[i].spec);
      gate(id, title, failures.length ? 'fail' : dropped.length ? 'ask' : warnings.length ? 'warn' : 'pass', auto ? (warnings.length ? 'the page opened with errors' : 'the home page opened with no errors') : `${mineOnly.filter((x) => x.ok).length} of ${mineOnly.length} probes passed${fresher}`, { failures, asks: dropped, warnings, rows: mineOnly.map((x) => ({ label: x.name, ok: x.ok })) });

      const pages = now.map((n, i) => i).filter((i) => now[i].t === 'page' && !now[i].spec && r.results[i].view); if (!pages.length) return;
      if (!b.started) { notChecked.push('Before and after pictures: the base branch app did not start.'); return gate('visual', vtitle, 'warn', 'the old version did not start, so there is no before picture'); }
      if (outDir) mkdirSync(outDir, { recursive: true });
      const chrome = await openChrome(), shots = [];
      try {
        for (const i of pages) {
          const A = r.results[i].view, Z = b.results[i].view; if (!Z) continue;
          const c = await compareViews(chrome, Z.png, A.png), shaky = A.again && (await compareViews(chrome, A.png, A.again)).changed > 0, minus = less(Z.lines, A.lines), plus = less(A.lines, Z.lines);
          const s = { name: r.results[i].name, path: now[i].x.path, width: A.width, changed: c.changed > 0, percent: c.percent, shaky, existed: Z.existed, added: plus, removed: minus };
          if (s.changed && outDir) { s.image = `screen-${shots.length + 1}.png`; writeFileSync(join(outDir, s.image), Buffer.from(c.png, 'base64')); }
          shots.push(s);
        }
      } finally { chrome.close(); }
      const diff = shots.filter((s) => s.changed && !(s.shaky && !s.added.length && !s.removed.length)), oldOnes = diff.filter((s) => s.existed);
      for (const s of shots.filter((x) => x.shaky)) notChecked.push(`**${s.name}** looks different each time it loads, so its picture may show changes this PR did not make.`);
      const item = (s) => ({ what: `**${s.name}** (${s.width}px wide) ${s.existed ? 'looks different' : 'is new'}.`, screen: s, fix: intent === 'refactor' ? 'A refactor should not change what people see.' : 'Check the picture against what was asked for.' });
      if (!diff.length) return gate('visual', vtitle, ui.length ? 'warn' : 'pass', `${shots.length} screen${shots.length > 1 ? 's' : ''}, no visible change`, ui.length ? { warnings: [{ what: 'UI code changed, but none of the screens checked look different.', fix: 'Add the page or state this PR changes to watertight.probes.json.' }] } : {});
      const status = !oldOnes.length ? 'pass' : intent === 'refactor' ? 'fail' : config.existingBehaviour === 'show' ? 'warn' : 'ask';
      gate('visual', vtitle, status, `${diff.length} of ${shots.length} screens look different`, { [status === 'fail' ? 'failures' : status === 'ask' ? 'asks' : 'warnings']: diff.map(item) });
    }
    function less(a, b) { const n = new Map(); for (const x of b) n.set(x, (n.get(x) ?? 0) + 1); return a.filter((x) => { const k = n.get(x) ?? 0; if (k) n.set(x, k - 1); return !k; }).slice(0, 12); }
    // With no probes file, open the home page of a Vite or Next.js app on desktop and phone.
    function autoApp() {
      for (const d of [...new Set(ui.map((f) => projectDirFor(H, f.path)))]) {
        if (d === null || !existsSync(join(H, d, 'package.json'))) continue;
        const pkg = JSON.parse(readFileSync(join(H, d, 'package.json'), 'utf8')), deps = { ...pkg.dependencies, ...pkg.devDependencies }, url = 'http://127.0.0.1:41790';
        const start = deps.next ? 'npx --no-install next dev -p 41790 -H 127.0.0.1' : deps.vite ? 'npx --no-install vite --port 41790 --strictPort --host 127.0.0.1' : null;
        if (start) return { dir: d, start, url, startSeconds: 90, pages: [{ name: 'Home page', path: '/' }, { name: 'Home page on a phone', path: '/', width: 390 }] };
      }
      return null;
    }

    // 7. Examples written by whoever asked for the change, before the code existed.
    await examples();
    async function examples() {
      const id = 'spec', title = "Matches the issue's examples", from = spec?.source ? `${spec.source}${spec.author ? ` by ${spec.author}` : ''}` : 'the examples file';
      if (!src.length && !ui.length && !wanted.length) return gate(id, title, 'none', 'no source changed');
      if (!wanted.length) { notChecked.push('Whether this is what was asked for. Nothing outside this PR gives an example of the right answer.'); return config.requireExamples ? gate(id, title, 'fail', 'no examples found', { failures: [{ what: 'This repo needs every PR to link an issue with examples of the right answer.', fix: 'Add a `watertight` code block to the issue, and link it with "Closes #12".' }] }) : gate(id, title, 'none', 'no linked issue gives any'); }
      const sourceFiles = git(H, 'ls-files').split('\n').filter(isSource), failures = [], blocked = []; let ok = 0;
      for (const w of wanted.filter((x) => x.kind === 'bad')) blocked.push({ what: `Could not read this example: \`${w.text}\``, fix: 'Use `Name(1, true) = 2` or `page / shows "text"`.' });
      for (const w of wanted.filter((x) => x.kind === 'call')) {
        const homes = [];
        for (const f of sourceFiles.filter((x) => !w.path || x === w.path)) { const lang = langOf(f); if (!lang) continue; const t = readFileSync(join(H, f), 'utf8'); if (!t.includes(w.name)) continue; const fn = (lang === 'py' ? await pyList(join(H, f)) : functionsIn(t, lang)).find((x) => x.name === w.name && x.exported); if (fn) homes.push(f); }
        if (homes.length !== 1) { (homes.length ? blocked : failures).push({ what: homes.length ? `\`${w.name}\` exists in ${homes.length} files.` : `\`${w.text}\`: there is no function called \`${w.name}\`.`, fix: homes.length ? 'Put the path in front, like `api/discount.go: Discount(1) = 1`.' : 'Export a function with that name, or correct the issue.' }); continue; }
        const f = homes[0], d = projectDirFor(H, f) ?? '.', lang = langOf(f), res = await callAll({ root: H, dir: d, path: f, calls: [{ name: w.name, args: w.args }], env: venv(H, d), goFiles: lang === 'go' ? siblings(sourceFiles, (x) => readFileSync(join(H, x), 'utf8'), f) : [] });
        if (!res.ok) blocked.push({ path: f, line: 1, what: `\`${w.text}\` could not be run: ${res.why}.`, fix: 'Check this one with a probe instead.' });
        else if (matches(res.out[0], w.want)) ok++;
        else failures.push({ path: f, line: files.find((x) => x.path === f)?.added[0]?.line ?? 1, what: `The issue says \`${w.text}\`, but the code gives \`${res.out[0]}\`.`, fix: 'Fix the code. The example was written before it.' });
      }
      for (const { w, ok: good, why } of specResults) good ? ok++ : failures.push({ what: `The issue says \`${w.text}\`: ${why}`, fix: 'Fix the page.' });
      if (specPages.length && !specResults.length) blocked.push({ what: 'The issue has page examples, but the app was not opened.', fix: 'Set up watertight.probes.json.' });
      gate(id, title, failures.length ? 'fail' : blocked.length ? 'unknown' : 'pass', `${ok} of ${wanted.length} from ${from}${spec?.author && spec.author === spec.prAuthor ? ' (who also opened this PR)' : ''}`, { failures: [...failures, ...(failures.length ? blocked : [])], warnings: failures.length ? [] : blocked });
    }
    if (orphan) gate('coverage', 'All changed code is checkable', 'unknown', `${orphan} changed source file${orphan > 1 ? 's' : ''} outside any project`);
  } finally {
    for (const d of [H, B, ...readdirSync(tmp).filter((x) => /^copy\d$/.test(x)).map((x) => join(tmp, x))]) try { git(repo, 'worktree', 'remove', '--force', d); } catch { /* fall through to rm */ }
    rmSync(tmp, { recursive: true, force: true }); try { git(repo, 'worktree', 'prune'); } catch { /* best effort */ }
  }
  return done();
}
