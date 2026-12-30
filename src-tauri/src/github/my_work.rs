//! The cross-repo "My work" inbox, GitHub arm: every open pull request and issue
//! involving the signed-in GitHub user, across the page and its optional review read.
//!
//! Shells `gh search issues` and `gh search prs`, so it rides the user's gh CLI
//! auth and never handles a token. Account-scoped — no repo path — because the
//! whole point is the items that live OUTSIDE the checked-out repo.
//!
//! Separate PR searches cover involvement, review requests (including team
//! requests), and reviews on other authors' PRs. Involved issues have their
//! own query because `gh search issues` rejects the PR field `isDraft`.

use std::collections::BTreeSet;
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;

use crate::error::AppResult;
use crate::forge::model::Provider;
use crate::forge::my_work::{
    merge_legs, normalize_updated_at, GithubMyWorkReviews, MyWorkItem, MyWorkLeg, MyWorkPage,
    MyWorkReviewState, MY_WORK_LIMIT,
};
use crate::github::gh_unreadable;
use crate::github::runner::{run_gh, GH_NETWORK_TIMEOUT, GH_TIMEOUT};

/// The `repository` object on a search hit. gh emits `name` and `nameWithOwner`
/// here; only the latter is taken (both wire halves split from it). Optional
/// because the intake shape is untrusted.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhRepoRef {
    #[serde(default)]
    name_with_owner: Option<String>,
}

/// The `author` object on a search hit. gh also emits `id`, `type`, and a
/// snake_case `is_bot` alongside `login`; unknown fields are ignored.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhAuthorRef {
    #[serde(default)]
    login: Option<String>,
}

/// One raw `gh search … --json` hit. Every field is optional so a hit that omits
/// one still deserializes and can be judged by [`item_from_intake`]; a
/// wrong-TYPED field fails the hit's own deserialize and drops it. This intake
/// shape is deliberately separate from the outgoing [`MyWorkItem`].
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhSearchItem {
    #[serde(default)]
    number: Option<u64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    is_pull_request: Option<bool>,
    #[serde(default)]
    is_draft: Option<bool>,
    #[serde(default)]
    repository: Option<GhRepoRef>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    author: Option<GhAuthorRef>,
}

/// The issues leg cannot request `isDraft`: gh 2.94.0 rejects that JSON field
/// on `search issues` (measured), while `search prs` accepts it.
const MY_WORK_ISSUE_FIELDS: &str = "number,title,isPullRequest,repository,updatedAt,url,author";
const MY_WORK_PR_FIELDS: &str =
    "number,title,isPullRequest,repository,updatedAt,url,author,isDraft";

/// GitHub's `involves:` covers authors, assignees, mentions and commenters, but
/// not review requests, which [`REVIEW_REQUESTED_ARGS`] searches separately.
///
/// `--sort updated --order desc` is required, not cosmetic: gh defaults to
/// best-match, so a relevance-ranked `--limit 200` would drop recent items for
/// accounts with more than 200 open hits.
const INVOLVES_PRS_ARGS: &[&str] = &[
    "search",
    "prs",
    "--involves=@me",
    "--state=open",
    "--limit",
    "200",
    "--sort",
    "updated",
    "--order",
    "desc",
    "--json",
    MY_WORK_PR_FIELDS,
];

/// Issues-only, so its JSON fields exclude the rejected `isDraft`. It keeps
/// newest-first ordering for the same per-search cap as the PRs.
const INVOLVES_ISSUES_ARGS: &[&str] = &[
    "search",
    "issues",
    "--involves=@me",
    "--state=open",
    "--limit",
    "200",
    "--sort",
    "updated",
    "--order",
    "desc",
    "--json",
    MY_WORK_ISSUE_FIELDS,
];

/// A team request can match the author's own PR, which belongs in the involves leg.
const REVIEW_REQUESTED_ARGS: &[&str] = &[
    "search",
    "prs",
    "--review-requested=@me",
    "--state=open",
    "--limit",
    "200",
    "--sort",
    "updated",
    "--order",
    "desc",
    "--json",
    MY_WORK_PR_FIELDS,
    "--",
    "-author:@me",
];

/// GitHub counts an author's review replies as reviews on their own PR.
const REVIEWED_BY_ARGS: &[&str] = &[
    "search",
    "prs",
    "--reviewed-by=@me",
    "--state=open",
    "--limit",
    "200",
    "--sort",
    "updated",
    "--order",
    "desc",
    "--json",
    MY_WORK_PR_FIELDS,
    "--",
    "-author:@me",
];

/// Narrow one intake hit to a wire item, or `None` when it can't address
/// anything: a hit without number, title, url, or a splittable `owner/name` has
/// no usable link, so it is dropped rather than rendered broken.
///
/// `default_is_pull_request` applies only when gh omits the field: all PR legs
/// query `gh search prs`, where every hit is a PR, so a blanket `false` would
/// classify those PRs as issues.
fn item_from_intake(raw: GhSearchItem, default_is_pull_request: bool) -> Option<MyWorkItem> {
    let number = raw.number?;
    let title = raw.title.filter(|t| !t.is_empty())?;
    let url = raw.url.filter(|u| !u.trim().is_empty())?;
    let repo_full_name = raw
        .repository
        .and_then(|r| r.name_with_owner)
        .filter(|n| !n.is_empty())?;
    let (owner, name) = repo_full_name.split_once('/')?;
    if owner.is_empty() || name.is_empty() {
        return None;
    }
    let repo_owner = owner.to_string();
    let repo_name = name.to_string();
    // The shared remote-URL host parser, so Enterprise hosts and IPv6 literals
    // are spelled the same here as everywhere else in the app.
    let host = crate::forge::remote_host(&url).unwrap_or_default();
    let is_pull_request = raw.is_pull_request.unwrap_or(default_is_pull_request);
    Some(MyWorkItem {
        provider: Provider::GitHub,
        number,
        title,
        is_pull_request,
        review_state: if is_pull_request {
            MyWorkReviewState::Pending
        } else {
            MyWorkReviewState::None
        },
        is_draft: raw.is_draft.unwrap_or(false),
        repo_full_name,
        repo_owner,
        repo_name,
        host,
        url,
        // gh emits Z-suffixed RFC 3339 already, but the merge compares these as
        // strings ACROSS providers, so every arm folds through the one normalizer.
        updated_at: normalize_updated_at(&raw.updated_at.unwrap_or_default()),
        author_login: raw.author.and_then(|a| a.login).filter(|l| !l.is_empty()),
    })
}

/// A top-level parse failure is an error so unreadable output stays distinct from an empty inbox.
fn search_hits(stdout: &str) -> AppResult<Vec<Value>> {
    serde_json::from_str(stdout).map_err(|e| {
        gh_unreadable(
            "your work items",
            format!("could not parse your GitHub work items: {e}"),
        )
    })
}

fn display_leg(raw: Vec<Value>, default_is_pull_request: bool) -> MyWorkLeg {
    let capped = raw.len() >= MY_WORK_LIMIT;
    MyWorkLeg {
        items: raw
            .into_iter()
            .filter_map(|v| serde_json::from_value::<GhSearchItem>(v).ok())
            .filter_map(|raw| item_from_intake(raw, default_is_pull_request))
            .collect(),
        capped,
    }
}

fn parse_my_work(stdout: &str, default_is_pull_request: bool) -> AppResult<MyWorkLeg> {
    Ok(display_leg(search_hits(stdout)?, default_is_pull_request))
}

struct ReviewMembership {
    urls: BTreeSet<String>,
    incomplete: bool,
}

fn parse_review_leg(stdout: &str) -> AppResult<(MyWorkLeg, ReviewMembership)> {
    let hits = search_hits(stdout)?;
    let mut urls = BTreeSet::new();
    let mut incomplete = hits.len() >= MY_WORK_LIMIT;
    // A hit can identify a PR even when its title or other display fields are unreadable.
    for hit in &hits {
        if let Some(url) = hit["url"].as_str().filter(|url| !url.trim().is_empty()) {
            urls.insert(url.to_owned());
        } else {
            incomplete = true;
        }
    }
    Ok((
        display_leg(hits, true),
        ReviewMembership { urls, incomplete },
    ))
}

