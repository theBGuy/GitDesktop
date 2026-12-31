//! The one entry every GitHub write runs through. It drops the cached reads the write made
//! stale and says "may have landed" when gh timed out, so a new write can forget neither.
//! Debug and test builds refuse a write that a runner is asked to run outside it.

use std::future::Future;

use crate::error::{AppError, AppResult};
use crate::forge::{timed_out_write, LandedWrite};
use crate::github::pr::invalidate_stack_memo;
use crate::github::repo_meta::{
    invalidate_all_repo_meta, invalidate_repo_meta, write_was_attempted,
};

#[cfg(any(debug_assertions, test))]
pub(crate) use check::refuse_outside_entry;

/// Which cached GitHub reads a write makes stale. No default: a write that moves nothing
/// cached says `Nothing`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Evict<'a> {
    Nothing,
    /// One repository's metadata.
    Repo(&'a str),
    /// One repository's metadata and its stack memo.
    RepoAndStack(&'a str),
    /// One repository's stack memo alone.
    Stack(&'a str),
    /// A transfer: the metadata of the repository it leaves and, where it can be named, of
    /// the one it reaches.
    Moved {
        from: &'a str,
        to: Option<&'a str>,
    },
    /// Every repository's metadata, never the stack memo.
    AllRepos,
}

impl Evict<'_> {
    /// Drops them unless `result` shows that the write never started (`write_was_attempted`).
    pub(crate) fn after<T>(self, result: &AppResult<T>) {
        if !write_was_attempted(result) {
            return;
        }
        match self {
            Evict::Nothing => {}
            Evict::Repo(slug) => invalidate_repo_meta(slug),
            Evict::RepoAndStack(slug) => {
                invalidate_repo_meta(slug);
                invalidate_stack_memo(slug);
            }
            Evict::Stack(slug) => invalidate_stack_memo(slug),
            Evict::Moved { from, to } => {
                invalidate_repo_meta(from);
                if let Some(to) = to {
                    invalidate_repo_meta(to);
                }
            }
            Evict::AllRepos => invalidate_all_repo_meta(),
        }
    }
}

/// Runs one GitHub write: `run` is a call that ends in one run of gh, or a block around it.
/// The eviction comes before the error goes up, and a time-out comes back as `landed`'s
/// may-have-landed error; any other error is unchanged.
pub(crate) async fn gh_write<T>(
    evict: Evict<'_>,
    landed: LandedWrite,
    run: impl Future<Output = AppResult<T>>,
) -> AppResult<T> {
    // An async fn stores its argument, so the inner entry gets a pointer, not a second copy.
    let run = Box::pin(run);
    gh_write_worded(evict, |e| timed_out_write(e, "GitHub", landed), run).await
}

/// `gh_write` for a write that words its own time-out: `word` gets every error, a bare
/// `Timeout` included, after the eviction.
pub(crate) async fn gh_write_worded<T>(
    evict: Evict<'_>,
    word: impl FnOnce(AppError) -> AppError,
    run: impl Future<Output = AppResult<T>>,
) -> AppResult<T> {
    // Boxed because a command's future is built on the UI thread's stack, which a second
    // inline copy of the runner's future would fill faster.
    let run = Box::pin(run);
    #[cfg(any(debug_assertions, test))]
    let run = check::IN_ENTRY.scope((), run);
    let result = run.await;
    evict.after(&result);
    result.map_err(word)
}

/// The refusal of a write outside the entry, in debug and test builds only: it catches a
/// mistake in this code, never anything a user does.
#[cfg(any(debug_assertions, test))]
mod check {
    use serde_json::Value;

    use crate::error::{AppError, AppResult};
    use crate::github::runner::{api_words, ApiWord};

    tokio::task_local! {
        /// Set while an entry awaits its run. A task spawned inside the run doesn't inherit
        /// it, so a write has to run on the entry's own task.
        pub(super) static IN_ENTRY: ();
    }

    /// `Err` for a write that runs outside the entry. An `Err` and no panic, since a command
    /// that panics never answers its page; printed too, since some callers drop an `Err`.
    pub(crate) fn refuse_outside_entry(args: &[&str], input: Option<&str>) -> AppResult<()> {
        if IN_ENTRY.try_with(|()| ()).is_ok() || !writes_to_github(args, input) {
            return Ok(());
        }
        let refusal = format!(
            "{}: a GitHub write has to go through github::write::gh_write",
            shown(args)
        );
        eprintln!("{refusal}");
        // Not `Gh`: callers read that kind's text as GitHub's answer.
        Err(AppError::InvalidArgument(refusal))
    }

    /// The command as a refusal names it: for `gh api` its method and path, which can hold a
    /// branch or user name. Never a field, a body, a query or another flag's value: those hold
    /// the user's text and secrets.
    fn shown(args: &[&str]) -> String {
        if let ["api", ..] = args {
            let call = ApiCall::read(args);
            return format!("gh api {} {}", call.method, call.path)
                .trim_end()
                .to_string();
        }
        let words = args.iter().copied().take(2);
        std::iter::once("gh")
            .chain(words.take_while(|word| !word.starts_with('-')))
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Whether this gh command line writes to GitHub. A command it doesn't know is a write, so
    /// a new kind of read has to be listed here before it runs in a debug build. `auth` and
    /// `search` count as reads whole.
    pub(super) fn writes_to_github(args: &[&str], input: Option<&str>) -> bool {
        match args {
            ["api", ..] => ApiCall::read(args).writes(input),
            ["auth", ..] | ["--version"] => false,
            // These two change the local clone.
            ["repo", "set-default", ..] | ["pr", "checkout", ..] => false,
            ["pr", "view" | "list" | "diff", ..]
            | ["issue", "view" | "list", ..]
            | ["repo", "view", ..]
            | ["release", "view" | "list" | "download", ..]
            | ["run", "view", ..]
            | ["workflow", "list", ..]
            | ["search", ..] => false,
            _ => true,
        }
    }

    /// One `gh api` command line, by what decides whether it writes.
    struct ApiCall<'a> {
        words: Vec<ApiWord<'a>>,
        /// The method gh would use: the last one given, else POST once a field or a body is
        /// there, else GET.
        method: String,
        /// The endpoint without its query string.
        path: &'a str,
    }

    impl<'a> ApiCall<'a> {
        fn read(args: &[&'a str]) -> Self {
            let words = api_words(args);
            let given = words.iter().rfind(|w| w.flag == Some("--method"));
            let sends = words
                .iter()
                .any(|w| matches!(w.flag, Some("--field" | "--raw-field" | "--input")));
            let method = match given {
                Some(word) => word.value.to_ascii_uppercase(),
                None if sends => "POST".to_string(),
                None => "GET".to_string(),
            };
            let operand = words.iter().find(|w| w.flag.is_none());
            let endpoint = operand.map_or("", |w| w.value);
            let endpoint = endpoint.strip_prefix('/').unwrap_or(endpoint);
            ApiCall {
                method,
                path: endpoint.split('?').next().unwrap_or(endpoint),
                words,
            }
        }

        fn writes(&self, input: Option<&str>) -> bool {
            if self.path == "graphql" {
                let documents = self.documents(input);
                return documents
                    .is_none_or(|texts| texts.iter().any(|text| holds_write_operation(text)));
            }
            match self.method.as_str() {
                "GET" | "HEAD" => false,
                // The one POST that only reads.
                "POST" => !matches!(
                    self.path.split('/').collect::<Vec<_>>().as_slice(),
                    ["repos", _, _, "releases", "generate-notes"]
                ),
                _ => true,
            }
        }

        /// The GraphQL documents this call sends, None when one can't be read or none is
        /// there.
        fn documents(&self, input: Option<&str>) -> Option<Vec<String>> {
            let mut texts = Vec::new();
            for word in &self.words {
                match (word.flag, word.value.split_once('=')) {
                    (Some("--input"), _) => {
                        let stdin = (word.value == "-").then_some(input)??;
                        let body: Value = serde_json::from_str(stdin).ok()?;
                        texts.push(body.get("query")?.as_str()?.to_string());
                    }
                    // `--field` reads a value led by `@` from a file; `--raw-field` doesn't.
                    (Some("--field"), Some(("query", text))) if text.starts_with('@') => {
                        return None;
                    }
                    (Some("--field" | "--raw-field"), Some(("query", text))) => {
                        texts.push(text.to_string());
                    }
                    _ => {}
                }
            }
            (!texts.is_empty()).then_some(texts)
        }
    }

    /// Whether a GraphQL document holds a `mutation` or a `subscription`. The keyword counts
    /// only as the first word of a definition, which opens the document or follows a `}`
    /// that closes back to the top level: any other place is a name, a field or text.
    fn holds_write_operation(document: &str) -> bool {
        let mut rest = document.as_bytes();
        let mut depth = 0usize;
        let mut leads = true;
        while let Some((&byte, tail)) = rest.split_first() {
            rest = match byte {
                b'#' => past(tail, |b| !matches!(b, b'\n' | b'\r')),
                b'"' => past_string(rest),
                b'{' | b'(' | b'[' => {
                    depth += 1;
                    leads = false;
                    tail
                }
                b'}' | b')' | b']' => {
                    depth = depth.saturating_sub(1);
                    leads |= depth == 0 && byte == b'}';
                    tail
                }
                _ if is_name(byte) => {
                    let after = past(rest, is_name);
                    let word = &rest[..rest.len() - after.len()];
                    if depth == 0 {
                        if leads && matches!(word, b"mutation" | b"subscription") {
                            return true;
                        }
                        leads = false;
                    }
                    after
                }
                _ => tail,
            };
        }
        false
    }

    fn is_name(byte: u8) -> bool {
        byte == b'_' || byte.is_ascii_alphanumeric()
    }

    /// `text` from its first byte that `inside` doesn't take.
    fn past(text: &[u8], inside: impl Fn(u8) -> bool) -> &[u8] {
        let end = text.iter().position(|&b| !inside(b));
        &text[end.unwrap_or(text.len())..]
    }

    /// `text`, which opens with a `"`, past that string or block string. A plain string ends
    /// at its line's end at the latest, as in GraphQL's own lexer.
    fn past_string(text: &[u8]) -> &[u8] {
        const BLOCK: &[u8] = b"\"\"\"";
        if let Some(mut rest) = text.strip_prefix(BLOCK) {
            while !rest.is_empty() {
                if let Some(after) = rest.strip_prefix(BLOCK) {
                    return after;
                }
                rest = rest.strip_prefix(b"\\\"\"\"").unwrap_or(&rest[1..]);
            }
            return rest;
        }
        let mut rest = &text[1..];
        while let Some((&byte, tail)) = rest.split_first() {
            match byte {
                b'"' => return tail,
                b'\n' | b'\r' => return rest,
                b'\\' => rest = tail.get(1..).unwrap_or(&[]),
                _ => rest = tail,
            }
        }
        rest
    }
}

#[cfg(test)]
mod tests {
    use std::future::ready;

    use super::check::writes_to_github;
    use super::*;
    use crate::attachments::StagedRefs;
    use crate::forge::write_timed_out;
    use crate::github::pr::{
        run_gh_maybe_attached, seed_stack_memo, stack_memo_holds, AttachedWrite,
    };
    use crate::github::repo_meta::{repo_meta_holds, seed_repo_meta_entry};

    /// Held by every test that reads the two process-wide caches: `AllRepos` empties one of
    /// them for everyone.
    static CACHES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    // Both caches fold case, so the slugs a write names differ in case from the seeds.
    const LEFT: &str = "Entry-Test/Left";
    const REACHED: &str = "Entry-Test/Reached";
    const OTHER: &str = "Entry-Test/Other";
    const SLUGS: [&str; 3] = [LEFT, REACHED, OTHER];

    fn seed() {
        for slug in SLUGS {
            seed_repo_meta_entry(&slug.to_lowercase());
            seed_stack_memo(&slug.to_lowercase());
        }
    }

    /// The seeded slugs that the metadata cache and the stack memo no longer hold.
    fn lost() -> [Vec<&'static str>; 2] {
        [repo_meta_holds, stack_memo_holds]
            .map(|holds: fn(&str) -> bool| SLUGS.into_iter().filter(|slug| !holds(slug)).collect())
    }

    /// Every reach with what it drops from each cache.
    fn reaches() -> Vec<(Evict<'static>, [Vec<&'static str>; 2])> {
        let moved = |to| Evict::Moved { from: LEFT, to };
        vec![
            (Evict::Nothing, [vec![], vec![]]),
            (Evict::Repo(LEFT), [vec![LEFT], vec![]]),
            (Evict::RepoAndStack(LEFT), [vec![LEFT], vec![LEFT]]),
            (Evict::Stack(LEFT), [vec![], vec![LEFT]]),
            (moved(Some(REACHED)), [vec![LEFT, REACHED], vec![]]),
            (moved(None), [vec![LEFT], vec![]]),
            (Evict::AllRepos, [SLUGS.to_vec(), vec![]]),
        ]
    }

    #[tokio::test]
    async fn a_timed_out_write_drops_its_reach_and_says_it_may_have_landed() {
        let _caches = CACHES.lock().await;
        for (evict, dropped) in reaches() {
            for landed in [
                LandedWrite::Changed,
                LandedWrite::Posted,
                LandedWrite::Saved("comment"),
                LandedWrite::Created("label"),
                LandedWrite::CreatedAfterPush("pull request"),
            ] {
                seed();
                let run = ready(Err::<(), _>(AppError::Timeout(120)));
                let error = gh_write(evict, landed, run).await.unwrap_err();
                assert_eq!(
                    format!("{error:?}"),
                    format!("{:?}", write_timed_out("GitHub", landed, 120)),
                    "{evict:?}"
                );
                assert_eq!(lost(), dropped, "{evict:?}");
            }
        }
        let run = ready(Err::<(), _>(AppError::Timeout(30)));
        let error = gh_write(Evict::Nothing, LandedWrite::Posted, run).await;
        assert_eq!(
            error.unwrap_err().to_string(),
            "GitHub didn't answer in time, so your comment may still have been posted. Check the conversation before posting again.\nGitHub CLI timed out after 30s."
        );
        // A hedge the run built itself takes the noun and keeps its CLI line.
        let hedge = write_timed_out("GitHub", LandedWrite::Changed, 90);
        let saved = LandedWrite::Saved("comment");
        let error = gh_write(Evict::Nothing, saved, ready(Err::<(), _>(hedge))).await;
        assert_eq!(
            format!("{:?}", error.unwrap_err()),
            format!("{:?}", write_timed_out("GitHub", saved, 90))
        );
    }

    #[tokio::test]
    async fn any_other_answer_comes_back_unchanged() {
        let _caches = CACHES.lock().await;
        // (the run's answer, whether the write may have started)
        type Answer = fn() -> AppResult<u8>;
        let answers: [(Answer, bool); 6] = [
            (|| Ok(7), true),
            (|| Err(AppError::Gh("HTTP 422".into())), true),
            (|| Err(AppError::Io(std::io::Error::other("pipe"))), true),
            (|| Err(AppError::InvalidArgument("a name".into())), true),
            (|| Err(AppError::WriteTimedOut("led".into())), true),
            (|| Err(AppError::GhNotFound), false),
        ];
        for (evict, dropped) in reaches() {
            for (answer, started) in answers {
                seed();
                let got = gh_write(evict, LandedWrite::Changed, ready(answer())).await;
                assert_eq!(format!("{got:?}"), format!("{:?}", answer()), "{evict:?}");
                let want = if started {
                    dropped.clone()
                } else {
                    Default::default()
                };
                assert_eq!(lost(), want, "{evict:?}: {got:?}");
            }
        }
    }

    #[tokio::test]
    async fn the_eviction_follows_the_run_and_precedes_the_wording() {
        let _caches = CACHES.lock().await;
        seed();
        let run = async {
            assert!(repo_meta_holds(LEFT), "evicted before the run ended");
            Err::<(), _>(AppError::Timeout(120))
        };
        let word = |error: AppError| {
            assert!(!repo_meta_holds(LEFT), "worded before the eviction");
            AppError::Gh(format!("worded: {error:?}"))
        };
        let error = gh_write_worded(Evict::Repo(LEFT), word, run).await;
        assert_eq!(error.unwrap_err().to_string(), "worded: Timeout(120)");
    }

    /// The refusal of a missing session folder comes before gh runs and still evicts, since
    /// only a missing gh counts as a write that never started.
    #[tokio::test]
    async fn an_attached_write_drops_its_reach_when_its_session_folder_is_gone() {
        let _caches = CACHES.lock().await;
        let base = tempfile::tempdir().unwrap();
        let staged = StagedRefs {
            names: vec!["image-1.png".into()],
            dir: base.path().join("gone"),
        };
        let repo = base.path().to_string_lossy();
        let gone = "image-1.png is no longer attached. Attach it again.";
        for (write, want) in [
            (
                AttachedWrite::PrCreate,
                AppError::Gh(format!(
                    "The branch was pushed, but creating the pull request failed: {gone}"
                )),
            ),
            (AttachedWrite::Post, AppError::InvalidArgument(gone.into())),
        ] {
            seed();
            let run = run_gh_maybe_attached(
                Evict::Repo(LEFT),
                write,
                &repo,
                LEFT,
                &["--version"],
                "text",
                Some(&staged),
            );
            let error = run.await.map(drop).unwrap_err();
            assert_eq!(format!("{error:?}"), format!("{want:?}"));
            assert_eq!(lost(), [vec![LEFT], vec![]], "{write:?}");
        }
    }

    /// A command line with no space inside an argument.
    fn argv(line: &str) -> Vec<&str> {
        line.split_whitespace().collect()
    }

    #[track_caller]
    fn judged(writes: bool, lines: &[&str]) {
        for line in lines {
            let got = writes_to_github(&argv(line), Some("{}"));
            assert_eq!(got, writes, "gh {line}");
        }
    }

    /// Every shape of command line the crate sends to gh but the GraphQL ones, copied from
    /// its call.
    #[test]
    fn the_check_tells_the_crates_writes_from_its_reads() {
        judged(
            true,
            &[
                "api --method POST repos/o/r/issues --input -",
                "api --method PATCH repos/o/r --input -",
                "api --method PUT repos/o/r/topics --input -",
                "api --method PUT repos/o/r/pulls/7/merge -f merge_method=squash",
                "api --method PUT user/starred/o/r",
                "api --method DELETE repos/o/r",
                "api --method POST repos/o/r/actions/runs/7/approve",
                "api --method POST repos/o/r/stacks -F pull_requests[]=1 -F pull_requests[]=2",
                "api -X POST repos/o/r/pulls/7/reviews --input -",
                "api -X PATCH repos/o/r/comments/7 --input -",
                "api -X DELETE repos/o/r/comments/7",
                "issue create --repo o/r --title t --attach a.png --body-file -",
                "issue edit 7 --repo o/r --type Bug",
                "issue comment 7 --repo o/r --body-file -",
                "issue close 7 --repo o/r --reason completed",
                "issue reopen 7 --repo o/r",
                "issue pin 7 --repo o/r",
                "issue unpin 7 --repo o/r",
                "issue lock 7 --repo o/r --reason spam",
                "issue unlock 7 --repo o/r",
                "issue transfer 7 o/s --repo o/r",
                "issue delete 7 --repo o/r --yes",
                "pr create --repo o/r --title t --body-file -",
                "pr edit 7 --repo o/r --add-reviewer a",
                "pr comment 7 --repo o/r --body-file -",
                "pr review 7 --approve --repo o/r --body-file -",
                "pr merge 7 --squash --repo o/r",
                "pr close 7 --repo o/r",
                "pr reopen 7 --repo o/r",
                "pr ready 7 --repo o/r --undo",
                "pr update-branch 7 --repo o/r --rebase",
                "release create v1 --repo o/r --notes-file -",
                "release edit v1 --repo o/r --draft=false",
                "release delete v1 --repo o/r --yes",
                "release upload v1 a.zip --repo o/r --clobber",
                "release delete-asset v1 a.zip --repo o/r --yes",
                "repo create r --source . --remote origin --private",
                "repo edit --add-topic t",
                "repo fork o/r --clone=false",
                "repo fork --remote",
                "run rerun -R o/r 7 --failed",
                "run rerun -R o/r --job 7",
                "run cancel -R o/r 7",
                "secret set N --repo o/r --app actions",
                "secret delete N --repo o/r --app actions",
                "variable set N --repo o/r",
                "variable delete N --repo o/r",
                "workflow run -R o/r ci.yml --ref main --json",
            ],
        );
        judged(
            false,
            &[
                "--version",
                "auth status --json hosts --hostname github.com --active",
                "auth token --hostname github.com",
                "auth switch --hostname github.com --user a",
                "api repos/o/r",
                "api -i rate_limit --hostname=github.com",
                "api --hostname github.com repos/o/r",
                "api user -q .login",
                "api repos/o/r/readme -H Accept:raw",
                "api -H Accept:raw repos/o/r/git/blobs/x",
                "api user/teams --paginate --slurp",
                "api --method GET user/starred/o/r",
                "api --method GET repos/o/r/actions/runs -f per_page=30 -f page=1",
                "api --paginate -X GET user/repos -f per_page=100",
                "api --paginate --slurp -X GET repos/o/r/pulls/7/files -f per_page=100",
                "api --method POST repos/o/r/releases/generate-notes -f tag_name=v1",
                "issue view 7 --repo o/r --json id -q .id",
                "issue list --repo o/r --state open --json number",
                "pr view 7 --repo o/r --json title",
                "pr list --repo o/r --head b --state open --json number",
                "pr diff 7 --repo o/r",
                "pr checkout 7 --repo o/r --branch b --worktree p",
                "release view v1 --repo o/r --json body",
                "release list --repo o/r --limit 100",
                "release download v1 --repo o/r --pattern a.zip --dir d --clobber",
                "repo view o/r --json url",
                "repo set-default o/r",
                "run view -R o/r 7 --log-failed",
                "search prs --involves=@me --state=open",
                "search issues --involves=@me --state=open",
                "workflow list -R o/r --all",
            ],
        );
    }

    #[test]
    fn the_check_reads_ghs_other_spellings_and_doubts_what_it_does_not_know() {
        judged(
            true,
            &[
                "",
                "alias set co x",
                "pr",
                "api --method patch repos/o/r",
                "api -XDELETE repos/o/r",
                "api --method=PUT repos/o/r",
                "api -X=PUT repos/o/r",
                "api -iX PATCH repos/o/r",
                "api repos/o/r/issues -f title=t",
                "api repos/o/r/issues --raw-field=title=t",
                "api repos/o/r/issues --field n=1",
                "api repos/o/r/issues -Fn=1",
                "api repos/o/r/issues --input body.json",
                "api -X GET -X POST repos/o/r/issues",
                "api --method DELETE repos/o/r/releases/generate-notes",
                "api --method POST repos/o/r/releases/generate-notes/x",
                "api --method POST repos/o/r/releases",
            ],
        );
        judged(
            false,
            &[
                "api --method get repos/o/r/issues -f state=open",
                "api -X HEAD repos/o/r",
                "api -X POST -X GET repos/o/r/issues -f state=open",
                "api /repos/o/r/releases/generate-notes -f tag_name=v1",
            ],
        );
    }

    #[test]
    fn a_graphql_call_is_judged_by_its_document() {
        let reads = [
            "query($owner:String!){ repository(owner:$owner){ id } }",
            "query{ viewer{ login } }",
            "{ viewer{ login } }",
            "query mutation{ viewer{ login } }",
            r#"query{ search(query:"mutation"){ nodes{ id } } }"#,
            r#"query{ search(query:"a \" } } mutation{"){ nodes{ id } } }"#,
            r#"query{ search(query:"""a " \""" } } mutation{ """){ nodes{ id } } }"#,
            "# mutation{ a }\nquery{ viewer{ login } } # mutation{ a }",
            "query($mutation:In={a:1}){ mutation:viewer{ subscription:login } }",
            "query{ ...mutation } fragment mutation on User{ login }",
            "",
        ];
        let writes = [
            "mutation($id:ID!){ closeIssue(input:{issueId:$id}){ clientMutationId } }",
            "mutation{ a0: addLabels(input:{x:1}){ clientMutationId } }",
            "\n  # a comment\n  mutation Close{ a }",
            "fragment f on User{ login } mutation{ a{ ...f } }",
            r#"query A{ a(x:"}") } mutation B{ b }"#,
            r#""""{ a block """ mutation{ a }"#,
            "subscription{ a }",
        ];
        for (document, writes) in reads
            .map(|text| (text, false))
            .into_iter()
            .chain(writes.map(|text| (text, true)))
        {
            let field = format!("query={document}");
            for args in [
                &["api", "graphql", "-f", &field, "-f", "q=mutation{a}"][..],
                &["api", "graphql", "-F", "first=30", "-F", &field],
                &["api", "graphql", "--hostname", "h", "--raw-field", &field],
                &["api", "--method", "GET", "graphql", "-f", &field],
            ] {
                assert_eq!(writes_to_github(args, None), writes, "{args:?}");
            }
            let body = serde_json::json!({"query": document, "variables": {"b": "mutation{a}"}});
            let args = argv("api graphql --method POST --input -");
            let got = writes_to_github(&args, Some(&body.to_string()));
            assert_eq!(got, writes, "{body}");
        }
        // No document the check can read: a write.
        for (line, input) in [
            ("api graphql", None),
            ("api graphql -f q=1", None),
            ("api graphql -F query=@q.graphql", None),
            ("api graphql --input q.json", Some(r#"{"query":"{a}"}"#)),
            ("api graphql --input -", None),
            ("api graphql --input -", Some("no json")),
            ("api graphql --input -", Some(r#"[{"query":"{a}"}]"#)),
            ("api graphql --input - -f query={a}", Some("{}")),
        ] {
            assert!(writes_to_github(&argv(line), input), "{line}: {input:?}");
        }
    }

    #[test]
    fn a_refusal_names_the_command_without_fields_or_bodies() {
        for (args, named) in [
            (&["pr", "close", "7", "--repo", "o/r"][..], "gh pr close"),
            (
                &["secret", "set", "s3cret", "--repo", "o/r"],
                "gh secret set",
            ),
            (&["extension", "--flag=s3cret"], "gh extension"),
            (&[], "gh"),
            (
                &["api", "repos/o/r/issues?q=s3cret", "-f", "title=s3cret"],
                "gh api POST repos/o/r/issues",
            ),
            (
                &["api", "-H", "X: s3cret", "-X", "delete", "/repos/o/r"],
                "gh api DELETE repos/o/r",
            ),
            (
                &["api", "graphql", "-f", "query=mutation{s3cret}"],
                "gh api POST graphql",
            ),
            (&["api", "-X", "PUT"], "gh api PUT"),
        ] {
            match refuse_outside_entry(args, None) {
                Err(AppError::InvalidArgument(text)) => assert_eq!(
                    text,
                    format!("{named}: a GitHub write has to go through github::write::gh_write")
                ),
                other => panic!("{args:?}: {other:?}"),
            }
        }
        assert!(refuse_outside_entry(&["pr", "view", "7"], None).is_ok());
    }
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod roster_tests {
    use std::collections::BTreeMap;
    use std::ops::Range;

    use crate::github::repo_meta::tests::rust_sources;
    use crate::source_scan::{spliced, tokens, Kind, Node, Scan};

    /// The functions that run a write for their caller: this module's entries, and every
    /// helper whose first two arguments are the reach and what names the write. A helper
    /// private to one file counts there alone, since its name can be another function
    /// elsewhere; None is every file.
    const ENTRIES: &[(&str, Option<&str>)] = &[
        ("gh_write", None),
        ("gh_write_worded", None),
        ("run_mutation", Some("github/discussion.rs")),
        ("run_mutation_input", Some("github/discussion.rs")),
        ("project_reply", None),
        ("project_write", None),
        ("write_reply", Some("github/project_item_edits.rs")),
        ("write_request", Some("github/project_item_edits.rs")),
        ("run_bulk_documents_with", None),
        ("write_reply", Some("github/project_status_updates.rs")),
        ("write", Some("github/project_status_updates.rs")),
        ("run_gh_maybe_attached", None),
        ("run_gh_api_write", Some("github/pr.rs")),
        ("run_gh_api_write_json", None),
    ];

    /// (file, helper entry, the one entry it calls, whose first two arguments are the
    /// helper's own, or built from them)
    const FORWARDS: &[(&str, &str, EntryCall)] = &[
        (
            "github/discussion.rs",
            "run_mutation",
            ("gh_write", "evict", "landed"),
        ),
        (
            "github/discussion.rs",
            "run_mutation_input",
            ("gh_write", "evict", "landed"),
        ),
        (
            "github/project.rs",
            "project_reply",
            ("gh_write", "evict", "landed"),
        ),
        (
            "github/project.rs",
            "project_write",
            ("project_reply", "evict", "landed"),
        ),
        (
            "github/project_item_edits.rs",
            "write_reply",
            ("gh_write", "evict", "landed"),
        ),
        (
            "github/project_item_edits.rs",
            "write_request",
            ("write_reply", "evict", "landed"),
        ),
        (
            "github/project_item_edits.rs",
            "run_bulk_documents_with",
            ("gh_write", "evict", "landed"),
        ),
        (
            "github/project_status_updates.rs",
            "write_reply",
            ("gh_write", "evict", "landed"),
        ),
        (
            "github/project_status_updates.rs",
            "write",
            ("write_reply", "evict", "landed"),
        ),
        (
            "github/pr.rs",
            "run_gh_maybe_attached",
            ("gh_write_worded", "evict", "|e| after_push_error(e, write)"),
        ),
        (
            "github/pr.rs",
            "run_gh_api_write",
            ("gh_write", "evict", "landed"),
        ),
        (
            "github/pr.rs",
            "run_gh_api_write_json",
            ("gh_write", "evict", "landed"),
        ),
    ];

    /// (entry, its first argument, its second)
    type EntryCall<'a> = (&'a str, &'a str, &'a str);

    /// (file, function, its entry calls in source order)
    type Row<'a> = (&'a str, &'a str, &'a [EntryCall<'a>]);

    /// The commonest calls of a row: one write that moves nothing cached and has no noun.
    const CHANGED: &[EntryCall] = &[("gh_write", "Evict::Nothing", "LandedWrite::Changed")];

    /// The same for a discussion write that sends no text.
    const MUTATED: &[EntryCall] = &[("run_mutation", "Evict::Nothing", "LandedWrite::Changed")];

    /// The same for a board item write whose reply is parsed.
    const REQUESTED: &[EntryCall] = &[("write_request", "Evict::Nothing", "LandedWrite::Changed")];

    /// The roster holds four things about a write: that it goes through the entry, its reach,
    /// its noun, and that its failure and its time-out wording reach the caller. Which command a
    /// write sends, in what order and under what condition, is the function's own logic: that
    /// function's tests hold it, or none does.
    const ROSTER: &[Row] = &[
        (
            "github/lifecycle.rs",
            "gh_repo_set_archived",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        (
            "github/lifecycle.rs",
            "gh_repo_rename",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        (
            "github/lifecycle.rs",
            "gh_repo_set_visibility",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        (
            "github/lifecycle.rs",
            "gh_repo_transfer",
            &[(
                "gh_write",
                "Evict::Moved { from: &slug, to: destination.as_deref() }",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/lifecycle.rs",
            "gh_repo_delete",
            &[("gh_write", "Evict::AllRepos", "LandedWrite::Changed")],
        ),
        ("github/actions.rs", "gh_run_rerun", CHANGED),
        ("github/actions.rs", "gh_run_rerun_job", CHANGED),
        ("github/actions.rs", "gh_run_approve", CHANGED),
        ("github/actions.rs", "gh_run_cancel", CHANGED),
        (
            "github/actions.rs",
            "gh_workflow_run",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Created("workflow run")"#,
            )],
        ),
        (
            "github/collaborators.rs",
            "gh_collaborator_add",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        (
            "github/collaborators.rs",
            "gh_collaborator_remove",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        ("github/collaborators.rs", "gh_invitation_update", CHANGED),
        ("github/collaborators.rs", "gh_invitation_cancel", CHANGED),
        (
            "github/pages.rs",
            "gh_pages_enable",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        ("github/pages.rs", "gh_pages_update", CHANGED),
        (
            "github/pages.rs",
            "gh_pages_disable",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        ("github/rulesets.rs", "gh_ruleset_create", CHANGED),
        ("github/rulesets.rs", "gh_ruleset_update", CHANGED),
        ("github/rulesets.rs", "gh_ruleset_delete", CHANGED),
        ("github/secrets.rs", "gh_secret_set", CHANGED),
        ("github/secrets.rs", "gh_secret_delete", CHANGED),
        ("github/secrets.rs", "gh_variable_set", CHANGED),
        ("github/secrets.rs", "gh_variable_delete", CHANGED),
        ("github/security.rs", "toggle_endpoint", CHANGED),
        (
            "github/security.rs",
            "apply_feature",
            &[
                ("gh_write", "Evict::Repo(slug)", "LandedWrite::Changed"),
                ("gh_write", "Evict::Nothing", "LandedWrite::Changed"),
            ],
        ),
        (
            "forge/github.rs",
            "fork_repo",
            &[(
                "gh_write",
                "Evict::Repo(&source)",
                r#"LandedWrite::Created("fork")"#,
            )],
        ),
        (
            "forge/github.rs",
            "star_repo",
            &[(
                "gh_write",
                r#"Evict::Repo(&format!("{owner}/{name}"))"#,
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/release.rs",
            "gh_release_create",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Created("release")"#,
            )],
        ),
        (
            "github/release.rs",
            "gh_release_edit",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("release")"#,
            )],
        ),
        ("github/release.rs", "gh_release_delete", CHANGED),
        ("github/release.rs", "gh_release_upload_asset", CHANGED),
        ("github/release.rs", "gh_release_delete_asset", CHANGED),
        (
            "github/release.rs",
            "gh_release_sync_updater_notes",
            CHANGED,
        ),
        (
            "github/repo_settings.rs",
            "gh_hook_create",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Created("webhook")"#,
            )],
        ),
        (
            "github/repo_settings.rs",
            "gh_hook_update",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("webhook")"#,
            )],
        ),
        ("github/repo_settings.rs", "gh_hook_delete", CHANGED),
        ("github/repo_settings.rs", "gh_hook_ping", CHANGED),
        ("github/repo_settings.rs", "gh_hook_test", CHANGED),
        ("github/repo_settings.rs", "gh_hook_redeliver", CHANGED),
        (
            "github/repo_settings.rs",
            "gh_repo_settings_update",
            &[
                (
                    "gh_write",
                    "Evict::Repo(&slug)",
                    r#"LandedWrite::Saved("repository settings")"#,
                ),
                (
                    "gh_write",
                    "Evict::Repo(&slug)",
                    r#"LandedWrite::Saved("repository settings")"#,
                ),
            ],
        ),
        (
            "github/discussion.rs",
            "gh_discussion_create",
            &[(
                "run_mutation_input",
                "Evict::Nothing",
                r#"LandedWrite::Created("discussion")"#,
            )],
        ),
        (
            "github/discussion.rs",
            "gh_discussion_add_comment",
            &[(
                "run_mutation_input",
                "Evict::Nothing",
                "LandedWrite::Posted",
            )],
        ),
        ("github/discussion.rs", "gh_discussion_mark_answer", MUTATED),
        (
            "github/discussion.rs",
            "gh_discussion_unmark_answer",
            MUTATED,
        ),
        (
            "github/discussion.rs",
            "gh_discussion_update_comment",
            &[(
                "run_mutation_input",
                "Evict::Nothing",
                r#"LandedWrite::Saved("comment")"#,
            )],
        ),
        (
            "github/discussion.rs",
            "gh_discussion_delete_comment",
            MUTATED,
        ),
        ("github/discussion.rs", "gh_discussion_set_upvote", MUTATED),
        ("github/discussion.rs", "gh_discussion_lock", MUTATED),
        ("github/discussion.rs", "gh_discussion_unlock", MUTATED),
        ("github/discussion.rs", "gh_discussion_close", MUTATED),
        ("github/discussion.rs", "gh_discussion_reopen", MUTATED),
        ("github/discussion.rs", "gh_discussion_delete", MUTATED),
        ("github/project.rs", "gh_edit_item_projects", CHANGED),
        (
            "github/project.rs",
            "gh_create_project",
            &[(
                "project_reply",
                "Evict::Nothing",
                r#"LandedWrite::Created("project")"#,
            )],
        ),
        (
            "github/project.rs",
            "gh_update_project",
            &[(
                "project_write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("project")"#,
            )],
        ),
        (
            "github/project.rs",
            "gh_delete_project",
            &[("project_write", "Evict::Nothing", "LandedWrite::Changed")],
        ),
        (
            "github/project_fields.rs",
            "gh_set_item_field_values",
            CHANGED,
        ),
        (
            "github/project_item_edits.rs",
            "run_bulk_documents",
            &[(
                "run_bulk_documents_with",
                "Evict::Nothing",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/project_item_edits.rs",
            "gh_add_draft_item",
            &[(
                "write_reply",
                "Evict::Nothing",
                r#"LandedWrite::Created("draft")"#,
            )],
        ),
        (
            "github/project_item_edits.rs",
            "gh_add_board_item",
            &[(
                "write_reply",
                "Evict::Nothing",
                r#"LandedWrite::Created("project item")"#,
            )],
        ),
        (
            "github/project_item_edits.rs",
            "gh_update_draft_item",
            &[(
                "write_request",
                "Evict::Nothing",
                r#"LandedWrite::Saved("draft")"#,
            )],
        ),
        (
            "github/project_item_edits.rs",
            "update_draft_fields",
            &[(
                "write_request",
                "Evict::Nothing",
                r#"LandedWrite::Saved("draft")"#,
            )],
        ),
        (
            "github/project_item_edits.rs",
            "gh_convert_draft_item",
            &[(
                "write_request",
                r#"Evict::Repo(&format!("{owner}/{name}"))"#,
                "LandedWrite::Changed",
            )],
        ),
        ("github/project_item_edits.rs", "archive_request", REQUESTED),
        (
            "github/project_item_edits.rs",
            "gh_unarchive_board_item",
            REQUESTED,
        ),
        (
            "github/project_item_edits.rs",
            "gh_remove_board_item",
            REQUESTED,
        ),
        (
            "github/project_item_edits.rs",
            "gh_set_item_position",
            REQUESTED,
        ),
        (
            "github/project_item_edits.rs",
            "gh_add_issue_to_projects",
            &[(
                "write_reply",
                "Evict::Nothing",
                r#"LandedWrite::Created("project item")"#,
            )],
        ),
        (
            "github/project_status_updates.rs",
            "gh_create_project_status_update",
            &[(
                "write_reply",
                "Evict::Nothing",
                r#"LandedWrite::Created("status update")"#,
            )],
        ),
        (
            "github/project_status_updates.rs",
            "gh_update_project_status_update",
            &[(
                "write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("status update")"#,
            )],
        ),
        (
            "github/project_status_updates.rs",
            "gh_delete_project_status_update",
            &[("write", "Evict::Nothing", "LandedWrite::Changed")],
        ),
        (
            "github/project_views.rs",
            "write_view_update",
            &[(
                "project_write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("view")"#,
            )],
        ),
        (
            "github/project_views.rs",
            "gh_create_view",
            &[(
                "project_reply",
                "Evict::Nothing",
                r#"LandedWrite::Created("view")"#,
            )],
        ),
        (
            "github/project_views.rs",
            "gh_delete_view",
            &[("project_write", "Evict::Nothing", "LandedWrite::Changed")],
        ),
        (
            "github/project_views.rs",
            "gh_duplicate_view",
            &[(
                "project_reply",
                "Evict::Nothing",
                r#"LandedWrite::Created("copy")"#,
            )],
        ),
        (
            "github/issue.rs",
            "gh_issue_create",
            &[(
                "gh_write",
                "Evict::Repo(&slug)",
                r#"LandedWrite::Created("issue")"#,
            )],
        ),
        (
            "github/issue.rs",
            "gh_issue_create_attached",
            &[(
                "run_gh_maybe_attached",
                "Evict::Repo(&slug)",
                "AttachedWrite::Create",
            )],
        ),
        (
            "github/issue.rs",
            "gh_issue_comment",
            &[(
                "run_gh_maybe_attached",
                "Evict::Nothing",
                "AttachedWrite::Post",
            )],
        ),
        (
            "github/issue.rs",
            "gh_issue_edit",
            &[(
                "run_gh_api_write_json",
                "Evict::Nothing",
                r#"LandedWrite::Saved("issue")"#,
            )],
        ),
        (
            "github/issue.rs",
            "gh_issue_edit_attached",
            &[(
                "run_gh_maybe_attached",
                "Evict::Nothing",
                "AttachedWrite::IssueEdit",
            )],
        ),
        (
            "github/issue.rs",
            "issue_create_followup",
            &[
                ("gh_write", "Evict::Nothing", "LandedWrite::Changed"),
                ("gh_write", "Evict::Nothing", "LandedWrite::Changed"),
            ],
        ),
        ("github/issue.rs", "gh_issue_set_assignees", CHANGED),
        ("github/issue.rs", "gh_issue_set_milestone", CHANGED),
        ("github/issue.rs", "gh_issue_set_type", CHANGED),
        (
            "github/issue.rs",
            "gh_issue_close",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        (
            "github/issue.rs",
            "gh_issue_reopen",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        ("github/issue.rs", "gh_issue_pin", CHANGED),
        ("github/issue.rs", "gh_issue_unpin", CHANGED),
        ("github/issue.rs", "gh_issue_lock", CHANGED),
        ("github/issue.rs", "gh_issue_unlock", CHANGED),
        ("github/issue.rs", "gh_add_reaction", CHANGED),
        ("github/issue.rs", "gh_remove_reaction", CHANGED),
        (
            "github/issue.rs",
            "gh_issue_transfer",
            &[(
                "gh_write",
                "Evict::Moved { from: &slug, to: destination_slug.as_deref() }",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/issue.rs",
            "gh_issue_delete",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        ("github/issue.rs", "gh_issue_add_sub_issue", CHANGED),
        ("github/issue.rs", "gh_issue_remove_sub_issue", CHANGED),
        ("github/issue.rs", "gh_issue_set_dependency", CHANGED),
        ("github/issue.rs", "gh_issue_create_linked_branch", CHANGED),
        (
            "github/pr.rs",
            "gh_pr_comment",
            &[(
                "run_gh_maybe_attached",
                "Evict::Nothing",
                "AttachedWrite::Post",
            )],
        ),
        (
            "github/pr.rs",
            "gh_stack_create",
            &[(
                "run_gh_api_write",
                "Evict::Stack(&slug)",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/pr.rs",
            "gh_stack_add",
            &[(
                "run_gh_api_write",
                "Evict::Stack(&slug)",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/pr.rs",
            "gh_stack_dissolve",
            &[(
                "run_gh_api_write",
                "Evict::Stack(&slug)",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/pr.rs",
            "gh_pr_edit",
            &[(
                "run_gh_api_write_json",
                "Evict::Stack(&slug)",
                r#"LandedWrite::Saved("pull request")"#,
            )],
        ),
        (
            "github/pr.rs",
            "gh_pr_edit_attached",
            &[(
                "run_gh_maybe_attached",
                "Evict::Stack(&slug)",
                "AttachedWrite::PrEdit",
            )],
        ),
        (
            "github/pr.rs",
            "gh_pr_create_core",
            &[
                (
                    "run_gh_maybe_attached",
                    "Evict::Repo(&parent_slug)",
                    "AttachedWrite::PrCreate",
                ),
                (
                    "run_gh_maybe_attached",
                    "Evict::Repo(&origin_slug)",
                    "AttachedWrite::PrCreate",
                ),
                ("gh_write", "Evict::Nothing", "LandedWrite::Changed"),
            ],
        ),
        (
            "github/pr.rs",
            "gh_pr_add_labels",
            &[(
                "run_gh_api_write_json",
                "Evict::Nothing",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/pr.rs",
            "gh_publish_repo",
            &[
                (
                    "gh_write_worded",
                    "Evict::Nothing",
                    "|e| gh_publish_create_error(name, e)",
                ),
                ("gh_write", "Evict::Nothing", "LandedWrite::Changed"),
            ],
        ),
        (
            "github/pr.rs",
            "gh_repo_set_star",
            &[("gh_write", "Evict::Repo(&slug)", "LandedWrite::Changed")],
        ),
        ("github/pr.rs", "gh_pr_review", CHANGED),
        (
            "github/pr.rs",
            "gh_pr_merge",
            &[(
                "gh_write",
                "Evict::RepoAndStack(&slug)",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/pr.rs",
            "gh_pr_merge_async",
            &[(
                "gh_write",
                "Evict::RepoAndStack(slug)",
                "LandedWrite::Changed",
            )],
        ),
        ("github/pr.rs", "gh_delete_remote_head_branch", CHANGED),
        (
            "github/pr.rs",
            "gh_pr_close",
            &[(
                "gh_write",
                "Evict::RepoAndStack(&slug)",
                "LandedWrite::Changed",
            )],
        ),
        ("github/pr.rs", "gh_pr_update_branch", CHANGED),
        (
            "github/pr.rs",
            "gh_pr_reopen",
            &[(
                "gh_write",
                "Evict::RepoAndStack(&slug)",
                "LandedWrite::Changed",
            )],
        ),
        (
            "github/pr.rs",
            "edit_comment",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("comment")"#,
            )],
        ),
        ("github/pr.rs", "delete_comment", CHANGED),
        (
            "github/pr.rs",
            "edit_review_comment",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("comment")"#,
            )],
        ),
        ("github/pr.rs", "delete_review_comment", CHANGED),
        ("github/pr.rs", "gh_pr_minimize_comment", CHANGED),
        ("github/pr.rs", "gh_pr_unminimize_comment", CHANGED),
        ("github/pr.rs", "gh_pr_discard_pending_review", CHANGED),
        (
            "github/pr.rs",
            "gh_repo_fork",
            &[(
                "gh_write",
                "Evict::AllRepos",
                r#"LandedWrite::Created("fork")"#,
            )],
        ),
        ("github/pr.rs", "gh_pr_set_ready", CHANGED),
        (
            "github/pr.rs",
            "gh_label_create",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Created("label")"#,
            )],
        ),
        ("github/pr.rs", "gh_pr_edit_labels", CHANGED),
        ("github/pr.rs", "set_pr_reviewers", CHANGED),
        (
            "github/pr.rs",
            "commit_comment_create",
            &[("gh_write", "Evict::Nothing", "LandedWrite::Posted")],
        ),
        (
            "github/pr.rs",
            "commit_comment_edit",
            &[(
                "gh_write",
                "Evict::Nothing",
                r#"LandedWrite::Saved("comment")"#,
            )],
        ),
        ("github/pr.rs", "commit_comment_delete", CHANGED),
        (
            "github/pr.rs",
            "thread_create",
            &[("gh_write", "Evict::Nothing", "LandedWrite::Posted")],
        ),
        ("github/pr.rs", "review_submit", CHANGED),
        (
            "github/pr.rs",
            "gh_pr_reply_review_thread",
            &[("gh_write", "Evict::Nothing", "LandedWrite::Posted")],
        ),
        ("github/pr.rs", "gh_pr_resolve_review_thread", CHANGED),
    ];

    /// What tells one entry call of a function from its others, and from a read beside it.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Mark {
        /// A string literal with this value.
        Lit(&'static str),
        /// A string literal that holds this text.
        Holds(&'static str),
        /// A call of the function with this name.
        Call(&'static str),
        /// The variable with this name.
        Names(&'static str),
    }

    impl Mark {
        /// Whether `call` holds it, in any of its arguments.
        fn is_in(self, scan: &Scan, call: &Node) -> bool {
            let lit = |keep: &dyn Fn(&str) -> bool| {
                let lits = scan.lits().in_range(call.at());
                !lits.filter(|lit| lit.value().is_some_and(keep)).is_empty()
            };
            match self {
                Mark::Lit(value) => lit(&|v| v == value),
                Mark::Holds(part) => lit(&|v| v.contains(part)),
                Mark::Call(name) => !scan.calls(name).in_range(call.at()).is_empty(),
                Mark::Names(name) => !scan.paths(name).in_range(call.at()).is_empty(),
            }
        }
    }

    /// (file, function, what the entry call it speaks of holds)
    type Marked = (&'static str, &'static str, Mark);

    /// The entry calls whose error goes to nobody on purpose.
    const DISCARDS: &[Marked] = &[
        // The topics edit after a publish; the create beside it takes `args`.
        ("github/pr.rs", "gh_publish_repo", Mark::Names("edit_args")),
    ];

    /// The functions that also call a runner beside their entry, each with what only its
    /// write holds: that has to lie inside the entry, so the entry can't sit around the read.
    const READERS: &[Marked] = &[
        ("forge/github.rs", "fork_repo", Mark::Call("fork_args")),
        (
            "github/release.rs",
            "gh_release_sync_updater_notes",
            Mark::Lit("upload"),
        ),
        (
            "github/issue.rs",
            "gh_issue_add_sub_issue",
            Mark::Holds("addSubIssue("),
        ),
        (
            "github/issue.rs",
            "gh_issue_create_linked_branch",
            Mark::Holds("createLinkedBranch("),
        ),
        // Not "fork": the entry's noun holds that word wherever the entry sits.
        ("github/pr.rs", "gh_repo_fork", Mark::Lit("--remote")),
        (
            "github/pr.rs",
            "gh_delete_remote_head_branch",
            Mark::Lit("DELETE"),
        ),
        ("github/pr.rs", "gh_pr_merge_async", Mark::Lit("PUT")),
    ];

    /// (file, a name in it)
    type Listed = (&'static str, &'static str);

    /// The functions that run gh inside an entry with a runner that answers `Ok` when gh fails.
    /// Each owes the check: it, or what it hands the output to, reads the exit code and makes a
    /// failure an error.
    const UNCHECKED: &[Listed] = &[
        ("github/pr.rs", "gh_pr_merge"),
        ("github/pr.rs", "gh_label_create"),
        ("github/pr.rs", "run_gh_maybe_attached"),
        ("github/pr.rs", "run_gh_api_write"),
        ("github/pr.rs", "run_gh_api_write_json"),
        ("github/project_item_edits.rs", "run_bulk_documents"),
    ];

    /// What a `map_err` after an entry may take: a function by its name, or a closure by the
    /// function it is written in. Each rewrites gh's own refusals (`Gh`) alone and hands every
    /// other kind on, the entry's time-out among them.
    const MAPPERS: &[Listed] = &[
        ("github/discussion.rs", "discussion_scope_error"),
        ("github/issue.rs", "map_issues_disabled"),
        ("github/pr.rs", "classify_gh_comment_refusal"),
        ("github/project.rs", "project_scope_error"),
        ("github/project_fields.rs", "map_field_write_error"),
        ("github/project_item_edits.rs", "item_edits_scope_error"),
        ("github/project_status_updates.rs", "write_scope_error"),
        ("github/actions.rs", "gh_workflow_run"),
    ];

    /// The lists the source is held to.
    #[derive(Clone)]
    struct Rules {
        entries: Vec<(&'static str, Option<&'static str>)>,
        roster: Vec<Row<'static>>,
        discards: Vec<Marked>,
        readers: Vec<Marked>,
        unchecked: Vec<Listed>,
        mappers: Vec<Listed>,
    }

    impl Rules {
        fn all() -> Rules {
            Rules {
                entries: ENTRIES.to_vec(),
                roster: ROSTER.to_vec(),
                discards: DISCARDS.to_vec(),
                readers: READERS.to_vec(),
                unchecked: UNCHECKED.to_vec(),
                mappers: MAPPERS.to_vec(),
            }
        }

        /// The rules with `file`'s rows alone.
        fn of(file: &str) -> Rules {
            let mut rules = Rules::all();
            rules.roster.retain(|row| row.0 == file);
            rules.discards.retain(|row| row.0 == file);
            rules.readers.retain(|row| row.0 == file);
            rules.unchecked.retain(|row| row.0 == file);
            rules.mappers.retain(|row| row.0 == file);
            rules
        }

        fn is_entry(&self, file: &str, name: &str) -> bool {
            let mut entries = self.entries.iter();
            entries.any(|(entry, only)| *entry == name && only.is_none_or(|f| f == file))
        }
    }

    /// What a read of the source found.
    #[derive(Default)]
    struct Found {
        /// Each function's entry calls, by (file, function).
        calls: BTreeMap<(String, String), Vec<[String; 3]>>,
        faults: Vec<String>,
        /// The rows of `discards` and `readers` that applied.
        used: Vec<Marked>,
        /// The same of `unchecked` and of `mappers`.
        unchecked: Vec<Listed>,
        mappers: Vec<Listed>,
    }

    /// `code` as the roster compares it: its tokens, a trailing comma dropped.
    fn canonical(code: &str) -> String {
        tokens(code).replace(" , }", " }").replace(" , )", " )")
    }

    /// An entry's argument, its `Evict` or `LandedWrite` read without a path prefix.
    fn argument(call: &Node, index: usize) -> String {
        let Some(arg) = call.arg(index) else {
            return "none".into();
        };
        let path = arg.path();
        let bare = ["::Evict::", "::LandedWrite::"]
            .iter()
            .find_map(|ty| path.rfind(ty))
            .map_or(path, |at| &path[at + 2..]);
        canonical(&arg.src().replacen(path, bare, 1))
    }

    /// The byte ranges of the test-only modules and functions in `items`.
    fn test_only(scan: &Scan, items: &[syn::Item], out: &mut Vec<Range<usize>>) {
        for item in items {
            let attrs = match item {
                syn::Item::Mod(m) => &m.attrs,
                syn::Item::Fn(f) => &f.attrs,
                _ => continue,
            };
            let gated = attrs.iter().any(|attr| {
                let code = canonical(&scan.text()[scan.range_of(attr)]);
                code == canonical("#[cfg(test)]") || code.starts_with("# [ cfg ( all ( test ,")
            });
            match item {
                _ if gated => out.push(scan.range_of(item)),
                syn::Item::Mod(m) => {
                    if let Some((_, inner)) = &m.content {
                        test_only(scan, inner, out);
                    }
                }
                _ => {}
            }
        }
    }

    /// What holds `node`, innermost first.
    fn ups<'s>(node: &Node<'s>) -> impl Iterator<Item = Node<'s>> {
        std::iter::successors(node.parent(), |n| n.parent())
    }

    /// The name of the innermost function that holds `node`.
    fn function_of<'s>(node: &Node<'s>) -> &'s str {
        ups(node)
            .find(|n| n.kind() == Kind::Fn)
            .map_or("no function", |n| n.name())
    }

    /// How an entry call's error is kept from its caller, if it is: by a method that can drop
    /// it, on the call or on what holds the call, or by what takes the whole result: a `_`
    /// pattern, a `drop`, an `if let`, a `match` or a let-else. A result bound to a name fits,
    /// whatever is done with it later. A `?` hands the error to the enclosing block, so what
    /// follows it has the value alone, and that block is read instead. Each `map_err` the error
    /// passes on that way is added to `mapped`.
    fn swallowed<'s>(call: &Node<'s>, mapped: &mut Vec<Node<'s>>) -> Option<String> {
        // The methods of a `Result` that leave an error an error.
        const KEEP: [&str; 5] = ["map", "and_then", "map_err", "inspect", "inspect_err"];
        // Three takers whose code may well handle the error, which this scan can't read.
        let taken = |by: &str| {
            Some(format!(
                "{by} takes it; bind the result to a name and handle it there"
            ))
        };
        let chain = call.chain();
        let mut awaited = false;
        for link in chain.iter().take_while(|link| link.kind() != Kind::Try) {
            let passes = match link.kind() {
                Kind::Await => true,
                Kind::MethodCall if awaited => KEEP.contains(&link.name()),
                Kind::MethodCall => {
                    link.name() == "map_err" || (link.name() == "map" && link.args_are(&["drop"]))
                }
                _ => false,
            };
            if !passes {
                return Some(format!("`.{}` follows it", link.name()));
            }
            awaited |= link.kind() == Kind::Await;
            if link.name() == "map_err" {
                mapped.push(*link);
            }
        }
        let outer = chain.last().unwrap_or(call);
        if chain.iter().any(|link| link.kind() == Kind::Try) {
            return handed_up(outer, mapped);
        }
        for up in ups(outer) {
            let holds =
                |part: Option<Node>| part.is_some_and(|part| part.at().contains(&outer.at().start));
            let takes = || holds(up.expr());
            let into = match up.kind() {
                Kind::Fn => break,
                Kind::Try => return handed_up(&up, mapped),
                Kind::MethodCall if holds(up.receiver()) => {
                    if !KEEP.contains(&up.name()) {
                        return Some(format!("`.{}` follows it", up.name()));
                    }
                    if up.name() == "map_err" {
                        mapped.push(up);
                    }
                    None
                }
                Kind::Let => return taken("an `if let`"),
                Kind::Match if takes() => return taken("a `match`"),
                Kind::Local if up.else_body().is_some() && takes() => {
                    return taken("a let-else");
                }
                Kind::Local => up.pat(),
                Kind::Assign => up.lhs().map(|lhs| lhs.text()),
                Kind::Call if up.name() == "drop" => return Some("`drop` takes it".into()),
                _ => None,
            };
            if let Some(into) = into.filter(|into| into.starts_with('_')) {
                return Some(format!("it goes to `{into}`"));
            }
        }
        None
    }

    /// `swallowed` of the block that a `?` at `from` hands its error to, None where that is the
    /// function, whose caller gets it.
    fn handed_up<'s>(from: &Node<'s>, mapped: &mut Vec<Node<'s>>) -> Option<String> {
        let catches = [Kind::Async, Kind::Closure, Kind::TryBlock, Kind::Fn];
        let block = ups(from).find(|up| catches.contains(&up.kind()))?;
        match block.kind() {
            Kind::Fn => None,
            _ => swallowed(&block, mapped),
        }
    }

    /// Adds `text`'s production entry calls to `found`, with each fault the calls show by
    /// themselves. An entry named without being called (passed as a value, imported under
    /// another name) is listed as such, since the call behind it is out of this scan's sight.
    /// `timed_out_write` belongs to the entry alone, so any other mention of it is a fault.
    fn read_entries(rules: &Rules, file: &str, text: &str, found: &mut Found) {
        let is_entry = |name: &str| rules.is_entry(file, name);
        let entries = rules.entries.iter().map(|(entry, _)| *entry);
        let entries: Vec<&str> = entries.filter(|entry| is_entry(entry)).collect();
        let wording = (file != "github/write.rs").then_some("timed_out_write");
        if !entries
            .iter()
            .chain(&wording)
            .any(|name| text.contains(name))
        {
            return;
        }
        let scan = Scan::file(file, text);
        let mut tests = Vec::new();
        test_only(&scan, &scan.ast().items, &mut tests);
        let live = |at: usize| !tests.iter().any(|range| range.contains(&at));
        let mut add = |function: &str, call: [&str; 3]| {
            if !is_entry(function) {
                let key = (file.to_string(), function.to_string());
                let calls = found.calls.entry(key).or_default();
                calls.push(call.map(String::from));
            }
        };
        let mut calls: BTreeMap<&str, Vec<Node>> = BTreeMap::new();
        let mut runners: BTreeMap<&str, Vec<Node>> = BTreeMap::new();
        for node in scan.nodes().iter() {
            let name = node.name();
            let runner = node.kind() == Kind::Path && name.starts_with("run_gh");
            if !(is_entry(name) || runner) || !live(node.at().start) {
                continue;
            }
            let function = function_of(&node);
            if !is_entry(name) {
                runners.entry(function).or_default().push(node);
                continue;
            }
            match node.kind() {
                Kind::Call | Kind::MethodCall => {
                    add(function, [name, &argument(&node, 0), &argument(&node, 1)]);
                    calls.entry(function).or_default().push(node);
                }
                Kind::Path if !node.is_callee() => add(function, [name, "not", "called"]),
                _ => {}
            }
        }
        for entry in &entries {
            for at in scan.idents(entry) {
                if live(at.start) && scan.text()[at.end..].trim_start().starts_with("as ") {
                    add("an import", [entry, "under", "another name"]);
                }
            }
        }
        for at in wording.iter().flat_map(|name| scan.idents(name)) {
            let named = scan.text()[at.clone()].rsplit("::").next();
            if named.map(str::trim) != wording || !live(at.start) {
                continue;
            }
            let holds = |f: &Node| f.at().contains(&at.start);
            let function = scan.nodes().kind(Kind::Fn).filter(holds).last();
            found.faults.push(format!(
                "{file}: {}: `timed_out_write` words a time-out here; the entry does that from \
                 its `LandedWrite`",
                function.map_or("no function", |f| f.name())
            ));
        }
        for (function, calls) in &calls {
            let row_of = |rows: &[Marked], fits: &dyn Fn(Mark) -> bool| {
                let mut rows = rows.iter().copied();
                rows.find(|row| (row.0, row.1) == (file, *function) && fits(row.2))
            };
            let listed = |rows: &[Listed], name: &str| {
                let mut rows = rows.iter().copied();
                rows.find(|row| *row == (file, name))
            };
            for call in calls {
                let mut mapped = Vec::new();
                let how = swallowed(call, &mut mapped);
                for map in mapped {
                    let named = map.arg(0).filter(|arg| arg.kind() == Kind::Path);
                    let name = named.map_or(*function, |arg| arg.path());
                    if let Some(row) = listed(&rules.mappers, name) {
                        found.mappers.push(row);
                        continue;
                    }
                    let taken = named.map_or("a mapper written in place".into(), |arg| {
                        format!("`{}`", arg.path())
                    });
                    found.faults.push(format!(
                        "{file}: {function}: the `map_err` after the entry takes {taken}; take it \
                         out, or, if it rewrites `Gh` errors alone, list it in `MAPPERS`, one \
                         written in place by its function"
                    ));
                }
                let Some(how) = how else {
                    continue;
                };
                match row_of(&rules.discards, &|mark| mark.is_in(&scan, call)) {
                    Some(row) => found.used.push(row),
                    None => found.faults.push(format!(
                        "{file}: {function}: a failed write doesn't reach the caller: {how}"
                    )),
                }
            }
            let inside = |run: &Node| {
                let holds = |call: &Node| {
                    call.at().start <= run.at().start && run.at().end <= call.at().end
                };
                calls.iter().any(holds)
            };
            let runs = || runners.get(function).into_iter().flatten();
            // The runners that answer `Ok` whatever gh's exit code is.
            let unchecked =
                |run: &&Node| run.name().contains("_raw") || run.name() == "run_gh_api_json";
            for run in runs().filter(unchecked).filter(|run| inside(run)) {
                match listed(&rules.unchecked, function) {
                    Some(row) => found.unchecked.push(row),
                    None => found.faults.push(format!(
                        "{file}: {function}: `{}` inside the entry answers `Ok` when gh fails; use \
                         a runner that checks the exit, or, if the function reads the exit itself, \
                         list the function in `UNCHECKED`",
                        run.name()
                    )),
                }
            }
            let Some(run) = runs().find(|run| !inside(run)) else {
                continue;
            };
            match row_of(&rules.readers, &|_| true) {
                None => found.faults.push(format!(
                    "{file}: {function}: `{}` runs outside the entry; write it inside the entry's \
                     arguments, or, if it is a read, list the function in `READERS`",
                    run.name()
                )),
                Some(row) => {
                    found.used.push(row);
                    if !calls.iter().any(|call| row.2.is_in(&scan, call)) {
                        found.faults.push(format!(
                            "{file}: {function}: the entry doesn't hold {:?}",
                            row.2
                        ));
                    }
                }
            }
        }
    }

    /// Every fault in the source, then every difference between it and the rules' rows, in
    /// both directions.
    fn roster_faults(found: Found, rules: &Rules) -> Vec<String> {
        let mut faults = found.faults;
        let mut left = found.calls;
        for (file, function, calls) in &rules.roster {
            let want: Vec<[String; 3]> = calls
                .iter()
                .map(|(entry, reach, noun)| [entry.to_string(), canonical(reach), canonical(noun)])
                .collect();
            match left.remove(&(file.to_string(), function.to_string())) {
                None => faults.push(format!("{file}: {function}: a row without an entry call")),
                Some(got) if got != want => {
                    faults.push(format!(
                        "{file}: {function}: calls {got:?}, its row {want:?}"
                    ));
                }
                Some(_) => {}
            }
        }
        for ((file, function), calls) in left {
            faults.push(format!("{file}: {function}: no row for {calls:?}"));
        }
        for row in rules.discards.iter().chain(&rules.readers) {
            if !found.used.contains(row) {
                faults.push(format!("{}: {}: {:?} excuses nothing", row.0, row.1, row.2));
            }
        }
        for (list, rows, used) in [
            ("UNCHECKED", &rules.unchecked, &found.unchecked),
            ("MAPPERS", &rules.mappers, &found.mappers),
        ] {
            for (file, name) in rows.iter().filter(|row| !used.contains(row)) {
                faults.push(format!(
                    "{file}: {name}: its `{list}` row excuses nothing; take the row out"
                ));
            }
        }
        faults
    }

    /// A write's reach and noun are choices the compiler can't check, so each is stated twice:
    /// at its call and here. Nor does it see an entry whose error is dropped, or one that sits
    /// around a read while the write runs beside it.
    #[test]
    fn every_github_write_states_its_reach_and_its_noun() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        rust_sources(&src.join("github"), &mut files);
        let forge = std::fs::read_to_string(src.join("forge/github.rs")).unwrap();
        files.push(("/src/forge/github.rs".into(), forge));
        let rules = Rules::all();
        let mut found = Found::default();
        for (path, text) in &files {
            let file = path.rsplit_once("/src/").map_or(path.as_str(), |(_, f)| f);
            read_entries(&rules, file, text, &mut found);
        }
        assert_eq!(roster_faults(found, &rules), Vec::<String>::new());
    }

    /// The faults of `text`, read as `file` alone.
    fn faults_of(rules: &Rules, file: &str, text: &str) -> Vec<String> {
        let mut found = Found::default();
        read_entries(rules, file, text, &mut found);
        roster_faults(found, rules)
    }

    /// `source` with the first `from` at or after `function`'s header made `to`.
    #[track_caller]
    fn edited_in(source: &str, function: &str, from: &str, to: &str) -> String {
        let start = source.find(&format!("fn {function}(")).expect(function);
        let at = start + source[start..].find(from).expect(from);
        spliced(source, at..at + from.len(), to)
    }

    #[test]
    fn the_roster_reports_each_difference() {
        let file = "github/lifecycle.rs";
        let source = include_str!("lifecycle.rs").replace("\r\n", "\n");
        let rules = Rules::of(file);
        let faults = |text: &str, roster: &[Row<'static>]| {
            let roster = roster.to_vec();
            faults_of(
                &Rules {
                    roster,
                    ..rules.clone()
                },
                file,
                text,
            )
        };
        let edited = |from: &str, to: &str| {
            let text = source.replacen(from, to, 1);
            assert_ne!(text, source, "{from}");
            faults(&text, &rules.roster)
        };
        let repo = r#"["gh_write", "Evict :: Repo ( & slug )", "LandedWrite :: Changed"]"#;
        let archived = format!("{file}: gh_repo_set_archived");
        assert_eq!(faults(&source, &rules.roster), Vec::<String>::new());

        let stack = repo.replace("Repo", "Stack");
        assert_eq!(
            edited("Evict::Repo(&slug)", "Evict::Stack(&slug)"),
            [format!("{archived}: calls [{stack}], its row [{repo}]")]
        );
        let posted = repo.replace("Changed", "Posted");
        assert_eq!(
            edited("LandedWrite::Changed", "LandedWrite::Posted"),
            [format!("{archived}: calls [{posted}], its row [{repo}]")]
        );
        let end = "    .await?;\n    Ok(())\n}\n";
        let again = "    gh_write(Evict::Repo(&slug), LandedWrite::Changed, x).await?;\n";
        assert_eq!(
            edited(end, &format!("    .await?;\n{again}    Ok(())\n}}\n")),
            [format!(
                "{archived}: calls [{repo}, {repo}], its row [{repo}]"
            )]
        );
        assert_eq!(
            faults(&source, &rules.roster[1..]),
            [format!("{archived}: no row for [{repo}]")]
        );
        let gone: &[Row] = &[(file, "gh_repo_gone", &[])];
        assert_eq!(
            faults(&source, &[&rules.roster, gone].concat()),
            [format!("{file}: gh_repo_gone: a row without an entry call")]
        );

        let before = |item: &str| edited("fn validate_owner", &format!("{item}fn validate_owner"));
        assert_eq!(
            before("fn passes() {\n    let _ = gh_write;\n}\n\n"),
            [format!(
                r#"{file}: passes: no row for [["gh_write", "not", "called"]]"#
            )]
        );
        assert_eq!(
            edited("{gh_write, Evict}", "{gh_write, gh_write as run, Evict}"),
            [format!(
                r#"{file}: an import: no row for [["gh_write", "under", "another name"]]"#
            )]
        );
        // Neither a path prefix nor a call in test code is a difference.
        let test = "#[cfg(test)]\nmod t {\n    fn f() {\n        gh_write(a, b, c);\n    }\n}\n\n";
        assert_eq!(before(test), Vec::<String>::new());
        for (from, to) in [
            ("Evict::Repo(", "crate::github::write::Evict::Repo("),
            ("LandedWrite::Changed", "crate::forge::LandedWrite::Changed"),
        ] {
            assert_eq!(edited(from, to), Vec::<String>::new(), "{to}");
        }
    }

    #[test]
    fn the_roster_reports_an_error_that_does_not_reach_the_caller() {
        let file = "github/actions.rs";
        let source = include_str!("actions.rs").replace("\r\n", "\n");
        let rules = Rules::of(file);
        let (function, end) = ("gh_run_cancel", "\n    .await?;");
        assert_eq!(faults_of(&rules, file, &source), Vec::<String>::new());
        // A mapper listed for the texts that take it, so that they show their own fault alone.
        let mapper = "map_issues_disabled";
        let faults = |text: &str| {
            let mut rules = rules.clone();
            if text.contains(mapper) {
                rules.mappers.push((file, mapper));
            }
            faults_of(&rules, file, text)
        };
        let edited = |from: &str, to: &str| faults(&edited_in(&source, function, from, to));
        let lost = |how: &str| {
            [format!(
                "{file}: {function}: a failed write doesn't reach the caller: {how}"
            )]
        };
        for (from, to, how) in [
            (end, "\n    .await.ok();", "`.ok` follows it"),
            (end, "\n    .await.is_ok();", "`.is_ok` follows it"),
            (end, "\n    .await.or_else(f)?;", "`.or_else` follows it"),
            (end, "\n    .await.map(keep).ok();", "`.ok` follows it"),
            (end, "\n    .map(keep).await?;", "`.map` follows it"),
        ] {
            assert_eq!(edited(from, to), lost(how), "{to}");
        }
        // The entry between what stands before it and what follows it.
        let taken = |lead: &str, tail: &str| {
            let entry = edited_in(&source, function, "gh_write(", &format!("{lead}gh_write("));
            faults(&edited_in(&entry, function, end, tail))
        };
        for (lead, tail, how) in [
            ("let _ = ", ".await;", "it goes to `_`"),
            ("let _ = ", ".await.map(f);", "it goes to `_`"),
            ("let _gone = ", ".await;", "it goes to `_gone`"),
            ("_ = ", ".await;", "it goes to `_`"),
            ("let _ = Some(", ".await);", "it goes to `_`"),
            ("drop(", ".await);", "`drop` takes it"),
            (
                "if let Err(e) = ",
                ".await { log(e) }",
                "an `if let` takes it; bind the result to a name and handle it there",
            ),
            (
                "match ",
                ".await { _ => {} }",
                "a `match` takes it; bind the result to a name and handle it there",
            ),
            (
                "let Ok(_) = ",
                ".await else { return Ok(()) };",
                "a let-else takes it; bind the result to a name and handle it there",
            ),
            // A `?` hands the error to the block around it, which is dropped here.
            (
                "let _ = async { ",
                ".await?; Ok(()) }.await;",
                "it goes to `_`",
            ),
            (
                "async { ",
                ".await?; Ok(()) }.await.ok();",
                "`.ok` follows it",
            ),
            ("let _ = f(|| ", ".await?);", "it goes to `_`"),
            ("let _ = try { ", ".await? };", "it goes to `_`"),
            // A wrapper's own methods.
            ("Box::pin(", ").await.ok();", "`.ok` follows it"),
            ("timeout(d, ", ").await.ok();", "`.ok` follows it"),
            (
                "Box::pin(",
                ").await.map_err(map_issues_disabled).ok()?;",
                "`.ok` follows it",
            ),
            (
                "async { Box::pin(",
                ").await?; Ok(()) }.await.ok();",
                "`.ok` follows it",
            ),
        ] {
            assert_eq!(taken(lead, tail), lost(how), "{lead}{tail}");
        }
        for (lead, tail) in [
            ("let _ = ", ".await?;"),
            ("let _gone = ", ".await?;"),
            ("_ = ", ".await?;"),
            ("drop(", ".await?);"),
            ("match ", ".await? { _ => {} }"),
            ("let kept = ", ".await;"),
            ("match x { _ => ", ".await }"),
            ("let _ = async { ", ".await?; Ok(()) }.await?;"),
            ("let kept = async { ", ".await?; Ok(()) }.await;"),
            ("let text = ", ".await?.stdout_lossy();"),
            ("let _ = ", ".await?.stdout.first().ok();"),
            ("Box::pin(", ").await?;"),
            ("Box::pin(", ").await.map_err(map_issues_disabled)?;"),
            ("let _ = Box::pin(", ").await?.stdout.first().ok();"),
            ("list.push(", ");"),
        ] {
            assert_eq!(taken(lead, tail), Vec::<String>::new(), "{lead}{tail}");
        }
        for to in [
            "\n    .await.map_err(map_issues_disabled).map(drop)?;",
            "\n    .await;",
            "\n    .await.map_err(map_issues_disabled)?;",
            "\n    .await.map(keep)?;",
            "\n    .await.map(|out| out.stdout_lossy())?;",
            "\n    .await.and_then(|out| parse(&out))?;",
            "\n    .await.inspect(log).inspect_err(log)?;",
        ] {
            assert_eq!(edited(end, to), Vec::<String>::new(), "{to}");
        }

        // An excuse holds for the one call its mark names, and only while that call needs it.
        let dropped = edited_in(&source, function, end, "\n    .await.ok();");
        let excused = |mark| Rules {
            discards: vec![(file, function, mark)],
            ..rules.clone()
        };
        let cancel = Mark::Lit("cancel");
        assert_eq!(
            faults_of(&excused(cancel), file, &dropped),
            Vec::<String>::new()
        );
        assert_eq!(
            faults_of(&excused(cancel), file, &source),
            [format!("{file}: {function}: {cancel:?} excuses nothing")]
        );
        let other = Mark::Lit("cance");
        assert_eq!(
            faults_of(&excused(other), file, &dropped),
            [
                lost("`.ok` follows it")[0].clone(),
                format!("{file}: {function}: {other:?} excuses nothing")
            ]
        );

        // The one row there is speaks of the topics edit, not of the create beside it.
        let (file, function) = ("github/pr.rs", "gh_publish_repo");
        let source = include_str!("pr.rs").replace("\r\n", "\n");
        let rules = Rules::of(file);
        assert_eq!(faults_of(&rules, file, &source), Vec::<String>::new());
        let create = "    gh_write_worded(";
        let taken = edited_in(&source, function, create, "    let _ = gh_write_worded(");
        let taken = edited_in(
            &taken,
            function,
            ".await?;\n    gh_publish_push(",
            ".await;\n    gh_publish_push(",
        );
        assert_eq!(
            faults_of(&rules, file, &taken),
            [format!(
                "{file}: {function}: a failed write doesn't reach the caller: it goes to `_`"
            )]
        );
    }

    #[test]
    fn the_roster_reports_a_time_out_worded_beside_the_entry() {
        let file = "github/actions.rs";
        let source = include_str!("actions.rs").replace("\r\n", "\n");
        let again = "\n    .await\n    .map_err(|e| crate::forge::timed_out_write(e, \"GitHub\", \
                     LandedWrite::Posted))?;";
        assert_eq!(
            faults_of(
                &Rules::of(file),
                file,
                &edited_in(&source, "gh_run_cancel", "\n    .await?;", again)
            ),
            [
                format!(
                    "{file}: gh_run_cancel: `timed_out_write` words a time-out here; the entry \
                     does that from its `LandedWrite`"
                ),
                format!("{file}: gh_run_cancel: {IN_PLACE}"),
            ]
        );
    }

    /// The fault of an unchecked runner inside an entry, behind its file, function and name.
    const ANSWERS_OK: &str = "inside the entry answers `Ok` when gh fails; use a runner that \
                              checks the exit, or, if the function reads the exit itself, list \
                              the function in `UNCHECKED`";

    /// The fault of a mapper written in place, behind its file and function.
    const IN_PLACE: &str = "the `map_err` after the entry takes a mapper written in place; take \
                            it out, or, if it rewrites `Gh` errors alone, list it in `MAPPERS`, \
                            one written in place by its function";

    #[test]
    fn the_roster_reports_a_mapper_that_can_reword_the_time_out() {
        let file = "github/release.rs";
        let source = include_str!("release.rs").replace("\r\n", "\n");
        let rules = Rules::of(file);
        assert_eq!(faults_of(&rules, file, &source), Vec::<String>::new());
        let function = "gh_release_create";
        let mapped = |lead: &str, tail: &str| {
            let entry = edited_in(&source, function, "gh_write(", &format!("{lead}gh_write("));
            let text = edited_in(&entry, function, "\n    .await?;", tail);
            faults_of(&rules, file, &text)
        };
        let in_place = ".map_err(|e| AppError::Gh(e.to_string()))";
        for (lead, tail) in [
            ("", format!(".await{in_place}?;")),
            ("Box::pin(", format!(").await{in_place}?;")),
            ("async { ", format!(".await }}.await{in_place}?;")),
            ("async { Ok(", format!(".await?) }}.await{in_place}?;")),
        ] {
            assert_eq!(
                mapped(lead, &tail),
                [format!("{file}: {function}: {IN_PLACE}")],
                "{lead}{tail}"
            );
        }
        let named = IN_PLACE.replacen("a mapper written in place", "`AppError::plain`", 1);
        assert_eq!(
            mapped("", ".await.map_err(AppError::plain)?;"),
            [format!("{file}: {function}: {named}")]
        );
        // Behind the `?` it maps another error.
        let after = format!(".await?.stdout.first().ok_or(x){in_place}?;");
        assert_eq!(mapped("", &after), Vec::<String>::new());
        let mut stale = rules.clone();
        stale.mappers.push((file, function));
        assert_eq!(
            faults_of(&stale, file, &source),
            [format!(
                "{file}: {function}: its `MAPPERS` row excuses nothing; take the row out"
            )]
        );
    }

    #[test]
    fn the_roster_reports_an_unchecked_runner_inside_the_entry() {
        let (file, function) = ("github/repo_settings.rs", "gh_hook_create");
        let source = include_str!("repo_settings.rs").replace("\r\n", "\n");
        let rules = Rules::of(file);
        assert_eq!(faults_of(&rules, file, &source), Vec::<String>::new());
        for run in ["run_gh_input_raw", "run_gh_api_json"] {
            let text = edited_in(&source, function, "run_gh_input(", &format!("{run}("));
            assert_eq!(
                faults_of(&rules, file, &text),
                [format!("{file}: {function}: `{run}` {ANSWERS_OK}")]
            );
        }
        let mut stale = rules.clone();
        stale.unchecked.push((file, function));
        assert_eq!(
            faults_of(&stale, file, &source),
            [format!(
                "{file}: {function}: its `UNCHECKED` row excuses nothing; take the row out"
            )]
        );
    }

    #[test]
    fn the_roster_reports_a_run_beside_the_entry() {
        const WAYS_OUT: &str = "write it inside the entry's arguments, or, if it is a read, list \
                                the function in `READERS`";
        let actions = "github/actions.rs";
        let source = include_str!("actions.rs").replace("\r\n", "\n");
        let rules = Rules::of(actions);
        let beside = |function: &str, run: &str| {
            edited_in(
                &source,
                function,
                "    gh_write(",
                &format!("    {run}\n    gh_write("),
            )
        };
        for (run, name) in [
            ("run_gh(a, b, c).await?;", "run_gh"),
            ("super::runner::run_gh_raw(a, b, c).await?;", "run_gh_raw"),
            ("let run = run_gh_input;", "run_gh_input"),
        ] {
            assert_eq!(
                faults_of(&rules, actions, &beside("gh_run_cancel", run)),
                [format!(
                    "{actions}: gh_run_cancel: `{name}` runs outside the entry; {WAYS_OUT}"
                )]
            );
        }
        // The entry's own run, bound to a name first.
        let scan = Scan::of_fn(actions, &source, "gh_run_cancel");
        let run = scan.calls("run_gh").expect_one().src();
        let named = edited_in(&source, "gh_run_cancel", run, "run");
        let bound = format!("let run = {run};\n    gh_write(");
        assert_eq!(
            faults_of(
                &rules,
                actions,
                &edited_in(&named, "gh_run_cancel", "gh_write(", &bound)
            ),
            [format!(
                "{actions}: gh_run_cancel: `run_gh` runs outside the entry; {WAYS_OUT}"
            )]
        );
        let approve = |part| Rules {
            readers: vec![(actions, "gh_run_approve", Mark::Holds(part))],
            ..rules.clone()
        };
        let text = beside("gh_run_approve", "run_gh(a, b, c).await?;");
        assert_eq!(
            faults_of(&approve("/approve"), actions, &text),
            Vec::<String>::new()
        );
        assert_eq!(
            faults_of(&approve("/deny"), actions, &text),
            [format!(
                r#"{actions}: gh_run_approve: the entry doesn't hold Holds("/deny")"#
            )]
        );

        let forge = "forge/github.rs";
        let source = include_str!("../forge/github.rs").replace("\r\n", "\n");
        let rules = Rules::of(forge);
        assert_eq!(faults_of(&rules, forge, &source), Vec::<String>::new());
        // The entry moved from the fork onto the look at the candidate after it.
        let scan = Scan::of_fn(forge, &source, "fork_repo");
        let entry = scan.calls("gh_write").expect_one();
        let write = entry.arg(2).unwrap().src();
        let read = scan.calls("run_gh_raw").expect_one().src();
        let (first, second) = (entry.arg(0).unwrap().src(), entry.arg(1).unwrap().src());
        let bare = edited_in(&source, "fork_repo", entry.src(), write);
        let around = format!("gh_write({first}, {second}, {read})");
        let moved = edited_in(&bare, "fork_repo", read, &around);
        assert_eq!(
            faults_of(&rules, forge, &moved),
            [
                // That look is a `match`'s scrutinee.
                format!("{forge}: fork_repo: a failed write doesn't reach the caller: a `match` takes it; bind the result to a name and handle it there"),
                format!("{forge}: fork_repo: `run_gh_raw` {ANSWERS_OK}"),
                format!(r#"{forge}: fork_repo: the entry doesn't hold Call("fork_args")"#),
            ]
        );
        let mut unlisted = rules.clone();
        unlisted.readers.clear();
        assert_eq!(
            faults_of(&unlisted, forge, &source),
            [format!(
                "{forge}: fork_repo: `run_gh_raw` runs outside the entry; {WAYS_OUT}"
            )]
        );
        let mut stale = rules.clone();
        stale.readers.push((forge, "star_repo", Mark::Lit("PUT")));
        assert_eq!(
            faults_of(&stale, forge, &source),
            [format!(r#"{forge}: star_repo: Lit("PUT") excuses nothing"#)]
        );
    }

    /// Why the helper of the `FORWARDS` row `(file, helper, want)` doesn't pass on what its
    /// caller gave it, if it doesn't. A parameter named anywhere but in the signature and in
    /// that call counts as a fault, since a `let` of the same name would hide it.
    fn forward_fault(
        rules: &Rules,
        (file, helper, want): (&str, &str, EntryCall),
        source: &str,
    ) -> Result<(), String> {
        let scan = Scan::of_fn(file, source, helper);
        let calls: Vec<[String; 3]> = scan
            .nodes()
            .iter()
            .filter(|node| rules.is_entry(file, node.name()))
            .filter_map(|node| match node.kind() {
                Kind::Call | Kind::MethodCall => {
                    Some([node.name().into(), argument(&node, 0), argument(&node, 1)])
                }
                Kind::Path if !node.is_callee() => {
                    Some([node.name(), "not", "called"].map(String::from))
                }
                _ => None,
            })
            .collect();
        let (entry, reach, noun) = want;
        let want = [entry.to_string(), canonical(reach), canonical(noun)];
        if calls != [want.clone()] {
            return Err(format!("{file}: {helper}: calls {calls:?}, not {want:?}"));
        }
        for name in [reach, noun] {
            if name.chars().all(crate::source_scan::is_ident) {
                let named = scan.idents(name);
                let named = named
                    .iter()
                    .filter(|at| &scan.text()[(*at).clone()] == name);
                let times = named.count();
                if times != 2 {
                    return Err(format!("{file}: {helper}: names `{name}` {times} times"));
                }
            }
        }
        Ok(())
    }

    /// The helper entries without a `FORWARDS` row, and the rows without a helper entry.
    fn unpaired(
        entries: &[(&str, Option<&str>)],
        forwards: &[(&str, &str, EntryCall)],
    ) -> Vec<String> {
        let pairs = |(name, only): (&str, Option<&str>), row: &(&str, &str, EntryCall)| {
            row.1 == name && only.is_none_or(|file| file == row.0)
        };
        let helpers: Vec<_> = entries
            .iter()
            .filter(|entry| !["gh_write", "gh_write_worded"].contains(&entry.0))
            .collect();
        let bare = helpers
            .iter()
            .filter(|entry| forwards.iter().filter(|row| pairs(***entry, row)).count() != 1)
            .map(|entry| format!("{}: not one row", entry.0));
        let stale = forwards
            .iter()
            .filter(|row| !helpers.iter().any(|entry| pairs(**entry, row)))
            .map(|row| format!("{}: {}: no such helper", row.0, row.1));
        bare.chain(stale).collect()
    }

    /// The roster reads a helper's callers, not the helper, so one that dropped the reach or
    /// the noun it was given would pass there.
    #[test]
    fn every_helper_entry_forwards_its_reach_and_its_noun() {
        assert_eq!(unpaired(ENTRIES, FORWARDS), Vec::<String>::new());
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let rules = Rules::all();
        for row in FORWARDS {
            let (file, helper, want) = *row;
            let source = std::fs::read_to_string(src.join(file)).unwrap();
            assert_eq!(forward_fault(&rules, *row, &source), Ok(()));

            let scan = Scan::of_fn(file, &source, helper);
            let body = scan.text();
            let (entry, reach, noun) = want;
            let call = scan.calls(entry).expect_one();
            let callee = call.at().start..call.at().start + entry.len();
            let start = scan.stmts().expect_first().at().start;
            let ahead = |stmt: &str| spliced(body, start..start, &format!("{stmt}\n    "));
            let calls = |got: &[EntryCall]| {
                let shown =
                    |(entry, reach, noun): &EntryCall| [*entry, *reach, *noun].map(canonical);
                let got: Vec<_> = got.iter().map(shown).collect();
                format!("{file}: {helper}: calls {got:?}, not {:?}", shown(&want))
            };
            // A helper that skips the one it should call skips that one's scope hint.
            let other = if entry == "gh_write" {
                "gh_write_worded"
            } else {
                "gh_write"
            };
            let at = |index| call.arg(index).unwrap().at();
            let mut controls = vec![
                (
                    spliced(body, at(0), "Evict::Nothing"),
                    calls(&[(entry, "Evict::Nothing", noun)]),
                ),
                (
                    spliced(body, at(1), "LandedWrite::Changed"),
                    calls(&[(entry, reach, "LandedWrite::Changed")]),
                ),
                (spliced(body, callee, other), calls(&[(other, reach, noun)])),
                (
                    ahead(&format!("{entry}({reach}, {noun}, x).await;")),
                    calls(&[want, want]),
                ),
            ];
            for name in [reach, noun] {
                if name.chars().all(crate::source_scan::is_ident) {
                    controls.push((
                        ahead(&format!("let {name} = x;")),
                        format!("{file}: {helper}: names `{name}` 3 times"),
                    ));
                }
            }
            for (text, fault) in controls {
                assert_eq!(forward_fault(&rules, *row, &text), Err(fault), "{text}");
            }
        }

        let of_two = ("write_reply", Some("github/a.rs"));
        let entries = [
            ("gh_write", None),
            of_two,
            ("write_reply", Some("github/b.rs")),
        ];
        let want = ("gh_write", "evict", "landed");
        assert_eq!(
            unpaired(&entries, &[("github/a.rs", "write_reply", want)]),
            ["write_reply: not one row"]
        );
        assert_eq!(
            unpaired(
                &entries[..2],
                &[
                    ("github/a.rs", "write_reply", want),
                    ("github/b.rs", "write_reply", want),
                ]
            ),
            ["github/b.rs: write_reply: no such helper"]
        );
    }

    /// `std::fs::write` reads as a call of any entry named `write`.
    #[test]
    fn an_entry_private_to_a_file_counts_there_alone() {
        let file = "github/release.rs";
        let source = "fn saves() {\n    std::fs::write(path, notes);\n}\n";
        let writes = |only| {
            let mut rules = Rules::of(file);
            rules.entries.push(("write", only));
            let mut found = Found::default();
            read_entries(&rules, file, source, &mut found);
            let key = (file.to_string(), "saves".into());
            found.calls.remove(&key).unwrap_or_default().len()
        };
        assert_eq!(writes(None), 1);
        assert_eq!(writes(Some(file)), 1);
        assert_eq!(writes(Some("github/project_status_updates.rs")), 0);
    }
}
