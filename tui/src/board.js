// The TUI's one door to the board: the kanbento CLI. Every read is `sql --json`,
// `card` or `brief`; nothing here opens the store's files except a card's bound
// doc, which `card` names. `kanbento tui` starts it in the board directory with
// KANBENTO_CLI (the entrypoint that launched it) and KANBENTO_NODE (the runtime it
// ran on), so the TUI reads with the same kanbento; run on its own it uses
// `kanbento` from PATH in the current directory.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const CLI = process.env.KANBENTO_CLI && process.env.KANBENTO_NODE ? [process.env.KANBENTO_NODE, process.env.KANBENTO_CLI] : ['kanbento'];
export const BOARD_DIR = process.cwd();
const argv = (args) => [...CLI.slice(1), ...args];
const OPTS = { cwd: BOARD_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };

export const kb = (args) => execFileSync(CLI[0], argv(args), { ...OPTS, stdio: ['ignore', 'pipe', 'pipe'] });
export const kbAsync = (args) =>
  new Promise((ok, fail) => execFile(CLI[0], argv(args), OPTS, (err, out) => (err ? fail(err) : ok(out))));
export const sql = (query) => JSON.parse(kb(['sql', '--json', query]));
export const quote = (s) => String(s).replace(/'/g, "''");

// ── references ────────────────────────────────────────────────────────────────
// What a token in a card's text names, from one `sql` read: a card (by handle,
// short id or type:slug), a record (by CURIE), a file in the repo, or nothing.
// A card opens through the board's own resolution — `card <handle>`'s `link`,
// which honours linkScheme — fetched once per card and cached. A record opens
// its file: no verb gives a record's link yet (story:viewer-resolve-verb).
let names = null;
const linkCache = new Map(); // handle → url | null (null: the board has nothing to open)
const pending = new Map();

export function indexNames() {
  names = new Map();
  for (const c of sql('select handle, slug, type from cards')) {
    names.set(c.handle, { kind: 'card', handle: c.handle });
    if (c.handle.includes('@')) names.set(c.handle.split('@')[1], { kind: 'card', handle: c.handle });
    if (c.type && c.slug) names.set(`${c.type}:${c.slug}`, { kind: 'card', handle: c.handle });
  }
  for (const r of sql('select curie, path from records where curie is not null and path is not null')) {
    names.set(r.curie, { kind: 'record', url: pathToFileURL(resolvePath(BOARD_DIR, r.path)).href });
  }
}

// token → { ref, url } | null. `ref` is stable (a handle, or the URL itself);
// `url` is null for a card the board has not answered for yet.
export function resolveToken(token) {
  if (!names) return null;
  const at = token.match(/@([0-9a-f]{8})$/);
  const hit = names.get(token) ?? (at ? names.get(at[1]) : undefined);
  if (hit?.kind === 'card') return { ref: hit.handle, url: linkCache.get(hit.handle) ?? null };
  if (hit) return { ref: hit.url, url: hit.url };
  if (token.includes('/') && !token.includes(':') && existsSync(resolvePath(BOARD_DIR, token))) {
    const url = pathToFileURL(resolvePath(BOARD_DIR, token)).href;
    return { ref: url, url };
  }
  return null;
}

const isUrl = (ref) => /^[a-z][a-z0-9+.-]*:\/\//i.test(ref) || ref.startsWith('mailto:');

// Ask the board for the links of these card handles, a few at a time; resolves to
// true when any answer was new (the caller re-renders).
const AT_ONCE = 4;
export async function fetchLinks(refs) {
  const todo = [...new Set(refs)].filter((r) => !isUrl(r) && !linkCache.has(r));
  if (!todo.length) return false;
  const ask = (h) => {
    if (!pending.has(h)) {
      pending.set(h, kbAsync(['card', '--path', 'link', '--', h])
        .then((out) => linkCache.set(h, out.trim() || null), () => linkCache.set(h, null))
        .finally(() => pending.delete(h)));
    }
    return pending.get(h);
  };
  const queue = [...todo];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
    while (queue.length) await ask(queue.shift());
  }));
  return true;
}

// The URL a reference opens: itself when it is one, else the card's board link.
export function urlFor(ref) {
  if (isUrl(ref)) return ref;
  if (!linkCache.has(ref)) {
    try { linkCache.set(ref, kb(['card', '--path', 'link', '--', ref]).trim() || null); } catch { linkCache.set(ref, null); }
  }
  return linkCache.get(ref);
}

// Open a URL with the OS's handler; reports a failure through `done(err)`.
export function openUrl(url, done) {
  const target = url.startsWith('file://') ? fileURLToPath(url) : url;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [target]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] // no shell: & and | stay in the URL
      : ['xdg-open', [target]];
  execFile(cmd, args, (err) => done(err));
}
