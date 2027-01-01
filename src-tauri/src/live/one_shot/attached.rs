//! What a CLI that runs one turn at a time gets of its conversation's attached files: a folder of
//! its own with copies of those its turns were sent, as long as the conversation holds them, and
//! for each file of this turn an argument or a line in the prompt.

use std::io::Read;
use std::path::{Path, PathBuf};

use crate::agent::AgentKind;
use crate::agent_sandbox::ATTACHMENTS;
use crate::error::{AppError, AppResult};
use crate::fsops::remove_entry;

const UNCLEARED: &str = "GitDesktop couldn't clear the folder with this session's attached files, so the turn didn't start. Check that its data folder can be written to, then try again.";
const NOT_COPIED: &str = "GitDesktop couldn't copy an attached file for the agent, so the turn didn't start. Check that its data folder can be written to, then try again.";
const UNREAD: &str = "An attached file couldn't be read.";

/// What a CLI reads as a picture or a PDF by the ending alone, so only the bytes give a file one
/// of these. They never give `svg`, which opencode would send as a picture: an SVG goes without
/// an ending.
const CLAIMED: [&str; 7] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "pdf"];

/// How many files of a turn go as arguments, of those that can. opencode refuses a run with more
/// `--file` (measured on 2.6.7), and Windows starts none whose command line grows too long. This
/// limit covers these arguments alone: Copilot's prompt is one too, and holds a line for each other
/// file.
const ARGUMENTS: usize = 100;

/// The id a file is kept under: `id`, then `-` and the name's ending in lower case, when that is
/// one to ten ASCII letters or digits. It always passes `sessions::validate_id`.
pub(crate) fn id_for(id: String, name: &str) -> String {
    let ending = Path::new(name).extension().and_then(|end| end.to_str());
    let ending = ending.unwrap_or_default().to_ascii_lowercase();
    match is_ending(&ending) {
        true => format!("{id}-{ending}"),
        false => id,
    }
}

fn is_ending(text: &str) -> bool {
    let plain = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    (1..=10).contains(&text.len()) && text.bytes().all(plain)
}

/// Whether `id` is one of `id_for`'s over a new id.
fn is_id(id: &str) -> bool {
    let (own, ending) = match id.split_once('-') {
        Some((own, ending)) => (own, Some(ending)),
        None => (id, None),
    };
    let hex = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    own.len() == 32 && own.bytes().all(hex) && ending.is_none_or(is_ending)
}

/// The id that a file with this `name` is kept under, when `name_for` gives such a name.
fn id_in(name: &str) -> Option<&str> {
    let (id, ending) = match name.split_once('.') {
        Some((id, ending)) => (id, Some(ending)),
        None => (name, None),
    };
    (is_id(id) && ending.is_none_or(is_ending)).then_some(id)
}

/// What a run gets of its conversation's files.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Attached {
    folder: Option<PathBuf>,
    files: Vec<Placed>,
}

/// One file of this turn, by both of its paths.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Placed {
    /// On this computer.
    pub(crate) here: PathBuf,
    /// In a container: `agent_sandbox::ATTACHMENTS`, then the same name.
    pub(crate) inside: String,
    pub(crate) kind: Kind,
}

/// What the first bytes say.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Kind {
    Picture,
    Pdf,
    Other,
}

/// The kind, and the ending that is sure.
fn kind_of(head: &[u8]) -> (Kind, Option<&'static str>) {
    if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        (Kind::Picture, Some("png"))
    } else if head.starts_with(b"\xff\xd8\xff") {
        (Kind::Picture, Some("jpg"))
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        (Kind::Picture, Some("gif"))
    } else if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP") {
        (Kind::Picture, Some("webp"))
    } else if head.starts_with(b"%PDF-") {
        (Kind::Pdf, Some("pdf"))
    } else {
        (Kind::Other, None)
    }
}

/// The name `agent` opens the stored `file` by, and what it is. `None` = it can't be read, or its
/// id isn't ours. A CLI reads the kind from the ending, and opencode's table calls `.ts` a video,
/// so opencode gets only an ending that the bytes confirm.
fn name_for(agent: AgentKind, file: &Path) -> Option<(String, Kind)> {
    let id = file.file_name()?.to_str().filter(|id| is_id(id))?;
    let mut head = Vec::with_capacity(12);
    let mut start = std::fs::File::open(file).ok()?.take(12);
    start.read_to_end(&mut head).ok()?;
    let (kind, sure) = kind_of(&head);
    let own = id.split_once('-').map(|(_, ending)| ending);
    let own = own.filter(|own| agent != AgentKind::Opencode && !CLAIMED.contains(own));
    let name = match sure.or(own) {
        Some(ending) => format!("{id}.{ending}"),
        None => id.to_string(),
    };
    Some((name, kind))
}

/// Whether `look` or `Copies::put_down` failed for a file: it can't be read, or can't be copied.
/// That fails every later message that brings the file, and none without one. A folder that can't
/// be cleared fails them all.
pub(crate) fn is_about_a_file(error: &AppError) -> bool {
    matches!(error, AppError::Command(why) if why == UNREAD || why.starts_with(NOT_COPIED))
}

