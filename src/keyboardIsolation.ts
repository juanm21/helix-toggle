import * as os from 'os';
import * as vscode from 'vscode';
import {
  KEPT_SKIP_SHELL_COMMANDS,
  OWN_SKIP_SHELL_COMMANDS,
  VSCODE_DEFAULT_SKIP_SHELL_COMMANDS,
} from './defaultSkipShellCommands';
import {
  buildIsolatedSkipShellList,
  ISOLATION_OWNER_TTL_MS,
  IsolationOwner,
  isIsolationOwnerAlive,
  looksIsolated,
} from './utils';

const BACKUP_STATE_KEY = 'helixToggle.settingsBackup';
const WORKSPACE_BACKUP_STATE_KEY = 'helixToggle.workspaceSettingsBackup';
const HEARTBEAT_MS = 60_000;
const BLUR_RESTORE_DELAY_MS = 3_000;

const BASE_SETTINGS_KEYS = ['sendKeybindingsToShell', 'allowChords', 'commandsToSkipShell'];
const MAC_OPTION_KEY = 'macOptionIsMeta';

/**
 * User-level values captured before isolation. Stored in `globalState` because
 * user settings are shared by every window; `owner` names the window that
 * currently holds them so no other window restores them underneath it.
 */
interface GlobalBackup {
  keys?: string[];
  global: Record<string, unknown>;
  owner?: IsolationOwner;
  /** Legacy (0.1.0) field: workspace values used to live here. */
  workspace?: Record<string, unknown>;
}

/** Workspace-level values, stored in `workspaceState` so they never leak into another workspace. */
interface WorkspaceBackup {
  values: Record<string, unknown>;
}

/**
 * Temporarily rewrites the terminal keybinding settings while the Helix editor
 * terminal is focused in a focused window, and puts the user's values back
 * afterwards. VS Code has no per-terminal option for this, so user settings
 * are the only lever; the bookkeeping below exists to make that safe across
 * windows, crashes and failed writes.
 */
export class KeyboardIsolation implements vscode.Disposable {
  private isIsolated = false;
  private wantsIsolation = false;
  private windowActive = vscode.window.state.focused;
  private queue: Promise<void> = Promise.resolve();
  private heartbeat: NodeJS.Timeout | undefined;
  private blurTimer: NodeJS.Timeout | undefined;
  private recheckTimer: NodeJS.Timeout | undefined;
  private warnedWriteFailure = false;

  constructor(private readonly context: vscode.ExtensionContext) {}

  /**
   * Restores any settings backup left behind by an abrupt crash or window
   * reload, unless another live window currently owns it.
   */
  public recoverIfNeeded(): Promise<void> {
    return this.enqueue(() => this.recover());
  }

  /**
   * Updates the `helixToggle.active` VS Code context key.
   */
  public setActive(active: boolean): void {
    void vscode.commands.executeCommand('setContext', 'helixToggle.active', active);
  }

  /**
   * Updates `helixToggle.terminalFocused` and applies/restores terminal keybinding
   * pass-through settings accordingly.
   */
  public setTerminalFocused(focused: boolean): Promise<void> {
    void vscode.commands.executeCommand('setContext', 'helixToggle.terminalFocused', focused);
    this.wantsIsolation = focused;
    return this.enqueue(() => this.sync());
  }

  /**
   * User settings are shared by all windows, so they are handed back shortly
   * after this window loses focus and re-applied as soon as it regains it. The
   * delay avoids rewriting `settings.json` on every quick window switch.
   */
  public setWindowFocused(focused: boolean): void {
    if (this.blurTimer) {
      clearTimeout(this.blurTimer);
      this.blurTimer = undefined;
    }
    if (focused) {
      this.windowActive = true;
      void this.enqueue(() => this.sync());
      return;
    }
    this.blurTimer = setTimeout(() => {
      this.blurTimer = undefined;
      this.windowActive = false;
      void this.enqueue(() => this.sync());
    }, BLUR_RESTORE_DELAY_MS);
  }

  /**
   * Ensures all context keys and modified settings are restored on shutdown.
   */
  public restoreAll(): Promise<void> {
    void vscode.commands.executeCommand('setContext', 'helixToggle.terminalFocused', false);
    void vscode.commands.executeCommand('setContext', 'helixToggle.active', false);
    this.wantsIsolation = false;
    return this.enqueue(() => this.sync());
  }

  public dispose(): void {
    for (const timer of [this.heartbeat, this.blurTimer, this.recheckTimer]) {
      if (timer) {
        clearTimeout(timer);
      }
    }
    this.heartbeat = undefined;
    this.blurTimer = undefined;
    this.recheckTimer = undefined;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(task).catch((err) => {
      console.warn('[helix-toggle] keyboard isolation error:', err);
    });
    return this.queue;
  }

