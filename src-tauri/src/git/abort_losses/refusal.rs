//! What to do about an abort that git refused over files it would lose. Git names one of several
//! files, so its text only says which kind of refusal this is, and the state says which files.

use super::*;
use crate::git::ai_ignore::repo_ignorecase;

/// How git's sentences about one file begin and end, right at its name.
const OVER_ONE: [(&str, &str); 3] = [
    ("error: Entry '", "' not uptodate. Cannot merge."),
    (
        "error: Untracked working tree file '",
        "' would be overwritten by merge.",
    ),
    ("error: Updating '", "' would lose untracked files in it"),
];

/// The sentences ahead of git's own list, which a rebase prints.
const OVER_SEVERAL: [&str; 2] = [
    "error: The following untracked working tree files would be overwritten by reset:",
    "error: Updating the following directories would lose untracked files in them:",
];

/// How many names one sentence spells out.
const SPELLED_OUT: usize = 3;

/// Above this many characters a sentence names fewer files, since a toast shows about eight lines
/// and scrolls beyond. A name that stands alone is never left out, however long.
const SENTENCE_LIMIT: usize = 220;

/// Which names of a list a sentence has. The rest are counted.
#[derive(Clone, Copy, PartialEq)]
enum Naming {
    All,
    First,
    Shortest,
}

/// The lines that go ahead of git's own `stderr` after a refused abort of `op`: each file that
/// stops it and what to do about it. `None` for another failure, and where a read fails or takes
/// too long, since a shorter list would lead to a second refusal.
pub(in crate::git) async fn refusal_advice(repo: &str, op: &str, stderr: &str) -> Option<String> {
    advice_within(repo, op, stderr, READ_BUDGET).await
}

/// [`refusal_advice`] within `budget`.
pub(super) async fn advice_within(
    repo: &str,
    op: &str,
    stderr: &str,
    budget: Duration,
) -> Option<String> {
    let named = refused_over(stderr)?;
    let read = Box::pin(what_stops(repo, op, named.as_deref()));
    let found = tokio::time::timeout(budget, read).await.ok()?.ok()?;
    found.text()
}

/// Whether git refused over files that the abort would lose, and the one file that it names.
pub(super) fn refused_over(stderr: &str) -> Option<Option<String>> {
    let said = format!("\n{stderr}\n");
    let one = OVER_ONE.iter().find_map(|(begins, ends)| {
        // A name can hold a quote, a line break or the sentence itself.
        let (_, named) = said.split_once(&format!("\n{begins}"))?;
        let (name, _) = named.rsplit_once(&format!("{ends}\n"))?;
        Some(name.to_string())
    });
    let is_over_several = || {
        OVER_SEVERAL
            .iter()
            .any(|line| said.contains(&format!("\n{line}\n")))
    };
    match one {
        Some(name) => Some(Some(name)),
        None => is_over_several().then_some(None),
    }
}

/// What stops an abort, from the repository's top.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Stopping {
    /// The files to unstage. Each stays on disk as it is.
    pub(super) staged: BTreeSet<String>,
    /// The files and folders to move away; a folder ends in a slash.
    pub(super) in_the_way: BTreeSet<String>,
}

