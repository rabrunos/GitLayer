//! Brings the files of layers from another repository, without its history.
//!
//! The history would bring every old version of every file, and Git only joins it between repositories with the same object
//! format. So the last commit of each layer goes to a repository of its own, that lives only during the command, and from
//! there `git fast-export` and `git fast-import` pass the files to this one.

use std::collections::BTreeMap;

use crate::engine::{ABOUT, GitLayer, mixed_up, version_at};
use crate::git::{Git, Output, Repo, myself, relay, running};
use crate::{Error, Result, fail, files, plain};

/// The name of the temporary folder inside `.git`, before the number of the process.
const WORKSHOP: &str = "gitlayer-import-";

pub struct Imported {
    pub name: String,
    /// How many files it puts into the project.
    pub files: usize,
    pub version: Option<String>,
}

/// The full address: a path starts in the folder of the user, and the name of a remote is only known to this repository.
pub fn resolve(core: &GitLayer, address: &str) -> Result<String> {
    if address.starts_with('.') || address.contains(['/', '\\']) {
        let path = files::absolute(&core.repo.cwd, address);
        if files::exists(&path)? {
            return Ok(path);
        }
    }
    Ok(core.repo.git(["ls-remote", "--get-url", "--", address]).run()?.line())
}

/// The address as it is written in the layer, which other people can receive: without a user and a password, and without what
/// comes after `?`, which can be a token. There is none for a folder of this computer, nor for a helper such as `ext::`.
pub fn public(address: &str) -> Option<String> {
    // With a `-`, a command could take it for an option.
    if address.starts_with('-') || address.contains(char::is_control) {
        return None;
    }
    let Some((kind, rest)) = address.split_once("://") else {
        // `git@host:path`, as in SSH. To Git, `C:/path` and `folder/a:b` are paths.
        let (host, path) = address.split_once(':')?;
        let local = host.len() < 2 || host.contains(['/', '\\']) || path.starts_with(':');
        return (!local).then(|| address.to_owned());
    };
    let kind = kind.to_ascii_lowercase();
    if !matches!(kind.as_str(), "https" | "http" | "ssh" | "git") {
        return None;
    }
    let rest = if kind.starts_with("http") { rest.split(['?', '#']).next()? } else { rest };
    let (host, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let host = match host.rsplit_once('@') {
        // In SSH the user is part of the address, as in `git@`, and only the password is a secret.
        Some((user, host)) if kind == "ssh" => format!("{}@{host}", user.split(':').next()?),
        Some((_, host)) => host.to_owned(),
        None => host.to_owned(),
    };
    Some(format!("{kind}://{host}{path}"))
}

/// The layers of the repository at this address, with their last commits.
pub fn available(core: &GitLayer, address: &str) -> Result<BTreeMap<String, String>> {
    let answer = core.repo.git(question(address)).talking().attempt()?;
    if !answer.ok() {
        return fail(format!("Git could not read {address}. Give the address of the repository, as in git clone, and then the name of the layer."));
    }
    let found = layers_in(&answer);
    if found.is_empty() {
        return fail(format!("{address} has no layers: no branch there has a name such as layer/ai."));
    }
    Ok(found)
}

/// The arguments of the command that asks an address for its layers.
pub fn question(address: &str) -> [&str; 4] {
    ["ls-remote", "--", address, "refs/heads/layer/*"]
}

pub fn layers_in(answer: &Output) -> BTreeMap<String, String> {
    let text = answer.text();
    let layers = text.lines().filter_map(|line| line.split_once('\t'));
    // Git does not check the names that the other side says, and these ones go to the terminal.
    let layers = layers.filter(|(_, reference)| !reference.contains(char::is_control));
    layers.filter_map(|(commit, reference)| Some((reference.strip_prefix("refs/heads/layer/")?.to_owned(), commit.to_owned()))).collect()
}

/// Creates each layer, here with the second name, from the files that the one with the first name has there. All or none.
pub fn import(core: &GitLayer, address: &str, there: &BTreeMap<String, String>, wanted: &[(String, String)]) -> Result<Vec<Imported>> {
    let repo = &core.repo;
    for (at, (_, name)) in wanted.iter().enumerate() {
        core.refuse_taken_name(name)?;
        if !repo.git(["check-ref-format", &format!("refs/heads/layer/{name}")]).attempt()?.ok() {
            return fail(format!("{name} cannot be the name of a layer, because Git does not accept layer/{name} as the name of a branch."));
        }
        if let Some((_, other)) = wanted[..at].iter().find(|(_, other)| other == name || mixed_up(other, name)) {
            return fail(format!("Git would mix layer/{other} with layer/{name}. Give another name to one of them."));
        }
    }
    let workshop = Workshop::new(repo);
    workshop.open(there.values().next().map_or("", String::as_str))?;
    // By number, because names that differ only in capitals would be the same file on Windows.
    let branches: String = wanted.iter().enumerate().map(|(at, (from, _))| format!("+refs/heads/layer/{from}:refs/heads/{at}\n")).collect();
    if !workshop.there(&[], &[&FETCH[..], &[LAST, "--stdin", "--", address]].concat()).talking().input(branches).attempt()?.ok() {
        return fail("Git could not bring the files. Nothing was changed.");
    }
    let names: Vec<&str> = wanted.iter().map(|(from, _)| from.as_str()).collect();
    let source = public(address);
    let mut done = Vec::new();
    let mut new = String::new();
    for ((from, name), arrived) in wanted.iter().zip(workshop.pass_on(&names)?) {
        let message = arrived.message(&format!("Import Layer {name}"), source.as_deref(), &format!("layer/{from}"));
        let commit = repo.git(["commit-tree", &arrived.tree]).input(message).run()?.line();
        new.push_str(&format!("create refs/heads/layer/{name} {commit}\n"));
        let version = if arrived.about { version_at(repo, &commit)? } else { None };
        done.push(Imported { name: name.clone(), files: arrived.files, version });
    }
    repo.git(["update-ref", "-m", "git layer import", "--stdin"]).input(new).run()?;
    Ok(done)
}

/// Where a layer came from, at the end of the message of the commit that brought it. Without an address, it came from a folder of
/// this computer. The tree has the files as they came: when it is not the one of that commit, somebody changed the commit, and
/// the difference is theirs.
pub const SOURCE: &str = "GitLayer-Source";
pub const BRANCH: &str = "GitLayer-Branch";
pub const COMMIT: &str = "GitLayer-Commit";
pub const TREE: &str = "GitLayer-Tree";

/// What every `git fetch` of a layer has in common.
pub const FETCH: [&str; 5] = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance"];
/// To bring files: of the history, only the last commit comes.
pub const LAST: &str = "--depth=1";

/// The files of a layer of another repository, which are already in this one.
pub struct Arrived {
    /// The commit that has them there.
    pub commit: String,
    pub tree: String,
    /// How many go to the project.
    pub files: usize,
    /// One more, `ABOUT`, stays in the branch.
    pub about: bool,
}

impl Arrived {
    /// The message of the commit that has these files here.
    pub fn message(&self, title: &str, source: Option<&str>, branch: &str) -> String {
        let source = source.map_or_else(String::new, |address| format!("{SOURCE}: {address}\n"));
        format!("{title}\n\n{source}{BRANCH}: {branch}\n{COMMIT}: {}\n{TREE}: {}\n", self.commit, self.tree)
    }
}

/// The branch of the commit that has every layer.
const ALL: &str = "refs/heads/all";

/// A file of that commit. Not the identity of its content, which changes with the object format.
#[derive(PartialEq)]
struct File {
    layer: usize,
    path: String,
    mode: String,
    size: String,
}

/// The files that `git ls-tree -r -l -z` shows.
fn content(listing: Git) -> Result<Vec<File>> {
    let read = |line: &String| {
        let (about, path) = line.split_once('\t')?;
        let (layer, path) = path.split_once('/')?;
        let about: Vec<&str> = about.split_whitespace().collect();
        let [mode, _, _, size] = about[..] else { return None };
        Some(File { layer: layer.parse().ok()?, path: path.to_owned(), mode: mode.to_owned(), size: size.to_owned() })
    };
    listing.run()?.list().iter().map(|line| read(line).ok_or_else(|| Error(format!("Git gave an answer that GitLayer does not know: {line}")))).collect()
}

/// Removes what an import that was interrupted left.
pub fn clear(core: &GitLayer) -> Result<()> {
    let repo = &core.repo;
    for folder in files::subfolders(&repo.common_dir)? {
        if let Some(process) = folder.strip_prefix(WORKSHOP)
            && process.chars().all(|sign| sign.is_ascii_digit() || sign == '-')
            && !running(&process.replace('-', " "))
        {
            files::remove_folder(&files::join(&repo.common_dir, &folder));
        }
    }
    Ok(())
}

/// A folder with two repositories: one for what comes from there, and one that passes it on. The second one writes the objects
/// straight into this repository, and the rest, such as the report when Git fails, in the folder. Nothing of it stays.
pub struct Workshop<'a> {
    pub repo: &'a Repo,
    path: String,
}

