#!/usr/bin/env node
/**
 * Records an animated demo GIF (`assets/demo.gif`) of Helix Toggle running in a
 * completely isolated VS Code instance with a real `hx` binary and synthetic
 * workspace data — zero personal settings, extensions, paths, or screen capture.
 *
 * Usage:
 *   node scripts/record-demo.mjs
 *
 * Requirements:
 *   - macOS with Visual Studio Code installed at /Applications/Visual Studio Code.app
 *   - Helix (`hx` >= 25.07) on PATH or Nix profile
 *   - `ffmpeg` on PATH or cached in /nix/store
 *   - Node.js 22+ (uses built-in fetch and WebSocket; zero extra npm packages)
 */

import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEMO_SRC_DIR = path.join(REPO_ROOT, 'demo-workspace');
const OUTPUT_GIF = path.join(REPO_ROOT, 'assets', 'demo.gif');

const VSCODE_BIN = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const VSCODE_CLI = '/usr/local/bin/code';

const WORK_DIR = '/tmp/hx-demo-work';
const WORKSPACE_TMP = '/tmp/acme-shop';
const USER_DATA_DIR = path.join(WORK_DIR, 'user-data');
const EXT_DIR = path.join(WORK_DIR, 'extensions');
const XDG_DIR = path.join(WORK_DIR, 'xdg');
const FRAMES_DIR = path.join(WORK_DIR, 'frames');

const TARGET_WIDTH = 1080;
const TARGET_HEIGHT = 660;

// ---------------------------------------------------------------------------
// Sample workspace seed (recreated if demo-workspace/ is absent)
// ---------------------------------------------------------------------------

const SAMPLE_FILES = {
  'src/pricing.ts': `// Acme Shop — synthetic demo data only
const DISCOUNT_RATE = 0.10;
const PROMO_RATE = 0.20;
const TAX_RATE = 0.08;

export interface LineItem {
  sku: string;
  title: string;
  unitPrice: number;
  qty: number;
}

export function applyCoupon(
  subtotal: number,
  hasCoupon: boolean
): number {
  if (!hasCoupon) {
    return subtotal;
  }
  const discount = subtotal * DISCOUNT_RATE;
  return Number((subtotal - discount).toFixed(2));
}

export function calculateTotal(
  items: LineItem[],
  hasCoupon = false
): number {
  const subtotal = items.reduce(
    (sum, item) => sum + item.unitPrice * item.qty,
    0
  );
  const net = applyCoupon(subtotal, hasCoupon);
  return Number((net * (1 + TAX_RATE)).toFixed(2));
}
`,
  'src/cart.ts': `// Acme Shop — synthetic demo cart
import { calculateTotal, LineItem } from './pricing';

export const demoCart: LineItem[] = [
  {
    sku: 'KB-104',
    title: 'Mechanical Keyboard',
    unitPrice: 129.0,
    qty: 1,
  },
  {
    sku: 'HB-208',
    title: 'USB-C Travel Dock',
    unitPrice: 54.5,
    qty: 2,
  },
];

export function formatReceipt(tier: string): string {
  const hasCoupon = tier === 'pro';
  const total = calculateTotal(demoCart, hasCoupon);
  return \`Acme Shop (\${tier}): $\${total.toFixed(2)}\`;
}
`,
  'data/catalog.json': `[
  {
    "sku": "KB-104",
    "title": "Mechanical Keyboard",
    "unitPrice": 129.0,
    "inStock": 14
  },
  {
    "sku": "HB-208",
    "title": "USB-C Travel Dock",
    "unitPrice": 54.5,
    "inStock": 28
  },
  {
    "sku": "LM-310",
    "title": "Desk Lamp",
    "unitPrice": 42.0,
    "inStock": 9
  }
]
`,
  'README.md': `# Acme Shop Pricing Demo

Sample workspace with synthetic data used to record the Helix Toggle
extension demonstration. Contains no personal or private information.

## Files

- \`src/pricing.ts\` — discount and tax calculation helpers
- \`src/cart.ts\` — sample shopping cart and receipt formatter
- \`data/catalog.json\` — fictional product catalog
`,
};

