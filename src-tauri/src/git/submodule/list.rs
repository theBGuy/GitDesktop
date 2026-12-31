use super::*;

/// The repo's submodules, joining `git submodule status` to `.gitmodules`.
/// Lock-free runners only, so callers may hold the repo lock across it.
///
/// `repo_path` must be the worktree TOPLEVEL — the contract for every command in
/// `git::submodule`. The join needs it: `.gitmodules` spells `path` relative to the root
/// while `submodule status` spells it relative to the cwd, so from a subdirectory
/// the two sides stop matching and every row silently loses its name, URL and
/// branch. Tauri only ever passes the validated toplevel; the MCP server, which
/// takes `--repo` verbatim, exposes none of these commands.
pub(crate) async fn list_submodules(repo_path: &str) -> AppResult<Vec<Submodule>> {
    // `git submodule status` prints "[ +-U]<sha> <path>[ (<describe>)]" per line.
    // The leading flag means: ' ' in sync, '-' not initialized, '+' the checked-
    // out commit differs from the one recorded, 'U' merge conflicts.
    // Both reads walk the index in order, one line or record per gitlink path (a
    // conflicted one once; measured, git 2.51.1), so they pair by position. The path is
    // printed raw and may itself end in " (...)" or hold a newline, so each row is read
    // against its paired path ([`paired_rows`]); any other pairing is a failed read (the
    // index changed between the two reads, a rename to `x (y)` included), never a guess.
    let gitlinks = gitlink_index(repo_path).await?;
    let out = run_git_raw(Some(repo_path), &["submodule", "status"], DEFAULT_TIMEOUT).await?;
    let entries = gitmodules_entries(repo_path).await?;
    let rows = if out.code == 0 {
        let status = out.stdout_lossy();
        let paths: Vec<String> = gitlinks.iter().map(|(path, _)| path.clone()).collect();
        paired_rows(&status, &paths)
            .ok_or_else(status_mismatch)?
            .into_iter()
            .map(|(flag, sha, describe)| Ok((flag, sha.to_string(), describe.to_string())))
            .collect()
    } else {
        status_rows_by_path(repo_path, &gitlinks).await?
    };
    let mut subs = Vec::new();
    for (row, (path, index_sha)) in rows.into_iter().zip(gitlinks) {
        let (status, sha, describe, unreadable_reason) = match row {
            Ok((flag, sha, describe)) => {
                let status = match flag {
                    '-' => "uninitialized",
                    '+' => "modified",
                    'U' => "conflict",
                    _ => "ok",
                };
                (status, sha, describe, None)
            }
            Err(reason) => ("unreadable", index_sha, String::new(), Some(reason)),
        };
        let (name, url, branch) = match entries.get(&path) {
            Some(entry) => (entry.name.clone(), entry.url.clone(), entry.branch.clone()),
            None => (path.clone(), String::new(), None),
        };
        subs.push(Submodule {
            path,
            name,
            url,
            branch,
            sha,
            describe,
            status: status.to_string(),
            unreadable_reason,
        });
    }
    Ok(subs)
}

fn status_mismatch() -> AppError {
    AppError::InvalidArgument(
        "Couldn't read the submodules: git's list didn't match the index.".into(),
    )
}

/// One status row per gitlink once the whole-repo `submodule status` failed: git stops
/// at the first submodule it can't read (exit 128), while a run for one path still
/// answers for a readable one (measured, git 2.51.1). A failed path's row is its
/// reason, git's first line without its `fatal: ` lead, even when several paths fail
/// with one line: children can share one missing git dir, and the one parent-side fault
/// found past the reads before this (a bad `diff.renameLimit`) fails only runs that
/// visit a child, so no parent-only run can tell the two apart (measured, git 2.51.1).
async fn status_rows_by_path(
    repo_path: &str,
    gitlinks: &[(String, String)],
) -> AppResult<Vec<Result<(char, String, String), String>>> {
    let mut rows = Vec::with_capacity(gitlinks.len());
    for (path, _) in gitlinks {
        let spec = crate::git::pathspec::literal(path);
        let args = ["submodule", "status", "--", spec.as_str()];
        let out = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
        if out.code != 0 {
            rows.push(Err(status_failure_reason(&out)));
            continue;
        }
        let text = out.stdout_lossy();
        let (flag, sha, describe, _) = paired_status(&text, path)
            .filter(|(.., rest)| rest.is_empty())
            .ok_or_else(status_mismatch)?;
        rows.push(Ok((flag, sha.to_string(), describe.to_string())));
    }
    Ok(rows)
}

