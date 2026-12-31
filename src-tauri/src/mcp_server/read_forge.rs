//! Forge / CI READ tools (always available; no opt-in flag).
//!
//! The read-only tools that hit the repository's forge — PRs, issues, and CI runs
//! /logs — routed through the forge abstraction (`crate::forge::forge_*`), which
//! dispatches by the repo's git host, so one tool set serves GitHub, GitLab, and
//! Bitbucket. Each requires the matching authenticated CLI/credential (GitHub `gh`,
//! GitLab `glab`, Bitbucket a stored API token) and hits the network. GitHub behavior
//! and serialized JSON are unchanged from the prior `gh_*`-only surface. Bitbucket's
//! native issue tracker is deprecated, so the issue tools return an actionable error
//! there (GitHub and GitLab only).

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::{schemars, tool, tool_router, ErrorData as McpError};

use super::{
    app_err, cap_head, cap_hunk_lines, cap_tail, json_result, json_result_untrusted,
    text_result_untrusted, GitDesktopMcp, JobIdArg, NumberArg, RunIdArg, GH_TEXT_MAX_BYTES,
    HUNK_MAX_LINES, TAIL_CUT_MARK,
};

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct RunListArgs {
    /// Max runs to return (default 20).
    #[serde(default)]
    limit: Option<u32>,
    /// Limit to a branch name.
    #[serde(default)]
    branch: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct PrListArgs {
    /// "open" (default), "closed" (everything not open: merged and closed without
    /// merging), "merged" (merged only), or "unmerged" (closed without merging).
    #[serde(default)]
    state: Option<String>,
    /// Max pull requests to return. Omit for the provider default: GitHub ~30;
    /// GitLab open 100, closed up to 100 per state (closed and merged, 200 total),
    /// merged or unmerged up to 100 (one state each), newest-created first;
    /// Bitbucket a full page.
    /// With `limit`, GitHub returns up to 1000 and Bitbucket up to 50. GitLab
    /// reads up to 500 per state, newest-created first: open, merged and unmerged
    /// read one state each, and closed reads both closed and merged. GitLab open
    /// past that horizon returns up to the newest min(limit, 500); MRs opened or
    /// closed during the walk can leave it a few rows short. When a closed,
    /// merged or unmerged state needs a sixth page to cover `limit`, the call
    /// returns at most the newest min(limit, 500) rows overall and usually stops
    /// short of that, because rows sharing the cutoff's creation time are left
    /// out. Neither response marks a capped list. Otherwise a GitLab closed call
    /// can return up to `limit` rows across both states.
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct IssueListArgs {
    /// "open" (default) or "closed".
    #[serde(default)]
    state: Option<String>,
    /// Max issues to return. Omit for the provider default (GitHub ~30; GitLab a full page).
    #[serde(default)]
    limit: Option<u32>,
}

/// A run's failed-step logs under this server's cap, still naming the job a cut
/// GitHub log starts in.
fn cap_failed_logs(logs: String) -> String {
    crate::github::actions::cap_run_log(logs, GH_TEXT_MAX_BYTES, TAIL_CUT_MARK)
}

/// Default for `PrCommentsArgs::include_diff_hunk`: include the (capped) hunk.
fn default_true() -> bool {
    true
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct PrCommentsArgs {
    /// The pull request number.
    number: u64,
    /// Include each review thread's `diffHunk` code-context excerpt, capped to the
    /// last few lines (default true). Set false to drop hunks entirely — useful when
    /// you only need the threads' structure (path, line, resolution, replies).
    #[serde(default = "default_true")]
    include_diff_hunk: bool,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct PrDiffArgs {
    /// The pull request number.
    number: u64,
    // One doc line: schemars keeps a doc comment's line breaks in the description.
    /// A changed file's repo-relative path (either side of a rename), plain or in git's quoted form of the path itself, with its quotes and without the a/ or b/ prefix; a file whose own name is a fully quoted string, or blank, takes the quoted form, as the diff's markers spell it. Omit it for the whole diff from its start.
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct TagArg {
    /// The release's git tag (e.g. "v1.2.0"), as returned by list_releases.
    tag: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DiscussionListArgs {
    /// Optional category node id (from list_discussion_categories) to filter by;
    /// omit for all categories.
    #[serde(default)]
    category: Option<String>,
}

/// Classify a git host into the neutral provider tag, GitHub-or-not being all that
/// the discussion gate cares about. Pure so it's unit-testable without a repo —
/// mirrors the classification `generate::provider_tag` runs (host →
/// `provider_tag_for_host`), returning whether the host is GitHub.
///
/// `None` from `provider_tag_for_host` means an unrecognized host, which the app
/// treats as GitHub throughout — so it's GitHub here too (the `gh` discussion calls
/// surface their own actionable error if that guess is wrong).
fn host_is_github(host: &str, glab_hosts: &[String]) -> bool {
    matches!(
        crate::forge::provider_tag_for_host(host, glab_hosts),
        Some("github") | None
    )
}

/// The refusal a GitHub-only tool family gives on another provider's remote.
/// `feature` is the family's plural noun ("Discussions", "Projects").
pub(super) fn github_only_message(feature: &str, provider: &str) -> String {
    format!("{feature} are a GitHub feature — this repository's remote is {provider}.")
}

/// Guard for the GitHub-only discussion tools — see [`ensure_github_for`].
pub(super) async fn ensure_github(repo: &str) -> Result<(), McpError> {
    ensure_github_for(repo, "Discussions").await
}

/// Guard for a GitHub-only tool family: resolve the bound repo's provider the same
/// network-light way `generate::provider_tag` does (origin remote URL → host → tag)
/// and error honestly on a non-GitHub remote. Every such tool calls this first (write
/// tools AFTER their `--allow-remote-write` gate).
pub(super) async fn ensure_github_for(repo: &str, feature: &str) -> Result<(), McpError> {
    // No remote / unparseable URL / unrecognized host → treated as GitHub (the app's
    // resilient default), so the tool proceeds and the `gh` layer surfaces any real
    // mismatch. Only a POSITIVELY-identified GitLab/Bitbucket host is refused here.
    let url = crate::git::remote::git_remote_url(repo.to_string(), "origin".to_string())
        .await
        .ok();
    let host = url.as_deref().and_then(crate::forge::remote_host);
    if let Some(host) = host {
        let glab_hosts = crate::forge::glab::known_hosts().await;
        if !host_is_github(&host, &glab_hosts) {
            let provider = match crate::forge::provider_tag_for_host(&host, &glab_hosts) {
                Some("gitlab") => "GitLab",
                Some("bitbucket") => "Bitbucket",
                _ => "another provider",
            };
            return Err(McpError::invalid_request(
                github_only_message(feature, provider),
                None,
            ));
        }
    }
    Ok(())
}

/// The byte count every pull request diff text read from a forge is cut at, on a char
/// boundary and without a marker (github/pr.rs, forge/gitlab.rs, forge/bitbucket.rs,
/// forge/pr_content.rs). A cut leaves between this minus 3 and this many bytes.
const FORGE_DIFF_READ_LIMIT_BYTES: usize = 2_000_000;

/// `pull_request_diff`'s answer to an empty `path` or one of only the six whitespace
/// characters `is_refused_pr_diff_path` lists.
const PR_DIFF_PATH_REFUSAL: &str = "path must name a file in this pull request's diff";

/// No section names `path` (`{path}` is replaced).
const PR_DIFF_PATH_MISSING: &str = "No section of the diff GitDesktop read for this pull request names {path}. Pass a changed file's path as get_pull_request lists it (either side of a rename); git's quoted form of that path also works, with its quotes and without the a/ or b/ prefix, and is the form to use for a file whose own name is a fully quoted string or blank.";

/// No section names `path`, in a diff long enough that the read limit may have cut it.
const PR_DIFF_PATH_MISSING_CUT: &str = "No section of the diff GitDesktop read for this pull request names {path}, but that diff reached GitDesktop's 2,000,000-byte read limit, so the file's changes may lie past where it was cut. get_pull_request lists the changed files.";

/// Appended after the cap when the matched part ends a diff that may have been cut.
const PR_DIFF_PATH_CUT_TAIL: &str = "\n\nThis file's part ends the diff GitDesktop read, which reached its 2,000,000-byte read limit, so it may be cut short.";

/// Appended after the cap when the diff may have been cut inside a later part's header,
/// which then names no file, so a further part of the matched file may lie past the cut.
const PR_DIFF_PATH_CUT_HEADER_TAIL: &str = "\n\nThe diff GitDesktop read reached its 2,000,000-byte read limit and was cut inside a later file's header, so more of this file's changes may lie past where it was cut.";

/// `pull_request_diff`'s answer for a non-refused `path`.
#[derive(Debug, PartialEq, Eq)]
enum PrDiffPart {
    /// The matched sections, capped, forge text.
    Sections(String),
    /// No section matched: a plain sentence carrying no forge text.
    Missing(String),
}

/// An empty `path`, or one of only space, TAB, LF, CR, VT and FF. Spelled out, never a
/// library trim: each language's trim strips a different set, and the HTTP tool's
/// `isRefusedPrDiffPath` (src/lib/ai/review-tools.ts) refuses exactly this one.
fn is_refused_pr_diff_path(path: &str) -> bool {
    path.bytes()
        .all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c))
}

/// The diff's parts: split before every `diff --git ` that starts the
/// text or follows a `\n`, text before the first header being a part
/// too. Mirrors `DIFF_SECTION_BOUNDARY` in src/lib/git/diff-split.ts.
pub(super) fn diff_parts(diff: &str) -> Vec<&str> {
    let bytes = diff.as_bytes();
    let mut starts = Vec::new();
    let mut i = 0usize;
    while i < diff.len() {
        // `i` is 0 or just past an ASCII '\n', so it is a char boundary.
        if (i == 0 || bytes[i - 1] == b'\n') && diff[i..].starts_with("diff --git ") {
            if i > 0 {
                starts.push(i);
            }
            i += "diff --git ".len();
        } else {
            i += 1;
        }
    }
    let mut parts = Vec::with_capacity(starts.len() + 1);
    let mut from = 0usize;
    for at in starts {
        parts.push(&diff[from..at]);
        from = at;
    }
    parts.push(&diff[from..]);
    parts
}

/// One trailing CR dropped, as CRLF transport; embedded CRs belong to the name.
fn strip_one_cr(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

/// The rest of the FIRST line that starts with one of `prefixes` and has a non-empty
/// rest, one trailing CR dropped. Lines split on `\n` only.
fn first_line_rest<'a>(part: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    part.split('\n').find_map(|line| {
        prefixes
            .iter()
            .find_map(|p| line.strip_prefix(p))
            .filter(|rest| !rest.is_empty())
            .map(strip_one_cr)
    })
}

/// Port of `unescapeCQuoted` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// Decodes a git C-quoted body to BYTES, then UTF-8, so `\303\251` reads as one char.
fn unescape_c_quoted(body: &str) -> String {
    let b = body.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0usize;
    while i < b.len() {
        if b[i] != b'\\' {
            out.push(b[i]);
            i += 1;
            continue;
        }
        i += 1;
        let Some(&next) = b.get(i) else { break };
        let mapped = match next {
            b'a' => Some(7),
            b'b' => Some(8),
            b'f' => Some(12),
            b'n' => Some(10),
            b'r' => Some(13),
            b't' => Some(9),
            b'v' => Some(11),
            b'"' => Some(b'"'),
            b'\\' => Some(b'\\'),
            _ => None,
        };
        if let Some(byte) = mapped {
            out.push(byte);
            i += 1;
            continue;
        }
        if (b'0'..=b'7').contains(&next) {
            // Wrapping u8 arithmetic is the value masked to a byte.
            let mut value = 0u8;
            let mut digits = 0;
            while digits < 3 && i < b.len() && (b'0'..=b'7').contains(&b[i]) {
                value = value.wrapping_mul(8).wrapping_add(b[i] - b'0');
                i += 1;
                digits += 1;
            }
            out.push(value);
        }
        // An unknown escape keeps its character: the loop copies its bytes next.
    }
    String::from_utf8(out).unwrap_or_else(|e| {
        // A name whose bytes are not UTF-8 still labels its part, as U+FFFD runs;
        // the count lets the lookups tell it from a real U+FFFD name.
        LOSSY_NAME_DECODES.with(|n| n.set(n.get().wrapping_add(1)));
        String::from_utf8_lossy(e.as_bytes()).into_owned()
    })
}

thread_local! {
    /// The C-quoted names [`unescape_c_quoted`] decoded with U+FFFD for bytes that are
    /// not UTF-8. Mirrors `lossyNameDecodes` in src/lib/git/diff-split.ts.
    static LOSSY_NAME_DECODES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Port of `sideFilePath` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// A header token's path under `prefix`, bare (cut at its first TAB) or C-quoted.
fn side_file_path(token: &str, prefix: &str) -> Option<String> {
    if token.is_empty() {
        return None;
    }
    let path = if token.starts_with('"') {
        let close = token.rfind('"').filter(|&c| c > 0)?;
        unescape_c_quoted(&token[1..close])
    } else {
        token.split('\t').next().unwrap_or_default().to_string()
    };
    path.strip_prefix(prefix).map(str::to_string)
}

/// A non-empty decoded name, as the TS `||` chains treat an empty one as none.
fn non_empty(name: Option<String>) -> Option<String> {
    name.filter(|n| !n.is_empty())
}

/// Port of `movedFilePath` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// A rename/copy destination, decoded only when the header's b-side repeats it quoted.
fn moved_file_path(value: &str, header_rest: Option<&str>) -> Option<String> {
    let quoted = value.len() >= 2
        && value.starts_with('"')
        && value.ends_with('"')
        && header_rest.is_some_and(|h| h.ends_with(&format!("\"b/{}", &value[1..])));
    if !quoted {
        return non_empty(Some(value.to_string()));
    }
    non_empty(Some(unescape_c_quoted(&value[1..value.len() - 1])))
}

/// Port of `sourceIsQuoted` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// Whether a rename/copy source is C-quoted: the header's a-side opens with it quoted.
fn source_is_quoted(value: &str, header_rest: Option<&str>) -> bool {
    value.len() >= 2
        && value.starts_with('"')
        && value.ends_with('"')
        && header_rest.is_some_and(|h| h.starts_with(&format!("\"a/{}", &value[1..])))
}

/// Port of `movedSourcePath` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// A rename/copy source, decoded when [`source_is_quoted`].
fn moved_source_path(value: &str, header_rest: Option<&str>) -> Option<String> {
    if !source_is_quoted(value, header_rest) {
        return non_empty(Some(value.to_string()));
    }
    non_empty(Some(unescape_c_quoted(&value[1..value.len() - 1])))
}

/// Port of `equalNameSplit` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// A bare header's name when both sides spell the same one. The midpoint test
/// compares bytes: a passing split sits on the ASCII ` b/`, so it agrees with the
/// UTF-16 one, and no `&str` is sliced off a char boundary.
fn equal_name_split(rest: &str) -> Option<String> {
    let names = rest.strip_prefix("a/")?;
    let n = names.as_bytes();
    if n.len() < 5 || (n.len() - 3) % 2 != 0 {
        return None;
    }
    let half = (n.len() - 3) / 2;
    (&n[half..half + 3] == b" b/" && n[..half] == n[half + 3..]).then(|| names[..half].to_string())
}

/// Port of `minusWitnessPath` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// The header's b-side when the first complete `--- ` line ahead of any hunk spells
/// its a-side field. The token ends at its first TAB (git's separator after a name
/// holding a space; a C-quoted token escapes its own TABs), and `/dev/null` spells none.
fn minus_witness_path(complete: &str, header: &str) -> Option<String> {
    let token = complete
        .split('\n')
        .skip(1)
        .map(strip_one_cr)
        .take_while(|line| !line.starts_with("@@"))
        .find_map(|line| line.strip_prefix("--- "))?
        .split('\t')
        .next()
        .unwrap_or_default();
    if token.is_empty() || token == "/dev/null" {
        return None;
    }
    let rest = header.strip_prefix(token)?.strip_prefix(' ')?;
    non_empty(side_file_path(rest, "b/"))
}

/// Port of `moveHeaderPath` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// The header's new path when no complete line names the destination. A complete
/// `rename from` / `copy from` line fixes where the a-side field ends, else a complete
/// `--- ` line does ([`minus_witness_path`]). Without that split, a bare header holding
/// several ` b/` candidates names no file when a complete line shows a rename or copy
/// (which never keeps its name, so the equal-name split is no answer either) or when
/// the header is the only complete line (the `similarity index` line that would show
/// one may be what was cut): any separator would be a guess.
/// So does a header with no equal-name split followed only by `old mode` / `new mode`
/// lines: differing names come only from a rename or copy, whose similarity line git
/// writes after its mode lines. With an equal-name split those lines are also a whole
/// pure mode change, which keeps the split.
fn move_header_path(complete: &str, header: &str) -> Option<String> {
    let source = first_line_rest(complete, &["rename from ", "copy from "]);
    if let Some(source) = source.filter(|s| !s.is_empty()) {
        let field = if source_is_quoted(source, Some(header)) {
            format!("\"a/{}", &source[1..])
        } else {
            format!("a/{source}")
        };
        let named = header
            .strip_prefix(field.as_str())
            .and_then(|rest| rest.strip_prefix(' '))
            .and_then(|rest| non_empty(side_file_path(rest, "b/")));
        if named.is_some() {
            return named;
        }
    }
    if let Some(named) = minus_witness_path(complete, header) {
        return Some(named);
    }
    let moving = complete.split('\n').any(|line| {
        line.starts_with("similarity index ")
            || ["rename from ", "rename to ", "copy from ", "copy to "]
                .iter()
                .any(|p| line.strip_prefix(p).is_some_and(|v| !v.is_empty()))
    });
    // The complete lines after the header (`complete` ends with `\n`).
    let after: Vec<&str> = complete.split('\n').skip(1).collect();
    let after = &after[..after.len().saturating_sub(1)];
    let header_only = after.is_empty();
    let mode_only = !header_only
        && after
            .iter()
            .all(|l| l.starts_with("old mode ") || l.starts_with("new mode "));
    let ambiguous =
        !header.starts_with('"') && !header.contains(" \"b/") && header.matches(" b/").count() > 1;
    let cut = moving || header_only || (mode_only && equal_name_split(header).is_none());
    if cut && ambiguous {
        return None;
    }
    header_file_path(header)
}

/// Port of `headerFilePath` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// The new path from a `diff --git` header's names.
fn header_file_path(rest: &str) -> Option<String> {
    if let Some(name) = equal_name_split(rest) {
        return Some(name);
    }
    if let Some(q) = rest.rfind(" \"b/") {
        return side_file_path(&rest[q + 1..], "b/");
    }
    if rest.starts_with('"') {
        let b = rest.as_bytes();
        let mut i = 1usize;
        // Skip both bytes of an escape such as \"; the bound covers a trailing backslash.
        while i < b.len() && b[i] != b'"' {
            i += if b[i] == b'\\' { 2 } else { 1 };
        }
        if i < b.len() && b.get(i + 1) == Some(&b' ') {
            return side_file_path(&rest[i + 2..], "b/");
        }
    }
    let at = rest.rfind(" b/")?;
    side_file_path(&rest[at + 1..], "b/")
}

/// The part through its last `\n`, the only lines a name is read from. Git ends every
/// line with `\n`, so a final line without one is a fragment a byte cap cut (the forge
/// read limit), possibly inside a name. Port of `completeLines` in
/// src/lib/git/diff-split.ts. KEEP IN SYNC.
fn complete_lines(part: &str) -> &str {
    part.rfind('\n').map_or("", |at| &part[..=at])
}

/// Port of `sectionFilePath` in src/lib/git/diff-split.ts. KEEP IN SYNC.
/// A usable `+++` name wins, then a rename/copy destination, then the header
/// ([`move_header_path`]), each from a complete line ([`complete_lines`]), so a cut
/// header leaves no name. generate.rs's `split_into_file_sections` labels a section
/// with it too.
pub(super) fn section_file_path(part: &str) -> Option<String> {
    let part = complete_lines(part);
    let plus = first_line_rest(part, &["+++ "]);
    let moved = first_line_rest(part, &["rename to ", "copy to "]);
    let header = first_line_rest(part, &["diff --git "]);
    non_empty(plus.and_then(|p| side_file_path(p, "b/")))
        .or_else(|| moved.and_then(|m| moved_file_path(m, header)))
        .or_else(|| non_empty(header.and_then(|h| move_header_path(part, h))))
}

/// Port of `oldPathBeside` (`sectionOldPath` given the new path) in
/// src/lib/git/diff-split.ts. KEEP IN SYNC.
/// A `rename from` / `copy from` name from the section's own header, else a `--- a/`
/// name that differs from the part's already-read new path `file`, each from a complete
/// line ([`complete_lines`]). Taking `file` lets a caller bracket the two reads apart.
fn old_path_beside(part: &str, file: Option<&str>) -> Option<String> {
    let part = complete_lines(part);
    let mut lines = part.split('\n');
    let first = strip_one_cr(lines.next().unwrap_or_default());
    let header = first.strip_prefix("diff --git ")?;
    for raw in lines {
        let line = strip_one_cr(raw);
        if let Some(rest) = line.strip_prefix("--- ") {
            let old = side_file_path(rest, "a/")?;
            return (Some(old.as_str()) != file).then_some(old);
        }
        if line.starts_with("diff --git ") || line.starts_with("---") || line.starts_with("@@") {
            return None;
        }
        let source = ["rename from ", "copy from "]
            .iter()
            .find_map(|p| line.strip_prefix(p))
            .filter(|v| !v.is_empty());
        if let Some(value) = source {
            return moved_source_path(value, Some(header));
        }
    }
    None
}

/// A section's two decoded names: its file ([`section_file_path`]) and, when it has
/// one, its old name ([`old_path_beside`]). Mirrors `sectionNames` in
/// src/lib/git/diff-split.ts. KEEP IN SYNC.
pub(super) fn section_names(part: &str) -> (Option<String>, Option<String>) {
    let file = section_file_path(part);
    let old = non_empty(old_path_beside(part, file.as_deref()));
    (file, old)
}

/// [`section_names`] for a lookup to compare, per name: a name whose own C-quoted
/// bytes are not UTF-8 is `None`, since its U+FFFD runs would also match a file really
/// named with U+FFFD; the other name stays. Mirrors `strictSectionNames` in
/// src/lib/git/diff-split.ts. KEEP IN SYNC.
pub(super) fn strict_section_names(part: &str) -> (Option<String>, Option<String>) {
    let count = || LOSSY_NAME_DECODES.with(std::cell::Cell::get);
    let before = count();
    let file = section_file_path(part);
    let file_exact = count() == before;
    let before = count();
    let old = non_empty(old_path_beside(part, file.as_deref()));
    let old_exact = count() == before;
    (file.filter(|_| file_exact), old.filter(|_| old_exact))
}

/// Git's C-quoted spelling of `name` with its quotes, in the `core.quotePath=false`
/// shape (quote.c, git v2.51.1): `"` and `\` escaped, the seven named escapes, every
/// other control as three octal digits, everything else raw. Mirrors `quoteCStyle`
/// in src/lib/git/diff-split.ts. KEEP IN SYNC.
pub(super) fn c_quote(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 2);
    out.push('"');
    for ch in name.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x07' => out.push_str("\\a"),
            '\x08' => out.push_str("\\b"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\x0b' => out.push_str("\\v"),
            '\x0c' => out.push_str("\\f"),
            '\r' => out.push_str("\\r"),
            c if c < ' ' || c == '\x7f' => out.push_str(&format!("\\{:03o}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The label the truncation markers print for a section: its file, else its old
/// name, through [`name_label`]. Mirrors `markerLabel` in src/lib/git/diff-split.ts.
/// KEEP IN SYNC.
#[cfg(test)]
pub(super) fn marker_label(part: &str) -> Option<String> {
    let (file, old) = section_names(part);
    file.or(old).as_deref().map(name_label)
}

/// A section name as the truncation markers print it: raw, or quoted by [`c_quote`]
/// when it begins with `"`, holds a C0 control or DEL, or is blank under
/// [`is_refused_pr_diff_path`], so a raw label never reads as a quoted request or a
/// refused one and a quoted one decodes back to the name. Mirrors `nameLabel` in
/// src/lib/git/diff-split.ts. KEEP IN SYNC.
pub(super) fn name_label(name: &str) -> String {
    let quoted = name.starts_with('"')
        || name.chars().any(|c| c < ' ' || c == '\x7f')
        || is_refused_pr_diff_path(name);
    if quoted {
        c_quote(name)
    } else {
        name.to_string()
    }
}

/// A fully quoted request decoded under git's `unquote_c_style` escape set (quote.c,
/// git v2.51.1): the named escapes `\a \b \f \n \r \t \v \" \\` and exactly three
/// octal digits whose first is 0 to 3. Nothing for any other escape, a trailing
/// backslash, an unescaped inner `"`, or a decoding that is not UTF-8 or holds a NUL,
/// which no file name the tools hold can carry. Mirrors `decodeQuotedPath` in
/// src/lib/git/diff-split.ts. KEEP IN SYNC.
pub(super) fn strict_unquote(request: &str) -> Option<String> {
    let body = request
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))?
        .as_bytes();
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0usize;
    while i < body.len() {
        let byte = body[i];
        if byte == b'"' {
            return None;
        }
        if byte != b'\\' {
            out.push(byte);
            i += 1;
            continue;
        }
        let next = *body.get(i + 1)?;
        let named = match next {
            b'a' => Some(7),
            b'b' => Some(8),
            b'f' => Some(12),
            b'n' => Some(10),
            b'r' => Some(13),
            b't' => Some(9),
            b'v' => Some(11),
            b'"' => Some(b'"'),
            b'\\' => Some(b'\\'),
            _ => None,
        };
        if let Some(mapped) = named {
            out.push(mapped);
            i += 2;
            continue;
        }
        let digits = body.get(i + 1..i + 4)?;
        let octal = |d: u8| (b'0'..=b'7').contains(&d);
        if !(b'0'..=b'3').contains(&digits[0]) || !octal(digits[1]) || !octal(digits[2]) {
            return None;
        }
        out.push((digits[0] - b'0') * 64 + (digits[1] - b'0') * 8 + (digits[2] - b'0'));
        i += 4;
    }
    let name = String::from_utf8(out).ok()?;
    (!name.contains('\0')).then_some(name)
}

/// The name a lookup compares: [`strict_unquote`]'s decoding of a fully quoted
/// request, else the request itself. Mirrors `resolveRequestedPath` in
/// src/lib/git/diff-split.ts. KEEP IN SYNC.
pub(super) fn resolve_requested_path(request: &str) -> String {
    strict_unquote(request).unwrap_or_else(|| request.to_string())
}

/// The indices of the parts whose file or old name is the resolved `path`, in diff
/// order; an empty resolved name matches nothing, and neither does a name whose own
/// bytes are not UTF-8 ([`strict_section_names`]), while the part's other name still
/// can. Mirrors `matchingParts` in src/lib/ai/review-tools.ts. KEEP IN SYNC.
pub(super) fn matching_parts(parts: &[&str], path: &str) -> Vec<usize> {
    let name = resolve_requested_path(path);
    if name.is_empty() {
        return Vec::new();
    }
    (0..parts.len())
        .filter(|&i| {
            let (file, old) = strict_section_names(parts[i]);
            file.as_deref() == Some(name.as_str()) || old.as_deref() == Some(name.as_str())
        })
        .collect()
}

/// The parts of `diff` that name `path`, in diff order, each exactly as split.
#[cfg(test)]
pub(super) fn pr_diff_file_sections<'a>(diff: &'a str, path: &str) -> Vec<&'a str> {
    let parts = diff_parts(diff);
    matching_parts(&parts, path)
        .into_iter()
        .map(|i| parts[i])
        .collect()
}

/// The round trip's misses under `label_of`: for every named part, the lookup of its
/// label must return exactly the parts whose file or old name is that part's name.
/// Each miss is the part's first two lines.
#[cfg(test)]
pub(super) fn round_trip_misses(
    diff: &str,
    label_of: &dyn Fn(&str) -> Option<String>,
) -> Vec<String> {
    let parts = diff_parts(diff);
    let names: Vec<_> = parts.iter().map(|p| section_names(p)).collect();
    let mut misses = Vec::new();
    for (i, part) in parts.iter().enumerate() {
        let (file, old) = &names[i];
        let Some(name) = file.as_ref().or(old.as_ref()) else {
            continue;
        };
        let sharing: Vec<usize> = (0..parts.len())
            .filter(|&j| names[j].0.as_ref() == Some(name) || names[j].1.as_ref() == Some(name))
            .collect();
        let found = label_of(part).map_or_else(Vec::new, |label| matching_parts(&parts, &label));
        if found != sharing {
            misses.push(part.splitn(3, '\n').take(2).collect::<Vec<_>>().join("\n"));
        }
    }
    misses
}

/// `pull_request_diff`'s answer for a non-refused `path`. A diff that reached the read
/// limit hedges: a miss may lie past the cut, a matched final part may be cut short, and
/// a final part that names nothing may hide more of the matched file.
/// Mirrors `prDiffForPath` in src/lib/ai/review-tools.ts. KEEP IN SYNC.
fn pr_diff_for_path(diff: &str, path: &str) -> PrDiffPart {
    let reached_limit = diff.len() >= FORGE_DIFF_READ_LIMIT_BYTES - 3;
    let parts = diff_parts(diff);
    let selection = matching_parts(&parts, path);
    let Some(&last) = selection.last() else {
        let template = if reached_limit {
            PR_DIFF_PATH_MISSING_CUT
        } else {
            PR_DIFF_PATH_MISSING
        };
        return PrDiffPart::Missing(template.replace("{path}", path));
    };
    let ends_diff = last + 1 == parts.len();
    let final_unnamed = parts
        .last()
        .is_some_and(|p| section_names(p) == (None, None));
    let sections: Vec<&str> = selection.iter().map(|&i| parts[i]).collect();
    let mut text = cap_head(sections.concat(), GH_TEXT_MAX_BYTES);
    if reached_limit && ends_diff {
        text.push_str(PR_DIFF_PATH_CUT_TAIL);
    } else if reached_limit && final_unnamed {
        text.push_str(PR_DIFF_PATH_CUT_HEADER_TAIL);
    }
    PrDiffPart::Sections(text)
}

#[tool_router(router = read_forge_router, vis = "pub(crate)")]
impl GitDesktopMcp {
    #[tool(
        description = "List pull requests from the repository's forge (GitHub, GitLab, or \
                       Bitbucket, per its remote). `state` is \"open\" (default), \"closed\" \
                       (everything not open: merged and closed without merging), \"merged\" \
                       (merged only), or \"unmerged\" (closed without merging). \
                       Without `limit`, returns the provider default: GitHub ~30; GitLab open \
                       100, closed up to 100 per state (closed and merged, 200 total), merged \
                       or unmerged up to 100 (one state each), newest-created first; \
                       Bitbucket a full page. Per-call ceiling with `limit`: GitHub 1000; \
                       GitLab open 500 (newest-created first); closed, merged and unmerged up \
                       to 500 per state (closed walks both closed and merged; merged and \
                       unmerged one state each; newest-created first); Bitbucket 50. A larger \
                       `limit` returns the ceiling. GitLab open past its horizon returns up \
                       to the newest min(`limit`, 500); MRs opened or closed during the walk \
                       can leave it a few rows short. When a GitLab closed, merged or \
                       unmerged state needs a sixth page to cover `limit`, the call returns \
                       at most the newest min(`limit`, 500) rows overall and usually stops \
                       short of that, because rows sharing the cutoff's creation time are \
                       left out. Neither response marks a capped list. Otherwise a closed \
                       call can return up to `limit` rows across both states. Open rows carry \
                       a `stack` object \
                       ({id, position, size}, position 1 = bottom and merges first) when the \
                       PR belongs to a stack — GitHub stacks, or a chain of GitLab MRs each \
                       targeting the next one's source branch; null otherwise. On GitHub, \
                       `stackUnknown: true` on a row means the stack check itself failed — \
                       null there is not proof the PR is unstacked. Requires the \
                       forge's authenticated CLI/credential. Returns JSON."
    )]
    async fn list_pull_requests(
        &self,
        Parameters(args): Parameters<PrListArgs>,
    ) -> Result<CallToolResult, McpError> {
        let prs = crate::forge::forge_pr_list(
            self.repo.clone(),
            args.state.unwrap_or_else(|| "open".to_string()),
            args.limit,
            // MCP stays origin-pinned in v1 (no lens surface): a fork's MCP server
            // always answers for the fork itself. Documented gap, tracked for a later
            // pass. Same for every `None` lens below.
            None,
            // The MCP tool surface exposes no list filter; the list is unfiltered.
            None,
        )
        .await
        .map_err(app_err)?;
        json_result_untrusted(&prs)
    }

    #[tool(
        description = "Get a pull request's full details (title, body, state, reviews, comments, \
                       files) by number from the repository's forge (GitHub, GitLab, or Bitbucket, \
                       per its remote). `headSha` is the full head commit SHA, or null when unknown. \
                       `filesUnknown` means files could not be fully read; `filesTruncated` means \
                       the read hit a cap (the list may be partial and retrying returns the same list). \
                       A failed read is unknown but never truncated. Retained files must not be \
                       treated as complete. On Bitbucket and GitLab, additions and deletions are \
                       summed from files, so they are partial whenever `filesUnknown` is set. \
                       A stacked PR also carries `stack` ({id, position, size}) \
                       and `stackMembers`, the whole stack bottom→top with each layer's state. On \
                       GitHub merged layers stay listed, because merging one layer also merges \
                       every unmerged layer below it; a GitLab chain is inferred from the open \
                       MRs and each MR merges on its own. When `stack` is null AND `stackUnknown` \
                       is true, the stack status could NOT be checked — that is not a guarantee \
                       the PR is unstacked, so verify on GitHub before merging it. `checksUnknown` \
                       means the checks read failed or may be incomplete; partial checks \
                       may remain. `commentsUnknown` and `commitsUnknown` mean those reads failed \
                       or may be incomplete; retained lists must not be treated as complete. \
                       `commentsTruncated`, `commitsTruncated` and `checksTruncated` mean \
                       the list may be partial and retrying returns the same list. \
                       `reviewersUnknown` means reviewer verdicts could not be fully read \
                       (on GitHub, the `reviews` summaries may then be partial); the assigned \
                       reviewers list stays complete. For just the conversation, including \
                       file:line review threads, see list_pull_request_comments. Returns JSON."
    )]
    async fn get_pull_request(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        let pr = crate::forge::forge_pr_view(self.repo.clone(), args.number, None)
            .await
            .map_err(app_err)?;
        json_result_untrusted(&pr)
    }

    #[tool(
        description = "Get the unified diff of a pull request by number from the repository's forge \
                       (GitHub, GitLab, or Bitbucket, per its remote). Without `path` it returns \
                       the diff from its start, truncated at a size cap. With `path` (a changed \
                       file's repo-relative path, either side of a rename; git's quoted form of \
                       the path works, quotes kept and the a/ or b/ prefix dropped, and is the \
                       form to use for a file whose own name is a fully quoted string or blank) \
                       it returns only that file's part of the diff, truncated at the same cap."
    )]
    async fn pull_request_diff(
        &self,
        Parameters(args): Parameters<PrDiffArgs>,
    ) -> Result<CallToolResult, McpError> {
        // Refused before the forge read: an empty path matches nothing.
        if args.path.as_deref().is_some_and(is_refused_pr_diff_path) {
            return Err(McpError::invalid_params(PR_DIFF_PATH_REFUSAL, None));
        }
        let diff = crate::forge::forge_pr_diff(self.repo.clone(), args.number, None)
            .await
            .map_err(app_err)?;
        let Some(path) = args.path else {
            return text_result_untrusted(cap_head(diff, GH_TEXT_MAX_BYTES));
        };
        match pr_diff_for_path(&diff, &path) {
            PrDiffPart::Sections(text) => text_result_untrusted(text),
            PrDiffPart::Missing(message) => {
                Ok(CallToolResult::success(vec![ContentBlock::text(message)]))
            }
        }
    }

    #[tool(
        description = "List a pull request's comments (by number) from the repository's forge \
                       (GitHub, GitLab, or Bitbucket, per its remote): `comments` (the top-level \
                       conversation), `reviews` (review summaries), and `review_threads` (file:line \
                       -anchored threads, each with its full reply chain) — every entry carries the \
                       author, date, and the original markdown body. Each thread's `diffHunk` \
                       code-context excerpt (GitHub only) is capped to its last few lines; set \
                       `include_diff_hunk` false to drop hunks entirely (default true). \
                       `commentsUnknown` means the comments read failed or may be incomplete; \
                       retained comments must not be treated as complete. `commentsTruncated` \
                       means the list may be partial and retrying returns the same list. \
                       `reviewersUnknown` means reviewer verdicts could not be fully read; \
                       on GitHub, `reviews` may then be partial. `threadsTruncated` means the \
                       review-threads read hit a cap or a thread's replies could not all be read \
                       (`review_threads` may be partial; retrying may fill in replies but not \
                       threads past the cap). \
                       Read-only; returns JSON. (For the PR's \
                       metadata + changed files use get_pull_request; for its diff, \
                       pull_request_diff.)"
    )]
    async fn list_pull_request_comments(
        &self,
        Parameters(args): Parameters<PrCommentsArgs>,
    ) -> Result<CallToolResult, McpError> {
        let conv = if crate::forge::detect_non_github(&self.repo).await.is_some() {
            let pr = crate::forge::forge_pr_view(self.repo.clone(), args.number, None)
                .await
                .map_err(app_err)?;
            crate::github::pr::PrConversation {
                comments: pr.comments,
                comments_unknown: pr.comments_unknown,
                comments_truncated: pr.comments_truncated,
                reviews: pr.reviews,
                reviewers_unknown: pr.reviewers_unknown,
            }
        } else {
            // None is the GitHub arm, matching forge_pr_view's dispatch.
            crate::github::pr::gh_pr_comments_view(self.repo.clone(), args.number, None)
                .await
                .map_err(app_err)?
        };
        let mut review_threads =
            crate::forge::forge_pr_review_threads(self.repo.clone(), args.number, None)
                .await
                .map_err(app_err)?;
        // Bound each thread's diffHunk so a comment on a new file can't drag the
        // whole file into the payload (GitHub-only; GitLab/Bitbucket set it ""),
        // or drop it entirely when the caller opts out. Mutating the wrapper's
        // owned threads Vec never touches the shared IPC struct's serialized shape.
        for t in &mut review_threads.threads {
            t.diff_hunk = if args.include_diff_hunk {
                cap_hunk_lines(std::mem::take(&mut t.diff_hunk), HUNK_MAX_LINES)
            } else {
                String::new()
            };
        }
        json_result_untrusted(&comments_payload(
            args.number,
            conv.comments,
            conv.comments_unknown,
            conv.comments_truncated,
            conv.reviews,
            conv.reviewers_unknown,
            review_threads,
        ))
    }

    #[tool(
        description = "List issues from the repository's forge (GitHub or GitLab, per its remote; \
                       Bitbucket issues aren't supported — its native tracker is deprecated; for a \
                       repo with a linked Jira project, use list_jira_issues instead). \
                       `state` is \"open\" (default) or \"closed\". Without `limit`, returns the \
                       provider default (GitHub ~30; GitLab a full page); pass `limit` to raise or \
                       lower that cap. Per-call ceiling: GitHub 1000, GitLab 500 — a larger \
                       `limit` returns the ceiling. Requires the forge's \
                       authenticated CLI/credential. Returns JSON."
    )]
    async fn list_issues(
        &self,
        Parameters(args): Parameters<IssueListArgs>,
    ) -> Result<CallToolResult, McpError> {
        let issues = crate::forge::forge_issue_list(
            self.repo.clone(),
            args.state.unwrap_or_else(|| "open".to_string()),
            args.limit,
            None,
            None,
        )
        .await
        .map_err(app_err)?;
        json_result_untrusted(&issues)
    }

    #[tool(
        description = "Get an issue's full details (title, body, comments, labels, assignees) by \
                       number from the repository's forge (GitHub or GitLab, per its remote; \
                       Bitbucket issues aren't supported — its native tracker is deprecated; for a \
                       repo with a linked Jira project, use get_jira_issue instead). \
                       Returns JSON."
    )]
    async fn get_issue(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        let issue = crate::forge::forge_issue_view(self.repo.clone(), args.number, None)
            .await
            .map_err(app_err)?;
        json_result_untrusted(&issue)
    }

    #[tool(
        description = "List recent CI runs from the repository's forge (GitHub Actions, GitLab CI, \
                       or Bitbucket Pipelines, per its remote), optionally filtered to a branch. \
                       Returns JSON."
    )]
    async fn list_workflow_runs(
        &self,
        Parameters(args): Parameters<RunListArgs>,
    ) -> Result<CallToolResult, McpError> {
        let runs = crate::forge::forge_ci_run_list(
            self.repo.clone(),
            args.limit.unwrap_or(20),
            args.branch,
        )
        .await
        .map_err(app_err)?;
        json_result(&runs)
    }

    #[tool(
        description = "Get a CI run's details (status, conclusion, jobs) by run id from the \
                       repository's forge (GitHub Actions, GitLab CI, or Bitbucket Pipelines, per \
                       its remote). Returns JSON."
    )]
    async fn get_workflow_run(
        &self,
        Parameters(args): Parameters<RunIdArg>,
    ) -> Result<CallToolResult, McpError> {
        let run = crate::forge::forge_ci_run_view(self.repo.clone(), args.run_id.as_string())
            .await
            .map_err(app_err)?;
        json_result(&run)
    }

    #[tool(
        description = "Get the logs of the FAILED steps of a CI run by run id from the repository's \
                       forge (GitHub Actions, GitLab CI, or Bitbucket Pipelines, per its remote) — \
                       the most useful view for diagnosing a CI failure. A failed GitHub job comes \
                       whole when GitHub doesn't keep its steps apart. Large logs are truncated to \
                       the tail."
    )]
    async fn workflow_failed_logs(
        &self,
        Parameters(args): Parameters<RunIdArg>,
    ) -> Result<CallToolResult, McpError> {
        let logs =
            crate::forge::forge_ci_run_failed_logs(self.repo.clone(), args.run_id.as_string())
                .await
                .map_err(app_err)?;
        text_result_untrusted(cap_failed_logs(logs))
    }

    #[tool(
        description = "Get the log of a single CI job by job id (from a run's `jobs[].id`, as \
                       returned by get_workflow_run). On GitHub Actions a failed job gives only its \
                       failed steps when GitHub keeps the steps apart and those steps printed \
                       anything; otherwise you get the whole job. GitLab CI gives the whole job. \
                       Bitbucket step logs aren't addressable by numeric id (use the run's web URL \
                       instead). Large logs are truncated to the tail."
    )]
    async fn workflow_job_logs(
        &self,
        Parameters(args): Parameters<JobIdArg>,
    ) -> Result<CallToolResult, McpError> {
        let logs = crate::forge::forge_ci_job_logs(self.repo.clone(), args.job_id.as_string())
            .await
            .map_err(app_err)?;
        text_result_untrusted(cap_tail(logs, GH_TEXT_MAX_BYTES))
    }

    #[tool(
        description = "List the repository's labels (name, color, description) from its forge \
                       (GitHub or GitLab, per its remote; Bitbucket labels aren't supported). Use \
                       these names when applying labels via edit_labels; create a missing label \
                       with create_label. At most 1,000 labels are returned. Returns JSON."
    )]
    async fn list_labels(&self) -> Result<CallToolResult, McpError> {
        let labels = crate::forge::forge_repo_labels(self.repo.clone(), None)
            .await
            .map_err(app_err)?;
        json_result(&labels)
    }

    #[tool(
        description = "List the repository's milestones from its forge (GitHub or GitLab, per its \
                       remote; Bitbucket milestones aren't supported). Returns JSON."
    )]
    async fn list_milestones(&self) -> Result<CallToolResult, McpError> {
        let milestones = crate::forge::forge_milestones(self.repo.clone(), None)
            .await
            .map_err(app_err)?;
        json_result_untrusted(&milestones)
    }

    #[tool(
        description = "List the repository's releases from its forge (GitHub or GitLab, per its \
                       remote; Bitbucket releases aren't supported). Returns JSON. For one \
                       release's full notes, use get_release."
    )]
    async fn list_releases(&self) -> Result<CallToolResult, McpError> {
        let releases = crate::forge::forge_release_list(self.repo.clone())
            .await
            .map_err(app_err)?;
        json_result_untrusted(&releases)
    }

    #[tool(
        description = "Get one release's full details (title, notes, assets) by its git tag from \
                       the repository's forge (GitHub or GitLab, per its remote; Bitbucket releases \
                       aren't supported). Returns JSON."
    )]
    async fn get_release(
        &self,
        Parameters(args): Parameters<TagArg>,
    ) -> Result<CallToolResult, McpError> {
        let release = crate::forge::forge_release_view(self.repo.clone(), args.tag)
            .await
            .map_err(app_err)?;
        json_result_untrusted(&release)
    }

    #[tool(
        description = "List users assignable to issues/pull requests in the repository, from its \
                       forge (GitHub or GitLab, per its remote; Bitbucket assignees aren't \
                       supported). Use these logins with set_issue_assignees / \
                       set_pull_request_assignees. Returns JSON. A list cut at the first 1000 \
                       users says so in a second text block."
    )]
    async fn list_assignable_users(&self) -> Result<CallToolResult, McpError> {
        let list = crate::forge::forge_assignable_users(self.repo.clone(), None)
            .await
            .map_err(app_err)?;
        let blocks = assignable_users_blocks(&list)?;
        Ok(CallToolResult::success(
            blocks.into_iter().map(ContentBlock::text).collect(),
        ))
    }

    #[tool(
        description = "Get a pull request's activity timeline (by number) from the repository's \
                       forge (GitHub, GitLab, or Bitbucket, per its remote) — state changes, label \
                       edits, approvals, and review events, oldest first. Returns JSON."
    )]
    async fn get_pull_request_timeline(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        let timeline = crate::forge::forge_pr_timeline(self.repo.clone(), args.number, None)
            .await
            .map_err(app_err)?;
        json_result_untrusted(&timeline)
    }

    #[tool(
        description = "List the repository's discussion categories (GitHub only — GitLab/Bitbucket \
                       have no discussions; the tool errors on those remotes). Returns each \
                       category's node id, name, emoji, and whether it accepts answers, plus the \
                       repo's node id — the category id is required to create_discussion. Returns \
                       JSON."
    )]
    async fn list_discussion_categories(&self) -> Result<CallToolResult, McpError> {
        ensure_github(&self.repo).await?;
        let meta = crate::github::discussion::gh_discussion_categories(self.repo.clone())
            .await
            .map_err(app_err)?;
        json_result(&meta)
    }

    #[tool(
        description = "List the repository's discussions, newest-updated first (GitHub only — \
                       GitLab/Bitbucket have no discussions; the tool errors on those remotes). \
                       Optionally filter by a category node id (see list_discussion_categories). \
                       Returns JSON."
    )]
    async fn list_discussions(
        &self,
        Parameters(args): Parameters<DiscussionListArgs>,
    ) -> Result<CallToolResult, McpError> {
        ensure_github(&self.repo).await?;
        let discussions =
            crate::github::discussion::gh_discussion_list(self.repo.clone(), args.category, None)
                .await
                .map_err(app_err)?;
        json_result_untrusted(&discussions)
    }

    #[tool(
        description = "Get a discussion's full thread by number (GitHub only — GitLab/Bitbucket \
                       have no discussions; the tool errors on those remotes): body, category, \
                       answer/lock/close state, and every comment with its nested replies (each \
                       carrying its node id, author, and body). Use a comment's id with \
                       mark_discussion_answer. Returns JSON."
    )]
    async fn get_discussion(
        &self,
        Parameters(args): Parameters<NumberArg>,
    ) -> Result<CallToolResult, McpError> {
        ensure_github(&self.repo).await?;
        let discussion =
            crate::github::discussion::gh_discussion_view(self.repo.clone(), args.number)
                .await
                .map_err(app_err)?;
        json_result_untrusted(&discussion)
    }
}

