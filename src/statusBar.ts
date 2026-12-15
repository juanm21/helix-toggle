import * as vscode from 'vscode';

/**
 * Status bar button indicating whether Helix is currently open and
 * providing one-click toggle access.
 */
export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly shortcutLabel: string;
  private active = false;
  private busy = false;

  constructor() {
    this.shortcutLabel = process.platform === 'darwin' ? 'Cmd+Shift+;' : 'Ctrl+Shift+;';
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    this.item.command = 'helixToggle.toggle';
    this.setActive(false);
    this.item.show();
  }

  /**
   * Updates the status bar label, tooltip, and highlight color.
   */
  public setActive(active: boolean): void {
    this.active = active;
    this.render();
  }

  /**
   * Shows a spinner while a switch between Helix and VS Code is being prepared
   * out of sight.
   */
  public setBusy(busy: boolean): void {
    this.busy = busy;
    this.render();
  }

  private render(): void {
    if (this.busy) {
      this.item.text = '$(loading~spin) Helix…';
      this.item.tooltip = 'Cambiando entre Helix y VS Code…';
      this.item.backgroundColor = this.active
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
    } else if (this.active) {
      this.item.text = '$(zap) HELIX ON';
      this.item.tooltip = `Helix controla el teclado (clic para volver al editor de VS Code; atajo por defecto: ${this.shortcutLabel})`;
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      this.item.text = '$(terminal) Helix: OFF';
      this.item.tooltip = `Abrir archivo actual en Helix (atajo por defecto: ${this.shortcutLabel})`;
      this.item.backgroundColor = undefined;
    }
  }

  public dispose(): void {
    this.item.dispose();
  }
}
