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

const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
async function run({ conclusion = 'success', files = ['a.js'], body = '# ok @someone', comments = [], sha = 'abc', verdict, shots = {}, label }) {
  const dir = mkdtempSync(join(tmpdir(), 'wt-wf-')); mkdirSync(join(dir, 'out')); if (body) writeFileSync(join(dir, 'out/report.md'), body); if (verdict) writeFileSync(join(dir, 'out/report.json'), JSON.stringify({ verdict }));
  for (const [k, v] of Object.entries(shots)) writeFileSync(join(dir, 'out', k), v);
  const calls = {}, rec = (n) => async (a) => { calls[n] = a; };
  const L = { pulls: {}, files: {}, comments: {} };
  const github = { paginate: async (f) => f === L.pulls ? [{ number: 7, head: { sha: 'abc' } }] : f === L.files ? files.map((filename) => ({ filename })) : comments,
    rest: { pulls: { list: L.pulls, listFiles: L.files }, git: { getRef: async () => { throw new Error('none'); }, createBlob: async () => ({ data: { sha: 'blob' } }), createTree: async (a) => { calls.tree = a.tree; return { data: { sha: 'tree' } }; }, createCommit: async () => ({ data: { sha: 'pics' } }), createRef: rec('ref') }, issues: { removeLabel: rec('unlabel'), listComments: L.comments, createComment: rec('create'), updateComment: rec('update') }, repos: { createCommitStatus: rec('status'), getContent: async () => ({ data: { content: Buffer.from(JSON.stringify({ selfApprove: !!label?.self })).toString('base64') } }), getCollaboratorPermissionLevel: async () => ({ data: { permission: label.permission ?? 'write' } }), listCommitStatusesForRef: async () => ({ data: label.history ?? [{ context: 'watertight', state: 'pending', description: 'Needs a person to confirm', target_url: 'u' }] }) } } };
  const context = label ? { eventName: 'pull_request_target', repo: { owner: 'o', repo: 'r' }, payload: { label: { name: 'watertight-approved' }, sender: { type: label.type ?? 'User', login: label.by }, pull_request: { number: 7, head: { sha: 'abc' }, base: { ref: 'main' }, user: { login: 'ai' } } } } : { eventName: 'workflow_run', serverUrl: 'https://github.com', repo: { owner: 'o', repo: 'r' }, payload: { workflow_run: { conclusion, head_sha: sha, head_branch: 'b', html_url: 'u', head_repository: { owner: { login: 'o' } } } } };
  const req = createRequire(import.meta.url), fs = req('fs');
  await new Async('require', 'context', 'github', 'core', script)((m) => m === 'fs' ? { readdirSync: (p) => fs.readdirSync(join(dir, p)), existsSync: (p) => fs.existsSync(join(dir, p)), readFileSync: (p, e) => fs.readFileSync(join(dir, p), e) } : req(m), context, github, { notice() {}, warning(m) { calls.warning = m; } });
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
  assert.match(gate, /permissions:\n  contents: read\n  issues: read\n\n/); assert.ok(!/pull_request_target/.test(gate)); // the workflow that runs PR code never gets the powerful trigger
  assert.ok(!/head\.ref \}\}.*\n?.*run:|run: \|/.test(report)); assert.ok(!/actions\/checkout/.test(report));
  for (const m of (gate + report).matchAll(/uses: \S+@(\S+)/g)) assert.match(m[1], /^[0-9a-f]{40}$/);
});

test('changed behaviour waits for a person instead of failing or passing', async () => {
  const c = await run({ conclusion: 'failure', verdict: 'approval' }); assert.equal(c.status.state, 'pending'); assert.match(c.status.description, /^Needs a person/);
  assert.equal((await run({ conclusion: 'failure', verdict: 'approval', files: ['.watertight/cli.mjs'] })).status.state, 'failure');
  assert.equal((await run({ conclusion: 'failure', verdict: 'pass' })).status.state, 'failure');
});
test('approval: a colleague can, the author, bots and outsiders cannot', async () => {
  const ok = await run({ label: { by: 'sam' } }); assert.equal(ok.status.state, 'success'); assert.match(ok.status.description, /by sam/); assert.ok(ok.unlabel);
  for (const label of [{ by: 'ai' }, { by: 'x', type: 'Bot' }, { by: 'x', permission: 'read' }, { by: 'sam', history: [{ context: 'watertight', state: 'failure', description: 'Not proven' }] }, { by: 'sam', history: [] }]) {
    const c = await run({ label }); assert.equal(c.status, undefined, JSON.stringify(label)); assert.match(c.create.body, /did not accept/); assert.ok(c.unlabel);
  }
  assert.equal((await run({ label: { by: 'ai', self: true } })).status.state, 'success');
});
test('pictures are stored and linked; anything that is not a picture is left out', async () => {
  const c = await run({ body: '![Before and after](screen-1.png) ![x](screen-2.png)', shots: { 'screen-1.png': PNG, 'screen-2.png': 'not a png', 'evil.sh': 'x' } });
  assert.deepEqual(c.tree.map((x) => x.path), ['pr-7/abc/screen-1.png']); assert.ok(c.create.body.includes('https://github.com/o/r/blob/pics/pr-7/abc/screen-1.png?raw=true')); assert.ok(c.create.body.includes('](screen-2.png)')); assert.equal(c.warning, undefined);
});
