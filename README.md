<img src="assets/icon.png" alt="Helix Toggle logo" width="96" height="96">

# Helix Toggle for VS Code

Swap a VS Code tab for the **real Helix editor (`hx`)** and back with one shortcut. Your files, unsaved text, cursor and selection come along both ways. No keybinding emulation, and your Helix config is never touched.

![Helix Toggle demo — swap an unsaved VS Code tab into real hx and back with selection, edits and multiple buffers preserved](assets/demo.gif)

> **Platform status:** tested on macOS with Helix 25.07. Windows and Linux are untested; remote workspaces (SSH, WSL, Dev Containers) are not supported yet. Not affiliated with the [Helix](https://helix-editor.com/) project.

## Get started

1. Install [Helix](https://docs.helix-editor.com/install.html) (**25.07 or newer** recommended) so `hx` is on your `PATH`.
2. Install this extension.
3. Open a file and press **`Cmd+Shift+;`** (macOS) or **`Ctrl+Shift+;`** (Windows/Linux).

That's it: the tab is now Helix. Press the shortcut again to go back to VS Code with every buffer you had open in Helix.

## Usage

| To… | Do this |
| --- | --- |
| Open the current file in Helix / go back | `Cmd+Shift+;` / `Ctrl+Shift+;`, or click the Helix button in the status bar or editor title |
| Send every open tab to Helix | **Helix Toggle: Open All Tabs in Helix** (Command Palette or right-click a tab) |
| Quit Helix without reopening the file in VS Code | `:q`, `:wq` or `:qa!` inside Helix |

While Helix is open, files you open from VS Code (Explorer, Quick Open, Go to Definition…) go straight into Helix.

## Good to know

- **Nothing is saved for you** (Helix 25.07+ on macOS/Linux): unsaved text stays unsaved on both sides. On Windows or older Helix the toggle saves instead.
- **Helix comes back after a restart.** Close or reload VS Code with Helix open and the next start reopens Helix with the files it had. Quit with `Cmd+Q` (macOS) and every buffer comes back, unsaved changes included.
- **Helix has no recovery file.** Closing the Helix tab with the mouse, a crash, or closing VS Code any other way than `Cmd+Q` loses changes made in Helix since the last `:w`. Write often, or enable Helix's auto-save.
- **Keyboard:** while Helix has focus, the extension temporarily adjusts a few terminal keyboard settings in your user `settings.json` so Helix gets its shortcuts, and restores them afterwards.
- **macOS `Option` key:** turn on `helixToggle.macOptionAsAlt` to use Helix's `Alt` bindings (leave it off if your layout types `{ [ \ |` with `Option`).
- The extension is disabled in Restricted Mode (untrusted workspaces).
- Notifications are in Spanish.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `helixToggle.binaryPath` | `""` | Path to `hx`. Empty means auto-detect. |
| `helixToggle.extraArgs` | `[]` | Extra CLI arguments for `hx`. |
| `helixToggle.enterWith` | `activeTab` | `allTabs` makes the toggle send every open tab to Helix. |
| `helixToggle.saveOnExit` | `false` | Save files that come back from Helix with unsaved changes. |
| `helixToggle.macOptionAsAlt` | `false` | macOS: send `Option` as `Alt` while Helix has focus. |

## More

Full details (how unsaved work is protected, keyboard rules, requirements and limits, security) and local development steps are in the **[Advanced guide](docs/ADVANCED.md)**.

Found a bug? [Open an issue](https://github.com/juanm21/helix-toggle/issues).