/// The list_pull_request_comments payload. `commentsUnknown` rides beside `comments`
/// so failed or potentially incomplete reads cannot be presented as complete.
/// `reviewersUnknown` also flags incomplete reviewer verdicts and GitHub `reviews`.
///
/// KEEP IN SYNC: src/lib/ai/review-tools.ts (`list_pull_request_comments`)
/// mirrors this composed shape, the empty-field pruning below, and the tool's
/// diffHunk cap for the HTTP review tool loop.
fn comments_payload(
    number: u64,
    comments: Vec<crate::github::pr::PrThreadOut>,
    comments_unknown: bool,
    comments_truncated: bool,
    reviews: Vec<crate::github::pr::PrThreadOut>,
    reviewers_unknown: bool,
    review_threads: crate::github::pr::ReviewThreadsOut,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "number": number,
        "comments": comments,
        "commentsUnknown": comments_unknown,
        "commentsTruncated": comments_truncated,
        "reviews": reviews,
        "reviewersUnknown": reviewers_unknown,
        "review_threads": review_threads.threads,
        "threadsTruncated": review_threads.threads_truncated,
    });
    // Prune always-default empty fields from every comment/thread object so
    // agent consumers (the AI review eats the same JSON) don't pay tokens for
    // e.g. `authorAvatarUrl:""` or `isMinimized:false`. Mutates the OWNED
    // Value; the shared IPC struct's serialized shape is untouched.
    if let Some(arr) = payload.get_mut("comments").and_then(|v| v.as_array_mut()) {
        for c in arr {
            strip_empty_comment_defaults(c);
        }
    }
    if let Some(arr) = payload.get_mut("reviews").and_then(|v| v.as_array_mut()) {
        for c in arr {
            strip_empty_comment_defaults(c);
        }
    }
    if let Some(arr) = payload
        .get_mut("review_threads")
        .and_then(|v| v.as_array_mut())
    {
        for thread in arr {
            strip_empty_comment_defaults(thread);
            if let Some(nested) = thread.get_mut("comments").and_then(|v| v.as_array_mut()) {
                for c in nested {
                    strip_empty_comment_defaults(c);
                }
            }
        }
    }
    payload
}

