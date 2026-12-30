// The board and card data, and the card view's Overview and History tabs as lines
// of styled spans (the Doc tab is native markdown, see app.js). Everything is read
// through the CLI (board.js).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { kb, sql, quote, BOARD_DIR } from './board.js';
import { mdInline } from './md.js';
import { wrapSpans, width } from './spans.js';

export const TABS = ['Overview', 'Doc', 'History'];
export const ROLE_COLOR = { options: 'brightBlack', commit: 'yellow', active: 'blue', loop: 'magenta', done: 'green' };
export const GLYPH = { options: '○', commit: '◆', active: '▶', loop: '↻', done: '✓' };

// ── the board: a column per stage the manifest declares, in flow order ───────
// Empty stages keep their column: the board's shape is the manifest's, not the
// cards' (a view built from the items present loses the declared structure).
export function buildColumns(stages, cards) {
  const cols = stages.map((s) => ({ stage: s.id, role: s.role, wip: s.wip ?? null, cards: [] }));
  const by = new Map(cols.map((c) => [c.stage, c]));
  for (const c of cards) by.get(c.stage)?.cards.push(c);
  return cols;
}

// The selected card in a column: the one picked ({ id, at }), wherever a refresh
// put it, since cards sit newest first and move as other sessions write; when it
// has left the column, the position it was picked at.
export function selectedIndex(cards, sel) {
  const j = sel?.id ? cards.findIndex((k) => k.id === sel.id) : -1;
  return j >= 0 ? j : Math.max(0, Math.min(sel?.at ?? 0, cards.length - 1));
}
export const pick = (cards, i) => ({ id: cards[i]?.id, at: i });

export function loadColumns() {
  const stages = sql('select id, role, wip from stages order by position');
  const cards = sql(`
    select c.id, c.handle, c.type, c.title, c.stage, c.updated_at,
      (select count(*) from checklist_items i where i.card_id=c.id and i.list='Acceptance Criteria' and i.retracted=0) ac_total,
      (select count(*) from checklist_items i where i.card_id=c.id and i.list='Acceptance Criteria' and i.retracted=0 and i.done=1) ac_done
    from cards c where c.archived=0 order by c.updated_at desc`);
  return buildColumns(stages, cards);
}

// ── one card: its row, checklists, links both ways, events, summary and doc ──
export function loadCard(handle) {
  const [c] = sql(`select id, handle, type, title, stage, stage_role role, created_at, updated_at from cards where handle='${quote(handle)}'`);
  if (!c) throw new Error(`no card ${handle}`);
  const id = quote(c.id);
  const items = sql(`select list, position, text, done, retracted, comment from checklist_items where card_id='${id}' order by list='Acceptance Criteria' desc, list, position`);
  const links = sql(`
    select 'out' dir, l.rel, coalesce(t.handle, l.target) target, t.stage, t.stage_role role, t.title
      from links l left join cards t on t.id=l.to_id where l.from_kind='card' and l.from_id='${id}'
    union all
    select 'in', l.rel, coalesce(f.handle, l.from_id), f.stage, f.stage_role, f.title
      from links l left join cards f on l.from_kind='card' and f.id=l.from_id where l.to_id='${id}'`);
  const history = kb(['card', c.handle, '--history']);
  const full = JSON.parse(kb(['card', c.handle]));
  let doc = null;
  if (full.binding?.path) {
    try { doc = readFileSync(join(BOARD_DIR, full.binding.path), 'utf8'); } catch { /* bound, not on disk */ }
  }
  return { ...c, body: full.body ?? '', items, links, history, doc };
}

// The card's own text: what its references are looked for in.
export function cardText(c) {
  return [c.body, c.doc ?? '', ...c.items.flatMap((i) => [i.text, i.comment ?? '']), ...c.links.map((l) => l.target), c.history].join('\n');
}

// ── helpers ──────────────────────────────────────────────────────────────────
export const bar = (done, total, w) => {
  const n = total ? Math.round((done / total) * w) : 0;
  return '█'.repeat(n) + '░'.repeat(w - n);
};
const plain = (t, o = {}) => [{ t, ...o }];
export const ago = (iso) => {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
};
const section = (title, extra = '') => [[], plain(`▍ ${title}${extra ? `  ${extra}` : ''}`, { fg: 'cyan', bold: true })];

// ── the header above the tabs ────────────────────────────────────────────────
export function headerLines(c, w) {
  const out = [plain(` ${GLYPH[c.role] ?? '·'} ${c.stage.toUpperCase()}   ${c.type ?? 'untyped'} · ${c.handle} · updated ${ago(c.updated_at)} · created ${ago(c.created_at)}`, { fg: ROLE_COLOR[c.role], bold: true })];
  const title = wrapSpans([{ t: c.title, bold: true }], w - 2, [{ t: ' ' }]);
  const shown = title.slice(0, 2);
  if (title.length > 2) shown[1] = [...shown[1].slice(0, -1), { t: '…', bold: true }];
  out.push(...shown);
  const ac = c.items.filter((i) => i.list === 'Acceptance Criteria' && !i.retracted);
  if (ac.length) {
    const done = ac.filter((i) => i.done).length;
    out.push(plain(` Acceptance ${bar(done, ac.length, 24)} ${done}/${ac.length}`, { fg: done === ac.length ? 'green' : 'yellow' }));
  }
  return out;
}

