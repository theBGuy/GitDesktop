use super::*;
#[cfg(unix)]
use crate::git::abort_losses::refusal::disk_keys;
#[cfg(windows)]
use crate::git::abort_losses::refusal::look_as_git;
use crate::git::abort_losses::refusal::{advice_within, refused_over, what_stops, Stopping};

type Repo = (tempfile::TempDir, String);

fn stopping(staged: &[&str], in_the_way: &[&str]) -> Stopping {
    let set = |paths: &[&str]| paths.iter().map(|path| path.to_string()).collect();
    Stopping {
        staged: set(staged),
        in_the_way: set(in_the_way),
    }
}

/// Every file of the working tree, git's index and what each of its `*_HEAD` files says.
fn everything(repo: &str) -> Files {
    let git_dir = Path::new(repo).join(".git");
    let names = std::fs::read_dir(&git_dir).unwrap();
    let names = names.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned());
    let kept = names.filter(|name| name == "index" || name.ends_with("HEAD"));
    let read = |name: String| {
        let bytes = std::fs::read(git_dir.join(&name)).unwrap();
        (format!(".git/{name}"), bytes)
    };
    let mut found = files(repo);
    found.extend(kept.map(read));
    found
}

/// The names of the files that aren't the same in both.
fn differing(before: &Files, after: &Files) -> Vec<String> {
    let names: BTreeSet<&String> = before.keys().chain(after.keys()).collect();
    let differ = |name: &&String| before.get(*name) != after.get(*name);
    names.into_iter().filter(differ).cloned().collect()
}

/// The file at `place`, or each one under it, found as the disk finds names.
fn at(root: &str, place: &str) -> Files {
    let path = Path::new(root).join(place.trim_end_matches('/'));
    match path.is_dir() {
        true => files(&path.to_string_lossy()),
        false => Files::from([(String::new(), std::fs::read(&path).unwrap())]),
    }
}

async fn unstage_and_move(repo: &str, advice: &Stopping, aside: &str) {
    if !advice.staged.is_empty() {
        let specs = advice.staged.iter().map(|path| pathspec::literal(path));
        unstage(repo, &specs.collect::<Vec<_>>()).await;
    }
    for place in &advice.in_the_way {
        let place = place.trim_end_matches('/');
        let to = Path::new(aside).join(place);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::rename(Path::new(repo).join(place), to).unwrap();
    }
}

/// `advice` with one name left out, for each of its names.
fn all_but_one(advice: &Stopping) -> Vec<(String, Stopping)> {
    let copy = || Stopping {
        staged: advice.staged.clone(),
        in_the_way: advice.in_the_way.clone(),
    };
    let without = |name: &String| {
        let mut rest = copy();
        rest.staged.remove(name);
        rest.in_the_way.remove(name);
        (name.clone(), rest)
    };
    let names = advice.staged.iter().chain(&advice.in_the_way);
    names.map(without).collect()
}

/// The abort of `op` over what `make` leaves is refused and changes nothing. What stops it is
/// `expected`, each name is needed, and with all of them followed the abort works and every
/// named file is where the advice left it. Answers with the repository and the folder that the
/// files were moved to.
async fn assert_advice_ends_it(
    op: &str,
    make: impl AsyncFn() -> Repo,
    expected: Stopping,
) -> (Repo, tempfile::TempDir) {
    let (dir, repo) = make().await;
    let before = everything(&repo);
    let changed = || differing(&before, &everything(&repo));
    let nothing: [&str; 0] = [];
    let args = [op, "--abort"];
    let refused = run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD);
    let refused = refused.await.unwrap();
    assert_ne!(refused.code, 0, "{op}: git must refuse");
    assert_eq!(
        changed(),
        nothing,
        "{op}: the refused abort changed something"
    );
    let named = refused_over(&refused.stderr);
    let named = named.unwrap_or_else(|| panic!("{op}: another refusal: {}", refused.stderr));
    let found = what_stops(&repo, op, named.as_deref()).await.unwrap();
    assert_eq!(found, expected, "{op}: {}", refused.stderr);
    assert_eq!(changed(), nothing, "{op}: the read changed something");

    let state = AppState::default();
    let said = match op_abort(&state, &repo, op).await {
        Err(AppError::Git { stderr, .. }) => stderr,
        other => panic!("{op}: git must refuse, got {other:?}"),
    };
    let text = expected.text().unwrap() + &refused.full_failure_text();
    assert_eq!(said, text, "{op}");
    assert_eq!(
        changed(),
        nothing,
        "{op}: the second refusal changed something"
    );

    let aside = tempfile::tempdir().unwrap();
    let to = aside.path().to_string_lossy().into_owned();
    let read = |root: &str, places: &BTreeSet<String>| -> Vec<Files> {
        places.iter().map(|place| at(root, place)).collect()
    };
    let staged = read(&repo, &expected.staged);
    let moved = read(&repo, &expected.in_the_way);
    unstage_and_move(&repo, &expected, &to).await;
    let ended = op_abort(&state, &repo, op).await;
    assert!(ended.is_ok(), "{op}: refused again: {ended:?}");
    assert!(!crate::git::ops::op_state(&repo).await.unwrap().mid_op());
    assert_eq!(read(&repo, &expected.staged), staged, "{op}");
    assert_eq!(read(&to, &expected.in_the_way), moved, "{op}");

    let names = expected.staged.len() + expected.in_the_way.len();
    for (name, rest) in all_but_one(&expected).into_iter().filter(|_| names > 1) {
        let (_dir, again) = make().await;
        let aside = tempfile::tempdir().unwrap();
        unstage_and_move(&again, &rest, &aside.path().to_string_lossy()).await;
        let abort = run_git_raw(Some(&again), &args, TEST_GIT_HANG_GUARD);
        assert_ne!(abort.await.unwrap().code, 0, "{op}: {name} isn't needed");
    }
    ((dir, repo), aside)
}

