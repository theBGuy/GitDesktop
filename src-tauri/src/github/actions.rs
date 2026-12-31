//! GitHub Actions support, driven through the `gh` CLI (`gh run …` /
//! `gh workflow …`). Read views list and inspect workflow runs; mutations
//! re-run, cancel, and manually dispatch workflows. All repo-scoped via the
//! working directory, like the PR commands.

use std::collections::HashMap;
use std::ops::RangeInclusive;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::github::gh_unreadable;
use crate::github::runner::{
    gh_auth_epoch, gh_host_for_repo, gh_output_ok, run_gh, run_gh_cached_get,
    run_gh_cached_get_raw_on_host, run_gh_input, run_gh_on_host, run_gh_raw, GhOutput,
    GH_NETWORK_TIMEOUT,
};
use crate::github::workflow_inputs::{parse_workflow_dispatch_inputs, WorkflowInput};

// Job ids can exceed JS's safe integer range, so the frontend handles them as
// strings — serialize the u64 as a string here.
fn id_to_string<S>(id: &u64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    serializer.serialize_str(&id.to_string())
}

/// gh emits `null` for a not-yet-decided conclusion (and timestamps that
/// haven't happened); fold those into "" so the frontend sees a plain string.
fn de_null_string<'de, D>(d: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(d)?.unwrap_or_default())
}

/// The numeric twin of [`de_null_string`]: an explicit `null` where a REST id is
/// expected folds to 0 rather than failing the whole page's parse.
fn de_null_u64<'de, D>(d: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<u64>::deserialize(d)?.unwrap_or_default())
}

/// The list twin of [`de_null_u64`]: an explicit `null` where a REST array is expected
/// reads as empty rather than failing the enclosing envelope's parse.
fn de_null_vec<'de, D, T>(d: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(d)?.unwrap_or_default())
}

fn validate_ref(name: &str) -> AppResult<()> {
    if name.is_empty() || name.starts_with('-') {
        return Err(AppError::InvalidArgument(format!("invalid ref: {name}")));
    }
    Ok(())
}

/// Longest event, status or actor value accepted; real ones are far shorter.
const MAX_RUN_FACET_BYTES: usize = 200;

/// The provider-neutral check on the event, status and actor facets: a control char (an
/// argv hazard) or whitespace (never valid there) is refused. The branch is left to each
/// arm's own check, so any branch name git allows still filters.
pub(crate) fn validate_run_filters(f: &RunFilters) -> AppResult<()> {
    for (facet, value) in [
        ("event", &f.event),
        ("status", &f.status),
        ("actor", &f.actor),
    ] {
        let Some(v) = value else { continue };
        if v.trim().is_empty()
            || v.len() > MAX_RUN_FACET_BYTES
            || v.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(AppError::InvalidArgument(format!(
                "invalid {facet} filter: {v:?}"
            )));
        }
    }
    Ok(())
}

fn validate_head_sha(sha: &str) -> AppResult<String> {
    if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::InvalidArgument(format!(
            "Invalid head sha: {sha}"
        )));
    }
    Ok(sha.to_ascii_lowercase())
}

/// One workflow run in the list view.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    #[serde(rename(serialize = "id", deserialize = "databaseId"))]
    pub id: u64,
    #[serde(default)]
    pub number: u64,
    #[serde(default)]
    pub display_title: String,
    /// "queued" | "in_progress" | "completed" | "waiting" | "requested" | "pending".
    #[serde(default)]
    pub status: String,
    /// "success" | "failure" | "cancelled" | … ; "" while still running.
    #[serde(default, deserialize_with = "de_null_string")]
    pub conclusion: String,
    #[serde(default)]
    pub workflow_name: String,
    /// The workflow this run belongs to, so a run row can re-dispatch its own
    /// workflow without a name lookup. 0 on providers with no per-workflow
    /// concept (GitLab pipelines, Bitbucket pipelines).
    #[serde(default)]
    pub workflow_database_id: u64,
    #[serde(default)]
    pub head_branch: String,
    #[serde(default)]
    pub event: String,
    #[serde(default)]
    pub created_at: String,
    /// When the run actually started executing (after any queue wait); paired
    /// with `updated_at` (≈ completion for a finished run) this gives run
    /// duration for the Insights Actions trend, with no extra API call.
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub head_sha: String,
    /// Who started the run, where the provider's list payload says: GitHub's
    /// `actor.login`, Bitbucket's pipeline `creator`; always `None` on GitLab.
    #[serde(default)]
    pub actor: Option<RunActor>,
}

/// A run's starter. `id` is what the provider's actor facet filters on (the GitHub
/// login, the braced Bitbucket uuid), `name` what a row shows.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunActor {
    pub name: String,
    pub id: String,
}

/// Server-side facets for one page of runs. Every field is optional and a default
/// value reproduces the unfiltered read; a provider that can't honour a facet refuses
/// the request rather than returning an unfiltered page.
#[derive(Deserialize, Default, Clone, Debug)]
// An unknown key (a drifted `workflow_id`) must fail the call, not read as no facet.
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct RunFilters {
    pub branch: Option<String>,
    /// GitHub only: picks the `workflows/{id}/runs` endpoint.
    pub workflow_id: Option<u64>,
    pub event: Option<String>,
    pub status: Option<String>,
    pub actor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStep {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub status: String,
    #[serde(default, deserialize_with = "de_null_string")]
    pub conclusion: String,
    #[serde(default)]
    pub number: i64,
    #[serde(default, deserialize_with = "de_null_string")]
    pub started_at: String,
    #[serde(default, deserialize_with = "de_null_string")]
    pub completed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunJob {
    #[serde(rename(serialize = "id", deserialize = "databaseId"))]
    #[serde(serialize_with = "id_to_string")]
    pub id: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub status: String,
    #[serde(default, deserialize_with = "de_null_string")]
    pub conclusion: String,
    #[serde(default, deserialize_with = "de_null_string")]
    pub started_at: String,
    #[serde(default, deserialize_with = "de_null_string")]
    pub completed_at: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub steps: Vec<RunStep>,
    /// Provider-specific reference for fetching this job's log when it can't be
    /// addressed by a numeric id. Bitbucket steps have no numeric id (only braced
    /// UUIDs), so its jobs carry `Some("{pipeline_uuid}/{step_uuid}")` for the
    /// `forge_bb_step_logs` command; GitHub and GitLab jobs use their numeric id
    /// and leave this `None`. Skipped in serialization when absent so existing gh
    /// JSON parsing is unaffected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_ref: Option<String>,
}

/// A run plus its jobs/steps, for the detail view.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDetail {
    #[serde(rename(serialize = "id", deserialize = "databaseId"))]
    pub id: u64,
    #[serde(default)]
    pub number: u64,
    #[serde(default)]
    pub display_title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default, deserialize_with = "de_null_string")]
    pub conclusion: String,
    #[serde(default)]
    pub workflow_name: String,
    #[serde(default)]
    pub head_branch: String,
    #[serde(default)]
    pub event: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub head_sha: String,
    #[serde(default)]
    pub jobs: Vec<RunJob>,
}

/// One page of CI runs, provider-neutral: the rows plus what the provider will say
/// about how much more there is. `total_count` is `None` when the provider reports no
/// total, so a UI can tell "unknown" from a real count.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiRunPage {
    pub runs: Vec<WorkflowRun>,
    /// Total runs matching the query, when the provider reports one
    /// (GitHub always; Bitbucket when its envelope carries `size`; GitLab never).
    pub total_count: Option<u64>,
    pub has_more: bool,
}

/// A repo workflow, for the "Run workflow" picker.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub id: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub path: String,
    /// "active" | "disabled_manually" | "disabled_inactivity".
    #[serde(default)]
    pub state: String,
}

const RUN_VIEW_FIELDS: &str = "databaseId,number,displayTitle,status,conclusion,workflowName,headBranch,event,createdAt,url,headSha,jobs,updatedAt";
/// Failed-step logs can run to many MB; keep the tail (failures land at the end).
const RUN_LOG_CAP: usize = 200_000;

/// The `repos/{slug}/actions/runs` envelope. Tolerant by design — forge JSON is
/// untrusted, so a shape change degrades one field instead of sinking the page.
#[derive(Debug, Default, Deserialize)]
struct RestRunPage {
    #[serde(default, deserialize_with = "de_null_u64")]
    total_count: u64,
    #[serde(default, deserialize_with = "de_null_vec")]
    workflow_runs: Vec<RestRun>,
}

/// One run as REST spells it — the snake_case twin of the `gh run list` JSON the
/// [`WorkflowRun`] field names follow. Every field is null-tolerant, ids included:
/// GitHub sends `null` for an undecided `conclusion` and for timestamps that haven't
/// happened, and an explicit null anywhere must cost that one field, not the page.
#[derive(Debug, Default, Deserialize)]
struct RestRun {
    #[serde(default, deserialize_with = "de_null_u64")]
    id: u64,
    #[serde(default, deserialize_with = "de_null_u64")]
    run_number: u64,
    #[serde(default, deserialize_with = "de_null_u64")]
    workflow_id: u64,
    #[serde(default, deserialize_with = "de_null_string")]
    display_title: String,
    #[serde(default, deserialize_with = "de_null_string")]
    status: String,
    #[serde(default, deserialize_with = "de_null_string")]
    conclusion: String,
    /// The RUN's name, NOT the workflow's: a `run-name:` workflow and GitHub's dynamic
    /// workflows put a per-run string here (measured on theBGuy/GitDesktop: workflow
    /// 298718218 "Dependabot Updates" spells its runs "npm_and_yarn in /. for fast-uri
    /// - Update #1553823451"). Only a `workflow_id` lookup yields the workflow name.
    #[serde(default, deserialize_with = "de_null_string")]
    name: String,
    #[serde(default, deserialize_with = "de_null_string")]
    head_branch: String,
    #[serde(default, deserialize_with = "de_null_string")]
    event: String,
    #[serde(default, deserialize_with = "de_null_string")]
    created_at: String,
    #[serde(default, deserialize_with = "de_null_string")]
    run_started_at: String,
    #[serde(default, deserialize_with = "de_null_string")]
    updated_at: String,
    /// The BROWSER url; REST's `url` is the API endpoint, which no surface links to.
    #[serde(default, deserialize_with = "de_null_string")]
    html_url: String,
    #[serde(default, deserialize_with = "de_null_string")]
    head_sha: String,
    #[serde(default)]
    actor: Option<RestActor>,
}

#[derive(Debug, Default, Deserialize)]
struct RestActor {
    #[serde(default, deserialize_with = "de_null_string")]
    login: String,
}

/// Map one REST run onto the neutral row. `workflow_names` is the `workflow_id` →
/// workflow-name index; a run whose id it doesn't carry (an unlisted or since-deleted
/// workflow, or a workflow fetch that failed) falls back to the run's own `name`,
/// which is the workflow name for every workflow that doesn't override it.
fn from_rest_run(r: RestRun, workflow_names: &HashMap<u64, String>) -> WorkflowRun {
    let workflow_name = workflow_names
        .get(&r.workflow_id)
        .cloned()
        .unwrap_or(r.name);
    WorkflowRun {
        id: r.id,
        number: r.run_number,
        display_title: r.display_title,
        status: r.status,
        conclusion: r.conclusion,
        workflow_name,
        workflow_database_id: r.workflow_id,
        head_branch: r.head_branch,
        event: r.event,
        created_at: r.created_at,
        started_at: r.run_started_at,
        updated_at: r.updated_at,
        url: r.html_url,
        head_sha: r.head_sha,
        actor: r
            .actor
            .map(|a| a.login)
            .filter(|login| !login.is_empty())
            .map(|login| RunActor {
                name: login.clone(),
                id: login,
            }),
    }
}

/// The `gh api` argv for one run page. Pure, so the invariants below are testable
/// without a spawn: `--method GET` is mandatory (`gh api` with `-f` fields present
/// defaults to POST, and only under GET do they become query params), every field rides
/// `-f` and never `-F` (`-F`'s leading-`@` magic reads host files), and
/// `exclude_pull_requests=true` — what `gh run list` itself sends — suppresses a per-run
/// array nothing here consumes. `branch` and `facets` must already be validated;
/// `facets.branch` and `facets.workflow_id` are ignored here (the caller passes the
/// branch and picks the endpoint).
fn run_page_args(
    endpoint: &str,
    limit: u32,
    page: u32,
    branch: Option<&str>,
    head_sha: Option<&str>,
    facets: &RunFilters,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "api".into(),
        "--method".into(),
        "GET".into(),
        endpoint.into(),
        "-f".into(),
        format!("per_page={limit}"),
        "-f".into(),
        format!("page={page}"),
        "-f".into(),
        "exclude_pull_requests=true".into(),
    ];
    if let Some(b) = branch.filter(|s| !s.is_empty()) {
        args.push("-f".into());
        args.push(format!("branch={b}"));
    }
    for (key, value) in [
        ("event", &facets.event),
        ("status", &facets.status),
        ("actor", &facets.actor),
    ] {
        if let Some(v) = value.as_deref().filter(|s| !s.is_empty()) {
            args.push("-f".into());
            args.push(format!("{key}={v}"));
        }
    }
    if let Some(sha) = head_sha {
        args.push("-f".into());
        args.push(format!("head_sha={sha}"));
    }
    args
}

/// `forge_ci_run_page`'s two branch inputs folded into one set of facets: a non-empty
/// `filters.branch` wins, else the plain `branch` param applies, and an empty branch
/// from either means none.
pub(crate) fn merge_branch(branch: Option<String>, filters: Option<RunFilters>) -> RunFilters {
    let mut merged = filters.unwrap_or_default();
    if merged.branch.as_deref().is_none_or(str::is_empty) {
        merged.branch = branch.filter(|b| !b.is_empty());
    }
    merged
}

/// A workflow facet reads that workflow's own run list; the id is a number, so the
/// endpoint never carries a string the client chose.
fn run_page_endpoint(slug: &str, workflow_id: Option<u64>) -> String {
    match workflow_id {
        Some(id) => format!("repos/{slug}/actions/workflows/{id}/runs"),
        None => format!("repos/{slug}/actions/runs"),
    }
}

/// Filtered run searches return at most 1,000 results.
const GH_FILTERED_RUN_WINDOW: u64 = 1_000;

/// Whether a page follows the 1-based `page` just fetched. BOTH conditions must
/// hold: the count math alone could promise pages past a provider-side window, and a
/// short page ends paging whatever the count says. `capped` is set when the request
/// carried a branch, event, status or actor field: GitHub serves those reads from a
/// 1,000-run window while still reporting the full match count (a status read reported
/// 2,500 and returned nothing on page 26). A workflow-only read is exact.
fn gh_has_more(fetched: usize, limit: u32, page: u32, total_count: u64, capped: bool) -> bool {
    let reachable = if capped {
        total_count.min(GH_FILTERED_RUN_WINDOW)
    } else {
        total_count
    };
    fetched == limit as usize && u64::from(page) * u64::from(limit) < reachable
}

/// How long a repo's workflow-name index stays trusted, per direction. Bounds the
/// SECOND `gh` spawn every run-list fetch would otherwise pay — multiplied by the header
/// badge's 8–30s poll and by one spawn per loaded page on the Actions panel's 5s poll.
/// Staleness runs one way: a workflow added or renamed inside the window has its runs
/// labeled with their own `name` until the entry expires, which for all but dynamic and
/// `run-name:` workflows is the same string. A FAILED fetch is cached too, under the far
/// shorter window: persistent failure (a rate limit is the case that matters, since it
/// arrives exactly when spawning hurts) must not re-spawn per fetch, but recovery has to
/// be quick.
const WORKFLOW_NAME_TTL: NameTtl = NameTtl {
    ok: Duration::from_secs(300),
    error: Duration::from_secs(30),
};

/// The two windows [`WORKFLOW_NAME_CACHE`] serves, picked by whether the stored entry
/// came from a failed fetch — one cache, both directions, like [`ProbeTtl`].
#[derive(Debug, Clone, Copy)]
struct NameTtl {
    ok: Duration,
    error: Duration,
}

/// A cached index and whether it came from a FAILED fetch. The flag picks the window and
/// keeps an error's empty map distinguishable from a repo that genuinely has no
/// workflows, which is a real answer and holds for the full `ok` window.
struct CachedNames {
    fetched_at: Instant,
    names: HashMap<u64, String>,
    errored: bool,
}

/// Cache map keyed by `(repo_path, slug)`.
type WorkflowNameCache = Mutex<HashMap<(String, String), CachedNames>>;

/// Per-`(repo, slug)` workflow-name index. `repo_path` is in the key for the same
/// reason [`DISPATCH_PROBE_CACHE`] carries it: `gh_origin_slug` strips the authority,
/// so an Enterprise remote and a github.com remote can present the same `owner/repo`
/// and would otherwise share one repo's names.
static WORKFLOW_NAME_CACHE: OnceLock<WorkflowNameCache> = OnceLock::new();

fn workflow_name_cache() -> &'static WorkflowNameCache {
    WORKFLOW_NAME_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The cached index for `(repo_path, slug)`, only if an entry exists AND is still inside
/// its own direction's window. The lock is held just long enough to clone the map.
fn workflow_names_get(repo_path: &str, slug: &str, ttl: NameTtl) -> Option<HashMap<u64, String>> {
    let guard = workflow_name_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let entry = guard.get(&(repo_path.to_string(), slug.to_string()))?;
    let window = if entry.errored { ttl.error } else { ttl.ok };
    (entry.fetched_at.elapsed() < window).then(|| entry.names.clone())
}

/// Record a fetched `names` index for `(repo_path, slug)`, stamped now.
fn workflow_names_put(repo_path: &str, slug: &str, names: HashMap<u64, String>) {
    workflow_name_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(
            (repo_path.to_string(), slug.to_string()),
            CachedNames {
                fetched_at: Instant::now(),
                names,
                errored: false,
            },
        );
}

/// Record that the fetch for `(repo_path, slug)` FAILED: an empty index under the short
/// window, so a persistent failure costs one spawn per window instead of one per fetch.
fn workflow_names_put_failure(repo_path: &str, slug: &str) {
    workflow_name_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(
            (repo_path.to_string(), slug.to_string()),
            CachedNames {
                fetched_at: Instant::now(),
                names: HashMap::new(),
                errored: true,
            },
        );
}

/// The `workflow_id` → name index backing every run row's `workflowName`, served from
/// [`WORKFLOW_NAME_CACHE`] within [`WORKFLOW_NAME_TTL`] — a hit spawns no `gh` at all.
/// Advisory: a failed fetch yields an EMPTY index (every row falls back to its own
/// `name`), cached under [`WORKFLOW_NAME_TTL`]'s short error window so a persistent
/// failure can't re-spawn per fetch while recovery stays quick. Bounded by
/// [`fetch_workflows`]' 100-workflow limit: runs of workflows past it read as their own
/// names. No single-flight, matching this file's other caches: concurrent misses
/// compute the same value and the last write wins.
async fn workflow_name_index(repo_path: &str, slug: &str) -> HashMap<u64, String> {
    if let Some(hit) = workflow_names_get(repo_path, slug, WORKFLOW_NAME_TTL) {
        return hit;
    }
    match fetch_workflows(repo_path, slug).await {
        Ok(list) => {
            let names: HashMap<u64, String> = list.into_iter().map(|w| (w.id, w.name)).collect();
            workflow_names_put(repo_path, slug, names.clone());
            names
        }
        Err(_) => {
            workflow_names_put_failure(repo_path, slug);
            HashMap::new()
        }
    }
}

/// One page of workflow runs, newest first; optionally narrowed by `filters`. `page`
/// is 1-based.
///
/// REST rather than `gh run list`, which has no page flag; [`run_page_args`] holds the
/// argv and the constraints that shape it, and [`run_page_endpoint`] the endpoint.
///
/// The workflow-name index resolves alongside, concurrently, because a run's REST
/// `name` is the RUN's name — `gh run list` resolves `workflowName` through the same
/// `workflow_id` lookup, and skipping it would label every dynamic/`run-name:` run
/// with its own title. [`workflow_name_index`] serves it from cache when it can, so a
/// fetch inside its TTL spawns no additional `gh` for the name index.
pub async fn gh_run_page(
    repo_path: String,
    limit: u32,
    page: u32,
    filters: RunFilters,
) -> AppResult<CiRunPage> {
    let limit = limit.clamp(1, 100);
    let page = page.max(1);
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let endpoint = run_page_endpoint(&slug, filters.workflow_id);
    let branch = filters.branch.as_deref().filter(|s| !s.is_empty());
    if let Some(b) = branch {
        validate_ref(b)?;
    }
    let capped = branch.is_some()
        || [&filters.event, &filters.status, &filters.actor]
            .iter()
            .any(|v| v.as_deref().is_some_and(|s| !s.is_empty()));
    let args = run_page_args(&endpoint, limit, page, branch, None, &filters);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (out, workflow_names) = tokio::join!(
        run_gh_cached_get(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT),
        workflow_name_index(&repo_path, &slug),
    );
    let parsed: RestRunPage = serde_json::from_str(&out?.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the workflow runs",
            format!("could not parse the workflow runs: {e}"),
        )
    })?;
    let total_count = parsed.total_count;
    let runs: Vec<WorkflowRun> = parsed
        .workflow_runs
        .into_iter()
        .map(|r| from_rest_run(r, &workflow_names))
        .collect();
    Ok(CiRunPage {
        has_more: gh_has_more(runs.len(), limit, page, total_count, capped),
        runs,
        total_count: Some(total_count),
    })
}

/// At most 100 runs for one head; callers retain per-run reads for absent watch ids.
#[tauri::command]
pub async fn gh_runs_for_head(repo_path: String, head_sha: String) -> AppResult<Vec<WorkflowRun>> {
    let head_sha = validate_head_sha(&head_sha)?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let endpoint = format!("repos/{slug}/actions/runs");
    let args = run_page_args(
        &endpoint,
        100,
        1,
        None,
        Some(&head_sha),
        &RunFilters::default(),
    );
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (out, workflow_names) = tokio::join!(
        run_gh_cached_get(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT),
        workflow_name_index(&repo_path, &slug),
    );
    let parsed: RestRunPage = serde_json::from_str(&out?.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the workflow runs",
            format!("could not parse the workflow runs: {e}"),
        )
    })?;
    Ok(parsed
        .workflow_runs
        .into_iter()
        .map(|r| from_rest_run(r, &workflow_names))
        .collect())
}

/// Recent workflow runs, newest first; optionally scoped to one branch — the first
/// page of [`gh_run_page`]. One fetch path, so the badge, notifications, MCP, and the
/// Actions panel can't drift on the field mapping.
pub async fn gh_run_list(
    repo_path: String,
    limit: u32,
    branch: Option<String>,
) -> AppResult<Vec<WorkflowRun>> {
    let filters = RunFilters {
        branch,
        ..Default::default()
    };
    Ok(gh_run_page(repo_path, limit, 1, filters).await?.runs)
}

const COMPLETED_RUN_CACHE_MAX_AGE: Duration = Duration::from_secs(3600);
const COMPLETED_RUN_CACHE_MAX: usize = 16;

/// The update timestamp rides a second parse of stdout so RunDetail's shared
/// wire shape and the other forge providers' struct literals stay unchanged.
#[derive(Deserialize, Default)]
struct GhRunUpdatedAt {
    #[serde(default, rename = "updatedAt", deserialize_with = "de_null_string")]
    updated_at: String,
}

#[derive(Deserialize)]
struct RestRunProbe {
    #[serde(default, deserialize_with = "de_null_string")]
    status: String,
    #[serde(default, deserialize_with = "de_null_string")]
    updated_at: String,
}

fn parse_run_updated_at(raw: &str) -> Option<DateTime<Utc>> {
    let time = DateTime::parse_from_rfc3339(raw).ok()?;
    // Go's zero time marks absent data despite being valid RFC 3339.
    let go_zero = DateTime::parse_from_rfc3339("0001-01-01T00:00:00Z").ok()?;
    (time != go_zero).then(|| time.with_timezone(&Utc))
}