/// Drop the always-default empty fields from one comment/thread JSON object,
/// in place. Removes a key ONLY when it holds its empty default; every other
/// key (including load-bearing `false`s like `isResolved`/`viewerDidAuthor`,
/// and the `id` write tools consume even when empty) is left as-is. Explicit
/// per-key list on purpose — a generic "remove falsy" strip would eat those
/// load-bearing `false`s. Non-object values are ignored.
///
/// KEEP IN SYNC: src/lib/ai/review-tools.ts (`list_pull_request_comments`)
/// mirrors this drop-list character-for-character.
fn strip_empty_comment_defaults(v: &mut serde_json::Value) {
    let serde_json::Value::Object(map) = v else {
        return;
    };
    // (key, empty-default) pairs — remove the key only on an exact match.
    if map.get("authorAvatarUrl") == Some(&serde_json::Value::String(String::new())) {
        map.remove("authorAvatarUrl");
    }
    if map.get("state") == Some(&serde_json::Value::String(String::new())) {
        map.remove("state");
    }
    if map.get("url") == Some(&serde_json::Value::String(String::new())) {
        map.remove("url");
    }
    if map.get("minimizedReason") == Some(&serde_json::Value::String(String::new())) {
        map.remove("minimizedReason");
    }
    if map.get("isMinimized") == Some(&serde_json::Value::Bool(false)) {
        map.remove("isMinimized");
    }
    if map.get("reviewId") == Some(&serde_json::Value::String(String::new())) {
        map.remove("reviewId");
    }
}

