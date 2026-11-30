use serde::{Deserialize, Serialize};

use std::collections::HashMap;

use crate::error::{AppError, AppResult};
use crate::forge::{timed_out_write, LandedWrite};
use crate::github::gh_unreadable;
use crate::github::issue::{map_reaction_groups, IssueReactions};
use crate::github::pr::{PrAuthor, PrRef, RepoLabel};
use crate::github::project_item_edits::{graphql_input, GRAPHQL_INPUT_ARGS};
use crate::github::runner::{map_scope_error, run_gh, run_gh_input, GhOutput, GH_NETWORK_TIMEOUT};

/// Discussions are Labelable, so labels come back as a `{ nodes: [...] }`
/// connection (name + color; id stays empty, like PR-embedded labels).
#[derive(Deserialize, Default)]
struct RawLabels {
    #[serde(default)]
    nodes: Vec<RepoLabel>,
}

// Discussions have no `gh discussion` command and no REST surface — everything
// goes through `gh api graphql`. GraphQL needs explicit owner/name (no
// {owner}/{repo} substitution), so each call resolves them first.

/// `emojiHTML` comes back as `<div>🏎️</div>`; keep just the glyph.
fn strip_html(s: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.trim().to_string()
}

/// The repo's GraphQL `owner`/`name`, pinned to the ORIGIN slug (via
/// `gh_origin_slug`), NOT a bare `gh repo view`: on a fork with an `upstream`
/// remote a bare `gh repo view` auto-resolves to the PARENT, so every discussion
/// read built on this pair (categories/list/view/reactions) would answer for the
/// upstream instead of the fork. On a non-fork the slug equals gh's resolution,
/// so behavior is unchanged. (The discussion MUTATIONS below are node-id
/// addressed and carry no repo argument, so they're already fork-safe.)
async fn owner_name(repo_path: &str) -> AppResult<(String, String)> {
    let slug = crate::github::gh_origin_slug(repo_path).await?;
    slug.split_once('/')
        .map(|(o, n)| (o.to_string(), n.to_string()))
        .ok_or_else(|| AppError::Gh("could not determine the repository owner".into()))
}

