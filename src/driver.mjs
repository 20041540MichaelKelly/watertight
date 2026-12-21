// Helper process for behaviour.mjs: bundles one module, or calls its functions and prints each answer.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, a, b, c] = process.argv.slice(2);
if (mode === 'bundle') {
  const req = createRequire(join(a, 'package.json')); let esbuild = null;
  for (const via of [null, 'vite', 'vitest', 'tsx', 'tsup']) try { esbuild = (via ? createRequire(req.resolve(via)) : req)('esbuild'); break; } catch { /* try the next one */ }
  let inputs;
  if (esbuild) {
    const r = await esbuild.build({ entryPoints: [b], bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', outfile: join(c, 'bundle.mjs'), metafile: true, logLevel: 'silent', absWorkingDir: a, banner: { js: "import { createRequire as __wt } from 'node:module'; const require = __wt(import.meta.url);" }, loader: Object.fromEntries(['.css', '.svg', '.png', '.jpg', '.webp', '.gif'].map((x) => [x, 'empty'])) });
    inputs = Object.keys(r.metafile.inputs).filter((p) => !p.includes('node_modules') && /\.[cm]?[jt]sx?$/.test(p)).map((p) => resolve(a, p));
  } else {
    const seen = new Set(), todo = [resolve(b)];
    while (todo.length) { const p = todo.pop(); if (seen.has(p)) continue; seen.add(p); for (const m of readFileSync(p, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) { if (!m[1].startsWith('.')) { if (/^node:(path|url|util|assert)/.test(m[1])) continue; throw new Error('needs a bundler'); } todo.push(resolve(dirname(p), m[1])); } }
    inputs = [...seen];
  }
  writeFileSync(join(c, 'inputs.json'), JSON.stringify(inputs));
} else {
  const mod = await import(pathToFileURL(a).href), calls = JSON.parse(readFileSync(b, 'utf8')), out = [];
  const enc = (v) => (v === undefined ? '"undefined"' : typeof v === 'number' && !Number.isFinite(v) ? JSON.stringify(String(v)) : typeof v === 'function' ? '"a function"' : JSON.stringify(v instanceof Map || v instanceof Set ? [...v] : v) ?? '"undefined"');
  for (const { name, args } of calls) { if (typeof mod[name] !== 'function') throw new Error('not exported: ' + name); try { out.push(enc(mod[name](...structuredClone(args)))); } catch (e) { out.push(JSON.stringify('throws ' + (e?.name ?? 'an error'))); } }
  process.stdout.write('\n' + out.map((o) => 'WT>' + o).join('\n') + '\n');
}
