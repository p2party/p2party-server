#!/usr/bin/env bash
# Reproduce the one-program store runtime from the operator's measured SDK pin.
set -euo pipefail
repo=$(cd -- "$(dirname -- "$0")/../../.." && pwd)
sdk=${1:?Supply the local p2party-js repository}
wasm=${2:?Supply the pinned libcrypto.wasm}
pin=$(jq -er .commit "$repo/deploy/rendezvous/sdk.json")
expected=$(jq -er .wasmSha512 "$repo/deploy/rendezvous/sdk.json")
[[ $(shasum -ba 512 "$wasm" | cut -d' ' -f1) == "$expected" ]]
[[ $(bun --version) == $(jq -r '.packageManager | sub("bun@"; "")' "$repo/package.json") ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
git -C "$sdk" archive "$pin" src package.json | tar -xf - -C "$scratch"
# These two existing private document codecs are also needed for SQLite import.
# Only this temporary build module gains exports. The adapter is tree-shaken.
printf '\nexport { fromDocument, toDocument };\n' >> "$scratch/src/blindRendezvous/prototype/store/storeSqlite.ts"
bun -e 'const bytes = Buffer.from(await Bun.file(process.argv[1]).arrayBuffer()); await Bun.write(process.argv[2], `export default Buffer.from("${bytes.toString("base64")}", "base64");\n`)' "$wasm" "$scratch/store-wasm.ts"
cp "$repo/tools/rendezvous/store/entry.ts.in" "$scratch/entry.ts"
(cd "$scratch" && bun build entry.ts --target=bun --format=esm --minify-whitespace --outfile="$repo/vendor/p2party-store/store.mjs")
