# Canvas npm 0.1.0 installation check

Local package check on Node 24.22.1 and npm 11.19.1, based on `ccf14ac1a3ccaf808e4cd85916a658046d169b66`.
The package targets public npm distribution. The commands below only build and test a local archive.

## Replay

Use a fresh checkout with Node from `.nvmrc`. Run the following from the repository root.
The install uses a new consumer directory outside the checkout and no development dependencies.

```sh
set -eu
preview=$(mktemp -d)
npm pack --pack-destination "$preview"
cp proof/npm-preview/consumer.mjs "$preview/"
cd "$preview"
printf '%s\n' '{"name":"local-consumer","type":"module","private":true}' > package.json
npm install --ignore-scripts --omit=dev --no-audit --no-fund ./dinkuskit-canvas-0.1.0.tgz
npm ls --omit=dev --all
node consumer.mjs
```

## Evidence

The [consumer](consumer.mjs) passed and npm reported a complete runtime dependency tree.
The tarball contained 13 files including the README, license and package metadata.
The [package test](../../test/package.test.js) checks the npm file list.
The 0.1.0 tarball's SHA-256 was `4bafd7c385cb8965a0648cbe9291c4eb1b80911aa59c40a8722d407dc513dae4`.

The consumer imported the editor, board and trusted host modules by their package names. It resolved both CSS exports and verified that opening the editor without a user was denied. The install resolved EmDash 1.8.0. Neither Pi nor Workspace was installed for this check.

`npm test` passed 53 tests with zero skipped. TLC checked 100,064 distinct Canvas states, 436 project states and 7,952 placement states. No hosted board or Registry installation was tested. Workflow linting passed with actionlint 1.7.12 and the models used the CI checksum for TLC 1.7.4.

The clean install reported transitive deprecations including Oslo packages and Arctic. Review these with the host dependency versions before release.

The local `npm stage publish ./dinkuskit-canvas-0.1.0.tgz --access public --dry-run` check also passed. This verifies local package preparation only. It sends no archive to npm and gives no indication of account access or release status.
