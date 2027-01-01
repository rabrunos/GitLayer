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

> **Experimental.** It works in daily use, but it is young and was only tested on Windows. Read the [known limitations](docs/limitations.md) before using it in an important project, and commit to your layers often.

## Install

You need [Git](https://git-scm.com) 2.36 or newer. With 2.54 or newer, the files of a layer also come back by themselves after a branch switch. GitLayer is one small program, with nothing else to install.

There is no release ready to download yet, and installing with `winget` is on the [roadmap](docs/roadmap.md). For now, build it with [Rust](https://rust-lang.org) 1.89 or newer:

```powershell
git clone https://github.com/rabrunos/GitLayer.git
cd GitLayer
cargo install --path . --locked
```

Open a new terminal and run `git layer help`. Git finds the program by its name and runs it only when you type the command: nothing stays open. To update, run `git pull` and the last command again. To remove it, first run `git layer off` for each layer that is on, and then `cargo uninstall gitlayer`.

## Commands

| Command | What it does |
| --- | --- |
| `git layer create <name>` | Creates the empty branch `layer/<name>`. |
| `git layer on <name>` | Puts the layer's files into the project. If it is already on, brings it up to date. |
| `git layer off <name>` | Takes the files out. Refuses if there is something you have not committed. |
| `git layer status` | Shows the layers, their pending changes, and what to do when something needs attention. |
| `git layer add <name> [paths]` | Stages changes and new files in the layer. |
| `git layer commit <name> -m "..."` | Commits to the layer. Without a name, goes through every layer with staged files. |
| `git layer diff`, `restore`, `log` `<name>` | Git's own commands, applied to the layer. |

The [guide](docs/guide.md) covers moving files out of the main branch, sharing layers with other people, conflicts and worktrees.

## See your layers outside the terminal

- **On GitHub**, on computers and phones: a [browser script](integrations/browser-script/README.md) shows the files of your layers together with the branch. It only shows, and never changes anything.
- **In VS Code**: an [extension](integrations/vscode-extension/README.md) marks the files of each layer and turns layers on and off with a click.

## This repository uses layers

The main branch has only the product. Tests are in `layer/tests`, benchmarks in `layer/benchmarks`, and the instructions for AI agents in `layer/ai`. [Contributing](CONTRIBUTING.md) shows how to turn them on.

## Learn more

[Guide](docs/guide.md) · [How it works](docs/how-it-works.md) · [Limitations](docs/limitations.md) · [Roadmap](docs/roadmap.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

[MIT license](LICENSE)
