import { kept } from './git.mjs';

// Small, language-agnostic mutation engine. It only touches lines the PR changed.
// Strings, comments and template text are masked first so operators inside them are never mutated.

const langOf = (path) => /\.py$/.test(path) ? 'py' : /\.go$/.test(path) ? 'go' : 'js';

// Same-length copy of the source where non-code characters become \u0001.
export function mask(src, lang, { strings = true } = {}) {
  const o = src.split('');
  const blank = (a, b) => { for (let k = a; k < b && k < o.length; k++) if (o[k] !== '\n') o[k] = '\u0001'; };
  const text = strings ? blank : () => {};
  const code = (i, stop) => {
    let depth = 0, prev = '';
    while (i < src.length) {
      const c = src[i], two = src.slice(i, i + 2), three = src.slice(i, i + 3);
      if (stop && c === '{') depth++;
      if (stop && c === '}') { if (depth === 0) return i; depth--; }
      if (lang === 'py' ? c === '#' : two === '//') { let e = src.indexOf('\n', i); if (e < 0) e = src.length; blank(i, e); i = e; continue; }
      if (lang !== 'py' && two === '/*') { let e = src.indexOf('*/', i + 2); e = e < 0 ? src.length : e + 2; blank(i, e); i = e; continue; }
      if (lang === 'py' && (three === '"""' || three === "'''")) { let e = src.indexOf(three, i + 3); e = e < 0 ? src.length : e + 3; text(i, e); i = e; prev = '"'; continue; }
      if (c === '`' && lang === 'go') { let e = src.indexOf('`', i + 1); e = e < 0 ? src.length : e + 1; text(i, e); i = e; prev = '"'; continue; }
      if (c === '`' && lang === 'js') {
        let j = i + 1, from = i;
        while (j < src.length && src[j] !== '`') {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '$' && src[j + 1] === '{') { text(from, j + 2); j = code(j + 2, true); from = j; }
          j++;
        }
        text(from, j + 1); i = j + 1; prev = '"'; continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
        // An apostrophe in JSX text ("don't") has no partner on the line: treat it as plain text.
        if (src[j] !== c) { i++; continue; }
        text(i, j + 1); i = j + 1; prev = '"'; continue;
      }
      if (lang === 'js' && c === '/' && (prev === '' || /[=(,:;!&|?{}[\n]/.test(prev)) && !/[\s>]/.test(src[i + 1] ?? ' ')) {
        let j = i + 1, cls = false;
        while (j < src.length && src[j] !== '\n' && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
        if (src[j] === '/') { text(i, j + 1); i = j + 1; prev = '"'; continue; }
      }
      if (/\S/.test(c)) prev = c;
      i++;
    }
    return i;
  };
  code(0, false);
  return o.join('');
}

// The code without its comments, for telling a change of words from a change of behaviour.
export const bare = (src, lang) => mask(src, lang, { strings: false }).replaceAll('\u0001', ' ').split('\n').map((l) => (lang === 'py' ? l.trimEnd() : l.trim())).filter((l) => l.trim()).join('\n');

const DECLARES = [/\b(?:func|function\*?|def|class)\s+(?:\([^)]*\)\s*)?([A-Za-z_$][\w$]*)/, /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=.*=>/, /^\s*(?:(?:public|private|protected|static|async|override)\s+)*(?!(?:if|for|while|switch|catch|return|else|do|try|with|function)\b)([A-Za-z_$#][\w$]*)\s*\([^;]*\)\s*(?::[^={]+)?\{/];
/** Names of functions and classes on these lines that the old text did not have. */
export function newNames(path, src, lines, old) {
  const ml = mask(src, langOf(path)).split('\n');
  return lines.map((n) => DECLARES.map((r) => r.exec(ml[n - 1] ?? '')?.[1]).find(Boolean)).filter((n) => n && !new RegExp(`(?<![\\w$])${n.replace(/[$]/g, '\\$')}(?![\\w$])`).test(old));
}

const SWAPS = [
  [/===/g, '!=='], [/!==/g, '==='], [/(?<![=!<>])==(?!=)/g, '!='], [/!=(?!=)/g, '=='],
  [/(?<=\s)<=(?=\s)/g, '<'], [/(?<=\s)>=(?=\s)/g, '>'], [/(?<=\s)<(?=\s)/g, '<='], [/(?<=\s)>(?=\s)/g, '>='],
  [/&&/g, '||'], [/\|\|(?!=)/g, '&&'],
  [/(?<=[\w)\]\u0001] )\+(?= )/g, '-'], [/(?<=[\w)\]\u0001] )-(?= )/g, '+'], [/(?<=[\w)\]] )\*(?= )/g, '/'], [/(?<=[\w)\]] )\/(?= )/g, '*'],
  [/\+=/g, '-='], [/-=/g, '+='], [/\+\+/g, '--'],
];
const WORDS = {
  js: [[/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true']],
  go: [[/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true']],
  py: [[/\bTrue\b/g, 'False'], [/\bFalse\b/g, 'True'], [/(?<=\s)and(?=\s)/g, 'or'], [/(?<=\s)or(?=\s)/g, 'and'], [/\bis not\b/g, 'is'], [/\bnot in\b/g, 'in']],
};
// Lines where a surviving mutant tells a reviewer nothing useful.
const ARID = [/\b(createRoot|hydrateRoot)\(/, /^\s*((?:lazy\s+)?import\b|(?:lazy\s+)?from\s+\S+\s+import\b|export\s+(\*|\{[^}]*\})\s+from\b|package\s|using\s)/, /\b(console|logger|log|slog|logging)\.\w+\(/, /\bfmt\.Print/, /^\s*print\(/, /^\s*(export\s+)?(declare\s+)?(type|interface)\s/, /^\s*@\w+/];

function matching(s, open) {
  const pair = { '(': ')', '{': '}' }[s[open]];
  let d = 0;
  for (let i = open; i < s.length; i++) { if (s[i] === s[open]) d++; else if (s[i] === pair && --d === 0) return i; }
  return -1;
}

// `by: 1 | -1` is a type. Nothing of it is left when the code runs, so no test could notice it change.
const UNION = /(?:\btype\s+[\w$<>, ]+=|[:<]|\bas\b)\s*\|?\s*(?:[\w$.\u0001'"`-]+(?:\[\])?\s*\|(?!\|)\s*)+[\w$.\u0001'"`-]+/g;

// All candidate mutants for one line: [{line, start, end, replacement, label}] with offsets into the file.
function mutantsForLine(text, m, off, line, lang) {
  if (!m.replace(/\u0001/g, '').trim() || ARID.some((r) => r.test(text))) return [];
  const out = [], add = (s, e, r, label) => out.push({ line, start: off + s, end: off + e, replacement: r, label });
  let x;
  if (lang === 'py') {
    if ((x = /^(\s*(?:el)?if )(.+)(:\s*)$/.exec(m))) add(x[1].length, x[1].length + x[2].length, `not (${text.substr(x[1].length, x[2].length)})`, 'condition negated');
    if ((x = /^(\s*return )(?!None\s*$)(.+)$/.exec(m)) && balanced(x[2])) add(x[1].length, m.length, 'None', 'return value dropped');
  } else {
    if ((x = /\bif\s*\(/.exec(m)) && lang === 'js') {
      const o = x.index + x[0].length - 1, c = matching(m, o);
      if (c > 0) add(o + 1, c, `!(${text.slice(o + 1, c)})`, 'condition negated');
    }
    if (lang === 'go' && (x = /^(\s*(?:\} else )?if )([^;{]+)( \{\s*)$/.exec(m))) add(x[1].length, x[1].length + x[2].length, `!(${text.substr(x[1].length, x[2].length)})`, 'condition negated');
    if (lang === 'js') {
      for (const a of m.matchAll(/\b(disabled|checked|hidden|required|readOnly|open|selected|aria-[a-z]+)=\{/g)) {
        const o = a.index + a[0].length - 1, c = matching(m, o); if (c > 0) add(o + 1, c, `!(${text.slice(o + 1, c)})`, `${a[1]} flipped`);
      }
      for (const a of m.matchAll(/\bon[A-Z]\w*=\{/g)) {
        const o = a.index + a[0].length - 1, c = matching(m, o); if (c > 0) add(o + 1, c, 'undefined', `${a[0].slice(0, -2)} handler removed`);
      }
      if ((x = /^(\s*return )(?!undefined|null)([^\s;(<][^;]*);?\s*$/.exec(m)) && balanced(x[2])) add(x[1].length, x[1].length + x[2].length, 'undefined', 'return value dropped');
    }
    if ((x = /^(\s*)((?:await )?[\w$.]+\(.*\));?\s*$/.exec(m)) && balanced(x[2]) && !/^(if|for|while|switch|return|func|function|super|constructor|describe|require)\b/.test(x[2])) add(x[1].length, x[1].length + x[2].length, '', 'call removed');
  }
  for (const [re, r] of [...SWAPS, ...WORDS[lang]]) for (const h of m.matchAll(re)) add(h.index, h.index + h[0].length, r, `${h[0]} → ${r}`);
  for (const h of m.matchAll(/(?<![\w.$#-])\d+(?![\w.])/g)) add(h.index, h.index + h[0].length, String(+h[0] + 1), `${h[0]} → ${+h[0] + 1}`);
  const types = lang === 'js' ? [...m.matchAll(UNION)].map((u) => [off + u.index, off + u.index + u[0].length]) : [];
  return out.filter((x) => !/^(\d+|true|false) → /.test(x.label) || !types.some(([a, b]) => x.start >= a && x.end <= b));
}
// Asking which version or system this is. Only one of the answers can be had here, so the tests can say nothing about the others.
const WHICH = /\bsys\.(version_info|platform|implementation)\b|\bos\.name\b|\bplatform\.\w+\(|\bPY_?\d[\d_]*(_PLUS)?\b|\bTYPE_CHECKING\b|\bprocess\.(platform|arch|versions?)\b|\bruntime\.(GOOS|GOARCH|Version)\b/;
/** The lines that ask, and those that hang on the answer. */
export function elsewhere(lines) {
  const out = new Set(), indent = (l) => /^\s*/.exec(l)[0].length;
  for (let i = 0; i < lines.length; i++) {
    if (!WHICH.test(lines[i])) continue;
    out.add(i + 1);
    if (!/^\s*(?:\}\s*)?(?:else\s+)?(?:if|elif|switch|case)\b/.test(lines[i])) continue;
    const at = indent(lines[i]);
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() && indent(lines[j]) <= at && !(indent(lines[j]) === at && /^\s*(?:\}|else\b|elif\b)/.test(lines[j]))) break;
      out.add(j + 1);
    }
  }
  return out;
}

const balanced = (s) => { let d = 0; for (const c of s) { if ('([{'.includes(c)) d++; if (')]}'.includes(c) && --d < 0) return false; } return d === 0; };

/** was: for a changed line, the line it was before. What the two share is not this change's work. */
export function generate(path, src, changedLines, was = new Map()) {
  const lang = langOf(path), m = mask(src, lang);
  const lines = src.split('\n'), ml = m.split('\n'), want = new Set(changedLines), byLine = [], ignored = [], other = elsewhere(ml);
  let off = 0;
  for (let i = 0; i < lines.length; i++) {
    if (want.has(i + 1)) {
      const ig = /watertight-ignore-next-line\b:?\s*(.*?)(?:\*\/.*)?$/.exec(lines[i - 1] ?? '');
      if (ig && ig[1].trim()) ignored.push({ path, line: i + 1, reason: ig[1].trim() });
      else {
        const same = was.has(i + 1) ? kept(was.get(i + 1), lines[i]) : [];
        // Every word and sign it touches was there before, and nothing was taken out from between them.
        const isOld = (x) => {
          const from = x.start - off, to = x.end - off, at = same.findIndex(([a, b]) => a < to && b > from);
          if (at < 0) return false;
          let k = at;
          for (; k + 1 < same.length && same[k + 1][0] < to; k++) if (same[k + 1][2] !== same[k][2] + 1) return false;
          if (lines[i].slice(from, to).split('').some((c, n) => c.trim() && !same.some(([a, b]) => from + n >= a && from + n < b))) return false;
          // A sign on its own is judged alone. A whole condition is not the same one if something next to it went.
          return x.label.includes('→') || (same[at - 1]?.[2] ?? -1) === same[at][2] - 1 && (same[k + 1]?.[2] ?? same.words) === same[k][2] + 1;
        };
        const ms = mutantsForLine(lines[i], ml[i], off, i + 1, lang).map((x) => ({ ...x, path, ...(isOld(x) ? { old: true } : {}), ...(other.has(i + 1) ? { elsewhere: true } : {}) }));
        if (ms.length) byLine.push(ms);
      }
    }
    off += lines[i].length + 1;
  }
  return { byLine, ignored };
}

export const apply = (src, x) => src.slice(0, x.start) + x.replacement + src.slice(x.end);

// Breadth first: one mutant on every changed line before a second on any, so a cap never hides a whole file.
export function pick(byLine, max) {
  const out = [];
  for (let round = 0; out.length < max; round++) {
    const layer = byLine.filter((l) => l[round]).map((l) => l[round]);
    if (!layer.length) break;
    const room = max - out.length;
    if (layer.length <= room) out.push(...layer);
    else for (let i = 0; i < room; i++) out.push(layer[Math.floor((i * layer.length) / room)]);
  }
  return out;
}