/// A failed status run's first line without git's `fatal: ` lead; a line git printed
/// with a path that isn't UTF-8 has no exact spelling, so it reads as [`NOT_UTF8_PATH`].
fn status_failure_reason(out: &GitOutput) -> String {
    let line = unreadable_reason(&out.stderr, out.code);
    if line.contains(LOSSY) {
        return NOT_UTF8_PATH.to_string();
    }
    match line.strip_prefix("fatal: ") {
        Some(rest) if !rest.trim().is_empty() => rest.to_string(),
        _ => line,
    }
}

/// `submodule status` output read against the index's gitlink paths, one row each in
/// order: the flag, the sha and the describe per path. None is any other pairing, or
/// text left over.
pub(super) fn paired_rows<'a>(
    mut text: &'a str,
    paths: &[String],
) -> Option<Vec<(char, &'a str, &'a str)>> {
    let mut rows = Vec::with_capacity(paths.len());
    for path in paths {
        let (flag, sha, describe, rest) = paired_status(text, path)?;
        rows.push((flag, sha, describe));
        text = rest;
    }
    text.is_empty().then_some(rows)
}

/// The row at the front of `text` read against its paired index path: the flag, the
/// sha, the describe and the text after the row. git prints `<flag><sha> <path>`
/// unquoted, then ` (<describe>)` only on ' ' and '+' rows, then a newline (builtin/
/// submodule--helper.c `print_status`, v2.51.1), so the path is consumed by its exact
/// bytes, a newline inside it included. The describe is a ref name or an abbreviated
/// id, so it holds neither a newline nor a space (`check-ref-format` refuses one): a
/// row for `x (y)` read against `x` leaves `y) (...` and fails. None is any other
/// pairing, a flag git doesn't print included.
fn paired_status<'a>(text: &'a str, path: &str) -> Option<(char, &'a str, &'a str, &'a str)> {
    let mut chars = text.chars();
    let flag = chars.next()?;
    let (sha, rest) = chars.as_str().split_once(' ')?;
    if sha.contains('\n') {
        return None;
    }
    let rest = rest.strip_prefix(path)?;
    let (describe, rest) = match flag {
        ' ' | '+' => match rest.strip_prefix(" (") {
            Some(after) => after.split_once(")\n")?,
            None => ("", rest.strip_prefix('\n')?),
        },
        '-' | 'U' => ("", rest.strip_prefix('\n')?),
        _ => return None,
    };
    if describe.contains(' ') {
        return None;
    }
    Some((flag, sha, describe, rest))
}

