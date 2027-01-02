//! Commands and messages.

mod engine;
mod files;
mod git;
mod import;
mod json;
mod push;
mod update;

use std::io::{self, BufRead, IsTerminal, Write};

use engine::{Conflict, FileChange, GitLayer, LayerStatus, SwitchReport, edits_of, layer_name, list, literal_list};
use json::Json;
use push::Place;
use update::{Checked, History, Joined, News, Plan, Request};

/// A message for the user: what happened and how to continue.
#[derive(Debug)]
pub struct Error(String);

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    fn at(path: &str, error: &io::Error) -> Self {
        Self(format!("{path}: {error}"))
    }
}

fn fail<T>(message: impl Into<String>) -> Result<T> {
    Err(Error(message.into()))
}

const HELP: &str = "GitLayer — use layer/<name> branches as layers on top of the current branch
  git layer create <name>                 create the empty branch layer/<name>
  git layer on <name>                     put the layer's files into the project
  git layer off <name>                    take the files out; the branch stays
  git layer import <address> <name>...    bring the files of layers from another repository
  git layer import <address> [--all]      show the layers it has, or bring all of them
  git layer check [--json]                see which imported layers have something new where they came from
  git layer update <name>                 see what is new in one of them, and bring it if you agree
      --diff [--json]                     only show the changes
      --to <commit>                       bring this commit, without asking
      --from <address>                    where the layer came from, when it does not know or that changed
  git layer list|status [--json] [--read-only]
  git layer add [-f] <name> [path...]     (default: . in the current folder)
  git layer commit <name> [git commit options]
  git layer commit                        go through the layers that have staged files
  git layer push <name>...                send the commits of these layers, as git push origin layer/<name> does
  git layer push                          send what is new in all the layers that are already there
  git layer diff|restore|log <name> [Git options]
  git layer version <name> [<version>]    show the version of a layer, or give it a new one
  git layer version                       show the version of GitLayer
  git layer --cwd <folder> <command>

A layer is still a branch: git switch layer/<name> selects it as usual.
";

