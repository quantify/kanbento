// kanbento tui — the board in a terminal, for humans: a column per stage with the
// selected card's brief, a card view (Overview / Doc / History) and a link picker.
// Read-only; every read goes through the kanbento CLI (board.js). Started by
// `kanbento tui`, under Bun or Node ≥ 26.4 with --experimental-ffi (OpenTUI's
// renderer is native code reached through FFI).
import {
  createCliRenderer, BoxRenderable, TextRenderable, MarkdownRenderable, ScrollBoxRenderable,
  SyntaxStyle, RGBA, StyledText, TextAttributes,
} from '@opentui/core';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kb, BOARD_DIR, indexNames, resolveToken, fetchLinks, urlFor, openUrl } from './board.js';
import { TABS, ROLE_COLOR, GLYPH, selectedIndex, pick, loadColumns, loadCard, cardText, headerLines, overviewLines, historyLines, linksIn } from './card.js';
import { setResolver, linkifyMarkdown, REF } from './md.js';
import { fit, truncate } from './spans.js';

if (!process.stdout.isTTY || !process.stdin.isTTY) {
  console.error('kanbento tui needs a terminal (stdin and stdout a TTY)');
  process.exit(1);
}

let columns;
try {
  indexNames();
  columns = loadColumns();
} catch (e) {
  console.error(`kanbento tui: ${String(e.stderr || e.message).trim()}`);
  process.exit(1);
}
setResolver(resolveToken);

// ── colours ──────────────────────────────────────────────────────────────────
const HEX = {
  black: '#1E2127', white: '#DCDFE4', brightWhite: '#FFFFFF', brightBlack: '#7F848E',
  cyan: '#56B6C2', brightCyan: '#8BE9FD', yellow: '#E5C07B', brightYellow: '#F0C75E',
  green: '#98C379', brightGreen: '#B5E890', magenta: '#C678DD', blue: '#61AFEF', brightBlue: '#7AB7FF', red: '#E06C75',
};
const rgba = (c) => (c ? RGBA.fromHex(HEX[c] ?? c) : undefined);
const FRAME = '#4B5263';
const SELECTED_BG = '#2C313A';
const MODAL_BG = '#21252B';

const chunks = (line) => new StyledText(line.map((s) => ({
  __isChunk: true,
  text: s.t,
  fg: rgba(s.fg),
  bg: rgba(s.bg),
  attributes: (s.bold ? TextAttributes.BOLD : 0) | (s.dim ? TextAttributes.DIM : 0) | (s.italic ? TextAttributes.ITALIC : 0)
    | (s.underline ? TextAttributes.UNDERLINE : 0) | (s.strike ? TextAttributes.STRIKETHROUGH : 0),
  link: s.link ? { url: s.link } : undefined,
})));

// ── state ────────────────────────────────────────────────────────────────────
const S = {
  cols: columns, stage: (columns.find((c) => c.role === 'commit') ?? columns[0])?.stage, sel: {},
  brief: '', briefFor: '',
  open: false, tab: 0, scroll: 0, card: null,
  links: null, li: 0, flash: '', linkEpoch: 0,
};

const renderer = await createCliRenderer({ exitOnCtrlC: true, targetFps: 30 });
const style = (fg, extra = {}) => ({ fg: RGBA.fromHex(HEX[fg]), ...extra });
const syntaxStyle = SyntaxStyle.fromStyles({
  'markup.heading': style('cyan', { bold: true }),
  'markup.heading.1': style('brightWhite', { bold: true, underline: true }),
  'markup.heading.2': style('cyan', { bold: true }),
  'markup.heading.3': style('brightCyan', { bold: true }),
  'markup.strong': { bold: true },
  'markup.italic': { italic: true },
  'markup.strikethrough': { dim: true },
  'markup.raw': style('brightYellow'),
  'markup.raw.block': style('brightGreen'),
  'markup.link.label': style('brightBlue', { underline: true }),
  'markup.link.url': style('brightBlack'),
  'markup.list': style('brightBlack'),
  'markup.quote': style('brightBlack', { italic: true }),
  default: style('white'),
}, renderer.nativeScene);

// The selection is a stage id and, per stage, a card (selectedIndex): a refresh
// keeps both, and the declared stages never come and go.
const ci = () => Math.max(0, S.cols.findIndex((c) => c.stage === S.stage));
const column = () => S.cols[ci()];
const index = () => selectedIndex(column()?.cards ?? [], S.sel[column()?.stage]);
const selected = () => column()?.cards[index()];

// One text row, cut to `w` cells with an ellipsis.
const row = (line, w, opts = {}) => new TextRenderable(renderer, {
  content: chunks(typeof line === 'string' ? [{ t: line }] : (w ? fit(line, w) : line)), wrapMode: 'none', height: 1, ...opts,
});

