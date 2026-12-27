import * as path from 'path';

export const ENV_START_MARKER = '__HX_ENV_START__';
export const ENV_END_MARKER = '__HX_ENV_END__';

export interface HelixTarget {
  filePath: string;
  line: number;
  col: number;
  selectionLineStart?: number;
  selectionLineEnd?: number;
}

export interface SelectionOffsets {
  anchorOffset: number;
  activeOffset: number;
}

/**
 * Extracts and parses a JSON environment map enclosed between explicit markers
 * to discard any shell startup banner noise on stdout.
 */
export function parseMarkedEnvJson(stdout: string): Record<string, string> | null {
  const startIdx = stdout.indexOf(ENV_START_MARKER);
  if (startIdx === -1) {
    return null;
  }
  const payloadStart = startIdx + ENV_START_MARKER.length;
  const endIdx = stdout.indexOf(ENV_END_MARKER, payloadStart);
  if (endIdx === -1) {
    return null;
  }

  const rawJson = stdout.slice(payloadStart, endIdx).trim();
  if (!rawJson) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key === 'ELECTRON_RUN_AS_NODE') {
        continue;
      }
      if (typeof value === 'string') {
        env[key] = value;
      }
    }
    return env;
  } catch {
    return null;
  }
}

export interface HelixVersion {
  major: number;
  minor: number;
}

export const STATE_END_MARKER = 'HXEND';
const BUFFER_NAME_MARKER = 'HXBUFNAME:';

/**
 * Parses `hx --version` output such as `helix 25.07.1 (a05c151b)`.
 */
export function parseHelixVersion(stdout: string): HelixVersion | null {
  const match = /helix\s+(\d+)\.(\d+)/i.exec(stdout);
  if (!match) {
    return null;
  }
  return { major: Number.parseInt(match[1], 10), minor: Number.parseInt(match[2], 10) };
}

/**
 * Helix 25.07 introduced the command-line parser with `%{...}` / `%sh{...}`
 * expansions and `""` quote doubling. Unknown versions (custom builds) are
 * treated as modern.
 */
export function isModernHelix(version: HelixVersion | null | undefined): boolean {
  if (!version) {
    return true;
  }
  return version.major > 25 || (version.major === 25 && version.minor >= 7);
}

/**
 * Returns `true` when `value` contains characters that would submit or corrupt
 * a Helix command-line prompt when typed through the terminal.
 */
export function hasControlChars(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Escapes a string for a double-quoted argument on Helix >= 25.07: quotes are
 * doubled and `%` is doubled so `%sh{...}` / `%{...}` are never expanded.
 * Backslashes are literal inside quotes and must not be touched.
 */
export function escapeHelixQuotedArg(value: string): string {
  return value.replace(/%/g, '%%').replace(/"/g, '""');
}

/**
 * Escapes a string for a double-quoted argument on Helix < 25.07 (shellwords
 * parser with backslash escapes and no expansions).
 */
export function escapeHelixLegacyQuotedArg(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Temporary paths are embedded unescaped inside shell command strings, so they
 * are only accepted when made of characters that are inert for the shell and
 * for Helix's own `%` expansion parser.
 */
export function isShellSafePath(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!filePath) {
    return false;
  }
  if (platform === 'win32') {
    return /^[A-Za-z0-9_\-.\\/: ~+=,@]+$/.test(filePath);
  }
  return /^[A-Za-z0-9_\-./ ~+=,@]+$/.test(filePath);
}

/**
 * Builds a Helix `:open` command where `:line:col` remains inside the double
 * quotes so paths containing spaces are parsed as a single argument. Returns
 * `null` when the path cannot be typed safely into the prompt.
 */
export function buildHelixOpenCommand(
  filePath: string,
  line: number,
  col: number,
  modern = true
): string | null {
  if (!filePath || hasControlChars(filePath)) {
    return null;
  }
  const safeLine = Number.isFinite(line) && line >= 1 ? Math.floor(line) : 1;
  const safeCol = Number.isFinite(col) && col >= 1 ? Math.floor(col) : 1;
  const target = `${filePath}:${safeLine}:${safeCol}`;
  const escaped = modern ? escapeHelixQuotedArg(target) : escapeHelixLegacyQuotedArg(target);
  return `:open "${escaped}"\r`;
}

/** Opens a new, focused scratch buffer: where an untitled VS Code document goes. */
export const HELIX_NEW_SCRATCH_COMMAND = ':new\r';

/**
 * Closes every buffer that has no unsaved changes and keeps the rest: without
 * `!`, Helix refuses to close a modified buffer and moves on to the next one.
 * Nothing is written to disk. This is how the exit tells clean buffers from
 * modified ones without reading their text.
 */
export const HELIX_CLOSE_CLEAN_BUFFERS_COMMAND = ':buffer-close-all\r';

/**
 * Builds a Helix (>= 25.07) `:buffer-close` command for the buffer of
 * `filePath`, whichever buffer has focus. Returns `null` when the path cannot
 * be typed safely into the prompt.
 */
export function buildHelixBufferCloseCommand(filePath: string): string | null {
  if (!filePath || hasControlChars(filePath)) {
    return null;
  }
  return `:buffer-close "${escapeHelixQuotedArg(filePath)}"\r`;
}

/**
 * Builds a Helix (>= 25.07) command that writes cwd, cursor line, cursor
 * column, selection line bounds, the buffer name and an end marker to
 * `tempFilePath`.
 *
 * Only numeric variables are interpolated into shell syntax. `%{buffer_name}`
 * is placed after `exit;#` so the shell never parses it as code: the script
 * reads it back as data from its own `-c` string (`$ZSH_EXECUTION_STRING`,
 * `$BASH_EXECUTION_STRING`, or `/proc/$$/cmdline`). Shells that expose none of
 * these write an empty name, which makes the caller fall back to the last file
 * it opened itself.
 *
 * Returns `null` when `tempFilePath` is not safe to embed.
 */
export function buildHelixStateCaptureCommand(
  tempFilePath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!isShellSafePath(tempFilePath, platform)) {
    return null;
  }
  const numeric = ['cursor_line', 'cursor_column', 'selection_line_start', 'selection_line_end'];
  if (platform === 'win32') {
    // cmd.exe: inside double quotes `& | < > ^` are literal, and Windows file
    // names cannot contain `"`. The quotes are stripped by the parser.
    const echoes = numeric.map((name) => `echo %{${name}}`).join('& ');
    return `:echo %sh{(cd & ${echoes}& echo "%{buffer_name}"& echo ${STATE_END_MARKER})>"${tempFilePath}"}\r`;
  }
  const echoes = numeric.map((name) => `echo %{${name}};`).join('');
  // `HXBUFNAM[E]:` matches the marker without containing it literally, so the
  // first literal occurrence in the script is the one inside the comment.
  const marker = BUFFER_NAME_MARKER;
  const pattern = `${marker.slice(0, -2)}[${marker.slice(-2, -1)}]${marker.slice(-1)}`;
  return (
    ':echo %sh{' +
    'S=$ZSH_EXECUTION_STRING$BASH_EXECUTION_STRING;' +
    '[ -n "$S" ]||{ [ -r /proc/$$/cmdline ]&&S=$(tr -d "\\0" </proc/$$/cmdline);};' +
    `{ pwd;${echoes}printf "%%s\\n" "\${S#*${pattern}}";echo ${STATE_END_MARKER};}>"${tempFilePath}";` +
    `exit;#${marker}%{buffer_name}}\r`
  );
}

/**
 * Builds a Helix `:pipe-to` command that writes the raw primary selection
 * bytes to `selFilePath` without modifying the buffer. Nothing from the buffer
 * or its name reaches shell syntax. Returns `null` for unsafe paths.
 */
export function buildHelixSelectionCaptureCommand(
  selFilePath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!isShellSafePath(selFilePath, platform)) {
    return null;
  }
  if (platform === 'win32') {
    return `:pipe-to findstr "^">"${selFilePath}"\r`;
  }
  return `:pipe-to cat>"${selFilePath}"\r`;
}