/// Stages `file` and edits it again.
async fn stage_and_edit(repo: &str, file: &str) {
    write(repo, file, "mine\n");
    git(repo, &["add", "-f", "--", &pathspec::literal(file)]).await;
    write(repo, file, "mine, edited again\n");
}

/// [`stopped`] where `gone`, `out` and `dir/a` are deleted by the operation and come back with
/// its abort.
async fn stopped_without_gone(stop: Stop) -> Repo {
    if stop.op != "revert" {
        return stopped(stop).await;
    }
    // The commit that [`REVERT`] reverts adds them.
    let first = async |repo: &str| {
        git(repo, &["rm", "-q", "gone", "out", "dir/a"]).await;
        commit(repo, "without").await;
        for file in ["gone", "out", "dir/a"] {
            write(repo, file, "added\n");
        }
        write(repo, "x", "one\n");
        commit(repo, "with").await;
        write(repo, "x", "two\n");
        commit(repo, "after").await;
    };
    stopped_over(stop, first).await
}

/// The operations that go back to one commit without a rebase's reset.
const PLAIN: [Stop; 3] = [MERGE, PICK, REVERT];

#[tokio::test]
async fn unstages_every_file_that_was_staged_and_edited_again() {
    for stop in PLAIN {
        let make = async || {
            let (dir, repo) = stopped(stop).await;
            for file in ["two", "sub/three", "new.txt"] {
                stage_and_edit(&repo, file).await;
            }
            // Neither of these stops an abort.
            write(&repo, "again", "unstaged\n");
            write(&repo, "untracked.txt", "untracked\n");
            (dir, repo)
        };
        let expected = stopping(&["new.txt", "sub/three", "two"], &[]);
        assert_advice_ends_it(stop.op, make, expected).await;
    }
}

/// Git refuses over files with no file time in the index, though their text is the staged one. It
/// names one of the two.
#[tokio::test]
async fn unstages_every_file_staged_without_its_time() {
    for stop in PLAIN {
        let make = async || {
            let (dir, repo) = stopped(stop).await;
            for file in ["again", "two"] {
                write(&repo, file, lines(&[(3, "mine")]));
            }
            let patch = git(&repo, &["diff", "--", "again", "two"]).await;
            let args = ["apply", "--cached", "-"];
            let applied = run_git_raw_input(Some(&repo), &args, Some(&patch), TEST_GIT_HANG_GUARD);
            assert_eq!(applied.await.unwrap().code, 0);
            (dir, repo)
        };
        assert_advice_ends_it(stop.op, make, stopping(&["again", "two"], &[])).await;
    }
}

/// The app shows such a file as a change without an Unstage.
#[tokio::test]
async fn moves_a_file_that_is_only_marked_as_new() {
    for stop in PLAIN {
        for file in ["new.txt", "gone"] {
            let make = async || {
                let (dir, repo) = stopped_without_gone(stop).await;
                write(&repo, file, "mine\n");
                git(&repo, &["add", "-N", file]).await;
                (dir, repo)
            };
            assert_advice_ends_it(stop.op, make, stopping(&[], &[file])).await;
        }
    }
}

/// What a file that comes back finds in its place. Unstaging the deletion keeps the user's file,
/// but a rebase would write over it then.
#[tokio::test]
async fn names_every_untracked_file_where_the_abort_puts_one_back() {
    for stop in PLAIN {
        let make = async || {
            let (dir, repo) = stopped_without_gone(stop).await;
            write(&repo, "gone", "mine\n");
            write(&repo, "out", "mine\n");
            (dir, repo)
        };
        assert_advice_ends_it(stop.op, make, stopping(&["gone", "out"], &[])).await;
    }
    let make = async || {
        let (dir, repo) = stopped(REBASE).await;
        write(&repo, "cut", "mine\n");
        write(&repo, "cuts/a", "mine\n");
        (dir, repo)
    };
    assert_advice_ends_it("rebase", make, stopping(&[], &["cut", "cuts/a"])).await;
}

/// `gone` is a file in the commit that the abort goes back to.
#[tokio::test]
async fn moves_the_folder_where_the_abort_puts_a_file_back() {
    for is_staged in [true, false] {
        for stop in PLAIN {
            let make = async || {
                let (dir, repo) = stopped_without_gone(stop).await;
                stage_and_edit(&repo, "gone/new.txt").await;
                if !is_staged {
                    unstage(&repo, &["gone/new.txt".to_string()]).await;
                }
                (dir, repo)
            };
            assert_advice_ends_it(stop.op, make, stopping(&[], &["gone/"])).await;
        }
    }
    let make = async || {
        let (dir, repo) = stopped(REBASE).await;
        write(&repo, "cut/new.txt", "mine\n");
        (dir, repo)
    };
    assert_advice_ends_it("rebase", make, stopping(&[], &["cut/"])).await;
}

