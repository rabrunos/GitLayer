//! Knows where an imported layer came from, asks there for something new, and joins it with what the user did.
//!
//! The commit that brings files says where they came from, and the next one is its child. So to Git an update is a branch like
//! any other, and it is joined with the commits of the user by an ordinary merge. Everything is ready before the branch moves.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::Duration;

use crate::engine::{ABOUT, FileChange, GitLayer, about_entry, version_at, version_in, version_question, with_about};
use crate::git::{Git, Output, Repo, both, each};
use crate::import::{self, BRANCH, COMMIT, FETCH, LAST, SOURCE, TREE, Workshop, public};
use crate::{Result, fail, plain};

/// How long an address has to answer, and to send the files.
const ANSWER: Duration = Duration::from_secs(20);
const SEND: Duration = Duration::from_secs(180);

/// To say what the author did, without the files. An update with more than this is told by its last commits.
const HISTORY: &str = "--depth=50";

/// Where the files of a layer came from.
pub struct Origin {
    /// The commit of this repository that brought them, and its date.
    pub import: String,
    pub date: String,
    pub address: Option<String>,
    /// The branch and the commit there. GitLayer 0.2.0 did not write them.
    pub branch: Option<String>,
    pub commit: Option<String>,
    /// The files as they came, when the import says it.
    tree: Option<String>,
    /// The import is as GitLayer made it. In a changed one, such as by `git commit --amend`, there is work of the user.
    whole: bool,
}

impl Origin {
    fn place(&self) -> Option<Place> {
        Some((self.branch.clone()?, self.commit.clone()?))
    }
}

/// The last import in the history of a layer. Nothing when it was not imported.
pub fn origin(repo: &Repo, tip: &str) -> Result<Option<Origin>> {
    let trailers = [SOURCE, BRANCH, COMMIT, TREE].map(|key| format!("%x00%(trailers:key={key},valueonly,separator=%x20)")).concat();
    let (format, known) = (format!("--format=%H%x00%T%x00%P%x00%cI%x00%s{trailers}"), format!("--grep=^{COMMIT}: "));
    // By the order of the commits and not by their dates: the clock of a computer can be wrong.
    let ask = ["log", "-z", "--topo-order", "--no-show-signature", "--basic-regexp", &known, "--grep=^Import Layer ", &format, tip, "--"];
    let answer = repo.git(ask).run()?;
    let text = answer.text();
    let fields: Vec<&str> = text.split('\0').collect();
    for [commit, tree, parents, date, title, source, branch, theirs, came] in fields.as_chunks::<9>().0 {
        let some = |text: &str| Some(text.to_owned());
        let origin = |address, branch, theirs, tree, whole| Origin {
            import: (*commit).to_owned(),
            date: (*date).to_owned(),
            address,
            branch,
            commit: theirs,
            tree,
            whole,
        };
        if is_commit(theirs) && branch.starts_with("layer/") && is_commit(came) {
            // A commit can have come from another person, with any text in it.
            let address = some(source).filter(|address| public(address).as_ref() == Some(address));
            return Ok(Some(origin(address, some(branch), some(theirs), some(came), came == tree)));
        }
        if parents.is_empty() && title.starts_with("Import Layer ") {
            return Ok(Some(origin(None, None, None, None, false)));
        }
    }
    Ok(None)
}

/// The commit of an import of GitLayer 0.2.0, which did not write in it how the files came, and these files. The log of the branch
/// has it, also after `git commit --amend`; in another clone, or after some months, it does not.
fn first_import(repo: &Repo, name: &str) -> Result<Option<(String, String)>> {
    let log = repo.git(["log", "-g", "--format=%H%x00%T%x00%P%x00%gs", &format!("refs/heads/layer/{name}"), "--"]).attempt()?;
    let text = log.text();
    let made = text.lines().filter(|_| log.ok()).map(|line| line.split('\0').collect::<Vec<_>>());
    Ok(made
        .filter_map(|line| if let [commit, tree, "", "git layer import"] = line[..] { Some((commit.to_owned(), tree.to_owned())) } else { None })
        .next_back())
}

fn is_commit(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|letter| matches!(letter, b'0'..=b'9' | b'a'..=b'f'))
}

/// What the origin of a layer answered.
pub struct Checked {
    pub name: String,
    /// The version that was imported, and not one that the user gave to the layer after that.
    pub version: Option<String>,
    pub origin: Origin,
    pub news: Option<News>,
    /// Why it was not possible to know.
    pub error: Option<String>,
}

