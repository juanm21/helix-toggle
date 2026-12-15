#!/usr/bin/env bash
# Build Helix Toggle from this checkout and install it into the local VS Code.
#
#   npm run install:local
#   CODE_BIN=code-insiders npm run install:local   # any VS Code-compatible CLI
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

CODE_BIN="${CODE_BIN:-code}"
if ! command -v "$CODE_BIN" >/dev/null 2>&1; then
  echo "error: '$CODE_BIN' not found in PATH." >&2
  echo "In VS Code run \"Shell Command: Install 'code' command in PATH\", or set CODE_BIN." >&2
  exit 1
fi

[ -d node_modules ] || npm ci

npm test

# Package into a temp dir so an existing .vsix in the repo is left alone.
out_dir="$(mktemp -d)"
trap 'rm -rf "$out_dir"' EXIT
vsix="$out_dir/helix-toggle.vsix"

# vsce runs vscode:prepublish first: typecheck + production build.
npx vsce package --allow-missing-repository --out "$vsix"
"$CODE_BIN" --install-extension "$vsix" --force

echo
echo "Installed. Run \"Developer: Reload Window\" in VS Code to load the new build."
