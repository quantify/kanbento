import { summary } from './kernel.js';
import { handle } from './projection.js';
import { stageById } from './manifest.js';
import { refEdges } from './refs.js';
import { cardHandles } from './lint.js';
import { loadFacts, currentFacts, keyLedger, numeric, isoOrNull, isExpired, csvField } from './facts.js';
import { recordIndex, citationsOnBoard, citationOf } from './citations.js';

// The SQL lens — `kanbento sql "<query>"`. Each call loads the board into an
// in-memory SQLite database, runs one read-only query, prints the rows and drops
// the database: a lens, never a store. The event log, the facts file and the record
// files stay the truth, and every table is built by the same functions the verbs
// that report the same thing use (the fold, the facts reader, the record index, the
// citation scan), so a table cannot disagree with its verb. `search` finds; `sql`
// counts and compares.
//
// node:sqlite is loaded only here, and only when the verb runs (openEngine): no
// other verb pays for it.

// The default text output stops after this many rows; --all lifts it.
export const SQL_ROW_CAP = 50;
// A cell in the text output is cut to this many characters (CSV and JSON never are).
const CELL_MAX = 60;

const iso = (v) => (v == null || v === '' ? null : v);
const bool = (v) => (v ? 1 : 0);

// The tables, in the order the schema listing prints them. Each column is
// [name, SQLite type, what it holds]; `rows(src)` builds the table from the board.
export const TABLES = [
  {
    name: 'stages',
    about: 'one row per stage the manifest declares, in flow order',
    columns: [
      ['position', 'INTEGER', 'its place in the flow, from 1'],
      ['id', 'TEXT', 'the stage id, as cards.stage names it'],
      ['role', 'TEXT', 'options, commit, active, loop or done'],
      ['wip', 'INTEGER', 'its WIP limit (NULL when it has none)'],
    ],
    rows: async (src) => (src.manifest.stages ?? []).map((s, i) => [i + 1, s.id, s.role ?? null, Number.isFinite(s.wip) ? s.wip : null]),
  },
  {
    name: 'cards',
    about: 'one row per card, archived included',
    columns: [
      ['id', 'TEXT', 'the card id (full uuid)'],
      ['handle', 'TEXT', 'slug@id, as the board prints it'],
      ['slug', 'TEXT', ''],
      ['type', 'TEXT', 'story, bug, … (NULL when untyped)'],
      ['title', 'TEXT', 'the title as printed'],
      ['stage', 'TEXT', 'the stage it sits in (an archived card: the stage it was frozen at)'],
      ['stage_role', 'TEXT', 'options, commit, active, loop or done'],
      ['archived', 'INTEGER', '1 when archived'],
      ['archived_at', 'TEXT', ''],
      ['disposition', 'TEXT', 'how an archived card left (delivered, abandoned, …)'],
      ['created_at', 'TEXT', 'capture time'],
      ['updated_at', 'TEXT', 'last change'],
      ['scope', 'TEXT', ''],
      ['parent', 'TEXT', 'the card it was captured from (--from)'],
      ['doc_path', 'TEXT', 'its bound document, relative to the board root'],
      ['source', 'TEXT', 'who captured it (agent, human, …)'],
    ],
    rows: async (src) => (await src.cards()).map((c) => [
      c.id, handle(c), c.slug ?? null, c.type ?? null, summary(c), c.state ?? null,
      stageById(src.manifest, c.state)?.role ?? null, bool(c.archived), iso(c.archived), c.disposition ?? null,
      iso(c.createdAt), iso(c.updatedAt), c.scope ?? null, c.lineage?.parent ?? null, c.binding?.path ?? null, c.source ?? null,
    ]),
  },
  {
    name: 'events',
    about: 'one row per event in the log, in log order',
    columns: [
      ['seq', 'INTEGER', 'its position in the log (1 = first)'],
      ['at', 'TEXT', ''],
      ['type', 'TEXT', 'ItemCaptured, CardTransitioned, ChecklistItemChecked, …'],
      ['card_id', 'TEXT', 'the card it is about, when it is about one'],
      ['by', 'TEXT', 'the actor role (agent, human, hook, …)'],
      ['principal', 'TEXT', 'the person behind it (git identity), when known'],
      ['session', 'TEXT', 'the harness session that wrote it (Claude Code, Grok), when run in one'],
      ['comment', 'TEXT', 'its -m/--comment'],
      ['from_stage', 'TEXT', 'a move: the stage it left'],
      ['to_stage', 'TEXT', 'a move: the stage it entered (a capture: where it landed)'],
      ['event_id', 'TEXT', ''],
      ['json', 'TEXT', 'the whole event as JSON (json_extract reads any field)'],
    ],
    rows: async (src) => (await src.events()).map((e, i) => {
      const move = e.type === 'CardTransitioned';
      return [
        i + 1, iso(e.at), e.type ?? null, e.cardId ?? null, e.by ?? null, e.principal?.name ?? e.principal?.email ?? null,
        e.session?.id ?? null, e.comment ?? null, move ? e.from ?? null : null, move ? e.to ?? null : e.type === 'ItemCaptured' ? e.landing ?? null : null,
        e.eventId ?? null, JSON.stringify(e),
      ];
    }),
  },
  {
    name: 'checklist_items',
    about: 'one row per checklist item on every card',
    columns: [
      ['card_id', 'TEXT', ''],
      ['list', 'TEXT', 'the checklist name (Acceptance Criteria, Rework, …)'],
      ['position', 'INTEGER', 'its number in the list (what --check <n> takes)'],
      ['text', 'TEXT', ''],
      ['done', 'INTEGER', '1 when ticked'],
      ['retracted', 'INTEGER', '1 when retracted (out of the contract)'],
      ['comment', 'TEXT', 'its latest comment'],
      ['comment_by', 'TEXT', ''],
      ['comment_at', 'TEXT', ''],
    ],
    rows: async (src) => {
      const out = [];
      for (const c of await src.cards()) {
        for (const [list, items] of Object.entries(c.checklists ?? {})) {
          (items ?? []).forEach((it, i) => {
            if (!it) return;
            out.push([c.id, list, i + 1, it.text ?? null, bool(it.done), bool(it.retracted), it.comment?.text ?? null, it.comment?.by ?? null, iso(it.comment?.at)]);
          });
        }
      }
      return out;
    },
  },
  {
    name: 'links',
    about: 'one row per typed edge, from a card (its refs) or a record (its frontmatter refs)',
    columns: [
      ['from_kind', 'TEXT', 'card or record'],
      ['from_id', 'TEXT', 'the card id, or the record curie'],
      ['rel', 'TEXT', 'the relation (relates, advances, blocks, …)'],
      ['target', 'TEXT', 'the target as stored (a curie, a slug, an id)'],
      ['to_kind', 'TEXT', 'card or record when the target names one on this board, else NULL'],
      ['to_id', 'TEXT', 'the target card id or record curie, when it names one'],
    ],
    rows: async (src) => {
      const cards = await src.cards();
      const records = await src.records();
      // A target names a card by any handle a card→card edge stores (id, slug,
      // type:slug) — the handles refs and lint resolve; one claimed by two cards names neither.
      const byHandle = new Map();
      for (const c of cards) for (const h of cardHandles(c)) byHandle.set(h, byHandle.has(h) && byHandle.get(h) !== c.id ? null : c.id);
      const curies = new Set(records.map((r) => r.curie).filter(Boolean));
      const to = (target) => {
        const card = byHandle.get(target);
        if (card) return ['card', card];
        return curies.has(target) ? ['record', target] : [null, null];
      };
      const out = [];
      for (const c of cards) for (const e of refEdges(c.payload?.refs)) out.push(['card', c.id, e.rel, e.curie, ...to(e.curie)]);
      // A record bound to a card is that card's file — the card's edges stand for it (as in refs).
      const cardIds = new Set();
      for (const c of cards) { cardIds.add(c.id); if (c.binding?.identity) cardIds.add(c.binding.identity); }
      for (const r of records) {
        if (cardIds.has(r.identity)) continue;
        for (const e of refEdges(r.refs)) out.push(['record', r.curie ?? r.path, e.rel, e.curie, ...to(e.curie)]);
      }
      return out;
    },
  },
  {
    name: 'records',
    about: 'one row per record (the knowledge layer), every record type',
    columns: [
      ['curie', 'TEXT', 'type:slug'],
      ['type', 'TEXT', ''],
      ['slug', 'TEXT', ''],
      ['title', 'TEXT', ''],
      ['status', 'TEXT', 'its lifecycle status (idea, germinating, active, …)'],
      ['revised', 'TEXT', 'when its text last changed'],
      ['verified', 'TEXT', 'its reaffirm stamp (git:<sha> or date:<when>)'],
      ['path', 'TEXT', 'its file, relative to the board root'],
    ],
    rows: async (src) => (await src.records()).map((r) => [
      r.curie, r.type, r.curie ? r.curie.slice(r.curie.indexOf(':') + 1) : null, r.title ?? null, r.status ?? null, r.revised ?? null, r.verified ?? null, r.path,
    ]),
  },
  {
    name: 'facts',
    about: 'one row per row of data/facts.csv (rows the readers skip as malformed are left out)',
    columns: [
      ['line', 'INTEGER', 'its line in facts.csv'],
      ['at', 'TEXT', 'when it was read'],
      ['subject', 'TEXT', ''],
      ['key', 'TEXT', ''],
      ['value', 'TEXT', 'as written'],
      ['num', 'REAL', 'the value as a number, NULL when it is not one'],
      ['unit', 'TEXT', ''],
      ['ttl', 'TEXT', '<n>h, <n>d, <n>w or never'],
      ['by', 'TEXT', ''],
      ['note', 'TEXT', ''],
    ],
    rows: async (src) => (await src.facts()).map((r) => [r.line, r.at, r.subject, r.key, r.value, numeric(r.value), r.unit, r.ttl, r.by, r.note]),
  },
  {
    name: 'citations',
    about: 'one row per fact citation (`subject#key`) in a card or record document',
    columns: [
      ['doc', 'TEXT', 'the citing document: a card handle (joins cards.handle) or a record curie'],
      ['line', 'INTEGER', ''],
      ['subject', 'TEXT', 'the subject as resolved (NULL when it names nothing)'],
      ['key', 'TEXT', ''],
      ['cited_as', 'TEXT', 'the citation as written'],
      ['text', 'TEXT', 'the citing line'],
      ['fact_exists', 'INTEGER', '1 when the cited fact exists'],
    ],
    rows: async (src) => (await src.citations()).map((c) => [c.ref, c.line, c.resolved ?? null, c.key, citationOf(c.subject, c.key), c.text, bool(c.row)]),
  },
  {
    name: 'facts_current',
    about: 'the current reading of each fact: the latest row per subject and key, as `kanbento fact` reads it',
    columns: [
      ['subject', 'TEXT', ''], ['key', 'TEXT', ''], ['value', 'TEXT', ''], ['num', 'REAL', 'the value as a number, NULL when it is not one'],
      ['unit', 'TEXT', ''], ['ttl', 'TEXT', ''], ['at', 'TEXT', 'when it was read'], ['by', 'TEXT', ''], ['note', 'TEXT', ''],
      ['expires_at', 'TEXT', 'at + ttl (NULL for never)'],
      ['expired', 'INTEGER', '1 once expires_at has passed (judged when the call runs, by the rule `fact` uses; never: 0)'],
    ],
    rows: async (src) => {
      const out = [];
      for (const [, keys] of currentFacts(await src.facts())) {
        for (const [, r] of keys) {
          const expiresAt = Number.isFinite(r.ttlMs) ? isoOrNull(r.atMs + r.ttlMs) : null;
          out.push([r.subject, r.key, r.value, numeric(r.value), r.unit, r.ttl, r.at, r.by, r.note, expiresAt, bool(isExpired(r, src.now))]);
        }
      }
      return out;
    },
  },
];