impl<'a> Workshop<'a> {
    pub fn new(repo: &'a Repo) -> Self {
        Self { repo, path: files::join(&repo.common_dir, &format!("{WORKSHOP}{}", myself().replace(' ', "-"))) }
    }

    /// Makes one repository. Its object format is the one of this commit.
    pub fn make(&self, place: &str, commit: &str) -> Result<()> {
        let format = if commit.len() == 64 { "sha256" } else { "sha1" };
        let path = files::join(&self.path, place);
        self.repo.git(["init", "--quiet", "--bare", "--template=", &format!("--object-format={format}"), &path]).run().map(drop)
    }

    /// Makes the two that `pass_on` uses. `commit`: any of the other repository.
    pub fn open(&self, commit: &str) -> Result<()> {
        self.make("there", commit)?;
        // Any name gives an identity of the length that this repository uses.
        self.make("here", &self.repo.git(["hash-object", "--stdin"]).input("").run()?.line())
    }

    pub fn there(&self, config: &[&str], args: &[&str]) -> Git<'a> {
        self.git("there", config, args)
    }

    /// Takes to this repository the files that the branches `0`, `1` and so on of `there` have. `names`: theirs, for a message.
    pub fn pass_on(&self, names: &[&str]) -> Result<Vec<Arrived>> {
        // One commit with a folder for each layer: whatever their own commits have, such as a signature, stays behind.
        let trees = (0..names.len())
            .map(|at| Ok(format!("040000 tree {}\t{at}\n", self.there(&[], &["rev-parse", &format!("refs/heads/{at}^{{tree}}")]).run()?.line())));
        let trees = trees.collect::<Result<String>>()?;
        let all = self.there(&[], &["mktree"]).input(trees).run()?.line();
        let brought = content(self.there(&[], &["ls-tree", "-r", "-l", "-z", &all]))?;
        let settings = ["user.name=GitLayer", "user.email=gitlayer@localhost", "i18n.commitEncoding=UTF-8"];
        let commit = self.there(&settings, &["commit-tree", &all]).input("Files of the layers\n").run()?.line();
        let other_format = commit.len() != self.here(&[], &["hash-object", "--stdin"]).input("").run()?.line().len();
        if other_format && let Some(module) = brought.iter().find(|file| file.mode == "160000") {
            return fail(format!(
                "Layer {} has a submodule, {}, and Git cannot bring one between a repository that uses SHA-1 and one that uses SHA-256. Nothing was changed.",
                names[module.layer],
                plain(&module.path)
            ));
        }
        self.there(&[], &["update-ref", ALL, &commit]).run()?;
        // With core.ignorecase, which is usual on Windows, README.md and readme.md would become one file.
        relay(self.there(&[], &["fast-export", "--use-done-feature", ALL]), self.here(&["core.ignorecase=false"], &["fast-import", "--quiet", "--done"]))
            .map_err(|Error(message)| Error(format!("{}\nGit could not bring these files to this computer. Nothing was changed.", plain(&message))))?;
        let commit = self.here(&[], &["rev-parse", "--verify", ALL]).run()?.line();
        if content(self.repo.git(["ls-tree", "-r", "-l", "-z", &commit]))? != brought {
            return fail("Git did not bring the files as they are there. Nothing was changed.");
        }
        let arrived = (0..names.len()).map(|at| {
            let (about, files): (Vec<&File>, Vec<&File>) = brought.iter().filter(|file| file.layer == at).partition(|file| file.path == ABOUT);
            // A layer without files has no folder in that commit.
            let empty = about.is_empty() && files.is_empty();
            let tree = if empty { self.repo.git(["mktree"]) } else { self.repo.git(["rev-parse", "--verify", &format!("{commit}:{at}")]) };
            // What came, and not what the address had when it was asked: somebody can have sent a commit in between.
            let theirs = self.there(&[], &["rev-parse", "--verify", &format!("refs/heads/{at}")]);
            Ok(Arrived { commit: theirs.run()?.line(), tree: tree.run()?.line(), files: files.len(), about: !about.is_empty() })
        });
        arrived.collect()
    }

    fn here(&self, config: &[&str], args: &[&str]) -> Git<'a> {
        self.git("here", config, args).objects(files::join(&self.repo.common_dir, "objects"))
    }

    pub fn git(&self, place: &str, config: &[&str], args: &[&str]) -> Git<'a> {
        let place = format!("--git-dir={}", files::join(&self.path, place));
        self.repo.git_with(config, std::iter::once(place.as_str()).chain(args.iter().copied()))
    }
}

