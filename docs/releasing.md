# Releasing

A release is one pull request from `chore/release-vX.Y.Z` into `main`. Prepare only one release at a time, and put nothing in its pull request that these steps do not name.

## 1. Check that `main` is releasable

Start from an up-to-date `main`:

```bash
git switch main
git pull
npm ci
npm run compile
npm test
```

Then update Epic's Verse extension in VS Code to its newest version, and compile the extension's edits with its language server. This finds a changed compiler message before the users do. It runs only on your machine, because CI has no server:

```bash
npm run test:compile
```

If a command fails, stop and fix the cause in its own pull request first.

## 2. Collect the pending changes

Read both places. A release that reads only one of them silently drops notes.

- The fragments in `changelog.d/`, named `<key>.<category>.md`. The category is the second-to-last dot-separated part of the name. `changelog.d/README` is documentation, not a fragment. Stop on a `.md` file whose name does not parse, and correct the name.
- Entries that sit inline under `[Unreleased]` in `CHANGELOG.md`.

Then compare them with the commits since the last release:

```bash
git log "$(git describe --tags --abbrev=0 origin/main)..HEAD" --oneline
```

If a user-facing change has no entry, write one as the "File content" section of [changelog.d/README](../changelog.d/README) says.

If there are no entries at all, stop. Do not release only CI, test or refactor commits.

## 3. Choose the version

Read the current version from `package.json`, then take the first line that matches. This is a rule, not a judgement.

| Pending changes | Bump |
| --- | --- |
| Any in the `removed` category, or any entry marked breaking | minor while the major version is 0, otherwise major |
| Any in `added` or `deprecated` | minor |
| Only `changed`, `fixed` or `security` | patch |

SemVer treats 0.y.z as an unstable public API, so a breaking change is a minor bump there. It requires a minor bump for a deprecation.

## 4. Assemble the changelog

Create the branch `chore/release-vX.Y.Z` from `main`, then edit `CHANGELOG.md`:

1. Below `[Unreleased]`, add `## [X.Y.Z] - YYYY-MM-DD` with today's date in UTC.
2. Under it, add a `###` heading for each category that has entries, in this order: Added, Changed, Deprecated, Removed, Fixed, Security.
3. Write each fragment as one `- <prose>` bullet under its category. When the key is a number, end the bullet with ` ([#N])`. A slug key gets no tag.
4. Move the inline `[Unreleased]` entries into the same categories, word for word. They already have their tag and definition.
5. Leave only the line that points to `changelog.d/` under `[Unreleased]`.
6. In the issue references at the bottom, make sure that each `[#N]` has a definition. `release-draft.yml` takes the links of the release notes from there, and without one it fails and creates no draft. Keep the capitals of the owner name as they are in that block:

    ```markdown
    [#N]: https://github.com/VukeFN/verse-auto-imports/issues/N
    ```

7. In the version comparisons, point `[Unreleased]` at the new tag and add the new version below it. `A.B.C` is the previous version:

    ```markdown
    [Unreleased]: https://github.com/vukefn/verse-auto-imports/compare/vX.Y.Z...HEAD
    [X.Y.Z]: https://github.com/vukefn/verse-auto-imports/compare/vA.B.C...vX.Y.Z
    ```

8. Delete each fragment that you used with `git rm`. Keep `changelog.d/README`.

## 5. Bump the version

This command changes the version in `package.json` and `package-lock.json`, and creates no commit or tag:

```bash
npm version X.Y.Z --no-git-tag-version
```

## 6. Open the pull request

Commit everything as `chore: release vX.Y.Z`, push the branch, and open a pull request into `main` with the title `release: vX.Y.Z`. Its body has:

- The new changelog section.
- The previous version, the line of the version table that matched, and why.
- A reminder that the merge creates only a draft, and that a maintainer must publish it.

## 7. Merge and publish

1. Squash-merge the pull request. `release-draft.yml` then creates a draft GitHub Release `vX.Y.Z` on `main`, with the changelog section as its notes. Do not create the tag yourself.
2. Read the draft and publish it. GitHub creates the tag from the tip of `main` at that moment, so publish before you merge anything else.
3. `publish.yml` then builds the `.vsix`, attaches it to the release, publishes it to the VS Code Marketplace, and announces it on Discord. It signs in to the Marketplace with [trusted publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension), so it needs no stored token. The policy on the Marketplace publisher names this repository, the workflow file `publish.yml` and the environment `marketplace`, which only a run on a `v*` tag can use. If you rename one of them, change the policy too, or the sign-in fails. Check that the run passed. If it failed before the Marketplace accepted the version, run the failed jobs again: they use the same `.vsix`.
