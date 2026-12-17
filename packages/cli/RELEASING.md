# Releasing the CLI

`.github/workflows/cli.yml` publishes this package. It runs on a `cli-v<version>` tag and when
started by hand. A tag push runs typecheck and tests, then publishes:

| Registry        | Package name             | When                                    | Auth                              |
| --------------- | ------------------------ | --------------------------------------- | --------------------------------- |
| GitHub Packages | `@cr0ssing/sharedoc-cli` | always                                  | `GITHUB_TOKEN`                    |
| npm             | `sharedoc`               | when repo variable `NPM_PUBLISH`=`true` | trusted publishing (OIDC), staged |

GitHub Packages only accepts names scoped to the repository owner, so the workflow renames the
package to `@cr0ssing/sharedoc-cli` there. The repository's `package.json` stays `sharedoc`, the name
it will have on npm. Either way the installed command is `sharedoc`. The published manifest has no
dependencies at all: `dist/cli.js` bundles everything, and the workflow strips `devDependencies`
before packing.

Versions with a pre-release suffix (`0.2.0-rc.1`) go to the `next` dist-tag; the rest go to
`latest`.

## Cutting a release

1. Bump `version` in `packages/cli/package.json`, commit, and push to `main`.
2. Optional: run the **CLI release** workflow by hand (Actions → CLI release → Run workflow) with
   "Dry run" ticked. It tests, packs and runs `npm publish --dry-run` against both registries.
3. Tag and push. The tag must match the version, or the workflow fails:

   ```sh
   git tag cli-v0.1.0 && git push origin cli-v0.1.0
   ```

4. **Approve the npm release.** The workflow only stages the version on npm (`npm stage publish`).
   It becomes public once you approve it with 2FA: npmjs.com → `sharedoc` → Staged Packages, or

   ```sh
   npm stage list sharedoc
   npm stage approve <stage-id>     # or: npm stage reject <stage-id>
   ```

A version can be published only once per registry. To fix a bad release, bump the version.

## Enabling npm (step 2)

The npm job is skipped until it is switched on. One-time setup:

1. **Do the first publish by hand.** npm trusted publishing can only be configured for a package
   that already exists. On a clean checkout of the release commit:

   ```sh
   pnpm install --frozen-lockfile
   cd packages/cli
   npm pkg delete devDependencies   # same as CI; do not commit this
   npm login
   npm publish --access public      # prepack builds dist/
   git checkout package.json
   ```

2. **Add a trusted publisher** on npmjs.com → `sharedoc` → Settings → Trusted publishing:
   GitHub Actions, owner `cr0ssing`, repository `sharedoc`, workflow `cli.yml`, environment `npm`,
   allowed action `npm stage publish` only (so a compromised workflow can stage a version but never
   make it public). Then, under "Publishing access", set "Require two-factor authentication and
   disallow tokens".
3. **Switch the job on**: Settings → Secrets and variables → Actions → Variables → add
   `NPM_PUBLISH` = `true`. The `npm` environment is created on the first run. You can add
   required reviewers to it there.

4. **Validate the trusted publisher**: npm shows it as "pending validation" until the workflow has
   used it once, within a deadline shown there (about 48 hours). Release the next version (the
   manual publish above does not count) and approve it.

From then on, each `cli-v*` tag publishes to GitHub Packages and stages on npm. npm adds
provenance attestations only for public repositories; once this repository is public, they are
generated with no change to the workflow.

## Once npm is live

- Update the README install section to `npx sharedoc` / `npm i -g sharedoc`.
- Optionally stop publishing to GitHub Packages: delete the `publish-github` job and drop it from
  `publish-npm`'s `needs`.
