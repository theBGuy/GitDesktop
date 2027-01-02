//! What sits at a path, at a revision or in the working tree, without following a link.
//!
//! The two arms may differ, and both are right. Below a submodule a revision has nothing, since
//! this repository's tree ends there, while the working tree has the files on disk; below a plain
//! file neither has anything. A tree tells letter case apart where the disk may not, and a link
//! checked out with `core.symlinks` off is a link at the revision and a plain file on disk.

use crate::error::{AppError, AppResult};
use crate::git::compare::refused_backslash_name;
use crate::git::diff::{is_repo_relative, worktree_entry, WorktreeEntry};
use crate::git::history::unborn_head;
use crate::git::ops::{discard_rel_path, discard_shown, linked_component};
use crate::git::pathspec::literal;
use crate::git::runner::{run_git, run_git_raw, run_git_raw_env, GitOutput, DEFAULT_TIMEOUT};

/// A committed link's target is a blob of any size; one over this isn't read.
const LINK_TARGET_MAX_BYTES: u64 = 4_096;

const OUTSIDE: &str = "it isn't a path inside this repository";
const BACKSLASH: &str = "Git on Windows reads a backslash as a folder separator";
const NOT_REGULAR: &str = "it isn't a regular file";
const NOT_TEXT: &str = "its name isn't valid text, so this file can't be opened here";

/// What a tree entry or a working-tree path is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PathKind {
    File,
    Link,
    Submodule,
    Folder,
    /// A folder above the path is a link, so what is there is not this repository's to say.
    BehindLink,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathAtRev {
    pub kind: PathKind,
    /// A link's target as stored; `None` when it isn't valid text, when a committed one is over
    /// [`LINK_TARGET_MAX_BYTES`], and for every other kind.
    pub target: Option<String>,
}

fn only(kind: PathKind) -> PathAtRev {
    PathAtRev { kind, target: None }
}

fn refusal(raw: &str, reason: &str) -> AppError {
    AppError::InvalidArgument(format!("Can't look up {}: {reason}.", discard_shown(raw)))
}

/// What sits at `file_path` at `rev`, or in the working tree when `rev` is `None`. A `None`
/// answer means that nothing does; every failure to find out is an error.
#[tauri::command]
pub async fn git_path_at_rev(
    repo_path: String,
    rev: Option<String>,
    file_path: String,
) -> AppResult<Option<PathAtRev>> {
    let found = match rev {
        Some(rev) => {
            if rev.is_empty() || rev.starts_with('-') {
                return Err(AppError::InvalidArgument(format!("invalid rev: {rev}")));
            }
            at_rev(&repo_path, &rev, tree_path(&file_path)?).await?
        }
        None => in_worktree(repo_path, file_path.clone()).await?,
    };
    // A name that isn't UTF-8 reaches the page with this in place of its bytes, so not finding
    // it doesn't say that nothing is there.
    if found.is_none() && file_path.contains(char::REPLACEMENT_CHARACTER) {
        return Err(refusal(&file_path, NOT_TEXT));
    }
    Ok(found)
}

/// Runs a git command whose last argument is a [`literal`] pathspec. The user's environment can
/// have either switch on: the first would make `:(literal)` part of the name, which then is
/// nowhere, and the second makes `ls-tree` refuse the pathspec.
async fn git_by_path(repo: &str, args: &[&str]) -> AppResult<GitOutput> {
    let env = [("GIT_LITERAL_PATHSPECS", "0"), ("GIT_ICASE_PATHSPECS", "0")];
    run_git_raw_env(Some(repo), args, &env, DEFAULT_TIMEOUT).await
}

/// `raw` as a tree spells it. Git would normalize an empty, `.` or `..` segment into another
/// path. A name that Windows can't check out is still a legal tree entry, so nothing else is
/// refused but a backslash, which git there reads as `/` in a pathspec.
fn tree_path(raw: &str) -> AppResult<&str> {
    let path = raw.strip_suffix('/').unwrap_or(raw);
    if path.contains('\0') || path.split('/').any(|seg| matches!(seg, "" | "." | "..")) {
        return Err(refusal(raw, OUTSIDE));
    }
    if refused_backslash_name(path, cfg!(windows)).is_some() {
        return Err(refusal(raw, BACKSLASH));
    }
    Ok(path)
}

/// One tree entry: its mode and object id.
struct TreeEntry {
    mode: String,
    id: String,
}

fn unreadable_mode() -> AppError {
    AppError::Command("Git returned an unreadable file mode.".into())
}

impl TreeEntry {
    fn kind(&self) -> AppResult<PathKind> {
        match self.mode.as_str() {
            "120000" => Ok(PathKind::Link),
            "160000" => Ok(PathKind::Submodule),
            "040000" => Ok(PathKind::Folder),
            mode if mode.len() == 6
                && mode.starts_with("100")
                && mode.bytes().all(|b| b.is_ascii_digit()) =>
            {
                Ok(PathKind::File)
            }
            _ => Err(unreadable_mode()),
        }
    }
}