/// A text of another person, without what a terminal would follow: characters that move the cursor, change the title or the
/// colors, or show the letters in another order.
pub fn plain(text: &str) -> String {
    let hidden = |letter: char| matches!(letter, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let shown = |letter: char| matches!(letter, '\n' | '\t') || !(letter.is_control() || hidden(letter));
    text.replace("\r\n", "\n").chars().map(|letter| if shown(letter) { letter } else { '\u{fffd}' }).collect()
}

/// Prints a line. The reader may be gone, as in `git layer status | head`; that is not an error.
fn say(text: &str) {
    let _ = writeln!(io::stdout(), "{text}");
}

fn warn(text: &str) {
    let _ = writeln!(io::stderr(), "{text}");
}

fn describe(layer: &LayerStatus) -> String {
    if layer.selected {
        return "selected as the current branch".to_owned();
    }
    if !layer.remotes.is_empty() {
        return format!("available on {}", layer.remotes.join(", "));
    }
    let in_stash = "edits of yours are in git stash: run on to put them back";
    if !layer.active {
        return if layer.in_stash { format!("inactive; {in_stash}") } else { "inactive".to_owned() };
    }
    let missing = layer.modified.iter().filter(|file| file.status == 'D').count();
    let conflicts = layer.conflicts.len();
    let mut notes = vec![format!("{} staged", layer.staged.len()), format!("{} modified", layer.modified.len().saturating_sub(missing + conflicts))];
    for (count, what) in [(missing, "missing"), (conflicts, "in conflict"), (layer.hidden.len(), "hidden")] {
        if count > 0 {
            notes.push(format!("{count} {what}"));
        }
    }
    if layer.outdated {
        notes.push("the branch moved: run on again".to_owned());
    }
    if layer.interrupted {
        notes.push("interrupted: run on or off again".to_owned());
    }
    if layer.in_stash {
        notes.push(in_stash.to_owned());
    }
    format!("active; {}", notes.join(", "))
}

/// How to finish an update that changed the same place as the user's edits. `unmarked`: only the update's version is on disk.
fn explain_conflict(name: &str, conflicts: &[Conflict], unmarked: &[String]) -> String {
    let some = |wanted: &dyn Fn(&&Conflict) -> bool| list(conflicts.iter().filter(wanted).map(|item| &item.path));
    let (files, taken) = (some(&|item| !item.taken && !item.missing), some(&|item| item.taken));
    let (deleted, kept) = (some(&|item| !item.taken && !item.missing && item.deleted), some(&|item| !item.taken && !item.deleted));
    let mut lines = Vec::new();
    if !files.is_empty() {
        lines.push("  The layer was updated, and the update changed the same place as your edits. To finish:".to_owned());
        let all = conflicts.iter().filter(|item| !item.taken && !item.missing).all(|item| unmarked.contains(&item.path));
        if !all {
            lines.push("    1. open each file in conflict and keep what you want (in text files Git marked both versions with <<<<<<< and >>>>>>>)".to_owned());
        }
        if !unmarked.is_empty() {
            let (start, which) = (if all { "    1. " } else { "       " }, list(unmarked));
            lines.push(format!("{start}Git could not mark both versions in {which}: on disk there is only the update's"));
            lines.push(format!("       to use yours: git layer restore {name} --theirs {}", literal_list(unmarked)));
        }
        if !deleted.is_empty() {
            lines.push(format!("       the update deleted {deleted}: delete the file too, or leave it to keep your version"));
        }
        lines.push(format!("    2. git layer add {name} {files}"));
        lines.push(format!("    3. git layer commit {name} -m \"message\""));
    }
    let missing = |deleted: bool| conflicts.iter().filter(move |item| item.missing && !item.taken && item.deleted == deleted).map(|item| &item.path);
    if missing(false).next().is_some() {
        lines.push(format!("  In conflict, and no longer on disk, because of a branch with the same path or of git clean -x: {}", list(missing(false))));
        lines.push(format!("  To bring them back, with both versions marked: git layer restore {name} --merge {}", literal_list(missing(false))));
    }
    if missing(true).next().is_some() {
        lines.push(format!("  In conflict, because the update deleted them and you had edits, and no longer on disk: {}", list(missing(true))));
        lines.push(format!("  To bring your version back: git layer restore {name} --theirs {}", literal_list(missing(true))));
        lines.push(format!("  To accept the deletion: git layer add {name} {}", list(missing(true))));
    }
    if missing(false).chain(missing(true)).next().is_some() {
        lines.push(format!("  A copy of your edits: git stash show -p \"{}\"", edits_of(name)));
    }
    if !kept.is_empty() {
        let kept = literal_list(conflicts.iter().filter(|item| !item.taken && !item.deleted).map(|item| &item.path));
        lines.push(format!("  To give up your edits instead: git layer restore {name} --staged --worktree {kept}"));
    }
    if !taken.is_empty() {
        lines.push(format!("  In conflict, but the file on disk is the one of the selected branch: {taken}"));
        let taken = literal_list(conflicts.iter().filter(|item| item.taken).map(|item| &item.path));
        lines.push(format!("  A copy of your edits: git stash show -p \"{}\"", edits_of(name)));
        lines.push(format!("  To keep only the layer's version: git layer restore {name} --staged {taken}"));
    }
    lines.join("\n")
}

/// Edits that an update put aside and could not put back.
fn explain_waiting(name: &str, entry: &str) -> String {
    [
        format!("{name}: edits of yours from before an update are waiting in {entry}. The same files have other changes, or something else is in their place."),
        format!(
            "  To put them back: commit those changes to the layer, move your file to another place, or switch to a branch without it. Then git layer on {name}"
        ),
        format!("  To see them: git stash show -p \"{entry}\""),
        format!("  If the files already have them, or you no longer want them: git stash drop \"{entry}\""),
    ]
    .join("\n")
}

/// Files that left the disk without `git layer off`: `git clean -x`, or the user deleted them.
fn explain_missing(layer: &LayerStatus) -> String {
    let name = &layer.name;
    // `.` would also undo the other edits.
    let only = layer.modified.iter().all(|file| file.status == 'D');
    [
        "  Some files of the layer are no longer in the project (deleted, or removed by git clean -x).".to_owned(),
        format!("  To bring them back: git layer restore {name} {}", if only { ". (from the root folder of the project)" } else { "<files>" }),
        format!("  If you deleted them on purpose: git layer add {name} <files>"),
    ]
    .join("\n")
}

/// Files of the layer that are hidden for a reason the user probably did not intend.
fn explain_hidden(layer: &LayerStatus) -> Vec<String> {
    let name = &layer.name;
    let mut lines = Vec::new();
    if let Some(first) = layer.hidden.iter().find(|file| file.only_staged) {
        let staged = literal_list(layer.hidden.iter().filter(|file| file.only_staged).map(|file| &file.path));
        let branch = first.by.as_deref().unwrap_or("HEAD");
        lines.push(format!("  Also added to {branch}, with git add -f or because of a ! rule in .gitignore: {staged}"));
        lines.push(format!("  To leave it only in the layer: git rm --cached {staged}, then git layer on {name}"));
    }
    let yours = || layer.hidden.iter().filter(|file| file.by.as_deref() == Some("untracked file"));
    if yours().next().is_some() {
        lines.push(format!("  Files of yours are in the place of the layer's: {}", list(yours().map(|file| &file.path))));
        // The layer cannot have a file and a folder with the same name.
        if yours().any(|file| !file.other_kind) {
            lines.push(format!("  To put yours in the layer: git layer add {name} {}", list(yours().filter(|file| !file.other_kind).map(|file| &file.path))));
        }
        lines.push(format!("  To use the layer's: move yours to another place, then git layer on {name}"));
    }
    lines
}

fn print_unseen(core: &GitLayer, layer: &str) -> Result<()> {
    let files = core.unseen()?;
    if !files.is_empty() {
        say(&format!("Git does not show these files of yours, because a layer has the same paths in another worktree: {}", engine::preview(&files)));
        say(&format!("  To put one of them in a layer: git layer add -f {layer} <file>"));
    }
    Ok(())
}

fn print_overruled(files: &[String]) {
    if !files.is_empty() {
        say(&format!("  git add . also takes these to the project, because of a ! rule in a .gitignore: {}", engine::preview(files)));
    }
}

/// Printed by Git after a switch, so it only speaks when a layer changed.
fn print_switch(reports: &[SwitchReport]) {
    for SwitchReport { name, branch, selected, hidden, unfinished, back } in reports {
        if *selected {
            say(&format!("Layer {name}: its branch was selected, so it is no longer active as a layer."));
        }
        let branch = if branch.is_empty() { "this commit" } else { branch };
        if !unfinished.is_empty() {
            say(&format!(
                "Layer {name}: {branch} has its own version of {}, which was in conflict. What you had done to solve it was replaced. When you leave, git layer status says how to go on.",
                engine::preview(unfinished)
            ));
        }
        if !hidden.is_empty() {
            say(&format!(
                "Layer {name}: {branch} has its own version of {}. The layer's version comes back when you leave; edits that were not in git layer add were replaced.",
                engine::preview(hidden)
            ));
        }
        if !back.is_empty() {
            say(&format!("Layer {name}: back in the project: {}", engine::preview(back)));
        }
    }
}

fn print_status(core: &GitLayer, layers: &[LayerStatus], details: bool) -> Result<()> {
    if layers.is_empty() {
        say("No layers.");
    }
    for layer in layers {
        let name = &layer.name;
        say(&format!("{name}: {}", describe(layer)));
        if !details || layer.interrupted {
            continue;
        }
        for file in &layer.staged {
            say(&format!("  stage {} {}", file.status, file.path));
        }
        for file in &layer.modified {
            say(&if file.status == 'U' { format!("  conflict {}", file.path) } else { format!("  disk {} {}", file.status, file.path) });
        }
        for file in &layer.hidden {
            let why = match &file.by {
                Some(by) => format!("taken by {by}"),
                None => format!("free: git layer on {name} brings it back"),
            };
            say(&format!("  hidden {} ({why})", file.path));
        }
        for line in explain_hidden(layer) {
            say(&line);
        }
        print_overruled(&core.overruled_in(name)?);
        if !layer.conflicts.is_empty() {
            say(&explain_conflict(name, &layer.conflicts, &core.unmarked(name, &layer.conflicts)?));
        }
        if layer.modified.iter().any(|file| file.status == 'D') {
            say(&explain_missing(layer));
        }
    }
    Ok(())
}

/// The answer of `status --json`. Other programs read it: names and meanings stay.
fn status_json(layers: &[LayerStatus]) -> String {
    let texts = |items: &[String]| Json::list(items, |text| text.as_str().into());
    let changes = |items: &[FileChange]| {
        Json::list(items, |item| Json::Object(vec![("status", Json::Text(item.status.to_string())), ("path", item.path.as_str().into())]))
    };
    let layers = Json::list(layers, |layer| {
        Json::Object(vec![
            ("name", layer.name.as_str().into()),
            ("active", layer.active.into()),
            ("selected", layer.selected.into()),
            ("remotes", texts(&layer.remotes)),
            ("outdated", layer.outdated.into()),
            ("interrupted", layer.interrupted.into()),
            ("inStash", layer.in_stash.into()),
            ("files", texts(&layer.files)),
            ("staged", changes(&layer.staged)),
            ("modified", changes(&layer.modified)),
            ("conflicts", Json::list(&layer.conflicts, |item| Json::Object(vec![("path", item.path.as_str().into()), ("deleted", item.deleted.into())]))),
            (
                "hidden",
                Json::list(&layer.hidden, |file| {
                    let mut fields = vec![("path", file.path.as_str().into()), ("by", file.by.as_deref().map_or(Json::Null, Json::from))];
                    if file.only_staged {
                        fields.push(("onlyStaged", true.into()));
                    }
                    Json::Object(fields)
                }),
            ),
        ])
    });
    Json::Object(vec![("layers", layers)]).write()
}

/// Asks in the terminal. The end of the input is an empty answer.
fn ask(question: &str) -> Result<String> {
    let _ = write!(io::stdout(), "{question}");
    let _ = io::stdout().flush();
    let mut answer = String::new();
    match io::stdin().lock().read_line(&mut answer) {
        Ok(_) => Ok(answer.trim().to_owned()),
        Err(error) => fail(format!("The answer could not be read: {error}")),
    }
}

fn commit_pending(core: &mut GitLayer) -> Result<i32> {
    let pending: Vec<LayerStatus> = core.status()?.into_iter().filter(|layer| !layer.staged.is_empty()).collect();
    if pending.is_empty() {
        say("No staged changes in any layer.");
        return Ok(0);
    }
    if !io::stdin().is_terminal() {
        return fail("Interactive commit needs a terminal; use commit <name> -m <message>.");
    }
    for layer in pending {
        say(&format!("\nLayer {}", layer.name));
        for file in &layer.staged {
            say(&format!("  {} {}", file.status, file.path));
        }
        let message = ask("Message (empty stops here): ")?;
        if message.is_empty() || !matches!(ask("Commit? [y/N] ")?.to_lowercase().as_str(), "y" | "yes") {
            return Ok(0);
        }
        let code = core.commit(Some(&layer.name), &["-m".to_owned(), message])?;
        if code != 0 {
            return Ok(code);
        }
    }
    Ok(0)
}

/// `done`: what to say when everything went well.
fn turn_on(core: &mut GitLayer, name: Option<&str>, active: &str) -> Result<i32> {
    let done = core.on(name)?;
    let name = &done.name;
    if let Some(entry) = &done.waiting {
        warn(&explain_waiting(name, entry));
    }
    if !done.unwatched.is_empty() {
        warn(&format!("git-layer: {}\nLayer {name} will not follow branch switches until this is solved. Then run git layer on {name} again.", done.unwatched));
    }
    if !done.conflicts.is_empty() {
        let files = list(done.conflicts.iter().map(|item| &item.path));
        let unmarked = core.unmarked(name, &done.conflicts)?;
        let mut copy = if done.saved { format!("\n  A copy of your edits: git stash show -p \"{}\"", edits_of(name)) } else { String::new() };
        if done.saved && !unmarked.is_empty() {
            // That command does not show what is in a binary file.
            let files = literal_list(&unmarked);
            copy.push_str(&format!(
                "\n  To get your version later, also after git layer add: git layer restore {name} \"--source={}\" {files}",
                edits_of(name)
            ));
        }
        warn(&format!("{name}: updated, with {} in conflict: {files}\n{}{copy}", done.conflicts.len(), explain_conflict(name, &done.conflicts, &unmarked)));
        return Ok(1);
    }
    let hidden = if done.hidden > 0 { format!("; {} files hidden because their path is taken (git layer status)", done.hidden) } else { String::new() };
    say(&format!("{name}: {active}{hidden}"));
    print_overruled(&core.overruled_in(name)?);
    if done.saved {
        say(&format!("  What you had staged, where it was different from the file: git show \"{}^2:<path>\"", edits_of(name)));
    }
    Ok(i32::from(done.waiting.is_some()))
}

fn import_layers(core: &GitLayer, args: &[String]) -> Result<i32> {
    let (options, args): (Vec<&String>, Vec<&String>) = args.iter().partition(|arg| arg.starts_with('-'));
    if let Some(option) = options.iter().find(|option| option.as_str() != "--all") {
        return fail(format!("Unknown option: {option}"));
    }
    let all = !options.is_empty();
    let Some((address, names)) = args.split_first() else {
        return fail("From where? Give the address of the repository, as in git clone, and then the name of the layer.");
    };
    if all && !names.is_empty() {
        return fail("Give the names of the layers or --all, not both.");
    }
    import::clear(core)?;
    let source = import::resolve(core, address)?;
    let there = import::available(core, &source)?;
    let known = || there.keys().map(String::as_str).collect::<Vec<_>>();
    if names.is_empty() && !all {
        say(&format!("Layers in {address}:\n  {}", known().join("\n  ")));
        say(&format!("To import one: git layer import {address} {}\nTo import all: git layer import {address} --all", known()[0]));
        return Ok(0);
    }
    let mut wanted = Vec::new();
    for name in names {
        // As in Git: the name there, and the one here.
        let (from, to) = name.split_once(':').unwrap_or((name, name));
        let [from, to] = [from, to].map(|name| name.strip_prefix("layer/").unwrap_or(name));
        if !there.contains_key(from) {
            return fail(format!("{address} has no layer {from}. It has: {}", known().join(", ")));
        }
        if let Err(Error(message)) = core.refuse_taken_name(to) {
            return fail(format!("{message}\nTo import it with another name: git layer import {address} {from}:<name>"));
        }
        wanted.push((from.to_owned(), to.to_owned()));
    }
    for name in there.keys().filter(|_| all) {
        let same = wanted.iter().find(|(other, _)| engine::mixed_up(other, name));
        let free = same.map_or_else(
            || core.refuse_taken_name(name),
            |(other, _)| fail(format!("On Windows, Git would mix it with {other}, which has different capitals.")),
        );
        match free {
            Ok(()) => wanted.push((name.clone(), name.clone())),
            Err(Error(message)) => say(&format!("{name}: not imported. {message}\n  To import it with another name: git layer import {address} {name}:<name>")),
        }
    }
    if wanted.is_empty() {
        return Ok(0);
    }
    let done = import::import(core, &source, &there, &wanted)?;
    for layer in &done {
        let version = layer.version.as_ref().map_or_else(String::new, |version| format!(", version {version}"));
        say(&format!("{}: imported, {} {}{version}", layer.name, layer.files, if layer.files == 1 { "file" } else { "files" }));
    }
    let name = if let [only] = done.as_slice() { &only.name } else { "<name>" };
    say(&format!("To put the files into the project: git layer on {name}"));
    Ok(0)
}

/// Shows the version of a layer, or gives it a new one.
fn layer_version(core: &mut GitLayer, name: &str, new: Option<&str>) -> Result<()> {
    let shown = name.strip_prefix("layer/").unwrap_or(name);
    let Some(new) = new else {
        match core.version(Some(name))? {
            Some(version) => say(&format!("{shown}: version {version}")),
            None => say(&format!("{shown}: no version\n  To give it one: git layer version {shown} 1.0.0")),
        }
        return Ok(());
    };
    let old = core.set_version(Some(name), new)?;
    if old.as_deref() == Some(new) {
        say(&format!("{shown}: already version {new}"));
        return Ok(());
    }
    let before = old.map_or_else(String::new, |old| format!(" (it was {old})"));
    say(&format!("{shown}: version {new}{before}, in a commit of its own"));
    if !core.repo.git(["remote"]).run()?.line().is_empty() {
        say(&format!("  To publish it: git layer push {shown}"));
    }
    Ok(())
}

/// What is new in a layer, in one line. The version is a label that the author may not use.
fn novelty(old: Option<&str>, news: &News) -> String {
    let History { commits, whole } = &news.history;
    let what = match commits.as_slice() {
        [] => "new commits".to_owned(),
        [only] if *whole => format!("1 new commit, on {}", day(&only.date)),
        [last, ..] => format!("{}new commits, the last one on {}", if *whole { format!("{} ", commits.len()) } else { String::new() }, day(&last.date)),
    };
    let version = match (old, news.version.as_deref()) {
        (old, new) if old == new => String::new(),
        (Some(old), Some(new)) => format!(", version {old} -> {new}"),
        (None, Some(new)) => format!(", now with version {new}"),
        (_, None) => ", now without a version".to_owned(),
    };
    format!("{what}{version}")
}

/// What the author wrote in the last commits.
fn print_history(History { commits, whole }: &History, most: usize) {
    const LONGEST: usize = 100;
    if !whole && !commits.is_empty() {
        say("  The last ones there:");
    }
    for commit in commits.iter().take(most) {
        let title = plain(&commit.title).replace('\n', " ");
        let short: String = title.chars().take(LONGEST).collect();
        say(&format!("  - {}{}", if title.is_empty() { "(no message)" } else { &short }, if short.len() < title.len() { "..." } else { "" }));
    }
    if *whole && commits.len() > most {
        say(&format!("  and {} more", commits.len() - most));
    }
}

/// The day of a date such as 2027-01-01T10:00:00-03:00.
fn day(date: &str) -> &str {
    date.split('T').next().unwrap_or(date)
}

fn print_check(layers: &[Checked]) {
    if layers.is_empty() {
        say("No imported layers. To import one: git layer import <address>");
        return;
    }
    for Checked { name, version, origin, news, error } in layers {
        let own = version.as_ref().map_or_else(String::new, |version| format!(", version {version}"));
        let (state, next) = match (error, news) {
            (Some(error), _) => (format!("could not be checked. {error}"), None),
            (None, Some(news)) => (novelty(version.as_deref(), news), None),
            (None, None) if origin.address.is_some() => (format!("up to date{own}"), None),
            (None, None) if origin.commit.is_some() => (
                format!("imported from a folder of this computer{own}"),
                Some(format!("To see if it has something new: git layer update {name} --from <folder>")),
            ),
            (None, None) => (format!("imported without its origin{own}"), Some(format!("To say it once: git layer update {name} --from <address>"))),
        };
        say(&format!("{name}: {state}"));
        let from = origin.address.as_ref().map_or_else(String::new, |address| format!(" from {address}"));
        let branch = origin.branch.as_ref().map_or_else(String::new, |branch| format!(" ({branch})"));
        say(&format!("  imported on {}{from}{branch}", day(&origin.date)));
        if let Some(news) = news {
            print_history(&news.history, 5);
        }
        if let Some(next) = next {
            say(&format!("  {next}"));
        }
    }
    let new: Vec<&Checked> = layers.iter().filter(|layer| layer.news.is_some()).collect();
    if let [first, rest @ ..] = new.as_slice() {
        say(&format!("\nTo see the changes and update: git layer update {}", if rest.is_empty() { &first.name } else { "<name>" }));
    }
}

fn text_or_null(text: Option<&String>) -> Json {
    text.map_or(Json::Null, |text| text.as_str().into())
}

/// The answer of `check --json`. Other programs read it: names and meanings stay.
fn check_json(layers: &[Checked]) -> String {
    let layers = Json::list(layers, |Checked { name, version, origin, news, error }| {
        let source = vec![
            ("address", text_or_null(origin.address.as_ref())),
            ("branch", text_or_null(origin.branch.as_ref())),
            ("commit", text_or_null(origin.commit.as_ref())),
        ];
        let news = news.as_ref().map(|News { commit, version, history }| {
            let commits = Json::list(&history.commits, |item| {
                Json::Object(vec![("commit", item.commit.as_str().into()), ("date", item.date.as_str().into()), ("title", item.title.as_str().into())])
            });
            // `whole`: these are all the new ones. If not, they are only the last ones there.
            let version = text_or_null(version.as_ref());
            Json::Object(vec![("commit", commit.as_str().into()), ("version", version), ("commits", commits), ("whole", history.whole.into())])
        });
        Json::Object(vec![
            ("name", name.as_str().into()),
            ("version", text_or_null(version.as_ref())),
            ("imported", origin.date.as_str().into()),
            ("source", if origin.commit.is_some() { Json::Object(source) } else { Json::Null }),
            ("update", news.unwrap_or(Json::Null)),
            ("error", text_or_null(error.as_ref())),
        ])
    });
    Json::Object(vec![("layers", layers)]).write()
}

/// The answer of `update --diff --json`. Other programs read it: names and meanings stay.
fn plan_json(name: &str, plan: Option<&Plan>, diff: &str) -> String {
    let texts = |items: &[String]| Json::list(items, |text| text.as_str().into());
    let update = plan.map(|plan| {
        let (joins, conflicts) = match &plan.result {
            Joined::Ready { .. } => (true, [].as_slice()),
            Joined::ByHand(missing) => (false, missing.files.as_slice()),
        };
        let files = Json::list(&plan.files, |item| Json::Object(vec![("status", Json::Text(item.status.to_string())), ("path", item.path.as_str().into())]));
        Json::Object(vec![
            ("commit", plan.news.commit.as_str().into()),
            ("version", text_or_null(plan.news.version.as_ref())),
            ("files", files),
            ("yours", texts(&plan.yours)),
            ("joins", joins.into()),
            ("conflicts", texts(conflicts)),
            ("diff", diff.into()),
        ])
    });
    let version = plan.map_or(Json::Null, |plan| text_or_null(plan.version.as_ref()));
    Json::Object(vec![("name", name.into()), ("version", version), ("update", update.unwrap_or(Json::Null))]).write()
}

fn print_plan(name: &str, plan: &Plan) {
    say(&format!("{name}: {} (commit {})", novelty(plan.version.as_deref(), &plan.news), &plan.news.commit[..7]));
    print_history(&plan.news.history, 20);
    const MOST: usize = 50;
    for file in plan.files.iter().take(MOST) {
        let what = match file.status {
            'A' => "added  ",
            'D' => "removed",
            _ => "changed",
        };
        say(&format!("  {what}  {}", plain(&file.path)));
    }
    if plan.files.len() > MOST {
        say(&format!("  and {} more", plan.files.len() - MOST));
    }
    if plan.files.is_empty() {
        say("  No file of the project changes.");
    }
    if let Joined::Ready { dropped, .. } = &plan.result {
        if !plan.yours.is_empty() {
            say(&format!("You also committed changes to {}. Git can join both.", engine::preview(&plan.yours)));
        }
        if let Some(dropped) = dropped {
            say(dropped);
        }
    }
}

/// Shows a diff in the pager, with colors, or as it is to another program.
fn print_diff(core: &GitLayer, diff: &str) -> Result<()> {
    if !io::stdout().is_terminal() {
        let _ = io::stdout().write_all(diff.as_bytes());
        return Ok(());
    }
    // The colors are added here: in the text, the ones of Git could not be told from the ones of the author.
    let colors = core.repo.git(["config", "--get-colorbool", "color.diff", "true"]).attempt()?.line() == "true";
    let paint = |line: &str| {
        let color = match line.as_bytes() {
            [b'd', b'i', b'f', b'f', b' ', ..] => "1",
            [b'@', b'@', ..] => "36",
            [b'+', ..] => "32",
            [b'-', ..] => "31",
            _ => "",
        };
        if colors && !color.is_empty() { format!("\u{1b}[{color}m{line}\u{1b}[m\n") } else { format!("{line}\n") }
    };
    core.repo.page(&plain(diff).lines().map(paint).collect::<String>())
}

/// A folder that does not exist yet, next to the project, as the user can type it.
fn folder_apart(core: &GitLayer, name: &str) -> Result<String> {
    let parent = core.repo.root.rsplit_once('/').map_or("", |(parent, _)| parent);
    let mut folder = format!("{parent}/{}-update", name.replace('/', "-"));
    let mut other = 2;
    while files::exists(&folder)? {
        folder = format!("{parent}/{}-update-{other}", name.replace('/', "-"));
        other += 1;
    }
    let folder = files::relative(&core.repo.cwd, &folder);
    Ok(if folder.contains(|letter: char| !(letter.is_alphanumeric() || "/._-:".contains(letter))) { engine::quote(&folder) } else { folder })
}

/// How to join by hand what Git cannot join.
fn explain_by_hand(core: &GitLayer, name: &str, missing: &update::ByHand) -> Result<String> {
    let why = if missing.files.is_empty() {
        let git = core.repo.git(["version"]).run()?.line();
        format!(
            "You also committed changes to this layer. Git 2.38 or newer joins them with the update, and this one is {}. Nothing was changed.",
            git.trim_start_matches("git version ")
        )
    } else {
        format!("You and the author changed the same place of {}. Nothing was changed.", plain(&engine::preview(&missing.files)))
    };
    let pending = core.pending(name)?;
    if !pending.is_empty() {
        return Ok(format!(
            "{why}\nThe layer also has changes that are not committed: {}. Commit them first, with git layer add {name} and git layer commit {name}, and run git layer update {name} again.",
            engine::preview(&pending)
        ));
    }
    let folder = folder_apart(core, name)?;
    let mut lines = vec![why, "To join them by hand, in a folder apart:".to_owned(), format!("  git worktree add {folder} layer/{name}")];
    if let [keep, _] = missing.commits.as_slice() {
        lines.push(format!("  git -C {folder} merge --ff-only {keep}"));
    }
    lines.extend(missing.commits.last().map(|commit| format!("  git -C {folder} merge {commit}")));
    lines.push("Git marks both versions in the files in conflict. Leave there what you want, and then:".to_owned());
    lines.push(format!("  git -C {folder} commit -a"));
    lines.push(format!("  git worktree remove {folder}"));
    if core.is_on(name) {
        lines.push(format!("  git layer on {name}"));
    }
    Ok(lines.join("\n"))
}

fn update_layer(cwd: &str, args: &[String]) -> Result<i32> {
    let (mut name, mut from, mut to, mut diff, mut json) = (None, None, None, false, false);
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let (option, value) = arg.split_once('=').map_or((arg.as_str(), None), |(option, value)| (option, Some(value.to_owned())));
        match option {
            "--diff" => diff = true,
            "--json" => json = true,
            "--from" | "--to" => {
                let Some(value) = value.or_else(|| rest.next().cloned()).filter(|value| !value.is_empty()) else {
                    return fail(format!("{option} needs a value."));
                };
                *(if option == "--from" { &mut from } else { &mut to }) = Some(value);
            }
            _ if arg.starts_with('-') => return fail(format!("Unknown option: {arg}")),
            _ if name.is_some() => return fail(format!("git layer update takes the name of one layer: {arg}")),
            _ => name = Some(arg),
        }
    }
    if json && !diff {
        return fail("--json is only for git layer update <name> --diff.");
    }
    // As in the import: the name there, and the one here.
    let (there, name) = name.map_or((None, None), |name| name.split_once(':').map_or((None, Some(name.as_str())), |(there, name)| (Some(there), Some(name))));
    let name = &layer_name(name)?;
    let there = there.map(|there| there.strip_prefix("layer/").unwrap_or(there));
    let person = io::stdin().is_terminal() && io::stdout().is_terminal();

    let core = GitLayer::open(cwd, diff)?;
    if !diff {
        core.refuse_unmovable(name)?;
    }
    let plan =
        update::prepare(&core, &Request { name, there, from: from.as_deref(), to: to.as_deref(), person: person && !json, told: !diff && to.is_none() })?;
    if json {
        let text = plan.as_ref().map_or(Ok(String::new()), |plan| plan.diff(&core.repo))?;
        say(&plan_json(name, plan.as_ref(), &text));
        return Ok(0);
    }
    let Some(plan) = plan else {
        say(&format!("{name}: nothing new"));
        return Ok(0);
    };
    if diff {
        print_diff(&core, &plan.diff(&core.repo)?)?;
        return Ok(0);
    }
    if !plan.same_files() {
        print_plan(name, &plan);
    }
    let (commit, _) = match &plan.result {
        Joined::Ready { commit, dropped } => (commit, dropped),
        Joined::ByHand(missing) => {
            warn(&explain_by_hand(&core, name, missing)?);
            return Ok(1);
        }
    };
    if to.is_none() && !plan.same_files() {
        if !person {
            let from = from.map_or_else(String::new, |from| format!(" --from {}", engine::quote(&from)));
            let there = there.map_or_else(String::new, |there| format!("{there}:"));
            warn(&format!("Nothing was changed. To bring exactly this: git layer update {there}{name} --to {}{from}", plan.news.commit));
            return Ok(1);
        }
        loop {
            match ask("Update? [y/N, d shows the diff] ")?.to_lowercase().as_str() {
                "y" | "yes" => break,
                "d" | "diff" => print_diff(&core, &plan.diff(&core.repo)?)?,
                _ => {
                    say("Nothing was changed.");
                    return Ok(0);
                }
            }
        }
    }

    // Time passed since this command looked, and the person can have done something in another terminal.
    let mut core = GitLayer::open(cwd, false)?;
    core.refuse_unmovable(name)?;
    if core.tip(name)? != plan.tip {
        return fail(format!("Layer {name} has just received another commit. Nothing was changed; run this again."));
    }
    core.go_to(name, &plan.tip, commit, "git layer update")?;
    let learned = plan.learned.as_ref().map(|address| format!("its origin is now {address}"));
    let done = if plan.same_files() {
        format!("the files are the same{}", learned.map_or_else(String::new, |learned| format!("; {learned}")))
    } else {
        format!(
            "updated{}",
            plan.news.version.as_ref().filter(|version| plan.version.as_ref() != Some(version)).map_or_else(String::new, |version| format!(" to {version}"))
        )
    };
    if core.is_on(name) {
        return turn_on(&mut core, Some(name), &done).map_err(|Error(message)| {
            Error(format!("{message}\nThe branch layer/{name} already has the update. What is missing is to take the files to it: git layer on {name}"))
        });
    }
    say(&format!("{name}: {done}"));
    Ok(0)
}