/// Git looks only at paths where the index differs from the commit that the abort goes back to.
/// It refuses over an edit that the index doesn't hold, and over anything untracked where it
/// writes, ignored files left out. `named` is the file in git's own sentence: only git sees an
/// edit that a flag in the index hides.
pub(super) async fn what_stops(repo: &str, op: &str, named: Option<&str>) -> AppResult<Stopping> {
    let is_rebase = op == "rebase";
    let (top, git_dir, head) = tokio::try_join!(
        worktree_toplevel(repo),
        absolute_git_dir_strict(repo),
        ref_oid(repo, "HEAD"),
    )?;
    let head = head.ok_or_else(|| unreadable("HEAD"))?;
    let Some(target) = abort_target(&git_dir, op, &head)? else {
        return Ok(Stopping::default());
    };
    let moved = index_diff(&top, &target, &["--ita-visible-in-index"]).await?;
    if moved.is_empty() {
        return Ok(Stopping::default());
    }
    let paths: Vec<String> = moved.keys().cloned().collect();
    // Ahead of any git that looks at the paths: it stops at a link that git would look behind.
    let on_disk = look_as_git(&top, moved.keys().cloned().collect()).await?;
    let (unlike_index, changed_since, in_any_case) = tokio::try_join!(
        async {
            // The abort of a rebase takes such edits without a word.
            match is_rebase {
                true => Ok(BTreeMap::new()),
                false => unlike_index(&top, &paths).await,
            }
        },
        async {
            match is_rebase || target == head {
                true => Ok(HashSet::new()),
                false => changed_between(&top, &target, &head).await,
            }
        },
        async { Ok(repo_ignorecase(&top).await) },
    )?;
    let keys = disk_keys(&top, &on_disk).await?;
    let key = |path: &str| keys.get(path).cloned().unwrap_or_else(|| path.to_string());

    let is_folder = |there: &OnDisk| matches!(there, OnDisk::Folder | OnDisk::Repository);
    let (mut asked, mut repositories) = (BTreeSet::new(), BTreeSet::new());
    // The names that a file and a folder compete for, by which of the two is on disk. Two paths
    // that are one file to the disk compete for it as well.
    let (mut torn_folders, mut torn_files) = (HashSet::new(), HashSet::new());
    let mut names = HashSet::new();
    for (path, there) in &on_disk {
        let status = moved[path].status;
        let place = place_of(path, there);
        if *there == OnDisk::Repository {
            repositories.insert(path.clone());
        }
        let is_asked = match status {
            b'D' => *there != OnDisk::Missing,
            b'A' | b'U' => is_folder(there),
            _ => false,
        };
        if is_asked {
            asked.insert(place.to_string());
        }
        if status != b'A' && is_folder(there) {
            torn_folders.insert(key(place));
        } else if place != path || !names.insert(key(path)) {
            torn_files.insert(key(place));
        }
    }
    let untracked = holding_untracked(&top, asked, &repositories, in_any_case).await?;

    let mut staged = BTreeSet::new();
    // By their keys, since two spellings are one thing to move.
    let mut in_the_way = BTreeMap::new();
    for (path, there) in &on_disk {
        let status = moved[path].status;
        let place = place_of(path, there);
        let is_in_the_way = match status {
            b'D' => untracked.contains(place),
            b'A' | b'U' => is_folder(there) && untracked.contains(place),
            _ => false,
        };
        let is_edited = !is_rebase
            && b"AMT".contains(&status)
            && !there.is_missing()
            && (*there != OnDisk::File || unlike_index.contains_key(path));
        let is_named = named == Some(path.as_str()) && !there.is_missing();
        if !is_in_the_way && !is_edited && !is_named {
            continue;
        }
        let folders = std::iter::successors(folder_of(path), |folder| folder_of(folder));
        let torn_above = folders
            .filter(|folder| torn_folders.contains(&key(folder)))
            .last();
        // The app shows no Unstage for a file that is only marked as new. Unstaging one whose
        // name is torn leaves a deletion beside a folder, and discarding that takes the folder.
        let can_unstage = *there == OnDisk::File
            && !is_rebase
            && unlike_index.get(path) != Some(&b'A')
            && !torn_files.contains(&key(path))
            && !changed_since.contains(path.as_bytes());
        let to_move = match torn_above {
            Some(folder) => format!("{folder}/"),
            None if can_unstage => {
                staged.insert(path.clone());
                continue;
            }
            None if is_folder(there) => format!("{path}/"),
            None => place.to_string(),
        };
        let moves = key(to_move.trim_end_matches('/'));
        in_the_way.entry(moves).or_insert(to_move);
    }
    // What lies under a folder that is to be moved goes with it.
    let stays = |path: &String| {
        let path = path.trim_end_matches('/');
        let mut above = std::iter::successors(folder_of(path), |folder| folder_of(folder));
        !above.any(|folder| in_the_way.contains_key(&key(folder)))
    };
    staged.retain(stays);
    let in_the_way = in_the_way.values().filter(|path| stays(path));
    Ok(Stopping {
        in_the_way: in_the_way.cloned().collect(),
        staged,
    })
}

/// What git finds in place of `path`: the path itself, or the file above it.
fn place_of<'a>(path: &'a str, there: &'a OnDisk) -> &'a str {
    match there {
        OnDisk::Under { place, .. } => place,
        _ => path,
    }
}

