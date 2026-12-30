// Styled spans and word wrap over them. Renderer-neutral: app.js turns a line of
// spans into OpenTUI text chunks. A span: { t, fg, bg, bold, italic, underline,
// dim, strike, link, ref } — `link` is the URL a terminal may follow (OSC 8),
// `ref` the reference the link picker opens through the board.
import stringWidth from 'string-width';

export const width = (line) => line.reduce((n, s) => n + stringWidth(s.t), 0);

export function truncate(s, w) {
  if (stringWidth(s) <= w) return s;
  let out = '';
  for (const ch of s) {
    if (stringWidth(out + ch) > w - 1) break;
    out += ch;
  }
  return out + '…';
}

// Cut a line of spans at `w` cells, ending in … when it was longer.
export function fit(line, w) {
  if (width(line) <= w) return line;
  const out = [];
  let used = 0;
  for (const s of line) {
    const room = w - used;
    if (room <= 0) break;
    const t = stringWidth(s.t) > room ? truncate(s.t, room) : s.t;
    out.push({ ...s, t });
    used += stringWidth(t);
    if (t !== s.t) break;
  }
  return out;
}

// Greedy wrap: a line breaks only at whitespace; a word may span several styles.
// `lead` starts the first line, `hang` every later one (default: blanks as wide as lead).
export function wrapSpans(spans, w, lead = [], hang = lead.length ? [{ t: ' '.repeat(width(lead)) }] : []) {
  const words = [];
  let cur = [];
  for (const s of spans) {
    for (const part of s.t.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        if (cur.length) words.push(cur);
        cur = [];
      } else cur.push({ ...s, t: part });
    }
  }
  if (cur.length) words.push(cur);
  const out = [];
  let line = [...lead];
  let lw = width(lead);
  let empty = true;
  const newline = () => { out.push(line); line = [...hang]; lw = width(hang); empty = true; };
  for (const word of words) {
    if (!empty && lw + 1 + width(word) > w) newline();
    if (!empty) { line.push({ t: ' ' }); lw += 1; }
    for (const s of word) {
      let t = s.t;
      // a word longer than the line is cut where it runs out
      while (lw + stringWidth(t) > w && w - lw > 0 && stringWidth(t) > 1) {
        const head = truncate(t, w - lw + 1).replace(/…$/, '');
        if (!head) break;
        line.push({ ...s, t: head });
        t = t.slice(head.length);
        newline();
      }
      if (t) { line.push({ ...s, t }); lw += stringWidth(t); }
    }
    empty = false;
  }
  if (!empty || out.length === 0) out.push(line);
  return out;
}
