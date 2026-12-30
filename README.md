# kanbento

**A kanban board that lives in your repo and is operated by agents.**

Work coordination for the agentic world: the board is a directory (`.kanbento/`),
state is an append-only event log, and the humans hold the gates while agents do
the work. No server, no signup, no UI to visit — an agent runs one command and
the board exists, versioned alongside the code it coordinates.

```
npm install -g kanbento
```

After updating the package, run `kanbento upgrade` in each board: it regenerates
the operating guide (so agents learn the new verbs) and migrates anything on
disk that changed (`--dry-run` previews).

## 60 seconds

```bash
cd your-repo
kanbento init                      # board + operating guide + root anchors
                                   #   (--template 2..5 picks the flow depth; default 4:
                                   #    options → committed → active → done)
kanbento capture --slug login-fix "ship the login fix"
kanbento commit login-fix          # cross the commitment point
kanbento transition login-fix in_progress
kanbento transition login-fix done
```

Every command appends events to `.kanbento/data/events.jsonl` and re-renders
`.kanbento/views/BOARD.md` — a markdown map of every card and where it sits.
Humans read the views; agents read them too, then act through the CLI.

## Why it's shaped this way

- **The repo is the substrate.** Agents already live in your repo. A hosted
  tracker makes every agent round-trip an API call and makes the human the sync
  bottleneck; a board in the repo travels with branches, clones, and worktrees.
  `.kanbento/` is to work what `.git/` is to history.
- **Events, not state.** Nothing is stored except an append-only JSONL log;
  every view is a fold over it. You get history, audit, and blame for *work*
  the same way git gives it to you for code — who decided what, when, at which
  gate.
- **A real process model, not a todo list.** Options sit left of an explicit
  **commitment point**; WIP limits bound the committed stages; Definition of
  Ready / Definition of Done criteria are evaluated at stage entry and exit.
  This is Kanban as agents can execute it — the flow discipline is data, not
  tribal knowledge.
- **Knowledge is first-class, separate from flow.** Cards are imperatives
  ("do once"); records and notes are declaratives ("this holds"). The knowledge
  layer accumulates while cards come and go.

## The board

A board is defined by a manifest (`.kanbento/manifest.json`) describing stages,
WIP limits, gates, types, and relations. `kanbento schema` prints the full
grammar. The default flow (`--template 4`; rung 5 adds an `↻` acceptance
checkpoint before delivery):

```
○ pool  →  ◆ selected  →  ▶ in_progress  →  ✓ done
  options   commit          active            delivered
```

- `○` **options** — captured, uncommitted, discardable. Capture freely; the
  inbox is where ideas wait to earn commitment.
- `◆` **the commitment point** — crossing it is a decision (`kanbento commit`).
  Its entry gate is your Definition of Ready.
- `▶` / `↻` **committed work** — WIP-limited stages; `↻` marks a checkpoint
  with a feedback edge back (review loops are declared flow edges, not
  exceptions).
- `✓` **done** — the delivery point; its entry gate is your Definition of Done.

Gates are **advisory by default**: an agent (or a hook) evaluates the criteria
and records a verdict on the event log — approve or veto, with the reason kept
forever. Structure is added when the flow earns it, not up front.

## Cards, records, notes

```bash
kanbento capture "fix the flaky auth test" --type bug      # a flow card
kanbento note "retry backoff decision" --slug retry-policy # knowledge, no stage
kanbento elaborate retry-policy -F decision.md             # give it a body
```

A card's title and slug are **model-sharpened in the background**: after
`capture` returns, a detached pass asks `claude -p --model haiku` for a subject
handle and appends the result to the log (`fix the flaky auth test` may become
`flaky-auth-test`). Anything you pin with `--slug` / `--title` stays; the
id is the key, so the handle can change without anything breaking. Set
`KANBENTO_NO_NAMING=1` to turn it off (CI, bulk imports, no Claude CLI on the
box — a card then keeps its 8-character id as its handle unless you pin
`--slug`), or point `nameEvaluator:` in
the manifest at any command that reads `$KANBENTO_PROMPT` and prints
`{"title","slug"}`.

Flow types (`story`, `bug`, yours) move through stages. **Record types** you
declare in the manifest (`flow: false`) are the knowledge layer: each record is
a markdown file with frontmatter, a lifecycle status of your choosing, and a
stable address — a CURIE like `capability:auth` — independent of where the file
lives. Records never appear on the board; they accumulate, get revised, and get
verified.

