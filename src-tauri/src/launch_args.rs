//! What the words after `gitdesktop` mean: the one place launch arguments are read,
//! by the app's own start, by a second start handed to the running app, and by the
//! Windows terminal launcher.
//!
//! Std only: the launcher is a separate small program that includes this file by
//! path, so a `crate::` or dependency import here would not compile there.

use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Component, Path, PathBuf, Prefix};
use std::time::{SystemTime, UNIX_EPOCH};

/// A process that already resolved the request passes it on behind this option, with
/// the terminal's folder and the moment the command was typed as its values. The app
/// then runs from a neutral folder, and a Unix start knows not to detach a second time.
const FROM_TERMINAL: &str = "--from-terminal";

/// The system starts the app with this word and then the address, for a link another
/// program opened. Any web page can send one, so nothing else in such a launch counts.
pub const LINK_MARKER: &str = "--open-link";

/// The system's folder menus start the app with this word and then the folder. A word of its
/// own, so that no folder's name is ever read as a command.
pub const FROM_FOLDER_MENU: &str = "--from-folder-menu";

/// The Windows uninstallers start the app with this word alone, right before they delete it. So
/// does a setup that is cancelled after it removed the old version, from the copy it carries.
pub const GIVE_BACK_LINKS: &str = "--give-back-links";

/// The Windows installer starts the app with this word alone, to put it into the folder menus.
pub const ADD_FOLDER_MENU: &str = "--add-folder-menu";

/// The kind of link github.com's "Open with GitHub Desktop" button sends.
pub const LINK_SCHEME: &str = "x-github-client";

const NO_BASE: &str = "Couldn't tell which folder to start from. Give the full path.";
const OPEN_USAGE: &str = "gitdesktop open takes one folder. Put a path with spaces in quotes.";
const CLONE_USAGE: &str = "gitdesktop clone needs one address or owner/name.";
const NOT_AN_ADDRESS: &str = "That isn't an address GitDesktop can clone.";
const NO_CHOSEN_FOLDER: &str =
    "GitDesktop couldn't tell which folder to open. Choose one folder and try again.";
const CHOSEN_LOSES_ITS_END: &str =
    "GitDesktop can't open a folder whose name ends in a space or a dot.";
const CHOSEN_IS_BELOW_A_DOT: &str =
    "GitDesktop can't open this folder, because a folder above it has a name that ends in a dot.";
const CHOSEN_HAS_A_TWIN: &str = "GitDesktop can't tell which folder you chose, because another one beside it may have nearly the same name.";
const CHOSEN_IS_TOO_LONG: &str =
    "GitDesktop can't open this folder, because its path is too long for Git.";

/// The longest path where Git finds a repository, in UTF-16 units, without `\\?\` and a closing `\`.
/// At 247 it says "not a git repository", also with `core.longpaths`, and from 259 on no program
/// starts at all (measured on Windows 10 19045, Git 2.51.1).
const LONGEST_FOR_GIT: usize = 246;

/// The line a terminal prints under a mistake in the arguments themselves.
pub const HELP_HINT: &str = "Run gitdesktop --help to see the commands.";

/// Name of the file beside the Windows terminal launcher that holds the installed
/// app's exe path.
pub const RECORD_FILE: &str = "gitdesktop-app.txt";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed {
    pub launch: Launch,
    /// The terminal's folder, set only when another process already resolved the
    /// request. Always absolute.
    pub terminal_dir: Option<PathBuf>,
    /// When the command was typed, as `now` reads it in the process the terminal
    /// started. Set only when that process handed the request over.
    pub asked_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Launch {
    Mcp,
    /// Start the app, or bring the running one forward.
    Start,
    /// `None` is the folder the command was typed in.
    Open {
        folder: Option<OsString>,
    },
    Clone {
        source: String,
    },
    Help,
    Version,
    /// A link's address, unread. `None` when the launch held anything besides one address
    /// in valid Unicode.
    Link {
        address: Option<String>,
    },
    /// A folder picked in a menu of the system. `None` when the launch held anything besides
    /// one folder.
    OpenChosen {
        folder: Option<OsString>,
    },
    Unusable(Unusable),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unusable {
    /// The option, ready to show. Kept apart from `Usage` because an operating system
    /// or desktop can add options of its own to a start nobody typed.
    UnknownOption(String),
    /// A finished message.
    Usage(String),
}

impl Unusable {
    pub fn message(&self) -> String {
        match self {
            Self::UnknownOption(option) => format!("Unknown option {option}."),
            Self::Usage(message) => message.clone(),
        }
    }
}

/// A request whose paths no longer depend on any process's current folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolved {
    Open {
        path: String,
        terminal_dir: String,
    },
    Clone {
        source: String,
        terminal_dir: String,
    },
}

/// This machine's clock in nanoseconds since the Unix epoch, which a u64 holds until
/// the year 2554. A clock set before 1970 reads as 0.
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos().try_into().unwrap_or(u64::MAX))
}

/// Reads `args`, which must leave out the program's own name. Pure: it asks neither
/// the environment nor the filesystem, and it sees every argument, so one rule here
/// can refuse a whole launch.
pub fn parse(args: &[OsString]) -> Parsed {
    // First, so no word a web page adds to its address is read as a command.
    if let Some(link) = read_link(args) {
        return plain(link);
    }
    let Some(first) = args.first() else {
        return plain(Launch::Start);
    };
    // Ahead of every rule but a link's: MCP clients pass options of the server's own.
    if first == "mcp" {
        return plain(Launch::Mcp);
    }
    if first == FROM_FOLDER_MENU {
        let folder = match &args[1..] {
            [folder] if !folder.is_empty() => Some(folder.clone()),
            _ => None,
        };
        return plain(Launch::OpenChosen { folder });
    }
    if first != FROM_TERMINAL {
        return plain(read_command(args));
    }
    let terminal_dir = match args.get(1).map(PathBuf::from) {
        Some(dir) if dir.is_absolute() => dir,
        _ => return plain(usage(NO_BASE)),
    };
    let asked_at = args.get(2).and_then(|arg| read_moment(arg));
    let launch = match args.get(3) {
        Some(word) if asked_at.is_some() && (word == "open" || word == "clone") => {
            read_command(&args[3..])
        }
        _ => Launch::Unusable(Unusable::UnknownOption(FROM_TERMINAL.to_owned())),
    };
    Parsed {
        launch,
        terminal_dir: Some(terminal_dir),
        asked_at,
    }
}

fn plain(launch: Launch) -> Parsed {
    Parsed {
        launch,
        terminal_dir: None,
        asked_at: None,
    }
}

/// The link in `args`, if a marker or an address of that kind stands anywhere in them.
fn read_link(args: &[OsString]) -> Option<Launch> {
    let is_marker = |arg: &OsString| arg == LINK_MARKER;
    if !args.iter().any(|arg| is_marker(arg) || is_link(arg)) {
        return None;
    }
    let address = match args {
        [address] if !is_marker(address) => address.to_str(),
        [marker, address] if is_marker(marker) && !is_marker(address) => address.to_str(),
        _ => None,
    };
    Some(Launch::Link {
        address: address.map(str::to_owned),
    })
}

/// Whether `arg` is an address of the kind this app takes. Compares bytes, so one that
/// isn't valid Unicode still counts.
pub fn is_link(arg: &OsStr) -> bool {
    let bytes = arg.as_encoded_bytes();
    let scheme = LINK_SCHEME.as_bytes();
    bytes.get(scheme.len()) == Some(&b':') && bytes[..scheme.len()].eq_ignore_ascii_case(scheme)
}

/// Whether this start is an uninstaller's, or a cancelled setup's. One more word makes it any
/// other launch, so nothing a link carries along can ask for it.
pub fn is_give_back(args: &[OsString]) -> bool {
    matches!(args, [word] if word == GIVE_BACK_LINKS)
}

/// Whether this start is the installer's. One more word makes it any other launch, as for
/// [`is_give_back`].
pub fn is_add_folder_menu(args: &[OsString]) -> bool {
    matches!(args, [word] if word == ADD_FOLDER_MENU)
}

/// The arguments that make another process read the same link back.
pub fn link_args(address: Option<&str>) -> Vec<OsString> {
    std::iter::once(LINK_MARKER)
        .chain(address)
        .map(OsString::from)
        .collect()
}

/// Plain digits only: a number's own parser also takes a leading `+`.
fn read_moment(arg: &OsStr) -> Option<u64> {
    let digits = arg.to_str()?;
    let plain = digits.bytes().all(|byte| byte.is_ascii_digit());
    digits.parse().ok().filter(|_| plain)
}

fn usage(message: &str) -> Launch {
    Launch::Unusable(Unusable::Usage(message.to_owned()))
}

fn read_command(args: &[OsString]) -> Launch {
    let mut word = None;
    let mut operands: Vec<&OsString> = Vec::new();
    let mut only_operands = false;
    for arg in args {
        let bytes = arg.as_encoded_bytes();
        if !only_operands && bytes.len() > 1 && bytes.starts_with(b"-") {
            match bytes {
                b"--" => only_operands = true,
                b"--help" | b"-h" => return Launch::Help,
                b"--version" => return Launch::Version,
                // macOS adds a process serial number to some starts from Finder.
                _ if is_a_process_serial_number(bytes) => {}
                _ => return Launch::Unusable(Unusable::UnknownOption(shown(arg))),
            }
        } else if !only_operands
            && word.is_none()
            && operands.is_empty()
            && (arg == "open" || arg == "clone")
        {
            word = Some(arg);
        } else {
            operands.push(arg);
        }
    }

    if word.is_some_and(|word| word == "clone") {
        return match operands[..] {
            [source] => read_address(source),
            _ => usage(CLONE_USAGE),
        };
    }
    match operands[..] {
        [] if word.is_none() => Launch::Start,
        [] => Launch::Open { folder: None },
        // An empty folder is an unset shell variable, never "this folder".
        [folder] if !folder.is_empty() => Launch::Open {
            folder: Some(folder.clone()),
        },
        _ => usage(OPEN_USAGE),
    }
}

/// Whether `option` is `-psn_<digits>_<digits>`.
fn is_a_process_serial_number(option: &[u8]) -> bool {
    let number = |part: &[u8]| !part.is_empty() && part.iter().all(u8::is_ascii_digit);
    option.strip_prefix(b"-psn_").is_some_and(|rest| {
        let mut parts = rest.split(|byte| *byte == b'_');
        parts.next().is_some_and(number)
            && parts.next().is_some_and(number)
            && parts.next().is_none()
    })
}