#[cfg(test)]
fn review_page(
    involves_prs: MyWorkLeg,
    involves_issues: MyWorkLeg,
    (requested_rows, requested): (MyWorkLeg, ReviewMembership),
    reviewed_by: Option<(MyWorkLeg, ReviewMembership)>,
) -> MyWorkPage {
    let (reviewed_rows, reviewed) = reviewed_by.unzip();
    let mut legs = vec![involves_prs, involves_issues, requested_rows];
    legs.extend(reviewed_rows);
    // The merge keeps the first copy, so every leg must see the same URL sets.
    for item in legs.iter_mut().flat_map(|leg| &mut leg.items) {
        item.review_state = if !item.is_pull_request {
            MyWorkReviewState::None
        } else if requested.urls.contains(&item.url) {
            MyWorkReviewState::Requested
        } else if requested.incomplete {
            MyWorkReviewState::Unknown
        } else if reviewed
            .as_ref()
            .is_some_and(|leg| leg.urls.contains(&item.url))
        {
            MyWorkReviewState::Reviewed
        } else if reviewed.as_ref().is_none_or(|leg| leg.incomplete) {
            MyWorkReviewState::NotRequested
        } else {
            MyWorkReviewState::None
        };
    }
    let mut page = merge_legs(legs, MY_WORK_LIMIT);
    page.truncated |= requested.incomplete || reviewed.is_none_or(|leg| leg.incomplete);
    page
}

fn required_page(
    prs: MyWorkLeg,
    issues: MyWorkLeg,
    (rows, requested): (MyWorkLeg, ReviewMembership),
) -> MyWorkPage {
    let legs = vec![prs, issues, rows];
    let mut cut_urls: BTreeSet<_> = legs
        .iter()
        .flat_map(|leg| leg.items.iter().map(|item| item.url.clone()))
        .collect();
    let mut page = merge_legs(legs, MY_WORK_LIMIT);
    let mut hidden_urls = requested.urls;
    for item in &mut page.items {
        let requested_here = hidden_urls.remove(&item.url);
        cut_urls.remove(&item.url);
        item.review_state = if !item.is_pull_request {
            MyWorkReviewState::None
        } else if requested_here {
            MyWorkReviewState::Requested
        } else if requested.incomplete {
            MyWorkReviewState::Unknown
        } else {
            MyWorkReviewState::Pending
        };
    }
    page.truncated |= requested.incomplete;
    let requested_hidden_urls: Vec<_> = hidden_urls.into_iter().collect();
    page.review_seed.requested_hidden_only_cause =
        !page.truncated && !requested_hidden_urls.is_empty();
    page.truncated |= !requested_hidden_urls.is_empty();
    page.review_seed.requested_incomplete = requested.incomplete;
    page.review_seed.requested_hidden_urls = requested_hidden_urls;
    page.review_seed.cut_urls = cut_urls.into_iter().collect();
    page
}

/// The required page: the involves-PRs, involves-issues and review-requested searches,
/// each on [`GH_NETWORK_TIMEOUT`]. PRs the review-requested search doesn't list come back
/// `Pending` until [`my_work_reviews`] answers, or `Unknown` when that search is incomplete.
pub async fn my_work() -> AppResult<MyWorkPage> {
    my_work_with(search_my_work).await
}

async fn search_my_work(args: &'static [&'static str], timeout: Duration) -> AppResult<String> {
    run_gh(None, args, timeout)
        .await
        .map(|out| out.stdout_lossy())
}

/// The reviewed-by search, run after the page because its rate limit can hold every
/// search, and on the shorter [`GH_TIMEOUT`] so a stall ends the review check sooner.
pub async fn my_work_reviews() -> AppResult<GithubMyWorkReviews> {
    reviews_with(search_my_work).await
}

async fn reviews_with<F>(
    search: impl FnOnce(&'static [&'static str], Duration) -> F,
) -> AppResult<GithubMyWorkReviews>
where
    F: std::future::Future<Output = AppResult<String>>,
{
    let (rows, membership) = parse_review_leg(&search(REVIEWED_BY_ARGS, GH_TIMEOUT).await?)?;
    Ok(GithubMyWorkReviews {
        urls: membership.urls.into_iter().collect(),
        incomplete: membership.incomplete,
        rows: merge_legs(vec![rows], MY_WORK_LIMIT).items,
        limit: MY_WORK_LIMIT,
    })
}

