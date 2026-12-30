import { existsSync, readFileSync, writeFileSync, appendFileSync, linkSync, unlinkSync, openSync, readSync, fstatSync, closeSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataFilePath } from './boards.js';

// Facts — structured data beside prose. A fact is one row: something said about a
// subject at a time (subject, key, value, unit, TTL, who, note). Rows are appended to
// one plain CSV file in the board's data directory, beside the event log but never in
// it: facts can be high-volume, and every verb folds the log. Text is the truth (the
// board lives in git); a correction is a later row, never an edit.
//
// Everything here is pure over the file's text except the reader/writer at the edges,
// and everything that depends on the clock takes `now` — expiry is computed when a
// view is rendered, not when the row was written.

export const FACTS_FILE = 'facts.csv';
export const FACT_COLUMNS = ['at', 'subject', 'key', 'value', 'unit', 'ttl', 'by', 'note'];

// The facts file of the board rooted at `dir` (same place as data/events.jsonl).
export const factsPath = (dir) => dataFilePath(dir, FACTS_FILE);

// --- CSV (RFC 4180) -------------------------------------------------------------

// Quote a field when a reader could misread it bare: a comma, a quote, a line break,
// or leading/trailing whitespace (which some readers trim).
export function csvField(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (fields) => fields.map(csvField).join(',') + '\n';

// Parse CSV text into records: { fields, line } (line = the 1-based line the record
// starts on), plus `bad` when the record breaks the grammar (an unterminated quote,
// text after a closing quote). Accepts LF and CRLF, a BOM, a missing final newline;
// blank lines are skipped. Never throws — a hand-edited file is read as far as it goes.
export function parseCsv(text) {
  const out = [];
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  let q = -2; // the next quote at or after i (-1: none left); found once, not per line
  while (i < n) {
    const start = line;
    // Fast path: a line with no quote is its fields split on commas.
    const nl = text.indexOf('\n', i);
    const end = nl < 0 ? n : nl;
    if (q !== -1 && q < i) q = text.indexOf('"', i);
    if (q < 0 || q > end) {
      const raw = text.slice(i, end > i && text.charCodeAt(end - 1) === 13 ? end - 1 : end);
      i = end + 1;
      line++;
      if (raw !== '') out.push({ fields: raw.split(','), line: start });
      continue;
    }
    const fields = [];
    let bad = null;
    let quotedAny = false;
    for (;;) {
      let val = '';
      if (i < n && text.charCodeAt(i) === 34) { // "quoted"
        quotedAny = true;
        let j = i + 1;
        for (;;) {
          const q = text.indexOf('"', j);
          if (q < 0) { val += text.slice(j); bad ??= 'unterminated quote'; j = n; break; }
          val += text.slice(j, q);
          if (text.charCodeAt(q + 1) === 34) { val += '"'; j = q + 2; continue; }
          j = q + 1;
          break;
        }
        for (let k = i; k < j; k++) if (text.charCodeAt(k) === 10) line++;
        i = j;
        // Text after the closing quote is outside the grammar: keep it, flag the record.
        while (i < n) {
          const c = text.charCodeAt(i);
          if (c === 44 || c === 10 || (c === 13 && text.charCodeAt(i + 1) === 10)) break;
          bad ??= 'text after a closing quote';
          val += text[i++];
        }
      } else {
        const s = i;
        while (i < n) {
          const c = text.charCodeAt(i);
          if (c === 44 || c === 10 || (c === 13 && text.charCodeAt(i + 1) === 10)) break;
          i++;
        }
        val = text.slice(s, i);
      }
      fields.push(val);
      if (i >= n) break;
      const c = text.charCodeAt(i);
      if (c === 44) { i++; if (i >= n) { fields.push(''); break; } continue; }
      i += c === 13 ? 2 : 1; // \r\n or \n ends the record
      line++;
      break;
    }
    if (fields.length === 1 && fields[0] === '' && !quotedAny) continue; // a blank line
    out.push(bad ? { fields, line: start, bad } : { fields, line: start });
  }
  return out;
}

// --- the grammar of a row ----------------------------------------------------------

// Dotted lowercase, in the style of metric names: each segment starts with a letter.
export const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

// A close spelling for a malformed key: camelCase and separators become `_`, case
// folds, empty segments drop, a segment that cannot start with a letter joins the one
// before it. null when nothing usable is left.
export function suggestKey(raw) {
  const segs = String(raw ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split('.')
    .map((s) => s.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, ''))
    .filter(Boolean);
  const out = [];
  for (const s of segs) {
    if (/^[a-z]/.test(s)) out.push(s);
    else if (out.length) out[out.length - 1] += `_${s}`;
    else out.push(`n${s}`);
  }
  const key = out.join('.');
  return KEY_RE.test(key) ? key : null;
}

const TTL_UNIT = { h: 3600e3, d: 86400e3, w: 7 * 86400e3 };

// The longest TTL a row may state: ten years. A reading trusted for longer is one that
// cannot change, and `never` says so; past the ceiling a TTL is a typo, and its expiry
// would fall outside what a date can hold.
export const TTL_MAX_MS = 3650 * TTL_UNIT.d;
export const TTL_CEILING = 'ten years (3650d, 521w, 87600h)';

// Why `raw` is not a TTL: 'syntax' (not <n>h / <n>d / <n>w / never) or 'ceiling'
// (longer than TTL_MAX_MS); null when it is one.
export function ttlProblem(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'never') return null;
  const m = /^(\d+)([hdw])$/.exec(s);
  if (!m || Number(m[1]) < 1) return 'syntax';
  return Number(m[1]) * TTL_UNIT[m[2]] > TTL_MAX_MS ? 'ceiling' : null;
}