/**
 * Builds a Helix `:pipe` command that replaces the current selection with the
 * contents of `payloadPath`. The text Helix pipes in is drained first, so a
 * large selection never ends in a broken pipe. POSIX shells only: returns
 * `null` on Windows and for unsafe paths.
 *
 * Helix strips one trailing line ending from the output when the replaced
 * text did not end in `\n`; see `compensatePipeTrailingNewline`.
 */
export function buildHelixInjectCommand(
  payloadPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'win32' || !isShellSafePath(payloadPath, platform)) {
    return null;
  }
  return `:pipe cat>/dev/null;cat "${payloadPath}"\r`;
}

/**
 * Builds a Helix `:pipe-to` command that writes the current selection to
 * `outPath` through a temporary name, so the file only appears once it is
 * complete. POSIX shells only: returns `null` on Windows and for unsafe paths.
 */
export function buildHelixBufferCaptureCommand(
  outPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'win32' || !isShellSafePath(outPath, platform)) {
    return null;
  }
  return `:pipe-to cat>"${outPath}.tmp"&&mv "${outPath}.tmp" "${outPath}"\r`;
}

/**
 * Helix's `:pipe` removes one trailing `\n` (and its `\r`) from the command
 * output when the text it replaces does not end in `\n`. Returns the payload
 * to write so that the buffer ends up holding exactly `text`.
 */
export function compensatePipeTrailingNewline(text: string, replacedEndsWithNewline: boolean): string {
  if (replacedEndsWithNewline || !text.endsWith('\n')) {
    return text;
  }
  return text + (text.endsWith('\r\n') ? '\r\n' : '\n');
}

/**
 * Normal-mode keys that collapse the selection onto 1-based `line`:`col`.
 * Relies on Helix's default `gg` and `l`.
 */
export function buildHelixGotoKeys(line: number, col: number): string {
  const safeLine = Number.isFinite(line) && line >= 1 ? Math.floor(line) : 1;
  const safeCol = Number.isFinite(col) && col >= 1 ? Math.floor(col) : 1;
  return `${safeLine}gg${safeCol > 1 ? `${safeCol - 1}l` : ''}`;
}

/**
 * Rewrites a typed `:command\r` so its body reaches Helix as one bracketed
 * paste. Typed character by character, every key makes the prompt recompute
 * its completions (for shell commands, a scan of every program in `PATH`),
 * which costs most of a second per command; a paste is handled in one go.
 * Helix always enables bracketed paste. Commands that are not of that shape,
 * or that carry control characters, are returned unchanged.
 */
