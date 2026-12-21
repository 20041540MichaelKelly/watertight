// Runs the shipped report script against a fake GitHub, and checks the triggers.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const report = readFileSync(new URL('../templates/watertight-report.yml', import.meta.url), 'utf8');
const gate = readFileSync(new URL('../templates/watertight.yml', import.meta.url), 'utf8');
const script = report.split('script: |\n')[1].split('\n').map((l) => l.slice(12)).join('\n');
const Async = (async () => {}).constructor;

async function run({ conclusion = 'success', files = ['a.js'], body = '# ok @someone', comments = [], sha = 'abc' }) {
  const dir = mkdtempSync(join(tmpdir(), 'wt-wf-')); mkdirSync(join(dir, 'out')); if (body) writeFileSync(join(dir, 'out/report.md'), body);
  const calls = {}, rec = (n) => async (a) => { calls[n] = a; };
  const L = { pulls: {}, files: {}, comments: {} };
  const github = { paginate: async (f) => f === L.pulls ? [{ number: 7, head: { sha: 'abc' } }] : f === L.files ? files.map((filename) => ({ filename })) : comments,
    rest: { pulls: { list: L.pulls, listFiles: L.files }, issues: { listComments: L.comments, createComment: rec('create'), updateComment: rec('update') }, repos: { createCommitStatus: rec('status') } } };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { workflow_run: { conclusion, head_sha: sha, head_branch: 'b', html_url: 'u', head_repository: { owner: { login: 'o' } } } } };
  const req = createRequire(import.meta.url), fs = req('fs');
  await new Async('require', 'context', 'github', 'core', script)((m) => m === 'fs' ? { existsSync: (p) => fs.existsSync(join(dir, p)), readFileSync: (p, e) => fs.readFileSync(join(dir, p), e) } : req(m), context, github, { notice() {} });
  return calls;
}
test('success sets the status and comments, with mentions defused', async () => {
  const c = await run({}); assert.equal(c.status.state, 'success'); assert.equal(c.status.context, 'watertight'); assert.ok(!c.create.body.includes('@someone'));
});
test('failure sets a failing status and edits the existing comment', async () => {
  const c = await run({ conclusion: 'failure', comments: [{ id: 3, user: { type: 'Bot' }, body: '<!-- watertight -->' }] });
  assert.equal(c.status.state, 'failure'); assert.equal(c.update.comment_id, 3); assert.equal(c.create, undefined);
});
test('a "successful" run on a PR that rewrote the gate is still a failure', async () => {
  for (const f of ['.github/workflows/watertight.yml', '.watertight/gates.mjs', 'watertight.config.json']) assert.equal((await run({ files: [f] })).status.state, 'failure', f);
});
test('a stale commit gets nothing', async () => { assert.deepEqual(await run({ sha: 'old' }), {}); });
test('triggers and permissions', () => {
  assert.match(gate, /types: \[ready_for_review, opened, reopened, synchronize, labeled\]/); assert.match(gate, /draft == false/);
  assert.match(gate, /permissions:\n  contents: read\n\n/); assert.ok(!/pull_request_target/.test(gate + report)); assert.ok(!/actions\/checkout/.test(report));
  for (const m of (gate + report).matchAll(/uses: \S+@(\S+)/g)) assert.match(m[1], /^[0-9a-f]{40}$/);
});
