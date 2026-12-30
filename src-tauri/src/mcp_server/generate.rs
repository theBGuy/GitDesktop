//! AI-generation **recipe** tools.
//!
//! These tools do NOT call a model. Each assembles GitDesktop's fully-prepared
//! generation context — the same system + user prompt the in-app AI feature builds —
//! and returns it as `{ system, prompt, note }` for the CALLING agent to complete.
//!
//! KEEP IN SYNC: src/lib/ai/prompt.ts (BASE_SYSTEM, buildCommitPrompt, buildPrPrompt,
//! buildBranchNamePrompt) and src/lib/ai/truncate.ts (budgetDiff, DIFF_CHAR_BUDGET,
//! PER_FILE_CAP, LOW_VALUE_PATH, splitIntoFileSections) — same section headers,
//! ordering, constraints, low-value filtering, per-file cap, and marker copy.
//!
//! Two deliberate divergences from the TS path: the recipe tools keep the DEFAULT
//! budget constants (the TS review path scales them per reviewing model via
//! src/lib/ai/context-budget.ts; no model is known here), and the truncation markers
//! omit the TS `N file(s) omitted: …` clause because `budget_diff` doesn't return the
//! omitted names.
//!
//! The raw diff is requested at the same 200_000-byte `RAW_DIFF_MAX_BYTES` the TS call
//! sites use, and the truncation flag is set when EITHER the git cap or budgeting
//! truncated — matching the TS `budgeted.truncated || diffTruncated`.

use std::collections::HashMap;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, GetPromptResult, PromptMessage, Role};
use rmcp::{prompt, prompt_router, schemars, tool, tool_router, ErrorData as McpError};

use super::{app_err, ensure_not_flag, json_result, to_value, GitDesktopMcp};
use crate::git::types::DiffStatEntry;

/// Raw diff bytes requested from the git layer, matching the TS generation call sites'
/// `RAW_DIFF_MAX_BYTES` (useGenerateCommitMessage / useGeneratePrDescription /
/// useGenerateBranchName). The git layer caps at a file boundary; the 80KB prompt-side
/// budget (`budget_diff`) is applied after.
const RAW_DIFF_MAX_BYTES: usize = 200_000;

// ---- System prompts (mirror src/lib/ai/prompt.ts verbatim) ----------------

/// Mirrors `BASE_SYSTEM` in src/lib/ai/prompt.ts. KEEP IN SYNC.
const BASE_SYSTEM: &str = "You write git commit messages.\n\
Output ONLY the commit message itself: the first line is the subject (imperative mood, at most 72 characters), then a blank line, then a body explaining what changed and why — a few sentences for a focused change; for a larger change spanning several areas, a short dash-bullet list with one line per area, most important first, naming the concrete surfaces touched. Omit the body only for a trivial, self-explanatory change.\n\
Never reference issue or PR numbers, tickets, or links (e.g. \"Closes #123\") — you can't see the issue tracker, so any such reference is fabricated.\n\
Do not wrap the message in markdown fences. Do not add commentary before or after the message.";

/// Mirrors `BRANCH_SYSTEM` in src/lib/ai/prompt.ts. KEEP IN SYNC.
const BRANCH_SYSTEM: &str = "You generate a single git branch name for a set of code changes.\n\
Output ONLY the branch name — one line, nothing else: no quotes, no explanation, no markdown, no trailing period.\n\
Use lowercase kebab-case, 2-5 words, specific to what the change does (avoid generic names like \"updates\" or \"changes\").\n\
When branch-prefix counts are listed below, take the prefix that fits this change from that list rather than inventing one; where the bare-names row leads, a bare name is the fitting choice.\n\
When no counts are listed, just name the change clearly — a conventional type prefix is optional there, neither required nor forbidden.\n\
Never use spaces, uppercase, or characters invalid in a git ref name.";

/// Mirrors `PR_SYSTEM` in src/lib/ai/prompt.ts (the GitHub base). KEEP IN SYNC.
const PR_SYSTEM: &str = "You write GitHub pull request descriptions for reviewers.\n\
\n\
First line: the PR title — concise, imperative mood, no trailing period, no \"PR:\"/\"Title:\" prefix.\n\
Then a blank line, then the description in GitHub-flavored Markdown.\n\
\n\
Structure the description like a strong human-written PR:\n\
- Open with a 1-3 sentence summary that states what the change accomplishes AND why — the goal or motivation behind it — not just a restatement of the diff.\n\
- Then cover the notable changes. If the diff spans several distinct areas or concerns, GROUP related changes under short `###` section headings (by feature, layer, or component, e.g. \"### API layer\", \"### Documentation\") with a few bullets under each. If the change is small or single-purpose, skip the headings and use one flat bulleted list.\n\
- In every bullet, name the concrete file, directory, or symbol involved so a reviewer can find it — e.g. \"Adds validation in `src/contact.ts`\". This grounding is what makes the description trustworthy.\n\
- Order from most to least significant. Be specific and factual; describe only what the diff shows. Do not invent changes, tests, motivations, or file names you cannot see.\n\
- NEVER reference issue or PR numbers, tickets, milestones, or external links (e.g. \"Closes #123\", \"part of #60\", \"fixes JIRA-4\"). You have no access to the issue tracker, so any such reference is fabricated — leave them out entirely.\n\
\n\
Do not wrap the output in code fences. Do not add commentary before the title or after the body.";

/// The provider-specific nouns/wording a PR prompt needs — mirrors `PlatformCopy`
/// and `platformCopy` in src/lib/ai/prompt.ts. The `provider` arg is the frontend
/// tag `"github"`/`"gitlab"`/`"bitbucket"`; an unknown or None value keeps the
/// GitHub wording byte-for-byte. KEEP IN SYNC.
struct PlatformCopy {
    pr_noun: &'static str,
    markdown_flavor: &'static str,
}

fn platform_copy(provider: Option<&str>) -> PlatformCopy {
    match provider {
        Some("gitlab") => PlatformCopy {
            pr_noun: "merge request",
            markdown_flavor: "GitLab-flavored Markdown",
        },
        Some("bitbucket") => PlatformCopy {
            pr_noun: "pull request",
            markdown_flavor: "Bitbucket-compatible Markdown (avoid GitHub-only extensions)",
        },
        _ => PlatformCopy {
            pr_noun: "pull request",
            markdown_flavor: "GitHub-flavored Markdown",
        },
    }
}

/// Mirrors `prSystemFor` in src/lib/ai/prompt.ts: GitHub (or absent) returns
/// `PR_SYSTEM` verbatim; the others swap only the change-request noun and the
/// markdown-flavor phrase by the same targeted replacements. KEEP IN SYNC.
fn pr_system_for(provider: Option<&str>) -> String {
    match provider {
        None | Some("github") => PR_SYSTEM.to_string(),
        _ => {
            let copy = platform_copy(provider);
            let host = match provider {
                Some("gitlab") => "GitLab",
                Some("bitbucket") => "Bitbucket",
                _ => "GitHub",
            };
            let abbrev = if copy.pr_noun == "merge request" {
                "MR"
            } else {
                "PR"
            };
            PR_SYSTEM
                .replacen(
                    "GitHub pull request",
                    &format!("{host} {}", copy.pr_noun),
                    1,
                )
                .replacen("the PR title", &format!("the {} title", copy.pr_noun), 1)
                .replacen("no \"PR:\"", &format!("no \"{abbrev}:\""), 1)
                .replacen(
                    "human-written PR:",
                    &format!("human-written {}:", copy.pr_noun),
                    1,
                )
                .replacen(
                    "issue or PR numbers",
                    &format!("issue or {abbrev} numbers"),
                    1,
                )
                .replacen("GitHub-flavored Markdown", copy.markdown_flavor, 1)
        }
    }
}

/// Append the optional `## Project instructions` / `## User instructions` sections,
/// in that order, gated on non-empty — mirroring every TS builder. `repo_instructions`
/// arrives pre-trimmed; `global_instructions` is trimmed here like the TS guard.
fn push_instruction_sections(
    parts: &mut Vec<String>,
    repo_instructions: Option<&str>,
    global_instructions: &str,
) {
    if let Some(repo) = repo_instructions {
        if !repo.is_empty() {
            parts.push(format!("## Project instructions\n{repo}"));
        }
    }
    let global = global_instructions.trim();
    if !global.is_empty() {
        parts.push(format!("## User instructions\n{global}"));
    }
}

/// One file-summary line per changed file, mirroring the TS `.map(...)`:
/// `path (binary)` for binaries, else `path +A -D`.
fn file_summary_line(f: &DiffStatEntry) -> String {
    if f.is_binary {
        format!("{} (binary)", f.path)
    } else {
        format!("{} +{} -{}", f.path, f.added, f.deleted)
    }
}

/// Binary file sections never help the model; drop them, mirroring the TS
/// `stripBinarySections` (split on the `diff --git ` boundary, drop any section
/// containing a `Binary files ` line, rejoin).
fn strip_binary_sections(diff_text: &str) -> String {
    if diff_text.is_empty() {
        return String::new();
    }
    // Split so each section starts at a `diff --git ` header (the first section
    // before any header, if any, is kept as-is).
    let mut out = String::with_capacity(diff_text.len());
    let mut sections: Vec<&str> = Vec::new();
    let mut last = 0usize;
    let bytes = diff_text.as_bytes();
    let marker = "diff --git ";
    let mut i = 0usize;
    while i < diff_text.len() {
        let at_start = i == 0;
        let after_newline = i > 0 && bytes[i - 1] == b'\n';
        // Safe to slice at `i`: this branch only evaluates when `i` is 0 or just past an
        // ASCII '\n' — both always char boundaries. (Not a UTF-8 bug; don't re-flag.)
        if (at_start || after_newline) && diff_text[i..].starts_with(marker) {
            if i != last {
                sections.push(&diff_text[last..i]);
                last = i;
            }
            i += marker.len();
        } else {
            i += 1;
        }
    }
    sections.push(&diff_text[last..]);
    for section in sections {
        if !section.contains("\nBinary files ") {
            out.push_str(section);
        }
    }
    out
}

// ---- Diff budgeting (mirrors budgetDiff in src/lib/ai/truncate.ts) ----------
//
// KEEP IN SYNC with truncate.ts (budgetDiff, DIFF_CHAR_BUDGET, PER_FILE_CAP,
// LOW_VALUE_PATH, splitIntoFileSections).

/// Character budget for the diff inside the prompt — mirrors `DIFF_CHAR_BUDGET`
/// in truncate.ts. Below this the diff passes through byte-identical to the raw
/// (post-binary-strip) text; only larger diffs get filtered/capped.
const DIFF_CHAR_BUDGET: usize = 80_000;
/// Cap applied to each individual oversized file section once over budget —
/// mirrors `PER_FILE_CAP` in truncate.ts.
const PER_FILE_CAP: usize = 6_000;

/// A single `diff --git` file section: the label its truncation markers print (the
/// section's marker label, else its header line), its decoded name, and its text.
struct DiffFileSection<'a> {
    path: String,
    name: Option<String>,
    text: &'a str,
}

/// True when a path is a low-value / generated file whose diff is dropped first
/// under budget — mirrors the `LOW_VALUE_PATH` regex in truncate.ts exactly
/// (lockfiles, `*.min.js`/`*.min.css`, `*.map`, `*.snap`). Matched on the path's
/// final segment for the lockfile names, and on the suffix for the extensions.
fn is_low_value_path(path: &str) -> bool {
    // The final path segment (the regex anchors the lockfile alternation with
    // `(^|\/)` … `$`, i.e. the basename).
    let basename = path.rsplit('/').next().unwrap_or(path);
    const LOCKFILE_BASENAMES: &[&str] = &[
        "pnpm-lock.yaml",
        "package-lock.json",
        "yarn.lock",
        "Cargo.lock",
        "composer.lock",
        "Gemfile.lock",
        "go.sum",
    ];
    if LOCKFILE_BASENAMES.contains(&basename) {
        return true;
    }
    // `bun\.lockb?` — bun.lock or bun.lockb.
    if basename == "bun.lock" || basename == "bun.lockb" {
        return true;
    }
    // Suffix alternation `\.min\.(js|css)$` and `\.(map|snap)$` (anywhere in the
    // path, matching the un-anchored regex branches).
    path.ends_with(".min.js")
        || path.ends_with(".min.css")
        || path.ends_with(".map")
        || path.ends_with(".snap")
}

/// Split a diff into `diff --git` file sections, mirroring `splitIntoFileSections` in
/// truncate.ts: split so each section starts at a `diff --git ` header and drop
/// whitespace-only parts. A section's label is read_forge.rs's `name_label` of its
/// decoded new name, else its old name (C-quoted when it begins with `"`, holds a C0
/// control or DEL, or is blank), the spelling the `pull_request_diff` lookup finds,
/// else the whole header line; the low-value filter reads the decoded name.
fn split_into_file_sections(diff_text: &str) -> Vec<DiffFileSection<'_>> {
    let mut starts: Vec<usize> = Vec::new();
    let bytes = diff_text.as_bytes();
    let marker = "diff --git ";
    let mut i = 0usize;
    while i < diff_text.len() {
        let at_start = i == 0;
        let after_newline = i > 0 && bytes[i - 1] == b'\n';
        // Safe to slice at `i`: this branch only evaluates when `i` is 0 or just past an
        // ASCII '\n' — both always char boundaries. (Not a UTF-8 bug; don't re-flag.)
        if (at_start || after_newline) && diff_text[i..].starts_with(marker) {
            starts.push(i);
            i += marker.len();
        } else {
            i += 1;
        }
    }
    let mut sections = Vec::new();
    for (idx, &start) in starts.iter().enumerate() {
        let end = starts.get(idx + 1).copied().unwrap_or(diff_text.len());
        let part = &diff_text[start..end];
        if part.trim().is_empty() {
            continue;
        }
        let header = part.split('\n').next().unwrap_or(part);
        let (file, old) = super::read_forge::section_names(part);
        let name = file.or(old);
        let path = name
            .as_deref()
            .map_or_else(|| header.to_string(), super::read_forge::name_label);
        sections.push(DiffFileSection {
            path,
            name,
            text: part,
        });
    }
    sections
}

/// Char-boundary-safe head slice to at most `max` bytes. The TS `.slice(0, n)` counts
/// UTF-16 units; diffs are near-ASCII so a byte cut matches in practice — this only
/// avoids panicking mid-codepoint.
fn head_slice(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// The budgeted diff and whether budgeting truncated it (mirrors `BudgetedDiff`,
/// minus `omittedFiles` — the recipe markers don't enumerate omitted files, per
/// the module divergence note).
struct BudgetedDiff {
    text: String,
    truncated: bool,
}

/// Fit a (binary-stripped) diff into the prompt budget — a faithful port of
/// `budgetDiff` in truncate.ts: drop low-value/generated file sections first, then
/// cap each remaining oversized section at `PER_FILE_CAP`, then hard-cap the total
/// by greedily including sections that fit. Below `DIFF_CHAR_BUDGET` the input
/// passes through unchanged (not truncated). KEEP IN SYNC.
fn budget_diff(diff_text: &str) -> BudgetedDiff {
    if diff_text.len() <= DIFF_CHAR_BUDGET {
        return BudgetedDiff {
            text: diff_text.to_string(),
            truncated: false,
        };
    }

    let sections = split_into_file_sections(diff_text);

    // 1. Drop low-value sections.
    let mut kept: Vec<(String, String)> = Vec::new();
    for s in sections {
        if is_low_value_path(s.name.as_deref().unwrap_or(&s.path)) {
            continue;
        }
        kept.push((s.path, s.text.to_string()));
    }

    // 2. If still over budget, cap each oversized section at PER_FILE_CAP.
    let total: usize = kept.iter().map(|(_, t)| t.len()).sum();
    if total > DIFF_CHAR_BUDGET {
        for (path, text) in kept.iter_mut() {
            if text.len() > PER_FILE_CAP {
                *text = format!(
                    "{}\n[... rest of {} truncated]\n",
                    head_slice(text, PER_FILE_CAP),
                    path
                );
            }
        }
    }

    // 3. Hard-cap the total: greedily include sections that fit under budget.
    let mut included = String::new();
    let mut used = 0usize;
    for (_, text) in &kept {
        if used + text.len() > DIFF_CHAR_BUDGET {
            continue;
        }
        included.push_str(text);
        used += text.len();
    }

    BudgetedDiff {
        text: included,
        truncated: true,
    }
}

/// Extract candidate issue numbers from git text (branch name, commit subjects).
/// Deduplicated, first-occurrence order. KEEP IN SYNC: `extractIssueNumbers` in
/// src/lib/issues/extract.ts — both use explicit leading-boundary matching (no
/// lookbehind) so behavior stays identical. Three patterns run over the FULL text in
/// order 1→2→3 and dedupe across all three. Case table: see the unit tests.
fn extract_issue_numbers(text: &str) -> Vec<u64> {
    let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
    let mut out: Vec<u64> = Vec::new();
    let bytes = text.as_bytes();

    // Parse a run of ASCII digits starting at `start`, returning (value, end).
    // `None` when there are no digits or the value overflows u64.
    fn parse_digits(bytes: &[u8], start: usize) -> Option<(u64, usize)> {
        let mut i = start;
        let mut value: u64 = 0;
        let mut any = false;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            any = true;
            value = value
                .checked_mul(10)?
                .checked_add((bytes[i] - b'0') as u64)?;
            i += 1;
        }
        if any {
            Some((value, i))
        } else {
            None
        }
    }

    let push = |n: u64, seen: &mut std::collections::HashSet<u64>, out: &mut Vec<u64>| {
        // Drop 0 and anything > 999_999_999 (mirrors the TS guard).
        if n == 0 || n > 999_999_999 {
            return;
        }
        if seen.insert(n) {
            out.push(n);
        }
    };

    // Pattern 1: `#123` where `#` is at start or preceded by a char that is NOT
    // `[A-Za-z0-9&]` (the `&` guard excludes HTML entities like `&#39;`).
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'#' {
            let prev_ok = if i == 0 {
                true
            } else {
                let p = bytes[i - 1];
                !(p.is_ascii_alphanumeric() || p == b'&')
            };
            if prev_ok {
                if let Some((n, _)) = parse_digits(bytes, i + 1) {
                    push(n, &mut seen, &mut out);
                }
            }
        }
        i += 1;
    }

    // Pattern 2: a segment-leading `123-` where the digits are at start or
    // preceded by `/`.
    i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let at_boundary = i == 0 || bytes[i - 1] == b'/';
            if at_boundary {
                if let Some((n, end)) = parse_digits(bytes, i) {
                    if end < bytes.len() && bytes[end] == b'-' {
                        push(n, &mut seen, &mut out);
                    }
                    // Skip past this digit run either way (it can't start another
                    // boundary match mid-run).
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }

    // Pattern 3: `issue-123` / `gh-123` case-insensitive, preceded by start or a
    // non-alphanumeric.
    i = 0;
    while i < bytes.len() {
        let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if prev_ok {
            let rest = &bytes[i..];
            let prefix_len = if rest.len() >= 6 && rest[..5].eq_ignore_ascii_case(b"issue") {
                Some(5usize)
            } else if rest.len() >= 3 && rest[..2].eq_ignore_ascii_case(b"gh") {
                Some(2usize)
            } else {
                None
            };
            if let Some(plen) = prefix_len {
                if bytes[i + plen] == b'-' {
                    if let Some((n, _)) = parse_digits(bytes, i + plen + 1) {
                        push(n, &mut seen, &mut out);
                    }
                }
            }
        }
        i += 1;
    }

    out
}

