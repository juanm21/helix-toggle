import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { BinaryResolver, ResolvedHelixLaunch } from './binaryResolver';
import {
  delay,
  HelixBridge,
  isExistingFile,
  readFileIfExists,
  sendEscapes,
  unlinkSilently,
  waitForRawMode,
  waitForSettledFile,
  waitForStateFile,
} from './helixBridge';
import { KeyboardIsolation } from './keyboardIsolation';
import { messages } from './messages';
import { StatusBar } from './statusBar';
import {
  buildHelixGotoKeys,
  buildHelixOpenCommand,
  buildHelixSelectionCaptureCommand,
  buildHelixSelectionExtensionKeys,
  buildHelixStateCaptureCommand,
  buildHelixTabTitle,
  CapturedBuffer,
  clampPosition,
  HelixBufferState,
  HELIX_CLOSE_CLEAN_BUFFERS_COMMAND,
  HelixPathContext,
  HelixSessionRecord,
  HelixTarget,
  HELIX_NEW_SCRATCH_COMMAND,
  HELIX_SESSION_VERSION,
  HELIX_TAB_TITLE,
  HelixVersion,
  isEmptyScratchText,
  isModernHelix,
  isShellSafePath,
  matchScratchLanguages,
  parseHelixBufferState,
  parseHelixSessionRecord,
  parseHelixStateFile,
  planReturningBuffers,
  planSessionRestore,
  planTabCarry,
  resolveSelectionOffsets,
  ReturningBuffer,
  sameText,
  ScratchLanguage,
  TabCarryCandidate,
  TabCarryItem,
  TabCarryPlan,
  toHelixPaste,
} from './utils';

interface PendingExit {
  token: number;
  tempFile: string;
  selFile: string;
  timer: NodeJS.Timeout;
  /** Every Helix buffer is already open in VS Code; closing only needs cleanup. */
  restored: boolean;
  /** Documents to save once Helix is gone (`helixToggle.saveOnExit`). */
  saveAfter: vscode.TextDocument[];
  /** Quit VS Code once Helix is gone (`quitFromHelix`). */
  quitAfter: boolean;
  /** URIs of the tabs Helix's buffers came back as, in Helix's order. */
  returnedTabs: string[];
  /** The one among them that has the focus. */
  focusedTab?: string;
}

/** Text a file had when it entered Helix unsaved, kept in case hx is killed. */
interface EntryBackup {
  text: string;
  diskHash: string | undefined;
}

/** Text an untitled document had when it entered Helix, kept in case hx is killed. */
interface UntitledBackup {
  /** Where it was going to be saved, when it already knew. */
  futurePath: string | undefined;
  text: string;
  languageId: string | undefined;
}

/** One planned document, loaded and ready to be typed into Helix. */
interface PreparedCarry {
  item: TabCarryItem;
  uri: vscode.Uri;
  /** Always set for every kind but `file`. */
  doc: vscode.TextDocument | undefined;
  version: number | undefined;
  /** What goes into the buffer; empty for a plain file. */
  text: string;
  /** Its Language Mode, when VS Code had it loaded. */
  languageId: string | undefined;
  /** Where Helix opens it, 1-based: the editor's cursor, or the top. */
  line: number;
  col: number;
}

/** Which tabs go into Helix on entry: the active one, or every open text tab. */
type EnterScope = 'active' | 'all';

type BootOutcome = 'done' | 'retry' | 'failed';

/** What one carrying exit has done so far, for `abandonCarryingExit` to undo. */
interface CarryingExitAttempt {
  /** Documents this exit opened as new tabs. */
  openedByThisExit: vscode.TextDocument[];
  /** Files this exit opened as new tabs by path alone (no document for extensions). */
  openedByPath: vscode.Uri[];
  /** The sentinel buffer currently open in Helix. */
  sentinelPath?: string;
  /** Every buffer, as listed before the clean ones were closed. */
  listed: HelixBufferState[];
  /** Text read before the clean buffers were closed, by path. */
  preCaptured: Map<string, string>;
  /** The buffers still open after the clean ones were closed, with their text. */
  remaining: CapturedBuffer[];
  /** Whether `:buffer-close-all` was sent. */
  closedClean: boolean;
}

/** A modified file whose text could not be brought from Helix into a VS Code document. */
class BufferNotTaken extends Error {
  public readonly fileName: string;

  constructor(filePath: string, cause: unknown) {
    super(`VS Code did not open ${filePath}: ${String(cause)}`);
    this.fileName = path.basename(filePath);
  }
}

/** `carry`: the normal toggle. `save`: let Helix write and quit. `force`: quit without the handshake. */
type ExitMode = 'carry' | 'save' | 'force';

interface EditorSelectionSpec {
  openLine: number;
  openCol: number;
  extensionKeys: string[];
  isReversed: boolean;
}

const EXIT_TIMEOUT_MS = 10000;
const HANDSHAKE_TIMEOUT_MS = 1500;
const STATE_TIMEOUT_MS = 1800;
const KILL_TIP_STATE_KEY = 'helixToggle.killTipShown';
const SESSION_STATE_KEY = 'helixToggle.session';
const QUIT_RECORD_TTL_MS = 10000;
const BOOT_PID_TIMEOUT_MS = 2000;
const BOOT_RAW_MODE_TIMEOUT_MS = 3000;
const BOOT_FALLBACK_DELAY_MS = 300;
const BOOT_PAINT_GRACE_MS = 40;
const MAX_WALK_BUFFERS = 200;
const OPEN_BY_PATH_TIMEOUT_MS = 5000;
const BUSY_NOTICE_MS = 3000;
const REVERT_SETTLE_TIMEOUT_MS = 1500;
const RENAME_ACTIVE_TIMEOUT_MS = 300;

/**
 * Coordinates the single active Helix editor terminal, safe tab replacement,
 * absorbent file opening, and clean cursor-synced return to VS Code.
 */
export class HelixController implements vscode.Disposable {
  private helixTerminal: vscode.Terminal | undefined;
  private isActive = false;
  private isTransitioning = false;
  private isSendingCommand = false;
  private lastKnownTarget: HelixTarget | undefined;
  private lastViewColumn: vscode.ViewColumn | undefined;
  private pendingExit: PendingExit | undefined;
  private exitTokenCounter = 0;
  private helixVersion: HelixVersion | null = null;
  private tempDir: string | undefined;
  private bridge: HelixBridge | undefined;
  /** Home directory of the running hx, which shortens paths under it to `~`. */
  private helixHome = os.homedir();
  /** Absolute paths this session handed to Helix; they settle an ambiguous `~` name. */
  private readonly handedPaths = new Set<string>();
  private readonly pathContext: HelixPathContext = {
    exists: (filePath) => fs.existsSync(filePath),
    isKnown: (filePath) => this.handedPaths.has(filePath),
  };
  /** Untitled buffers this session handed to Helix, for the tab title. */
  private handedUntitled = 0;
  /** Files that entered Helix with unsaved text, by path. */
  private readonly entryBackups = new Map<string, EntryBackup>();
  /** Untitled documents that entered Helix. */
  private readonly untitledBackups: UntitledBackup[] = [];
  /**
   * Untitled copies of Helix buffers that an abandoned exit left in VS Code:
   * the same Helix still holds them, so they are never carried back into it.
   */
  private readonly keptOutOfHelix = new Set<string>();
  /** Text this extension wrote into VS Code documents during an exit, by URI. */
  private readonly appliedTexts = new Map<string, string>();
  /**
   * The Language Mode each document had when it entered Helix, put back when
   * it returns: by path, and for untitled documents without one, in the order
   * they were typed in (see `matchScratchLanguages`). Kept for the whole run
   * of one Helix.
   */
  private readonly pathLanguages = new Map<string, string>();
  private readonly scratchLanguages: ScratchLanguage[] = [];
  /** A session left by the last start of this workspace is being brought back. */
  private isRestoringSession = false;
  /** Drops the record a quit left behind when that quit did not happen. */
  private quitRecordTimer: NodeJS.Timeout | undefined;
  private readonly output = vscode.window.createOutputChannel('Helix Toggle');

  constructor(
    private readonly binaryResolver: BinaryResolver,
    private readonly keyboardIsolation: KeyboardIsolation,
    private readonly statusBar: StatusBar,
    private readonly globalState: vscode.Memento,
    private readonly workspaceState: vscode.Memento
  ) {}

  /**
   * Toggles between the VS Code editor and Helix.
   */
  public async toggle(): Promise<void> {
    if (this.isActive) {
      await this.exitToEditor();
    } else {
      await this.enter();
    }
  }

  /**
   * Opens Helix, verifying `hx` availability before touching open tabs.
   * `scope` says which tabs go: the active one, or every open text tab; when
   * it is left out, `helixToggle.enterWith` decides. While Helix runs, an
   * explicit `all` sends the tabs still open in VS Code to it; anything else
   * just shows the Helix tab.
   */
  public async enter(scope?: EnterScope): Promise<void> {
    if (this.isTransitioning || this.isRestoringSession) {
      return;
    }
    if (this.isActive && this.helixTerminal) {
      if (scope === 'all') {
        await this.carryAllTabsIntoRunningHelix();
      } else {
        this.helixTerminal.show(false);
      }
      return;
    }

    // Lock before the first await so a second toggle cannot spawn another hx.
    this.isTransitioning = true;
    try {
      await this.enterLocked(scope ?? configuredEnterScope());
    } finally {
      this.isTransitioning = false;
    }
  }

