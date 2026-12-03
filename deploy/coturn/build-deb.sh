#!/usr/bin/env bash
# Build the full upstream suite with Ubuntu's service account, unit, file
# ownership and package dependencies. Only mmdebstrap and the downloader run
# on the builder host. All compilers and database clients stay in the chroot.
set -euo pipefail
target_dir=${1:?usage: build-deb.sh OUTPUT_DIRECTORY [amd64|arm64]}
arch=${2:-$(dpkg --print-architecture)}
patch_dir=$(cd "$(dirname "$0")" && pwd)
case "$arch" in
  amd64) mirror=https://archive.ubuntu.com/ubuntu; security=https://security.ubuntu.com/ubuntu ;;
  arm64) mirror=https://ports.ubuntu.com/ubuntu-ports; security=$mirror ;;
  *) echo "Unsupported coturn build architecture" >&2; exit 1 ;;
esac
version=4.19.2
revision=1p2party4~noble1
commit=32d62f3be6180bd9e870e5d5bb4c047075b4627c
upstream_sha=c2994405a388debd14d32d9f2f395d06bb15cc096f479d7776c924effa05a02f8ae9fc4abae94a2e93e6e4c7333b16e561a6454f49b644899bf72179f6575cfe
packaging_sha=550de42448563f4eac12e11e759f82ccea1762a04b3e18fea2f6f447e0b1f1034545b232119003e6f4ce5f1f980ecaddd671b48c8aae3a46de1c73c24d189151
name="coturn_${version}-${revision}_${arch}.deb"
test "$(id -u)" = 0 || { echo 'Building the disposable chroot requires root' >&2; exit 1; }
install -d -m 0755 "$target_dir"
exec 9>"$target_dir/.build.lock"
flock 9
if (cd "$target_dir" && test -f "$name.sha512" && sha512sum --status --check "$name.sha512"); then exit 0; fi
work=$(mktemp -d /var/tmp/p2party-coturn.XXXXXXXX)
trap 'rm -rf --one-file-system -- "$work"' EXIT
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  "https://codeload.github.com/coturn/coturn/tar.gz/$commit" -o "$work/upstream.tgz"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  https://archive.ubuntu.com/ubuntu/pool/universe/c/coturn/coturn_4.6.1-1build4.debian.tar.xz -o "$work/packaging.txz"
(cd "$work" && printf '%s  %s\n' "$upstream_sha" upstream.tgz "$packaging_sha" packaging.txz | sha512sum --check --strict)
deps=build-essential,ca-certificates,debhelper,fakeroot,default-libmysqlclient-dev,default-mysql-client,libsystemd-dev,pkg-config,libevent-dev,libhiredis-dev,libpq-dev,libsqlite3-dev,libssl-dev,postgresql-client,sqlite3
mmdebstrap --keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg --mode=root --architectures="$arch" --variant=buildd --include="$deps" noble "$work/root" \
  "deb $mirror noble main universe" "deb $mirror noble-updates main universe" \
  "deb $security noble-security main universe"
src="$work/root/build/source"
mkdir -p "$src"
tar -xzf "$work/upstream.tgz" --no-same-owner --strip-components=1 -C "$src"
tar -xJf "$work/packaging.txz" --no-same-owner -C "$src"
# Noble's two patches for obsolete OpenSSL code apply only to 4.6.1.
# The newer upstream code handles OpenSSL 3; retain Noble's default logging
# patch. The service deploy supplies the project's managed configuration.
install -m 0644 "$patch_dir/rest-allocation-deadline.patch" "$src/debian/patches/"
install -m 0644 "$patch_dir/rest-grant-bandwidth.patch" "$src/debian/patches/"
install -m 0644 "$patch_dir/rest-grant-return.patch" "$src/debian/patches/"
printf '%s\n' Set-logging-to-syslog.patch rest-allocation-deadline.patch rest-grant-bandwidth.patch rest-grant-return.patch > "$src/debian/patches/series"
{
  printf 'coturn (%s-%s) noble; urgency=medium\n\n' "$version" "$revision"
  printf '  * Bound REST grants by expiry and shared bandwidth, and retire returned grants on upstream %s.\n\n' "$commit"
  printf ' -- p2party <security@p2party.com>  Thu, 03 Dec 2026 00:00:00 +0000\n\n'
  cat "$src/debian/changelog"
} > "$work/changelog"
cp "$work/changelog" "$src/debian/changelog"
# buildd includes base-passwd's nobody account. Drop privileges before executing
# upstream build code without depending on host account-management utilities.
chroot "$work/root" chown -R 65534:65534 /build
chroot --userspec=65534:65534 "$work/root" /usr/bin/env HOME=/build sh -ec 'cd /build/source && DEB_BUILD_OPTIONS="parallel=2" dpkg-buildpackage -b -us -uc'
file="$work/root/build/$name"
test "$(dpkg-deb -f "$file" Package)" = coturn
test "$(dpkg-deb -f "$file" Version)" = "$version-$revision"
test "$(dpkg-deb -f "$file" Architecture)" = "$arch"
# Rename only after the full native package and upstream protocol test pass.
install -m 0644 "$file" "$target_dir/.$name.new"
mv -- "$target_dir/.$name.new" "$target_dir/$name"
(cd "$target_dir" && sha512sum "$name" > "$name.sha512")
