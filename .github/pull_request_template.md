<!-- What changed and why, in a few lines -->

- [ ] `scripts/test.sh` passes locally (or at least the targets this touches)
- [ ] New tools are in README's tool table, new test files in its test table (test_contract checks both)
- [ ] A user-visible change has a line under "Unreleased" in CHANGELOG.md
- [ ] No version bump unless this is a release (only `extension/manifest.json` carries it)
- [ ] A `browser_action` change meant to keep its behaviour: `node scripts/compare-actions.mjs <last tag>` output and the commit it ran on (docs/releasing.md)
