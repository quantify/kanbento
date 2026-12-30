# @kanbento/tui

`kanbento tui` — the board in a terminal, for humans: a column per stage with the
selected card's brief, a card view (Overview with checklists, links and summary;
the bound doc rendered as markdown; the card's history), and a link picker.

It is a companion to [kanbento](https://kanbento.dev), installed on its own so the
core stays free of UI dependencies:

    npm install -g kanbento @kanbento/tui
    kanbento tui            # the board
    kanbento tui fix-login  # straight into a card (handle, slug or id prefix)

## Runtime

The renderer ([OpenTUI](https://github.com/sst/opentui)) is native code reached
through FFI. `kanbento tui` starts it under [Bun](https://bun.sh) ≥ 1.3.14 when
Bun is installed, else under Node ≥ 26.4 with `--experimental-ffi`, and otherwise
says which runtime it needs.

## Keys

| where | keys |
|-------|------|
| board | ←→ stage · ↑↓ card · Enter open · r refresh · q quit |
| card  | ←→ / Tab / 1-3 tabs · ↑↓ PgUp PgDn scroll · o links · r reload · Esc back |
| links | ↑↓ move · Enter or 1-9 open · Esc close |

Read-only: it reads the board through the kanbento CLI (`sql --json`, `card`,
`brief`) and never writes. A card named in the text opens through the board's own
resolution — `card`'s `link`, which follows `linkScheme` in `~/.kanbento/config.json`;
a record opens its file. Terminals that support OSC 8 hyperlinks make links
clickable in place; the link picker opens them anywhere.
