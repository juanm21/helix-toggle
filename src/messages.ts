import * as vscode from 'vscode';
import type { TabTitleLabels } from './utils';

/**
 * Every text Helix Toggle shows to the user, in English: notifications, their
 * buttons, the status bar item and the Helix tab title. Output channel lines
 * are logs and stay out of here.
 *
 * Translations use VS Code's own l10n: add l10n/bundle.l10n.<locale>.json
 * (for example bundle.l10n.es.json), a JSON object mapping each English text
 * below to its translation with the `{0}` placeholders kept, and set
 * `"l10n": "./l10n"` in package.json. Texts from package.json live in
 * package.nls.json; their translations go in package.nls.<locale>.json.
 * Anything missing from a translation falls back to the English here.
 *
 * Call `vscode.l10n.t` with a literal first argument, here and only here:
 * test/l10n.test.mjs checks that every translation key matches one of them.
 */

const CONFIG_HINT = '"helixToggle.extraArgs" / "helixToggle.binaryPath"';

export const messages = {
  // Status bar
  statusOn: () => vscode.l10n.t('Helix: ON'),
  statusOff: () => vscode.l10n.t('Helix: OFF'),
  statusBusy: () => vscode.l10n.t('Helix…'),
  statusOnTooltip: (shortcut: string) =>
    vscode.l10n.t('Helix has the keyboard. Click to return to the VS Code editor (default shortcut: {0}).', shortcut),
  statusOffTooltip: (shortcut: string) =>
    vscode.l10n.t('Open the current file in Helix (default shortcut: {0}).', shortcut),
  statusBusyTooltip: () => vscode.l10n.t('Switching between Helix and VS Code…'),

  // Helix tab title: "Helix - <file>", "Helix - Untitled", "Helix - 3 files"
  tabTitleLabels: (): TabTitleLabels => ({
    untitled: messages.untitled(),
    files: (count) => vscode.l10n.t('{0} files', count),
  }),
  /** Name of an untitled document in lists and in the tab title. */
  untitled: () => vscode.l10n.t('Untitled'),

  // Entering Helix
  binaryNotFound: () =>
    vscode.l10n.t('Could not find the Helix executable ("hx") on the PATH or in Nix, Homebrew or Cargo.'),
  setBinaryPath: () => vscode.l10n.t('Set helixToggle.binaryPath'),
  editorChangedWhileStarting: () =>
    vscode.l10n.t('The editor changed while Helix was starting, so nothing was switched. Try again.'),
  helixExitedWhileStarting: (code: number | undefined) =>
    code === undefined
      ? vscode.l10n.t('Helix exited while starting. Check {0}.', CONFIG_HINT)
      : vscode.l10n.t('Helix exited with code {0} while starting. Check {1}.', code, CONFIG_HINT),
  unsavedNotHandedOver: () =>
    vscode.l10n.t(
      'The unsaved text could not be handed to Helix, so Helix was not opened. Your changes are still in VS Code. Usual causes: an unsupported Helix "editor.shell", or ":" / "%" remapped in config.toml.'
    ),
  sourceTabNotReleased: () =>
    vscode.l10n.t(
      'The unsaved VS Code tab could not be closed, so Helix was not opened. Your changes are still in VS Code.'
    ),
  unsavedNotTypedOne: (name: string) =>
    vscode.l10n.t(
      'The unsaved text of "{0}" could not be handed to Helix. The tab stays in VS Code with its changes.',
      name
    ),
  unsavedNotTypedMany: (names: string) =>
    vscode.l10n.t(
      'The unsaved text of these tabs could not be handed to Helix: {0}. They stay in VS Code with their changes.',
      names
    ),
  tabsLeftBehind: (names: string) =>
    vscode.l10n.t(
      'These tabs stayed in VS Code with their changes: {0}. Details in the "Helix Toggle" output channel.',
      names
    ),
  tabsSkipped: (count: number) =>
    count === 1
      ? vscode.l10n.t(
          'One tab stayed in VS Code: a file under .git, a path Helix cannot write, or unsaved changes this Helix version cannot receive.'
        )
      : vscode.l10n.t(
          '{0} tabs stayed in VS Code: files under .git, paths Helix cannot write, or unsaved changes this Helix version cannot receive.',
          count
        ),

  // Returning to VS Code
  conflictingChanges: (names: string) =>
    vscode.l10n.t(
      'These files already had unsaved changes in VS Code that differ from the ones in Helix: {0}. The Helix version was opened in an untitled document so neither is lost.',
      names
    ),
  saveAndExit: () => vscode.l10n.t('Save and Exit'),
  exitCaptureFailed: (saveAndExit: string) =>
    vscode.l10n.t(
      'What is open in Helix could not be brought back to VS Code without saving it, so Helix stays open and nothing was lost. Usual causes: "%" remapped in config.toml, or a buffer VS Code cannot open as text (details in the "Helix Toggle" output channel). "{0}" makes Helix save the buffers that have changes with :wqa (files without changes are not written) and returns to the file you were in.',
      saveAndExit
    ),
  exitBlockedByFile: (name: string, saveAndExit: string) =>
    vscode.l10n.t(
      'The changes "{0}" has in Helix could not be brought to VS Code (VS Code does not hand files above 50 MB to extensions, for one), so Helix stays open and nothing was lost. Save it in Helix with :w, or "{1}" makes Helix save the buffers that have changes with :wqa and returns to the file you were in.',
      name,
      saveAndExit
    ),
  exitAnyway: () => vscode.l10n.t('Exit Anyway'),
  exitNoResponse: () =>
    vscode.l10n.t(
      'Helix did not respond to the exit command, so nothing else was sent. If stray text was left in the buffer, undo it with "u". Usual causes: ":" remapped in config.toml, or an unsupported Helix "editor.shell".'
    ),

  // Helix closed some other way
  helixExitedWithCode: (code: number) =>
    vscode.l10n.t('Helix exited with code {0}. Check {1}.', code, CONFIG_HINT),
  recoveredAfterKill: (names: string) =>
    vscode.l10n.t(
      'Helix was closed without the toggle. The unsaved text these documents had when they entered Helix was recovered: {0}. Edits made inside Helix were lost.',
      names
    ),
  killTip: () =>
    vscode.l10n.t(
      'The Helix tab was closed without the toggle. Helix does not save when closed this way, so unsaved changes are lost. Use the toggle instead, or turn on "auto-save" in your Helix config.toml.'
    ),

  // Quitting VS Code from Helix, and coming back to it
  confirmQuit: () => vscode.l10n.t('Are you sure you want to quit VS Code?'),
  quit: () => vscode.l10n.t('Quit'),
  sessionRestoredWithoutHelixEdits: () =>
    vscode.l10n.t(
      'Helix is back with the files it held when the window closed. Changes made inside Helix and not written with :w were lost.'
    ),

  // Keyboard isolation
  settingsWriteFailed: () =>
    vscode.l10n.t(
      'Helix Toggle could not change the terminal settings (settings.json is read-only, has errors or has unsaved changes). Keyboard isolation may be off: some shortcuts will go to VS Code instead of Helix.'
    ),
};