async fn my_work_with<F>(
    search: impl Fn(&'static [&'static str], Duration) -> F,
) -> AppResult<MyWorkPage>
where
    F: std::future::Future<Output = AppResult<String>>,
{
    let involves_prs = parse_my_work(&search(INVOLVES_PRS_ARGS, GH_NETWORK_TIMEOUT).await?, true)?;
    let involves_issues = parse_my_work(
        &search(INVOLVES_ISSUES_ARGS, GH_NETWORK_TIMEOUT).await?,
        false,
    )?;
    let review_requested =
        parse_review_leg(&search(REVIEW_REQUESTED_ARGS, GH_NETWORK_TIMEOUT).await?)?;
    Ok(required_page(
        involves_prs,
        involves_issues,
        review_requested,
    ))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::{
        merge_legs, parse_my_work, parse_review_leg, review_page, MyWorkItem, MyWorkLeg,
        MyWorkPage, MyWorkReviewState, ReviewMembership, INVOLVES_ISSUES_ARGS, INVOLVES_PRS_ARGS,
        MY_WORK_ISSUE_FIELDS, MY_WORK_LIMIT, MY_WORK_PR_FIELDS, REVIEWED_BY_ARGS,
        REVIEW_REQUESTED_ARGS,
    };
    use crate::github::runner::{GH_NETWORK_TIMEOUT, GH_TIMEOUT};
    use serde_json::{json, Value};

    /// A two-leg fold over the neutral N-leg merge — what the merge-semantics
    /// tests below need.
    fn merge_my_work(involves: MyWorkLeg, review_requested: MyWorkLeg) -> MyWorkPage {
        merge_legs(vec![involves, review_requested], MY_WORK_LIMIT)
    }

    /// The old real `gh search issues --include-prs` capture's structure,
    /// hand-reshaped to the issues-leg shape: `isPullRequest` flipped and PR URLs
    /// rewritten as issue URLs. Third-party author logins are stand-ins.
    const GH_FIXTURE: &str = r#"[{"author":{"id":"U_kgDODHf_mg","is_bot":false,"login":"octo-cat","type":"User","url":"https://github.com/octo-cat"},"isPullRequest":false,"number":309,"repository":{"name":"GitDesktop","nameWithOwner":"theBGuy/GitDesktop"},"title":"feat(settings): accent colour and UI font appearance","updatedAt":"2026-09-05T23:21:02Z","url":"https://github.com/theBGuy/GitDesktop/issues/309"},{"author":{"id":"MDM6Qm90NDk2OTkzMzM=","is_bot":false,"login":"dependabot[bot]","type":"Bot","url":"https://github.com/apps/dependabot"},"isPullRequest":false,"number":300,"repository":{"name":"GitDesktop","nameWithOwner":"theBGuy/GitDesktop"},"title":"chore(deps): bump astro from 6.4.8 to 7.1.6","updatedAt":"2026-09-04T15:30:38Z","url":"https://github.com/theBGuy/GitDesktop/issues/300"},{"author":{"id":"MDQ6VXNlcjY4Nzc1OTU=","is_bot":false,"login":"octo-dev","type":"User","url":"https://github.com/octo-dev"},"isPullRequest":false,"number":262,"repository":{"name":"GitDesktop","nameWithOwner":"theBGuy/GitDesktop"},"title":"feat: Markdown preview view for md files present in diffs","updatedAt":"2026-09-05T07:06:45Z","url":"https://github.com/theBGuy/GitDesktop/issues/262"}]"#;

    /// Captured 2026-10-06 with gh 2.94.0: `gh search prs --involves=@me
    /// --state=open --limit 3 --sort updated --order desc --json <MY_WORK_PR_FIELDS>`.
    /// Byte-faithful except the human author's login and profile URL use
    /// `octo-cat` / `https://github.com/octo-cat`; bot and repo names are unchanged.
    const GH_PR_FIXTURE: &str = r#"[{"author":{"id":"MDQ6VXNlcjYwMzA4Njcw","is_bot":false,"login":"octo-cat","type":"User","url":"https://github.com/octo-cat"},"isDraft":false,"isPullRequest":true,"number":512,"repository":{"name":"dispatch","nameWithOwner":"BetaBots-LLC/dispatch"},"title":"chore(deps,ci/cd): refresh runtimes, dependencies, and release tooling","updatedAt":"2026-10-06T16:12:01Z","url":"https://github.com/BetaBots-LLC/dispatch/pull/512"},{"author":{"id":"MDQ6VXNlcjYwMzA4Njcw","is_bot":false,"login":"octo-cat","type":"User","url":"https://github.com/octo-cat"},"isDraft":false,"isPullRequest":true,"number":7,"repository":{"name":"GitDesktopTesting","nameWithOwner":"theBGuy/GitDesktopTesting"},"title":"Add order total helper","updatedAt":"2026-10-06T02:23:11Z","url":"https://github.com/theBGuy/GitDesktopTesting/pull/7"},{"author":{"id":"MDM6Qm90NDk2OTkzMzM=","is_bot":false,"login":"dependabot[bot]","type":"Bot","url":"https://github.com/apps/dependabot"},"isDraft":false,"isPullRequest":true,"number":448,"repository":{"name":"GitDesktop","nameWithOwner":"theBGuy/GitDesktop"},"title":"chore(deps): bump ai from 6.0.292 to 6.0.300","updatedAt":"2026-10-02T11:22:16Z","url":"https://github.com/theBGuy/GitDesktop/pull/448"}]"#;

    #[test]
    fn my_work_maps_the_real_pull_request_fixture() {
        let items = parse_my_work(GH_PR_FIXTURE, true).unwrap().items;
        assert_eq!(items.len(), 3);
        assert!(items.iter().all(|item| item.is_pull_request));
        assert!(items.iter().all(|item| !item.is_draft));
        assert_eq!(serde_json::to_value(&items[0]).unwrap()["isDraft"], false);
    }

    /// Without newest-first ordering the search limit can omit recent items.
    #[test]
    fn args_carry_the_whole_inbox_query() {
        assert!(INVOLVES_PRS_ARGS.starts_with(&["search", "prs"]));
        assert!(INVOLVES_ISSUES_ARGS.starts_with(&["search", "issues"]));
        for args in [INVOLVES_PRS_ARGS, INVOLVES_ISSUES_ARGS] {
            assert!(args.contains(&"--involves=@me"));
        }

        // `involves:` doesn't cover review-requested.
        assert!(REVIEW_REQUESTED_ARGS.starts_with(&["search", "prs"]));
        assert!(REVIEW_REQUESTED_ARGS.contains(&"--review-requested=@me"));
        assert!(REVIEW_REQUESTED_ARGS.ends_with(&["--", "-author:@me"]));
        assert!(REVIEWED_BY_ARGS.starts_with(&["search", "prs"]));
        assert!(REVIEWED_BY_ARGS.contains(&"--reviewed-by=@me"));
        assert!(REVIEWED_BY_ARGS.ends_with(&["--", "-author:@me"]));
        assert_eq!(
            MY_WORK_ISSUE_FIELDS,
            "number,title,isPullRequest,repository,updatedAt,url,author"
        );
        assert!(!MY_WORK_ISSUE_FIELDS
            .split(',')
            .any(|field| field == "isDraft"));
        assert_eq!(
            MY_WORK_PR_FIELDS,
            "number,title,isPullRequest,repository,updatedAt,url,author,isDraft"
        );

        let limit = MY_WORK_LIMIT.to_string();
        for (args, fields) in [
            (INVOLVES_PRS_ARGS, MY_WORK_PR_FIELDS),
            (INVOLVES_ISSUES_ARGS, MY_WORK_ISSUE_FIELDS),
            (REVIEW_REQUESTED_ARGS, MY_WORK_PR_FIELDS),
            (REVIEWED_BY_ARGS, MY_WORK_PR_FIELDS),
        ] {
            let has_pair = |pair: &[&str; 2]| args.windows(2).any(|w| w == pair.as_slice());
            assert!(args.contains(&"--state=open"));
            assert!(!args.contains(&"--include-prs"));
            assert!(has_pair(&["--json", fields]), "{args:?} lost the field set");
            // Newest-first, or the limit truncates by relevance instead of age.
            assert!(
                has_pair(&["--sort", "updated"]),
                "{args:?} lost --sort updated"
            );
            assert!(has_pair(&["--order", "desc"]), "{args:?} lost --order desc");
            assert!(
                has_pair(&["--limit", limit.as_str()]),
                "{args:?} limit must match MY_WORK_LIMIT",
            );
        }
    }

    fn search_json(numbers: &[u64], is_pr: bool, capped: bool) -> String {
        let mut hits: Vec<_> = numbers.iter().map(|number| json!({
            "number": number, "title": "t", "repository": {"nameWithOwner": "org/repo"},
            "url": format!("https://github.com/org/repo/{}/{number}", if is_pr { "pull" } else { "issues" }),
        })).collect();
        if capped {
            hits.resize(MY_WORK_LIMIT, hits[0].clone());
        }
        json!(hits).to_string()
    }

    fn reviews(numbers: &[u64], capped: bool) -> (MyWorkLeg, ReviewMembership) {
        parse_review_leg(&search_json(numbers, true, capped)).unwrap()
    }

    fn prs(numbers: &[u64]) -> MyWorkLeg {
        parse_my_work(&search_json(numbers, true, false), true).unwrap()
    }

    fn row(page: &MyWorkPage, number: u64) -> &MyWorkItem {
        page.items
            .iter()
            .find(|item| item.number == number)
            .expect("row survives the merge")
    }

    #[tokio::test]
    async fn searches_stop_at_the_first_required_failure() {
        let order = [
            INVOLVES_PRS_ARGS,
            INVOLVES_ISSUES_ARGS,
            REVIEW_REQUESTED_ARGS,
        ];
        for (index, failed) in order.iter().enumerate() {
            let calls = &std::cell::RefCell::new(Vec::new());
            let page = super::my_work_with(|args, _| async move {
                calls.borrow_mut().push(args);
                tokio::task::yield_now().await;
                if args == *failed {
                    return Err(super::gh_unreadable("search", "rate limit".into()));
                }
                let body = if args == INVOLVES_PRS_ARGS {
                    search_json(&[1], true, false)
                } else if args == INVOLVES_ISSUES_ARGS {
                    search_json(&[2], false, false)
                } else {
                    search_json(&[3], true, false)
                };
                Ok(body)
            })
            .await;
            assert_eq!(*calls.borrow(), order[..=index], "search order");
            assert!(page.is_err());
        }
    }

    #[tokio::test]
    async fn an_unparsable_required_search_ends_the_load() {
        let required = [
            INVOLVES_PRS_ARGS,
            INVOLVES_ISSUES_ARGS,
            REVIEW_REQUESTED_ARGS,
        ];
        for (index, unreadable) in required.iter().enumerate() {
            let calls = &std::cell::RefCell::new(Vec::new());
            let page = super::my_work_with(|args, _| async move {
                calls.borrow_mut().push(args);
                if args == *unreadable {
                    return Ok("not json".to_owned());
                }
                Ok(search_json(&[1], args != INVOLVES_ISSUES_ARGS, false))
            })
            .await;
            assert!(page.is_err(), "{unreadable:?} parsed as a page");
            assert_eq!(*calls.borrow(), required[..=index], "search order");
        }
    }

    /// The three required searches run in order, each on [`GH_NETWORK_TIMEOUT`].
    #[tokio::test]
    async fn page_searches_run_in_order_with_the_network_timeout() {
        let calls = &std::cell::RefCell::new(Vec::new());
        super::my_work_with(|args, timeout| async move {
            calls.borrow_mut().push((args, timeout));
            Ok(search_json(&[1], args != INVOLVES_ISSUES_ARGS, false))
        })
        .await
        .unwrap();
        assert_eq!(
            *calls.borrow(),
            [
                (INVOLVES_PRS_ARGS, GH_NETWORK_TIMEOUT),
                (INVOLVES_ISSUES_ARGS, GH_NETWORK_TIMEOUT),
                (REVIEW_REQUESTED_ARGS, GH_NETWORK_TIMEOUT),
            ],
            "required search order"
        );
    }

    #[tokio::test]
    async fn reviews_search_uses_only_the_short_budget_and_propagates_failures() {
        let read = |body| {
            super::reviews_with(move |args, timeout| {
                assert_eq!((args, timeout), (REVIEWED_BY_ARGS, GH_TIMEOUT));
                std::future::ready(body)
            })
        };
        let facts = read(Ok(search_json(&[1], true, false))).await.unwrap();
        assert_eq!(facts.urls, [facts.rows[0].url.clone()]);
        assert_eq!(facts.rows[0].review_state, MyWorkReviewState::Pending);
        assert!(read(Ok("not json".into())).await.is_err());
        assert!(
            read(Err(super::gh_unreadable("search", "rate limit".into())))
                .await
                .is_err()
        );
    }

    #[test]
    fn a_new_request_wins_over_a_review_on_the_involves_copy() {
        let mut involves = prs(&[1]);
        involves.items[0].title = "involves copy".into();
        let page = review_page(
            involves,
            prs(&[]),
            reviews(&[1], false),
            Some(reviews(&[1], false)),
        );
        assert_eq!(page.items.len(), 1);
        assert_eq!(row(&page, 1).title, "involves copy");
        assert_eq!(row(&page, 1).review_state, MyWorkReviewState::Requested);
    }

    #[test]
    fn review_membership_survives_dropped_display_fields() {
        let requested =
            parse_review_leg(r#"[{"url":"https://github.com/org/repo/pull/1"}]"#).unwrap();
        let reviewed =
            parse_review_leg(r#"[{"url":"https://github.com/org/repo/pull/2","number":"bad"}]"#)
                .unwrap();
        let page = review_page(prs(&[1, 2, 3]), prs(&[]), requested, Some(reviewed));
        assert_eq!(row(&page, 1).review_state, MyWorkReviewState::Requested);
        assert_eq!(row(&page, 2).review_state, MyWorkReviewState::Reviewed);
        assert_eq!(row(&page, 3).review_state, MyWorkReviewState::None);
    }

    #[test]
    fn an_unidentified_review_hit_makes_only_absence_uncertain() {
        for hit in [
            json!({}),
            json!({"url":null}),
            json!({"url":3}),
            json!({"url":" "}),
        ] {
            let hits = json!([{"url":"https://github.com/org/repo/pull/1"}, hit]).to_string();
            let requested = parse_review_leg(&hits).unwrap();
            let page = review_page(
                prs(&[1, 2]),
                prs(&[]),
                requested,
                Some(reviews(&[2], false)),
            );
            assert_eq!(
                row(&page, 2).review_state,
                MyWorkReviewState::Unknown,
                "{hit}"
            );
            assert_eq!(row(&page, 1).review_state, MyWorkReviewState::Requested);
            assert!(page.truncated, "unidentified requested hit: {hit}");
            let reviewed = parse_review_leg(&hits).unwrap();
            let page = review_page(prs(&[1, 2]), prs(&[]), reviews(&[], false), Some(reviewed));
            assert_eq!(
                row(&page, 2).review_state,
                MyWorkReviewState::NotRequested,
                "{hit}"
            );
            assert_eq!(row(&page, 1).review_state, MyWorkReviewState::Reviewed);
            assert!(page.truncated, "unidentified reviewed-by hit: {hit}");
        }
    }

    #[test]
    fn a_reviewed_only_pull_request_appears_as_reviewed() {
        let page = review_page(
            prs(&[]),
            prs(&[]),
            reviews(&[], false),
            Some(reviews(&[1], false)),
        );
        assert_eq!(row(&page, 1).review_state, MyWorkReviewState::Reviewed);
        assert!(!page.truncated);
    }

    #[test]
    fn absence_from_two_complete_searches_means_no_review_relation() {
        let page = review_page(
            prs(&[1]),
            prs(&[]),
            reviews(&[], false),
            Some(reviews(&[], false)),
        );
        assert_eq!(row(&page, 1).review_state, MyWorkReviewState::None);
    }

    #[test]
    fn unreadable_reviewed_search_keeps_rows_and_the_exact_requested_answer() {
        let reviewed = parse_review_leg("not json").ok();
        let page = review_page(
            prs(&[1]),
            parse_my_work(&search_json(&[2], false, false), false).unwrap(),
            reviews(&[3], false),
            reviewed,
        );
        assert_eq!(row(&page, 1).review_state, MyWorkReviewState::NotRequested);
        assert_eq!(row(&page, 2).review_state, MyWorkReviewState::None);
        assert_eq!(row(&page, 3).review_state, MyWorkReviewState::Requested);
        assert_eq!(page.items.len(), 3);
        assert!(page.truncated);
    }

    #[test]
    fn a_capped_reviewed_search_only_confirms_its_own_hits() {
        let reviewed = reviews(&[2], true);
        let page = review_page(prs(&[1]), prs(&[]), reviews(&[], false), Some(reviewed));
        assert_eq!(row(&page, 1).review_state, MyWorkReviewState::NotRequested);
        assert_eq!(row(&page, 2).review_state, MyWorkReviewState::Reviewed);
        assert!(page.truncated);
    }

    #[test]
    fn a_capped_requested_search_leaves_outside_rows_unknown() {
        for reviewed in [Some(reviews(&[2], false)), None] {
            let requested = reviews(&[1], true);
            let page = review_page(prs(&[2]), prs(&[]), requested, reviewed);
            assert_eq!(row(&page, 1).review_state, MyWorkReviewState::Requested);
            assert_eq!(row(&page, 2).review_state, MyWorkReviewState::Unknown);
            assert!(page.truncated);
        }
    }

    #[test]
    fn issues_have_no_review_relation_even_when_their_url_is_in_a_review_search() {
        let hits = search_json(&[1], false, false);
        let issues = parse_my_work(&hits, false).unwrap();
        let requested = parse_review_leg(&hits).unwrap();
        let page = review_page(prs(&[]), issues, requested, None);
        assert!(!row(&page, 1).is_pull_request);
        assert_eq!(row(&page, 1).review_state, MyWorkReviewState::None);
    }

    /// The involves and review legs share this narrowing, so a blank link drops the hit on both.
    #[test]
    fn intake_drops_a_whitespace_only_url_and_keeps_a_real_one() {
        let mut hits: Value = serde_json::from_str(&pull_hits(&[1])).unwrap();
        let read = |hit: &Value| {
            super::item_from_intake(serde_json::from_value(hit.clone()).unwrap(), true)
        };
        assert_eq!(
            read(&hits[0]).map(|item| item.url),
            Some("https://github.com/org/repo/pull/1".to_owned())
        );
        for blank in ["", " ", "\t\n"] {
            hits[0]["url"] = json!(blank);
            assert!(read(&hits[0]).is_none(), "{blank:?} kept");
        }
    }

    fn pull_hits(numbers: &[u64]) -> String {
        search_json(numbers, true, false)
    }

    fn url_only(number: u64) -> Value {
        json!({"url":format!("https://github.com/org/repo/pull/{number}")})
    }

    fn read_required(raw: &[String; 3]) -> (MyWorkLeg, MyWorkLeg, (MyWorkLeg, ReviewMembership)) {
        (
            parse_my_work(&raw[0], true).unwrap(),
            parse_my_work(&raw[1], false).unwrap(),
            parse_review_leg(&raw[2]).unwrap(),
        )
    }

    async fn phase_case(
        name: &str,
        raw: [String; 3],
        reviewed: Option<String>,
        d7_reference_truncated: Option<bool>,
        expected: [&str; 3],
    ) {
        use crate::forge::my_work::projections;
        let (prs, issues, requested) = read_required(&raw);
        let page = super::required_page(prs, issues, requested);
        projections::check(name, "page", projections::page(&page), expected[0]);
        let facts = super::reviews_with(|_, _| {
            std::future::ready(
                reviewed
                    .clone()
                    .ok_or_else(|| super::gh_unreadable("search", "rate limit".into())),
            )
        })
        .await;
        let wire = match facts {
            Ok(facts) => {
                json!({"urls":facts.urls,"incomplete":facts.incomplete,"limit":facts.limit,"rows":projections::rows(&facts.rows)})
            }
            Err(_) => json!({"failed":true}),
        };
        projections::check(name, "facts", wire, expected[1]);
        let (prs, issues, requested) = read_required(&raw);
        let reference = review_page(
            prs,
            issues,
            requested,
            reviewed.and_then(|s| parse_review_leg(&s).ok()),
        );
        let final_page = projections::final_page(&reference);
        if let Some(old_flag) = d7_reference_truncated {
            let expected: Value = serde_json::from_str(expected[2]).unwrap();
            assert_eq!(final_page["rows"], expected["rows"], "{name}:final");
            assert_eq!(
                reference.truncated, old_flag,
                "{name}:single-pass truncated"
            );
        } else {
            projections::check(name, "final", final_page, expected[2]);
        }
    }

    #[tokio::test]
    async fn two_phase_github_equivalence() {
        let empty = || pull_hits(&[]);
        let issue_hits = || search_json(&[2], false, false);
        let hidden = || json!([url_only(1)]).to_string();
        let unidentified = || json!([url_only(1), {}]).to_string();
        let changed_hit = |field: &str, value: Value| {
            let mut hits: Value = serde_json::from_str(&pull_hits(&[1])).unwrap();
            hits[0][field] = value;
            hits.to_string()
        };
        phase_case(
            "gh:reviewed-fails",
            [pull_hits(&[1]), issue_hits(), pull_hits(&[3])],
            None,
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/issues/2",false,"","none"],["https://github.com/org/repo/pull/3",true,"","requested"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:reviewed-fails:page
                r#"{"failed":true}"#, // tp:gh:reviewed-fails:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","notRequested"],["https://github.com/org/repo/issues/2","none"],["https://github.com/org/repo/pull/3","requested"]],"truncated":true}"#, // tp:gh:reviewed-fails:final
            ],
        )
        .await;
        phase_case(
            "gh:request-wins",
            [pull_hits(&[1]), empty(), pull_hits(&[1])],
            Some(pull_hits(&[1])),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","requested"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:request-wins:page
                r#"{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}"#, // tp:gh:request-wins:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","requested"]],"truncated":false}"#, // tp:gh:request-wins:final
            ],
        )
        .await;
        phase_case(
            "gh:dropped-display-fields",
            [pull_hits(&[1, 2, 3]), empty(), hidden()],
            Some(json!([{"url":url_only(2)["url"],"number":"bad"}]).to_string()),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","requested"],["https://github.com/org/repo/pull/2",true,"","pending"],["https://github.com/org/repo/pull/3",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:dropped-display-fields:page
                r#"{"urls":["https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[]}"#, // tp:gh:dropped-display-fields:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","requested"],["https://github.com/org/repo/pull/2","reviewed"],["https://github.com/org/repo/pull/3","none"]],"truncated":false}"#, // tp:gh:dropped-display-fields:final
            ],
        )
        .await;
        phase_case(
            "gh:unidentified-requested-hit",
            [pull_hits(&[1, 2]), empty(), unidentified()],
            Some(pull_hits(&[2])),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","requested"],["https://github.com/org/repo/pull/2",true,"","unknown"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:unidentified-requested-hit:page
                r#"{"urls":["https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]]}"#, // tp:gh:unidentified-requested-hit:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","requested"],["https://github.com/org/repo/pull/2","unknown"]],"truncated":true}"#, // tp:gh:unidentified-requested-hit:final
            ],
        )
        .await;
        phase_case(
            "gh:unidentified-reviewed-hit",
            [pull_hits(&[1, 2]), empty(), empty()],
            Some(unidentified()),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/pull/2",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:unidentified-reviewed-hit:page
                r#"{"urls":["https://github.com/org/repo/pull/1"],"incomplete":true,"limit":200,"rows":[]}"#, // tp:gh:unidentified-reviewed-hit:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","reviewed"],["https://github.com/org/repo/pull/2","notRequested"]],"truncated":true}"#, // tp:gh:unidentified-reviewed-hit:final
            ],
        )
        .await;
        phase_case(
            "gh:reviewed-only",
            [empty(), empty(), empty()],
            Some(pull_hits(&[1])),
            None,
            [
                r#"{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:reviewed-only:page
                r#"{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}"#, // tp:gh:reviewed-only:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","reviewed"]],"truncated":false}"#, // tp:gh:reviewed-only:final
            ],
        )
        .await;
        phase_case(
            "gh:absent-from-both",
            [pull_hits(&[1]), empty(), empty()],
            Some(empty()),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:absent-from-both:page
                r#"{"urls":[],"incomplete":false,"limit":200,"rows":[]}"#, // tp:gh:absent-from-both:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","none"]],"truncated":false}"#, // tp:gh:absent-from-both:final
            ],
        )
        .await;
        phase_case(
            "gh:unreadable-reviewed",
            [pull_hits(&[1]), issue_hits(), pull_hits(&[3])],
            Some("not json".into()),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/issues/2",false,"","none"],["https://github.com/org/repo/pull/3",true,"","requested"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:unreadable-reviewed:page
                r#"{"failed":true}"#, // tp:gh:unreadable-reviewed:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","notRequested"],["https://github.com/org/repo/issues/2","none"],["https://github.com/org/repo/pull/3","requested"]],"truncated":true}"#, // tp:gh:unreadable-reviewed:final
            ],
        )
        .await;
        phase_case(
            "gh:capped-reviewed",
            [pull_hits(&[1]), empty(), empty()],
            Some(search_json(&[2], true, true)),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:capped-reviewed:page
                r#"{"urls":["https://github.com/org/repo/pull/2"],"incomplete":true,"limit":200,"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]]}"#, // tp:gh:capped-reviewed:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","notRequested"],["https://github.com/org/repo/pull/2","reviewed"]],"truncated":true}"#, // tp:gh:capped-reviewed:final
            ],
        )
        .await;
        phase_case(
            "gh:capped-requested",
            [pull_hits(&[2]), empty(), search_json(&[1], true, true)],
            Some(pull_hits(&[2])),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"],["https://github.com/org/repo/pull/1",true,"","requested"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:capped-requested:page
                r#"{"urls":["https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]]}"#, // tp:gh:capped-requested:facts
                r#"{"rows":[["https://github.com/org/repo/pull/2","unknown"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}"#, // tp:gh:capped-requested:final
            ],
        )
        .await;
        phase_case(
            "gh:capped-requested:failed",
            [pull_hits(&[2]), empty(), search_json(&[1], true, true)],
            None,
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"],["https://github.com/org/repo/pull/1",true,"","requested"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:capped-requested:failed:page
                r#"{"failed":true}"#, // tp:gh:capped-requested:failed:facts
                r#"{"rows":[["https://github.com/org/repo/pull/2","unknown"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}"#, // tp:gh:capped-requested:failed:final
            ],
        )
        .await;
        phase_case(
            "gh:issue-in-review-search",
            [empty(), issue_hits(), issue_hits()],
            None,
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/issues/2",false,"","none"]],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:issue-in-review-search:page
                r#"{"failed":true}"#, // tp:gh:issue-in-review-search:facts
                r#"{"rows":[["https://github.com/org/repo/issues/2","none"]],"truncated":true}"#, // tp:gh:issue-in-review-search:final
            ],
        )
        .await;
        phase_case(
            "gh:hidden-requested",
            [empty(), empty(), hidden()],
            Some(empty()),
            Some(false),
            [
                r#"{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:hidden-requested:page
                r#"{"urls":[],"incomplete":false,"limit":200,"rows":[]}"#, // tp:gh:hidden-requested:facts
                r#"{"rows":[],"truncated":true}"#, // tp:gh:hidden-requested:final
            ],
        )
        .await;
        phase_case(
            "gh:hidden-requested:failed",
            [empty(), empty(), hidden()],
            None,
            Some(true),
            [
                r#"{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:hidden-requested:failed:page
                r#"{"failed":true}"#, // tp:gh:hidden-requested:failed:facts
                r#"{"rows":[],"truncated":true}"#, // tp:gh:hidden-requested:failed:final
            ],
        )
        .await;
        phase_case(
            "gh:hidden-requested-late-row",
            [empty(), empty(), hidden()],
            Some(pull_hits(&[1])),
            Some(false),
            [
                r#"{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:hidden-requested-late-row:page
                r#"{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}"#, // tp:gh:hidden-requested-late-row:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","requested"]],"truncated":false}"#, // tp:gh:hidden-requested-late-row:final
            ],
        )
        .await;
        phase_case(
            "gh:hidden-requested-late-row:failed",
            [empty(), empty(), hidden()],
            None,
            Some(true),
            [
                r#"{"rows":[],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":true,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:hidden-requested-late-row:failed:page
                r#"{"failed":true}"#, // tp:gh:hidden-requested-late-row:failed:facts
                r#"{"rows":[],"truncated":true}"#, // tp:gh:hidden-requested-late-row:failed:final
            ],
        )
        .await;
        phase_case(
            "gh:hidden-requested-plus-cap",
            [search_json(&[2], true, true), empty(), hidden()],
            Some(pull_hits(&[1])),
            Some(true),
            [
                r#"{"rows":[["https://github.com/org/repo/pull/2",true,"","pending"]],"truncated":true,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:hidden-requested-plus-cap:page
                r#"{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"]]}"#, // tp:gh:hidden-requested-plus-cap:facts
                r#"{"rows":[["https://github.com/org/repo/pull/2","none"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}"#, // tp:gh:hidden-requested-plus-cap:final
            ],
        )
        .await;
        phase_case(
            "gh:hidden-reviewed",
            [empty(), empty(), empty()],
            Some(hidden()),
            Some(false),
            [
                r#"{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:hidden-reviewed:page
                r#"{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[]}"#, // tp:gh:hidden-reviewed:facts
                r#"{"rows":[],"truncated":true}"#, // tp:gh:hidden-reviewed:final
            ],
        )
        .await;
        phase_case(
            "gh:late-issue-typed",
            [empty(), empty(), empty()],
            Some(changed_hit("isPullRequest", json!(false))),
            Some(false),
            [
                r#"{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:late-issue-typed:page
                r#"{"urls":["https://github.com/org/repo/pull/1"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",false,"","none"]]}"#, // tp:gh:late-issue-typed:facts
                r#"{"rows":[["https://github.com/org/repo/pull/1","none"]],"truncated":false}"#, // tp:gh:late-issue-typed:final
            ],
        )
        .await;
        phase_case(
            "gh:blank-url-reviewed-row",
            [empty(), empty(), empty()],
            Some(changed_hit("url", json!(" "))),
            Some(true),
            [
                r#"{"rows":[],"truncated":false,"seed":{"requestedIncomplete":false,"requestedHiddenUrls":[],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:blank-url-reviewed-row:page
                r#"{"urls":[],"incomplete":true,"limit":200,"rows":[]}"#, // tp:gh:blank-url-reviewed-row:facts
                r#"{"rows":[],"truncated":true}"#, // tp:gh:blank-url-reviewed-row:final
            ],
        )
        .await;
        phase_case(
            "gh:urlless-plus-hidden-requested",
            [pull_hits(&[2]), empty(), unidentified()],
            Some(pull_hits(&[1, 2])),
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:urlless-plus-hidden-requested:page
                r#"{"urls":["https://github.com/org/repo/pull/1","https://github.com/org/repo/pull/2"],"incomplete":false,"limit":200,"rows":[["https://github.com/org/repo/pull/1",true,"","pending"],["https://github.com/org/repo/pull/2",true,"","pending"]]}"#, // tp:gh:urlless-plus-hidden-requested:facts
                r#"{"rows":[["https://github.com/org/repo/pull/2","unknown"],["https://github.com/org/repo/pull/1","requested"]],"truncated":true}"#, // tp:gh:urlless-plus-hidden-requested:final
            ],
        )
        .await;
        phase_case(
            "gh:urlless-plus-hidden-requested:failed",
            [pull_hits(&[2]), empty(), unidentified()],
            None,
            None,
            [
                r#"{"rows":[["https://github.com/org/repo/pull/2",true,"","unknown"]],"truncated":true,"seed":{"requestedIncomplete":true,"requestedHiddenUrls":["https://github.com/org/repo/pull/1"],"requestedHiddenOnlyCause":false,"cutUrls":[],"reviewerClearUrls":[],"pendingHosts":[]}}"#, // tp:gh:urlless-plus-hidden-requested:failed:page
                r#"{"failed":true}"#, // tp:gh:urlless-plus-hidden-requested:failed:facts
                r#"{"rows":[["https://github.com/org/repo/pull/2","unknown"]],"truncated":true}"#, // tp:gh:urlless-plus-hidden-requested:failed:final
            ],
        )
        .await;
    }

    #[tokio::test]
    async fn reviewed_rows_at_the_page_cut_match_the_single_pass_reference() {
        let numbers: Vec<_> = (1..=MY_WORK_LIMIT as u64).collect();
        let required = pull_hits(&numbers);
        let extra_number = MY_WORK_LIMIT as u64 + 1;
        let extra_url = url_only(extra_number)["url"].as_str().unwrap().to_owned();
        let mut extra: Value = serde_json::from_str(&pull_hits(&[extra_number])).unwrap();
        for (timestamp, wins) in [
            ("2026-01-01T00:00:00Z", true),
            ("", false),
            ("yesterday", false),
        ] {
            extra[0]["updatedAt"] = json!(timestamp);
            let facts = super::reviews_with(|_, _| std::future::ready(Ok(extra.to_string())))
                .await
                .unwrap();
            assert_eq!(facts.urls, std::slice::from_ref(&extra_url));
            assert_eq!(facts.limit, MY_WORK_LIMIT);
            assert_eq!(facts.rows.len(), 1);
            assert_eq!(
                facts.rows[0].updated_at,
                super::normalize_updated_at(timestamp)
            );
            assert_eq!(facts.rows[0].review_state, MyWorkReviewState::Pending);
            let raw = [required.clone(), pull_hits(&[]), pull_hits(&[])];
            let (prs, issues, requested) = read_required(&raw);
            let page = super::required_page(prs, issues, requested);
            assert_eq!(page.items.len(), MY_WORK_LIMIT);
            assert!(page.review_seed.cut_urls.is_empty());
            let (prs, issues, requested) = read_required(&raw);
            let reference = review_page(
                prs,
                issues,
                requested,
                Some(parse_review_leg(&extra.to_string()).unwrap()),
            );
            let mut expected = numbers.clone();
            if wins {
                expected.pop();
                expected.insert(0, extra_number);
            }
            assert_eq!(
                reference.items.iter().map(|i| i.number).collect::<Vec<_>>(),
                expected
            );
            assert!(reference.truncated);
        }

        let raw = [required, pull_hits(&[]), pull_hits(&[extra_number])];
        let (prs, issues, requested) = read_required(&raw);
        let page = super::required_page(prs, issues, requested);
        assert!(page.truncated);
        assert_eq!(
            page.review_seed.requested_hidden_urls,
            page.review_seed.cut_urls
        );
        assert_eq!(page.review_seed.cut_urls, [extra_url]);
        assert!(!page.review_seed.requested_hidden_only_cause);
        assert!(page
            .items
            .iter()
            .all(|row| row.review_state == MyWorkReviewState::Pending));
        assert_eq!(
            page.items.iter().map(|i| i.number).collect::<Vec<_>>(),
            numbers
        );
        for (reviewed, state) in [
            (
                Some(reviews(&[extra_number], false)),
                MyWorkReviewState::None,
            ),
            (None, MyWorkReviewState::NotRequested),
        ] {
            let (prs, issues, requested) = read_required(&raw);
            let reference = review_page(prs, issues, requested, reviewed);
            assert!(reference.truncated);
            assert!(reference.items.iter().all(|row| row.review_state == state));
            assert_eq!(
                reference.items.iter().map(|i| i.number).collect::<Vec<_>>(),
                numbers
            );
        }
    }

    #[test]
    fn not_requested_is_camel_case_on_the_item() {
        let page = review_page(prs(&[1]), prs(&[]), reviews(&[], false), None);
        assert_eq!(
            serde_json::to_value(row(&page, 1)).unwrap()["reviewState"],
            "notRequested"
        );
    }

    /// The frontend mirrors this wire shape field-for-field, so the serialized
    /// key set is pinned here rather than trusted to the `rename_all` attribute.
    #[test]
    fn fixture_serializes_to_the_camel_case_wire_shape() {
        let items = parse_my_work(GH_FIXTURE, false).unwrap().items;
        assert_eq!(items.len(), 3);

        let wire = serde_json::to_value(&items[0]).unwrap();
        let obj = wire.as_object().unwrap();
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "authorLogin",
                "host",
                "isDraft",
                "isPullRequest",
                "number",
                "provider",
                "repoFullName",
                "repoName",
                "repoOwner",
                "reviewState",
                "title",
                "updatedAt",
                "url",
            ]
        );
        assert_eq!(
            wire,
            json!({
                "provider": "github",
                "number": 309,
                "title": "feat(settings): accent colour and UI font appearance",
                "isPullRequest": false,
                "reviewState": "none",
                "isDraft": false,
                "repoFullName": "theBGuy/GitDesktop",
                "repoOwner": "theBGuy",
                "repoName": "GitDesktop",
                "host": "github.com",
                "url": "https://github.com/theBGuy/GitDesktop/issues/309",
                // gh's `…SSZ` is zero-padded to the merge's fixed width.
                "updatedAt": "2026-09-05T23:21:02.000Z",
                "authorLogin": "octo-cat",
            })
        );

        // An issue keeps `isPullRequest: false`, and a bracketed bot login rides
        // through unchanged.
        assert!(items
            .iter()
            .all(|item| !item.is_pull_request && !item.is_draft));
        assert_eq!(items[1].author_login.as_deref(), Some("dependabot[bot]"));

        // The items ride inside the page envelope, whose own three keys the
        // frontend reads by name.
        let page = serde_json::to_value(MyWorkPage {
            items,
            truncated: true,
            review_seed: Default::default(),
        })
        .unwrap();
        let mut page_keys: Vec<&str> = page
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        page_keys.sort_unstable();
        assert_eq!(page_keys, ["items", "reviewSeed", "truncated"]);
        assert_eq!(page.get("truncated").and_then(Value::as_bool), Some(true));
        assert_eq!(page.pointer("/items/0"), Some(&wire));
    }

    #[test]
    fn my_work_derives_owner_name_and_host() {
        let raw = json!([
            // A dotted owner is a legal GitHub login and must survive the split.
            {
                "number": 1, "title": "dotted", "isPullRequest": false,
                "repository": {"nameWithOwner": "my.org/repo"},
                "url": "https://github.com/my.org/repo/issues/1",
                "updatedAt": "2026-01-01T00:00:00Z", "author": {"login": "a"}
            },
            // Enterprise: the host comes from the item URL, not a constant.
            {
                "number": 2, "title": "enterprise", "isPullRequest": true,
                "repository": {"nameWithOwner": "acme/tools"},
                "url": "https://github.acme.com:8443/acme/tools/pull/2",
                "updatedAt": "2026-01-02T00:00:00Z", "author": {"login": "b"}
            },
        ])
        .to_string();
        let items = parse_my_work(&raw, false).unwrap().items;
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].repo_owner, "my.org");
        assert_eq!(items[0].repo_name, "repo");
        assert_eq!(items[0].host, "github.com");
        assert_eq!(items[1].repo_owner, "acme");
        assert_eq!(items[1].repo_name, "tools");
        assert_eq!(items[1].host, "github.acme.com");
    }

    #[test]
    fn my_work_drops_unaddressable_hits_without_sinking_the_batch() {
        let good = json!({
            "number": 7, "title": "keeper", "isPullRequest": true,
            "repository": {"nameWithOwner": "octo/repo"},
            "url": "https://github.com/octo/repo/pull/7",
            "updatedAt": "2026-01-01T00:00:00Z", "author": {"login": "octo"}
        });
        let drops = [
            // No `/` in nameWithOwner: nothing to address the repo with.
            json!({"number": 1, "title": "t", "repository": {"nameWithOwner": "noslash"},
                   "url": "https://github.com/x/y/issues/1"}),
            json!({"number": 2, "title": "t", "repository": {"nameWithOwner": ""},
                   "url": "https://github.com/x/y/issues/2"}),
            json!({"number": 3, "title": "t", "url": "https://github.com/x/y/issues/3"}),
            // Missing number / title / url.
            json!({"title": "t", "repository": {"nameWithOwner": "x/y"},
                   "url": "https://github.com/x/y/issues/4"}),
            json!({"number": 5, "repository": {"nameWithOwner": "x/y"},
                   "url": "https://github.com/x/y/issues/5"}),
            json!({"number": 6, "title": "t", "repository": {"nameWithOwner": "x/y"}}),
            // A field of the wrong type sinks only its own hit.
            json!({"number": "eight", "title": "t", "repository": {"nameWithOwner": "x/y"},
                   "url": "https://github.com/x/y/issues/8"}),
        ];

        for drop in &drops {
            let batch = Value::Array(vec![drop.clone(), good.clone()]);
            let items = parse_my_work(&batch.to_string(), false).unwrap().items;
            assert_eq!(items.len(), 1, "should have dropped only {drop}");
            assert_eq!(items[0].number, 7);
        }
    }

    #[test]
    fn my_work_models_a_missing_author_as_absent() {
        // A ghost author and no `updatedAt` — neither is required to address the
        // item, so both degrade instead of dropping the hit.
        let raw = json!([{
            "number": 1, "title": "ghost", "isPullRequest": false,
            "repository": {"nameWithOwner": "octo/repo"},
            "url": "https://github.com/octo/repo/issues/1",
            "author": null
        }])
        .to_string();
        let items = parse_my_work(&raw, false).unwrap().items;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].author_login, None);
        // Absent, not a fabricated timestamp.
        assert_eq!(items[0].updated_at, "");
    }

    #[test]
    fn my_work_maps_draft_status_on_a_pull_request_leg() {
        let raw = json!([
            {"number": 1, "title": "draft", "isDraft": true,
             "repository": {"nameWithOwner": "octo/repo"},
             "url": "https://github.com/octo/repo/pull/1"},
            {"number": 2, "title": "omitted",
             "repository": {"nameWithOwner": "octo/repo"},
             "url": "https://github.com/octo/repo/pull/2"},
        ]);
        let items = parse_my_work(&raw.to_string(), true).unwrap().items;
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|item| item.is_pull_request));
        assert!(items[0].is_draft);
        assert!(!items[1].is_draft);
        assert_eq!(serde_json::to_value(&items[0]).unwrap()["isDraft"], true);
        assert_eq!(serde_json::to_value(&items[1]).unwrap()["isDraft"], false);
    }

    #[test]
    fn my_work_distinguishes_an_empty_inbox_from_unreadable_output() {
        let empty = parse_my_work("[]", false).unwrap();
        assert!(empty.items.is_empty());
        assert!(!empty.capped);
        assert!(parse_my_work("not json", false).is_err());
        assert!(parse_my_work("{\"items\":[]}", false).is_err());
    }

    /// `gh search prs` hits are PRs by construction, so an omitted
    /// `isPullRequest` on that leg must NOT fall back to "issue" — that would
    /// file every review-requested PR under the wrong kind.
    #[test]
    fn my_work_classifies_the_review_requested_leg_as_pull_requests() {
        let raw = json!([
            // gh 2.94.0 does emit `isPullRequest` on `gh search prs` (measured),
            // so the leg default is a belt-and-braces path — pin both.
            {"number": 1, "title": "explicit", "isPullRequest": true,
             "repository": {"nameWithOwner": "octo/repo"},
             "url": "https://github.com/octo/repo/pull/1",
             "updatedAt": "2026-01-01T00:00:00Z"},
            {"number": 2, "title": "omitted",
             "repository": {"nameWithOwner": "octo/repo"},
             "url": "https://github.com/octo/repo/pull/2",
             "updatedAt": "2026-01-02T00:00:00Z"},
        ])
        .to_string();

        let review_leg = parse_my_work(&raw, true).unwrap().items;
        assert!(
            review_leg.iter().all(|i| i.is_pull_request),
            "{review_leg:?}"
        );

        // The involves-issues leg keeps the opposite default: there an omitted flag
        // really can mean an issue.
        let involves_leg = parse_my_work(&raw, false).unwrap().items;
        assert!(involves_leg[0].is_pull_request);
        assert!(!involves_leg[1].is_pull_request);
    }

    #[test]
    fn merge_dedupes_by_url_and_orders_newest_first() {
        let item = |n: u64, url: &str, updated: &str| {
            let raw = json!([{
                "number": n, "title": "t", "isPullRequest": true,
                "repository": {"nameWithOwner": "octo/repo"},
                "url": url, "updatedAt": updated
            }])
            .to_string();
            parse_my_work(&raw, true).unwrap().items.pop().unwrap()
        };

        let shared = "https://github.com/octo/repo/pull/300";
        let involves = vec![
            item(
                309,
                "https://github.com/octo/repo/pull/309",
                "2026-09-05T23:21:02Z",
            ),
            item(300, shared, "2026-09-04T15:30:38Z"),
        ];
        // #300 is in BOTH legs (review-requested AND involving) — the real
        // overlap observed against gh; #2 is review-requested only, the whole
        // reason the review-requested leg exists.
        let review_requested = vec![
            item(300, shared, "2026-09-04T15:30:38Z"),
            item(
                2,
                "https://github.com/octo/other/pull/2",
                "2026-09-06T00:00:00Z",
            ),
        ];

        // Neither leg came near its cap, so nothing here is truncation.
        let leg = |items: Vec<MyWorkItem>| MyWorkLeg {
            items,
            capped: false,
        };
        let page = merge_my_work(leg(involves), leg(review_requested));
        assert_eq!(page.items.len(), 3, "the shared URL should appear once");
        assert_eq!(
            page.items.iter().map(|i| i.number).collect::<Vec<_>>(),
            [2, 309, 300],
            "merged page must be newest-first ACROSS both legs",
        );
        assert_eq!(page.items.iter().filter(|i| i.url == shared).count(), 1);
        // A union well under the cap is the whole inbox.
        assert!(!page.truncated);
    }

    /// The union can overshoot the per-leg limit, so the merge is where the wire
    /// contract's one-page promise is actually kept.
    #[test]
    fn merge_truncates_the_union_to_one_page() {
        let leg = |prefix: &str, count: usize, base: u32| {
            let raw: Vec<Value> = (0..count)
                .map(|i| {
                    json!({
                        "number": i + 1, "title": "t", "isPullRequest": true,
                        "repository": {"nameWithOwner": "octo/repo"},
                        "url": format!("https://github.com/octo/{prefix}/pull/{i}"),
                        // Descending within the leg, and the `a` leg is newer.
                        "updatedAt": format!("2026-{base:02}-01T00:{:02}:00Z", 59 - i % 60),
                    })
                })
                .collect();
            parse_my_work(&Value::Array(raw).to_string(), true).unwrap()
        };
        let empty = || parse_my_work("[]", true).unwrap();

        let page = merge_my_work(leg("a", MY_WORK_LIMIT, 9), leg("b", MY_WORK_LIMIT, 1));
        assert_eq!(
            page.items.len(),
            MY_WORK_LIMIT,
            "400 distinct hits must cap at 200"
        );
        assert!(page.truncated, "an over-limit union must report truncation");
        // Truncation keeps the NEWEST page, not the first leg wholesale.
        assert!(
            page.items
                .windows(2)
                .all(|w| w[0].updated_at >= w[1].updated_at),
            "truncated page must still be newest-first",
        );
        assert_eq!(page.items[0].updated_at, "2026-09-01T00:59:00.000Z");

        // A leg that filled its own `--limit` IS the truncation event, even
        // though the page lands exactly on the cap and never overshoots it —
        // gh had no way to tell us what it left behind.
        let at_limit = merge_my_work(leg("a", MY_WORK_LIMIT, 9), empty());
        assert_eq!(at_limit.items.len(), MY_WORK_LIMIT);
        assert!(
            at_limit.truncated,
            "a leg that came back full may have had more"
        );

        // The review-requested leg's cap is its own truncation event — the
        // disjunction's second arm must hold without the first.
        let b_capped = merge_my_work(empty(), leg("b", MY_WORK_LIMIT, 1));
        assert!(b_capped.truncated, "either leg's full page reports the cap");

        // One short of the cap, gh returned everything it had.
        let under = merge_my_work(leg("a", MY_WORK_LIMIT - 1, 9), empty());
        assert_eq!(under.items.len(), MY_WORK_LIMIT - 1);
        assert!(!under.truncated);
    }

    /// The reachable arm the union's length can never see: a leg fills its cap,
    /// dropped hits shrink it below the limit, and the merged page arrives short
    /// while items are still missing from the server.
    #[test]
    fn merge_reports_a_capped_leg_whose_page_arrives_short() {
        let mut raw: Vec<Value> = (0..MY_WORK_LIMIT - 5)
            .map(|i| {
                json!({
                    "number": i + 1, "title": "t", "isPullRequest": true,
                    "repository": {"nameWithOwner": "octo/repo"},
                    "url": format!("https://github.com/octo/repo/pull/{i}"),
                    "updatedAt": "2026-09-01T00:00:00Z",
                })
            })
            .collect();
        // Five unaddressable hits: gh still counted them against the limit.
        raw.extend((0..5).map(|_| json!({"number": 1, "title": "t"})));
        assert_eq!(raw.len(), MY_WORK_LIMIT);

        let capped = parse_my_work(&Value::Array(raw).to_string(), true).unwrap();
        assert_eq!(capped.items.len(), MY_WORK_LIMIT - 5, "five hits dropped");

        let page = merge_my_work(capped, parse_my_work("[]", true).unwrap());
        assert_eq!(page.items.len(), MY_WORK_LIMIT - 5);
        assert!(
            page.truncated,
            "a short page from a capped leg still hides items"
        );
    }
}
