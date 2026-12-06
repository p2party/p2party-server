# Releasing the ledger client

`@p2party/ledger-client` is released on its own from this repository. Its source stays in `clients/evm`, where the validators import it directly, and the server's releases do not carry it. Each version is published on npm and as a GitHub release, and both carry the identical tarball. GitHub Actions packs it once from the tag and hands the same bytes to both. Packages that use the client depend on its exact npm version.

## What a release is

| Part           | Form                                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Version        | `version` in `package.json`, for example `0.7.2-testnet.2`. The `-testnet.<n>` suffix counts builds of the same version.                                                                                 |
| Tag            | `ledger-client-v<version>`, annotated, on the commit that sets the version. Only the owner can push it.                                                                                                  |
| npm            | `@p2party/ledger-client@<version>`, public, under the dist-tag `latest`, with provenance from the release workflow.                                                                                      |
| GitHub release | `Ledger client <version>`, never marked latest. Exactly two assets: `p2party-ledger-client-<version>.tgz` and `p2party-ledger-client-<version>.tgz.sha512` (`sha512sum` format).                         |
| Install        | `npm install @p2party/ledger-client@<version> --save-exact`, or the asset URL `https://github.com/p2party/p2party-server/releases/download/ledger-client-v<version>/p2party-ledger-client-<version>.tgz` |

Raise the build number when the executable code is unchanged and only the packaging or documentation differ. Raise the patch, minor or major version for a code change, following the changelog's notes on breaking changes.

## The release workflow

Pushing a `ledger-client-v*` tag runs [`ledger-client-release.yml`](../../.github/workflows/ledger-client-release.yml). Its three jobs keep every token that can write or publish away from the client's code and its dependencies.

The `build` and `npm` jobs install npm 12.2.3 from the registry's tarball of it, which each checks against the SHA-512 the registry gives for it (`dist.integrity` of `npm@12.2.3`, pinned in the workflow as `NPM_INTEGRITY`) before any of it runs, and installs offline with `--ignore-scripts`. Moving npm to another version means pinning that version's `dist.integrity` with it.

| Job              | Permissions                                            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`          | `contents: read`, no secrets                           | Checks out the tag, with its history and without keeping the Git token, and refuses a tag whose commit is not on `master`. Sets up the official Node 26.14.0 build and npm 12.2.3, and checks that the tag names the version in `package.json`. Runs `npm run release:pack` and records the tarball's SHA-512 in the same step. Writes the release notes from the version's changelog section. Hands on the tarball, its `.sha512` and the notes. |
| `github-release` | `contents: write`                                      | Checks out and installs nothing. Checks the tarball against the recorded digest, its `.sha512` and the tag, then runs `gh release create --verify-tag --latest=false` with both files. The job token reaches only that step.                                                                                                                                                                                                                      |
| `npm`            | environment `npm`; `contents: read`, `id-token: write` | Checks out nothing and installs no package, only the pinned npm. Makes the same checks, then reads `dist.integrity` for this version from npm and runs `npm stage publish <tarball> --tag latest --provenance` when npm has none. npm's trusted publisher lets this workflow stage, never publish.                                                                                                                                                |

Every version of this package is a prerelease, a testnet build, and npm stages a prerelease only under an explicit dist-tag. The staged version is public only once the owner approves it on npm with two-factor authentication.

Re-running a failed job repeats nothing that has happened. `github-release` leaves a release that holds exactly these two files, byte for byte, and fails on a release that holds anything else. `npm` succeeds without staging when npm already has the version with this tarball's integrity, and fails when npm's integrity differs. Use "Re-run failed jobs", which keeps the build's tarball and digest for 7 days. A rebuilt tarball that differs from a published one fails both checks. npm view does not show a staged version, so re-running the npm job before the owner approves or rejects it fails at staging: the version is taken.

## Repository settings

These settings of `p2party-server` were applied on 6 December 2026.

- **Allowed actions.** Workflows may use only these five actions, each at the full commit SHA given. Any other action, or another SHA, is refused when the workflow runs, so a workflow change that needs one waits until the owner allows it.
  - `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1)
  - `actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1` (v7.1.0)
  - `oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6` (v2.2.0)
  - `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9` (v7.0.2)
  - `actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333` (v8.0.2)
- **The `npm` environment** exists and accepts only tags matching `ledger-client-v*`. npm's trusted publisher names this environment, so only those tags can stage the package.
- **Release tags.** A tag ruleset lets only the owner create, move or delete `v*` and `*-v*` tags. The workflow never creates a tag, and `gh release create --verify-tag` refuses one that is not already on GitHub.
- **Release immutability** is on. A published release cannot gain or swap files. A release with the wrong files needs a new version.
- **Default workflow permissions** are read-only. Each job asks for what it needs.

## First npm publish

npm can attach a trusted publisher only to a package that exists. The owner therefore publishes the first version, 0.7.2-testnet.2, by hand with two-factor authentication, once. It must be the tarball the workflow packed, because the immutable GitHub release carries those bytes. A local pack can differ after gzip: npm compresses with the zlib inside Node, Homebrew's Node 26.14.0 links the system zlib, and the official build the workflow uses bundles its own.