// `<n>h` / `<n>d` / `<n>w` → milliseconds (at most TTL_MAX_MS); `never` → Infinity;
// anything else → null.
export function parseTtl(raw) {
  if (ttlProblem(raw)) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === 'never') return Infinity;
  const m = /^(\d+)([hdw])$/.exec(s);
  return Number(m[1]) * TTL_UNIT[m[2]];
}

// An ISO time, or null when `ms` is past what a date can hold (a far-future row).
export const isoOrNull = (ms) => (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null);

// A value reads as a number when it is plainly one (no hex, no Infinity).
export function numeric(v) {
  const s = String(v ?? '').trim();
  return /^[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/i.test(s) ? Number(s) : null;
}

// Check one parsed record as a row of the facts file: { problems } ([] when sound),
// with its time and TTL read once (atMs, ttlMs). Keys and TTLs repeat across rows, so
// their verdicts are cached per read (`memo`).
export function checkRow(rec, memo = { keys: new Map(), ttls: new Map() }) {
  const problems = [];
  if (rec.bad) problems.push(rec.bad);
  const f = rec.fields;
  if (f.length !== FACT_COLUMNS.length) {
    problems.push(`${f.length} column(s), expected ${FACT_COLUMNS.length} (${FACT_COLUMNS.join(',')})`);
    return { problems }; // the positions mean nothing past this point
  }
  const [at, subject, key, , , ttl] = f;
  const atMs = Date.parse(at);
  if (Number.isNaN(atMs)) problems.push(at.trim() ? `unreadable time "${at}"` : 'missing time');
  if (!subject.trim()) problems.push('missing subject');
  let keyOk = memo.keys.get(key);
  if (keyOk === undefined) memo.keys.set(key, (keyOk = KEY_RE.test(key)));
  if (!keyOk) {
    const s = suggestKey(key);
    problems.push(key ? `bad key "${key}"${s ? ` (try "${s}")` : ''} — dotted lowercase, each segment starting with a letter` : 'missing key');
  }
  let ttlMs = memo.ttls.get(ttl);
  if (ttlMs === undefined) memo.ttls.set(ttl, (ttlMs = parseTtl(ttl)));
  if (!ttl.trim()) problems.push('missing TTL');
  else if (ttlMs == null) {
    problems.push(ttlProblem(ttl) === 'ceiling'
      ? `TTL "${ttl}" is past the ceiling of ${TTL_CEILING} — never is the spelling for longer`
      : `unreadable TTL "${ttl}" — <n>h, <n>d, <n>w or never`);
  }
  return { problems, atMs, ttlMs };
}

// --- reading the file ----------------------------------------------------------------

// The facts in `text`: well-formed rows in file order, and the malformed ones with
// their line and problems, which every reader skips and lint reports. File order is
// not time order — a git merge of two branches that both appended interleaves them —
// so readers order by `at` (inTimeOrder).
export function readFacts(text) {
  const recs = parseCsv(text);
  const rows = [];
  const malformed = [];
  const memo = { keys: new Map(), ttls: new Map() };
  let header = null;
  let first = true;
  for (const rec of recs) {
    if (first) {
      first = false;
      if (rec.fields[0] === 'at' || rec.fields.join(',') === FACT_COLUMNS.join(',')) { header = rec; continue; }
    }
    const { problems, atMs, ttlMs } = checkRow(rec, memo);
    if (problems.length) { malformed.push({ line: rec.line, problems }); continue; }
    const [at, subject, key, value, unit, ttl, by, note] = rec.fields;
    rows.push({ at, subject, key, value, unit, ttl: ttl.trim().toLowerCase(), by, note, line: rec.line, atMs, ttlMs });
  }
  const headerProblem = !header
    ? `no header row — the first row must be ${FACT_COLUMNS.join(',')}`
    : header.fields.join(',') !== FACT_COLUMNS.join(',') ? `header is "${header.fields.join(',')}", expected ${FACT_COLUMNS.join(',')}` : null;
  return { rows, malformed, headerProblem, headerLine: header?.line ?? 1 };
}

// The facts of the board at `dir`, or null when it has no facts file. A file that is
// there but cannot be read (no permission, a directory at that path) throws, naming
// the file; the error keeps the system's code.
export function loadFacts(dir) {
  const path = factsPath(dir);
  if (!existsSync(path)) return null;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw Object.assign(new Error(`the facts file ${path} could not be read (${e.code ?? e.message}) — fix its permissions, or move it aside`), { code: e.code });
  }
  return { path, ...readFacts(text) };
}