  /**
   * `only`, when given, names the documents that may go (by URI): the ones a
   * restored session is made of. Nothing is saved or asked for on the way.
   */
  private async enterLocked(scope: EnterScope, only?: ReadonlySet<string>): Promise<void> {
    const launch = await this.binaryResolver.resolve();
    if (!launch) {
      // Not awaited: a notification may never be dismissed and must not hold the lock.
      void vscode.window
        .showErrorMessage(
          messages.binaryNotFound(),
          messages.setBinaryPath()
        )
        .then((choice) => {
          if (choice) {
            void vscode.commands.executeCommand(
              'workbench.action.openSettings',
              'helixToggle.binaryPath'
            );
          }
        });
      return;
    }
    this.helixVersion = launch.version;

    const extraArgs = vscode.workspace.getConfiguration('helixToggle').get<string[]>('extraArgs') ?? [];

    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await this.bootHelix(launch, extraArgs, scope, only);
      if (outcome !== 'retry') {
        return;
      }
      this.output.appendLine('[enter] the source editor changed while Helix was starting; trying again');
    }
    void vscode.window.showWarningMessage(messages.editorChangedWhileStarting());
  }

  /**
   * Starts hx in a hidden terminal and hands it the tabs `scope` names: files
   * as hx arguments, in tab order and at their cursors; unsaved text and
   * untitled documents typed in afterwards (`:open` or `:new`, then the text,
   * which is read back before it counts). The active tab ends up focused,
   * with its selection, and only then is Helix swapped in for the VS Code
   * tabs. Until Helix verifiably holds the active tab nothing in VS Code is
   * touched, so every failure up to there simply disposes the hidden terminal.
   */
  private async bootHelix(
    launch: ResolvedHelixLaunch,
    extraArgs: string[],
    scope: EnterScope,
    only?: ReadonlySet<string>
  ): Promise<BootOutcome> {
    const canCarry = this.canCarryUnsaved();
    let editor = activeTabEditor();
    // A restored session (`only`) never saves on its own: what cannot be
    // carried simply stays in VS Code.
    if (!only && editor && editor.document.isUntitled && !canCarry) {
      // Untitled text cannot be carried here (Windows, old Helix): it has to be saved first.
      const savedLine = editor.selection.active.line;
      const savedChar = editor.selection.active.character;
      await vscode.commands.executeCommand('workbench.action.files.saveAs');
      editor = activeTabEditor();
      if (!editor || editor.document.isUntitled || editor.document.uri.scheme !== 'file') {
        return 'failed';
      }
      const pos = clampPosition(
        savedLine + 1,
        savedChar + 1,
        editor.document.lineCount,
        (l) => editor!.document.lineAt(l).text.length
      );
      const vsPos = new vscode.Position(pos.line, pos.character);
      editor.selection = new vscode.Selection(vsPos, vsPos);
    }
    if (!only && editor && editor.document.uri.scheme === 'file' && editor.document.isDirty && !canCarry) {
      // Unsaved text cannot be carried here (Windows, old Helix): save as before.
      if (!(await editor.document.save())) {
        return 'failed';
      }
    }

    this.keptOutOfHelix.clear();
    const { candidates, uris } = this.collectTabCandidates(scope, only);
    const plan = planTabCarry(candidates, { canCarryUnsaved: canCarry, limit: MAX_WALK_BUFFERS, exemptActive: true });
    const { prepared, emptied } = await this.prepareCarry(plan.items, uris, editor);
    const toClose = [...plan.closeOnly.flatMap((key) => uris.get(key) ?? []), ...emptied];

    const active = prepared.find((p) => p.item.isActive);
    const selectionSpec =
      active && editor && editor.document.uri.toString() === active.item.key
        ? extractEditorSelectionSpec(editor)
        : undefined;
    const viewColumn = editor?.viewColumn ?? vscode.window.tabGroups.activeTabGroup.viewColumn;
    const onDisk = prepared.filter((p) => p.item.fsPath !== undefined);
    const typedIn = prepared.filter((p) => p.item.kind !== 'file');
    const anchor = active ?? onDisk[0];
    const anchorPath = anchor?.item.fsPath;

    let cwd: string | undefined;
    let shellArgs: string[];
    if (prepared.length > 0) {
      cwd =
        (anchorPath ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(anchorPath))?.uri.fsPath : undefined) ??
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
        (anchorPath ? path.dirname(anchorPath) : undefined);
      // hx shows the first file it is given. With no file at all it starts on
      // an empty scratch buffer, never on a picker that would catch the
      // commands typed next.
      shellArgs = [...extraArgs, ...onDisk.map((p) => `${p.item.fsPath}:${p.line}:${p.col}`)];
    } else {
      cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      shellArgs = cwd ? [...extraArgs, '.'] : [...extraArgs];
    }

    this.helixHome = (process.platform === 'win32' ? undefined : launch.env.HOME) || os.homedir();
    this.pathContext.homeDir = this.helixHome;
    this.handedPaths.clear();
    this.pathLanguages.clear();
    this.scratchLanguages.length = 0;
    for (const p of onDisk) {
      this.handedPaths.add(p.item.fsPath!);
      this.rememberLanguage(p);
    }
    this.handedUntitled = prepared.filter((p) => p.item.kind === 'scratch').length;

    const terminal = vscode.window.createTerminal({
      // A name given here is a fixed title: VS Code shows it as is, whatever
      // `terminal.integrated.tabs.title` says.
      name: this.helixTabTitle(),
      shellPath: launch.binaryPath,
      shellArgs,
      cwd,
      env: launch.env,
      isTransient: true,
      // Created hidden for two reasons. Environment activators (Python
      // Environments, the Python extension) type `source .../activate` into
      // every new terminal and skip hidden ones. And hx can start, load the
      // text and receive the selection out of sight, so the tab appears
      // already painted instead of flickering.
      hideFromUser: true,
      location: {
        viewColumn: viewColumn ?? vscode.ViewColumn.Active,
        preserveFocus: false,
      },
    });

    const tempDir = this.ensureTempDir();
    const bridge = tempDir
      ? new HelixBridge(terminal, tempDir, (message) => this.output.appendLine(message), this.pathContext)
      : undefined;
    this.helixTerminal = terminal;
    this.bridge = bridge;
    this.statusBar.setBusy(true);

    // A hidden terminal must never be left running unseen: every path below
    // ends with it either revealed or disposed.
    let revealed = false;
    try {
      const t0 = Date.now();
      const isolation = this.keyboardIsolation.setTerminalFocused(true);
      const ready = await this.waitUntilReady(terminal);
      if (!ready || this.helixTerminal !== terminal) {
        const code = terminal.exitStatus?.code;
        this.output.appendLine(`[enter] hx was gone before it was ready (exit code ${code ?? 'unknown'})`);
        void vscode.window.showErrorMessage(messages.helixExitedWhileStarting(code));
        return 'failed';
      }

      const failUnsaved = (): BootOutcome => {
        this.output.appendLine('[enter] the unsaved text could not be handed to Helix; nothing was changed');
        void vscode.window.showErrorMessage(messages.unsavedNotHandedOver());
        return 'failed';
      };
      const canInject = typedIn.length > 0 && bridge !== undefined && (await bridge.verifySelectAll());
      const carried = prepared.filter((p) => p.item.kind === 'file');
      const leftBehind: PreparedCarry[] = [];
      // The active document goes last, so it is the one left focused.
      const order = [...typedIn.filter((p) => p !== active), ...typedIn.filter((p) => p === active)];
      let stalled = false;
      for (const p of order) {
        const isActiveItem = p === active;
        if (!canInject || (stalled && !isActiveItem)) {
          if (isActiveItem) {
            return failUnsaved();
          }
          leftBehind.push(p);
          continue;
        }
        if (await this.typeIntoHelix(terminal, bridge, p)) {
          carried.push(p);
          if (p.item.kind === 'scratch') {
            this.rememberLanguage(p);
          }
          continue;
        }
        if (isActiveItem) {
          return failUnsaved();
        }
        // Whatever made it fail (no answer, a read-back that differs) would
        // make the next one fail too: nothing more is typed but the active one.
        stalled = true;
        leftBehind.push(p);
      }
      if (active?.item.kind === 'file' && (onDisk[0] !== active || order.length > 0)) {
        const back = buildHelixOpenCommand(active.item.fsPath!, active.line, active.col, isModernHelix(this.helixVersion));
        if (back) {
          terminal.sendText(this.forPrompt(back), false);
        }
      }
      if (selectionSpec && selectionSpec.extensionKeys.length > 0) {
        await this.applyHelixSelectionKeys(terminal, selectionSpec.extensionKeys, selectionSpec.isReversed, 0);
      }
      await isolation;
      await delay(BOOT_PAINT_GRACE_MS);
      if (this.helixTerminal !== terminal || terminal.exitStatus !== undefined) {
        this.output.appendLine('[enter] hx exited while it was being prepared');
        return 'failed';
      }

      if (active?.doc) {
        // The swap discards the VS Code copy, so it only happens while that
        // copy is still exactly what Helix was given.
        if (!isActiveTabDocument(active.doc) || active.doc.version !== active.version) {
          return 'retry';
        }
        if (active.item.kind !== 'file' && !(await this.letGoOfDocument(terminal, active, false))) {
          this.output.appendLine('[enter] VS Code did not let go of the source document; Helix was not opened');
          void vscode.window.showErrorMessage(messages.sourceTabNotReleased());
          return 'failed';
        }
      }

      if (anchor && anchorPath && anchor.item.kind !== 'pathedUntitled') {
        const cursor = anchor === active && editor ? editor.selection.active : undefined;
        this.lastKnownTarget = {
          filePath: anchorPath,
          line: cursor ? cursor.line + 1 : anchor.line,
          col: cursor ? cursor.character + 1 : anchor.col,
        };
      } else {
        this.lastKnownTarget = undefined;
      }
      this.lastViewColumn = viewColumn;

      // From here on Helix holds text that VS Code lets go of: Helix stays,
      // whatever happens next, so a kill can still bring that text back.
      this.isActive = true;
      this.statusBar.setActive(true);
      this.keyboardIsolation.setActive(true);
      revealed = true;
      this.persistSession();
      try {
        for (const p of carried) {
          if (p !== active && p.item.kind !== 'file' && !(await this.letGoOfDocument(terminal, p, true))) {
            this.output.appendLine(`[enter] ${p.item.key} was not let go of; left in VS Code`);
            leftBehind.push(p);
          }
        }
        for (const uri of toClose) {
          await this.closeEmptyUntitled(uri);
        }
      } catch (err) {
        this.output.appendLine(`[enter] hand-over of the other tabs stopped: ${String(err)}`);
      } finally {
        terminal.show(false);
      }
      this.output.appendLine(
        `[enter] revealed after ${Date.now() - t0}ms (scope=${scope}, carried=${carried.length}, left=${leftBehind.length + plan.leftBehind}, selection=${selectionSpec?.extensionKeys.length ? 'yes' : 'no'})`
      );

      await this.closeCleanTabs(terminal, carried.filter((p) => !leftBehind.includes(p)));
      this.persistSession();
      this.reportLeftBehind(scope === 'all' ? plan.leftBehind : 0, leftBehind);
      return 'done';
    } finally {
      this.statusBar.setBusy(false);
      if (!revealed) {
        if (this.helixTerminal === terminal) {
          this.helixTerminal = undefined;
          this.bridge = undefined;
        }
        terminal.dispose();
        await this.keyboardIsolation.setTerminalFocused(false);
      }
    }
  }

  /**
   * Waits until hx reads keys. Where that cannot be observed (Windows, no tty)
   * it falls back to a fixed pause. Returns `false` when hx already exited.
   */
  private async waitUntilReady(terminal: vscode.Terminal): Promise<boolean> {
    const isAlive = (): boolean => terminal.exitStatus === undefined;
    const pid = await Promise.race([
      Promise.resolve(terminal.processId),
      delay(BOOT_PID_TIMEOUT_MS).then(() => undefined),
    ]);
    if (!isAlive()) {
      return false;
    }
    const result = pid ? await waitForRawMode(pid, BOOT_RAW_MODE_TIMEOUT_MS, isAlive) : 'unknown';
    if (result === 'closed') {
      return false;
    }
    if (result === 'unknown') {
      this.output.appendLine('[enter] could not observe hx entering raw mode; using a fixed pause');
      await delay(BOOT_FALLBACK_DELAY_MS);
    }
    return isAlive();
  }

  /**
   * How a `:command` is sent to this Helix: as a single paste where Helix is
   * known to accept one in its prompt (25.07 and newer, checked on macOS and
   * Linux only), typed otherwise.
   */
  private forPrompt(command: string): string {
    return process.platform !== 'win32' && isModernHelix(this.helixVersion) ? toHelixPaste(command) : command;
  }

  /**
   * Unsaved text can only cross over where the extension can type shell-backed
   * commands into Helix and read the answers back: a POSIX shell, Helix 25.07
   * or newer, and a private temporary directory.
   */
  private canCarryUnsaved(): boolean {
    if (process.platform === 'win32' || !isModernHelix(this.helixVersion)) {
      return false;
    }
    const tempDir = this.ensureTempDir();
    return tempDir !== undefined && isShellSafePath(tempDir);
  }

  /**
   * Absorbs editors that become active into the running Helix instance: a
   * file via `:open`, an untitled document into a new scratch buffer (or, if
   * it already knows where it will be saved, a buffer for that path). Unsaved
   * text goes along, unsaved, when that is possible; otherwise the tab is left
   * in VS Code untouched. Files inside `.git/` and empty untitled documents
   * (about to be typed into) are always left alone. Nothing is ever saved
   * implicitly here.
   */
  public async handleActiveEditorChange(editor: vscode.TextEditor | undefined): Promise<void> {
    if (
      !this.isActive ||
      this.isTransitioning ||
      this.isSendingCommand ||
      !this.helixTerminal ||
      !editor
    ) {
      return;
    }
    const doc = editor.document;
    if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') {
      return;
    }

    const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (
      !activeTab ||
      !(activeTab.input instanceof vscode.TabInputText) ||
      activeTab.input.uri.toString() !== doc.uri.toString()
    ) {
      return;
    }
    if (doc.isUntitled && doc.getText() === '') {
      return;
    }

    const key = doc.uri.toString();
    const plan = planTabCarry([describeTab(doc.uri, activeTab.isDirty, true, this.keptOutOfHelix.has(key))], {
      canCarryUnsaved: this.bridge !== undefined && this.canCarryUnsaved(),
      limit: 1,
    });
    if (plan.items.length === 0) {
      if (doc.uri.scheme === 'file' && buildHelixOpenCommand(doc.uri.fsPath, 1, 1) === null) {
        this.output.appendLine(`[absorb] skipped (path cannot be typed safely): ${JSON.stringify(doc.uri.fsPath)}`);
      }
      return;
    }
    await this.carryIntoRunningHelix(plan, new Map([[key, doc.uri]]), editor, true);
  }

  /**
   * Sends every text tab still open in VS Code to the running Helix. Focus
   * ends on the active tab when it is one of them (the command was run from
   * its context menu), otherwise back on the buffer Helix was showing.
   */
  private async carryAllTabsIntoRunningHelix(): Promise<void> {
    const terminal = this.helixTerminal;
    if (!terminal || this.isSendingCommand) {
      return;
    }
    const { candidates, uris } = this.collectTabCandidates('all');
    const plan = planTabCarry(candidates, {
      canCarryUnsaved: this.bridge !== undefined && this.canCarryUnsaved(),
      limit: MAX_WALK_BUFFERS,
    });
    if (plan.items.length === 0 && plan.closeOnly.length === 0) {
      terminal.show(false);
      this.reportLeftBehind(plan.leftBehind, []);
      return;
    }
    await this.carryIntoRunningHelix(plan, uris, activeTabEditor(), false);
  }

  /**
   * Types the documents of `plan` into the running Helix and lets go of the
   * VS Code copies that Helix verifiably holds. `passive` is the absorption
   * of one tab that just became active: when it cannot go, it stays in front
   * and Helix stays where it was.
   */
  private async carryIntoRunningHelix(
    plan: TabCarryPlan,
    uris: Map<string, vscode.Uri>,
    editor: vscode.TextEditor | undefined,
    passive: boolean
  ): Promise<void> {
    const terminal = this.helixTerminal;
    if (!terminal) {
      return;
    }
    const bridge = this.bridge;
    this.isTransitioning = true;
    if (!passive) {
      this.statusBar.setBusy(true);
    }
    try {
      const { prepared, emptied } = await this.prepareCarry(plan.items, uris, editor);
      const toClose = [...plan.closeOnly.flatMap((key) => uris.get(key) ?? []), ...emptied];
      const active = prepared.find((p) => p.item.isActive);
      const selectionSpec =
        active && editor && editor.document.uri.toString() === active.item.key
          ? extractEditorSelectionSpec(editor)
          : undefined;
      // The active document goes last, so it is the one left focused.
      const order = [...prepared.filter((p) => p !== active), ...prepared.filter((p) => p === active)];
      const modern = isModernHelix(this.helixVersion);

      await sendEscapes(terminal);
      let returnTo: HelixTarget | undefined;
      if (!active && order.length > 0 && bridge && modern && process.platform !== 'win32') {
        const state = await bridge.captureState();
        returnTo = state?.kind === 'file' ? state.target : undefined;
      }
      const typesText = order.some((p) => p.item.kind !== 'file');
      const canInject = typesText && bridge !== undefined && (await bridge.verifySelectAll());

      const carried: PreparedCarry[] = [];
      const notTyped: PreparedCarry[] = [];
      let stalled = false;
      for (const p of order) {
        if (p.item.kind !== 'file' && (!canInject || stalled)) {
          notTyped.push(p);
          continue;
        }
        if (p.item.fsPath) {
          this.handedPaths.add(p.item.fsPath);
        }
        const ok = await this.typeIntoHelix(terminal, bridge, p);
        await delay(80);
        if (ok) {
          carried.push(p);
          this.rememberLanguage(p);
          if (p.item.kind === 'scratch') {
            this.handedUntitled++;
          }
        } else {
          notTyped.push(p);
          stalled ||= p.item.kind !== 'file';
        }
      }
      if (returnTo) {
        const back = buildHelixOpenCommand(returnTo.filePath, returnTo.line, returnTo.col, modern);
        if (back) {
          terminal.sendText(this.forPrompt(back), false);
        }
      }

      // Helix holds these now. VS Code's copies are only discarded while they
      // still hold exactly that text.
      const kept: PreparedCarry[] = [];
      for (const p of carried) {
        if (p.item.kind !== 'file' && !(await this.letGoOfDocument(terminal, p, true))) {
          this.output.appendLine(`[absorb] ${p.item.key} was not let go of; left in VS Code`);
          kept.push(p);
        }
      }
      for (const uri of toClose) {
        await this.closeEmptyUntitled(uri);
      }
      const handedOver = carried.filter((p) => !kept.includes(p));

      if (returnTo) {
        this.lastKnownTarget = returnTo;
      } else if (active && handedOver.includes(active) && active.item.fsPath && active.item.kind !== 'pathedUntitled') {
        const cursor = editor?.document.uri.toString() === active.item.key ? editor.selection.active : undefined;
        this.lastKnownTarget = {
          filePath: active.item.fsPath,
          line: cursor ? cursor.line + 1 : active.line,
          col: cursor ? cursor.character + 1 : active.col,
        };
      }

      if (notTyped.length > 0) {
        const names = notTyped.map((p) => (p.item.fsPath ? path.basename(p.item.fsPath) : messages.untitled()));
        void vscode.window.showWarningMessage(
          notTyped.length === 1
            ? messages.unsavedNotTypedOne(names[0])
            : messages.unsavedNotTypedMany(names.join(', '))
        );
      }
      if (passive && handedOver.length === 0) {
        return;
      }

      terminal.show(false);
      await this.closeCleanTabs(terminal, handedOver);
      await this.renameHelixTab(terminal);
      if (active && handedOver.includes(active) && selectionSpec && selectionSpec.extensionKeys.length > 0) {
        await this.applyHelixSelectionKeys(terminal, selectionSpec.extensionKeys, selectionSpec.isReversed, 80);
      }
      if (!passive) {
        this.reportLeftBehind(plan.leftBehind, []);
      }
    } finally {
      this.isTransitioning = false;
      if (!passive) {
        this.statusBar.setBusy(false);
      }
      this.persistSession();
    }
  }

  /**
   * The open text tabs `scope` names, described for `planTabCarry`, with the
   * URI behind each key. `only` narrows them to the documents it lists.
   */
  private collectTabCandidates(
    scope: EnterScope,
    only?: ReadonlySet<string>
  ): { candidates: TabCarryCandidate[]; uris: Map<string, vscode.Uri> } {
    const candidates: TabCarryCandidate[] = [];
    const uris = new Map<string, vscode.Uri>();
    const groups = scope === 'all' ? vscode.window.tabGroups.all : [vscode.window.tabGroups.activeTabGroup];
    for (const group of groups) {
      for (const tab of group.tabs) {
        const isActive = group.isActive && tab.isActive;
        if (!(tab.input instanceof vscode.TabInputText) || (scope === 'active' && !isActive)) {
          continue;
        }
        const uri = tab.input.uri;
        if (only && !only.has(uri.toString())) {
          continue;
        }
        uris.set(uri.toString(), uri);
        candidates.push(describeTab(uri, tab.isDirty, isActive, this.keptOutOfHelix.has(uri.toString())));
      }
    }
    return { candidates, uris };
  }

  /**
   * Loads what each planned document needs: its text, for every kind but a
   * plain file, and where its cursor is when an editor shows it. Untitled
   * documents that turn out to be empty are returned apart, to be closed.
   */
  private async prepareCarry(
    items: TabCarryItem[],
    uris: Map<string, vscode.Uri>,
    editor: vscode.TextEditor | undefined
  ): Promise<{ prepared: PreparedCarry[]; emptied: vscode.Uri[] }> {
    const prepared: PreparedCarry[] = [];
    const emptied: vscode.Uri[] = [];
    for (const item of items) {
      const uri = uris.get(item.key);
      if (!uri) {
        continue;
      }
      let doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === item.key);
      if (!doc && item.kind !== 'file') {
        // A tab restored from a previous session may not be loaded yet.
        try {
          doc = await vscode.workspace.openTextDocument(uri);
        } catch (err) {
          this.output.appendLine(`[carry] ${item.key} could not be loaded: ${String(err)}`);
          continue;
        }
      }
      if (doc?.isUntitled && doc.getText() === '') {
        emptied.push(uri);
        continue;
      }
      const shown =
        item.isActive && editor?.document.uri.toString() === item.key
          ? editor
          : vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === item.key);
      const at = shown ? extractEditorSelectionSpec(shown) : undefined;
      prepared.push({
        item,
        uri,
        doc,
        version: doc?.version,
        text: item.kind === 'file' ? '' : doc?.getText() ?? '',
        languageId: doc?.languageId,
        line: at?.openLine ?? 1,
        col: at?.openCol ?? 1,
      });
    }
    return { prepared, emptied };
  }

  /**
   * Types one document into the running Helix: `:open` for anything with a
   * path, `:new` for an untitled document without one, then, for every kind
   * but a plain file, its text, which only counts once it reads back exactly.
   * The buffer is left focused with the cursor where the VS Code editor had it.
   */
  private async typeIntoHelix(
    terminal: vscode.Terminal,
    bridge: HelixBridge | undefined,
    p: PreparedCarry
  ): Promise<boolean> {
    if (p.item.kind === 'scratch') {
      terminal.sendText(this.forPrompt(HELIX_NEW_SCRATCH_COMMAND), false);
    } else {
      const open = buildHelixOpenCommand(p.item.fsPath!, p.line, p.col, isModernHelix(this.helixVersion));
      if (!open) {
        return false;
      }
      terminal.sendText(this.forPrompt(open), false);
    }
    if (p.item.kind === 'file') {
      return true;
    }
    if (!bridge) {
      return false;
    }
    // A new scratch buffer, like a buffer for a file not on disk, holds one line ending.
    const replacedEndsWithNewline = p.item.fsPath === undefined || readDiskInfo(p.item.fsPath).endsWithNewline;
    if (!(await bridge.injectText(p.text, replacedEndsWithNewline))) {
      return false;
    }
    terminal.sendText(buildHelixGotoKeys(p.line, p.col), false);
    return true;
  }

  /**
   * Discards VS Code's copy of a document Helix now holds: a file is reverted
   * to what is on disk (its tab is closed later), an untitled document is
   * closed. Only while it still holds exactly the text Helix was given;
   * `false` leaves it as it is. The text is kept until Helix is gone, in case
   * hx is killed. `activate` first brings the document to the front of its
   * group, which the revert commands need. Nothing is let go of once
   * `terminal` is no longer the running Helix: its text would be gone with it.
   */
  private async letGoOfDocument(terminal: vscode.Terminal, p: PreparedCarry, activate: boolean): Promise<boolean> {
    const doc = p.doc;
    if (!this.helixHolds(terminal) || !doc || doc.isClosed || doc.version !== p.version) {
      return false;
    }
    if (activate && !isActiveTabDocument(doc)) {
      await vscode.window.showTextDocument(doc, {
        viewColumn: findTabForUri(doc.uri)?.group.viewColumn,
        preview: false,
        preserveFocus: false,
      });
    }
    if (!this.helixHolds(terminal) || !isActiveTabDocument(doc) || doc.version !== p.version) {
      return false;
    }
    if (doc.isUntitled) {
      const backup: UntitledBackup = { futurePath: p.item.fsPath, text: p.text, languageId: p.languageId };
      this.untitledBackups.push(backup);
      if (await closeActiveUntitled(doc)) {
        return true;
      }
      this.untitledBackups.splice(this.untitledBackups.indexOf(backup), 1);
      return false;
    }
    const filePath = doc.uri.fsPath;
    this.entryBackups.set(filePath, { text: p.text, diskHash: readDiskInfo(filePath).hash });
    if (await revertActiveDocument(doc, p.text)) {
      return true;
    }
    this.entryBackups.delete(filePath);
    return false;
  }

  /**
   * Closes an untitled document that holds nothing, wherever its tabs are,
   * unless it was typed into in the meantime.
   */
  private async closeEmptyUntitled(uri: vscode.Uri): Promise<void> {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (doc && doc.getText() !== '') {
      return;
    }
    const tabs = tabsForUri(uri);
    if (tabs.length === 0) {
      return;
    }
    if (!tabs.some((tab) => tab.isDirty)) {
      await closeTabsSafely(tabs);
      return;
    }
    // An empty document VS Code still counts as unsaved would ask before closing.
    if (doc) {
      await vscode.window.showTextDocument(doc, { viewColumn: tabs[0].group.viewColumn, preview: false, preserveFocus: false });
      await closeActiveUntitled(doc);
    }
  }

  /** Notes the Language Mode of a document Helix was just handed. */
  private rememberLanguage(p: PreparedCarry): void {
    if (!p.languageId) {
      return;
    }
    if (p.item.kind === 'scratch') {
      this.scratchLanguages.push({ text: p.text, languageId: p.languageId });
    } else if (p.item.fsPath) {
      this.pathLanguages.set(p.item.fsPath, p.languageId);
    }
  }

  /**
   * Gives `doc` the Language Mode `languageId`, when it has another one.
   * Returns the document to use from then on: VS Code reopens it to change
   * its language. A language VS Code no longer knows (its extension was
   * disabled) leaves it as it is.
   */
  private async applyLanguage(doc: vscode.TextDocument, languageId: string | undefined): Promise<vscode.TextDocument> {
    if (!languageId || doc.languageId === languageId) {
      return doc;
    }
    try {
      return await vscode.languages.setTextDocumentLanguage(doc, languageId);
    } catch (err) {
      this.output.appendLine(`[language] ${languageId} could not be set on ${doc.uri.toString()}: ${String(err)}`);
      return doc;
    }
  }

  /**
   * Opens a new untitled document holding `content`, in `languageId` when
   * that is set and VS Code knows it. Plain text is not set: a language given
   * here counts as chosen by hand, which would stop VS Code from detecting
   * one as the user types.
   */
  private async openUntitledWithLanguage(content: string, languageId: string | undefined): Promise<vscode.TextDocument> {
    if (languageId && languageId !== 'plaintext') {
      try {
        return await vscode.workspace.openTextDocument({ content, language: languageId });
      } catch (err) {
        this.output.appendLine(`[language] ${languageId} could not be set on a new untitled document: ${String(err)}`);
      }
    }
    return vscode.workspace.openTextDocument({ content });
  }

  /** Whether `terminal` is still the running Helix, so whatever it was handed is still in it. */
  private helixHolds(terminal: vscode.Terminal): boolean {
    return this.helixTerminal === terminal && terminal.exitStatus === undefined;
  }

  /**
   * Closes every tab, in every group, of the files Helix now holds, except
   * tabs that hold unsaved text by now, and only while Helix still runs.
   */
  private async closeCleanTabs(terminal: vscode.Terminal, carried: PreparedCarry[]): Promise<void> {
    if (!this.helixHolds(terminal)) {
      return;
    }
    const keys = new Set(carried.filter((p) => p.uri.scheme === 'file').map((p) => p.item.key));
    const tabs = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.input instanceof vscode.TabInputText && keys.has(tab.input.uri.toString()) && !tab.isDirty);
    await closeTabsSafely(tabs);
  }

  /**
   * Says, once, which tabs stayed in VS Code: `skipped` that could not go at
   * all, `failed` that were meant to go and did not.
   */
  private reportLeftBehind(skipped: number, failed: PreparedCarry[]): void {
    if (failed.length > 0) {
      const names = failed.map((p) => (p.item.fsPath ? path.basename(p.item.fsPath) : messages.untitled()));
      void vscode.window.showWarningMessage(messages.tabsLeftBehind(names.join(', ')));
    }
    if (skipped > 0) {
      void vscode.window.showInformationMessage(messages.tabsSkipped(skipped));
    }
  }

  private helixTabTitle(): string {
    return buildHelixTabTitle([...this.handedPaths], this.handedUntitled, messages.tabTitleLabels());
  }

  /**
   * Retitles the Helix tab after what the extension has handed to Helix so
   * far. Buffer changes made inside Helix (`:bn`, `:open`, pickers) are not
   * seen and leave the title as it was.
   *
   * The only way to rename a running terminal is a command that acts on the
   * active one, so it is used only once the Helix terminal is the active one;
   * otherwise the title is left stale rather than renaming a terminal that
   * belongs to the user.
   */
  private async renameHelixTab(terminal: vscode.Terminal): Promise<void> {
    const title = this.helixTabTitle();
    const isCurrent = (): boolean => this.helixTerminal === terminal && terminal.exitStatus === undefined;
    try {
      if (terminal.name === title || !isCurrent()) {
        return;
      }
      const deadline = Date.now() + RENAME_ACTIVE_TIMEOUT_MS;
      while (vscode.window.activeTerminal !== terminal && Date.now() < deadline) {
        await delay(15);
      }
      if (vscode.window.activeTerminal !== terminal || !isCurrent()) {
        this.output.appendLine(`[absorb] title not updated (the Helix terminal is not the active one): ${title}`);
        return;
      }
      await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: title });
    } catch (err) {
      this.output.appendLine(`[absorb] title not updated: ${String(err)}`);
    }
  }

  /**
   * Returns from Helix to VS Code. Where unsaved text can be carried, every
   * Helix buffer comes back as a VS Code tab holding exactly the text it had,
   * saved or not, and Helix is quit only after that (see `exitCarrying`).
   * Elsewhere (Windows, old Helix, a shell that cannot report buffer names, or
   * a forced exit) Helix writes its buffers with `:wqa` and the file it was on
   * is reopened.
   *
   * The selection capture doubles as a handshake: it works on every Helix
   * version and proves that `:` reaches command mode. When it gets no answer
   * nothing else is typed into Helix, unless the user asks for `force`.
   * `save` is the way out when carrying was tried and abandoned: Helix writes
   * its buffers with `:wqa` and the file it was on is reopened.
   */
  public async exitToEditor(mode: ExitMode = 'carry', quitAfter = false): Promise<void> {
    const force = mode === 'force';
    if (!this.isActive || !this.helixTerminal) {
      return;
    }
    if (this.isTransitioning || this.isSendingCommand) {
      // A switch is already under way: say so rather than ignore the key.
      vscode.window.setStatusBarMessage(messages.statusBusyTooltip(), BUSY_NOTICE_MS);
      return;
    }

    const terminal = this.helixTerminal;
    if (terminal.exitStatus !== undefined) {
      // hx already exited (e.g. failed to launch) but its tab is still open.
      terminal.dispose();
      return;
    }

    this.clearPendingExit();
    terminal.show(false);

    const saveOnExit =
      vscode.workspace.getConfiguration('helixToggle').get<boolean>('saveOnExit') ?? false;
    const quitCommand = mode === 'save' ? ':wqa\r' : legacyQuitCommand();

    const token = ++this.exitTokenCounter;
    const tempDir = this.ensureTempDir();
    const id = crypto.randomUUID();
    const tempFile = path.join(tempDir ?? os.tmpdir(), `state-${id}.txt`);
    const selFile = path.join(tempDir ?? os.tmpdir(), `sel-${id}.txt`);
    const selCommand = tempDir ? buildHelixSelectionCaptureCommand(selFile, process.platform) : null;
    const stateCommand =
      tempDir && isModernHelix(this.helixVersion)
        ? buildHelixStateCaptureCommand(tempFile, process.platform)
        : null;
    const cleanup = (): void => {
      unlinkSilently(tempFile);
      unlinkSilently(selFile);
    };
    const isStale = (): boolean => !this.isActive || this.helixTerminal !== terminal;

    this.isSendingCommand = true;
    try {
      const t0 = Date.now();
      await sendEscapes(terminal);
      if (isStale()) {
        return;
      }

      let selReady = false;
      let stateReady = false;
      if (!force && !selCommand) {
        this.output.appendLine(
          '[exitToEditor] no usable private temp path; quitting without handshake or state capture'
        );
      }
      if (!force && selCommand) {
        terminal.sendText(this.forPrompt(selCommand), false);
        selReady = await waitForSettledFile(selFile, HANDSHAKE_TIMEOUT_MS);
        if (isStale()) {
          cleanup();
          return;
        }
        if (!selReady) {
          cleanup();
          this.output.appendLine(
            `[exitToEditor] handshake got no answer after ${Date.now() - t0}ms; nothing else was sent`
          );
          this.offerForcedExit();
          return;
        }

        if (stateCommand) {
          terminal.sendText(this.forPrompt(stateCommand), false);
          stateReady = await waitForStateFile(tempFile, STATE_TIMEOUT_MS);
          if (isStale()) {
            cleanup();
            return;
          }
        }
      }

      const bridge = this.bridge;
      if (mode === 'carry' && stateReady && bridge && this.canCarryUnsaved()) {
        const active = parseHelixBufferState(readFileIfExists(tempFile) ?? '', process.platform, this.pathContext);
        if (active) {
          const rawSelectedText = readFileIfExists(selFile);
          cleanup();
          await this.exitCarrying(terminal, bridge, active, rawSelectedText, saveOnExit, quitAfter);
          return;
        }
        this.output.appendLine(
          '[exitToEditor] the Helix shell did not report the buffer name; saving with the quit command instead'
        );
      }

      this.output.appendLine(
        `[exitToEditor] force=${force}, selReady=${selReady}, stateReady=${stateReady} (${Date.now() - t0}ms), quit=${quitCommand.trim()}`
      );

      const timer = setTimeout(() => {
        if (this.pendingExit?.token === token) {
          this.pendingExit = undefined;
          cleanup();
          this.output.appendLine('[exitToEditor] pendingExit timed out');
        }
      }, EXIT_TIMEOUT_MS);

      this.pendingExit = { token, tempFile, selFile, timer, restored: false, saveAfter: [], quitAfter, returnedTabs: [] };
      terminal.sendText(quitCommand, false);
    } finally {
      this.isSendingCommand = false;
    }
  }

  /**
   * Hands every Helix buffer over to VS Code and only then quits Helix.
   *
   * The focused buffer is shown first, so the rest happens behind a VS Code
   * editor that is already in place. Then, in three steps:
   *
   * 1. Every buffer is listed (name and cursor, no text) by opening a uniquely
   *    named sentinel buffer, which lands last, and stepping with `:bn` until
   *    the sentinel comes round again. Text is read only where closing the
   *    buffer could lose it: a file that is not on disk, or one VS Code holds
   *    with unsaved changes.
   * 2. `:buffer-close-all` closes every buffer without changes. Nothing is
   *    written; whatever stays open is modified.
   * 3. A second walk reads the text of what stayed open.
   *
   * A file Helix held without changes comes back as it is on disk, opened by
   * its path. Its text never goes through the shell, so its size does not
   * matter and nothing is written to it. Only modified buffers carry text.
   *
   * `:qa!` is sent only after VS Code verifiably holds the text of every
   * modified buffer. On any failure Helix gets its buffers back.
   */
  private async exitCarrying(
    terminal: vscode.Terminal,
    bridge: HelixBridge,
    active: HelixBufferState,
    rawSelectedText: string | undefined,
    saveOnExit: boolean,
    quitAfter: boolean
  ): Promise<void> {
    const isStale = (): boolean =>
      !this.isActive || this.helixTerminal !== terminal || terminal.exitStatus !== undefined;
    const viewColumn = activeTerminalTabColumn() ?? this.lastViewColumn;
    const attempt: CarryingExitAttempt = {
      openedByThisExit: [],
      openedByPath: [],
      listed: [],
      preCaptured: new Map(),
      remaining: [],
      closedClean: false,
    };
    const restoredDocs: vscode.TextDocument[] = [];
    const returnedAs = new Map<ReturningBuffer, string>();
    const conflicts: string[] = [];
    let blockedBy: string | undefined;
    let handedOver = false;
    const startedAt = Date.now();

    // Held until the terminal closes or this exit is abandoned: otherwise every
    // tab restored below would be absorbed straight back into Helix.
    this.isTransitioning = true;
    this.statusBar.setBusy(true);
    try {
      const t0 = Date.now();
      // Put the file Helix is on in front right away, as it is on disk, so the
      // walk below happens behind it. Its text is only touched once Helix's
      // answers have been proven trustworthy.
      await this.previewFocusedFile(active, viewColumn, attempt);
      const previewedAt = Date.now();
      if (isStale()) {
        throw new Error('Helix went away before the hand-over');
      }

      // 1. List every buffer.
      await this.walkBuffers(terminal, bridge, isStale, attempt, async (state) => {
        if (state.kind === 'file' && this.mustCaptureBeforeClosing(state.target.filePath)) {
          const text = await bridge.captureBuffer();
          if (text === undefined) {
            return false;
          }
          attempt.preCaptured.set(state.target.filePath, text);
        }
        attempt.listed.push(state);
        return true;
      });
      const listedAt = Date.now();

      // 2. Close what has no changes. The sentinel has none either.
      terminal.sendText(HELIX_CLOSE_CLEAN_BUFFERS_COMMAND, false);
      attempt.closedClean = true;
      if (attempt.sentinelPath) {
        unlinkSilently(attempt.sentinelPath);
        attempt.sentinelPath = undefined;
      }

      // 3. Read what stayed open.
      await this.walkBuffers(terminal, bridge, isStale, attempt, async (state) => {
        const known = state.kind === 'file' ? attempt.preCaptured.get(state.target.filePath) : undefined;
        const text = known ?? (await bridge.captureBuffer());
        if (text === undefined && state.kind === 'file') {
          throw new BufferNotTaken(state.target.filePath, 'its text could not be read back');
        }
        if (text === undefined) {
          return false;
        }
        attempt.remaining.push({ state, text });
        return true;
      });
      const sentinelPath = attempt.sentinelPath;

      const returning = planReturningBuffers(attempt.listed, attempt.remaining, attempt.preCaptured, isExistingFile);

      // Untitled documents come back as scratch buffers, which only their
      // text and their order tell apart.
      const scratches = returning
        .filter((r): r is { kind: 'text'; buffer: CapturedBuffer } => r.kind === 'text')
        .map((r) => r.buffer)
        .filter((buffer) => buffer.state.kind === 'scratch' && !isEmptyScratchText(buffer.text));
      const scratchMatches = matchScratchLanguages(
        this.scratchLanguages,
        scratches.map((buffer) => buffer.text)
      );
      const languageOf = (buffer: CapturedBuffer): string | undefined => {
        if (buffer.state.kind === 'file') {
          return this.pathLanguages.get(buffer.state.target.filePath);
        }
        const index = scratches.indexOf(buffer);
        return index === -1 ? undefined : scratchMatches[index];
      };

      const restore = async (entry: ReturningBuffer, focus: boolean): Promise<void> => {
        if (entry.kind === 'clean') {
          await this.showCleanFile(entry.target, viewColumn, { focus, rawSelectedText }, attempt);
          returnedAs.set(entry, vscode.Uri.file(entry.target.filePath).toString());
          return;
        }
        const doc = await this.restoreBuffer(
          entry.buffer,
          viewColumn,
          { focus, rawSelectedText: focus ? rawSelectedText : undefined, languageId: languageOf(entry.buffer) },
          attempt.openedByThisExit,
          conflicts
        );
        if (doc) {
          returnedAs.set(entry, doc.uri.toString());
        }
        // Only documents that ended up holding Helix's text are Helix's to save;
        // one left with VS Code's own unsaved text is not.
        if (doc && sameText(doc.getText(), entry.buffer.text)) {
          restoredDocs.push(doc);
        }
      };

      // The focused buffer first, with focus, cursor and selection. A focused
      // scratch buffer with nothing in it was closed and has nothing to show.
      const activeIndex = returning.findIndex((entry) => isFocusedReturning(entry, active));
      if (activeIndex === -1 && active.kind === 'file') {
        throw new Error('the focused buffer did not come up in the walk');
      }
      if (activeIndex !== -1) {
        await restore(returning[activeIndex], true);
      }
      const others = returning.filter((_, index) => index !== activeIndex);
      // New tabs open next to the active one by default, so restoring in
      // reverse leaves them in Helix's own buffer order.
      const positioning = vscode.workspace
        .getConfiguration('workbench.editor')
        .get<string>('openPositioning');
      const ordered = positioning === 'last' ? others : [...others].reverse();
      for (const entry of ordered) {
        await restore(entry, false);
      }
      if (isStale()) {
        throw new Error('Helix went away during the hand-over');
      }

      const clean = returning.filter((entry) => entry.kind === 'clean').length;
      this.output.appendLine(
        `[exitCarrying] ${returning.length} buffer(s) handed over (${clean} without changes, opened by path; ` +
          `${attempt.remaining.length} read after closing the clean ones) in ${Date.now() - t0}ms ` +
          `(preview ${previewedAt - t0}ms, listing ${listedAt - previewedAt}ms); quitting Helix`
      );
      if (conflicts.length > 0) {
        void vscode.window.showWarningMessage(messages.conflictingChanges(conflicts.join(', ')));
      }

      const token = ++this.exitTokenCounter;
      const timer = setTimeout(() => {
        if (this.pendingExit?.token === token) {
          this.pendingExit = undefined;
          this.isTransitioning = false;
          this.output.appendLine('[exitCarrying] Helix did not quit after the hand-over');
        }
      }, EXIT_TIMEOUT_MS);
      this.pendingExit = {
        token,
        tempFile: '',
        selFile: '',
        timer,
        restored: true,
        saveAfter: saveOnExit ? restoredDocs : [],
        quitAfter,
        returnedTabs: returning.flatMap((entry) => returnedAs.get(entry) ?? []),
        focusedTab: activeIndex === -1 ? undefined : returnedAs.get(returning[activeIndex]),
      };
      handedOver = true;
      terminal.sendText(':qa!\r', false);
      if (sentinelPath) {
        unlinkSilently(sentinelPath);
      }
    } catch (err) {
      if (err instanceof BufferNotTaken) {
        blockedBy = err.fileName;
      }
      this.output.appendLine(`[exitCarrying] abandoned after ${Date.now() - startedAt}ms: ${String(err)}`);
    } finally {
      this.statusBar.setBusy(false);
      if (!handedOver) {
        await this.abandonCarryingExit(terminal, bridge, active, attempt, blockedBy);
      }
    }
  }

  /**
   * Opens a sentinel buffer and steps with `:bn` through every other buffer
   * once, in Helix's order, until the sentinel comes round again. `visit` is
   * called on each buffer and returns `false` to give up. Leaves the sentinel
   * open and focused, its path in `attempt.sentinelPath`; throws when the walk
   * did not come round.
   */
  private async walkBuffers(
    terminal: vscode.Terminal,
    bridge: HelixBridge,
    isStale: () => boolean,
    attempt: CarryingExitAttempt,
    visit: (state: HelixBufferState) => Promise<boolean>
  ): Promise<void> {
    const sentinel = await bridge.openSentinel();
    attempt.sentinelPath = sentinel?.path;
    if (!sentinel?.verified || isStale()) {
      throw new Error('the sentinel buffer could not be read back whole');
    }
    terminal.sendText(':bn\r', false);
    let visited = 0;
    for (let i = 0; i <= MAX_WALK_BUFFERS; i++) {
      const state = await bridge.captureState();
      if (!state || isStale()) {
        break;
      }
      if (state.kind === 'file' && path.basename(state.target.filePath) === path.basename(sentinel.path)) {
        return;
      }
      if (!(await visit(state))) {
        break;
      }
      visited++;
      terminal.sendText(':bn\r', false);
    }
    throw new Error(`the buffer walk stopped after ${visited} buffer(s)`);
  }

  /**
   * Whether a Helix buffer's text has to be read before `:buffer-close-all`,
   * because the file on disk would not give it back: the file is not there,
   * or VS Code holds the file with unsaved changes that Helix's text has to be
   * weighed against (see `reconcileDocument`).
   */
  private mustCaptureBeforeClosing(filePath: string): boolean {
    if (!isExistingFile(filePath)) {
      return true;
    }
    const key = vscode.Uri.file(filePath).toString();
    return vscode.workspace.textDocuments.some((doc) => doc.isDirty && doc.uri.toString() === key);
  }

  /**
   * Shows the file Helix is focused on, untouched, at Helix's cursor. Does
   * nothing for scratch buffers and files that are not on disk yet.
   */
  private async previewFocusedFile(
    active: HelixBufferState,
    viewColumn: vscode.ViewColumn | undefined,
    attempt: CarryingExitAttempt
  ): Promise<void> {
    if (active.kind !== 'file' || !isExistingFile(active.target.filePath)) {
      return;
    }
    await this.showFileByPath(active.target, viewColumn, true, attempt);
  }

  /**
   * Shows a file Helix held without changes as it is on disk, at Helix's
   * cursor (and, focused, its selection). Nothing is written into it.
   */
  private async showCleanFile(
    target: HelixTarget,
    viewColumn: vscode.ViewColumn | undefined,
    options: { focus: boolean; rawSelectedText?: string },
    attempt: CarryingExitAttempt
  ): Promise<void> {
    const doc = await this.showFileByPath(target, viewColumn, options.focus, attempt);
    if (!options.focus || !doc) {
      return;
    }
    const editor = editorForDocument(doc);
    if (!editor) {
      return;
    }
    if (!doc.isDirty && isActiveTabDocument(doc)) {
      // VS Code may still hold an older copy of a file Helix wrote. It reloads
      // on its own; the focused editor is refreshed right away.
      const diskText = readFileIfExists(target.filePath);
      if (diskText !== undefined && !sameText(diskText, doc.getText())) {
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await delay(40);
      }
    }
    const activeEditor = editorForDocument(doc) ?? editor;
    const offsets = resolveSelectionOffsets(doc.getText(), target, options.rawSelectedText);
    const anchorPos = doc.positionAt(offsets.anchorOffset);
    const activePos = doc.positionAt(offsets.activeOffset);
    activeEditor.selections = [new vscode.Selection(anchorPos, activePos)];
    activeEditor.revealRange(new vscode.Range(anchorPos, activePos), vscode.TextEditorRevealType.InCenter);
  }

  /**
   * Opens a file on disk in an editor by its path, at Helix's cursor, and
   * returns its document when VS Code hands it to extensions (it does not
   * above 50 MB). The editor is opened first and the document looked up
   * afterwards: asking for the document of a file VS Code will refuse costs
   * as much as reading it, so it is only asked for directly when it is known
   * to have been a document before (it has a remembered Language Mode).
   */
  private async showFileByPath(
    target: HelixTarget,
    viewColumn: vscode.ViewColumn | undefined,
    focus: boolean,
    attempt: CarryingExitAttempt
  ): Promise<vscode.TextDocument | undefined> {
    const uri = vscode.Uri.file(target.filePath);
    const hadTab = findTabForUri(uri) !== undefined;
    const languageId = this.pathLanguages.get(target.filePath);
    let doc = syncedDocument(uri);
    if (!doc && languageId !== undefined && !hadTab) {
      try {
        doc = await vscode.workspace.openTextDocument(uri);
      } catch (err) {
        this.output.appendLine(`[exitCarrying] ${target.filePath}: ${String(err)}`);
      }
    }
    // Set the language before the editor shows, so it does not flicker.
    const adopt = async (found: vscode.TextDocument): Promise<vscode.TextDocument> => {
      if (hadTab || attempt.openedByThisExit.includes(found)) {
        return found;
      }
      const withLanguage = await this.applyLanguage(found, languageId);
      attempt.openedByThisExit.push(withLanguage);
      return withLanguage;
    };
    if (doc) {
      doc = await adopt(doc);
    }
    await this.openByPath(uri, viewColumn, target, focus, hadTab, attempt);
    if (!doc) {
      const found = syncedDocument(uri);
      doc = found ? await adopt(found) : undefined;
    }
    if (!doc && focus) {
      this.output.appendLine(`[exitCarrying] ${target.filePath} is shown by path only (VS Code keeps it from extensions)`);
    }
    return doc;
  }

  /**
   * Opens a file in an editor by its path alone, for a document VS Code does
   * not hand to extensions (above 50 MB): no language or selection can be set.
   * Does not wait more than a few seconds, since VS Code may ask before it
   * opens a very large file.
   */
  private async openByPath(
    uri: vscode.Uri,
    viewColumn: vscode.ViewColumn | undefined,
    cursor: HelixTarget,
    focus: boolean,
    hadTab: boolean,
    attempt: CarryingExitAttempt | undefined
  ): Promise<void> {
    if (attempt && !hadTab && !attempt.openedByPath.some((u) => u.toString() === uri.toString())) {
      attempt.openedByPath.push(uri);
    }
    const pos = new vscode.Position(Math.max(0, cursor.line - 1), Math.max(0, cursor.col - 1));
    const opening = Promise.resolve(
      vscode.commands.executeCommand('vscode.open', uri, {
        viewColumn,
        preview: false,
        preserveFocus: !focus,
        background: !focus,
        selection: new vscode.Range(pos, pos),
      })
    ).then(
      () => true,
      (err: unknown) => {
        this.output.appendLine(`[openByPath] ${uri.fsPath}: ${String(err)}`);
        return false;
      }
    );
    const opened = await Promise.race([opening, delay(OPEN_BY_PATH_TIMEOUT_MS).then(() => undefined)]);
    if (opened === undefined) {
      this.output.appendLine(`[openByPath] ${uri.fsPath}: still opening after ${OPEN_BY_PATH_TIMEOUT_MS}ms`);
    }
  }

  /**
   * Undoes what a failed hand-over left behind and gives the screen back to
   * Helix. When the clean buffers were already closed, they are opened again
   * from disk; their undo history and splits do not come back.
   */
  private async abandonCarryingExit(
    terminal: vscode.Terminal,
    bridge: HelixBridge,
    active: HelixBufferState,
    attempt: CarryingExitAttempt,
    blockedBy: string | undefined
  ): Promise<void> {
    try {
      if (this.helixTerminal !== terminal || terminal.exitStatus !== undefined) {
        if (attempt.sentinelPath) {
          unlinkSilently(attempt.sentinelPath);
        }
        return;
      }
      if (attempt.sentinelPath || attempt.closedClean) {
        await sendEscapes(terminal);
      }
      if (attempt.sentinelPath) {
        bridge.closeSentinel(attempt.sentinelPath);
      }
      if (attempt.closedClean) {
        // `:open` of a file Helix still holds (a modified one) only moves to it.
        for (const state of attempt.listed) {
          if (state.kind !== 'file' || !isExistingFile(state.target.filePath)) {
            continue;
          }
          const reopen = buildHelixOpenCommand(state.target.filePath, state.target.line, state.target.col, true);
          if (reopen) {
            terminal.sendText(toHelixPaste(reopen), false);
          }
        }
        // A file not on disk that Helix held without changes was closed with
        // nothing left to reopen: its text goes to an untitled document.
        const stillOpen = new Set(
          attempt.remaining.flatMap((buffer) => (buffer.state.kind === 'file' ? [buffer.state.target.filePath] : []))
        );
        for (const [filePath, text] of attempt.preCaptured) {
          if (isExistingFile(filePath) || stillOpen.has(filePath) || isEmptyScratchText(text)) {
            continue;
          }
          const copy = await this.openUntitledWithLanguage(text, this.pathLanguages.get(filePath));
          this.keptOutOfHelix.add(copy.uri.toString());
          await showInBackground(copy, this.lastViewColumn, undefined);
          this.output.appendLine(`[exitCarrying] ${filePath} kept in an untitled document`);
        }
      }
      if (attempt.sentinelPath || attempt.closedClean) {
        const back =
          active.kind === 'file'
            ? buildHelixOpenCommand(active.target.filePath, active.target.line, active.target.col, true)
            : null;
        if (back) {
          await delay(80);
          terminal.sendText(toHelixPaste(back), false);
        }
      }
      // Tabs this attempt opened and left unmodified are plain duplicates of
      // Helix buffers. Modified ones hold the same text as Helix and are kept.
      for (const doc of attempt.openedByThisExit) {
        if (!doc.isDirty && !doc.isUntitled) {
          await closeTabSafely(findTabForUri(doc.uri));
        } else if (doc.isUntitled) {
          this.keptOutOfHelix.add(doc.uri.toString());
        }
      }
      for (const uri of attempt.openedByPath) {
        const tab = findTabForUri(uri);
        if (tab && !tab.isDirty) {
          await closeTabSafely(tab);
        }
      }
      terminal.show(false);
      const saveAndExit = messages.saveAndExit();
      const message = blockedBy
        ? messages.exitBlockedByFile(blockedBy, saveAndExit)
        : messages.exitCaptureFailed(saveAndExit);
      void vscode.window.showWarningMessage(message, saveAndExit).then((choice) => {
        if (choice) {
          void this.exitToEditor('save');
        }
      });
    } finally {
      this.isTransitioning = false;
    }
  }

  /**
   * Opens one Helix buffer as a VS Code tab holding exactly `buffer.text`.
   * Returns the document, or `undefined` for a scratch buffer with nothing in
   * it. Throws when VS Code could not be made to hold the text.
   */
  private async restoreBuffer(
    buffer: CapturedBuffer,
    viewColumn: vscode.ViewColumn | undefined,
    options: { focus: boolean; rawSelectedText?: string; languageId?: string },
    openedByThisExit: vscode.TextDocument[],
    conflicts: string[]
  ): Promise<vscode.TextDocument | undefined> {
    const { state, text } = buffer;
    let doc: vscode.TextDocument;
    let cursor: HelixTarget;
    let filePath: string | undefined;

    if (state.kind === 'scratch') {
      if (isEmptyScratchText(text)) {
        return undefined;
      }
      cursor = { filePath: '', line: state.line, col: state.col };
      doc = await this.openUntitledWithLanguage(text, options.languageId);
      openedByThisExit.push(doc);
    } else {
      cursor = state.target;
      filePath = state.target.filePath;
      const uri = vscode.Uri.file(filePath);
      if (isExistingFile(filePath)) {
        const hadTab = findTabForUri(uri) !== undefined;
        try {
          doc = await vscode.workspace.openTextDocument(uri);
        } catch (err) {
          throw new BufferNotTaken(filePath, err);
        }
        if (!hadTab && !openedByThisExit.includes(doc)) {
          // A tab still open in VS Code keeps whatever language it has now.
          doc = await this.applyLanguage(doc, options.languageId);
          openedByThisExit.push(doc);
        }
      } else if (isEmptyScratchText(text)) {
        // Opened in Helix but never typed into nor written: nothing to bring back.
        return undefined;
      } else {
        // A buffer for a file that was never written: an untitled document
        // that already knows where it will be saved.
        const untitledUri = uri.with({ scheme: 'untitled' });
        const hadTab = findTabForUri(untitledUri) !== undefined;
        doc = await vscode.workspace.openTextDocument(untitledUri);
        if (!hadTab) {
          doc = await this.applyLanguage(doc, options.languageId);
        }
        filePath = undefined;
        openedByThisExit.push(doc);
      }
    }

    let editor: vscode.TextEditor | undefined;
    if (options.focus) {
      editor = await vscode.window.showTextDocument(doc, {
        viewColumn,
        preview: false,
        preserveFocus: false,
      });
    } else {
      await showInBackground(doc, viewColumn, cursor);
    }

    if (!sameText(doc.getText(), text)) {
      await this.reconcileDocument(doc, text, filePath, options.focus, viewColumn, conflicts, openedByThisExit);
    }

    if (editor) {
      const activeEditor =
        vscode.window.activeTextEditor?.document === doc ? vscode.window.activeTextEditor : editor;
      if (sameText(doc.getText(), text)) {
        const offsets = resolveSelectionOffsets(doc.getText(), cursor, options.rawSelectedText);
        const anchorPos = doc.positionAt(offsets.anchorOffset);
        const activePos = doc.positionAt(offsets.activeOffset);
        activeEditor.selections = [new vscode.Selection(anchorPos, activePos)];
        activeEditor.revealRange(
          new vscode.Range(anchorPos, activePos),
          vscode.TextEditorRevealType.InCenter
        );
      }
    }
    return doc;
  }

  /**
   * Makes `doc` hold `text`, which differs from what it holds now. A document
   * the user left unsaved in VS Code is never overwritten: Helix's version is
   * opened next to it instead.
   */
  private async reconcileDocument(
    doc: vscode.TextDocument,
    text: string,
    filePath: string | undefined,
    isFocused: boolean,
    viewColumn: vscode.ViewColumn | undefined,
    conflicts: string[],
    openedByThisExit: vscode.TextDocument[]
  ): Promise<void> {
    const key = doc.uri.toString();
    const diskText = filePath ? readFileIfExists(filePath) : undefined;
    const helixMatchesDisk = diskText !== undefined && sameText(diskText, text);

    if (doc.isDirty && filePath) {
      const ours = this.appliedTexts.get(key);
      const writtenByUs = ours !== undefined && sameText(ours, doc.getText());
      if (!writtenByUs) {
        if (helixMatchesDisk) {
          // Helix has nothing newer than the disk; VS Code's unsaved text stays.
          return;
        }
        const copy = await vscode.workspace.openTextDocument({ content: text, language: doc.languageId });
        openedByThisExit.push(copy);
        await showInBackground(copy, viewColumn, undefined);
        conflicts.push(path.basename(filePath));
        return;
      }
    }

    if (helixMatchesDisk && !doc.isDirty) {
      // VS Code still has an older copy of a file Helix already wrote. It
      // reloads on its own; the focused editor is refreshed right away.
      if (isFocused && isActiveTabDocument(doc)) {
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await delay(40);
      }
      return;
    }

    if (!(await replaceDocumentText(doc, text))) {
      throw new Error(`VS Code did not take the text of ${filePath ?? doc.uri.toString()}`);
    }
    this.appliedTexts.set(key, text);
  }

  /**
   * hx was killed (tab closed with the mouse, crash) while it held text that
   * entered unsaved. Puts that text back, unsaved, for every file that is
   * still on disk as it was when it entered; edits made inside Helix are gone.
   * Returns the documents that hold recovered text.
   */
  private async recoverEntryBackups(): Promise<vscode.Uri[]> {
    const backups = [...this.entryBackups];
    const untitled = [...this.untitledBackups];
    this.clearCarryBookkeeping();
    const recoveredUris: vscode.Uri[] = [];
    if (backups.length === 0 && untitled.length === 0) {
      return recoveredUris;
    }
    const recovered: string[] = [];
    this.isTransitioning = true;
    try {
      for (const [filePath, backup] of backups) {
        try {
          const disk = readDiskInfo(filePath);
          if (disk.hash === undefined || disk.hash !== backup.diskHash) {
            // Written since (a `:w` inside Helix): the disk copy is newer.
            continue;
          }
          const uri = vscode.Uri.file(filePath);
          const hadTab = findTabForUri(uri) !== undefined;
          let doc = await vscode.workspace.openTextDocument(uri);
          if (doc.isDirty) {
            continue;
          }
          if (!hadTab) {
            doc = await this.applyLanguage(doc, this.pathLanguages.get(filePath));
          }
          await vscode.window.showTextDocument(doc, {
            viewColumn: this.lastViewColumn,
            preview: false,
            preserveFocus: recovered.length > 0,
          });
          if (!sameText(doc.getText(), backup.text) && !(await replaceDocumentText(doc, backup.text))) {
            continue;
          }
          recovered.push(path.basename(filePath));
          recoveredUris.push(doc.uri);
        } catch (err) {
          this.output.appendLine(`[recover] ${filePath}: ${String(err)}`);
        }
      }
      for (const backup of untitled) {
        try {
          const doc = backup.futurePath
            ? await this.applyLanguage(
                await vscode.workspace.openTextDocument(vscode.Uri.file(backup.futurePath).with({ scheme: 'untitled' })),
                backup.languageId
              )
            : await this.openUntitledWithLanguage(backup.text, backup.languageId);
          await vscode.window.showTextDocument(doc, {
            viewColumn: this.lastViewColumn,
            preview: false,
            preserveFocus: recovered.length > 0,
          });
          if (!sameText(doc.getText(), backup.text) && !(await replaceDocumentText(doc, backup.text))) {
            continue;
          }
          recovered.push(backup.futurePath ? path.basename(backup.futurePath) : messages.untitled());
          recoveredUris.push(doc.uri);
        } catch (err) {
          this.output.appendLine(`[recover] untitled document: ${String(err)}`);
        }
      }
    } finally {
      this.isTransitioning = false;
    }
    if (recovered.length > 0) {
      void vscode.window.showWarningMessage(messages.recoveredAfterKill(recovered.join(', ')));
    }
    return recoveredUris;
  }

  private offerForcedExit(): void {
    void vscode.window
      .showWarningMessage(messages.exitNoResponse(), messages.exitAnyway())
      .then((choice) => {
        if (choice) {
          void this.exitToEditor('force');
        }
      });
  }

  /**
   * Handles terminal closure for both toggle-driven exits and manual `:q`/`:wq`.
   */
  public async handleTerminalClose(closedTerminal: vscode.Terminal): Promise<void> {
    if (closedTerminal !== this.helixTerminal) {
      return;
    }

    const exitAttempt = this.pendingExit;
    this.pendingExit = undefined;
    if (exitAttempt) {
      clearTimeout(exitAttempt.timer);
    }

    const wasActive = this.isActive;
    const windowClosing = closedTerminal.exitStatus?.reason === vscode.TerminalExitReason.Shutdown;
    this.keptOutOfHelix.clear();
    this.helixTerminal = undefined;
    this.bridge = undefined;
    this.isActive = false;
    this.statusBar.setActive(false);
    await this.keyboardIsolation.setTerminalFocused(false);
    this.keyboardIsolation.setActive(false);

    if (!wasActive) {
      // hx died while still starting hidden: nothing in VS Code was touched
      // yet, and `bootHelix` reports the failure.
      return;
    }

    if (windowClosing) {
      // The window is closing or reloading with Helix open. Nothing is opened
      // in a window that is going away, and the session record stays where it
      // is: the next start brings Helix back from it (`restoreSession`).
      this.output.appendLine('[handleTerminalClose] the window is closing with Helix open; its session record is kept');
      this.clearCarryBookkeeping();
      if (exitAttempt) {
        unlinkSilently(exitAttempt.tempFile);
        unlinkSilently(exitAttempt.selFile);
      }
      return;
    }

    try {
      await this.settleAfterHelix(closedTerminal, exitAttempt);
    } finally {
      if (exitAttempt?.quitAfter) {
        await this.quitVSCode(exitAttempt);
      } else {
        // Helix ended inside a window that lives on: there is no session to bring back.
        this.clearSession();
      }
    }
  }

  /**
   * Puts VS Code in order once Helix is gone: saves what `saveOnExit` asked
   * for, recovers what a killed Helix took with it, or reopens the file Helix
   * was on when it wrote its buffers itself.
   */
  private async settleAfterHelix(closedTerminal: vscode.Terminal, exitAttempt: PendingExit | undefined): Promise<void> {
    if (exitAttempt?.restored) {
      // Every buffer is already open in VS Code (see `exitCarrying`).
      this.clearCarryBookkeeping();
      this.isTransitioning = false;
      for (const doc of exitAttempt.saveAfter) {
        if (doc.isDirty && !doc.isUntitled) {
          await doc.save();
        }
      }
      return;
    }

    if (!exitAttempt) {
      const exitCode = closedTerminal.exitStatus?.code;
      const killed = closedTerminal.exitStatus?.reason === vscode.TerminalExitReason.User;
      if (exitCode !== undefined && exitCode !== 0) {
        // hx failed (bad extraArgs, crash): the source tab was already closed, so bring the file back.
        void vscode.window.showErrorMessage(messages.helixExitedWithCode(exitCode));
        await this.reopenLastKnownTarget();
        await this.recoverEntryBackups();
      } else if (killed) {
        this.showKillTipOnce();
        await this.recoverEntryBackups();
      } else {
        // `:q`, `:wq`, `:qa!`: the user left Helix on purpose and it had its say
        // about unsaved buffers, so the text from entry is not brought back.
        this.clearCarryBookkeeping();
      }
      return;
    }

    this.clearCarryBookkeeping();

    const target = this.readTargetWithFallback(exitAttempt.tempFile);
    const rawSelectedText = readFileIfExists(exitAttempt.selFile);
    unlinkSilently(exitAttempt.tempFile);
    unlinkSilently(exitAttempt.selFile);

    if (!target) {
      return;
    }

    this.isTransitioning = true;
    try {
      const targetUri = vscode.Uri.file(target.filePath);
      exitAttempt.returnedTabs = [targetUri.toString()];
      exitAttempt.focusedTab = targetUri.toString();
      const hadTab = findTabForUri(targetUri) !== undefined;
      let doc: vscode.TextDocument;
      try {
        doc = await vscode.workspace.openTextDocument(targetUri);
      } catch (err) {
        this.output.appendLine(`[handleTerminalClose] ${target.filePath} is shown by path only: ${String(err)}`);
        await this.openByPath(targetUri, this.lastViewColumn, target, true, hadTab, undefined);
        return;
      }
      if (!hadTab) {
        doc = await this.applyLanguage(doc, this.pathLanguages.get(target.filePath));
      }
      const diskContent = readFileIfExists(target.filePath);
      const needsRevert = !doc.isDirty && diskContent !== undefined && diskContent !== doc.getText();

      const initialOffsets = resolveSelectionOffsets(doc.getText(), target, rawSelectedText);
      const initialRange = new vscode.Range(
        doc.positionAt(initialOffsets.anchorOffset),
        doc.positionAt(initialOffsets.activeOffset)
      );

      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: this.lastViewColumn,
        preview: false,
        preserveFocus: false,
        selection: initialRange,
      });

      // `files.revert` acts on whatever editor is active and discards unsaved
      // changes without asking, so only run it on the document we just opened.
      if (needsRevert && isActiveTabDocument(doc) && !doc.isDirty) {
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await delay(40);
      }

      const activeEditor = vscode.window.activeTextEditor ?? editor;
      const activeDoc = activeEditor.document;
      const offsets = resolveSelectionOffsets(activeDoc.getText(), target, rawSelectedText);
      const anchorPos = activeDoc.positionAt(offsets.anchorOffset);
      const activePos = activeDoc.positionAt(offsets.activeOffset);
      activeEditor.selections = [new vscode.Selection(anchorPos, activePos)];
      activeEditor.revealRange(
        new vscode.Range(anchorPos, activePos),
        vscode.TextEditorRevealType.InCenter
      );

      this.output.appendLine(
        `[handleTerminalClose] reopened ${target.filePath} (needsRevert=${needsRevert}) -> anchor=${anchorPos.line + 1}:${anchorPos.character + 1}, active=${activePos.line + 1}:${activePos.character + 1}`
      );
    } finally {
      this.isTransitioning = false;
    }
  }

  /**
   * Dynamically enables/disables terminal keyboard isolation when focus moves
   * between the Helix editor tab and other terminals or views.
   */
  public handleActiveTerminalChange(terminal: vscode.Terminal | undefined): void {
    if (!this.isActive) {
      return;
    }
    void this.keyboardIsolation.setTerminalFocused(terminal === this.helixTerminal);
  }

  public dispose(): void {
    // The session record is left alone: a window that closes with Helix open
    // is exactly what it is for.
    this.cancelQuitRecordTimer();
    this.clearPendingExit();
    this.clearCarryBookkeeping();
    this.pathLanguages.clear();
    this.scratchLanguages.length = 0;
    if (this.tempDir) {
      try {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors for the private temp directory.
      }
      this.tempDir = undefined;
    }
    this.output.dispose();
  }

  /**
   * Lazily creates a private (0700) directory for the exit state files so
   * their names are unpredictable and other local users cannot read them.
   */
  private ensureTempDir(): string | undefined {
    if (this.tempDir && fs.existsSync(this.tempDir)) {
      return this.tempDir;
    }
    try {
      this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helix-toggle-'));
    } catch (err) {
      this.tempDir = undefined;
      this.output.appendLine(`[tempDir] could not create private temp dir: ${String(err)}`);
    }
    return this.tempDir;
  }

  /**
   * Writes down what the running Helix holds, as far as the extension knows:
   * the files it was handed and the text that went in unsaved. It goes to the
   * workspace's own storage, so every window brings back its own session, and
   * it is written while Helix runs because nothing can be asked of Helix, or
   * reliably stored, once the window is closing.
   */
  private persistSession(): void {
    if (!this.isActive) {
      return;
    }
    this.cancelQuitRecordTimer();
    const target = this.lastKnownTarget;
    void this.storeSession({
      version: HELIX_SESSION_VERSION,
      state: 'running',
      files: [...this.handedPaths],
      focused: target ? { filePath: target.filePath, line: target.line, col: target.col } : undefined,
      viewColumn: this.lastViewColumn,
      languages: Object.fromEntries(this.pathLanguages),
      unsavedFiles: [...this.entryBackups].map(([filePath, backup]) => ({
        filePath,
        text: backup.text,
        diskHash: backup.diskHash,
      })),
      untitled: this.untitledBackups.map((backup) => ({ ...backup })),
      tabs: [],
      unsavedTabs: [],
    });
  }

  private storeSession(record: HelixSessionRecord | undefined): Thenable<void> {
    return this.workspaceState.update(SESSION_STATE_KEY, record).then(undefined, (err: unknown) => {
      this.output.appendLine(`[session] the session record could not be stored: ${String(err)}`);
    });
  }

  /** Forgets the session record: Helix ended in a window that lives on. */
  private clearSession(): void {
    this.cancelQuitRecordTimer();
    if (this.workspaceState.get(SESSION_STATE_KEY) !== undefined) {
      void this.storeSession(undefined);
    }
  }

  private cancelQuitRecordTimer(): void {
    if (this.quitRecordTimer) {
      clearTimeout(this.quitRecordTimer);
      this.quitRecordTimer = undefined;
    }
  }

  /**
   * Quits VS Code from Helix (Cmd+Q while Helix is open). Helix is left the
   * usual way first, so that every buffer is a VS Code tab by the time VS Code
   * quits: unsaved text included, which VS Code keeps across a quit as it
   * does for any tab. The next start finds those tabs and sends them back
   * into Helix (`restoreSession`).
   *
   * When Helix cannot be left (it does not answer, a buffer cannot be brought
   * back) the exit says so, as it always does, and VS Code stays open.
   */
  public async quitFromHelix(): Promise<void> {
    // `window.confirmBeforeClose: keyboardOnly` asks while the shortcut's
    // modifier is held down, which it no longer is once Helix has been left:
    // the question is asked here instead, before anything is touched.
    const confirm = vscode.workspace.getConfiguration('window').get<string>('confirmBeforeClose');
    if (confirm === 'keyboardOnly') {
      const quit = messages.quit();
      if ((await vscode.window.showWarningMessage(messages.confirmQuit(), { modal: true }, quit)) !== quit) {
        return;
      }
    }
    const terminal = this.helixTerminal;
    if (!this.isActive || !terminal || terminal.exitStatus !== undefined) {
      await vscode.commands.executeCommand('workbench.action.quit');
      return;
    }
    await this.exitToEditor('carry', true);
  }

  /**
   * Helix is gone and its buffers are VS Code tabs: notes which ones, so the
   * next start can send them back into Helix, and quits VS Code.
   */
  private async quitVSCode(exitAttempt: PendingExit): Promise<void> {
    const tabs = exitAttempt.returnedTabs.filter((key) => tabsForKey(key).length > 0);
    const focusedTab = exitAttempt.focusedTab;
    await this.storeSession({
      version: HELIX_SESSION_VERSION,
      state: 'quit',
      files: [],
      languages: {},
      unsavedFiles: [],
      untitled: [],
      tabs,
      unsavedTabs: tabs.filter((key) => holdsUnsavedText(key)),
      focusedTab: focusedTab !== undefined && tabs.includes(focusedTab) ? focusedTab : undefined,
    });
    // A quit can still be called off (a save prompt, `window.confirmBeforeClose`).
    // This window then lives on, out of Helix, and the record must not wait
    // for some later start.
    this.cancelQuitRecordTimer();
    this.quitRecordTimer = setTimeout(() => {
      this.quitRecordTimer = undefined;
      this.clearSession();
    }, QUIT_RECORD_TTL_MS);
    this.output.appendLine(`[quit] Helix was left with ${tabs.length} tab(s) noted for the next start; quitting VS Code`);
    await vscode.commands.executeCommand('workbench.action.quit');
  }

  /**
   * Brings back the Helix session this workspace was closed with, once, at
   * start-up. Whatever Helix held becomes VS Code tabs again first (so if hx
   * cannot start, they are simply there), and then those tabs, and only
   * those, go into a new Helix.
   */
  public async restoreSession(): Promise<void> {
    const stored = this.workspaceState.get<unknown>(SESSION_STATE_KEY);
    if (stored === undefined || this.isActive || this.isTransitioning || this.isRestoringSession) {
      // Nothing to bring back, or the user opened Helix first: that Helix
      // writes its own record.
      return;
    }
    const record = parseHelixSessionRecord(stored);
    if (!record) {
      this.clearSession();
      return;
    }
    // An extension host that restarted on its own leaves the Helix it was
    // running in place, still holding everything: a second one is not opened.
    if (vscode.window.terminals.some((t) => t.exitStatus === undefined && t.name.startsWith(HELIX_TAB_TITLE))) {
      this.output.appendLine('[session] a Helix terminal is still open; the recorded session is not restored');
      this.clearSession();
      return;
    }

    this.isRestoringSession = true;
    try {
      const t0 = Date.now();
      const only = record.state === 'quit' ? await this.reopenQuitTabs(record) : await this.reopenClosedSession(record);
      // VS Code holds everything again; from here on a failure must not
      // repeat itself on every start.
      await this.storeSession(undefined);
      this.output.appendLine(
        `[session] restoring a session that was ${record.state === 'quit' ? 'quit from Helix' : 'closed with Helix open'}: ${only.size} document(s) after ${Date.now() - t0}ms`
      );
      this.isTransitioning = true;
      try {
        await this.enterLocked('all', only);
      } finally {
        this.isTransitioning = false;
      }
    } catch (err) {
      this.output.appendLine(`[session] the session could not be restored: ${String(err)}`);
    } finally {
      this.isRestoringSession = false;
    }
  }

  /**
   * The window closed with Helix open: reopens, as VS Code tabs, the files
   * Helix had been handed that are still on disk, and puts back the text that
   * had entered unsaved. What was opened or edited from inside Helix is not
   * known and does not come back. Returns the documents to send into Helix.
   */
  private async reopenClosedSession(record: HelixSessionRecord): Promise<Set<string>> {
    const only = new Set<string>();
    const plan = planSessionRestore(record, isExistingFile);
    // The column Helix was in, or the next free one when that one is gone.
    this.lastViewColumn =
      record.viewColumn === undefined ? undefined : Math.min(record.viewColumn, vscode.window.tabGroups.all.length + 1);
    this.pathLanguages.clear();
    for (const [filePath, languageId] of Object.entries(record.languages)) {
      this.pathLanguages.set(filePath, languageId);
    }

    this.clearCarryBookkeeping();
    for (const unsaved of record.unsavedFiles) {
      this.entryBackups.set(unsaved.filePath, { text: unsaved.text, diskHash: unsaved.diskHash });
    }
    for (const untitled of record.untitled) {
      this.untitledBackups.push({ futurePath: untitled.futurePath, text: untitled.text, languageId: untitled.languageId });
    }
    const recovered = await this.recoverEntryBackups();
    for (const uri of recovered) {
      only.add(uri.toString());
    }

    const opened: CarryingExitAttempt = {
      openedByThisExit: [],
      openedByPath: [],
      listed: [],
      preCaptured: new Map(),
      remaining: [],
      closedClean: false,
    };
    // New tabs open next to the active one by default, so opening in reverse
    // leaves them in the order Helix had them.
    const positioning = vscode.workspace.getConfiguration('workbench.editor').get<string>('openPositioning');
    for (const filePath of positioning === 'last' ? plan.files : [...plan.files].reverse()) {
      const uri = vscode.Uri.file(filePath);
      only.add(uri.toString());
      if (!findTabForUri(uri)) {
        await this.showFileByPath({ filePath, line: 1, col: 1 }, this.lastViewColumn, false, opened);
      }
    }
    if (plan.focused) {
      this.lastKnownTarget = plan.focused;
      await this.reopenLastKnownTarget();
    }
    if (recovered.length === 0) {
      // `recoverEntryBackups` already said so when it had text to put back.
      void vscode.window.showInformationMessage(messages.sessionRestoredWithoutHelixEdits());
    }
    return only;
  }

  /**
   * VS Code was quit from Helix: the buffers came back as tabs before it
   * closed, and VS Code has restored them by itself. Returns the ones that
   * are open, with the tab that had focus in front.
   */
  private async reopenQuitTabs(record: HelixSessionRecord): Promise<Set<string>> {
    const only = new Set(record.tabs.filter((key) => tabsForKey(key).length > 0));
    // VS Code loads restored tabs lazily, and one that has not been loaded may
    // not report its unsaved text yet. Loading the document settles it before
    // anything decides how that tab goes into Helix.
    for (const key of record.unsavedTabs) {
      if (!only.has(key)) {
        continue;
      }
      try {
        await vscode.workspace.openTextDocument(vscode.Uri.parse(key, true));
      } catch (err) {
        this.output.appendLine(`[session] ${key} could not be loaded: ${String(err)}`);
      }
    }
    const focused = record.focusedTab !== undefined && only.has(record.focusedTab) ? tabsForKey(record.focusedTab)[0] : undefined;
    if (focused && !(focused.isActive && focused.group.isActive) && focused.input instanceof vscode.TabInputText) {
      try {
        // No selection is given: the tab keeps the cursor VS Code restored.
        await vscode.commands.executeCommand('vscode.open', focused.input.uri, {
          viewColumn: focused.group.viewColumn,
          preview: false,
        });
      } catch (err) {
        this.output.appendLine(`[session] ${record.focusedTab} could not be brought to the front: ${String(err)}`);
      }
    }
    return only;
  }

  private async reopenLastKnownTarget(): Promise<void> {
    const target = this.lastKnownTarget;
    if (!target || !isExistingFile(target.filePath)) {
      return;
    }
    this.isTransitioning = true;
    try {
      const uri = vscode.Uri.file(target.filePath);
      const hadTab = findTabForUri(uri) !== undefined;
      let doc = await vscode.workspace.openTextDocument(uri);
      if (!hadTab) {
        doc = await this.applyLanguage(doc, this.pathLanguages.get(target.filePath));
      }
      const pos = clampPosition(target.line, target.col, doc.lineCount, (l) => doc.lineAt(l).text.length);
      const vsPos = new vscode.Position(pos.line, pos.character);
      await vscode.window.showTextDocument(doc, {
        viewColumn: this.lastViewColumn,
        preview: false,
        selection: new vscode.Range(vsPos, vsPos),
      });
    } catch (err) {
      this.output.appendLine(`[reopen] failed, shown by path only: ${String(err)}`);
      await this.openByPath(vscode.Uri.file(target.filePath), this.lastViewColumn, target, true, true, undefined);
    } finally {
      this.isTransitioning = false;
    }
  }

  /**
   * Helix has no swap file: killing its terminal drops unsaved buffers and the
   * extension API cannot veto it. Explain that once.
   */
  private showKillTipOnce(): void {
    if (this.globalState.get<boolean>(KILL_TIP_STATE_KEY)) {
      return;
    }
    void this.globalState.update(KILL_TIP_STATE_KEY, true);
    void vscode.window.showWarningMessage(messages.killTip());
  }

  /** Forgets what entered Helix: what it would take to bring it back after a kill. */
  private clearCarryBookkeeping(): void {
    this.entryBackups.clear();
    this.untitledBackups.length = 0;
    this.appliedTexts.clear();
  }

  private clearPendingExit(): void {
    if (!this.pendingExit) {
      return;
    }
    clearTimeout(this.pendingExit.timer);
    unlinkSilently(this.pendingExit.tempFile);
    unlinkSilently(this.pendingExit.selFile);
    this.pendingExit = undefined;
  }

  private async applyHelixSelectionKeys(
    terminal: vscode.Terminal,
    keys: string[],
    isReversed: boolean,
    initialDelayMs: number
  ): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    if (initialDelayMs > 0) {
      await delay(initialDelayMs);
    }
    if (this.helixTerminal !== terminal || terminal.exitStatus !== undefined) {
      return;
    }
    terminal.sendText(keys.join(''), false);
    await delay(50);
    terminal.sendText('\x1b', false);
    if (isReversed) {
      await delay(50);
      terminal.sendText('\x1b;', false);
    }
  }

  private readTargetWithFallback(tempFile: string): HelixTarget | undefined {
    try {
      if (fs.existsSync(tempFile)) {
        const content = fs.readFileSync(tempFile, 'utf8');
        const parsed = parseHelixStateFile(content, process.platform, this.pathContext);
        if (parsed && isExistingFile(parsed.filePath)) {
          this.output.appendLine(
            `[readTarget] parsed state: ${parsed.filePath}:${parsed.line}:${parsed.col} (selLines=${parsed.selectionLineStart ?? '-'}-${parsed.selectionLineEnd ?? '-'})`
          );
          return parsed;
        }
        this.output.appendLine(
          `[readTarget] no usable buffer name in state file (${content.length} bytes), falling back to lastKnownTarget`
        );
      } else {
        this.output.appendLine('[readTarget] state file missing, falling back to lastKnownTarget');
      }
    } catch (err) {
      this.output.appendLine(`[readTarget] error reading state file: ${String(err)}`);
    }

    if (this.lastKnownTarget && isExistingFile(this.lastKnownTarget.filePath)) {
      this.output.appendLine(
        `[readTarget] fallback target: ${this.lastKnownTarget.filePath}:${this.lastKnownTarget.line}:${this.lastKnownTarget.col}`
      );
      return this.lastKnownTarget;
    }
    return undefined;
  }
}

