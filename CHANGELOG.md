# Changelog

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
