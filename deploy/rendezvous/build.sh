#!/usr/bin/env bash
# Use the exact tested server binary produced by the ordinary server release.
set -euo pipefail
repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
engine=${1:?Usage: build.sh TESTED_LINUX_SERVER OUTPUT_DIRECTORY}
out=${2:?Supply an output directory}
[[ -f $engine && -x $engine ]]
[[ $(bun --version) == $(jq -r '.packageManager | sub("bun@"; "")' "$repo/package.json") ]]
mkdir -p -- "$out"
out=$(cd -- "$out" && pwd)
install -m 0755 "$engine" "$out/p2party-server"
(cd -- "$repo" && bun build src/index.ts --target=bun --format=esm --outfile="$out/p2party-server.mjs")
(cd -- "$repo" && bun build src/ledger/replicaServer.ts --target=bun --format=esm --outfile="$out/replica.mjs")