function extractEditorSelectionSpec(editor: vscode.TextEditor): EditorSelectionSpec {
  const sel = editor.selection;
  if (sel.isEmpty) {
    return {
      openLine: sel.active.line + 1,
      openCol: sel.active.character + 1,
      extensionKeys: [],
      isReversed: false,
    };
  }

  const start = sel.start;
  const end = sel.end;
  const startLine1 = start.line + 1;
  const startCol1 = start.character + 1;

  let incEndLine1 = startLine1;
  let incEndCol1 = startCol1;
  if (end.character > 0) {
    incEndLine1 = end.line + 1;
    incEndCol1 = end.character;
  } else if (end.line > start.line) {
    incEndLine1 = end.line;
    incEndCol1 = editor.document.lineAt(end.line - 1).text.length + 1;
  }

  return {
    openLine: startLine1,
    openCol: startCol1,
    extensionKeys: buildHelixSelectionExtensionKeys(startLine1, startCol1, incEndLine1, incEndCol1),
    isReversed: sel.isReversed,
  };
}

function findTabForUri(uri: vscode.Uri): vscode.Tab | undefined {
  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (
    activeTab &&
    activeTab.input instanceof vscode.TabInputText &&
    activeTab.input.uri.toString() === uri.toString()
  ) {
    return activeTab;
  }

  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString()) {
        return tab;
      }
    }
  }
  return undefined;
}

