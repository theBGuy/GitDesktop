//! Project-global board items, ordered by position and paged in bounded batches.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::forge::session::{classify_gh_failure, GhFailure};
use crate::github::project_fields::{field_value_selection, parse_field_value, ProjectFieldValue};
use crate::github::project_item_edits::{graphql_input, GRAPHQL_INPUT_ARGS};
use crate::github::runner::{
    map_scope_error, run_gh_input, run_gh_input_raw, GhOutput, GH_NETWORK_TIMEOUT,
    PROJECT_READ_SCOPE,
};
use crate::github::{gh_failure_reason, gh_unreadable};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardItems {
    pub items: Vec<BoardItem>,
    pub total_count: u64,
    /// True when paging stopped with more remaining (page cap hit).
    pub truncated: bool,
    /// Cursor to continue from when `truncated`; null otherwise.
    pub end_cursor: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardItem {
    pub item_id: String,
    pub added_at: String,
    pub is_archived: bool,
    pub content: BoardItemContent,
    pub field_values: Vec<ProjectFieldValue>,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum BoardItemContent {
    Issue {
        id: String,
        number: u64,
        title: String,
        state: String,
        state_reason: Option<String>,
        repo_name_with_owner: String,
        assignees: Vec<AssigneeRef>,
        created_at: String,
        updated_at: String,
        /// Whether the viewer may set this issue's org issue fields; false when
        /// GitHub named no verdict.
        viewer_can_set_fields: bool,
    },
    PullRequest {
        id: String,
        number: u64,
        title: String,
        state: String,
        is_draft: bool,
        repo_name_with_owner: String,
        assignees: Vec<AssigneeRef>,
        created_at: String,
        updated_at: String,
    },
    Draft {
        id: String,
        title: String,
        body: String,
        assignees: Vec<AssigneeRef>,
        created_at: String,
        updated_at: String,
    },
    /// A REDACTED item or content the parser could not read.
    Redacted {},
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssigneeRef {
    pub login: String,
    pub avatar_url: String,
}

const ITEMS_SCOPE_HINT: &str =
    "GitHub project items need the read:project (or project) scope. Run:  gh auth refresh -s project";
const ITEMS_POINTER: &str = "/data/node/items";
const PAGE_CAP: usize = 5;
/// Items one page request asks for when the caller's limit leaves room for a full page.
pub(crate) const ITEMS_PAGE_SIZE: usize = 100;
/// The most items one load returns: the page cap times a full page.
pub(crate) const ITEMS_MAX: usize = PAGE_CAP * ITEMS_PAGE_SIZE;

pub(crate) const DRAFT_CONTENT_SELECTION: &str =
    "id title body createdAt updatedAt assignees(first:20){ nodes{ login avatarUrl } }";

pub(crate) fn board_item_selection(rich: bool) -> String {
    let values = field_value_selection(rich);
    format!(
        "id createdAt isArchived type content{{ __typename \
         ... on Issue {{ id number title state stateReason createdAt updatedAt viewerCanSetFields \
           repository{{ nameWithOwner }} assignees(first:8){{ nodes{{ login avatarUrl }} }} }} \
         ... on PullRequest {{ id number title state isDraft createdAt updatedAt \
           repository{{ nameWithOwner }} assignees(first:8){{ nodes{{ login avatarUrl }} }} }} \
         ... on DraftIssue {{ {DRAFT_CONTENT_SELECTION} }} }} \
         fieldValues(first:50){{ nodes{{ {values} }} }}"
    )
}

#[cfg(test)]
fn project_items_query(include_archived: bool, rich: bool) -> String {
    project_items_query_sized(include_archived, rich, ITEMS_PAGE_SIZE)
}

/// `page_size` is a clamped count, never caller text, so the document stays a literal.
fn project_items_query_sized(include_archived: bool, rich: bool, page_size: usize) -> String {
    let item = board_item_selection(rich);
    let archived_states = if include_archived {
        "archivedStates:[ARCHIVED, NOT_ARCHIVED], "
    } else {
        ""
    };
    format!(
        "query($id:ID!,$after:String,$q:String){{ node(id:$id){{ ... on ProjectV2 {{ \
         items({archived_states}first:{page_size}, after:$after, orderBy:{{field:POSITION,direction:ASC}}, query:$q){{ \
         totalCount pageInfo{{ hasNextPage endCursor }} \
         nodes{{ {item} }} }} }} }} }}"
    )
}

#[cfg(test)]
fn build_items_input(
    project_id: &str,
    after: Option<&str>,
    query: Option<&str>,
    include_archived: Option<bool>,
    rich: Option<bool>,
) -> String {
    build_items_input_sized(
        project_id,
        after,
        query,
        include_archived,
        rich,
        ITEMS_PAGE_SIZE,
    )
}

/// The page request's stdin body: the board filter is user text of any length, so it
/// rides `GRAPHQL_INPUT_ARGS` like the other project writes. An absent cursor or
/// filter is omitted, never sent as null.
fn build_items_input_sized(
    project_id: &str,
    after: Option<&str>,
    query: Option<&str>,
    include_archived: Option<bool>,
    rich: Option<bool>,
    page_size: usize,
) -> String {
    let mut variables = json!({"id": project_id});
    for (key, value) in [("after", after), ("q", query)] {
        if let Some(value) = value {
            variables[key] = json!(value);
        }
    }
    graphql_input(
        &project_items_query_sized(
            include_archived.unwrap_or(false),
            rich.unwrap_or(false),
            page_size,
        ),
        variables,
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemsPage {
    total_count: u64,
    page_info: PageInfo,
    nodes: Option<Vec<Option<Value>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageInfo {
    has_next_page: bool,
    end_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemResponse {
    id: String,
    created_at: Option<String>,
    is_archived: bool,
    #[serde(rename = "type")]
    item_type: String,
    content: Option<Value>,
    field_values: Option<FieldValuesResponse>,
}

#[derive(Deserialize)]
struct FieldValuesResponse {
    nodes: Option<Vec<Option<Value>>>,
}

#[derive(Deserialize)]
#[serde(tag = "__typename", rename_all_fields = "camelCase")]
enum ContentResponse {
    Issue {
        id: String,
        number: u64,
        title: String,
        state: String,
        state_reason: Option<String>,
        repository: RepositoryRef,
        assignees: Option<AssigneesResponse>,
        created_at: Option<String>,
        updated_at: Option<String>,
        // Nullable on GitHub's side: a plain bool fails on null, which would redact
        // the whole card.
        viewer_can_set_fields: Option<bool>,
    },
    PullRequest {
        id: String,
        number: u64,
        title: String,
        state: String,
        is_draft: bool,
        repository: RepositoryRef,
        assignees: Option<AssigneesResponse>,
        created_at: Option<String>,
        updated_at: Option<String>,
    },
    DraftIssue {
        id: String,
        title: String,
        body: Option<String>,
        assignees: Option<AssigneesResponse>,
        created_at: Option<String>,
        updated_at: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepositoryRef {
    name_with_owner: String,
}

#[derive(Deserialize)]
struct AssigneesResponse {
    nodes: Option<Vec<Option<AssigneeRef>>>,
}

fn assignee_refs(response: Option<AssigneesResponse>) -> Vec<AssigneeRef> {
    response
        .and_then(|response| response.nodes)
        .into_iter()
        .flatten()
        .flatten()
        .collect()
}

fn unreadable(detail: impl ToString) -> AppError {
    gh_unreadable("the project items", detail.to_string())
}

pub(crate) fn parse_content(item_type: &str, content: Option<Value>) -> BoardItemContent {
    let Some(content) = content else {
        return BoardItemContent::Redacted {};
    };
    if !matches!(
        (item_type, content["__typename"].as_str()),
        ("ISSUE", Some("Issue"))
            | ("PULL_REQUEST", Some("PullRequest"))
            | ("DRAFT_ISSUE", Some("DraftIssue"))
    ) {
        return BoardItemContent::Redacted {};
    }
    let Ok(content) = serde_json::from_value::<ContentResponse>(content) else {
        return BoardItemContent::Redacted {};
    };
    match content {
        ContentResponse::Issue {
            id,
            number,
            title,
            state,
            state_reason,
            repository,
            assignees,
            created_at,
            updated_at,
            viewer_can_set_fields,
        } => BoardItemContent::Issue {
            id,
            number,
            title,
            state,
            state_reason,
            repo_name_with_owner: repository.name_with_owner,
            assignees: assignee_refs(assignees),
            created_at: created_at.unwrap_or_default(),
            updated_at: updated_at.unwrap_or_default(),
            viewer_can_set_fields: viewer_can_set_fields.unwrap_or(false),
        },
        ContentResponse::PullRequest {
            id,
            number,
            title,
            state,
            is_draft,
            repository,
            assignees,
            created_at,
            updated_at,
        } => BoardItemContent::PullRequest {
            id,
            number,
            title,
            state,
            is_draft,
            repo_name_with_owner: repository.name_with_owner,
            assignees: assignee_refs(assignees),
            created_at: created_at.unwrap_or_default(),
            updated_at: updated_at.unwrap_or_default(),
        },
        ContentResponse::DraftIssue {
            id,
            title,
            body,
            assignees,
            created_at,
            updated_at,
        } => BoardItemContent::Draft {
            id,
            title,
            body: body.unwrap_or_default(),
            assignees: assignee_refs(assignees),
            created_at: created_at.unwrap_or_default(),
            updated_at: updated_at.unwrap_or_default(),
        },
    }
}

/// The built-in Title value duplicates the item content's title, so value readers drop it.
pub(crate) fn is_title_value(value: &Value) -> bool {
    value["field"]["dataType"] == "TITLE"
}

pub(crate) fn parse_board_item(value: Value) -> Result<BoardItem, String> {
    let node: ItemResponse = serde_json::from_value(value).map_err(|e| e.to_string())?;
    if node.id.trim().is_empty() {
        return Err("missing project item id".into());
    }
    Ok(BoardItem {
        item_id: node.id,
        added_at: node.created_at.unwrap_or_default(),
        is_archived: node.is_archived,
        content: parse_content(&node.item_type, node.content),
        field_values: node
            .field_values
            .and_then(|values| values.nodes)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|value| !is_title_value(value))
            .map(|value| parse_field_value(&value))
            .collect(),
    })
}

fn parse_page(output: &str) -> AppResult<BoardItems> {
    let mut value: Value = serde_json::from_str(output).map_err(unreadable)?;
    let connection = value
        .pointer_mut(ITEMS_POINTER)
        .ok_or_else(|| unreadable("missing project items connection"))?
        .take();
    let page: ItemsPage = serde_json::from_value(connection).map_err(unreadable)?;
    // A continuation without a cursor would refetch page one and duplicate cards.
    if page.page_info.has_next_page && page.page_info.end_cursor.is_none() {
        return Err(unreadable("missing cursor for the next project items page"));
    }
    let items = page
        .nodes
        .into_iter()
        .flatten()
        .flatten()
        .map(|node| parse_board_item(node).map_err(unreadable))
        .collect::<AppResult<Vec<_>>>()?;
    Ok(BoardItems {
        items,
        total_count: page.total_count,
        truncated: page.page_info.has_next_page,
        end_cursor: if page.page_info.has_next_page {
            page.page_info.end_cursor
        } else {
            None
        },
    })
}

async fn load_items<F, Fut>(
    project_id: &str,
    after: Option<String>,
    query: Option<&str>,
    include_archived: Option<bool>,
    rich: Option<bool>,
    fetch: F,
) -> AppResult<BoardItems>
where
    F: FnMut(&'static [&'static str], String) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    load_items_limited(
        project_id,
        after,
        query,
        include_archived,
        rich,
        ITEMS_MAX,
        fetch,
    )
    .await
}

/// Pages until `limit` items arrived, a page reports no more, or `PAGE_CAP` pages ran.
/// Each page asks only for what the limit still allows, so the last page's cursor
/// continues right after the last returned item.
async fn load_items_limited<F, Fut>(
    project_id: &str,
    mut after: Option<String>,
    query: Option<&str>,
    include_archived: Option<bool>,
    rich: Option<bool>,
    limit: usize,
    mut fetch: F,
) -> AppResult<BoardItems>
where
    F: FnMut(&'static [&'static str], String) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let mut board = BoardItems {
        items: Vec::new(),
        total_count: 0,
        truncated: false,
        end_cursor: None,
    };
    for _ in 0..PAGE_CAP {
        let page_size = ITEMS_PAGE_SIZE.min(limit.saturating_sub(board.items.len()));
        let input = build_items_input_sized(
            project_id,
            after.as_deref(),
            query,
            include_archived,
            rich,
            page_size,
        );
        let output = fetch(&GRAPHQL_INPUT_ARGS, input)
            .await
            .map_err(|e| map_scope_error(e, PROJECT_READ_SCOPE, ITEMS_SCOPE_HINT))?;
        let page = parse_page(&output)?;
        board.items.extend(page.items);
        board.total_count = page.total_count;
        board.truncated = page.truncated;
        board.end_cursor = page.end_cursor;
        if !board.truncated || board.items.len() >= limit {
            break;
        }
        after.clone_from(&board.end_cursor);
    }
    Ok(board)
}

#[tauri::command]
pub async fn gh_project_items(
    repo_path: String,
    project_id: String,
    after: Option<String>,
    query: Option<String>,
    include_archived: Option<bool>,
    rich: Option<bool>,
) -> AppResult<BoardItems> {
    let repo_path = &repo_path;
    load_items(
        &project_id,
        after,
        query.as_deref(),
        include_archived,
        rich,
        |args, input| async move {
            let out = run_gh_input(Some(repo_path), args, &input, GH_NETWORK_TIMEOUT).await?;
            Ok(out.stdout_lossy())
        },
    )
    .await
}

/// The board read for callers that want at most `limit` items (the MCP tools); not an
/// IPC command. `limit` is clamped into `1..=ITEMS_MAX` here as well as by callers.
pub(crate) async fn gh_project_items_limited(
    repo_path: String,
    project_id: String,
    after: Option<String>,
    query: Option<String>,
    include_archived: Option<bool>,
    rich: Option<bool>,
    limit: usize,
) -> AppResult<BoardItems> {
    let repo_path = &repo_path;
    load_items_limited(
        &project_id,
        after,
        query.as_deref(),
        include_archived,
        rich,
        limit.clamp(1, ITEMS_MAX),
        |args, input| async move {
            let out = run_gh_input(Some(repo_path), args, &input, GH_NETWORK_TIMEOUT).await?;
            Ok(out.stdout_lossy())
        },
    )
    .await
}

/// One project item read by its own node id, with the project it belongs to.
pub(crate) struct ProjectItemNode {
    pub project_id: String,
    pub item: BoardItem,
}

fn item_node_query() -> String {
    format!(
        "query($id:ID!){{ node(id:$id){{ __typename ... on ProjectV2Item {{ project{{ id }} {} }} }} }}",
        board_item_selection(true)
    )
}

/// One item by its PVTI_ id, wherever it lives (the caller checks the project); not an
/// IPC command. `None` when GitHub resolves no node, or a node that isn't a project item.
pub(crate) async fn gh_project_item_node(
    repo_path: String,
    item_id: String,
) -> AppResult<Option<ProjectItemNode>> {
    let input = graphql_input(&item_node_query(), json!({"id": item_id}));
    let result = run_gh_input_raw(
        Some(&repo_path),
        &GRAPHQL_INPUT_ARGS,
        &input,
        GH_NETWORK_TIMEOUT,
    )
    .await;
    item_node_outcome(result)
}

/// gh exits 1 for an id GitHub can't resolve, with a body naming NOT_FOUND on the
/// `node` path. That body decides before the stderr class does: gh's stderr echoes the
/// caller's id, so an id ending in a transport word would otherwise read as Transport.
fn item_node_outcome(result: AppResult<GhOutput>) -> AppResult<Option<ProjectItemNode>> {
    let out = result?;
    if out.code == 0 {
        return parse_item_node(&out.stdout_lossy());
    }
    let failed = || {
        Err(map_scope_error(
            AppError::Gh(gh_failure_reason(&out)),
            PROJECT_READ_SCOPE,
            ITEMS_SCOPE_HINT,
        ))
    };
    match classify_gh_failure(&out.stderr) {
        GhFailure::RateLimited => failed(),
        GhFailure::NotFound | GhFailure::Transport | GhFailure::Answered => {
            if node_not_found(&out.stdout_lossy()) {
                Ok(None)
            } else {
                failed()
            }
        }
    }
}

/// A null `node` plus a NOT_FOUND error on exactly the `node` path.
fn node_not_found(body: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    value.pointer("/data/node").is_some_and(Value::is_null)
        && value["errors"].as_array().is_some_and(|errors| {
            errors
                .iter()
                .any(|e| e["type"] == "NOT_FOUND" && e["path"] == json!(["node"]))
        })
}

fn node_unreadable(detail: impl ToString) -> AppError {
    gh_unreadable("the project item", detail.to_string())
}

/// An exit-0 body: a null node or a `__typename` naming another type is no item; a
/// missing `data`/`node` key, `__typename` or project id is unreadable, never an absence.
fn parse_item_node(output: &str) -> AppResult<Option<ProjectItemNode>> {
    let mut value: Value = serde_json::from_str(output).map_err(node_unreadable)?;
    let node = value
        .pointer_mut("/data/node")
        .ok_or_else(|| node_unreadable("missing project item node"))?
        .take();
    if node.is_null() {
        return Ok(None);
    }
    match node["__typename"].as_str() {
        Some("ProjectV2Item") => {}
        Some(_) => return Ok(None),
        None => return Err(node_unreadable("missing the node's type")),
    }
    let project_id = node["project"]["id"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| node_unreadable("missing the project item's project id"))?
        .to_string();
    let item = parse_board_item(node).map_err(node_unreadable)?;
    Ok(Some(ProjectItemNode { project_id, item }))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::future::ready;

    fn content(typename: &str) -> Value {
        json!({
            "__typename": typename, "id": "content-id", "number": 42,
            "title": "Board card", "state": "OPEN", "stateReason": "REOPENED",
            "isDraft": true, "body": "**Draft**\n\nMarkdown",
            "repository": {"nameWithOwner": "owner/repo"},
            "assignees": {"nodes": [{"login": "octocat", "avatarUrl": "https://example.com/avatar"}]}
        })
    }

    fn item(id: &str, item_type: &str, content: Value) -> Value {
        json!({"id": id, "type": item_type, "isArchived": false,
            "content": content, "fieldValues": {"nodes": []}})
    }

    fn page(nodes: Value, has_next_page: bool, cursor: Option<&str>) -> String {
        json!({"data": {"node": {"items": {
            "nodes": nodes, "totalCount": 612,
            "pageInfo": {"hasNextPage": has_next_page, "endCursor": cursor}
        }}}})
        .to_string()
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

    #[test]
    fn canned_content_and_all_wire_shapes() {
        let mut issue_without_reason = content("Issue");
        issue_without_reason
            .as_object_mut()
            .unwrap()
            .remove("stateReason");
        let mut merged_pr = content("PullRequest");
        merged_pr["state"] = json!("MERGED");
        merged_pr["isDraft"] = json!(false);
        let board = parse_page(&page(
            json!([
                item("issue", "ISSUE", content("Issue")),
                item("issue-no-reason", "ISSUE", issue_without_reason),
                item("pr-draft", "PULL_REQUEST", content("PullRequest")),
                item("pr-merged", "PULL_REQUEST", merged_pr),
                item("draft", "DRAFT_ISSUE", content("DraftIssue")),
                item("redacted", "REDACTED", Value::Null)
            ]),
            false,
            Some("last"),
        ))
        .unwrap();
        let wire = serde_json::to_value(board).unwrap();
        assert_keys(&wire, &["items", "totalCount", "truncated", "endCursor"]);
        assert_eq!(wire["totalCount"], 612);
        assert_eq!(wire["truncated"], false);
        assert_eq!(wire["endCursor"], Value::Null);
        let items = wire["items"].as_array().unwrap();
        assert_eq!(items.len(), 6);
        for item in items {
            assert_keys(
                item,
                &["itemId", "addedAt", "isArchived", "content", "fieldValues"],
            );
            assert_eq!(item["isArchived"], false);
            assert_eq!(item["fieldValues"], json!([]));
        }
        for index in [0, 1] {
            let issue = &items[index]["content"];
            assert_keys(
                issue,
                &[
                    "kind",
                    "id",
                    "number",
                    "title",
                    "state",
                    "stateReason",
                    "repoNameWithOwner",
                    "assignees",
                    "createdAt",
                    "updatedAt",
                    "viewerCanSetFields",
                ],
            );
            assert_eq!(issue["kind"], "issue");
            assert_eq!(issue["number"], 42);
            assert_eq!(issue["state"], "OPEN");
            assert_eq!(issue["repoNameWithOwner"], "owner/repo");
        }
        assert_eq!(items[0]["content"]["stateReason"], "REOPENED");
        assert_eq!(items[1]["content"]["stateReason"], Value::Null);
        for index in [2, 3] {
            let pr = &items[index]["content"];
            assert_keys(
                pr,
                &[
                    "kind",
                    "id",
                    "number",
                    "title",
                    "state",
                    "isDraft",
                    "repoNameWithOwner",
                    "assignees",
                    "createdAt",
                    "updatedAt",
                ],
            );
            assert_eq!(pr["kind"], "pullRequest");
            assert_eq!(pr["number"], 42);
            assert_eq!(pr["repoNameWithOwner"], "owner/repo");
        }
        assert_eq!(items[2]["content"]["state"], "OPEN");
        assert_eq!(items[2]["content"]["isDraft"], true);
        assert_eq!(items[3]["content"]["state"], "MERGED");
        assert_eq!(items[3]["content"]["isDraft"], false);
        let draft = &items[4]["content"];
        assert_keys(
            draft,
            &[
                "kind",
                "id",
                "title",
                "body",
                "assignees",
                "createdAt",
                "updatedAt",
            ],
        );
        assert_eq!(draft["kind"], "draft");
        assert_eq!(draft["body"], "**Draft**\n\nMarkdown");
        for item in &items[..5] {
            let content = &item["content"];
            assert_eq!(content["id"], "content-id");
            assert_eq!(content["title"], "Board card");
            let assignee = &content["assignees"][0];
            assert_keys(assignee, &["login", "avatarUrl"]);
            assert_eq!(
                assignee,
                &json!({"login": "octocat", "avatarUrl": "https://example.com/avatar"})
            );
        }
        assert_keys(&items[5]["content"], &["kind"]);
        assert_eq!(items[5]["content"], json!({"kind": "redacted"}));
    }

    #[test]
    fn item_parse_errors_keep_the_board_read_surface() {
        for (node, detail) in [
            (
                item("  ", "ISSUE", content("Issue")),
                "missing project item id",
            ),
            (json!({}), "missing field `id`"),
        ] {
            let error = parse_page(&page(json!([node]), false, None)).err().unwrap();
            assert_eq!(
                error.to_string(),
                format!("Couldn't read the project items from GitHub.\n{detail}"),
            );
        }
    }

    #[test]
    fn item_and_content_dates_tolerate_absent_and_null_values() {
        for (item_type, typename) in [
            ("ISSUE", "Issue"),
            ("PULL_REQUEST", "PullRequest"),
            ("DRAFT_ISSUE", "DraftIssue"),
        ] {
            for dates in [None, Some(Value::Null), Some(json!("2026-09-16T12:00:00Z"))] {
                let mut node = item("one", item_type, content(typename));
                if let Some(date) = &dates {
                    node["createdAt"] = date.clone();
                    node["content"]["createdAt"] = date.clone();
                    node["content"]["updatedAt"] = date.clone();
                }
                let board = parse_page(&page(json!([node]), false, None)).unwrap();
                let wire = serde_json::to_value(&board.items[0]).unwrap();
                let expected = dates.as_ref().and_then(Value::as_str).unwrap_or_default();
                assert_eq!(wire["addedAt"], expected);
                assert_eq!(wire["content"]["createdAt"], expected);
                assert_eq!(wire["content"]["updatedAt"], expected);
                assert_ne!(wire["content"]["kind"], "redacted");
            }
        }
    }

    #[test]
    fn unknown_null_and_mismatched_content_is_retained_as_redacted() {
        for (item_type, content) in [
            ("ISSUE", content("FutureContent")),
            ("REDACTED", content("Issue")),
            ("PULL_REQUEST", content("Issue")),
            ("ISSUE", content("PullRequest")),
            ("ISSUE", content("DraftIssue")),
            ("FUTURE_TYPE", content("Issue")),
            ("ISSUE", Value::Null),
        ] {
            let board = parse_page(&page(
                json!([item("keep", item_type, content)]),
                false,
                None,
            ))
            .unwrap();
            assert_eq!(board.items.len(), 1);
            assert_eq!(board.items[0].item_id, "keep");
            assert!(matches!(
                board.items[0].content,
                BoardItemContent::Redacted {}
            ));
        }
    }

    #[test]
    fn archived_items_and_shared_field_values_flow_through() {
        let fields = json!([
            {"__typename": "ProjectV2ItemFieldTextValue", "text": "Notes",
                "field": {"id": "notes", "name": "Notes", "dataType": "TEXT", "isIssueField": false}},
            {"__typename": "ProjectV2ItemIssueFieldValue", "field": {"id": "estimate", "name": "Estimate", "dataType": "NUMBER"},
                "issueFieldValue": {"__typename": "IssueFieldNumberValue", "number": 2.5}},
            {"__typename": "FutureField", "field": {"name": "Future"}}
        ]);
        let mut archived = item("archived", "ISSUE", content("Issue"));
        archived["isArchived"] = json!(true);
        archived["fieldValues"]["nodes"] = fields.clone();
        let board = parse_page(&page(json!([archived]), false, None)).unwrap();
        assert_eq!(board.items.len(), 1);
        assert!(board.items[0].is_archived);
        assert_eq!(board.total_count, 612);
        let expected: Vec<_> = fields
            .as_array()
            .unwrap()
            .iter()
            .map(parse_field_value)
            .collect();
        assert_eq!(
            serde_json::to_value(&board.items[0].field_values).unwrap(),
            serde_json::to_value(expected).unwrap()
        );
    }

    #[test]
    fn nullable_fields_are_tolerated_and_issue_reasons_are_verbatim() {
        for reason in [
            Value::Null,
            json!("COMPLETED"),
            json!("NOT_PLANNED"),
            json!("REOPENED"),
        ] {
            let mut issue = content("Issue");
            issue["stateReason"] = reason.clone();
            issue["state"] = json!("CLOSED");
            issue["assignees"]["nodes"] = json!([null]);
            let parsed = parse_content("ISSUE", Some(issue));
            let wire = serde_json::to_value(parsed).unwrap();
            assert_eq!(wire["stateReason"], reason);
            assert_eq!(wire["state"], "CLOSED");
            assert_eq!(wire["assignees"], json!([]));
        }
        let mut draft = content("DraftIssue");
        draft["body"] = Value::Null;
        draft["assignees"] = Value::Null;
        let mut node = item("draft", "DRAFT_ISSUE", draft);
        node["fieldValues"] = Value::Null;
        let board = parse_page(&page(json!([node, null]), false, None)).unwrap();
        let wire = serde_json::to_value(board).unwrap();
        assert_eq!(wire["items"][0]["content"]["body"], "");
        assert_eq!(wire["items"][0]["content"]["assignees"], json!([]));
        assert_eq!(wire["items"][0]["fieldValues"], json!([]));
        assert!(parse_page(&page(Value::Null, false, None))
            .unwrap()
            .items
            .is_empty());
    }

    #[test]
    fn issue_field_verdict_reads_null_and_absent_as_false_without_redacting() {
        for (verdict, expected) in [
            (Some(Value::Null), false),
            (None, false),
            (Some(json!(false)), false),
            (Some(json!(true)), true),
        ] {
            let mut issue = content("Issue");
            if let Some(verdict) = verdict {
                issue["viewerCanSetFields"] = verdict;
            }
            let wire = serde_json::to_value(parse_content("ISSUE", Some(issue))).unwrap();
            assert_eq!(wire["kind"], "issue");
            assert_eq!(wire["title"], "Board card");
            assert_eq!(wire["viewerCanSetFields"], expected);
        }
        // The verdict is an issue's alone: a pull request's wire never carries it.
        let mut pr = content("PullRequest");
        pr["viewerCanSetFields"] = json!(true);
        let wire = serde_json::to_value(parse_content("PULL_REQUEST", Some(pr))).unwrap();
        assert_eq!(wire["kind"], "pullRequest");
        assert!(wire.get("viewerCanSetFields").is_none());
    }

    #[tokio::test]
    async fn two_pages_concatenate_and_exhaust_with_cursor_cleared() {
        let first = page(
            json!([item("one", "REDACTED", Value::Null)]),
            true,
            Some("next"),
        );
        let first_parsed = parse_page(&first).unwrap();
        assert!(first_parsed.truncated);
        assert_eq!(first_parsed.end_cursor.as_deref(), Some("next"));
        let mut pages = vec![
            first,
            page(
                json!([item("two", "REDACTED", Value::Null)]),
                false,
                Some("end"),
            ),
        ]
        .into_iter();
        let mut requests = Vec::new();
        let board = load_items(
            "project",
            Some("start".into()),
            Some("  status:Todo  "),
            Some(true),
            Some(true),
            |_, input| {
                requests.push(input_json(&input));
                ready(Ok(pages.next().expect("at most two pages")))
            },
        )
        .await
        .unwrap();
        assert_eq!(
            board
                .items
                .iter()
                .map(|item| item.item_id.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        assert_eq!(board.total_count, 612);
        assert!(!board.truncated);
        assert!(board.end_cursor.is_none());
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["variables"]["after"], "start");
        assert_eq!(requests[1]["variables"]["after"], "next");
        for payload in requests {
            assert_eq!(payload["query"], project_items_query(true, true));
            assert_eq!(payload["variables"]["q"], "  status:Todo  ");
        }
    }

    fn input_json(input: &str) -> Value {
        serde_json::from_str(input).expect("input is JSON")
    }

    #[tokio::test]
    async fn five_page_cap_reports_more_remaining_or_exhaustion() {
        for more_remaining in [false, true] {
            let mut calls = 0;
            let board = load_items("project", None, None, None, None, |_, input| {
                let variables = &input_json(&input)["variables"];
                if calls == 0 {
                    assert!(variables.get("after").is_none());
                } else {
                    assert_eq!(variables["after"], format!("cursor-{calls}"));
                }
                calls += 1;
                assert!(calls <= 5);
                ready(Ok(page(
                    json!([item(&calls.to_string(), "REDACTED", Value::Null)]),
                    calls < 5 || more_remaining,
                    Some(&format!("cursor-{calls}")),
                )))
            })
            .await
            .unwrap();
            assert_eq!(calls, 5);
            assert_eq!(
                board
                    .items
                    .iter()
                    .map(|item| item.item_id.as_str())
                    .collect::<Vec<_>>(),
                ["1", "2", "3", "4", "5"]
            );
            assert_eq!(board.truncated, more_remaining);
            assert_eq!(
                board.end_cursor.as_deref(),
                if more_remaining {
                    Some("cursor-5")
                } else {
                    None
                }
            );
            let wire = serde_json::to_value(board).unwrap();
            assert_eq!(
                wire["endCursor"],
                if more_remaining {
                    json!("cursor-5")
                } else {
                    Value::Null
                }
            );
        }
    }

    #[tokio::test]
    async fn empty_connection_stops_after_one_fetch() {
        let mut calls = 0;
        let board = load_items("project", None, None, None, None, |_, _| {
            calls += 1;
            ready(Ok(page(json!([]), false, None)))
        })
        .await
        .unwrap();
        assert_eq!(calls, 1);
        assert!(board.items.is_empty());
        assert!(!board.truncated);
        assert!(board.end_cursor.is_none());
    }

    #[test]
    fn runtime_strings_are_raw_variables_and_optional_query_is_verbatim() {
        for include_archived in [None, Some(false), Some(true)] {
            for rich in [None, Some(false), Some(true)] {
                let query =
                    project_items_query(include_archived.unwrap_or(false), rich.unwrap_or(false));
                for filter in [
                    None,
                    Some(""),
                    Some("  unknown:qualifier \"quoted\"\n@file  "),
                ] {
                    let input = build_items_input(
                        "@project",
                        Some("@cursor\"}"),
                        filter,
                        include_archived,
                        rich,
                    );
                    let mut variables = json!({"id": "@project", "after": "@cursor\"}"});
                    if let Some(filter) = filter {
                        variables["q"] = json!(filter);
                    }
                    assert_eq!(
                        input_json(&input),
                        json!({"query": query, "variables": variables})
                    );
                }
            }
        }
    }

    /// What the page loop hands its fetch is what `gh_project_items` forwards to
    /// `run_gh_input`: the fixed stdin argv, with the filter only in the body.
    #[tokio::test]
    async fn a_long_board_filter_round_trips_through_stdin() {
        let filter = "label:\"needs triage\" @file\n".repeat(2000);
        assert!(filter.encode_utf16().count() > 32_767);
        let mut requests = Vec::new();
        load_items("PVT_one", None, Some(&filter), None, None, |args, input| {
            requests.push((args, input));
            ready(Ok(page(json!([]), false, None)))
        })
        .await
        .unwrap();
        let [(args, input)] = requests.as_slice() else {
            panic!("expected one request, got {}", requests.len());
        };
        assert_eq!(
            *args,
            ["api", "graphql", "--method", "POST", "--input", "-"]
        );
        assert_eq!(
            input_json(input),
            json!({"query": project_items_query(false, false), "variables": {"id": "PVT_one", "q": filter}})
        );
    }

    #[test]
    fn query_pins_pointers_shared_selection_order_and_limits() {
        let query = project_items_query(false, false);
        let values = field_value_selection(false);
        let expected = format!(
            "query($id:ID!,$after:String,$q:String){{ node(id:$id){{ ... on ProjectV2 {{ \
             items(first:100, after:$after, orderBy:{{field:POSITION,direction:ASC}}, query:$q){{ \
             totalCount pageInfo{{ hasNextPage endCursor }} \
             nodes{{ id createdAt isArchived type content{{ __typename \
             ... on Issue {{ id number title state stateReason createdAt updatedAt viewerCanSetFields \
               repository{{ nameWithOwner }} assignees(first:8){{ nodes{{ login avatarUrl }} }} }} \
             ... on PullRequest {{ id number title state isDraft createdAt updatedAt \
               repository{{ nameWithOwner }} assignees(first:8){{ nodes{{ login avatarUrl }} }} }} \
             ... on DraftIssue {{ {DRAFT_CONTENT_SELECTION} }} }} \
             fieldValues(first:50){{ nodes{{ {values} }} }} }} }} }} }} }}"
        );
        assert_eq!(query, expected);
        let archived_query = project_items_query(true, false);
        assert_eq!(
            archived_query,
            expected.replacen(
                "items(first:100",
                "items(archivedStates:[ARCHIVED, NOT_ARCHIVED], first:100",
                1
            )
        );
        assert_eq!(
            archived_query
                .matches("archivedStates:[ARCHIVED, NOT_ARCHIVED], ")
                .count(),
            1
        );
        let tokens: Vec<_> = query
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .filter(|token| !token.is_empty())
            .collect();
        for path in [
            ITEMS_POINTER,
            "/totalCount",
            "/pageInfo/hasNextPage",
            "/pageInfo/endCursor",
            "/nodes/id",
            "/nodes/createdAt",
            "/nodes/isArchived",
            "/nodes/type",
            "/content/__typename",
            "/content/id",
            "/content/number",
            "/content/title",
            "/content/state",
            "/content/stateReason",
            "/content/isDraft",
            "/content/body",
            "/content/createdAt",
            "/content/updatedAt",
            "/content/viewerCanSetFields",
            "/content/repository/nameWithOwner",
            "/content/assignees/nodes/login",
            "/content/assignees/nodes/avatarUrl",
            "/fieldValues/nodes",
        ] {
            for segment in path
                .split('/')
                .filter(|segment| !segment.is_empty() && *segment != "data")
            {
                assert!(
                    tokens.contains(&segment),
                    "query no longer asks for `{segment}` (pointer {path})"
                );
            }
        }
        assert!(query.starts_with("query($id:ID!,$after:String,$q:String)"));
        assert!(query.contains("node(id:$id)"));
        assert!(query.contains(
            "items(first:100, after:$after, orderBy:{field:POSITION,direction:ASC}, query:$q)"
        ));
        assert_eq!(query.matches("assignees(first:8)").count(), 2);
        assert_eq!(query.matches("assignees(first:20)").count(), 1);
        assert!(DRAFT_CONTENT_SELECTION.contains("assignees(first:20)"));
        assert_eq!(query.matches("createdAt").count(), 4);
        assert_eq!(query.matches("updatedAt").count(), 3);
        assert!(query.contains(&format!(
            "fieldValues(first:50){{ nodes{{ {} }} }}",
            field_value_selection(false)
        )));
        for typename in ["Issue", "PullRequest", "DraftIssue"] {
            assert!(query.contains(&format!("... on {typename} {{ id")));
        }
    }

    #[tokio::test]
    async fn scope_errors_map_to_hint_and_other_errors_survive() {
        for raw in [
            "GraphQL: Your token has not been granted the required scopes to execute this query.",
            "missing scope read:project",
        ] {
            let result = load_items("project", None, None, None, None, |_, _| {
                ready(Err(AppError::Gh(raw.into())))
            })
            .await;
            let Err(AppError::Gh(message)) = result else {
                panic!("expected Gh error")
            };
            assert_eq!(message, ITEMS_SCOPE_HINT);
        }
        let reset = load_items("project", None, None, None, None, |_, _| {
            ready(Err(AppError::Gh("connection reset".into())))
        })
        .await;
        assert_eq!(reset.err().unwrap().to_string(), "connection reset");
        let invalid = load_items("project", None, None, None, None, |_, _| {
            ready(Err(AppError::InvalidArgument("required scopes".into())))
        })
        .await;
        assert!(matches!(invalid, Err(AppError::InvalidArgument(_))));
    }

    #[tokio::test]
    async fn malformed_matched_content_keeps_the_item_and_healthy_neighbors() {
        for (item_type, typename, malformed_key) in [
            ("ISSUE", "Issue", "number"),
            ("PULL_REQUEST", "PullRequest", "number"),
            ("DRAFT_ISSUE", "DraftIssue", "title"),
        ] {
            let mut malformed_item = item("broken", item_type, content(typename));
            malformed_item["content"][malformed_key] = json!([]);
            let output = page(
                json!([
                    item("before", "ISSUE", content("Issue")),
                    malformed_item,
                    item("after", "PULL_REQUEST", content("PullRequest"))
                ]),
                false,
                None,
            );
            let board = load_items("project", None, None, None, None, |_, _| {
                ready(Ok(output.clone()))
            })
            .await
            .unwrap();
            assert_eq!(board.total_count, 612);
            assert_eq!(
                board
                    .items
                    .iter()
                    .map(|item| item.item_id.as_str())
                    .collect::<Vec<_>>(),
                ["before", "broken", "after"]
            );
            assert!(matches!(
                board.items[0].content,
                BoardItemContent::Issue { .. }
            ));
            assert!(matches!(
                board.items[1].content,
                BoardItemContent::Redacted {}
            ));
            assert!(matches!(
                board.items[2].content,
                BoardItemContent::PullRequest { .. }
            ));
            assert!(!board.truncated);
            assert!(board.end_cursor.is_none());
        }
    }

    #[tokio::test]
    async fn unreadable_output_and_incomplete_paging_metadata_are_errors() {
        for output in [
            "not JSON".into(),
            "{}".into(),
            json!({"data": {"node": null}}).to_string(),
            json!({"data": {"node": {"items": {"nodes": []}}}}).to_string(),
            page(json!([]), true, None),
        ] {
            let result = load_items("project", None, None, None, None, |_, _| {
                ready(Ok(output.clone()))
            })
            .await;
            let Err(AppError::Gh(message)) = result else {
                panic!("expected unreadable error")
            };
            assert!(
                message.starts_with("Couldn't read the project items from GitHub.\n"),
                "{message}"
            );
        }
    }

    /// `count` redacted items named `{prefix}-{n}`, so a page's length is real.
    fn items_of(prefix: &str, count: usize) -> Value {
        Value::Array(
            (0..count)
                .map(|n| item(&format!("{prefix}-{n}"), "REDACTED", Value::Null))
                .collect(),
        )
    }

    #[tokio::test]
    async fn limit_one_sends_one_page_of_one_and_keeps_its_cursor() {
        let mut requests = Vec::new();
        let board = load_items_limited("project", None, None, None, None, 1, |_, input| {
            requests.push(input_json(&input));
            ready(Ok(page(items_of("a", 1), true, Some("after-one"))))
        })
        .await
        .unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0]["query"],
            project_items_query_sized(false, false, 1)
        );
        assert!(requests[0]["query"]
            .as_str()
            .unwrap()
            .contains("items(first:1, after:$after"));
        assert_eq!(board.items.len(), 1);
        assert!(board.truncated);
        assert_eq!(board.end_cursor.as_deref(), Some("after-one"));
    }

    #[tokio::test]
    async fn limit_150_asks_for_a_full_page_then_the_remaining_50() {
        let mut requests = Vec::new();
        let board = load_items_limited("project", None, None, None, None, 150, |_, input| {
            let request = input_json(&input);
            let call = requests.len();
            requests.push(request);
            let output = if call == 0 {
                page(items_of("first", 100), true, Some("c100"))
            } else {
                page(items_of("second", 50), true, Some("c150"))
            };
            ready(Ok(output))
        })
        .await
        .unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(
            requests[0]["query"],
            project_items_query_sized(false, false, 100)
        );
        assert_eq!(
            requests[1]["query"],
            project_items_query_sized(false, false, 50)
        );
        assert_eq!(requests[1]["variables"]["after"], "c100");
        // Negative control: the second page's document does not ask for a full page.
        assert!(!requests[1]["query"].as_str().unwrap().contains("first:100"));
        assert_eq!(board.items.len(), 150);
        assert!(board.truncated);
        assert_eq!(board.end_cursor.as_deref(), Some("c150"));
    }

    #[tokio::test]
    async fn a_page_with_nothing_more_stops_before_the_limit() {
        let mut calls = 0;
        let board = load_items_limited("project", None, None, None, None, 500, |_, _| {
            calls += 1;
            ready(Ok(page(items_of("only", 3), false, Some("end"))))
        })
        .await
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(board.items.len(), 3);
        assert!(!board.truncated);
        assert!(board.end_cursor.is_none());
    }

    /// Pins `load_items` to `load_items_limited` at `ITEMS_MAX`. It compares the code with
    /// itself, so the request's shape rests on the item-request pins above.
    #[tokio::test]
    async fn limit_500_sends_what_load_items_sends() {
        let serve = |requests: &mut Vec<Value>, input: String| {
            let call = requests.len();
            requests.push(input_json(&input));
            ready(Ok::<_, AppError>(page(
                items_of(&call.to_string(), 100),
                true,
                Some(&format!("c{call}")),
            )))
        };
        let mut limited = Vec::new();
        let limited_board = load_items_limited(
            "project",
            None,
            Some("is:open"),
            None,
            None,
            500,
            |_, input| serve(&mut limited, input),
        )
        .await
        .unwrap();
        let mut full = Vec::new();
        let full_board = load_items("project", None, Some("is:open"), None, None, |_, input| {
            serve(&mut full, input)
        })
        .await
        .unwrap();
        assert_eq!(limited.len(), PAGE_CAP);
        assert_eq!(limited, full);
        assert_eq!(limited_board.items.len(), ITEMS_MAX);
        assert_eq!(
            serde_json::to_value(limited_board).unwrap(),
            serde_json::to_value(full_board).unwrap()
        );
    }

    fn item_node(archived: bool, project: Value) -> String {
        let mut node = item("PVTI_one", "DRAFT_ISSUE", content("DraftIssue"));
        node["__typename"] = json!("ProjectV2Item");
        node["isArchived"] = json!(archived);
        node["project"] = project;
        json!({"data": {"node": node}}).to_string()
    }

    #[test]
    fn the_item_node_body_parses_or_reads_as_no_item() {
        for archived in [false, true] {
            let node = parse_item_node(&item_node(archived, json!({"id": "PVT_p"})))
                .unwrap()
                .expect("an item");
            assert_eq!(node.project_id, "PVT_p");
            assert_eq!(node.item.item_id, "PVTI_one");
            assert_eq!(node.item.is_archived, archived);
            assert!(matches!(node.item.content, BoardItemContent::Draft { .. }));
        }
        assert!(parse_item_node(r#"{"data":{"node":null}}"#)
            .unwrap()
            .is_none());
        let issue = json!({"data": {"node": {"__typename": "Issue", "id": "I_1"}}}).to_string();
        assert!(parse_item_node(&issue).unwrap().is_none());

        let mut untyped: Value =
            serde_json::from_str(&item_node(false, json!({"id": "PVT_p"}))).unwrap();
        untyped["data"]["node"]
            .as_object_mut()
            .unwrap()
            .remove("__typename");
        let mut null_typed = untyped.clone();
        null_typed["data"]["node"]["__typename"] = Value::Null;
        for unreadable in [
            untyped.to_string(),
            null_typed.to_string(),
            item_node(false, json!({})),
            item_node(false, json!({"id": "  "})),
            item_node(false, Value::Null),
            r#"{"errors":[]}"#.to_string(),
            r#"{"data":{}}"#.to_string(),
            "not json".to_string(),
        ] {
            assert!(parse_item_node(&unreadable).is_err(), "{unreadable}");
        }
    }

    /// A custom text value, the built-in Title, a custom TEXT field named "Title", and a
    /// null node, in that order.
    fn values_with_title() -> Value {
        json!([
            {"__typename":"ProjectV2ItemFieldTextValue","field":{"id":"notes","name":"Notes","dataType":"TEXT"},"text":"A note"},
            {"__typename":"ProjectV2ItemFieldTextValue","field":{"id":"title","name":"Title","dataType":"TITLE"},"text":"Board card"},
            {"__typename":"ProjectV2ItemFieldTextValue","field":{"id":"custom-title","name":"Title","dataType":"TEXT"},"text":"Custom"},
            null
        ])
    }

    fn value_ids(field_values: &Value) -> Vec<(String, String)> {
        field_values
            .as_array()
            .expect("field values")
            .iter()
            .map(|v| {
                (
                    v["kind"].as_str().unwrap_or_default().to_string(),
                    v["fieldId"].as_str().unwrap_or_default().to_string(),
                )
            })
            .collect()
    }

    #[test]
    fn the_built_in_title_value_is_dropped_and_a_text_field_named_title_kept() {
        let expected = vec![
            ("text".to_string(), "notes".to_string()),
            ("text".to_string(), "custom-title".to_string()),
        ];
        let mut node = item("PVTI_one", "DRAFT_ISSUE", content("DraftIssue"));
        node["fieldValues"]["nodes"] = values_with_title();

        let board_item = parse_board_item(node.clone()).unwrap();
        let wire = serde_json::to_value(&board_item).unwrap();
        assert_eq!(value_ids(&wire["fieldValues"]), expected);

        let board = parse_page(&page(json!([node.clone()]), false, None)).unwrap();
        let wire = serde_json::to_value(&board).unwrap();
        assert_eq!(value_ids(&wire["items"][0]["fieldValues"]), expected);

        node["__typename"] = json!("ProjectV2Item");
        node["project"] = json!({"id": "PVT_p"});
        let body = json!({"data": {"node": node}}).to_string();
        let found = parse_item_node(&body).unwrap().expect("an item");
        let wire = serde_json::to_value(&found.item).unwrap();
        assert_eq!(value_ids(&wire["fieldValues"]), expected);
    }

    const NOT_FOUND_BODY: &str = r#"{"data":{"node":null},"errors":[{"type":"NOT_FOUND","path":["node"],"locations":[{"line":1,"column":12}],"message":"Could not resolve to a node with the global id of 'PVTI_x'."}]}"#;

    fn not_found_stderr(id: &str) -> String {
        format!("gh: Could not resolve to a node with the global id of '{id}'.")
    }

    fn outcome(code: i32, body: &str, stderr: &str) -> AppResult<Option<ProjectItemNode>> {
        item_node_outcome(crate::github::test_support::gh_output(code, body, stderr))
    }

    #[test]
    fn an_unresolvable_item_id_is_no_item_and_other_failures_are_errors() {
        let stderr = not_found_stderr("PVTI_x");
        assert!(outcome(1, NOT_FOUND_BODY, &stderr).unwrap().is_none());
        assert!(outcome(0, r#"{"data":{"node":null}}"#, "")
            .unwrap()
            .is_none());

        // Negative control: the measured body with another error type is a failure.
        let forbidden = NOT_FOUND_BODY.replace("NOT_FOUND", "FORBIDDEN");
        assert!(outcome(1, &forbidden, &stderr).is_err());
        let other_path = NOT_FOUND_BODY.replace(r#""path":["node"]"#, r#""path":["viewer"]"#);
        assert!(outcome(1, &other_path, &stderr).is_err());
        let live_node = NOT_FOUND_BODY.replace(r#""node":null"#, r#""node":{"id":"x"}"#);
        assert!(outcome(1, &live_node, &stderr).is_err());
        assert!(outcome(1, "", &stderr).is_err());

        // A rate limit is never an absence, whatever the body says.
        let limited = outcome(
            1,
            NOT_FOUND_BODY,
            crate::github::test_support::HELD_REST_STDERR,
        );
        assert!(limited.is_err());

        // gh echoes the caller's id: one ending in a transport word classifies as
        // Transport, and the body still decides.
        for id in ["PVTI_x-timeout", "PVTI_x_eof", "PVTI_x-500"] {
            let stderr = not_found_stderr(id);
            assert!(
                matches!(classify_gh_failure(&stderr), GhFailure::Transport),
                "{id}"
            );
            assert!(
                outcome(1, NOT_FOUND_BODY, &stderr).unwrap().is_none(),
                "{id}"
            );
        }
    }
}
