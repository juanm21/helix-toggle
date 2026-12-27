import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const built = esbuild.buildSync({
  entryPoints: [path.resolve('src/utils.ts')],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
});

const moduleObj = { exports: {} };
const fn = new Function('exports', 'require', 'module', built.outputFiles[0].text);
fn(moduleObj.exports, require, moduleObj);

const {
  ENV_START_MARKER,
  ENV_END_MARKER,
  parseMarkedEnvJson,
  buildHelixOpenCommand,
  buildHelixStateCaptureCommand,
  buildHelixSelectionCaptureCommand,
  buildHelixInjectCommand,
  buildHelixBufferCaptureCommand,
  buildHelixBufferCloseCommand,
  buildHelixSentinelText,
  compensatePipeTrailingNewline,
  buildHelixGotoKeys,
  sameText,
  isEmptyScratchText,
  matchScratchLanguages,
  planReturningBuffers,
  HELIX_CLOSE_CLEAN_BUFFERS_COMMAND,
  buildHelixTabTitle,
  planTabCarry,
  parseSttyRawMode,
  toHelixPaste,
  parseHelixStateFile,
  parseHelixBufferState,
  resolveHelixBufferName,
  clampPosition,
  resolveSelectionOffsets,
  buildHelixSelectionExtensionKeys,
  parseHelixVersion,
  isModernHelix,
  isShellSafePath,
  isHelixStateFileComplete,
  isIsolationOwnerAlive,
  looksIsolated,
  buildIsolatedSkipShellList,
  parseHelixSessionRecord,
  planSessionRestore,
} = moduleObj.exports;

test('parseMarkedEnvJson strips shell banner noise and ELECTRON_RUN_AS_NODE', () => {
  const stdout = [
    'Welcome to zsh!',
    'fastfetch banner...',
    `${ENV_START_MARKER}{"PATH":"/opt/homebrew/bin:/usr/bin","ELECTRON_RUN_AS_NODE":"1","SHELL":"/bin/zsh"}${ENV_END_MARKER}`,
    'goodbye',
  ].join('\n');

  const env = parseMarkedEnvJson(stdout);
  assert.deepEqual(env, {
    PATH: '/opt/homebrew/bin:/usr/bin',
    SHELL: '/bin/zsh',
  });
});

test('parseMarkedEnvJson returns null when markers are missing or JSON is invalid', () => {
  assert.equal(parseMarkedEnvJson('no markers here'), null);
  assert.equal(parseMarkedEnvJson(`${ENV_START_MARKER}{invalid}${ENV_END_MARKER}`), null);
});

test('buildHelixOpenCommand (Helix >= 25.07) doubles quotes and percent signs and leaves backslashes alone', () => {
  assert.equal(
    buildHelixOpenCommand('/Users/juan/My Project/main.ts', 42, 7),
    ':open "/Users/juan/My Project/main.ts:42:7"\r'
  );
  assert.equal(buildHelixOpenCommand('/tmp/a"b\\c.ts', 0, -5), ':open "/tmp/a""b\\c.ts:1:1"\r');
  // `%sh{...}` in a file name must never reach Helix as an expansion.
  assert.equal(
    buildHelixOpenCommand('/tmp/p%sh{touch PWNED}.txt', 1, 1),
    ':open "/tmp/p%%sh{touch PWNED}.txt:1:1"\r'
  );
});

test('buildHelixOpenCommand keeps backslash escaping for Helix < 25.07 and rejects control characters', () => {
  assert.equal(
    buildHelixOpenCommand('/tmp/a"b\\c%d.ts', 3, 2, false),
    ':open "/tmp/a\\"b\\\\c%d.ts:3:2"\r'
  );
  assert.equal(buildHelixOpenCommand('/tmp/evil\rname.txt', 1, 1), null);
  assert.equal(buildHelixOpenCommand('/tmp/evil\nname.txt', 1, 1), null);
  assert.equal(buildHelixOpenCommand('', 1, 1), null);
});

test('parseHelixVersion / isModernHelix pick the command-line dialect', () => {
  assert.deepEqual(parseHelixVersion('helix 25.07.1 (a05c151b)\n'), { major: 25, minor: 7 });
  assert.deepEqual(parseHelixVersion('helix 24.03'), { major: 24, minor: 3 });
  assert.equal(parseHelixVersion('not helix'), null);
  assert.equal(isModernHelix({ major: 25, minor: 7 }), true);
  assert.equal(isModernHelix({ major: 26, minor: 1 }), true);
  assert.equal(isModernHelix({ major: 25, minor: 1 }), false);
  assert.equal(isModernHelix({ major: 24, minor: 3 }), false);
  assert.equal(isModernHelix(null), true);
});

test('isShellSafePath only accepts inert characters', () => {
  assert.equal(isShellSafePath('/var/folders/ab/T/helix-toggle-Xy12/state-1b2c.txt', 'darwin'), true);
  assert.equal(isShellSafePath('/tmp/with space/state.txt', 'linux'), true);
  assert.equal(isShellSafePath('C:\\Users\\Jo Doe\\AppData\\Local\\Temp\\helix-toggle-a1\\s.txt', 'win32'), true);
  for (const bad of ['/tmp/a"b', '/tmp/a$b', '/tmp/a`b', "/tmp/a'b", '/tmp/a%b', '/tmp/a;b', '/tmp/a\\b', '/tmp/a\nb', '']) {
    assert.equal(isShellSafePath(bad, 'darwin'), false, JSON.stringify(bad));
  }
  assert.equal(isShellSafePath('C:\\Temp\\a%b.txt', 'win32'), false);
});