async function closeTabSafely(tab: vscode.Tab | undefined): Promise<void> {
  if (!tab) {
    return;
  }
  try {
    await vscode.window.tabGroups.close(tab, true);
  } catch {
    // Tab may already have been closed by the user.
  }
}

function tabsForUri(uri: vscode.Uri): vscode.Tab[] {
  return tabsForKey(uri.toString());
}

/** The text tabs showing the document with this URI (as a string), in every group. */
function tabsForKey(key: string): vscode.Tab[] {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key);
}

/** Whether the document with this URI holds text that is not on disk. */
function holdsUnsavedText(key: string): boolean {
  return (
    tabsForKey(key).some((tab) => tab.isDirty) ||
    vscode.workspace.textDocuments.some((doc) => doc.uri.toString() === key && (doc.isDirty || doc.isUntitled))
  );
}

async function closeTabsSafely(tabs: vscode.Tab[]): Promise<void> {
  if (tabs.length === 0) {
    return;
  }
  try {
    await vscode.window.tabGroups.close(tabs, true);
  } catch {
    // Some may already have been closed by the user.
  }
}

/**
 * Describes an open text document for `planTabCarry`. An untitled document
 * whose URI carries an absolute path already knows where it will be saved
 * (that is how a Helix buffer for a file not on disk comes back).
 */
