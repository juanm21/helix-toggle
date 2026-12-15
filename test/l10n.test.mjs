import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const srcFiles = fs.readdirSync(path.join(root, 'src')).filter((f) => f.endsWith('.ts'));

/** The English texts of src/messages.ts: first arguments of vscode.l10n.t. */
function messageTexts() {
  const source = read('src/messages.ts');
  const texts = [...source.matchAll(/vscode\.l10n\.t\(\s*'([^'\\]*)'/g)].map((m) => m[1]);
  // every call must have been matched, i.e. use a plain single-quoted literal
  assert.equal(texts.length, source.split('vscode.l10n.t(').length - 1, 'every l10n.t call takes a plain literal');
  return texts;
}

test('user-facing texts are only localized from src/messages.ts', () => {
  for (const file of srcFiles.filter((f) => f !== 'messages.ts')) {
    assert.ok(!/\bl10n\.t\(/.test(read(`src/${file}`)), `${file} calls l10n.t; move the text to messages.ts`);
  }
  const texts = messageTexts();
  assert.ok(texts.length > 20);
  assert.equal(new Set(texts).size, texts.length, 'no duplicated texts');
});

test('translation bundles only translate texts that exist, keeping their placeholders', () => {
  const dir = path.join(root, 'l10n');
  const bundles = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^bundle\.l10n\..+\.json$/.test(f)) : [];
  if (bundles.length > 0) {
    assert.equal(JSON.parse(read('package.json')).l10n, './l10n', 'package.json needs "l10n": "./l10n"');
  }
  const texts = new Set(messageTexts());
  const placeholders = (s) => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort().join();
  for (const file of bundles) {
    for (const [key, value] of Object.entries(JSON.parse(read(`l10n/${file}`)))) {
      assert.ok(texts.has(key), `${file}: "${key}" is not a text in messages.ts`);
      assert.equal(placeholders(value), placeholders(key), `${file}: placeholders of "${key}"`);
    }
  }
});

test('package.json texts all come from package.nls.json', () => {
  const manifest = read('package.json');
  const nls = JSON.parse(read('package.nls.json'));
  const used = new Set([...manifest.matchAll(/"%([^%"]+)%"/g)].map((m) => m[1]));
  assert.deepEqual([...used].filter((k) => !(k in nls)), [], 'keys missing from package.nls.json');
  assert.deepEqual(Object.keys(nls).filter((k) => !used.has(k)), [], 'unused keys in package.nls.json');
  for (const file of fs.readdirSync(root).filter((f) => /^package\.nls\..+\.json$/.test(f))) {
    const extra = Object.keys(JSON.parse(read(file))).filter((k) => !(k in nls));
    assert.deepEqual(extra, [], `${file} has keys package.nls.json does not`);
  }
});