test('buildHelixStateCaptureCommand never puts %{buffer_name} where the shell parses code', () => {
  const unixCmd = buildHelixStateCaptureCommand('/tmp/hx dir/state.txt', 'darwin');
  // The buffer name appears exactly once: last, behind `exit;#`.
  assert.equal(unixCmd.split('%{buffer_name}').length, 2);
  assert.ok(unixCmd.endsWith('exit;#HXBUFNAME:%{buffer_name}}\r'), unixCmd);
  // The marker text itself must not appear earlier, or the script would cut at the wrong place.
  assert.equal(unixCmd.indexOf('HXBUFNAME:'), unixCmd.lastIndexOf('HXBUFNAME:'));
  assert.ok(unixCmd.includes('${S#*HXBUFNAM[E]:}'));
  // Every other `%` is a numeric Helix variable, the `%sh{` opener, or an escaped `%%`.
  const body = unixCmd.slice(0, unixCmd.indexOf('#HXBUFNAME:'));
  const stripped = body
    .replace(/%\{(cursor_line|cursor_column|selection_line_start|selection_line_end)\}/g, '')
    .replace('%sh{', '')
    .replace(/%%/g, '');
  assert.equal(stripped.includes('%'), false, stripped);
  assert.ok(body.includes('>"/tmp/hx dir/state.txt"'));

  const winCmd = buildHelixStateCaptureCommand('C:\\Temp\\hx.txt', 'win32');
  assert.ok(winCmd.includes('echo "%{buffer_name}"&'), winCmd);
  assert.ok(winCmd.endsWith('echo HXEND)>"C:\\Temp\\hx.txt"}\r'), winCmd);
  assert.equal(winCmd.includes('%CD%'), false);
});

test('capture command builders refuse temp paths that are not shell-safe', () => {
  assert.equal(buildHelixStateCaptureCommand('/tmp/a"$(x)/state.txt', 'darwin'), null);
  assert.equal(buildHelixSelectionCaptureCommand('/tmp/a%sh{x}/sel.txt', 'darwin'), null);
  assert.equal(
    buildHelixSelectionCaptureCommand('/tmp/sel file.txt', 'darwin'),
    ':pipe-to cat>"/tmp/sel file.txt"\r'
  );
  assert.equal(
    buildHelixSelectionCaptureCommand('C:\\Temp\\sel.txt', 'win32'),
    ':pipe-to findstr "^">"C:\\Temp\\sel.txt"\r'
  );
});

test('parseHelixStateFile reads cwd, numbers, then the buffer name up to the end marker', () => {
  const content = '/Volumes/Z/DEV/HelixApp\n18\n5\n16\n19\nsrc/extension.ts\nHXEND\n';
  assert.equal(isHelixStateFileComplete(content), true);
  assert.deepEqual(parseHelixStateFile(content, 'darwin'), {
    filePath: path.resolve('/Volumes/Z/DEV/HelixApp', 'src/extension.ts'),
    line: 18,
    col: 5,
    selectionLineStart: 16,
    selectionLineEnd: 19,
  });
  const afterCd = parseHelixStateFile('/Volumes/Z/DEV/Other\n3\n1\n3\n3\n../HelixApp/package.json\nHXEND\n', 'darwin');
  assert.equal(afterCd.filePath, path.resolve('/Volumes/Z/DEV/Other', '../HelixApp/package.json'));
});

test('parseHelixStateFile keeps hostile buffer names as plain data', () => {
  const parse = (name) => parseHelixStateFile(`/w\n1\n1\n1\n1\n${name}\nHXEND\n`, 'darwin');
  assert.equal(parse("a'$(touch X)'.txt").filePath, "/w/a'$(touch X)'.txt");
  assert.equal(parse(' "quoted".txt').filePath, '/w/ "quoted".txt');
  assert.equal(parse('nl\ntouch X\nHXEND').filePath, '/w/nl\ntouch X\nHXEND');
});

test('parseHelixStateFile rejects incomplete files, scratch buffers and shells that report no name', () => {
  assert.equal(isHelixStateFileComplete('/w\n1\n1\n1\n1\nfile.txt\n'), false);
  assert.equal(parseHelixStateFile('/w\n1\n1\n1\n1\nfile.txt\n', 'darwin'), null);
  assert.equal(parseHelixStateFile('/w\n1\n1\n1\n1\n[scratch]\nHXEND\n', 'darwin'), null);
  // dash/fish cannot read their own command string: the name line is empty.
  assert.equal(parseHelixStateFile('/w\n1\n1\n1\n1\n\nHXEND\n', 'darwin'), null);
  assert.equal(parseHelixStateFile('', 'darwin'), null);
});

