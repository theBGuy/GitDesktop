//! GitHub Projects v2 membership for issues and PRs. GitHub-only by design: no
//! forge routing, since GitLab/Bitbucket have no equivalent resource.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::forge::model::Provider;
use crate::forge::{timed_out_write, LandedWrite};
use crate::github::gh_unreadable;
use crate::github::issue::repo_owner_name;
use crate::github::pr::validate_graphql_embed;
use crate::github::project_item_edits::{graphql_input, GRAPHQL_INPUT_ARGS};
use crate::github::runner::{
    map_scope_error, run_gh, run_gh_input, run_gh_raw, GhOutput, GH_NETWORK_TIMEOUT,
    PROJECT_READ_SCOPE,
};

/// A project the signed-in user can see. `viewer_can_update` decides whether the
/// picker may offer it as a link target; closed projects are returned too so the
/// frontend can render an existing membership in a closed project.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectV2Ref {
    pub id: String,
    pub title: String,
    pub number: u64,
    pub closed: bool,
    pub viewer_can_update: bool,
    /// GitHub's own verdicts for the close and reopen writes, which gate apart
    /// from `viewer_can_update`. False when a read didn't carry them.
    pub viewer_can_close: bool,
    pub viewer_can_reopen: bool,
    /// Absent (not null) when the project has none, so a descriptionless project
    /// keeps its wire shape. `PROJECT_FIELDS` is shared, so the membership reads
    /// carry it too when present; their consumers accept the extra key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_description: Option<String>,
}

/// One membership: the project plus the ITEM id inside it, which
/// `deleteProjectV2Item` needs alongside the project id.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectItemRef {
    pub item_id: String,
    pub project: ProjectV2Ref,
}

/// One issue/PR's board memberships, plus whether the capped read left some out.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemProjects {
    pub items: Vec<ProjectItemRef>,
    /// The item's `projectItems(first:20)` connection reported another page.
    pub truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableProjects {
    pub projects: Vec<ProjectV2Ref>,
    /// The list is known to be incomplete — either arm had more than the 50
    /// fetched, or one arm didn't answer at all (denied). The picker says so
    /// rather than implying these are all of them.
    pub truncated: bool,
    /// The repository's and its owner's node ids, which a create addresses: the
    /// owner holds the new project and the repository is linked to it. The
    /// repository id is None when its arm didn't answer; the owner id falls back to
    /// the owner arm's, and is None only when neither arm named it.
    pub repository_id: Option<String>,
    /// The names a create dialog shows for those two ids, each from the same arm
    /// as its id.
    pub repository_name_with_owner: Option<String>,
    pub owner_id: Option<String>,
    pub owner_login: Option<String>,
}

/// The editable details of a project. Every field is optional and an absent one
/// is OMITTED from the mutation, which GitHub reads as "leave it".
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub short_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectItemRemove {
    pub project_id: String,
    pub item_id: String,
}

const PROJECT_SCOPE_HINT: &str =
    "GitHub Projects need the project scope. Run:  gh auth refresh -s project";

/// Projects v2 needs `read:project` to read and `project` to write, neither of which
/// a default `gh auth login` grants, so both gaps map to this one hint.
fn project_scope_error(e: AppError) -> AppError {
    map_scope_error(e, PROJECT_READ_SCOPE, PROJECT_SCOPE_HINT)
}

/// A `ProjectV2` node, skipped entirely when it carries no id (the one field
/// every caller keys on: mutations address a board by it, and the rail matches
/// its field lines to the memberships by it); the rest default rather than fail
/// the read.
pub(super) fn project_ref(node: &Value) -> Option<ProjectV2Ref> {
    Some(ProjectV2Ref {
        id: node.get("id")?.as_str()?.to_string(),
        title: node
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        number: node.get("number").and_then(Value::as_u64).unwrap_or(0),
        closed: node.get("closed").and_then(Value::as_bool).unwrap_or(false),
        viewer_can_update: node
            .get("viewerCanUpdate")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        viewer_can_close: node
            .get("viewerCanClose")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        viewer_can_reopen: node
            .get("viewerCanReopen")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        short_description: node
            .get("shortDescription")
            .and_then(Value::as_str)
            .filter(|d| !d.is_empty())
            .map(str::to_string),
    })
}

pub(super) const PROJECT_FIELDS: &str =
    "id title number closed viewerCanUpdate viewerCanClose viewerCanReopen shortDescription";

/// `repositoryOwner` resolves a User or an Organization and both implement
/// `ProjectV2Owner`, so one inline fragment covers owner-level projects for either.
fn available_query() -> String {
    format!(
        "query($owner:String!,$name:String!){{ \
         repository(owner:$owner,name:$name){{ id nameWithOwner owner{{ id login }} projectsV2(first:50){{ pageInfo{{ hasNextPage }} nodes{{ {PROJECT_FIELDS} }} }} }} \
         repositoryOwner(login:$owner){{ id login ... on ProjectV2Owner{{ projectsV2(first:50){{ pageInfo{{ hasNextPage }} nodes{{ {PROJECT_FIELDS} }} }} }} }} \
         }}"
    )
}

/// The two `projectsV2` connections [`available_query`] asks for, repo-linked
/// first — the order the merge preserves.
const AVAILABLE_ARMS: [&str; 2] = [
    "/data/repository/projectsV2",
    "/data/repositoryOwner/projectsV2",
];

/// Whether this arm came back as a connection object rather than null.
fn arm_present(value: &Value, base: &str) -> bool {
    value.pointer(base).is_some_and(Value::is_object)
}

/// Whether either arm answered. That — not a non-empty list — is the evidence
/// that the read partly succeeded: a repo with no boards answers with an empty
/// `nodes`, which is a legitimate empty catalog rather than a failure to report.
fn any_arm_present(value: &Value) -> bool {
    AVAILABLE_ARMS.iter().any(|base| arm_present(value, base))
}