#[derive(Clone)]
pub struct News {
    pub commit: String,
    pub version: Option<String>,
    pub history: History,
}

/// What the author did, with the last commit first. Merges are not in it: they only join the others.
#[derive(Clone, Default)]
pub struct History {
    pub commits: Vec<Change>,
    /// These are all the commits after the one that was imported. If not, they are only the last ones: there are many more, or
    /// the author wrote the history again.
    pub whole: bool,
}

#[derive(Clone)]
pub struct Change {
    pub commit: String,
    pub date: String,
    /// The first line of the message, as the author wrote it.
    pub title: String,
}

/// Asks the origins of all the imported layers, at the same time. One that does not answer does not stop the others.
pub fn check(core: &GitLayer) -> Result<Vec<Checked>> {
    import::clear(core)?;
    let repo = &core.repo;
    let read = each(&core.layers(), |(name, tip)| -> Result<Option<Checked>> {
        let Some(origin) = origin(repo, tip)? else { return Ok(None) };
        Ok(Some(Checked { name: (*name).clone(), version: version_at(repo, &origin.import)?, origin, news: None, error: None }))
    });
    let mut layers: Vec<Checked> = read.into_iter().filter_map(Result::transpose).collect::<Result<_>>()?;
    let addresses: Vec<String> = layers.iter().filter_map(|layer| layer.origin.address.clone()).collect::<BTreeSet<_>>().into_iter().collect();
    let workshop = Workshop::new(repo);
    let places: Vec<(usize, &String)> = addresses.iter().enumerate().collect();
    let answers = each(&places, |(place, address)| {
        let from_there = layers.iter().filter(|layer| layer.origin.address.as_ref() == Some(*address));
        let wanted: Vec<Place> = from_there.filter_map(|layer| layer.origin.place()).collect();
        look(&workshop, &place.to_string(), address, &wanted)
    });
    let answers: HashMap<&String, Result<HashMap<Place, News>>> = addresses.iter().zip(answers).collect();
    for layer in &mut layers {
        let (Some(address), Some(place)) = (&layer.origin.address, layer.origin.place()) else { continue };
        match answers.get(address) {
            Some(Ok(there)) => match there.get(&place) {
                Some(news) => layer.news = Some(news.clone()).filter(|news| news.commit != place.1),
                None => layer.error = Some(format!("The branch {} is not there any more.", place.0)),
            },
            Some(Err(crate::Error(message))) => layer.error = Some(message.clone()),
            None => {}
        }
    }
    Ok(layers)
}

/// What happened after the commit that is known, in a repository that has only a part of the history.
fn history<'a>(git: impl Fn(&[&str]) -> Git<'a>, known: Option<&str>, last: &str) -> Result<History> {
    let mut whole = None;
    if let Some(known) = known
        && git(&["merge-base", "--is-ancestor", known, last]).offline().attempt()?.ok()
    {
        whole = Some(format!("{known}..{last}"));
    }
    let range = whole.as_deref().unwrap_or(last);
    let ask = ["log", "-z", "--topo-order", "--no-merges", "--no-show-signature", "--encoding=UTF-8", "--format=%H%x00%cI%x00%s", range, "--"];
    let answer = git(&ask).offline().run()?;
    let text = answer.text();
    let fields: Vec<&str> = text.split('\0').collect();
    let commits = fields.as_chunks::<3>().0.iter().map(|[commit, date, title]| Change {
        commit: (*commit).to_owned(),
        date: (*date).to_owned(),
        title: (*title).to_owned(),
    });
    Ok(History { commits: commits.collect(), whole: whole.is_some() })
}

/// The branch where a layer came from, and the commit that it had.
type Place = (String, String);