export function toHelixPaste(command: string): string {
  if (!command.startsWith(':') || !command.endsWith('\r')) {
    return command;
  }
  const body = command.slice(1, -1);
  if (!body || hasControlChars(body)) {
    return command;
  }
  return `:\x1b[200~${body}\x1b[201~\r`;
}

/**
 * Text of the sentinel buffer. Reading a buffer relies on Helix's default `%`
 * (select all); a remapped `%` would hand back a fragment that looks like a
 * whole buffer. Capturing this known, multi-line text first proves that `%`
 * selects everything before any other capture is trusted.
 */
export function buildHelixSentinelText(id: string): string {
  return `helix-toggle sentinel\n${id}\nend of sentinel\n`;
}

export const HELIX_TAB_TITLE = 'Helix';

/** Translated words of the Helix tab title (see messages.ts). */
export interface TabTitleLabels {
  untitled: string;
  files: (count: number) => string;
}

/**
 * Title of the Helix terminal tab, after what the extension handed to Helix in
 * this session: `Helix - <file name>` for one file, `Helix - Untitled` for
 * one untitled buffer, `Helix - <n> files` for more than one, plain `Helix`
 * for none. Paths are counted once each.
 */
export function buildHelixTabTitle(
  filePaths: readonly string[],
  untitledCount: number,
  labels: TabTitleLabels
): string {
  const files = new Set(filePaths.filter((filePath) => filePath !== ''));
  const scratch = Number.isFinite(untitledCount) && untitledCount > 0 ? Math.floor(untitledCount) : 0;
  const total = files.size + scratch;
  if (total > 1) {
    return `${HELIX_TAB_TITLE} - ${labels.files(total)}`;
  }
  if (scratch === 1) {
    return `${HELIX_TAB_TITLE} - ${labels.untitled}`;
  }
  const lastSegment = [...files][0]?.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const baseName = lastSegment.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return baseName ? `${HELIX_TAB_TITLE} - ${baseName}` : HELIX_TAB_TITLE;
}

export function isInsideGitDir(filePath: string): boolean {
  return filePath.split(/[\\/]/).includes('.git');
}

/** One editor tab as the controller sees it, for `planTabCarry`. */
export interface TabCarryCandidate {
  /** The document URI as a string; tabs that share it are one document. */
  key: string;
  scheme: string;
  /**
   * The file path: of the file for `file`, of the file it will be saved as for
   * an untitled document that already has one.
   */
  fsPath?: string;
  isDirty: boolean;
  /** Untitled documents only: whether it holds no text at all. */
  isEmpty?: boolean;
  isActive: boolean;
  /** The controller keeps this document out of Helix whatever it is. */
  excluded?: boolean;
}

/**
 * How a document enters Helix:
 * - `file`: a file as it is on disk, given to hx or `:open`ed;
 * - `unsavedFile`: the same, then its unsaved text is injected;
 * - `pathedUntitled`: an untitled document that knows its future path, opened
 *   as a buffer for that path (not on disk yet) and given its text;
 * - `scratch`: an untitled document with no path, given to a new scratch
 *   buffer (`:new`).
 */
export type TabCarryKind = 'file' | 'unsavedFile' | 'pathedUntitled' | 'scratch';

export interface TabCarryItem {
  key: string;
  kind: TabCarryKind;
  /** Set for every kind but `scratch`. */
  fsPath?: string;
  isActive: boolean;
}

export interface TabCarryPlan {
  /** In tab order, one entry per document. */
  items: TabCarryItem[];
  /** Empty untitled documents: closed, since there is nothing to carry. */
  closeOnly: string[];
  /** Documents that could have gone but were left in VS Code. */
  leftBehind: number;
}

/**
 * Decides which open documents go to Helix and how. Documents that hold text
 * VS Code has not saved only go where that text can be carried
 * (`canCarryUnsaved`); otherwise they stay in VS Code, unsaved. Files inside
 * `.git/` and paths that cannot be typed into Helix's prompt stay too, except
 * the active one when `exemptActive` says the user asked for it by name (the
 * toggle on that very tab); and anything that is neither a file nor untitled
 * (diffs, notebooks, settings) is not considered at all. At most `limit`
 * documents go, the active one always among them.
 */
