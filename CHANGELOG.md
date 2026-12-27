# Changelog

## 0.8.0 — 2026-12-27

- **Helix comes back when VS Code restarts.** Closing or reloading the window, or quitting VS Code, with Helix open used to leave nothing behind: the tabs that had gone into Helix were not restored. Now the next start of that workspace reopens Helix with the files it had. If you were in the VS Code editor when it closed, nothing changes: VS Code restores its own tabs and Helix stays closed.
- **`Cmd+Q` while Helix is open (macOS)** leaves Helix first and then quits VS Code: every buffer comes back as a tab, unsaved changes included, VS Code keeps them across the quit, and the next start sends them back into Helix. Files opened from inside Helix and changes never written with `:w` survive. Also available as **Helix Toggle: Quit VS Code from Helix**. If Helix cannot be left, the usual warning shows and VS Code stays open.
- Any other way of closing (menu, Dock, Reload Window, a crash) reopens the files the extension had handed to Helix, with the text that had entered unsaved. What was opened or edited inside Helix since its last `:w` cannot be known there and is not restored; a notification says so.

## 0.7.0 — 2026-12-17

- README: shortened to what you need to install and use the extension. The full details (unsaved work, keyboard, requirements and limits, security) and the local development and testing steps moved to `docs/ADVANCED.md` on GitHub.
- The extension is no longer marked as Preview on the Marketplace.

## 0.6.2 — 2026-12-17

- Leaving Helix no longer gets stuck when a large file is open. Before, every buffer's text was read and handed to VS Code, which refuses files above 50 MB: the toggle did nothing for several seconds and then warned that a file had to be saved, even without changes. Now Helix first closes the buffers that have no changes (`:buffer-close-all`, which writes nothing), those files come back opened by their path whatever their size, and only modified buffers carry their text. A 900 MB file comes back in under two seconds. Nothing is written to disk, so Git sees no changes, and mtime and permissions stay as they were.
- A large file with changes in Helix still cannot come back unsaved. The warning now names it.
- Pressing the toggle while a switch is under way says so in the status bar instead of doing nothing.
- The warning's "Save and Exit" text now says that `:wqa` only writes buffers that have changes.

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