#[tokio::test]
async fn moves_the_file_where_the_abort_puts_a_folder_back() {
    for (stop, folder) in [(MERGE, "dir"), (REBASE, "cuts")] {
        let make = async || {
            let (dir, repo) = stopped(stop).await;
            write(&repo, folder, "mine\n");
            (dir, repo)
        };
        assert_advice_ends_it(stop.op, make, stopping(&[], &[folder])).await;
    }
    let make = async || {
        let (dir, repo) = stopped(MERGE).await;
        stage_and_edit(&repo, "dir").await;
        (dir, repo)
    };
    assert_advice_ends_it("merge", make, stopping(&[], &["dir"])).await;
}

/// The operation deleted `gone`, and the file there now stands on a folder that was staged.
#[tokio::test]
async fn moves_the_file_that_replaced_a_staged_folder_once() {
    for stop in PLAIN {
        let make = async || {
            let (dir, repo) = stopped_without_gone(stop).await;
            write(&repo, "gone/new.txt", "mine\n");
            git(&repo, &["add", "gone/new.txt"]).await;
            clear(&repo, "gone");
            write(&repo, "gone", "mine\n");
            (dir, repo)
        };
        assert_advice_ends_it(stop.op, make, stopping(&[], &["gone"])).await;
    }
}

/// The message names no order, so moving ahead of unstaging has to work as well.
#[tokio::test]
async fn ends_the_abort_with_the_moves_made_first() {
    for (stop, edited, expected) in [
        (
            MERGE,
            ["two", "gone/new.txt"],
            stopping(&["two"], &["gone/"]),
        ),
        (PICKS, ["two", "both"], stopping(&["two"], &["both"])),
    ] {
        let (_dir, repo) = stopped(stop).await;
        for file in edited {
            stage_and_edit(&repo, file).await;
        }
        let found = what_stops(&repo, stop.op, None).await.unwrap();
        assert_eq!(found, expected, "{stop:?}");
        let aside = tempfile::tempdir().unwrap();
        let to = aside.path().to_string_lossy().into_owned();
        let (staged, in_the_way) = (found.staged, found.in_the_way);
        for half in [
            Stopping {
                in_the_way,
                ..Stopping::default()
            },
            Stopping {
                staged,
                ..Stopping::default()
            },
        ] {
            unstage_and_move(&repo, &half, &to).await;
        }
        let ended = op_abort(&AppState::default(), &repo, stop.op).await;
        assert!(ended.is_ok(), "{stop:?}: {ended:?}");
        assert_eq!(files(&repo)["two"], b"mine, edited again\n");
        assert_eq!(files(&to)[edited[1]], b"mine, edited again\n");
    }
}

#[tokio::test]
async fn names_the_files_of_two_reasons_together() {
    let make = async || {
        let (dir, repo) = stopped(MERGE).await;
        stage_and_edit(&repo, "two").await;
        stage_and_edit(&repo, "gone/new.txt").await;
        (dir, repo)
    };
    assert_advice_ends_it("merge", make, stopping(&["two"], &["gone/"])).await;

    let make = async || {
        let (dir, repo) = stopped(PICK).await;
        stage_and_edit(&repo, "two").await;
        write(&repo, "gone", "mine\n");
        (dir, repo)
    };
    assert_advice_ends_it("cherry-pick", make, stopping(&["gone", "two"], &[])).await;
}

/// `both` came to `HEAD` with the first commit of the series, and the abort goes back ahead of
/// it. No commit of the series touched `two`.
#[tokio::test]
async fn unstages_only_what_the_series_left_alone() {
    for stop in [PICKS, REVERTS] {
        for (edited, staged, in_the_way) in [
            (&["two"][..], &["two"][..], &[][..]),
            (&["both"], &[], &["both"]),
            (&["both", "two"], &["two"], &["both"]),
        ] {
            let make = async || {
                let (dir, repo) = stopped(stop).await;
                for file in edited {
                    stage_and_edit(&repo, file).await;
                }
                (dir, repo)
            };
            assert_advice_ends_it(stop.op, make, stopping(staged, in_the_way)).await;
        }
    }
}

#[tokio::test]
async fn moves_the_folder_where_the_conflicted_file_was() {
    for stop in [MERGE, REBASE] {
        let make = async || {
            let (dir, repo) = stopped(stop).await;
            clear(&repo, "x");
            write(&repo, "x/mine.txt", "mine\n");
            stage_and_edit(&repo, "x/new.txt").await;
            (dir, repo)
        };
        assert_advice_ends_it(stop.op, make, stopping(&[], &["x/"])).await;
    }
}

/// Git lists no repository that has the name of a file in the index, as `x` is.
#[tokio::test]
async fn moves_a_repository_in_the_way_with_its_commits() {
    for (stop, place) in [(REBASE, "x"), (MERGE, "gone")] {
        let make = async || {
            let (dir, repo) = stopped(stop).await;
            repository_at(&repo, place).await;
            (dir, repo)
        };
        let expected = stopping(&[], &[&format!("{place}/")]);
        let (_repo, aside) = assert_advice_ends_it(stop.op, make, expected).await;
        let moved = aside.path().join(place).to_string_lossy().into_owned();
        assert_eq!(git(&moved, &["log", "--format=%s"]).await, "mine\n");
    }
}