export function planTabCarry(
  candidates: readonly TabCarryCandidate[],
  options: { canCarryUnsaved: boolean; limit: number; exemptActive?: boolean }
): TabCarryPlan {
  const merged = new Map<string, TabCarryCandidate>();
  for (const candidate of candidates) {
    const seen = merged.get(candidate.key);
    if (seen) {
      seen.isActive ||= candidate.isActive;
      seen.isDirty ||= candidate.isDirty;
    } else {
      merged.set(candidate.key, { ...candidate });
    }
  }

  const items: TabCarryItem[] = [];
  const closeOnly: string[] = [];
  let leftBehind = 0;
  const typeable = (filePath: string | undefined): filePath is string =>
    filePath !== undefined && !isInsideGitDir(filePath) && buildHelixOpenCommand(filePath, 1, 1) !== null;

  for (const tab of merged.values()) {
    if (tab.scheme !== 'file' && tab.scheme !== 'untitled') {
      continue;
    }
    if (tab.excluded) {
      leftBehind++;
      continue;
    }
    const exempt = options.exemptActive === true && tab.isActive;
    if (tab.scheme === 'file') {
      if (tab.fsPath === undefined || (!exempt && !typeable(tab.fsPath)) || (tab.isDirty && !options.canCarryUnsaved)) {
        leftBehind++;
        continue;
      }
      items.push({ key: tab.key, kind: tab.isDirty ? 'unsavedFile' : 'file', fsPath: tab.fsPath, isActive: tab.isActive });
      continue;
    }
    if (tab.isEmpty) {
      // VS Code counts some empty untitled documents as unsaved (one with a
      // path, one made with initial content); there is still nothing to lose.
      closeOnly.push(tab.key);
      continue;
    }
    if (!options.canCarryUnsaved) {
      leftBehind++;
      continue;
    }
    if (tab.fsPath !== undefined) {
      if (!exempt && !typeable(tab.fsPath)) {
        leftBehind++;
        continue;
      }
      items.push({ key: tab.key, kind: 'pathedUntitled', fsPath: tab.fsPath, isActive: tab.isActive });
    } else {
      items.push({ key: tab.key, kind: 'scratch', isActive: tab.isActive });
    }
  }

  const limit = Math.max(1, Math.floor(options.limit));
  if (items.length > limit) {
    const activeIndex = items.findIndex((item) => item.isActive);
    const kept = items.slice(0, limit);
    if (activeIndex >= limit) {
      kept[limit - 1] = items[activeIndex];
    }
    leftBehind += items.length - kept.length;
    return { items: kept, closeOnly, leftBehind };
  }
  return { items, closeOnly, leftBehind };
}

/**
 * Compares two texts ignoring the difference between `\r\n` and `\n`.
 */
export function sameText(a: string, b: string): boolean {
  return a === b || a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}

/**
 * A scratch buffer nobody typed into holds nothing, or the single line ending
 * Helix creates it with.
 */
export function isEmptyScratchText(text: string): boolean {
  return text === '' || text === '\n' || text === '\r\n';
}

/** The language an untitled document had when it entered Helix as a scratch buffer. */
export interface ScratchLanguage {
  text: string;
  languageId: string;
}

/**
 * Pairs the scratch buffers coming back from Helix (their texts, in walk
 * order) with the languages untitled documents had when they went in (in the
 * order they were typed). A buffer still holding exactly the text it was given
 * gets that document's language, each used once; line endings and one final
 * line ending do not count. The rest pair up in order, but only when as many
 * came back as went in: otherwise Helix's buffers no longer tell which was
 * which, and they get none. Returns one language id, or `undefined`, per
 * returning buffer.
 */
export function matchScratchLanguages(
  handed: readonly ScratchLanguage[],
  returning: readonly string[]
): (string | undefined)[] {
  const normalize = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  const result: (string | undefined)[] = returning.map(() => undefined);
  const used = handed.map(() => false);
  returning.forEach((text, i) => {
    const normalized = normalize(text);
    const j = handed.findIndex((h, k) => !used[k] && normalize(h.text) === normalized);
    if (j !== -1) {
      used[j] = true;
      result[i] = handed[j].languageId;
    }
  });
  if (handed.length === returning.length) {
    const unusedHanded = handed.filter((_, k) => !used[k]);
    let next = 0;
    returning.forEach((_, i) => {
      if (result[i] === undefined && next < unusedHanded.length) {
        result[i] = unusedHanded[next++].languageId;
      }
    });
  }
  return result;
}

/** Unsaved text a file had when it entered Helix, kept in the session record. */
export interface SessionUnsavedFile {
  filePath: string;
  text: string;
  /** Hash of the file on disk at that moment; a different one now means it was written since. */
  diskHash?: string;
}

/** An untitled document that entered Helix, kept in the session record. */
export interface SessionUntitled {
  /** Where it was going to be saved, when it already knew. */
  futurePath?: string;
  text: string;
  languageId?: string;
}

/**
 * What a Helix session holds, written down while Helix is open so that the
 * next start of VS Code can bring it back. Helix has no session file and
 * cannot be asked anything while the window closes, so this is all there is.
 *
 * - `running`: Helix was open when this was written. Found at start-up, it
 *   means the window closed with Helix still open: the tabs Helix was handed
 *   are gone from VS Code, and so is whatever was edited inside Helix.
 * - `quit`: VS Code was quit from Helix after every buffer came back as a tab.
 *   VS Code restores those tabs by itself; they only have to go back in.
 */
export interface HelixSessionRecord {
  version: 1;
  state: 'running' | 'quit';
  /** `running`: the files Helix was handed, in order. */
  files: string[];
  /** `running`: the file Helix was on, as far as the extension knows. */
  focused?: HelixTarget;
  /** `running`: the editor column the Helix tab was in. */
  viewColumn?: number;
  /** `running`: the Language Mode each handed file had, by path. */
  languages: Record<string, string>;
  /** `running`: text that entered Helix unsaved. */
  unsavedFiles: SessionUnsavedFile[];
  /** `running`: untitled documents that entered Helix. */
  untitled: SessionUntitled[];
  /** `quit`: URIs of the tabs Helix's buffers came back as, in Helix's order. */
  tabs: string[];
  /** `quit`: the ones among `tabs` that held unsaved text. */
  unsavedTabs: string[];
  /** `quit`: the tab that had focus. */
  focusedTab?: string;
}