/// Whether the system refused to start the CLI for the length of its command line. Files make it
/// longer, and so does the prompt of an agent that takes it there, so a later message that brings
/// the same files can fail the same way.
pub(crate) fn is_too_long(error: &AppError) -> bool {
    let AppError::Io(e) = error else {
        return false;
    };
    match cfg!(windows) {
        // By its number: a malformed path has the same kind.
        true => e.raw_os_error() == Some(206),
        false => e.kind() == std::io::ErrorKind::ArgumentListTooLong,
    }
}

/// What `look` leaves to be done in the agent's folder. In a container's turn that is only once no
/// earlier container of the session has the folder mounted: one would see the new files, and on
/// Windows it can hold an old one open.
#[must_use]
#[derive(Debug, Clone)]
pub(crate) struct Copies {
    folder: PathBuf,
    held: Vec<String>,
    /// Each file in the session's own store, and its place in the folder.
    files: Vec<(PathBuf, PathBuf)>,
    /// Whether the turn is told of the folder.
    is_named: bool,
}

fn refused(why: &str, e: std::io::Error) -> AppError {
    AppError::Command(format!("{why} ({e})"))
}

/// What a turn is told of `files` (paths in the session's own store), which it opens in `folder`
/// under the names that `agent` needs. Of the files whose ids are in `held`, the folder keeps those
/// that are there already: nothing puts a missing one back. Writes nothing, and blocks.
pub(crate) fn look(
    agent: AgentKind,
    folder: &Path,
    files: &[PathBuf],
    held: &[String],
) -> AppResult<(Attached, Copies)> {
    let entries = entries(folder, held).map_err(|e| refused(UNCLEARED, e))?;
    let is_named = !files.is_empty() || entries.iter().any(|(_, stays)| *stays);
    let named = files.iter().map(|file| name_for(agent, file));
    let named: Option<Vec<_>> = named.collect();
    let named = named.ok_or_else(|| AppError::Command(UNREAD.into()))?;
    let placed = named.into_iter().map(|(name, kind)| Placed {
        here: folder.join(&name),
        inside: format!("{ATTACHMENTS}/{name}"),
        kind,
    });
    let placed: Vec<Placed> = placed.collect();
    let places = placed.iter().map(|file| file.here.clone());
    let copies = Copies {
        folder: folder.to_path_buf(),
        held: held.to_vec(),
        files: files.iter().cloned().zip(places).collect(),
        is_named,
    };
    let attached = Attached {
        folder: is_named.then(|| folder.to_path_buf()),
        files: placed,
    };
    Ok((attached, copies))
}

impl Copies {
    /// Clears the folder of all but the held files, then copies the turn's into it. It makes no
    /// folder that the turn isn't told of, removes none, and blocks.
    pub(crate) fn put_down(self) -> AppResult<()> {
        clear(&self.folder, &self.held).map_err(|e| refused(UNCLEARED, e))?;
        if self.is_named {
            // Also when the last file in it went since `look`: the arguments name the folder, and
            // Docker would make a missing one as root.
            let why = match self.files.is_empty() {
                true => UNCLEARED,
                false => NOT_COPIED,
            };
            std::fs::create_dir_all(&self.folder).map_err(|e| refused(why, e))?;
        }
        for (from, to) in &self.files {
            put(from, to).map_err(|e| refused(NOT_COPIED, e))?;
        }
        Ok(())
    }
}