  private sync(): Promise<void> {
    const desired = this.wantsIsolation && this.windowActive;
    if (desired === this.isIsolated) {
      return Promise.resolve();
    }
    return desired ? this.isolate() : this.release();
  }

  private self(): IsolationOwner {
    return {
      sessionId: vscode.env.sessionId,
      pid: process.pid,
      host: os.hostname(),
      at: Date.now(),
    };
  }

  private isOwnedByOtherLiveWindow(backup: GlobalBackup | undefined): boolean {
    const owner = backup?.owner;
    if (!owner || owner.sessionId === vscode.env.sessionId) {
      return false;
    }
    return isIsolationOwnerAlive(owner, os.hostname(), Date.now(), isPidAlive);
  }

  private settingsKeys(): string[] {
    const optionAsAlt =
      process.platform === 'darwin' &&
      (vscode.workspace.getConfiguration('helixToggle').get<boolean>('macOptionAsAlt') ?? false);
    return optionAsAlt ? [...BASE_SETTINGS_KEYS, MAC_OPTION_KEY] : [...BASE_SETTINGS_KEYS];
  }

  private async isolate(): Promise<void> {
    const config = vscode.workspace.getConfiguration('terminal.integrated');
    const keys = this.settingsKeys();

    let backup = this.context.globalState.get<GlobalBackup>(BACKUP_STATE_KEY);
    if (!backup) {
      // Never snapshot values that Helix Toggle itself wrote (leftovers of a
      // session that could not restore): the originals are unknown, so the
      // keys are reset to their defaults on restore instead.
      const polluted = looksIsolated(config.inspect('commandsToSkipShell')?.globalValue);
      backup = { keys: [], global: {} };
      if (polluted) {
        console.warn('[helix-toggle] terminal settings were already isolated; they will be reset on restore');
      }
      for (const key of keys) {
        backup.global[key] = polluted ? undefined : config.inspect(key)?.globalValue;
      }
      backup.keys = keys;
    } else {
      const known = new Set(backup.keys ?? BASE_SETTINGS_KEYS);
      for (const key of keys) {
        if (!known.has(key)) {
          backup.global[key] = config.inspect(key)?.globalValue;
          known.add(key);
        }
      }
      backup.keys = [...known];
    }
    backup.owner = this.self();
    await this.context.globalState.update(BACKUP_STATE_KEY, backup);

    let workspaceBackup = this.context.workspaceState.get<WorkspaceBackup>(WORKSPACE_BACKUP_STATE_KEY);
    if (!workspaceBackup) {
      const values: Record<string, unknown> = {};
      for (const key of keys) {
        const workspaceValue = config.inspect(key)?.workspaceValue;
        if (workspaceValue !== undefined && !(key === 'commandsToSkipShell' && looksIsolated(workspaceValue))) {
          values[key] = workspaceValue;
        }
      }
      if (Object.keys(values).length > 0) {
        workspaceBackup = { values };
        await this.context.workspaceState.update(WORKSPACE_BACKUP_STATE_KEY, workspaceBackup);
      }
    }

    // `commandsToSkipShell` is only evaluated by VS Code when
    // `sendKeybindingsToShell` is `false`. Negating the default skip-shell
    // commands sends their keybindings to `hx`, while the toggle, copy/paste
    // and the user's own explicit entries keep working.
    const targetValues: Record<string, unknown> = {
      sendKeybindingsToShell: false,
      allowChords: false,
      commandsToSkipShell: buildIsolatedSkipShellList(
        VSCODE_DEFAULT_SKIP_SHELL_COMMANDS,
        KEPT_SKIP_SHELL_COMMANDS,
        OWN_SKIP_SHELL_COMMANDS,
        backup.global.commandsToSkipShell
      ),
      [MAC_OPTION_KEY]: true,
    };

    let allWritten = true;
    for (const key of keys) {
      allWritten =
        (await writeSetting(config, key, targetValues[key], vscode.ConfigurationTarget.Global)) && allWritten;
      if (workspaceBackup && Object.prototype.hasOwnProperty.call(workspaceBackup.values, key)) {
        allWritten =
          (await writeSetting(config, key, targetValues[key], vscode.ConfigurationTarget.Workspace)) &&
          allWritten;
      }
    }
    if (!allWritten) {
      this.warnWriteFailure();
    }

    this.isIsolated = true;
    this.startHeartbeat();
  }

  private async release(): Promise<void> {
    this.stopHeartbeat();
    const backup = this.context.globalState.get<GlobalBackup>(BACKUP_STATE_KEY);
    if (backup && !this.isOwnedByOtherLiveWindow(backup)) {
      await this.restoreGlobal(backup);
    }
    await this.restoreWorkspace();
    this.isIsolated = false;
  }

