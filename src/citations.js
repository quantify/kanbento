import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { KEY_RE, nearKeys, editDistance } from './facts.js';
import { indexRecords } from './binding.js';
import { recordTypes, typeDef } from './manifest.js';
import { storedRelTarget, resolveFactSubject } from './commands.js';
import { handle } from './projection.js';

// Fact citations — a fact named in prose as `subject#key`, in backticks beside the
// number it supports, so a reader meets the fact where it is used. Nothing is
// substituted into text and nothing is enforced: citations are only looked for when
// `kanbento fact` or `lint` runs, never by the verbs that render views, because
// finding them means reading every card and record document.

// A citation: an inline code span (single backticks) whose whole content is
// <subject>#<key>. A subject never contains `#` or whitespace; the key is a fact key.
const CITATION_RE = /^([^\s#`]+)#([^\s#`]+)$/;

export const citationOf = (subject, key) => `${subject}#${key}`;

// The subject and key a code span names, or null when it is not shaped like a citation.
export function parseCitation(content) {
  const m = CITATION_RE.exec(content);
  return m && KEY_RE.test(m[2]) ? { subject: m[1], key: m[2] } : null;
}

const SNIPPET_MAX = 160;

// The line a citation sits on, trimmed and capped around the citation.
function snippet(line, start) {
  const t = line.trim();
  if (t.length <= SNIPPET_MAX) return t;
  const at = start - (line.length - line.trimStart().length);
  const from = Math.max(0, Math.min(at - 60, t.length - SNIPPET_MAX));
  return `${from > 0 ? '…' : ''}${t.slice(from, from + SNIPPET_MAX)}${from + SNIPPET_MAX < t.length ? '…' : ''}`;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;

// Every citation in a markdown document: { subject, key, line, text } in document
// order (line is 1-based). Frontmatter and fenced code blocks are skipped; text
// outside backticks is never a citation. Pure, and never throws.
export function citationsIn(text) {
  const out = [];
  if (typeof text !== 'string' || !text.includes('#') || !text.includes('`')) return out;
  const lines = text.split(/\r\n|\n|\r/);
  let i = 0;
  if (lines[0]?.replace(/^﻿/, '').trimEnd() === '---') { // frontmatter, when it closes
    const close = lines.findIndex((l, n) => n > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (close > 0) i = close + 1;
  }
  let fence = null; // the open fence's marker char and length
  for (; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE_RE.exec(line);
    if (fence) {
      if (f && f[1][0] === fence.ch && f[1].length >= fence.n && !line.slice(f[0].length).trim()) fence = null;
      continue;
    }
    if (f) { fence = { ch: f[1][0], n: f[1].length }; continue; }
    if (!line.includes('`')) continue;
    for (let p = line.indexOf('`'); p >= 0;) {
      let q = p;
      while (line[q] === '`') q++;
      const n = q - p;
      // the closing run: the next run of exactly the same length
      let close = -1;
      for (let c = line.indexOf('`', q); c >= 0; c = line.indexOf('`', c)) {
        let e = c;
        while (line[e] === '`') e++;
        if (e - c === n) { close = c; break; }
        c = e;
      }
      if (close < 0) { p = line.indexOf('`', q); continue; } // an unmatched run is literal text
      if (n === 1) {
        const cit = parseCitation(line.slice(q, close));
        if (cit) out.push({ ...cit, line: i + 1, text: snippet(line, p) });
      }
      p = line.indexOf('`', close + n);
    }
  }
  return out;
}

// --- where citations are looked for ------------------------------------------------

// Every record of every record type (flow:false), indexed once. A record file that
// cannot be read is still indexed by its path (it cites nothing), so one unreadable
// file never fails a read.
export async function recordIndex(manifest, dir) {
  const out = [];
  for (const def of recordTypes(manifest)) out.push(...(await indexRecords(def, dir, { tolerant: true })));
  return out;
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null; // a document that cannot be read cites nothing
  }
}

// A card's document: its bound doc, or its capture text when it has none (or the
// bound file is gone).
export async function cardDocument(card, dir) {
  const text = card.binding?.path ? await readText(resolvePath(dir, card.binding.path)) : null;
  return { ref: handle(card), text: text ?? card.body ?? '' };
}

export async function recordDocument(record, dir) {
  return { ref: record.curie ?? record.path, text: (await readText(resolvePath(dir, record.path))) ?? '' };
}

// The document of a resolved piece (resolvePiece's shape).
export const pieceDocument = (piece, dir) => (piece.kind === 'card' ? cardDocument(piece.card, dir) : recordDocument(piece.record, dir));

// Every document on the board that citations are looked for in: card bound docs
// (archived included; the capture text of a card with no doc) and the record files of
// every record type. Not generated views, vendor stubs or drafts. Returns the cards and
// records too, for the subject resolver.
export async function boardDocuments({ board, dir }) {
  const cards = await board.pool();
  const records = await recordIndex(board.manifest, dir);
  const seen = new Set();
  const docs = [];
  for (const c of cards) {
    if (c.binding?.path) seen.add(resolvePath(dir, c.binding.path));
    docs.push(cardDocument(c, dir));
  }
  for (const r of records) if (!seen.has(resolvePath(dir, r.path))) docs.push(recordDocument(r, dir));
  return { docs: await Promise.all(docs), cards, records };
}

// --- resolving a cited subject -----------------------------------------------------

// Resolve a cited subject to the subject a write would store, so every spelling of a
// card or record (facts, story:facts, facts@fb74fbf5) finds the same fact. Only exact
// spellings count — an id, an 8+ character id prefix, a slug@id handle, a slug, a
// type:slug, a record's CURIE or its bare slug — never a loose prefix, so an ordinary
// code span such as `div#main` cannot match a card by accident. A free namespace:id
// is kept as given. Returns { subject, piece } (subject null when the spelling names
// nothing, e.g. a re-slugged card); memoized; never throws. `records` may be a
// function that loads them on first need. `loose` (optional) resolves a spelling the way
// the pasted read does; it is asked only about a spelling that names nothing, to say
// which stored spelling to write instead (resolver.loose).
export function subjectResolver({ manifest, cards, records, loose }) {
  const memo = new Map();
  const looseMemo = new Map();
  let recs = typeof records === 'function' ? null : records;
  const all = [...(cards instanceof Map ? cards.values() : cards)];
  const one = (list) => (list.length === 1 ? list[0] : null);
  const cardOf = (ref) => {
    const exact = all.find((c) => c.id === ref);
    if (exact) return exact;
    const at = ref.lastIndexOf('@');
    if (at >= 0 && at < ref.length - 1) return one(all.filter((c) => c.id.startsWith(ref.slice(at + 1))));
    const named = one(all.filter((c) => c.slug === ref || (c.type && c.slug && `${c.type}:${c.slug}` === ref)));
    if (named) return named;
    return /^[0-9a-f-]{8,}$/.test(ref) ? one(all.filter((c) => c.id.startsWith(ref))) : null;
  };
  const recordOf = async (ref) => {
    recs ??= await records();
    const curie = ref.includes(':');
    return one(recs.filter((r) => (curie ? r.curie === ref : r.curie?.endsWith(`:${ref}`))));
  };
  const resolveExact = async (raw) => {
    if (memo.has(raw)) return memo.get(raw);
    let out;
    try {
      const card = cardOf(raw);
      const record = card ? null : await recordOf(raw);
      if (card) out = { subject: storedRelTarget({ kind: 'card', card }), piece: true };
      else if (record) out = { subject: storedRelTarget({ kind: 'record', record }), piece: true };
      else {
        const m = /^([A-Za-z][\w.-]*):(\S+)$/.exec(raw);
        out = { subject: m && !typeDef(manifest, m[1]) ? raw : null, piece: false };
      }
    } catch {
      out = { subject: null, piece: false };
    }
    memo.set(raw, out);
    return out;
  };
  // the existing subject nearest a spelling that names nothing (see nearestSubject)
  resolveExact.nearest = async (raw, { current = new Map(), key } = {}) => {
    try {
      recs ??= await records();
      const spellings = [];
      for (const card of all) {
        const s = storedRelTarget({ kind: 'card', card });
        spellings.push([s, s]);
        if (card.slug && card.slug !== s) spellings.push([card.slug, s]);
      }
      for (const r of recs) if (r.curie) spellings.push([r.curie, r.curie], [r.curie.slice(r.curie.indexOf(':') + 1), r.curie]);
      for (const s of current.keys()) spellings.push([s, s]);
      return nearestSubject(raw, spellings, { current, key });
    } catch {
      return null;
    }
  };
  resolveExact.loose = async (raw) => {
    if (!loose) return null;
    if (!looseMemo.has(raw)) looseMemo.set(raw, await loose(raw).then((r) => (r?.piece ? r.subject : null), () => null));
    return looseMemo.get(raw);
  };
  return resolveExact;
}

// The subject a mistyped one most likely meant: of `spellings` ([spelling, stored
// subject] pairs — card slugs and type:slugs, record CURIEs and bare slugs, subjects
// with facts), the closest within two edits or a third of the longer spelling; a tie
// goes to a subject that has `key`, then to one with facts. null when none is close.
export function nearestSubject(raw, spellings, { current = new Map(), key } = {}) {
  const a = String(raw).toLowerCase();
  let best = null;
  for (const [spelling, subject] of spellings) {
    const b = spelling.toLowerCase();
    if (b === a) continue;
    const d = editDistance(a, b);
    if (d > Math.max(2, Math.floor(Math.max(a.length, b.length) / 3))) continue;
    const rank = [d, current.get(subject)?.has(key) ? 0 : 1, current.has(subject) ? 0 : 1, subject];
    if (!best || compareRank(rank, best.rank) < 0) best = { subject, rank };
  }
  return best?.subject ?? null;
}
const compareRank = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3].localeCompare(y[3]);

// The stored subject the pasted read resolves a spelling to (a short id prefix, a slug
// prefix), for a resolver's `loose`; null when it names nothing.
export const looseSpelling = (ctx) => (raw) => resolveFactSubject(ctx, raw);

// Judge one citation against the facts: { ...citation, resolved, row } — row is the
// fact's current reading, or null when the fact does not exist. A spelling that names
// nothing still finds facts stored under it verbatim. null when the span is not a
// citation at all: neither half matches anything real (no fact on the subject, the
// subject is no card or record, the key is not in use) — `div#main`, `Array#map`.
export async function judgeCitation(cit, { resolve, current, ledger }) {
  const r = await resolve(cit.subject);
  const resolved = (!r.subject || !current.has(r.subject)) && current.has(cit.subject) ? cit.subject : r.subject;
  const row = resolved ? current.get(resolved)?.get(cit.key) ?? null : null;
  if (row) return { ...cit, resolved, row };
  const real = (resolved && current.has(resolved)) || r.piece || ledger.has(cit.key);
  if (!real) return null;
  // a spelling that names nothing exactly may still be one the read resolves loosely
  const loose = resolved ? null : await resolve.loose?.(cit.subject);
  // a subject that names nothing at all: the nearest one that exists, as a key gets
  const near = !loose && !r.piece && !current.has(resolved ?? cit.subject) ? await resolve.nearest?.(cit.subject, { current, key: cit.key }) : null;
  return { ...cit, resolved, row: null, ...(loose ? { loose } : {}), ...(near ? { near } : {}) };
}

// Why a judged citation finds no fact — for lint and the reads.
export function whyNotFound(j, { current, ledger }) {
  const s = j.resolved ?? j.subject;
  const near = ledger.has(j.key) ? [] : nearKeys(j.key, ledger.keys());
  const keyNote = ledger.has(j.key) ? '' : ` — no key "${j.key}" is in use${near.length ? ` (close: ${near.join(', ')})` : ''}`;
  if (j.resolved && current.has(j.resolved)) return `${s} has no ${j.key} fact (its keys: ${[...current.get(j.resolved).keys()].sort().join(', ')})${keyNote}`;
  if (j.loose) {
    const there = current.get(j.loose)?.has(j.key) ? '' : ` (${j.loose} has no ${j.key} fact)`;
    return `"${j.subject}" is not an exact spelling of a subject — cite it as \`${citationOf(j.loose, j.key)}\`${there}${keyNote}`;
  }
  const nearNote = j.near ? ` — did you mean \`${citationOf(j.near, j.key)}\`?` : '';
  if (!j.resolved) return `"${j.subject}" names no card or record on this board, and no subject with facts${nearNote}${keyNote}`;
  return `${s} has no facts yet${nearNote}${keyNote}`;
}

// Every citation on the board that `match` keeps — match(citation) is checked on the
// citation as written (cheap, before its subject is resolved), keep(judged) after.
// Each comes back judged, with its document's reference.
export async function citationsOnBoard({ board, dir }, { current, ledger, match = () => true, keep = () => true }) {
  const { docs, cards, records } = await boardDocuments({ board, dir });
  const resolve = subjectResolver({ manifest: board.manifest, cards, records, loose: looseSpelling({ board, dir }) });
  const out = [];
  for (const doc of docs) {
    for (const cit of citationsIn(doc.text)) {
      if (!match(cit)) continue;
      const j = await judgeCitation(cit, { resolve, current, ledger });
      if (j && keep(j)) out.push({ ...j, ref: doc.ref });
    }
  }
  return out;
}

// The board's broken citations as advisory lint findings: one per citation whose fact
// does not exist, never stopping at the first, never throwing.
export async function lintCitations({ board, dir }, { current, ledger }) {
  try {
    const broken = await citationsOnBoard({ board, dir }, { current, ledger, keep: (j) => !j.row });
    return broken.map((j) => ({ kind: 'citation', ref: `${j.ref}:${j.line}`, message: `\`${citationOf(j.subject, j.key)}\` cites no fact — ${whyNotFound(j, { current, ledger })}` }));
  } catch (e) {
    return [{ kind: 'citation', ref: 'citations', message: `citations could not be checked: ${e.message}` }];
  }
}