// The Doc tab's scroll box is kept while its card and its links are unchanged, so
// its scroll position survives re-renders.
let doc = null;
function docFor(card) {
  const key = `${card.handle}#${S.linkEpoch}`;
  if (doc?.key === key) return doc;
  const top = doc?.box.scrollTop ?? 0;
  const same = doc?.handle === card.handle;
  doc?.box.destroyRecursively();
  const { md, refs } = card.doc ? linkifyMarkdown(card.doc) : { md: '_No bound doc — `kanbento elaborate <ref>` writes one._', refs: [] };
  const box = new ScrollBoxRenderable(renderer, { flexGrow: 1, scrollY: true, paddingLeft: 1, paddingRight: 1 });
  box.add(new MarkdownRenderable(renderer, { content: md, syntaxStyle, conceal: true, flexGrow: 1 }));
  if (same) box.scrollTop = top;
  doc = { key, handle: card.handle, box, refs: refs.map((r) => ({ ...r, tab: 'Doc' })) };
  return doc;
}

// ── views: the tree is rebuilt on each change (rows are cheap; the doc box is kept) ──
function render() {
  if (doc?.box.parent) doc.box.parent.remove(doc.box);
  for (const c of [...renderer.root.getChildren()]) c.destroyRecursively();
  const W = renderer.width;
  const H = renderer.height;
  renderer.root.add(S.open && S.card ? cardView(W, H) : boardView(W, H));
  if (S.links && S.card) renderer.root.add(linkModal(W, H));
  renderer.requestRender();
}

const footer = (text) => row([{ t: ` ${text}`, fg: 'brightBlack' }, { t: S.flash ? `  · ${S.flash}` : '', fg: 'yellow' }], renderer.width);

// A box title shows only when it fits in width - 4 (OpenTUI drops a longer one
// silently): the stage name gives way first, then the title keeps glyph and count.
function columnTitle(c, w) {
  const count = `[${c.cards.length}${c.wip ? `/${c.wip}` : ''}]`;
  const room = w - 4 - (count.length + 5);
  return room >= 3 ? ` ${GLYPH[c.role] ?? '·'} ${truncate(c.stage, room)} ${count} ` : ` ${GLYPH[c.role] ?? '·'} ${count} `;
}

