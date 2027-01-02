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

```powershell
git layer push ai                # send it
git layer push                   # send what is new in every layer that is already there
```

It is a branch, so `git push origin layer/ai` does the same. Without a name, a layer that was never sent stays on your computer, and the command says so: it only leaves when you give its name.

The other person runs `git fetch` and `git layer on ai`. To receive new commits later:

```powershell
git fetch origin layer/ai:layer/ai
git layer on ai
```

## Import layers from another project

```powershell
git layer import https://github.com/owner/project             # lists its layers
git layer import https://github.com/owner/project ai tests    # brings these two
git layer import https://github.com/owner/project --all       # brings all of them
```

The address is any that `git fetch` accepts: a site, a folder or the name of a remote. **Only the files come, as they are now, without the history**: each layer starts with one commit of yours, which says where they came from. From there it is your layer: you can change it, and it only receives something new [when you ask](#update-an-imported-layer).

A layer that you already have is never changed. To bring one with the same name, give it another: `ai:their-ai`.

Nothing enters your folder until you run `git layer on ai`. **Look at what came first**, if you do not know who made it: a layer can have scripts, and instructions that your AI agent will follow. `git ls-tree -r --name-only layer/ai` lists the files, and `git show layer/ai:AGENTS.md` shows one.

To work on the same layer with other people, with its history, [share the branch](#share-a-layer) instead.

## Update an imported layer

```powershell
git layer check                  # asks every origin for something new
git layer update ai              # shows what changes, and asks before changing anything
```

```text
ai: 2 new commits, the last one on 2027-01-05
  imported on 2027-01-01 from https://github.com/owner/project (layer/ai)
  - Ask for a test with every correction
  - Add the rules for names
```

This is what the author wrote in each commit. When there are more than about 50, or the author wrote the history again, you see only the last ones, without a number.

`update` also lists the files that were added, changed and removed. Answer `d` to see the diff, and `y` to update. **Read the diff as you read the files when you imported them**: it comes from the same people.

What you did in the layer stays. Your commits are joined with the update by an ordinary merge, which needs Git 2.38 or newer, and edits that you did not commit are treated as in [Conflicts](#conflicts). When you and the author changed the same place, or your Git is older, nothing is changed and the message has the commands to join them in a folder apart.

Where there is nobody to answer, such as in a script, `update` only shows the changes, with the command that brings exactly those: `git layer update ai --to <commit>`. If the author published something else in the meantime, you still get what you saw.

`check --json` and `update ai --diff --json` give the same information to other programs.

| The layer | What to do |
| --- | --- |
| was imported with GitLayer 0.2.0, which did not write the origin | `git layer update ai --from <address>`, once. When the log of the branch is gone, as in another clone, GitLayer cannot tell your changes from the author's, and you join them by hand that time |
| was imported from a folder of this computer. Its path is not written, because other people can receive the layer | `git layer update ai --from <folder>`, each time |
| has another name there | `git layer update rules:ai --from <address>`, where `rules` is the name there |

## Publish layers for other people

Send them with `git layer push`. Who imported a layer sees the first line of each of your commits, so write there what changed for them. There is nothing else to fill in.

For something that is not ready, use another layer, such as `ai-beta`. Who wants to try it imports that one, and `ai` stays as it is for the others.

If you also want a number, give the layer a version:

```powershell
git layer version ai 1.2.0       # makes a commit in the layer
git layer push ai
```

It is in a small file, `.gitlayer`, at the root of the layer. It stays in the branch and never goes to the project, so each layer can have one, and a `.gitlayer` of yours in the folder is not touched. A version is only a label: `git layer check` compares commits.

## Conflicts

**You were editing when the update came.** `git layer on ai` joins both. If they changed the same place, the file gets Git's usual `<<<<<<<` marks and the command shows the steps to finish: edit the file, `git layer add`, `git layer commit`. A copy of your edits stays in Git, and the message says how to see it.

An image, or a text in UTF-16, gets no marks: the folder has only the version of the update. The message names these files and gives the command that brings yours.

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
