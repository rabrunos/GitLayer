# GitLayer for VS Code

A small extension with two jobs. Everything else stays in the terminal, with `git layer`.

- **Shows the files of layers in the explorer.** A file of a layer has the `⧉` badge. If it was modified, `M⧉`; if it is new and staged, `A⧉`. Hover over it to see the name of the layer.
- **Turns layers on and off.** Click the layers icon in the status bar, next to the branch, or at the top of the Source Control panel. Check the ones that should be in the project and confirm.

## Install from the folder

There is nothing to package. `git layer` must work in your terminal.

1. In VS Code, open the command palette (`Ctrl+Shift+P`).
2. Run **Developer: Install Extension from Location...**
3. Choose the folder `integrations/vscode-extension` of this repository.

VS Code uses the folder where it is. Do not move it or separate it from the repository: when the repository has its own build in `target/release`, the extension uses that one. After updating the repository, run **Developer: Reload Window**.

## Limits

- VS Code only allows text in an explorer badge, up to two characters. That is why it uses `⧉` and not the layers icon of the status bar and the Source Control panel.
- VS Code's Source Control panel only shows the selected branch. Staging and committing files of a layer is done in the terminal.
- A layer with uncommitted changes is not turned off; VS Code shows the message.
- Tested on Windows only.