export const EXAMPLES = [
  'select stage, count(*) as cards from cards where not archived group by stage order by cards desc',
  'select subject, key, value, expires_at from facts_current where expired or julianday(expires_at) < julianday(\'now\', \'+2 days\') order by expires_at',
  'select c.handle, count(*) as events from events e join cards c on c.id = e.card_id group by c.id order by events desc limit 10',
  'select c.handle, count(distinct e.session) as sessions, count(*) as events from events e join cards c on c.id = e.card_id where e.session is not null group by c.id order by sessions desc limit 10',
  'select c.handle, x.cited_as, f.value from citations x join cards c on c.handle = x.doc left join facts_current f on f.subject = x.subject and f.key = x.key',
];

// The board as the tables read it: each source is read once, on first need. `now`
// is the instant facts_current judges expiry at.
function boardSource({ board, dir }, now) {
  const once = (fn) => { let p; return () => (p ??= fn()); };
  const src = { manifest: board.manifest, now };
  src.cards = once(() => board.pool());
  src.events = once(() => board.events());
  src.records = once(() => recordIndex(board.manifest, dir));
  src.factsFile = once(async () => {
    try {
      return loadFacts(dir);
    } catch (e) {
      throw new Error(`sql: ${e.message}`);
    }
  });
  src.facts = once(async () => (await src.factsFile())?.rows ?? []);
  src.citations = once(async () => {
    const rows = await src.facts();
    // the scan folds the board again unless handed the cards already read
    const reader = { ...board, pool: src.cards };
    return citationsOnBoard({ board: reader, dir }, { current: currentFacts(rows), ledger: keyLedger(rows) });
  });
  return src;
}

