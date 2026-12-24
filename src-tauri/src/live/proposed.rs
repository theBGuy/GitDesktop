//! What an edit that waits for an OK would do, in the one form every agent's request shows it.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::sync::mpsc;

use super::contract::ProposedChange;
use super::places::is_near;
use super::redact::{redact, Part, Secrets};

/// What the user sees of one file, and of all the files of one request.
const FILE_LINES: usize = 400;
const FILE_BYTES: usize = 32 * 1024;
const ALL_BYTES: usize = 256 * 1024;
/// Of a stretch of removed lines, once the file doesn't fit: what is written counts for more.
const REMOVED_LINES: usize = 40;
/// Unchanged lines around a change.
const AROUND: usize = 3;
/// Stands for lines left out in the middle. It begins with a space, as any unchanged line.
const LEFT_OUT: &str = " …";
/// A larger file isn't read for its old text.
const READ_BYTES: u64 = 1024 * 1024;
/// A drive that doesn't answer must not hold up what the agent says meanwhile. A test reads a
/// real file, and a machine under load can take longer over that.
const READ_WITHIN: Duration = Duration::from_secs(if cfg!(test) { 60 } else { 2 });

/// The text a file has before an edit.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum OnDisk {
    Missing,
    Text(String),
    /// It is there, or may be, and what it holds can't be shown.
    Unknown,
}

/// Reads an absolute path of this computer, or of the share the session's `folder` is on. Any
/// other computer is left alone: looking there tells it who the user is.
pub(super) fn on_disk(folder: &str, path: &Path) -> OnDisk {
    if !is_near(folder, &path.to_string_lossy()) || !path.is_absolute() {
        return OnDisk::Unknown;
    }
    let file = match std::fs::symlink_metadata(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return OnDisk::Missing,
        Err(_) => return OnDisk::Unknown,
    };
    if !file.is_file() || file.len() > READ_BYTES {
        return OnDisk::Unknown;
    }
    let text = std::fs::read(path).ok().and_then(|bytes| {
        let text = String::from_utf8(bytes).ok()?;
        (!text.contains('\0')).then_some(text)
    });
    text.map_or(OnDisk::Unknown, OnDisk::Text)
}

/// The same away from the caller's thread, and unknown when the disk takes too long.
pub(super) async fn on_disk_in_time(folder: String, path: PathBuf) -> OnDisk {
    let mut found = all_on_disk_in_time(folder, vec![path.clone()]).await;
    found.remove(&path).unwrap_or(OnDisk::Unknown)
}

/// The same for the files of one request, within one limit for all: what isn't in here is
/// unknown.
pub(super) async fn all_on_disk_in_time(
    folder: String,
    paths: Vec<PathBuf>,
) -> HashMap<PathBuf, OnDisk> {
    in_time(READ_WITHIN, paths, move |path| on_disk(&folder, path)).await
}

async fn in_time(
    limit: Duration,
    paths: Vec<PathBuf>,
    read: impl Fn(&Path) -> OnDisk + Send + 'static,
) -> HashMap<PathBuf, OnDisk> {
    let (sender, mut reads) = mpsc::unbounded_channel();
    tokio::task::spawn_blocking(move || {
        for path in paths {
            let holds = read(&path);
            if sender.send((path, holds)).is_err() {
                break;
            }
        }
    });
    let mut found = HashMap::new();
    let all = async {
        while let Some((path, holds)) = reads.recv().await {
            found.insert(path, holds);
        }
    };
    let _ = tokio::time::timeout(limit, all).await;
    found
}

fn change(path: &str, lines: Vec<String>, is_cut: bool) -> ProposedChange {
    ProposedChange {
        path: path.to_string(),
        patch: lines.join("\n"),
        is_cut,
        places: None,
    }
}

/// `text` becomes the whole content of a file.
pub(super) fn write(path: &str, before: &OnDisk, text: &str) -> ProposedChange {
    match before {
        OnDisk::Text(before) => replace(path, before, text),
        before => over(*before == OnDisk::Missing, replace(path, "", text)),
    }
}

/// `change` puts a file at a place and tells only what it will hold. Where that place isn't
/// free, or nobody can tell, lines go that aren't in it.
pub(super) fn over(is_free: bool, change: ProposedChange) -> ProposedChange {
    ProposedChange {
        is_cut: change.is_cut || !is_free,
        ..change
    }
}

