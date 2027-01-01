---
name: publish
description: Check and publish this repository, main and its layers, to GitHub.
disable-model-invocation: true
---

# Publish

The repository is public. What goes up stays up.

## Before

1. State of both sides: `git status` and `git layer status`. Nothing pending that was not mentioned.
2. Read what will be published, for `main` and for each layer: `git log origin/main..main` and `git diff origin/main main`; the same for `layer/<name>`.
3. No personal data: e-mail addresses, names of private projects, local paths with a user name, tokens. The author of the commits must be the `noreply` address: `git log --format='%ae' | sort -u`.
4. `cargo clippy --all-targets -- -D warnings`, `cargo test`, `npm run check` and `npm test`.
5. If the browser script changed, its `@version` went up, and the list at the end of the `github-script` skill's page map was followed.
6. If a behaviour changed, the documentation changed too.

## Publish

Tell the owner what will go up and to where. Then push each branch that changed, by name:

```powershell
git push origin main
git push origin layer/ai layer/tests layer/benchmarks
```

Never force. If GitHub refuses, somebody else pushed: fetch, look, and talk to the owner.

## A new version

Only when the owner asks. Change `version` in `Cargo.toml`, run `cargo build` so that `Cargo.lock` follows, commit, and push the tag `v<version>`. The **Release** workflow drafts a release with the program and the VS Code extension, which gets the version of the tag; the owner reads and publishes it.

## After

1. Compare `git ls-remote origin` with the local branches.
2. Clone into a new temporary folder, `npm ci`, turn on `tests` there and run them. A clone finds what was only on this machine.
3. Wait for the **Tests** run on GitHub: `gh run watch`. It uses the `layer/tests` that was published.
4. Report what went up, with the short SHAs, and what was not checked.
