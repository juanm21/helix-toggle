import * as vscode from 'vscode';
import { BinaryResolver } from './binaryResolver';
import { HelixController } from './helixController';
import { KeyboardIsolation } from './keyboardIsolation';
import { StatusBar } from './statusBar';

let activeIsolation: KeyboardIsolation | undefined;

/**
 * Activates the Helix Toggle extension, restores any leftover crash state and
 * the Helix session the workspace was closed with, and warms up login-shell
 * environment resolution without blocking startup.
 */
export function activate(context: vscode.ExtensionContext): void {
  const binaryResolver = new BinaryResolver();
  const keyboardIsolation = new KeyboardIsolation(context);
  const statusBar = new StatusBar();
  const controller = new HelixController(
    binaryResolver,
    keyboardIsolation,
    statusBar,
    context.globalState,
    context.workspaceState
  );

  activeIsolation = keyboardIsolation;
  keyboardIsolation.setActive(false);
  // Leftover terminal settings are put right first; only then is the Helix
  // session this workspace was closed with, if any, brought back.
  void keyboardIsolation.recoverIfNeeded().then(() => controller.restoreSession());
  binaryResolver.warmUp();

  context.subscriptions.push(
    statusBar,
    controller,
    vscode.commands.registerCommand('helixToggle.toggle', () => controller.toggle()),
    vscode.commands.registerCommand('helixToggle.enter', () => controller.enter()),
    vscode.commands.registerCommand('helixToggle.enterAllTabs', () => controller.enter('all')),
    vscode.commands.registerCommand('helixToggle.exit', () => controller.exitToEditor()),
    vscode.commands.registerCommand('helixToggle.quit', () => controller.quitFromHelix()),
    vscode.commands.registerCommand('helixToggle.noop', () => undefined),
    vscode.window.onDidCloseTerminal((terminal) => controller.handleTerminalClose(terminal)),
    vscode.window.onDidChangeActiveTerminal((terminal) =>
      controller.handleActiveTerminalChange(terminal)
    ),
    vscode.window.onDidChangeActiveTextEditor((editor) =>
      controller.handleActiveEditorChange(editor)
    ),
    vscode.window.onDidChangeWindowState((state) =>
      keyboardIsolation.setWindowFocused(state.focused)
    ),
    keyboardIsolation
  );
}

/**
 * Restores any temporarily modified terminal settings before extension shutdown.
 */
export function deactivate(): Thenable<void> | undefined {
  return activeIsolation?.restoreAll();
}