/// Lists the repo's submodules with their status. Empty for a repo without any.
#[tauri::command]
pub async fn git_submodules(repo_path: String) -> AppResult<Vec<Submodule>> {
    list_submodules(&repo_path).await
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use crate::git::submodule::tests::*;

    /// The frontend reads these keys verbatim; a rename silently blanks the UI.
    #[test]
    fn wire_shapes_are_camel_case() {
        let sub = Submodule {
            path: "libs/dep".into(),
            name: "libs/dep".into(),
            url: "../dep".into(),
            branch: Some("main".into()),
            sha: "abc".into(),
            describe: "heads/main".into(),
            status: "ok".into(),
            unreadable_reason: None,
        };
        let json = serde_json::to_value(&sub).unwrap();
        let obj = json.as_object().unwrap();
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "branch",
                "describe",
                "name",
                "path",
                "sha",
                "status",
                "unreadableReason",
                "url"
            ]
        );
        assert!(!obj.contains_key("unreadable_reason"));
        assert_eq!(obj["unreadableReason"], serde_json::Value::Null);
        let unreadable = Submodule {
            status: "unreadable".into(),
            unreadable_reason: Some("why".into()),
            ..sub.clone()
        };
        assert_eq!(
            serde_json::to_value(&unreadable).unwrap()["unreadableReason"],
            serde_json::json!("why")
        );
        assert_eq!(obj["branch"], serde_json::json!("main"));
        // `None` must serialize as an explicit null, not vanish: the frontend
        // distinguishes "no branch configured" from a missing field.
        let unconfigured = Submodule {
            branch: None,
            ..sub.clone()
        };
        assert_eq!(
            serde_json::to_value(&unconfigured).unwrap()["branch"],
            serde_json::Value::Null
        );

        let outcome = SubmoduleRemoveOutcome {
            refused_dirty: true,
            refused_unreadable: Some("why".into()),
            refused_embedded: Some("kept".into()),
            module_data_deleted: false,
            module_data_error: Some("boom".into()),
        };
        let json = serde_json::to_value(&outcome).unwrap();
        let obj = json.as_object().unwrap();
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "moduleDataDeleted",
                "moduleDataError",
                "refusedDirty",
                "refusedEmbedded",
                "refusedUnreadable"
            ]
        );
        for snake in [
            "refused_dirty",
            "refused_unreadable",
            "refused_embedded",
            "module_data_deleted",
            "module_data_error",
        ] {
            assert!(!obj.contains_key(snake), "{snake}");
        }
        assert_eq!(obj["refusedDirty"], serde_json::json!(true));
        assert_eq!(obj["refusedUnreadable"], serde_json::json!("why"));
        assert_eq!(obj["refusedEmbedded"], serde_json::json!("kept"));

        let cleared = SubmoduleRemoveOutcome {
            refused_dirty: false,
            refused_unreadable: None,
            refused_embedded: None,
            module_data_deleted: true,
            module_data_error: None,
        };
        let cleared = serde_json::to_value(&cleared).unwrap();
        assert_eq!(cleared["moduleDataError"], serde_json::Value::Null);
        assert_eq!(cleared["refusedUnreadable"], serde_json::Value::Null);
        // An index read gives Null for a missing key too: the key itself must be sent.
        let cleared = cleared.as_object().unwrap();
        assert!(cleared.contains_key("refusedEmbedded"));
        assert_eq!(cleared["refusedEmbedded"], serde_json::Value::Null);
    }

    #[tokio::test]
    async fn listing_joins_gitmodules_name_url_and_branch() {
        let (_dir, host, _dep) = host_with_submodule("list").await;
        let subs = list_submodules(&host).await.unwrap();
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].path, "libs/dep");
        assert_eq!(subs[0].name, "libs/dep");
        assert_eq!(subs[0].url, "../dep");
        assert_eq!(subs[0].branch.as_deref(), Some("main"));
        assert_eq!(subs[0].status, "ok");
        assert!(!subs[0].sha.is_empty());
    }

    /// With the worktree's `.gitmodules` deleted, the rows name what git's own status
    /// read maps them by: the index's copy.
    #[tokio::test]
    async fn list_reads_a_deleted_gitmodules_from_the_index_copy() {
        let (dir, host, _dep) = host_with_submodule("orphan").await;
        std::fs::remove_file(dir.path().join("host").join(".gitmodules")).unwrap();
        let subs = list_submodules(&host).await.unwrap();
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].name, "libs/dep");
        assert_eq!(subs[0].url, "../dep");
        assert_eq!(subs[0].branch.as_deref(), Some("main"));
    }

    /// A submodule whose repository data moved away: `submodule status` dies on it, so
    /// the list reads each path alone and keeps its readable sibling, and Remove reads
    /// no list: unforced it refuses as unreadable, forced it removes the one path.
    #[tokio::test]
    async fn an_unreadable_submodule_lists_and_removes_beside_a_readable_one() {
        let (_dir, host, _dep) = host_with_submodule("unreadable-row").await;
        let state = AppState::default();
        let ok = Some("libs/ok".to_string());
        git_submodule_add_core(
            &state,
            host.clone(),
            "../dep".into(),
            ok,
            Some("main".into()),
        )
        .await
        .expect("submodule add");
        git(&host, &["commit", "-qm", "add ok"]).await;
        let modules = Path::new(&host).join(".git").join("modules").join("libs");
        std::fs::rename(modules.join("dep"), modules.join("dep-moved")).unwrap();
        let recorded = git(&host, &["rev-parse", ":libs/dep"]).await;

        let subs = list_submodules(&host).await.unwrap();
        let rows: Vec<(&str, &str)> = subs
            .iter()
            .map(|sub| (sub.path.as_str(), sub.status.as_str()))
            .collect();
        assert_eq!(rows, [("libs/dep", "unreadable"), ("libs/ok", "ok")]);
        let (dep, ok) = (&subs[0], &subs[1]);
        assert_eq!(dep.sha, recorded.trim());
        assert_eq!(dep.describe, "");
        assert_eq!(
            (dep.name.as_str(), dep.url.as_str()),
            ("libs/dep", "../dep")
        );
        assert_eq!(dep.branch.as_deref(), Some("main"));
        let reason = status_reason_of(&host, "libs/dep").await;
        assert_eq!(dep.unreadable_reason.as_deref(), Some(reason.as_str()));
        assert_eq!(ok.unreadable_reason, None);
        assert_eq!(ok.describe, "heads/main");

        let refused =
            git_submodule_remove_core(&state, host.clone(), "host.txt".into(), true, false, false)
                .await
                .expect_err("a regular file is no submodule");
        assert!(refused.to_string().contains("not a submodule"), "{refused}");
        assert!(exists(&host, "host.txt"));

        let staged = |path: &'static str| {
            let host = host.clone();
            async move { git(&host, &["ls-files", "-s", "--", path]).await }
        };
        let outcome =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, false, false)
                .await
                .unwrap();
        assert!(outcome.refused_unreadable.is_some(), "unforced");
        assert!(!outcome.refused_dirty);
        assert!(!staged("libs/dep").await.is_empty(), "nothing removed");

        let outcome =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), true, false, false)
                .await
                .unwrap();
        assert_eq!(outcome.refused_unreadable, None, "forced");
        assert!(staged("libs/dep").await.is_empty(), "the gitlink is gone");
        let section = [
            "config",
            "-f",
            ".gitmodules",
            "--get",
            "submodule.libs/dep.path",
        ];
        let read = run_git_raw(Some(&host), &section, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(read.code, 1, "the .gitmodules section is gone");
        assert!(!staged("libs/ok").await.is_empty(), "the sibling stays");
        assert!(exists(&host, "libs/ok/.git"));
        let subs = list_submodules(&host).await.unwrap();
        let rows: Vec<(&str, &str)> = subs
            .iter()
            .map(|sub| (sub.path.as_str(), sub.status.as_str()))
            .collect();
        assert_eq!(rows, [("libs/ok", "ok")]);
    }

    /// git's own reason for one path's failed `submodule status`, spelled independently of
    /// the production helpers (a shared call would pass whatever they print) in their
    /// order: the first non-empty line, capped, then the `fatal: ` lead dropped.
    async fn status_reason_of(host: &str, path: &str) -> String {
        let spec = crate::git::pathspec::literal(path);
        let args = ["submodule", "status", "--", spec.as_str()];
        let out = run_git_raw(Some(host), &args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(out.code, 0, "{path} must not read");
        let line = out.stderr.lines().map(str::trim).find(|l| !l.is_empty());
        let line = line.unwrap_or_default();
        let line: String = line.chars().take(SUBMODULE_REASON_CAP).collect();
        let reason = match line.strip_prefix("fatal: ") {
            Some(rest) if !rest.trim().is_empty() => rest.to_string(),
            _ => line.clone(),
        };
        assert!(!reason.is_empty() && reason != NOT_UTF8_PATH, "{reason}");
        reason
    }

    /// Two submodules whose gitfiles name one missing git dir: both list as unreadable,
    /// each row with its own path's reason, and each refuses an unforced Remove as
    /// unreadable. Where git prints one line for both (2.47.3 and 2.51.1; 2.56.1 names
    /// each gitfile), the rows also show equal lines never merge into one fault.
    #[tokio::test]
    async fn submodules_sharing_a_missing_git_dir_each_list_as_unreadable() {
        let (dir, host, _dep) = host_with_submodule("unreadable-shared").await;
        let state = AppState::default();
        let other = Some("libs/other".to_string());
        git_submodule_add_core(&state, host.clone(), "../dep".into(), other, None)
            .await
            .expect("submodule add");
        git(&host, &["commit", "-qm", "add other"]).await;
        let missing = dir.path().join("gone").join("modules").join("x");
        let missing = missing.to_string_lossy().replace('\\', "/");
        for path in ["libs/dep", "libs/other"] {
            point_gitfile(&Path::new(&host).join(path).to_string_lossy(), &missing);
        }
        let reasons = [
            status_reason_of(&host, "libs/dep").await,
            status_reason_of(&host, "libs/other").await,
        ];

        let subs = list_submodules(&host).await.unwrap();
        let rows: Vec<(&str, &str, Option<&str>)> = subs
            .iter()
            .map(|sub| {
                let why = sub.unreadable_reason.as_deref();
                (sub.path.as_str(), sub.status.as_str(), why)
            })
            .collect();
        assert_eq!(
            rows,
            [
                ("libs/dep", "unreadable", Some(reasons[0].as_str())),
                ("libs/other", "unreadable", Some(reasons[1].as_str()))
            ]
        );
        for path in ["libs/dep", "libs/other"] {
            let outcome =
                git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false)
                    .await
                    .unwrap();
            assert!(outcome.refused_unreadable.is_some(), "{path}: {outcome:?}");
        }
    }

    #[tokio::test]
    async fn submodule_paths_with_parentheses_list_and_update_exactly() {
        let (_dir, host, dep) = host_with_submodule("list-paren").await;
        git(&host, &["submodule", "add", "-q", &dep, "vendor (old)"]).await;
        git(&host, &["commit", "-qm", "vendor (old)"]).await;
        let listed = list_submodules(&host).await.unwrap();
        let row = listed
            .iter()
            .find(|sub| sub.path == "vendor (old)")
            .unwrap_or_else(|| panic!("{listed:?}"));
        assert_eq!(
            (row.status.as_str(), row.name.as_str()),
            ("ok", "vendor (old)")
        );
        // Uninitialized, so `submodule status` prints no describe after the path, and an
        // unrelated clone with a submodule of its own at the path the old parse cut out.
        let key = "submodule.vendor (old).update";
        git(&host, &["config", "-f", ".gitmodules", key, "none"]).await;
        git(
            &host,
            &["submodule", "deinit", "-q", "-f", "--", "vendor (old)"],
        )
        .await;
        git(&host, &["clone", "-q", &host, "vendor"]).await;
        git_submodule_update_core(&AppState::default(), host.clone(), None, true)
            .await
            .unwrap();
        assert!(
            !exists(&host, "vendor/libs/dep/dep.txt"),
            "the unrelated clone stays as it was"
        );
        let listed = list_submodules(&host).await.unwrap();
        let row = listed
            .iter()
            .find(|sub| sub.path == "vendor (old)")
            .unwrap_or_else(|| panic!("{listed:?}"));
        assert_eq!(
            (
                row.status.as_str(),
                row.name.as_str(),
                row.describe.as_str()
            ),
            ("uninitialized", "vendor (old)", "")
        );
        assert!(!listed.iter().any(|sub| sub.path == "vendor"), "{listed:?}");
    }

    /// git can't key a name holding a newline ("invalid key (newline)"), so the module
    /// takes a name of its own; the path still reaches the resolver and the stage patch.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_submodule_at_a_path_holding_a_newline_lists_plans_and_sets() {
        let (_dir, host, dep) = host_with_submodule("lf-path").await;
        let path = "a\nb";
        git(
            &host,
            &["submodule", "add", "-q", "--name", "ab", &dep, path],
        )
        .await;
        git(&host, &["commit", "-qm", "a newline"]).await;
        let listed = list_submodules(&host).await.unwrap();
        let row = listed
            .iter()
            .find(|sub| sub.path == path)
            .unwrap_or_else(|| panic!("{listed:?}"));
        assert_eq!((row.status.as_str(), row.name.as_str()), ("ok", "ab"));
        let sub = Path::new(&host).join(path).to_string_lossy().into_owned();
        let pointer = head_of(&sub).await;
        let target = commit_in(&sub, "one.txt", "one").await;
        commit_in(&sub, "two.txt", "two").await;
        let read = git_submodule_pick_plan_core(&host, path, &target)
            .await
            .unwrap();
        assert_eq!(
            (read.pointer.as_deref(), read.plan),
            (Some(pointer.as_str()), ready(SubmodulePickMove::CheckOut))
        );
        let state = AppState::default();
        let set = git_submodule_set_commit_core(&state, &host, path, &target, &pointer).await;
        assert_eq!(set.unwrap(), set_at(&target, SubmodulePickMove::CheckOut));
        let spec = crate::git::pathspec::literal(path);
        let staged = index_gitlink(&host, path, &spec).await.unwrap();
        assert_eq!(staged.as_deref(), Some(target.as_str()));
        assert_eq!(head_of(&sub).await, target);
    }

    /// `x`, whose describe is literally `y`, beside a sibling named `x (y)`: both print a
    /// line starting `x (y)`, and index order tells them apart.
    #[tokio::test]
    async fn list_pairs_status_lines_with_the_index_in_order() {
        let (_dir, host, dep) = host_with_submodule("list-order").await;
        git(&host, &["submodule", "add", "-q", &dep, "x (y)"]).await;
        git(&host, &["submodule", "add", "-q", &dep, "x"]).await;
        git(&format!("{host}/x"), &["tag", "y"]).await;
        git(&host, &["commit", "-qm", "x"]).await;
        let listed = list_submodules(&host).await.unwrap();
        let rows: Vec<(&str, &str)> = listed
            .iter()
            .map(|sub| (sub.path.as_str(), sub.describe.as_str()))
            .collect();
        assert!(rows.contains(&("x", "y")), "{rows:?}");
        assert!(
            rows.iter()
                .any(|(path, describe)| *path == "x (y)" && *describe != "y"),
            "{rows:?}"
        );
    }

    /// A gitlink whose path isn't UTF-8, built from a C-quoted index line (the one way
    /// Windows holds one): the list fails rather than name a lossy path.
    #[tokio::test]
    async fn list_refuses_a_gitlink_path_that_is_not_utf8() {
        let (_dir, host, _dep) = host_with_submodule("list-not-utf8").await;
        let sha = head_of(&sub_dir(&host)).await;
        let info = format!("160000 {sha}\t\"\\377bad\"\n");
        crate::git::runner::run_git_raw_input(
            Some(&host),
            &["update-index", "--index-info"],
            Some(&info),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .exit_verdict()
        .unwrap();
        let err = list_submodules(&host).await.unwrap_err();
        assert!(
            matches!(&err, AppError::InvalidArgument(message) if message
                == "Couldn't read the submodules: git listed a submodule path that isn't UTF-8."),
            "{err:?}"
        );
    }

    /// Only ' ' and '+' rows carry a describe, so a '-' or 'U' row's rest is its path
    /// exactly: `vendor (old)` printed for the index's `vendor` is a mismatch.
    #[test]
    fn status_lines_pair_only_with_their_own_path() {
        let sha = "1".repeat(40);
        let rows: [(char, &str, &str, Option<&str>); 11] = [
            (' ', "vendor", "vendor", Some("")),
            (' ', "vendor (heads/main)", "vendor", Some("heads/main")),
            ('+', "vendor (v1)", "vendor", Some("v1")),
            ('-', "vendor (old)", "vendor (old)", Some("")),
            ('-', "vendor (old)", "vendor", None),
            ('U', "vendor (old)", "vendor", None),
            ('U', "vendor", "vendor", Some("")),
            (' ', "vendor (old", "vendor", None),
            (' ', "vendorx", "vendor", None),
            ('-', "vendorx", "vendor", None),
            ('?', "vendor", "vendor", None),
        ];
        for (flag, rest, path, want) in rows {
            let line = format!("{flag}{sha} {rest}\n");
            let got = paired_status(&line, path);
            assert_eq!(
                got.map(|(_, _, describe, _)| describe),
                want,
                "{line:?} against {path:?}"
            );
            if let Some((read_flag, read_sha, _, after)) = got {
                assert_eq!((read_flag, read_sha, after), (flag, sha.as_str(), ""));
            }
        }
    }

    /// A describe is a ref name or an abbreviated id and holds no space, so a row for a
    /// gitlink renamed to `x (y)` after the index read never pairs with `x`.
    #[test]
    fn status_rows_for_a_renamed_path_never_pair_with_the_old_one() {
        let sha = "1".repeat(40);
        for flag in [' ', '+'] {
            let line = format!("{flag}{sha} x (y) (heads/main)\n");
            assert_eq!(paired_status(&line, "x"), None, "{line:?} against \"x\"");
            assert_eq!(
                paired_status(&line, "x (y)"),
                Some((flag, sha.as_str(), "heads/main", "")),
                "{line:?} against \"x (y)\""
            );
        }
        let text = format!(" {sha} x (y) (heads/main)\n");
        assert_eq!(paired_rows(&text, &["x".to_string()]), None);
    }

    /// Each row consumes its paired path by its exact bytes, so a newline inside one
    /// leaves its sibling paired; a row short, long or left over fails the read.
    #[test]
    fn status_rows_consume_a_path_holding_a_newline() {
        let sha = "1".repeat(40);
        let paths = ["a\nb".to_string(), "lib".to_string()];
        let text = format!("-{sha} a\nb\n {sha} lib (heads/main)\n");
        assert_eq!(
            paired_rows(&text, &paths),
            Some(vec![
                ('-', sha.as_str(), ""),
                (' ', sha.as_str(), "heads/main")
            ])
        );
        for bad in [
            format!("{text}x"),
            format!("-{sha} a\n"),
            text.replace("a\nb", "a\nc"),
            text.replace("main)\n", "main)"),
        ] {
            assert_eq!(paired_rows(&bad, &paths), None, "{bad:?}");
        }
    }

    /// Git for Windows refuses a path holding a newline under its default
    /// `core.protectNTFS`, so the real listing runs where such a repository arises.
    #[cfg(unix)]
    #[tokio::test]
    async fn submodule_list_reads_a_path_holding_a_newline() {
        let dir = temp("list-lf-path");
        let host = seed_repo(dir.path(), "host").await;
        let sha = head_of(&host).await;
        for (name, path) in [("ab", "a\nb"), ("lib", "lib")] {
            for (field, value) in [("path", path), ("url", "./x")] {
                let key = format!("submodule.{name}.{field}");
                git(&host, &["config", "-f", ".gitmodules", &key, value]).await;
            }
            let info = format!("160000,{sha},{path}");
            git(&host, &["update-index", "--add", "--cacheinfo", &info]).await;
        }
        let listed = list_submodules(&host).await.unwrap();
        let rows: Vec<_> = listed
            .iter()
            .map(|s| (s.path.as_str(), s.name.as_str(), s.status.as_str()))
            .collect();
        assert_eq!(
            rows,
            [
                ("a\nb", "ab", "uninitialized"),
                ("lib", "lib", "uninitialized")
            ]
        );
    }
}
