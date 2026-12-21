import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changes, git, show } from './git.mjs';
import { applyOverrides, detectProject, isSource, isTest, isUi, loadConfig, projectDirFor } from './detect.mjs';
import { integrity } from './integrity.mjs';
import { apply, generate, pick } from './mutate.mjs';
import { findChrome, httpProbe, openChrome, pageProbe, withApp } from './probe.mjs';
import { quote, sh } from './exec.mjs';

const MISSING = /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import|does not provide an export|is not exported|undefined: \w|has no field or method|ImportError|ModuleNotFoundError|AttributeError: module|is not a function|is not defined/;
const tail = (s, n = 25) => s.replace(/\u001b\[[0-9;]*m/g, '').trimEnd().split('\n').slice(-n).join('\n').slice(-3000);
// Each worktree gets its own Python environment, or an editable install of one would shadow the other.
const venv = (root, dir) => { const bin = join(root, dir, '.venv', 'bin'); return existsSync(bin) ? { PATH: `${bin}:${process.env.PATH}` } : undefined; };
const at = (p, cmd) => (p.dir === '.' ? cmd : `${cmd}   (in ${p.dir})`);

export async function prove({ repo, base: baseRef, head: headRef = 'HEAD', intent = 'change', outDir, log = () => {} }) {
  const t0 = Date.now(), head = git(repo, 'rev-parse', headRef + '^{commit}').trim();
  const base = git(repo, 'merge-base', baseRef, head).trim();
  // Criteria always come from the base branch, so a PR cannot lower its own bar.
  const cfgText = show(repo, base, 'watertight.config.json'), config = loadConfig(cfgText), C = config.criteria;
  const files = changes(repo, base, head), gates = [], notChecked = [];
  const gate = (id, title, status, summary, extra = {}) => { gates.push({ id, title, status, summary, failures: [], ...extra }); log(`${{ pass: '✓', fail: '✗', warn: '!', none: '–', unknown: '?' }[status]} ${title}: ${summary}`); };
  const done = () => {
    const s = gates.map((g) => g.status);
    const verdict = s.includes('fail') ? 'fail' : s.includes('unknown') ? 'inconclusive' : s.includes('pass') ? 'pass' : 'inconclusive';
    return { verdict, base, head, intent, configured: !!cfgText, criteria: C, files: files.map(({ path, status }) => ({ path, status })), gates, notChecked, ms: Date.now() - t0 };
  };

  const found = integrity(files), bad = found.filter((f) => f.level === 'fail');
  gate('integrity', 'Tests and CI not weakened', bad.length ? 'fail' : found.length ? 'warn' : 'pass',
    bad.length ? `${bad.length} problem${bad.length > 1 ? 's' : ''}` : found.length ? `${found.length} thing${found.length > 1 ? 's' : ''} for a person to confirm` : 'no skipped tests, suppressions or CI edits',
    { failures: bad, warnings: found.filter((f) => f.level === 'warn') });

  const tmp = mkdtempSync(join(tmpdir(), 'watertight-')), H = join(tmp, 'head'), B = join(tmp, 'base');
  try {
    git(repo, 'worktree', 'add', '--detach', H, head); git(repo, 'worktree', 'add', '--detach', B, base);
    const allSrc = files.filter((f) => f.status !== 'D' && isSource(f.path)), src = allSrc.filter((f) => projectDirFor(H, f.path) !== null), removedSrc = files.filter((f) => f.status === 'D' && isSource(f.path));
    const tests = files.filter((f) => isTest(f.path)), ui = files.filter((f) => isUi(f.path));
    const dirs = [...new Set([...src, ...tests, ...ui, ...removedSrc].map((f) => projectDirFor(H, f.path)))];
    // A manifest or lockfile change can break a project without touching its source.
    for (const f of files) if (f.status !== 'D' && /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|go\.(mod|sum)|pyproject\.toml|requirements\.txt|tsconfig[^/]*\.json)$/.test(f.path)) { const d = projectDirFor(H, f.path); if (d !== null && !dirs.includes(d)) dirs.push(d); }
    const projects = dirs.filter((d) => d !== null).map((d) => applyOverrides(detectProject(H, d), config));
    for (const f of allSrc) if (projectDirFor(H, f.path) === null) notChecked.push(`${f.path}: no package.json, go.mod or Python project found above it.`);
    const orphan = allSrc.length - src.length;
    const cmdMs = C.commandMinutes * 60_000;
    const run = (root, dir, cmd, timeoutMs = cmdMs) => sh(cmd, { cwd: join(root, dir), timeoutMs, env: venv(root, dir) });

    // 1. Every command, whatever the stack.
    const rows = [], cmdFails = [], installed = new Set();
    const record = (label, r) => { rows.push({ label, ok: r.ok, ms: r.ms }); if (!r.ok) cmdFails.push({ what: `\`${label}\` ${r.timedOut ? 'timed out' : `exited with code ${r.code}`}`, output: tail(r.out), fix: 'Run the same command locally and fix the first error it prints.' }); return r.ok; };
    const install = async (root, p) => { if (!p.install || installed.has(root + p.install.dir)) return null; installed.add(root + p.install.dir); return run(root, p.install.dir, p.install.cmd); };
    for (const p of projects) {
      if (p.broken) { cmdFails.push({ what: `${p.dir}: ${p.broken}`, fix: 'Fix the file.' }); continue; }
      const ins = await install(H, p); p.ready = !ins || record(at(p, p.install.cmd), ins);
      if (!p.ready) continue;
      for (const k of ['lint', 'typecheck', 'build', ...Object.keys(p.commands).filter((k) => !['lint', 'typecheck', 'build', 'test'].includes(k))]) {
        if (p.commands[k]) record(at(p, p.commands[k]), await run(H, p.dir, p.commands[k])); else if (['lint', 'typecheck'].includes(k) && p.kind !== 'go') notChecked.push(`${k} for \`${p.dir}\`: no command found.`);
      }
    }
    for (const a of config.always) record(a.name ?? a.run, await run(H, a.dir ?? '.', a.run));
    if (!rows.length && !cmdFails.length) gate('commands', 'Commands pass', 'none', src.length ? 'no lint, typecheck or build command found' : 'no runnable code changed');
    else gate('commands', 'Commands pass', cmdFails.length ? 'fail' : 'pass', `${rows.filter((r) => r.ok).length} of ${rows.length} passed`, { failures: cmdFails, rows });

    // 2. The suite passes, and passes every time.
    const tf = [], trows = []; let green = true;
    for (const p of projects) {
      const code = src.some((f) => projectDirFor(H, f.path) === p.dir);
      if (!p.ready) { green = false; continue; }
      if (!p.commands.test) { if (code) { green = false; tf.push({ what: `\`${p.dir}\` has no test command, so nothing here can be proven.`, fix: 'Add a `test` script, or set one in watertight.config.json.' }); } continue; }
      const rs = []; for (let i = 0; i < C.repeat; i++) { rs.push(await run(H, p.dir, p.commands.test)); if (!rs[0].ok && i >= 1) break; }
      const ok = rs.filter((r) => r.ok).length; p.testMs = Math.max(...rs.map((r) => r.ms)); p.green = ok === rs.length;
      trows.push({ label: at(p, p.commands.test), ok: p.green, ms: p.testMs, note: `${ok}/${rs.length} runs passed` });
      if (!p.green) { green = false; const r = rs.find((x) => !x.ok); tf.push({ what: ok ? `Flaky: same code, ${ok} of ${rs.length} runs of \`${at(p, p.commands.test)}\` passed.` : `\`${at(p, p.commands.test)}\` ${r.timedOut ? 'timed out' : 'fails'}.`, output: tail(r.out), fix: ok ? 'Look for shared state, real clocks, random data or unawaited work.' : 'Fix the failing test or the code it caught.' }); }
    }
    gate('tests', `Tests pass ${C.repeat} times in a row`, tf.length ? 'fail' : trows.length ? 'pass' : green ? 'none' : 'unknown', tf.length ? `${tf.length} problem${tf.length > 1 ? 's' : ''}` : trows.length ? trows.map((r) => r.note).join(', ') : green ? 'no tests to run' : 'blocked by a failed install', { failures: tf, rows: trows });

    // 3. The tests know about this change: they must fail when only the code is taken away.
    await failToPass();
    async function failToPass() {
      const id = 'failtopass', title = intent === 'refactor' ? 'Behaviour unchanged (refactor)' : 'New tests fail without the change';
      if (!C.failToPass) return gate(id, title, 'none', 'turned off in config');
      if (!src.length && !removedSrc.length) return gate(id, title, 'none', 'no source changed');
      if (!green) return gate(id, title, 'unknown', 'blocked: tests must pass first');
      const res = [], fails = [], warns = []; let blocked = 0;
      for (const p of projects) {
        const mine = tests.filter((f) => projectDirFor(f.status === 'D' ? B : H, f.path) === p.dir), hasSrc = [...src, ...removedSrc].some((f) => projectDirFor(f.status === 'D' ? B : H, f.path) === p.dir);
        if (!hasSrc || !p.commands.test) continue;
        const old = mine.filter((f) => f.status !== 'A');
        // The old tests, run against the new code, show whether existing behaviour moved.
        if (old.length) {
          for (const f of old) { put(H, f.oldPath, show(repo, base, f.oldPath)); if (f.oldPath !== f.path) rmSync(join(H, f.path), { force: true }); }
          const r = await run(H, p.dir, p.commands.test);
          for (const f of old) { if (f.status === 'D' || f.oldPath !== f.path) rmSync(join(H, f.oldPath), { force: true }); if (f.status !== 'D') put(H, f.path, show(repo, head, f.path)); }
          if (!r.ok) (intent === 'refactor' ? fails : warns).push({ path: old[0].path, line: old[0].added[0]?.line ?? 1, what: `The previous version of ${old.map((f) => '`' + f.path + '`').join(', ')} fails against the new code, so existing behaviour changed.`, output: tail(r.out, 12), fix: intent === 'refactor' ? 'A refactor should pass the tests it started with.' : 'Confirm that change is intended.' });
          else res.push('old tests still pass');
        }
        if (intent === 'refactor') { if (!old.length) res.push('existing tests pass on the new code'); continue; }
        const live = mine.filter((f) => f.status !== 'D');
        if (!live.length) { warns.push({ what: `\`${p.dir}\`: code changed but no test did.`, fix: 'Fine if existing tests already pin these lines (see the next check). Otherwise add one.' }); continue; }
        const bp = existsSync(join(B, p.dir)) ? applyOverrides(detectProject(B, p.dir), config) : null;
        if (!bp?.commands.test) { res.push(`\`${p.dir}\` had no test command before this PR`); continue; }
        const ins = await install(B, bp); if (ins && !ins.ok) { blocked++; notChecked.push(`fail-to-pass for \`${p.dir}\`: the base branch does not install.`); continue; }
        if (!(await run(B, p.dir, bp.commands.test)).ok) { blocked++; notChecked.push(`fail-to-pass for \`${p.dir}\`: tests were already failing on the base branch.`); continue; }
        for (const f of live) { put(B, f.path, show(repo, head, f.path)); if (f.oldPath !== f.path) rmSync(join(B, f.oldPath), { force: true }); }
        const r = await run(B, p.dir, bp.commands.test);
        git(B, 'checkout', '-q', '--force', base); git(B, 'clean', '-fdq', '-e', 'node_modules', '-e', '.venv');
        if (r.ok) fails.push({ path: live[0].path, line: live[0].added[0]?.line ?? 1, what: `The new tests pass on the old code too, so they do not test this change: ${live.map((f) => '`' + f.path + '`').join(', ')}.`, fix: 'Assert the behaviour that is new. If nothing should change, label the PR `refactor`.' });
        else res.push(MISSING.test(r.out) ? 'they fail on the old code, but only because the new code is missing there (weak evidence)' : 'they fail on the old code and pass on the new');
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
      const lines = [], ignored = [];
      for (const f of src) { const g = generate(f.path, readFileSync(join(H, f.path), 'utf8'), f.added.map((l) => l.line)); lines.push(...g.byLine); ignored.push(...g.ignored); }
      const chosen = pick(lines, C.maxMutants), total = lines.reduce((n, l) => n + l.length, 0);
      const warnings = ignored.map((x) => ({ ...x, what: `Excluded from this check by the author: ${x.reason}` }));
      if (!chosen.length) return gate(id, title, warnings.length ? 'warn' : 'none', 'the changed lines have no logic to break', { warnings });
      const end = Date.now() + C.mutationMinutes * 60_000, killed = [], alive = [], invalid = [];
      for (const x of chosen) {
        if (Date.now() > end) break;
        const p = projects.find((q) => q.dir === projectDirFor(H, x.path)), file = join(H, x.path), orig = readFileSync(file, 'utf8');
        x.before = orig.split('\n')[x.line - 1].trim();
        try {
          const mut = apply(orig, x); writeFileSync(file, mut); x.after = mut.split('\n')[x.line - 1].trim();
          // Code that does not compile proves nothing, so it is thrown away rather than counted as caught.
          if (!(await valid(p, x.path))) { invalid.push(x); continue; }
          const rel = p.dir === '.' ? x.path : x.path.slice(p.dir.length + 1);
          const cmd = p.mutationTest ? p.mutationTest.replaceAll('{file}', quote(rel)) : p.commands.test;
          ((await run(H, p.dir, cmd, Math.max(10_000, p.testMs * 3 + 5000))).ok ? alive : killed).push(x);
        } finally { writeFileSync(file, orig); }
      }
      const tried = killed.length + alive.length, score = tried ? killed.length / tried : 0, cut = chosen.length - tried - invalid.length;
      if (total > chosen.length) notChecked.push(`${total - chosen.length} further possible breakages (the cap is ${C.maxMutants}).`);
      if (cut) notChecked.push(`${cut} planned breakages: the ${C.mutationMinutes}-minute budget ran out.`);
      const perLine = Object.values(Object.groupBy(alive, (x) => `${x.path}:${x.line}`));
      const failures = perLine.map(([x, ...more]) => ({ path: x.path, line: x.line, what: `Tests still pass when this line is broken (${x.label}).${more.length ? ` Also uncaught here: ${more.map((m) => m.label).join('; ')}.` : ''}`, before: x.before, after: x.after || '(line removed)', fix: 'Add an assertion that fails for the broken version.' }));
      const ok = score >= C.mutationScore, enough = tried && cut <= tried;
      const sum = `${killed.length} of ${tried} deliberate breakages caught (${Math.round(score * 100)}%, needs ${Math.round(C.mutationScore * 100)}%)`;
      gate(id, title, !tried ? 'unknown' : !ok ? 'fail' : !enough ? 'unknown' : alive.length || warnings.length ? 'warn' : 'pass', tried ? sum : 'no breakage produced valid code', { ...(ok ? { warnings: [...failures, ...warnings] } : { failures, warnings }), stats: { killed: killed.length, survived: alive.length, invalid: invalid.length, possible: total } });
    }
    async function valid(p, path) {
      if (p.kind === 'go') return (await run(H, p.dir, 'go build ./... && go test -run XXX_NONE ./...')).ok;
      if (p.kind === 'python') return (await sh(`python3 -c "import ast,sys;ast.parse(open(sys.argv[1]).read())" ${quote(join(H, path))}`)).ok;
      if (/\.[cm]?js$/.test(path)) return (await sh(`node --check ${quote(join(H, path))}`)).ok;
      const js = `let t;try{t=require(require.resolve('typescript',{paths:[process.argv[1]]}))}catch{process.exit(0)}const f=process.argv[2];const r=t.transpileModule(require('fs').readFileSync(f,'utf8'),{fileName:f,reportDiagnostics:true,compilerOptions:{jsx:1}});process.exit(r.diagnostics.length?1:0)`;
      return (await sh(`node -e ${quote(js)} ${quote(join(H, p.dir))} ${quote(join(H, path))}`)).ok;
    }

    // 5. The running app behaves, checked from outside.
    await probes();
    async function probes() {
      const id = 'probes', title = 'Running app behaves', text = show(repo, head, 'watertight.probes.json'), prevText = show(repo, base, 'watertight.probes.json');
      const hint = { what: `${ui.length} UI file${ui.length > 1 ? 's' : ''} changed and nothing opened the app in a browser.`, fix: 'Add a page to watertight.probes.json.' };
      if (!text) { if (prevText) return gate(id, title, 'fail', 'the probes file was deleted', { failures: [{ what: 'watertight.probes.json was deleted.', fix: 'Restore it.' }] }); return ui.length ? gate(id, title, C.uiNeedsProbe ? 'fail' : 'warn', 'no probes set up', C.uiNeedsProbe ? { failures: [hint] } : { warnings: [hint] }) : gate(id, title, 'none', 'no probes set up'); }
      if (!src.length && !ui.length && !removedSrc.length) return gate(id, title, 'none', 'no app code changed');
      let cfg; try { cfg = JSON.parse(text); } catch (e) { return gate(id, title, 'fail', 'watertight.probes.json is not valid JSON', { failures: [{ what: e.message, fix: 'Fix the JSON.' }] }); }
      if (projects.some((p) => p.ready === false)) return gate(id, title, 'unknown', 'blocked by a failed install');
      const prev = prevText ? JSON.parse(prevText) : {}, key = JSON.stringify, all = (c) => [...(c.requests ?? []).map((x) => ({ t: 'http', x })), ...(c.pages ?? []).map((x) => ({ t: 'page', x }))];
      const old = new Set(all(prev).map(key)), now = all(cfg), nowSet = new Set(now.map(key)), dropped = [...old].filter((k) => !nowSet.has(k));
      const warnings = dropped.map((k) => ({ path: 'watertight.probes.json', line: 1, what: `Probe removed or edited: ${JSON.parse(k).x.name ?? JSON.parse(k).x.path}`, fix: 'Confirm the app is meant to behave differently here.' }));
      if (now.some((n) => n.t === 'page') && !findChrome()) return gate(id, title, 'unknown', 'Chrome not found on this machine', { warnings });
      const pd = applyOverrides(detectProject(H, cfg.dir ?? '.'), config), exec = async (root, list, shots) => withApp(cfg, root, async () => {
        const chrome = list.some((n) => n.t === 'page') ? await openChrome() : null, out = [];
        try { let i = 0; for (const n of list) out.push(n.t === 'http' ? await httpProbe(cfg.url, n.x) : await pageProbe(chrome, cfg.url, n.x, shots ? join(shots, `page-${++i}.png`) : null)); } finally { chrome?.close(); }
        return out;
      });
      const hi = await install(H, pd); if (hi && !hi.ok) return gate(id, title, 'fail', 'the app does not install', { failures: [{ what: 'Install failed.', output: tail(hi.out) }] });
      if (outDir) mkdirSync(outDir, { recursive: true });
      const r = await exec(H, now, outDir);
      if (!r.started) return gate(id, title, 'fail', 'the app did not start', { failures: [{ what: `\`${cfg.start}\` did not serve ${cfg.url}`, output: tail(r.log), fix: 'Start it locally with the same command.' }], warnings });
      const failures = r.results.filter((x) => !x.ok).map((x) => ({ what: `**${x.name}**: ${x.problems[0]}`, output: x.problems.slice(1).join('\n') || undefined, fix: 'Reproduce it with the app running locally.' }));
      // New probes get the same treatment as new tests: they have to fail on the old code.
      const fresh = now.filter((n) => !old.has(key(n)) && !n.x.alreadyTrue); let fresher = '';
      if (fresh.length && !failures.length && intent !== 'refactor') {
        const bd = existsSync(join(B, cfg.dir ?? '.')) ? applyOverrides(detectProject(B, cfg.dir ?? '.'), config) : null, bi = bd && await install(B, bd);
        const b = bi && !bi.ok ? { started: false } : await exec(B, fresh, null);
        if (b.started) { for (const x of b.results.filter((y) => y.ok)) failures.push({ path: 'watertight.probes.json', line: 1, what: `**${x.name}** also passes on the old code, so it does not test this change.`, fix: 'Check for something new, or mark it `"alreadyTrue": true` if it guards existing behaviour.' }); fresher = `, ${b.results.filter((y) => !y.ok).length} of ${fresh.length} new ones fail on the old code`; }
        else notChecked.push('Whether new probes fail on the old code: the base branch app did not start.');
      }
      const missing = ui.length && !now.some((n) => n.t === 'page'); if (missing) warnings.push(hint);
      gate(id, title, failures.length ? 'fail' : warnings.length ? 'warn' : 'pass', `${r.results.filter((x) => x.ok).length} of ${r.results.length} probes passed${fresher}`, { failures, warnings, rows: r.results.map((x) => ({ label: x.name, ok: x.ok })) });
    }
    if (orphan) gate('coverage', 'All changed code is checkable', 'unknown', `${orphan} changed source file${orphan > 1 ? 's' : ''} outside any project`);
  } finally {
    for (const d of [H, B]) try { git(repo, 'worktree', 'remove', '--force', d); } catch { /* fall through to rm */ }
    rmSync(tmp, { recursive: true, force: true }); try { git(repo, 'worktree', 'prune'); } catch { /* best effort */ }
  }
  return done();
}