// --- the engine -----------------------------------------------------------------

// node:sqlite, loaded on demand. Node 22 announces it with an ExperimentalWarning on
// stderr; that one warning (and nothing else) is held back while it loads.
export async function openEngine() {
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type ?? warning?.name;
    if (type === 'ExperimentalWarning' && /sqlite/i.test(String(warning?.message ?? warning))) return;
    return emit.call(this, warning, ...rest);
  };
  try {
    return await import('node:sqlite');
  } catch (e) {
    throw new Error(`sql: could not load node:sqlite (${e.message})`);
  } finally {
    process.emitWarning = emit;
  }
}

// The tables a query names: a table can only be reached by its name, so the rest
// are left empty (their schema is still there). Every table a query can see is in
// TABLES — there is no internal table or view that a name here would miss.
export function tablesNamedIn(query) {
  const named = (n) => new RegExp(`(^|[^A-Za-z0-9_$])${n}($|[^A-Za-z0-9_$])`, 'i').test(query);
  return new Set(TABLES.map((t) => t.name).filter(named));
}

const quoteId = (n) => `"${n}"`;

// Build the in-memory database for one call. `load`: the table names to fill
// (default every one); `now`: the instant expiry is judged at. Then lock it: from
// here no statement can change it or reach a file (see lockDown).
export async function buildDatabase(sqlite, ctx, { load, now = Date.now() } = {}) {
  const db = new sqlite.DatabaseSync(':memory:');
  db.exec('PRAGMA temp_store = MEMORY'); // a large sort never spills to a temp file
  const src = boardSource(ctx, now);
  const fill = load ?? new Set(TABLES.map((t) => t.name));
  const counts = {};
  db.exec('BEGIN');
  for (const t of TABLES) {
    db.exec(`CREATE TABLE ${quoteId(t.name)} (${t.columns.map(([n, type]) => `${quoteId(n)} ${type}`).join(', ')})`);
    if (!fill.has(t.name)) continue;
    const rows = await t.rows(src);
    const ins = db.prepare(`INSERT INTO ${quoteId(t.name)} VALUES (${t.columns.map(() => '?').join(', ')})`);
    for (const r of rows) ins.run(...r.map(sqlValue));
    counts[t.name] = rows.length;
  }
  db.exec('COMMIT');
  lockDown(sqlite, db);
  return { db, counts };
}

