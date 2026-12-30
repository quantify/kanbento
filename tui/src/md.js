// Inline markdown → styled spans (checklist items, summaries, comments), with the
// board references in them made into links. Block markdown (the Doc tab) is
// OpenTUI's own renderer; linkifyMarkdown prepares a doc for it.
import { marked } from 'marked';
import { wrapSpans } from './spans.js';

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const CODE = { fg: 'brightYellow' };
const LINK = { fg: 'brightBlue', underline: true };

// What a reference looks like: a handle (slug@id8), a CURIE (type:slug) or a repo
// path (a/b.ext). Whether it names anything is the resolver's call (board.js).
// A URL written out is a link of its own, never searched for references.
const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s<>()\[\]`]*[^\s<>()\[\]`.,;:!?'"]/gi;
export const REF = /[A-Za-z0-9_./-]*[A-Za-z0-9_/-]@[0-9a-f]{8}\b|\b[a-z]+:[a-z0-9][a-z0-9-]*[a-z0-9]\b|(?:\.?[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+/g;

// resolve(token) → { ref, url } | null: `ref` is what the picker opens, `url` what a
// terminal may follow now (null until the board has answered for it).
let resolve = () => null;
export function setResolver(fn) { resolve = fn; }

function linkify(spans) {
  const out = [];
  for (const s of spans) {
    if (s.ref) { out.push(s); continue; }
    let last = 0;
    const hits = [];
    for (const m of s.t.matchAll(URL_RE)) hits.push({ at: m.index, text: m[0], hit: { ref: m[0], url: m[0] } });
    const inUrl = (i) => hits.some((h) => i >= h.at && i < h.at + h.text.length);
    for (const m of s.t.matchAll(REF)) {
      const hit = inUrl(m.index) ? null : resolve(m[0]);
      if (hit) hits.push({ at: m.index, text: m[0], hit });
    }
    hits.sort((a, b) => a.at - b.at);
    for (const { at, text, hit } of hits) {
      if (at > last) out.push({ ...s, t: s.t.slice(last, at) });
      out.push({ ...s, ...(s.fg === CODE.fg ? { underline: true } : LINK), t: text, ref: hit.ref, link: hit.url ?? undefined });
      last = at + text.length;
    }
    out.push(last ? { ...s, t: s.t.slice(last) } : s);
  }
  return out.filter((s) => s.t);
}

function inline(tokens, base = {}) {
  const out = [];
  for (const t of tokens ?? []) {
    switch (t.type) {
      case 'strong': out.push(...inline(t.tokens, { ...base, bold: true })); break;
      case 'em': out.push(...inline(t.tokens, { ...base, italic: true })); break;
      case 'del': out.push(...inline(t.tokens, { ...base, strike: true, dim: true })); break;
      case 'codespan': out.push({ ...base, ...CODE, t: decode(t.text) }); break;
      case 'link':
        // a bare address marked autolinks as mailto: (which-agent@0.0.1) is text, not a link
        if (t.href.startsWith('mailto:') && t.raw === t.text) out.push({ ...base, t: t.text });
        else out.push(...inline(t.tokens, { ...base, ...LINK, link: t.href, ref: t.href }));
        break;
      case 'br': out.push({ t: ' ' }); break;
      case 'text':
        if (t.tokens?.length) out.push(...inline(t.tokens, base));
        else out.push({ ...base, t: decode(t.text) });
        break;
      case 'escape': out.push({ ...base, t: decode(t.text) }); break;
      default: out.push({ ...base, t: decode(t.raw ?? '') });
    }
  }
  return out;
}

// Inline markdown wrapped to `w` cells: lines of spans.
export function mdInline(text, w, lead = [], base = {}, hang) {
  return wrapSpans(linkify(inline(marked.Lexer.lexInline(text), base)), w, lead, hang);
}

// A doc for the native markdown renderer, frontmatter dropped, with the board
// references in it turned into markdown links — outside code fences and existing
// links; a code span that is wholly a reference keeps its code inside the link.
// Returns the markdown and every reference it names (resolved or not), in order.
export function linkifyMarkdown(src) {
  let body = src;
  if (body.startsWith('---\n')) {
    const end = body.indexOf('\n---', 4);
    if (end > 0) body = body.slice(end + 4).replace(/^\n+/, '');
  }
  const refs = [];
  const seen = new Set();
  const note = (label, ref) => { if (!seen.has(ref)) { seen.add(ref); refs.push({ label, ref }); } };
  let fence = false;
  const md = body.split('\n').map((line) => {
    if (/^\s*```/.test(line)) { fence = !fence; return line; }
    if (fence) return line;
    return line.split(/(`[^`]+`|\[[^\]]*\]\([^)]*\))/).map((part) => {
      if (part.startsWith('[')) {
        const m = part.match(/^\[([^\]]*)\]\(([^)\s]+)/);
        if (m) note(m[1].replace(/`/g, ''), m[2]);
        return part;
      }
      if (part.startsWith('`')) {
        const inner = part.slice(1, -1);
        const whole = inner.match(REF);
        const hit = whole?.length === 1 && whole[0] === inner ? resolve(inner) : null;
        if (!hit) return part;
        note(inner, hit.ref);
        return hit.url ? `[${part}](${hit.url})` : part;
      }
      // a URL written out becomes an autolink; references are looked for around it
      return part.split(/(<[^>\s]+>|[a-z][a-z0-9+.-]*:\/\/\S+)/i).map((bit) => {
        if (bit.startsWith('<')) return bit;
        const url = bit.match(URL_RE)?.[0];
        if (url && bit.startsWith(url)) { note(url, url); return `<${url}>${bit.slice(url.length)}`; }
        return bit.replace(REF, (m) => {
          const hit = resolve(m);
          if (!hit) return m;
          note(m, hit.ref);
          return hit.url ? `[${m}](${hit.url})` : m;
        });
      }).join('');
    }).join('');
  }).join('\n');
  return { md, refs };
}