function describeTab(uri: vscode.Uri, tabIsDirty: boolean, isActive: boolean, excluded: boolean): TabCarryCandidate {
  const loaded = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
  const isUntitled = uri.scheme === 'untitled';
  return {
    key: uri.toString(),
    scheme: uri.scheme,
    fsPath:
      uri.scheme === 'file' ? uri.fsPath : isUntitled && uri.path.startsWith('/') ? uri.with({ scheme: 'file' }).fsPath : undefined,
    isDirty: tabIsDirty || (loaded?.isDirty ?? false),
    isEmpty: isUntitled && loaded !== undefined ? loaded.getText() === '' : undefined,
    isActive,
    excluded,
  };
}

/**
 * Discards and closes the untitled document in the active tab, which must be
 * `doc`, without asking: `files.revert` does nothing to untitled documents,
 * and closing one with text asks whether to save it. `true` once no tab shows
 * it any more.
 */
async function closeActiveUntitled(doc: vscode.TextDocument): Promise<boolean> {
  if (!doc.isUntitled || !isActiveTabDocument(doc)) {
    return false;
  }
  await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  const deadline = Date.now() + REVERT_SETTLE_TIMEOUT_MS;
  while (tabsForUri(doc.uri).length > 0 && Date.now() < deadline) {
    await delay(15);
  }
  return tabsForUri(doc.uri).length === 0;
}

