<!-- What changed and why, in a few lines -->

- [ ] `scripts/test.sh` passes locally (or at least the targets this touches)
- [ ] README's tool and test tables regenerated (`scripts/gen/all`; `scripts/test.sh lint` fails while they are stale)
- [ ] A new invariant in docs/architecture.md has a test titled `[ID] ...` (scripts/lint/invariants.mjs)
- [ ] A user-visible change has a line under "Unreleased" in CHANGELOG.md
- [ ] No version bump unless this is a release (only `extension/manifest.json` carries it)
- [ ] A `browser_action` change meant to keep its behaviour: `node scripts/compare-actions.mjs <last tag>` output and the commit it ran on (docs/releasing.md)
