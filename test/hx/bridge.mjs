// Exposes the real command builders and parsers from src/utils.ts to gate.py.
// Reads a JSON array of requests on stdin and prints a JSON array of results.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const built = esbuild.buildSync({
  entryPoints: [path.join(repo, 'src/utils.ts')],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
});
const moduleObj = { exports: {} };
new Function('exports', 'require', 'module', built.outputFiles[0].text)(moduleObj.exports, require, moduleObj);
const utils = moduleObj.exports;

let input = '';
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  // Production sends every `:command` as one bracketed paste (see toHelixPaste).
  const paste = (command) => (command === null ? null : utils.toHelixPaste(command));
  const results = JSON.parse(input).map((request) => {
    switch (request.op) {
      case 'state':
        return paste(utils.buildHelixStateCaptureCommand(request.path, process.platform));
      case 'sel':
        return paste(utils.buildHelixSelectionCaptureCommand(request.path, process.platform));
      case 'open':
        return paste(utils.buildHelixOpenCommand(request.path, request.line ?? 1, request.col ?? 1, true));
      case 'parse':
        return utils.parseHelixStateFile(request.content, process.platform);
      case 'bufstate':
        // `home` and `known` stand for what the controller knows about the session.
        return utils.parseHelixBufferState(request.content, process.platform, {
          homeDir: request.home,
          exists: (filePath) => fs.existsSync(filePath),
          isKnown: (filePath) => (request.known ?? []).includes(filePath),
        });
      case 'inject':
        return paste(utils.buildHelixInjectCommand(request.path, process.platform));
      case 'capture':
        return paste(utils.buildHelixBufferCaptureCommand(request.path, process.platform));
      case 'new':
        return paste(utils.HELIX_NEW_SCRATCH_COMMAND);
      case 'closeClean':
        // Sent as typed keys, like `:bn`, not as a paste.
        return utils.HELIX_CLOSE_CLEAN_BUFFERS_COMMAND;
      case 'bclose':
        return paste(utils.buildHelixBufferCloseCommand(request.path));
      case 'sentinel':
        return utils.buildHelixSentinelText(request.id);
      case 'compensate':
        return utils.compensatePipeTrailingNewline(request.text, request.ends);
      case 'goto':
        return utils.buildHelixGotoKeys(request.line, request.col);
      case 'stty':
        return utils.parseSttyRawMode(request.output);
      case 'emptyScratch':
        return utils.isEmptyScratchText(request.text);
      default:
        throw new Error(`unknown op: ${request.op}`);
    }
  });
  process.stdout.write(JSON.stringify(results));
});
