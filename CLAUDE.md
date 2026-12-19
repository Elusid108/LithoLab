# LithoLab project rules

- **Every change needs a version bump.** Before committing a change to app behaviour, UI, or the launcher, bump `version` in `package.json` (and `package-lock.json`, e.g. `npm version <x.y.z> --no-git-tag-version`): patch for fixes, minor for features, major for breaking changes.
- **Add a changelog entry** in `README.md` as a new `## vX.Y.Z changes` section above the previous one, describing the change in user terms.
- Verify with `npm run build` and `npm run check:geom` before pushing.
