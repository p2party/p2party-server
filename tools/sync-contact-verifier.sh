#!/bin/sh
# Extract only the standalone SDK ESM entry and its declarations from a verified SDK release.
set -eu
[ "$#" = 2 ] || { echo "Usage: $0 sdk.tgz expected-sha512" >&2; exit 2; }
actual=$(shasum -a 512 "$1" | cut -d ' ' -f 1)
[ "$actual" = "$2" ] || { echo "SDK archive SHA-512 mismatch" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
tar -xf "$1" -C "$tmp" package/lib/contact-verifier.mjs package/lib/contactVerifier.d.ts package/lib/contactIdentity.d.ts package/package.json
bun -e 'const p = await Bun.file(process.argv[1]).json(); if (p.name !== "p2party") throw Error("Unexpected SDK package"); console.log(JSON.stringify({package:p.name,version:p.version,sha512:process.argv[2]}, null, 2));' "$tmp/package/package.json" "$actual" > "$tmp/source.json"
dest="$(dirname "$0")/../vendor/p2party-contact-verifier"
cp "$tmp/package/lib/contact-verifier.mjs" "$dest/contact-verifier.mjs"
cp "$tmp/package/lib/contactVerifier.d.ts" "$dest/contact-verifier.d.mts"
cp "$tmp/package/lib/contactIdentity.d.ts" "$dest/contactIdentity.d.ts"
cp "$tmp/source.json" "$dest/source.json"