/// What two names of one file or folder share, for all that [`look_on_disk`] found and the folders
/// above. The disk is asked, since each folds letters and accents by rules of its own. Two hard
/// links count as one file.
pub(super) async fn disk_keys(
    top: &str,
    on_disk: &BTreeMap<String, OnDisk>,
) -> AppResult<HashMap<String, String>> {
    let mut paths = HashSet::new();
    for (path, there) in on_disk {
        // Not below a place that is no folder: that could be a link, and the system follows it.
        let mut left = Some(place_of(path, there));
        while let Some(path) = left.filter(|path| paths.insert(path.to_string())) {
            left = folder_of(path);
        }
    }
    let top = top.to_string();
    let look = move || {
        let keyed = |path: String| disk_key(&top, &path).map(|key| (path, key));
        paths.into_iter().map(keyed).collect()
    };
    let looked = tokio::task::spawn_blocking(look).await;
    looked.map_err(|e| AppError::Command(e.to_string()))?
}

/// The file's number, led by a slash as no path is. Without a file, the path itself.
#[cfg(unix)]
fn disk_key(top: &str, path: &str) -> AppResult<String> {
    use std::os::unix::fs::MetadataExt;
    let found = metadata(top, path)?;
    let number = found.map(|found| format!("/{}/{}", found.dev(), found.ino()));
    Ok(number.unwrap_or_else(|| path.to_string()))
}

/// NTFS folds by letter alone, and a file's number would take a handle for each path. Each letter
/// goes by itself, since `str::to_lowercase` writes a sigma at the end of a word in another way.
#[cfg(windows)]
fn disk_key(_top: &str, path: &str) -> AppResult<String> {
    Ok(path.chars().flat_map(char::to_lowercase).collect())
}

#[cfg(not(windows))]
async fn look_as_git(top: &str, paths: BTreeSet<String>) -> AppResult<BTreeMap<String, OnDisk>> {
    look_on_disk(top, paths).await
}

/// [`look_on_disk`], with a junction as the folder that it is to git.
#[cfg(windows)]
pub(super) async fn look_as_git(
    top: &str,
    paths: BTreeSet<String>,
) -> AppResult<BTreeMap<String, OnDisk>> {
    let mut on_disk = look_on_disk(top, paths).await?;
    let top = top.to_string();
    let look = move || {
        for (path, there) in &mut on_disk {
            // `look_on_disk` answered, so no link but a junction stands above any path.
            if *there == OnDisk::File
                && metadata(&top, path)?.is_some_and(|found| found.is_symlink())
                && is_junction(&Path::new(&top).join(path))?
            {
                *there = OnDisk::Folder;
            }
        }
        Ok(on_disk)
    };
    let looked = tokio::task::spawn_blocking(look).await;
    looked.map_err(|e| AppError::Command(e.to_string()))?
}

/// Those of `paths` whose content or file time differs from the index, with git's letter for
/// how: `A` for a file that is only marked as new. A status calls a file clean that was staged
/// without its file time, and git refuses over that one too.
async fn unlike_index(top: &str, paths: &[String]) -> AppResult<BTreeMap<String, u8>> {
    let mut args = vec![
        "diff-files",
        "--name-status",
        "-z",
        "--ignore-submodules",
        "--",
    ];
    let specs = pathspecs(paths);
    args.extend(specs.iter().map(String::as_str));
    let out = run_git(Some(top), &args, DEFAULT_TIMEOUT).await?;
    let mut fields = records(&out.stdout);
    let mut found = BTreeMap::new();
    while let Some(status) = fields.next() {
        let path = utf8(fields.next().ok_or_else(|| unreadable("git diff-files"))?)?;
        let status = status[0];
        if b"MTA".contains(&status) {
            found.insert(path.to_string(), status);
        }
    }
    Ok(found)
}

/// Those of `places` where something stands that git neither tracks nor ignores. Where the disk
/// takes two letter cases for one name, git finds a file in either.
async fn holding_untracked(
    top: &str,
    mut places: BTreeSet<String>,
    repositories: &BTreeSet<String>,
    in_any_case: bool,
) -> AppResult<BTreeSet<String>> {
    let which = Untracked::NotIgnored { in_any_case };
    let files = untracked_files(top, &places, repositories, which).await?;
    let mut held = HashSet::new();
    for file in files {
        let file = folded(&file, in_any_case);
        let at_or_above = std::iter::successors(Some(file.as_str()), |path| folder_of(path));
        held.extend(at_or_above.map(str::to_string));
    }
    places.retain(|place| held.contains(&folded(place, in_any_case)));
    Ok(places)
}