type CompletedRunKey = (String, Option<String>, String, u64);

#[derive(Clone)]
struct CachedRunDetail {
    updated_at: DateTime<Utc>,
    epoch: u64,
    // TTL starts at fill; only the LRU clock advances on serve.
    filled_at: Instant,
    touched: Instant,
    detail: RunDetail,
}

static COMPLETED_RUN_CACHE: OnceLock<Mutex<HashMap<CompletedRunKey, CachedRunDetail>>> =
    OnceLock::new();

#[derive(Debug, PartialEq, Eq)]
enum CacheVerdict {
    Serve,
    EvictAndRefetch,
}

fn completed_cache_verdict(
    probe: &RestRunProbe,
    entry_updated_at: DateTime<Utc>,
    entry_epoch: u64,
    current_epoch: u64,
    age_since_fill: Duration,
) -> CacheVerdict {
    if probe.status == "completed"
        && parse_run_updated_at(&probe.updated_at) == Some(entry_updated_at)
        && entry_epoch == current_epoch
        && age_since_fill <= COMPLETED_RUN_CACHE_MAX_AGE
    {
        CacheVerdict::Serve
    } else {
        CacheVerdict::EvictAndRefetch
    }
}

// An absent or unreadable timestamp leaves the cache empty; unfinished jobs must
// remain live even when the run record already reports completion.
fn run_detail_fill_ok(detail: &RunDetail, updated_at: Option<DateTime<Utc>>) -> bool {
    detail.status == "completed"
        && updated_at.is_some()
        && detail.jobs.iter().all(|job| job.status == "completed")
}

// A concurrent refill owns its own touch and eviction decisions.
fn settle_checked_entry(
    cache: &mut HashMap<CompletedRunKey, CachedRunDetail>,
    key: &CompletedRunKey,
    checked: &CachedRunDetail,
    verdict: &CacheVerdict,
    now: Instant,
) {
    let same_entry = cache.get(key).is_some_and(|current| {
        current.updated_at == checked.updated_at && current.filled_at == checked.filled_at
    });
    if same_entry {
        match verdict {
            CacheVerdict::Serve => {
                if let Some(current) = cache.get_mut(key) {
                    current.touched = now;
                }
            }
            CacheVerdict::EvictAndRefetch => {
                cache.remove(key);
            }
        }
    }
}

// No refill after a failed check: while the check keeps failing, a refill makes each read
// pay that check plus the full read, where an empty cache pays only the read.
fn fill_timestamp(
    probe_failed: bool,
    detail: &RunDetail,
    updated_at: Option<DateTime<Utc>>,
) -> Option<DateTime<Utc>> {
    if !probe_failed && run_detail_fill_ok(detail, updated_at) {
        updated_at
    } else {
        None
    }
}

fn completed_cache_put(
    cache: &mut HashMap<CompletedRunKey, CachedRunDetail>,
    key: CompletedRunKey,
    entry: CachedRunDetail,
) {
    if !cache.contains_key(&key) && cache.len() >= COMPLETED_RUN_CACHE_MAX {
        if let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.touched)
            .map(|(key, _)| key.clone())
        {
            cache.remove(&oldest);
        }
    }
    cache.insert(key, entry);
}

async fn run_updated_at_probe(
    repo_path: &str,
    host: Option<&str>,
    slug: &str,
    run_id: &str,
) -> AppResult<RestRunProbe> {
    let endpoint = format!("repos/{slug}/actions/runs/{run_id}");
    let out = gh_output_ok(
        run_gh_cached_get_raw_on_host(
            Some(repo_path),
            host,
            &["api", &endpoint],
            GH_NETWORK_TIMEOUT,
            gh_auth_epoch(),
        )
        .await?,
    )?;
    serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the workflow run",
            format!("could not parse the run update timestamp: {e}"),
        )
    })
}

#[derive(Debug, Default, Deserialize)]
struct RestJobsPage {
    #[serde(default, deserialize_with = "de_null_u64")]
    total_count: u64,
    #[serde(default, deserialize_with = "de_null_vec")]
    jobs: Vec<RestJob>,
}

#[derive(Debug, Default, Deserialize)]
struct RestJob {
    #[serde(default, deserialize_with = "de_null_u64")]
    id: u64,
    #[serde(default, deserialize_with = "de_null_string")]
    name: String,
    #[serde(default, deserialize_with = "de_null_string")]
    status: String,
    #[serde(default, deserialize_with = "de_null_string")]
    conclusion: String,
    #[serde(default, deserialize_with = "de_null_string")]
    started_at: String,
    #[serde(default, deserialize_with = "de_null_string")]
    completed_at: String,
    #[serde(default, deserialize_with = "de_null_string")]
    html_url: String,
    #[serde(default, deserialize_with = "de_null_vec")]
    steps: Vec<RestStep>,
}

#[derive(Debug, Default, Deserialize)]
struct RestStep {
    #[serde(default, deserialize_with = "de_null_string")]
    name: String,
    #[serde(default, deserialize_with = "de_null_string")]
    status: String,
    #[serde(default, deserialize_with = "de_null_string")]
    conclusion: String,
    #[serde(default)]
    number: Option<i64>,
    #[serde(default, deserialize_with = "de_null_string")]
    started_at: String,
    #[serde(default, deserialize_with = "de_null_string")]
    completed_at: String,
}

fn from_rest_job(job: RestJob) -> RunJob {
    RunJob {
        id: job.id,
        name: job.name,
        status: job.status,
        conclusion: job.conclusion,
        started_at: job.started_at,
        completed_at: job.completed_at,
        url: job.html_url,
        steps: job
            .steps
            .into_iter()
            .map(|step| RunStep {
                name: step.name,
                status: step.status,
                conclusion: step.conclusion,
                number: step.number.unwrap_or_default(),
                started_at: step.started_at,
                completed_at: step.completed_at,
            })
            .collect(),
        log_ref: None,
    }
}

fn run_jobs_args(endpoint: &str, page: u32) -> Vec<String> {
    let mut args = vec![
        "api".into(),
        "--method".into(),
        "GET".into(),
        endpoint.into(),
        "-f".into(),
        "per_page=100".into(),
    ];
    if page > 1 {
        args.push("-f".into());
        args.push(format!("page={page}"));
    }
    args
}

fn next_jobs_page(total: u64, fetched: usize, last_page_len: usize, page: u32) -> Option<u32> {
    // The ten-page cap bounds a wrong total_count.
    if fetched as u64 >= total || last_page_len < 100 || page >= 10 {
        None
    } else {
        Some(page + 1)
    }
}

/// Job reads follow every page, like `gh run view`'s job list, up to the paging cap.
/// Each page revalidates independently; a failed page fails the whole read.
#[tauri::command]
pub async fn gh_run_jobs(repo_path: String, run_id: String) -> AppResult<Vec<RunJob>> {
    let id: u64 = run_id
        .parse()
        .map_err(|_| AppError::InvalidArgument(format!("Invalid run id: {run_id}")))?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let endpoint = format!("repos/{slug}/actions/runs/{id}/jobs");
    let mut jobs = Vec::new();
    let mut page = 1;
    loop {
        let args = run_jobs_args(&endpoint, page);
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_gh_cached_get(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT).await?;
        let parsed: RestJobsPage = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gh_unreadable(
                "the workflow run jobs",
                format!("could not parse the workflow run jobs: {e}"),
            )
        })?;
        let last_page_len = parsed.jobs.len();
        jobs.extend(parsed.jobs.into_iter().map(from_rest_job));
        match next_jobs_page(parsed.total_count, jobs.len(), last_page_len, page) {
            Some(next) => page = next,
            None => return Ok(jobs),
        }
    }
}

/// One run with its jobs and steps.
pub async fn gh_run_view(repo_path: String, run_id: u64) -> AppResult<RunDetail> {
    let id = run_id.to_string();
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let host = gh_host_for_repo(&repo_path).await;
    let key = (repo_path.clone(), host.clone(), slug.clone(), run_id);
    let cache = COMPLETED_RUN_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let entry = cache
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&key)
        .cloned();
    let mut probe_failed = false;
    if let Some(entry) = entry {
        // Every serve revalidates updated_at under the live token: approvals,
        // reruns, and lost access must remain visible without an app auth change.
        let verdict = if entry.epoch != gh_auth_epoch()
            || entry.filled_at.elapsed() > COMPLETED_RUN_CACHE_MAX_AGE
        {
            CacheVerdict::EvictAndRefetch
        } else {
            match run_updated_at_probe(&repo_path, host.as_deref(), &slug, &id).await {
                Ok(probe) => completed_cache_verdict(
                    &probe,
                    entry.updated_at,
                    entry.epoch,
                    gh_auth_epoch(),
                    entry.filled_at.elapsed(),
                ),
                Err(_) => {
                    probe_failed = true;
                    CacheVerdict::EvictAndRefetch
                }
            }
        };
        {
            let mut cache = cache.lock().unwrap_or_else(|p| p.into_inner());
            settle_checked_entry(&mut cache, &key, &entry, &verdict, Instant::now());
        }
        if verdict == CacheVerdict::Serve {
            return Ok(entry.detail);
        }
    }
    let epoch = gh_auth_epoch();
    let out = run_gh_on_host(
        Some(&repo_path),
        host.as_deref(),
        &["run", "view", "-R", &slug, &id, "--json", RUN_VIEW_FIELDS],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let stdout = out.stdout_lossy();
    let detail: RunDetail = serde_json::from_str(&stdout).map_err(|e| {
        gh_unreadable(
            "the workflow run",
            format!("could not parse gh run view: {e}"),
        )
    })?;
    let updated_at = serde_json::from_str::<GhRunUpdatedAt>(&stdout)
        .unwrap_or_default()
        .updated_at;
    let updated_at = parse_run_updated_at(&updated_at);
    if let Some(updated_at) = fill_timestamp(probe_failed, &detail, updated_at) {
        let now = Instant::now();
        completed_cache_put(
            &mut cache.lock().unwrap_or_else(|p| p.into_inner()),
            key,
            CachedRunDetail {
                updated_at,
                epoch,
                filled_at: now,
                touched: now,
                detail: detail.clone(),
            },
        );
    }
    Ok(detail)
}

/// The `gh run rerun` argv: `--failed` appends only when asked, never as an
/// explicit `--failed=false` — gh's rerun command has no such form, unlike
/// `release edit`'s tri-state flags. Pure, so the shape is pinned without a spawn.
fn run_rerun_args<'a>(slug: &'a str, id: &'a str, failed: bool) -> Vec<&'a str> {
    let mut args = vec!["run", "rerun", "-R", slug, id];
    if failed {
        args.push("--failed");
    }
    args
}

/// gh resolves the run from the job id; no run-id positional belongs here.
fn run_rerun_job_args<'a>(slug: &'a str, job_id: &'a str) -> Vec<&'a str> {
    vec!["run", "rerun", "-R", slug, "--job", job_id]
}

