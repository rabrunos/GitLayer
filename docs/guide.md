# Guide

The examples use a layer called `ai`.

## Main branch and layers are separate

Each one has its own staging area and its own commits:

```powershell
git add .                        # the project
git commit -m 'Fix login'        # only the main branch

git layer add ai .               # the layer
git layer commit ai -m 'Rules'   # only layer/ai
```

`git add .` does not take the files of a layer that is on, unless a `!` rule in a `.gitignore` shows them to Git; `git layer on`, `add` and `status` tell you when that happens. **A new file belongs to nobody until you add it**, and goes to whoever adds it first: with new files on both sides, name the paths, as in `git layer add ai .claude`. `git status` shows the project, and `git layer status` shows the layers.

## Move files from the main branch to a layer

```powershell
git rm -r --cached AGENTS.md .claude     # leaves the files on disk
git commit -m 'Move AI files to a layer'
git layer add ai AGENTS.md .claude
git layer commit ai -m 'AI files'
```

Older commits and branches still have those files. That is fine: see the next section.

## Two files with the same path

Only one fits in the folder. The order is:

1. the branch selected in Git;
2. the layer turned on first;
3. a file of yours that is in no branch.

A layer's file that loses is **hidden**: it stays safe in its branch and is not written to disk. A file of yours is never overwritten; it takes the place of the layer's until you move it. `git layer status` lists the hidden files and who has their place.

When you switch to a branch with the same path, Git tells you which files gave way. They come back when you leave that branch. In other cases, `git layer on ai` brings back what is free again.

> **Run `git layer add` before switching to such a branch.** Git replaces the file without asking. Staged and committed changes come back; other edits are lost.

## Share a layer

It is a branch, so use Git:

```powershell
git push origin layer/ai         # send it
```

The other person runs `git fetch` and `git layer on ai`. To receive new commits later:

```powershell
git fetch origin layer/ai:layer/ai
git layer on ai
```

## Conflicts

**You were editing when the update came.** `git layer on ai` joins both. If they changed the same place, the file gets Git's usual `<<<<<<<` marks and the command shows the steps to finish: edit the file, `git layer add`, `git layer commit`. A copy of your edits stays in Git, and the message says how to see it.

An image, or a text in UTF-16, gets no marks: the folder has the version of the update. To use yours, run `git layer restore ai --theirs <file>` before `git layer add`.

**Git refuses the fetch** with "refusing to fetch into branch". It knows you have pending changes in the layer. Commit them first.

**You and someone else have both committed.** It is an ordinary merge. Do it in another folder, without touching your project:

```powershell
git fetch origin
git worktree add ../merge layer/ai
git -C ../merge merge origin/layer/ai   # resolve and commit there if needed
git worktree remove ../merge
git layer on ai
```

Until that folder is removed, `git layer commit` refuses: the merge would undo a commit it does not know about.

## Use a layer as a normal branch

`git switch layer/ai` selects it like any other branch. It stops being a layer until you leave it and run `git layer on ai` again.

> **Run `git layer status` first.** If the layer has pending changes, Git then refuses to switch until you commit them. Without it, Git does not know about edits you have just made, and replaces them.

That branch does not have the project's `.gitignore`. What it kept out, such as `.env`, is not ignored there: name the files in `git add`.

## Several worktrees

The same layer can be on in more than one worktree. After a commit in one, `git layer status` in the others says that the branch moved, and `git layer on ai` updates them.

**Turn layers off before deleting a worktree.** Git deletes their edits with the folder, without a warning. What was staged with `git layer add` is kept in a commit, and the next `git layer` command says which one. In the middle of a conflict, it also says where the copy of your edits from before the update is.

## Bring files back

| What happened | What to do |
| --- | --- |
| Files of the layer disappeared (`git clean -x`, or deleted by hand) | `git layer restore ai <files>`. `git layer status` lists them. With `.` it also discards your edits in the other files |
| You want to discard an edit | `git layer restore ai <file>` |
| `git add -f`, or a `!` rule, put a layer's file in the main branch | If it was a `!` rule, change that rule first. Then `git rm --cached <file>`, commit that if the file was in a commit, and `git layer on ai` |
| An update could not replace a file | Close the program that has it open and run `git layer on ai` again |
| The layer's branch was deleted | The command that `git layer off ai` shows |
| The computer stopped in the middle of `on` or `off` | Run the same command again |
