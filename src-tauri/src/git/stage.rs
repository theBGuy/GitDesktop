use std::collections::HashSet;

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::pathspec::{literal, outermost};
use crate::git::runner::{
    blames_index_lock, run_git, run_git_mutating, run_git_raw, DEFAULT_TIMEOUT,
};
use crate::state::AppState;

/// Keep each git invocation comfortably under the Windows ~32K command-line
/// limit when staging/unstaging many files at once.
const PATHS_PER_BATCH: usize = 100;

/// Those of `paths` that git has a conflict recorded for, as [`literal`] paths.
async fn conflicted(repo_path: &str, paths: &[&str]) -> AppResult<HashSet<String>> {
    let mut args = vec!["ls-files", "-u", "-z", "--"];
    args.extend(paths);
    let out = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    // `<mode> <object> <stage>`, a tab and the name. What lies below a path is listed too.
    Ok(out
        .stdout_lossy()
        .split('\0')
        .filter_map(|entry| entry.split_once('\t'))
        .map(|(_, name)| literal(name))
        .filter(|path| paths.contains(&path.as_str()))
        .collect())
}

/// Runs `command` over `paths` in batches. A batch that git refuses runs once more without the
/// paths that [`outermost`] leaves out of the whole list, never before, and keeps each of those
/// that is a conflict: the upper path alone can leave it open without an error.
async fn run_in_batches(
    state: &AppState,
    repo_path: &str,
    command: &[&str],
    paths: &[String],
) -> AppResult<()> {
    let mut upper: Option<HashSet<&str>> = None;
    for batch in paths.chunks(PATHS_PER_BATCH) {
        let mut args = command.to_vec();
        args.extend(batch.iter().map(String::as_str));
        let refused = match run_git_mutating(state, repo_path, &args, DEFAULT_TIMEOUT).await {
            Ok(_) => continue,
            Err(refused) => refused,
        };
        // Another program's lock says nothing about the paths.
        if !matches!(&refused, AppError::Git { stderr, .. } if !blames_index_lock(stderr)) {
            return Err(refused);
        }
        let upper = upper.get_or_insert_with(|| outermost(paths).into_iter().collect());
        let covered: Vec<&str> = batch
            .iter()
            .map(String::as_str)
            .filter(|path| !upper.contains(path))
            .collect();
        if covered.is_empty() {
            return Err(refused);
        }
        // Asked at each refused batch, since an earlier one can have cleared a conflict.
        let Ok(conflicts) = conflicted(repo_path, &covered).await else {
            return Err(refused);
        };
        let mut args = command.to_vec();
        args.extend(
            batch
                .iter()
                .map(String::as_str)
                .filter(|path| upper.contains(path) || conflicts.contains(*path)),
        );
        if args.len() == command.len() + batch.len() {
            return Err(refused);
        }
        // With none left, the upper paths are in other batches.
        if args.len() > command.len() {
            run_git_mutating(state, repo_path, &args, DEFAULT_TIMEOUT).await?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn git_stage(
    state: State<'_, AppState>,
    repo_path: String,
    paths: Vec<String>,
) -> AppResult<()> {
    git_stage_core(&state, repo_path, paths).await
}

pub(crate) async fn git_stage_core(
    state: &AppState,
    repo_path: String,
    paths: Vec<String>,
) -> AppResult<()> {
    run_in_batches(state, &repo_path, &["add", "--"], &paths).await
}

#[tauri::command]
pub async fn git_unstage(
    state: State<'_, AppState>,
    repo_path: String,
    paths: Vec<String>,
) -> AppResult<()> {
    git_unstage_core(&state, repo_path, paths).await
}

pub(crate) async fn git_unstage_core(
    state: &AppState,
    repo_path: String,
    paths: Vec<String>,
) -> AppResult<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let head_exists = run_git_raw(
        Some(&repo_path),
        &["rev-parse", "--verify", "--quiet", "HEAD"],
        DEFAULT_TIMEOUT,
    )
    .await?
    .code
        == 0;

    let command = if head_exists {
        // Never `reset -q`: it refreshes the whole index. A file staged by hunks then gains a
        // file time there, and a later abort drops its edit without a word.
        vec!["restore", "--staged", "--"]
    } else {
        // No HEAD to restore from (empty repo): drop from the index instead.
        vec!["rm", "--cached", "-r", "--quiet", "--"]
    };
    run_in_batches(state, &repo_path, &command, &paths).await
}

#[cfg(test)]
pub(crate) mod tests {
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::git::runner::{run_git_input, GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD};

    async fn git(repo: &str, args: &[&str]) -> String {
        let out = run_git(Some(repo), args, TEST_GIT_HANG_GUARD).await;
        out.unwrap().stdout_lossy()
    }

    pub(crate) fn write(repo: &str, file: &str, text: &str) {
        let path = Path::new(repo).join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// Every file of the working tree with its bytes.
    pub(crate) fn files(repo: &str) -> BTreeMap<String, Vec<u8>> {
        let root = Path::new(repo);
        let (mut found, mut folders) = (BTreeMap::new(), vec![root.to_path_buf()]);
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                let name = path.strip_prefix(root).unwrap().to_string_lossy();
                let name = name.replace(std::path::MAIN_SEPARATOR, "/");
                if name == ".git" {
                    continue;
                }
                if path.is_dir() {
                    folders.push(path);
                } else {
                    found.insert(name, std::fs::read(&path).unwrap());
                }
            }
        }
        found
    }

    pub(crate) async fn status(repo: &str) -> String {
        git(repo, &["status", "--porcelain", "-uall"]).await
    }

    async fn empty_repository() -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-file-folder-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main"]).await;
        for (key, value) in [
            ("user.name", "t"),
            ("user.email", "t@t"),
            ("core.autocrlf", "false"),
        ] {
            git(&repo, &["config", key, value]).await;
        }
        (dir, repo)
    }

    /// One commit with the files `gone`, `dir/x.txt` and `other.txt`.
    pub(crate) async fn repository() -> (tempfile::TempDir, String) {
        let (dir, repo) = empty_repository().await;
        write(&repo, "gone", "old gone\n");
        write(&repo, "dir/x.txt", "old x\n");
        write(&repo, "other.txt", "1\n2\n3\n4\n5\n6\n7\n8\n9\n");
        git(&repo, &["add", "."]).await;
        git(&repo, &["commit", "-qm", "base"]).await;
        (dir, repo)
    }

    /// Replaces the file `gone` with a folder that holds the file `new`.
    pub(crate) fn file_to_folder(repo: &str, new: &str) {
        std::fs::remove_file(Path::new(repo).join("gone")).unwrap();
        write(repo, new, "brand new\n");
    }

    /// Replaces the folder `dir` with a file.
    pub(crate) fn folder_to_file(repo: &str) {
        std::fs::remove_dir_all(Path::new(repo).join("dir")).unwrap();
        write(repo, "dir", "now a file\n");
    }

    pub(crate) fn picked(paths: &[&str]) -> Vec<String> {
        paths.iter().map(|path| literal(path)).collect()
    }

    /// As many new files as fill a batch together with one more path.
    fn fillers(repo: &str) -> Vec<String> {
        let names: Vec<String> = (1..PATHS_PER_BATCH).map(|n| format!("m{n:03}")).collect();
        for name in &names {
            write(repo, name, &format!("{name}\n"));
        }
        names
    }

    /// `first` and `between` fill one batch, and `last` starts the second.
    fn over_two_batches(first: &str, between: &[String], last: &str) -> Vec<String> {
        let mut paths = picked(&[first]);
        paths.extend(between.iter().map(|name| literal(name)));
        assert_eq!(paths.len(), PATHS_PER_BATCH);
        paths.push(literal(last));
        paths
    }

    fn rows(code: &str, names: &[String]) -> String {
        names
            .iter()
            .map(|name| format!("{code} {name}\n"))
            .collect()
    }

    /// Unstages `paths`; no file on disk may change.
    async fn assert_unstaged(repo: &str, paths: Vec<String>, before: &str, after: &str) {
        assert_eq!(status(repo).await, before);
        let disk = files(repo);
        let done = git_unstage_core(&AppState::default(), repo.to_string(), paths.clone()).await;
        assert!(done.is_ok(), "{done:?}");
        assert_eq!(status(repo).await, after, "{paths:?}");
        assert_eq!(files(repo), disk);
    }

    /// Stages `paths`; no file on disk may change.
    async fn assert_staged(repo: &str, paths: Vec<String>, before: &str, after: &str) {
        assert_eq!(status(repo).await, before);
        let disk = files(repo);
        let done = git_stage_core(&AppState::default(), repo.to_string(), paths).await;
        assert!(done.is_ok(), "{done:?}");
        assert_eq!(status(repo).await, after);
        assert_eq!(files(repo), disk);
    }

    #[tokio::test]
    async fn unstages_a_file_that_became_a_folder() {
        for paths in [["gone", "gone/new.txt"], ["gone/new.txt", "gone"]] {
            let (_dir, repo) = repository().await;
            file_to_folder(&repo, "gone/new.txt");
            git(&repo, &["add", "-A"]).await;
            let before = "D  gone\nA  gone/new.txt\n";
            let after = " D gone\n?? gone/new.txt\n";
            assert_unstaged(&repo, picked(&paths), before, after).await;
        }
    }

    #[tokio::test]
    async fn unstages_a_file_that_became_a_folder_of_several_files() {
        let (_dir, repo) = repository().await;
        file_to_folder(&repo, "gone/a/b.txt");
        write(&repo, "gone/second.txt", "second\n");
        git(&repo, &["add", "-A"]).await;
        let paths = picked(&["gone", "gone/a/b.txt", "gone/second.txt"]);
        let before = "D  gone\nA  gone/a/b.txt\nA  gone/second.txt\n";
        let after = " D gone\n?? gone/a/b.txt\n?? gone/second.txt\n";
        assert_unstaged(&repo, paths, before, after).await;
    }

    /// One row in the list, whose two names the page sends with the new one first.
    #[tokio::test]
    async fn unstages_a_rename_into_a_folder_of_its_own_name() {
        let (_dir, repo) = repository().await;
        file_to_folder(&repo, "gone/new.txt");
        write(&repo, "gone/new.txt", "old gone\n");
        git(&repo, &["add", "-A"]).await;
        let before = "R  gone -> gone/new.txt\n";
        let after = " D gone\n?? gone/new.txt\n";
        assert_unstaged(&repo, picked(&["gone/new.txt", "gone"]), before, after).await;
    }

    #[tokio::test]
    async fn unstages_a_folder_that_became_a_file() {
        for paths in [["dir", "dir/x.txt"], ["dir/x.txt", "dir"]] {
            let (_dir, repo) = repository().await;
            folder_to_file(&repo);
            git(&repo, &["add", "-A"]).await;
            let before = "A  dir\nD  dir/x.txt\n";
            let after = " D dir/x.txt\n?? dir\n";
            assert_unstaged(&repo, picked(&paths), before, after).await;
        }
    }

    #[tokio::test]
    async fn unstages_a_pair_split_over_two_batches() {
        let (_dir, repo) = repository().await;
        file_to_folder(&repo, "gone/new.txt");
        let more = fillers(&repo);
        git(&repo, &["add", "-A"]).await;
        let paths = over_two_batches("gone", &more, "gone/new.txt");
        let before = format!("D  gone\nA  gone/new.txt\n{}", rows("A ", &more));
        let after = format!(" D gone\n?? gone/new.txt\n{}", rows("??", &more));
        assert_unstaged(&repo, paths, &before, &after).await;
    }

    #[tokio::test]
    async fn unstages_a_pair_beside_a_conflict() {
        let (dir, repo) = repository().await;
        git(&repo, &["switch", "-qc", "side"]).await;
        write(&repo, "other.txt", "theirs\n");
        git(&repo, &["commit", "-qam", "theirs"]).await;
        git(&repo, &["switch", "-q", "main"]).await;
        write(&repo, "other.txt", "ours\n");
        git(&repo, &["commit", "-qam", "ours"]).await;
        let merge = run_git_raw(Some(&repo), &["merge", "side"], TEST_GIT_HANG_GUARD).await;
        assert_eq!(merge.unwrap().code, 1);
        file_to_folder(&repo, "gone/new.txt");
        git(&repo, &["add", "-A", "--", "gone"]).await;

        let unmerged = git(&repo, &["ls-files", "--unmerged"]).await;
        assert_eq!(unmerged.lines().count(), 3);
        let before = "D  gone\nA  gone/new.txt\nUU other.txt\n";
        let after = " D gone\nUU other.txt\n?? gone/new.txt\n";
        assert_unstaged(&repo, picked(&["gone", "gone/new.txt"]), before, after).await;
        assert_eq!(git(&repo, &["ls-files", "--unmerged"]).await, unmerged);
        assert!(dir.path().join(".git/MERGE_HEAD").exists());
    }

    /// With a file time in the index, a later abort takes the file for unchanged and drops its
    /// edit.
    #[tokio::test]
    async fn unstage_gives_a_file_staged_by_hunks_no_file_time() {
        let (_dir, repo) = repository().await;
        write(&repo, "other.txt", "one\n2\n3\n4\n5\n6\n7\n8\n9\n");
        let patch = git(&repo, &["diff", "--", "other.txt"]).await;
        let args = ["apply", "--cached", "-"];
        let applied = run_git_input(Some(&repo), &args, Some(&patch), TEST_GIT_HANG_GUARD).await;
        applied.unwrap();
        folder_to_file(&repo);
        git(&repo, &["add", "-A", "--", "dir"]).await;

        let listing = ["ls-files", "--debug", "--", "other.txt"];
        let entry = git(&repo, &listing).await;
        assert!(entry.contains(" mtime: 0:0\n"), "{entry}");
        let paths = picked(&["dir", "dir/x.txt"]);
        let disk = files(&repo);
        let done = git_unstage_core(&AppState::default(), repo.clone(), paths).await;
        assert!(done.is_ok(), "{done:?}");
        // Read ahead of the status, which refreshes the index itself.
        assert_eq!(git(&repo, &listing).await, entry);
        let after = " D dir/x.txt\nM  other.txt\n?? dir\n";
        assert_eq!(status(&repo).await, after);
        assert_eq!(files(&repo), disk);
    }

    #[tokio::test]
    async fn unstages_a_folder_and_a_file_in_it_before_the_first_commit() {
        let (_dir, repo) = empty_repository().await;
        write(&repo, "a/b.txt", "b\n");
        let more = fillers(&repo);
        git(&repo, &["add", "-A"]).await;
        let paths = over_two_batches("a", &more, "a/b.txt");
        let before = format!("A  a/b.txt\n{}", rows("A ", &more));
        let after = format!("?? a/b.txt\n{}", rows("??", &more));
        assert_unstaged(&repo, paths, &before, &after).await;
    }

    /// Git keeps two entries here whatever the disk folds, so neither name covers the other.
    #[tokio::test]
    async fn unstages_both_of_two_names_that_differ_in_letter_case() {
        for paths in [["Gone", "gone/new.txt"], ["gone/new.txt", "Gone"]] {
            let (_dir, repo) = empty_repository().await;
            write(&repo, "Gone", "old gone\n");
            git(&repo, &["add", "."]).await;
            git(&repo, &["commit", "-qm", "base"]).await;
            std::fs::remove_file(Path::new(&repo).join("Gone")).unwrap();
            git(&repo, &["add", "-A"]).await;
            write(&repo, "gone/new.txt", "brand new\n");
            git(&repo, &["add", "-A"]).await;
            let before = "D  Gone\nA  gone/new.txt\n";
            let after = " D Gone\n?? gone/new.txt\n";
            assert_unstaged(&repo, picked(&paths), before, after).await;
        }
    }

    #[tokio::test]
    async fn stages_a_folder_that_became_a_file_over_two_batches() {
        let (_dir, repo) = repository().await;
        folder_to_file(&repo);
        let more = fillers(&repo);
        let paths = over_two_batches("dir", &more, "dir/x.txt");
        let before = format!(" D dir/x.txt\n?? dir\n{}", rows("??", &more));
        let after = format!("A  dir\nD  dir/x.txt\n{}", rows("A ", &more));
        assert_staged(&repo, paths, &before, &after).await;
    }

    /// A merge that stopped since one side made `dir` a file and the other moved `dir/x.txt` away.
    /// `git add` of `dir` alone exits 0 here and leaves the conflict of `dir/x.txt`. Both sides
    /// have `sub/y.txt`.
    async fn merge_with_a_conflict_that_both_sides_deleted() -> (tempfile::TempDir, String) {
        let (dir, repo) = repository().await;
        write(&repo, "sub/y.txt", "old y\n");
        git(&repo, &["add", "."]).await;
        git(&repo, &["commit", "-qm", "another folder"]).await;
        git(&repo, &["switch", "-qc", "side"]).await;
        git(&repo, &["mv", "dir/x.txt", "moved.txt"]).await;
        git(&repo, &["commit", "-qm", "to another name"]).await;
        git(&repo, &["switch", "-q", "main"]).await;
        folder_to_file(&repo);
        write(&repo, "dir", "old x\n");
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-qm", "to a file"]).await;
        let merge = run_git_raw(Some(&repo), &["merge", "side"], TEST_GIT_HANG_GUARD).await;
        assert_eq!(merge.unwrap().code, 1);
        (dir, repo)
    }

    /// No conflict is left, and git commits the merge.
    async fn assert_merge_commits(repo: &str) {
        assert_eq!(git(repo, &["ls-files", "--unmerged"]).await, "");
        git(repo, &["commit", "-qm", "merged"]).await;
        assert_eq!(status(repo).await, "");
    }

    #[tokio::test]
    async fn stages_a_conflict_that_both_sides_deleted_under_what_is_a_file_now() {
        let (_dir, repo) = merge_with_a_conflict_that_both_sides_deleted().await;
        let paths = picked(&["dir", "dir/x.txt", "moved.txt"]);
        let before = "AU dir\nDD dir/x.txt\nUA moved.txt\n";
        assert_staged(&repo, paths, before, "A  moved.txt\n").await;
        assert_merge_commits(&repo).await;
    }

    /// Git refuses the second batch over `sub/y.txt`, and only `dir/x.txt` in it clears the
    /// conflict.
    #[tokio::test]
    async fn stages_such_a_conflict_in_a_batch_that_git_refuses_over_another_pair() {
        let (_dir, repo) = merge_with_a_conflict_that_both_sides_deleted().await;
        std::fs::remove_dir_all(Path::new(&repo).join("sub")).unwrap();
        write(&repo, "sub", "now a file\n");
        let more = fillers(&repo);
        let mut between = more.clone();
        between[0] = "sub".to_string();
        let mut paths = over_two_batches("dir", &between, "dir/x.txt");
        paths.extend(picked(&["sub/y.txt", "moved.txt", &more[0]]));
        let before = format!(
            "AU dir\nDD dir/x.txt\nUA moved.txt\n D sub/y.txt\n{}?? sub\n",
            rows("??", &more)
        );
        let after = format!("{}A  moved.txt\nA  sub\nD  sub/y.txt\n", rows("A ", &more));
        assert_staged(&repo, paths, &before, &after).await;
        assert_merge_commits(&repo).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stages_such_a_conflict_beside_a_folder_that_became_a_symbolic_link() {
        let (dir, repo) = merge_with_a_conflict_that_both_sides_deleted().await;
        std::fs::remove_dir_all(dir.path().join("sub")).unwrap();
        std::os::unix::fs::symlink("other.txt", dir.path().join("sub")).unwrap();
        let paths = picked(&["dir", "dir/x.txt", "moved.txt", "sub", "sub/y.txt"]);
        let before = "AU dir\nDD dir/x.txt\nUA moved.txt\n D sub/y.txt\n?? sub\n";
        let after = "A  moved.txt\nA  sub\nD  sub/y.txt\n";
        assert_staged(&repo, paths, before, after).await;
        assert_merge_commits(&repo).await;
    }

    /// Git refuses the whole list over `gone/new.txt`, and says no word of the conflict when
    /// `dir` stands in for it.
    #[tokio::test]
    async fn unstaging_a_pair_and_a_conflict_under_a_picked_path_names_the_conflict() {
        let (_dir, repo) = merge_with_a_conflict_that_both_sides_deleted().await;
        write(&repo, "dir", "another text\n");
        git(&repo, &["add", "--", "dir"]).await;
        file_to_folder(&repo, "gone/new.txt");
        git(&repo, &["add", "-A", "--", "gone"]).await;
        let before = "M  dir\nDD dir/x.txt\nD  gone\nA  gone/new.txt\nUA moved.txt\n";
        assert_eq!(status(&repo).await, before);
        let paths = picked(&["dir", "dir/x.txt", "gone", "gone/new.txt"]);
        let done = git_unstage_core(&AppState::default(), repo.clone(), paths).await;
        let Err(AppError::Git { stderr, .. }) = done else {
            panic!("{done:?}");
        };
        assert_eq!(stderr, "error: path 'dir/x.txt' is unmerged");
        assert_eq!(status(&repo).await, before);
    }

    #[tokio::test]
    async fn unstaging_a_pair_and_a_name_that_is_nowhere_names_only_that_one() {
        let (_dir, repo) = repository().await;
        file_to_folder(&repo, "gone/new.txt");
        git(&repo, &["add", "-A"]).await;
        let before = status(&repo).await;
        let paths = picked(&["gone", "gone/new.txt", "nowhere"]);
        let done = git_unstage_core(&AppState::default(), repo.clone(), paths).await;
        let Err(AppError::Git { stderr, .. }) = done else {
            panic!("{done:?}");
        };
        let missing = "error: pathspec ':(literal)nowhere' did not match any file(s) known to git";
        assert_eq!(stderr, missing);
        assert_eq!(status(&repo).await, before);
    }

    /// Two runs: the whole list, and the runner's own second try over the lock.
    #[tokio::test]
    async fn a_locked_index_is_no_reason_to_leave_a_path_out() {
        let (dir, repo) = repository().await;
        file_to_folder(&repo, "gone/new.txt");
        git(&repo, &["add", "-A"]).await;
        std::fs::write(dir.path().join(".git/index.lock"), "").unwrap();
        let runs = Arc::new(Mutex::new(Vec::new()));
        let log = {
            let runs = runs.clone();
            Arc::new(move |args: &[&str]| {
                if args.contains(&"restore") {
                    runs.lock().unwrap().push(args.join(" "));
                }
            })
        };
        let state = AppState::default();
        let run = git_unstage_core(&state, repo, picked(&["gone", "gone/new.txt"]));
        let done = GIT_SPAWN_LOG.scope(log, run).await;
        assert!(done.is_err());
        let whole = "restore --staged -- :(literal)gone :(literal)gone/new.txt";
        assert_eq!(*runs.lock().unwrap(), [whole, whole]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stages_a_folder_that_became_a_symbolic_link() {
        let (dir, repo) = repository().await;
        std::fs::remove_dir_all(dir.path().join("dir")).unwrap();
        std::os::unix::fs::symlink("other.txt", dir.path().join("dir")).unwrap();
        let before = " D dir/x.txt\n?? dir\n";
        let after = "A  dir\nD  dir/x.txt\n";
        assert_staged(&repo, picked(&["dir", "dir/x.txt"]), before, after).await;
    }
}