test('parseHelixStateFile strips cmd.exe quotes and CRLF on Windows only', () => {
  const win = parseHelixStateFile('C:\\work\r\n4\r\n2\r\n4\r\n4\r\n"src\\a&b.ts"\r\nHXEND\r\n', 'win32');
  assert.equal(win.line, 4);
  assert.equal(win.col, 2);
  assert.ok(win.filePath.endsWith('a&b.ts'), win.filePath);
  assert.equal(win.filePath.includes('"'), false);
});

test('isIsolationOwnerAlive needs a fresh heartbeat and, on the same host, a live process', () => {
  const owner = { sessionId: 's1', pid: 111, host: 'mac', at: 1_000_000 };
  const alive = () => true;
  const dead = () => false;
  assert.equal(isIsolationOwnerAlive(owner, 'mac', 1_000_500, alive), true);
  assert.equal(isIsolationOwnerAlive(owner, 'mac', 1_000_500, dead), false);
  assert.equal(isIsolationOwnerAlive(owner, 'mac', 1_000_000 + 151_000, alive), false);
  // A different host cannot be probed: only the heartbeat counts.
  assert.equal(isIsolationOwnerAlive(owner, 'other', 1_000_500, dead), true);
  assert.equal(isIsolationOwnerAlive(undefined, 'mac', 1, alive), false);
});

test('looksIsolated recognises values written by Helix Toggle itself', () => {
  assert.equal(looksIsolated(['helixToggle.toggle', 'helixToggle.noop', '-workbench.action.quickOpen']), true);
  assert.equal(looksIsolated(['-workbench.action.quickOpen']), false);
  assert.equal(looksIsolated(undefined), false);
});

test('buildIsolatedSkipShellList negates defaults but keeps clipboard, own commands and user entries', () => {
  const list = buildIsolatedSkipShellList(
    ['workbench.action.quickOpen', 'workbench.action.terminal.paste', 'workbench.action.togglePanel', 'notifications.hideToasts'],
    ['workbench.action.terminal.paste'],
    ['helixToggle.toggle', 'helixToggle.noop'],
    ['workbench.action.togglePanel', 'my.custom.command', '-workbench.action.quickOpen', 42]
  );
  assert.deepEqual(list, [
    'helixToggle.toggle',
    'helixToggle.noop',
    'workbench.action.terminal.paste',
    'workbench.action.togglePanel',
    'my.custom.command',
    '-workbench.action.quickOpen',
    '-notifications.hideToasts',
  ]);
  assert.equal(looksIsolated(list), true);
  assert.equal(buildIsolatedSkipShellList(['a'], [], ['helixToggle.noop'], undefined).includes('-a'), true);
});

test('clampPosition converts 1-based coords to 0-based clamped VS Code positions', () => {
  const lineLengths = [10, 4, 0];
  assert.deepEqual(
    clampPosition(2, 3, lineLengths.length, (l) => lineLengths[l]),
    { line: 1, character: 2 }
  );
  assert.deepEqual(
    clampPosition(99, 99, lineLengths.length, (l) => lineLengths[l]),
    { line: 2, character: 0 }
  );
  assert.deepEqual(
    clampPosition(0, 0, lineLengths.length, (l) => lineLengths[l]),
    { line: 0, character: 0 }
  );
  assert.deepEqual(
    clampPosition(5, 5, 0, () => 0),
    { line: 0, character: 0 }
  );
});

test('resolveSelectionOffsets collapses 1-char Helix normal cursor to zero-width VS Code cursor', () => {
  const doc = 'alpha beta\ngamma delta\n';
  const target = { filePath: '/tmp/a.txt', line: 2, col: 7, selectionLineStart: 2, selectionLineEnd: 2 };
  const offsets = resolveSelectionOffsets(doc, target, 'd');
  // Line 2 starts at offset 11 ("gamma delta"), col 7 -> offset 17 ('d')
  assert.deepEqual(offsets, { anchorOffset: 17, activeOffset: 17 });
});

test('resolveSelectionOffsets preserves single-line forward and backward selections', () => {
  const doc = 'const msg = "hello";\n';
  // Forward selection of "hello" (indices 13..18); Helix cursor sits on 'o' (col 18 -> offset 17)
  const forward = resolveSelectionOffsets(
    doc,
    { filePath: '/tmp/a.ts', line: 1, col: 18, selectionLineStart: 1, selectionLineEnd: 1 },
    'hello'
  );
  assert.deepEqual(forward, { anchorOffset: 13, activeOffset: 18 });

  // Backward selection of "hello"; Helix cursor sits on 'h' (col 14 -> offset 13)
  const backward = resolveSelectionOffsets(
    doc,
    { filePath: '/tmp/a.ts', line: 1, col: 14, selectionLineStart: 1, selectionLineEnd: 1 },
    'hello'
  );
  assert.deepEqual(backward, { anchorOffset: 18, activeOffset: 13 });
});

test('resolveSelectionOffsets preserves multi-line selections including full-line trailing newline', () => {
  const doc = 'first line\nsecond line\nthird line\n';
  // xjj from line 1 selects lines 1..3 including trailing '\n'; cursor on line 3 col 11 ('\n' -> offset 33)
  const multi = resolveSelectionOffsets(
    doc,
    { filePath: '/tmp/a.txt', line: 3, col: 11, selectionLineStart: 1, selectionLineEnd: 3 },
    'first line\nsecond line\nthird line\n'
  );
  assert.deepEqual(multi, { anchorOffset: 0, activeOffset: doc.length });
});