/// Extract the linked project's Jira issue keys from git text — `<PROJECTKEY>-\d+`
/// case-insensitive, deduped, first-occurrence order, upper-cased. KEEP IN SYNC:
/// `extractJiraKeys` in src/lib/jira/keys.ts (same boundary table; hand-rolled scan,
/// no lookbehind). LEFT: the preceding char must not be `[A-Za-z0-9]` — underscore IS
/// allowed. RIGHT: reject a letter suffix (`MYT-12a`) and a version-like `dot+digit`
/// (`MYT-1.2`); a sentence-ending period still matches. Empty text or key → `[]`.
/// Case table: see the unit tests.
fn extract_jira_keys(text: &str, project_key: &str) -> Vec<String> {
    if text.is_empty() || project_key.is_empty() {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    let key_bytes = project_key.as_bytes();
    let klen = key_bytes.len();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();

    let mut i = 0usize;
    while i < bytes.len() {
        // LEFT boundary: at start, or the preceding byte is not [A-Za-z0-9].
        let left_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        // Case-insensitive prefix match on the project key.
        let key_ok = i + klen <= bytes.len() && bytes[i..i + klen].eq_ignore_ascii_case(key_bytes);
        if left_ok && key_ok {
            // Must be followed by `-` then ≥1 ASCII digit.
            let dash = i + klen;
            if dash < bytes.len() && bytes[dash] == b'-' {
                let mut j = dash + 1;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                if j > dash + 1 {
                    // At least one digit consumed — apply the RIGHT boundary checks.
                    let next = bytes.get(j).copied();
                    let letter_suffix = next.is_some_and(|b| b.is_ascii_alphabetic());
                    let dot_digit = next == Some(b'.')
                        && bytes
                            .get(j + 1)
                            .copied()
                            .is_some_and(|b| b.is_ascii_digit());
                    if !letter_suffix && !dot_digit {
                        // Canonical upper-case key so `myt-2` and `MYT-2` dedupe.
                        let key = text[i..j].to_ascii_uppercase();
                        if seen.insert(key.clone()) {
                            out.push(key);
                        }
                        // Advance past this key (can't start another match mid-run).
                        i = j;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    out
}

/// The set of ASCII-lowercased tokens of length ≥ 4 in `text`, splitting on any
/// non-alphanumeric character. Used to score candidate-issue title overlap with
/// the branch name + commit subjects when ranking fill candidates.
fn long_tokens(text: &str) -> std::collections::HashSet<String> {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| t.len() >= 4)
        .map(|t| t.to_ascii_lowercase())
        .collect()
}

/// The trailing recipe `note`, restating the output-format constraints in one
/// sentence so the calling agent knows what to produce even if it skims the
/// system prompt. `output` is the artifact name; `constraints` restates the
/// format rule.
fn recipe_note(output: &str, constraints: &str) -> String {
    format!(
        "GitDesktop assembled this context from the repository. Complete the prompt with your own \
         model and use the result as the {output}. {constraints}"
    )
}

/// The `{ system, prompt, note }` recipe payload every generation tool returns.
#[derive(Debug, serde::Serialize)]
struct Recipe {
    system: String,
    prompt: String,
    note: String,
}

// ---- Pure prompt assembly (mirrors the TS builders) ------------------------

/// The gathered pieces a commit recipe is assembled from — factored out so the
/// assembly is a pure function testable without a repo.
struct CommitPieces {
    diff_text: String,
    diff_truncated: bool,
    files: Vec<DiffStatEntry>,
    /// Every hidden changed file — pattern matches AND unreadable names.
    excluded_files: u32,
    /// The subset of `excluded_files` hidden only for a name that isn't readable text.
    unreadable: u32,
    recent_subjects: Vec<String>,
    repo_instructions: Option<String>,
    global_instructions: String,
}

/// Assemble the commit-message recipe. Mirrors `buildCommitPrompt`
/// (src/lib/ai/prompt.ts) — same section headers, order, and constraint copy.
/// KEEP IN SYNC.
fn assemble_commit_recipe(p: CommitPieces) -> Recipe {
    let mut system_parts = vec![BASE_SYSTEM.to_string()];
    push_instruction_sections(
        &mut system_parts,
        p.repo_instructions.as_deref(),
        &p.global_instructions,
    );

    let file_summary = p
        .files
        .iter()
        .map(file_summary_line)
        .collect::<Vec<_>>()
        .join("\n");
    // Mirror the TS `budgetDiff(stripBinarySections(diff))`: strip binary
    // sections, then budget-filter (drop lockfiles/generated, cap per-file, hard-cap).
    let budgeted = budget_diff(&strip_binary_sections(&p.diff_text));

    let mut files_section = format!(
        "## Files changed\n{}",
        if file_summary.is_empty() {
            "(none)"
        } else {
            &file_summary
        }
    );
    // KEEP IN SYNC: `buildCommitPrompt` renders these three forms (both causes,
    // pattern-only, unreadable-only) byte-identically.
    let pattern_hidden = p.excluded_files.saturating_sub(p.unreadable);
    if pattern_hidden > 0 && p.unreadable > 0 {
        files_section.push_str(&format!(
            "\n[{pattern_hidden} additional changed file(s) hidden by the user's AI ignore rules; \
             {} more left out because their names aren't readable text — do not speculate about \
             any of them]",
            p.unreadable
        ));
    } else if pattern_hidden > 0 {
        files_section.push_str(&format!(
            "\n[{pattern_hidden} additional changed file(s) hidden by the user's AI ignore rules — \
             do not speculate about them]"
        ));
    } else if p.unreadable > 0 {
        files_section.push_str(&format!(
            "\n[{} changed file(s) left out because their names aren't readable text — do not \
             speculate about them]",
            p.unreadable
        ));
    }
    let mut prompt_parts = vec![files_section];
    if !p.recent_subjects.is_empty() {
        prompt_parts.push(format!(
            "## Recent commit subjects (style reference)\n{}",
            p.recent_subjects.join("\n")
        ));
    }
    let mut diff_section = format!("## Staged diff\n{}", budgeted.text);
    if budgeted.truncated || p.diff_truncated {
        // Divergence from TS: no omitted-file names are available here, so the marker
        // drops the `N file(s) omitted: …` clause (module header).
        diff_section
            .push_str("\n[diff truncated — Rely on the file summary above for full coverage.]");
    }
    prompt_parts.push(diff_section);
    prompt_parts.push("Write the commit message for these staged changes.".to_string());

    Recipe {
        system: system_parts.join("\n\n"),
        prompt: prompt_parts.join("\n\n"),
        note: recipe_note(
            "commit message",
            "The subject line must be imperative mood and at most 72 characters, a body follows \
             after a blank line (a few sentences, or one dash bullet per area for a larger change; \
             omit it only for a trivial, self-explanatory change), and the output must contain no \
             markdown fences or issue/PR references.",
        ),
    }
}

/// The gathered pieces a branch-name recipe is assembled from.
struct BranchPieces {
    diff_text: String,
    diff_truncated: bool,
    files: Vec<DiffStatEntry>,
    untracked_paths: Vec<String>,
    /// Every hidden changed file — pattern matches AND unreadable names.
    excluded_files: u32,
    /// The subset of `excluded_files` hidden because their names aren't readable
    /// text. Rendered as its own cause: no rule the user could write matches a
    /// lossily-decoded name (a bare `*` still can — the U+FFFD guard is separate).
    unreadable: u32,
    recent_branches: Vec<String>,
    /// Subjects of the commits this branch adds over its base, newest first —
    /// supplied ONLY on the committed-work fallback path, empty on the working-tree
    /// path. Best-effort: a failed `git log` also yields an empty list, so emptiness
    /// is never evidence that the branch has no commits.
    commit_subjects: Vec<String>,
    repo_instructions: Option<String>,
    global_instructions: String,
}

/// How many prefix rows the branch-name evidence carries. Rows descend by count, so
/// nothing past the cap is used more often than the last row shown — but a tie can
/// straddle the boundary, so the dropped rows are not necessarily rarer.
const BRANCH_PREFIX_ROWS: usize = 12;

/// What a branch carrying no `<prefix>/` segment is counted under — a real row,
/// since "most branches here are unprefixed" is itself the convention. The label
/// says what it means rather than naming a token, so it can't be copied into a
/// branch name the way a real prefix row can.
const NO_BRANCH_PREFIX: &str = "(no prefix — bare names)";

/// Branch names → `<prefix>/` counts, most used first, ties by prefix. A frequency
/// table rather than a sample of names: any window of a branch list is ordered by
/// something unrelated to convention, so it teaches the model whatever that window
/// happened to hold. KEEP IN SYNC: `branchPrefixCounts`
/// (src/lib/ai/branch-prefixes.ts), pinned by scripts/branch-prefixes.test.mjs.
fn branch_prefix_counts(names: &[String]) -> Vec<(String, usize)> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for name in names {
        let prefix = match name.find('/') {
            Some(i) if i > 0 => &name[..=i],
            _ => NO_BRANCH_PREFIX,
        };
        *counts.entry(prefix).or_insert(0) += 1;
    }
    let mut rows: Vec<(String, usize)> = counts
        .into_iter()
        .map(|(p, c)| (p.to_string(), c))
        .collect();
    rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    rows
}

/// The prefix evidence section, or `None` when there are no branches to count.
/// KEEP IN SYNC: `branchPrefixSection` (src/lib/ai/branch-prefixes.ts).
fn branch_prefix_section(names: &[String]) -> Option<String> {
    let counts = branch_prefix_counts(names);
    if counts.is_empty() {
        return None;
    }
    let shown = counts.len().min(BRANCH_PREFIX_ROWS);
    let rows = counts[..shown]
        .iter()
        .map(|(prefix, count)| format!("{prefix} {count}"))
        .collect::<Vec<_>>()
        .join("\n");
    let more = match counts.len() - shown {
        0 => String::new(),
        rest => {
            format!("\n[{rest} more prefix(es), none used more often than the last row shown]")
        }
    };
    Some(format!(
        "## Branch name prefixes in this repository (most used first)\n{rows}{more}"
    ))
}

/// Assemble the branch-name recipe. Mirrors `buildBranchNamePrompt`
/// (src/lib/ai/prompt.ts). KEEP IN SYNC.
fn assemble_branch_recipe(p: BranchPieces) -> Recipe {
    let mut system_parts = vec![BRANCH_SYSTEM.to_string()];
    push_instruction_sections(
        &mut system_parts,
        p.repo_instructions.as_deref(),
        &p.global_instructions,
    );

    let mut summary_lines: Vec<String> = p.files.iter().map(file_summary_line).collect();
    for path in &p.untracked_paths {
        summary_lines.push(format!("{path} (new file)"));
    }
    let file_summary = summary_lines.join("\n");
    // Mirror the TS `budgetDiff(stripBinarySections(diff))`.
    let budgeted = budget_diff(&strip_binary_sections(&p.diff_text));

    let mut files_section = format!(
        "## Files changed\n{}",
        if file_summary.is_empty() {
            "(none)"
        } else {
            &file_summary
        }
    );
    // The two causes stay separate: an unreadable name is hidden with no pattern
    // configured at all, so folding it in blames rules the user may not have.
    // KEEP IN SYNC: `buildBranchNamePrompt` renders these three forms (both causes,
    // pattern-only, unreadable-only) byte-identically; unreadable covers tracked
    // and untracked names alike.
    let pattern_hidden = p.excluded_files.saturating_sub(p.unreadable);
    if pattern_hidden > 0 && p.unreadable > 0 {
        files_section.push_str(&format!(
            "\n[{pattern_hidden} additional changed file(s) hidden by the user's AI ignore rules; \
             {} more file(s) left out because their names aren't readable text]",
            p.unreadable
        ));
    } else if pattern_hidden > 0 {
        files_section.push_str(&format!(
            "\n[{pattern_hidden} additional changed file(s) hidden by the user's AI ignore rules]"
        ));
    } else if p.unreadable > 0 {
        files_section.push_str(&format!(
            "\n[{} file(s) left out because their names aren't readable text]",
            p.unreadable
        ));
    }
    let mut prompt_parts = vec![files_section];
    if let Some(section) = branch_prefix_section(&p.recent_branches) {
        prompt_parts.push(section);
    }
    if !p.commit_subjects.is_empty() {
        prompt_parts.push(format!(
            "## Commits on this branch (newest first)\n{}",
            p.commit_subjects.join("\n")
        ));
    }
    // Mirror the TS `budgeted.text || "(no text diff …)"` fallback.
    let diff_body = if budgeted.text.is_empty() {
        "(no text diff — name the branch from the file list above)".to_string()
    } else {
        budgeted.text
    };
    let mut diff_section = format!("## Changes diff\n{diff_body}");
    if budgeted.truncated || p.diff_truncated {
        diff_section
            .push_str("\n[diff truncated — rely on the file summary above for full coverage.]");
    }
    prompt_parts.push(diff_section);
    prompt_parts.push("Generate the branch name for these changes.".to_string());

    Recipe {
        system: system_parts.join("\n\n"),
        prompt: prompt_parts.join("\n\n"),
        note: recipe_note(
            "branch name",
            "The output must be a single valid git ref name in lowercase kebab-case, one line, with \
             no quotes, markdown, or trailing period.",
        ),
    }
}

/// Candidates the Related issues section renders (assemble_pr_recipe).
const RELATED_ISSUE_CAP: usize = 8;
/// Caps GitHub probes per gather to bound spend on the shared rate limit;
/// successes stop at the section cap first, so it binds only after 9+ failed probes.
const MAX_ISSUE_PROBES: usize = 16;

/// A real issue from the repo's tracker the model may link. KEEP IN SYNC with the
/// TS `PrPromptInput.issueCandidates` entries (src/lib/ai/types.ts).
struct IssueCandidate {
    number: u64,
    title: String,
    /// Neutral state: "OPEN" / "CLOSED".
    state: String,
}

/// Pins in extraction order until RELATED_ISSUE_CAP renderable candidates are in.
/// Open-page hits are free; other numbers consume the optional probe budget.
/// Unprobed numbers are left out like failed probes.
async fn pin_extracted_candidates<F, Fut>(
    extracted: &[u64],
    open_page: &[crate::github::issue::IssueInfo],
    probe_budget: Option<usize>,
    mut probe: F,
) -> (Vec<IssueCandidate>, std::collections::HashSet<u64>)
where
    F: FnMut(u64) -> Fut,
    Fut: std::future::Future<Output = Option<IssueCandidate>>,
{
    let mut out: Vec<IssueCandidate> = Vec::new();
    let mut included = std::collections::HashSet::new();
    let mut probes = 0;
    for n in extracted {
        if included.contains(n) {
            continue;
        }
        if out.iter().filter(|c| c.number > 0).count() >= RELATED_ISSUE_CAP {
            break;
        }
        if let Some(info) = open_page.iter().find(|i| i.number == *n) {
            included.insert(*n);
            out.push(IssueCandidate {
                number: info.number,
                title: info.title.clone(),
                state: info.state.clone(),
            });
        } else if probe_budget.is_none_or(|budget| probes < budget) {
            probes += 1;
            if let Some(candidate) = probe(*n).await {
                included.insert(*n);
                out.push(candidate);
            }
        }
    }
    (out, included)
}

/// A real issue from the repo's LINKED Jira project the model may mention.
/// Mention-only: Jira tickets are never closed from PR-description text.
struct JiraCandidate {
    key: String,
    summary: String,
    /// Jira status category: "new" / "indeterminate" / "done" / "".
    status_category: String,
}

/// The gathered pieces a PR-description recipe is assembled from.
struct PrPieces {
    diff_text: String,
    diff_truncated: bool,
    files: Vec<DiffStatEntry>,
    /// How many changed files were hidden from `files` / `diff_text` (pattern
    /// matches AND unreadable names), disclosed in the files section so the model
    /// knows the diff isn't the whole story.
    excluded_files: u32,
    /// The subset of `excluded_files` hidden only for a name that isn't readable text.
    unreadable: u32,
    commit_subjects: Vec<String>,
    base_branch: String,
    head_branch: String,
    /// The repo's labels as `(name, description)` pairs. The description (the
    /// label's stated purpose) is threaded into the prompt so the model weighs a
    /// label by what it's for, not just a name-plausible match.
    available_labels: Vec<(String, Option<String>)>,
    /// Real candidate issues the model may link (best-effort, fetched server-side).
    /// Empty ⇒ no `## Related issues` section and the issue-reference ban stands.
    candidate_issues: Vec<IssueCandidate>,
    /// Real candidate issues from the repo's LINKED Jira project the model may
    /// MENTION (best-effort; Bitbucket-only). Mutually exclusive with
    /// `candidate_issues` — the Bitbucket-only gather makes both-non-empty
    /// impossible by construction; if both ever arrive, `candidate_issues` wins
    /// and this is ignored (precedence encoded in `assemble_pr_recipe`).
    jira_candidates: Vec<JiraCandidate>,
    repo_instructions: Option<String>,
    global_instructions: String,
    /// Frontend provider tag: `"github"` / `"gitlab"` / `"bitbucket"`, or None
    /// (GitHub wording, byte-for-byte).
    provider: Option<String>,
}

/// The most labels the prompt's `## Labels` section lists, the first ones after blank
/// names are dropped, so a repository with hundreds of labels doesn't crowd the prompt.
/// Only the section is capped, never the names a `Labels:` line may pick from. Mirrors
/// the TS cap in src/lib/ai/prompt.ts — KEEP IN SYNC.
const PROMPT_LABEL_CAP: usize = 100;

/// Render one label as a bullet line for the prompt's `## Labels` section:
/// `- name — description`, with the ` — description` part omitted when the
/// description is empty/whitespace. The description is trimmed and capped at 140
/// chars. Mirrors the TS `renderLabelLine` (src/lib/ai/prompt.ts) — KEEP IN SYNC.
fn render_label_line(name: &str, description: &str) -> String {
    let desc = description.trim();
    if desc.is_empty() {
        format!("- {name}")
    } else {
        let capped: String = desc.chars().take(140).collect();
        format!("- {name} — {capped}")
    }
}

/// Render one candidate issue as a bullet for the `## Related issues` section:
/// `- #123 — title`, ` (closed)` suffixed when closed, the ` — title` part omitted
/// when the title is empty. Title capped at 140 chars. Mirrors the TS
/// `renderIssueLine` (src/lib/ai/prompt.ts) — KEEP IN SYNC.
fn render_issue_line(number: u64, title: &str, state: &str) -> String {
    let closed = state.eq_ignore_ascii_case("CLOSED");
    let suffix = if closed { " (closed)" } else { "" };
    let title = title.trim();
    if title.is_empty() {
        format!("- #{number}{suffix}")
    } else {
        let capped: String = title.chars().take(140).collect();
        format!("- #{number}{suffix} — {capped}")
    }
}

/// Render one Jira candidate as a bullet for the `## Related issues` section:
/// `- MYT-123 — summary`, ` (done)` suffixed when `status_category` is "done",
/// bare `- MYT-123` when the summary is empty. Summary trimmed + 140-char cap.
/// KEEP IN SYNC with the TS mirror (`renderJiraLine`, src/lib/ai/prompt.ts).
fn render_jira_line(key: &str, summary: &str, status_category: &str) -> String {
    let done = status_category.eq_ignore_ascii_case("done");
    let suffix = if done { " (done)" } else { "" };
    let summary = summary.trim();
    if summary.is_empty() {
        format!("- {key}{suffix}")
    } else {
        let capped: String = summary.chars().take(140).collect();
        format!("- {key}{suffix} — {capped}")
    }
}

/// Assemble the PR/MR-description recipe. Mirrors `buildPrPrompt`
/// (src/lib/ai/prompt.ts) — provider-aware noun/markdown-flavor, the label
/// proposal system section, and the closing instructions. KEEP IN SYNC.
fn assemble_pr_recipe(p: PrPieces) -> Recipe {
    let copy = platform_copy(p.provider.as_deref());
    let pr_noun = copy.pr_noun;
    let abbrev = if pr_noun == "merge request" {
        "MR"
    } else {
        "PR"
    };

    // Real candidate issues (defensive cap, mirrored TS-side). Empty ⇒ the ban
    // stands, no `## Related issues` section, unchanged note.
    let candidates: Vec<&IssueCandidate> = p
        .candidate_issues
        .iter()
        .filter(|c| c.number > 0)
        .take(RELATED_ISSUE_CAP)
        .collect();
    let has_candidates = !candidates.is_empty();

    // Jira candidates (Bitbucket + linked project). Mention-only, and native
    // candidates win — the precedence is defensive (see PrPieces::jira_candidates).
    let jira_candidates: Vec<&JiraCandidate> = if has_candidates {
        Vec::new()
    } else {
        p.jira_candidates
            .iter()
            .filter(|c| !c.key.is_empty())
            .take(8)
            .collect()
    };
    let has_jira = !jira_candidates.is_empty();

    let mut base_system = pr_system_for(p.provider.as_deref());
    if has_candidates {
        // Swap the ban line for the relaxed Closes:/Relates: rule. Both are built with
        // the in-scope `abbrev`, so the replacen matches on GitHub (PR) and GitLab (MR).
        let ban = format!(
            "- NEVER reference issue or {abbrev} numbers, tickets, milestones, or external links (e.g. \"Closes #123\", \"part of #60\", \"fixes JIRA-4\"). You have no access to the issue tracker, so any such reference is fabricated — leave them out entirely."
        );
        let relaxed = format!(
            "- Do not put issue or {abbrev} numbers, tickets, milestones, or external links in the description body — the ONLY issue references you may make are the final Closes:/Relates: lines defined in the \"Related issues\" section, chosen from its list. Any other reference is fabricated — leave it out."
        );
        base_system = base_system.replacen(&ban, &relaxed, 1);
    } else if has_jira {
        // Jira mention-only variant: swap the ban for a RELAXED line that permits
        // only the final `Relates:` line (no `Closes:` — Jira tickets aren't closed
        // from PR text). `abbrev` is "PR" on Bitbucket.
        let ban = format!(
            "- NEVER reference issue or {abbrev} numbers, tickets, milestones, or external links (e.g. \"Closes #123\", \"part of #60\", \"fixes JIRA-4\"). You have no access to the issue tracker, so any such reference is fabricated — leave them out entirely."
        );
        let relaxed = format!(
            "- Do not put issue or {abbrev} numbers, tickets, milestones, or external links in the description body — the ONLY ticket references you may make are the final Relates: line defined in the \"Related issues\" section, chosen from its list. Any other reference is fabricated — leave it out."
        );
        base_system = base_system.replacen(&ban, &relaxed, 1);
    }

    let mut system_parts = vec![base_system];
    push_instruction_sections(
        &mut system_parts,
        p.repo_instructions.as_deref(),
        &p.global_instructions,
    );

    let file_summary = p
        .files
        .iter()
        .map(file_summary_line)
        .collect::<Vec<_>>()
        .join("\n");
    // Mirror the TS `budgetDiff(stripBinarySections(diff))`.
    let budgeted = budget_diff(&strip_binary_sections(&p.diff_text));

    let mut prompt_parts = vec![format!(
        "This {pr_noun} merges `{}` into `{}`.",
        p.head_branch, p.base_branch
    )];
    if !p.commit_subjects.is_empty() {
        prompt_parts.push(format!(
            "## Commits in this {abbrev}\n{}",
            p.commit_subjects
                .iter()
                .map(|s| format!("- {s}"))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    let mut files_section = format!(
        "## Files changed\n{}",
        if file_summary.is_empty() {
            "(none)"
        } else {
            &file_summary
        }
    );
    // KEEP IN SYNC: `buildPrPrompt` renders these three forms (both causes,
    // pattern-only, unreadable-only) byte-identically.
    let pattern_hidden = p.excluded_files.saturating_sub(p.unreadable);
    if pattern_hidden > 0 && p.unreadable > 0 {
        files_section.push_str(&format!(
            "\n[{pattern_hidden} additional changed file(s) hidden by the user's AI ignore rules; \
             {} more left out because their names aren't readable text]",
            p.unreadable
        ));
    } else if pattern_hidden > 0 {
        files_section.push_str(&format!(
            "\n[{pattern_hidden} additional changed file(s) hidden by the user's AI ignore rules]"
        ));
    } else if p.unreadable > 0 {
        files_section.push_str(&format!(
            "\n[{} changed file(s) left out because their names aren't readable text]",
            p.unreadable
        ));
    }
    prompt_parts.push(files_section);

    let mut diff_section = format!("## Combined diff\n{}", budgeted.text);
    if budgeted.truncated || p.diff_truncated {
        diff_section.push_str(
            "\n[diff truncated — Rely on the commit list and file summary above for full coverage.]",
        );
    }
    prompt_parts.push(diff_section);

    // Label proposal — only when the repo has labels (mirrors the TS `labels.length > 0`
    // gate). Each label carries its description so the model judges by purpose. The
    // in-app parser accepts any of the repository's labels, listed here or past the
    // cap; an MCP client reads its own completion.
    let labels: Vec<(&str, &str)> = p
        .available_labels
        .iter()
        .map(|(name, desc)| (name.trim(), desc.as_deref().unwrap_or("").trim()))
        .filter(|(name, _)| !name.is_empty())
        .take(PROMPT_LABEL_CAP)
        .collect();
    if !labels.is_empty() {
        let label_lines = labels
            .iter()
            .map(|(name, desc)| render_label_line(name, desc))
            .collect::<Vec<_>>()
            .join("\n");
        system_parts.push(format!(
            "## Labels\n{label_lines}\nLabels are optional metadata: for most changes the right outcome is one label or none — never force one. Suggest a label ONLY when the change as a whole is what that label is for, judged by its stated purpose above (or by an unambiguous name when it has no description). Some labels belong to automation or maintainer workflows rather than to authors: dependency-bot ecosystem labels (a language or tooling name described like \"Pull requests that update … code\", which bots apply to dependency bumps), changelog or release controls, and triage states. Never suggest those for ordinary code changes — only when the change is precisely that case (for example, a PR that does nothing but bump dependencies).\nAfter the description, always add a final line exactly like `Labels: name1, name2` listing ONLY label names from the list above, copied verbatim. When the change clearly matches a label's stated purpose — a bug-fix PR where a \"bug\" label exists — propose that label rather than abstaining. When no label qualifies, write exactly `Labels: none` — never omit the line, and never invent a label."
        ));
    }

    // Related-issues proposal. Pushed AFTER Labels so the Closes:/Relates: trailers
    // land after any `Labels:` line. Empty ⇒ section absent, ban untouched.
    if has_candidates {
        let issue_lines = candidates
            .iter()
            .map(|c| render_issue_line(c.number, &c.title, &c.state))
            .collect::<Vec<_>>()
            .join("\n");
        system_parts.push(format!(
            "## Related issues\n{issue_lines}\nThese are real, open-or-closed issues from this repository's tracker that MAY be related to this change — judge each by its title against what the diff actually does. Most changes genuinely address at most one or two, often none; never force a link. After the description (and after the Labels line when present), report qualifying issues on up to two final lines, exactly like:\nCloses: 123, 456\nRelates: 789\nUse Closes ONLY for an issue this change fully resolves — merging will close it automatically, so prefer Relates when unsure. Use Relates for an issue this change advances or clearly connects to without resolving it. List ONLY numbers from the list above, never any other number; omit either line (or both) when no issue qualifies."
        ));
    } else if has_jira {
        // Jira variant, same ordering. Relates:-only — Jira tickets are never closed
        // from PR text.
        let issue_lines = jira_candidates
            .iter()
            .map(|c| render_jira_line(&c.key, &c.summary, &c.status_category))
            .collect::<Vec<_>>()
            .join("\n");
        system_parts.push(format!(
            "## Related issues\n{issue_lines}\nThese are real issues from this repository's linked Jira project that MAY be related to this change — judge each by its title against what the diff actually does. Most changes genuinely address at most one or two, often none; never force a link. After the description (and after the Labels line when present), report qualifying issues on ONE final line, exactly like:\nRelates: MYT-123, MYT-456\nNever use a Closes line for these — Jira tickets are not closed from pull-request text. List ONLY keys from the list above, never any other key; omit the line when no issue qualifies."
        ));
    }

    let mut closing = format!(
        "Write the {pr_noun} title and description. Lead with a summary of the goal, then group \
         related changes by theme under `###` headings when the diff touches several areas, citing \
         the files involved."
    );
    // With labels the output shape is restated in full after the diff (mirrors the TS
    // closing; scripts/checks.test.mjs pins the shared sentences in both files).
    if !labels.is_empty() {
        let issues = if has_candidates {
            ", then the `Closes:` / `Relates:` line(s) for any qualifying issue"
        } else if has_jira {
            ", then the `Relates:` line for any qualifying issue"
        } else {
            ""
        };
        closing.push_str(&format!(
            " Output the title on the first line, a blank line, the description, then the final `Labels:` line (`Labels: none` when no label qualifies){issues}."
        ));
    } else if has_candidates {
        closing.push_str(
            " Then, if any of the listed related issues qualify, end with the `Closes:` / `Relates:` \
             line(s) as instructed.",
        );
    } else if has_jira {
        closing.push_str(
            " Then, if any of the listed related issues qualify, end with the `Relates:` line as \
             instructed.",
        );
    }
    prompt_parts.push(closing);

    // Note tail: the ban clause is replaced by whichever allowance is in force.
    let note_tail = if has_candidates {
        "; issue references may appear ONLY as the final Closes:/Relates: lines drawn from the Related issues section".to_string()
    } else if has_jira {
        "; ticket references may appear ONLY as the final Relates: line drawn from the Related issues section".to_string()
    } else {
        format!(" and no issue/{abbrev} references")
    };
    // The in-app parser strips the required `Labels:` line; an MCP client has no such
    // step, so the note tells it the line is metadata for create_pull_request.
    let labels_tail = if labels.is_empty() {
        ""
    } else {
        " The `Labels:` line after the description is metadata, not description: leave it \
         out of the body you submit and pass its names as create_pull_request's `labels` \
         (no labels for `Labels: none`)."
    };
    Recipe {
        system: system_parts.join("\n\n"),
        prompt: prompt_parts.join("\n\n"),
        note: recipe_note(
            &format!("{pr_noun} title and description"),
            &format!(
                "The first line is the {pr_noun} title (imperative, no trailing period), then a \
                 blank line, then the description in {}, with no code fences{note_tail}.\
                 {labels_tail}",
                copy.markdown_flavor
            ),
        ),
    }
}

// ---- Provider detection (network-light mirror of forge::detect_non_github) --

/// Resolve the frontend provider tag for the bound repo from its `origin` remote, or
/// None (no remote / unparseable / unknown host — GitHub wording is the resilient
/// default). Composed from the same primitives as `forge::detect_non_github` (URL →
/// host → tag, glab known-hosts covering self-managed GitLab) so it stays in lockstep
/// without a live status probe.
async fn provider_tag(repo: &str) -> Option<String> {
    let url = crate::git::remote::git_remote_url(repo.to_string(), "origin".to_string())
        .await
        .ok()?;
    let host = crate::forge::remote_host(&url)?;
    let glab_hosts = crate::forge::glab::known_hosts().await;
    crate::forge::provider_tag_for_host(&host, &glab_hosts).map(str::to_string)
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct PrRecipeArgs {
    /// Base branch the PR/MR would merge INTO. Defaults to the repo's default
    /// branch when omitted.
    #[serde(default)]
    base: Option<String>,
    /// Head branch the PR/MR would merge FROM. Defaults to the current branch
    /// when omitted.
    #[serde(default)]
    head: Option<String>,
}

#[tool_router(router = generate_router, vis = "pub(crate)")]
impl GitDesktopMcp {
    #[tool(
        description = "Assemble GitDesktop's commit-message generation recipe from the STAGED \
                       changes: returns { system, prompt, note } — the same system + user prompt the \
                       in-app AI commit feature builds (staged diff, per-file summary, recent commit \
                       subjects as a style reference, and any project/user instructions). This tool \
                       does NOT call a model; complete the returned prompt with your own inference \
                       and use the result as the commit message. Errors if nothing is staged."
    )]
    async fn generate_commit_message(&self) -> Result<CallToolResult, McpError> {
        let recipe = self.build_commit_recipe().await?;
        json_result(&to_value(&recipe)?)
    }

    #[tool(
        description = "Assemble GitDesktop's PR/MR-description generation recipe for a branch range: \
                       returns { system, prompt, note } — the same provider-aware system + user \
                       prompt the in-app AI feature builds (three-dot branch diff, the commit \
                       subjects the PR would introduce, a per-file summary, the repo's available \
                       labels when any, and project/user instructions). Defaults: base = the repo's \
                       default branch, head = the current branch. The user's AI-ignore patterns are \
                       applied to the diff and the withheld file count is disclosed in the prompt. \
                       This tool does NOT call a model; complete the returned prompt with your own \
                       inference. Errors when the range has no changes, or when all of them match \
                       those patterns."
    )]
    async fn generate_pr_description(
        &self,
        Parameters(args): Parameters<PrRecipeArgs>,
    ) -> Result<CallToolResult, McpError> {
        let recipe = self.build_pr_recipe(args).await?;
        json_result(&to_value(&recipe)?)
    }

    #[tool(
        description = "Assemble GitDesktop's branch-name generation recipe from the WHOLE working \
                       tree (staged + unstaged vs HEAD, plus untracked file names): returns \
                       { system, prompt, note } — the same system + user prompt the in-app AI feature \
                       builds (worktree diff, file summary, existing branch names as a convention \
                       reference, and project/user instructions). When the working tree is clean it \
                       falls back to the branch's COMMITTED work — the three-dot diff and commit \
                       subjects vs the repo's default branch — so an already-committed branch can \
                       still be named. This tool does NOT call a model; complete the returned prompt \
                       with your own inference and use the result as the branch name."
    )]
    async fn generate_branch_name(&self) -> Result<CallToolResult, McpError> {
        let recipe = self.build_branch_recipe().await?;
        json_result(&to_value(&recipe)?)
    }
}

// ---- Recipe builders (shared by the recipe TOOLS above and the PROMPTS below) --
//
// One source of truth per recipe, so a tool and its twin prompt can never drift:
// the tools serialize it as JSON, the prompts render it as one user PromptMessage.
impl GitDesktopMcp {
    /// The user's AI-ignore patterns for the bound repo: the repo's own ignore
    /// file first, then the global setting's patterns — the merge every recipe
    /// passes to the git layer. Takes the caller's already-read `settings`, so
    /// one recipe call reads the settings store exactly once.
    ///
    /// Repo-first/global-LAST is a security invariant, not a preference: `!`
    /// un-ignore lines are honored last-match-wins, and `.gitdesktop/aiignore` is
    /// committed content anyone with push access can write. Reversed, a committed
    /// `!` could re-expose a file the user excluded globally.
    ///
    /// The repo file is read from the working-tree TOPLEVEL, not `self.repo` as
    /// given: `read_repo_ai_ignore` joins `.gitdesktop/aiignore` under whatever
    /// path it gets, and a `--repo` bound to a subdirectory finds no file there —
    /// whose NotFound arm is an empty list, silently dropping the team's whole
    /// committed rule set while the global patterns still apply.
    async fn ai_ignore_patterns(
        &self,
        settings: &crate::app_store::AiGenSettings,
    ) -> Result<Vec<String>, McpError> {
        let toplevel = self.toplevel().await.map_err(app_err)?.to_string();
        let repo_ignore = crate::instructions::read_repo_ai_ignore(toplevel)
            .await
            .map_err(app_err)?;
        Ok(repo_ignore
            .into_iter()
            .chain(settings.ai_ignore_patterns.iter().cloned())
            .collect())
    }

    /// The bound repo's committed `.gitdesktop/instructions.md`, read from the
    /// working-tree TOPLEVEL for the same reason as
    /// [`Self::ai_ignore_patterns`]: the reader joins a fixed relative path onto
    /// whatever it is given and answers NotFound with `None`, so a `--repo` bound
    /// to a subdirectory drops the repo's instructions without a word.
    async fn repo_instructions(&self) -> Result<Option<String>, McpError> {
        let toplevel = self.toplevel().await.map_err(app_err)?.to_string();
        crate::instructions::read_repo_instructions(toplevel)
            .await
            .map_err(app_err)
    }

    /// Untracked (new) file paths as the BYTES git printed — these names are matched
    /// against the user's AI-ignore rules, and gitignore matching is byte-domain, so
    /// any rewriting of them fails OPEN. Without `-z` git C-quotes a name holding a
    /// quote, backslash, or non-ASCII byte (`"caf\303\251.txt"`), and trimming would
    /// fold a trailing-space name onto a different name's spelling; either way the rule
    /// that covers it stops matching. Spelling a name as text is the display boundary's
    /// job, once its verdict is in.
    ///
    /// Listed from the working-tree TOPLEVEL rather than `self.repo` as given:
    /// `ls-files` prints names relative to its cwd and lists only that subtree, so a
    /// `--repo` pointing below the root would both hand the engine names an anchored
    /// rule cannot match — leaking the NAME — and silently drop every untracked file
    /// outside that subdirectory.
    async fn untracked_files(&self) -> Result<Vec<Vec<u8>>, crate::error::AppError> {
        let toplevel = self.toplevel().await?;
        let out = crate::git::runner::run_git(
            Some(toplevel),
            &["ls-files", "--others", "--exclude-standard", "-z"],
            crate::git::runner::DEFAULT_TIMEOUT,
        )
        .await?;
        Ok(out
            .stdout
            .split(|byte| *byte == 0)
            .filter(|p| !p.is_empty())
            .map(<[u8]>::to_vec)
            .collect())
    }

    /// Gather + assemble the commit-message recipe (STAGED changes). Errors with
    /// `invalid_request` when nothing is staged.
    async fn build_commit_recipe(&self) -> Result<Recipe, McpError> {
        let settings = crate::app_store::read_ai_generation_settings()
            .await
            .map_err(app_err)?;
        let exclude = self.ai_ignore_patterns(&settings).await?;

        let staged = crate::git::diff::git_staged_diff(
            self.repo.clone(),
            Some(RAW_DIFF_MAX_BYTES),
            Some(exclude),
            Some(false),
        )
        .await
        .map_err(app_err)?;

        if staged.files.is_empty() {
            let hidden = HiddenCounts {
                excluded: staged.excluded_files,
                unreadable: staged.unreadable_files,
            };
            return Err(McpError::invalid_request(
                commit_empty_message(hidden),
                None,
            ));
        }

        let commits = crate::git::commit::git_recent_commits(self.repo.clone(), 10)
            .await
            .map_err(app_err)?;
        let repo_instructions = self.repo_instructions().await?;

        Ok(assemble_commit_recipe(CommitPieces {
            diff_text: staged.text,
            diff_truncated: staged.truncated,
            files: staged.files,
            excluded_files: staged.excluded_files,
            unreadable: staged.unreadable_files,
            recent_subjects: commits.into_iter().map(|c| c.subject).collect(),
            repo_instructions,
            global_instructions: settings.global_instructions,
        }))
    }

    /// Gather + assemble the PR/MR-description recipe for a branch range, applying
    /// the in-app base/head defaults.
    async fn build_pr_recipe(&self, args: PrRecipeArgs) -> Result<Recipe, McpError> {
        // One settings read per recipe: it feeds both the ignore-pattern merge and
        // the user-instructions section below.
        let settings = crate::app_store::read_ai_generation_settings()
            .await
            .map_err(app_err)?;
        // Resolve base/head, applying the same defaults the in-app flow uses.
        let base = match args.base {
            Some(b) => b,
            None => crate::git::branches::git_default_branch(self.repo.clone())
                .await
                .map_err(app_err)?
                .ok_or_else(|| {
                    McpError::invalid_request(
                        "Could not determine the repository's default branch — pass an explicit \
                         `base`.",
                        None,
                    )
                })?,
        };
        // `base`/`head` name the branches in the recipe; `base_rev`/`head_rev` are what
        // the diff and the commit subjects read. Both are branch names, so each is read
        // as its branch, never a same-named tag (the defaulted head is already its full
        // ref, see `current_branch`, and passes through). Resolved after the flag checks:
        // the resolution hands its input to `rev-parse`.
        let (head, head_rev) = match args.head {
            Some(h) => (h.clone(), h),
            None => current_branch(&self.repo).await?,
        };
        ensure_not_flag(&base, "base")?;
        ensure_not_flag(&head, "head")?;
        let base_rev = crate::git::branches::branch_first_rev(&self.repo, &base).await;
        let head_rev = crate::git::branches::branch_first_rev(&self.repo, &head_rev).await;

        // Same AI-ignore merge as the commit/branch recipes — an excluded file must
        // never reach the model.
        let exclude = self.ai_ignore_patterns(&settings).await?;

        let diff = crate::git::compare::git_branch_diff(
            self.repo.clone(),
            base_rev.clone(),
            head_rev.clone(),
            Some(RAW_DIFF_MAX_BYTES),
            Some(exclude),
        )
        .await
        .map_err(app_err)?;

        // An empty range must not yield a silent, contentless recipe: without this
        // the agent would write a description from the commit subjects alone (and,
        // with excludes, from files it was never shown). Mirrors the in-app toast
        // and the commit/branch recipes' empty-input errors.
        if diff.files.is_empty() {
            let hidden = HiddenCounts {
                excluded: diff.excluded_files,
                unreadable: diff.unreadable_files,
            };
            return Err(McpError::invalid_request(
                pr_empty_message(&base, &head, hidden),
                None,
            ));
        }

        // The commits the PR would introduce = base..head "ahead" set (compare =
        // head), exactly as the in-app Create-PR flow derives `commitSubjects` from
        // `git_branch_ahead`. Best-effort: an error yields no list.
        let commit_subjects =
            crate::git::compare::git_branch_ahead(self.repo.clone(), base_rev, head_rev)
                .await
                .map(|ahead| ahead.into_iter().map(|s| s.subject).collect::<Vec<_>>())
                .unwrap_or_default();

        // Labels are best-effort: a forge error omits the section entirely rather
        // than failing the tool.
        let available_labels = crate::forge::forge_repo_labels(self.repo.clone(), None)
            .await
            .map(|labels| {
                labels
                    .into_iter()
                    .map(|l| (l.name, l.description))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        // Related-issue candidates are best-effort (mirrors the labels fetch): any
        // error — including Bitbucket's issues-disabled error — yields an empty list
        // and thus no `## Related issues` section.
        let candidate_issues = self.gather_pr_candidates(&head, &commit_subjects).await;

        let provider = provider_tag(&self.repo).await;

        // On a Bitbucket repo with NO native candidates (its issue tracker is
        // deprecated, so `candidate_issues` is always empty there) but a linked Jira
        // project, gather Jira candidates for a mention-only `Relates:` variant.
        // Best-effort: never fails the recipe. Mutually exclusive with the native list.
        let jira_candidates =
            if candidate_issues.is_empty() && provider.as_deref() == Some("bitbucket") {
                self.gather_jira_candidates(&head, &commit_subjects).await
            } else {
                Vec::new()
            };

        let repo_instructions = self.repo_instructions().await?;

        Ok(assemble_pr_recipe(PrPieces {
            diff_text: diff.text,
            diff_truncated: diff.truncated,
            files: diff.files,
            excluded_files: diff.excluded_files,
            unreadable: diff.unreadable_files,
            commit_subjects,
            base_branch: base,
            head_branch: head,
            available_labels,
            candidate_issues,
            jira_candidates,
            repo_instructions,
            global_instructions: settings.global_instructions,
            provider,
        }))
    }

    /// Best-effort candidates: extracted numbers first, then title-ranked open issues.
    /// All providers stop at a full section; GitHub alone caps probes at MAX_ISSUE_PROBES.
    /// KEEP IN SYNC: src/features/pulls/useLinkedIssueChips.ts (its probes remain uncapped).
    async fn gather_pr_candidates(
        &self,
        head: &str,
        commit_subjects: &[String],
    ) -> Vec<IssueCandidate> {
        // Text the extraction + ranking read from: branch name + each commit subject.
        let subjects = commit_subjects.join("\n");
        let extracted = extract_issue_numbers(&format!("{head}\n{subjects}"));

        // The open-issue page (origin-pinned, like the labels fetch: `lens = None`).
        // On any error (incl. Bitbucket's issues-disabled), there are no candidates.
        let open_page: Vec<crate::github::issue::IssueInfo> = crate::forge::forge_issue_list(
            self.repo.clone(),
            "open".to_string(),
            Some(50),
            None,
            None,
        )
        .await
        .unwrap_or_default();

        let github = extracted
            .iter()
            .any(|n| !open_page.iter().any(|i| i.number == *n))
            && crate::forge::detect_non_github(&self.repo).await.is_none();
        let repo = self.repo.clone();
        let probe = |n: u64| {
            let repo = repo.clone();
            async move {
                if github {
                    crate::github::issue::gh_issue_summary(repo, n, None)
                        .await
                        .ok()
                        .map(|s| IssueCandidate {
                            number: s.number,
                            title: s.title,
                            state: s.state,
                        })
                } else {
                    crate::forge::forge_issue_view(repo, n, None)
                        .await
                        .ok()
                        .map(|d| IssueCandidate {
                            number: d.number,
                            title: d.title,
                            state: d.state,
                        })
                }
            }
        };
        let (mut out, included) = pin_extracted_candidates(
            &extracted,
            &open_page,
            github.then_some(MAX_ISSUE_PROBES),
            probe,
        )
        .await;

        // Fill to RELATED_ISSUE_CAP from the open page: shared long-token count,
        // tie-broken by `updated_at` desc.
        if out.len() < RELATED_ISSUE_CAP {
            let context = format!("{head}\n{subjects}");
            let context_tokens = long_tokens(&context);
            let mut ranked: Vec<(usize, &crate::github::issue::IssueInfo)> = open_page
                .iter()
                .filter(|i| !included.contains(&i.number))
                .map(|i| {
                    let title_tokens = long_tokens(&i.title);
                    let score = title_tokens
                        .iter()
                        .filter(|t| context_tokens.contains(*t))
                        .count();
                    (score, i)
                })
                .collect();
            // Score desc, then updated_at desc (string compare on ISO-8601 is
            // chronological).
            ranked.sort_by(|a, b| {
                b.0.cmp(&a.0)
                    .then_with(|| b.1.updated_at.cmp(&a.1.updated_at))
            });
            for (_, info) in ranked {
                if out.len() >= RELATED_ISSUE_CAP {
                    break;
                }
                out.push(IssueCandidate {
                    number: info.number,
                    title: info.title.clone(),
                    state: info.state.clone(),
                });
            }
        }

        out
    }

    /// Gather up to 8 Jira candidates for the PR-description prompt from the repo's
    /// LINKED Jira project (Bitbucket repos), best-effort — any failure (no link, a
    /// Jira API error) yields an empty list so the recipe NEVER fails because Jira
    /// isn't linked. Keys referenced in the branch name + commit subjects are pinned
    /// first (extraction order); remaining slots fill from the open-issue page ranked
    /// by summary-token overlap. Mirrors `gather_pr_candidates`.
    async fn gather_jira_candidates(
        &self,
        head: &str,
        commit_subjects: &[String],
    ) -> Vec<JiraCandidate> {
        // Resolve the linked project (site + key). No link ⇒ no candidates (the recipe
        // must never fail because Jira isn't linked, so map the error to empty).
        let Ok(link) = self.jira_link().await else {
            return Vec::new();
        };

        // Text the extraction + ranking read from: branch name + each commit subject.
        let subjects = commit_subjects.join("\n");
        let extracted = extract_jira_keys(&format!("{head}\n{subjects}"), &link.project_key);

        // The open-issue page (single page, 50-cap internal). Any error ⇒ no candidates.
        let open_page: Vec<crate::forge::jira::JiraIssueInfo> =
            crate::forge::jira::issue_list(&link.site_host, &link.project_key, "open")
                .await
                .unwrap_or_default();

        let mut out: Vec<JiraCandidate> = Vec::new();
        let mut included: std::collections::HashSet<String> = std::collections::HashSet::new();

        // 1. Extracted keys first (pinned). Not on the open page ⇒ probe the single-issue
        //    view only after `ensure_key_in_project`; drop silently on any error.
        for key in &extracted {
            if included.contains(key) {
                continue;
            }
            if let Some(info) = open_page.iter().find(|i| i.key.eq_ignore_ascii_case(key)) {
                included.insert(key.clone());
                out.push(JiraCandidate {
                    key: info.key.clone(),
                    summary: info.summary.clone(),
                    status_category: info.status_category.clone(),
                });
            } else if super::ensure_key_in_project(key, &link).is_ok() {
                // The detail can answer under another key (a moved issue), which takes the
                // same project gate as the request. An answered key already in `included`
                // (the page or an earlier probe) is skipped, and a new one joins it, so
                // neither this loop nor the open-page fill below lists one issue twice.
                if let Some(details) = crate::forge::jira::issue_view(&link.site_host, key)
                    .await
                    .ok()
                    .filter(|d| super::ensure_key_in_project(&d.key, &link).is_ok())
                {
                    let listed = included.contains(&details.key);
                    included.insert(key.clone());
                    if listed {
                        continue;
                    }
                    included.insert(details.key.clone());
                    out.push(JiraCandidate {
                        key: details.key,
                        summary: details.summary,
                        status_category: details.status_category,
                    });
                }
            }
        }

        // 2. Fill to 8 from the open page: shared long-token count between the issue summary
        //    and the branch + subjects, tie-broken by `updated_at` desc (ISO-8601 string
        //    compare is chronological).
        if out.len() < 8 {
            let context = format!("{head}\n{subjects}");
            let context_tokens = long_tokens(&context);
            let mut ranked: Vec<(usize, &crate::forge::jira::JiraIssueInfo)> = open_page
                .iter()
                .filter(|i| !included.contains(&i.key))
                .map(|i| {
                    let summary_tokens = long_tokens(&i.summary);
                    let score = summary_tokens
                        .iter()
                        .filter(|t| context_tokens.contains(*t))
                        .count();
                    (score, i)
                })
                .collect();
            ranked.sort_by(|a, b| {
                b.0.cmp(&a.0)
                    .then_with(|| b.1.updated_at.cmp(&a.1.updated_at))
            });
            for (_, info) in ranked {
                if out.len() >= 8 {
                    break;
                }
                out.push(JiraCandidate {
                    key: info.key.clone(),
                    summary: info.summary.clone(),
                    status_category: info.status_category.clone(),
                });
            }
        }

        out
    }

    /// Gather + assemble the branch-name recipe. The WHOLE working tree is the
    /// primary source; when it's clean, the branch's COMMITTED work vs the default
    /// branch is used instead (naming help is most wanted exactly then). Errors with
    /// `invalid_request` — naming the true reason — when neither yields anything.
    async fn build_branch_recipe(&self) -> Result<Recipe, McpError> {
        let settings = crate::app_store::read_ai_generation_settings()
            .await
            .map_err(app_err)?;
        let exclude = self.ai_ignore_patterns(&settings).await?;

        // Whole-worktree diff vs HEAD (the TS uses git_staged_diff with worktree=true).
        let diff = crate::git::diff::git_staged_diff(
            self.repo.clone(),
            Some(RAW_DIFF_MAX_BYTES),
            Some(exclude.clone()),
            Some(true),
        )
        .await
        .map_err(app_err)?;

        // `git diff HEAD` omits untracked files; list their paths so a branch made
        // entirely of new files can still be named (mirrors the in-app call site).
        let untracked_paths = self.untracked_files().await.map_err(app_err)?;
        // Untracked names never pass through a diff, so the ignore patterns have to
        // be applied to them here — a name is disclosure too. Their hidden count
        // joins the diff's: downstream both mean "in-progress changes hidden".
        let filtered = filter_untracked_by_ai_ignore(&self.repo, untracked_paths, &exclude)
            .await
            .map_err(app_err)?;
        // Only `pattern_hidden()` may be blamed on the patterns below: an unreadable
        // name, tracked or untracked, is hidden with no pattern configured at all.
        let tree = tree_hidden(&diff, &filtered);
        let untracked_paths = filtered.paths;
        let tree_pattern_hidden = tree.pattern_hidden() > 0;

        // Nothing in progress → name the branch after what it has already committed.
        let (diff, untracked_paths, commit_subjects, hidden) =
            if diff.files.is_empty() && untracked_paths.is_empty() {
                // Resolve the base HERE, not above: only this path uses it, and the
                // working-tree path shouldn't pay for its ref probes. That path also
                // deliberately takes no commit subjects — they'd describe the CURRENT
                // branch, biasing the name toward the parent branch's story.
                let Some(base) = committed_base_ref(&self.repo).await else {
                    let msg = if tree_pattern_hidden {
                        "All in-progress changes match the AI ignore patterns — nothing to name a \
                     branch after."
                    } else if tree.unreadable > 0 {
                        "The only in-progress changes are files whose names aren't readable text — \
                     nothing to name a branch after."
                    } else {
                        "No in-progress changes, and no default branch to compare committed work \
                     against."
                    };
                    let suffix = if tree_pattern_hidden && tree.unreadable > 0 {
                        UNREADABLE_NOTE
                    } else {
                        ""
                    };
                    return Err(McpError::invalid_request(format!("{msg}{suffix}"), None));
                };
                let CommittedBase {
                    rev: base_rev,
                    label: base,
                } = base;
                let committed = crate::git::compare::git_branch_diff(
                    self.repo.clone(),
                    base_rev.clone(),
                    "HEAD".to_string(),
                    Some(RAW_DIFF_MAX_BYTES),
                    Some(exclude),
                )
                .await
                .map_err(app_err)?;
                let committed_counts = HiddenCounts {
                    excluded: committed.excluded_files,
                    unreadable: committed.unreadable_files,
                };
                if committed.files.is_empty() && committed.text.is_empty() {
                    return Err(McpError::invalid_request(
                        committed_fallback_empty_message(&base, tree, committed_counts),
                        None,
                    ));
                }
                // Fold the working tree's hidden files into the committed diff's
                // disclosure — they're also changes the model can't see (mirrors the TS
                // fallback). The sum is an UPPER BOUND: a file hidden in both diffs is
                // counted twice, and over-disclosing is the safe direction here.
                let subjects = branch_commit_subjects(&self.repo, &base_rev).await;
                (committed, Vec::new(), subjects, committed_counts.plus(tree))
            } else {
                (diff, untracked_paths, Vec::new(), tree)
            };

        let branches = crate::git::branches::git_branches(self.repo.clone())
            .await
            .map(|bs| naming_context_branches(bs.into_iter().map(|b| b.name)))
            .unwrap_or_default();
        let repo_instructions = self.repo_instructions().await?;

        Ok(assemble_branch_recipe(BranchPieces {
            diff_text: diff.text,
            diff_truncated: diff.truncated,
            files: diff.files,
            untracked_paths,
            excluded_files: hidden.excluded,
            unreadable: hidden.unreadable,
            recent_branches: branches,
            commit_subjects,
            repo_instructions,
            global_instructions: settings.global_instructions,
        }))
    }
}

/// The branch names a branch-name recipe shows the model. App-internal agent-session
/// branches (any letter case) are dropped: they don't belong in the naming context and
/// could teach the model to mimic them.
fn naming_context_branches(names: impl IntoIterator<Item = String>) -> Vec<String> {
    names
        .into_iter()
        .filter(|n| !crate::git::branches::is_session_branch_name(n))
        .collect()
}

/// Render a [`Recipe`] as the single user [`PromptMessage`] an MCP prompt returns:
/// system + user prompt joined, described by the recipe's `note`.
fn recipe_as_prompt(recipe: Recipe) -> GetPromptResult {
    let Recipe {
        system,
        prompt,
        note,
    } = recipe;
    GetPromptResult::new(vec![PromptMessage::new_text(
        Role::User,
        format!("{system}\n\n{prompt}"),
    )])
    .with_description(note)
}

// ---- The generation PROMPTS (MCP prompts primitive) ------------------------
//
// The same three recipes as the tools above, exposed as MCP prompts (one user message
// for the client's model). Read-only, no opt-in. The `_prompt` method suffix avoids
// colliding with the recipe tool methods on the same type.
#[prompt_router(router = "generate_prompt_router", vis = "pub(crate)")]
impl GitDesktopMcp {
    #[prompt(
        name = "commit-message",
        description = "Assemble GitDesktop's commit-message generation prompt from the currently \
                       STAGED changes (staged diff, per-file summary, recent commit subjects as a \
                       style reference, and any project/user instructions) as one ready-to-complete \
                       message. Your model completes it and the result is the commit message. Errors \
                       if nothing is staged."
    )]
    async fn commit_message_prompt(&self) -> Result<GetPromptResult, McpError> {
        Ok(recipe_as_prompt(self.build_commit_recipe().await?))
    }

    #[prompt(
        name = "pr-description",
        description = "Assemble GitDesktop's provider-aware PR/MR-description generation prompt for a \
                       branch range (branch diff, the commit subjects the PR would introduce, a \
                       per-file summary, the repo's labels when any, and project/user instructions) \
                       as one ready-to-complete message. Defaults: base = the repo's default branch, \
                       head = the current branch. The user's AI-ignore patterns are applied to the \
                       diff and the withheld file count is disclosed in the prompt. Your model \
                       completes it and the result is the PR/MR title and description, plus a \
                       `Labels:` metadata line when the repo has labels (the returned description \
                       says how to use it). Errors when \
                       the range has no changes, or when all of them match those patterns."
    )]
    async fn pr_description_prompt(
        &self,
        Parameters(args): Parameters<PrRecipeArgs>,
    ) -> Result<GetPromptResult, McpError> {
        Ok(recipe_as_prompt(self.build_pr_recipe(args).await?))
    }

    #[prompt(
        name = "branch-name",
        description = "Assemble GitDesktop's branch-name generation prompt from the WHOLE working \
                       tree (staged + unstaged vs HEAD, plus untracked file names; existing branch \
                       names as a convention reference, and project/user instructions) as one \
                       ready-to-complete message, falling back to the branch's COMMITTED work (the \
                       three-dot diff and commit subjects vs the repo's default branch) when the \
                       working tree is clean. Your model completes it and the result is the branch \
                       name. Errors only when there is neither in-progress nor committed work to \
                       name."
    )]
    async fn branch_name_prompt(&self) -> Result<GetPromptResult, McpError> {
        Ok(recipe_as_prompt(self.build_branch_recipe().await?))
    }
}