/// The text blocks `list_assignable_users` returns: the users as the same pretty JSON array
/// it has always returned, then one sentence only when the walk stopped at its ceiling. Pure.
/// No untrusted-content framing: the payload is collaborator logins, and block 0's shape is
/// a contract.
fn assignable_users_blocks(
    list: &crate::forge::model::ForgeUserList,
) -> Result<Vec<String>, McpError> {
    let json = serde_json::to_string_pretty(&list.users)
        .map_err(|e| McpError::internal_error(e.to_string(), None))?;
    let mut blocks = vec![json];
    if list.truncated {
        blocks.push(format!(
            "The list above stops at the first {} assignable users; the repository may have more.",
            list.ceiling
        ));
    }
    Ok(blocks)
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_recut_run_log_still_names_its_job() {
        let heading = "===== Job: build =====\n";
        let body = "line\n".repeat(GH_TEXT_MAX_BYTES / 5);
        // As the app's own cut hands it over: its marker, the heading, the tail.
        let cut = cap_failed_logs(format!("…(earlier output truncated)\n{heading}{body}"));
        let tail = cut
            .strip_prefix(TAIL_CUT_MARK)
            .and_then(|rest| rest.strip_prefix(heading))
            .expect("the marker, then the job heading");
        assert!(body.ends_with(tail));
        assert_eq!(heading.len() + tail.len(), GH_TEXT_MAX_BYTES);

        let short = format!("{heading}ok\n");
        assert_eq!(cap_failed_logs(short.clone()), short);
        // Another forge's log carries no such heading.
        let other = format!("===== build =====\n{body}");
        assert_eq!(
            cap_failed_logs(other.clone()),
            cap_tail(other, GH_TEXT_MAX_BYTES)
        );
    }

    #[test]
    fn forge_user_list_mcp_blocks_keep_the_array_and_add_the_note_only_when_truncated() {
        use crate::forge::model::{ForgeUserList, ForgeUserRef};
        let user = |id: &str| ForgeUserRef {
            id: id.into(),
            label: id.into(),
            avatar_url: String::new(),
            is_bot: false,
        };
        let empty = ForgeUserList {
            users: vec![],
            truncated: false,
            ceiling: 1000,
        };
        assert_eq!(assignable_users_blocks(&empty).expect("blocks"), ["[]"]);

        let users = vec![user("amy"), user("bob")];
        let whole = ForgeUserList {
            users: users.clone(),
            truncated: false,
            ceiling: 1000,
        };
        let whole_blocks = assignable_users_blocks(&whole).expect("blocks");
        assert_eq!(whole_blocks.len(), 1);
        // Block 0 is byte-identical to what `json_result(&users)` produced.
        assert_eq!(
            whole_blocks[0],
            serde_json::to_string_pretty(&users).expect("json")
        );
        let cut = ForgeUserList {
            users,
            truncated: true,
            ceiling: 1000,
        };
        let cut_blocks = assignable_users_blocks(&cut).expect("blocks");
        assert_eq!(cut_blocks.len(), 2);
        assert_eq!(cut_blocks[0], whole_blocks[0]);
        assert_eq!(
            cut_blocks[1],
            "The list above stops at the first 1000 assignable users; the repository may have more."
        );

        let bb = ForgeUserList {
            users: vec![user("amy")],
            truncated: true,
            ceiling: 500,
        };
        assert!(assignable_users_blocks(&bb).expect("blocks")[1].contains("first 500 "));
    }

    /// The discussion gate's host classification: github.com passes; a known GitLab
    /// or Bitbucket host is refused; an unrecognized host defaults to GitHub (the
    /// app's resilient default). Mirrors how `generate::provider_tag` classifies a
    /// host, minus the live remote read.
    #[test]
    fn host_is_github_classifies_by_host() {
        // No self-managed GitLab hosts configured for this classification.
        let no_glab_hosts: Vec<String> = Vec::new();
        assert!(host_is_github("github.com", &no_glab_hosts));
        // Canonical non-GitHub hosts are refused.
        assert!(!host_is_github("gitlab.com", &no_glab_hosts));
        assert!(!host_is_github("bitbucket.org", &no_glab_hosts));
        // An unrecognized host → treated as GitHub (matches the app-wide default).
        assert!(host_is_github("git.example.com", &no_glab_hosts));
        // A host present in glab's known-hosts is a self-managed GitLab → refused.
        let glab_hosts = vec!["gitlab.acme.com".to_string()];
        assert!(!host_is_github("gitlab.acme.com", &glab_hosts));
    }

    /// The discussion refusal stays byte-identical through the shared builder, and the
    /// Projects family gets the same sentence with its own noun.
    #[test]
    fn github_only_message_keeps_the_discussion_copy_and_names_projects() {
        assert_eq!(
            github_only_message("Discussions", "GitLab"),
            "Discussions are a GitHub feature — this repository's remote is GitLab."
        );
        assert_eq!(
            github_only_message("Projects", "Bitbucket"),
            "Projects are a GitHub feature — this repository's remote is Bitbucket."
        );
    }

    /// The empty-default prune: a populated comment keeps every field; an
    /// all-defaults comment loses exactly the six empty-default keys; nested
    /// thread comments are pruned too; and load-bearing `false`s survive.
    #[test]
    fn strip_empty_comment_defaults_only_drops_empty_defaults() {
        // A populated object: every field holds a non-default value → untouched.
        let mut populated = serde_json::json!({
            "author": "octocat",
            "authorAvatarUrl": "https://example/avatar.png",
            "state": "APPROVED",
            "body": "looks good",
            "date": "2026-07-15T00:00:00Z",
            "id": "PRRC_1",
            "url": "https://example/pr/1#c",
            "viewerDidAuthor": true,
            "isMinimized": true,
            "minimizedReason": "spam",
            "reviewId": "PRR_1",
        });
        let before = populated.clone();
        strip_empty_comment_defaults(&mut populated);
        assert_eq!(populated, before, "populated object must survive untouched");

        // An all-defaults object: loses exactly the six empty-default keys, and
        // keeps the load-bearing ones (including an empty-string `id`).
        let mut defaults = serde_json::json!({
            "author": "octocat",
            "authorAvatarUrl": "",
            "state": "",
            "body": "hi",
            "date": "2026-07-15T00:00:00Z",
            "id": "",
            "url": "",
            "viewerDidAuthor": false,
            "isMinimized": false,
            "minimizedReason": "",
            "reviewId": "",
        });
        strip_empty_comment_defaults(&mut defaults);
        let obj = defaults.as_object().unwrap();
        for dropped in [
            "authorAvatarUrl",
            "state",
            "url",
            "minimizedReason",
            "isMinimized",
            "reviewId",
        ] {
            assert!(!obj.contains_key(dropped), "{dropped} should be dropped");
        }
        // Load-bearing keys survive, including empty-string id and false viewerDidAuthor.
        assert_eq!(
            obj.get("id"),
            Some(&serde_json::Value::String(String::new()))
        );
        assert_eq!(
            obj.get("viewerDidAuthor"),
            Some(&serde_json::Value::Bool(false))
        );
        assert_eq!(obj.get("author"), Some(&serde_json::json!("octocat")));
        assert_eq!(obj.get("body"), Some(&serde_json::json!("hi")));
        assert_eq!(obj.len(), 5, "exactly six of eleven keys removed");

        // Nested thread comments are pruned when the caller walks them, and a
        // thread's own `isResolved:false` / `viewerDidAuthor:false` survive.
        let mut thread = serde_json::json!({
            "id": "T1",
            "path": "src/main.rs",
            "line": 10,
            "isResolved": false,
            "isOutdated": false,
            "diffHunk": "@@ -1 +1 @@",
            "reviewId": "",
            "state": "",
            "comments": [serde_json::json!({
                "author": "octocat",
                "authorAvatarUrl": "",
                "state": "",
                "body": "nit",
                "viewerDidAuthor": false,
                "isMinimized": false,
                "minimizedReason": "",
                "url": "",
                "reviewId": "",
                "id": "C1",
            })],
        });
        strip_empty_comment_defaults(&mut thread);
        if let Some(nested) = thread.get_mut("comments").and_then(|v| v.as_array_mut()) {
            for c in nested {
                strip_empty_comment_defaults(c);
            }
        }
        let t = thread.as_object().unwrap();
        // Thread-level empty defaults dropped; load-bearing false fields survive.
        assert!(!t.contains_key("state"));
        assert!(!t.contains_key("reviewId"));
        assert_eq!(t.get("isResolved"), Some(&serde_json::Value::Bool(false)));
        assert_eq!(t.get("isOutdated"), Some(&serde_json::Value::Bool(false)));
        assert_eq!(t.get("diffHunk"), Some(&serde_json::json!("@@ -1 +1 @@")));
        let nested = t.get("comments").unwrap().as_array().unwrap();
        let nc = nested[0].as_object().unwrap();
        assert!(!nc.contains_key("authorAvatarUrl"));
        assert!(!nc.contains_key("isMinimized"));
        assert_eq!(
            nc.get("viewerDidAuthor"),
            Some(&serde_json::Value::Bool(false))
        );
        assert_eq!(nc.get("id"), Some(&serde_json::json!("C1")));
    }

    /// `commentsUnknown`, `commentsTruncated`, and `reviewersUnknown` are always present,
    /// survive pruning, and use the same camelCase names as get_pull_request.
    #[test]
    fn comments_payload_carries_comment_and_reviewer_read_flags() {
        // SYNTHETIC: comment and reviewer reads can succeed or fail independently.
        for (unknown, truncated) in [(false, false), (true, false), (true, true)] {
            for reviewers_unknown in [false, true] {
                let v = comments_payload(
                    7,
                    Vec::new(),
                    unknown,
                    truncated,
                    Vec::new(),
                    reviewers_unknown,
                    crate::github::pr::ReviewThreadsOut {
                        threads: Vec::new(),
                        threads_truncated: truncated,
                    },
                );
                assert_eq!(v["number"], 7);
                assert_eq!(v["comments"], serde_json::json!([]));
                assert_eq!(v["commentsUnknown"], unknown);
                assert_eq!(v["commentsTruncated"], truncated);
                assert_eq!(v["reviewersUnknown"], reviewers_unknown);
                assert_eq!(v["review_threads"], serde_json::json!([]));
                assert_eq!(v["threadsTruncated"], truncated);
                assert!(v.get("threads_truncated").is_none());
                assert!(v.get("comments_unknown").is_none());
                assert!(v.get("comments_truncated").is_none());
                assert!(v.get("reviewers_unknown").is_none());
            }
        }
    }

    /// The case file the HTTP tool's suite (src/test/review-tools-pr-diff-path.test.ts)
    /// reads too, so the two languages' matching can't drift apart.
    fn pr_diff_cases() -> serde_json::Value {
        serde_json::from_str(include_str!("pr_diff_path_cases.json")).expect("case file parses")
    }

    fn case_str<'a>(cases: &'a serde_json::Value, key: &str) -> &'a str {
        cases[key].as_str().expect(key)
    }

    fn case_diff(cases: &serde_json::Value) -> String {
        let lines: Vec<&str> = cases["diff"]
            .as_array()
            .expect("diff")
            .iter()
            .map(|l| l.as_str().expect("diff line"))
            .collect();
        lines.join("\n") + "\n"
    }

    fn cut_at_bytes(cases: &serde_json::Value) -> usize {
        usize::try_from(cases["cutAtBytes"].as_u64().expect("cutAtBytes")).expect("fits")
    }

    fn first_line(section: &str) -> &str {
        section.split('\n').next().unwrap_or_default()
    }

    fn missing(cases: &serde_json::Value, key: &str, path: &str) -> PrDiffPart {
        PrDiffPart::Missing(case_str(cases, key).replace("{path}", path))
    }

    #[test]
    fn pr_diff_path_texts_match_the_case_file() {
        let cases = pr_diff_cases();
        assert_eq!(PR_DIFF_PATH_REFUSAL, case_str(&cases, "refusal"));
        assert_eq!(PR_DIFF_PATH_MISSING, case_str(&cases, "missing"));
        assert_eq!(PR_DIFF_PATH_MISSING_CUT, case_str(&cases, "missingCut"));
        assert_eq!(PR_DIFF_PATH_CUT_TAIL, case_str(&cases, "cutTail"));
        assert_eq!(
            PR_DIFF_PATH_CUT_HEADER_TAIL,
            case_str(&cases, "cutHeaderTail")
        );
        assert_eq!(FORGE_DIFF_READ_LIMIT_BYTES - 3, cut_at_bytes(&cases));
    }

    #[test]
    fn pr_diff_sections_name_and_label_as_the_shared_rows() {
        let cases = pr_diff_cases();
        let diff = case_diff(&cases);
        let parts = diff_parts(&diff);
        let rows = cases["sections"].as_array().expect("sections");
        assert_eq!(rows.len(), 28);
        assert_eq!(parts.len(), rows.len());
        for (part, row) in parts.iter().zip(rows) {
            let at = first_line(part);
            let (file, old) = section_names(part);
            assert_eq!(file.as_deref(), row["file"].as_str(), "{at:?}");
            assert_eq!(old.as_deref(), row["old"].as_str(), "{at:?}");
            assert_eq!(
                marker_label(part).as_deref(),
                row["label"].as_str(),
                "{at:?}"
            );
        }
    }

    #[test]
    fn pr_diff_requests_resolve_as_the_shared_rows() {
        let cases = pr_diff_cases();
        let rows = cases["requests"].as_array().expect("requests");
        assert_eq!(rows.len(), 24);
        for row in rows {
            let request = row["request"].as_str().expect("request");
            let resolved = row["resolved"].as_str().expect("resolved");
            assert_eq!(resolve_requested_path(request), resolved, "{request:?}");
            let literal = resolved == request;
            assert_eq!(strict_unquote(request).is_none(), literal, "{request:?}");
        }
    }

    /// The case file's `generated.diff` golden as text.
    fn generated_diff(cases: &serde_json::Value) -> String {
        let lines: Vec<&str> = cases["generated"]["diff"]
            .as_array()
            .expect("generated diff")
            .iter()
            .map(|l| l.as_str().expect("generated line"))
            .collect();
        lines.join("\n") + "\n"
    }

    #[test]
    fn pr_diff_labels_round_trip_through_the_lookup() {
        let cases = pr_diff_cases();
        for diff in [case_diff(&cases), generated_diff(&cases)] {
            assert_eq!(
                round_trip_misses(&diff, &marker_label),
                Vec::<String>::new()
            );
        }
        // The two `cfg/link` parts return each other; the part named only by its
        // header returns itself.
        let diff = case_diff(&cases);
        let link = pr_diff_file_sections(&diff, "cfg/link");
        assert_eq!(link.len(), 2);
        let cut = pr_diff_file_sections(&diff, "cut/new.txt");
        assert_eq!(
            cut,
            ["diff --git a/cut/old name.txt b/cut/new.txt\nsimilarity index 90%\n"]
        );
    }

    /// The parts of `diff` a lookup under `resolve` returns for `request`.
    fn lookup_under<'a>(diff: &'a str, request: &str, resolve: fn(&str) -> String) -> Vec<&'a str> {
        let name = resolve(request);
        diff_parts(diff)
            .into_iter()
            .filter(|part| {
                let (file, old) = section_names(part);
                file.as_deref() == Some(name.as_str()) || old.as_deref() == Some(name.as_str())
            })
            .map(first_line)
            .collect()
    }

    /// Controls: a label read from the header's equal-names split first names the
    /// other file for the `p b/n.txt b/p` rename, and a raw label for the file named
    /// `"q"` finds nothing, so both fail the round trip; decoding an unquoted request
    /// maps the two-backslash spelling onto the one-backslash file.
    #[test]
    fn pr_diff_path_controls_fail_under_the_rules_it_replaces() {
        let cases = pr_diff_cases();
        let diff = case_diff(&cases);
        let equal_split = |part: &str| {
            let names = first_line(part).strip_prefix("diff --git a/")?;
            let half = names.len().checked_sub(3)? / 2;
            let split = names.len() >= 5
                && (names.len() - 3) % 2 == 0
                && names.get(half..half + 3) == Some(" b/")
                && names[..half] == names[half + 3..];
            split.then(|| names[..half].to_string())
        };
        let header_first = |part: &str| equal_split(part).or_else(|| marker_label(part));
        let misses = round_trip_misses(&diff, &header_first);
        assert_eq!(
            misses,
            ["diff --git a/p b/n.txt b/p b/n.txt\nsimilarity index 100%"]
        );
        let raw = |part: &str| section_names(part).0;
        let misses = round_trip_misses(&diff, &raw);
        assert!(
            misses
                .iter()
                .any(|m| m.starts_with("diff --git \"a/\\\"q\\\"\"")),
            "{misses:?}"
        );
        let permissive = |request: &str| unescape_c_quoted(request);
        assert_eq!(
            lookup_under(&diff, "odd/p\\\\q.txt", permissive),
            ["diff --git \"a/odd/p\\\\q.txt\" \"b/odd/p\\\\q.txt\""]
        );
        assert_eq!(
            lookup_under(&diff, "odd/p\\\\q.txt", resolve_requested_path),
            ["diff --git \"a/odd/p\\\\\\\\q.txt\" \"b/odd/p\\\\\\\\q.txt\""]
        );
    }

    #[test]
    fn pr_diff_lookups_follow_the_shared_rows() {
        let cases = pr_diff_cases();
        let diff = case_diff(&cases);
        let all = cases["lookups"].as_array().expect("lookups");
        assert_eq!(all.len(), 56);
        for case in all {
            let path = case["request"].as_str().expect("request");
            let expected: Vec<&str> = case["sections"]
                .as_array()
                .expect("sections")
                .iter()
                .map(|s| s.as_str().expect("section"))
                .collect();
            let sections = pr_diff_file_sections(&diff, path);
            let firsts: Vec<&str> = sections.iter().map(|s| first_line(s)).collect();
            assert_eq!(firsts, expected, "case {path:?}");
            let answer = pr_diff_for_path(&diff, path);
            if expected.is_empty() {
                assert_eq!(answer, missing(&cases, "missing", path), "case {path:?}");
            } else {
                assert_eq!(
                    answer,
                    PrDiffPart::Sections(sections.concat()),
                    "case {path:?}"
                );
            }
        }
    }

    /// The case file's `cuts` texts, each joined with no final LF, as the read limit
    /// leaves one, beside its row.
    fn cut_diffs(cases: &serde_json::Value) -> Vec<(String, &serde_json::Value)> {
        cases["cuts"]
            .as_array()
            .expect("cuts")
            .iter()
            .map(|cut| {
                let lines: Vec<&str> = cut["diff"]
                    .as_array()
                    .expect("cut diff")
                    .iter()
                    .map(|l| l.as_str().expect("cut line"))
                    .collect();
                (lines.join("\n"), cut)
            })
            .collect()
    }

    /// Every `cuts` row, cut and with its final LF restored, each mismatch listed
    /// with what the twin returned.
    #[test]
    fn a_cut_final_line_names_no_part() {
        let cases = pr_diff_cases();
        let cuts = cut_diffs(&cases);
        assert_eq!(cuts.len(), 21);
        let mut misses = Vec::new();
        for (diff, cut) in &cuts {
            let parts = diff_parts(diff);
            let rows = cut["sections"].as_array().expect("sections");
            assert_eq!(parts.len(), rows.len(), "{diff:?}");
            for (part, row) in parts.iter().zip(rows) {
                let (file, old) = section_names(part);
                let label = marker_label(part);
                let want = (row["file"].as_str(), row["old"].as_str());
                if (file.as_deref(), old.as_deref()) != want
                    || label.as_deref() != row["label"].as_str()
                {
                    misses.push(format!("cut {part:?}: {file:?} {old:?} {label:?}"));
                }
            }
            let whole = format!("{diff}\n");
            let parts = diff_parts(&whole);
            let rows = cut["restored"].as_array().expect("restored");
            assert_eq!(parts.len(), rows.len(), "{whole:?}");
            for (part, row) in parts.iter().zip(rows) {
                let (file, old) = section_names(part);
                if (file.as_deref(), old.as_deref()) != (row["file"].as_str(), row["old"].as_str())
                {
                    misses.push(format!("restored {part:?}: {file:?} {old:?}"));
                }
            }
            for lookup in cut["lookups"].as_array().expect("lookups") {
                let request = lookup["request"].as_str().expect("request");
                let expected: Vec<&str> = lookup["sections"]
                    .as_array()
                    .expect("lookup sections")
                    .iter()
                    .map(|s| s.as_str().expect("section"))
                    .collect();
                let found = pr_diff_file_sections(diff, request);
                let firsts: Vec<&str> = found.iter().map(|s| first_line(s)).collect();
                if firsts != expected {
                    misses.push(format!("lookup {request:?} in {diff:?}: {firsts:?}"));
                }
            }
        }
        assert_eq!(misses, Vec::<String>::new());
    }

    #[test]
    fn a_cut_text_at_the_limit_matches_only_complete_names() {
        let cases = pr_diff_cases();
        let (tail, _) = cut_diffs(&cases).swap_remove(0);
        let cut_at = cut_at_bytes(&cases);
        let mut diff = "diff --git a/fill.txt b/fill.txt\n".to_string();
        diff.push_str(&"x".repeat(cut_at - tail.len() - 1 - diff.len()));
        diff.push('\n');
        diff.push_str(&tail);
        assert_eq!(diff.len(), cut_at);
        assert_eq!(
            pr_diff_for_path(&diff, "src/pay"),
            missing(&cases, "missingCut", "src/pay")
        );
        let PrDiffPart::Sections(named) = pr_diff_for_path(&diff, "src/payment.ts") else {
            panic!("src/payment.ts matched nothing");
        };
        assert!(named.starts_with("diff --git a/src/payment.ts"), "{named}");
        let tail_end = format!("+++ b/src/pay{}", case_str(&cases, "cutTail"));
        assert!(named.ends_with(&tail_end), "{named}");
    }

    /// The case file's `headerCuts` rows: the case diff's first `cfg/link` part, then
    /// each row's cut tail, behind filler that brings the text to the read limit. A tail
    /// cut inside its header names nothing and adds `cutHeaderTail`; a tail that names a
    /// part keeps the notes a named final part gets.
    #[test]
    fn a_cut_inside_a_later_header_notes_the_matched_file() {
        let cases = pr_diff_cases();
        let header_cuts = &cases["headerCuts"];
        let path = header_cuts["path"].as_str().expect("path");
        let case = case_diff(&cases);
        let head = pr_diff_file_sections(&case, path)[0];
        let rows = header_cuts["rows"].as_array().expect("rows");
        assert_eq!(rows.len(), 3);
        for row in rows {
            let tail: Vec<&str> = row["tail"]
                .as_array()
                .expect("tail")
                .iter()
                .map(|l| l.as_str().expect("tail line"))
                .collect();
            let tail = tail.join("\n");
            let fill = "diff --git a/fill.txt b/fill.txt\n";
            let pad = cut_at_bytes(&cases) - head.len() - tail.len() - fill.len() - 1;
            let diff = format!("{fill}{}\n{head}{tail}", "x".repeat(pad));
            assert_eq!(diff.len(), cut_at_bytes(&cases));
            let mut want = head.to_string();
            if row["matches"].as_u64() == Some(2) {
                want.push_str(&tail);
            }
            if let Some(note) = row["note"].as_str() {
                want.push_str(case_str(&cases, note));
            }
            assert_eq!(
                pr_diff_for_path(&diff, path),
                PrDiffPart::Sections(want),
                "{tail:?}"
            );
        }
    }

    /// The case file's `oversized` recipe: the false part (its header, then
    /// `fillCount` fill lines) ahead of the real part, every line ending in `\n`.
    fn oversized_diff(cases: &serde_json::Value) -> (String, String) {
        let recipe = &cases["oversized"];
        let fill = format!("{}\n", recipe["fillLine"].as_str().expect("fillLine"));
        let count =
            usize::try_from(recipe["fillCount"].as_u64().expect("fillCount")).expect("fits");
        let real: Vec<&str> = recipe["real"]
            .as_array()
            .expect("real")
            .iter()
            .map(|l| l.as_str().expect("real line"))
            .collect();
        let real = real.join("\n") + "\n";
        let header = recipe["falseHeader"].as_str().expect("falseHeader");
        let diff = format!("{header}\n{}{real}", fill.repeat(count));
        (diff, real)
    }

    #[test]
    fn pr_diff_path_returns_the_real_file_behind_an_oversized_alias() {
        let cases = pr_diff_cases();
        let (diff, real) = oversized_diff(&cases);
        assert!(diff.len() - real.len() > GH_TEXT_MAX_BYTES);
        let path = cases["oversized"]["path"].as_str().expect("path");
        assert_eq!(pr_diff_for_path(&diff, path), PrDiffPart::Sections(real));
    }

    #[test]
    fn pr_diff_path_refuses_only_the_six_whitespace_characters() {
        let cases = pr_diff_cases();
        for refused in cases["refusals"].as_array().expect("refusals") {
            let path = refused.as_str().expect("refusal entry");
            assert!(is_refused_pr_diff_path(path), "{path:?}");
        }
        assert!(is_refused_pr_diff_path("\x0b"));
        assert!(is_refused_pr_diff_path("\x0b\x0c"));
        let diff = case_diff(&cases);
        for code in [0xfeff, 0xa0] {
            let path = char::from_u32(code).expect("char").to_string();
            assert!(!is_refused_pr_diff_path(&path), "U+{code:04X}");
            assert_eq!(
                pr_diff_for_path(&diff, &path),
                missing(&cases, "missing", &path),
                "U+{code:04X}"
            );
        }
    }

    /// The tool's own order over every case-file part: its label passes the refusal,
    /// then resolves and matches the part. Control: without `marker_label`'s blank
    /// arm the one-space file's label is a bare space, which the tool refuses.
    #[test]
    fn pr_diff_tool_answers_every_part_by_its_label() {
        let cases = pr_diff_cases();
        let diff = case_diff(&cases);
        for part in diff_parts(&diff) {
            let Some(label) = marker_label(part) else {
                continue;
            };
            assert!(!is_refused_pr_diff_path(&label), "{label:?}");
            let PrDiffPart::Sections(text) = pr_diff_for_path(&diff, &label) else {
                panic!("{label:?} matched nothing");
            };
            assert!(text.contains(part), "{label:?}: {text}");
        }
        let one_space = diff_parts(&diff)
            .into_iter()
            .find(|part| section_names(part).0.as_deref() == Some(" "))
            .expect("the one-space part");
        assert_eq!(marker_label(one_space).as_deref(), Some("\" \""));
        assert!(is_refused_pr_diff_path(" "));
    }

    #[test]
    fn pr_diff_path_matches_a_bom_led_name_with_its_bom() {
        let cases = pr_diff_cases();
        let diff = case_diff(&cases);
        let path = format!("{}lead.txt", char::from_u32(0xfeff).expect("char"));
        let sections = pr_diff_file_sections(&diff, &path);
        let firsts: Vec<&str> = sections.iter().map(|s| first_line(s)).collect();
        assert_eq!(
            firsts,
            ["diff --git a/plain.txt \"b/\\357\\273\\277lead.txt\""]
        );
    }

    #[test]
    fn pr_diff_path_compares_hostile_paths_as_text() {
        let cases = pr_diff_cases();
        let diff = case_diff(&cases);
        for path in ["../../etc/passwd", "src\\app.ts", "src/app.ts\n"] {
            assert_eq!(
                pr_diff_for_path(&diff, path),
                missing(&cases, "missing", path),
                "{path:?}"
            );
        }
    }

    /// A diff of exactly `len` bytes whose final part is `big.txt`.
    fn diff_ending_in_big(len: usize) -> (String, usize) {
        let head = "diff --git a/small.txt b/small.txt\n+++ b/small.txt\n+x\n";
        let big = "diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -0,0 +1 @@\n+";
        let mut diff = format!("{head}{big}");
        diff.push_str(&"y".repeat(len - diff.len()));
        (diff, head.len())
    }

    #[test]
    fn pr_diff_path_flags_a_final_part_at_the_read_limit() {
        let cases = pr_diff_cases();
        let cut_at = cut_at_bytes(&cases);
        let tail = case_str(&cases, "cutTail");

        let (diff, big_at) = diff_ending_in_big(cut_at);
        assert_eq!(diff.len(), cut_at);
        let capped = cap_head(diff[big_at..].to_string(), GH_TEXT_MAX_BYTES);
        assert_eq!(
            pr_diff_for_path(&diff, "big.txt"),
            PrDiffPart::Sections(format!("{capped}{tail}"))
        );
        // The small part isn't the final one, so it reads as whole.
        assert_eq!(
            pr_diff_for_path(&diff, "small.txt"),
            PrDiffPart::Sections(diff[..big_at].to_string())
        );

        let followed = format!("{diff}\ndiff --git a/after.txt b/after.txt\n");
        let big_part = &followed[big_at..=cut_at];
        assert_eq!(
            pr_diff_for_path(&followed, "big.txt"),
            PrDiffPart::Sections(cap_head(big_part.to_string(), GH_TEXT_MAX_BYTES))
        );

        let (shorter, _) = diff_ending_in_big(cut_at - 1);
        assert_eq!(
            pr_diff_for_path(&shorter, "big.txt"),
            PrDiffPart::Sections(cap_head(shorter[big_at..].to_string(), GH_TEXT_MAX_BYTES))
        );
    }

    #[test]
    fn pr_diff_path_miss_hedges_at_the_read_limit() {
        let cases = pr_diff_cases();
        let cut_at = cut_at_bytes(&cases);
        let at_limit = "x".repeat(cut_at);
        assert_eq!(
            pr_diff_for_path(&at_limit, "a.txt"),
            missing(&cases, "missingCut", "a.txt")
        );
        let under = "x".repeat(cut_at - 1);
        assert_eq!(
            pr_diff_for_path(&under, "a.txt"),
            missing(&cases, "missing", "a.txt")
        );
        // Bytes decide: two-byte characters reach the limit at half the char count.
        let wide = "\u{e9}".repeat(cut_at.div_ceil(2));
        assert_eq!(
            pr_diff_for_path(&wide, "a.txt"),
            missing(&cases, "missingCut", "a.txt")
        );
    }

    #[test]
    fn pr_diff_path_caps_a_long_section_with_the_head_marker() {
        let mut diff = String::from("diff --git a/cap.txt b/cap.txt\n+++ b/cap.txt\n");
        diff.push_str(&"+line\n".repeat(150_000));
        let PrDiffPart::Sections(text) = pr_diff_for_path(&diff, "cap.txt") else {
            panic!("cap.txt matches");
        };
        let head = text
            .strip_suffix("\n\n…[truncated]")
            .expect("head-capped marker");
        assert!(head.len() <= GH_TEXT_MAX_BYTES, "{}", head.len());
        assert!(diff.starts_with(head));
    }

    #[test]
    fn pull_request_diff_schema_takes_an_optional_path() {
        let tool = GitDesktopMcp::read_forge_router()
            .list_all()
            .into_iter()
            .find(|t| t.name == "pull_request_diff")
            .expect("pull_request_diff is listed");
        let schema = serde_json::Value::Object((*tool.input_schema).clone());
        let props = schema["properties"].as_object().expect("properties");
        let mut names: Vec<&str> = props.keys().map(String::as_str).collect();
        names.sort_unstable();
        assert_eq!(names, ["number", "path"], "{schema}");
        assert_eq!(
            schema["required"],
            serde_json::json!(["number"]),
            "{schema}"
        );
        assert_eq!(
            props["path"]["description"],
            "A changed file's repo-relative path (either side of a rename), plain or in \
             git's quoted form of the path itself, with its quotes and without the a/ or b/ \
             prefix; a file whose own name is a fully quoted string, or blank, takes the \
             quoted form, as the diff's markers spell it. Omit it for the whole diff from \
             its start.",
            "{schema}"
        );
    }

    /// The refusal answers before the forge read: the repository folder doesn't exist,
    /// so a path that passes the check fails at the read's first git step instead.
    #[tokio::test]
    async fn pull_request_diff_refuses_an_empty_path_before_the_forge_read() {
        use rmcp::model::ErrorCode;
        let cases = pr_diff_cases();
        let missing_repo = std::env::temp_dir().join(format!(
            "gd-pr-diff-path-absent-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        assert!(!missing_repo.exists());
        let h = GitDesktopMcp::with_options(
            missing_repo.to_string_lossy().into_owned(),
            false,
            false,
            false,
            false,
        );
        let mut refused: Vec<String> = cases["refusals"]
            .as_array()
            .expect("refusals")
            .iter()
            .map(|r| r.as_str().expect("refusal entry").to_string())
            .collect();
        refused.push("\x0b".to_string());
        for path in refused {
            let err = h
                .pull_request_diff(Parameters(PrDiffArgs {
                    number: 1,
                    path: Some(path.clone()),
                }))
                .await
                .expect_err("refused");
            assert_eq!(err.code, ErrorCode::INVALID_PARAMS, "{path:?}");
            assert_eq!(err.message, case_str(&cases, "refusal"), "{path:?}");
        }
        let err = h
            .pull_request_diff(Parameters(PrDiffArgs {
                number: 1,
                path: Some("a.txt".to_string()),
            }))
            .await
            .expect_err("the forge read fails");
        assert_eq!(err.code, ErrorCode::INTERNAL_ERROR, "{}", err.message);
        assert!(!missing_repo.exists());
    }
}
