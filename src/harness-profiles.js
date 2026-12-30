import { detect } from 'ai-agent-detect';

// Per-harness sandbox profiles — DATA, not logic. What each harness binary itself
// needs inside the `do --exec` sandbox just to boot and think: its own config dir
// writable, its API reachable. Keyed by the basename of the runner template's first
// token (`claude -p …` → `claude`). An unknown harness simply has no row — the
// caller warns and proceeds with the floor + the procedure's declared grants.
//
// Shape per row: { write: [paths], read: [paths], network: [domains], env: [keys] }
// — the paths/domains merge into the srt config by deriveSandboxConfig; `env` is
// the ALLOWLIST of process.env keys the harness SESSION carries (its own API
// credential), consumed by harnessEnv (runnercmd.js). `~` expansion is srt's own
// (its path fields accept ~-prefixed globs).
//
// The claude row was verified empirically 2026-07-14 (procedure-runner@bce35f33):
// a full `claude -p` session runs sandboxed with exactly these grants.
//
// The grok row (Grok Build 1.0.13, probed 2026-09-16): fs + env from the CLI's
// documented layout (`~/.grok` holds config.toml, auth.json, sessions/; GROK_HOME
// relocates it; XAI_API_KEY is the headless credential); the API host from the
// session's own debug log — cli-chat-proxy.grok.com (NOT api.x.ai, the raw API;
// the CLI goes through its proxy host), plus *.x.ai for auth. Under srt the grok
// session BOOTS with these grants (config, roles, session index all load); the
// network leg is NOT yet verified end-to-end — the probing session's srt proxy had
// no egress at all (curl through it timed out for the claude row too), so it was
// unverifiable there. Re-probe from a plain shell: `kanbento do <p> --exec "grok -p"`.
export const HARNESS_PROFILES = {
  claude: {
    write: ['~/.claude', '~/.claude.json', '/tmp'],
    read: ['~'],
    network: ['*.anthropic.com', 'api.anthropic.com', 'sentry.io', '*.sentry.io'],
    // The session's own credential — the only secret it legitimately needs. Every
    // other secret in the operator's env (GH_TOKEN, npm/cloud tokens) stays OUT:
    // the session reads UNTRUSTED procedure input and must not inherit them.
    env: ['ANTHROPIC_API_KEY'],
  },
  grok: {
    write: ['~/.grok', '/tmp'],
    read: ['~'],
    network: ['*.grok.com', 'cli-chat-proxy.grok.com', '*.x.ai', 'api.x.ai'],
    env: ['XAI_API_KEY', 'GROK_HOME'],
  },
};

// Per-harness TOOL-GRANT grammar — how a harness's own CLI accepts a scoped
// permission grant, so the record's declared `runner.tools` (a list of rules)
// flows to EACH harness as least-privilege scoping, not just claude. DATA, not
// logic: the renderer (renderToolGrant, runnercmd.js) expands `{tools}` per the
// resolved harness's row.
//
// Kept SEPARATE from HARNESS_PROFILES on purpose. A profile row asserts an
// empirically-verified SANDBOX boot grant (its own config dir, its API host); a
// tool-grammar row is just the CLI's documented flag syntax, cheap to declare and
// carrying no such claim. Separating them lets grok carry a faithful grant grammar
// WITHOUT implying a sandbox profile it does not yet have (which would also silence
// the "no sandbox profile" warning in prepareSandbox).
//
// Shape per row — one of two grammars {tools} expands into:
//   { join: ',' }        one flag, value = the rules joined (claude: the template
//                        supplies `--allowedTools`, so {tools} → `A,B`)
//   { flag: '--allow' }  the flag REPEATS per rule ({tools} → `--allow A --allow B`;
//                        the flag is PART of the expansion, not the template)
// A harness with no row falls back to comma-join — the pre-existing behavior.
export const HARNESS_TOOL_GRAMMAR = {
  claude: { join: ',' },
  grok: { flag: '--allow' }, // grok 1.0.13 also takes --allowedTools as a compat alias; rules use claude's `Bash(kanbento *)` shape
  // codex: omitted until its per-tool grant flag is confirmed — falls back to
  // comma-join rather than guess a grammar.
};

