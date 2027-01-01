//! Calls the official Git, without a shell.

use std::borrow::Cow;
use std::ffi::{OsStr, OsString};
use std::io::Write;
use std::process::{Command, Stdio};
use std::thread;

use crate::engine::ActiveLayer;
use crate::{Error, Result, fail, files};

/// The folders of a repository, and how to run Git in it.
pub struct Repo {
    pub cwd: String,
    pub root: String,
    /// Where `cwd` is inside `root`, according to Git: `cwd` may be a link or a short Windows name.
    pub folder: String,
    pub git_dir: String,
    pub common_dir: String,
    /// Nothing may be written, so an editor can ask while another command is working.
    pub read_only: bool,
}

/// A Git command being prepared.
pub struct Git<'a> {
    repo: &'a Repo,
    layer: Option<&'a ActiveLayer>,
    config: Vec<String>,
    args: Vec<OsString>,
    in_cwd: bool,
    with_hooks: bool,
    untranslated: bool,
    offline: bool,
    input: Option<Vec<u8>>,
}

pub struct Output {
    pub code: i32,
    pub bytes: Vec<u8>,
    pub err: String,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    pub fn text(&self) -> Cow<'_, str> {
        String::from_utf8_lossy(&self.bytes)
    }
    /// An answer of a single line.
    pub fn line(&self) -> String {
        self.text().trim().to_owned()
    }
    /// The items of an answer given with `-z`.
    pub fn list(&self) -> Vec<String> {
        self.text().split('\0').filter(|item| !item.is_empty()).map(str::to_owned).collect()
    }
}

/// Input for the commands that read a list with `-z --stdin`.
pub fn joined(files: &[String]) -> String {
    files.iter().flat_map(|file| [file.as_str(), "\0"]).collect()
}

/// Only the commit runs the hooks of the project. The others are for its branches: a `post-checkout` that installs packages or
/// cleans has nothing to do in a layer. Git looks for them inside a file, and finds none. Git LFS installs its hooks there
/// too, and with the name of a folder it would create it.
fn without_hooks(layer: &ActiveLayer) -> String {
    format!("core.hooksPath={}/HEAD", layer.admin)
}

/// To a hook with a layer as its repository, the whole project is something to clean. Git refuses this value and shows it.
/// `git stash -u` cleans too, and fails before it changes the files.
const NO_CLEAN: &str = "clean.requireForce=a hook cannot run git clean or git stash -u with a layer as its repository, because the project is not part of the layer; git layer commit --no-verify commits without hooks";

impl Repo {
    /// What every call has in common. GitLayer's own commands do not trigger the hook that calls GitLayer.
    fn command(&self, folder: &str, layer: Option<&ActiveLayer>) -> Command {
        let mut command = Command::new(std::env::var_os("GIT_LAYER_GIT").unwrap_or_else(|| "git".into()));
        command.current_dir(folder);
        // The last one changes the text that Git writes in its log, and GitLayer reads it.
        for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_REFLOG_ACTION"] {
            command.env_remove(name);
        }
        command.args(["-c", "hook.gitlayer.enabled=false"]);
        if let Some(layer) = layer {
            // The user's own sparse-checkout is not the layer's: with it, Git would take files of the user for hidden ones.
            // Git's file monitor would leave a process running for each layer, even after it is turned off.
            // GitLayer reads the log of the context to know which commits were made in it.
            command.env("GIT_DIR", &layer.admin).env("GIT_WORK_TREE", &self.root);
            command.args(["-c", "core.sparseCheckout=false", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=true", "-c", NO_CLEAN]);
            if let Some(index) = &layer.index {
                command.env("GIT_INDEX_FILE", index);
            }
        }
        command
    }

    /// Runs in the root folder of the project; before it is known, in the current one.
    pub fn git<A: AsRef<OsStr>>(&self, args: impl IntoIterator<Item = A>) -> Git<'_> {
        self.git_with(&[], args)
    }

