const ICON = { pass: '✅', fail: '❌', warn: '⚠️', none: '➖', unknown: '❔' };
const HEAD = { pass: '✅ Watertight: held up', fail: '❌ Watertight: did not hold up', inconclusive: '❔ Watertight: not proven either way' };
// Output comes from PR code. Longer fences stop it breaking out of the code block.
const fence = (s, lang = '') => { const f = '`'.repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1))); return `${f}${lang}\n${s}\n${f}`; };
const where = (f) => (f.path ? `\`${f.path}${f.line ? ':' + f.line : ''}\` ` : '');

function item(f, n) {
  const l = [`${n}. ${where(f)}${f.what}`];
  if (f.before !== undefined) l.push(indent(fence(`- ${f.before}\n+ ${f.after}`, 'diff')));
  if (f.output) l.push(indent(`<details><summary>Output</summary>\n\n${fence(f.output)}\n\n</details>`));
  if (f.fix) l.push(indent(`**Fix:** ${f.fix}`));
  return l.join('\n\n');
}
const indent = (s) => s.split('\n').map((x) => (x ? '   ' + x : x)).join('\n');

export function markdown(r) {
  const o = [`## ${HEAD[r.verdict]}`, ''];
  const failed = r.gates.filter((g) => g.status === 'fail'), unknown = r.gates.filter((g) => g.status === 'unknown');
  o.push(failed.length ? `Failed: **${failed.map((g) => g.title.toLowerCase()).join('**, **')}**.` : unknown.length ? `Could not finish: ${unknown.map((g) => `**${g.title.toLowerCase()}** (${g.summary})`).join(', ')}.` : r.verdict === 'pass' ? 'Every check that applied to this change passed.' : 'Nothing in this change could be checked.', '');
  o.push('| | Check | Result |', '|---|---|---|', ...r.gates.map((g) => `| ${ICON[g.status]} | ${g.title} | ${g.summary.replaceAll('|', '\\|')} |`), '');
  for (const g of failed) { o.push(`### ${g.title}`, ''); g.failures.slice(0, 10).forEach((f, i) => o.push(item(f, i + 1), '')); if (g.failures.length > 10) o.push(`…and ${g.failures.length - 10} more in the full report.`, ''); }
  const warns = r.gates.flatMap((g) => g.warnings ?? []);
  if (warns.length) { o.push(`<details><summary>For a person to confirm (${warns.length})</summary>`, ''); warns.slice(0, 20).forEach((f, i) => o.push(item(f, i + 1), '')); o.push('</details>', ''); }
  if (r.notChecked.length) o.push(`<details><summary>Not checked (${r.notChecked.length})</summary>`, '', ...r.notChecked.map((x) => `- ${x}`), '', '</details>', '');
  o.push(`<sub>${r.head.slice(0, 7)} against ${r.base.slice(0, 7)} · ${Math.round(r.ms / 1000)}s · ${r.intent === 'refactor' ? 'judged as a refactor · ' : ''}criteria from ${r.configured ? 'the base branch' : 'the defaults'} · A pass means the evidence held, not that no bug exists.</sub>`);
  return o.join('\n');
}

const esc = (s) => String(s).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const prop = (s) => esc(s).replaceAll(':', '%3A').replaceAll(',', '%2C');
export function annotations(r) {
  const out = [];
  for (const g of r.gates) for (const [k, l] of [['error', g.status === 'fail' ? g.failures : []], ['warning', g.warnings ?? []]]) for (const f of l) if (f.path) out.push(`::${k} file=${prop(f.path)},line=${f.line ?? 1},title=${prop(g.title)}::${esc(f.what.replace(/[`*]/g, '') + (f.after !== undefined ? `\n${f.before}  →  ${f.after}` : '') + (f.fix ? `\n${f.fix}` : ''))}`);
  return out;
}
