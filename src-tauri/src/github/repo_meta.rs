use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::error::{AppError, AppResult};
use crate::github::runner::{
    gh_auth_epoch, gh_host_for_repo, gh_output_ok, run_gh_cached_get_raw_on_host, GhOutput,
};

const REPO_META_TTL: Duration = Duration::from_secs(60);
const REPO_META_CAP: usize = 64;
// The host is the GH_HOST pin. None (no readable origin host, or no stored login
// for it) pins nothing, so every None key reads gh's default host and is safe to
// share across checkouts.
type RepoMetaKey = (Option<String>, String);

struct RepoMetaBody {
    body: String,
    epoch: u64,
    fetched: Instant,
}

#[derive(Default)]
struct RepoMetaCache {
    // Entries and generation share a lock so eviction always beats a late fill.
    entries: HashMap<RepoMetaKey, RepoMetaBody>,
    generation: u64,
}

static REPO_META: OnceLock<Mutex<RepoMetaCache>> = OnceLock::new();

fn cache() -> &'static Mutex<RepoMetaCache> {
    REPO_META.get_or_init(|| Mutex::new(RepoMetaCache::default()))
}

fn memo_key(host: Option<String>, slug: &str) -> RepoMetaKey {
    (host, slug.to_lowercase())
}

fn memo_get(
    entries: &HashMap<RepoMetaKey, RepoMetaBody>,
    key: &RepoMetaKey,
    epoch: u64,
    ttl: Duration,
    now: Instant,
) -> Option<String> {
    entries
        .get(key)
        .filter(|entry| entry.epoch == epoch && now.duration_since(entry.fetched) < ttl)
        .map(|entry| entry.body.clone())
}

fn memo_put(
    cache: &mut RepoMetaCache,
    key: RepoMetaKey,
    body: String,
    pre_epoch: u64,
    pre_generation: u64,
    current_epoch: u64,
    now: Instant,
) {
    if cache.generation != pre_generation || pre_epoch != current_epoch {
        return;
    }
    if !cache.entries.contains_key(&key) && cache.entries.len() >= REPO_META_CAP {
        if let Some(oldest) = cache
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.fetched)
            .map(|(key, _)| key.clone())
        {
            cache.entries.remove(&oldest);
        }
    }
    cache.entries.insert(
        key,
        RepoMetaBody {
            body,
            epoch: pre_epoch,
            fetched: now,
        },
    );
}

fn memo_put_output(
    cache: &mut RepoMetaCache,
    key: RepoMetaKey,
    out: &GhOutput,
    pre_epoch: u64,
    pre_generation: u64,
    current_epoch: u64,
    now: Instant,
) {
    if out.code == 0 {
        memo_put(
            cache,
            key,
            out.stdout_lossy(),
            pre_epoch,
            pre_generation,
            current_epoch,
            now,
        );
    }
}

fn memo_invalidate(cache: &mut RepoMetaCache, slug: Option<&str>) {
    cache.generation += 1;
    match slug {
        Some(slug) => {
            let folded = slug.to_lowercase();
            cache.entries.retain(|(_, key_slug), _| *key_slug != folded);
        }
        None => cache.entries.clear(),
    }
}

pub(crate) fn repo_meta_generation() -> u64 {
    cache().lock().unwrap_or_else(|p| p.into_inner()).generation
}

pub(crate) fn seed_repo_meta(
    host: Option<String>,
    slug: &str,
    body: String,
    pre_fetch_epoch: u64,
    pre_fetch_generation: u64,
) {
    memo_put(
        &mut cache().lock().unwrap_or_else(|p| p.into_inner()),
        memo_key(host, slug),
        body,
        pre_fetch_epoch,
        pre_fetch_generation,
        gh_auth_epoch(),
        Instant::now(),
    );
}

pub(crate) async fn repo_object(
    repo_path: &str,
    slug: &str,
    timeout: Duration,
) -> AppResult<GhOutput> {
    let epoch = gh_auth_epoch();
    let generation = repo_meta_generation();
    let host = gh_host_for_repo(repo_path).await;
    let key = memo_key(host.clone(), slug);
    if let Some(body) = memo_get(
        &cache().lock().unwrap_or_else(|p| p.into_inner()).entries,
        &key,
        gh_auth_epoch(),
        REPO_META_TTL,
        Instant::now(),
    ) {
        return Ok(GhOutput {
            stdout: body.into_bytes(),
            stderr: String::new(),
            code: 0,
        });
    }
    let out = run_gh_cached_get_raw_on_host(
        Some(repo_path),
        host.as_deref(),
        &["api", &format!("repos/{slug}")],
        timeout,
        epoch,
    )
    .await?;
    memo_put_output(
        &mut cache().lock().unwrap_or_else(|p| p.into_inner()),
        key,
        &out,
        epoch,
        generation,
        gh_auth_epoch(),
        Instant::now(),
    );
    Ok(out)
}

pub(crate) async fn repo_object_ok(
    repo_path: &str,
    slug: &str,
    timeout: Duration,
) -> AppResult<GhOutput> {
    gh_output_ok(repo_object(repo_path, slug, timeout).await?)
}

pub(crate) fn invalidate_repo_meta(slug: &str) {
    memo_invalidate(
        &mut cache().lock().unwrap_or_else(|p| p.into_inner()),
        Some(slug),
    );
}

pub(crate) fn invalidate_all_repo_meta() {
    memo_invalidate(&mut cache().lock().unwrap_or_else(|p| p.into_inner()), None);
}

/// `GhNotFound` precedes any request (missing gh or working directory).
/// Every other error, including a timeout, may follow a server write, so it evicts.
/// A pre-spawn Io error may over-evict, which is harmless.
pub(crate) fn write_was_attempted<T>(result: &AppResult<T>) -> bool {
    !matches!(result, Err(AppError::GhNotFound))
}

pub(crate) fn invalidate_repo_meta_after<T>(slug: &str, result: &AppResult<T>) {
    if write_was_attempted(result) {
        invalidate_repo_meta(slug);
    }
}

pub(crate) fn invalidate_all_repo_meta_after<T>(result: &AppResult<T>) {
    if write_was_attempted(result) {
        invalidate_all_repo_meta();
    }
}

