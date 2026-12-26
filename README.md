# Swarm Board

Swarm Board is a native Herdr GPUI mod that displays agent swarms and recent CLI sessions as a Kanban board inside a Herdr tab or overlay.
It ships with a read-only Antigravity (`agy`) CLI adapter and isolates harness loading behind a registry so other CLIs can be added later without changing the UI.

## Requirements

- Herdr app with mod support enabled.
- Node.js v22 or newer (for built-in `node:sqlite` support used by the `agy` collector).
- Antigravity (`agy`) CLI for reading local swarm data and running optional conversation cleanup.

## Install and update

Clone the repository into the Herdr mods directory using GitHub CLI or SSH:

```sh
gh repo clone zaherg/herdr-swarm-board ~/.config/herdr-app/mods/swarm-board
```

```sh
git clone git@github.com:zaherg/herdr-swarm-board.git ~/.config/herdr-app/mods/swarm-board
```

Update an existing installation later with:

```sh
git -C ~/.config/herdr-app/mods/swarm-board pull
```

Verify the mod loads cleanly in Herdr:

```sh
herdr-app check ~/.config/herdr-app/mods/swarm-board
```

Herdr hot-reloads changes automatically once the folder is in place.

## Open Swarm Board

- Command Palette: press `Cmd+Shift+P` and run **Swarm Board** to open it in a new tab.
- Overlay fallback: press `Cmd+Shift+P` and run **Swarm Board: Open as Overlay** to open it over the current tab.
- From any terminal:

```sh
herdr-app do tab.new --name "Swarm Board" --mod swarm-board
herdr-app do mod.open --name swarm-board
```

To add a custom shortcut, map an unused key chord under `"global"` in `~/.config/herdr-app/keys.json`:

```json
"alt-shift-s": "mod.open:swarm-board"
```

## Views and controls

- **Board** (`1`): five columns (`Ready`, `In progress`, `Needs attention`, `In review`, `Done`) with live status counts, progress metrics, and a right-side detail drawer on card click.
- **Done filtering and cleanup**: the `Done` column defaults to `Done today` with an `All`/`Today` toggle and a non-destructive `Clear`/`Restore` control that hides or restores completed cards without deleting underlying sessions.
- **Feed** (`2`): searchable message stream from `board.jsonl` with member filter chips and on-demand Markdown rendering.
- **Crew** (`3`): roster sorted by attention and activity, with a toggle for killed members.
- **Swarm picker**: switch between a single swarm and all swarms and sessions.
- **Scope toggle**: filter to `All`, `Swarm`, or `Direct` sessions.
- **Live / Pause**: polls every 3 seconds when active and 10 seconds when idle while the Herdr window is visible.
- **Keyboard shortcuts**: `R` refreshes immediately, and `Escape` cancels a pending kill confirmation or closes open popovers and the detail drawer.
- **Detail drawer**: shows timestamps, workspace folder, terminal match status, brief/prompt text, recent board posts, and quick actions (`Open`, `Split`, `Copy ID`, `Feed`, `Kill` / `Kill swarm`).
- **Timestamps**: cards, Crew rows, and swarm picker entries show local date and time stamps, with full timestamps in tooltips and the detail drawer.
- **Kill controls**: `Needs attention` cards, `Crew` rows, the detail drawer, and the header (when a specific swarm is selected) provide a two-click inline **Kill** / **Kill swarm** confirmation. For `agy`, killing stops any exact-matched live Herdr terminal and deletes the saved conversation(s) via `agy conversations clean --yes`.

## Architecture and adding another harness

Swarm Board separates data collection from UI rendering:

- `collectors/`: read-only scripts that inspect harness storage and emit normalized JSON.
- `harnesses/types.js`: shared `HarnessSnapshot`, `BoardCard`, `SwarmSummary`, `BoardMessage`, and `HarnessAdapter` contracts plus formatting and metric helpers.
- `harnesses/agy.js`: Antigravity CLI adapter wrapping `collectors/agy-collect.mjs`, live Herdr terminal reconciliation, and cleanup commands.
- `harnesses/registry.js`: adapter registry and versioned snapshot cache shared across open copies of the mod.
- `ui/`: GPUI components (`components.js`) and theme derivation (`theme.js`).
- `main.js`: root `View` managing state, polling, keyboard handling, and action callbacks.

To add another harness:

1. Create a collector script in `collectors/` (or fetch directly) that returns read-only swarm, card, and message data without touching credentials.
2. Create an adapter in `harnesses/<name>.js` implementing the `HarnessAdapter` shape documented in `harnesses/types.js`:
   - `id`: unique lowercase identifier (for example `"claude"` or `"codex"`).
   - `label`: short UI label.
   - `icon`: icon path relative to `~/.config/herdr-app`.
   - `description`: brief subtitle shown in the harness menu.
   - `collect(opts)`: returns a `HarnessSnapshot` (`{ harness, collectedAt, source, swarms, cards, messages }`).
   - `openInHerdr(card)`: focuses the live pane/terminal or opens a new tab resuming the session.
   - `splitInHerdr(card)`: opens a split pane beside the current view to resume the session.
   - `killCard(card)` (optional): kills an exact-matched live terminal or removes a single saved conversation.
   - `killSwarm(swarm, cards)` (optional): kills exact-matched live terminals and removes every saved conversation belonging to a swarm.
3. Import the adapter and append it to `HARNESSES` in `harnesses/registry.js`.

## Security and privacy

- The `agy` collector is strictly read-only and never reads OAuth tokens, daemon credentials, or secret config files.
- All file reads under `brain/` enforce `realpathSync` prefix containment and reject path traversal and escaping symlinks.
- Markdown views (`TextView.markdown`) run with `.raw_html(false)` so untrusted HTML tags render as literal text.
- Terminal termination (`terminal.kill`) runs only when a Herdr terminal matches the card's exact `conversationId` parsed from its launch arguments, never on a folder-name fallback match.

## Verification

```sh
node --test ~/.config/herdr-app/mods/swarm-board/tests/agy-collect.test.mjs
herdr-app check ~/.config/herdr-app/mods/swarm-board
```
