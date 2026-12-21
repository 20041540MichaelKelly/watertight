// Runs shell commands with a hard timeout, killing the whole process tree.
import { spawn } from 'node:child_process';

// PR code must not be able to write to the runner's own control files.
const STRIP = ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH', 'GITHUB_STEP_SUMMARY', 'GITHUB_STATE', 'GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'NODE_TEST_CONTEXT'];

export function childEnv(extra = {}) {
  const env = { ...process.env, CI: 'true', FORCE_COLOR: '0', NO_COLOR: '1',
    // Python caches bytecode by mtime+size, so a same-size mutant could be silently ignored.
    PYTHONDONTWRITEBYTECODE: '1', ...extra };
  for (const k of STRIP) delete env[k];
  return env;
}

const LIMIT = 200_000;
export function sh(cmd, { cwd, timeoutMs = 600_000, env } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn('bash', ['-c', cmd], { cwd, env: childEnv(env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', timedOut = false, done = false;
    const add = (d) => { out += d; if (out.length > LIMIT * 2) out = out.slice(-LIMIT); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    const timer = setTimeout(() => { timedOut = true; killTree(p.pid); }, timeoutMs);
    const finish = (code) => {
      if (done) return; done = true; clearTimeout(timer);
      killTree(p.pid); // sweep up anything the command left running
      resolve({ cmd, code: timedOut ? 124 : code ?? 1, ok: !timedOut && code === 0, timedOut, ms: Date.now() - t0, out: out.slice(-LIMIT) });
    };
    p.on('error', (e) => { out += String(e); finish(127); });
    p.on('exit', (code) => setTimeout(() => finish(code), 30));
  });
}

export function killTree(pid) { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }
export const quote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