test('resolveSelectionOffsets falls back to line bounds when rawSelectedText is unavailable', () => {
  const doc = 'one\ntwo\nthree\nfour\n';
  const fallback = resolveSelectionOffsets(doc, {
    filePath: '/tmp/a.txt',
    line: 3,
    col: 2,
    selectionLineStart: 2,
    selectionLineEnd: 3,
  });
  assert.deepEqual(fallback, { anchorOffset: 4, activeOffset: 13 });
});

test('buildHelixSelectionExtensionKeys generates accurate Helix motions', () => {
  assert.deepEqual(buildHelixSelectionExtensionKeys(3, 5, 3, 5), []);
  assert.deepEqual(buildHelixSelectionExtensionKeys(1, 7, 1, 11), ['v', '4l']);
  assert.deepEqual(buildHelixSelectionExtensionKeys(1, 3, 2, 2), ['v', '2gg', 'gh', '1l']);
  assert.deepEqual(buildHelixSelectionExtensionKeys(2, 1, 4, 1), ['v', '4gg', 'gh']);
});

test('buildHelixInjectCommand drains stdin, quotes the payload path and refuses unsafe input', () => {
  assert.equal(
    buildHelixInjectCommand('/tmp/helix mode/in-1.txt', 'darwin'),
    ':pipe cat>/dev/null;cat "/tmp/helix mode/in-1.txt"\r'
  );
  assert.equal(buildHelixInjectCommand('/tmp/$(touch x).txt', 'linux'), null);
  assert.equal(buildHelixInjectCommand('/tmp/a%sh{x}.txt', 'linux'), null);
  assert.equal(buildHelixInjectCommand('C:\\Temp\\in.txt', 'win32'), null);
});

test('buildHelixBufferCaptureCommand writes through a temporary name', () => {
  assert.equal(
    buildHelixBufferCaptureCommand('/tmp/hm/buf-1.txt', 'linux'),
    ':pipe-to cat>"/tmp/hm/buf-1.txt.tmp"&&mv "/tmp/hm/buf-1.txt.tmp" "/tmp/hm/buf-1.txt"\r'
  );
  assert.equal(buildHelixBufferCaptureCommand('/tmp/a";rm -rf x;".txt', 'linux'), null);
  assert.equal(buildHelixBufferCaptureCommand('C:\\Temp\\buf.txt', 'win32'), null);
});

test('compensatePipeTrailingNewline adds the line ending Helix is about to strip', () => {
  assert.equal(compensatePipeTrailingNewline('a\n', true), 'a\n');
  assert.equal(compensatePipeTrailingNewline('a', false), 'a');
  assert.equal(compensatePipeTrailingNewline('a\n', false), 'a\n\n');
  assert.equal(compensatePipeTrailingNewline('a\n\n', false), 'a\n\n\n');
  assert.equal(compensatePipeTrailingNewline('a\r\n', false), 'a\r\n\r\n');
  assert.equal(compensatePipeTrailingNewline('', false), '');
});

test('buildHelixGotoKeys collapses onto a 1-based line and column', () => {
  assert.equal(buildHelixGotoKeys(1, 1), '1gg');
  assert.equal(buildHelixGotoKeys(12, 5), '12gg4l');
  assert.equal(buildHelixGotoKeys(0, Number.NaN), '1gg');
});

test('sameText ignores CRLF versus LF only', () => {
  assert.equal(sameText('a\r\nb\r\n', 'a\nb\n'), true);
  assert.equal(sameText('a\nb', 'a\nb\n'), false);
  assert.equal(sameText('', ''), true);
});

test('isEmptyScratchText accepts nothing or a lone line ending', () => {
  assert.equal(isEmptyScratchText(''), true);
  assert.equal(isEmptyScratchText('\n'), true);
  assert.equal(isEmptyScratchText('\r\n'), true);
  assert.equal(isEmptyScratchText(' \n'), false);
  assert.equal(isEmptyScratchText('\n\n'), false);
});

test('parseSttyRawMode detects a terminal that left canonical mode', () => {
  const cooked = 'speed 9600 baud;\nlflags: icanon isig iexten echo echoe\niflags: icrnl ixon';
  const raw = 'speed 9600 baud;\nlflags: -icanon -isig -iexten -echo\niflags: -icrnl -ixon';
  assert.equal(parseSttyRawMode(cooked), false);
  assert.equal(parseSttyRawMode(raw), true);
  assert.equal(parseSttyRawMode('speed 38400 baud; line = 0;\n-brkint -icrnl -imaxbel\n-icanon -echo'), true);
  assert.equal(parseSttyRawMode(''), false);
});

test('parseHelixBufferState tells a scratch buffer apart from an unusable state file', () => {
  const scratch = parseHelixBufferState('/work\n3\n7\n3\n3\n[scratch]\nHXEND\n', 'linux');
  assert.deepEqual(scratch, { kind: 'scratch', line: 3, col: 7 });

  const file = parseHelixBufferState('/work\n2\n4\n1\n2\nsrc/a.ts\nHXEND\n', 'linux');
  assert.deepEqual(file, {
    kind: 'file',
    target: { filePath: '/work/src/a.ts', line: 2, col: 4, selectionLineStart: 1, selectionLineEnd: 2 },
  });

  assert.equal(parseHelixBufferState('/work\n2\n4\n1\n2\n\nHXEND\n', 'linux'), null);
  assert.equal(parseHelixBufferState('/work\n2\n4\n1\n2\nsrc/a.ts\n', 'linux'), null);
  assert.equal(parseHelixStateFile('/work\n3\n7\n3\n3\n[scratch]\nHXEND\n', 'linux'), null);
});