function boardView(W, H) {
  const root = new BoxRenderable(renderer, { width: W, height: H, flexDirection: 'column' });
  const detailH = Math.max(6, Math.floor(H * 0.35));
  const boardH = H - detailH - 1;
  const strip = new BoxRenderable(renderer, { height: boardH, flexDirection: 'row' });
  const n = Math.max(1, S.cols.length);
  const colW = Math.floor(W / n);
  const visible = Math.max(1, Math.floor((boardH - 2) / 2));
  S.cols.forEach((c, i) => {
    const active = i === ci();
    const w = i === n - 1 ? W - colW * (n - 1) : colW; // the last column takes the remainder
    const box = new BoxRenderable(renderer, {
      width: w, height: boardH, flexDirection: 'column', border: true, borderStyle: 'rounded',
      borderColor: active ? HEX.cyan : FRAME, title: columnTitle(c, w),
      titleColor: active ? HEX.cyan : HEX[ROLE_COLOR[c.role]] ?? HEX.white, paddingLeft: 1, paddingRight: 1,
    });
    const cur = selectedIndex(c.cards, S.sel[c.stage]);
    if (active && c.cards.length) S.sel[c.stage] = pick(c.cards, cur); // the card shown selected is the one a refresh keeps
    const start = Math.max(0, Math.min(cur - Math.floor(visible / 2), c.cards.length - visible));
    for (const [j, k] of c.cards.slice(start, start + visible).entries()) {
      const on = active && start + j === cur;
      const ac = k.ac_total ? `  ☑ ${k.ac_done}/${k.ac_total}` : '';
      box.add(row([{ t: on ? '› ' : '  ', fg: 'cyan', bold: true }, { t: k.title, bold: on, fg: on ? 'brightWhite' : 'white' }], w - 4, on ? { bg: SELECTED_BG } : {}));
      box.add(row([{ t: `  ${k.type ?? '—'} · ${age(k.updated_at)}`, fg: 'brightBlack' }, { t: ac, fg: k.ac_done === k.ac_total ? 'green' : 'yellow' }], w - 4));
    }
    strip.add(box);
  });
  root.add(strip);
  const k = selected();
  if (k && S.briefFor !== k.handle) {
    try { S.brief = kb(['brief', k.handle]).replace(/\x1b\[[0-9;]*m/g, ''); } catch (e) { S.brief = String(e.stderr || e.message); }
    S.briefFor = k.handle;
  }
  const pane = new BoxRenderable(renderer, { height: detailH, flexDirection: 'column', border: true, borderStyle: 'rounded', borderColor: FRAME, title: ' brief ', paddingLeft: 1 });
  if (k) S.brief.split('\n').slice(0, detailH - 2).forEach((l, i) => pane.add(row(i === 0 ? [{ t: l, bold: true }] : l, W - 3)));
  root.add(pane);
  root.add(footer('←→ stage  ↑↓ card  Enter open  r refresh  q quit'));
  return root;
}
// a card's age on the board, in whole days
const age = (iso) => { const d = Math.floor((Date.now() - Date.parse(iso)) / 86400000); return d < 1 ? 'today' : `${d}d`; };

function cardView(W, H) {
  const card = S.card;
  const inner = W - 4;
  const root = new BoxRenderable(renderer, { width: W, height: H, flexDirection: 'column' });
  const frame = new BoxRenderable(renderer, {
    height: H - 1, flexDirection: 'column', border: true, borderStyle: 'rounded', borderColor: HEX[ROLE_COLOR[card.role]] ?? HEX.cyan,
    title: ` ${card.handle} `, titleColor: HEX.brightBlack, paddingLeft: 1, paddingRight: 1,
  });
  const head = headerLines(card, inner);
  for (const l of head) frame.add(row(l, inner));
  frame.add(row(TABS.flatMap((t, i) => [
    ...(i ? [{ t: ' ' }] : []),
    i === S.tab ? { t: ` ${i + 1} ${t} `, fg: 'black', bg: 'cyan', bold: true } : { t: ` ${i + 1} ${t} `, fg: 'brightBlack' },
  ]), inner));
  frame.add(row([{ t: '─'.repeat(inner), fg: FRAME }], inner));
  let where = '';
  if (TABS[S.tab] === 'Doc') {
    frame.add(docFor(card).box);
  } else {
    const lines = S.tab === 0 ? overviewLines(card, inner - 2) : historyLines(card, inner - 2);
    const page = Math.max(3, H - 1 - 2 - head.length - 2);
    S.scroll = Math.max(0, Math.min(S.scroll, lines.length - page));
    const body = new BoxRenderable(renderer, { flexGrow: 1, flexDirection: 'column' });
    for (const l of lines.slice(S.scroll, S.scroll + page)) body.add(row(l, inner));
    frame.add(body);
    where = lines.length <= page ? ' all' : ` ${Math.round((Math.min(lines.length, S.scroll + page) / lines.length) * 100)}%`;
  }
  root.add(frame);
  root.add(footer(S.links
    ? 'links · ↑↓ move  Enter open  1-9 open  Esc close'
    : `${TABS[S.tab]}${where} · ←→/Tab/1-3 tabs  ↑↓ PgUp/PgDn scroll  o links  r reload  Esc back`));
  return root;
}

const shown = (ref) => {
  const url = /^[a-z][a-z0-9+.-]*:/i.test(ref) ? ref : urlFor(ref);
  if (!url) return 'nothing to open';
  return url.startsWith('file://') ? relative(BOARD_DIR, fileURLToPath(url)) : url;
};

function linkModal(W, H) {
  const links = S.links;
  const w = Math.min(W - 6, 110);
  const rows = Math.max(1, Math.min(links.length, H - 8));
  const start = Math.max(0, Math.min(S.li - Math.floor(rows / 2), links.length - rows));
  const box = new BoxRenderable(renderer, {
    position: 'absolute', left: Math.floor((W - w) / 2), top: Math.max(1, Math.floor((H - rows - 2) / 3)), zIndex: 100,
    width: w, height: rows + 2, border: true, borderStyle: 'rounded', borderColor: HEX.cyan, backgroundColor: MODAL_BG,
    title: ` Links · ${links.length} `, titleColor: HEX.cyan, flexDirection: 'column', paddingLeft: 1, paddingRight: 1,
  });
  for (const [k, l] of links.slice(start, start + rows).entries()) {
    const i = start + k;
    const on = i === S.li;
    box.add(row([
      { t: on ? '›' : ' ', fg: 'cyan', bold: true },
      { t: i < 9 ? ` ${i + 1} ` : '   ', fg: on ? 'black' : 'yellow', bg: on ? 'yellow' : undefined, bold: true },
      { t: ' ' },
      { t: truncate(l.label, 36).padEnd(36), fg: on ? 'brightWhite' : 'brightBlue', bold: on, underline: !on },
      { t: `  ${shown(l.ref)}  · ${l.tab}`, fg: 'brightBlack' },
    ], w - 4, { bg: on ? SELECTED_BG : MODAL_BG }));
  }
  return box;
}

// ── actions ──────────────────────────────────────────────────────────────────
// After a card opens, ask the board for the links of the cards it names, then
// redraw so those references carry their links.
function openCard(handle) {
  try { S.card = loadCard(handle); } catch (e) { S.flash = String(e.stderr || e.message).trim(); return; }
  S.open = true; S.tab = 0; S.scroll = 0; S.flash = '';
  const refs = [...cardText(S.card).matchAll(REF)].map((m) => resolveToken(m[0])?.ref).filter(Boolean);
  fetchLinks(refs).then((fresh) => { if (fresh) { S.linkEpoch++; render(); } });
}

function openRef(l) {
  S.links = null;
  const url = urlFor(l.ref);
  if (!url) { S.flash = `nothing to open for ${l.label} (no doc bound, or linkScheme has no link for it)`; return; }
  S.flash = `opening ${shown(l.ref)}`;
  openUrl(url, (err) => { if (err) { S.flash = `could not open ${url}: ${String(err.message).split('\n')[0]}`; render(); } });
}

function pickLinks() {
  const width = renderer.width - 6;
  const all = [...linksIn(overviewLines(S.card, width), 'Overview'), ...docFor(S.card).refs, ...linksIn(historyLines(S.card, width), 'History')];
  const seen = new Set();
  S.links = all.filter((l) => !seen.has(l.ref) && seen.add(l.ref));
  S.li = 0;
  if (!S.links.length) { S.links = null; S.flash = 'no links on this card'; }
}

function quit() {
  renderer.destroy();
  process.exit(0);
}

renderer.keyInput.on('keypress', (key) => {
  const n = key.name;
  const enter = n === 'return' || n === 'enter' || n === 'linefeed';
  if (S.links) {
    if (n === 'escape' || n === 'o' || n === 'q') S.links = null;
    else if (n === 'up' || n === 'k') S.li = Math.max(0, S.li - 1);
    else if (n === 'down' || n === 'j') S.li = Math.min(S.links.length - 1, S.li + 1);
    else if (enter) openRef(S.links[S.li]);
    else if (/^[1-9]$/.test(n) && S.links[Number(n) - 1]) openRef(S.links[Number(n) - 1]);
    return render();
  }
  if (S.open && S.card) {
    const onDoc = TABS[S.tab] === 'Doc';
    const by = (d) => (onDoc ? doc?.box.scrollBy(d) : (S.scroll = Math.max(0, S.scroll + d)));
    const tab = (t) => { S.tab = t; S.scroll = 0; };
    if (n === 'escape' || enter || n === 'q') { S.open = false; S.flash = ''; }
    else if (n === 'tab' || n === 'right' || n === 'l') tab((S.tab + 1) % TABS.length);
    else if (n === 'left' || n === 'h') tab((S.tab + TABS.length - 1) % TABS.length);
    else if (/^[1-3]$/.test(n)) tab(Number(n) - 1);
    else if (n === 'up' || n === 'k') by(-1);
    else if (n === 'down' || n === 'j' || n === 'space') by(1);
    else if (n === 'pageup') by(-(renderer.height - 10));
    else if (n === 'pagedown') by(renderer.height - 10);
    else if (n === 'o') pickLinks();
    else if (n === 'r') { indexNames(); doc?.box.destroyRecursively(); doc = null; openCard(S.card.handle); }
    return render();
  }
  const c = column();
  const move = (d) => { if (c) S.sel[c.stage] = pick(c.cards, Math.max(0, Math.min(c.cards.length - 1, index() + d))); };
  if (n === 'q') return quit();
  if (enter) { const k = selected(); if (k) openCard(k.handle); }
  else if (n === 'left' || n === 'h') S.stage = S.cols[Math.max(0, ci() - 1)]?.stage;
  else if (n === 'right' || n === 'l') S.stage = S.cols[Math.min(S.cols.length - 1, ci() + 1)]?.stage;
  else if (n === 'up' || n === 'k') move(-1);
  else if (n === 'down' || n === 'j') move(1);
  else if (n === 'pageup') move(-10);
  else if (n === 'pagedown') move(10);
  else if (n === 'r') refresh();
  render();
});

function refresh() {
  try { S.cols = loadColumns(); indexNames(); } catch (e) { S.flash = String(e.stderr || e.message).trim(); }
  S.briefFor = '';
}
renderer.on('resize', render);
// live: the board view re-reads every 3 seconds (an open card reloads on `r`)
setInterval(() => { if (!S.open) { refresh(); render(); } }, 3000);

// `kanbento tui <card>` opens straight into a card: any ref `kanbento card` takes
const want = process.argv[2];
if (want) {
  let id = null;
  try { id = JSON.parse(kb(['card', want])).id; } catch { /* no such card, or ambiguous */ }
  for (const c of S.cols) {
    const j = id ? c.cards.findIndex((k) => k.id === id) : -1;
    if (j >= 0) { S.stage = c.stage; S.sel[c.stage] = pick(c.cards, j); openCard(c.cards[j].handle); break; }
  }
  if (!S.open) S.flash = `no open card matches "${want}"`;
}
render();
