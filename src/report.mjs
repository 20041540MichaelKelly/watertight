const ICON = { pass: '✅', fail: '❌', warn: '⚠️', none: '➖', unknown: '❔', ask: '✋' };
const HEAD = { pass: '✅ Watertight: held up', fail: '❌ Watertight: did not hold up', inconclusive: '❔ Watertight: not proven either way', approval: '✋ Watertight: a person needs to confirm this' };
export const LABEL = 'watertight-approved';
// One table cell or bullet of text that came from PR code.
const cell = (s) => { const x = String(s ?? '').replace(/[`|\r\n]/g, ' ').slice(0, 120); return x.trim() ? '`' + x + '`' : '(empty)'; };
// Output comes from PR code. Longer fences stop it breaking out of the code block.
const fence = (s, lang = '') => { const f = '`'.repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1))); return `${f}${lang}\n${s}\n${f}`; };
const where = (f) => (f.path ? `\`${f.path}${f.line ? ':' + f.line : ''}\` ` : '');

function item(f, n) {
  const l = [`${n}. ${where(f)}${f.what}`];
  if (f.before !== undefined) l.push(indent(fence(`- ${f.before}\n+ ${f.after}`, 'diff')));
  if (f.table) l.push(indent(['| Call | Before | After |', '|---|---|---|', ...f.table.map((x) => `| ${cell(x.call)} | ${cell(x.before)} | ${cell(x.after)} |`)].join('\n')));
  if (f.screen) {
    if (f.screen.image) l.push(indent(`![Before and after](${f.screen.image})`));
    const w = [...f.screen.removed.map((x) => `- Gone: ${cell(x)}`), ...f.screen.added.map((x) => `- New: ${cell(x)}`)]; if (w.length) l.push(indent(w.join('\n')));
  }
  if (f.output) l.push(indent(`<details><summary>Output</summary>\n\n${fence(f.output)}\n\n</details>`));
  if (f.fix) l.push(indent(`**Fix:** ${f.fix}`));
  return l.join('\n\n');
}
const indent = (s) => s.split('\n').map((x) => (x ? '   ' + x : x)).join('\n');

export function markdown(r) {
  const o = [`## ${HEAD[r.verdict]}`, ''];
  const failed = r.gates.filter((g) => g.status === 'fail'), unknown = r.gates.filter((g) => g.status === 'unknown'), asks = r.gates.filter((g) => g.asks?.length);
  o.push(failed.length ? `Failed: **${failed.map((g) => g.title.toLowerCase()).join('**, **')}**.` : unknown.length ? `Could not finish: ${unknown.map((g) => `**${g.title.toLowerCase()}** (${g.summary})`).join(', ')}.` : asks.length ? 'The checks pass, but this PR changes things that already worked. Someone who did not write it has to say that is intended.' : r.verdict === 'pass' ? 'Every check that applied to this change passed.' : 'Nothing in this change could be checked.', '');
  o.push('| | Check | Result |', '|---|---|---|', ...r.gates.map((g) => `| ${ICON[g.status]} | ${g.title} | ${g.summary.replaceAll('|', '\\|')} |`), '');
  for (const g of failed) { o.push(`### ${g.title}`, ''); g.failures.slice(0, 10).forEach((f, i) => o.push(item(f, i + 1), '')); if (g.failures.length > 10) o.push(`…and ${g.failures.length - 10} more in the full report.`, ''); }
  if (asks.length) {
    o.push('### Is this meant to change?', '', 'None of this relies on tests written in this PR.', '');
    asks.flatMap((g) => g.asks).slice(0, 15).forEach((f, i) => o.push(item(f, i + 1), ''));
    o.push(`**To approve:** ${failed.length ? 'fix the failures above first. Then someone' : 'someone'} other than the author adds the label \`${LABEL}\`. A new push needs a new approval.`, '');
  }
  const fresh = r.gates.flatMap((g) => g.fresh ?? []);
  if (fresh.length) o.push(`<details><summary>What the new code answers (${fresh.length} function${fresh.length > 1 ? 's' : ''})</summary>`, '', ...fresh.flatMap((x) => [`**${cell(x.name)}** in ${cell(x.path)}`, '', '| Call | Answer |', '|---|---|', ...x.samples.map((s) => `| ${cell(s.call)} | ${cell(s.after)} |`), '']), '</details>', '');
  const warns = r.gates.flatMap((g) => g.warnings ?? []);
  if (warns.length) { o.push(`<details><summary>Worth a look (${warns.length})</summary>`, ''); warns.slice(0, 20).forEach((f, i) => o.push(item(f, i + 1), '')); o.push('</details>', ''); }
  if (r.notChecked.length) o.push(`<details><summary>Not checked (${r.notChecked.length})</summary>`, '', ...r.notChecked.map((x) => `- ${x}`), '', '</details>', '');
  o.push(`<sub>${r.head.slice(0, 7)} against ${r.base.slice(0, 7)} · ${Math.round(r.ms / 1000)}s · ${r.intent === 'refactor' ? 'judged as a refactor · ' : ''}criteria from ${r.configured ? 'the base branch' : 'the defaults'} · A pass means the evidence held, not that no bug exists.</sub>`);
  return o.join('\n');
}

const esc = (s) => String(s).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const prop = (s) => esc(s).replaceAll(':', '%3A').replaceAll(',', '%2C');
export function annotations(r) {
  const out = [];
  for (const g of r.gates) for (const [k, l] of [['error', g.status === 'fail' ? g.failures : []], ['warning', [...(g.asks ?? []), ...(g.warnings ?? [])]]]) for (const f of l) if (f.path) out.push(`::${k} file=${prop(f.path)},line=${f.line ?? 1},title=${prop(g.title)}::${esc(f.what.replace(/[`*]/g, '') + (f.after !== undefined ? `\n${f.before}  →  ${f.after}` : '') + (f.fix ? `\n${f.fix}` : ''))}`);
  return out;
}
