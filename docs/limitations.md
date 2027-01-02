# Known limitations

GitLayer is experimental. This page lists what is known, most important first.

## Publishing can include layer files

npm reads `.gitignore` and `.npmignore`, not `.git/info/exclude`, where GitLayer writes its rules. So in a package without a `files` list in `package.json`, `npm publish` and `npm pack` include the files of a layer that is on, although `git status` is clean. What is published cannot be taken back. Other tools that pack a folder, such as Docker, may do the same; they were not tested.

Before you publish, run `git layer off`, or use `files` in `package.json`, and check `npm pack --dry-run` first.

## Where an edit can be lost

To regular Git, the files of a layer are ignored files, and **Git overwrites or deletes ignored files without asking**. It has no way to mark one as "ask first". What is committed to the layer is safe. What is staged with `git layer add` is safe too, and when a command replaces it with something that Git wrote, the message says how to see it. What is only on disk can be lost when:

- **You switch to a branch that has the same path**, or that has a file where the layer has a folder. Run `git layer add` or commit first: what is staged comes back. A file in conflict does not come back by itself: `git layer status` gives the command, and what you had already solved is lost.
- **You run `git switch layer/<name>` right after an edit.** Run `git layer status` first, and Git refuses.
- **Another Git command brings the same path:** `merge` (also when you abort it), `pull`, `rebase`, `cherry-pick`, `revert`, `am`, `stash pop`, `reset --hard`, `checkout <commit> -- <file>` or `restore --source`. It is the same case as the branch switch, mostly without a message. What one of them leaves in the place of a layer file looks like an edit of the layer: see it with `git layer diff` before `git layer add`. After `git rm --cached` it is a file of yours in that place, and only `git layer status` names it.
- **You run `git clean -x` or `-X`, or `git stash -a`.** Commit first; `git layer restore <name> .` brings back what was committed. `git clean` without them does not touch layers, except files that a `!` rule in a `.gitignore` shows to Git: with `.claude/*` and `!.claude/settings.json`, that file is not protected.
- **You delete a worktree where a layer is on**, with `git worktree remove` or a program that does it. Run `git layer off` first. The same goes for `git submodule deinit` with a layer inside the submodule.
- **The folder of a layer file is out of the project's `git sparse-checkout`.** `set`, `add`, `reapply` and `clean` of that command delete the file.
- **An `on` or `off` was interrupted and you switch branches before finishing it.** `git layer status` shows it. Run the same command again first.
- **A filter of the project keeps part of a file out of Git**, as nbstripout does with the output of a notebook. That part is not an edit to Git, so `git layer off` and an update of that file take it away, as a branch switch does.

It can also happen to files that are not the layer's:

- **In another worktree of the same repository.** The ignore rules are shared by all of them. A file of yours with a path that a layer has here is ignored there too, and Git does not warn before replacing it or deleting that worktree, even with every layer off there. `git layer status`, `add` and `off` name these files.
- **What a `.gitignore` of the layer ignores.** While the layer is on, its rules count for the whole project: a new file of yours that matches one is not in `git status`, and Git replaces it without asking. When the layer is off, `git add .` takes what only those rules kept out. A `!` rule in it does the opposite: while the layer is on, `git add .` takes a file that the project ignores and that rule matches, such as `secrets.json`.
- **What a `.gitattributes` of the layer matches.** While the layer is on, it also counts for the files of the project: with `*.bin filter=lfs`, Git commits them to the main branch as Git LFS pointers, and with `*.txt text` it changes their line endings.
- **An ignored file inside a folder of the layer**, such as `conf/mine.local`, when you switch to a branch where `conf` is a file. Git does it with any folder where everything is ignored.

## Good to know

