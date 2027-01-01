# Known limitations

GitLayer is experimental. This page lists what is known, most important first.

## Publishing can include layer files

npm reads `.gitignore` and `.npmignore`, not `.git/info/exclude`, where GitLayer writes its rules. So in a package without a `files` list in `package.json`, `npm publish` and `npm pack` include the files of a layer that is on, although `git status` is clean. What is published cannot be taken back. Other tools that pack a folder, such as Docker, may do the same; they were not tested.

Before you publish, run `git layer off`, or use `files` in `package.json`, and check `npm pack --dry-run` first.

## Where an edit can be lost

To regular Git, the files of a layer are ignored files, and **Git overwrites or deletes ignored files without asking**. What is committed to the layer is always safe. What is only on disk can be lost when:

- **You switch to a branch that has the same path.** Git replaces the file. Run `git layer add` or commit first: what is staged comes back.
- **You run `git clean -x` or `-X`.** Commit first; `git layer restore <name> .` brings back what was committed. `git clean` without them does not touch layers.
- **You delete a worktree where a layer is on**, with `git worktree remove` or a program that does it. Run `git layer off` first.
- **`git merge`, `git pull`, `git cherry-pick` or `git reset --hard` brings a file with the same path.** It is the same case as the branch switch, but without a message.

## Good to know

- **Search tools may skip layer files**, because they follow Git's ignore rules. This includes the search of VS Code and tools based on ripgrep, such as those of AI agents. A file called `.ignore` with lines such as `!/tests/**` makes ripgrep find them again; a folder that starts with a dot also needs `!/.name/`. This repository has [one](../.ignore).
- A new file is in no layer until you add it, even inside a folder that belongs to one. `git add .` puts it in the main branch.
- `git add -f`, and `!` rules in `.gitignore`, can put a layer's file in the main branch. `git layer status` says so and shows how to undo it.
- After regular Git commands other than a branch switch, the layers adjust on the next `git layer` command.
- With a layer on, each switch to another commit also runs GitLayer, which makes it slower.
- The hook needs a Git that reads hooks from its configuration. It was checked with 2.56. An older Git ignores it, and hidden files come back with `git layer on`.
- `git worktree list` shows the layers that are on.
- All the worktrees of a repository share the ignore rules. A path of a layer that is on in one of them is ignored in all.
- With more than 1,000 layer files, `core.untrackedCache=true` is written to the repository's configuration and stays there.
- The paths of `git layer add` are literal, without globs.

## Not tested yet

- Linux and macOS.
- Git older than 2.56. The minimum of 2.36 comes from the documentation of the options used.
- Submodules, Git LFS, filters, commit signing and your own `sparse-checkout`.