// Per-harness INVOCATION rows — how each harness CLI runs headlessly. DATA, not
// logic: the one place `claude -p` (or `grok -p`) is spelled as a default. The
// ladder below resolves WHICH row applies; consumers read the row:
//   runner     the `schedule --fire` template ({prompt}/{model}/{tools}, see
//              runnercmd.js) — the prompt sits BEFORE the tools flag because
//              claude's --allowedTools is variadic and would swallow a trailing
//              positional; grok's {tools} expands to repeated --allow (grammar above)
//   judge      the gate evaluator / run invoker / sweep extractor: a one-shot
//              that reads $KANBENTO_PROMPT and answers on stdout
//   judgeFast  the same on the harness's cheap model (the name-sharpener's
//              one-liner); null → judge (grok names no small-model alias)
//   agents     ai-agent-detect names that mean "this harness is running me"
//   session    the env key holding the id of the harness session a call runs in —
//              what harnessSession stamps on every event (claude: verified
//              27 Nov 2026, new after /clear, inherited by sub-agent shells;
//              grok: seen set in every session 2026-09-16, reset behavior unchecked)
// Both rows verified live 2026-09-16 (grok 1.0.13: `-p` one-shot, exit 0,
// `--output-format json` → `.text`, `-m` for model).
export const HARNESS_INVOKE = {
  claude: {
    runner: 'claude -p {prompt} --model {model} --allowedTools {tools}',
    judge: 'claude -p "$KANBENTO_PROMPT"',
    judgeFast: 'claude -p --model haiku "$KANBENTO_PROMPT"',
    agents: ['claude-code', 'cowork'],
    session: 'CLAUDE_CODE_SESSION_ID',
  },
  grok: {
    runner: 'grok -p {prompt} --model {model} {tools}',
    judge: 'grok -p "$KANBENTO_PROMPT"',
    judgeFast: null,
    agents: ['grok'],
    session: 'GROK_SESSION_ID',
  },
};

export const DEFAULT_HARNESS = 'claude';

// Vendor tells ai-agent-detect (0.3.0) does not carry yet — its registry
// records grok as "no identity var" (probed July 2026); grok 1.0.13 sets
// GROK_AGENT=1 + GROK_SESSION_ID in every session (probed 2026-09-16). Drop this
// map once the upstream registry learns it.
const LOCAL_TELLS = {
  grok: (env) => env.GROK_AGENT === '1' || Boolean(env.GROK_SESSION_ID),
};

// Which registered harness is running this process, from env alone — null when
// none matches OR more than one does. Env cannot order nesting (a grok session
// inside Claude Code inherits AI_AGENT=claude-code and adds GROK_AGENT; the
// reverse nesting looks identical), so an ambiguous env is reported as unknown
// rather than guessed — the operator disambiguates with KANBENTO_HARNESS.
export function detectHarness(env = process.env) {
  const hits = new Set();
  for (const claim of detect({ env })?.claims ?? []) {
    for (const [name, row] of Object.entries(HARNESS_INVOKE)) if (claim.name && row.agents.includes(claim.name)) hits.add(name);
  }
  for (const [name, tell] of Object.entries(LOCAL_TELLS)) if (tell(env)) hits.add(name);
  return hits.size === 1 ? [...hits][0] : null;
}

// The harness session this process runs in — { id, harness } from the harness
// whose session key is set, or null outside any harness. Nested harnesses
// set both keys and env cannot say which is inner (see detectHarness), so two
// stand only when KANBENTO_HARNESS names one; otherwise none is guessed.
export function harnessSession(env = process.env) {
  const hits = [];
  for (const [harness, row] of Object.entries(HARNESS_INVOKE)) {
    const id = row.session && env[row.session];
    if (id) hits.push({ id, harness });
  }
  if (hits.length === 1) return hits[0];
  return hits.find((h) => h.harness === env.KANBENTO_HARNESS) ?? null;
}

// The resolution ladder: KANBENTO_HARNESS (env) > config.json `harness` >
// detection > the claude default. Returns { name, source } — the source is for
// diagnostics ("why did it pick grok?"). A named-but-unknown harness fails loud:
// silently falling to claude would run the wrong binary with the wrong grants.
export function resolveHarness({ env = process.env, config = {} } = {}) {
  const known = Object.keys(HARNESS_INVOKE);
  const check = (name, source) => {
    if (!HARNESS_INVOKE[name]) throw new Error(`unknown harness "${name}" (${source}) — known: ${known.join(', ')}`);
    return { name, source };
  };
  if (env.KANBENTO_HARNESS) return check(env.KANBENTO_HARNESS, 'env:KANBENTO_HARNESS');
  if (typeof config.harness === 'string' && config.harness) return check(config.harness, 'config:harness');
  const detected = detectHarness(env);
  if (detected) return { name: detected, source: 'detected' };
  return { name: DEFAULT_HARNESS, source: 'default' };
}

// The judge command for a harness (the gate evaluator / run invoker default);
// `fast` prefers the cheap-model form when the row has one.
export function judgeCommand(name, { fast = false } = {}) {
  const row = HARNESS_INVOKE[name] ?? HARNESS_INVOKE[DEFAULT_HARNESS];
  return (fast && row.judgeFast) || row.judge;
}
