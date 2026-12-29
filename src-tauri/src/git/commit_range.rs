//! What several commits picked in History come to as one diff: which two trees stand for
//! them, and how the commits between those trees differ from the ones picked.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::forge::pr_content::is_full_sha;
use crate::git::history::{parse_commit_log, LOG_FORMAT};
use crate::git::runner::{run_git, run_git_input, DEFAULT_TIMEOUT};
use crate::git::types::{CommitAuthor, CommitSummary};

/// The most rows a group carries; a merge can bring in thousands, and `total` counts them.
const GROUP_ROWS: usize = 200;
/// The most authors an answer names; `author_total` counts them all.
const AUTHOR_ROWS: usize = 3;
/// What this file decodes; without it a `log` follows `i18n.logOutputEncoding`.
const UTF8: &str = "--encoding=UTF-8";

/// Commits of one kind in a selection's diff: how many, and the first ones.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitGroup {
    pub total: usize,
    pub commits: Vec<CommitSummary>,
}

/// What selected commits come to as one diff. `rename_all` renames the tags only, so
/// `rename_all_fields` is what the TypeScript mirror's field names rest on.
#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CommitRange {
    /// The newest commit doesn't contain the oldest, so no two trees stand for them.
    Unrelated,
    Range {
        /// The oldest commit's first parent, or `""` when it has none, which
        /// `git_range_files` reads as the empty tree.
        from: String,
        to: String,
        newest: Box<CommitSummary>,
        oldest: Box<CommitSummary>,
        /// Selected, and in the diff.
        selected: CommitGroup,
        /// In the diff without being selected.
        not_selected: CommitGroup,
        /// Selected, but not in the diff: the newest doesn't contain it, or `from`
        /// already does.
        left_out: CommitGroup,
        /// The authors of the commits in the diff, the newest commit's first.
        authors: Vec<CommitAuthor>,
        author_total: usize,
    },
}

/// Reads what `commits` (full ids, the newest first) come to as one diff.
#[tauri::command]
pub async fn git_commit_range(repo_path: String, commits: Vec<String>) -> AppResult<CommitRange> {
    commit_range(&repo_path, &commits, GROUP_ROWS).await
}

/// Ids of one kind, counted in full and kept up to `cap`.
struct Ids<'a> {
    total: usize,
    first: Vec<&'a str>,
    cap: usize,
}

impl<'a> Ids<'a> {
    fn new(cap: usize) -> Self {
        Self {
            total: 0,
            first: Vec::new(),
            cap,
        }
    }

    fn push(&mut self, id: &'a str) {
        self.total += 1;
        if self.first.len() < self.cap {
            self.first.push(id);
        }
    }

    fn group(&self, rows: &HashMap<String, CommitSummary>) -> AppResult<CommitGroup> {
        let commits = self.first.iter().map(|id| row_of(rows, id));
        Ok(CommitGroup {
            total: self.total,
            commits: commits.collect::<AppResult<_>>()?,
        })
    }
}

fn row_of(rows: &HashMap<String, CommitSummary>, id: &str) -> AppResult<CommitSummary> {
    rows.get(id)
        .cloned()
        .ok_or_else(|| AppError::Command(format!("Git returned no commit for {id}.")))
}