  private async recover(): Promise<void> {
    await this.restoreWorkspace();

    const backup = this.context.globalState.get<GlobalBackup>(BACKUP_STATE_KEY);
    if (backup) {
      if (this.isOwnedByOtherLiveWindow(backup)) {
        // Another window is using the isolated settings right now. Look again
        // once its heartbeat would have gone stale, in case it crashed.
        if (!this.recheckTimer) {
          this.recheckTimer = setTimeout(() => {
            this.recheckTimer = undefined;
            if (!this.isIsolated) {
              void this.enqueue(() => this.recover());
            }
          }, ISOLATION_OWNER_TTL_MS + 5_000);
        }
        return;
      }
      await this.restoreGlobal(backup);
      return;
    }

    // No backup but our own value is in the user's settings: a previous
    // session could not restore. The originals are unknown, so reset to defaults.
    const config = vscode.workspace.getConfiguration('terminal.integrated');
    if (looksIsolated(config.inspect('commandsToSkipShell')?.globalValue)) {
      console.warn('[helix-toggle] resetting terminal settings left isolated by a previous session');
      await writeSetting(config, 'commandsToSkipShell', undefined, vscode.ConfigurationTarget.Global);
      for (const key of ['sendKeybindingsToShell', 'allowChords']) {
        if (config.inspect(key)?.globalValue === false) {
          await writeSetting(config, key, undefined, vscode.ConfigurationTarget.Global);
        }
      }
    }
  }

  private async restoreGlobal(backup: GlobalBackup): Promise<void> {
    const config = vscode.workspace.getConfiguration('terminal.integrated');
    let allWritten = true;
    for (const key of backup.keys ?? BASE_SETTINGS_KEYS) {
      allWritten =
        (await writeSetting(config, key, backup.global[key], vscode.ConfigurationTarget.Global)) && allWritten;
      if (backup.workspace && Object.prototype.hasOwnProperty.call(backup.workspace, key)) {
        await writeSetting(config, key, backup.workspace[key], vscode.ConfigurationTarget.Workspace);
      }
    }
    if (!allWritten) {
      // Keep the backup so the next activation or focus change retries.
      this.warnWriteFailure();
      return;
    }
    await this.context.globalState.update(BACKUP_STATE_KEY, undefined);
  }

  private async restoreWorkspace(): Promise<void> {
    const workspaceBackup = this.context.workspaceState.get<WorkspaceBackup>(WORKSPACE_BACKUP_STATE_KEY);
    if (!workspaceBackup) {
      return;
    }
    const config = vscode.workspace.getConfiguration('terminal.integrated');
    for (const [key, value] of Object.entries(workspaceBackup.values)) {
      await writeSetting(config, key, value, vscode.ConfigurationTarget.Workspace);
    }
    await this.context.workspaceState.update(WORKSPACE_BACKUP_STATE_KEY, undefined);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      void this.enqueue(() => this.beat());
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }

  private async beat(): Promise<void> {
    if (!this.isIsolated) {
      return;
    }
    const backup = this.context.globalState.get<GlobalBackup>(BACKUP_STATE_KEY);
    if (backup?.owner?.sessionId === vscode.env.sessionId) {
      backup.owner = this.self();
      await this.context.globalState.update(BACKUP_STATE_KEY, backup);
      return;
    }
    // Another window took the settings over or restored them: start again.
    this.stopHeartbeat();
    this.isIsolated = false;
    await this.sync();
  }

  private warnWriteFailure(): void {
    if (this.warnedWriteFailure) {
      return;
    }
    this.warnedWriteFailure = true;
    void vscode.window.showWarningMessage(
      'Helix Toggle no pudo modificar los ajustes del terminal (settings.json de solo lectura, con errores o con cambios sin guardar). El aislamiento de teclado puede no estar activo: algunos atajos irán a VS Code en vez de a Helix.'
    );
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Writes one setting unless it already holds the wanted value. Returns `false`
 * when VS Code refused the write, so the caller can tell the user instead of
 * silently pretending the isolation is in place.
 */
async function writeSetting(
  config: vscode.WorkspaceConfiguration,
  key: string,
  value: unknown,
  target: vscode.ConfigurationTarget
): Promise<boolean> {
  try {
    const inspected = config.inspect(key);
    const current =
      target === vscode.ConfigurationTarget.Global ? inspected?.globalValue : inspected?.workspaceValue;
    if (JSON.stringify(current) === JSON.stringify(value)) {
      return true;
    }
    await config.update(key, value, target);
    return true;
  } catch {
    return false;
  }
}