    /// Like `git`, with configuration values only for this command.
    pub fn git_with<A: AsRef<OsStr>>(&self, config: &[&str], args: impl IntoIterator<Item = A>) -> Git<'_> {
        Git {
            repo: self,
            layer: None,
            config: config.iter().map(|value| (*value).to_owned()).collect(),
            args: args.into_iter().map(|arg| arg.as_ref().to_owned()).collect(),
            in_cwd: false,
            with_hooks: false,
            untranslated: false,
            offline: false,
            input: None,
        }
    }

    /// Hands the terminal to Git, with its pager.
    pub fn hand_over(&self, layer: Option<&ActiveLayer>, command: &str, args: &[String]) -> Result<i32> {
        let mut git = self.command(&self.cwd, layer);
        if let Some(layer) = layer {
            git.arg("-c").arg(without_hooks(layer));
        }
        with_terminal(git, command, args)
    }

    /// `git commit` in a layer: editor, hooks and signing work as usual.
    pub fn commit(&self, layer: &ActiveLayer, ignore: &str, editor: &str, args: &[String]) -> Result<i32> {
        let mut git = self.command(&self.cwd, Some(layer));
        git.arg("-c").arg(format!("core.excludesFile={ignore}")).args(["-c", "status.showUntrackedFiles=no"]);
        // To Git, `:` means that no editor opens.
        if !editor.is_empty() && editor != ":" {
            // The editor can open a terminal, or stay open after the commit. In it, `git switch` would have the layer as its
            // repository, and replace the files of the project without asking. A hook can run $GIT_EDITOR too: with `env` it is
            // still one command, unless the user wrote several.
            let names = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_CONFIG_PARAMETERS"];
            let several = editor.contains(|letter| ";&|(){}<>".contains(letter));
            let clean = if several { format!("unset {}; {editor}", names.join(" ")) } else { format!("env -u {} {editor}", names.join(" -u ")) };
            git.env("GIT_EDITOR", clean);
        }
        with_terminal(git, "commit", args)
    }
    /// Held only while the rules of the layers are read and written, so that two commands do not undo each other.
    /// The system releases it if the process dies. No branch can be called `.lock`, so no layer has this place.
    pub fn lock(&self) -> Result<Option<std::fs::File>> {
        let folder = files::join(&self.common_dir, "layers");
        files::create_folder(&folder)?;
        files::lock(&files::join(&folder, ".lock"))
    }
}

fn with_terminal(mut git: Command, command: &str, args: &[String]) -> Result<i32> {
    let _waiting = interruption::ignore();
    let status = git.arg(command).args(args).status().map_err(|error| not_started(&error))?;
    Ok(status.code().unwrap_or(1))
}

/// While an editor or a pager has the terminal, Ctrl+C is for it. If GitLayer ended, both would read the same keyboard as
/// the command line. Unlike an ignored signal, this is not passed on to the programs that GitLayer starts.
mod interruption {
    pub struct Waiting;

    #[cfg(windows)]
    mod system {
        pub type Handler = unsafe extern "system" fn(u32) -> i32;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn SetConsoleCtrlHandler(handler: Handler, add: i32) -> i32;
        }
        unsafe extern "system" fn stay(event: u32) -> i32 {
            // Ctrl+C and Ctrl+Break. Closing the window still ends the program.
            i32::from(event < 2)
        }
        pub fn set(on: bool) {
            // SAFETY: the function given lives as long as the program and touches nothing.
            unsafe { SetConsoleCtrlHandler(stay, i32::from(on)) };
        }
    }

    #[cfg(unix)]
    mod system {
        unsafe extern "C" {
            fn signal(number: i32, handler: usize) -> usize;
        }
        extern "C" fn stay(_: i32) {}
        pub fn set(on: bool) {
            const SIGINT: i32 = 2;
            const DEFAULT: usize = 0;
            // SAFETY: the function given lives as long as the program and touches nothing.
            unsafe { signal(SIGINT, if on { stay as *const () as usize } else { DEFAULT }) };
        }
    }

    pub fn ignore() -> Waiting {
        system::set(true);
        Waiting
    }

    impl Drop for Waiting {
        fn drop(&mut self) {
            system::set(false);
        }
    }
}

fn not_started(error: &std::io::Error) -> Error {
    Error(format!("Git could not be started: {error}"))
}

impl<'a> Git<'a> {
    pub fn layer(mut self, layer: &'a ActiveLayer) -> Self {
        self.layer = Some(layer);
        self
    }

    /// Runs in the folder of the user, where the paths they typed make sense.
    pub fn in_cwd(mut self) -> Self {
        self.in_cwd = true;
        self
    }

    pub fn input(mut self, input: impl Into<Vec<u8>>) -> Self {
        self.input = Some(input.into());
        self
    }

    /// Only for `git add`, which runs none that matters: it is when Git LFS installs the hook that sends its files in a push.
    pub fn with_hooks(mut self) -> Self {
        self.with_hooks = true;
        self
    }

    /// Only with what is in this computer: in a partial clone, Git would ask the server for what is missing.
    pub fn offline(mut self) -> Self {
        self.offline = true;
        self
    }

    /// The answer is read by the program, so it cannot be translated.
    pub fn untranslated(mut self) -> Self {
        self.untranslated = true;
        self
    }

    fn name(&self) -> String {
        format!("git {}", self.args.first().map(|name| name.to_string_lossy()).unwrap_or_default())
    }

    /// Runs, and a failure of Git is an error with its own message.
    pub fn run(self) -> Result<Output> {
        let name = self.name();
        let output = self.attempt()?;
        if output.ok() {
            return Ok(output);
        }
        fail(if output.err.is_empty() { format!("{name} exited with code {}", output.code) } else { output.err })
    }

    /// Runs, and the caller decides what a failure of Git means.
    pub fn attempt(self) -> Result<Output> {
        self.attempt_with(&["--literal-pathspecs"])
    }

