#!/usr/bin/env bash
# Build the same operator service that was measured with the browser SDK.
set -euo pipefail
repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
sdk=${1:?Usage: build.sh SDK_CHECKOUT OUTPUT_DIRECTORY}
out=${2:?Supply an output directory}
mkdir -p -- "$out"
out=$(cd -- "$out" && pwd)
pin=$(jq -er .commit "$repo/deploy/rendezvous/sdk.json")
wasm=$(jq -er .wasmSha256 "$repo/deploy/rendezvous/sdk.json")
[[ $(git -C "$sdk" rev-parse HEAD) == "$pin" ]]
[[ -z $(git -C "$sdk" status --porcelain -- src) ]]
[[ $(bun --version) == $(jq -r '.packageManager | sub("bun@"; "")' "$repo/package.json") ]]
(cd -- "$sdk" && bun build src/blindRendezvous/prototype/store/storeServer.ts --target=bun --format=esm --outfile="$out/store.mjs")
cp "$repo/deploy/rendezvous/run-store.sh" "$out/run-store.sh"
cp "$sdk/src/cryptography/libcrypto.wasm" "$out/libcrypto.wasm"
(cd -- "$out" && printf '%s  %s\n' "$wasm" libcrypto.wasm | shasum -a 256 -c -)
(cd -- "$repo" && bun build src/rendezvous/gateway.ts --target=bun --format=esm --outfile="$out/gateway.mjs")
(cd -- "$repo" && bun build src/ledger/replicaServer.ts --target=bun --format=esm --outfile="$out/replica.mjs")
(cd -- "$repo" && bun build src/index.ts --target=bun --format=esm --outfile="$out/p2party-server.mjs")