/// The facts before the TAB of the NUL-ended record whose name is `path`, byte for byte.
fn record_of<'a>(stdout: &'a [u8], path: &str) -> Option<&'a [u8]> {
    stdout.split(|&b| b == 0).find_map(|record| {
        let tab = record.iter().position(|&b| b == b'\t')?;
        (&record[tab + 1..] == path.as_bytes()).then(|| &record[..tab])
    })
}

enum Listed {
    Entry(TreeEntry),
    NoEntry,
    Failed(GitOutput),
}

/// `path`'s own entry in the tree of `rev`, read from the root wherever `repo` stands in it.
/// Never `-l`: in a partial clone that fetches the blob.
async fn tree_entry(repo: &str, rev: &str, path: &str) -> AppResult<Listed> {
    let args = ["ls-tree", "-z", "--full-tree", rev, "--", &literal(path)];
    let out = git_by_path(repo, &args).await?;
    if out.code != 0 {
        return Ok(Listed::Failed(out));
    }
    let Some(facts) = record_of(&out.stdout, path) else {
        return Ok(Listed::NoEntry);
    };
    let facts = String::from_utf8_lossy(facts);
    let mut fields = facts.split(' ');
    let (Some(mode), Some(_), Some(id)) = (fields.next(), fields.next(), fields.next()) else {
        return Err(unreadable_mode());
    };
    Ok(Listed::Entry(TreeEntry {
        mode: mode.to_string(),
        id: id.to_string(),
    }))
}

async fn at_rev(repo: &str, rev: &str, path: &str) -> AppResult<Option<PathAtRev>> {
    match tree_entry(repo, rev, path).await? {
        Listed::Entry(entry) => {
            let kind = entry.kind()?;
            let target = match kind {
                PathKind::Link => link_target(repo, &entry.id).await?,
                _ => None,
            };
            return Ok(Some(PathAtRev { kind, target }));
        }
        Listed::Failed(out) => return nothing_or_failure(repo, rev, out).await,
        Listed::NoEntry => {}
    }
    // One folder at a time: asked for together, git would list every sibling of each.
    let mut above = path;
    while let Some((parent, _)) = above.rsplit_once('/') {
        match tree_entry(repo, rev, parent).await? {
            Listed::Entry(entry) => {
                return Ok((entry.kind()? == PathKind::Link).then(|| only(PathKind::BehindLink)))
            }
            Listed::Failed(out) => return nothing_or_failure(repo, rev, out).await,
            Listed::NoEntry => above = parent,
        }
    }
    Ok(None)
}

/// Read by the id the listing gave, so the kind and the target are of one moment even when the
/// revision is a branch name.
async fn link_target(repo: &str, id: &str) -> AppResult<Option<String>> {
    let size = run_git(Some(repo), &["cat-file", "-s", id], DEFAULT_TIMEOUT).await?;
    let size = size
        .stdout_lossy()
        .trim()
        .parse::<u64>()
        .map_err(|_| AppError::Command("Git returned an unreadable file size.".into()))?;
    if size > LINK_TARGET_MAX_BYTES {
        return Ok(None);
    }
    let blob = run_git(Some(repo), &["cat-file", "blob", id], DEFAULT_TIMEOUT).await?;
    Ok(String::from_utf8(blob.stdout).ok())
}

/// `rev` without its last `~N` or `^N`.
fn without_last_step(rev: &str) -> Option<&str> {
    rev.trim_end_matches(|c: char| c.is_ascii_digit())
        .strip_suffix(['~', '^'])
        .filter(|prefix| !prefix.is_empty())
}

async fn rev_parse(repo: &str, rev: &str) -> AppResult<GitOutput> {
    let args = ["rev-parse", "--verify", "--quiet", rev];
    run_git_raw(Some(repo), &args, DEFAULT_TIMEOUT).await
}

/// What a failed listing means. Nothing is there only when the revision itself is known not to
/// exist: HEAD before the first commit, or an ancestor past the first commit. `ls-tree` doesn't
/// say which, so git is asked whether the revision resolves.
async fn nothing_or_failure(
    repo: &str,
    rev: &str,
    listing: GitOutput,
) -> AppResult<Option<PathAtRev>> {
    let failed = |listing: GitOutput| listing.exit_verdict().map(|_| None);
    let resolved = rev_parse(repo, rev).await?;
    // Git exits 1 for a revision that doesn't exist, and otherwise when it couldn't find out, as
    // over a corrupt parent. Over a missing one it exits 1 too, and only says so.
    let unread = resolved.stderr.lines().any(|line| {
        line.to_ascii_lowercase()
            .starts_with("error: could not read ")
    });
    if resolved.code != 1 || unread {
        return failed(listing);
    }
    let mut base = rev;
    while let Some(prefix) = without_last_step(base) {
        base = prefix;
    }
    if matches!(base, "HEAD" | "@") && unborn_head(repo).await? {
        return Ok(None);
    }
    // The longest prefix, never the bare base: one step over a missing parent resolves to an id
    // that isn't here, which only `^{commit}` finds out.
    let mut rest = rev;
    while let Some(prefix) = without_last_step(rest) {
        if rev_parse(repo, prefix).await?.code == 0 {
            let commit = rev_parse(repo, &format!("{prefix}^{{commit}}")).await?;
            return if commit.code == 0 {
                Ok(None)
            } else {
                failed(listing)
            };
        }
        rest = prefix;
    }
    failed(listing)
}

