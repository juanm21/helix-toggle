import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ENV_END_MARKER,
  ENV_START_MARKER,
  HelixVersion,
  parseHelixVersion,
  parseMarkedEnvJson,
} from './utils';

export interface ResolvedHelixLaunch {
  binaryPath: string;
  env: Record<string, string>;
  /** `null` when `hx --version` could not be parsed (custom builds). */
  version: HelixVersion | null;
}

/**
 * Resolves the user's login-shell environment asynchronously (without blocking
 * extension activation) and locates the `hx` binary across PATH, Nix,
 * Homebrew, and Cargo directories.
 */
export class BinaryResolver {
  private envPromise: Promise<Record<string, string>> | undefined;
  private readonly versionCache = new Map<string, Promise<HelixVersion | null>>();

  /**
   * Starts capturing the login-shell environment in the background.
   */
  public warmUp(): void {
    void this.getShellEnv();
  }

  /**
   * Returns a cached login-shell environment merged with `process.env`.
   */
  public getShellEnv(): Promise<Record<string, string>> {
    if (!this.envPromise) {
      this.envPromise = this.captureLoginShellEnv();
    }
    return this.envPromise;
  }

  /**
   * Resolves the `hx` binary path and terminal environment variables.
   */
  public async resolve(): Promise<ResolvedHelixLaunch | null> {
    const baseEnv = await this.getShellEnv();
    const config = vscode.workspace.getConfiguration('helixToggle');
    const configuredPath = (config.get<string>('binaryPath') ?? '').trim();

    let binaryPath: string | null = null;
    if (configuredPath) {
      const expanded = expandHome(configuredPath);
      if (isExecutableFile(expanded)) {
        binaryPath = expanded;
      }
    } else {
      binaryPath = findBinaryInSearchPaths(baseEnv);
    }

    if (!binaryPath) {
      return null;
    }

    const launchEnv: Record<string, string> = {
      ...baseEnv,
      COLORTERM: 'truecolor',
    };
    if (!launchEnv.TERM) {
      launchEnv.TERM = 'xterm-256color';
    }
    delete launchEnv.ELECTRON_RUN_AS_NODE;

    const version = await this.getVersion(binaryPath, launchEnv);
    return { binaryPath, env: launchEnv, version };
  }

  /**
   * Runs `hx --version` once per binary (no shell involved) so the controller
   * can pick the command-line syntax that matches the installed Helix.
   */
  private getVersion(binaryPath: string, env: Record<string, string>): Promise<HelixVersion | null> {
    let cached = this.versionCache.get(binaryPath);
    if (!cached) {
      cached = new Promise((resolve) => {
        try {
          execFile(binaryPath, ['--version'], { timeout: 3000, env }, (error, stdout) => {
            resolve(error || !stdout ? null : parseHelixVersion(stdout));
          });
        } catch {
          resolve(null);
        }
      });
      this.versionCache.set(binaryPath, cached);
    }
    return cached;
  }

  private captureLoginShellEnv(): Promise<Record<string, string>> {
    const fallbackEnv = cleanProcessEnv();
    if (process.platform === 'win32') {
      return Promise.resolve(fallbackEnv);
    }

    const shell = process.env.SHELL || '/bin/zsh';
    const nodeCode = `process.stdout.write('${ENV_START_MARKER}' + JSON.stringify(process.env) + '${ENV_END_MARKER}')`;
    const shellCmd = `"${process.execPath}" -e "${nodeCode}"`;

    return new Promise((resolve) => {
      try {
        execFile(
          shell,
          ['-lic', shellCmd],
          {
            timeout: 3000,
            maxBuffer: 2 * 1024 * 1024,
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: '1',
            },
          },
          (error, stdout) => {
            if (error || !stdout) {
              resolve(fallbackEnv);
              return;
            }
            const parsed = parseMarkedEnvJson(stdout);
            if (!parsed) {
              resolve(fallbackEnv);
              return;
            }
            resolve({ ...fallbackEnv, ...parsed });
          }
        );
      } catch {
        resolve(fallbackEnv);
      }
    });
  }
}

function cleanProcessEnv(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key !== 'ELECTRON_RUN_AS_NODE' && typeof value === 'string') {
      result[key] = value;
    }
  }
  return result;
}

function expandHome(inputPath: string): string {
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function isExecutableFile(candidatePath: string): boolean {
  try {
    const stat = fs.statSync(candidatePath);
    if (!stat.isFile()) {
      return false;
    }
    const mode = process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
    fs.accessSync(candidatePath, mode);
    return true;
  } catch {
    return false;
  }
}

function findBinaryInSearchPaths(env: Record<string, string>): string | null {
  const binaryName = process.platform === 'win32' ? 'hx.exe' : 'hx';
  const pathValue = env.PATH ?? env.Path ?? '';
  const pathDirs = pathValue ? pathValue.split(path.delimiter).filter(Boolean) : [];

  const home = os.homedir();
  const user = os.userInfo().username;
  const extraDirs =
    process.platform === 'win32'
      ? [path.join(home, '.cargo', 'bin'), path.join(home, 'scoop', 'shims')]
      : [
          `/etc/profiles/per-user/${user}/bin`,
          path.join(home, '.nix-profile', 'bin'),
          '/run/current-system/sw/bin',
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.join(home, '.cargo', 'bin'),
          path.join(home, '.local', 'bin'),
        ];

  const seen = new Set<string>();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}