/// What these branches have at this address now. The version and the history are only read when the commit is not the one that
/// is known.
fn look(workshop: &Workshop, place: &str, address: &str, wanted: &[Place]) -> Result<HashMap<Place, News>> {
    let answer = workshop.repo.git(import::question(address)).alone(ANSWER).attempt()?;
    if !answer.ok() {
        return fail(reason(&answer));
    }
    let there = import::layers_in(&answer);
    let mut found = HashMap::new();
    let mut new: BTreeMap<&str, Vec<&Place>> = BTreeMap::new();
    for from in wanted {
        let (branch, known) = from;
        let Some(commit) = branch.strip_prefix("layer/").and_then(|name| there.get(name)) else { continue };
        found.insert(from.clone(), News { commit: commit.clone(), version: None, history: History::default() });
        if commit != known {
            new.entry(branch).or_default().push(from);
        }
    }
    if let Some(commit) = there.values().next().filter(|_| !new.is_empty()) {
        workshop.make(place, commit)?;
        let specs: Vec<String> = new.keys().enumerate().map(|(at, branch)| format!("+refs/heads/{branch}:refs/heads/{at}")).collect();
        // The file with the version is a small one.
        let fetch: Vec<&str> = FETCH.into_iter().chain([HISTORY, "--filter=blob:limit=1k", "--", address]).chain(specs.iter().map(String::as_str)).collect();
        let answer = workshop.git(place, &[], &fetch).alone(SEND).attempt()?;
        if !answer.ok() {
            return fail(reason(&answer));
        }
        for (at, layers) in new.values().enumerate() {
            let arrived = format!("refs/heads/{at}");
            let ask = version_question(&arrived);
            let version = version_in(&workshop.git(place, &[], &ask.each_ref().map(String::as_str)).offline().attempt()?);
            let commit = workshop.git(place, &[], &["rev-parse", "--verify", &arrived]).run()?.line();
            for from in layers {
                let history = history(|args| workshop.git(place, &[], args), Some(&from.1), &commit)?;
                found.insert((*from).clone(), News { commit: commit.clone(), version: version.clone(), history });
            }
        }
    }
    Ok(found)
}

/// Why Git could not use the network, in one line.
fn reason(answer: &Output) -> String {
    let lines = || answer.err.lines().map(str::trim).filter(|line| !line.is_empty());
    let line = lines().rev().find_map(|line| line.strip_prefix("fatal: ").or_else(|| line.strip_prefix("error: "))).or_else(|| lines().next_back());
    plain(line.unwrap_or("Git did not say why."))
}

/// What the user asks for.
pub struct Request<'a> {
    pub name: &'a str,
    /// The name of the layer there, when it is another one.
    pub there: Option<&'a str>,
    pub from: Option<&'a str>,
    /// The commit that the user saw.
    pub to: Option<&'a str>,
    /// Somebody can type a password.
    pub person: bool,
    /// The user is going to read what the author did.
    pub told: bool,
}

/// An update that is ready. Nothing changed yet.
pub struct Plan {
    /// The last commit of the layer.
    pub tip: String,
    pub version: Option<String>,
    pub news: News,
    /// What changes in the layer or, when Git cannot join both, what the author changed.
    pub files: Vec<FileChange>,
    /// What the user committed since the import.
    pub yours: Vec<String>,
    /// The address that the layer did not have yet.
    pub learned: Option<String>,
    pub result: Joined,
    trees: [String; 2],
}

pub enum Joined {
    /// The commit where the layer goes. `dropped`: what the user did in `ABOUT`, and that gives way to the one of the author.
    Ready {
        commit: String,
        dropped: Option<String>,
    },
    ByHand(ByHand),
}

/// What is missing for the user to join both.
pub struct ByHand {
    /// Files that both changed in the same place. None when this Git cannot tell.
    pub files: Vec<String>,
    /// The commits to merge, in this order. The first one, when there are two, only says what the import had.
    pub commits: Vec<String>,
}

impl Plan {
    /// Only what the layer knows about its origin changes.
    pub fn same_files(&self) -> bool {
        self.files.is_empty() && self.trees[0] == self.trees[1]
    }