// A JS value as SQLite stores it: booleans as 0/1, dates as ISO text, objects as JSON.
function sqlValue(v) {
  if (v == null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

// What each refused action would do, for the reason a refusal gives.
const DENIED = {
  SQLITE_INSERT: 'writes rows', SQLITE_UPDATE: 'writes rows', SQLITE_DELETE: 'writes rows',
  SQLITE_ATTACH: 'attaches a database file', SQLITE_DETACH: 'detaches a database',
  SQLITE_PRAGMA: 'reads or changes a setting', SQLITE_TRANSACTION: 'controls a transaction', SQLITE_SAVEPOINT: 'controls a transaction',
  SQLITE_ALTER_TABLE: 'changes the schema', SQLITE_ANALYZE: 'writes statistics', SQLITE_REINDEX: 'rebuilds an index',
};

// Read-only by construction, engine side: query_only makes the engine refuse any
// write; defensive mode (where offered) closes the schema-corruption switches; and
// an authorizer (where node:sqlite offers one — Node 24+, Bun) lets a statement
// compile only if every action in it is a read, a select, a recursive CTE or a
// function call other than load_extension — so ATTACH, PRAGMA and writes are refused
// before they run, inside a WITH as anywhere. Extension loading is never enabled.
const SCHEMA_PRAGMAS = new Set(['table_info', 'table_xinfo', 'table_list']);
function lockDown(sqlite, db) {
  db.exec('PRAGMA query_only = ON');
  if (typeof db.enableDefensive === 'function') db.enableDefensive(true);
  if (typeof db.setAuthorizer !== 'function' || !sqlite.constants?.SQLITE_DENY) return;
  const C = sqlite.constants;
  const names = new Map(Object.entries(C).filter(([k]) => k.startsWith('SQLITE_')).map(([k, v]) => [v, k]));
  const allowed = new Set([C.SQLITE_SELECT, C.SQLITE_READ, C.SQLITE_RECURSIVE, C.SQLITE_FUNCTION]);
  db.setAuthorizer((action, a1, a2) => {
    if (action === C.SQLITE_FUNCTION && String(a2).toLowerCase() === 'load_extension') { db.denied = 'loads an extension'; return C.SQLITE_DENY; }
    if (allowed.has(action)) return C.SQLITE_OK;
    // inside a SELECT a pragma can only be a table-valued function (pragma_table_info('cards')),
    // which SQLite offers only for pragmas without side effects; these three describe the schema
    if (action === C.SQLITE_PRAGMA && SCHEMA_PRAGMAS.has(String(a1).toLowerCase())) return C.SQLITE_OK;
    const name = [...names].find(([v, k]) => v === action && !k.startsWith('SQLITE_CHANGESET') && k !== 'SQLITE_OK')?.[1] ?? String(action);
    db.denied = DENIED[name] ?? (/CREATE|DROP/.test(name) ? 'changes the schema' : `is not a read (${name})`);
    return C.SQLITE_DENY;
  });
}

// --- the query gate (lexical) ---------------------------------------------------

const ONLY = 'sql runs one read-only query (SELECT, or WITH … SELECT)';

// Why a statement's leading keyword is not a query.
const REFUSED = {
  INSERT: 'writes rows', UPDATE: 'writes rows', DELETE: 'writes rows', REPLACE: 'writes rows',
  CREATE: 'changes the schema', DROP: 'changes the schema', ALTER: 'changes the schema', REINDEX: 'rebuilds an index', ANALYZE: 'writes statistics',
  ATTACH: 'attaches a database file', DETACH: 'detaches a database',
  PRAGMA: 'reads or changes a setting — the lens fixes its own',
  VACUUM: 'rewrites the database (VACUUM INTO writes a file)',
  BEGIN: 'controls a transaction', COMMIT: 'controls a transaction', END: 'controls a transaction', ROLLBACK: 'controls a transaction', SAVEPOINT: 'controls a transaction', RELEASE: 'controls a transaction',
};

// Past whitespace and comments from i: the index of the next character SQLite reads.
function skipBlank(sql, i) {
  const n = sql.length;
  while (i < n) {
    if (/\s/.test(sql[i])) i++;
    else if (sql[i] === '-' && sql[i + 1] === '-') { const nl = sql.indexOf('\n', i); i = nl < 0 ? n : nl + 1; }
    else if (sql[i] === '/' && sql[i + 1] === '*') { const close = sql.indexOf('*/', i + 2); i = close < 0 ? n : close + 2; }
    else break;
  }
  return i;
}

// The words of a query outside its comments, strings and quoted identifiers; the
// names it calls (a word or quoted identifier followed by `(`); and whether a second
// statement follows the first `;`. Never throws: an unterminated string or comment
// runs to the end, as SQLite reads it.
export function scanQuery(sql) {
  const words = [];
  const calls = new Set();
  let end = -1; // index of the first `;` outside quotes and comments
  let i = 0;
  const n = sql.length;
  let rest = false; // something other than whitespace/comments/`;` follows the first statement
  const called = (name, j) => { if (sql[skipBlank(sql, j)] === '(') calls.add(name.toUpperCase()); };
  while (i < n) {
    i = skipBlank(sql, i);
    if (i >= n) break;
    const c = sql[i];
    if (c === ';') { if (end < 0) end = i; i++; continue; }
    if (end >= 0) { rest = true; break; }
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      let j = i + 1;
      for (;;) {
        const q = sql.indexOf(close, j);
        if (q < 0) { j = n; break; }
        if (close !== ']' && sql[q + 1] === close) { j = q + 2; continue; }
        j = q + 1;
        break;
      }
      // a quoted identifier can name a function ("load_extension"(…)); a string cannot
      if (c !== "'") called(sql.slice(i + 1, j - 1).replaceAll(close + close, close), j);
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      words.push(sql.slice(i, j).toUpperCase());
      called(sql.slice(i, j), j);
      i = j;
      continue;
    }
    i++;
  }
  return { words, calls, more: rest };
}

// Refuse anything but one query, with the reason; the engine guards stand behind this.
export function checkQuery(sql) {
  const { words, calls, more } = scanQuery(sql);
  if (!words.length && more) throw new Error('sql: the query starts with `;` (an empty statement before it) — remove the leading `;`; sql runs one statement');
  if (!words.length) throw new Error('sql: no query — run `kanbento sql` for the tables, their columns and example queries');
  if (more) throw new Error('sql: one statement per call — the query has a second statement after a `;` (refused)');
  let lead = words[0];
  if (lead === 'EXPLAIN') lead = words[words[1] === 'QUERY' && words[2] === 'PLAN' ? 3 : 1];
  // Every statement SQLite has that is not a query is named in REFUSED; any other
  // leading word (a typo) is left to SQLite, which answers with its syntax error.
  if (!lead || REFUSED[lead]) throw new Error(`sql: refused — ${lead ?? 'EXPLAIN alone'} ${REFUSED[lead] ?? 'explains nothing'}; ${ONLY}`);
  if (calls.has('LOAD_EXTENSION')) throw new Error(`sql: refused — load_extension loads an extension; ${ONLY}`);
}

// --- running and printing ---------------------------------------------------------

// Run one query: { columns, rows } with rows as arrays. A mistake in the query is
// SQLite's message with a pointer to the schema listing; a refusal by the engine
// guards says what the statement would have done.
export function runQuery(db, sql) {
  let stmt;
  try {
    db.denied = null;
    stmt = db.prepare(sql);
    // integers arrive as BigInt, so one beyond 2^53 keeps every digit; the rest become numbers again
    stmt.setReadBigInts(true);
    if (typeof stmt.setReturnArrays === 'function' && typeof stmt.columns === 'function') {
      stmt.setReturnArrays(true);
      return { columns: stmt.columns().map((c) => c.name), rows: stmt.all().map((r) => r.map(fromSql)) };
    }
    const objs = stmt.all(); // older node:sqlite: rows as objects (a repeated column name keeps its last value)
    const columns = objs.length ? Object.keys(objs[0]) : [];
    return { columns, rows: objs.map((o) => columns.map((c) => fromSql(o[c]))) };
  } catch (e) {
    if (db.denied || e.errcode === 23) throw new Error(`sql: refused — the statement ${db.denied ?? 'is not a read'}; ${ONLY}`);
    if (e.errcode === 8) throw new Error(`sql: refused — the statement writes; ${ONLY}`);
    throw new Error(`sql: ${e.message} — run \`kanbento sql\` for the tables and their columns`);
  }
}

// An integer JavaScript holds exactly is a number; a larger one stays a BigInt.
const fromSql = (v) => (typeof v === 'bigint' && v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v);

const hex = (b) => `x'${Buffer.from(b).toString('hex')}'`;

// A cell as the text table shows it: NULL as NULL (never blank) and a text that
// reads NULL quoted ('NULL'), line breaks folded, cut to CELL_MAX with a marker.
function textCell(v) {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Uint8Array) return hex(v);
  if (typeof v === 'string' && /^null$/i.test(v)) return `'${v}'`;
  const s = String(v).replace(/\s*\r?\n\s*/g, ' ⏎ ').replace(/\t/g, ' ');
  return s.length > CELL_MAX ? `${s.slice(0, CELL_MAX - 1)}…` : s;
}