/// What the disk says of a path; a folder still needs git's index to tell a submodule apart.
enum OnDisk {
    Known(Option<PathAtRev>),
    Directory,
}

async fn in_worktree(repo: String, raw: String) -> AppResult<Option<PathAtRev>> {
    if !is_repo_relative(&raw) {
        return Err(refusal(&raw, OUTSIDE));
    }
    let mut rel = discard_rel_path(&raw).map_err(|why| refusal(&raw, why))?;
    // An lstat of `link/` would follow the link.
    if rel.ends_with('/') {
        rel.pop();
    }
    let on_disk = {
        let (repo, rel) = (repo.clone(), rel.clone());
        tokio::task::spawn_blocking(move || on_disk(&repo, &raw, &rel))
            .await
            .map_err(|e| AppError::Command(e.to_string()))??
    };
    match on_disk {
        OnDisk::Known(answer) => Ok(answer),
        OnDisk::Directory => {
            let args = ["ls-files", "--stage", "-z", "--", &literal(&rel)];
            let out = git_by_path(&repo, &args).await?.exit_verdict()?;
            let submodule =
                record_of(&out.stdout, &rel).is_some_and(|facts| facts.starts_with(b"160000 "));
            Ok(Some(only(if submodule {
                PathKind::Submodule
            } else {
                PathKind::Folder
            })))
        }
    }
}