/// How often `old` stands in the file, when that is more than once. How lines end doesn't count.
pub(super) fn places_of(old: &str, file: &OnDisk) -> Option<u32> {
    let OnDisk::Text(text) = file else {
        return None;
    };
    let (text, old) = (text.replace("\r\n", "\n"), old.replace("\r\n", "\n"));
    let times = (!old.is_empty()).then(|| text.matches(&*old).count())?;
    u32::try_from(times).ok().filter(|times| *times > 1)
}

/// Something happens to the file, and nothing says what.
pub(super) fn untold(path: &str) -> ProposedChange {
    change(path, Vec::new(), true)
}

/// `before` becomes `after`: the lines that differ, from the first to the last of them. How a
/// line ends doesn't count, since an agent writes `\n` where the file has `\r\n`.
pub(super) fn replace(path: &str, before: &str, after: &str) -> ProposedChange {
    let (before, after): (Vec<&str>, Vec<&str>) =
        (before.lines().collect(), after.lines().collect());
    let both = before.iter().zip(&after);
    let start = both.take_while(|(old, new)| old == new).count();
    let both = before[start..]
        .iter()
        .rev()
        .zip(after[start..].iter().rev());
    let end = both.take_while(|(old, new)| old == new).count();
    let (old_end, new_end) = (before.len() - end, after.len() - end);
    if start == old_end && start == new_end {
        return change(path, Vec::new(), false);
    }
    let lines = [
        signed(' ', &before[start.saturating_sub(AROUND)..start]),
        signed('-', &before[start..old_end]),
        signed('+', &after[start..new_end]),
        signed(' ', &before[old_end..(old_end + AROUND).min(before.len())]),
    ];
    change(path, lines.concat(), false)
}

fn signed(sign: char, lines: &[&str]) -> Vec<String> {
    lines.iter().map(|line| format!("{sign}{line}")).collect()
}

/// A unified diff of one file, with or without lines ahead of its first `@@`.
pub(super) fn diff(path: &str, diff: &str) -> ProposedChange {
    let mut file = Hunks::default();
    for line in diff.lines() {
        file.take(line);
    }
    file.is_whole |= diff.trim().is_empty();
    file.of(path)
}

/// Each file of a patch: `*** Update File: a` and what follows, or git's `--- a/a`, `+++ b/a`.
/// `is_free` gets the name of each file it adds or moves something to, as the patch spells it.
pub(super) fn patch(patch: &str, is_free: impl Fn(&str) -> bool) -> Vec<ProposedChange> {
    let mut files: Vec<(String, Hunks)> = Vec::new();
    // A line that is written, and of which nothing says where.
    let mut is_lost = false;
    let name = |line: &str, lead: &str, side: &str| {
        let path = line.strip_prefix(lead)?.split('\t').next()?.trim();
        let path = path.strip_prefix(side).unwrap_or(path);
        // Copilot puts the side ahead of it, as if it were a file.
        (!matches!(path, "/dev/null" | "dev/null")).then(|| path.to_string())
    };
    let lines: Vec<&str> = patch.lines().collect();
    for (at, line) in lines.iter().enumerate() {
        // Inside a hunk a removed line may read as a file's name.
        let is_inside = files.last().is_some_and(|(_, file)| file.is_counting());
        if !is_inside {
            let own = ["*** Add File: ", "*** Update File: ", "*** Delete File: "];
            if let Some(path) = own.iter().find_map(|lead| line.strip_prefix(lead)) {
                let path = path.trim();
                let is_new = line.starts_with(own[0]);
                let started = Hunks {
                    started: true,
                    is_own: true,
                    // A new file may be empty.
                    is_whole: is_new,
                    is_over: is_new && !is_free(path),
                    ..Hunks::default()
                };
                files.push((path.to_string(), started));
                continue;
            }
            let next = lines.get(at + 1).copied().unwrap_or_default();
            // In its own format these two are a removed and an added line.
            let is_own = files.last().is_some_and(|(_, file)| file.is_own);
            if !is_own && line.starts_with("--- ") && next.starts_with("+++ ") {
                if let Some((_, file)) = files.last_mut() {
                    // Without counts they may be such lines here too.
                    file.is_missing_some |= file.started && file.left.is_none();
                }
                let (old, new) = (name(line, "--- ", "a/"), name(next, "+++ ", "b/"));
                let lands = new.as_deref().filter(|_| new != old);
                let named = Hunks {
                    is_over: lands.is_some_and(|path| !is_free(path)),
                    ..Hunks::default()
                };
                files.push((new.or(old).unwrap_or_default(), named));
                continue;
            }
        }
        let goal = line.strip_prefix("*** Move to: ");
        match (files.last_mut(), goal) {
            (Some((_, file)), Some(goal)) if file.is_own => {
                file.is_whole = true;
                file.is_over |= !is_free(goal.trim());
            }
            (Some((_, file)), _) => file.take(line),
            (None, _) => is_lost |= line.starts_with(['+', '-']) && !is_name(line),
        }
    }
    is_lost |= files.iter().any(|(path, _)| path.is_empty());
    let files = files.into_iter().filter(|(path, _)| !path.is_empty());
    let files = files.map(|(path, file)| file.of(&path));
    files
        .map(|file| ProposedChange {
            is_cut: file.is_cut || is_lost,
            ..file
        })
        .collect()
}

