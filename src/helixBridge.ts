import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  buildHelixBufferCaptureCommand,
  buildHelixBufferCloseCommand,
  buildHelixInjectCommand,
  buildHelixOpenCommand,
  buildHelixSentinelText,
  buildHelixStateCaptureCommand,
  compensatePipeTrailingNewline,
  HelixBufferState,
  HelixPathContext,
  isHelixStateFileComplete,
  parseHelixBufferState,
  parseSttyRawMode,
  toHelixPaste,
} from './utils';

const STATE_STEP_TIMEOUT_MS = 1500;
const BUFFER_STEP_TIMEOUT_MS = 10000;
const POLL_MS = 15;

export type RawModeResult = 'raw' | 'closed' | 'unknown';

/**
 * Speaks to a running hx through its terminal: typed commands go in, answers
 * come back as files in a private temporary directory. Every method returns
 * `undefined`/`false` instead of throwing when hx does not answer, so callers
 * can leave the session untouched.
 */
export class HelixBridge {
  constructor(
    private readonly terminal: vscode.Terminal,
    private readonly tempDir: string,
    private readonly log: (message: string) => void,
    private readonly paths: HelixPathContext = {}
  ) {}

  public isAlive(): boolean {
    return this.terminal.exitStatus === undefined;
  }

  /**
   * Selects the whole focused buffer and reads its text without modifying it.
   * The selection stays on the whole buffer afterwards.
   */
  public async captureBuffer(): Promise<string | undefined> {
    const outFile = path.join(this.tempDir, `buf-${crypto.randomUUID()}.txt`);
    const command = buildHelixBufferCaptureCommand(outFile);
    if (!command) {
      return undefined;
    }
    try {
      this.terminal.sendText(`%${toHelixPaste(command)}`, false);
      if (!(await waitForFile(outFile, BUFFER_STEP_TIMEOUT_MS, () => this.isAlive()))) {
        this.log('[bridge] buffer capture got no answer');
        return undefined;
      }
      return fs.readFileSync(outFile, 'utf8');
    } catch (err) {
      this.log(`[bridge] buffer capture failed: ${String(err)}`);
      return undefined;
    } finally {
      unlinkSilently(outFile);
      unlinkSilently(`${outFile}.tmp`);
    }
  }

  /**
   * Opens a sentinel buffer with known text and reads it back, which proves
   * that `:` reaches the prompt, that the shell answers, and that `%` selects
   * a whole buffer. Returns the sentinel's path with the verdict; the sentinel
   * is left focused, and being the newest buffer it is the last one `:bn`
   * reaches. Call `closeSentinel` when done with it.
   */
  public async openSentinel(): Promise<{ path: string; verified: boolean } | undefined> {
    const id = crypto.randomUUID();
    const sentinelPath = path.join(this.tempDir, `anchor-${id}`);
    const command = buildHelixOpenCommand(sentinelPath, 1, 1, true);
    if (!command) {
      return undefined;
    }
    const expected = buildHelixSentinelText(id);
    try {
      fs.writeFileSync(sentinelPath, expected, { mode: 0o600 });
    } catch (err) {
      this.log(`[bridge] sentinel could not be written: ${String(err)}`);
      return undefined;
    }
    this.terminal.sendText(toHelixPaste(command), false);
    const readBack = await this.captureBuffer();
    const verified = readBack === expected;
    if (!verified) {
      this.log(
        readBack === undefined
          ? '[bridge] sentinel got no answer'
          : `[bridge] "%" did not select the whole sentinel (${readBack.length} of ${expected.length} chars)`
      );
    }
    return { path: sentinelPath, verified };
  }

  /**
   * Closes the sentinel buffer, whichever buffer has focus, and deletes its file.
   */
  public closeSentinel(sentinelPath: string): void {
    const command = buildHelixBufferCloseCommand(sentinelPath);
    if (command && this.isAlive()) {
      this.terminal.sendText(toHelixPaste(command), false);
    }
    unlinkSilently(sentinelPath);
  }

  /**
   * Proves that captures can be trusted (see `openSentinel`) and leaves the
   * buffer list as it was. The buffer that had focus gets it back.
   */
  public async verifySelectAll(): Promise<boolean> {
    const sentinel = await this.openSentinel();
    if (!sentinel) {
      return false;
    }
    this.closeSentinel(sentinel.path);
    return sentinel.verified;
  }

  /**
   * Reads the focused buffer's name and cursor. `undefined` when hx does not
   * answer or its shell cannot report the buffer name.
   */
  public async captureState(): Promise<HelixBufferState | undefined> {
    const stateFile = path.join(this.tempDir, `state-${crypto.randomUUID()}.txt`);
    const command = buildHelixStateCaptureCommand(stateFile);
    if (!command) {
      return undefined;
    }
    try {
      this.terminal.sendText(toHelixPaste(command), false);
      if (!(await waitForStateFile(stateFile, STATE_STEP_TIMEOUT_MS, () => this.isAlive()))) {
        this.log('[bridge] state capture got no answer');
        return undefined;
      }
      const state = parseHelixBufferState(fs.readFileSync(stateFile, 'utf8'), process.platform, this.paths);
      if (!state) {
        this.log('[bridge] the buffer name in the state capture could not be resolved to one file');
      }
      return state ?? undefined;
    } catch (err) {
      this.log(`[bridge] state capture failed: ${String(err)}`);
      return undefined;
    } finally {
      unlinkSilently(stateFile);
    }
  }