export const HELIX_SESSION_VERSION = 1;

/**
 * Reads a session record back from storage. Anything that is not a record of
 * this version gives `undefined`; inside one, entries that are not what they
 * should be are dropped rather than trusted.
 */
export function parseHelixSessionRecord(value: unknown): HelixSessionRecord | undefined {
  if (!isPlainObject(value) || value.version !== HELIX_SESSION_VERSION) {
    return undefined;
  }
  if (value.state !== 'running' && value.state !== 'quit') {
    return undefined;
  }
  const strings = (list: unknown): string[] =>
    Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
  const optionalString = (entry: unknown): string | undefined =>
    typeof entry === 'string' && entry.length > 0 ? entry : undefined;
  const position = (entry: unknown): number =>
    typeof entry === 'number' && Number.isFinite(entry) && entry >= 1 ? Math.floor(entry) : 1;

  const record: HelixSessionRecord = {
    version: HELIX_SESSION_VERSION,
    state: value.state,
    files: strings(value.files),
    languages: {},
    unsavedFiles: [],
    untitled: [],
    tabs: strings(value.tabs),
    unsavedTabs: strings(value.unsavedTabs),
  };
  if (isPlainObject(value.focused) && typeof value.focused.filePath === 'string' && value.focused.filePath.length > 0) {
    record.focused = {
      filePath: value.focused.filePath,
      line: position(value.focused.line),
      col: position(value.focused.col),
    };
  }
  if (typeof value.viewColumn === 'number' && Number.isInteger(value.viewColumn) && value.viewColumn >= 1) {
    record.viewColumn = value.viewColumn;
  }
  if (isPlainObject(value.languages)) {
    for (const [filePath, languageId] of Object.entries(value.languages)) {
      if (typeof languageId === 'string' && languageId.length > 0) {
        record.languages[filePath] = languageId;
      }
    }
  }
  for (const entry of Array.isArray(value.unsavedFiles) ? value.unsavedFiles : []) {
    if (isPlainObject(entry) && typeof entry.filePath === 'string' && entry.filePath.length > 0 && typeof entry.text === 'string') {
      record.unsavedFiles.push({ filePath: entry.filePath, text: entry.text, diskHash: optionalString(entry.diskHash) });
    }
  }
  for (const entry of Array.isArray(value.untitled) ? value.untitled : []) {
    if (isPlainObject(entry) && typeof entry.text === 'string') {
      record.untitled.push({
        futurePath: optionalString(entry.futurePath),
        text: entry.text,
        languageId: optionalString(entry.languageId),
      });
    }
  }
  record.focusedTab = optionalString(value.focusedTab);
  return record;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Which files of a `running` record are reopened as tabs: each one once, in
 * the order Helix was handed them, and only those still on disk. The file
 * Helix was on gets the focus when it is still there; otherwise the first
 * one does, at its top.
 */
export function planSessionRestore(
  record: HelixSessionRecord,
  exists: (filePath: string) => boolean
): { files: string[]; focused: HelixTarget | undefined } {
  const files = [...new Set(record.files)].filter((filePath) => exists(filePath));
  const focused = record.focused;
  if (focused && exists(focused.filePath)) {
    if (!files.includes(focused.filePath)) {
      files.unshift(focused.filePath);
    }
    return { files, focused: { filePath: focused.filePath, line: focused.line, col: focused.col } };
  }
  return { files, focused: files.length > 0 ? { filePath: files[0], line: 1, col: 1 } : undefined };
}

/** A Helix buffer whose text was read through the shell. */
export interface CapturedBuffer {
  state: HelixBufferState;
  text: string;
}

/**
 * A Helix buffer on its way back to VS Code: either its text, or for a file on
 * disk that Helix holds without changes, only where it is and the cursor.
 */
export type ReturningBuffer =
  | { kind: 'text'; buffer: CapturedBuffer }
  | { kind: 'clean'; target: HelixTarget };

/**
 * Puts together what the exit learned about Helix's buffers, in Helix's order.
 *
 * `listed` is every buffer, from the walk made before the clean ones were
 * closed. `remaining` holds the buffers still open afterwards (the modified
 * ones), with their text, in their order. `preCaptured` holds text read before
 * the close, by path. A file in neither, still on disk, comes back as `clean`.
 * A scratch buffer that was closed had no changes, so nothing in it.
 *
 * Files are matched by path and keep the cursor they were listed with. Scratch
 * buffers have no name, so they are matched in order by cursor, which closing
 * other buffers does not move (their text is only read in the second walk). A remaining
 * buffer that matches nothing listed is still returned, at the end: text
 * Helix holds is never dropped.
 */
export function planReturningBuffers(
  listed: readonly HelixBufferState[],
  remaining: readonly CapturedBuffer[],
  preCaptured: ReadonlyMap<string, string>,
  isOnDisk: (filePath: string) => boolean
): ReturningBuffer[] {
  const used = remaining.map(() => false);
  const remainingFile = new Map<string, number>();
  remaining.forEach((buffer, i) => {
    if (buffer.state.kind === 'file' && !remainingFile.has(buffer.state.target.filePath)) {
      remainingFile.set(buffer.state.target.filePath, i);
    }
  });
  let nextScratch = 0;
  const plan: ReturningBuffer[] = [];

  for (const state of listed) {
    if (state.kind === 'scratch') {
      while (nextScratch < remaining.length && remaining[nextScratch].state.kind !== 'scratch') {
        nextScratch++;
      }
      const candidate = remaining[nextScratch];
      if (
        candidate &&
        candidate.state.kind === 'scratch' &&
        candidate.state.line === state.line &&
        candidate.state.col === state.col
      ) {
        used[nextScratch] = true;
        plan.push({ kind: 'text', buffer: candidate });
        nextScratch++;
      }
      continue;
    }
    const filePath = state.target.filePath;
    const index = remainingFile.get(filePath);
    if (index !== undefined && !used[index]) {
      used[index] = true;
      // The cursor as listed: reading a buffer's text before the close
      // selected all of it, which moved its cursor in the second walk.
      plan.push({ kind: 'text', buffer: { state, text: remaining[index].text } });
      continue;
    }
    if (index !== undefined) {
      // The same file listed twice: it already has its entry.
      continue;
    }
    const text = preCaptured.get(filePath);
    if (text !== undefined) {
      plan.push({ kind: 'text', buffer: { state, text } });
    } else if (isOnDisk(filePath)) {
      plan.push({ kind: 'clean', target: state.target });
    }
  }

  remaining.forEach((buffer, i) => {
    if (!used[i]) {
      plan.push({ kind: 'text', buffer });
    }
  });
  return plan;
}

/**
 * Reads `stty` output and tells whether the terminal left canonical mode,
 * which is what a full-screen program such as hx does before it reads keys.
 */
export function parseSttyRawMode(sttyOutput: string): boolean {
  return /(^|\s)-icanon(\s|;|$)/.test(sttyOutput);
}

/**
 * Returns `true` once the state file ends with the end marker line.
 */
export function isHelixStateFileComplete(content: string): boolean {
  return new RegExp(`(^|\\n)${STATE_END_MARKER}[ \\t]*\\r?\\n?$`).test(content);
}

/**
 * Parses the state file written by `buildHelixStateCaptureCommand` and resolves
 * the buffer name against the reported working directory. Returns `null` when
 * the file is incomplete or the shell could not report a usable buffer name.
 */
export function parseHelixStateFile(
  content: string,
  platform: NodeJS.Platform = process.platform,
  context: HelixPathContext = {}
): HelixTarget | null {
  const state = parseHelixBufferState(content, platform, context);
  return state?.kind === 'file' ? state.target : null;
}

/**
 * What the state file says about the focused buffer: a file with its cursor, or
 * a scratch buffer (which has no path, only a cursor).
 */
export type HelixBufferState =
  | { kind: 'file'; target: HelixTarget }
  | { kind: 'scratch'; line: number; col: number };

/**
 * What it takes to turn a Helix buffer name back into a path: Helix shortens
 * names, and undoing that needs to know the machine.
 */
export interface HelixPathContext {
  /** The home directory as hx sees it. Without it `~` is not expanded. */
  homeDir?: string;
  /** Whether a path exists. Without it a `~` name is taken to be under home. */
  exists?: (filePath: string) => boolean;
  /** Whether the extension itself handed this path to Helix. */
  isKnown?: (filePath: string) => boolean;
}

/**
 * The absolute path behind a `%{buffer_name}`. Helix reports a file under the
 * working directory relative to it, a file elsewhere under home as `~/...`,
 * and anything else in full. `~/...` therefore has two readings: the file under
 * home, or a file in a directory literally called `~` under the working
 * directory. Whichever of the two exists wins, home when neither does (a
 * buffer not written yet), and when both exist the one the extension opened
 * itself. `null` when that does not settle it either, or the name is unusable:
 * a guess could put one file's text into the other.
 */
export function resolveHelixBufferName(
  bufferName: string,
  cwd: string,
  context: HelixPathContext = {},
  platform: NodeJS.Platform = process.platform
): string | null {
  const literal = cwd ? path.resolve(cwd, bufferName) : bufferName;
  const separators = platform === 'win32' ? ['/', '\\'] : ['/'];
  const isHomeName = bufferName === '~' || (bufferName[0] === '~' && separators.includes(bufferName[1]));
  if (!isHomeName || !context.homeDir) {
    return path.isAbsolute(literal) ? literal : null;
  }
  const underHome = path.join(context.homeDir, bufferName.slice(2));
  if (!path.isAbsolute(underHome)) {
    return null;
  }
  if (!path.isAbsolute(literal) || literal === underHome || !context.exists) {
    return underHome;
  }
  const literalExists = context.exists(literal);
  if (!context.exists(underHome)) {
    return literalExists ? literal : underHome;
  }
  if (!literalExists) {
    return underHome;
  }
  const knowsHome = context.isKnown?.(underHome) ?? false;
  const knowsLiteral = context.isKnown?.(literal) ?? false;
  if (knowsHome === knowsLiteral) {
    return null;
  }
  return knowsHome ? underHome : literal;
}

/**
 * Like `parseHelixStateFile`, but tells a scratch buffer apart from a state
 * file that is incomplete or carries no usable buffer name (`null`).
 */
export function parseHelixBufferState(
  content: string,
  platform: NodeJS.Platform = process.platform,
  context: HelixPathContext = {}
): HelixBufferState | null {
  if (!isHelixStateFileComplete(content)) {
    return null;
  }
  const isWindows = platform === 'win32';
  const lines = (isWindows ? content.replace(/\r\n/g, '\n') : content).split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  // cwd + 4 numbers + at least one buffer-name line + end marker
  if (lines.length < 7) {
    return null;
  }
  lines.pop();

  const cwd = isWindows ? lines[0].trim() : lines[0];
  const lineNum = Number.parseInt(lines[1].trim(), 10);
  const colNum = Number.parseInt(lines[2].trim(), 10);
  const selStartNum = Number.parseInt(lines[3].trim(), 10);
  const selEndNum = Number.parseInt(lines[4].trim(), 10);

  let bufferName = lines.slice(5).join('\n');
  if (isWindows) {
    bufferName = bufferName.trim();
    if (bufferName.length >= 2 && bufferName.startsWith('"') && bufferName.endsWith('"')) {
      bufferName = bufferName.slice(1, -1);
    }
  }

  if (!bufferName) {
    return null;
  }

  const line = Number.isFinite(lineNum) && lineNum >= 1 ? lineNum : 1;
  const col = Number.isFinite(colNum) && colNum >= 1 ? colNum : 1;
  if (bufferName === '[scratch]') {
    return { kind: 'scratch', line, col };
  }

  const resolvedPath = resolveHelixBufferName(bufferName, cwd, context, platform);
  if (resolvedPath === null) {
    return null;
  }

  const target: HelixTarget = { filePath: resolvedPath, line, col };

  if (Number.isFinite(selStartNum) && selStartNum >= 1) {
    target.selectionLineStart = selStartNum;
  }
  if (Number.isFinite(selEndNum) && selEndNum >= 1) {
    target.selectionLineEnd = selEndNum;
  }

  return { kind: 'file', target };
}

/**
 * Converts 1-based Helix coordinates into 0-based VS Code cursor coordinates
 * clamped to valid document bounds.
 */
export function clampPosition(
  line1Based: number,
  col1Based: number,
  lineCount: number,
  lineLengthAt: (zeroBasedLine: number) => number
): { line: number; character: number } {
  if (lineCount <= 0) {
    return { line: 0, character: 0 };
  }
  const zeroLine = Math.max(0, Math.min(lineCount - 1, Math.floor(line1Based) - 1));
  const maxChar = Math.max(0, lineLengthAt(zeroLine));
  const zeroChar = Math.max(0, Math.min(maxChar, Math.floor(col1Based) - 1));
  return { line: zeroLine, character: zeroChar };
}

interface LineSpan {
  start: number;
  length: number;
  endWithNewline: number;
}

function computeLineSpans(docText: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let lineStart = 0;

  for (let i = 0; i < docText.length; i++) {
    const ch = docText[i];
    if (ch === '\r' && docText[i + 1] === '\n') {
      spans.push({ start: lineStart, length: i - lineStart, endWithNewline: i + 2 });
      i++;
      lineStart = i + 1;
    } else if (ch === '\n') {
      spans.push({ start: lineStart, length: i - lineStart, endWithNewline: i + 1 });
      lineStart = i + 1;
    }
  }

  spans.push({
    start: lineStart,
    length: docText.length - lineStart,
    endWithNewline: docText.length,
  });

  return spans;
}

/**
 * Reconstructs VS Code `anchor` and `active` document offsets from Helix's
 * cursor coordinates, selection line bounds, and optional raw selection text.
 */
export function resolveSelectionOffsets(
  docText: string,
  target: HelixTarget,
  rawSelectedText?: string
): SelectionOffsets {
  const spans = computeLineSpans(docText);
  const clamped = clampPosition(
    target.line,
    target.col,
    spans.length,
    (l) => spans[l].length
  );
  const cursorOffset = spans[clamped.line].start + clamped.character;

  const selStartLine1 = target.selectionLineStart ?? target.line;
  const selEndLine1 = target.selectionLineEnd ?? target.line;
  const spansMultipleLines = selStartLine1 !== selEndLine1;

  const normSel =
    rawSelectedText !== undefined && docText.includes('\r\n')
      ? rawSelectedText.replace(/\r?\n/g, '\r\n')
      : rawSelectedText;

  // Normal-mode collapsed cursor in Helix always covers 1 grapheme (or EOL newline).
  if (normSel !== undefined && (normSel.length <= 1 || normSel === '\r\n') && !spansMultipleLines) {
    return { anchorOffset: cursorOffset, activeOffset: cursorOffset };
  }

  if (normSel && normSel.length > 0) {
    // 1. Forward selection: Helix cursor sits on the final character of the selection.
    for (const delta of [1, 0, 2]) {
      const end = Math.min(docText.length, cursorOffset + delta);
      const start = end - normSel.length;
      if (start >= 0 && docText.slice(start, end) === normSel) {
        return { anchorOffset: start, activeOffset: end };
      }
    }

    // 2. Backward selection: Helix cursor sits on the first character of the selection.
    if (
      cursorOffset + normSel.length <= docText.length &&
      docText.slice(cursorOffset, cursorOffset + normSel.length) === normSel
    ) {
      return {
        anchorOffset: cursorOffset + normSel.length,
        activeOffset: cursorOffset,
      };
    }

    // 3. Fallback search restricted to the reported [selectionLineStart..selectionLineEnd] slice.
    const minLineIdx = Math.max(0, Math.min(spans.length - 1, Math.min(selStartLine1, selEndLine1) - 1));
    const maxLineIdx = Math.max(0, Math.min(spans.length - 1, Math.max(selStartLine1, selEndLine1) - 1));
    const rangeStart = spans[minLineIdx].start;
    const rangeEnd = spans[maxLineIdx].endWithNewline;

    let bestIdx = -1;
    let bestDist = Number.POSITIVE_INFINITY;
    let searchFrom = rangeStart;
    while (searchFrom <= rangeEnd - normSel.length) {
      const idx = docText.indexOf(normSel, searchFrom);
      if (idx === -1 || idx + normSel.length > rangeEnd) {
        break;
      }
      const dist = Math.abs(idx - cursorOffset);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
      searchFrom = idx + 1;
    }

    if (bestIdx !== -1) {
      return { anchorOffset: bestIdx, activeOffset: bestIdx + normSel.length };
    }
  }

  if (
    target.selectionLineStart !== undefined &&
    target.selectionLineEnd !== undefined &&
    target.selectionLineStart !== target.selectionLineEnd
  ) {
    const startIdx = Math.max(
      0,
      Math.min(spans.length - 1, Math.min(target.selectionLineStart, target.selectionLineEnd) - 1)
    );
    const endIdx = Math.max(
      0,
      Math.min(spans.length - 1, Math.max(target.selectionLineStart, target.selectionLineEnd) - 1)
    );
    return {
      anchorOffset: spans[startIdx].start,
      activeOffset: spans[endIdx].start + spans[endIdx].length,
    };
  }

  return { anchorOffset: cursorOffset, activeOffset: cursorOffset };
}

/**
 * Generates Helix Normal/Select-mode keystrokes to extend a selection from
 * `(startLine1, startCol1)` (where Helix opens) to inclusive `(inclusiveEndLine1, inclusiveEndCol1)`.
 */
export function buildHelixSelectionExtensionKeys(
  startLine1: number,
  startCol1: number,
  inclusiveEndLine1: number,
  inclusiveEndCol1: number
): string[] {
  if (inclusiveEndLine1 < startLine1) {
    return [];
  }
  if (inclusiveEndLine1 === startLine1) {
    if (inclusiveEndCol1 <= startCol1) {
      return [];
    }
    return ['v', `${inclusiveEndCol1 - startCol1}l`];
  }

  const keys = ['v', `${inclusiveEndLine1}gg`, 'gh'];
  if (inclusiveEndCol1 > 1) {
    keys.push(`${inclusiveEndCol1 - 1}l`);
  }
  return keys;
}

export const ISOLATION_SENTINEL_COMMAND = 'helixToggle.noop';
export const ISOLATION_OWNER_TTL_MS = 150_000;

/**
 * Identifies the window whose Helix session currently holds the temporarily
 * modified terminal settings. `at` is refreshed by a heartbeat.
 */
export interface IsolationOwner {
  sessionId: string;
  pid: number;
  host: string;
  at: number;
}

/**
 * A settings owner is alive while its heartbeat is fresh and, when it runs on
 * this machine, its extension host process still exists.
 */
export function isIsolationOwnerAlive(
  owner: IsolationOwner | undefined,
  selfHost: string,
  now: number,
  isPidAlive: (pid: number) => boolean,
  ttlMs: number = ISOLATION_OWNER_TTL_MS
): boolean {
  if (!owner || typeof owner.at !== 'number' || now - owner.at > ttlMs) {
    return false;
  }
  if (owner.host === selfHost) {
    return isPidAlive(owner.pid);
  }
  return true;
}

/**
 * Detects a `commandsToSkipShell` value written by Helix Toggle itself, so it is
 * never mistaken for the user's own configuration and backed up as such.
 */
export function looksIsolated(commandsToSkipShell: unknown): boolean {
  return Array.isArray(commandsToSkipShell) && commandsToSkipShell.includes(ISOLATION_SENTINEL_COMMAND);
}

/**
 * Builds the `terminal.integrated.commandsToSkipShell` value used while Helix
 * has focus: every VS Code default is negated so its keybinding reaches Helix,
 * except the kept ones, Helix Toggle's own commands, and whatever the user
 * explicitly listed in their own setting.
 */
export function buildIsolatedSkipShellList(
  defaults: readonly string[],
  kept: readonly string[],
  own: readonly string[],
  userEntries: unknown
): string[] {
  const userKept = Array.isArray(userEntries)
    ? userEntries.filter(
        (entry): entry is string => typeof entry === 'string' && entry.length > 0 && !entry.startsWith('-')
      )
    : [];
  const allowed = new Set<string>([...own, ...kept, ...userKept]);
  const negated = defaults.filter((command) => !allowed.has(command)).map((command) => `-${command}`);
  return [...new Set<string>([...own, ...kept, ...userKept, ...negated])];
}
