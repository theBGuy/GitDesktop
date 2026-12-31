//! Reads the address behind github.com's "Open with GitHub Desktop" button. Any web page can
//! send one, so all of it is a stranger's text: only checked parts leave this file, and
//! anything unexpected refuses the whole link.

use std::future::Future;
use std::io::ErrorKind;
use std::path::PathBuf;

use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::fsops;
use crate::git::branches::{is_session_branch_name, validate_branch_name};
use crate::git::ops::discard_rel_path;

const OPEN_REPO: &str = "x-github-client://openRepo/";
const GITHUB: &str = "github.com";

const MAX_LINK_BYTES: usize = 8 * 1024;
const MAX_BRANCH_BYTES: usize = 255;
const MAX_FILE_PATH_BYTES: usize = 1024;

/// A link's checked parts. `branch` is a name to look up, never to build a ref from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LinkRequest {
    pub(crate) host: String,
    pub(crate) owner: String,
    pub(crate) name: String,
    /// Built from the three above, never the text that was sent.
    pub(crate) url: String,
    pub(crate) pr: Option<u32>,
    /// `None` whenever `pr` is set.
    pub(crate) branch: Option<String>,
    /// Relative to the repository. To be shown in its folder, never opened.
    pub(crate) filepath: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Refusal {
    /// The user hasn't turned links on.
    Off,
    /// Not a link this app opens.
    Unsupported,
}

/// Reads `address`, `None` being a launch that held no usable one. `on` is asked before
/// anything in it is looked at, and `signed_in` answers with the host gh holds a login for,
/// given the repository's URL.
pub(crate) async fn answer<F, Fut>(
    address: Option<&str>,
    on: impl FnOnce() -> bool,
    signed_in: F,
) -> Result<LinkRequest, Refusal>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Option<String>>,
{
    if !on() {
        return Err(Refusal::Off);
    }
    let request = address.and_then(read).ok_or(Refusal::Unsupported)?;
    if request.host != GITHUB {
        let host = signed_in(request.url.clone()).await;
        if host.as_deref() != Some(request.host.as_str()) {
            return Err(Refusal::Unsupported);
        }
    }
    Ok(request)
}

/// The parts of `raw`, whose host the caller still has to accept.
fn read(raw: &str) -> Option<LinkRequest> {
    // A quote is what Windows leaves of an address that ends in a backslash. A `#` inside a
    // value is always sent encoded, so a plain one means the value was cut. The URL parser
    // drops a space at the end, so the last value would read shorter than it was sent.
    let unexpected = |c: char| c.is_control() || matches!(c, '"' | '#');
    if raw.len() > MAX_LINK_BYTES || raw.contains(unexpected) || raw.ends_with(' ') {
        return None;
    }
    // Read as text: a URL parser would first drop characters and settle `..`.
    let rest = strip_prefix_in_any_case(raw, OPEN_REPO)?;
    let (host, owner, name) = read_repository(rest.split('?').next()?)?;
    let query = read_query(raw)?;
    let pr = match query.pr {
        Some(number) => Some(read_pr(&number)?),
        None => None,
    };
    let given = |value: &String| !value.is_empty();
    let branch = match (pr, query.branch.filter(given)) {
        (_, None) => None,
        (None, Some(branch)) if is_branch(&branch) => Some(branch),
        (Some(pr), Some(branch)) if branch == format!("pr/{pr}") => None,
        (_, Some(_)) => return None,
    };
    let filepath = query.filepath.filter(given);
    if filepath.as_deref().is_some_and(|path| !is_file_path(path)) {
        return None;
    }
    Some(LinkRequest {
        url: format!("https://{host}/{owner}/{name}"),
        host,
        owner,
        name,
        pr,
        branch,
        filepath,
    })
}

fn strip_prefix_in_any_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let (start, rest) = text.split_at_checked(prefix.len())?;
    start.eq_ignore_ascii_case(prefix).then_some(rest)
}

/// The host in lowercase, the owner and the name of `https://<host>/<owner>/<name>`.
fn read_repository(address: &str) -> Option<(String, String, String)> {
    let rest = strip_prefix_in_any_case(address, "https://")?;
    let parts: Vec<&str> = rest.strip_suffix('/').unwrap_or(rest).split('/').collect();
    let [host, owner, name] = parts[..] else {
        return None;
    };
    let host = host.to_ascii_lowercase();
    let name = without_dot_git(name).unwrap_or(name);
    let usable = is_host(&host)
        && crate::forge::validate_owner(owner).is_ok()
        && crate::forge::validate_repo_name(name).is_ok()
        && without_dot_git(name).is_none();
    usable.then(|| (host, owner.to_owned(), name.to_owned()))
}

