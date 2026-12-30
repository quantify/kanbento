import { stages, isFlowType, portfolioTypes } from './manifest.js';
import { scopeDecl } from './scope.js';
import { expandedRelations } from './refs.js';
import { GLYPH, ROLE_MEANING } from './protocol.js';
import { entryLabel } from './hooks.js';

// Render the board's operating guide (AGENTS.md) — a compile target.
//
// BOARD.md (projection.js) is the read model: current STATE. This is the other
// generated artifact: how to OPERATE that state — the legend for reading BOARD.md,
// this board's pipeline and its gates, the CLI verbs, and the flow discipline.
// Generated from the manifest, so the pipeline and gate prose track the real
// board; do not hand-edit. Operating instructions only — no positioning.

export function renderAgents(manifest, { cli = 'kanbento', verbs = [], hasVendor = false } = {}) {
  const board = manifest.board ?? {};
  const st = stages(manifest);
  const rolesUsed = [...new Set(st.map((s) => s.role).filter((r) => GLYPH[r]))];
  const commit = st.find((s) => s.role === 'commit');
  const done = st.find((s) => s.role === 'done');
  // Pickup: only a board with work in flight (an active or loop stage) has a holder —
  // the legend's chip entry and the pickup step appear together, or not at all.
  const inFlight = st.some((s) => s.role === 'active' || s.role === 'loop');

  const out = [];
  out.push(`# ${board.name ?? board.id ?? 'Board'} — operating guide`);
  out.push('');
  out.push('> Generated from the board manifest — do not edit by hand.');
  out.push('');

  out.push('## What to read');
  out.push('');
  out.push('- **State** → `.kanbento/views/BOARD.md`: a read-only map of every card and where it sits. Orient from it; re-read after you act (a copy from session start goes stale).');
  out.push('- **How to operate** → this file.');
  out.push('');
  out.push('State is read from files; changes go through the CLI — each verb appends to an immutable log and `BOARD.md` re-renders.');
  out.push('');

  out.push('## Legend');
  out.push('');
  for (const r of rolesUsed) out.push(`- \`${GLYPH[r]} ${r}\` — ${ROLE_MEANING[r]}`);
  const chip = inFlight ? ' · `§3·2d` sessions that have worked an in-flight card, and the age of its latest session-stamped event (the claim)' : '';
  out.push('- `[3]` count · `[1/2]` count / WIP · `↳abc12345` parent (lineage) · `↺2` loop-edge rounds (boards that declare a loop flow) · `☑3/5` Acceptance Criteria done / total · `⟳N` open Rework' + chip + ' · `🔗` bound doc · `⛔` blocked · `@scope` product scope (no chip = unscoped) · `→rel=target` ref · bare = about');
  out.push('');

  out.push('## This board');
  out.push('');
  out.push(
    commit
      ? `Commitment point: \`${commit.id}\`.${done ? ` Delivery: \`${done.id}\`.` : ''}`
      : 'A bare pool — no commitment point yet; captured work waits as Options.',
  );
  const types = manifest.types ?? [];
  if (types.length) {
    // Grouped by the verb that applies, not one flat list — a record type sitting
    // next to `capture --type` reads as an invitation to a rejected call; splitting
    // by flow/record makes the routing unmistakable.
    const chip = (t) => `\`${t.id}\`${t.embodiment && t.embodiment !== 'none' ? ` (${t.embodiment})` : ''}`;
    const flow = types.filter((t) => isFlowType(t));
    const record = types.filter((t) => !isFlowType(t));
    const groups = [];
    if (flow.length) groups.push(`flow (on the board, via \`capture --type\`): ${flow.map(chip).join(' · ')}`);
    if (record.length) groups.push(`record (knowledge layer, flow:false, via \`note --type\`): ${record.map(chip).join(' · ')}`);
    out.push('');
    out.push(`Types — ${groups.join('; ')}. An embodied type (file/folder) materializes its artifact.`);
  }
  const relations = expandedRelations(manifest);
  if (relations.length) {
    out.push('');
    out.push(
      `Relations: ${relations
        .map((r) => {
          const facets = [
            r.inverse && `inverse ${r.inverse}`,
            r.symmetric && 'symmetric',
            r.range && `range ${(Array.isArray(r.range) ? r.range : [r.range]).join('/')}`,
            r.cardinality && String(r.cardinality),
          ].filter(Boolean);
          return `\`${r.id}\`${facets.length ? ` (${facets.join(', ')})` : ''}`;
        })
        .join(' · ')} — typed edges; connect with \`link <from> <rel> <to>\`.`,
    );
  }
  const scope = scopeDecl(manifest);
  if (scope) {
    out.push('');
    if (scope.map) {
      const vocab = Object.keys(scope.map).sort().map((id) => `\`${id}\``).join(' · ');
      out.push(
        `Scopes (product axis): enumerated map ${vocab} — keys are the vocabulary, values are path grounding (exhaustive; unmapped dirs do not auto-register). Capture infers the scope from your cwd inside a mapped root; \`--scope <s>\` overrides; a card carries at most one, a record zero-or-more via frontmatter \`scope:\` (none = universal). Scope is a card field; a lane is a projection — a board wanting scope swimlanes declares a lane with \`from: scope\`. Card docs MATERIALIZE on demand under \`data/<scope>/cards/\` (\`data/cards/\` = the unscoped queue — work it down with \`kanbento scope <ref> [<s>]\` (omit the value to heal placement)); directories appear on first use, and docs bound before the scope declaration keep their original paths. Filter with \`pool --scope\` / \`search --scope\`.`,
      );
    } else {
      const vocab = [...scope.patterns.map((p) => `\`${p}\``), ...scope.declared.map((d) => `\`${d}\``)].join(' · ');
      out.push(
        `Scopes (product axis): derived from ${vocab} — every matching directory IS a scope, resolved at read time (\`mkdir\` registers one). Capture infers the scope from your cwd inside a scope root; \`--scope <s>\` overrides; a card carries at most one, a record zero-or-more via frontmatter \`scope:\` (none = universal). Scope is a card field; a lane is a projection — a board wanting scope swimlanes declares a lane with \`from: scope\`. Card docs MATERIALIZE on demand under \`data/<scope>/cards/\` (\`data/cards/\` = the unscoped queue — work it down with \`kanbento scope <ref> [<s>]\` (omit the value to heal placement)); directories appear on first use, and docs bound before the scope declaration keep their original paths. Filter with \`pool --scope\` / \`search --scope\`.`,
      );
    }
  }
  if (hasVendor) {
    out.push('');
    out.push('Vendored docs live under `.kanbento/vendor/<host>/`.');
  }
  const positions = portfolioTypes(manifest);
  if (positions.length) {
    out.push('');
    out.push(`Positions: ${positions.join(', ')} roots project into \`views/PORTFOLIO.md\` — the portfolio read-model; orient by lifecycle status (the confidence axis), not the whole knowledge base.`);
  }
  out.push('');
  for (const s of st) {
    let line = `- \`${GLYPH[s.role] ?? '·'} ${s.id}\` · ${s.role}`;
    if (s.wip != null) line += ` · WIP ${s.wip}`;
    const crit = (c) => (Array.isArray(c) && c.length ? c.map((x) => (Array.isArray(x) ? `${String(x[0]).toUpperCase()} ${x[1]}` : x)).join('; ') : null);
    if (crit(s.entry)) line += ` — ${entryLabel(s) === 'DoD' ? 'Done' : 'Ready'}: ${crit(s.entry)}`; // done's entry gate is the DoD
    if (crit(s.exit)) line += ` — Done: ${crit(s.exit)}`;
    if (s.agreement) line += ` — agreement \`${s.agreement}\``;
    out.push(line);
  }
  for (const f of manifest.flows ?? []) {
    const extra = [];
    if (f.maxIterations) extra.push(`max ${f.maxIterations}`);
    if (f.appliesTo?.classOfService) extra.push(`${f.appliesTo.classOfService} only`);
    out.push(`- ${f.from} → ${f.to} _(${f.kind ?? 'forward'}${extra.length ? ', ' + extra.join(', ') : ''})_`);
  }
  out.push('');

  out.push('## Verbs');
  out.push('');
  out.push('Run inside the repo (the board is found by walking up):');
  out.push('');
  for (const v of verbs) {
    if (v.name === 'commit' && !commit) continue; // this board has no commitment point
    const opts = v.options.length ? ' ' + v.options.map((f) => `[${f}]`).join(' ') : '';
    out.push(`    ${cli} ${v.name}${v.args ? ' ' + v.args : ''}${opts}`);
    if (v.summary) out.push(`        ${v.summary}`);
  }
  out.push('');
  out.push('`<ref>` is a card handle `slug@id` (as the board prints it), or any unambiguous part — a bare id, a slug, a CURIE (`type:slug`), or a prefix. In a `slug@id` handle the part after `@` is the key; the slug is advisory.');
  out.push('');

  out.push('## How to operate');
  out.push('');
  const brief = inFlight && verbs.some((v) => v.name === 'brief');
  out.push(`1. **Orient** — read \`BOARD.md\` for live state, then decide what to act on yourself: weigh the goal, dependencies, and WIP. The board shows state; the call is yours.${brief ? ' Whenever you take a card up, run `brief <ref>` first: who holds it, since when, what it has been through, and what is recorded on it — every checklist with its open items, its links both ways, where its doc is.' : ''}`);
  out.push('2. **Finish first** — generally clear, unblock, or review work already in flight before pulling new from the pool (a Kanban default — apply it with judgment).');
  out.push('3. **Respect the gates** — pull only into free WIP; a stage\'s Ready (DoR) and Done (DoD) criteria are judged independently on entry/exit.');
  out.push('4. **Re-read after acting** — a verb changes `BOARD.md`; refresh before the next move.');
  out.push(`5. **Say why** — a verb marked \`[-m, --comment <text>]\` stores the comment on the event it writes, like a commit message. Write the reason or the evidence (the test that proves a criterion, the finding behind an un-tick), never a restatement of the event ("moving to done"). Un-check and retract require one; \`card <ref> --history\` reads them back.${sayWhyRefused(verbs)}`);
  let step = 5;
  if (verbs.some((v) => v.name === 'fact')) {
    step += 1;
    out.push('6. **Record facts, not numbers in prose** — when you observe a count, a status or a reading that a later session will want again, record it: `fact <subject> key=value -m "<how it was read>"`. Prose keeps the why; the fact keeps the value, its age and its history. A correction is a later row.');
    out.push('   Reuse a key: `fact` with no subject lists what is due, then the keys in use. A key\'s first row declares it — `--new --ttl <d>`, dotted lowercase (`pool.depth`) — and later rows inherit its TTL. The TTL is how long the reading can be trusted before it should be read again (`1d` for a nightly status, `7d` for a weekly count); `never` only for what cannot change.');
    out.push('   Cite it: when you write a number that is also a fact, put the citation `fact` prints beside it, in backticks — "209 options (`board:web#pool.depth`)". To follow one, paste it: `fact board:web#pool.depth` gives the value now, its history and where else it is cited.');
  }
  if (verbs.some((v) => v.name === 'sql')) {
    const n = (step += 1);
    out.push(`${n}. **Search to find, sql to count and compare** — \`search <terms>\` finds the card, record or doc that says something; \`sql "<query>"\` answers how many, which exactly and how it moved, in one read-only query over stages, cards, events, checklist items, links, records, facts and citations. \`sql\` alone lists the tables, their columns and example queries.`);
  }
  if (inFlight) {
    step += 1;
    out.push(`${step}. **Read the pickup** — a card in flight is held by the session behind its latest session-stamped event. A write to a card another session holds prints one line, \`↪ another session (claude) held this, 5d ago — kanbento brief <ref>\`; your write makes you the holder, so it prints once, and a call outside any harness gets none.${brief ? ' `brief <ref>` gives the claim, work and scope, then the lists, links and doc, and writes nothing.' : ''} Nothing is refused. The move is yours:`);
    out.push('   - claim minutes old: leave it, someone is on it');
    out.push('   - stale claim, scope as committed: continue');
    out.push('   - scope grown, repeated handoffs: split it, or promote it to an initiative');
    out.push('   - scope narrow, repeated handoffs: the problem is hard; block with the question, do not split');
    out.push('   - waiting on someone: block');
  }

  out.push('');
  out.push('## Changing the board');
  out.push('');
  out.push('Changing the structure (stages, WIP, gates) is a *meta* action, not a plain file edit — in-flight cards must be reconciled. Add structure when the flow earns it. See `.kanbento/EVOLVING.md`.');

  return out.join('\n').replace(/\n+$/, '\n');
}

// The verbs that change something yet refuse the flag, named from the command
// definitions; each refusal names where the why goes instead.
function sayWhyRefused(verbs) {
  const names = verbs.filter((v) => v.refusesComment).map((v) => `\`${v.name}\``);
  if (!names.length) return '';
  return ` ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]} refuse it and say where the why goes instead.`;
}