// Rows oldest first by their `at`; rows with the same time keep their file order, so
// the later-appended one reads as the later. A row with no readable time (readFacts
// never returns one, but rows can come from elsewhere) sorts first and never wins.
export function inTimeOrder(rows) {
  const t = (r) => (Number.isFinite(r.atMs) ? r.atMs : -Infinity);
  return [...rows].sort((a, b) => (t(a) < t(b) ? -1 : t(a) > t(b) ? 1 : 0));
}

// Every key in use: its TTL and unit as its latest row states them (what a later row
// inherits), how many rows it has, and on how many subjects.
export function keyLedger(rows) {
  const keys = new Map();
  for (const r of inTimeOrder(rows)) {
    const k = keys.get(r.key) ?? { key: r.key, rows: 0, subjects: new Set() };
    k.ttl = r.ttl;
    k.unit = r.unit;
    k.rows++;
    k.subjects.add(r.subject);
    keys.set(r.key, k);
  }
  return keys;
}

// The current reading of every subject: its latest row per key, by time.
export function currentFacts(rows) {
  const subjects = new Map();
  for (const r of inTimeOrder(rows)) {
    const s = subjects.get(r.subject) ?? subjects.set(r.subject, new Map()).get(r.subject);
    s.set(r.key, r);
  }
  return subjects;
}

// A fact expires at `at + ttl`; `never` does not.
export const isExpired = (row, now) => Number.isFinite(row.ttlMs) && row.atMs + row.ttlMs <= now;

// Split the current readings into the ones still trusted and the ones due a re-read.
export function factsStatus(rows, now) {
  const current = [];
  const expired = [];
  for (const [, keys] of currentFacts(rows)) for (const [, r] of keys) (isExpired(r, now) ? expired : current).push(r);
  return { current, expired };
}

// Which way the last numeric readings of one subject's key moved ('up' / 'down' /
// 'flat'), with the readings it is read from (up to the last five); null with fewer
// than two numbers. Pass the rows in time order (inTimeOrder).
export function direction(rows) {
  const nums = rows.map((r) => numeric(r.value)).filter((v) => v != null);
  if (nums.length < 2) return null;
  const [prev, last] = nums.slice(-2);
  return { way: last > prev ? 'up' : last < prev ? 'down' : 'flat', values: nums.slice(-5) };
}

