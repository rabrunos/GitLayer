---
paths:
  - "integrations/**"
---

# Integrations

They show layers outside the terminal. They never repeat a rule of GitLayer: they ask it.

## Browser script

- **View only.** It never creates, changes, commits or deletes anything, and only makes `GET` requests to `github.com` with the browser's session.
- It must look like part of the site, in light and dark themes, and work on a phone.
- When a part of the page is not found, that feature disappears and the rest stays normal.
- Raise `@version` in every change: that is what updates installed copies. Never lower it.
- Before a change, read the `github-script` skill, which has the map of GitHub's page. Record there what you find out.
- Never press a button that deletes or changes something in a signed-in session.

## VS Code extension

- Three jobs only: mark the files of layers, turn layers on and off, and bring the updates of imported layers. Do not add more without being asked.
- It asks with `status --json --read-only`, `check --json` and `update --diff --json`, and runs `on`, `off` and `update --to`.
- Without the user, it uses the network at most once a day, only for `https` and `ssh`, and the setting `gitlayer.checkForUpdates` turns that off. It speaks once for each version.
- It never updates by itself: the user sees the diff and presses a button, and the commit in `--to` is the one of that diff.
- Plain JavaScript, installed from the folder, without a build.