/// The bound repo's current branch as `(name, full_ref)`, erroring on a
/// detached/unborn HEAD so the caller can pass an explicit `head`. The name is for
/// display and extraction; a rev position takes the full `refs/heads/<name>`, which a
/// same-named tag can't shadow (a bare name resolves to the tag first).
async fn current_branch(repo: &str) -> Result<(String, String), McpError> {
    let full = crate::git::branches::current_branch_ref(repo)
        .await
        .map_err(app_err)?;
    let unborn = match &full {
        Some(_) => crate::git::branches::head_is_unborn(repo)
            .await
            .map_err(app_err)?,
        None => false,
    };
    let Some(full) = full.filter(|_| !unborn) else {
        return Err(McpError::invalid_request(
            "HEAD is detached or unborn — pass an explicit `head` branch.",
            None,
        ));
    };
    let name = full
        .strip_prefix("refs/heads/")
        .unwrap_or(&full)
        .to_string();
    Ok((name, full))
}

/// How many commit subjects the branch-name recipe feeds the model (newest first).
const BRANCH_FALLBACK_MAX_SUBJECTS: usize = 30;

/// Whether a fully-qualified ref resolves in `repo`. A spawn/timeout error counts
/// as "absent" — the caller only ever uses this to pick a ref it can diff against.
async fn ref_exists(repo: &str, full_ref: &str) -> bool {
    crate::git::runner::run_git_raw(
        Some(repo),
        &["rev-parse", "--verify", "--quiet", full_ref],
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await
    .map(|out| out.code == 0)
    .unwrap_or(false)
}

/// Subjects of the commits `HEAD` adds over `base` (read branch-first, so a same-named
/// tag can't capture it), newest first, capped at
/// [`BRANCH_FALLBACK_MAX_SUBJECTS`]. Not `git_branch_ahead`: a subjects-only walk
/// capped in-git (`--format=%s -n`) beats parsing full summaries just to keep their
/// subjects. Best-effort — a git failure yields an empty list, not a failed recipe.
async fn branch_commit_subjects(repo: &str, base: &str) -> Vec<String> {
    let max = BRANCH_FALLBACK_MAX_SUBJECTS.to_string();
    // Self-enforcing: the caller's full ref returns before any spawn.
    let base = crate::git::branches::branch_first_rev(repo, base).await;
    let range = format!("{base}..HEAD");
    let Ok(out) = crate::git::runner::run_git(
        Some(repo),
        &["log", "--format=%s", "-n", &max, &range],
        crate::git::runner::DEFAULT_TIMEOUT,
    )
    .await
    else {
        return Vec::new();
    };
    out.stdout_lossy()
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

/// The ref a branch's COMMITTED work is compared against for naming: the repo's
/// default branch, preferring a remote-tracking `<remote>/<default>` over the local
/// `<default>`. `git_default_branch` returns the SHORT LOCAL name even when it
/// derived it from a remote's HEAD, and that local branch may be stale (skewing the
/// three-dot diff) or not exist at all — so verify both and prefer the remote.
/// Remotes are probed in `git_default_branch`'s own order: origin, then the rest as
/// `git remote` lists them.
/// `None` = no default branch, or no ref resolves ⇒ no fallback is possible.
async fn committed_base_ref(repo: &str) -> Option<CommittedBase> {
    let default = crate::git::branches::git_default_branch(repo.to_string())
        .await
        .ok()
        .flatten()?;
    let found = |rev: String, label: String| Some(CommittedBase { rev, label });
    let origin = format!("refs/remotes/origin/{default}");
    if ref_exists(repo, &origin).await {
        return found(origin, format!("origin/{default}"));
    }
    // Only now pay for a remote listing — origin answers almost every repo. A clone
    // made with `-o <name>` keeps its remote-tracking refs under that name instead.
    let remotes = crate::git::remote::git_remotes(repo.to_string())
        .await
        .unwrap_or_default();
    for remote in remotes.iter().filter(|r| r.as_str() != "origin") {
        let tracking = format!("refs/remotes/{remote}/{default}");
        if ref_exists(repo, &tracking).await {
            return found(tracking, format!("{remote}/{default}"));
        }
    }
    let local = format!("refs/heads/{default}");
    if ref_exists(repo, &local).await {
        return found(local, default);
    }
    None
}

/// [`committed_base_ref`]'s answer: the FULL ref for every rev position (a short
/// `origin/main` resolves to a same-named tag first) and the short form for copy.
#[derive(Debug, PartialEq)]
struct CommittedBase {
    rev: String,
    label: String,
}

/// What the AI-ignore filter left of an untracked-name list. The result SHAPE
/// mirrors the TS `filterPathsByAiIgnore` (src/lib/ai/ignore.ts) — KEEP IN SYNC.
/// Both sides judge byte truth (here the raw names, there the listing's
/// `undecodable` flag), so a real U+FFFD gets its true verdict. Two differences
/// remain: the branch dialog feeds the TS side string-domain rows through
/// `lossyListingRows` (its entries carry no flag, so any U+FFFD fails closed), and
/// a pattern-matched undecodable name counts as a pattern hit here but as
/// unreadable there, where the undecodable check runs first.
struct FilteredUntracked {
    /// The names still safe to show a model.
    paths: Vec<String>,
    /// Every hidden name — pattern matches and unreadable ones alike, since the
    /// disclosure counts what the model can't see, not why.
    excluded: u32,
    /// The subset hidden for being undecodable rather than by a rule. Broken out
    /// because a message that blames the user's patterns for these sends them to a
    /// list that may well be empty.
    unreadable: u32,
}

/// The untracked paths the user's AI-ignore patterns leave visible, and how many
/// they hide. Runs on the same gitignore engine the diff side is pinned to, over the
/// name BYTES git printed — the spelling the rules were written against.
///
/// A name that is not valid UTF-8 stays hidden whatever its verdict, since the app
/// cannot vouch for a spelling it cannot decode. Its verdict still decides the
/// ATTRIBUTION: a matched one is a pattern hit, not an unreadable name.
async fn filter_untracked_by_ai_ignore(
    repo: &str,
    paths: Vec<Vec<u8>>,
    exclude: &[String],
) -> Result<FilteredUntracked, crate::error::AppError> {
    let matched = crate::git::ai_ignore::filter_ignored_bytes(repo, &paths, exclude).await?;
    let matched: std::collections::HashSet<Vec<u8>> = matched.into_iter().collect();
    let total = paths.len();
    let mut kept: Vec<String> = Vec::new();
    let mut unreadable = 0u32;
    for path in &paths {
        if matched.contains(path) {
            continue;
        }
        match std::str::from_utf8(path) {
            Ok(name) => kept.push(name.to_string()),
            Err(_) => unreadable += 1,
        }
    }
    Ok(FilteredUntracked {
        excluded: (total - kept.len()) as u32,
        paths: kept,
        unreadable,
    })
}

/// Changed files a recipe hides, split by cause: `unreadable` is the subset hidden
/// only for a name that isn't readable text, so no copy blames rules for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct HiddenCounts {
    excluded: u32,
    unreadable: u32,
}

impl HiddenCounts {
    fn pattern_hidden(self) -> u32 {
        self.excluded.saturating_sub(self.unreadable)
    }

    fn plus(self, other: Self) -> Self {
        Self {
            excluded: self.excluded + other.excluded,
            unreadable: self.unreadable + other.unreadable,
        }
    }
}

/// The branch recipe's in-progress hidden counts: the tracked diff's rows and the
/// untracked names, each cause folded across both sources.
fn tree_hidden(
    diff: &crate::git::types::StagedDiff,
    untracked: &FilteredUntracked,
) -> HiddenCounts {
    HiddenCounts {
        excluded: diff.excluded_files + untracked.excluded,
        unreadable: diff.unreadable_files + untracked.unreadable,
    }
}

/// The commit recipe's refusal when nothing staged survives the filter, naming
/// only the causes that actually hid something.
fn commit_empty_message(hidden: HiddenCounts) -> &'static str {
    match (hidden.pattern_hidden() > 0, hidden.unreadable > 0) {
        (true, true) => {
            "All staged changes were left out (some match the AI ignore patterns, the rest have \
             file names that aren't readable text) — nothing to describe. Stage other changes \
             first."
        }
        (true, false) => {
            "All staged changes match the AI ignore patterns — nothing to describe. Stage \
             changes outside those patterns first."
        }
        (false, true) => {
            "Every staged change was left out because its file name isn't readable text — \
             nothing to describe. Stage other changes first."
        }
        (false, false) => {
            "Nothing is staged — stage the changes you want a commit message for first."
        }
    }
}