// An aligned plain-text table, capped at `cap` rows (numbers right-aligned).
export function formatText({ columns, rows }, { cap = SQL_ROW_CAP } = {}) {
  if (!columns.length) return '(0 rows)\n';
  const shown = Number.isFinite(cap) ? rows.slice(0, cap) : rows;
  const cells = shown.map((r) => r.map(textCell));
  const width = columns.map((c, i) => Math.max(c.length, ...cells.map((r) => r[i].length)));
  const isNum = (v) => typeof v === 'number' || typeof v === 'bigint';
  const numeric = columns.map((_, i) => shown.some((r) => isNum(r[i])) && shown.every((r) => r[i] == null || isNum(r[i])));
  const line = (r) => r.map((s, i) => (numeric[i] ? s.padStart(width[i]) : s.padEnd(width[i]))).join('  ').trimEnd();
  const out = [line(columns), width.map((w) => '-'.repeat(w)).join('  ')];
  for (const r of cells) out.push(line(r));
  const more = rows.length - shown.length;
  out.push(more > 0 ? `… ${more} more row(s) not shown (${rows.length} in all) — --all lists every one` : `(${rows.length} row${rows.length === 1 ? '' : 's'})`);
  return out.join('\n') + '\n';
}

// CSV: every row, never cut. NULL is an empty field; an empty string is "".
export function formatCsv({ columns, rows }) {
  const cell = (v) => (v == null ? '' : v === '' ? '""' : v instanceof Uint8Array ? hex(v) : csvField(v));
  return [columns.map(csvField), ...rows.map((r) => r.map(cell))].map((r) => r.join(',')).join('\n') + '\n';
}

