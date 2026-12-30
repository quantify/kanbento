// A card's history — what happened to it and why, in log order: moves, the archive,
// checklist changes, edges, each with who, when, and the comment it carried (the
// commit message of that action). A pure read over the event log; the log stays
// the only store. `kanbento card <ref> --history` prints it.
import { commentOf } from './kernel.js';
import { commentLine, addPosition, itemPosition } from './checklist.js';

export function cardHistory(cardId, events) {
  const lists = new Map(); // list -> items as the fold places them, so a tick names its criterion
  const ticked = new Set(); // keys currently done, so a tick of a ticked item reads as a re-check
  const rows = [];
  for (let e of events) {
    const mine = e.cardId === cardId
      || (e.type === 'CardsMerged' && (e.into === cardId || e.from === cardId))
      || (e.type === 'Elaborated' && e.ref === cardId);
    if (!mine) continue;
    if (e.type?.startsWith('ChecklistItem')) e = { ...e, index: placeIn(lists, e) };
    const key = `${e.list}\0${e.index}`;
    const recheck = e.type === 'ChecklistItemChecked' && ticked.has(key);
    if (e.type === 'ChecklistItemChecked') ticked.add(key);
    else if (e.type === 'ChecklistItemUnchecked') ticked.delete(key);
    const what = describe(e, lists, cardId, recheck);
    if (what == null) continue;
    rows.push({ at: e.at, what, by: e.principal?.name ?? e.principal?.email ?? e.by ?? null, ...(e.comment ? { comment: commentOf(e) } : {}) });
  }
  return rows;
}

// One line per event. A burst written by one verb (`--check 1,2,3`) carries one
// comment on each event; it is printed once, then `(same comment)` below the rest.
export function renderHistory(handle, rows) {
  if (!rows.length) return `${handle} — no history`;
  const out = [`# ${handle} — history (${rows.length} event${rows.length === 1 ? '' : 's'})`, ''];
  let prev = null;
  for (const r of rows) {
    const when = String(r.at ?? '').slice(0, 16).replace('T', ' ');
    out.push(`${when}  ${r.what}${r.by ? `  · ${r.by}` : ''}`);
    if (r.comment) {
      const same = prev && prev.text === r.comment.text && prev.by === r.comment.by;
      out.push(`                  ↳ ${same ? '(same comment)' : commentLine({ ...r.comment, by: null, at: null, on: null })}`);
    }
    prev = r.comment ?? null;
  }
  return out.join('\n');
}

// A checklist event's position by the fold's rule (checklist.js), placing an add: an
// add or a tick whose index the write saw taken shows where its item really is.
function placeIn(lists, e) {
  if (!lists.has(e.list)) lists.set(e.list, []);
  const arr = lists.get(e.list);
  if (e.type === 'ChecklistItemAdded') {
    const { index, placed } = addPosition(arr, e);
    if (placed) arr[index] = { text: e.text };
    return index;
  }
  const i = itemPosition(arr, e);
  return i >= 0 ? i : e.index;
}

function describe(e, lists, cardId, recheck = false) {
  const text = lists.get(e.list)?.[e.index]?.text;
  const item = () => `"${e.list}" #${e.index + 1}${text != null ? ` ${quote(text)}` : ''}`;
  switch (e.type) {
    case 'ItemCaptured': return `captured into ${e.landing ?? 'the inbox'}`;
    case 'CardTransitioned': return `moved ${e.from} → ${e.to}${e.via && e.via !== 'forward' ? ` (${e.via})` : ''}`;
    case 'CardArchived': return `archived at ${e.stage} as ${e.disposition}`;
    case 'ChecklistItemAdded': return `added ${item()}`;
    case 'ChecklistItemChecked': return `${recheck ? 're-checked' : 'checked'} ${item()}`;
    case 'ChecklistItemUnchecked': return `unchecked ${item()}`;
    case 'ChecklistItemRetracted': return `retracted ${item()}`;
    case 'CardLinked': return `linked --${e.rel}--> ${e.target}`;
    case 'CardUnlinked': return `unlinked --${e.rel}-x- ${e.target}`;
    case 'CardBound': return e.path ? `bound doc ${e.path}` : null;
    case 'CardSlugged': return `slug → ${e.slug}`;
    case 'CardRetitled': return `retitled ${quote(e.title)}`;
    case 'CardScoped': return `scoped ${e.from ? `@${e.from}` : 'unscoped'} → ${e.scope ? `@${e.scope}` : 'unscoped'}`;
    case 'CardsMerged': return e.into === cardId ? `absorbed ${e.from.slice(0, 8)} (merge)` : `merged into ${e.into.slice(0, 8)}`;
    case 'CardDeposited': return `deposited → ${e.curie}`;
    case 'Elaborated': return `elaborated (${e.mode})`;
    case 'RunStarted': return `run started — ${quote(e.exit)}`;
    case 'RunEnded': return `run ended: ${e.outcome}`;
    case 'WatchSet': return `watching ${e.on}`;
    case 'WatchCleared': return `watch cleared on ${e.on}`;
    case 'HookEvaluated': return `hook ${e.hook} on ${e.on}${e.approve === false ? ': VETO' : e.approve === true ? ': approve' : ''}${e.reason ? ` — ${e.reason}` : ''}`;
    default: return e.type;
  }
}

function quote(s) {
  const t = String(s ?? '');
  return `"${t.length > 72 ? t.slice(0, 71) + '…' : t}"`;
}
