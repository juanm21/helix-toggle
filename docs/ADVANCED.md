# Helix Toggle — Advanced guide

Everything the [README](../README.md) leaves out: exactly how the toggle behaves, how unsaved work is protected, what it changes in your keyboard settings, its requirements and limits, and how to build and test the extension locally.

- [Features in detail](#features-in-detail)
- [Saving and unsaved work](#saving-and-unsaved-work)
- [Keyboard](#keyboard)
- [Settings](#settings)
- [Requirements and limits](#requirements-and-limits)
- [Security notes](#security-notes)
- [Local development and testing](#local-development-and-testing)

## Features in detail

- **Toggle (`Cmd+Shift+;` on macOS, `Ctrl+Shift+;` on Windows/Linux)**
  - Entering: the active file's VS Code tab is replaced by a Helix terminal tab, and Helix opens it at the same line and column with the same primary selection. Unsaved changes come along unsaved: nothing is written to disk. An untitled document goes into a new Helix scratch buffer with its text (where unsaved text cannot be carried, it asks for a name first).
  - Leaving: press the toggle again, or click the status bar or title bar button. **Every buffer open in Helix comes back as a VS Code tab**, the one you were on focused at the same cursor and primary selection. Buffers with unsaved changes come back unsaved, with the same text.
- **All tabs at once.** **Helix Toggle: Open All Tabs in Helix** (Command Palette, or right-click any tab) sends every open file and untitled tab to Helix, from every editor group: files in tab order, each at its cursor when an editor shows it, the active tab focused with its selection. Unsaved text and untitled documents go along unsaved; empty untitled tabs are just closed. Set `helixToggle.enterWith` to `allTabs` to make the toggle do this every time. Run while Helix is open, it sends the tabs still open in VS Code and returns to the buffer you were on. Helix has a single buffer list, so on the way back every tab returns to one editor group. Tabs that cannot go stay in VS Code with a notice: files inside `.git/`, paths that cannot be typed into Helix's prompt, and unsaved text where it cannot be carried (see Limits).
- **The switch happens out of sight.** Helix starts, loads the text and receives the selection in a hidden terminal, and its tab only appears once it is ready. On the way back the VS Code editor is shown first and the buffers are collected behind it. The status bar shows a spinner meanwhile.
- **Keyboard handed to Helix** while the Helix tab has focus: `Ctrl+*` keys, function keys and chord prefixes go to Helix instead of VS Code. Copy/paste and the toggle keep working. See [Keyboard](#keyboard) for the exact rules and their limits.
- **Files opened from VS Code land in Helix.** While Helix is open, any file tab that becomes active (Explorer, Quick Open, Go to Definition...) is sent to the running Helix session with `:open` and its VS Code tab is closed. A tab with unsaved changes takes them along, unsaved. An untitled tab with text goes into a new scratch buffer; an empty one is left alone, since you are about to type into it. Left alone too: files inside `.git/` (such as `COMMIT_EDITMSG`), diff editors and other non-file documents.
- **The tab says what it holds.** The Helix tab is titled after what VS Code has handed to Helix: `Helix - <file name>` for one file, `Helix - Untitled` for one untitled document, `Helix - <n> files` for more than one. Buffers opened or closed inside Helix (`:open`, `:bc`, pickers) are not visible to the extension and do not change the title. Without anything handed over it is just `Helix`.
- **Closing Helix yourself** (`:q`, `:wq`, `:qa!`) closes the tab and returns to VS Code without reopening the file.
- **Helix comes back when VS Code restarts.** If the window closes or reloads while Helix is open, the next start of that workspace reopens Helix by itself. If you were back in the VS Code editor, VS Code restores its tabs as usual and Helix stays closed.
  - **`Cmd+Q` while Helix is open (macOS)** leaves Helix first, the same way the toggle does, and only then quits VS Code: every buffer becomes a VS Code tab, unsaved changes included, and VS Code keeps those across a quit as it does for any tab (`files.hotExit`). On the next start those tabs go back into Helix, so files opened from inside Helix and changes that were never written are all there. If Helix cannot be left (it does not answer, a buffer cannot be brought back), the usual warning shows and VS Code stays open. With `window.confirmBeforeClose` set to `keyboardOnly`, the question is asked before Helix is left. **Helix Toggle: Quit VS Code from Helix** in the Command Palette does the same.
  - **Any other way of closing** (the menu, the Dock, closing or reloading the window, a system restart, a crash) gives Helix no chance to hand anything over. The next start reopens the files the extension had sent to Helix (on entry, with **Open All Tabs in Helix**, or opened from VS Code while Helix was open), with the text that had entered unsaved, their Language Modes, and the focus on the file the extension last put in front. Files opened from inside Helix (pickers, `:open`) are not known to the extension and do not come back, and neither do changes made inside Helix since its last `:w`; a notification says so.
  - The session is remembered per workspace, so every window brings back its own Helix. Files that are no longer on disk are skipped. If `hx` cannot start, the tabs are simply left open in VS Code.

## Saving and unsaved work

The toggle never saves on its own. Text that was unsaved on one side is unsaved, and identical, on the other:

- **Into Helix:** the unsaved text is loaded into the Helix buffer (which shows as modified) and read back to confirm it arrived intact. Only then is the VS Code tab closed. If that check fails, Helix is not opened and the tab stays as it was. In Helix, `u` right after entering goes back to the content on disk.
- **Back to VS Code:** every Helix buffer is opened as a tab, and Helix is quit only after VS Code holds all of them. Helix first closes the buffers that have no changes (`:buffer-close-all` without `!`, which writes nothing and keeps modified buffers open); those files come back as they are on disk, opened by their path, so a file of any size returns at once and nothing is written to it. Only the text of modified buffers is read and carried over. Before any of that is trusted, a throwaway buffer with known text is read back to prove Helix answers with whole buffers. If anything fails on the way, Helix keeps every change and reopens the files it had closed (their undo history and splits do not come back), and a warning offers "Guardar y salir": Helix then writes the buffers that have changes with `:wqa` (files without changes are not written) and you return to the file you were on.
  - A buffer for a file that does not exist yet comes back as an untitled document that already knows its path. A scratch buffer with text comes back as an untitled document; an empty one is dropped.
  - Tabs come back with the focused buffer first, followed by the rest in Helix's buffer order.
  - If a file was left with unsaved changes in a VS Code tab **and** was also modified in Helix, neither version is overwritten: Helix's version opens in a separate untitled document and a warning tells you which files are affected.
- Set `helixToggle.saveOnExit` to `true` to have VS Code save the files that come back with unsaved changes.

Limits:

- **Helix has no recovery file.** Closing the Helix tab with the mouse, or a crash of `hx`, loses what was edited inside Helix since its last `:w`. Text that was already unsaved when it entered Helix is put back in VS Code, unsaved, unless the file was written in the meantime; untitled documents that entered Helix come back as untitled documents with the text they had. Closing or reloading the window, or quitting VS Code any other way than `Cmd+Q` on macOS, while Helix is open also loses what was edited inside Helix since its last `:w`: VS Code only asks for confirmation when `hx` has child processes (a running language server). The text that had entered unsaved is put back at the next start (see "Helix comes back when VS Code restarts"). To protect yourself, write with `:w` in Helix, or enable Helix's own auto-save in `config.toml`:

  ```toml
  [editor.auto-save]
  focus-lost = true
  after-delay.enable = true
  ```
- **Where unsaved text cannot be carried**, the toggle saves instead, as it always did: the active file is saved on the way in (an untitled one asks for a name), other tabs with unsaved text or untitled documents stay in VS Code, and on the way out Helix runs `:wqa` (which fails on a scratch buffer without a name, leaving Helix open) and only the file Helix was on is reopened. This applies to Windows, to Helix older than 25.07, to a Helix `editor.shell` that cannot report buffer names (see below), and to "Salir igualmente" and "Guardar y salir". There, an explicit `"helixToggle.saveOnExit": false` makes Helix use `:qa`, which refuses to quit while buffers are unsaved.
- A file above 50 MB with changes in Helix cannot come back unsaved: VS Code does not hand files that large to extensions. Leaving is abandoned with a warning that names the file; save it in Helix with `:w`, or use "Guardar y salir". Without changes, such a file comes back like any other.
- Files that are not UTF-8 are compared as Helix decoded them; if VS Code decodes them differently they come back marked as unsaved.
- Helix reports a file under your home directory but outside its working directory as `~/...`, which is also how it would report a file inside a folder literally named `~` in the workspace. If both files exist and neither is one Helix Toggle opened itself, it cannot tell them apart and does not guess, so that one file's text never lands in the other: when that buffer is the one Helix is on, the toggle saves with `:wqa` as in the cases above; when it is another buffer, leaving is abandoned with the usual warning.

## Keyboard

### What changes in your VS Code settings

VS Code has no per-terminal keyboard option, so while the Helix tab has focus the extension temporarily rewrites these keys in your **user `settings.json`**, and restores your own values afterwards:

| Setting | Value while Helix has focus |
| --- | --- |
| `terminal.integrated.sendKeybindingsToShell` | `false` |
| `terminal.integrated.allowChords` | `false` |
| `terminal.integrated.commandsToSkipShell` | VS Code's defaults negated, except copy/paste |
| `terminal.integrated.macOptionIsMeta` | `true`, only if `helixToggle.macOptionAsAlt` is on |

Your values come back when focus moves to another terminal, when Helix is closed, about 3 seconds after the VS Code window loses focus, and at the next start after a crash. Things to know:

- User settings are shared by all VS Code windows, so terminals in other windows see the temporary values while the Helix window is focused. With Settings Sync enabled the temporary values may be uploaded for a moment.
- If `settings.json` cannot be written (read-only file, unsaved edits, syntax errors), the extension warns once and Helix will not receive every shortcut.
- To let a VS Code command through while Helix has focus, add its ID to your own `terminal.integrated.commandsToSkipShell`. Your entries are kept.

### macOS `Cmd` shortcuts

`Cmd+key` shortcuts are always handled by VS Code, not by the terminal. The extension swallows the ones most likely to disrupt an editing session: `Cmd+W`, `Cmd+Shift+W`, `Cmd+P`, `Cmd+Shift+P`, `Cmd+B`, `Cmd+S`, `Cmd+F`, `Cmd+N`, `Cmd+T`, `Cmd+K`, `Cmd+J`, `Cmd+\`, `Cmd+O`, `Cmd+G`, `Cmd+E`, `Cmd+D`, `Cmd+1`, `Cmd+2`, `Cmd+3`. `Cmd+Left` and `Cmd+Right` send Home and End to Helix.

`Cmd+Q` is handled on purpose: while Helix is open it runs **Helix Toggle: Quit VS Code from Helix**, which leaves Helix and then quits VS Code (see "Helix comes back when VS Code restarts").

Every other `Cmd` shortcut still reaches VS Code (`Cmd+I` opens terminal chat when available). Shortcuts in your own `keybindings.json`, or from keymap extensions, take priority over the ones above. To swallow another key, add this to `keybindings.json`:

```json
{
  "key": "cmd+shift+f",
  "command": "helixToggle.noop",
  "when": "helixToggle.terminalFocused && terminalEditorFocus"
}
```

### `Option` / `Alt` on macOS

By default macOS terminals use `Option` to type characters, so Helix's `Alt+*` bindings (`Alt+;`, `Alt+.`, `Alt+o`...) do not arrive. Turn on `helixToggle.macOptionAsAlt` to send `Option` as `Alt` while Helix has focus. Leave it off if your layout needs `Option` to type `{ [ \ |` (Spanish and other ISO layouts).

### The toggle shortcut

`Cmd+Shift+;` / `Ctrl+Shift+;` replaces VS Code's default "Focus Breadcrumbs" shortcut. Rebind `helixToggle.toggle` in Keyboard Shortcuts if you prefer another key. Avoid `Cmd+;` / `Ctrl+;`: it is the prefix of all the Testing shortcuts.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `helixToggle.binaryPath` | `""` | Path to `hx`. Empty means auto-detect from `PATH`, Nix, Homebrew and Cargo. Machine-scoped: a workspace cannot override it. |
| `helixToggle.extraArgs` | `[]` | Extra CLI arguments for `hx`. Machine-scoped. |
| `helixToggle.enterWith` | `activeTab` | What the toggle sends to Helix: only the active tab, or `allTabs` (every open file and untitled tab, in tab order, with the active one focused). |
| `helixToggle.saveOnExit` | `false` | Save the files that come back from Helix with unsaved changes. See [Saving and unsaved work](#saving-and-unsaved-work). |
| `helixToggle.macOptionAsAlt` | `false` | macOS: send `Option` as `Alt` while Helix has focus. |

## Requirements and limits

- [Helix (`hx`)](https://helix-editor.com/) installed.
- **Helix 25.07 or newer** to carry unsaved text, to bring every buffer back, and to return to the file and cursor you ended on. It relies on `:pipe`, `:pipe-to`, `:echo`, `%sh{}`, pasting into the `:` prompt, and the `%{buffer_name}`, `%{cursor_line}`, `%{cursor_column}`, `%{selection_line_start}`, `%{selection_line_end}` variables. Older versions save instead and return to the last file the extension itself opened, at the position it had when it was opened.
- **Helix `editor.shell`** must be a POSIX shell that reports its own command line: `bash`, `zsh`, or an `sh` that is bash (as on macOS). With `dash` on macOS unsaved text still goes into Helix, but on the way back the toggle saves and returns to the last file the extension opened; on Linux `dash` relies on `/proc`, which is untested. Other shells (`fish`, `nu`, `pwsh`) are untested: a file with unsaved changes may be refused entry (it stays in VS Code), and if the exit handshake gets no answer the extension asks before quitting.
- **Default Helix keys are assumed** for `:`, `Esc`, `%`, `u`, `v`, `gg`, `gh`, `l` and `Alt+;`, because the extension types them into Helix. If `:` does not open command mode, the toggle stops after its first command, warns you, and offers "Salir igualmente"; undo any stray text with `u`. With `%` remapped, unsaved text is not carried: entering with unsaved changes is refused, and leaving is abandoned with a warning that offers "Guardar y salir", both without losing anything. Selection transfer into Helix is wrong if `v`, `gg`, `gh` or `l` are remapped.
- While the toggle collects the buffers on the way back, Helix's selection in each buffer becomes the whole buffer. It only matters if that exit is abandoned and you stay in Helix.
- Only the primary selection is carried over; multiple cursors are not.
- **Extensions that type into new terminals.** Environment activators such as Python Environments send `source .../activate` to every new terminal, which Helix would read as keystrokes. The Helix terminal is created hidden, because those extensions skip hidden terminals, and revealed once Helix is ready (it is never left running out of sight: if Helix cannot be made ready it is closed). An extension that types into every terminal regardless can still interfere. Keeping the tab in its editor column this way is checked on VS Code 1.150; on much older versions it may open in the active group.
- The extension is disabled in untrusted workspaces (Restricted Mode) and in virtual workspaces.
- Runtime messages are in Spanish.

## Security notes

- File names are never executed: paths typed into Helix are escaped for its command line, and the buffer name is read back as data, never as shell code. `npm run test:hx` checks this by driving a real `hx` with hostile file names under `sh`, `bash`, `zsh` and `dash`. The same run checks that unsaved text survives the trip byte for byte and that the disk is never written.
- Text in transit and the exit state are written to a private temporary directory (files readable only by you) and deleted as soon as they are read; the directory is removed when the extension shuts down.

## Local development and testing

Requirements: Node.js and npm. `npm run install:local` also needs the `code` CLI on your `PATH`, and `npm run test:hx` needs `python3` and Helix 25.07 or newer (macOS or Linux).

### Debug in Extension Development Host (`F5`)

1. Open this repository in VS Code.
2. Run `npm install`.
3. Press `F5` to launch an Extension Development Host window with Helix Toggle loaded.

### Install locally as `.vsix`

```bash
npm run install:local
```

This runs the unit tests, type-checks, builds, packages and installs the extension with the `code` CLI; reload the VS Code window afterwards. Set `CODE_BIN` to install into another build, for example `CODE_BIN=code-insiders npm run install:local`.

To only produce the `.vsix`, run `npm install && npm run package`.

### Tests and checks

| Command | What it does |
| --- | --- |
| `npm test` | Unit tests (`test/*.test.mjs`). |
| `npm run test:hx` | Drives a real `hx` with hostile file names under each available shell (`sh`, `bash`, `zsh`, `dash`), and checks that unsaved text survives the trip byte for byte without writing to disk. |
| `npm run typecheck` | TypeScript type-check without emitting. |
| `npm run compile` / `npm run watch` | Development build into `dist/`, once or on every change. |