/// Whether the disk takes two letter cases for one name.
fn disk_folds_case() -> bool {
    disk_takes_for_one("probe", "PROBE")
}

fn disk_takes_for_one(name: &str, other: &str) -> bool {
    let disk = tempfile::tempdir().unwrap();
    std::fs::write(disk.path().join(name), "").unwrap();
    disk.path().join(other).exists()
}

/// The user's names differ from those that the abort puts back in letter case only. Git names
/// `two` or the other file, never both.
#[tokio::test]
async fn takes_two_letter_cases_for_one_name_to_move() {
    if !disk_folds_case() {
        return;
    }
    for (edited, untracked, moved) in [
        ("Gone/new.txt", None, "Gone/"),
        ("Gone/new.txt", Some("Gone/beside.txt"), "Gone/"),
        ("DIR", None, "DIR"),
        ("GONE", None, "GONE"),
    ] {
        for others in [&[][..], &["again", "two"]] {
            let make = async || {
                let (dir, repo) = stopped(MERGE).await;
                stage_and_edit(&repo, edited).await;
                for file in others {
                    stage_and_edit(&repo, file).await;
                }
                if let Some(file) = untracked {
                    write(&repo, file, "mine\n");
                }
                (dir, repo)
            };
            assert_advice_ends_it("merge", make, stopping(others, &[moved])).await;
        }
    }
}

/// Pairs of names that are two to git, and one to some disks: by a letter that isn't ASCII, by a
/// letter with two small forms, by an accent that is a character of its own, and by letter case
/// where git is told that it matters. The second of each is the user's. It sorts first, so the
/// advice has its spelling where git lists both.
const TWO_TO_GIT: [(&str, &str); 4] = [
    ("\u{e4}", "\u{c4}"),
    ("\u{3c3}", "\u{3c2}"),
    ("\u{e9}", "e\u{301}"),
    ("case", "CASE"),
];

/// [`MERGE`] where `deleted` was a file in `HEAD`, and `mine` is staged and edited again.
async fn stopped_without(deleted: &str, mine: &str) -> Repo {
    let first = async |repo: &str| {
        // Else git itself writes the accent in one way on macOS.
        git(repo, &["config", "core.precomposeunicode", "false"]).await;
        if deleted.is_ascii() {
            git(repo, &["config", "core.ignorecase", "false"]).await;
        }
        write(repo, deleted, "original\n");
        git(repo, &["add", "-f", deleted]).await;
        commit(repo, "with").await;
    };
    let (dir, repo) = stopped_over(MERGE, first).await;
    git(&repo, &["rm", "-q", deleted]).await;
    stage_and_edit(&repo, mine).await;
    (dir, repo)
}

/// With the user's file unstaged, the abort writes over it where git ignores it, and is refused
/// again where it doesn't.
#[tokio::test]
async fn moves_a_file_whose_name_only_the_disk_takes_for_another() {
    for (name, other) in TWO_TO_GIT {
        if !disk_takes_for_one(name, other) {
            continue;
        }
        for ending in ["txt", "log"] {
            let (deleted, mine) = (format!("{name}.{ending}"), format!("{other}.{ending}"));
            let make = async || stopped_without(&deleted, &mine).await;
            assert_advice_ends_it("merge", make, stopping(&[], &[&mine])).await;
        }
    }
}

/// With the ignored file in it unstaged, the abort deletes the folder.
#[tokio::test]
async fn moves_a_folder_whose_name_only_the_disk_takes_for_a_file() {
    for (name, folder) in TWO_TO_GIT {
        if !disk_takes_for_one(name, folder) {
            continue;
        }
        let make = async || stopped_without(name, &format!("{folder}/mine.log")).await;
        let expected = stopping(&[], &[&format!("{folder}/")]);
        assert_advice_ends_it("merge", make, expected).await;
    }
}

/// One file under two names, on a disk that takes no two spellings for one.
#[cfg(unix)]
#[tokio::test]
async fn moves_a_file_that_the_disk_has_under_a_second_name() {
    let make = async || {
        let (dir, repo) = stopped_without("second.log", "mine.log").await;
        let second = dir.path().join("second.log");
        std::fs::hard_link(dir.path().join("mine.log"), second).unwrap();
        (dir, repo)
    };
    assert_advice_ends_it("merge", make, stopping(&[], &["mine.log"])).await;
}

#[cfg(unix)]
#[tokio::test]
async fn gives_the_names_of_one_file_one_key_and_follows_no_link() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().to_string_lossy().into_owned();
    for file in ["real/a", "real/other"] {
        write(&repo, file, "mine\n");
    }
    std::fs::hard_link(dir.path().join("real/a"), dir.path().join("second")).unwrap();
    std::os::unix::fs::symlink("real", dir.path().join("link")).unwrap();
    let asked = ["real/a", "real/other", "second", "link/a", "gone/a"];
    let asked = asked.map(str::to_string).into();
    let on_disk = look_on_disk(&repo, asked).await.unwrap();
    let keys = disk_keys(&repo, &on_disk).await.unwrap();
    assert_eq!(keys["second"], keys["real/a"]);
    assert_ne!(keys["real/other"], keys["real/a"]);
    assert_ne!(keys["link"], keys["real"]);
    assert_eq!(keys.get("link/a"), None);
    assert_eq!((&*keys["gone/a"], &*keys["gone"]), ("gone/a", "gone"));
}