`archive` and `merge` take a card off the board: `archive` freezes it with a
disposition derived from its stage (discarded, abandoned, delivered); `merge`
folds a duplicate into a survivor. `deposit` turns a card's content into a
record, and takes the card off the board only from the pool. A deposit's outcome is set by the commitment point: a pool card owed nothing, so
it folds off the board and the record continues it (same id, slug, body and
edges, so links to it keep resolving); a done card delivered, so it stays and
points at a new record holding the finding. Committed, unfinished work is
refused: finish it or return it to the pool first.

```bash
kanbento deposit demo-answers                 # pool card → .kanbento/notes/demo-answers.md
kanbento deposit alert-analysis --slug alert-x # done card → a new note, the card points at it
```

The log records who, when and what; `-m, --comment <text>` records why. A verb
that takes it (its help and the operating guide's verb list show the flag) stores
it on the event it writes, like a commit message. Write the reason or the
evidence, not a restatement of the action. Un-checking or retracting a
checklist item needs one (it contradicts an earlier state, so the comment is
the finding); a tick without one is allowed, and the list heading counts the
ticks that carry one. `--check <n> -m` on an item already ticked records the
comment as a re-check (a reviewer's evidence for someone else's tick). A few
verbs that change something without taking the flag refuse it and say where
the why goes instead (`note`: in the record itself).

```bash
kanbento checklist fix-auth "Acceptance Criteria" --check 2 -m "auth.test.js: 4 cases, green on 9f3c2e1"
kanbento checklist fix-auth "Acceptance Criteria" --uncheck 3 -m "token refresh still 401s after expiry"
kanbento archive old-spike pool -m "superseded by fix-auth"
kanbento card fix-auth --history         # what happened to the card and why, in order
```

## Relations — the graph

```bash
kanbento link fix-auth blocks release-v2
kanbento link fix-auth advances capability:auth
kanbento refs capability:auth            # backlinks: everything advancing it
kanbento refs fix-auth                   # what points at a card, under any of its names
kanbento refs --from fix-auth            # a card's forward edges
```

Typed edges connect cards and records alike: `blocks`, `parent`, `sibling`,
plus contribution edges (`advances`, `implements`) with derived inverses.
Root records project into `views/PORTFOLIO.md` — a position book showing where
investment (cards advancing each position) is actually going.

## Routines — knowing-how as a command

```bash
kanbento procedures        # list them, with last-ran / due
kanbento do curate         # print one: instructions + precedents + pointers
```

A **procedure** is executable knowledge — a recipe an agent runs with judgment,
not a script. Procedures are markdown records with an optional `cadence:`
(`7d`, `20 commits`); invocations are logged, so due-ness is derived, not
scheduled. Built-ins ship with the CLI: `pulse` (orient: what needs
attention), `curate` (knowledge upkeep), `status-update` (draft an outbound
status report from local evidence — git + board events — for the human to
approve and send), plus an upstream set — `replenish`, `prep`, `explore`,
`design`, `settle`, `steer` — that triages the pool, readies cards, and books
outcomes. A built-in can be a folder co-locating deterministic extraction
scripts with the prose. Boards add their own, and a local procedure with a
built-in's name overrides it.

Harness-independent by construction: any agent that can run a CLI can run
`kanbento do pulse` — or be pointed at it with `claude -p "kanbento do pulse"`.

**Experimental:** a routine with a daily cadence can be handed to the OS scheduler with
`kanbento schedule <procedure> [--at HH:MM]` (`--remove` to deregister, bare
`kanbento schedule` to list). kanbento never runs a daemon: it registers a
launchd agent (macOS) that fires `kanbento schedule <slug> --fire` on the
schedule. `--fire` is a two-stage job — a deterministic guard (skip unless the
cadence window has elapsed) then a headless agent run that **halts at the
consent gate**: it drafts, it never sends. A procedure can declare its
least-privilege runner needs in a `runner:` block (a model suggestion and a
`tools:` list) next to its `cadence:`. The effective grant — declaration overlaid
by any home-config override — is resolved and **frozen at registration**:
registering is the consent act, and `--fire` assembles the runner from the frozen
grant alone, never a live re-read (so editing a procedure.md can't silently
escalate its own permissions — a changed declaration prints a re-register
warning in the listing). The harness that runs it is resolved by a ladder:
`KANBENTO_HARNESS` (env), then `harness` in `~/.kanbento/config.json` (`"claude"`
or `"grok"`), then detection of the harness kanbento is running inside (Claude
Code or Grok Build), then `claude`. The same ladder picks the default gate
evaluator and run invoker (`claude -p` / `grok -p`). `config.json` can instead
pin a full harness template (`runner`, e.g.
`claude -p {prompt} --model {model} --allowedTools {tools}`, with
`{prompt}`/`{model}`/`{tools}` placeholders; a template without `{prompt}` gets
the prompt appended at the end) plus per-procedure overrides (`procedures.<slug>`).

## Cases — decisions that compound

```bash
kanbento cases taxonomy    # the decision categories this board has learned
kanbento cases retain discard-junk-capture --rel about=a1b2c3 --why "..." \
    --when "a capture with no subject and no owner"   # --when only for a NEW category
```

When an operator (human or agent) makes a judgment call, it can be retained as
a **precedent** under a case category. The next agent facing the same class of
decision reads the taxonomy and reasons from precedent instead of from scratch.
This corpus is board-local and compounds with use.

## Facts — data beside prose

```bash
kanbento fact board:web pool.depth=205 --new --ttl 7d --unit cards -m "kanbento metrics"
kanbento fact tenant:acme nightly.status=failed --new --ttl 1d -m "board-shape error"
kanbento fact login-fix              # its current facts, those of what it links to, those its document cites
kanbento fact board:web#pool.depth   # one fact: its rows, which way it moved, its neighbours, where it is cited
kanbento fact --key pool.depth       # one key on every subject that carries it, and where it is cited
kanbento fact                        # the expired facts, the keys in use (how often each is cited), every current fact
```

A count, a status or a reading is recorded once as a **fact** instead of being
copied into prose, where it goes stale with no history. A fact is one row in
`.kanbento/data/facts.csv` (`at,subject,key,value,unit,ttl,by,note`), a plain
CSV that opens in any tool. The subject is a card or record, or any
`namespace:id`; the key is dotted lowercase and its first use is declared with
`--new`. Every fact carries a **TTL**: how long it can be trusted (`<n>h`, `<n>d` or `<n>w`,
up to ten years, or `never`). Past it, the fact shows as due a re-read in
`views/FACTS.md`, which `BOARD.md` points at. Rows are never edited; a
correction is a later row, and the latest by its time is the current one.

Prose that uses a fact **cites** it as `subject#key`, in backticks beside the
number, which stays in the sentence:

```markdown
The pool holds 209 options (`board:web#pool.depth`).
```

Recording a fact prints its citation. Pasting one into `kanbento fact` reads
the fact as it is now, and every read lists where the fact is cited. Citations
are only looked for when `kanbento fact` or `kanbento lint` runs; lint reports a
citation of a fact that does not exist.

## SQL — count and compare

```bash
kanbento sql                         # the tables, their columns, row counts and example queries
kanbento sql "select stage, count(*) as cards from cards where not archived group by stage"
kanbento sql "select c.handle, count(*) as events from events e join cards c on c.id = e.card_id group by c.id order by events desc limit 10"
```

`search` finds the card or record that says something; `sql` answers how many,
which exactly and how it moved. Each call loads the board — stages, cards, events,
checklist items, links, records, facts, citations, and `facts_current` with a
numeric value and an `expired` flag — into an in-memory SQLite database, runs
one read-only query, prints the rows and throws the database away. Nothing is
written or cached. Output is an aligned table (capped; `--all` lifts it), or
`--csv` / `--json`. A long query can be read from stdin: `kanbento sql - < q.sql`.

An event written from a Claude Code or Grok session carries that session's id
(`events.session`; none outside a harness), so sessions per card and handoffs
between sessions are queries too.
On the board, an in-flight card shows how many sessions have worked it and how old
its claim is (`§3·2d`); a verb that writes to a card another session holds prints
one line saying so — `↪ another session (claude) held this, 5d ago — kanbento brief <ref>`.
`kanbento brief <ref>` prints the rest on demand, before any write and to any
caller (the holder, another session, a terminal outside any harness): the card's
board line, who holds it and since when, the work so far, the criteria added since
commit by name and the other in-flight cards on the same paths. A holder that took
the card over is also told whose hold it took, how long that session had been idle
and its last comment, since the write that printed the line made it the holder.
Whatever the card's stage, the brief then says what is recorded on it: every
checklist under its own name with its open items (by the index `checklist --check`
takes) and its retractions with their reasons, the links in both directions with
the other card's stage or the record's status, and where the bound doc is. A card
nobody holds says so, and where it sits: in the pool, committed, delivered or
archived. It writes nothing, so looking never takes the claim.

## Grounding — the board meets the working tree

Every verb observes the git worktree at execution time and stamps events with
the branch and dirty set — the model↔world join captured live, not
reconstructed from commit archaeology later.

```bash
kanbento reaffirm capability:auth   # "checked against the code; still holds"
kanbento map                        # per-record graph views + curation queue
```

`reaffirm` stamps a record with `verified: git:<sha>`; the curation view ranks
records by code churn since their last verification, so knowledge that has
drifted from reality surfaces first.

```bash
kanbento worktree open login-fix    # a card-scoped branch + worktree, reused across the flow
kanbento worktree diff login-fix    # base..branch — the reviewer's subject
kanbento worktree remove login-fix  # explicit teardown at done / abandon
```

A card can own a persistent git worktree: verbs run from inside it are routed
to the main board (a gitdir-style pointer file), so an agent working on a
branch sees and moves the same cards as everyone else.

## Working across boards

```bash
kanbento request @platform "need a staging database for auth tests"
kanbento network view delivery       # the cross-board view
```

Boards connect as a **projection, never a protocol**: a network's state is read
from its member boards at render time — no event bus, no cross-board
transaction, no board can stall another. `request` pushes a card-creation
request into another board's inbox (it lands as an option; the owner decides).
Networks are declared by their members and discovered by scanning the tree,
docker-compose style.

## Built for agents, legible to humans

`kanbento init` writes an **operating guide** (`.kanbento/AGENTS.md`) — the
generated contract any agent can read: what the stages mean, what the gates
require, which verbs exist — plus root anchors so agents discover the board
mid-task. State is always readable as markdown under `.kanbento/views/`; the
CLI is the only writer. Humans review the views, hold the gates, and adjust
the manifest; agents do everything else.

For a person at a terminal, `kanbento tui` shows the board as stage columns
with a card view (checklists, links, the bound doc, history) — read-only, and a
companion package (`npm install -g @kanbento/tui`; it runs on Bun or Node ≥ 26.4),
so agents and the core install never carry it.

## Commands

Run `kanbento --help` for the full list, `kanbento <cmd> --help` for any verb.
The essentials:

| verb | does |
|------|------|
| `init` | create a board (manifest + guide + anchors) |
| `capture` / `note` | add work to the inbox / add knowledge to the layer |
| `commit` / `transition` / `archive` | move cards; cross the commitment point |
| `merge` / `deposit` | fold a duplicate away / turn a card's content into a record |
| `elaborate` / `link` / `unlink` / `refs` | bodies, typed edges, backlinks |
| `checklist` | a card's named checklists (Acceptance Criteria, gate items) |
| `fact` | record and read facts: one CSV row per observation, with a TTL; a pasted citation (`subject#key`) reads one |
| `search` | ranked recall over every card, record, and vendored doc stub |
| `sql` | one read-only SQL query over the board's stages, cards, events, checklists, links, records, facts and citations |
| `scope` | assign a card's product scope (boards that declare `scope:`) |
| `worktree` | open / diff / remove a card-scoped git worktree |
| `procedures` / `do` | list / run executable knowledge |
| `cases` | decision taxonomy + precedents |
| `reaffirm` / `graduate` / `map` / `lint` | verification stamps, status graduation, graph views, conventions check |
| `metrics` | flow metrics folded from the event log (`views/METRICS.md`) |
| `request` / `network` | cross-board requests and views |
| `board` / `pool` / `card` / `events` | read state at any granularity |
| `tui` | the board in a terminal, for humans: columns, a card view, a link picker (companion package `@kanbento/tui`) |
| `schema` / `compile` / `diff` / `reconcile` / `upgrade` | the manifest and its evolution |

## Requirements

Node.js ≥ 22.13 (the test suite also runs green on Bun). Git is optional but recommended — worktree stamps,
principal attribution, and verification pins degrade gracefully without it.

## License

[FSL-1.1-Apache-2.0](./LICENSE) — free to use, modify, and redistribute for
anything except offering kanbento itself as a competing service; each release
automatically becomes Apache-2.0 two years after publication. The license only
ever loosens.