/// How to bring the commits that a remote has, when there is nothing to send.
fn explain_behind(core: &GitLayer, Place { name, remote }: &Place) -> String {
    let why = format!("{name}: nothing to send, and {remote} has commits of this layer that are not here. To bring them:");
    if let Some(folder) = core.selected_in(name) {
        return format!("{why}\n  git -C {} pull --ff-only {remote} layer/{name}", engine::quote(folder));
    }
    let on = if core.is_on(name) { format!("\n  git layer on {name}") } else { String::new() };
    format!("{why}\n  git fetch {remote} layer/{name}:layer/{name}{on}")
}

/// How to send a layer when the remote and this computer have different commits.
fn explain_apart(core: &GitLayer, Place { name, remote }: &Place) -> Result<String> {
    let why = format!("{name}: not sent, because {remote} has commits of this layer that are not here.");
    if let Some(folder) = core.selected_in(name) {
        return Ok(format!("{why}\n  To join both: git -C {} pull --no-rebase {remote} layer/{name}\n  git layer push {name}", engine::quote(folder)));
    }
    let pending = core.pending(name)?;
    if !pending.is_empty() {
        return Ok(format!(
            "{why} It also has changes that are not committed: {}. Commit them first, with git layer add {name} and git layer commit {name}, and run git layer push {name} again.",
            engine::preview(&pending)
        ));
    }
    let folder = folder_apart(core, name)?;
    let mut lines = vec![
        why,
        "  To join both, in a folder apart. If Git marks a conflict, solve it there and commit, before the next command:".to_owned(),
        format!("  git worktree add {folder} layer/{name}"),
        format!("  git -C {folder} pull --no-rebase {remote} layer/{name}"),
        format!("  git worktree remove {folder}"),
    ];
    if core.is_on(name) {
        lines.push(format!("  git layer on {name}"));
    }
    lines.push(format!("  git layer push {name}"));
    Ok(lines.join("\n"))
}