#[tokio::test]
async fn finds_a_file_whose_name_has_another_letter_case() {
    if !disk_folds_case() {
        return;
    }
    for (stop, written, expected) in [
        (MERGE, "GONE", stopping(&["gone"], &[])),
        (REBASE, "CUT", stopping(&[], &["cut"])),
        (REBASE, "CUT/new.txt", stopping(&[], &["cut/"])),
    ] {
        let make = async || {
            let (dir, repo) = stopped(stop).await;
            let folds = git(&repo, &["config", "--get", "core.ignorecase"]).await;
            assert_eq!(folds.trim(), "true");
            write(&repo, written, "mine\n");
            (dir, repo)
        };
        assert_advice_ends_it(stop.op, make, expected).await;
    }
}

#[tokio::test]
async fn finds_nothing_where_only_an_ignored_file_is_in_the_way() {
    for (stop, folder) in [(MERGE, "gone"), (REBASE, "cut")] {
        let (_dir, repo) = stopped(stop).await;
        write(&repo, &format!("{folder}/run.log"), "mine\n");
        let found = what_stops(&repo, stop.op, None).await.unwrap();
        assert_eq!(found, Stopping::default(), "{stop:?}");
        assert_eq!(found.text(), None);
        op_abort(&AppState::default(), &repo, stop.op)
            .await
            .unwrap();
    }
}

/// A folder with `file` in it, and `place` a junction to it.
#[cfg(windows)]
fn junction_at(repo: &str, place: &str, file: &str) -> tempfile::TempDir {
    let target = tempfile::tempdir().unwrap();
    write(&target.path().to_string_lossy(), file, "theirs\n");
    clear(repo, place);
    crate::test_junction::make_junction(&Path::new(repo).join(place), target.path());
    target
}

/// Git works through a junction as through a folder.
#[cfg(windows)]
#[tokio::test]
async fn leaves_what_a_junction_leads_to() {
    for (stop, place, file, expected) in [
        (MERGE, "new", "a.txt", stopping(&[], &["new/"])),
        (REBASE, "new", "a.txt", stopping(&[], &["new/"])),
        (MERGE, "dir", "a", stopping(&["dir/a"], &[])),
    ] {
        let targets = std::sync::Mutex::new(Vec::new());
        let make = async || {
            let (dir, repo) = stopped(stop).await;
            if place == "new" {
                write(&repo, place, "mine\n");
                git(&repo, &["add", place]).await;
            }
            targets
                .lock()
                .unwrap()
                .push(junction_at(&repo, place, file));
            (dir, repo)
        };
        let _dirs = assert_advice_ends_it(stop.op, make, expected).await;
        for target in targets.into_inner().unwrap() {
            assert_eq!(files(&target.path().to_string_lossy())[file], b"theirs\n");
        }
    }
}

/// The system still says that it is a link, and not which kind.
#[cfg(windows)]
#[tokio::test]
async fn cant_tell_which_kind_a_link_is_that_cant_be_opened() {
    let (dir, repo) = stopped(MERGE).await;
    let _target = junction_at(&repo, "gone", "new.txt");
    let link = dir.path().join("gone");
    let look = async || look_as_git(&repo, BTreeSet::from(["gone".to_string()])).await;
    assert!(look().await.unwrap()["gone"] == OnDisk::Folder);
    let denied = Denied(&link);
    let done = denied.icacls(&["/deny", "*S-1-1-0:(S)"]).unwrap();
    assert!(done.status.success(), "{done:?}");
    assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
    assert!(look().await.is_err(), "taken for a junction");
}

/// Where git would write to what a junction leads to, the app stops ahead of git and says so
/// itself. Git alone refuses there too, and the advice ends its abort.
#[cfg(windows)]
#[tokio::test]
async fn moves_a_junction_that_the_app_stops_over_first() {
    for (stop, place) in [(MERGE, "gone"), (REBASE, "cut")] {
        let (dir, repo) = stopped(stop).await;
        let target = junction_at(&repo, place, "new.txt");
        let before = everything(&repo);
        let args = [stop.op, "--abort"];
        let refused = run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD);
        let said = refused.await.unwrap().stderr;
        assert!(refused_over(&said).is_some(), "{stop:?}: {said}");
        let advice = what_stops(&repo, stop.op, None).await.unwrap();
        assert_eq!(advice, stopping(&[], &[&format!("{place}/")]), "{stop:?}");
        let state = AppState::default();
        let ahead = op_abort(&state, &repo, stop.op).await.unwrap_err();
        let lead = format!("Abort stopped: {place} is a link to ");
        assert!(ahead.to_string().contains(&lead), "{ahead}");
        assert!(everything(&repo) == before, "{stop:?}");

        let aside = tempfile::tempdir().unwrap();
        unstage_and_move(&repo, &advice, &aside.path().to_string_lossy()).await;
        op_abort(&state, &repo, stop.op).await.unwrap();
        assert!(dir.path().join(place).is_file());
        let kept = files(&target.path().to_string_lossy());
        assert_eq!(kept["new.txt"], b"theirs\n");
    }
}