- **Search tools may skip layer files**, because they follow Git's ignore rules. This includes the search of VS Code and tools based on ripgrep, such as those of AI agents. A file called `.ignore` with lines such as `!/tests/**` makes ripgrep find them again; a folder that starts with a dot also needs `!/.name/`. This repository has [one](../.ignore).
- A new file is in no layer until you add it, even inside a folder that belongs to one. `git add .` puts it in the main branch.
- `git add -f`, and `!` rules in `.gitignore`, can put a layer's file in the main branch. Until you commit it there, `git layer status` shows how to undo it; after that, see the [guide](guide.md#bring-files-back).
- After regular Git commands other than a branch switch, the layers adjust on the next `git layer` command.
- `git mv` of a folder takes the layer's files that are inside. To the layer they were deleted: move them back, or add them in the new place with `git layer add`.
- `git layer add` and `commit` wait for a Git command that is writing in the project, and refuse after two seconds. An open `git commit -a` counts as one.
- With a layer on, each switch to another commit also runs GitLayer, which makes it slower.
- The hook needs Git 2.54, the first that reads hooks from its configuration. An older one, such as the one inside some programs, ignores it. Then hidden files only come back with `git layer on`, and after you visit `layer/<name>` the rules stay until the next `git layer` command: a new file of yours with one of those paths is not in `git status`, and Git replaces it without asking.
- `git worktree list` shows the layers that are on.
- `git layer restore` refuses to write where there is a file or folder that is not the layer's, and options of `git restore` that it does not know.
- An update stops when a hidden file has a staged change, or when something of yours is where one of the layer's files was. The message says how to continue.
- With more than 1,000 layer files, `core.untrackedCache=true` is written to the repository's configuration and stays there.
- The paths of `git layer add` are literal, without globs. Those of `git layer restore` and `commit` are Git's: `"[c].md"` also means `c.md`, and `":(literal)[c].md"` means only that file.
- A file in a submodule belongs to that repository: use `git layer` inside its folder. When a layer has a submodule, `off` leaves its folder on disk, as `git switch` does.
- **The project's hooks run only in `git layer commit`**, except `post-index-change`, also in `add`, and `reference-transaction`, whenever a branch is created or moved. An update, `restore` and `off` do not call them, so a `post-checkout` that installs packages does not run. Hooks written in Git's configuration (`hook.<name>.command`) still run.
- During `git layer commit`, the hooks see only the files of the layer, and the ones that a `!` rule in a `.gitignore` shows: a hook with `git add -A` puts those in the layer. `git clean` and `git stash -u` are refused there, because they would take the project off the disk; `--no-verify` commits without hooks. The second one leaves an entry in your stash each time. A hook that runs `git stash pop` without checking that it stashed something brings back an old entry of yours. Regular Git refuses when the same files have other edits; in a layer it writes over them, and the message says how to see what they had.
- On Windows, a folder with accents renamed only in capitals, such as `ação` to `AÇÃO`, stops being ignored. Rename it back, or turn the layer off and on.
- Windows refuses paths over 260 characters unless `core.longpaths` is `true`.
- A layer cannot have a file whose name is not in UTF-8, which Linux allows, nor one that is too long for your computer. `on` and `add` say which one and change nothing.
- When `.git/info/exclude` is a link to another file, GitLayer puts a copy in its place. Its rules are only for this project.
- Turn the layers off before you remove GitLayer. Without it, their files stay ignored, and your edits in them are not in `git status`.
- Do not edit the block between `# >>> gitlayer` and `# <<< gitlayer` in `.git/info/exclude`: rules of yours inside it are removed.
- `git layer check` only asks where a layer was imported from. It does not say that a remote has new commits for a layer that you share as a branch: fetch them as the [guide](guide.md#share-a-layer) shows.
- `git layer check` does not ask for a password. A private repository needs one that Git already keeps, or an SSH key that is ready; `git layer update` can ask.
- An update is joined with your commits only by Git 2.38 or newer. With an older one, GitLayer gives the commands to do it by hand.
- `.gitlayer`, at the root of a layer, is reserved for its version and never goes to the project.

## Not tested yet

- macOS.
- WSL itself. What it has of its own was checked on Linux, one thing at a time: an NTFS disk, a disk that does not tell `a` from `A`, and a project that Windows left with a layer on.
- Every version of Git. The tests run with 2.36 and the latest one, on Windows and Linux. On 1 January 2027 they also passed with 2.39 and 2.43, the ones of Debian 12 and Ubuntu 24.04, and on an ARM processor.
- Commit signing with GPG. Signing with SSH, Git LFS, filters, line endings and submodules were checked in small scenarios.