test('resolveHelixBufferName expands the ~ Helix puts on files under home', () => {
  const on = (...present) => ({ homeDir: '/home/u', exists: (p) => present.includes(p) });
  // Under the working directory, and outside home: unchanged behaviour.
  assert.equal(resolveHelixBufferName('src/a.ts', '/work', on(), 'linux'), '/work/src/a.ts');
  assert.equal(resolveHelixBufferName('/etc/hosts', '/work', on(), 'linux'), '/etc/hosts');
  // Under home but outside the working directory.
  assert.equal(resolveHelixBufferName('~/Downloads/x.csv', '/work', on('/home/u/Downloads/x.csv'), 'linux'), '/home/u/Downloads/x.csv');
  assert.equal(resolveHelixBufferName('~', '/work', on('/home/u'), 'linux'), '/home/u');
  // A buffer for a file not written yet: home is the likelier reading.
  assert.equal(resolveHelixBufferName('~/new.txt', '/work', on(), 'linux'), '/home/u/new.txt');
  // Only a tilde followed by a separator is the home shorthand.
  assert.equal(resolveHelixBufferName('~backup.txt', '/work', on(), 'linux'), '/work/~backup.txt');
  assert.equal(resolveHelixBufferName('~user/x', '/work', on(), 'linux'), '/work/~user/x');
  // A directory literally called "~" under the working directory.
  assert.equal(resolveHelixBufferName('~/x.csv', '/work', on('/work/~/x.csv'), 'linux'), '/work/~/x.csv');
  // Without the home directory nothing is expanded.
  assert.equal(resolveHelixBufferName('~/x.csv', '/work', {}, 'linux'), '/work/~/x.csv');
  assert.equal(resolveHelixBufferName('rel.txt', '', on(), 'linux'), null);
});

test('resolveHelixBufferName refuses to guess when both readings of ~ exist', () => {
  const both = (known) => ({
    homeDir: '/home/u',
    exists: (p) => p === '/home/u/x.csv' || p === '/work/~/x.csv',
    isKnown: (p) => known.includes(p),
  });
  assert.equal(resolveHelixBufferName('~/x.csv', '/work', both([]), 'linux'), null);
  assert.equal(resolveHelixBufferName('~/x.csv', '/work', both(['/home/u/x.csv', '/work/~/x.csv']), 'linux'), null);
  // The one the extension itself handed to Helix settles it.
  assert.equal(resolveHelixBufferName('~/x.csv', '/work', both(['/home/u/x.csv']), 'linux'), '/home/u/x.csv');
  assert.equal(resolveHelixBufferName('~/x.csv', '/work', both(['/work/~/x.csv']), 'linux'), '/work/~/x.csv');

  const state = '/work\n2\n4\n2\n2\n~/x.csv\nHXEND\n';
  assert.equal(parseHelixBufferState(state, 'linux', both([])), null);
  assert.deepEqual(parseHelixBufferState(state, 'linux', both(['/home/u/x.csv'])), {
    kind: 'file',
    target: { filePath: '/home/u/x.csv', line: 2, col: 4, selectionLineStart: 2, selectionLineEnd: 2 },
  });
  assert.equal(parseHelixStateFile(state, 'linux', both(['/home/u/x.csv'])).filePath, '/home/u/x.csv');
});

test('toHelixPaste wraps the body of a typed command in one bracketed paste', () => {
  assert.equal(toHelixPaste(':open "a b.txt:1:1"\r'), ':\x1b[200~open "a b.txt:1:1"\x1b[201~\r');
  // Anything that is not a plain `:command\r`, or that could end the paste early, is left alone.
  assert.equal(toHelixPaste('iHello'), 'iHello');
  assert.equal(toHelixPaste(':\r'), ':\r');
  assert.equal(toHelixPaste(':open "a\x1b[201~b"\r'), ':open "a\x1b[201~b"\r');
  assert.equal(toHelixPaste(':open "a\nb"\r'), ':open "a\nb"\r');
});

test('buildHelixBufferCloseCommand quotes the path like :open does', () => {
  assert.equal(buildHelixBufferCloseCommand('/tmp/hm/anchor-1'), ':buffer-close "/tmp/hm/anchor-1"\r');
  assert.equal(buildHelixBufferCloseCommand('/tmp/a "b" %sh{x}'), ':buffer-close "/tmp/a ""b"" %%sh{x}"\r');
  assert.equal(buildHelixBufferCloseCommand('/tmp/a\nb'), null);
  assert.equal(buildHelixBufferCloseCommand(''), null);
});

test('buildHelixSentinelText is multi-line, unique per id and ends in a newline', () => {
  const text = buildHelixSentinelText('abc-123');
  assert.equal(text, 'helix-toggle sentinel\nabc-123\nend of sentinel\n');
  assert.notEqual(text, buildHelixSentinelText('abc-124'));
});