    /// The changes, as Git shows them. The programs that the user has for that would receive text of another person.
    pub fn diff(&self, repo: &Repo) -> Result<String> {
        let [old, new] = &self.trees;
        Ok(repo.git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", old, new, "--"]).run()?.text().into_owned())
    }
}

/// Brings what is new and joins it with the layer, outside of its branch. The answer is nothing when there is nothing new.
pub fn prepare(core: &GitLayer, ask: &Request) -> Result<Option<Plan>> {
    import::clear(core)?;
    let (repo, name) = (&core.repo, ask.name);
    let tip = core.tip(name)?;
    let Some(mut origin) = origin(repo, &tip)? else {
        return fail(format!(
            "Layer {name} was not imported, so it has no other project to follow. To bring the commits of the people who share it: git pull origin layer/{name}:layer/{name}"
        ));
    };
    let Some(address) = ask.from.map(|from| import::resolve(core, from)).transpose()?.or_else(|| origin.address.clone()) else {
        return fail(format!("Layer {name} does not know where it came from. Say it: git layer update {name} --from <address>"));
    };
    let branch = ask.there.map(|there| format!("layer/{there}")).or_else(|| origin.branch.clone()).unwrap_or_else(|| format!("layer/{name}"));
    let reach = |git: Git<'_>, limit| if ask.person { git.talking().attempt() } else { git.alone(limit).attempt() };

    let answer = reach(repo.git(import::question(&address)), ANSWER)?;
    if !answer.ok() {
        let why = if answer.err.is_empty() { String::new() } else { format!(" {}", reason(&answer)) };
        return fail(format!("Git could not read {address}.{why}\nNothing was changed."));
    }
    let there = import::layers_in(&answer);
    let last = branch.strip_prefix("layer/").and_then(|name| there.get(name));
    let Some(wanted) = ask.to.map(str::to_owned).or_else(|| last.cloned()) else {
        let known = there.keys().map(String::as_str).collect::<Vec<_>>().join(", ");
        let other = if known.is_empty() {
            String::new()
        } else {
            format!(" It has: {known}\nTo use one of them: git layer update <name there>:{name} --from {address}")
        };
        return fail(format!("{address} has no branch {branch}.{other}"));
    };
    if !is_commit(&wanted) {
        return fail(format!("--to takes the whole commit, as git layer update {name} shows it."));
    }
    // An address that is not kept, such as a folder, does not take the place of the one that is known.
    let source = public(&address).or_else(|| origin.address.clone());
    let learned = source.clone().filter(|source| origin.address.as_ref() != Some(source));
    if origin.commit.as_ref() == Some(&wanted) && learned.is_none() {
        return Ok(None);
    }

    let workshop = Workshop::new(repo);
    workshop.open(&wanted)?;
    let fetch = |what: &str| -> Result<bool> {
        let spec = format!("+{what}:refs/heads/0");
        let args: Vec<&str> = FETCH.into_iter().chain([LAST, "--", &address, &spec]).collect();
        Ok(reach(workshop.there(&[], &args), SEND)?.ok())
    };
    // The files come without the history. What tells it goes to another place, and never asks for a password.
    let tell = || -> Result<History> {
        workshop.make("told", &wanted)?;
        let spec = format!("+refs/heads/{branch}:refs/heads/0");
        let args: Vec<&str> = FETCH.into_iter().chain([HISTORY, "--filter=blob:none", "--", &address, &spec]).collect();
        workshop.git("told", &[], &args).alone(ANSWER).run()?;
        history(|args| workshop.git("told", &[], args), origin.commit.as_deref(), &wanted)
    };
    let (told, brought) = both(
        // An update does not depend on it.
        || if ask.told && origin.commit.as_ref() != Some(&wanted) { tell().unwrap_or_default() } else { History::default() },
        // Some servers only give the last commit, and only by the name of its branch.
        || Ok((ask.to.is_some() && fetch(&wanted)?) || (last.is_some() && fetch(&format!("refs/heads/{branch}"))?)),
    );
    let brought = brought?;
    let arrived = if brought { workshop.pass_on(&[branch.as_str()])?.pop() } else { None };
    let Some(arrived) = arrived.filter(|arrived| ask.to.is_none() || arrived.commit == wanted) else {
        return fail(match ask.to {
            Some(to) => format!("{address} does not have the commit {to} any more. Nothing was changed. To see what it has now: git layer update {name}"),
            None => "Git could not bring the files. Nothing was changed.".to_owned(),
        });
    };
    drop(workshop);

    let commit = |tree: &str, parents: &[&str], message: String| -> Result<String> {
        let parents = parents.iter().flat_map(|parent| ["-p", parent]);
        Ok(repo.git(["commit-tree", tree].into_iter().chain(parents)).input(message).run()?.line())
    };
    let own = repo.git(["rev-parse", "--verify", &format!("{tip}^{{tree}}")]).run()?.line();
    if origin.tree.is_none()
        && let Some((commit, tree)) = first_import(repo, name)?
    {
        origin.whole = commit == origin.import;
        origin.tree = Some(tree);
    }
    // The files as they came say what the user changed since then. Without them, all of it counts as the user's.
    let came = match &origin.tree {
        Some(tree) if origin.whole || repo.git(["cat-file", "-e", &format!("{tree}^{{tree}}")]).offline().attempt()?.ok() => tree.clone(),
        _ => repo.git(["mktree"]).run()?.line(),
    };
    let (base, mine) = if origin.whole {
        (origin.import.clone(), tip.clone())
    } else {
        let base = commit(&came, &[], format!("Files of Layer {name} as they were imported\n"))?;
        let mine = commit(&own, &[&tip, &base], format!("Keep what changed in Layer {name} since the import\n"))?;
        (base, mine)
    };
    let title = format!("Update Layer {name}");
    let new = commit(&arrived.tree, &[&base], arrived.message(&title, source.as_deref(), &branch))?;
    let (version, news) = (version_at(repo, &origin.import)?, News { commit: arrived.commit.clone(), version: version_at(repo, &new)?, history: told });

    let (result, tree) = if mine == base {
        (Joined::Ready { commit: new, dropped: None }, arrived.tree.clone())
    } else {
        match join(repo, [&came, &own, &arrived.tree], &mine, &new)? {
            Merge::Joined { tree, replaced } => {
                let own = if replaced { version_at(repo, &tip)? } else { None };
                let dropped = replaced.then(|| match own.filter(|own| ![&version, &news.version].map(Option::as_ref).contains(&Some(own))) {
                    Some(own) => format!("You had given it version {own}. The one of the author takes its place."),
                    None => {
                        format!("You had changed {ABOUT}, where its version is. The one of the author takes its place. To see yours: git show {tip}:{ABOUT}")
                    }
                });
                (Joined::Ready { commit: commit(&tree, &[&mine, &new], format!("Join the update of Layer {name}\n"))?, dropped }, tree)
            }
            Merge::Conflict(files) => {
                let commits = if mine == tip { vec![new] } else { vec![mine, new] };
                (Joined::ByHand(ByHand { files, commits }), arrived.tree.clone())
            }
        }
    };
    let from = if matches!(result, Joined::ByHand(_)) { came.clone() } else { own.clone() };
    let files = changed(repo, &from, &tree)?;
    let yours = changed(repo, &came, &own)?.into_iter().map(|file| file.path).collect();
    Ok(Some(Plan { tip, version, news, files, yours, learned, result, trees: [from, tree] }))
}

/// The files that are different in these trees. `ABOUT` is not one of them: it does not go to the project.
fn changed(repo: &Repo, old: &str, new: &str) -> Result<Vec<FileChange>> {
    let found = repo.git(["diff-tree", "-r", "--name-status", "--no-renames", "-z", old, new]).run()?.list();
    let found = found.as_chunks::<2>().0.iter().filter(|[_, path]| path != ABOUT);
    Ok(found.map(|[status, path]| FileChange { status: status.chars().next().unwrap_or('M'), path: path.clone() }).collect())
}

/// What came out of a merge.
enum Merge {
    /// The files of both. `replaced`: the `ABOUT` of the author took the place of the one of the user.
    Joined { tree: String, replaced: bool },
    /// The files that both changed in the same place. None when this Git is older than 2.38, the first that merges without a folder.
    Conflict(Vec<String>),
}

/// Joins what the user and the author did. `came`, `own` and `theirs` are the files of the import, of the user and of the author.
fn join(repo: &Repo, [came, own, theirs]: [&String; 3], mine: &str, new: &str) -> Result<Merge> {
    let joined = |tree: &String| Ok(Merge::Joined { tree: tree.clone(), replaced: false });
    // Without a change on one of the sides there is nothing to join, and any Git can do it.
    if own == came {
        return joined(theirs);
    }
    if theirs == came || theirs == own {
        return joined(own);
    }
    let answer = repo.git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", mine, new]).attempt()?;
    match (answer.code, answer.list().as_slice()) {
        (0, [tree, ..]) => joined(tree),
        // It is not in the project, where a person could solve it, and it has nothing but what the author says of the layer.
        (1, [tree, only]) if only == ABOUT => Ok(Merge::Joined { tree: with_about(repo, tree, about_entry(repo, new)?)?, replaced: true }),
        (1, [_, files @ ..]) => Ok(Merge::Conflict(files.to_vec())),
        (129, _) => Ok(Merge::Conflict(Vec::new())),
        _ => fail(format!("{}\nGit could not join the update with your commits. Nothing was changed.", answer.err)),
    }
}
