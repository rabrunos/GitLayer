//! What each operation does.
//!
//! A layer is always an ordinary branch, `layer/<name>`. While active it has a native worktree context (its own
//! HEAD and index) whose files live in the project folder. While inactive it leaves no state behind: `git switch`,
//! `git fetch` and `git push` treat it like any other branch.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Duration;

use crate::files::{self, PathSet, Stamp, absolute, exists, fold, join, look, place, stamp};
use crate::git::{Output, Repo, both, each, joined, myself, running};
use crate::{Error, Result, fail, warn};

const BEGIN: &[u8] = b"# >>> gitlayer";
const END: &[u8] = b"# <<< gitlayer";
const HOOK: &str = "hook.gitlayer";
/// What the author of a layer says about it, such as its version. It is only read from the branch: in the project there is one
/// place with this name, and every layer can have its own.
pub const ABOUT: &str = ".gitlayer";
/// The same, left out of a command that takes the paths of the user.
const NOT_ABOUT: &str = ":(top,exclude,literal).gitlayer";
/// What the log of a context says when `git layer commit` starts.
const ATTACHED: &str = "git layer commit";
/// What the log of the project says when `git switch` or `git checkout` goes to another branch: `<from> to <to>` comes next.
const SWITCHED: &str = "checkout: moving from ";

/// The context of this worktree inside the shared folder of the repository. Empty in the main one.
static WORKTREE: OnceLock<String> = OnceLock::new();

/// Where the edits from before the last update that ended in a conflict stay. In the stash, the next `git stash pop` of the
/// user would write them over newer work: to the project, the files of a layer are ignored ones. And not in `refs/worktree`:
/// `git gc` in another worktree deletes what is only there.
pub fn edits_of(name: &str) -> String {
    copy_in(WORKTREE.get().map_or("", String::as_str), name, "edits")
}

/// Where a copy of `what` stays, for a worktree by its context inside the shared folder of the repository.
fn copy_in(worktree: &str, name: &str, what: &str) -> String {
    if worktree.is_empty() { format!("refs/gitlayer/{name}/{what}") } else { format!("refs/gitlayer/{name}/{worktree}/{what}") }
}

/// What `on` did.
pub struct OnResult {
    pub name: String,
    pub hidden: usize,
    pub conflicts: Vec<Conflict>,
    /// A copy of the edits from before the update, in `edits_of`; the files have them too.
    pub saved: bool,
    /// The entry of `git stash` with edits that could not be put back; another `on` tries again.
    pub waiting: Option<String>,
    /// Why Git could not write the hook that follows branch switches.
    pub unwatched: String,
}

#[derive(Default)]
pub struct AddResult {
    pub updated: usize,
    pub added: Vec<String>,
    /// Files of the user that were in the place of hidden ones of the layer, and are now the layer's.
    pub replaced: Vec<String>,
    /// Files that the layer does not have any more, because they are not on disk.
    pub deleted: Vec<String>,
    /// Some of them were in conflict, and only the copy of the edits has the version of the user.
    pub solved: bool,
    /// Files of the layer that are not on disk and were not named: Git may have taken them away, and not the user.
    pub absent: Vec<String>,
    /// The same, in conflict.
    pub unfinished: Vec<String>,
    /// New files where the layer has a hidden folder, or the opposite: it cannot have both.
    pub in_the_way: Vec<String>,
    /// What Git complained about while it looked for new files.
    pub skipped: String,
    /// Requested folders where the layer has nothing and there was nothing to add.
    pub empty: Vec<String>,
    /// New files that Git still shows to the project, because of a `!` rule.
    pub overruled: Vec<String>,
}

#[derive(Clone)]
pub struct FileChange {
    pub status: char,
    pub path: String,
}

#[derive(Clone)]
pub struct Conflict {
    pub path: String,
    /// The update deleted the file, which stays on disk only because of the user's edits.
    pub deleted: bool,
    /// The selected branch has the path now: the file on disk is the branch's, without the marks of the conflict.
    pub taken: bool,
    /// Not on disk: a branch had the path and Git took the file away when leaving it, or the user deleted it.
    pub missing: bool,
    /// The content that the update has, when the user has one too.
    update: Option<String>,
}

pub struct HiddenFile {
    pub path: String,
    /// Who has the path; nobody means it is free and another `on` brings the file back.
    pub by: Option<String>,
    /// The branch does not have it in a commit yet: it was only staged there, with `git add`.
    pub only_staged: bool,
    /// What the user has there is a folder, or is in the place of its folder.
    pub other_kind: bool,
}

/// What a branch switch did to an active layer.
pub struct SwitchReport {
    pub name: String,
    pub branch: String,
    pub selected: bool,
    pub hidden: Vec<String>,
    /// In conflict when the branch took their place.
    pub unfinished: Vec<String>,
    pub back: Vec<String>,
}

#[derive(Default)]
pub struct LayerStatus {
    pub name: String,
    pub active: bool,
    /// The layer's branch is the one selected in regular Git.
    pub selected: bool,
    /// Exists only on the listed remotes; `on` creates the local branch.
    pub remotes: Vec<String>,
    /// The branch moved after the layer was activated (fetch, another folder).
    pub outdated: bool,
    /// An on/off was interrupted; running on or off again finishes it.
    pub interrupted: bool,
    /// Edits of the user are only in the stash, from an update that did not finish; `on` gives them back.
    pub in_stash: bool,
    /// Files the layer has in the project.
    pub files: Vec<String>,
    pub staged: Vec<FileChange>,
    /// Includes the files in conflict, with status U.
    pub modified: Vec<FileChange>,
    /// An update and the user's edits changed the same place; the file holds both versions.
    pub conflicts: Vec<Conflict>,
    pub hidden: Vec<HiddenFile>,
}

pub struct ActiveLayer {
    name: String,
    stub: String,
    pub admin: String,
    head: String,
    /// HEAD points at the branch: `git layer commit` is working, or died.
    attached: bool,
    /// Belongs to the current folder, not to another worktree of the user.
    here: bool,
    files: Files,
    /// The copy of the index that Git uses instead of the real one, while there is one.
    pub index: Option<String>,
}

#[derive(Default)]
struct Files {
    visible: Vec<String>,
    hidden: Vec<String>,
    /// Staged deletions: the path still belongs to the layer until the commit.
    removed: Vec<String>,
    /// Visible files that Git left unmerged.
    conflicts: Vec<Conflict>,
    /// `ABOUT` is in the index as a file of the project, in conflict, or staged as deleted. An older GitLayer did that.
    about_in_project: bool,
    /// The index that this came from.
    index: Option<Stamp>,
}

impl Files {
    /// Paths that belong to the layer in the project.
    fn owned(&self) -> impl Iterator<Item = &String> {
        self.visible.iter().chain(&self.removed)
    }
}

impl ActiveLayer {
    /// The index that Git uses for this layer.
    fn index_file(&self) -> String {
        self.index.clone().unwrap_or_else(|| join(&self.admin, "index"))
    }
}

struct Changes {
    staged: Vec<FileChange>,
    modified: Vec<FileChange>,
}

impl Changes {
    /// The changed files, once each.
    fn paths(self) -> Vec<String> {
        let mut once = HashSet::new();
        self.staged.into_iter().chain(self.modified).map(|item| item.path).filter(|path| once.insert(path.clone())).collect()
    }
}

struct Worktree {
    path: String,
    head: String,
    branch: String,
}

/// The context of a layer in a worktree that is not there any more.
struct Orphan {
    path: String,
    /// The worktree, as Git calls it.
    owner: String,
    name: String,
}

struct HeadEvent {
    commit: String,
    id: String,
    subject: String,
}

struct StashEntry {
    commit: String,
    subject: String,
}

/// How far Git took the files of a layer to another commit.
enum Step {
    Done,
    /// Nothing was touched.
    Refused,
    /// The layer is at the commit where it was.
    Failed(String),
}

/// Folder of a layer's context, and the layer it belongs to.
struct Stub {
    base: String,
    path: String,
    name: String,
}

pub struct GitLayer {
    pub repo: Repo,
    /// Branch selected in regular Git, without refs/heads/; empty when HEAD is detached.
    branch: String,
    tips: BTreeMap<String, String>,
    remotes: BTreeMap<String, Vec<String>>,
    layers: Vec<ActiveLayer>,
    main: PathSet,
    events: Vec<HeadEvent>,
    /// The stash has something, so it may have edits that an update put aside.
    stashed: bool,
    /// This command tried to put edits back.
    putting: bool,
    /// Layers whose branch is selected in an ordinary folder of `git worktree`, and that folder.
    elsewhere: HashMap<String, String>,
    /// The project's HEAD and index when this command started.
    project: [Option<Stamp>; 2],
    /// What reconciling did, for the report after a switch.
    reports: Vec<SwitchReport>,
    /// Contexts whose worktree folder the user deleted.
    orphans: Vec<Orphan>,
    /// Markers of operations this command started.
    started: Vec<String>,
    /// `info/exclude` as this command last read or wrote it.
    exclude: Vec<u8>,
    /// Why Git could not write the hook.
    unwatched: String,
}

/// The first files, for a message.
pub fn preview(files: &[String]) -> String {
    let shown = files[..files.len().min(5)].join(", ");
    if files.len() > 5 { format!("{shown} and {} more", files.len() - 5) } else { shown }
}

/// Folder of the terminal inside the project. Git reads the paths of a command from there.
static FOLDER: OnceLock<String> = OnceLock::new();

/// Paths ready to paste in a command. No way of quoting works for every name in every terminal: for the others, the user
/// types them.
pub fn list<'a>(files: impl IntoIterator<Item = &'a String>) -> String {
    typed(FOLDER.get().map_or("", String::as_str), "", files)
}

/// Like `list`, for the commands of Git in which `[c].md` also means `c.md`.
pub fn literal_list<'a>(files: impl IntoIterator<Item = &'a String>) -> String {
    typed(FOLDER.get().map_or("", String::as_str), ":(literal)", files)
}

fn typed<'a>(folder: &str, literal: &str, files: impl IntoIterator<Item = &'a String>) -> String {
    let mut shown = Vec::new();
    for file in files {
        let file = files::relative(folder, file);
        // In double quotes, some terminal gives these another meaning.
        if shown.len() == 5 || file.contains(['$', '`', '"', '“', '”', '„', '%', '!', '\\']) || file.contains(char::is_control) {
            return "<files>".to_owned();
        }
        let file = match file.as_str() {
            "" => ".".to_owned(),
            _ if !literal.is_empty() && (file.starts_with(':') || file.contains(['*', '?', '['])) => format!("{literal}{file}"),
            _ if file.starts_with('-') => format!("./{file}"),
            _ => file,
        };
        let plain = file.chars().all(|letter| letter.is_ascii_alphanumeric() || matches!(letter, '_' | '.' | '/' | '-'));
        shown.push(if plain { file } else { format!("\"{file}\"") });
    }
    shown.join(" ")
}

/// A clone of a single branch, or a remote with a slash in its name, has layers that GitLayer does not see.
fn unknown(name: &str) -> String {
    format!("Layer {name} does not exist. If it is on a remote: git fetch origin layer/{name}:layer/{name}")
}

/// What Git said, and the way out for the most common reason on Windows.
fn explained(error: &str) -> String {
    let hint = "\nTo let Git use long paths in this project: git config core.longpaths true";
    if cfg!(windows) && error.contains("Filename too long") { format!("{error}{hint}") } else { error.to_owned() }
}

fn unresolved(layer: &ActiveLayer) -> String {
    let paths: Vec<String> = layer.files.conflicts.iter().map(|item| item.path.clone()).collect();
    format!("Layer {} has files in conflict: {}. Run git layer status to see how to finish.", layer.name, preview(&paths))
}

fn exclude_file(repo: &Repo) -> String {
    join(&repo.common_dir, "info/exclude")
}

/// Splits `info/exclude` into what belongs to the user, byte by byte, and the rules of the layers.
fn split_exclude(text: &[u8]) -> Result<(Vec<u8>, BTreeSet<String>)> {
    let Some(start) = find(text, BEGIN) else { return Ok((text.to_vec(), BTreeSet::new())) };
    let Some(length) = find(&text[start..], END) else {
        return fail(
            "The block of GitLayer in .git/info/exclude lost its last line. Delete the line \"# >>> gitlayer\" and the paths of layers below it, and run this again.",
        );
    };
    let (block, rest) = (&text[start + BEGIN.len()..start + length], &text[start + length + END.len()..]);
    let rest = rest.strip_prefix(b"\r\n").or_else(|| rest.strip_prefix(b"\n")).unwrap_or(rest);
    let rules = String::from_utf8_lossy(block).lines().filter(|line| !line.is_empty()).map(str::to_owned).collect();
    Ok(([&text[..start], rest].concat(), rules))
}

fn join_exclude(mut text: Vec<u8>, rules: &BTreeSet<String>) -> Vec<u8> {
    if rules.is_empty() {
        return text;
    }
    if !text.is_empty() && !text.ends_with(b"\n") {
        text.push(b'\n');
    }
    // For Git, the last rule that matches decides.
    let (back, ignored): (Vec<&String>, Vec<&String>) = rules.iter().partition(|rule| rule.starts_with('!'));
    for line in std::iter::once(BEGIN).chain(ignored.into_iter().chain(back).map(String::as_bytes)).chain([END]) {
        text.extend_from_slice(line);
        text.push(b'\n');
    }
    text
}

/// The context that a worktree folder points at.
fn context_of(stub: &str) -> Result<Option<String>> {
    let text = files::read_text(&join(stub, ".git"))?.unwrap_or_default();
    Ok(text.lines().find_map(|line| line.strip_prefix("gitdir: ")).map(|admin| absolute(stub, admin)))
}

/// What matters in the options of `git restore`.
#[derive(Debug, Default, PartialEq)]
struct RestoreArgs {
    staged: bool,
    worktree: bool,
    source: Option<String>,
    /// Writes hidden files too.
    ignore_hidden: bool,
    /// None means all: the paths are in a file, or they were not given.
    paths: Vec<String>,
}

impl RestoreArgs {
    /// An option that is not known is refused: it might write over a file of the user.
    fn read(args: &[String]) -> Result<Self> {
        let mut found = Self::default();
        let mut args = args.iter();
        let mut from_file = false;
        while let Some(arg) = args.next() {
            let (name, value) = arg.split_once('=').map_or((arg.as_str(), None), |(name, value)| (name, Some(value.to_owned())));
            match name {
                "--" => found.paths.extend(args.by_ref().cloned()),
                "--staged" => found.staged = true,
                "--worktree" => found.worktree = true,
                "--source" => found.source = value.or_else(|| args.next().cloned()),
                "--ignore-skip-worktree-bits" => found.ignore_hidden = true,
                "--pathspec-from-file" => {
                    from_file = true;
                    if value.is_none() {
                        args.next();
                    }
                }
                "--unified" | "--inter-hunk-context" | "--conflict" => {
                    if value.is_none() {
                        args.next();
                    }
                }
                "--quiet"
                | "--progress"
                | "--no-progress"
                | "--patch"
                | "--ours"
                | "--theirs"
                | "--merge"
                | "--ignore-unmerged"
                | "--overlay"
                | "--no-overlay"
                | "--recurse-submodules"
                | "--no-recurse-submodules"
                | "--pathspec-file-nul" => {}
                _ if name.starts_with("--") => {
                    return fail(format!(
                        "git layer restore does not know the option {name}. Nothing was restored. Write the full name of an option of git restore."
                    ));
                }
                _ if name.starts_with('-') && name.len() > 1 => {
                    // Short options can come together, and the last one may have its value right after it.
                    let mut letters = arg[1..].chars();
                    while let Some(letter) = letters.next() {
                        match letter {
                            'S' => found.staged = true,
                            'W' => found.worktree = true,
                            'q' | 'p' | 'm' => {}
                            's' | 'U' => {
                                let value = Some(letters.by_ref().collect::<String>()).filter(|value| !value.is_empty()).or_else(|| args.next().cloned());
                                if letter == 's' {
                                    found.source = value;
                                }
                            }
                            _ => return fail(format!("git layer restore does not know the option -{letter}. Nothing was restored.")),
                        }
                    }
                }
                _ => found.paths.push(arg.clone()),
            }
        }
        if from_file {
            found.paths.clear();
        }
        Ok(found)
    }
}

/// The paths among the arguments of `git commit`, and the option that takes them from a file.
fn commit_paths(args: &[String]) -> Vec<&String> {
    let with_value =
        ["--message", "--file", "--author", "--date", "--reuse-message", "--reedit-message", "--template", "--trailer", "--cleanup", "--fixup", "--squash"];
    let mut paths = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == "--" {
            paths.extend(rest.by_ref());
        } else if arg.starts_with("--pathspec-f") && !arg.starts_with("--pathspec-file-n") {
            paths.push(arg);
        } else if with_value.contains(&arg.as_str()) {
            rest.next();
        } else if let Some(letters) = arg.strip_prefix('-').filter(|letters| !letters.starts_with('-')) {
            // In `-am message`, the last letter is the one that takes the next argument.
            if letters.find(['m', 'F', 'C', 'c', 't']).is_some_and(|at| at + 1 == letters.len()) {
                rest.next();
            }
        } else if !arg.starts_with('-') {
            paths.push(arg);
        }
    }
    paths
}

/// Whether a path of Git leaves files out instead of choosing them: `:!name`, `:^name` or `:(exclude)name`.
fn excludes(path: &str) -> bool {
    let Some(magic) = path.strip_prefix(':') else { return false };
    match magic.strip_prefix('(') {
        Some(long) => long.split(')').next().unwrap_or_default().split(',').any(|word| word == "exclude"),
        None => magic.chars().take_while(char::is_ascii_punctuation).any(|letter| matches!(letter, '!' | '^')),
    }
}

/// Whether `git commit` takes files from disk with these arguments: with `-a`, or with paths.
fn commits_from_disk(args: &[String]) -> bool {
    // The letters that come after one of the others are its value.
    let all = |letters: &str| letters.find(['a', 'm', 'F', 'C', 'c', 't', 'u', 'S']).is_some_and(|at| letters[at..].starts_with('a'));
    !commit_paths(args).is_empty() || args.iter().any(|arg| arg == "--all" || (arg.starts_with('-') && !arg.starts_with("--") && all(&arg[1..])))
}

/// The content that `git diff-index --cached --raw` says that the index has: `:<old mode> <new mode> <old> <new> <status>`.
fn staged_content(change: &str) -> String {
    change.split(' ').nth(3).unwrap_or_default().to_owned()
}

