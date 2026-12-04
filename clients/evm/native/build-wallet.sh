#!/usr/bin/env bash
set -euo pipefail
# Use an unmodified libdemos checkout and a verified OpenSSL source archive.
# Example: bash native/build-wallet.sh ../libdemos openssl-3.5.9.tar.gz /tmp/wallet-build
here=$(cd "$(dirname "$0")" && pwd)
lib=$(cd "${1:?libdemos checkout}" && pwd)
archive=${2:?openssl-3.5.9.tar.gz}
build=${3:?private build directory}
test "$(git -C "$lib" rev-parse HEAD)" = 44a0687b7290b6d658888d6b5a771a11ffde67fe
git -C "$lib" diff --quiet HEAD -- ledger include src libsodium
python3 -c 'import hashlib,sys; assert hashlib.sha512(open(sys.argv[1],"rb").read()).hexdigest()=="c4c8136fd2c98d13bb85a57bfb0def25c906f47f1fe97675cd114594944eab957b5b81a3e0f48826e1a0f093afff5e83766b539d49768f6db68310fd678d7de6"' "$archive"
mkdir -p "$build"
build=$(cd "$build" && pwd)
openssl="$build/openssl-3.5.9"
if [ ! -f "$openssl/libcrypto.a" ]; then
    tar -xf "$archive" -C "$build"
    (cd "$openssl"
     CC=emcc AR=emar RANLIB=emranlib CFLAGS=-Oz ./Configure linux-generic32 no-shared no-asm no-tests no-threads no-dso no-module no-engine no-sock no-stdio no-ui-console no-secure-memory no-async no-ssl no-legacy --with-rand-seed=getrandom
     make -j8 build_generated
     make -j8 libcrypto.a)
fi
python3 -c 'import hashlib,sys; h=hashlib.sha512(open(sys.argv[1],"rb").read()).digest();open(sys.argv[2],"w").write("#define DEMOS_LEDGER_VECTORS_SHA512 "+",".join(hex(b) for b in h)+"\n")' "$lib/ledger/vectors/v2.json" "$build/ledger_vectors_sha512.h"
emcc -Oz -DNDEBUG -DSODIUM_STATIC -DCONFIGURED=1 -DNATIVE_LITTLE_ENDIAN=1 -DDEMOS_LEDGER_STATIC \
    -I"$lib/include" -I"$lib/ledger" -I"$build" -I"$openssl/include" \
    -I"$lib/libsodium/src/libsodium/include/sodium" -I"$lib/libsodium/src/libsodium/include/sodium/private" \
    "$here/wallet.c" "$lib/ledger/move.c" "$lib/ledger/kind_reclaim.c" "$lib/ledger/kind_validator.c" \
    "$lib/ledger/kind_evidence.c" "$lib/ledger/sha512_wipe.c" "$lib/ledger/key_ops.c" \
    "$lib/libsodium/src/libsodium/crypto_hash/sha512/cp/hash_sha512_cp.c" "$openssl/libcrypto.a" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker -sFILESYSTEM=0 -sDYNAMIC_EXECUTION=0 \
    -sSINGLE_FILE=1 -sSINGLE_FILE_BINARY_ENCODE=0 -sWASM_ASYNC_COMPILATION=0 -sSTACK_SIZE=1048576 -sALLOW_MEMORY_GROWTH=1 \
    -sEXPORTED_FUNCTIONS='["_malloc","_wallet_release","_wallet_lock","_wallet_key","_wallet_export","_wallet_sign","_wallet_verify","_wallet_hash","_wallet_keccak","_wallet_payment_body","_demos_ledger_owner_v2","_demos_ledger_statement"]' \
    -sEXPORTED_RUNTIME_METHODS='["HEAPU8"]' -o "$here/provider.mjs"