/// `source` as the clone form will submit it: JavaScript's `trim` takes a byte-order mark
/// off and keeps U+0085, the reverse of Rust's.
fn as_submitted(source: &str) -> &str {
    source.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn read_address(source: &OsStr) -> Launch {
    let Some(source) = source.to_str() else {
        return usage(NOT_AN_ADDRESS);
    };
    if as_submitted(source).is_empty() {
        return usage(CLONE_USAGE);
    }
    // Git would read a leading dash as an option, also behind the spaces a text field
    // trims away.
    if as_submitted(source).starts_with('-') || source.chars().any(char::is_control) {
        return usage(NOT_AN_ADDRESS);
    }
    Launch::Clone {
        source: source.to_owned(),
    }
}

/// Settles an `Open` or a `Clone` against the terminal's folder, or `caller_dir` when
/// `parsed` names none. The error is the message to show. Callers handle every other
/// launch first; one that arrives here is refused.
pub fn resolve(parsed: &Parsed, caller_dir: Option<&Path>) -> Result<Resolved, String> {
    let base = parsed
        .terminal_dir
        .as_deref()
        .or(caller_dir)
        .filter(|dir| dir.is_absolute());
    match &parsed.launch {
        Launch::Open { folder } => {
            let path = match (folder, base) {
                (None, base) => base.ok_or(NO_BASE)?.to_path_buf(),
                (Some(folder), Some(base)) => base.join(mended_folder(folder)),
                (Some(folder), None) => mended_folder(folder),
            };
            let path = existing_folder(&path, NO_BASE)?;
            // Nothing reads the terminal's folder once `path` is absolute, so an
            // unusable one never fails the request.
            let terminal_dir = base.and_then(Path::to_str).unwrap_or(&path).to_owned();
            Ok(Resolved::Open { path, terminal_dir })
        }
        Launch::Clone { source } => {
            let base = base.ok_or(NO_BASE)?;
            let terminal_dir = kept_by_the_form(unicode(base)?)?;
            let source = mended(source);
            // Windows' `C:repo` depends on a current folder, and git would read it from
            // the folder being cloned into, which the user can still change.
            if !base.join(as_submitted(&source)).is_absolute() {
                return Err(NO_BASE.to_owned());
            }
            if needs_its_space(base, &source, Path::try_exists) {
                return Err(ends_in_a_space(base.join(&source)));
            }
            // As typed first, since a folder's name can start or end with a space, then as
            // the form will submit it.
            let local = local_source(base, &source, Path::try_exists)
                .or_else(|| local_source(base, as_submitted(&source), Path::try_exists));
            let source = match local {
                Some(path) => kept_by_the_form(unicode(&path)?)?,
                None if loses_a_space(&source) && names_a_full_path(&source) => {
                    kept_by_the_form(source)?
                }
                None => source,
            };
            Ok(Resolved::Clone {
                source,
                terminal_dir,
            })
        }
        Launch::Unusable(unusable) => Err(unusable.message()),
        Launch::Mcp
        | Launch::Start
        | Launch::Help
        | Launch::Version
        | Launch::Link { .. }
        | Launch::OpenChosen { .. } => Err(NO_BASE.to_owned()),
    }
}

/// The absolute path of the folder picked in a menu of the system, or the message to show.
/// Nobody typed anything there, so no message speaks of a command.
pub fn chosen_folder(folder: Option<&OsStr>) -> Result<String, String> {
    chosen_folder_among(folder, names_in)
}

/// `names_in` lists a folder. It is asked only about a path that is Unicode and is there, for each
/// name in it that holds U+FFFD.
fn chosen_folder_among(
    folder: Option<&OsStr>,
    names_in: impl Fn(&Path) -> io::Result<Vec<OsString>>,
) -> Result<String, String> {
    let folder = mended_folder(folder.ok_or(NO_CHOSEN_FOLDER)?);
    if !folder.is_absolute() {
        return Err(NO_CHOSEN_FOLDER.to_owned());
    }
    // Ahead of the look at the disk, which would find a neighbour, or the folder itself.
    if let Some(reason) = opens_a_neighbour(&folder) {
        return Err(reason.to_owned());
    }
    let path = std::path::absolute(&folder).map_err(|_| NO_CHOSEN_FOLDER)?;
    if is_too_long(&path) {
        return Err(CHOSEN_IS_TOO_LONG.to_owned());
    }
    // The running app gets U+FFFD for whatever isn't Unicode. A badly unpacked archive can leave
    // that character in a real name too, so a folder that is there opens unless it has a twin.
    let is_mangled = |text: &str| text.contains(char::REPLACEMENT_CHARACTER);
    if path.to_str().is_some_and(is_mangled) {
        match std::fs::metadata(&path) {
            Err(e) if names_nothing(&e) => return Err(not_unicode(&path)),
            // A second look could find it and would skip its twin.
            Err(e) => return Err(could_not_read(&path, &e)),
            Ok(_) if may_be_its_twin(&path, names_in) => return Err(CHOSEN_HAS_A_TWIN.to_owned()),
            Ok(_) => {}
        }
    }
    existing_folder(&folder, NO_CHOSEN_FOLDER)
}

/// Whether `path` may stand for another one: beside one of its names is one that isn't Unicode and
/// reads the same once U+FFFD replaces what isn't. A folder that can't be listed to its end may
/// hold one.
fn may_be_its_twin(path: &Path, names_in: impl Fn(&Path) -> io::Result<Vec<OsString>>) -> bool {
    path.ancestors().any(|at| {
        let name = at.file_name().and_then(OsStr::to_str);
        let (Some(name), Some(folder)) = (name, at.parent()) else {
            return false;
        };
        let is_twin = |other: &OsString| {
            other.to_str().is_none() && is_same_name(&other.to_string_lossy(), name)
        };
        name.contains(char::REPLACEMENT_CHARACTER)
            && names_in(folder).map_or(true, |names| names.iter().any(is_twin))
    })
}

/// Windows finds a name in any letter case.
fn is_same_name(one: &str, other: &str) -> bool {
    one == other || cfg!(windows) && one.to_uppercase() == other.to_uppercase()
}

/// The names of everything in `folder`, or an error when any of them can't be read.
fn names_in(folder: &Path) -> io::Result<Vec<OsString>> {
    std::fs::read_dir(folder)?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect()
}

/// Why `folder`, an absolute path, can't open. Windows' clean-up can drop dots at the end of any
/// name, and spaces at the end of the path, and a neighbour would open. Behind `\\?\` it keeps
/// them, but for a dot Git answers with the neighbour's repository all the same, and no program
/// starts in a folder whose own name ends in a space. Explorer on Windows 10 hands a space over,
/// but drops a dot itself before the app starts, so from there the neighbour opens all the same.
fn opens_a_neighbour(folder: &Path) -> Option<&'static str> {
    if !cfg!(windows) {
        return None;
    }
    let bytes = folder.as_os_str().as_encoded_bytes();
    // From the text, since a share's own name is no component of its own.
    let last = bytes.iter().rfind(|byte| !matches!(byte, b'\\' | b'/'));
    if matches!(last, Some(b' ' | b'.')) {
        return Some(CHOSEN_LOSES_ITS_END);
    }
    let ends_in_a_dot = |part: Component| match part {
        Component::Normal(name) => name.as_encoded_bytes().ends_with(b"."),
        _ => false,
    };
    folder
        .components()
        .any(ends_in_a_dot)
        .then_some(CHOSEN_IS_BELOW_A_DOT)
}

/// The message for a chosen folder whose disk or share doesn't answer. It asks neither.
pub fn no_answer_from(folder: Option<&OsStr>) -> String {
    let Some(folder) = folder else {
        return NO_CHOSEN_FOLDER.to_owned();
    };
    let folder = mended_folder(folder);
    let path = std::path::absolute(&folder).unwrap_or(folder);
    format!(
        "GitDesktop got no answer from {}. Check the connection, then try again.",
        shown(&path)
    )
}

/// Whether Git on Windows can't find a repository in the folder at `path`.
fn is_too_long(path: &Path) -> bool {
    // What `\\?\` adds to the plain form: `\\?\C:\` is `C:\`, and `\\?\UNC\server` is `\\server`.
    let added = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::VerbatimUNC(..) => r"?\UNC\".len(),
            Prefix::Verbatim(_) | Prefix::VerbatimDisk(_) => r"\\?\".len(),
            _ => 0,
        },
        _ => 0,
    };
    let text = path.to_string_lossy();
    let units = text.trim_end_matches('\\').encode_utf16().count();
    cfg!(windows) && units > LONGEST_FOR_GIT + added
}

/// The arguments that make another process read `resolved` and `asked_at` back
/// unchanged.
pub fn hand_over_args(resolved: &Resolved, asked_at: u64) -> Vec<OsString> {
    let (terminal_dir, word, operand) = match resolved {
        Resolved::Open { path, terminal_dir } => (terminal_dir, "open", path),
        Resolved::Clone {
            source,
            terminal_dir,
        } => (terminal_dir, "clone", source),
    };
    let asked_at = asked_at.to_string();
    [FROM_TERMINAL, terminal_dir, &asked_at, word, "--", operand]
        .map(OsString::from)
        .into()
}

/// Windows programs read `"C:\My Folder\"` as `C:\My Folder"`: the closing quote was
/// escaped. No Windows name can hold a quote, so a trailing one is dropped, and the
/// backslash comes back where the path means something else without it (`C:`, or an
/// empty rest).
fn mended(text: &str) -> String {
    match text.strip_suffix('"').filter(|_| cfg!(windows)) {
        Some(rest) if rest.is_empty() || rest.ends_with(':') => format!("{rest}\\"),
        Some(rest) => rest.to_owned(),
        None => text.to_owned(),
    }
}

fn mended_folder(folder: &OsStr) -> PathBuf {
    match folder.to_str() {
        Some(text) => mended(text).into(),
        None => folder.into(),
    }
}

/// `path` cleaned up, once it is known to be a folder; `not_absolute` is the message for a
/// path that doesn't say where it starts. The absolute check comes before
/// the clean-up, which would settle a leftover relative path (Windows' `C:folder`
/// too) against this process's own folder.
fn existing_folder(path: &Path, not_absolute: &str) -> Result<String, String> {
    if !path.is_absolute() {
        return Err(not_absolute.to_owned());
    }
    let path = std::path::absolute(path).map_err(|_| not_absolute.to_owned())?;
    let text = unicode(&path)?;
    match std::fs::metadata(&path) {
        Ok(meta) if meta.is_dir() => Ok(text),
        Ok(_) => Err(format!("{} is a file, not a folder.", shown(&path))),
        Err(e) if names_nothing(&e) => Err(format!("There's no folder at {}.", shown(&path))),
        Err(e) => Err(could_not_read(&path, &e)),
    }
}

fn could_not_read(path: &Path, error: &io::Error) -> String {
    format!("Couldn't read {}: {error}", shown(path))
}

/// The absolute path of the repository `source` names in `base`, if it names one. Git
/// would look in the folder being cloned into instead, which the user can still change.
fn local_source(
    base: &Path,
    source: &str,
    exists: impl Fn(&Path) -> io::Result<bool>,
) -> Option<PathBuf> {
    if Path::new(source).is_absolute() {
        return None;
    }
    if as_git_looks(source).any(|name| is_there(base, source, &name, &exists)) {
        std::path::absolute(base.join(source)).ok()
    } else {
        None
    }
}

/// Whether `name`, one git tries for `source`, exists. A read that fails for another reason
/// than "nothing there" counts as something, except that a folder that can't be read must
/// not turn an address into a path.
fn is_there(
    base: &Path,
    source: &str,
    name: &str,
    exists: impl Fn(&Path) -> io::Result<bool>,
) -> bool {
    exists(&base.join(name)).unwrap_or_else(|e| {
        !names_nothing(&e) && (Path::new(source).is_absolute() || !source.contains(':'))
    })
}

/// Whether `source` ends in a plain space that Windows would drop but git keeps: with a
/// suffix behind it, the space is no longer at the end, so `x .git` isn't `x.git`.
fn needs_its_space(base: &Path, source: &str, exists: impl Fn(&Path) -> io::Result<bool>) -> bool {
    cfg!(windows)
        && source.ends_with(' ')
        && as_git_looks(source)
            .filter(|name| name != source)
            .any(|name| is_there(base, source, &name, &exists))
}