const TITLE_LABELS = { untitled: 'Untitled', files: (n) => `${n} files` };
const title = (paths = [], untitled = 0) => buildHelixTabTitle(paths, untitled, TITLE_LABELS);

test('buildHelixTabTitle names the tab after the file, and plainly without one', () => {
  assert.equal(title(['/home/u/project/src/main.rs']), 'Helix - main.rs');
  assert.equal(title(['C:\\Users\\u\\notes.txt']), 'Helix - notes.txt');
  assert.equal(title(['/tmp/with space.md']), 'Helix - with space.md');
  assert.equal(title(['plain.txt']), 'Helix - plain.txt');
  assert.equal(title(), 'Helix');
  assert.equal(title([]), 'Helix');
  assert.equal(title(['']), 'Helix');
  assert.equal(title(['/tmp/dir/']), 'Helix');
  // Control characters cannot be shown in a tab label.
  assert.equal(title(['/tmp/a\tb\n.txt']), 'Helix - ab.txt');
});

test('buildHelixTabTitle says when Helix holds more than one buffer', () => {
  assert.equal(title(['/a/x.ts', '/a/y.ts']), 'Helix - 2 files');
  assert.equal(title(['/a/x.ts', '/a/x.ts']), 'Helix - x.ts');
  assert.equal(title(['/a/x.ts'], 2), 'Helix - 3 files');
  assert.equal(title([], 1), 'Helix - Untitled');
  assert.equal(title([], 2), 'Helix - 2 files');
  assert.equal(title([], 0), 'Helix');
  assert.equal(title([], -1), 'Helix');
});