/// The flag hides the edit from every read but git's own, which names the file.
#[tokio::test]
async fn unstages_the_file_that_only_git_names() {
    let make = async || {
        let (dir, repo) = stopped(MERGE).await;
        write(&repo, "two", "mine\n");
        git(&repo, &["add", "two"]).await;
        git(&repo, &["update-index", "--assume-unchanged", "two"]).await;
        write(&repo, "two", "mine, edited again\n");
        (dir, repo)
    };
    let (_dir, repo) = make().await;
    let unnamed = what_stops(&repo, "merge", None).await.unwrap();
    assert_eq!(unnamed, Stopping::default());
    let elsewhere = what_stops(&repo, "merge", Some("sub/three")).await.unwrap();
    assert_eq!(elsewhere, Stopping::default());
    assert_advice_ends_it("merge", make, stopping(&["two"], &[])).await;
}

/// The name holds a quote, the whole sentence, and a pattern that matches other files; only
/// git's own words lead to it. They count from the top, wherever git runs.
#[tokio::test]
async fn takes_the_whole_name_from_gits_sentence() {
    const NAME: &str = "sub/it's [a-z]' not uptodate. Cannot merge.é.txt";
    let make = async || {
        let (dir, repo) = stopped(MERGE).await;
        write(&repo, NAME, "mine\n");
        git(&repo, &["add", "sub"]).await;
        git(&repo, &["update-index", "--assume-unchanged", NAME]).await;
        write(&repo, NAME, "mine, edited again\n");
        (dir, repo)
    };
    let (_dir, repo) = make().await;
    let expected = stopping(&[NAME], &[]);
    let said = format!("error: Entry '{NAME}' not uptodate. Cannot merge.\nfatal: x");
    let from = format!("{repo}/sub");
    let advice = refusal_advice(&from, "merge", &said).await;
    assert_eq!(advice, expected.text());
    assert_advice_ends_it("merge", make, expected).await;
}

/// A pattern as a name is that one file: unstaging `two` as well would do no harm here, but it
/// isn't what stops the abort.
#[tokio::test]
async fn takes_a_pattern_for_the_one_file_of_that_name() {
    let make = async || {
        let (dir, repo) = stopped(MERGE).await;
        stage_and_edit(&repo, "[t]wo").await;
        write(&repo, "two", "staged\n");
        git(&repo, &["add", "two"]).await;
        (dir, repo)
    };
    assert_advice_ends_it("merge", make, stopping(&["[t]wo"], &[])).await;
}

#[tokio::test]
async fn gives_no_advice_for_another_failure_or_without_an_answer() {
    let (dir, repo) = stopped(PICKS).await;
    stage_and_edit(&repo, "two").await;
    let abort = async || {
        let abort = op_abort(&AppState::default(), &repo, "cherry-pick").await;
        let Err(AppError::Git { stderr, .. }) = abort else {
            panic!("git must refuse, got {abort:?}");
        };
        stderr
    };
    let advice = async |said: &str| refusal_advice(&repo, "cherry-pick", said).await;
    let expected = stopping(&["two"], &[]).text();
    assert!(abort().await.starts_with(expected.as_ref().unwrap()));

    let lock = dir.path().join(".git/index.lock");
    std::fs::write(&lock, "").unwrap();
    let locked = abort().await;
    assert!(locked.contains("index.lock"), "{locked}");
    assert!(!locked.contains("Git can't abort"), "{locked}");
    assert_eq!(advice(&locked).await, None);
    std::fs::remove_file(&lock).unwrap();

    const REFUSED: &str = "error: Entry 'two' not uptodate. Cannot merge.\n";
    assert_eq!(advice(REFUSED).await, expected);
    for another in [
        "",
        "fatal: There is no merge to abort (MERGE_HEAD missing).",
        "hint: error: Entry 'two' not uptodate. Cannot merge.",
        "error: Your local changes to the following files would be overwritten by reset:\n\ttwo\n",
    ] {
        assert_eq!(advice(another).await, None, "{another}");
    }
    // Where the abort would go back to can't be read.
    std::fs::write(dir.path().join(".git/sequencer/head"), "no commit\n").unwrap();
    assert_eq!(advice(REFUSED).await, None);
}

/// Git itself leaves such a folder out of its listing and names the other file alone.
#[cfg(unix)]
#[tokio::test]
async fn gives_no_advice_beside_a_folder_that_cant_be_listed() {
    use std::os::unix::fs::PermissionsExt;

    let (dir, repo) = stopped(MERGE).await;
    write(&repo, "gone/local", "mine\n");
    stage_and_edit(&repo, "again").await;
    let folder = dir.path().join("gone");
    let allow = |mode| {
        let mode = std::fs::Permissions::from_mode(mode);
        std::fs::set_permissions(&folder, mode).unwrap();
    };
    allow(0o111);
    if std::fs::read_dir(&folder).is_ok() {
        // Root lists it anyway.
        allow(0o755);
        return;
    }
    let abort = run_git_raw(Some(&repo), &["merge", "--abort"], TEST_GIT_HANG_GUARD);
    let said = abort.await.map(|out| out.stderr).unwrap_or_default();
    let unlisted = refusal_advice(&repo, "merge", &said).await;
    allow(0o755);
    assert!(refused_over(&said).is_some(), "{said}");
    assert_eq!(unlisted, None, "{said}");
    let listed = refusal_advice(&repo, "merge", &said).await;
    assert_eq!(listed, stopping(&["again"], &["gone/"]).text());
}

