#!/usr/bin/env node
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './git.mjs';
import { leaveNothing } from './exec.mjs';
import { prove } from './gates.mjs';
import { annotations, markdown } from './report.mjs';

const HELP = `watertight: checks whether a pull request's evidence holds up

  watertight run [--base origin/main] [--head HEAD] [--refactor] [--spec issue.json] [--out .watertight-out]
  watertight init        copy the gate and its two workflows into this repo
  watertight init --from OWNER/watertight@v1 [--runner self-hosted,linux]
                         add only the two workflows, and run the gate from a shared company repo

Exit codes: 0 held up, 1 did not, 2 inconclusive, 3 a person needs to confirm`;

const [cmd, ...rest] = process.argv.slice(2), opt = {};
for (let i = 0; i < rest.length; i++) { const k = rest[i].replace(/^--/, ''); if (k === 'refactor') opt[k] = true; else opt[k] = rest[++i]; }
const here = dirname(fileURLToPath(import.meta.url));

if (cmd === 'init') {
  const root = git(process.cwd(), 'rev-parse', '--show-toplevel').trim(), t = join(here, '..', 'templates');
  if (!existsSync(t)) { console.error('Run init from the watertight download, not from the copy inside a repo.'); process.exit(2); }
  const from = opt.from && /^([\w.-]+\/[\w.-]+)@([\w./-]+)$/.exec(opt.from), labels = (opt.runner ?? 'ubuntu-latest').split(',');
  if ('from' in opt && !from) { console.error('--from needs OWNER/REPO@VERSION, for example acme/watertight@v1'); process.exit(2); }
  if (!labels.every((l) => /^[\w.-]+$/.test(l))) { console.error('--runner needs a runner label, or several separated by commas'); process.exit(2); }
  if ('runner' in opt && !from) { console.error('--runner only works together with --from'); process.exit(2); }
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  if (from) {
    const fill = (s) => s.replaceAll('__TOOL__', opt.from).replaceAll('__REPORT__', `${from[1]}/report@${from[2]}`).replaceAll('__RUNNER__', labels.length > 1 ? `[${labels.join(', ')}]` : labels[0]);
    for (const f of ['watertight.yml', 'watertight-report.yml']) { writeFileSync(join(root, '.github/workflows', f), fill(readFileSync(join(t, 'org-' + f), 'utf8'))); console.log(`wrote    .github/workflows/${f}`); }
  } else cpSync(here, join(root, '.watertight'), { recursive: true });
  const put = (from, to) => { if (existsSync(join(root, to)) && to.endsWith('.json')) return console.log(`kept     ${to}`); cpSync(join(t, from), join(root, to)); console.log(`wrote    ${to}`); };
  if (!from) { put('watertight.yml', '.github/workflows/watertight.yml'); put('watertight-report.yml', '.github/workflows/watertight-report.yml'); }
  put('watertight.config.json', 'watertight.config.json');
  console.log('\nCommit these to your default branch, then require the "watertight" status in branch protection.');
} else if (cmd === 'run') {
  try {
    const repo = git(process.cwd(), 'rev-parse', '--show-toplevel').trim(), out = resolve(opt.out ?? '.watertight-out');
    if (!process.env.CI && git(repo, 'status', '--porcelain', '-uno').trim()) console.error('Note: uncommitted changes are not included.\n');
    mkdirSync(out, { recursive: true });
    // Read before any PR code runs, so that code cannot rewrite the examples it is judged against.
    const spec = opt.spec && existsSync(opt.spec) ? (/\.json$/.test(opt.spec) ? JSON.parse(readFileSync(opt.spec, 'utf8')) : { source: opt.spec, text: readFileSync(opt.spec, 'utf8') }) : null;
    leaveNothing(() => git(repo, 'worktree', 'prune'));
    const r = await prove({ repo, spec, base: opt.base ?? 'origin/main', head: opt.head ?? 'HEAD', intent: opt.refactor || process.env.WATERTIGHT_REFACTOR === 'true' ? 'refactor' : 'change', outDir: out, log: (s) => console.log(s) });
    const md = markdown(r);
    writeFileSync(join(out, 'report.json'), JSON.stringify(r, null, 2)); writeFileSync(join(out, 'report.md'), md);
    if (process.env.GITHUB_ACTIONS) { console.log(annotations(r).join('\n')); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md); }
    console.log(`\nVerdict: ${r.verdict}\nReport:  ${join(out, 'report.md')}`);
    process.exit({ pass: 0, fail: 1, inconclusive: 2, approval: 3 }[r.verdict]);
  } catch (e) { console.error(`watertight could not run: ${e.stderr || e.message}`); process.exit(2); }
} else { console.log(HELP); process.exit(cmd ? 2 : 0); }
