//! Sends the commits of layers with the ordinary `git push`, so that nobody has to type `layer/` nor the name of the remote.

use std::collections::{BTreeMap, HashMap};

use crate::engine::{GitLayer, layer_name};
use crate::{Result, fail, import};

/// A layer and its remote.
pub struct Place {
    pub name: String,
    pub remote: String,
}

/// What there is to say after Git said its part.
#[derive(Default)]
pub struct Report {
    /// The code that Git ended with.
    pub code: i32,
    /// The layers that are in their remotes, or that the user gave by name.
    pub known: Vec<String>,
    /// How many of them had something to send.
    pub sent: usize,
    /// Their remotes do not have them, and the user did not ask for them by name.
    pub only_here: Vec<Place>,
    /// Their remotes have commits that are not here, and so does this computer.
    pub apart: Vec<Place>,
    /// Their remotes have commits that are not here, and there is nothing to send.
    pub behind: Vec<Place>,
}

/// Sends these layers or, without names, the ones that their remotes already have.
pub fn push(core: &GitLayer, names: &[String]) -> Result<Report> {
    let mut wanted = Vec::new();
    for name in names {
        let name = layer_name(Some(name))?;
        core.tip(&name)?;
        if !wanted.contains(&name) {
            wanted.push(name);
        }
    }
    let all = wanted.is_empty();
    if all {
        wanted = core.layers().into_iter().map(|(name, _)| name.clone()).collect();
    }
    let mut report = Report::default();
    for (remote, mut names) in by_remote(core, wanted)? {
        let place = |name: String| Place { name, remote: remote.clone() };
        if all {
            // A layer can be private: it only leaves this computer for the first time when somebody says its name.
            let answer = core.repo.git(import::question(&remote)).talking().attempt()?;
            if !answer.ok() {
                return fail(format!("Git could not read {remote}. Nothing was sent to it."));
            }
            let there = import::layers_in(&answer);
            let (known, only_here): (Vec<String>, Vec<String>) = names.into_iter().partition(|name| there.contains_key(name));
            report.only_here.extend(only_here.into_iter().map(place));
            report.known.extend(known.iter().cloned());
            names = Vec::new();
            for name in known {
                let tip = core.tip(&name)?;
                if there.get(&name) == Some(&tip) {
                    continue;
                }
                if has(core, &remote, &name, &tip)? { report.behind.push(place(name)) } else { names.push(name) }
            }
        } else {
            report.known.extend(names.iter().cloned());
        }
        if names.is_empty() {
            continue;
        }
        report.sent += names.len();
        let code = core.repo.push(&arguments(&["--", &remote], &names))?;
        if code != 0 {
            report.code = code;
            for name in refused(core, &remote, &names)? {
                let behind = has(core, &remote, &name, &core.tip(&name)?)?;
                if behind { &mut report.behind } else { &mut report.apart }.push(place(name));
            }
        }
    }
    Ok(report)
}

fn arguments(options: &[&str], names: &[String]) -> Vec<String> {
    options.iter().map(|option| (*option).to_owned()).chain(names.iter().map(|name| format!("refs/heads/layer/{name}"))).collect()
}

/// The remote of each layer: the one that the user chose for the branch, as in `git push`, or the one of the project.
fn by_remote(core: &GitLayer, names: Vec<String>) -> Result<BTreeMap<String, Vec<String>>> {
    let chosen = core.repo.git(["for-each-ref", "--format=%(refname)%09%(push:remotename)", "refs/heads/layer/"]).run()?;
    let chosen = chosen.text();
    // A `.` is this same repository.
    let chosen: HashMap<&str, &str> =
        chosen.lines().filter_map(|line| line.strip_prefix("refs/heads/layer/")?.split_once('\t')).filter(|(_, remote)| !matches!(*remote, "" | ".")).collect();
    let remotes = core.repo.git(["remote"]).run()?;
    let remotes = remotes.text();
    let remotes: Vec<&str> = remotes.lines().collect();
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for name in names {
        let remote = match (chosen.get(name.as_str()), remotes.as_slice()) {
            (Some(remote), _) => remote,
            (None, [only]) => only,
            (None, several) if several.contains(&"origin") => "origin",
            (None, []) => return fail("This project has no remote, so there is nowhere to send to. Add one first: git remote add origin <address>"),
            (None, [first, ..]) => {
                return fail(format!(
                    "This project has several remotes: {}. Choose the one of layer {name} once: git push -u {first} layer/{name}",
                    remotes.join(", ")
                ));
            }
        };
        found.entry(remote.to_owned()).or_default().push(name);
    }
    Ok(found)
}

/// Whether the remote already had this commit the last time that Git spoke to it.
fn has(core: &GitLayer, remote: &str, name: &str, tip: &str) -> Result<bool> {
    Ok(core.repo.git(["merge-base", "--is-ancestor", tip, &format!("refs/remotes/{remote}/layer/{name}")]).attempt()?.ok())
}

/// Of the layers that Git could not send, the ones whose remote has commits that are not here. Git says it in the language of the
/// user, and with the output of the hooks, so it is asked again in a form for programs, without sending anything.
fn refused(core: &GitLayer, remote: &str, names: &[String]) -> Result<Vec<String>> {
    let ask = arguments(&["push", "--dry-run", "--no-verify", "--porcelain", "--", remote], names);
    let answer = core.repo.git(ask).attempt()?;
    // <sign> <from>:<to> <what happened>
    let text = answer.text();
    let refused = text.lines().filter(|line| line.starts_with('!') && (line.ends_with("(fetch first)") || line.ends_with("(non-fast-forward)")));
    let names = refused.filter_map(|line| line.split('\t').nth(1)?.split_once(':')?.1.strip_prefix("refs/heads/layer/"));
    Ok(names.map(str::to_owned).collect())
}
