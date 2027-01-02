# How it works

GitLayer is a small program that calls the official Git. It does not implement objects, indexes, history, merges or commits: all of that is Git's. It is written in Rust, with only the standard library: a single file of less than 2 MB that Git finds by its name, `git-layer`, and runs when you type `git layer`. Nothing stays open.

| File | What |
| --- | --- |
| `src/engine.rs` | What each operation does |
| `src/main.rs` | Commands and messages |
| `src/import.rs` | Layers from another repository |
| `src/update.rs` | What is new in the repository where a layer came from |
| `src/git.rs` | Running Git |
| `src/files.rs` | Paths and disk access |
| `src/json.rs` | The answers in JSON |

## A layer that is off

Just the branch `layer/<name>`. Nothing else is stored.

## A layer that is on

The branch plus a **native Git worktree context**: its own `HEAD` and its own index. The trick is that this context points at your project folder instead of a folder of its own, so its files live next to yours while Git tracks them separately. Your regular `HEAD` and index are not touched.

There is no state file. What GitLayer needs to remember is in places Git already has:

| Where | What |
| --- | --- |
| `git worktree list` | Which layers are on. |
| `skip-worktree` bit in the layer's index | Which files are hidden. |
| A block in `.git/info/exclude` | Paths of the layers, so that `git add .` and `git status` ignore them. Your own rules there are kept. |
| `hook.gitlayer` in the repository's configuration | Calls GitLayer after a branch switch. |
| `layer-head`, `layer-busy`, `layer-writing`, `layer-rules`, `layer-index`, `layer-commit`, `layer-base`, `layer-ignore` in the context | Last branch position seen, and marks of an operation in progress. |
| `refs/gitlayer/<name>/edits` | Your edits from before the last update that ended in a conflict. `git log -g` on it shows the older ones. In a linked worktree, `worktrees/<id>` comes before `edits`. |
| `refs/gitlayer/<name>/staged` | What was staged in the layer when its context went away, because you selected its branch. In a linked worktree, also because the worktree was deleted, and `worktrees/<id>` comes before `staged`. |
| `.git/layers/.lock` | Empty. Held for an instant while `info/exclude` is written, so that two commands do not undo each other. |

`off` removes all of it, except the `refs/gitlayer` copies and the empty `.lock`. A normal `git push` does not send those copies, but `git push --mirror` does.

## It never stops being a branch

Git does not let two worktrees select the same branch. That is why the layer's `HEAD` is detached: `git switch layer/<name>` works while the layer is on.

When a `git layer` command finds pending changes, it marks the branch as being bisected in the context, with Git's own files (`BISECT_LOG` and `BISECT_START`). Git then refuses that switch, which would overwrite the changes. The mark goes away when nothing is pending. `HEAD` points at the branch only during `git layer commit`.

## Following regular Git

Git does not tell GitLayer what it did, except for branch switches, through the hook. So every `git layer` command first reads the real state and adjusts: it hides files whose path the branch now has, drops a layer whose branch was selected, and cleans up after a deleted worktree. `status --read-only` does the same calculation without writing, for editors that ask in the background.

The hook exists only while a layer is on. It uses the hooks that Git reads from its configuration, so your hook files are not touched, and it never makes your command fail.

## Operations

| Operation | Git commands behind it |
| --- | --- |
| `on` | `worktree add`, `read-tree` and `checkout-index`, never with `-f`: Git does not overwrite an existing file. |
| `off` | `sparse-checkout reapply` with a pattern that includes nothing: Git checks each file before removing it. |
| `add` | `diff-files` and `ls-files` choose the paths, and one `git add` receives them all. |
| `import` | `fetch --depth=1` into a temporary repository inside `.git`, `fast-export` and `fast-import` to bring the files, and `commit-tree`. This way it also works between repositories with different object formats (SHA-1 and SHA-256), where `git fetch` refuses. It is deleted at the end, and GitLayer first checks that every file arrived. |
| `check` | `ls-remote` for each address, all at the same time, without asking for a password and with a limit of 20 seconds. When a commit is new, a `fetch --depth=50` without the files, and a `log` of what came after the import. |
| `push` | `git push`, with the terminal handed to it. Without a name, first `ls-remote`, to know which layers are already there. When the remote has commits that are not here, `push --dry-run` tells for which layers. |
| `update` | The same as `import`, and the `log` of `check`, then `merge-tree --write-tree` and `commit-tree`. Only after you confirm, `update-ref` moves the branch, and the layer follows as in any `on`. |
| `version` | `git config --file` writes the version, and `mktree` and `commit-tree` make the commit. |
| `commit`, `diff`, `restore`, `log` | The same Git commands, with the terminal handed to them. |
| Update with pending edits | `stash push`, `checkout`, `stash apply` and `stash drop`. |
| Update that fails halfway | The index and `HEAD` from before go back, and `checkout-index -f` restores the files that Git had changed. |

## Where an imported layer came from

The commit that `import` and `update` make says it, in trailers:

```text
Import Layer ai

GitLayer-Source: https://github.com/owner/project
GitLayer-Branch: layer/ai
GitLayer-Commit: 4843a97f7bf2523ae232448c7ad1ce2dad84bd24
GitLayer-Tree: b40dae877b0ffaa51750cd330a833b2a01c75661
```

`Commit` is the one that was downloaded, there. `Tree` is the files as they came, here. The user, the password and what comes after a `?` are taken out of the address, and there is no `Source` when it is a folder. Nothing goes to the configuration of the repository.

An update is a child of the last of these commits, so to Git both sides have a common past, and an ordinary merge keeps what you did in the layer. If that commit no longer has the files that came, as after `git commit --amend`, what is different there is yours: GitLayer makes a commit with the original files, from `Tree`, and uses it as the common past.

`.gitlayer`, which has the version, is in the layer's index with the `skip-worktree` bit, and GitLayer puts each new one there before Git can write it to the folder.

## Interruption

If the process dies halfway, a mark stays in the context and the layer refuses other commands. Running `on` or `off` again finishes the job. A file is taken for partly written, and replaced, only when Git was writing files and the content is the exact beginning of the committed version; anything else is kept. You can have cut a file like that yourself, so what it had stays in Git, and the message says how to see it. `git layer update` prepares everything before it moves the branch, in one step: before that nothing changed, and after it `on` finishes the work. While the files change, your edits are either on disk or in `git stash`, under a name of its own. If it died there, the next `on` goes back to the commit from before, updates again and gives them back, and `off` refuses until then. Edits that cannot come back, because something else is in their place, stay in the stash and the message says so.

## Speed

Measured on 1 January 2027 on Windows 11 with an Intel i7-9700KF and Git 2.56, as the time of the whole command. Median of 9, 9 and 5 repetitions. Almost all of it is Git working.

| Files in the layer | `on` | `off` | `add` | `commit` | `status` |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 0.38 s | 0.39 s | 0.39 s | 0.50 s | 0.20 s |
| 1,000 | 0.62 s | 0.59 s | 0.73 s | 0.85 s | 0.25 s |
| 10,000 | 2.12 s | 2.06 s | 4.77 s | 0.99 s | 0.37 s |

Regular `git status` with a layer of 10,000 files on took 0.08 s, measured on 29 December 2026.
