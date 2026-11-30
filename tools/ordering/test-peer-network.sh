#!/bin/sh
set -eu
: "${P2PARTY_NATIVE_BIN:?Set P2PARTY_NATIVE_BIN to the directory of built libdemos ledger tools}"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
bun build tools/ordering/peer.mjs --target=node --format=esm --outfile="$dir/peer.mjs"
bun build tools/ordering/peer-network.test.mjs --target=node --format=esm --outfile="$dir/test.mjs"
bun build tools/ordering/transfer-pool.test.mjs --target=node --format=esm --outfile="$dir/pool.mjs"
bun build tools/ordering/transfer-rpc.test.mjs --target=node --format=esm --outfile="$dir/rpc.mjs"
bun build tools/ordering/payout.test.mjs --target=node --format=esm --outfile="$dir/payout.mjs"
bun build tools/ordering/receipt-tree.test.ts --target=node --format=esm --outfile="$dir/receipt-tree.mjs"
if [ -f "$P2PARTY_NATIVE_BIN/ordering-verify.node" ]; then
  node --test tools/ordering/native/verify.test.mjs
fi
P2PARTY_PEER_BUNDLE="$dir/peer.mjs" node --test "$dir/receipt-tree.mjs" "$dir/test.mjs" "$dir/pool.mjs" "$dir/rpc.mjs" "$dir/payout.mjs" tools/ordering/local-handoff.test.mjs