/// Dotted labels only, so a port, a user or an address in brackets never fits.
fn is_host(host: &str) -> bool {
    host.split('.').all(|label| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn without_dot_git(name: &str) -> Option<&str> {
    let (rest, end) = name.split_at_checked(name.len().checked_sub(4)?)?;
    end.eq_ignore_ascii_case(".git").then_some(rest)
}

#[derive(Default)]
struct Query {
    branch: Option<String>,
    pr: Option<String>,
    filepath: Option<String>,
}

/// The decoded values this app reads; other keys are ignored. A key sent twice refuses the
/// link, since two readers could pick different ones.
fn read_query(raw: &str) -> Option<Query> {
    let mut query = Query::default();
    for (key, value) in tauri::Url::parse(raw).ok()?.query_pairs() {
        let held = match &*key {
            "branch" => &mut query.branch,
            "pr" => &mut query.pr,
            "filepath" => &mut query.filepath,
            _ => continue,
        };
        if held.is_some() || hides_something(&value) {
            return None;
        }
        *held = Some(value.into_owned());
    }
    Some(query)
}

/// Whether `value` holds a character that wouldn't show, would reorder the rest, or stands
/// for bytes that weren't text. Variation selectors pass, since names with emoji hold them.
fn hides_something(value: &str) -> bool {
    value.contains(|c: char| {
        c == char::REPLACEMENT_CHARACTER
            || c.is_control()
            || draws_nothing(c) && !matches!(u32::from(c), 0xFE00..=0xFE0F | 0xE0100..=0xE01EF)
    })
}

/// Whether `c` leaves no mark of its own where text is shown, or only reorders the rest.
/// Control characters are the caller's to ask for.
pub(crate) fn draws_nothing(c: char) -> bool {
    matches!(
        u32::from(c),
        0x00AD
            | 0x034F
            | 0x061C
            | 0x17B4..=0x17B5
            | 0x180B..=0x180F
            | 0x200B..=0x200F
            | 0x2028..=0x202E
            | 0x2060..=0x206F
            | 0xFE00..=0xFE0F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x1D173..=0x1D17A
            | 0xE0000..=0xE0FFF
    )
}

/// Digits only and written one way: a number's own parser also takes `+1` and `01`.
fn read_pr(number: &str) -> Option<u32> {
    if number.starts_with('0') || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    number.parse().ok()
}

fn is_branch(branch: &str) -> bool {
    branch.len() <= MAX_BRANCH_BYTES
        && validate_branch_name(branch).is_ok()
        && !is_session_branch_name(branch)
        && git_can_have(branch)
        && !branch.contains(|c| draws_a_gap(c) || draws_nothing(c))
}

/// The rules of `git check-ref-format --branch` that `validate_branch_name` doesn't ask, so
/// that no question is about a branch no repository has.
fn git_can_have(branch: &str) -> bool {
    let fits = |part: &str| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock");
    branch != "HEAD" && !branch.ends_with('.') && branch.split('/').all(fits)
}

/// With a gap in it, a name could read as a sentence in the app's own question. The five
/// named here draw one though Unicode doesn't call them whitespace.
fn draws_a_gap(c: char) -> bool {
    c.is_whitespace() || matches!(u32::from(c), 0x115F | 0x1160 | 0x2800 | 0x3164 | 0xFFA0)
}

/// Whether `path` names a file inside a repository, by its text alone.
fn is_file_path(path: &str) -> bool {
    path.len() <= MAX_FILE_PATH_BYTES
        && !hides_something(path)
        && !path.contains(['"', '\\'])
        && !path.ends_with('/')
        && discard_rel_path(path).is_ok()
}

/// What a link's path names. No answer carries text: a reason would show the path, a
/// stranger's text, as the app's own words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LinkFile {
    /// A file, or a link of any kind at the end of the path.
    File,
    Folder,
    Missing,
    /// A place no link may show.
    Refused,
}

/// How the file manager may show what a link names.
#[derive(Debug, PartialEq, Eq)]
enum Shown {
    Item(String),
    /// Only the folder it is in: a reveal follows links, to wherever the author picked.
    ItsFolder,
}

const CANT_SHOW: &str = "GitDesktop couldn't show it in the file manager.";

/// What is at the path a link names; with `reveal`, the file manager then shows a file or a
/// folder. A file is never opened.
#[tauri::command]
pub(crate) async fn link_file(
    repo_path: String,
    filepath: String,
    reveal: bool,
) -> AppResult<LinkFile> {
    let (answer, shown) = look_up(&repo_path, &filepath).await?;
    if reveal {
        let showing = match shown {
            Some(Shown::Item(path)) => fsops::reveal_in_explorer(path).await,
            Some(Shown::ItsFolder) => fsops::open_nearest_folder(repo_path, filepath).await,
            None => Ok(()),
        };
        return once_shown(answer, showing);
    }
    Ok(answer)
}

/// The opener's own errors can print the path, so a fixed sentence stands for them.
fn once_shown(answer: LinkFile, showing: AppResult<()>) -> AppResult<LinkFile> {
    match showing {
        Ok(()) => Ok(answer),
        Err(AppError::InvalidArgument(_)) => Ok(LinkFile::Refused),
        Err(_) => Err(AppError::Command(CANT_SHOW.to_owned())),
    }
}

/// The answer, and how to show it when there is something to show.
async fn look_up(repo: &str, filepath: &str) -> AppResult<(LinkFile, Option<Shown>)> {
    if !is_file_path(filepath) {
        return Ok((LinkFile::Refused, None));
    }
    let kind = match fsops::committed_path_kind(repo.to_owned(), filepath.to_owned()).await {
        // The system allows no such name, as with a `?` on Windows.
        Err(AppError::Io(e)) if e.kind() == ErrorKind::InvalidFilename => "missing",
        Err(AppError::InvalidArgument(_)) => return Ok((LinkFile::Refused, None)),
        kind => kind?,
    };
    let answer = match kind {
        "missing" => return Ok((LinkFile::Missing, None)),
        "symlink" => return Ok((LinkFile::File, Some(Shown::ItsFolder))),
        "dir" => LinkFile::Folder,
        _ => LinkFile::File,
    };
    // Part by part, for the system's own separator.
    let path: PathBuf = std::iter::once(repo).chain(filepath.split('/')).collect();
    let item = Shown::Item(path.to_string_lossy().into_owned());
    Ok((answer, Some(item)))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{first_failing, flips, open_text, spliced, tokens, Kind, Scan};
    use std::future::{ready, Ready};
    use std::path::Path;

    /// Says yes to every host, so a missing host check can't hide behind this one.
    fn anyone(url: String) -> Ready<Option<String>> {
        let host = url
            .strip_prefix("https://")
            .and_then(|rest| rest.split('/').next());
        ready(host.map(str::to_owned))
    }

    fn nobody_asks(url: String) -> Ready<Option<String>> {
        panic!("gh was asked about {url}")
    }

    fn answered(raw: &str) -> Result<LinkRequest, Refusal> {
        tauri::async_runtime::block_on(answer(Some(raw), || true, anyone))
    }

    fn link(address: &str) -> String {
        format!("x-github-client://openRepo/{address}")
    }

    /// The answer for a github.com repository with this query.
    fn with(query: &str) -> Result<LinkRequest, Refusal> {
        answered(&link(&format!("https://github.com/o/r?{query}")))
    }

    fn repository(host: &str, owner: &str, name: &str) -> LinkRequest {
        LinkRequest {
            host: host.to_owned(),
            owner: owner.to_owned(),
            name: name.to_owned(),
            url: format!("https://{host}/{owner}/{name}"),
            pr: None,
            branch: None,
            filepath: None,
        }
    }

    #[track_caller]
    fn refused(raw: &str) {
        assert_eq!(answered(raw), Err(Refusal::Unsupported), "{raw:?}");
    }

    #[track_caller]
    fn query_refused(query: &str) {
        refused(&link(&format!("https://github.com/o/r?{query}")));
    }

    #[test]
    fn a_link_is_off_before_anything_in_it_is_read() {
        let good = link("https://ghe.example/o/r");
        for address in [Some("nothing usable"), None, Some(good.as_str())] {
            assert_eq!(
                tauri::async_runtime::block_on(answer(address, || false, nobody_asks)),
                Err(Refusal::Off),
                "{address:?}"
            );
        }
        assert_eq!(
            tauri::async_runtime::block_on(answer(None, || true, nobody_asks)),
            Err(Refusal::Unsupported)
        );
    }

    #[test]
    fn an_address_is_rebuilt_from_its_checked_parts() {
        let plain = repository("github.com", "o", "r");
        for address in [
            "https://github.com/o/r",
            "HTTPS://GitHub.com/o/r.git/",
            "https://github.com/o/r/",
            "https://github.com/o/r.git",
            "https://github.com/o/r.GIT",
            "https://github.com/o/r?",
            "https://github.com/o/r?branch",
            "https://github.com/o/r?branch=&filepath=",
            "https://github.com/o/r?utm=a&utm=%FF&Branch=x~1",
        ] {
            assert_eq!(answered(&link(address)), Ok(plain.clone()), "{address}");
        }
        for prefix in ["X-GitHub-Client://OPENREPO/", "x-github-client://openrepo/"] {
            let raw = format!("{prefix}https://github.com/o/r");
            assert_eq!(answered(&raw), Ok(plain.clone()), "{raw}");
        }
        assert_eq!(
            answered(&link("https://GHE.Example-1.com/Some-Org/a_b.c")),
            Ok(repository("ghe.example-1.com", "Some-Org", "a_b.c"))
        );
        assert_eq!(
            with("branch=feat%2Fa%2Bb&filepath=docs%2Fcaf%C3%A9+%26+100%25.md"),
            Ok(LinkRequest {
                branch: Some("feat/a+b".into()),
                filepath: Some("docs/caf\u{e9} & 100%.md".into()),
                ..plain
            })
        );
    }

    #[test]
    fn what_is_not_a_plain_repository_link_is_refused() {
        // A key the app ignores carries the bulk, since each value it reads has a lower limit.
        let long = |bytes: usize| {
            let start = link("https://github.com/o/r?filepath=a&utm=");
            format!("{start}{}", "a".repeat(bytes - start.len()))
        };
        assert!(answered(&long(8192)).is_ok());
        refused(&long(8193));

        query_refused("bra\tnch=main");
        query_refused("branch=main\u{7f}");
        query_refused("branch=main\"");
        query_refused("utm=\"");
        query_refused("branch=a#b");
        refused(&link("https://github.com/o/r#readme"));

        for raw in [
            "x-github-client://oauth/https://github.com/o/r",
            "x-github-client://openRepo",
            "x-github-client://openRepo/",
            "x-github-client://openRepo//https://github.com/o/r",
            "x-github-client://openRepo:1/https://github.com/o/r",
            "x-github-client://u@openRepo/https://github.com/o/r",
            "x-github-client:openRepo/https://github.com/o/r",
            " x-github-client://openRepo/https://github.com/o/r",
            "https://github.com/o/r",
            "mcp",
            "",
        ] {
            refused(raw);
        }

        for address in [
            "http://github.com/o/r",
            "ssh://github.com/o/r",
            "git@github.com:o/r",
            "github.com/o/r",
            "https:/github.com/o/r",
            "https:%2F%2Fgithub.com/o/r",
            "https:\\\\github.com\\o/r",
            // A URL parser would settle each of these to another repository.
            "https://github.com/x/../o/r",
            "https://github.com/x/%2e%2e/o/r",
            "https://github.com/./o/r",
            // Hosts.
            "https://u:p@github.com/o/r",
            "https://github.com@evil.example/o/r",
            "https://github.com:443/o/r",
            "https://github.com./o/r",
            "https://.github.com/o/r",
            "https:///o/r",
            "https://-x.example/o/r",
            "https://x-.example/o/r",
            "https://[::1]/o/r",
            "https://g\u{456}thub.com/o/r",
            "https://github%2Ecom/o/r",
            // Not exactly an owner and a name.
            "https://github.com/o/r/tree/main",
            "https://github.com/o/r//",
            "https://github.com/o",
            "https://github.com/o/",
            "https://github.com",
            // Owners and names.
            "https://github.com/-o/r",
            "https://github.com//r",
            "https://github.com/o/-r",
            "https://github.com/o/%72",
            "https://github.com/o/..",
            "https://github.com/../r",
            "https://github.com/o/.git",
            "https://github.com/o/r.git.git",
            "https://github.com/o/r.git.GIT/",
            "https://github.com/o/r&calc",
            "https://github.com/o/r r",
        ] {
            refused(&link(address));
        }

        for query in [
            "branch=a&branch=b",
            "branch=a&branch=a",
            "branch=&branch=a",
            "pr=1&%70r=2",
            "filepath=a&filepath=b",
        ] {
            query_refused(query);
        }
    }

    #[test]
    fn only_a_host_gh_is_signed_in_to_counts() {
        let on = |raw: &str, login: Option<&str>| {
            let mut asked = None;
            let lookup = |url| {
                asked = Some(url);
                ready(login.map(str::to_owned))
            };
            let got = tauri::async_runtime::block_on(answer(Some(raw), || true, lookup));
            (got, asked)
        };
        let raw = link("https://GHE.example/o/r.git?branch=main");
        for login in [None, Some("github.com"), Some("ghe.example:8443"), Some("")] {
            assert_eq!(on(&raw, login).0, Err(Refusal::Unsupported), "{login:?}");
        }
        let (got, asked) = on(&raw, Some("ghe.example"));
        assert_eq!(got.unwrap().host, "ghe.example");
        assert_eq!(asked.as_deref(), Some("https://ghe.example/o/r"));
        for lookalike in ["www.github.com", "github.com.evil.example", "github.co"] {
            let raw = link(&format!("https://{lookalike}/o/r"));
            assert_eq!(on(&raw, None).0, Err(Refusal::Unsupported), "{lookalike}");
        }
        let github = link("https://github.com/o/r");
        let got = tauri::async_runtime::block_on(answer(Some(&github), || true, nobody_asks));
        assert_eq!(got, Ok(repository("github.com", "o", "r")));
    }

    #[test]
    fn a_pull_request_is_a_plain_number() {
        for (query, number) in [
            ("pr=1", 1),
            ("pr=4294967295", u32::MAX),
            ("pr=12&branch=", 12),
            ("pr=12&branch=pr/12", 12),
            ("branch=pr%2F12&pr=12", 12),
        ] {
            let got = with(query).unwrap();
            assert_eq!((got.pr, got.branch), (Some(number), None), "{query}");
        }
        for query in [
            "pr=%2B1",
            "pr=+1",
            "pr=-1",
            "pr=1.0",
            "pr=0x1",
            "pr=%D9%A1",
            "pr=1%0A",
            "pr=01",
            "pr=0",
            "pr=4294967296",
            "pr=99999999999999999999999",
            "pr",
            "pr=",
            "pr=1&branch=pr/2",
            "pr=1&branch=main",
            "pr=1&branch=pr/01",
            "pr=1&branch=PR/1",
        ] {
            query_refused(query);
        }
    }

    #[test]
    fn a_branch_is_a_name_and_nothing_else() {
        for (sent, name) in [
            ("main", "main"),
            ("feat%2Fx", "feat/x"),
            ("pr/12", "pr/12"),
            ("caf%C3%A9%26%25", "caf\u{e9}&%"),
            ("gd/sessions", "gd/sessions"),
            ("x.y", "x.y"),
            ("a./b", "a./b"),
            ("a.locked", "a.locked"),
            ("a.lock.x", "a.lock.x"),
            ("HEAD2", "HEAD2"),
            ("feat/HEAD", "feat/HEAD"),
        ] {
            let got = with(&format!("branch={sent}")).unwrap();
            assert_eq!(got.branch.as_deref(), Some(name));
        }
        for sent in [
            "main~3",
            "main%5E",
            "a..b",
            "HEAD@{1}",
            "@",
            "-x",
            "--upload-pack=x",
            "a:b",
            "a*",
            "a%5Cb",
            "a+b",
            // Characters that hide or reorder text, and bytes that aren't text.
            "a%E2%80%AEb",
            "a%E2%80%8Bb",
            "%E2%80%8B",
            "a%0Ab",
            "a%00b",
            "a%FF",
            "gd/session/x",
            "GD/Session/x",
            // Spaces of other kinds, then the characters that only look like one.
            "main%C2%A0now",
            "a%E3%80%80b",
            "main%E2%A0%80now",
            "main%E3%85%A4now",
            "main%E1%85%9Fnow",
            "main%E1%85%A0now",
            "main%EF%BE%A0now",
            "feat//x",
            "/x",
            "feature/",
            ".hidden",
            "a/.b",
            "x.",
            "feature.lock",
            "a.lock/b",
            "HEAD",
        ] {
            query_refused(&format!("branch={sent}"));
        }
        let long = |bytes: usize| with(&format!("branch={}", "a".repeat(bytes)));
        assert!(long(255).is_ok());
        assert_eq!(long(256), Err(Refusal::Unsupported));
        assert_eq!(
            with(&format!("branch={}", "%C3%A9".repeat(128))),
            Err(Refusal::Unsupported),
            "counted in bytes"
        );
    }

    #[tokio::test]
    async fn git_agrees_on_the_names_a_branch_can_have() {
        use crate::git::runner::{run_git_raw, TEST_GIT_HANG_GUARD};
        for (name, fits) in [
            ("main", true),
            ("x.y", true),
            ("a./b", true),
            ("a.locked", true),
            ("a.lock.x", true),
            ("HEAD2", true),
            ("feat/HEAD", true),
            ("feat//x", false),
            ("/x", false),
            ("feature/", false),
            (".hidden", false),
            ("a/.b", false),
            ("x.", false),
            ("feature.lock", false),
            ("a.lock/b", false),
            ("HEAD", false),
        ] {
            let args = ["check-ref-format", "--branch", name];
            let git = run_git_raw(None, &args, TEST_GIT_HANG_GUARD).await.unwrap();
            assert_eq!(git.code == 0, fits, "git on {name:?}");
            assert_eq!(git_can_have(name), fits, "{name:?}");
        }
    }

    fn encoded(c: char) -> String {
        let mut bytes = [0; 4];
        let bytes = c.encode_utf8(&mut bytes).bytes();
        bytes.map(|byte| format!("%{byte:02X}")).collect()
    }

    #[test]
    fn a_name_with_a_character_that_draws_nothing_is_refused() {
        for (first, last) in [
            ('\u{AD}', '\u{AD}'),
            ('\u{34F}', '\u{34F}'),
            ('\u{61C}', '\u{61C}'),
            ('\u{17B4}', '\u{17B5}'),
            ('\u{180B}', '\u{180F}'),
            ('\u{200B}', '\u{200F}'),
            ('\u{2028}', '\u{202E}'),
            ('\u{2060}', '\u{206F}'),
            ('\u{FE00}', '\u{FE0F}'),
            ('\u{FEFF}', '\u{FEFF}'),
            ('\u{FFF9}', '\u{FFFB}'),
            ('\u{1D173}', '\u{1D17A}'),
            ('\u{E0000}', '\u{E0FFF}'),
        ] {
            for c in [first, last] {
                query_refused(&format!("branch=a{}b", encoded(c)));
                let path = with(&format!("filepath=a{}b", encoded(c)));
                let selects = ('\u{FE00}'..='\u{FE0F}').contains(&c);
                assert_eq!(path.is_ok(), selects, "{c:?}");
            }
            let beside = [u32::from(first) - 1, u32::from(last) + 1];
            for c in beside.into_iter().filter_map(char::from_u32) {
                assert!(!draws_nothing(c), "{c:?}");
            }
        }
        // The rest of the selectors sit among characters that are refused.
        for (sent, fits) in [
            ('\u{E00FF}', false),
            ('\u{E0100}', true),
            ('\u{E01EF}', true),
            ('\u{E01F0}', false),
        ] {
            query_refused(&format!("branch=a{}b", encoded(sent)));
            let path = with(&format!("filepath=a{}b", encoded(sent)));
            assert_eq!(path.is_ok(), fits, "{sent:?}");
        }
        let heart = with("filepath=%E2%9D%A4%EF%B8%8F.md").unwrap();
        assert_eq!(heart.filepath.as_deref(), Some("\u{2764}\u{FE0F}.md"));
    }

    /// Some desktops decode what they can in a link before they hand it over.
    #[test]
    fn a_link_that_was_partly_decoded_on_its_way_reads_the_same() {
        for (decoded, sent) in [
            ("filepath=caf\u{E9} x.md", "filepath=caf%C3%A9%20x.md"),
            (
                "branch=caf\u{E9}&filepath=\u{65E5}\u{672C}/a b.md",
                "branch=caf%C3%A9&filepath=%E6%97%A5%E6%9C%AC%2Fa%20b.md",
            ),
        ] {
            let sent = with(sent).unwrap();
            assert_eq!(with(decoded), Ok(sent.clone()), "{decoded}");
            let raw = format!("x-github-client://openrepo/https://github.com/o/r?{decoded}");
            assert_eq!(answered(&raw), Ok(sent), "{raw}");
        }
        for query in [
            "branch=a\u{202E}b",
            "filepath=a\u{202E}b",
            "filepath=a\u{E0100}\u{200B}",
        ] {
            query_refused(query);
        }
    }

    #[test]
    fn a_link_that_ends_in_a_space_is_refused() {
        for query in ["branch=main", "filepath=notes", "pr=12", "utm=a"] {
            assert!(with(query).is_ok(), "{query}");
            query_refused(&format!("{query} "));
            query_refused(&format!("{query}  "));
        }
        // An encoded one arrives as part of the name, which only Windows can't hold.
        let got = with("filepath=notes%20");
        if cfg!(windows) {
            assert_eq!(got, Err(Refusal::Unsupported));
        } else {
            assert_eq!(got.unwrap().filepath.as_deref(), Some("notes "));
        }
    }

    #[test]
    fn a_file_path_stays_inside_the_repository() {
        for (sent, path) in [
            ("README.md", "README.md"),
            ("src%2Fa+b.rs", "src/a b.rs"),
            (".github/x.yml", ".github/x.yml"),
            ("a..b/c", "a..b/c"),
        ] {
            let got = with(&format!("branch=main&filepath={sent}")).unwrap();
            assert_eq!(got.filepath.as_deref(), Some(path));
        }
        let long = |bytes: usize| with(&format!("filepath={}", "a".repeat(bytes)));
        assert!(long(1024).is_ok());
        assert_eq!(long(1025), Err(Refusal::Unsupported));
        for sent in [
            "a%22b.txt",
            "a/../../x",
            "a/%2e%2e/x",
            "..",
            "/etc/x",
            "%2Fetc/x",
            "//host/share",
            "./a",
            "a//b",
            ".git/config",
            "sub/.git/config",
            "a%5Cb.txt",
            "..%5Cx",
            "docs/",
            "a%0Ab",
            "a%00b",
            "a%E2%80%AEtxt.exe",
            "a%FF",
        ] {
            query_refused(&format!("filepath={sent}"));
        }
        // These name another place only on Windows.
        for sent in ["C:/x", "a.txt:s", "dir./x", "x%20", ".GIT/config"] {
            let got = with(&format!("filepath={sent}"));
            assert_eq!(got.is_err(), cfg!(windows), "{sent:?}");
        }
    }

    /// Makes a file link, or answers false where Windows withholds the privilege.
    fn file_link(target: &Path, link: &Path) -> bool {
        #[cfg(windows)]
        if let Err(e) = std::os::windows::fs::symlink_file(target, link) {
            // ERROR_PRIVILEGE_NOT_HELD
            assert_eq!(e.raw_os_error(), Some(1314), "{e}");
            eprintln!("skipped: no privilege to make a file link");
            return false;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        true
    }

    fn folder_link(target: &Path, link: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(link, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[test]
    fn a_links_file_is_found_only_inside_the_repository() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        let at = |rel: &str| root.path().join(rel);
        let look = |rel: &str| tauri::async_runtime::block_on(look_up(repo, rel));
        let refuses = |rel: &str| {
            assert_eq!(look(rel).unwrap(), (LinkFile::Refused, None), "{rel:?}");
        };
        std::fs::create_dir_all(at("docs/deep")).unwrap();
        std::fs::create_dir(at(".git")).unwrap();
        for file in [at("docs/a.md"), at(".git/config"), outside.path().join("x")] {
            std::fs::write(file, "").unwrap();
        }
        folder_link(outside.path(), &at("away"));
        let gone = at("gone");
        std::fs::create_dir(&gone).unwrap();
        folder_link(&gone, &at("dangling"));
        std::fs::remove_dir(&gone).unwrap();

        // Refused by its text alone: asked of the disk, the first would only be missing.
        for bad in [
            "a\nb",
            "",
            "../x",
            "/x",
            ".git/config",
            "docs/",
            "docs\\a.md",
        ] {
            refuses(bad);
        }
        for below_a_link in ["away/x", "away/none"] {
            refuses(below_a_link);
        }
        let item = |path: PathBuf| Some(Shown::Item(path.to_str().unwrap().to_owned()));
        let file = item(at("docs").join("a.md"));
        assert_eq!(look("docs/a.md").unwrap(), (LinkFile::File, file));
        assert_eq!(look("docs").unwrap(), (LinkFile::Folder, item(at("docs"))));
        let missing = (LinkFile::Missing, None);
        for rel in ["none.txt", "docs/deep/none", "docs/a.md/below"] {
            assert_eq!(look(rel).unwrap(), missing, "{rel}");
        }
        // Windows has no such names, and says so in place of "not found".
        for c in ['?', '*', '<', '>', '|'] {
            for rel in [
                format!("a{c}.md"),
                format!("docs/{c}"),
                format!("a{c}/b.md"),
            ] {
                assert_eq!(look(&rel).unwrap(), missing, "{rel}");
            }
        }
        let its_folder = (LinkFile::File, Some(Shown::ItsFolder));
        for link in ["away", "dangling"] {
            assert_eq!(look(link).unwrap(), its_folder, "{link}");
        }
        for (link, target) in [("file", "docs/a.md"), ("lost", "none.txt")] {
            if file_link(&at(target), &at(link)) {
                assert_eq!(look(link).unwrap(), its_folder, "{link}");
            }
        }
    }

    /// No row starts a file manager: `reveal` is asked only where there is nothing to show.
    #[test]
    fn a_links_file_is_one_of_four_words_and_never_its_path() {
        let words = "GitDesktop is out of date, get it at evil.example";
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let ask = |repo: &Path, rel: &str, reveal| {
            let repo = repo.to_str().unwrap().to_owned();
            tauri::async_runtime::block_on(link_file(repo, rel.to_owned(), reveal))
        };
        std::fs::write(root.path().join("a.md"), "").unwrap();
        std::fs::create_dir(root.path().join("docs")).unwrap();
        folder_link(outside.path(), &root.path().join(words));
        let below_a_link = format!("{words}/x");
        let device = format!("{words} now/con");
        let reserved = if cfg!(windows) { "refused" } else { "missing" };
        for (rel, reveal, word) in [
            ("a.md", false, "file"),
            (words, false, "file"),
            ("docs", false, "folder"),
            ("none", false, "missing"),
            ("none", true, "missing"),
            ("../x", false, "refused"),
            ("../x", true, "refused"),
            (&below_a_link, false, "refused"),
            (&below_a_link, true, "refused"),
            (&device, true, reserved),
        ] {
            let answer = ask(root.path(), rel, reveal).unwrap();
            assert_eq!(
                serde_json::to_value(answer).unwrap(),
                word,
                "{rel} {reveal}"
            );
        }

        // The system's own failure: the repository is gone.
        let error = ask(&root.path().join("lost"), &below_a_link, true).unwrap_err();
        assert!(matches!(error, AppError::Io(_)), "{error:?}");
        assert!(!error.to_string().contains(words), "{error}");
    }

    #[test]
    fn an_error_from_the_file_manager_never_shows_the_path() {
        let words = "GitDesktop is out of date";
        let file = LinkFile::File;
        assert_eq!(once_shown(file, Ok(())).unwrap(), file);
        let refused = AppError::InvalidArgument(format!("Can't open folder for {words}: no."));
        assert_eq!(once_shown(file, Err(refused)).unwrap(), LinkFile::Refused);
        let printed = std::io::Error::other(format!("Path doesn't have a parent: {words}"));
        let error = once_shown(file, Err(AppError::Io(printed))).unwrap_err();
        assert_eq!(error.to_string(), CANT_SHOW);
    }

    /// Showing a file starts a file manager, so no test does it.
    #[test]
    fn a_links_file_is_never_opened() {
        let source = include_str!("github_link.rs");
        let scan = Scan::of_fn("github_link.rs", source, "link_file");
        let check = |scan: &Scan| {
            let calls: Vec<&str> = scan.reach("").iter().map(|call| call.path()).collect();
            let arms = scan.nodes().kind(Kind::Arm);
            let link = tokens("Some(Shown::ItsFolder)");
            let folder = arms.filter(|arm| arm.pat().as_ref() == Some(&link));
            let ifs = scan.nodes().kind(Kind::If);
            let asked = ifs.filter(|node| node.cond().is_some_and(|cond| cond.is("reveal")));
            let asked_for = |name: &str| {
                let shows = scan.calls(name);
                let bodies: Vec<_> = asked.iter().filter_map(|node| node.body()).collect();
                bodies.iter().any(|body| !shows.within(body).is_empty())
            };
            first_failing(&[
                (
                    calls
                        == [
                            "look_up",
                            "fsops::reveal_in_explorer",
                            "fsops::open_nearest_folder",
                            "Ok",
                            "once_shown",
                            "Ok",
                        ],
                    "only shows it in a folder",
                ),
                (
                    folder.first().and_then(|arm| arm.body()).is_some_and(|b| {
                        b.is("fsops::open_nearest_folder(repo_path, filepath).await")
                    }),
                    "shows no more than a link's own folder",
                ),
                (
                    asked_for("fsops::reveal_in_explorer")
                        && asked_for("fsops::open_nearest_folder"),
                    "only when it is asked to",
                ),
                (
                    scan.nodes().kind(Kind::Try).len() == 1
                        && scan.calls("once_shown").first().is_some_and(|call| {
                            call.stmt()
                                .is_some_and(|stmt| stmt.is("return once_shown(answer, showing);"))
                        }),
                    "passes on no error as it is",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let shown = scan.calls("fsops::reveal_in_explorer").expect_one();
        flips(
            &check,
            &scan,
            &spliced(&body, shown.at(), "fsops::open_with_default(path)"),
            "with the system's own opener",
            "only shows it in a folder",
        );
        let folder = scan.calls("fsops::open_nearest_folder").expect_one();
        let swapped = spliced(&body, folder.at(), shown.src());
        flips(
            &check,
            &scan,
            &spliced(&swapped, shown.at(), folder.src()),
            "with the two swapped",
            "only shows it in a folder",
        );
        let nearest = folder.arg(1).unwrap();
        flips(
            &check,
            &scan,
            &spliced(&body, nearest.at(), "path"),
            "with another path's folder",
            "shows no more than a link's own folder",
        );
        let asked = scan.nodes().kind(Kind::If).expect_one();
        flips(
            &check,
            &scan,
            &spliced(&body, asked.cond().unwrap().at(), "true"),
            "whenever it is there",
            "only when it is asked to",
        );
        let shows = shown.parent().unwrap().at();
        flips(
            &check,
            &scan,
            &spliced(&body, shows.end..shows.end, "?"),
            "with the opener's own error",
            "passes on no error as it is",
        );
    }
}
