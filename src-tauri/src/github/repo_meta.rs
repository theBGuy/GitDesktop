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
    use crate::source_scan::{flips, lex_rust, spliced, tokens, Kind, Node, Scan, Seen};

    /// The text of the first fn item named `name` in `source` (`source_scan::fn_text`): from
    /// its `fn` keyword to just before its body's `}`, comment text and quoted `//`-led lines
    /// removed. Its refusals (text that does not lex or parse, no fn of that name, code after
    /// the close on its line) panic, led by the call site that read the text; `wiring_body_in`
    /// names its file instead.
    #[track_caller]
    pub(crate) fn wiring_body(source: &str, name: &str) -> String {
        let file = format!("text read at {}", std::panic::Location::caller());
        wiring_body_in(&file, source, name)
    }

    /// `wiring_body` with its panics led by `file`, the file `source` was read from.
    pub(crate) fn wiring_body_in(file: &str, source: &str, name: &str) -> String {
        crate::source_scan::fn_text(file, source, name)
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
        assert_eq!(got.as_deref(), Some("write: missing post-attempt eviction"));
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
            (
                "signature brace",
                format!("fn write(_: [u8; {{ 1 }}]) {{\n    {evict}\n}}\n"),
                "fn write(_: [u8; { 1 }]) {\n    invalidate_stack_memo_after(&slug, &result);",
            ),
            (
                "signature block at eol",
                format!("fn write(_: [u8; {{\n    1\n}}\n]) {{\n    {evict}\n}}\n"),
                "fn write(_: [u8; {\n    1\n}\n]) {\n    invalidate_stack_memo_after(&slug, &result);",
            ),
            (
                "signature block, then a line comment",
                format!("fn write(\n    _: [u8; {{\n        1\n    }} // c\n    ],\n) {{\n    {evict}\n}}\n"),
                "fn write(\n    _: [u8; {\n        1\n    }\n    ],\n) {\n    invalidate_stack_memo_after(&slug, &result);",
            ),
        ] {
            let body = wiring_body(&source, "write");
            if body != want {
                wrong.push(format!("{label}: {body:?}"));
            }
        }
        // A name whose every header is a declaration and a second fn on the close's line
        // each fail closed instead of reading another body.
        let none = "no `fn write(` with a body in code";
        for (label, source, want) in [
            (
                "extern declaration only",
                format!(
                    "extern \"C\" {{\n    fn write(x: u8);\n}}\nfn other() {{\n    {evict}\n}}\n"
                ),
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
        let source = "fn other() {}\nfn write() { evict() } fn after() {}\n";
        let message = |read: fn(&str) -> String| {
            std::panic::catch_unwind(|| read(source))
                .err()
                .and_then(|e| e.downcast_ref::<String>().cloned())
        };
        let named = message(|text| wiring_body_in("x.rs", text, "write"));
        let want = "x.rs: `fn write(`: code follows its close on line 2";
        assert_eq!(named.as_deref(), Some(want));
        let line = line!() + 1;
        let site = message(|text| wiring_body(text, "write"))
            .unwrap_or_default()
            .replace('\\', "/");
        let lead = format!("text read at {}:{line}:", file!().replace('\\', "/"));
        // The column is the `wiring_body` call's in the `site` line above.
        let tail = "35: `fn write(`: code follows its close on line 2";
        assert_eq!(site, format!("{lead}{tail}"));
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
                "x.rs: unclosed `{` opened on line 1",
            ),
            (
                "fn write() { inner() } fn other() {\n}\n",
                "x.rs: `fn write(`: code follows its close on line 1",
            ),
        ] {
            let got = std::panic::catch_unwind(|| wiring_body_in("x.rs", source, "write"))
                .err()
                .and_then(|e| e.downcast_ref::<String>().cloned());
            assert_eq!(got.as_deref(), Some(want), "{source:?}");
        }
        // A type macro before the body is the return type, and the body follows it.
        assert_eq!(
            wiring_body_in(
                "x.rs",
                "fn a() {}\n\nfn write() -> ret /* type */ ! { () }\n{\n    evict();\n}\n",
                "write"
            ),
            "fn write() -> ret  ! { () }\n{\n    evict();"
        );
    }

    /// The `;`-ended statement that `node` is the whole expression of, unless it is a `let`.
    fn expression_statement<'s>(node: &Node<'s>) -> Option<Node<'s>> {
        let stmt = node.stmt()?;
        (stmt.kind() == Kind::Stmt
            && stmt.has_semi()
            && stmt.expr().is_some_and(|e| e.at() == node.at()))
        .then_some(stmt)
    }

    /// The innermost statement ending in `;` whose range holds `node`.
    fn semi_stmt<'s>(scan: &'s Scan, node: &Node<'s>) -> Option<Node<'s>> {
        let holding = scan.nodes().filter(|s| {
            matches!(s.kind(), Kind::Stmt | Kind::Local)
                && s.at().start <= node.at().start
                && node.at().end <= s.at().end
                && s.has_semi()
        });
        holding.iter().max_by_key(|s| s.at().start)
    }

    /// Whether `inner`'s range lies inside `outer`'s and is not `outer`'s own.
    fn inside(inner: &Node, outer: &Node) -> bool {
        outer.at().start <= inner.at().start
            && inner.at().end <= outer.at().end
            && inner.at() != outer.at()
    }

    /// The pr.rs writes that move a PR's stack membership.
    const STACK_WRITES: [&str; 8] = [
        "gh_stack_create",
        "gh_stack_add",
        "gh_stack_dissolve",
        "gh_pr_merge",
        "gh_pr_merge_async",
        "gh_pr_close",
        "gh_pr_reopen",
        "gh_pr_edit",
    ];

    /// The stack eviction on the attempt's `result`: the first one keyed `&slug`, else the
    /// first keyed `slug`.
    fn stack_eviction<'s>(scan: &'s Scan) -> Option<Node<'s>> {
        let evictions = scan.reach("invalidate_stack_memo_after");
        let keyed = |slug: &str| evictions.iter().find(|c| c.args_are(&[slug, "&result"]));
        keyed("&slug").or_else(|| keyed("slug"))
    }

    /// Why `name`'s stack eviction is misplaced, if it is: a statement directly after the awaited
    /// attempt or after that attempt's repo-metadata eviction, with `result?` after it.
    /// A `?` after the eviction, or the eviction, read by token shape panics on its `expr()` or
    /// `stmt()` read (none today), failing closed; a match arm read by token shape is no node.
    fn stack_eviction_fault(name: &str, scan: &Scan) -> Result<(), String> {
        let Some((evict, stmt)) =
            stack_eviction(scan).and_then(|e| Some((e, expression_statement(&e)?)))
        else {
            return Err(format!("{name}: missing stack eviction after the attempt"));
        };
        if !(evict.kind() == Kind::Call && evict.is_named("invalidate_stack_memo_after")) {
            return Err(format!(
                "{name}: the stack eviction is not an `invalidate_stack_memo_after` path call"
            ));
        }
        // The attempt is the awaited `let result`, no let-else, whose `else` would run between it
        // and the eviction, and no other awaited statement.
        let attempt = |p: &Node| {
            p.kind() == Kind::Local
                && p.pat().is_some_and(|pat| pat == "result")
                && p.else_body().is_none()
                && p.expr().is_some_and(|e| e.kind() == Kind::Await)
        };
        let after_attempt = stmt.prev().is_some_and(|p| {
            attempt(&p)
                || (p.else_body().is_none()
                    && p.expr().is_some_and(|e| {
                        e.kind() == Kind::Call
                            && e.is_named("invalidate_repo_meta_after")
                            && (e.args_are(&["&slug", "&result"])
                                || e.args_are(&["slug", "&result"]))
                    }))
        });
        if !after_attempt {
            return Err(format!("{name}: post-attempt ordering"));
        }
        // A repo-metadata eviction before it directly follows the attempt in the same block, so
        // no condition can skip the stack eviction while the attempt runs.
        let prev = stmt.prev().filter(|p| p.else_body().is_none());
        let via_meta = prev
            .and_then(|p| p.expr())
            .is_some_and(|e| e.kind() == Kind::Call);
        let attempt_first = prev.and_then(|p| p.prev()).is_some_and(|p| attempt(&p));
        if via_meta && !attempt_first {
            return Err(format!(
                "{name}: the repo-metadata eviction does not follow the attempt"
            ));
        }
        let propagations = scan
            .nodes()
            .kind(Kind::Try)
            .after(&evict)
            .filter(|t| t.expr().is_some_and(|e| e.is("result")));
        if propagations.is_empty() {
            return Err(format!("{name}: evict before propagation"));
        }
        if name == "gh_pr_edit" {
            let patch = scan.nodes().kind(Kind::Local).iter().any(|l| {
                l.is("let result = run_gh_api_write_json(&repo_path, \"PATCH\", &endpoint, &payload).await;")
            });
            if !patch {
                return Err(format!("{name}: `result` is the PATCH attempt"));
            }
            // A condition or match guard mentioning `base`, or opening with a `base`-led path,
            // counts.
            // An `if base` or match guard read by token shape is no node, so it is not seen (none
            // today).
            let base_led = |at: std::ops::Range<usize>| {
                scan.nodes()
                    .kind(Kind::Path)
                    .in_range(at.clone())
                    .iter()
                    .any(|p| p.at().start == at.start && p.path().starts_with("base"))
            };
            let on_base_if = scan
                .nodes()
                .kind(Kind::If)
                .iter()
                .filter_map(|i| i.cond())
                .any(|c| {
                    c.is_named("base")
                        || !scan.paths("base").within(&c).is_empty()
                        || base_led(c.at())
                });
            // A guard's nodes are the arm's own outside its body, pattern literals aside.
            let on_base_guard = scan.nodes().kind(Kind::Arm).iter().any(|arm| {
                let body = arm.body().map_or(0..0, |b| b.at());
                let guard = scan.nodes().within(&arm).filter(|n| {
                    n.kind() != Kind::Lit && !(body.start <= n.at().start && n.at().end <= body.end)
                });
                !guard.clone().kind(Kind::Path).named("base").is_empty()
                    || guard
                        .first()
                        .is_some_and(|g| base_led(g.at().start..arm.at().end))
            });
            if on_base_if || on_base_guard {
                return Err(format!("{name}: no `if` on `base`"));
            }
        }
        if name == "gh_pr_merge" {
            let stmts = scan.stmts();
            let list: Vec<Node> = stmts.iter().collect();
            let exits = matches!(list.as_slice(), [.., evict, tail]
                if evict.kind() == Kind::Stmt
                    && evict.has_semi()
                    && evict.expr().is_some_and(|e| {
                        e.kind() == Kind::Call
                            && e.is_named("invalidate_stack_memo_after")
                            && e.args_are(&["&slug", "&outcome"])
                    })
                    && !tail.has_semi()
                    && tail.expr().is_some_and(|e| e.is("outcome")));
            if !exits {
                return Err(format!(
                    "{name}: evict the stack on `outcome` right before the tail `outcome`"
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn assert_stack_eviction_wiring() {
        let source = include_str!("pr.rs");
        for name in STACK_WRITES {
            let body = wiring_body(source, name);
            let scan = Scan::body(&format!("pr.rs: {name}"), &body);
            if let Err(fault) = stack_eviction_fault(name, &scan) {
                panic!("{fault}");
            }
        }
    }

    #[test]
    fn stack_eviction_faults_name_their_clause() {
        let source = include_str!("pr.rs");
        let fault = |name: &str, body: &str| {
            stack_eviction_fault(name, &Scan::body(&format!("pr.rs: {name}"), body))
        };
        let mut via_meta = 0;
        for name in STACK_WRITES {
            let body = wiring_body(source, name);
            let scan = Scan::body(&format!("pr.rs: {name}"), &body);
            assert_eq!(stack_eviction_fault(name, &scan), Ok(()));
            let evict = stack_eviction(&scan).unwrap();
            let stmt = evict.stmt().unwrap().at();
            let removed = spliced(&body, stmt.start..stmt.end, "");
            assert_ne!(removed, body);
            assert_eq!(
                fault(name, &removed),
                Err(format!("{name}: missing stack eviction after the attempt"))
            );
            let bound = spliced(&body, stmt.start..stmt.start, "let _ = ");
            assert_ne!(bound, body);
            assert_eq!(
                fault(name, &bound),
                Err(format!("{name}: missing stack eviction after the attempt"))
            );
            // A method form and a longer name read as the eviction, so each fails the kind and
            // name clause.
            for (what, lead) in [("method", "x."), ("longer", "x")] {
                let at = evict.at().start;
                let mutant = spliced(&body, at..at, lead);
                assert_ne!(mutant, body, "{name}: {what}");
                let why = fault(name, &mutant)
                    .err()
                    .unwrap_or_else(|| panic!("{name}: a {what} stack eviction must flip"));
                assert_eq!(
                    why,
                    format!(
                        "{name}: the stack eviction is not an `invalidate_stack_memo_after` path call"
                    ),
                    "{what}"
                );
            }
            let parted = spliced(&body, stmt.start..stmt.start, "drop(());\n    ");
            assert_ne!(parted, body);
            assert_eq!(
                fault(name, &parted),
                Err(format!("{name}: post-attempt ordering"))
            );
            // Both evictions nested under a condition past the attempt.
            let prev = evict.stmt().and_then(|s| s.prev()).unwrap();
            if prev.expr().is_some_and(|e| e.kind() == Kind::Call) {
                via_meta += 1;
                let nested = format!(
                    "{}if true {{ {} }}{}",
                    &body[..prev.at().start],
                    &body[prev.at().start..stmt.end],
                    &body[stmt.end..]
                );
                assert_eq!(
                    fault(name, &nested),
                    Err(format!(
                        "{name}: the repo-metadata eviction does not follow the attempt"
                    ))
                );
                // The meta and stack evictions under a condition behind another await.
                let behind = format!(
                    "{}if c {{ other().await; {} }}{}",
                    &body[..prev.at().start],
                    &body[prev.at().start..stmt.end],
                    &body[stmt.end..]
                );
                assert_eq!(
                    fault(name, &behind),
                    Err(format!(
                        "{name}: the repo-metadata eviction does not follow the attempt"
                    ))
                );
            }
            // The stack eviction alone under a condition behind another await.
            let behind = format!(
                "{}if c {{ other().await; {} }}{}",
                &body[..stmt.start],
                &body[stmt.start..stmt.end],
                &body[stmt.end..]
            );
            assert_eq!(
                fault(name, &behind),
                Err(format!("{name}: post-attempt ordering"))
            );
            // Cut from the last `?` back, so each earlier offset stays valid.
            let mut unpropagated = body.clone();
            let tries = scan.nodes().kind(Kind::Try).after(&evict);
            for t in tries
                .iter()
                .filter(|t| t.expr().is_some_and(|e| e.is("result")))
                .collect::<Vec<_>>()
                .iter()
                .rev()
            {
                unpropagated.remove(t.at().end - 1);
            }
            assert_ne!(unpropagated, body);
            assert_eq!(
                fault(name, &unpropagated),
                Err(format!("{name}: evict before propagation"))
            );
        }
        assert!(
            via_meta > 0,
            "no stack write evicts after a repo-metadata eviction"
        );
        let dissolve = wiring_body(source, "gh_stack_dissolve");
        let let_else = dissolve.replacen(
            "let result = run_gh_api_write(&repo_path, &[\"api\", \"--method\", \"POST\", &endpoint]).await;",
            "let result @ Ok(_) = run_gh_api_write(&repo_path, &[\"api\", \"--method\", \"POST\", &endpoint]).await \
             else { return Err(AppError::Gh(\"x\".into())); };",
            1,
        );
        assert_ne!(let_else, dissolve);
        assert_eq!(
            fault("gh_stack_dissolve", &let_else),
            Err("gh_stack_dissolve: post-attempt ordering".to_string())
        );
        let edit = wiring_body(source, "gh_pr_edit");
        let put = edit.replacen("\"PATCH\"", "\"PUT\"", 1);
        assert_ne!(put, edit);
        assert_eq!(
            fault("gh_pr_edit", &put),
            Err("gh_pr_edit: `result` is the PATCH attempt".to_string())
        );
        // The attempt reads whole, so an annotated spelling is not it.
        let annotated = edit.replacen(
            "let result = run_gh_api_write_json(",
            "let result: AppResult<GhOutput> = run_gh_api_write_json(",
            1,
        );
        assert_ne!(annotated, edit);
        assert_eq!(
            fault("gh_pr_edit", &annotated),
            Err("gh_pr_edit: `result` is the PATCH attempt".to_string())
        );
        let first = Scan::body("gh_pr_edit", &edit)
            .stmts()
            .first()
            .unwrap()
            .at()
            .start;
        for branch in [
            "if base.is_some() {}",
            "if base_ref.is_empty() {}",
            "if let Some(_) = base {}",
            "if title.is_empty() && base.is_some() {}",
            "match x { Some(t) if base.is_some() => {} _ => {} }",
            "match x { Some(t) if base_ref.is_empty() => {} _ => {} }",
        ] {
            let mutant = spliced(&edit, first..first, &format!("{branch}\n    "));
            assert_ne!(mutant, edit);
            assert_eq!(
                fault("gh_pr_edit", &mutant),
                Err("gh_pr_edit: no `if` on `base`".to_string()),
                "{branch}"
            );
        }
        let merge = wiring_body(source, "gh_pr_merge");
        let tail = Scan::body("gh_pr_merge", &merge)
            .stmts()
            .last()
            .unwrap()
            .at();
        let wrapped = spliced(&merge, tail.start..tail.end, "Ok(outcome?)");
        assert_ne!(wrapped, merge);
        assert_eq!(
            fault("gh_pr_merge", &wrapped),
            Err(
                "gh_pr_merge: evict the stack on `outcome` right before the tail `outcome`"
                    .to_string()
            )
        );
    }

    /// Why `name`'s repo-metadata eviction is misplaced, if it is: the first eviction opens the
    /// statement directly after the awaited attempt, and `result` propagates after it.
    /// The eviction, or a `?` or `map_err` after it, read by token shape panics on its `stmt()`,
    /// `expr()` or `receiver()` read (none today), failing closed; a `return` read by token shape
    /// is an unstructured Return node, whose structural reads panic the same way.
    fn eviction_fault(name: &str, scan: &Scan) -> Result<(), String> {
        let Some(evict) = scan
            .reach("invalidate_repo_meta_after")
            .first()
            .or_else(|| scan.reach("invalidate_all_repo_meta_after").first())
        else {
            return Err(format!("{name}: missing post-attempt eviction"));
        };
        let stmt = evict.stmt();
        let leads = evict.kind() == Kind::Call
            && [
                "invalidate_repo_meta_after",
                "invalidate_all_repo_meta_after",
            ]
            .iter()
            .any(|n| evict.is_named(n))
            && stmt.is_some_and(|s| s.kind() == Kind::Stmt && s.at().start == evict.at().start);
        // The attempt is no let-else, whose `else` would run between it and the eviction.
        let after_attempt = stmt.and_then(|s| s.prev()).is_some_and(|p| {
            p.else_body().is_none() && p.expr().is_some_and(|e| e.kind() == Kind::Await)
        });
        if !(leads && after_attempt) {
            return Err(format!("{name}: evict immediately after the attempt"));
        }
        let propagates = scan.nodes().after(&evict).iter().any(|n| match n.kind() {
            Kind::Try => n.expr().is_some_and(|e| e.is("result")),
            Kind::MethodCall => {
                n.name() == "map_err" && n.receiver().is_some_and(|r| r.is("result"))
            }
            _ => false,
        });
        if !propagates {
            return Err(format!("{name}: propagate only after eviction"));
        }
        if name == "gh_repo_delete" {
            // Fork deletion's all-repo eviction sits in the run of eviction statements that
            // opens right after the attempt, so no exit or propagation comes between them.
            let run: Vec<Node> = std::iter::successors(stmt, |s| s.next())
                .take_while(|s| {
                    s.kind() == Kind::Stmt
                        && s.has_semi()
                        && s.expr().is_some_and(|e| {
                            e.kind() == Kind::Call
                                && e.name().starts_with("invalidate_")
                                && e.name().ends_with("_after")
                        })
                })
                .collect();
            let in_run = scan
                .calls("invalidate_all_repo_meta_after")
                .iter()
                .any(|c| {
                    c.args_are(&["&result"])
                        && expression_statement(&c)
                            .is_some_and(|st| run.iter().any(|s| s.at() == st.at()))
                });
            if !in_run {
                return Err("gh_repo_delete: fork deletion must also evict parent metadata".into());
            }
        }
        if matches!(name, "gh_pr_create_core" | "gh_repo_settings_update") {
            let found = scan.reach("invalidate_repo_meta_after").len();
            if found != 2 {
                return Err(format!(
                    "{name}: expected 2 repo-metadata evictions, found {found}"
                ));
            }
        }
        if name == "gh_repo_settings_update" {
            let topics = scan
                .nodes()
                .filter(|n| {
                    matches!(n.kind(), Kind::Local | Kind::Let)
                        && n.pat().is_some_and(|p| p.starts_with("topics_out"))
                })
                .first();
            if topics.is_none_or(|t| evict.at().start >= t.at().start) {
                return Err(format!("{name}: evict before `topics_out` is bound"));
            }
        }
        if name == "gh_pr_merge" {
            let stmts = scan.stmts();
            let list: Vec<Node> = stmts.iter().collect();
            let capture = match list.as_slice() {
                [.., capture, repo, stack, tail]
                    if capture.expr().is_some_and(|e| e.kind() == Kind::Await)
                        && [
                            (repo, "invalidate_repo_meta_after"),
                            (stack, "invalidate_stack_memo_after"),
                        ]
                        .iter()
                        .all(|(s, f)| {
                            s.kind() == Kind::Stmt
                                && s.has_semi()
                                && s.expr().is_some_and(|e| {
                                    e.kind() == Kind::Call
                                        && e.is_named(f)
                                        && e.args_are(&["&slug", "&outcome"])
                                })
                        })
                        && !tail.has_semi()
                        && tail.expr().is_some_and(|e| e.is("outcome")) =>
                {
                    *capture
                }
                _ => {
                    return Err(
                        "gh_pr_merge: evict at exit after both merge arms and branch cleanup"
                            .into(),
                    )
                }
            };
            // A plain `let outcome = async {`: no annotation, no `move` block.
            let Some(block) = (capture.kind() == Kind::Local
                && capture.pat() == Some(tokens("outcome"))
                && capture.text().starts_with(&tokens("let outcome =")))
            .then(|| capture.expr().and_then(|a| a.expr()))
            .flatten()
            .filter(|b| {
                b.kind() == Kind::Async
                    && b.text()
                        .strip_prefix("async")
                        .is_some_and(|rest| rest.trim_start().starts_with('{'))
            }) else {
                return Err(
                    "gh_pr_merge: capture the merge in `let outcome = async { .. }.await`".into(),
                );
            };
            let gh_error = scan
                .nodes()
                .kind(Kind::Return)
                .filter(|r| {
                    r.expr().is_some_and(|e| {
                        e.kind() == Kind::Call
                            && e.is_named("Err")
                            && e.arg(0).is_some_and(|a| {
                                scan.nodes()
                                    .kind(Kind::Call)
                                    .in_range(a.at())
                                    .iter()
                                    .any(|c| {
                                        c.at().start == a.at().start
                                            && c.path().ends_with("AppError::Gh")
                                    })
                            })
                    })
                })
                .first();
            for (step, first) in [
                ("gh_pr_merge_async", scan.reach("gh_pr_merge_async").first()),
                ("return Err(AppError::Gh(..))", gh_error),
                (
                    "gh_delete_remote_head_branch",
                    scan.reach("gh_delete_remote_head_branch").first(),
                ),
            ] {
                if !first.is_some_and(|n| inside(&n, &block)) {
                    return Err(format!("{step}: captured exit"));
                }
            }
        }
        Ok(())
    }

    #[track_caller]
    fn assert_eviction_wiring(source: &str, functions: &[&str]) {
        for name in functions {
            let body = wiring_body(source, name);
            if let Err(fault) = eviction_fault(name, &Scan::body(name, &body)) {
                panic!("{fault}");
            }
        }
    }

    #[test]
    fn eviction_faults_name_their_clause() {
        let attempt = "let result = run().await;\n    ";
        let evict = "invalidate_repo_meta_after(&slug, &result);\n    ";
        let base = "invalidate_repo_meta_after(&base, &result);\n    ";
        let merge = |lead: &str, exit: &str| {
            format!(
                "fn gh_pr_merge() {{\n    {lead}let outcome = async {{\n        let result = gh_pr_merge_async(x).await;\n        invalidate_repo_meta_after(&slug, &result);\n        result?;\n        if gone {{\n            return Err(AppError::Gh(m));\n        }}\n        gh_delete_remote_head_branch(b).await;\n        Ok(())\n    }}\n    .await;\n    {exit}outcome"
            )
        };
        let exit = "invalidate_repo_meta_after(&slug, &outcome);\n    invalidate_stack_memo_after(&slug, &outcome);\n    ";
        let swapped = "invalidate_stack_memo_after(&slug, &outcome);\n    invalidate_repo_meta_after(&slug, &outcome);\n    ";
        let good_merge = merge("", exit);
        // (name, passing body, failing body, fault)
        let rows: Vec<(&str, String, String, &str)> = vec![
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result?;"),
                format!("fn write() {{\n    {attempt}result?;"),
                "write: missing post-attempt eviction",
            ),
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result?;"),
                format!("fn write() {{\n    {attempt}log();\n    {evict}result?;"),
                "write: evict immediately after the attempt",
            ),
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result?;"),
                format!("fn write() {{\n    {attempt}let _x = {evict}result?;"),
                "write: evict immediately after the attempt",
            ),
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result?;"),
                format!("fn write() {{\n    {attempt}x.{evict}result?;"),
                "write: evict immediately after the attempt",
            ),
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result?;"),
                format!("fn write() {{\n    {attempt}x{evict}result?;"),
                "write: evict immediately after the attempt",
            ),
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result?;"),
                format!("fn write() {{\n    {attempt}xinvalidate_all_repo_meta_after(&result);\n    result?;"),
                "write: evict immediately after the attempt",
            ),
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result?;"),
                format!("fn write() {{\n    let result = run().await else {{ return; }};\n    {evict}result?;"),
                "write: evict immediately after the attempt",
            ),
            (
                "write",
                format!("fn write() {{\n    {attempt}{evict}result.map_err(wrap)"),
                format!("fn write() {{\n    {attempt}{evict}drop(result);"),
                "write: propagate only after eviction",
            ),
            (
                "gh_repo_delete",
                format!("fn gh_repo_delete() {{\n    {attempt}invalidate_all_repo_meta_after(&result);\n    result?;"),
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}result?;"),
                "gh_repo_delete: fork deletion must also evict parent metadata",
            ),
            (
                "gh_repo_delete",
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}invalidate_all_repo_meta_after(&result);\n    result?;"),
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}let _ = invalidate_all_repo_meta_after(&result);\n    result?;"),
                "gh_repo_delete: fork deletion must also evict parent metadata",
            ),
            (
                "gh_repo_delete",
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}invalidate_all_repo_meta_after(&result);\n    result?;"),
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}if fork {{ invalidate_all_repo_meta_after(&result); }}\n    result?;"),
                "gh_repo_delete: fork deletion must also evict parent metadata",
            ),
            (
                "gh_repo_delete",
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}invalidate_all_repo_meta_after(&result);\n    result?;"),
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}if result.is_err() {{\n        return result;\n    }}\n    invalidate_all_repo_meta_after(&result);\n    result?;"),
                "gh_repo_delete: fork deletion must also evict parent metadata",
            ),
            (
                "gh_repo_delete",
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}invalidate_all_repo_meta_after(&result);\n    result?;"),
                format!("fn gh_repo_delete() {{\n    {attempt}{evict}result?;\n    invalidate_all_repo_meta_after(&result);"),
                "gh_repo_delete: fork deletion must also evict parent metadata",
            ),
            (
                "gh_pr_create_core",
                format!("fn gh_pr_create_core() {{\n    {attempt}{evict}{base}result?;"),
                format!("fn gh_pr_create_core() {{\n    {attempt}{evict}result?;"),
                "gh_pr_create_core: expected 2 repo-metadata evictions, found 1",
            ),
            (
                "gh_pr_create_core",
                format!("fn gh_pr_create_core() {{\n    {attempt}{evict}{base}result?;"),
                format!("fn gh_pr_create_core() {{\n    {attempt}{evict}{base}x.{evict}result?;"),
                "gh_pr_create_core: expected 2 repo-metadata evictions, found 3",
            ),
            (
                "gh_repo_settings_update",
                format!("fn gh_repo_settings_update() {{\n    {attempt}{evict}{base}let out = result?;\n    let topics_out = put().await;"),
                format!("fn gh_repo_settings_update() {{\n    let topics_out = put();\n    {attempt}{evict}{base}let out = result?;"),
                "gh_repo_settings_update: evict before `topics_out` is bound",
            ),
            (
                "gh_repo_settings_update",
                format!("fn gh_repo_settings_update() {{\n    {attempt}{evict}{base}let out = result?;\n    if let topics_out = put().await {{}}"),
                format!("fn gh_repo_settings_update() {{\n    if let topics_out = put() {{}}\n    {attempt}{evict}{base}let out = result?;"),
                "gh_repo_settings_update: evict before `topics_out` is bound",
            ),
            (
                "gh_pr_merge",
                good_merge.clone(),
                merge("", swapped),
                "gh_pr_merge: evict at exit after both merge arms and branch cleanup",
            ),
            (
                "gh_pr_merge",
                good_merge.clone(),
                merge("gh_pr_merge_async(y);\n    ", exit),
                "gh_pr_merge_async: captured exit",
            ),
            (
                "gh_pr_merge",
                good_merge.clone(),
                merge("if gone {\n        return Err(AppError::Gh(m));\n    }\n    ", exit),
                "return Err(AppError::Gh(..)): captured exit",
            ),
            (
                "gh_pr_merge",
                good_merge.clone(),
                merge("if gone {\n        return Err(AppError::Gh(m).into());\n    }\n    ", exit),
                "return Err(AppError::Gh(..)): captured exit",
            ),
            (
                "gh_pr_merge",
                good_merge.clone(),
                good_merge
                    .replacen("let outcome = async {", "let outcome = run(async {", 1)
                    .replacen("    }\n    .await;", "    })\n    .await;", 1),
                "gh_pr_merge: capture the merge in `let outcome = async { .. }.await`",
            ),
            (
                "gh_pr_merge",
                good_merge.clone(),
                good_merge.replacen(
                    "let outcome = async {",
                    "let outcome: AppResult<()> = async {",
                    1,
                ),
                "gh_pr_merge: capture the merge in `let outcome = async { .. }.await`",
            ),
            (
                "gh_pr_merge",
                good_merge.clone(),
                good_merge.replacen("let outcome = async {", "let outcome = async move {", 1),
                "gh_pr_merge: capture the merge in `let outcome = async { .. }.await`",
            ),
            (
                "gh_pr_merge",
                good_merge,
                merge("gh_delete_remote_head_branch(b);\n    ", exit),
                "gh_delete_remote_head_branch: captured exit",
            ),
        ];
        for (name, good, bad, fault) in &rows {
            assert_ne!(good, bad);
            assert_eq!(
                eviction_fault(name, &Scan::body(name, good)),
                Ok(()),
                "{good}"
            );
            assert_eq!(
                eviction_fault(name, &Scan::body(name, bad)),
                Err(fault.to_string()),
                "{bad}"
            );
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

    /// Why `gh_repo_settings_get` misplaces its fetch, if it does: both stamps before the fetch,
    /// the seed after it.
    /// The fetch and the seed sit at their earliest name position (a method's past its receiver),
    /// so a receiver holding the seed cannot move the fetch ahead.
    /// A call or method read by token shape panics on its receiver read (none today), failing
    /// closed.
    fn settings_read_fault(scan: &Scan) -> Result<(), String> {
        let named_at = |n: Node| n.receiver().map_or(n.at().start, |r| r.at().end);
        let fetch = scan.reach("run_gh_on_host").iter().map(named_at).min();
        for stamp in ["gh_auth_epoch", "repo_meta_generation"] {
            if scan.calls(stamp).first().is_some_and(|c| !c.args_are(&[])) {
                return Err(format!(
                    "{}: {stamp}(): the stamp takes an argument",
                    scan.label()
                ));
            }
            let stamped = scan.calls(stamp).first().map(|c| c.at().start);
            if stamped.zip(fetch).is_none_or(|(s, f)| s >= f) {
                return Err(format!("{}: {stamp}(): stamp before fetch", scan.label()));
            }
        }
        let seed = scan.reach("seed_repo_meta").iter().map(named_at).min();
        if fetch.zip(seed).is_none_or(|(f, s)| f >= s) {
            return Err(format!("{}: seed after fetch", scan.label()));
        }
        Ok(())
    }

    #[test]
    fn repo_settings_read_stamps_before_fetch_and_seeds_after() {
        let name = "gh_repo_settings_get";
        let label = format!("repo_settings.rs: {name}");
        let body = wiring_body(include_str!("repo_settings.rs"), name);
        let scan = Scan::body(&label, &body);
        assert_eq!(settings_read_fault(&scan), Ok(()));
        for (what, keyed) in [
            (
                "a qualified keyed stamp",
                body.replacen("gh_auth_epoch()", "cache::gh_auth_epoch(other_host)", 1),
            ),
            (
                "a keyed stamp",
                body.replacen("gh_auth_epoch()", "gh_auth_epoch(other_host)", 1),
            ),
        ] {
            assert_ne!(keyed, body, "{what}");
            assert_eq!(
                settings_read_fault(&Scan::body(&label, &keyed)),
                Err(format!(
                    "{label}: gh_auth_epoch(): the stamp takes an argument"
                )),
                "{what} must flip"
            );
        }
        let fetch = scan
            .reach("run_gh_on_host")
            .first()
            .unwrap()
            .stmt()
            .unwrap()
            .at();
        let mut mutants = Vec::new();
        for stamp in ["gh_auth_epoch", "repo_meta_generation"] {
            // The stamp's `let` cut and re-inserted after the fetch statement.
            let cut = scan.calls(stamp).first().unwrap().stmt().unwrap().at();
            let below = format!(
                "{}{}\n    {}{}",
                &body[..cut.start],
                &body[cut.end..fetch.end],
                &body[cut.clone()],
                &body[fetch.end..]
            );
            mutants.push((below, format!("{label}: {stamp}(): stamp before fetch")));
        }
        let seed = scan
            .reach("seed_repo_meta")
            .first()
            .unwrap()
            .stmt()
            .unwrap()
            .at();
        let above = format!(
            "{}{}\n    {}{}",
            &body[..fetch.start],
            &body[seed.clone()],
            &body[fetch.start..seed.start],
            &body[seed.end..]
        );
        mutants.push((above, format!("{label}: seed after fetch")));
        // A fetch method whose receiver holds the seed is placed past that seed.
        let held = spliced(
            &body,
            fetch.start..fetch.start,
            "let _ = (seed_repo_meta(a), 0).run_gh_on_host(b);\n    ",
        );
        mutants.push((held, format!("{label}: seed after fetch")));
        for (mutant, fault) in mutants {
            assert_ne!(mutant, body);
            assert_eq!(
                settings_read_fault(&Scan::body(&label, &mutant)),
                Err(fault)
            );
        }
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

    /// Where a roster map's write starts: the first node the anchor selects.
    #[derive(Clone, Copy)]
    enum Anchor {
        /// A path call named this.
        Call(&'static str),
        /// A path expression named this.
        Path(&'static str),
        /// A method call (second) on this receiver (first).
        MethodOn(&'static str, &'static str),
        /// String literals with exactly these values at consecutive sibling positions (array
        /// or tuple elements, call or tier-1 macro arguments); one value: any string literal
        /// with that value, wherever it sits.
        Lits(&'static [&'static str]),
        /// A string literal with this value that has a next sibling: a subcommand or method
        /// with the argv's operands still after it.
        LitBefore(&'static str),
        /// A literal (first) whose next sibling is a path named the second, not a callee.
        LitThenPath(&'static str, &'static str),
        /// A literal whose value ends with this.
        LitEnds(&'static str),
        /// A literal whose value contains this.
        LitHas(&'static str),
    }

    /// The elements or arguments that `node` is one of, when it is read from code or from
    /// tier-1 macro input.
    fn siblings<'s>(node: &Node<'s>) -> Option<Vec<Node<'s>>> {
        if node.seen() == Seen::MacroTokens {
            return None;
        }
        let parent = node.parent()?;
        let list = match parent.kind() {
            Kind::Array | Kind::Tuple => parent.elems(),
            Kind::Call | Kind::MethodCall | Kind::Macro => parent.args(),
            _ => return None,
        };
        Some(list.iter().collect())
    }

    /// The node after `node` among its siblings.
    fn next_sibling<'s>(node: &Node<'s>) -> Option<Node<'s>> {
        let list = siblings(node)?;
        let at = list.iter().position(|n| n.at() == node.at())?;
        list.get(at + 1).copied()
    }

    /// The first node `anchor` selects among the nodes starting at or after `from`.
    /// A `MethodOn` anchor's method call at or after `from` read by token shape panics on its
    /// `receiver()` read (none today), failing closed.
    fn anchor_first<'s>(scan: &'s Scan, anchor: Anchor, from: usize) -> Option<Node<'s>> {
        let lit = |keep: &dyn Fn(&Node<'s>) -> bool| {
            scan.lits()
                .filter(|l| l.at().start >= from && keep(l))
                .first()
        };
        match anchor {
            Anchor::Call(f) => scan.calls(f).filter(|c| c.at().start >= from).first(),
            Anchor::Path(p) => scan.paths(p).filter(|n| n.at().start >= from).first(),
            Anchor::MethodOn(receiver, method) => scan
                .methods(method)
                .filter(|c| c.at().start >= from && c.receiver().is_some_and(|r| r.is(receiver)))
                .first(),
            Anchor::Lits([only]) => lit(&|l| l.value() == Some(*only)),
            Anchor::Lits(values) => lit(&|l| {
                siblings(l).is_some_and(|list| {
                    list.iter()
                        .position(|n| n.at() == l.at())
                        .is_some_and(|at| {
                            values.iter().enumerate().all(|(k, v)| {
                                list.get(at + k).is_some_and(|n| n.value() == Some(*v))
                            })
                        })
                })
            }),
            Anchor::LitBefore(value) => {
                lit(&|l| l.value() == Some(value) && next_sibling(l).is_some())
            }
            Anchor::LitThenPath(value, path) => lit(&|l| {
                l.value() == Some(value)
                    && next_sibling(l).is_some_and(|n| {
                        n.kind() == Kind::Path && n.is_named(path) && !n.is_callee()
                    })
            }),
            Anchor::LitEnds(end) => lit(&|l| l.value().is_some_and(|v| v.ends_with(end))),
            Anchor::LitHas(part) => lit(&|l| l.value().is_some_and(|v| v.contains(part))),
        }
    }

    /// The last eviction on the attempt's own `result` between `from` and `until`: a call named
    /// `invalidate_*` whose last argument is `&result`, written as its own statement.
    /// Evictions on any other binding are not counted.
    /// An eviction on `&result` read by token shape panics on its `stmt()` read (none today),
    /// failing closed.
    fn last_result_eviction<'s>(scan: &'s Scan, from: usize, until: usize) -> Option<Node<'s>> {
        scan.nodes()
            .kind(Kind::Call)
            .filter(|c| {
                (from..until).contains(&c.at().start)
                    && c.name().starts_with("invalidate_")
                    && c.last_arg().is_some_and(|a| a.is("&result"))
                    && expression_statement(c).is_some()
            })
            .last()
    }

    /// The first map at or after `from`: a `timed_out_write` call after the anchor's first node,
    /// with the row's noun as its landed-write argument, in its own `;`-statement.
    /// A non-rebinding map fails when any `let _ =` holding it binds anything but a `?`.
    /// A rebinding map is the `let result = result.map_err(..)` that the attempt's last `result`
    /// eviction precedes, whose own block reaches the awaited attempt `let result = ...await` by
    /// `prev()`, and whose next statement opens with `result?`. That attempt is the first
    /// `let result` holding or following the write's anchor, and the eviction follows it.
    /// Returns where the next map is read from, or the clause that failed.
    /// A `?` at or after `from`, or a `map_err` that starts a rebind, read by token shape panics on
    /// its `expr()` or `receiver()` read (none today), failing closed.
    fn hedge_at(
        scan: &Scan,
        from: usize,
        anchor: Anchor,
        token: &str,
        rebinds: bool,
    ) -> Result<usize, String> {
        let map = scan
            .reach("timed_out_write")
            .filter(|m| m.at().start >= from)
            .first()
            .filter(|m| m.kind() == Kind::Call && m.name() == "timed_out_write")
            .ok_or("no `timed_out_write(..)` call")?;
        let stmt = semi_stmt(scan, &map).ok_or("the map ends no `;` statement")?;
        if anchor_first(scan, anchor, from).is_none_or(|a| a.at().start >= map.at().start) {
            return Err("the write's anchor does not start before the map".into());
        }
        let (variant, literal) = match token.split_once('(') {
            Some((variant, rest)) => (variant, Some(rest.trim_end_matches(')').trim_matches('"'))),
            None => (token, None),
        };
        let noun = format!("LandedWrite::{variant}");
        // The map's own landed-write argument, not a mention elsewhere in its statement.
        let named = map.arg(2).is_some_and(|n| {
            n.is_named(&noun)
                && match literal {
                    None => n.kind() == Kind::Path,
                    Some(l) => {
                        n.kind() == Kind::Call
                            && n.args().len() == 1
                            && n.arg(0).and_then(|a| a.value()) == Some(l)
                    }
                }
        });
        if !named {
            return Err(format!("the map's landed-write argument is not `{noun}`"));
        }
        // An exit inside the map's arguments would skip the hedge.
        let jumps = scan
            .nodes()
            .filter(|n| matches!(n.kind(), Kind::Stmt | Kind::Local | Kind::Return));
        if !jumps.within(&map).is_empty() {
            return Err("the map's arguments hold a statement or an exit".into());
        }
        if !rebinds {
            let discarded = scan.nodes().kind(Kind::Local).iter().any(|l| {
                inside(&map, &l)
                    && l.pat() == Some(tokens("_"))
                    && l.expr().is_none_or(|e| e.kind() != Kind::Try)
            });
            return if discarded {
                Err("`let _ =` discards the map".into())
            } else {
                Ok(stmt.at().end)
            };
        }
        let propagate = scan
            .nodes()
            .kind(Kind::Try)
            .filter(|t| {
                t.at().start >= from
                    && t.expr().is_some_and(|e| {
                        matches!(e.kind(), Kind::Path | Kind::Field) && e.name().ends_with("result")
                    })
            })
            .first()
            .filter(|t| t.expr().is_some_and(|e| e.is("result")))
            .ok_or("the first `?` over a `result` is not `result?`")?;
        let rebind_of = |e: &Node| {
            e.kind() == Kind::MethodCall
                && e.name() == "map_err"
                && e.receiver().is_some_and(|r| r.is("result"))
        };
        let rebind = scan
            .nodes()
            .filter(|n| {
                n.at().start >= from
                    && matches!(n.kind(), Kind::Local | Kind::Let)
                    && n.pat() == Some(tokens("result"))
                    && n.expr().is_some_and(|init| {
                        scan.methods("map_err")
                            .iter()
                            .any(|c| c.at().start == init.at().start && rebind_of(&c))
                    })
            })
            .first()
            .filter(|r| {
                r.kind() == Kind::Local
                    && r.text().starts_with(&tokens("let result ="))
                    && r.else_body().is_none()
                    && r.expr().is_some_and(|e| rebind_of(&e))
            })
            .ok_or("no `let result = result.map_err(..);` rebind")?;
        let eviction = last_result_eviction(scan, from, propagate.at().start)
            .ok_or("no eviction on `result` before `result?`")?;
        if eviction.at().start >= rebind.at().start {
            return Err("the rebind does not follow the last eviction".into());
        }
        let nested_end = scan
            .nodes()
            .filter(|s| matches!(s.kind(), Kind::Stmt | Kind::Local) && inside(s, &rebind))
            .iter()
            .any(|s| s.has_semi() && s.at().end <= map.at().start);
        if !inside(&map, &rebind) || nested_end {
            return Err("the map is not in the rebind's own expression".into());
        }
        let mut before = rebind.prev();
        let run = loop {
            let stmt = before.ok_or("no `let result` before the rebind in its block")?;
            if stmt.kind() == Kind::Local && stmt.pat() == Some(tokens("result")) {
                break stmt;
            }
            before = stmt.prev();
        };
        if !run.expr().is_some_and(|e| e.kind() == Kind::Await) {
            return Err(
                "the nearest `let result` before the rebind is not the awaited attempt".into(),
            );
        }
        // The attempt is the write's own: the first `let result` holding or following the
        // anchor, so a later request rebinding `result` cannot take the write's hedge.
        // Implied by "the write's anchor does not start before the map": the same read found it.
        let write = anchor_first(scan, anchor, from).ok_or("no write anchor")?;
        let first = scan
            .nodes()
            .kind(Kind::Local)
            .filter(|l| l.at().end > write.at().start && l.pat() == Some(tokens("result")))
            .first();
        if first.is_none_or(|l| l.at() != run.at()) {
            return Err("the nearest `let result` before the rebind is not the write's".into());
        }
        if eviction.at().start < run.at().end {
            return Err("the last eviction precedes the write's `let result`".into());
        }
        let then = propagate.stmt().filter(|s| {
            rebind.next().is_some_and(|n| n.at() == s.at())
                && s.expr()
                    .is_some_and(|e| e.at().start == propagate.at().start)
        });
        if then.is_none() {
            return Err("the statement after the rebind does not open with `result?`".into());
        }
        let end = semi_stmt(scan, &propagate).ok_or("`result?` ends no `;` statement")?;
        Ok(end.at().end)
    }

    /// Exactly one map per entry of `maps` (anchor, rebinds), each read by `hedge_at`
    /// from where the previous one's statement ended, so a later map is held to its own
    /// anchor, noun and placement.
    fn hedges(scan: &Scan, maps: &[(Anchor, bool)], token: &str) -> Result<(), String> {
        let found = scan.reach("timed_out_write").len();
        if found != maps.len() {
            return Err(format!(
                "{found} `timed_out_write` calls for {} maps",
                maps.len()
            ));
        }
        let mut from = 0;
        for (i, &(anchor, rebinds)) in maps.iter().enumerate() {
            from = hedge_at(scan, from, anchor, token, rebinds)
                .map_err(|e| format!("map {}: {e}", i + 1))?;
        }
        Ok(())
    }

    /// Every GitHub write on this roster holds the may-have-landed map exactly as many
    /// times as its row says, each map after its own write's anchor (a read before the write
    /// keeps the bare timeout; one after it is not told apart) and naming the row's noun. A
    /// rebinding map follows the attempt's evictions and directly precedes `result?`. It
    /// sees only its rows: a GitHub write with no row here is invisible to it.
    /// A noun-carrying landed write holds with its noun as its one argument.
    #[test]
    fn a_noun_carrying_landed_write_takes_one_argument() {
        let name = "edit_comment";
        let label = format!("pr.rs: {name}");
        let body = wiring_body(include_str!("pr.rs"), name);
        let maps = [(Anchor::Path("EDIT_COMMENT_MUTATION"), false)];
        let token = "Saved(\"comment\")";
        assert_eq!(hedges(&Scan::body(&label, &body), &maps, token), Ok(()));
        let extra = body.replacen(token, "Saved(\"comment\", extra)", 1);
        assert_ne!(extra, body);
        let why = hedges(&Scan::body(&label, &extra), &maps, token)
            .expect_err("a second landed-write argument must flip");
        assert_eq!(
            why, "map 1: the map's landed-write argument is not `LandedWrite::Saved`",
            "{why}"
        );
        // The map's statement made the body's tail: cut at its `;`, what follows dropped.
        let at = body.find("timed_out_write(").expect("the map");
        let tail = &body[..at + body[at..].find(';').expect("the map's `;`")];
        let why = hedges(&Scan::body(&label, tail), &maps, token)
            .expect_err("a map in no `;` statement must flip");
        assert_eq!(why, "map 1: the map ends no `;` statement", "{why}");
    }

    #[test]
    fn every_listed_github_write_hedges_its_timeout() {
        use Anchor::{Call, LitBefore, LitEnds, LitHas, LitThenPath, Lits, MethodOn, Path};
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
        // (source, function, anchor of the write's own run, LandedWrite, maps, evicts)
        let rows: &[(&str, &str, Anchor, &str, usize, bool)] = &[
            (
                pr,
                "gh_pr_review",
                Call("run_gh_text_write"),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_label_create",
                Call("run_gh_api_json"),
                "Created(\"label\")",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_add_labels",
                Call("run_gh_input"),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_merge",
                Lits(&["pr", "merge"]),
                "Changed",
                1,
                true,
            ),
            (
                pr,
                "gh_pr_merge_async",
                Lits(&["--method", "PUT"]),
                "Changed",
                1,
                true,
            ),
            (
                pr,
                "edit_comment",
                Path("EDIT_COMMENT_MUTATION"),
                "Saved(\"comment\")",
                1,
                false,
            ),
            (
                pr,
                "edit_review_comment",
                Path("EDIT_REVIEW_COMMENT_MUTATION"),
                "Saved(\"comment\")",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_edit_labels",
                Lits(&["api", "graphql"]),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "commit_comment_create",
                Lits(&["-X", "POST"]),
                "Posted",
                1,
                false,
            ),
            (
                pr,
                "commit_comment_edit",
                Lits(&["-X", "PATCH"]),
                "Saved(\"comment\")",
                1,
                false,
            ),
            (
                pr,
                "commit_comment_delete",
                Lits(&["-X", "DELETE"]),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "thread_create",
                Lits(&["-X", "POST"]),
                "Posted",
                1,
                false,
            ),
            (
                pr,
                "review_submit",
                Lits(&["-X", "POST"]),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_reply_review_thread",
                Path("REPLY_THREAD_MUTATION"),
                "Posted",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_assignees",
                Lits(&["--method", "PATCH"]),
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_create",
                Call("run_gh_text_write"),
                "Created(\"release\")",
                1,
                false,
            ),
            (
                release,
                "gh_release_edit",
                Call("release_edit_args"),
                "Saved(\"release\")",
                1,
                false,
            ),
            (
                release,
                "gh_release_delete",
                Call("release_delete_args"),
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_upload_asset",
                LitBefore("upload"),
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_delete_asset",
                LitBefore("delete-asset"),
                "Changed",
                1,
                false,
            ),
            (
                release,
                "gh_release_sync_updater_notes",
                LitBefore("upload"),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_repo_set_star",
                LitThenPath("--method", "method"),
                "Changed",
                1,
                true,
            ),
            (
                pr,
                "gh_pr_close",
                Lits(&["pr", "close"]),
                "Changed",
                1,
                true,
            ),
            (
                pr,
                "gh_pr_update_branch",
                Lits(&["update-branch"]),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_reopen",
                Lits(&["pr", "reopen"]),
                "Changed",
                1,
                true,
            ),
            (
                pr,
                "delete_comment",
                LitHas("deleteIssueComment("),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "delete_review_comment",
                LitHas("deletePullRequestReviewComment("),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_minimize_comment",
                LitHas("{minimizeComment("),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_unminimize_comment",
                LitHas("unminimizeComment("),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_discard_pending_review",
                LitHas("deletePullRequestReview("),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_repo_fork",
                Lits(&["repo", "fork"]),
                "Created(\"fork\")",
                1,
                true,
            ),
            (
                pr,
                "gh_pr_set_ready",
                Lits(&["pr", "ready"]),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "set_pr_reviewers",
                Lits(&["pr", "edit"]),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_resolve_review_thread",
                LitHas("unresolveReviewThread("),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_milestone",
                Lits(&["--method", "PATCH"]),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_type",
                Call("issue_set_type_args"),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "issue_create_followup",
                Lits(&["--method", "PATCH"]),
                "Changed",
                2,
                false,
            ),
            (
                pr,
                "gh_delete_remote_head_branch",
                Lits(&["--method", "DELETE"]),
                "Changed",
                1,
                false,
            ),
            (
                pr,
                "gh_pr_create_core",
                Lits(&["pr", "edit"]),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_pin",
                Lits(&["issue", "pin"]),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_unpin",
                Lits(&["issue", "unpin"]),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_lock",
                Lits(&["issue", "lock"]),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_unlock",
                Lits(&["issue", "unlock"]),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_add_reaction",
                LitHas("addReaction("),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_remove_reaction",
                LitHas("removeReaction("),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_remove_sub_issue",
                LitHas("removeSubIssue("),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_set_dependency",
                Lits(&["issue", "edit"]),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_close",
                Call("issue_close_args"),
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_reopen",
                Lits(&["issue", "reopen"]),
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_transfer",
                Lits(&["issue", "transfer"]),
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_delete",
                Lits(&["issue", "delete"]),
                "Changed",
                1,
                true,
            ),
            (
                issue,
                "gh_issue_add_sub_issue",
                LitHas("addSubIssue("),
                "Changed",
                1,
                false,
            ),
            (
                issue,
                "gh_issue_create_linked_branch",
                LitHas("createLinkedBranch("),
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_run_rerun",
                Call("run_rerun_args"),
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_run_rerun_job",
                Call("run_rerun_job_args"),
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_run_approve",
                LitHas("/approve"),
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_run_cancel",
                Lits(&["run", "cancel"]),
                "Changed",
                1,
                false,
            ),
            (
                actions,
                "gh_workflow_run",
                MethodOn("run", "map_err"),
                "Created(\"workflow run\")",
                1,
                false,
            ),
            (
                collaborators,
                "gh_collaborator_add",
                LitHas("/collaborators/{username}"),
                "Changed",
                1,
                true,
            ),
            (
                collaborators,
                "gh_collaborator_remove",
                LitHas("/collaborators/{username}"),
                "Changed",
                1,
                true,
            ),
            (
                collaborators,
                "gh_invitation_update",
                LitHas("/invitations/{id}"),
                "Changed",
                1,
                false,
            ),
            (
                collaborators,
                "gh_invitation_cancel",
                LitHas("/invitations/{id}"),
                "Changed",
                1,
                false,
            ),
            (
                lifecycle,
                "gh_repo_set_archived",
                LitBefore("PATCH"),
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_rename",
                LitBefore("PATCH"),
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_set_visibility",
                LitBefore("PATCH"),
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_transfer",
                LitEnds("/transfer"),
                "Changed",
                1,
                true,
            ),
            (
                lifecycle,
                "gh_repo_delete",
                Lits(&["--method", "DELETE"]),
                "Changed",
                1,
                true,
            ),
            (
                pages,
                "gh_pages_enable",
                LitEnds("/pages"),
                "Changed",
                1,
                true,
            ),
            (
                pages,
                "gh_pages_update",
                LitEnds("/pages"),
                "Changed",
                1,
                false,
            ),
            (
                pages,
                "gh_pages_disable",
                LitEnds("/pages"),
                "Changed",
                1,
                true,
            ),
            (
                repo_settings,
                "gh_hook_delete",
                LitEnds("/hooks/{id}"),
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_hook_ping",
                LitEnds("/pings"),
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_hook_test",
                LitEnds("/tests"),
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_hook_redeliver",
                LitEnds("/attempts"),
                "Changed",
                1,
                false,
            ),
            (
                repo_settings,
                "gh_repo_settings_update",
                LitBefore("PATCH"),
                "Saved(\"repository settings\")",
                2,
                true,
            ),
            (
                rulesets,
                "gh_ruleset_create",
                LitEnds("/rulesets"),
                "Changed",
                1,
                false,
            ),
            (
                rulesets,
                "gh_ruleset_update",
                LitEnds("/rulesets/{id}"),
                "Changed",
                1,
                false,
            ),
            (
                rulesets,
                "gh_ruleset_delete",
                LitEnds("/rulesets/{id}"),
                "Changed",
                1,
                false,
            ),
            (
                secrets,
                "gh_secret_set",
                Call("run_gh_input"),
                "Changed",
                1,
                false,
            ),
            (
                secrets,
                "gh_secret_delete",
                Call("run_gh"),
                "Changed",
                1,
                false,
            ),
            (
                secrets,
                "gh_variable_set",
                Call("run_gh_input"),
                "Changed",
                1,
                false,
            ),
            (
                secrets,
                "gh_variable_delete",
                Call("run_gh"),
                "Changed",
                1,
                false,
            ),
            (
                security,
                "toggle_endpoint",
                LitThenPath("--method", "method"),
                "Changed",
                1,
                false,
            ),
            (
                security,
                "apply_feature",
                LitBefore("PATCH"),
                "Changed",
                2,
                true,
            ),
            (
                forge_github,
                "fork_repo",
                Call("fork_args"),
                "Created(\"fork\")",
                1,
                true,
            ),
            (
                forge_github,
                "star_repo",
                LitThenPath("--method", "method"),
                "Changed",
                1,
                true,
            ),
        ];
        let mut propagating = 0;
        let mut nested_discards = 0;
        let mut broken = 0;
        let mut cut_after = 0;
        let mut second_requests = 0;
        let mut unbound_attempts = 0;
        let mut tail_propagates = 0;
        for &(source, name, anchor, token, count, evicts) in rows {
            // A two-map row's later write: (anchor of its own run, whether its map rebinds).
            let later: &[(Anchor, bool)] = match name {
                "gh_repo_settings_update" => &[(LitEnds("/topics"), true)],
                "apply_feature" => &[(LitHas("code-scanning/default-setup"), false)],
                "issue_create_followup" => &[(Call("issue_set_type_args"), false)],
                _ => &[],
            };
            assert_eq!(later.len() + 1, count, "{name}: one anchor per map");
            let maps: Vec<(Anchor, bool)> = std::iter::once((anchor, evicts))
                .chain(later.iter().copied())
                .collect();
            let body = wiring_body(source, name);
            let scan = Scan::body(name, &body);
            if let Err(fault) = hedges(&scan, &maps, token) {
                panic!("{}: {fault}", scan.label());
            }
            // Each control flips with exactly the fault of the clause it targets.
            let check = |s: &Scan| hedges(s, &maps, token);
            let short = format!("{} `timed_out_write` calls for {count} maps", count - 1);
            let fake_call = format!("timed_out_write(e, \"GitHub\", LandedWrite::{token})");
            let fake_stmt = format!("{fake_call}; ");
            // Each map's callee name by its node, so a `timed_out_write(` spelled inside a
            // literal never takes a control's edit.
            let map_names = |text: &str| -> Vec<usize> {
                let s = Scan::body(name, text);
                s.reach("timed_out_write")
                    .filter(|m| m.kind() == Kind::Call && m.name() == "timed_out_write")
                    .iter()
                    .map(|m| {
                        let callee = s
                            .paths("timed_out_write")
                            .filter(|p| p.is_callee() && p.parent() == Some(m))
                            .expect_one();
                        callee.at().end - "timed_out_write".len()
                    })
                    .collect()
            };
            let respell = |text: &str, at: usize, to: &str| {
                let end = at + "timed_out_write".len();
                spliced(text, at..end, to)
            };
            let firsts = map_names(&body);
            let deleted = respell(&body, firsts[0], "mapped");
            flips(&check, &scan, &deleted, "a deleted map", &short);
            // The same deletion behind a quoted spelling still deletes the map.
            let at = scan.stmts().expect_first().at().start;
            let quoted = spliced(&body, at..at, "let _ = \"timed_out_write(\"; ");
            assert_eq!(
                hedges(&Scan::body(name, &quoted), &maps, token),
                Ok(()),
                "{name}: a quoted spelling ahead of the map"
            );
            let quoted_deleted = respell(&quoted, map_names(&quoted)[0], "mapped");
            assert_eq!(
                hedges(&Scan::body(name, &quoted_deleted), &maps, token).err(),
                Some(short.clone()),
                "{name}: a deleted map behind a quoted spelling"
            );
            let prefixed = respell(&body, firsts[0], "xtimed_out_write");
            flips(
                &check,
                &scan,
                &prefixed,
                "a first map named otherwise",
                "map 1: no `timed_out_write(..)` call",
            );
            let anchor_break = match name {
                "gh_pr_close" => Some(("\"pr\", \"close\"", "\"pr\", \"x\", \"close\"")),
                "toggle_endpoint" => Some(("\"--method\", method,", "\"--method\", method(),")),
                "gh_workflow_run" => Some(("run.map_err(", "ran.map_err(")),
                _ => None,
            };
            if let Some((from, to)) = anchor_break {
                // A pair split, the path made a call, the receiver renamed.
                flips(
                    &check,
                    &scan,
                    &body.replacen(from, to, 1),
                    "a broken anchor shape",
                    "map 1: the write's anchor does not start before the map",
                );
                broken += 1;
            }
            if let LitBefore(_) = anchor {
                // The argv or argument list cut right after the anchor (its operands dropped).
                let lit = anchor_first(&scan, anchor, 0).unwrap();
                let list = lit.parent().unwrap().at();
                let cut = spliced(&body, lit.at().end..list.end - 1, "");
                flips(
                    &check,
                    &scan,
                    &cut,
                    "an argv cut after its anchor",
                    "map 1: the write's anchor does not start before the map",
                );
                cut_after += 1;
            }
            // A map ahead of the write: at the start of the statement holding the anchor.
            let lead = anchor_first(&scan, anchor, 0)
                .unwrap()
                .stmt()
                .unwrap()
                .at()
                .start;
            let ahead = spliced(&deleted, lead..lead, &fake_stmt);
            assert_ne!(ahead, deleted);
            flips(
                &check,
                &scan,
                &ahead,
                "a map ahead of the write",
                "map 1: the write's anchor does not start before the map",
            );
            let at_maps: Vec<Node> = scan.reach("timed_out_write").iter().collect();
            assert_eq!(
                at_maps.len(),
                maps.len(),
                "{name}: one timed_out_write per map"
            );
            // Each non-rebinding map's statement made `let _ =` discards the map and must
            // flip, unless a kept `?` propagates the error: that must hold, and the same
            // mutant without the `?` must flip.
            for (i, (map, &(_, rebinds))) in at_maps.iter().zip(&maps).enumerate() {
                let m = map.at();
                // An exit inside the map's own arguments skips the hedge.
                let first = map.arg(0).unwrap().at();
                let exits = format!(
                    "{}{{ if e.to_string().is_empty() {{ return e; }} {} }}{}",
                    &body[..first.start],
                    &body[first.clone()],
                    &body[first.end..]
                );
                flips(
                    &check,
                    &scan,
                    &exits,
                    "an exit inside the map's arguments",
                    &format!(
                        "map {}: the map's arguments hold a statement or an exit",
                        i + 1
                    ),
                );
                if rebinds {
                    // The rebind reads whole up to its `=` and has no let-else `else`.
                    let r = scan
                        .nodes()
                        .kind(Kind::Local)
                        .iter()
                        .find(|l| inside(map, l) && l.pat() == Some(tokens("result")))
                        .unwrap()
                        .at();
                    let rebind = format!(
                        "map {}: no `let result = result.map_err(..);` rebind",
                        i + 1
                    );
                    let typed = spliced(
                        &body,
                        r.start..r.start + "let result".len(),
                        "let result: AppResult<_>",
                    );
                    flips(&check, &scan, &typed, "an annotated rebind", &rebind);
                    let let_else = spliced(&body, r.end - 1..r.end, " else { return Err(x) };");
                    flips(&check, &scan, &let_else, "a let-else rebind", &rebind);
                    // The map behind a statement of its own inside the rebind.
                    let nested = format!(
                        "{}{{ drop(()); {} }}{}",
                        &body[..m.start],
                        &body[m.clone()],
                        &body[m.end..]
                    );
                    flips(
                        &check,
                        &scan,
                        &nested,
                        "a map behind a statement in the rebind",
                        &format!(
                            "map {}: the map is not in the rebind's own expression",
                            i + 1
                        ),
                    );
                    continue;
                }
                let discards = format!("map {}: `let _ =` discards the map", i + 1);
                let stmt = semi_stmt(&scan, map).unwrap();
                let expr = stmt.expr().unwrap().at();
                let start = if stmt.kind() == Kind::Local {
                    stmt.at().start
                } else {
                    expr.start
                };
                let prefix = format!("{}let _ = ", &body[..start]);
                let kept = format!("{prefix}{}", &body[expr.start..]);
                assert_ne!(kept, body);
                let swallowed = if stmt.expr().unwrap().kind() == Kind::Try {
                    assert_eq!(
                        hedges(&Scan::body(name, &kept), &maps, token),
                        Ok(()),
                        "{name}: a propagating `let _ =` must hold"
                    );
                    propagating += 1;
                    let q = expr.end - 1;
                    format!("{prefix}{}{}", &body[expr.start..q], &body[q + 1..])
                } else {
                    // The map behind a statement of a closure body inside the `let _ =`.
                    let enclosed = format!(
                        "{prefix}{}{{ let m = {}; m }}{}",
                        &body[expr.start..m.start],
                        &body[m.clone()],
                        &body[m.end..]
                    );
                    flips(
                        &check,
                        &scan,
                        &enclosed,
                        "a map discarded around its own statement",
                        &discards,
                    );
                    nested_discards += 1;
                    kept
                };
                flips(&check, &scan, &swallowed, "a discarded map", &discards);
            }
            if name == "gh_issue_close" {
                let swapped = body.replacen(
                    "\"GitHub\", crate::forge::LandedWrite::Changed)",
                    "\"GitHub\", { let _ = (); let _ = crate::forge::LandedWrite::Changed; \
                     crate::forge::LandedWrite::Saved(\"issue\") })",
                    1,
                );
                assert_ne!(swapped, body);
                flips(
                    &check,
                    &scan,
                    &swapped,
                    "a discarded variant ahead of the landed one",
                    "map 1: the map's landed-write argument is not `LandedWrite::Changed`",
                );
            }
            if count > 1 {
                let second = respell(&body, firsts[firsts.len() - 1], "mapped");
                flips(&check, &scan, &second, "a deleted later map", &short);
                let variant = token.split_once('(').map_or(token, |(variant, _)| variant);
                let noun = format!("LandedWrite::{variant}");
                let other = if token == "Changed" {
                    "Posted"
                } else {
                    "Changed"
                };
                // The last map's own landed-write argument, read by node and replaced whole,
                // and its noun literal's range when it takes one.
                let last_map_of =
                    |s: &Scan| -> (std::ops::Range<usize>, Option<std::ops::Range<usize>>) {
                        let last_map = s
                            .reach("timed_out_write")
                            .filter(|m| m.kind() == Kind::Call && m.name() == "timed_out_write")
                            .iter()
                            .max_by_key(|m| m.at().start)
                            .and_then(|m| m.arg(2))
                            .unwrap_or_else(|| panic!("{name}: the last map's landed write"));
                        assert!(last_map.is_named(&noun), "{name}: {}", last_map.src());
                        (last_map.at(), last_map.arg(0).map(|lit| lit.at()))
                    };
                let renamed = |text: &str| {
                    let (at, _) = last_map_of(&Scan::body(name, text));
                    spliced(text, at.start..at.end, &format!("LandedWrite::{other}"))
                };
                let other_noun =
                    format!("map {count}: the map's landed-write argument is not `{noun}`");
                flips(
                    &check,
                    &scan,
                    &renamed(&body),
                    "a later map's other noun",
                    &other_noun,
                );
                // The noun literal replaced whole by a raw spelling of its value: `r"..."`, or
                // one more `#` than it has when it is raw already, so each spelling is new.
                let rawed = |text: &str| {
                    let s = Scan::body(name, text);
                    let lit = last_map_of(&s)
                        .1
                        .unwrap_or_else(|| panic!("{name}: the last map's noun literal"));
                    let value = s
                        .lits()
                        .iter()
                        .find(|l| l.at() == lit)
                        .and_then(|l| l.value())
                        .unwrap_or_else(|| panic!("{name}: the noun literal's value"));
                    let hashes = match text[lit.clone()].strip_prefix('r') {
                        Some(rest) => {
                            "#".repeat(rest.len() - rest.trim_start_matches('#').len() + 1)
                        }
                        None => String::new(),
                    };
                    spliced(text, lit, &format!("r{hashes}\"{value}\"{hashes}"))
                };
                if last_map_of(&scan).1.is_some() {
                    // The noun spelled as a raw string reads alike and flips alike, and so does
                    // a copy whose noun is raw or hashed already.
                    let raw = rawed(&body);
                    let rawer = rawed(&raw);
                    assert_ne!(rawer, raw, "{name}: a noun raw already");
                    let rawest = rawed(&rawer);
                    assert_ne!(rawest, rawer, "{name}: a noun hashed already");
                    for (text, what) in [
                        (&raw, "a raw-string"),
                        (&rawer, "a hashed raw-string"),
                        (&rawest, "a twice-hashed raw-string"),
                    ] {
                        assert_eq!(
                            hedges(&Scan::body(name, text), &maps, token),
                            Ok(()),
                            "{name}: {what} noun must hold"
                        );
                        flips(
                            &check,
                            &scan,
                            &renamed(text),
                            &format!("{what} later map's other noun"),
                            &other_noun,
                        );
                    }
                }
            }
            if evicts {
                let propagate = scan
                    .nodes()
                    .kind(Kind::Try)
                    .filter(|t| t.expr().is_some_and(|e| e.is("result")))
                    .first()
                    .unwrap();
                let eviction = last_result_eviction(&scan, 0, propagate.at().start).unwrap();
                let at = eviction.stmt().unwrap().at().start;
                let early = spliced(&deleted, at..at, &fake_stmt);
                assert_ne!(early, deleted);
                flips(
                    &check,
                    &scan,
                    &early,
                    "a map ahead of the eviction",
                    "map 1: the map is not in the rebind's own expression",
                );
                // The evictions hoisted above the write's `let result` evict before the write.
                let ev = eviction.stmt().unwrap().at();
                let run = scan
                    .nodes()
                    .kind(Kind::Local)
                    .filter(|l| {
                        l.at().end <= ev.start
                            && l.pat() == Some(tokens("result"))
                            && l.expr().is_some_and(|e| e.kind() == Kind::Await)
                    })
                    .last()
                    .unwrap()
                    .at();
                let mut hoisted = body[run.start..].to_string();
                let mut lifted = String::new();
                let evictions: Vec<Node> = scan
                    .nodes()
                    .kind(Kind::Call)
                    .filter(|c| {
                        (run.end..=ev.start).contains(&c.at().start)
                            && c.name().starts_with("invalidate_")
                            && c.last_arg().is_some_and(|a| a.is("&result"))
                    })
                    .iter()
                    .collect();
                for c in evictions.iter().rev() {
                    let s = c.stmt().unwrap().at();
                    lifted = format!("{}\n    {lifted}", &body[s.clone()]);
                    hoisted.replace_range(s.start - run.start..s.end - run.start, "");
                }
                let hoisted = format!("{}{lifted}{hoisted}", &body[..run.start]);
                flips(
                    &check,
                    &scan,
                    &hoisted,
                    "an eviction above the write's `let result`",
                    "map 1: the last eviction precedes the write's `let result`",
                );
                // Every `invalidate_*` call renamed away leaves the attempt unevicted.
                flips(
                    &check,
                    &scan,
                    &body.replace("invalidate_", "refresh_"),
                    "no eviction on `result`",
                    "map 1: no eviction on `result` before `result?`",
                );
                // A statement opening the body that comes first in the `?` or rebind reach.
                let first = scan.stmts().first().unwrap().at().start;
                for (lead, want) in [
                    (
                        "let _ = my_result?;",
                        "map 1: the first `?` over a `result` is not `result?`",
                    ),
                    (
                        "if let result = result.map_err(f) {}",
                        "map 1: no `let result = result.map_err(..);` rebind",
                    ),
                    (
                        "let result = result.map_err(f).unwrap();",
                        "map 1: no `let result = result.map_err(..);` rebind",
                    ),
                ] {
                    let mutant = spliced(&body, first..first, &format!("{lead}\n    "));
                    flips(&check, &scan, &mutant, lead, want);
                }
            }
            let rebind_maps: Vec<usize> = (1..=maps.len()).filter(|&k| maps[k - 1].1).collect();
            let rebind_at: Vec<usize> = body
                .match_indices("let result = result.map_err(")
                .map(|(at, _)| at)
                .collect();
            assert_eq!(
                rebind_at.len(),
                rebind_maps.len(),
                "{name}: one rebind control per rebinding map"
            );
            for (&rebind, &k) in rebind_at.iter().zip(&rebind_maps) {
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
                assert_ne!(lifted, body);
                let fault = hedges(&Scan::body(name, &lifted), &maps, token).unwrap_err();
                // The lift's first failure, read per write: most lift the rebind over the last
                // eviction, the two transfers over their own attempt, and `gh_repo_fork`'s over
                // its remote-URL drops.
                let clause = match name {
                    "gh_issue_transfer" | "gh_repo_transfer" => {
                        "no `let result` before the rebind in its block"
                    }
                    "gh_repo_fork" => "the statement after the rebind does not open with `result?`",
                    _ => "the rebind does not follow the last eviction",
                };
                assert_eq!(
                    fault,
                    format!("map {k}: {clause}"),
                    "{name}: a rebind lifted a line"
                );
                let parted = spliced(&body, end..end, "    drop(());\n");
                flips(
                    &check,
                    &scan,
                    &parted,
                    "a parted rebind",
                    &format!(
                        "map {k}: the statement after the rebind does not open with `result?`"
                    ),
                );
                let late = spliced(&body, end..end, "    invalidate_x(&result);\n");
                flips(
                    &check,
                    &scan,
                    &late,
                    "an eviction after the rebind",
                    &format!("map {k}: the rebind does not follow the last eviction"),
                );
                // A non-awaited `let result` directly before the rebind hides the attempt from it.
                let shadowed = spliced(&body, rebind..rebind, "let result = result;\n    ");
                let unawaited = format!(
                    "map {k}: the nearest `let result` before the rebind is not the awaited attempt"
                );
                let what = "a non-awaited `let result` before the rebind";
                flips(&check, &scan, &shadowed, what, &unawaited);
                // A second awaited request in a block after the write, rebinding `result` and
                // taking the write's map, leaves a failed write unpropagated.
                let indent = &body[start..rebind];
                let after = end + body[end..].find(";\n").unwrap() + 2;
                let second = format!(
                    "{}if result.is_ok() {{\n{indent}let result = probe().await;\n{}{indent}}}\n{}",
                    &body[..rebind],
                    &body[rebind..after],
                    &body[after..]
                );
                flips(
                    &check,
                    &scan,
                    &second,
                    "a second request's `let result` before the rebind",
                    &format!(
                        "map {k}: the nearest `let result` before the rebind is not the write's"
                    ),
                );
                second_requests += 1;
                // The attempt bound under another name, with no other `let result` ahead of it,
                // leaves the rebind's block without one.
                let attempt = body[..rebind]
                    .match_indices("let result =")
                    .map(|(at, _)| at)
                    .filter(|&at| !body[at..].starts_with("let result = result.map_err("))
                    .last()
                    .unwrap_or_else(|| panic!("{name}: map {k}'s attempt"));
                if !body[..attempt].contains("let result") {
                    let renamed =
                        spliced(&body, attempt..attempt + "let result".len(), "let outcome");
                    flips(
                        &check,
                        &scan,
                        &renamed,
                        "an attempt bound otherwise",
                        &format!("map {k}: no `let result` before the rebind in its block"),
                    );
                    unbound_attempts += 1;
                }
                // A top-level last rebind's next statement made the body's tail `result?`.
                if k == maps.len() && &body[start..rebind] == "    " {
                    let next = end + body[end..].find(|c: char| !c.is_whitespace()).unwrap();
                    flips(
                        &check,
                        &scan,
                        &format!("{}result?", &body[..next]),
                        "a tail `result?`",
                        &format!("map {k}: `result?` ends no `;` statement"),
                    );
                    tail_propagates += 1;
                }
            }
            if name == "apply_feature" {
                // The code-scanning map moved onto a toggle arm's run must flip.
                // By node: the `.map_err(..)` holding the last map, cut from its `.` (the first
                // of code after its receiver, which a parenthesised receiver's `)` precedes) to
                // its close, then put after the first statement-ending `.await?`.
                let on_another_arm = |text: &str| {
                    let s = Scan::body(name, text);
                    let firsts = map_names(text);
                    let last = firsts[firsts.len() - 1];
                    let map_err = s
                        .methods("map_err")
                        .iter()
                        .filter(|m| m.at().start <= last && last < m.at().end)
                        .max_by_key(|m| m.at().start)
                        .unwrap_or_else(|| panic!("{name}: the last map's `.map_err`"));
                    let receiver = map_err.receiver().unwrap().at();
                    let masked = lex_rust(s.text())
                        .unwrap_or_else(|e| panic!("{name}: {e}"))
                        .masked_view();
                    let start = receiver.end
                        + masked[receiver.end..]
                            .find('.')
                            .unwrap_or_else(|| panic!("{name}: the `.map_err` dot"));
                    let end = map_err.at().end;
                    let cut = spliced(text, start..end, "");
                    let cut_scan = Scan::body(name, &cut);
                    let to = cut_scan
                        .nodes()
                        .kind(Kind::Try)
                        .iter()
                        .filter(|t| {
                            t.expr().is_some_and(|e| e.kind() == Kind::Await)
                                && t.stmt().is_some_and(|s| s.at().end == t.at().end + 1)
                        })
                        .map(|t| t.at().end - 1)
                        .min()
                        .unwrap_or_else(|| panic!("{name}: a statement-ending `.await?`"));
                    let moved = spliced(&cut, to..to, &text[start..end]);
                    assert_ne!(moved, cut);
                    (receiver, moved)
                };
                let (receiver, moved) = on_another_arm(&body);
                flips(
                    &check,
                    &scan,
                    &moved,
                    "a map on another arm",
                    "map 2: the write's anchor does not start before the map",
                );
                // The same move from behind a parenthesised receiver, which the pin accepts.
                let parened = format!(
                    "{}({}){}",
                    &body[..receiver.start],
                    &body[receiver.clone()],
                    &body[receiver.end..]
                );
                assert_eq!(
                    hedges(&Scan::body(name, &parened), &maps, token),
                    Ok(()),
                    "{name}: a parenthesised receiver must hold"
                );
                flips(
                    &check,
                    &scan,
                    &on_another_arm(&parened).1,
                    "a map on another arm behind a parenthesised receiver",
                    "map 2: the write's anchor does not start before the map",
                );
            }
            if name == "gh_workflow_run" {
                // The map on the inputs arm's run alone (the no-inputs arm bare) must flip.
                let arm = deleted.replacen(
                    "&json, GH_NETWORK_TIMEOUT).await",
                    &format!("&json, GH_NETWORK_TIMEOUT).await.map_err(|e| {fake_call})"),
                    1,
                );
                assert_ne!(arm, deleted);
                flips(
                    &check,
                    &scan,
                    &arm,
                    "a map on one arm",
                    "map 1: the write's anchor does not start before the map",
                );
            }
        }
        assert!(
            propagating > 0,
            "no row ran the propagating `let _ =` control"
        );
        assert!(
            nested_discards > 0,
            "no row ran the nested-statement `let _ =` control"
        );
        assert_eq!(broken, 3, "one anchor-shape control per variant");
        assert_eq!(cut_after, 8, "one cut-argv control per `LitBefore` row");
        assert!(second_requests > 0, "no row ran the second-request control");
        assert!(
            unbound_attempts > 0,
            "no row ran the unbound-attempt control"
        );
        assert!(tail_propagates > 0, "no row ran the tail `result?` control");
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
