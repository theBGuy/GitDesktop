//! Native pull/merge request checkout: the PR's head is fetched into a transient
//! pinned ref (never FETCH_HEAD, which other fetches rewrite), then checked out with
//! the same git verbs the GitHub CLI's `pr checkout` runs.

use std::path::Path;

use crate::error::{AppError, AppResult};
use crate::forge::model::Provider;
use crate::git::branches::{
    branch_tip_sha, current_branch_name, eq_ignoring_case, refs_can_alias_strict,
    run_minting_write_held, stored_branch_names, stored_branch_spelling, validate_ref_name,
    without_leftover_settings,
};
use crate::git::ignored_guard::{
    check_failed, fast_forward_relation, finalize_refusal, ignored_files_in_the_way,
    subtree_refusal, up_to_date_is_settled, FastForward, SUBTREE_MERGE_REASON,
};
use crate::git::junction_guard::{self, Ff, Junctions, OwnStash, Writes};
use crate::git::ops::merge_config_names_subtree;
use crate::git::remote::{redact_url_userinfo, run_git_with_creds_once};
use crate::git::runner::{
    acquire_repo_lock, config_lock_busy, holder_label, is_config_lock_contention, run_git,
    run_git_config_write_held, run_git_raw, run_git_raw_env, run_git_raw_index_retry,
    with_config_write_lock, worktree_toplevel, GitOutput, RepoLockGuard, DEFAULT_TIMEOUT,
    LOCK_WAIT_TIMEOUT, NETWORK_LOCK_WAIT_TIMEOUT, NETWORK_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::git::worktree::{
    changed_since_confirm, checkout_pre_spawn_gate_on, divergence_error,
    exclude_if_inside_gitdesktop, on_pr_branch, probe_worktree, refuse_ambiguous_worktree_path,
    refuse_ownerless_branch_namesake_on, request_noun, resolve_worktree_path, same_wt_path,
    stdout_path, worktree_path_arg, CheckoutMode,
};
use crate::github::pr::{
    force_mode, fork_repo, is_full_lowercase_oid, is_git_worktree_path_exists, refuse_session_head,
    validate_branch, worktree_not_empty_message,
};
use crate::state::AppState;

/// Where the PR's head is fetched from: a configured remote by name, or a Bitbucket
/// fork's HTTPS clone URL.
pub(crate) enum FetchFrom {
    Remote(&'static str),
    BitbucketUrl(String),
}

/// The ref the forge serves the PR's head under.
pub(crate) enum SourceRef {
    PullHead(u64),
    MergeRequestHead(u64),
    Branch(String),
}

/// One forge's answer to "what does this PR check out", forge-neutral. The head sha
/// is deliberately absent: the fetched tip is the authority.
pub(crate) struct PrCheckoutSource {
    /// Trimmed and non-empty.
    pub head: String,
    /// Drives the local name.
    pub fork: bool,
    /// True only on explicit same-repository evidence; gates upstream tracking.
    pub same_repo: bool,
    /// Trimmed and non-empty; None is an ownerless fork when `fork`.
    pub owner: Option<String>,
    pub from: FetchFrom,
    pub source_ref: SourceRef,
}

/// The local branch a PR checks out as: `<owner>/<head>` for a fork with a known
/// owner, else the bare head. The one composition every checkout route shares.
pub(crate) fn pr_local_branch_name(head: &str, fork: bool, owner: Option<&str>) -> String {
    match owner {
        Some(owner) if fork => format!("{owner}/{head}"),
        _ => head.to_string(),
    }
}

/// The one `refs/heads/` composition, validated first: the forge supplies the name.
pub(crate) fn qualified_head_ref(name: &str) -> AppResult<String> {
    validate_ref_name(name)?;
    Ok(format!("refs/heads/{name}"))
}

/// This process's transient pin for PR `number`. The pid keeps another app instance
/// or the MCP server, which hold other network locks, off the same ref.
fn pin_ref(number: u64) -> String {
    format!(
        "refs/gitdesktop/pr-checkout/{number}-{}",
        std::process::id()
    )
}

/// The forced refspec fetching the PR's head into its pin.
fn fetch_refspec(source: &SourceRef, number: u64) -> AppResult<String> {
    let src = match source {
        SourceRef::PullHead(n) => format!("refs/pull/{n}/head"),
        SourceRef::MergeRequestHead(n) => format!("refs/merge-requests/{n}/head"),
        SourceRef::Branch(name) => qualified_head_ref(name)?,
    };
    Ok(format!("+{src}:{}", pin_ref(number)))
}

/// The head branch's remote-tracking refspec on `remote`, so the upstream the checkout
/// writes resolves instead of reading as gone.
fn tracking_refspec(remote: &str, head: &str) -> AppResult<String> {
    let src = qualified_head_ref(head)?;
    let dst = format!("refs/remotes/{remote}/{head}");
    Ok(format!("+{src}:{dst}"))
}

/// The checkout's forge. An undetected provider (github.com, GitHub
/// Enterprise or an unknown host) takes the GitHub arm, which reads through gh.
fn worktree_forge(p: Option<Provider>) -> &'static str {
    match p {
        Some(Provider::GitLab) => "GitLab",
        Some(Provider::Bitbucket) => "Bitbucket",
        Some(Provider::GitHub) | None => "GitHub",
    }
}

/// The `-c` credential entries for the fetch: a remote's through the shared funnel,
/// a Bitbucket fork URL's through that funnel's Bitbucket arm.
async fn fetch_credentials(repo_path: &str, from: &FetchFrom) -> AppResult<Vec<String>> {
    match from {
        FetchFrom::Remote(remote) => {
            crate::forge::credential_config_for_remote(repo_path, remote).await
        }
        FetchFrom::BitbucketUrl(url) => {
            Ok(if crate::forge::bitbucket::seed_git_credential().await {
                crate::forge::bitbucket::bitbucket_credential_entries(url)
            } else {
                Vec::new()
            })
        }
    }
}

/// What a checkout knows about a GitHub fork's repository beyond the PR's source. The
/// default knows nothing, as for every other head.
#[derive(Default)]
pub(crate) struct HeadRepo {
    /// The fork's clone URL, spelled like the lens remote's; None once GitHub stops naming it.
    pub url: Option<String>,
    pub maintainers_can_edit: bool,
    /// `origin`'s address when it was found to be the fork: the user's own PR, read through
    /// `upstream`. Judged by [`Wanted::origin_is_heads`] alone.
    pub origin: Option<String>,
}

/// The remote a PR's base repository is read through.
fn base_remote(src: &PrCheckoutSource) -> &str {
    match &src.from {
        FetchFrom::Remote(remote) => remote,
        FetchFrom::BitbucketUrl(_) => "origin",
    }
}

/// Whether this is upstream's own PR read through the upstream lens.
fn is_upstreams_own(src: &PrCheckoutSource) -> bool {
    !src.fork && base_remote(src) == "upstream"
}

/// The base repository's own ref of the PR's head; Bitbucket serves none.
fn own_pr_ref(src: &PrCheckoutSource) -> Option<String> {
    match src.source_ref {
        SourceRef::PullHead(n) => Some(format!("refs/pull/{n}/head")),
        SourceRef::MergeRequestHead(n) => Some(format!("refs/merge-requests/{n}/head")),
        SourceRef::Branch(_) => None,
    }
}

/// Whether `url` is a Windows path that starts at a drive, whose letter reads as a host.
fn is_drive_path(url: &str) -> bool {
    let start = url.trim().as_bytes();
    matches!(start, [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
}

/// Whether git reaches `url` over ssh, scp-style addresses included.
fn is_ssh_url(url: &str) -> bool {
    match url.trim().split_once("://") {
        Some((scheme, _)) => ["ssh", "git+ssh", "ssh+git"]
            .iter()
            .any(|ssh| scheme.eq_ignore_ascii_case(ssh)),
        None => !is_drive_path(url) && url.split('/').next().is_some_and(|h| h.contains(':')),
    }
}

/// The name `host` is compared by: a public forge's second ssh host, for networks that
/// block port 22, is that forge.
fn forge_host(host: String) -> String {
    let forge = match host.as_str() {
        "ssh.github.com" => "github.com",
        "altssh.gitlab.com" => "gitlab.com",
        "altssh.bitbucket.org" => "bitbucket.org",
        _ => return host,
    };
    forge.to_string()
}

/// Whether `host`, as [`forge_host`] names it, is a public forge's, and so one server.
fn is_public_forge(host: &str) -> bool {
    host == "github.com" || crate::forge::provider_for_host(host).is_some()
}

/// The port `url` spells, None without one.
fn spelled_port(url: &str) -> Option<String> {
    let authority = crate::forge::remote_authority(url)?;
    let host = crate::forge::remote_host(url)?;
    let port = authority.strip_prefix(&host)?.strip_prefix(':')?;
    Some(port.to_string())
}

/// An http(s) address's port, None where it is the scheme's own; None for any other address.
fn web_port(url: &str) -> Option<Option<String>> {
    let (scheme, _) = url.trim().split_once("://")?;
    let default = match scheme.to_ascii_lowercase().as_str() {
        "http" => "80",
        "https" => "443",
        _ => return None,
    };
    Some(spelled_port(url).filter(|port| port != default))
}

/// Whether the ports of two addresses tell their servers apart: of two web addresses, a
/// port one has and the other hasn't; of two ssh ones only two spelled ports, since an ssh
/// config can set the one that isn't. ssh and web have ports of their own.
fn ports_differ(a: &str, b: &str) -> bool {
    if let (Some(a), Some(b)) = (web_port(a), web_port(b)) {
        return a != b;
    }
    let both_ssh = is_ssh_url(a) && is_ssh_url(b);
    let ports = spelled_port(a).zip(spelled_port(b));
    both_ssh && ports.is_some_and(|(a, b)| a != b)
}

/// Whether two remote URLs name one repository: equal text, or one server and one path, case
/// ignored. `host_aliases` compares the path alone where a side is an ssh address whose host
/// can be the user's own name for another, from their ssh config; a public forge's never is.
pub(crate) fn same_repository_url(a: &str, b: &str, host_aliases: bool) -> bool {
    if a.trim() == b.trim() {
        return true;
    }
    let identity = |url| {
        let (host, path) = crate::forge::remote_identity(url)?;
        Some((forge_host(host), path))
    };
    let (Some((a_host, a_path)), Some((b_host, b_path))) = (identity(a), identity(b)) else {
        return false;
    };
    let one_forge = a_host == b_host && is_public_forge(&a_host) && is_ssh_url(a) && is_ssh_url(b);
    // A public forge's two ssh hosts listen on different ports.
    if !one_forge && ports_differ(a, b) {
        return false;
    }
    let can_be_alias = |url: &str, host: &str| is_ssh_url(url) && !is_public_forge(host);
    let on_disk = is_drive_path(a) || is_drive_path(b);
    let alias = host_aliases && !on_disk && (can_be_alias(a, &a_host) || can_be_alias(b, &b_host));
    (alias || a_host == b_host) && a_path.eq_ignore_ascii_case(&b_path)
}

/// Whose an existing local branch is, by what it tracks and where it is pushed.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Whose {
    ThisPrs,
    /// Not this PR's.
    Anothers,
    Unknown,
}

/// Where the config says a branch is pushed.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Pushed<'t> {
    ToHead,
    /// Somewhere else, by the branch's own `pushRemote`: a remote's name or a URL.
    Elsewhere(&'t str),
    /// Somewhere else than the head its remote fetches from, by that remote's push addresses.
    ElsewhereByRemote,
}

/// A configured remote, its addresses as git uses them: every rewrite in the config applied.
#[derive(Debug, PartialEq)]
struct Remote {
    name: String,
    /// The fetch address; None for a remote without one.
    fetch: Option<String>,
    /// Every push address: git pushes to all of them.
    pushes: Vec<String>,
}

impl Remote {
    /// Where it fetches from. git takes the name of a remote without an address for one.
    fn address(&self) -> &str {
        self.fetch.as_deref().unwrap_or(&self.name)
    }
}

/// Every configured remote, and each of `addresses` as git would use it, named by its own text.
/// Asked of git each time, since a stale address would prove a branch the PR's, and in one
/// listing, since `get-url --push` prints only the first of several push addresses.
async fn read_remotes(
    repo_path: &str,
    unused: &str,
    addresses: &[String],
) -> AppResult<(Vec<Remote>, Vec<Remote>)> {
    // git lists an address as it does a remote's once it is one, named `unused` and a number: no
    // configured name may start so. The environment carries it, since it can hold a password and
    // every program here can read a command line.
    let variable = |i: usize| format!("GITDESKTOP_ADDRESS_{i}");
    let variables: Vec<String> = (0..addresses.len()).map(variable).collect();
    let named = variables.iter().enumerate();
    let mut argv: Vec<String> = named
        .map(|(i, variable)| format!("--config-env=remote.{unused}{i}.url={variable}"))
        .collect();
    argv.extend(["remote", "-v"].map(String::from));
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    let values = addresses.iter().map(String::as_str);
    let env: Vec<(&str, &str)> = variables.iter().map(String::as_str).zip(values).collect();
    let out = run_git_raw_env(Some(repo_path), &argv, &env, DEFAULT_TIMEOUT).await?;
    // Its error has stderr alone: what git listed before it failed can hold a password.
    let out = out.exit_verdict()?;
    let mut remotes = parse_remotes(&out.stdout_lossy())?;
    let mut raw = Vec::new();
    for (i, at) in addresses.iter().enumerate() {
        let name = format!("{unused}{i}");
        if let Some(found) = remotes.iter().position(|remote| remote.name == name) {
            let name = at.clone();
            raw.push(Remote {
                name,
                ..remotes.remove(found)
            });
        }
    }
    Ok((remotes, raw))
}

/// Whether `addresses` are all one repository's. Each is held against every other: an ssh host
/// can be the user's own name for any host, so two forges can both pass for it.
fn is_one_place(addresses: &[String]) -> bool {
    let is_all = |a: &String| addresses.iter().all(|b| same_repository_url(a, b, true));
    addresses.iter().all(is_all)
}

/// Whether pushes to `addresses`, one remote's, all go to one repository that `is_there`
/// answers for. git lists none for a remote without an address, which proves nothing.
fn all_push_to(addresses: &[String], is_there: impl Fn(&str) -> bool) -> bool {
    !addresses.is_empty() && is_one_place(addresses) && addresses.iter().all(|at| is_there(at))
}

/// The remotes of a `git remote -v` listing: a name, a tab, an address and its kind, which
/// ends the line but for a partial clone's filter. Without an address nothing follows the
/// tab, and an address can hold the kinds' own words. Any other line is an error.
fn parse_remotes(text: &str) -> AppResult<Vec<Remote>> {
    // Without the line itself: an address can hold a password.
    let unread = || {
        let what = "Couldn't read this repository's remotes from git's list of them.";
        AppError::Command(what.to_string())
    };
    let filtered = |rest: &str| {
        let (address, _) = rest.strip_suffix(']')?.rsplit_once(" (fetch) [")?;
        Some(address.to_string())
    };
    let mut remotes: Vec<Remote> = Vec::new();
    for line in text.lines() {
        let (name, rest) = line.split_once('\t').ok_or_else(unread)?;
        if remotes.last().is_none_or(|last| last.name != name) {
            remotes.push(Remote {
                name: name.to_string(),
                fetch: None,
                pushes: Vec::new(),
            });
        }
        // git lists a remote's lines together.
        let Some(remote) = remotes.last_mut() else {
            return Err(unread());
        };
        if let Some(address) = rest.strip_suffix(" (push)") {
            remote.pushes.push(address.to_string());
        } else if let Some(address) = rest.strip_suffix(" (fetch)") {
            remote.fetch = Some(address.to_string());
        } else if let Some(address) = filtered(rest) {
            remote.fetch = Some(address);
        } else if !rest.is_empty() {
            return Err(unread());
        }
    }
    Ok(remotes)
}

/// The ways to push to the repository a branch tracks by its address.
pub(crate) struct WaysThere {
    /// The remotes that fetch from there, each with whether every push to it goes there too.
    pub remotes: Vec<(String, bool)>,
    /// Whether git pushes the address itself there, which a `pushInsteadOf` can change; false
    /// where git can't be asked. The address can hold a password all the same.
    pub by_address: bool,
}

/// The ways to the repository at `address`, as git reads it. A push over an ssh alias of the
/// host counts: on what fetches from there, it is the user's own name for the same place.
pub(crate) async fn ways_to_repository(repo_path: &str, address: &str) -> AppResult<WaysThere> {
    let config = read_config(repo_path).await?;
    let t = Tracking::list(repo_path, config, vec![address.to_string()]).await?;
    let tracked = t.url_of(address);
    let is_there = |at: &str, host_aliases| {
        tracked.is_some_and(|tracked| same_repository_url(at, tracked, host_aliases))
    };
    let pushes_there = |remote: &Remote| all_push_to(&remote.pushes, |at| is_there(at, true));
    let named = t.remotes.iter();
    Ok(WaysThere {
        remotes: named
            .filter(|remote| is_there(remote.address(), false))
            .map(|remote| (remote.name.clone(), pushes_there(remote)))
            .collect(),
        by_address: t.addresses.first().is_some_and(pushes_there),
    })
}

/// The whole config. A failed listing is an error, never "tracks nothing".
async fn read_config(repo_path: &str) -> AppResult<Vec<(String, String)>> {
    let list = ["config", "-z", "--list"];
    let out = run_git(Some(repo_path), &list, DEFAULT_TIMEOUT).await?;
    Ok(parse_config_listing(&out.stdout_lossy()))
}

/// One reading of the config listing and the remotes.
struct Tracking {
    config: Vec<(String, String)>,
    remotes: Vec<Remote>,
    /// The addresses the config holds in a remote's place, each named by its own text: git
    /// rewrites them as it does a remote's. Never among `remotes`, whose names a user knows.
    addresses: Vec<Remote>,
}

impl Tracking {
    /// The reading the branches `judged` are judged by, in any letter case.
    async fn read(repo_path: &str, judged: &[&str]) -> AppResult<Self> {
        let config = read_config(repo_path).await?;
        Self::of(repo_path, config, judged).await
    }

    /// [`Tracking::read`] over a config already listed.
    async fn of(
        repo_path: &str,
        config: Vec<(String, String)>,
        judged: &[&str],
    ) -> AppResult<Self> {
        let mut addresses: Vec<String> = Vec::new();
        for (key, value) in &config {
            let branch = key.strip_prefix("branch.").and_then(|b| b.rsplit_once('.'));
            let is_judged = branch.is_some_and(|(name, key)| {
                ["remote", "pushremote"].contains(&key)
                    && judged.iter().any(|branch| eq_ignoring_case(branch, name))
            });
            let is_wanted = is_judged || key == "remote.pushdefault";
            if is_wanted && !value.is_empty() && value != "." && !addresses.contains(value) {
                addresses.push(value.clone());
            }
        }
        Self::list(repo_path, config, addresses).await
    }

    /// The remotes beside `config`, and those of `addresses` that name none. One with a control
    /// character is left out, since no listing could hold it, and so proves nothing.
    async fn list(
        repo_path: &str,
        config: Vec<(String, String)>,
        mut addresses: Vec<String>,
    ) -> AppResult<Self> {
        // The whole section: one address can start with another and a dot.
        let names_remote = |at: &str| {
            let sections = config.iter().filter_map(|(key, _)| key.rsplit_once('.'));
            let mut named = sections.filter_map(|(section, _)| section.strip_prefix("remote."));
            named.any(|name| name == at)
        };
        addresses.retain(|at| !at.contains(char::is_control) && !names_remote(at));
        let is_taken = |start: &str| config.iter().any(|(key, _)| key.starts_with(start));
        let mut unused = "gitdesktop-address-".to_string();
        while is_taken(&format!("remote.{unused}")) {
            unused.push('-');
        }
        let (remotes, addresses) = read_remotes(repo_path, &unused, &addresses).await?;
        Ok(Self {
            config,
            remotes,
            addresses,
        })
    }

    /// Every value of `branch.<name>.<key>`, in config order; `key` is lowercase, as listed.
    fn of_branch(&self, name: &str, key: &str) -> Vec<&str> {
        let key = format!("branch.{name}.{key}");
        let mine = self.config.iter().filter(|(k, _)| *k == key);
        mine.map(|(_, v)| v.as_str()).collect()
    }

    fn push_default(&self) -> Option<&str> {
        let set = self.config.iter().rfind(|(k, _)| k == "remote.pushdefault");
        set.map(|(_, v)| v.as_str())
    }

    /// The branch name of every key that says where a branch belongs, in config order; any
    /// other key can be left over from a branch that is gone. The name ends at the key's last
    /// dot, since it can hold dots of its own.
    fn configured(&self) -> impl Iterator<Item = &str> {
        let keys = self.config.iter().map(|(key, _)| key.as_str());
        let named = keys.filter_map(|key| key.strip_prefix("branch.")?.rsplit_once('.'));
        named
            .filter(|(_, key)| ["remote", "merge", "pushremote"].contains(key))
            .map(|(name, _)| name)
    }

    /// The spelling the branch `asked`, listed as `listed`, goes by, which can be a third one:
    /// of those with a whole upstream the one that `speaks` least for the PR, so that none against
    /// it stays hidden, then the first with any key of [`Tracking::configured`], else HEAD's.
    fn spelling<'a>(
        &'a self,
        asked: &'a str,
        listed: &'a str,
        current: Option<&'a str>,
        speaks: impl Fn(&str) -> u8,
    ) -> &'a str {
        let is_set = |name: &&str| self.configured().any(|set| set == *name);
        let same = |name: &&str| eq_ignoring_case(name, asked);
        let by_config = || {
            let named = [asked, listed].into_iter().filter(is_set);
            named.chain(self.configured().filter(same))
        };
        by_config()
            .filter(|name| self.upstream(name).is_some())
            .min_by_key(|name| speaks(name))
            .or_else(|| by_config().next())
            .or(current.filter(same))
            .unwrap_or(listed)
    }

    /// `branch.<name>`'s upstream, as (remote, merge): of several `merge` values the first,
    /// as git's own `@{upstream}` answers. None when a key is missing.
    fn upstream(&self, name: &str) -> Option<(&str, &str)> {
        let remote = self.of_branch(name, "remote").pop()?;
        let merge = self.of_branch(name, "merge").first().copied()?;
        (!remote.is_empty() && !merge.is_empty()).then_some((remote, merge))
    }

    fn remote(&self, name: &str) -> Option<&Remote> {
        self.remotes.iter().find(|remote| remote.name == name)
    }

    /// What git makes of a `branch.<b>.remote` value, a remote's name or a URL.
    fn read_as(&self, value: &str) -> Option<&Remote> {
        let raw = || self.addresses.iter().find(|raw| raw.name == value);
        self.remote(value).or_else(raw)
    }

    /// The address git fetches from for a `branch.<b>.remote` value, a remote's name or a URL;
    /// None for one git lists nothing for, which is no repository's then.
    fn url_of(&self, value: &str) -> Option<&str> {
        self.read_as(value).map(Remote::address)
    }

    /// Whether `branch.<name>.pushRemote` only repeats the URL in `.remote`, as gh writes
    /// it: git pushes to the same place without it, and the app's Push takes no URL there.
    /// Under a `remote.pushDefault` it is what keeps the push off that remote. Whether it may
    /// go is [`LocalBranch::repeats_push_url`]'s to say.
    fn repeats_push_url(&self, name: &str) -> bool {
        let push = self.of_branch(name, "pushremote");
        self.push_default().is_none()
            && push.len() == 1
            && self.of_branch(name, "remote").last() == push.first()
            && self.remote(push[0]).is_none()
    }
}

/// `git config -z --list` as (key, value); a valueless entry reads as empty.
fn parse_config_listing(text: &str) -> Vec<(String, String)> {
    let entries = text.split('\0').filter(|entry| !entry.is_empty());
    entries
        .map(|entry| entry.split_once('\n').unwrap_or((entry, "")))
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

/// The branch a `branch.<b>.merge` value names: git reads a bare name as one. None for a
/// ref that is no branch.
fn merge_branch(merge: &str) -> Option<&str> {
    match merge.strip_prefix("refs/heads/") {
        None if merge.starts_with("refs/") => None,
        branch => branch.or(Some(merge)),
    }
}

/// The branch `name`'s upstream names, whatever remote it is on; None for a ref that is no
/// branch, and without an upstream.
pub(crate) async fn upstream_branch(repo_path: &str, name: &str) -> AppResult<Option<String>> {
    let tracking = Tracking::read(repo_path, &[]).await?;
    let merge = tracking.upstream(name).map(|(_, merge)| merge);
    Ok(merge.and_then(merge_branch).map(str::to_string))
}

/// A name a PR can check out as, and the local branch that has it.
struct Candidate {
    /// A spelling git reads the branch by: `settings` where it does.
    name: String,
    /// The spelling [`Tracking::spelling`] picks, which the branch's config is under.
    settings: String,
    /// HEAD is on it, under any spelling.
    open: bool,
    /// None when no branch has the name.
    whose: Option<Whose>,
    /// What the branch is only another name for ([`stands_for`]).
    stands_for: Option<String>,
    /// HEAD's branch before its first commit: no ref has the name, yet it is taken.
    unborn: bool,
    /// [`Wanted::is_undecided`].
    undecided: bool,
}

/// One reading of everything the choice of a local branch rests on.
struct Candidates {
    tracking: Tracking,
    heads: Vec<String>,
    /// HEAD's branch; None when detached.
    current: Option<String>,
    /// Whether two spellings that differ in letter case alone are one branch here. Read
    /// only where such a pair can decide ([`turns_on_case`]), else false.
    refs_alias: bool,
    bare: Candidate,
    prefixed: Option<Candidate>,
}

/// The branch, or other ref, that `name` is only another name for: a symbolic ref, through
/// which an update moves or makes that one. git lists no branch for one whose target is
/// missing. A name no branch can have stands for nothing.
async fn stands_for(repo_path: &str, name: &str) -> AppResult<Option<String>> {
    let Ok(full) = qualified_head_ref(name) else {
        return Ok(None);
    };
    let read = ["symbolic-ref", "-q", full.as_str()];
    let out = run_git_raw(Some(repo_path), &read, DEFAULT_TIMEOUT).await?;
    if out.code == 1 {
        return Ok(None);
    }
    let target = git_verdict(out)?.stdout_lossy().trim().to_string();
    let branch = target.strip_prefix("refs/heads/");
    Ok(Some(branch.unwrap_or(&target).to_string()))
}

/// Whether git can't keep a new branch `name` beside `head`: a ref is a path, so no branch
/// can be the folder of another, and where refs can alias letter case keeps no two apart,
/// folded as [`eq_ignoring_case`] does. `name` itself never counts.
fn blocks(head: &str, name: &str, refs_alias: bool) -> bool {
    let path = |name: &str| match refs_alias {
        true => name.chars().flat_map(char::to_lowercase).collect(),
        false => name.to_string(),
    };
    let inside = |inner: &str, outer: &str| {
        let rest = inner.strip_prefix(outer);
        rest.is_some_and(|rest| rest.starts_with('/'))
    };
    let (a, b): (String, String) = (path(head), path(name));
    head != name && (a == b || inside(&a, &b) || inside(&b, &a))
}

/// The branch of `heads` that [`blocks`] a new branch `name`.
fn in_the_way<'a>(heads: &'a [String], name: &str, refs_alias: bool) -> Option<&'a str> {
    let mut heads = heads.iter().map(String::as_str);
    heads.find(|head| blocks(head, name, refs_alias))
}

/// Whether `other`, a branch's name or one the config holds, counts for the branch `asked`
/// only where refs can alias.
fn turns_on_case(other: &str, asked: &str) -> bool {
    blocks(other, asked, true) && !blocks(other, asked, false)
}

/// The local branch a PR checks out as.
#[derive(Debug)]
pub(crate) struct LocalBranch {
    pub(crate) name: String,
    /// Whether the branch existed when it was chosen: the choice holds only while that does.
    pub(crate) existed: bool,
    /// A fork's bare name with nothing proving it the PR's, taken for want of an owner.
    ownerless: bool,
    /// The branch of a PR on `origin`, whose `pushRemote` only repeats its `remote` URL. The
    /// app's Push looks for a branch's PR on `origin` alone: for one read through `upstream`
    /// it finds none, and only that value keeps it from pushing to the user's own branch.
    repeats_push_url: bool,
    /// `remote.pushDefault` is set in some scope.
    has_push_default: bool,
}

/// Which checkout a branch is for.
#[derive(Clone, Copy, PartialEq)]
enum Target {
    /// The open working tree, where the user can be on one of the two names already.
    Open,
    Worktree,
}

/// A PR looking for its local branch.
struct Wanted<'a> {
    repo_path: &'a str,
    noun: &'a str,
    src: &'a PrCheckoutSource,
    head: &'a HeadRepo,
}

impl Wanted<'_> {
    /// Whether `value`, a remote's name or a URL, is the PR's base repository.
    fn is_base(&self, t: &Tracking, value: &str) -> bool {
        self.is_remotes(t, value, base_remote(self.src))
    }

    /// Whether `value`, a remote's name or a URL, is the repository of the remote `name`.
    fn is_remotes(&self, t: &Tracking, value: &str, name: &str) -> bool {
        let both = t.url_of(value).zip(t.url_of(name));
        value == name || both.is_some_and(|(a, b)| same_repository_url(a, b, false))
    }

    /// Whether `name` is the PR's plain name, in any letter case, and not `<owner>/<head>`.
    fn is_plain(&self, name: &str) -> bool {
        eq_ignoring_case(name, &self.src.head)
    }

    /// Whether nothing tells whose `<owner>/<head>` is: its upstream speaks against it, or its
    /// own `pushRemote` sends it anywhere but to the head, where the next push would publish the
    /// PR's commits. The plain name has rules of its own.
    fn is_undecided(&self, t: &Tracking, name: &str) -> bool {
        let is_sent_away = || matches!(self.pushed(t, name), Some(Pushed::Elsewhere(_)));
        !self.is_plain(name) && (self.is_undecided_by_upstream(t, name) || is_sent_away())
    }

    /// Whether `<owner>/<head>` tracks its own name, as a branch somebody pushed under it does,
    /// or a branch of `origin` or of the PR's base repository, which would take its next push.
    fn is_undecided_by_upstream(&self, t: &Tracking, name: &str) -> bool {
        if self.whose_by_upstream(t, name) == Whose::ThisPrs {
            return false;
        }
        let upstream = t.upstream(name);
        let branch = upstream.and_then(|(remote, merge)| Some((remote, merge_branch(merge)?)));
        branch.is_some_and(|(remote, branch)| {
            branch == name || self.is_remotes(t, remote, "origin") || self.is_base(t, remote)
        })
    }

    /// How far the config under the spelling `name` speaks for the branch being the PR's.
    fn speaks(&self, t: &Tracking, name: &str) -> u8 {
        match self.whose(t, name) {
            _ if self.is_undecided(t, name) => 0,
            Whose::Anothers => 1,
            Whose::Unknown => 2,
            Whose::ThisPrs => 3,
        }
    }

    /// Whether `origin` is the PR's own repository, the user's fork. Only at the address that
    /// was found so: a remote can be pointed elsewhere while the PR is being fetched.
    fn origin_is_heads(&self, t: &Tracking) -> bool {
        let now = t.remote("origin").map(Remote::address);
        let both = now.zip(self.head.origin.as_deref());
        both.is_some_and(|(now, found)| same_repository_url(now, found, false))
    }

    /// Whether the PR's head is on `origin`, where a branch of its name is the user's own copy
    /// of it unless the config says otherwise.
    fn is_on_origin(&self, t: &Tracking) -> bool {
        match self.src.fork {
            true => self.origin_is_heads(t),
            false => base_remote(self.src) == "origin",
        }
    }

    /// Whether `value`, a remote's name or a URL, fetches from the PR's head's repository.
    fn is_heads(&self, t: &Tracking, value: &str) -> bool {
        t.url_of(value).is_some_and(|at| self.is_heads_at(t, at))
    }

    /// Whether the address `at` is by itself the repository the PR's head is in. A fork nothing
    /// names matches none. `origin`'s own address counts beside the user's own fork's, since it
    /// can hold a name from before a rename, but as it is: its host can be an ssh alias.
    fn is_heads_at(&self, t: &Tracking, at: &str) -> bool {
        let is_at = |place: Option<&str>, host_aliases| {
            place.is_some_and(|place| same_repository_url(at, place, host_aliases))
        };
        if !self.src.fork {
            return is_at(t.url_of(base_remote(self.src)), false);
        }
        let origin = t.url_of("origin").filter(|_| self.origin_is_heads(t));
        is_at(self.head.url.as_deref(), true) || is_at(origin, false)
    }

    /// Whether every push to `value`, a remote's name or a URL, goes to the PR's head. Each
    /// address is held against the head itself: what `value` fetches from can pass for more
    /// than one place.
    fn pushes_to_head(&self, t: &Tracking, value: &str) -> bool {
        let there = |remote: &Remote| all_push_to(&remote.pushes, |at| self.is_heads_at(t, at));
        t.read_as(value).is_some_and(there)
    }

    /// Whether `name` tracks the PR's own ref on its base repository.
    fn tracks_own_ref(&self, t: &Tracking, name: &str) -> bool {
        let own = own_pr_ref(self.src);
        t.upstream(name)
            .is_some_and(|(remote, merge)| own.as_deref() == Some(merge) && self.is_base(t, remote))
    }

    /// Where the config says `name` is pushed, its own `pushRemote` first; None where it says
    /// nothing. What a checkout can leave on the branch it made, and what belongs to every
    /// branch, never counts against one, or a second checkout would leave the first one's.
    fn pushed<'t>(&self, t: &'t Tracking, name: &str) -> Option<Pushed<'t>> {
        let remote = t.of_branch(name, "remote").pop();
        let own = t.of_branch(name, "pushremote").pop();
        if let Some(own) = own {
            // Nowhere, and git asks no push default then.
            if own.is_empty() || own == "." {
                return None;
            }
            if self.pushes_to_head(t, own) {
                return Some(Pushed::ToHead);
            }
            // gh writes the remote as `pushRemote` too: under the plain name for the PR's own ref
            // or a remote of the head, and a renamed fork leaves any under `<owner>/<head>`.
            let can_be_checkouts =
                || !self.is_plain(name) || self.tracks_own_ref(t, name) || self.is_heads(t, own);
            if remote != Some(own) || !can_be_checkouts() {
                return Some(Pushed::Elsewhere(own));
            }
        }
        if is_upstreams_own(self.src) {
            return None;
        }
        let default = t.push_default();
        // git asks the default only for a branch without a `pushRemote`.
        if own.is_none() && default.is_some_and(|default| self.pushes_to_head(t, default)) {
            return Some(Pushed::ToHead);
        }
        let remote = remote?;
        match (self.is_heads(t, remote), self.pushes_to_head(t, remote)) {
            (false, true) if default.is_none() => Some(Pushed::ToHead),
            (true, false) if !self.is_on_origin(t) => Some(Pushed::ElsewhereByRemote),
            _ => None,
        }
    }

    /// Whose the existing branch `name` is. Where the user pushes the plain name outranks what
    /// it tracks: at the PR's head it is the PR's, and anywhere else it isn't. Any other name git
    /// pushes under that name, never to the PR's branch.
    fn whose(&self, t: &Tracking, name: &str) -> Whose {
        let pushed = self.pushed(t, name).filter(|_| self.is_plain(name));
        match pushed {
            Some(Pushed::ToHead) if name == self.src.head => Whose::ThisPrs,
            Some(Pushed::Elsewhere(_) | Pushed::ElsewhereByRemote) => Whose::Anothers,
            _ => self.whose_by_upstream(t, name),
        }
    }

    /// Whose `name` is by its upstream alone: one that tracks its own name anywhere but at the
    /// PR's head is somebody else's, and the rest proves nothing.
    fn whose_by_upstream(&self, t: &Tracking, name: &str) -> Whose {
        let Some((remote, merge)) = t.upstream(name) else {
            return Whose::Unknown;
        };
        if self.tracks_own_ref(t, name) {
            return Whose::ThisPrs;
        }
        if merge.starts_with("refs/pull/") || merge.starts_with("refs/merge-requests/") {
            return Whose::Anothers;
        }
        let branch = merge_branch(merge);
        if branch == Some(self.src.head.as_str()) && self.is_heads(t, remote) {
            return Whose::ThisPrs;
        }
        if branch == Some(name) {
            Whose::Anothers
        } else {
            Whose::Unknown
        }
    }

    /// The local branch `asked` reaches. One that is only another name for a ref is never the
    /// PR's, whatever its own config says.
    async fn candidate(
        &self,
        t: &Tracking,
        heads: &[String],
        current: Option<&str>,
        refs_alias: bool,
        asked: String,
    ) -> AppResult<Candidate> {
        let is_listed = |name: &str| heads.iter().any(|head| head == name);
        let one = |name: &&str| *name == asked || (refs_alias && eq_ignoring_case(name, &asked));
        let on = current.filter(one);
        let listed = if is_listed(&asked) {
            asked.clone()
        } else if branch_tip_sha(self.repo_path, &asked).await?.is_some() {
            stored_branch_spelling(self.repo_path, &asked).await?
        } else {
            // A listed branch that `asked` doesn't reach is packed under another spelling: it
            // is in the way of a new one, not this one.
            let unborn = on.filter(|name| !is_listed(name));
            let name = unborn.unwrap_or(&asked).to_string();
            let stands_for = match unborn {
                Some(_) => None,
                None => stands_for(self.repo_path, &name).await?,
            };
            let anothers = stands_for.as_ref().map(|_| Whose::Anothers);
            let whose = unborn.map(|_| Whose::Unknown).or(anothers);
            return Ok(Candidate {
                undecided: whose.is_some() && self.is_undecided(t, &name),
                settings: name.clone(),
                name,
                open: unborn.is_some(),
                whose,
                stands_for,
                unborn: unborn.is_some(),
            });
        };
        let settings = match refs_alias {
            true => t.spelling(&asked, &listed, current, |name| self.speaks(t, name)),
            false => asked.as_str(),
        };
        // git reads a loose branch by any spelling, a packed one by the listed one alone.
        let reads = settings == asked
            || is_listed(settings)
            || branch_tip_sha(self.repo_path, settings).await?.is_some();
        let name = if reads { settings } else { listed.as_str() };
        let stands_for = stands_for(self.repo_path, name).await?;
        let whose = match stands_for {
            Some(_) => Whose::Anothers,
            None => self.whose(t, settings),
        };
        Ok(Candidate {
            undecided: self.is_undecided(t, settings),
            whose: Some(whose),
            stands_for,
            name: name.to_string(),
            settings: settings.to_string(),
            open: on.is_some(),
            unborn: false,
        })
    }

    async fn candidates(&self) -> AppResult<Candidates> {
        let head = self.src.head.as_str();
        let owner = self.src.owner.as_deref();
        let prefixed = owner.map(|_| pr_local_branch_name(head, true, owner));
        let asked: Vec<&str> = [Some(head), prefixed.as_deref()]
            .into_iter()
            .flatten()
            .collect();
        let tracking = Tracking::read(self.repo_path, &asked).await?;
        let heads = stored_branch_names(self.repo_path).await?;
        let current = current_branch_name(self.repo_path).await?;
        let by_case = |name: &str| asked.iter().any(|asked| turns_on_case(name, asked));
        let listed = heads.iter().chain(&current).map(String::as_str);
        let refs_alias = listed.chain(tracking.configured()).any(by_case)
            && refs_can_alias_strict(self.repo_path).await?;
        let on = current.as_deref();
        let read = |name| self.candidate(&tracking, &heads, on, refs_alias, name);
        let bare = read(head.to_string()).await?;
        let prefixed = match prefixed {
            Some(name) => Some(read(name).await?),
            None => None,
        };
        Ok(Candidates {
            tracking,
            heads,
            current,
            refs_alias,
            bare,
            prefixed,
        })
    }

    /// Why `c` can't be used: its upstream, or where it is pushed when its upstream alone would
    /// have let it through. `undecided` is an [`Wanted::is_undecided`] one: somebody else's, or
    /// one an earlier checkout made.
    fn refusal(&self, t: &Tracking, c: &Candidate, undecided: bool) -> AppError {
        let (noun, name) = (self.noun, &c.name);
        let by_upstream = match self.whose_by_upstream(t, &c.settings) {
            _ if undecided => self.is_undecided_by_upstream(t, &c.settings),
            Whose::ThisPrs => false,
            Whose::Anothers => true,
            Whose::Unknown => !self.is_on_origin(t),
        };
        let what = match (self.pushed(t, &c.settings), t.upstream(&c.settings)) {
            (Some(Pushed::Elsewhere(push)), _) if !by_upstream => {
                Some(format!("is pushed to {}", redact_url_userinfo(push)))
            }
            (_, Some((remote, merge))) => {
                let branch = merge_branch(merge).unwrap_or(merge.trim_start_matches("refs/"));
                let shown = redact_url_userinfo(remote);
                Some(match t.remote(remote) {
                    Some(_) => format!("tracks {shown}/{branch}"),
                    None => format!("tracks {branch} at {shown}"),
                })
            }
            _ => None,
        };
        let what = match what {
            Some(what) if undecided => {
                format!("{what}, so GitDesktop can't tell that it's this {noun}'s branch")
            }
            Some(what) => format!("{what}, so it isn't this {noun}'s branch"),
            None => format!("tracks nothing that shows it is this {noun}'s branch"),
        };
        let it = if undecided { "it" } else { "yours" };
        AppError::InvalidArgument(format!(
            "Your branch {name} {what}. Rename {it}, then check out again. Nothing was checked out."
        ))
    }

    /// The bare head name wherever it is the PR's or safe to take, else `<owner>/<head>`.
    /// Whose head it is decides what is safe: on `origin` the name is the user's own copy
    /// unless it is another's; upstream's own PR needs it free or proven, since a
    /// never-pushed branch of the user's would move; a fork's PR needs it proven. An
    /// `<owner>/<head>` that is the PR's and may be used goes before an unproven bare name, an
    /// open one before a proven one too, and a worktree takes a fork's bare name only for want of
    /// an owner. The `Err` is a refusal.
    fn choose(&self, c: &Candidates, target: Target) -> Result<LocalBranch, AppError> {
        let (src, t) = (self.src, &c.tracking);
        let takes_bare = self.takes_bare(c, target);
        let prefixed = c.prefixed.as_ref().filter(|_| !takes_bare);
        let taken = prefixed.unwrap_or(&c.bare);
        let name = taken.name.as_str();
        if let Some(target) = &taken.stands_for {
            return Err(AppError::InvalidArgument(format!(
                "Your branch {name} is another name for {target}, so this would change {target}. Remove that name, then check out again. Nothing was checked out."
            )));
        }
        if !takes_bare && prefixed.is_none_or(|prefixed| prefixed.undecided) {
            return Err(self.refusal(t, taken, prefixed.is_some()));
        }
        if taken.unborn {
            return Err(AppError::InvalidArgument(format!(
                "Your branch {name} has no commits yet, so it isn't this {}'s branch. Rename yours, then check out again. Nothing was checked out.",
                self.noun
            )));
        }
        let other = in_the_way(&c.heads, name, c.refs_alias).filter(|_| taken.whose.is_none());
        if let Some(other) = other {
            return Err(AppError::InvalidArgument(format!(
                "You have a branch named {other}, and git can't keep {name} beside it. Rename {other}, then check out again. Nothing was checked out."
            )));
        }
        Ok(LocalBranch {
            repeats_push_url: base_remote(src) == "origin"
                && taken.whose == Some(Whose::ThisPrs)
                && t.repeats_push_url(name),
            has_push_default: t.push_default().is_some(),
            ownerless: self.is_ownerless(c),
            existed: taken.whose.is_some(),
            name: name.to_string(),
        })
    }

    /// Whether nothing but its name makes the bare branch a fork's, whose owner isn't known.
    fn is_ownerless(&self, c: &Candidates) -> bool {
        let proven = c.bare.whose == Some(Whose::ThisPrs);
        self.src.fork && !self.is_on_origin(&c.tracking) && !proven && c.prefixed.is_none()
    }

    /// Whether [`Wanted::choose`] looks at the bare head name, and not at `<owner>/<head>`.
    fn takes_bare(&self, c: &Candidates, target: Target) -> bool {
        let (src, t) = (self.src, &c.tracking);
        let on_bare = c.bare.whose;
        let proven = on_bare == Some(Whose::ThisPrs);
        let on_origin = self.is_on_origin(t);
        // One set to push elsewhere is refused where it is taken, so it holds nothing back.
        let usable = c.prefixed.as_ref().filter(|p| !p.undecided);
        let is_prs = usable.is_some_and(|p| p.whose == Some(Whose::ThisPrs));
        let stays = target == Target::Open
            && usable.is_some_and(|p| p.open)
            && ((src.fork && !on_origin) || is_prs);
        let by_owner = target == Target::Worktree && src.fork && c.prefixed.is_some();
        let is_free = match on_origin {
            true => on_bare != Some(Whose::Anothers),
            false => is_upstreams_own(src) && on_bare.is_none(),
        };
        !stays && !by_owner && (proven || self.is_ownerless(c) || (is_free && !is_prs))
    }

    /// The configured remote a GitHub fork's head branch can be tracked through: one on the
    /// fork's own host before one that only passes as an ssh alias of it, as a mirror does too.
    /// Of several, one that also pushes there; a single one stays, wherever the user made it push.
    fn head_remote<'t>(&self, t: &'t Tracking) -> Option<&'t str> {
        if !(self.src.fork && matches!(self.src.source_ref, SourceRef::PullHead(_))) {
            return None;
        }
        if self.origin_is_heads(t) {
            return Some("origin");
        }
        let url = self.head.url.as_deref()?;
        let usable = |remote: &&Remote| validate_ref_name(&remote.name).is_ok();
        let pushes_there = |remote: &&Remote| self.pushes_to_head(t, &remote.name);
        let found = |host_aliases| {
            let is_forks =
                |remote: &&Remote| same_repository_url(remote.address(), url, host_aliases);
            let mut forks = t.remotes.iter().filter(usable).filter(is_forks);
            forks.clone().find(pushes_there).or_else(|| forks.next())
        };
        let remote = found(false).or_else(|| found(true))?;
        Some(remote.name.as_str())
    }
}

/// The branch a worktree checkout takes, gh's and the app's own, or [`Wanted::choose`]'s
/// refusal. None for a fork without a known owner, whose bare name has a rule of its own.
pub(crate) async fn worktree_branch(
    repo_path: &str,
    forge: &str,
    src: &PrCheckoutSource,
    head: &HeadRepo,
) -> AppResult<Option<LocalBranch>> {
    if src.fork && src.owner.is_none() {
        return Ok(None);
    }
    let wanted = Wanted {
        repo_path,
        noun: request_noun(forge),
        src,
        head,
    };
    let read = wanted.candidates().await?;
    let mut local = wanted.choose(&read, Target::Worktree)?;
    if src.fork {
        // The name the page finds an existing worktree by, never a stored spelling of it.
        local.name = pr_local_branch_name(&src.head, true, src.owner.as_deref());
    }
    Ok(Some(local))
}

/// Reads the addresses of `origin` and of the lens's remote anew, once at the start of a press:
/// the provider and the repository's name come from a cache that outlives a `set-url` by
/// seconds. A remote that isn't there is left to the read that needs it.
pub(crate) async fn read_addresses_anew(repo_path: &str, lens: Option<&str>) -> AppResult<()> {
    let remotes = crate::git::remote::git_remotes(repo_path.to_string()).await?;
    let mut wanted = vec!["origin"];
    // An unknown lens is refused where it is used.
    wanted.extend(crate::github::lens_remote(lens).ok());
    wanted.dedup();
    for name in wanted {
        if remotes.iter().any(|remote| remote == name) {
            crate::git::remote::fresh_remote_url(repo_path, name, false).await?;
        } else {
            crate::git::remote::invalidate_remote_url_cache(repo_path, name);
        }
    }
    Ok(())
}

/// A checkout's name for a branch, refused when it is reserved or no ref name.
fn refuse_unusable_name(name: &str) -> AppResult<()> {
    refuse_session_head(name)?;
    validate_branch(name)
}

/// The worktree checkout's local name, it and the head refused before they are used (an
/// owner prefix can turn either reserved), beside whether its branch existed when it was
/// named: the name holds only while that does.
async fn worktree_local_name(
    repo_path: &str,
    forge: &str,
    src: &PrCheckoutSource,
    head: &HeadRepo,
) -> AppResult<(String, bool)> {
    refuse_unusable_name(&src.head)?;
    let (local, existed) = match worktree_branch(repo_path, forge, src, head).await? {
        Some(judged) => (judged.name, judged.existed),
        // The gate clears an ownerless fork only while its bare-named branch is absent.
        None => (src.head.clone(), false),
    };
    refuse_unusable_name(&local)?;
    Ok((local, existed))
}

/// The one fetch argv: no tags, FETCH_HEAD neither read nor written, and an empty
/// `--refmap` so only the given refspecs write refs (no opportunistic remote-tracking
/// update, which a stale `refs/remotes/<r>/<head>/…` would block).
// `--no-write-fetch-head` needs git 2.29 (the exclude's `--path-format=absolute` 2.31);
// the app already warns below 2.38.
fn fetch_argv<'a>(from: &'a str, refspecs: &[&'a str]) -> Vec<&'a str> {
    let mut argv = vec![
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--refmap=",
        from,
    ];
    argv.extend_from_slice(refspecs);
    argv
}

/// A failed fetch's error: a missing remote ref says the PR's branch is gone.
fn fetch_failure(forge: &str, noun: &str, out: &GitOutput) -> AppError {
    let raw = out.full_failure_text();
    if out.stderr.contains("couldn't find remote ref") {
        return AppError::InvalidArgument(format!(
            "{forge} no longer has this {noun}'s branch, so there's nothing to check out.\n\n{raw}"
        ));
    }
    AppError::Git {
        code: out.code,
        stderr: raw,
    }
}

/// Fetches the PR's head into its pin under the network hold and returns the pinned
/// commit, plus whether the head branch's tracking ref was fetched too: beside the pin for
/// a same-repo PR, where any failure of the pair retries pin-only, or after it from
/// `head_remote`, a fork's own remote, best effort. The pin is deleted on every exit.
/// `top` is the open checkout's top level, read at the checkout's entry.
#[allow(clippy::too_many_arguments)]
async fn fetch_pr_tip(
    state: &AppState,
    repo_path: &str,
    top: &str,
    number: u64,
    forge: &str,
    src: &PrCheckoutSource,
    head_remote: Option<&str>,
    cred: &[String],
) -> AppResult<(String, bool)> {
    let noun = request_noun(forge);
    let pin = pin_ref(number);
    let pin_spec = fetch_refspec(&src.source_ref, number)?;
    let (from, tracking) = match &src.from {
        FetchFrom::Remote(remote) if src.same_repo => {
            (*remote, Some(tracking_refspec(remote, &src.head)?))
        }
        FetchFrom::Remote(remote) => (*remote, None),
        FetchFrom::BitbucketUrl(url) => (url.as_str(), None),
    };
    let domain = state.network_lock(repo_path).await;
    #[cfg(test)]
    let _ = super::remote::NETWORK_LOCK_WAIT_HOOK.try_with(|hook| hook());
    let _hold =
        acquire_repo_lock(&domain, NETWORK_LOCK_WAIT_TIMEOUT, holder_label("fetch")).await?;
    // Narrowing only, deliberately not the admin lock (a long removal would hold every
    // fetch): a checkout unlinked since entry would fetch into the enclosing repository.
    refuse_unlinked(top, top).await?;
    let fetched = async {
        let pin_only = fetch_argv(from, &[&pin_spec]);
        let (out, tracked) = match &tracking {
            Some(spec) => {
                let pair = fetch_argv(from, &[&pin_spec, spec]);
                let out = run_git_with_creds_once(repo_path, cred, &pair, NETWORK_TIMEOUT).await?;
                if out.code == 0 {
                    (out, true)
                } else {
                    let out = run_git_with_creds_once(repo_path, cred, &pin_only, NETWORK_TIMEOUT)
                        .await?;
                    (out, false)
                }
            }
            None => (
                run_git_with_creds_once(repo_path, cred, &pin_only, NETWORK_TIMEOUT).await?,
                false,
            ),
        };
        if out.code != 0 {
            return Err(fetch_failure(forge, noun, &out));
        }
        let peeled = format!("{pin}^{{commit}}");
        let read = run_git_raw(
            Some(repo_path),
            &["rev-parse", "--verify", "--quiet", &peeled],
            DEFAULT_TIMEOUT,
        )
        .await?;
        let pr_tip = read.stdout_lossy().trim().to_string();
        if read.code != 0 || !is_full_lowercase_oid(&pr_tip) {
            return Err(AppError::Command(format!(
                "Couldn't read the {noun}'s fetched commit — try again."
            )));
        }
        let tracked = match head_remote {
            Some(remote) => fetch_head_branch(repo_path, remote, &src.head)
                .await
                .is_ok(),
            None => tracked,
        };
        Ok((pr_tip, tracked))
    }
    .await;
    let _ = run_git_raw(
        Some(repo_path),
        &["update-ref", "-d", &pin],
        DEFAULT_TIMEOUT,
    )
    .await;
    fetched
}

/// The head branch's tracking ref on the fork's own `remote`, with that remote's
/// credentials. The caller holds the network lock and has the PR's commits already, so a
/// remote that doesn't answer gets the short budget.
async fn fetch_head_branch(repo_path: &str, remote: &str, head: &str) -> AppResult<()> {
    let spec = tracking_refspec(remote, head)?;
    let cred = crate::forge::credential_config_for_remote(repo_path, remote).await?;
    let argv = fetch_argv(remote, &[&spec]);
    let out = run_git_with_creds_once(repo_path, &cred, &argv, DEFAULT_TIMEOUT).await?;
    git_verdict(out).map(|_| ())
}

/// A raw run's non-zero exit as [`AppError::Git`] with both streams.
fn git_verdict(out: GitOutput) -> AppResult<GitOutput> {
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    Ok(out)
}

/// The upstream a branch this checkout just CREATED gets.
struct NewUpstream {
    /// A remote's name, or a fork's URL.
    remote: String,
    merge: String,
    /// Also written as `pushRemote`: without it a `remote.pushDefault` would take a plain
    /// push of a fork's branch, and the app's Push could send one that tracks a URL to
    /// `origin`, as [`LocalBranch::repeats_push_url`] says.
    push: bool,
}

/// The upstream of a proven same-repo PR: its head branch once that branch's tracking ref
/// was fetched. Without it upstream's own PR keeps the PR's own ref, the only thing the next
/// checkout can recognise the branch by. None for every other PR.
fn same_repo_upstream(src: &PrCheckoutSource, tracked: bool) -> AppResult<Option<NewUpstream>> {
    let merge = match src.same_repo {
        true if tracked => Some(qualified_head_ref(&src.head)?),
        true if is_upstreams_own(src) => own_pr_ref(src),
        _ => None,
    };
    Ok(merge.map(|merge| NewUpstream {
        remote: base_remote(src).to_string(),
        merge,
        push: false,
    }))
}

/// The plain checkout's upstream for a new branch. `head_remote` is the remote the fork's
/// head was looked for on, `on_origin` whether the head is in `origin`, both as the remotes
/// are now, and `tracked` whether the head's tracking ref was fetched. A
/// GitHub fork's PR no branch can be tracked for keeps the PR's own ref; a GitLab or
/// Bitbucket fork's branch gets no upstream.
fn plain_upstream(
    src: &PrCheckoutSource,
    head: &HeadRepo,
    head_remote: Option<&str>,
    on_origin: bool,
    tracked: bool,
    has_push_default: bool,
) -> AppResult<Option<NewUpstream>> {
    if !src.fork {
        return same_repo_upstream(src, tracked);
    }
    let SourceRef::PullHead(_) = src.source_ref else {
        return Ok(None);
    };
    let (remote, merge) = match (head_remote, &head.url) {
        (Some(remote), _) if tracked => (remote, Some(qualified_head_ref(&src.head)?)),
        _ if on_origin => return Ok(None),
        (None, Some(url)) if head.maintainers_can_edit => {
            (url.as_str(), Some(qualified_head_ref(&src.head)?))
        }
        _ => (base_remote(src), own_pr_ref(src)),
    };
    let is_url = head.url.as_deref() == Some(remote);
    Ok(merge.map(|merge| NewUpstream {
        remote: remote.to_string(),
        merge,
        push: has_push_default || (is_url && base_remote(src) != "origin"),
    }))
}

/// Upstream tracking for a branch this checkout just CREATED. Config keys directly, so the
/// write never depends on a ref lookup; every failure says the branch is checked out.
async fn track_new_branch(
    repo_path: &str,
    local: &str,
    upstream: Option<NewUpstream>,
) -> AppResult<()> {
    let Some(NewUpstream {
        remote,
        merge,
        push,
    }) = upstream
    else {
        return Ok(());
    };
    let failed = |line: &dyn std::fmt::Display| {
        AppError::Command(format!(
            "{local} was checked out, but its upstream couldn't be set.\n{line}"
        ))
    };
    let key = |name: &str| format!("branch.{local}.{name}");
    let mut writes = vec![(key("remote"), remote.clone()), (key("merge"), merge)];
    if push {
        writes.push((key("pushRemote"), remote));
    }
    let out = with_config_write_lock(repo_path, |held| async move {
        for (key, value) in &writes {
            let argv = ["config", key, value];
            let out = run_git_config_write_held(&held, repo_path, &argv, DEFAULT_TIMEOUT).await?;
            if out.code != 0 {
                return Ok(Some(out));
            }
        }
        Ok::<_, AppError>(None)
    })
    .await
    .map_err(|e| failed(&e))?;
    let Some(out) = out else {
        return Ok(());
    };
    if is_config_lock_contention(&out.stderr) {
        return Err(config_lock_busy(&format!(
            "{local} was checked out without upstream tracking — set the upstream on {local} to finish."
        )));
    }
    Err(failed(&out.full_failure_text()))
}

/// Drops the reused branch's `pushRemote` where [`LocalBranch::repeats_push_url`] allows it,
/// read again under the config lock since a hook of the switch can have set another. Best
/// effort: the checkout has already landed.
async fn drop_repeated_push_url(repo_path: &str, local: &LocalBranch) {
    if !local.repeats_push_url {
        return;
    }
    with_config_write_lock(repo_path, |held| async move {
        let now = Tracking::read(repo_path, &[]).await;
        if now.is_ok_and(|now| now.repeats_push_url(&local.name)) {
            let key = format!("branch.{}.pushRemote", local.name);
            let unset = ["config", "--local", "--unset", key.as_str()];
            let _ = run_git_config_write_held(&held, repo_path, &unset, DEFAULT_TIMEOUT).await;
        }
    })
    .await;
}

/// The plain checkout into the open working tree, in gh's order: switch, then
/// fast-forward. Returns the local branch it landed on ([`Wanted::choose`]). An existing
/// branch that has diverged from the PR is refused with every branch and file as it was,
/// though the fetch has updated tracking refs by then. An existing branch keeps its tracking
/// config, except, for a PR on `origin`, a `pushRemote` that only repeats its URL.
pub(crate) async fn plain_checkout_core(
    state: &AppState,
    repo_path: &str,
    number: u64,
    forge: &str,
    src: &PrCheckoutSource,
    head: &HeadRepo,
    cred: &[String],
) -> AppResult<String> {
    let noun = request_noun(forge);
    let wanted = Wanted {
        repo_path,
        noun,
        src,
        head,
    };
    refuse_unusable_name(&src.head)?;
    let read = wanted.candidates().await?;
    let early = wanted.choose(&read, Target::Open)?.name;
    refuse_unusable_name(&early)?;
    crate::git::update_marker::refuse_if_branch_updating(state, repo_path, &early).await?;
    let head_remote = wanted.head_remote(&read.tracking);
    // The open checkout can itself be a linked worktree, so it takes the same hold and
    // `.git` checks as a target worktree; on a main checkout `.git` is a directory and
    // the check passes. Resolved at entry, while the checkout is still linked.
    let top = checkout_top(repo_path).await?;
    let (pr_tip, tracked) = fetch_pr_tip(
        state,
        repo_path,
        &top,
        number,
        forge,
        src,
        head_remote,
        cred,
    )
    .await?;
    let _hold = hold_linked(state, repo_path, &top, holder_label("switch")).await?;
    // Again under the hold: branches can change during the fetch, and this answer, the
    // namesake verdict and the branch read below must see one state.
    let now = wanted.candidates().await?;
    let resolved = wanted.choose(&now, Target::Open)?;
    let local = resolved.name.clone();
    if local != early {
        refuse_unusable_name(&local)?;
        // The healing form takes the worktree-admin lock this hold already owns.
        crate::git::update_marker::refuse_if_branch_updating_no_heal(state, repo_path, &local)
            .await?;
    }
    // The head's name on both sides: `local` can be the same branch's stored spelling.
    let head_name = src.head.as_str();
    refuse_ownerless_branch_namesake_on(forge, repo_path, head_name, head_name, resolved.ownerless)
        .await?;
    let local_tip = branch_tip_sha(repo_path, &local).await?;
    // The locks keep out this app alone, and the branch was judged as it stood then.
    if local_tip.is_some() != resolved.existed {
        return Err(changed_during_checkout(&top));
    }
    let Some(local_tip) = local_tip else {
        let push_default = resolved.has_push_default;
        let on_origin = wanted.origin_is_heads(&now.tracking);
        // The remote it was fetched from, unless that is another repository's by now.
        let still = |then: &&str| wanted.head_remote(&now.tracking) == Some(*then);
        let head_remote = head_remote.filter(still);
        let upstream = plain_upstream(src, head, head_remote, on_origin, tracked, push_default)?;
        junction_guard::refuse(&top, "Checkout", &[switch_to(&pr_tip)]).await?;
        refuse_unlinked(&top, &top).await?;
        let create = ["switch", "-c", local.as_str(), pr_tip.as_str()];
        // It starts from a commit, so git writes no config and a lost config lock has
        // nothing to repair.
        let created = run_minting_write_held(
            repo_path,
            &create,
            &local,
            None,
            |out, _| async move { Ok(out) },
        );
        let out = created.await?;
        // git can fail with the branch made: a post-checkout hook fails, or somebody holds
        // `HEAD.lock`. It is tracked like any other, or a later push could go to
        // `remote.pushDefault`. One that "already exists" was made by somebody else just now.
        if out.code != 0 {
            let at = branch_tip_sha(repo_path, &local).await;
            let is_theirs = out.code == 128 && out.stderr.contains("already exists");
            if is_theirs || !matches!(at, Ok(Some(at)) if at == pr_tip) {
                return git_verdict(out).map(|_| local);
            }
        }
        track_new_branch(repo_path, &local, upstream).await?;
        let gits = match out.code {
            0 => String::new(),
            _ => format!("\n{}", out.full_failure_text()),
        };
        // A hook can switch away again, whatever it exits with, or HEAD never got there.
        if let Some(now) = moved_off(repo_path, &local).await? {
            return Err(AppError::Command(format!(
                "Created {local}, but the checkout is on {now}.{gits}"
            )));
        }
        if out.code != 0 {
            return Err(AppError::Command(format!(
                "{local} was checked out, but git reported a problem.{gits}"
            )));
        }
        return Ok(local);
    };
    // Read before any write: a never-fast-forward strategy overrides `--ff-only`.
    let relation = fast_forward_relation(repo_path, &local_tip, &pr_tip, DEFAULT_TIMEOUT).await?;
    if relation == FastForward::Diverged {
        return Err(AppError::InvalidArgument(format!(
            "Your branch {local} has commits that aren't on the {noun}'s branch, so it can't be updated to it — nothing was checked out."
        )));
    }
    // Both steps at once: a refusal between them would leave the checkout on another branch.
    let steps = [switch_to(&local_tip), merge_of(&pr_tip)];
    junction_guard::refuse_stashing(&top, "Checkout", &steps, OwnStash::Merge).await?;
    let switched = current_branch_name(repo_path).await?.as_deref() != Some(local.as_str());
    let after_switch = |line: &dyn std::fmt::Display| after_switch_error(&local, noun, line);
    if switched {
        refuse_unlinked(&top, &top).await?;
        let switch = ["switch", local.as_str()];
        let out = run_git_raw_index_retry(repo_path, &switch, DEFAULT_TIMEOUT).await?;
        if out.code != 0 && matches!(moved_off(repo_path, &local).await, Ok(None)) {
            return Err(after_switch(&out.full_failure_text()));
        }
        git_verdict(out)?;
    }
    refuse_unlinked(&top, &top).await?;
    // A post-checkout hook can switch away again, or move the branch the switch landed on,
    // so HEAD's branch and relation are read again before anything acts on them.
    let relation = if switched {
        match moved_off(repo_path, &local).await {
            Ok(None) => {}
            Ok(Some(now)) => {
                return Err(AppError::Command(format!(
                    "Switched to {local}, but the checkout then moved to {now}, so nothing was updated."
                )))
            }
            Err(e) => return Err(after_switch(&e)),
        }
        match fast_forward_relation(repo_path, "HEAD", &pr_tip, DEFAULT_TIMEOUT).await {
            Ok(FastForward::Diverged) => {
                return Err(after_switch(&crate::git::ops::FF_ONLY_REFUSAL_LINE))
            }
            Ok(relation) => relation,
            Err(e) => return Err(after_switch(&e)),
        }
    } else {
        relation
    };
    if relation == FastForward::UpToDate && up_to_date_is_settled(repo_path).await {
        drop_repeated_push_url(repo_path, &resolved).await;
        return Ok(local);
    }
    // An up-to-date pair still here has nothing incoming to check: git's merge answers.
    if relation == FastForward::Advances {
        let subtree = match merge_config_names_subtree(repo_path).await {
            Ok(false) => None,
            Ok(true) if switched => Some(after_switch(&SUBTREE_MERGE_REASON)),
            Ok(true) => Some(subtree_refusal("Checkout")),
            Err(e) if switched => Some(after_switch(&e)),
            Err(e) => Some(check_failed("Checkout", e)),
        };
        if let Some(e) = subtree {
            return Err(e);
        }
        // After the switch, since the check reads HEAD; a switch has moved the checkout,
        // so the refusal says so.
        let in_the_way = match ignored_files_in_the_way(repo_path, &pr_tip, DEFAULT_TIMEOUT).await {
            Ok(paths) if paths.is_empty() => None,
            Ok(paths) => Some(finalize_refusal(&local, None, &paths)),
            Err(e) if switched => Some(e),
            Err(e) => Some(check_failed("Checkout", e)),
        };
        if let Some(e) = in_the_way {
            return Err(if switched { after_switch(&e) } else { e });
        }
    }
    let merge = [
        "merge",
        "--ff-only",
        "--no-overwrite-ignore",
        pr_tip.as_str(),
    ];
    let out = run_git_raw_index_retry(repo_path, &merge, WORKTREE_OP_TIMEOUT).await?;
    if out.code == 0 {
        drop_repeated_push_url(repo_path, &resolved).await;
        return Ok(local);
    }
    if switched {
        return Err(after_switch(&out.full_failure_text()));
    }
    git_verdict(out).map(|_| local)
}

fn switch_to(to: &str) -> Writes<'_> {
    Writes::Move { to, recurses: true }
}

/// The fast-forward to `from`: a merge, which never follows `submodule.recurse`.
fn merge_of(from: &str) -> Writes<'_> {
    Writes::Merge {
        from,
        ff: Ff::Can,
        recurses: false,
    }
}

/// Where HEAD is after a switch to `local`, in words, when it isn't there.
async fn moved_off(repo_path: &str, local: &str) -> AppResult<Option<String>> {
    Ok(match current_branch_name(repo_path).await? {
        None => Some("a commit without a branch".to_string()),
        now => now.filter(|now| now != local),
    })
}

/// A checkout's refusal once it has switched to `local`, so "unchanged" no longer holds.
fn after_switch_error(local: &str, noun: &str, line: &dyn std::fmt::Display) -> AppError {
    AppError::Command(format!(
        "Switched to {local}, but couldn't fast-forward it to the {noun}.\n{line}"
    ))
}

/// A worktree checkout's refusal once it has added the worktree for `local`.
fn created_worktree_error(local: &str, noun: &str, line: &dyn std::fmt::Display) -> AppError {
    AppError::Command(format!(
        "Created the worktree on {local}, but couldn't fast-forward it to the {noun}.\n{line}"
    ))
}

/// How the worktree [`sync_held`] fast-forwards reached the PR's branch, which its subtree
/// refusal and its two failed-read refusals (the subtree read, the ignored-file check)
/// name. The payload is the forge's noun.
#[derive(Clone, Copy)]
enum SyncEntry<'a> {
    /// Already on the branch: a refusal leaves the branch and files unchanged.
    NotSwitched,
    /// Switched onto the branch by this checkout.
    Switched(&'a str),
    /// Added at the path, on the existing branch, by this checkout.
    Created(&'a str),
}

impl SyncEntry<'_> {
    /// The refusal of a checkout that already moved the worktree; `None` when it didn't.
    fn moved(self, local: &str, line: &dyn std::fmt::Display) -> Option<AppError> {
        match self {
            SyncEntry::NotSwitched => None,
            SyncEntry::Switched(noun) => Some(after_switch_error(local, noun, line)),
            SyncEntry::Created(noun) => Some(created_worktree_error(local, noun, line)),
        }
    }
}

/// The fast-forward of a worktree on the PR's branch, its working-tree lock held by the
/// caller. With nothing incoming a worktree in none of the states git's merge refuses on
/// returns success without the merge, and a blocked or unread one runs it so git answers:
/// "Already up to date" (HEAD and files unchanged), or its refusal when blocked. A failure
/// reports a provable divergence, else git's own refusal.
async fn sync_held(
    repo_path: &str,
    echo_path: &str,
    wt: &str,
    local: &str,
    pr_tip: &str,
    entry: SyncEntry<'_>,
) -> AppResult<()> {
    refuse_unlinked(wt, echo_path).await?;
    // Read before the merge: a never-fast-forward strategy overrides `--ff-only`.
    let advances = match fast_forward_relation(wt, "HEAD", pr_tip, DEFAULT_TIMEOUT).await? {
        FastForward::Advances => true,
        FastForward::UpToDate if up_to_date_is_settled(wt).await => return Ok(()),
        // Nothing incoming to check: git's merge answers the blocked or unread checkout.
        FastForward::UpToDate => false,
        FastForward::Diverged => {
            let diverged = match probe_worktree(repo_path, wt, Some(pr_tip)).await {
                Ok(probe) => match probe.entry.as_ref().filter(|e| on_pr_branch(e, local)) {
                    Some(e) => divergence_error(repo_path, echo_path, e, pr_tip).await,
                    None => None,
                },
                Err(_) => None,
            };
            return Err(diverged_sync_error(diverged));
        }
    };
    if advances {
        let subtree = match merge_config_names_subtree(wt).await {
            Ok(false) => None,
            Ok(true) => Some(
                entry
                    .moved(local, &SUBTREE_MERGE_REASON)
                    .unwrap_or_else(|| subtree_refusal("Checkout")),
            ),
            Err(e) => Some(
                entry
                    .moved(local, &e)
                    .unwrap_or_else(|| check_failed("Checkout", e)),
            ),
        };
        if let Some(e) = subtree {
            return Err(e);
        }
        let (steps, own) = ([merge_of(pr_tip)], OwnStash::Merge);
        let looked = junction_guard::refuse_stashing_elsewhere(wt, "Checkout", &steps, own).await;
        if let Err(e) = looked {
            return Err(entry.moved(local, &e).unwrap_or(e));
        }
        let paths = match ignored_files_in_the_way(wt, pr_tip, DEFAULT_TIMEOUT).await {
            Ok(paths) => paths,
            Err(e) => {
                return Err(entry
                    .moved(local, &e)
                    .unwrap_or_else(|| check_failed("Checkout", e)))
            }
        };
        if !paths.is_empty() {
            return Err(finalize_refusal(local, Some(echo_path), &paths));
        }
    }
    let merge = ["merge", "--ff-only", "--no-overwrite-ignore", pr_tip];
    let out = run_git_raw_index_retry(wt, &merge, WORKTREE_OP_TIMEOUT).await?;
    if out.code == 0 {
        return Ok(());
    }
    if let Ok(probe) = probe_worktree(repo_path, wt, Some(pr_tip)).await {
        if let Some(e) = probe.entry.as_ref().filter(|e| on_pr_branch(e, local)) {
            if let Some(diverged) = divergence_error(repo_path, echo_path, e, pr_tip).await {
                return Err(diverged);
            }
        }
    }
    git_verdict(out).map(|_| ())
}

/// [`sync_held`]'s refusal of a diverged tip: the worktree's own divergence report when
/// every probe answered, else git's line for the fast-forward it would refuse.
fn diverged_sync_error(diverged: Option<AppError>) -> AppError {
    diverged.unwrap_or_else(|| AppError::Git {
        code: 128,
        stderr: crate::git::ops::FF_ONLY_REFUSAL_LINE.to_string(),
    })
}

/// The sync guard's refusal when the worktree left the PR's branch before its hold.
pub(crate) fn changed_during_checkout(echo_path: &str) -> AppError {
    AppError::InvalidArgument(format!(
        "The worktree at {echo_path} changed during the checkout, so it wasn't updated — run the checkout again."
    ))
}

/// The hold a mutation of a linked worktree runs under: the worktree-admin lock first,
/// which an in-process removal holds while it unlinks the worktree, then the
/// worktree's own working-tree lock. Both waits are bounded, so the nesting can't hang.
async fn hold_linked(
    state: &AppState,
    repo_path: &str,
    wt: &str,
    label: &'static str,
) -> AppResult<(RepoLockGuard, RepoLockGuard)> {
    let admin = state.worktree_admin_lock(repo_path).await;
    let admin = acquire_repo_lock(&admin, LOCK_WAIT_TIMEOUT, label).await?;
    let tree = state.working_tree_lock(wt).await;
    let tree = acquire_repo_lock(&tree, LOCK_WAIT_TIMEOUT, label).await?;
    Ok((admin, tree))
}

/// Whether `wt` still belongs to this repository. A failed read answers no.
async fn same_repository(repo_path: &str, wt: &str) -> bool {
    matches!(another_repository_at(repo_path, wt).await, Ok(None))
}

/// Where another repository answers for the checkout at `wt`, a clone swapped in for one; None
/// when both have one common folder. Asked at `wt` first, as a clone's `core.worktree` can name
/// a checkout of ours, then at the root: git lists a submodule by its git folder, which stays
/// ours whatever stands in the submodule's own. A common folder that can't be read is another's.
pub(crate) async fn another_repository_at(repo_path: &str, wt: &str) -> AppResult<Option<String>> {
    let common = |at| crate::git::junctions::common_dir_within(at, DEFAULT_TIMEOUT);
    let (Ok(theirs), Ok(ours)) = (common(wt).await, common(repo_path).await) else {
        return Ok(Some(wt.to_string()));
    };
    if !are_one_folder(&theirs, &ours).await {
        return Ok(Some(wt.to_string()));
    }
    let root = worktree_toplevel(wt).await?;
    if are_one_folder(Path::new(&root), Path::new(wt)).await {
        return Ok(None);
    }
    let is_ours = match common(&root).await {
        Ok(theirs) => are_one_folder(&theirs, &ours).await,
        Err(_) => false,
    };
    Ok((!is_ours).then_some(root))
}

/// [`is_same_folder`] off the async thread. In doubt they are two.
async fn are_one_folder(a: &Path, b: &Path) -> bool {
    let (a, b) = (a.to_path_buf(), b.to_path_buf());
    tokio::task::spawn_blocking(move || is_same_folder(&a, &b))
        .await
        .unwrap_or(false)
}

/// Whether two paths name one folder. Windows is asked first, since text can't tell `Shop` from
/// `shop` where a folder holds both. A name that isn't UTF-8 counts by its bytes alone: made
/// into text, two different ones can read the same.
pub(crate) fn is_same_folder(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    if let Some(is_one) = is_one_folder(a, b) {
        return is_one;
    }
    match (a.to_str(), b.to_str()) {
        (Some(a), Some(b)) => same_wt_path(a, b),
        _ => a == b,
    }
}

/// Whether both paths open one folder, by its volume's serial number and its file id. None when
/// a path can't be read or has no unique id (0 or all ones), as on FAT. The pair is unique on
/// one computer only, and a copy of a volume keeps it, so [`can_be_one_folder`] comes first.
#[cfg(windows)]
fn is_one_folder(a: &Path, b: &Path) -> Option<bool> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO,
        FILE_READ_ATTRIBUTES,
    };
    let real = |path: &Path| std::fs::canonicalize(path).ok();
    let own_name = std::env::var("COMPUTERNAME").unwrap_or_default();
    if !can_be_one_folder(&real(a)?, &real(b)?, &own_name)? {
        return Some(false);
    }
    let open = |path: &Path| {
        std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .ok()
    };
    let id = |folder: &std::fs::File| {
        let mut told = FILE_ID_INFO::default();
        // SAFETY: `folder` keeps the handle open for the whole call, which writes to `told`
        // alone and is given its size.
        let is_told = unsafe {
            GetFileInformationByHandleEx(
                folder.as_raw_handle(),
                FileIdInfo,
                (&raw mut told).cast(),
                size_of_val(&told) as u32,
            )
        };
        let id = u128::from_le_bytes(told.FileId.Identifier);
        let is_unique = is_told != 0 && id != 0 && id != u128::MAX;
        is_unique.then_some((told.VolumeSerialNumber, id))
    };
    // Both stay open for the compare: a deleted folder's id can pass to another one.
    let (a, b) = (open(a)?, open(b)?);
    Some(id(&a)? == id(&b)?)
}

/// Whether two canonical paths can lead to one folder: not on two computers, nor on two drives
/// of one. None when a path tells neither. This computer is where a drive's path is, and a
/// server that goes by one of its names, `own_name` among them. Any other server is known by its
/// name in the path alone, so one reached by two names is taken for two. A share tells its drive
/// only when it is that drive's administrative one, such as `D$`.
#[cfg(windows)]
fn can_be_one_folder(a: &Path, b: &Path, own_name: &str) -> Option<bool> {
    use std::path::{Component, Prefix};
    let own_names = ["localhost", "127.0.0.1", &own_name.to_lowercase()];
    // The server, unless that is this computer, and the drive.
    let place = |path: &Path| {
        let Some(Component::Prefix(start)) = path.components().next() else {
            return None;
        };
        match start.kind() {
            Prefix::VerbatimDisk(drive) | Prefix::Disk(drive) => {
                Some((None, Some(drive.to_ascii_uppercase())))
            }
            Prefix::VerbatimUNC(server, share) | Prefix::UNC(server, share) => {
                let server = server.to_str()?.to_lowercase();
                let is_own = own_names.contains(&server.as_str());
                let drive = match share.as_encoded_bytes() {
                    [drive, b'$'] if drive.is_ascii_alphabetic() => {
                        Some(drive.to_ascii_uppercase())
                    }
                    _ => None,
                };
                Some(((!is_own).then_some(server), drive))
            }
            _ => None,
        }
    };
    let ((server_a, drive_a), (server_b, drive_b)) = (place(a)?, place(b)?);
    let are_two_drives = drive_a.zip(drive_b).is_some_and(|(a, b)| a != b);
    Some(server_a == server_b && !are_two_drives)
}

/// The checkout's top-level folder, which holds its `.git` entry.
async fn checkout_top(repo_path: &str) -> AppResult<String> {
    let out = run_git(
        Some(repo_path),
        &["rev-parse", "--show-toplevel"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(stdout_path(&out.stdout_lossy()).to_string())
}

/// Fails closed when `wt` has lost its `.git` entry: git run in the orphaned folder
/// discovers the enclosing repository and would mutate its checkout instead.
async fn refuse_unlinked(wt: &str, echo_path: &str) -> AppResult<()> {
    match tokio::fs::symlink_metadata(std::path::Path::new(wt).join(".git")).await {
        Ok(_) => Ok(()),
        Err(_) => Err(changed_during_checkout(echo_path)),
    }
}

/// [`sync_held`] under [`hold_linked`], for a worktree whose branch was probed outside
/// it: the branch is re-read under the hold, so a switch in between never lands the
/// fast-forward on another branch.
async fn sync(
    state: &AppState,
    repo_path: &str,
    echo_path: &str,
    wt: &str,
    local: &str,
    pr_tip: &str,
    entry: SyncEntry<'_>,
) -> AppResult<()> {
    let _hold = hold_linked(state, repo_path, wt, holder_label("merge")).await?;
    if current_branch_name(wt).await.ok().flatten().as_deref() != Some(local)
        || !same_repository(repo_path, wt).await
    {
        return Err(changed_during_checkout(echo_path));
    }
    sync_held(repo_path, echo_path, wt, local, pr_tip, entry).await
}

/// A `git worktree add`, a non-empty target folder rewritten as the app's sentence.
/// `minted` is the (branch, tip) a `-b` add creates, for a branch that didn't exist.
/// The open checkout's `.git` is checked inside the admin hold, which an in-process
/// removal shares: unlinked, git would add the worktree to the enclosing repository.
async fn worktree_add(
    state: &AppState,
    repo_path: &str,
    top: &str,
    path: &str,
    args: &[&str],
    minted: Option<(&str, &str)>,
) -> AppResult<()> {
    let domain = state.worktree_admin_lock(repo_path).await;
    let _admin = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await?;
    refuse_unlinked(top, top).await?;
    let add = async {
        match run_git(Some(repo_path), args, WORKTREE_OP_TIMEOUT).await {
            Err(AppError::Git { stderr, .. })
                if stderr.lines().any(is_git_worktree_path_exists) =>
            {
                // git mints `-b`'s branch before refusing the folder, so the refusal would leave
                // a stray branch that steals tracking from the next run. Old-value guarded: a
                // branch anything moved since is kept.
                if let Some((local, pr_tip)) = minted {
                    if let Ok(full) = qualified_head_ref(local) {
                        let delete = ["update-ref", "-d", full.as_str(), pr_tip];
                        let _ = run_git_raw(Some(repo_path), &delete, DEFAULT_TIMEOUT).await;
                    }
                }
                Err(AppError::InvalidArgument(worktree_not_empty_message(
                    path, &stderr,
                )))
            }
            other => other.map(|_| ()),
        }
    };
    match minted {
        Some((local, _)) => without_leftover_settings(repo_path, local, add).await,
        None => add.await,
    }
}

/// The confirmed forced reset: HEAD and branch are re-read under the worktree's lock,
/// and only a worktree still on `local` at `expected` is reset, to the fetched tip.
async fn force_reset(
    state: &AppState,
    repo_path: &str,
    echo_path: &str,
    resolved: &str,
    local: &str,
    expected: &str,
    pr_tip: &str,
) -> AppResult<()> {
    let probe = probe_worktree(repo_path, resolved, Some(pr_tip))
        .await
        .map_err(|_| changed_since_confirm(echo_path))?;
    let Some(e) = probe.entry.filter(|e| on_pr_branch(e, local)) else {
        return Err(changed_since_confirm(echo_path));
    };
    let wt = e.path.as_str();
    let _hold = hold_linked(state, repo_path, wt, holder_label("reset")).await?;
    let head = run_git_raw(Some(wt), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await?;
    let branch = current_branch_name(wt).await.ok().flatten();
    if head.code != 0 || head.stdout_lossy().trim() != expected || branch.as_deref() != Some(local)
    {
        return Err(changed_since_confirm(echo_path));
    }
    if !same_repository(repo_path, wt).await {
        return Err(changed_since_confirm(echo_path));
    }
    refuse_unlinked(wt, echo_path).await?;
    let to_tip = Writes::Reset {
        to: pr_tip,
        only: &[],
        recurses: true,
    };
    junction_guard::refuse_elsewhere(wt, "Checkout", &[to_tip]).await?;
    let reset = ["reset", "--hard", pr_tip];
    git_verdict(run_git_raw_index_retry(wt, &reset, DEFAULT_TIMEOUT).await?).map(|_| ())
}

/// The worktree checkout at `path` (the gated input spelling, run with cwd = repo), in
/// gh's re-run order: fetch, then the shared gate, then add, switch or fast-forward.
/// An existing branch that diverged lands in its worktree before `WorktreeDiverged`
/// returns, so the forced retry can reach it.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn worktree_checkout_core(
    state: &AppState,
    repo_path: &str,
    number: u64,
    forge: &str,
    src: &PrCheckoutSource,
    head: &HeadRepo,
    cred: &[String],
    path: &str,
    mode: CheckoutMode<'_>,
) -> AppResult<()> {
    worktree_local_name(repo_path, forge, src, head).await?;
    let resolved = resolve_worktree_path(repo_path, path);
    let expected = match mode {
        CheckoutMode::Force { expected } => Some(expected),
        CheckoutMode::Sync => None,
    };
    // The open checkout's own `.git` is re-checked before the writes made there (the
    // fetch, tracking config): unlinked, git would deliver them to the enclosing repo.
    let top = checkout_top(repo_path).await?;
    let (pr_tip, tracked) =
        fetch_pr_tip(state, repo_path, &top, number, forge, src, None, cred).await?;
    // Read again, since branches can change during the fetch.
    let (local, existed) = worktree_local_name(repo_path, forge, src, head).await?;
    // Off the bare head, in any spelling git takes for it, a worktree on that head is the user's
    // own and must refuse.
    let prefixed = src.fork || !eq_ignoring_case(&local, &src.head);
    let pre = checkout_pre_spawn_gate_on(
        forge,
        repo_path,
        path,
        &resolved,
        Some(&pr_tip),
        &src.head,
        &local,
        prefixed,
        mode,
    )
    .await?;
    crate::git::update_marker::refuse_if_branch_updating_no_heal(state, repo_path, &local).await?;
    // Before the first write: a post-sync divergence below creates the worktree and
    // still returns Err.
    exclude_if_inside_gitdesktop(repo_path, &resolved).await;
    if let Some(expected) = expected {
        return force_reset(state, repo_path, path, &resolved, &local, expected, &pr_tip).await;
    }
    let Some(pre) = pre else {
        return Err(AppError::InvalidArgument(format!(
            "Couldn't check the worktree at {path} — try again."
        )));
    };
    // A branch the user made since the name was chosen is theirs, never to be adopted.
    let changed = |exists: bool| existed != exists;
    let Some(e) = pre.entry else {
        let exists = branch_tip_sha(repo_path, &local).await?.is_some();
        if changed(exists) {
            return Err(changed_during_checkout(path));
        }
        if !exists {
            let add = [
                "worktree",
                "add",
                "-b",
                local.as_str(),
                path,
                pr_tip.as_str(),
            ];
            let minted = Some((local.as_str(), pr_tip.as_str()));
            worktree_add(state, repo_path, &top, path, &add, minted).await?;
            // Again for the tracking config write, which runs after the admin hold ends.
            refuse_unlinked(&top, &top).await?;
            let upstream = same_repo_upstream(src, tracked)?;
            return track_new_branch(repo_path, &local, upstream).await;
        }
        let add = ["worktree", "add", path, local.as_str()];
        worktree_add(state, repo_path, &top, path, &add, None).await?;
        let entry = SyncEntry::Created(request_noun(forge));
        return sync(state, repo_path, path, &resolved, &local, &pr_tip, entry).await;
    };
    if on_pr_branch(&e, &local) {
        if changed(true) {
            return Err(changed_during_checkout(path));
        }
        let entry = SyncEntry::NotSwitched;
        return sync(state, repo_path, path, &e.path, &local, &pr_tip, entry).await;
    }
    // A linked worktree on another branch, or detached: gh switches it to the PR's.
    let wt = e.path.as_str();
    let _hold = hold_linked(state, repo_path, wt, holder_label("switch")).await?;
    // One compare re-gates the probe: the gate's main-checkout and namesake refusals
    // read only this worktree's branch, so an unchanged branch keeps their verdicts.
    let probed = (!e.detached).then(|| e.branch.clone());
    if current_branch_name(wt).await.ok() != Some(probed) || !same_repository(repo_path, wt).await {
        return Err(changed_during_checkout(path));
    }
    let exists = branch_tip_sha(repo_path, &local).await?.is_some();
    if changed(exists) {
        return Err(changed_during_checkout(path));
    }
    refuse_unlinked(wt, path).await?;
    let to = match exists {
        true => qualified_head_ref(&local)?,
        false => pr_tip.clone(),
    };
    let (steps, own) = ([switch_to(&to), merge_of(&pr_tip)], OwnStash::Merge);
    junction_guard::refuse_stashing_elsewhere(wt, "Checkout", &steps, own).await?;
    if exists {
        let switch = ["switch", local.as_str()];
        git_verdict(run_git_raw_index_retry(wt, &switch, DEFAULT_TIMEOUT).await?)?;
    } else {
        let create = ["switch", "-c", local.as_str(), pr_tip.as_str()];
        let as_is = |out, _| async move { Ok(out) };
        git_verdict(run_minting_write_held(wt, &create, &local, None, as_is).await?)?;
        refuse_unlinked(&top, &top).await?;
        track_new_branch(repo_path, &local, same_repo_upstream(src, tracked)?).await?;
    }
    let noun = request_noun(forge);
    // A post-checkout hook can switch away again: that branch is never fast-forwarded.
    let now = moved_off(wt, &local).await;
    if let Some(now) = now.map_err(|e| after_switch_error(&local, noun, &e))? {
        return Err(AppError::Command(format!(
            "Switched the worktree to {local}, but it then moved to {now}, so nothing was updated."
        )));
    }
    let entry = SyncEntry::Switched(noun);
    sync_held(repo_path, path, wt, &local, &pr_tip, entry).await
}

/// The look for junctions ahead of gh's own git, which switches the existing worktree at
/// `resolved` to `local` and then fast-forwards it to the PR's head `oid`, or with `force` resets
/// it there. A head that isn't here, or that gh didn't name (`oid` None), is fetched first when the
/// worktree holds a junction, so the caller runs this ahead of its last check of the worktree,
/// never between that check and gh.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn refuse_gh_worktree_over_links(
    state: &AppState,
    repo_path: &str,
    resolved: &str,
    local: &str,
    oid: Option<&str>,
    force: bool,
    number: u64,
    source: &PrCheckoutSource,
) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    // Without a worktree there gh makes the folder.
    let git_entry = std::path::Path::new(resolved).join(".git");
    if matches!(git_entry.try_exists(), Ok(false)) {
        return Ok(());
    }
    let mut tip = None;
    if let Some(oid) = oid {
        let peeled = format!("{oid}^{{commit}}");
        let asked = ["rev-parse", "--verify", "--quiet", peeled.as_str()];
        let found = run_git_raw(Some(repo_path), &asked, DEFAULT_TIMEOUT).await?;
        tip = (found.code == 0).then(|| oid.to_string());
    }
    if tip.is_none() {
        let links = junction_guard::junctions_in("Checkout", resolved.as_ref()).await?;
        if links == Junctions::None {
            return Ok(());
        }
        let fetched = async {
            let top = checkout_top(repo_path).await?;
            let cred = fetch_credentials(repo_path, &source.from).await?;
            fetch_pr_tip(
                state, repo_path, &top, number, "GitHub", source, None, &cred,
            )
            .await
        };
        // Gh's own fetch comes next and can still bring it, over a link that nobody looked at.
        // Only one that leads out stops it over that: pnpm makes many that don't.
        tip = match fetched.await {
            Ok((tip, _)) => Some(tip),
            Err(_) if links == Junctions::Inside => None,
            Err(e) => return Err(junction_guard::unanswered("Checkout", e)),
        };
    }
    let Some(tip) = tip else {
        return Ok(());
    };
    let local = qualified_head_ref(local)?;
    if force {
        let reset = Writes::Reset {
            to: &tip,
            only: &[],
            recurses: true,
        };
        let steps = [switch_to(&local), reset];
        return junction_guard::refuse_elsewhere(resolved, "Checkout", &steps).await;
    }
    // Gh makes a missing `local` at the tip itself, so that move is looked at from here too.
    let steps = [switch_to(&local), merge_of(&tip), switch_to(&tip)];
    junction_guard::refuse_stashing_elsewhere(resolved, "Checkout", &steps, OwnStash::Merge).await
}

/// The forge's fresh source lookup. `lens` reaches only the GitHub arm, as the other
/// forges' PR views ignore it.
async fn checkout_source(
    repo_path: &str,
    number: u64,
    forge: &str,
    lens: Option<&str>,
) -> AppResult<PrCheckoutSource> {
    match forge {
        "GitLab" => crate::forge::gitlab::mr_checkout_source(repo_path, number).await,
        "Bitbucket" => crate::forge::bitbucket::pr_checkout_source(repo_path, number).await,
        _ => crate::github::pr::gh_pr_checkout_source(repo_path, number, lens).await,
    }
}

/// [`checkout_source`] with what a checkout has to know of a GitHub fork's repository to tell
/// whose a branch is; nothing more is known of another forge's.
async fn judged_checkout_source(
    repo_path: &str,
    number: u64,
    forge: &str,
    lens: Option<&str>,
) -> AppResult<(PrCheckoutSource, HeadRepo)> {
    if forge == "GitHub" {
        return crate::github::pr::gh_judged_checkout_source(repo_path, number, lens).await;
    }
    let src = checkout_source(repo_path, number, forge, lens).await?;
    Ok((src, HeadRepo::default()))
}

/// Checks a pull or merge request out into the open working tree and returns the local
/// branch it landed on. `lens` reaches only the GitHub arm, as the other forges' PR views
/// ignore it.
#[tauri::command]
pub async fn native_pr_checkout(
    state: tauri::State<'_, AppState>,
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<String> {
    let lens = lens.as_deref();
    read_addresses_anew(&repo_path, lens).await?;
    let forge = worktree_forge(
        crate::forge::detect_non_github(&repo_path)
            .await
            .map(|(p, _)| p),
    );
    let (src, head) = judged_checkout_source(&repo_path, number, forge, lens).await?;
    let cred = fetch_credentials(&repo_path, &src.from).await?;
    Box::pin(plain_checkout_core(
        &state, &repo_path, number, forge, &src, &head, &cred,
    ))
    .await
}

/// What the page already knows of a PR's head.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanHead {
    pub head_ref_name: String,
    pub cross_repository: Option<bool>,
    pub head_repository_owner: Option<String>,
    /// `owner/name` as GitHub names the head's repository now; None when it is gone.
    pub head_repository: Option<String>,
    /// `owner/name` as the forge names `origin` now, which its URL can predate.
    pub origin_repository: Option<String>,
}

/// Where a PR's checkouts would land, and where HEAD is now.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCheckoutPlan {
    /// HEAD's branch, one without commits included; None when detached.
    pub current: Option<String>,
    /// The branch the plain checkout would land on; None when it would refuse, and for a
    /// head whose owner the page doesn't know, but for one in the same GitLab project.
    pub lands_on: Option<String>,
    /// `current` is `lands_on`: a checkout would leave the user where they are.
    pub checked_out: bool,
    /// `current` is the bare head or `<owner>/<head>`, whoever's it is, in any letter case
    /// where refs can alias.
    pub current_is_named_like_it: bool,
    /// The branch the worktree checkout uses, or would refuse: an existing worktree is found by
    /// it. None for a name git or the app can't use, for want of an owner as `lands_on` is, and
    /// where the checkout refuses the plain name, which is the user's own then.
    pub worktree_branch: Option<String>,
}

/// The checkout's source as far as the page's `head` tells it, in each forge's own shape,
/// so the two resolve alike. GitLab names a fork's owner only at checkout time.
fn plan_source(
    forge: &str,
    number: u64,
    lens: Option<&str>,
    head: &PlanHead,
) -> AppResult<PrCheckoutSource> {
    let fork = head.cross_repository == Some(true);
    let name = head.head_ref_name.trim().to_string();
    let owner = head.head_repository_owner.as_deref().map(str::trim);
    let owner = owner.filter(|o| !o.is_empty()).map(str::to_string);
    let (owner, remote, source_ref) = match forge {
        "GitLab" => (None, "origin", SourceRef::MergeRequestHead(number)),
        "Bitbucket" => {
            let source_ref = SourceRef::Branch(name.clone());
            (owner.filter(|_| fork), "origin", source_ref)
        }
        _ => {
            let remote = crate::github::lens_remote(lens)?;
            (owner, remote, SourceRef::PullHead(number))
        }
    };
    Ok(PrCheckoutSource {
        head: name,
        fork,
        same_repo: head.cross_repository == Some(false),
        owner,
        from: FetchFrom::Remote(remote),
        source_ref,
    })
}

/// Where checking a PR out would land, from local reads alone: no network, no forge CLI, no
/// lock and no write, so the page can ask on every branch switch. It asks the checkout's own
/// [`Wanted::choose`]; a failed read is an error, never "nothing is configured".
#[tauri::command]
pub async fn pr_checkout_plan(
    repo_path: String,
    number: u64,
    lens: Option<String>,
    head: PlanHead,
) -> AppResult<PrCheckoutPlan> {
    // First, since provider detection reads a failure as GitHub.
    read_addresses_anew(&repo_path, lens.as_deref()).await?;
    let forge = worktree_forge(
        crate::forge::detect_non_github(&repo_path)
            .await
            .map(|(p, _)| p),
    );
    let src = plan_source(forge, number, lens.as_deref(), &head)?;
    let owner = src.owner.as_deref();
    let prefixed = owner.map(|_| pr_local_branch_name(&src.head, true, owner));
    let plan = |current: Option<String>, refs_alias, lands_on: Option<String>, worktree_branch| {
        let named = |name: &str| {
            let mut names = [Some(src.head.as_str()), prefixed.as_deref()]
                .into_iter()
                .flatten();
            names.any(|asked| name == asked || (refs_alias && eq_ignoring_case(name, asked)))
        };
        PrCheckoutPlan {
            checked_out: lands_on.is_some() && lands_on == current,
            current_is_named_like_it: current.as_deref().is_some_and(named),
            current,
            lands_on,
            worktree_branch,
        }
    };
    // Bitbucket reports a deleted fork's PR as the same repository's, without an owner; GitLab
    // never names one.
    let told = head.head_repository_owner.as_deref();
    let is_told = told.is_some_and(|owner| !owner.trim().is_empty());
    let owner_unknown = (src.fork && owner.is_none()) || (!is_told && forge != "GitLab");
    let bad_prefix = prefixed
        .as_deref()
        .is_some_and(|p| validate_branch(p).is_err());
    if owner_unknown || bad_prefix || refuse_unusable_name(&src.head).is_err() {
        let current = current_branch_name(&repo_path).await?;
        return Ok(plan(current, false, None, None));
    }
    // The checkout's own answer, with the name of origin from the page in place of GitHub.
    let repo = if src.fork && forge == "GitHub" {
        let origin_now = std::future::ready(head.origin_repository.clone());
        let slug = head.head_repository.as_deref();
        fork_repo(&repo_path, slug, base_remote(&src), |_| origin_now).await?
    } else {
        HeadRepo::default()
    };
    let wanted = Wanted {
        repo_path: &repo_path,
        noun: request_noun(forge),
        src: &src,
        head: &repo,
    };
    let read = wanted.candidates().await?;
    let usable = |name: String| refuse_unusable_name(&name).is_ok().then_some(name);
    let chosen = |target| wanted.choose(&read, target).ok().map(|local| local.name);
    // `<owner>/<head>` even where the checkout refuses it, so that a worktree on it can still be
    // opened, but never a plain name it refuses, which is the user's own branch.
    let refused = || {
        let named = read.prefixed.as_ref().map(|prefixed| prefixed.name.clone());
        named.filter(|_| !wanted.takes_bare(&read, Target::Worktree))
    };
    let worktree_branch = match src.fork {
        true => prefixed.clone(),
        false => chosen(Target::Worktree).or_else(refused),
    };
    let lands_on = chosen(Target::Open).and_then(usable);
    Ok(plan(
        read.current.clone(),
        read.refs_alias,
        lands_on,
        worktree_branch.and_then(usable),
    ))
}

/// Checks a PR out into a new or existing linked worktree at `path` without the GitHub
/// CLI's `pr checkout`, on the gh worktree command's contract: an existing worktree
/// re-syncs by fast-forward, a diverged one returns `WorktreeDiverged`, and only a
/// retry with `force` and the confirmed `expected_head` resets it.
#[tauri::command]
pub async fn native_pr_checkout_worktree(
    state: tauri::State<'_, AppState>,
    repo_path: String,
    number: u64,
    lens: Option<String>,
    path: String,
    force: bool,
    expected_head: Option<String>,
) -> AppResult<()> {
    let path = worktree_path_arg(&path)?;
    refuse_ambiguous_worktree_path(path, cfg!(windows))?;
    let mode = force_mode(force, expected_head.as_deref())?;
    let lens = lens.as_deref();
    read_addresses_anew(&repo_path, lens).await?;
    let forge = worktree_forge(
        crate::forge::detect_non_github(&repo_path)
            .await
            .map(|(p, _)| p),
    );
    let (src, head) = judged_checkout_source(&repo_path, number, forge, lens).await?;
    let cred = fetch_credentials(&repo_path, &src.from).await?;
    Box::pin(worktree_checkout_core(
        &state, &repo_path, number, forge, &src, &head, &cred, path, mode,
    ))
    .await
}

/// A PR's fetched head.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrHead {
    pub commit: String,
    /// The head branch's name on the forge.
    pub branch: String,
    /// The forge says that the head is a branch of the repository itself.
    pub same_repo: bool,
    /// What in this commit can start programs on the user's computer once an agent or git works
    /// in a folder of it. Only of somebody else's head: the own repository's is trusted.
    pub runs: Vec<String>,
}

/// The fetch half of a checkout: writes no branch and no worktree. No local branch takes
/// the head's name, so a reserved one is fetched too.
async fn head_fetch_core(
    state: &AppState,
    repo_path: &str,
    number: u64,
    forge: &str,
    src: PrCheckoutSource,
    cred: &[String],
) -> AppResult<PrHead> {
    validate_branch(&src.head)?;
    let top = checkout_top(repo_path).await?;
    let (commit, _) = fetch_pr_tip(state, repo_path, &top, number, forge, &src, None, cred).await?;
    let runs = match src.same_repo {
        true => Vec::new(),
        false => {
            let runs = crate::live::places::runs_in_commit(&top, &commit).await;
            let noun = request_noun(forge);
            runs.map_err(|e| {
                AppError::Command(format!(
                    "GitDesktop couldn't check which files of this {noun} can start programs: {e}"
                ))
            })?
        }
    };
    Ok(PrHead {
        commit,
        branch: src.head,
        same_repo: src.same_repo,
        runs,
    })
}

/// Fetches a PR's head and answers its commit, for work that starts from it. Nothing but
/// a same-repository head's remote-tracking ref keeps the commit from git's cleanup.
#[tauri::command]
pub async fn pr_head_fetch(
    state: tauri::State<'_, AppState>,
    repo_path: String,
    number: u64,
    lens: Option<String>,
) -> AppResult<PrHead> {
    let forge = worktree_forge(
        crate::forge::detect_non_github(&repo_path)
            .await
            .map(|(p, _)| p),
    );
    let src = checkout_source(&repo_path, number, forge, lens.as_deref()).await?;
    let cred = fetch_credentials(&repo_path, &src.from).await?;
    Box::pin(head_fetch_core(
        &state, &repo_path, number, forge, src, &cred,
    ))
    .await
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use crate::git::worktree::diverged_message;
    use crate::source_scan::{
        appended, flips, holds, open_text, prepended, spliced, tokens, Kind, Scan,
    };

    async fn run(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?} in {repo}: {e}"))
            .stdout_lossy()
    }

    async fn exit(repo: &str, args: &[&str]) -> i32 {
        run_git_raw(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .code
    }

    async fn rev(repo: &str, r: &str) -> String {
        run(repo, &["rev-parse", r]).await.trim().to_string()
    }

    async fn head_ref(repo: &str) -> String {
        run(repo, &["symbolic-ref", "HEAD"])
            .await
            .trim()
            .to_string()
    }

    /// Made into text, the first two names read the same.
    #[cfg(unix)]
    #[test]
    fn folder_names_that_are_not_text_are_told_apart() {
        use std::os::unix::ffi::OsStrExt;
        let named = |name: &[u8]| Path::new("/gone").join(std::ffi::OsStr::from_bytes(name));
        let [one, two] = [named(b"repo-\xfe"), named(b"repo-\xff")];
        let text = one.to_string_lossy().into_owned();
        assert_eq!(text, two.to_string_lossy());
        assert!(!is_same_folder(&one, &two), "two names");
        assert!(!is_same_folder(&one, Path::new(&text)), "its text");
        assert!(is_same_folder(&one, &one.clone()), "one name");
        let [plain, slashed] = [named(b"repo"), named(b"repo/")];
        assert!(is_same_folder(&plain, &slashed), "one name as text");
    }

    /// A folder's id is unique on one computer only: two servers made from one image can give
    /// one id for two repositories, and so can a drive and a copy of it.
    #[cfg(windows)]
    #[test]
    fn the_place_of_two_paths_tells_whether_they_can_be_one_folder() {
        let (yes, no, unknown) = (Some(true), Some(false), None);
        for (a, b, expected) in [
            (r"\\?\C:\repo", r"\\?\UNC\localhost\C$\repo", yes),
            (r"\\?\C:\repo", r"\\?\UNC\127.0.0.1\C$\repo", yes),
            (r"\\?\C:\repo", r"\\?\UNC\my-pc\C$\repo", yes),
            (r"\\?\C:\repo", r"\\?\UNC\localhost\share\repo", yes),
            (r"\\?\UNC\LocalHost\c\repo", r"\\?\UNC\MY-PC\C$\repo", yes),
            (r"C:\repo", r"\\My-Pc\C$\repo", yes),
            (r"\\?\UNC\server\one\repo", r"\\?\UNC\SERVER\two\repo", yes),
            (r"\\?\C:\repo", r"\\?\c:\other", yes),
            (r"\\?\C:\repo", r"\\?\D:\repo", no),
            (r"\\?\C:\repo", r"\\?\UNC\server\C$\repo", no),
            (r"\\?\UNC\localhost\C$\repo", r"\\?\UNC\server\C$\repo", no),
            (r"\\?\UNC\server\C$\repo", r"\\?\UNC\server2\C$\repo", no),
            (r"\\?\UNC\server\C$\repo", r"\\?\UNC\server.lan\C$\repo", no),
            (r"\\?\C:\repo", r"\\?\UNC\localhost\D$\repo", no),
            (r"\\?\C:\repo", r"\\?\UNC\127.0.0.1\d$\repo", no),
            (r"\\?\C:\repo", r"\\?\UNC\my-pc\D$\repo", no),
            (r"\\?\UNC\server\C$\repo", r"\\?\UNC\SERVER\d$\repo", no),
            (r"\\?\UNC\localhost\C$\repo", r"\\?\UNC\my-pc\D$\repo", no),
            (r"C:\repo", r"\\localhost\c$\repo", yes),
            (r"\\?\UNC\server\C$\repo", r"\\?\UNC\server\share\repo", yes),
            (r"\\?\C:\repo", r"\\?\Volume{1}\repo", unknown),
            (r"\\?\UNC\localhost\C$\repo", r"\\?\Volume{1}\repo", unknown),
        ] {
            let [one, two] = [a, b].map(Path::new);
            assert_eq!(can_be_one_folder(one, two, "My-PC"), expected, "{a} {b}");
            assert_eq!(can_be_one_folder(two, one, "My-PC"), expected, "{b} {a}");
        }
        let [one, two] = [r"\\?\C:\repo", r"\\?\UNC\my-pc\C$\repo"].map(Path::new);
        assert_eq!(can_be_one_folder(one, two, ""), no, "no name known");
    }

    #[cfg(windows)]
    #[test]
    fn one_folder_is_told_by_its_id() {
        let base = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(base.path()).unwrap();
        let [one, two, link] = ["one", "two", "link"].map(|name| base.join(name));
        std::fs::create_dir(&one).unwrap();
        std::fs::create_dir(&two).unwrap();
        crate::fsops::link_cases::link(&link, &one);
        assert_eq!(is_one_folder(&one, &two), Some(false));
        assert_eq!(is_one_folder(&one, &link), Some(true));
        assert_eq!(is_one_folder(&one, &base.join("ONE")), Some(true));

        // What isn't there has no id, so the text decides, whatever its letter case.
        let [gone, capitals] = ["gone", "GONE"].map(|name| base.join(name));
        assert_eq!(is_one_folder(&gone, &capitals), None);
        assert!(is_same_folder(&gone, &capitals));
        assert!(!is_same_folder(&gone, &one));

        let text = one.to_string_lossy().replace('\\', "/");
        let shared = format!("//localhost/{}$/{}", &text[..1], &text[3..]);
        if let Err(e) = std::fs::read_dir(&shared) {
            println!("skipped over the network, {shared} doesn't answer: {e}");
            return;
        }
        assert!(!same_wt_path(&text, &shared));
        let shared = Path::new(&shared);
        assert_eq!(is_one_folder(&one, shared), Some(true));
        assert_eq!(is_one_folder(shared, &one), Some(true));
        assert_eq!(is_one_folder(&two, shared), Some(false));
        assert_eq!(is_one_folder(&gone, shared), None);
        assert!(!is_same_folder(&gone, shared));
    }

    /// Windows lets a folder be set to tell letter case apart.
    #[cfg(windows)]
    #[test]
    fn two_folders_that_differ_in_letter_case_alone_are_two() {
        let base = tempfile::tempdir().unwrap();
        let mut allow = std::process::Command::new("fsutil.exe");
        allow
            .args(["file", "setCaseSensitiveInfo"])
            .arg(base.path());
        let allowed = allow.arg("enable").output();
        if !allowed.as_ref().is_ok_and(|said| said.status.success()) {
            println!("skipped: no folder tells letter case apart here: {allowed:?}");
            return;
        }
        let [one, two] = ["Shop", "shop"].map(|name| base.path().join(name));
        std::fs::create_dir(&one).unwrap();
        std::fs::create_dir(&two).unwrap();
        assert!(!is_same_folder(&one, &two));
        assert!(is_same_folder(&one, &one.join("../Shop")));
    }

    /// HEAD's branch with exactly `refs/heads/` stripped.
    async fn on_branch(repo: &str) -> String {
        let full = head_ref(repo).await;
        full.strip_prefix("refs/heads/")
            .unwrap_or(&full)
            .to_string()
    }

    async fn heads(repo: &str) -> String {
        run(
            repo,
            &[
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                "refs/heads/",
            ],
        )
        .await
    }

    /// This process's pins left in `repo`.
    async fn own_pins(repo: &str) -> Vec<String> {
        let suffix = format!("-{}", std::process::id());
        run(
            repo,
            &["for-each-ref", "--format=%(refname)", "refs/gitdesktop/"],
        )
        .await
        .lines()
        .filter(|r| r.ends_with(&suffix))
        .map(str::to_string)
        .collect()
    }

    async fn ident(repo: &str) {
        run(repo, &["config", "user.email", "t@t.local"]).await;
        run(repo, &["config", "user.name", "T"]).await;
    }

    async fn commit(repo: &str, file: &str, content: &str, msg: &str) -> String {
        std::fs::write(std::path::Path::new(repo).join(file), content).unwrap();
        run(repo, &["add", "-A"]).await;
        run(repo, &["commit", "-qm", msg]).await;
        rev(repo, "HEAD").await
    }

    /// A bare `forge.git` (the clone's origin) and `fork.git`, both seeded with
    /// `main`; the PR head `feat` (one commit editing a.txt) is published on both and
    /// as forge.git's `refs/merge-requests/7/head`. The clone keeps no remote-tracking
    /// `feat`, so only the checkout's own fetch can write one.
    struct Fx {
        _dir: tempfile::TempDir,
        seed: String,
        forge: String,
        fork: String,
        clone: String,
        tip: String,
    }

    async fn forge_fixture(marker: &str) -> Fx {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-prc-{marker}-"))
            .tempdir()
            .expect("create temp dir");
        // git's own spelling of the temp dir (macOS `/var` → `/private/var`, a runner's
        // 8.3 TEMP expanded): the lexical exclude check compares against git's output.
        let base = dunce::canonicalize(dir.path()).expect("canonicalize temp dir");
        let p = |n: &str| base.join(n).to_string_lossy().into_owned();
        let (root, seed, forge, fork, clone) =
            (p(""), p("seed"), p("forge.git"), p("fork.git"), p("clone"));
        std::fs::create_dir_all(&seed).unwrap();
        run(&seed, &["init", "-q", "-b", "main"]).await;
        ident(&seed).await;
        commit(&seed, "a.txt", "base\n", "seed").await;
        run(&root, &["clone", "-q", "--bare", &seed, &forge]).await;
        run(&root, &["clone", "-q", "--bare", &seed, &fork]).await;
        run(&seed, &["switch", "-q", "-c", "feat"]).await;
        let tip = commit(&seed, "a.txt", "pr one\n", "pr one").await;
        let fx = Fx {
            _dir: dir,
            seed,
            forge,
            fork,
            clone,
            tip,
        };
        publish(&fx).await;
        run(&root, &["clone", "-q", &fx.forge, &fx.clone]).await;
        ident(&fx.clone).await;
        run(&fx.clone, &["update-ref", "-d", "refs/remotes/origin/feat"]).await;
        fx
    }

    async fn publish(fx: &Fx) {
        run(
            &fx.seed,
            &[
                "push",
                "-q",
                "-f",
                &fx.forge,
                "feat:refs/heads/feat",
                "feat:refs/merge-requests/7/head",
                "feat:refs/pull/7/head",
            ],
        )
        .await;
        run(
            &fx.seed,
            &["push", "-q", "-f", &fx.fork, "feat:refs/heads/feat"],
        )
        .await;
    }

    /// The forge's PR head gains a commit; returns the new tip.
    async fn advance(fx: &Fx, file: &str) -> String {
        let tip = commit(&fx.seed, file, "more\n", "pr more").await;
        publish(fx).await;
        tip
    }

    #[derive(Clone, Copy, Debug)]
    enum Arm {
        Gl,
        Bb,
        Bbf,
        Gh,
    }

    fn source(
        head: &str,
        fork: bool,
        same_repo: bool,
        owner: Option<&str>,
        from: FetchFrom,
        source_ref: SourceRef,
    ) -> PrCheckoutSource {
        PrCheckoutSource {
            head: head.into(),
            fork,
            same_repo,
            owner: owner.map(str::to_string),
            from,
            source_ref,
        }
    }

    /// The arm's source for head `feat`, its forge and the local name it lands on.
    fn arm(fx: &Fx, a: Arm) -> (PrCheckoutSource, &'static str, &'static str) {
        match a {
            Arm::Gl => (gl("feat", false, None), "GitLab", "feat"),
            Arm::Bb => (
                source(
                    "feat",
                    false,
                    true,
                    None,
                    FetchFrom::Remote("origin"),
                    SourceRef::Branch("feat".into()),
                ),
                "Bitbucket",
                "feat",
            ),
            Arm::Bbf => (
                source(
                    "feat",
                    true,
                    false,
                    Some("alice"),
                    FetchFrom::BitbucketUrl(fx.fork.clone()),
                    SourceRef::Branch("feat".into()),
                ),
                "Bitbucket",
                "alice/feat",
            ),
            Arm::Gh => (gh("feat", false, true, None), "GitHub", "feat"),
        }
    }

    fn gh(head: &str, fork: bool, same_repo: bool, owner: Option<&str>) -> PrCheckoutSource {
        source(
            head,
            fork,
            same_repo,
            owner,
            FetchFrom::Remote("origin"),
            SourceRef::PullHead(7),
        )
    }

    fn gl(head: &str, fork: bool, owner: Option<&str>) -> PrCheckoutSource {
        source(
            head,
            fork,
            !fork,
            owner,
            FetchFrom::Remote("origin"),
            SourceRef::MergeRequestHead(7),
        )
    }

    async fn plain(fx: &Fx, forge: &str, src: &PrCheckoutSource) -> AppResult<()> {
        plain_on(&AppState::default(), &fx.clone, forge, src).await
    }

    /// The plain checkout of a PR nothing more is known of, its landing branch dropped.
    async fn plain_on(
        state: &AppState,
        repo: &str,
        forge: &str,
        src: &PrCheckoutSource,
    ) -> AppResult<()> {
        let head = HeadRepo::default();
        plain_checkout_core(state, repo, 7, forge, src, &head, &[])
            .await
            .map(|_| ())
    }

    const ALL: [Arm; 3] = [Arm::Gl, Arm::Bb, Arm::Bbf];

    /// Every ref, worktree and HEAD of the clone but `refs/remotes/origin/feat`, which a
    /// same-repository checkout writes too, and whether there is a FETCH_HEAD.
    async fn all_but_tracking(fx: &Fx) -> (Vec<String>, String, String, bool) {
        let list = ["for-each-ref", "--format=%(refname) %(objectname)"];
        let refs = run(&fx.clone, &list).await;
        let refs = refs
            .lines()
            .filter(|r| !r.starts_with("refs/remotes/origin/feat "))
            .map(str::to_string)
            .collect();
        let fetch_head = std::path::Path::new(&fx.clone).join(".git/FETCH_HEAD");
        (
            refs,
            worktrees(&fx.clone).await,
            head_ref(&fx.clone).await,
            fetch_head.exists(),
        )
    }

    /// Each forge's own ref, a fork's included: the head's commit arrives, and nothing is
    /// written but what a checkout's fetch writes.
    #[tokio::test]
    async fn a_head_fetch_writes_no_branch_and_no_worktree() {
        for at in 0..7 {
            let fx = forge_fixture("head").await;
            let (forge, src, tracked) = match at {
                0 => ("GitHub", gh("feat", true, false, Some("alice")), false),
                1 => ("GitHub", gh("feat", true, false, None), false),
                2 => ("GitHub", gh("feat", false, true, None), true),
                3 => ("GitLab", gl("feat", true, Some("alice")), false),
                4 => ("GitLab", gl("feat", false, None), true),
                5 => ("Bitbucket", arm(&fx, Arm::Bb).0, true),
                _ => ("Bitbucket", arm(&fx, Arm::Bbf).0, false),
            };
            let before = all_but_tracking(&fx).await;
            let state = AppState::default();
            let same_repo = src.same_repo;
            let head = head_fetch_core(&state, &fx.clone, 7, forge, src, &[])
                .await
                .unwrap();
            let expected = PrHead {
                commit: fx.tip.clone(),
                branch: "feat".to_string(),
                same_repo,
                runs: Vec::new(),
            };
            assert_eq!(head, expected, "row {at}");
            run(&fx.clone, &["cat-file", "-e", &head.commit]).await;
            assert_eq!(all_but_tracking(&fx).await, before, "row {at}");
            let tracking = ["rev-parse", "-q", "--verify", "refs/remotes/origin/feat"];
            assert_eq!(exit(&fx.clone, &tracking).await == 0, tracked, "row {at}");
        }
    }

    /// Puts `entries` (mode, path) into the head's next commit without a file on the disk, so
    /// that names which differ only in letter case, and links, go in on every system.
    async fn head_with(fx: &Fx, entries: &[(&str, &str)]) {
        let blob = rev(&fx.seed, "HEAD:a.txt").await;
        run(&fx.seed, &["reset", "-q", "--hard", &fx.tip]).await;
        for (mode, path) in entries {
            let id = if *mode == "160000" { &fx.tip } else { &blob };
            let info = format!("{mode},{id},{path}");
            // What git for Windows would refuse to add, somebody else's git lets in.
            let any = [
                "-c",
                "core.ignoreCase=false",
                "-c",
                "core.protectNTFS=false",
            ];
            let add = ["update-index", "--add", "--cacheinfo", &info];
            let add = [&any[..], &add].concat();
            run(&fx.seed, &add).await;
        }
        run(&fx.seed, &["commit", "-q", "--allow-empty", "-m", "brings"]).await;
        publish(fx).await;
    }

    async fn head_of(fx: &Fx, same_repo: bool) -> AppResult<PrHead> {
        let src = match same_repo {
            true => gh("feat", false, true, None),
            false => gh("feat", true, false, Some("alice")),
        };
        head_fetch_core(&AppState::default(), &fx.clone, 7, "GitHub", src, &[]).await
    }

    async fn runs_of(fx: &Fx) -> Vec<String> {
        head_of(fx, false).await.unwrap().runs
    }

    #[tokio::test]
    async fn a_strangers_head_says_what_in_it_can_start_programs() {
        let fx = forge_fixture("head-runs").await;
        assert!(runs_of(&fx).await.is_empty(), "nothing of the kind");
        // What is in the user's own folder says nothing of the commit.
        std::fs::create_dir_all(std::path::Path::new(&fx.clone).join(".codex")).unwrap();
        std::fs::write(std::path::Path::new(&fx.clone).join(".mcp.json"), "{}").unwrap();
        let file = "100644";
        head_with(
            &fx,
            &[
                (file, ".claude/settings.json"),
                (file, ".github/hooks/x.json"),
                (file, ".github/workflows/ci.yml"),
                (file, "docs/a.md"),
                (file, "docs/.mcp.json"),
            ],
        )
        .await;
        assert_eq!(runs_of(&fx).await, [".claude/", ".github/hooks/"]);
        let own = head_of(&fx, true).await.unwrap();
        assert!(own.same_repo && own.runs.is_empty());

        head_with(&fx, &[(file, ".CLAUDE/settings.json"), (file, ".Mcp.json")]).await;
        assert_eq!(runs_of(&fx).await, [".CLAUDE/", ".Mcp.json"]);

        // A link or a submodule can hold any of it, and no listing shows that.
        head_with(&fx, &[("120000", ".github"), ("160000", ".agents")]).await;
        assert_eq!(runs_of(&fx).await, [".agents/", ".github"]);
    }

    #[tokio::test]
    async fn a_strangers_head_can_bring_the_hooks_that_git_runs() {
        let fx = forge_fixture("head-hooks").await;
        let hook = ("100755", ".githooks/post-checkout");
        head_with(&fx, &[hook, ("100755", "web/.husky/_/pre-commit")]).await;
        assert!(runs_of(&fx).await.is_empty(), "no setting names them");
        run(&fx.clone, &["config", "core.hooksPath", ".githooks"]).await;
        assert_eq!(runs_of(&fx).await, [".githooks/"]);
        run(&fx.clone, &["config", "core.hooksPath", "web/.husky/_"]).await;
        assert_eq!(runs_of(&fx).await, ["web/.husky/_/"]);

        std::fs::write(
            std::path::Path::new(&fx.clone).join(".git/config"),
            "[core\n",
        )
        .unwrap();
        assert!(crate::live::places::runs_in_commit(&fx.clone, &fx.tip)
            .await
            .is_err());
    }

    fn install(folder: &std::path::Path, name: &str, script: &str) {
        std::fs::create_dir_all(folder).unwrap();
        std::fs::write(folder.join(name), script).unwrap();
    }

    /// The scripts are cut down to what their managers' own have in them.
    const LEFTHOOK: &str = "#!/bin/sh\ncall_lefthook()\n{\n  lefthook \"$@\"\n}\ncall_lefthook run \"pre-commit\" \"$@\"\n";
    const PRE_COMMIT: &str = "#!/usr/bin/env bash\n# File generated by pre-commit: https://pre-commit.com\nARGS=(hook-impl --config=.pre-commit-config.yaml --hook-type=pre-commit)\nexec \"$INSTALL_PYTHON\" -mpre_commit \"${ARGS[@]}\"\n";
    const PREK: &str = "#!/bin/sh\n# File generated by prek: https://github.com/j178/prek\nexec \"$PREK\" hook-impl --hook-dir=\"$HERE\" -- \"$@\"\n";
    const OVERCOMMIT: &str = "#!/usr/bin/env ruby\nrequire 'overcommit'\n";
    const HUSKY_4: &str =
        "#!/bin/sh\n# husky\n\n# Created by Husky v4.3.8\n\n. \"$(dirname \"$0\")/husky.sh\"\n";
    const HUSKY_9: &str = "#!/usr/bin/env sh\n. \"$(dirname \"$0\")/h\"";
    const GIT_LFS: &str = "#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { printf >&2 \"\\n%s\\n\\n\" \"This repository is configured for Git LFS but 'git-lfs' was not found on your path.\"; exit 2; }\ngit lfs post-commit \"$@\"\n";

    #[tokio::test]
    async fn a_strangers_head_can_bring_what_an_installed_hook_reads() {
        let fx = forge_fixture("head-managers").await;
        let every = [
            ".Lefthook.yaml",
            ".config/lefthook-local.toml",
            ".overcommit.yml",
            ".pre-commit-config.yaml",
            "ci/hooks.yaml",
            "lefthook.md",
            "package.json",
            "prek.toml",
        ];
        head_with(&fx, &every.map(|name| ("100644", name))).await;
        let hooks = std::path::Path::new(&fx.clone).join(".git/hooks");
        install(&hooks, "pre-commit.sample", LEFTHOOK);
        std::fs::create_dir_all(hooks.join("lefthook.d")).unwrap();
        assert!(runs_of(&fx).await.is_empty(), "no hook reads them");

        let own_config = PRE_COMMIT.replace(".pre-commit-config.yaml", "ci/hooks.yaml");
        let of_lefthook = [".Lefthook.yaml", ".config/lefthook-local.toml"];
        for (script, expected) in [
            (LEFTHOOK, &of_lefthook[..]),
            (PRE_COMMIT, &[".pre-commit-config.yaml"][..]),
            (
                own_config.as_str(),
                &[".pre-commit-config.yaml", "ci/hooks.yaml"][..],
            ),
            (PREK, &[".pre-commit-config.yaml", "prek.toml"][..]),
            (OVERCOMMIT, &[".overcommit.yml"][..]),
            (HUSKY_4, &["package.json"][..]),
            (HUSKY_9, &[][..]),
            (GIT_LFS, &[][..]),
        ] {
            install(&hooks, "post-checkout", script);
            assert_eq!(runs_of(&fx).await, expected, "{script}");
        }

        // Every checkout of the repository has the hooks of a folder outside it.
        let shared = std::path::Path::new(&fx.seed).with_file_name("shared");
        install(&shared, "pre-commit", LEFTHOOK);
        let shared = shared.to_string_lossy();
        run(&fx.clone, &["config", "core.hooksPath", &shared]).await;
        assert_eq!(runs_of(&fx).await, of_lefthook);
        let nowhere = format!("{shared}/gone");
        run(&fx.clone, &["config", "core.hooksPath", &nowhere]).await;
        assert!(runs_of(&fx).await.is_empty());
    }

    #[tokio::test]
    async fn a_strangers_head_can_bring_what_a_hook_in_the_settings_reads() {
        let fx = forge_fixture("head-set-hooks").await;
        let every = [".pre-commit-config.yaml", "my hooks.yaml", "prek.toml"];
        head_with(&fx, &every.map(|name| ("100644", name))).await;
        let set = async |name: &str, command: &str| {
            run(&fx.clone, &["config", name, command]).await;
        };
        set("hook.mine.event", "post-checkout").await;
        set("hook.mine.command", "./tools/check --config=prek.toml").await;
        assert!(runs_of(&fx).await.is_empty(), "the user's own");

        // Both ways prek spells itself, and a command of the user's under the name prek gives it.
        let bare = "PREK=/usr/bin/prek; [ -x $PREK ] || PREK=prek; exec $PREK hook-impl --hook-type=post-checkout --";
        let quoted = "PREK='/a b/prek'; [ -x \"$PREK\" ] || PREK=prek; exec \"$PREK\" hook-impl --hook-type=post-checkout --config='my hooks.yaml' --";
        let discovered = [".pre-commit-config.yaml", "prek.toml"];
        for (name, command, expected) in [
            (
                "prek-managed-post-checkout",
                "exec tool hook-impl --",
                &discovered[..],
            ),
            ("other", bare, &discovered[..]),
            ("other", quoted, &every[..]),
        ] {
            let setting = format!("hook.{name}.command");
            set(&setting, command).await;
            assert_eq!(runs_of(&fx).await, expected, "{command}");
            run(&fx.clone, &["config", "--unset", &setting]).await;
        }

        // Without a folder of hooks git still runs those of its settings.
        set("hook.other.command", bare).await;
        let off = if cfg!(windows) { "nul" } else { "/dev/null" };
        set("core.hooksPath", off).await;
        assert_eq!(runs_of(&fx).await, discovered);
    }

    #[tokio::test]
    async fn a_hook_that_cant_be_read_is_an_error() {
        let fx = forge_fixture("head-unread-hook").await;
        let hooks = std::path::Path::new(&fx.clone).join(".git/hooks");
        install(&hooks, "post-checkout", GIT_LFS);
        let hook = hooks.join("post-checkout");
        #[cfg(windows)]
        let _held = {
            use std::os::windows::fs::OpenOptionsExt;
            let mut alone = std::fs::OpenOptions::new();
            alone.read(true).share_mode(0).open(&hook).unwrap()
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let nobody = std::fs::Permissions::from_mode(0o000);
            std::fs::set_permissions(&hook, nobody).unwrap();
            // Root may read anything.
            if std::fs::read(&hook).is_ok() {
                return;
            }
        }
        let refused = head_of(&fx, false).await.unwrap_err().to_string();
        assert!(refused.contains("post-checkout can't be read"), "{refused}");
    }

    /// Windows takes what is behind a colon for a part of the same file.
    #[tokio::test]
    async fn a_name_of_a_strangers_commit_says_nothing_of_its_own() {
        let fx = forge_fixture("head-names-shown").await;
        let text = format!(".claude:\u{202e}{} trust me", "x".repeat(80));
        let long = format!("tools/{}/hooks", "y".repeat(80));
        head_with(
            &fx,
            &[("100644", &text), ("100644", &format!("{long}/pre-commit"))],
        )
        .await;
        run(&fx.clone, &["config", "core.hooksPath", &long]).await;
        let runs = runs_of(&fx).await;
        let (start, end) = (
            format!("tools/{}", "y".repeat(24)),
            format!("{}/hooks/", "y".repeat(22)),
        );
        let mut expected = vec![format!("{start}…{end}")];
        if cfg!(windows) {
            expected.insert(
                0,
                format!(".claude:?{}…{} trust me", "x".repeat(21), "x".repeat(20)),
            );
        }
        assert_eq!(runs, expected);
        assert!(runs.iter().all(|name| name.chars().count() == 60));
    }

    /// The same path in this checkout is a link to another folder.
    #[tokio::test]
    async fn the_hooks_of_a_head_are_where_the_setting_says() {
        let fx = forge_fixture("head-linked").await;
        head_with(&fx, &[("100755", ".githooks/post-checkout")]).await;
        run(&fx.clone, &["config", "core.hooksPath", ".githooks"]).await;
        let clone = std::path::Path::new(&fx.clone);
        std::fs::create_dir(clone.join("tools")).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&clone.join(".githooks"), &clone.join("tools"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(clone.join("tools"), clone.join(".githooks")).unwrap();
        assert_eq!(runs_of(&fx).await, [".githooks/"]);
    }

    #[tokio::test]
    async fn a_commit_that_cant_be_read_is_an_error() {
        let fx = forge_fixture("head-unread").await;
        let gone = "0123456789012345678901234567890123456789";
        let runs = crate::live::places::runs_in_commit(&fx.clone, gone).await;
        assert!(runs.is_err());
    }

    #[test]
    fn a_head_reads_as_the_page_expects_it() {
        let head = PrHead {
            commit: "c".into(),
            branch: "b".into(),
            same_repo: false,
            runs: vec![".claude/".into()],
        };
        let expected = serde_json::json!({
            "commit": "c", "branch": "b", "sameRepo": false, "runs": [".claude/"],
        });
        assert_eq!(serde_json::to_value(head).unwrap(), expected);
    }

    /// A head that moved on, or was rewritten, answers its commit of now.
    #[tokio::test]
    async fn a_head_fetch_follows_a_head_that_moved() {
        let fx = forge_fixture("head-moved").await;
        let state = AppState::default();
        let fetch = || async {
            let src = arm(&fx, Arm::Gl).0;
            head_fetch_core(&state, &fx.clone, 7, "GitLab", src, &[])
                .await
                .unwrap()
                .commit
        };
        assert_eq!(fetch().await, fx.tip);
        let further = advance(&fx, "b.txt").await;
        assert_eq!(fetch().await, further);
        run(&fx.seed, &["reset", "-q", "--hard", "main"]).await;
        let rewritten = advance(&fx, "c.txt").await;
        assert_eq!(fetch().await, rewritten);
    }

    /// A kept agent session's branch is a head like any other here, while a checkout
    /// refuses to make a local branch of that name.
    #[tokio::test]
    async fn a_head_fetch_takes_a_session_branch_and_refuses_a_broken_name() {
        let fx = forge_fixture("head-names").await;
        let state = AppState::default();
        let fetch = |head: &'static str| {
            let src = gh(head, true, false, Some("alice"));
            head_fetch_core(&state, &fx.clone, 7, "GitHub", src, &[])
        };
        assert_eq!(fetch("gd/session/abc").await.unwrap().commit, fx.tip);
        for broken in ["-x", "a:b"] {
            let err = fetch(broken).await.unwrap_err();
            assert!(matches!(err, AppError::InvalidArgument(_)), "{err}");
        }
    }

    #[test]
    fn pr_local_branch_name_prefixes_only_a_fork_with_an_owner() {
        assert_eq!(pr_local_branch_name("feat", false, Some("alice")), "feat");
        assert_eq!(
            pr_local_branch_name("feat", true, Some("alice")),
            "alice/feat"
        );
        assert_eq!(pr_local_branch_name("feat", true, None), "feat");
        assert_eq!(
            pr_local_branch_name("feat", true, Some("grp/sub/proj")),
            "grp/sub/proj/feat"
        );
    }

    #[test]
    fn fetch_refspec_spells_each_source_into_the_pin() {
        // Concatenated, not formatted: the expected spellings stay plain literals.
        let pid = std::process::id().to_string();
        assert_eq!(
            fetch_refspec(&SourceRef::MergeRequestHead(7), 7).unwrap(),
            [
                "+refs/merge-requests/7/head:refs/gitdesktop/pr-checkout/7-",
                &pid
            ]
            .concat()
        );
        assert_eq!(
            fetch_refspec(&SourceRef::PullHead(7), 7).unwrap(),
            ["+refs/pull/7/head:refs/gitdesktop/pr-checkout/7-", &pid].concat()
        );
        assert_eq!(
            fetch_refspec(&SourceRef::Branch("feat/x".into()), 7).unwrap(),
            ["+refs/heads/feat/x:refs/gitdesktop/pr-checkout/7-", &pid].concat()
        );
        assert_eq!(qualified_head_ref("feat/x").unwrap(), "refs/heads/feat/x");
        for bad in [":x", "-x", "a*b", ""] {
            assert!(
                fetch_refspec(&SourceRef::Branch(bad.into()), 7).is_err(),
                "{bad}"
            );
            assert!(qualified_head_ref(bad).is_err(), "{bad}");
            assert!(tracking_refspec("origin", bad).is_err(), "{bad}");
        }
        assert_eq!(
            tracking_refspec("origin", "feat/x").unwrap(),
            "+refs/heads/feat/x:refs/remotes/origin/feat/x"
        );
    }

    #[test]
    fn worktree_forge_maps_none_to_github() {
        assert_eq!(worktree_forge(Some(Provider::GitLab)), "GitLab");
        assert_eq!(worktree_forge(Some(Provider::Bitbucket)), "Bitbucket");
        assert_eq!(worktree_forge(Some(Provider::GitHub)), "GitHub");
        assert_eq!(worktree_forge(None), "GitHub");
    }

    /// A fresh checkout lands on the local name at the fetched tip, leaves no
    /// pin and never touches FETCH_HEAD; a fork's prefix keeps the user's own `feat`.
    #[tokio::test]
    async fn plain_fresh_checkout_lands_on_the_pinned_tip() {
        for a in ALL {
            let fx = forge_fixture("p1").await;
            let (src, forge, local) = arm(&fx, a);
            let main = rev(&fx.clone, "HEAD").await;
            if matches!(a, Arm::Bbf) {
                run(&fx.clone, &["branch", "feat"]).await;
            }
            let fetch_head = std::path::Path::new(&fx.clone)
                .join(".git")
                .join("FETCH_HEAD");
            let bogus = format!("{main}\t\tbranch 'bogus' of nowhere\n");
            std::fs::write(&fetch_head, &bogus).unwrap();

            plain(&fx, forge, &src)
                .await
                .unwrap_or_else(|e| panic!("{a:?}: {e}"));

            assert_eq!(on_branch(&fx.clone).await, local, "{a:?}");
            assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip, "{a:?}");
            assert!(own_pins(&fx.clone).await.is_empty(), "{a:?}");
            assert_eq!(
                std::fs::read_to_string(&fetch_head).unwrap(),
                bogus,
                "{a:?}"
            );
            if matches!(a, Arm::Bbf) {
                assert_eq!(rev(&fx.clone, "refs/heads/feat").await, main);
            }
        }
    }

    /// A re-run fast-forwards to the advanced tip, from the branch itself
    /// and from another branch (switched first).
    #[tokio::test]
    async fn plain_rerun_fast_forwards_current_and_switched() {
        for a in ALL {
            for from_main in [false, true] {
                let fx = forge_fixture("p2").await;
                let (src, forge, local) = arm(&fx, a);
                plain(&fx, forge, &src).await.unwrap();
                if from_main {
                    run(&fx.clone, &["switch", "-q", "main"]).await;
                }
                let tip = advance(&fx, "c.txt").await;
                plain(&fx, forge, &src)
                    .await
                    .unwrap_or_else(|e| panic!("{a:?} {from_main}: {e}"));
                assert_eq!(on_branch(&fx.clone).await, local);
                assert_eq!(rev(&fx.clone, "HEAD").await, tip, "{a:?} {from_main}");
                assert!(own_pins(&fx.clone).await.is_empty());
            }
        }
    }

    /// A local branch with commits the PR lacks is refused before any write.
    #[tokio::test]
    async fn plain_diverged_branch_is_refused_unchanged() {
        for a in ALL {
            let fx = forge_fixture("p4").await;
            let (src, forge, local) = arm(&fx, a);
            plain(&fx, forge, &src).await.unwrap();
            commit(&fx.clone, "mine.txt", "mine\n", "mine").await;
            run(&fx.clone, &["switch", "-q", "main"]).await;
            advance(&fx, "c.txt").await;
            let before = heads(&fx.clone).await;

            let err = plain(&fx, forge, &src).await.unwrap_err();
            let noun = request_noun(forge);
            assert!(
                matches!(err, AppError::InvalidArgument(_)),
                "{a:?}: {err:?}"
            );
            assert!(
                err.to_string().contains(&format!(
                    "Your branch {local} has commits that aren't on the {noun}'s branch"
                )),
                "{a:?}: {err}"
            );
            assert_eq!(heads(&fx.clone).await, before, "{a:?}");
            assert_eq!(head_ref(&fx.clone).await, "refs/heads/main", "{a:?}");
            assert!(own_pins(&fx.clone).await.is_empty());
        }
    }

    /// An ownerless fork refuses while a bare-named branch exists, any case.
    #[tokio::test]
    async fn plain_ownerless_fork_refuses_a_bare_namesake() {
        for existing in ["feat", "Feat"] {
            let fx = forge_fixture("p5").await;
            run(&fx.clone, &["branch", existing]).await;
            let before = heads(&fx.clone).await;
            let err = plain(&fx, "GitLab", &gl("feat", true, None))
                .await
                .unwrap_err();
            assert_eq!(
                err.to_string(),
                "invalid argument: A branch named feat already exists and may be your own: GitLab no longer names this merge request's fork, so its branch can't be told apart from yours — nothing was checked out."
            );
            assert_eq!(heads(&fx.clone).await, before);
            assert_eq!(head_ref(&fx.clone).await, "refs/heads/main");
            assert!(own_pins(&fx.clone).await.is_empty());
        }
    }

    /// A reserved head, or an owner prefix spelling one, is refused before the
    /// fetch.
    #[tokio::test]
    async fn plain_reserved_names_refuse_before_the_fetch() {
        let fx = forge_fixture("p6").await;
        let before = heads(&fx.clone).await;
        let bb = |head: &str, fork: bool, owner: Option<&str>| {
            source(
                head,
                fork,
                !fork,
                owner,
                FetchFrom::Remote("origin"),
                SourceRef::Branch(head.into()),
            )
        };
        for (forge, src) in [
            ("GitLab", gl("gd/session/x", false, None)),
            ("GitLab", gl("session/x", true, Some("gd"))),
            ("Bitbucket", bb("gd/session/x", false, None)),
            ("Bitbucket", bb("session/x", true, Some("gd"))),
        ] {
            let err = plain(&fx, forge, &src).await.unwrap_err();
            assert!(
                err.to_string().contains("reserved for agent sessions"),
                "{forge} {}: {err}",
                src.head
            );
            assert_eq!(heads(&fx.clone).await, before);
            assert!(own_pins(&fx.clone).await.is_empty());
            assert_eq!(
                exit(
                    &fx.clone,
                    &[
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        "refs/remotes/origin/feat"
                    ]
                )
                .await,
                1
            );
        }
    }

    /// A dirty file the switch would overwrite is git's refusal; nothing moves.
    #[tokio::test]
    async fn plain_dirty_overlap_is_gits_refusal() {
        let fx = forge_fixture("p7").await;
        let a_txt = std::path::Path::new(&fx.clone).join("a.txt");
        std::fs::write(&a_txt, "local edit\n").unwrap();
        let before = heads(&fx.clone).await;
        let err = plain(&fx, "GitLab", &gl("feat", false, None))
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Git { .. }), "{err:?}");
        assert_eq!(head_ref(&fx.clone).await, "refs/heads/main");
        assert_eq!(heads(&fx.clone).await, before);
        assert_eq!(std::fs::read_to_string(&a_txt).unwrap(), "local edit\n");
    }

    /// An update holding the local branch refuses before the fetch or switch.
    // The serializing guard MUST span the awaits: it keeps the process-wide root
    // override installed for the whole body.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn plain_refuses_while_an_update_holds_the_branch() {
        use crate::git::update_marker as marker;
        let fx = forge_fixture("p9").await;
        let root = std::path::Path::new(&fx.clone)
            .parent()
            .unwrap()
            .join("gd-worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = marker::test_root_lock();
        let _override = marker::TestRootOverride::set(&root);
        let _live = marker::UpdateMarker::create_for(
            &root.join("gd-update-live"),
            "pr-checkout-update-holder",
        )
        .expect("the marker mints");

        let src = gl("pr-checkout-update-holder", false, None);
        let err = plain(&fx, "GitLab", &src).await.unwrap_err();
        assert_eq!(
            err.to_string(),
            marker::branch_update_refusal("pr-checkout-update-holder").to_string()
        );
        assert_eq!(head_ref(&fx.clone).await, "refs/heads/main");
        assert!(own_pins(&fx.clone).await.is_empty());
        assert_eq!(
            exit(
                &fx.clone,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/remotes/origin/pr-checkout-update-holder"
                ]
            )
            .await,
            1
        );
    }

    async fn config(repo: &str, key: &str) -> (i32, String) {
        let out = run_git_raw(Some(repo), &["config", "--get", key], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        (out.code, out.stdout_lossy().trim().to_string())
    }

    /// Only a proven same-repo creation gets an upstream, and its
    /// remote-tracking ref exists so the upstream isn't gone.
    #[tokio::test]
    async fn tracking_is_set_only_for_same_repo_creations() {
        for a in ALL {
            let fx = forge_fixture("t1").await;
            let (src, forge, local) = arm(&fx, a);
            plain(&fx, forge, &src).await.unwrap();
            let remote = config(&fx.clone, &format!("branch.{local}.remote")).await;
            if matches!(a, Arm::Bbf) {
                assert_eq!(remote.0, 1, "{a:?}: no upstream for a cross-repo branch");
                assert_eq!(
                    exit(
                        &fx.clone,
                        &[
                            "rev-parse",
                            "--verify",
                            "--quiet",
                            "refs/remotes/origin/alice/feat"
                        ]
                    )
                    .await,
                    1
                );
                continue;
            }
            assert_eq!(remote, (0, "origin".into()), "{a:?}");
            let merge = config(&fx.clone, &format!("branch.{local}.merge")).await;
            assert_eq!(merge, (0, "refs/heads/feat".into()), "{a:?}");
            assert_eq!(rev(&fx.clone, "refs/remotes/origin/feat").await, fx.tip);
            let track = run(
                &fx.clone,
                &[
                    "for-each-ref",
                    "--format=%(upstream:track)",
                    "refs/heads/feat",
                ],
            )
            .await;
            assert!(!track.contains("gone"), "{a:?}: {track}");
        }

        // A GitLab cross-project branch: no upstream, no remote-tracking ref of its name.
        let fx = forge_fixture("t1x").await;
        let src = gl("feat", true, Some("grp/sub/proj"));
        plain(&fx, "GitLab", &src).await.unwrap();
        assert_eq!(head_ref(&fx.clone).await, "refs/heads/grp/sub/proj/feat");
        assert_eq!(
            config(&fx.clone, "branch.grp/sub/proj/feat.remote").await.0,
            1
        );
        assert_eq!(
            exit(
                &fx.clone,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/remotes/origin/feat"
                ]
            )
            .await,
            1
        );

        // A pre-existing branch's config is never touched by a re-run.
        let fx = forge_fixture("t1e").await;
        run(&fx.clone, &["branch", "feat", "main"]).await;
        plain(&fx, "GitLab", &gl("feat", false, None))
            .await
            .unwrap();
        assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip);
        assert_eq!(config(&fx.clone, "branch.feat.remote").await.0, 1);

        worktree_tracking_rows().await;
    }

    /// The user asked for it, so what is there of it is theirs, as after any `worktree add`.
    #[tokio::test]
    async fn a_worktree_checkout_stays_when_a_hook_fails() {
        let fx = forge_fixture("wt-hook-fails").await;
        let (src, forge, local) = arm(&fx, Arm::Gl);
        let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(&hook, "#!/bin/sh\necho no install >&2\nexit 3\n");
        let path = beside(&fx, "wt");
        let error = wt(&fx, forge, &src, &path, None).await.unwrap_err();
        assert!(
            matches!(&error, AppError::Git { stderr, .. } if stderr.contains("no install")),
            "{error:?}"
        );
        assert_eq!(on_branch(&path).await, local);
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
    }

    /// The same tracking checks over the worktree flavor, per forge arm.
    async fn worktree_tracking_rows() {
        for a in [Arm::Gl, Arm::Bb, Arm::Gh] {
            let fx = forge_fixture("wt1").await;
            let (src, forge, local) = arm(&fx, a);
            let path = beside(&fx, "wt");
            wt(&fx, forge, &src, &path, None).await.unwrap();
            let key = |k: &str| format!("branch.{local}.{k}");
            assert_eq!(
                config(&fx.clone, &key("remote")).await,
                (0, "origin".into()),
                "{a:?}"
            );
            assert_eq!(
                config(&fx.clone, &key("merge")).await,
                (0, "refs/heads/feat".into()),
                "{a:?}"
            );
            assert_eq!(rev(&fx.clone, "refs/remotes/origin/feat").await, fx.tip);
            let track = run(
                &fx.clone,
                &[
                    "for-each-ref",
                    "--format=%(upstream:track)",
                    "refs/heads/feat",
                ],
            )
            .await;
            assert!(!track.contains("gone"), "{a:?}: {track}");
        }

        // Cross-repo creations, and a GitHub PR whose cross-repository flag is absent
        // (named bare, never proven same-repo): no upstream, no remote-tracking ref.
        let fx = forge_fixture("wt1x").await;
        let cases = [
            (
                "GitLab",
                gl("feat", true, Some("grp/sub/proj")),
                "grp/sub/proj/feat",
            ),
            ("Bitbucket", arm(&fx, Arm::Bbf).0, "alice/feat"),
            (
                "GitHub",
                gh("feat", true, false, Some("alice")),
                "alice/feat",
            ),
            ("GitHub", gh("feat", false, false, None), "feat"),
        ];
        for (i, (forge, src, local)) in cases.into_iter().enumerate() {
            let path = beside(&fx, &format!("wt{i}"));
            wt(&fx, forge, &src, &path, None)
                .await
                .unwrap_or_else(|e| panic!("{forge} {local}: {e}"));
            assert_eq!(on_branch(&path).await, local);
            assert_eq!(rev(&path, "HEAD").await, fx.tip);
            let remote = config(&fx.clone, &format!("branch.{local}.remote")).await;
            assert_eq!(remote.0, 1, "{forge} {local}");
            for r in [
                "refs/remotes/origin/feat",
                &format!("refs/remotes/origin/{local}"),
            ] {
                let found = exit(&fx.clone, &["rev-parse", "--verify", "--quiet", r]).await;
                assert_eq!(found, 1, "{forge} {local}: {r}");
            }
            run(&fx.clone, &["worktree", "remove", "--force", &path]).await;
            run(&fx.clone, &["branch", "-D", local]).await;
        }

        // A same-repo GitHub PR whose head branch is deleted: the pin-only retry checks
        // out refs/pull/7/head, untracked.
        let fx = forge_fixture("wt1d").await;
        run(&fx.forge, &["update-ref", "-d", "refs/heads/feat"]).await;
        let path = beside(&fx, "wt");
        wt(&fx, "GitHub", &gh("feat", false, true, None), &path, None)
            .await
            .unwrap();
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
        assert_eq!(config(&fx.clone, "branch.feat.remote").await.0, 1);
        assert!(own_pins(&fx.clone).await.is_empty());

        // An existing branch checked out into a new folder keeps its config untouched.
        let fx = forge_fixture("wt1e").await;
        run(&fx.clone, &["branch", "feat", "main"]).await;
        let path = beside(&fx, "wt");
        wt(&fx, "GitLab", &gl("feat", false, None), &path, None)
            .await
            .unwrap();
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
        assert_eq!(config(&fx.clone, "branch.feat.remote").await.0, 1);
    }

    /// Every exit of the fetch block leaves no pin of this process, and a
    /// foreign process's pin is never touched.
    #[tokio::test]
    async fn fetch_block_exits_leave_no_own_pin() {
        let src = gl("feat", false, None);
        let pin = pin_ref(7);

        // (a) the remote can't be reached.
        let fx = forge_fixture("pin-a").await;
        let missing = std::path::Path::new(&fx.forge).with_extension("missing");
        let missing = missing.to_string_lossy();
        run(&fx.clone, &["config", "remote.origin.url", &missing]).await;
        let err = plain(&fx, "GitLab", &src).await.unwrap_err();
        assert!(matches!(err, AppError::Git { .. }), "(a) {err:?}");
        assert!(own_pins(&fx.clone).await.is_empty(), "(a)");

        // (b) a stale own pin from a crashed run, and the PR's ref is gone.
        let fx = forge_fixture("pin-b").await;
        let main = rev(&fx.clone, "HEAD").await;
        run(&fx.clone, &["update-ref", &pin, &main]).await;
        run(
            &fx.forge,
            &["update-ref", "-d", "refs/merge-requests/7/head"],
        )
        .await;
        let err = plain(&fx, "GitLab", &src).await.unwrap_err();
        assert!(matches!(err, AppError::InvalidArgument(_)), "(b) {err:?}");
        assert!(
            err.to_string()
                .contains("GitLab no longer has this merge request's branch, so there's nothing to check out."),
            "(b) {err}"
        );
        assert!(
            err.to_string().contains("couldn't find remote ref"),
            "(b) {err}"
        );
        assert!(own_pins(&fx.clone).await.is_empty(), "(b)");

        // (c) the source ref names a tree, so the pin peels to no commit.
        let fx = forge_fixture("pin-c").await;
        let tree = rev(&fx.forge, "main^{tree}").await;
        run(
            &fx.forge,
            &["update-ref", "refs/merge-requests/7/head", &tree],
        )
        .await;
        let err = plain(&fx, "GitLab", &src).await.unwrap_err();
        assert_eq!(
            err.to_string(),
            "Couldn't read the merge request's fetched commit — try again.",
            "(c) {err:?}"
        );
        assert!(own_pins(&fx.clone).await.is_empty(), "(c)");

        // (d) another process's pin of the same PR is left byte-identical.
        let fx = forge_fixture("pin-d").await;
        let main = rev(&fx.clone, "HEAD").await;
        let foreign = format!("refs/gitdesktop/pr-checkout/7-{}", std::process::id() + 1);
        run(&fx.clone, &["update-ref", &foreign, &main]).await;
        plain(&fx, "GitLab", &src).await.unwrap();
        assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip, "(d)");
        assert_eq!(rev(&fx.clone, &foreign).await, main, "(d)");
        assert!(own_pins(&fx.clone).await.is_empty(), "(d)");

        // (e) a stale `origin/feat/x` blocks the tracking ref: the pin-only retry
        // checks out untracked.
        let fx = forge_fixture("pin-e").await;
        let main = rev(&fx.clone, "HEAD").await;
        run(
            &fx.clone,
            &["update-ref", "refs/remotes/origin/feat/x", &main],
        )
        .await;
        plain(&fx, "GitLab", &src).await.unwrap();
        assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip, "(e)");
        assert_eq!(config(&fx.clone, "branch.feat.remote").await.0, 1, "(e)");
        assert!(own_pins(&fx.clone).await.is_empty(), "(e)");

        // (e) on the GitHub worktree arm.
        let fx = forge_fixture("pin-eg").await;
        let main = rev(&fx.clone, "HEAD").await;
        run(
            &fx.clone,
            &["update-ref", "refs/remotes/origin/feat/x", &main],
        )
        .await;
        let path = beside(&fx, "wt");
        wt(&fx, "GitHub", &gh("feat", false, true, None), &path, None)
            .await
            .unwrap();
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "(e) gh");
        assert_eq!(config(&fx.clone, "branch.feat.remote").await.0, 1, "(e) gh");
        assert!(own_pins(&fx.clone).await.is_empty(), "(e) gh");

        // (e) on a Bitbucket same-repo PR, whose source IS refs/heads/feat.
        let fx = forge_fixture("pin-eb").await;
        let main = rev(&fx.clone, "HEAD").await;
        run(
            &fx.clone,
            &["update-ref", "refs/remotes/origin/feat/x", &main],
        )
        .await;
        let (src, forge, _) = arm(&fx, Arm::Bb);
        plain(&fx, forge, &src)
            .await
            .unwrap_or_else(|e| panic!("(e) bb: {e}"));
        assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip, "(e) bb");
        assert_eq!(config(&fx.clone, "branch.feat.remote").await.0, 1, "(e) bb");
        assert!(own_pins(&fx.clone).await.is_empty(), "(e) bb");
    }

    /// The plain flavor: a deleted head on a same-repo Bitbucket PR names the forge.
    #[tokio::test]
    async fn plain_missing_remote_ref_names_the_forge() {
        let fx = forge_fixture("w12p").await;
        let (src, forge, _) = arm(&fx, Arm::Bb);
        run(&fx.forge, &["update-ref", "-d", "refs/heads/feat"]).await;
        let err = plain(&fx, forge, &src).await.unwrap_err();
        assert!(
            err.to_string()
                .contains("Bitbucket no longer has this pull request's branch"),
            "{err}"
        );
        assert!(own_pins(&fx.clone).await.is_empty());
    }

    /// A path beside the clone, outside the repository.
    fn beside(fx: &Fx, name: &str) -> String {
        std::path::Path::new(&fx.clone)
            .parent()
            .unwrap()
            .join(name)
            .to_string_lossy()
            .into_owned()
    }

    async fn wt(
        fx: &Fx,
        forge: &str,
        src: &PrCheckoutSource,
        path: &str,
        expected: Option<&str>,
    ) -> AppResult<()> {
        wt_on(&AppState::default(), fx, forge, src, path, expected).await
    }

    async fn wt_on(
        state: &AppState,
        fx: &Fx,
        forge: &str,
        src: &PrCheckoutSource,
        path: &str,
        expected: Option<&str>,
    ) -> AppResult<()> {
        let mode = force_mode(expected.is_some(), expected)?;
        let head = HeadRepo::default();
        worktree_checkout_core(state, &fx.clone, 7, forge, src, &head, &[], path, mode).await
    }

    /// Drops the exclude line, so the next checkout into `.gitdesktop/worktrees/`
    /// re-appends it: the last step before the checkout takes its worktree's lock.
    fn clear_exclude(fx: &Fx) -> std::path::PathBuf {
        let exclude = std::path::Path::new(&fx.clone).join(".git/info/exclude");
        let kept: String = std::fs::read_to_string(&exclude)
            .unwrap_or_default()
            .lines()
            .filter(|l| *l != "/.gitdesktop/worktrees/")
            .map(|l| format!("{l}\n"))
            .collect();
        std::fs::write(&exclude, kept).unwrap();
        exclude
    }

    /// Holds `wt`'s working-tree lock until the checkout has re-appended the exclude
    /// line and had time to queue on the lock, then runs `mutate` and releases. The
    /// delay only weakens the pin under load (an early mutation is refused anyway).
    async fn mutate_under_hold(
        state: &AppState,
        wt: &str,
        exclude: &std::path::Path,
        mutate: impl std::future::Future<Output = ()>,
    ) {
        let domain = state.working_tree_lock(wt).await;
        let _hold = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test hold")
            .await
            .unwrap();
        after_exclude(exclude, mutate).await;
    }

    /// Renames a folder that another process (a git that just ended, a virus scanner) may
    /// hold a moment longer, which Windows refuses as a sharing violation.
    async fn rename_when_free(from: &str, to: &str) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while let Err(e) = std::fs::rename(from, to) {
            let is_held = cfg!(windows) && e.raw_os_error() == Some(32);
            let waits = is_held && tokio::time::Instant::now() < deadline;
            assert!(waits, "{from}: {e}");
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// [`mutate_under_hold`] over the repository's worktree-admin lock, the one a
    /// removal holds.
    async fn mutate_under_admin(
        state: &AppState,
        repo: &str,
        exclude: &std::path::Path,
        mutate: impl std::future::Future<Output = ()>,
    ) {
        let domain = state.worktree_admin_lock(repo).await;
        let _hold = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test removal")
            .await
            .unwrap();
        after_exclude(exclude, mutate).await;
    }

    /// Waits for the checkout's exclude line, then a margin for it to queue, then mutates.
    async fn after_exclude(
        exclude: &std::path::Path,
        mutate: impl std::future::Future<Output = ()>,
    ) {
        after_signal(
            || {
                let text = std::fs::read_to_string(exclude).unwrap_or_default();
                text.lines().any(|l| l == "/.gitdesktop/worktrees/")
            },
            mutate,
        )
        .await;
    }

    async fn after_signal(
        signal: impl Fn() -> bool,
        mutate: impl std::future::Future<Output = ()>,
    ) {
        let mut seen = false;
        for _ in 0..2400 {
            if signal() {
                seen = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(seen, "the checkout never reached its signal step");
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        mutate.await;
    }

    /// The worktree flavor from an open checkout unlinked while its fetch waits on the
    /// network lock is refused before the fetch: no pin, tracking ref or worktree. The test
    /// holds the network domain from the start and unlinks when the lock-wait hook fires.
    #[tokio::test]
    async fn an_unlinked_open_checkout_is_refused_before_the_fetch() {
        let fx = forge_fixture("lk-fetch").await;
        let open = std::path::Path::new(&fx.clone)
            .join(".gitdesktop/worktrees/open")
            .to_string_lossy()
            .into_owned();
        run(
            &fx.clone,
            &["worktree", "add", "-q", "-b", "other", &open, "main"],
        )
        .await;
        let target = beside(&fx, "wt");
        let state = AppState::default();
        let src = gl("feat", false, None);
        let mode = force_mode(false, None).unwrap();
        let domain = state.network_lock(&fx.clone).await;
        let held = acquire_repo_lock(&domain, std::time::Duration::ZERO, "a test fetch")
            .await
            .expect("the network domain is free");
        let (queued_tx, queued_rx) = tokio::sync::oneshot::channel::<()>();
        let queued_tx = std::sync::Mutex::new(Some(queued_tx));
        let queued: std::sync::Arc<dyn Fn() + Send + Sync> = std::sync::Arc::new(move || {
            if let Some(tx) = queued_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
        });
        let link = std::path::Path::new(&open).join(".git");
        let head = HeadRepo::default();
        let (got, fired) = tokio::join!(
            crate::git::remote::NETWORK_LOCK_WAIT_HOOK.scope(
                queued,
                worktree_checkout_core(&state, &open, 7, "GitLab", &src, &head, &[], &target, mode),
            ),
            // A checkout that ends before the lock drops the sender; the hold still frees.
            async move {
                let fired = queued_rx.await.is_ok();
                if fired {
                    std::fs::remove_file(&link).unwrap();
                }
                drop(held);
                fired
            }
        );
        assert!(
            fired,
            "the checkout never reached the network lock: {got:?}"
        );
        let err = got.unwrap_err();
        assert!(
            err.to_string().contains("changed during the checkout"),
            "{err}"
        );
        assert!(own_pins(&fx.clone).await.is_empty());
        let tracking = [
            "rev-parse",
            "--verify",
            "--quiet",
            "refs/remotes/origin/feat",
        ];
        assert_eq!(exit(&fx.clone, &tracking).await, 1);
        assert!(!std::path::Path::new(&target).exists());
    }

    /// The plain flavor in an open checkout that is itself a nested linked worktree: a
    /// removal's unlink while the checkout waits is refused, and the parent checkout is
    /// never switched. The fetched tracking ref is the signal that it is past its fetch.
    #[tokio::test]
    async fn plain_in_an_unlinked_worktree_never_mutates_the_parent() {
        let fx = forge_fixture("lk-plain").await;
        let open = std::path::Path::new(&fx.clone)
            .join(".gitdesktop/worktrees/open")
            .to_string_lossy()
            .into_owned();
        run(
            &fx.clone,
            &["worktree", "add", "-q", "-b", "other", &open, "main"],
        )
        .await;
        let a_before = read(&fx.clone, "a.txt");
        let tracking = std::path::Path::new(&fx.clone).join(".git/refs/remotes/origin/feat");
        let state = AppState::default();
        let src = gl("feat", false, None);
        let (got, ()) = tokio::join!(plain_on(&state, &open, "GitLab", &src), async {
            let domain = state.worktree_admin_lock(&fx.clone).await;
            let _hold = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test removal")
                .await
                .unwrap();
            after_signal(|| tracking.exists(), async {
                std::fs::remove_file(std::path::Path::new(&open).join(".git")).unwrap();
            })
            .await;
        });
        let err = got.unwrap_err();
        assert!(
            err.to_string().contains("changed during the checkout"),
            "{err}"
        );
        assert_eq!(head_ref(&fx.clone).await, "refs/heads/main");
        assert_eq!(read(&fx.clone, "a.txt"), a_before);
        let feat = ["rev-parse", "--verify", "--quiet", "refs/heads/feat"];
        assert_eq!(exit(&fx.clone, &feat).await, 1);
    }

    /// The sync guard: a worktree switched off the PR's branch while the re-run waits
    /// on its lock is refused, and the other branch is never fast-forwarded.
    #[tokio::test]
    async fn sync_rereads_the_branch_under_its_hold() {
        let rel = ".gitdesktop/worktrees/pr-7";
        let fx = forge_fixture("lk-sync").await;
        let src = gl("feat", false, None);
        wt(&fx, "GitLab", &src, rel, None).await.unwrap();
        let path = std::path::Path::new(&fx.clone)
            .join(rel)
            .to_string_lossy()
            .into_owned();
        advance(&fx, "c.txt").await;
        let exclude = clear_exclude(&fx);
        let state = AppState::default();
        let (got, ()) = tokio::join!(
            wt_on(&state, &fx, "GitLab", &src, rel, None),
            mutate_under_hold(&state, &path, &exclude, async {
                run(&path, &["switch", "-q", "-c", "other"]).await;
            })
        );
        assert_eq!(
            got.unwrap_err().to_string(),
            changed_during_checkout(rel).to_string()
        );
        assert_eq!(on_branch(&path).await, "other");
        assert_eq!(rev(&path, "refs/heads/other").await, fx.tip);
    }

    /// The switch guard: a worktree switched to the user's own bare `feat`, or a bare
    /// `feat` made for an ownerless fork, while the checkout waits on the worktree's lock
    /// is refused, and the worktree is never moved.
    #[tokio::test]
    async fn switch_rereads_the_branch_under_its_hold() {
        let rel = ".gitdesktop/worktrees/pr-7";
        // Some: the worktree is switched to the user's `feat`; None (ownerless fork): the
        // user creates a bare `feat` in the repository.
        for owner in [Some("alice"), None] {
            let fx = forge_fixture("lk-switch").await;
            let path = std::path::Path::new(&fx.clone)
                .join(rel)
                .to_string_lossy()
                .into_owned();
            run(
                &fx.clone,
                &["worktree", "add", "-q", "-b", "other", &path, "main"],
            )
            .await;
            let exclude = clear_exclude(&fx);
            let src = gh("feat", true, false, owner);
            let state = AppState::default();
            let (got, ()) = tokio::join!(
                wt_on(&state, &fx, "GitHub", &src, rel, None),
                mutate_under_hold(&state, &path, &exclude, async {
                    match owner {
                        Some(_) => run(&path, &["switch", "-q", "-c", "feat"]).await,
                        None => run(&fx.clone, &["branch", "feat", "main"]).await,
                    };
                })
            );
            assert_eq!(
                got.unwrap_err().to_string(),
                changed_during_checkout(rel).to_string(),
                "{owner:?}"
            );
            let on = if owner.is_some() { "feat" } else { "other" };
            assert_eq!(on_branch(&path).await, on, "{owner:?}");
            assert_eq!(rev(&path, "HEAD").await, rev(&fx.clone, "main").await);
        }
    }

    /// A removal's unlink while the checkout waits: the mutating arms take the admin
    /// lock the removal holds, and a worktree that lost its `.git` is refused, so git
    /// never runs in the orphaned folder, where it would act on the main checkout. The
    /// clone's HEAD is pointed at `feat` so the branch and HEAD re-reads, which git
    /// answers from the enclosing checkout there, can't refuse first.
    #[tokio::test]
    async fn an_unlinked_worktree_never_mutates_the_main_checkout() {
        let rel = ".gitdesktop/worktrees/pr-7";
        for force in [false, true] {
            let fx = forge_fixture("lk-unlink").await;
            let src = gl("feat", false, None);
            wt(&fx, "GitLab", &src, rel, None).await.unwrap();
            let path = std::path::Path::new(&fx.clone)
                .join(rel)
                .to_string_lossy()
                .into_owned();
            let expected = if force {
                Some(commit(&path, "mine.txt", "mine\n", "mine").await)
            } else {
                None
            };
            advance(&fx, "c.txt").await;
            let feat_before = rev(&fx.clone, "refs/heads/feat").await;
            let a_before = read(&fx.clone, "a.txt");
            let exclude = clear_exclude(&fx);
            let state = AppState::default();
            let (got, ()) = tokio::join!(
                wt_on(&state, &fx, "GitLab", &src, rel, expected.as_deref()),
                mutate_under_admin(&state, &fx.clone, &exclude, async {
                    std::fs::remove_file(std::path::Path::new(&path).join(".git")).unwrap();
                    run(&fx.clone, &["symbolic-ref", "HEAD", "refs/heads/feat"]).await;
                })
            );
            assert_eq!(
                got.unwrap_err().to_string(),
                changed_during_checkout(rel).to_string(),
                "force {force}"
            );
            assert_eq!(rev(&fx.clone, "refs/heads/feat").await, feat_before);
            assert_eq!(read(&fx.clone, "a.txt"), a_before, "force {force}");
            assert!(!std::path::Path::new(&fx.clone).join("c.txt").exists());
        }
    }

    /// Each forge's arm calls that forge's own lookup; every swapped arm fails the pin.
    #[test]
    fn checkout_source_dispatches_each_forge_to_its_own_lookup() {
        // Whole calls, arguments included: each arm passes the command's own `number`.
        let (gl, bb, gh) = (
            "crate::forge::gitlab::mr_checkout_source(repo_path, number)",
            "crate::forge::bitbucket::pr_checkout_source(repo_path, number)",
            "crate::github::pr::gh_pr_checkout_source(repo_path, number, lens)",
        );
        // One unguarded arm per forge pattern, whose value is the awaited plain call of that
        // forge's lookup with the command's own arguments; else the first unmet clause.
        let ok = |s: &Scan| -> Result<(), String> {
            for (pattern, path, args) in [
                (
                    "\"GitLab\"",
                    "crate::forge::gitlab::mr_checkout_source",
                    &["repo_path", "number"][..],
                ),
                (
                    "\"Bitbucket\"",
                    "crate::forge::bitbucket::pr_checkout_source",
                    &["repo_path", "number"][..],
                ),
                (
                    "_",
                    "crate::github::pr::gh_pr_checkout_source",
                    &["repo_path", "number", "lens"][..],
                ),
            ] {
                let arms = s
                    .nodes()
                    .kind(Kind::Arm)
                    .filter(|a| a.pat() == Some(tokens(pattern)));
                if arms.len() != 1 {
                    return Err(format!("one {pattern} arm"));
                }
                let looks_up = arms.first().is_some_and(|arm| {
                    let value = arm.body().map(|b| b.at());
                    !s.nodes()
                        .kind(Kind::Call)
                        .filter(|c| c.path() == path && c.args_are(args))
                        .filter(|c| c.chain_names() == ["await"])
                        .filter(|c| c.chain().first().map(|n| n.at()) == value)
                        .is_empty()
                });
                if !looks_up {
                    return Err(format!("{pattern} arm calls its lookup"));
                }
            }
            // The first `match forge` holds exactly the three unguarded arms, in order, so no
            // earlier or guarded arm can take a provider's value.
            let mut matches: Vec<_> = s
                .nodes()
                .kind(Kind::Match)
                .filter(|m| m.expr().is_some_and(|e| e.is("forge")))
                .iter()
                .collect();
            matches.sort_by_key(|m| m.at().start);
            let Some(m) = matches.first() else {
                return Err("no `match forge`".into());
            };
            let mut arms: Vec<_> = s
                .nodes()
                .kind(Kind::Arm)
                .filter(|a| a.parent().as_ref() == Some(m))
                .iter()
                .collect();
            arms.sort_by_key(|a| a.at().start);
            let pats: Vec<_> = arms.iter().map(|a| a.pat()).collect();
            if pats != ["\"GitLab\"", "\"Bitbucket\"", "_"].map(|p| Some(tokens(p))) {
                return Err("the `match forge` arms are not \"GitLab\", \"Bitbucket\", _".into());
            }
            if arms.iter().any(|a| a.guard().is_some()) {
                return Err("a guarded arm in the `match forge`".into());
            }
            Ok(())
        };
        let scan = Scan::of_fn(
            "git/pr_checkout.rs",
            include_str!("pr_checkout.rs"),
            "checkout_source",
        );
        if let Err(clause) = ok(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let label = scan.label();
        let (on_gl, on_bb, on_gh) = (
            "\"GitLab\" arm calls its lookup",
            "\"Bitbucket\" arm calls its lookup",
            "_ arm calls its lookup",
        );
        let literal = |call: &str| call.replacen("number", "1", 1);
        // The lookup call with `from`'s path replaced by `to`, found by span, so a comment or
        // a wrap inside the call never decides a swap.
        let respell = |text: &str, from: &str, to: &str| -> String {
            let path = &from[..from.find('(').expect("a call")];
            let at = Scan::body(label, text)
                .nodes()
                .kind(Kind::Call)
                .filter(|c| c.path() == path)
                .expect_one()
                .at();
            spliced(text, at.start..at.end, to)
        };
        let commented = [gl, bb, gh].iter().fold(body.clone(), |text, call| {
            respell(&text, call, &call.replacen("number", "/* n */ number", 1))
        });
        holds(&ok, &scan, &commented, "commented lookups");
        let swaps = [
            (gl.to_string(), bb.to_string(), on_gl),
            (bb.to_string(), gl.to_string(), on_bb),
            (gh.to_string(), gl.to_string(), on_gh),
            (gl.to_string(), literal(gl), on_gl),
            (bb.to_string(), literal(bb), on_bb),
            (gh.to_string(), literal(gh), on_gh),
        ];
        for base in [&body, &commented] {
            for (from, to, clause) in &swaps {
                let mutant = respell(base, from, to);
                flips(&ok, &scan, &mutant, &format!("{from} -> {to}"), clause);
            }
        }
        // The other lookup mutants are built from the calls' spans too.
        let call = |from: &str| {
            let path = &from[..from.find('(').expect("a call")];
            scan.nodes()
                .kind(Kind::Call)
                .filter(|c| c.path() == path)
                .expect_one()
        };
        let (gl_at, bb_at) = (call(gl).at(), call(bb).at());
        assert!(
            gl_at.end <= bb_at.start,
            "{label}: the GitLab lookup comes first"
        );
        let crossed = format!(
            "{}{}{}{}{}",
            &body[..gl_at.start],
            &body[bb_at.clone()],
            &body[gl_at.end..bb_at.start],
            &body[gl_at.clone()],
            &body[bb_at.end..]
        );
        let renamed = respell(
            &body,
            gl,
            &gl.replacen("gitlab::mr_checkout_source(", "gitlab::other(", 1),
        );
        let under_q = {
            let c = call(gl);
            let awaited = c.chain()[0].at();
            assert_eq!(&body[awaited.end - "await".len()..awaited.end], "await");
            spliced(&body, gl_at.start..awaited.end, &format!("{gl}?"))
        };
        let gl_arm = scan
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.pat() == Some(tokens("\"GitLab\"")))
            .first()
            .unwrap_or_else(|| panic!("{label}: no GitLab arm"))
            .at();
        let guarded_ahead = spliced(
            &body,
            gl_arm.start..gl_arm.start,
            &format!("f if f == \"GitLab\" => {bb}.await,\n        "),
        );
        let block = spliced(
            &body,
            gl_arm.start..gl_arm.end,
            &format!("\"GitLab\" => {{\n    let _ = {gl}.await;\n    {bb}.await\n}}"),
        );
        for (what, mutant, clause) in [
            (
                "a guarded GitLab arm",
                body.replacen("\"GitLab\" =>", "\"GitLab\" if true =>", 1),
                "a guarded arm in the `match forge`",
            ),
            (
                "a guarded Bitbucket arm",
                body.replacen("\"Bitbucket\" =>", "\"Bitbucket\" if true =>", 1),
                "a guarded arm in the `match forge`",
            ),
            (
                "a guarded fallback arm",
                body.replacen("_ =>", "_ if true =>", 1),
                "a guarded arm in the `match forge`",
            ),
            (
                "a guarded catch-all naming GitLab ahead of the plain arm",
                guarded_ahead,
                "the `match forge` arms are not \"GitLab\", \"Bitbucket\", _",
            ),
            ("an awaited lookup ahead of another value", block, on_gl),
            (
                "a lookup under `?`",
                under_q,
                on_gl,
            ),
            (
                "another crate path",
                respell(&body, gl, &gl.replacen("forge::", "other::", 1)),
                on_gl,
            ),
            (
                "a path ending in the lookup's whole path",
                respell(&body, gl, &format!("x::{gl}")),
                on_gl,
            ),
            ("the GitLab and Bitbucket calls crossed", crossed, on_gl),
            (
                "a second arm per pattern",
                appended(
                    label,
                    &body,
                    "match forge { \"GitLab\" => (), \"Bitbucket\" => (), _ => () }",
                ),
                "one \"GitLab\" arm",
            ),
            (
                "a macro lookup",
                body.replacen("mr_checkout_source(", "mr_checkout_source!(", 1),
                on_gl,
            ),
            (
                "a literal lookup",
                appended(
                    label,
                    &renamed,
                    "let _ = \"GitLab => crate::forge::gitlab::mr_checkout_source(repo_path, number)\"",
                ),
                on_gl,
            ),
        ] {
            flips(&ok, &scan, &mutant, what, clause);
        }
    }

    /// The open checkout unlinked while the worktree add waits on the admin lock (which
    /// a removal holds): refused inside the hold, before git could add the worktree to
    /// the enclosing repository, for a new branch and for an existing one.
    #[tokio::test]
    async fn an_unlinked_open_checkout_is_refused_before_the_add() {
        for existing in [false, true] {
            let fx = forge_fixture("lk-add").await;
            let open = std::path::Path::new(&fx.clone)
                .join(".gitdesktop/worktrees/open")
                .to_string_lossy()
                .into_owned();
            run(
                &fx.clone,
                &["worktree", "add", "-q", "-b", "other", &open, "main"],
            )
            .await;
            if existing {
                run(&fx.clone, &["branch", "feat", "main"]).await;
            }
            let target = std::path::Path::new(&fx.clone)
                .join(".gitdesktop/worktrees/pr-7")
                .to_string_lossy()
                .into_owned();
            let exclude = clear_exclude(&fx);
            let (list, branches) = (worktrees(&fx.clone).await, heads(&fx.clone).await);
            let state = AppState::default();
            let src = gl("feat", false, None);
            let mode = force_mode(false, None).unwrap();
            let head = HeadRepo::default();
            let (got, ()) = tokio::join!(
                worktree_checkout_core(&state, &open, 7, "GitLab", &src, &head, &[], &target, mode),
                mutate_under_admin(&state, &fx.clone, &exclude, async {
                    std::fs::remove_file(std::path::Path::new(&open).join(".git")).unwrap();
                })
            );
            let err = got.unwrap_err();
            assert!(
                err.to_string().contains("changed during the checkout"),
                "existing {existing}: {err}"
            );
            assert!(
                !std::path::Path::new(&target).exists(),
                "existing {existing}"
            );
            // Paths only: the unlink itself marks `open` prunable in the listing.
            let paths = |l: &str| -> Vec<String> {
                l.lines()
                    .filter(|r| r.starts_with("worktree "))
                    .map(str::to_string)
                    .collect()
            };
            let after = worktrees(&fx.clone).await;
            assert_eq!(paths(&after), paths(&list), "existing {existing}");
            assert_eq!(heads(&fx.clone).await, branches, "existing {existing}");
        }
    }

    /// On POSIX a trailing space is part of a folder's name, so the checkout's top level
    /// keeps it and the `.git` check probes the real folder.
    #[cfg(unix)]
    #[tokio::test]
    async fn checkout_top_keeps_a_trailing_space() {
        let dir = tempfile::Builder::new()
            .prefix("gd-prc-top-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().join("project ").to_string_lossy().into_owned();
        std::fs::create_dir_all(&repo).unwrap();
        run(&repo, &["init", "-q"]).await;
        let top = checkout_top(&repo).await.unwrap();
        assert!(top.ends_with("project "), "{top:?}");
        refuse_unlinked(&top, &top).await.unwrap();
    }

    /// The command gates its path before any lookup; the tests above call the core.
    #[test]
    fn worktree_command_gates_the_path_before_dispatch() {
        // Each gate's first plain call starts ahead of the first lookup of any callee suffix (a
        // method's name follows its receiver); else the first unmet clause.
        // A lookup or refusal read by token shape panics on its receiver or chain read (none
        // today), failing closed.
        let gated = |s: &Scan| -> Result<(), String> {
            let Some(dispatch) = s
                .reach("checkout_source")
                .iter()
                .map(|n| n.receiver().map_or(n.at().start, |r| r.at().end))
                .min()
            else {
                return Err("dispatch".into());
            };
            let first = |at: Option<usize>| at.is_some_and(|at| at < dispatch);
            if !first(s.calls("worktree_path_arg").first().map(|c| c.at().start)) {
                return Err("path arg".into());
            }
            let refusal = s
                .calls("refuse_ambiguous_worktree_path")
                .filter(|c| c.args_are(&["path", "cfg!(windows)"]) && c.chain_names() == ["?"])
                .first();
            if !first(refusal.map(|c| c.at().start)) {
                return Err("ambiguity".into());
            }
            if !first(s.calls("force_mode").first().map(|c| c.at().start)) {
                return Err("force".into());
            }
            Ok(())
        };
        let scan = Scan::of_fn(
            "git/pr_checkout.rs",
            include_str!("pr_checkout.rs"),
            "native_pr_checkout_worktree",
        );
        if let Err(clause) = gated(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let refusal = "    refuse_ambiguous_worktree_path(";
        let mode = "    let mode = force_mode(";
        for (what, mutant, clause) in [
            (
                "an early lookup",
                prepended(
                    scan.label(),
                    &body,
                    "let early = checkout_source(&repo_path, number, \"x\", None).await;",
                ),
                "path arg",
            ),
            (
                "a lookup ahead of the refusal",
                body.replacen(refusal, &format!("    checkout_source(a);\n{refusal}"), 1),
                "ambiguity",
            ),
            (
                "a lookup ahead of the force gate",
                body.replacen(mode, &format!("    checkout_source(a);\n{mode}"), 1),
                "force",
            ),
            (
                "an unconditional refusal",
                body.replacen("cfg!(windows)", "false", 1),
                "ambiguity",
            ),
            (
                "an unchecked refusal",
                body.replacen("cfg!(windows))?", "cfg!(windows))", 1),
                "ambiguity",
            ),
            (
                "a refusal checked under a method",
                body.replacen("cfg!(windows))?", "cfg!(windows))?.x()", 1),
                "ambiguity",
            ),
            (
                "a literal path gate",
                prepended(
                    scan.label(),
                    &body.replacen("worktree_path_arg(", "other(", 1),
                    "let _ = \"worktree_path_arg(&path)\";",
                ),
                "path arg",
            ),
            (
                "a literal refusal",
                prepended(
                    scan.label(),
                    &body.replacen(refusal, "    other(", 1),
                    "let _ = \"refuse_ambiguous_worktree_path(path, cfg!(windows))?\";",
                ),
                "ambiguity",
            ),
            (
                "a literal force gate",
                prepended(
                    scan.label(),
                    &body.replacen("force_mode(", "other(", 1),
                    "let _ = \"force_mode(force, expected_head.as_deref())?\";",
                ),
                "force",
            ),
            (
                "no lookup",
                body.replacen("checkout_source(&repo_path", "other(&repo_path", 1),
                "dispatch",
            ),
            (
                "a longer-named path gate",
                body.replacen("worktree_path_arg(", "xworktree_path_arg(", 1),
                "path arg",
            ),
            (
                "a longer-named refusal",
                body.replacen(refusal, "    xrefuse_ambiguous_worktree_path(", 1),
                "ambiguity",
            ),
            (
                "a longer-named force gate",
                body.replacen("force_mode(", "xforce_mode(", 1),
                "force",
            ),
            (
                "an early suffixed lookup",
                prepended(scan.label(), &body, "xcheckout_source(a);"),
                "path arg",
            ),
            (
                "an early method lookup",
                prepended(scan.label(), &body, "x.checkout_source(a);"),
                "path arg",
            ),
            (
                "an early lookup inside a method lookup's receiver",
                prepended(
                    scan.label(),
                    &body,
                    "(checkout_source(a), worktree_path_arg(&p)).checkout_source(b);",
                ),
                "path arg",
            ),
        ] {
            flips(&gated, &scan, &mutant, what, clause);
        }
        holds(
            &gated,
            &scan,
            &prepended(
                scan.label(),
                &body,
                "(worktree_path_arg(&p), refuse_ambiguous_worktree_path(path, cfg!(windows))?, \
                 force_mode(f, None)).checkout_source(a);",
            ),
            "the gates inside a lookup's receiver",
        );
        holds(
            &gated,
            &scan,
            &prepended(scan.label(), &body, "let _ = \"checkout_source(a)\";"),
            "a literal lookup ahead",
        );
        holds(
            &gated,
            &scan,
            &prepended(
                scan.label(),
                &body,
                "refuse_ambiguous_worktree_path(other, false);",
            ),
            "another refusal ahead",
        );
    }

    /// The force guard: a commit made while the forced retry waits on its lock is
    /// never reset away.
    #[tokio::test]
    async fn force_rereads_head_under_its_hold() {
        let rel = ".gitdesktop/worktrees/pr-7";
        let fx = forge_fixture("lk-force").await;
        let src = gl("feat", false, None);
        wt(&fx, "GitLab", &src, rel, None).await.unwrap();
        let path = std::path::Path::new(&fx.clone)
            .join(rel)
            .to_string_lossy()
            .into_owned();
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        advance(&fx, "c.txt").await;
        let exclude = clear_exclude(&fx);
        let state = AppState::default();
        let mut later = String::new();
        let (got, ()) = tokio::join!(
            wt_on(&state, &fx, "GitLab", &src, rel, Some(&mine)),
            mutate_under_hold(&state, &path, &exclude, async {
                later = commit(&path, "later.txt", "later\n", "later").await;
            })
        );
        assert_eq!(
            got.unwrap_err().to_string(),
            changed_since_confirm(rel).to_string()
        );
        assert_eq!(rev(&path, "HEAD").await, later);
    }

    /// The force guard's membership check: the worktree's folder swapped, while the
    /// retry waits, for another clone on the same branch at the confirmed HEAD (and
    /// holding the PR's tip) is never reset.
    #[tokio::test]
    async fn force_refuses_a_swapped_in_clone() {
        let rel = ".gitdesktop/worktrees/pr-7";
        let fx = forge_fixture("lk-swap").await;
        let src = gl("feat", false, None);
        wt(&fx, "GitLab", &src, rel, None).await.unwrap();
        let path = std::path::Path::new(&fx.clone)
            .join(rel)
            .to_string_lossy()
            .into_owned();
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        advance(&fx, "c.txt").await;
        let repl = beside(&fx, "repl");
        let root = beside(&fx, "");
        run(&root, &["clone", "-q", "--no-checkout", &fx.clone, &repl]).await;
        run(&repl, &["checkout", "-q", "-b", "feat", &mine]).await;
        run(
            &repl,
            &["fetch", "-q", &fx.forge, "refs/merge-requests/7/head"],
        )
        .await;
        let exclude = clear_exclude(&fx);
        let state = AppState::default();
        let (got, ()) = tokio::join!(
            wt_on(&state, &fx, "GitLab", &src, rel, Some(&mine)),
            mutate_under_hold(&state, &path, &exclude, async {
                rename_when_free(&path, &beside(&fx, "wt-old")).await;
                rename_when_free(&repl, &path).await;
            })
        );
        assert_eq!(
            got.unwrap_err().to_string(),
            changed_since_confirm(rel).to_string()
        );
        assert_eq!(rev(&path, "HEAD").await, mine);
        assert!(!std::path::Path::new(&path).join("c.txt").exists());
    }

    async fn worktrees(repo: &str) -> String {
        run(repo, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV).await
    }

    fn read(dir: &str, file: &str) -> String {
        std::fs::read_to_string(std::path::Path::new(dir).join(file)).unwrap()
    }

    fn write(dir: &str, file: &str, content: &str) {
        std::fs::write(std::path::Path::new(dir).join(file), content).unwrap();
    }

    const WT_ALL: [Arm; 4] = [Arm::Gl, Arm::Bb, Arm::Bbf, Arm::Gh];

    struct Div {
        path: String,
        shown_path: String,
        head: String,
        commits: usize,
        dirty: bool,
        message: String,
    }

    fn diverged(err: AppError) -> Div {
        let message = err.to_string();
        match err {
            AppError::WorktreeDiverged {
                path,
                shown_path,
                head,
                commits,
                dirty,
                ..
            } => Div {
                path,
                shown_path,
                head,
                commits: commits.len(),
                dirty,
                message,
            },
            other => panic!("expected WorktreeDiverged: {other:?}"),
        }
    }

    /// git's own refusal, its stderr carrying `needle`.
    fn git_refusal(err: AppError, needle: &str) {
        match err {
            AppError::Git { stderr, .. } => assert!(stderr.contains(needle), "{stderr}"),
            other => panic!("expected git's refusal: {other:?}"),
        }
    }

    /// A fresh worktree lands on the local name at the fetched tip; the open
    /// checkout, the pins and FETCH_HEAD are untouched.
    #[tokio::test]
    async fn worktree_fresh_checkout_lands_on_the_pinned_tip() {
        for a in WT_ALL {
            let fx = forge_fixture("w1").await;
            let (src, forge, local) = arm(&fx, a);
            let main = rev(&fx.clone, "HEAD").await;
            let fetch_head = std::path::Path::new(&fx.clone)
                .join(".git")
                .join("FETCH_HEAD");
            let bogus = format!("{main}\t\tbranch 'bogus' of nowhere\n");
            std::fs::write(&fetch_head, &bogus).unwrap();
            let path = beside(&fx, "wt");

            wt(&fx, forge, &src, &path, None)
                .await
                .unwrap_or_else(|e| panic!("{a:?}: {e}"));

            assert_eq!(on_branch(&path).await, local, "{a:?}");
            assert_eq!(rev(&path, "HEAD").await, fx.tip, "{a:?}");
            assert_eq!(head_ref(&fx.clone).await, "refs/heads/main", "{a:?}");
            assert!(own_pins(&fx.clone).await.is_empty(), "{a:?}");
            let kept = std::fs::read_to_string(&fetch_head).unwrap();
            assert_eq!(kept, bogus, "{a:?}");
        }
    }

    /// A re-run into the same worktree fast-forwards to the advanced tip.
    #[tokio::test]
    async fn worktree_rerun_fast_forwards() {
        for a in WT_ALL {
            let fx = forge_fixture("w2").await;
            let (src, forge, local) = arm(&fx, a);
            let path = beside(&fx, "wt");
            wt(&fx, forge, &src, &path, None).await.unwrap();
            let tip = advance(&fx, "c.txt").await;
            wt(&fx, forge, &src, &path, None)
                .await
                .unwrap_or_else(|e| panic!("{a:?}: {e}"));
            assert_eq!(on_branch(&path).await, local, "{a:?}");
            assert_eq!(rev(&path, "HEAD").await, tip, "{a:?}");
            assert!(own_pins(&fx.clone).await.is_empty(), "{a:?}");
        }
    }

    /// A diverged worktree is refused before any write; a relative target keeps
    /// its echo in `path` while the message names git's absolute spelling.
    #[tokio::test]
    async fn worktree_diverged_rerun_is_refused_unchanged() {
        let rel = ".gitdesktop/worktrees/pr-7";
        for a in WT_ALL {
            let fx = forge_fixture("w3").await;
            let (src, forge, _) = arm(&fx, a);
            wt(&fx, forge, &src, rel, None).await.unwrap();
            let path = std::path::Path::new(&fx.clone)
                .join(rel)
                .to_string_lossy()
                .into_owned();
            let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
            advance(&fx, "c.txt").await;

            let err = wt(&fx, forge, &src, rel, None).await.unwrap_err();
            let wire = serde_json::to_value(&err).unwrap();
            let d = diverged(err);
            assert_eq!(d.path, rel, "{a:?}");
            assert_eq!(wire["path"], rel, "{a:?}");
            assert_eq!(
                (d.head.as_str(), d.commits, d.dirty),
                (mine.as_str(), 1, false)
            );
            assert!(
                std::path::Path::new(&d.shown_path).is_absolute(),
                "{}",
                d.shown_path
            );
            assert_eq!(
                std::fs::canonicalize(&d.shown_path).unwrap(),
                std::fs::canonicalize(&path).unwrap()
            );
            assert_eq!(d.message, diverged_message(&d.shown_path, 1, false, false));
            assert_eq!(wire["message"], d.message.as_str());
            assert_eq!(rev(&path, "HEAD").await, mine, "{a:?}");
            assert!(own_pins(&fx.clone).await.is_empty(), "{a:?}");
        }
    }

    /// A forced retry at the confirmed head resets to the fetched tip; a stale
    /// confirm changes nothing.
    #[tokio::test]
    async fn worktree_force_resets_only_at_the_confirmed_head() {
        for a in WT_ALL {
            let fx = forge_fixture("w4").await;
            let (src, forge, _) = arm(&fx, a);
            let path = beside(&fx, "wt");
            wt(&fx, forge, &src, &path, None).await.unwrap();
            commit(&path, "mine.txt", "mine\n", "mine").await;
            let tip = advance(&fx, "c.txt").await;
            let d = diverged(wt(&fx, forge, &src, &path, None).await.unwrap_err());

            wt(&fx, forge, &src, &path, Some(&d.head))
                .await
                .unwrap_or_else(|e| panic!("{a:?}: {e}"));
            assert_eq!(rev(&path, "HEAD").await, tip, "{a:?}");

            let err = wt(&fx, forge, &src, &path, Some(&d.head))
                .await
                .unwrap_err();
            assert_eq!(err.to_string(), changed_since_confirm(&path).to_string());
            assert_eq!(rev(&path, "HEAD").await, tip, "{a:?}");
            assert!(own_pins(&fx.clone).await.is_empty(), "{a:?}");
        }
    }

    /// Dirty tracked changes ride a commit divergence as `dirty`.
    #[tokio::test]
    async fn worktree_dirty_divergence_reports_dirty() {
        for a in [Arm::Gl, Arm::Gh] {
            let fx = forge_fixture("w5").await;
            let (src, forge, _) = arm(&fx, a);
            let path = beside(&fx, "wt");
            wt(&fx, forge, &src, &path, None).await.unwrap();
            let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
            write(&path, "a.txt", "local edit\n");
            advance(&fx, "c.txt").await;
            let d = diverged(wt(&fx, forge, &src, &path, None).await.unwrap_err());
            assert!(d.dirty, "{a:?}");
            assert_eq!(d.head, mine);
            assert_eq!(read(&path, "a.txt"), "local edit\n");
        }
    }

    /// A reserved head, or an owner prefix spelling one, refuses before the fetch
    /// on every forge.
    #[tokio::test]
    async fn worktree_reserved_names_refuse_before_the_fetch() {
        let fx = forge_fixture("w6").await;
        let path = beside(&fx, "wt");
        let before = worktrees(&fx.clone).await;
        let srcs = |head: &str, fork: bool, owner: Option<&str>| {
            [
                ("GitLab", gl(head, fork, owner)),
                (
                    "Bitbucket",
                    source(
                        head,
                        fork,
                        !fork,
                        owner,
                        FetchFrom::Remote("origin"),
                        SourceRef::Branch(head.into()),
                    ),
                ),
                (
                    "Bitbucket",
                    source(
                        head,
                        fork,
                        false,
                        owner,
                        FetchFrom::BitbucketUrl(fx.fork.clone()),
                        SourceRef::Branch(head.into()),
                    ),
                ),
                ("GitHub", gh(head, fork, !fork, owner)),
            ]
        };
        let cases = srcs("gd/session/x", false, None).into_iter().chain(srcs(
            "session/x",
            true,
            Some("gd"),
        ));
        for (forge, src) in cases {
            let err = wt(&fx, forge, &src, &path, None).await.unwrap_err();
            assert!(
                err.to_string().contains("reserved for agent sessions"),
                "{forge} {}: {err}",
                src.head
            );
            assert_eq!(worktrees(&fx.clone).await, before);
            assert!(!std::path::Path::new(&path).exists());
            assert!(own_pins(&fx.clone).await.is_empty());
        }
    }

    /// An ownerless fork refuses while a bare-named branch exists, in the forge's
    /// own words; nothing is created.
    #[tokio::test]
    async fn worktree_ownerless_fork_refuses_a_bare_namesake() {
        let cases = [
            (
                "GitLab",
                gl("feat", true, None),
                "invalid argument: A branch named feat already exists and may be your own: GitLab no longer names this merge request's fork, so its branch can't be told apart from yours — nothing was checked out.",
            ),
            (
                "GitHub",
                gh("feat", true, false, None),
                "invalid argument: A branch named feat already exists and may be your own: GitHub no longer names this pull request's fork, so its branch can't be told apart from yours — nothing was checked out.",
            ),
        ];
        for (forge, src, expected) in cases {
            let fx = forge_fixture("w7").await;
            run(&fx.clone, &["branch", "feat"]).await;
            let path = beside(&fx, "wt");
            let before = (heads(&fx.clone).await, worktrees(&fx.clone).await);
            let err = wt(&fx, forge, &src, &path, None).await.unwrap_err();
            assert_eq!(err.to_string(), expected);
            let after = (heads(&fx.clone).await, worktrees(&fx.clone).await);
            assert_eq!(after, before, "{forge}");
            assert!(!std::path::Path::new(&path).exists());
            assert!(own_pins(&fx.clone).await.is_empty());
        }
    }

    /// A GitLab cross-project branch carries the source project's full path, and
    /// a re-run into the same folder fast-forwards it.
    #[tokio::test]
    async fn worktree_gitlab_cross_project_rerun_syncs() {
        let fx = forge_fixture("w8").await;
        let src = gl("feat", true, Some("grp/sub/proj"));
        let path = beside(&fx, "wt");
        wt(&fx, "GitLab", &src, &path, None).await.unwrap();
        assert_eq!(on_branch(&path).await, "grp/sub/proj/feat");
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
        let tip = advance(&fx, "c.txt").await;
        wt(&fx, "GitLab", &src, &path, None).await.unwrap();
        assert_eq!(on_branch(&path).await, "grp/sub/proj/feat");
        assert_eq!(rev(&path, "HEAD").await, tip);
    }

    /// A linked worktree on another branch is switched to the PR's and synced.
    #[tokio::test]
    async fn worktree_on_another_branch_is_switched() {
        let fx = forge_fixture("w9").await;
        let path = beside(&fx, "wt");
        run(
            &fx.clone,
            &["worktree", "add", "-q", "-b", "other", &path, "main"],
        )
        .await;
        wt(&fx, "GitLab", &gl("feat", false, None), &path, None)
            .await
            .unwrap();
        assert_eq!(on_branch(&path).await, "feat");
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
        assert_eq!(
            config(&fx.clone, "branch.feat.remote").await,
            (0, "origin".into())
        );

        // A detached linked worktree is switched too.
        let fx = forge_fixture("w9d").await;
        let path = beside(&fx, "wt");
        run(
            &fx.clone,
            &["worktree", "add", "-q", "--detach", &path, "main"],
        )
        .await;
        wt(&fx, "GitLab", &gl("feat", false, None), &path, None)
            .await
            .unwrap();
        assert_eq!(on_branch(&path).await, "feat");
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
    }

    /// An existing diverged branch lands in its new worktree before
    /// `WorktreeDiverged` returns, so the forced retry can reset it.
    #[tokio::test]
    async fn worktree_existing_diverged_branch_lands_then_resets() {
        let fx = forge_fixture("w10").await;
        run(&fx.clone, &["switch", "-q", "-c", "feat"]).await;
        let mine = commit(&fx.clone, "mine.txt", "mine\n", "mine").await;
        run(&fx.clone, &["switch", "-q", "main"]).await;
        let path = beside(&fx, "wt");
        let src = gl("feat", false, None);
        let d = diverged(wt(&fx, "GitLab", &src, &path, None).await.unwrap_err());
        assert_eq!((d.head.as_str(), d.commits), (mine.as_str(), 1));
        assert_eq!(on_branch(&path).await, "feat");
        assert_eq!(rev(&path, "HEAD").await, mine);
        wt(&fx, "GitLab", &src, &path, Some(&d.head)).await.unwrap();
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
        assert_eq!(head_ref(&fx.clone).await, "refs/heads/main");
    }

    /// A non-empty folder gets the shared not-empty sentence; the main checkout
    /// gets the gate's refusal.
    #[tokio::test]
    async fn worktree_refuses_a_full_folder_and_the_main_checkout() {
        let fx = forge_fixture("w11").await;
        let src = gl("feat", false, None);
        let path = beside(&fx, "full");
        std::fs::create_dir_all(&path).unwrap();
        write(&path, "keep.txt", "keep\n");
        let before = worktrees(&fx.clone).await;
        let branches = heads(&fx.clone).await;
        let err = wt(&fx, "GitLab", &src, &path, None).await.unwrap_err();
        assert_eq!(heads(&fx.clone).await, branches, "no stray branch");
        assert!(matches!(err, AppError::InvalidArgument(_)), "{err:?}");
        assert!(
            err.to_string()
                .contains(&format!("{path} isn't empty — pick a new or empty folder.")),
            "{err}"
        );
        assert_eq!(worktrees(&fx.clone).await, before);
        assert_eq!(read(&path, "keep.txt"), "keep\n");

        let clone = fx.clone.clone();
        let err = wt(&fx, "GitLab", &src, &clone, None).await.unwrap_err();
        assert_eq!(
            err.to_string(),
            format!("invalid argument: {clone} is this repository's main checkout — pick a new folder, or the pull request's own worktree.")
        );
        assert_eq!(head_ref(&fx.clone).await, "refs/heads/main");
        assert!(own_pins(&fx.clone).await.is_empty());
    }

    /// A missing remote ref names the forge and its noun; no pin is left.
    #[tokio::test]
    async fn worktree_missing_remote_ref_names_the_forge() {
        for a in [Arm::Gl, Arm::Bbf] {
            let fx = forge_fixture("w12").await;
            let (src, forge, _) = arm(&fx, a);
            let (bare, gone, expected) = match a {
                Arm::Gl => (
                    &fx.forge,
                    "refs/merge-requests/7/head",
                    "GitLab no longer has this merge request's branch",
                ),
                _ => (
                    &fx.fork,
                    "refs/heads/feat",
                    "Bitbucket no longer has this pull request's branch",
                ),
            };
            run(bare, &["update-ref", "-d", gone]).await;
            let path = beside(&fx, "wt");
            let err = wt(&fx, forge, &src, &path, None).await.unwrap_err();
            assert!(err.to_string().contains(expected), "{a:?}: {err}");
            assert!(
                err.to_string().contains("couldn't find remote ref"),
                "{err}"
            );
            assert!(!std::path::Path::new(&path).exists());
            assert!(own_pins(&fx.clone).await.is_empty());
        }
    }

    /// A GitLab worktree checked out at the PR's first tip, for one parity case.
    async fn par(marker: &str) -> (Fx, PrCheckoutSource, String) {
        let fx = forge_fixture(marker).await;
        let src = gl("feat", false, None);
        let path = beside(&fx, "wt");
        wt(&fx, "GitLab", &src, &path, None).await.unwrap();
        (fx, src, path)
    }

    /// Per tree state, the native re-run lands on the gh path's outcome (each labeled
    /// case below); the next test's S10 is the one deliberate break.
    #[tokio::test]
    async fn rerun_matches_the_gh_path_per_tree_state() {
        // S1: clean and behind fast-forwards.
        let (fx, src, path) = par("s1").await;
        let tip = advance(&fx, "c.txt").await;
        wt(&fx, "GitLab", &src, &path, None).await.unwrap();
        assert_eq!(rev(&path, "HEAD").await, tip, "S1");

        // S2: equal, then ahead, are up to date with nothing written.
        let (fx, src, path) = par("s2").await;
        wt(&fx, "GitLab", &src, &path, None).await.unwrap();
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "S2 equal");
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        wt(&fx, "GitLab", &src, &path, None).await.unwrap();
        assert_eq!(rev(&path, "HEAD").await, mine, "S2 ahead");

        // S3: clean and diverged is refused, clean.
        let (fx, src, path) = par("s3").await;
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        advance(&fx, "c.txt").await;
        let d = diverged(wt(&fx, "GitLab", &src, &path, None).await.unwrap_err());
        assert!(!d.dirty, "S3");
        assert_eq!(rev(&path, "HEAD").await, mine, "S3");

        // S4: dirty and diverged is refused as dirty.
        let (fx, src, path) = par("s4").await;
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        write(&path, "a.txt", "local\n");
        advance(&fx, "c.txt").await;
        let d = diverged(wt(&fx, "GitLab", &src, &path, None).await.unwrap_err());
        assert!(d.dirty, "S4");
        assert_eq!(rev(&path, "HEAD").await, mine, "S4");
        assert_eq!(read(&path, "a.txt"), "local\n", "S4");

        // S5: dirty and behind, no overlap: fast-forwards, the edit carried.
        let (fx, src, path) = par("s5").await;
        write(&path, "a.txt", "local\n");
        let tip = advance(&fx, "c.txt").await;
        wt(&fx, "GitLab", &src, &path, None)
            .await
            .unwrap_or_else(|e| panic!("S5: {e}"));
        assert_eq!(rev(&path, "HEAD").await, tip, "S5");
        assert_eq!(read(&path, "a.txt"), "local\n", "S5");

        // S6: dirty and behind, overlapping: git's fast-forward refusal, no divergence.
        let (fx, src, path) = par("s6").await;
        write(&path, "a.txt", "local\n");
        advance(&fx, "a.txt").await;
        let err = wt(&fx, "GitLab", &src, &path, None).await.unwrap_err();
        git_refusal(err, "would be overwritten");
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "S6");
        assert_eq!(read(&path, "a.txt"), "local\n", "S6");

        // S7: an untracked file where the PR adds one: git's refusal.
        let (fx, src, path) = par("s7").await;
        write(&path, "c.txt", "mine\n");
        advance(&fx, "c.txt").await;
        let err = wt(&fx, "GitLab", &src, &path, None).await.unwrap_err();
        git_refusal(err, "would be overwritten");
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "S7");
        assert_eq!(read(&path, "c.txt"), "mine\n", "S7");

        // S8: a clean linked worktree on another branch is switched, then synced.
        let fx = forge_fixture("s8").await;
        run(&fx.clone, &["branch", "feat", "main"]).await;
        let path = beside(&fx, "wt");
        run(
            &fx.clone,
            &["worktree", "add", "-q", "-b", "other", &path, "main"],
        )
        .await;
        wt(&fx, "GitLab", &gl("feat", false, None), &path, None)
            .await
            .unwrap();
        assert_eq!(on_branch(&path).await, "feat", "S8");
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "S8");

        // S9: dirty where the switch would overwrite: git's refusal, nothing created.
        let fx = forge_fixture("s9").await;
        let path = beside(&fx, "wt");
        run(
            &fx.clone,
            &["worktree", "add", "-q", "-b", "other", &path, "main"],
        )
        .await;
        write(&path, "a.txt", "local\n");
        let before = heads(&fx.clone).await;
        let err = wt(&fx, "GitLab", &gl("feat", false, None), &path, None)
            .await
            .unwrap_err();
        git_refusal(err, "would be overwritten");
        assert_eq!(on_branch(&path).await, "other", "S9");
        assert_eq!(heads(&fx.clone).await, before, "S9");
        assert_eq!(read(&path, "a.txt"), "local\n", "S9");

        s10_deliberate_parity_break_refuses_where_gh_overwrites().await;

        // F1: forced at the confirmed head resets to the fetched tip.
        let (fx, src, path) = par("f1").await;
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        let tip = advance(&fx, "c.txt").await;
        wt(&fx, "GitLab", &src, &path, Some(&mine)).await.unwrap();
        assert_eq!(rev(&path, "HEAD").await, tip, "F1");

        // F2: HEAD moved but still diverged: a fresh divergence, nothing reset.
        let (fx, src, path) = par("f2").await;
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        advance(&fx, "c.txt").await;
        let d = diverged(
            wt(&fx, "GitLab", &src, &path, Some(&fx.tip))
                .await
                .unwrap_err(),
        );
        assert_eq!(d.head, mine, "F2");
        assert_eq!(rev(&path, "HEAD").await, mine, "F2");

        // F3: HEAD moved and no longer diverged: the changed copy, nothing reset.
        let (fx, src, path) = par("f3").await;
        let main = rev(&fx.clone, "main").await;
        let err = wt(&fx, "GitLab", &src, &path, Some(&main))
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            changed_since_confirm(&path).to_string(),
            "F3"
        );
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "F3");

        // F4: the worktree is now on another branch: the changed copy.
        let (fx, src, path) = par("f4").await;
        run(&path, &["switch", "-q", "-c", "other"]).await;
        let err = wt(&fx, "GitLab", &src, &path, Some(&fx.tip))
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            changed_since_confirm(&path).to_string(),
            "F4"
        );
        assert_eq!(on_branch(&path).await, "other", "F4");

        // F5: the path isn't a linked worktree.
        let (fx, src, _) = par("f5").await;
        let nope = beside(&fx, "nope");
        let err = wt(&fx, "GitLab", &src, &nope, Some(&fx.tip))
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            format!("invalid argument: Only an existing worktree of this repository can be reset to the pull request — {nope} isn't one."),
            "F5"
        );
    }

    /// S10, a DELIBERATE parity break: gh's plain `merge --ff-only` silently replaces an
    /// ignored file the PR adds as tracked; the native merge carries
    /// `--no-overwrite-ignore`, so it refuses with git's text naming the file.
    async fn s10_deliberate_parity_break_refuses_where_gh_overwrites() {
        let (fx, src, path) = par("s10").await;
        let exclude = std::path::Path::new(&fx.clone).join(".git/info/exclude");
        std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        let mut rules = std::fs::read_to_string(&exclude).unwrap_or_default();
        rules.push_str("\n.env\n");
        std::fs::write(&exclude, rules).unwrap();
        write(&path, ".env", "secret\n");
        advance(&fx, ".env").await;
        let err = wt(&fx, "GitLab", &src, &path, None).await.unwrap_err();
        let expected = finalize_refusal("feat", Some(&path), &[".env".to_string()]);
        assert_eq!(err.to_string(), expected.to_string(), "S10");
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "S10");
        assert_eq!(read(&path, ".env"), "secret\n", "S10");
    }

    /// Ignores `.env` in `fx.clone`'s exclude file and writes it in `dir`.
    fn ignore_env(fx: &Fx, dir: &str) {
        let exclude = std::path::Path::new(&fx.clone).join(".git/info/exclude");
        std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        let mut rules = std::fs::read_to_string(&exclude).unwrap_or_default();
        rules.push_str("\n.env\n");
        std::fs::write(&exclude, rules).unwrap();
        write(dir, ".env", "secret\n");
    }

    async fn parent_count(repo: &str) -> usize {
        run(repo, &["log", "-1", "--format=%P"])
            .await
            .split_whitespace()
            .count()
    }

    /// A never-fast-forward strategy overrides `--ff-only`, so the re-sync of a
    /// worktree that diverged after the checkout's own probe is refused before any merge,
    /// with the worktree's own report. Driven at `sync_held`, which only a race reaches
    /// through the checkout (its probe refuses a diverged worktree first, as the second
    /// half shows).
    #[tokio::test]
    async fn worktree_diverged_rerun_is_refused_under_pull_twohead_ours() {
        let (fx, src, path) = par("k2o").await;
        run(&fx.clone, &["config", "pull.twohead", "ours"]).await;
        let mine = commit(&path, "mine.txt", "mine\n", "mine").await;
        let tip = advance(&fx, "c.txt").await;
        run(&fx.clone, &["fetch", "-q", &fx.forge, "feat"]).await;
        let d = diverged(
            sync_held(
                &fx.clone,
                &path,
                &path,
                "feat",
                &tip,
                SyncEntry::NotSwitched,
            )
            .await
            .unwrap_err(),
        );
        assert_eq!((d.head.as_str(), d.commits), (mine.as_str(), 1));
        assert_eq!(rev(&path, "HEAD").await, mine);
        assert_eq!(parent_count(&path).await, 1, "no merge commit");
        let d = diverged(wt(&fx, "GitLab", &src, &path, None).await.unwrap_err());
        assert_eq!(d.head, mine);
        assert_eq!(rev(&path, "HEAD").await, mine);
    }

    #[test]
    fn a_diverged_sync_without_the_worktrees_report_is_gits_refusal() {
        match diverged_sync_error(None) {
            AppError::Git { code, stderr } => {
                assert_eq!(
                    (code, stderr.as_str()),
                    (128, crate::git::ops::FF_ONLY_REFUSAL_LINE)
                );
            }
            other => panic!("{other:?}"),
        }
        let report = diverged_sync_error(Some(AppError::Command("report".into())));
        assert!(matches!(report, AppError::Command(m) if m == "report"));
    }

    /// A worktree only BEHIND the PR, with an ignored file the PR tracks, is
    /// refused under `subtree` (which overrides `--ff-only`) and in the app's words under
    /// the default strategy; `worktree_rerun_fast_forwards` is the clean row.
    #[tokio::test]
    async fn a_behind_worktree_keeps_an_ignored_file_the_sync_would_replace() {
        for twohead in [Some("subtree"), None] {
            let row = format!("{twohead:?}");
            let (fx, src, path) = par("so1w").await;
            if let Some(strategy) = twohead {
                run(&fx.clone, &["config", "pull.twohead", strategy]).await;
            }
            ignore_env(&fx, &path);
            advance(&fx, ".env").await;
            let err = wt(&fx, "GitLab", &src, &path, None).await.expect_err(&row);
            let expected = match twohead {
                Some(_) => subtree_refusal("Checkout"),
                None => finalize_refusal("feat", Some(&path), &[".env".to_string()]),
            };
            assert_eq!(err.to_string(), expected.to_string(), "{row}");
            assert_eq!(rev(&path, "HEAD").await, fx.tip, "{row}");
            assert_eq!(read(&path, ".env"), "secret\n", "{row}");
        }
    }

    /// The open checkout, behind only: refused under `subtree` and in the app's words under
    /// the default strategy; after a switch from another branch the refusal says it
    /// switched.
    #[tokio::test]
    async fn a_behind_open_checkout_keeps_an_ignored_file_the_fast_forward_would_replace() {
        let rows = [
            (Some("subtree"), false),
            (None, false),
            (Some("subtree"), true),
        ];
        for (twohead, from_main) in rows {
            let row = format!("{twohead:?} from_main={from_main}");
            let fx = forge_fixture("so1p").await;
            let src = gl("feat", false, None);
            plain(&fx, "GitLab", &src).await.unwrap();
            if let Some(strategy) = twohead {
                run(&fx.clone, &["config", "pull.twohead", strategy]).await;
            }
            if from_main {
                run(&fx.clone, &["switch", "-q", "main"]).await;
            }
            ignore_env(&fx, &fx.clone);
            advance(&fx, ".env").await;
            let err = plain(&fx, "GitLab", &src).await.expect_err(&row);
            let refusal = match twohead {
                Some(_) if from_main => SUBTREE_MERGE_REASON.to_string(),
                Some(_) => subtree_refusal("Checkout").to_string(),
                None => finalize_refusal("feat", None, &[".env".to_string()]).to_string(),
            };
            let expected = if from_main {
                let noun = request_noun("GitLab");
                format!("Switched to feat, but couldn't fast-forward it to the {noun}.\n{refusal}")
            } else {
                refusal
            };
            assert_eq!(err.to_string(), expected, "{row}");
            assert_eq!(on_branch(&fx.clone).await, "feat", "{row}");
            assert_eq!(rev(&fx.clone, "refs/heads/feat").await, fx.tip, "{row}");
            assert_eq!(read(&fx.clone, ".env"), "secret\n", "{row}");
            assert_eq!(parent_count(&fx.clone).await, 1, "{row}");
        }
    }

    /// Site 9: the open checkout's fast-forward under `pull.twohead=subtree`.
    #[tokio::test]
    async fn a_subtree_config_refuses_the_open_checkout_fast_forward() {
        use crate::git::ops::subtree_shift_fixtures::{shift_repo, Shift};
        let mut f = shift_repo(&[("pull.twohead", "subtree")], Shift::Pkg, false).await;
        f.publish_merge_request().await;
        let src = gl("main", false, None);
        let state = AppState::default();
        let result = plain_on(&state, &f.repo, "GitLab", &src).await;
        f.assert_refused("Checkout", result, "open checkout").await;
    }

    /// Site 9, switched: the checkout starts on `other` at the same commit, so the switch
    /// to `main` leaves the ignored file alone and only the fast-forward would replace it.
    #[tokio::test]
    async fn a_subtree_config_refuses_the_open_checkout_fast_forward_after_a_switch() {
        use crate::git::ops::subtree_shift_fixtures::{shift_repo, Shift};
        let mut f = shift_repo(&[("pull.twohead", "subtree")], Shift::Pkg, false).await;
        f.publish_merge_request().await;
        run(&f.repo, &["switch", "-q", "-c", "other"]).await;
        let src = gl("main", false, None);
        let state = AppState::default();
        let result = plain_on(&state, &f.repo, "GitLab", &src).await;
        let row = "open checkout after a switch";
        f.assert_intact(row, &result).await;
        assert_eq!(on_branch(&f.repo).await, "main", "{row}: the switch ran");
        let merges = run(&f.repo, &["rev-list", "--merges", "--count", "--all"]).await;
        assert_eq!(merges.trim(), "0", "{row}: no merge commit");
        let err = result.expect_err(row);
        assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
        let noun = request_noun("GitLab");
        assert_eq!(
            err.to_string(),
            format!(
                "Switched to main, but couldn't fast-forward it to the {noun}.\n{SUBTREE_MERGE_REASON}"
            ),
            "{row}"
        );
    }

    /// Site 10: the worktree re-sync under `pull.twohead=subtree`.
    #[tokio::test]
    async fn a_subtree_config_refuses_the_worktree_sync() {
        use crate::git::ops::subtree_shift_fixtures::{shift_repo, Shift};
        let f = shift_repo(&[("pull.twohead", "subtree")], Shift::Pkg, false).await;
        let incoming = f.rev("incoming").await;
        let result = sync_held(
            &f.repo,
            &f.repo,
            &f.repo,
            "main",
            &incoming,
            SyncEntry::NotSwitched,
        )
        .await;
        f.assert_refused("Checkout", result, "worktree sync").await;
    }

    /// The PR's local branch exists at the first tip and the forge has moved on, under
    /// `pull.twohead=subtree`; with `on_other` a worktree on `other` sits at the path.
    /// Returns the fixture, the path and the new tip.
    async fn behind_branch_fixture(marker: &str, on_other: bool) -> (Fx, String, String) {
        let fx = forge_fixture(marker).await;
        let path = beside(&fx, "wt");
        if on_other {
            let add = ["worktree", "add", "-q", "-b", "other", &path, "main"];
            run(&fx.clone, &add).await;
        }
        run(&fx.clone, &["fetch", "-q", &fx.forge, "feat"]).await;
        run(&fx.clone, &["branch", "feat", &fx.tip]).await;
        let tip = advance(&fx, "c.txt").await;
        run(&fx.clone, &["config", "pull.twohead", "subtree"]).await;
        (fx, path, tip)
    }

    /// Asserts `err` is the app's sentence led by `lead`, then the failed read's own text.
    fn assert_led_by(err: &AppError, lead: &str, row: &str) {
        assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
        let text = err.to_string();
        let rest = text
            .strip_prefix(lead)
            .unwrap_or_else(|| panic!("{row}: {text}"));
        assert!(rest.contains("bad config line"), "{row}: {text}");
    }

    const SWITCHED_LEAD: &str =
        "Switched to feat, but couldn't fast-forward it to the merge request.\n";
    const UNCHANGED_LEAD: &str = "Checkout stopped: couldn't check for ignored files it would replace, so your branch and files are unchanged. Try again in a moment.\n";

    /// Which read a hook row breaks the clone's config for.
    #[derive(Clone, Copy)]
    enum BrokenRead {
        /// The subtree read's first spawn.
        Subtree,
        /// The ignored-file check's history read.
        IgnoredCheck,
    }

    /// `sync_held` with `entry` on a worktree behind the PR tip, the shared config broken
    /// just before `broken`'s one spawn and restored after; asserts the hook fired once
    /// and HEAD stayed, then returns the refusal.
    async fn sync_with_a_broken_read(
        marker: &str,
        entry: SyncEntry<'_>,
        broken: BrokenRead,
        row: &str,
    ) -> AppError {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        let (fx, _src, path) = par(marker).await;
        let tip = advance(&fx, "c.txt").await;
        run(&fx.clone, &["fetch", "-q", &fx.forge, "feat"]).await;
        let target: Vec<String> = match broken {
            BrokenRead::Subtree => ["config", "-z", "--get", "pull.twohead"]
                .map(String::from)
                .to_vec(),
            BrokenRead::IgnoredCheck => vec!["merge-base".into(), "HEAD".into(), tip.clone()],
        };
        let config = std::path::Path::new(&fx.clone).join(".git").join("config");
        let good = std::fs::read(&config).unwrap();
        let (is_broken, fired) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicUsize::new(0)),
        );
        // Breaks the config for the one read and restores it before any other spawn.
        let hook = {
            let (config, good, is_broken, fired) = (
                config.clone(),
                good.clone(),
                is_broken.clone(),
                fired.clone(),
            );
            Arc::new(move |args: &[&str]| {
                let hit = args.len() == target.len()
                    && args.iter().zip(&target).all(|(a, b)| *a == b.as_str());
                if hit {
                    std::fs::write(&config, b"[broken\n").unwrap();
                    is_broken.store(true, Ordering::SeqCst);
                    fired.fetch_add(1, Ordering::SeqCst);
                } else if is_broken.swap(false, Ordering::SeqCst) {
                    std::fs::write(&config, &good).unwrap();
                }
            })
        };
        let result = crate::git::runner::GIT_SPAWN_LOG
            .scope(
                hook,
                sync_held(&fx.clone, &path, &path, "feat", &tip, entry),
            )
            .await;
        std::fs::write(&config, &good).unwrap();
        assert_eq!(
            fired.load(Ordering::SeqCst),
            1,
            "{row}: the hook fired once"
        );
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "{row}: {result:?}");
        result.expect_err(row)
    }

    /// A worktree on another branch switched onto the PR's existing branch, refused under
    /// a subtree setting, says it switched.
    #[tokio::test]
    async fn a_switched_worktree_refused_under_a_subtree_setting_says_it_switched_s1() {
        let (fx, path, _) = behind_branch_fixture("s1", true).await;
        let result = wt(&fx, "GitLab", &gl("feat", false, None), &path, None).await;
        assert_eq!(
            on_branch(&path).await,
            "feat",
            "S1: the switch ran: {result:?}"
        );
        assert_eq!(rev(&fx.clone, "refs/heads/feat").await, fx.tip, "S1");
        assert_eq!(parent_count(&path).await, 1, "S1: no merge commit");
        let err = result.expect_err("S1");
        assert!(matches!(err, AppError::Command(_)), "S1: {err:?}");
        let expected = format!("{SWITCHED_LEAD}{SUBTREE_MERGE_REASON}");
        assert_eq!(err.to_string(), expected, "S1");
    }

    /// The failed subtree read after a switch says it switched.
    #[tokio::test]
    async fn a_switched_worktree_with_a_failed_subtree_read_says_it_switched_s2() {
        let entry = SyncEntry::Switched("merge request");
        let err = sync_with_a_broken_read("s2", entry, BrokenRead::Subtree, "S2").await;
        assert_led_by(&err, SWITCHED_LEAD, "S2");
    }

    /// The failed ignored-file check after a switch says it switched.
    #[tokio::test]
    async fn a_switched_worktree_with_a_failed_ignored_check_says_it_switched_s3() {
        let entry = SyncEntry::Switched("merge request");
        let err = sync_with_a_broken_read("s3", entry, BrokenRead::IgnoredCheck, "S3").await;
        assert_led_by(&err, SWITCHED_LEAD, "S3");
    }

    /// A worktree already on the branch gets the plain subtree refusal, with no lead.
    #[tokio::test]
    async fn a_worktree_not_switched_keeps_the_subtree_refusal_s4() {
        let (fx, path, tip) = behind_branch_fixture("s4", true).await;
        run(&path, &["switch", "-q", "feat"]).await;
        run(&fx.clone, &["fetch", "-q", &fx.forge, "feat"]).await;
        let entry = SyncEntry::NotSwitched;
        let result = sync_held(&fx.clone, &path, &path, "feat", &tip, entry).await;
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "S4: {result:?}");
        let err = result.expect_err("S4");
        assert_eq!(
            err.to_string(),
            subtree_refusal("Checkout").to_string(),
            "S4"
        );
    }

    /// The failed subtree read, not switched, says the branch is unchanged.
    #[tokio::test]
    async fn a_worktree_not_switched_keeps_the_failed_subtree_read_s4() {
        let entry = SyncEntry::NotSwitched;
        let row = "S4 subtree read";
        let err = sync_with_a_broken_read("s4s", entry, BrokenRead::Subtree, row).await;
        assert_led_by(&err, UNCHANGED_LEAD, row);
    }

    /// The failed ignored-file check, not switched, says the branch is unchanged.
    #[tokio::test]
    async fn a_worktree_not_switched_keeps_the_failed_ignored_check_s4() {
        let entry = SyncEntry::NotSwitched;
        let row = "S4 ignored check";
        let err = sync_with_a_broken_read("s4i", entry, BrokenRead::IgnoredCheck, row).await;
        assert_led_by(&err, UNCHANGED_LEAD, row);
    }

    const CREATED_LEAD: &str =
        "Created the worktree on feat, but couldn't fast-forward it to the merge request.\n";

    /// A worktree just added for the PR's existing branch, refused under a subtree
    /// setting, says it was created.
    #[tokio::test]
    async fn a_created_worktree_refused_under_a_subtree_setting_says_it_was_created_s5() {
        let (fx, path, _) = behind_branch_fixture("s5", false).await;
        let result = wt(&fx, "GitLab", &gl("feat", false, None), &path, None).await;
        assert_eq!(
            on_branch(&path).await,
            "feat",
            "S5: the add ran: {result:?}"
        );
        assert_eq!(rev(&fx.clone, "refs/heads/feat").await, fx.tip, "S5");
        assert_eq!(parent_count(&path).await, 1, "S5: no merge commit");
        let err = result.expect_err("S5");
        assert!(matches!(err, AppError::Command(_)), "S5: {err:?}");
        let expected = format!("{CREATED_LEAD}{SUBTREE_MERGE_REASON}");
        assert_eq!(err.to_string(), expected, "S5");
    }

    /// The failed subtree read in a worktree just created.
    #[tokio::test]
    async fn a_created_worktree_with_a_failed_subtree_read_says_it_was_created_s6() {
        let entry = SyncEntry::Created("merge request");
        let err = sync_with_a_broken_read("s6", entry, BrokenRead::Subtree, "S6").await;
        assert_led_by(&err, CREATED_LEAD, "S6");
    }

    /// The failed ignored-file check in a worktree just created.
    #[tokio::test]
    async fn a_created_worktree_with_a_failed_ignored_check_says_it_was_created_s7() {
        let entry = SyncEntry::Created("merge request");
        let err = sync_with_a_broken_read("s7", entry, BrokenRead::IgnoredCheck, "S7").await;
        assert_led_by(&err, CREATED_LEAD, "S7");
    }

    /// A post-checkout hook that moves the switched-to branch onto an unrelated root
    /// is refused as git refuses a diverged fast-forward, so `ours` and the branch's
    /// `--allow-unrelated-histories` never join the two histories.
    #[tokio::test]
    async fn a_hook_moving_the_switched_branch_refuses_the_fast_forward() {
        let fx = forge_fixture("f10").await;
        let src = gl("feat", false, None);
        plain(&fx, "GitLab", &src).await.unwrap();
        let tip = advance(&fx, "c.txt").await;
        run(&fx.clone, &["switch", "-q", "main"]).await;
        let empty_tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        let root = run(&fx.clone, &["commit-tree", empty_tree, "-m", "unrelated"]).await;
        let root = root.trim();
        let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        let body = format!(
            "#!/bin/sh\nif [ \"$(git symbolic-ref -q --short HEAD)\" = feat ]; then git reset -q --hard {root}; fi\nexit 0\n"
        );
        crate::test_exec::write_executable(&hook, &body);
        run(&fx.clone, &["config", "pull.twohead", "ours"]).await;
        let options = "--allow-unrelated-histories";
        run(&fx.clone, &["config", "branch.feat.mergeoptions", options]).await;

        let result = plain(&fx, "GitLab", &src).await;
        let parents = run(&fx.clone, &["rev-list", "--parents", "-n", "1", "HEAD"]).await;
        assert_eq!(parents.trim(), root, "no merge commit: {result:?}");
        let ancestry = ["merge-base", "--is-ancestor", tip.as_str(), "HEAD"];
        let contained = exit(&fx.clone, &ancestry).await;
        assert_eq!(contained, 1, "the PR's tip stays out of HEAD");
        assert_eq!(on_branch(&fx.clone).await, "feat");
        let noun = request_noun("GitLab");
        let line = crate::git::ops::FF_ONLY_REFUSAL_LINE;
        let expected =
            format!("Switched to feat, but couldn't fast-forward it to the {noun}.\n{line}");
        let err = result.expect_err("diverged by the hook");
        assert_eq!(err.to_string(), expected);
    }

    /// Equal tips under `pull.twohead=subtree` are up to date at every worktree entry:
    /// the re-sync, a branch `switch -c` mints at the tip (on another branch; detached),
    /// a worktree just added for an existing branch, and `switch` onto one.
    async fn equal_tip_worktree_row(row: &str) {
        let fx = forge_fixture("k1").await;
        let path = beside(&fx, "wt");
        match row {
            "K1 re-sync" => {
                wt(&fx, "GitLab", &gl("feat", false, None), &path, None)
                    .await
                    .unwrap();
            }
            "K4 other" | "K9 switched" => {
                let add = ["worktree", "add", "-q", "-b", "other", &path, "main"];
                run(&fx.clone, &add).await;
            }
            "K4 detached" => {
                let add = ["worktree", "add", "-q", "--detach", &path, "main"];
                run(&fx.clone, &add).await;
            }
            _ => {}
        }
        if row.starts_with("K8") || row.starts_with("K9") {
            run(&fx.clone, &["fetch", "-q", &fx.forge, "feat"]).await;
            run(&fx.clone, &["branch", "feat", &fx.tip]).await;
        }
        run(&fx.clone, &["config", "pull.twohead", "subtree"]).await;
        let result = wt(&fx, "GitLab", &gl("feat", false, None), &path, None).await;
        assert_eq!(on_branch(&path).await, "feat", "{row}: {result:?}");
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "{row}");
        assert_eq!(parent_count(&path).await, 1, "{row}");
        result.unwrap_or_else(|e| panic!("{row}: {e}"));
    }

    #[tokio::test]
    async fn an_equal_tip_worktree_checkout_is_up_to_date_k1_re_sync() {
        equal_tip_worktree_row("K1 re-sync").await;
    }

    #[tokio::test]
    async fn an_equal_tip_worktree_checkout_is_up_to_date_k4_other() {
        equal_tip_worktree_row("K4 other").await;
    }

    #[tokio::test]
    async fn an_equal_tip_worktree_checkout_is_up_to_date_k4_detached() {
        equal_tip_worktree_row("K4 detached").await;
    }

    #[tokio::test]
    async fn an_equal_tip_worktree_checkout_is_up_to_date_k8_added() {
        equal_tip_worktree_row("K8 added").await;
    }

    #[tokio::test]
    async fn an_equal_tip_worktree_checkout_is_up_to_date_k9_switched() {
        equal_tip_worktree_row("K9 switched").await;
    }

    /// Equal tips under `pull.twohead=subtree` at the open checkout, on the PR's branch
    /// and after a switch onto it, are up to date.
    async fn equal_tip_open_checkout_row(row: &str, from_main: bool) {
        let fx = forge_fixture("k2").await;
        let src = gl("feat", false, None);
        plain(&fx, "GitLab", &src).await.unwrap();
        run(&fx.clone, &["config", "pull.twohead", "subtree"]).await;
        if from_main {
            run(&fx.clone, &["switch", "-q", "main"]).await;
        }
        let result = plain(&fx, "GitLab", &src).await;
        assert_eq!(on_branch(&fx.clone).await, "feat", "{row}: {result:?}");
        assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip, "{row}");
        assert_eq!(parent_count(&fx.clone).await, 1, "{row}");
        result.unwrap_or_else(|e| panic!("{row}: {e}"));
    }

    #[tokio::test]
    async fn an_equal_tip_open_checkout_is_up_to_date_k2_not_switched() {
        equal_tip_open_checkout_row("K2 not switched", false).await;
    }

    #[tokio::test]
    async fn an_equal_tip_open_checkout_is_up_to_date_k3_switched() {
        equal_tip_open_checkout_row("K3 switched", true).await;
    }

    const MERGE_HEAD: [&str; 4] = ["rev-parse", "-q", "--verify", "MERGE_HEAD"];

    /// A branch `clash` off `main` changing `a.txt`, which the PR's commit also changes;
    /// `dir` ends back on the branch it was on.
    async fn clash_branch(dir: &str) {
        let back = on_branch(dir).await;
        run(dir, &["switch", "-q", "-c", "clash", "main"]).await;
        commit(dir, "a.txt", "clash\n", "clash").await;
        run(dir, &["switch", "-q", &back]).await;
    }

    /// A conflicted `merge clash` in `dir`: `MERGE_HEAD` plus unmerged entries.
    async fn merge_clash(dir: &str) {
        clash_branch(dir).await;
        assert_eq!(
            exit(dir, &["merge", "clash"]).await,
            1,
            "a conflicted merge"
        );
        assert_eq!(exit(dir, &MERGE_HEAD).await, 0, "MERGE_HEAD written");
    }

    /// git's own exit-128 refusal, its text carrying `needle`.
    fn git_128(result: AppResult<()>, needle: &str, row: &str) {
        match result {
            Err(AppError::Git { code, stderr }) => {
                assert_eq!(code, 128, "{row}: {stderr}");
                assert!(stderr.contains(needle), "{row}: {stderr}");
            }
            other => panic!("{row}: expected git's refusal, got {other:?}"),
        }
    }

    /// An up-to-date worktree, ahead of the PR or at its tip, with an unfinished merge:
    /// the fast-forward runs and git refuses in its own words; the merge stays.
    async fn unfinished_merge_sync_row(row: &str, ahead: bool) {
        let (fx, _src, path) = par("k5").await;
        if ahead {
            commit(&path, "mine.txt", "mine\n", "mine").await;
        }
        merge_clash(&path).await;
        let head = rev(&path, "HEAD").await;
        let result = sync_held(
            &fx.clone,
            &path,
            &path,
            "feat",
            &fx.tip,
            SyncEntry::NotSwitched,
        )
        .await;
        assert_eq!(rev(&path, "HEAD").await, head, "{row}: {result:?}");
        assert_eq!(exit(&path, &MERGE_HEAD).await, 0, "{row}: the merge stays");
        git_128(result, "unmerged files", row);
    }

    #[tokio::test]
    async fn an_up_to_date_sync_with_an_unfinished_merge_is_gits_refusal_k5_ahead() {
        unfinished_merge_sync_row("K5 ahead", true).await;
    }

    #[tokio::test]
    async fn an_up_to_date_sync_with_an_unfinished_merge_is_gits_refusal_k5_equal() {
        unfinished_merge_sync_row("K5 equal", false).await;
    }

    /// The open checkout on the PR's branch with an unfinished merge: ahead with no
    /// setting, and at the tip under `pull.twohead=subtree`, git's refusal answers.
    async fn unfinished_merge_open_checkout_row(row: &str, ahead: bool) {
        let fx = forge_fixture("k6").await;
        let src = gl("feat", false, None);
        plain(&fx, "GitLab", &src).await.unwrap();
        if ahead {
            commit(&fx.clone, "mine.txt", "mine\n", "mine").await;
        } else {
            run(&fx.clone, &["config", "pull.twohead", "subtree"]).await;
        }
        merge_clash(&fx.clone).await;
        let head = rev(&fx.clone, "HEAD").await;
        let result = plain(&fx, "GitLab", &src).await;
        assert_eq!(rev(&fx.clone, "HEAD").await, head, "{row}: {result:?}");
        assert_eq!(on_branch(&fx.clone).await, "feat", "{row}");
        assert_eq!(
            exit(&fx.clone, &MERGE_HEAD).await,
            0,
            "{row}: the merge stays"
        );
        git_128(result, "unmerged files", row);
    }

    #[tokio::test]
    async fn an_up_to_date_open_checkout_with_an_unfinished_merge_is_gits_refusal_k6_ahead() {
        unfinished_merge_open_checkout_row("K6 ahead", true).await;
    }

    #[tokio::test]
    async fn an_up_to_date_open_checkout_with_an_unfinished_merge_is_gits_refusal_k6_equal() {
        unfinished_merge_open_checkout_row("K6 equal subtree", false).await;
    }

    /// The other states that stop git's merge, at a worktree ahead of the PR: each gets
    /// git's refusal. The cherry-pick row builds a conflicted pick, where git's first
    /// refusal is the unmerged files; the pick marker alone is pinned by
    /// `a_resolved_pick_in_progress_is_not_settled`. `REVERT_HEAD` with no conflict does
    /// not stop it and stays up to date.
    async fn blocking_state_sync_row(row: &str) {
        let (fx, _src, path) = par("k7").await;
        match row {
            "K7 merge resolved" => {
                commit(&path, "mine.txt", "mine\n", "mine").await;
                merge_clash(&path).await;
                write(&path, "a.txt", "resolved\n");
                run(&path, &["add", "a.txt"]).await;
            }
            "K7 unmerged alone" => {
                write(&path, "a.txt", "dirty\n");
                run(&path, &["stash", "-q"]).await;
                commit(&path, "a.txt", "mine\n", "mine").await;
                assert_eq!(exit(&path, &["stash", "pop", "-q"]).await, 1, "{row}");
                assert_ne!(exit(&path, &MERGE_HEAD).await, 0, "{row}: no marker");
            }
            "K7 cherry-pick" => {
                commit(&path, "mine.txt", "mine\n", "mine").await;
                clash_branch(&path).await;
                assert_eq!(exit(&path, &["cherry-pick", "clash"]).await, 1, "{row}");
                let marker = ["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"];
                assert_eq!(exit(&path, &marker).await, 0, "{row}");
            }
            _ => {
                commit(&path, "mine.txt", "mine\n", "mine").await;
                run(&path, &["revert", "--no-commit", "HEAD"]).await;
                let marker = ["rev-parse", "-q", "--verify", "REVERT_HEAD"];
                assert_eq!(exit(&path, &marker).await, 0, "{row}");
            }
        }
        if row != "K7 revert" && row != "K7 merge resolved" {
            let unmerged = run(&path, &["ls-files", "--unmerged"]).await;
            assert!(!unmerged.trim().is_empty(), "{row}: unmerged entries");
        }
        let head = rev(&path, "HEAD").await;
        let result = sync_held(
            &fx.clone,
            &path,
            &path,
            "feat",
            &fx.tip,
            SyncEntry::NotSwitched,
        )
        .await;
        assert_eq!(rev(&path, "HEAD").await, head, "{row}: {result:?}");
        match row {
            "K7 revert" => result.unwrap_or_else(|e| panic!("{row}: {e}")),
            "K7 merge resolved" => git_128(result, "MERGE_HEAD exists", row),
            _ => git_128(result, "unmerged files", row),
        }
    }

    #[tokio::test]
    async fn an_up_to_date_sync_answers_as_git_does_k7_merge_resolved() {
        blocking_state_sync_row("K7 merge resolved").await;
    }

    #[tokio::test]
    async fn an_up_to_date_sync_answers_as_git_does_k7_unmerged_alone() {
        blocking_state_sync_row("K7 unmerged alone").await;
    }

    #[tokio::test]
    async fn an_up_to_date_sync_answers_as_git_does_k7_cherry_pick() {
        blocking_state_sync_row("K7 cherry-pick").await;
    }

    #[tokio::test]
    async fn an_up_to_date_sync_answers_as_git_does_k7_revert() {
        blocking_state_sync_row("K7 revert").await;
    }

    /// An equal pair at the idle open checkout returns without running the merge: an
    /// ORIG_HEAD planted beforehand survives, where git's up-to-date merge rewrites it.
    #[tokio::test]
    async fn an_idle_equal_tip_open_checkout_runs_no_merge() {
        use crate::git::ignored_guard::tests::{
            assert_up_to_date_merge_rewrites_orig_head, plant_orig_head,
        };
        assert_up_to_date_merge_rewrites_orig_head(false).await;
        let fx = forge_fixture("idle-open").await;
        let src = gl("feat", false, None);
        plain(&fx, "GitLab", &src).await.unwrap();
        let other = rev(&fx.clone, "main").await;
        plant_orig_head(&fx.clone, &other).await;
        let result = plain(&fx, "GitLab", &src).await;
        assert_eq!(rev(&fx.clone, "ORIG_HEAD").await, other, "{result:?}");
        assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip);
        result.unwrap();
    }

    /// An equal pair in an idle existing worktree returns without running the merge.
    #[tokio::test]
    async fn an_idle_equal_tip_worktree_sync_runs_no_merge() {
        use crate::git::ignored_guard::tests::{
            assert_up_to_date_merge_rewrites_orig_head, plant_orig_head,
        };
        assert_up_to_date_merge_rewrites_orig_head(false).await;
        let (fx, _src, path) = par("idle-wt").await;
        let other = rev(&fx.clone, "main").await;
        plant_orig_head(&path, &other).await;
        let result = sync_held(
            &fx.clone,
            &path,
            &path,
            "feat",
            &fx.tip,
            SyncEntry::NotSwitched,
        )
        .await;
        assert_eq!(rev(&path, "ORIG_HEAD").await, other, "{result:?}");
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
        result.unwrap();
    }

    /// The K7 revert shape (ahead, `REVERT_HEAD` and no conflict) is in none of the states
    /// git's merge refuses on: the sync returns without the merge, so ORIG_HEAD and the
    /// revert's `MERGE_MSG` survive. The twin shows git's up-to-date merge rewriting
    /// ORIG_HEAD; the `MERGE_MSG` cell has no twin.
    #[tokio::test]
    async fn an_idle_sync_over_a_pending_revert_runs_no_merge_k7_revert() {
        use crate::git::ignored_guard::tests::{
            assert_up_to_date_merge_rewrites_orig_head, plant_orig_head,
        };
        assert_up_to_date_merge_rewrites_orig_head(true).await;
        let (fx, _src, path) = par("idle-k7").await;
        commit(&path, "mine.txt", "mine\n", "mine").await;
        run(&path, &["revert", "--no-commit", "HEAD"]).await;
        let marker = ["rev-parse", "-q", "--verify", "REVERT_HEAD"];
        assert_eq!(exit(&path, &marker).await, 0, "premise: REVERT_HEAD");
        let msg_path = run(&path, &["rev-parse", "--git-path", "MERGE_MSG"]).await;
        let msg_path = std::path::Path::new(&path).join(msg_path.trim());
        let message = std::fs::read(&msg_path).expect("premise: the revert's MERGE_MSG");
        plant_orig_head(&path, &fx.tip).await;
        let head = rev(&path, "HEAD").await;
        let result = sync_held(
            &fx.clone,
            &path,
            &path,
            "feat",
            &fx.tip,
            SyncEntry::NotSwitched,
        )
        .await;
        assert_eq!(rev(&path, "ORIG_HEAD").await, fx.tip, "{result:?}");
        assert_eq!(
            std::fs::read(&msg_path).ok(),
            Some(message),
            "MERGE_MSG kept"
        );
        assert_eq!(rev(&path, "HEAD").await, head);
        result.unwrap();
    }

    /// A cherry-pick only the sequencer records, in an existing worktree at the PR's tip,
    /// does not stop git's merge: the sync returns without it, so the pick's `MERGE_MSG`
    /// and ORIG_HEAD survive.
    #[tokio::test]
    async fn an_idle_sync_over_a_sequencer_only_pick_runs_no_merge() {
        use crate::git::ignored_guard::tests::{
            assert_sequencer_only_merge_deletes_merge_msg, plant_orig_head, sequencer_only_pick,
        };
        assert_sequencer_only_merge_deletes_merge_msg().await;
        let (fx, _src, path) = par("idle-seq").await;
        let back = on_branch(&path).await;
        run(&path, &["switch", "-q", "-c", "clash", "main"]).await;
        commit(&path, "a.txt", "clash\n", "clash").await;
        commit(&path, "b.txt", "b\n", "second").await;
        run(&path, &["switch", "-q", &back]).await;
        let msg_path = sequencer_only_pick(&path, "clash~1", "clash", "a.txt").await;
        let message = std::fs::read(&msg_path).unwrap();
        let other = rev(&fx.clone, "main").await;
        plant_orig_head(&path, &other).await;
        assert_eq!(rev(&path, "HEAD").await, fx.tip, "premise: an equal pair");
        let result = sync_held(
            &fx.clone,
            &path,
            &path,
            "feat",
            &fx.tip,
            SyncEntry::NotSwitched,
        )
        .await;
        assert_eq!(
            std::fs::read(&msg_path).ok(),
            Some(message),
            "MERGE_MSG kept: {result:?}"
        );
        assert_eq!(rev(&path, "ORIG_HEAD").await, other, "{result:?}");
        assert_eq!(rev(&path, "HEAD").await, fx.tip);
        result.unwrap();
    }

    /// An up-to-date pair in an idle main checkout whose index git cannot read: no early
    /// return, so git's own fast-forward answers.
    #[tokio::test]
    async fn an_up_to_date_sync_over_an_unreadable_index_is_gits_refusal() {
        use crate::git::ops::subtree_shift_fixtures::{shift_repo, Shift};
        let mut f = shift_repo(&[], Shift::Pkg, false).await;
        f.diverge().await;
        let (head, target) = (f.rev("HEAD").await, f.rev("HEAD~1").await);
        std::fs::write(std::path::Path::new(&f.repo).join(".git/index"), b"junk").unwrap();
        let result = sync_held(
            &f.repo,
            &f.repo,
            &f.repo,
            "main",
            &target,
            SyncEntry::NotSwitched,
        )
        .await;
        assert_eq!(f.rev("HEAD").await, head, "{result:?}");
        git_128(result, "index file smaller than expected", "K10");
    }

    /// Which local branch a checkout lands on: a branch's name never proves that it is
    /// the pull request's, what it tracks does.
    mod whose_branch {
        use super::*;

        async fn go(
            fx: &Fx,
            forge: &str,
            src: &PrCheckoutSource,
            head: &HeadRepo,
        ) -> AppResult<String> {
            plain_checkout_core(&AppState::default(), &fx.clone, 7, forge, src, head, &[]).await
        }

        /// A GitHub fork whose repository is `url`.
        fn fork_at(url: &str) -> HeadRepo {
            HeadRepo {
                url: Some(url.to_string()),
                ..HeadRepo::default()
            }
        }

        /// The user's own fork: `origin` is the head's repository.
        fn own_fork(fx: &Fx) -> HeadRepo {
            HeadRepo {
                origin: Some(fx.fork.clone()),
                ..fork_at(&fx.fork)
            }
        }

        fn alices() -> PrCheckoutSource {
            gh("feat", true, false, Some("alice"))
        }

        /// PR 7 read through the upstream lens.
        fn upstream_pr(fork: bool, owner: Option<&str>) -> PrCheckoutSource {
            source(
                "feat",
                fork,
                !fork,
                owner,
                FetchFrom::Remote("upstream"),
                SourceRef::PullHead(7),
            )
        }

        /// The clone of a fork: `origin` is fork.git and `upstream` is forge.git.
        async fn fork_clone(marker: &str) -> Fx {
            let fx = forge_fixture(marker).await;
            run(&fx.clone, &["remote", "add", "upstream", &fx.forge]).await;
            run(&fx.clone, &["remote", "set-url", "origin", &fx.fork]).await;
            fx
        }

        async fn set(repo: &str, key: &str, value: &str) {
            run(repo, &["config", key, value]).await;
        }

        /// A local branch at `main`, behind the PR, with `keys` as its config.
        async fn branch_with(repo: &str, name: &str, keys: &[(&str, &str)]) {
            run(repo, &["branch", "--no-track", name, "main"]).await;
            for (key, value) in keys {
                set(repo, &format!("branch.{name}.{key}"), value).await;
            }
        }

        fn tracks<'a>(remote: &'a str, merge: &'a str) -> [(&'static str, &'a str); 2] {
            [("remote", remote), ("merge", merge)]
        }

        /// `name`'s commit and every config line of its own.
        async fn kept(repo: &str, name: &str) -> (String, String) {
            let listed = run(repo, &["config", "--local", "--list"]).await;
            let prefix = format!("branch.{name}.");
            let own: Vec<&str> = listed.lines().filter(|l| l.starts_with(&prefix)).collect();
            let tip = rev(repo, &qualified_head_ref(name).unwrap()).await;
            (tip, own.join("\n"))
        }

        /// `name`'s remote, merge and pushRemote; `-` when unset.
        async fn upstream_of(repo: &str, name: &str) -> [String; 3] {
            let mut out = [const { String::new() }; 3];
            for (slot, key) in out.iter_mut().zip(["remote", "merge", "pushRemote"]) {
                let (code, value) = config(repo, &format!("branch.{name}.{key}")).await;
                *slot = if code == 0 { value } else { "-".into() };
            }
            out
        }

        async fn exists(repo: &str, r: &str) -> bool {
            exit(repo, &["rev-parse", "--verify", "--quiet", r]).await == 0
        }

        async fn every_ref(repo: &str) -> String {
            let list = ["for-each-ref", "--format=%(refname) %(objectname)"];
            run(repo, &list).await
        }

        /// The checkout landed on `local` at the PR's commit.
        async fn landed(fx: &Fx, got: AppResult<String>, local: &str, row: &str) {
            assert_eq!(got.unwrap_or_else(|e| panic!("{row}: {e}")), local, "{row}");
            assert_eq!(on_branch(&fx.clone).await, local, "{row}");
            assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip, "{row}");
            assert!(own_pins(&fx.clone).await.is_empty(), "{row}");
        }

        /// A fork's PR never moves the user's own branch of the head's name, whether or not
        /// the fork has a remote here, and whether or not that branch is the open one.
        #[tokio::test]
        async fn a_forks_pr_leaves_the_users_own_branch_of_that_name() {
            for (row, remote, open) in [
                ("no remote", false, false),
                ("the fork has a remote", true, false),
                ("the branch is open", false, true),
            ] {
                let fx = forge_fixture("wb-own").await;
                branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
                if remote {
                    run(&fx.clone, &["remote", "add", "alice", &fx.fork]).await;
                }
                if open {
                    run(&fx.clone, &["switch", "-q", "feat"]).await;
                }
                let before = kept(&fx.clone, "feat").await;
                let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
                landed(&fx, got, "alice/feat", row).await;
                assert_eq!(kept(&fx.clone, "feat").await, before, "{row}");
            }
        }

        /// A bare-named branch an earlier checkout made is reused, however it was tracked.
        #[tokio::test]
        async fn a_forks_pr_reuses_the_branch_an_earlier_checkout_made() {
            for row in ["the fork's URL", "the fork's remote", "the PR's own ref"] {
                let fx = forge_fixture("wb-reuse").await;
                run(&fx.clone, &["remote", "add", "alice", &fx.fork]).await;
                let keys = match row {
                    "the fork's URL" => tracks(&fx.fork, "refs/heads/feat"),
                    "the fork's remote" => tracks("alice", "refs/heads/feat"),
                    _ => tracks("origin", "refs/pull/7/head"),
                };
                branch_with(&fx.clone, "feat", &keys).await;
                let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
                landed(&fx, got, "feat", row).await;
                assert!(!exists(&fx.clone, "refs/heads/alice/feat").await, "{row}");
            }
        }

        /// Another PR's branch, and one that tracks nothing, are not this PR's.
        #[tokio::test]
        async fn a_forks_pr_passes_over_another_prs_branch_and_an_unpushed_one() {
            for (row, keys) in [
                (
                    "another PR's ref",
                    &tracks("origin", "refs/pull/8/head")[..],
                ),
                ("never pushed", &[][..]),
            ] {
                let fx = forge_fixture("wb-other").await;
                branch_with(&fx.clone, "feat", keys).await;
                let before = kept(&fx.clone, "feat").await;
                let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
                landed(&fx, got, "alice/feat", row).await;
                assert_eq!(kept(&fx.clone, "feat").await, before, "{row}");
            }
        }

        /// `alice/feat` that tracks its own name is one somebody pushed under it, or one an
        /// earlier checkout made and the user published: nothing tells the two apart. One made
        /// from a branch of `origin` would take the user's next push there.
        #[tokio::test]
        async fn a_prefixed_branch_that_tracks_a_known_branch_is_refused_before_any_write() {
            for (a, on) in [
                (Arm::Gh, "alice/feat"),
                (Arm::Bbf, "alice/feat"),
                (Arm::Gh, "main"),
                (Arm::Bbf, "main"),
            ] {
                let fx = forge_fixture("wb-colleague").await;
                let (src, forge, head) = match a {
                    Arm::Gh => (alices(), "GitHub", fork_at(&fx.fork)),
                    _ => (arm(&fx, a).0, "Bitbucket", HeadRepo::default()),
                };
                let merge = qualified_head_ref(on).unwrap();
                branch_with(&fx.clone, "alice/feat", &tracks("origin", &merge)).await;
                let before = (
                    every_ref(&fx.clone).await,
                    kept(&fx.clone, "alice/feat").await,
                );
                let err = go(&fx, forge, &src, &head).await.unwrap_err();
                assert_eq!(
                    err.to_string(),
                    format!("invalid argument: Your branch alice/feat tracks origin/{on}, so GitDesktop can't tell that it's this pull request's branch. Rename it, then check out again. Nothing was checked out."),
                    "{a:?}"
                );
                let after = (
                    every_ref(&fx.clone).await,
                    kept(&fx.clone, "alice/feat").await,
                );
                assert_eq!(after, before, "{a:?}");
                assert_eq!(on_branch(&fx.clone).await, "main", "{a:?}");
            }
        }

        /// The other shapes `<owner>/<head>` is left in are still that owner's branch.
        #[tokio::test]
        async fn a_prefixed_branch_is_reused_whatever_else_it_tracks() {
            let old = "https://old.invalid/alice/before.git";
            for (row, keys) in [
                (
                    "another PR's ref",
                    &tracks("origin", "refs/pull/8/head")[..],
                ),
                ("the fork's old URL", &tracks(old, "refs/heads/feat")[..]),
                ("no config", &[][..]),
            ] {
                let fx = forge_fixture("wb-prefixed").await;
                branch_with(&fx.clone, "alice/feat", keys).await;
                let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
                landed(&fx, got, "alice/feat", row).await;
                let want: Vec<_> = keys
                    .iter()
                    .map(|(k, v)| format!("branch.alice/feat.{k}={v}"))
                    .collect();
                assert_eq!(
                    kept(&fx.clone, "alice/feat").await.1,
                    want.join("\n"),
                    "{row}"
                );
            }
        }

        /// A clone whose `origin` is the main repository and whose `fork` is the user's: the
        /// branch they push there is the PR's, whatever it was started from.
        #[tokio::test]
        async fn the_branch_the_user_pushes_to_the_head_is_the_prs() {
            for by in ["branch.feat.pushRemote", "remote.pushDefault"] {
                let fx = forge_fixture("wb-pushes").await;
                run(&fx.clone, &["remote", "add", "fork", &fx.fork]).await;
                branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/main")).await;
                set(&fx.clone, by, "fork").await;
                let before = kept(&fx.clone, "feat").await.1;
                let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
                landed(&fx, got, "feat", by).await;
                assert_eq!(kept(&fx.clone, "feat").await.1, before, "{by}");
                assert!(!exists(&fx.clone, "refs/heads/alice/feat").await, "{by}");
            }
        }

        /// The user's own fork's PR, read through upstream, is their `origin` branch.
        #[tokio::test]
        async fn the_users_own_forks_pr_is_the_bare_branch_on_origin() {
            for (row, keys) in [
                ("absent", None),
                ("tracked", Some(&tracks("origin", "refs/heads/feat")[..])),
                ("never pushed", Some(&[][..])),
            ] {
                let fx = fork_clone("wb-mine").await;
                if let Some(keys) = keys {
                    branch_with(&fx.clone, "feat", keys).await;
                }
                let src = upstream_pr(true, Some("me"));
                let got = go(&fx, "GitHub", &src, &own_fork(&fx)).await;
                landed(&fx, got, "feat", row).await;
                assert!(!exists(&fx.clone, "refs/heads/me/feat").await, "{row}");
                if row == "never pushed" {
                    assert_eq!(upstream_of(&fx.clone, "feat").await, ["-", "-", "-"]);
                    continue;
                }
                assert_eq!(
                    upstream_of(&fx.clone, "feat").await,
                    ["origin", "refs/heads/feat", "-"],
                    "{row}"
                );
                assert_eq!(rev(&fx.clone, "refs/remotes/origin/feat").await, fx.tip);
            }
        }

        /// Upstream's own PR takes the bare name only when that name is free or the PR's.
        #[tokio::test]
        async fn upstreams_own_pr_leaves_the_users_branch_and_returns_to_its_own() {
            for (row, keys, local) in [
                (
                    "tracks origin's",
                    Some(&tracks("origin", "refs/heads/feat")[..]),
                    "base/feat",
                ),
                ("never pushed", Some(&[][..]), "base/feat"),
                ("absent", None, "feat"),
            ] {
                for stale in [false, true] {
                    let row = format!("{row}, a stale tracking ref: {stale}");
                    let fx = fork_clone("wb-upstream").await;
                    if stale {
                        // Blocks refs/remotes/upstream/feat, so the pair fetch falls back.
                        run(
                            &fx.clone,
                            &["update-ref", "refs/remotes/upstream/feat/x", "main"],
                        )
                        .await;
                    }
                    let mut own = None;
                    if let Some(keys) = keys {
                        branch_with(&fx.clone, "feat", keys).await;
                        own = Some(kept(&fx.clone, "feat").await);
                    }
                    let src = upstream_pr(false, Some("base"));
                    let merge = if stale {
                        "refs/pull/7/head"
                    } else {
                        "refs/heads/feat"
                    };
                    for round in ["first", "again"] {
                        let got = go(&fx, "GitHub", &src, &HeadRepo::default()).await;
                        landed(&fx, got, local, &format!("{row}, {round}")).await;
                        assert_eq!(
                            upstream_of(&fx.clone, local).await,
                            ["upstream", merge, "-"],
                            "{row}"
                        );
                        if let Some(own) = &own {
                            assert_eq!(&kept(&fx.clone, "feat").await, own, "{row}");
                        }
                        run(&fx.clone, &["switch", "-q", "main"]).await;
                    }
                    if own.is_some() {
                        run(&fx.clone, &["branch", "-q", "-D", "feat"]).await;
                        let got = go(&fx, "GitHub", &src, &HeadRepo::default()).await;
                        landed(&fx, got, local, &format!("{row}, own branch deleted")).await;
                        assert!(!exists(&fx.clone, "refs/heads/feat").await, "{row}");
                    }
                }
            }
        }

        /// Upstream's own PR beside a branch it can't take, with no owner to prefix.
        #[tokio::test]
        async fn a_refused_bare_name_without_an_owner_is_refused_before_any_write() {
            for (row, keys, what) in [
                (
                    "another remote's",
                    &tracks("mine", "refs/heads/feat")[..],
                    "tracks mine/feat, so it isn't this merge request's branch",
                ),
                (
                    "another request's",
                    &tracks("origin", "refs/merge-requests/8/head")[..],
                    "tracks origin/merge-requests/8/head, so it isn't this merge request's branch",
                ),
                (
                    "a URL's",
                    &tracks("https://u:secret@host.invalid/o/r.git", "refs/heads/feat")[..],
                    "tracks feat at https://***@host.invalid/o/r.git, so it isn't this merge request's branch",
                ),
            ] {
                let fx = forge_fixture("wb-refused").await;
                run(&fx.clone, &["remote", "add", "mine", &fx.fork]).await;
                branch_with(&fx.clone, "feat", keys).await;
                let before = every_ref(&fx.clone).await;
                let src = gl("feat", false, None);
                let err = go(&fx, "GitLab", &src, &HeadRepo::default()).await.unwrap_err();
                assert_eq!(
                    err.to_string(),
                    format!("invalid argument: Your branch feat {what}. Rename yours, then check out again. Nothing was checked out."),
                    "{row}"
                );
                assert_eq!(every_ref(&fx.clone).await, before, "{row}");
                assert_eq!(on_branch(&fx.clone).await, "main", "{row}");
            }
            // Upstream's own PR must not move a branch nothing is known of either.
            let fx = fork_clone("wb-unknown").await;
            branch_with(&fx.clone, "feat", &[]).await;
            let err = go(
                &fx,
                "GitHub",
                &upstream_pr(false, None),
                &HeadRepo::default(),
            )
            .await
            .unwrap_err();
            assert_eq!(
                err.to_string(),
                "invalid argument: Your branch feat tracks nothing that shows it is this pull request's branch. Rename yours, then check out again. Nothing was checked out."
            );
        }

        /// A branch pushed elsewhere says where, and one its upstream alone refuses says that.
        #[tokio::test]
        async fn a_branch_pushed_elsewhere_is_refused_before_any_write() {
            let own = "refs/heads/feat";
            let secret = "https://u:secret@host.invalid/o/r.git";
            let to_mine = "is pushed to mine, so it isn't this";
            let cant_tell = "is pushed to origin, so GitDesktop can't tell that it's this";
            for (forge, src, name, keys, what) in [
                (
                    "GitLab",
                    gl("feat", false, None),
                    "feat",
                    &[("remote", "origin"), ("merge", own), ("pushRemote", "mine")][..],
                    to_mine,
                ),
                (
                    "Bitbucket",
                    gh("feat", false, true, None),
                    "feat",
                    &[("remote", "origin"), ("merge", own), ("pushRemote", "mine")],
                    to_mine,
                ),
                (
                    "GitLab",
                    gl("feat", false, None),
                    "feat",
                    &[
                        ("remote", "mine"),
                        ("merge", "refs/heads/main"),
                        ("pushRemote", "mine"),
                    ],
                    to_mine,
                ),
                (
                    "GitHub",
                    alices(),
                    "alice/feat",
                    &[
                        ("remote", "origin"),
                        ("merge", "refs/heads/main"),
                        ("pushRemote", ""),
                    ],
                    "tracks origin/main, so GitDesktop can't tell that it's this",
                ),
                (
                    "GitLab",
                    gl("feat", false, None),
                    "feat",
                    &[("pushRemote", secret)],
                    "is pushed to https://***@host.invalid/o/r.git, so it isn't this",
                ),
                (
                    "GitLab",
                    gl("feat", false, None),
                    "feat",
                    &[("remote", "mine"), ("merge", own), ("pushRemote", secret)],
                    "tracks mine/feat, so it isn't this",
                ),
                (
                    "GitHub",
                    alices(),
                    "alice/feat",
                    &[("remote", "mine"), ("merge", own), ("pushRemote", "origin")],
                    cant_tell,
                ),
                (
                    "GitHub",
                    alices(),
                    "alice/feat",
                    &[("remote", "mine"), ("merge", own), ("pushRemote", secret)],
                    "is pushed to https://***@host.invalid/o/r.git, so GitDesktop can't tell that it's this",
                ),
                (
                    "GitHub",
                    alices(),
                    "alice/feat",
                    &[
                        ("remote", "origin"),
                        ("merge", "refs/heads/main"),
                        ("pushRemote", "mine"),
                    ],
                    "tracks origin/main, so GitDesktop can't tell that it's this",
                ),
            ] {
                let fx = forge_fixture("wb-pushed").await;
                run(&fx.clone, &["remote", "add", "mine", &fx.fork]).await;
                branch_with(&fx.clone, name, keys).await;
                let before = (every_ref(&fx.clone).await, kept(&fx.clone, name).await);
                let head = match src.fork {
                    true => fork_at(&fx.fork),
                    false => HeadRepo::default(),
                };
                let err = go(&fx, forge, &src, &head).await.unwrap_err();
                let noun = request_noun(forge);
                let rename = if src.fork { "it" } else { "yours" };
                assert_eq!(
                    err.to_string(),
                    format!("invalid argument: Your branch {name} {what} {noun}'s branch. Rename {rename}, then check out again. Nothing was checked out."),
                );
                let after = (every_ref(&fx.clone).await, kept(&fx.clone, name).await);
                assert_eq!(after, before, "{forge} {what}");
                assert_eq!(on_branch(&fx.clone).await, "main", "{forge} {what}");
            }
        }

        /// A same-repository PR beside a branch that is another repository's.
        #[tokio::test]
        async fn a_same_repository_pr_passes_over_another_repositorys_branch() {
            let fx = forge_fixture("wb-same").await;
            run(&fx.clone, &["remote", "add", "mine", &fx.fork]).await;
            branch_with(&fx.clone, "feat", &tracks("mine", "refs/heads/feat")).await;
            let before = kept(&fx.clone, "feat").await;
            let src = gh("feat", false, true, Some("base"));
            let got = go(&fx, "GitHub", &src, &HeadRepo::default()).await;
            landed(&fx, got, "base/feat", "another remote's").await;
            assert_eq!(kept(&fx.clone, "feat").await, before);
            assert_eq!(
                upstream_of(&fx.clone, "base/feat").await,
                ["origin", "refs/heads/feat", "-"]
            );
        }

        /// A fork GitHub names no owner for: its own ref proves the bare branch, nothing else.
        #[tokio::test]
        async fn an_ownerless_fork_reuses_only_the_prs_own_branch() {
            let src = gh("feat", true, false, None);
            let fx = forge_fixture("wb-ghost").await;
            branch_with(&fx.clone, "feat", &tracks("origin", "refs/pull/7/head")).await;
            let got = go(&fx, "GitHub", &src, &HeadRepo::default()).await;
            landed(&fx, got, "feat", "the PR's own ref").await;

            let fx = forge_fixture("wb-ghost-own").await;
            branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
            let before = every_ref(&fx.clone).await;
            let err = go(&fx, "GitHub", &src, &HeadRepo::default())
                .await
                .unwrap_err();
            assert!(
                err.to_string().starts_with(
                    "invalid argument: A branch named feat already exists and may be your own"
                ),
                "{err}"
            );
            assert_eq!(every_ref(&fx.clone).await, before);
        }

        /// gh's duplicate `pushRemote` goes when its branch is reused, and only then.
        #[tokio::test]
        async fn a_reused_branch_loses_only_a_push_remote_that_repeats_its_url() {
            for (row, by_url, push_default, dropped) in [
                ("the same URL twice", true, false, true),
                ("under remote.pushDefault", true, true, false),
                ("a remote's name", false, false, false),
            ] {
                let fx = forge_fixture("wb-push").await;
                run(&fx.clone, &["remote", "add", "alice", &fx.fork]).await;
                let to = if by_url { fx.fork.as_str() } else { "alice" };
                branch_with(&fx.clone, "feat", &tracks(to, "refs/heads/feat")).await;
                set(&fx.clone, "branch.feat.pushRemote", to).await;
                if push_default {
                    set(&fx.clone, "remote.pushDefault", "origin").await;
                }
                for round in ["fast-forwarded", "up to date"] {
                    let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
                    landed(&fx, got, "feat", row).await;
                    let push = if dropped { "-" } else { to };
                    assert_eq!(
                        upstream_of(&fx.clone, "feat").await,
                        [to, "refs/heads/feat", push],
                        "{row}, {round}"
                    );
                }
            }
            // A `pushRemote` elsewhere is the user's setting, whose branch isn't the PR's
            // whatever it tracks, and so is one on a branch that only has the owner's name.
            let fx = forge_fixture("wb-push-other").await;
            branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
            set(&fx.clone, "branch.feat.pushRemote", &fx.forge).await;
            let before = kept(&fx.clone, "feat").await;
            let old = "https://old.invalid/alice/before.git";
            branch_with(&fx.clone, "alice/feat", &tracks(old, "refs/heads/feat")).await;
            set(&fx.clone, "branch.alice/feat.pushRemote", old).await;
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            landed(&fx, got, "alice/feat", "pushes elsewhere").await;
            assert_eq!(kept(&fx.clone, "feat").await, before);
            assert_eq!(upstream_of(&fx.clone, "alice/feat").await[2], old);
        }

        /// Push looks for a branch's PR on `origin` alone, so through `upstream` the repeated
        /// address stays: it is what makes Push refuse there.
        #[tokio::test]
        async fn a_repeated_push_url_goes_only_for_a_pr_on_origin() {
            for (row, src, dropped) in [
                ("origin", alices(), true),
                ("upstream", upstream_pr(true, Some("alice")), false),
            ] {
                let fx = forge_fixture("wb-push-lens").await;
                run(&fx.clone, &["remote", "add", "upstream", &fx.forge]).await;
                branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
                set(&fx.clone, "branch.feat.pushRemote", &fx.fork).await;
                for round in ["fast-forwarded", "up to date"] {
                    let got = go(&fx, "GitHub", &src, &fork_at(&fx.fork)).await;
                    landed(&fx, got, "feat", row).await;
                    let push = if dropped { "-" } else { fx.fork.as_str() };
                    assert_eq!(
                        upstream_of(&fx.clone, "feat").await,
                        [&fx.fork, "refs/heads/feat", push],
                        "{row}, {round}"
                    );
                }
            }
        }

        /// A `pushRemote` the switch's own hook sets is not the one the checkout read.
        #[tokio::test]
        async fn a_push_remote_a_hook_sets_survives_the_clean_up() {
            let fx = forge_fixture("wb-push-hook").await;
            run(&fx.clone, &["remote", "add", "alice", &fx.fork]).await;
            branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
            set(&fx.clone, "branch.feat.pushRemote", &fx.fork).await;
            let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            let sets = "#!/bin/sh\ngit config branch.feat.pushRemote alice\n";
            crate::test_exec::write_executable(&hook, sets);
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            landed(&fx, got, "feat", "a hook's").await;
            assert_eq!(upstream_of(&fx.clone, "feat").await[2], "alice");
        }

        /// The clean-up is best effort: a config another writer holds fails no checkout.
        #[tokio::test]
        async fn a_push_remote_that_cant_be_dropped_fails_no_checkout() {
            let fx = forge_fixture("wb-push-held").await;
            branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
            set(&fx.clone, "branch.feat.pushRemote", &fx.fork).await;
            let held = crate::git::runner::hold_config_lock(&fx.clone);
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            std::fs::remove_file(held).unwrap();
            landed(&fx, got, "feat", "a held config").await;
            assert_eq!(upstream_of(&fx.clone, "feat").await[2], fx.fork);
        }

        /// What a new branch of a GitHub fork's PR tracks through either lens, without and with
        /// a `remote.pushDefault` that would take its pushes. Through `upstream` one that
        /// tracks an address keeps it for pushes too.
        #[tokio::test]
        async fn a_forks_new_branch_tracks_the_head_or_the_prs_own_ref() {
            const HEAD: &str = "refs/heads/feat";
            const OWN_REF: &str = "refs/pull/7/head";
            for (up, push_default) in [(false, false), (false, true), (true, false), (true, true)] {
                for (row, edit, merge) in [
                    ("a remote", true, HEAD),
                    ("a remote without the head", true, OWN_REF),
                    ("a remote no ref can name", true, HEAD),
                    ("no remote, edits allowed", true, HEAD),
                    ("no remote, no edits", false, OWN_REF),
                    ("no repository", true, OWN_REF),
                ] {
                    let label = format!("{row}, upstream: {up}, pushDefault: {push_default}");
                    let fx = forge_fixture("wb-new").await;
                    let (src, base) = if up {
                        run(&fx.clone, &["remote", "rename", "origin", "upstream"]).await;
                        let mine = "https://host.invalid/me/repo.git";
                        run(&fx.clone, &["remote", "add", "origin", mine]).await;
                        (upstream_pr(true, Some("alice")), "upstream")
                    } else {
                        (alices(), "origin")
                    };
                    if row.starts_with("a remote no ref") {
                        set(&fx.clone, "remote.a[b.url", &fx.fork).await;
                    } else if row.starts_with("a remote") {
                        run(&fx.clone, &["remote", "add", "alice", &fx.fork]).await;
                    }
                    if row == "a remote without the head" {
                        run(&fx.fork, &["update-ref", "-d", HEAD]).await;
                    }
                    if push_default {
                        set(&fx.clone, "remote.pushDefault", "origin").await;
                    }
                    let head = HeadRepo {
                        url: (row != "no repository").then(|| fx.fork.clone()),
                        maintainers_can_edit: edit,
                        ..HeadRepo::default()
                    };
                    let got = go(&fx, "GitHub", &src, &head).await;
                    landed(&fx, got, "alice/feat", &label).await;
                    let remote = match (row, merge) {
                        ("a remote", _) => "alice",
                        (_, HEAD) => fx.fork.as_str(),
                        _ => base,
                    };
                    let by_address = up && remote == fx.fork;
                    let push = if push_default || by_address {
                        remote
                    } else {
                        "-"
                    };
                    assert_eq!(
                        upstream_of(&fx.clone, "alice/feat").await,
                        [remote, merge, push],
                        "{label}"
                    );
                    let tracked = exists(&fx.clone, "refs/remotes/alice/feat").await;
                    assert_eq!(tracked, row == "a remote", "{label}");
                }
            }
        }

        /// The user's own fork's PR whose branch is gone from `origin`: no upstream, since
        /// it would read as deleted. Under `remote.pushDefault` a live one pushes to origin.
        #[tokio::test]
        async fn the_users_own_forks_branch_is_tracked_only_when_origin_has_it() {
            let src = upstream_pr(true, Some("me"));
            let fx = fork_clone("wb-mine-gone").await;
            run(&fx.fork, &["update-ref", "-d", "refs/heads/feat"]).await;
            let got = go(&fx, "GitHub", &src, &own_fork(&fx)).await;
            landed(&fx, got, "feat", "gone from origin").await;
            assert_eq!(upstream_of(&fx.clone, "feat").await, ["-", "-", "-"]);

            let fx = fork_clone("wb-mine-push").await;
            set(&fx.clone, "remote.pushDefault", "upstream").await;
            let got = go(&fx, "GitHub", &src, &own_fork(&fx)).await;
            landed(&fx, got, "feat", "a push default").await;
            assert_eq!(
                upstream_of(&fx.clone, "feat").await,
                ["origin", "refs/heads/feat", "origin"]
            );
        }

        /// A PR whose cross-repository flag GitHub left out is named bare and tracks nothing.
        #[tokio::test]
        async fn a_pr_of_unknown_origin_is_named_bare_and_tracks_nothing() {
            let fx = forge_fixture("wb-flagless").await;
            let src = gh("feat", false, false, Some("alice"));
            let got = go(&fx, "GitHub", &src, &HeadRepo::default()).await;
            landed(&fx, got, "feat", "no flag").await;
            assert_eq!(upstream_of(&fx.clone, "feat").await, ["-", "-", "-"]);
        }

        /// [`while_waiting`] for the plain checkout.
        async fn while_it_waits_to_fetch(
            fx: &Fx,
            src: &PrCheckoutSource,
            head: &HeadRepo,
            change: impl std::future::Future<Output = ()>,
        ) -> AppResult<String> {
            let state = AppState::default();
            let checkout = plain_checkout_core(&state, &fx.clone, 7, "GitHub", src, head, &[]);
            while_waiting(&state, fx, checkout, change).await
        }

        /// Runs `checkout` with the network lock held until it queues there, `change`
        /// happening meanwhile: after its early answer, before its fetch.
        async fn while_waiting<T: std::fmt::Debug>(
            state: &AppState,
            fx: &Fx,
            checkout: impl std::future::Future<Output = AppResult<T>>,
            change: impl std::future::Future<Output = ()>,
        ) -> AppResult<T> {
            let domain = state.network_lock(&fx.clone).await;
            let held = acquire_repo_lock(&domain, std::time::Duration::ZERO, "a test fetch")
                .await
                .expect("the network domain is free");
            let (queued_tx, queued_rx) = tokio::sync::oneshot::channel::<()>();
            let queued_tx = std::sync::Mutex::new(Some(queued_tx));
            let queued: std::sync::Arc<dyn Fn() + Send + Sync> = std::sync::Arc::new(move || {
                if let Some(tx) = queued_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            });
            let (got, fired) = tokio::join!(
                crate::git::remote::NETWORK_LOCK_WAIT_HOOK.scope(queued, checkout),
                async move {
                    let fired = queued_rx.await.is_ok();
                    if fired {
                        change.await;
                    }
                    drop(held);
                    fired
                }
            );
            assert!(
                fired,
                "the checkout never reached the network lock: {got:?}"
            );
            got
        }

        /// A branch the user makes while the PR is being fetched is seen before anything
        /// moves.
        #[tokio::test]
        async fn a_branch_made_during_the_fetch_is_left_alone() {
            let fx = fork_clone("wb-during").await;
            let src = upstream_pr(false, Some("base"));
            let got = while_it_waits_to_fetch(&fx, &src, &HeadRepo::default(), async {
                branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
            })
            .await;
            landed(&fx, got, "base/feat", "made during the fetch").await;
            let main = rev(&fx.clone, "refs/heads/main").await;
            assert_eq!(rev(&fx.clone, "refs/heads/feat").await, main);
        }

        /// `origin` is the user's fork only at the address it was found at. Pointed elsewhere
        /// while the PR is being fetched, its branches are another repository's.
        #[tokio::test]
        async fn an_origin_pointed_elsewhere_during_the_fetch_is_no_longer_the_fork() {
            let src = upstream_pr(true, Some("me"));
            // It has a branch of the head's name too, so the fetch finds one there.
            let point = async |fx: &Fx| {
                run(&fx.clone, &["remote", "set-url", "origin", &fx.forge]).await;
            };
            let fx = fork_clone("wb-repointed").await;
            branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
            let before = kept(&fx.clone, "feat").await;
            let got = while_it_waits_to_fetch(&fx, &src, &own_fork(&fx), async {
                point(&fx).await;
            })
            .await;
            landed(&fx, got, "me/feat", "the plain checkout").await;
            assert_eq!(kept(&fx.clone, "feat").await, before);
            // Nor does the new branch track what `origin` is now.
            assert_eq!(
                upstream_of(&fx.clone, "me/feat").await,
                ["upstream", "refs/pull/7/head", "-"]
            );

            let fx = fork_clone("wb-repointed-wt").await;
            branch_with(&fx.clone, "me/feat", &tracks("origin", "refs/heads/feat")).await;
            let before = kept(&fx.clone, "me/feat").await;
            let (state, head) = (AppState::default(), own_fork(&fx));
            let path = beside(&fx, "wt");
            let mode = CheckoutMode::Sync;
            let core = worktree_checkout_core(
                &state,
                &fx.clone,
                7,
                "GitHub",
                &src,
                &head,
                &[],
                &path,
                mode,
            );
            let got = while_waiting(&state, &fx, core, async {
                point(&fx).await;
            })
            .await;
            let err = got.unwrap_err().to_string();
            assert!(
                err.contains("Your branch me/feat tracks origin/feat"),
                "{err}"
            );
            assert_eq!(kept(&fx.clone, "me/feat").await, before);
            assert!(!std::path::Path::new(&path).exists());
        }

        /// A name the second answer changes to is checked for a running update too.
        // The serializing guard MUST span the awaits: it keeps the process-wide root
        // override installed for the whole body.
        #[allow(clippy::await_holding_lock)]
        #[tokio::test]
        async fn a_name_changed_during_the_fetch_is_refused_while_an_update_holds_it() {
            use crate::git::update_marker as marker;
            let fx = fork_clone("wb-marked").await;
            let root = std::path::Path::new(&fx.clone)
                .parent()
                .unwrap()
                .join("gd-worktrees");
            std::fs::create_dir_all(&root).unwrap();
            let _serialized = marker::test_root_lock();
            let _override = marker::TestRootOverride::set(&root);
            let _live = marker::UpdateMarker::create_for(
                &root.join("gd-update-live"),
                "base/pr-checkout-renamed-holder",
            )
            .expect("the marker mints");
            let mut src = upstream_pr(false, Some("base"));
            src.head = "pr-checkout-renamed-holder".into();
            let err = while_it_waits_to_fetch(&fx, &src, &HeadRepo::default(), async {
                branch_with(&fx.clone, "pr-checkout-renamed-holder", &[]).await;
            })
            .await
            .unwrap_err();
            assert_eq!(
                err.to_string(),
                marker::branch_update_refusal("base/pr-checkout-renamed-holder").to_string()
            );
            assert_eq!(on_branch(&fx.clone).await, "main");
        }

        /// A holder of the working-tree lock, such as a commit, makes the switch wait, and
        /// nothing local is written meanwhile.
        #[tokio::test]
        async fn a_forks_checkout_waits_for_the_working_tree_lock() {
            let fx = forge_fixture("wb-lock").await;
            run(&fx.clone, &["remote", "add", "alice", &fx.fork]).await;
            branch_with(&fx.clone, "alice/feat", &tracks("alice", "refs/heads/feat")).await;
            let config_file = std::path::Path::new(&fx.clone).join(".git/config");
            let before = (
                heads(&fx.clone).await,
                std::fs::read_to_string(&config_file).unwrap(),
            );
            let tracking = std::path::Path::new(&fx.clone).join(".git/refs/remotes/alice/feat");
            let state = AppState::default();
            let head = fork_at(&fx.fork);
            let src = alices();
            let (got, ()) = tokio::join!(
                plain_checkout_core(&state, &fx.clone, 7, "GitHub", &src, &head, &[]),
                async {
                    let domain = state.working_tree_lock(&fx.clone).await;
                    let _hold = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test commit")
                        .await
                        .unwrap();
                    after_signal(|| tracking.exists(), async {
                        let now = (
                            heads(&fx.clone).await,
                            std::fs::read_to_string(&config_file).unwrap(),
                        );
                        assert_eq!(now, before);
                        assert_eq!(on_branch(&fx.clone).await, "main");
                    })
                    .await;
                }
            );
            landed(&fx, got, "alice/feat", "after the wait").await;
        }

        /// Into a worktree, upstream's own PR leaves the user's branch alone, and refuses the
        /// worktree that branch is in.
        #[tokio::test]
        async fn a_worktree_of_upstreams_own_pr_leaves_the_users_branch() {
            let fx = fork_clone("wb-wt").await;
            branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
            let before = kept(&fx.clone, "feat").await;
            let mine = beside(&fx, "mine");
            run(&fx.clone, &["worktree", "add", "-q", &mine, "feat"]).await;
            let src = upstream_pr(false, Some("base"));

            let err = wt(&fx, "GitHub", &src, &mine, None).await.unwrap_err();
            assert_eq!(
                err.to_string(),
                format!("invalid argument: {mine} is on your own branch feat, not the pull request's base/feat — pick a new folder.")
            );
            assert_eq!(on_branch(&mine).await, "feat");
            assert!(!exists(&fx.clone, "refs/heads/base/feat").await);

            let path = beside(&fx, "wt");
            for round in ["new", "again"] {
                wt(&fx, "GitHub", &src, &path, None)
                    .await
                    .unwrap_or_else(|e| panic!("{round}: {e}"));
                assert_eq!(on_branch(&path).await, "base/feat", "{round}");
                assert_eq!(rev(&path, "HEAD").await, fx.tip, "{round}");
            }
            assert_eq!(kept(&fx.clone, "feat").await, before);
            assert_eq!(
                upstream_of(&fx.clone, "base/feat").await,
                ["upstream", "refs/heads/feat", "-"]
            );

            // With the name free it stays bare.
            let fx = fork_clone("wb-wt-free").await;
            let path = beside(&fx, "wt");
            wt(&fx, "GitHub", &src, &path, None).await.unwrap();
            assert_eq!(on_branch(&path).await, "feat");
        }

        /// A PR of the repository itself never moves the user's `feat` of another remote, in
        /// no shape and by no confirmed reset; without an owner to name another it is refused.
        #[tokio::test]
        async fn a_worktree_of_the_repositorys_own_pr_leaves_the_users_branch() {
            let same = |owner| gh("feat", false, true, owner);
            for (forge, src) in [
                ("GitHub", same(Some("base"))),
                ("GitLab", gl("feat", false, None)),
                ("Bitbucket", same(None)),
            ] {
                for (shape, force) in [
                    (Shape::NewFolder, false),
                    (Shape::OnAnother, false),
                    (Shape::OpenThere, false),
                    (Shape::OpenThere, true),
                ] {
                    let row = format!("{forge} {shape:?} {force}");
                    let fx = forge_fixture("wb-wt-mine").await;
                    run(&fx.clone, &["remote", "add", "mine", &fx.fork]).await;
                    run(&fx.clone, &["fetch", "-q", "mine"]).await;
                    branch_with(&fx.clone, "feat", &tracks("mine", "refs/heads/feat")).await;
                    let path = shaped(&fx, "feat", shape).await;
                    let theirs = async || {
                        let mine = rev(&fx.clone, "refs/remotes/mine/feat").await;
                        (kept(&fx.clone, "feat").await, mine)
                    };
                    let before = (theirs().await, heads(&fx.clone).await);
                    let expected = before.0 .0 .0.clone();
                    let judged = (&src, forge, &HeadRepo::default());
                    let is_open = matches!(shape, Shape::OpenThere);
                    if forge == "GitHub" && !is_open {
                        wt_judged(&fx, judged, &path, None).await.unwrap();
                        assert_eq!(theirs().await, before.0, "{row}");
                        run(&fx.clone, &["branch", "-q", "-m", "feat", "topic"]).await;
                        wt_judged(&fx, judged, &path, None).await.unwrap();
                        assert_eq!(on_branch(&path).await, "base/feat", "{row}, feat gone");
                        assert!(!exists(&fx.clone, "refs/heads/feat").await, "{row}");
                        run(&fx.clone, &["branch", "-q", "-m", "topic", "feat"]).await;
                    }
                    for round in ["first", "again"] {
                        let force = force.then_some(expected.as_str());
                        let got = wt_judged(&fx, judged, &path, force).await;
                        assert_eq!(theirs().await, before.0, "{row}, {round}");
                        if forge == "GitHub" && !is_open {
                            got.unwrap_or_else(|e| panic!("{row}, {round}: {e}"));
                            assert_eq!(on_branch(&path).await, "base/feat", "{row}, {round}");
                            assert_eq!(rev(&path, "HEAD").await, fx.tip, "{row}, {round}");
                            assert_eq!(
                                upstream_of(&fx.clone, "base/feat").await,
                                ["origin", "refs/heads/feat", "-"],
                                "{row}, {round}"
                            );
                            continue;
                        }
                        let err = got.unwrap_err().to_string();
                        let want = match (forge, force.is_some()) {
                            ("GitHub", false) => "is on your own branch feat, not the",
                            ("GitHub", true) => "since you confirmed",
                            _ => "Your branch feat tracks mine/feat, so it isn't this",
                        };
                        assert!(err.contains(want), "{row}: {err}");
                        assert_eq!(heads(&fx.clone).await, before.1, "{row}");
                        assert_eq!(
                            std::path::Path::new(&path).exists(),
                            !matches!(shape, Shape::NewFolder),
                            "{row}"
                        );
                    }
                }
            }
        }

        /// The user's own copy of the PR's branch is updated and a new one is made as ever.
        #[tokio::test]
        async fn a_worktree_of_the_repositorys_own_pr_takes_its_plain_name() {
            for shape in SHAPES {
                for keys in [
                    Some(&tracks("origin", "refs/heads/feat")[..]),
                    Some(&[]),
                    None,
                ] {
                    let row = format!("{shape:?} {keys:?}");
                    if keys.is_none() && matches!(shape, Shape::OpenThere) {
                        continue;
                    }
                    let fx = forge_fixture("wb-wt-same").await;
                    if let Some(keys) = keys {
                        branch_with(&fx.clone, "feat", keys).await;
                    }
                    let path = shaped(&fx, "feat", shape).await;
                    let src = gh("feat", false, true, Some("base"));
                    let judged = (&src, "GitHub", &HeadRepo::default());
                    let got = wt_judged(&fx, judged, &path, None).await;
                    got.unwrap_or_else(|e| panic!("{row}: {e}"));
                    assert_eq!(on_branch(&path).await, "feat", "{row}");
                    assert_eq!(rev(&path, "HEAD").await, fx.tip, "{row}");
                    let want = match keys {
                        Some([]) => ["-", "-", "-"],
                        _ => ["origin", "refs/heads/feat", "-"],
                    };
                    assert_eq!(upstream_of(&fx.clone, "feat").await, want, "{row}");
                    assert!(!exists(&fx.clone, "refs/heads/base/feat").await, "{row}");
                }
            }
        }

        /// A branch a worktree checkout makes takes nothing from a deleted one of its name, so the
        /// next press updates it; where git makes none, the old settings are back. A branch beside
        /// it whose folder has another case changes nothing.
        #[tokio::test]
        async fn a_worktrees_new_branch_starts_without_an_old_ones_settings() {
            let same = gh("feat", false, true, Some("base"));
            let nested = gh("feature/bar", false, true, Some("base"));
            for (src, local, push, beside) in [
                (&same, "feat", "mine", None),
                (&alices(), "alice/feat", "origin", None),
                (&alices(), "alice/feat", "origin", Some("Alice/x")),
                (&nested, "feature/bar", "mine", Some("Feature/x")),
            ] {
                for shape in [Shape::NewFolder, Shape::OnAnother] {
                    let row = format!("{local} {shape:?} beside {beside:?}");
                    let fx = forge_fixture("wb-wt-left").await;
                    let on_forge = qualified_head_ref(&src.head).unwrap();
                    run(&fx.forge, &["update-ref", &on_forge, &fx.tip]).await;
                    if let Some(beside) = beside {
                        branch_with(&fx.clone, beside, &[]).await;
                    }
                    run(&fx.clone, &["remote", "add", "mine", &fx.fork]).await;
                    let path = shaped(&fx, "", shape).await;
                    let key = |name: &str| format!("branch.{local}.{name}");
                    set(&fx.clone, &key("pushRemote"), push).await;
                    set(&fx.clone, &key("rebase"), "true").await;
                    let own = async || {
                        let listed = run(&fx.clone, &["config", "--local", "--list"]).await;
                        let start = format!("branch.{local}.");
                        let own = listed.lines().filter(|line| line.starts_with(&start));
                        let mut own: Vec<_> = own.map(str::to_string).collect();
                        own.sort_unstable();
                        own
                    };
                    let left = own().await;
                    assert_eq!(left.len(), 2, "{row}: {left:?}");
                    let head = fork_at(&fx.fork);
                    let judged = (src, "GitHub", &head);

                    // git refuses a full folder and an edit the switch would lose.
                    let is_new = matches!(shape, Shape::NewFolder);
                    std::fs::create_dir_all(&path).unwrap();
                    let edited = std::path::Path::new(&path).join("a.txt");
                    std::fs::write(&edited, "local edit\n").unwrap();
                    let refused = wt_judged(&fx, judged, &path, None).await.unwrap_err();
                    let named = qualified_head_ref(local).unwrap();
                    assert!(!exists(&fx.clone, &named).await, "{row}: {refused}");
                    assert_eq!(own().await, left, "{row}: {refused}");
                    match is_new {
                        true => std::fs::remove_dir_all(&path).unwrap(),
                        false => std::fs::write(&edited, "base\n").unwrap(),
                    }

                    for round in ["first", "again"] {
                        let got = wt_judged(&fx, judged, &path, None).await;
                        got.unwrap_or_else(|e| panic!("{row}, {round}: {e}"));
                        assert_eq!(on_branch(&path).await, local, "{row}, {round}");
                        assert_eq!(rev(&path, "HEAD").await, fx.tip, "{row}, {round}");
                        let want = match src.fork {
                            true => vec![],
                            false => {
                                let merge = format!("merge={on_forge}");
                                vec![key(&merge), key("remote=origin")]
                            }
                        };
                        assert_eq!(own().await, want, "{row}, {round}");
                    }
                }
            }
        }

        /// On a disk that folds letter case the plain name's stored spelling is still the plain
        /// name: a worktree open on the other spelling isn't the user's own.
        #[tokio::test]
        async fn a_worktree_on_another_spelling_of_the_plain_name_is_the_prs() {
            let fx = forge_fixture("wb-wt-spelled").await;
            branch_with(&fx.clone, "Feat", &[]).await;
            if !crate::git::branches::tests::is_aliased(&fx.clone, "feat").await {
                return;
            }
            let path = shaped(&fx, "feat", Shape::OpenThere).await;
            let src = gh("feat", false, true, Some("base"));
            wt(&fx, "GitHub", &src, &path, None).await.unwrap();
            assert_eq!(rev(&path, "HEAD").await, fx.tip);
            assert!(eq_ignoring_case(&on_branch(&path).await, "feat"));
        }

        /// A fork's PR keeps its owner's name in a worktree, whatever `feat` tracks.
        #[tokio::test]
        async fn a_worktree_of_a_forks_pr_keeps_its_name() {
            let fx = forge_fixture("wb-wt-fork").await;
            branch_with(&fx.clone, "feat", &tracks("origin", "refs/pull/7/head")).await;
            let path = beside(&fx, "wt");
            wt(&fx, "GitHub", &alices(), &path, None).await.unwrap();
            assert_eq!(on_branch(&path).await, "alice/feat");
            assert_eq!(upstream_of(&fx.clone, "alice/feat").await, ["-", "-", "-"]);
        }

        async fn wt_judged(
            fx: &Fx,
            (src, forge, head): (&PrCheckoutSource, &str, &HeadRepo),
            path: &str,
            expected: Option<&str>,
        ) -> AppResult<()> {
            let state = AppState::default();
            let mode = force_mode(expected.is_some(), expected)?;
            worktree_checkout_core(&state, &fx.clone, 7, forge, src, head, &[], path, mode).await
        }

        /// The ways a worktree checkout meets an existing branch.
        #[derive(Clone, Copy, Debug)]
        enum Shape {
            OpenThere,
            OnAnother,
            NewFolder,
        }

        const SHAPES: [Shape; 3] = [Shape::OpenThere, Shape::OnAnother, Shape::NewFolder];

        /// The folder of `shape` for `branch`; only a new one isn't made.
        async fn shaped(fx: &Fx, branch: &str, shape: Shape) -> String {
            let path = beside(fx, &format!("wt-{shape:?}"));
            let on_another = format!("other-{shape:?}");
            if !matches!(shape, Shape::NewFolder) {
                let add = ["worktree", "add", "-q", "-b", &on_another, &path, "main"];
                run(&fx.clone, &add).await;
            }
            if matches!(shape, Shape::OpenThere) {
                // `switch` would refuse a name that stands for another branch.
                let full = qualified_head_ref(branch).unwrap();
                run(&path, &["symbolic-ref", "HEAD", &full]).await;
            }
            path
        }

        /// Into a worktree too, `<owner>/<head>` that somebody published, that the user pushes
        /// elsewhere or that is another name for a branch is refused before any write, a forced
        /// reset included.
        #[tokio::test]
        async fn a_worktree_never_takes_an_owners_branch_that_isnt_known_to_be_theirs() {
            let published = "tracks origin/alice/feat, so GitDesktop can't tell that it's this";
            let symbolic = "is another name for mine, so this would change mine";
            let pushed = "is pushed to origin, so GitDesktop can't tell that it's this";
            for (a, what) in [
                (Arm::Gh, published),
                (Arm::Gl, published),
                (Arm::Bbf, published),
                (Arm::Gh, symbolic),
                (Arm::Gh, pushed),
                (Arm::Gl, pushed),
                (Arm::Bbf, pushed),
            ] {
                let fx = forge_fixture("wb-wt-theirs").await;
                let (src, forge, head) = match a {
                    Arm::Gh => (alices(), "GitHub", fork_at(&fx.fork)),
                    Arm::Gl => (
                        gl("feat", true, Some("alice")),
                        "GitLab",
                        HeadRepo::default(),
                    ),
                    _ => (arm(&fx, a).0, "Bitbucket", HeadRepo::default()),
                };
                if what == symbolic {
                    run(&fx.clone, &["branch", "--no-track", "mine", "main"]).await;
                    let to = ["symbolic-ref", "refs/heads/alice/feat", "refs/heads/mine"];
                    run(&fx.clone, &to).await;
                } else if what == pushed {
                    branch_with(&fx.clone, "alice/feat", &[("pushRemote", "origin")]).await;
                } else {
                    let keys = tracks("origin", "refs/heads/alice/feat");
                    branch_with(&fx.clone, "alice/feat", &keys).await;
                }
                let mut paths = Vec::new();
                for shape in SHAPES {
                    paths.push((shape, shaped(&fx, "alice/feat", shape).await));
                }
                let config = || read(&fx.clone, ".git/config");
                let before = (every_ref(&fx.clone).await, config());
                let main = rev(&fx.clone, "main").await;
                let judged = (&src, forge, &head);
                for (shape, path) in &paths {
                    let row = format!("{a:?} {what} {shape:?}");
                    let expected = [None, matches!(shape, Shape::OpenThere).then_some(&*main)];
                    for expected in &expected[..1 + usize::from(expected[1].is_some())] {
                        let err = wt_judged(&fx, judged, path, *expected).await.unwrap_err();
                        let err = err.to_string();
                        let lead = format!("invalid argument: Your branch alice/feat {what}");
                        assert!(err.starts_with(&lead), "{row}: {err}");
                        assert!(err.ends_with("Nothing was checked out."), "{row}: {err}");
                    }
                    assert_eq!((every_ref(&fx.clone).await, config()), before, "{row}");
                    let made = std::path::Path::new(path).exists();
                    assert_eq!(made, !matches!(shape, Shape::NewFolder), "{row}");
                }
            }
        }

        /// An owner's branch the plain checkout would take is taken as it is, in every shape.
        #[tokio::test]
        async fn a_worktree_takes_an_owners_branch_as_the_plain_checkout_would() {
            for shape in SHAPES {
                for row in ["the fork's address", "the PR's own ref", "no config", "own"] {
                    let label = format!("{row}, {shape:?}");
                    let (fx, src, head, name) = if row == "own" {
                        let fx = fork_clone("wb-wt-own").await;
                        let head = own_fork(&fx);
                        (fx, upstream_pr(true, Some("me")), head, "me/feat")
                    } else {
                        let fx = forge_fixture("wb-wt-owners").await;
                        let head = fork_at(&fx.fork);
                        (fx, alices(), head, "alice/feat")
                    };
                    let keys = match row {
                        "the fork's address" => &tracks(&fx.fork, "refs/heads/feat")[..],
                        "the PR's own ref" => &tracks("origin", "refs/pull/7/head")[..],
                        "own" => &tracks("origin", "refs/heads/feat")[..],
                        _ => &[][..],
                    };
                    branch_with(&fx.clone, name, keys).await;
                    let kept_config = kept(&fx.clone, name).await.1;
                    let path = shaped(&fx, name, shape).await;
                    let got = wt_judged(&fx, (&src, "GitHub", &head), &path, None).await;
                    got.unwrap_or_else(|e| panic!("{label}: {e}"));
                    assert_eq!(on_branch(&path).await, name, "{label}");
                    assert_eq!(rev(&path, "HEAD").await, fx.tip, "{label}");
                    assert_eq!(kept(&fx.clone, name).await.1, kept_config, "{label}");
                }
            }
        }

        /// The branch is judged again after the fetch, which a forced reset waits for too.
        #[tokio::test]
        async fn an_owners_branch_published_during_the_fetch_stays_where_it_is() {
            for force in [false, true] {
                let fx = forge_fixture("wb-wt-during").await;
                branch_with(&fx.clone, "alice/feat", &[]).await;
                let path = shaped(&fx, "alice/feat", Shape::OpenThere).await;
                let tip = rev(&path, "HEAD").await;
                let (state, src, head) = (AppState::default(), alices(), fork_at(&fx.fork));
                let mode = force_mode(force, force.then_some(tip.as_str())).unwrap();
                let core = worktree_checkout_core(
                    &state,
                    &fx.clone,
                    7,
                    "GitHub",
                    &src,
                    &head,
                    &[],
                    &path,
                    mode,
                );
                let got = while_waiting(&state, &fx, core, async {
                    for (key, value) in tracks("origin", "refs/heads/alice/feat") {
                        set(&fx.clone, &format!("branch.alice/feat.{key}"), value).await;
                    }
                })
                .await;
                let err = got.unwrap_err().to_string();
                assert!(err.contains("alice/feat tracks origin/alice/feat"), "{err}");
                assert_eq!(rev(&path, "HEAD").await, tip, "forced: {force}");
            }
        }

        /// What the page sends for the PR of `src`, whose head is in its owner's `repo`.
        fn page(src: &PrCheckoutSource) -> PlanHead {
            PlanHead {
                head_ref_name: src.head.clone(),
                cross_repository: Some(src.fork),
                head_repository_owner: src.owner.clone(),
                head_repository: src.owner.as_deref().map(|owner| format!("{owner}/repo")),
                origin_repository: None,
            }
        }

        async fn plan(fx: &Fx, lens: Option<&str>, head: PlanHead) -> AppResult<PrCheckoutPlan> {
            pr_checkout_plan(fx.clone.clone(), 7, lens.map(str::to_string), head).await
        }

        fn address(host: &str, owner: &str) -> String {
            format!("ssh://git@{host}/{owner}/repo.git")
        }

        /// Gives the clone real addresses on `host`, which git reaches through a stand-in for
        /// ssh: `base/repo` is forge.git, anybody else's `repo` is fork.git.
        async fn hosted(fx: &Fx, host: &str, lens: Option<&str>) {
            let ssh = std::path::Path::new(&fx.clone).with_file_name("ssh.sh");
            let script = format!(
                "case \"$2\" in *base/repo*) r='{}';; *) r='{}';; esac\nexec git upload-pack \"$r\"\n",
                fx.forge, fx.fork
            );
            std::fs::write(&ssh, script).unwrap();
            let command = format!("sh '{}'", ssh.to_string_lossy().replace('\\', "/"));
            set(&fx.clone, "core.sshCommand", &command).await;
            set(&fx.clone, "ssh.variant", "simple").await;
            let origin = if lens == Some("upstream") {
                "me"
            } else {
                "base"
            };
            let set_url = ["remote", "set-url", "origin", &address(host, origin)];
            run(&fx.clone, &set_url).await;
            if lens == Some("upstream") {
                let add = ["remote", "add", "upstream", &address(host, "base")];
                run(&fx.clone, &add).await;
            }
        }

        /// One repository the plan and the checkout both answer for. `branches` are at `main`
        /// with their config, whose `ALICE` is the address of alice's repository.
        struct State {
            row: &'static str,
            host: &'static str,
            lens: Option<&'static str>,
            head: &'static str,
            /// The fork's owner; None for the base repository's own PR.
            fork: Option<&'static str>,
            /// What GitHub names the fork's repository now; None once it is gone.
            repo: Option<&'static str>,
            /// What GitHub names `origin` now.
            origin_now: &'static str,
            branches: &'static [(&'static str, &'static str)],
            /// More git commands, run last.
            then: &'static [&'static str],
            /// A name git reads by another spelling's file once `branches` are made: the state
            /// exists only where it does.
            folds: Option<&'static str>,
            /// None when the checkout refuses.
            lands: Option<&'static str>,
            /// A worktree checkout refuses the fork's `<owner>/<head>` though this one lands.
            only_here: bool,
        }

        const GITHUB: State = State {
            row: "",
            host: "github.com",
            lens: None,
            head: "feat",
            fork: Some("alice"),
            repo: Some("repo"),
            origin_now: "base/repo",
            branches: &[],
            then: &[],
            folds: None,
            lands: Some("feat"),
            only_here: false,
        };
        const UPSTREAM: State = State {
            lens: Some("upstream"),
            fork: None,
            origin_now: "me/repo",
            ..GITHUB
        };
        /// Moves the branches out of files, which git before 2.46 can't.
        const MIGRATE: &str = "refs migrate --ref-format=reftable";
        const OLD_URL: &str = "remote=ALICE merge=refs/heads/feat";
        /// The upstream a branch gh made leaves behind, and one of the user's own.
        const LEFTOVER: &[&str] = &[
            "config branch.alice/feat.remote ALICE",
            "config branch.alice/feat.merge refs/heads/feat",
        ];
        const MINE: &[&str] = &[
            "config branch.Alice/feat.remote origin",
            "config branch.Alice/feat.merge refs/heads/Alice/feat",
        ];

        fn states() -> Vec<State> {
            let prefixed = Some("alice/feat");
            vec![
                State {
                    row: "nothing here",
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "own branch tracking origin",
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "never pushed",
                    branches: &[("feat", "")],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "gh's branch by URL",
                    branches: &[("feat", OLD_URL)],
                    ..GITHUB
                },
                State {
                    row: "by this PR's ref",
                    branches: &[("feat", "remote=origin merge=refs/pull/7/head")],
                    ..GITHUB
                },
                State {
                    row: "by another PR's ref",
                    branches: &[("feat", "remote=origin merge=refs/pull/8/head")],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "the fork's own remote",
                    branches: &[("feat", "remote=alice merge=refs/heads/feat")],
                    then: &["remote add alice ALICE"],
                    ..GITHUB
                },
                State {
                    row: "the fork's name from before a rename",
                    repo: Some("renamed"),
                    branches: &[("feat", OLD_URL)],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "another repository of the fork's owner",
                    branches: &[(
                        "feat",
                        "remote=ssh://git@github.com/alice/other.git merge=refs/heads/feat",
                    )],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "a deleted fork whose owner is still named",
                    repo: None,
                    branches: &[("feat", OLD_URL)],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "the first of two merge values",
                    branches: &[("feat", OLD_URL)],
                    then: &["config --add branch.feat.merge refs/heads/x"],
                    ..GITHUB
                },
                State {
                    row: "origin pushes to the fork",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &["remote set-url --push origin ALICE"],
                    ..GITHUB
                },
                State {
                    row: "origin's pushes redirected to the fork",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &["config url.ALICE.pushInsteadOf ssh://git@github.com/base/repo.git"],
                    ..GITHUB
                },
                State {
                    row: "origin pushes to two addresses of the fork",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &[
                        "remote set-url --add --push origin ALICE",
                        "remote set-url --add --push origin git@github.com:alice/repo.git",
                    ],
                    ..GITHUB
                },
                State {
                    row: "origin pushes to the fork and to itself",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &[
                        "remote set-url --add --push origin ALICE",
                        "remote set-url --add --push origin ssh://git@github.com/base/repo.git",
                    ],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "origin pushes to the fork and to a third repository",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &[
                        "remote set-url --add --push origin ALICE",
                        "remote set-url --add --push origin ssh://git@github.com/carol/repo.git",
                    ],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "feat is another name for main, though its config is gh's",
                    then: &[
                        "symbolic-ref refs/heads/feat refs/heads/main",
                        "config branch.feat.remote ALICE",
                        "config branch.feat.merge refs/heads/feat",
                    ],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "alice/feat is another name for main",
                    then: &["symbolic-ref refs/heads/alice/feat refs/heads/main"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "alice/feat is another name for main, beside gh's",
                    branches: &[("feat", OLD_URL)],
                    then: &["symbolic-ref refs/heads/alice/feat refs/heads/main"],
                    only_here: true,
                    ..GITHUB
                },
                State {
                    row: "gh's, that the user pushes elsewhere",
                    branches: &[("feat", OLD_URL)],
                    then: &["config branch.feat.pushRemote origin"],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "gh's, under a push default elsewhere",
                    branches: &[("feat", OLD_URL)],
                    then: &["config remote.pushDefault origin"],
                    ..GITHUB
                },
                State {
                    row: "gh's by this PR's ref, with that remote for its pushes",
                    branches: &[("feat", "remote=origin merge=refs/pull/7/head")],
                    then: &["config branch.feat.pushRemote origin"],
                    ..GITHUB
                },
                State {
                    row: "from origin's main, pushed to the fork",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &["config branch.feat.pushRemote ALICE"],
                    ..GITHUB
                },
                State {
                    row: "the fork's own remote, which pushes elsewhere",
                    branches: &[("feat", "remote=alice merge=refs/heads/feat")],
                    then: &[
                        "remote add alice ALICE",
                        "remote set-url --push alice ssh://git@github.com/carol/repo.git",
                    ],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "the fork's own remote, which pushes elsewhere too",
                    branches: &[("feat", "remote=alice merge=refs/heads/feat")],
                    then: &[
                        "remote add alice ALICE",
                        "remote set-url --add --push alice ALICE",
                        "remote set-url --add --push alice ssh://git@github.com/carol/repo.git",
                    ],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "upstream's own, that the user pushes to origin",
                    branches: &[("feat", "remote=upstream merge=refs/heads/feat")],
                    then: &["config branch.feat.pushRemote origin"],
                    lands: Some("base/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own, nothing here, no pushes to upstream",
                    then: &["remote set-url --push upstream DISABLED"],
                    ..UPSTREAM
                },
                State {
                    row: "gh's by URL, which git reads as another repository's",
                    branches: &[("feat", OLD_URL)],
                    then: &["config url.ssh://git@github.com/carol/repo.git.insteadOf ALICE"],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "gh's by URL, which git reads as another of its addresses",
                    branches: &[("feat", OLD_URL)],
                    then: &["config url.git@github.com:alice/repo.git.insteadOf ALICE"],
                    ..GITHUB
                },
                State {
                    row: "the user's own in another case, beside a leftover upstream",
                    branches: &[("Alice/feat", "remote=origin merge=refs/heads/Alice/feat")],
                    then: LEFTOVER,
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "gh's, beside the user's upstream in another case",
                    branches: &[("alice/feat", OLD_URL)],
                    then: MINE,
                    folds: Some("Alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "gh's, packed, beside the user's upstream in another case",
                    branches: &[("alice/feat", OLD_URL)],
                    then: &[
                        "config branch.Alice/feat.remote origin",
                        "config branch.Alice/feat.merge refs/heads/Alice/feat",
                        "pack-refs --all",
                    ],
                    folds: Some("Alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "the user's own, packed as listed, beside a leftover upstream",
                    fork: Some("Alice"),
                    branches: &[
                        ("Alice/x", ""),
                        ("alice/feat", "remote=origin merge=refs/heads/alice/feat"),
                    ],
                    then: &[
                        "config branch.Alice/feat.remote ALICE",
                        "config branch.Alice/feat.merge refs/heads/feat",
                        "pack-refs --all",
                    ],
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "gh's by both of its spellings",
                    branches: &[("Alice/feat", OLD_URL)],
                    then: LEFTOVER,
                    folds: Some("alice/feat"),
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, beside an upstream in another case",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    then: &[
                        "config branch.Feat.remote origin",
                        "config branch.Feat.merge refs/heads/Feat",
                    ],
                    folds: Some("Feat"),
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, in another case beside a leftover upstream",
                    fork: None,
                    branches: &[("Feat", "remote=origin merge=refs/heads/Feat")],
                    then: &[
                        "config branch.feat.remote origin",
                        "config branch.feat.merge refs/heads/feat",
                    ],
                    folds: Some("feat"),
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "GitLab, feat is another name for main",
                    host: "gitlab.com",
                    fork: None,
                    then: &["symbolic-ref refs/heads/feat refs/heads/main"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "upstream's own, feat is another name for main",
                    then: &["symbolic-ref refs/heads/feat refs/heads/main"],
                    lands: Some("base/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "feat is another name for a missing branch",
                    then: &["symbolic-ref refs/heads/feat refs/heads/gone"],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "alice/feat is another name for a missing branch",
                    then: &["symbolic-ref refs/heads/alice/feat refs/heads/gone"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "upstream's own, feat is another name for a missing branch",
                    then: &["symbolic-ref refs/heads/feat refs/heads/gone"],
                    lands: Some("base/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "the user's own in another case, beside a leftover push remote",
                    branches: &[("Alice/feat", "remote=origin merge=refs/heads/Alice/feat")],
                    then: &["config branch.alice/feat.pushRemote origin"],
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "the user's own in another case, beside a leftover setting",
                    branches: &[("Alice/feat", "remote=origin merge=refs/heads/Alice/feat")],
                    then: &["config branch.alice/feat.rebase true"],
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "the user's own in another case, packed, beside a leftover setting",
                    branches: &[("Alice/feat", "remote=origin merge=refs/heads/Alice/feat")],
                    then: &["config branch.alice/feat.rebase true", "pack-refs --all"],
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "a mirror of the fork on another public forge",
                    branches: &[("feat", "remote=mirror merge=refs/heads/feat")],
                    then: &["remote add mirror ssh://git@gitlab.com/alice/repo.git"],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "from the fork's main, whose remote pushes to itself",
                    branches: &[("feat", "remote=alice merge=refs/heads/main")],
                    then: &[
                        "remote add alice ALICE",
                        "remote set-url --push alice git@github.com-work:alice/repo.git",
                    ],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "same repository, HEAD in another case than the branch and its config",
                    fork: None,
                    branches: &[("Feat", "remote=origin merge=refs/heads/Feat")],
                    then: &["switch -q feat"],
                    folds: Some("feat"),
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, a dotted branch's config beside another case",
                    fork: None,
                    branches: &[("Feat", "remote=origin merge=refs/heads/Feat")],
                    then: &["config branch.feat.2.remote origin"],
                    folds: Some("feat"),
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "open on alice's, beside gh's",
                    branches: &[("feat", OLD_URL), ("alice/feat", "")],
                    then: &["switch -q alice/feat"],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "somebody pushed alice/feat",
                    branches: &[("alice/feat", "remote=origin merge=refs/heads/alice/feat")],
                    then: &["switch -q alice/feat"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "alice's, tracking origin's feat",
                    branches: &[("alice/feat", "remote=origin merge=refs/heads/feat")],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "alice's, tracking origin's main",
                    branches: &[("alice/feat", "remote=origin merge=refs/heads/main")],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "through upstream, alice's tracking origin's main",
                    fork: Some("alice"),
                    branches: &[("alice/feat", "remote=origin merge=refs/heads/main")],
                    lands: None,
                    ..UPSTREAM
                },
                State {
                    row: "through upstream, alice's tracking origin's main by URL",
                    fork: Some("alice"),
                    branches: &[(
                        "alice/feat",
                        "remote=ssh://git@github.com/me/repo.git merge=refs/heads/main",
                    )],
                    lands: None,
                    ..UPSTREAM
                },
                State {
                    row: "through upstream, alice's tracking upstream's main",
                    fork: Some("alice"),
                    branches: &[("alice/feat", "remote=upstream merge=refs/heads/main")],
                    lands: None,
                    ..UPSTREAM
                },
                State {
                    row: "open on alice's tracking origin's main, beside gh's",
                    branches: &[
                        ("feat", OLD_URL),
                        ("alice/feat", "remote=origin merge=refs/heads/main"),
                    ],
                    then: &["switch -q alice/feat"],
                    only_here: true,
                    ..GITHUB
                },
                State {
                    row: "alice's, tracking a third remote's main",
                    branches: &[("alice/feat", "remote=third merge=refs/heads/main")],
                    then: &["remote add third ssh://git@github.com/carol/repo.git"],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "upstream's own, beside the user's and a base/feat tracking origin's",
                    branches: &[
                        ("feat", "remote=origin merge=refs/heads/feat"),
                        ("base/feat", "remote=origin merge=refs/heads/feat"),
                    ],
                    lands: None,
                    ..UPSTREAM
                },
                State {
                    row: "a branch named alice",
                    branches: &[("alice", "")],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "a branch named Alice where the disk folds case",
                    branches: &[("Alice", "")],
                    then: &["config core.ignorecase false"],
                    folds: Some("alice"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "the user's own, listed as the PR's under a folder named Alice",
                    fork: Some("Alice"),
                    branches: &[
                        ("Alice/x", ""),
                        ("alice/feat", "remote=origin merge=refs/heads/alice/feat"),
                    ],
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "alice's by its config, listed under a folder named Alice",
                    fork: Some("Alice"),
                    branches: &[("Alice/x", ""), ("alice/feat", OLD_URL)],
                    folds: Some("alice/feat"),
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "the user's own, packed under the listed spelling",
                    fork: Some("Alice"),
                    branches: &[
                        ("Alice/x", ""),
                        ("alice/feat", "remote=origin merge=refs/heads/alice/feat"),
                    ],
                    then: &["pack-refs --all"],
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "open on alice's in another case, beside gh's",
                    branches: &[("feat", OLD_URL), ("alice/Feat", "")],
                    then: &["switch -q alice/Feat"],
                    folds: Some("alice/feat"),
                    lands: Some("alice/Feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, HEAD unborn on another case",
                    fork: None,
                    branches: &[("Other", "")],
                    then: &["symbolic-ref HEAD refs/heads/Feat"],
                    folds: Some("other"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "a packed twin of the new branch",
                    branches: &[("Alice/feat", "")],
                    then: &["pack-refs --all"],
                    folds: Some("alice/feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "GitLab, a packed twin of the new branch",
                    host: "gitlab.com",
                    fork: None,
                    branches: &[("Feat", "")],
                    then: &["pack-refs --all"],
                    folds: Some("feat"),
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "a branch named Alice in a reftable",
                    branches: &[("Alice", "")],
                    then: &["config core.ignorecase true", MIGRATE],
                    lands: prefixed,
                    ..GITHUB
                },
                State {
                    row: "same repository, beside a stray base/feat",
                    fork: None,
                    branches: &[("base/feat", "")],
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    ..GITHUB
                },
                State {
                    row: "own fork, nothing here",
                    fork: Some("me"),
                    ..UPSTREAM
                },
                State {
                    row: "own fork's main, tracking upstream's",
                    head: "main",
                    fork: Some("me"),
                    then: &[
                        "config branch.main.remote upstream",
                        "config remote.pushDefault origin",
                    ],
                    lands: Some("main"),
                    ..UPSTREAM
                },
                State {
                    row: "own fork after a rename",
                    fork: Some("me"),
                    repo: Some("renamed"),
                    origin_now: "me/renamed",
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    ..UPSTREAM
                },
                State {
                    row: "another repository of the user's",
                    fork: Some("me"),
                    repo: Some("other"),
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    lands: Some("me/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "the user's own fork, gone",
                    fork: Some("me"),
                    repo: None,
                    lands: Some("me/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own, nothing here",
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own, beside the user's",
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    lands: Some("base/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own, beside an unpushed one under a push default",
                    branches: &[("feat", "")],
                    then: &["config remote.pushDefault upstream"],
                    lands: Some("base/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own, beside one from upstream/main, pushed over ssh",
                    branches: &[("feat", "remote=upstream merge=refs/heads/main")],
                    then: &["remote set-url --push upstream git@github.com:base/repo.git"],
                    lands: Some("base/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own, beside one whose remote pushes to upstream",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &["remote set-url --push origin git@github.com:base/repo.git"],
                    lands: Some("base/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own, by its PR ref",
                    branches: &[("feat", "remote=upstream merge=refs/pull/7/head")],
                    ..UPSTREAM
                },
                State {
                    row: "GitLab, same repository",
                    host: "gitlab.com",
                    fork: None,
                    ..GITHUB
                },
                State {
                    row: "GitLab, beside another repository's",
                    host: "gitlab.com",
                    fork: None,
                    branches: &[("feat", OLD_URL)],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "Bitbucket, same repository",
                    host: "bitbucket.org",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, that the user pushes elsewhere",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    then: &["remote add mine ssh://git@github.com/me/repo.git", "config branch.feat.pushRemote mine"],
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, with that remote for its pushes",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=origin")],
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, with origin's own address for its pushes",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=ssh://git@github.com/base/repo.git")],
                    ..GITHUB
                },
                State {
                    row: "same repository, that the user only pushes elsewhere",
                    fork: None,
                    branches: &[("feat", "")],
                    then: &["remote add mine ssh://git@github.com/me/repo.git", "config branch.feat.pushRemote mine"],
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, beside another remote's",
                    fork: None,
                    branches: &[("feat", "remote=mine merge=refs/heads/feat")],
                    then: &["remote add mine ssh://git@github.com/me/repo.git"],
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, beside another remote's and a base/feat pushed there",
                    fork: None,
                    branches: &[
                        ("feat", "remote=mine merge=refs/heads/feat"),
                        ("base/feat", "remote=origin merge=refs/heads/feat pushRemote=mine"),
                    ],
                    then: &["remote add mine ssh://git@github.com/me/repo.git"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "same repository, never pushed",
                    fork: None,
                    branches: &[("feat", "")],
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, under a push default elsewhere",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    then: &["remote add mine ssh://git@github.com/me/repo.git", "config remote.pushDefault mine"],
                    ..GITHUB
                },
                State {
                    row: "same repository, nothing here, no pushes to origin",
                    fork: None,
                    then: &["remote set-url --push origin DISABLED"],
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, whose origin pushes elsewhere",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    then: &["remote set-url --push origin ssh://git@github.com/me/repo.git"],
                    ..GITHUB
                },
                State {
                    row: "own fork, tracked, that the user pushes to upstream",
                    fork: Some("me"),
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=upstream")],
                    lands: Some("me/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "own fork, tracked, with that remote for its pushes",
                    fork: Some("me"),
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=origin")],
                    ..UPSTREAM
                },
                State {
                    row: "own fork, tracked, with origin's own address for its pushes",
                    fork: Some("me"),
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=ssh://git@github.com/me/repo.git")],
                    ..UPSTREAM
                },
                State {
                    row: "own fork, that the user only pushes to upstream",
                    fork: Some("me"),
                    branches: &[("feat", "pushRemote=upstream")],
                    lands: Some("me/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "own fork, nothing here, no pushes to origin",
                    fork: Some("me"),
                    then: &["remote set-url --push origin DISABLED"],
                    ..UPSTREAM
                },
                State {
                    row: "own fork, tracked, no pushes to origin",
                    fork: Some("me"),
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    then: &["remote set-url --push origin DISABLED"],
                    ..UPSTREAM
                },
                State {
                    row: "alice's, tracking the fork, that the user pushes to origin",
                    branches: &[("alice/feat", OLD_URL)],
                    then: &["config branch.alice/feat.pushRemote origin"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "me/feat that the user pushes to upstream",
                    fork: Some("me"),
                    branches: &[("me/feat", "remote=origin merge=refs/heads/feat pushRemote=upstream")],
                    only_here: true,
                    ..UPSTREAM
                },
                State {
                    row: "me/feat that the user pushes to upstream, beside upstream's feat",
                    fork: Some("me"),
                    branches: &[("feat", "remote=upstream merge=refs/heads/feat"), ("me/feat", "remote=origin merge=refs/heads/feat pushRemote=upstream")],
                    lands: None,
                    ..UPSTREAM
                },
                State {
                    row: "upstream's own base/feat that the user pushes to origin",
                    branches: &[("base/feat", "remote=upstream merge=refs/heads/feat pushRemote=origin")],
                    ..UPSTREAM
                },
                State {
                    row: "alice's at the fork's old address, with it for its pushes",
                    branches: &[("alice/feat", "remote=ssh://git@github.com/alice/before.git merge=refs/heads/feat pushRemote=ssh://git@github.com/alice/before.git")],
                    lands: Some("alice/feat"),
                    ..GITHUB
                },
                State {
                    row: "alice's by this PR's ref, with that remote for its pushes",
                    branches: &[("alice/feat", "remote=origin merge=refs/pull/7/head pushRemote=origin")],
                    lands: Some("alice/feat"),
                    ..GITHUB
                },
                State {
                    row: "a leftover push remote of alice/feat",
                    then: &["config branch.alice/feat.pushRemote origin"],
                    lands: Some("alice/feat"),
                    ..GITHUB
                },
                State {
                    row: "pushed to a remote that fetches by an ssh alias and pushes to another forge",
                    branches: &[("feat", "remote=origin merge=refs/heads/main")],
                    then: &["remote add lab git@work:alice/repo", "remote set-url --push lab https://gitlab.com/alice/repo", "config branch.feat.pushRemote lab"],
                    lands: Some("alice/feat"),
                    ..GITHUB
                },
                State {
                    row: "tracked through a remote that pushes to another forge",
                    branches: &[("feat", "remote=lab merge=refs/heads/feat")],
                    then: &["remote add lab git@work:alice/repo", "remote set-url --push lab https://gitlab.com/alice/repo"],
                    lands: Some("alice/feat"),
                    ..GITHUB
                },
                State {
                    row: "from the main of a remote that pushes to another forge",
                    branches: &[("feat", "remote=lab merge=refs/heads/main")],
                    then: &["remote add lab ssh://git@github.com/carol/repo.git", "remote set-url --push lab https://gitlab.com/alice/repo"],
                    lands: Some("alice/feat"),
                    ..GITHUB
                },
                State {
                    row: "GitLab, tracked, that the user pushes elsewhere",
                    host: "gitlab.com",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    then: &["remote add mine ssh://git@gitlab.com/me/repo.git", "config branch.feat.pushRemote mine"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "Bitbucket, tracked, that the user pushes elsewhere",
                    host: "bitbucket.org",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat")],
                    then: &["remote add mine ssh://git@bitbucket.org/me/repo.git", "config branch.feat.pushRemote mine"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "same repository, from another remote's main, with it for its pushes",
                    fork: None,
                    branches: &[("feat", "remote=mine merge=refs/heads/main pushRemote=mine")],
                    then: &["remote add mine ssh://git@github.com/me/repo.git"],
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, with another remote alone for its pushes too",
                    fork: None,
                    branches: &[("feat", "remote=mine pushRemote=mine")],
                    then: &["remote add mine ssh://git@github.com/me/repo.git"],
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "GitLab, from another remote's main, with it for its pushes",
                    host: "gitlab.com",
                    fork: None,
                    branches: &[("feat", "remote=mine merge=refs/heads/main pushRemote=mine")],
                    then: &["remote add mine ssh://git@gitlab.com/me/repo.git"],
                    lands: None,
                    ..GITHUB
                },
                State {
                    row: "own fork, from upstream's main, with it for its pushes",
                    fork: Some("me"),
                    branches: &[("feat", "remote=upstream merge=refs/heads/main pushRemote=upstream")],
                    lands: Some("me/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "own fork, from upstream's main",
                    fork: Some("me"),
                    branches: &[("feat", "remote=upstream merge=refs/heads/main")],
                    ..UPSTREAM
                },
                State {
                    row: "own fork, from upstream's main, under a push default to origin",
                    fork: Some("me"),
                    branches: &[("feat", "remote=upstream merge=refs/heads/main")],
                    then: &["config remote.pushDefault origin"],
                    ..UPSTREAM
                },
                State {
                    row: "own fork, by its PR ref, with that remote for its pushes",
                    fork: Some("me"),
                    branches: &[("feat", "remote=upstream merge=refs/pull/7/head pushRemote=upstream")],
                    ..UPSTREAM
                },
                State {
                    row: "same repository, with origin for its pushes, which it forbids",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=origin")],
                    then: &["remote set-url --push origin DISABLED"],
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, with an empty push remote",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=")],
                    ..GITHUB
                },
                State {
                    row: "same repository, tracked, with this repository for its pushes",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat pushRemote=.")],
                    ..GITHUB
                },
                State {
                    row: "alice's, tracking the fork, with an empty push remote",
                    branches: &[("alice/feat", "remote=ALICE merge=refs/heads/feat pushRemote=")],
                    lands: Some("alice/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, a base/feat of an earlier checkout",
                    fork: None,
                    branches: &[("base/feat", "remote=origin merge=refs/heads/feat")],
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, a base/feat of an earlier checkout, beside an unpushed feat",
                    fork: None,
                    branches: &[("feat", ""), ("base/feat", "remote=origin merge=refs/heads/feat")],
                    lands: Some("base/feat"),
                    ..GITHUB
                },
                State {
                    row: "same repository, a base/feat of an earlier checkout, beside a proven feat",
                    fork: None,
                    branches: &[("feat", "remote=origin merge=refs/heads/feat"), ("base/feat", "remote=origin merge=refs/heads/feat")],
                    ..GITHUB
                },
                State {
                    row: "same repository, a base/feat pushed elsewhere",
                    fork: None,
                    branches: &[("base/feat", "remote=origin merge=refs/heads/feat pushRemote=mine")],
                    then: &["remote add mine ssh://git@github.com/me/repo.git"],
                    ..GITHUB
                },
                State {
                    row: "own fork, a me/feat of an earlier checkout",
                    fork: Some("me"),
                    branches: &[("me/feat", "remote=origin merge=refs/heads/feat")],
                    lands: Some("me/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "own fork, a me/feat of an earlier checkout, beside an unpushed feat",
                    fork: Some("me"),
                    branches: &[("feat", ""), ("me/feat", "remote=origin merge=refs/heads/feat")],
                    lands: Some("me/feat"),
                    ..UPSTREAM
                },
                State {
                    row: "Bitbucket, a fork beside its own URL's branch",
                    host: "bitbucket.org",
                    branches: &[("feat", OLD_URL)],
                    lands: prefixed,
                    ..GITHUB
                },
            ]
        }

        /// The page and the checkout answer alike: the plan names the branch the checkout then
        /// lands on, and calls exactly that one checked out. Each side gets what GitHub says of
        /// the fork the way it does outside of tests: in the page's fields, and from
        /// [`fork_repo`]. A worktree checkout refuses `<owner>/<head>` wherever this one does,
        /// and the plan names it all the same.
        async fn the_plan_names_the_branch_the_checkout_lands_on(part: usize) {
            'states: for s in part_of(part) {
                let row = s.row;
                let fx = forge_fixture("wb-plan").await;
                hosted(&fx, s.host, s.lens).await;
                let alice = address(s.host, "alice");
                for (name, keys) in s.branches {
                    let keys = keys.replace("ALICE", &alice);
                    let keys: Vec<_> = keys
                        .split_whitespace()
                        .map(|pair| pair.split_once('=').unwrap())
                        .collect();
                    branch_with(&fx.clone, name, &keys).await;
                }
                if let Some(name) = s.folds {
                    if !crate::git::branches::tests::is_aliased(&fx.clone, name).await {
                        continue;
                    }
                }
                for command in s.then {
                    if *command == MIGRATE {
                        let argv: Vec<_> = MIGRATE.split(' ').collect();
                        let out = run_git_raw(Some(&fx.clone), &argv, TEST_GIT_HANG_GUARD).await;
                        let out = out.unwrap();
                        // git before 2.46 has no `refs migrate`; 2.46 and 2.47 refuse reflogs.
                        let refusals = ["not a git command", "migrating reflogs is not supported"];
                        if refusals.iter().any(|refusal| out.stderr.contains(refusal)) {
                            eprintln!("note: this git can't migrate reflogs; skipping {row}");
                            continue 'states;
                        }
                        assert_eq!(out.code, 0, "{row}: {}", out.stderr);
                        continue;
                    }
                    let command = command.replace("ALICE", &alice);
                    run(&fx.clone, &command.split(' ').collect::<Vec<_>>()).await;
                }
                let (forge, source_ref) = match s.host {
                    "gitlab.com" => ("GitLab", SourceRef::MergeRequestHead(7)),
                    "bitbucket.org" => ("Bitbucket", SourceRef::Branch(s.head.into())),
                    _ => ("GitHub", SourceRef::PullHead(7)),
                };
                let by_url = s.fork.filter(|_| forge == "Bitbucket");
                let src = PrCheckoutSource {
                    head: s.head.into(),
                    fork: s.fork.is_some(),
                    same_repo: s.fork.is_none(),
                    // Only GitHub's checkout learns the owner of a PR that is no fork's.
                    owner: s
                        .fork
                        .or((forge == "GitHub").then_some("base"))
                        .map(str::to_string),
                    from: match by_url {
                        Some(owner) => FetchFrom::BitbucketUrl(address(s.host, owner)),
                        None => FetchFrom::Remote(base_of(s.lens)),
                    },
                    source_ref,
                };
                let on_github = forge == "GitHub";
                let named = s
                    .repo
                    .map(|repo| format!("{}/{repo}", s.fork.unwrap_or("base")));
                let named = named.filter(|_| on_github);
                let origin_now = on_github.then(|| s.origin_now.to_string());
                let head = if src.fork && on_github {
                    let now = std::future::ready(origin_now.clone());
                    fork_repo(&fx.clone, named.as_deref(), base_of(s.lens), |_| now)
                        .await
                        .unwrap()
                } else {
                    HeadRepo::default()
                };
                let told = PlanHead {
                    head_repository_owner: Some(s.fork.unwrap_or("base").into()),
                    head_repository: named,
                    origin_repository: origin_now,
                    ..page(&src)
                };
                let open = on_branch(&fx.clone).await;
                let before = plan(&fx, s.lens, told.clone()).await.unwrap();
                assert_eq!(before.lands_on.as_deref(), s.lands, "{row}");
                assert_eq!(before.checked_out, s.lands == Some(open.as_str()), "{row}");
                assert_eq!(before.current.as_deref(), Some(open.as_str()), "{row}");
                let by_owner = s.fork.map(|owner| format!("{owner}/{}", s.head));
                // One of the base repository's own names `base/feat` where that is what the
                // checkout refuses, and never the user's `feat`.
                let is_kept = s.branches.iter().any(|(name, _)| *name == "base/feat");
                let refused = is_kept.then(|| "base/feat".to_string());
                let named = s.lands.map(str::to_string).or(refused);
                let named = by_owner.clone().or(named);
                assert_eq!(before.worktree_branch, named, "{row}");
                match worktree_branch(&fx.clone, forge, &src, &head).await {
                    Ok(None) => panic!("{row}: not judged"),
                    Ok(Some(judged)) => {
                        assert!(s.lands.is_some() && !s.only_here, "{row}");
                        let want = by_owner.as_deref().or(s.lands);
                        assert_eq!(Some(judged.name.as_str()), want, "{row}");
                    }
                    Err(e) => {
                        assert!(s.lands.is_none() || s.only_here, "{row}: {e}");
                        assert!(e.to_string().ends_with("Nothing was checked out."), "{row}");
                    }
                }
                let refs = every_ref(&fx.clone).await;
                let main = rev(&fx.clone, "refs/heads/main").await;
                let had = stored_branch_names(&fx.clone).await.unwrap();
                let got = go(&fx, forge, &src, &head).await;
                let Some(lands) = s.lands else {
                    let err = got.unwrap_err().to_string();
                    assert!(err.ends_with("Nothing was checked out."), "{row}: {err}");
                    assert_eq!(every_ref(&fx.clone).await, refs, "{row}");
                    assert_eq!(on_branch(&fx.clone).await, open, "{row}");
                    continue;
                };
                landed(&fx, got, lands, row).await;
                if lands != "main" {
                    assert_eq!(rev(&fx.clone, "refs/heads/main").await, main, "{row}");
                }
                let is_landed = |name: &str| match s.folds {
                    Some(_) => eq_ignoring_case(name, lands),
                    None => name == lands,
                };
                for name in stored_branch_names(&fx.clone).await.unwrap() {
                    assert!(
                        had.contains(&name) || is_landed(&name),
                        "{row}: made {name}"
                    );
                }
                for (name, _) in s.branches.iter().filter(|(name, _)| !is_landed(name)) {
                    let kept = rev(&fx.clone, &qualified_head_ref(name).unwrap()).await;
                    assert_eq!(
                        kept,
                        rev(&fx.clone, "refs/heads/main").await,
                        "{row}: {name}"
                    );
                }
                let after = plan(&fx, s.lens, told).await.unwrap();
                assert_eq!(after.lands_on.as_deref(), Some(lands), "{row}");
                assert!(after.checked_out, "{row}");
                assert!(after.current_is_named_like_it, "{row}");
                // A second press, from there and from where the user was, finds the same branch
                // by what the first one left.
                let refs = every_ref(&fx.clone).await;
                for from in [lands, open.as_str()] {
                    run(&fx.clone, &["switch", "-q", from]).await;
                    let got = go(&fx, forge, &src, &head).await;
                    landed(&fx, got, lands, &format!("{row}, again from {from}")).await;
                    assert_eq!(every_ref(&fx.clone).await, refs, "{row}, from {from}");
                }
                let judged = worktree_branch(&fx.clone, forge, &src, &head).await;
                assert_eq!(judged.is_err(), s.only_here, "{row}: {judged:?}");
            }
        }

        /// One test for each part of [`states`], since they take minutes one after another.
        macro_rules! parts {
            ($($name:ident: $part:literal),* $(,)?) => {
                const PARTS: &[usize] = &[$($part),*];
                $(
                    #[tokio::test]
                    async fn $name() {
                        the_plan_names_the_branch_the_checkout_lands_on($part).await;
                    }
                )*
            };
        }
        parts! {
            the_plan_names_the_branch_the_checkout_lands_on_0: 0,
            the_plan_names_the_branch_the_checkout_lands_on_1: 1,
            the_plan_names_the_branch_the_checkout_lands_on_2: 2,
            the_plan_names_the_branch_the_checkout_lands_on_3: 3,
            the_plan_names_the_branch_the_checkout_lands_on_4: 4,
            the_plan_names_the_branch_the_checkout_lands_on_5: 5,
            the_plan_names_the_branch_the_checkout_lands_on_6: 6,
            the_plan_names_the_branch_the_checkout_lands_on_7: 7,
        }

        fn part_of(part: usize) -> impl Iterator<Item = State> {
            states().into_iter().skip(part).step_by(PARTS.len())
        }

        /// The parts that have a test hold every state once, and no two states share a name.
        #[test]
        fn every_state_is_in_one_part() {
            let mut all: Vec<_> = states().iter().map(|s| s.row).collect();
            let parts = PARTS.iter().flat_map(|part| part_of(*part));
            let mut run: Vec<_> = parts.map(|s| s.row).collect();
            all.sort_unstable();
            run.sort_unstable();
            assert_eq!(run, all);
            let count = all.len();
            all.dedup();
            assert_eq!(all.len(), count, "two states of one name");
        }

        fn base_of(lens: Option<&str>) -> &'static str {
            crate::github::lens_remote(lens).unwrap()
        }

        /// Without the fork's owner the page can't know the branch, whatever the bare name
        /// tracks; a branch named like the head is still told apart from any other.
        #[tokio::test]
        async fn a_fork_with_no_known_owner_has_no_landing_branch() {
            for (host, owner) in [
                ("github.com", None),
                ("github.com", Some("  ")),
                ("gitlab.com", Some("alice")),
                ("bitbucket.org", None),
            ] {
                let fx = forge_fixture("wb-plan-ghost").await;
                hosted(&fx, host, None).await;
                branch_with(&fx.clone, "feat", &tracks("origin", "refs/pull/7/head")).await;
                run(&fx.clone, &["switch", "-q", "feat"]).await;
                let head = PlanHead {
                    head_repository_owner: owner.map(str::to_string),
                    ..page(&gh("feat", true, false, None))
                };
                let want = PrCheckoutPlan {
                    current: Some("feat".into()),
                    lands_on: None,
                    checked_out: false,
                    current_is_named_like_it: true,
                    worktree_branch: None,
                };
                assert_eq!(plan(&fx, None, head.clone()).await.unwrap(), want, "{host}");
                run(&fx.clone, &["switch", "-q", "--detach"]).await;
                let want = PrCheckoutPlan {
                    current: None,
                    current_is_named_like_it: false,
                    ..want
                };
                assert_eq!(plan(&fx, None, head).await.unwrap(), want, "{host}");
            }
        }

        /// Bitbucket sends a deleted fork's PR as the same repository's, and only without an
        /// owner. GitLab names no owner for any head, so its bare name stands without one.
        #[tokio::test]
        async fn a_head_in_the_same_repository_needs_an_owner_but_on_gitlab() {
            for (host, owner, named) in [
                ("bitbucket.org", None, false),
                ("bitbucket.org", Some(" "), false),
                ("bitbucket.org", Some("base"), true),
                ("github.com", None, false),
                ("github.com", Some("base"), true),
                ("gitlab.com", None, true),
            ] {
                let fx = forge_fixture("wb-plan-no-owner").await;
                hosted(&fx, host, None).await;
                branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
                run(&fx.clone, &["switch", "-q", "feat"]).await;
                let head = PlanHead {
                    head_repository_owner: owner.map(str::to_string),
                    ..page(&gh("feat", false, true, None))
                };
                let feat = named.then(|| "feat".to_string());
                let want = PrCheckoutPlan {
                    current: Some("feat".into()),
                    lands_on: feat.clone(),
                    checked_out: named,
                    current_is_named_like_it: true,
                    worktree_branch: feat,
                };
                let got = plan(&fx, None, head).await.unwrap();
                assert_eq!(got, want, "{host} {owner:?}");
            }
        }

        /// The worktree's branch is the worktree checkout's own answer, which can differ from
        /// the plain one; a reserved name lands nowhere.
        #[tokio::test]
        async fn the_plan_names_the_worktree_checkouts_branch() {
            let fx = forge_fixture("wb-plan-wt").await;
            hosted(&fx, "github.com", None).await;
            let old = address("github.com", "alice");
            branch_with(&fx.clone, "feat", &tracks(&old, "refs/heads/feat")).await;
            let got = plan(&fx, None, page(&alices())).await.unwrap();
            assert_eq!(got.lands_on.as_deref(), Some("feat"));
            assert_eq!(got.worktree_branch.as_deref(), Some("alice/feat"));
            let reserved = gh("session/x", true, false, Some("gd"));
            let got = plan(&fx, None, page(&reserved)).await.unwrap();
            assert_eq!((got.lands_on, got.worktree_branch), (None, None));

            // Both names are upstream's own PR's: the open one stays for the plain checkout,
            // but a worktree can't take the branch that is open here.
            let fx = forge_fixture("wb-plan-wt-both").await;
            hosted(&fx, "github.com", Some("upstream")).await;
            for name in ["feat", "base/feat"] {
                branch_with(&fx.clone, name, &tracks("upstream", "refs/heads/feat")).await;
            }
            run(&fx.clone, &["switch", "-q", "base/feat"]).await;
            let src = upstream_pr(false, Some("base"));
            let got = plan(&fx, Some("upstream"), page(&src)).await.unwrap();
            assert!(got.checked_out);
            assert_eq!(got.worktree_branch.as_deref(), Some("feat"));
            let path = beside(&fx, "wt");
            wt(&fx, "GitHub", &src, &path, None).await.unwrap();
            assert_eq!(on_branch(&path).await, "feat");
        }

        /// The user's own fork is `origin` by its address, which git pushes to whatever GitHub
        /// calls that repository now, or by the name the page has for `origin`.
        #[tokio::test]
        async fn the_plan_knows_the_users_own_fork_after_a_rename() {
            for (origin, now, lands) in [
                ("me", None, "feat"),
                ("before", Some("Me/repo"), "feat"),
                ("before", None, "me/feat"),
                ("before", Some("before/repo"), "me/feat"),
                ("me", Some("after/repo"), "feat"),
            ] {
                let fx = forge_fixture("wb-plan-own").await;
                hosted(&fx, "github.com", Some("upstream")).await;
                let url = address("github.com", origin);
                run(&fx.clone, &["remote", "set-url", "origin", &url]).await;
                let head = PlanHead {
                    origin_repository: now.map(str::to_string),
                    ..page(&upstream_pr(true, Some("me")))
                };
                let got = plan(&fx, Some("upstream"), head).await.unwrap();
                assert_eq!(got.lands_on.as_deref(), Some(lands), "{origin} {now:?}");
            }
        }

        #[tokio::test]
        async fn a_plan_that_cant_read_the_repository_is_an_error() {
            for (row, file, text) in [
                ("the branches", ".git/packed-refs", "no ref line\n"),
                ("the settings", ".git/config", "[\n"),
            ] {
                let fx = forge_fixture("wb-plan-broken").await;
                hosted(&fx, "github.com", None).await;
                std::fs::write(std::path::Path::new(&fx.clone).join(file), text).unwrap();
                let got = plan(&fx, None, page(&alices())).await;
                assert!(matches!(got, Err(AppError::Git { .. })), "{row}: {got:?}");
            }
        }

        /// Every file under `dir` with its bytes.
        fn files(dir: &std::path::Path) -> std::collections::BTreeMap<String, Vec<u8>> {
            let mut found = std::collections::BTreeMap::new();
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    found.extend(files(&path));
                } else {
                    let bytes = std::fs::read(&path).unwrap();
                    found.insert(path.to_string_lossy().into_owned(), bytes);
                }
            }
            found
        }

        /// Refs, config, index and working tree come out byte for byte as they were, and only
        /// git commands that read them ran.
        #[tokio::test]
        async fn a_plan_writes_nothing_and_asks_no_remote() {
            let fx = forge_fixture("wb-plan-quiet").await;
            hosted(&fx, "github.com", Some("upstream")).await;
            branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
            // An index whose stat data git would refresh, given the chance.
            write(&fx.clone, "a.txt", "changed\n");
            write(&fx.clone, "new.txt", "staged\n");
            run(&fx.clone, &["add", "new.txt"]).await;
            write(&fx.clone, "a.txt", "base\n");
            let before = files(std::path::Path::new(&fx.clone));
            let spawned = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
            let log = {
                let spawned = spawned.clone();
                std::sync::Arc::new(move |args: &[&str]| {
                    spawned.lock().unwrap().push(args.join(" "));
                })
            };
            let src = upstream_pr(false, Some("base"));
            let asked = plan(&fx, Some("upstream"), page(&src));
            let got = crate::git::runner::GIT_SPAWN_LOG.scope(log, asked).await;
            assert_eq!(got.unwrap().lands_on.as_deref(), Some("base/feat"));
            let after = files(std::path::Path::new(&fx.clone));
            assert!(after == before, "the plan changed the repository");
            let spawned = spawned.lock().unwrap().clone();
            assert!(!spawned.is_empty());
            let reads = [
                "remote",
                "remote -v",
                "remote get-url ",
                "config -z --list",
                "for-each-ref ",
                "show-ref --verify ",
                "symbolic-ref -q HEAD",
                "symbolic-ref -q refs/heads/feat",
                "symbolic-ref -q refs/heads/base/feat",
            ];
            let others: Vec<_> = spawned
                .iter()
                .filter(|argv| {
                    let read = |r: &&str| argv == r || (r.ends_with(' ') && argv.starts_with(*r));
                    !reads.iter().any(read)
                })
                .collect();
            assert!(others.is_empty(), "{others:?}");
        }

        /// The app's push to a fork leaves `refs/remotes/alice/feat` beside the local
        /// `alice/feat`, and git's short names then say `heads/alice/feat`.
        #[tokio::test]
        async fn a_tracking_ref_of_the_same_short_name_hides_nothing() {
            let fx = forge_fixture("wb-plan-short").await;
            hosted(&fx, "github.com", None).await;
            let alice = address("github.com", "alice");
            run(&fx.clone, &["remote", "add", "alice", &alice]).await;
            let (src, head) = (alices(), fork_at(&alice));
            for round in ["first", "again"] {
                let got = go(&fx, "GitHub", &src, &head).await;
                landed(&fx, got, "alice/feat", round).await;
                assert!(exists(&fx.clone, "refs/remotes/alice/feat").await);
                let short = ["rev-parse", "--abbrev-ref", "HEAD"];
                assert_eq!(run(&fx.clone, &short).await.trim(), "heads/alice/feat");
                let got = plan(&fx, None, page(&src)).await.unwrap();
                let want = PrCheckoutPlan {
                    current: Some("alice/feat".into()),
                    lands_on: Some("alice/feat".into()),
                    checked_out: true,
                    current_is_named_like_it: true,
                    worktree_branch: Some("alice/feat".into()),
                };
                assert_eq!(got, want, "{round}");
            }
            assert_eq!(heads(&fx.clone).await.lines().count(), 2);
        }

        /// Git is asked what it makes of an address with a login, and no command line and no
        /// error shows it.
        #[tokio::test]
        async fn an_address_with_a_password_goes_into_no_command() {
            let fx = forge_fixture("wb-secret").await;
            let address = "https://u:secret@h.invalid/alice/repo";
            let keys = [("remote", address), ("pushRemote", address)];
            branch_with(&fx.clone, "feat", &keys).await;
            set(&fx.clone, "remote.pushDefault", "https://token@h.invalid/r").await;
            for broken in [false, true] {
                if broken {
                    // The config still lists, and `git remote -v` fails.
                    set(&fx.clone, "remote.origin.prune", "maybe").await;
                }
                let ran = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
                let into = ran.clone();
                let log = std::sync::Arc::new(move |args: &[&str]| {
                    into.lock().unwrap().push(args.join(" "));
                });
                let read = Tracking::read(&fx.clone, &["feat"]);
                let got = crate::git::runner::GIT_SPAWN_LOG.scope(log, read).await;
                let ran = ran.lock().unwrap().join("\n");
                assert!(ran.contains(" remote -v"), "premise: git was asked");
                for secret in ["secret", "token"] {
                    assert!(!ran.contains(secret), "a command line shows a login");
                }
                match got {
                    Ok(t) => assert!(!broken && t.addresses.len() == 2, "{broken}"),
                    Err(e) => {
                        let error = e.to_string();
                        assert!(broken && error.contains("remote.origin.prune"), "{broken}");
                        assert!(!error.contains("secret") && !error.contains("token@"));
                    }
                }
            }
        }

        /// Both structs speak camelCase to the page.
        #[test]
        fn the_plan_reads_and_answers_as_the_page_expects() {
            let head: PlanHead = serde_json::from_value(serde_json::json!({
                "headRefName": "feat",
                "crossRepository": true,
                "headRepositoryOwner": "alice",
                "headRepository": "alice/fork",
                "originRepository": "me/repo",
            }))
            .unwrap();
            assert_eq!(head.head_ref_name, "feat");
            assert_eq!(head.head_repository.as_deref(), Some("alice/fork"));
            assert_eq!(head.cross_repository, Some(true));
            assert_eq!(head.head_repository_owner.as_deref(), Some("alice"));
            assert_eq!(head.origin_repository.as_deref(), Some("me/repo"));
            let plan = PrCheckoutPlan {
                current: None,
                lands_on: Some("a".into()),
                checked_out: false,
                current_is_named_like_it: true,
                worktree_branch: Some("b".into()),
            };
            assert_eq!(
                serde_json::to_value(plan).unwrap(),
                serde_json::json!({
                    "current": null,
                    "landsOn": "a",
                    "checkedOut": false,
                    "currentIsNamedLikeIt": true,
                    "worktreeBranch": "b",
                })
            );
        }

        /// A checkout leaves the user where they are on `<owner>/<head>` wherever it may use
        /// that branch, and nowhere else.
        #[tokio::test]
        async fn an_open_prefixed_branch_wins_only_when_it_may_be_used() {
            let pushed = tracks("origin", "refs/heads/alice/feat");
            for (row, keys, lands) in [
                ("unknown", &[][..], "alice/feat"),
                ("somebody pushed it", &pushed[..], "feat"),
            ] {
                let fx = forge_fixture("wb-stay").await;
                branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
                branch_with(&fx.clone, "alice/feat", keys).await;
                run(&fx.clone, &["switch", "-q", "alice/feat"]).await;
                let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
                landed(&fx, got, lands, row).await;
            }

            // Upstream's own PR stays only on a branch proven its own.
            let own = tracks("upstream", "refs/heads/feat");
            for (row, keys, lands) in [("proven", &own[..], "base/feat"), ("not", &[][..], "feat")]
            {
                let fx = fork_clone("wb-stay-up").await;
                branch_with(&fx.clone, "feat", &own).await;
                branch_with(&fx.clone, "base/feat", keys).await;
                run(&fx.clone, &["switch", "-q", "base/feat"]).await;
                let src = upstream_pr(false, Some("base"));
                let got = go(&fx, "GitHub", &src, &HeadRepo::default()).await;
                landed(&fx, got, lands, row).await;
            }

            // The user's own fork's head is on origin: their `me/feat` proves nothing.
            let fx = fork_clone("wb-stay-mine").await;
            branch_with(&fx.clone, "me/feat", &[]).await;
            run(&fx.clone, &["switch", "-q", "me/feat"]).await;
            let got = go(
                &fx,
                "GitHub",
                &upstream_pr(true, Some("me")),
                &own_fork(&fx),
            )
            .await;
            landed(&fx, got, "feat", "the user's own fork").await;
        }

        /// A branch with no commits yet is taken, and its staged files never end up on the
        /// PR's commit under its name.
        #[tokio::test]
        async fn an_unborn_branch_is_not_a_free_name() {
            let own_url = |fx: &Fx| fork_at(&fx.fork);
            for (row, name, lands) in [
                ("a fork's", "feat", Some("alice/feat")),
                ("upstream's own", "feat", Some("base/feat")),
                ("same repository", "feat", None),
                ("the prefixed name", "alice/feat", None),
            ] {
                let up = row == "upstream's own";
                let fx = if up {
                    fork_clone("wb-unborn").await
                } else {
                    forge_fixture("wb-unborn").await
                };
                run(&fx.clone, &["switch", "-q", "--orphan", name]).await;
                write(&fx.clone, "mine.txt", "mine\n");
                run(&fx.clone, &["add", "mine.txt"]).await;
                let (src, head) = match row {
                    "upstream's own" => (upstream_pr(false, Some("base")), HeadRepo::default()),
                    "same repository" => {
                        (gh("feat", false, true, Some("base")), HeadRepo::default())
                    }
                    _ => (alices(), own_url(&fx)),
                };
                let got = go(&fx, "GitHub", &src, &head).await;
                if let Some(lands) = lands {
                    landed(&fx, got, lands, row).await;
                } else {
                    assert_eq!(
                        got.unwrap_err().to_string(),
                        format!("invalid argument: Your branch {name} has no commits yet, so it isn't this pull request's branch. Rename yours, then check out again. Nothing was checked out."),
                        "{row}"
                    );
                    assert_eq!(on_branch(&fx.clone).await, name, "{row}");
                }
                assert!(
                    !exists(&fx.clone, &qualified_head_ref(name).unwrap()).await,
                    "{row}"
                );
                let staged = run(&fx.clone, &["status", "--porcelain"]).await;
                assert_eq!(staged.trim(), "A  mine.txt", "{row}");
            }
        }

        /// Where a branch is pushed is read from the push address, and `remote.pushDefault`
        /// says nothing of upstream's own PR.
        #[tokio::test]
        async fn where_a_branch_is_pushed_is_its_push_address() {
            let (own, other, unknown) = (Whose::ThisPrs, Whose::Anothers, Whose::Unknown);
            let up = || upstream_pr(false, Some("base"));
            let mine = || upstream_pr(true, Some("me"));
            // (row, the PR, its fork's repository, config, verdict); FORK and FORGE are paths.
            type Row = (
                &'static str,
                PrCheckoutSource,
                bool,
                &'static [(&'static str, &'static str)],
                Whose,
            );
            let rows: Vec<Row> = vec![
                (
                    "a push default naming upstream",
                    up(),
                    false,
                    &[("remote.pushDefault", "upstream")],
                    unknown,
                ),
                (
                    "its own push remote",
                    up(),
                    false,
                    &[("branch.feat.pushRemote", "upstream")],
                    own,
                ),
                (
                    "upstream pushes to the fork",
                    up(),
                    false,
                    &[
                        ("branch.feat.pushRemote", "upstream"),
                        ("remote.upstream.pushurl", "FORK"),
                    ],
                    other,
                ),
                (
                    "origin pushes to upstream",
                    up(),
                    false,
                    &[
                        ("branch.feat.pushRemote", "origin"),
                        ("remote.origin.pushurl", "FORGE"),
                    ],
                    own,
                ),
                (
                    "origin, the user's fork",
                    mine(),
                    true,
                    &[("remote.pushDefault", "origin")],
                    own,
                ),
                (
                    "origin with its own address again",
                    mine(),
                    true,
                    &[
                        ("remote.pushDefault", "origin"),
                        ("remote.origin.pushurl", "FORK"),
                    ],
                    own,
                ),
                (
                    "its own remote's push address",
                    up(),
                    false,
                    &[
                        ("branch.feat.remote", "origin"),
                        ("branch.feat.merge", "refs/heads/main"),
                        ("remote.origin.pushurl", "FORGE"),
                    ],
                    unknown,
                ),
                (
                    "started from the user's fork, whose push address is its own again",
                    mine(),
                    true,
                    &[
                        ("branch.feat.remote", "origin"),
                        ("branch.feat.merge", "refs/heads/main"),
                        ("remote.origin.pushurl", "FORK"),
                    ],
                    unknown,
                ),
                (
                    "upstream, which pushes to the user's fork",
                    mine(),
                    true,
                    &[
                        ("branch.feat.remote", "upstream"),
                        ("branch.feat.merge", "refs/heads/main"),
                        ("remote.upstream.pushurl", "FORK"),
                    ],
                    own,
                ),
                (
                    "its own remote's push address, under a push default",
                    up(),
                    false,
                    &[
                        ("branch.feat.remote", "origin"),
                        ("branch.feat.merge", "refs/heads/main"),
                        ("remote.origin.pushurl", "FORGE"),
                        ("remote.pushDefault", "upstream"),
                    ],
                    unknown,
                ),
                (
                    "a push address of a remote it doesn't name",
                    up(),
                    false,
                    &[("remote.origin.pushurl", "FORGE")],
                    unknown,
                ),
                (
                    "started from the user's fork, which has none",
                    mine(),
                    true,
                    &[
                        ("branch.feat.remote", "origin"),
                        ("branch.feat.merge", "refs/heads/main"),
                    ],
                    unknown,
                ),
                (
                    "origin pushes elsewhere",
                    mine(),
                    true,
                    &[
                        ("remote.pushDefault", "origin"),
                        ("remote.origin.pushurl", "FORGE"),
                    ],
                    unknown,
                ),
            ];
            for (row, src, is_origin, config, want) in rows {
                let fx = fork_clone("wb-pushurl").await;
                branch_with(&fx.clone, "feat", &[]).await;
                for (key, value) in config {
                    let value = value.replace("FORK", &fx.fork).replace("FORGE", &fx.forge);
                    set(&fx.clone, key, &value).await;
                }
                // Known by a name from after a rename, so only `origin` itself can match.
                let head = HeadRepo {
                    origin: is_origin.then(|| fx.fork.clone()),
                    ..fork_at("https://renamed.invalid/me/repo")
                };
                let wanted = Wanted {
                    repo_path: &fx.clone,
                    noun: "pull request",
                    src: &src,
                    head: &head,
                };
                let t = Tracking::read(&fx.clone, &["feat"]).await.unwrap();
                assert_eq!(wanted.whose(&t, "feat"), want, "{row}");
            }
        }

        /// A push git redirects by `pushInsteadOf` goes where git sends it; one that only
        /// moves a push to ssh changes no verdict.
        #[tokio::test]
        async fn a_redirected_push_counts_where_it_lands() {
            let base = "https://github.com/base/repo";
            let alice = "https://github.com/alice/repo";
            let to_fork = ("url.https://github.com/alice/repo.pushInsteadOf", base);
            let over_ssh = ("url.git@github.com:.pushInsteadOf", "https://github.com/");
            let up = || upstream_pr(false, Some("base"));
            let from_main = |remote| [("remote", remote), ("merge", "refs/heads/main")];
            let pushes = [("pushRemote", "origin")];
            for (row, src, keys, rewrite, want) in [
                (
                    "origin pushes to the fork",
                    alices(),
                    &pushes[..],
                    Some(to_fork),
                    Whose::ThisPrs,
                ),
                (
                    "its own remote pushes to the fork",
                    alices(),
                    &from_main("origin"),
                    Some(to_fork),
                    Whose::ThisPrs,
                ),
                ("no rewrite", alices(), &pushes, None, Whose::Anothers),
                (
                    "upstream's own, over ssh",
                    up(),
                    &from_main("upstream"),
                    Some(over_ssh),
                    Whose::Unknown,
                ),
                (
                    "from the fork's main, over ssh",
                    alices(),
                    &from_main("alice"),
                    Some(over_ssh),
                    Whose::Unknown,
                ),
            ] {
                let fx = forge_fixture("wb-rewrite").await;
                run(&fx.clone, &["remote", "set-url", "origin", base]).await;
                run(&fx.clone, &["remote", "add", "upstream", base]).await;
                run(&fx.clone, &["remote", "add", "alice", alice]).await;
                branch_with(&fx.clone, "feat", keys).await;
                if let Some((key, value)) = rewrite {
                    set(&fx.clone, key, value).await;
                }
                let head = fork_at(alice);
                let wanted = Wanted {
                    repo_path: &fx.clone,
                    noun: "pull request",
                    src: &src,
                    head: &head,
                };
                let t = Tracking::read(&fx.clone, &["feat"]).await.unwrap();
                assert_eq!(wanted.whose(&t, "feat"), want, "{row}");
            }
        }

        /// An address in a branch's config is the one git makes of it, by `insteadOf` for its
        /// upstream and by `pushInsteadOf` for its pushes, and stays an address: no remote has
        /// its name, and one the user gave the listing's own name keeps its own.
        #[tokio::test]
        async fn an_address_in_a_branchs_config_counts_as_git_uses_it() {
            const ALICE: &str = "https://github.com/alice/repo";
            const TO_BASE: &str = "https://github.com/base/repo";
            const WITH_PASSWORD: &str = "https://u:secret@github.com/alice/repo";
            const UNLISTED: &str = "https://github.com/alice/repo\t";
            let from_alice = [("remote", ALICE), ("merge", "refs/heads/feat")];
            let from_main = [("remote", ALICE), ("merge", "refs/heads/main")];
            let secret = [("remote", WITH_PASSWORD), ("merge", "refs/heads/feat")];
            let to = |place: &str, what: &str| (format!("url.{place}.{what}"), ALICE.to_string());
            let (own, other, unknown) = (Whose::ThisPrs, Whose::Anothers, Whose::Unknown);
            for (row, keys, rewrites, want) in [
                ("as written", &from_alice[..], vec![], own),
                (
                    "another repository's",
                    &from_alice,
                    vec![to(TO_BASE, "insteadOf")],
                    other,
                ),
                (
                    "the same over ssh",
                    &from_alice,
                    vec![to("git@github.com:alice/repo", "insteadOf")],
                    own,
                ),
                (
                    "pushed to the base repository",
                    &from_alice,
                    vec![to(TO_BASE, "pushInsteadOf")],
                    other,
                ),
                ("with a password", &secret, vec![], own),
                (
                    "with a password, another repository's",
                    &secret,
                    vec![(
                        format!("url.{TO_BASE}.insteadOf"),
                        WITH_PASSWORD.to_string(),
                    )],
                    other,
                ),
                (
                    "with a password, pushed to the base repository",
                    &secret,
                    vec![(
                        format!("url.{TO_BASE}.pushInsteadOf"),
                        "https://".to_string(),
                    )],
                    other,
                ),
                (
                    "with a control character",
                    &[("remote", UNLISTED), ("merge", "refs/heads/feat")],
                    vec![],
                    other,
                ),
                ("from the fork's main", &from_main, vec![], unknown),
                (
                    "a push address sent to the fork",
                    &[("pushRemote", "short:repo")],
                    vec![(
                        "url.https://github.com/alice/.insteadOf".into(),
                        "short:".into(),
                    )],
                    own,
                ),
            ] {
                let fx = forge_fixture("wb-raw").await;
                run(&fx.clone, &["remote", "set-url", "origin", TO_BASE]).await;
                let theirs = "https://github.com/carol/repo";
                let named = ["remote", "add", "gitdesktop-address-0", theirs];
                run(&fx.clone, &named).await;
                branch_with(&fx.clone, "feat", keys).await;
                for (key, value) in rewrites {
                    set(&fx.clone, &key, &value).await;
                }
                let (src, head) = (alices(), fork_at("https://github.com/Alice/repo.git"));
                let wanted = Wanted {
                    repo_path: &fx.clone,
                    noun: "pull request",
                    src: &src,
                    head: &head,
                };
                let t = Tracking::read(&fx.clone, &["feat"]).await.unwrap();
                assert_eq!(wanted.whose(&t, "feat"), want, "{row}");
                let names: Vec<_> = t.remotes.iter().map(|r| r.name.as_str()).collect();
                assert_eq!(names, ["gitdesktop-address-0", "origin"], "{row}");
                assert_eq!(t.url_of("gitdesktop-address-0"), Some(theirs), "{row}");
                assert!(t.remote(ALICE).is_none() && wanted.head_remote(&t).is_none());
                let as_git_reads = t.url_of(UNLISTED);
                assert!(as_git_reads.is_none(), "{row}: {as_git_reads:?}");
                let listed = usize::from(!row.contains("control"));
                assert_eq!(t.addresses.len(), listed, "{row}");
            }
        }

        /// A mirror under the fork's path can pass as an ssh alias of its host, so a remote
        /// on that host goes first; within each kind the remotes' order decides.
        #[tokio::test]
        async fn a_fork_is_tracked_through_a_remote_on_its_own_host_first() {
            let mirror = ("a-mirror", "git@mirror.invalid:alice/repo.git");
            let work = ("b-work", "git@github.com-work:alice/repo.git");
            let own = ("c-own", "git@github.com:alice/repo.git");
            let again = ("d-own", "https://github.com/alice/repo");
            let gitlab = ("e-gitlab", "git@gitlab.com:alice/repo.git");
            let elsewhere = ("a-elsewhere", "https://github.com/alice/repo.git");
            let mixed = ("a-mixed", "https://github.com/alice/repo.git");
            let lab = ("a-lab", "git@work.invalid:alice/repo.git");
            for (remotes, want) in [
                (&[mirror, own, again][..], Some("c-own")),
                (&[mirror, work], Some("a-mirror")),
                (&[gitlab, work], Some("b-work")),
                (&[gitlab], None),
                // One that also pushes to the fork goes before one that doesn't, but never over
                // the fork's own host, and the only one is taken as the user set it.
                (&[elsewhere, own], Some("c-own")),
                (&[own, elsewhere], Some("c-own")),
                (&[mixed, own], Some("c-own")),
                (&[elsewhere], Some("a-elsewhere")),
                (&[elsewhere, mixed], Some("a-elsewhere")),
                (&[elsewhere, work], Some("a-elsewhere")),
                // What it fetches from can be the fork's host by another name, but not what it
                // pushes to.
                (&[lab, work], Some("b-work")),
                (&[lab], Some("a-lab")),
            ] {
                let fx = forge_fixture("wb-head-remote").await;
                for (name, url) in remotes {
                    run(&fx.clone, &["remote", "add", name, url]).await;
                    let pushes: &[&str] = match *name {
                        "a-elsewhere" => &["DISABLED"],
                        "a-mixed" => &[url, "https://github.com/base/repo"],
                        "a-lab" => &["https://gitlab.com/alice/repo"],
                        _ => &[],
                    };
                    for push in pushes {
                        let key = format!("remote.{name}.pushurl");
                        run(&fx.clone, &["config", "--add", &key, push]).await;
                    }
                }
                let (src, head) = (alices(), fork_at("https://github.com/alice/repo.git"));
                let wanted = Wanted {
                    repo_path: &fx.clone,
                    noun: "pull request",
                    src: &src,
                    head: &head,
                };
                let t = Tracking::read(&fx.clone, &[]).await.unwrap();
                assert_eq!(wanted.head_remote(&t), want, "{remotes:?}");
            }
        }

        /// On a disk that folds letter case, `feat` reaches the stored `Feat`, whose config
        /// is keyed by that spelling.
        #[tokio::test]
        async fn a_branch_is_known_by_its_stored_spelling() {
            let fx = forge_fixture("wb-case").await;
            branch_with(&fx.clone, "Feat", &tracks(&fx.fork, "refs/heads/feat")).await;
            if !crate::git::branches::tests::is_aliased(&fx.clone, "feat").await {
                return;
            }
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            landed(&fx, got, "Feat", "tracks the fork").await;

            // `git switch feat` leaves HEAD without the config the branch is judged by.
            let fx = forge_fixture("wb-case-head").await;
            branch_with(&fx.clone, "Feat", &tracks(&fx.fork, "refs/heads/feat")).await;
            run(&fx.clone, &["switch", "-q", "feat"]).await;
            assert_eq!(on_branch(&fx.clone).await, "feat");
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            landed(&fx, got, "Feat", "tracks the fork, open as feat").await;

            // An open `<owner>/<head>` stays open under either spelling.
            let fx = forge_fixture("wb-case-open").await;
            branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
            branch_with(
                &fx.clone,
                "alice/Feat",
                &tracks(&fx.fork, "refs/heads/main"),
            )
            .await;
            run(&fx.clone, &["switch", "-q", "alice/feat"]).await;
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            landed(&fx, got, "alice/Feat", "open as alice/feat").await;

            // An ownerless fork's PR still refuses the user's own branch in another case.
            let fx = forge_fixture("wb-case-ghost").await;
            branch_with(&fx.clone, "Feat", &tracks("origin", "refs/heads/Feat")).await;
            let src = gh("feat", true, false, None);
            let err = go(&fx, "GitHub", &src, &HeadRepo::default())
                .await
                .unwrap_err();
            let lead = "invalid argument: A branch named feat already exists and may be your own";
            assert!(err.to_string().starts_with(lead), "{err}");
            assert_eq!(on_branch(&fx.clone).await, "main");
        }

        /// In a folder another spelling made, git lists `feature/foo` as `Feature/foo` while HEAD
        /// and the config keep the first: the checkout lands on that one, upstream and all.
        #[tokio::test]
        async fn a_branch_in_a_folder_of_another_case_keeps_its_own_spelling() {
            let name = "feature/foo";
            for (row, open) in [("by its config", false), ("by HEAD alone", true)] {
                let fx = forge_fixture("wb-folder").await;
                branch_with(&fx.clone, "Feature/bar", &[]).await;
                branch_with(&fx.clone, name, &[]).await;
                if !crate::git::branches::tests::is_aliased(&fx.clone, name).await {
                    return;
                }
                let (mut src, head) = if open {
                    run(&fx.clone, &["switch", "-q", name]).await;
                    (gh("feat", false, true, None), HeadRepo::default())
                } else {
                    for (key, value) in tracks(&fx.fork, "refs/heads/feature/foo") {
                        set(&fx.clone, &format!("branch.{name}.{key}"), value).await;
                    }
                    (alices(), fork_at(&fx.fork))
                };
                src.head = name.into();
                let got = go(&fx, "GitHub", &src, &head).await;
                landed(&fx, got, name, row).await;
            }
        }

        /// The spelling with a whole upstream wins, then one with any key that says where it
        /// belongs, the asked one first and one that is neither asked for nor listed last; else
        /// the one HEAD has. Another branch's keys say nothing, a dotted name's included.
        #[test]
        fn a_branch_goes_by_the_spelling_with_config_then_by_heads() {
            let (asked, listed) = ("feature/foo", "Feature/foo");
            for (current, keys, want) in [
                (None, &["core.bare"][..], listed),
                (Some(asked), &["core.bare"], asked),
                (Some(listed), &["core.bare"], listed),
                (None, &["branch.feature/foo.remote"], asked),
                (Some(listed), &["branch.feature/foo.pushremote"], asked),
                // A key that says nothing of where the branch belongs can be a leftover.
                (None, &["branch.feature/foo.rebase"], listed),
                (Some(asked), &["branch.Feature/foo.rebase"], asked),
                (
                    None,
                    &["branch.feature/foo.rebase", "branch.Feature/foo.merge"],
                    listed,
                ),
                (
                    None,
                    &["branch.feature/foo.rebase", "branch.FEATURE/foo.merge"],
                    "FEATURE/foo",
                ),
                // A whole upstream goes before part of one, or a push remote, of any spelling.
                (
                    Some(asked),
                    &[
                        "branch.feature/foo.pushremote",
                        "branch.Feature/foo.remote",
                        "branch.Feature/foo.merge",
                    ],
                    listed,
                ),
                (
                    None,
                    &[
                        "branch.feature/foo.merge",
                        "branch.Feature/foo.remote",
                        "branch.Feature/foo.merge",
                    ],
                    listed,
                ),
                (
                    None,
                    &[
                        "branch.feature/foo.pushremote",
                        "branch.Feature/foo.merge",
                        "branch.FEATURE/foo.remote",
                        "branch.FEATURE/foo.merge",
                    ],
                    "FEATURE/foo",
                ),
                (
                    None,
                    &["branch.Feature/foo.merge", "branch.feature/foo.pushremote"],
                    asked,
                ),
                (None, &["branch.Feature/foo.merge"], listed),
                (Some(asked), &["branch.Feature/foo.merge"], listed),
                (
                    None,
                    &["branch.Feature/foo.merge", "branch.feature/foo.merge"],
                    asked,
                ),
                (None, &["branch.feature/foobar.merge"], listed),
                (None, &["branch.feature/foo.bar.merge"], listed),
                (Some(asked), &["branch.Feature/foo.bar.merge"], asked),
                (None, &["branch.autosetuprebase"], listed),
                (Some("main"), &["core.bare"], listed),
                (Some("FEATURE/foo"), &["core.bare"], "FEATURE/foo"),
                (Some(asked), &["branch.FEATURE/foo.merge"], "FEATURE/foo"),
                (
                    None,
                    &["branch.FEATURE/foo.merge", "branch.Feature/foo.merge"],
                    listed,
                ),
            ] {
                let t = configured(keys);
                let got = t.spelling(asked, listed, current, |_| 0);
                assert_eq!(got, want, "{current:?} {keys:?}");
            }
            // The listing can have the asked spelling, and the branch's config another.
            for (keys, want) in [
                (&["branch.feature/foo.merge"][..], asked),
                (&["branch.feature/foo.x.merge"], listed),
            ] {
                let t = configured(keys);
                assert_eq!(t.spelling(listed, listed, None, |_| 0), want);
            }
        }

        /// Of a branch's spellings with a whole upstream, one that speaks against the PR is
        /// taken wherever it stands: the branch is the PR's only when each of them says so, and
        /// one no checkout may use is never hidden by one that only isn't the PR's.
        #[test]
        fn a_branch_is_the_prs_only_when_every_spelling_of_it_says_so() {
            let alice = "https://github.com/alice/repo";
            let head = fork_at(alice);
            let (fork, same) = (alices(), gh("feat", false, true, Some("base")));

            let theirs = (alice, "refs/heads/feat");
            let nothing = (alice, "refs/heads/main");
            let other = ("origin", "refs/pull/8/head");
            for (src, own, spellings) in [
                (&fork, theirs, ["alice/feat", "Alice/feat", "ALICE/feat"]),
                (
                    &same,
                    ("origin", "refs/heads/feat"),
                    ["feat", "Feat", "FEAT"],
                ),
            ] {
                let wanted = Wanted {
                    repo_path: "",
                    noun: "pull request",
                    src,
                    head: &head,
                };
                let [asked, listed, third] = spellings;
                let own_name = qualified_head_ref(third).unwrap();
                let on_main = ("origin", "refs/heads/main");
                let kinds = [("origin", own_name.as_str()), on_main, other, nothing, own];
                let mut seen = Vec::new();
                for (a, first) in kinds.iter().enumerate() {
                    for (b, second) in kinds.iter().enumerate() {
                        for (one, two) in [(asked, third), (third, listed), (listed, asked)] {
                            let t =
                                tracking_of(&[(one, first.0, first.1), (two, second.0, second.1)]);
                            let got = t.spelling(asked, listed, None, |n| wanted.speaks(&t, n));
                            let row = format!("{one} {a}, {two} {b}");
                            let undecided = |name: &&str| wanted.is_undecided(&t, name);
                            let is = |whose| [one, two].map(|name| wanted.whose(&t, name) == whose);
                            let any_undecided = [one, two].iter().any(undecided);
                            assert_eq!(undecided(&got), any_undecided, "{row}");
                            let whose = wanted.whose(&t, got);
                            if !any_undecided {
                                let any = is(Whose::Anothers).contains(&true);
                                assert_eq!(whose == Whose::Anothers, any, "{row}");
                            }
                            let all_own = !is(Whose::ThisPrs).contains(&false);
                            assert_eq!(all_own, first == &own && second == &own, "{row}");
                            assert_eq!(whose == Whose::ThisPrs, all_own, "{row}");
                            seen.push((any_undecided, whose));
                        }
                    }
                }
                let has_undecided = seen.iter().any(|(undecided, _)| *undecided);
                assert_eq!(has_undecided, src.fork);
                assert!(seen.contains(&(false, Whose::Anothers)));
            }
        }

        /// `(branch, remote, merge)` as config, beside an `origin` at the base repository.
        fn tracking_of(branches: &[(&str, &str, &str)]) -> Tracking {
            let mut config = Vec::new();
            for (name, remote, merge) in branches {
                config.push((format!("branch.{name}.remote"), remote.to_string()));
                config.push((format!("branch.{name}.merge"), merge.to_string()));
            }
            let named = branches.iter().filter(|(_, remote, _)| *remote != "origin");
            Tracking {
                config,
                remotes: vec![at("origin", "https://github.com/base/repo")],
                addresses: named.map(|(_, remote, _)| at(remote, remote)).collect(),
            }
        }

        fn configured(keys: &[&str]) -> Tracking {
            Tracking {
                config: keys.iter().map(|k| (k.to_string(), "x".into())).collect(),
                remotes: vec![],
                addresses: vec![],
            }
        }

        /// Letter case keeps two names apart only where refs can't alias, which is asked of the
        /// disk only for a name that rests on it.
        #[test]
        fn another_case_is_in_the_way_where_refs_can_alias() {
            for (head, exact, folded) in [
                ("alice", true, true),
                ("Alice", false, true),
                ("ALICE/Feat/x", false, true),
                ("Alice/feat", false, true),
                ("alice/feat", false, false),
                ("alice/feat/x", true, true),
                ("Alice/other", false, false),
                ("Ali", false, false),
                ("main", false, false),
            ] {
                let heads = [head.to_string()];
                for (alias, blocks) in [(false, exact), (true, folded)] {
                    let got = in_the_way(&heads, "alice/feat", alias);
                    assert_eq!(got, blocks.then_some(head), "{head} {alias}");
                }
                assert_eq!(
                    turns_on_case(head, "alice/feat"),
                    folded && !exact,
                    "{head}"
                );
            }
            // Folded letter by letter, as a disk does it: no final-sigma rule.
            assert!(!blocks("A\u{3a3}", "a\u{3c2}", true));
            assert!(blocks("A\u{3a3}", "a\u{3c3}", true));
        }

        /// A refusal for letter case leaves every ref, HEAD and setting as it was, whatever
        /// `core.ignorecase` says of the disk.
        #[tokio::test]
        async fn a_refusal_for_letter_case_moves_and_writes_nothing() {
            let own = tracks("origin", "refs/heads/alice/feat");
            let twin = |stored: &str, new: &str| {
                format!("invalid argument: You have a branch named {stored}, and git can't keep {new} beside it. Rename {stored}, then check out again. Nothing was checked out.")
            };
            type Row<'a> = (
                &'a str,
                &'a [&'a str],
                &'a str,
                PrCheckoutSource,
                bool,
                String,
            );
            let rows: &[Row] = &[
                (
                    "GitHub",
                    &["Alice/x", "alice/feat"],
                    "alice/feat",
                    gh("feat", true, false, Some("Alice")),
                    false,
                    "invalid argument: Your branch alice/feat tracks origin/alice/feat, so GitDesktop can't tell that it's this pull request's branch. Rename it, then check out again. Nothing was checked out.".into(),
                ),
                (
                    "GitHub",
                    &["Alice/feat"],
                    "alice/feat",
                    alices(),
                    true,
                    twin("Alice/feat", "alice/feat"),
                ),
                (
                    "GitLab",
                    &["Feat"],
                    "feat",
                    gl("feat", false, None),
                    true,
                    twin("Feat", "feat"),
                ),
            ];
            for (forge, branches, alias, src, packed, want) in rows {
                let fx = forge_fixture("wb-case-refused").await;
                for name in *branches {
                    let keys = if *name == "alice/feat" { &own[..] } else { &[] };
                    branch_with(&fx.clone, name, keys).await;
                }
                if !crate::git::branches::tests::is_aliased(&fx.clone, alias).await {
                    return;
                }
                set(&fx.clone, "core.ignorecase", "false").await;
                if *packed {
                    run(&fx.clone, &["pack-refs", "--all"]).await;
                }
                let refs = every_ref(&fx.clone).await;
                let settings = run(&fx.clone, &["config", "--local", "--list"]).await;
                let err = go(&fx, forge, src, &fork_at(&fx.fork)).await.unwrap_err();
                assert_eq!(err.to_string(), *want);
                assert_eq!(every_ref(&fx.clone).await, refs, "{want}");
                let now = run(&fx.clone, &["config", "--local", "--list"]).await;
                assert_eq!(now, settings, "{want}");
                assert_eq!(on_branch(&fx.clone).await, "main", "{want}");
                let loose = std::path::Path::new(&fx.clone).join(".git/refs/heads");
                assert_eq!(loose.join(alias).exists(), !packed, "{want}");
            }
        }

        /// Packed, a branch answers to the listed spelling alone, so the checkout takes that one
        /// and still knows the branch by its config; its update makes the ref loose again.
        #[tokio::test]
        async fn a_packed_branch_is_taken_by_the_spelling_git_reads() {
            let fx = forge_fixture("wb-case-packed").await;
            branch_with(&fx.clone, "Alice/x", &[]).await;
            branch_with(
                &fx.clone,
                "alice/feat",
                &tracks(&fx.fork, "refs/heads/feat"),
            )
            .await;
            if !crate::git::branches::tests::is_aliased(&fx.clone, "alice/feat").await {
                return;
            }
            run(&fx.clone, &["pack-refs", "--all"]).await;
            let src = gh("feat", true, false, Some("Alice"));
            for local in ["Alice/feat", "alice/feat"] {
                let got = go(&fx, "GitHub", &src, &fork_at(&fx.fork)).await;
                landed(&fx, got, local, local).await;
            }
        }

        /// A new branch takes nothing from one of its name that was deleted without its
        /// settings: a leftover push remote would send a fork's branch to `origin`.
        #[tokio::test]
        async fn a_new_branch_starts_without_an_old_ones_settings() {
            let fx = forge_fixture("wb-leftover").await;
            let head = HeadRepo {
                maintainers_can_edit: true,
                ..fork_at(&fx.fork)
            };
            set(&fx.clone, "branch.alice/feat.pushRemote", "origin").await;
            set(&fx.clone, "branch.alice/feat.rebase", "true").await;
            let own = |listed: String| {
                let lines = listed.lines().filter(|l| l.starts_with("branch.alice/"));
                let mut own: Vec<String> = lines.map(str::to_string).collect();
                own.sort_unstable();
                own
            };
            let list = ["config", "--local", "--list"];

            // git refuses to switch over the edit, and the old settings are back.
            let a_txt = std::path::Path::new(&fx.clone).join("a.txt");
            std::fs::write(&a_txt, "local edit\n").unwrap();
            let before = own(run(&fx.clone, &list).await);
            assert_eq!(before.len(), 2, "{before:?}");
            let err = go(&fx, "GitHub", &alices(), &head).await.unwrap_err();
            assert!(matches!(err, AppError::Git { .. }), "{err:?}");
            assert_eq!(own(run(&fx.clone, &list).await), before);
            assert!(!exists(&fx.clone, "refs/heads/alice/feat").await);

            std::fs::write(&a_txt, "base\n").unwrap();
            let got = go(&fx, "GitHub", &alices(), &head).await;
            landed(&fx, got, "alice/feat", "leftovers").await;
            let want = [
                "branch.alice/feat.merge=refs/heads/feat".to_string(),
                format!("branch.alice/feat.remote={}", fx.fork),
            ];
            assert_eq!(own(run(&fx.clone, &list).await), want);
        }

        /// A hook that switches away after the checkout's own switch leaves another branch
        /// open: that one is never fast-forwarded to the pull request.
        #[tokio::test]
        async fn a_hook_that_switches_away_stops_the_fast_forward() {
            for (row, away, now) in [
                ("a branch", "main", "main"),
                ("detached", "--detach main", "a commit without a branch"),
            ] {
                let fx = forge_fixture("wb-hook-away").await;
                branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
                let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
                std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
                let body = format!(
                    "#!/bin/sh\nif [ \"$(git symbolic-ref -q --short HEAD)\" = feat ]; then git switch -q {away}; fi\nexit 0\n"
                );
                crate::test_exec::write_executable(&hook, &body);
                let before = heads(&fx.clone).await;
                let err = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork))
                    .await
                    .unwrap_err();
                assert_eq!(heads(&fx.clone).await, before, "{row}: {err}");
                assert_eq!(
                    err.to_string(),
                    format!("Switched to feat, but the checkout then moved to {now}, so nothing was updated."),
                    "{row}"
                );
                let main = rev(&fx.clone, "refs/heads/main").await;
                assert_eq!(rev(&fx.clone, "HEAD").await, main, "{row}");
            }
        }

        /// A hook that switches away from the branch the checkout just made: the user is told
        /// where they are, and the branch still tracks what a later push needs.
        #[tokio::test]
        async fn a_hook_that_leaves_a_new_branch_is_said_whatever_it_exits_with() {
            for (code, away, now) in [
                (0, "main", "main"),
                (0, "--detach main", "a commit without a branch"),
                (1, "main", "main"),
            ] {
                let row = format!("exit {code}, {away}");
                let fx = forge_fixture("wb-hook-left").await;
                let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
                std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
                let body = format!(
                    "#!/bin/sh\nif [ \"$(git symbolic-ref -q --short HEAD)\" = alice/feat ]; then git switch -q {away}; echo no install >&2; exit {code}; fi\nexit 0\n"
                );
                crate::test_exec::write_executable(&hook, &body);
                let main = rev(&fx.clone, "refs/heads/main").await;
                let head = HeadRepo {
                    maintainers_can_edit: true,
                    ..fork_at(&fx.fork)
                };
                let err = go(&fx, "GitHub", &alices(), &head).await.unwrap_err();
                let text = err.to_string();
                let (first, gits) = text.split_once('\n').unwrap_or((&text, ""));
                let want = format!("Created alice/feat, but the checkout is on {now}.");
                assert_eq!(first, want, "{row}: {text}");
                assert_eq!(gits.contains("no install"), code != 0, "{row}: {text}");
                assert_eq!(gits.is_empty(), code == 0, "{row}: {text}");
                assert_eq!(rev(&fx.clone, "HEAD").await, main, "{row}");
                assert_eq!(rev(&fx.clone, "refs/heads/main").await, main, "{row}");
                let made = rev(&fx.clone, "refs/heads/alice/feat").await;
                assert_eq!(made, fx.tip, "{row}");
                assert_eq!(
                    upstream_of(&fx.clone, "alice/feat").await,
                    [&fx.fork, "refs/heads/feat", "-"],
                    "{row}"
                );
            }
        }

        /// git makes the branch before it moves HEAD, so a `HEAD.lock` somebody holds leaves the
        /// branch behind: it is the checkout's own, and tracks what a later push needs.
        #[tokio::test]
        async fn a_new_branch_head_cant_move_to_is_tracked_and_said() {
            let fx = forge_fixture("wb-head-lock").await;
            let lock = std::path::Path::new(&fx.clone).join(".git/HEAD.lock");
            let log = {
                let lock = lock.clone();
                std::sync::Arc::new(move |args: &[&str]| {
                    if let ["switch", "-c", ..] = args {
                        std::fs::write(&lock, "").unwrap();
                    }
                })
            };
            let head = HeadRepo {
                maintainers_can_edit: true,
                ..fork_at(&fx.fork)
            };
            let src = alices();
            let checkout = go(&fx, "GitHub", &src, &head);
            let got = crate::git::runner::GIT_SPAWN_LOG.scope(log, checkout).await;
            std::fs::remove_file(&lock).unwrap();
            let text = got.unwrap_err().to_string();
            let (first, gits) = text.split_once('\n').unwrap_or((&text, ""));
            assert_eq!(
                first, "Created alice/feat, but the checkout is on main.",
                "{text}"
            );
            assert!(gits.contains("HEAD.lock"), "{text}");
            assert_eq!(on_branch(&fx.clone).await, "main");
            assert_eq!(rev(&fx.clone, "refs/heads/alice/feat").await, fx.tip);
            assert_eq!(
                upstream_of(&fx.clone, "alice/feat").await,
                [&fx.fork, "refs/heads/feat", "-"]
            );
            let got = go(&fx, "GitHub", &src, &head).await;
            landed(&fx, got, "alice/feat", "again").await;
        }

        /// A hook that switches a linked worktree back to its own branch: that one is never
        /// fast-forwarded to the PR, and a branch the checkout made is tracked all the same.
        #[tokio::test]
        async fn a_hook_that_switches_a_worktree_back_stops_the_fast_forward() {
            for is_new in [true, false] {
                let row = if is_new { "new" } else { "existing" };
                let fx = forge_fixture("wb-hook-wt").await;
                let main = rev(&fx.clone, "refs/heads/main").await;
                if !is_new {
                    branch_with(&fx.clone, "feat", &tracks("origin", "refs/heads/feat")).await;
                }
                let path = beside(&fx, "wt");
                let add = ["worktree", "add", "-q", "-b", "topic", &path, "main"];
                run(&fx.clone, &add).await;
                let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
                std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
                let body = "#!/bin/sh\nif [ \"$(git symbolic-ref -q --short HEAD)\" = feat ]; then git switch -q topic; fi\nexit 0\n";
                crate::test_exec::write_executable(&hook, body);
                let got = wt(&fx, "GitLab", &gl("feat", false, None), &path, None).await;
                assert_eq!(
                    got.unwrap_err().to_string(),
                    "Switched the worktree to feat, but it then moved to topic, so nothing was updated.",
                    "{row}"
                );
                assert_eq!(on_branch(&path).await, "topic", "{row}");
                assert_eq!(rev(&fx.clone, "refs/heads/topic").await, main, "{row}");
                let feat = if is_new { &fx.tip } else { &main };
                assert_eq!(rev(&fx.clone, "refs/heads/feat").await, *feat, "{row}");
                assert_eq!(
                    upstream_of(&fx.clone, "feat").await,
                    ["origin", "refs/heads/feat", "-"],
                    "{row}"
                );
            }
        }

        /// A branch somebody makes as the checkout is about to is not the checkout's own, even
        /// at the PR's commit: git refuses, and that branch gets no settings.
        #[tokio::test]
        async fn a_branch_made_just_before_the_checkouts_own_is_not_configured() {
            let fx = forge_fixture("wb-just-made").await;
            let file = std::path::Path::new(&fx.clone).join(".git/refs/heads/alice/feat");
            let log = std::sync::Arc::new(move |args: &[&str]| {
                if let ["switch", "-c", _, tip] = args {
                    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                    std::fs::write(&file, format!("{tip}\n")).unwrap();
                }
            });
            let (src, head) = (alices(), fork_at(&fx.fork));
            let checkout = go(&fx, "GitHub", &src, &head);
            let got = crate::git::runner::GIT_SPAWN_LOG.scope(log, checkout).await;
            git_refusal(got.unwrap_err(), "already exists");
            assert_eq!(on_branch(&fx.clone).await, "main");
            assert_eq!(rev(&fx.clone, "refs/heads/alice/feat").await, fx.tip);
            assert_eq!(upstream_of(&fx.clone, "alice/feat").await, ["-", "-", "-"]);
        }

        /// The branch a symbolic one stands for never moves, and the refusal names both.
        #[tokio::test]
        async fn a_branch_that_is_another_name_for_one_is_refused_before_any_write() {
            for (row, forge, src, name, to, target) in [
                (
                    "a merge request's only name",
                    "GitLab",
                    gl("feat", false, None),
                    "feat",
                    "refs/heads/main",
                    "main",
                ),
                (
                    "a fork's own name",
                    "GitHub",
                    alices(),
                    "alice/feat",
                    "refs/heads/main",
                    "main",
                ),
                (
                    "an ownerless fork's",
                    "GitHub",
                    gh("feat", true, false, None),
                    "feat",
                    "refs/heads/main",
                    "main",
                ),
                (
                    "a merge request's only name, for a missing branch",
                    "GitLab",
                    gl("feat", false, None),
                    "feat",
                    "refs/heads/gone",
                    "gone",
                ),
                (
                    "a fork's own name, for a missing branch",
                    "GitHub",
                    alices(),
                    "alice/feat",
                    "refs/heads/gone",
                    "gone",
                ),
                (
                    "for a tag",
                    "GitHub",
                    alices(),
                    "alice/feat",
                    "refs/tags/v1",
                    "refs/tags/v1",
                ),
            ] {
                let fx = forge_fixture("wb-symbolic").await;
                run(&fx.clone, &["tag", "v1"]).await;
                let full = qualified_head_ref(name).unwrap();
                run(&fx.clone, &["symbolic-ref", &full, to]).await;
                // Its config says that it is this PR's.
                for (key, value) in tracks(&fx.fork, "refs/heads/feat") {
                    set(&fx.clone, &format!("branch.{name}.{key}"), value).await;
                }
                let before = every_ref(&fx.clone).await;
                let err = go(&fx, forge, &src, &fork_at(&fx.fork)).await.unwrap_err();
                assert_eq!(
                    err.to_string(),
                    format!("invalid argument: Your branch {name} is another name for {target}, so this would change {target}. Remove that name, then check out again. Nothing was checked out."),
                    "{row}"
                );
                assert_eq!(every_ref(&fx.clone).await, before, "{row}");
                assert_eq!(on_branch(&fx.clone).await, "main", "{row}");
            }
        }

        /// git fails a switch whose post-checkout hook fails, though it has landed.
        #[tokio::test]
        async fn a_failing_hook_leaves_a_landed_switch_tracked_and_said() {
            const FAILS: &str = "#!/bin/sh\necho no install >&2\nexit 1\n";
            async fn hooked(marker: &str, body: &str) -> Fx {
                let fx = forge_fixture(marker).await;
                set(&fx.clone, "remote.pushDefault", "origin").await;
                let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
                std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
                crate::test_exec::write_executable(&hook, body);
                fx
            }
            let editable = |fx: &Fx| HeadRepo {
                maintainers_can_edit: true,
                ..fork_at(&fx.fork)
            };
            let said = |err: AppError, lead: &str| {
                let text = err.to_string();
                let (first, gits) = text.split_once('\n').unwrap_or((&text, ""));
                assert_eq!(first, lead, "{text}");
                assert!(gits.contains("no install"), "{text}");
            };

            let fx = hooked("wb-hook-new", FAILS).await;
            set(&fx.clone, "branch.alice/feat.rebase", "true").await;
            let got = go(&fx, "GitHub", &alices(), &editable(&fx)).await;
            said(
                got.unwrap_err(),
                "alice/feat was checked out, but git reported a problem.",
            );
            assert_eq!(on_branch(&fx.clone).await, "alice/feat");
            assert_eq!(rev(&fx.clone, "HEAD").await, fx.tip);
            assert_eq!(
                upstream_of(&fx.clone, "alice/feat").await,
                [&fx.fork, "refs/heads/feat", &fx.fork]
            );
            assert_eq!(config(&fx.clone, "branch.alice/feat.rebase").await.0, 1);
            // The next checkout finds the branch it made.
            let got = go(&fx, "GitHub", &alices(), &editable(&fx)).await;
            landed(&fx, got, "alice/feat", "again").await;

            let fx = hooked("wb-hook-busy", FAILS).await;
            let held = crate::git::runner::hold_config_lock(&fx.clone);
            let got = go(&fx, "GitHub", &alices(), &editable(&fx)).await;
            std::fs::remove_file(held).unwrap();
            let err = got.unwrap_err().to_string();
            let tail = "alice/feat was checked out without upstream tracking — set the upstream on alice/feat to finish.";
            assert!(err.ends_with(tail), "{err}");

            // A hook that also moves the new branch keeps git's own error.
            let moves = "#!/bin/sh\nif [ \"$(git symbolic-ref -q --short HEAD)\" = alice/feat ]; then git reset -q --hard main; fi\nexit 1\n";
            let fx = hooked("wb-hook-moves", moves).await;
            let got = go(&fx, "GitHub", &alices(), &editable(&fx)).await;
            let err = got.unwrap_err();
            assert!(matches!(err, AppError::Git { .. }), "{err:?}");
            assert_eq!(upstream_of(&fx.clone, "alice/feat").await, ["-", "-", "-"]);

            let fx = hooked("wb-hook-old", FAILS).await;
            branch_with(&fx.clone, "feat", &tracks(&fx.fork, "refs/heads/feat")).await;
            let before = kept(&fx.clone, "feat").await;
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            said(
                got.unwrap_err(),
                "Switched to feat, but couldn't fast-forward it to the pull request.",
            );
            assert_eq!(on_branch(&fx.clone).await, "feat");
            assert_eq!(kept(&fx.clone, "feat").await, before);

            // A switch that git refuses over a local edit runs no hook and moves nothing.
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            landed(&fx, got, "feat", "from the branch itself").await;
            exit(&fx.clone, &["switch", "-q", "main"]).await;
            let a_txt = std::path::Path::new(&fx.clone).join("a.txt");
            std::fs::write(&a_txt, "local edit\n").unwrap();
            let got = go(&fx, "GitHub", &alices(), &fork_at(&fx.fork)).await;
            git_refusal(got.unwrap_err(), "local changes");
            assert_eq!(on_branch(&fx.clone).await, "main");
        }

        /// Runs `checkout` and makes `change` once its second answer has read the bare name:
        /// `base/feat` is the last branch that answer looks up.
        async fn after_the_choice<T>(
            checkout: impl std::future::Future<Output = T>,
            change: impl Fn() + Send + Sync + 'static,
        ) -> T {
            let lookups = std::sync::atomic::AtomicUsize::new(0);
            let log = std::sync::Arc::new(move |args: &[&str]| {
                let last = args.first() == Some(&"show-ref")
                    && args.last().is_some_and(|r| r.ends_with("/base/feat"));
                if last && lookups.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                    change();
                }
            });
            crate::git::runner::GIT_SPAWN_LOG.scope(log, checkout).await
        }

        /// A branch that comes or goes after the choice, which another program can do at any
        /// time, is neither moved nor made again.
        #[tokio::test]
        async fn a_branch_that_changes_after_the_choice_is_left_alone() {
            let src = upstream_pr(false, Some("base"));
            let refs = |fx: &Fx| std::path::Path::new(&fx.clone).join(".git/refs/heads/feat");
            for row in ["appears", "goes"] {
                let fx = fork_clone("wb-late").await;
                let (file, main) = (refs(&fx), rev(&fx.clone, "main").await);
                if row == "goes" {
                    branch_with(&fx.clone, "feat", &tracks("upstream", "refs/heads/feat")).await;
                }
                let tip = main.clone();
                let head = HeadRepo::default();
                let got = after_the_choice(go(&fx, "GitHub", &src, &head), move || {
                    if row == "goes" {
                        std::fs::remove_file(&file).unwrap();
                    } else {
                        std::fs::write(&file, format!("{tip}\n")).unwrap();
                    }
                })
                .await;
                let top = checkout_top(&fx.clone).await.unwrap();
                let want = changed_during_checkout(&top).to_string();
                assert_eq!(got.unwrap_err().to_string(), want, "{row}");
                assert_eq!(on_branch(&fx.clone).await, "main", "{row}");
                if row == "goes" {
                    assert!(!exists(&fx.clone, "refs/heads/feat").await);
                } else {
                    assert_eq!(rev(&fx.clone, "refs/heads/feat").await, main);
                }
            }

            for row in ["a new folder", "goes", "a worktree", "a worktree on it"] {
                let fx = fork_clone("wb-late-wt").await;
                let (file, main) = (refs(&fx), rev(&fx.clone, "main").await);
                let path = beside(&fx, "wt");
                if row == "goes" {
                    branch_with(&fx.clone, "feat", &tracks("upstream", "refs/heads/feat")).await;
                }
                if row.starts_with("a worktree") {
                    let add = ["worktree", "add", "-q", "--detach", &path, "main"];
                    run(&fx.clone, &add).await;
                }
                let theirs = std::path::Path::new(&fx.clone).join(".git/worktrees/wt/HEAD");
                let tip = main.clone();
                let got = after_the_choice(wt(&fx, "GitHub", &src, &path, None), move || {
                    if row == "goes" {
                        std::fs::remove_file(&file).unwrap();
                        return;
                    }
                    std::fs::write(&file, format!("{tip}\n")).unwrap();
                    if row == "a worktree on it" {
                        std::fs::write(&theirs, "ref: refs/heads/feat\n").unwrap();
                    }
                })
                .await;
                let want = changed_during_checkout(&path).to_string();
                assert_eq!(got.unwrap_err().to_string(), want, "{row}");
                if row == "goes" {
                    assert!(!exists(&fx.clone, "refs/heads/feat").await);
                } else {
                    assert_eq!(rev(&fx.clone, "refs/heads/feat").await, main, "{row}");
                }
                if row.starts_with("a worktree") {
                    assert_eq!(rev(&path, "HEAD").await, main, "{row}");
                } else {
                    assert!(!std::path::Path::new(&path).exists(), "{row}");
                }
            }
        }

        /// The fork's own remote is asked while the network lock is held and the commits are
        /// already here, so it never gets the network budget.
        #[test]
        fn the_forks_own_remote_gets_the_short_budget() {
            let scan = Scan::of_fn(
                "git/pr_checkout.rs",
                include_str!("pr_checkout.rs"),
                "fetch_head_branch",
            );
            let ok = |s: &Scan| -> Result<(), String> {
                let runs = s.calls("run_git_with_creds_once");
                let short = runs.iter().all(|c| {
                    let budget = c.last_arg();
                    budget.is_some_and(|a| a.is("DEFAULT_TIMEOUT"))
                });
                if runs.len() == 1 && short {
                    return Ok(());
                }
                Err("one fetch on DEFAULT_TIMEOUT".into())
            };
            assert_eq!(ok(&scan), Ok(()));
            let long = open_text(&scan).replace("DEFAULT_TIMEOUT", "NETWORK_TIMEOUT");
            flips(
                &ok,
                &scan,
                &long,
                "the network budget",
                "one fetch on DEFAULT_TIMEOUT",
            );
        }

        /// A failed upstream write says what the checkout left, whatever made it fail.
        #[tokio::test]
        async fn a_failed_upstream_write_says_the_branch_is_checked_out() {
            let fx = forge_fixture("wb-track-fails").await;
            // The switch has read the settings by the time its hook spoils them.
            let hook = std::path::Path::new(&fx.clone).join(".git/hooks/post-checkout");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            let spoil = "#!/bin/sh\necho '[' >> \"$(git rev-parse --git-dir)/config\"\n";
            crate::test_exec::write_executable(&hook, spoil);
            let config_file = std::path::Path::new(&fx.clone).join(".git/config");
            let sound = std::fs::read_to_string(&config_file).unwrap();
            let src = gh("feat", false, true, None);
            let err = go(&fx, "GitHub", &src, &HeadRepo::default())
                .await
                .unwrap_err();
            std::fs::write(&config_file, sound).unwrap();
            let text = err.to_string();
            let (lead, gits) = text.split_once('\n').unwrap_or((&text, ""));
            assert_eq!(
                lead,
                "feat was checked out, but its upstream couldn't be set."
            );
            assert!(gits.contains("bad config line"), "{text}");
            assert_eq!(on_branch(&fx.clone).await, "feat");

            // A settings file another writer holds keeps its own sentence.
            let fx = forge_fixture("wb-track-busy").await;
            let held = crate::git::runner::hold_config_lock(&fx.clone);
            let err = go(&fx, "GitHub", &src, &HeadRepo::default())
                .await
                .unwrap_err();
            std::fs::remove_file(held).unwrap();
            let tail = "feat was checked out without upstream tracking — set the upstream on feat to finish.";
            assert!(err.to_string().ends_with(tail), "{err}");
            assert_eq!(on_branch(&fx.clone).await, "feat");
        }

        /// A name git can't create is refused before the network is asked, and again when the
        /// branch in its way arrives during the fetch.
        #[tokio::test]
        async fn a_name_git_cant_keep_beside_a_branch_is_refused() {
            let sentence = |other: &str, local: &str| {
                format!("invalid argument: You have a branch named {other}, and git can't keep {local} beside it. Rename {other}, then check out again. Nothing was checked out.")
            };
            for (row, other, src, local) in [
                ("the owner", "alice", alices(), "alice/feat"),
                ("below", "alice/feat/x", alices(), "alice/feat"),
                (
                    "a parent folder",
                    "grp/sub",
                    gl("feat", true, Some("grp/sub/proj")),
                    "grp/sub/proj/feat",
                ),
                (
                    "below the bare name",
                    "feat/x",
                    gh("feat", false, true, None),
                    "feat",
                ),
            ] {
                let fx = forge_fixture("wb-blocked").await;
                branch_with(&fx.clone, other, &[]).await;
                let fetched = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                let log = {
                    let fetched = fetched.clone();
                    std::sync::Arc::new(move |args: &[&str]| {
                        if args.contains(&"fetch") {
                            fetched.store(true, std::sync::atomic::Ordering::SeqCst);
                        }
                    })
                };
                let forge = if row == "a parent folder" {
                    "GitLab"
                } else {
                    "GitHub"
                };
                let head = HeadRepo::default();
                let asked = go(&fx, forge, &src, &head);
                let got = crate::git::runner::GIT_SPAWN_LOG.scope(log, asked).await;
                assert_eq!(
                    got.unwrap_err().to_string(),
                    sentence(other, local),
                    "{row}"
                );
                assert!(!fetched.load(std::sync::atomic::Ordering::SeqCst), "{row}");
                assert_eq!(on_branch(&fx.clone).await, "main", "{row}");
            }

            // A branch that only starts with the same letters is in nobody's way.
            let fx = forge_fixture("wb-beside").await;
            for name in ["ali", "alice-2", "alice/feat-2"] {
                branch_with(&fx.clone, name, &[]).await;
            }
            let got = go(&fx, "GitHub", &alices(), &HeadRepo::default()).await;
            landed(&fx, got, "alice/feat", "beside").await;

            let fx = fork_clone("wb-blocked-late").await;
            let src = upstream_pr(false, Some("base"));
            let got = while_it_waits_to_fetch(&fx, &src, &HeadRepo::default(), async {
                branch_with(&fx.clone, "feat/x", &[]).await;
            })
            .await;
            assert_eq!(got.unwrap_err().to_string(), sentence("feat/x", "feat"));
            assert_eq!(on_branch(&fx.clone).await, "main");
        }

        /// A worktree of upstream's own PR whose head can't be tracked keeps the PR's own ref,
        /// so the next checkout into it still knows its branch.
        #[tokio::test]
        async fn an_untrackable_worktree_of_upstreams_own_pr_is_recognised_again() {
            let fx = fork_clone("wb-wt-again").await;
            // Blocks refs/remotes/upstream/feat, so the pair fetch falls back.
            let stale = ["update-ref", "refs/remotes/upstream/feat/x", "main"];
            run(&fx.clone, &stale).await;
            let src = upstream_pr(false, Some("base"));
            let path = beside(&fx, "wt");
            for round in ["new", "again"] {
                let got = wt(&fx, "GitHub", &src, &path, None).await;
                got.unwrap_or_else(|e| panic!("{round}: {e}"));
                assert_eq!(on_branch(&path).await, "feat", "{round}");
                assert_eq!(
                    upstream_of(&fx.clone, "feat").await,
                    ["upstream", "refs/pull/7/head", "-"],
                    "{round}"
                );
            }
        }

        const LENS: &str = "git@github.com:base/repo.git";

        /// Every row of the verdict, over config alone. The remotes: `origin` is the main
        /// repository, `fork` is alice's, `mirror` is the main path on another host.
        #[tokio::test]
        async fn whose_a_branch_is_follows_what_it_tracks() {
            let dir = tempfile::Builder::new()
                .prefix("gd-prc-wb-verdicts-")
                .tempdir()
                .expect("create temp dir");
            let repo = &dir.path().to_string_lossy().into_owned();
            run(repo, &["init", "-q", "-b", "main"]).await;
            for (remote, url) in [
                ("origin", LENS),
                ("fork", "git@github.com-work:alice/repo.git"),
                ("mirror", "https://mirror.invalid/base/repo"),
            ] {
                run(repo, &["remote", "add", remote, url]).await;
            }
            let alice = "https://github.com/alice/repo";
            let same = gh("feat", false, true, Some("base"));
            let fork = gh("feat", true, false, Some("alice"));
            let mr = gl("feat", true, Some("grp/proj"));
            let (named, ghost) = (fork_at(alice), HeadRepo::default());
            let (own, other, unknown) = (Whose::ThisPrs, Whose::Anothers, Whose::Unknown);
            type Row<'a> = (&'a PrCheckoutSource, &'a HeadRepo, &'a str, &'a str, Whose);
            let rows: &[Row] = &[
                // Where it is pushed, for the head's own name only.
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/main pushremote=fork",
                    own,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/main default=fork",
                    own,
                ),
                (&fork, &named, "feat", "default=fork", own),
                (
                    &fork,
                    &named,
                    "feat",
                    "pushremote=origin default=fork",
                    other,
                ),
                (
                    &fork,
                    &named,
                    "topic",
                    "remote=origin merge=refs/heads/main pushremote=fork",
                    unknown,
                ),
                // git asks no push default for a branch with a push remote of its own, one that
                // is nowhere included.
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/main pushremote= default=fork",
                    unknown,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/main pushremote=. default=fork",
                    unknown,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/main pushremote=origin default=fork",
                    other,
                ),
                (
                    &fork,
                    &ghost,
                    "feat",
                    "remote=origin merge=refs/heads/main pushremote=fork",
                    other,
                ),
                // Pushed elsewhere by its own setting, whatever it tracks. gh writes the remote of
                // the PR's own ref as `pushRemote` too, which says nothing.
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=fork merge=refs/heads/feat pushremote=origin",
                    other,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=fork merge=refs/heads/feat default=origin",
                    own,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=fork merge=refs/heads/feat pushremote=fork default=origin",
                    own,
                ),
                (
                    &fork,
                    &named,
                    "alice/feat",
                    "remote=fork merge=refs/heads/feat pushremote=origin",
                    own,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/feat pushremote=mirror",
                    other,
                ),
                (
                    &same,
                    &ghost,
                    "feat",
                    "remote=fork merge=refs/heads/feat pushremote=mirror",
                    other,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/pull/7/head pushremote=origin",
                    own,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/pull/7/head pushremote=mirror",
                    other,
                ),
                // No upstream.
                (&fork, &named, "feat", "", unknown),
                (&fork, &named, "feat", "remote=fork", unknown),
                (&fork, &named, "feat", "merge=refs/heads/feat", unknown),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=fork merge=refs/heads/x merge=refs/heads/feat",
                    unknown,
                ),
                // Of several merge values the first is the upstream.
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=fork merge=refs/heads/feat merge=refs/heads/x",
                    own,
                ),
                // A request's ref.
                (
                    &fork,
                    &ghost,
                    "feat",
                    "remote=origin merge=refs/pull/7/head",
                    own,
                ),
                (
                    &fork,
                    &named,
                    "alice/feat",
                    "remote=https://github.com/base/repo merge=refs/pull/7/head",
                    own,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=mirror merge=refs/pull/7/head",
                    other,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/pull/8/head",
                    other,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/merge-requests/7/head",
                    other,
                ),
                (
                    &mr,
                    &ghost,
                    "feat",
                    "remote=origin merge=refs/merge-requests/7/head",
                    own,
                ),
                (
                    &mr,
                    &ghost,
                    "feat",
                    "remote=origin merge=refs/pull/7/head",
                    other,
                ),
                // The head branch where the head is.
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=fork merge=refs/heads/feat",
                    own,
                ),
                (&fork, &named, "alice/feat", "remote=fork merge=feat", own),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=https://github.com/Alice/Repo.git merge=refs/heads/feat",
                    own,
                ),
                (
                    &same,
                    &ghost,
                    "feat",
                    "remote=origin merge=refs/heads/feat",
                    own,
                ),
                (
                    &same,
                    &ghost,
                    "base/feat",
                    "remote=origin merge=refs/heads/feat",
                    own,
                ),
                // Its own name anywhere else.
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/feat",
                    other,
                ),
                (
                    &fork,
                    &ghost,
                    "feat",
                    "remote=fork merge=refs/heads/feat",
                    other,
                ),
                (
                    &fork,
                    &named,
                    "alice/feat",
                    "remote=origin merge=refs/heads/alice/feat",
                    other,
                ),
                (
                    &same,
                    &ghost,
                    "feat",
                    "remote=mirror merge=refs/heads/feat",
                    other,
                ),
                (
                    &same,
                    &ghost,
                    "feat",
                    "remote=fork merge=refs/heads/feat",
                    other,
                ),
                // Anything else.
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=origin merge=refs/heads/main",
                    unknown,
                ),
                (
                    &fork,
                    &named,
                    "feat",
                    "remote=. merge=refs/heads/main",
                    unknown,
                ),
                (
                    &fork,
                    &named,
                    "alice/feat",
                    "remote=https://old.invalid/alice/x merge=refs/heads/feat",
                    unknown,
                ),
            ];
            let mut wrong = Vec::new();
            for (src, head, name, keys, want) in rows {
                let config = keys
                    .split_whitespace()
                    .map(|pair| pair.split_once('=').unwrap())
                    .map(|(key, value)| match key {
                        "default" => ("remote.pushdefault".to_string(), value.to_string()),
                        _ => (format!("branch.{name}.{key}"), value.to_string()),
                    })
                    .collect();
                let t = Tracking::of(repo, config, &[name]).await.unwrap();
                let wanted = Wanted {
                    repo_path: repo,
                    noun: "pull request",
                    src,
                    head,
                };
                let got = wanted.whose(&t, name);
                if got != *want {
                    wrong.push(format!("{name} [{keys}]: {got:?}, not {want:?}"));
                }
            }
            assert!(wrong.is_empty(), "{wrong:#?}");
        }

        /// One repository, however its address is spelled. `fork`: only a fork's compare
        /// lets an ssh host be an alias.
        #[test]
        fn one_repository_is_known_across_its_addresses() {
            let https = "https://github.com/me/repo";
            for (a, b, same, fork) in [
                (https, "https://github.com/me/repo.git", true, true),
                (https, "https://GitHub.com/Me/Repo/", true, true),
                (https, "https://me:token@github.com/me/repo", true, true),
                (https, "git@github.com:me/repo.git", true, true),
                (https, "ssh://git@github.com/me/repo.git", true, true),
                (https, "git@github.com-work:me/repo.git", false, true),
                (https, "ssh://git@github.com-work/me/repo", false, true),
                (https, "git@github.com:me/other.git", false, false),
                (https, "https://github.com/me/repository", false, false),
                (https, "https://mirror.invalid/me/repo", false, false),
                (https, "http://mirror.invalid/me/repo", false, false),
                ("git@a:up/repo", "git@b:up/repo", false, true),
                (https, "git@gitlab.com:me/repo.git", false, false),
                (https, "git@bitbucket.org:me/repo.git", false, false),
                // A forge's second ssh host is that forge, whatever ports are spelled.
                (
                    https,
                    "ssh://git@ssh.github.com:443/me/repo.git",
                    true,
                    true,
                ),
                (
                    "ssh://git@github.com:22/me/repo",
                    "ssh://git@ssh.github.com:443/me/repo",
                    true,
                    true,
                ),
                (
                    "git@gitlab.com:g/r",
                    "ssh://git@altssh.gitlab.com:443/g/r",
                    true,
                    true,
                ),
                (
                    "https://bitbucket.org/g/r",
                    "ssh://git@altssh.bitbucket.org:443/g/r",
                    true,
                    true,
                ),
                (
                    "git@gitlab.com:g/r",
                    "ssh://git@ssh.github.com:443/g/r",
                    false,
                    false,
                ),
                (
                    "ssh://git@altssh.gitlab.com:443/g/r",
                    "ssh://git@altssh.bitbucket.org:443/g/r",
                    false,
                    false,
                ),
                // Two spelled ssh ports are two servers; one alone says nothing.
                ("ssh://git@h:2222/g/r", "ssh://git@h:2200/g/r", false, false),
                ("ssh://git@a:2222/g/r", "ssh://git@b:2200/g/r", false, false),
                ("ssh://git@a:2222/g/r", "ssh://git@b:2222/g/r", false, true),
                (
                    "ssh://git@h:2222/g/r",
                    "ssh://git@H:2222/g/r.git",
                    true,
                    true,
                ),
                ("ssh://git@h:2222/g/r", "ssh://git@h/g/r", true, true),
                ("ssh://git@h:2222/g/r", "git@h:g/r", true, true),
                (
                    "git@github.com:me/repo",
                    "git@gitlab.com:me/repo",
                    false,
                    false,
                ),
                ("https://h:8443/g/r", "https://h/g/r", false, false),
                ("https://h:8443/g/r", "https://h:9443/g/r", false, false),
                ("https://h:8443/g/r", "https://H:8443/g/r.git", true, true),
                ("https://h:443/g/r", "https://h/g/r", true, true),
                ("http://h:80/g/r", "https://h/g/r", true, true),
                ("http://h/g/r", "https://h/g/r", true, true),
                ("https://[::1]:8443/g/r", "https://[::1]/g/r", false, false),
                ("https://h:8443/g/r", "ssh://git@h:2222/g/r", true, true),
                ("/srv/fork.git", "/srv/fork.git", true, true),
                ("/srv/fork.git", "/srv/forge.git", false, false),
                // A drive's letter is no host, so neither side can be an alias of it.
                (https, "C:/me/repo.git", false, false),
                ("git@work:me/repo.git", "C:/me/repo.git", false, false),
                ("C:/me/repo", "c:/me/repo.git", true, true),
                ("https://c/me/repo", "c:me/repo.git", true, true),
                (https, "c:me/repo.git", false, true),
            ] {
                for (a, b) in [(a, b), (b, a)] {
                    assert_eq!(same_repository_url(a, b, false), same, "{a} {b}");
                    assert_eq!(same_repository_url(a, b, true), fork, "{a} {b}, a fork");
                }
            }
            for path in ["C:/me/repo.git", r"C:\me\repo.git"] {
                assert!(!is_ssh_url(path), "{path}");
            }
        }

        /// The remote `name` at `url`, which it pushes to as well.
        fn at(name: &str, url: &str) -> Remote {
            Remote {
                name: name.into(),
                fetch: Some(url.into()),
                pushes: vec![url.into()],
            }
        }

        /// An `origin` with upstream's path on an ssh alias proves nothing for upstream's own
        /// PR, whose compare takes no alias.
        #[test]
        fn an_ssh_origin_with_upstreams_path_is_not_upstream() {
            let src = upstream_pr(false, Some("base"));
            let head = HeadRepo::default();
            let wanted = Wanted {
                repo_path: "",
                noun: "pull request",
                src: &src,
                head: &head,
            };
            for (origin, want) in [
                ("git@github.com-work:base/repo.git", Whose::Anothers),
                (LENS, Whose::ThisPrs),
            ] {
                let t = Tracking {
                    config: vec![
                        ("branch.feat.remote".into(), "origin".into()),
                        ("branch.feat.merge".into(), "refs/heads/feat".into()),
                    ],
                    remotes: vec![
                        at("origin", origin),
                        at("upstream", "https://github.com/base/repo"),
                    ],
                    addresses: vec![],
                };
                assert_eq!(wanted.whose(&t, "feat"), want, "{origin}");
            }
        }

        /// git's own listing: several push addresses, a partial clone, an address with the
        /// kinds' words in it, and remotes without one.
        #[test]
        fn a_listing_of_remotes_is_read_whole_or_refused() {
            let listing = "alice\thttps://github.com/alice/r.git (fetch)
alice\thttps://github.com/me/r.git (push)
alice\tgit@github.com:alice/r.git (push)
nourl\t
part\thttps://p.invalid/x.git (fetch) [blob:none]
part\thttps://p.invalid/x.git (push)
ponly\t
ponly\thttps://p.invalid/y.git (push)
sp\tC:/a b/c (fetch) [x] (fetch)
sp\tC:/a b/c (push) x.git (push)
";
            let remote = |name: &str, fetch: Option<&str>, pushes: &[&str]| Remote {
                name: name.into(),
                fetch: fetch.map(str::to_string),
                pushes: pushes.iter().map(|at| at.to_string()).collect(),
            };
            let part = "https://p.invalid/x.git";
            let want = [
                remote(
                    "alice",
                    Some("https://github.com/alice/r.git"),
                    &["https://github.com/me/r.git", "git@github.com:alice/r.git"],
                ),
                remote("nourl", None, &[]),
                remote("part", Some(part), &[part]),
                remote("ponly", None, &["https://p.invalid/y.git"]),
                remote(
                    "sp",
                    Some("C:/a b/c (fetch) [x]"),
                    &["C:/a b/c (push) x.git"],
                ),
            ];
            let got = parse_remotes(listing).unwrap();
            assert_eq!(got, want);
            assert_eq!(got[1].address(), "nourl");
            assert_eq!(parse_remotes("").unwrap(), []);
            for line in [
                "https://u:secret@h.invalid/r (fetch)",
                "alice\thttps://u:secret@h.invalid/r",
                "alice\thttps://u:secret@h.invalid/r (pull)",
                "alice\thttps://u:secret@h.invalid/r (push) [blob:none]",
            ] {
                let err = parse_remotes(&format!("{listing}{line}\n")).unwrap_err();
                assert!(!err.to_string().contains("secret"), "{err}");
            }
        }

        /// A remote pushes to the head only where every push address is the head's repository by
        /// itself and all of them are one place, whatever the remote fetches from.
        #[test]
        fn a_push_of_several_addresses_names_one_repository_or_nothing() {
            let base = "https://github.com/base/r";
            let alice = "https://github.com/alice/r";
            let work = "git@work:base/r";
            let gitlab = "https://gitlab.com/base/r";
            for (fetch, pushes, head, want) in [
                (base, &[base][..], base, true),
                (base, &[base], alice, false),
                (base, &["git@github.com:base/r.git", base], base, true),
                (base, &[alice], alice, true),
                (base, &[alice], base, false),
                (base, &[alice, "git@github.com:alice/r.git"], alice, true),
                (base, &[alice, base], base, false),
                (base, &[alice, base], alice, false),
                (base, &[base, alice], base, false),
                (base, &[alice, "https://github.com/carol/r"], alice, false),
                // What it fetches from can be either forge, but what it pushes to is one.
                (work, &[gitlab], base, false),
                (work, &[gitlab], gitlab, true),
                (work, &[base], base, true),
                (work, &[work], base, true),
                (work, &[work, base], base, true),
                // The first can be either host's alias, but the second is another forge.
                (base, &[work, gitlab], base, false),
                (base, &[work, gitlab], gitlab, true),
                // The alias can be either forge, but never both.
                (work, &[base, gitlab], work, false),
                (work, &[work, base, gitlab], work, false),
                (base, &[], base, false),
                (base, &["fork"], base, false),
            ] {
                let mut remote = at("fork", fetch);
                remote.pushes = pushes.iter().map(|at| at.to_string()).collect();
                let t = Tracking {
                    config: vec![],
                    remotes: vec![remote],
                    addresses: vec![],
                };
                let (src, head) = (alices(), fork_at(head));
                let wanted = Wanted {
                    repo_path: "",
                    noun: "pull request",
                    src: &src,
                    head: &head,
                };
                let row = format!("{fetch} {pushes:?} {:?}", head.url);
                assert_eq!(wanted.pushes_to_head(&t, "fork"), want, "{row}");
                // An address git listed nothing for proves nothing.
                assert!(!wanted.pushes_to_head(&t, alice), "{row}");
            }
        }

        /// `origin` lends the user's own fork its address from before a rename, never its host:
        /// behind an ssh alias that can be any.
        #[test]
        fn an_ssh_origin_stands_for_no_other_forge() {
            let origin = "git@work:me/before";
            let src = upstream_pr(true, Some("me"));
            let head = HeadRepo {
                origin: Some(origin.into()),
                ..fork_at("https://github.com/me/repo")
            };
            let wanted = Wanted {
                repo_path: "",
                noun: "pull request",
                src: &src,
                head: &head,
            };
            let t = Tracking {
                config: vec![],
                remotes: vec![
                    at("origin", origin),
                    at("lab", "https://gitlab.com/me/before"),
                    at("same", "https://github.com/me/repo.git"),
                ],
                addresses: vec![],
            };
            for (remote, want) in [("origin", true), ("lab", false), ("same", true)] {
                assert_eq!(wanted.is_heads(&t, remote), want, "{remote}");
                assert_eq!(wanted.pushes_to_head(&t, remote), want, "{remote}");
            }
        }

        /// The parser's lines are what this git prints.
        #[tokio::test]
        async fn remotes_are_read_with_every_push_address_and_rewrite() {
            let fx = forge_fixture("wb-remotes").await;
            run(&fx.clone, &["remote", "remove", "origin"]).await;
            for (key, value) in [
                ("remote.alice.url", "https://h.invalid/alice/r.git"),
                ("remote.alice.pushurl", "ssh://h.invalid/a b (push) c"),
                ("remote.alice.pushurl", "https://h.invalid/me/r.git"),
                ("remote.nourl.prune", "true"),
                ("remote.part.url", "short:alice/r"),
                ("remote.part.partialclonefilter", "blob:none"),
                ("url.https://h.invalid/.insteadOf", "short:"),
                ("url.git@h.invalid:.pushInsteadOf", "short:"),
            ] {
                run(&fx.clone, &["config", "--add", key, value]).await;
            }
            let raw = ["short:carol/r", "alice/no-url"].map(String::from);
            let (mut got, read) = read_remotes(&fx.clone, "unused-", &raw).await.unwrap();
            // git doesn't say in which order it lists one remote's push addresses.
            got[0].pushes.sort_unstable();
            let remote = |name: &str, fetch: Option<&str>, pushes: &[&str]| Remote {
                name: name.into(),
                fetch: fetch.map(str::to_string),
                pushes: pushes.iter().map(|at| at.to_string()).collect(),
            };
            let alice = "https://h.invalid/alice/r.git";
            let want = [
                remote(
                    "alice",
                    Some(alice),
                    &["https://h.invalid/me/r.git", "ssh://h.invalid/a b (push) c"],
                ),
                remote("nourl", None, &[]),
                remote(
                    "part",
                    Some("https://h.invalid/alice/r"),
                    &["git@h.invalid:alice/r"],
                ),
            ];
            assert_eq!(got, want);
            let addresses = [
                remote(
                    &raw[0],
                    Some("https://h.invalid/carol/r"),
                    &["git@h.invalid:carol/r"],
                ),
                remote(&raw[1], Some(&raw[1]), &[&raw[1]]),
            ];
            assert_eq!(read, addresses);
            let shown = ["remote", "get-url", "nourl"];
            assert_eq!(run(&fx.clone, &shown).await.trim(), got[1].address());
        }

        /// The addresses are read anew: neither the plan nor the checkout acts on one that the
        /// app's own cache still holds from before a `git remote set-url`.
        #[tokio::test]
        async fn an_address_changed_since_the_last_plan_is_followed() {
            const HOST: &str = "github.com";
            for (row, lens, owner, remote, was, lands) in [
                ("the fork's", None, "alice", "alice", "alice", "alice/feat"),
                ("own", Some("upstream"), "me", "origin", "me", "me/feat"),
            ] {
                let fx = forge_fixture("wb-moved-url").await;
                hosted(&fx, HOST, lens).await;
                let was = address(HOST, was);
                if remote == "alice" {
                    run(&fx.clone, &["remote", "add", remote, &was]).await;
                }
                branch_with(&fx.clone, "feat", &tracks(remote, "refs/heads/feat")).await;
                let before = kept(&fx.clone, "feat").await;
                let from = FetchFrom::Remote(base_of(lens));
                let ours = SourceRef::PullHead(7);
                let src = source("feat", true, false, Some(owner), from, ours);
                let got = plan(&fx, lens, page(&src)).await.unwrap();
                assert_eq!(got.lands_on.as_deref(), Some("feat"), "{row}");

                let now = address(HOST, "carol");
                run(&fx.clone, &["remote", "set-url", remote, &now]).await;
                crate::git::remote::cache_stale_remote_url(&fx.clone, remote, &was);
                let got = plan(&fx, lens, page(&src)).await.unwrap();
                assert_eq!(got.lands_on.as_deref(), Some(lands), "{row}");
                let slug = format!("{owner}/repo");
                let unnamed = |_| std::future::ready(None);
                let head = fork_repo(&fx.clone, Some(&slug), base_of(lens), unnamed).await;
                let got = go(&fx, "GitHub", &src, &head.unwrap()).await;
                landed(&fx, got, lands, row).await;
                assert_eq!(kept(&fx.clone, "feat").await, before, "{row}");
            }
        }

        /// The provider and the repository's name are read through the app's cache, which a
        /// press fills anew first; what isn't there any more is git's own error, never an old
        /// address.
        #[tokio::test]
        async fn a_press_reads_the_addresses_anew() {
            use crate::forge::detect_non_github;
            use crate::git::remote::cache_stale_remote_url;
            use crate::github::gh_lens_slug;
            let fx = forge_fixture("wb-anew").await;
            let repo = fx.clone.as_str();
            hosted(&fx, "github.com", Some("upstream")).await;
            let (origin, base) = (Some("me/repo"), Some("base/repo"));
            let make_stale = || {
                for remote in ["origin", "upstream"] {
                    cache_stale_remote_url(repo, remote, "https://gitlab.com/before/repo");
                }
            };
            make_stale();
            assert!(detect_non_github(repo).await.is_some(), "premise: cached");
            // GitLab names no fork's owner, so its plan would land nowhere.
            let src = upstream_pr(true, Some("alice"));
            let got = plan(&fx, Some("upstream"), page(&src)).await.unwrap();
            assert_eq!(got.lands_on.as_deref(), Some("alice/feat"));

            for lens in [None, Some("origin"), Some("upstream")] {
                make_stale();
                read_addresses_anew(repo, lens).await.unwrap();
                assert!(detect_non_github(repo).await.is_none(), "{lens:?}");
                assert_eq!(gh_lens_slug(repo, None).await.ok().as_deref(), origin);
            }
            assert_eq!(
                gh_lens_slug(repo, Some("upstream")).await.ok().as_deref(),
                base
            );

            make_stale();
            for remote in ["origin", "upstream"] {
                run(repo, &["remote", "remove", remote]).await;
            }
            read_addresses_anew(repo, Some("upstream")).await.unwrap();
            for lens in [None, Some("upstream")] {
                let got = gh_lens_slug(repo, lens).await;
                assert!(
                    matches!(got, Err(AppError::Git { .. })),
                    "{lens:?}: {got:?}"
                );
            }
        }

        /// Every press fills the cache before it asks for the provider or the repository's name.
        #[test]
        fn every_press_reads_the_addresses_before_the_provider() {
            let first = |s: &Scan| -> Result<(), String> {
                let anew = s.calls("read_addresses_anew").filter(|c| {
                    let lens = [["&repo_path", "lens"], ["&repo_path", "lens.as_deref()"]];
                    c.chain_names() == ["await", "?"] && lens.iter().any(|args| c.args_are(args))
                });
                let Some(anew) = anew.first() else {
                    return Err("reads the addresses".into());
                };
                let readers = ["detect_non_github", "gh_lens_slug", "checkout_source"];
                for name in readers {
                    let reads = s.reach(name);
                    let early = reads.iter().any(|c| c.at().start < anew.at().start);
                    if early {
                        return Err(format!("before {name}"));
                    }
                }
                Ok(())
            };
            let here = include_str!("pr_checkout.rs");
            let github = include_str!("../github/pr.rs");
            for (file, text, name) in [
                ("git/pr_checkout.rs", here, "native_pr_checkout"),
                ("git/pr_checkout.rs", here, "native_pr_checkout_worktree"),
                ("git/pr_checkout.rs", here, "pr_checkout_plan"),
                ("github/pr.rs", github, "gh_pr_checkout_worktree"),
            ] {
                let scan = Scan::of_fn(file, text, name);
                assert_eq!(first(&scan), Ok(()), "{name}");
                let body = open_text(&scan);
                let without = body.replacen("read_addresses_anew(", "other(", 1);
                flips(&first, &scan, &without, name, "reads the addresses");
                let early = "let early = crate::forge::detect_non_github(&repo_path).await;";
                let early = prepended(scan.label(), &body, early);
                flips(&first, &scan, &early, name, "before detect_non_github");
            }
        }

        /// A config listing splits at each entry's first newline; a branch name keeps its
        /// case and dots, and a valueless key reads as empty.
        #[test]
        fn a_config_listing_keeps_branch_names_exact() {
            let t = Tracking {
                config: parse_config_listing(
                    "branch.Feat.v1.remote\norigin\0branch.Feat.v1.merge\nrefs/heads/a\0core.bare\0remote.pushdefault\nx\0remote.pushdefault\ny\0",
                ),
                remotes: vec![],
                addresses: vec![],
            };
            let want = Some(("origin", "refs/heads/a"));
            assert_eq!(t.upstream("Feat.v1"), want);
            assert_eq!(t.upstream("feat.v1"), None);
            assert_eq!(t.push_default(), Some("y"));
        }
    }
}