1. Once the commit that sets 0.7.2-testnet.2 is on `master`, tag it and push the tag.

   ```sh
   git fetch origin
   git tag -a ledger-client-v0.7.2-testnet.2 -m "Ledger client 0.7.2-testnet.2" <commit>
   git push origin ledger-client-v0.7.2-testnet.2
   ```

   `build` and `github-release` succeed. The `npm` job fails, as expected: npm has no `@p2party/ledger-client` and no trusted publisher for it yet.

2. Download the release into an empty directory and check it.

   ```sh
   gh release download ledger-client-v0.7.2-testnet.2 --repo p2party/p2party-server --dir ledger-client-0.7.2-testnet.2
   cd ledger-client-0.7.2-testnet.2
   sha512sum --check --strict p2party-ledger-client-0.7.2-testnet.2.tgz.sha512
   ```

3. Publish that file. npm asks for the second factor. npm publishes a tarball's bytes unchanged, so its `dist.integrity` is this file's SHA-512.

   ```sh
   npm publish ./p2party-ledger-client-0.7.2-testnet.2.tgz --access public --tag latest
   ```

4. Within 2 days, in the package's settings on npmjs.com:
   - add a trusted publisher: GitHub Actions, owner `p2party`, repository `p2party-server`, workflow `ledger-client-release.yml`, environment `npm`, allowed to stage only. From the command line: `npm trust github @p2party/ledger-client --repo p2party/p2party-server --file ledger-client-release.yml --env npm --allow-stage-publish`.
   - under publishing access, choose "Require two-factor authentication and disallow tokens".

5. Within 7 days of the tag, open the workflow run and choose "Re-run failed jobs". The `npm` job finds npm's integrity equal to the tarball's and succeeds without staging. That confirms that npm and GitHub carry the same bytes. Anyone can repeat the check with the README's comparison.

## Cut a release

Use Node 26 and npm 12.

1. Set the version from `clients/evm` with `npm version --no-git-tag-version <version>`, which updates `package.json` and `package-lock.json`. Add a `## [<version>] - <date>` section to `CHANGELOG.md`; it becomes the release notes. In `README.md`, change the npm install line and the GitHub release URLs to the new version. Commit these together and merge to `master`.
2. Check the release locally: run `git fetch --tags origin`, then `npm run release:pack -- <directory outside Git>` from `clients/evm`. The command copies `clients/evm` as committed at `HEAD` into a temporary directory, installs its locked development dependencies and runs `npm test`. It then packs the tarball, installs it as a consumer would and loads `.`, `./node`, `./receipt` and `./crypto`. The workflow runs the same command on the tag. It refuses:
   - uncommitted changes under `clients/evm`;
   - an existing tag of this version on another commit;
   - a changelog without a section for the version, or a README that does not install this version from npm or give its GitHub release URL;
   - a `package.json` marked private, which npm would refuse to publish;
   - a tarball with a file missing from `release-files.txt`, a file not on it, or an entry that is not a regular file;
   - compiled WebAssembly that differs from `native.sha512`;
   - an output directory inside a Git work tree, or one that already holds this version.

   npm writes fixed timestamps, so the same commit, Node build, npm and lockfile give the same SHA-512. Another Node build can compress the same contents differently, so compare a local pack with the release by `gzip -dc <tarball> | sha512sum`.

3. The owner tags the commit and pushes `master` and the tag.

   ```sh
   git tag -a ledger-client-v<version> -m "Ledger client <version>" <commit>
   git push origin master ledger-client-v<version>
   ```

4. The workflow packs the tag, creates the GitHub release and stages the tarball on npm. The `npm` job's log gives the stage ID.
5. The owner checks the staged tarball and approves it with two-factor authentication, here or on npmjs.com. `npm stage download` writes `p2party-ledger-client-<version>-<stage-id>.tgz`. Its SHA-512 must be the one in the GitHub release's `.sha512`. `npm stage reject <stage-id>` withdraws a staged version.

   ```sh
   npm stage list @p2party/ledger-client
   npm stage download <stage-id>
   sha512sum p2party-ledger-client-<version>-<stage-id>.tgz
   npm stage approve <stage-id>
   ```

6. Check both copies as a user would: compare npm's `dist.integrity` with the `.sha512` as the README shows, and run `sha512sum --check --strict` on the two files downloaded from the GitHub release.

## Order with the server and the wallet

1. **Server, when the validators must accept something new.** A change to the wire format, a signed statement or an RPC method lands here with the validator change. Release and deploy the server first. Then release the client that produces the new form. A change to the client alone needs no server release.
2. **Ledger client.** The steps above. The server never waits for it: the server builds from the client source in the same tree and never installs the tarball. Client changes go in this directory's `CHANGELOG.md`, not in the server's changelog or release notes.
3. **`@p2party/wallet` in `p2party-js`.** Set its dependency to the new exact npm version, such as `"@p2party/ledger-client": "0.7.2-testnet.2"`, with no range. npm records the tarball's SHA-512 integrity in the lockfile. Test and release the wallet.
4. **Website.** Move its dependency to the new exact version, directly or through the wallet. Update the developer guide's install line, rebuild and deploy.

## Rebuilt WebAssembly

`native.sha512` pins the two compiled files, `native/provider.mjs` and `native/receipt-bytes.mjs`. After `native/build-wallet.sh` or `native/build-receipt.sh` changes either one, update the pin from `clients/evm` with `sha512sum native/provider.mjs native/receipt-bytes.mjs > native.sha512`. Commit it with the rebuilt files, a new client version and a changelog section that names the source revision and toolchain.
