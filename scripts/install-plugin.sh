#!/bin/sh
# Orca refuses a plugin folder containing symlinks (node_modules/.bin), so install a copy of the
# plugin's own files. Extra arguments, such as --approve <fingerprint>, go to `orca plugin install`.
set -e
cd "$(dirname "$0")/.."
rm -rf .dist
mkdir .dist
# Tracked files deleted but not yet committed are still listed; skip them
git ls-files -co --exclude-standard | while IFS= read -r file; do
  if [ -e "$file" ]; then rsync -R "$file" .dist/; fi
done
orca plugin install .dist "$@"