  /**
   * Replaces the focused buffer with `text` without touching the file on disk,
   * then reads the buffer back and only reports success when it holds exactly
   * `text`. `replacedEndsWithNewline` says whether the text being replaced
   * ends in `\n`; when the guess is wrong the other variant is tried once.
   * On failure whatever was typed is undone.
   *
   * Call `verifySelectAll` first: the read-back cannot tell a whole buffer
   * from a fragment on its own.
   */
  public async injectText(text: string, replacedEndsWithNewline: boolean): Promise<boolean> {
    let applied = 0;
    for (const ends of [replacedEndsWithNewline, !replacedEndsWithNewline]) {
      const payloadFile = path.join(this.tempDir, `in-${crypto.randomUUID()}.txt`);
      const command = buildHelixInjectCommand(payloadFile);
      if (!command) {
        return false;
      }
      try {
        fs.writeFileSync(payloadFile, compensatePipeTrailingNewline(text, ends), { mode: 0o600 });
        this.terminal.sendText(`%${toHelixPaste(command)}`, false);
        const readBack = await this.captureBuffer();
        if (readBack === undefined) {
          // No answer: hx may not even be in command mode, so nothing else is typed.
          this.log('[bridge] inject got no read-back');
          return false;
        }
        applied++;
        if (readBack === text) {
          return true;
        }
        this.log(
          `[bridge] inject read-back differs (wanted ${text.length} chars, got ${readBack.length}, attempt ${applied})`
        );
      } catch (err) {
        this.log(`[bridge] inject failed: ${String(err)}`);
        break;
      } finally {
        unlinkSilently(payloadFile);
      }
    }
    if (applied > 0 && this.isAlive()) {
      this.terminal.sendText('u'.repeat(applied), false);
    }
    return false;
  }
}

/**
 * Waits until the terminal that runs `pid` leaves canonical mode, which hx
 * does right before its first render. From then on typed keys are queued raw
 * and read in order, so nothing sent afterwards is lost or echoed.
 *
 * `unknown` means the probe is not available here (Windows, no tty, timeout)
 * and the caller has to fall back to a fixed pause.
 */
export async function waitForRawMode(
  pid: number,
  timeoutMs: number,
  isAlive: () => boolean
): Promise<RawModeResult> {
  if (process.platform === 'win32') {
    return 'unknown';
  }
  const deadline = Date.now() + timeoutMs;
  const deviceFlag = process.platform === 'linux' ? '-F' : '-f';
  let tty: string | undefined;
  while (Date.now() < deadline) {
    if (!isAlive()) {
      return 'closed';
    }
    if (!tty) {
      // Right after the spawn the process may not have its terminal yet.
      const reported = (await execText('ps', ['-o', 'tty=', '-p', String(pid)])).trim();
      tty = /^[A-Za-z0-9/]+$/.test(reported) ? reported : undefined;
    }
    if (tty && parseSttyRawMode(await execText('stty', [deviceFlag, `/dev/${tty}`, '-a']))) {
      return 'raw';
    }
    await delay(20);
  }
  return 'unknown';
}

function execText(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    cp.execFile(file, args, { timeout: 2000, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : String(stdout));
    });
  });
}

/**
 * Sends Escape bytes individually with pauses so crossterm reads each `\x1b`
 * as a standalone `Esc` rather than pairing `\x1b:` into `Alt+:`. The longer
 * second pause keeps the following `:` from being glued to the last Escape.
 */
export async function sendEscapes(terminal: vscode.Terminal): Promise<void> {
  terminal.sendText('\x1b', false);
  await delay(50);
  terminal.sendText('\x1b', false);
  await delay(120);
}

export async function sendHelixCommands(terminal: vscode.Terminal, commands: string[]): Promise<void> {
  await sendEscapes(terminal);

  for (const cmd of commands) {
    terminal.sendText(cmd, false);
    await delay(80);
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits for a file that is created atomically (renamed into place), so its
 * mere existence means it is complete. Gives up early when `isAlive` fails.
 */
export async function waitForFile(
  filePath: string,
  timeoutMs: number,
  isAlive: () => boolean = () => true
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      return true;
    }
    if (!isAlive()) {
      return false;
    }
    await delay(POLL_MS);
  }
  return fs.existsSync(filePath);
}

export async function waitForStateFile(
  filePath: string,
  timeoutMs: number,
  isAlive: () => boolean = () => true
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(filePath)) {
        if (isHelixStateFileComplete(fs.readFileSync(filePath, 'utf8'))) {
          return true;
        }
      }
    } catch {
      // File may still be opening/flushing.
    }
    if (!isAlive()) {
      return false;
    }
    await delay(POLL_MS);
  }
  return false;
}

export async function waitForSettledFile(filePath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let firstSeenAt = 0;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        if (stat.size > 0) {
          return true;
        }
        if (firstSeenAt === 0) {
          firstSeenAt = Date.now();
        } else if (Date.now() - firstSeenAt >= 45) {
          return true;
        }
      }
    } catch {
      // File may still be opening/flushing.
    }
    await delay(POLL_MS);
  }
  return fs.existsSync(filePath);
}

export function readFileIfExists(filePath: string): string | undefined {
  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf8');
    }
  } catch {
    // Ignore missing/unreadable files.
  }
  return undefined;
}

export function unlinkSilently(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors for temporary files.
  }
}

export function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
