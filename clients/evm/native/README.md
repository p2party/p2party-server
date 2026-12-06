# Portable wallet crypto

The wallet ABI in `wallet.c` calls the same libdemos commitment and post-quantum signature routines as the native validator. Its JavaScript binding uses the runtime SHA-512 provider on Bun and Node, and selects native Keccak-256 when the runtime exposes it. ML-DSA and SLH-DSA key material is held by OpenSSL. Calling `lock()` releases the native key.

The browser package includes a single-file WebAssembly build for synchronous hashing, key import, signatures and complete native payment layout decoding. Its entropy comes from the operating system through Emscripten and Web Crypto. The hosted and portable wallets can verify signatures without downloading code at runtime.

## Rebuild

Use Emscripten 7.0.0, a clean checkout of libdemos commit `44a0687b7290b6d658888d6b5a771a11ffde67fe` with its libsodium submodule, and the official OpenSSL 3.5.9 source archive. The build script checks the revision and archive SHA-512. Pass a new private build directory. Use a writable Emscripten cache if the system toolchain is read-only.

```sh
EM_CACHE=/tmp/p2party-emcache bash native/build-wallet.sh /path/to/libdemos /path/to/openssl-3.5.9.tar.gz /tmp/p2party-wallet-build
```

In the source repository, `clients/evm/native.sha512` pins the SHA-512 of the two compiled files the package ships, `provider.mjs` and `receipt-bytes.mjs`, in the `sha512sum` format. The release pack refuses a package whose compiled files differ from it. A rebuild that changes either file updates the pin and the client version in the same commit.

The corresponding sources and licenses for the compiled provider are distributed with this release. The adapter source retains its existing Apache license. [libdemos source](https://github.com/p2party/libdemos/tree/44a0687b7290b6d658888d6b5a771a11ffde67fe) · [OpenSSL 3.5.9 source](https://github.com/openssl/openssl/releases/tag/openssl-3.5.9) · [libsodium source](https://github.com/jedisct1/libsodium/tree/77e1ce5d6dee871c49ef211222ba18ef0c486bda)

## Receipt inclusion

The `@p2party/ledger-client/receipt` entry point verifies SHA-512 log inclusion using the same C implementation as the validator CLI. Supply the authenticated log size, zero-based index, root, expected move ID and leaf-to-root sibling hashes to `verifyLogInclusion`. Your wallet must also authenticate the checkpoint and bind the wire to the intended payment. Rebuild with Emscripten 7.0.1 and `bash clients/evm/native/build-receipt.sh LIBDEMOS_CHECKOUT`. [Byte parity, timings and pinned source](../../../tools/ordering/payment-capacity.md)