function configuredEnterScope(): EnterScope {
  return vscode.workspace.getConfiguration('helixToggle').get<string>('enterWith') === 'allTabs' ? 'all' : 'active';
}

function readDiskInfo(filePath: string): { endsWithNewline: boolean; hash: string | undefined } {
  try {
    const data = fs.readFileSync(filePath);
    return {
      endsWithNewline: data.length > 0 && data[data.length - 1] === 0x0a,
      hash: crypto.createHash('sha256').update(data).digest('hex'),
    };
  } catch {
    // No file yet: Helix opens such a path as a buffer holding one line ending.
    return { endsWithNewline: true, hash: undefined };
  }
}

/**
 * Whether `doc` is the active tab of the active editor group. That, and not
 * `window.activeTextEditor`, is what commands such as `files.revert` act on;
 * the two can disagree (focus elsewhere, a window in the background), and a
 * revert aimed by the wrong one discards another file's unsaved changes.
 */
function isActiveTabDocument(doc: vscode.TextDocument): boolean {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  return input instanceof vscode.TabInputText && input.uri.toString() === doc.uri.toString();
}

/**
 * The text editor shown in the active tab of the active editor group, for the
 * same reason as `isActiveTabDocument`.
 */
function activeTabEditor(): vscode.TextEditor | undefined {
  const group = vscode.window.tabGroups.activeTabGroup;
  const input = group.activeTab?.input;
  if (!(input instanceof vscode.TabInputText)) {
    return undefined;
  }
  const key = input.uri.toString();
  const matches = (editor: vscode.TextEditor): boolean => editor.document.uri.toString() === key;
  const active = vscode.window.activeTextEditor;
  if (active && matches(active) && active.viewColumn === group.viewColumn) {
    return active;
  }
  return (
    vscode.window.visibleTextEditors.find((editor) => matches(editor) && editor.viewColumn === group.viewColumn) ??
    vscode.window.visibleTextEditors.find(matches)
  );
}

