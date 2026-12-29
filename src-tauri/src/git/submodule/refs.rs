use super::*;

/// Each ref list's cap.
const SUBMODULE_REFS_CAP: usize = 500;

/// One ref of the submodule's, for the commit picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleRef {
    /// The full ref name, the only spelling a rev argument takes.
    pub rev: String,
    /// `rev` with exactly its `refs/heads/`, `refs/remotes/` or `refs/tags/` stripped.
    pub name: String,
    /// The commit it reaches, an annotated tag peeled.
    pub sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleRefs {
    /// Anything but `Ok`: no git ran inside the folder and every list is empty.
    pub checkout: SubmoduleCheckout,
    pub reason: Option<String>,
    /// The parent index's stage-0 gitlink; None = the path has none.
    pub pointer: Option<String>,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub shallow: Option<bool>,
    /// The listed ref `submodule update --remote` follows; None when it isn't listed
    /// or a read behind it failed.
    pub default_rev: Option<String>,
    pub branches: Vec<SubmoduleRef>,
    pub remote_branches: Vec<SubmoduleRef>,
    pub tags: Vec<SubmoduleRef>,
    /// A list was cut at its cap.
    pub truncated: bool,
    /// Refs skipped because they name an object the submodule's store lacks.
    pub broken_refs: u32,
}

/// The submodule's branches, remote branches and tags for the commit picker, with
/// the pointer, checkout and default the picker opens on. Read-only and lock-free.
#[tauri::command]
pub async fn git_submodule_refs(repo_path: String, path: String) -> AppResult<SubmoduleRefs> {
    git_submodule_refs_core(&repo_path, &path).await
}

pub(crate) async fn git_submodule_refs_core(
    repo_path: &str,
    path: &str,
) -> AppResult<SubmoduleRefs> {
    submodule_refs_capped(repo_path, path, SUBMODULE_REFS_CAP).await
}