export function ago(ms) {
  if (!(ms > 0)) return 'just now';
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

const ARROW = { up: '↑', down: '↓', flat: '→' };
export const describeDirection = (d) => `${ARROW[d.way]} ${d.way} · ${d.values.join(' → ')}`;

const oneLine = (s) => String(s ?? '').replace(/\s*\r?\n\s*/g, ' ⏎ ').trim();
const valueWithUnit = (r) => (r.unit ? `${r.value} ${r.unit}` : r.value);

// One fact as a line: the value, its age, its TTL, and (when stale) how long it has
// been due; the note follows. `cite`: the fact is named by its citation (subject#key),
// ready to paste into the next read; `brief`: no author or note, for a list of
// neighbours to follow.
export function factLine(r, now, { subject = false, cite = false, brief = false } = {}) {
  const exp = isExpired(r, now) ? ` · ⚠ expired ${ago(now - (r.atMs + r.ttlMs))}` : '';
  const name = cite ? `\`${r.subject}#${r.key}\`` : `${subject ? `${r.subject} · ` : ''}\`${r.key}\``;
  const head = `${name} = ${valueWithUnit(r)} · ${ago(now - r.atMs)} · ttl ${r.ttl}${exp}`;
  if (brief) return head;
  const who = r.by ? ` — ${r.by}` : '';
  return r.note ? `${head}${who}: ${oneLine(r.note)}` : `${head}${who}`;
}

// --- the views -----------------------------------------------------------------------

// The one line BOARD.md carries when the board has a facts file — or, when the file
// is there but cannot be read, says so (`unreadable`: the system's code).
export const boardFactsLine = ({ current, expired, unreadable }) => (unreadable
  ? `> facts: ⚠ data/${FACTS_FILE} could not be read (${unreadable}) — \`kanbento lint\` reports it`
  : `> facts: ${current} current · ${expired} expired → [FACTS.md](FACTS.md)`);

// FACTS.md (and the board-wide listing): the expired facts as due (what to act on),
// the keys in use with their TTL, unit and row count (what to reuse), then every
// current fact by subject, and where the raw rows are. Pure — pass `now`. `cited`
// (the CLI listing only, never FACTS.md): { byKey, keys, total, broken } — citations
// counted from the documents, as a column of the keys table and a closing line.
export function renderFacts(facts, manifest, { now = Date.now(), csv = { label: 'data/facts.csv', href: '../data/facts.csv' }, cited = null } = {}) {
  const board = manifest?.board ?? {};
  const { current, expired } = factsStatus(facts.rows, now);
  const keys = keyLedger(facts.rows);
  const subjects = new Set([...current, ...expired].map((r) => r.subject));
  const out = [`# ${board.name ?? board.id ?? 'board'} · facts`, ''];
  out.push(`> ${current.length} current · ${expired.length} expired · ${subjects.size} subject(s) · ${keys.size} key(s) · ${facts.rows.length} row(s) · ${new Date(now).toISOString().slice(0, 16)}Z · read-only, do not edit. Back to [BOARD.md](BOARD.md).`, '');
  out.push(`Raw rows: [\`${csv.label}\`](${csv.href}) — one row per observation, append-only; a correction is a later row. Record one with \`kanbento fact <subject> key=value\`.`, '');
  if (facts.malformed.length || facts.headerProblem) {
    const n = facts.malformed.length + (facts.headerProblem ? 1 : 0);
    out.push(`⚠ ${n} malformed row(s) skipped — \`kanbento lint\` lists them.`, '');
  }

  out.push('## Expired — due a re-read', '');
  if (!expired.length) out.push('- _(none)_');
  // Longest overdue first: the stalest reading is the first to re-read.
  for (const r of expired.sort((a, b) => (a.atMs + a.ttlMs) - (b.atMs + b.ttlMs))) out.push(`- ${factLine(r, now, { subject: true })}`);
  out.push('');

  out.push('## Keys in use', '');
  out.push(`| key | ttl | unit | rows | subjects |${cited ? ' cited |' : ''}`, `|---|---|---|---|---|${cited ? '---|' : ''}`);
  for (const k of [...keys.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    out.push(`| \`${k.key}\` | ${k.ttl} | ${k.unit || '—'} | ${k.rows} | ${k.subjects.size} |${cited ? ` ${cited.byKey.get(k.key) ?? 0} |` : ''}`);
  }
  out.push('');

  out.push('## Current, by subject', '');
  const bySubject = new Map();
  for (const r of current) (bySubject.get(r.subject) ?? bySubject.set(r.subject, []).get(r.subject)).push(r);
  if (!bySubject.size) out.push('- _(none — every reading has expired, or none is recorded)_', '');
  for (const s of [...bySubject.keys()].sort()) {
    out.push(`### ${s}`);
    for (const r of bySubject.get(s).sort((a, b) => a.key.localeCompare(b.key))) out.push(`- ${factLine(r, now)}`);
    out.push('');
  }
  if (cited) {
    const broken = cited.broken ? `, and ${cited.broken} that ${cited.broken === 1 ? 'finds' : 'find'} no fact (\`kanbento lint\` lists ${cited.broken === 1 ? 'it' : 'them'})` : '';
    out.push(`> citations: ${cited.keys} of ${keys.size} key(s) cited at least once · ${cited.total} citation(s) in total${broken} — counted by reading every card and record document now`, '');
  }
  return out.join('\n').replace(/\n+$/, '\n');
}

// --- lint ----------------------------------------------------------------------------

// Advisory findings for the facts file: one per malformed row, never stopping at the
// first, never throwing. [] when the board has no facts file.
export function lintFacts(dir) {
  let facts;
  try {
    facts = loadFacts(dir);
  } catch (e) {
    return [{ kind: 'fact', ref: FACTS_FILE, message: e.message }];
  }
  if (!facts) return [];
  const out = [];
  if (facts.headerProblem) out.push({ kind: 'fact', ref: `${FACTS_FILE}:${facts.headerLine}`, message: facts.headerProblem });
  for (const m of facts.malformed) out.push({ kind: 'fact', ref: `${FACTS_FILE}:${m.line}`, message: m.problems.join('; ') });
  // A subject with `#` cannot be cited (subject#key); `fact` refuses one at write.
  for (const r of facts.rows) {
    if (r.subject.includes('#')) out.push({ kind: 'fact', ref: `${FACTS_FILE}:${r.line}`, message: `subject "${r.subject}" contains "#" — a citation (subject#key) cannot name it; record its facts under a subject without "#"` });
  }
  return out;
}

// --- writing -------------------------------------------------------------------------

// Nearest keys in use to `key` (edit distance, shared segments first), for a refusal.
export function nearestKeys(key, keys, n = 5) {
  const segs = new Set(key.split('.'));
  return [...keys]
    .map((k) => ({ k, d: editDistance(key, k) - (k.split('.').some((s) => segs.has(s)) ? 2 : 0) }))
    .sort((a, b) => a.d - b.d || a.k.localeCompare(b.k))
    .slice(0, n)
    .map((x) => x.k);
}

// A key with its separators dropped: `pool.depth`, `pool_depth` and `pooldepth` are
// one key spelled three ways.
const squash = (key) => key.replace(/[._]/g, '');

// The key in use that `key` is a respelling of (equal once separators are ignored),
// or undefined.
export const sameKeySpelledDifferently = (key, keys) => [...keys].find((k) => k !== key && squash(k) === squash(key));

// Keys in use close enough to `key` to be the same thing under a new name, for the
// warning a new key gets: the same key once separators are ignored, or the same
// segments (split at . and _) but one, and that one respelled — within three letters
// added or dropped (a changed letter is two), at least three letters kept, and not
// just a different number. Keys
// of one family (a whole segment changed, a segment added, a number changed) are not
// close, and a long key is held to the same test as a short one.
export function nearKeys(key, keys) {
  const a = key.split(/[._]/);
  return [...keys].filter((k) => {
    if (k === key) return false;
    if (squash(k) === squash(key)) return true;
    const b = k.split(/[._]/);
    if (a.length !== b.length) return false;
    const differ = a.map((s, i) => [s, b[i]]).filter(([s, t]) => s !== t);
    return differ.length === 1 && respelled(...differ[0]);
  }).sort();
}

// Two segments that read as one word spelled two ways: at most three letters added
// or dropped between them, at least three letters kept (so a short segment swapped
// for another word — dx/dy, cpu/gpu, mb/gb — is a sibling, not a respelling), and
// more than their digits apart.
const respelled = (s, t) => {
  const kept = commonLetters(s, t);
  return s.replace(/\d/g, '') !== t.replace(/\d/g, '') && kept >= 3 && s.length + t.length - 2 * kept <= 3;
};

// How many letters two strings share in the same order (the longest common
// subsequence; the shared letters need not be adjacent).
function commonLetters(a, b) {
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(prev[j], prev[j - 1]);
      diag = up;
    }
  }
  return prev[b.length];
}