/// Every round of git makes the read wait at least once, and the runtime ends a wait only after
/// it fired the timers that are due. So a budget of zero is over ahead of any answer.
#[tokio::test]
async fn gives_no_advice_once_the_time_is_up() {
    let (_dir, repo) = stopped(MERGE).await;
    stage_and_edit(&repo, "two").await;
    let said = "error: Entry 'two' not uptodate. Cannot merge.\n";
    let within = async |budget| advice_within(&repo, "merge", said, budget).await;
    assert_eq!(within(Duration::ZERO).await, None);
    let expected = stopping(&["two"], &[]).text();
    assert_eq!(within(TEST_GIT_HANG_GUARD).await, expected);
}

#[test]
fn reads_each_of_gits_sentences() {
    let one = |name: &str| Some(Some(name.to_string()));
    for (said, expected) in [
        ("error: Entry 'a b' not uptodate. Cannot merge.\nfatal: x\n", one("a b")),
        (
            "warning: w\nerror: Untracked working tree file 'it's' would be overwritten by merge.",
            one("it's"),
        ),
        (
            "error: Updating 'a\nb' would lose untracked files in it\n",
            one("a\nb"),
        ),
        (
            "error: Entry 'a' not uptodate. Cannot merge.\nb' not uptodate. Cannot merge.\nfatal: x\n",
            one("a' not uptodate. Cannot merge.\nb"),
        ),
        (
            "error: The following untracked working tree files would be overwritten by reset:\n\ta\n",
            Some(None),
        ),
        (
            "error: Updating the following directories would lose untracked files in them:\n\ta\n",
            Some(None),
        ),
        ("error: Entry 'a' not uptodate. Cannot merge. No.", None),
        ("error: unable to write new index file", None),
    ] {
        assert_eq!(refused_over(said), expected, "{said}");
    }
}

#[test]
fn words_the_files_to_unstage() {
    let text = |names: &[&str]| stopping(names, &[]).text().unwrap();
    assert_eq!(
        text(&["a"]),
        "Git can't abort while a is staged. Unstage it, then abort again. The file on disk stays \
         as it is.\n"
    );
    assert_eq!(
        text(&["b", "a"]),
        "Git can't abort while a and b are staged. Unstage them, then abort again. The files on \
         disk stay as they are.\n"
    );
    assert_eq!(
        text(&["c", "b", "a"]),
        "Git can't abort while a, b and c are staged. Unstage them, then abort again. The files \
         on disk stay as they are.\n"
    );
    assert_eq!(
        text(&["d", "c", "b", "a"]),
        "Git can't abort while a and 3 other files are staged. Unstage these 4 files, then abort \
         again. On disk they stay as they are.\n\nUnstage:\n  a\n  b\n  c\n  d\n\n"
    );
}

#[test]
fn words_what_is_to_be_moved() {
    let text = |names: &[&str]| stopping(&[], names).text().unwrap();
    assert_eq!(
        text(&["a/"]),
        "Git can't abort while a/ is in the way. Move it somewhere else, then abort again.\n"
    );
    assert_eq!(
        text(&["b", "a/"]),
        "Git can't abort while a/ and b are in the way. Move them somewhere else, then abort \
         again.\n"
    );
    assert_eq!(
        text(&["c", "b", "a/"]),
        "Git can't abort while a/, b and c are in the way. Move them somewhere else, then abort \
         again.\n"
    );
    assert_eq!(
        text(&["d", "c", "b", "a/"]),
        "Git can't abort while a/ and 3 others are in the way. Move all 4 somewhere else, then \
         abort again.\n\nMove somewhere else:\n  a/\n  b\n  c\n  d\n\n"
    );
}

#[test]
fn words_both_kinds_together() {
    for (staged, moved, sentence) in [
        (&["a"][..], &["m/"][..], "Unstage a, move m/"),
        (&["a", "b"], &["m/"], "Unstage a and b, move m/"),
        (&["a"], &["m/", "n"], "Unstage a, move m/ and n"),
        (
            &["a", "b"],
            &["m/", "n"],
            "Unstage a and 1 other file, move m/ and 1 other",
        ),
        (
            &["a"],
            &["m/", "n", "o", "p"],
            "Unstage a, move m/ and 3 others",
        ),
        (
            &["a", "b", "c"],
            &["m/"],
            "Unstage a and 2 other files, move m/",
        ),
    ] {
        let lists = [staged.join("\n  "), moved.join("\n  ")];
        assert_eq!(
            stopping(staged, moved).text().unwrap(),
            format!(
                "Git can't abort yet. {sentence} somewhere else, then abort again.\n\n\
                 Unstage (the files on disk stay as they are):\n  {}\n\n\
                 Move somewhere else:\n  {}\n\n",
                lists[0], lists[1]
            )
        );
    }
}

/// A name of `length` characters, more of them in bytes.
fn long(name: &str, length: usize) -> String {
    format!("{name}{}", "é".repeat(length - name.len()))
}

