# Publishing

Both packages are on npm: `@ageprotocol/receipts` and `@ageprotocol/cli`.
Releases are built and **staged** by `.github/workflows/publish.yml`, then
approved by a maintainer with 2FA. Nothing in CI can make a version live on
its own, and there is no npm token anywhere.

## Releasing

1. **Bump the version** of each package that changed. A version cannot be
   reused once it is taken, staged or published. A package whose version is
   already live is skipped, so a release that changes one package does not
   need the other bumped.
2. **Merge to `main`** with CI green.
3. **Create a GitHub release** tagged `vX.Y.Z`. That runs the publish
   workflow: the full suite, a receipt verified from the packed tarballs
   installed the way a user would, and then `npm stage publish` of those same
   tarballs.
4. **Approve on npmjs.com.** Open **Staged Packages**, check each staged
   version's name, version and SHASUM, and approve it; npm asks for 2FA.
   Reject discards a staged version and nothing is published. Approve
   `@ageprotocol/receipts` before `@ageprotocol/cli` when both are staged,
   since the CLI depends on it.
5. **Check it from nowhere** (below).

To rehearse without uploading anything, run the workflow manually with
`dry_run` left true.

## Why it works this way

**Trusted publishing, not a token.** The workflow authenticates with GitHub's
OIDC token, which proves which repository and workflow is asking. npm accepts
it because each package names a trusted publisher on npmjs.com (Settings →
Trusted Publisher): user `HS0055`, repository `AGEPROTOCOL`, workflow
`publish.yml`, with direct `npm publish` left off so CI can only stage. A token
can leak, expire, or be saved empty without anyone noticing until a release
fails at its last step; this has none of those failure modes.

**Staging is the test.** `npm publish --dry-run` never logs in, so it cannot
show that publishing would work. A staged upload is the real authenticated
upload of the real bytes, and it is not public until someone approves it.

**Provenance is automatic** for a trusted publish from a public repository,
so there is no `--provenance` flag to forget. It can only be produced inside a
supported CI run; a version published from a laptop can never gain one.

**npm, never pnpm, for anything that reaches the registry.** pnpm implements
neither provenance nor staging, and it ignored `--provenance` silently, which
is how 0.1.0 shipped without an attestation.

**Pack once, ship those bytes.** The workflow packs each package once with
pnpm, which rewrites `workspace:*` to a real version, refuses any tarball that
still declares `workspace:`, installs the tarballs with npm and verifies a
receipt through them, and then stages exactly those files. cli 0.1.1 was
published from a different artifact than the one tested, declared
`"@ageprotocol/receipts": "workspace:*"`, and could not be installed by anyone;
it is deprecated.

**`dist/` is built on `prepack`**, because it is gitignored. Without that hook
the tarball would contain a `bin` script importing a `dist/index.js` that was
never built, which a local `pnpm pack` after a build would never show.

**No dependency cache in the release job.** A release build must not restore
anything another workflow run could have written.

## After publishing

Confirm what the README promises, from a directory that has never seen this
repository:

```
cd $(mktemp -d)
curl -fsSO https://raw.githubusercontent.com/HS0055/AGEPROTOCOL/main/docs/protocol/receipt.json
curl -fsSO https://raw.githubusercontent.com/HS0055/AGEPROTOCOL/main/docs/protocol/age-jwks.json
npx @ageprotocol/cli@X.Y.Z verify receipt.json --jwks age-jwks.json
```

The registry view can lag a publish by about a minute, so a 404 straight after
approving is propagation, not failure.

## Not yet true

The flagless `verify`, where the verifier follows the `jwks` hint inside a
registered receipt, needs a deployed registry serving
`/.well-known/age-jwks.json`. Until then the hint in the example receipt names
a host that does not resolve, and `--jwks` is required for a registered
receipt.