async fn commit_range(repo: &str, commits: &[String], row_cap: usize) -> AppResult<CommitRange> {
    let mut picked = HashSet::new();
    let mut ids = Vec::new();
    for id in commits {
        if !is_full_sha(id) {
            return Err(AppError::InvalidArgument(format!(
                "not a full commit id: {id}"
            )));
        }
        let id = id.to_ascii_lowercase();
        if picked.insert(id.clone()) {
            ids.push(id);
        }
    }
    let (Some(newest), Some(oldest)) = (ids.first(), ids.last()) else {
        return Err(AppError::InvalidArgument("no commits were given".into()));
    };

    let from = first_parent(repo, newest, oldest).await?;

    // Never `--max-count`: a cut walk would call commits missing that are in the diff.
    let tip = commit_rev(newest);
    let mut args = vec!["log", UTF8, "--format=%H%x00%an%x00%ae", &tip];
    let end = from.as_deref().map(commit_rev);
    if let Some(end) = &end {
        args.extend(["--not", end]);
    }
    args.push("--");
    let walk = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    let walk = String::from_utf8_lossy(&walk.stdout);

    let mut selected = Ids::new(row_cap);
    let mut not_selected = Ids::new(row_cap);
    let mut authors = Vec::new();
    let mut seen_authors = HashSet::new();
    // What the walk hasn't met yet; the rest is left out of the diff.
    let mut unmet: HashSet<&str> = ids.iter().map(String::as_str).collect();
    for line in walk.lines() {
        let mut fields = line.split('\0');
        let (Some(id), Some(name), Some(email)) = (fields.next(), fields.next(), fields.next())
        else {
            return Err(AppError::Command(
                "Git returned an unreadable commit list.".into(),
            ));
        };
        if unmet.remove(id) {
            selected.push(id);
        } else {
            not_selected.push(id);
        }
        // An empty email names nobody, so those commits are told apart by name.
        let author = match email {
            "" => (name.to_string(), true),
            _ => (email.to_ascii_lowercase(), false),
        };
        if seen_authors.insert(author) && authors.len() < AUTHOR_ROWS {
            authors.push(CommitAuthor {
                name: name.to_string(),
                email: email.to_string(),
            });
        }
    }
    // `from` never contains its own child, so the oldest is in the walk exactly when the
    // newest contains it.
    if unmet.contains(oldest.as_str()) {
        return Ok(CommitRange::Unrelated);
    }
    let mut left_out = Ids::new(row_cap);
    for id in ids.iter().filter(|id| unmet.contains(id.as_str())) {
        left_out.push(id);
    }

    let mut wanted = vec![newest.as_str(), oldest.as_str()];
    for group in [&selected, &not_selected, &left_out] {
        wanted.extend(&group.first);
    }
    let rows = summaries(repo, &wanted).await?;
    Ok(CommitRange::Range {
        from: from.unwrap_or_default(),
        to: newest.clone(),
        newest: Box::new(row_of(&rows, newest)?),
        oldest: Box::new(row_of(&rows, oldest)?),
        selected: selected.group(&rows)?,
        not_selected: not_selected.group(&rows)?,
        left_out: left_out.group(&rows)?,
        authors,
        author_total: seen_authors.len(),
    })
}

/// `<id>^{commit}`, which no ref name can match.
fn commit_rev(id: &str) -> String {
    format!("{id}^{{commit}}")
}

/// The first parent of `oldest`, `None` for a commit without one, a shallow clone's
/// boundary included. Both ends must come back under the id they were asked by, since an
/// id of the other hash width can name a ref and a tag's id peels to another commit.
async fn first_parent(repo: &str, newest: &str, oldest: &str) -> AppResult<Option<String>> {
    let (newest_rev, oldest_rev) = (commit_rev(newest), commit_rev(oldest));
    let args = [
        "log",
        "--no-walk=unsorted",
        UTF8,
        "--format=%H%x00%P",
        &newest_rev,
        &oldest_rev,
        "--",
    ];
    let out = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    let out = out.stdout_lossy();
    let ends: HashMap<&str, &str> = out.lines().filter_map(|l| l.split_once('\0')).collect();
    let parents = |id: &str| {
        let parents = ends.get(id).copied();
        parents.ok_or_else(|| AppError::InvalidArgument(format!("not the id of a commit: {id}")))
    };
    parents(newest)?;
    Ok(parents(oldest)?
        .split_whitespace()
        .next()
        .map(str::to_string))
}

