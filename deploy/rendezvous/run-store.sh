#!/usr/bin/env bash
# Each published descriptor is tied to one origin, key and SQLite chain.
# Switch both files together on the 1st and 15th UTC, before the 30-day expiry.
set -euo pipefail
umask 077
now=$(date -u +%s)
month=$(date -u -d "@$now" +%Y-%m)
day=$(date -u -d "@$now" +%d)
if (( 10#$day < 15 )); then
  generation=$month-01
  next=$(date -u -d "$month-15" +%s)
else
  generation=$month-15
  next=$(date -u -d "$month-01 +1 month" +%s)
fi
directory="${STATE_DIRECTORY:?}/chain-$generation"
mkdir -p -m 0700 -- "$directory"
# Only protocol-owned files in this store's own retired generations are ephemeral.
for prior in "$STATE_DIRECTORY"/chain-????-??-??; do
  if [[ -d $prior && $prior != "$directory" ]]; then
    rm -f -- "$prior/store.key" "$prior/store.sqlite" "$prior/store.sqlite-wal" "$prior/store.sqlite-shm"
    rmdir -- "$prior"
  fi
done
export P2PARTY_STORE_DB="$directory/store.sqlite" P2PARTY_STORE_KEY_FILE="$directory/store.key"
exec timeout --signal=TERM --kill-after=5 "$((next-now))" "$@"