impl Stopping {
    /// One line that says it all or how many there are, since a toast shows no more, then the
    /// lists where that line isn't enough. `None` where nothing was found.
    pub(super) fn text(&self) -> Option<String> {
        let shown = |names: &BTreeSet<String>| -> Vec<String> {
            names.iter().map(|name| on_one_line(name)).collect()
        };
        let (staged, moved) = (shown(&self.staged), shown(&self.in_the_way));
        let naming = match staged.len() + moved.len() {
            0 => return None,
            count if count <= SPELLED_OUT => Naming::All,
            _ => Naming::First,
        };
        let (naming, line) = match sentence(&staged, &moved, naming) {
            line if line.chars().count() <= SENTENCE_LIMIT => (naming, line),
            _ => (
                Naming::Shortest,
                sentence(&staged, &moved, Naming::Shortest),
            ),
        };
        let mut text = line + "\n";
        let is_both = !staged.is_empty() && !moved.is_empty();
        // One name alone is never left out.
        let says_all = naming == Naming::All || staged.len().max(moved.len()) == 1;
        if says_all && !is_both {
            return Some(text);
        }
        text.push('\n');
        let to_unstage = match is_both {
            true => "Unstage (the files on disk stay as they are):",
            false => "Unstage:",
        };
        for (heading, names) in [(to_unstage, staged), ("Move somewhere else:", moved)] {
            if !names.is_empty() {
                text += &format!("{heading}\n  {}\n\n", names.join("\n  "));
            }
        }
        Some(text)
    }
}

/// What to do about the files, of which there is at least one.
fn sentence(staged: &[String], moved: &[String], naming: Naming) -> String {
    let named = |names: &[String], other: &str, others: &str| {
        let picked = match naming {
            _ if names.len() < 2 => return names.concat(),
            Naming::All => {
                let (last, first) = names.split_last().expect("two names or more");
                return format!("{} and {last}", first.join(", "));
            }
            Naming::First => names.first(),
            Naming::Shortest => names.iter().min_by_key(|name| name.chars().count()),
        };
        let noun = if names.len() == 2 { other } else { others };
        let picked = picked.expect("two names or more");
        format!("{picked} and {} {noun}", names.len() - 1)
    };
    let to_unstage = named(staged, "other file", "other files");
    let to_move = named(moved, "other", "others");
    match (staged.len(), moved.len()) {
        (1, 0) => format!(
            "Git can't abort while {to_unstage} is staged. Unstage it, then abort again. The file \
             on disk stays as it is."
        ),
        (_, 0) if naming == Naming::All => format!(
            "Git can't abort while {to_unstage} are staged. Unstage them, then abort again. The \
             files on disk stay as they are."
        ),
        (count, 0) => format!(
            "Git can't abort while {to_unstage} are staged. Unstage these {count} files, then \
             abort again. On disk they stay as they are."
        ),
        (0, 1) => format!(
            "Git can't abort while {to_move} is in the way. Move it somewhere else, then abort \
             again."
        ),
        (0, _) if naming == Naming::All => format!(
            "Git can't abort while {to_move} are in the way. Move them somewhere else, then abort \
             again."
        ),
        (0, 2) => format!(
            "Git can't abort while {to_move} are in the way. Move both somewhere else, then abort \
             again."
        ),
        (0, count) => format!(
            "Git can't abort while {to_move} are in the way. Move all {count} somewhere else, then \
             abort again."
        ),
        _ => format!(
            "Git can't abort yet. Unstage {to_unstage}, move {to_move} somewhere else, then abort \
             again."
        ),
    }
}

/// `name` as it is, or escaped where a control character could end the line. A backslash is
/// escaped as well, or a name that holds one could look like an escaped one.
fn on_one_line(name: &str) -> String {
    match name.contains(|c: char| c.is_control() || c == '\\') {
        true => name.escape_debug().to_string(),
        false => name.to_string(),
    }
}
