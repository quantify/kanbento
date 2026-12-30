import { listStats } from './checklist.js';
import { refEdges, presentIncoming, relationDef, collectBacklinks, cardLookup } from './refs.js';
import { handle, truncateTitle } from './projection.js';
import { summary } from './kernel.js';

// What is recorded on a card, whatever its stage: its checklists, its links in both
// directions, and where its doc is — the part of `kanbento brief` after the claim, work
// and scope. Pure: the card, the board's cards and records in; lines out. Only `brief`
// calls it; no write reads records or computes any of this.

const PAD = '          ';
const ITEM = '            ';
const OPEN_CAP = 20; // open items printed per list; the rest is a `checklist` call away
const LINK_CAP = 12; // links printed; the rest is a `refs` call away
const TITLE_MAX = 60;

const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const shellWord = (s) => (/^[\w@.:/-]+$/.test(s) ? s : `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`);

// Every list on the card under its own name: done of active total and the retracted
// count, then each open item with the index `checklist --check` takes, then each
// retracted item with the comment its retraction carried. Done items are counted only.
// No list is chosen or skipped by name.
export function listsPart(checklists, cardHandle) {
  const names = Object.keys(checklists ?? {}).filter((n) => Array.isArray(checklists[n]) && checklists[n].some(Boolean));
  if (!names.length) return ['  lists   none'];
  const out = [];
  names.forEach((name, i) => {
    const items = checklists[name].map((it, idx) => ({ it, idx })).filter((x) => x.it);
    const { done, total } = listStats(checklists[name].filter(Boolean));
    const open = items.filter((x) => !x.it.retracted && !x.it.done);
    const retracted = items.filter((x) => x.it.retracted);
    out.push(`${i ? PAD : '  lists   '}${name} ${done}/${total}${retracted.length ? ` · ${retracted.length} retracted` : ''}`);
    for (const { it, idx } of open.slice(0, OPEN_CAP)) out.push(`${ITEM}${idx + 1}. ${flat(it.text)}`);
    if (open.length > OPEN_CAP) out.push(`${ITEM}… ${open.length - OPEN_CAP} more open — kanbento checklist ${cardHandle} ${shellWord(name)}`);
    for (const { it, idx } of retracted) {
      const why = it.comment?.on === 'retracted' ? flat(it.comment.text) : '';
      out.push(`${ITEM}~${idx + 1}. ${flat(it.text)}${why ? ` — "${why}"` : ''}`);
    }
  });
  return out;
}

// The card's links: its lineage parent, its outgoing edges, and the edges pointing at it
// from cards and records under any name it goes by (cardLookup in refs.js, the lookup
// refs uses), each with the other piece's handle or curie, its stage or status, and its
// title. A symmetric relation, or one written in both directions, prints once.
// `deposited`: a pool-deposited card's spellings -> the record it became (depositAliases).
export function linksPart({ card, cards, records, manifest, deposited = new Map() }) {
  // A name names a card only when no other card answers it too.
  const lookup = cardLookup(cards);
  const cardFor = lookup.cardFor;
  const byCurie = new Map(records.filter((r) => r.curie).map((r) => [r.curie, r]));
  const byPath = new Map(records.map((r) => [r.path, r]));

  const ofCard = (c) => ({ key: c.id, name: handle(c), where: `${c.state ?? '?'}${c.archived ? ' (archived)' : ''}`, title: summary(c) });
  const ofRecord = (r) => ({ key: r.curie ?? r.path, name: r.curie ?? r.path, where: r.status ?? null, title: r.title });
  const target = (v) => {
    const c = cardFor(v);
    if (c) return ofCard(c);
    const r = byCurie.get(deposited.get(v) ?? v);
    return r ? ofRecord(r) : { key: v, name: v, where: 'unresolved', title: null };
  };

  const entries = [];
  const at = new Map(); // label + other piece -> entry, so a link both ways prints once
  const add = (glyph, label, other, plain) => {
    if (other.key === card.id) return;
    const k = `${label}\0${other.key}`;
    const seen = at.get(k);
    if (seen) { if (plain && seen.plain && seen.glyph !== glyph) seen.glyph = '↔'; return; }
    const e = { glyph, label, other, plain };
    at.set(k, e);
    entries.push(e);
  };

  const parentId = card.lineage?.parent;
  if (parentId) {
    const p = cards.find((c) => c.id === parentId);
    add('↳', 'parent', p ? ofCard(p) : { key: parentId, name: parentId.slice(0, 8), where: 'unresolved', title: null }, false);
  }
  for (const e of refEdges(card.payload?.refs)) {
    const symmetric = relationDef(manifest, e.rel)?.symmetric;
    add(symmetric ? '↔' : '→', e.rel, target(e.curie), !symmetric);
  }
  const aliases = lookup.namesOf(card);
  const sources = cards.map((c) => ({ id: c.id, identity: c.binding?.identity ?? c.id, title: summary(c), type: c.type, state: c.state, refs: c.payload?.refs }));
  for (const g of collectBacklinks({ cards: sources, records }, card.id, { aliases }).groups) {
    const p = presentIncoming(manifest, g.rel);
    for (const s of g.sources) {
      const other = s.kind === 'card' ? ofCard(cards.find((c) => c.id === s.ref)) : ofRecord(byPath.get(s.ref) ?? { path: s.ref, title: s.title, status: s.state });
      add(p.glyph, p.label, other, !p.derived);
    }
  }

  if (!entries.length) return ['  links   none'];
  const width = Math.max(...entries.slice(0, LINK_CAP).map((e) => e.label.length));
  const out = entries.slice(0, LINK_CAP).map((e, i) => {
    const o = e.other;
    const rest = [o.where, o.title != null ? `"${truncateTitle(flat(o.title), TITLE_MAX)}"` : null].filter(Boolean);
    return `${i ? PAD : '  links   '}${e.glyph} ${e.label.padEnd(width)}  ${[o.name, ...rest].join(' · ')}`;
  });
  if (entries.length > LINK_CAP) {
    out.push(`${PAD}… ${entries.length - LINK_CAP} more — kanbento refs --from ${handle(card)} · kanbento refs ${handle(card)}`);
  }
  return out;
}

// Where the card's doc is: its path from the repo root, or none.
export function docPart(path) {
  return [`  doc     ${path ?? 'none'}`];
}
