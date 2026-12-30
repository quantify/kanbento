import { stages, stageById, commitStageId } from './manifest.js';
import { AC_LIST, REWORK_LIST, addPosition } from './checklist.js';

// The pickup reading — who holds an in-flight card, and what a session taking it up
// should know. A READING of the log, never stored: no event type, no field. Each event
// carries the session that wrote it (session-on-events); the holder of a card in an
// active or loop stage is the session behind its latest session-stamped event, and the
// claim's age is the time since. A card at the commitment point or in the pool has no
// holder. Events with no session neither hold a card nor count as a session.
//
// Pure: events, manifest and `now` in. The note at a write reads the log only; for the
// brief, the CLI gathers what lives outside it (worktree paths, the commit→done figure).

const HELD_ROLES = new Set(['active', 'loop']);

// Every kind of event on a card: its own (cardId), an elaboration of it (stored under
// `ref`, kind card), and a merge that folded another card into it.
export function isCardEvent(e, cardId) {
  return e.cardId === cardId
    || (e.type === 'Elaborated' && e.kind === 'card' && e.ref === cardId)
    || (e.type === 'CardsMerged' && e.into === cardId);
}

// The log grouped by card, in one pass: card id -> that card's events (isCardEvent's
// three kinds), in log order. Kept per log array (and its length, so an array appended
// to is grouped again), so every per-card reading below walks only its card's slice —
// a loop over the board's cards costs one walk of the log, not one per card.
const grouped = new WeakMap();
function byCard(events) {
  const hit = grouped.get(events);
  if (hit && hit.length === events.length) return hit.map;
  const map = new Map();
  const put = (id, e) => {
    const list = map.get(id);
    if (list) list.push(e);
    else map.set(id, [e]);
  };
  for (const e of events) {
    if (e.cardId) put(e.cardId, e);
    const other = e.type === 'Elaborated' && e.kind === 'card' ? e.ref : e.type === 'CardsMerged' ? e.into : null;
    if (other && other !== e.cardId) put(other, e);
  }
  grouped.set(events, { length: events.length, map });
  return map;
}

export function cardEvents(events, cardId) {
  return byCard(events).get(cardId) ?? [];
}

// The card ids an event is about (one, or none for a board-level event).
function cardIdsOf(e) {
  if (e.type === 'Elaborated') return e.kind === 'card' && e.ref ? [e.ref] : [];
  if (e.type === 'CardsMerged') return e.into ? [e.into] : [];
  return e.cardId ? [e.cardId] : [];
}

// The stage a card sits in after its events (null when the log never placed it).
function stageIn(mine, cardId) {
  let stage = null;
  for (const e of mine) {
    if (e.type === 'ItemCaptured' && e.cardId === cardId) stage = e.landing ?? stage;
    else if (e.type === 'CardTransitioned' && e.cardId === cardId) stage = e.to;
  }
  return stage;
}

const held = (manifest, stage) => HELD_ROLES.has(stageById(manifest, stage)?.role);

// The claim on a card, from its own events: its holder (the latest session-stamped
// event), when that was, the holder's last comment, and how many sessions have worked
// the card. null when the card is not in an active or loop stage, or no event on it
// carries a session.
function claimIn(mine, cardId, manifest) {
  if (!held(manifest, stageIn(mine, cardId))) return null;
  const stamped = mine.filter((e) => e.session?.id);
  if (!stamped.length) return null;
  const last = stamped[stamped.length - 1];
  const holder = last.session;
  const said = stamped.filter((e) => e.session.id === holder.id && e.comment).at(-1);
  return {
    holder,
    at: last.at,
    comment: said ? String(said.comment) : null,
    sessions: new Set(stamped.map((e) => e.session.id)).size,
  };
}

export function claimOf(events, cardId, manifest) {
  return claimIn(cardEvents(events, cardId), cardId, manifest);
}

// The claim on every card the board holds — the board chip's source. One walk of the
// log groups it by card; each claim then reads only its card's slice.
export function claimsOn(events, manifest) {
  const out = new Map();
  for (const [id, mine] of byCard(events)) {
    const c = claimIn(mine, id, manifest);
    if (c) out.set(id, c);
  }
  return out;
}

// The cards a verb took up from another session: those `written` (this call's events)
// touched with the caller's session that, in the log `before` the call, sat in an
// active or loop stage held by a different session. The write makes the caller the
// holder, so the next verb from the same session finds nothing here. A caller outside
// any harness has no session to hold with, and takes nothing up.
export function pickedUp({ before, written, session, manifest }) {
  if (!session?.id) return [];
  const ids = new Set();
  for (const e of written) if (e.session?.id === session.id) for (const id of cardIdsOf(e)) ids.add(id);
  return [...ids].filter((id) => {
    const c = claimOf(before, id, manifest);
    return c && c.holder.id !== session.id;
  });
}

