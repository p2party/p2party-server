#!/usr/bin/env bash
# Rebuild the historical SQLite program as a disposable import source.
set -euo pipefail
repo=$(cd -- "$(dirname -- "$0")/../../.." && pwd)
sdk=${1:?Supply the local p2party-js repository}
wasm=${2:?Supply libcrypto.wasm from the pinned SDK}
: "${P2PARTY_TEST_POSTGRES_URL:?Supply a disposable loopback PostgreSQL URL}"
pin=f223e3efc299e2cadede06286a7c9c853198024a # last signed SQLite prototype
expected=$(jq -er .wasmSha512 "$repo/deploy/rendezvous/sdk.json")
[[ $(shasum -ba 512 "$wasm" | cut -d' ' -f1) == "$expected" ]]
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
git -C "$sdk" archive "$pin" src | tar -xf - -C "$scratch"
(cd "$scratch" && bun build src/blindRendezvous/prototype/store/storeServer.ts --target=bun --format=esm --outfile=store.mjs)
cp "$wasm" "$scratch/libcrypto.wasm"
(cd "$repo" && P2PARTY_TEST_PROTOTYPE_ENTRY="$scratch/store.mjs" bun --no-env-file test tests/hostedStore.throwaway.test.ts)
