#!/usr/bin/env bash
# Pack @p2party/ledger-client for npm and its GitHub release. The release
# workflow, .github/workflows/ledger-client-release.yml, runs it on the tag.
#
# Usage: npm run release:pack [-- OUTPUT_DIRECTORY]
#
# Builds and tests a fresh copy of the client as committed at HEAD, never the
# working tree. Checks the tarball against release-files.txt and the compiled
# WebAssembly against native.sha512, installs the tarball and imports every
# entry point. Writes p2party-ledger-client-<version>.tgz and its .sha512, in
# the sha512sum format, to OUTPUT_DIRECTORY, which must be outside any Git
# work tree. Without one it makes a new temporary directory.
set -euo pipefail

refuse() {
  printf 'release:pack: %s\n' "$*" >&2
  exit 1
}

client=$(cd -- "$(dirname -- "$0")/.." && pwd)
repo=$(git -C "$client" rev-parse --show-toplevel)
path=$(git -C "$client" rev-parse --show-prefix)
path=${path%/}
for tool in jq node npm sha512sum tar; do
  command -v "$tool" >/dev/null || refuse "$tool is required"
done

out=${1:-}
if [[ -n $out ]]; then
  probe=$out
  while [[ ! -d $probe ]]; do probe=$(dirname -- "$probe"); done
  if git -C "$probe" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    refuse "$out is inside a Git work tree; write the release elsewhere"
  fi
fi

commit=$(git -C "$repo" rev-parse --verify 'HEAD^{commit}')
if [[ -n $(git -C "$repo" status --porcelain --untracked-files=all -- "$path") ]]; then
  refuse "$path has uncommitted changes; the release is built from commit $commit"
fi

stage=$(mktemp -d "${TMPDIR:-/tmp}/p2party-ledger-client-pack.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git -C "$repo" archive --format=tar "$commit" -- "$path" | tar -xf - -C "$stage"
source=$stage/$path
cd -- "$source"

name=$(jq -er .name package.json)
version=$(jq -er .version package.json)
[[ $name == "@p2party/ledger-client" ]] || refuse "unexpected package name $name"
tag=ledger-client-v$version
file=p2party-ledger-client-$version.tgz
releases=$(jq -er '.repository.url | sub("^git\\+"; "") | sub("\\.git$"; "")' package.json)/releases/download
url=$releases/$tag/$file

if tagged=$(git -C "$repo" rev-parse -q --verify "refs/tags/$tag^{commit}"); then
  [[ $tagged == "$commit" ]] ||
    refuse "$tag already marks commit $tagged; give this build a new version"
fi
awk -v heading="## [$version]" 'index($0, heading) == 1 { found = 1 } END { exit !found }' CHANGELOG.md ||
  refuse "CHANGELOG.md has no section for $version"
grep -qF "npm install $name@$version" README.md || refuse "README.md does not install $name@$version from npm"
grep -qF "$url" README.md || refuse "README.md does not give $url"
[[ $(jq -r '.private // false' package.json) == false ]] || refuse "package.json is private; npm refuses to publish it"
if [[ -n $out && (-e $out/$file || -e $out/$file.sha512) ]]; then
  refuse "$out already holds $file"
fi

npm ci --ignore-scripts --no-audit --no-fund
npm test

npm pack --ignore-scripts --pack-destination "$stage" >/dev/null
tarball=$stage/$file
[[ -f $tarball ]] || refuse "npm pack did not write $file"

# Only regular files, each on the allowlist, and every allowlisted file.
if tar -tvzf "$tarball" | awk '$1 !~ /^-/ { bad = 1 } END { exit !bad }'; then
  refuse "$file holds an entry that is not a regular file"
fi
if ! diff -u \
  <(grep -v '^#' release-files.txt | LC_ALL=C sort) \
  <(tar -tzf "$tarball" | sed 's|^package/||' | LC_ALL=C sort); then
  refuse "the files in $file differ from release-files.txt (- missing, + not allowed)"
fi

mkdir "$stage/unpacked"
tar -xzf "$tarball" -C "$stage/unpacked"
(cd -- "$stage/unpacked/package" && sha512sum --check --strict "$source/native.sha512") ||
  refuse "the compiled WebAssembly in $file differs from native.sha512"
[[ $(jq -er .version "$stage/unpacked/package/package.json") == "$version" ]] ||
  refuse "the packed package.json has another version"

# Install the tarball as a consumer would and load every entry point.
mkdir "$stage/consumer"
cd -- "$stage/consumer"
printf '{ "private": true, "type": "module" }\n' >package.json
npm install --ignore-scripts --no-audit --no-fund --no-package-lock "$tarball" >/dev/null
for entry in "" /node /receipt /crypto; do
  node --input-type=module -e "await import('$name$entry')" ||
    refuse "$name$entry does not load from the tarball"
done

if [[ -z $out ]]; then
  out=$(mktemp -d "${TMPDIR:-/tmp}/p2party-ledger-client-release.XXXXXX")
fi
mkdir -p -- "$out"
out=$(cd -- "$out" && pwd)
cp -- "$tarball" "$out/$file"
(cd -- "$out" && sha512sum "$file" >"$file.sha512" && sha512sum --check --strict "$file.sha512")

cat <<EOF

Packed $name $version from commit $commit.
  $out/$file ($(wc -c <"$out/$file" | tr -d ' ') bytes, $(grep -vc '^#' "$source/release-files.txt") files)
  $out/$file.sha512
  SHA-512 $(cut -d' ' -f1 "$out/$file.sha512")

Release: tag $tag at $commit and push the tag. GitHub Actions packs it
again, creates the GitHub release and stages the same tarball on npm for
approval (RELEASING.md). Install:
  npm install $name@$version --save-exact
  $url
EOF
