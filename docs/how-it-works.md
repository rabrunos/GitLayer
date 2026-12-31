# How it works

GitLayer is a small program that calls the official Git. It does not implement objects, indexes, history, merges or commits: all of that is Git's. The code is in `src/core.ts` (what each operation does) and `src/cli.ts` (commands and messages), in TypeScript that Node.js runs directly, without a build or runtime dependencies.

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
| `layer-head`, `layer-busy`, `layer-commit` in the context | Last branch position seen, and marks of an operation in progress. |

`off` removes all of it.

## It never stops being a branch

Git does not let two worktrees select the same branch. That is why the layer's `HEAD` is detached: `git switch layer/<name>` works while the layer is on.

When a `git layer` command finds pending changes, the context starts pointing at the branch. Git itself then refuses that switch, which would overwrite them. After the commit, `HEAD` is detached again. If the layer is on in several worktrees, only one of them points at the branch, and a commit first detaches the others, so that it never undoes their pending work.

## Following regular Git

Git does not tell GitLayer what it did, except for branch switches, through the hook. So every `git layer` command first reads the real state and adjusts: it hides files whose path the branch now has, drops a layer whose branch was selected, and cleans up after a deleted worktree. `status --read-only` does the same calculation without writing, for editors that ask in the background.

The hook exists only while a layer is on. It uses the hooks that Git reads from its configuration, so your hook files are not touched, and it never makes your command fail.

## Operations

| Operation | Git commands behind it |
| --- | --- |
| `on` | `worktree add`, `read-tree` and `checkout-index`, never with `-f`: Git does not overwrite an existing file. |
| `off` | `sparse-checkout reapply` with a pattern that includes nothing: Git checks each file before removing it. |
| `add` | `diff-files` and `ls-files` choose the paths, and one `git add` receives them all. |
| `commit`, `diff`, `restore`, `log` | The same Git commands, with the terminal handed to them. |
| Update with pending edits | `stash push`, `checkout`, `stash apply` and `stash drop`. |

## Interruption

If the process dies halfway, a mark stays in the context and the layer refuses other commands. Running `on` or `off` again finishes the job. A partly written file is deleted only when its content is the exact beginning of the committed version; anything else is kept. During an update your edits are either on disk or in `git stash`, under a name of its own. If it died there, the next `on` gives them back, and `off` refuses until then. Edits that cannot come back, because something else is in their place, stay in the stash and the message says so.

## Speed

Measured on 29 December 2026 on Windows 11 with an Intel i7-9700KF, as the time of the whole command, including the start of Node.js. Median of 3. They are from before the branch switch hook existed.

| Files in the layer | `on` | `off` | `add` | `commit` |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 0.49 s | 0.47 s | 0.58 s | 0.56 s |
| 1,000 | 0.77 s | 0.80 s | 1.10 s | 1.05 s |
| 10,000 | 2.43 s | 2.91 s | 5.52 s | 2.13 s |

Regular `git status` with a layer of 10,000 files on took 0.08 s.