fn push_layers(cwd: &str, names: &[String]) -> Result<i32> {
    if let Some(option) = names.iter().find(|name| name.starts_with('-')) {
        return fail(format!(
            "git layer push takes only the names of layers: {option}\nFor an option of Git, use its own command: git push {option} origin layer/<name>"
        ));
    }
    // The files of the project and of the layers stay as they are.
    let core = GitLayer::open(cwd, true)?;
    if core.layers().is_empty() {
        say("No layers.");
        return Ok(0);
    }
    let report = push::push(&core, names)?;
    if report.sent == 0 {
        say("Nothing new to send.");
    }
    for Place { name, remote } in &report.only_here {
        say(&format!("{name}: only on this computer. To send it to {remote}: git layer push {name}"));
    }
    for place in &report.behind {
        say(&explain_behind(&core, place));
    }
    for place in &report.apart {
        warn(&explain_apart(&core, place)?);
    }
    for name in report.known.iter().filter(|name| !report.apart.iter().any(|place| place.name == **name)) {
        let pending = core.pending(name)?;
        if !pending.is_empty() {
            say(&format!(
                "{name}: these changes are not committed, so they were not sent: {}\n  To commit them: git layer add {name}, and then git layer commit {name}",
                engine::preview(&pending)
            ));
        }
    }
    Ok(report.code)
}