    /// Like `attempt`, for paths typed by the user for a Git command: `*.md` and `:(top)` mean what they mean to Git.
    pub fn attempt_with_patterns(self) -> Result<Output> {
        self.attempt_with(&[])
    }

    fn attempt_with(self, options: &[&str]) -> Result<Output> {
        let repo = self.repo;
        let name = self.name();
        let mut command = repo.command(if self.in_cwd || repo.root.is_empty() { &repo.cwd } else { &repo.root }, self.layer);
        command.args(options);
        if let Some(layer) = self.layer.filter(|_| !self.with_hooks) {
            command.arg("-c").arg(without_hooks(layer));
        }
        for value in &self.config {
            command.arg("-c").arg(value);
        }
        command.args(&self.args);
        if repo.read_only {
            command.env("GIT_OPTIONAL_LOCKS", "0");
        }
        if self.untranslated {
            command.env("LC_ALL", "C");
        }
        if self.offline {
            command.env("GIT_NO_LAZY_FETCH", "1");
        }
        command.stdin(if self.input.is_some() { Stdio::piped() } else { Stdio::null() });
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|error| not_started(&error))?;
        let pipe = child.stdin.take();
        let output = thread::scope(|scope| {
            if let (Some(mut pipe), Some(input)) = (pipe, self.input) {
                // Git may finish without reading all of its input; the exit code decides.
                scope.spawn(move || drop(pipe.write_all(&input)));
            }
            child.wait_with_output()
        });
        let output = output.map_err(|error| Error(format!("{name} could not be read: {error}")))?;
        Ok(Output { code: output.status.code().unwrap_or(1), err: String::from_utf8_lossy(&output.stderr).trim().to_owned(), bytes: output.stdout })
    }
}

/// Runs both at the same time. Independent Git commands spend their time waiting, so together they cost one.
pub fn both<A: Send, B>(first: impl FnOnce() -> A + Send, second: impl FnOnce() -> B) -> (A, B) {
    thread::scope(|scope| {
        let first = scope.spawn(first);
        let second = second();
        (finish(first), second)
    })
}

/// Runs the same work for every item at the same time.
pub fn each<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let work = &work;
    thread::scope(|scope| {
        let running: Vec<_> = items.iter().map(|item| scope.spawn(move || work(item))).collect();
        running.into_iter().map(finish).collect()
    })
}

fn finish<T>(thread: thread::ScopedJoinHandle<'_, T>) -> T {
    thread.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

/// This process, as the marks of an operation name it: the number and, on Windows, the moment when it started. Windows soon
/// gives the number of a process that ended to another one.
pub fn myself() -> String {
    let id = std::process::id();
    format!("{id} {}", started(id).unwrap_or(0))
}

/// Whether the process that wrote this name is alive.
pub fn running(name: &str) -> bool {
    let mut numbers = name.split(' ').map(|number| number.parse::<u64>().unwrap_or(0));
    let (id, start) = (numbers.next().unwrap_or(0), numbers.next().unwrap_or(0));
    // When one side does not know the moment, the number decides.
    u32::try_from(id).ok().and_then(started).is_some_and(|now| now == start || now == 0 || start == 0)
}

/// When a process that is alive started. Zero when the system does not say: it exists, and cannot be seen.
#[cfg(windows)]
fn started(id: u32) -> Option<u64> {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, id: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn GetProcessTimes(handle: *mut c_void, start: *mut u64, end: *mut u64, kernel: *mut u64, user: *mut u64) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const WAIT_TIMEOUT: u32 = 258;
    const ERROR_ACCESS_DENIED: i32 = 5;
    if id == 0 {
        return None;
    }
    let (mut start, mut end, mut kernel, mut user) = (0, 0, 0, 0);
    // SAFETY: plain values go in, the times go to variables that live until the end, and the handle is used only when it is
    // valid and closed once.
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE | QUERY_LIMITED_INFORMATION, 0, id);
        if handle.is_null() {
            return (std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED)).then_some(0);
        }
        let alive = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
        let known = GetProcessTimes(handle, &raw mut start, &raw mut end, &raw mut kernel, &raw mut user) != 0;
        CloseHandle(handle);
        alive.then_some(if known { start } else { 0 })
    }
}

/// Whether a process is alive. Other systems take long to use a number again, so they do not say when it started.
#[cfg(unix)]
fn started(id: u32) -> Option<u64> {
    unsafe extern "C" {
        fn kill(id: i32, signal: i32) -> i32;
    }
    let id = i32::try_from(id).ok().filter(|id| *id != 0)?;
    // SAFETY: signal 0 only asks whether the process exists.
    let alive = unsafe { kill(id, 0) == 0 || std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied };
    alive.then_some(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_process_is_running_and_an_impossible_one_is_not() {
        assert!(running(&myself()));
        assert!(running(&std::process::id().to_string()));
        assert!(!running("2147483647 1"));
        assert!(!running("0000"));
        // Another process had this number before.
        assert_eq!(running(&format!("{} 1", std::process::id())), cfg!(unix));
    }
}