/// Merges the two arms repo-linked-first, deduped by id: an owner-level project
/// that is also linked to the repo must keep the repo-linked position. A null arm
/// contributes nothing — GraphQL nulls the arm it couldn't resolve (a missing
/// owner at exit 0, a per-arm permission denial alongside an `errors` entry) while
/// still answering the other.
fn merge_available(value: &Value) -> AvailableProjects {
    let arm = |base: &str| -> (Vec<ProjectV2Ref>, bool) {
        let nodes = value
            .pointer(&format!("{base}/nodes"))
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(project_ref).collect())
            .unwrap_or_default();
        let has_next = value
            .pointer(&format!("{base}/pageInfo/hasNextPage"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        (nodes, has_next)
    };
    let (repo_linked, repo_more) = arm(AVAILABLE_ARMS[0]);
    let (owner_level, owner_more) = arm(AVAILABLE_ARMS[1]);
    // One arm answering while the other stayed silent is a partial catalog, and
    // rides the same flag as the 50-cap: "no projects" would otherwise speak for
    // an arm that refused to answer.
    let half_answered =
        arm_present(value, AVAILABLE_ARMS[0]) != arm_present(value, AVAILABLE_ARMS[1]);

    let mut seen = std::collections::HashSet::new();
    let projects = repo_linked
        .into_iter()
        .chain(owner_level)
        .filter(|p| seen.insert(p.id.clone()))
        .collect();
    let id_at = |pointer: &str| {
        value
            .pointer(pointer)
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
    };
    // The repository arm's owner first; the owner arm's own id keeps a create
    // possible when only the repository arm was denied. The login rides with the
    // id from the SAME arm, so the name a dialog shows is the account written to.
    let (owner_id, owner_login) = match id_at("/data/repository/owner/id") {
        Some(id) => (Some(id), id_at("/data/repository/owner/login")),
        None => (
            id_at("/data/repositoryOwner/id"),
            id_at("/data/repositoryOwner/login"),
        ),
    };
    AvailableProjects {
        projects,
        truncated: repo_more || owner_more || half_answered,
        repository_id: id_at("/data/repository/id"),
        repository_name_with_owner: id_at("/data/repository/nameWithOwner"),
        owner_id,
        owner_login,
    }
}

/// Rebuilds the error `run_gh` would have raised for a non-zero exit, for the
/// paths that read the body first and only then decide the call failed.
fn gh_failure(out: &GhOutput) -> AppError {
    let msg = out.stderr.trim();
    AppError::Gh(if msg.is_empty() {
        format!("gh exited with code {}", out.code)
    } else {
        msg.to_string()
    })
}

/// Decides the catalog from a raw gh result, tolerating a partial failure:
/// `gh api graphql` exits non-zero whenever the response carries an `errors`
/// array even when `data` is populated (measured), which is exactly what a
/// viewer denied only the owner's boards receives. An arm that answered at all
/// wins over reporting the arm that didn't, so only a read where NEITHER arm
/// came back errors — and that error keeps the scope mapping's actionable
/// wording, which the picker renders verbatim. Unparseable output at exit 0
/// keeps its own error.
fn available_from_output(out: &GhOutput) -> AppResult<AvailableProjects> {
    let parsed: Option<Value> = serde_json::from_str(&out.stdout_lossy()).ok();
    match parsed {
        Some(ref v) if any_arm_present(v) => Ok(merge_available(v)),
        _ if out.code != 0 => Err(project_scope_error(gh_failure(out))),
        // A clean exit is an answer even with both arms absent (owner not found).
        Some(ref v) => Ok(merge_available(v)),
        None => Err(AppError::Gh(
            "could not parse the projects query".to_string(),
        )),
    }
}

/// The projects an issue/PR in this repo can be linked to: the repo's own linked
/// projects first, then the owner's (user or org) project boards. Reads the body
/// even on a non-zero exit — see [`available_from_output`].
#[tauri::command]
pub async fn gh_projects_available(
    repo_path: String,
    lens: Option<String>,
) -> AppResult<AvailableProjects> {
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    let query = available_query();
    // `-f` (raw string), never `-F`: gh's typed form treats a leading `@` as
    // "read this host file", and owner/name come from the remote URL.
    let out = run_gh_raw(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-f",
            &format!("query={query}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    available_from_output(&out)
}

fn item_projects_query(field: &str) -> String {
    format!(
        "query($owner:String!,$name:String!,$number:Int!){{ \
         repository(owner:$owner,name:$name){{ {field}(number:$number){{ \
         projectItems(first:20, includeArchived:true){{ pageInfo{{ hasNextPage }} nodes{{ id project{{ {PROJECT_FIELDS} }} }} }} \
         }} }} }}"
    )
}

/// Shared by both per-item reads: the picker and the field-values row render the
/// same partial-list note, so the two must agree on when the connection was capped.
pub(super) fn item_projects_truncated(value: &Value, field: &str) -> bool {
    value
        .pointer(&format!(
            "/data/repository/{field}/projectItems/pageInfo/hasNextPage"
        ))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Archived items are read as ordinary memberships — GitHub still shows the item
/// on the issue, and unlinking it is the same `deleteProjectV2Item` call.
fn parse_item_projects(value: &Value, field: &str) -> ItemProjects {
    let items = value
        .pointer(&format!("/data/repository/{field}/projectItems/nodes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|n| {
                    Some(ProjectItemRef {
                        item_id: n.get("id")?.as_str()?.to_string(),
                        project: project_ref(n.get("project")?)?,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    ItemProjects {
        items,
        truncated: item_projects_truncated(value, field),
    }
}

/// An issue's or PR's current project memberships. `kind` is "issue" or "pr".
#[tauri::command]
pub async fn gh_item_projects(
    repo_path: String,
    kind: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<ItemProjects> {
    let field = match kind.as_str() {
        "issue" => "issue",
        "pr" => "pullRequest",
        _ => return Err(AppError::InvalidArgument(format!("unknown kind: {kind}"))),
    };
    let (owner, name) = repo_owner_name(&repo_path, lens.as_deref()).await?;
    let query = item_projects_query(field);
    // Strings take `-f` (raw), never `-F`: gh's typed form reads a leading `@` as
    // a host file path. `number` is the one `-F` here because `Int!` needs the
    // typed form, and a `u64` can only ever format to digits.
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-F",
            &format!("number={number}"),
            "-f",
            &format!("query={query}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(project_scope_error)?;
    let value: Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the assigned projects",
            format!("could not parse the item's projects: {e}"),
        )
    })?;
    Ok(parse_item_projects(&value, field))
}

/// Builds one aliased document for the whole batch, so a multi-project edit is a
/// single gh call. Every id is embedded literally, so each passes the GraphQL
/// embed charset first; `a`/`r` prefixes keep the two alias runs disjoint.
/// Both lists empty yields an operation-less document — the caller short-circuits
/// before that can be sent.
pub(crate) fn build_edit_projects_mutation(
    content_id: &str,
    add_project_ids: &[String],
    removes: &[ProjectItemRemove],
) -> AppResult<String> {
    validate_graphql_embed(content_id, "item id")?;
    let mut parts = Vec::with_capacity(add_project_ids.len() + removes.len());
    for (i, project_id) in add_project_ids.iter().enumerate() {
        validate_graphql_embed(project_id, "project id")?;
        parts.push(format!(
            r#"a{i}: addProjectV2ItemById(input:{{projectId:"{project_id}",contentId:"{content_id}"}}){{item{{id}}}}"#
        ));
    }
    for (i, remove) in removes.iter().enumerate() {
        validate_graphql_embed(&remove.project_id, "project id")?;
        validate_graphql_embed(&remove.item_id, "project item id")?;
        parts.push(format!(
            r#"r{i}: deleteProjectV2Item(input:{{projectId:"{}",itemId:"{}"}}){{deletedItemId}}"#,
            remove.project_id, remove.item_id
        ));
    }
    Ok(format!("mutation{{ {} }}", parts.join(" ")))
}

/// Links the issue/PR (`content_id` is its GraphQL node id) to every project in
/// `add_project_ids` and unlinks every membership in `removes`, in one call.
#[tauri::command]
pub async fn gh_edit_item_projects(
    repo_path: String,
    content_id: String,
    add_project_ids: Vec<String>,
    removes: Vec<ProjectItemRemove>,
) -> AppResult<()> {
    if add_project_ids.is_empty() && removes.is_empty() {
        return Ok(());
    }
    let doc = build_edit_projects_mutation(&content_id, &add_project_ids, &removes)?;
    run_gh(
        Some(&repo_path),
        &["api", "graphql", "-f", &format!("query={doc}")],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| project_scope_error(timed_out_write(e, "GitHub", LandedWrite::Changed)))?;
    Ok(())
}

const CREATE_PROJECT_POINTER: &str = "/data/createProjectV2/projectV2";
const UPDATE_PROJECT_POINTER: &str = "/data/updateProjectV2/projectV2";
const DELETE_PROJECT_POINTER: &str = "/data/deleteProjectV2";

/// One project or view write's exit-0 stdout, unparsed, sent over stdin: titles and
/// names ride as JSON variables, never through argv or spliced into the document. A
/// timeout is the may-have-landed hedge for `landed`.
pub(super) async fn project_reply(
    repo_path: &str,
    input: &str,
    landed: LandedWrite,
) -> AppResult<String> {
    let out = run_gh_input(
        Some(repo_path),
        &GRAPHQL_INPUT_ARGS,
        input,
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| project_scope_error(timed_out_write(e, "GitHub", landed)))?;
    Ok(out.stdout_lossy())
}

/// [`project_reply`] parsed; an unparsable reply is a plain read failure, so a create
/// reads its reply through [`created_from_reply`] instead.
pub(super) async fn project_write(
    repo_path: &str,
    input: &str,
    surface: &str,
    landed: LandedWrite,
) -> AppResult<Value> {
    let reply = project_reply(repo_path, input, landed).await?;
    serde_json::from_str(&reply)
        .map_err(|e| gh_unreadable(surface, format!("could not parse the response: {e}")))
}

/// A Projects create's accepted reply, read by `read`. A reply that isn't JSON, or one
/// `read` errs on, is the may-already-exist hedge for `noun`. A reply with a non-empty
/// GraphQL `errors` list returns `read`'s own result, so a reader that reads nothing
/// returns Ok; gh exits non-zero on GraphQL errors, so its writes never pass one here.
pub(super) fn created_from_reply<T>(
    reply: &str,
    noun: &str,
    read: impl FnOnce(&Value) -> AppResult<T>,
) -> AppResult<T> {
    let value = crate::forge::created_reply(reply, Provider::GitHub, noun, false)?;
    let refused = value
        .get("errors")
        .and_then(Value::as_array)
        .is_some_and(|errors| !errors.is_empty());
    if refused {
        return read(&value);
    }
    read(&value).map_err(|_| crate::forge::created_reply_unreadable(Provider::GitHub, noun, false))
}

/// A value the server would refuse, or silently ignore, as blank, refused here
/// pre-network with the caller's reason. Trimmed, since a padded value is never
/// what was meant.
pub(super) fn required_text(value: &str, reason: &str) -> AppResult<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidArgument(reason.to_string()));
    }
    Ok(trimmed.to_string())
}

/// Creating under the owner AND linking the repository in one call, so the new
/// board lands in this repository's catalog arm.
fn create_project_input(
    owner_id: &str,
    title: &str,
    repository_id: Option<&str>,
) -> AppResult<String> {
    let mut input = json!({
        "ownerId": owner_id,
        "title": required_text(title, "Give the project a title")?,
    });
    if let Some(repository_id) = repository_id.filter(|id| !id.is_empty()) {
        input["repositoryId"] = json!(repository_id);
    }
    Ok(graphql_input(
        &format!(
            "mutation($input:CreateProjectV2Input!){{ createProjectV2(input:$input){{ projectV2{{ {PROJECT_FIELDS} }} }} }}"
        ),
        json!({ "input": input }),
    ))
}

const DESCRIPTION_CLEAR_REASON: &str = "GitHub can't clear a project description";

/// Only the patch's PRESENT fields reach the mutation. A patch with none of them
/// is refused: an all-absent update is unprobed, and it would change nothing. A
/// blank description refuses the whole write: GitHub keeps the old text for an
/// emptied one (`""`, `null`, and `" "` all probed 2026-09-26).
fn update_project_input(project_id: &str, patch: ProjectPatch) -> AppResult<String> {
    let patch = ProjectPatch {
        title: patch
            .title
            .map(|t| required_text(&t, "Give the project a title"))
            .transpose()?,
        short_description: patch
            .short_description
            .map(|d| required_text(&d, DESCRIPTION_CLEAR_REASON))
            .transpose()?,
        closed: patch.closed,
    };
    if patch.title.is_none() && patch.short_description.is_none() && patch.closed.is_none() {
        return Err(AppError::InvalidArgument(
            "Nothing to change on the project".into(),
        ));
    }
    let mut input = serde_json::to_value(&patch)
        .map_err(|e| AppError::InvalidArgument(format!("unserializable project patch: {e}")))?;
    input["projectId"] = json!(project_id);
    Ok(graphql_input(
        &format!(
            "mutation($input:UpdateProjectV2Input!){{ updateProjectV2(input:$input){{ projectV2{{ {PROJECT_FIELDS} }} }} }}"
        ),
        json!({ "input": input }),
    ))
}

fn delete_project_input(project_id: &str) -> String {
    graphql_input(
        "mutation($input:DeleteProjectV2Input!){ deleteProjectV2(input:$input){ clientMutationId } }",
        json!({ "input": { "projectId": project_id } }),
    )
}

fn response_project(value: &Value, pointer: &str, surface: &str) -> AppResult<ProjectV2Ref> {
    value
        .pointer(pointer)
        .and_then(project_ref)
        .ok_or_else(|| gh_unreadable(surface, format!("missing project at {pointer}")))
}

/// Creates a project under `owner_id`, linked to `repository_id` when one is
/// given, and answers with it as GitHub stored it.
#[tauri::command]
pub async fn gh_create_project(
    repo_path: String,
    owner_id: String,
    title: String,
    repository_id: Option<String>,
) -> AppResult<ProjectV2Ref> {
    let input = create_project_input(&owner_id, &title, repository_id.as_deref())?;
    let landed = LandedWrite::Created("project");
    let reply = project_reply(&repo_path, &input, landed).await?;
    created_from_reply(&reply, "project", |value| {
        response_project(value, CREATE_PROJECT_POINTER, "the new project")
    })
}

/// Renames, describes, closes or reopens a project; absent patch fields are left
/// as they are.
#[tauri::command]
pub async fn gh_update_project(
    repo_path: String,
    project_id: String,
    patch: ProjectPatch,
) -> AppResult<ProjectV2Ref> {
    let input = update_project_input(&project_id, patch)?;
    let landed = LandedWrite::Saved("project");
    let value = project_write(&repo_path, &input, "the updated project", landed).await?;
    response_project(&value, UPDATE_PROJECT_POINTER, "the updated project")
}

/// Deletes a project and every item on it. GitHub has no undelete.
#[tauri::command]
pub async fn gh_delete_project(repo_path: String, project_id: String) -> AppResult<()> {
    let value = project_write(
        &repo_path,
        &delete_project_input(&project_id),
        "the deleted project",
        LandedWrite::Changed,
    )
    .await?;
    if value
        .pointer(DELETE_PROJECT_POINTER)
        .is_some_and(Value::is_object)
    {
        return Ok(());
    }
    Err(gh_unreadable(
        "the deleted project",
        format!("missing payload at {DELETE_PROJECT_POINTER}"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{Kind, Scan};

    /// `body` with `stmt` as one more last statement; a tail expression takes a `;` first.
    /// `label` names the fn, so a body that does not parse panics naming it.
    fn appended(label: &str, body: &str, stmt: &str) -> String {
        match Scan::body(label, body).stmts().last() {
            Some(last) if !last.has_semi() => {
                let end = last.at().end;
                format!("{};{}\n{stmt};", &body[..end], &body[end..])
            }
            _ => format!("{body}\n{stmt};"),
        }
    }

    /// A tail followed by a line comment takes its `;` at the tail's own end.
    #[test]
    fn appended_closes_a_commented_tail() {
        let out = appended("t", "fn f() -> u8 {\n    a();\n    g() // tail", "b()");
        let last = Scan::body("t", &out)
            .stmts()
            .last()
            .map(|l| l.src().to_string());
        assert_eq!(last.as_deref(), Some("b();"), "{out}");
    }

    /// The open text of a one-fn scan: its raw slice without the closing `}` that `Scan::body`
    /// appends again.
    fn open_text(scan: &Scan) -> String {
        scan.text()
            .strip_suffix("\n}")
            .unwrap_or_else(|| panic!("{}: no closing brace", scan.label()))
            .to_string()
    }

    #[test]
    fn item_projects_truncation_follows_the_selected_entity_page_info() {
        for field in ["issue", "pullRequest"] {
            let other = if field == "issue" {
                "pullRequest"
            } else {
                "issue"
            };
            for (connection, expected) in [
                (
                    serde_json::json!({"nodes":[], "pageInfo":{"hasNextPage":true}}),
                    true,
                ),
                (
                    serde_json::json!({"nodes":[], "pageInfo":{"hasNextPage":false}}),
                    false,
                ),
                (serde_json::json!({"nodes":[]}), false),
                (serde_json::json!({"nodes":[], "pageInfo":null}), false),
                (
                    serde_json::json!({"nodes":[], "pageInfo":{"hasNextPage":"true"}}),
                    false,
                ),
                (Value::Null, false),
            ] {
                let response = serde_json::json!({"data":{"repository":{
                    field:{"projectItems":connection},
                    other:{"projectItems":{"pageInfo":{"hasNextPage":!expected}}}
                }}});
                let out = parse_item_projects(&response, field);
                assert!(out.items.is_empty());
                assert_eq!(out.truncated, expected, "{field}: {response}");
            }
        }
    }

    #[test]
    fn item_projects_envelope_serializes_with_camel_case_keys() {
        for truncated in [false, true] {
            let response = serde_json::json!({"data":{"repository":{"issue":{"projectItems":{
                "nodes":[], "pageInfo":{"hasNextPage":truncated}
            }}}}});
            let wire = serde_json::to_value(parse_item_projects(&response, "issue"))
                .expect("envelope serializes");
            assert_eq!(wire, serde_json::json!({"items":[], "truncated":truncated}));
        }
    }

    fn remove(project_id: &str, item_id: &str) -> ProjectItemRemove {
        ProjectItemRemove {
            project_id: project_id.into(),
            item_id: item_id.into(),
        }
    }

    #[test]
    fn an_empty_edit_builds_no_operations() {
        let doc = build_edit_projects_mutation("I_kwDOA", &[], &[]).expect("valid ids");
        assert!(!doc.contains("addProjectV2ItemById"));
        assert!(!doc.contains("deleteProjectV2Item"));
    }

    #[test]
    fn adds_alias_from_zero_and_carry_the_content_id() {
        let doc = build_edit_projects_mutation(
            "I_kwDOA",
            &["PVT_one".to_string(), "PVT_two".to_string()],
            &[],
        )
        .expect("valid ids");
        assert!(doc.contains(
            r#"a0: addProjectV2ItemById(input:{projectId:"PVT_one",contentId:"I_kwDOA"})"#
        ));
        assert!(doc.contains(
            r#"a1: addProjectV2ItemById(input:{projectId:"PVT_two",contentId:"I_kwDOA"})"#
        ));
        assert!(!doc.contains("deleteProjectV2Item"));
    }

    #[test]
    fn removes_name_both_the_project_and_the_item() {
        // deleteProjectV2Item needs BOTH ids; the item id is not the content id.
        let doc = build_edit_projects_mutation("I_kwDOA", &[], &[remove("PVT_one", "PVTI_item")])
            .expect("valid ids");
        assert!(doc.contains(
            r#"r0: deleteProjectV2Item(input:{projectId:"PVT_one",itemId:"PVTI_item"})"#
        ));
        assert!(!doc.contains("addProjectV2ItemById"));
    }

    #[test]
    fn adds_and_removes_share_one_document_with_disjoint_aliases() {
        let doc = build_edit_projects_mutation(
            "I_kwDOA",
            &["PVT_add".to_string()],
            &[remove("PVT_one", "PVTI_a"), remove("PVT_two", "PVTI_b")],
        )
        .expect("valid ids");
        assert!(doc.starts_with("mutation{ "));
        for alias in ["a0:", "r0:", "r1:"] {
            assert_eq!(doc.matches(alias).count(), 1, "alias {alias} once");
        }
        assert!(!doc.contains("a1:"));
    }

    #[test]
    fn an_id_outside_the_embed_charset_is_rejected() {
        for bad in [
            build_edit_projects_mutation(r#"I_"}"#, &["PVT_one".to_string()], &[]),
            build_edit_projects_mutation("I_kwDOA", &[r#"PVT_"}"#.to_string()], &[]),
            build_edit_projects_mutation("I_kwDOA", &[], &[remove("PVT_one", r#"PVTI_"}"#)]),
            build_edit_projects_mutation("I_kwDOA", &[], &[remove("", "PVTI_a")]),
        ] {
            assert!(matches!(bad, Err(AppError::InvalidArgument(_))));
        }
    }

    #[test]
    fn a_missing_scope_becomes_the_actionable_hint() {
        for raw in [
            "GraphQL: Your token has not been granted the required scopes to execute this query. \
             The 'id' field requires one of the following scopes: ['read:project'] (repository.projectsV2)",
            "error: your authentication token is missing required scopes [read:project]",
        ] {
            let AppError::Gh(msg) = project_scope_error(AppError::Gh(raw.into())) else {
                panic!("expected the Gh variant");
            };
            assert_eq!(msg, PROJECT_SCOPE_HINT);
        }
    }

    #[test]
    fn unrelated_failures_pass_through_untouched() {
        let AppError::Gh(msg) = project_scope_error(AppError::Gh(
            "GraphQL: Could not resolve to an Issue with the number 999.".into(),
        )) else {
            panic!("expected the Gh variant");
        };
        assert_eq!(
            msg,
            "GraphQL: Could not resolve to an Issue with the number 999."
        );
        assert!(matches!(
            project_scope_error(AppError::InvalidArgument("required scopes".into())),
            AppError::InvalidArgument(_)
        ));
    }

    #[test]
    fn repo_linked_projects_lead_and_the_owner_arm_dedupes_against_them() {
        let value: Value = serde_json::from_str(
            r#"{"data":{
                "repository":{"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[
                    {"id":"PVT_shared","title":"Roadmap","number":3,"closed":false,"viewerCanUpdate":true},
                    {"id":null,"title":"idless"}
                ]}},
                "repositoryOwner":{"projectsV2":{"pageInfo":{"hasNextPage":true},"nodes":[
                    {"id":"PVT_shared","title":"Roadmap","number":3,"closed":false,"viewerCanUpdate":true},
                    {"id":"PVT_owner","title":"Backlog","number":9,"closed":true,"viewerCanUpdate":false}
                ]}}
            }}"#,
        )
        .expect("valid JSON");
        let out = merge_available(&value);
        let ids: Vec<&str> = out.projects.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["PVT_shared", "PVT_owner"]);
        // Closed projects survive the merge; the frontend decides how to render them.
        assert!(out.projects[1].closed);
        assert!(!out.projects[1].viewer_can_update);
        assert!(out.truncated);
    }

    #[test]
    fn a_null_owner_arm_reads_as_empty_rather_than_failing() {
        let value: Value =
            serde_json::from_str(r#"{"data":{"repository":null,"repositoryOwner":null}}"#)
                .expect("valid JSON");
        let out = merge_available(&value);
        assert!(out.projects.is_empty());
        assert!(!out.truncated);
    }

    fn gh_out(code: i32, stdout: &str, stderr: &str) -> GhOutput {
        GhOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.into(),
            code,
        }
    }

    /// The measured partial-failure body: the denied arm nulled, its sibling
    /// answered, an `errors` entry alongside — and gh exiting non-zero for it.
    const PARTIAL_BODY: &str = r#"{"data":{
        "repository":{"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[
            {"id":"PVT_repo","title":"Roadmap","number":3,"closed":false,"viewerCanUpdate":true}
        ]}},
        "repositoryOwner":null
    },"errors":[{"type":"FORBIDDEN","path":["repositoryOwner"],
        "message":"Resource not accessible by integration"}]}"#;

    #[test]
    fn a_denied_owner_arm_still_yields_the_repo_linked_catalog() {
        let value: Value = serde_json::from_str(PARTIAL_BODY).expect("valid JSON");
        let out = merge_available(&value);
        let ids: Vec<&str> = out.projects.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["PVT_repo"]);
        // The silent arm makes this a partial catalog, not "these are all of them".
        assert!(out.truncated);
    }

    #[test]
    fn a_non_zero_exit_that_still_carried_projects_is_not_an_error() {
        let out = available_from_output(&gh_out(
            1,
            PARTIAL_BODY,
            "gh: Resource not accessible by integration",
        ))
        .expect("the repo-linked arm survives the owner arm's denial");
        let ids: Vec<&str> = out.projects.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["PVT_repo"]);
    }

    #[test]
    fn a_total_scope_failure_still_maps_to_the_hint() {
        // The measured shape when the token lacks read:project outright: gh exits
        // non-zero and the body carries `errors` with no `data` at all.
        let out = available_from_output(&gh_out(
            1,
            r#"{"errors":[{"type":"INSUFFICIENT_SCOPES","message":"Your token has not been granted the required scopes to execute this query. The 'projectsV2' field requires one of the following scopes: ['read:project']"}]}"#,
            "gh: Your token has not been granted the required scopes to execute this query.",
        ));
        let Err(AppError::Gh(msg)) = out else {
            panic!("expected the Gh variant");
        };
        assert_eq!(msg, PROJECT_SCOPE_HINT);
    }

    #[test]
    fn an_empty_repo_arm_beside_a_denied_owner_arm_is_an_empty_catalog_not_an_error() {
        // A repo with no boards whose owner arm is forbidden: the repo arm still
        // ANSWERED (empty `nodes`), so this is the "No projects" state, not a
        // failure — even though the `errors` entry exits gh non-zero.
        let out = available_from_output(&gh_out(
            1,
            r#"{"data":{
                "repository":{"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}},
                "repositoryOwner":null
            },"errors":[{"type":"FORBIDDEN","path":["repositoryOwner"],
                "message":"Resource not accessible by integration"}]}"#,
            "gh: Resource not accessible by integration",
        ))
        .expect("an arm that answered empty is an answer");
        assert!(out.projects.is_empty());
        // Empty, but not "there are none": the denied arm never spoke.
        assert!(out.truncated);
    }

    #[test]
    fn a_clean_exit_with_no_boards_is_an_empty_catalog_not_an_error() {
        // BOTH arms answered empty — the only shape that can honestly claim the
        // catalog is complete and empty.
        let out = available_from_output(&gh_out(
            0,
            r#"{"data":{"repository":{"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}},"repositoryOwner":{"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}"#,
            "",
        ))
        .expect("no projects is a legitimate answer");
        assert!(out.projects.is_empty());
        assert!(!out.truncated);
    }

    #[test]
    fn truncation_covers_a_silent_arm_as_well_as_the_page_cap() {
        let merged = |raw: &str| {
            merge_available(&serde_json::from_str::<Value>(raw).expect("valid JSON")).truncated
        };
        const EMPTY_ARM: &str = r#"{"pageInfo":{"hasNextPage":false},"nodes":[]}"#;
        const CAPPED_ARM: &str = r#"{"pageInfo":{"hasNextPage":true},"nodes":[]}"#;
        let body = |repo: &str, owner: &str| {
            format!(
                r#"{{"data":{{"repository":{{"projectsV2":{repo}}},"repositoryOwner":{{"projectsV2":{owner}}}}}}}"#
            )
        };

        // Both arms answered and neither is capped: the catalog is complete.
        assert!(!merged(&body(EMPTY_ARM, EMPTY_ARM)));
        // Either arm hitting the 50-cap truncates, as before.
        assert!(merged(&body(CAPPED_ARM, EMPTY_ARM)));
        assert!(merged(&body(EMPTY_ARM, CAPPED_ARM)));
        // Exactly one arm silent truncates from either side.
        assert!(merged(
            r#"{"data":{"repository":{"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}},"repositoryOwner":null}}"#
        ));
        assert!(merged(
            r#"{"data":{"repository":null,"repositoryOwner":{"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}"#
        ));
        // Both silent is the not-found read, which claims nothing.
        assert!(!merged(
            r#"{"data":{"repository":null,"repositoryOwner":null}}"#
        ));
    }

    #[test]
    fn every_arm_pointer_names_a_field_the_queries_actually_ask_for() {
        // Tripwire: response pointers and query text are independent literals, so a
        // renamed field would make every arm read absent — all reads erroring — with
        // nothing else going red. `data` is the response envelope, not a field.
        let available = available_query();
        for base in AVAILABLE_ARMS {
            for field in base.split('/').filter(|s| !s.is_empty() && *s != "data") {
                // Match the call parenthesis so `repository(` can't be satisfied by
                // `repositoryOwner(`.
                assert!(
                    available.contains(&format!("{field}(")),
                    "available_query() no longer asks for `{field}` (pointer {base})"
                );
            }
        }
        // Same drift risk on the item read, whose pointer is built per `kind`.
        for field in ["issue", "pullRequest"] {
            let query = item_projects_query(field);
            assert!(query
                .contains("projectItems(first:20, includeArchived:true){ pageInfo{ hasNextPage }"));
            for segment in ["repository", field, "projectItems"] {
                assert!(
                    query.contains(&format!("{segment}(")),
                    "item_projects_query({field}) no longer asks for `{segment}`"
                );
            }
        }
    }

    #[test]
    fn a_failure_that_recovered_nothing_carries_ghs_own_message() {
        let Err(AppError::Gh(msg)) = available_from_output(&gh_out(1, "", "gh: connection reset"))
        else {
            panic!("expected the Gh variant");
        };
        assert_eq!(msg, "gh: connection reset");
        // A silent non-zero exit still has to say something.
        let Err(AppError::Gh(msg)) = available_from_output(&gh_out(3, "", "   ")) else {
            panic!("expected the Gh variant");
        };
        assert_eq!(msg, "gh exited with code 3");
        // Garbage at exit 0 is not an empty catalog.
        assert!(available_from_output(&gh_out(0, "not json", "")).is_err());
    }

    #[test]
    fn item_memberships_carry_the_item_id_beside_the_project() {
        let value: Value = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{"projectItems":{"nodes":[
                {"id":"PVTI_a","project":{"id":"PVT_one","title":"Roadmap","number":3,"closed":false,"viewerCanUpdate":true}},
                {"id":"PVTI_b","project":{"id":null}},
                {"id":"PVTI_c"}
            ]}}}}}"#,
        )
        .expect("valid JSON");
        let out = parse_item_projects(&value, "pullRequest");
        assert!(!out.truncated);
        let items = out.items;
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].item_id, "PVTI_a");
        assert_eq!(items[0].project.id, "PVT_one");
        // The query field is the pointer key, so the issue arm can't read a PR's.
        let out = parse_item_projects(&value, "issue");
        assert!(out.items.is_empty());
        assert!(!out.truncated);
    }

    fn assert_keys(value: &Value, expected: &[&str]) {
        let mut actual: Vec<_> = value
            .as_object()
            .expect("wire object")
            .keys()
            .map(String::as_str)
            .collect();
        actual.sort_unstable();
        let mut expected = expected.to_vec();
        expected.sort_unstable();
        assert_eq!(actual, expected);
    }

    fn input_json(input: &str) -> Value {
        serde_json::from_str(input).expect("input is JSON")
    }

    #[test]
    fn the_catalog_carries_the_ids_a_create_addresses() {
        let merged = |raw: &str| {
            serde_json::to_value(merge_available(
                &serde_json::from_str::<Value>(raw).expect("valid JSON"),
            ))
            .expect("serializes")
        };
        const KEYS: &[&str] = &[
            "projects",
            "truncated",
            "repositoryId",
            "repositoryNameWithOwner",
            "ownerId",
            "ownerLogin",
        ];
        // Both arms answer: the repository arm's owner wins over the owner arm's,
        // and its login rides with it.
        let wire = merged(
            r#"{"data":{
                "repository":{"id":"R_repo","nameWithOwner":"octo/app",
                    "owner":{"id":"U_owner","login":"octo"},
                    "projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}},
                "repositoryOwner":{"id":"U_other","login":"other",
                    "projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}}
            }}"#,
        );
        assert_keys(&wire, KEYS);
        assert_eq!(wire["repositoryId"], "R_repo");
        assert_eq!(wire["repositoryNameWithOwner"], "octo/app");
        assert_eq!(wire["ownerId"], "U_owner");
        assert_eq!(wire["ownerLogin"], "octo");
        // A denied repository arm: the owner arm's own id and login keep a create
        // possible, while the repository stays unknown rather than guessed.
        let wire = merged(
            r#"{"data":{"repository":null,
                "repositoryOwner":{"id":"U_owner","login":"octo",
                    "projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}"#,
        );
        assert_keys(&wire, KEYS);
        assert_eq!(wire["repositoryId"], Value::Null);
        assert_eq!(wire["repositoryNameWithOwner"], Value::Null);
        assert_eq!(wire["ownerId"], "U_owner");
        assert_eq!(wire["ownerLogin"], "octo");
        // Neither arm names them: every key still PRESENT, as explicit nulls.
        for raw in [
            r#"{"data":{"repository":null,"repositoryOwner":null}}"#,
            r#"{"data":{"repository":{"id":"","owner":null},"repositoryOwner":{"id":""}}}"#,
        ] {
            let wire = merged(raw);
            assert_keys(&wire, KEYS);
            for key in [
                "repositoryId",
                "repositoryNameWithOwner",
                "ownerId",
                "ownerLogin",
            ] {
                assert!(wire[key].is_null(), "{key} in {raw}");
            }
        }
        let query = available_query();
        assert!(query.contains(
            "repository(owner:$owner,name:$name){ id nameWithOwner owner{ id login } projectsV2("
        ));
        assert!(query.contains("repositoryOwner(login:$owner){ id login ... on ProjectV2Owner{"));
    }

    #[test]
    fn a_short_description_rides_only_when_the_project_has_one() {
        let described = project_ref(&serde_json::json!({
            "id":"PVT_a","title":"Roadmap","number":1,"closed":false,
            "viewerCanUpdate":true,"shortDescription":"Q3 launch"
        }))
        .expect("has an id");
        let wire = serde_json::to_value(&described).expect("serializes");
        assert_eq!(wire["shortDescription"], "Q3 launch");
        for node in [
            serde_json::json!({"id":"PVT_b","shortDescription":null}),
            serde_json::json!({"id":"PVT_c","shortDescription":""}),
            serde_json::json!({"id":"PVT_d"}),
        ] {
            let wire =
                serde_json::to_value(project_ref(&node).expect("has an id")).expect("serializes");
            assert_keys(
                &wire,
                &[
                    "id",
                    "title",
                    "number",
                    "closed",
                    "viewerCanUpdate",
                    "viewerCanClose",
                    "viewerCanReopen",
                ],
            );
        }
        assert!(PROJECT_FIELDS.split(' ').any(|f| f == "shortDescription"));
    }

    #[test]
    fn close_and_reopen_verdicts_ride_as_github_sends_them() {
        for field in ["viewerCanClose", "viewerCanReopen"] {
            assert!(PROJECT_FIELDS.split(' ').any(|f| f == field));
        }
        let node = serde_json::json!({"id":"PVT_a","viewerCanUpdate":true,
            "viewerCanClose":true,"viewerCanReopen":false});
        let project = project_ref(&node).expect("has an id");
        assert!(project.viewer_can_close);
        assert!(!project.viewer_can_reopen);
        // A read that didn't carry them holds both verbs rather than offering them.
        let bare = project_ref(&serde_json::json!({"id":"PVT_b"})).expect("has an id");
        assert!(!bare.viewer_can_close && !bare.viewer_can_reopen);
    }

    #[test]
    fn create_links_the_repository_when_given_one() {
        let input = input_json(
            &create_project_input("U_owner", "  Launch  ", Some("R_repo")).expect("valid"),
        );
        assert_eq!(
            input["variables"],
            serde_json::json!({"input":{"ownerId":"U_owner","title":"Launch","repositoryId":"R_repo"}})
        );
        let document = input["query"].as_str().unwrap();
        assert!(document.starts_with(
            "mutation($input:CreateProjectV2Input!){ createProjectV2(input:$input){ projectV2{ "
        ));
        assert!(document.contains(PROJECT_FIELDS));
        // No repository: the key is ABSENT, never a null or an empty id.
        for repository_id in [None, Some("")] {
            let input = input_json(
                &create_project_input("U_owner", "Launch", repository_id).expect("valid"),
            );
            assert_keys(&input["variables"]["input"], &["ownerId", "title"]);
        }
        for title in ["", "   "] {
            assert!(matches!(
                create_project_input("U_owner", title, None),
                Err(AppError::InvalidArgument(ref m)) if m == "Give the project a title"
            ));
        }
    }

    #[test]
    fn update_sends_only_the_present_fields() {
        let input = |patch: ProjectPatch| {
            input_json(&update_project_input("PVT_one", patch).expect("valid patch"))
        };
        let closed = input(ProjectPatch {
            closed: Some(true),
            ..Default::default()
        });
        assert_eq!(
            closed["variables"],
            serde_json::json!({"input":{"projectId":"PVT_one","closed":true}})
        );
        let details = input(ProjectPatch {
            title: Some(" Renamed ".into()),
            short_description: Some("  Ship it  ".into()),
            closed: None,
        });
        assert_eq!(
            details["variables"],
            serde_json::json!({"input":{"projectId":"PVT_one","title":"Renamed","shortDescription":"Ship it"}})
        );
        assert_keys(
            &details["variables"]["input"],
            &["projectId", "title", "shortDescription"],
        );
        assert!(details["query"].as_str().unwrap().starts_with(
            "mutation($input:UpdateProjectV2Input!){ updateProjectV2(input:$input){ projectV2{ "
        ));
        // The frontend's patch deserializes with missing keys as absent.
        let patch: ProjectPatch = serde_json::from_str(r#"{"closed":false}"#).expect("parses");
        assert_keys(&serde_json::to_value(&patch).unwrap(), &["closed"]);
    }

    #[test]
    fn an_empty_or_blank_titled_update_is_refused() {
        assert!(matches!(
            update_project_input("PVT_one", ProjectPatch::default()),
            Err(AppError::InvalidArgument(ref m)) if m == "Nothing to change on the project"
        ));
        assert!(matches!(
            update_project_input(
                "PVT_one",
                ProjectPatch {
                    title: Some("  ".into()),
                    ..Default::default()
                }
            ),
            Err(AppError::InvalidArgument(_))
        ));
    }

    #[test]
    fn a_cleared_description_refuses_the_whole_update() {
        // GitHub keeps the old text for an emptied description ("", null, and " "
        // probed 2026-09-26), so refusing beats a write that pretends to clear.
        for description in ["", "   "] {
            let alone = ProjectPatch {
                short_description: Some(description.into()),
                ..Default::default()
            };
            let mixed = ProjectPatch {
                title: Some("Renamed".into()),
                short_description: Some(description.into()),
                closed: None,
            };
            for patch in [alone, mixed] {
                assert!(matches!(
                    update_project_input("PVT_one", patch),
                    Err(AppError::InvalidArgument(ref m))
                        if m == "GitHub can't clear a project description"
                ));
            }
        }
    }

    /// A timed-out project create keeps its released line 1, now as a timeout.
    #[test]
    fn a_timed_out_create_says_it_may_have_landed() {
        let e = timed_out_write(
            AppError::Timeout(120),
            "GitHub",
            LandedWrite::Created("project"),
        );
        let AppError::WriteTimedOut(message) = e else {
            panic!("expected the WriteTimedOut variant");
        };
        assert!(message.starts_with(
            "GitHub didn't answer in time, so the project may still have been created. Check for it before trying again.\n"
        ));
        // Anything else is the write's own failure, and keeps its own words.
        assert!(matches!(
            timed_out_write(AppError::Gh("denied".into()), "GitHub", LandedWrite::Created("project")),
            AppError::Gh(ref m) if m == "denied"
        ));
    }

    /// `text` (one fn, as `Scan::body` reads it) with its first `timed_out_write` callee's
    /// name respelled `to`, found by node so a quoted or commented spelling never takes it.
    fn respell_first_map(text: &str, to: &str) -> String {
        let name = "timed_out_write";
        let at = Scan::body("map", text)
            .paths(name)
            .filter(|p| p.is_callee())
            .iter()
            .map(|p| p.at().end - name.len())
            .min()
            .expect("a `timed_out_write` call");
        format!("{}{to}{}", &text[..at], &text[at + name.len()..])
    }

    /// Every Projects write helper maps a timeout before its scope hint, and each call site
    /// names its landed write; the read runner `request` keeps a bare timeout. Each control
    /// must flip its own clause.
    #[test]
    fn projects_writes_hedge_their_timeout() {
        let sources = [
            ("project.rs", include_str!("project.rs")),
            ("project_views.rs", include_str!("project_views.rs")),
            (
                "project_item_edits.rs",
                include_str!("project_item_edits.rs"),
            ),
            (
                "project_status_updates.rs",
                include_str!("project_status_updates.rs"),
            ),
            ("project_fields.rs", include_str!("project_fields.rs")),
        ];
        let src = |file: &str| sources.iter().find(|(f, _)| *f == file).unwrap().1;
        let scan = |file: &str, name: &str| Scan::of_fn(&format!("github/{file}"), src(file), name);
        // A control must change the text and fail exactly its named clause, so it cannot
        // flip for an unrelated reason.
        let flips = |f: &dyn Fn(&Scan) -> Result<(), String>,
                     scan: &Scan,
                     mutant: &str,
                     what: &str,
                     clause: &str| {
            let label = scan.label();
            assert_ne!(mutant, open_text(scan), "{label}: {what}");
            let got =
                f(&Scan::body(label, mutant)).expect_err(&format!("{label}: {what} must flip"));
            assert_eq!(got, clause, "{label}: {what}");
        };
        let holds = |f: &dyn Fn(&Scan) -> Result<(), String>, s: &Scan| {
            if let Err(clause) = f(s) {
                panic!("{}: {clause}", s.label());
            }
        };
        let hedge = "timed_out_write(e, \"GitHub\", landed)";
        // A string spelling the markers (and `extra`) satisfies, counts toward and moves
        // nothing. The decoy offers each marker as a raw string literal's value, so the source
        // spells each marker verbatim, as a text search reads it.
        let decoy = |extra: &str| {
            let markers = "timed_out_write(e) project_write(x) write_request(x) write(&x) created_from_reply(&reply, x)";
            let text = format!("{markers} {extra}");
            let decoy = format!("let _ = r#\"{text}\"#");
            assert!(decoy.contains(&text), "the decoy spells `{text}` verbatim");
            decoy
        };
        let unhedged = |s: &Scan| -> Result<(), String> {
            if !s.reach("timed_out_write").is_empty() {
                return Err("no hedge".into());
            }
            Ok(())
        };
        // (file, fn, the scope map the hedge is the one argument of, or `None` for the
        // run's own `map_err`; the hedge's path; its landed write)
        let maps = [
            (
                "project.rs",
                "project_reply",
                Some("project_scope_error"),
                "timed_out_write",
                "landed",
            ),
            (
                "project.rs",
                "gh_edit_item_projects",
                Some("project_scope_error"),
                "timed_out_write",
                "LandedWrite::Changed",
            ),
            (
                "project_item_edits.rs",
                "write_reply",
                Some("item_edits_scope_error"),
                "timed_out_write",
                "landed",
            ),
            (
                "project_item_edits.rs",
                "bulk_response",
                None,
                "timed_out_write",
                "LandedWrite::Changed",
            ),
            (
                "project_status_updates.rs",
                "write_reply",
                Some("write_scope_error"),
                "timed_out_write",
                "landed",
            ),
            (
                "project_fields.rs",
                "gh_set_item_field_values",
                Some("map_field_write_error"),
                "crate::forge::timed_out_write",
                "landed",
            ),
        ];
        for (file, name, wrapper, path, landed) in maps {
            let hedged = |s: &Scan| -> Result<(), String> {
                let hedges = s.reach("timed_out_write");
                let Some(h) = hedges.first().filter(|_| hedges.len() == 1) else {
                    return Err("one hedge".into());
                };
                if h.kind() != Kind::Call
                    || h.path() != path
                    || !h.args_are(&["e", "\"GitHub\"", landed])
                {
                    return Err("hedge shape".into());
                }
                // A one-argument `map_err` read by token shape panics on its receiver read (none
                // today), failing closed.
                let wrapped = match wrapper {
                    Some(wrapper) => s
                        .calls(wrapper)
                        .iter()
                        .any(|c| c.args().len() == 1 && c.arg(0).is_some_and(|a| a.at() == h.at())),
                    None => s.methods("map_err").iter().any(|m| {
                        m.args().len() == 1
                            && m.receiver().is_some_and(|r| r.is("output"))
                            && m.arg(0).is_some_and(|c| {
                                c.text().starts_with("| e |")
                                    && c.body().is_some_and(|b| b.at() == h.at())
                            })
                            && m.chain_names().first().map(String::as_str) == Some("?")
                    }),
                };
                if !wrapped {
                    return Err("wrapped".into());
                }
                Ok(())
            };
            let scan = scan(file, name);
            holds(&hedged, &scan);
            let body = open_text(&scan);
            let renamed = respell_first_map(&body, "passthrough");
            flips(&hedged, &scan, &renamed, "an unhedged run", "one hedge");
            let twice = appended(scan.label(), &body, hedge);
            flips(&hedged, &scan, &twice, "a second hedge", "one hedge");
            let decoyed = appended(scan.label(), &body, &decoy(""));
            assert_eq!(
                hedged(&Scan::body(scan.label(), &decoyed)),
                Ok(()),
                "{}: a decoy literal must not flip",
                scan.label()
            );
            let method = body.replacen(&format!("{path}(e,"), "e.timed_out_write(e,", 1);
            flips(&hedged, &scan, &method, "a hedge method", "hedge shape");
            let posted = body.replacen(&format!(", {landed})"), ", LandedWrite::Posted)", 1);
            flips(
                &hedged,
                &scan,
                &posted,
                "another landed write",
                "hedge shape",
            );
            let unwrapped = match wrapper {
                Some(wrapper) => body.replacen(&format!("{wrapper}("), "other_wrap(", 1),
                None => body.replacen("output.map_err(", "outcome.map_err(", 1),
            };
            flips(&hedged, &scan, &unwrapped, "a hedge off its map", "wrapped");
            let requalified = match path {
                "timed_out_write" => respell_first_map(&body, "crate::forge::timed_out_write"),
                _ => body.replacen(&format!("{path}("), "timed_out_write(", 1),
            };
            flips(
                &hedged,
                &scan,
                &requalified,
                "another hedge path",
                "hedge shape",
            );
            let offs = match wrapper {
                Some(wrapper) => vec![
                    (
                        body.replacen(&format!(", {landed}))"), &format!(", {landed}), x)"), 1),
                        "a second scope-map argument",
                    ),
                    (
                        body.replacen(&format!("{wrapper}("), &format!("{wrapper}(drop("), 1)
                            .replacen(&format!(", {landed}))"), &format!(", {landed})))"), 1),
                        "a hedge nested deeper in the scope map",
                    ),
                ],
                None => vec![
                    (
                        body.replacen(
                            &format!("|e| {path}(e, \"GitHub\", {landed}))?"),
                            &format!("|e| {{ let x = {path}(e, \"GitHub\", {landed}); x }})?"),
                            1,
                        ),
                        "a hedge off the closure's body",
                    ),
                    (
                        body.replacen(&format!("|e| {path}("), &format!("|err| {path}("), 1),
                        "a map closure of another parameter",
                    ),
                    (
                        body.replacen(&format!("|e| {path}("), &format!("move |e| {path}("), 1),
                        "a `move` map closure",
                    ),
                    (
                        body.replacen(&format!("{landed}))?;"), &format!("{landed}));"), 1),
                        "an un-unwrapped map",
                    ),
                    (
                        body.replacen(&format!("{landed}))?"), &format!("{landed}), x)?"), 1),
                        "a second map_err argument",
                    ),
                ],
            };
            for (mutant, what) in offs {
                flips(&hedged, &scan, &mutant, what, "wrapped");
            }
        }
        let request = scan("project_item_edits.rs", "request");
        holds(&unhedged, &request);
        let body = open_text(&request);
        let twice = appended(request.label(), &body, hedge);
        flips(&unhedged, &request, &twice, "a hedged read", "no hedge");
        let method = appended(request.label(), &body, "x.timed_out_write(e)");
        flips(&unhedged, &request, &method, "a hedge method", "no hedge");
        let decoyed = appended(request.label(), &body, &decoy(""));
        assert_eq!(
            unhedged(&Scan::body(request.label(), &decoyed)),
            Ok(()),
            "{}: a decoy literal must not flip",
            request.label()
        );
        // The parsing helpers carry the map only through their `*_reply` sibling.
        for (file, name, reply) in [
            ("project.rs", "project_write", "project_reply"),
            ("project_item_edits.rs", "write_request", "write_reply"),
            ("project_status_updates.rs", "write", "write_reply"),
        ] {
            let through = |s: &Scan| -> Result<(), String> {
                if s.calls(reply).is_empty() {
                    return Err("reply call".into());
                }
                unhedged(s)
            };
            let scan = scan(file, name);
            holds(&through, &scan);
            let body = open_text(&scan);
            let renamed = body.replacen(&format!("{reply}("), "other_reply(", 1);
            flips(&through, &scan, &renamed, "a renamed reply", "reply call");
            let decoyed = appended(scan.label(), &renamed, &decoy(&format!("{reply}(x)")));
            flips(
                &through,
                &scan,
                &decoyed,
                "a decoy beside a renamed reply",
                "reply call",
            );
            flips(
                &through,
                &scan,
                &appended(scan.label(), &body, hedge),
                "a hedged parse",
                "no hedge",
            );
        }
        // Each write call site names its landed write.
        let calls = [
            (
                "project.rs",
                "gh_create_project",
                "LandedWrite::Created(\"project\")",
            ),
            (
                "project.rs",
                "gh_update_project",
                "LandedWrite::Saved(\"project\")",
            ),
            ("project.rs", "gh_delete_project", "LandedWrite::Changed"),
            (
                "project_views.rs",
                "write_view_update",
                "LandedWrite::Saved(\"view\")",
            ),
            (
                "project_views.rs",
                "gh_create_view",
                "LandedWrite::Created(\"view\")",
            ),
            ("project_views.rs", "gh_delete_view", "LandedWrite::Changed"),
            (
                "project_views.rs",
                "gh_duplicate_view",
                "LandedWrite::Created(\"copy\")",
            ),
            (
                "project_item_edits.rs",
                "gh_add_draft_item",
                "LandedWrite::Created(\"draft\")",
            ),
            (
                "project_item_edits.rs",
                "gh_add_board_item",
                "LandedWrite::Created(\"project item\")",
            ),
            (
                "project_item_edits.rs",
                "gh_update_draft_item",
                "LandedWrite::Saved(\"draft\")",
            ),
            (
                "project_item_edits.rs",
                "update_draft_fields",
                "LandedWrite::Saved(\"draft\")",
            ),
            (
                "project_item_edits.rs",
                "gh_convert_draft_item",
                "LandedWrite::Changed",
            ),
            (
                "project_item_edits.rs",
                "archive_request",
                "LandedWrite::Changed",
            ),
            (
                "project_item_edits.rs",
                "gh_unarchive_board_item",
                "LandedWrite::Changed",
            ),
            (
                "project_item_edits.rs",
                "gh_remove_board_item",
                "LandedWrite::Changed",
            ),
            (
                "project_item_edits.rs",
                "gh_set_item_position",
                "LandedWrite::Changed",
            ),
            (
                "project_item_edits.rs",
                "gh_add_issue_to_projects",
                "LandedWrite::Created(\"project item\")",
            ),
            (
                "project_status_updates.rs",
                "gh_create_project_status_update",
                "LandedWrite::Created(\"status update\")",
            ),
            (
                "project_status_updates.rs",
                "gh_update_project_status_update",
                "LandedWrite::Saved(\"status update\")",
            ),
            (
                "project_status_updates.rs",
                "gh_delete_project_status_update",
                "LandedWrite::Changed",
            ),
        ];
        for (file, name, landed) in calls {
            // The variant by the name rule, whole segments, so a qualified spelling counts: a
            // unit variant is any node of its path, a tuple variant a call of its callee path
            // with its one argument.
            let (variant, arg) = match landed.split_once('(') {
                Some((callee, rest)) => (
                    callee,
                    Some(
                        rest.strip_suffix(')')
                            .unwrap_or_else(|| panic!("{landed}: a tuple row ends in `)`")),
                    ),
                ),
                None => (landed, None),
            };
            let names = |s: &Scan| -> Result<(), String> {
                let named = s.nodes().iter().any(|n| match arg {
                    Some(arg) => {
                        n.kind() == Kind::Call && n.is_named(variant) && n.args_are(&[arg])
                    }
                    None => n.is_named(variant),
                });
                if !named {
                    return Err("landed write".into());
                }
                Ok(())
            };
            let scan = scan(file, name);
            holds(&names, &scan);
            let body = open_text(&scan);
            let posted = body.replace(landed, "LandedWrite::Posted");
            flips(
                &names,
                &scan,
                &posted,
                "another landed write",
                "landed write",
            );
            let decoyed = appended(scan.label(), &posted, &decoy(landed));
            assert!(
                !posted.contains(landed) && decoyed.contains(landed),
                "{}: a text search finds `{landed}` in the decoy alone",
                scan.label()
            );
            flips(
                &names,
                &scan,
                &decoyed,
                "a decoy beside another landed write",
                "landed write",
            );
            let longer = body.replace(landed, &format!("Other{landed}"));
            flips(&names, &scan, &longer, "a prefixed variant", "landed write");
            let suffixed =
                body.replace(landed, &landed.replacen(variant, &format!("{variant}X"), 1));
            flips(
                &names,
                &scan,
                &suffixed,
                "a suffixed variant",
                "landed write",
            );
            if arg.is_some() {
                let other = body.replace(landed, &format!("{variant}(\"other\")"));
                flips(&names, &scan, &other, "another noun", "landed write");
                let macro_spelled = body.replace(landed, &landed.replacen('(', "!(", 1));
                flips(
                    &names,
                    &scan,
                    &macro_spelled,
                    "a macro spelling",
                    "landed write",
                );
            }
            let qualified = body.replace(landed, &format!("forge::{landed}"));
            assert_ne!(qualified, body, "{}: a qualified variant", scan.label());
            assert_eq!(
                names(&Scan::body(scan.label(), &qualified)),
                Ok(()),
                "{}: a qualified variant must hold",
                scan.label()
            );
        }
        // Every former `.map_err(item_edits_scope_error)` write moved onto the wrapper.
        let edits = src("project_item_edits.rs")
            .split("\nmod tests {")
            .next()
            .unwrap();
        assert_eq!(
            edits.matches("write_request(").count() + edits.matches("write_reply(").count(),
            13
        );
        assert_eq!(edits.matches(".map_err(item_edits_scope_error)").count(), 0);
        // The seven creates read their accepted reply through `created_from_reply`.
        for (file, name, noun) in [
            ("project.rs", "gh_create_project", "\"project\""),
            ("project_views.rs", "gh_create_view", "\"view\""),
            ("project_views.rs", "gh_duplicate_view", "\"copy\""),
            ("project_item_edits.rs", "gh_add_draft_item", "\"draft\""),
            (
                "project_item_edits.rs",
                "gh_add_board_item",
                "\"project item\"",
            ),
            (
                "project_item_edits.rs",
                "gh_add_issue_to_projects",
                "\"project item\"",
            ),
            (
                "project_status_updates.rs",
                "gh_create_project_status_update",
                "\"status update\"",
            ),
        ] {
            let reads = |s: &Scan| -> Result<(), String> {
                let read = s.calls("created_from_reply").iter().any(|c| {
                    c.arg(0).is_some_and(|a| a.is("&reply")) && c.arg(1).is_some_and(|a| a.is(noun))
                });
                if !read {
                    return Err("reads the reply".into());
                }
                // The create parses nothing itself: no write helper that parses its reply, and
                // no call or method named `*write` handed a borrowed (`&`-led) first argument.
                let parsed = !s.reach("project_write").is_empty()
                    || !s.reach("write_request").is_empty()
                    || s.reach("write")
                        .iter()
                        .any(|c| c.arg(0).is_some_and(|a| a.text().starts_with('&')));
                if parsed {
                    return Err("no parsed write".into());
                }
                Ok(())
            };
            let scan = scan(file, name);
            holds(&reads, &scan);
            let body = open_text(&scan);
            let noun_at = scan
                .calls("created_from_reply")
                .first()
                .and_then(|c| c.arg(1))
                .map(|a| a.at())
                .unwrap_or_else(|| panic!("{}: no reply noun", scan.label()));
            let other = format!(
                "{}\"other\"{}",
                &body[..noun_at.start],
                &body[noun_at.end..]
            );
            flips(&reads, &scan, &other, "another noun", "reads the reply");
            let unread = body.replacen("created_from_reply(&reply", "created_from_reply(&other", 1);
            flips(&reads, &scan, &unread, "another reply", "reads the reply");
            // A `write` whose first argument is not `&`-led parses nothing.
            assert_eq!(
                reads(&Scan::body(
                    scan.label(),
                    &appended(scan.label(), &body, "x.write(y)")
                )),
                Ok(()),
                "{}: a plain write must hold",
                scan.label()
            );
            for stmt in [
                "write_request(a, b, c, d)",
                "project_write(a, b, c, d)",
                "x.rewrite(&reply)",
            ] {
                flips(
                    &reads,
                    &scan,
                    &appended(scan.label(), &body, stmt),
                    stmt,
                    "no parsed write",
                );
            }
            if name == "gh_create_project" {
                let decoyed = appended(scan.label(), &body, &decoy(""));
                assert_eq!(
                    reads(&Scan::body(scan.label(), &decoyed)),
                    Ok(()),
                    "{}: a decoy literal must not flip",
                    scan.label()
                );
                let unread = body.replacen("created_from_reply(", "other_reply(", 1);
                let decoyed = appended(
                    scan.label(),
                    &unread,
                    &decoy(&format!("created_from_reply(&reply, {noun})")),
                );
                flips(
                    &reads,
                    &scan,
                    &decoyed,
                    "a decoy beside an unread reply",
                    "reads the reply",
                );
            }
        }
    }

    /// A Projects create's reply: valid is read; not JSON, empty, or JSON without the
    /// item is the hedge; a GraphQL `errors` reply keeps the reader's own error.
    #[test]
    fn projects_create_replies_hedge_an_accepted_unreadable_reply() {
        let read =
            |value: &Value| response_project(value, CREATE_PROJECT_POINTER, "the new project");
        let hedge = crate::forge::created_reply_unreadable(Provider::GitHub, "project", false);
        let valid = r#"{"data":{"createProjectV2":{"projectV2":{"id":"PVT_1","title":"T","number":3,"closed":false,"viewerCanUpdate":true}}}}"#;
        assert_eq!(
            created_from_reply(valid, "project", read).unwrap().id,
            "PVT_1"
        );
        for reply in [
            "",
            "  ",
            "{}",
            "null",
            "<html><body>Sign in</body></html>",
            r#"{"data":{"createProjectV2":"#,
            r#"{"data":{"createProjectV2":null}}"#,
        ] {
            let e = created_from_reply(reply, "project", read)
                .err()
                .expect(reply);
            assert!(matches!(e, AppError::Gh(_)), "{e:?}");
            assert_eq!(e.to_string(), hedge.to_string(), "{reply}");
        }
        let refused = r#"{"errors":[{"message":"x"}]}"#;
        let e = created_from_reply(refused, "project", read)
            .err()
            .expect(refused);
        assert_eq!(
            e.to_string(),
            read(&serde_json::from_str(refused).unwrap())
                .err()
                .expect(refused)
                .to_string()
        );
        assert!(!e.to_string().contains("may already exist"));
        // An empty `errors` list is no refusal.
        let e = created_from_reply(r#"{"errors":[]}"#, "project", read)
            .err()
            .expect("no refusal");
        assert_eq!(e.to_string(), hedge.to_string());
        // A create that reads nothing (the membership add) hedges only a non-JSON reply.
        let nothing = |_: &Value| -> AppResult<()> { Ok(()) };
        for reply in ["", "{}", r#"{"errors":[{"message":"x"}]}"#] {
            assert!(
                created_from_reply(reply, "project item", nothing).is_ok(),
                "{reply}"
            );
        }
        for reply in ["<html>", r#"{"data":"#] {
            let e = created_from_reply(reply, "project item", nothing).unwrap_err();
            assert!(e
                .to_string()
                .contains("so the project item may already exist"));
        }
    }

    #[test]
    fn delete_addresses_the_project_by_variable() {
        let input = input_json(&delete_project_input("PVT_\"x"));
        assert_eq!(
            input["variables"],
            serde_json::json!({"input":{"projectId":"PVT_\"x"}})
        );
        assert!(!input["query"].as_str().unwrap().contains("PVT_"));
    }

    #[test]
    fn mutation_answers_parse_or_fail_closed() {
        let value = serde_json::json!({"data":{"createProjectV2":{"projectV2":{
            "id":"PVT_new","title":"Launch","number":14,"closed":false,"viewerCanUpdate":true
        }}}});
        let project = response_project(&value, CREATE_PROJECT_POINTER, "x").expect("parses");
        assert_eq!(project.id, "PVT_new");
        assert_eq!(project.number, 14);
        for value in [
            serde_json::json!({"data":{"createProjectV2":{"projectV2":null}}}),
            serde_json::json!({"data":{"createProjectV2":{"projectV2":{"title":"no id"}}}}),
            serde_json::json!({"data":null}),
        ] {
            assert!(response_project(&value, CREATE_PROJECT_POINTER, "x").is_err());
        }
    }
}
