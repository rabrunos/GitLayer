//! Paths in Git's form (`C:/project/file`) and the disk access that uses them.

use std::borrow::Cow;
use std::collections::HashSet;
use std::fs::{self, File, Metadata};
use std::io::{self, ErrorKind, Read, Write};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::SystemTime;

use crate::{Error, Result};

/// Windows and macOS do not tell upper from lower case.
const ONE_CASE: bool = cfg!(any(windows, target_os = "macos"));
static ONE_CASE_HERE: OnceLock<()> = OnceLock::new();

/// The disk of this project does not tell them either, as the ones of Windows do in WSL.
pub fn ignore_case() {
    let _ = ONE_CASE_HERE.set(());
}

/// Name of a file of the project, to compare.
pub fn fold(path: &str) -> Cow<'_, str> {
    if ONE_CASE || ONE_CASE_HERE.get().is_some() { Cow::Owned(path.to_lowercase()) } else { Cow::Borrowed(path) }
}

/// The same for a full path, which can go through other disks.
fn fold_full(path: &str) -> Cow<'_, str> {
    if ONE_CASE { Cow::Owned(path.to_lowercase()) } else { Cow::Borrowed(path) }
}

/// Length of the root: `/`, `C:/` or `//server/share/`. Zero when the path is relative.
fn root_length(path: &str) -> usize {
    if cfg!(windows) {
        let bytes = path.as_bytes();
        if bytes.len() > 2 && has_drive(path) && bytes[2] == b'/' {
            return 3;
        }
        if let Some(rest) = path.strip_prefix("//") {
            return rest.match_indices('/').nth(1).map_or(path.len(), |(at, _)| at + 3);
        }
    }
    usize::from(path.starts_with('/'))
}

