// Reads examples of the right answer from a fenced `watertight` block in the linked issue:
//   Discount(5000, true) = 4500
//   web/src/price.ts: format(100) = "€1.00"
//   parse("x") = error
//   page /basket shows "Member saving"
//   page /basket hides "Sold out"
export function parseSpec(text) {
  const out = [];
  for (const b of (text ?? '').replaceAll('\r', '').matchAll(/^```watertight[^\n]*\n([\s\S]*?)^```/gm)) for (const raw of b[1].split('\n')) {
    const line = raw.trim(); if (!line || line.startsWith('#')) continue;
    let m = /^page\s+(\/\S*)\s+(shows|hides)\s+"(.+)"$/.exec(line);
    if (m) { out.push({ kind: 'page', text: line, path: m[1], not: m[2] === 'hides', expect: m[3] }); continue; }
    m = /^(?:([\w./-]+\.\w+):\s*)?([A-Za-z_$][\w$]*)\((.*)\)\s*={1,3}\s*(.+)$/.exec(line);
    try { out.push({ kind: 'call', text: line, path: m[1], name: m[2], args: JSON.parse(`[${m[3]}]`), want: m[4] === 'error' ? { error: true } : { value: JSON.parse(m[4]) } }); } catch { out.push({ kind: 'bad', text: line.slice(0, 120) }); }
  }
  return out.slice(0, 60);
}
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon)}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k]))}}` : JSON.stringify(v));
export function matches(out, want) {
  const v = JSON.parse(out);
  if (want.error) return [v].flat().some((x) => typeof x === 'string' && /^(throws |raises |panics$|error: )/.test(x));
  return canon(v) === canon(want.value);
}
