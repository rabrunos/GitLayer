---
paths:
  - "integrations/**"
---

# Integrations

They show layers outside the terminal. They never repeat a rule of GitLayer: they ask it.

The color of a layer is generated from its name, without its capitals, and compared with the other layers of the repository. There is no list of colors, and no name has a color reserved. It must be the same in every integration that shows it: `paint` has the calculation, with the same text in the browser script and in `colors.js` of the extension, and a test compares them. Changing it changes the colors people already know.

## Browser script

- **View only.** It never creates, changes, commits or deletes anything, and only makes `GET` requests to `github.com` with the browser's session.
- It must look like part of the site, in light and dark themes, and work on a phone. Use the site's theme variables, so that it changes together with the site.
- When a part of the page is not found, that feature disappears and the rest stays normal.
- Raise `@version` in every change: that is what updates installed copies. Never lower it.
- Before a change, read the `github-script` skill, which has the map of GitHub's page. Record there what you find out.
- Never press a button that deletes or changes something in a signed-in session.

## VS Code extension

- Three jobs only: mark the files of layers, turn layers on and off, and bring the updates of imported layers. Do not add more without being asked.
- Colors are off until the user turns on `gitlayer.colors`: VS Code colors the whole name, and the owner does not want the explorer full of color. Without them, the colors are the ones of Git.
- Published layers choose their colors before the ones that are only on this computer, because GitHub only shows the published ones.
- A mark is `❐` and one more character, before the letter. Where files of the branch changed, a folder has no mark of ours: Git's dot and color stay.
- After a change in the colors, `node colors.js` writes the list in `package.json`.
- It asks with `status --json --read-only`, `check --json` and `update --diff --json`, and runs `on`, `off` and `update --to`.
- Without the user, it uses the network at most once a day, only for `https` and `ssh`, and the setting `gitlayer.checkForUpdates` turns that off. It speaks once for each version or, when the version is the same, for each commit.
- It never updates by itself: the user sees the diff and presses a button, and the commit in `--to` is the one of that diff.
- Plain JavaScript, without a build. The release packages the folder with the program in `bin/`, as a `.vsix` for Windows and another for Linux.
- The program that the user installed comes before the one in the extension. That one never goes to the `PATH` of the system, only to the terminals of VS Code, and runs from the storage folder of the extension: Git's hook keeps its path, and the folder of an extension has another name in each version.