// Rework rounds: each write of the Rework list is one review sending the card back. A
// write appends its items back to back, so a round is a run of items added to the list
// with no other event on the card between them and under a second apart (the
// same-instant threshold metrics uses for one verb's burst). A board with a loop flow
// counts its loop-edge traversals instead, whichever is larger.
const BURST_MS = 1000;
function reworkRounds(mine) {
  let writes = 0;
  let lastAdd = null; // time of the previous event when it was a Rework add
  let loops = 0;
  for (const e of mine) {
    const at = Date.parse(e.at);
    const adds = e.type === 'ChecklistItemAdded' && e.list === REWORK_LIST;
    if (adds && (lastAdd == null || at - lastAdd >= BURST_MS)) writes += 1;
    lastAdd = adds ? at : null;
    if (e.type === 'CardTransitioned' && e.loop) loops += 1;
  }
  return Math.max(writes, loops);
}

// Acceptance criteria in force at a moment: added and not retracted, up to `atMs` —
// index -> text, each add placed by the fold's rule (checklist.js).
function criteriaAt(mine, atMs = Infinity) {
  const placed = [];
  const live = new Map();
  for (const e of mine) {
    if (Date.parse(e.at) > atMs) break;
    if (e.list !== AC_LIST) continue;
    if (e.type === 'ChecklistItemAdded') {
      const p = addPosition(placed, e);
      if (p.placed) { placed[p.index] = { text: e.text }; live.set(p.index, e.text); }
    } else if (e.type === 'ChecklistItemRetracted') live.delete(e.index);
  }
  return live;
}

// The criteria now against those at the latest commit: { then, now } counts and the
// criteria `added` since ([{ index, text }], in index order). null when the card never
// crossed the commitment point or carries no criteria now.
function criteriaSinceCommit(mine, manifest, cardId) {
  const committed = committedAt(mine, manifest, cardId);
  const live = criteriaAt(mine);
  if (committed == null || !live.size) return null;
  const then = criteriaAt(mine, committed);
  const added = [...live].filter(([i]) => !then.has(i)).sort((a, b) => a[0] - b[0]).map(([index, text]) => ({ index, text }));
  return { then: then.size, now: live.size, added };
}

// When the card last crossed the commitment point (the same seam metrics uses): a
// card sent back to the pool, rescoped and recommitted is measured from the recommit.
function committedAt(mine, manifest, cardId) {
  const order = stages(manifest).map((s) => s.id);
  const commitIdx = order.indexOf(commitStageId(manifest));
  if (commitIdx < 0) return null;
  let stage = null;
  let crossed = null;
  for (const e of mine) {
    if (e.cardId !== cardId) continue;
    if (e.type === 'ItemCaptured') stage = e.landing ?? stage;
    else if (e.type === 'CardTransitioned') {
      if (order.indexOf(e.to) >= commitIdx && !(order.indexOf(stage) >= commitIdx)) crossed = e;
      stage = e.to;
    }
  }
  return crossed ? Date.parse(crossed.at) : null;
}