fn run() -> Result<i32> {
    let mut args = Vec::new();
    for arg in std::env::args_os().skip(1) {
        match arg.into_string() {
            Ok(arg) => args.push(arg),
            Err(arg) => return fail(format!("This argument is not valid Unicode: {}", arg.to_string_lossy())),
        }
    }
    let current = std::env::current_dir().map_err(|error| Error(format!("The current folder cannot be read: {error}")))?;
    let mut cwd = files::absolute("", &current.to_string_lossy());
    let mut args = args.into_iter().peekable();
    if args.next_if(|arg| arg == "--cwd").is_some() {
        let Some(folder) = args.next() else { return fail("--cwd needs a folder.") };
        cwd = files::absolute(&cwd, &folder);
        if !files::exists(&cwd)? {
            return fail(format!("Folder {folder} does not exist."));
        }
    }
    let command = args.next().unwrap_or_default();
    if matches!(command.as_str(), "" | "help" | "--help" | "-h") {
        say(HELP);
        return Ok(0);
    }
    if command == "--version" || (command == "version" && args.peek().is_none()) {
        say(concat!("GitLayer ", env!("CARGO_PKG_VERSION")));
        return Ok(0);
    }
    let mut rest: Vec<String> = args.collect();
    let has = |rest: &[String], option: &str| rest.iter().any(|arg| arg == option);
    match command.as_str() {
        "list" | "status" => {
            let mut core = GitLayer::open(&cwd, has(&rest, "--read-only"))?;
            let layers = core.status()?;
            if has(&rest, "--json") {
                say(&status_json(&layers))
            } else {
                print_status(&core, &layers, command == "status")?;
                if command == "status" {
                    print_unseen(&core, "<layer>")?;
                }
            }
            return Ok(0);
        }
        "check" => {
            let json = has(&rest, "--json");
            if let Some(other) = rest.iter().find(|arg| *arg != "--json") {
                return fail(format!("git layer check looks at all the imported layers, and takes only --json: {other}"));
            }
            // It only asks, and an editor can do it while another command is working.
            let layers = update::check(&GitLayer::open(&cwd, true)?)?;
            if json {
                say(&check_json(&layers))
            } else {
                print_check(&layers)
            }
            return Ok(0);
        }
        "update" => return update_layer(&cwd, &rest),
        "push" => return push_layers(&cwd, &rest),
        "create" | "import" | "version" | "on" | "off" | "add" | "commit" | "diff" | "restore" | "log" | "after-switch" => {}
        _ => return fail(format!("Unknown command: {command}\n{HELP}")),
    }
    let mut core = GitLayer::open(&cwd, false)?;
    if command == "import" {
        return import_layers(&core, &rest);
    }
    if command == "version" {
        let (name, new) = match rest.as_slice() {
            [name] => (name, None),
            [name, new] => (name, Some(new.as_str())),
            _ => return fail("git layer version takes the name of a layer and, to change it, the new version: git layer version <name> 1.0.0"),
        };
        layer_version(&mut core, name, new)?;
        return Ok(0);
    }
    let force = command == "add" && matches!(rest.first().map(String::as_str), Some("-f" | "--force"));
    if force {
        rest.remove(0);
    }
    let given = if rest.is_empty() { None } else { Some(rest.remove(0)) };
    let name = given.as_deref();
    let shown = name.unwrap_or_default();
    match command.as_str() {
        // Called by Git itself, through the hook that exists while a layer is active.
        "after-switch" => print_switch(&core.after_switch()?),
        "create" | "on" | "off" if !rest.is_empty() => {
            return fail(format!("git layer {command} takes the name of one layer, and nothing else: {}", rest.join(" ")));
        }
        "create" => {
            let commit = core.create(name)?;
            say(&format!("{shown}: {commit}"));
        }
        "on" => return turn_on(&mut core, name, "active"),
        "off" => {
            core.off(name)?;
            say(&format!("{shown}: inactive"));
            print_unseen(&core, "<layer>")?;
        }
        "add" => {
            if rest.first().is_some_and(|arg| arg == "--") {
                rest.remove(0);
            }
            let result = core.add(name, &rest, force)?;
            say(&format!("{shown}: {} updated, {} new files staged", result.updated, result.added.len()));
            if !result.added.is_empty() {
                say(&format!("  New in the layer: {}", engine::preview(&result.added)));
            }
            if !result.replaced.is_empty() {
                say(&format!("  Replaced in the layer, with files of yours that were in their place: {}", engine::preview(&result.replaced)));
            }
            if !result.deleted.is_empty() {
                say(&format!("  Deleted from the layer, because they are not on disk: {}", engine::preview(&result.deleted)));
                say(&format!("  To bring them back: git layer restore {shown} --staged --worktree {}", literal_list(&result.deleted)));
            }
            if result.solved {
                say(&format!("  A copy of your edits from before the conflict: git stash show -p \"{}\"", edits_of(shown)));
            }
            if !result.absent.is_empty() {
                say(&format!("  Still in the layer, but not on disk: {}", engine::preview(&result.absent)));
                say(&format!("  To bring them back: git layer on {shown}. To delete them from the layer: git layer add {shown} {}", list(&result.absent)));
            }
            if !result.unfinished.is_empty() {
                let files = engine::preview(&result.unfinished);
                say(&format!("  Still in conflict, and not on disk: {files}. To see how to finish: git layer status"));
            }
            if !result.in_the_way.is_empty() {
                let files = engine::preview(&result.in_the_way);
                say(&format!("  Not added, because a hidden file of the layer has the same place, and it cannot have both: {files}"));
            }
            if !result.empty.is_empty() && !force {
                let folders = list(&result.empty);
                say(&format!("  Nothing to add in {folders}\n  For a file that the project ignores: git layer add -f {shown} <file>"));
            }
            print_overruled(&result.overruled);
            if !result.skipped.is_empty() {
                warn(&result.skipped);
            }
            print_unseen(&core, shown)?;
        }
        "commit" if name.is_none() => return commit_pending(&mut core),
        "commit" => return core.commit(name, &rest),
        "diff" => return core.diff(name, &rest),
        "restore" => return core.restore(name, &rest),
        _ => return core.log(name, &rest),
    }
    Ok(0)
}

fn main() {
    let code = run().unwrap_or_else(|Error(message)| {
        warn(&format!("git-layer: {message}"));
        1
    });
    std::process::exit(code);
}