// ── Overview: checklists, links, summary ─────────────────────────────────────
export function overviewLines(c, w) {
  const out = [];
  const lists = [...new Set(c.items.map((i) => i.list))];
  if (!lists.length) out.push(...section('Checklists'), plain('   none', { dim: true }));
  for (const name of lists) {
    const items = c.items.filter((i) => i.list === name);
    const live = items.filter((i) => !i.retracted);
    const done = live.filter((i) => i.done).length;
    out.push(...section(name, `${bar(done, live.length, 12)} ${done}/${live.length}`));
    for (const i of items) {
      const [mark, fg] = i.retracted ? ['×', 'brightBlack'] : i.done ? ['■', 'green'] : ['□', 'yellow'];
      const lead = [{ t: '   ' }, { t: `${mark} `, fg }, { t: `${String(i.position).padStart(2)}. `, fg: 'brightBlack' }];
      const base = i.retracted ? { dim: true, strike: true } : i.done ? {} : { bold: true };
      out.push(...mdInline(i.text.replace(/^-\s+/, ''), w, lead, base));
      if (i.comment) out.push(...mdInline(i.comment, w, [{ t: '        ↳ ', fg: 'brightBlack' }], { dim: true, italic: true }));
    }
  }
  out.push(...section('Links'));
  if (!c.links.length) out.push(plain('   none', { dim: true }));
  for (const l of c.links) {
    const arrow = l.rel === 'sibling' ? '↔' : l.dir === 'out' ? '→' : '←';
    const fg = l.stage ? ROLE_COLOR[l.role] : 'cyan';
    out.push(...mdInline(`${l.rel.padEnd(11)} ${l.target}`, w, [{ t: '   ' }, { t: `${arrow} `, fg }], { fg }));
    out.push(plain(`     ${l.stage ? `${GLYPH[l.role] ?? '·'} ${l.stage}` : 'record'}${l.title ? ` · ${l.title}` : ''}`, { dim: true }));
  }
  if (c.body) {
    out.push(...section('Summary'));
    out.push(...mdInline(c.body, w, [{ t: '   ' }]));
  }
  return out;
}

// ── History: `card <ref> --history`, the board's own reading of the card's events
// (placement of checklist events included), styled and wrapped ────────────────
const STAMP = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})( {2})(.*)$/;
const HANG = ' '.repeat(18);
export function historyLines(c, w) {
  const out = [];
  for (const raw of c.history.replace(/\n+$/, '').split('\n')) {
    const stamp = raw.match(STAMP);
    const note = raw.match(/^ {18}↳ (.*)$/);
    if (raw.startsWith('# ')) out.push(plain(` ${raw.slice(2)}`, { dim: true }));
    else if (!raw.trim()) out.push([]);
    else if (stamp) {
      // `<event>  · <who>`: the attribution stays whole, dim, after the event
      const [, event, who] = stamp[3].match(/^(.*?)(?: {2}· (.+))?$/);
      const lines = mdInline(event, w, [{ t: ' ' }, { t: stamp[1], fg: 'brightBlack' }, { t: '  ' }], {}, [{ t: ` ${HANG}` }]);
      if (who) {
        const by = { t: `· ${who}`, fg: 'brightBlack' };
        const last = lines[lines.length - 1];
        if (width(last) + 2 + width([by]) <= w) last.push({ t: '  ' }, by); else lines.push([{ t: ` ${HANG}` }, by]);
      }
      out.push(...lines);
    }
    else if (note && note[1] === '(same comment)') out.push(plain(` ${HANG}↳ (same comment)`, { dim: true }));
    else if (note) out.push(...mdInline(note[1], w, [{ t: ` ${HANG}↳ `, fg: 'brightBlack' }], { dim: true, italic: true }));
    else out.push(...mdInline(raw, w, [{ t: ' ' }], {}, [{ t: ` ${HANG}` }]));
  }
  return out;
}

// The references a list of lines links to, in order, once each: { label, ref, tab }.
// A link's words are separate spans; adjacent spans with one ref are one label.
export function linksIn(lines, tab) {
  const seen = new Map();
  for (const line of lines) {
    let run = null;
    for (const s of line) {
      if (!s.ref) { if (run && /^\s+$/.test(s.t)) continue; run = null; continue; }
      if (run && run.ref === s.ref) { run.label += ` ${s.t}`; continue; }
      run = { label: s.t, ref: s.ref, tab };
      if (!seen.has(s.ref)) seen.set(s.ref, run); else run = null;
    }
  }
  return [...seen.values()];
}