// Short elapsed time: minutes under an hour, hours under two days, else days. null
// when it cannot be computed (an event whose `at` does not parse): the age is left out.
export function since(ms) {
  if (!Number.isFinite(ms)) return null;
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The board chip: sessions on the card and the claim's age, e.g. `§3·2d`.
export function claimChip(claim, now) {
  if (!claim) return '';
  const age = since(now - Date.parse(claim.at));
  return `§${claim.sessions}${age ? `·${age}` : ''}`;
}

const oneLine = (s, max = 100) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

// The claim, said: who holds it (`who`), how long ago, and the holder's last comment.
function claimPhrase(claim, now, who) {
  const age = since(now - Date.parse(claim.at));
  return `${who}${age ? `, ${age} ago` : ''}${claim.comment ? ` — "${oneLine(claim.comment)}"` : ''}`;
}

const harnessOf = (session) => (session?.harness ? ` (${session.harness})` : '');
const sessionsIn = (mine) => new Set(mine.filter((e) => e.session?.id).map((e) => e.session.id)).size;

// The work, said: `lead` (the sessions), the rework rounds, how cards here usually go.
function workLine(lead, mine, usual) {
  const work = lead ? [lead] : [];
  const rounds = reworkRounds(mine);
  if (rounds) work.push(`${rounds} rework round${rounds === 1 ? '' : 's'}`);
  if (usual?.text) work.push(`cards here: ${usual.text}`);
  return `  work    ${work.join(' · ')}`;
}

// The criteria part of the scope, as counts: "criteria 3, as at commit" or "2 → 3".
const criteriaCount = (c) => (c.then === c.now ? `criteria ${c.now}, as at commit` : `criteria ${c.then} → ${c.now} since commit`);

// The note at a write, one line: another session held the card (`before` is the log as
// the caller found it), its harness, the claim's age, and where the rest is. null
// without a claim. Everything else is the brief's, read on purpose.
export function pickupNote({ handle, cardId, before, manifest, now = Date.now() }) {
  const claim = claimOf(before, cardId, manifest);
  if (!claim) return null;
  const age = since(now - Date.parse(claim.at));
  return `↪ another session${harnessOf(claim.holder)} held this${age ? `, ${age} ago` : ''} — kanbento brief ${handle}`;
}

// The holds a card has seen that ended, in order: [{ session, until, at, comment, by }]
// — a session held the card (claimIn's reading, taken after each event) until another
// session's event took it (`by`, that session) or the card left an active or loop stage
// (`by` null). `at` is the holder's latest event in that hold and `comment` its last
// comment there, claimIn's rule applied to the hold's own events.
function endedHolds(mine, cardId, manifest) {
  const out = [];
  let stage = null;
  let last = null; // the latest session-stamped event so far
  let hold = null; // { session, at, comment } while a session holds the card
  for (const e of mine) {
    if (e.type === 'ItemCaptured' && e.cardId === cardId) stage = e.landing ?? stage;
    else if (e.type === 'CardTransitioned' && e.cardId === cardId) stage = e.to;
    if (e.session?.id) last = e;
    const next = last && held(manifest, stage) ? last.session : null;
    if (hold && hold.session.id !== next?.id) {
      out.push({ ...hold, until: e.at, by: next });
      hold = null;
    }
    // a hold begins at its session's latest event (claimIn's age), which may precede
    // the move into the held stage; each later event of that session extends it
    const own = hold ? e.session?.id === hold.session.id && e : next && last;
    if (next && !hold) hold = { session: next, at: null, comment: null };
    if (own) {
      hold.at = own.at;
      if (own.comment) hold.comment = String(own.comment);
    }
  }
  return out;
}

// A card outside an active or loop stage is held by nobody; said with where it is.
// null for a card in one (held or not) and for one the log never placed.
const PLACES = { options: 'it is in the pool, not committed', commit: 'it is committed, not started', done: 'it is delivered' };
function whereUnheld(mine, cardId, manifest) {
  const stage = stageIn(mine, cardId);
  if (stage == null) return null;
  const archived = mine.some((e) => e.type === 'CardArchived' && e.cardId === cardId);
  if (!archived && held(manifest, stage)) return null;
  const role = stageById(manifest, stage)?.role;
  return `nobody holds this: ${archived ? 'it is archived' : PLACES[role] ?? `it is in ${stage}`}`;
}

// The brief: a card's claim, work and scope on demand, for any caller — the holder
// itself, another session, or a caller outside any harness (`session` null). A read:
// it writes nothing and moves no claim. `line` opens it (the card's board line);
// `overlaps` ([{ handle, paths }]) and `usual` ({ text }) come from outside the log.
// Criteria added since commit are named; overlaps carry their paths. A card outside an
// active or loop stage gets a claim line saying nobody holds it and where it is. Work and
// scope are left out with nothing to say. What is recorded on the card (lists, links,
// doc) is brief.js's, appended by the CLI.
export function cardBrief({ line, cardId, events, manifest, now = Date.now(), session = null, overlaps = [], usual = null }) {
  const lines = [line];
  const mine = cardEvents(events, cardId);
  const claim = claimIn(mine, cardId, manifest);
  const me = session?.id ?? null;

  const claimParts = [];
  const mineHeld = me && claim?.holder.id === me;
  const place = claim ? null : whereUnheld(mine, cardId, manifest);
  if (place) claimParts.push(place);
  if (claim) {
    const who = mineHeld ? 'you hold this' : `${me ? 'another session' : 'a session'}${harnessOf(claim.holder)}`;
    claimParts.push(claimPhrase(claim, now, who));
  }
  const ended = me ? endedHolds(mine, cardId, manifest) : [];
  if (me && !mineHeld) {
    const mineEnded = ended.filter((h) => h.session.id === me).at(-1);
    if (mineEnded) {
      const age = since(now - Date.parse(mineEnded.until));
      claimParts.push(age ? `you held it until ${age} ago` : 'you held it before');
    }
  }
  if (claimParts.length) lines.push(`  claim   ${claimParts.join(' · ')}`);
  // The holder whose hold began by taking the card from another session is told about
  // that hold — what the note at its write pointed here for: the harness, how long the
  // card had gone without that session's write when the caller took it (the claim's age
  // at the takeover, as the note said it), and that session's last comment in the hold.
  const taken = mineHeld ? ended.at(-1) : null;
  if (taken?.by?.id === me) {
    const idle = since(Date.parse(taken.until) - Date.parse(taken.at));
    lines.push(`          took over from another session${harnessOf(taken.session)}${idle ? `, ${idle} after its last write` : ''}${taken.comment ? ` — "${oneLine(taken.comment)}"` : ''}`);
  }

  const sessions = sessionsIn(mine);
  if (sessions || reworkRounds(mine)) lines.push(workLine(sessions ? `${sessions} session${sessions === 1 ? '' : 's'}` : null, mine, usual));

  const scope = [];
  const crit = criteriaSinceCommit(mine, manifest, cardId);
  if (crit?.added.length) {
    scope.push(`criteria ${crit.then} → ${crit.now} since commit, added:`);
    for (const a of crit.added) scope.push(`  ${a.index + 1}. ${oneLine(a.text, 90)}`);
  } else if (crit) scope.push(criteriaCount(crit));
  for (const o of overlaps) scope.push(`overlaps ${o.handle}: ${o.paths.join(', ')}`);
  scope.forEach((s, i) => lines.push(`${i ? '          ' : '  scope   '}${s}`));
  return lines;
}