const tab = (key, extra = {}) => ({
  key,
  scheme: 'file',
  fsPath: key.replace(/^file:\/\//, ''),
  isDirty: false,
  isActive: false,
  ...extra,
});

test('planTabCarry keeps tab order, merges split tabs and marks the active document', () => {
  const plan = planTabCarry(
    [
      tab('file:///w/a.ts'),
      tab('file:///w/b.ts', { isActive: true }),
      tab('file:///w/a.ts', { isDirty: true }),
      tab('file:///w/c.ts'),
    ],
    { canCarryUnsaved: true, limit: 200 }
  );
  assert.deepEqual(
    plan.items.map((item) => [item.key, item.kind, item.isActive]),
    [
      ['file:///w/a.ts', 'unsavedFile', false],
      ['file:///w/b.ts', 'file', true],
      ['file:///w/c.ts', 'file', false],
    ]
  );
  assert.deepEqual(plan.closeOnly, []);
  assert.equal(plan.leftBehind, 0);
});

test('planTabCarry leaves .git files, untypeable paths and other editors behind', () => {
  const plan = planTabCarry(
    [
      tab('file:///w/.git/COMMIT_EDITMSG'),
      tab('file:///w/bad\nname.ts'),
      { key: 'vscode-userdata:/settings.json', scheme: 'vscode-userdata', isDirty: false, isActive: false },
      tab('file:///w/ok.ts'),
    ],
    { canCarryUnsaved: true, limit: 200 }
  );
  assert.deepEqual(plan.items.map((item) => item.key), ['file:///w/ok.ts']);
  assert.equal(plan.leftBehind, 2);
});

test('planTabCarry lets the toggle open the active tab inside .git, and only the active one', () => {
  const tabs = [tab('file:///w/.git/COMMIT_EDITMSG', { isActive: true }), tab('file:///w/.git/config')];
  const entered = planTabCarry(tabs, { canCarryUnsaved: true, limit: 200, exemptActive: true });
  assert.deepEqual(entered.items.map((item) => [item.key, item.kind]), [['file:///w/.git/COMMIT_EDITMSG', 'file']]);
  assert.equal(entered.leftBehind, 1);
  // Absorbing a tab that merely became active keeps .git files out.
  const absorbed = planTabCarry(tabs.slice(0, 1), { canCarryUnsaved: true, limit: 1 });
  assert.deepEqual(absorbed.items, []);
});

test('planTabCarry carries untitled documents as scratch or pathed buffers', () => {
  const plan = planTabCarry(
    [
      { key: 'untitled:Untitled-1', scheme: 'untitled', isDirty: true, isEmpty: false, isActive: false },
      { key: 'untitled:/w/new.ts', scheme: 'untitled', fsPath: '/w/new.ts', isDirty: true, isEmpty: false, isActive: false },
      { key: 'untitled:Untitled-2', scheme: 'untitled', isDirty: false, isEmpty: true, isActive: false },
      { key: 'untitled:/w/empty.ts', scheme: 'untitled', fsPath: '/w/empty.ts', isDirty: true, isEmpty: true, isActive: false },
      { key: 'untitled:Untitled-3', scheme: 'untitled', isDirty: true, isEmpty: false, isActive: false, excluded: true },
    ],
    { canCarryUnsaved: true, limit: 200 }
  );
  assert.deepEqual(
    plan.items.map((item) => [item.key, item.kind, item.fsPath]),
    [
      ['untitled:Untitled-1', 'scratch', undefined],
      ['untitled:/w/new.ts', 'pathedUntitled', '/w/new.ts'],
    ]
  );
  assert.deepEqual(plan.closeOnly, ['untitled:Untitled-2', 'untitled:/w/empty.ts']);
  assert.equal(plan.leftBehind, 1);
});

test('planTabCarry leaves unsaved text in VS Code where it cannot be carried', () => {
  const plan = planTabCarry(
    [
      tab('file:///w/a.ts', { isDirty: true }),
      tab('file:///w/b.ts'),
      { key: 'untitled:Untitled-1', scheme: 'untitled', isDirty: true, isEmpty: false, isActive: true },
    ],
    { canCarryUnsaved: false, limit: 200 }
  );
  assert.deepEqual(plan.items.map((item) => [item.key, item.kind]), [['file:///w/b.ts', 'file']]);
  assert.equal(plan.leftBehind, 2);
});

test('planTabCarry keeps the active document when there are too many', () => {
  const tabs = ['a', 'b', 'c', 'd'].map((name) => tab(`file:///w/${name}.ts`, { isActive: name === 'd' }));
  const plan = planTabCarry(tabs, { canCarryUnsaved: true, limit: 2 });
  assert.deepEqual(plan.items.map((item) => item.key), ['file:///w/a.ts', 'file:///w/d.ts']);
  assert.equal(plan.leftBehind, 2);
});

test('matchScratchLanguages gives a buffer still holding its text that document\'s language', () => {
  const handed = [
    { text: '{"a": 1}', languageId: 'json' },
    { text: '# Notes\r\n', languageId: 'markdown' },
  ];
  // Walk order differs from hand-over order; a final line ending and CRLF do not count.
  assert.deepEqual(matchScratchLanguages(handed, ['# Notes\n', '{"a": 1}\n']), ['markdown', 'json']);
});

test('matchScratchLanguages pairs edited buffers in order only when as many came back as went in', () => {
  const handed = [
    { text: 'one', languageId: 'json' },
    { text: 'two', languageId: 'yaml' },
    { text: 'three', languageId: 'sql' },
  ];
  assert.deepEqual(matchScratchLanguages(handed, ['one edited', 'two', 'three edited']), ['json', 'yaml', 'sql']);
  // One was closed in Helix: only exact texts can still be trusted.
  assert.deepEqual(matchScratchLanguages(handed, ['one edited', 'three']), [undefined, 'sql']);
  // One was made in Helix: the same.
  assert.deepEqual(
    matchScratchLanguages(handed, ['new', 'one', 'two edited', 'three edited']),
    [undefined, 'json', undefined, undefined]
  );
});

test('matchScratchLanguages uses each language once, even for buffers with the same text', () => {
  const handed = [
    { text: 'same', languageId: 'json' },
    { text: 'same', languageId: 'yaml' },
  ];
  assert.deepEqual(matchScratchLanguages(handed, ['same', 'same', 'same']), ['json', 'yaml', undefined]);
  assert.deepEqual(matchScratchLanguages([], ['anything']), [undefined]);
});

test('planReturningBuffers: clean files come back by path, modified ones with their text, in Helix order', () => {
  const file = (filePath, line = 1, col = 1) => ({ kind: 'file', target: { filePath, line, col } });
  const scratch = (line, col) => ({ kind: 'scratch', line, col });
  const onDisk = new Set(['/w/a.txt', '/w/big.log', '/w/c.txt']);
  const listed = [file('/w/a.txt'), file('/w/big.log', 5, 3), scratch(1, 1), file('/w/c.txt', 2, 2), scratch(2, 4), file('/w/new.txt')];
  const remaining = [
    { state: file('/w/c.txt', 2, 2), text: 'C modified' },
    { state: scratch(2, 4), text: 'typed\n' },
  ];
  const preCaptured = new Map([['/w/new.txt', 'never written']]);
  const plan = planReturningBuffers(listed, remaining, preCaptured, (p) => onDisk.has(p));
  assert.deepEqual(
    plan.map((r) => (r.kind === 'clean' ? `clean:${r.target.filePath}:${r.target.line}:${r.target.col}` : `text:${r.buffer.text}`)),
    ['clean:/w/a.txt:1:1', 'clean:/w/big.log:5:3', 'text:C modified', 'text:typed\n', 'text:never written']
  );
});

test('planReturningBuffers never drops text Helix still holds, and drops closed files that left the disk without text', () => {
  const file = (filePath) => ({ kind: 'file', target: { filePath, line: 1, col: 1 } });
  const scratch = (line, col) => ({ kind: 'scratch', line, col });
  // Remaining buffers that match nothing listed (e.g. the fresh scratch Helix opens when it closed everything).
  const plan = planReturningBuffers(
    [file('/w/gone.txt'), scratch(3, 3)],
    [{ state: scratch(1, 1), text: '\n' }, { state: file('/w/elsewhere.txt'), text: 'kept' }],
    new Map(),
    () => false
  );
  assert.deepEqual(
    plan.map((r) => r.kind === 'text' && r.buffer.text),
    ['\n', 'kept']
  );
  // A modified file wins over text read before the close, and keeps the cursor it was listed with.
  const listedAt = { kind: 'file', target: { filePath: '/w/x.txt', line: 1, col: 2 } };
  const afterSelectAll = { kind: 'file', target: { filePath: '/w/x.txt', line: 3, col: 9 } };
  const both = planReturningBuffers(
    [listedAt],
    [{ state: afterSelectAll, text: 'after' }],
    new Map([['/w/x.txt', 'before']]),
    () => true
  );
  assert.deepEqual(both.map((r) => r.kind === 'text' && [r.buffer.text, r.buffer.state.target.line, r.buffer.state.target.col]), [['after', 1, 2]]);
  assert.equal(HELIX_CLOSE_CLEAN_BUFFERS_COMMAND, ':buffer-close-all\r');
});

test('parseHelixSessionRecord gives back what was stored and nothing it cannot vouch for', () => {
  const running = {
    version: 1,
    state: 'running',
    files: ['/w/a.txt', '/w/b.txt'],
    focused: { filePath: '/w/b.txt', line: 12, col: 4 },
    viewColumn: 2,
    languages: { '/w/a.txt': 'markdown' },
    unsavedFiles: [{ filePath: '/w/a.txt', text: 'unsaved', diskHash: 'abc' }],
    untitled: [{ text: 'note', languageId: 'json' }, { futurePath: '/w/new.txt', text: 'new' }],
    tabs: [],
    unsavedTabs: [],
  };
  // What storage hands back is the JSON of what was stored.
  const stored = JSON.parse(JSON.stringify(running));
  assert.deepEqual(parseHelixSessionRecord(stored), {
    ...running,
    untitled: [
      { futurePath: undefined, text: 'note', languageId: 'json' },
      { futurePath: '/w/new.txt', text: 'new', languageId: undefined },
    ],
    focusedTab: undefined,
  });

  const quit = parseHelixSessionRecord({
    version: 1,
    state: 'quit',
    tabs: ['file:///w/a.txt', 'untitled:Untitled-1'],
    unsavedTabs: ['untitled:Untitled-1'],
    focusedTab: 'file:///w/a.txt',
  });
  assert.equal(quit.state, 'quit');
  assert.deepEqual(quit.tabs, ['file:///w/a.txt', 'untitled:Untitled-1']);
  assert.deepEqual(quit.unsavedTabs, ['untitled:Untitled-1']);
  assert.equal(quit.focusedTab, 'file:///w/a.txt');
  assert.deepEqual([quit.files, quit.unsavedFiles, quit.untitled, quit.languages], [[], [], [], {}]);

  for (const notARecord of [undefined, null, 'running', 7, [], {}, { version: 2, state: 'running' }, { version: 1, state: 'paused' }]) {
    assert.equal(parseHelixSessionRecord(notARecord), undefined);
  }

  const damaged = parseHelixSessionRecord({
    version: 1,
    state: 'running',
    files: ['/w/a.txt', 3, '', null],
    focused: { filePath: '/w/a.txt', line: 'x', col: -2 },
    viewColumn: -1,
    languages: { '/w/a.txt': 5, '/w/b.txt': 'rust' },
    unsavedFiles: [{ filePath: '/w/a.txt' }, { text: 'no path' }, 'junk'],
    untitled: [{ text: 4 }, { text: '' }],
    tabs: 'nope',
  });
  assert.deepEqual(damaged.files, ['/w/a.txt']);
  assert.deepEqual(damaged.focused, { filePath: '/w/a.txt', line: 1, col: 1 });
  assert.equal(damaged.viewColumn, undefined);
  assert.deepEqual(damaged.languages, { '/w/b.txt': 'rust' });
  assert.deepEqual(damaged.unsavedFiles, []);
  // An untitled document with no text is still one that entered Helix.
  assert.deepEqual(damaged.untitled, [{ futurePath: undefined, text: '', languageId: undefined }]);
  assert.deepEqual(damaged.tabs, []);
});

test('planSessionRestore reopens each handed file still on disk once, in order, and focuses the one Helix was on', () => {
  const record = (extra) =>
    parseHelixSessionRecord({ version: 1, state: 'running', files: ['/w/a.txt', '/w/gone.txt', '/w/b.txt', '/w/a.txt'], ...extra });
  const onDisk = (present) => (filePath) => present.includes(filePath);

  assert.deepEqual(planSessionRestore(record({ focused: { filePath: '/w/b.txt', line: 9, col: 3 } }), onDisk(['/w/a.txt', '/w/b.txt'])), {
    files: ['/w/a.txt', '/w/b.txt'],
    focused: { filePath: '/w/b.txt', line: 9, col: 3 },
  });
  // The focused file is gone: the first one that is left gets the focus, at its top.
  assert.deepEqual(planSessionRestore(record({ focused: { filePath: '/w/gone.txt', line: 9, col: 3 } }), onDisk(['/w/a.txt', '/w/b.txt'])), {
    files: ['/w/a.txt', '/w/b.txt'],
    focused: { filePath: '/w/a.txt', line: 1, col: 1 },
  });
  // A focused file Helix was never handed by path (opened from an untitled tab that got a name).
  assert.deepEqual(planSessionRestore(record({ focused: { filePath: '/w/c.txt', line: 2, col: 2 } }), onDisk(['/w/b.txt', '/w/c.txt'])), {
    files: ['/w/c.txt', '/w/b.txt'],
    focused: { filePath: '/w/c.txt', line: 2, col: 2 },
  });
  assert.deepEqual(planSessionRestore(record({}), () => false), { files: [], focused: undefined });
});
