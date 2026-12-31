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

/// Caches a body for `slug`, whatever the generation and the sign-in epoch are.
#[cfg(test)]
pub(super) fn seed_repo_meta_entry(slug: &str) {
    let entry = RepoMetaBody {
        body: "{}".into(),
        epoch: 0,
        fetched: Instant::now(),
    };
    let mut cache = cache().lock().unwrap_or_else(|p| p.into_inner());
    cache.entries.insert(memo_key(None, slug), entry);
}

#[cfg(test)]
pub(super) fn repo_meta_holds(slug: &str) -> bool {
    let cache = cache().lock().unwrap_or_else(|p| p.into_inner());
    let folded = slug.to_lowercase();
    cache
        .entries
        .keys()
        .any(|(_, key_slug)| *key_slug == folded)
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
    use crate::source_scan::{spliced, tokens, Node, Scan};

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
        // The statements around each eviction the text shows.
        let evictions = |source: &str| {
            let body = wiring_body(source, "write");
            let scan = Scan::body("write", &body);
            let calls = scan.reach("invalidate_repo_meta_after");
            let around = calls.iter().map(|call| {
                let stmt = call.stmt().unwrap();
                [stmt.prev(), stmt.next()].map(|s| s.unwrap().text())
            });
            around.collect::<Vec<_>>()
        };
        let attempt = ["let result = run_gh_write().await;", "result?;"].map(tokens);
        let evict = "    invalidate_repo_meta_after(&slug, &result);\n";
        for quoted in [
            "r#\"\n// invalidate_repo_meta_after(&slug, &result);\n\"#",
            "\"\n// invalidate_repo_meta_after(&slug, &result);\n\"",
            "b\"\n// invalidate_repo_meta_after(\n\"",
        ] {
            assert_eq!(evictions(&write(quoted, evict)), vec![attempt.clone()]);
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
        assert_eq!(evictions(&faked), Vec::<[String; 2]>::new());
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