/// Whether a path is this folder, or something inside it. The empty one is the whole project.
fn is_inside(folder: &str, file: &str) -> bool {
    folder.is_empty() || file.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

pub fn layer_name(given: Option<&str>) -> Result<String> {
    match given.map(|name| name.strip_prefix("layer/").unwrap_or(name)) {
        None | Some("") => fail("Which layer? Give its name."),
        Some(name) => Ok(name.to_owned()),
    }
}

/// A version is shown in the terminal and to other programs, and can come from another person.
fn is_version(text: &str) -> bool {
    text.len() <= 64
        && text.starts_with(|letter: char| letter.is_ascii_alphanumeric())
        && text.chars().all(|letter| letter.is_ascii_alphanumeric() || matches!(letter, '.' | '-' | '+' | '_'))
}

/// The version that the author gave to the layer, as it is in this commit. The text is of another person: what cannot be a
/// version is none.
pub fn version_at(repo: &Repo, commit: &str) -> Result<Option<String>> {
    Ok(version_in(&repo.git(version_question(commit)).attempt()?))
}

/// The arguments of the command that reads the version in a commit.
pub fn version_question(commit: &str) -> [String; 6] {
    // By default, an `[include]` in it would make Git read other files of this computer.
    ["config", "--no-includes", "--blob", &format!("{commit}:{ABOUT}"), "--get", "layer.version"].map(str::to_owned)
}

pub fn version_in(answer: &Output) -> Option<String> {
    let text = answer.text();
    // When the file is broken after the version, Git complains, and answers it all the same.
    let whole = answer.ok() && answer.err.is_empty();
    text.strip_suffix('\n').filter(|version| whole && is_version(version)).map(str::to_owned)
}

/// The `ABOUT` of a commit or a tree, as `git ls-tree` writes it: `<mode> <type> <content>\t<path>`.
pub fn about_entry(repo: &Repo, tree: &str) -> Result<Option<String>> {
    Ok(repo.git(["ls-tree", "-z", tree]).run()?.list().into_iter().find(|entry| is_about(entry)))
}

fn is_about(entry: &str) -> bool {
    entry.split_once('\t').is_some_and(|(_, file)| file == ABOUT)
}

/// The tree with the files of this one, and with this entry for `ABOUT`.
pub fn with_about(repo: &Repo, tree: &str, entry: Option<String>) -> Result<String> {
    let listed = repo.git(["ls-tree", "-z", tree]).run()?.bytes;
    // Byte by byte: a name that is not UTF-8 would become another one.
    let others = listed.split_inclusive(|byte| *byte == 0).filter(|entry| !is_about(&String::from_utf8_lossy(entry.strip_suffix(b"\0").unwrap_or(entry))));
    let mut files = others.collect::<Vec<_>>().concat();
    files.extend(entry.iter().flat_map(|entry| [entry.as_bytes(), b"\0"]).flatten());
    // In a partial clone, some of the files may not be in this computer.
    Ok(repo.git(["mktree", "-z", "--missing"]).input(files).run()?.line())
}

fn find(text: &[u8], wanted: &[u8]) -> Option<usize> {
    text.windows(wanted.len()).position(|part| part == wanted)
}

/// The process at the start of a marker; zeros when nobody is working.
fn owner_of(marker: &str) -> &str {
    marker.split('\n').next().unwrap_or_default()
}

/// Quotes a path for the shell that Git uses to run hooks.
pub fn quote(path: &str) -> String {
    let mut quoted = String::from('"');
    for letter in path.chars() {
        if matches!(letter, '"' | '$' | '`' | '\\') {
            quoted.push('\\');
        }
        quoted.push(letter);
    }
    quoted.push('"');
    quoted
}

/// The rules of one file. To Git, the rule of a file also ignores a folder with that name, and what the user puts in it. The
/// second rule takes that back. `file` is false for a submodule, which is a folder of the layer.
fn rules_of(path: &str, file: bool) -> Vec<String> {
    let rule = rule(path);
    let folder = file.then(|| format!("!{rule}/"));
    std::iter::once(rule).chain(folder).collect()
}

/// Whether a part of the two names differs only in capitals, as in `ai` and `AI`, or `team/a` and `Team/b`. On Windows, they
/// share a file or a folder in `.git/refs`, and Git takes one branch for the other.
pub fn mixed_up(one: &str, other: &str) -> bool {
    let different = one.split('/').zip(other.split('/')).find(|(one, other)| one != other);
    different.is_some_and(|(one, other)| one.to_lowercase() == other.to_lowercase())
}

/// A name as a literal rule of `info/exclude`. Each rule is a line, so a name with the end of one in it needs another way to
/// write it, and this one matches no letter.
fn rule(path: &str) -> String {
    let mut rule = String::from('/');
    for letter in path.chars() {
        if matches!(letter, '\n' | '\r') {
            rule.push_str("[[:cntrl:]]");
            continue;
        }
        if matches!(letter, '\\' | '*' | '?' | '[' | ']' | ' ' | '#' | '!') {
            rule.push('\\');
        }
        rule.push(letter);
    }
    rule
}

fn read_worktrees(repo: &Repo) -> Result<HashMap<String, Worktree>> {
    let answer = repo.git(["worktree", "list", "--porcelain", "-z"]).attempt()?;
    if answer.code == 129 {
        // Git does not know one of the options.
        return fail(format!("GitLayer needs Git 2.36 or newer, and this one is {}.", repo.git(["version"]).run()?.line().replace("git version ", "")));
    }
    if !answer.ok() {
        return fail(answer.err);
    }
    let mut known = HashMap::new();
    for record in answer.text().split("\0\0") {
        let field = |name: &str| record.split('\0').find_map(|line| line.strip_prefix(name)).unwrap_or_default().to_owned();
        let path = field("worktree ");
        if !path.is_empty() {
            known.insert(place(&path), Worktree { path, head: field("HEAD "), branch: field("branch ") });
        }
    }
    Ok(known)
}

/// Files of the selected branch, including deletions that are staged but not committed.
fn read_tracked(repo: &Repo) -> Result<Vec<String>> {
    let with_head = repo.git(["ls-files", "-z", "--with-tree=HEAD"]).attempt()?;
    if with_head.ok() { Ok(with_head.list()) } else { Ok(repo.git(["ls-files", "-z"]).run()?.list()) }
}

fn read_stubs(repo: &Repo) -> Result<Vec<Stub>> {
    fn walk(found: &mut Vec<Stub>, base: &str, name: &str) -> Result<()> {
        let path = if name.is_empty() { base.to_owned() } else { join(base, name) };
        if exists(&join(&path, ".git"))? {
            found.push(Stub { base: base.to_owned(), path, name: name.to_owned() });
            return Ok(());
        }
        for folder in files::subfolders(&path)? {
            walk(found, base, &if name.is_empty() { folder } else { join(name, &folder) })?;
        }
        Ok(())
    }
    let mut found = Vec::new();
    walk(&mut found, &join(&repo.common_dir, "layers"), "")?;
    let others = join(&repo.common_dir, "worktrees");
    for worktree in files::subfolders(&others)? {
        walk(&mut found, &join(&join(&others, &worktree), "layers"), "")?;
    }
    Ok(found)
}

fn read_layers(repo: &Repo, trees: &HashMap<String, Worktree>) -> Result<Vec<ActiveLayer>> {
    let mut stubs = read_stubs(repo)?;
    if repo.read_only {
        // A context Git does not list yet is being created or removed right now.
        stubs.retain(|stub| trees.contains_key(&place(&stub.path)));
    }
    let mut repaired = None;
    let unknown = |stubs: &[Stub]| stubs.iter().any(|stub| !trees.contains_key(&place(&stub.path)));
    if unknown(&stubs) {
        let there = stubs.iter().map(is_there).collect::<Result<Vec<bool>>>()?;
        let mut there = there.into_iter();
        stubs.retain(|_| there.next().unwrap_or(false));
    }
    if unknown(&stubs) {
        // The repository folder was moved: Git itself rebuilds the absolute paths.
        let done = repo.git(["worktree", "repair"].into_iter().chain(stubs.iter().map(|stub| stub.path.as_str()))).attempt()?;
        if !done.ok() {
            return fail(format!(
                "{}\nGit does not know a layer that is on. If somebody deleted its folder in {}, delete the one in {} too, and run git layer on for that layer. The files in the project stay where they are.",
                done.err,
                join(&repo.common_dir, "worktrees"),
                join(&repo.common_dir, "layers")
            ));
        }
        repaired = Some(read_worktrees(repo)?);
    }
    let known = repaired.as_ref().unwrap_or(trees);
    let layers = each(&stubs, |stub| match read_layer(repo, known, stub) {
        // Another command turned it off while this one was reading.
        Err(_) if !is_there(stub)? => Ok(None),
        layer => layer.map(Some),
    })
    .into_iter()
    .filter_map(Result::transpose);
    let mut dated = Vec::new();
    for layer in layers {
        let layer = layer?;
        dated.push((files::written(&since(&layer))?, layer));
    }
    // When a path is free again, the layer that is on for longer comes first.
    dated.sort_by(|(time, layer), (other_time, other)| (time, &layer.name).cmp(&(other_time, &other.name)));
    Ok(dated.into_iter().map(|(_, layer)| layer).collect())
}

/// Git writes this file when the layer is turned on, and never again.
fn since(layer: &ActiveLayer) -> String {
    join(&layer.admin, "locked")
}

/// Git changes the first one of these when the project goes to another branch, just after the second one.
fn project_stamps(repo: &Repo) -> Result<[Option<Stamp>; 2]> {
    Ok([stamp(&join(&repo.git_dir, "HEAD"))?, stamp(&join(&repo.git_dir, "index"))?])
}

/// Belongs to the current folder, not to another worktree of the user.
fn is_here(repo: &Repo, stub: &Stub) -> bool {
    place(&stub.base) == place(&join(&repo.git_dir, "layers"))
}

fn is_there(stub: &Stub) -> Result<bool> {
    exists(&join(&stub.path, ".git"))
}

fn read_layer(repo: &Repo, trees: &HashMap<String, Worktree>, stub: &Stub) -> Result<ActiveLayer> {
    let (Some(entry), Some(admin)) = (trees.get(&place(&stub.path)), context_of(&stub.path)?) else {
        return fail(format!("Invalid layer context: {}", stub.path));
    };
    let mut layer = ActiveLayer {
        name: stub.name.clone(),
        stub: stub.path.clone(),
        admin,
        head: entry.head.clone(),
        attached: !entry.branch.is_empty(),
        here: is_here(repo, stub),
        files: Files::default(),
        index: None,
    };
    if layer.attached && !is_committing(&layer)? {
        let marker = join(&layer.admin, "layer-base");
        let base = files::read_text(&marker)?.unwrap_or_default();
        if base.is_empty() {
            // From an older GitLayer.
            if !repo.read_only {
                files::write(&marker, &layer.head)?;
            }
        } else if base != layer.head {
            // The branch moved. The files and the index are still those of the commit written down: compared with the new one,
            // they would look like edits of the user that undo the work of the other person. While it does not move, `git commit`
            // may still be waiting for the message.
            if !repo.read_only {
                mark_reserved(&layer, true)?;
                repo.git(["update-ref", "--no-deref", "HEAD", &base]).layer(&layer).run()?;
            }
            (layer.head, layer.attached) = (base, false);
        }
    }
    layer.files = read_files(repo, &layer)?;
    Ok(layer)
}

/// Marker left by an on/off that did not finish; without an index, activation never started writing files.
fn is_busy(layer: &ActiveLayer) -> Result<bool> {
    Ok(exists(&join(&layer.admin, "layer-busy"))? || !exists(&join(&layer.admin, "index"))?)
}

/// To Git, a branch that is being bisected in another worktree is in use: it refuses `git switch layer/<name>`. Nothing else
/// in the layer's context looks at these files, and HEAD can stay at the commit of the layer's files.
fn mark_reserved(layer: &ActiveLayer, wanted: bool) -> Result<()> {
    let (log, start) = (join(&layer.admin, "BISECT_LOG"), join(&layer.admin, "BISECT_START"));
    if wanted {
        files::write(&start, format!("layer/{}\n", layer.name))?;
        files::write(&log, "")
    } else {
        files::remove(&log)?;
        files::remove(&start)
    }
}

/// What HEAD had says which files Git wrote and took away, except after these: a conflict, or something that was given up, can
/// bring files of other commits.
fn beyond_head(subject: &str) -> bool {
    let known = ["commit: ", "commit (amend): ", "commit (initial): ", "checkout: ", "clone: ", "Branch: "];
    !known.iter().any(|start| subject.starts_with(start)) && !subject.ends_with(": Fast-forward")
}

/// A `git layer commit` is running in this context.
fn is_committing(layer: &ActiveLayer) -> Result<bool> {
    Ok(files::read_text(&join(&layer.admin, "layer-commit"))?.is_some_and(|text| running(owner_of(&text))))
}

/// The last moves of HEAD in the context of this layer, the most recent first: the commit, and what Git did.
fn moves_of(repo: &Repo, layer: &ActiveLayer) -> Result<Vec<(String, String)>> {
    let log = repo.git(["log", "-g", "-n", "200", "--format=%H%x09%gs", "HEAD", "--"]).layer(layer).attempt()?;
    Ok(log.text().lines().filter_map(|line| line.split_once('\t')).map(|(commit, done)| (commit.to_owned(), done.to_owned())).collect())
}

/// The last moves of this context are commits, one after the other, that start at this one.
fn only_committed(repo: &Repo, layer: &ActiveLayer, base: &str) -> Result<bool> {
    let moves = moves_of(repo, layer)?;
    let commits = moves.iter().take_while(|(_, done)| done.starts_with("commit")).count();
    Ok(moves.first().is_some_and(|(commit, _)| *commit == layer.head) && moves.iter().take(commits + 1).skip(1).any(|(commit, _)| commit == base))
}

/// The files of every layer as they are on disk now. Nothing when one of them cannot be read.
fn read_again(repo: &Repo, stubs: &[Stub]) -> Option<Vec<ActiveLayer>> {
    let read = |stub: &Stub| -> Result<Option<ActiveLayer>> {
        let Some(admin) = context_of(&stub.path)? else { return Ok(None) };
        let mut layer = ActiveLayer {
            name: stub.name.clone(),
            stub: stub.path.clone(),
            admin,
            head: String::new(),
            attached: false,
            here: is_here(repo, stub),
            files: Files::default(),
            index: None,
        };
        match read_files(repo, &layer) {
            Ok(files) => layer.files = files,
            // Turned off while this was reading.
            Err(_) if !exists(&stub.path)? => return Ok(None),
            Err(error) => return Err(error),
        }
        Ok(Some(layer))
    };
    each(stubs, read).into_iter().filter_map(Result::transpose).collect::<Result<_>>().ok()
}

/// Layer contexts that belonged to a worktree whose folder the user deleted.
fn find_orphans(repo: &Repo, trees: &HashMap<String, Worktree>) -> Result<Vec<Orphan>> {
    let others = join(&repo.common_dir, "worktrees");
    let mut orphans = Vec::new();
    for tree in trees.values() {
        // The name as it is on disk: some folders tell upper from lower case, on Windows too.
        let Some(inside) = files::inside(&others, &absolute("", &tree.path)) else { continue };
        let Some((owner, rest)) = inside.split_once('/') else { continue };
        // A worktree created again with the same name has the folder of the first one, without its layers.
        if let Some(name) = rest.strip_prefix("layers/")
            && !(exists(&join(&others, owner))? && exists(&tree.path)?)
        {
            orphans.push(Orphan { path: tree.path.clone(), owner: owner.to_owned(), name: name.to_owned() });
        }
    }
    Ok(orphans)
}

fn read_files(repo: &Repo, layer: &ActiveLayer) -> Result<Files> {
    // Taken before reading: a change in the middle shows as a different index.
    let mut found = Files { index: stamp(&layer.index_file())?, ..Files::default() };
    let mut absent = Vec::new();
    for entry in repo.git(["ls-files", "-t", "-z", "--with-tree=HEAD"]).layer(layer).run()?.list() {
        // <tag> <path>. S: not on disk (skip-worktree). M: in the commit but gone from the index, or in conflict.
        let Some((tag, file)) = entry.split_once(' ') else { continue };
        if file == ABOUT {
            found.about_in_project |= tag != "S";
            continue;
        }
        let group = match tag {
            "S" => &mut found.hidden,
            "M" => &mut absent,
            _ => &mut found.visible,
        };
        group.push(file.to_owned());
    }
    if absent.is_empty() {
        return Ok(found);
    }
    // One line per version, all of a file together: <mode> <object> <stage>\t<path>. Stage 2 is the updated layer's, and 3 the
    // user's.
    let mut update = None;
    for entry in repo.git(["ls-files", "-u", "-z"]).layer(layer).run()?.list() {
        let Some((version, file)) = entry.split_once('\t').filter(|(_, file)| *file != ABOUT) else { continue };
        if found.conflicts.last().is_none_or(|last| last.path != file) {
            found.conflicts.push(Conflict { path: file.to_owned(), deleted: true, taken: false, missing: false, update: None });
            update = None;
        }
        let Some(last) = found.conflicts.last_mut() else { continue };
        if version.ends_with(" 2") {
            last.deleted = false;
            update = version.split(' ').nth(1).map(str::to_owned);
        } else if version.ends_with(" 3") {
            last.update = update.take();
        }
    }
    let unmerged: HashSet<&str> = found.conflicts.iter().map(|item| item.path.as_str()).collect();
    let mut once = HashSet::new();
    found.removed = absent.into_iter().filter(|file| !unmerged.contains(file.as_str()) && once.insert(file.clone())).collect();
    found.visible.extend(found.conflicts.iter().map(|item| item.path.clone()));
    Ok(found)
}

/// Files or links of the user where the layer has a folder; Git would abort the whole extraction, or delete them.
fn blocked_folders(repo: &Repo, files: &[String]) -> Result<Vec<String>> {
    let mut blocked = Vec::new();
    for folder in files::all_folders(files) {
        if look(&join(&repo.root, folder))?.is_some_and(|found| !found.is_dir()) {
            blocked.push(folder.to_owned());
        }
    }
    blocked.sort();
    Ok(blocked)
}

impl Drop for GitLayer {
    /// If this command ends leaving a marker, the work is unfinished but nobody is doing it, and the system may give
    /// its number to another program. Zeros of the same length never leave the marker half written.
    fn drop(&mut self) {
        let owner = myself();
        for marker in &self.started {
            // A failure means that the operation finished and removed it.
            let _ = files::overwrite_start(marker, &format!("{owner}\n"), &"0".repeat(owner.len()));
        }
    }
}

impl GitLayer {
    /// Reads the state straight from Git and reconciles it with what was done outside. With `read_only` that only
    /// affects the answer.
    pub fn open(cwd: &str, read_only: bool) -> Result<Self> {
        let mut core = Self::load(cwd, read_only)?;
        if let Some(given) = std::env::var_os("GIT_DIR") {
            // Git's hooks give it too, and then it is the same one, or the one of a layer.
            let given = given.to_string_lossy();
            let known = |path: &str| place(path) == place(&core.repo.git_dir) || core.layers.iter().any(|layer| place(&layer.admin) == place(path));
            let asked = || core.repo.git([&format!("--git-dir={given}"), "rev-parse", "--path-format=absolute", "--git-dir"]).in_cwd().attempt();
            if !known(&absolute(&core.repo.cwd, &given)) && !known(&absolute("", &asked()?.line())) {
                return fail("GIT_DIR or --git-dir points at another repository. Run this in the folder of that project, or use git -C <folder> layer.");
            }
        }
        core.reconcile()?;
        Ok(core)
    }

    fn load(cwd: &str, read_only: bool) -> Result<Self> {
        let mut repo = Repo { cwd: cwd.to_owned(), root: String::new(), folder: String::new(), git_dir: String::new(), common_dir: String::new(), read_only };
        let ((dirs, refs), (trees, log)) = both(
            || {
                both(
                    || repo.git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir", "--show-prefix"]).run(),
                    || repo.git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/layer/", "refs/remotes/*/layer/**", "refs/stash"]).run(),
                )
            },
            || both(|| read_worktrees(&repo), || repo.git(["log", "-g", "-n", "200", "--date=unix", "--format=%H%x09%gd%x09%gs", "HEAD", "--"]).attempt()),
        );
        let (trees, dirs, refs, log) = (trees?, dirs?, refs?, log?);
        let dirs = dirs.text();
        let mut lines = dirs.lines();
        let (Some(root), Some(git_dir), Some(common_dir)) = (lines.next(), lines.next(), lines.next()) else {
            return fail("Git did not report the repository folders.");
        };
        repo.root = absolute("", root);
        repo.folder = absolute(&repo.root, lines.next().unwrap_or_default());
        let _ = FOLDER.set(files::relative(&repo.root, &repo.folder));
        repo.git_dir = absolute("", git_dir);
        repo.common_dir = absolute("", common_dir);
        let _ = WORKTREE.set(files::relative(&repo.common_dir, &repo.git_dir));
        if cfg!(target_os = "linux") {
            // Git looked at the disk when it created the repository.
            let config = files::read_text(&join(&repo.common_dir, "config"))?.unwrap_or_default().to_lowercase();
            if config.lines().any(|line| line.split_once('=').is_some_and(|(name, value)| name.trim() == "ignorecase" && value.trim() == "true")) {
                files::ignore_case();
            }
        }

        let selected = match trees.get(&place(&repo.root)) {
            Some(tree) => tree.branch.clone(),
            None => repo.git(["symbolic-ref", "-q", "HEAD"]).attempt()?.line(),
        };
        let mut stashed = false;
        let mut tips = BTreeMap::new();
        let mut remotes: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for line in refs.text().lines() {
            let Some((commit, reference)) = line.split_once(' ') else { continue };
            if reference == "refs/stash" {
                stashed = true;
            } else if let Some(name) = reference.strip_prefix("refs/heads/layer/") {
                tips.insert(name.to_owned(), commit.to_owned());
            } else if let Some((remote, name)) = reference.strip_prefix("refs/remotes/").and_then(|rest| rest.split_once("/layer/")) {
                remotes.entry(name.to_owned()).or_default().push(remote.to_owned());
            }
        }
        let mut events = Vec::new();
        if log.ok() {
            // To go to a branch and back twice in the same second writes the same lines again.
            let mut times: HashMap<&str, usize> = HashMap::new();
            let text = log.text();
            for line in text.split('\n').filter(|line| !line.is_empty()).rev() {
                // <commit>\t<date>\t<subject>
                let commit = line.split('\t').next().unwrap_or_default().to_owned();
                let subject = line.splitn(3, '\t').nth(2).unwrap_or_default().replace('\t', " ");
                let time = times.entry(line).or_default();
                *time += 1;
                let id = if *time == 1 { line.replace('\t', " ") } else { format!("{} ({time})", line.replace('\t', " ")) };
                events.push(HeadEvent { commit, id, subject });
            }
            events.reverse();
        }
        let project = project_stamps(&repo)?;
        // Read before the layers: if it changed when this command writes, somebody else was working.
        let exclude = files::read(&exclude_file(&repo))?.unwrap_or_default();
        let (tracked, layers) = both(|| read_tracked(&repo), || read_layers(&repo, &trees));
        let layers = layers?;
        let orphans = find_orphans(&repo, &trees)?;
        let contexts: HashSet<String> = layers.iter().map(|layer| place(&layer.stub)).chain([place(&repo.root)]).collect();
        let elsewhere = trees
            .iter()
            .filter(|(at, _)| !contexts.contains(*at))
            .filter_map(|(_, tree)| Some((tree.branch.strip_prefix("refs/heads/layer/")?.to_owned(), tree.path.clone())))
            .collect();
        Ok(Self {
            branch: selected.strip_prefix("refs/heads/").unwrap_or(&selected).to_owned(),
            tips,
            remotes,
            layers,
            main: PathSet::new(&tracked?),
            events,
            stashed,
            putting: false,
            unwatched: String::new(),
            elsewhere,
            project,
            reports: Vec::new(),
            orphans,
            started: Vec::new(),
            exclude,
            repo,
        })
    }

    fn on_disk(&self, file: &str) -> String {
        join(&self.repo.root, file)
    }
    fn state_file(&self, at: usize, name: &str) -> String {
        join(&self.layers[at].admin, name)
    }
    fn busy(&self, at: usize) -> Result<bool> {
        is_busy(&self.layers[at])
    }

    /// What an unfinished operation was doing, when it was an update: `update` or `<old> <new> update`.
    fn task(&self, at: usize) -> Result<String> {
        let marker = files::read_text(&self.state_file(at, "layer-busy"))?.unwrap_or_default();
        Ok(marker.split_once('\n').map_or("", |(_, task)| task).to_owned())
    }

    /// Interrupted while updating: the layer's index is whole and the edits are on disk or in the stash.
    fn updating(&self, at: usize) -> Result<bool> {
        Ok(self.task(at)?.ends_with("update") && exists(&self.state_file(at, "index"))?)
    }

    /// Takes over an interrupted operation: makes sure its process is gone and releases the lock Git left on the layer's index.
    fn begin(&mut self, at: usize, task: &str) -> Result<()> {
        let marker = self.state_file(at, "layer-busy");
        let own = myself();
        if let Some(text) = files::read_text(&marker)? {
            let owner = owner_of(&text);
            if owner != own {
                if running(owner) {
                    return fail(format!(
                        "Another operation on {} is in progress (process {}). If no other git layer command is running, that number now belongs to another program: close it or restart the computer, then run this again.",
                        self.layers[at].name,
                        owner.split(' ').next().unwrap_or_default()
                    ));
                }
                self.unlock(at)?;
            }
        }
        self.started.push(marker.clone());
        files::write(&marker, format!("{own}\n{task}"))
    }

    /// Takes away the lock that a Git that died left on the layer's index.
    fn unlock(&self, at: usize) -> Result<()> {
        let name = &self.layers[at].name;
        let lock = self.state_file(at, "index.lock");
        if files::is_open(&lock) || files::remove(&lock).is_err() {
            return fail(format!(
                "Git is still writing the files of layer {name}, from a command that was interrupted. Wait for it to end and run this again."
            ));
        }
        Ok(())
    }

    fn finish(&self, at: usize) -> Result<()> {
        files::remove(&self.state_file(at, "layer-rules"))?;
        files::remove(&self.state_file(at, "layer-busy"))
    }

    /// Git is going to write files. If this ends in the middle, one of them can be there only in part, and the time of this
    /// mark tells it from the ones that the user wrote before.
    fn writing(&self, at: usize) -> Result<()> {
        let mark = self.state_file(at, "layer-writing");
        if exists(&mark)? { Ok(()) } else { files::write(&mark, "") }
    }

    /// Every file is whole again.
    fn wrote(&self, at: usize) -> Result<()> {
        files::remove(&self.state_file(at, "layer-writing"))
    }

    /// Keeps this content in Git, where it is found only by its name.
    fn keep(&self, content: Vec<u8>) -> Result<String> {
        Ok(self.repo.git(["hash-object", "-w", "--stdin"]).input(content).run()?.line())
    }

    /// Removes files that an interruption left written only in part, and returns the other ones. The content has to be the exact
    /// beginning of the version of this commit, written after Git started. A user who cut the file leaves the same thing, so
    /// what it had stays in Git, and a message says where.
    fn drop_partial(&self, at: usize, commit: &str, candidates: &[String]) -> Result<Vec<String>> {
        let started = files::written(&self.state_file(at, "layer-writing"))?;
        let mut kept = Vec::new();
        for file in candidates {
            let target = self.on_disk(file);
            let mut partial = None;
            if started.is_some() && files::written(&target)? >= started {
                let whole = self.repo.git(["cat-file", "--filters", &format!("{commit}:{file}")]).layer(&self.layers[at]).attempt()?;
                partial = files::read(&target)?.filter(|content| whole.ok() && content.len() < whole.bytes.len() && whole.bytes.starts_with(content));
            }
            let Some(content) = partial else {
                kept.push(file.clone());
                continue;
            };
            let copy = self.keep(content)?;
            // Said before: if this ends now, nothing else would say it.
            warn(&format!(
                "{}: {} had only the beginning of its content, as an interrupted write leaves it, and was not kept.\n  If it was you who cut it, this shows what it had: git cat-file blob {copy}",
                self.layers[at].name,
                list([file])
            ));
            files::remove(&target)?;
        }
        Ok(kept)
    }

    /// Which of these files have a filter of the project, which can keep part of the content out of Git.
    fn filtered(&self, at: usize, files: &[String]) -> Result<HashSet<String>> {
        let filters = self.repo.git(["check-attr", "-z", "--stdin", "filter"]).layer(&self.layers[at]).input(joined(files)).run()?.list();
        Ok(filters.as_chunks::<3>().0.iter().filter(|[_, _, value]| value != "unspecified").map(|[file, ..]| file.clone()).collect())
    }

    /// The stash keeps only what a filter of the project lets into Git. The user is told where the rest is.
    fn keep_filtered(&self, at: usize, files: &[String]) -> Result<()> {
        for file in self.filtered(at, files)? {
            let place = self.on_disk(&file);
            if files::written(&place)?.is_none() {
                continue;
            }
            let Some(content) = files::read(&place)? else { continue };
            let path = format!("--path={file}");
            let entry = self.repo.git(["hash-object", "-w", "--stdin", &path]).layer(&self.layers[at]).input(content.clone()).run()?.line();
            let back = self.repo.git(["cat-file", "--filters", &path, &entry]).layer(&self.layers[at]).attempt()?;
            if !back.ok() || back.bytes != content {
                let copy = self.keep(content)?;
                warn(&format!(
                    "{}: a filter of the project keeps part of {} out of Git, and the update takes that part off the disk.\n  This shows all that it had: git cat-file blob {copy}",
                    self.layers[at].name,
                    list([&file])
                ));
            }
        }
        Ok(())
    }

    /// Remembers the last move of the regular HEAD that this layer has seen.
    fn seen(&self, at: usize) -> Result<()> {
        if self.repo.read_only {
            return Ok(());
        }
        files::write(&self.state_file(at, "layer-head"), self.events.first().map_or("", |event| &event.id))
    }

    /// Moves of the regular HEAD since GitLayer last looked, and whether they are certain: without the last one it saw, which
    /// `git reflog expire` can remove, old moves look new.
    fn moves(&self, at: usize) -> Result<(&[HeadEvent], bool)> {
        let last = files::read_text(&self.state_file(at, "layer-head"))?.unwrap_or_default();
        let known = self.events.iter().position(|event| event.id == last);
        Ok((&self.events[..known.unwrap_or(self.events.len())], known.is_some() || last.is_empty()))
    }

    fn deleted(&self, at: usize) -> String {
        let ActiveLayer { name, head, .. } = &self.layers[at];
        // An update that stopped halfway was going to a newer one.
        let task = self.task(at).unwrap_or_default();
        let head = task.split(' ').nth(1).unwrap_or(head);
        format!("Branch layer/{name} no longer exists. To bring it back with what this layer has: git branch layer/{name} {head}")
    }

    fn outdated(&self, at: usize) -> bool {
        self.tips.get(&self.layers[at].name) != Some(&self.layers[at].head)
    }

    /// Interrupted, and nobody is finishing it.
    fn abandoned(&self, at: usize) -> Result<bool> {
        Ok(files::read_text(&self.state_file(at, "layer-busy"))?.is_some_and(|text| !running(owner_of(&text))))
    }

    /// When only `git layer commit` dies, `git commit` can still be waiting for the message, and then it commits outside the
    /// branch. The commit goes to the branch if nobody moved it or selected it in another folder. If somebody did, the changes go
    /// back to the index.
    fn rejoin(&mut self, at: usize) -> Result<()> {
        let layer = &self.layers[at];
        let marker = join(&layer.admin, "layer-base");
        let Some(base) = files::read_text(&marker)?.filter(|base| !base.is_empty() && !layer.attached && *base != layer.head) else { return Ok(()) };
        if is_committing(layer)? || !only_committed(&self.repo, layer, &base)? {
            return Ok(());
        }
        let (name, head) = (layer.name.clone(), layer.head.clone());
        let Some(tip) = self.tips.get(&name).cloned() else { return Ok(()) };
        let branch = format!("refs/heads/layer/{name}");
        let free = tip == base && self.selected_at(&name).is_none();
        if tip == head || (free && self.repo.git(["update-ref", &branch, &head, &base]).attempt()?.ok()) {
            self.tips.insert(name, head.clone());
            return files::write(&marker, &head);
        }
        mark_reserved(layer, true)?;
        self.repo.git(["update-ref", "--no-deref", "HEAD", &base]).layer(layer).run()?;
        self.layers[at].head = base;
        self.layers[at].files = read_files(&self.repo, &self.layers[at])?;
        Ok(())
    }

    /// The ordinary folder of `git worktree` where the branch of this layer is selected.
    fn selected_at(&self, name: &str) -> Option<&String> {
        self.elsewhere.get(name).filter(|folder| exists(folder).unwrap_or(true))
    }

    /// HEAD is at this commit now. After a commit that died, `layer-base` always says where GitLayer left it.
    fn stay_at(&mut self, at: usize, commit: &str) -> Result<()> {
        (self.layers[at].head, self.layers[at].attached) = (commit.to_owned(), false);
        let base = self.state_file(at, "layer-base");
        if exists(&base)? { files::write(&base, commit) } else { Ok(()) }
    }

    /// Git deletes a worktree without looking at its layers.
    fn keep_orphan(&self, orphan: &Orphan) -> Result<()> {
        let Orphan { path, owner, name } = orphan;
        let others = join(&self.repo.common_dir, "worktrees");
        for folder in files::subfolders(&others)? {
            let folder = join(&others, &folder);
            let stub = files::read_text(&join(&folder, "gitdir"))?.unwrap_or_default();
            if place(&absolute(&folder, stub.trim_end())) == place(&join(path, ".git")) {
                self.keep_staged(name, folder, &format!("worktrees/{owner}"), &format!("The worktree {owner} was deleted"))?;
            }
        }
        Ok(())
    }

    /// What is staged is only in the index of the context, which is about to go away: it stays in a commit.
    fn keep_staged(&self, name: &str, admin: String, worktree: &str, when: &str) -> Result<()> {
        let (stub, head, files) = (String::new(), String::new(), Files::default());
        let mut layer = ActiveLayer { name: name.to_owned(), stub, admin, head, attached: false, here: false, files, index: None };
        if !exists(&layer.index_file())? {
            return Ok(());
        }
        let unmerged = self.repo.git(["ls-files", "-u", "-z"]).layer(&layer).run()?.list();
        // <mode> <content> <version>\t<path>
        let unmerged: Vec<(&str, &str)> = unmerged.iter().filter_map(|entry| entry.split_once('\t')).collect();
        if !unmerged.is_empty() {
            // With a conflict there is no tree to write: in the copy, those files are as in the update.
            let copy = join(&layer.admin, &format!("layer-index-{}", std::process::id()));
            files::duplicate(&layer.index_file(), &copy)?;
            layer.index = Some(copy);
            let content = |version: &str| version.split(' ').nth(1).unwrap_or_default().to_owned();
            let none = unmerged.iter().map(|(version, file)| format!("0 {}\t{file}\0", content(version)));
            let updated = unmerged.iter().filter_map(|(version, file)| Some(format!("{}\t{file}\0", version.strip_suffix(" 2")?)));
            let entries: String = none.chain(updated).collect();
            self.repo.git(["update-index", "-z", "--index-info"]).layer(&layer).input(entries).run()?;
        }
        if self.repo.git(["diff-index", "--cached", "--quiet", "HEAD"]).layer(&layer).attempt()?.code == 1 {
            let tree = self.repo.git(["write-tree"]).layer(&layer).run()?.line();
            let author = ["user.name=GitLayer", "user.email=gitlayer@localhost"];
            let message = format!("Staged in layer/{name}\n\n{when}.\n");
            let commit = self.repo.git_with(&author, ["commit-tree", &tree, "-p", "HEAD"]).layer(&layer).input(message).run()?.line();
            let kept = copy_in(worktree, name, "staged");
            self.repo.git(["update-ref", "--create-reflog", "-m", "staged in a context that went away", &kept, &commit]).run()?;
            warn(&format!("{when} with changes staged in layer {name}. They are in this commit: git show \"{kept}\""));
        }
        let edits = copy_in(worktree, name, "edits");
        if !unmerged.is_empty() && self.repo.git(["rev-parse", "-q", "--verify", &edits]).attempt()?.ok() {
            let files: BTreeSet<String> = unmerged.iter().map(|(_, file)| (*file).to_owned()).collect();
            let files = preview(&files.into_iter().collect::<Vec<_>>());
            warn(&format!("{when} with files of layer {name} in conflict: {files}. Your edits from before the update: git stash show -p \"{edits}\""));
        }
        Ok(())
    }

    /// Regular Git is in charge: adjusts the layers to what `git switch`, `git add` and others did.
    fn reconcile(&mut self) -> Result<()> {
        let mut changed = false;
        if !self.repo.read_only {
            for orphan in &self.orphans {
                if let Err(Error(message)) = self.keep_orphan(orphan) {
                    warn(&format!("What was staged in layer {}, in the deleted worktree {}, could not be kept yet: {message}", orphan.name, orphan.owner));
                    continue;
                }
                // Without its folder the context is useless, and it could keep the layer's branch reserved forever.
                self.repo.git(["worktree", "remove", "--force", "--force", &orphan.path]).attempt()?;
                changed = true;
            }
        }
        let mut at = 0;
        while at < self.layers.len() {
            let busy = self.busy(at)?;
            // Without a move that the layer has seen, old ones would look new.
            let seen = files::read_text(&self.state_file(at, "layer-head"))?.is_some_and(|event| !event.is_empty());
            if !self.layers[at].here || (busy && !(seen && self.abandoned(at)?)) {
                at += 1;
                continue;
            }
            let name = self.layers[at].name.clone();
            let branch = format!("layer/{name}");
            let arrived = format!(" to {branch}");
            if !busy && !self.repo.read_only {
                self.rejoin(at)?;
                changed |= self.take_about_out(at)?;
            }
            let (moves, certain) = self.moves(at)?;
            let moved = !moves.is_empty();
            let left = format!("{SWITCHED}{branch} to ");
            // With `git switch --detach`, Git writes the same when it arrives, and the name of a commit when it leaves.
            let visited = |(at, event): (usize, &HeadEvent)| {
                event.subject.starts_with(SWITCHED)
                    && event.subject.ends_with(&arrived)
                    && match moves[..at].iter().rev().find(|next| next.subject.starts_with(SWITCHED)) {
                        Some(next) => next.subject.starts_with(&left),
                        None => !self.branch.is_empty(),
                    }
            };
            if self.branch == branch || (certain && moves.iter().enumerate().any(visited)) {
                // It was selected as an ordinary branch: its files already belong to regular Git, so it is no longer an active layer.
                if !self.repo.read_only {
                    let worktree = WORKTREE.get().map_or("", String::as_str);
                    self.keep_staged(&name, self.layers[at].admin.clone(), worktree, &format!("{branch} was selected"))?;
                }
                self.forget(at)?;
                self.reports.push(SwitchReport { name, branch: self.branch.clone(), selected: true, hidden: vec![], unfinished: vec![], back: vec![] });
                changed = true;
                continue;
            }
            if busy {
                at += 1;
                continue;
            }
            // Git cannot hide a file in conflict; it stays pending until the user resolves it.
            let held = &self.layers[at].files;
            let pending: HashSet<&str> = held.conflicts.iter().map(|item| item.path.as_str()).collect();
            let mut taken: Vec<String> = held.visible.iter().filter(|file| !pending.contains(file.as_str()) && self.main.conflicts(file)).cloned().collect();
            let hidden = taken.clone();
            let mut unfinished = Vec::new();
            if moved {
                unfinished.extend(held.conflicts.iter().map(|item| item.path.clone()).filter(|file| self.main.conflicts(file)));
                let differ = self.repo.git(["diff-files", "--name-status", "--diff-filter=DM", "-z"]).layer(&self.layers[at]).run()?.list();
                let known: HashSet<&str> = hidden.iter().map(String::as_str).collect();
                let left = |file: &String| !pending.contains(file.as_str()) && !known.contains(file.as_str());
                let of = |kind: &str| -> Vec<String> {
                    differ.as_chunks::<2>().0.iter().filter(|[status, file]| status == kind && left(file)).map(|[_, file]| file.clone()).collect()
                };
                let (missing, edited) = (of("D"), of("M"));
                let brought = if missing.is_empty() && edited.is_empty() { Vec::new() } else { self.brought(moves)? };
                taken.extend(self.left_by_merge(&brought, &edited)?);
                if !missing.is_empty() {
                    // A visited branch had the same path, and Git took it away when leaving. The user did not delete it.
                    let mut commits: Vec<&str> = Vec::new();
                    for event in moves {
                        if commits.len() < 20 && !commits.contains(&event.commit.as_str()) {
                            commits.push(&event.commit);
                        }
                    }
                    let mut visited = PathSet::new(brought.iter().map(|(_, file)| file));
                    for commit in commits {
                        visited.add(&self.repo.git(["ls-tree", "-r", "--name-only", "-z", commit]).attempt()?.list());
                    }
                    let (gone, unsure): (Vec<String>, Vec<String>) = missing.into_iter().partition(|file| visited.conflicts(file));
                    taken.extend(gone);
                    // It can have been Git or the user. A staged change is only in the index, and `add` asks before deleting it.
                    if moves.iter().any(|event| beyond_head(&event.subject)) {
                        taken.extend(self.staged_contents(at, &unsure.iter().collect())?.into_keys());
                    }
                }
                self.seen(at)?;
            }
            if !hidden.is_empty() || !unfinished.is_empty() {
                self.reports.push(SwitchReport { name, branch: self.branch.clone(), selected: false, hidden, unfinished, back: vec![] });
            }
            if !taken.is_empty() {
                self.hide(at, &taken)?;
                changed = true;
            }
            at += 1;
        }
        if changed || (!self.repo.read_only && self.rules_are_wrong()?) {
            self.sync_exclude()?;
        }
        if self.layers.is_empty() {
            self.watch_switches()?;
        }
        Ok(())
    }

    /// An older GitLayer put `ABOUT` in the project, like any other file. Once changed, it stays there as a file of the user, and
    /// in the index it goes back to the one of the commit: nothing else would say later that it was staged.
    fn take_about_out(&mut self, at: usize) -> Result<bool> {
        if !self.layers[at].files.about_in_project {
            return Ok(false);
        }
        let layer = &self.layers[at];
        // <mode> <content> <version>\t<path>. With a conflict, 3 is what the user had.
        let held = self.repo.git(["ls-files", "-s", "-z", "--", ABOUT]).layer(layer).run()?.list();
        let held: Vec<&str> = held.iter().filter_map(|entry| entry.split_once('\t')).filter(|(_, file)| *file == ABOUT).map(|(version, _)| version).collect();
        let committed = about_entry(&self.repo, &layer.head)?.filter(|entry| !entry.starts_with("040000"));
        let content = |entry: &str, place: usize| entry.split(['\t', ' ']).nth(place).unwrap_or_default().to_owned();
        let own = held.iter().find(|version| version.ends_with(" 0") || version.ends_with(" 3")).map(|version| content(version, 1));
        let whole = self.as_written(at, ABOUT)?;
        if matches!(held[..], [version] if version.ends_with(" 0")) && own == committed.as_ref().map(|entry| content(entry, 2)) {
            if !self.main.conflicts(ABOUT) && whole && files::remove(&self.on_disk(ABOUT)).is_err() {
                // A program has it open. The next command tries again.
                return Ok(false);
            }
        } else {
            let mut message = format!(
                "{}: {ABOUT} is where a layer says its version, and it now stays only in the branch. What was staged in it left the staging area.",
                layer.name
            );
            if exists(&self.on_disk(ABOUT))? {
                message.push_str(" The one in the folder is a file of yours now.");
            }
            if let Some(own) = own.filter(|_| !whole) {
                message.push_str(&format!("\n  This shows what was staged: git cat-file blob {own}"));
            }
            // Said before: if this ends now, nothing else would say it.
            warn(&message);
            let entries = format!("0 {}\t{ABOUT}\0{}", layer.head, committed.as_ref().map_or_else(String::new, |entry| format!("{entry}\0")));
            self.repo.git(["update-index", "-z", "--index-info"]).layer(layer).input(entries).run()?;
        }
        self.layers[at].files.about_in_project = false;
        if committed.is_some() {
            self.hide(at, &[ABOUT.to_owned()])?
        } else {
            self.keep_stamp(at)?
        }
        Ok(true)
    }

    /// What the merges among these moves brought from the other side: the commit, and the file. When the project had deleted it,
    /// that is a conflict: Git writes the file, and a solution without it takes it away, or leaves it there.
    fn brought(&self, moves: &[HeadEvent]) -> Result<Vec<(String, String)>> {
        let mut found = Vec::new();
        for event in moves.iter().filter(|event| event.subject.contains("erge")).take(20) {
            let theirs = format!("{}^2", event.commit);
            let since = format!("{}^1...{theirs}", event.commit);
            let ask = ["diff", "--no-ext-diff", "--no-renames", "--name-only", "--diff-filter=d", "-z", &since, "--"];
            found.extend(self.repo.git(ask).attempt()?.list().into_iter().map(|file| (theirs.clone(), file)));
        }
        Ok(found)
    }

    /// The ones of these files that a merge left on disk, byte by byte. They are not edits of the layer.
    fn left_by_merge(&self, brought: &[(String, String)], files: &[String]) -> Result<Vec<String>> {
        let mut found = Vec::new();
        for (theirs, file) in brought.iter().filter(|(_, file)| files.contains(file)) {
            let whole = self.repo.git(["cat-file", "--filters", &format!("{theirs}:{file}")]).attempt()?;
            if !found.contains(file) && whole.ok() && files::read(&self.on_disk(file))?.is_some_and(|content| content == whole.bytes) {
                found.push(file.clone());
            }
        }
        Ok(found)
    }

    fn hide(&mut self, at: usize, files: &[String]) -> Result<()> {
        if files.is_empty() {
            return Ok(());
        }
        if !self.repo.read_only {
            self.repo.git(["update-index", "--skip-worktree", "-z", "--stdin"]).layer(&self.layers[at]).input(joined(files)).run()?;
        }
        let gone: HashSet<&String> = files.iter().collect();
        let held = &mut self.layers[at].files;
        held.visible.retain(|file| !gone.contains(file));
        // To the user, this one is not hidden: it never has a place in the project.
        held.hidden.extend(files.iter().filter(|file| *file != ABOUT).cloned());
        self.keep_stamp(at)
    }

    fn show(&mut self, at: usize, files: &[String]) -> Result<()> {
        if files.is_empty() {
            return Ok(());
        }
        self.repo.git(["update-index", "--no-skip-worktree", "-z", "--stdin"]).layer(&self.layers[at]).input(joined(files)).run()?;
        let back: HashSet<&String> = files.iter().collect();
        let held = &mut self.layers[at].files;
        held.hidden.retain(|file| !back.contains(file));
        held.visible.extend_from_slice(files);
        self.keep_stamp(at)
    }

    /// This command wrote the index, and already knows what is in it.
    fn keep_stamp(&mut self, at: usize) -> Result<()> {
        self.layers[at].files.index = stamp(&self.layers[at].index_file())?;
        Ok(())
    }

    /// The rules that the active layers need. `written`: the ones already in the file.
    fn rules(&self, layers: &[ActiveLayer], written: &BTreeSet<String>) -> Result<BTreeSet<String>> {
        let mut rules = BTreeSet::new();
        for layer in layers {
            // Somebody else is working on it, or died. Its rules are written before its files: the ones it needs are there.
            let unfinished = is_busy(layer)? && !self.started.contains(&join(&layer.admin, "layer-busy"));
            if unfinished {
                // Git may have written files that are not in the index yet.
                let coming = files::read_text(&join(&layer.admin, "layer-rules"))?.unwrap_or_default();
                rules.extend(coming.split('\n').filter(|rule| written.contains(*rule)).map(str::to_owned));
            }
            let about = rule(ABOUT);
            if layer.files.about_in_project && written.contains(&about) {
                // It is still in a folder: of another worktree, or of this one until a command can take it out.
                rules.insert(about);
            }
            let submodules = layer.files.owned().any(|path| path == ".gitmodules");
            // Not those of staged deletions: a file that appears there is a new one of the user, and Git must show it.
            for path in &layer.files.visible {
                let submodule = submodules
                    || if layer.here {
                        exists(&join(&self.on_disk(path), ".git"))?
                    } else {
                        // The folder where the layer is on is the one that knows.
                        let rule = rule(path);
                        written.contains(&rule) && !written.contains(&format!("!{rule}/"))
                    };
                rules.extend(rules_of(path, !submodule).into_iter().filter(|rule| !unfinished || written.contains(rule)));
            }
        }
        Ok(rules)
    }

    /// Keeps out of the regular `git add .` only the paths that active layers have. All the worktrees share the file,
    /// and another command may have changed it or the layers since this one read them. Every command writes the rules
    /// after its own change, so the last one to write sees everything.
    fn sync_exclude(&mut self) -> Result<()> {
        self.write_rules(&BTreeSet::new())
    }

    /// The files that these changes of `diff-tree --raw` create get their rules before Git writes them: if this command dies
    /// halfway, they are not without one. Where there is something already, it is the user's.
    fn announce(&mut self, at: usize, changes: &[String]) -> Result<()> {
        let new = || changes.as_chunks::<2>().0.iter().filter(|[change, file]| change.starts_with(":000000 ") && file != ABOUT);
        let there = self.present(&new().map(|[_, file]| file.clone()).collect::<Vec<_>>())?;
        let there: HashSet<&String> = there.iter().collect();
        let coming: BTreeSet<String> =
            new().filter(|[_, file]| !there.contains(file)).flat_map(|[change, file]| rules_of(file, !change.starts_with(":000000 160000 "))).collect();
        if coming.is_empty() {
            return Ok(());
        }
        files::write(&self.state_file(at, "layer-rules"), coming.iter().cloned().collect::<Vec<_>>().join("\n"))?;
        self.write_rules(&coming)
    }

    /// `coming`: rules that no file in an index asks for yet.
    fn write_rules(&mut self, coming: &BTreeSet<String>) -> Result<()> {
        if self.repo.read_only {
            return Ok(());
        }
        let file = exclude_file(&self.repo);
        let count;
        {
            let _lock = self.repo.lock()?;
            let old = files::read(&file)?.unwrap_or_default();
            let (user, written) = split_exclude(&old)?;
            let mut rules = self.rules(&self.layers, &written)?;
            let stubs = read_stubs(&self.repo)?;
            let same_layers = stubs.len() == self.layers.len() && stubs.iter().all(|stub| self.layers.iter().any(|layer| layer.stub == stub.path));
            let mut stale = old != self.exclude || !same_layers || !written.is_subset(&rules);
            for layer in &self.layers {
                stale = stale || stamp(&layer.index_file())? != layer.files.index;
            }
            if stale {
                // Somebody changed something, or a rule would go away: what is on disk now decides.
                rules = match read_again(&self.repo, &stubs) {
                    Some(layers) => self.rules(&layers, &written)?,
                    // Too many rules are corrected by the next command. A missing one can cost a file.
                    None => &rules | &written,
                };
            }
            rules.extend(coming.iter().cloned());
            count = rules.iter().filter(|rule| !rule.starts_with('!')).count();
            let next = join_exclude(user, &rules);
            if old != next {
                files::create_folder(&join(&self.repo.common_dir, "info"))?;
                files::replace(&file, &next)?;
            }
            self.exclude = next;
        }
        // Many rules make the regular `git status` slow; Git's own untracked cache avoids checking them again.
        if count > 1000 && !self.repo.git(["config", "--get", "core.untrackedCache"]).attempt()?.ok() {
            self.repo.git(["config", "--local", "core.untrackedCache", "true"]).run()?;
        }
        Ok(())
    }

    /// The rules do not match the layers: a command died, two overlapped, or somebody edited the file.
    fn rules_are_wrong(&self) -> Result<bool> {
        // An incomplete block is an error only for the commands that write it.
        let Ok((_, written)) = split_exclude(&self.exclude) else { return Ok(false) };
        Ok(self.rules(&self.layers, &written)? != written)
    }

    /// The hook lives in the repository's configuration only while there is an active layer, in any worktree.
    fn watch_switches(&mut self) -> Result<()> {
        if self.repo.read_only {
            return Ok(());
        }
        let config = files::read(&join(&self.repo.common_dir, "config"))?.unwrap_or_default();
        let has = |text: &str| find(&config, text.as_bytes()).is_some();
        let present = has("[hook \"gitlayer\"]");
        if self.layers.is_empty() {
            // Another command may be turning a layer on right now.
            if present && read_stubs(&self.repo)?.is_empty() {
                self.repo.git(["config", "--local", "--remove-section", HOOK]).attempt()?;
            }
            return Ok(());
        }
        let program = std::env::current_exe().map_err(|error| Error(format!("The path of git-layer is unknown: {error}")))?;
        let program = quote(&absolute("", &program.to_string_lossy()));
        // Runs after a switch made by regular Git, which gives it the old commit, the new one and 1 for a branch
        // switch. It stays quiet if GitLayer was moved, and never makes the user's command fail.
        let command = [
            "test \"$1\" = \"$2\"",       // the same files
            "test \"$3\" = 0",            // not a switch
            "test -z \"${1##0000000*}\"", // a new worktree
            &format!("test ! -f {program}"),
            &format!("{program} after-switch"),
            "true",
        ]
        .join(" || ");
        // Written again when GitLayer moved. In the file, Git escapes the quotes and the backslashes.
        if present && has(&command.replace('\\', "\\\\").replace('"', "\\\"")) && has("event = post-checkout") {
            return Ok(());
        }
        // Another command may have the configuration locked for an instant. The layer works without the hook, and the next
        // activation tries again.
        for _ in 0..5 {
            let written = self.repo.git(["config", "--local", &format!("{HOOK}.command"), &command]).attempt()?;
            let written = if written.ok() { self.repo.git(["config", "--local", &format!("{HOOK}.event"), "post-checkout"]).attempt()? } else { written };
            if written.ok() {
                self.unwatched.clear();
                break;
            }
            self.unwatched = written.err;
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }

    fn active(&self, name: &str) -> Option<usize> {
        self.layers.iter().position(|layer| layer.here && layer.name == name)
    }

    fn require_active(&self, name: &str, allow_interrupted: bool) -> Result<usize> {
        if let Some(at) = self.active(name) {
            if !allow_interrupted && self.busy(at)? {
                return fail(format!("An operation on {name} was interrupted; run git layer on {name} or git layer off {name} again."));
            }
            return Ok(at);
        }
        if self.branch == format!("layer/{name}") {
            return fail(format!("layer/{name} is the current branch; use regular Git commands."));
        }
        if !self.tips.contains_key(name) && !self.remotes.contains_key(name) {
            return fail(unknown(name));
        }
        fail(format!("Layer {name} is inactive; run git layer on {name}."))
    }

    fn require_current(&self, at: usize) -> Result<()> {
        let name = &self.layers[at].name;
        if !self.tips.contains_key(name) {
            return fail(self.deleted(at));
        }
        if self.outdated(at) {
            return fail(format!("layer/{name} has new commits; run git layer on {name} to update its files first."));
        }
        Ok(())
    }

    fn changes(&self, at: usize) -> Result<Changes> {
        let mut changes = Changes { staged: Vec::new(), modified: Vec::new() };
        // Work inside a submodule belongs to that repository, and no command of the layer touches it.
        let ask = ["status", "--porcelain", "--no-renames", "-uno", "--ignore-submodules=dirty", "-z"];
        for entry in self.repo.git(ask).layer(&self.layers[at]).run()?.list() {
            // <index><disk> <path>
            let mut letters = entry.chars();
            let (Some(index), Some(disk), Some(' ')) = (letters.next(), letters.next(), letters.next()) else { continue };
            let path = letters.as_str().to_owned();
            if index == 'U' || disk == 'U' || (index == disk && matches!(index, 'A' | 'D')) {
                changes.modified.push(FileChange { status: 'U', path });
                continue;
            }
            if index != ' ' {
                changes.staged.push(FileChange { status: index, path: path.clone() });
            }
            if disk != ' ' && path != ABOUT {
                changes.modified.push(FileChange { status: disk, path });
            }
        }
        Ok(changes)
    }

    /// With known pending changes, Git itself refuses `git switch layer/<name>`. Without them, the branch can be selected as usual.
    fn reserve(&mut self, at: usize, pending: bool) -> Result<()> {
        let layer = &self.layers[at];
        if self.repo.read_only {
            return Ok(());
        }
        if layer.attached {
            // HEAD already reserves it. After a commit that died, nothing else would release it.
            if !pending && !is_committing(layer)? {
                self.repo.git(["update-ref", "--no-deref", "HEAD", &layer.head]).layer(layer).run()?;
                self.layers[at].attached = false;
            }
            return Ok(());
        }
        if exists(&join(&layer.admin, "BISECT_LOG"))? == pending { Ok(()) } else { mark_reserved(layer, pending) }
    }

    /// The same layer, active in other worktrees.
    fn twins(&self, at: usize) -> impl Iterator<Item = usize> {
        (0..self.layers.len()).filter(move |other| *other != at && self.layers[*other].name == self.layers[at].name)
    }

    /// Whether a new layer can have this name.
    pub fn refuse_taken_name(&self, name: &str) -> Result<()> {
        // Git makes the branch, but `git layer on` cannot make the context of a layer with this name, nor of one such as a/@.
        if name.rsplit('/').next() == Some("@") {
            return fail(format!("A layer cannot be named {name}. Use another name in the place of @."));
        }
        if self.tips.contains_key(name) {
            return fail(format!("Layer {name} already exists."));
        }
        self.refuse_mixed_up(name)?;
        if let Some(remotes) = self.remotes.get(name) {
            return fail(format!("Layer {name} already exists on {}; use git layer on {name}.", remotes.join(", ")));
        }
        Ok(())
    }

    /// Git itself does not notice when one of the two branches is only in `packed-refs`, and the new one takes its place.
    fn refuse_mixed_up(&self, name: &str) -> Result<()> {
        match self.tips.keys().find(|other| mixed_up(other, name)) {
            Some(other) => fail(format!(
                "Layer {other} already exists, and {name} has different capitals. On Windows, Git would mix the two. Use the same capitals, or another name."
            )),
            None => Ok(()),
        }
    }

    pub fn create(&self, given: Option<&str>) -> Result<String> {
        let name = layer_name(given)?;
        self.refuse_taken_name(&name)?;
        let tree = self.repo.git(["mktree"]).run()?.line();
        let commit = self.repo.git(["commit-tree", &tree]).input(format!("Initialize Layer {name}\n")).run()?.line();
        self.repo.git(["branch", "--no-track", &format!("layer/{name}"), &commit]).run()?;
        Ok(commit)
    }

    /// The version of a layer of this repository.
    pub fn version(&self, given: Option<&str>) -> Result<Option<String>> {
        version_at(&self.repo, &self.tip(&layer_name(given)?)?)
    }

    /// The layers of this repository, with their last commits.
    pub fn layers(&self) -> Vec<(&String, &String)> {
        self.tips.iter().collect()
    }

    /// The last commit of a layer.
    pub fn tip(&self, name: &str) -> Result<String> {
        match (self.tips.get(name), self.remotes.get(name)) {
            (Some(tip), _) => Ok(tip.clone()),
            (None, Some(remotes)) => fail(format!("Layer {name} is only on {}. To bring it: git layer on {name}", remotes.join(", "))),
            (None, None) => fail(unknown(name)),
        }
    }

    /// Gives a version to the layer, in a commit with nothing else: what is pending in the layer stays pending. The answer is the
    /// version that it had.
    pub fn set_version(&mut self, given: Option<&str>, version: &str) -> Result<Option<String>> {
        let name = layer_name(given)?;
        if !is_version(version) {
            return fail("A version has only letters, numbers and . - + _, as in 1.0.0, and starts with a letter or a number. Nothing was changed.");
        }
        let tip = self.tip(&name)?;
        let old = version_at(&self.repo, &tip)?;
        if old.as_deref() == Some(version) {
            return Ok(old);
        }
        if let Some(folder) = self.selected_in(&name) {
            let git = format!("git -C {}", quote(folder));
            return fail(format!(
                "layer/{name} is selected as a branch in {folder}, so its version is changed there, with regular Git:\n  {git} config --file {ABOUT} layer.version {version}\n  {git} add {ABOUT}\n  {git} commit -m \"Version {version}\""
            ));
        }
        self.refuse_unmovable(&name)?;
        let active = self.active(&name);
        if let Some(at) = active {
            self.require_current(at)?;
        }
        let commit = self.commit_version(&name, &tip, version)?;
        self.go_to(&name, &tip, &commit, "git layer version")?;
        if let Some(at) = active {
            // From here on, it is a layer whose branch moved, and `on` finishes the work if this does not.
            let step = self.advance(at, &commit)?;
            self.finish(at)?;
            if !matches!(step, Step::Done) {
                return fail(format!("The branch has version {version}. Run git layer on {name} to take the layer to it."));
            }
            self.refresh(at)?;
        }
        Ok(old)
    }

    /// The folder where the branch of this layer is selected, as any other branch.
    pub fn selected_in(&self, name: &str) -> Option<&String> {
        if self.branch == format!("layer/{name}") { Some(&self.repo.root) } else { self.selected_at(name) }
    }

    /// Fails when the branch of this layer cannot go to another commit now, because somebody is working on it.
    pub fn refuse_unmovable(&self, name: &str) -> Result<()> {
        if let Some(folder) = self.selected_in(name) {
            return fail(format!("layer/{name} is selected as a branch in {folder}. Nothing was changed. Select another branch there, and run this again."));
        }
        if let Some(folder) = self.elsewhere.get(name) {
            // It can come back, as with a portable drive, and its files would seem to undo what the branch received.
            return fail(format!(
                "layer/{name} is selected as a branch in {folder}, which is not there now. Nothing was changed. If that folder will not come back: git worktree remove {}",
                quote(folder)
            ));
        }
        if let Some(folder) = self.rebased_in(name)? {
            return fail(format!(
                "layer/{name} is in the middle of a rebase in {folder}. Nothing was changed. Finish it there, with git rebase --continue or git rebase --abort, and run this again."
            ));
        }
        for layer in self.layers.iter().filter(|layer| layer.name == name) {
            if is_committing(layer)? {
                return fail(format!("Layer {name} is being committed. Finish that commit first: its editor may still be open."));
            }
        }
        if self.is_on(name) {
            let at = self.require_active(name, false)?;
            if !self.layers[at].files.conflicts.is_empty() {
                return fail(unresolved(&self.layers[at]));
            }
        }
        Ok(())
    }

    /// The folder with a rebase that will move the branch of this layer when it ends. To Git, no branch is selected there.
    fn rebased_in(&self, name: &str) -> Result<Option<String>> {
        let branch = format!("refs/heads/layer/{name}");
        let (main, others) = (&self.repo.common_dir, join(&self.repo.common_dir, "worktrees"));
        let folders = files::subfolders(&others)?.into_iter().map(|folder| join(&others, &folder));
        for admin in std::iter::once(main.clone()).chain(folders) {
            for list in ["rebase-merge/head-name", "rebase-apply/head-name", "rebase-merge/update-refs"] {
                if files::read_text(&join(&admin, list))?.is_some_and(|text| text.lines().any(|line| line == branch)) {
                    let link = files::read_text(&join(&admin, "gitdir"))?.map(|link| absolute(&admin, link.trim_end()));
                    let place = link.unwrap_or(admin);
                    return Ok(Some(place.strip_suffix("/.git").unwrap_or(&place).to_owned()));
                }
            }
        }
        Ok(None)
    }

    /// Whether the layer is on in this folder.
    pub fn is_on(&self, name: &str) -> bool {
        self.active(name).is_some()
    }

    /// The files of this layer with something that is not committed.
    pub fn pending(&self, name: &str) -> Result<Vec<String>> {
        self.active(name).map_or(Ok(Vec::new()), |at| Ok(self.changes(at)?.paths()))
    }

    /// Takes the branch of a layer from one commit to the other. The files are where they were until `on`.
    pub fn go_to(&mut self, name: &str, from: &str, to: &str, why: &str) -> Result<()> {
        for at in 0..self.layers.len() {
            if self.layers[at].name != name {
                continue;
            }
            if is_committing(&self.layers[at])? {
                return fail(format!("Layer {name} is being committed. Nothing was changed. Finish that commit, and run this again."));
            }
            if self.layers[at].attached {
                // A commit that died left HEAD at the branch, and it would go with it, without the files.
                let head = self.layers[at].head.clone();
                mark_reserved(&self.layers[at], true)?;
                self.repo.git(["update-ref", "--no-deref", "HEAD", &head]).layer(&self.layers[at]).run()?;
                self.stay_at(at, &head)?;
            }
        }
        self.repo.git(["update-ref", "-m", why, &format!("refs/heads/layer/{name}"), to, from]).run()?;
        self.tips.insert(name.to_owned(), to.to_owned());
        Ok(())
    }

    /// The files of this commit with another version. Git itself changes the file, so what else the author wrote in it stays.
    fn commit_version(&self, name: &str, tip: &str, version: &str) -> Result<String> {
        let own = about_entry(&self.repo, tip)?;
        let mut mode = "100644";
        let mut content = Vec::new();
        if let Some(own) = &own {
            if !own.starts_with("100") {
                return fail(format!("In layer {name}, {ABOUT} is not a file, and that is where a version is written. Nothing was changed."));
            }
            mode = own.split(' ').next().unwrap_or(mode);
            content = self.repo.git(["cat-file", "blob", &format!("{tip}:{ABOUT}")]).run()?.bytes;
        }
        let file = join(&self.repo.common_dir, &format!("gitlayer-version-{}", std::process::id()));
        files::write(&file, content)?;
        let written = self.repo.git(["config", "--file", &file, "--replace-all", "layer.version", version]).attempt();
        let content = files::read(&file);
        files::remove(&file)?;
        let (written, content) = (written?, content?.unwrap_or_default());
        if !written.ok() {
            return fail(format!(
                "{}\nGit does not understand the {ABOUT} of layer {name}. Nothing was changed. To correct it, select the branch: git switch layer/{name}",
                written.err
            ));
        }
        let tree = with_about(&self.repo, tip, Some(format!("{mode} blob {}\t{ABOUT}", self.keep(content)?)))?;
        Ok(self.repo.git(["commit-tree", &tree, "-p", tip]).input(format!("Version {version}\n")).run()?.line())
    }

    pub fn on(&mut self, given: Option<&str>) -> Result<OnResult> {
        let name = layer_name(given)?;
        self.turn_on(&name).map_err(|Error(message)| {
            // Edits of an older update, that this one did not get to give back.
            let waiting = if self.stashed && !message.contains("in git stash") { self.explain_aside(&name).ok().flatten() } else { None };
            match waiting {
                Some(note) => Error(format!("{message}\n{note}")),
                None => Error(message),
            }
        })
    }

    /// Where the edits that an unfinished update put aside are.
    fn explain_aside(&self, name: &str) -> Result<Option<String>> {
        Ok(self.stash()?.iter().position(|entry| self.is_aside(entry, name)).map(|position| {
            format!(
                "Edits of yours to {name}, from an update that did not finish, are in git stash. Run git layer on {name} to put them back.\n  To see them: git stash show -p \"stash@{{{position}}}\"\n  If you no longer want them: git stash drop \"stash@{{{position}}}\""
            )
        }))
    }

    fn turn_on(&mut self, name: &str) -> Result<OnResult> {
        let name = name.to_owned();
        if self.branch == format!("layer/{name}") {
            return fail(format!("layer/{name} is the current branch; switch to another one before activating it as a layer."));
        }
        // An update that died may have left the edits in the stash and no other sign.
        let waiting = self.stashed && self.aside(&name)?.is_some();
        if let Some(at) = self.active(&name) {
            let interrupted = self.busy(at)?;
            let activating = interrupted && !self.updating(at)?;
            if activating {
                self.materialize(at)?;
            } else if interrupted {
                let task = self.task(at)?;
                self.begin(at, &task)?;
                if let [old, tip, _] = task.split(' ').collect::<Vec<_>>()[..]
                    && exists(&self.state_file(at, "layer-index"))?
                {
                    self.go_back(at, old, tip)?;
                }
                self.give_way(at)?;
            }
            let mut copy = false;
            if self.outdated(at) {
                // An edit that is only in the index, because its file was hidden, can go back to the disk before the update. The
                // other hidden files stay so: a file of the user equal to one of them would leave with it.
                let staged: Vec<String> = self.staged_hidden(at)?.into_keys().collect();
                self.retry(at, &staged)?;
                copy = self.update(at)?;
            }
            let at = self.require_active(&name, true)?;
            if !activating {
                self.retry_hidden(at)?;
            }
            if interrupted || waiting {
                copy |= self.put_back(at, None)?;
            }
            self.watch_switches()?;
            return self.finished(at, copy);
        }
        if !self.tips.contains_key(&name) {
            let remote = match self.remotes.get(&name).map(Vec::as_slice) {
                None | Some([]) => return fail(unknown(&name)),
                Some([only]) => only.clone(),
                Some(several) => {
                    return fail(format!("Layer {name} exists on {}; choose one with git branch layer/{name} <remote>/layer/{name}.", several.join(", ")));
                }
            };
            self.refuse_mixed_up(&name)?;
            self.repo.git(["branch", "--track", &format!("layer/{name}"), &format!("{remote}/layer/{name}")]).run()?;
            let tip = self.repo.git(["rev-parse", &format!("refs/heads/layer/{name}")]).run()?.line();
            self.tips.insert(name.clone(), tip);
        }
        let at = self.activate(&name)?;
        let copy = waiting && self.put_back(at, None)?;
        self.finished(at, copy)
    }

    /// Looks for the entry only at the end: its position changes when something else enters the stash.
    fn finished(&self, at: usize, saved: bool) -> Result<OnResult> {
        let layer = &self.layers[at];
        let entries = if self.putting { self.stash()? } else { Vec::new() };
        Ok(OnResult {
            name: layer.name.clone(),
            hidden: layer.files.hidden.len(),
            conflicts: self.conflicts(at),
            saved,
            waiting: entries.iter().position(|entry| self.is_aside(entry, &layer.name)).map(|at| format!("stash@{{{at}}}")),
            unwatched: self.unwatched.clone(),
        })
    }

    fn activate(&mut self, name: &str) -> Result<usize> {
        let layers = join(&self.repo.git_dir, "layers");
        let stub = join(&layers, name);
        files::create_folder(stub.rsplit_once('/').map_or(layers.as_str(), |(parent, _)| parent))?;
        let reason = format!("Active layer; use git layer off {name}");
        let branch = format!("refs/heads/layer/{name}");
        self.repo.git(["worktree", "add", "-q", "-f", "-f", "--detach", "--no-checkout", "--lock", "--reason", &reason, &stub, &branch]).run()?;
        let Some(admin) = context_of(&stub)? else { return fail(format!("Git did not create the context of layer {name}.")) };
        let head = self.tips.get(name).cloned().unwrap_or_default();
        self.layers.push(ActiveLayer { name: name.to_owned(), stub, admin, head, attached: false, here: true, files: Files::default(), index: None });
        let at = self.layers.len() - 1;
        self.materialize(at)?;
        self.watch_switches()?;
        Ok(at)
    }

    /// Writes the files without ever overwriting: the selected branch comes first, then the layer activated first.
    fn materialize(&mut self, at: usize) -> Result<()> {
        let resumed = exists(&self.state_file(at, "layer-busy"))?;
        self.begin(at, "")?;
        files::remove(&self.state_file(at, "info/sparse-checkout"))?;
        // In a copy until the paths that are not the layer's are hidden. Interrupted before that, `off` would delete them.
        let index = self.state_file(at, "index");
        let copy = self.index_copy(at);
        self.layers[at].index = Some(copy.clone());
        let layer = &self.layers[at];
        let (listed, read) = both(
            || self.repo.git(["ls-tree", "-r", "--name-only", "-z", "HEAD"]).layer(layer).run(),
            || self.repo.git(["read-tree", "HEAD"]).layer(layer).run(),
        );
        read?;
        let mut visible = match listed?.names() {
            Ok(names) => names,
            Err(Error(message)) => {
                if !resumed {
                    // Nothing is on disk yet, and `off` could not take out a file that cannot be there.
                    self.finish(at)?;
                    self.forget(at)?;
                }
                return fail(format!("{message} Nothing was changed."));
            }
        };
        let about: Vec<String> = visible.iter().position(|file| file == ABOUT).map(|at| visible.remove(at)).into_iter().collect();
        let others = self.others(at);
        let blocked = PathSet::new(&blocked_folders(&self.repo, &visible)?);
        let (taken, free): (Vec<String>, Vec<String>) =
            visible.iter().cloned().partition(|file| self.main.conflicts(file) || others.conflicts(file) || blocked.conflicts(file));
        let present = self.present(&free)?;
        self.layers[at].files = Files { visible, ..Files::default() };
        // What is already on disk is the user's until it is compared. With a rule, Git would replace it without asking.
        self.hide(at, &[taken, present.clone(), about].concat())?;
        files::take_place(&copy, &index)?;
        self.layers[at].index = None;
        self.keep_stamp(at)?;
        // The rules go in before the files: an interruption does not expose them to the regular `git add .`.
        self.sync_exclude()?;
        self.writing(at)?;
        let result = self.repo.git_with(&["checkout.workers=8"], ["checkout-index", "-a", "-u"]).layer(&self.layers[at]).attempt()?;
        if !result.ok() {
            // Something got in the way an instant ago.
            self.refresh_index(at)?;
            let different = self.repo.git(["diff-files", "--name-only", "-z"]).layer(&self.layers[at]).run()?.list();
            for file in &different {
                if !exists(&self.on_disk(file))? {
                    let name = &self.layers[at].name;
                    return fail(format!("{}\nActivation did not finish; run git layer on {name} again or use git layer off {name}.", explained(&result.err)));
                }
            }
            self.hide(at, &different)?;
            self.sync_exclude()?;
        }
        let same = self.same_content(at, &present)?;
        let mut partial = Vec::new();
        if resumed {
            let equal: HashSet<&String> = same.iter().collect();
            let different: Vec<String> = present.into_iter().filter(|file| !equal.contains(file)).collect();
            let kept: HashSet<String> = self.drop_partial(at, "HEAD", &different)?.into_iter().collect();
            partial = different.into_iter().filter(|file| !kept.contains(file)).collect();
        }
        self.bring_back(at, &partial, &same)?;
        if resumed {
            // `status` reserves the branch when it finds edits in an interrupted layer.
            self.refresh(at)?;
        }
        self.wrote(at)?;
        self.seen(at)?;
        self.finish(at)
    }

    /// Compares the files with the index. Without it, Git takes every file just written for a different one.
    fn refresh_index(&self, at: usize) -> Result<()> {
        for _ in 0..20 {
            if self.repo.git(["update-index", "-q", "--unmerged", "--refresh"]).layer(&self.layers[at]).attempt()?.ok() {
                return Ok(());
            }
            // Another Git command, such as a status, has the index for an instant.
            std::thread::sleep(Duration::from_millis(100));
        }
        let name = &self.layers[at].name;
        fail(format!("Another Git command is using layer {name}. When it ends, run git layer on {name} again."))
    }

    /// Files of the user in this folder that Git does not show only because a layer has the same paths in another worktree: the
    /// rules are shared by all of them.
    pub fn unseen(&self) -> Result<Vec<String>> {
        let (here, there): (Vec<&ActiveLayer>, Vec<&ActiveLayer>) = self.layers.iter().partition(|layer| layer.here);
        if there.is_empty() {
            return Ok(Vec::new());
        }
        let own = PathSet::new(here.iter().flat_map(|layer| layer.files.visible.iter().chain(&layer.files.hidden)));
        let paths: BTreeSet<&String> = there.iter().flat_map(|layer| &layer.files.visible).collect();
        let free: Vec<String> = paths.into_iter().filter(|file| !own.conflicts(file) && !self.main.conflicts(file)).cloned().collect();
        let mut free = self.present(&free)?;
        free.retain(|file| look(&self.on_disk(file)).is_ok_and(|found| found.is_some_and(|found| !found.is_dir())));
        if free.is_empty() {
            return Ok(free);
        }
        // A `.gitignore` of the project can ignore the file too, and then the user does not expect to see it.
        let answer = self.repo.git(["check-ignore", "-v", "-z", "--stdin"]).input(joined(&free)).attempt_with_patterns()?.list();
        let ours = |[from, _, pattern, file]: &&[String; 4]| from.ends_with("info/exclude") && fold(pattern) == fold(&rule(file));
        // <file of the rule> <line> <rule> <path>, each with its own end.
        Ok(answer.as_chunks::<4>().0.iter().filter(ours).map(|[.., file]| file.clone()).collect())
    }

    /// Of these files in conflict, the ones that only have the update's version on disk. Git cannot mark both in an image, nor in
    /// a text in UTF-16.
    pub fn unmarked(&self, name: &str, conflicts: &[Conflict]) -> Result<Vec<String>> {
        let there: Vec<&Conflict> = conflicts.iter().filter(|item| item.update.is_some() && !item.taken && !item.missing).collect();
        let Some(at) = self.active(name).filter(|_| !there.is_empty()) else { return Ok(Vec::new()) };
        // One name per line. When Git does not answer for all of them, nobody knows which ones they are.
        let names: String = there.iter().flat_map(|item| [item.path.as_str(), "\n"]).collect();
        let contents = self.repo.git(["hash-object", "--stdin-paths"]).layer(&self.layers[at]).input(names).attempt()?;
        let contents: Vec<Option<String>> = contents.text().lines().map(|line| Some(line.to_owned())).collect();
        if contents.len() != there.len() {
            return Ok(Vec::new());
        }
        Ok(there.into_iter().zip(contents).filter(|(item, content)| item.update == *content).map(|(item, _)| item.path.clone()).collect())
    }

    /// Files of this layer that Git shows to the project anyway.
    pub fn overruled_in(&self, name: &str) -> Result<Vec<String>> {
        self.active(name).map_or(Ok(Vec::new()), |at| self.overruled(&self.layers[at].files.visible))
    }

    /// The ones of these files of a layer that Git shows to the project: a `!` rule of a `.gitignore` is stronger than the rules
    /// of GitLayer.
    fn overruled(&self, files: &[String]) -> Result<Vec<String>> {
        // Most projects have no such rule, or only for other names, and do not need the question to Git.
        let mut asked = BTreeSet::new();
        for folder in files::all_folders(files).into_iter().map(|folder| format!("{folder}/")).chain([String::new()]) {
            let Ok(Some(text)) = files::read_text(&self.on_disk(&format!("{folder}.gitignore"))) else { continue };
            for shown in text.trim_start_matches('\u{feff}').lines().filter_map(|line| line.strip_prefix('!')) {
                let name = fold(shown.trim_end().trim_end_matches('/').rsplit('/').next().unwrap_or_default()).into_owned();
                let many = name.contains(['*', '?', '[', '\\']);
                let inside = files.iter().filter(|file| file.starts_with(&folder));
                asked.extend(inside.filter(|file| many || fold(file).split('/').any(|part| part == name)).cloned());
            }
        }
        let asked = self.present(&asked.into_iter().collect::<Vec<_>>())?;
        if asked.is_empty() {
            return Ok(asked);
        }
        // This command takes the paths as they are, and refuses to be told so. 1: none of them is ignored.
        let answer = self.repo.git(["check-ignore", "-z", "--stdin"]).input(joined(&asked)).attempt_with_patterns()?;
        let ignored: HashSet<String> = answer.list().into_iter().collect();
        Ok(if answer.code > 1 { Vec::new() } else { asked.into_iter().filter(|file| !ignored.contains(file)).collect() })
    }

    /// Paths of the other layers in this folder.
    fn others(&self, at: usize) -> PathSet {
        let mut taken = PathSet::default();
        for (other, layer) in self.layers.iter().enumerate() {
            if other != at && layer.here {
                taken.add(layer.files.owned());
            }
        }
        taken
    }

    /// Which of these paths have something on disk.
    fn present(&self, files: &[String]) -> Result<Vec<String>> {
        let mut folders = HashMap::new();
        let mut found = Vec::new();
        for file in files {
            if let Some((folder, _)) = file.rsplit_once('/') {
                // Most of the time the layer's folders are not there, and that answers for all of their files.
                let there = match folders.get(folder) {
                    Some(there) => *there,
                    None => {
                        let there = exists(&self.on_disk(folder))?;
                        folders.insert(folder, there);
                        there
                    }
                };
                if !there {
                    continue;
                }
            }
            if exists(&self.on_disk(file))? {
                found.push(file.clone());
            }
        }
        Ok(found)
    }

    /// Hides the files whose place the selected branch or another layer took while this one was interrupted.
    fn give_way(&mut self, at: usize) -> Result<()> {
        let others = self.others(at);
        let held = &self.layers[at].files;
        let pending: HashSet<&str> = held.conflicts.iter().map(|item| item.path.as_str()).collect();
        let theirs = |file: &&String| !pending.contains(file.as_str()) && (self.main.conflicts(file) || others.conflicts(file));
        let taken: Vec<String> = held.visible.iter().filter(theirs).cloned().collect();
        self.hide(at, &taken)
    }

    /// Fails when Git gives the place of one of these files of the layer to the project at this moment, with a switch or a
    /// merge. Git has the index locked while it writes them. `next`: what the user can do then.
    fn same_project<'a>(&self, wanted: impl IntoIterator<Item = &'a String>, next: &str) -> Result<()> {
        let lock = join(&self.repo.git_dir, "index.lock");
        // The hooks of a commit of the project run with its index locked.
        let mut tries = if std::env::var_os("GIT_INDEX_FILE").is_some() { 0 } else { 40 };
        while tries > 0 && exists(&lock)? {
            tries -= 1;
            if tries == 0 {
                return fail(format!(
                    "Another Git command is working in the project. Wait for it to end. {next}\nIf there is none, one that was interrupted left this file, and you can delete it: {lock}"
                ));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let now = project_stamps(&self.repo)?;
        if now == self.project {
            return Ok(());
        }
        if now[0] == self.project[0] {
            std::thread::sleep(Duration::from_millis(50));
        }
        if project_stamps(&self.repo)?[0] != self.project[0] {
            return fail(format!("The project has just changed to another branch or commit. {next}"));
        }
        // A merge does not change `HEAD`, and with another way of storing the branches nothing does.
        let tracked = PathSet::new(&read_tracked(&self.repo)?);
        let wanted: BTreeSet<&String> = wanted.into_iter().collect();
        let taken: Vec<String> = wanted.into_iter().filter(|file| tracked.conflicts(file) && !self.main.conflicts(file)).cloned().collect();
        if taken.is_empty() { Ok(()) } else { fail(format!("The project has just received files that are also the layer's: {}. {next}", preview(&taken))) }
    }

    fn retry_hidden(&mut self, at: usize) -> Result<Vec<String>> {
        let hidden = self.layers[at].files.hidden.clone();
        self.retry(at, &hidden)
    }

    /// Brings back the hidden files, of these, whose path is free, or whose place has a file with the same content.
    fn retry(&mut self, at: usize, hidden: &[String]) -> Result<Vec<String>> {
        if hidden.is_empty() {
            return Ok(Vec::new());
        }
        let others = self.others(at);
        let blocked = PathSet::new(&blocked_folders(&self.repo, hidden)?);
        let free: Vec<String> =
            hidden.iter().filter(|file| !self.main.conflicts(file) && !others.conflicts(file) && !blocked.conflicts(file)).cloned().collect();
        let present = self.present(&free)?;
        let taken: HashSet<&String> = present.iter().collect();
        let absent: Vec<String> = free.iter().filter(|file| !taken.contains(file)).cloned().collect();
        let same = self.same_content(at, &present)?;
        self.bring_back(at, &absent, &same)?;
        Ok([absent, same].concat())
    }

    /// Stops hiding files: the `absent` ones are written, and the `same` ones are on disk as the layer has them.
    fn bring_back(&mut self, at: usize, absent: &[String], same: &[String]) -> Result<()> {
        let files = [absent, same].concat();
        if files.is_empty() {
            return Ok(());
        }
        self.show(at, &files)?;
        self.sync_exclude()?;
        if !absent.is_empty() {
            let written = self.repo.git(["checkout-index", "-u", "-z", "--stdin"]).layer(&self.layers[at]).input(joined(absent)).attempt()?;
            if !written.ok() {
                // What Git could not write would look like something the user deleted.
                let there: HashSet<String> = self.present(absent)?.into_iter().collect();
                let missing: Vec<String> = absent.iter().filter(|file| !there.contains(*file)).cloned().collect();
                self.hide(at, &missing)?;
                self.sync_exclude()?;
                return fail(explained(&written.err));
            }
        }
        if !same.is_empty() {
            self.refresh_index(at)?;
        }
        Ok(())
    }

    /// Which of these hidden files are on disk as the layer has them. Git compares them, in a copy of the index where they
    /// are not hidden.
    fn same_content(&mut self, at: usize, files: &[String]) -> Result<Vec<String>> {
        if files.is_empty() {
            return Ok(Vec::new());
        }
        let different = self.on_a_copy(at, false, |core| {
            let layer = &core.layers[at];
            core.repo.git(["update-index", "--no-skip-worktree", "-z", "--stdin"]).layer(layer).input(joined(files)).run()?;
            Ok(core.repo.git(["ls-files", "-m", "-z"]).layer(layer).run()?.list())
        })?;
        let mut different: HashSet<String> = different.into_iter().collect();
        for file in files {
            if different.contains(file) && self.is_module(at, file)? {
                different.remove(file);
            }
        }
        let equal: Vec<String> = files.iter().filter(|file| !different.contains(*file)).cloned().collect();
        let filtered = if equal.is_empty() { HashSet::new() } else { self.filtered(at, &equal)? };
        let mut same = Vec::new();
        for file in &equal {
            let place = self.on_disk(file);
            // What the filter keeps out of Git exists only on disk, and `off` would delete it.
            if filtered.contains(file) && files::written(&place)?.is_some() && !self.as_written(at, file)? {
                continue;
            }
            // To Git, any folder that is not a repository is equal to a submodule. With something inside, it is the user's.
            let folder = look(&place)?.is_some_and(|found| found.is_dir());
            if !folder || exists(&join(&place, ".git"))? || files::is_empty(&place)? {
                same.push(file.clone());
            }
        }
        Ok(same)
    }

    /// The folder has a submodule that Git put there, at any commit. No command of a layer changes or deletes it, so it stays
    /// when the layer leaves, and it is still the layer's when it comes back.
    fn is_module(&self, at: usize, file: &str) -> Result<bool> {
        let place = self.on_disk(file);
        let link = join(&place, ".git");
        if files::written(&link)?.is_none() {
            return Ok(false);
        }
        let text = files::read_text(&link)?.unwrap_or_default();
        let target = text.trim().strip_prefix("gitdir: ").and_then(|path| files::inside(&self.repo.git_dir, &absolute(&place, path)));
        Ok(target.is_some_and(|path| path.starts_with("modules/"))
            && self.repo.git(["ls-files", "-s", "--", file]).layer(&self.layers[at]).run()?.line().starts_with("160000 "))
    }

    /// The file on disk is, byte by byte, what Git writes for the one in the index.
    fn as_written(&self, at: usize, file: &str) -> Result<bool> {
        let place = self.on_disk(file);
        if files::written(&place)?.is_none() {
            return Ok(false);
        }
        let whole = self.repo.git(["cat-file", "--filters", &format!(":{file}")]).layer(&self.layers[at]).attempt()?;
        Ok(whole.ok() && files::read(&place)?.is_some_and(|content| content == whole.bytes))
    }

    fn index_copy(&self, at: usize) -> String {
        self.state_file(at, &format!("layer-index-{}", std::process::id()))
    }

    /// Git works on a copy of the layer's index. With `keep`, the copy takes the place of the index in one step at the end:
    /// an interruption leaves everything as it was.
    fn on_a_copy<T>(&mut self, at: usize, keep: bool, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let Some(done) = self.try_on_a_copy(at, keep, work)? else {
            return fail(format!("Another command changed layer {} at the same time. Nothing was changed; run this again.", self.layers[at].name));
        };
        Ok(done)
    }

    /// The same, with no answer when another command changed the index meanwhile.
    fn try_on_a_copy<T>(&mut self, at: usize, keep: bool, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<Option<T>> {
        let index = self.state_file(at, "index");
        let copy = self.index_copy(at);
        self.refuse_busy(at)?;
        let before = files::duplicate(&index, &copy)?;
        self.layers[at].index = Some(copy.clone());
        let result = work(self);
        self.layers[at].index = None;
        if result.is_err() {
            files::remove(&copy)?;
            // Without its context, Git only says that there is no repository.
            self.refuse_busy(at)?;
            return result.map(Some);
        }
        let changed = keep && files::read(&copy)?.is_some_and(|after| after != before);
        let arrived = if changed { self.replace_index(at, &copy, &before) } else { Ok(true) };
        files::remove(&copy)?;
        if arrived? { result.map(Some) } else { Ok(None) }
    }

    /// Another command that turns the layer off or updates it started after this one.
    fn refuse_busy(&self, at: usize) -> Result<()> {
        if !self.busy(at)? || self.started.contains(&self.state_file(at, "layer-busy")) {
            return Ok(());
        }
        fail(format!("Another command is changing layer {}. Nothing was changed; run this again when it ends.", self.layers[at].name))
    }

    /// Puts the copy in the place of the index, if it still is what it was `before`. A commit with `-a` or with paths has the
    /// index locked from the start to the end, and then replaces it with its own.
    fn replace_index(&self, at: usize, copy: &str, before: &[u8]) -> Result<bool> {
        let (index, lock) = (self.state_file(at, "index"), self.state_file(at, "index.lock"));
        self.refuse_busy(at)?;
        let Some(_held) = files::hold(&lock)? else {
            return fail(format!(
                "Another Git command is working in layer {}, such as a commit that waits for its message. Nothing was changed; when it ends, run this again.\nIf there is none, one that was interrupted left this file, and you can delete it: {lock}",
                self.layers[at].name
            ));
        };
        self.refuse_busy(at)?;
        if files::read(&index)?.is_none_or(|now| now != before) {
            return Ok(false);
        }
        files::take_place(copy, &index)?;
        Ok(true)
    }

    /// After a switch made by regular Git: hides what the new branch has, brings back what it does not, and reports.
    pub fn after_switch(&mut self) -> Result<Vec<SwitchReport>> {
        for at in 0..self.layers.len() {
            if !self.layers[at].here || self.busy(at)? {
                continue;
            }
            let back = self.retry_hidden(at)?;
            if !back.is_empty() {
                let name = self.layers[at].name.clone();
                self.reports.push(SwitchReport { name, branch: self.branch.clone(), selected: false, hidden: vec![], unfinished: vec![], back });
            }
        }
        if self.layers.is_empty() {
            self.watch_switches()?;
        }
        Ok(std::mem::take(&mut self.reports))
    }

    /// The branch moved (fetch, another folder): the files go to the new commit, with the edits. The answer is whether a copy of
    /// them stayed in `edits_of`.
    fn update(&mut self, at: usize) -> Result<bool> {
        let name = self.layers[at].name.clone();
        let Some(tip) = self.tips.get(&name).cloned() else { return fail(self.deleted(at)) };
        let step = self.advance(at, &tip)?;
        self.finish(at)?;
        if matches!(step, Step::Done) {
            self.refresh(at)?;
            return Ok(false);
        }
        if !self.layers[at].files.conflicts.is_empty() {
            return fail(unresolved(&self.layers[at]));
        }
        // The new commit may have a name that this system does not accept. Found out later, the files would be gone.
        self.repo.git(["ls-tree", "-r", "--name-only", "-z", &tip]).run()?.names().map_err(|Error(reason)| self.unusable(at, &reason))?;
        let readable = self.on_a_copy(at, false, |core| core.repo.git(["read-tree", &tip]).layer(&core.layers[at]).attempt())?;
        if !readable.ok() {
            return Err(self.unusable(at, &readable.err));
        }
        if let Step::Failed(message) = step {
            return fail(message);
        }
        self.refuse_unwritable(at, &tip)?;
        let changes = self.changes(at)?;
        let obstacles = self.obstacles(&changes)?;
        let only_seem = changes.staged.is_empty() && self.all_as_written(at, &changes.modified)?;
        let changed = changes.paths();
        if only_seem {
            if !changed.is_empty() {
                self.let_go(at)?;
            }
            self.start_over(at, &name)?;
            return Ok(false);
        }
        if !obstacles.is_empty() {
            return fail(format!(
                "Layer {name} has new commits, and something of yours is in the place of its files: {}. Nothing was changed. Move it to another place and run git layer on {name} again.",
                preview(&obstacles)
            ));
        }
        let hidden: HashSet<&String> = self.layers[at].files.hidden.iter().collect();
        let stuck: Vec<String> = changed.iter().filter(|file| hidden.contains(file)).cloned().collect();
        if !stuck.is_empty() {
            // Git merges only into files that are on disk.
            return fail(format!(
                "Layer {name} has new commits, and a staged change of yours is in a hidden file: {}. Nothing was changed. Switch to a branch without that path, or turn off the other layer that has it, and run git layer on {name} again.\n  To see the change: git layer diff {name} --staged\n  To give it up: git layer restore {name} --staged {}",
                preview(&stuck),
                literal_list(&stuck)
            ));
        }
        self.keep_filtered(at, &changed)?;
        self.update_under_edits(at, &tip)
    }

    /// The branch has a commit with a name that cannot be here. Every command asks for it until the branch goes back.
    fn unusable(&self, at: usize, reason: &str) -> Error {
        let ActiveLayer { name, head, .. } = &self.layers[at];
        let back = if self.selected_in(name).is_some() {
            String::new()
        } else {
            format!("\n  To keep working with the files that you have, take the branch back to their commit: git update-ref refs/heads/layer/{name} {head}")
        };
        Error(format!("{reason}\nLayer {name} has new commits that cannot be used on this computer. Nothing was changed.{back}"))
    }

    /// To start over, Git writes every file again. With a filter that fails, as the one of Git LFS without a network, none would
    /// be left on disk until it works.
    fn refuse_unwritable(&self, at: usize, tip: &str) -> Result<()> {
        let layer = &self.layers[at];
        let ask = ["diff-tree", "-r", "--name-only", "--no-renames", "--diff-filter=d", "-z", &layer.head, tip];
        let new = self.repo.git(ask).layer(layer).run()?.list();
        for file in self.filtered(at, &new)? {
            let made = self.repo.git(["cat-file", "--filters", &format!("{tip}:{file}")]).layer(layer).attempt()?;
            if !made.ok() {
                let name = &layer.name;
                return fail(format!(
                    "{}\nLayer {name} was not updated: a filter of the project failed for {}. When that is solved, run git layer on {name} again.",
                    made.err,
                    list([&file])
                ));
            }
        }
        Ok(())
    }

    /// Files that Git takes for changed, and that nobody changed: the line endings in the commit are not the ones that the
    /// attributes ask for. No command makes them equal except a new commit.
    fn all_as_written(&self, at: usize, modified: &[FileChange]) -> Result<bool> {
        for item in modified {
            if item.status != 'M' || !self.as_written(at, &item.path)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// `git stash` does not take what only seems changed, nor a submodule at another commit, and Git would not start over with
    /// them there. The first ones are written again as they were. Anything else stays on disk, as something of the user. The
    /// answer is what is still in the way.
    fn let_go(&mut self, at: usize) -> Result<Vec<String>> {
        let rest = self.changes(at)?;
        if !rest.staged.is_empty() || rest.modified.iter().any(|item| item.status == 'U') {
            return Ok(rest.paths());
        }
        let mut kept = Vec::new();
        for FileChange { status, path } in rest.modified {
            if self.as_written(at, &path)? {
                files::remove(&self.on_disk(&path))?;
            } else if status != 'D' {
                kept.push(path);
            }
        }
        self.hide(at, &kept)?;
        Ok(Vec::new())
    }

    /// Takes every file off the disk, and writes the ones of the new commit where there is place for them.
    fn start_over(&mut self, at: usize, name: &str) -> Result<usize> {
        self.keep_filtered(at, &self.layers[at].files.visible)?;
        let time = files::written(&since(&self.layers[at]))?;
        self.take_out(at, "on")?;
        let at = self.activate(name)?;
        if let Some(time) = time {
            files::set_written(&since(&self.layers[at]), time)?;
        }
        Ok(at)
    }

    /// Git takes the files to this commit, and keeps the edits in the files that the commit does not change. When it fails
    /// halfway, everything goes back: a layer at the new commit with old files would undo the work of somebody else.
    fn advance(&mut self, at: usize, tip: &str) -> Result<Step> {
        let old = self.layers[at].head.clone();
        let name = self.layers[at].name.clone();
        let ask = ["diff-tree", "-r", "--raw", "--no-abbrev", "--no-renames", "-z", &old, tip];
        let changes = self.repo.git(ask).layer(&self.layers[at]).run()?.changes().map_err(|Error(reason)| self.unusable(at, &reason))?;
        let (about, updated): (Vec<_>, Vec<_>) = changes.as_chunks::<2>().0.iter().partition(|[_, file]| file == ABOUT);
        let updated: Vec<String> = updated.into_iter().map(|[_, file]| file.clone()).collect();
        self.begin(at, &format!("{old} {tip} update"))?;
        self.leave_links(at)?;
        // To Git, a file with the date and the size that the layer's index has is the layer's, and an absent one leaves a free
        // place. The branch can have either: it got the file from the layer, or the user deleted it there.
        let (hidden, others, links) = (PathSet::new(&self.layers[at].files.hidden), self.others(at), PathSet::new(&self.links(&updated)?));
        if updated.iter().any(|file| hidden.conflicts(file) || self.main.conflicts(file) || others.conflicts(file) || links.conflicts(file)) {
            return Ok(Step::Refused);
        }
        let about = about.first().map(|[change, _]| change.as_str());
        if about.is_some_and(|change| change.ends_with(" D")) && exists(&self.on_disk(ABOUT))? {
            // Git would delete the one of the user, if it is equal to the one of the layer.
            return Ok(Step::Refused);
        }
        // Until the end, whoever finds this copy goes back. It keeps the time of the index: with a new one, Git would not look at
        // the files that were edited in the same second.
        let (kept, copy) = (self.state_file(at, "layer-index"), self.index_copy(at));
        files::duplicate(&self.state_file(at, "index"), &copy)?;
        files::take_place(&copy, &kept)?;
        self.announce(at, &changes)?;
        self.writing(at)?;
        let visible: HashSet<String> = self.layers[at].files.visible.iter().cloned().collect();
        // Git writes what the update changes, also when it is hidden. What the index already has as in the update, it leaves alone.
        let about = about.filter(|change| !change.ends_with(" D"));
        if let Some(change) = about {
            let entry = format!("{},{},{ABOUT}", change.split(' ').nth(1).unwrap_or_default(), staged_content(change));
            let ask = ["update-index", "--add", "--cacheinfo", &entry, "--skip-worktree", "--", ABOUT];
            if !self.repo.git(ask).layer(&self.layers[at]).attempt()?.ok() {
                return self.refused(at, false);
            }
        }
        let moved = self.repo.git(["checkout", "-q", "--detach", "--no-overwrite-ignore", tip]).layer(&self.layers[at]).attempt()?;
        let mut error = explained(&moved.err);
        // A hook of the project that fails gives its code to a checkout that did everything.
        let arrived = moved.ok() || self.repo.git(["rev-parse", "HEAD"]).layer(&self.layers[at]).attempt()?.line() == tip;
        if arrived {
            self.layers[at].files = read_files(&self.repo, &self.layers[at])?;
            // Git moves on even when it cannot write or delete a file, and only complains.
            let failed = if moved.err.is_empty() { Vec::new() } else { self.unwritten(at, &old, &visible)? };
            if failed.is_empty() {
                self.stay_at(at, tip)?;
                self.sync_exclude()?;
                self.settled(at)?;
                return Ok(Step::Done);
            }
            error = format!("These files could not be replaced: {}. Close the program that has them open, or allow writing in their folder.", preview(&failed));
        } else if moved.err.contains(&format!("/{}/index.lock", self.layers[at].admin.rsplit('/').next().unwrap_or_default())) {
            // Another Git command has the index, and this one did not start.
            self.refused(at, about.is_some())?;
            return Ok(Step::Failed(error));
        } else if self.left_lock(at)? {
            self.unlock(at)?;
        } else if moved.code == 1 {
            // Git refuses before touching anything.
            return self.refused(at, about.is_some());
        }
        self.go_back(at, &old, tip)?;
        Ok(Step::Failed(format!("{error}\nLayer {name} was not updated. When that is solved, run git layer on {name} again.")))
    }

    /// Git did not touch the files. `changed`: the index already had something of the update.
    fn refused(&mut self, at: usize, changed: bool) -> Result<Step> {
        if changed {
            self.index_back(at)?;
        }
        self.sync_exclude()?;
        self.settled(at)?;
        Ok(Step::Refused)
    }

    /// Puts back the index from before the update. The copy stays until the files are as they were too.
    fn index_back(&self, at: usize) -> Result<()> {
        let copy = self.index_copy(at);
        files::duplicate(&self.state_file(at, "layer-index"), &copy)?;
        files::take_place(&copy, &self.state_file(at, "index"))
    }

    /// The files are all in one commit, and there is nothing to take back.
    fn settled(&self, at: usize) -> Result<()> {
        self.wrote(at)?;
        files::remove(&self.state_file(at, "layer-index"))
    }

    /// Somebody ended Git in the middle, and its lock of the index stayed. Other commands have it only for an instant.
    fn left_lock(&self, at: usize) -> Result<bool> {
        let lock = self.state_file(at, "index.lock");
        for _ in 0..10 {
            if !exists(&lock)? {
                return Ok(false);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Ok(true)
    }

    /// Takes the layer back to the commit where it was before an update, with the edits that are in the files.
    fn go_back(&mut self, at: usize, old: &str, tip: &str) -> Result<()> {
        self.index_back(at)?;
        self.repo.git(["update-ref", "--no-deref", "HEAD", old]).layer(&self.layers[at]).run()?;
        self.stay_at(at, old)?;
        self.layers[at].files = read_files(&self.repo, &self.layers[at])?;
        self.undo_partial(at, tip)?;
        self.sync_exclude()?;
        self.settled(at)
    }

    /// An update that stopped halfway left files deleted, or already with the new content. Git does not start over an edit, so
    /// what the user had in them is in the stash. Taken for edits, they would end in a conflict that nobody made.
    fn undo_partial(&mut self, at: usize, tip: &str) -> Result<()> {
        let layer = &self.layers[at];
        let updated = self.repo.git(["diff-tree", "-r", "--name-status", "--no-renames", "-z", &layer.head, tip]).layer(layer).run()?.list();
        let others = self.others(at);
        // <status> <path>, each with its own end.
        let mut updated: HashMap<&str, &str> = updated.as_chunks::<2>().0.iter().map(|[status, file]| (file.as_str(), status.as_str())).collect();
        updated.retain(|file, _| *file != ABOUT && !self.main.conflicts(file) && !others.conflicts(file));
        let different = self.on_a_copy(at, false, |core| {
            let layer = &core.layers[at];
            core.repo.git(["read-tree", tip]).layer(layer).run()?;
            Ok(core.repo.git(["ls-files", "-m", "-z"]).layer(layer).run()?.list())
        })?;
        let different: HashSet<String> = different.into_iter().collect();
        // What the update added goes first: it can be in the place of a file that it took away, or differ from it only in the
        // capitals. Any other content was written by the user after that.
        let mut added: Vec<String> = updated.iter().filter(|(_, status)| **status == "A").map(|(file, _)| (*file).to_owned()).collect();
        let blocked = PathSet::new(&blocked_folders(&self.repo, &added)?);
        added.retain(|file| !blocked.conflicts(file));
        let (unsure, mut added): (Vec<String>, Vec<String>) = self.present(&added)?.into_iter().partition(|file| different.contains(file));
        added.retain(|file| look(&self.on_disk(file)).is_ok_and(|found| found.is_some_and(|found| found.is_file())));
        let kept: HashSet<String> = self.drop_partial(at, tip, &unsure)?.into_iter().collect();
        for file in &added {
            files::remove(&self.on_disk(file))?;
        }
        added.extend(unsure.into_iter().filter(|file| !kept.contains(file)));
        for file in &added {
            files::remove_empty_folders(&self.repo.root, file);
        }
        // On Windows, a file that the update did not touch can have the name of an added one in other capitals.
        let removed = PathSet::new(&added);
        let mut touched: Vec<String> = self.changes(at)?.modified.into_iter().map(|item| item.path).collect();
        touched.retain(|file| updated.contains_key(file.as_str()) || removed.conflicts(file));
        let blocked = PathSet::new(&blocked_folders(&self.repo, &touched)?);
        touched.retain(|file| !blocked.conflicts(file));
        let changed = |file: &&String| updated.get(file.as_str()).is_some_and(|status| *status != "D");
        let unsure: Vec<String> = touched.iter().filter(|file| changed(file) && different.contains(*file)).cloned().collect();
        self.drop_partial(at, tip, &unsure)?;
        let mut gone = HashSet::new();
        for file in &touched {
            if !exists(&self.on_disk(file))? {
                gone.insert(file.clone());
            }
        }
        touched.retain(|file| gone.contains(file) || (changed(&file) && !different.contains(file)));
        if touched.is_empty() || self.write_files(at, &touched)? {
            return Ok(());
        }
        // Git stops at the first file whose filter fails, and the ones without a filter do not have to wait for it.
        let filters = self.filtered(at, &touched)?;
        let (filtered, plain): (Vec<String>, Vec<String>) = touched.iter().cloned().partition(|file| filters.contains(file));
        if self.write_files(at, &plain)? & self.write_files(at, &filtered)? {
            return Ok(());
        }
        // The same filter can fail for the old content too. These files stay hidden, and another `on` brings them back. What is
        // left of them on disk is in the new commit.
        let left: HashSet<String> = self.changes(at)?.modified.into_iter().map(|item| item.path).collect();
        touched.retain(|file| left.contains(file));
        for file in &touched {
            files::remove(&self.on_disk(file))?;
        }
        self.hide(at, &touched)
    }

    /// Writes these files as the layer's index has them, over what is there.
    fn write_files(&self, at: usize, files: &[String]) -> Result<bool> {
        Ok(self.repo.git(["checkout-index", "-f", "-z", "--stdin"]).layer(&self.layers[at]).input(joined(files)).attempt()?.ok())
    }

    /// Files that the update from this commit should have changed or deleted, and are still as they were.
    fn unwritten(&self, at: usize, old: &str, before: &HashSet<String>) -> Result<Vec<String>> {
        let layer = &self.layers[at];
        self.refresh_index(at)?;
        let (updated, different) = both(
            || self.repo.git(["diff-tree", "-r", "--name-status", "--no-renames", "-z", old, "HEAD"]).layer(layer).run(),
            || self.repo.git(["diff-files", "--name-only", "-z"]).layer(layer).run(),
        );
        let different: HashSet<String> = different?.list().into_iter().collect();
        // A name that changed only in its capitals is deleted and added in the same place.
        let now = PathSet::new(layer.files.owned());
        let mut failed = Vec::new();
        for [status, file] in updated?.list().as_chunks::<2>().0 {
            let left = status == "D"
                && before.contains(file)
                && !now.conflicts(file)
                && !self.main.conflicts(file)
                && look(&self.on_disk(file))?.is_some_and(|found| found.is_file());
            if left || (status != "D" && different.contains(file)) {
                failed.push(file.clone());
            }
        }
        Ok(failed)
    }

    /// The user put a link in the place of a folder of the layer. What is behind it is somewhere else, and is not the layer's
    /// to change or delete.
    fn leave_links(&mut self, at: usize) -> Result<()> {
        let visible = &self.layers[at].files.visible;
        let links = PathSet::new(&self.links(visible)?);
        let behind: Vec<String> = visible.iter().filter(|file| links.conflicts(file)).cloned().collect();
        self.hide(at, &behind)
    }

    /// Folders of these files that are links to another place.
    fn links(&self, files: &[String]) -> Result<Vec<String>> {
        let mut found = Vec::new();
        for folder in files::all_folders(files) {
            if look(&self.on_disk(folder))?.is_some_and(|found| found.is_symlink()) {
                found.push(folder.to_owned());
            }
        }
        Ok(found)
    }

    /// What is on disk where files that left the layer were: a folder, or a file that the layer does not have. Git would
    /// delete it to put the old file back.
    fn obstacles(&self, changes: &Changes) -> Result<Vec<String>> {
        let gone: Vec<String> = changes.staged.iter().chain(&changes.modified).filter(|item| item.status == 'D').map(|item| item.path.clone()).collect();
        let mut found: BTreeSet<String> = blocked_folders(&self.repo, &gone)?.into_iter().collect();
        for file in gone {
            if exists(&self.on_disk(&file))? {
                found.insert(file);
            }
        }
        Ok(found.into_iter().collect())
    }

    /// The new commit changes files the user is editing. The edits wait in a native stash, so an interruption cannot
    /// lose them, and Git merges them back.
    fn update_under_edits(&mut self, at: usize, tip: &str) -> Result<bool> {
        let name = self.layers[at].name.clone();
        self.begin(at, "update")?;
        if let Err(error) = self.same_project(&self.layers[at].files.visible, &format!("Run git layer on {name} again.")) {
            if self.aside(&name)?.is_none() {
                self.finish(at)?;
            }
            return Err(error);
        }
        let push = self.repo.git(["stash", "push", "-q", "-m", &self.aside_name(&name)]).layer(&self.layers[at]).attempt()?;
        if !push.ok() {
            // Git may have failed after putting the edits aside. When it took nothing off the disk, the entry is one too many.
            let untouched = match self.aside(&name)? {
                Some(edits) => self.still_there(at, &edits)? && self.drop_stash(&edits).is_ok(),
                None => false,
            };
            // Otherwise the marker stays, and another `on` gives them back.
            let waiting = self.aside(&name)?.is_some();
            if !waiting {
                self.finish(at)?;
            }
            if push.err.is_empty() {
                return fail(format!("The update of {name} was interrupted; run git layer on {name} again."));
            }
            let next = if waiting {
                format!(
                    "Layer {name} was not updated, and edits of yours are in git stash. Close the program that has the files open and run git layer on {name} again to put them back."
                )
            } else if untouched {
                format!(
                    "Layer {name} was not updated, and your edits are still in the files. Close the program that has them open and run git layer on {name} again."
                )
            } else {
                format!("Layer {name} was not updated.")
            };
            return fail(format!("{}\n{next}", push.err));
        }
        let edits = self.aside(&name)?;
        let stored = edits.is_some();
        let waiting = |message: &str| {
            let next = if stored {
                format!("Your edits are in git stash; run git layer on {name} again to put them back.")
            } else {
                format!("Run git layer on {name} again.")
            };
            fail(format!("{message}\n{next}"))
        };
        let failure = match self.advance(at, tip) {
            Ok(Step::Done) => None,
            // Something new is in the place of a file of the new commit.
            Ok(Step::Refused) => match self.let_go(at) {
                Ok(rest) if rest.is_empty() => {
                    if let Err(Error(message)) = self.start_over(at, &name) {
                        return waiting(&message);
                    }
                    None
                }
                Ok(rest) => Some(format!(
                    "Layer {name} has new commits, and Git could not put these changes of yours aside: {}. Nothing was changed. Undo them with git layer restore {name} --staged {} and run git layer on {name} again.",
                    preview(&rest),
                    literal_list(&rest)
                )),
                Err(Error(message)) => return waiting(&message),
            },
            Ok(Step::Failed(message)) => Some(message),
            Err(Error(message)) => return waiting(&message),
        };
        let Some(message) = failure else {
            let at = self.require_active(&name, true)?;
            return self.put_back(at, edits);
        };
        if !stored {
            self.finish(at)?;
            return fail(message);
        }
        // The layer is as it was, and the edits go back with what was staged.
        if let Some(edits) = edits
            && self.same_project(&self.layers[at].files.visible, "").is_ok()
            && !self.in_the_way(at, &edits)?
        {
            let applied = self.apply(at, &edits, true)?;
            self.layers[at].files = read_files(&self.repo, &self.layers[at])?;
            self.sync_exclude()?;
            if applied.ok() {
                self.drop_stash(&edits)?;
                self.finish(at)?;
                self.reserve(at, true)?;
                return fail(message);
            }
        }
        waiting(&message)
    }

    /// Whether the layer's files and index are still as this entry of the stash has them.
    fn still_there(&self, at: usize, edits: &str) -> Result<bool> {
        let now = self.repo.git(["stash", "create"]).layer(&self.layers[at]).attempt()?;
        if !now.ok() || now.line().is_empty() {
            return Ok(false);
        }
        // The first tree is the one of the files, and the second the one of the index.
        let trees = |entry: &str| self.repo.git(["rev-parse", &format!("{entry}^{{tree}}"), &format!("{entry}^2^{{tree}}")]).run();
        Ok(trees(&now.line())?.bytes == trees(edits)?.bytes)
    }

    /// Entries of the stash, the most recent first. The position is not asked for: %gd depends on the user's date format.
    fn stash(&self) -> Result<Vec<StashEntry>> {
        let answer = self.repo.git(["stash", "list", "-z", "--encoding=UTF-8", "--format=%H %gs"]).run()?;
        Ok(answer
            .list()
            .iter()
            .filter_map(|line| line.split_once(' '))
            .map(|(commit, subject)| StashEntry { commit: commit.to_owned(), subject: subject.to_owned() })
            .collect())
    }

    /// Name of the entry while an update is working. Every worktree shares the stash, so a linked one says which it is.
    fn aside_name(&self, name: &str) -> String {
        let own = files::relative(&self.repo.common_dir, &self.repo.git_dir);
        let place = if own.is_empty() { own } else { format!(" in {own}") };
        format!("your edits to layer/{name}{place}, waiting for the update")
    }
    fn is_aside(&self, entry: &StashEntry, name: &str) -> bool {
        entry.subject.ends_with(&format!(": {}", self.aside_name(name)))
    }

    /// The edits an unfinished update put aside.
    fn aside(&self, name: &str) -> Result<Option<String>> {
        Ok(self.stash()?.into_iter().find(|entry| self.is_aside(entry, name)).map(|entry| entry.commit))
    }

    /// Takes one entry out of the stash. Git only drops by position, and another terminal may use git stash in
    /// between: when the entry that left was another one, it goes back.
    fn drop_stash(&self, commit: &str) -> Result<()> {
        while let Some(at) = self.stash()?.iter().position(|entry| entry.commit == commit) {
            let answer = self.repo.git(["stash", "drop", &format!("stash@{{{at}}}")]).untranslated().run()?;
            // Dropped stash@{0} (<commit>)
            let answer = answer.text();
            let dropped = answer
                .split('(')
                .skip(1)
                .filter_map(|part| part.split_once(')'))
                .map(|(id, _)| id)
                .find(|id| matches!(id.len(), 40..=64) && id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')));
            let Some(dropped) = dropped.filter(|id| *id != commit) else { continue };
            let subject = self.repo.git(["log", "-1", "--format=%s", dropped]).run()?.line();
            let stored = self.repo.git(["stash", "store", "-q", "-m", &subject, dropped]).attempt()?;
            if !stored.ok() {
                return fail(format!(
                    "{}\nAn entry of your git stash left it by mistake. To bring it back: git stash store -m \"from git layer\" {dropped}",
                    stored.err
                ));
            }
        }
        Ok(())
    }

    /// Merges back the edits an update put aside. In a conflict the file gets both versions, and the answer is that a copy of
    /// the edits stays in `edits_of`. When Git cannot even try, they keep waiting.
    fn put_back(&mut self, at: usize, put: Option<String>) -> Result<bool> {
        self.putting = true;
        self.begin(at, "update")?;
        let mut copy = false;
        let name = self.layers[at].name.clone();
        let edits = if put.is_some() { put } else { self.aside(&name)? };
        if let Some(edits) = &edits
            && !self.in_the_way(at, edits)?
        {
            self.same_project(&self.layers[at].files.visible, &format!("Run git layer on {name} again."))?;
            let applied = self.apply(at, edits, false)?;
            self.layers[at].files = read_files(&self.repo, &self.layers[at])?;
            let merged = applied.ok() || !self.layers[at].files.conflicts.is_empty();
            if merged && (!applied.ok() || self.two_versions(edits)?) {
                self.repo.git(["update-ref", "--create-reflog", "-m", "your edits from before an update", &edits_of(&name), edits]).run()?;
                copy = true;
            }
            if merged {
                self.drop_stash(edits)?;
            }
        }
        self.layers[at].files = read_files(&self.repo, &self.layers[at])?;
        self.sync_exclude()?;
        self.finish(at)?;
        // The edits may never have left the files.
        self.refresh(at)?;
        Ok(copy)
    }

    /// `git stash apply` in the layer. With the index, Git refuses to merge, and the user can have asked for that in the
    /// configuration.
    fn apply(&mut self, at: usize, edits: &str, index: bool) -> Result<Output> {
        let new = self.repo.git(["diff-tree", "-r", "--raw", "--no-renames", "--diff-filter=A", "-z", &format!("{edits}^1"), edits]).run()?.list();
        self.announce(at, &new)?;
        let layer = &self.layers[at];
        let mut ask = vec!["stash", "apply", "-q", edits];
        if index {
            ask.insert(3, "--index");
        }
        let apply = || self.repo.git_with(&["stash.index=false"], &ask).layer(layer).attempt();
        let first = apply()?;
        if first.ok() {
            return Ok(first);
        }
        // Git also refuses to write over a file that only seems changed. Without it on disk, there is nothing in the way.
        let changes = self.changes(at)?;
        if changes.modified.iter().any(|item| item.status == 'U') {
            return Ok(first);
        }
        let mut absent = Vec::new();
        for item in changes.modified {
            if self.as_written(at, &item.path)? {
                files::remove(&self.on_disk(&item.path))?;
                absent.push(item.path);
            }
        }
        if absent.is_empty() {
            return Ok(first);
        }
        let second = apply()?;
        if second.ok() {
            // What the edits delete stays deleted.
            let kept = self.repo.git(["ls-tree", "-r", "--name-only", "-z", edits]).run()?.list();
            let kept: HashSet<String> = kept.into_iter().collect();
            absent.retain(|file| kept.contains(file));
        }
        let there: HashSet<String> = self.present(&absent)?.into_iter().collect();
        absent.retain(|file| !there.contains(file));
        self.write_files(at, &absent)?;
        Ok(second)
    }

    /// Some file in this entry of the stash was staged with one content and had another on disk. Git merges back only the second.
    fn two_versions(&self, edits: &str) -> Result<bool> {
        let names = |from: &str, to: &str| self.repo.git(["diff", "--name-only", "--no-renames", "-z", from, to]).run();
        let (base, index) = (format!("{edits}^1"), format!("{edits}^2"));
        let (staged, modified) = both(|| names(&base, &index), || names(&index, edits));
        let staged: HashSet<String> = staged?.list().into_iter().collect();
        Ok(modified?.list().iter().any(|file| staged.contains(file)))
    }

    /// Git does not merge over a conflict, and would replace an ignored file that the user wrote where the edits go.
    fn in_the_way(&self, at: usize, edits: &str) -> Result<bool> {
        let held = &self.layers[at].files;
        if !held.conflicts.is_empty() {
            return Ok(true);
        }
        let (visible, hidden): (HashSet<&String>, HashSet<&String>) = (held.visible.iter().collect(), held.hidden.iter().collect());
        let edited = self.repo.git(["diff", "--name-status", "--no-renames", "-z", &format!("{edits}^1"), edits]).run()?.list();
        // The update can have changed only the capitals of a name. On Windows it is the same file, and Git merges it when it
        // sees that one comes from the other.
        let renamed = |file: &String| -> Result<bool> {
            let Some(name) = held.visible.iter().find(|name| fold(name) == fold(file)) else { return Ok(false) };
            let ask = ["diff", "--name-status", "-M", "-z", &format!("{edits}^1"), &self.layers[at].head, "--", file, name];
            Ok(self.repo.git(ask).run()?.list().first().is_some_and(|status| status.starts_with('R')))
        };
        let mut places = Vec::new();
        for [status, file] in edited.as_chunks::<2>().0 {
            // Of a hidden file, only the index would get the edit.
            if hidden.contains(file) || (!visible.contains(file) && exists(&self.on_disk(file))? && (status == "A" || !renamed(file)?)) {
                return Ok(true);
            }
            places.push(file.clone());
        }
        Ok(!blocked_folders(&self.repo, &places)?.is_empty())
    }

    pub fn off(&mut self, given: Option<&str>) -> Result<()> {
        let name = layer_name(given)?;
        let active = self.active(&name);
        let updating = match active {
            Some(at) => self.updating(at)?,
            None => false,
        };
        if self.stashed
            && !updating
            && let Some(waiting) = self.explain_aside(&name)?
        {
            return fail(waiting);
        }
        let Some(at) = active else {
            return if self.tips.contains_key(&name) { Ok(()) } else { fail(format!("Layer {name} does not exist.")) };
        };
        if updating {
            return fail(format!("An update of {name} was interrupted; run git layer on {name} to finish it."));
        }
        if is_committing(&self.layers[at])? {
            return fail(format!("Layer {name} is being committed. Finish that commit first: its editor may still be open."));
        }
        // After a rename the commit is still in a layer.
        if !self.tips.contains_key(&name) && !self.tips.values().any(|tip| *tip == self.layers[at].head) {
            return fail(format!("{}\nTurning it off now would take away the last copy that is easy to find.", self.deleted(at)));
        }
        let resumed = self.busy(at)?;
        if resumed {
            self.begin(at, "")?;
            self.give_way(at)?;
        }
        let mut changes = self.changes(at)?;
        // The commit where a submodule is stays with it.
        let mut modules = Vec::new();
        for item in &changes.modified {
            if self.is_module(at, &item.path)? && !changes.staged.iter().any(|staged| staged.path == item.path) {
                modules.push(item.path.clone());
            }
        }
        changes.modified.retain(|item| !modules.contains(&item.path));
        let new: HashSet<String> = changes.staged.iter().filter(|item| item.status == 'A').map(|item| item.path.clone()).collect();
        if resumed {
            // After an interruption, missing or partial files are expected; edited content still blocks.
            let present: Vec<String> = changes.modified.into_iter().filter(|item| item.status != 'D').map(|item| item.path).collect();
            let pending = self.drop_partial(at, "HEAD", &present)?;
            if !pending.is_empty() {
                return fail(format!(
                    "An operation on {name} was interrupted and some files differ from the commit: {}. Run git layer on {name}; they will be kept.",
                    preview(&pending)
                ));
            }
            self.hide(at, &modules)?;
            return self.take_out(at, "off");
        }
        let pending = changes.paths();
        if !pending.is_empty() {
            self.reserve(at, true)?;
            if !self.layers[at].files.conflicts.is_empty() {
                return fail(unresolved(&self.layers[at]));
            }
            // Of a hidden file only the staged change is the layer's; what is on disk belongs to somebody else. And a new file has no
            // other copy: with --worktree, Git deletes it.
            let hidden: HashSet<&String> = self.layers[at].files.hidden.iter().collect();
            let staged: Vec<String> = pending.iter().filter(|file| hidden.contains(file) || new.contains(*file)).cloned().collect();
            let (options, note) = if staged.len() == pending.len() {
                ("--staged", String::new())
            } else if staged.is_empty() {
                ("--staged --worktree", String::new())
            } else {
                ("--staged --worktree", format!(" For these, only --staged: {}.", preview(&staged)))
            };
            return fail(format!(
                "Layer {name} has uncommitted changes: {}. Commit them or discard them with git layer restore {name} {options} <paths>.{note}",
                preview(&pending)
            ));
        }
        self.hide(at, &modules)?;
        self.take_out(at, "off")
    }

    /// Removes the layer's files and its context. `again` is the command that finishes the job if this one fails.
    fn take_out(&mut self, at: usize, again: &str) -> Result<()> {
        let resumed = self.busy(at)?;
        self.begin(at, "")?;
        if !resumed && let Err(error) = self.still_clean(at) {
            self.finish(at)?;
            return Err(error);
        }
        self.wrote(at)?;
        self.leave_links(at)?;
        let before = self.layers[at].files.visible.clone();
        files::create_folder(&self.state_file(at, "info"))?;
        files::write(&self.state_file(at, "info/sparse-checkout"), "!/*\n")?;
        // Git checks each file before removing it; hidden ones are not the layer's on disk and stay untouched.
        let result = self
            .repo
            .git_with(
                &["core.sparseCheckout=true", "core.sparseCheckoutCone=false", "sparse.expectFilesOutsideOfPatterns=true"],
                ["sparse-checkout", "reapply"],
            )
            .layer(&self.layers[at])
            .run()?;
        if !result.err.is_empty() {
            // Git gives up on the files it could not delete, and the next command has to try again.
            self.layers[at].files = read_files(&self.repo, &self.layers[at])?;
            let hidden: HashSet<&String> = self.layers[at].files.hidden.iter().collect();
            let left: Vec<String> = self.present(&before)?.into_iter().filter(|file| hidden.contains(file)).collect();
            let mut modules = Vec::new();
            for file in &left {
                if exists(&join(&self.on_disk(file), ".git"))? {
                    modules.push(file.clone());
                }
            }
            // A file that is still visible was saved an instant ago, and Git kept it.
            if modules.is_empty() || modules.len() < left.len() || !self.layers[at].files.visible.is_empty() {
                self.show(at, &left)?;
                let name = &self.layers[at].name;
                return fail(format!("{}\nLayer {name} was not fully deactivated; run git layer {again} {name} again.", explained(&result.err)));
            }
            // Like `git switch`, which leaves them there and only warns.
            warn(&format!("The folder of a submodule stays on disk, because it is a repository of its own: {}.", preview(&modules)));
        }
        // The rules go away before the context. An interruption must not leave a rule without its file: the user may create
        // another one there, and Git would replace it without asking.
        self.layers[at].files = Files::default();
        self.sync_exclude()?;
        self.forget(at)
    }

    /// Nobody staged or started to commit anything since this command looked. From here on, `add` and `commit` see its mark and
    /// refuse; one that had already looked for it has the index locked until it ends.
    fn still_clean(&self, at: usize) -> Result<()> {
        let layer = &self.layers[at];
        let lock = self.state_file(at, "index.lock");
        let Some(_held) = files::hold(&lock)? else {
            return fail(format!(
                "Another Git command is working in layer {}. Nothing was changed; when it ends, run this again.\nIf there is none, one that was interrupted left this file, and you can delete it: {lock}",
                layer.name
            ));
        };
        let same = || stamp(&layer.index_file()).map(|now| now == layer.files.index);
        if is_committing(layer)? || !(same()? || self.repo.git(["diff-index", "--cached", "--quiet", "HEAD"]).layer(layer).attempt()?.ok()) {
            return fail(format!("Another command is changing layer {}. Nothing was changed; run this again when it ends.", layer.name));
        }
        Ok(())
    }

    /// Drops only the layer's context. The branch, its commits and the files on disk do not change.
    fn forget(&mut self, at: usize) -> Result<()> {
        if !self.repo.read_only {
            self.repo.git(["worktree", "remove", "--force", "--force", &self.layers[at].stub]).run()?;
        }
        self.layers.remove(at);
        self.watch_switches()
    }

    pub fn add(&mut self, given: Option<&str>, paths: &[String], force: bool) -> Result<AddResult> {
        let at = self.require_active(&layer_name(given)?, false)?;
        self.require_current(at)?;
        if force && paths.is_empty() {
            return fail(format!("Name what to include: git layer add -f {} <file>", self.layers[at].name));
        }
        let here = [".".to_owned()];
        let wanted = if paths.is_empty() { &here[..] } else { paths };
        let mut scopes = Vec::new();
        for item in wanted {
            let full = absolute(&self.repo.cwd, item);
            let typed = if files::is_absolute(item) { files::inside(&self.repo.root, &full) } else { None };
            let scope = typed
                .or_else(|| files::inside(&self.repo.root, &absolute(&self.repo.folder, &files::relative(&self.repo.cwd, &full))))
                .or_else(|| files::inside_by_link(&self.repo.root, &full));
            let Some(scope) = scope else { return fail(format!("Path outside the repository: {item}")) };
            if fold(&scope) == ABOUT && look(&self.on_disk(&scope))?.is_none_or(|found| !found.is_dir()) {
                let name = &self.layers[at].name;
                return fail(format!(
                    "{ABOUT} is where a layer says its version, and it stays only in the branch. Nothing was staged. To give the layer a version: git layer version {name} 1.0.0"
                ));
            }
            scopes.push(scope);
        }
        let layer = &self.layers[at];
        let ask = |args: &[&str]| self.repo.git(args.iter().copied().chain(wanted.iter().map(String::as_str))).in_cwd();
        let mut untracked_args = vec!["ls-files", "--others", "--full-name", "-z"];
        if !force {
            untracked_args.push("--exclude-standard");
        }
        untracked_args.push("--");
        let ((changed, staged), untracked) = both(
            || {
                both(
                    || ask(&["diff-files", "--name-status", "-z", "--"]).layer(layer).run(),
                    || ask(&["diff-index", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", "HEAD", "--"]).layer(layer).run(),
                )
            },
            || ask(&untracked_args).run(),
        );
        let others = self.others(at);
        // A folder in the place of a file. With its name, Git would add everything inside, also what the project ignores.
        let is_folder = |file: &str| -> Result<bool> {
            let place = self.on_disk(file);
            Ok(look(&place)?.is_some_and(|found| found.is_dir()) && !exists(&join(&place, ".git"))?)
        };
        // A name with nothing on disk is a deletion that the user asks for.
        let mut nothing = Vec::new();
        for scope in &scopes {
            if !exists(&self.on_disk(scope))? {
                nothing.push(scope);
            }
        }
        let named = |file: &str| nothing.iter().any(|scope| is_inside(scope, file));
        let conflicts = self.conflicts(at);
        let lost: HashSet<&str> = conflicts.iter().filter(|item| item.missing && !named(&item.path)).map(|item| item.path.as_str()).collect();
        // Git lists a file in conflict more than once.
        let (mut own, mut replaced) = (Vec::new(), Vec::new());
        let (mut once, mut gone) = (HashSet::new(), HashSet::new());
        let (mut deleted, mut absent, mut unfinished) = (Vec::new(), Vec::new(), BTreeSet::new());
        for [status, file] in changed?.list().as_chunks::<2>().0 {
            if file == ABOUT {
                continue;
            }
            if lost.contains(file.as_str()) {
                unfinished.insert(file.clone());
                continue;
            }
            // When the update had deleted the file, Git only says that it is in conflict.
            let missing = status == "D" || conflicts.iter().any(|item| item.missing && item.path == *file);
            if missing && gone.insert(file.clone()) {
                deleted.push(file.clone());
                if is_folder(file)? {
                    replaced.push(file.clone());
                }
            }
            if once.insert(file.clone()) {
                own.push(file.clone());
            }
        }
        let free: Vec<String> = layer
            .files
            .hidden
            .iter()
            .filter(|file| scopes.iter().any(|scope| is_inside(scope, file)) && !self.main.conflicts(file) && !others.conflicts(file))
            .cloned()
            .collect();
        let blocked = PathSet::new(&blocked_folders(&self.repo, &free)?);
        let there: HashSet<String> = self.present(&free)?.into_iter().collect();
        for file in free.into_iter().filter(|file| !there.contains(file) && !blocked.conflicts(file)) {
            if named(&file) {
                once.insert(file.clone());
                gone.insert(file.clone());
                own.push(file.clone());
                deleted.push(file);
            } else {
                absent.push(file);
            }
        }
        // :<old mode> <new mode> <old content> <new content> <status>
        let staged = staged?.list();
        let staged = staged.as_chunks::<2>().0;
        for [_, file] in staged.iter().filter(|[change, file]| change.ends_with(" D") && file != ABOUT) {
            let file = file.clone();
            let theirs = self.main.conflicts(&file) || others.conflicts(&file);
            if !theirs && exists(&self.on_disk(&file))? && !is_folder(&file)? && once.insert(file.clone()) {
                own.push(file.clone());
            }
            gone.insert(file);
        }
        // Where a file left, there can be a folder now, and the opposite. The same name is one of `own`.
        let mine = PathSet::new(layer.files.owned().filter(|file| !gone.contains(*file)));
        let left: HashSet<String> = gone.iter().map(|file| fold(file).into_owned()).collect();
        self.refuse_taken(at, |file| once.contains(file))?;
        // A path ending in a slash is another Git repository inside this one; it does not belong to the layer.
        let untracked = untracked?;
        let skipped = explained(&untracked.err);
        // Git would take the hidden file out of the layer, to have a place for the other one.
        let (behind, names) = (PathSet::new(&layer.files.hidden), layer.files.hidden.iter().map(|file| fold(file)).collect::<HashSet<_>>());
        let (free, in_the_way): (Vec<String>, Vec<String>) = untracked
            .names()
            .map_err(|Error(message)| Error(format!("{message} Nothing was changed. Rename it, or say what to add: git layer add {} <paths>", layer.name)))?
            .into_iter()
            .filter(|file| !file.ends_with('/') && !is_inside(ABOUT, &fold(file)) && !self.main.conflicts(file) && !others.conflicts(file))
            .filter(|file| !mine.conflicts(file) && !left.contains(&*fold(file)))
            .partition(|file| !behind.conflicts(file) || names.contains(&fold(file)));
        let selected = [own.as_slice(), free.as_slice()].concat();
        let unfinished: Vec<String> = unfinished.into_iter().collect();
        let mut empty = Vec::new();
        for (scope, item) in scopes.iter().zip(wanted) {
            if !self.explain(at, item, scope, &selected, &others)? && !in_the_way.iter().any(|file| is_inside(scope, file)) {
                empty.push(scope.clone());
            }
        }
        if selected.is_empty() {
            return Ok(AddResult { absent, unfinished, in_the_way, skipped, empty, ..AddResult::default() });
        }
        for folder in self.links(&selected)? {
            let link = PathSet::new([&folder]);
            let inside: Vec<String> = selected.iter().filter(|file| link.conflicts(file)).cloned().collect();
            // The deletion of what the layer had there is not a file.
            if !self.present(&inside)?.is_empty() {
                return fail(format!("'{folder}' is a link to another folder. The files inside are not in this project, and the layer cannot have them."));
            }
        }
        let hidden: HashSet<&String> = layer.files.hidden.iter().collect();
        let (over, added): (Vec<String>, Vec<String>) = free.iter().cloned().partition(|file| names.contains(&fold(file)));
        let shown: Vec<String> = selected.iter().filter(|file| hidden.contains(file)).cloned().collect();
        // Git reads the files between the two looks at the project. If it changed there, they can be the ones of another branch.
        let staged = staged.iter().filter(|[change, _]| !change.ends_with(['D', 'U'])).map(|[change, file]| (file.clone(), staged_content(change))).collect();
        let before = self.at_risk(at, staged, &shown.iter().chain(&deleted).collect(), &own.iter().collect())?;
        let solved = conflicts.iter().any(|item| deleted.contains(&item.path));
        let same = |core: &Self| core.same_project(core.layers[at].files.visible.iter().chain(&selected), "Nothing was staged; run this again.");
        let mut tries = 1;
        while self
            .try_on_a_copy(at, true, |core| {
                same(core)?;
                core.stage(at, &selected, &shown, &replaced)?;
                same(core)
            })?
            .is_none()
        {
            // Something as common as `git status` in the layer writes the index too.
            if tries == 5 {
                return fail(format!("Other commands are changing layer {}. Nothing was staged; run this again.", self.layers[at].name));
            }
            tries += 1;
        }
        let layer = &self.layers[at];
        let (staged, files) = both(|| self.repo.git(["diff-index", "--cached", "--quiet", "HEAD"]).layer(layer).attempt(), || read_files(&self.repo, layer));
        self.layers[at].files = files?;
        self.sync_exclude()?;
        if !staged?.ok() {
            self.reserve(at, true)?;
        }
        self.warn_of_replaced(at, before)?;
        let overruled = self.overruled(&free)?;
        let updated = own.len() - deleted.len() + over.len();
        // The update had deleted these: there is no version of the layer to bring back.
        deleted.retain(|file| !conflicts.iter().any(|item| item.deleted && item.path == *file));
        Ok(AddResult { updated, added, replaced: over, deleted, solved, absent, unfinished, in_the_way, skipped, empty, overruled })
    }

    /// Takes these files from disk to the index. `shown` were hidden, and a folder is in the place of the `replaced` ones.
    fn stage(&mut self, at: usize, selected: &[String], shown: &[String], replaced: &[String]) -> Result<()> {
        self.show(at, shown)?;
        // Many files go into one packfile instead of one loose object each.
        let config: &[&str] = if selected.len() > 100 { &["core.bigFileThreshold=1"] } else { &[] };
        let named: Vec<String> = selected.iter().filter(|file| !replaced.contains(file)).cloned().collect();
        if !named.is_empty() {
            self.repo
                .git_with(config, ["add", "-A", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"])
                .layer(&self.layers[at])
                .with_hooks()
                .input(joined(&named))
                .run()?;
        }
        if !replaced.is_empty() {
            self.repo.git(["update-index", "--force-remove", "-z", "--stdin"]).layer(&self.layers[at]).input(joined(replaced)).run()?;
        }
        Ok(())
    }

    /// The file on disk of such a conflict is the branch's, and the layer must not take it.
    fn refuse_taken(&self, at: usize, wanted: impl Fn(&str) -> bool) -> Result<()> {
        match self.conflicts(at).iter().find(|item| item.taken && wanted(&item.path)) {
            None => Ok(()),
            Some(item) => fail(format!(
                "'{}' is in conflict in the layer, and the file on disk is now the one of {}. Run git layer status to see how to finish.",
                item.path,
                self.selected()
            )),
        }
    }

    /// The selected branch, in a message.
    fn selected(&self) -> String {
        if self.branch.is_empty() { "the current commit".to_owned() } else { format!("branch {}", self.branch) }
    }

    /// As in Git, a requested path that cannot be added is an error, and nothing is staged. A folder can have nothing: the
    /// answer is whether something of the layer is there.
    fn explain(&self, at: usize, given: &str, scope: &str, selected: &[String], others: &PathSet) -> Result<bool> {
        let layer = &self.layers[at];
        let known = || selected.iter().chain(layer.files.owned().filter(|file| !self.main.conflicts(file)));
        if known().any(|file| is_inside(scope, file)) {
            return Ok(true);
        }
        // Git takes the path as it was typed, and would find nothing.
        if let Some(name) = files::other_capitals(&self.repo.root, scope) {
            return fail(format!("'{given}' is {name} on disk. Type it with the same capitals."));
        }
        let folder = fold(scope);
        if let Some(file) = known().find(|file| is_inside(&folder, &fold(file))) {
            let parts = scope.split('/').count();
            return fail(format!("'{given}' is {} in the layer. Type it with the same capitals.", file.split('/').take(parts).collect::<Vec<_>>().join("/")));
        }
        let Some(found) = look(&self.on_disk(scope))? else { return fail(format!("Path '{given}' does not exist.")) };
        let mut place = if found.is_dir() { scope } else { scope.rsplit_once('/').map_or("", |(folder, _)| folder) };
        while !place.is_empty() {
            if exists(&join(&self.on_disk(place), ".git"))? {
                return fail(format!("'{given}' is in another repository, {place}. Use git layer inside that folder."));
            }
            place = place.rsplit_once('/').map_or("", |(folder, _)| folder);
        }
        if found.is_dir() {
            return Ok(false);
        }
        if self.main.conflicts(scope) {
            return fail(format!("'{given}' belongs to {}. To move it, use git rm --cached and commit that first.", self.selected()));
        }
        if others.conflicts(scope) {
            return fail(format!("'{given}' belongs to another active layer."));
        }
        if PathSet::new(&layer.files.hidden).conflicts(scope) {
            return fail(format!("'{given}' is in the place of a hidden file of the layer, which cannot have both. Give one of them another name."));
        }
        fail(format!("'{given}' is ignored by Git's rules. To include it: git layer add -f {} {}", layer.name, list([&scope.to_owned()])))
    }

    /// Native `git commit` on the layer's branch: takes Git's options and runs hooks, signing and the editor.
    pub fn commit(&mut self, given: Option<&str>, args: &[String]) -> Result<i32> {
        let at = self.require_active(&layer_name(given)?, false)?;
        self.require_current(at)?;
        if is_committing(&self.layers[at])? {
            return fail(format!("Layer {} is already being committed. Finish that commit first: its editor may still be open.", self.layers[at].name));
        }
        // Written before looking at the others: of two commits at the same time, at least one sees the other and stops.
        let marker = self.state_file(at, "layer-commit");
        files::write(&marker, format!("{}\n", myself()))?;
        let result = self.commit_alone(at, args);
        files::remove(&marker)?;
        result
    }

    fn commit_alone(&mut self, at: usize, args: &[String]) -> Result<i32> {
        self.refuse_busy(at)?;
        let name = self.layers[at].name.clone();
        let twins: Vec<usize> = self.twins(at).collect();
        for twin in twins {
            let other = files::read_text(&self.state_file(twin, "layer-commit"))?;
            if other.is_some_and(|text| running(owner_of(&text))) {
                return fail(format!("Layer {name} is being committed in another worktree; try again when that finishes."));
            }
        }
        // A commit that has just finished there may be newer than what this command read.
        let (tip, editor) =
            both(|| self.repo.git(["rev-parse", &format!("refs/heads/layer/{name}")]).run(), || self.repo.git(["var", "GIT_EDITOR"]).in_cwd().attempt());
        self.tips.insert(name.clone(), tip?.line());
        self.require_current(at)?;
        if let Some(folder) = self.selected_at(&name) {
            return fail(format!(
                "layer/{name} is also selected in {folder}, and the next commit there would undo this one. Finish there first: commit, run git -C {} switch --detach, and then git layer on {name}.",
                quote(folder)
            ));
        }
        self.refuse_taken(at, |_| true)?;
        self.refuse_deleted(at, args)?;
        let exposed = self.exposed(at)?;
        let (mut before, mut gone) = (HashMap::new(), HashSet::new());
        if commits_from_disk(args) {
            if let Some(item) = self.conflicts(at).iter().find(|item| item.missing) {
                return fail(format!(
                    "'{}' is in conflict in the layer and is not on disk: this commit would delete it. Run git layer status to see how to finish.",
                    item.path
                ));
            }
            let changed = self.repo.git(["diff-files", "--name-status", "-z"]).layer(&self.layers[at]).run()?.list();
            let of = |gone: bool| changed.as_chunks::<2>().0.iter().filter(move |[status, _]| (status == "D") == gone).map(|[_, file]| file);
            let staged = self.staged_contents(at, &of(true).chain(of(false)).collect())?;
            before = self.at_risk(at, staged, &of(true).collect(), &of(false).collect())?;
            gone = of(true).cloned().collect();
        }
        self.same_project(&self.layers[at].files.visible, "Nothing was committed; run this again.")?;
        // The commit hooks of the project run with the layer as their repository. To it, the files of the project are new
        // ones: `git add -A` would take them into the layer, and `git stash -u` would take them off the disk.
        let ignore = self.state_file(at, "layer-ignore");
        files::write(&ignore, "*\n")?;
        // HEAD points at the branch only during the commit. If this dies, `layer-base` says of which commit the files are.
        let base = self.state_file(at, "layer-base");
        files::write(&base, &self.layers[at].head)?;
        self.repo.git(["symbolic-ref", "-m", ATTACHED, "HEAD", &format!("refs/heads/layer/{name}")]).layer(&self.layers[at]).run()?;
        mark_reserved(&self.layers[at], false)?;
        // Without an editor, Git says so when it needs one.
        let editor = editor.ok().filter(|answer| answer.ok()).map(|answer| answer.line()).unwrap_or_default();
        let copy = self.index_copy(at);
        files::duplicate(&self.state_file(at, "index"), &copy)?;
        let code = self.repo.commit(&self.layers[at], &ignore, &editor, args)?;
        for (file, before) in exposed {
            if files::read(&self.on_disk(&file))?.is_none_or(|now| now != before) {
                let copy = self.keep(before)?;
                warn(&format!(
                    "{file} changed during the commit, and it had something that was not committed. A hook of the project can have done it, for example with git stash pop.\n  This shows what it had: git cat-file blob {copy}"
                ));
            }
        }
        // HEAD is the branch, and somebody else can have moved it since.
        let (moves, tip) = both(|| moves_of(&self.repo, &self.layers[at]), || self.repo.git(["rev-parse", &format!("refs/heads/layer/{name}")]).run());
        let moves = moves?;
        let since = moves.iter().position(|(_, done)| done == ATTACHED).unwrap_or(0);
        // Git can make the commit and fail to write the index. Then the layer stays where its index is, and `on` updates it.
        let made = moves[..since].iter().find(|(_, done)| code == 0 && done.starts_with("commit"));
        let head = made.map_or_else(|| self.layers[at].head.clone(), |(commit, _)| commit.clone());
        files::write(&base, &head)?;
        mark_reserved(&self.layers[at], true)?;
        self.repo.git(["update-ref", "--no-deref", "HEAD", &head]).layer(&self.layers[at]).run()?;
        files::remove(&base)?;
        if head != self.layers[at].head {
            self.warn_of_mixed(at, &head, &copy)?;
            self.warn_of_deleted(at, &head, &gone)?;
        }
        files::remove(&copy)?;
        (self.layers[at].head, self.layers[at].attached) = (head, false);
        self.tips.insert(name, tip?.line());
        self.refresh(at)?;
        self.warn_of_replaced(at, before)?;
        if code != 0 && !self.layers[at].files.conflicts.is_empty() {
            return fail(unresolved(&self.layers[at]));
        }
        Ok(code)
    }

    /// `git commit -a` reads the files from disk, and a switch of the project at that moment puts there the ones of another
    /// branch. The commit is made, and this says how to correct it. `before`: the index from before the commit.
    fn warn_of_mixed(&mut self, at: usize, head: &str, before: &str) -> Result<()> {
        if self.same_project(&self.layers[at].files.visible, "").is_ok() {
            return Ok(());
        }
        let old = &self.layers[at].head;
        let (made, theirs) = both(
            || self.repo.git(["diff-tree", "-r", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=AM", "-z", old, head]).run(),
            || self.repo.git(["ls-tree", "-r", "-z", "HEAD"]).attempt(),
        );
        // <mode> blob <content>\t<path>
        let theirs: HashSet<String> = theirs?.list().iter().filter_map(|entry| Some(entry.splitn(3, ' ').nth(2)?.to_owned())).collect();
        let same = |change: &str, file: &str| change.split(' ').nth(3).is_some_and(|content| theirs.contains(&format!("{content}\t{file}")));
        let mixed: Vec<String> = made?.list().as_chunks::<2>().0.iter().filter(|[change, file]| same(change, file)).map(|[_, file]| file.clone()).collect();
        if mixed.is_empty() {
            return Ok(());
        }
        // What was staged may be in no commit.
        self.layers[at].index = Some(before.to_owned());
        let tree = self.repo.git(["write-tree"]).layer(&self.layers[at]).attempt();
        self.layers[at].index = None;
        let tree = tree?;
        let source = if tree.ok() { tree.line() } else { self.layers[at].head.clone() };
        let had: HashSet<String> = self.repo.git(["ls-tree", "-r", "--name-only", "-z", &source]).run()?.list().into_iter().collect();
        let name = &self.layers[at].name;
        warn(&format!(
            "The project changed during this commit, and the commit has files of the project: {}.\n  To put back what the layer had: git layer restore {name} --staged --source={source} {}\n  Then: git layer commit {name}",
            preview(&mixed),
            literal_list(mixed.iter().filter(|file| had.contains(*file)))
        ));
        Ok(())
    }

    /// To `git commit -a`, a file that is not on disk was deleted by the user. Git can have taken it away, as `git merge --abort`
    /// does. `gone`: what was not on disk before the commit.
    fn warn_of_deleted(&self, at: usize, head: &str, gone: &HashSet<String>) -> Result<()> {
        if gone.is_empty() {
            return Ok(());
        }
        let ActiveLayer { name, head: old, .. } = &self.layers[at];
        let mut deleted = self.repo.git(["diff-tree", "-r", "--name-only", "--no-renames", "--diff-filter=D", "-z", old, head]).run()?.list();
        deleted.retain(|file| gone.contains(file));
        if !deleted.is_empty() {
            warn(&format!(
                "Deleted from the layer, because they are not on disk: {}\n  To bring them back: git layer restore {name} --source={old} --staged --worktree {}",
                preview(&deleted),
                literal_list(&deleted)
            ));
        }
        Ok(())
    }

    /// What the project has only on disk in the files of the last entry of `git stash`. A hook that runs `git stash pop`, when
    /// there was nothing of the layer to stash, gets that entry, and Git writes over them without asking: to the layer, the
    /// files of the project are ignored ones.
    fn exposed(&self, at: usize) -> Result<Vec<(String, Vec<u8>)>> {
        if !self.stashed {
            return Ok(Vec::new());
        }
        let (entry, changed) = both(
            || self.repo.git(["diff", "--name-only", "--no-renames", "-z", "stash@{0}^1", "stash@{0}"]).attempt(),
            || self.repo.git(["diff-index", "--name-only", "-z", "HEAD"]).attempt(),
        );
        let changed: HashSet<String> = changed?.list().into_iter().collect();
        let own: HashSet<&String> = self.layers[at].files.visible.iter().collect();
        let mut found = Vec::new();
        for file in entry?.list() {
            let place = self.on_disk(&file);
            if !own.contains(&file)
                && (changed.contains(&file) || !self.main.conflicts(&file))
                && files::written(&place)?.is_some()
                && let Some(content) = files::read(&place)?
            {
                found.push((file, content));
            }
        }
        Ok(found)
    }

    /// `git commit <path>` takes from disk a file that the layer deleted. When somebody else has the path now, that file is
    /// not the layer's.
    fn refuse_deleted(&self, at: usize, args: &[String]) -> Result<()> {
        let others = self.others(at);
        let gone: HashSet<&String> = self.layers[at].files.removed.iter().filter(|file| self.main.conflicts(file) || others.conflicts(file)).collect();
        if gone.is_empty() {
            return Ok(());
        }
        let paths = commit_paths(args);
        // What a list has, or what an exclusion leaves, is not looked at: it may include the file.
        let mut found = if paths.iter().any(|path| excludes(path) || path.starts_with("--")) { gone.iter().next().map(|file| (*file).clone()) } else { None };
        for arg in paths {
            if found.is_some() {
                break;
            }
            let answer = self.repo.git(["ls-files", "-z", "--full-name", "--with-tree=HEAD", "--", arg]).in_cwd().layer(&self.layers[at]);
            found = answer.attempt_with_patterns()?.list().into_iter().find(|file| gone.contains(file));
        }
        match found {
            None => Ok(()),
            Some(file) => fail(format!(
                "The layer deleted '{file}', and the file on disk now is not the layer's. To commit what is staged: git layer commit {} without paths.",
                self.layers[at].name
            )),
        }
    }

    pub fn diff(&self, given: Option<&str>, args: &[String]) -> Result<i32> {
        let at = self.require_active(&layer_name(given)?, true)?;
        self.repo.hand_over(Some(&self.layers[at]), "diff", args)
    }

    pub fn restore(&mut self, given: Option<&str>, args: &[String]) -> Result<i32> {
        let at = self.require_active(&layer_name(given)?, false)?;
        let mut wanted = RestoreArgs::read(args)?;
        let mut args = args.to_vec();
        // Without a path, Git refuses, and with only this one it would restore everything.
        if !wanted.paths.is_empty() {
            wanted.paths.push(NOT_ABOUT.to_owned());
            args.push(NOT_ABOUT.to_owned());
        }
        let code = if wanted.staged && !wanted.worktree {
            self.restore_index(at, &args, wanted.source.is_none())?
        } else {
            self.protect_places(at, wanted)?;
            self.repo.hand_over(Some(&self.layers[at]), "restore", &args)?
        };
        self.refresh(at)?;
        Ok(code)
    }

    /// Git forgets that a file is hidden when it takes it from a commit, and may bring to the index a path where the user has
    /// another file. In both cases the file on disk is not the layer's, and the new index says so from the start.
    fn restore_index(&mut self, at: usize, args: &[String], from_head: bool) -> Result<i32> {
        // Without this, Git does not find a hidden file that no commit of the layer has. From another commit, it would take
        // out of the layer the hidden files that are not there.
        let reach_hidden = from_head.then(|| "--ignore-skip-worktree-bits".to_owned());
        let args: Vec<String> = reach_hidden.into_iter().chain(args.iter().cloned()).collect();
        let before = self.staged_hidden(at)?;
        let code = self.on_a_copy(at, true, |core| {
            let code = core.repo.hand_over(Some(&core.layers[at]), "restore", &args)?;
            let files = read_files(&core.repo, &core.layers[at])?;
            let before = &core.layers[at].files;
            let hidden: HashSet<&String> = before.hidden.iter().collect();
            let own: HashSet<&String> = before.visible.iter().collect();
            let lost: Vec<String> = files.removed.iter().filter(|file| hidden.contains(file)).cloned().collect();
            if !lost.is_empty() {
                // The path would be the layer's again, with a file of the user in it.
                return fail(format!(
                    "Nothing was restored, because this would take out of the layer files that are hidden now: {}. Leave them out of the command, or free their place and run git layer on {} first.",
                    preview(&lost),
                    core.layers[at].name
                ));
            }
            let pending: HashSet<&str> = files.conflicts.iter().map(|item| item.path.as_str()).collect();
            let others = core.others(at);
            let mut again = Vec::new();
            for file in files.visible.iter().filter(|file| !pending.contains(file.as_str())) {
                let theirs = core.main.conflicts(file) || others.conflicts(file) || hidden.contains(file);
                if theirs || (!own.contains(file) && exists(&core.on_disk(file))?) {
                    again.push(file.clone());
                }
            }
            if files.about_in_project {
                again.push(ABOUT.to_owned());
            }
            core.layers[at].files = files;
            core.hide(at, &again)?;
            Ok(code)
        })?;
        self.warn_of_replaced(at, before)?;
        Ok(code)
    }

    /// Says where what was staged is, when neither the disk nor the index has it any more.
    fn warn_of_replaced(&self, at: usize, before: HashMap<String, String>) -> Result<()> {
        if before.is_empty() {
            return Ok(());
        }
        // <mode> <content> <stage>\t<path>
        let now = self.repo.git(["ls-files", "-s", "-z"]).layer(&self.layers[at]).run()?.list();
        let now: HashSet<(&str, &str)> =
            now.iter().filter_map(|entry| entry.split_once('\t')).filter_map(|(version, file)| Some((file, version.split(' ').nth(1)?))).collect();
        for (file, content) in before {
            if !now.contains(&(file.as_str(), content.as_str())) {
                warn(&format!("{file}: what was staged is not on disk, and not in the layer now. This shows it: git cat-file blob {content}"));
            }
        }
        Ok(())
    }

    /// What is staged in the hidden files, which is not on disk.
    fn staged_hidden(&self, at: usize) -> Result<HashMap<String, String>> {
        self.staged_contents(at, &self.layers[at].files.hidden.iter().collect())
    }

    /// What is staged in these files.
    fn staged_contents(&self, at: usize, wanted: &HashSet<&String>) -> Result<HashMap<String, String>> {
        if wanted.is_empty() {
            return Ok(HashMap::new());
        }
        let ask = ["diff-index", "--cached", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=AMT", "-z", "HEAD"];
        let staged = self.repo.git(ask).layer(&self.layers[at]).run()?.list();
        Ok(staged.as_chunks::<2>().0.iter().filter(|[_, file]| wanted.contains(file)).map(|[change, file]| (file.clone(), staged_content(change))).collect())
    }

    /// Of what is staged, what this command would replace with something that may not be of the user: in the files that are
    /// `gone`, and in the `edited` ones that have on disk a content that Git already knows. After a rebase, a cherry-pick or a
    /// `git stash pop` in the project, Git can have written it.
    fn at_risk(&self, at: usize, staged: HashMap<String, String>, gone: &HashSet<&String>, edited: &HashSet<&String>) -> Result<HashMap<String, String>> {
        let (mut found, rest): (HashMap<String, String>, HashMap<String, String>) =
            staged.into_iter().filter(|(file, _)| gone.contains(file) || edited.contains(file)).partition(|(file, _)| gone.contains(file));
        if rest.is_empty() {
            return Ok(found);
        }
        let rest: Vec<(String, String)> = rest.into_iter().collect();
        // One name per line. When Git does not answer for all of them, all are at risk.
        let names: String = rest.iter().flat_map(|(file, _)| [file.as_str(), "\n"]).collect();
        let contents = self.repo.git(["hash-object", "--stdin-paths"]).layer(&self.layers[at]).input(names).attempt()?;
        let known = self.repo.git(["cat-file", "--batch-check=%(objectname)"]).offline().input(contents.bytes).attempt()?;
        let known: Vec<bool> = known.text().lines().map(|answer| !answer.ends_with(" missing")).collect();
        let all = known.len() != rest.len();
        found.extend(rest.into_iter().enumerate().filter(|(at, _)| all || known[*at]).map(|(_, item)| item));
        Ok(found)
    }

    /// `git restore` writes without asking, and deletes what is in the way. It must not reach a path where there is
    /// something that is not the layer's: of the selected branch, of another layer, or free.
    fn protect_places(&self, at: usize, wanted: RestoreArgs) -> Result<()> {
        let layer = &self.layers[at];
        let from_commit = wanted.staged || wanted.source.is_some();
        // From the index, Git itself skips the hidden files.
        let skips_hidden = !from_commit && !wanted.ignore_hidden;
        let mut ask = vec!["ls-files".to_owned(), "-z".to_owned(), "--full-name".to_owned()];
        if from_commit {
            ask.push(format!("--with-tree={}", wanted.source.as_deref().unwrap_or("HEAD")));
        }
        ask.push("--".to_owned());
        if wanted.paths.iter().all(|path| excludes(path)) {
            // Without a path to include, `git restore` means the whole project, and `git ls-files` only this folder.
            ask.push(":/".to_owned());
        }
        ask.extend(wanted.paths);
        let answer = self.repo.git(ask).in_cwd().layer(layer).attempt_with_patterns()?;
        if !answer.ok() {
            return fail(answer.err);
        }
        let others = self.others(at);
        let visible: HashSet<&String> = layer.files.visible.iter().collect();
        let hidden: HashSet<&String> = layer.files.hidden.iter().collect();
        let mut reached = answer.list();
        reached.retain(|file| !(skips_hidden && hidden.contains(file)));
        let mut taken: BTreeSet<String> = blocked_folders(&self.repo, &reached)?.into_iter().collect();
        let mut folders = Vec::new();
        for file in reached {
            let found = look(&self.on_disk(&file))?;
            if self.main.conflicts(&file) || others.conflicts(&file) || (found.is_some() && !visible.contains(&file)) {
                taken.insert(file);
            } else if found.is_some_and(|found| found.is_dir()) {
                folders.push(file);
            }
        }
        if !folders.is_empty() {
            // The place of a submodule is a folder. Any other one is the user's.
            let index = self.repo.git(["ls-files", "-s", "-z"]).layer(layer).run()?.list();
            let modules: HashSet<&str> =
                index.iter().filter(|entry| entry.starts_with("160000 ")).filter_map(|entry| Some(entry.split_once('\t')?.1)).collect();
            taken.extend(folders.into_iter().filter(|file| !modules.contains(file.as_str())));
        }
        if taken.is_empty() {
            return Ok(());
        }
        let taken: Vec<String> = taken.into_iter().collect();
        fail(format!(
            "Nothing was restored, because this would replace what is not the layer's: {}. To have the layer's version here, move that to another place, or switch to a branch without it. To undo only what is staged in the layer: git layer restore {} --staged {}.",
            preview(&taken),
            layer.name,
            literal_list(&taken)
        ))
    }

    pub fn log(&self, given: Option<&str>, args: &[String]) -> Result<i32> {
        let mut full = vec![format!("refs/heads/layer/{}", layer_name(given)?)];
        full.extend_from_slice(args);
        self.repo.hand_over(None, "log", &full)
    }

    /// Reads again what a Git command with the terminal may have changed.
    fn refresh(&mut self, at: usize) -> Result<()> {
        let layer = &self.layers[at];
        let (changes, files) = both(|| self.changes(at), || read_files(&self.repo, layer));
        let changes = changes?;
        self.layers[at].files = files?;
        self.sync_exclude()?;
        self.reserve(at, !changes.staged.is_empty() || !changes.modified.is_empty())
    }

    pub fn status(&mut self) -> Result<Vec<LayerStatus>> {
        let mut names: BTreeSet<String> = self.tips.keys().chain(self.remotes.keys()).cloned().collect();
        names.extend(self.layers.iter().filter(|layer| layer.here).map(|layer| layer.name.clone()));
        let active: Vec<usize> = (0..self.layers.len()).filter(|at| self.layers[*at].here).collect();
        let (changes, entries) = both(|| each(&active, |at| self.changes(*at)), || if self.stashed { self.stash() } else { Ok(Vec::new()) });
        let mut changes: HashMap<usize, Result<Changes>> = active.iter().copied().zip(changes).collect();
        let entries = entries?;
        let mut only_staged = None;
        let mut result = Vec::new();
        for name in names {
            let at = self.active(&name);
            let mut status = LayerStatus {
                active: at.is_some(),
                selected: self.branch == format!("layer/{name}"),
                remotes: if at.is_some() || self.tips.contains_key(&name) { Vec::new() } else { self.remotes.get(&name).cloned().unwrap_or_default() },
                in_stash: entries.iter().any(|entry| self.is_aside(entry, &name)),
                name,
                ..LayerStatus::default()
            };
            if let Some(at) = at {
                let Changes { staged, modified } = changes.remove(&at).unwrap_or_else(|| self.changes(at))?;
                status.interrupted = self.busy(at)?;
                let pending = !staged.is_empty() || !modified.is_empty();
                // The command that finishes an interrupted operation lets go of the branch.
                if !status.interrupted || (pending && self.abandoned(at)?) {
                    self.reserve(at, pending)?;
                }
                let held = &self.layers[at].files;
                if only_staged.is_none() && !self.is_merging()? && held.hidden.iter().any(|file| self.main.conflicts(file)) {
                    let added = self.repo.git(["diff-index", "--cached", "--name-only", "--diff-filter=A", "-z", "HEAD"]).attempt()?;
                    only_staged = Some(added.list().into_iter().collect::<HashSet<String>>());
                }
                // In a read-only query, a file that has just become hidden is not marked in the index yet.
                let hidden: HashSet<&String> = held.hidden.iter().collect();
                status.outdated = self.outdated(at);
                status.files.clone_from(&held.visible);
                status.staged = staged;
                status.modified = modified.into_iter().filter(|item| !hidden.contains(&item.path)).collect();
                status.conflicts = self.conflicts(at);
                status.hidden = self.explain_hidden(at, only_staged.as_ref())?;
            }
            result.push(status);
        }
        Ok(result)
    }

    /// Git is in the middle of bringing commits to the selected branch. What it staged is not something that the user added.
    fn is_merging(&self) -> Result<bool> {
        for name in ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"] {
            if exists(&join(&self.repo.git_dir, name))? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn conflicts(&self, at: usize) -> Vec<Conflict> {
        let conflicts = &self.layers[at].files.conflicts;
        let missing = |item: &Conflict| matches!(exists(&self.on_disk(&item.path)), Ok(false));
        conflicts.iter().map(|item| Conflict { taken: self.main.conflicts(&item.path), missing: missing(item), ..item.clone() }).collect()
    }

    /// Who has the path of each hidden file.
    fn explain_hidden(&self, at: usize, only_staged: Option<&HashSet<String>>) -> Result<Vec<HiddenFile>> {
        let hidden = &self.layers[at].files.hidden;
        if hidden.is_empty() {
            return Ok(Vec::new());
        }
        let others: Vec<(&str, PathSet)> = self
            .layers
            .iter()
            .enumerate()
            .filter(|(other, layer)| *other != at && layer.here)
            .map(|(_, layer)| (layer.name.as_str(), PathSet::new(layer.files.owned())))
            .collect();
        let blocked = PathSet::new(&blocked_folders(&self.repo, hidden)?);
        let mut result = Vec::new();
        for file in hidden {
            let other_kind = blocked.conflicts(file) || look(&self.on_disk(file))?.is_some_and(|found| found.is_dir());
            let by = if self.main.conflicts(file) {
                Some(if self.branch.is_empty() { "HEAD".to_owned() } else { self.branch.clone() })
            } else if let Some((name, _)) = others.iter().find(|(_, files)| files.conflicts(file)) {
                Some(format!("layer/{name}"))
            } else if other_kind || exists(&self.on_disk(file))? {
                Some("untracked file".to_owned())
            } else {
                None
            };
            result.push(HiddenFile { path: file.clone(), by, only_staged: only_staged.is_some_and(|files| files.contains(file)), other_kind });
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_with_special_letters_are_literal_rules() {
        assert_eq!(rule("a b/[c]#!*?.txt"), r"/a\ b/\[c\]\#\!\*\?.txt");
    }

    #[test]
    fn the_shell_reads_the_quoted_path_as_it_is() {
        assert_eq!(quote("C:/my $tools/git-layer.exe"), r#""C:/my \$tools/git-layer.exe""#);
    }

    #[test]
    fn the_rules_of_the_user_stay_byte_by_byte() {
        let rules = BTreeSet::from(["/b".to_owned(), "/a".to_owned()]);
        let text = join_exclude(b"*.\xe7\r\n/mine".to_vec(), &rules);
        assert_eq!(text, b"*.\xe7\r\n/mine\n# >>> gitlayer\n/a\n/b\n# <<< gitlayer\n");
        let (user, found) = split_exclude(&[&text[..], b"after"].concat()).unwrap();
        assert_eq!((user, found), (b"*.\xe7\r\n/mine\nafter".to_vec(), rules));
        assert!(split_exclude(b"/mine\n# >>> gitlayer\n/a\n").is_err());
    }

    #[test]
    fn a_commit_takes_files_from_disk_with_all_or_with_paths() {
        let read = |line: &str| commits_from_disk(&line.split(' ').map(str::to_owned).collect::<Vec<_>>());
        for line in ["-a", "-am x", "-qam x", "--all -m x", "-m x a.md", "-m x -- a.md"] {
            assert!(read(line), "{line}");
        }
        for line in ["-m a", "-ma", "-qm a", "--amend", "-Sa", "--no-edit"] {
            assert!(!read(line), "{line}");
        }
    }

    #[test]
    fn the_options_of_restore_say_what_it_may_write() {
        let read = |line: &str| RestoreArgs::read(&line.split(' ').map(str::to_owned).collect::<Vec<_>>());
        let paths = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect::<Vec<_>>();
        let source = |name: &str| Some(name.to_owned());
        assert_eq!(read("-SW a b").unwrap(), RestoreArgs { staged: true, worktree: true, paths: paths(&["a", "b"]), ..Default::default() });
        for line in ["-s HEAD~1 a", "-sHEAD~1 a", "--source HEAD~1 a", "--source=HEAD~1 a", "-qsHEAD~1 -- a"] {
            assert_eq!(read(line).unwrap(), RestoreArgs { source: source("HEAD~1"), paths: paths(&["a"]), ..Default::default() }, "{line}");
        }
        assert_eq!(read("--staged -- -S --source").unwrap(), RestoreArgs { staged: true, paths: paths(&["-S", "--source"]), ..Default::default() });
        assert_eq!(read("--pathspec-from-file list --ignore-skip-worktree-bits").unwrap(), RestoreArgs { ignore_hidden: true, ..Default::default() });
        for line in ["--sour=HEAD a", "--no-staged a", "-x a"] {
            assert!(read(line).is_err(), "{line}");
        }
    }

    #[test]
    fn a_path_that_leaves_files_out_is_not_a_path_to_include() {
        for path in [":!a", ":^a", ":/!a", ":(exclude)a", ":(top,exclude)a"] {
            assert!(excludes(path), "{path}");
        }
        for path in ["a", "!a", ":/a", ":(top)a", ":(icase)exclude", "a:!b"] {
            assert!(!excludes(path), "{path}");
        }
    }

    #[test]
    fn a_suggested_command_names_exactly_the_file() {
        let of = |folder: &str, literal: &str, files: &[&str]| typed(folder, literal, &files.iter().map(|file| (*file).to_owned()).collect::<Vec<_>>());
        assert_eq!(of("", "", &["a.md", "a b.md", "-x", "it's.md", "[c].md"]), r#"a.md "a b.md" ./-x "it's.md" "[c].md""#);
        assert_eq!(of("", ":(literal)", &["a.md", "[c].md"]), r#"a.md ":(literal)[c].md""#);
        assert_eq!(of("web/app", "", &["CLAUDE.md", "web/b.md", "web/app/c.md"]), "../../CLAUDE.md ../b.md c.md");
        for name in ["a$b.md", "a`b", "“plan”.md", "100%.md", "wow!.md"] {
            assert_eq!(of("", "", &["a.md", name]), "<files>");
        }
    }

    #[test]
    fn the_paths_of_a_commit_are_told_from_its_message() {
        let read = |text: &str| -> Vec<String> {
            let args: Vec<String> = text.split(' ').map(str::to_owned).collect();
            commit_paths(&args).into_iter().cloned().collect()
        };
        assert_eq!(read("-m docs"), Vec::<String>::new());
        assert_eq!(read("-am docs a.md"), ["a.md"]);
        assert_eq!(read("-mdocs a.md --author me -v"), ["a.md"]);
        assert_eq!(read("--message=docs -- -m docs"), ["-m", "docs"]);
        assert_eq!(read("-m x --pathspec-fr=list --pathspec-file-nul"), ["--pathspec-fr=list"]);
    }

    #[test]
    fn names_with_different_capitals_are_mixed_up() {
        for (one, other) in [("ai", "AI"), ("team/a", "Team/b"), ("ação/a", "AÇÃO/a"), ("ai", "AI/x"), ("x/ai/y", "x/Ai/z")] {
            assert!(mixed_up(one, other) && mixed_up(other, one), "{one} {other}");
        }
        for (one, other) in [("ai", "ai"), ("team/a", "team/b"), ("a/x", "b/X"), ("ai", "ai/x"), ("ai", "aid")] {
            assert!(!mixed_up(one, other) && !mixed_up(other, one), "{one} {other}");
        }
    }

    #[test]
    fn a_rule_does_not_cover_a_folder_with_the_name_of_a_file() {
        assert_eq!(rules_of("tools", true), ["/tools", "!/tools/"]);
        assert_eq!(rules_of("a.d/tools", true), ["/a.d/tools", "!/a.d/tools/"]);
        assert_eq!(rules_of("a.d/.env", true), ["/a.d/.env", "!/a.d/.env/"]);
        assert_eq!(rules_of("vendor", false), ["/vendor"]);
        let rules = ["/b", "!/b/", "/a.md"].map(str::to_owned).into();
        assert_eq!(join_exclude(Vec::new(), &rules), b"# >>> gitlayer\n/a.md\n/b\n!/b/\n# <<< gitlayer\n");
    }

    #[test]
    fn a_marker_says_who_is_working() {
        assert_eq!(owner_of("4321 1234\nupdate"), "4321 1234");
        assert_eq!(owner_of(""), "");
    }

    #[test]
    fn a_version_has_nothing_that_a_terminal_would_follow() {
        assert!(["1.0.0", "v2", "1.0.0-beta.1+build_7", "2027-01-01"].into_iter().all(is_version));
        assert!(!["", "-1", ".5", "1 0", "1.0\n", "1\u{1b}[31m", "1\t", "é1", &"1".repeat(65)].into_iter().any(is_version));
    }

    #[test]
    fn a_layer_needs_a_name() {
        assert_eq!(layer_name(Some("layer/ai")).ok().as_deref(), Some("ai"));
        assert!(layer_name(Some("layer/")).is_err());
        assert!(layer_name(None).is_err());
    }
}