/// One of the two lines that name a file ahead of its hunks.
fn is_name(line: &str) -> bool {
    line.starts_with("--- ") || line.starts_with("+++ ")
}

#[derive(Default)]
struct Hunks {
    lines: Vec<String>,
    started: bool,
    /// How many old and new lines the hunk still has; `None` when its header doesn't say.
    left: Option<(usize, usize)>,
    /// Of a `*** … File:` line. What stands behind its `@@` are words of the file, never counts.
    is_own: bool,
    /// Without any line this is still all that happens.
    is_whole: bool,
    is_missing_some: bool,
    /// It lands on a file that is there.
    is_over: bool,
}

impl Hunks {
    fn of(self, path: &str) -> ProposedChange {
        let is_untold = self.lines.is_empty() && !self.is_whole;
        let is_cut = self.is_missing_some || is_untold;
        over(!self.is_over, change(path, self.lines, is_cut))
    }

    fn is_counting(&self) -> bool {
        self.left.is_some_and(|left| left != (0, 0))
    }

    fn take(&mut self, line: &str) {
        if !self.is_counting() && line.starts_with("@@") {
            if !self.lines.is_empty() {
                self.lines.push(LEFT_OUT.into());
            }
            self.started = true;
            self.left = counts(line).filter(|_| !self.is_own);
            return;
        }
        // Some tools drop the space of an empty unchanged line.
        let empty = self.is_counting().then_some(' ');
        let sign = line.chars().next().or(empty);
        let Some(sign) = sign.filter(|sign| matches!(sign, ' ' | '+' | '-')) else {
            return;
        };
        if !self.started || self.left == Some((0, 0)) {
            // Nothing says where it goes.
            self.is_missing_some |= sign != ' ' && (self.started || !is_name(line));
            return;
        }
        if let Some((old, new)) = &mut self.left {
            *old = old.saturating_sub((sign != '+').into());
            *new = new.saturating_sub((sign != '-').into());
        }
        self.lines.push(match line {
            "" => " ".into(),
            line => line.to_string(),
        });
    }
}

/// The line counts of `@@ -1,2 +3,4 @@`.
fn counts(header: &str) -> Option<(usize, usize)> {
    let mut parts = header.strip_prefix("@@ ")?.split(' ');
    let mut count = |sign: char| {
        let range = parts.next()?.strip_prefix(sign)?;
        let (from, count) = range.split_once(',').unwrap_or((range, "1"));
        from.parse::<usize>().ok()?;
        count.parse::<usize>().ok()
    };
    Some((count('-')?, count('+')?))
}

/// The changes as the user sees them: one entry a file, without the session's secrets, each
/// within its limits. `None` when nothing is known of any.
pub(super) fn shown(
    changes: Vec<ProposedChange>,
    secrets: &Secrets,
) -> Option<Vec<ProposedChange>> {
    let mut files: Vec<ProposedChange> = Vec::new();
    for change in changes {
        let Some(file) = files.iter_mut().find(|file| file.path == change.path) else {
            files.push(change);
            continue;
        };
        file.is_cut |= change.is_cut;
        file.places = file.places.max(change.places);
        let parts = [&*file.patch, &*change.patch];
        let parts: Vec<&str> = parts.into_iter().filter(|part| !part.is_empty()).collect();
        file.patch = parts.join(&format!("\n{LEFT_OUT}\n"));
    }
    if files
        .iter()
        .all(|file| file.patch.is_empty() && file.is_cut)
    {
        return None;
    }
    let mut room = ALL_BYTES;
    let secrets = secrets.in_a_patch();
    for file in &mut files {
        // Before the cut, so that none leaves half a secret.
        let patch = redact(&secrets, &file.patch, Part::Whole);
        let (patch, is_cut) = cut(&patch, FILE_BYTES.min(room));
        room -= patch.len();
        file.patch = patch;
        file.is_cut |= is_cut;
    }
    Some(files)
}