impl Drop for Workshop<'_> {
    fn drop(&mut self) {
        files::remove_folder(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::public;

    #[test]
    fn the_address_in_the_layer_has_no_secrets() {
        for (given, kept) in [
            ("https://github.com/ana/templates", "https://github.com/ana/templates"),
            ("https://ana:secret@github.com/ana/templates.git", "https://github.com/ana/templates.git"),
            ("https://ghp_token@github.com/ana/templates", "https://github.com/ana/templates"),
            ("HTTPS://ana:a@b@host:8443/x", "https://host:8443/x"),
            ("https://host/x.git?private_token=secret", "https://host/x.git"),
            ("https://ana:secret@host?token=a/b", "https://host"),
            ("https://host/@scope/x", "https://host/@scope/x"),
            ("ssh://git@host:22/x", "ssh://git@host:22/x"),
            ("ssh://git:secret@host/x", "ssh://git@host/x"),
            ("git@github.com:ana/templates.git", "git@github.com:ana/templates.git"),
        ] {
            assert_eq!(public(given).as_deref(), Some(kept), "{given}");
        }
    }

    #[test]
    fn the_address_of_a_folder_is_not_kept() {
        for given in
            ["C:/Dev/x", "C:\\Dev\\x", "/home/ana/x", "//server/share/x", "file:///C:/x", "./a:b", "ext::sh -c x", "-uC:/x", "https://host/x\nOther: y"]
        {
            assert_eq!(public(given), None, "{given}");
        }
    }
}