function ensureDemoWorkspace() {
  if (!fs.existsSync(DEMO_SRC_DIR)) {
    for (const [rel, content] of Object.entries(SAMPLE_FILES)) {
      const full = path.join(DEMO_SRC_DIR, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
  }
}

// ---------------------------------------------------------------------------
// Binary resolution helpers
// ---------------------------------------------------------------------------

function resolveHx() {
  try {
    const p = execFileSync('which', ['hx'], { encoding: 'utf8' }).trim();
    if (p && fs.existsSync(p)) return p;
  } catch {
    // ignore
  }
  const fallback = `/etc/profiles/per-user/${os.userInfo().username}/bin/hx`;
  if (fs.existsSync(fallback)) return fallback;
  throw new Error('Could not find `hx` binary on PATH or Nix profile.');
}

function resolveFfmpeg() {
  try {
    const p = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    if (p && fs.existsSync(p)) return p;
  } catch {
    // ignore
  }
  if (fs.existsSync('/nix/store')) {
    const entries = fs
      .readdirSync('/nix/store')
      .filter((name) => name.includes('ffmpeg') && name.endsWith('-bin'))
      .sort()
      .reverse();
    for (const entry of entries) {
      const candidate = path.join('/nix/store', entry, 'bin', 'ffmpeg');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error('Could not find `ffmpeg` binary on PATH or in /nix/store.');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol client over Node 22 built-in WebSocket
// ---------------------------------------------------------------------------

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ''}`
      );
    }
    return res.result?.value;
  }

  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

// ---------------------------------------------------------------------------
// Input helpers (keyboard + mouse via CDP)
// ---------------------------------------------------------------------------

const SPECIAL_KEYS = {
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Escape: { code: 'Escape', vk: 27 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  Tab: { code: 'Tab', vk: 9 },
  F9: { code: 'F9', vk: 120 },
  F10: { code: 'F10', vk: 121 },
};

async function pressKey(cdp, key, modifiers = 0) {
  const spec = SPECIAL_KEYS[key];
  if (spec) {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      nativeVirtualKeyCode: spec.vk,
      modifiers,
      ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
    });
    if (spec.text && modifiers === 0) {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'char',
        text: spec.text,
        unmodifiedText: spec.text,
        key,
        code: spec.code,
        windowsVirtualKeyCode: spec.vk,
      });
    }
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      nativeVirtualKeyCode: spec.vk,
      modifiers,
    });
    return;
  }

  // Printable ASCII character
  const upper = key.toUpperCase();
  const isLetter = /^[a-zA-Z]$/.test(key);
  const isDigit = /^[0-9]$/.test(key);
  const code = isLetter
    ? `Key${upper}`
    : isDigit
      ? `Digit${key}`
      : key === ' '
        ? 'Space'
        : key === '_' || key === '-'
          ? 'Minus'
          : key === '/'
            ? 'Slash'
            : key === '.'
              ? 'Period'
              : key === ';'
                ? 'Semicolon'
                : '';
  const vk = isLetter || isDigit ? upper.charCodeAt(0) : key.charCodeAt(0);
  const shiftMod = /[A-Z_!@#$%^&*()+{}|:"<>?~]/.test(key) ? 8 : 0;

  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code,
    text: key,
    unmodifiedText: key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers: modifiers | shiftMod,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers: modifiers | shiftMod,
  });
}

async function clickAt(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
  });
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
}

// ---------------------------------------------------------------------------
// Frame recorder + HUD overlay
// ---------------------------------------------------------------------------

class Recorder {
  constructor(cdp, framesDir) {
    this.cdp = cdp;
    this.framesDir = framesDir;
    this.entries = [];
    this.count = 0;
  }

  async snap(durationSec = 0.12) {
    const { data } = await this.cdp.send('Page.captureScreenshot', {
      format: 'png',
    });
    this.count += 1;
    const filename = `frame_${String(this.count).padStart(4, '0')}.png`;
    fs.writeFileSync(path.join(this.framesDir, filename), Buffer.from(data, 'base64'));
    this.entries.push({ filename, durationSec });
  }

  async typeWithFrames(text, perCharDelayMs = 75, frameSec = 0.085) {
    for (const ch of text) {
      await pressKey(this.cdp, ch);
      await sleep(perCharDelayMs);
      await this.snap(frameSec);
    }
  }

  writeConcatManifest() {
    const lines = ['ffconcat version 1.0'];
    for (const entry of this.entries) {
      lines.push(`file '${entry.filename}'`);
      lines.push(`duration ${entry.durationSec.toFixed(3)}`);
    }
    if (this.entries.length > 0) {
      lines.push(`file '${this.entries[this.entries.length - 1].filename}'`);
    }
    const manifestPath = path.join(this.framesDir, 'frames.ffconcat');
    fs.writeFileSync(manifestPath, lines.join('\n') + '\n', 'utf8');
    return manifestPath;
  }
}

async function installHud(cdp) {
  await cdp.eval(`(() => {
    if (document.getElementById('hx-demo-hud')) return;
    const style = document.createElement('style');
    style.id = 'hx-demo-hud-style';
    style.textContent = \`
      #hx-demo-hud {
        position: fixed;
        top: 86px;
        right: 22px;
        z-index: 999999;
        pointer-events: none;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 9px 14px;
        border-radius: 10px;
        background: rgba(22, 24, 30, 0.94);
        border: 1px solid rgba(215, 186, 234, 0.45);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.50);
        color: #f0f2f7;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
        font-size: 13px;
        line-height: 1.3;
        opacity: 0;
        transition: opacity 0.12s ease;
      }
      #hx-demo-hud.visible { opacity: 1; }
      #hx-demo-hud .hx-keys {
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }
      #hx-demo-hud kbd {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 22px;
        height: 22px;
        padding: 0 6px;
        border-radius: 5px;
        background: #2b303c;
        border: 1px solid #4c5569;
        border-bottom-width: 2px;
        color: #D7BAEA;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.01em;
      }
      #hx-demo-hud .hx-badge {
        display: inline-block;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #28A1FD;
        box-shadow: 0 0 8px rgba(40, 161, 253, 0.8);
      }
      #hx-demo-hud .hx-label {
        font-weight: 500;
        color: #e6ebf5;
      }
    \`;
    document.head.appendChild(style);
    const el = document.createElement('div');
    el.id = 'hx-demo-hud';
    document.body.appendChild(el);
  })()`);
}

async function setHud(cdp, keys, label, showDot = false) {
  await cdp.eval(`(() => {
    const el = document.getElementById('hx-demo-hud');
    if (!el) return;
    const keys = ${JSON.stringify(keys)};
    const label = ${JSON.stringify(label)};
    const showDot = ${JSON.stringify(showDot)};
    el.replaceChildren();
    if (!label && (!keys || keys.length === 0)) {
      el.classList.remove('visible');
      return;
    }
    if (showDot) {
      const dot = document.createElement('span');
      dot.className = 'hx-badge';
      el.appendChild(dot);
    }
    if (keys && keys.length) {
      const wrap = document.createElement('span');
      wrap.className = 'hx-keys';
      for (const k of keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = k;
        wrap.appendChild(kbd);
      }
      el.appendChild(wrap);
    }
    if (label) {
      const lbl = document.createElement('span');
      lbl.className = 'hx-label';
      lbl.textContent = label;
      el.appendChild(lbl);
    }
    el.classList.add('visible');
  })()`);
  await sleep(60);
}

// ---------------------------------------------------------------------------
// Wait helpers on VS Code DOM
// ---------------------------------------------------------------------------

async function waitUntil(description, fn, timeoutMs = 20000, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${description} (last=${JSON.stringify(lastVal)})`);
}

async function getUiSnapshot(cdp) {
  return cdp.eval(`(() => {
    const allStatus = Array.from(document.querySelectorAll('.statusbar-item'))
      .map(el => el.textContent?.trim() || '')
      .filter(Boolean);
    const statusText = allStatus.find(t => t.includes('Helix')) || '';
    const tabs = Array.from(document.querySelectorAll('.tabs-container .tab')).map(tab => ({
      label: tab.getAttribute('aria-label') || tab.textContent?.trim() || '',
      title: (
        tab.querySelector('.label-name')?.textContent ||
        tab.querySelector('.monaco-icon-name-container')?.textContent ||
        tab.textContent ||
        ''
      ).trim(),
      active: tab.classList.contains('active'),
      dirty: tab.classList.contains('dirty'),
    }));
    const xtermText = Array.from(document.querySelectorAll('.xterm-rows'))
      .map(el => el.textContent || '')
      .join('\\n');
    const editorLines = Array.from(document.querySelectorAll('.editor-instance .view-line'))
      .map(el => el.textContent || '')
      .join('\\n');
    const explorerRows = Array.from(document.querySelectorAll('.explorer-folders-view .monaco-list-row'))
      .map(r => (r.querySelector('.label-name, .monaco-icon-name-container')?.textContent || r.textContent || '').trim())
      .filter(Boolean);
    const toasts = document.querySelectorAll('.notifications-toasts .notification-toast').length;
    return {
      docTitle: document.title,
      allStatus,
      statusText,
      tabs,
      explorerRows,
      xtermText,
      editorLines,
      toasts,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio,
    };
  })()`);
}

async function dismissToasts(cdp) {
  await cdp.eval(`(() => {
    document.querySelectorAll('.notifications-toasts .codicon-notifications-clear, .notifications-toasts .codicon-close')
      .forEach(btn => btn.click());
  })()`);
  await sleep(150);
}

async function focusMonacoEditor(cdp) {
  const rect = await cdp.eval(`(() => {
    const editor = document.querySelector('.editor-instance .monaco-editor .view-lines');
    const ta = document.querySelector('.editor-instance .monaco-editor textarea.inputarea');
    if (ta) ta.focus();
    if (!editor) return null;
    const r = editor.getBoundingClientRect();
    return { x: r.left + 80, y: r.top + 12 };
  })()`);
  if (rect) {
    await clickAt(cdp, rect.x, rect.y);
    await sleep(80);
  }
}

async function focusXterm(cdp) {
  // Focus the xterm input textarea directly without clicking the terminal canvas,
  // because Helix has mouse support enabled and a click would move the selection.
  await cdp.eval(`(() => {
    const ta = document.querySelector('.editor-instance .xterm-helper-textarea') || document.querySelector('.xterm-helper-textarea');
    if (ta) ta.focus();
  })()`);
  await sleep(80);
}

async function clickStatusBarHelix(cdp) {
  const rect = await cdp.eval(`(() => {
    const items = Array.from(document.querySelectorAll('.statusbar-item'));
    const el = items.find(i => (i.textContent || '').includes('Helix'));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!rect) throw new Error('Helix status bar item not found');
  await clickAt(cdp, rect.x, rect.y);
}

async function findExplorerRow(cdp, name) {
  return cdp.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('.explorer-folders-view .monaco-list-row'));
    const row = rows.find(r => {
      const label = (r.querySelector('.label-name, .monaco-icon-name-container')?.textContent || r.textContent || '').trim();
      return label === ${JSON.stringify(name)};
    });
    if (!row) return null;
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

async function findTab(cdp, name) {
  return cdp.eval(`(() => {
    const tabs = Array.from(document.querySelectorAll('.tabs-container .tab'));
    const tab = tabs.find(t => {
      const label = (t.querySelector('.label-name, .monaco-icon-name-container')?.textContent || t.textContent || '').trim();
      return label === ${JSON.stringify(name)};
    });
    if (!tab) return null;
    const r = tab.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

// ---------------------------------------------------------------------------
// Main orchestration
// ---------------------------------------------------------------------------

async function main() {
  ensureDemoWorkspace();
  const hxPath = resolveHx();
  const ffmpegPath = resolveFfmpeg();
  console.log(`Using hx: ${hxPath}`);
  console.log(`Using ffmpeg: ${ffmpegPath}`);

  // Clean fresh temp dirs
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  fs.rmSync(WORKSPACE_TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(USER_DATA_DIR, 'User', 'globalStorage'), { recursive: true });
  fs.mkdirSync(EXT_DIR, { recursive: true });
  fs.mkdirSync(path.join(XDG_DIR, 'helix'), { recursive: true });
  fs.mkdirSync(FRAMES_DIR, { recursive: true });

  // Copy demo-workspace -> /tmp/acme-shop so no personal paths appear anywhere
  fs.cpSync(DEMO_SRC_DIR, WORKSPACE_TMP, { recursive: true });

  // 1. Package current extension into a temporary VSIX and install into isolated profile
  const tempVsix = path.join(WORK_DIR, 'helix-toggle-demo.vsix');
  console.log('Packaging temporary VSIX for isolated VS Code profile...');
  execFileSync('npx', ['vsce', 'package', '--allow-missing-repository', '--out', tempVsix], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });

  console.log('Installing Helix Toggle into isolated extensions dir...');
  execFileSync(
    VSCODE_CLI,
    [
      '--user-data-dir',
      USER_DATA_DIR,
      '--extensions-dir',
      EXT_DIR,
      '--install-extension',
      tempVsix,
    ],
    { stdio: 'inherit' }
  );

  // 2. Write isolated VS Code settings, keybindings, window geometry & Helix config
  const settings = {
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'workbench.welcomePage.walkthroughs.openOnInstall': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'workbench.activityBar.location': 'hidden',
    'workbench.layoutControl.enabled': false,
    'window.commandCenter': false,
    'chat.commandCenter.enabled': false,
    'chat.disableAIFeatures': true,
    'window.titleBarStyle': 'custom',
    'window.title': '${activeEditorShort} — ${rootName}',
    'window.restoreWindows': 'none',
    'security.workspace.trust.enabled': false,
    'security.workspace.trust.startupPrompt': 'never',
    'git.enabled': false,
    'git.openRepositoryInParentFolders': 'never',
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.ignoreRecommendations': true,
    'extensions.autoUpdate': false,
    'editor.fontSize': 15,
    'editor.lineHeight': 23,
    'editor.minimap.enabled': false,
    'editor.renderWhitespace': 'none',
    'editor.lightbulb.enabled': 'off',
    'editor.occurrencesHighlight': 'off',
    'editor.renderLineHighlight': 'gutter',
    'editor.guides.indentation': false,
    'breadcrumbs.enabled': true,
    'terminal.integrated.fontSize': 15,
    'terminal.integrated.lineHeight': 1.18,
    'terminal.integrated.gpuAcceleration': 'off',
    'helixToggle.binaryPath': hxPath,
  };
  fs.writeFileSync(
    path.join(USER_DATA_DIR, 'User', 'settings.json'),
    JSON.stringify(settings, null, 2) + '\n',
    'utf8'
  );

  fs.writeFileSync(
    path.join(USER_DATA_DIR, 'User', 'keybindings.json'),
    JSON.stringify([{ key: 'f9', command: 'helixToggle.toggle' }], null, 2) + '\n',
    'utf8'
  );

  // Seed initial window geometry so VS Code opens cleanly at 1080x660
  fs.writeFileSync(
    path.join(USER_DATA_DIR, 'User', 'globalStorage', 'storage.json'),
    JSON.stringify(
      {
        windowsState: {
          lastActiveWindow: {
            uiState: {
              mode: 1,
              x: 100,
              y: 80,
              width: TARGET_WIDTH,
              height: TARGET_HEIGHT,
            },
          },
          openedWindows: [],
        },
      },
      null,
      2
    ),
    'utf8'
  );

  // Clean Helix config (isolated via XDG_CONFIG_HOME)
  fs.writeFileSync(
    path.join(XDG_DIR, 'helix', 'config.toml'),
    `theme = "onedark"

[editor]
line-number = "relative"
true-color = true
color-modes = true

[editor.cursor-shape]
insert = "bar"
normal = "block"
select = "underline"
`,
    'utf8'
  );

  // 3. Launch isolated VS Code with CDP enabled
  const port = await getFreePort();
  console.log(`Launching isolated VS Code on CDP port ${port}...`);

  const child = spawn(
    VSCODE_BIN,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${USER_DATA_DIR}`,
      `--extensions-dir=${EXT_DIR}`,
      '--locale=en',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-telemetry',
      `--window-size=${TARGET_WIDTH},${TARGET_HEIGHT}`,
      WORKSPACE_TMP,
    ],
    {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: XDG_DIR,
      },
      stdio: 'ignore',
    }
  );

  let cdp = null;
  try {
    // Wait for workbench page target
    const target = await waitUntil(
      'VS Code CDP workbench target',
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/list`);
          if (!res.ok) return null;
          const list = await res.json();
          return (
            list.find((t) => t.type === 'page' && t.url.includes('workbench')) ||
            list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ||
            null
          );
        } catch {
          return null;
        }
      },
      25000,
      250
    );

    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // Enforce exact window size via Browser.setWindowBounds if available
    try {
      const verRes = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (verRes.ok) {
        const ver = await verRes.json();
        if (ver.webSocketDebuggerUrl) {
          const browserCdp = new CdpClient(ver.webSocketDebuggerUrl);
          await browserCdp.connect();
          const { windowId } = await browserCdp.send('Browser.getWindowForTarget', {
            targetId: target.id,
          });
          await browserCdp.send('Browser.setWindowBounds', {
            windowId,
            bounds: {
              left: 100,
              top: 80,
              width: TARGET_WIDTH,
              height: TARGET_HEIGHT,
              windowState: 'normal',
            },
          });
          await browserCdp.close();
          await sleep(400);
        }
      }
    } catch (err) {
      console.log('Note: Browser.setWindowBounds skipped:', err.message);
    }

    // Wait for workbench to boot and Helix Toggle extension to activate
    const bootedSnap = await waitUntil(
      'Helix Toggle status bar item (Helix: OFF)',
      async () => {
        const s = await getUiSnapshot(cdp);
        if (s.statusText.includes('Helix: OFF')) return s;
        return null;
      },
      30000,
      300
    ).catch(async (err) => {
      const diag = await getUiSnapshot(cdp).catch(() => null);
      console.error('Diagnostic snapshot at boot timeout:', JSON.stringify(diag, null, 2));
      throw err;
    });
    console.log(
      `Workbench booted: ${bootedSnap.innerWidth}x${bootedSnap.innerHeight} @${bootedSnap.dpr}x, title="${bootedSnap.docTitle}", status="${bootedSnap.statusText}"`
    );

    // Open cart.ts and pricing.ts inside the isolated instance using VS Code CLI
    execFileSync(
      VSCODE_CLI,
      [
        '--user-data-dir',
        USER_DATA_DIR,
        '--extensions-dir',
        EXT_DIR,
        '--reuse-window',
        path.join(WORKSPACE_TMP, 'src', 'pricing.ts'),
        path.join(WORKSPACE_TMP, 'src', 'cart.ts'),
      ],
      { stdio: 'pipe' }
    );

    const initialSnap = await waitUntil(
      'pricing.ts editor active with DISCOUNT_RATE loaded',
      async () => {
        const s = await getUiSnapshot(cdp);
        const hasPricing = s.tabs.some((t) => t.title.includes('pricing.ts') && t.active);
        const hasCode = s.editorLines.includes('DISCOUNT_RATE');
        return hasPricing && hasCode ? s : null;
      },
      20000,
      200
    ).catch(async (err) => {
      const diag = await getUiSnapshot(cdp).catch(() => null);
      console.error('Diagnostic snapshot at editor open timeout:', JSON.stringify(diag, null, 2));
      throw err;
    });
    console.log(
      `Editor ready: tabs=${JSON.stringify(initialSnap.tabs.map((t) => t.title))}, explorer=${JSON.stringify(initialSnap.explorerRows)}`
    );

    // Ensure Explorer shows src/cart.ts (expand src if needed)
    await sleep(600);
    await dismissToasts(cdp);
    let cartRow = await findExplorerRow(cdp, 'cart.ts');
    if (!cartRow) {
      const srcRow = await findExplorerRow(cdp, 'src');
      if (srcRow) {
        await clickAt(cdp, srcRow.x, srcRow.y);
        await sleep(300);
      }
    }

    // Narrow Explorer sidebar slightly if very wide so code has plenty of breathing room
    await cdp.eval(`(() => {
      const sb = document.querySelector('.part.sidebar');
      // Leave native layout intact; just verify no notifications remain.
      return sb ? sb.getBoundingClientRect().width : 0;
    })()`);

    await installHud(cdp);
    const rec = new Recorder(cdp, FRAMES_DIR);

    // -----------------------------------------------------------------------
    // SCENE 1: Unsaved edit + primary selection in VS Code
    // -----------------------------------------------------------------------
    console.log('Recording Scene 1: VS Code unsaved edit + primary selection...');
    await focusMonacoEditor(cdp);
    // Go to line 1 col 1 cleanly via Ctrl+Home / Cmd+Up
    await pressKey(cdp, 'ArrowUp', 4); // Cmd+Up -> top of file on macOS
    await sleep(120);
    await setHud(cdp, [], 'VS Code — editing src/pricing.ts', true);
    await rec.snap(0.9);

    // Move to line 2 (`const DISCOUNT_RATE = 0.10;`), jump to end of line
    await pressKey(cdp, 'ArrowDown');
    await sleep(80);
    await pressKey(cdp, 'ArrowRight', 4); // Cmd+Right -> end of line
    await sleep(80);
    await pressKey(cdp, 'ArrowLeft'); // before `;`
    await sleep(60);
    await pressKey(cdp, 'Backspace'); // remove `0`
    await sleep(60);
    await rec.snap(0.12);
    await pressKey(cdp, 'Backspace'); // remove `1`
    await sleep(60);
    await rec.snap(0.12);
    await rec.typeWithFrames('15', 90, 0.1); // now `0.15;` (dirty dot appears!)
    await sleep(180);
    await rec.snap(0.5);

    // Move down to line 20 (`  const discount = subtotal * DISCOUNT_RATE;`)
    // From line 2 to line 20 is 18 ArrowDown presses
    for (let i = 0; i < 18; i++) {
      await pressKey(cdp, 'ArrowDown');
    }
    await sleep(100);
    await pressKey(cdp, 'ArrowRight', 4); // end of line after `;`
    await sleep(60);
    await pressKey(cdp, 'ArrowLeft'); // before `;` (end of DISCOUNT_RATE)
    await sleep(60);
    // Select `DISCOUNT_RATE` (13 chars) backwards or go to start and select forward
    for (let i = 0; i < 13; i++) {
      await pressKey(cdp, 'ArrowLeft');
    }
    await sleep(80);
    // Select forward char-by-char so the blue primary selection grows cleanly
    for (let i = 0; i < 13; i++) {
      await pressKey(cdp, 'ArrowRight', 8); // Shift+ArrowRight
      if (i % 3 === 2 || i === 12) {
        await sleep(35);
        await rec.snap(0.06);
      }
    }
    await sleep(150);

    await setHud(cdp, ['⌘', '⇧', ';'], 'Open in Helix — carries unsaved edit & selection');
    await rec.snap(1.45);

    // -----------------------------------------------------------------------
    // SCENE 2: Toggle into real hx — same line, selection & unsaved [+]
    // -----------------------------------------------------------------------
    console.log('Recording Scene 2: Toggle into real hx + modal editing...');
    await pressKey(cdp, 'F9'); // mapped to helixToggle.toggle

    await waitUntil(
      'Helix tab open (Helix - pricing.ts) with Helix: ON and hx rendered',
      async () => {
        const s = await getUiSnapshot(cdp);
        const on = s.statusText.includes('Helix: ON');
        const tab = s.tabs.some((t) => t.title.includes('Helix') && t.active);
        const hxReady =
          s.xtermText.includes('pricing.ts') &&
          (s.xtermText.includes('[+]') || s.xtermText.includes('NOR'));
        return on && tab && hxReady ? s : null;
      },
      25000,
      150
    ).catch(async (err) => {
      const diag = await getUiSnapshot(cdp).catch(() => null);
      console.error('Diagnostic snapshot at Scene 2 timeout:', JSON.stringify(diag, null, 2));
      throw err;
    });
    await sleep(350);
    await dismissToasts(cdp);
    await setHud(cdp, [], 'Real hx in tab — same line, selection & unsaved [+]', true);
    await rec.snap(1.55);

    // Modal edit inside hx: `c` changes the transferred `DISCOUNT_RATE` selection -> `PROMO_RATE` -> `Esc`
    await focusXterm(cdp);
    await setHud(cdp, ['c'], 'Helix modal edit — change selection → INS');
    await pressKey(cdp, 'c');
    await sleep(220);
    await rec.snap(0.35);

    await rec.typeWithFrames('PROMO_RATE', 85, 0.085);
    await sleep(150);

    await setHud(cdp, ['Esc'], 'Back to NOR mode — still unsaved [+]');
    await pressKey(cdp, 'Escape');
    await sleep(300);
    await rec.snap(1.3);

    // -----------------------------------------------------------------------
    // SCENE 3: Click cart.ts in Explorer -> opens in running Helix
    // -----------------------------------------------------------------------
    console.log('Recording Scene 3: Click cart.ts in Explorer -> lands in Helix...');
    await setHud(cdp, [], 'Click cart.ts in Explorer → opens in running Helix', true);
    await rec.snap(0.95);

    cartRow = await findExplorerRow(cdp, 'cart.ts');
    if (!cartRow) {
      throw new Error('Could not locate cart.ts row in Explorer');
    }
    await clickAt(cdp, cartRow.x, cartRow.y);

    await waitUntil(
      'Helix tab updated to Helix - 2 files and cart.ts shown in hx',
      async () => {
        const s = await getUiSnapshot(cdp);
        const twoFiles = s.tabs.some((t) => t.title.includes('2 files') && t.active);
        const hasCart = s.xtermText.includes('cart.ts');
        return twoFiles && hasCart ? s : null;
      },
      20000,
      150
    ).catch(async (err) => {
      const diag = await getUiSnapshot(cdp).catch(() => null);
      console.error('Diagnostic snapshot at Scene 3 timeout:', JSON.stringify(diag, null, 2));
      throw err;
    });
    await sleep(350);
    await rec.snap(0.85);

    // Quick modal edit in cart.ts inside hx: `g`, `e` (end of file) -> `o` -> comment -> `Esc`
    await focusXterm(cdp);
    await pressKey(cdp, 'g');
    await sleep(80);
    await pressKey(cdp, 'e');
    await sleep(160);
    await setHud(cdp, ['o', '…', 'Esc'], 'Edit 2nd buffer inside Helix [+]');
    await pressKey(cdp, 'o');
    await sleep(180);
    await rec.snap(0.2);

    await rec.typeWithFrames('// Verified in Helix', 65, 0.075);
    await sleep(120);
    await pressKey(cdp, 'Escape');
    await sleep(320);
    await rec.snap(1.25);

    // -----------------------------------------------------------------------
    // SCENE 4: Toggle back to VS Code — all buffers return unsaved
    // -----------------------------------------------------------------------
    console.log('Recording Scene 4: Toggle back to VS Code (all buffers unsaved)...');
    await setHud(cdp, ['⌘', '⇧', ';'], 'Back to VS Code — all buffers unsaved');
    await rec.snap(1.15);

    // Trigger exit via the Helix: ON status bar button (immune to terminal keyboard isolation)
    await clickStatusBarHelix(cdp);

    await waitUntil(
      'Returned to VS Code with Helix: OFF and both dirty tabs (cart.ts, pricing.ts)',
      async () => {
        const s = await getUiSnapshot(cdp);
        const off = s.statusText.includes('Helix: OFF');
        const cartDirty = s.tabs.some((t) => t.title.includes('cart.ts') && t.dirty);
        const pricingDirty = s.tabs.some((t) => t.title.includes('pricing.ts') && t.dirty);
        return off && cartDirty && pricingDirty ? s : null;
      },
      25000,
      150
    ).catch(async (err) => {
      const diag = await getUiSnapshot(cdp).catch(() => null);
      console.error('Diagnostic snapshot at Scene 4 timeout:', JSON.stringify(diag, null, 2));
      throw err;
    });
    await sleep(350);
    await dismissToasts(cdp);

    await setHud(cdp, [], 'Both buffers returned unsaved ● — cursor preserved', true);
    await rec.snap(1.4);

    // Click pricing.ts tab so viewer sees PROMO_RATE & 0.15 also survived unsaved
    const pricingTab = await findTab(cdp, 'pricing.ts');
    if (pricingTab) {
      await clickAt(cdp, pricingTab.x, pricingTab.y);
      await sleep(300);
      await setHud(cdp, [], 'pricing.ts ● — edits from Helix intact, never saved to disk', true);
      await rec.snap(1.65);
    }

    // -----------------------------------------------------------------------
    // Encode assets/demo.gif via 2-pass FFmpeg palettegen + paletteuse
    // -----------------------------------------------------------------------
    const manifestPath = rec.writeConcatManifest();
    const palettePath = path.join(FRAMES_DIR, 'palette.png');

    const encodeGif = (width) => {
      console.log(`Encoding ${OUTPUT_GIF} at width=${width}px from ${rec.count} frames...`);
      execFileSync(
        ffmpegPath,
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          manifestPath,
          '-vf',
          `scale=${width}:-1:flags=lanczos,palettegen=max_colors=256:stats_mode=full`,
          palettePath,
        ],
        { cwd: FRAMES_DIR, stdio: 'pipe' }
      );
      execFileSync(
        ffmpegPath,
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          manifestPath,
          '-i',
          palettePath,
          '-lavfi',
          `scale=${width}:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=none:diff_mode=rectangle`,
          '-loop',
          '0',
          OUTPUT_GIF,
        ],
        { cwd: FRAMES_DIR, stdio: 'pipe' }
      );
      return fs.statSync(OUTPUT_GIF).size;
    };

    let bytes = encodeGif(TARGET_WIDTH);
    if (bytes > 3.5 * 1024 * 1024) {
      console.log(`GIF size ${(bytes / 1024 / 1024).toFixed(2)} MB > 3.5 MB, re-encoding at 960px...`);
      bytes = encodeGif(960);
    }

    const totalSec = rec.entries.reduce((acc, e) => acc + e.durationSec, 0);
    console.log(
      `Done! Wrote ${path.relative(REPO_ROOT, OUTPUT_GIF)} (${(bytes / 1024).toFixed(1)} KB, ${rec.count} frames, ~${totalSec.toFixed(1)}s)`
    );
  } finally {
    if (cdp) {
      await cdp.close().catch(() => {});
    }
    try {
      child.kill('SIGTERM');
      await sleep(500);
      if (!child.killed) child.kill('SIGKILL');
    } catch {
      // ignore
    }
    fs.rmSync(WORK_DIR, { recursive: true, force: true });
    fs.rmSync(WORKSPACE_TMP, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Demo recording failed:', err);
  process.exit(1);
});