// JSON: an array of objects, one per row, never cut; NULL is null. An integer beyond
// 2^53 is a string of its digits (a JSON number that size would be rounded by a
// JavaScript reader). A repeated column name gets a :2, :3 suffix so no value is lost.
export function formatJson({ columns, rows }) {
  const seen = new Map();
  const keys = columns.map((c) => { const k = seen.get(c) ?? 0; seen.set(c, k + 1); return k ? `${c}:${k + 1}` : c; });
  const val = (v) => (v instanceof Uint8Array ? hex(v) : typeof v === 'bigint' ? String(v) : v ?? null);
  const lines = rows.map((r) => JSON.stringify(Object.fromEntries(keys.map((k, i) => [k, val(r[i])]))));
  return lines.length ? `[\n${lines.join(',\n')}\n]\n` : '[]\n';
}

// The schema listing `kanbento sql` prints with no query: each table, its
// row count on this board, its columns, then example queries that run as printed.
export function renderSchemaListing(counts) {
  const out = [
    'kanbento sql — one read-only query over this board, loaded into memory for the call',
    '',
    '  kanbento sql "<query>"        SELECT, or WITH … SELECT; one statement',
    '  kanbento sql - < query.sql    the query read from stdin',
    `  --csv | --json                every row, uncut (the table stops at ${SQL_ROW_CAP} rows; --all lifts it)`,
    '',
    'Times are ISO text (2026-11-24T12:00:00.000Z): date(), julianday() and strftime() read them. Flags are 0/1.',
    "In the table a missing value prints as NULL and a text that reads NULL prints quoted ('NULL'); --csv and --json carry every value exactly.",
  ];
  for (const t of TABLES) {
    out.push('', `${t.name} — ${t.about} · ${counts[t.name] ?? 0} row(s)`);
    const w = Math.max(...t.columns.map(([c]) => c.length));
    for (const [c, type, about] of t.columns) out.push(`  ${c.padEnd(w)}  ${type.padEnd(7)}${about ? `  ${about}` : ''}`.trimEnd());
  }
  out.push('', 'Examples (each runs as printed):');
  for (const q of EXAMPLES) out.push(`  kanbento sql "${q}"`);
  return out.join('\n') + '\n';
}