/// The names git tries for a local `source`, in step with `expand_clone_shorthand`
/// (git/repo.rs).
fn as_git_looks(source: &str) -> impl Iterator<Item = String> + '_ {
    ["", ".git", ".bundle"]
        .into_iter()
        .map(move |suffix| format!("{source}{suffix}"))
}

/// Whether `source` is a full path that names something exactly as it is written.
fn names_a_full_path(source: &str) -> bool {
    let path = Path::new(source);
    path.is_absolute()
        && as_git_looks(source).any(|name| is_there(path, source, &name, Path::try_exists))
}

/// Whether the clone form, which trims both of its fields, would make another path of
/// `path`. The system settles both spellings, since Windows drops plain spaces at the end
/// except behind `\\?\`. A suffix git adds to a clone source changes that: see
/// [`needs_its_space`].
fn loses_a_space(path: &str) -> bool {
    let submitted = as_submitted(path);
    submitted != path && std::path::absolute(submitted).ok() != std::path::absolute(path).ok()
}

fn kept_by_the_form(path: String) -> Result<String, String> {
    if loses_a_space(&path) {
        return Err(ends_in_a_space(&path));
    }
    Ok(path)
}

fn ends_in_a_space(path: impl AsRef<OsStr>) -> String {
    format!(
        "The name of {} ends in a space, so GitDesktop can't clone from here.",
        shown(path)
    )
}

/// Whether a failed read means nothing has that name. Windows answers the `:` of an
/// address with an invalid name rather than "not found".
fn names_nothing(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::InvalidFilename | io::ErrorKind::NotADirectory
    )
}

/// The hand-off to a running app replaces what isn't valid Unicode, so such a path
/// would arrive naming another folder.
fn unicode(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| not_unicode(path))
}

fn not_unicode(path: &Path) -> String {
    format!(
        "The name of {} isn't valid Unicode, so GitDesktop can't open it from here.",
        shown(path)
    )
}

/// Text a terminal can print: a control character in a name could drive it.
fn shown(text: impl AsRef<OsStr>) -> String {
    text.as_ref()
        .to_string_lossy()
        .chars()
        .map(|c| {
            if c.is_control() {
                char::REPLACEMENT_CHARACTER
            } else {
                c
            }
        })
        .collect()
}

/// `mcp_works` is whether `gitdesktop mcp` runs the server from the program asking.
pub fn help_text(mcp_works: bool) -> String {
    let mcp = if mcp_works {
        "  gitdesktop mcp               Run GitDesktop's MCP server\n"
    } else {
        ""
    };
    format!(
        "\
Usage:
  gitdesktop                   Start GitDesktop, or bring it to the front
  gitdesktop open              Open the repository in this folder
  gitdesktop open <folder>     Open the repository in another folder
  gitdesktop <folder>          Short for gitdesktop open <folder>
  gitdesktop clone <address>   Clone an address or owner/name, after you confirm it
{mcp}
Options:
  -h, --help                   Show this help
  --version                    Show the version"
    )
}

pub fn version_line() -> String {
    format!("gitdesktop {}", env!("CARGO_PKG_VERSION"))
}

/// What the record beside the Windows terminal launcher says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Record {
    Usable(PathBuf),
    /// `gone` is the exe a well-formed record names when no file is there any more.
    Unusable {
        gone: Option<PathBuf>,
    },
    /// The record can't be read, or the app it names can't be looked at (its drive or share
    /// may be away), so it may well be another copy's. Holds a finished message.
    Unreadable(String),
}

/// Reads and classifies the record beside `launcher`.
pub fn read_record(launcher: &Path) -> Record {
    let record = launcher.with_file_name(RECORD_FILE);
    classify_record(std::fs::read_to_string(&record), &record, launcher, |app| {
        Ok(std::fs::metadata(app)?.is_file())
    })
}

/// Classifies what reading `record`, the file beside `launcher`, gave. The launcher starts
/// only a `Usable` one, and a refresh rewrites only an `Unusable` one. `is_file` looks at
/// the app, and at the root of its path when nothing is found there.
fn classify_record(
    text: io::Result<String>,
    record: &Path,
    launcher: &Path,
    is_file: impl Fn(&Path) -> io::Result<bool>,
) -> Record {
    let text = match text {
        Ok(text) => text,
        // Missing, or not UTF-8: a damaged record is repaired like a missing one.
        Err(e) if names_nothing(&e) || e.kind() == io::ErrorKind::InvalidData => {
            return Record::Unusable { gone: None }
        }
        Err(e) => return Record::Unreadable(could_not_read(record, &e)),
    };
    let line = text.strip_suffix('\n').unwrap_or(&text);
    let app = Path::new(line.strip_suffix('\r').unwrap_or(line));
    let exe = app
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
    if !app.is_absolute() || !exe {
        return Record::Unusable { gone: None };
    }
    // Windows answers "not found" for a drive or share that is away too, but then the root
    // of the path doesn't answer either.
    let is_away = || {
        app.ancestors()
            .last()
            .is_some_and(|root| is_file(root).is_err())
    };
    match is_file(app) {
        Ok(true) => {}
        // No file's name holds a NUL, so one is damage that a later read would find again.
        Err(e) if !line.contains('\0') && (!names_nothing(&e) || is_away()) => {
            return Record::Unreadable(could_not_read(app, &e))
        }
        Ok(false) | Err(_) => {
            return Record::Unusable {
                gone: Some(app.to_owned()),
            }
        }
    }
    // A launcher that starts itself never stops.
    if same_file(app, launcher) {
        return Record::Unusable { gone: None };
    }
    Record::Usable(app.to_owned())
}