/// What is in `folder`, each with whether it stays: a plain file with one of our names and an id in
/// `held`. Nothing when no folder stands there, a link to one included.
fn entries(folder: &Path, held: &[String]) -> std::io::Result<Vec<(PathBuf, bool)>> {
    match folder.symlink_metadata() {
        Ok(there) if there.is_dir() => {}
        Ok(_) => return Ok(Vec::new()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    }
    // By its plain path Windows can't remove a file named after a device, such as `nul`, or one
    // whose name ends in a dot or a space.
    let folder = folder
        .canonicalize()
        .unwrap_or_else(|_| folder.to_path_buf());
    let entries = std::fs::read_dir(folder)?.map(|entry| {
        let entry = entry?;
        let (name, path) = (entry.file_name(), entry.path());
        let id = name.to_str().and_then(id_in);
        let is_held = id.is_some_and(|id| held.iter().any(|one| one == id));
        let stays = is_held && path.symlink_metadata()?.is_file();
        Ok((path, stays))
    });
    entries.collect()
}

/// Removes what stands in `folder`'s place, and what is in it and doesn't stay. An agent on this
/// computer can write there, and Copilot loads agents and skills from a folder it is given.
fn clear(folder: &Path, held: &[String]) -> std::io::Result<()> {
    if folder.symlink_metadata().is_ok_and(|there| !there.is_dir()) {
        return remove_entry(folder);
    }
    for (path, stays) in entries(folder, held)? {
        if !stays {
            remove_entry(&path)?;
        }
    }
    Ok(())
}

/// Always a new copy: an agent that may edit can write in its folder, so what is there can have been
/// changed, and a second name of the stored file would let it change what the page shows and a fork
/// copies. Nothing is ever written into a file that is there, which an agent can have made a second
/// name of another one.
fn put(from: &Path, to: &Path) -> std::io::Result<()> {
    match to.symlink_metadata() {
        Ok(_) => remove_entry(to)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut stored = std::fs::File::open(from)?;
    let mut copy = std::fs::File::create_new(to)?;
    let copied = std::io::copy(&mut stored, &mut copy);
    drop(copy);
    if copied.is_err() {
        let _ = std::fs::remove_file(to);
    }
    copied.map(|_| ())
}

impl Placed {
    /// Its path where the agent runs.
    fn path(&self, container: bool) -> String {
        match container {
            true => self.inside.clone(),
            false => self.here.to_string_lossy().into_owned(),
        }
    }

    /// Whether an argument can tell `kind` of it. Codex splits the value of `--image` at commas.
    fn fits_an_argument(&self, kind: AgentKind, container: bool) -> bool {
        match kind {
            AgentKind::Codex => self.kind == Kind::Picture && !self.path(container).contains(','),
            AgentKind::Copilot => self.kind != Kind::Other,
            AgentKind::Opencode => true,
            AgentKind::Claude | AgentKind::Antigravity => false,
        }
    }
}

impl Attached {
    /// This turn's files, in the order in which its prompt names them.
    pub(crate) fn files(&self) -> &[Placed] {
        &self.files
    }

    /// The folder on this computer, which is there once the copies are put down; `None` when no
    /// file is to be in it.
    pub(crate) fn folder(&self) -> Option<&Path> {
        self.folder.as_deref()
    }

    /// This turn's files, each with whether an argument tells `kind` of it. A line in the prompt
    /// tells it of the others.
    fn by_argument(
        &self,
        kind: AgentKind,
        container: bool,
    ) -> impl Iterator<Item = (&Placed, bool)> {
        let mut arguments = 0;
        self.files().iter().map(move |file| {
            let by_it = arguments < ARGUMENTS && file.fits_an_argument(kind, container);
            arguments += usize::from(by_it);
            (file, by_it)
        })
    }

    /// `args` with what tells this CLI about the files. Copilot, and Claude at Plan, refuse a read
    /// outside the folders they are given, so they get this one in a later turn without a file too.
    pub(crate) fn add_to(
        &self,
        kind: AgentKind,
        container: bool,
        mut args: Vec<String>,
    ) -> Vec<String> {
        let folder = self.folder().map(|here| match container {
            true => ATTACHMENTS.to_string(),
            false => here.to_string_lossy().into_owned(),
        });
        let files = self.by_argument(kind, container);
        let files = files.filter(|(_, by_it)| *by_it);
        let paths = files.map(|(file, _)| file.path(container));
        let after = |flag: &str, path: String| [flag.to_string(), path];
        match kind {
            // One argument each and ahead of the rest: the flag takes several values, so it would
            // swallow the `-` at the end.
            AgentKind::Codex => {
                let exec = args.iter().position(|arg| arg == "exec");
                let at = exec.map_or(0, |at| at + 1);
                args.splice(at..at, paths.map(|path| format!("--image={path}")));
            }
            AgentKind::Claude => {
                args.extend(folder.into_iter().flat_map(|path| after("--add-dir", path)));
            }
            AgentKind::Copilot => {
                args.extend(folder.into_iter().flat_map(|path| after("--add-dir", path)));
                args.extend(paths.flat_map(|path| after("--attachment", path)));
            }
            AgentKind::Opencode => args.extend(paths.flat_map(|path| after("--file", path))),
            AgentKind::Antigravity => {}
        }
        args
    }

    /// `prompt` with one line for each file of this turn that no argument carries.
    pub(crate) fn told(&self, kind: AgentKind, container: bool, mut prompt: String) -> String {
        for (file, by_it) in self.by_argument(kind, container) {
            if !by_it {
                prompt.push_str(&format!(
                    "\n\nAttached file, which you may open although it is outside the repository: {}",
                    file.path(container)
                ));
            }
        }
        prompt
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str = "0123456789abcdef0123456789abcdef";
    const TWO: &str = "fedcba9876543210fedcba9876543210";
    const THREE: &str = "00112233445566778899aabbccddeeff";
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n and more";
    const PDF: &[u8] = b"%PDF-1.7 and more";

    const EVERY_AGENT: [AgentKind; 5] = [
        AgentKind::Claude,
        AgentKind::Codex,
        AgentKind::Copilot,
        AgentKind::Opencode,
        AgentKind::Antigravity,
    ];

    /// A session's store and the place of its agent's folder.
    struct Room(tempfile::TempDir);

    impl Room {
        fn new() -> Self {
            let room = Self(tempfile::tempdir().unwrap());
            std::fs::create_dir(room.0.path().join("store")).unwrap();
            room
        }

        fn folder(&self) -> PathBuf {
            self.0.path().join("agent")
        }

        fn stored(&self, id: &str, bytes: &[u8]) -> PathBuf {
            let file = self.0.path().join("store").join(id);
            std::fs::write(&file, bytes).unwrap();
            file
        }

        /// The conversation holds every file of the store.
        fn show(&self, agent: AgentKind, files: &[PathBuf]) -> Attached {
            let held = names_in(&self.0.path().join("store"));
            self.show_of(agent, files, &held)
        }

        fn show_of(&self, agent: AgentKind, files: &[PathBuf], held: &[String]) -> Attached {
            show(agent, &self.folder(), files, held).unwrap()
        }

        /// The name `agent` opens `bytes` by when they are kept under `ONE` and then `ending`.
        fn name(&self, agent: AgentKind, ending: &str, bytes: &[u8]) -> String {
            let file = self.stored(&format!("{ONE}{ending}"), bytes);
            let shown = self.show(agent, &[file]);
            let name = shown.files()[0].here.file_name().unwrap();
            name.to_str().unwrap().replacen(ONE, "n", 1)
        }

        fn listing(&self) -> Vec<String> {
            names_in(&self.folder())
        }
    }

    /// Both halves, as a turn on this computer runs them.
    fn show(
        agent: AgentKind,
        folder: &Path,
        files: &[PathBuf],
        held: &[String],
    ) -> AppResult<Attached> {
        let (attached, copies) = look(agent, folder, files, held)?;
        copies.put_down()?;
        Ok(attached)
    }

    fn names_in(folder: &Path) -> Vec<String> {
        let entries = std::fs::read_dir(folder).unwrap();
        let name = |entry: std::io::Result<std::fs::DirEntry>| entry.unwrap().file_name();
        let mut names: Vec<String> = entries
            .map(|entry| name(entry).into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| arg.to_string()).collect()
    }

    /// Links `at` to the folder `target`, on Windows as a junction, which needs no rights.
    fn link_to_folder(target: &Path, at: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(at, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, at).unwrap();
    }

    #[test]
    fn an_id_takes_only_a_plain_ending_from_the_name() {
        let long = format!("{}.txt", "x".repeat(200));
        for (name, id) in [
            ("a.CSV", "n-csv"),
            ("x.tar.gz", "n-gz"),
            ("con.txt", "n-txt"),
            ("-rf.sh", "n-sh"),
            ("a: b, \"c\".md", "n-md"),
            (&long, "n-txt"),
            ("x.abcdefghij", "n-abcdefghij"),
            ("notes", "n"),
            (".env", "n"),
            ("a.", "n"),
            ("../..", "n"),
            ("x.p\"y", "n"),
            ("x.a,b", "n"),
            ("x.csv\n## y", "n"),
            ("x.ü", "n"),
            ("x.abcdefghijk", "n"),
            ("", "n"),
        ] {
            let made = id_for("n".into(), name);
            assert_eq!(made, id, "{name:?}");
            crate::sessions::validate_id(&made).unwrap();
        }
    }

    #[test]
    fn a_file_is_named_by_its_first_bytes_ahead_of_its_own_ending() {
        let room = Room::new();
        for (ending, bytes, name) in [
            ("-txt", PNG, "n-txt.png"),
            ("", b"\xff\xd8\xff\xe0 and more".as_slice(), "n.jpg"),
            ("-txt", b"GIF87a and more", "n-txt.gif"),
            ("-png", b"GIF89a and more", "n-png.gif"),
            ("-txt", b"RIFF\0\0\0\0WEBPVP8 ", "n-txt.webp"),
            ("-txt", PDF, "n-txt.pdf"),
            ("-png", b"a text", "n-png"),
            ("-svg", b"<svg></svg>", "n-svg"),
            ("-pdf", b"a text", "n-pdf"),
            ("-csv", b"a,b", "n-csv.csv"),
            ("-ts", b"let a;", "n-ts.ts"),
            ("", b"a text", "n"),
            ("", b"", "n"),
            ("-csv", b"", "n-csv.csv"),
            ("-wav", b"RIFF\0\0\0\0WAVEfmt ", "n-wav.wav"),
        ] {
            for agent in EVERY_AGENT {
                if agent != AgentKind::Opencode {
                    assert_eq!(room.name(agent, ending, bytes), name, "{agent:?}");
                }
            }
        }
    }

    #[test]
    fn opencode_gets_no_ending_that_the_bytes_dont_confirm() {
        let room = Room::new();
        for (ending, bytes, name) in [
            ("-ts", b"let a;".as_slice(), "n-ts"),
            ("-rs", b"fn a() {}", "n-rs"),
            ("", b"a text", "n"),
            ("-txt", PNG, "n-txt.png"),
            ("-txt", PDF, "n-txt.pdf"),
        ] {
            assert_eq!(room.name(AgentKind::Opencode, ending, bytes), name);
        }
    }

    #[test]
    fn the_folder_holds_only_what_was_sent_and_keeps_it() {
        let room = Room::new();
        assert_eq!(room.show(AgentKind::Claude, &[]), Attached::default());
        assert!(!room.folder().exists(), "no file, no folder");

        let sent = room.stored(&format!("{ONE}-txt"), b"sent");
        room.stored(&format!("{TWO}-txt"), b"still in the queue");
        let shown = room.show(AgentKind::Claude, &[sent]);
        let name = format!("{ONE}-txt.txt");
        assert_eq!(room.listing(), std::slice::from_ref(&name));
        assert_eq!(shown.folder(), Some(room.folder().as_path()));
        assert_eq!(std::fs::read(room.folder().join(&name)).unwrap(), b"sent");

        let later = room.show(AgentKind::Claude, &[]);
        assert_eq!(later.folder(), Some(room.folder().as_path()));
        assert_eq!(later.files(), []);
        assert_eq!(room.listing(), [name]);
    }

    #[test]
    fn a_file_that_isnt_ours_or_isnt_there_is_refused_and_nothing_is_written() {
        let room = Room::new();
        let good = room.stored(ONE, b"good");
        let store = good.parent().unwrap();
        let short = &ONE[1..];
        for bad in [
            store.join(TWO),
            store.join(".."),
            room.stored("notes.txt", b"x"),
            room.stored(short, b"x"),
            room.stored(&format!("{ONE}-a-b"), b"x"),
        ] {
            let refused = show(
                AgentKind::Codex,
                &room.folder(),
                &[good.clone(), bad.clone()],
                &[],
            );
            assert!(refused.as_ref().is_err_and(is_about_a_file));
            let why = refused.map_err(|error| error.to_string());
            assert_eq!(why, Err(UNREAD.to_string()), "{}", bad.display());
            assert!(!room.folder().exists(), "{}", bad.display());
        }
    }

    /// Everything below `root`, with what each file holds.
    fn tree(root: &Path) -> Vec<(PathBuf, Option<Vec<u8>>)> {
        let mut all = Vec::new();
        for entry in std::fs::read_dir(root).unwrap() {
            let path = entry.unwrap().path();
            let there = path.symlink_metadata().unwrap();
            if there.is_dir() {
                all.extend(tree(&path));
            }
            let bytes = there.is_file().then(|| std::fs::read(&path).unwrap());
            all.push((path, bytes));
        }
        all.sort();
        all
    }

    #[test]
    fn a_look_writes_nothing_and_says_what_the_folder_will_hold() {
        let room = Room::new();
        let id = format!("{ONE}-txt");
        let (sent, other) = (room.stored(&id, b"sent"), room.stored(TWO, b"other"));
        let folder = room.folder();
        let held = [id.clone(), TWO.to_string(), THREE.to_string()];
        type Plants = fn(&Path);
        let cases: [(&str, Plants, &[PathBuf], bool); 7] = [
            ("nothing", |_| {}, &[], false),
            (
                "a file of this turn",
                |_| {},
                std::slice::from_ref(&other),
                true,
            ),
            (
                "an empty folder",
                |at| std::fs::create_dir(at).unwrap(),
                &[],
                false,
            ),
            (
                "a held file",
                |at| {
                    std::fs::create_dir(at).unwrap();
                    std::fs::write(at.join(format!("{ONE}-txt.txt")), "changed").unwrap();
                    std::fs::write(at.join("CLAUDE.md"), "x").unwrap();
                },
                &[],
                true,
            ),
            (
                "none that stays",
                |at| {
                    std::fs::create_dir_all(at.join(THREE)).unwrap();
                    std::fs::write(at.join("CLAUDE.md"), "x").unwrap();
                    std::fs::write(at.join(format!("{ONE}-csv.csv")), "x").unwrap();
                },
                &[],
                false,
            ),
            (
                "a file in its place",
                |at| std::fs::write(at, "x").unwrap(),
                &[],
                false,
            ),
            (
                "a link in its place",
                |at| link_to_folder(at.parent().unwrap().join("store").as_path(), at),
                &[],
                false,
            ),
        ];
        for (what, plant, files, is_named) in cases {
            plant(&folder);
            let before = tree(room.0.path());
            let (attached, copies) = look(AgentKind::Claude, &folder, files, &held).unwrap();
            assert_eq!(tree(room.0.path()), before, "{what}");
            let named = is_named.then_some(folder.as_path());
            assert_eq!(attached.folder(), named, "{what}");

            copies.put_down().unwrap();
            let is_there = folder.is_dir() && !room.listing().is_empty();
            assert_eq!(is_there, is_named, "{what}");
            let there = |file: &Placed| file.here.is_file();
            assert!(attached.files().iter().all(there), "{what}");
            std::fs::remove_dir_all(&folder).ok();
        }
        assert_eq!(std::fs::read(sent).unwrap(), b"sent");
    }

    /// The arguments name it by then, and Docker makes a missing one as root.
    #[test]
    fn a_folder_that_a_turn_is_told_of_is_there_although_its_last_file_went() {
        for whole in [false, true] {
            let room = Room::new();
            let file = room.stored(ONE, b"sent");
            room.show(AgentKind::Claude, &[file]);
            let held = [ONE.to_string()];
            let (attached, copies) = look(AgentKind::Claude, &room.folder(), &[], &held).unwrap();
            assert_eq!(attached.folder(), Some(room.folder().as_path()));
            match whole {
                true => std::fs::remove_dir_all(room.folder()).unwrap(),
                false => std::fs::remove_file(room.folder().join(ONE)).unwrap(),
            }
            copies.put_down().unwrap();
            assert_eq!(room.listing(), [""; 0], "the folder itself: {whole}");
        }
    }

    #[test]
    fn a_failed_copy_is_about_a_file_and_a_failed_folder_without_one_isnt() {
        let room = Room::new();
        let file = room.stored(ONE, b"sent");
        room.show(AgentKind::Claude, std::slice::from_ref(&file));
        let held = [ONE.to_string()];
        let look = |files: &[PathBuf]| {
            let looked = look(AgentKind::Claude, &room.folder(), files, &held);
            looked.unwrap().1
        };
        let (sends, later) = (look(std::slice::from_ref(&file)), look(&[]));
        std::fs::remove_file(&file).unwrap();
        let error = sends.put_down().unwrap_err();
        assert!(is_about_a_file(&error), "{error}");

        // No folder can be made below a file. On Linux and macOS the clearing fails there first, so
        // only Windows tests which reason `put_down` gives for a folder that it can't make.
        let below = room.stored(TWO, b"x").join("agent");
        let nowhere = Copies {
            folder: below,
            ..later
        };
        let error = nowhere.put_down().unwrap_err();
        assert!(!is_about_a_file(&error), "{error}");
    }

    #[test]
    fn only_plain_files_with_our_names_are_left_when_a_cli_starts() {
        let room = Room::new();
        let sent = room.stored(&format!("{ONE}-txt"), b"sent");
        room.show(AgentKind::Copilot, &[sent]);
        let folder = room.folder();
        let outside = room.0.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("kept"), "kept").unwrap();
        let plant = || {
            std::fs::write(folder.join("CLAUDE.md"), "x").unwrap();
            std::fs::create_dir_all(folder.join(".github/agents")).unwrap();
            std::fs::write(folder.join(".github/copilot-instructions.md"), "x").unwrap();
            std::fs::write(folder.join(".github/agents/x.md"), "x").unwrap();
            std::fs::create_dir(folder.join(format!("{TWO}.md"))).unwrap();
            std::fs::write(folder.join(format!("{TWO}.md/SKILL.md")), "x").unwrap();
            link_to_folder(&outside, &folder.join(THREE));
            #[cfg(unix)]
            {
                let link = folder.join(format!("{THREE}-txt.txt"));
                std::os::unix::fs::symlink(outside.join("kept"), link).unwrap();
            }
        };
        // Their ids are known, so only what they are can count against them.
        let (one, three) = (format!("{ONE}-txt"), format!("{THREE}-txt"));
        let held = [one, TWO.into(), THREE.into(), three];
        plant();
        let shown = room.show_of(AgentKind::Copilot, &[], &held);
        assert_eq!(room.listing(), [format!("{ONE}-txt.txt")]);
        assert_eq!(shown.folder(), Some(folder.as_path()));

        std::fs::remove_file(folder.join(format!("{ONE}-txt.txt"))).unwrap();
        plant();
        let shown = room.show_of(AgentKind::Copilot, &[], &held);
        assert_eq!(shown.folder(), None);
        assert_eq!(room.listing(), [""; 0], "the empty folder stays");
        let kept = || std::fs::read_to_string(outside.join("kept")).unwrap();
        assert_eq!(kept(), "kept");

        std::fs::remove_dir(&folder).unwrap();
        link_to_folder(&outside, &folder);
        assert_eq!(room.show(AgentKind::Copilot, &[]).folder(), None);
        assert!(folder.symlink_metadata().is_err(), "the link went");
        assert_eq!(kept(), "kept");
    }

    #[cfg(windows)]
    #[test]
    fn a_turn_doesnt_start_over_a_folder_that_cant_be_cleared() {
        use std::os::windows::fs::OpenOptionsExt;
        let room = Room::new();
        std::fs::create_dir(room.folder()).unwrap();
        let planted = room.folder().join("CLAUDE.md");
        std::fs::write(&planted, "x").unwrap();
        let mut alone = std::fs::OpenOptions::new();
        let held = alone.read(true).share_mode(0).open(&planted).unwrap();
        let sent = room.stored(ONE, b"sent");
        let refused = show(AgentKind::Claude, &room.folder(), &[sent], &[]);
        let error = refused.unwrap_err();
        assert!(!is_about_a_file(&error));
        // The sentence, and then what the system said.
        let why = error.to_string();
        let system = why.strip_prefix(UNCLEARED).expect(&why);
        let system = system.strip_prefix(" (").and_then(|s| s.strip_suffix(')'));
        assert!(!system.expect(&why).trim().is_empty(), "{why}");
        drop(held);
        assert_eq!(room.show(AgentKind::Claude, &[]).folder(), None);
    }

    /// An agent on this computer can make them.
    #[cfg(windows)]
    #[test]
    fn files_that_windows_opens_by_no_plain_path_are_cleared_too() {
        let room = Room::new();
        std::fs::create_dir(room.folder()).unwrap();
        let folder = room.folder().canonicalize().unwrap();
        for name in ["nul", "ends in a dot.", "ends in a space "] {
            std::fs::write(folder.join(name), "x").unwrap();
        }
        assert_eq!(room.listing().len(), 3);
        let sent = room.stored(ONE, b"sent");
        let shown = room.show(AgentKind::Claude, &[sent]);
        assert_eq!(room.listing(), [ONE]);
        assert_eq!(shown.folder(), Some(room.folder().as_path()));
    }

    #[test]
    fn each_file_has_its_path_here_and_in_a_container() {
        let room = Room::new();
        let files = [
            room.stored(&format!("{TWO}-csv"), b"a,b"),
            room.stored(ONE, PNG),
        ];
        let shown = room.show(AgentKind::Claude, &files);
        let placed = |name: &str, kind| Placed {
            here: room.folder().join(name),
            inside: format!("/attachments/{name}"),
            kind,
        };
        let want = [
            placed(&format!("{TWO}-csv.csv"), Kind::Other),
            placed(&format!("{ONE}.png"), Kind::Picture),
        ];
        assert_eq!(shown.files(), want);
    }

    /// An agent that may edit can write into its file, also without a change of its length. When the
    /// file is due again, it goes out as it was sent.
    #[test]
    fn what_an_agent_does_to_its_file_never_reaches_the_stored_one() {
        let room = Room::new();
        let file = room.stored(ONE, b"the bytes");
        let shown = room.show(AgentKind::Claude, std::slice::from_ref(&file));
        let here = &shown.files()[0].here;
        assert_eq!(std::fs::read(here).unwrap(), b"the bytes");
        let mut own = std::fs::OpenOptions::new().write(true).open(here).unwrap();
        std::io::Write::write_all(&mut own, b"changed").unwrap();
        drop(own);
        assert_eq!(std::fs::read(here).unwrap(), b"changedes");
        assert_eq!(std::fs::read(&file).unwrap(), b"the bytes");
        room.show(AgentKind::Claude, std::slice::from_ref(&file));
        assert_eq!(std::fs::read(here).unwrap(), b"the bytes");
        assert_eq!(std::fs::read(file).unwrap(), b"the bytes");
    }

    #[test]
    fn a_file_whose_id_isnt_held_goes_under_each_of_its_names() {
        for agent in EVERY_AGENT {
            let room = Room::new();
            let [goes, stays] = [ONE, TWO].map(|id| format!("{id}-ts"));
            let files = [&goes, &stays].map(|id| room.stored(id, b"let a;"));
            // The two give each file another name.
            for first in [AgentKind::Claude, AgentKind::Opencode] {
                room.show(first, &files);
            }
            assert_eq!(room.listing().len(), 4);
            let held = std::slice::from_ref(&stays);
            let shown = room.show_of(agent, &[], held);
            let both = [stays.clone(), format!("{stays}.ts")];
            assert_eq!(room.listing(), both, "{agent:?}");
            assert_eq!(shown.folder(), Some(room.folder().as_path()));

            assert_eq!(room.show_of(agent, &[], &[]), Attached::default());
            assert_eq!(room.listing(), [""; 0], "{agent:?}");
        }
    }

    #[test]
    fn a_file_of_another_length_is_put_there_again() {
        let room = Room::new();
        let file = room.stored(ONE, b"the bytes");
        let at = room.folder().join(ONE);
        std::fs::create_dir(room.folder()).unwrap();
        std::fs::write(&at, "cut").unwrap();
        room.show(AgentKind::Claude, &[file]);
        assert_eq!(std::fs::read(&at).unwrap(), b"the bytes");
    }

    /// A picture, a PDF and a text in one message, in this order.
    fn a_message(room: &Room) -> [PathBuf; 3] {
        [
            room.stored(ONE, PNG),
            room.stored(TWO, PDF),
            room.stored(&format!("{THREE}-txt"), b"a text"),
        ]
    }

    #[test]
    fn a_file_goes_by_an_argument_or_by_a_line_and_never_by_both() {
        let room = Room::new();
        for agent in EVERY_AGENT {
            for container in [false, true] {
                std::fs::remove_dir_all(room.folder()).ok();
                let shown = room.show(agent, &a_message(&room));
                let folder = match container {
                    true => "/attachments".to_string(),
                    false => room.folder().to_str().unwrap().to_string(),
                };
                let at = |name: String| match container {
                    true => format!("/attachments/{name}"),
                    false => room.folder().join(name).to_str().unwrap().to_string(),
                };
                let (picture, pdf) = (at(format!("{ONE}.png")), at(format!("{TWO}.pdf")));
                let text = match agent {
                    AgentKind::Opencode => at(format!("{THREE}-txt")),
                    _ => at(format!("{THREE}-txt.txt")),
                };
                let line = |path: &str| {
                    format!("\n\nAttached file, which you may open although it is outside the repository: {path}")
                };
                let image = format!("--image={picture}");
                let (argv, lines): (Vec<&str>, Vec<&str>) = match agent {
                    AgentKind::Claude => (
                        vec!["exec", "resume", "-", "--add-dir", &folder],
                        vec![&picture, &pdf, &text],
                    ),
                    AgentKind::Codex => (vec!["exec", &image, "resume", "-"], vec![&pdf, &text]),
                    AgentKind::Copilot => (
                        vec![
                            "exec",
                            "resume",
                            "-",
                            "--add-dir",
                            &folder,
                            "--attachment",
                            &picture,
                            "--attachment",
                            &pdf,
                        ],
                        vec![&text],
                    ),
                    AgentKind::Opencode => (
                        vec![
                            "exec", "resume", "-", "--file", &picture, "--file", &pdf, "--file",
                            &text,
                        ],
                        vec![],
                    ),
                    AgentKind::Antigravity => {
                        (vec!["exec", "resume", "-"], vec![&picture, &pdf, &text])
                    }
                };
                let row = format!("{agent:?}, container: {container}");
                let base = args(&["exec", "resume", "-"]);
                assert_eq!(shown.add_to(agent, container, base.clone()), argv, "{row}");
                let lines: String = lines.into_iter().map(line).collect();
                let told = shown.told(agent, container, "Look".into());
                assert_eq!(told, format!("Look{lines}"), "{row}");

                let none = Attached::default();
                assert_eq!(none.add_to(agent, container, base.clone()), base, "{row}");
                assert_eq!(none.told(agent, container, "Look".into()), "Look", "{row}");
            }
        }
    }

    #[test]
    fn a_codex_picture_whose_path_holds_a_comma_goes_by_a_line() {
        let room = Room::new();
        let folder = room.0.path().join("Doe, Jo");
        let picture = room.stored(ONE, PNG);
        let shown = show(AgentKind::Codex, &folder, &[picture], &[]).unwrap();
        let here = folder.join(format!("{ONE}.png"));
        let base = args(&["exec", "-"]);
        let argv = |container| shown.add_to(AgentKind::Codex, container, base.clone());
        let told = |container| shown.told(AgentKind::Codex, container, String::new());
        assert_eq!(argv(false), base);
        let line = "Attached file, which you may open although it is outside the repository: ";
        assert_eq!(told(false), format!("\n\n{line}{}", here.display()));
        let image = format!("--image=/attachments/{ONE}.png");
        assert_eq!(argv(true), ["exec", &image, "-"]);
        assert_eq!(told(true), "");
    }

    #[test]
    fn no_agent_gets_more_than_a_hundred_files_by_argument() {
        let room = Room::new();
        let files: Vec<PathBuf> = (0..101)
            .map(|nth| room.stored(&format!("{nth:032x}"), PNG))
            .collect();
        for (agent, flag) in [
            (AgentKind::Codex, "--image"),
            (AgentKind::Copilot, "--attachment"),
            (AgentKind::Opencode, "--file"),
        ] {
            let shown = room.show(agent, &files);
            for container in [false, true] {
                let argv = shown.add_to(agent, container, args(&["exec"]));
                let paths = shown.files().iter().map(|file| file.path(container));
                let mut paths: Vec<String> = paths.collect();
                let last = paths.pop().unwrap();
                assert!(last.ends_with(&format!("{:032x}.png", 100)), "{last}");
                assert_eq!(paths.len(), 100);
                let by_it = paths.into_iter().flat_map(|path| match agent {
                    AgentKind::Codex => vec![format!("{flag}={path}")],
                    _ => vec![flag.to_string(), path],
                });
                let by_it: Vec<String> = by_it.collect();
                assert!(argv.ends_with(&by_it), "{agent:?}: {argv:?}");
                assert!(!argv.iter().any(|arg| arg.contains(&last)), "{agent:?}");
                let told = shown.told(agent, container, "Look".into());
                assert_eq!(told, format!("Look\n\nAttached file, which you may open although it is outside the repository: {last}"));
            }
        }
    }

    #[test]
    fn a_file_that_goes_by_a_line_takes_no_arguments_place() {
        let room = Room::new();
        let text = |nth: u32| room.stored(&format!("{nth:032x}-txt"), b"text");
        let mut files: Vec<PathBuf> = (0..100).map(text).collect();
        files.push(room.stored(ONE, PNG));
        for agent in [AgentKind::Codex, AgentKind::Copilot] {
            let shown = room.show(agent, &files);
            let picture = shown.files()[100].path(false);
            let argv = shown.add_to(agent, false, args(&["exec"]));
            let carries = |arg: &&String| arg.ends_with(&picture);
            assert_eq!(argv.iter().filter(carries).count(), 1, "{agent:?}");
            let told = shown.told(agent, false, "Look".into());
            assert!(!told.contains(&picture), "{agent:?}");
            assert_eq!(
                told.matches("\n\nAttached file, ").count(),
                100,
                "{agent:?}"
            );
        }
    }

    #[test]
    fn a_later_turn_without_files_still_opens_the_folder() {
        let room = Room::new();
        room.show(AgentKind::Claude, &a_message(&room));
        let folder = room.folder().to_str().unwrap().to_string();
        for agent in EVERY_AGENT {
            let later = room.show(agent, &[]);
            let opens = matches!(agent, AgentKind::Claude | AgentKind::Copilot);
            for (container, folder) in [(false, folder.as_str()), (true, "/attachments")] {
                let want: &[&str] = match opens {
                    true => &["x", "--add-dir", folder],
                    false => &["x"],
                };
                assert_eq!(later.add_to(agent, container, args(&["x"])), want);
                assert_eq!(later.told(agent, container, "Look".into()), "Look");
            }
        }
    }
}
