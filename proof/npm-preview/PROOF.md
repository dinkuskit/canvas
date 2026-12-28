# Canvas npm preview

Local package check on Node 24.22.1 and npm 11.19.1, based on `e70b39c6359d30b94e3e1096a2742aa20538fc55`.
The package version is `0.0.0` and the publish guard remains enabled.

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
npm install --ignore-scripts --omit=dev --no-audit --no-fund ./dinkuskit-canvas-0.0.0.tgz
npm ls --omit=dev --all
node consumer.mjs
```

## Evidence

The [consumer](consumer.mjs) passed and npm reported a complete runtime dependency tree.
The tarball contained 13 files including the README, license and package metadata.
The [package test](../../test/package.test.js) checks the npm file list.
The preview tarball's SHA-256 was `55d51d2d9ecb8855651b3c9b444178ee5c3dcedd8bf462c2c63d0b0cdbb1f396`.

The consumer imported the editor, board and trusted host modules by their package names. It resolved both CSS exports and verified that opening the editor without a user was denied. The install resolved EmDash 1.8.0. Neither Pi nor Workspace was installed for this check.

`npm test` passed 53 tests with zero skipped. TLC checked 100,064 distinct Canvas states, 436 project states and 7,952 placement states. No hosted board or Registry installation was tested. Workflow linting passed with actionlint 1.7.12 and the models used the CI checksum for TLC 1.7.4.

The clean install reported transitive deprecations including Oslo packages and Arctic. Review these with the host dependency versions before release.

This check covers the local tarball. It does not publish to npm or reserve a package name.