/**
 * Discards the unsaved changes of `doc`, which must be the active tab's
 * document and currently hold `text`. `true` once VS Code reports it clean.
 *
 * The revert command can return before the extension host hears that the
 * document is clean, so the flag is given a moment to arrive. If the document
 * really stays unsaved it is left holding `text`, whatever the revert did.
 */
async function revertActiveDocument(doc: vscode.TextDocument, text: string): Promise<boolean> {
  if (!isActiveTabDocument(doc)) {
    return false;
  }
  await vscode.commands.executeCommand('workbench.action.files.revert');
  const deadline = Date.now() + REVERT_SETTLE_TIMEOUT_MS;
  while (doc.isDirty && Date.now() < deadline) {
    await delay(15);
  }
  if (!doc.isDirty) {
    return true;
  }
  if (doc.getText() !== text) {
    await replaceDocumentText(doc, text);
  }
  return false;
}

/**
 * Replaces the whole text of `doc` and confirms it took. The document becomes
 * unsaved; nothing is written to disk.
 */
async function replaceDocumentText(doc: vscode.TextDocument, text: string): Promise<boolean> {
  const edit = new vscode.WorkspaceEdit();
  const whole = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
  edit.replace(doc.uri, whole, text);
  const applied = await vscode.workspace.applyEdit(edit);
  return applied && sameText(doc.getText(), text);
}