fn has_drive(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() > 1 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Forward slashes, and without the `\\?\` that Windows may put in front.
fn slashes(path: &str) -> String {
    if !cfg!(windows) {
        return path.to_owned();
    }
    let path = path.replace('\\', "/");
    if let Some(share) = path.strip_prefix("//?/UNC/") {
        return format!("//{share}");
    }
    path.strip_prefix("//?/").map(str::to_owned).unwrap_or(path)
}

pub fn is_absolute(path: &str) -> bool {
    root_length(&slashes(path)) > 0
}

/// Full path, without `.` or `..`; `base` is already one, or empty. It ends in a slash only when it is a root. The disk is not consulted.
pub fn absolute(base: &str, path: &str) -> String {
    let path = slashes(path);
    let full = match root_length(&path) {
        0 if cfg!(windows) && has_drive(&path) => {
            let (drive, rest) = path.split_at(2);
            let same = base.get(..2).is_some_and(|other| other.eq_ignore_ascii_case(drive));
            format!("{}/{rest}", if same { base } else { drive })
        }
        0 => format!("{base}/{path}"),
        1 if cfg!(windows) => format!("{}{path}", &base[..root_length(base)]),
        _ => path,
    };
    let (root, rest) = full.split_at(root_length(&full));
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    format!("{}/{}", root.trim_end_matches('/'), parts.join("/"))
}

/// Adds a path that Git gave, which is already clean.
pub fn join(folder: &str, path: &str) -> String {
    format!("{}/{path}", folder.trim_end_matches('/'))
}

/// Path from one full path to the other; the second one itself when they do not have the same root.
pub fn relative(from: &str, to: &str) -> String {
    let (from_root, from_rest) = from.split_at(root_length(from));
    let (to_root, to_rest) = to.split_at(root_length(to));
    if fold_full(from_root) != fold_full(to_root) {
        return to.to_owned();
    }
    let from: Vec<&str> = from_rest.split('/').filter(|part| !part.is_empty()).collect();
    let to: Vec<&str> = to_rest.split('/').filter(|part| !part.is_empty()).collect();
    let shared = from.iter().zip(&to).take_while(|(a, b)| fold_full(a) == fold_full(b)).count();
    let mut parts = vec![".."; from.len() - shared];
    parts.extend(&to[shared..]);
    parts.join("/")
}

/// The path from `folder`, or nothing when it is outside.
pub fn inside(folder: &str, path: &str) -> Option<String> {
    let path = relative(folder, path);
    (path != ".." && !path.starts_with("../") && root_length(&path) == 0).then_some(path)
}

/// The same, when the path goes through a link to the folder, or uses another name of it. What comes after the folder is kept
/// as it is, and a link there is not followed.
pub fn inside_by_link(folder: &str, path: &str) -> Option<String> {
    let real = |path: &str| fs::canonicalize(disk(path)).ok();
    let target = real(folder)?;
    let ends = path.match_indices('/').map(|(at, _)| at).filter(|at| *at >= root_length(path)).chain([path.len()]);
    ends.into_iter().find(|end| real(&path[..*end]).as_ref() == Some(&target)).map(|end| path[end..].trim_start_matches('/').to_owned())
}

/// Full path to compare with others.
pub fn place(path: &str) -> String {
    fold_full(&absolute("", path)).into_owned()
}

/// Folders above a repository path, the closest first.
fn folders(path: &str) -> impl Iterator<Item = &str> {
    let above = |path: &str| path.rfind('/').filter(|at| *at > 0);
    std::iter::successors(above(path).map(|at| &path[..at]), move |folder| above(folder).map(|at| &folder[..at]))
}

/// Every folder of these repository paths, once.
pub fn all_folders(files: &[String]) -> HashSet<&str> {
    let mut found = HashSet::new();
    for file in files {
        for folder in folders(file) {
            if !found.insert(folder) {
                break;
            }
        }
    }
    found
}

/// Taken paths, including file × folder conflicts and names that differ only in case on Windows.
#[derive(Default)]
pub struct PathSet {
    files: HashSet<String>,
    folders: HashSet<String>,
}

impl PathSet {
    pub fn new<'a>(files: impl IntoIterator<Item = &'a String>) -> Self {
        let mut set = Self::default();
        set.add(files);
        set
    }

    pub fn add<'a>(&mut self, files: impl IntoIterator<Item = &'a String>) {
        for file in files {
            let key = fold(file).into_owned();
            for folder in folders(&key) {
                if self.folders.contains(folder) {
                    break;
                }
                self.folders.insert(folder.to_owned());
            }
            self.files.insert(key);
        }
    }

    pub fn conflicts(&self, file: &str) -> bool {
        let key = fold(file);
        self.files.contains(&*key) || self.folders.contains(&*key) || folders(&key).any(|folder| self.files.contains(folder))
    }
}

/// Whether a name of this path is longer than a disk accepts.
pub fn too_long(path: &str) -> bool {
    path.split('/').any(|name| if cfg!(windows) { name.encode_utf16().count() } else { name.len() } > 255)
}

/// The form in which Windows takes the name literally: long paths work, and `name.` is not read as `name`.
fn disk(path: &str) -> PathBuf {
    if !cfg!(windows) {
        return PathBuf::from(path);
    }
    let path = path.replace('/', "\\");
    PathBuf::from(match path.strip_prefix(r"\\") {
        Some(share) => format!(r"\\?\UNC\{share}"),
        None => format!(r"\\?\{path}"),
    })
}

/// "Does not exist" is an answer; any other failure is an error, and never taken as a free path.
fn found<T>(path: &str, result: io::Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory | ErrorKind::InvalidFilename) => Ok(None),
        Err(error) => Err(Error::at(path, &error)),
    }
}

fn done<T>(path: &str, result: io::Result<T>) -> Result<T> {
    result.map_err(|error| Error::at(path, &error))
}

/// What is at the path; a link is not followed.
pub fn look(path: &str) -> Result<Option<Metadata>> {
    found(path, fs::symlink_metadata(disk(path)))
}

pub fn exists(path: &str) -> Result<bool> {
    Ok(look(path)?.is_some())
}

/// When this file was written. Nothing for a folder or a link.
pub fn written(path: &str) -> Result<Option<SystemTime>> {
    Ok(look(path)?.filter(Metadata::is_file).and_then(|found| found.modified().ok()))
}

pub fn set_written(path: &str, time: SystemTime) -> Result<()> {
    done(path, File::options().write(true).open(disk(path)).and_then(|file| file.set_modified(time)))
}

/// The name on disk of a path inside this folder, when only its capitals are different from the ones given.
pub fn other_capitals(folder: &str, path: &str) -> Option<String> {
    let real = |path: &str| fs::canonicalize(disk(path)).ok().map(|found| slashes(&found.to_string_lossy()));
    let name = inside(&real(folder)?, &real(&join(folder, path))?)?;
    (name != path && fold(&name) == fold(path)).then_some(name)
}

pub fn read(path: &str) -> Result<Option<Vec<u8>>> {
    found(path, fs::read(disk(path)))
}

pub fn read_text(path: &str) -> Result<Option<String>> {
    Ok(read(path)?.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
}

pub fn write(path: &str, content: impl AsRef<[u8]>) -> Result<()> {
    done(path, fs::write(disk(path), content))
}

pub fn remove(path: &str) -> Result<()> {
    found(path, fs::remove_file(disk(path))).map(|_| ())
}

/// The folders of this file that have nothing else.
pub fn remove_empty_folders(root: &str, file: &str) {
    for folder in folders(file) {
        // The system refuses when there is something inside.
        if fs::remove_dir(disk(&join(root, folder))).is_err() {
            break;
        }
    }
}

pub fn create_folder(path: &str) -> Result<()> {
    done(path, fs::create_dir_all(disk(path)))
}

/// Removes a folder that GitLayer created, with everything inside. What cannot be removed stays.
pub fn remove_folder(path: &str) {
    let _ = fs::remove_dir_all(disk(path));
}

/// Gives a file the permissions that another one has. Where the system does not let anyone change them, as on a disk of Windows
/// seen by Linux, they stay as they are.
fn permit(old: &Metadata, new: &str) {
    if cfg!(unix) && fs::symlink_metadata(disk(new)).is_ok_and(|now| now.permissions() != old.permissions()) {
        let _ = fs::set_permissions(disk(new), old.permissions());
    }
}

/// Replaces the file in one step: a crash halfway must not take its old content with it.
pub fn replace(path: &str, content: &[u8]) -> Result<()> {
    let draft = format!("{path}.layer");
    write(&draft, content)?;
    if let Some(old) = look(path)?.filter(Metadata::is_file) {
        permit(&old, &draft);
    }
    if fs::rename(disk(&draft), disk(path)).is_err() {
        // On Windows the replacement fails while another program is reading the file.
        done(path, fs::copy(disk(&draft), disk(path)))?;
        remove(&draft)?;
    }
    Ok(())
}

/// Tells whether a file is still the same: when it was written, its size and, on Linux, its number. The time there has steps
/// of some milliseconds, and Git writes a new file each time.
pub type Stamp = (SystemTime, u64, u64);

pub fn stamp(path: &str) -> Result<Option<Stamp>> {
    let Some(data) = look(path)? else { return Ok(None) };
    #[cfg(unix)]
    let number = std::os::unix::fs::MetadataExt::ino(&data);
    #[cfg(not(unix))]
    let number = 0;
    Ok(Some((done(path, data.modified())?, data.len(), number)))
}

/// Whether a program has this file open. Windows does not delete it then, so only the others have to ask.
#[cfg(target_os = "linux")]
pub fn is_open(path: &str) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(file) = fs::symlink_metadata(path) else { return false };
    let entries = |folder: PathBuf| fs::read_dir(folder).into_iter().flatten().flatten().map(|entry| entry.path());
    // The name first, because to look at what is open can take long on a network folder.
    let named = |open: &PathBuf| fs::read_link(open).is_ok_and(|to| to.file_name() == PathBuf::from(path).file_name());
    let same = |open: PathBuf| fs::metadata(open).is_ok_and(|open| (open.dev(), open.ino()) == (file.dev(), file.ino()));
    entries("/proc".into()).flat_map(|process| entries(process.join("fd"))).filter(named).any(same)
}

#[cfg(not(target_os = "linux"))]
pub fn is_open(_: &str) -> bool {
    false
}

/// Whether a folder has nothing inside.
pub fn is_empty(path: &str) -> Result<bool> {
    Ok(done(path, fs::read_dir(disk(path)))?.next().is_none())
}

/// Copies the file, its time included, and returns the content. By the time of its index, Git knows which files may have
/// changed after it was written.
pub fn duplicate(from: &str, to: &str) -> Result<Vec<u8>> {
    let mut source = done(from, File::open(disk(from)))?;
    let data = done(from, source.metadata())?;
    let time = done(from, data.modified())?;
    let mut content = Vec::new();
    done(from, source.read_to_end(&mut content))?;
    let mut copy = done(to, File::create(disk(to)))?;
    done(to, copy.write_all(&content).and_then(|()| copy.set_modified(time)))?;
    permit(&data, to);
    Ok(content)
}

/// Puts a file in the place of another in one step, and its time goes with it.
pub fn take_place(from: &str, to: &str) -> Result<()> {
    for _ in 0..20 {
        if fs::rename(disk(from), disk(to)).is_ok() {
            return Ok(());
        }
        // On Windows it fails while another program is reading the file.
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    done(to, fs::rename(disk(from), disk(to)))
}

/// A lock as Git does it: the file exists while somebody is working.
pub struct Held(String);

impl Drop for Held {
    fn drop(&mut self) {
        let _ = remove(&self.0);
    }
}

/// Creates the file, until the answer is dropped. There is no answer when somebody else has it for two seconds.
pub fn hold(path: &str) -> Result<Option<Held>> {
    for _ in 0..40 {
        match File::options().write(true).create_new(true).open(disk(path)) {
            Ok(_) => return Ok(Some(Held(path.to_owned()))),
            // On Windows, a file that is being deleted gives the other error.
            Err(error) if error.kind() == ErrorKind::AlreadyExists || (cfg!(windows) && error.kind() == ErrorKind::PermissionDenied) => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(error) => return Err(Error::at(path, &error)),
        }
    }
    Ok(None)
}

/// Waits for the file to be free and holds it until the answer is dropped. Some network folders have no locks: then
/// there is nothing to hold.
pub fn lock(path: &str) -> Result<Option<File>> {
    let file = done(path, File::options().read(true).write(true).create(true).truncate(false).open(disk(path)))?;
    Ok(file.lock().is_ok().then_some(file))
}

/// Folders inside a folder, by name. Links are not included.
pub fn subfolders(path: &str) -> Result<Vec<String>> {
    let Some(entries) = found(path, fs::read_dir(disk(path)))? else { return Ok(Vec::new()) };
    let mut names = Vec::new();
    for entry in entries {
        let entry = done(path, entry)?;
        if done(path, entry.file_type())?.is_dir() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    names.sort();
    Ok(names)
}

/// Writes over the start of a file, only if it begins with `expected`. The length does not change.
pub fn overwrite_start(path: &str, expected: &str, start: &str) -> io::Result<()> {
    if fs::read(disk(path))?.starts_with(expected.as_bytes()) {
        File::options().write(true).open(disk(path))?.write_all(start.as_bytes())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(files: &[&str]) -> PathSet {
        PathSet::new(&files.iter().map(|file| (*file).to_owned()).collect::<Vec<_>>())
    }

    #[test]
    fn a_path_conflicts_with_the_same_file_and_with_a_folder_in_its_place() {
        let taken = set(&["app/config/base.json", "notes"]);
        for file in ["app/config/base.json", "app/config", "app", "notes", "notes/today.md"] {
            assert!(taken.conflicts(file), "{file}");
        }
        for file in ["app/config/other.json", "app/configs", "note", "base.json"] {
            assert!(!taken.conflicts(file), "{file}");
        }
    }

    #[test]
    fn folders_are_listed_once() {
        let files = ["a/b/c.txt", "a/b/d.txt", "e.txt"].map(str::to_owned);
        let mut found: Vec<_> = all_folders(&files).into_iter().collect();
        found.sort();
        assert_eq!(found, ["a", "a/b"]);
    }

    #[test]
    #[cfg(windows)]
    fn windows_paths() {
        assert_eq!(absolute("C:/project", r"src\..\bin\.\x"), "C:/project/bin/x");
        assert_eq!(absolute("C:/project", "D:/other/"), "D:/other");
        assert_eq!(absolute("C:/project", "c:file"), "C:/project/file");
        assert_eq!(absolute("C:/project", "/file"), "C:/file");
        assert_eq!(absolute("C:/project", "../../.."), "C:/");
        assert_eq!(absolute("", r"\\?\C:\project"), "C:/project");
        assert_eq!(absolute("", r"\\?\UNC\server\share\a"), "//server/share/a");
        assert_eq!(absolute("//server/share/a", "../../b"), "//server/share/b");
        assert_eq!(join("C:/", "file"), "C:/file");
        assert_eq!(relative("C:/Project/src", "c:/project/bin/x"), "../bin/x");
        assert_eq!(relative("C:/project", "D:/x"), "D:/x");
        assert_eq!(inside("C:/project", "C:/PROJECT/x").as_deref(), Some("x"));
        assert_eq!(inside("C:/project", "C:/project").as_deref(), Some(""));
        assert_eq!(inside("C:/project", "C:/project2"), None);
        assert_eq!(inside("C:/project", "D:/x"), None);
        assert_eq!(disk("C:/a/b."), PathBuf::from(r"\\?\C:\a\b."));
        assert_eq!(disk("//server/share/a"), PathBuf::from(r"\\?\UNC\server\share\a"));
        assert!(set(&["App/Base.txt"]).conflicts("app/base.TXT"));
    }

    #[test]
    #[cfg(not(windows))]
    fn unix_paths() {
        assert_eq!(absolute("/project", "src/../bin/./x"), "/project/bin/x");
        assert_eq!(absolute("/project", r"a\b"), r"/project/a\b");
        assert_eq!(relative("/project/src", "/project/bin/x"), "../bin/x");
        assert_eq!(inside("/project", "/project2"), None);
        assert_eq!(join("/", "file"), "/file");
        assert!(too_long(&format!("a/{}", "\u{e7}".repeat(128))));
        assert!(!too_long(&format!("{0}/{0}", "a".repeat(255))));
    }
}