/// Compares by what the filesystem answers, since Windows paths ignore case and `Path`
/// equality doesn't. Some drives can't answer; there the text decides, ignoring case.
fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a.as_os_str().eq_ignore_ascii_case(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<OsString> {
        words.iter().map(OsString::from).collect()
    }

    fn launch(words: &[&str]) -> Launch {
        let parsed = parse(&args(words));
        assert_eq!(parsed.terminal_dir, None, "{words:?}");
        parsed.launch
    }

    fn open(folder: &str) -> Launch {
        Launch::Open {
            folder: Some(folder.into()),
        }
    }

    fn clone_of(source: &str) -> Launch {
        Launch::Clone {
            source: source.into(),
        }
    }

    fn unknown(option: &str) -> Launch {
        Launch::Unusable(Unusable::UnknownOption(option.into()))
    }

    fn temp() -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix("gd-launch-")
            .tempdir()
            .unwrap()
    }

    const MOMENT: u64 = 1_766_400_000_123_456_789;
    const MOMENT_TEXT: &str = "1766400000123456789";

    /// An absolute folder on this platform; it need not exist.
    fn far_dir() -> &'static str {
        if cfg!(windows) {
            r"C:\far\terminal"
        } else {
            "/far/terminal"
        }
    }

    fn text(path: impl AsRef<Path>) -> String {
        path.as_ref().to_str().unwrap().to_owned()
    }

    fn resolve_words(words: &[&str], caller_dir: Option<&Path>) -> Result<Resolved, String> {
        resolve(&parse(&args(words)), caller_dir)
    }

    #[test]
    fn a_moment_is_in_nanoseconds() {
        let clock = || {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        };
        let before = clock();
        let moment = u128::from(now());
        let after = clock();
        assert!(
            before <= moment && moment <= after,
            "{before} <= {moment} <= {after}"
        );
    }

    #[test]
    fn mcp_wins_only_as_the_first_argument() {
        for words in [
            &["mcp"][..],
            &["mcp", "--help"],
            &["mcp", "--repo", ".", "--allow-write"],
            &["mcp", "open", "--from-terminal"],
        ] {
            assert_eq!(launch(words), Launch::Mcp, "{words:?}");
        }
        assert_eq!(launch(&["./mcp"]), open("./mcp"));
        assert_eq!(launch(&["open", "mcp"]), open("mcp"));
        assert_eq!(launch(&["--", "mcp"]), open("mcp"));
        assert_eq!(launch(&["--hepl", "mcp"]), unknown("--hepl"));
    }

    const ADDRESS: &str = "x-github-client://openRepo/https://github.com/o/r?branch=main";

    fn link(address: Option<&str>) -> Launch {
        Launch::Link {
            address: address.map(str::to_owned),
        }
    }

    /// The words of every other rule, most of which would start or open something.
    fn other_words() -> Vec<Vec<&'static str>> {
        vec![
            vec!["mcp"],
            vec!["mcp", "--repo", "."],
            vec!["agents"],
            vec!["open", "lib"],
            vec!["clone", "o/r"],
            vec!["--help"],
            vec!["--version"],
            vec!["--"],
            vec![FROM_TERMINAL, far_dir(), MOMENT_TEXT, "open", "--", "/a"],
            vec!["-psn_0_1"],
            vec!["--hepl"],
            vec![""],
            vec![FROM_FOLDER_MENU],
            vec![FROM_FOLDER_MENU, far_dir()],
        ]
    }

    fn chosen(folder: Option<&str>) -> Launch {
        Launch::OpenChosen {
            folder: folder.map(OsString::from),
        }
    }

    #[test]
    fn whatever_follows_the_folder_menus_word_is_a_folder() {
        for name in [
            "C:\\",
            "C:\"",
            "/",
            r"\\server\share\repo",
            r"\\?\C:\deep\repo",
            "R&D 50%PATH%^",
            "-dash",
            "--",
            "--help",
            "-h",
            "--version",
            "-psn_0_1",
            "mcp",
            "open",
            "clone",
            "agents",
            FROM_TERMINAL,
            FROM_FOLDER_MENU,
            GIVE_BACK_LINKS,
            ADD_FOLDER_MENU,
            "caf\u{e9} \u{65e5}\u{672c}",
            "trailing ",
            " ",
        ] {
            assert_eq!(
                parse(&args(&[FROM_FOLDER_MENU, name])),
                plain(chosen(Some(name))),
                "{name:?}"
            );
        }
    }

    #[test]
    fn the_folder_menus_word_takes_exactly_one_folder_and_only_in_front() {
        for words in [
            &[FROM_FOLDER_MENU][..],
            &[FROM_FOLDER_MENU, ""],
            &[FROM_FOLDER_MENU, "/a", "/b"],
            &[FROM_FOLDER_MENU, "/a", ""],
            &[FROM_FOLDER_MENU, "--", "/a"],
        ] {
            assert_eq!(launch(words), chosen(None), "{words:?}");
        }
        assert_eq!(launch(&["mcp", FROM_FOLDER_MENU, "x"]), Launch::Mcp);
        for words in [
            &["open", FROM_FOLDER_MENU][..],
            &["-psn_0_1", FROM_FOLDER_MENU, "/a"],
        ] {
            assert_eq!(launch(words), unknown(FROM_FOLDER_MENU), "{words:?}");
        }
        assert_eq!(
            launch(&["open", "--", FROM_FOLDER_MENU]),
            open(FROM_FOLDER_MENU)
        );
        for near in ["--From-Folder-Menu", "--from-folder-menu=/a"] {
            assert_eq!(launch(&[near, "/a"]), unknown(near));
        }
        for text in [help_text(true), help_text(false)] {
            assert!(!text.contains(FROM_FOLDER_MENU), "{text}");
        }
    }

    #[test]
    fn a_link_beside_the_folder_menus_word_is_still_a_link() {
        for words in [
            &[FROM_FOLDER_MENU, ADDRESS][..],
            &[FROM_FOLDER_MENU, far_dir(), ADDRESS],
            &[ADDRESS, FROM_FOLDER_MENU],
            &[FROM_FOLDER_MENU, LINK_MARKER],
        ] {
            assert_eq!(launch(words), link(None), "{words:?}");
        }
        assert_eq!(
            launch(&[LINK_MARKER, FROM_FOLDER_MENU]),
            link(Some(FROM_FOLDER_MENU))
        );
    }

    #[test]
    fn a_chosen_folder_never_resolves_as_a_command() {
        let dir = temp();
        assert_eq!(
            resolve_words(&[FROM_FOLDER_MENU, &text(dir.path())], Some(dir.path())),
            Err(NO_BASE.to_owned())
        );
    }

    #[test]
    fn a_chosen_folder_opens_whatever_its_name() {
        let dir = temp();
        // On Windows a name that ends in a space or a dot has tests of its own.
        let spaced = if cfg!(windows) { " lead" } else { "trailing " };
        for name in [
            "R&D 50%PATH%^",
            "-dash",
            "--help",
            "mcp",
            "caf\u{e9} \u{65e5}\u{672c}",
            ".config",
            "v1.2..3",
            #[cfg(unix)]
            "dotted.",
            spaced,
        ] {
            let folder = dir.path().join(name);
            std::fs::create_dir(&folder).unwrap();
            assert_eq!(
                chosen_folder(Some(folder.as_os_str())),
                Ok(text(&folder)),
                "{name:?}"
            );
        }
    }

    #[test]
    fn a_chosen_folder_that_cannot_open_is_refused_in_words_for_a_menu() {
        let dir = temp();
        std::fs::write(dir.path().join("notes.txt"), "").unwrap();
        let at = |name: &str| text(dir.path().join(name));
        let refused = |folder: Option<&str>| chosen_folder(folder.map(OsStr::new)).unwrap_err();
        // `src` exists in this test process's own folder, which must never answer.
        assert!(Path::new("src").is_dir());
        for folder in [None, Some(""), Some("src"), Some("."), Some("--help")] {
            assert_eq!(
                refused(folder),
                "GitDesktop couldn't tell which folder to open. Choose one folder and try again.",
                "{folder:?}"
            );
        }
        assert_eq!(
            refused(Some(&at("none"))),
            format!("There's no folder at {}.", at("none"))
        );
        assert_eq!(
            refused(Some(&at("notes.txt"))),
            format!("{} is a file, not a folder.", at("notes.txt"))
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_chosen_drive_opens_at_its_root() {
        let own = std::env::current_dir().unwrap();
        let drive = &text(&own)[..2];
        let root = format!("{drive}\\");
        for arrives in [format!("{drive}\""), root.clone()] {
            assert_eq!(chosen_folder(Some(OsStr::new(&arrives))), Ok(root.clone()));
        }
        // Without the quote it names this process's folder on that drive.
        for relative in [drive.to_owned(), format!("{drive}src"), "\"".to_owned()] {
            assert_eq!(
                chosen_folder(Some(OsStr::new(&relative))),
                Err(NO_CHOSEN_FOLDER.to_owned()),
                "{relative}"
            );
        }
    }

    #[cfg(windows)]
    const OWN_NAME: &str = "GitDesktop can't open a folder whose name ends in a space or a dot.";
    #[cfg(windows)]
    const NAME_ABOVE: &str =
        "GitDesktop can't open this folder, because a folder above it has a name that ends in a dot.";

    #[cfg(windows)]
    #[test]
    fn a_chosen_folder_whose_name_ends_in_a_space_or_a_dot_never_opens_its_neighbour() {
        let chosen = |folder: &str| chosen_folder(Some(OsStr::new(folder)));
        for end in [" ", ".", "..", " .", ". "] {
            for has_neighbour in [true, false] {
                let dir = temp();
                let neighbour = dir.path().join("work");
                if has_neighbour {
                    std::fs::create_dir_all(neighbour.join("in")).unwrap();
                }
                let ends_so = format!("{}{end}", text(&neighbour));
                let verbatim = format!(r"\\?\{ends_so}");
                for there in [false, true] {
                    if there {
                        std::fs::create_dir_all(format!(r"{verbatim}\in")).unwrap();
                    }
                    for arrives in [
                        ends_so.clone(),
                        format!("{ends_so} "),
                        format!("{ends_so}\""),
                        format!(r"{ends_so}\"),
                        verbatim.clone(),
                    ] {
                        assert_eq!(chosen(&arrives), Err(OWN_NAME.to_owned()), "{arrives:?}");
                    }
                    if end.ends_with('.') {
                        for arrives in [
                            format!(r"{ends_so}\in"),
                            format!(r"{ends_so}\in\none"),
                            format!("{ends_so}\\in\""),
                            format!(r"{verbatim}\in"),
                            format!(r"{verbatim}\in\none"),
                            format!("{verbatim}\\in\""),
                        ] {
                            assert_eq!(chosen(&arrives), Err(NAME_ABOVE.to_owned()), "{arrives:?}");
                        }
                    }
                }
                // Windows keeps a space further up, so a folder inside opens.
                if end.ends_with(' ') {
                    for inside in [format!(r"{ends_so}\in"), format!(r"{verbatim}\in")] {
                        assert_eq!(chosen(&inside), Ok(inside.clone()));
                    }
                }
                if has_neighbour {
                    assert_eq!(chosen(&text(&neighbour)), Ok(text(&neighbour)));
                    // For the terminal's own command that end is a slip.
                    assert_eq!(
                        resolve_words(&["open", &format!("work{end}")], Some(dir.path())),
                        Ok(Resolved::Open {
                            path: text(&neighbour),
                            terminal_dir: text(dir.path()),
                        })
                    );
                }
            }
            let relative = format!("work{end}");
            assert_eq!(chosen(&relative), Err(NO_CHOSEN_FOLDER.to_owned()));
        }
    }

    /// Every folder here is there, each beside the one that the clean-up would make of it.
    #[cfg(windows)]
    #[test]
    fn a_chosen_folder_is_refused_or_opens_under_the_names_it_has() {
        let dir = temp();
        let base = text(dir.path());
        let longer = |names: &Vec<String>| -> Vec<String> {
            let with = |name: &String| ['a', '.', ' '].map(|end| format!("{name}{end}"));
            names.iter().flat_map(with).collect()
        };
        let one = longer(&vec![String::new()]);
        let two = longer(&one);
        let three = longer(&two);
        let names = [one, two, three].concat();
        // These two are no names: they lead to a folder.
        let names = names.iter().filter(|name| *name != "." && *name != "..");
        let mut opened = 0;
        for name in names.clone() {
            std::fs::create_dir_all(format!(r"\\?\{base}\{name}\in")).unwrap();
        }
        for name in names {
            for start in ["", r"\\?\"] {
                for (below, own) in [("", true), (r"\in", false)] {
                    let path = format!(r"{start}{base}\{name}{below}");
                    let want = if own && name.ends_with([' ', '.']) {
                        Err(OWN_NAME.to_owned())
                    } else if name.ends_with('.') {
                        Err(NAME_ABOVE.to_owned())
                    } else {
                        opened += 1;
                        Ok(path.clone())
                    };
                    for arrives in [path.clone(), format!("{path}\"")] {
                        let answer = chosen_folder(Some(OsStr::new(&arrives)));
                        assert_eq!(answer, want, "{arrives:?}");
                    }
                }
            }
        }
        // 13 names end in the letter, and 13 in a space, which open only the folder inside.
        assert_eq!(opened, 4 * 13 + 2 * 13);
    }

    /// Asks the check alone: no share here has such a name.
    #[cfg(windows)]
    #[test]
    fn a_shares_own_name_counts_and_a_servers_doesnt() {
        for (path, want) in [
            (r"\\server\share.", Some(OWN_NAME)),
            (r"\\server\share ", Some(OWN_NAME)),
            (r"\\server\share.\in", None),
            (r"\\server\share\out.\in", Some(NAME_ABOVE)),
            (r"\\server.example.\share\in", None),
            (r"C:\x\..\in", None),
            (r"C:\", None),
        ] {
            assert_eq!(opens_a_neighbour(Path::new(path)), want, "{path}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_chosen_verbatim_path_passes_through_unchanged() {
        let dir = temp();
        let folder = PathBuf::from(format!(r"\\?\{}\trailing \in", text(dir.path())));
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(chosen_folder(Some(folder.as_os_str())), Ok(text(&folder)));
    }

    /// `start` with a folder in it and one in that, named with `letter`, so that the whole
    /// counts `units`. No single name may count more than 255.
    #[cfg(windows)]
    fn path_of(start: &str, letter: char, units: usize) -> String {
        let count = |path: &str| path.encode_utf16().count();
        let mut path = format!(r"{start}\");
        for end in [(count(&path) + units) / 2, units] {
            while count(&path) + letter.len_utf16() <= end {
                path.push(letter);
            }
            // A letter of two units can leave one free.
            while count(&path) < end {
                path.push('z');
            }
            if end < units {
                path.push('\\');
            }
        }
        assert_eq!(count(&path), units);
        path
    }

    #[cfg(windows)]
    #[test]
    fn a_chosen_folder_opens_up_to_the_longest_path_git_works_at() {
        const TOO_LONG: &str =
            "GitDesktop can't open this folder, because its path is too long for Git.";
        let chosen = |folder: &str| chosen_folder(Some(OsStr::new(folder)));
        // The last letter lies outside the Basic Multilingual Plane, so it counts as two.
        for letter in ['a', '\u{e9}', '\u{1f600}'] {
            let dir = temp();
            let start = text(dir.path());
            for (units, opens) in [(245, true), (246, true), (247, false), (300, false)] {
                let plain = path_of(&start, letter, units);
                let verbatim = format!(r"\\?\{plain}");
                std::fs::create_dir_all(&verbatim).unwrap();
                for folder in [plain, verbatim] {
                    let want = if opens {
                        Ok(folder.clone())
                    } else {
                        Err(TOO_LONG.to_owned())
                    };
                    assert_eq!(chosen(&folder), want, "{units} units of {letter}");
                }
            }
            // Neither a closing backslash nor what the clean-up takes out counts.
            let closed = |units| format!(r"{}\", path_of(&start, letter, units));
            assert_eq!(chosen(&closed(246)), Ok(closed(246)));
            assert_eq!(chosen(&closed(247)), Err(TOO_LONG.to_owned()));
            let longest = path_of(&start, letter, 246);
            let detour = longest.replacen(&start, &format!(r"{start}\x\.."), 1);
            assert_eq!(chosen(&detour), Ok(longest));
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_chosen_path_that_is_too_long_is_refused_without_a_look() {
        // Neither the drive's folder nor the server exists, and only a look could tell.
        for start in [r"C:\far", r"\\gd-none.invalid\share"] {
            for letter in ['a', '\u{1f600}'] {
                let forms = |units| {
                    let plain = path_of(start, letter, units);
                    let verbatim = match plain.strip_prefix(r"\\") {
                        Some(rest) => format!(r"\\?\UNC\{rest}"),
                        None => format!(r"\\?\{plain}"),
                    };
                    [plain, verbatim]
                };
                for longest in forms(246) {
                    assert!(!is_too_long(Path::new(&longest)), "{longest}");
                }
                for folder in forms(247) {
                    assert_eq!(
                        chosen_folder(Some(OsStr::new(&folder))),
                        Err(CHOSEN_IS_TOO_LONG.to_owned()),
                        "{folder}"
                    );
                }
            }
        }
    }

    /// Only a folder menu's choice is measured.
    #[cfg(windows)]
    #[test]
    fn a_typed_path_of_any_length_still_resolves() {
        let dir = temp();
        let long = path_of(&text(dir.path()), 'a', 300);
        std::fs::create_dir_all(format!(r"\\?\{long}")).unwrap();
        assert_eq!(
            resolve_words(&["open", &long], Some(dir.path())),
            Ok(Resolved::Open {
                path: long.clone(),
                terminal_dir: text(dir.path()),
            })
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_long_path_is_only_too_long_on_windows() {
        let dir = temp();
        let long = dir.path().join("a".repeat(200)).join("b".repeat(200));
        std::fs::create_dir_all(&long).unwrap();
        assert_eq!(chosen_folder(Some(long.as_os_str())), Ok(text(&long)));
    }

    #[test]
    fn a_folder_that_does_not_answer_is_named_as_in_the_other_messages() {
        let dir = temp();
        let none = text(dir.path().join("none"));
        for arrives in [
            none.clone(),
            text(dir.path().join(".").join("none")),
            #[cfg(windows)]
            format!("{none}\""),
            #[cfg(unix)]
            format!("{none}\u{1b}"),
        ] {
            let folder = Some(OsStr::new(&arrives));
            let missing = chosen_folder(folder).unwrap_err();
            let path = missing
                .strip_prefix("There's no folder at ")
                .and_then(|rest| rest.strip_suffix('.'))
                .unwrap();
            assert_eq!(
                no_answer_from(folder),
                format!(
                    "GitDesktop got no answer from {path}. Check the connection, then try again."
                )
            );
        }
        assert_eq!(no_answer_from(None), NO_CHOSEN_FOLDER);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_chosen_folder_that_is_not_unicode_is_refused() {
        use std::os::unix::ffi::OsStrExt;
        let dir = temp();
        let folder = dir.path().join(OsStr::from_bytes(b"caf\xe9"));
        std::fs::create_dir(&folder).unwrap();
        let shown = folder.to_string_lossy();
        // As a start gets it, and as the running app does.
        for arrives in [folder.as_os_str(), OsStr::new(&*shown)] {
            assert_eq!(
                chosen_folder(Some(arrives)),
                Err(format!(
                    "The name of {shown} isn't valid Unicode, so GitDesktop can't open it from here."
                ))
            );
        }
    }

    #[test]
    fn a_chosen_name_with_a_replacement_character_opens_only_where_it_is_real() {
        let dir = temp();
        let folder = text(dir.path().join("caf\u{fffd}"));
        let chosen = |folder: &str| chosen_folder(Some(OsStr::new(folder)));
        let inside = text(Path::new(&folder).join("in"));
        let mangled = |path: &str| {
            Err(format!(
                "The name of {path} isn't valid Unicode, so GitDesktop can't open it from here."
            ))
        };
        for missing in [&folder, &inside] {
            assert_eq!(chosen(missing), mangled(missing));
        }
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(chosen(&folder), Ok(folder.clone()));
        assert_eq!(chosen(&inside), mangled(&inside));
        std::fs::write(&inside, "").unwrap();
        assert_eq!(
            chosen(&inside),
            Err(format!("{inside} is a file, not a folder."))
        );
        // Somebody typed this one, so it is only missing.
        assert_eq!(
            resolve_words(&["none\u{fffd}"], Some(dir.path())),
            Err(format!(
                "There's no folder at {}.",
                text(dir.path().join("none\u{fffd}"))
            ))
        );
    }

    const TWIN: &str = "GitDesktop can't tell which folder you chose, because another one beside it may have nearly the same name.";

    /// Beside each other: a name that isn't Unicode, and the one that a hand-off makes of it.
    #[cfg(any(windows, target_os = "linux"))]
    fn twins(dir: &Path) -> [PathBuf; 2] {
        #[cfg(windows)]
        let name: OsString = {
            use std::os::windows::ffi::OsStringExt;
            let units: Vec<u16> = "caf".encode_utf16().chain([0xd800]).collect();
            OsString::from_wide(&units)
        };
        #[cfg(target_os = "linux")]
        let name: OsString = {
            use std::os::unix::ffi::OsStringExt;
            OsString::from_vec(b"caf\xe9".to_vec())
        };
        let twins = [dir.join(name), dir.join("caf\u{fffd}")];
        assert_eq!(twins[0].to_string_lossy(), text(&twins[1]));
        assert_ne!(twins[0], twins[1]);
        twins
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn a_chosen_folder_never_opens_its_twin() {
        let chosen = |folder: &Path| chosen_folder(Some(folder.as_os_str()));
        let refused = || Err(TWIN.to_owned());
        for twin_is_a_file in [false, true] {
            let dir = temp();
            let [mangled, real] = twins(dir.path());
            std::fs::create_dir_all(real.join("in")).unwrap();
            if twin_is_a_file {
                std::fs::write(&mangled, "").unwrap();
            } else {
                std::fs::create_dir_all(mangled.join("in")).unwrap();
                std::fs::create_dir(mangled.join("only here")).unwrap();
            }
            // The running app gets the first one under the second one's exact name.
            for folder in [&real, &real.join("in")] {
                assert_eq!(chosen(folder), refused(), "{folder:?}");
            }
            // A start that got the first one's own name knows which it is.
            let unlisted = |folder: &Path| {
                let fails = |_: &Path| Err(io::ErrorKind::PermissionDenied.into());
                chosen_folder_among(Some(folder.as_os_str()), fails)
            };
            assert_eq!(chosen(&mangled), Err(not_unicode(&mangled)));
            assert_eq!(unlisted(&mangled), Err(not_unicode(&mangled)));
            assert_eq!(unlisted(&real), refused());
            if twin_is_a_file {
                std::fs::remove_file(&mangled).unwrap();
            } else {
                for folder in [mangled.join("in"), real.join("only here")] {
                    assert_eq!(chosen(&folder), Err(not_unicode(&folder)));
                }
                std::fs::remove_dir_all(&mangled).unwrap();
            }
            for folder in [real.clone(), real.join("in")] {
                assert_eq!(chosen(&folder), Ok(text(&folder)));
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_twin_counts_in_any_letter_case() {
        let dir = temp();
        let [mangled, real] = twins(dir.path());
        std::fs::create_dir_all(real.join("in")).unwrap();
        std::fs::create_dir(&mangled).unwrap();
        let capitals = dir.path().join("CAF\u{fffd}");
        let folders = [capitals.clone(), capitals.join("in")];
        let chosen = |folder: &Path| chosen_folder(Some(folder.as_os_str()));
        for folder in &folders {
            assert_eq!(chosen(folder), Err(TWIN.to_owned()), "{folder:?}");
        }
        std::fs::remove_dir(&mangled).unwrap();
        for folder in &folders {
            assert_eq!(chosen(folder), Ok(text(folder)));
        }
    }

    #[test]
    fn a_real_replacement_character_beside_other_unicode_names_opens() {
        let dir = temp();
        for name in ["caf\u{fffd}", "caf\u{e9}", "caf", "caf\u{fffd}\u{fffd}"] {
            std::fs::create_dir(dir.path().join(name)).unwrap();
        }
        let folder = dir.path().join("caf\u{fffd}");
        assert_eq!(chosen_folder(Some(folder.as_os_str())), Ok(text(&folder)));
    }

    #[test]
    fn only_the_folder_of_a_name_with_a_replacement_character_is_listed() {
        let dir = temp();
        let real = dir.path().join("caf\u{fffd}");
        let inside = real.join("in");
        std::fs::create_dir_all(&inside).unwrap();
        let plain = dir.path().join("caf\u{e9}");
        std::fs::create_dir(&plain).unwrap();
        for (folder, is_listed) in [
            (plain.clone(), false),
            (plain.join("none"), false),
            (real.join("none"), false),
            (real, true),
            (inside, true),
        ] {
            let folder = Some(folder.as_os_str());
            let listed = std::cell::RefCell::new(Vec::new());
            let answer = chosen_folder_among(folder, |at| {
                listed.borrow_mut().push(at.to_owned());
                names_in(at)
            });
            assert_eq!(answer, chosen_folder(folder));
            let want = if is_listed { vec![dir.path()] } else { vec![] };
            assert_eq!(listed.into_inner(), want, "{folder:?}");

            // Nothing tells two folders apart then.
            let unread = chosen_folder_among(folder, |_| Err(io::ErrorKind::Other.into()));
            let want = if is_listed {
                Err(TWIN.to_owned())
            } else {
                answer
            };
            assert_eq!(unread, want, "{folder:?}");
        }
        assert!(names_in(&dir.path().join("none")).is_err());
    }

    #[test]
    fn a_link_is_looked_for_before_every_other_rule() {
        let mixed = ADDRESS.replacen("x-github-client", "X-GitHub-Client", 1);
        for words in other_words() {
            for sent in [
                &[LINK_MARKER, ADDRESS][..],
                &[LINK_MARKER],
                &[ADDRESS],
                &[&mixed],
                &["x-github-client:"],
            ] {
                for at in 0..=words.len() {
                    let mut all = words.clone();
                    all.splice(at..at, sent.iter().copied());
                    let parsed = parse(&args(&all));
                    assert!(
                        matches!(parsed.launch, Launch::Link { .. }),
                        "{all:?}: {:?}",
                        parsed.launch
                    );
                    assert_eq!((parsed.terminal_dir, parsed.asked_at), (None, None));
                }
            }
        }
        for near in ["--Open-Link", "--open-link=x-github-client://openRepo/"] {
            assert_eq!(launch(&[near]), unknown(near));
            assert_eq!(launch(&[near, "lib"]), unknown(near));
        }
        for near in ["x-github-client", "x-github-clients:a", "ax-github-client:"] {
            assert_eq!(launch(&[near]), open(near));
        }
    }

    #[test]
    fn only_its_word_alone_makes_a_start_the_setups() {
        only_alone(GIVE_BACK_LINKS, is_give_back);
        only_alone(ADD_FOLDER_MENU, is_add_folder_menu);
        assert!(!is_give_back(&args(&[ADD_FOLDER_MENU])));
        assert!(!is_add_folder_menu(&args(&[GIVE_BACK_LINKS])));
        for text in [help_text(true), help_text(false)] {
            assert!(!text.contains(ADD_FOLDER_MENU), "{text}");
        }
    }

    fn only_alone(word: &str, is_asked: fn(&[OsString]) -> bool) {
        let asks = |words: &[&str]| is_asked(&args(words));
        assert!(asks(&[word]));
        assert!(!asks(&[]));
        for near in [
            word.to_uppercase(),
            format!("{word}=1"),
            format!("{word} "),
            word.trim_start_matches('-').to_owned(),
        ] {
            assert!(!asks(&[&near]), "{near}");
        }
        for mut words in other_words() {
            for sent in [&[][..], &[LINK_MARKER, ADDRESS], &[LINK_MARKER], &[ADDRESS]] {
                words.extend(sent);
                for at in 0..=words.len() {
                    let mut all = words.clone();
                    all.insert(at, word);
                    assert!(!asks(&all), "{all:?}");
                }
            }
        }
        // The link rule has these, whatever the order.
        for words in [
            &[LINK_MARKER, word][..],
            &[word, LINK_MARKER],
            &[word, ADDRESS],
            &[ADDRESS, word],
        ] {
            assert!(!asks(words), "{words:?}");
            assert!(matches!(launch(words), Launch::Link { .. }), "{words:?}");
        }
        // Everywhere else it means nothing.
        assert_eq!(launch(&[word]), unknown(word));
    }

    #[test]
    fn a_link_launch_holds_one_address_or_is_refused() {
        for address in [ADDRESS, "", "mcp", "--help", "--", "two words", "/a"] {
            assert_eq!(launch(&[LINK_MARKER, address]), link(Some(address)));
        }
        for address in [ADDRESS, "x-github-client:"] {
            assert_eq!(launch(&[address]), link(Some(address)));
        }
        let upper = ADDRESS.replacen("x-github-client", "X-GITHUB-CLIENT", 1);
        assert_eq!(launch(&[&upper]), link(Some(&upper)));
        for words in other_words() {
            for sent in [&[LINK_MARKER, ADDRESS][..], &[ADDRESS]] {
                for all in [[sent, &words[..]].concat(), [&words[..], sent].concat()] {
                    assert_eq!(launch(&all), link(None), "{all:?}");
                }
            }
        }
        for words in [
            &[LINK_MARKER][..],
            &[LINK_MARKER, LINK_MARKER],
            &[ADDRESS, LINK_MARKER],
            &["lib", LINK_MARKER],
            &[ADDRESS, ADDRESS],
            &[LINK_MARKER, ADDRESS, ADDRESS],
            &[LINK_MARKER, LINK_MARKER, ADDRESS],
            &[LINK_MARKER, "x-github-client://openRepo/https://a", "b"],
        ] {
            assert_eq!(launch(words), link(None), "{words:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_is_not_unicode_is_still_a_link_and_is_refused() {
        use std::os::unix::ffi::OsStringExt;
        let address = OsString::from_vec([ADDRESS.as_bytes(), b"\xff"].concat());
        for args in [
            vec![address.clone()],
            vec![LINK_MARKER.into(), address.clone()],
            vec!["mcp".into(), address],
        ] {
            assert_eq!(parse(&args).launch, link(None), "{args:?}");
        }
    }

    #[test]
    fn a_link_round_trips_and_never_resolves() {
        for address in [
            None,
            Some(ADDRESS),
            Some(""),
            Some("x-github-client:a b&calc&%PATH% \"it's\" \\"),
        ] {
            let parsed = parse(&link_args(address));
            assert_eq!(parsed, plain(link(address)));
            assert_eq!(
                resolve(&parsed, Some(Path::new(far_dir()))),
                Err(NO_BASE.to_owned())
            );
        }
    }

    #[test]
    fn every_typed_form_maps_to_its_launch() {
        let here = || Launch::Open { folder: None };
        for (words, want) in [
            (&[][..], Launch::Start),
            (&["--"], Launch::Start),
            (&["-psn_0_1"], Launch::Start),
            (&["open"], here()),
            (&["open", "--"], here()),
            (&["-psn_0_1", "open"], here()),
            (&["open", "-psn_0_1234567"], here()),
            (&["open", "-psn_backup"], unknown("-psn_backup")),
            (&["-psn_"], unknown("-psn_")),
            (&["-psn_0"], unknown("-psn_0")),
            (&["-psn_0_"], unknown("-psn_0_")),
            (&["-psn__1"], unknown("-psn__1")),
            (&["-psn_0_1x"], unknown("-psn_0_1x")),
            (&["-psn_0_1_2"], unknown("-psn_0_1_2")),
            (&["open", "lib"], open("lib")),
            (&["open", "--", "-x"], open("-x")),
            (&["open", "open"], open("open")),
            (&["."], open(".")),
            (&["lib"], open("lib")),
            (&["-"], open("-")),
            (&["./open"], open("./open")),
            (&["--", "open"], open("open")),
            (&["--", "clone"], open("clone")),
            (&["clone", "o/r"], clone_of("o/r")),
            (&["clone", "--", "o/r"], clone_of("o/r")),
            (&["clone", "open"], clone_of("open")),
            (&["--help"], Launch::Help),
            (&["-h"], Launch::Help),
            (&["open", "a", "b", "--help"], Launch::Help),
            (&["--version"], Launch::Version),
            (&["--", "--help"], open("--help")),
            (&["--hepl"], unknown("--hepl")),
            (&["-x"], unknown("-x")),
            (&["clone", "-b", "main", "o/r"], unknown("-b")),
            (&["clone", "--upload-pack=x"], unknown("--upload-pack=x")),
            (&["open", "a", "b"], usage(OPEN_USAGE)),
            (&["a", "b"], usage(OPEN_USAGE)),
            (&["--", "open", "a"], usage(OPEN_USAGE)),
            (&["open", ""], usage(OPEN_USAGE)),
            (&[""], usage(OPEN_USAGE)),
            (&["clone"], usage(CLONE_USAGE)),
            (&["clone", ""], usage(CLONE_USAGE)),
            (&["clone", "  "], usage(CLONE_USAGE)),
            (&["clone", "\u{feff}"], usage(CLONE_USAGE)),
            (&["clone", "o/r", "dir"], usage(CLONE_USAGE)),
            (&["clone", "-"], usage(NOT_AN_ADDRESS)),
            (&["clone", "--", "--upload-pack=x"], usage(NOT_AN_ADDRESS)),
            (&["clone", " --upload-pack=x"], usage(NOT_AN_ADDRESS)),
            (&["clone", "\u{feff}-x"], usage(NOT_AN_ADDRESS)),
            (&["clone", "\u{85}C:src"], usage(NOT_AN_ADDRESS)),
            (&["clone", "https://x/\u{1b}[2J"], usage(NOT_AN_ADDRESS)),
            (&["clone", "o/r\n"], usage(NOT_AN_ADDRESS)),
        ] {
            assert_eq!(launch(words), want, "{words:?}");
        }
    }

    #[test]
    fn an_unknown_option_is_shown_without_its_control_characters() {
        let Launch::Unusable(unusable) = launch(&["--a\u{1b}b"]) else {
            panic!("an unknown option is unusable");
        };
        let want = format!("Unknown option --a{}b.", char::REPLACEMENT_CHARACTER);
        assert_eq!(unusable.message(), want);
    }

    #[test]
    fn the_handed_over_form_needs_an_absolute_folder_a_moment_and_a_command() {
        for words in [
            &[FROM_TERMINAL][..],
            &[FROM_TERMINAL, "", MOMENT_TEXT, "open"],
            &[FROM_TERMINAL, "here", MOMENT_TEXT, "open"],
        ] {
            assert_eq!(launch(words), usage(NO_BASE), "{words:?}");
        }
        let refused = |rest: &[&str], asked_at| {
            let words = [&[FROM_TERMINAL, far_dir()], rest].concat();
            assert_eq!(
                parse(&args(&words)),
                Parsed {
                    launch: unknown(FROM_TERMINAL),
                    terminal_dir: Some(far_dir().into()),
                    asked_at,
                },
                "{words:?}"
            );
        };
        for rest in [&[][..], &["mcp"], &["--help"], &["--", "open"], &["lib"]] {
            refused(rest, None);
            refused(&[&[MOMENT_TEXT], rest].concat(), Some(MOMENT));
        }
        for moment in [
            "",
            "-1",
            "+1",
            "1.5",
            "0x10",
            " 1",
            "1_000",
            "\u{661}",
            "18446744073709551616",
            "100000000000000000000",
            "soon",
            "open",
        ] {
            for word in ["open", "clone"] {
                refused(&[moment, word, "--", "/a"], None);
            }
        }
        assert_eq!(launch(&["open", FROM_TERMINAL]), unknown(FROM_TERMINAL));
        assert_eq!(
            parse(&args(&[
                FROM_TERMINAL,
                far_dir(),
                MOMENT_TEXT,
                "open",
                "--",
                "-x"
            ])),
            Parsed {
                launch: open("-x"),
                terminal_dir: Some(far_dir().into()),
                asked_at: Some(MOMENT),
            }
        );
    }

    #[test]
    fn the_handed_over_form_round_trips() {
        for operand in [
            "/a b/c",
            r"C:\R&D\50%PATH%\it's",
            "-lead",
            "/trail/",
            r"C:\trail\",
            "/caf\u{e9}/\u{65e5}\u{672c}",
            "open",
        ] {
            // An address never starts with a dash: `parse` refuses one.
            let source = operand.trim_start_matches('-');
            let terminal_dir = || far_dir().to_owned();
            for asked_at in [0, MOMENT, u64::MAX] {
                let handed = |launch| Parsed {
                    launch,
                    terminal_dir: Some(far_dir().into()),
                    asked_at: Some(asked_at),
                };
                let folder = Resolved::Open {
                    path: operand.into(),
                    terminal_dir: terminal_dir(),
                };
                assert_eq!(
                    parse(&hand_over_args(&folder, asked_at)),
                    handed(open(operand))
                );
                let address = Resolved::Clone {
                    source: source.into(),
                    terminal_dir: terminal_dir(),
                };
                assert_eq!(
                    parse(&hand_over_args(&address, asked_at)),
                    handed(clone_of(source))
                );
            }
        }
    }

    #[test]
    fn a_folder_resolves_against_the_terminals_folder() {
        let dir = temp();
        for name in ["lib", "R&D 50%", "it's", "-x", "caf\u{e9}"] {
            std::fs::create_dir(dir.path().join(name)).unwrap();
            let want = Resolved::Open {
                path: text(dir.path().join(name)),
                terminal_dir: text(dir.path()),
            };
            let parsed = parse(&args(&["open", "--", name]));
            assert_eq!(resolve(&parsed, Some(dir.path())), Ok(want.clone()));
            // The handed-over folder outranks the caller's.
            let handed = Parsed {
                terminal_dir: Some(dir.path().into()),
                ..parsed
            };
            assert_eq!(resolve(&handed, Some(Path::new(far_dir()))), Ok(want));
        }
        for words in [&["open"][..], &["."], &["open", "./."]] {
            assert_eq!(
                resolve_words(words, Some(dir.path())),
                Ok(Resolved::Open {
                    path: text(dir.path()),
                    terminal_dir: text(dir.path()),
                }),
                "{words:?}"
            );
        }
        // A full path needs no terminal folder.
        assert_eq!(
            resolve_words(&[&text(dir.path())], None),
            Ok(Resolved::Open {
                path: text(dir.path()),
                terminal_dir: text(dir.path()),
            })
        );
    }

    /// `src` exists in this test process's own folder, so a resolver that falls back
    /// to it would find a folder instead of refusing.
    #[test]
    fn a_folder_with_nothing_to_resolve_against_is_refused() {
        assert!(Path::new("src").is_dir());
        for (words, caller_dir) in [
            (&["src"][..], None),
            (&["open", "src"], None),
            (&["open"], None),
            (&["src"], Some(Path::new("."))),
            (&["src"], Some(Path::new(""))),
            (&["clone", "o/r"], None),
        ] {
            assert_eq!(
                resolve_words(words, caller_dir),
                Err(NO_BASE.to_owned()),
                "{words:?} from {caller_dir:?}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_drive_relative_folder_or_clone_source_is_refused() {
        let own = std::env::current_dir().unwrap();
        let drive = &text(&own)[..2];
        for path in [
            format!("{drive}src"),
            drive.to_owned(),
            format!("{drive}none"),
            format!("{drive}src\""),
        ] {
            for word in ["open", "clone"] {
                assert_eq!(
                    resolve_words(&[word, &path], Some(&own)),
                    Err(NO_BASE.to_owned()),
                    "{word} {path}"
                );
            }
        }
        for source in [
            format!(" {drive}src"),
            format!("\u{a0}{drive}none "),
            format!("\u{feff}{drive}src"),
        ] {
            assert_eq!(
                resolve_words(&["clone", &source], Some(&own)),
                Err(NO_BASE.to_owned()),
                "{source:?}"
            );
        }
        let full = format!(r" {drive}\repo");
        assert_eq!(
            resolve_words(&["clone", &full], Some(&own)),
            Ok(Resolved::Clone {
                source: full.clone(),
                terminal_dir: text(&own),
            })
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_trailing_quote_from_an_escaped_backslash_is_dropped() {
        let dir = temp();
        std::fs::create_dir(dir.path().join("My Folder")).unwrap();
        let want = text(dir.path().join("My Folder"));
        for folder in ["My Folder\"".to_owned(), format!("{want}\"")] {
            assert_eq!(
                resolve_words(&["open", &folder], Some(dir.path())),
                Ok(Resolved::Open {
                    path: want.clone(),
                    terminal_dir: text(dir.path()),
                })
            );
            assert_eq!(
                resolve_words(&["clone", &folder], Some(dir.path())),
                Ok(Resolved::Clone {
                    source: want.clone(),
                    terminal_dir: text(dir.path()),
                })
            );
        }
        assert_eq!(mended("C:\""), r"C:\");
        assert_eq!(mended("\""), r"\");
        assert_eq!(mended("C:\\a\"b"), "C:\\a\"b");
    }

    #[test]
    fn a_missing_folder_and_a_file_each_get_their_own_message() {
        let dir = temp();
        std::fs::write(dir.path().join("notes.txt"), "").unwrap();
        let at = |name: &str| text(std::path::absolute(dir.path().join(name)).unwrap());
        for missing in ["none", "https://github.com/o/r", "notes.txt/deeper"] {
            assert_eq!(
                resolve_words(&[missing], Some(dir.path())),
                Err(format!("There's no folder at {}.", at(missing)))
            );
        }
        assert_eq!(
            resolve_words(&["open", "notes.txt"], Some(dir.path())),
            Err(format!("{} is a file, not a folder.", at("notes.txt")))
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_name_that_is_not_unicode_is_refused() {
        use std::os::unix::ffi::OsStringExt;
        let dir = temp();
        let name = OsString::from_vec(b"bad-\xff".to_vec());
        std::fs::create_dir(dir.path().join(&name)).unwrap();
        let shown = format!("{}/bad-{}", text(dir.path()), char::REPLACEMENT_CHARACTER);
        let refused = Err(format!(
            "The name of {shown} isn't valid Unicode, so GitDesktop can't open it from here."
        ));
        assert_eq!(
            parse(std::slice::from_ref(&name)).launch,
            Launch::Open {
                folder: Some(name.clone())
            }
        );
        assert_eq!(
            resolve(&parse(std::slice::from_ref(&name)), Some(dir.path())),
            refused
        );
        let inside = dir.path().join(&name);
        assert_eq!(resolve_words(&["open"], Some(&inside)), refused);
        assert_eq!(resolve_words(&["clone", "o/r"], Some(&inside)), refused);
        assert_eq!(parse(&["clone".into(), name]).launch, usage(NOT_AN_ADDRESS));
        // The path itself is fine, so the folder it was typed in doesn't matter.
        let path = text(dir.path());
        assert_eq!(
            resolve_words(&["open", &path], Some(&inside)),
            Ok(Resolved::Open {
                path: path.clone(),
                terminal_dir: path.clone(),
            })
        );
    }

    #[test]
    fn a_clone_source_in_the_terminals_folder_leaves_as_a_full_path() {
        let dir = temp();
        for name in ["lib", " led", "owner/name", "owner/bare.git"] {
            std::fs::create_dir_all(dir.path().join(name)).unwrap();
        }
        std::fs::write(dir.path().join("owner/packed.bundle"), "").unwrap();
        let caller = dir.path().file_name().unwrap().to_str().unwrap();
        let via_parent = format!("../{caller}/lib");
        let full = text(dir.path().join("lib"));
        let source_of =
            |source: &str| match resolve_words(&["clone", source], Some(dir.path())).unwrap() {
                Resolved::Clone {
                    source,
                    terminal_dir,
                } => {
                    assert_eq!(terminal_dir, text(dir.path()));
                    source
                }
                other => panic!("{source}: {other:?}"),
            };
        for source in [
            "lib",
            "./lib",
            " led",
            &via_parent,
            ".",
            "owner/name",
            "owner/bare",
            "owner/packed",
        ] {
            let want = text(std::path::absolute(dir.path().join(source)).unwrap());
            assert_eq!(source_of(source), want, "{source}");
        }
        for source in [
            "owner/none",
            "lib/none",
            "owner/packed.bundle/x",
            "https://github.com/o/r",
            "git@github.com:o/r.git",
            "ssh://git@host:22/o/r",
            "host:o/r",
            &full,
        ] {
            assert_eq!(source_of(source), source, "{source}");
        }
        // One letter and a colon is a drive only on Windows.
        #[cfg(not(windows))]
        assert_eq!(source_of("C:lib"), "C:lib");
    }

    fn refused_for_its_space(path: impl AsRef<Path>) -> Result<Resolved, String> {
        Err(format!(
            "The name of {} ends in a space, so GitDesktop can't clone from here.",
            text(path)
        ))
    }

    #[cfg(unix)]
    #[test]
    fn a_clone_from_a_folder_whose_name_ends_in_a_space_is_refused() {
        let dir = temp();
        let spaced = dir.path().join("work ");
        std::fs::create_dir_all(spaced.join("lib")).unwrap();
        for source in ["o/r", "https://github.com/o/r", "lib", &text(dir.path())] {
            assert_eq!(
                resolve_words(&["clone", source], Some(&spaced)),
                refused_for_its_space(&spaced),
                "{source}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_local_clone_source_whose_name_ends_in_a_space_is_refused() {
        let dir = temp();
        for name in ["repo ", "bare .git", "nbsp\u{a0}"] {
            std::fs::create_dir(dir.path().join(name)).unwrap();
        }
        // Following it fails, and not because nothing is there.
        std::os::unix::fs::symlink("loop ", dir.path().join("loop ")).unwrap();
        for name in ["repo ", "bare ", "nbsp\u{a0}", "loop "] {
            let full = dir.path().join(name);
            for source in [name, &text(&full)] {
                assert_eq!(
                    resolve_words(&["clone", source], Some(dir.path())),
                    refused_for_its_space(&full),
                    "{source:?}"
                );
            }
        }
    }

    #[test]
    fn a_full_path_with_a_stray_space_that_names_nothing_still_goes_to_the_form() {
        let dir = temp();
        std::fs::create_dir(dir.path().join("repo")).unwrap();
        for name in ["repo ", "none "] {
            let source = text(dir.path().join(name));
            assert_eq!(
                resolve_words(&["clone", &source], Some(dir.path())),
                Ok(Resolved::Clone {
                    source: source.clone(),
                    terminal_dir: text(dir.path()),
                }),
                "{name:?}"
            );
        }
    }

    #[test]
    fn an_address_with_spaces_around_it_still_goes_to_the_form() {
        let dir = temp();
        for source in [
            " https://github.com/o/r ",
            "git@github.com:o/r.git ",
            " o/r ",
        ] {
            assert_eq!(
                resolve_words(&["clone", source], Some(dir.path())),
                Ok(Resolved::Clone {
                    source: source.into(),
                    terminal_dir: text(dir.path()),
                }),
                "{source:?}"
            );
        }
    }

    #[test]
    fn a_stray_space_around_a_local_source_is_dropped_when_nothing_has_that_name() {
        let cloned = |dir: &Path, source: &str, want: String| {
            assert_eq!(
                resolve_words(&["clone", source], Some(dir)),
                Ok(Resolved::Clone {
                    source: want,
                    terminal_dir: text(dir),
                }),
                "{source:?}"
            );
        };
        for made in ["name", "name.git", "name.bundle"] {
            let dir = temp();
            if made.ends_with(".bundle") {
                std::fs::write(dir.path().join(made), "").unwrap();
            } else {
                std::fs::create_dir(dir.path().join(made)).unwrap();
            }
            for source in ["name ", " name", "\u{a0}name\u{feff}"] {
                cloned(dir.path(), source, text(dir.path().join("name")));
            }
            for address in [" https://github.com/o/r ", " o/r "] {
                cloned(dir.path(), address, address.to_owned());
            }
        }

        let dir = temp();
        for name in ["name", " name"] {
            std::fs::create_dir(dir.path().join(name)).unwrap();
        }
        cloned(dir.path(), " name", text(dir.path().join(" name")));
        #[cfg(unix)]
        {
            let spaced = dir.path().join("name ");
            std::fs::create_dir(&spaced).unwrap();
            assert_eq!(
                resolve_words(&["clone", "name "], Some(dir.path())),
                refused_for_its_space(&spaced)
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_whose_name_ends_in_a_space_still_opens() {
        let dir = temp();
        let spaced = dir.path().join("work ");
        std::fs::create_dir(&spaced).unwrap();
        for (words, caller) in [
            (&["open"][..], spaced.as_path()),
            (&["open", "work "], dir.path()),
        ] {
            assert_eq!(
                resolve_words(words, Some(caller)),
                Ok(Resolved::Open {
                    path: text(&spaced),
                    terminal_dir: text(caller),
                }),
                "{words:?}"
            );
        }
    }

    #[test]
    fn a_folder_whose_name_starts_with_a_space_still_clones() {
        let dir = temp();
        let led = dir.path().join(" led");
        std::fs::create_dir_all(led.join(" lib")).unwrap();
        for source in [" lib".to_owned(), text(led.join(" lib"))] {
            assert_eq!(
                resolve_words(&["clone", &source], Some(&led)),
                Ok(Resolved::Clone {
                    source: text(led.join(" lib")),
                    terminal_dir: text(&led),
                }),
                "{source:?}"
            );
        }
    }

    /// The form's trim stops at the final dot, so it takes nothing off. Whether git can
    /// clone from such a path is git's to say.
    #[test]
    fn a_folder_spelled_with_a_dot_behind_its_space_reaches_the_form_as_typed() {
        let dir = temp();
        let (name, dot) = if cfg!(windows) {
            ("work\u{a0}", r"\.")
        } else {
            ("work ", "/.")
        };
        let spaced = dir.path().join(name);
        std::fs::create_dir(&spaced).unwrap();
        let typed = format!("{}{dot}", text(&spaced));
        let caller = text(dir.path());
        for (source, caller) in [(&*typed, &*caller), ("o/r", &typed)] {
            assert_eq!(
                resolve_words(&["clone", source], Some(Path::new(caller))),
                Ok(Resolved::Clone {
                    source: source.to_owned(),
                    terminal_dir: caller.to_owned(),
                }),
                "{source:?} from {caller:?}"
            );
        }
    }

    /// Rust counts U+0085 as whitespace and the form's trim doesn't, so the name survives.
    #[cfg(unix)]
    #[test]
    fn a_folder_whose_name_ends_in_a_character_the_form_keeps_still_clones() {
        let dir = temp();
        let kept = dir.path().join("work\u{85}");
        std::fs::create_dir(&kept).unwrap();
        assert_eq!(
            resolve_words(&["clone", "o/r"], Some(&kept)),
            Ok(Resolved::Clone {
                source: "o/r".to_owned(),
                terminal_dir: text(&kept),
            })
        );
    }

    /// Windows itself reads a path without the space at its end.
    #[cfg(windows)]
    #[test]
    fn a_space_windows_drops_never_refuses_a_clone() {
        let dir = temp();
        let lib = dir.path().join("lib");
        std::fs::create_dir(&lib).unwrap();
        let spaced = format!("{} ", text(&lib));
        let cloned = |source: &str, caller: &str| match resolve_words(
            &["clone", source],
            Some(Path::new(caller)),
        ) {
            Ok(Resolved::Clone {
                source,
                terminal_dir,
            }) => (source, terminal_dir),
            other => panic!("{source:?} from {caller:?}: {other:?}"),
        };
        let caller = text(dir.path());
        assert_eq!(cloned("lib ", &caller), (text(&lib), caller.clone()));
        assert_eq!(cloned(&spaced, &caller), (spaced.clone(), caller));
        assert_eq!(cloned("o/r", &spaced), ("o/r".into(), spaced.clone()));
    }

    /// Windows keeps each of these at the end of a name, and the clone form's trim doesn't.
    #[cfg(windows)]
    #[test]
    fn a_name_ending_in_a_space_windows_keeps_is_refused() {
        let dir = temp();
        for end in ["\u{a0}", "\u{3000}", "\u{feff}"] {
            let kept = dir.path().join(format!("work{end}"));
            std::fs::create_dir_all(kept.join("lib")).unwrap();
            // Each is a folder of its own, not another spelling of this one.
            assert!(!dir.path().join("work").exists(), "{end:?}");
            // Windows drops the plain space, and the form would take both.
            for typed in [format!("work{end}"), format!("work{end} ")] {
                let full = format!(r"{}\{typed}", text(dir.path()));
                for source in ["o/r", "lib"] {
                    assert_eq!(
                        resolve_words(&["clone", source], Some(Path::new(&full))),
                        refused_for_its_space(&full),
                        "{source:?} from {typed:?}"
                    );
                }
                // A name found in the terminal's folder is settled to the folder it names.
                for (source, named) in [(&typed, text(&kept)), (&full, full.clone())] {
                    assert_eq!(
                        resolve_words(&["clone", source], Some(dir.path())),
                        refused_for_its_space(named),
                        "{source:?}"
                    );
                }
            }
        }
    }

    /// Behind `\\?\` Windows takes a name as it is written, so the space is part of it.
    #[cfg(windows)]
    #[test]
    fn a_plain_space_in_a_verbatim_path_is_refused() {
        let dir = temp();
        let plain = format!(r"{}\work", text(dir.path()));
        let verbatim = format!(r"\\?\{plain} ");
        for folder in [&plain, &verbatim] {
            std::fs::create_dir(folder).unwrap();
        }
        let made = std::fs::read_dir(dir.path()).unwrap().count();
        assert_eq!(made, 2, "each is a folder of its own");

        assert_eq!(
            resolve_words(&["clone", "o/r"], Some(Path::new(&verbatim))),
            refused_for_its_space(&verbatim)
        );
        assert_eq!(
            resolve_words(&["clone", &verbatim], Some(dir.path())),
            refused_for_its_space(&verbatim)
        );
        // The ordinary spelling names the folder without the space.
        let ordinary = format!("{plain} ");
        for (source, caller) in [("o/r", ordinary.as_str()), (&ordinary, &plain)] {
            assert_eq!(
                resolve_words(&["clone", source], Some(Path::new(caller))),
                Ok(Resolved::Clone {
                    source: source.to_owned(),
                    terminal_dir: caller.to_owned(),
                }),
                "{source:?} from {caller:?}"
            );
        }

        assert!(loses_a_space(r"\\?\UNC\srv\share\work "));
        assert!(!loses_a_space("//?/C:/work "));
        assert!(!loses_a_space(r"\\?\C:\work"));
    }

    /// The space in `demo .git` isn't at the end, so Windows keeps it and the form would
    /// make another name of `demo `.
    #[cfg(windows)]
    #[test]
    fn a_source_whose_space_sits_before_gits_suffix_is_refused() {
        for (names, refused) in [
            (&["demo .git"][..], true),
            (&["demo .git", "demo.git"], true),
            (&["demo .bundle"], true),
            (&["demo"], false),
            (&["demo.git"], false),
            (&["demo", "demo.git"], false),
        ] {
            let dir = temp();
            for name in names {
                let path = dir.path().join(name);
                if name.ends_with(".bundle") {
                    std::fs::write(path, "").unwrap();
                } else {
                    std::fs::create_dir(path).unwrap();
                }
            }
            let mut made: Vec<_> = std::fs::read_dir(dir.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            made.sort_unstable();
            assert_eq!(made, names, "each is an entry of its own");

            let full = format!(r"{}\demo ", text(dir.path()));
            for source in ["demo ", &full] {
                let settled = resolve_words(&["clone", source], Some(dir.path()));
                let wanted = if refused {
                    refused_for_its_space(&full)
                } else {
                    let submitted = if source == full {
                        full.clone()
                    } else {
                        text(dir.path().join("demo"))
                    };
                    Ok(Resolved::Clone {
                        source: submitted,
                        terminal_dir: text(dir.path()),
                    })
                };
                assert_eq!(settled, wanted, "{source:?} with {names:?}");
            }
        }

        let base = Path::new(far_dir());
        let failing = |source: &str, kind: io::ErrorKind| {
            needs_its_space(base, source, |_: &Path| Err(kind.into()))
        };
        for source in ["demo ", r"C:\far\demo "] {
            assert!(failing(source, io::ErrorKind::PermissionDenied));
            assert!(!failing(source, io::ErrorKind::NotFound));
        }
        let address = "https://github.com/o/r ";
        assert!(!failing(address, io::ErrorKind::PermissionDenied));
    }

    #[test]
    fn a_folder_that_cannot_be_read_never_turns_an_address_into_a_path() {
        let base = Path::new(far_dir());
        let failing = |kind: io::ErrorKind| {
            move |source: &str| local_source(base, source, |_: &Path| Err(kind.into())).is_some()
        };
        let denied = failing(io::ErrorKind::PermissionDenied);
        assert!(denied("owner/name"));
        assert!(!denied("https://github.com/o/r"));
        assert!(!denied("git@github.com:o/r.git"));
        for kind in [
            io::ErrorKind::NotFound,
            io::ErrorKind::InvalidFilename,
            io::ErrorKind::NotADirectory,
        ] {
            assert!(!failing(kind)("owner/name"), "{kind:?}");
        }
    }

    #[test]
    fn help_names_mcp_only_where_it_works() {
        assert!(help_text(true).contains("gitdesktop mcp"));
        assert!(!help_text(false).contains("mcp"));
        for text in [help_text(true), help_text(false)] {
            assert!(text.contains("gitdesktop open"), "{text}");
            assert!(!text.contains("\n\n\n") && !text.ends_with('\n'), "{text}");
        }
        assert!(version_line().starts_with("gitdesktop "));
    }

    #[test]
    fn a_record_is_usable_only_when_it_names_another_exe_that_exists() {
        let dir = temp();
        let app = dir.path().join("App.EXE");
        let launcher = dir.path().join("gitdesktop.exe");
        let plain = dir.path().join("app");
        for file in [&app, &launcher, &plain] {
            std::fs::write(file, "").unwrap();
        }
        let classify = |body: &str| {
            std::fs::write(launcher.with_file_name(RECORD_FILE), body).unwrap();
            read_record(&launcher)
        };
        let lost = Record::Unusable { gone: None };
        assert_eq!(read_record(&launcher), lost, "a missing record");
        for ending in ["", "\n", "\r\n"] {
            assert_eq!(
                classify(&format!("{}{ending}", text(&app))),
                Record::Usable(app.clone())
            );
        }
        for record in [
            "",
            "\n",
            "App.EXE",
            &text(&plain),
            &text(&launcher),
            &text(dir.path().join(".").join("gitdesktop.exe")),
        ] {
            assert_eq!(classify(record), lost, "{record:?}");
        }
        #[cfg(windows)]
        assert_eq!(classify(&text(&launcher).to_uppercase()), lost);

        let folder = dir.path().join("folder.exe");
        std::fs::create_dir(&folder).unwrap();
        for gone in [
            dir.path().join("gone.exe"),
            app.join("below-a-file.exe"),
            dir.path().join("nul\0.exe"),
            folder,
        ] {
            assert_eq!(
                classify(&text(&gone)),
                Record::Unusable { gone: Some(gone) }
            );
        }
        // Only one line ending is dropped, so the rest is part of the name.
        assert!(matches!(
            classify(&format!("{}\n\n", text(&app))),
            Record::Unusable { .. }
        ));

        std::fs::write(launcher.with_file_name(RECORD_FILE), b"C:\\\xff.exe").unwrap();
        assert_eq!(read_record(&launcher), lost);
    }

    #[test]
    fn a_record_or_an_app_that_cannot_be_read_is_not_called_missing() {
        let dir = temp();
        let launcher = dir.path().join("gitdesktop.exe");
        let record = launcher.with_file_name(RECORD_FILE);
        let app = dir.path().join("App.exe");
        let failed = |kind: io::ErrorKind| io::Error::new(kind, "no answer");
        let no_record = |kind| {
            classify_record(Err(failed(kind)), &record, &launcher, |_: &Path| {
                panic!("no app is named")
            })
        };
        let no_app = |kind, root_answers: bool| {
            let named = Ok(text(&app));
            classify_record(named, &record, &launcher, |path: &Path| {
                if root_answers && path.parent().is_none() {
                    Ok(false)
                } else {
                    Err(failed(kind))
                }
            })
        };
        let unreadable = |path: &Path| {
            let path = text(path);
            Record::Unreadable(format!("Couldn't read {path}: no answer"))
        };
        for kind in [io::ErrorKind::PermissionDenied, io::ErrorKind::TimedOut] {
            assert_eq!(no_record(kind), unreadable(&record), "{kind:?}");
            assert_eq!(no_app(kind, true), unreadable(&app), "{kind:?}");
        }
        for kind in [
            io::ErrorKind::NotFound,
            io::ErrorKind::InvalidFilename,
            io::ErrorKind::NotADirectory,
        ] {
            assert_eq!(no_record(kind), Record::Unusable { gone: None }, "{kind:?}");
            let gone = Some(app.clone());
            assert_eq!(no_app(kind, true), Record::Unusable { gone }, "{kind:?}");
            assert_eq!(no_app(kind, false), unreadable(&app), "{kind:?}, no root");
        }
    }

    #[test]
    fn an_app_the_system_cannot_look_at_is_not_called_gone() {
        let dir = temp();
        let launcher = dir.path().join("gitdesktop.exe");
        // A share this PC doesn't have, which answers as one that is offline does.
        #[cfg(windows)]
        let app = {
            let share = dir.path().file_name().unwrap().to_str().unwrap();
            PathBuf::from(format!(r"\\localhost\{share}\dir\App.exe"))
        };
        #[cfg(unix)]
        let app = {
            let app = dir.path().join("App.exe");
            std::os::unix::fs::symlink(&app, &app).unwrap();
            app
        };
        std::fs::write(launcher.with_file_name(RECORD_FILE), text(&app)).unwrap();
        let start = format!("Couldn't read {}: ", text(&app));
        match read_record(&launcher) {
            Record::Unreadable(message) => assert!(message.starts_with(&start), "{message}"),
            other => panic!("{other:?}"),
        }
    }
}
