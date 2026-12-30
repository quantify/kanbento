// `kanbento tui` — the launcher for the terminal board, a companion package
// (@kanbento/tui) that the core never depends on: agents need no TTY app, so its
// UI dependencies ride with it alone. The verb finds the package, picks a runtime
// its renderer can run on, and hands the terminal over to it. Everything here is
// decided from plain inputs, so each refusal is testable without a terminal.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const TUI_PACKAGE = '@kanbento/tui';
// OpenTUI's renderer is native code reached through FFI: Bun has it; Node has it
// from 26.4, behind --experimental-ffi.
export const MIN_BUN = [1, 3, 14];
export const MIN_NODE = [26, 4, 0];

const atLeast = (version, min) => {
  const v = String(version).replace(/^v/, '').split(/[.-]/).map(Number);
  for (let i = 0; i < min.length; i++) {
    if ((v[i] || 0) !== min[i]) return (v[i] || 0) > min[i];
  }
  return true;
};
const dotted = (v) => v.join('.');

// The package: installed where this kanbento resolves packages from (`npm install
// -g` puts both side by side), else a source checkout's sibling tui/ — { dir,
// checkout }, or null.
export function findTui({ resolveSpecifier, cliDir }) {
  try {
    return { dir: dirname(resolveSpecifier(`${TUI_PACKAGE}/package.json`)), checkout: false };
  } catch { /* not installed beside this kanbento */ }
  const sibling = join(cliDir, '..', '..', 'tui');
  try {
    if (JSON.parse(readFileSync(join(sibling, 'package.json'), 'utf8')).name === TUI_PACKAGE) return { dir: sibling, checkout: true };
  } catch { /* not a checkout */ }
  return null;
}

// The runtime to start it on: Bun if this is Bun or Bun is installed, else this
// Node when it is new enough. `bunVersion` is the installed Bun's, or null.
export function pickRuntime({ versions, execPath, bunVersion }) {
  if (versions.bun && atLeast(versions.bun, MIN_BUN)) return { cmd: execPath, args: [] };
  if (bunVersion && atLeast(bunVersion, MIN_BUN)) return { cmd: 'bun', args: [] };
  if (atLeast(versions.node, MIN_NODE)) return { cmd: execPath, args: ['--experimental-ffi'] };
  const found = [versions.bun ? `Bun ${versions.bun}` : bunVersion ? `Bun ${bunVersion}` : null, `Node ${versions.node}`].filter(Boolean).join(', ');
  return { error: `kanbento tui runs on Bun ≥ ${dotted(MIN_BUN)} (https://bun.sh) or Node ≥ ${dotted(MIN_NODE)}; found ${found}` };
}

// The whole decision: a refusal ({ error }) or the command that starts the TUI.
export function planTui({ isTTY, pkg, runtime, card }) {
  if (!isTTY) return { error: 'kanbento tui needs a terminal — run it in one, with stdin and stdout attached' };
  if (!pkg) return { error: `kanbento tui needs its package: npm install -g ${TUI_PACKAGE}` };
  const pkgDir = pkg.dir;
  // an installed package brings its dependencies; a source checkout needs them installed
  if (pkg.checkout && !existsSync(join(pkgDir, 'node_modules'))) return { error: `kanbento tui: the checkout at ${pkgDir} has no dependencies — run npm install there` };
  if (runtime.error) return { error: runtime.error };
  let main = 'src/app.js';
  try { main = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).main ?? main; } catch { /* default entry */ }
  const entry = join(pkgDir, main);
  if (!existsSync(entry)) return { error: `kanbento tui: ${TUI_PACKAGE} at ${pkgDir} has no ${main} — reinstall it` };
  return { cmd: runtime.cmd, args: [...runtime.args, entry, ...(card ? [card] : [])] };
}
