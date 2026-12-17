# Changelog

## 0.6.1 — 2026-12-17

- README: added the logo and an animated demo showing the toggle in action.

## 0.6.0 — 2026-12-15

- Tabs come back from Helix in the Language Mode they had when they went in, including one set by hand (a `.txt` shown as Markdown, an untitled tab set to JSON), and after a killed Helix too. A file goes by its path. An untitled tab goes by its text, or, once edited in Helix, by its order, but only while no scratch buffer was opened or closed in Helix; otherwise it comes back as before. An untitled tab in plain text is left free for VS Code to detect its language, as before.

## 0.5.0 — 2026-12-15

- New logo. The status bar button and the editor title button show it lit while Helix is open and unlit while it is not.
- Status bar: `Helix: ON` / `Helix: OFF`.
- Notifications, tooltips and the Helix tab title are in English (`Helix - Untitled`, `Helix - <n> files`), and every user-facing text is ready for translation: notifications and the status bar through `src/messages.ts` and `l10n/bundle.l10n.<locale>.json`, settings and commands through `package.nls.json`.
- Spanish translation: VS Code in Spanish shows Helix Toggle in Spanish.

## 0.4.1 — 2026-12-14

- README: removed the maintainer's publishing steps from the Marketplace page.

## 0.4.0 — 2026-12-14

- **Renamed to Helix Toggle** (`helix-toggle`). Commands, settings and context keys moved from `helixMode.*` to `helixToggle.*`; settings saved under the old names are not read. The old `local-dev.helix-mode` build is a different extension: uninstall it first.

## 0.3.0 — 2026-12-14

- **Open All Tabs in Helix**: sends every open file and untitled tab, from every editor group, with unsaved text. `enterWith: allTabs` makes the toggle do this every time.
- Untitled documents go into Helix scratch buffers and come back as untitled documents.

## 0.2.1 — 2026-12-14

- Files under the home directory but outside the workspace come back as themselves instead of as untitled copies.

## 0.2.0 — 2026-12-14

- Unsaved text goes into Helix unsaved and comes back unsaved; nothing is written to disk by the toggle.
- Every buffer open in Helix comes back as a VS Code tab, focused buffer first, at the same cursor and selection.

## 0.1.0 — 2026-12-14

- First version: the real `hx` in a VS Code editor tab, with the keyboard handed to Helix and the file, cursor and primary selection carried across.
- Hardened against command injection through file names, data loss on exit and keyboard conflicts.
- Environment activators no longer type into the Helix terminal.
