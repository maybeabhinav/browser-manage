# Contributing

- Setup and the test targets: README, "Development". `scripts/test.sh` runs every check CI runs (lint, js, chrome, smoke,
  py, py39); CI calls the same targets, so a new test file runs there by itself.
- How the code fits together and the steps for a new action or tool: CLAUDE.md, "Extension Development Guidelines".
- Tests wait on conditions, not time: the virtual clock (`extension/virtual-clock.mjs`) in browserless JS tests,
  `time.monotonic()` with generous upper bounds in Python.
- One logical change per commit, one-line commit messages. Note user-visible changes under "Unreleased" in CHANGELOG.md.
  A PR of several logical changes is rebase-merged, so each commit stays bisectable on main. What a PR shows beyond CI
  (the browser_action comparison, a live check, the review summary, each with the commit it ran on): docs/releasing.md.
- Releases (docs/releasing.md): bump `extension/manifest.json`, rename "Unreleased" in CHANGELOG.md to that version, merge,
  then push the tag `v<version>`. The release workflow checks the tag, runs every check, loads the unzipped extension zip
  with the real native host, drafts the release with the zip and publishes it only then. Never publish a release by hand.