export function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

// Turn `key=value` pairs into rows, checked against the keys already in the file:
// the key's spelling, whether it is known (or marked new), and its TTL — given, or
// inherited from the key's latest row; the first row of a key must give one. Unit
// inherits the same way. A new key that is a key in use spelled differently is
// refused even under --new. Throws on the first refusal, before anything is written.
export function planFacts(pairs, { subject, rows, ttl, unit, isNew = false, note = '', by = '', at }) {
  if (!pairs.length) throw new Error('fact: no key=value pairs to record');
  const bad = ttl != null && ttlProblem(ttl);
  if (bad === 'ceiling') throw new Error(`fact: --ttl "${ttl}" is longer than ${TTL_CEILING}, the ceiling — for a reading that cannot go stale, --ttl never`);
  if (bad) throw new Error(`fact: --ttl "${ttl}" is not a TTL — <n>h, <n>d, <n>w, or never (how long the reading can be trusted before it is read again)`);
  const ledger = keyLedger(rows);
  const inCall = new Set(); // keys earlier in this call: two spellings of one new key are caught too
  return pairs.map((pair) => {
    const eq = pair.indexOf('=');
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!KEY_RE.test(key)) {
      // Prefer a spelling already in use: `pool-depth` / `pool_depth` → `pool.depth` when that key exists.
      const dotted = suggestKey(key.replace(/[-_\s/]+/g, '.'));
      const s = dotted && ledger.has(dotted) ? dotted : suggestKey(key);
      throw new Error(`fact: key "${key}" is not dotted lowercase (each segment starting with a letter, e.g. pool.depth)${s ? ` — did you mean "${s}"?` : ''}`);
    }
    if (!value.trim()) throw new Error(`fact: ${key} has no value — expected ${key}=<value>`);
    const known = ledger.get(key);
    const same = !known && sameKeySpelledDifferently(key, [...ledger.keys(), ...inCall]);
    inCall.add(key);
    if (same) throw new Error(`fact: "${key}" is the key "${same}" spelled differently (the same once . and _ are ignored) — record it as ${same}=${value}`);
    if (!known && !isNew) {
      const near = nearestKeys(key, ledger.keys());
      throw new Error(`fact: no key "${key}" in use yet — reuse one${near.length ? ` (nearest: ${near.join(', ')})` : ' (none recorded yet)'}, or pass --new to declare it`);
    }
    const rowTtl = ttl != null ? String(ttl).trim().toLowerCase() : known?.ttl;
    if (!rowTtl) throw new Error(`fact: ${key} is a new key — its first row must say how long it can be trusted: --ttl <n>h|<n>d|<n>w|never`);
    return { at, subject, key, value, unit: unit != null ? unit : known?.unit ?? '', ttl: rowTtl, by, note };
  });
}

// Append rows to the facts file in one write, so rows from two writers never
// interleave. A new file is created whole (header + rows) and linked into place, so
// two first writers cannot both write a header; a hand-edited file with no final
// newline gets one first, so two rows are never glued together.
export function appendFacts(path, rows) {
  const body = rows.map((r) => csvRow(FACT_COLUMNS.map((c) => r[c]))).join('');
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) {
    const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, csvRow(FACT_COLUMNS) + body, 'utf8');
    try {
      linkSync(tmp, path);
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') {
        // No hard links on this filesystem: create-exclusive instead.
        try { appendFileSync(path, csvRow(FACT_COLUMNS) + body, { encoding: 'utf8', flag: 'ax' }); return; } catch (e2) { if (e2.code !== 'EEXIST') throw e2; }
      }
    } finally {
      try { unlinkSync(tmp); } catch { /* gone already */ }
    }
  }
  const end = lastByte(path);
  const lead = end == null ? csvRow(FACT_COLUMNS) : end === 10 ? '' : '\n'; // an emptied file gets its header back
  appendFileSync(path, lead + body, 'utf8');
}

// The file's last byte, or null when it is empty.
function lastByte(path) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (!size) return null;
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0];
  } finally {
    closeSync(fd);
  }
}
