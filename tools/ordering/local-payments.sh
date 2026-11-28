#!/bin/sh
set -eu
if [ "$#" -lt 2 ]; then
  echo "Usage: $0 init DIRECTORY [round-ms] | {start|prepare|handoff} DIRECTORY | {bond|endorse} DIRECTORY {0|1|2|3} | {sign|submit|receipt|verify} DIRECTORY {1|2}" >&2
  exit 2
fi
case "$1" in
  init|receipt|verify|prepare|bond|endorse|handoff) : "${P2PARTY_NATIVE_BIN:?Set P2PARTY_NATIVE_BIN to the built libdemos ledger tools}" ;;
  start|sign|submit) ;;
  *) echo "Unknown local payment command" >&2; exit 2 ;;
esac
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
bun build tools/ordering/local-payments.mjs --target=node --format=esm --outfile="$build/local-payments.mjs" >&2
if [ "$1" = start ]; then
  bun build tools/ordering/peer.mjs --target=node --format=esm --outfile="$build/peer.mjs" >&2
fi
node "$build/local-payments.mjs" "$@" &
coordinator=$!
trap 'kill -TERM "$coordinator" 2>/dev/null || true; wait "$coordinator"; exit' INT TERM
wait "$coordinator"