/// Whether `shown` would leave it whole.
pub(super) fn fits(change: &ProposedChange) -> bool {
    is_within(&change.patch, FILE_BYTES)
}

fn is_within(patch: &str, bytes: usize) -> bool {
    patch.len() <= bytes && patch.split('\n').count() <= FILE_LINES
}

fn cut(patch: &str, bytes: usize) -> (String, bool) {
    if is_within(patch, bytes) {
        return (patch.to_string(), false);
    }
    let mut kept: Vec<&str> = Vec::new();
    let mut removed = 0;
    for line in patch.split('\n') {
        removed = if line.starts_with('-') {
            removed + 1
        } else {
            0
        };
        if removed <= REMOVED_LINES {
            kept.push(line);
        } else if removed == REMOVED_LINES + 1 {
            kept.push(LEFT_OUT);
        }
    }
    let mut shown = String::new();
    for (at, line) in kept.into_iter().take(FILE_LINES).enumerate() {
        let start = shown.len();
        if at > 0 {
            shown.push('\n');
        }
        shown.push_str(line);
        if shown.len() <= bytes {
            continue;
        }
        shown.truncate(start);
        // The first line alone may be longer than all that fits.
        if at == 0 {
            let ends = line.char_indices().map(|(end, _)| end);
            let end = ends.take_while(|end| *end <= bytes).last();
            shown.push_str(&line[..end.unwrap_or(0)]);
        }
        break;
    }
    (shown, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(changes: Vec<ProposedChange>) -> Vec<ProposedChange> {
        shown(changes, &Secrets::default()).unwrap_or_default()
    }

    fn lines(count: usize, word: &str) -> String {
        (0..count).map(|n| format!("{word}{n}\n")).collect()
    }

    fn one(before: &str, after: &str) -> ProposedChange {
        plain(vec![replace("f", before, after)]).remove(0)
    }

    #[test]
    fn a_new_text_against_the_old_one() {
        let many = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
        let other = "1\n2\n3\n4\nx\n6\n7\n8\n9\n";
        for (before, after, patch) in [
            ("", "a\nb\n", "+a\n+b"),
            ("a\nb", "", "-a\n-b"),
            ("a", "b", "-a\n+b"),
            (many, other, " 2\n 3\n 4\n-5\n+x\n 6\n 7\n 8"),
            // Only what lies between the first and the last difference.
            ("a\na\n", "a\na\na\n", " a\n a\n+a"),
            ("a\na\na\n", "a\na\n", " a\n a\n-a"),
            ("x\n\ny", "x\n\n\ny", " x\n \n+\n y"),
            // How lines end is no change of a line.
            ("a\r\nb\r\n", "a\nc\n", " a\n-b\n+c"),
            ("a\r\nb", "a\nb\n", ""),
            ("", "", ""),
        ] {
            let found = replace("f", before, after);
            assert_eq!(found.patch, patch, "{before:?} -> {after:?}");
            assert!(!found.is_cut);
        }
    }

    #[test]
    fn a_whole_file_over_what_is_there() {
        let text = OnDisk::Text("a\nb\n".into());
        for (before, patch, is_cut) in [
            (OnDisk::Missing, "+a\n+c", false),
            (text, " a\n-b\n+c", false),
            // Something may go that nobody sees.
            (OnDisk::Unknown, "+a\n+c", true),
        ] {
            let found = write("f", &before, "a\nc\n");
            assert_eq!((&*found.patch, found.is_cut), (patch, is_cut), "{before:?}");
        }
    }

    #[test]
    fn a_text_that_stands_in_several_places_is_counted() {
        let text = |text: &str| OnDisk::Text(text.into());
        for (old, file, places) in [
            ("a", text("a b a\na"), Some(3)),
            ("a\nb", text("a\r\nb\r\na\r\nb"), Some(2)),
            ("a", text("a b"), None),
            ("a", text("b"), None),
            ("", text("a a"), None),
            ("a", OnDisk::Missing, None),
            ("a", OnDisk::Unknown, None),
        ] {
            assert_eq!(places_of(old, &file), places, "{old:?} in {file:?}");
        }
        // Two edits of one file make one entry.
        let one = |places| ProposedChange {
            places,
            ..replace("f", "a", "b")
        };
        assert_eq!(plain(vec![one(Some(2)), one(None)])[0].places, Some(2));
    }

    #[test]
    fn only_a_text_file_of_this_computer_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        let long = "x".repeat(READ_BYTES as usize + 1);
        let on_disk = |path: &Path| on_disk("", path);
        assert_eq!(on_disk(&file("a", b"hi\n")), OnDisk::Text("hi\n".into()));
        assert_eq!(on_disk(&file("empty", b"")), OnDisk::Text(String::new()));
        assert_eq!(on_disk(&dir.path().join("none")), OnDisk::Missing);
        for path in [
            file("long", long.as_bytes()),
            file("binary", b"a\0b"),
            file("latin", b"caf\xe9"),
            dir.path().to_path_buf(),
            "a.txt".into(),
        ] {
            assert_eq!(on_disk(&path), OnDisk::Unknown, "{path:?}");
        }
    }

    /// A drive behind `\\.\` is written as a share is, and needs no other computer.
    #[cfg(windows)]
    #[test]
    fn only_the_sessions_own_share_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let folder = format!(r"\\.\{}", dir.path().display());
        let file = Path::new(&folder).join("a.txt");
        std::fs::write(&file, "hi\n").unwrap();
        assert_eq!(on_disk(&folder, &file), OnDisk::Text("hi\n".into()));
        let missing = Path::new(&folder).join("none");
        assert_eq!(on_disk(&folder, &missing), OnDisk::Missing);
        assert_eq!(on_disk(r"C:\work", &file), OnDisk::Unknown);
        let started = std::time::Instant::now();
        for path in [
            r"\\192.0.2.1\share\a.txt",
            "//192.0.2.1/share/a.txt",
            r"\\?\UNC\192.0.2.1\share\a.txt",
        ] {
            for folder in [r"C:\work", r"\\192.0.2.2\share", r"\\?\UNC\192.0.2.2\share"] {
                assert_eq!(on_disk(folder, Path::new(path)), OnDisk::Unknown, "{path}");
            }
        }
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn a_disk_that_takes_too_long_says_nothing() {
        let text = || OnDisk::Text("a".into());
        let paths = || vec![PathBuf::from("slow"), PathBuf::from("b")];
        let (late, free) = std::sync::mpsc::channel::<()>();
        let slow = move |path: &Path| {
            if path == Path::new("slow") {
                let _ = free.recv();
            }
            text()
        };
        let found = in_time(Duration::from_millis(20), paths(), slow).await;
        assert_eq!(found, HashMap::new());
        drop(late);
        let found = in_time(READ_WITHIN, paths(), move |_| text()).await;
        assert_eq!(
            found,
            paths().into_iter().map(|path| (path, text())).collect()
        );
        // None of a path that was never looked up.
        assert_eq!(
            on_disk_in_time(String::new(), "a.txt".into()).await,
            OnDisk::Unknown
        );
    }

    #[test]
    fn a_unified_diff_keeps_only_its_lines() {
        let index = "Index: n.txt\n=====\n--- n.txt\n+++ n.txt\n@@ -0,0 +1,1 @@\n+x\n\\ No newline at end of file\n";
        let named = "@@ -1,2 +1 @@\n-x\n--- y\n+z\n\nMoved to: /w/b";
        let two = "@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@ fn x()\n-c\n+d\n";
        for (given, patch, is_cut) in [
            (index, "+x", false),
            ("@@ -1 +1 @@\n-alpha\n+beta\n", "-alpha\n+beta", false),
            // What follows a hunk isn't part of it, and what looks like a name inside it is.
            (named, "-x\n--- y\n+z", false),
            ("@@ -1,2 +1,2 @@\n\n-a\n+b\n", " \n-a\n+b", false),
            (two, "-a\n+b\n …\n-c\n+d", false),
            ("@@ fn main()\n a\n-b\n+c\n", " a\n-b\n+c", false),
            // Its counts say that the last line isn't there, and it is.
            ("@@ -1 +1 @@\n-a\n+b\n+c\n", "-a\n+b", true),
            ("+c\n@@ -1 +1 @@\n-a\n+b\n", "-a\n+b", true),
            ("no diff at all\n+x", "", true),
            ("Binary files a and b differ", "", true),
            ("", "", false),
        ] {
            let found = diff("f", given);
            assert_eq!((&*found.patch, found.is_cut), (patch, is_cut), "{given:?}");
        }
    }

    #[test]
    fn a_patch_is_told_apart_by_its_files() {
        let own = "*** Begin Patch\n*** Add File: a\n+one\n+two\n*** Update File: b\n*** Move to: c\n@@ fn x\n k\n-o\n+n\n@@\n-p\n*** Delete File: d\n*** End Patch";
        let git = "\ndiff --git a/C:/w/n.txt b/C:/w/n.txt\nindex 0..0 100644\n--- a/C:/w/n.txt\n+++ b/C:/w/n.txt\n@@ -1,2 +1,2 @@\n--- a\n+++ b\n \ndiff --git a/g b/g\n--- a/g\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n";
        let in_own = [
            ("a", "+one\n+two", false),
            ("b", " k\n-o\n+n\n …\n-p", false),
            ("d", "", true),
        ];
        let in_git = [
            ("C:/w/n.txt", "--- a\n+++ b\n ", false),
            ("g", "-gone", false),
        ];
        // What reads as git's names of a file, and as its counts, is only words here.
        let like_git =
            "*** Update File: l.c\n@@ -1 +1 @@\n a();\n--- i;\n+++ i;\n+system(cmd);\n b();";
        let in_like_git = [("l.c", " a();\n--- i;\n+++ i;\n+system(cmd);\n b();", false)];
        let bare = "*** Add File: new\n*** Update File: old\n*** Move to: gone\n*** Update File: b";
        let in_bare = [("new", "", false), ("old", "", false), ("b", "", true)];
        // Nothing tells such lines from the names of a next file.
        let uncounted = "--- a\n+++ a\n@@ f()\n-x\n--- i;\n+++ i;\n+y";
        let in_uncounted = [("a", "-x", true), ("i;", "", true)];
        let nowhere = "+lost\n*** Update File: a\n+x";
        for (given, files) in [
            (own, &in_own[..]),
            (git, &in_git),
            (like_git, &in_like_git),
            (bare, &in_bare),
            (uncounted, &in_uncounted),
            (nowhere, &[("a", "+x", true)]),
            (
                "*** Update File: \n+x\n*** Update File: a\n+y",
                &[("a", "+y", true)],
            ),
            ("just words", &[]),
        ] {
            let found = patch(given, |_| true);
            let found = found.iter().map(|f| (&*f.path, &*f.patch, f.is_cut));
            assert_eq!(found.collect::<Vec<_>>(), files, "{given:?}");
        }
    }

    /// A patch never says that lines go with the file its own one lands on.
    #[test]
    fn a_patch_over_a_file_that_is_there() {
        for (given, asks, file) in [
            ("*** Add File: a\n+x", Some("a"), ("a", "+x")),
            ("*** Add File: a", Some("a"), ("a", "")),
            (
                "--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+x",
                Some("a"),
                ("a", "+x"),
            ),
            (
                "--- a/dev/null\n+++ b/C:/a\n@@ -0,0 +1 @@\n+x",
                Some("C:/a"),
                ("C:/a", "+x"),
            ),
            (
                "*** Update File: a\n*** Move to: b\n@@\n+x",
                Some("b"),
                ("a", "+x"),
            ),
            ("*** Update File: a\n*** Move to: b", Some("b"), ("a", "")),
            (
                "--- a/a\n+++ b/b\n@@ -0,0 +1 @@\n+x",
                Some("b"),
                ("b", "+x"),
            ),
            // These change the file that is there, or take it away.
            ("*** Update File: a\n@@\n+x", None, ("a", "+x")),
            ("--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+x", None, ("a", "+x")),
            (
                "--- a/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-x",
                None,
                ("a", "-x"),
            ),
        ] {
            for is_free in [true, false] {
                let asked = std::cell::RefCell::new(Vec::new());
                let found = patch(given, |path| {
                    asked.borrow_mut().push(path.to_string());
                    is_free
                });
                let found = found.iter().map(|f| (&*f.path, &*f.patch, f.is_cut));
                let is_cut = asks.is_some() && !is_free;
                let expected = [(file.0, file.1, is_cut)];
                assert_eq!(found.collect::<Vec<_>>(), expected, "{given:?} {is_free}");
                assert_eq!(asked.into_inner(), Vec::from_iter(asks), "{given:?}");
            }
        }
    }

    /// Whatever is written or taken away stands on the card, or the card says that it doesn't.
    #[test]
    fn no_line_goes_unseen() {
        const LINES: [&str; 16] = [
            "",
            " ",
            "a",
            "b",
            "- a",
            "-- i;",
            "+ a",
            "++ i;",
            "@@",
            "@@ -1 +1 @@",
            "*** a",
            "*** Update File: z",
            "*** Delete File: z",
            "*** End Patch",
            " …",
            "é",
        ];
        const ENDS: [&str; 2] = ["\n", "\r\n"];
        // The same row of numbers each time.
        let mut seed = 0x2545_f491_4f6c_dd1d_u64;
        let mut below = |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        let signed_ones = |patch: &str| -> Vec<String> {
            let lines = patch.lines().filter(|line| line.starts_with(['+', '-']));
            lines.map(str::to_string).collect()
        };
        let rows = |text: &str| -> Vec<String> { text.lines().map(str::to_string).collect() };
        // Whether the card says all that makes `after` of `before`.
        let tells_all = |found: &ProposedChange, before: &str, after: &str| {
            let side = |other: char| -> Vec<String> {
                let lines = found.patch.split('\n');
                let lines = lines.filter(|line| !line.starts_with(other));
                let lines = lines.filter(|_| !found.patch.is_empty());
                lines.map(|line| line[1..].to_string()).collect()
            };
            let (old, new, all) = (side('+'), side('-'), rows(before));
            old.len() <= all.len()
                && (0..=all.len() - old.len()).any(|at| {
                    let rest = &all[at + old.len()..];
                    all[at..].starts_with(&old) && [&all[..at], &new, rest].concat() == rows(after)
                })
        };
        let (mut whole, mut whole_over) = (0, 0);
        for round in 0..20_000 {
            let mut text = |longest: usize| {
                let (count, end) = (below(longest), ENDS[below(2)]);
                let lines: Vec<&str> = (0..count).map(|_| LINES[below(LINES.len())]).collect();
                let last = if below(2) == 0 { end } else { "" };
                lines.join(end) + last
            };
            let (before, after) = (text(9), text(9));

            // What a file loses and gets, put back together from the card.
            let found = plain(vec![replace("f", &before, &after)]).remove(0);
            assert!(!found.is_cut);
            let is_told = tells_all(&found, &before, &after);
            assert!(is_told, "{before:?} -> {after:?}: {}", found.patch);

            // The same with the old text on a disk that may not have it, or not give it out,
            // told as a whole text, and as patches that only have the new one.
            let disk = match round % 3 {
                0 => OnDisk::Missing,
                1 => OnDisk::Text(before.clone()),
                _ => OnDisk::Unknown,
            };
            let there = match disk {
                OnDisk::Missing => "",
                _ => &before,
            };
            let is_free = |path: &str| {
                let is_empty = matches!(&disk, OnDisk::Text(text) if text.is_empty());
                path == "f" && (disk == OnDisk::Missing || is_empty)
            };
            let added: String = after.lines().map(|line| format!("+{line}\n")).collect();
            let count = after.lines().count();
            let mut puts = vec![write("f", &disk, &after)];
            for given in [
                format!("*** Begin Patch\n*** Add File: f\n{added}*** End Patch"),
                format!("--- /dev/null\n+++ b/f\n@@ -0,0 +1,{count} @@\n{added}"),
                format!("*** Update File: o\n*** Move to: f\n@@\n{added}"),
                format!("--- a/o\n+++ b/f\n@@ -0,0 +1,{count} @@\n{added}"),
            ] {
                puts.extend(patch(&given, is_free));
            }
            assert_eq!(puts.len(), 5);
            for put in puts.iter().filter(|put| !put.is_cut) {
                whole_over += 1;
                let is_told = disk != OnDisk::Unknown && tells_all(put, there, &after);
                assert!(is_told, "{after:?} over {disk:?}: {put:?}");
            }

            // The same lines as a patch that names its files, and as one that counts, rightly
            // and wrongly.
            let body = if found.patch.is_empty() {
                " a"
            } else {
                &found.patch
            };
            let named = format!(
                "*** Begin Patch\n*** Update File: f\n@@\n{body}\n*** Update File: g\n+x\n"
            );
            let files = patch(&named, |_| true);
            let paths: Vec<_> = files.iter().map(|file| &*file.path).collect();
            assert_eq!(paths, ["f", "g"], "{named}");
            assert_eq!(
                (&*files[0].patch, files[0].is_cut),
                (body, false),
                "{named}"
            );

            let is_wrong = round % 2 == 1;
            let count = |sign: char| body.lines().filter(|line| !line.starts_with(sign)).count();
            let (mut less, mut more) = (count('+'), count('-'));
            if is_wrong {
                (less, more) = (below(less + 2), below(more + 2));
            }
            let hunk = format!("@@ -1,{less} +1,{more} @@\n{body}\n");
            let several = format!("--- a/f\n+++ b/f\n{hunk}--- a/g\n+++ b/g\n@@ -0,0 +1 @@\n+x\n");
            for files in [vec![diff("f", &hunk)], patch(&several, |_| true)] {
                let seen: Vec<_> = files
                    .iter()
                    .flat_map(|file| signed_ones(&file.patch))
                    .collect();
                let given = signed_ones(body);
                if !files.iter().any(|file| file.is_cut) {
                    whole += 1;
                    assert_eq!(seen[..given.len()], given, "{several}");
                }
                assert!(
                    is_wrong || !files.iter().any(|file| file.is_cut),
                    "{several}"
                );
            }
        }
        assert!(whole > 20_000, "{whole}");
        assert!(whole_over > 30_000, "{whole_over}");
    }

    #[test]
    fn several_edits_of_one_file_stand_in_one_entry() {
        let found = plain(vec![
            replace("a", "1", "2"),
            replace("b", "", "x"),
            replace("a", "3", "4"),
        ]);
        let found: Vec<_> = found.iter().map(|f| (&*f.path, &*f.patch)).collect();
        assert_eq!(found, [("a", "-1\n+2\n …\n-3\n+4"), ("b", "+x")]);
        assert_eq!(plain(vec![]), []);
        assert_eq!(plain(vec![untold("a")]), []);
        // One of which nothing is known stays beside one that can be shown.
        let both = [untold("a"), replace("b", "", "")];
        assert_eq!(plain(both.to_vec()), both);
    }

    #[test]
    fn a_file_shows_400_lines() {
        let just = one("", &lines(400, "a"));
        assert_eq!((just.patch.lines().count(), just.is_cut), (400, false));
        let over = one("", &lines(401, "a"));
        assert_eq!((over.patch.lines().count(), over.is_cut), (400, true));
    }

    #[test]
    fn what_is_written_shows_behind_a_long_text_that_goes() {
        let swapped = one(&lines(900, "old"), &lines(3, "new"));
        assert!(swapped.is_cut);
        let end = "-old39\n …\n+new0\n+new1\n+new2";
        assert!(swapped.patch.ends_with(end), "{}", swapped.patch);
    }

    #[test]
    fn a_file_shows_32_kib() {
        let just = one("", &"x".repeat(32 * 1024 - 1));
        assert_eq!((just.patch.len(), just.is_cut), (32 * 1024, false));
        let over = one("", &"x".repeat(32 * 1024));
        assert_eq!((over.patch.len(), over.is_cut), (32 * 1024, true));
        // Cut between characters.
        let wide = one("", &"é".repeat(32 * 1024));
        assert_eq!((wide.patch.len(), wide.is_cut), (32 * 1024 - 1, true));
    }

    #[test]
    fn all_files_of_a_request_show_256_kib() {
        let text = "x".repeat(32 * 1024 - 1);
        let many = plain(
            (0..12)
                .map(|n| replace(&n.to_string(), "", &text))
                .collect(),
        );
        let whole = many.iter().filter(|file| !file.is_cut).count();
        assert_eq!((many.len(), whole), (12, 8));
        assert_eq!(many[11].patch, "");
    }
}