/// Re-runs a completed run — all jobs, or only the failed ones.
/// Lens-scoped because the PR checks strip renders under `upstream` too,
/// where the run belongs to the parent repo.
pub async fn gh_run_rerun(
    repo_path: String,
    run_id: u64,
    failed: bool,
    lens: Option<String>,
) -> AppResult<()> {
    let id = run_id.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let args = run_rerun_args(&slug, &id, failed);
    run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// Re-runs a job plus its dependent jobs.
/// Lens-scoped because the PR checks strip renders under `upstream` too,
/// where the job belongs to the parent repo.
pub async fn gh_run_rerun_job(
    repo_path: String,
    job_id: u64,
    lens: Option<String>,
) -> AppResult<()> {
    let id = job_id.to_string();
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    let args = run_rerun_job_args(&slug, &id);
    run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// Maintainer approval gates a contributor's fork PR run — distinct from
/// `pending_deployments`, which gates environment protection rules, not the run.
/// Uses REST because `gh run` has no approval verb. Lens-scoped like re-run: the
/// PR checks strip can render under `upstream`, where the held run belongs to
/// the parent repo.
pub async fn gh_run_approve(repo_path: String, run_id: u64, lens: Option<String>) -> AppResult<()> {
    let slug = crate::github::gh_lens_slug(&repo_path, lens.as_deref()).await?;
    run_gh(
        Some(&repo_path),
        &[
            "api",
            "--method",
            "POST",
            &format!("repos/{slug}/actions/runs/{run_id}/approve"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Cancels an in-progress run. Origin-pinned by choice: no PR-scoped surface
/// offers cancel today — thread a lens like re-run/approve before adding one.
pub async fn gh_run_cancel(repo_path: String, run_id: u64) -> AppResult<()> {
    let id = run_id.to_string();
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    run_gh(
        Some(&repo_path),
        &["run", "cancel", "-R", &slug, &id],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// gh's refusal while the run (or job) hasn't completed. It arrives on stderr with
/// a non-zero exit, yet is a pending state, not a failure: the frontend matches it
/// to show "being archived" and poll.
const GH_LOG_IN_PROGRESS: &str = "is still in progress; logs will be available when it is complete";

/// The verdict on a `gh run view --log`/`--log-failed` read. Per gh 2.94.0's
/// `pkg/cmd/run/view/view.go`, log text goes only to stdout and exits 0 whatever
/// the run's conclusion (non-zero is reserved for `--exit-status`, never passed
/// here); everything on stderr is an error with a non-zero exit. So exit 0 is the
/// answer, possibly empty (no failed steps); the in-progress refusal passes
/// through as its pending sentinel; any other failure is an error, so a cached
/// log is kept rather than overwritten with gh's message. Pure — unit-tested.
fn log_output_verdict(code: i32, stdout: String, stderr: &str) -> AppResult<String> {
    if code == 0 {
        return Ok(stdout);
    }
    if let Some(pending) = stderr.lines().find(|l| l.contains(GH_LOG_IN_PROGRESS)) {
        return Ok(pending.trim().to_string());
    }
    let msg = stderr.trim();
    Err(AppError::Gh(if msg.is_empty() {
        format!("gh exited with code {code}")
    } else {
        msg.to_string()
    }))
}

/// Whether a log read covers one job or a whole run. Only a run's log gets job
/// headings, since it lists its jobs one after another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LogScope {
    Job,
    Run,
}

const JOB_HEADING_OPEN: &str = "===== Job: ";
const JOB_HEADING_CLOSE: &str = " =====";

/// The heading a cleaned log ended with, when no other line followed it.
#[derive(PartialEq, Eq)]
enum LastHeading {
    None,
    /// A step's name, from gh's prefix or a composite action's marker.
    Step(String),
    /// A `##[group]` line of the log itself.
    Group(String),
}

/// A cleaned log being written. A step heading is held until the next line or
/// heading, so one that repeats the last heading, or whose step is skipped with
/// nothing under it, is not printed.
struct CleanLog {
    out: String,
    scope: LogScope,
    /// The held heading and its marker's id (`None` for a step gh named).
    held: Option<(String, Option<String>)>,
    last: LastHeading,
    /// The composite action steps still open, outermost first: marker id and name.
    open: Vec<(String, String)>,
    /// Whether any message text was printed. Headings, blank lines and a step's
    /// result line are not message text.
    has_text: bool,
}

impl CleanLog {
    fn hold(&mut self, title: &str, id: Option<&str>) {
        self.print_held();
        if !title.trim().is_empty() {
            self.held = Some((title.to_string(), id.map(str::to_string)));
        }
    }

    fn print_held(&mut self) {
        let Some((title, _)) = self.held.take() else {
            return;
        };
        let repeated = match &self.last {
            LastHeading::Step(last) | LastHeading::Group(last) => *last == title,
            LastHeading::None => false,
        };
        if !repeated {
            self.out.push_str(&format!("--- {title} ---\n"));
            self.last = LastHeading::Step(title);
        }
    }

    fn drop_skipped(&mut self, id: &str) {
        let held = self.held.as_ref().and_then(|(_, id)| id.as_deref());
        if held == Some(id) {
            self.held = None;
        }
    }

    fn start_step(&mut self, id: &str, name: &str) {
        self.hold(name, Some(id));
        self.open.push((id.to_string(), name.to_string()));
    }

    fn end_step(&mut self, id: &str, result: StepResult, newline: &str) {
        let at = self.open.iter().rposition(|(open, _)| open == id);
        let name = at.and_then(|at| self.open.drain(at..).next());
        let result = match result {
            StepResult::Succeeded => return,
            // A skipped step's heading goes only while nothing is printed under it.
            StepResult::Skipped => {
                if name.is_some() {
                    self.drop_skipped(id);
                }
                return;
            }
            StepResult::Unsuccessful(result) => result,
        };
        self.print_held();
        self.out.push_str(result);
        if let Some((_, name)) = name.filter(|(_, name)| !name.trim().is_empty()) {
            self.out.push_str(&format!(": {name}"));
        }
        self.out.push_str(newline);
        self.last = LastHeading::None;
    }

    fn job(&mut self, name: &str) {
        self.print_held();
        if !self.out.is_empty() {
            self.out.push('\n');
        }
        self.out
            .push_str(&format!("{JOB_HEADING_OPEN}{name}{JOB_HEADING_CLOSE}\n"));
        self.last = LastHeading::None;
    }

    fn group(&mut self, title: &str, newline: &str) {
        if self.held.as_ref().is_some_and(|(held, _)| held == title) {
            self.held = None;
        }
        self.print_held();
        if !matches!(&self.last, LastHeading::Step(last) if last == title) {
            self.out.push_str(&format!("--- {title} ---{newline}"));
        }
        self.last = LastHeading::Group(title.to_string());
    }

    fn line(&mut self, label: &str, text: &str, newline: &str) {
        self.print_held();
        self.has_text |= !label.is_empty() || !text.trim().is_empty();
        // `cap_run_log` finds a run's jobs by their headings, so output spelled like
        // one gets a space in front.
        if self.scope == LogScope::Run && label.is_empty() && job_heading_at(text).is_some() {
            self.out.push(' ');
        }
        for part in [label, text, newline] {
            self.out.push_str(part);
        }
        self.last = LastHeading::None;
    }
}

/// gh's `--log` text as GitHub's own log page reads it. gh puts `<job>TAB<step>TAB`
/// before each line, the step being `UNKNOWN STEP` when it can't name one. The
/// runner stamps a message once, on its first line, and only a stamped line can hold
/// one of its markers: a later line loses just the prefix and its color codes. A
/// line without the prefix loses only its color codes, and a marker that can't be
/// read stays as text. In a run's log, a line spelled like a job heading gets a space
/// in front.
fn clean_log(raw: &str, scope: LogScope) -> String {
    write_clean_log(raw, scope).out
}

/// [`clean_log`]'s text, with whether it holds any message.
fn write_clean_log(raw: &str, scope: LogScope) -> CleanLog {
    let mut log = CleanLog {
        out: String::with_capacity(raw.len()),
        scope,
        held: None,
        last: LastHeading::None,
        open: Vec::new(),
        has_text: false,
    };
    let mut prefix: Option<LogPrefix> = None;
    for piece in raw.split_inclusive('\n') {
        let (line, newline) = match piece.strip_suffix('\n') {
            Some(line) => (line, "\n"),
            None => (piece, ""),
        };
        let line = line.strip_suffix('\r').unwrap_or(line);
        let split = split_log_prefix(line);
        if let Some((found, _)) = split {
            let new_job = prefix.is_none_or(|p| p.job != found.job);
            if new_job && scope == LogScope::Run {
                log.job(found.job);
            }
            if new_job || prefix.is_none_or(|p| p.step != found.step) {
                let named = found.step != GH_UNKNOWN_STEP;
                log.hold(if named { found.step } else { "" }, None);
                // Composite steps never outlive the step gh names.
                log.open.clear();
            }
            prefix = Some(found);
        }
        let Some(text) = split.and_then(|(_, stamped)| stamped) else {
            let own = prefix.and_then(|p| line.strip_prefix(p.whole));
            log.line("", &strip_color_codes(own.unwrap_or(line)), newline);
            continue;
        };
        let text = strip_color_codes(text);
        if text == "##[endgroup]" {
            continue;
        }
        if let Some((id, display)) = start_marker(&text) {
            let name = unescape_marker(display);
            log.start_step(id, name.split(['\r', '\n']).next().unwrap_or_default());
        } else if let Some((id, result)) = end_marker(&text) {
            log.end_step(id, result, newline);
        } else if let Some(title) = text.strip_prefix("##[group]") {
            log.group(title, newline);
        } else if let Some(rest) = text.strip_prefix("##[error]") {
            log.line("Error: ", rest, newline);
        } else if let Some(rest) = text.strip_prefix("##[warning]") {
            log.line("Warning: ", rest, newline);
        } else if let Some(rest) = text.strip_prefix("##[notice]") {
            log.line("Notice: ", rest, newline);
        } else {
            let command = text
                .strip_prefix("[command]")
                .or_else(|| text.strip_prefix("##[command]"));
            log.line("", command.unwrap_or(&text), newline);
        }
    }
    log.print_held();
    log
}

/// How a composite action's step ended, from its end marker.
enum StepResult {
    Succeeded,
    Skipped,
    /// The words its result line opens with.
    Unsuccessful(&'static str),
}

/// A readable start marker's id and its display name, still escaped.
fn start_marker(text: &str) -> Option<(&str, &str)> {
    let fields = marker_fields(text, "##[start-action ")?;
    Some((marker_id(fields)?, marker_field(fields, "display")?))
}

/// A readable end marker's id and result. `outcome` is the step's own result and
/// `conclusion` the one after `continue-on-error`.
fn end_marker(text: &str) -> Option<(&str, StepResult)> {
    let fields = marker_fields(text, "##[end-action ")?;
    let result = match marker_field(fields, "outcome")? {
        "success" => StepResult::Succeeded,
        "skipped" => StepResult::Skipped,
        "cancelled" => StepResult::Unsuccessful("Step cancelled"),
        "failure" if marker_field(fields, "conclusion") == Some("success") => {
            StepResult::Unsuccessful("Step failed (continue-on-error)")
        }
        "failure" => StepResult::Unsuccessful("Step failed"),
        _ => return None,
    };
    Some((marker_id(fields)?, result))
}

/// The `key=value;…` inside a `##[start-action …]` or `##[end-action …]` marker. The
/// runner escapes `]` in a value, so a line with one before its end isn't a marker.
fn marker_fields<'a>(text: &'a str, open: &str) -> Option<&'a str> {
    let fields = text.strip_prefix(open)?.strip_suffix(']')?;
    let whole = !fields.contains(']') && fields.split(';').all(|field| field.contains('='));
    whole.then_some(fields)
}

/// The runner never writes an empty id.
fn marker_id(fields: &str) -> Option<&str> {
    marker_field(fields, "id").filter(|id| !id.is_empty())
}

fn marker_field<'a>(fields: &'a str, key: &str) -> Option<&'a str> {
    fields
        .split(';')
        .filter_map(|field| field.split_once('='))
        .find_map(|(name, value)| (name == key).then_some(value))
}

/// Undo the runner's escaping of a marker's value. `%25` goes last, so an escaped
/// percent sign can't form another escape.
fn unescape_marker(value: &str) -> String {
    value
        .replace("%3B", ";")
        .replace("%0D", "\r")
        .replace("%0A", "\n")
        .replace("%5D", "]")
        .replace("%25", "%")
}

const GH_UNKNOWN_STEP: &str = "UNKNOWN STEP";

/// gh's `<job>TAB<step>TAB` in front of a log line.
#[derive(Clone, Copy)]
struct LogPrefix<'a> {
    whole: &'a str,
    job: &'a str,
    step: &'a str,
}

/// gh's prefix and, on a stamped line, the text after the timestamp. Two tabs alone
/// don't make a prefix (tool output can hold them), so a timestamp or gh's
/// placeholder step must confirm it.
fn split_log_prefix(line: &str) -> Option<(LogPrefix<'_>, Option<&str>)> {
    let mut parts = line.splitn(3, '\t');
    let (job, step, rest) = (parts.next()?, parts.next()?, parts.next()?);
    let prefix = LogPrefix {
        whole: &line[..line.len() - rest.len()],
        job,
        step,
    };
    let rest = rest.strip_prefix('\u{feff}').unwrap_or(rest);
    let stamped = strip_timestamp(rest);
    (stamped.is_some() || step == GH_UNKNOWN_STEP).then_some((prefix, stamped))
}

/// The text after a leading `YYYY-MM-DDTHH:MM:SS[.fraction]Z` and its space. The
/// runner always writes the space, so a time with other text behind it is a
/// message's own.
fn strip_timestamp(s: &str) -> Option<&str> {
    const SHAPE: &[u8] = b"dddd-dd-ddTdd:dd:dd";
    let head = s.as_bytes().get(..SHAPE.len())?;
    let shaped = SHAPE.iter().zip(head).all(|(&want, &got)| match want {
        b'd' => got.is_ascii_digit(),
        _ => got == want,
    });
    if !shaped {
        return None;
    }
    let mut tail = &s[SHAPE.len()..];
    if let Some(fraction) = tail.strip_prefix('.') {
        tail = fraction.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    let tail = tail.strip_prefix('Z')?;
    if tail.is_empty() {
        return Some(tail);
    }
    tail.strip_prefix(' ')
}

/// Drop real ANSI escapes, and color codes in gh's caret spelling (`^[[36;1m`) with
/// the one `^[[K` that GCC and grep write right behind them. Other caret text stays:
/// a log may print it itself.
fn strip_color_codes(line: &str) -> String {
    let line = crate::forge::strip_ansi_escapes(line);
    let mut out = String::with_capacity(line.len());
    let mut rest = line.as_str();
    while let Some(at) = rest.find("^[[") {
        out.push_str(&rest[..at]);
        let params = &rest[at + 3..];
        match params
            .trim_start_matches(|c: char| c.is_ascii_digit() || matches!(c, ';' | ':'))
            .strip_prefix('m')
        {
            Some(after) => rest = after.strip_prefix("^[[K").unwrap_or(after),
            None => {
                out.push('^');
                rest = &rest[at + 1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// A log read's text: [`log_output_verdict`]'s answer, cleaned only when it is log
/// text (the in-progress sentence passes as gh wrote it).
fn log_read_text(code: i32, stdout: String, stderr: &str, scope: LogScope) -> AppResult<String> {
    let text = log_output_verdict(code, stdout, stderr)?;
    Ok(if code == 0 {
        clean_log(&text, scope)
    } else {
        text
    })
}

/// A run's log read, cleaned and then capped, so the cap counts what the reader gets.
fn run_log_outcome(code: i32, stdout: String, stderr: &str, cap: usize) -> AppResult<String> {
    let text = log_read_text(code, stdout, stderr, LogScope::Run)?;
    Ok(cap_run_log(text, cap, LOG_CUT_MARK))
}

/// Logs of only the failed steps (`gh run view --log-failed`), cleaned and
/// tail-capped. Read raw so [`log_output_verdict`] can tell gh's in-progress
/// refusal from a real failure.
pub async fn gh_run_failed_logs(repo_path: String, run_id: u64) -> AppResult<String> {
    let id = run_id.to_string();
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let out = run_gh_raw(
        Some(&repo_path),
        &["run", "view", "-R", &slug, &id, "--log-failed"],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    run_log_outcome(out.code, out.stdout_lossy(), &out.stderr, RUN_LOG_CAP)
}

const LOG_CUT_MARK: &str = "…(earlier output truncated)\n";

/// `text` whole when it fits in `cap` bytes; otherwise its tail behind a truncation
/// marker.
fn tail_capped(text: String, cap: usize) -> String {
    if text.len() <= cap {
        return text;
    }
    format!("{LOG_CUT_MARK}{}", &text[tail_start(&text, cap)..])
}

/// Where the last `cap` bytes of `text` begin, moved forward to a char boundary so
/// the tail never exceeds `cap`.
fn tail_start(text: &str, cap: usize) -> usize {
    let mut start = text.len().saturating_sub(cap);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    start
}

/// Cap a run's cleaned log to its tail behind `cut_mark`. A tail that starts inside
/// a job's log leads with that job's heading, which counts toward `cap`; when making
/// room for it would reach the next job, the tail starts at that job instead. A log
/// without [`clean_log`]'s job headings, or a `cap` with no room for the heading,
/// gets a plain tail. The MCP server cuts the same text again, at a smaller cap.
pub(crate) fn cap_run_log(text: String, cap: usize, cut_mark: &str) -> String {
    if text.len() <= cap {
        return text;
    }
    let start = tail_start(&text, cap);
    let led = job_heading_before(&text, start).and_then(|(at, heading)| {
        let room = cap.checked_sub(heading.len() + 1)?;
        let heading_end = (at + heading.len() + 1).min(text.len());
        Some((heading, heading_end.max(tail_start(&text, room))))
    });
    let Some((heading, from)) = led else {
        return format!("{cut_mark}{}", &text[start..]);
    };
    // Blank lines before the next job's heading are nothing for this one to introduce.
    let reach = text.len() - text[from..].trim_start_matches('\n').len();
    match first_job_heading_in(&text, start..=reach) {
        Some(next_job) => format!("{cut_mark}{}", &text[next_job..]),
        None => format!("{cut_mark}{heading}\n{}", &text[from..]),
    }
}

/// Where the first job heading that starts within `range` begins. Only a line start
/// of `text` counts, so the rest of a cut line is never read as a heading.
fn first_job_heading_in(text: &str, mut range: RangeInclusive<usize>) -> Option<usize> {
    range.find(|&at| {
        let line_start = at == 0 || text.as_bytes()[at - 1] == b'\n';
        line_start && job_heading_at(&text[at..]).is_some()
    })
}

/// `text`'s first line when it is a job heading.
fn job_heading_at(text: &str) -> Option<&str> {
    let line = text.split('\n').next()?;
    line.strip_prefix(JOB_HEADING_OPEN)?
        .ends_with(JOB_HEADING_CLOSE)
        .then_some(line)
}

/// The last job heading that starts before `end`, with its offset.
fn job_heading_before(text: &str, end: usize) -> Option<(usize, &str)> {
    let mut line_end = end;
    loop {
        let at = text[..line_end].rfind('\n').map_or(0, |i| i + 1);
        if at < end {
            if let Some(heading) = job_heading_at(&text[at..]) {
                return Some((at, heading));
            }
        }
        line_end = at.checked_sub(1)?;
    }
}

const JOB_LOG_CAP: usize = 60_000;

/// Logs for one job, for AI debugging. Prefers the failed-step logs (highest
/// signal); falls back to the full job log when those hold no message text.
/// Tighter cap than the run-level logs since this is fed to a model. Read raw so
/// [`log_output_verdict`] can tell gh's in-progress refusal from a real failure.
pub async fn gh_job_logs(repo_path: String, job_id: u64) -> AppResult<String> {
    let id = job_id.to_string();
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let (repo, slug, id) = (repo_path.as_str(), slug.as_str(), id.as_str());
    let text = job_log_text(|which| async move {
        let args = ["run", "view", "-R", slug, "--job", id, which];
        run_gh_raw(Some(repo), &args, GH_NETWORK_TIMEOUT).await
    })
    .await?;
    Ok(tail_capped(text, JOB_LOG_CAP))
}

/// One job's cleaned log through `read`, given gh's log flag.
async fn job_log_text<F, Fut>(mut read: F) -> AppResult<String>
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = AppResult<GhOutput>>,
{
    let failed = read("--log-failed").await?;
    let text = log_output_verdict(failed.code, failed.stdout_lossy(), &failed.stderr)?;
    // Fall back to the full log only when a SUCCESSFUL read says nothing: a refusal
    // or failure would only repeat on the second read.
    if failed.code != 0 {
        return Ok(text);
    }
    let log = write_clean_log(&text, LogScope::Job);
    if log.has_text {
        return Ok(log.out);
    }
    let full = read("--log").await?;
    log_read_text(full.code, full.stdout_lossy(), &full.stderr, LogScope::Job)
}

/// `-L 100` because gh's own default stops at 50 (measured, gh 2.94), and this list is
/// what names every run row's workflow — a truncated tail would silently degrade those
/// rows to their run names.
async fn fetch_workflows(repo_path: &str, slug: &str) -> AppResult<Vec<Workflow>> {
    let out = run_gh(
        Some(repo_path),
        &[
            "workflow",
            "list",
            "-R",
            slug,
            "--all",
            "-L",
            "100",
            "--json",
            "id,name,path,state",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the workflows",
            format!("could not parse gh workflow list: {e}"),
        )
    })
}

/// The repo's workflows, for the manual-dispatch picker.
#[tauri::command]
pub async fn gh_workflow_list(repo_path: String) -> AppResult<Vec<Workflow>> {
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    fetch_workflows(&repo_path, &slug).await
}

/// Whether a workflow's file can be addressed safely as a `gh api` endpoint
/// segment: gh expands `{…}` in an endpoint as an owner/repo placeholder, splits
/// the endpoint on `?` and `#` as query/fragment delimiters (all three retarget
/// the request), and reads a leading `-` as a flag.
fn is_probeable_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('-')
        && !path.contains('{')
        && !path.contains('}')
        && !path.contains('?')
        && !path.contains('#')
}

/// Real workflow files live here; `gh workflow list` also reports GitHub's dynamic
/// pseudo-workflows (Dependabot, the Copilot reviewer) under other prefixes.
const WORKFLOW_DIR: &str = ".github/workflows/";

/// What the probe can decide about one workflow from its path alone.
#[derive(Debug, PartialEq, Eq)]
enum PathVerdict {
    /// No user-authored file exists, so no trigger can be declared — a definite
    /// `false`, not the 404 that fetching would produce and that reads as unknown.
    NotDispatchable,
    /// Unaddressable as an endpoint segment; stays unknown so it keeps being offered.
    Unknown,
    Fetch,
}

fn classify_workflow_path(path: &str) -> PathVerdict {
    if !path.starts_with(WORKFLOW_DIR) {
        PathVerdict::NotDispatchable
    } else if is_probeable_path(path) {
        PathVerdict::Fetch
    } else {
        PathVerdict::Unknown
    }
}

/// Substring test rather than a YAML parse: every spelling of the trigger
/// (scalar, sequence item, mapping key, quoted) carries the literal token. A
/// mention in a comment therefore reads as `true` — the accepted false positive,
/// since that direction keeps the workflow offered and the humanized 422 backstops it.
fn yaml_declares_workflow_dispatch(content: &str) -> bool {
    content.contains("workflow_dispatch")
}

/// One gh process per workflow file. The gate is PROCESS-WIDE, not per call: each
/// settled keystroke in the ref field mints another probe, so a per-invocation cap
/// would still let K stale invocations fork 4K processes at once. Stale probes are
/// not cancelled, they just finish slowly.
const DISPATCH_PROBE_CONCURRENCY: usize = 4;
static DISPATCH_PROBE_GATE: tokio::sync::Semaphore =
    tokio::sync::Semaphore::const_new(DISPATCH_PROBE_CONCURRENCY);

/// One workflow's probe answer at a ref: whether its file declares the trigger, and
/// the inputs the trigger declares. `inputs` is `None` when the file wasn't parsed or
/// didn't parse, which the dialog reads as "unknown" and answers with free-form rows.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DispatchProbe {
    pub declared: bool,
    pub inputs: Option<Vec<WorkflowInput>>,
}

/// How long a probe answer stays trusted, per kind — the stale directions cost
/// differently, so they get different windows.
#[derive(Debug, Clone, Copy)]
struct ProbeTtl {
    /// Window for a declared entry whose inputs weren't parsed.
    declared: Duration,
    /// Window for a declared entry carrying parsed inputs: a stale schema renders the
    /// wrong form, and inputs change more often than the trigger itself.
    inputs: Duration,
    /// Window for an entry that doesn't declare the trigger.
    absent: Duration,
}

/// A stale `true` only re-offers a workflow the 422 then refuses, a stale `false` hides a
/// runnable one (`absent` is one frontend staleTime, so a refetch caps the hide at ~600 s),
/// and a stale schema renders the wrong form, so `inputs` is the shortest window.
const DISPATCH_PROBE_TTL: ProbeTtl = ProbeTtl {
    declared: Duration::from_secs(600),
    inputs: Duration::from_secs(120),
    absent: Duration::from_secs(300),
};

/// Cache map keyed by `(repo_path, slug, workflow_path, git_ref)`; value is
/// `(probe time, probe answer)`.
type DispatchProbeCache =
    Mutex<HashMap<(String, String, String, String), (Instant, DispatchProbe)>>;

/// Probe answers from successful fetches; `repo_path` is keyed because the slug drops the
/// host. Entries for user-typed refs live until a 422 evicts them or the process exits,
/// each bounded by the parser's 1 MiB file cap and 65,535 chars per kept value.
static DISPATCH_PROBE_CACHE: OnceLock<DispatchProbeCache> = OnceLock::new();

fn dispatch_probe_cache() -> &'static DispatchProbeCache {
    DISPATCH_PROBE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// When each `(repo_path, slug, git_ref)` was last evicted. Taken after the cache lock,
/// never alone, so an eviction and a store can't interleave.
type ProbeEvictions = Mutex<HashMap<(String, String, String), Instant>>;

/// A fetch that started before its ref's eviction may have read the refused schema, so
/// its answer is dropped instead of re-filling the cache. One stamp per evicted ref.
static DISPATCH_PROBE_EVICTIONS: OnceLock<ProbeEvictions> = OnceLock::new();

fn probe_evictions() -> &'static ProbeEvictions {
    DISPATCH_PROBE_EVICTIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Return the cached answer for `(repo_path, slug, path, git_ref)` only if an entry
/// exists AND it was probed less than its kind's window ago — the stored answer picks
/// the window, so one cache serves every kind. The lock is held only long enough to
/// clone the value.
fn probe_cache_get(
    repo_path: &str,
    slug: &str,
    path: &str,
    git_ref: &str,
    ttl: ProbeTtl,
) -> Option<DispatchProbe> {
    let guard = dispatch_probe_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let (probed_at, probe) = guard.get(&(
        repo_path.to_string(),
        slug.to_string(),
        path.to_string(),
        git_ref.to_string(),
    ))?;
    let window = if !probe.declared {
        ttl.absent
    } else if probe.inputs.is_some() {
        ttl.inputs
    } else {
        ttl.declared
    };
    (probed_at.elapsed() < window).then(|| probe.clone())
}

/// Record `probe` as the answer for `(repo_path, slug, path, git_ref)`, stamped when its
/// fetch STARTED, unless that ref was evicted after the fetch began.
fn probe_cache_put(
    repo_path: &str,
    slug: &str,
    path: &str,
    git_ref: &str,
    probed_at: Instant,
    probe: DispatchProbe,
) {
    let mut cache = dispatch_probe_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let evicted_at = probe_evictions()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&(repo_path.to_string(), slug.to_string(), git_ref.to_string()))
        .copied();
    if evicted_at.is_some_and(|at| probed_at < at) {
        return;
    }
    cache.insert(
        (
            repo_path.to_string(),
            slug.to_string(),
            path.to_string(),
            git_ref.to_string(),
        ),
        (probed_at, probe),
    );
}

/// Drop every cached answer for `git_ref` in `(repo_path, slug)`: GitHub just refused
/// a dispatch's inputs there, so the cached schema is stale.
pub(crate) fn evict_probe_entries(repo_path: &str, slug: &str, git_ref: &str) {
    let mut cache = dispatch_probe_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let mut evictions = probe_evictions().lock().unwrap_or_else(|p| p.into_inner());
    // A stamp older than the longest window can veto nothing (a read that old is already
    // expired), so pruning here keeps the map bounded by recently evicted refs.
    evictions.retain(|_, at| at.elapsed() < DISPATCH_PROBE_TTL.declared);
    evictions.insert(
        (repo_path.to_string(), slug.to_string(), git_ref.to_string()),
        Instant::now(),
    );
    cache.retain(|(repo, s, _, r), _| !(repo == repo_path && s == slug && r == git_ref));
}

/// Split the active workflows into verdicts already decided and the files that still
/// need a contents fetch. Cache hits are resolved HERE, before the fan-out, so a hit
/// never takes a [`DISPATCH_PROBE_GATE`] permit nor spawns a gh process.
fn plan_probes<'a>(
    workflows: &'a [Workflow],
    repo_path: &str,
    slug: &str,
    git_ref: &str,
    ttl: ProbeTtl,
) -> (HashMap<String, DispatchProbe>, Vec<&'a Workflow>) {
    let mut map = HashMap::new();
    let mut probes: Vec<&Workflow> = Vec::new();
    for w in workflows.iter().filter(|w| w.state == "active") {
        match classify_workflow_path(&w.path) {
            PathVerdict::NotDispatchable => {
                map.insert(
                    w.id.to_string(),
                    DispatchProbe {
                        declared: false,
                        inputs: None,
                    },
                );
            }
            PathVerdict::Unknown => {}
            PathVerdict::Fetch => match probe_cache_get(repo_path, slug, &w.path, git_ref, ttl) {
                Some(probe) => {
                    map.insert(w.id.to_string(), probe);
                }
                None => probes.push(w),
            },
        }
    }
    (map, probes)
}

/// Which active workflows declare a `workflow_dispatch` trigger at `git_ref`, and the
/// inputs each declares. Keyed by stringified workflow id. A workflow ABSENT from the
/// map is unknown (probe failed) — callers fail open and keep it offered. Per-file
/// answers are served from [`DISPATCH_PROBE_CACHE`] within their kind's
/// [`DISPATCH_PROBE_TTL`] window; the workflow LIST is always re-read, so a newly added
/// workflow shows up immediately.
#[tauri::command]
pub async fn gh_workflow_dispatchable(
    repo_path: String,
    git_ref: String,
) -> AppResult<HashMap<String, DispatchProbe>> {
    validate_ref(&git_ref)?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    // Listed server-side: a frontend-supplied path would aim the contents fetch
    // at a file of the caller's choosing.
    let workflows = fetch_workflows(&repo_path, &slug).await?;
    let ref_field = format!("ref={git_ref}");
    let (mut map, probes) =
        plan_probes(&workflows, &repo_path, &slug, &git_ref, DISPATCH_PROBE_TTL);

    let results = crate::forge::futures_join_all(probes.iter().map(|w| {
        let endpoint = format!("repos/{slug}/contents/{}", w.path);
        let repo_path = repo_path.as_str();
        let ref_field = ref_field.as_str();
        let path = w.path.as_str();
        async move {
            let _permit = DISPATCH_PROBE_GATE.acquire().await.ok();
            // Stamped before the read, after the queue: the stamp is what lets a 422
            // eviction landing mid-read drop this answer.
            let probed_at = Instant::now();
            // `--method GET` is mandatory: `gh api` with `-f` fields present
            // defaults to POST, and only under GET do they become query
            // params. `-f` never `-F` — `-F`'s leading-`@` magic reads host files.
            let res = run_gh(
                Some(repo_path),
                &[
                    "api",
                    "--method",
                    "GET",
                    &endpoint,
                    "-H",
                    "Accept: application/vnd.github.raw",
                    "-f",
                    ref_field,
                ],
                GH_NETWORK_TIMEOUT,
            )
            .await;
            (w.id, path, probed_at, res)
        }
    }))
    .await;
    for (id, path, probed_at, res) in results {
        // A failed fetch leaves the key ABSENT — "unknown" must not read as
        // "not dispatchable", which would hide a runnable workflow — and stays out
        // of the cache, so the next call re-probes instead of pinning the failure.
        if let Ok(out) = res {
            let text = out.stdout_lossy();
            let declared = yaml_declares_workflow_dispatch(&text);
            // The substring alone decides `declared`; a failed parse costs only the
            // inputs. A non-declaring file is never parsed.
            let inputs = if declared {
                parse_workflow_dispatch_inputs(&text)
            } else {
                None
            };
            let probe = DispatchProbe { declared, inputs };
            probe_cache_put(&repo_path, &slug, path, &git_ref, probed_at, probe.clone());
            map.insert(id.to_string(), probe);
        }
    }
    Ok(map)
}

/// The lead both input-422 arms of [`humanize_dispatch_error`] write. The frontend's
/// `isDispatchInputsError` matches this exact text, so the two must stay identical.
pub(crate) const DISPATCH_INPUTS_REJECTED_LEAD: &str = "Workflow inputs rejected: ";

/// GitHub's 422s for a dispatch reach the user as gh's raw HTTP line, API URL
/// included. Lead with a plain sentence — the toast shows only the first line — and
/// keep the raw text below it for the details view. GitHub doesn't document its input
/// 422 wording, so those arms match a substring and name inputs best-effort.
fn humanize_dispatch_error(raw: &str, git_ref: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("workflow does not have") && lower.contains("workflow_dispatch") {
        return format!(
            "This workflow can't be run manually: it has no workflow_dispatch trigger on \"{git_ref}\".\n\n{raw}"
        );
    }
    let names = quoted_tokens(raw);
    let was = if names.len() > 1 { "weren't" } else { "wasn't" };
    let names = (!names.is_empty()).then(|| names.join(", "));
    let clause = if lower.contains("unexpected inputs provided") {
        names.map_or_else(
            || "got an input it doesn't declare".to_string(),
            |n| format!("doesn't declare {n}"),
        )
    } else if lower.contains("required input") && lower.contains("not provided") {
        names.map_or_else(
            || "requires an input that wasn't sent".to_string(),
            |n| format!("requires {n}, which {was} sent"),
        )
    } else {
        return raw.to_string();
    };
    // Surface-neutral: the Run workflow dialog and the MCP dispatch tool both show it, and
    // it promises no re-read (the MCP server keeps no input schema, and a retry resends).
    format!(
        "{DISPATCH_INPUTS_REJECTED_LEAD}this workflow on \"{git_ref}\" {clause}. The workflow file on that ref decides which inputs GitHub accepts.\n\n{raw}"
    )
}

/// Every non-empty single- or double-quoted token in `raw`, in order and deduplicated.
fn quoted_tokens(raw: &str) -> Vec<&str> {
    let mut tokens: Vec<&str> = Vec::new();
    let mut rest = raw;
    while let Some(start) = rest.find(['\'', '"']) {
        let quote = rest.as_bytes()[start] as char;
        let after = &rest[start + 1..];
        let Some(end) = after.find(quote) else { break };
        let token = &after[..end];
        if !token.is_empty() && !tokens.contains(&token) {
            tokens.push(token);
        }
        rest = &after[end + 1..];
    }
    tokens
}

/// The `gh workflow run` argv; `--json` (last) makes gh read the inputs as one
/// JSON object on stdin. Pure, so the shape is pinned without a spawn.
fn workflow_run_args(slug: &str, workflow: &str, git_ref: &str, json_inputs: bool) -> Vec<String> {
    let mut args: Vec<String> = ["workflow", "run", "-R", slug, workflow, "--ref", git_ref]
        .map(String::from)
        .to_vec();
    if json_inputs {
        args.push("--json".into());
    }
    args
}

/// A dispatch's inputs as one JSON object whose every value is a string, for gh's
/// stdin, so no value meets argv's length cap or a `.cmd` shim.
fn workflow_inputs_json(inputs: &HashMap<String, String>) -> String {
    serde_json::Value::Object(
        inputs
            .iter()
            .map(|(k, v)| (k.clone(), serde_json::Value::from(v.as_str())))
            .collect(),
    )
    .to_string()
}

/// Manually dispatches a workflow (`workflow_dispatch`) on a ref, with inputs.
/// `workflow` is the numeric id or the file name (e.g. "ci.yml").
pub async fn gh_workflow_run(
    repo_path: String,
    workflow: String,
    git_ref: String,
    inputs: HashMap<String, String>,
) -> AppResult<()> {
    if workflow.is_empty() || workflow.starts_with('-') {
        return Err(AppError::InvalidArgument(format!(
            "invalid workflow: {workflow}"
        )));
    }
    validate_ref(&git_ref)?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    if let Some(k) = inputs.keys().find(|k| k.is_empty() || k.starts_with('-')) {
        return Err(AppError::InvalidArgument(format!("invalid input key: {k}")));
    }
    let args = workflow_run_args(&slug, &workflow, &git_ref, !inputs.is_empty());
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let run = if inputs.is_empty() {
        run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT).await
    } else {
        let json = workflow_inputs_json(&inputs);
        run_gh_input(Some(&repo_path), &arg_refs, &json, GH_NETWORK_TIMEOUT).await
    };
    run.map_err(|e| match e {
        AppError::Gh(msg) => {
            let message = humanize_dispatch_error(&msg, &git_ref);
            // GitHub refused the inputs, so this process's cached schema for the ref is
            // stale; only the GUI's next probe reads it (the MCP server's cache is empty).
            if message.starts_with(DISPATCH_INPUTS_REJECTED_LEAD) {
                evict_probe_entries(&repo_path, &slug, &git_ref);
            }
            AppError::Gh(message)
        }
        other => crate::forge::timed_out_write(
            other,
            "GitHub",
            crate::forge::LandedWrite::Created("workflow run"),
        ),
    })?;
    Ok(())
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{
        appended, flips, holds, lex_rust, open_text, spliced, Kind, Node, Scan,
    };
    use serde_json::json;

    /// A dispatch WITH inputs adds `--json` as the last element and nothing else;
    /// without inputs the argv is the plain run.
    #[test]
    fn workflow_run_args_add_json_only_for_inputs() {
        let plain = ["workflow", "run", "-R", "o/r", "ci.yml", "--ref", "main"];
        assert_eq!(workflow_run_args("o/r", "ci.yml", "main", false), plain);
        let json = workflow_run_args("o/r", "ci.yml", "main", true);
        assert_eq!(json[..plain.len()], plain);
        assert_eq!(json[plain.len()..], ["--json"]);
    }

    /// Every input reaches gh as a JSON string member, byte for byte, however
    /// long and whatever it holds.
    #[test]
    fn workflow_inputs_json_carries_every_value_verbatim() {
        let mut hostile = String::from("-dash \"quoted\" \\\\\\ run\r\n%PATH% & ^ | \0 end\n@at\n");
        while hostile.len() < 50_000 {
            hostile.push_str("line with \"quotes\", \\ and %TEMP% & ^ |\r\n");
        }
        let inputs = HashMap::from([
            ("long".to_string(), hostile.clone()),
            ("plain".to_string(), "v".to_string()),
            ("empty".to_string(), String::new()),
        ]);
        let parsed: serde_json::Value =
            serde_json::from_str(&workflow_inputs_json(&inputs)).unwrap();
        let object = parsed.as_object().unwrap();
        assert_eq!(object.len(), inputs.len());
        for (k, v) in &inputs {
            assert_eq!(object[k].as_str(), Some(v.as_str()), "{k}");
        }
        assert_eq!(workflow_inputs_json(&HashMap::new()), "{}");
    }

    /// Inputs go to gh on stdin behind `--json`; a dispatch without inputs keeps the
    /// plain `run_gh` call, and the key guard runs before either.
    #[test]
    fn workflow_dispatch_sends_its_inputs_on_stdin() {
        let src = include_str!("actions.rs").replace("\r\n", "\n");
        let src = src.split("\nmod tests {").next().unwrap();
        let scan = Scan::of_fn("github/actions.rs", src, "gh_workflow_run");
        // `stmt` starts with a call of exactly `run` taking `args`.
        fn opens_with(s: &Scan, stmt: Node<'_>, run: &str, args: &[&str]) -> bool {
            s.calls(run)
                .iter()
                .any(|c| c.path() == run && c.at().start == stmt.at().start && c.args_are(args))
        }
        let wired = |s: &Scan| -> Result<(), String> {
            // The builder of any suffix spelled first counts from where its name is spelled: a
            // method's receiver may hold the guard, or another builder.
            // A builder read by token shape panics on its receiver read (none today), failing
            // closed.
            let guard = s
                .lits()
                .filter(|l| l.value() == Some("invalid input key: {k}"))
                .first();
            let named_at = |b: &Node| b.receiver().map_or(b.at().start, |r| r.at().end);
            let builder = s
                .reach("workflow_run_args")
                .iter()
                .min_by_key(|b| named_at(b));
            let first = guard.zip(builder).is_some_and(|(g, b)| {
                g.at().start < named_at(&b)
                    && b.args_are(&["&slug", "&workflow", "&git_ref", "!inputs.is_empty()"])
            });
            if !first {
                return Err("guard first".into());
            }
            // The first unannotated `let run =` bound to an If on `inputs.is_empty()`; another
            // `run` is not it.
            let branch = s
                .nodes()
                .kind(Kind::Local)
                .filter(|l| {
                    l.text()
                        .starts_with(&crate::source_scan::tokens("let run ="))
                        && l.expr().is_some_and(|i| {
                            i.kind() == Kind::If
                                && i.cond().is_some_and(|c| c.is("inputs.is_empty()"))
                        })
                })
                .first()
                .and_then(|l| l.expr());
            let plain = ["Some(&repo_path)", "&arg_refs", "GH_NETWORK_TIMEOUT"];
            let no_inputs = branch.is_some_and(|i| {
                i.stmts()
                    .first()
                    .is_some_and(|f| opens_with(s, f, "run_gh", &plain))
            });
            if !no_inputs {
                return Err("no-inputs arm".into());
            }
            let stdin = [
                "Some(&repo_path)",
                "&arg_refs",
                "&json",
                "GH_NETWORK_TIMEOUT",
            ];
            let inputs = branch
                .and_then(|i| i.else_body())
                .filter(|e| e.kind() == Kind::Block)
                .is_some_and(|e| {
                    e.stmts().iter().any(|l| {
                        l.is(JSON)
                            && l.next()
                                .is_some_and(|n| opens_with(s, n, "run_gh_input", &stdin))
                    })
                });
            if !inputs {
                return Err("inputs arm".into());
            }
            let humanized = s
                .calls("humanize_dispatch_error")
                .iter()
                .any(|c| c.args_are(&["&msg", "&git_ref"]));
            if !humanized {
                return Err("humanized".into());
            }
            let evicts = s
                .calls("evict_probe_entries")
                .iter()
                .any(|c| c.args_are(&["&repo_path", "&slug", "&git_ref"]));
            if !evicts {
                return Err("evicts".into());
            }
            if s.lits().iter().any(|l| l.value() == Some("-f")) {
                return Err("no -f".into());
            }
            if s.lits().iter().any(|l| l.value() == Some("{k}={v}")) {
                return Err("no k=v".into());
            }
            Ok(())
        };
        if let Err(clause) = wired(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let label = scan.label();
        let body = open_text(&scan);
        // The `let run` bound to the If, by its node: its `=` (the last of code before the
        // initializer, comments and literals blanked) and the pattern's end before it.
        let run_eq = |text: &str| {
            let s = Scan::body(label, text);
            let l = s
                .nodes()
                .kind(Kind::Local)
                .filter(|l| {
                    l.expr().is_some_and(|i| {
                        i.kind() == Kind::If && i.cond().is_some_and(|c| c.is("inputs.is_empty()"))
                    })
                })
                .expect_one();
            let init = l.expr().expect("a `let` with an initializer").at().start;
            let masked = lex_rust(s.text())
                .unwrap_or_else(|e| panic!("{label}: {e}"))
                .masked_view();
            let eq = l.at().start
                + masked[l.at().start..init]
                    .rfind('=')
                    .expect("a `let` with an initializer");
            (
                l.at().start + l.src()[..eq - l.at().start].trim_end().len(),
                eq,
            )
        };
        let annotate = |text: &str| {
            let (pat_end, _) = run_eq(text);
            spliced(text, pat_end..pat_end, ": _")
        };
        // The initializer on the line after the `=` holds, and its annotation still flips.
        let (_, eq) = run_eq(&body);
        let reflowed = format!("{}=\n        {}", &body[..eq], body[eq + 1..].trim_start());
        holds(&wired, &scan, &reflowed, "a reflowed `let run`");
        // A comment holding `=` between the binding and its `=` never takes the annotation.
        let commented = body.replacen("let run = if", "let run /* a=b */ = if", 1);
        holds(&wired, &scan, &commented, "a commented `=`");
        for (what, base) in [
            ("an annotated `let run`", &body),
            ("an annotated reflowed `let run`", &reflowed),
            ("an annotated `let run` with a commented `=`", &commented),
        ] {
            let annotated = annotate(base);
            assert_ne!(&annotated, base);
            assert_eq!(
                wired(&Scan::body(label, &annotated)),
                Err("no-inputs arm".to_string()),
                "{label}: {what} must flip"
            );
        }
        const PLAIN_RUN: &str = "run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT)";
        const JSON: &str = "let json = workflow_inputs_json(&inputs);";
        const STDIN_RUN: &str =
            "run_gh_input(Some(&repo_path), &arg_refs, &json, GH_NETWORK_TIMEOUT)";
        for (what, mutant, clause) in [
            (
                "a builder ahead of the guard",
                body.replacen(
                    "    validate_ref(&git_ref)?;",
                    "    x.workflow_run_args(&slug, &workflow, &git_ref, !inputs.is_empty());\n    validate_ref(&git_ref)?;",
                    1,
                ),
                "guard first",
            ),
            (
                "an earlier builder inside a method builder's receiver",
                body.replacen(
                    "let args = workflow_run_args(&slug",
                    "let args = g(workflow_run_args(a)).workflow_run_args(&slug",
                    1,
                ),
                "guard first",
            ),
            (
                "the json pair out of the else",
                appended(
                    label,
                    &body.replacen(JSON, "let json2 = workflow_inputs_json(&inputs);", 1),
                    &format!("{JSON}\n{STDIN_RUN}"),
                ),
                "inputs arm",
            ),
            (
                "another guard",
                body.replacen("\"invalid input key: {k}\"", "\"bad key: {k}\"", 1),
                "guard first",
            ),
            (
                "a builder always asking for json",
                body.replacen("&git_ref, !inputs.is_empty())", "&git_ref, true)", 1),
                "guard first",
            ),
            (
                "losing the no-inputs run_gh arm",
                body.replacen(
                    "run_gh(Some(&repo_path)",
                    "run_gh_input(Some(&repo_path)",
                    1,
                ),
                "no-inputs arm",
            ),
            (
                "an inverted branch",
                body.replacen("if inputs.is_empty() {", "if !inputs.is_empty() {", 1),
                "no-inputs arm",
            ),
            (
                "a plain run that is no statement's start",
                body.replacen(PLAIN_RUN, &format!("x({PLAIN_RUN})"), 1),
                "no-inputs arm",
            ),
            (
                "a plain run of another module",
                body.replacen(PLAIN_RUN, &format!("crate::github::{PLAIN_RUN}"), 1),
                "no-inputs arm",
            ),
            (
                "a plain run on another timeout",
                body.replacen(
                    PLAIN_RUN,
                    "run_gh(Some(&repo_path), &arg_refs, GH_TIMEOUT)",
                    1,
                ),
                "no-inputs arm",
            ),
            (
                "a renamed json",
                body.replacen(JSON, "let json2 = workflow_inputs_json(&inputs);", 1),
                "inputs arm",
            ),
            (
                "inputs read from elsewhere",
                body.replacen(JSON, "let json = String::new();", 1),
                "inputs arm",
            ),
            (
                "an annotated json",
                body.replacen(
                    JSON,
                    "let json: String = workflow_inputs_json(&inputs);",
                    1,
                ),
                "inputs arm",
            ),
            (
                "a let-else json",
                body.replacen(
                    JSON,
                    "let json = workflow_inputs_json(&inputs) else { return x };",
                    1,
                ),
                "inputs arm",
            ),
            (
                "another stdin",
                body.replacen("&json, GH_NETWORK_TIMEOUT", "&other, GH_NETWORK_TIMEOUT", 1),
                "inputs arm",
            ),
            (
                "another ref in the message",
                body.replacen(
                    "humanize_dispatch_error(&msg, &git_ref)",
                    "humanize_dispatch_error(&msg, &slug)",
                    1,
                ),
                "humanized",
            ),
            (
                "another ref evicted",
                body.replacen(
                    "evict_probe_entries(&repo_path, &slug, &git_ref)",
                    "evict_probe_entries(&repo_path, &slug, &slug)",
                    1,
                ),
                "evicts",
            ),
            (
                "inputs back on argv",
                appended(
                    label,
                    &body,
                    "args.push(\"-f\".into()); args.push(format!(\"{k}={v}\"))",
                ),
                "no -f",
            ),
            (
                "a field flag",
                appended(label, &body, "args.push(\"-f\".into())"),
                "no -f",
            ),
            (
                "a key=value argument",
                appended(label, &body, "args.push(format!(\"{k}={v}\"))"),
                "no k=v",
            ),
            (
                "a key=value literal",
                appended(label, &body, "let _ = \"{k}={v}\""),
                "no k=v",
            ),
        ] {
            flips(&wired, &scan, &mutant, what, clause);
        }
        // A guard held in a method builder's receiver is still spelled before its name.
        let renamed = body.replacen("\"invalid input key: {k}\"", "\"bad key: {k}\"", 1);
        assert_ne!(renamed, body, "{label}: a receiver-held guard");
        let held = renamed.replacen(
            "workflow_run_args(&slug",
            "f(\"invalid input key: {k}\").workflow_run_args(&slug",
            1,
        );
        assert_ne!(held, renamed, "{label}: a receiver-held guard");
        assert_eq!(
            wired(&Scan::body(label, &held)),
            Ok(()),
            "{label}: a receiver-held guard"
        );
        // Another `run` binding ahead is not the branch.
        let other_run = body.replacen("    let args = ", "    let run = 0;\n    let args = ", 1);
        holds(&wired, &scan, &other_run, "another run binding");
        // A spelling in a string literal is no call.
        let decoy = appended(
            label,
            &body.replacen("humanize_dispatch_error(", "humanize(", 1),
            "let _ = \"humanize_dispatch_error(&msg, &git_ref)\"",
        );
        assert_eq!(
            wired(&Scan::body(label, &decoy)),
            Err("humanized".to_string()),
            "{label}: a renamed call beside its spelling"
        );
    }

    fn cache_updated_at() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-10-24T16:37:10Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    fn completed_probe() -> RestRunProbe {
        RestRunProbe {
            status: "completed".into(),
            updated_at: "2026-10-24T16:37:10Z".into(),
        }
    }

    fn cache_detail() -> RunDetail {
        serde_json::from_value(json!({
            "databaseId": 42, "status": "completed",
            "jobs": [{"databaseId": 7, "status": "completed"}]
        }))
        .unwrap()
    }

    fn cache_entry(now: Instant) -> CachedRunDetail {
        CachedRunDetail {
            updated_at: cache_updated_at(),
            epoch: 3,
            filled_at: now,
            touched: now,
            detail: cache_detail(),
        }
    }

    fn cache_key(id: u64) -> CompletedRunKey {
        ("repo".into(), Some("github.com".into()), "o/r".into(), id)
    }

    fn assert_cached_entry_eq(actual: &CachedRunDetail, expected: &CachedRunDetail) {
        assert_eq!(actual.updated_at, expected.updated_at);
        assert_eq!(actual.epoch, expected.epoch);
        assert_eq!(actual.filled_at, expected.filled_at);
        assert_eq!(actual.touched, expected.touched);
        assert_eq!(
            serde_json::to_value(&actual.detail).unwrap(),
            serde_json::to_value(&expected.detail).unwrap()
        );
    }

    #[test]
    fn settle_checked_entry_serves_by_touching_only_the_checked_entry() {
        let now = Instant::now();
        let checked = cache_entry(now);
        let other = cache_entry(now);
        let mut cache = HashMap::from([
            (cache_key(1), checked.clone()),
            (cache_key(2), other.clone()),
        ]);
        let later = now + Duration::from_secs(1);
        settle_checked_entry(
            &mut cache,
            &cache_key(1),
            &checked,
            &CacheVerdict::Serve,
            later,
        );
        let mut expected = checked;
        expected.touched = later;
        assert_eq!(cache.len(), 2);
        assert_cached_entry_eq(&cache[&cache_key(1)], &expected);
        assert_cached_entry_eq(&cache[&cache_key(2)], &other);
    }

    #[test]
    fn settle_checked_entry_evicts_only_the_checked_entry() {
        let now = Instant::now();
        let checked = cache_entry(now);
        let other = cache_entry(now);
        let mut cache = HashMap::from([
            (cache_key(1), checked.clone()),
            (cache_key(2), other.clone()),
        ]);
        settle_checked_entry(
            &mut cache,
            &cache_key(1),
            &checked,
            &CacheVerdict::EvictAndRefetch,
            now + Duration::from_secs(1),
        );
        assert_eq!(cache.len(), 1);
        assert!(!cache.contains_key(&cache_key(1)));
        assert_cached_entry_eq(&cache[&cache_key(2)], &other);
    }

    fn assert_refill_survives(checked: &CachedRunDetail, replacement: &CachedRunDetail) {
        for verdict in [CacheVerdict::Serve, CacheVerdict::EvictAndRefetch] {
            let mut cache = HashMap::from([(cache_key(1), replacement.clone())]);
            settle_checked_entry(
                &mut cache,
                &cache_key(1),
                checked,
                &verdict,
                replacement.touched + Duration::from_secs(1),
            );
            assert_eq!(cache.len(), 1);
            assert_cached_entry_eq(&cache[&cache_key(1)], replacement);
        }
    }

    #[test]
    fn settle_checked_entry_preserves_a_concurrent_fill_timestamp() {
        let checked = cache_entry(Instant::now());
        let mut replacement = checked.clone();
        replacement.filled_at += Duration::from_secs(1);
        assert_refill_survives(&checked, &replacement);
    }

    #[test]
    fn settle_checked_entry_preserves_a_changed_update_timestamp() {
        let checked = cache_entry(Instant::now());
        let mut replacement = checked.clone();
        replacement.updated_at += chrono::Duration::seconds(1);
        assert_refill_survives(&checked, &replacement);
    }

    #[test]
    fn fill_timestamp_refuses_probe_errors_and_unfillable_details() {
        let mut detail = cache_detail();
        let timestamp = Some(cache_updated_at());
        assert_eq!(fill_timestamp(false, &detail, timestamp), timestamp);
        assert_eq!(fill_timestamp(true, &detail, timestamp), None);
        assert_eq!(fill_timestamp(false, &detail, None), None);
        detail.jobs[0].status = "in_progress".into();
        assert_eq!(fill_timestamp(false, &detail, timestamp), None);
    }

    #[test]
    fn run_view_fields_request_updated_at_as_a_whole_field() {
        assert!(RUN_VIEW_FIELDS.split(',').any(|field| field == "updatedAt"));
    }

    const RUN_VIEW_FIXTURE: &str = r#"{
        "databaseId": 40112384090,
        "number": 42,
        "displayTitle": "Test workflow",
        "status": "completed",
        "conclusion": "success",
        "workflowName": "CI",
        "headBranch": "main",
        "event": "pull_request",
        "createdAt": "2026-10-24T16:36:00Z",
        "url": "https://github.com/o/r/actions/runs/40112384090",
        "headSha": "0123456789012345678901234567890123456789",
        "jobs": [{
            "databaseId": 70000000001,
            "name": "test",
            "status": "completed",
            "conclusion": "success",
            "startedAt": "2026-10-24T16:36:01Z",
            "completedAt": "2026-10-24T16:37:09Z",
            "url": "https://github.com/o/r/actions/runs/40112384090/job/70000000001",
            "steps": [{
                "name": "Run tests",
                "status": "completed",
                "conclusion": "success",
                "number": 1,
                "startedAt": "2026-10-24T16:36:02Z",
                "completedAt": "2026-10-24T16:37:08Z"
            }]
        }],
        "updatedAt": "2026-10-24T16:37:10Z"
    }"#;

    #[test]
    fn run_view_fixture_parses_detail_and_fill_timestamp() {
        let value: serde_json::Value = serde_json::from_str(RUN_VIEW_FIXTURE).unwrap();
        let mut keys: Vec<_> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let mut requested: Vec<_> = RUN_VIEW_FIELDS.split(',').collect();
        keys.sort_unstable();
        requested.sort_unstable();
        assert_eq!(keys, requested);
        let detail: RunDetail = serde_json::from_str(RUN_VIEW_FIXTURE).unwrap();
        let twin: GhRunUpdatedAt = serde_json::from_str(RUN_VIEW_FIXTURE).unwrap();
        assert_eq!(detail.id, 40_112_384_090);
        assert_eq!(detail.jobs.len(), 1);
        assert_eq!(detail.jobs[0].steps.len(), 1);
        assert_eq!(detail.jobs[0].steps[0].name, "Run tests");
        let timestamp = parse_run_updated_at(&twin.updated_at);
        assert_eq!(timestamp, Some(cache_updated_at()));
        assert_eq!(fill_timestamp(false, &detail, timestamp), timestamp);
    }

    #[test]
    fn run_probe_null_strings_parse_as_empty() {
        let valid: RestRunProbe =
            serde_json::from_str(r#"{"status":"completed","updated_at":"2026-10-24T16:37:10Z"}"#)
                .unwrap();
        assert_eq!(valid.status, "completed");
        assert_eq!(
            parse_run_updated_at(&valid.updated_at),
            Some(cache_updated_at())
        );
        let probe: RestRunProbe =
            serde_json::from_str(r#"{"status":null,"updated_at":null}"#).unwrap();
        assert_eq!(probe.status, "");
        assert_eq!(probe.updated_at, "");
    }

    #[test]
    fn run_view_null_update_timestamp_parses_as_empty() {
        let valid: GhRunUpdatedAt = serde_json::from_str(RUN_VIEW_FIXTURE).unwrap();
        assert_eq!(
            parse_run_updated_at(&valid.updated_at),
            Some(cache_updated_at())
        );
        let twin: GhRunUpdatedAt = serde_json::from_str(r#"{"updatedAt":null}"#).unwrap();
        assert_eq!(twin.updated_at, "");
    }

    #[test]
    fn completed_cache_requires_completed_probe() {
        let mut probe = completed_probe();
        assert_eq!(
            completed_cache_verdict(&probe, cache_updated_at(), 3, 3, Duration::ZERO),
            CacheVerdict::Serve
        );
        for status in ["in_progress", "queued", ""] {
            probe.status = status.into();
            assert_eq!(
                completed_cache_verdict(&probe, cache_updated_at(), 3, 3, Duration::ZERO),
                CacheVerdict::EvictAndRefetch
            );
        }
    }

    #[test]
    fn completed_cache_requires_same_updated_at_after_approval() {
        let mut probe = completed_probe();
        probe.updated_at = "2026-10-24T12:37:10-04:00".into();
        assert_eq!(
            completed_cache_verdict(&probe, cache_updated_at(), 3, 3, Duration::ZERO),
            CacheVerdict::Serve
        );
        probe.updated_at = "2026-10-24T16:37:11Z".into();
        assert_eq!(
            completed_cache_verdict(&probe, cache_updated_at(), 3, 3, Duration::ZERO),
            CacheVerdict::EvictAndRefetch
        );
    }

    fn assert_probe_timestamp_refused(raw: &str) {
        let mut probe = completed_probe();
        assert_eq!(
            completed_cache_verdict(&probe, cache_updated_at(), 3, 3, Duration::ZERO),
            CacheVerdict::Serve
        );
        probe.updated_at = raw.into();
        assert_eq!(
            completed_cache_verdict(&probe, cache_updated_at(), 3, 3, Duration::ZERO),
            CacheVerdict::EvictAndRefetch
        );
    }

    #[test]
    fn completed_cache_refuses_empty_probe_timestamp() {
        assert_probe_timestamp_refused("");
    }

    #[test]
    fn completed_cache_refuses_unparseable_probe_timestamp() {
        assert_probe_timestamp_refused("not a timestamp");
    }

    #[test]
    fn completed_cache_refuses_go_zero_probe_timestamp() {
        assert_probe_timestamp_refused("0001-01-01T00:00:00Z");
    }

    #[test]
    fn completed_cache_requires_same_epoch() {
        assert_eq!(
            completed_cache_verdict(&completed_probe(), cache_updated_at(), 3, 3, Duration::ZERO),
            CacheVerdict::Serve
        );
        assert_eq!(
            completed_cache_verdict(&completed_probe(), cache_updated_at(), 3, 4, Duration::ZERO),
            CacheVerdict::EvictAndRefetch
        );
    }

    #[test]
    fn completed_cache_expires_at_the_fill_age_boundary() {
        assert_eq!(
            completed_cache_verdict(
                &completed_probe(),
                cache_updated_at(),
                3,
                3,
                COMPLETED_RUN_CACHE_MAX_AGE,
            ),
            CacheVerdict::Serve
        );
        assert_eq!(
            completed_cache_verdict(
                &completed_probe(),
                cache_updated_at(),
                3,
                3,
                COMPLETED_RUN_CACHE_MAX_AGE + Duration::from_nanos(1),
            ),
            CacheVerdict::EvictAndRefetch
        );
    }

    #[test]
    fn completed_detail_fill_requires_completed_run() {
        let mut detail = cache_detail();
        assert!(run_detail_fill_ok(&detail, Some(cache_updated_at())));
        detail.status = "in_progress".into();
        assert!(!run_detail_fill_ok(&detail, Some(cache_updated_at())));
    }

    #[test]
    fn completed_detail_fill_requires_a_timestamp() {
        let detail = cache_detail();
        assert!(run_detail_fill_ok(&detail, Some(cache_updated_at())));
        assert!(!run_detail_fill_ok(&detail, None));
    }

    fn assert_view_timestamp_refused(raw: &str) {
        let detail = cache_detail();
        let valid: GhRunUpdatedAt =
            serde_json::from_value(json!({"updatedAt": "2026-10-24T16:37:10Z"})).unwrap();
        assert!(run_detail_fill_ok(
            &detail,
            parse_run_updated_at(&valid.updated_at),
        ));
        let invalid: GhRunUpdatedAt = serde_json::from_value(json!({"updatedAt": raw})).unwrap();
        assert!(!run_detail_fill_ok(
            &detail,
            parse_run_updated_at(&invalid.updated_at),
        ));
    }

    #[test]
    fn completed_detail_fill_refuses_empty_view_timestamp() {
        assert_view_timestamp_refused("");
    }

    #[test]
    fn completed_detail_fill_refuses_unparseable_view_timestamp() {
        assert_view_timestamp_refused("not a timestamp");
    }

    #[test]
    fn completed_detail_fill_refuses_go_zero_view_timestamp() {
        assert_view_timestamp_refused("0001-01-01T00:00:00Z");
    }

    #[test]
    fn completed_detail_fill_requires_every_job_completed() {
        let mut detail = cache_detail();
        assert!(run_detail_fill_ok(&detail, Some(cache_updated_at())));
        detail.jobs.push(
            serde_json::from_value(json!({"databaseId": 8, "status": "in_progress"})).unwrap(),
        );
        assert!(!run_detail_fill_ok(&detail, Some(cache_updated_at())));
        detail.jobs.clear();
        assert!(run_detail_fill_ok(&detail, Some(cache_updated_at())));
    }

    #[test]
    fn completed_cache_put_evicts_oldest_touch_only_at_capacity() {
        let now = Instant::now();
        let mut cache = HashMap::new();
        for id in 0..COMPLETED_RUN_CACHE_MAX as u64 {
            completed_cache_put(
                &mut cache,
                cache_key(id),
                cache_entry(now + Duration::from_secs(id)),
            );
            assert_eq!(cache.len(), id as usize + 1);
        }
        cache.get_mut(&cache_key(0)).unwrap().touched = now + Duration::from_secs(100);
        completed_cache_put(
            &mut cache,
            cache_key(16),
            cache_entry(now + Duration::from_secs(16)),
        );
        assert_eq!(cache.len(), COMPLETED_RUN_CACHE_MAX);
        assert!(!cache.contains_key(&cache_key(1)));
        for id in [0, 2, 15, 16] {
            assert!(cache.contains_key(&cache_key(id)));
        }
    }

    #[test]
    fn completed_cache_put_replaces_without_evicting_another_key() {
        let now = Instant::now();
        let mut cache = HashMap::new();
        for id in 0..COMPLETED_RUN_CACHE_MAX as u64 {
            cache.insert(cache_key(id), cache_entry(now + Duration::from_secs(id)));
        }
        let mut replacement = cache_entry(now + Duration::from_secs(100));
        replacement.updated_at = cache_updated_at() + chrono::Duration::seconds(1);
        completed_cache_put(&mut cache, cache_key(15), replacement);
        assert_eq!(cache.len(), COMPLETED_RUN_CACHE_MAX);
        assert_eq!(
            cache[&cache_key(15)].updated_at,
            cache_updated_at() + chrono::Duration::seconds(1)
        );
        assert_eq!(cache[&cache_key(0)].updated_at, cache_updated_at());
    }

    #[test]
    fn tail_capped_keeps_whole_chars_within_the_cap() {
        const MARK: &str = "…(earlier output truncated)\n";
        // `€` is 3 bytes at offsets 2..5 of this 7-byte string.
        let text = "ab€cd";
        assert_eq!(text.len(), 7);
        assert_eq!(tail_capped(text.to_string(), 7), text);
        assert_eq!(tail_capped(text.to_string(), 100), text);
        assert_eq!(tail_capped(text.to_string(), 6), format!("{MARK}b€cd"));
        assert_eq!(tail_capped(text.to_string(), 5), format!("{MARK}€cd"));
        // A cut landing inside `€` moves forward past it, never back over the cap.
        assert_eq!(tail_capped(text.to_string(), 4), format!("{MARK}cd"));
        assert_eq!(tail_capped(text.to_string(), 3), format!("{MARK}cd"));
        assert_eq!(tail_capped(text.to_string(), 0), MARK);
        assert_eq!(tail_capped(String::new(), 0), "");
    }

    /// The TS mirror at the top of `src/lib/github/actions.ts` is hand-maintained, so
    /// nothing but this test stops a casing or id-type drift from reaching the UI as
    /// `undefined`. Ids serialize as JSON numbers except `RunJob.id`, deliberately
    /// serialized as a string to preserve u64 precision beyond JS's safe range.
    #[test]
    fn wire_shape_is_pinned() {
        let run = WorkflowRun {
            id: 17_234_567_890,
            number: 42,
            display_title: "fix: guard the cache".to_string(),
            status: "completed".to_string(),
            conclusion: "success".to_string(),
            workflow_name: "rust-tests".to_string(),
            workflow_database_id: 334_643_035,
            head_branch: "refactor/hygiene".to_string(),
            event: "pull_request".to_string(),
            created_at: "2026-08-13T09:00:00Z".to_string(),
            started_at: "2026-08-13T09:00:30Z".to_string(),
            updated_at: "2026-08-13T09:04:10Z".to_string(),
            url: "https://github.com/o/r/actions/runs/17234567890".to_string(),
            head_sha: "c5779b7".to_string(),
            actor: Some(RunActor {
                name: "octocat".to_string(),
                id: "octocat".to_string(),
            }),
        };
        assert_eq!(
            serde_json::to_value(&run).unwrap(),
            json!({
                "id": 17_234_567_890u64,
                "number": 42,
                "displayTitle": "fix: guard the cache",
                "status": "completed",
                "conclusion": "success",
                "workflowName": "rust-tests",
                "workflowDatabaseId": 334_643_035u64,
                "headBranch": "refactor/hygiene",
                "event": "pull_request",
                "createdAt": "2026-08-13T09:00:00Z",
                "startedAt": "2026-08-13T09:00:30Z",
                "updatedAt": "2026-08-13T09:04:10Z",
                "url": "https://github.com/o/r/actions/runs/17234567890",
                "headSha": "c5779b7",
                "actor": { "name": "octocat", "id": "octocat" }
            })
        );

        // A GitHub/GitLab job: string id, `logRef` omitted entirely (the TS mirror
        // declares it optional, and Bitbucket is the only provider that sets it).
        let job = RunJob {
            id: 9_007_199_254_740_993,
            name: "test (windows-latest)".to_string(),
            status: "completed".to_string(),
            conclusion: "failure".to_string(),
            started_at: "2026-08-13T09:00:40Z".to_string(),
            completed_at: "2026-08-13T09:04:00Z".to_string(),
            url: "https://github.com/o/r/actions/runs/17234567890/job/9007199254740993".to_string(),
            steps: vec![RunStep {
                name: "Run tests".to_string(),
                status: "completed".to_string(),
                conclusion: "failure".to_string(),
                number: 3,
                started_at: "2026-08-13T09:00:45Z".to_string(),
                completed_at: "2026-08-13T09:03:55Z".to_string(),
            }],
            log_ref: None,
        };
        let job_value = serde_json::to_value(&job).unwrap();
        assert_eq!(
            job_value,
            json!({
                "id": "9007199254740993",
                "name": "test (windows-latest)",
                "status": "completed",
                "conclusion": "failure",
                "startedAt": "2026-08-13T09:00:40Z",
                "completedAt": "2026-08-13T09:04:00Z",
                "url": "https://github.com/o/r/actions/runs/17234567890/job/9007199254740993",
                "steps": [{
                    "name": "Run tests",
                    "status": "completed",
                    "conclusion": "failure",
                    "number": 3,
                    "startedAt": "2026-08-13T09:00:45Z",
                    "completedAt": "2026-08-13T09:03:55Z"
                }]
            })
        );
        assert!(
            job_value.get("logRef").is_none(),
            "absent logRef must not ship as null"
        );

        let detail = RunDetail {
            id: 17_234_567_890,
            number: 42,
            display_title: "fix: guard the cache".to_string(),
            status: "completed".to_string(),
            conclusion: "success".to_string(),
            workflow_name: "rust-tests".to_string(),
            head_branch: "refactor/hygiene".to_string(),
            event: "pull_request".to_string(),
            created_at: "2026-08-13T09:00:00Z".to_string(),
            url: "https://github.com/o/r/actions/runs/17234567890".to_string(),
            head_sha: "c5779b7".to_string(),
            jobs: vec![],
        };
        assert_eq!(
            serde_json::to_value(&detail).unwrap(),
            json!({
                "id": 17_234_567_890u64,
                "number": 42,
                "displayTitle": "fix: guard the cache",
                "status": "completed",
                "conclusion": "success",
                "workflowName": "rust-tests",
                "headBranch": "refactor/hygiene",
                "event": "pull_request",
                "createdAt": "2026-08-13T09:00:00Z",
                "url": "https://github.com/o/r/actions/runs/17234567890",
                "headSha": "c5779b7",
                "jobs": []
            })
        );

        let workflow = Workflow {
            id: 98_765_432,
            name: "rust-tests".to_string(),
            path: ".github/workflows/rust-tests.yml".to_string(),
            state: "active".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&workflow).unwrap(),
            json!({
                "id": 98_765_432,
                "name": "rust-tests",
                "path": ".github/workflows/rust-tests.yml",
                "state": "active"
            })
        );

        // RunJob ids are strings; run and workflow ids remain JSON numbers.
        for (label, value) in [
            ("WorkflowRun", serde_json::to_value(&run).unwrap()),
            ("RunJob", serde_json::to_value(&job).unwrap()),
            ("RunDetail", serde_json::to_value(&detail).unwrap()),
            ("Workflow", serde_json::to_value(&workflow).unwrap()),
        ] {
            if label == "RunJob" {
                assert!(
                    value["id"].is_string(),
                    "{label}.id must serialize as a JSON string, got {}",
                    value["id"]
                );
            } else {
                assert!(
                    value["id"].is_u64(),
                    "{label}.id must serialize as a JSON number, got {}",
                    value["id"]
                );
            }
        }

        // A provider with no actor (GitLab, or a run whose actor is unknown) sends an
        // explicit null, never an omitted key.
        let anonymous = WorkflowRun { actor: None, ..run };
        let value = serde_json::to_value(&anonymous).unwrap();
        assert_eq!(value["actor"], serde_json::Value::Null);
        assert!(value.as_object().unwrap().contains_key("actor"));
    }

    /// The page envelope crosses the same hand-maintained TS boundary as
    /// `WorkflowRun`, and `totalCount` must reach the UI as `null` — not `0` — when a
    /// provider reports no total, since the panel prints the count only when it has one.
    #[test]
    fn ci_run_page_wire_shape_is_pinned() {
        let page = CiRunPage {
            runs: Vec::new(),
            total_count: Some(4085),
            has_more: true,
        };
        assert_eq!(
            serde_json::to_value(&page).unwrap(),
            json!({ "runs": [], "totalCount": 4085, "hasMore": true })
        );

        let unknown = CiRunPage {
            runs: Vec::new(),
            total_count: None,
            has_more: false,
        };
        assert_eq!(
            serde_json::to_value(&unknown).unwrap(),
            json!({ "runs": [], "totalCount": null, "hasMore": false })
        );
    }

    /// Field values captured verbatim from `gh api --method GET
    /// repos/theBGuy/GitDesktop/actions/runs`, trimmed to the keys the mapping reads
    /// plus the `url`/`name` pair REST spells differently from the neutral row. The id
    /// is past 2^32, so a `u32` field would truncate rather than merely warn.
    #[test]
    fn rest_runs_map_onto_the_neutral_row() {
        let body = r#"{
            "total_count": 4085,
            "workflow_runs": [
                {
                    "id": 33705563157,
                    "name": "changelog",
                    "head_branch": "fix/resolve-walk-scope-required-checks",
                    "head_sha": "195b9e99c92fe7814cd9b063cf0ddeda1f3d4d19",
                    "path": ".github/workflows/changelog.yml",
                    "display_title": "fix(pulls,conflicts): scope AI resolve walks",
                    "run_number": 1346,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "success",
                    "workflow_id": 307406754,
                    "url": "https://api.github.com/repos/theBGuy/GitDesktop/actions/runs/33705563157",
                    "html_url": "https://github.com/theBGuy/GitDesktop/actions/runs/33705563157",
                    "created_at": "2026-09-03T01:54:57Z",
                    "updated_at": "2026-09-03T01:55:13Z",
                    "run_started_at": "2026-09-03T01:54:57Z"
                },
                {
                    "id": null,
                    "name": null,
                    "run_number": null,
                    "workflow_id": null,
                    "display_title": "a row stripped to nulls",
                    "status": "completed",
                    "conclusion": "success",
                    "html_url": "https://github.com/theBGuy/GitDesktop/actions/runs/0",
                    "created_at": "2026-09-03T01:00:00Z",
                    "updated_at": "2026-09-03T01:00:10Z"
                },
                {
                    "id": 33705353404,
                    "name": "quality",
                    "head_branch": null,
                    "head_sha": "195b9e99c92fe7814cd9b063cf0ddeda1f3d4d19",
                    "display_title": "queued run",
                    "run_number": 396,
                    "event": "workflow_dispatch",
                    "status": "queued",
                    "conclusion": null,
                    "workflow_id": 334643035,
                    "html_url": "https://github.com/theBGuy/GitDesktop/actions/runs/33705353404",
                    "created_at": "2026-09-03T01:51:49Z",
                    "updated_at": "2026-09-03T01:52:24Z",
                    "run_started_at": null
                }
            ]
        }"#;
        let parsed: RestRunPage = serde_json::from_str(body).unwrap();
        assert_eq!(parsed.total_count, 4085);
        // Both ids are absent from the index here, exercising the `name` fallback;
        // the divergent case has its own test below.
        let names = HashMap::new();
        let runs: Vec<WorkflowRun> = parsed
            .workflow_runs
            .into_iter()
            .map(|r| from_rest_run(r, &names))
            .collect();

        let first = &runs[0];
        assert_eq!(first.id, 33_705_563_157);
        assert_eq!(first.number, 1346);
        assert_eq!(
            first.display_title,
            "fix(pulls,conflicts): scope AI resolve walks"
        );
        assert_eq!(first.status, "completed");
        assert_eq!(first.conclusion, "success");
        assert_eq!(first.workflow_name, "changelog");
        assert_eq!(first.workflow_database_id, 307_406_754);
        assert_eq!(first.head_branch, "fix/resolve-walk-scope-required-checks");
        assert_eq!(first.event, "pull_request");
        assert_eq!(first.created_at, "2026-09-03T01:54:57Z");
        assert_eq!(first.started_at, "2026-09-03T01:54:57Z");
        assert_eq!(first.updated_at, "2026-09-03T01:55:13Z");
        assert_eq!(
            first.url, "https://github.com/theBGuy/GitDesktop/actions/runs/33705563157",
            "url must be the BROWSER url, never REST's api `url`"
        );
        assert_eq!(first.head_sha, "195b9e99c92fe7814cd9b063cf0ddeda1f3d4d19");

        // An explicitly-nulled row: `#[serde(default)]` alone covers a MISSING key, not
        // an explicit null, so without the null-tolerant ids this row would fail the
        // whole page's parse and the panel would show nothing at all.
        assert_eq!(runs.len(), 3, "a null-id row must not sink the page");
        let nulled = &runs[1];
        assert_eq!(nulled.id, 0);
        assert_eq!(nulled.number, 0);
        assert_eq!(nulled.workflow_database_id, 0);
        assert_eq!(nulled.workflow_name, "");
        assert_eq!(nulled.display_title, "a row stripped to nulls");

        // A still-running run: the three nullable fields fold to "" rather than
        // failing the parse or reaching the UI as null.
        let third = &runs[2];
        assert_eq!(third.conclusion, "");
        assert_eq!(third.started_at, "");
        assert_eq!(third.head_branch, "");
        assert_eq!(third.status, "queued");
    }

    #[test]
    fn a_rest_actor_login_becomes_the_run_actor() {
        let actor_of = |body: &str| {
            let run: RestRun = serde_json::from_str(body).unwrap();
            from_rest_run(run, &HashMap::new()).actor
        };
        assert_eq!(
            actor_of(r#"{"actor": {"login": "octocat", "id": 583231}}"#),
            Some(RunActor {
                name: "octocat".into(),
                id: "octocat".into(),
            })
        );
        for absent in [
            r#"{}"#,
            r#"{"actor": null}"#,
            r#"{"actor": {}}"#,
            r#"{"actor": {"login": null}}"#,
            r#"{"actor": {"login": ""}}"#,
        ] {
            assert_eq!(actor_of(absent), None, "{absent}");
        }
    }

    /// REST's per-run `name` is the RUN's name, so a dynamic or `run-name:` workflow
    /// makes it diverge from the workflow's. Values captured from
    /// theBGuy/GitDesktop: `gh run list` answers `workflowName: "Dependabot Updates"`
    /// for run 33710268988, where REST's `name` is the update's own title.
    #[test]
    fn the_workflow_index_wins_over_a_runs_own_name() {
        let body = r#"{
            "total_count": 4085,
            "workflow_runs": [
                {
                    "id": 33710268988,
                    "name": "npm_and_yarn in /. for fast-uri - Update #1553823451",
                    "display_title": "npm_and_yarn in /. for fast-uri - Update #1553823451",
                    "run_number": 812,
                    "status": "completed",
                    "conclusion": "success",
                    "workflow_id": 298718218,
                    "head_branch": "master",
                    "event": "dynamic",
                    "html_url": "https://github.com/theBGuy/GitDesktop/actions/runs/33710268988",
                    "created_at": "2026-09-03T04:11:02Z",
                    "updated_at": "2026-09-03T04:11:44Z",
                    "run_started_at": "2026-09-03T04:11:02Z"
                },
                {
                    "id": 33717811001,
                    "name": "changelog",
                    "display_title": "chore: bump",
                    "run_number": 1350,
                    "status": "completed",
                    "conclusion": "success",
                    "workflow_id": 307406754,
                    "head_branch": "master",
                    "event": "push",
                    "html_url": "https://github.com/theBGuy/GitDesktop/actions/runs/33717811001",
                    "created_at": "2026-09-03T05:00:00Z",
                    "updated_at": "2026-09-03T05:00:20Z",
                    "run_started_at": "2026-09-03T05:00:00Z"
                },
                {
                    "id": 33700936127,
                    "name": "Running Copilot Code Review",
                    "display_title": "Running Copilot Code Review",
                    "run_number": 91,
                    "status": "completed",
                    "conclusion": "success",
                    "workflow_id": 999999999,
                    "head_branch": "master",
                    "event": "dynamic",
                    "html_url": "https://github.com/theBGuy/GitDesktop/actions/runs/33700936127",
                    "created_at": "2026-09-03T00:10:00Z",
                    "updated_at": "2026-09-03T00:10:30Z",
                    "run_started_at": "2026-09-03T00:10:00Z"
                }
            ]
        }"#;
        let names: HashMap<u64, String> = [
            (298_718_218u64, "Dependabot Updates".to_string()),
            (307_406_754u64, "changelog".to_string()),
        ]
        .into_iter()
        .collect();
        let parsed: RestRunPage = serde_json::from_str(body).unwrap();
        let runs: Vec<WorkflowRun> = parsed
            .workflow_runs
            .into_iter()
            .map(|r| from_rest_run(r, &names))
            .collect();

        assert_eq!(
            runs[0].workflow_name, "Dependabot Updates",
            "a dynamic workflow's runs must carry the WORKFLOW name, not the run's"
        );
        assert_eq!(
            runs[0].display_title, "npm_and_yarn in /. for fast-uri - Update #1553823451",
            "the run's own name still belongs in the title"
        );
        // A workflow whose runs don't override the name: index and fallback agree.
        assert_eq!(runs[1].workflow_name, "changelog");
        // Absent from the index (deleted workflow, or a failed advisory fetch) — the
        // run's own name stands in rather than the row going blank.
        assert_eq!(runs[2].workflow_name, "Running Copilot Code Review");

        // An empty index is exactly the failed-fetch case: every row degrades, none is
        // dropped and none goes empty.
        let parsed: RestRunPage = serde_json::from_str(body).unwrap();
        let degraded: Vec<WorkflowRun> = parsed
            .workflow_runs
            .into_iter()
            .map(|r| from_rest_run(r, &HashMap::new()))
            .collect();
        assert_eq!(degraded.len(), 3);
        assert!(degraded.iter().all(|r| !r.workflow_name.is_empty()));
        assert_eq!(
            degraded[0].workflow_name,
            "npm_and_yarn in /. for fast-uri - Update #1553823451"
        );
    }

    /// Both windows zero — every name entry reads as expired whatever its direction.
    const EXPIRED_NAMES: NameTtl = NameTtl {
        ok: Duration::ZERO,
        error: Duration::ZERO,
    };

    /// The name index is process-wide and shared by every test in this binary, so each
    /// test keys its entries under its own repo path and slug.
    #[test]
    fn workflow_names_are_served_within_the_ttl_and_expire_after_it() {
        let (repo, slug) = ("C:/repos/wf-ttl", "o/wf-ttl");
        let names: HashMap<u64, String> = [(298_718_218u64, "Dependabot Updates".to_string())]
            .into_iter()
            .collect();

        // A never-fetched key reads as absent, so the first call fetches.
        assert_eq!(
            workflow_names_get(repo, slug, WORKFLOW_NAME_TTL),
            None,
            "an unfetched key must not read as an empty index"
        );

        workflow_names_put(repo, slug, names.clone());
        assert_eq!(
            workflow_names_get(repo, slug, WORKFLOW_NAME_TTL),
            Some(names.clone())
        );
        // Both windows zero: every entry reads as expired whatever its direction, which
        // is how this stands in for elapsed-past-TTL without sleeping.
        assert_eq!(workflow_names_get(repo, slug, EXPIRED_NAMES), None);

        // An EMPTY index is a real answer (a repo with no workflows) and round-trips
        // as a hit, not as an absence.
        let (empty_repo, empty_slug) = ("C:/repos/wf-empty", "o/wf-empty");
        workflow_names_put(empty_repo, empty_slug, HashMap::new());
        assert_eq!(
            workflow_names_get(empty_repo, empty_slug, WORKFLOW_NAME_TTL),
            Some(HashMap::new())
        );

        // The shipped windows: the success one matches the frontend's `useWorkflows`
        // staleTime, and the error one is far shorter so recovery stays quick.
        assert_eq!(WORKFLOW_NAME_TTL.ok, Duration::from_secs(300));
        assert_eq!(WORKFLOW_NAME_TTL.error, Duration::from_secs(30));
        assert!(WORKFLOW_NAME_TTL.error < WORKFLOW_NAME_TTL.ok);
    }

    /// A failed fetch caches an empty index so a rate-limited repo can't re-spawn `gh`
    /// on every run-list fetch — but under the short window, and never mistaken for the
    /// real (and equally empty) answer a workflow-less repo gives.
    #[test]
    fn a_failed_workflow_fetch_is_cached_briefly_and_separately() {
        let (repo, slug) = ("C:/repos/wf-error", "o/wf-error");
        workflow_names_put_failure(repo, slug);

        // Inside the short window it serves, so the next fetch spawns nothing.
        assert_eq!(
            workflow_names_get(repo, slug, WORKFLOW_NAME_TTL),
            Some(HashMap::new())
        );

        // Same age, same entry — only the errored flag decides the window. This one is
        // past the error window and still inside the success one.
        let past_the_error_window = NameTtl {
            ok: Duration::from_secs(300),
            error: Duration::ZERO,
        };
        assert_eq!(
            workflow_names_get(repo, slug, past_the_error_window),
            None,
            "an error entry must expire on the SHORT window, not the long one"
        );

        // A workflow-less repo's genuinely empty index is a success and keeps the long
        // window under the very same read.
        let (ok_repo, ok_slug) = ("C:/repos/wf-error-ok", "o/wf-error-ok");
        workflow_names_put(ok_repo, ok_slug, HashMap::new());
        assert_eq!(
            workflow_names_get(ok_repo, ok_slug, past_the_error_window),
            Some(HashMap::new()),
            "a real empty answer must not inherit the error window"
        );

        // A later success replaces the error entry in place.
        let names: HashMap<u64, String> = [(307_406_754u64, "changelog".to_string())]
            .into_iter()
            .collect();
        workflow_names_put(repo, slug, names.clone());
        assert_eq!(
            workflow_names_get(repo, slug, past_the_error_window),
            Some(names)
        );
    }

    #[test]
    fn every_workflow_name_key_axis_misses_independently() {
        let (repo, slug) = ("C:/repos/wf-keys", "o/wf-keys");
        let names: HashMap<u64, String> = [(307_406_754u64, "changelog".to_string())]
            .into_iter()
            .collect();
        workflow_names_put(repo, slug, names);

        assert_eq!(
            workflow_names_get(repo, "other/wf-keys", WORKFLOW_NAME_TTL),
            None,
            "a different slug must re-fetch"
        );
        // The host-collision guard: `gh_origin_slug` strips the authority, so a GHE
        // remote and a github.com remote can present the SAME slug. Two checkouts on
        // that slug must not share an index.
        assert_eq!(
            workflow_names_get("C:/repos/wf-keys-enterprise", slug, WORKFLOW_NAME_TTL),
            None,
            "the same slug in a different checkout must re-fetch, not inherit"
        );
    }

    #[test]
    fn a_short_page_or_an_exhausted_count_ends_paging() {
        // Full page with more behind it.
        assert!(gh_has_more(40, 40, 1, 4085, false));
        // Full page that exactly consumes the total.
        assert!(!gh_has_more(40, 40, 2, 80, false));
        // Short page — no next page however large the total claims to be.
        assert!(!gh_has_more(17, 40, 1, 4085, false));
        // Full page past the total (a provider-side window; count math alone would
        // keep promising pages).
        assert!(!gh_has_more(40, 40, 3, 100, false));
        // Empty page.
        assert!(!gh_has_more(0, 40, 5, 4085, false));
    }

    #[test]
    fn a_filtered_read_stops_at_the_thousand_run_window() {
        // Page 25 of 40 reaches run 1,000: the filtered window's end.
        assert!(!gh_has_more(40, 40, 25, 2500, true));
        assert!(gh_has_more(40, 40, 24, 2500, true));
        // Unfiltered (or workflow-only) reads page the real total.
        assert!(gh_has_more(40, 40, 25, 2500, false));
        // A total under the window is honoured as is.
        assert!(!gh_has_more(40, 40, 2, 80, true));
        // A short page still ends paging.
        assert!(!gh_has_more(12, 40, 3, 2500, true));
    }

    /// A body missing the envelope entirely (an error object, a shape change) parses to
    /// an empty page instead of erroring — the tolerant-JSON posture forge reads take.
    /// Explicit nulls are the case `#[serde(default)]` alone does NOT cover: it fills a
    /// MISSING key, while a null at either key would sink the whole parse.
    #[test]
    fn a_foreign_envelope_reads_as_an_empty_page() {
        let parsed: RestRunPage = serde_json::from_str(r#"{"message":"Not Found"}"#).unwrap();
        assert_eq!(parsed.total_count, 0);
        assert!(parsed.workflow_runs.is_empty());
        assert!(!gh_has_more(0, 40, 1, 0, false));

        for body in [
            r#"{"total_count":null,"workflow_runs":null}"#,
            r#"{"total_count":null,"workflow_runs":[]}"#,
            r#"{"total_count":7,"workflow_runs":null}"#,
        ] {
            let parsed: RestRunPage = serde_json::from_str(body)
                .unwrap_or_else(|e| panic!("an explicit null must not sink {body}: {e}"));
            assert!(parsed.workflow_runs.is_empty(), "body: {body}");
        }
    }

    #[test]
    fn run_page_args_scopes_head_after_branch_and_preserves_unscoped_argv() {
        let base = vec![
            "api",
            "--method",
            "GET",
            "repos/o/r/actions/runs",
            "-f",
            "per_page=40",
            "-f",
            "page=1",
            "-f",
            "exclude_pull_requests=true",
        ];
        assert_eq!(
            run_page_args(
                "repos/o/r/actions/runs",
                40,
                1,
                None,
                None,
                &RunFilters::default()
            ),
            base
        );
        let sha = "a".repeat(40);
        let scoped = run_page_args(
            "repos/o/r/actions/runs",
            40,
            1,
            Some("branch"),
            Some(&sha),
            &RunFilters::default(),
        );
        assert_eq!(scoped[..base.len()], base);
        assert_eq!(
            scoped[base.len()..],
            ["-f", "branch=branch", "-f", &format!("head_sha={sha}")]
        );
    }

    #[test]
    fn head_sha_validation_accepts_only_full_ascii_hex_and_lowercases() {
        for sha in ["aB".repeat(20), "Ab".repeat(32)] {
            assert_eq!(validate_head_sha(&sha).unwrap(), sha.to_ascii_lowercase());
        }
        for sha in [
            String::new(),
            "a".repeat(39),
            "a".repeat(41),
            "HEAD".into(),
            "main".into(),
            format!("{}g", "a".repeat(39)),
            "x&y".into(),
            format!("-{}", "a".repeat(39)),
            "é".repeat(20),
        ] {
            match validate_head_sha(&sha).unwrap_err() {
                AppError::InvalidArgument(message) => {
                    assert_eq!(message, format!("Invalid head sha: {sha}"))
                }
                other => panic!("expected InvalidArgument, got {other}"),
            }
        }
    }

    #[test]
    fn first_jobs_page_keeps_its_conditional_get_argv() {
        assert_eq!(
            run_jobs_args("repos/o/r/actions/runs/1/jobs", 1),
            [
                "api",
                "--method",
                "GET",
                "repos/o/r/actions/runs/1/jobs",
                "-f",
                "per_page=100"
            ]
        );
    }

    #[test]
    fn later_jobs_pages_append_a_raw_page_field() {
        let first = run_jobs_args("repos/o/r/actions/runs/1/jobs", 1);
        let second = run_jobs_args("repos/o/r/actions/runs/1/jobs", 2);
        assert_eq!(second[..first.len()], first);
        assert_eq!(second[first.len()..], ["-f", "page=2"]);
    }

    #[test]
    fn jobs_paging_stops_when_the_reported_total_is_collected() {
        for total in [0, 1, 99, 100] {
            assert_eq!(next_jobs_page(total, 100, 100, 1), None);
        }
        assert_eq!(next_jobs_page(250, 100, 100, 1), Some(2));
        assert_eq!(next_jobs_page(250, 200, 100, 2), Some(3));
        assert_eq!(next_jobs_page(250, 250, 50, 3), None);
        assert_eq!(next_jobs_page(250, 300, 100, 3), None);
    }

    #[test]
    fn a_short_jobs_page_ends_paging_even_with_more_reported() {
        for last_page_len in [0, 1, 99] {
            assert_eq!(
                next_jobs_page(250, 100 + last_page_len, last_page_len, 2),
                None
            );
        }
    }

    #[test]
    fn jobs_paging_is_bounded_at_ten_pages() {
        assert_eq!(next_jobs_page(u64::MAX, 900, 100, 9), Some(10));
        assert_eq!(next_jobs_page(u64::MAX, 1000, 100, 10), None);
        assert_eq!(next_jobs_page(u64::MAX, 1100, 100, 11), None);
    }

    #[test]
    fn jobs_page_total_parses_and_defaults_to_zero_when_missing() {
        let counted: RestJobsPage =
            serde_json::from_str(r#"{"total_count":250,"jobs":[]}"#).unwrap();
        assert_eq!(counted.total_count, 250);
        for body in [
            r#"{"jobs":[]}"#,
            r#"{"total_count":0,"jobs":[]}"#,
            r#"{"total_count":null,"jobs":[]}"#,
        ] {
            let page: RestJobsPage = serde_json::from_str(body).unwrap();
            assert_eq!(page.total_count, 0);
            assert_eq!(next_jobs_page(page.total_count, 100, 100, 1), None);
        }
    }

    #[test]
    fn rest_jobs_mapping_preserves_nulls_steps_and_wire_precision() {
        let body = r#"{"total_count":1,"jobs":[{"id":9007199254740993,"name":"build","status":"in_progress","conclusion":null,"started_at":"2026-10-27T10:00:00Z","completed_at":null,"html_url":"https://github.com/o/r/actions/runs/1/job/2","steps":[{"name":"Checkout","status":"completed","conclusion":"success","number":1,"started_at":"2026-10-27T10:00:01Z","completed_at":"2026-10-27T10:00:02Z"},{"name":"Build","status":"in_progress","conclusion":null,"number":2,"started_at":"2026-10-27T10:00:03Z","completed_at":null}]}]}"#;
        let parsed: RestJobsPage = serde_json::from_str(body).unwrap();
        let job = from_rest_job(parsed.jobs.into_iter().next().unwrap());
        assert_eq!(job.id, 9_007_199_254_740_993);
        assert_eq!(job.name, "build");
        assert_eq!(job.status, "in_progress");
        assert_eq!(job.conclusion, "");
        assert_eq!(job.completed_at, "");
        assert_eq!(job.started_at, "2026-10-27T10:00:00Z");
        assert_eq!(job.url, "https://github.com/o/r/actions/runs/1/job/2");
        assert!(job.log_ref.is_none());
        let wire = serde_json::to_value(&job).unwrap();
        assert_eq!(wire["id"], "9007199254740993");
        assert_eq!(wire["startedAt"], job.started_at);
        assert_eq!(wire["completedAt"], "");
        assert!(wire.get("started_at").is_none());
        assert!(wire.get("completed_at").is_none());
        assert_eq!(
            wire["steps"],
            json!([
                {"name":"Checkout","status":"completed","conclusion":"success","number":1,
                 "startedAt":"2026-10-27T10:00:01Z","completedAt":"2026-10-27T10:00:02Z"},
                {"name":"Build","status":"in_progress","conclusion":"","number":2,
                 "startedAt":"2026-10-27T10:00:03Z","completedAt":""}
            ])
        );

        let mut value: serde_json::Value = serde_json::from_str(body).unwrap();
        value["jobs"][0]["steps"] = serde_json::Value::Null;
        let parsed: RestJobsPage = serde_json::from_value(value).unwrap();
        let job = from_rest_job(parsed.jobs.into_iter().next().unwrap());
        assert!(job.steps.is_empty());
        assert_eq!(job.conclusion, "");
        assert_eq!(job.completed_at, "");
        assert!(job.log_ref.is_none());
        assert_eq!(serde_json::to_value(job).unwrap()["id"], "9007199254740993");

        for body in [r#"{}"#, r#"{"jobs":null}"#] {
            assert!(serde_json::from_str::<RestJobsPage>(body)
                .unwrap()
                .jobs
                .is_empty());
        }
        for body in [
            r#"{"jobs":[{}]}"#,
            r#"{"jobs":[{"id":null,"name":null,"status":null,"conclusion":null,"started_at":null,"completed_at":null,"html_url":null,"steps":[{"name":null,"status":null,"conclusion":null,"number":null,"started_at":null,"completed_at":null}]}]}"#,
        ] {
            let parsed: RestJobsPage = serde_json::from_str(body).unwrap();
            let job = from_rest_job(parsed.jobs.into_iter().next().unwrap());
            assert_eq!(
                (
                    job.id,
                    job.name.as_str(),
                    job.status.as_str(),
                    job.url.as_str()
                ),
                (0, "", "", "")
            );
            for step in job.steps {
                assert_eq!(
                    serde_json::to_value(step).unwrap(),
                    json!({
                        "name":"", "status":"", "conclusion":"", "number":0,
                        "startedAt":"", "completedAt":""
                    })
                );
            }
        }
    }

    /// The argv invariants `gh_run_page`'s correctness rests on, pinned without a spawn.
    #[test]
    fn run_page_argv_keeps_its_invariants() {
        let args = run_page_args(
            "repos/o/r/actions/runs",
            40,
            2,
            None,
            None,
            &RunFilters::default(),
        );

        // `gh api` with `-f` fields present defaults to POST; only under GET do they
        // become query params.
        let method = args.iter().position(|a| a == "--method").expect("--method");
        assert_eq!(args[method + 1], "GET");

        // `-F`'s leading-`@` magic reads a HOST FILE into the value. Never, anywhere.
        assert!(
            !args.iter().any(|a| a == "-F"),
            "no field may ride -F: {args:?}"
        );

        // Every field-shaped arg is introduced by `-f`.
        for (i, arg) in args.iter().enumerate() {
            if arg.contains('=') {
                assert_eq!(args[i - 1], "-f", "{arg} must ride -f: {args:?}");
            }
        }

        assert!(args.iter().any(|a| a == "per_page=40"), "{args:?}");
        assert!(args.iter().any(|a| a == "page=2"), "{args:?}");
        assert!(
            args.iter().any(|a| a == "exclude_pull_requests=true"),
            "{args:?}"
        );
        assert!(
            args.iter().any(|a| a == "repos/o/r/actions/runs"),
            "{args:?}"
        );

        // The branch field appears only when a branch is given, and only as a `-f`.
        assert!(!args.iter().any(|a| a.starts_with("branch=")), "{args:?}");
        for absent in [None, Some("")] {
            let args = run_page_args(
                "repos/o/r/actions/runs",
                40,
                1,
                absent,
                None,
                &RunFilters::default(),
            );
            assert!(
                !args.iter().any(|a| a.starts_with("branch=")),
                "{absent:?} must add no branch field: {args:?}"
            );
        }
        let scoped = run_page_args(
            "repos/o/r/actions/runs",
            40,
            1,
            Some("feat/x"),
            None,
            &RunFilters::default(),
        );
        let at = scoped
            .iter()
            .position(|a| a == "branch=feat/x")
            .unwrap_or_else(|| panic!("{scoped:?}"));
        assert_eq!(scoped[at - 1], "-f", "{scoped:?}");
    }

    #[test]
    fn run_page_args_adds_facets_as_fields_only() {
        let sha = "b".repeat(40);
        let facets = RunFilters {
            // Ignored here: the caller passes the branch and picks the endpoint.
            branch: Some("ignored".into()),
            workflow_id: Some(307_406_754),
            event: Some("push".into()),
            status: Some("success".into()),
            actor: Some("octocat".into()),
        };
        let args = run_page_args(
            "repos/o/r/actions/runs",
            40,
            1,
            Some("main"),
            Some(&sha),
            &facets,
        );
        let at = |field: &str| {
            args.iter()
                .position(|a| a == field)
                .unwrap_or_else(|| panic!("{field} missing: {args:?}"))
        };
        let order = [
            at("branch=main"),
            at("event=push"),
            at("status=success"),
            at("actor=octocat"),
            at(&format!("head_sha={sha}")),
        ];
        assert!(order.windows(2).all(|w| w[0] < w[1]), "{args:?}");
        for i in order {
            assert_eq!(args[i - 1], "-f", "{args:?}");
        }
        assert!(!args.iter().any(|a| a == "-F"), "{args:?}");
        assert!(!args
            .iter()
            .any(|a| a.contains("ignored") || a.contains("307406754")));
        assert_eq!(
            args[3], "repos/o/r/actions/runs",
            "facets never touch the endpoint"
        );

        // An empty facet adds no field.
        let empty = RunFilters {
            event: Some(String::new()),
            ..Default::default()
        };
        let args = run_page_args("repos/o/r/actions/runs", 40, 1, None, None, &empty);
        assert!(!args.iter().any(|a| a.starts_with("event=")), "{args:?}");
    }

    #[test]
    fn workflow_facet_picks_the_per_workflow_endpoint() {
        assert_eq!(run_page_endpoint("o/r", None), "repos/o/r/actions/runs");
        assert_eq!(
            run_page_endpoint("o/r", Some(307_406_754)),
            "repos/o/r/actions/workflows/307406754/runs"
        );
    }

    #[test]
    fn run_filters_read_the_camel_case_wire_and_default_every_field() {
        let f: RunFilters = serde_json::from_value(json!({
            "branch": "main",
            "workflowId": 307_406_754u64,
            "event": "push",
            "status": "success",
            "actor": "octocat"
        }))
        .unwrap();
        assert_eq!(f.workflow_id, Some(307_406_754));
        assert_eq!(f.branch.as_deref(), Some("main"));
        assert_eq!(f.actor.as_deref(), Some("octocat"));
        let empty: RunFilters = serde_json::from_value(json!({})).unwrap();
        assert!(empty.branch.is_none() && empty.workflow_id.is_none());

        // A drifted key must fail the call, never read as an unfiltered page.
        assert!(serde_json::from_value::<RunFilters>(json!({ "workflow_id": 5 })).is_err());
        assert!(serde_json::from_value::<RunFilters>(json!({ "branchName": "main" })).is_err());
        let workflow: RunFilters = serde_json::from_value(json!({ "workflowId": 5 })).unwrap();
        assert_eq!(workflow.workflow_id, Some(5));
    }

    #[test]
    fn validate_run_filters_refuses_unsendable_values() {
        assert!(validate_run_filters(&RunFilters::default()).is_ok());
        let ok = RunFilters {
            branch: Some("feat/x".into()),
            workflow_id: Some(1),
            event: Some("workflow_dispatch".into()),
            status: Some("in_progress".into()),
            actor: Some("{0e1f-uuid}".into()),
        };
        assert!(validate_run_filters(&ok).is_ok());
        for bad in [
            RunFilters {
                status: Some("in progress".into()),
                ..Default::default()
            },
            RunFilters {
                actor: Some("a\nb".into()),
                ..Default::default()
            },
            RunFilters {
                event: Some("   ".into()),
                ..Default::default()
            },
            RunFilters {
                event: Some(String::new()),
                ..Default::default()
            },
            RunFilters {
                actor: Some("x".repeat(MAX_RUN_FACET_BYTES + 1)),
                ..Default::default()
            },
        ] {
            assert!(
                matches!(
                    validate_run_filters(&bad),
                    Err(AppError::InvalidArgument(_))
                ),
                "{bad:?}"
            );
        }
        let at_limit = RunFilters {
            actor: Some("x".repeat(MAX_RUN_FACET_BYTES)),
            ..Default::default()
        };
        assert!(validate_run_filters(&at_limit).is_ok());
    }

    /// A branch is checked only as the arm always checked it, so a long name or one
    /// with a no-break space (both legal git refs) still filters; as an actor the same
    /// text is refused.
    #[test]
    fn the_branch_facet_keeps_the_ref_validation_it_always_had() {
        let nbsp = char::from(0xA0_u8);
        for name in ["x".repeat(MAX_RUN_FACET_BYTES + 1), format!("feat{nbsp}x")] {
            let as_branch = RunFilters {
                branch: Some(name.clone()),
                ..Default::default()
            };
            assert!(validate_run_filters(&as_branch).is_ok(), "{name:?}");
            assert!(validate_ref(&name).is_ok(), "{name:?}");
            let merged = merge_branch(Some(name.clone()), None);
            assert!(validate_run_filters(&merged).is_ok(), "{name:?}");

            let as_actor = RunFilters {
                actor: Some(name.clone()),
                ..Default::default()
            };
            assert!(
                matches!(
                    validate_run_filters(&as_actor),
                    Err(AppError::InvalidArgument(_))
                ),
                "{name:?}"
            );
        }
    }

    #[test]
    fn merge_branch_prefers_the_filters_branch_and_falls_back_to_the_param() {
        let with = |branch: &str| RunFilters {
            branch: Some(branch.into()),
            status: Some("success".into()),
            ..Default::default()
        };
        let merged = merge_branch(Some("legacy".into()), Some(with("chosen")));
        assert_eq!(merged.branch.as_deref(), Some("chosen"));
        assert_eq!(merged.status.as_deref(), Some("success"));

        assert_eq!(
            merge_branch(Some("legacy".into()), None).branch.as_deref(),
            Some("legacy")
        );
        assert_eq!(
            merge_branch(Some("legacy".into()), Some(with("")))
                .branch
                .as_deref(),
            Some("legacy")
        );
        assert_eq!(
            merge_branch(Some("legacy".into()), Some(RunFilters::default()))
                .branch
                .as_deref(),
            Some("legacy")
        );
        assert_eq!(merge_branch(Some(String::new()), None).branch, None);
        assert_eq!(merge_branch(None, Some(with(""))).branch, None);
        assert_eq!(merge_branch(None, None).branch, None);
    }

    /// `--failed` appends only when asked; the plain rerun must stay byte-identical
    /// to the base positional+flag shape, mirroring `pr_edit_payload_carries_base_only_when_given`.
    #[test]
    fn run_rerun_args_appends_failed_only_when_asked() {
        let plain = run_rerun_args("o/r", "42", false);
        assert_eq!(plain, vec!["run", "rerun", "-R", "o/r", "42"]);

        let failed_only = run_rerun_args("o/r", "42", true);
        assert_eq!(failed_only[..plain.len()], plain[..]);
        assert_eq!(failed_only[plain.len()..], ["--failed"]);
    }

    #[test]
    fn run_rerun_job_args_uses_job_flag_without_run_positional() {
        assert_eq!(
            run_rerun_job_args("o/r", "42"),
            vec!["run", "rerun", "-R", "o/r", "--job", "42"]
        );
    }

    #[test]
    fn detects_every_workflow_dispatch_spelling() {
        assert!(yaml_declares_workflow_dispatch(
            "name: ci\non: workflow_dispatch\njobs: {}\n"
        ));
        assert!(yaml_declares_workflow_dispatch(
            "on: [push, workflow_dispatch]\n"
        ));
        assert!(yaml_declares_workflow_dispatch(
            "on:\n  workflow_dispatch:\n    inputs:\n      level:\n        type: choice\n"
        ));
        assert!(yaml_declares_workflow_dispatch(
            "on:\n  \"workflow_dispatch\":\n"
        ));
        assert!(!yaml_declares_workflow_dispatch(
            "name: ci\non:\n  push:\n    branches: [master]\n  pull_request:\n"
        ));
    }

    #[test]
    fn skips_paths_gh_would_misread_as_endpoint_syntax() {
        assert!(is_probeable_path(".github/workflows/ci.yml"));
        assert!(!is_probeable_path("dynamic/{owner}/thing"));
        assert!(!is_probeable_path(".github/workflows/a}b.yml"));
        assert!(!is_probeable_path(".github/workflows/a?b.yml"));
        assert!(!is_probeable_path(".github/workflows/a#b.yml"));
        assert!(!is_probeable_path("-oops.yml"));
        assert!(!is_probeable_path(""));
    }

    #[test]
    fn pseudo_workflows_are_a_definite_no() {
        // GitHub's dynamic entries have no file to fetch; a 404 would read as
        // unknown and keep them offered, so they are decided from the path.
        assert_eq!(
            classify_workflow_path("dynamic/dependabot/dependabot-updates"),
            PathVerdict::NotDispatchable
        );
        assert_eq!(
            classify_workflow_path("dynamic/agents/copilot-pull-request-reviewer"),
            PathVerdict::NotDispatchable
        );
        assert_eq!(
            classify_workflow_path(".github/workflows/ci.yml"),
            PathVerdict::Fetch
        );
        assert_eq!(
            classify_workflow_path(".github/workflows/a?b.yml"),
            PathVerdict::Unknown
        );
    }

    fn workflow(id: u64, path: &str, state: &str) -> Workflow {
        Workflow {
            id,
            name: format!("wf-{id}"),
            path: path.to_string(),
            state: state.to_string(),
        }
    }

    /// Both windows zero — every entry reads as expired whatever its verdict, which is
    /// how these tests stand in for elapsed-past-TTL without sleeping.
    const EXPIRED: ProbeTtl = ProbeTtl {
        declared: Duration::ZERO,
        inputs: Duration::ZERO,
        absent: Duration::ZERO,
    };

    fn declared() -> DispatchProbe {
        DispatchProbe {
            declared: true,
            inputs: None,
        }
    }

    fn absent() -> DispatchProbe {
        DispatchProbe {
            declared: false,
            inputs: None,
        }
    }

    /// Stores `probe` as a fetch that started just now would.
    fn put(repo: &str, slug: &str, path: &str, git_ref: &str, probe: DispatchProbe) {
        probe_cache_put(repo, slug, path, git_ref, Instant::now(), probe);
    }

    /// The cache is process-wide and shared by every test in this binary, so each test
    /// keys its entries under its own repo path and slug.
    #[test]
    fn probe_verdicts_are_served_within_the_ttl_and_expire_after_it() {
        let ttl = DISPATCH_PROBE_TTL;
        let (repo, slug, path, git_ref) = (
            "C:/repos/ttl",
            "o/ttl",
            ".github/workflows/ci.yml",
            "master",
        );

        // An unprobed file — the shape an erred fetch also leaves behind, since only a
        // parsed verdict is ever stored — reads as absent, i.e. unknown.
        assert_eq!(probe_cache_get(repo, slug, path, git_ref, ttl), None);

        put(repo, slug, path, git_ref, declared());
        assert_eq!(
            probe_cache_get(repo, slug, path, git_ref, ttl),
            Some(declared())
        );
        assert_eq!(probe_cache_get(repo, slug, path, git_ref, EXPIRED), None);

        // `false` round-trips as a hit, not as an absence.
        put(repo, slug, path, git_ref, absent());
        assert_eq!(
            probe_cache_get(repo, slug, path, git_ref, ttl),
            Some(absent())
        );
        assert_eq!(probe_cache_get(repo, slug, path, git_ref, EXPIRED), None);
    }

    #[test]
    fn a_false_verdict_expires_before_a_true_one_of_the_same_age() {
        let (repo, slug) = ("C:/repos/directions", "o/directions");
        let (yes, no) = (
            ".github/workflows/enabled.yml",
            ".github/workflows/disabled.yml",
        );
        put(repo, slug, yes, "master", declared());
        put(repo, slug, no, "master", absent());

        // Both entries are the same age; only the verdict decides which window applies.
        // This window is past the `false` one and still inside the `true` one.
        let past_the_short_window = ProbeTtl {
            declared: Duration::from_secs(600),
            inputs: Duration::from_secs(600),
            absent: Duration::ZERO,
        };
        assert_eq!(
            probe_cache_get(repo, slug, yes, "master", past_the_short_window),
            Some(declared()),
            "a true verdict still holds inside the long window"
        );
        assert_eq!(
            probe_cache_get(repo, slug, no, "master", past_the_short_window),
            None,
            "a false verdict must expire with the short window, so a workflow enabled \
             since the probe stops being hidden"
        );

        // Inside both windows nothing has expired yet.
        assert_eq!(
            probe_cache_get(repo, slug, no, "master", DISPATCH_PROBE_TTL),
            Some(absent())
        );

        // The shipped windows really are asymmetric, and `absent` is pinned to one
        // frontend staleTime (`5 * 60_000` in `useWorkflowDispatchable`) — the composed
        // worst-case hide is that window plus one more staleTime.
        assert!(DISPATCH_PROBE_TTL.inputs < DISPATCH_PROBE_TTL.absent);
        assert!(DISPATCH_PROBE_TTL.absent < DISPATCH_PROBE_TTL.declared);
        assert_eq!(DISPATCH_PROBE_TTL.absent, Duration::from_secs(300));
        assert_eq!(DISPATCH_PROBE_TTL.inputs, Duration::from_secs(120));
    }

    #[test]
    fn a_declared_entry_with_inputs_expires_on_the_short_window() {
        let (repo, slug) = ("C:/repos/inputs-ttl", "o/inputs-ttl");
        let (parsed, unparsed) = (
            ".github/workflows/typed.yml",
            ".github/workflows/unparsed.yml",
        );
        let typed = DispatchProbe {
            declared: true,
            inputs: Some(Vec::new()),
        };
        put(repo, slug, parsed, "master", typed.clone());
        put(repo, slug, unparsed, "master", declared());

        let past_the_inputs_window = ProbeTtl {
            declared: Duration::from_secs(600),
            inputs: Duration::ZERO,
            absent: Duration::from_secs(600),
        };
        assert_eq!(
            probe_cache_get(repo, slug, parsed, "master", past_the_inputs_window),
            None,
            "an entry carrying inputs (even none) re-probes on the inputs window"
        );
        assert_eq!(
            probe_cache_get(repo, slug, unparsed, "master", past_the_inputs_window),
            Some(declared()),
            "a declared entry whose parse failed keeps the long window"
        );
        assert_eq!(
            probe_cache_get(repo, slug, parsed, "master", DISPATCH_PROBE_TTL),
            Some(typed)
        );
    }

    #[test]
    fn every_key_axis_misses_independently() {
        let ttl = DISPATCH_PROBE_TTL;
        let (repo, slug, ci) = ("C:/repos/keys", "o/keys", ".github/workflows/ci.yml");
        put(repo, slug, ci, "master", declared());

        assert_eq!(
            probe_cache_get(repo, slug, ci, "dev", ttl),
            None,
            "a different ref must re-probe"
        );
        assert_eq!(
            probe_cache_get(repo, slug, ".github/workflows/release.yml", "master", ttl),
            None,
            "a different workflow file must re-probe"
        );
        assert_eq!(
            probe_cache_get(repo, "other/keys", ci, "master", ttl),
            None,
            "a different slug must re-probe"
        );
        // The host-collision guard: `gh_origin_slug` strips the authority, so a GHE
        // remote and a github.com remote can present the SAME slug. Two checkouts on
        // that slug must not share a verdict.
        assert_eq!(
            probe_cache_get("C:/repos/keys-enterprise", slug, ci, "master", ttl),
            None,
            "the same slug in a different checkout must re-probe, not inherit"
        );
    }

    #[test]
    fn a_cached_verdict_never_reaches_the_fan_out() {
        let ttl = DISPATCH_PROBE_TTL;
        let (repo, slug) = ("C:/repos/fanout", "o/fanout");
        let workflows = vec![
            workflow(1, ".github/workflows/ci.yml", "active"),
            workflow(2, ".github/workflows/release.yml", "active"),
            workflow(3, "dynamic/dependabot/dependabot-updates", "active"),
            workflow(4, ".github/workflows/retired.yml", "disabled_manually"),
        ];

        let (map, probes) = plan_probes(&workflows, repo, slug, "master", ttl);
        assert_eq!(
            probes.iter().map(|w| w.id).collect::<Vec<_>>(),
            vec![1, 2],
            "cold: both real files fetch"
        );
        assert_eq!(map.get("3"), Some(&absent()));
        assert_eq!(map.len(), 1, "only the path-decided workflow is in the map");

        put(repo, slug, ".github/workflows/ci.yml", "master", declared());
        let (map, probes) = plan_probes(&workflows, repo, slug, "master", ttl);
        assert_eq!(
            probes.iter().map(|w| w.id).collect::<Vec<_>>(),
            vec![2],
            "warm: the cached file must not enter the fan-out at all"
        );
        assert_eq!(
            map.get("1"),
            Some(&declared()),
            "its verdict comes from the cache"
        );

        let (_, probes) = plan_probes(&workflows, repo, slug, "dev", ttl);
        assert_eq!(
            probes.iter().map(|w| w.id).collect::<Vec<_>>(),
            vec![1, 2],
            "another ref is a different key, so it fans out again"
        );

        // Same slug, different checkout — the host-collision guard, exercised through
        // the fan-out path rather than the cache functions alone.
        let (_, probes) = plan_probes(
            &workflows,
            "C:/repos/fanout-enterprise",
            slug,
            "master",
            ttl,
        );
        assert_eq!(
            probes.iter().map(|w| w.id).collect::<Vec<_>>(),
            vec![1, 2],
            "a different checkout on the same slug must not inherit cached verdicts"
        );
    }

    #[test]
    fn humanizes_only_the_missing_trigger_error() {
        let raw = "HTTP 422: Workflow does not have 'workflow_dispatch' trigger (https://api.github.com/repos/o/r/actions/workflows/98765432/dispatches)";
        let out = humanize_dispatch_error(raw, "master");
        assert_eq!(
            out.lines().next().unwrap(),
            "This workflow can't be run manually: it has no workflow_dispatch trigger on \"master\"."
        );
        assert!(out.ends_with(raw), "raw text must survive verbatim: {out}");

        // Case-insensitive: gh/GitHub casing is not a contract.
        assert!(humanize_dispatch_error(
            "http 422: workflow does not have 'WORKFLOW_DISPATCH' trigger",
            "main"
        )
        .starts_with("This workflow can't be run manually"));

        let unrelated =
            "HTTP 404: Not Found (https://api.github.com/repos/o/r/actions/workflows/1/dispatches)";
        assert_eq!(humanize_dispatch_error(unrelated, "master"), unrelated);
        assert!(!out.starts_with(DISPATCH_INPUTS_REJECTED_LEAD));
    }

    #[test]
    fn humanizes_both_input_rejections_under_one_lead() {
        let unexpected = "could not create workflow dispatch event: HTTP 422: Unexpected inputs provided: [\"debug\", \"extra\"] (https://api.github.com/repos/o/r/actions/workflows/1/dispatches)";
        let out = humanize_dispatch_error(unexpected, "main");
        assert!(out.starts_with(DISPATCH_INPUTS_REJECTED_LEAD), "{out}");
        assert_eq!(
            out.lines().next().unwrap(),
            "Workflow inputs rejected: this workflow on \"main\" doesn't declare debug, extra. The workflow file on that ref decides which inputs GitHub accepts."
        );
        assert!(
            out.ends_with(unexpected),
            "raw text must survive verbatim: {out}"
        );

        let required = "HTTP 422: Required input 'version' not provided (https://api.github.com/repos/o/r/actions/workflows/1/dispatches)";
        let out = humanize_dispatch_error(required, "dev");
        assert_eq!(
            out.lines().next().unwrap(),
            "Workflow inputs rejected: this workflow on \"dev\" requires version, which wasn't sent. The workflow file on that ref decides which inputs GitHub accepts."
        );
        let out = humanize_dispatch_error("HTTP 422: Required inputs 'a', 'b' not provided", "dev");
        assert!(
            out.starts_with(
                "Workflow inputs rejected: this workflow on \"dev\" requires a, b, which weren't sent."
            ),
            "{out}"
        );
        // The same line reaches the MCP tool, where no dialog exists to point at.
        assert!(!out.contains("Run workflow"), "{out}");
        // Nothing re-reads the schema on the MCP surface, and a retry resends as typed.
        assert!(!out.contains("re-read"), "{out}");

        // No quoted names: the clause still reads as a sentence.
        let out = humanize_dispatch_error("HTTP 422: unexpected inputs provided", "main");
        assert!(out.starts_with(
            "Workflow inputs rejected: this workflow on \"main\" got an input it doesn't declare."
        ));
        let out = humanize_dispatch_error("HTTP 422: REQUIRED INPUT NOT PROVIDED", "main");
        assert!(out.starts_with(
            "Workflow inputs rejected: this workflow on \"main\" requires an input that wasn't sent."
        ));

        // The lead the frontend's `isDispatchInputsError` matches, byte for byte.
        assert_eq!(DISPATCH_INPUTS_REJECTED_LEAD, "Workflow inputs rejected: ");
    }

    #[test]
    fn input_422_evicts_the_probe_entries_for_the_ref() {
        let (repo, slug, ci) = ("C:/repos/evict", "o/evict", ".github/workflows/ci.yml");
        let release = ".github/workflows/release.yml";
        put(repo, slug, ci, "master", declared());
        put(repo, slug, release, "master", declared());
        put(repo, slug, ci, "dev", declared());
        put("C:/repos/evict-other", slug, ci, "master", declared());
        // A fetch for this ref that started before the 422 is still in flight (backdated
        // so a coarse clock can't stamp it equal to the eviction).
        let in_flight = Instant::now()
            .checked_sub(Duration::from_millis(5))
            .expect("the clock is past 5 ms");

        evict_probe_entries(repo, slug, "master");
        probe_cache_put(repo, slug, ci, "master", in_flight, declared());

        let ttl = DISPATCH_PROBE_TTL;
        assert_eq!(
            probe_cache_get(repo, slug, ci, "master", ttl),
            None,
            "an answer read before the eviction must not refill it"
        );
        assert_eq!(probe_cache_get(repo, slug, release, "master", ttl), None);
        assert_eq!(
            probe_cache_get(repo, slug, ci, "dev", ttl),
            Some(declared()),
            "another ref keeps its entry"
        );
        assert_eq!(
            probe_cache_get("C:/repos/evict-other", slug, ci, "master", ttl),
            Some(declared()),
            "another checkout keeps its entry"
        );

        // A fetch that starts after the eviction reads the new file, so it is stored.
        put(repo, slug, ci, "master", absent());
        assert_eq!(
            probe_cache_get(repo, slug, ci, "master", ttl),
            Some(absent())
        );
    }

    #[test]
    fn quoted_tokens_reads_both_quote_styles_in_order() {
        assert_eq!(
            quoted_tokens(r#"a 'one' b "two" c 'one' "" 'unclosed"#),
            ["one", "two"]
        );
        assert!(quoted_tokens("no quotes here").is_empty());
    }

    /// The probe answer crosses the hand-maintained TS mirror in `actions.ts`; a
    /// casing drift would reach the dialog as `undefined`.
    #[test]
    fn dispatch_probe_wire_shape_is_pinned() {
        use crate::github::workflow_inputs::WorkflowInputKind;
        let probe = DispatchProbe {
            declared: true,
            inputs: Some(vec![WorkflowInput {
                name: "level".into(),
                kind: WorkflowInputKind::Choice,
                description: None,
                default: Some("info".into()),
                required: false,
                options: vec!["info".into(), "debug".into()],
            }]),
        };
        let text = serde_json::to_string(&probe).unwrap();
        assert_eq!(
            text,
            r#"{"declared":true,"inputs":[{"name":"level","type":"choice","description":null,"default":"info","required":false,"options":["info","debug"]}]}"#
        );
        assert!(!text.contains("\"kind\""), "{text}");

        let unknown = serde_json::to_string(&absent()).unwrap();
        assert_eq!(unknown, r#"{"declared":false,"inputs":null}"#);
        assert!(
            !unknown.contains("[]"),
            "None must not serialize as an empty list"
        );

        for kind in [
            WorkflowInputKind::String,
            WorkflowInputKind::Boolean,
            WorkflowInputKind::Number,
            WorkflowInputKind::Environment,
        ] {
            let v = serde_json::to_value(&kind).unwrap();
            let s = v.as_str().unwrap();
            assert!(
                s.chars().all(|c| c.is_ascii_lowercase()),
                "{s} must be one lowercase word"
            );
        }
    }

    /// A failed log read must be an error, or it overwrites a cached log with
    /// gh's message; the in-progress refusal must stay Ok, since the frontend
    /// keys its "being archived" poll on that text.
    #[test]
    fn log_output_verdict_errs_on_failure_but_passes_the_in_progress_sentinel() {
        let bad_gateway = "failed to get job: Get \"https://api.github.com/repos/o/r/actions/jobs/1\": Bad Gateway\n";
        assert!(matches!(
            log_output_verdict(1, String::new(), bad_gateway),
            Err(AppError::Gh(msg)) if msg.contains("Bad Gateway")
        ));
        assert!(matches!(
            log_output_verdict(1, String::new(), ""),
            Err(AppError::Gh(msg)) if msg == "gh exited with code 1"
        ));

        let pending = "run 42 is still in progress; logs will be available when it is complete\n";
        assert_eq!(
            log_output_verdict(1, String::new(), pending).unwrap(),
            pending.trim()
        );
        // Only gh's sentence, since the frontend matches the whole text.
        assert_eq!(
            log_output_verdict(
                1,
                String::new(),
                &format!("warning: slow request\n{pending}")
            )
            .unwrap(),
            pending.trim()
        );

        let reworded = "run 42 is still in progress; logs will be available soon";
        assert!(matches!(
            log_output_verdict(1, String::new(), reworded),
            Err(AppError::Gh(msg)) if msg == reworded
        ));

        // Exit 0 is the answer, empty included (no failed steps).
        assert_eq!(log_output_verdict(0, String::new(), "").unwrap(), "");
        assert_eq!(
            log_output_verdict(0, "build\tStep\tok\n".to_string(), "").unwrap(),
            "build\tStep\tok\n"
        );
    }

    #[test]
    fn clean_log_reads_like_githubs_page() {
        let raw = concat!(
            "test (windows-2025 1/2)\tUNKNOWN STEP\t\u{feff}2026-12-23T07:20:27.3462095Z Current runner version: '2.338.2'\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:20:27.3495114Z ##[group]Operating System\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:20:27.3495753Z Microsoft Windows Server 2025\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:20:27.3496332Z 10.0.26100\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:20:27.3496821Z Datacenter\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:20:27.3497291Z ##[endgroup]\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:20:29.4138276Z [command]\"C:\\Program Files\\Git\\bin\\git.exe\" version\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:25:20.1330077Z ^[[1m^[[91merror[E0432]^[[0m^[[1m^[[97m: unresolved import `windows_sys::Win32::System::JobObjects::CreateJobObjectW`^[[0m\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:25:20.1331257Z    ^[[1m^[[96m--> ^[[0msrc\\proc_tree.rs:126:39\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:25:20.1331648Z     ^[[1m^[[96m|^[[0m\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:25:20.1332250Z ^[[1m^[[96m126^[[0m ^[[1m^[[96m|^[[0m             AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:27:50.9422240Z ##[error]Process completed with exit code 1.\n",
        );
        let want = concat!(
            "Current runner version: '2.338.2'\n",
            "--- Operating System ---\n",
            "Microsoft Windows Server 2025\n",
            "10.0.26100\n",
            "Datacenter\n",
            "\"C:\\Program Files\\Git\\bin\\git.exe\" version\n",
            "error[E0432]: unresolved import `windows_sys::Win32::System::JobObjects::CreateJobObjectW`\n",
            "   --> src\\proc_tree.rs:126:39\n",
            "    |\n",
            "126 |             AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,\n",
            "Error: Process completed with exit code 1.\n",
        );
        assert_eq!(clean_log(raw, LogScope::Job), want);
    }

    #[test]
    fn clean_log_heads_each_job_of_a_run() {
        let raw = concat!(
            "test (windows-2025 1/2)\tUNKNOWN STEP\t\u{feff}2026-12-23T07:20:27.3462095Z Current runner version: '2.338.2'\n",
            "test (windows-2025 1/2)\tUNKNOWN STEP\t2026-12-23T07:27:53.1406552Z Cleaning up orphan processes\n",
            "test (windows-2025 2/2)\tUNKNOWN STEP\t\u{feff}2026-12-23T07:20:27.3675203Z Current runner version: '2.338.2'\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Run),
            concat!(
                "===== Job: test (windows-2025 1/2) =====\n",
                "Current runner version: '2.338.2'\n",
                "Cleaning up orphan processes\n",
                "\n",
                "===== Job: test (windows-2025 2/2) =====\n",
                "Current runner version: '2.338.2'\n",
            )
        );
    }

    #[test]
    fn clean_log_gives_a_single_job_no_heading() {
        let raw = "build\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z ok\n";
        assert_eq!(clean_log(raw, LogScope::Job), "ok\n");
    }

    #[test]
    fn clean_log_heads_a_named_step_where_it_changes() {
        let raw = concat!(
            "build\tCheckout\t2026-12-23T07:20:27.1Z one\n",
            "build\tCheckout\t2026-12-23T07:20:27.2Z two\n",
            "build\tTest\t2026-12-23T07:20:27.3Z three\n",
            "lint\tTest\t2026-12-23T07:20:27.4Z four\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Job),
            "--- Checkout ---\none\ntwo\n--- Test ---\nthree\n--- Test ---\nfour\n"
        );
    }

    #[test]
    fn clean_log_keeps_tabs_and_leading_spaces_in_the_text() {
        let raw = "b\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z   a\tb\tc\n";
        assert_eq!(clean_log(raw, LogScope::Job), "  a\tb\tc\n");
    }

    #[test]
    fn clean_log_keeps_a_line_without_the_prefix() {
        let raw = "plain ##[error]text\n[command]x";
        assert_eq!(clean_log(raw, LogScope::Run), raw);
        let colored = "plain ^[[31mred^[[0m\n";
        assert_eq!(clean_log(colored, LogScope::Run), "plain red\n");
    }

    #[test]
    fn clean_log_keeps_a_tsv_line_whole() {
        let raw = "name\tqty\tprice 2026-12-23T07:20:27Z\n";
        assert_eq!(clean_log(raw, LogScope::Run), raw);
    }

    #[test]
    fn clean_log_of_an_empty_answer_is_empty() {
        assert_eq!(clean_log("", LogScope::Job), "");
        assert_eq!(clean_log("", LogScope::Run), "");
    }

    #[test]
    fn clean_log_keeps_an_empty_line() {
        let raw =
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z \r\nb\tUNKNOWN STEP\t2026-12-23T07:20:27.2Z\n";
        assert_eq!(clean_log(raw, LogScope::Job), "\n\n");
    }

    #[test]
    fn clean_log_reads_a_timestamp_without_a_fraction() {
        let raw = "b\tTest\t2026-12-23T07:20:27Z ok\n";
        assert_eq!(clean_log(raw, LogScope::Job), "--- Test ---\nok\n");
    }

    #[test]
    fn clean_log_strips_real_escapes_and_only_color_caret_codes() {
        let raw =
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z \u{1b}[31;1mred\u{1b}[0m ^[[2K ^^[[0m^ ^[[\n";
        assert_eq!(clean_log(raw, LogScope::Job), "red ^[[2K ^^ ^[[\n");
    }

    #[test]
    fn strip_color_codes_drops_the_erase_a_color_code_brings() {
        assert_eq!(
            strip_color_codes("^[[01m^[[Ka.c:1:24:^[[m^[[K ^[[01;31m^[[Kerror: ^[[m^[[Kbad"),
            "a.c:1:24: error: bad"
        );
        for kept in ["a ^[[K b", "a ^[[2K b"] {
            assert_eq!(strip_color_codes(kept), kept);
        }
        assert_eq!(strip_color_codes("^[[0m^[[K^[[K"), "^[[K");
    }

    #[test]
    fn strip_color_codes_reads_the_colon_form() {
        assert_eq!(strip_color_codes("^[[38:2::255:0:0mred^[[0m"), "red");
        assert_eq!(strip_color_codes("^[[:space:]]"), "^[[:space:]]");
    }

    #[test]
    fn clean_log_translates_the_markers_and_keeps_others() {
        let raw = concat!(
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z ##[warning]careful\n",
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.2Z ##[notice]note\n",
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.3Z ##[debug]detail\n",
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.4Z said ##[error]mid line\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Job),
            "Warning: careful\nNotice: note\n##[debug]detail\nsaid ##[error]mid line\n"
        );
    }

    #[test]
    fn clean_log_reads_a_messages_later_lines() {
        let raw = concat!(
            "build\tRun make\t2026-12-23T07:20:27.1Z ##[error]one\n",
            "build\tRun make\t  ^[[31mtwo^[[0m\n",
            "build\tRun make\t\n",
            "name\tqty\tprice\n",
            "build\tRun make\tthree\n",
            "build\tRun test\tnot this message's\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Job),
            concat!(
                "--- Run make ---\n",
                "Error: one\n",
                "  two\n",
                "\n",
                "name\tqty\tprice\n",
                "three\n",
                "build\tRun test\tnot this message's\n",
            )
        );
    }

    #[test]
    fn clean_log_keeps_a_messages_later_lines_as_its_own_text() {
        let raw = concat!(
            "b\tRun make\t2026-12-23T07:20:27.1Z ##[error]Service failed\n",
            "b\tRun make\t2026-12-22T12:00:00Z: connection refused\n",
            "b\tRun make\t##[endgroup]expected here\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Job),
            concat!(
                "--- Run make ---\n",
                "Error: Service failed\n",
                "2026-12-22T12:00:00Z: connection refused\n",
                "##[endgroup]expected here\n",
            )
        );
        let unnamed = concat!(
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z ##[error]one\n",
            "b\tUNKNOWN STEP\t##[error]^[[31mtwo^[[0m\n",
        );
        assert_eq!(
            clean_log(unnamed, LogScope::Job),
            "Error: one\n##[error]two\n"
        );
    }

    #[test]
    fn clean_log_reads_an_unnamed_steps_first_line_without_a_timestamp() {
        let raw = "b\tUNKNOWN STEP\tno stamp\n";
        assert_eq!(clean_log(raw, LogScope::Job), "no stamp\n");
    }

    /// Lines as gh prints them for a job whose steps it can't name.
    fn unnamed_step_log(texts: &[&str]) -> String {
        texts
            .iter()
            .map(|text| format!("b\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z {text}\n"))
            .collect()
    }

    fn clean_unnamed(texts: &[&str]) -> String {
        clean_log(&unnamed_step_log(texts), LogScope::Job)
    }

    #[test]
    fn clean_log_reads_both_command_spellings() {
        assert_eq!(
            clean_unnamed(&["[command]git version", "##[command]/usr/bin/docker build"]),
            "git version\n/usr/bin/docker build\n"
        );
    }

    #[test]
    fn clean_log_heads_a_composite_actions_steps() {
        assert_eq!(
            clean_unnamed(&[
                "^[[36m##[start-action display=Set up;id=o.a]^[[0m",
                "ready",
                "##[end-action id=o.a;outcome=success;conclusion=success;duration_ms=1]",
                "##[start-action display=Quiet;id=o.b]",
                "##[end-action id=o.b;outcome=success;conclusion=success;duration_ms=1]",
                "##[start-action display=;id=o.c]",
                "unnamed",
                "##[start-action display=Last;id=o.d]",
            ]),
            "--- Set up ---\nready\n--- Quiet ---\nunnamed\n--- Last ---\n"
        );
    }

    #[test]
    fn clean_log_prints_a_held_heading_before_a_group() {
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Install;id=a]",
                "##[group]Run npm ci",
                "ok",
            ]),
            "--- Install ---\n--- Run npm ci ---\nok\n"
        );
    }

    #[test]
    fn clean_log_unescapes_a_composite_steps_name() {
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Run a=100%25%3B echo [x%5D %253B;id=o.a]",
                "one",
                "##[start-action display=Run first%0D%0Asecond;id=o.b]",
                "two",
            ]),
            "--- Run a=100%; echo [x] %3B ---\none\n--- Run first ---\ntwo\n"
        );
    }

    #[test]
    fn clean_log_drops_the_heading_of_a_skipped_step() {
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Skipped;id=o.a]",
                "##[end-action id=o.a;outcome=skipped;conclusion=skipped;duration_ms=0]",
                "##[start-action display=Outer;id=o.b]",
                "##[end-action id=o.x;outcome=skipped;conclusion=skipped;duration_ms=0]",
                "text",
            ]),
            "--- Outer ---\ntext\n"
        );
        // Only the end that closes the step takes its heading.
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Quiet;id=x]",
                "##[end-action id=x;outcome=success;conclusion=success;duration_ms=1]",
                "##[end-action id=x;outcome=skipped;conclusion=skipped;duration_ms=0]",
            ]),
            "--- Quiet ---\n"
        );
    }

    #[test]
    fn clean_log_keeps_a_marker_it_cannot_read() {
        let texts = [
            "##[start-action display=Open;id=o.a",
            "##[end-action id=o.a;outcome=skipped",
            r"##[\start-action display=user;id=x]",
            "##[custom]x",
            "##[endgroup]expected here",
            "##[start-action invalid]",
            "##[start-action display=x]",
            "##[start-action id=o.a]",
            "##[end-action invalid]",
            "##[end-action id=o.a]",
            "##[end-action outcome=skipped]",
            "##[end-action outcome=failure]",
            "##[end-action id=o.a;outcome=odd]",
            "##[end-action id=x;outcome=success;conclusion=success;duration_ms=1] unexpected token [E42]",
            "##[start-action display=Set up;id=x] of [E42]",
            "##[end-action id=x;outcome=success;stray]",
            "##[start-action display=Set up;stray;id=x]",
            "##[start-action display=Set up;id=]",
            "##[end-action id=;outcome=success]",
        ];
        assert_eq!(clean_unnamed(&texts), texts.join("\n") + "\n");
        // A skipped end marker without an id takes no heading with it.
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Outer;id=o.a]",
                "##[end-action outcome=skipped]",
            ]),
            "--- Outer ---\n##[end-action outcome=skipped]\n"
        );
    }

    #[test]
    fn clean_log_says_when_a_step_did_not_succeed() {
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Build;id=o.a]",
                "##[error]Process completed with exit code 1.",
                "^[[31m##[end-action id=o.a;outcome=failure;conclusion=failure;duration_ms=1]^[[0m",
                "##[start-action display=Lint;id=o.b]",
                "bad style",
                "##[end-action id=o.b;outcome=failure;conclusion=success;duration_ms=1]",
                "##[start-action display=Test;id=o.c]",
                "running",
                "##[end-action id=o.c;outcome=cancelled;conclusion=cancelled;duration_ms=1]",
                "##[start-action display=Deploy;id=o.d]",
                "##[end-action id=o.d;outcome=failure;conclusion=failure;duration_ms=1]",
                "##[start-action display=Deploy;id=o.e]",
                "##[end-action id=o.e;outcome=success;conclusion=success;duration_ms=1]",
            ]),
            concat!(
                "--- Build ---\n",
                "Error: Process completed with exit code 1.\n",
                "Step failed: Build\n",
                "--- Lint ---\n",
                "bad style\n",
                "Step failed (continue-on-error): Lint\n",
                "--- Test ---\n",
                "running\n",
                "Step cancelled: Test\n",
                "--- Deploy ---\n",
                "Step failed: Deploy\n",
                "--- Deploy ---\n",
            )
        );
    }

    #[test]
    fn clean_log_names_each_nested_step_that_failed() {
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Outer;id=o]",
                "##[start-action display=First;id=o.a]",
                "one",
                "##[end-action id=o.a;outcome=success;conclusion=success;duration_ms=1]",
                "##[start-action display=Inner;id=o.b]",
                "two",
                "##[end-action id=o.b;outcome=failure;conclusion=failure;duration_ms=1]",
                "##[end-action id=o;outcome=failure;conclusion=failure;duration_ms=2]",
                "##[end-action id=o;outcome=failure;conclusion=failure;duration_ms=2]",
            ]),
            concat!(
                "--- Outer ---\n",
                "--- First ---\n",
                "one\n",
                "--- Inner ---\n",
                "two\n",
                "Step failed: Inner\n",
                "Step failed: Outer\n",
                "Step failed\n",
            )
        );
        // An outer step's end closes what is still open inside it, and a reused id
        // names the innermost step.
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Outer;id=x]",
                "##[start-action display=Inner;id=x]",
                "##[start-action display=Deep;id=y]",
                "##[end-action id=x;outcome=failure]",
                "##[end-action id=y;outcome=failure]",
                "##[end-action id=x;outcome=failure]",
            ]),
            concat!(
                "--- Outer ---\n",
                "--- Inner ---\n",
                "--- Deep ---\n",
                "Step failed: Inner\n",
                "Step failed\n",
                "Step failed: Outer\n",
            )
        );
        for ended in ["success", "skipped"] {
            assert_eq!(
                clean_unnamed(&[
                    "##[start-action display=Build;id=x]",
                    "one",
                    &format!(
                        "##[end-action id=x;outcome={ended};conclusion={ended};duration_ms=1]"
                    ),
                    "##[end-action id=x;outcome=failure;conclusion=failure;duration_ms=1]",
                ]),
                "--- Build ---\none\nStep failed\n",
                "ended as {ended}"
            );
        }
    }

    #[test]
    fn clean_log_names_a_failed_step_as_its_heading_does() {
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Run [x%5D%0Asecond;id=o.a]",
                "##[end-action id=o.a;outcome=failure;conclusion=failure;duration_ms=1]",
                "##[start-action display= ;id=o.b]",
                "##[end-action id=o.b;outcome=cancelled;conclusion=cancelled;duration_ms=1]",
                "##[end-action id=o.x;outcome=failure;conclusion=success;duration_ms=1]",
            ]),
            concat!(
                "--- Run [x] ---\n",
                "Step failed: Run [x]\n",
                "Step cancelled\n",
                "Step failed (continue-on-error)\n",
            )
        );
    }

    #[test]
    fn clean_log_forgets_a_jobs_open_steps_at_the_next_job() {
        let raw = concat!(
            "a\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z ##[start-action display=Setup;id=o.a]\n",
            "b\tUNKNOWN STEP\t2026-12-23T07:20:27.2Z ##[end-action id=o.a;outcome=failure;conclusion=failure]\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Run),
            concat!(
                "===== Job: a =====\n",
                "--- Setup ---\n",
                "\n",
                "===== Job: b =====\n",
                "Step failed\n",
            )
        );
    }

    #[test]
    fn clean_log_forgets_open_steps_where_gh_names_a_new_step() {
        let raw = concat!(
            "b\tBuild\t2026-12-23T07:20:27.1Z ##[start-action display=Install;id=x]\n",
            "b\tTest\t2026-12-23T07:20:27.2Z ##[end-action id=x;outcome=failure;conclusion=failure;duration_ms=1]\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Job),
            "--- Build ---\n--- Install ---\n--- Test ---\nStep failed\n"
        );
    }

    #[test]
    fn only_the_cleaner_writes_a_runs_job_headings() {
        let line = |text: &str| format!("build\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z {text}\n");
        let fake = "===== Job: cache =====";
        let tail = "text\n".repeat(20);
        let printed = [
            (line(fake), String::new()),
            (line(&format!("[command]{fake}")), String::new()),
            (
                format!("{}build\tUNKNOWN STEP\t{fake}\n", line("one")),
                "one\n".to_string(),
            ),
        ];
        for (start, before) in printed {
            let raw = start + &line("text").repeat(20);
            let run = clean_log(&raw, LogScope::Run);
            assert_eq!(
                run,
                format!("===== Job: build =====\n{before} {fake}\n{tail}")
            );
            assert_eq!(
                cap_run_log(run, 50, LOG_CUT_MARK),
                format!(
                    "{LOG_CUT_MARK}===== Job: build =====\n{}",
                    &tail[tail.len() - 27..]
                )
            );
            assert_eq!(
                clean_log(&raw, LogScope::Job),
                format!("{before}{fake}\n{tail}")
            );
        }
        assert_eq!(
            clean_log(&line("##[error]===== Job: q ====="), LogScope::Run),
            "===== Job: build =====\nError: ===== Job: q =====\n"
        );
    }

    #[test]
    fn clean_log_prints_a_held_heading_before_the_step_or_job_changes() {
        let raw = concat!(
            "build\tUse it\t2026-12-23T07:20:27.1Z ##[start-action display=Inner;id=o.a]\n",
            "build\tTest\t2026-12-23T07:20:27.2Z ##[start-action display=Deep;id=o.b]\n",
            "lint\tTest\t2026-12-23T07:20:27.3Z ok\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Run),
            concat!(
                "===== Job: build =====\n",
                "--- Use it ---\n",
                "--- Inner ---\n",
                "--- Test ---\n",
                "--- Deep ---\n",
                "\n",
                "===== Job: lint =====\n",
                "--- Test ---\n",
                "ok\n",
            )
        );
    }

    #[test]
    fn clean_log_heads_a_same_named_step_in_each_job() {
        let raw = concat!(
            "a\tTest\t2026-12-23T07:20:27.1Z ##[endgroup]\n",
            "b\tTest\t2026-12-23T07:20:27.2Z ok\n",
        );
        assert_eq!(
            clean_log(raw, LogScope::Run),
            concat!(
                "===== Job: a =====\n",
                "--- Test ---\n",
                "\n",
                "===== Job: b =====\n",
                "--- Test ---\n",
                "ok\n",
            )
        );
    }

    #[test]
    fn clean_log_prints_no_heading_twice_in_a_row() {
        let step = concat!(
            "b\tRun make\t2026-12-23T07:20:27.1Z ##[group]Run make\n",
            "b\tRun make\t2026-12-23T07:20:27.2Z ok\n",
        );
        assert_eq!(clean_log(step, LogScope::Job), "--- Run make ---\nok\n");
        assert_eq!(
            clean_unnamed(&[
                "##[start-action display=Run a;id=o.a]",
                "##[group]Run a",
                "##[endgroup]",
                "##[start-action display=Run a;id=o.b]",
                "one",
                "##[group]Run a",
                "two",
            ]),
            "--- Run a ---\none\n--- Run a ---\ntwo\n"
        );
        let inner = concat!(
            "b\tRun x\t2026-12-23T07:20:27.1Z ##[start-action display=Run x;id=o.a]\n",
            "b\tRun x\t2026-12-23T07:20:27.2Z ok\n",
        );
        assert_eq!(clean_log(inner, LogScope::Job), "--- Run x ---\nok\n");
        // The step's heading survives a same-named inner step that was skipped.
        let skipped = concat!(
            "b\tRun a\t2026-12-23T07:20:27.1Z ##[start-action display=Run a;id=o.a]\n",
            "b\tRun a\t2026-12-23T07:20:27.2Z ##[end-action id=o.a;outcome=skipped]\n",
            "b\tRun a\t2026-12-23T07:20:27.3Z ok\n",
        );
        assert_eq!(clean_log(skipped, LogScope::Job), "--- Run a ---\nok\n");
    }

    #[test]
    fn clean_log_keeps_each_group_of_the_log_itself() {
        assert_eq!(
            clean_unnamed(&["##[group]x", "##[endgroup]", "##[group]x", "##[endgroup]"]),
            "--- x ---\n--- x ---\n"
        );
    }

    #[test]
    fn log_read_text_cleans_only_log_text() {
        // The color code would be stripped if the refusal were cleaned.
        let pending =
            "run 42 is still in progress; logs will be available when it is complete ^[[0m\n";
        assert_eq!(
            log_read_text(1, String::new(), pending, LogScope::Run).unwrap(),
            pending.trim()
        );
        assert!(matches!(
            log_read_text(1, String::new(), "Bad Gateway", LogScope::Job),
            Err(AppError::Gh(msg)) if msg == "Bad Gateway"
        ));
    }

    #[test]
    fn run_log_outcome_caps_the_cleaned_text() {
        let raw = "b\tUNKNOWN STEP\t2026-12-23T07:20:27.1234567Z ok\n".repeat(10);
        let cleaned = format!("===== Job: b =====\n{}", "ok\n".repeat(10));
        assert!(raw.len() > cleaned.len());
        assert_eq!(run_log_outcome(0, raw, "", cleaned.len()).unwrap(), cleaned);
    }

    #[test]
    fn a_cut_run_log_names_the_job_it_starts_in() {
        let line =
            |job: &str, text: &str| format!("{job}\tUNKNOWN STEP\t2026-12-23T07:20:27.1Z {text}\n");
        let raw = [
            line("a", "a1"),
            line("a", "a2"),
            line("b", "b1"),
            line("b", "b2"),
            line("b", "b3"),
        ]
        .concat();
        let cut = |cap| run_log_outcome(0, raw.clone(), "", cap).unwrap();
        let (a, b) = ("===== Job: a =====\n", "===== Job: b =====\n");
        assert_eq!(cut(500), format!("{a}a1\na2\n\n{b}b1\nb2\nb3\n"));
        let marked = |tail: String| format!("{LOG_CUT_MARK}{tail}");
        // The heading counts toward the cap.
        assert_eq!(cut(b.len() + 6), marked(format!("{b}b2\nb3\n")));
        assert_eq!(cut(b.len() + 5), marked(format!("{b}2\nb3\n")));
        // A cut inside a heading prints that heading whole.
        assert_eq!(cut(b.len() + 8), marked(format!("{b}1\nb2\nb3\n")));
        // Making room for `a` moves the cut onto `b`, so `a` is not named over it.
        assert_eq!(cut(b.len() + 9 + 4), marked(format!("{b}b1\nb2\nb3\n")));
        assert_eq!(
            cut(a.len() + 4 + b.len() + 9),
            marked(format!("{a}a2\n\n{b}b1\nb2\nb3\n"))
        );
        // No room for a heading: the plain tail.
        assert_eq!(cut(4), marked("\nb3\n".to_string()));
        assert_eq!(cut(0), LOG_CUT_MARK);
    }

    #[test]
    fn cap_run_log_keeps_the_next_job_whole_when_it_fits() {
        let a = "===== Job: a much longer name =====\n";
        let b = "===== Job: b =====\nb1\nb2\nb3\nb4\nb5\nb6\nb7\nb8\n";
        let text = format!("{a}a1\na2\n\n{b}");
        // Every cut before `b` whose room for `a`'s heading reaches past `b1`.
        for before in 1..=7 {
            assert_eq!(
                cap_run_log(text.clone(), b.len() + before, LOG_CUT_MARK),
                format!("{LOG_CUT_MARK}{b}"),
                "{before} bytes before the heading"
            );
        }
        // Room for `a`'s heading and only the blank line, or the line end before it.
        for blank in 1..=2 {
            assert_eq!(
                cap_run_log(text.clone(), a.len() + blank + b.len(), LOG_CUT_MARK),
                format!("{LOG_CUT_MARK}{b}"),
                "{blank} line ends left"
            );
        }
        assert_eq!(
            cap_run_log(text, a.len() + 3 + b.len(), LOG_CUT_MARK),
            format!("{LOG_CUT_MARK}{a}2\n\n{b}")
        );
    }

    #[test]
    fn cap_run_log_reads_no_heading_in_the_rest_of_a_cut_line() {
        let a = "===== Job: a =====\n";
        let quoted = "===== Job: c =====\n";
        let text = format!("{a}saw {quoted}{}", "tail\n".repeat(8));
        // The cut lands right on the quoted heading, in the middle of its line.
        assert_eq!(
            cap_run_log(text, quoted.len() + 40, LOG_CUT_MARK),
            format!("{LOG_CUT_MARK}{a}{}", "tail\n".repeat(8))
        );
    }

    #[test]
    fn cap_run_log_leaves_a_log_without_job_headings_a_plain_tail() {
        let text = "===== build =====\none\n===== FAILURES =====\ntwo\n";
        assert_eq!(
            cap_run_log(text.to_string(), 24, LOG_CUT_MARK),
            tail_capped(text.to_string(), 24)
        );
    }

    fn gh_answer(code: i32, stdout: &str, stderr: &str) -> GhOutput {
        GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        }
    }

    #[tokio::test]
    async fn job_log_text_falls_back_when_the_failed_steps_say_nothing() {
        let full = unnamed_step_log(&["whole log"]);
        let only_markers = unnamed_step_log(&[
            "##[endgroup]",
            "##[end-action id=o.a;outcome=success;conclusion=success;duration_ms=1]",
        ]);
        let only_headings = "b\tBuild\t2026-12-23T07:20:27.1Z ##[endgroup]\n";
        let only_spaces = unnamed_step_log(&["   "]);
        let only_groups = unnamed_step_log(&["##[group]Run make", "", "##[endgroup]"]);
        let only_a_result = unnamed_step_log(&[
            "##[start-action display=Deploy;id=o.a]",
            "##[end-action id=o.a;outcome=failure;conclusion=failure;duration_ms=1]",
        ]);
        for silent in [
            "",
            "\n",
            &only_markers,
            only_headings,
            &only_spaces,
            &only_groups,
            &only_a_result,
        ] {
            let mut flags = Vec::new();
            let text = job_log_text(|flag| {
                flags.push(flag);
                let answer = if flag == "--log" {
                    full.as_str()
                } else {
                    silent
                };
                std::future::ready(Ok(gh_answer(0, answer, "")))
            })
            .await
            .unwrap();
            assert_eq!(text, "whole log\n", "failed-step read: {silent:?}");
            assert_eq!(flags, ["--log-failed", "--log"]);
        }
    }

    #[tokio::test]
    async fn job_log_text_reads_once_when_the_failed_steps_answer() {
        // The color code would be stripped if the refusal were cleaned.
        let pending =
            "job 7 is still in progress; logs will be available when it is complete ^[[0m";
        let failed = unnamed_step_log(&["##[error]boom"]);
        let bare_error = unnamed_step_log(&["##[error]"]);
        let like_a_heading = unnamed_step_log(&["--- deployment failed ---"]);
        for (answer, want) in [
            (gh_answer(0, &failed, ""), Some("Error: boom\n")),
            (gh_answer(0, &bare_error, ""), Some("Error: \n")),
            (
                gh_answer(0, &like_a_heading, ""),
                Some("--- deployment failed ---\n"),
            ),
            (gh_answer(1, "", pending), Some(pending)),
            (gh_answer(1, "", ""), None),
        ] {
            let mut answers = vec![answer];
            let text =
                job_log_text(|_| std::future::ready(Ok(answers.pop().expect("a second gh read"))))
                    .await;
            assert_eq!(text.ok().as_deref(), want);
        }
    }

    #[tokio::test]
    async fn job_log_text_reports_a_full_read_that_fails() {
        let mut answers = vec![gh_answer(1, "", "Bad Gateway"), gh_answer(0, "", "")];
        let text = job_log_text(|_| std::future::ready(Ok(answers.pop().unwrap()))).await;
        assert!(matches!(text, Err(AppError::Gh(msg)) if msg == "Bad Gateway"));
        assert!(answers.is_empty());
    }
}
