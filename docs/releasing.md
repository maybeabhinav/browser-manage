# Releasing, and how a release is verified

## Steps

1. On a branch: bump `extension/manifest.json` (the only place the version lives) and rename "Unreleased" in
   CHANGELOG.md to `## <version> (<date>)`. Open the PR; merge it once every CI job is green.
2. Optional: write the release notes by hand as a draft first. A draft starts nothing, and the workflow keeps its notes:
   `gh release create v<version> --draft --title v<version> --notes-file notes.md`. Without one, the workflow drafts
   the release with that version's CHANGELOG.md section as its notes.
3. Tag the merge commit on main and push the tag: `git tag v<version> <sha> && git push origin v<version>`. With a
   rebase-merge, tag main's head: CI ran on that commit, not on the ones inside the merge.
4. The Release workflow (`.github/workflows/release.yml`) runs on the tag push and stops at the first failure. Two jobs
   run beside the checks, and publishing waits for both:
   - `provenance` (`scripts/check_release.py`, read-only token with `actions: read`): the tagged commit is on main,
     and a CI run of exactly that commit's tree succeeded (every CI job, Linux and macOS): a push, weekly or
     dispatched run, never a pull_request run (it tests the PR merged into its base, with the PR's ci.yml); a run
     still going is waited for, up to an hour, and one GitHub hasn't listed yet (the tag pushed with main), up to 10
     minutes. The report-only `page-coverage` job is `continue-on-error`, so its flake doesn't fail the run. A failed CI job can be re-run (`gh run rerun --failed`), then the release job;
   - `capture-macos`: `capture.test.mjs` (the hidden-tab crops) in the macOS runner's headless Chrome.

   The `checks` job has a read-only token and runs every check and third-party tool, in this order:
   - the tag is `v` + the manifest's version, and CHANGELOG.md has that version's section;
   - every row of `mcp-server/tests/golden/CHANGES.md` says approved: every golden change the release ships has the
     owner's sign-off (tick the rows before tagging). The owner may hand the call to the maintainer for a release: the
     cell then says so (`approved <date> (the owner delegated the call to <who>)`) and the release PR quotes the
     owner's words;
   - `scripts/test.sh all` on the tagged commit (lint, browserless JS, headless Chrome, the smoke test, Python, the host
     under Python 3.9), skipping `capture.test.mjs` (`SKIP_TESTS`: headless Chrome on Linux never paints a hidden
     tab; `capture-macos` runs it);
   - the mutation gate (D10): `python3 scripts/mutate.py` applies every curated mutant of `scripts/mutants.json` in a
     throwaway copy and fails the release if one survives (CI's `mutants` job runs the ones a PR touches, and all of
     them weekly, on Linux and macOS);
   - the extension zip is built, unzipped, and loaded into Chrome for Testing with the real native host
     (`EXT_DIR=<unzipped>/extension scripts/test.sh smoke`): the files a user installs, not the source tree;
   - the tested zip and the release notes (that version's CHANGELOG.md section) go to the run as an artifact.

   Then the `publish` job (after all three), the only one whose token may write (`contents: write`), runs nothing but `gh`: no checkout,
   no npm, no third-party action holds that token:
   - it downloads the artifact (`gh run download`);
   - the draft release gets the zip; the zip GitHub then serves is downloaded and compared byte for byte with the tested
     one;
   - only then is the draft published.

A failed run leaves at most a draft, never a public release. Fix the cause on main, then move the tag
(`git push --delete origin v<version>`, tag the fixed commit, push again) or re-run the failed job if the failure was not in
the code. Never publish a release by hand: one published before its checks still gets the zip, with a warning in the
run, but it was public before anything was checked.

## Evidence a release PR carries

The release workflow proves the tagged commit passes every check. What a reviewer needs on top of that goes in the PR
(the body, or a comment before merging), each naming the commit it ran on:

- The CI run of the PR's head commit, every job green (the required checks are a subset).
- A live check in the owner's browser, when the change needs one: what was run (background tabs of the personal
  profile only) and what came back. A release runs the live e2e once: serve `scripts/e2e/site` on 127.0.0.1
  (`python3 -m http.server 8765 --bind 127.0.0.1 --directory scripts/e2e/site`), then `scripts/e2e/e2e.sh 8765`, and
  again with `WITH_BACK=1`; its last line (`== N passed, 0 failed`) goes in the PR.
- The cross-review's summary, as a PR comment, when an agent or person reviewed it.
- A PR of several workstreams is rebase-merged so each commit stays on main (bisectable); one squash commit only for a
  single logical change.