/// The PR recipe's refusal for a range with nothing left to describe, naming only
/// the causes that actually hid something.
fn pr_empty_message(base: &str, head: &str, hidden: HiddenCounts) -> String {
    match (hidden.pattern_hidden() > 0, hidden.unreadable > 0) {
        (true, true) => format!(
            "All changes between {base} and {head} were left out (some match the AI ignore \
             patterns, the rest have file names that aren't readable text) — nothing to describe."
        ),
        (true, false) => format!(
            "All changes between {base} and {head} match the AI ignore patterns — nothing to \
             describe."
        ),
        (false, true) => format!(
            "Every change between {base} and {head} was left out because its file name isn't \
             readable text — nothing to describe."
        ),
        (false, false) => format!("No changes between {base} and {head} to describe."),
    }
}

/// Appended when a branch refusal cites the patterns but unreadable names it
/// doesn't state also hid something.
const UNREADABLE_NOTE: &str = " Some files were left out because their names aren't readable text.";

/// The branch recipe's refusal when neither the working tree nor the committed
/// range has anything left to show. Each side is named by what actually hid it:
/// claiming a side had no changes when unreadable ones exist (or the reverse) is
/// a confident-but-false reason an agent acts on.
fn committed_fallback_empty_message(
    base: &str,
    tree: HiddenCounts,
    committed: HiddenCounts,
) -> String {
    let (tree_patterns, committed_patterns) =
        (tree.pattern_hidden() > 0, committed.pattern_hidden() > 0);
    let tree_names = "The only in-progress changes are files whose names aren't readable text";
    let (msg, unstated_unreadable) = match (tree_patterns, committed_patterns) {
        (true, true) => (
            "All in-progress and committed changes match the AI ignore patterns — nothing to \
             name a branch after."
                .to_string(),
            tree.unreadable + committed.unreadable > 0,
        ),
        (false, true) if tree.unreadable > 0 => (
            format!(
                "{tree_names}, and all committed changes vs {base} match the AI ignore patterns \
                 — nothing to name a branch after."
            ),
            committed.unreadable > 0,
        ),
        (false, true) => (
            format!(
                "No in-progress changes, and all committed changes vs {base} match the AI ignore \
                 patterns — nothing to name a branch after."
            ),
            committed.unreadable > 0,
        ),
        (true, false) if committed.unreadable > 0 => (
            format!(
                "All in-progress changes match the AI ignore patterns, and the only committed \
                 changes vs {base} are files whose names aren't readable text — nothing to name \
                 a branch after."
            ),
            tree.unreadable > 0,
        ),
        (true, false) => (
            format!(
                "All in-progress changes match the AI ignore patterns, and there are no committed \
                 changes vs {base} — nothing to name a branch after."
            ),
            tree.unreadable > 0,
        ),
        // Unreadable names are the only work left to cite, each side named for whether
        // it holds any; below that, being ON the default branch and a fully-merged one.
        (false, false) if tree.unreadable > 0 && committed.unreadable > 0 => (
            format!(
                "The only changes, in progress or committed vs {base}, are files whose names \
                 aren't readable text — nothing to name a branch after."
            ),
            false,
        ),
        (false, false) if committed.unreadable > 0 => (
            format!(
                "No in-progress changes, and the only committed changes vs {base} are files \
                 whose names aren't readable text — nothing to name a branch after."
            ),
            false,
        ),
        (false, false) if tree.unreadable > 0 => (
            format!(
                "{tree_names}, and there are no committed changes vs {base} — nothing to name a \
                 branch after."
            ),
            false,
        ),
        (false, false) => (
            format!(
                "No in-progress changes, and no committed changes vs {base} — nothing to name a \
                 branch after."
            ),
            false,
        ),
    };
    // A pattern clause can share its side with unreadable names the sentence never
    // stated; the note names that second cause once.
    if unstated_unreadable {
        format!("{msg}{UNREADABLE_NOTE}")
    } else {
        msg
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn naming_context_drops_session_branches_in_any_case() {
        let names = ["GD/Session/x", "gd/session/y", "feature/a", "main"].map(String::from);
        assert_eq!(naming_context_branches(names), ["feature/a", "main"]);
    }

    #[test]
    fn pr_candidates_use_the_github_probe_budget() {
        let source = include_str!("generate.rs").replace("\r\n", "\n");
        let start = source.find("\n    async fn gather_pr_candidates(").unwrap() + 1;
        let rest = &source[start..];
        let end = ["\n    fn ", "\n    async fn "]
            .iter()
            .filter_map(|marker| rest.find(marker))
            .min()
            .unwrap_or(rest.len());
        let body = rest[..end]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        for call in [
            "github.then_some(MAX_ISSUE_PROBES)",
            "gh_issue_summary(",
            "forge_issue_view(",
            "detect_non_github(",
        ] {
            assert!(
                body.contains(call),
                "gather_pr_candidates must contain {call}"
            );
        }
    }

    fn probe_candidate(number: u64) -> IssueCandidate {
        IssueCandidate {
            number,
            title: format!("Issue {number}"),
            state: "OPEN".into(),
        }
    }

    fn probe_page_row(number: u64) -> crate::github::issue::IssueInfo {
        crate::github::issue::IssueInfo {
            number,
            url: String::new(),
            title: format!("Issue {number}"),
            state: "OPEN".into(),
            created_at: String::new(),
            updated_at: String::new(),
            author: None,
            labels: Vec::new(),
        }
    }

    #[tokio::test]
    async fn probes_stop_when_the_section_is_full() {
        for budget in [Some(MAX_ISSUE_PROBES), None] {
            let mut calls = Vec::new();
            let (out, _) =
                pin_extracted_candidates(&(1..=20).collect::<Vec<_>>(), &[], budget, |n| {
                    calls.push(n);
                    std::future::ready(Some(probe_candidate(n)))
                })
                .await;
            assert_eq!(calls, (1..=8).collect::<Vec<_>>());
            assert_eq!(out.iter().map(|c| c.number).collect::<Vec<_>>(), calls);
        }
    }

    #[tokio::test]
    async fn probe_budget_bounds_failing_probes() {
        let mut calls = Vec::new();
        let (out, _) = pin_extracted_candidates(
            &(1..=20).collect::<Vec<_>>(),
            &[],
            Some(MAX_ISSUE_PROBES),
            |n| {
                calls.push(n);
                std::future::ready(None)
            },
        )
        .await;
        assert_eq!(calls, (1..=16).collect::<Vec<_>>());
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn no_budget_probes_every_failing_number() {
        let mut calls = Vec::new();
        let (out, _) = pin_extracted_candidates(&(1..=20).collect::<Vec<_>>(), &[], None, |n| {
            calls.push(n);
            std::future::ready(None)
        })
        .await;
        assert_eq!(calls, (1..=20).collect::<Vec<_>>());
        assert!(out.is_empty());
    }

    #[tokio::test]
    async fn open_page_hits_still_pin_after_the_budget() {
        let mut calls = Vec::new();
        let extracted = (1..=17).chain([100]).collect::<Vec<_>>();
        let (out, included) = pin_extracted_candidates(
            &extracted,
            &[probe_page_row(100)],
            Some(MAX_ISSUE_PROBES),
            |n| {
                calls.push(n);
                std::future::ready(None)
            },
        )
        .await;
        assert_eq!(calls, (1..=16).collect::<Vec<_>>());
        assert_eq!(out.iter().map(|c| c.number).collect::<Vec<_>>(), [100]);
        assert_eq!(included, std::collections::HashSet::from([100]));
    }

    #[tokio::test]
    async fn budget_counts_failures_before_successes() {
        let mut calls = Vec::new();
        let (out, _) = pin_extracted_candidates(
            &(1..=20).collect::<Vec<_>>(),
            &[],
            Some(MAX_ISSUE_PROBES),
            |n| {
                calls.push(n);
                std::future::ready((n >= 13).then(|| probe_candidate(n)))
            },
        )
        .await;
        assert_eq!(calls, (1..=16).collect::<Vec<_>>());
        assert_eq!(
            out.iter().map(|c| c.number).collect::<Vec<_>>(),
            [13, 14, 15, 16]
        );
    }

    #[tokio::test]
    async fn under_the_cap_only_off_page_numbers_are_probed() {
        let mut calls = Vec::new();
        let (out, included) = pin_extracted_candidates(
            &[3, 4, 5],
            &[probe_page_row(4)],
            Some(MAX_ISSUE_PROBES),
            |n| {
                calls.push(n);
                std::future::ready(Some(probe_candidate(n)))
            },
        )
        .await;
        assert_eq!(calls, [3, 5]);
        assert_eq!(out.iter().map(|c| c.number).collect::<Vec<_>>(), [3, 4, 5]);
        assert_eq!(included, std::collections::HashSet::from([3, 4, 5]));
    }

    #[tokio::test]
    async fn page_hits_are_never_probed() {
        let mut calls = Vec::new();
        let (out, _) = pin_extracted_candidates(
            &[3, 4, 5],
            &[probe_page_row(3), probe_page_row(4), probe_page_row(5)],
            Some(MAX_ISSUE_PROBES),
            |n| {
                calls.push(n);
                std::future::ready(None)
            },
        )
        .await;
        assert!(calls.is_empty());
        assert_eq!(out.iter().map(|c| c.number).collect::<Vec<_>>(), [3, 4, 5]);
    }

    /// The splitter labels each part of the shared case file's `diff` as its
    /// `sections` row does, and the low-value filter reads the decoded name: a lockfile
    /// whose label is quoted (its folder holds a tab) is still dropped first.
    #[test]
    fn section_labels_follow_the_shared_rows() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("pr_diff_path_cases.json"))
                .expect("case file parses");
        let lines: Vec<&str> = cases["diff"]
            .as_array()
            .expect("diff")
            .iter()
            .map(|l| l.as_str().expect("diff line"))
            .collect();
        let diff = lines.join("\n") + "\n";
        let rows = cases["sections"].as_array().expect("sections");
        let sections = split_into_file_sections(&diff);
        assert_eq!(sections.len(), rows.len());
        for (section, row) in sections.iter().zip(rows) {
            assert_eq!(Some(section.path.as_str()), row["label"].as_str());
            let name = row["file"].as_str().or(row["old"].as_str());
            assert_eq!(section.name.as_deref(), name);
        }

        let lock = "diff --git \"a/web\\tapp/pnpm-lock.yaml\" \"b/web\\tapp/pnpm-lock.yaml\"\n--- \"a/web\\tapp/pnpm-lock.yaml\"\n+++ \"b/web\\tapp/pnpm-lock.yaml\"\n@@ -1 +1 @@\n";
        let lock = format!("{lock}{}", "+lock\n".repeat(DIFF_CHAR_BUDGET / 6));
        let keep = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+kept\n";
        let labels: Vec<String> = split_into_file_sections(&lock)
            .into_iter()
            .map(|s| s.path)
            .collect();
        assert_eq!(labels, ["\"web\\tapp/pnpm-lock.yaml\""]);
        let budgeted = budget_diff(&format!("{lock}{keep}"));
        assert!(budgeted.text.contains("+kept"), "{}", budgeted.text);
        assert!(!budgeted.text.contains("+lock"), "{}", budgeted.text);
    }

    /// The case file's `cuts` texts, each joined with no final LF as the read limit
    /// leaves one: a section is labelled as its row, and a part whose header the cut
    /// reached has no name and keeps its whole header line as its label.
    #[test]
    fn a_cut_final_line_labels_no_section() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("pr_diff_path_cases.json"))
                .expect("case file parses");
        let cuts = cases["cuts"].as_array().expect("cuts");
        assert_eq!(cuts.len(), 21);
        for cut in cuts {
            let lines: Vec<&str> = cut["diff"]
                .as_array()
                .expect("cut diff")
                .iter()
                .map(|l| l.as_str().expect("cut line"))
                .collect();
            let diff = lines.join("\n");
            let rows = cut["sections"].as_array().expect("sections");
            let sections = split_into_file_sections(&diff);
            assert_eq!(sections.len(), rows.len(), "{diff:?}");
            for (section, row) in sections.iter().zip(rows) {
                let header = section.text.split('\n').next().unwrap_or_default();
                let label = row["label"].as_str().unwrap_or(header);
                assert_eq!(section.path, label, "{diff:?}");
                let name = row["file"].as_str().or(row["old"].as_str());
                assert_eq!(section.name.as_deref(), name, "{diff:?}");
            }
        }
    }

    /// The same literal section as truncate.ts's suites: a bare rename header whose
    /// last-separator label (`tail.txt`) names no file is labelled by its decoded new
    /// name, which the `pull_request_diff` lookup finds.
    #[test]
    fn a_bare_rename_section_is_labelled_by_its_decoded_new_name() {
        const RENAME: &str = "diff --git a/odd/r1.txt b/odd/r b/tail.txt\nsimilarity index 90%\nrename from odd/r1.txt\nrename to odd/r b/tail.txt\n";
        let labels = |diff: &str| -> Vec<String> {
            split_into_file_sections(diff)
                .into_iter()
                .map(|s| s.path)
                .collect()
        };
        assert_eq!(labels(RENAME), ["odd/r b/tail.txt"]);
        assert_eq!(
            labels("diff --git a/lib/before.rs b/lib/after.rs\n--- a/lib/before.rs\n+++ b/lib/after.rs\n"),
            ["lib/after.rs"]
        );
        // With no name line to fix the split, the rename's two-candidate header names no
        // file, and the label falls back to the header line.
        assert_eq!(
            labels("diff --git a/odd/r1.txt b/odd/r b/tail.txt\nsimilarity index 90%\n"),
            ["diff --git a/odd/r1.txt b/odd/r b/tail.txt"]
        );

        // The truncation marker prints that label.
        let hunk = format!("@@ -1,9000 +1,9000 @@\n{}", "+line\n".repeat(9_000));
        let big = format!("{RENAME}{hunk}{}", "x".repeat(DIFF_CHAR_BUDGET));
        let out = budget_diff(&big);
        assert!(out.truncated);
        assert!(
            out.text
                .contains("[... rest of odd/r b/tail.txt truncated]"),
            "{}",
            head_slice(&out.text, 400)
        );
    }

    fn file(path: &str, added: u32, deleted: u32, is_binary: bool) -> DiffStatEntry {
        DiffStatEntry {
            path: path.to_string(),
            added,
            deleted,
            is_binary,
            binary_kind: None,
        }
    }

    #[test]
    fn strip_binary_sections_drops_binary_files_only() {
        let diff = "diff --git a/text.rs b/text.rs\n@@ -1 +1 @@\n-a\n+b\n\
                    diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n";
        let stripped = strip_binary_sections(diff);
        assert!(stripped.contains("a/text.rs"));
        assert!(!stripped.contains("logo.png"));
    }

    #[test]
    fn strip_binary_sections_handles_empty_and_headerless() {
        assert_eq!(strip_binary_sections(""), "");
        // No `diff --git` header at all → returned unchanged.
        assert_eq!(strip_binary_sections("just text\n"), "just text\n");
    }

    #[test]
    fn commit_recipe_has_expected_section_headers() {
        let recipe = assemble_commit_recipe(CommitPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n@@ -1 +1 @@\n-a\n+b\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 1, false)],
            excluded_files: 0,
            unreadable: 0,
            recent_subjects: vec!["feat: prior work".to_string()],
            repo_instructions: Some("Repo rule.".to_string()),
            global_instructions: "  Global rule.  ".to_string(),
        });
        // System: base + both instruction sections (global trimmed).
        assert!(recipe.system.starts_with("You write git commit messages."));
        assert!(recipe
            .system
            .contains("## Project instructions\nRepo rule."));
        assert!(recipe.system.contains("## User instructions\nGlobal rule."));
        // Prompt: all the expected headers, in order, plus the closing line.
        assert!(recipe.prompt.contains("## Files changed\nx.rs +1 -1"));
        assert!(recipe
            .prompt
            .contains("## Recent commit subjects (style reference)\nfeat: prior work"));
        assert!(recipe.prompt.contains("## Staged diff\ndiff --git a/x.rs"));
        assert!(recipe
            .prompt
            .ends_with("Write the commit message for these staged changes."));
        // Note restates the 72-char constraint.
        assert!(recipe.note.contains("72 characters"));
    }

    #[test]
    fn commit_recipe_reports_excluded_and_truncated() {
        let recipe = assemble_commit_recipe(CommitPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
            diff_truncated: true,
            files: vec![file("x.rs", 1, 0, false)],
            excluded_files: 3,
            unreadable: 0,
            recent_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(recipe
            .prompt
            .contains("[3 additional changed file(s) hidden by the user's AI ignore rules"));
        assert!(recipe.prompt.contains("[diff truncated —"));
        // No recent-subjects section when the list is empty.
        assert!(!recipe.prompt.contains("Recent commit subjects"));
        // No instruction sections when both are absent/empty.
        assert!(!recipe.system.contains("## Project instructions"));
        assert!(!recipe.system.contains("## User instructions"));
    }

    /// The disclosure splits by cause, each form byte-identical to the TS mirror:
    /// a user with no patterns is never told their ignore rules hid anything.
    #[test]
    fn commit_recipe_note_splits_pattern_and_unreadable_causes() {
        let note = |excluded: u32, unreadable: u32| {
            let recipe = assemble_commit_recipe(CommitPieces {
                diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
                diff_truncated: false,
                files: vec![file("x.rs", 1, 0, false)],
                excluded_files: excluded,
                unreadable,
                recent_subjects: vec![],
                repo_instructions: None,
                global_instructions: String::new(),
            });
            let section = recipe.prompt.split("\n\n").next().unwrap().to_string();
            section
                .strip_prefix("## Files changed\nx.rs +1 -0")
                .unwrap_or_else(|| panic!("files section: {section}"))
                .to_string()
        };
        assert_eq!(
            note(3, 1),
            "\n[2 additional changed file(s) hidden by the user's AI ignore rules; 1 more left out \
             because their names aren't readable text — do not speculate about any of them]"
        );
        assert_eq!(
            note(3, 0),
            "\n[3 additional changed file(s) hidden by the user's AI ignore rules — do not \
             speculate about them]"
        );
        assert_eq!(
            note(2, 2),
            "\n[2 changed file(s) left out because their names aren't readable text — do not \
             speculate about them]"
        );
        assert_eq!(note(0, 0), "");
    }

    #[test]
    fn commit_recipe_empty_file_list_shows_none() {
        let recipe = assemble_commit_recipe(CommitPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            recent_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(recipe.prompt.contains("## Files changed\n(none)"));
    }

    #[test]
    fn branch_recipe_lists_untracked_and_binary() {
        let recipe = assemble_branch_recipe(BranchPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![file("logo.png", 0, 0, true)],
            untracked_paths: vec!["new.rs".to_string()],
            excluded_files: 0,
            unreadable: 0,
            recent_branches: vec!["feature/a".to_string(), "fix/b".to_string()],
            commit_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(recipe.prompt.contains("logo.png (binary)"));
        assert!(recipe.prompt.contains("new.rs (new file)"));
        assert!(recipe.prompt.contains(
            "## Branch name prefixes in this repository (most used first)\nfeature/ 1\nfix/ 1"
        ));
        // Empty diff → the placeholder body.
        assert!(recipe
            .prompt
            .contains("(no text diff — name the branch from the file list above)"));
        assert!(recipe
            .prompt
            .ends_with("Generate the branch name for these changes."));
        // No commits section when the list is empty.
        assert!(!recipe.prompt.contains("## Commits on this branch"));
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    /// The convention evidence is a frequency table, so the dominant prefix leads
    /// however the branch list happened to be ordered, and unprefixed branches are a
    /// row of their own rather than a silent absence.
    #[test]
    fn branch_prefix_section_counts_descending_with_unprefixed_row() {
        let section = branch_prefix_section(&names(&[
            "release", "fix/x", "feat/a", "main", "feat/b", "fix/y", "feat/c",
        ]))
        .unwrap();
        assert_eq!(
            section,
            "## Branch name prefixes in this repository (most used first)\n\
             feat/ 3\n(no prefix — bare names) 2\nfix/ 2"
        );
    }

    /// These 14 prefixes are all used once, so the cap cuts straight through a tie:
    /// the two that fall off are exactly as common as the twelve kept. That is why
    /// the disclosure bounds the tail ("none used more often") instead of calling it
    /// rarer — the slice guarantees the bound, never the strict inequality.
    #[test]
    fn branch_prefix_section_caps_rows_and_discloses_the_tail() {
        let list: Vec<String> = (0..14).map(|i| format!("p{i:02}/x")).collect();
        let section = branch_prefix_section(&list).unwrap();
        assert!(section.contains("p00/ 1\np01/ 1"), "section:\n{section}");
        assert!(section.contains("p11/ 1"), "section:\n{section}");
        assert!(!section.contains("p12/"), "section:\n{section}");
        assert!(
            section
                .ends_with("\n[2 more prefix(es), none used more often than the last row shown]"),
            "section:\n{section}"
        );
    }

    /// Tie-break parity with the TS mirror. Rust compares UTF-8 bytes, which is
    /// code-POINT order, so a BMP prefix leads an astral one; the TS side compares
    /// code points explicitly to reach the same answer, since UTF-16 `<` would
    /// order the surrogate pair first.
    #[test]
    fn branch_prefix_section_ties_break_in_code_point_order() {
        let section = branch_prefix_section(&names(&["\u{10000}/a", "\u{e000}/b"])).unwrap();
        let bmp_at = section.find('\u{e000}').unwrap();
        let astral_at = section.find('\u{10000}').unwrap();
        assert!(bmp_at < astral_at, "section:\n{section}");
    }

    /// No branches ⇒ no section at all; the system prompt's no-counts arm is what
    /// covers a fresh repository.
    #[test]
    fn branch_prefix_section_absent_without_branches() {
        assert!(branch_prefix_section(&[]).is_none());
    }

    /// The system prompt must name no prefix of its own: a worked example there
    /// outvotes the repository's real convention whenever the evidence is thin. The
    /// `/`-free assertion is the ratchet — it catches any example token, not just
    /// the four spelled out here.
    #[test]
    fn branch_system_prompt_names_no_default_prefix() {
        for token in ["feature/", "feat/", "fix/", "chore/"] {
            assert!(!BRANCH_SYSTEM.contains(token), "prompt names {token}");
        }
        assert!(
            !BRANCH_SYSTEM.contains('/'),
            "no prefix token belongs in the system prompt:\n{BRANCH_SYSTEM}"
        );
    }

    /// With no counts to read, the choice stays the model's — prescribing a bare
    /// name there is a default in disguise, the bias this evidence shape removes.
    #[test]
    fn branch_system_prompt_leaves_the_no_counts_case_open() {
        assert!(
            BRANCH_SYSTEM.contains("optional there, neither required nor forbidden"),
            "prompt:\n{BRANCH_SYSTEM}"
        );
    }

    /// The committed-work signal: the commits section sits AFTER the branch-prefix
    /// counts and BEFORE the diff, one subject per line (mirrors the TS builder).
    #[test]
    fn branch_recipe_renders_commit_subjects_between_branches_and_diff() {
        let recipe = assemble_branch_recipe(BranchPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n@@ -1 +1 @@\n-a\n+b\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 1, false)],
            untracked_paths: vec![],
            excluded_files: 2,
            unreadable: 0,
            recent_branches: vec!["feature/a".to_string()],
            commit_subjects: vec!["fix: newest".to_string(), "feat: older".to_string()],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(recipe
            .prompt
            .contains("## Commits on this branch (newest first)\nfix: newest\nfeat: older"));
        let branches_at = recipe.prompt.find("## Branch name prefixes").unwrap();
        let commits_at = recipe.prompt.find("## Commits on this branch").unwrap();
        let diff_at = recipe.prompt.find("## Changes diff").unwrap();
        assert!(
            branches_at < commits_at && commits_at < diff_at,
            "commits section sits between the branch names and the diff"
        );
        // The ignore-rules disclosure still rides along.
        assert!(recipe
            .prompt
            .contains("[2 additional changed file(s) hidden by the user's AI ignore rules]"));
    }

    /// Both causes at once: the note splits the total, so neither count is reported
    /// under the other's reason.
    #[test]
    fn branch_recipe_note_splits_pattern_and_unreadable_causes() {
        let recipe = assemble_branch_recipe(BranchPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            untracked_paths: vec!["new.rs".to_string()],
            excluded_files: 3,
            unreadable: 1,
            recent_branches: vec![],
            commit_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(
            recipe.prompt.contains(
                "[2 additional changed file(s) hidden by the user's AI ignore rules; 1 more \
                 file(s) left out because their names aren't readable text]"
            ),
            "prompt:\n{}",
            recipe.prompt
        );
    }

    /// Unreadable names with no pattern hits: the note cites ONLY that cause — blaming
    /// the ignore rules would send a user who has none to an empty settings page.
    #[test]
    fn branch_recipe_note_unreadable_only_never_blames_ignore_rules() {
        let recipe = assemble_branch_recipe(BranchPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            untracked_paths: vec!["ok.rs".to_string()],
            excluded_files: 2,
            unreadable: 2,
            recent_branches: vec![],
            commit_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(
            recipe
                .prompt
                .contains("[2 file(s) left out because their names aren't readable text]"),
            "prompt:\n{}",
            recipe.prompt
        );
        assert!(
            !recipe
                .prompt
                .contains("hidden by the user's AI ignore rules"),
            "no pattern hid anything here:\n{}",
            recipe.prompt
        );
    }

    /// Nothing hidden either way ⇒ no disclosure note at all.
    #[test]
    fn branch_recipe_note_absent_when_nothing_is_hidden() {
        let recipe = assemble_branch_recipe(BranchPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 0, false)],
            untracked_paths: vec![],
            excluded_files: 0,
            unreadable: 0,
            recent_branches: vec![],
            commit_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(!recipe
            .prompt
            .contains("hidden by the user's AI ignore rules"));
        assert!(!recipe.prompt.contains("aren't readable text"));
    }

    /// A TRACKED name that isn't readable text joins the unreadable cause, with
    /// clean untracked names: the pattern count shrinks by it, so a user with no
    /// patterns is never told their rules hid a tracked file.
    #[test]
    fn branch_recipe_folds_tracked_unreadable_names_into_their_own_cause() {
        let untracked = FilteredUntracked {
            paths: vec!["ok.rs".to_string()],
            excluded: 0,
            unreadable: 0,
        };
        let suffix = |excluded_files: u32, unreadable_files: u32| {
            let diff = crate::git::types::StagedDiff {
                text: String::new(),
                truncated: false,
                files: vec![file("x.rs", 1, 0, false)],
                excluded_files,
                unreadable_files,
            };
            let hidden = tree_hidden(&diff, &untracked);
            let recipe = assemble_branch_recipe(BranchPieces {
                diff_text: diff.text,
                diff_truncated: false,
                files: diff.files,
                untracked_paths: untracked.paths.clone(),
                excluded_files: hidden.excluded,
                unreadable: hidden.unreadable,
                recent_branches: vec![],
                commit_subjects: vec![],
                repo_instructions: None,
                global_instructions: String::new(),
            });
            let section = recipe.prompt.split("\n\n").next().unwrap().to_string();
            section
                .strip_prefix("## Files changed\nx.rs +1 -0\nok.rs (new file)")
                .unwrap_or_else(|| panic!("files section: {section}"))
                .to_string()
        };
        assert_eq!(
            suffix(3, 1),
            "\n[2 additional changed file(s) hidden by the user's AI ignore rules; 1 more \
             file(s) left out because their names aren't readable text]"
        );
        assert_eq!(
            suffix(2, 2),
            "\n[2 file(s) left out because their names aren't readable text]"
        );
        assert_eq!(
            suffix(2, 0),
            "\n[2 additional changed file(s) hidden by the user's AI ignore rules]"
        );
    }

    /// The commit and PR refusals name exactly the causes that hid something.
    #[test]
    fn empty_recipe_errors_name_only_the_real_causes() {
        let counts = |excluded, unreadable| HiddenCounts {
            excluded,
            unreadable,
        };
        let patterns = "match the AI ignore patterns";
        let names = "readable text";
        let cases = [
            (counts(3, 1), true, true),
            (counts(3, 0), true, false),
            (counts(2, 2), false, true),
            (counts(0, 0), false, false),
        ];
        for (hidden, blames_patterns, blames_names) in cases {
            for msg in [
                commit_empty_message(hidden).to_string(),
                pr_empty_message("main", "topic", hidden),
            ] {
                assert_eq!(msg.contains(patterns), blames_patterns, "{hidden:?}: {msg}");
                assert_eq!(msg.contains(names), blames_names, "{hidden:?}: {msg}");
            }
        }
        assert_eq!(
            commit_empty_message(counts(0, 0)),
            "Nothing is staged — stage the changes you want a commit message for first."
        );
        assert_eq!(
            pr_empty_message("main", "topic", counts(0, 0)),
            "No changes between main and topic to describe."
        );
    }

    /// The committed-fallback refusal never denies a side that holds unreadable
    /// changes: the other side's pattern clause keeps its words, and the unreadable
    /// side is named as such instead of "no changes".
    #[test]
    fn committed_fallback_names_each_side_by_its_real_cause() {
        let counts = |excluded, unreadable| HiddenCounts {
            excluded,
            unreadable,
        };
        let msg = |tree, committed| committed_fallback_empty_message("main", tree, committed);

        // In-progress patterns, committed side empty.
        assert_eq!(
            msg(counts(2, 0), counts(0, 0)),
            "All in-progress changes match the AI ignore patterns, and there are no committed \
             changes vs main — nothing to name a branch after."
        );
        assert_eq!(
            msg(counts(2, 0), counts(1, 1)),
            "All in-progress changes match the AI ignore patterns, and the only committed \
             changes vs main are files whose names aren't readable text — nothing to name a \
             branch after."
        );
        // The mirror: committed patterns, nothing in progress.
        assert_eq!(
            msg(counts(0, 0), counts(2, 0)),
            "No in-progress changes, and all committed changes vs main match the AI ignore \
             patterns — nothing to name a branch after."
        );
        assert_eq!(
            msg(counts(1, 1), counts(2, 0)),
            "The only in-progress changes are files whose names aren't readable text, and all \
             committed changes vs main match the AI ignore patterns — nothing to name a branch \
             after."
        );
        // Unreadable names sharing the pattern-cited side ride the note; the other
        // side's are already in the sentence.
        let shared = msg(counts(3, 1), counts(1, 1));
        assert!(shared.ends_with(UNREADABLE_NOTE), "{shared}");
        assert_eq!(
            shared.matches("aren't readable text").count(),
            2,
            "{shared}"
        );
        assert_eq!(
            msg(counts(0, 0), counts(0, 0)),
            "No in-progress changes, and no committed changes vs main — nothing to name a \
             branch after."
        );

        // No pattern hit anywhere: each side is named by whether it holds unreadable
        // names, so a clean side is never claimed to have changes (or the reverse).
        assert_eq!(
            msg(counts(1, 1), counts(1, 1)),
            "The only changes, in progress or committed vs main, are files whose names aren't \
             readable text — nothing to name a branch after."
        );
        assert_eq!(
            msg(counts(0, 0), counts(1, 1)),
            "No in-progress changes, and the only committed changes vs main are files whose \
             names aren't readable text — nothing to name a branch after."
        );
        assert_eq!(
            msg(counts(1, 1), counts(0, 0)),
            "The only in-progress changes are files whose names aren't readable text, and \
             there are no committed changes vs main — nothing to name a branch after."
        );
    }

    #[test]
    fn pr_recipe_github_is_pull_request_wording() {
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 0, false)],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec!["feat: thing".to_string()],
            base_branch: "main".to_string(),
            head_branch: "feature/x".to_string(),
            available_labels: vec![],
            candidate_issues: vec![],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        assert!(recipe
            .system
            .starts_with("You write GitHub pull request descriptions"));
        assert!(recipe
            .prompt
            .contains("This pull request merges `feature/x` into `main`."));
        assert!(recipe
            .prompt
            .contains("## Commits in this PR\n- feat: thing"));
        // No labels section when the repo has none.
        assert!(!recipe.system.contains("## Labels"));
    }

    /// The PR recipe discloses how many changed files the user's AI ignore rules hid,
    /// in the files-summary section; a zero count adds no line.
    #[test]
    fn pr_recipe_reports_excluded_files() {
        let pieces = |excluded: u32| PrPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 0, false)],
            excluded_files: excluded,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![],
            candidate_issues: vec![],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        };
        let hidden = assemble_pr_recipe(pieces(4));
        assert!(hidden
            .prompt
            .contains("## Files changed\nx.rs +1 -0\n[4 additional changed file(s) hidden by the user's AI ignore rules]"));
        let none = assemble_pr_recipe(pieces(0));
        assert!(!none.prompt.contains("hidden by the user's AI ignore rules"));
    }

    /// The PR twin of the commit split: same causes, tail-less forms, each
    /// byte-identical to the TS mirror.
    #[test]
    fn pr_recipe_note_splits_pattern_and_unreadable_causes() {
        let note = |excluded: u32, unreadable: u32| {
            let recipe = assemble_pr_recipe(PrPieces {
                diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
                diff_truncated: false,
                files: vec![file("x.rs", 1, 0, false)],
                excluded_files: excluded,
                unreadable,
                commit_subjects: vec![],
                base_branch: "main".to_string(),
                head_branch: "topic".to_string(),
                available_labels: vec![],
                candidate_issues: vec![],
                jira_candidates: vec![],
                repo_instructions: None,
                global_instructions: String::new(),
                provider: Some("github".to_string()),
            });
            let section = recipe
                .prompt
                .split("\n\n")
                .find(|part| part.starts_with("## Files changed"))
                .unwrap()
                .to_string();
            section
                .strip_prefix("## Files changed\nx.rs +1 -0")
                .unwrap_or_else(|| panic!("files section: {section}"))
                .to_string()
        };
        assert_eq!(
            note(3, 1),
            "\n[2 additional changed file(s) hidden by the user's AI ignore rules; 1 more left out \
             because their names aren't readable text]"
        );
        assert_eq!(
            note(3, 0),
            "\n[3 additional changed file(s) hidden by the user's AI ignore rules]"
        );
        assert_eq!(
            note(2, 2),
            "\n[2 changed file(s) left out because their names aren't readable text]"
        );
        assert_eq!(note(0, 0), "");
    }

    #[test]
    fn pr_recipe_gitlab_swaps_noun_and_flavor() {
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![("bug".to_string(), None), ("  ".to_string(), None)],
            candidate_issues: vec![],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("gitlab".to_string()),
        });
        assert!(recipe.system.contains("GitLab merge request"));
        assert!(recipe.system.contains("GitLab-flavored Markdown"));
        assert!(recipe
            .prompt
            .contains("This merge request merges `topic` into `main`."));
        // Labels present (blank entry filtered out), rendered one per line.
        assert!(recipe.system.contains("## Labels"));
        assert!(recipe.system.contains("\n- bug\n"));
        // The blank-name entry must not produce a dangling bullet.
        assert!(!recipe.system.contains("- \n"));
        // The conservative policy copy is present.
        assert!(recipe
            .system
            .contains("for most changes the right outcome is one label or none"));
        // The Labels line is required, with an explicit escape.
        assert!(recipe.system.contains(LABELS_REQUIRED));
        assert!(!recipe.system.contains("Omit the line entirely"));
        // The prompt's end restates the output shape, with no issue trailer here.
        assert!(recipe.prompt.ends_with(&format!("{LABELS_SHAPE}.")));
        // Note restates MR wording.
        assert!(recipe.note.contains("merge request title"));
    }

    const LABELS_REQUIRED: &str = "When no label qualifies, write exactly `Labels: none` — never omit the line, and never invent a label.";
    const LABELS_SHAPE: &str = " Output the title on the first line, a blank line, the description, then the final `Labels:` line (`Labels: none` when no label qualifies)";

    #[test]
    fn pr_recipe_label_closing_carries_the_issue_trailer_in_order() {
        let with = |candidate_issues: Vec<IssueCandidate>, jira_candidates: Vec<JiraCandidate>| {
            assemble_pr_recipe(PrPieces {
                diff_text: String::new(),
                diff_truncated: false,
                files: vec![],
                excluded_files: 0,
                unreadable: 0,
                commit_subjects: vec![],
                base_branch: "main".to_string(),
                head_branch: "topic".to_string(),
                available_labels: vec![("bug".to_string(), None)],
                candidate_issues,
                jira_candidates,
                repo_instructions: None,
                global_instructions: String::new(),
                provider: Some("github".to_string()),
            })
        };
        let native = with(vec![candidate(12, "Crash", "OPEN")], vec![]);
        assert!(native.prompt.ends_with(&format!(
            "{LABELS_SHAPE}, then the `Closes:` / `Relates:` line(s) for any qualifying issue."
        )));
        // The shape sentence replaces the per-section clauses rather than repeating them.
        assert!(!native.prompt.contains("as instructed"));
        let jira = with(vec![], vec![jira_candidate("MYT-1", "Fix login", "new")]);
        assert!(jira.prompt.ends_with(&format!(
            "{LABELS_SHAPE}, then the `Relates:` line for any qualifying issue."
        )));
        assert!(!jira.prompt.contains("as instructed"));
    }

    #[test]
    fn pr_recipe_note_marks_the_labels_line_as_metadata_only_when_labels_exist() {
        const METADATA: &str = "The `Labels:` line after the description is metadata";
        let with_labels = |available_labels: Vec<(String, Option<String>)>| {
            assemble_pr_recipe(PrPieces {
                diff_text: String::new(),
                diff_truncated: false,
                files: vec![],
                excluded_files: 0,
                unreadable: 0,
                commit_subjects: vec![],
                base_branch: "main".to_string(),
                head_branch: "topic".to_string(),
                available_labels,
                candidate_issues: vec![],
                jira_candidates: vec![],
                repo_instructions: None,
                global_instructions: String::new(),
                provider: Some("github".to_string()),
            })
        };
        let labelled = with_labels(vec![("bug".to_string(), None)]);
        assert!(labelled.note.contains(METADATA), "{}", labelled.note);
        assert!(labelled.note.contains("create_pull_request's `labels`"));
        // The MCP prompt surface carries the same note as its description.
        let prompt = recipe_as_prompt(labelled);
        assert!(prompt
            .description
            .as_deref()
            .is_some_and(|d| d.contains(METADATA)));
        // No labels offered, no Labels line asked for, so nothing to explain.
        let bare = with_labels(vec![]);
        assert!(!bare.note.contains("`Labels:`"), "{}", bare.note);
    }

    #[test]
    fn pr_recipe_label_with_description_renders_name_and_purpose() {
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![(
                "no-changelog".to_string(),
                Some("Skip the changelog check".to_string()),
            )],
            candidate_issues: vec![],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        assert!(recipe
            .system
            .contains("- no-changelog — Skip the changelog check"));
    }

    #[test]
    fn pr_recipe_label_without_description_renders_bare_name() {
        // An empty/whitespace description must not leave a dangling ` — `.
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![
                ("enhancement".to_string(), None),
                ("chore".to_string(), Some("   ".to_string())),
            ],
            candidate_issues: vec![],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        assert!(recipe.system.contains("\n- enhancement\n"));
        assert!(recipe.system.contains("- chore"));
        assert!(!recipe.system.contains("- enhancement —"));
        assert!(!recipe.system.contains("- chore —"));
    }

    #[test]
    fn pr_recipe_lists_at_most_the_first_hundred_labels() {
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: (0..150).map(|i| (format!("label-{i:03}"), None)).collect(),
            candidate_issues: vec![],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        let section = recipe
            .system
            .split("## Labels\n")
            .nth(1)
            .expect("a Labels section");
        let listed: Vec<&str> = section
            .lines()
            .take_while(|l| l.starts_with("- "))
            .collect();
        let want: Vec<String> = (0..100).map(|i| format!("- label-{i:03}")).collect();
        assert_eq!(listed, want);
    }

    // ---- Related issues (candidate plumbing + render) ----------------------

    /// The exact PR_SYSTEM issue-reference ban line (post provider-swap for GitHub
    /// it's byte-identical) — used to assert the ban is present without candidates
    /// and absent with them.
    const BAN_LINE: &str = "- NEVER reference issue or PR numbers, tickets, milestones, or external links (e.g. \"Closes #123\", \"part of #60\", \"fixes JIRA-4\"). You have no access to the issue tracker, so any such reference is fabricated — leave them out entirely.";
    const RELAXED_LINE: &str = "- Do not put issue or PR numbers, tickets, milestones, or external links in the description body — the ONLY issue references you may make are the final Closes:/Relates: lines defined in the \"Related issues\" section, chosen from its list. Any other reference is fabricated — leave it out.";

    fn candidate(number: u64, title: &str, state: &str) -> IssueCandidate {
        IssueCandidate {
            number,
            title: title.to_string(),
            state: state.to_string(),
        }
    }

    #[test]
    fn pr_recipe_no_candidates_keeps_ban_and_old_note() {
        // With no candidates: ban stands, no Related-issues section, original note tail.
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 0, false)],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![],
            candidate_issues: vec![],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        assert!(recipe.system.contains(BAN_LINE));
        assert!(!recipe.system.contains(RELAXED_LINE));
        assert!(!recipe.system.contains("## Related issues"));
        assert!(!recipe.prompt.contains("## Related issues"));
        assert!(recipe
            .note
            .ends_with("with no code fences and no issue/PR references."));
        assert!(!recipe.note.contains("Closes:/Relates:"));
    }

    #[test]
    fn pr_recipe_with_candidates_swaps_ban_and_renders_section() {
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 0, false)],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "fix/123-crash".to_string(),
            available_labels: vec![],
            candidate_issues: vec![
                candidate(123, "Fix crash", "OPEN"),
                candidate(7, "", "CLOSED"),
                candidate(
                    45,
                    "Overlong title that should be capped ".repeat(10).trim(),
                    "OPEN",
                ),
            ],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        // Ban swapped for the relaxed rule.
        assert!(recipe.system.contains(RELAXED_LINE));
        assert!(!recipe.system.contains(BAN_LINE));
        // Section present with the expected bullet forms.
        assert!(recipe.system.contains("## Related issues"));
        assert!(recipe.system.contains("- #123 — Fix crash"));
        // Empty-title closed issue → bare form with closed marker, no ` — `.
        assert!(recipe.system.contains("- #7 (closed)"));
        assert!(!recipe.system.contains("- #7 (closed) —"));
        // 140-char title cap (the rendered title portion is at most 140 chars).
        let long_bullet = recipe
            .system
            .lines()
            .find(|l| l.starts_with("- #45 "))
            .expect("issue 45 bullet");
        let rendered_title = long_bullet.trim_start_matches("- #45 — ");
        assert_eq!(rendered_title.chars().count(), 140);
        // Closing sentence and the swapped note tail.
        assert!(recipe
            .prompt
            .contains("if any of the listed related issues qualify, end with the `Closes:` / `Relates:` line(s)"));
        assert!(recipe.note.contains(
            "issue references may appear ONLY as the final Closes:/Relates: lines drawn from the Related issues section."
        ));
        assert!(!recipe.note.contains("no issue/PR references"));
    }

    #[test]
    fn pr_recipe_candidates_swap_uses_mr_on_gitlab() {
        // The ban/relaxed lines are constructed with the in-scope abbrev, so the
        // swap works cross-provider (GitLab → MR).
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![],
            candidate_issues: vec![candidate(9, "Thing", "OPEN")],
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("gitlab".to_string()),
        });
        // The GitLab ban line uses "issue or MR numbers"; after the swap the relaxed
        // MR-worded line is present and neither ban form remains.
        assert!(recipe.system.contains(
            "the ONLY issue references you may make are the final Closes:/Relates: lines"
        ));
        assert!(recipe.system.contains(
            "issue or MR numbers, tickets, milestones, or external links in the description body"
        ));
        assert!(!recipe
            .system
            .contains("NEVER reference issue or MR numbers"));
        assert!(recipe.system.contains("## Related issues"));
    }

    #[test]
    fn pr_recipe_candidates_capped_at_eight() {
        let candidate_issues: Vec<IssueCandidate> = (1..=9)
            .map(|n| candidate(n, &format!("Issue {n}"), "OPEN"))
            .collect();
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![],
            candidate_issues,
            jira_candidates: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        // Eight rendered, the ninth dropped by the defensive cap.
        for n in 1..=8 {
            assert!(recipe.system.contains(&format!("- #{n} — Issue {n}")));
        }
        assert!(!recipe.system.contains("- #9 — Issue 9"));
    }

    #[test]
    fn render_issue_line_forms() {
        assert_eq!(
            render_issue_line(123, "Fix crash", "OPEN"),
            "- #123 — Fix crash"
        );
        assert_eq!(render_issue_line(7, "", "CLOSED"), "- #7 (closed)");
        assert_eq!(render_issue_line(7, "   ", "CLOSED"), "- #7 (closed)");
        assert_eq!(
            render_issue_line(8, "Done", "CLOSED"),
            "- #8 (closed) — Done"
        );
        // Case-insensitive closed check.
        assert_eq!(render_issue_line(9, "x", "closed"), "- #9 (closed) — x");
        // 140-char title cap.
        let long: String = "a".repeat(200);
        let line = render_issue_line(1, &long, "OPEN");
        let title = line.trim_start_matches("- #1 — ");
        assert_eq!(title.chars().count(), 140);
    }

    // ---- Jira candidates (mention-only Related-issues variant) --------------

    fn jira_candidate(key: &str, summary: &str, status_category: &str) -> JiraCandidate {
        JiraCandidate {
            key: key.to_string(),
            summary: summary.to_string(),
            status_category: status_category.to_string(),
        }
    }

    /// The Bitbucket (abbrev "PR") relaxed-ban line for the Jira variant.
    const JIRA_RELAXED_LINE: &str = "- Do not put issue or PR numbers, tickets, milestones, or external links in the description body — the ONLY ticket references you may make are the final Relates: line defined in the \"Related issues\" section, chosen from its list. Any other reference is fabricated — leave it out.";

    #[test]
    fn extract_jira_keys_case_table() {
        // Underscore adjacency allowed; letter/digit prefix rejected.
        assert_eq!(extract_jira_keys("feature_MYT-5", "MYT"), vec!["MYT-5"]);
        // Case-insensitive key, canonical upper-case output.
        assert_eq!(extract_jira_keys("feat/myt-2-fix", "MYT"), vec!["MYT-2"]);
        // Letter prefix → no match.
        assert_eq!(extract_jira_keys("XMYT-1", "MYT"), Vec::<String>::new());
        // Trailing letter → no match.
        assert_eq!(extract_jira_keys("MYT-12a", "MYT"), Vec::<String>::new());
        // dot+digit → no match.
        assert_eq!(extract_jira_keys("MYT-1.2", "MYT"), Vec::<String>::new());
        // Sentence-ending period still matches.
        assert_eq!(extract_jira_keys("fixes MYT-1.", "MYT"), vec!["MYT-1"]);
        // Greedy digits (no MYT-1 from MYT-12).
        assert_eq!(extract_jira_keys("MYT-12", "MYT"), vec!["MYT-12"]);
        // Digit prefix rejected (`9MYT-1`).
        assert_eq!(extract_jira_keys("9MYT-1", "MYT"), Vec::<String>::new());
    }

    #[test]
    fn extract_jira_keys_dedupes_and_is_case_insensitive() {
        // `myt-2` and `MYT-2` dedupe to one canonical entry, first-occurrence order.
        assert_eq!(
            extract_jira_keys("myt-2 and MYT-2 and MYT-3", "MYT"),
            vec!["MYT-2", "MYT-3"]
        );
        // Lowercased project key argument still matches.
        assert_eq!(extract_jira_keys("MYT-9", "myt"), vec!["MYT-9"]);
    }

    #[test]
    fn extract_jira_keys_empty_inputs() {
        assert_eq!(extract_jira_keys("", "MYT"), Vec::<String>::new());
        assert_eq!(extract_jira_keys("MYT-1", ""), Vec::<String>::new());
    }

    #[test]
    fn render_jira_line_forms() {
        assert_eq!(
            render_jira_line("MYT-1", "Fix login", "new"),
            "- MYT-1 — Fix login"
        );
        // Done marker (case-insensitive).
        assert_eq!(
            render_jira_line("MYT-2", "Ship it", "done"),
            "- MYT-2 (done) — Ship it"
        );
        assert_eq!(render_jira_line("MYT-3", "x", "DONE"), "- MYT-3 (done) — x");
        // Bare key when the summary is empty (no dangling ` — `).
        assert_eq!(render_jira_line("MYT-4", "", "new"), "- MYT-4");
        assert_eq!(render_jira_line("MYT-5", "   ", "done"), "- MYT-5 (done)");
        // 140-char summary cap.
        let long: String = "a".repeat(200);
        let line = render_jira_line("MYT-6", &long, "new");
        let summary = line.trim_start_matches("- MYT-6 — ");
        assert_eq!(summary.chars().count(), 140);
    }

    #[test]
    fn pr_recipe_jira_candidates_render_relates_only_variant() {
        // Bitbucket repo, no native candidates, Jira candidates present → the
        // mention-only `Relates:` variant renders (no `Closes:` example).
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 0, false)],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "feature/MYT-123-fix".to_string(),
            available_labels: vec![],
            candidate_issues: vec![],
            jira_candidates: vec![
                jira_candidate("MYT-1", "Fix login", "new"),
                jira_candidate("MYT-2", "Ship it", "done"),
            ],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("bitbucket".to_string()),
        });
        // Relaxed Jira ban present; the native ban absent.
        assert!(recipe.system.contains(JIRA_RELAXED_LINE));
        assert!(!recipe.system.contains(BAN_LINE));
        // Section renders the Jira bullets (done marker on MYT-2).
        assert!(recipe.system.contains("## Related issues"));
        assert!(recipe.system.contains("- MYT-1 — Fix login"));
        assert!(recipe.system.contains("- MYT-2 (done) — Ship it"));
        // The `Relates:` example is present; NO `Closes:` example anywhere.
        assert!(recipe.system.contains("Relates: MYT-123, MYT-456"));
        assert!(!recipe.system.contains("Closes: 123"));
        assert!(recipe
            .system
            .contains("Never use a Closes line for these — Jira tickets are not closed"));
        // Closing sentence for the Relates-only variant.
        assert!(recipe
            .prompt
            .contains("if any of the listed related issues qualify, end with the `Relates:` line as instructed."));
        // Note tail swapped to the ticket-variant.
        assert!(recipe.note.contains(
            "with no code fences; ticket references may appear ONLY as the final Relates: line drawn from the Related issues section."
        ));
        assert!(!recipe.note.contains("no issue/PR references"));
    }

    #[test]
    fn pr_recipe_native_candidates_win_over_jira() {
        // Both lists constructed non-empty (impossible in production, guarded here):
        // native candidates win, no Jira section, Jira ban line absent.
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: "diff --git a/x.rs b/x.rs\n+a\n".to_string(),
            diff_truncated: false,
            files: vec![file("x.rs", 1, 0, false)],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![],
            candidate_issues: vec![candidate(123, "Native issue", "OPEN")],
            jira_candidates: vec![jira_candidate("MYT-1", "Jira issue", "new")],
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("github".to_string()),
        });
        // Native relaxed line, native bullet; no Jira bullet or Relates-only copy.
        assert!(recipe.system.contains(RELAXED_LINE));
        assert!(recipe.system.contains("- #123 — Native issue"));
        assert!(!recipe.system.contains("- MYT-1"));
        assert!(!recipe.system.contains(JIRA_RELAXED_LINE));
        assert!(!recipe.system.contains("Jira tickets are not closed"));
        // Native Closes:/Relates: example is what renders.
        assert!(recipe.system.contains("Closes: 123, 456"));
    }

    #[test]
    fn pr_recipe_jira_candidates_capped_at_eight() {
        let jira_candidates: Vec<JiraCandidate> = (1..=9)
            .map(|n| jira_candidate(&format!("MYT-{n}"), &format!("Issue {n}"), "new"))
            .collect();
        let recipe = assemble_pr_recipe(PrPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            excluded_files: 0,
            unreadable: 0,
            commit_subjects: vec![],
            base_branch: "main".to_string(),
            head_branch: "topic".to_string(),
            available_labels: vec![],
            candidate_issues: vec![],
            jira_candidates,
            repo_instructions: None,
            global_instructions: String::new(),
            provider: Some("bitbucket".to_string()),
        });
        for n in 1..=8 {
            assert!(recipe.system.contains(&format!("- MYT-{n} — Issue {n}")));
        }
        assert!(!recipe.system.contains("- MYT-9 — Issue 9"));
    }

    // ---- extract_issue_numbers (mirror of extract.ts) ----------------------

    #[test]
    fn extract_issue_numbers_case_table() {
        assert_eq!(extract_issue_numbers("fix/123-crash"), vec![123]);
        assert_eq!(extract_issue_numbers("#45"), vec![45]);
        assert_eq!(extract_issue_numbers("123-fix"), vec![123]);
        assert_eq!(extract_issue_numbers("&#39;"), Vec::<u64>::new());
        assert_eq!(extract_issue_numbers("issue-7"), vec![7]);
        assert_eq!(extract_issue_numbers("gh-7"), vec![7]);
        assert_eq!(extract_issue_numbers("GH-7"), vec![7]);
        assert_eq!(extract_issue_numbers("v2-123"), Vec::<u64>::new());
        // `#` preceded by a letter/digit does not match.
        assert_eq!(extract_issue_numbers("abc#12"), Vec::<u64>::new());
        assert_eq!(extract_issue_numbers("9#12"), Vec::<u64>::new());
        // 0 and out-of-range dropped.
        assert_eq!(extract_issue_numbers("#0"), Vec::<u64>::new());
        assert_eq!(extract_issue_numbers("#1000000000"), Vec::<u64>::new());
        assert_eq!(extract_issue_numbers("#999999999"), vec![999_999_999]);
    }

    #[test]
    fn extract_issue_numbers_dedupes_first_occurrence_order() {
        // Same number twice → kept once (first occurrence).
        assert_eq!(extract_issue_numbers("#12 #12"), vec![12]);
        // Patterns applied in order 1→2→3 over the full text: pattern 1 (`#45`),
        // then pattern 2 (`123-`), then pattern 3 (`issue-7`).
        assert_eq!(
            extract_issue_numbers("fix/123-thing #45 issue-7"),
            vec![45, 123, 7]
        );
        // A number reachable by BOTH pattern 1 (`#5`) and pattern 2 (`5-` at string
        // start) is emitted once — during the pattern-1 pass, which runs first —
        // even though the pattern-2 hit appears earlier in the text.
        assert_eq!(extract_issue_numbers("5-x #5"), vec![5]);
    }

    // ---- budget_diff (mirror of truncate.ts budgetDiff) --------------------

    /// Build a `diff --git` file section for `path` with `body_len` bytes of body
    /// (a single long `+`-line), so tests can size sections precisely.
    fn section(path: &str, body_len: usize) -> String {
        let body = "x".repeat(body_len);
        format!("diff --git a/{path} b/{path}\n@@ -0,0 +1 @@\n+{body}\n")
    }

    #[test]
    fn budget_diff_passes_through_under_budget_byte_identical() {
        // A diff comfortably under DIFF_CHAR_BUDGET is returned unchanged and not
        // marked truncated (the two paths are byte-identical below the budget).
        let diff = format!("{}{}", section("a.rs", 100), section("b.rs", 100));
        assert!(diff.len() <= DIFF_CHAR_BUDGET);
        let out = budget_diff(&diff);
        assert_eq!(out.text, diff);
        assert!(!out.truncated);
    }

    #[test]
    fn budget_diff_drops_lockfile_section_above_budget() {
        // Over budget: the lockfile section is dropped first (LOW_VALUE_PATH),
        // the real code section survives. Sized so dropping the lockfile alone
        // brings the rest under budget (so the code file isn't itself capped).
        let lock = section("pnpm-lock.yaml", 70_000);
        let code = section("src/app.rs", 40_000);
        let diff = format!("{code}{lock}");
        assert!(diff.len() > DIFF_CHAR_BUDGET);
        let out = budget_diff(&diff);
        assert!(out.truncated);
        // Lockfile gone entirely; code file kept in full.
        assert!(!out.text.contains("pnpm-lock.yaml"));
        assert!(out.text.contains("diff --git a/src/app.rs b/src/app.rs"));
        // The 40KB code body survived un-capped (its section stayed under budget).
        assert!(out.text.contains(&"x".repeat(40_000)));
    }

    #[test]
    fn budget_diff_caps_oversized_file_section_at_per_file_cap() {
        // Two big non-lockfile sections push the total over budget even after the
        // (no-op) lockfile drop, so each oversized section is capped at PER_FILE_CAP
        // with the "[... rest of <path> truncated]" marker.
        let a = section("src/a.rs", 60_000);
        let b = section("src/b.rs", 60_000);
        let diff = format!("{a}{b}");
        assert!(diff.len() > DIFF_CHAR_BUDGET);
        let out = budget_diff(&diff);
        assert!(out.truncated);
        // Each surviving section carries the per-file cap marker...
        assert!(out.text.contains("[... rest of src/a.rs truncated]"));
        // ...and neither retains its full 60KB body (capped to ~PER_FILE_CAP).
        assert!(!out.text.contains(&"x".repeat(60_000)));
        // The kept body of the first section is bounded by the cap + marker, not
        // the original 60KB (a loose upper bound proving the cap fired).
        assert!(out.text.len() < 20_000);
    }

    #[test]
    fn is_low_value_path_matches_truncate_ts_set() {
        // Lockfiles (basename-anchored).
        for p in [
            "pnpm-lock.yaml",
            "sub/dir/Cargo.lock",
            "package-lock.json",
            "yarn.lock",
            "bun.lock",
            "bun.lockb",
            "composer.lock",
            "Gemfile.lock",
            "go.sum",
        ] {
            assert!(is_low_value_path(p), "expected low-value: {p}");
        }
        // Extension branches (suffix-anchored, anywhere in the path).
        for p in [
            "a/b.min.js",
            "x.min.css",
            "out/bundle.map",
            "t/__snap__.snap",
        ] {
            assert!(is_low_value_path(p), "expected low-value: {p}");
        }
        // Real code is NOT low-value (incl. a file merely NAMED like a lockfile part).
        for p in ["src/app.rs", "Cargo.toml", "lock.rs", "yarn.lockfile.md"] {
            assert!(!is_low_value_path(p), "expected NOT low-value: {p}");
        }
    }

    // ---- branch-name committed-work fallback helpers ------------------------

    async fn git(repo: &str, args: &[&str]) -> String {
        crate::git::runner::run_git_raw(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    /// The scoped subjects log returns `base..HEAD` newest-first, and an empty list
    /// when HEAD adds nothing over the base (never an error).
    #[tokio::test]
    async fn branch_commit_subjects_are_newest_first() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-subjects-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();

        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        std::fs::write(repo.join("a.txt"), "seed\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "seed"]).await;
        let base_sha = git(&repo_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();

        // Nothing on top of the base yet.
        assert!(
            branch_commit_subjects(&repo_s, &base_sha).await.is_empty(),
            "an empty range yields an empty list, not an error"
        );

        for (n, msg) in [("1", "feat: first"), ("2", "fix: second")] {
            std::fs::write(repo.join(format!("f{n}.txt")), "x\n").unwrap();
            git(&repo_s, &["add", "-A"]).await;
            git(&repo_s, &["commit", "-qm", msg]).await;
        }
        assert_eq!(
            branch_commit_subjects(&repo_s, &base_sha).await,
            vec!["fix: second".to_string(), "feat: first".to_string()],
            "git log order — newest first"
        );
    }

    /// Untracked file NAMES are a disclosure of their own: an ignored one is dropped
    /// from the recipe's file list and counted in the hidden-files note instead.
    #[tokio::test]
    async fn branch_untracked_paths_drop_ai_ignored_names() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-untracked-ignore-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;

        let untracked = vec![b"secrets/customer-list.md".to_vec(), b"src/app.rs".to_vec()];
        let filtered = filter_untracked_by_ai_ignore(&repo_s, untracked, &["secrets/".to_string()])
            .await
            .expect("filter untracked");
        assert_eq!(filtered.paths, vec!["src/app.rs".to_string()]);
        assert_eq!(filtered.excluded, 1);
        assert_eq!(
            filtered.unreadable, 0,
            "a pattern match is not an unreadable name"
        );

        let recipe = assemble_branch_recipe(BranchPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            untracked_paths: filtered.paths,
            excluded_files: filtered.excluded,
            unreadable: filtered.unreadable,
            recent_branches: vec![],
            commit_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(recipe.prompt.contains("src/app.rs (new file)"));
        assert!(
            !recipe.prompt.contains("customer-list"),
            "an ignored untracked name must never reach the prompt"
        );
        assert!(recipe
            .prompt
            .contains("[1 additional changed file(s) hidden by the user's AI ignore rules]"));
    }

    /// A name that is not valid UTF-8 (reachable on Linux/macOS, not creatable on
    /// Windows, so it's fed in as bytes here) has no text spelling the app can vouch
    /// for, and is hidden on that basis alone: no pattern is configured here, and it is
    /// still dropped and counted — and the note the recipe renders from that output
    /// cites only the unreadable cause.
    #[tokio::test]
    async fn untracked_names_that_lost_bytes_are_hidden() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-untracked-lossy-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;

        // A lone `0xFF` is invalid UTF-8, so this name has no `String` spelling at all.
        let paths = vec![b"ok.rs".to_vec(), b"sec\xFFret.md".to_vec()];
        let filtered = filter_untracked_by_ai_ignore(&repo_s, paths, &[])
            .await
            .expect("filter untracked");
        assert_eq!(filtered.paths, vec!["ok.rs".to_string()]);
        assert_eq!(filtered.excluded, 1);
        // Counted apart from the pattern hits, so no message can blame the (empty)
        // pattern list for it.
        assert_eq!(filtered.unreadable, 1);

        // Both counts come from the real filter here, so the note form is pinned
        // end-to-end, not just from hand-fed counters (the twin above does the same
        // for the pattern cause).
        let recipe = assemble_branch_recipe(BranchPieces {
            diff_text: String::new(),
            diff_truncated: false,
            files: vec![],
            untracked_paths: filtered.paths,
            excluded_files: filtered.excluded,
            unreadable: filtered.unreadable,
            recent_branches: vec![],
            commit_subjects: vec![],
            repo_instructions: None,
            global_instructions: String::new(),
        });
        assert!(
            recipe
                .prompt
                .contains("[1 file(s) left out because their names aren't readable text]"),
            "prompt:\n{}",
            recipe.prompt
        );
        assert!(
            !recipe
                .prompt
                .contains("hidden by the user's AI ignore rules"),
            "no pattern hid anything here:\n{}",
            recipe.prompt
        );
    }

    /// A REAL U+FFFD in an untracked name is an ordinary character: the name spells
    /// exactly what the user typed, so an unmatching pattern list leaves it visible
    /// rather than counting it as a name nobody can read.
    #[tokio::test]
    async fn untracked_names_holding_a_real_replacement_character_are_kept() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-untracked-realfffd-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;

        let paths = vec![b"ok.rs".to_vec(), "x\u{FFFD}y.md".as_bytes().to_vec()];
        let filtered = filter_untracked_by_ai_ignore(&repo_s, paths, &["*.nomatch".to_string()])
            .await
            .expect("filter untracked");
        assert_eq!(
            filtered.paths,
            vec!["ok.rs".to_string(), "x\u{FFFD}y.md".to_string()]
        );
        assert_eq!(filtered.excluded, 0);
        assert_eq!(filtered.unreadable, 0);
    }

    /// A hidden name is attributed to the reason that actually hid it. An
    /// undecodable name a PATTERN matched is a pattern hit; only an undecodable one
    /// no rule reached is unreadable — reversed, the recipe's note points the user
    /// at a rule list that never decided anything.
    #[tokio::test]
    async fn an_undecodable_name_a_pattern_matched_counts_as_a_pattern_hit() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-untracked-attribution-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;

        // Driven straight through the filter: no filesystem can carry these names
        // under Windows git, and the engine matches path bytes that need not exist.
        let matched = b"caf\xE9.env".to_vec();
        let unmatched = b"caf\xE9.md".to_vec();
        let filtered = filter_untracked_by_ai_ignore(
            &repo_s,
            vec![b"ok.rs".to_vec(), matched, unmatched],
            &["*.env".to_string()],
        )
        .await
        .expect("filter untracked");

        assert_eq!(filtered.paths, vec!["ok.rs".to_string()]);
        assert_eq!(filtered.excluded, 2, "both undecodable names are withheld");
        assert_eq!(
            filtered.unreadable, 1,
            "only the one no pattern reached is blamed on its spelling"
        );
    }

    /// `-z` keeps the listed names byte-exact: a name with a space stays whole, and a
    /// non-ASCII one arrives raw rather than C-quoted (`"caf\303\251.txt"`), which is
    /// what makes it comparable to the AI-ignore rules at all. The other quoted shapes
    /// — a trailing space, an embedded quote or backslash — can't be fixtured on
    /// Windows, which rejects those filenames outright.
    #[tokio::test]
    async fn untracked_files_reads_names_verbatim() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-untracked-names-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(repo.join("sub dir")).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;

        std::fs::write(repo.join("plain.rs"), "x\n").unwrap();
        std::fs::write(repo.join("sub dir").join("a b.md"), "x\n").unwrap();
        std::fs::write(repo.join("café.txt"), "x\n").unwrap();

        let mcp = crate::mcp_server::GitDesktopMcp::with_options(
            repo_s.clone(),
            false,
            false,
            false,
            false,
        );
        let mut names = mcp.untracked_files().await.expect("list untracked");
        names.sort();
        assert_eq!(
            names,
            vec![
                "café.txt".as_bytes().to_vec(),
                b"plain.rs".to_vec(),
                b"sub dir/a b.md".to_vec(),
            ]
        );
    }

    /// A `--repo` BELOW the working-tree root still lists the whole tree, with
    /// ROOT-relative names — so the user's anchored rules match and nothing
    /// outside the subdirectory silently disappears.
    ///
    /// Listed from the subdir instead, `ls-files` would print `secret.env` rather
    /// than `services/api/secret.env`: an anchored `/services/api/secret.env` rule
    /// stops matching and the NAME reaches the model, while `root-untracked.txt`
    /// vanishes from the recipe entirely.
    #[tokio::test]
    async fn untracked_files_lists_from_the_toplevel_for_a_subdir_repo() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-untracked-subdir-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(repo.join("services").join("api")).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;

        std::fs::write(
            repo.join("services").join("api").join("secret.env"),
            "TOKEN=x\n",
        )
        .unwrap();
        std::fs::write(repo.join("root-untracked.txt"), "x\n").unwrap();

        let subdir = repo
            .join("services")
            .join("api")
            .to_string_lossy()
            .into_owned();
        let mcp = crate::mcp_server::GitDesktopMcp::with_options(
            subdir.clone(),
            false,
            false,
            false,
            false,
        );
        let mut names = mcp.untracked_files().await.expect("list untracked");
        names.sort();
        assert_eq!(
            names,
            vec![
                b"root-untracked.txt".to_vec(),
                b"services/api/secret.env".to_vec(),
            ],
            "names are root-relative and the whole tree is listed"
        );

        // …which is what lets the user's anchored rule actually hide it.
        let filtered = filter_untracked_by_ai_ignore(
            &subdir,
            names,
            &["/services/api/secret.env".to_string()],
        )
        .await
        .expect("filter untracked");
        assert_eq!(filtered.paths, vec!["root-untracked.txt".to_string()]);
        assert_eq!(filtered.excluded, 1);
        assert_eq!(filtered.unreadable, 0);
    }

    /// The repo's COMMITTED aiignore is found from the toplevel, so a `--repo`
    /// bound to a subdirectory still honors the team's rules.
    ///
    /// `read_repo_ai_ignore` joins `.gitdesktop/aiignore` under the path it is
    /// given, and its NotFound arm returns an empty list — so from a subdirectory
    /// the whole committed rule set silently vanished while the global patterns
    /// kept working, which is what made the gap quiet. Driven through the real
    /// `ai_ignore_patterns` → `filtered_diff` composition the recipes use.
    #[tokio::test]
    async fn repo_aiignore_is_read_from_the_toplevel_for_a_subdir_repo() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-subdir-aiignore-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(repo.join("services").join("api")).unwrap();
        std::fs::create_dir_all(repo.join(".gitdesktop")).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;

        // The TEAM's rule, COMMITTED at the repo root so it is not itself part of
        // the staged diff under test.
        std::fs::write(repo.join(".gitdesktop").join("aiignore"), "*.env\n").unwrap();
        git(&repo_s, &["add", "-A", "-f"]).await;
        git(&repo_s, &["commit", "-qm", "add team aiignore"]).await;

        std::fs::write(
            repo.join("services").join("api").join("x.env"),
            "TOKEN=SECRET_MARKER\n",
        )
        .unwrap();
        std::fs::write(
            repo.join("services").join("api").join("app.js"),
            "// APP_MARKER\n",
        )
        .unwrap();
        git(&repo_s, &["add", "-A", "-f"]).await;

        let subdir = repo
            .join("services")
            .join("api")
            .to_string_lossy()
            .into_owned();
        // No global patterns: the repo file is the ONLY source, so a dropped read
        // shows up as a leak rather than being masked.
        let settings = crate::app_store::AiGenSettings::default();

        for (label, path) in [("subdirectory", &subdir), ("toplevel", &repo_s)] {
            let mcp = crate::mcp_server::GitDesktopMcp::with_options(
                path.clone(),
                false,
                false,
                false,
                false,
            );
            let exclude = mcp
                .ai_ignore_patterns(&settings)
                .await
                .expect("assemble exclude list");
            assert_eq!(exclude, vec!["*.env".to_string()], "{label}: exclude list");

            let filtered = crate::git::ai_ignore::filtered_diff(
                path,
                &["diff", "--cached", "--no-color"],
                &["diff", "--cached", "--numstat", "-z"],
                &exclude,
                true,
            )
            .await
            .expect("filtered diff");
            assert_eq!(
                filtered
                    .files
                    .iter()
                    .map(|f| f.path.as_str())
                    .collect::<Vec<_>>(),
                ["services/api/app.js"],
                "{label}: file list"
            );
            assert_eq!(filtered.excluded_files, 1, "{label}: disclosure");
            assert!(
                !filtered.text.contains("SECRET_MARKER"),
                "{label}: the committed rule must keep this content out"
            );
            assert!(filtered.text.contains("APP_MARKER"), "{label}: survivor");
        }
    }

    /// The repo's committed instructions are found from the toplevel, so a
    /// `--repo` bound to a subdirectory still steers every recipe with them.
    ///
    /// Same quiet shape as the aiignore read: a fixed relative join plus a
    /// NotFound arm that answers `None`, so from a subdirectory the repo's rules
    /// simply stopped applying. Asserted at `repo_instructions`, the one seam all
    /// three recipes now share, rather than through a full prompt render.
    #[tokio::test]
    async fn repo_instructions_are_read_from_the_toplevel_for_a_subdir_repo() {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-subdir-instructions-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(repo.join("services").join("api")).unwrap();
        std::fs::create_dir_all(repo.join(".gitdesktop")).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;
        std::fs::write(
            repo.join(".gitdesktop").join("instructions.md"),
            "Always mention the ticket id.\n",
        )
        .unwrap();

        let subdir = repo
            .join("services")
            .join("api")
            .to_string_lossy()
            .into_owned();
        for (label, path) in [("subdirectory", &subdir), ("toplevel", &repo_s)] {
            let mcp = crate::mcp_server::GitDesktopMcp::with_options(
                path.clone(),
                false,
                false,
                false,
                false,
            );
            assert_eq!(
                mcp.repo_instructions().await.expect("read instructions"),
                Some("Always mention the ticket id.".to_string()),
                "{label}: the repo's committed instructions"
            );
        }
    }

    /// The store override is process-wide, so every test that drives a recipe takes this
    /// lock and installs an override through the guard below: without one a test build has
    /// no store folder, and the recipes refuse. Poisoning is ignored — the guarded state is
    /// one override slot, not invariant data.
    static SETTINGS_STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn settings_lock() -> std::sync::MutexGuard<'static, ()> {
        SETTINGS_STORE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Points the settings reader at `dir` for as long as it's held and restores the
    /// prior override on drop — panics included, so a failing test can't leave one
    /// standing for whichever test is next through the lock. In-process, never process
    /// env: `setenv` racing the other tests' env reads is unsound, not just flaky.
    struct SettingsDirOverride(Option<std::path::PathBuf>);

    impl SettingsDirOverride {
        fn set(dir: &std::path::Path) -> Self {
            Self(crate::app_store::swap_test_store_dir(Some(
                dir.to_path_buf(),
            )))
        }
    }

    impl Drop for SettingsDirOverride {
        fn drop(&mut self) {
            crate::app_store::swap_test_store_dir(self.0.take());
        }
    }

    /// The restore is what keeps a failing store test from deciding the next one, so it
    /// has to survive an unwind — the `boom` panic in this test's output is expected.
    #[test]
    fn settings_dir_override_restores_after_a_panic() {
        let _guard = settings_lock();
        let before = crate::app_store::test_store_dir();
        let dir = std::env::temp_dir();

        let result = std::panic::catch_unwind(|| {
            let _override = SettingsDirOverride::set(&dir);
            assert!(crate::app_store::test_store_dir().is_some());
            panic!("boom");
        });

        assert!(result.is_err(), "the probe must actually panic");
        assert_eq!(
            crate::app_store::test_store_dir(),
            before,
            "the override must not outlive the test that set it"
        );
    }

    /// A repo whose only in-progress changes are two untracked files, one of them
    /// covered by the repo's own `.gitdesktop/aiignore`. Returns the temp dir (kept
    /// alive by the caller) and the repo path.
    async fn branch_ignore_fixture() -> (tempfile::TempDir, String) {
        let base_dir = tempfile::Builder::new()
            .prefix("gd-branch-untracked-recipe-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base_dir.path().join("repo");
        std::fs::create_dir_all(repo.join(".gitdesktop")).unwrap();
        std::fs::create_dir_all(repo.join("secrets")).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        // The ignore file is committed with the seed, so the only untracked names are
        // the two below and the hidden count is exact.
        std::fs::write(repo.join(".gitdesktop").join("aiignore"), "secrets/\n").unwrap();
        std::fs::write(repo.join("seed"), "seed\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "seed"]).await;

        std::fs::write(repo.join("secrets").join("customer-list.md"), "x\n").unwrap();
        std::fs::write(repo.join("new-feature.rs"), "x\n").unwrap();
        (base_dir, repo_s)
    }

    /// The branch recipe counts ignored UNTRACKED names in its hidden-files note: the
    /// fold has to happen before the note is assembled, or an ignored new file goes
    /// undisclosed. Exact counts hold because the store folder has no settings file, so the
    /// repo's own ignore file is the whole pattern set.
    // Held across awaits deliberately — the guard IS the serialization (see SETTINGS_STORE_LOCK).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn branch_recipe_counts_ignored_untracked_names() {
        let _guard = settings_lock();
        let (tmp, repo_s) = branch_ignore_fixture().await;
        let _override = SettingsDirOverride::set(tmp.path());

        let mcp = GitDesktopMcp::with_options(repo_s, false, false, false, false);
        let recipe = mcp.build_branch_recipe().await.expect("assemble recipe");

        assert!(recipe.prompt.contains("new-feature.rs (new file)"));
        assert!(
            !recipe.prompt.contains("customer-list"),
            "an ignored untracked name must never reach the prompt"
        );
        assert!(
            recipe
                .prompt
                .contains("[1 additional changed file(s) hidden by the user's AI ignore rules]"),
            "exactly one hidden file, folded in before the note was assembled:\n{}",
            recipe.prompt
        );
    }

    /// The store IS consulted when one is resolvable — pinned through the override arm
    /// with a pattern a user could really hold (`*` hides everything, so the recipe
    /// must refuse and say why).
    // Held across awaits deliberately — the guard IS the serialization (see SETTINGS_STORE_LOCK).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn branch_recipe_reads_the_resolved_settings_store() {
        let _guard = settings_lock();
        let (tmp, repo_s) = branch_ignore_fixture().await;
        let store_dir = tmp.path().join("store");
        std::fs::create_dir_all(&store_dir).unwrap();
        std::fs::write(
            store_dir.join("settings.json"),
            r#"{"settings":{"aiIgnorePatterns":"*"}}"#,
        )
        .unwrap();

        let _override = SettingsDirOverride::set(&store_dir);
        let mcp = GitDesktopMcp::with_options(repo_s, false, false, false, false);
        let err = mcp
            .build_branch_recipe()
            .await
            .expect_err("every change is ignored — nothing to name");
        assert!(
            err.message.contains("match the AI ignore patterns"),
            "message: {}",
            err.message
        );
    }

    /// Settings that can't be known stop all three recipes: going on without the ignore
    /// patterns would show AI the files the user excluded.
    // Held across awaits deliberately — the guard IS the serialization (see SETTINGS_STORE_LOCK).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn every_recipe_refuses_settings_it_cannot_know() {
        const MARKER: &str = "marker-in-a-header";
        let _guard = settings_lock();
        let tmp = tempfile::Builder::new()
            .prefix("gd-recipe-settings-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = tmp.path().join("repo");
        let store_dir = tmp.path().join("store");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&store_dir).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        git(&repo_s, &["symbolic-ref", "HEAD", "refs/heads/main"]).await;
        git(&repo_s, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
        git(&repo_s, &["switch", "-q", "-c", "feature"]).await;
        std::fs::write(repo.join("done.txt"), "done\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "branch work"]).await;
        std::fs::write(repo.join("staged.txt"), "staged\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;

        let mcp = GitDesktopMcp::with_options(repo_s, false, false, false, false);
        let answers = || async {
            let range = PrRecipeArgs {
                base: Some("main".into()),
                head: Some("feature".into()),
            };
            [
                mcp.build_commit_recipe().await,
                mcp.build_pr_recipe(range).await,
                mcp.build_branch_recipe().await,
            ]
            .map(|answer| answer.map(drop).map_err(|e| e.message.to_string()))
        };
        let unreadable = || {
            Err(
                "GitDesktop couldn't read your settings, so it doesn't know which files to keep \
                 from AI. Nothing was generated. Try again."
                    .to_owned(),
            )
        };
        assert_eq!(
            answers().await,
            [unreadable(), unreadable(), unreadable()],
            "no store folder"
        );
        let _override = SettingsDirOverride::set(&store_dir);
        let store = store_dir.join("settings.json");
        assert_eq!(answers().await, [Ok(()), Ok(()), Ok(())], "no file");
        std::fs::write(&store, r#"{"settings":{"aiIgnorePatterns":"*.lock"}}"#).unwrap();
        assert_eq!(answers().await, [Ok(()), Ok(()), Ok(())], "a whole file");
        std::fs::remove_file(&store).unwrap();
        let kept = store_dir.join("settings.json.damaged");
        std::fs::write(&kept, MARKER).unwrap();
        let reset = || {
            Err(
                "Your GitDesktop settings were reset, so GitDesktop doesn't know which files to \
                 keep from AI. Nothing was generated. Check your settings in GitDesktop first."
                    .to_owned(),
            )
        };
        assert_eq!(answers().await, [reset(), reset(), reset()], "a kept file");
        std::fs::remove_file(&kept).unwrap();

        let damaged = "Your GitDesktop settings file is empty or damaged, so GitDesktop doesn't \
                       know which files to keep from AI. Nothing was generated. Open GitDesktop \
                       and check your settings first.";
        let cut_off = format!(r#"{{"settings":{{"mcpServers":[{{"value":"{MARKER}"#);
        let array = format!(r#"{{"settings":{{"aiIgnorePatterns":["{MARKER}"]}}}}"#);
        let marked = r#"{"settings":{"aiIgnorePatterns":"*.lock"},"unchecked":true}"#;
        for (bytes, sentence) in [
            (cut_off.as_str(), damaged),
            ("", damaged),
            (
                marked,
                "Your GitDesktop settings were reset, so GitDesktop doesn't know which files to \
                 keep from AI. Nothing was generated. Check your settings in GitDesktop first.",
            ),
            (
                array.as_str(),
                "The AI ignore patterns in your GitDesktop settings can't be read, so GitDesktop \
                 doesn't know which files to keep from AI. Nothing was generated. Set them again \
                 in GitDesktop's settings first.",
            ),
        ] {
            std::fs::write(&store, bytes).unwrap();
            assert!(!sentence.contains(MARKER));
            let refused = || Err(sentence.to_owned());
            assert_eq!(answers().await, [refused(), refused(), refused()]);
        }
        std::fs::remove_file(&store).unwrap();
        std::fs::create_dir(&store).unwrap();
        assert_eq!(answers().await, [unreadable(), unreadable(), unreadable()]);
    }

    /// Preference order: the remote-tracking `origin/<default>` wins when it exists,
    /// the local `<default>` is the fallback, and neither ⇒ `None` (no fallback base).
    #[tokio::test]
    async fn committed_base_ref_prefers_remote_tracking() {
        let base = tempfile::Builder::new()
            .prefix("gd-basref-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();

        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        // Pin the branch name regardless of the host's init.defaultBranch.
        git(&repo_s, &["symbolic-ref", "HEAD", "refs/heads/main"]).await;
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "seed"]).await;

        let base = |rev: &str, label: &str| {
            Some(CommittedBase {
                rev: rev.to_string(),
                label: label.to_string(),
            })
        };
        assert_eq!(
            committed_base_ref(&repo_s).await,
            base("refs/heads/main", "main"),
            "local default branch is the fallback base when there's no remote twin"
        );

        // Add the remote-tracking twin → it wins (the local one may be stale).
        git(&repo_s, &["update-ref", "refs/remotes/origin/main", "HEAD"]).await;
        assert_eq!(
            committed_base_ref(&repo_s).await,
            base("refs/remotes/origin/main", "origin/main"),
            "the remote-tracking ref is preferred over the local branch"
        );

        // Neither a main/master branch nor an origin ref → no base at all.
        git(&repo_s, &["branch", "-m", "main", "topic"]).await;
        git(&repo_s, &["update-ref", "-d", "refs/remotes/origin/main"]).await;
        assert_eq!(
            committed_base_ref(&repo_s).await,
            None,
            "no resolvable default branch ⇒ no committed-work fallback"
        );
    }

    /// An explicit base and head are branch names too: under same-named tags the
    /// recipe's commit subjects still come from `base..head` between the BRANCHES,
    /// the same range its branch-first diff reads.
    // Held across awaits deliberately — the guard IS the serialization (see SETTINGS_STORE_LOCK).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn pr_recipe_reads_explicit_branches_shadowed_by_tags() {
        let _guard = settings_lock();
        let base = tempfile::Builder::new()
            .prefix("gd-pr-recipe-shadow-test-")
            .tempdir()
            .expect("create temp dir");
        let _override = SettingsDirOverride::set(base.path());
        let repo_s = base.path().to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        git(&repo_s, &["symbolic-ref", "HEAD", "refs/heads/main"]).await;
        git(&repo_s, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
        // Both tags sit on the seed, behind both branches.
        git(&repo_s, &["tag", "main"]).await;
        git(&repo_s, &["tag", "feature"]).await;
        std::fs::write(base.path().join("b.txt"), "b\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "base-only work"]).await;
        git(&repo_s, &["switch", "-q", "-c", "feature"]).await;
        std::fs::write(base.path().join("f.txt"), "f\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "branch-only work"]).await;

        let mcp = GitDesktopMcp::with_options(repo_s, false, false, false, false);
        let recipe = mcp
            .build_pr_recipe(PrRecipeArgs {
                base: Some("main".into()),
                head: Some("feature".into()),
            })
            .await
            .expect("assemble recipe");
        assert_eq!(
            (
                recipe.prompt.contains("branch-only work"),
                recipe.prompt.contains("base-only work"),
            ),
            (true, false),
            "{}",
            recipe.prompt
        );
    }

    /// The PR recipe's default head under a same-named tag: the recipe names the
    /// branch, and the diffs read its full ref — the bare name would diff the TAG.
    /// Detached and unborn HEADs keep the documented refusal.
    #[tokio::test]
    async fn current_branch_names_a_branch_shadowed_by_a_tag() {
        let base = tempfile::Builder::new()
            .prefix("gd-head-shadow-test-")
            .tempdir()
            .expect("create temp dir");
        let repo_s = base.path().to_string_lossy().into_owned();
        let refused =
            |r: Result<(String, String), McpError>| r.expect_err("refused").message.to_string();
        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        let contract = "HEAD is detached or unborn — pass an explicit `head` branch.";
        assert_eq!(refused(current_branch(&repo_s).await), contract);
        git(&repo_s, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
        git(&repo_s, &["tag", "shadowed"]).await;
        git(&repo_s, &["switch", "-q", "-c", "shadowed"]).await;
        std::fs::write(base.path().join("f.txt"), "f\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "branch work"]).await;

        let (name, head_rev) = current_branch(&repo_s).await.unwrap();
        assert_eq!(name, "shadowed");
        assert_eq!(head_rev, "refs/heads/shadowed");
        let diff_files = |compare: String| {
            let repo_s = repo_s.clone();
            async move {
                crate::git::compare::git_branch_diff(repo_s, "HEAD~1".into(), compare, None, None)
                    .await
                    .unwrap()
                    .files
                    .into_iter()
                    .map(|f| f.path)
                    .collect::<Vec<_>>()
            }
        };
        assert_eq!(diff_files(head_rev).await, vec!["f.txt".to_string()]);
        // To git itself the bare name is the tag, which is why the recipe never
        // hands a rev position the name alone.
        assert!(
            git(&repo_s, &["diff", "--name-only", "HEAD~1...shadowed"])
                .await
                .trim()
                .is_empty(),
            "the bare name is the tag"
        );

        git(&repo_s, &["switch", "-q", "--detach"]).await;
        assert_eq!(refused(current_branch(&repo_s).await), contract);
    }

    /// The committed base is a remote-tracking REF, so a tag named like its short form
    /// (`origin/main`, sitting on the branch's tip here) can't stand in for it in the
    /// subjects range or the diff.
    #[tokio::test]
    async fn committed_base_reads_the_tracking_ref_not_a_same_named_tag() {
        let base = tempfile::Builder::new()
            .prefix("gd-basref-tag-shadow-test-")
            .tempdir()
            .expect("create temp dir");
        let repo_s = base.path().to_string_lossy().into_owned();
        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        git(&repo_s, &["symbolic-ref", "HEAD", "refs/heads/main"]).await;
        git(&repo_s, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
        git(&repo_s, &["update-ref", "refs/remotes/origin/main", "HEAD"]).await;
        git(&repo_s, &["switch", "-q", "-c", "feature"]).await;
        std::fs::write(base.path().join("f.txt"), "f\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "branch work"]).await;
        git(&repo_s, &["tag", "origin/main"]).await;

        let base_ref = committed_base_ref(&repo_s).await.expect("a base resolves");
        assert_eq!(base_ref.label, "origin/main");
        assert_eq!(
            branch_commit_subjects(&repo_s, &base_ref.rev).await,
            vec!["branch work".to_string()]
        );
    }

    /// A `clone -o upstream` repo: the only remote-tracking ref lives under
    /// `upstream/`, and the base must follow it rather than the same-named local
    /// branch, which is exactly the copy that goes stale.
    #[tokio::test]
    async fn committed_base_ref_resolves_a_non_origin_remote() {
        let base = tempfile::Builder::new()
            .prefix("gd-basref-upstream-test-")
            .tempdir()
            .expect("create temp dir");
        let repo = base.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();

        git(&repo_s, &["init", "-q"]).await;
        git(&repo_s, &["config", "user.email", "t@t.local"]).await;
        git(&repo_s, &["config", "user.name", "T"]).await;
        // Pin the branch name regardless of the host's init.defaultBranch.
        git(&repo_s, &["symbolic-ref", "HEAD", "refs/heads/main"]).await;
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        git(&repo_s, &["add", "-A"]).await;
        git(&repo_s, &["commit", "-qm", "seed"]).await;

        // No origin at all: one hand-named remote, its tracking ref + HEAD symref (what a
        // `clone -o upstream` writes), and the local branch of the same name.
        git(
            &repo_s,
            &["remote", "add", "upstream", "https://example.invalid/r.git"],
        )
        .await;
        git(
            &repo_s,
            &["update-ref", "refs/remotes/upstream/main", "HEAD"],
        )
        .await;
        git(
            &repo_s,
            &[
                "symbolic-ref",
                "refs/remotes/upstream/HEAD",
                "refs/remotes/upstream/main",
            ],
        )
        .await;

        assert_eq!(
            committed_base_ref(&repo_s).await,
            Some(CommittedBase {
                rev: "refs/remotes/upstream/main".to_string(),
                label: "upstream/main".to_string(),
            }),
            "a non-origin remote's tracking ref wins over the local branch"
        );
    }
}
