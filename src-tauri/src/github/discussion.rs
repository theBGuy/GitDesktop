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
    use crate::source_scan::{tokens, Kind, Node, Scan};

    const LABEL: &str = "github/discussion.rs";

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

    /// Discussion writes hedge a timeout in one place: `discussion_write_error` nests the
    /// generic `timed_out_write` inside its scope map and is named once outside its
    /// definition, in `MAPPED_IN`, the one map both spawn forms end in; the only other
    /// hedges are the `RE_LEADS` rows' own, each on its run's `map_err`. The clauses run
    /// stricter-first, so each control names its own. Each control must flip.
    #[test]
    fn discussion_writes_hedge_their_timeout_in_one_place() {
        use crate::github::repo_meta::tests::wiring_body;
        let full = include_str!("discussion.rs").replace("\r\n", "\n");
        let holds = |full: &str| -> Result<(), String> {
            let src = full.split("\nmod tests {").next().unwrap();
            let of = |name: &str| Scan::of_fn(LABEL, src, name);
            let mapper = of("discussion_write_error");
            let hedges = mapper.reach("timed_out_write");
            let nested = hedges.len() == 1
                && hedges.first().is_some_and(|h| {
                    h.kind() == Kind::Call
                        && h.is_named("timed_out_write")
                        && mapper.calls("discussion_scope_error").iter().any(|s| {
                            s.args().len() == 1 && s.arg(0).is_some_and(|a| a.at() == h.at())
                        })
                });
            if !nested {
                return Err("mapper: discussion_write_error".into());
            }
            // A run read by token shape panics on its chain read (none today), failing closed.
            for (name, token) in RE_LEADS {
                let body = of(name);
                let (hedges, runs) = (
                    body.reach("timed_out_write"),
                    body.reach("run_mutation_input"),
                );
                let led = hedges.len() == 1
                    && runs.len() == 1
                    && hedges.first().zip(runs.first()).is_some_and(|(h, run)| {
                        h.path() == "timed_out_write"
                            && h.args_are(&["e", "\"GitHub\"", token])
                            && run.path() == "run_mutation_input"
                            && run.chain_names() == ["await", "map_err", "?"]
                            && run.chain().get(1).is_some_and(|m| {
                                m.args().len() == 1
                                    && m.arg(0).is_some_and(|c| {
                                        c.text().starts_with("| e |")
                                            && c.body().is_some_and(|b| b.at() == h.at())
                                    })
                            })
                    });
                if !led {
                    return Err(format!("re-leads: {name}"));
                }
            }
            for (name, spawn) in [
                ("run_mutation", "run_gh"),
                ("run_mutation_input", "run_gh_input"),
            ] {
                let body = of(name);
                let maps = body.reach("mutation_result");
                let ends = maps.len() == 1
                    && maps.first().is_some_and(|m| {
                        m.kind() == Kind::Call
                            && m.is_named("mutation_result")
                            && !body.calls(spawn).within(&m).is_empty()
                    });
                if !ends {
                    return Err(format!("spawns end in the map: {name}"));
                }
            }
            if of(MAPPED_IN).idents("discussion_write_error").len() != 1 {
                return Err(format!("host maps: {MAPPED_IN}"));
            }
            // The definition and the one use in `MAPPED_IN`.
            let whole = Scan::file(LABEL, src);
            if whole.idents("discussion_write_error").len() != 2 {
                return Err("one use".into());
            }
            if whole.reach("timed_out_write").len() != 1 + RE_LEADS.len() {
                return Err("four hedges".into());
            }
            Ok(())
        };
        if let Err(clause) = holds(&full) {
            panic!("{LABEL}: {clause}");
        }
        let flips = |mutant: &str, what: &str, clause: &str| {
            assert_ne!(mutant, full, "{LABEL}: {what}");
            let got = holds(mutant).expect_err(&format!("{LABEL}: {what} must flip"));
            assert_eq!(got, clause, "{LABEL}: {what}");
        };
        let label = |name: &str| format!("{LABEL}: {name}");
        // An edit reaches only fn `name`'s open text, so a control cannot move another fn.
        let in_fn = |name: &str, edit: &dyn Fn(&str) -> String| {
            let body = open_text(&Scan::of_fn(LABEL, &full, name));
            full.replacen(&body, &edit(&body), 1)
        };
        let host = wiring_body(&full, MAPPED_IN);
        let unmapped = full.replacen(
            &host,
            &host.replace("discussion_write_error", "discussion_scope_error"),
            1,
        );
        flips(&unmapped, "an unmapped run", "host maps: mutation_result");
        let remapped = in_fn(MAPPED_IN, &|b| {
            appended(&label(MAPPED_IN), b, "let _ = discussion_write_error")
        });
        flips(
            &remapped,
            "a second map in the host",
            "host maps: mutation_result",
        );
        let method = full.replacen(
            "fn discussion_scope_error(",
            "fn x() { y.timed_out_write(); }\nfn discussion_scope_error(",
            1,
        );
        flips(&method, "a hedge method", "four hedges");
        let doubled = full.replacen(
            "fn discussion_scope_error(",
            "fn x() { timed_out_write(); }\nfn discussion_scope_error(",
            1,
        );
        flips(&doubled, "a second map", "four hedges");
        let reused = full.replacen(
            "fn discussion_scope_error(",
            "fn x() { let _ = discussion_write_error; }\nfn discussion_scope_error(",
            1,
        );
        flips(&reused, "a second use", "one use");
        let bypass = full.replacen("mutation_result(run_gh(", "Ok::<_, AppError>(run_gh(", 1);
        flips(
            &bypass,
            "an argv run past the mapping",
            "spawns end in the map: run_mutation",
        );
        let outside = full.replacen(
            "    mutation_result(\n        run_gh_input(",
            "    mutation_result(prior);\n    drop(\n        run_gh_input(",
            1,
        );
        flips(
            &outside,
            "a stdin run outside the map",
            "spawns end in the map: run_mutation_input",
        );
        let nested = full.replacen(
            "discussion_scope_error(timed_out_write(e, \"GitHub\", LandedWrite::Changed))",
            "timed_out_write(discussion_scope_error(e), \"GitHub\", LandedWrite::Changed)",
            1,
        );
        let mapper = "mapper: discussion_write_error";
        flips(&nested, "a hedge outside the scope map", mapper);
        let twice = in_fn("discussion_write_error", &|b| {
            appended(&label("discussion_write_error"), b, "timed_out_write(a)")
        });
        flips(&twice, "a second hedge in the mapper", mapper);
        let suffixed = full.replacen(
            "discussion_scope_error(timed_out_write(",
            "discussion_scope_error(xtimed_out_write(",
            1,
        );
        flips(&suffixed, "a suffix-named hedge in the mapper", mapper);
        let method = full.replacen(
            "discussion_scope_error(timed_out_write(",
            "discussion_scope_error(e.timed_out_write(",
            1,
        );
        flips(&method, "a hedge method in the mapper", mapper);
        let second = full.replacen(
            "discussion_scope_error(timed_out_write(e, \"GitHub\", LandedWrite::Changed))",
            "discussion_scope_error(timed_out_write(e, \"GitHub\", LandedWrite::Changed), e)",
            1,
        );
        flips(&second, "a second scope-map argument", mapper);
        let suffixed = in_fn("run_mutation", &|b| {
            b.replacen("mutation_result(", "xmutation_result(", 1)
        });
        flips(
            &suffixed,
            "a suffix-named map",
            "spawns end in the map: run_mutation",
        );
        let method = in_fn("run_mutation", &|b| {
            b.replacen("mutation_result(", "x.mutation_result(", 1)
        });
        flips(
            &method,
            "a map method",
            "spawns end in the map: run_mutation",
        );
        let remapped = in_fn("run_mutation_input", &|b| {
            appended(&label("run_mutation_input"), b, "mutation_result(x)")
        });
        flips(
            &remapped,
            "a second map",
            "spawns end in the map: run_mutation_input",
        );
        for (name, token) in RE_LEADS {
            let site = format!(".map_err(|e| timed_out_write(e, \"GitHub\", {token}))");
            let lead = format!("re-leads: {name}");
            let at = label(name);
            for (edit, what) in [
                (
                    &(|b: &str| {
                        appended(
                            &at,
                            b,
                            "timed_out_write(e, \"GitHub\", LandedWrite::Posted)",
                        )
                    }) as &dyn Fn(&str) -> String,
                    "a second hedge",
                ),
                (
                    &|b: &str| {
                        let extra =
                            format!(".map_err(|e| timed_out_write(e, \"GitHub\", {token}), x)");
                        b.replacen(&site, &extra, 1)
                    },
                    "a second map_err argument",
                ),
                (
                    &|b: &str| b.replacen("|e| timed_out_write(", "|e| forge::timed_out_write(", 1),
                    "a path-qualified hedge",
                ),
                (
                    &|b: &str| b.replacen("run_mutation_input(", "xrun_mutation_input(", 1),
                    "a suffix-named run",
                ),
                (
                    &|b: &str| b.replacen(&format!("{site}?"), &site, 1),
                    "a run left wrapped",
                ),
                (
                    &|b: &str| {
                        let held = format!(
                            ".map_err(|e| {{ let x = timed_out_write(e, \"GitHub\", {token}); x }})"
                        );
                        b.replacen(&site, &held, 1)
                    },
                    "a hedge off the closure's body",
                ),
                (
                    &|b: &str| b.replacen("|e| timed_out_write(", "|err| timed_out_write(", 1),
                    "a map closure of another parameter",
                ),
                (
                    &|b: &str| b.replacen("|e| timed_out_write(", "move |e| timed_out_write(", 1),
                    "a `move` map closure",
                ),
            ] {
                flips(&in_fn(name, edit), &format!("{name}: {what}"), &lead);
            }
            let dropped = in_fn(name, &|b| b.replacen(&site, "", 1));
            flips(
                &dropped,
                &format!("{name}: a dropped re-lead"),
                &format!("re-leads: {name}"),
            );
            let renamed = in_fn(name, &|b| b.replacen(token, "LandedWrite::Changed", 1));
            flips(
                &renamed,
                &format!("{name}: a swapped noun"),
                &format!("re-leads: {name}"),
            );
            let rerun = in_fn(name, &|b| appended(&at, b, "run_mutation_input(a, b)"));
            flips(
                &rerun,
                &format!("{name}: a second run"),
                &format!("re-leads: {name}"),
            );
        }
        // A string spelling the markers satisfies, counts toward and moves nothing, in a
        // re-lead fn and in the host of each per-fn clause.
        let decoy = "let _ = \"timed_out_write(e) discussion_write_error mutation_result(x) run_mutation_input(a, b)\"";
        for name in [
            "gh_discussion_create",
            MAPPED_IN,
            "run_mutation_input",
            "run_mutation",
        ] {
            let decoyed = in_fn(name, &|b| appended(&label(name), b, decoy));
            assert_ne!(decoyed, full, "{LABEL}: {name}: decoy");
            assert_eq!(
                holds(&decoyed),
                Ok(()),
                "{LABEL}: {name}: a decoy literal must not flip"
            );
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
        let full = include_str!("discussion.rs");
        let src = full.split("\nmod tests {").next().unwrap();
        // The `-f` and `body=` clauses read literal values, so a field built by code alone
        // (`body=x` unspaced) is not seen; rustfmt never leaves one.
        let sends_json = |s: &Scan| -> Result<(), String> {
            if s.calls("run_mutation_input").is_empty() {
                return Err("stdin helper".into());
            }
            if s.lits().iter().any(|l| l.value() == Some("-f")) {
                return Err("no -f".into());
            }
            if s.lits()
                .iter()
                .any(|l| l.value().is_some_and(|v| v.contains("body=")))
            {
                return Err("no body= field".into());
            }
            for spawn in ["run_gh", "run_gh_input", "run_mutation"] {
                if !s.reach(spawn).is_empty() {
                    return Err(format!("no direct spawn: {spawn}"));
                }
            }
            Ok(())
        };
        // A control must change the text and fail exactly its named clause, so it cannot
        // flip for an unrelated reason.
        let flips = |check: &dyn Fn(&Scan) -> Result<(), String>,
                     scan: &Scan,
                     mutant: &str,
                     what: &str,
                     clause: &str| {
            let label = scan.label();
            assert_ne!(mutant, open_text(scan), "{label}: {what}");
            let got =
                check(&Scan::body(label, mutant)).expect_err(&format!("{label}: {what} must flip"));
            assert_eq!(got, clause, "{label}: {what}");
        };
        for (name, _) in RE_LEADS {
            let scan = Scan::of_fn(LABEL, src, name);
            if let Err(clause) = sends_json(&scan) {
                panic!("{}: {clause}", scan.label());
            }
            let body = open_text(&scan);
            for (stmt, what, clause) in [
                (
                    "run_gh_input(Some(&repo_path), &GRAPHQL_INPUT_ARGS, &input, t)",
                    "a direct spawn",
                    "no direct spawn: run_gh_input",
                ),
                (
                    "run_gh(Some(repo_path), &[\"-f\", &format!(\"body={body}\")], t)",
                    "an argv field",
                    "no -f",
                ),
                ("args.push(\"-f\")", "a pushed -f", "no -f"),
                ("let _ = \"body=x\"", "a body= field", "no body= field"),
                (
                    "run_gh(Some(repo_path), &args, t)",
                    "an argv spawn",
                    "no direct spawn: run_gh",
                ),
                (
                    "run_mutation(&repo_path, &args)",
                    "an argv mutation",
                    "no direct spawn: run_mutation",
                ),
            ] {
                let mutant = appended(scan.label(), &body, stmt);
                flips(&sends_json, &scan, &mutant, what, clause);
            }
            let renamed = body.replacen("run_mutation_input(", "other_input(", 1);
            flips(
                &sends_json,
                &scan,
                &renamed,
                "a renamed helper",
                "stdin helper",
            );
            let method = appended(scan.label(), &body, "x.run_gh(y)");
            flips(
                &sends_json,
                &scan,
                &method,
                "a spawn method",
                "no direct spawn: run_gh",
            );
        }
        let ends_in_map = |s: &Scan| -> Result<(), String> {
            if s.calls("mutation_result").is_empty() {
                return Err("mutation result".into());
            }
            Ok(())
        };
        let helper_holds = |s: &Scan| -> Result<(), String> {
            let spawns = s.reach("run_gh_input");
            if spawns.len() != 1 {
                return Err("one spawn".into());
            }
            let on_spawn = spawns.first().is_some_and(|c| {
                c.kind() == Kind::Call
                    && c.is_named("run_gh_input")
                    && c.arg(1).is_some_and(|a| a.is("&GRAPHQL_INPUT_ARGS"))
            });
            if !on_spawn {
                return Err("const on the spawn".into());
            }
            ends_in_map(s)
        };
        let helper = Scan::of_fn(LABEL, src, "run_mutation_input");
        if let Err(clause) = helper_holds(&helper) {
            panic!("{}: {clause}", helper.label());
        }
        let body = open_text(&helper);
        let elsewhere = appended(
            helper.label(),
            &body.replacen("&GRAPHQL_INPUT_ARGS", "&OTHER_ARGS", 1),
            "let _ = &GRAPHQL_INPUT_ARGS",
        );
        flips(
            &helper_holds,
            &helper,
            &elsewhere,
            "a const off the spawn",
            "const on the spawn",
        );
        let twice = appended(helper.label(), &body, "run_gh_input(a)");
        flips(
            &helper_holds,
            &helper,
            &twice,
            "a second spawn",
            "one spawn",
        );
        let suffixed = body.replacen("run_gh_input(", "xrun_gh_input(", 1);
        flips(
            &helper_holds,
            &helper,
            &suffixed,
            "a suffix-named spawn",
            "const on the spawn",
        );
        let method = body.replacen("run_gh_input(", "x.run_gh_input(", 1);
        flips(
            &helper_holds,
            &helper,
            &method,
            "a spawn method",
            "const on the spawn",
        );
        let unmapped = body.replacen("mutation_result(", "Ok::<_, AppError>(", 1);
        flips(
            &helper_holds,
            &helper,
            &unmapped,
            "an unmapped spawn",
            "mutation result",
        );
        let argv = Scan::of_fn(LABEL, src, "run_mutation");
        if let Err(clause) = ends_in_map(&argv) {
            panic!("{}: {clause}", argv.label());
        }
        let bypass = open_text(&argv).replacen("mutation_result(", "Ok::<_, AppError>(", 1);
        flips(
            &ends_in_map,
            &argv,
            &bypass,
            "an unmapped spawn",
            "mutation result",
        );
        // A string spelling the markers satisfies, counts toward and moves nothing.
        let scan = Scan::of_fn(LABEL, src, RE_LEADS[0].0);
        let decoyed = appended(
            scan.label(),
            &open_text(&scan),
            "let _ = \"run_gh(x) run_gh_input(x) run_mutation(x)\"",
        );
        assert_eq!(
            sends_json(&Scan::body(scan.label(), &decoyed)),
            Ok(()),
            "{}: a decoy literal must not flip",
            scan.label()
        );
        let decoyed = appended(helper.label(), &unmapped, "let _ = \"mutation_result(x)\"");
        flips(
            &helper_holds,
            &helper,
            &decoyed,
            "a decoy beside an unmapped spawn",
            "mutation result",
        );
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
        let source = include_str!("discussion.rs");
        let check = |name: &str, f: &dyn Fn(&Scan) -> Result<(), String>| {
            let scan = Scan::of_fn(LABEL, source, name);
            if let Err(clause) = f(&scan) {
                panic!("{}: {clause}", scan.label());
            }
            scan
        };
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
        let tolerant = |s: &Scan| -> Result<(), String> {
            if s.calls("created_discussion_ref").is_empty() {
                return Err("reader call".into());
            }
            if !s.reach("gh_unreadable").is_empty() {
                return Err("no gh_unreadable".into());
            }
            Ok(())
        };
        let create = check("gh_discussion_create", &tolerant);
        let body = open_text(&create);
        let unreadable = appended(create.label(), &body, "gh_unreadable(x)");
        flips(
            &tolerant,
            &create,
            &unreadable,
            "an unreadable map",
            "no gh_unreadable",
        );
        let unread = body.replacen("created_discussion_ref(", "other_ref(", 1);
        flips(
            &tolerant,
            &create,
            &unread,
            "a renamed reader",
            "reader call",
        );
        // The reader reads only the run's `?`-unwrapped Ok, so a rejected write never reaches it
        // (the re-lead sits between the `.await` and its `?`).
        // The first run and reader of any suffix are read, and that run must be a
        // `run_mutation_input` call.
        // A run read by token shape panics on its `chain_names()` read (none today), failing
        // closed.
        let after_run = |s: &Scan| -> Result<(), String> {
            let (Some(run), Some(reader)) = (
                s.reach("run_mutation_input").first(),
                s.reach("created_discussion_ref").first(),
            ) else {
                return Err("reader after the run".into());
            };
            if run.at().start >= reader.at().start {
                return Err("reader after the run".into());
            }
            if run.kind() != Kind::Call || !run.is_named("run_mutation_input") {
                return Err("the first run is a run_mutation_input call".into());
            }
            let chain = run.chain_names();
            if chain.first().map(String::as_str) != Some("await")
                || chain.last().map(String::as_str) != Some("?")
            {
                return Err("run awaited then unwrapped".into());
            }
            if chain != ["await", "map_err", "?"] {
                return Err("the run's `?` follows its `map_err`".into());
            }
            let Some(stmt) = run.stmt() else {
                return Err("run statement ends at its ?".into());
            };
            // The Try is the statement's whole expression, so no wrapper reads the run.
            let unwrapped = run.chain().last().map(|q| q.at());
            if !stmt.has_semi()
                || stmt.expr().map(|e| e.at()) != unwrapped
                || stmt.else_body().is_some()
            {
                return Err("run statement ends at its ?".into());
            }
            if reader.at().start < stmt.at().end {
                return Err("reader after the run's statement".into());
            }
            Ok(())
        };
        if let Err(clause) = after_run(&create) {
            panic!("{}: {clause}", create.label());
        }
        let early = body
            .replacen("created_discussion_ref(", "@@reader@@", 1)
            .replacen("run_mutation_input(", "created_discussion_ref(", 1)
            .replacen("@@reader@@", "run_mutation_input(", 1);
        flips(
            &after_run,
            &create,
            &early,
            "a reader ahead of the run",
            "reader after the run",
        );
        let kept = body.replacen(")))?;", ")));", 1);
        flips(
            &after_run,
            &create,
            &kept,
            "an un-unwrapped run",
            "run awaited then unwrapped",
        );
        let wrapped = body
            .replacen(
                "let out = run_mutation_input(",
                "let out = Some(run_mutation_input(",
                1,
            )
            .replacen(")))?;", ")))?);", 1);
        flips(
            &after_run,
            &create,
            &wrapped,
            "a wrapped run",
            "run statement ends at its ?",
        );
        let unmapped = body.replacen(
            ".map_err(|e| timed_out_write(e, \"GitHub\", LandedWrite::Created(\"discussion\")))?;",
            "?;",
            1,
        );
        flips(
            &after_run,
            &create,
            &unmapped,
            "a run without its mapper",
            "the run's `?` follows its `map_err`",
        );
        let summed = body.replacen(
            "let out = run_mutation_input(",
            "let out = x + run_mutation_input(",
            1,
        );
        flips(
            &after_run,
            &create,
            &summed,
            "a run inside a larger initializer",
            "run statement ends at its ?",
        );
        let inside = body.replacen(
            "run_mutation_input(&repo_path, &input)",
            "run_mutation_input(&repo_path, &created_discussion_ref(&input))",
            1,
        );
        flips(
            &after_run,
            &create,
            &inside,
            "a reader inside the run",
            "reader after the run's statement",
        );
        let run_at = "let out = run_mutation_input(";
        for (from, to, what, clause) in [
            (
                "run_mutation_input(&repo_path, &input)",
                "run_mutation_input(&repo_path, &input).clone()",
                "a run read before its await",
                "run awaited then unwrapped",
            ),
            (
                run_at,
                "let _ = xrun_mutation_input(a);\n    let out = run_mutation_input(",
                "an earlier suffix-named run",
                "the first run is a run_mutation_input call",
            ),
            (
                run_at,
                "let _ = x.run_mutation_input(a).await?;\n    let out = run_mutation_input(",
                "an earlier method run",
                "the first run is a run_mutation_input call",
            ),
            (
                run_at,
                "let _ = xrun_mutation_input(a).await?;\n    let out = run_mutation_input(",
                "an earlier longer-named run",
                "the first run is a run_mutation_input call",
            ),
            (
                run_at,
                "let _ = xcreated_discussion_ref(a);\n    let out = run_mutation_input(",
                "an earlier suffix-named reader",
                "reader after the run",
            ),
        ] {
            flips(
                &after_run,
                &create,
                &body.replacen(from, to, 1),
                what,
                clause,
            );
        }
        let blocked = body
            .replacen(run_at, "let out = { run_mutation_input(", 1)
            .replacen(")))?;", ")))? };", 1);
        flips(
            &after_run,
            &create,
            &blocked,
            "a run as a block's tail",
            "run statement ends at its ?",
        );
        let let_else = body.replacen(")))?;", ")))? else { todo!() };", 1);
        flips(
            &after_run,
            &create,
            &let_else,
            "a let-else run",
            "run statement ends at its ?",
        );
        let ahead = body.replacen(
            run_at,
            "let _ = \"created_discussion_ref(x)\";\n    let out = run_mutation_input(",
            1,
        );
        assert_ne!(ahead, body, "{}: a decoy ahead of the run", create.label());
        assert_eq!(
            after_run(&Scan::body(create.label(), &ahead)),
            Ok(()),
            "{}: a decoy ahead of the run must not flip",
            create.label()
        );
        let method = appended(create.label(), &body, "x.gh_unreadable(y)");
        flips(
            &tolerant,
            &create,
            &method,
            "an unreadable method",
            "no gh_unreadable",
        );
        // A reader fn classifies its reply through the one rule and parses nothing itself, the rule
        // the bitbucket.rs, gitlab.rs and issue.rs readers are held to: no `parse` method call and
        // no reader.
        // A reader is a code identifier path (a call, a method, a path passed as a value, a `use`,
        // a type or an attribute) whose spelling contains `from_str`, `from_slice` or
        // `serde_json::from_`, except a spelling ending in `serde_json::from_value` (converting the
        // classified value is not a parse) whose segments ahead of that ending name none of them,
        // or a node whose name contains `from_reader`.
        let reads = |n: &Node| n.name().contains("from_reader");
        let named = |s: &Scan| {
            ["from_str", "from_slice", "serde_json::from_"]
                .iter()
                .flat_map(|r| s.idents(r))
                .any(|at| {
                    let spelled = tokens(&s.text()[at]);
                    spelled
                        .strip_suffix(&tokens("serde_json::from_value"))
                        .is_none_or(|ahead| {
                            ["from_str", "from_slice", "serde_json::from_"]
                                .iter()
                                .any(|r| ahead.contains(&tokens(r)))
                        })
                })
        };
        let one_rule = |s: &Scan| -> Result<(), String> {
            let n = s.reach("created_reply").len();
            if n != 1 {
                return Err(format!("expected one `created_reply` in reach, found {n}"));
            }
            if s.nodes().iter().any(|n| reads(&n)) {
                return Err("a reader node parses the reply".into());
            }
            if named(s) {
                return Err("a reader is named in code".into());
            }
            if !s.methods("parse").is_empty() {
                return Err("a `parse` method call".into());
            }
            Ok(())
        };
        let reader = check("created_discussion_ref", &one_rule);
        let text = open_text(&reader);
        let (parses, named_in_code) = (
            "a reader node parses the reply",
            "a reader is named in code",
        );
        for (stmt, clause) in [
            ("serde_json::from_str(x)", named_in_code),
            ("from_slice(x)", named_in_code),
            ("from_str_adapter::serde_json::from_value(x)", named_in_code),
            ("serde_json::from_reader(x)", parses),
            ("from_reader(x)", parses),
            ("let _ = from_reader", parses),
            ("x.map(from_reader)", parses),
            ("x.map(serde_json::from_str)", named_in_code),
            ("use serde_json::from_str", named_in_code),
            ("use serde_json::from_slice", named_in_code),
            ("x.parse::<Value>()", "a `parse` method call"),
            ("x.parse()", "a `parse` method call"),
            (
                "x.created_reply(y)",
                "expected one `created_reply` in reach, found 2",
            ),
            ("serde_json::from_bytes(x)", named_in_code),
            ("from_str(x)", named_in_code),
            ("use simd_json::from_slice", named_in_code),
            ("use simd_json::from_str", named_in_code),
            ("use serde_json::from_bytes", named_in_code),
        ] {
            let mutant = appended(reader.label(), &text, stmt);
            flips(&one_rule, &reader, &mutant, stmt, clause);
        }
        let converted = appended(reader.label(), &text, "serde_json::from_value(x)");
        assert_eq!(
            one_rule(&Scan::body(reader.label(), &converted)),
            Ok(()),
            "{}: a conversion is not a parse",
            reader.label()
        );
        let imported = appended(reader.label(), &text, "use serde_json::from_value");
        assert_eq!(
            one_rule(&Scan::body(reader.label(), &imported)),
            Ok(()),
            "{}: a conversion's import is not a parse",
            reader.label()
        );
        let spaced = appended(reader.label(), &text, "serde_json :: from_value(x)");
        assert_eq!(
            one_rule(&Scan::body(reader.label(), &spaced)),
            Ok(()),
            "{}: a spaced conversion is not a parse",
            reader.label()
        );
        let own = text.replacen("created_reply(", "own_parse(", 1);
        flips(
            &one_rule,
            &reader,
            &own,
            "an own parse",
            "expected one `created_reply` in reach, found 0",
        );
        // A string spelling the markers satisfies, counts toward and moves nothing.
        let decoy = "let _ = \"serde_json::from_str(x) from_reader x.parse() created_reply(x) gh_unreadable(x)\"";
        let decoyed = appended(reader.label(), &text, decoy);
        assert_eq!(
            one_rule(&Scan::body(reader.label(), &decoyed)),
            Ok(()),
            "{}: a decoy literal must not flip",
            reader.label()
        );
        let decoyed = appended(reader.label(), &own, decoy);
        flips(
            &one_rule,
            &reader,
            &decoyed,
            "a decoy beside an own parse",
            "expected one `created_reply` in reach, found 0",
        );
        let decoyed = appended(create.label(), &body, decoy);
        assert_eq!(
            tolerant(&Scan::body(create.label(), &decoyed)),
            Ok(()),
            "{}: a decoy literal must not flip",
            create.label()
        );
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