/**
 * Opens `doc` as a tab without activating it, so the editor the user is
 * looking at stays put.
 */
async function showInBackground(
  doc: vscode.TextDocument,
  viewColumn: vscode.ViewColumn | undefined,
  cursor: HelixTarget | undefined
): Promise<void> {
  let selection: vscode.Range | undefined;
  if (cursor) {
    const pos = clampPosition(cursor.line, cursor.col, doc.lineCount, (l) => doc.lineAt(l).text.length);
    const vsPos = new vscode.Position(pos.line, pos.character);
    selection = new vscode.Range(vsPos, vsPos);
  }
  try {
    // `background` is honoured by the built-in command although the typed API
    // (`showTextDocument`) has no equivalent.
    await vscode.commands.executeCommand('vscode.open', doc.uri, {
      viewColumn,
      preview: false,
      preserveFocus: true,
      background: true,
      selection,
    });
  } catch {
    await vscode.window.showTextDocument(doc, { viewColumn, preview: false, preserveFocus: true, selection });
  }
}

/**
 * The editor column of the focused terminal tab, when the Helix tab has focus.
 */
function activeTerminalTabColumn(): vscode.ViewColumn | undefined {
  const group = vscode.window.tabGroups.activeTabGroup;
  return group.activeTab?.input instanceof vscode.TabInputTerminal ? group.viewColumn : undefined;
}

/** The document VS Code already hands to extensions for `uri`, without asking it to open one. */
function syncedDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  const key = uri.toString();
  return vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === key);
}

/** The visible editor showing `doc`, the active one first. */
function editorForDocument(doc: vscode.TextDocument): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active?.document === doc) {
    return active;
  }
  return vscode.window.visibleTextEditors.find((editor) => editor.document === doc);
}

/** `isFocusedBuffer` for a buffer on its way back, with or without its text. */
function isFocusedReturning(entry: ReturningBuffer, focused: HelixBufferState): boolean {
  if (entry.kind === 'clean') {
    return focused.kind === 'file' && entry.target.filePath === focused.target.filePath;
  }
  return isFocusedBuffer(entry.buffer.state, focused);
}

/**
 * Whether a buffer met in the walk is the one that had focus when the exit
 * began. Files are told apart by path. Scratch buffers have no identity, but
 * nothing moved the focused one's cursor since, so the first scratch buffer
 * with that cursor is taken; if two share it, either may get the focus.
 */
function isFocusedBuffer(walked: HelixBufferState, focused: HelixBufferState): boolean {
  if (walked.kind === 'file' && focused.kind === 'file') {
    return walked.target.filePath === focused.target.filePath;
  }
  return (
    walked.kind === 'scratch' &&
    focused.kind === 'scratch' &&
    walked.line === focused.line &&
    walked.col === focused.col
  );
}

/**
 * Quit command for the exits that cannot carry unsaved text: Helix writes its
 * buffers, unless the user explicitly turned `helixToggle.saveOnExit` off, in
 * which case Helix refuses to quit while buffers are unsaved.
 */
function legacyQuitCommand(): string {
  const inspected = vscode.workspace.getConfiguration('helixToggle').inspect<boolean>('saveOnExit');
  const explicit =
    inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
  return explicit === false ? ':qa\r' : ':wqa\r';
}