fn login(a: Option<PrAuthor>) -> String {
    a.map(|x| x.login).unwrap_or_default()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscussionCategory {
    pub id: String,
    pub name: String,
    /// The category glyph (extracted from emojiHTML), e.g. "🏎️".
    pub emoji: String,
    pub is_answerable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscussionMeta {
    /// GraphQL node id of the repository — needed to create a discussion.
    pub repo_id: String,
    pub has_discussions_enabled: bool,
    pub categories: Vec<DiscussionCategory>,
}

const META_QUERY: &str = "query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ id hasDiscussionsEnabled discussionCategories(first:50){ nodes{ id name emojiHTML isAnswerable } } } }";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCategory {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    emoji_html: String,
    #[serde(default)]
    is_answerable: bool,
}

/// Repo discussion metadata: node id (for create), whether discussions are
/// enabled, and the categories (for the filter + create picker).
#[tauri::command]
pub async fn gh_discussion_categories(repo_path: String) -> AppResult<DiscussionMeta> {
    let (owner, name) = owner_name(&repo_path).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "api",
            "graphql",
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("name={name}"),
            "-f",
            &format!("query={META_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the discussion categories",
            format!("could not parse discussion categories: {e}"),
        )
    })?;
    let repo = value.pointer("/data/repository");
    let repo_id = repo
        .and_then(|r| r.get("id"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let has_discussions_enabled = repo
        .and_then(|r| r.get("hasDiscussionsEnabled"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let categories = repo
        .and_then(|r| r.pointer("/discussionCategories/nodes"))
        .cloned()
        .map(|nodes| serde_json::from_value::<Vec<RawCategory>>(nodes).unwrap_or_default())
        .unwrap_or_default()
        .into_iter()
        .map(|c| DiscussionCategory {
            id: c.id,
            name: c.name,
            emoji: strip_html(&c.emoji_html),
            is_answerable: c.is_answerable,
        })
        .collect();
    Ok(DiscussionMeta {
        repo_id,
        has_discussions_enabled,
        categories,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscussionInfo {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub created_at: String,
    pub is_answered: bool,
    pub closed: bool,
    pub state_reason: Option<String>,
    pub category_name: String,
    pub category_emoji: String,
    pub author: String,
    pub comment_count: u64,
    pub upvote_count: u64,
    pub labels: Vec<RepoLabel>,
}

const LIST_QUERY: &str = "query($owner:String!,$name:String!,$category:ID,$first:Int!,$after:String){ repository(owner:$owner,name:$name){ discussions(first:$first, after:$after, categoryId:$category, orderBy:{field:UPDATED_AT, direction:DESC}){ pageInfo{ hasNextPage endCursor } nodes{ number title url createdAt isAnswered closed stateReason upvoteCount category{ name emojiHTML } author{ login } comments{ totalCount } labels(first:10){ nodes{ name color } } } } } }";

/// GraphQL caps `discussions(first:)` at 100 per page; larger limits paginate.
const DISCUSSION_PAGE_MAX: u32 = 100;

/// The historical single-page size, and the default when no explicit limit is
/// given (preserves the MCP `list_discussions` ceiling and pre-pagination
/// behavior for any caller that passes `None`).
const DISCUSSION_DEFAULT_LIMIT: u32 = 50;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawListCategory {
    #[serde(default)]
    name: String,
    #[serde(default)]
    emoji_html: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawCommentCount {
    #[serde(default)]
    total_count: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDiscussionNode {
    #[serde(default)]
    number: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    created_at: String,
    // Nullable: `isAnswered` is null for non-answerable (non-Q&A) categories.
    #[serde(default)]
    is_answered: Option<bool>,
    #[serde(default)]
    closed: bool,
    #[serde(default)]
    state_reason: Option<String>,
    category: Option<RawListCategory>,
    author: Option<PrAuthor>,
    #[serde(default)]
    comments: RawCommentCount,
    #[serde(default)]
    upvote_count: u64,
    #[serde(default)]
    labels: RawLabels,
}

/// The `gh api graphql` argv for one page of [`gh_discussion_list`]. Every field
/// but `first` rides `-f` (raw string), never `-F` (gh's typed form): `-F` coerces
/// an all-digit or `true`/`false`/`null`-shaped value to a JSON non-string, which
/// a `String!`/`ID` GraphQL variable rejects (measured: `gh api --help` — "literal
/// values `true`, `false`, `null`, and integer numbers get converted to
/// appropriate JSON types") — a real GitHub repo literally named `2048` would
/// break `-F name=2048`. `owner`/`name` are pre-validated slugs (`valid_github_slug`
/// gates them before reaching here, so `-f`'s leading-`@` exposure doesn't apply),
/// but `-f` is still the correct flag for their `$owner:String!`/`$name:String!`
/// types. `first` is the one field that must stay `-F`: `$first:Int!` needs the
/// typed coercion, and it can only ever format to digits, so the magic-`@` risk
/// never applies to it either. `category` additionally crosses a genuinely
/// untrusted boundary the others don't: the MCP `list_discussions` tool forwards
/// its caller's `category` argument here verbatim (`mcp_server/read_forge.rs`),
/// and an MCP client can be an LLM agent steered by a prompt-injected repo — `-f`
/// there closes the leading-`@` file-read magic `-F` would otherwise expose. Pure,
/// so the shape is pinned without a spawn.
fn discussion_list_args(
    owner: &str,
    name: &str,
    page: u32,
    category: Option<&str>,
    cursor: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "api".to_string(),
        "graphql".to_string(),
        "-f".to_string(),
        format!("owner={owner}"),
        "-f".to_string(),
        format!("name={name}"),
        "-F".to_string(),
        format!("first={page}"),
    ];
    // Only pass categoryId when filtering; absent leaves the variable null.
    if let Some(cat) = category.filter(|c| !c.is_empty()) {
        args.push("-f".to_string());
        args.push(format!("category={cat}"));
    }
    // The `after` cursor is server-opaque text, so it travels as a String
    // variable; omitted on the first request (a missing GraphQL variable is
    // null → the first page).
    if let Some(c) = cursor {
        args.push("-f".to_string());
        args.push(format!("after={c}"));
    }
    args.push("-f".to_string());
    args.push(format!("query={LIST_QUERY}"));
    args
}

/// Discussions for the list, newest-updated first. `category` is a category
/// node id to filter by, or empty for all categories. (Discussions have no
/// open/closed tabs — they're filtered by category; `closed`/`stateReason`
/// surface as a badge.) `limit` caps the total; `None` keeps the historical
/// single page of [`DISCUSSION_DEFAULT_LIMIT`]. Larger limits page the GraphQL
/// connection (≤[`DISCUSSION_PAGE_MAX`] per request) until the limit is met or
/// GitHub reports no further page.
#[tauri::command]
pub async fn gh_discussion_list(
    repo_path: String,
    category: Option<String>,
    limit: Option<u32>,
) -> AppResult<Vec<DiscussionInfo>> {
    let (owner, name) = owner_name(&repo_path).await?;
    let target = limit.unwrap_or(DISCUSSION_DEFAULT_LIMIT).max(1);
    let mut raw_nodes: Vec<RawDiscussionNode> = Vec::new();
    let mut cursor: Option<String> = None;

    loop {
        // Ask for only what's still needed, capped at GraphQL's per-page max.
        let remaining = target.saturating_sub(raw_nodes.len() as u32);
        let page = remaining.min(DISCUSSION_PAGE_MAX);
        let args =
            discussion_list_args(&owner, &name, page, category.as_deref(), cursor.as_deref());
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT).await?;
        let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
            gh_unreadable("discussions", format!("could not parse discussions: {e}"))
        })?;
        let discussions = value.pointer("/data/repository/discussions");
        // Propagate parse errors instead of silently yielding an empty list.
        let page_nodes: Vec<RawDiscussionNode> = discussions
            .and_then(|d| d.get("nodes"))
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| gh_unreadable("discussions", format!("could not parse discussions: {e}")))?
            .unwrap_or_default();
        let got_nodes = !page_nodes.is_empty();
        raw_nodes.extend(page_nodes);

        // Advance only while under the limit AND GitHub reports another page
        // with a cursor; a page that yielded nothing also ends the loop so a
        // stuck cursor can't spin forever.
        let has_next = discussions
            .and_then(|d| d.pointer("/pageInfo/hasNextPage"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let end_cursor = discussions
            .and_then(|d| d.pointer("/pageInfo/endCursor"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        if raw_nodes.len() as u32 >= target || !has_next || end_cursor.is_empty() || !got_nodes {
            break;
        }
        cursor = Some(end_cursor.to_string());
    }

    Ok(raw_nodes
        .into_iter()
        .map(|d| {
            let category = d.category.unwrap_or_default();
            DiscussionInfo {
                number: d.number,
                title: d.title,
                url: d.url,
                created_at: d.created_at,
                is_answered: d.is_answered.unwrap_or(false),
                closed: d.closed,
                state_reason: d.state_reason,
                category_name: category.name,
                category_emoji: strip_html(&category.emoji_html),
                author: login(d.author),
                comment_count: d.comments.total_count,
                upvote_count: d.upvote_count,
                labels: d.labels.nodes,
            }
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscussionReply {
    pub id: String,
    pub author: String,
    pub body: String,
    pub date: String,
    pub url: String,
    pub viewer_did_author: bool,
    pub is_minimized: bool,
    pub minimized_reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscussionComment {
    pub id: String,
    pub author: String,
    pub body: String,
    pub date: String,
    pub url: String,
    pub viewer_did_author: bool,
    pub is_minimized: bool,
    pub minimized_reason: String,
    pub upvote_count: u64,
    pub viewer_has_upvoted: bool,
    /// Whether this comment is the discussion's accepted answer.
    pub is_answer: bool,
    pub replies: Vec<DiscussionReply>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscussionDetails {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub body: String,
    pub url: String,
    pub author: String,
    pub created_at: String,
    pub category_name: String,
    pub category_emoji: String,
    /// Whether the category accepts answers (Q&A) — gates "Mark as answer".
    pub is_answerable: bool,
    pub is_answered: bool,
    pub upvote_count: u64,
    pub viewer_has_upvoted: bool,
    pub locked: bool,
    pub active_lock_reason: Option<String>,
    pub closed: bool,
    pub state_reason: Option<String>,
    pub labels: Vec<RepoLabel>,
    pub comments: Vec<DiscussionComment>,
}

const VIEW_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ discussion(number:$number){ id number title body url createdAt isAnswered upvoteCount viewerHasUpvoted locked activeLockReason closed stateReason author{login} category{ name emojiHTML isAnswerable } labels(first:20){ nodes{ name color } } comments(first:100){ nodes{ id body createdAt isAnswer isMinimized minimizedReason viewerDidAuthor upvoteCount viewerHasUpvoted url author{login} replies(first:100){ nodes{ id body createdAt isMinimized minimizedReason viewerDidAuthor url author{login} } } } } } } }";

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawViewCategory {
    #[serde(default)]
    name: String,
    #[serde(default)]
    emoji_html: String,
    #[serde(default)]
    is_answerable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReply {
    #[serde(default)]
    id: String,
    author: Option<PrAuthor>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    is_minimized: bool,
    #[serde(default)]
    minimized_reason: Option<String>,
    #[serde(default)]
    viewer_did_author: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawReplies {
    #[serde(default)]
    nodes: Vec<RawReply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDiscussionComment {
    #[serde(default)]
    id: String,
    author: Option<PrAuthor>,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    is_answer: bool,
    #[serde(default)]
    is_minimized: bool,
    #[serde(default)]
    minimized_reason: Option<String>,
    #[serde(default)]
    viewer_did_author: bool,
    #[serde(default)]
    upvote_count: u64,
    #[serde(default)]
    viewer_has_upvoted: bool,
    #[serde(default)]
    replies: RawReplies,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawComments {
    #[serde(default)]
    nodes: Vec<RawDiscussionComment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDiscussion {
    #[serde(default)]
    id: String,
    #[serde(default)]
    number: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    created_at: String,
    // Nullable for non-answerable categories (see the list node).
    #[serde(default)]
    is_answered: Option<bool>,
    author: Option<PrAuthor>,
    category: Option<RawViewCategory>,
    #[serde(default)]
    upvote_count: u64,
    #[serde(default)]
    viewer_has_upvoted: bool,
    #[serde(default)]
    locked: bool,
    #[serde(default)]
    active_lock_reason: Option<String>,
    #[serde(default)]
    closed: bool,
    #[serde(default)]
    state_reason: Option<String>,
    #[serde(default)]
    labels: RawLabels,
    #[serde(default)]
    comments: RawComments,
}

/// A discussion's full thread: body + top-level comments, each with its nested
/// replies (GitHub discussions are exactly two levels deep).
#[tauri::command]
pub async fn gh_discussion_view(repo_path: String, number: u64) -> AppResult<DiscussionDetails> {
    let (owner, name) = owner_name(&repo_path).await?;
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
            &format!("query={VIEW_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("the discussion", format!("could not parse discussion: {e}")))?;
    let raw: RawDiscussion = value
        .pointer("/data/repository/discussion")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|e| gh_unreadable("the discussion", format!("could not parse discussion: {e}")))?
        .ok_or_else(|| AppError::Gh("discussion not found".into()))?;

    let category = raw.category.unwrap_or_default();
    let comments = raw
        .comments
        .nodes
        .into_iter()
        .map(|c| DiscussionComment {
            id: c.id,
            author: login(c.author),
            body: c.body,
            date: c.created_at,
            url: c.url,
            viewer_did_author: c.viewer_did_author,
            is_minimized: c.is_minimized,
            minimized_reason: c.minimized_reason.unwrap_or_default(),
            upvote_count: c.upvote_count,
            viewer_has_upvoted: c.viewer_has_upvoted,
            is_answer: c.is_answer,
            replies: c
                .replies
                .nodes
                .into_iter()
                .map(|r| DiscussionReply {
                    id: r.id,
                    author: login(r.author),
                    body: r.body,
                    date: r.created_at,
                    url: r.url,
                    viewer_did_author: r.viewer_did_author,
                    is_minimized: r.is_minimized,
                    minimized_reason: r.minimized_reason.unwrap_or_default(),
                })
                .collect(),
        })
        .collect();

    Ok(DiscussionDetails {
        id: raw.id,
        number: raw.number,
        title: raw.title,
        body: raw.body,
        url: raw.url,
        author: login(raw.author),
        created_at: raw.created_at,
        category_name: category.name,
        category_emoji: strip_html(&category.emoji_html),
        is_answerable: category.is_answerable,
        is_answered: raw.is_answered.unwrap_or(false),
        upvote_count: raw.upvote_count,
        viewer_has_upvoted: raw.viewer_has_upvoted,
        locked: raw.locked,
        active_lock_reason: raw.active_lock_reason,
        closed: raw.closed,
        state_reason: raw.state_reason,
        labels: raw.labels.nodes,
        comments,
    })
}

const DISCUSSION_SCOPE_HINT: &str = "Writing discussions needs the write:discussion scope.";

/// Discussion mutations need the `write:discussion` OAuth scope, which a default
/// `gh auth login` often lacks — name that cause instead of the raw gh failure.
/// The GUI discussions surfaces carry the reconnect path; other callers (MCP)
/// get the cause alone, so this stays a sentence.
fn discussion_scope_error(e: AppError) -> AppError {
    map_scope_error(e, "write:discussion", DISCUSSION_SCOPE_HINT)
}

/// A discussion write's run Err: a timeout as the generic may-have-landed hedge, then the
/// scope hint. Every discussion write maps through here.
fn discussion_write_error(e: AppError) -> AppError {
    discussion_scope_error(timed_out_write(e, "GitHub", LandedWrite::Changed))
}

/// The post-spawn mapping both mutation forms end in.
fn mutation_result(run: AppResult<GhOutput>) -> AppResult<GhOutput> {
    run.map_err(discussion_write_error)
}

async fn run_mutation(repo_path: &str, args: &[&str]) -> AppResult<GhOutput> {
    mutation_result(run_gh(Some(repo_path), args, GH_NETWORK_TIMEOUT).await)
}

/// A mutation whose `{"query","variables"}` body rides stdin, so user text never
/// reaches gh's command line (Windows' length cap, `.cmd` shims refusing newlines).
async fn run_mutation_input(repo_path: &str, input: &str) -> AppResult<GhOutput> {
    mutation_result(
        run_gh_input(
            Some(repo_path),
            &GRAPHQL_INPUT_ARGS,
            input,
            GH_NETWORK_TIMEOUT,
        )
        .await,
    )
}

const CREATE_MUTATION: &str = "mutation($repoId:ID!,$categoryId:ID!,$title:String!,$body:String!){ createDiscussion(input:{repositoryId:$repoId, categoryId:$categoryId, title:$title, body:$body}){ discussion{ number url } } }";

/// Opens a discussion in the given category. Returns its number + URL.
#[tauri::command]
pub async fn gh_discussion_create(
    repo_path: String,
    repo_id: String,
    category_id: String,
    title: String,
    body: String,
) -> AppResult<PrRef> {
    let title = title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidArgument(
            "a discussion title is required".into(),
        ));
    }
    if category_id.is_empty() {
        return Err(AppError::InvalidArgument("a category is required".into()));
    }
    let input = create_input(&repo_id, &category_id, title, &body);
    let out = run_mutation_input(&repo_path, &input)
        .await
        .map_err(|e| timed_out_write(e, "GitHub", LandedWrite::Created("discussion")))?;
    created_discussion_ref(&out.stdout_lossy())
}

fn create_input(repo_id: &str, category_id: &str, title: &str, body: &str) -> String {
    graphql_input(
        CREATE_MUTATION,
        serde_json::json!({
            "repoId": repo_id,
            "categoryId": category_id,
            "title": title,
            "body": body,
        }),
    )
}

/// The created discussion's number and URL, or 0 and "" for what an empty or JSON reply
/// doesn't carry; a reply that isn't JSON is the `created_reply` error, since the
/// discussion may exist but nothing proves it.
fn created_discussion_ref(stdout: &str) -> AppResult<PrRef> {
    let value = crate::forge::created_reply(
        stdout,
        crate::forge::model::Provider::GitHub,
        "discussion",
        false,
    )?;
    let d = value.pointer("/data/createDiscussion/discussion");
    Ok(PrRef {
        number: d
            .and_then(|x| x.get("number"))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0),
        url: d
            .and_then(|x| x.get("url"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

const ADD_COMMENT_MUTATION: &str = "mutation($discussionId:ID!,$body:String!,$replyToId:ID){ addDiscussionComment(input:{discussionId:$discussionId, body:$body, replyToId:$replyToId}){ comment{ id } } }";

/// Adds a comment to a discussion. A non-empty `reply_to_id` (a top-level
/// comment's node id) makes it a threaded reply instead.
#[tauri::command]
pub async fn gh_discussion_add_comment(
    repo_path: String,
    discussion_id: String,
    body: String,
    reply_to_id: Option<String>,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let input = add_comment_input(&discussion_id, &body, reply_to_id.as_deref());
    run_mutation_input(&repo_path, &input)
        .await
        .map_err(|e| timed_out_write(e, "GitHub", LandedWrite::Posted))?;
    Ok(())
}

/// `replyToId` rides only when a non-empty reply target is given, so a top-level
/// comment sends no such variable.
fn add_comment_input(discussion_id: &str, body: &str, reply_to_id: Option<&str>) -> String {
    let mut variables = serde_json::json!({ "discussionId": discussion_id, "body": body });
    if let Some(reply) = reply_to_id.filter(|r| !r.is_empty()) {
        variables["replyToId"] = reply.into();
    }
    graphql_input(ADD_COMMENT_MUTATION, variables)
}

#[tauri::command]
pub async fn gh_discussion_mark_answer(repo_path: String, comment_id: String) -> AppResult<()> {
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){ markDiscussionCommentAsAnswer(input:{id:$id}){ clientMutationId } }",
            "-f",
            &format!("id={comment_id}"),
        ],
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn gh_discussion_unmark_answer(repo_path: String, comment_id: String) -> AppResult<()> {
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){ unmarkDiscussionCommentAsAnswer(input:{id:$id}){ clientMutationId } }",
            "-f",
            &format!("id={comment_id}"),
        ],
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn gh_discussion_update_comment(
    repo_path: String,
    comment_id: String,
    body: String,
) -> AppResult<()> {
    if body.trim().is_empty() {
        return Err(AppError::InvalidArgument("a comment is required".into()));
    }
    let input = update_comment_input(&comment_id, &body);
    run_mutation_input(&repo_path, &input)
        .await
        .map_err(|e| timed_out_write(e, "GitHub", LandedWrite::Saved("comment")))?;
    Ok(())
}

const UPDATE_COMMENT_MUTATION: &str = "mutation($id:ID!,$body:String!){ updateDiscussionComment(input:{commentId:$id, body:$body}){ comment{ id } } }";

fn update_comment_input(comment_id: &str, body: &str) -> String {
    graphql_input(
        UPDATE_COMMENT_MUTATION,
        serde_json::json!({ "id": comment_id, "body": body }),
    )
}

#[tauri::command]
pub async fn gh_discussion_delete_comment(repo_path: String, comment_id: String) -> AppResult<()> {
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){ deleteDiscussionComment(input:{id:$id}){ clientMutationId } }",
            "-f",
            &format!("id={comment_id}"),
        ],
    )
    .await?;
    Ok(())
}

/// Adds or removes the viewer's upvote on a discussion or comment (both are
/// Votable) by its node id.
#[tauri::command]
pub async fn gh_discussion_set_upvote(
    repo_path: String,
    subject_id: String,
    up: bool,
) -> AppResult<()> {
    let mutation = if up {
        "query=mutation($id:ID!){ addUpvote(input:{subjectId:$id}){ clientMutationId } }"
    } else {
        "query=mutation($id:ID!){ removeUpvote(input:{subjectId:$id}){ clientMutationId } }"
    };
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            mutation,
            "-f",
            &format!("id={subject_id}"),
        ],
    )
    .await?;
    Ok(())
}

const REACTIONS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ discussion(number:$number){ reactionGroups{ content viewerHasReacted reactors{ totalCount } } comments(first:100){ nodes{ id reactionGroups{ content viewerHasReacted reactors{ totalCount } } replies(first:100){ nodes{ id reactionGroups{ content viewerHasReacted reactors{ totalCount } } } } } } } } }";

/// Reactions for a discussion's body + every comment and reply (keyed by node
/// id). Reuses the issue reaction shape so the same ReactionBar + add/remove
/// mutations apply.
#[tauri::command]
pub async fn gh_discussion_reactions(repo_path: String, number: u64) -> AppResult<IssueReactions> {
    let (owner, name) = owner_name(&repo_path).await?;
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
            &format!("query={REACTIONS_QUERY}"),
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let value: serde_json::Value = serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("the reactions", format!("could not parse reactions: {e}")))?;
    let discussion = value.pointer("/data/repository/discussion");

    let body = map_reaction_groups(discussion.and_then(|d| d.get("reactionGroups")));
    let mut comments: HashMap<String, Vec<crate::github::issue::Reaction>> = HashMap::new();
    let mut record = |node: &serde_json::Value| {
        if let Some(id) = node.get("id").and_then(serde_json::Value::as_str) {
            let reactions = map_reaction_groups(node.get("reactionGroups"));
            if !reactions.is_empty() {
                comments.insert(id.to_string(), reactions);
            }
        }
    };
    if let Some(nodes) = discussion
        .and_then(|d| d.pointer("/comments/nodes"))
        .and_then(|n| n.as_array())
    {
        for node in nodes {
            record(node);
            if let Some(replies) = node.pointer("/replies/nodes").and_then(|n| n.as_array()) {
                for reply in replies {
                    record(reply);
                }
            }
        }
    }

    Ok(IssueReactions { body, comments })
}

/// Locks a discussion's conversation. `reason`, if given, is one of GitHub's
/// GraphQL LockReason values: OFF_TOPIC, TOO_HEATED, RESOLVED, SPAM.
#[tauri::command]
pub async fn gh_discussion_lock(
    repo_path: String,
    discussion_id: String,
    reason: Option<String>,
) -> AppResult<()> {
    let mut args = vec![
        "api".to_string(),
        "graphql".to_string(),
        "-f".to_string(),
        "query=mutation($id:ID!,$reason:LockReason){ lockLockable(input:{lockableId:$id, lockReason:$reason}){ clientMutationId } }".to_string(),
        "-f".to_string(),
        format!("id={discussion_id}"),
    ];
    if let Some(r) = reason.as_deref().filter(|r| !r.is_empty()) {
        if !matches!(r, "OFF_TOPIC" | "TOO_HEATED" | "RESOLVED" | "SPAM") {
            return Err(AppError::InvalidArgument(format!(
                "unknown lock reason: {r}"
            )));
        }
        args.push("-f".to_string());
        args.push(format!("reason={r}"));
    }
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run_mutation(&repo_path, &arg_refs).await?;
    Ok(())
}

#[tauri::command]
pub async fn gh_discussion_unlock(repo_path: String, discussion_id: String) -> AppResult<()> {
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){ unlockLockable(input:{lockableId:$id}){ clientMutationId } }",
            "-f",
            &format!("id={discussion_id}"),
        ],
    )
    .await?;
    Ok(())
}

/// Closes a discussion. `reason` is RESOLVED, OUTDATED, or DUPLICATE.
#[tauri::command]
pub async fn gh_discussion_close(
    repo_path: String,
    discussion_id: String,
    reason: String,
) -> AppResult<()> {
    let reason = match reason.as_str() {
        "" | "RESOLVED" => "RESOLVED",
        "OUTDATED" => "OUTDATED",
        "DUPLICATE" => "DUPLICATE",
        _ => {
            return Err(AppError::InvalidArgument(format!(
                "unknown close reason: {reason}"
            )));
        }
    };
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!,$reason:DiscussionCloseReason!){ closeDiscussion(input:{discussionId:$id, reason:$reason}){ clientMutationId } }",
            "-f",
            &format!("id={discussion_id}"),
            "-f",
            &format!("reason={reason}"),
        ],
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn gh_discussion_reopen(repo_path: String, discussion_id: String) -> AppResult<()> {
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){ reopenDiscussion(input:{discussionId:$id}){ clientMutationId } }",
            "-f",
            &format!("id={discussion_id}"),
        ],
    )
    .await?;
    Ok(())
}

/// Permanently deletes a discussion.
#[tauri::command]
pub async fn gh_discussion_delete(repo_path: String, discussion_id: String) -> AppResult<()> {
    run_mutation(
        &repo_path,
        &[
            "api",
            "graphql",
            "-f",
            "query=mutation($id:ID!){ deleteDiscussion(input:{id:$id}){ clientMutationId } }",
            "-f",
            &format!("id={discussion_id}"),
        ],
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The one function whose run Err maps through `discussion_write_error`.
    const MAPPED_IN: &str = "mutation_result";

    /// The writes that re-lead the generic hedge with their own noun, one map each.
    const RE_LEADS: [(&str, &str); 3] = [
        (
            "gh_discussion_create",
            "LandedWrite::Created(\"discussion\")",
        ),
        ("gh_discussion_add_comment", "LandedWrite::Posted"),
        (
            "gh_discussion_update_comment",
            "LandedWrite::Saved(\"comment\")",
        ),
    ];

    /// Discussion writes hedge a timeout in one place: `discussion_write_error` holds the
    /// generic `timed_out_write(` and is used once outside its definition, in `MAPPED_IN`,
    /// which both spawn forms end in; the only other `timed_out_write(`s are the
    /// `RE_LEADS` rows' own. Each control must flip.
    #[test]
    fn discussion_writes_hedge_their_timeout_in_one_place() {
        use crate::github::repo_meta::tests::wiring_body;
        let full = include_str!("discussion.rs").replace("\r\n", "\n");
        let holds = |full: &str| {
            let src = full.split("\nmod tests {").next().unwrap();
            let mapper = wiring_body(src, "discussion_write_error");
            let host = wiring_body(src, MAPPED_IN);
            let uses = src.matches("discussion_write_error").count();
            let spawns_end_in_it = [
                ("run_mutation", "run_gh("),
                ("run_mutation_input", "run_gh_input("),
            ]
            .iter()
            .all(|(name, spawn)| {
                let body = wiring_body(src, name);
                body.contains(spawn) && body.matches("mutation_result(").count() == 1
            });
            let re_led = RE_LEADS.iter().all(|(name, token)| {
                let body = wiring_body(src, name);
                body.matches("timed_out_write(").count() == 1
                    && body.contains(&format!("timed_out_write(e, \"GitHub\", {token})"))
            });
            src.matches("timed_out_write(").count() == 1 + RE_LEADS.len()
                && mapper.contains("timed_out_write(")
                && mapper.contains("discussion_scope_error(")
                && uses == 2
                && host.matches("discussion_write_error").count() == 1
                && spawns_end_in_it
                && re_led
        };
        assert!(holds(&full));
        let host = wiring_body(&full, MAPPED_IN);
        let unmapped = full.replacen(
            &host,
            &host.replace("discussion_write_error", "discussion_scope_error"),
            1,
        );
        assert!(!holds(&unmapped), "an unmapped run must flip");
        let doubled = full.replacen(
            "fn discussion_scope_error(",
            "fn x() { timed_out_write(); }\nfn discussion_scope_error(",
            1,
        );
        assert!(!holds(&doubled), "a second map must flip");
        let bypass = full.replacen("mutation_result(run_gh(", "Ok::<_, AppError>(run_gh(", 1);
        assert!(!holds(&bypass), "an argv run past the mapping must flip");
        for (name, token) in RE_LEADS {
            let body = wiring_body(&full, name);
            let site = format!(".map_err(|e| timed_out_write(e, \"GitHub\", {token}))");
            assert!(body.contains(&site), "{name}: {body}");
            let dropped = full.replacen(&body, &body.replacen(&site, "", 1), 1);
            assert!(!holds(&dropped), "{name}: a dropped re-lead must flip");
            let renamed = full.replacen(&body, &body.replacen(token, "LandedWrite::Changed", 1), 1);
            assert!(!holds(&renamed), "{name}: a swapped noun must flip");
        }
    }

    /// Each re-lead turns the generic hedge into its own nouned sentence, CLI line kept.
    #[test]
    fn discussion_writes_re_lead_a_timeout_with_their_noun() {
        let generic = || discussion_write_error(AppError::Timeout(30));
        let cli = "\nGitHub CLI timed out after 30s.";
        for (write, lead) in [
            (
                LandedWrite::Created("discussion"),
                "GitHub didn't answer in time, so the discussion may still have been created. Check for it before trying again.",
            ),
            (
                LandedWrite::Posted,
                "GitHub didn't answer in time, so your comment may still have been posted. Check the conversation before posting again.",
            ),
            (
                LandedWrite::Saved("comment"),
                "GitHub didn't answer in time, so your changes may still have been saved. Check the comment before saving again.",
            ),
        ] {
            let e = timed_out_write(generic(), "GitHub", write);
            assert!(matches!(e, AppError::WriteTimedOut(_)), "{e:?}");
            assert_eq!(e.to_string(), format!("{lead}{cli}"));
        }
    }

    /// The three text writes send one `{"query","variables"}` body on stdin whose
    /// variables carry each text field byte-for-byte.
    #[test]
    fn discussion_text_writes_send_their_variables_on_stdin() {
        let text = crate::github::pr::hostile_input::hostile_text();
        let parse = |s: String| serde_json::from_str::<serde_json::Value>(&s).unwrap();
        assert_eq!(
            parse(create_input("R_1", "DIC_1", "Title", &text)),
            serde_json::json!({"query": CREATE_MUTATION, "variables": {
                "repoId": "R_1", "categoryId": "DIC_1", "title": "Title", "body": text}}),
        );
        let top = serde_json::json!({"query": ADD_COMMENT_MUTATION, "variables": {
            "discussionId": "D_1", "body": text}});
        assert_eq!(parse(add_comment_input("D_1", &text, None)), top);
        assert_eq!(parse(add_comment_input("D_1", &text, Some(""))), top);
        assert_eq!(
            parse(add_comment_input("D_1", &text, Some("DC_1"))),
            serde_json::json!({"query": ADD_COMMENT_MUTATION, "variables": {
                "discussionId": "D_1", "body": text, "replyToId": "DC_1"}}),
        );
        assert_eq!(
            parse(update_comment_input("DC_1", &text)),
            serde_json::json!({"query": UPDATE_COMMENT_MUTATION, "variables": {
                "id": "DC_1", "body": text}}),
        );
        for doc in [
            CREATE_MUTATION,
            ADD_COMMENT_MUTATION,
            UPDATE_COMMENT_MUTATION,
        ] {
            assert!(doc.starts_with("mutation("), "{doc}");
        }
    }

    /// The text writes stay inside the stdin helper: no `-f` field, no direct spawn.
    #[test]
    fn discussion_text_writes_send_one_json_body() {
        use crate::github::repo_meta::tests::wiring_body;
        let full = include_str!("discussion.rs");
        let src = full.split("\nmod tests {").next().unwrap();
        let sends_json = |body: &str| {
            let flat = body.split_whitespace().collect::<Vec<_>>().join(" ");
            flat.contains("run_mutation_input(")
                && !flat.contains("\"-f\"")
                && !flat.contains("body=")
                && !flat.contains("run_gh(")
                && !flat.contains("run_gh_input(")
                && !flat.contains("run_mutation(")
        };
        for (name, _) in RE_LEADS {
            let body = wiring_body(src, name);
            assert!(sends_json(&body), "{name}: {body}");
            let direct =
                format!("{body}\nrun_gh_input(Some(&repo_path), &GRAPHQL_INPUT_ARGS, &input, t)");
            assert!(!sends_json(&direct), "{name}: a direct spawn must flip");
            let argv = format!(
                "{body}\nrun_gh(Some(repo_path), &[\"-f\", &format!(\"body={{body}}\")], t)"
            );
            assert!(!sends_json(&argv), "{name}: an argv field must flip");
        }
        let helper = wiring_body(src, "run_mutation_input");
        for token in ["run_gh_input(", "&GRAPHQL_INPUT_ARGS", "mutation_result("] {
            assert!(helper.contains(token), "{token}: {helper}");
        }
        assert!(wiring_body(src, "run_mutation").contains("mutation_result("));
    }

    #[test]
    fn created_discussion_ref_reads_what_the_reply_carries() {
        let full = r#"{"data":{"createDiscussion":{"discussion":{"number":5,"url":"https://github.com/o/r/discussions/5"}}}}"#;
        let got = created_discussion_ref(full).unwrap();
        assert_eq!(
            (got.number, got.url.as_str()),
            (5, "https://github.com/o/r/discussions/5")
        );
        for (reply, url) in [
            (r#"{"data":{"createDiscussion":null}}"#, ""),
            ("", ""),
            ("null", ""),
            (
                r#"{"data":{"createDiscussion":{"discussion":{"url":"u"}}}}"#,
                "u",
            ),
        ] {
            let got = created_discussion_ref(reply).unwrap();
            assert_eq!((got.number, got.url.as_str()), (0, url), "{reply:?}");
        }
        let hedge = "GitHub accepted the request but its reply couldn't be read, so the discussion may already exist. Check before creating it again.";
        for reply in ["not json", r#"{"data":{"createDiscussion":{"discuss"#] {
            let got = created_discussion_ref(reply)
                .map(|_| ())
                .map_err(|e| e.to_string());
            assert_eq!(got, Err(hedge.to_string()), "{reply:?}");
        }
        let tolerant = |body: &str| {
            body.contains("created_discussion_ref(") && !body.contains("gh_unreadable(")
        };
        let source = include_str!("discussion.rs");
        let body = crate::github::repo_meta::tests::wiring_body(source, "gh_discussion_create");
        assert!(tolerant(&body), "{body}");
        assert!(
            !tolerant(&format!("{body}\ngh_unreadable(x)")),
            "the control must flip"
        );
        // The reader reads only the run's `?`-unwrapped Ok, so a rejected write never
        // reaches it (the re-lead sits between the `.await` and its `?`).
        let after_run = |body: &str| {
            let run = body.find("run_mutation_input(");
            let reader = body.find("created_discussion_ref(");
            run.zip(reader).is_some_and(|(run, reader)| {
                run < reader && {
                    let between = &body[run..reader];
                    between.contains(".await") && between.contains(")?;")
                }
            })
        };
        assert!(after_run(&body), "{body}");
        let early = body
            .replacen("created_discussion_ref(", "@@reader@@", 1)
            .replacen("run_mutation_input(", "created_discussion_ref(", 1)
            .replacen("@@reader@@", "run_mutation_input(", 1);
        assert!(!after_run(&early), "a reader ahead of the run must flip");
        // The reader classifies through the one rule and parses nothing itself.
        let reader = crate::github::repo_meta::tests::wiring_body(source, "created_discussion_ref");
        // Converting the classified value (`from_value`) is not a parse of the reply.
        let one_rule = |body: &str| {
            let rest = body.replace("serde_json::from_value", "");
            body.matches("created_reply(").count() == 1
                && ![
                    "from_str",
                    "from_slice",
                    "from_reader(",
                    ".parse::<",
                    "serde_json::from_",
                ]
                .iter()
                .any(|token| rest.contains(token))
        };
        assert!(one_rule(&reader), "{reader}");
        assert!(!one_rule(&format!("{reader}\nserde_json::from_str(x)")));
        assert!(!one_rule(&format!("{reader}\nfrom_slice(x)")));
        assert!(!one_rule(&format!("{reader}\nserde_json::from_reader(x)")));
        assert!(!one_rule(&format!("{reader}\nfrom_reader(x)")));
        assert!(!one_rule(&format!("{reader}\nx.parse::<Value>()")));
        assert!(one_rule(&format!("{reader}\nserde_json::from_value(x)")));
        assert!(!one_rule(&reader.replace("created_reply(", "own_parse(")));
    }

    #[test]
    fn a_missing_scope_becomes_the_scope_sentence() {
        // A realistic GraphQL denial carries both substrings; the trailing two
        // pin each arm of the match on its own.
        for raw in [
            "GraphQL: Your token has not been granted the required scopes to execute this query. \
             The 'addDiscussionComment' field requires one of the following scopes: \
             ['write:discussion']",
            "error: the token is missing the write:discussion scope",
            "GraphQL: Your token has not been granted the required scopes.",
        ] {
            let AppError::Gh(msg) = discussion_scope_error(AppError::Gh(raw.into())) else {
                panic!("expected the Gh variant");
            };
            assert_eq!(msg, DISCUSSION_SCOPE_HINT);
        }
    }

    #[test]
    fn unrelated_failures_pass_through_untouched() {
        let AppError::Gh(msg) = discussion_scope_error(AppError::Gh(
            "GraphQL: Could not resolve to a Discussion with the number 999.".into(),
        )) else {
            panic!("expected the Gh variant");
        };
        assert_eq!(
            msg,
            "GraphQL: Could not resolve to a Discussion with the number 999."
        );
        assert!(matches!(
            discussion_scope_error(AppError::InvalidArgument("write:discussion".into())),
            AppError::InvalidArgument(_)
        ));
    }

    /// `category` — the one field here sourced from an untrusted boundary (MCP's
    /// `list_discussions` forwards it verbatim) — must ride `-f`, never `-F`: a
    /// leading `@` on `-F`'s value reads a host file and sends its contents to
    /// GitHub's API. `owner`/`name`/`first`/`after` are pre-validated or
    /// programmatically formatted, so their `-F`/`-f` choice is fixed by their
    /// GraphQL type instead.
    #[test]
    fn discussion_list_args_pins_every_field_flag() {
        let args = discussion_list_args("o", "r", 50, Some("DIC_kwABC"), None);
        let cat = args
            .iter()
            .position(|a| a == "category=DIC_kwABC")
            .expect("category present");
        assert_eq!(args[cat - 1], "-f", "category must ride -f: {args:?}");
        assert!(
            !args
                .windows(2)
                .any(|w| w[0] == "-F" && w[1].starts_with("category=")),
            "category must never ride -F (magic-@ file-read): {args:?}"
        );

        // Absent/empty category adds no field at all — the GraphQL variable stays
        // null, not an empty-string filter.
        for absent in [None, Some("")] {
            let args = discussion_list_args("o", "r", 50, absent, None);
            assert!(
                !args.iter().any(|a| a.starts_with("category=")),
                "{absent:?} must add no category field: {args:?}"
            );
        }

        // The cursor is likewise `-f` (server-opaque text) and absent on the first page.
        let paged = discussion_list_args("o", "r", 50, None, Some("cursor123"));
        let after = paged
            .iter()
            .position(|a| a == "after=cursor123")
            .expect("after present");
        assert_eq!(paged[after - 1], "-f", "after must ride -f: {paged:?}");
        assert!(!discussion_list_args("o", "r", 50, None, None)
            .iter()
            .any(|a| a.starts_with("after=")));

        // `first` is the one field that must stay `-F` — `$first:Int!` needs the
        // typed coercion. `owner`/`name` ride `-f`: they're `String!`, and `-F`'s
        // magic type conversion would coerce an all-digit or true/false/null-shaped
        // value into a non-string JSON type, which `String!` rejects.
        let args = discussion_list_args("o", "r", 50, None, None);
        for (field, want) in [("owner=o", "-f"), ("name=r", "-f"), ("first=50", "-F")] {
            let i = args
                .iter()
                .position(|a| a == field)
                .unwrap_or_else(|| panic!("{field} present"));
            assert_eq!(args[i - 1], want, "{field}: {args:?}");
        }

        // A real GitHub repo can be named entirely in digits (`gabrielecirulli/2048`)
        // or a magic-word owner/name — `-F` would coerce these into a JSON number
        // or boolean, which `$owner:String!`/`$name:String!` refuses. `-f` sends
        // them as JSON strings regardless of shape.
        let digit_named = discussion_list_args("gabrielecirulli", "2048", 50, None, None);
        for field in ["owner=gabrielecirulli", "name=2048"] {
            let i = digit_named
                .iter()
                .position(|a| a == field)
                .unwrap_or_else(|| panic!("{field} present"));
            assert_eq!(digit_named[i - 1], "-f", "{field}: {digit_named:?}");
        }
    }
}