pub(crate) fn transfer_destination(value: &str) -> Option<String> {
    let path = if value.contains("://") {
        tauri::Url::parse(value)
            .ok()?
            .path()
            .trim_matches('/')
            .to_string()
    } else {
        value.trim_matches('/').to_string()
    };
    let parts: Vec<&str> = path.split('/').collect();
    let parts = if parts.len() >= 3 && parts[0].contains('.') {
        &parts[1..]
    } else {
        &parts[..]
    };
    let owner = parts.first()?;
    let repo = parts.get(1)?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    let slug = format!("{owner}/{repo}");
    crate::github::valid_github_slug(&slug).then_some(slug)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The body of the first in-code `fn {name}(` that has one, comment text removed: a line
    /// left with only white space is dropped, and one that kept code loses its trailing white
    /// space. A line that starts inside a literal and is led by `//` is dropped too. A header
    /// a `;` ends before any body (a trait or extern declaration) is skipped.
    /// It ends before the in-code `}` matching the body's `{` (`fn_body_open`; before that
    /// close's line when only white space leads it), so a `}` in a string or comment never
    /// cuts it. A brace in the signature, a missing close, code after the close on its line
    /// (a second fn there) and no header with a body each panic, led by the call site that
    /// read the text; `wiring_body_in` names its file instead.
    #[track_caller]
    pub(crate) fn wiring_body(source: &str, name: &str) -> String {
        let file = format!("text read at {}", std::panic::Location::caller());
        wiring_body_in(&file, source, name)
    }

    /// `wiring_body` with its panics led by `file`, the file `source` was read from.
    pub(crate) fn wiring_body_in(file: &str, source: &str, name: &str) -> String {
        use crate::source_scan::{fn_body_open, Lex};
        let source = source.replace("\r\n", "\n");
        let lexed = crate::source_scan::lex_rust(&source).unwrap_or_else(|e| panic!("{file}: {e}"));
        let (code, masked) = (lexed.code_view(), lexed.masked_view());
        let number = |at: usize| code[..at].matches('\n').count() + 1;
        let header = format!("fn {name}(");
        let mut body = None;
        for (at, _) in source.match_indices(&header) {
            if !(at..at + header.len()).all(|k| lexed.class(k) == Lex::Code) {
                continue;
            }
            match fn_body_open(&masked, at + header.len() - 1) {
                Ok(Some(open)) => {
                    body = Some((at, open));
                    break;
                }
                Ok(None) => {}
                Err(why) => panic!("{file}: `{header}` on line {}: {why}", number(at)),
            }
        }
        let (start, open) =
            body.unwrap_or_else(|| panic!("{file}: no `{header}` with a body in code"));
        let close = lexed
            .matching_close(open)
            .unwrap_or_else(|| panic!("{file}: `{header}` has no matching close"));
        let line_start = code[..close].rfind('\n').map_or(0, |n| n + 1);
        let line_end = code[close..].find('\n').map_or(code.len(), |n| close + n);
        if !code[close + 1..line_end].trim().is_empty() {
            let number = number(close);
            panic!("{file}: `{header}`: code follows its close on line {number}");
        }
        let end = if line_start > start && code[line_start..close].trim().is_empty() {
            line_start - 1
        } else {
            code[..close].trim_end().len()
        };
        let mut at = start;
        let mut lines = Vec::new();
        for line in source[start..end].lines() {
            let range = at..at + line.len();
            at += line.len() + 1;
            // Marker searches read this body, so a quoted `//`-led line must not supply one.
            if lexed.class(range.start) == Lex::Literal && line.trim_start().starts_with("//") {
                continue;
            }
            if range.clone().all(|k| lexed.class(k) != Lex::Comment) {
                lines.push(line.to_string());
                continue;
            }
            let kept: String = line
                .char_indices()
                .filter(|&(k, _)| lexed.class(range.start + k) != Lex::Comment)
                .map(|(_, c)| c)
                .collect();
            if !kept.trim().is_empty() {
                lines.push(kept.trim_end().to_string());
            }
        }
        lines.join("\n")
    }

    /// Every `.rs` file under `dir`, as (path with `/` separators, text).
    pub(crate) fn rust_sources(dir: &std::path::Path, out: &mut Vec<(String, String)>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                rust_sources(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                let text = std::fs::read_to_string(&path).unwrap();
                out.push((path.to_string_lossy().replace('\\', "/"), text));
            }
        }
    }

    #[test]
    fn wiring_bodies_ignore_commented_out_evictions() {
        let marked: Vec<_> = [
            "// invalidate_stack_memo_after(&slug, &result);",
            "let _ = 1; // invalidate_stack_memo_after(&slug, &result);",
            "/*\n    invalidate_stack_memo_after(&slug, &result);\n    */",
            "let _ = 1; /* invalidate_stack_memo_after(&slug, &result); */",
        ]
        .into_iter()
        .filter(|held| {
            let source = format!("fn write() {{\n    {held}\n    result?;\n}}");
            let body = wiring_body(&source, "write");
            body.contains("invalidate_stack_memo_after(") || !body.contains("result?;")
        })
        .collect();
        assert!(marked.is_empty(), "{marked:?}");
    }

    /// A `//`-led line inside a literal reads as no marker: it neither hides the real
    /// eviction behind a quoted one nor supplies the `.await;` a missing one needs.
    #[test]
    fn wiring_bodies_drop_quoted_comment_lines() {
        let write = |quoted: &str, evict: &str| {
            format!(
                "async fn write() -> Result<(), String> {{\n    let n = {quoted};\n    let result = run_gh_write().await;\n{evict}    result?;\n    Ok(())\n}}\n"
            )
        };
        let evict = "    invalidate_repo_meta_after(&slug, &result);\n";
        for quoted in [
            "r#\"\n// invalidate_repo_meta_after(&slug, &result);\n\"#",
            "\"\n// invalidate_repo_meta_after(&slug, &result);\n\"",
            "b\"\n// invalidate_repo_meta_after(\n\"",
        ] {
            assert_eviction_wiring(&write(quoted, evict), &["write"]);
        }
        let stack = "fn write() {\n    let q = r#\"\n// invalidate_stack_memo_after(&slug, &result);\n\"#;\n    let result = run().await;\n    invalidate_stack_memo_after(&slug, &result);\n    result?;\n}\n";
        assert_eq!(
            wiring_body(stack, "write"),
            "fn write() {\n    let q = r#\"\n\"#;\n    let result = run().await;\n    invalidate_stack_memo_after(&slug, &result);\n    result?;"
        );
        let faked = write(
            "r#\"\n// x.await;\ninvalidate_repo_meta_after(&slug, &result); result?\n\"#",
            "",
        );
        let got = std::panic::catch_unwind(|| assert_eviction_wiring(&faked, &["write"]))
            .err()
            .and_then(|e| e.downcast_ref::<String>().cloned());
        assert_eq!(
            got.as_deref(),
            Some("write: evict immediately after the attempt")
        );
    }

    #[test]
    fn wiring_bodies_start_at_a_header_in_code() {
        let marked: Vec<_> = [
            "const DECOY: &str = \"\nfn write() {\n    invalidate_stack_memo_after(&slug, &result);\n}\n\";",
            "/*\nfn write() {\n    invalidate_stack_memo_after(&slug, &result);\n}\n*/",
        ]
        .into_iter()
        .filter(|decoy| {
            let source = format!("{decoy}\nfn write() {{\n    result?;\n}}\n");
            wiring_body(&source, "write") != "fn write() {\n    result?;"
        })
        .collect();
        assert!(marked.is_empty(), "{marked:?}");
    }

    #[test]
    fn wiring_bodies_end_only_at_an_in_code_close() {
        let cut_short: Vec<_> = ["let s = \"\n}\n\";", "/*\n}\n*/"]
            .into_iter()
            .filter(|held| {
                let source = format!(
                    "fn write() {{\n    {held}\n    invalidate_stack_memo_after(&slug, &result);\n}}\nfn after() {{\n    sentinel();\n}}\n"
                );
                let body = wiring_body(&source, "write");
                !body.contains("invalidate_stack_memo_after(") || body.contains("sentinel()")
            })
            .collect();
        assert!(cut_short.is_empty(), "{cut_short:?}");
    }

    #[test]
    fn wiring_bodies_end_at_their_own_close() {
        let source = "fn first() {\n    let _ = stringify!(r#r\"\\\"\");\n}\n// \"\nfn second() {\n    forbidden();\n}\n";
        assert!(!wiring_body(source, "first").contains("forbidden()"));
        let mut wrong = Vec::new();
        let evict = "invalidate_stack_memo_after(&slug, &result);";
        for (label, source, want) in [
            (
                "one-line fn",
                format!("fn write() {{ inner() }}\nfn other() {{\n    {evict}\n}}\n"),
                "fn write() { inner()",
            ),
            (
                "trait declaration, then its impl",
                format!(
                    "pub trait Forge {{\n    fn write(&self);\n}}\n\nimpl Forge for X {{\n    fn write(&self) {{\n        inner();\n    }}\n\n    fn other(&self) {{\n        {evict}\n    }}\n}}\n"
                ),
                "fn write(&self) {\n        inner();",
            ),
            (
                "extern declaration, then a later body",
                format!(
                    "extern \"C\" {{\n    fn write(x: u8);\n}}\nfn other() {{\n    {evict}\n}}\nfn write(x: u8) {{\n    inner();\n}}\n"
                ),
                "fn write(x: u8) {\n    inner();",
            ),
            (
                "never type",
                format!("fn write() -> ! {{\n    {evict}\n}}\n"),
                "fn write() -> ! {\n    invalidate_stack_memo_after(&slug, &result);",
            ),
            (
                "where clause",
                format!("fn write(t: u8)\nwhere\n    u8: Copy,\n{{\n    {evict}\n}}\n"),
                "fn write(t: u8)\nwhere\n    u8: Copy,\n{\n    invalidate_stack_memo_after(&slug, &result);",
            ),
            (
                "closure return type",
                format!("fn write() -> impl Fn(u8) -> u8 {{\n    {evict}\n    |x| x\n}}\n"),
                "fn write() -> impl Fn(u8) -> u8 {\n    invalidate_stack_memo_after(&slug, &result);\n    |x| x",
            ),
            (
                "indented method",
                format!(
                    "impl X {{\n    fn write() {{\n        inner();\n    }}\n    fn other() {{\n        {evict}\n    }}\n}}\n"
                ),
                "fn write() {\n        inner();",
            ),
        ] {
            let body = wiring_body(&source, "write");
            if body != want {
                wrong.push(format!("{label}: {body:?}"));
            }
        }
        // A brace in the signature (a type macro's after its `!`, spaced, commented or not),
        // a name whose every header is a declaration and a second fn on the close's line each
        // fail closed instead of reading another body.
        let sig = "a brace in its signature";
        let none = "no `fn write(` with a body in code";
        for (label, source, want) in [
            (
                "signature brace",
                format!("fn write(_: [u8; {{ 1 }}]) {{\n    {evict}\n}}\n"),
                sig,
            ),
            (
                "signature block at eol",
                format!("fn write(_: [u8; {{\n    1\n}}\n]) {{\n    {evict}\n}}\n"),
                sig,
            ),
            (
                "signature block, then a line comment",
                format!("fn write(\n    _: [u8; {{\n        1\n    }} // c\n    ],\n) {{\n    {evict}\n}}\n"),
                sig,
            ),
            (
                "extern declaration only",
                format!("extern \"C\" {{\n    fn write(x: u8);\n}}\nfn other() {{\n    {evict}\n}}\n"),
                none,
            ),
            (
                "column-0 trait declaration only",
                format!("trait T {{\nfn write(&self);\n}}\nfn other() {{\n    {evict}\n}}\n"),
                none,
            ),
            (
                "two fns on a line",
                format!("fn write() {{ inner() }} fn other() {{\n    {evict}\n}}\n"),
                "code follows",
            ),
        ] {
            let got = std::panic::catch_unwind(|| wiring_body(&source, "write"));
            match got.map_err(|e| e.downcast_ref::<String>().cloned()) {
                Err(Some(message))
                    if message.starts_with("text read at ") && message.contains(want) => {}
                other => wrong.push(format!("{label}: {other:?}")),
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    #[should_panic(expected = "`fn write(`: code follows its close on line 1")]
    fn wiring_bodies_refuse_code_after_a_close() {
        wiring_body(
            "fn write() { inner() } fn other() {\n    evict();\n}\n",
            "write",
        );
    }

    /// A refusal names the file it read, or the call site that handed it the text.
    #[test]
    fn wiring_body_refusals_name_their_file() {
        let source = "fn other() {}\nfn write(_: [u8; { 1 }]) {\n    evict();\n}\n";
        let message = |read: fn(&str) -> String| {
            std::panic::catch_unwind(|| read(source))
                .err()
                .and_then(|e| e.downcast_ref::<String>().cloned())
        };
        let named = message(|text| wiring_body_in("x.rs", text, "write"));
        let want = "x.rs: `fn write(` on line 2: a brace in its signature";
        assert_eq!(named.as_deref(), Some(want));
        let line = line!() + 1;
        let site = message(|text| wiring_body(text, "write"))
            .unwrap_or_default()
            .replace('\\', "/");
        let lead = format!("text read at {}:{line}:", file!().replace('\\', "/"));
        assert!(
            site.starts_with(&lead)
                && site.ends_with(": `fn write(` on line 2: a brace in its signature"),
            "{site:?}"
        );
        for (source, want) in [
            (
                "fn write() {\n    \"x\n}\n",
                "x.rs: unterminated string opened on line 2",
            ),
            (
                "fn other() {}\n",
                "x.rs: no `fn write(` with a body in code",
            ),
            (
                "fn write() {\n    evict();\n",
                "x.rs: `fn write(` has no matching close",
            ),
            (
                "fn write() { inner() } fn other() {\n}\n",
                "x.rs: `fn write(`: code follows its close on line 1",
            ),
            (
                "fn a() {}\n\nfn write() -> ret /* type */ ! { () }\n{\n    evict();\n}\n",
                "x.rs: `fn write(` on line 3: a brace in its signature",
            ),
        ] {
            let got = std::panic::catch_unwind(|| wiring_body_in("x.rs", source, "write"))
                .err()
                .and_then(|e| e.downcast_ref::<String>().cloned());
            assert_eq!(got.as_deref(), Some(want), "{source:?}");
        }
    }

    pub(crate) fn assert_stack_eviction_wiring() {
        let source = include_str!("pr.rs");
        for name in [
            "gh_stack_create",
            "gh_stack_add",
            "gh_stack_dissolve",
            "gh_pr_merge",
            "gh_pr_merge_async",
            "gh_pr_close",
            "gh_pr_reopen",
            "gh_pr_edit",
        ] {
            let body = wiring_body(source, name);
            let marker = "invalidate_stack_memo_after(&slug, &result);";
            let alternate = "invalidate_stack_memo_after(slug, &result);";
            let at = body
                .find(marker)
                .or_else(|| body.find(alternate))
                .unwrap_or_else(|| panic!("{name}: missing stack eviction after the attempt"));
            let before = body[..at].trim_end();
            assert!(
                before.ends_with(".await;")
                    || before.ends_with("invalidate_repo_meta_after(&slug, &result);")
                    || before.ends_with("invalidate_repo_meta_after(slug, &result);"),
                "{name}: post-attempt ordering"
            );
            assert!(
                body[at..].contains("result?"),
                "{name}: evict before propagation"
            );
            if name == "gh_pr_edit" {
                assert!(
                    body.contains("let result = run_gh_api_write_json(&repo_path, \"PATCH\", &endpoint, &payload).await;")
                );
                assert!(!body.contains("if base"));
            }
            if name == "gh_pr_merge" {
                assert!(
                    body.ends_with("invalidate_stack_memo_after(&slug, &outcome);\n    outcome")
                );
            }
        }
    }

    #[track_caller]
    fn assert_eviction_wiring(source: &str, functions: &[&str]) {
        for name in functions {
            let body = wiring_body(source, name);
            let eviction = body
                .find("invalidate_repo_meta_after(")
                .or_else(|| body.find("invalidate_all_repo_meta_after("))
                .unwrap_or_else(|| panic!("{name}: missing post-attempt eviction"));
            assert!(
                body[..eviction].trim_end().ends_with(".await;"),
                "{name}: evict immediately after the attempt"
            );
            assert!(
                body[eviction..].contains("result?")
                    || body[eviction..].contains("result.map_err("),
                "{name}: propagate only after eviction"
            );
            if *name == "gh_repo_delete" {
                assert!(
                    body.contains("invalidate_all_repo_meta_after(&result);"),
                    "gh_repo_delete: fork deletion must also evict parent metadata"
                );
            }
            if matches!(*name, "gh_pr_create_core" | "gh_repo_settings_update") {
                assert_eq!(
                    body.matches("invalidate_repo_meta_after(").count(),
                    2,
                    "{name}"
                );
            }
            if *name == "gh_repo_settings_update" {
                assert!(eviction < body.find("let topics_out").unwrap());
            }
            if *name == "gh_pr_merge" {
                assert!(
                    body.ends_with(
                        ".await;\n    invalidate_repo_meta_after(&slug, &outcome);\n    invalidate_stack_memo_after(&slug, &outcome);\n    outcome"
                    ),
                    "gh_pr_merge: evict at exit after both merge arms and branch cleanup"
                );
                let capture = body.find("let outcome = async {").unwrap();
                for step in [
                    "gh_pr_merge_async(",
                    "return Err(AppError::Gh(",
                    "gh_delete_remote_head_branch(",
                ] {
                    assert!(capture < body.find(step).unwrap(), "{step}: captured exit");
                }
            }
        }
    }

    #[test]
    fn repo_lifecycle_evictions_follow_attempts() {
        assert_eviction_wiring(
            include_str!("lifecycle.rs"),
            &[
                "gh_repo_set_archived",
                "gh_repo_rename",
                "gh_repo_set_visibility",
                "gh_repo_transfer",
                "gh_repo_delete",
            ],
        );
    }

    #[test]
    fn repo_security_eviction_follows_patch() {
        assert_eviction_wiring(include_str!("security.rs"), &["apply_feature"]);
    }

    #[test]
    fn repo_issue_evictions_follow_attempts() {
        assert_eviction_wiring(
            include_str!("issue.rs"),
            &[
                "gh_issue_create",
                "gh_issue_close",
                "gh_issue_reopen",
                "gh_issue_transfer",
                "gh_issue_delete",
            ],
        );
    }

    #[test]
    fn repo_pages_evictions_follow_attempts() {
        assert_eviction_wiring(
            include_str!("pages.rs"),
            &["gh_pages_enable", "gh_pages_disable"],
        );
    }

    #[test]
    fn repo_collaborator_evictions_follow_attempts() {
        assert_eviction_wiring(
            include_str!("collaborators.rs"),
            &["gh_collaborator_add", "gh_collaborator_remove"],
        );
    }

    #[test]
    fn repo_draft_conversion_eviction_follows_attempt() {
        assert_eviction_wiring(
            include_str!("project_item_edits.rs"),
            &["gh_convert_draft_item"],
        );
    }

    #[test]
    fn repo_pr_and_star_and_fork_evictions_follow_attempts() {
        assert_eviction_wiring(
            include_str!("pr.rs"),
            &[
                "gh_repo_set_star",
                "gh_pr_merge",
                "gh_pr_merge_async",
                "gh_pr_close",
                "gh_pr_reopen",
                "gh_repo_fork",
                "gh_pr_create_core",
            ],
        );
    }

    #[test]
    fn repo_settings_read_stamps_before_fetch_and_seeds_after() {
        let body = wiring_body(include_str!("repo_settings.rs"), "gh_repo_settings_get");
        let fetch = body.find("run_gh_on_host(").unwrap();
        let seed = body.find("seed_repo_meta(").unwrap();
        for stamp in ["gh_auth_epoch()", "repo_meta_generation()"] {
            assert!(
                body.find(stamp).unwrap() < fetch,
                "{stamp}: stamp before fetch"
            );
        }
        assert!(fetch < seed, "seed after fetch");
    }

    #[test]
    fn repo_settings_patch_evicts_before_topics_can_fail() {
        assert_eviction_wiring(
            include_str!("repo_settings.rs"),
            &["gh_repo_settings_update"],
        );
    }

    #[test]
    fn repo_named_fork_and_star_evictions_follow_attempts() {
        assert_eviction_wiring(
            include_str!("../forge/github.rs"),
            &["fork_repo", "star_repo"],
        );
    }

    /// Where the last eviction on the attempt's own `result` starts, among the lines
    /// before the first `result?`; evictions on any other binding are not counted.
    fn last_result_eviction(body: &str) -> Option<usize> {
        let propagate = body.find("result?")?;
        let mut at = 0;
        let mut last = None;
        for line in body[..propagate].split_inclusive('\n') {
            let trimmed = line.trim();
            if trimmed.starts_with("invalidate_") && trimmed.ends_with("&result);") {
                last = Some(at + line.find("invalidate_").unwrap());
            }
            at += line.len();
        }
        last
    }

    /// The first map in `body`: after `anchor`, with the row's noun in its own statement.
    /// A rebinding map is the `let result = result.map_err(` statement at the run's own
    /// indentation, after the last counted eviction and directly before the statement
    /// holding `result?`. Returns where the text the next map is read from starts. A
    /// non-rebinding map is rejected as discarded when the text after the previous `;`, `{`
    /// or `}` opens with `let _ =` and its statement (to the first `;` after the map) does
    /// not end in `?`. Not seen: a statement with a brace ahead of the map (a `json!({..})`
    /// argument), and the spellings `_ = ...`, `.ok()` and `drop(...)`.
    fn hedge_at(body: &str, anchor: &str, token: &str, rebinds: bool) -> Option<usize> {
        let map = body.find("timed_out_write(")?;
        let statement_end = map + body[map..].find(';')? + 1;
        if body.find(anchor).is_none_or(|a| a >= map)
            || !body[map..statement_end].contains(&format!("LandedWrite::{token}"))
        {
            return None;
        }
        if !rebinds {
            // The statement starts after the previous `;`, `{` or `}` outside a string (a
            // `|e| {` closure's brace is inside it), and a `let _ =` there discards the map.
            let mut in_string = false;
            let start = body[..map]
                .char_indices()
                .rev()
                .find(|&(i, c)| {
                    if c == '"' && !body[..i].ends_with('\\') {
                        in_string = !in_string;
                    }
                    let closure = c == '{' && body[..i].trim_end().ends_with('|');
                    !in_string && matches!(c, ';' | '{' | '}') && !closure
                })
                .map_or(0, |(i, _)| i + 1);
            // A `?` closing the statement propagates the mapped error, so only its absence
            // makes `let _ =` swallow it.
            let propagates = body[..statement_end - 1].trim_end().ends_with('?');
            let discarded = body[start..map].trim_start().starts_with("let _ =") && !propagates;
            return (!discarded).then_some(statement_end);
        }
        let indent = |at: usize| {
            let start = body[..at].rfind('\n').map_or(0, |n| n + 1);
            &body[start..at]
        };
        let eviction = last_result_eviction(body)?;
        let run = body.find("let result = ")?;
        let rebind = body.find("let result = result.map_err(")?;
        let propagate = body.find("result?")?;
        let between = body[rebind..propagate]
            .split_once(';')
            .map_or("", |(_, rest)| rest.trim());
        let placed = eviction < rebind
            && rebind < map
            && !body[rebind..map].contains(';')
            && map < propagate
            && indent(rebind) == indent(run)
            && (between.is_empty()
                || (between.starts_with("let ")
                    && between.ends_with(" =")
                    && !between.contains('\n')));
        let propagated = propagate + body[propagate..].find(';')? + 1;
        placed.then_some(propagated)
    }

    /// Exactly one map per entry of `maps` (anchor, rebinds), each read by `hedge_at`
    /// from where the previous one's statement ended, so a later map is held to its own
    /// anchor, noun and placement.
    fn hedges(body: &str, maps: &[(&str, bool)], token: &str) -> bool {
        if body.matches("timed_out_write(").count() != maps.len() {
            return false;
        }
        let mut from = 0;
        for &(anchor, rebinds) in maps {
            match hedge_at(&body[from..], anchor, token, rebinds) {
                Some(next) => from += next,
                None => return false,
            }
        }
        true
    }

    /// Every GitHub write on this roster holds the may-have-landed map exactly as many
    /// times as its row says, each map after its own write's text (a read before the write
    /// keeps the bare timeout; one after it is not told apart) and naming the row's noun. A
    /// rebinding map follows the attempt's evictions and directly precedes `result?`. It
    /// sees only its rows: a GitHub write with no row here is invisible to it.
    #[test]
    fn every_listed_github_write_hedges_its_timeout() {
        let pr = include_str!("pr.rs");
        let release = include_str!("release.rs");
        let issue = include_str!("issue.rs");
        let actions = include_str!("actions.rs");
        let collaborators = include_str!("collaborators.rs");
        let lifecycle = include_str!("lifecycle.rs");
        let pages = include_str!("pages.rs");
        let repo_settings = include_str!("repo_settings.rs");
        let rulesets = include_str!("rulesets.rs");
        let secrets = include_str!("secrets.rs");
        let security = include_str!("security.rs");
        let forge_github = include_str!("../forge/github.rs");
        // (source, function, text of the write's own run, LandedWrite, maps, evicts)
        let rows: &[(&str, &str, &str, &str, usize, bool)] = &[
            (
                pr,
                "gh_pr_review",
                "run_gh_text_write(",
                "Changed",
                1,
                false,
            ),
            (pr, "gh_pr_merge", "\"pr\", \"merge\"", "Changed", 1, true),
            (
                pr,
                "gh_pr_merge_async",
                "\"--method\", \"PUT\"",
                "Changed",
                1,
                true,
            ),
            (
                pr,
                "edit_comment",
                "EDIT_COMMENT_MUTATION",
                "Saved(\"comment\")",
                1,
                false,
            ),
            (
                pr,
                "edit_review_comment",
                "EDIT_REVIEW_COMMENT_MUTATION",
                "Saved(\"comment\")",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_edit_labels",
                "\"api\", \"graphql\"",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "commit_comment_create",
                "\"-X\", \"POST\"",
                "Posted",
                1,
                false,
            ),
            (
                pr,
                "commit_comment_edit",
                "\"-X\", \"PATCH\"",
                "Saved(\"comment\")",
                1,
                false,
            ),
            (
                pr,
                "commit_comment_delete",
                "\"-X\", \"DELETE\"",
                "Changed",
                1,
                false,
            ),
            (pr, "thread_create", "\"-X\", \"POST\"", "Posted", 1, false),
            (pr, "review_submit", "\"-X\", \"POST\"", "Changed", 1, false),
            (
                pr,
                "gh_pr_reply_review_thread",
                "REPLY_THREAD_MUTATION",
                "Posted",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_assignees",
                "\"--method\", \"PATCH\"",
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_create",
                "run_gh_text_write(",
                "Created(\"release\")",
                1,
                false,
            ),
            (
                release,
                "gh_release_edit",
                "release_edit_args(",
                "Saved(\"release\")",
                1,
                false,
            ),
            (
                release,
                "gh_release_delete",
                "release_delete_args(",
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_upload_asset",
                "\"upload\",",
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_delete_asset",
                "\"delete-asset\",",
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_sync_updater_notes",
                "\"upload\",",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_repo_set_star",
                "\"--method\", method",
                "Changed",
                1,
                true,
            ),
            (pr, "gh_pr_close", "\"pr\", \"close\"", "Changed", 1, true),
            (
                pr,
                "gh_pr_update_branch",
                "\"update-branch\"",
                "Changed",
                1,
                false,
            ),
            (pr, "gh_pr_reopen", "\"pr\", \"reopen\"", "Changed", 1, true),
            (
                pr,
                "delete_comment",
                "deleteIssueComment(",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "delete_review_comment",
                "deletePullRequestReviewComment(",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_minimize_comment",
                "{minimizeComment(",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_unminimize_comment",
                "unminimizeComment(",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_discard_pending_review",
                "deletePullRequestReview(",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_repo_fork",
                "\"repo\", \"fork\"",
                "Created(\"fork\")",
                1,
                true,
            ),
            (
                pr,
                "gh_pr_set_ready",
                "\"pr\", \"ready\"",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "set_pr_reviewers",
                "\"pr\", \"edit\"",
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_resolve_review_thread",
                "unresolveReviewThread(",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_milestone",
                "\"--method\", \"PATCH\"",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_type",
                "issue_set_type_args(",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_pin",
                "\"issue\", \"pin\"",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_unpin",
                "\"issue\", \"unpin\"",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_lock",
                "\"issue\", \"lock\"",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_unlock",
                "\"issue\", \"unlock\"",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_add_reaction",
                "addReaction(",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_remove_reaction",
                "removeReaction(",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_remove_sub_issue",
                "removeSubIssue(",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_dependency",
                "\"issue\", \"edit\"",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_close",
                "issue_close_args(",
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_reopen",
                "\"issue\", \"reopen\"",
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_transfer",
                "\"issue\", \"transfer\"",
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_delete",
                "\"issue\", \"delete\"",
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_add_sub_issue",
                "addSubIssue(",
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_create_linked_branch",
                "createLinkedBranch(",
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_run_rerun",
                "run_rerun_args(",
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_run_rerun_job",
                "run_rerun_job_args(",
                "Changed",
                1,
                false,
            ),
            (actions, "gh_run_approve", "/approve", "Changed", 1, false),
            (
                actions,
                "gh_run_cancel",
                "\"run\", \"cancel\"",
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_workflow_run",
                "run.map_err(",
                "Created(\"workflow run\")",
                1,
                false,
            ),
            (
                collaborators,
                "gh_collaborator_add",
                "/collaborators/{username}",
                "Changed",
                1,
                true,
            ),
            (
                collaborators,
                "gh_collaborator_remove",
                "/collaborators/{username}",
                "Changed",
                1,
                true,
            ),
            (
                collaborators,
                "gh_invitation_update",
                "/invitations/{id}",
                "Changed",
                1,
                false,
            ),
            (
                collaborators,
                "gh_invitation_cancel",
                "/invitations/{id}",
                "Changed",
                1,
                false,
            ),
            (
                lifecycle,
                "gh_repo_set_archived",
                "\"PATCH\",",
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_rename",
                "\"PATCH\",",
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_set_visibility",
                "\"PATCH\",",
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_transfer",
                "/transfer\"",
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_delete",
                "\"--method\", \"DELETE\"",
                "Changed",
                1,
                true,
            ),
            (pages, "gh_pages_enable", "/pages\"", "Changed", 1, true),
            (pages, "gh_pages_update", "/pages\"", "Changed", 1, false),
            (pages, "gh_pages_disable", "/pages\"", "Changed", 1, true),
            (
                repo_settings,
                "gh_hook_delete",
                "/hooks/{id}\"",
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_hook_ping",
                "/pings\"",
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_hook_test",
                "/tests\"",
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_hook_redeliver",
                "/attempts\"",
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_repo_settings_update",
                "\"PATCH\",",
                "Saved(\"repository settings\")",
                2,
                true,
            ),
            (
                rulesets,
                "gh_ruleset_create",
                "/rulesets\"",
                "Changed",
                1,
                false,
            ),
            (
                rulesets,
                "gh_ruleset_update",
                "/rulesets/{id}\"",
                "Changed",
                1,
                false,
            ),
            (
                rulesets,
                "gh_ruleset_delete",
                "/rulesets/{id}\"",
                "Changed",
                1,
                false,
            ),
            (
                secrets,
                "gh_secret_set",
                "run_gh_input(",
                "Changed",
                1,
                false,
            ),
            (secrets, "gh_secret_delete", "run_gh(", "Changed", 1, false),
            (
                secrets,
                "gh_variable_set",
                "run_gh_input(",
                "Changed",
                1,
                false,
            ),
            (
                secrets,
                "gh_variable_delete",
                "run_gh(",
                "Changed",
                1,
                false,
            ),
            (
                security,
                "toggle_endpoint",
                "\"--method\", method",
                "Changed",
                1,
                false,
            ),
            (security, "apply_feature", "\"PATCH\",", "Changed", 2, true),
            (
                forge_github,
                "fork_repo",
                "fork_args(",
                "Created(\"fork\")",
                1,
                true,
            ),
            (
                forge_github,
                "star_repo",
                "\"--method\", method",
                "Changed",
                1,
                true,
            ),
        ];
        let mut propagating = 0;
        for &(source, name, anchor, token, count, evicts) in rows {
            // A two-map row's later write: (text of its own run, whether its map rebinds).
            let later: &[(&str, bool)] = match name {
                "gh_repo_settings_update" => &[("/topics\"", true)],
                "apply_feature" => &[("code-scanning/default-setup", false)],
                _ => &[],
            };
            assert_eq!(later.len() + 1, count, "{name}: one anchor per map");
            let maps: Vec<(&str, bool)> = std::iter::once((anchor, evicts))
                .chain(later.iter().copied())
                .collect();
            let holds = |body: &str| hedges(body, &maps, token);
            let body = wiring_body(source, name);
            assert!(holds(&body), "{name}: {body}");
            let fake = format!("timed_out_write(LandedWrite::{token}); ");
            let deleted = body.replacen("timed_out_write(", "mapped(", 1);
            assert!(!holds(&deleted), "{name}: a deleted map must flip");
            let ahead = deleted.replacen(anchor, &format!("{fake}{anchor}"), 1);
            assert!(!holds(&ahead), "{name}: a map ahead of the write must flip");
            // Each non-rebinding map's statement prefixed with `let _ =` discards it and must
            // flip. Its first line: the one after a line ending `;`, `}` or a non-closure `{`.
            let at_maps: Vec<usize> = body
                .match_indices("timed_out_write(")
                .map(|(i, _)| i)
                .collect();
            assert_eq!(
                at_maps.len(),
                maps.len(),
                "{name}: one timed_out_write per map"
            );
            for (&at, &(_, rebinds)) in at_maps.iter().zip(&maps) {
                if rebinds {
                    continue;
                }
                let line_start = |end: usize| body[..end].rfind('\n').map_or(0, |n| n + 1);
                let mut start = line_start(at);
                while start > 0 {
                    let prev = body[..start - 1].trim_end();
                    let ends = |s: &str| prev.ends_with(s);
                    if ends(";") || ends("}") || (ends("{") && !ends("| {")) {
                        break;
                    }
                    start = line_start(start - 1);
                }
                let lead = start + body[start..].len() - body[start..].trim_start().len();
                // Kept `?` propagates the error (correct code, must hold); without it the
                // error is swallowed and must flip.
                let semi = at + body[at..].find(';').unwrap();
                let kept = format!("{}let _ = {}", &body[..lead], &body[lead..]);
                let swallowed = match body[..semi].trim_end().strip_suffix('?') {
                    Some(before) => {
                        assert!(holds(&kept), "{name}: a propagating `let _ =` must hold");
                        propagating += 1;
                        let q = before.len();
                        format!(
                            "{}let _ = {}{}",
                            &body[..lead],
                            &body[lead..q],
                            &body[q + 1..]
                        )
                    }
                    None => kept,
                };
                assert!(!holds(&swallowed), "{name}: a discarded map must flip");
            }
            if count > 1 {
                let last = body.rfind("timed_out_write(").unwrap();
                let second = format!("{}mapped({}", &body[..last], &body[last + 16..]);
                assert!(!holds(&second), "{name}: a deleted later map must flip");
                let noun = format!("LandedWrite::{token}");
                let at = body.rfind(&noun).unwrap();
                let other = if token == "Changed" {
                    "Posted"
                } else {
                    "Changed"
                };
                let renamed = format!(
                    "{}LandedWrite::{other}{}",
                    &body[..at],
                    &body[at + noun.len()..]
                );
                assert!(
                    !holds(&renamed),
                    "{name}: a later map's other noun must flip"
                );
            }
            if evicts {
                let eviction = last_result_eviction(&body).unwrap();
                let early = format!("{}{fake}{}", &deleted[..eviction], &deleted[eviction..]);
                assert!(
                    !holds(&early),
                    "{name}: a map ahead of the eviction must flip"
                );
            }
            for (rebind, _) in body.match_indices("let result = result.map_err(") {
                // Each rebind lifted above the line before it (an eviction, the `}` of
                // the `if` holding one, or `gh_repo_fork`'s remote-URL drops), or parted
                // from its `result?` by another statement, must flip.
                let start = body[..rebind].rfind('\n').unwrap() + 1;
                let end = rebind + body[rebind..].find(";\n").unwrap() + 2;
                let previous = body[..start - 1].rfind('\n').unwrap() + 1;
                let lifted = format!(
                    "{}{}{}{}",
                    &body[..previous],
                    &body[start..end],
                    &body[previous..start],
                    &body[end..]
                );
                assert!(!holds(&lifted), "{name}: a rebind lifted a line must flip");
                let parted = format!("{}    drop(());\n{}", &body[..end], &body[end..]);
                assert!(!holds(&parted), "{name}: a parted rebind must flip");
            }
            if name == "apply_feature" {
                // The code-scanning map moved onto a toggle arm's run must flip.
                let last = body.rfind("timed_out_write(").unwrap();
                let start = body[..last].rfind(".map_err(").unwrap();
                let end = start + body[start..].find(")?;").unwrap() + 1;
                let cut = format!("{}{}", &body[..start], &body[end..]);
                let moved = cut.replacen(".await?;", &format!(".await{}?;", &body[start..end]), 1);
                assert_ne!(moved, cut);
                assert!(!holds(&moved), "{name}: a map on another arm must flip");
            }
            if name == "gh_workflow_run" {
                // The map on the inputs arm's run alone (the no-inputs arm bare) must flip.
                let arm = deleted.replacen(
                    "&json, GH_NETWORK_TIMEOUT).await",
                    &format!("&json, GH_NETWORK_TIMEOUT).await.map_err(|e| {fake})"),
                    1,
                );
                assert_ne!(arm, deleted);
                assert!(!holds(&arm), "{name}: a map on one arm must flip");
            }
        }
        assert!(
            propagating > 0,
            "no row ran the propagating `let _ =` control"
        );
    }

    #[test]
    fn repo_memo_keys_fold_slug_and_gate_host_epoch_and_ttl() {
        let mut cache = RepoMetaCache::default();
        let now = Instant::now();
        let key = memo_key(Some("github.com".into()), "Owner/Repo");
        memo_put(
            &mut cache,
            key.clone(),
            "body".into(),
            1_000_000,
            0,
            1_000_000,
            now,
        );
        assert_eq!(
            memo_get(
                &cache.entries,
                &memo_key(key.0.clone(), "OWNER/REPO"),
                1_000_000,
                REPO_META_TTL,
                now
            ),
            Some("body".into())
        );
        for other in [
            memo_key(None, "owner/repo"),
            memo_key(Some("enterprise".into()), "owner/repo"),
            memo_key(key.0.clone(), "owner/other"),
        ] {
            assert!(memo_get(&cache.entries, &other, 1_000_000, REPO_META_TTL, now).is_none());
        }
        assert!(memo_get(&cache.entries, &key, 1_000_000 + 1, REPO_META_TTL, now).is_none());
        assert!(memo_get(
            &cache.entries,
            &key,
            1_000_000,
            REPO_META_TTL,
            now + REPO_META_TTL
        )
        .is_none());
    }

    #[test]
    fn repo_memo_never_stores_nonzero_output() {
        let mut cache = RepoMetaCache::default();
        let key = memo_key(None, "o/r");
        let now = Instant::now();
        let out = GhOutput {
            stdout: b"{\"message\":\"Not Found\"}".to_vec(),
            stderr: "gh: Not Found (HTTP 404)".into(),
            code: 1,
        };
        memo_put_output(&mut cache, key.clone(), &out, 1_000_000, 0, 1_000_000, now);
        assert!(memo_get(&cache.entries, &key, 1_000_000, REPO_META_TTL, now).is_none());
    }

    #[test]
    fn repo_memo_eviction_beats_late_fill_and_fresh_seed() {
        let mut cache = RepoMetaCache::default();
        let key = memo_key(None, "o/r");
        let now = Instant::now();
        let before = cache.generation;
        memo_invalidate(&mut cache, Some("O/R"));
        memo_put(
            &mut cache,
            key.clone(),
            "late".into(),
            1_000_000,
            before,
            1_000_000,
            now,
        );
        assert!(memo_get(&cache.entries, &key, 1_000_000, REPO_META_TTL, now).is_none());
        let generation = cache.generation;
        memo_put(
            &mut cache,
            key.clone(),
            "switched".into(),
            1_000_000,
            generation,
            1_000_000 + 1,
            now,
        );
        assert!(cache.entries.is_empty());
        let body = r#"{"topics":["rust"],"forks_count":2,"stargazers_count":3}"#;
        memo_put(
            &mut cache,
            key.clone(),
            body.into(),
            1_000_000,
            generation,
            1_000_000,
            now,
        );
        assert_eq!(
            memo_get(&cache.entries, &key, 1_000_000, REPO_META_TTL, now).as_deref(),
            Some(body)
        );
        memo_invalidate(&mut cache, None);
        assert!(cache.entries.is_empty());
        assert!(cache.generation > generation);
    }

    #[test]
    fn repo_memo_write_outcomes_evict_except_pre_spawn_refusal() {
        for result in [
            Ok(()),
            Err(AppError::Timeout(30)),
            Err(AppError::Gh("refused".into())),
            Err(AppError::Io(std::io::Error::other("post-send"))),
        ] {
            let mut cache = RepoMetaCache::default();
            let now = Instant::now();
            let key = memo_key(None, "o/r");
            memo_put(
                &mut cache,
                key.clone(),
                "before".into(),
                1_000_000,
                0,
                1_000_000,
                now,
            );
            if write_was_attempted(&result) {
                memo_invalidate(&mut cache, Some("O/R"));
            }
            assert!(cache.entries.is_empty());
            assert_eq!(cache.generation, 1);
        }
        assert!(!write_was_attempted::<()>(&Err(AppError::GhNotFound)));
    }

    #[test]
    fn repo_memo_transfer_destination_accepts_slug_and_issue_url() {
        assert_eq!(
            transfer_destination("new/target"),
            Some("new/target".into())
        );
        assert_eq!(
            transfer_destination("https://github.com/new/target/issues/42"),
            Some("new/target".into())
        );
        for value in ["github.com/new/target", "https://github.com/new/target.git"] {
            assert_eq!(
                transfer_destination(value).as_deref(),
                Some("new/target"),
                "{value}"
            );
        }
        assert_eq!(transfer_destination("invalid"), None);
    }

    #[test]
    fn repo_memo_cap_evicts_only_oldest_and_refresh_keeps_neighbors() {
        let mut cache = RepoMetaCache::default();
        let start = Instant::now();
        let now = start + Duration::from_millis(65);
        for n in 0..65 {
            let key = memo_key(None, &format!("owner/repo{n}"));
            memo_put(
                &mut cache,
                key,
                "body".into(),
                1_000_000,
                0,
                1_000_000,
                start + Duration::from_millis(n),
            );
        }
        assert!(memo_get(
            &cache.entries,
            &memo_key(None, "owner/repo0"),
            1_000_000,
            REPO_META_TTL,
            now
        )
        .is_none());
        for n in 1..65 {
            assert_eq!(
                memo_get(
                    &cache.entries,
                    &memo_key(None, &format!("owner/repo{n}")),
                    1_000_000,
                    REPO_META_TTL,
                    now
                )
                .as_deref(),
                Some("body"),
                "rest served: {n}"
            );
        }
        let key = memo_key(None, "owner/repo1");
        memo_put(
            &mut cache,
            key.clone(),
            "refreshed".into(),
            1_000_000,
            0,
            1_000_000,
            now,
        );
        assert_eq!(cache.entries.len(), 64);
        assert_eq!(
            memo_get(&cache.entries, &key, 1_000_000, REPO_META_TTL, now).as_deref(),
            Some("refreshed")
        );
        assert!(cache.entries.contains_key(&memo_key(None, "owner/repo2")));
    }

    #[test]
    fn repo_memo_epoch_changes_replace_the_same_host_and_slug() {
        let mut cache = RepoMetaCache::default();
        let now = Instant::now();
        for epoch in [1_000_000, 1_000_001] {
            memo_put(
                &mut cache,
                memo_key(Some("github.com".into()), "Owner/Repo"),
                "body".into(),
                epoch,
                0,
                epoch,
                now,
            );
        }
        assert_eq!(cache.entries.len(), 1);
        assert!(memo_get(
            &cache.entries,
            &memo_key(Some("github.com".into()), "owner/repo"),
            1_000_001,
            REPO_META_TTL,
            now
        )
        .is_some());
    }
}