#[test]
fn counts_the_files_in_a_sentence_that_a_toast_cant_show() {
    let text = |names: [&str; 3]| stopping(&names, &[]).text().unwrap();
    let fixed = text(["a", "b", "c"]).trim_end().chars().count() - 3;
    let (a, b) = (long("a", 40), long("b", 30));
    let fits = text([&a, &b, &long("c", 220 - fixed - 70)]);
    assert_eq!(fits.trim_end().chars().count(), 220);
    assert!(fits.starts_with(&format!("Git can't abort while {a}, {b} and c")));
    assert_eq!(fits.lines().count(), 1, "{fits}");

    let c = long("c", 221 - fixed - 70);
    assert_eq!(
        text([&a, &b, &c]),
        format!(
            "Git can't abort while {b} and 2 other files are staged. Unstage these 3 files, then \
             abort again. On disk they stay as they are.\n\nUnstage:\n  {a}\n  {b}\n  {c}\n\n"
        )
    );
}

#[test]
fn names_the_shortest_where_the_sentence_is_too_long() {
    let (a, b, c) = (long("a", 90), long("b", 80), long("c", 85));
    let (a, b, c) = (a.as_str(), b.as_str(), c.as_str());
    let all_at = |names: &[&str]| names.join("\n  ");
    let unstage = |names: &[&str]| format!("\n\nUnstage:\n  {}\n\n", all_at(names));
    let move_away = |names: &[&str]| format!("\n\nMove somewhere else:\n  {}\n\n", all_at(names));
    let sentence = format!(
        "Git can't abort while {b} and 1 other file are staged. Unstage these 2 files, then abort \
         again. On disk they stay as they are."
    );
    let text = stopping(&[a, b], &[]).text().unwrap();
    assert_eq!(text, sentence + &unstage(&[a, b]));
    for (moved, sentence) in [
        (
            vec![a, b],
            format!(
                "Git can't abort while {b} and 1 other are in the way. Move both somewhere else, \
                 then abort again."
            ),
        ),
        (
            vec![a, b, c],
            format!(
                "Git can't abort while {b} and 2 others are in the way. Move all 3 somewhere \
                 else, then abort again."
            ),
        ),
    ] {
        let text = stopping(&[], &moved).text().unwrap();
        assert_eq!(text, sentence + &move_away(&moved));
    }

    let (first, short) = (long("a", 130), "much/shorter.txt");
    for (names, named) in [
        // The first name is kept where it fits, though another one is shorter.
        ([a, "b", "c", "d"], a),
        ([first.as_str(), b, short, "n/and/a/longer.txt"], short),
        // Of two that are equally short, the first.
        (
            [first.as_str(), b, "n/same.txt", "o/same.txt"],
            "n/same.txt",
        ),
    ] {
        let text = stopping(&names, &[]).text().unwrap();
        let sentence = format!(
            "Git can't abort while {named} and 3 other files are staged. Unstage these 4 files, \
             then abort again. On disk they stay as they are."
        );
        assert_eq!(text, sentence + &unstage(&names));
    }
}

/// One name alone is never left out, however long it is.
#[test]
fn shortens_each_of_two_lists_by_itself() {
    let (a, b, m, n) = (long("a", 90), long("b", 80), long("m", 90), long("n", 80));
    let (a, b, m, n) = (a.as_str(), b.as_str(), m.as_str(), n.as_str());
    for (staged, moved, sentence) in [
        (
            &[a, b][..],
            &[m][..],
            format!("Unstage {b} and 1 other file, move {m}"),
        ),
        (&[a], &[m, n], format!("Unstage {a}, move {n} and 1 other")),
        (&[a], &[m], format!("Unstage {a}, move {m}")),
    ] {
        assert_eq!(
            stopping(staged, moved).text().unwrap(),
            format!(
                "Git can't abort yet. {sentence} somewhere else, then abort again.\n\n\
                 Unstage (the files on disk stay as they are):\n  {}\n\n\
                 Move somewhere else:\n  {}\n\n",
                staged.join("\n  "),
                moved.join("\n  ")
            )
        );
    }
    let alone = long("a", 300);
    for text in [
        stopping(&[&alone], &[]).text(),
        stopping(&[], &[&alone]).text(),
    ] {
        let text = text.unwrap();
        assert!(text.contains(&alone), "{text}");
        assert_eq!(text.lines().count(), 1, "{text}");
    }
}

#[test]
fn keeps_a_name_with_a_line_break_on_one_line() {
    let odd = ["a\nb\u{1b}", "é \"q\".txt"];
    assert_eq!(
        stopping(&odd, &[]).text().unwrap(),
        "Git can't abort while a\\nb\\u{1b} and é \"q\".txt are staged. Unstage them, then abort \
         again. The files on disk stay as they are.\n"
    );
    let text = stopping(&odd, &["m\n/"]).text().unwrap();
    assert!(
        text.contains("\n  a\\nb\\u{1b}\n  é \"q\".txt\n\n"),
        "{text}"
    );
    assert!(text.ends_with("else:\n  m\\n/\n\n"), "{text}");
}

#[test]
fn tells_a_line_break_in_a_name_from_a_backslash_and_an_n() {
    let text = |name: &str| stopping(&[name], &[]).text().unwrap();
    assert!(text("a\nb").contains(r"while a\nb is"));
    assert_ne!(text("a\nb"), text(r"a\nb"));
    assert!(text(r"a\nb").contains(r"while a\\nb is"));
}