/// History's rows for `ids`, by id. One git answers under another id is absent.
async fn summaries(repo: &str, ids: &[&str]) -> AppResult<HashMap<String, CommitSummary>> {
    let input: String = ids.iter().map(|id| commit_rev(id) + "\n").collect();
    let out = run_git_input(
        Some(repo),
        &["log", "--no-walk=unsorted", UTF8, "--stdin", LOG_FORMAT],
        Some(&input),
        DEFAULT_TIMEOUT,
    )
    .await?;
    let rows = parse_commit_log(&out.stdout_lossy());
    Ok(rows.into_iter().map(|c| (c.hash.clone(), c)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::compare::git_range_files;
    use crate::git::runner::TEST_GIT_HANG_GUARD;

    /// One commit of a fixture; its subject is its name.
    struct Commit {
        name: &'static str,
        author: &'static str,
        /// The first parent leads.
        parents: &'static [&'static str],
        files: &'static [&'static str],
    }

    const fn commit(
        name: &'static str,
        parents: &'static [&'static str],
        files: &'static [&'static str],
    ) -> Commit {
        Commit {
            name,
            author: "T <t@t.local>",
            parents,
            files,
        }
    }

    const fn by(
        name: &'static str,
        author: &'static str,
        parents: &'static [&'static str],
    ) -> Commit {
        Commit {
            name,
            author,
            parents,
            files: &[],
        }
    }

    struct Fixture {
        dir: tempfile::TempDir,
        repo: String,
        ids: HashMap<String, String>,
    }

    async fn git(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    async fn import(repo: &str, stream: &str) {
        run_git_input(
            Some(repo),
            &["fast-import", "--quiet"],
            Some(stream),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
    }

    impl Fixture {
        /// The commits in the order given, one minute apart; the last is main's tip.
        async fn new(commits: &[Commit]) -> Self {
            let dir = tempfile::Builder::new()
                .prefix("gd-commit-range-")
                .tempdir()
                .unwrap();
            let repo = dir.path().join("repo");
            std::fs::create_dir(&repo).unwrap();
            let repo = repo.to_string_lossy().into_owned();
            git(&repo, &["init", "-q", "-b", "main"]).await;
            let mark = |name: &str| 1 + commits.iter().position(|c| c.name == name).unwrap();
            let mut stream = String::new();
            for (at, c) in commits.iter().enumerate() {
                let when = 1_700_000_000 + 60 * at;
                stream += &format!(
                    "commit refs/heads/main\nmark :{}\nauthor {} {when} +0000\n\
                     committer T <t@t.local> {when} +0000\ndata {}\n{}\n",
                    at + 1,
                    c.author,
                    c.name.len(),
                    c.name,
                );
                for (nth, parent) in c.parents.iter().enumerate() {
                    let verb = if nth == 0 { "from" } else { "merge" };
                    stream += &format!("{verb} :{}\n", mark(parent));
                }
                for file in c.files {
                    stream += &format!("M 100644 inline {file}\ndata 2\nx\n\n");
                }
                stream.push('\n');
            }
            import(&repo, &stream).await;
            let log = git(&repo, &["log", "--format=%s%x00%H"]).await;
            let ids = log
                .lines()
                .map(|line| line.split_once('\0').unwrap())
                .map(|(name, id)| (name.to_string(), id.to_string()))
                .collect::<HashMap<_, _>>();
            assert_eq!(ids.len(), commits.len(), "every commit is on main: {log}");
            Self { dir, repo, ids }
        }

        async fn history() -> Self {
            Self::new(&[
                commit("root", &[], &["root.txt"]),
                commit("A1", &["root"], &["a1.txt"]),
                commit("B1", &["A1"], &["b1.txt"]),
                commit("A2", &["A1"], &["a2.txt"]),
                commit("B2", &["B1"], &["b2.txt"]),
                commit("A3", &["A2"], &["a3.txt"]),
                commit("M", &["A3", "B2"], &["b1.txt", "b2.txt"]),
                commit("A4", &["M"], &["a4.txt"]),
                commit("A5", &["A4"], &["a5.txt"]),
            ])
            .await
        }

        /// The ids of space-separated `names`.
        fn pick(&self, names: &str) -> Vec<String> {
            let names = names.split_whitespace();
            names.map(|name| self.ids[name].clone()).collect()
        }

        fn name<'a>(&'a self, id: &'a str) -> &'a str {
            let mut ids = self.ids.iter();
            ids.find(|(_, known)| *known == id).map_or(id, |(n, _)| n)
        }

        async fn read(&self, names: &str, cap: usize) -> AppResult<CommitRange> {
            commit_range(&self.repo, &self.pick(names), cap).await
        }

        /// An answer as one line of names.
        fn told(&self, answer: &CommitRange) -> String {
            let CommitRange::Range {
                from,
                to,
                newest,
                oldest,
                selected,
                not_selected,
                left_out,
                ..
            } = answer
            else {
                return "unrelated".into();
            };
            assert_eq!(&newest.hash, to);
            let group = |group: &CommitGroup| {
                let names = group.commits.iter().map(|c| c.subject.as_str());
                let names = names.collect::<Vec<_>>().join(" ");
                format!("{}[{names}]", group.total)
            };
            format!(
                "{}..{} oldest {} selected {} not {} out {}",
                self.name(from),
                self.name(to),
                oldest.subject,
                group(selected),
                group(not_selected),
                group(left_out)
            )
        }
    }

    #[tokio::test]
    async fn each_selection_answers_its_trees_and_the_commits_between_them() {
        let f = Fixture::history().await;
        let listed = git(&f.repo, &["log", "--format=%s"]).await;
        assert_eq!(
            listed.split_whitespace().collect::<Vec<_>>().join(" "),
            "A5 A4 M A3 B2 A2 B1 A1 root"
        );
        for (selection, answer) in [
            ("A5 A4", "M..A5 oldest A4 selected 2[A5 A4] not 0[] out 0[]"),
            (
                "A5 M",
                "A3..A5 oldest M selected 2[A5 M] not 3[A4 B2 B1] out 0[]",
            ),
            ("B2 A2", "unrelated"),
            ("A3 B2", "unrelated"),
            (
                "A3 B2 A2",
                "A1..A3 oldest A2 selected 2[A3 A2] not 0[] out 1[B2]",
            ),
            (
                "M A3 B2 A2 B1",
                "A1..M oldest B1 selected 5[M A3 B2 A2 B1] not 0[] out 0[]",
            ),
            (
                "A4 M",
                "A3..A4 oldest M selected 2[A4 M] not 2[B2 B1] out 0[]",
            ),
            (
                "A1 root",
                "..A1 oldest root selected 2[A1 root] not 0[] out 0[]",
            ),
            (
                "A5 root",
                "..A5 oldest root selected 2[A5 root] not 7[A4 M A3 B2 A2 B1 A1] out 0[]",
            ),
            ("A5", "A4..A5 oldest A5 selected 1[A5] not 0[] out 0[]"),
            // A repeated id counts once, in capitals below too.
            (
                "A3 B2 A2 B2",
                "A1..A3 oldest A2 selected 2[A3 A2] not 0[] out 1[B2]",
            ),
        ] {
            let read = f.read(selection, GROUP_ROWS).await.unwrap();
            assert_eq!(f.told(&read), answer, "{selection}");
        }
        let mut shouted = f.pick("A5 A4");
        shouted.push(shouted[1].to_ascii_uppercase());
        let read = git_commit_range(f.repo.clone(), shouted).await.unwrap();
        assert_eq!(
            f.told(&read),
            "M..A5 oldest A4 selected 2[A5 A4] not 0[] out 0[]"
        );
    }

    #[tokio::test]
    async fn the_ends_go_straight_into_the_range_file_list() {
        let f = Fixture::history().await;
        for (selection, files) in [
            ("A4 M", "a4.txt b1.txt b2.txt"),
            ("A1 root", "a1.txt root.txt"),
        ] {
            let read = f.read(selection, GROUP_ROWS).await.unwrap();
            let CommitRange::Range { from, to, .. } = read else {
                panic!("{selection} is a range");
            };
            let listed = git_range_files(f.repo.clone(), from, Some(to))
                .await
                .unwrap();
            let listed: Vec<_> = listed.iter().map(|file| file.stat.path.as_str()).collect();
            assert_eq!(listed.join(" "), files, "{selection}");
        }
    }

    fn authors_of(answer: CommitRange) -> (Vec<String>, usize) {
        let CommitRange::Range {
            authors,
            author_total,
            ..
        } = answer
        else {
            panic!("a range");
        };
        let named = authors.iter().map(|a| format!("{} <{}>", a.name, a.email));
        (named.collect(), author_total)
    }

    #[tokio::test]
    async fn authors_count_once_an_email_and_by_name_without_one() {
        let f = Fixture::new(&[
            by("base", "Base <base@x>", &[]),
            by("one", "Ann <ann@x>", &["base"]),
            by("side", "Left Out <left@x>", &["base"]),
            by("two", "Nameless <>", &["one"]),
            by("three", "Ann B <ANN@x>", &["two"]),
            by("four", "Other <>", &["three"]),
            by("five", "Nameless <>", &["four"]),
            by("six", "Zoë <zoe@x>", &["five"]),
            by("merge", "Base <base@x>", &["six", "side"]),
        ])
        .await;
        // As the user's own mail map and signature settings, which change neither.
        let map = f.dir.path().join("map");
        std::fs::write(&map, "Mapped <mapped@x> <ann@x>\n").unwrap();
        for (key, value) in [
            ("mailmap.file", map.to_str().unwrap()),
            ("log.mailmap", "true"),
            ("log.showSignature", "true"),
        ] {
            git(&f.repo, &["config", key, value]).await;
        }
        let three = f.read("three side one", GROUP_ROWS).await.unwrap();
        assert_eq!(
            f.told(&three),
            "base..three oldest one selected 2[three one] not 1[two] out 1[side]"
        );
        assert_eq!(
            authors_of(three),
            (vec!["Ann B <ANN@x>".into(), "Nameless <>".into()], 2)
        );
        // Commits nobody selected count too.
        let six = f.read("six one", GROUP_ROWS).await.unwrap();
        assert_eq!(
            authors_of(six),
            (
                vec![
                    "Zoë <zoe@x>".into(),
                    "Nameless <>".into(),
                    "Other <>".into()
                ],
                4
            )
        );
    }

    #[tokio::test]
    async fn names_and_subjects_are_utf8_whatever_encoding_the_log_is_set_to() {
        let f = Fixture::new(&[
            by("début", "Zoë <zoe@x>", &[]),
            by("café", "Zoë <zoe@x>", &["début"]),
        ])
        .await;
        git(&f.repo, &["config", "i18n.logOutputEncoding", "ISO-8859-1"]).await;
        let read = f.read("café début", GROUP_ROWS).await.unwrap();
        assert_eq!(
            f.told(&read),
            "..café oldest début selected 2[café début] not 0[] out 0[]"
        );
        let CommitRange::Range { newest, .. } = &read else {
            panic!("a range");
        };
        assert_eq!(newest.author, "Zoë");
        assert_eq!(authors_of(read), (vec!["Zoë <zoe@x>".into()], 1));
    }

    #[tokio::test]
    async fn a_long_group_is_cut_and_still_counted() {
        let f = Fixture::history().await;
        for (selection, answer) in [
            (
                "M A3 B2 A2 B1",
                "A1..M oldest B1 selected 5[M A3] not 0[] out 0[]",
            ),
            (
                "A5 root",
                "..A5 oldest root selected 2[A5 root] not 7[A4 M] out 0[]",
            ),
            (
                "A3 B2 B1 A2",
                "A1..A3 oldest A2 selected 2[A3 A2] not 0[] out 2[B2 B1]",
            ),
        ] {
            let read = f.read(selection, 2).await.unwrap();
            assert_eq!(f.told(&read), answer, "{selection}");
        }
        let read = f.read("A3 B2 B1 A2", 1).await.unwrap();
        assert_eq!(
            f.told(&read),
            "A1..A3 oldest A2 selected 2[A3] not 0[] out 2[B2]"
        );
    }

    #[tokio::test]
    async fn the_command_answers_200_rows_a_group() {
        let f = Fixture::history().await;
        let mut stream = String::from("reset refs/heads/long\n\n");
        for i in 1..=205 {
            stream += &format!(
                "commit refs/heads/long\ncommitter T <t@t.local> {} +0000\ndata 4\nc{i:03}\n",
                1_700_000_000 + i
            );
        }
        import(&f.repo, &stream).await;
        let ids = git(&f.repo, &["log", "--format=%H", "refs/heads/long", "--"]).await;
        let ids: Vec<String> = ids.lines().map(str::to_string).collect();
        assert_eq!(ids.len(), 205);
        let read = git_commit_range(f.repo.clone(), ids).await.unwrap();
        let CommitRange::Range {
            newest,
            oldest,
            selected,
            ..
        } = read
        else {
            panic!("a range");
        };
        assert_eq!((selected.total, selected.commits.len()), (205, 200));
        assert_eq!(selected.commits[199].subject, "c006");
        assert_eq!((&*newest.subject, &*oldest.subject), ("c205", "c001"));
    }

    #[tokio::test]
    async fn ids_git_must_not_see_are_refused_before_it_runs() {
        // Git can't start in a folder that isn't there, so its own error is another kind.
        let nowhere = std::env::temp_dir().join("gd-commit-range-nowhere/none");
        let nowhere = nowhere.to_string_lossy().into_owned();
        let full = "a".repeat(40);
        let started = git_commit_range(nowhere.clone(), vec![full.clone()]).await;
        assert!(!matches!(
            started.unwrap_err(),
            AppError::InvalidArgument(_)
        ));
        for commits in [
            vec![],
            vec!["a".repeat(39)],
            vec![full.clone(), "abcdef1".into()],
            vec![full.clone(), "refs/heads/main".into()],
            vec!["--all".into(), full.clone()],
            vec![full.clone(), "g".repeat(40), full],
        ] {
            let read = git_commit_range(nowhere.clone(), commits.clone()).await;
            assert!(
                matches!(read, Err(AppError::InvalidArgument(_))),
                "{commits:?}: {read:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_id_that_names_no_commit_is_an_error() {
        let f = Fixture::history().await;
        let gone = "1".repeat(40);
        let tree = git(&f.repo, &["rev-parse", "HEAD^{tree}"]).await;
        // The other width's id is only a name in this repository, which a branch can hold.
        let named = "2".repeat(64);
        git(&f.repo, &["branch", &named, &f.ids["A4"]]).await;
        for id in [gone.as_str(), tree.trim(), &named] {
            for commits in [
                vec![f.ids["A5"].clone(), id.to_string()],
                vec![id.to_string(), f.ids["A4"].clone()],
                vec![f.ids["A5"].clone(), id.to_string(), f.ids["A4"].clone()],
            ] {
                let read = git_commit_range(f.repo.clone(), commits.clone()).await;
                assert!(read.is_err(), "{commits:?}: {read:?}");
            }
        }
    }

    #[tokio::test]
    async fn a_shallow_clones_boundary_reads_as_a_first_commit() {
        let f = Fixture::history().await;
        // `--depth` is ignored for a plain local path, so the source goes by URL.
        let path = f.repo.replace('\\', "/");
        let url = format!("file:///{}", path.trim_start_matches('/'));
        let clone = f.dir.path().join("clone").to_string_lossy().into_owned();
        let args = ["clone", "-q", "--depth", "2", &url, &clone];
        run_git(None, &args, TEST_GIT_HANG_GUARD).await.unwrap();
        let read = git_commit_range(clone, f.pick("A5 A4")).await.unwrap();
        assert_eq!(
            f.told(&read),
            "..A5 oldest A4 selected 2[A5 A4] not 0[] out 0[]"
        );
    }

    #[tokio::test]
    async fn the_wire_shape_is_the_typescript_mirrors() {
        let f = Fixture::new(&[
            by("base", "T <t@t>", &[]),
            by("Añade café 日本", "T <t@t>", &["base"]),
        ])
        .await;
        let ids = vec![f.ids["Añade café 日本"].clone(), f.ids["base"].clone()];
        let read = git_commit_range(f.repo.clone(), ids.clone()).await.unwrap();
        let wire = serde_json::to_value(&read).unwrap();
        let keys = |value: &serde_json::Value| {
            let mut keys: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
            keys.sort();
            keys.join(" ")
        };
        assert_eq!(
            keys(&wire),
            "authorTotal authors from kind leftOut newest notSelected oldest selected to"
        );
        assert_eq!(wire["kind"], "range");
        assert_eq!(wire["from"], "");
        assert_eq!(wire["to"], *ids[0]);
        assert_eq!(wire["newest"]["subject"], "Añade café 日本");
        assert_eq!(wire["oldest"]["authorEmail"], "t@t");
        for group in ["selected", "notSelected", "leftOut"] {
            assert_eq!(keys(&wire[group]), "commits total", "{group}");
        }
        assert_eq!(keys(&wire["authors"][0]), "email name");
        assert_eq!(
            serde_json::to_value(CommitRange::Unrelated).unwrap(),
            serde_json::json!({ "kind": "unrelated" })
        );
    }
}
