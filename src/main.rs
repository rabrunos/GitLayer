//! Commands and messages.

mod engine;
mod files;
mod git;
mod json;

use std::io::{self, BufRead, IsTerminal, Write};

use engine::{Conflict, FileChange, GitLayer, LayerStatus, SwitchReport, edits_of, list, literal_list};
use json::Json;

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
  git layer list|status [--json] [--read-only]
  git layer add [-f] <name> [path...]     (default: . in the current folder)
  git layer commit <name> [git commit options]
  git layer commit                        go through the layers that have staged files
  git layer diff|restore|log <name> [Git options]
  git layer --cwd <folder> <command>
  git layer version

A layer is still a branch: git switch layer/<name> selects it as usual.
";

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

/// How to finish an update that changed the same place as the user's edits.
fn explain_conflict(name: &str, conflicts: &[Conflict]) -> String {
    let some = |wanted: &dyn Fn(&&Conflict) -> bool| list(conflicts.iter().filter(wanted).map(|item| &item.path));
    let (files, taken) = (some(&|item| !item.taken && !item.missing), some(&|item| item.taken));
    let (deleted, kept) = (some(&|item| !item.taken && !item.missing && item.deleted), some(&|item| !item.taken && !item.deleted));
    let mut lines = Vec::new();
    if !files.is_empty() {
        lines.push("  The layer was updated, and the update changed the same place as your edits. To finish:".to_owned());
        lines.push("    1. open each file in conflict and keep what you want (in text files Git marked both versions with <<<<<<< and >>>>>>>)".to_owned());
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
            say(&explain_conflict(name, &layer.conflicts));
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

fn turn_on(core: &mut GitLayer, name: Option<&str>) -> Result<i32> {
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
        let copy = if done.saved { format!("\n  A copy of your edits: git stash show -p \"{}\"", edits_of(name)) } else { String::new() };
        warn(&format!("{name}: updated, with {} in conflict: {files}\n{}{copy}", done.conflicts.len(), explain_conflict(name, &done.conflicts)));
        return Ok(1);
    }
    let hidden = if done.hidden > 0 { format!("; {} files hidden because their path is taken (git layer status)", done.hidden) } else { String::new() };
    say(&format!("{name}: active{hidden}"));
    print_overruled(&core.overruled_in(name)?);
    if done.saved {
        say(&format!("  What you had staged, where it was different from the file: git show \"{}^2:<path>\"", edits_of(name)));
    }
    Ok(i32::from(done.waiting.is_some()))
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
    if matches!(command.as_str(), "version" | "--version") {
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
        "create" | "on" | "off" | "add" | "commit" | "diff" | "restore" | "log" | "after-switch" => {}
        _ => return fail(format!("Unknown command: {command}\n{HELP}")),
    }
    let mut core = GitLayer::open(&cwd, false)?;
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
        "on" => return turn_on(&mut core, name),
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