fn on_disk(repo: &str, raw: &str, rel: &str) -> AppResult<OnDisk> {
    let known = |kind| Ok(OnDisk::Known(Some(only(kind))));
    let path = std::path::Path::new(repo).join(rel);
    #[cfg(windows)]
    let Some(path) = crate::fsops::verbatim_path(&path) else {
        return Err(refusal(raw, crate::git::diff::NO_VERBATIM_FORM));
    };
    if linked_component(repo, rel, false)? {
        return known(PathKind::BehindLink);
    }
    match worktree_entry(repo, rel)? {
        WorktreeEntry::Regular { .. } => known(PathKind::File),
        // Only the link itself is read: what it names can be anywhere, a network share included.
        WorktreeEntry::Linked => Ok(OnDisk::Known(Some(PathAtRev {
            kind: PathKind::Link,
            target: std::fs::read_link(&path)?
                .into_os_string()
                .into_string()
                .ok(),
        }))),
        WorktreeEntry::NotRegular if std::fs::symlink_metadata(&path)?.is_dir() => {
            Ok(OnDisk::Directory)
        }
        WorktreeEntry::NotRegular => Err(refusal(raw, NOT_REGULAR)),
        // Windows reports an unplugged drive as "not found" too.
        WorktreeEntry::Absent if std::fs::metadata(repo)?.is_dir() => Ok(OnDisk::Known(None)),
        WorktreeEntry::Absent => {
            Err(std::io::Error::from(std::io::ErrorKind::NotADirectory).into())
        }
        #[cfg(windows)]
        WorktreeEntry::NoVerbatim => Err(refusal(raw, crate::git::diff::NO_VERBATIM_FORM)),
    }
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::diff::git_file_base64;
    use crate::git::runner::{run_git_raw_input_bytes, TEST_GIT_HANG_GUARD};

    /// An object id that no test repository holds.
    const GONE: &str = "1111111111111111111111111111111111111111";

    async fn git(repo: &str, args: &[&str]) -> String {
        let out = run_git(Some(repo), args, TEST_GIT_HANG_GUARD).await;
        out.unwrap_or_else(|e| panic!("git {args:?}: {e:?}"))
            .stdout_lossy()
            .trim()
            .to_string()
    }

    async fn git_fed(repo: &str, args: &[&str], input: &[u8]) -> String {
        run_git_raw_input_bytes(Some(repo), args, Some(input), TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .exit_verdict()
            .unwrap_or_else(|e| panic!("git {args:?}: {e:?}"))
            .stdout_lossy()
            .trim()
            .to_string()
    }

    /// A repository before its first commit.
    async fn new_repo() -> (tempfile::TempDir, String) {
        let tmp = tempfile::Builder::new()
            .prefix("gd-path-at-rev-")
            .tempdir()
            .unwrap();
        let repo = tmp.path().to_str().unwrap().to_string();
        for args in [
            ["init", "-q", "-b", "main"].as_slice(),
            &["config", "user.email", "t@t.local"],
            &["config", "user.name", "T"],
            &["config", "core.autocrlf", "false"],
        ] {
            git(&repo, args).await;
        }
        (tmp, repo)
    }

    async fn blob(repo: &str, bytes: &[u8]) -> String {
        git_fed(repo, &["hash-object", "-w", "--stdin"], bytes).await
    }

    /// A tree built in the object database, since the index on Windows refuses some of these
    /// names. An object it lists may be missing.
    async fn tree(repo: &str, rows: &[(&str, &str, &str)]) -> String {
        let mut input = Vec::new();
        for (mode, id, name) in rows {
            let kind = match *mode {
                "040000" => "tree",
                "160000" => "commit",
                _ => "blob",
            };
            input.extend(format!("{mode} {kind} {id}\t{name}\0").as_bytes());
        }
        git_fed(repo, &["mktree", "-z", "--missing"], &input).await
    }

    async fn commit(repo: &str, tree: &str) -> String {
        git(repo, &["commit-tree", tree, "-m", "c"]).await
    }

    /// A commit written as it stands, so its tree or its parent can be missing.
    async fn raw_commit(repo: &str, tree: &str, parent: Option<&str>) -> String {
        let parent = parent.map_or(String::new(), |id| format!("parent {id}\n"));
        let who = "T <t@t.local> 1700000000 +0000";
        let text = format!("tree {tree}\n{parent}author {who}\ncommitter {who}\n\nc\n");
        let args = ["hash-object", "-t", "commit", "-w", "--stdin"];
        git_fed(repo, &args, text.as_bytes()).await
    }

    async fn look(repo: &str, rev: Option<&str>, path: &str) -> AppResult<Option<PathAtRev>> {
        git_path_at_rev(repo.into(), rev.map(String::from), path.into()).await
    }

    /// The kind that a lookup answers, which must not fail.
    async fn kind(repo: &str, rev: Option<&str>, path: &str) -> Option<PathKind> {
        let got = look(repo, rev, path).await;
        let got = got.unwrap_or_else(|e| panic!("{rev:?} {path}: {e:?}"));
        if let Some(PathAtRev { kind, target }) = &got {
            assert!(
                *kind == PathKind::Link || target.is_none(),
                "{path}: {got:?}"
            );
        }
        got.map(|found| found.kind)
    }

    async fn bytes_at(repo: &str, rev: &str, path: &str) -> AppResult<bool> {
        git_file_base64(repo.into(), Some(rev.into()), path.into(), Some(true))
            .await
            .map(|got| got.is_some())
    }

    fn refused(got: AppResult<Option<PathAtRev>>) -> String {
        match got {
            Err(AppError::InvalidArgument(message)) => message,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    /// Makes a file link, or answers false where Windows withholds the privilege.
    fn file_link(target: &str, link: &std::path::Path) -> bool {
        #[cfg(windows)]
        if let Err(e) = std::os::windows::fs::symlink_file(target, link) {
            // ERROR_PRIVILEGE_NOT_HELD
            assert_eq!(e.raw_os_error(), Some(1314), "{e}");
            eprintln!("skipped: no privilege to make a file link");
            return false;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        true
    }

    #[tokio::test]
    async fn every_kind_of_tree_entry_is_named() {
        let (_tmp, repo) = new_repo().await;
        let text = blob(&repo, b"x\n").await;
        let target = blob(&repo, b"../some where/a.txt").await;
        let not_text = blob(&repo, b"caf\xe9").await;
        let at_cap = blob(&repo, &[b'a'; 4_096]).await;
        let over_cap = blob(&repo, &[b'a'; 4_097]).await;
        let inner = tree(&repo, &[("100644", &text, "deep.txt")]).await;
        let folder = [("100644", &*text, "in.txt"), ("120000", &target, "link")];
        let folder = tree(&repo, &folder).await;
        let root = tree(
            &repo,
            &[
                ("100644", &text, "plain.txt"),
                ("100755", &text, "run.sh"),
                ("120000", &target, "link"),
                ("120000", &not_text, "odd-link"),
                ("120000", &at_cap, "cap-link"),
                ("120000", &over_cap, "long-link"),
                ("160000", GONE, "sub"),
                ("040000", &folder, "folder"),
                ("040000", &inner, "other"),
            ],
        )
        .await;
        let rev = commit(&repo, &root).await;
        for (path, want) in [
            ("plain.txt", Some(PathKind::File)),
            ("run.sh", Some(PathKind::File)),
            ("sub", Some(PathKind::Submodule)),
            ("sub/", Some(PathKind::Submodule)),
            ("folder", Some(PathKind::Folder)),
            ("folder/", Some(PathKind::Folder)),
            ("folder/in.txt", Some(PathKind::File)),
            ("folder/link", Some(PathKind::Link)),
            ("link/a.txt", Some(PathKind::BehindLink)),
            ("link/b/a.txt", Some(PathKind::BehindLink)),
            ("folder/link/b/a.txt", Some(PathKind::BehindLink)),
            ("plain.txt/b", None),
            ("sub/a.txt", None),
            ("folder/gone.txt", None),
            ("gone/gone/gone.txt", None),
            ("gone.txt", None),
            ("PLAIN.txt", None),
        ] {
            assert_eq!(kind(&repo, Some(&rev), path).await, want, "{path}");
        }
        let long = "a".repeat(4_096);
        for (path, want) in [
            ("link", Some("../some where/a.txt")),
            ("link/", Some("../some where/a.txt")),
            ("odd-link", None),
            ("cap-link", Some(&*long)),
            ("long-link", None),
        ] {
            let got = look(&repo, Some(&rev), path).await.unwrap().unwrap();
            assert_eq!(got.kind, PathKind::Link, "{path}");
            assert_eq!(got.target.as_deref(), want, "{path}");
        }
    }

    /// Each name is a link beside a plain sibling that a glob, an option or a pathspec's own
    /// syntax would have matched in its place.
    #[tokio::test]
    async fn a_name_is_looked_up_as_it_is_spelled() {
        let (_tmp, repo) = new_repo().await;
        let text = blob(&repo, b"x\n").await;
        let names = [
            ("[a]", "a"),
            ("s*.txt", "sx.txt"),
            ("-d", "d"),
            ("--", "-"),
            (":colon.txt", "colon.txt"),
            (":(top)x", "x"),
            ("\u{e9}.txt", "e.txt"),
            ("a name", "name"),
        ];
        let mut rows = Vec::new();
        for (name, sibling) in names {
            rows.extend([("120000", &*text, name), ("100644", &*text, sibling)]);
        }
        let with_both = commit(&repo, &tree(&repo, &rows).await).await;
        rows.retain(|(mode, ..)| *mode == "100644");
        let siblings = commit(&repo, &tree(&repo, &rows).await).await;
        for (name, sibling) in names {
            let link = Some(PathKind::Link);
            assert_eq!(kind(&repo, Some(&with_both), name).await, link, "{name}");
            let file = Some(PathKind::File);
            assert_eq!(
                kind(&repo, Some(&with_both), sibling).await,
                file,
                "{sibling}"
            );
            assert_eq!(kind(&repo, Some(&siblings), name).await, None, "{name}");
        }
    }

    #[tokio::test]
    async fn a_backslash_in_a_committed_name_is_refused_only_on_windows() {
        let (_tmp, repo) = new_repo().await;
        let text = blob(&repo, b"x\n").await;
        let folder = tree(&repo, &[("120000", &text, "slash.txt")]).await;
        let rows = [
            ("100644", &*text, r"back\slash.txt"),
            ("040000", &*folder, "back"),
        ];
        let rev = commit(&repo, &tree(&repo, &rows).await).await;
        let got = look(&repo, Some(&rev), r"back\slash.txt").await;
        if cfg!(windows) {
            assert_eq!(
                refused(got),
                r"Can't look up back\slash.txt: Git on Windows reads a backslash as a folder separator."
            );
        } else {
            assert_eq!(got.unwrap(), Some(only(PathKind::File)));
        }
        let link = Some(PathKind::Link);
        assert_eq!(kind(&repo, Some(&rev), "back/slash.txt").await, link);
    }

    #[tokio::test]
    async fn a_path_or_revision_that_names_nothing_here_is_refused_unasked() {
        // No repository: a check that came after a git call would answer in git's words.
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().to_str().unwrap();
        for path in [
            "", "/", "/a", "a\0b", "a//b", "a//", "./a", "a/./b", "..", "a/../b",
        ] {
            let message = refused(look(repo, Some("HEAD"), path).await);
            assert!(
                message.ends_with(": it isn't a path inside this repository."),
                "{path:?}: {message}"
            );
        }
        for rev in ["", "-p", "--all"] {
            let message = refused(look(repo, Some(rev), "a").await);
            assert_eq!(message, format!("invalid rev: {rev}"));
        }
        for path in ["", "/a", "a//b", "a//", "../x", "a/../b", ".git/config"] {
            let message = refused(look(repo, None, path).await);
            assert!(message.starts_with("Can't look up "), "{path:?}: {message}");
            let bytes = git_file_base64(repo.into(), None, path.into(), None).await;
            assert!(
                matches!(bytes, Err(AppError::InvalidArgument(_))),
                "{path:?}: {bytes:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_revisions_path_is_read_from_the_root_of_the_tree() {
        let (tmp, repo) = new_repo().await;
        std::fs::create_dir_all(tmp.path().join("in/deep")).unwrap();
        std::fs::write(tmp.path().join("in/a.txt"), "a").unwrap();
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-qm", "c"]).await;
        let below = tmp.path().join("in").to_str().unwrap().to_string();
        let head = Some("HEAD");
        assert_eq!(kind(&below, head, "in/a.txt").await, Some(PathKind::File));
        assert_eq!(kind(&below, head, "a.txt").await, None);
        // The disk is read from the folder itself, as the bytes are.
        assert_eq!(kind(&below, None, "a.txt").await, Some(PathKind::File));
    }

    /// Whether each failed listing means "nothing there" or a failure, beside what the byte
    /// read answers: `None` and an error in both, but for the differences listed last.
    #[tokio::test]
    async fn a_failed_listing_is_told_apart_as_the_byte_read_does() {
        let (_tmp, unborn) = new_repo().await;
        for rev in ["HEAD", "@", "HEAD~1", "@^2~"] {
            assert_eq!(kind(&unborn, Some(rev), "a.txt").await, None, "{rev}");
            assert!(!bytes_at(&unborn, rev, "a.txt").await.unwrap(), "{rev}");
        }
        let (_tmp, repo) = new_repo().await;
        let text = blob(&repo, b"x\n").await;
        let folder = tree(&repo, &[("100644", &text, "in.txt")]).await;
        let rows = [("100644", &*text, "a.txt"), ("040000", &*folder, "folder")];
        let files = tree(&repo, &rows).await;
        let root = commit(&repo, &files).await;
        let second = git(&repo, &["commit-tree", &files, "-p", &root, "-m", "d"]).await;
        git(&repo, &["update-ref", "refs/heads/main", &second]).await;
        git(&repo, &["branch", "dup", &root]).await;
        git(&repo, &["tag", "dup", &root]).await;
        git(&repo, &["tag", "blob-tag", &text]).await;
        for rev in ["HEAD", "main", &second, "main^", "main~1", &root] {
            for (path, want, bytes) in [
                ("a.txt", Some(PathKind::File), true),
                ("folder", Some(PathKind::Folder), false),
                ("gone.txt", None, false),
            ] {
                assert_eq!(kind(&repo, Some(rev), path).await, want, "{rev}:{path}");
                let got = bytes_at(&repo, rev, path).await.unwrap();
                assert_eq!(got, bytes, "{rev}:{path}");
            }
        }
        let past_the_root = [
            format!("{root}^"),
            format!("{root}~3"),
            format!("{root}^^^"),
            "main~2".into(),
            "main^2".into(),
            "dup^".into(),
            "dup~1".into(),
        ];
        for rev in &past_the_root {
            for path in ["a.txt", "folder", "gone.txt"] {
                assert_eq!(kind(&repo, Some(rev), path).await, None, "{rev}:{path}");
                assert!(!bytes_at(&repo, rev, path).await.unwrap(), "{rev}:{path}");
            }
        }
        for rev in ["nosuch", "nosuch^", "nosuch~2", "HEAD@{99}"] {
            for path in ["a.txt", "folder", "gone.txt"] {
                let got = look(&repo, Some(rev), path).await;
                assert!(matches!(got, Err(AppError::Git { .. })), "{rev}: {got:?}");
                let bytes = bytes_at(&repo, rev, path).await;
                assert!(bytes.is_err(), "{rev}:{path}: {bytes:?}");
            }
        }
        // The index is no tree, though the byte read has it.
        let got = look(&repo, Some(":0"), "a.txt").await;
        assert!(matches!(got, Err(AppError::Git { .. })), "{got:?}");

        // An object is missing or is no tree: an error here, "absent" to the byte read.
        let no_tree = raw_commit(&repo, GONE, None).await;
        let no_parent = raw_commit(&repo, &files, Some(GONE)).await;
        assert_eq!(
            kind(&repo, Some(&no_parent), "a.txt").await,
            Some(PathKind::File)
        );
        for rev in [
            GONE.to_string(),
            no_tree,
            "blob-tag".into(),
            format!("{no_parent}^"),
            format!("{no_parent}~1"),
            format!("{no_parent}~2"),
            format!("{no_parent}^^"),
        ] {
            let got = look(&repo, Some(&rev), "a.txt").await;
            assert!(matches!(got, Err(AppError::Git { .. })), "{rev}: {got:?}");
            assert!(!bytes_at(&repo, &rev, "a.txt").await.unwrap(), "{rev}");
        }
    }

    /// A parent whose object is damaged proves nothing about the ancestors past it.
    #[tokio::test]
    async fn an_ancestor_past_a_corrupt_commit_is_an_error() {
        let (tmp, repo) = new_repo().await;
        let text = blob(&repo, b"x\n").await;
        let files = tree(&repo, &[("100644", &text, "a.txt")]).await;
        let root = raw_commit(&repo, &files, None).await;
        let parent = raw_commit(&repo, &files, Some(&root)).await;
        let child = raw_commit(&repo, &files, Some(&parent)).await;
        let tip = raw_commit(&repo, &files, Some(&child)).await;
        let object = tmp.path().join(".git/objects").join(&parent[..2]);
        let object = object.join(&parent[2..]);
        // Git writes it read-only.
        let mut permissions = std::fs::metadata(&object).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        std::fs::set_permissions(&object, permissions).unwrap();
        std::fs::write(&object, "garbage").unwrap();
        for rev in [
            parent.clone(),
            format!("{parent}^"),
            format!("{child}^"),
            format!("{child}~2"),
            format!("{child}^^"),
            format!("{child}~3"),
            format!("{tip}~3"),
            format!("{tip}^^^"),
        ] {
            let got = look(&repo, Some(&rev), "a.txt").await;
            assert!(matches!(got, Err(AppError::Git { .. })), "{rev}: {got:?}");
        }
        let past_the_root = format!("{root}~2");
        assert_eq!(kind(&repo, Some(&past_the_root), "a.txt").await, None);
    }

    /// The runner sets these after everything it inherits, so what git sees is what counts.
    #[tokio::test]
    async fn a_users_pathspec_switches_are_off_for_a_lookup() {
        let (_tmp, repo) = new_repo().await;
        let show = r#"alias.show-it=!printf %s-%s "$GIT_LITERAL_PATHSPECS" "$GIT_ICASE_PATHSPECS""#;
        let shown = git_by_path(&repo, &["-c", show, "show-it"]).await;
        assert_eq!(shown.unwrap().stdout_lossy(), "0-0");
    }

    #[tokio::test]
    async fn a_name_that_is_not_text_is_refused_and_never_called_absent() {
        let (_tmp, repo) = new_repo().await;
        let text = blob(&repo, b"x\n").await;
        let row = [format!("100644 blob {text}\t").as_bytes(), b"caf\xe9.txt\0"].concat();
        let root = git_fed(&repo, &["mktree", "-z"], &row).await;
        let rev = commit(&repo, &root).await;
        // As the page has it from a listing.
        let shown = String::from_utf8_lossy(b"caf\xe9.txt").into_owned();
        for rev in [Some(&*rev), None] {
            let message = refused(look(&repo, rev, &shown).await);
            assert_eq!(
                message,
                format!(
                    "Can't look up {shown}: its name isn't valid text, so this file can't be opened here."
                )
            );
        }
        // A name that has the character of its own is found.
        let root = tree(&repo, &[("100644", &text, &shown)]).await;
        let rev = commit(&repo, &root).await;
        let file = Some(PathKind::File);
        assert_eq!(kind(&repo, Some(&rev), &shown).await, file);
    }

    #[test]
    fn an_answer_reaches_the_page_in_the_contracts_words() {
        for (kind, word) in [
            (PathKind::File, "file"),
            (PathKind::Link, "link"),
            (PathKind::Submodule, "submodule"),
            (PathKind::Folder, "folder"),
            (PathKind::BehindLink, "behindLink"),
        ] {
            let sent = serde_json::to_value(only(kind)).unwrap();
            assert_eq!(sent, serde_json::json!({ "kind": word, "target": null }));
        }
        let link = PathAtRev {
            kind: PathKind::Link,
            target: Some("../b.txt".into()),
        };
        let sent = serde_json::to_value(link).unwrap();
        let want = serde_json::json!({ "kind": "link", "target": "../b.txt" });
        assert_eq!(sent, want);
        let nothing = serde_json::to_value(None::<PathAtRev>).unwrap();
        assert_eq!(nothing, serde_json::Value::Null);
    }

    #[tokio::test]
    async fn an_unreadable_folder_or_no_repository_is_an_error() {
        let (_tmp, repo) = new_repo().await;
        let rev = commit(&repo, &tree(&repo, &[("040000", GONE, "lost")]).await).await;
        let lost = Some(PathKind::Folder);
        assert_eq!(kind(&repo, Some(&rev), "lost").await, lost);
        let got = look(&repo, Some(&rev), "lost/a.txt").await;
        assert!(matches!(got, Err(AppError::Git { .. })), "{got:?}");
        let target = tree(&repo, &[("120000", GONE, "link")]).await;
        let rev = commit(&repo, &target).await;
        let got = look(&repo, Some(&rev), "link").await;
        assert!(matches!(got, Err(AppError::Git { .. })), "{got:?}");

        let plain = tempfile::tempdir().unwrap();
        for rev in ["HEAD", "main", GONE] {
            let got = look(plain.path().to_str().unwrap(), Some(rev), "a").await;
            assert!(matches!(got, Err(AppError::Git { .. })), "{rev}: {got:?}");
        }
    }

    #[tokio::test]
    async fn the_working_tree_is_read_from_the_disk() {
        let (tmp, repo) = new_repo().await;
        let dir = tmp.path();
        for folder in ["folder", "empty-sub", "nested"] {
            std::fs::create_dir(dir.join(folder)).unwrap();
        }
        std::fs::write(dir.join("plain.txt"), "x").unwrap();
        std::fs::write(dir.join("folder/in.txt"), "x").unwrap();
        let inner = dir.join("sub").to_str().unwrap().to_string();
        std::fs::create_dir_all(dir.join("sub/inside")).unwrap();
        std::fs::write(dir.join("sub/inside/b.txt"), "x").unwrap();
        for nested in [&inner, dir.join("nested").to_str().unwrap()] {
            git(nested, &["init", "-q"]).await;
        }
        for name in ["sub", "empty-sub"] {
            let entry = format!("160000,{GONE},{name}");
            git(&repo, &["update-index", "--add", "--cacheinfo", &entry]).await;
        }
        let disk_ignores_case = dir.join("PLAIN.txt").exists();
        for (path, want) in [
            ("plain.txt", Some(PathKind::File)),
            ("folder", Some(PathKind::Folder)),
            ("folder/", Some(PathKind::Folder)),
            ("folder/in.txt", Some(PathKind::File)),
            ("sub", Some(PathKind::Submodule)),
            ("sub/", Some(PathKind::Submodule)),
            ("empty-sub", Some(PathKind::Submodule)),
            ("sub/inside", Some(PathKind::Folder)),
            ("sub/inside/b.txt", Some(PathKind::File)),
            ("nested", Some(PathKind::Folder)),
            ("gone.txt", None),
            ("gone/gone.txt", None),
            ("plain.txt/b", None),
            ("PLAIN.txt", disk_ignores_case.then_some(PathKind::File)),
        ] {
            assert_eq!(kind(&repo, None, path).await, want, "{path}");
        }
        if cfg!(windows) {
            assert!(disk_ignores_case);
            let file = Some(PathKind::File);
            assert_eq!(kind(&repo, None, r"folder\in.txt").await, file);
        }
        // A folder whose name is a pattern stays itself beside the submodule it would match.
        std::fs::create_dir(dir.join("[s]ub")).unwrap();
        assert_eq!(kind(&repo, None, "[s]ub").await, Some(PathKind::Folder));

        let away = dir.join("away").to_str().unwrap().to_string();
        let got = look(&away, None, "a.txt").await;
        assert!(matches!(got, Err(AppError::Io(_))), "{got:?}");
        let got = look(dir.join("plain.txt").to_str().unwrap(), None, "a.txt").await;
        assert!(matches!(got, Err(AppError::Io(_))), "{got:?}");
    }

    #[tokio::test]
    async fn a_file_link_on_disk_is_named_and_never_followed() {
        let (tmp, repo) = new_repo().await;
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("a.txt"), "secret").unwrap();
        let there = outside.path().join("a.txt").to_str().unwrap().to_string();
        for (name, target) in [("out", &*there), ("dangling", "gone.txt")] {
            if !file_link(target, &tmp.path().join(name)) {
                return;
            }
            let got = look(&repo, None, name).await.unwrap().unwrap();
            assert_eq!(got.kind, PathKind::Link, "{name}");
            assert_eq!(got.target.as_deref(), Some(target), "{name}");
        }
    }

    /// A folder link needs no privilege: a junction on Windows, a symlink elsewhere.
    #[tokio::test]
    async fn a_folder_link_on_disk_hides_what_is_behind_it() {
        let (tmp, repo) = new_repo().await;
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir(outside.path().join("b")).unwrap();
        std::fs::write(outside.path().join("b/a.txt"), "secret").unwrap();
        let link = tmp.path().join("link");
        #[cfg(windows)]
        crate::test_junction::make_junction(&link, outside.path());
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        for path in ["link", "link/"] {
            let got = look(&repo, None, path).await.unwrap().unwrap();
            assert_eq!(got.kind, PathKind::Link, "{path}");
            let name = outside.path().file_name().unwrap().to_str().unwrap();
            let target = got.target.unwrap();
            assert!(target.ends_with(name), "{path}: {target}");
        }
        for path in ["link/b", "link/b/a.txt", "link/gone.txt"] {
            let behind = Some(PathKind::BehindLink);
            assert_eq!(kind(&repo, None, path).await, behind, "{path}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_pipe_is_refused() {
        let (tmp, repo) = new_repo().await;
        let made = std::process::Command::new("mkfifo")
            .arg(tmp.path().join("pipe"))
            .status();
        assert!(made.is_ok_and(|status| status.success()), "mkfifo");
        assert_eq!(
            refused(look(&repo, None, "pipe").await),
            "Can't look up pipe: it isn't a regular file."
        );
    }
}
