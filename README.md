# GitLayer

**Use a Git branch as a layer on top of your project.** Turn it on, and its files appear in your folder. Turn it off, and they are gone. Your main branch never sees them.

It is made for everything that lives next to the product but is not part of it: AI instructions and skills, test scripts, notes, local tools.

```powershell
git layer create ai                  # a new branch, layer/ai
git layer on ai                      # turn it on
Set-Content AGENTS.md 'Be brief.'
git layer add ai AGENTS.md           # this file belongs to the layer
git layer commit ai -m 'First rule'

git status                           # clean: the main branch does not know about it
git layer off ai                     # AGENTS.md leaves the folder
git layer on ai                      # and comes back
```

- **Git does the work.** A layer is an ordinary branch whose name starts with `layer/`. Push it, fetch it, merge it, switch to it. `git` keeps behaving exactly the same.
- **Real files.** Editors, build tools and AI agents find them where they expect.
- **Several at once.** Each layer has its own history, and you choose which ones are on.
- **Your files come first.** GitLayer never overwrites a file of yours to put a layer in place.

> **Experimental.** It works in daily use, but it is young. It runs on Windows and Linux, and nobody has tested it on macOS yet. Read the [known limitations](docs/limitations.md) before using it in an important project, and commit to your layers often.

## See it on this page

This repository uses GitLayer on itself. The main branch has only the product: the tests, the benchmarks and the instructions for AI agents are in layers.

You can look at them right here, before installing GitLayer:

1. Install the [browser script](integrations/browser-script/README.md#install). It only changes what you see.
2. Reload this page and click **Layers**, above the list of files.
3. Check `ai` and `tests`. Their files appear in the list, marked with the layers icon. Uncheck them, and they are gone.

![The Layers menu on this page, with ai and tests checked, and their files in the list of the main branch](docs/images/layers-on-github.png)

With GitLayer installed, `git layer on tests` does the same in the folder of your clone. And without any of this, they are ordinary branches: [`layer/ai`](https://github.com/rabrunos/GitLayer/tree/layer/ai), [`layer/tests`](https://github.com/rabrunos/GitLayer/tree/layer/tests) and [`layer/benchmarks`](https://github.com/rabrunos/GitLayer/tree/layer/benchmarks).

## Install

You need [Git](https://git-scm.com) 2.36 or newer. With 2.54 or newer, the files of a layer also come back by themselves after a branch switch. GitLayer is one small program, with nothing else to install.

### Windows

1. Download `git-layer-windows-x64.zip` from the [latest release](https://github.com/rabrunos/GitLayer/releases/latest).
2. Extract `git-layer.exe` to a folder of its own, such as `%LOCALAPPDATA%\GitLayer`.
3. Add that folder to your `PATH`: open **Edit environment variables for your account** from the Start menu, choose **Path**, **Edit**, **New**, and paste its full path.

### Linux

In a terminal:

```sh
mkdir -p ~/.local/bin
curl -fsSL https://github.com/rabrunos/GitLayer/releases/latest/download/git-layer-linux-x64.tar.gz | tar -xz -C ~/.local/bin git-layer
```

It is the same program for every distribution with an x64 processor, also inside WSL and containers. Some distributions only look in `~/.local/bin` after you log in again. Ubuntu 22.04 and Debian 11 come with an older Git: see how to get a [newer one](https://git-scm.com/install/linux).

### After that

Open a new terminal and run `git layer help`. Git finds the program by its name and runs it only when you type the command: nothing stays open.

To update, replace the file. To remove GitLayer, first run `git layer off` for each layer that is on, and then delete the program.

With [Rust](https://rust-lang.org) 1.89 or newer, you can also build it yourself: `cargo install --path . --locked` in a clone of this repository.

## Commands

| Command | What it does |
| --- | --- |
| `git layer create <name>` | Creates the empty branch `layer/<name>`. |
| `git layer on <name>` | Puts the layer's files into the project. If it is already on, brings it up to date. |
| `git layer off <name>` | Takes the files out. Refuses if there is something you have not committed. |
| `git layer status` | Shows the layers, their pending changes, and what to do when something needs attention. |
| `git layer add <name> [paths]` | Stages changes and new files in the layer. |
| `git layer commit <name> -m "..."` | Commits to the layer. Without a name, goes through every layer with staged files. |
| `git layer push <name>...` | Sends the layer's commits, as `git push origin layer/<name>` does. Without a name, sends what is new in every layer that is already there. |
| `git layer import <address> <name>...` | Brings the files of layers from another repository. With `--all`, every layer it has. |
| `git layer check` | Says which imported layers have something new where they came from, and what the author wrote about it. |
| `git layer update <name>` | Shows what changes in an imported layer and, after you confirm, brings it. |
| `git layer version <name> [1.0.0]` | Shows the version of a layer, or gives it one. |
| `git layer diff`, `restore`, `log` `<name>` | Git's own commands, applied to the layer. |

The [guide](docs/guide.md) covers moving files out of the main branch, sharing layers with other people, importing them from other projects, updating them, conflicts and worktrees.

## See your layers outside the terminal

- **On GitHub**, on computers and phones: a [browser script](integrations/browser-script/README.md) shows the files of your layers together with the branch. It only shows, and never changes anything.
- **In VS Code**: an [extension](integrations/vscode-extension/README.md) marks the files and folders of layers, turns layers on and off with a click, and says when an imported layer has an update. It already comes with GitLayer.

## Learn more

[Guide](docs/guide.md) · [How it works](docs/how-it-works.md) · [Limitations](docs/limitations.md) · [Roadmap](docs/roadmap.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

[MIT license](LICENSE)
