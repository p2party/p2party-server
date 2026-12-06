# Releasing the ledger client

`@p2party/ledger-client` is released on its own from this repository. Its source stays in `clients/evm`, where the validators import it directly, and the server's releases do not carry it. Consumers install the tarball from the client's GitHub release, at an exact version.

## What a release is

| Part        | Form                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| Version     | `version` in `package.json`, for example `0.7.2-testnet.1`. The `-testnet.<n>` suffix counts builds of the same version.   |
| Tag         | `ledger-client-v<version>`, annotated, on the commit that sets the version.                                                |
| Assets      | Exactly two: `p2party-ledger-client-<version>.tgz` and `p2party-ledger-client-<version>.tgz.sha512` (`sha512sum` format).  |
| Install URL | `https://github.com/p2party/p2party-server/releases/download/ledger-client-v<version>/p2party-ledger-client-<version>.tgz` |

Raise the build number when the executable code is unchanged and only the packaging or documentation differ. Raise the patch, minor or major version for a code change, following the changelog's notes on breaking changes.

## Cut a release

Use Node 26 and npm 12.

1. Set the version from `clients/evm` with `npm version --no-git-tag-version <version>`, which updates `package.json` and `package-lock.json`. Add a `## [<version>] - <date>` section to `CHANGELOG.md`. Change the install URL in `README.md` to the new version. Commit these together and merge to `master`.
2. Run `git fetch --tags origin`, then `npm run release:pack -- <directory outside Git>` from `clients/evm`. The command copies `clients/evm` as committed at `HEAD` into a temporary directory, installs its locked development dependencies and runs `npm test`. It then packs the tarball, installs it as a consumer would and loads `.`, `./node`, `./receipt` and `./crypto`. It refuses:
   - uncommitted changes under `clients/evm`;
   - an existing tag of this version on another commit;
   - a changelog without a section for the version, or a README that installs another version;
   - a tarball with a file missing from `release-files.txt`, a file not on it, or an entry that is not a regular file;
   - compiled WebAssembly that differs from `native.sha512`;
   - an output directory inside a Git work tree, or one that already holds this version.
3. Optionally pack again into a second directory. npm writes fixed timestamps, so the same commit, Node build, npm and lockfile give the same SHA-512. Another Node build can compress the same contents differently: Homebrew's Node uses the system zlib and the official builds bundle their own. Compare `gzip -dc <tarball> | sha512sum` across builds.
4. Tag the commit the pack names: `git tag -a ledger-client-v<version> -m "Ledger client <version>" <commit>`. Push `master` and the tag.
5. Create the release with both files and the changelog section as its notes. `--latest=false` keeps the server's newest release marked as the latest.

   ```sh
   gh release create ledger-client-v<version> --verify-tag --latest=false \
     --title "Ledger client <version>" --notes-file <notes> \
     <directory>/p2party-ledger-client-<version>.tgz \
     <directory>/p2party-ledger-client-<version>.tgz.sha512
   ```

6. Download both files from the install URL into an empty directory. Run `sha512sum --check --strict p2party-ledger-client-<version>.tgz.sha512` and compare the digest with the one the pack printed.

## Order with the server and the wallet

1. **Server, when the validators must accept something new.** A change to the wire format, a signed statement or an RPC method lands here with the validator change. Release and deploy the server first. Then release the client that produces the new form. A change to the client alone needs no server release.
2. **Ledger client.** The steps above. The server never waits for it: the server builds from the client source in the same tree and never installs the tarball. Client changes go in this directory's `CHANGELOG.md`, not in the server's changelog or release notes.
3. **`@p2party/wallet` in `p2party-js`.** Point its dependency at the new install URL, exact version. npm records the tarball's SHA-512 integrity in the lockfile. npm 12 fetches a URL dependency only under `allow-remote=root` or `all`, so the repository's `.npmrc` sets it. Test and release the wallet.
4. **Website.** Move its dependency to the new release, directly or through the wallet. A URL dependency inside another URL dependency needs `allow-remote=all`, unless the site's own `package.json` lists the same client URL. Update the developer guide's install line, rebuild and deploy.

## Rebuilt WebAssembly

`native.sha512` pins the two compiled files, `native/provider.mjs` and `native/receipt-bytes.mjs`. After `native/build-wallet.sh` or `native/build-receipt.sh` changes either one, update the pin from `clients/evm` with `sha512sum native/provider.mjs native/receipt-bytes.mjs > native.sha512`. Commit it with the rebuilt files, a new client version and a changelog section that names the source revision and toolchain.
