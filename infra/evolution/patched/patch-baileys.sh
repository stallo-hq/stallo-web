#!/bin/sh
# Applies the Baileys @lid session fix (see Dockerfile). Fails the build if the code
# isn't exactly what it expects, so a changed base image can't be patched silently wrong.
set -eu
root="${1:-/evolution/node_modules}"
files=$(find "$root" -path '*/baileys/lib/Socket/messages-send.js')
[ -n "$files" ] || { echo "patch-baileys: messages-send.js not found under $root" >&2; exit 1; }
for f in $files; do
  version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$(dirname "$f")/../../package.json" | head -n 1)
  [ "$version" = "7.0.0-rc.9" ] || { echo "patch-baileys: expected Baileys 7.0.0-rc.9 in $f, found $version" >&2; exit 1; }
  count=$(grep -c 'await assertSessions(lids, true);' "$f" || true)
  [ "$count" = "1" ] || { echo "patch-baileys: expected the forced refresh once in $f, found $count" >&2; exit 1; }
  sed -i 's/await assertSessions(lids, true);/await assertSessions(lids, false);/' "$f"
  grep -q 'await assertSessions(lids, false);' "$f"
  echo "patch-baileys: patched $f"
done