/// The listing reads no object: the object-atom form exits 128 on a ref naming a
/// missing object and lists nothing, while this one lists it and one batch-check
/// sorts it out (measured). A failed remotes read fails the listing: a guessed
/// split would leak session branches.
pub(super) async fn submodule_refs_capped(
    repo_path: &str,
    path: &str,
    cap: usize,
) -> AppResult<SubmoduleRefs> {
    validate_repo_relative(path, "submodule path")?;
    let spec = crate::git::pathspec::literal(path);
    let pointer = index_gitlink(repo_path, path, &spec).await?;
    let (child, gate) = pick_gate(repo_path, path).await;
    let mut refs = SubmoduleRefs {
        checkout: gate.checkout,
        reason: gate.reason,
        pointer,
        head: None,
        branch: None,
        detached: false,
        shallow: None,
        default_rev: None,
        branches: Vec::new(),
        remote_branches: Vec::new(),
        tags: Vec::new(),
        truncated: false,
        broken_refs: 0,
    };
    let (Some(child), SubmoduleCheckout::Ok) = (child, refs.checkout) else {
        return Ok(refs);
    };
    (refs.head, refs.branch, refs.detached) = (gate.head, gate.branch, gate.detached);

    let remotes = child_remotes(&child).await?;
    let listed = child
        .read(&[
            "for-each-ref",
            "--sort=-version:refname",
            "--format=%(refname)%00%(objectname)%00%(symref)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ])
        .await?
        .exit_verdict()?
        .stdout_lossy();
    let mut rows = Vec::new();
    let mut symrefs = Vec::new();
    for line in listed.lines() {
        let mut fields = line.split('\0');
        let (Some(rev), Some(oid)) = (fields.next(), fields.next()) else {
            continue;
        };
        let symref = fields.next().unwrap_or("");
        // A name with no exact spelling here would be offered as a rev git can't take.
        if rev.is_empty() || rev.contains(LOSSY) || symref.contains(LOSSY) {
            continue;
        }
        if !symref.is_empty() {
            symrefs.push((rev.to_string(), symref.to_string()));
        } else if is_full_oid(oid) {
            rows.push((rev.to_string(), oid.to_string()));
        } else {
            refs.broken_refs += 1;
        }
    }

    // Two lines per ref: the object itself (`missing` = a broken ref), then its commit
    // (a tag peeled; anything but a commit is dropped).
    let typed = if rows.is_empty() {
        String::new()
    } else {
        let input: String = rows
            .iter()
            .map(|(_, oid)| format!("{oid}\n{oid}^{{commit}}\n"))
            .collect();
        child
            .run_env(
                &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
                Some(&input),
                &NO_LAZY_FETCH,
                DEFAULT_TIMEOUT,
            )
            .await?
            .exit_verdict()?
            .stdout_lossy()
    };
    let lines: Vec<&str> = typed.lines().collect();
    if lines.len() != rows.len() * 2 {
        return Err(AppError::Command(
            "Git returned an unreadable object list.".into(),
        ));
    }
    let mut tags = Vec::new();
    for ((rev, _), pair) in rows.into_iter().zip(lines.chunks(2)) {
        if pair[0].ends_with(" missing") {
            refs.broken_refs += 1;
            continue;
        }
        let Some(sha) = pair[1]
            .strip_suffix(" commit")
            .filter(|sha| is_full_oid(sha))
        else {
            continue;
        };
        let sha = sha.to_string();
        if let Some(name) = rev.strip_prefix("refs/heads/") {
            if !name.is_empty() && !crate::git::branches::is_session_branch_name(name) {
                let name = name.to_string();
                refs.branches.push(SubmoduleRef { rev, name, sha });
            }
        } else if let Some(name) = rev.strip_prefix("refs/remotes/") {
            let offered = split_remote_ref(name, &remotes).is_some_and(|(_, branch_name)| {
                branch_name != "HEAD" && !crate::git::branches::is_session_branch_name(branch_name)
            });
            if offered {
                let name = name.to_string();
                refs.remote_branches.push(SubmoduleRef { rev, name, sha });
            }
        } else if let Some(name) = rev.strip_prefix("refs/tags/") {
            if !name.is_empty() {
                let name = name.to_string();
                tags.push(SubmoduleRef { rev, name, sha });
            }
        }
    }
    refs.tags = tags;
    refs.branches.sort_by(|a, b| a.name.cmp(&b.name));
    refs.remote_branches.sort_by(|a, b| a.name.cmp(&b.name));
    for list in [
        &mut refs.branches,
        &mut refs.remote_branches,
        &mut refs.tags,
    ] {
        if list.len() > cap {
            list.truncate(cap);
            refs.truncated = true;
        }
    }
    refs.shallow = submodule_is_shallow(&child).await;
    refs.default_rev = default_rev(
        repo_path,
        path,
        &child,
        refs.branch.as_deref(),
        &refs.remote_branches,
        &symrefs,
    )
    .await;
    Ok(refs)
}

/// What `submodule update --remote` follows: `<b>` = the parent's
/// `submodule.<name>.branch`, else `.gitmodules`' (`.` = the parent's branch); `<r>`
/// = [`followed_remote`]. With `<b>`, the listed
/// `refs/remotes/<r>/<b>`; without, the listed target of `refs/remotes/<r>/HEAD`.
/// None when that isn't listed or any read behind it failed.
async fn default_rev(
    repo_path: &str,
    path: &str,
    child: &ChildRepo,
    branch: Option<&str>,
    remote_branches: &[SubmoduleRef],
    symrefs: &[(String, String)],
) -> Option<String> {
    let entries = gitmodules_entries(repo_path).await.ok()?;
    let (name, listed_branch, url) = match entries.get(path) {
        Some(entry) => (
            entry.name.clone(),
            entry.branch.clone(),
            Some(entry.url.as_str()).filter(|url| !url.is_empty()),
        ),
        None => (path.to_string(), None, None),
    };
    let configured = config_get(repo_path, &format!("submodule.{name}.branch")).await?;
    let followed = match configured.or(listed_branch) {
        Some(dot) if dot == "." => Some(
            crate::git::branches::current_branch_name(repo_path)
                .await
                .ok()??,
        ),
        other => other,
    };
    let remote = followed_remote(repo_path, child, url, branch).await?;
    let rev = match followed {
        Some(followed) => format!("refs/remotes/{remote}/{followed}"),
        None => {
            let remote_head = format!("refs/remotes/{remote}/HEAD");
            symrefs
                .iter()
                .find(|(rev, _)| *rev == remote_head)?
                .1
                .clone()
        }
    };
    remote_branches
        .iter()
        .any(|listed| listed.rev == rev)
        .then_some(rev)
}

/// The remote `submodule update --remote` reads, in git's order
/// (`get_default_remote_submodule`, builtin/submodule--helper.c v2.51.1): the first
/// remote in git's registration order, one of whose URLs (insteadOf applied) is exactly the
/// `.gitmodules` URL, a relative one resolved against the parent's default remote;
/// else `branch.<b>.remote`; else the sole remote; else `origin`. A branch name with
/// no exact spelling would ask about another key, so it skips that step. None when a
/// read failed.
async fn followed_remote(
    repo_path: &str,
    child: &ChildRepo,
    url: Option<&str>,
    branch: Option<&str>,
) -> Option<String> {
    if let Some(url) = url {
        let url = match strip_dot_slash(url, true).or(strip_dot_dot_slash(url, true)) {
            Some(_) => relative_url(&parent_default_remote_url(repo_path).await?, url)?,
            None => url.to_string(),
        };
        // git registers a remote at its first `remote.<name>.<key>` of ANY key, in config
        // order (remote.c `make_remote`, v2.51.1: `remote_state->remotes[remote_state->
        // remotes_nr++] = ret;` on first sight), and `repo_remote_from_url` returns the
        // first registered one where `remote_has_url` holds. The name runs to the LAST
        // dot; a two-part key (`remote.pushDefault`) names none, and `handle_config`
        // skips a name starting with '/'.
        let keys = ["config", "-z", "--name-only", "--get-regexp", r"^remote\."];
        let keys = config_answer(child.read(&keys).await.ok()?).ok()?;
        let keys = keys.map(|out| out.stdout_lossy()).unwrap_or_default();
        let mut names: Vec<&str> = Vec::new();
        for key in keys.split('\0') {
            let name = key
                .strip_prefix("remote.")
                .and_then(|k| k.rsplit_once('.'))
                .map(|(name, _)| name);
            if let Some(name) =
                name.filter(|n| !n.starts_with('/') && !n.contains(LOSSY) && !names.contains(n))
            {
                names.push(name);
            }
        }
        let read = |args: Vec<String>| async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            child.read(&args).await
        };
        if let Some(name) = remote_with_url(&names, &url, read).await? {
            return Some(name);
        }
    }
    if let Some(branch_name) = branch.filter(|name| !name.contains(LOSSY)) {
        let key = format!("branch.{branch_name}.remote");
        if let Some(remote) = child_config_get(child, &key).await? {
            return Some(remote);
        }
    }
    Some(match child_remotes(child).await.ok()?.as_slice() {
        [sole] => sole.clone(),
        _ => "origin".to_string(),
    })
}

/// The first of `names` (git's registration order) that `repo_remote_from_url` would
/// return for `url`: one whose URL list, insteadOf applied, holds it exactly
/// (`remote_has_url`, remote.c v2.51.1). Some(None) when none does; None when a read
/// failed. `read` runs git in the submodule.
async fn remote_with_url<F, Fut>(names: &[&str], url: &str, read: F) -> Option<Option<String>>
where
    F: Fn(Vec<String>) -> Fut,
    Fut: std::future::Future<Output = AppResult<GitOutput>>,
{
    let argv = |args: &[&str]| -> Vec<String> { args.iter().map(|a| a.to_string()).collect() };
    for &name in names {
        let listed = read(argv(&["remote", "get-url", "--all", name]))
            .await
            .ok()?;
        // `remote get-url` exits 2 exactly for a remote with no key in this repository's
        // own config (`remote_is_configured(remote, 1)`), which git's walk still
        // registers; `ls-remote --get-url` reads it, but prints only its first URL.
        let outside = listed.code == 2;
        let urls: Vec<String> = if outside {
            let first = read(argv(&["ls-remote", "--get-url", name])).await.ok()?;
            vec![single_value(&first.exit_verdict().ok()?.stdout_lossy()).to_string()]
        } else {
            let listed = listed.exit_verdict().ok()?.stdout_lossy();
            listed.lines().map(str::to_string).collect()
        };
        let matched = urls.iter().any(|listed| listed == url);
        if !matched && !outside {
            continue;
        }
        // Both print a URL-less remote's own name, a URL git's walk never compares.
        let key = format!("remote.{name}.url");
        let raw = read(argv(&["config", "-z", "--get-all", &key]))
            .await
            .ok()?;
        let count = config_answer(raw)
            .ok()?
            .map_or(0, |out| out.stdout.iter().filter(|&&b| b == 0).count());
        match (matched, count) {
            (_, 0) | (false, 1) => continue,
            (true, _) => return Some(Some(name.to_string())),
            // A URL past the first one `ls-remote` prints can't be compared.
            (false, _) => return None,
        }
    }
    Some(None)
}

/// The URL `resolve_relative_url` (helper.c v2.51.1) resolves a relative `.gitmodules`
/// URL against: the parent's default remote's `remote.<r>.url`, else git's cwd, which
/// is the toplevel here, in git's spelling.
async fn parent_default_remote_url(repo_path: &str) -> Option<String> {
    let branch = crate::git::branches::current_branch_name(repo_path)
        .await
        .ok()?;
    let configured = match branch {
        Some(branch) => config_get(repo_path, &format!("branch.{branch}.remote")).await?,
        None => None,
    };
    let remote = match configured {
        Some(remote) => remote,
        None => {
            let listed = run_git(Some(repo_path), &["remote"], DEFAULT_TIMEOUT)
                .await
                .ok()?;
            let listed = listed.stdout_lossy();
            let names: Vec<&str> = listed
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect();
            match names.as_slice() {
                [sole] => sole.to_string(),
                _ => "origin".to_string(),
            }
        }
    };
    if let Some(url) = config_get(repo_path, &format!("remote.{remote}.url")).await? {
        return Some(url);
    }
    let top = ["rev-parse", "--show-toplevel"];
    let top = run_git(Some(repo_path), &top, DEFAULT_TIMEOUT).await.ok()?;
    Some(single_value(&top.stdout_lossy()).to_string())
}

/// git's directory separators: `\` too on Windows, and on every platform when
/// `xplatform`.
fn is_dir_sep(c: char, xplatform: bool) -> bool {
    c == '/' || ((xplatform || cfg!(windows)) && c == '\\')
}

fn strip_dot_slash(s: &str, xplatform: bool) -> Option<&str> {
    let rest = s.strip_prefix('.')?;
    rest.starts_with(|c| is_dir_sep(c, xplatform))
        .then(|| &rest[1..])
}

fn strip_dot_dot_slash(s: &str, xplatform: bool) -> Option<&str> {
    let rest = s.strip_prefix("..")?;
    rest.starts_with(|c| is_dir_sep(c, xplatform))
        .then(|| &rest[1..])
}

fn has_dos_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    cfg!(windows) && b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// remote.c `url_is_local_not_ssh` (v2.51.1).
fn url_is_local_not_ssh(url: &str) -> bool {
    match (url.find(':'), url.find('/')) {
        (None, _) => true,
        (Some(colon), Some(slash)) if slash < colon => true,
        _ => has_dos_drive_prefix(url),
    }
}

fn is_absolute_path(path: &str) -> bool {
    path.starts_with(|c| is_dir_sep(c, false)) || has_dos_drive_prefix(path)
}

/// remote.c `relative_url` (v2.51.1) with no `up_path`: `url` resolved against
/// `remote_url`. None where git dies (a component it can't strip).
fn relative_url(remote_url: &str, url: &str) -> Option<String> {
    if !url_is_local_not_ssh(url) || is_absolute_path(url) {
        return Some(url.to_string());
    }
    let mut remote = remote_url.to_string();
    if remote.ends_with(|c| is_dir_sep(c, false)) {
        remote.pop();
    }
    let is_relative = url_is_local_not_ssh(&remote) && !is_absolute_path(&remote);
    if is_relative
        && strip_dot_slash(&remote, false).is_none()
        && strip_dot_dot_slash(&remote, false).is_none()
    {
        remote = format!("./{remote}");
    }
    let mut url = url;
    let mut colonsep = false;
    loop {
        if let Some(rest) = strip_dot_dot_slash(url, false) {
            url = rest;
            // chop_last_dir: the last separator, else the last colon, else `.`.
            if let Some(at) = remote.rfind(|c| is_dir_sep(c, false)) {
                remote.truncate(at);
            } else if let Some(at) = remote.rfind(':') {
                remote.truncate(at);
                colonsep = true;
            } else if is_relative || remote == "." {
                return None;
            } else {
                remote = ".".into();
            }
        } else if let Some(rest) = strip_dot_slash(url, false) {
            url = rest;
        } else {
            break;
        }
    }
    let mut out = format!("{remote}{}{url}", if colonsep { ':' } else { '/' });
    if url.ends_with('/') {
        out.pop();
    }
    Some(match strip_dot_slash(&out, false) {
        Some(rest) => rest.to_string(),
        None => out,
    })
}

/// A remote-tracking ref past `refs/remotes/`, split at the longest configured remote
/// followed by `/`, else at the first `/`; None when either side would be empty. The
/// rule of git::branches' private `split_remote_tracking`, so both lists hide the same
/// session branches.
fn split_remote_ref<'a>(rest: &'a str, remotes: &[String]) -> Option<(&'a str, &'a str)> {
    let mut slash = rest.find('/')?;
    for remote in remotes {
        if remote.len() > slash
            && rest
                .strip_prefix(remote.as_str())
                .is_some_and(|tail| tail.starts_with('/'))
        {
            slash = remote.len();
        }
    }
    let (remote, name) = (&rest[..slash], &rest[slash + 1..]);
    (!remote.is_empty() && !name.is_empty()).then_some((remote, name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use crate::git::submodule::tests::{
        child_at, commit_in, ghost_remote_ref, git, git_path, gitlink_fixture, head_of,
        host_with_submodule, seed_repo, sub_dir,
    };

    fn revs(list: &[SubmoduleRef]) -> Vec<&str> {
        list.iter().map(|listed| listed.rev.as_str()).collect()
    }

    #[tokio::test]
    async fn submodule_refs_lists_full_refs_and_hides_session_branches() {
        let (_dir, host, dep) = host_with_submodule("refs-list").await;
        let sub = sub_dir(&host);
        for branch_name in ["feature", "gd/session/x"] {
            git(&dep, &["branch", branch_name]).await;
        }
        git(&sub, &["fetch", "-q", "origin"]).await;
        for branch_name in ["gd/session/x", "local-only"] {
            git(&sub, &["branch", branch_name]).await;
        }
        git(&sub, &["tag", "v1"]).await;
        git(
            &sub,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "tag",
                "-a",
                "v2",
                "-m",
                "v2",
            ],
        )
        .await;
        let sha = head_of(&sub).await;
        let refs = git_submodule_refs_core(&host, "libs/dep").await.unwrap();
        assert_eq!(refs.checkout, SubmoduleCheckout::Ok);
        assert_eq!(
            revs(&refs.branches),
            ["refs/heads/local-only", "refs/heads/main"]
        );
        assert_eq!(
            revs(&refs.remote_branches),
            ["refs/remotes/origin/feature", "refs/remotes/origin/main"]
        );
        assert_eq!(revs(&refs.tags), ["refs/tags/v2", "refs/tags/v1"]);
        let names: Vec<&str> = refs
            .remote_branches
            .iter()
            .map(|listed| listed.name.as_str())
            .collect();
        assert_eq!(names, ["origin/feature", "origin/main"]);
        assert_eq!(refs.branches[1].name, "main");
        assert_eq!(refs.tags[0].name, "v2");
        let every = [&refs.branches, &refs.remote_branches, &refs.tags];
        assert!(
            every
                .iter()
                .flat_map(|list| list.iter())
                .all(|listed| listed.sha == sha),
            "an annotated tag reads as its commit"
        );
        assert_eq!(refs.pointer.as_deref(), Some(sha.as_str()));
        assert_eq!(refs.head.as_deref(), Some(sha.as_str()));
        assert_eq!(refs.branch.as_deref(), Some("main"));
        assert!(!refs.detached);
        assert_eq!(refs.shallow, Some(false));
        assert_eq!(
            refs.default_rev.as_deref(),
            Some("refs/remotes/origin/main")
        );
        assert!(!refs.truncated);
        assert_eq!(refs.broken_refs, 0);
    }

    #[tokio::test]
    async fn submodule_refs_skips_a_ref_naming_a_missing_object() {
        let (_dir, host, _dep) = host_with_submodule("refs-broken").await;
        ghost_remote_ref(&sub_dir(&host)).await;
        let refs = git_submodule_refs_core(&host, "libs/dep").await.unwrap();
        assert_eq!(refs.broken_refs, 1);
        assert_eq!(revs(&refs.branches), ["refs/heads/main"]);
        assert_eq!(revs(&refs.remote_branches), ["refs/remotes/origin/main"]);
    }

    #[tokio::test]
    async fn submodule_refs_cuts_each_list_at_the_cap() {
        let (_dir, host, _dep) = host_with_submodule("refs-cap").await;
        let sub = sub_dir(&host);
        for tag in ["v1", "v2", "v10"] {
            git(&sub, &["tag", tag]).await;
        }
        for branch_name in ["b", "a"] {
            git(&sub, &["branch", branch_name]).await;
        }
        let refs = submodule_refs_capped(&host, "libs/dep", 2).await.unwrap();
        assert!(refs.truncated);
        assert_eq!(revs(&refs.tags), ["refs/tags/v10", "refs/tags/v2"]);
        assert_eq!(revs(&refs.branches), ["refs/heads/a", "refs/heads/b"]);
        assert_eq!(revs(&refs.remote_branches), ["refs/remotes/origin/main"]);
        let full = git_submodule_refs_core(&host, "libs/dep").await.unwrap();
        assert!(!full.truncated);
        assert_eq!(full.tags.len(), 3);
        assert_eq!(full.branches.len(), 3);
    }

    /// The same table as git::branches' `split_remote_tracking` test.
    #[test]
    fn submodule_remote_refs_split_at_the_longest_configured_remote() {
        type Case<'a> = (&'a str, &'a [String], Option<(&'a str, &'a str)>);
        let list = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let slash_remote = list(&["origin", "team/fork"]);
        let longer_first = list(&["team/fork", "team"]);
        let shorter_first = list(&["team", "team/fork"]);
        let only_slash = list(&["team/fork"]);
        let cases: &[Case] = &[
            ("origin/main", &slash_remote, Some(("origin", "main"))),
            ("origin/feat/x", &slash_remote, Some(("origin", "feat/x"))),
            ("team/fork/Feat", &slash_remote, Some(("team/fork", "Feat"))),
            (
                "team/fork/gd/session/abc",
                &slash_remote,
                Some(("team/fork", "gd/session/abc")),
            ),
            ("ghost/x/y", &slash_remote, Some(("ghost", "x/y"))),
            ("team/fork/x", &shorter_first, Some(("team/fork", "x"))),
            ("team/other", &shorter_first, Some(("team", "other"))),
            ("team/fork/x", &longer_first, Some(("team/fork", "x"))),
            ("team/other", &longer_first, Some(("team", "other"))),
            ("team/fork", &only_slash, Some(("team", "fork"))),
            ("lonely", &slash_remote, None),
        ];
        for (rest, remotes, want) in cases {
            assert_eq!(split_remote_ref(rest, remotes), *want, "{rest}");
        }
    }

    async fn default_rev_of(host: &str) -> Option<String> {
        git_submodule_refs_core(host, "libs/dep")
            .await
            .unwrap()
            .default_rev
    }

    #[tokio::test]
    async fn submodule_refs_default_follows_what_update_remote_follows() {
        let (_dir, host, dep) = host_with_submodule("refs-default").await;
        let sub = sub_dir(&host);
        git(&dep, &["branch", "dev"]).await;
        git(&sub, &["fetch", "-q", "origin"]).await;
        let origin = |name: &str| Some(format!("refs/remotes/origin/{name}"));
        assert_eq!(default_rev_of(&host).await, origin("main"), ".gitmodules");

        git(&host, &["config", "submodule.libs/dep.branch", "dev"]).await;
        assert_eq!(
            default_rev_of(&host).await,
            origin("dev"),
            "the parent's config outranks .gitmodules"
        );
        git(&host, &["config", "submodule.libs/dep.branch", "."]).await;
        assert_eq!(
            default_rev_of(&host).await,
            origin("main"),
            "`.` follows the parent's branch"
        );

        git(&host, &["config", "--unset", "submodule.libs/dep.branch"]).await;
        let unset = [
            "config",
            "-f",
            ".gitmodules",
            "--unset",
            "submodule.libs/dep.branch",
        ];
        git(&host, &unset).await;
        git(&sub, &["remote", "set-head", "origin", "dev"]).await;
        assert_eq!(
            default_rev_of(&host).await,
            origin("dev"),
            "unset follows the remote's HEAD"
        );

        let restore = [
            "config",
            "-f",
            ".gitmodules",
            "submodule.libs/dep.branch",
            "main",
        ];
        git(&host, &restore).await;
        git(&sub, &["remote", "add", "up", &dep]).await;
        git(&sub, &["fetch", "-q", "up"]).await;
        git(&sub, &["config", "branch.main.remote", "up"]).await;
        // No remote's URL is the `.gitmodules` one, which would outrank the branch's.
        let elsewhere = [
            "config",
            "-f",
            ".gitmodules",
            "submodule.libs/dep.url",
            "../x",
        ];
        git(&host, &elsewhere).await;
        assert_eq!(
            default_rev_of(&host).await.as_deref(),
            Some("refs/remotes/up/main"),
            "a branch whose remote is not origin"
        );
    }

    /// Refs and remotes whose names hold the marker never reach git: the lists leave
    /// them out, and the fetch's remote choice skips them down to `origin`.
    #[tokio::test]
    async fn lossy_ref_and_remote_names_are_left_out() {
        let f = gitlink_fixture("refs-lossy").await;
        let marked = format!("x{LOSSY}");
        git(&f.sub, &["branch", &marked]).await;
        let refs = git_submodule_refs_core(&f.host, "libs/dep").await.unwrap();
        assert_eq!(revs(&refs.branches), ["refs/heads/main"]);
        let remote = format!("up{LOSSY}");
        git(&f.sub, &["remote", "rename", "origin", &remote]).await;
        let configured = git(&f.sub, &["config", "--get", "branch.main.remote"]).await;
        assert_eq!(configured.trim(), remote, "the branch follows the rename");
        let child = child_at(&f.sub).await;
        assert_eq!(fetch_remote(&child).await.as_deref(), Some("origin"));
    }

    /// `update --remote` takes the remote whose URL `.gitmodules` names first, then
    /// the branch's remote, then the sole remote (measured against git 2.51.1).
    #[tokio::test]
    async fn submodule_refs_default_takes_the_remote_gitmodules_names_by_url() {
        let (dir, host, _dep) = host_with_submodule("refs-default-url").await;
        let other = seed_repo(dir.path(), "other").await;
        commit_in(&other, "other.txt", "other tip").await;
        let sub = sub_dir(&host);
        git(&sub, &["remote", "add", "upstream", &other]).await;
        git(&sub, &["fetch", "-q", "upstream"]).await;
        git(&sub, &["config", "branch.main.remote", "upstream"]).await;
        let at = |remote: &str| Some(format!("refs/remotes/{remote}/main"));
        assert_eq!(default_rev_of(&host).await, at("origin"), "the URL match");
        let elsewhere = [
            "config",
            "-f",
            ".gitmodules",
            "submodule.libs/dep.url",
            "../x",
        ];
        git(&host, &elsewhere).await;
        assert_eq!(
            default_rev_of(&host).await,
            at("upstream"),
            "the branch's remote"
        );
        git(&sub, &["config", "--unset", "branch.main.remote"]).await;
        git(&sub, &["remote", "remove", "origin"]).await;
        assert_eq!(
            default_rev_of(&host).await,
            at("upstream"),
            "the sole remote"
        );
    }

    /// Two remotes carrying the `.gitmodules` URL: git takes the one it registered first,
    /// at its first key of any kind, not at its first `url` key.
    #[tokio::test]
    async fn submodule_refs_default_takes_the_first_registered_matching_remote() {
        let (_dir, host, _dep) = host_with_submodule("refs-default-order").await;
        let sub = sub_dir(&host);
        let url = git(&sub, &["config", "remote.origin.url"]).await;
        let url = url.trim_end_matches('\n');
        let config = git_path(&sub, "config").await;
        let text = std::fs::read_to_string(&config).unwrap();
        let fetch = "+refs/heads/*:refs/remotes/up/*";
        std::fs::write(
            &config,
            format!("[remote \"up\"]\n\tfetch = {fetch}\n{text}[remote \"up\"]\n\turl = {url}\n"),
        )
        .unwrap();
        git(&sub, &["fetch", "-q", "up"]).await;
        let at = |remote: &str| Some(format!("refs/remotes/{remote}/main"));
        assert_eq!(
            default_rev_of(&host).await,
            at("up"),
            "up.fetch comes first"
        );

        std::fs::write(
            &config,
            format!("{text}[remote \"up\"]\n\turl = {url}\n\tfetch = {fetch}\n"),
        )
        .unwrap();
        assert_eq!(
            default_rev_of(&host).await,
            at("origin"),
            "control: url keys in origin-first order"
        );
    }

    /// [`remote_with_url`] with `pairs` passed as `-c` config, which git scopes outside
    /// the repository the way a global config is (test builds can't reach a global one).
    async fn url_walk(
        sub: &str,
        pairs: &[&str],
        names: &[&str],
        url: &str,
    ) -> Option<Option<String>> {
        let read = |args: Vec<String>| {
            let mut argv: Vec<String> = pairs
                .iter()
                .flat_map(|pair| ["-c".to_string(), pair.to_string()])
                .collect();
            argv.extend(args);
            async move {
                let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
                run_git_raw(Some(sub), &argv, TEST_GIT_HANG_GUARD).await
            }
        };
        remote_with_url(names, url, read).await
    }

    /// A remote registered only outside the repository's config, which `remote get-url`
    /// refuses, stays in git's walk: compared by its first URL, insteadOf applied, and
    /// never by the name git prints for a remote that has no URL.
    #[tokio::test]
    async fn submodule_url_match_reads_remotes_configured_outside_the_repository() {
        let (_dir, host, _dep) = host_with_submodule("url-outside").await;
        let sub = sub_dir(&host);
        let url = git(&sub, &["config", "remote.origin.url"]).await;
        let url = url.trim_end_matches('\n');
        let names = ["review", "origin"];
        let prune = ["remote.review.prune=true"];
        let premise = ["-c", prune[0], "remote", "get-url", "--all", "review"];
        let premise = run_git_raw(Some(&sub), &premise, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(premise.code, 2, "premise: {}", premise.stderr);
        let origin = Some(Some("origin".to_string()));
        let review = Some(Some("review".to_string()));
        assert_eq!(
            url_walk(&sub, &prune, &names, url).await,
            origin,
            "a URL-less remote registered first"
        );
        let own = format!("remote.review.url={url}");
        assert_eq!(
            url_walk(&sub, &[&own], &names, url).await,
            review,
            "its own URL matches"
        );
        let short = [
            "remote.review.url=short:x",
            "url.https://h/.insteadOf=short:",
        ];
        assert_eq!(
            url_walk(&sub, &short, &["review"], "https://h/x").await,
            review,
            "insteadOf applied"
        );
        assert_eq!(
            url_walk(&sub, &prune, &["review"], "review").await,
            Some(None),
            "a URL-less remote's name is no URL"
        );
        let first = [own.as_str(), "remote.review.url=https://h/y"];
        assert_eq!(url_walk(&sub, &first, &names, url).await, review);
        let second = ["remote.review.url=https://h/y", own.as_str()];
        assert_eq!(
            url_walk(&sub, &second, &names, url).await,
            None,
            "a second URL ls-remote doesn't print is unknown"
        );
        git(&sub, &["config", "remote.here.prune", "true"]).await;
        assert_eq!(
            url_walk(&sub, &[], &["here", "origin"], "here").await,
            Some(None),
            "nor in the repository's own config"
        );
    }

    #[test]
    fn relative_gitmodules_urls_resolve_the_way_git_resolves_them() {
        for (remote, url, want) in [
            (
                "https://h/o/host.git",
                "../dep.git",
                Some("https://h/o/dep.git"),
            ),
            ("https://h/o/host/", "./sub", Some("https://h/o/host/sub")),
            ("git@h:o/host", "../dep", Some("git@h:o/dep")),
            ("git@h:host", "../dep", Some("git@h:dep")),
            ("../up", "../dep", Some("../dep")),
            ("up", "../../dep", None),
            ("https://h/x", "https://e/y", Some("https://e/y")),
        ] {
            assert_eq!(relative_url(remote, url).as_deref(), want, "{remote} {url}");
        }
    }

    /// A checked-out branch whose name holds the lossy marker asks no `branch.<b>.remote`
    /// key: `origin` decides. Built with a genuine U+FFFD, which degrades the same way.
    #[tokio::test]
    async fn submodule_refs_default_skips_a_lossy_branch_name() {
        let (_dir, host, dep) = host_with_submodule("refs-default-lossy").await;
        let sub = sub_dir(&host);
        git(&sub, &["remote", "add", "up", &dep]).await;
        git(&sub, &["fetch", "-q", "up"]).await;
        let marked = format!("m{LOSSY}");
        git(&sub, &["checkout", "-q", "-b", &marked]).await;
        git(&sub, &["config", &format!("branch.{marked}.remote"), "up"]).await;
        assert_eq!(
            default_rev_of(&host).await.as_deref(),
            Some("refs/remotes/origin/main")
        );
    }
}
