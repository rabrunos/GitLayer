# GitLayer on GitHub

A script for Violentmonkey, Tampermonkey and similar managers. It **only shows** layers: it never creates, changes, commits or deletes anything, and adds no button that does.

It asks for no login or token. It uses the session already open in your browser, so it also works in the private repositories you have access to. Its requests only read, and only go to `github.com`.

## Install

1. Install [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/). On a phone, use a browser that accepts extensions, such as Firefox for Android.
2. In Chrome and Edge, allow it to run scripts: right-click its icon, choose **Manage extension** and switch on **Allow User Scripts**. If that switch is not there, switch on **Developer mode** in the list of extensions.
3. **[Click here to install the script](https://raw.githubusercontent.com/rabrunos/GitLayer/main/integrations/browser-script/gitlayer.user.js)** and confirm in the window that opens.

To try it, open [this repository](https://github.com/rabrunos/GitLayer), which has layers of its own, and click **Layers**.

The manager updates the script by itself from the same address. To update right away, use **Check for updates** in the settings of the script.

## What changes on the page

- **Pull request notices:** "had recent pushes / Compare & pull request" goes away when the branch is a layer. It stays for the other branches.
- **Names:** `layer/ai` appears as the layers icon and `ai`, in the branch menu and in the lists.
- **Layers button:** between Branches and Tags. Check a layer in it and its files appear together with the branch's, marked with an icon, in the file list and in the tree at the side. Only what you see changes. Clicking a name opens the layer by itself.
- **Import:** the button next to each layer in that menu, and **Import all**, give the command that brings those files to a project of yours, ready to copy. You run it in the terminal, with [GitLayer](../../README.md#install) 0.2.0 or newer.
- **Icons:** two sheets mean one layer, in its color. Three gray sheets mean more than one. A `+` means that the branch has files of its own there too. Hold the mouse over the icon to see the names.
- **Colors:** each layer's color is generated from its name, whatever its capitals, and kept apart from the others of the repository, to be easy to tell from each other. The same names always give the same colors. There is nothing to configure.
- **Files of a layer:** open like any other file, with the branch and its layers still around them. The branch stays selected until you choose another one.
- **A layer's own page:** the "commits ahead/behind" comparison, "Contribute" and the "Add a README" invitation go away. The Layers button shows how to import that layer.
- **Branches:** layers have a section of their own, with the same columns and buttons as the others, and an entry in the side menu. They no longer count as branches.

Nothing changes in a repository without `layer/...` branches.

## Settings

Click **Layers** and then the gear. Each of these can be turned off: hiding notices, the icon instead of `layer/`, keeping layers apart from branches, and hiding the comparison on a layer's page.

The settings and the layers you checked are kept by the browser, in the site's own storage. Updating the script does not touch them; clearing GitHub's site data does.

## Limits

- When the branch already has a file with the same path, the branch's file is the one shown, as in `git layer on`. Between layers, the one checked first wins.
- "Go to file" still searches only the branch.
- GitHub changes its site without notice. If a part is not found, that part stops appearing and the rest of the page stays normal.
- GitHub only. There is no GitLab support yet.
