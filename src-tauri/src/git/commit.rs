use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::history::{parse_commit_log, LOG_FORMAT};
use crate::git::junction_guard::{refuse_paused, Paused};
use crate::git::runner::{
    acquire_repo_lock, blames_index_lock, holder_label, run_git, run_git_config_write_held,
    run_git_raw, run_git_raw_env, run_git_raw_index_retry, run_git_raw_input,
    with_config_write_lock, GitOutput, DEFAULT_TIMEOUT, INDEX_LOCK_RETRY_DELAY, LOCK_WAIT_TIMEOUT,
    WORKTREE_OP_TIMEOUT,
};
use crate::git::types::{AmendRace, CommitAuthor, CommitResult, CommitSummary};
use crate::state::AppState;

/// The identity `git commit` would use in this repo (config user.name /
/// user.email, empty when unset) — lets the UI keep the author out of the
/// co-author suggestions.
#[tauri::command]
pub async fn git_user_identity(repo_path: String) -> AppResult<CommitAuthor> {
    async fn config_value(repo: &str, key: &str) -> String {
        run_git_raw(Some(repo), &["config", "--get", key], DEFAULT_TIMEOUT)
            .await
            .ok()
            .filter(|o| o.code == 0)
            .map(|o| o.stdout_lossy().trim().to_string())
            .unwrap_or_default()
    }
    Ok(CommitAuthor {
        name: config_value(&repo_path, "user.name").await,
        email: config_value(&repo_path, "user.email").await,
    })
}

/// The repo-local identity override (`git config --local user.name/email`),
/// empty strings when there's no override — the repo then uses the global one.
#[tauri::command]
pub async fn git_local_identity(repo_path: String) -> AppResult<CommitAuthor> {
    async fn get(repo: &str, key: &str) -> String {
        run_git_raw(
            Some(repo),
            &["config", "--local", "--get", key],
            DEFAULT_TIMEOUT,
        )
        .await
        .ok()
        .filter(|o| o.code == 0)
        .map(|o| o.stdout_lossy().trim().to_string())
        .unwrap_or_default()
    }
    Ok(CommitAuthor {
        name: get(&repo_path, "user.name").await,
        email: get(&repo_path, "user.email").await,
    })
}

/// Refuses a blank part of an identity, and a dash-led one, which `git config` would read
/// as an option. Both parts come trimmed.
pub(super) fn refuse_blank_or_dashed(name: &str, email: &str) -> AppResult<()> {
    for (value, what) in [(name, "name"), (email, "email")] {
        if value.is_empty() || value.starts_with('-') {
            return Err(AppError::InvalidArgument(format!(
                "invalid {what}: {value}"
            )));
        }
    }
    Ok(())
}

/// Sets or clears the repo-local identity override. A blank name and email
/// clears it (the repo falls back to the global identity); otherwise both are
/// required, so commits never get a half-set author.
///
/// Both keys are written under ONE hold of the config-write mutex, each with its
/// lost-lock retry: no other writer holding that mutex lands between them, and a lock
/// held through the retry fails the first key before the second is touched. A writer
/// outside the mutex (another process, or a long command's unprotected first run here)
/// that takes the lock after `user.name` lands and outlasts `user.email`'s retry still
/// leaves the new name with the old email, reported as git's error.
///
/// Each key is set with `--replace-all`: a plain set exits 5 on a multi-valued key
/// having written nothing (measured, git 2.51.1), so a duplicated entry would block
/// every save.
#[tauri::command]
pub async fn git_set_local_identity(
    repo_path: String,
    name: String,
    email: String,
) -> AppResult<()> {
    let repo = repo_path.as_str();
    let name = name.trim();
    let email = email.trim();
    if name.is_empty() && email.is_empty() {
        return with_config_write_lock(repo, |held| async move {
            for key in ["user.name", "user.email"] {
                // `--unset-all`: a plain `--unset` exits 5 on a multi-valued key having
                // removed nothing, which would read as already clear (measured, git
                // 2.51.1). Exit 5 here is a key that was never set.
                let args = ["config", "--local", "--unset-all", key];
                let out = run_git_config_write_held(&held, repo, &args, DEFAULT_TIMEOUT).await?;
                if out.code != 5 {
                    out.exit_verdict()?;
                }
            }
            Ok(())
        })
        .await;
    }
    refuse_blank_or_dashed(name, email)?;
    with_config_write_lock(repo, |held| async move {
        for (key, value) in [("user.name", name), ("user.email", email)] {
            let args = ["config", "--local", "--replace-all", key, value];
            run_git_config_write_held(&held, repo, &args, DEFAULT_TIMEOUT)
                .await?
                .exit_verdict()?;
        }
        Ok(())
    })
    .await
}

/// The global git identity (`git config --global`), empty strings when unset.
#[tauri::command]
pub async fn git_global_identity() -> AppResult<CommitAuthor> {
    async fn get(key: &str) -> String {
        run_git_raw(None, &["config", "--global", "--get", key], DEFAULT_TIMEOUT)
            .await
            .ok()
            .filter(|o| o.code == 0)
            .map(|o| o.stdout_lossy().trim().to_string())
            .unwrap_or_default()
    }
    Ok(CommitAuthor {
        name: get("user.name").await,
        email: get("user.email").await,
    })
}

/// Writes the global git identity — the author for new commits in every
/// repo without a local override. `--replace-all` for the same multi-valued-key
/// reason as [`git_set_local_identity`].
#[tauri::command]
pub async fn git_set_global_identity(name: String, email: String) -> AppResult<()> {
    let name = name.trim();
    let email = email.trim();
    refuse_blank_or_dashed(name, email)?;
    run_git(
        None,
        &["config", "--global", "--replace-all", "user.name", name],
        DEFAULT_TIMEOUT,
    )
    .await?;
    run_git(
        None,
        &["config", "--global", "--replace-all", "user.email", email],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(())
}

/// The global default branch (`git config --global init.defaultBranch`) — the
/// name `git init` gives the first branch of a new repo, here and on the command
/// line. Empty when unset (git then uses its built-in default).
#[tauri::command]
pub async fn git_global_default_branch() -> AppResult<String> {
    Ok(run_git_raw(
        None,
        &["config", "--global", "--get", "init.defaultBranch"],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()
    .filter(|o| o.code == 0)
    .map(|o| o.stdout_lossy().trim().to_string())
    .unwrap_or_default())
}

/// Writes the global default branch — the branch `git init` gives new
/// repositories, so GitDesktop and a command-line `git init` agree.
#[tauri::command]
pub async fn git_set_global_default_branch(branch: String) -> AppResult<()> {
    set_global_default_branch(&branch, &[]).await
}

/// Refuses what a create would refuse for its first branch. `envs`: a test's own global config.
async fn set_global_default_branch(branch: &str, envs: &[(&str, &str)]) -> AppResult<()> {
    // A blank name first: `first_branch` takes `main` for it.
    crate::git::branches::validate_branch_name(branch.trim())?;
    let branch = crate::git::init_folder::first_branch(branch).await?;
    let args = ["config", "--global", "init.defaultBranch", &branch];
    let set = run_git_raw_env(None, &args, envs, DEFAULT_TIMEOUT).await?;
    set.exit_verdict().map(|_| ())
}

/// Distinct commit authors across all refs, most recent first — co-author
/// suggestions for the commit box. Capped so huge repos stay fast.
#[tauri::command]
pub async fn git_commit_authors(repo_path: String) -> AppResult<Vec<CommitAuthor>> {
    let out = run_git_raw(
        Some(&repo_path),
        &[
            "log",
            // An agent session's snapshots, which GitDesktop itself wrote. git applies the
            // exclusion only to an `--all` that comes after it.
            "--exclude=refs/gitdesktop/checkpoints/*",
            "--all",
            "-n",
            "500",
            "--format=%an%x00%ae",
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    // A repo with no commits yet has no authors to suggest.
    if out.code != 0 {
        return Ok(Vec::new());
    }
    let text = out.stdout_lossy();
    let mut seen = std::collections::HashSet::new();
    let mut authors = Vec::new();
    for line in text.lines() {
        let mut parts = line.splitn(2, '\0');
        let (Some(name), Some(email)) = (parts.next(), parts.next()) else {
            continue;
        };
        if email.is_empty() || name.is_empty() {
            continue;
        }
        if seen.insert(email.to_lowercase()) {
            authors.push(CommitAuthor {
                name: name.to_string(),
                email: email.to_string(),
            });
        }
    }
    Ok(authors)
}

/// What HEAD must name, beside its oid, for a pinned rewrite to run: an oid alone can't
/// see a switch to another branch at the same commit, which would rewrite THAT branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ExpectedRef {
    /// Unpinned: the MCP tools pin the commit id only.
    Any,
    /// HEAD detached, on no branch.
    Detached,
    /// HEAD on this branch (the short name).
    Branch(String),
}

impl ExpectedRef {
    /// The IPC form: the branch's short name, or `HEAD` for a detached HEAD (git refuses
    /// a branch named `HEAD`, so the two never collide). Absent means unpinned.
    pub(crate) fn from_wire(wire: Option<String>) -> AppResult<Self> {
        match wire {
            None => Ok(Self::Any),
            Some(head) if head == "HEAD" => Ok(Self::Detached),
            Some(name) => {
                crate::git::branches::validate_branch_name(&name)?;
                Ok(Self::Branch(name))
            }
        }
    }

    /// Whether HEAD names something else now; run under the caller's hold. A
    /// `symbolic-ref` that fails for any reason but a detached HEAD is an `Err`.
    pub(crate) async fn moved(&self, repo_path: &str) -> AppResult<bool> {
        let wanted = match self {
            Self::Any => return Ok(false),
            Self::Detached => None,
            Self::Branch(name) => Some(name.as_str()),
        };
        Ok(crate::git::branches::current_branch_name(repo_path)
            .await?
            .as_deref()
            != wanted)
    }

    /// The ref a compare-and-swap moves for this pin, resolved under the caller's hold: the
    /// pinned branch's full ref, HEAD itself when detached, and for `Any` whatever HEAD names
    /// now. Never a dereferenced `HEAD`: `update-ref` resolves a symbolic HEAD when it runs,
    /// so a switch landing after the caller's checks would redirect the move.
    pub(crate) async fn cas_ref(&self, repo_path: &str) -> AppResult<CasRef> {
        Ok(match self {
            Self::Branch(name) => {
                crate::git::branches::validate_branch_name(name)?;
                CasRef::Branch(format!("refs/heads/{name}"))
            }
            Self::Detached => CasRef::Detached(std::sync::OnceLock::new()),
            Self::Any => match crate::git::branches::current_branch_ref(repo_path).await? {
                Some(full) => CasRef::Branch(full),
                None => CasRef::Detached(std::sync::OnceLock::new()),
            },
        })
    }
}

/// The one ref a pinned rewrite moves, compared-and-swapped against the oid its checks read,
/// so a commit another process lands after those checks refuses the move.
#[derive(Debug)]
pub(crate) enum CasRef {
    /// A branch, by its full ref.
    Branch(String),
    /// HEAD itself, updated `--no-deref`; only this module reads the detection slot.
    #[allow(private_interfaces)]
    Detached(std::sync::OnceLock<DetachedRace>),
}

#[derive(Debug, PartialEq, Eq)]
enum DetachedRace {
    /// The bounded reflog delta matches the swap with no intervening entry.
    Clean,
    /// The reflog cannot establish a race, or the swap kept the same oid.
    Abstain,
    /// The bounded reflog delta does not match the expected swap.
    Raced {
        /// The entry below ours if it differs from the snapshot's top: (new oid, reflog subject).
        interloper: Option<(String, String)>,
    },
}

impl CasRef {
    fn name(&self) -> &str {
        match self {
            Self::Branch(full) => full,
            Self::Detached(_) => "HEAD",
        }
    }

    /// The ref's oid now, `None` when it doesn't resolve (an unborn branch).
    pub(crate) async fn oid(&self, repo_path: &str) -> AppResult<Option<String>> {
        ref_oid(repo_path, self.name()).await
    }

    /// Moves the ref to `new` only while it still holds `old` (`None`: only while it doesn't
    /// exist). Moving the branch HEAD is on logs HEAD's reflog too (measured, git 2.51.1).
    /// For Detached, re-checks that HEAD is detached and records races for `refuse_if_switched`.
    pub(crate) async fn swap(
        &self,
        repo_path: &str,
        message: &str,
        new: &str,
        old: Option<&str>,
    ) -> AppResult<GitOutput> {
        self.swap_inner(repo_path, message, new, old, true).await
    }

    async fn swap_inner(
        &self,
        repo_path: &str,
        message: &str,
        new: &str,
        old: Option<&str>,
        detect: bool,
    ) -> AppResult<GitOutput> {
        let mut args = vec!["update-ref"];
        let mut snapshot = None;
        if matches!(self, Self::Detached(_)) {
            // Snapshot first: an attach between this read and the re-check is refused
            // there; one after the re-check must remain outside this snapshot.
            if detect && Some(new) != old {
                snapshot = Self::head_reflog(repo_path, 2).await.ok();
            }
            let attached = run_git_raw(
                Some(repo_path),
                &["symbolic-ref", "-q", "HEAD"],
                DEFAULT_TIMEOUT,
            )
            .await?;
            match attached.code {
                1 => {}
                0 => {
                    return Ok(GitOutput {
                        code: 1,
                        stdout: Vec::new(),
                        stderr: "HEAD stopped being detached, so it was not moved.".to_string(),
                    });
                }
                code => {
                    return Err(AppError::Git {
                        code,
                        stderr: attached.full_failure_text(),
                    });
                }
            }
            #[cfg(test)]
            run_phase_hook(&DETACHED_SWAP_HOOK).await;
            args.push("--no-deref");
        }
        args.extend(["-m", message, self.name(), new, old.unwrap_or("")]);
        let out = run_git_raw_index_retry(repo_path, &args, DEFAULT_TIMEOUT).await?;
        if detect && out.code == 0 {
            if let Self::Detached(slot) = self {
                let race = match snapshot {
                    Some(snapshot) => {
                        match Self::head_reflog(repo_path, snapshot.len() + 2).await {
                            Ok(post) => Self::detached_race(&snapshot, &post, message, new),
                            Err(_) => DetachedRace::Abstain,
                        }
                    }
                    None => DetachedRace::Abstain,
                };
                let _ = slot.set(race);
            }
        }
        Ok(out)
    }

    /// HEAD reflog entries as (new oid, reflog subject), newest first.
    async fn head_reflog(repo_path: &str, count: usize) -> AppResult<Vec<(String, String)>> {
        let out = run_git(
            Some(repo_path),
            &[
                "reflog",
                &format!("-{count}"),
                "--no-show-signature",
                "--format=%H%x00%gs",
                "HEAD",
            ],
            DEFAULT_TIMEOUT,
        )
        .await?;
        Ok(out
            .stdout_lossy()
            .lines()
            .filter_map(|line| line.split_once('\0'))
            .map(|(oid, subject)| (oid.to_string(), subject.to_string()))
            .collect())
    }

    /// Best-effort: git cannot atomically require direct HEAD; `Any` starts at `cas_ref`. The
    /// detached re-check always runs. Failed reads, same-value swaps and empty post-reads abstain.
    /// Missing logs give empty snapshots; logging on recreates logs for comparison, off leaves
    /// post-reads empty. Same-commit detached checkouts log nothing; hooks moving HEAD are outside
    /// these guarantees. Before post-read, expiry dropping either snapshot entry refuses unless
    /// post is empty; expiry of older entries or after post-read is unseen. Two entries above ours
    /// force refusal; their failed rollback CAS can report Lost though the move landed.
    fn detached_race(
        snapshot: &[(String, String)],
        post: &[(String, String)],
        message: &str,
        new: &str,
    ) -> DetachedRace {
        if post.is_empty() {
            return DetachedRace::Abstain;
        }
        let is_ours = |entry: &(String, String)| entry.0 == new && entry.1 == message;
        let ours = post.iter().take(2).position(is_ours);
        if let Some(at) = ours {
            let below = &post[at + 1..];
            if (snapshot.is_empty() && below.is_empty())
                || (!snapshot.is_empty() && below.starts_with(snapshot))
            {
                return DetachedRace::Clean;
            }
        }
        DetachedRace::Raced {
            interloper: ours
                .and_then(|at| post.get(at + 1))
                .filter(|entry| Some(*entry) != snapshot.first())
                .cloned(),
        }
    }

    /// Needs a checkout from the full `old` oid; other subjects roll back. The write compares
    /// HEAD's and the branch's oids atomically, but a third process can still attach HEAD at the
    /// same oid between the pre-check and write. Another worktree can claim the branch first.
    /// Git before 2.46 lacks symref-update: the write fails and rollback refuses the operation,
    /// leaving HEAD detached at `old`.
    /// The message must never resemble a checkout entry: later detection would read an attach.
    async fn reattach(
        repo_path: &str,
        old: &str,
        new: &str,
        interloper: Option<&(String, String)>,
    ) -> bool {
        let Some((_, subject)) = interloper else {
            return false;
        };
        let Some((from, to)) = subject
            .strip_prefix("checkout: moving from ")
            .and_then(|movement| movement.split_once(" to "))
        else {
            return false;
        };
        if from != old {
            return false;
        }
        let Ok(Self::Branch(full)) = ExpectedRef::Branch(to.to_string()).cas_ref(repo_path).await
        else {
            return false;
        };
        if !matches!(ref_oid(repo_path, &full).await, Ok(Some(oid)) if oid == old) {
            return false;
        }
        let Ok(attached) = run_git_raw(
            Some(repo_path),
            &["symbolic-ref", "-q", "HEAD"],
            DEFAULT_TIMEOUT,
        )
        .await
        else {
            return false;
        };
        if attached.code != 1
            || !matches!(ref_oid(repo_path, "HEAD").await, Ok(Some(oid)) if oid == new)
        {
            return false;
        }
        #[cfg(test)]
        run_phase_hook(&REATTACH_HOOK).await;
        let message = format!("reset: re-attaching HEAD to {to}");
        matches!(
            crate::git::runner::run_git_raw_input(
                Some(repo_path),
                &["update-ref", "-m", &message, "--stdin"],
                Some(&format!(
                    "verify {full} {old}\nsymref-update HEAD {full} oid {new}\n"
                )),
                DEFAULT_TIMEOUT,
            )
            .await,
            Ok(out) if out.code == 0
        )
    }

    /// Puts the ref back from `current` to `old` by the same compare-and-swap, so it never
    /// moves a ref another process moved meanwhile. `None` on either side is an absent ref:
    /// an `old` of `None` deletes exactly the ref a swap from `None` created, undereferenced
    /// (HEAD always exists, so no such swap of it lands), and a `current` of `None`
    /// re-creates a deleted ref only while it is still absent.
    pub(crate) async fn roll_back(
        &self,
        repo_path: &str,
        old: Option<&str>,
        current: Option<&str>,
    ) -> RolledBack {
        let message = "reset: rolling back";
        let restored = match (old, current) {
            (Some(old), current) => {
                self.swap_inner(repo_path, message, old, current, false)
                    .await
            }
            (None, Some(current)) => {
                run_git_raw_index_retry(
                    repo_path,
                    &["update-ref", "--no-deref", "-d", self.name(), current],
                    DEFAULT_TIMEOUT,
                )
                .await
            }
            (None, None) => return RolledBack::Restored,
        };
        let why = match restored {
            Ok(out) if out.code == 0 => return RolledBack::Restored,
            Ok(out) => out.full_failure_text(),
            Err(e) => e.to_string(),
        };
        match self.oid(repo_path).await {
            Ok(now) if now.as_deref() == old => RolledBack::Restored,
            Ok(now) if now.as_deref() == current => RolledBack::Stuck(why),
            Ok(_) => RolledBack::Lost,
            Err(_) => RolledBack::Unread(why),
        }
    }

    /// The branch this names, for a verdict; neutral for a detached HEAD.
    pub(crate) fn label(&self) -> &str {
        match self {
            Self::Branch(full) => full.strip_prefix("refs/heads/").unwrap_or(full),
            Self::Detached(_) => "HEAD",
        }
    }

    /// Whether HEAD still names this ref: on this branch, or still detached.
    async fn still_checked_out(&self, repo_path: &str) -> AppResult<bool> {
        let now = crate::git::branches::current_branch_ref(repo_path).await?;
        Ok(match self {
            Self::Branch(full) => now.as_deref() == Some(full.as_str()),
            Self::Detached(_) => now.is_none(),
        })
    }

    /// Refuses with `switched` when HEAD stopped naming this ref right after its move from
    /// `old` to `new` (`None`: the move deleted it) landed: the move compares only the ref's
    /// own oid, so any branch switch in that instant passes it. A branch is moved back by
    /// compare-and-swap, and an unreadable HEAD there fails closed, as a switch. A detached
    /// HEAD the switch replaced holds nothing of the move's, and moving it back would undo
    /// the switch itself; unreadable, it gets `op`'s own verdict instead, claiming nothing.
    /// `files_pending` says the caller writes files after this check and hasn't yet (a hard
    /// reset's read-tree), which that verdict then states.
    /// For Detached, a recorded race re-attaches HEAD or rolls it back.
    pub(crate) async fn refuse_if_switched(
        &self,
        repo_path: &str,
        old: Option<&str>,
        new: Option<&str>,
        switched: &str,
        op: &str,
        files_pending: bool,
    ) -> AppResult<()> {
        let rolled = match (self, self.still_checked_out(repo_path).await) {
            (Self::Detached(slot), Ok(true)) => {
                let Some(DetachedRace::Raced { interloper }) = slot.get() else {
                    return Ok(());
                };
                let reattached = match (old, new) {
                    (Some(old), Some(new)) => {
                        Self::reattach(repo_path, old, new, interloper.as_ref()).await
                    }
                    _ => false,
                };
                if reattached {
                    RolledBack::Restored
                } else {
                    self.roll_back(repo_path, old, new).await
                }
            }
            (_, Ok(true)) => return Ok(()),
            (Self::Detached(_), Ok(false)) => RolledBack::Restored,
            (Self::Detached(_), Err(e)) => {
                // The swap's own value, since the read just failed.
                let files = if files_pending {
                    ", and your files were not updated"
                } else {
                    ""
                };
                let hint = old.map_or(String::new(), |old| {
                    format!(" {}", left_moved_hint("HEAD", Some(old), op))
                });
                return Err(AppError::Git {
                    code: 1,
                    stderr: format!(
                        "Couldn't confirm what is checked out after the {op}; HEAD was moved \
                         to {}{files}.{hint}\n{e}",
                        new.map_or("", short_oid)
                    ),
                });
            }
            (Self::Branch(_), _) => self.roll_back(repo_path, old, new).await,
        };
        let label = self.label();
        let hint = left_moved_hint(label, old, op);
        let stderr = match rolled {
            RolledBack::Restored => switched.to_string(),
            RolledBack::Lost => format!(
                "The checked-out branch changed, and another Git process moved {label} before \
                 it could be moved back. {hint}"
            ),
            RolledBack::Stuck(why) => {
                let now = match new {
                    Some(oid) => format!("it now points at {}", short_oid(oid)),
                    None => "it no longer exists".to_string(),
                };
                format!(
                    "The checked-out branch changed, and {label} couldn't be moved back: {now}. \
                     {hint}\n{why}"
                )
            }
            RolledBack::Unread(why) => format!(
                "The checked-out branch changed, and {label} couldn't be moved back. \
                 {hint}\n{why}"
            ),
        };
        Err(AppError::Git { code: 1, stderr })
    }

    /// Why a swap of this ref from `old` failed, read under the caller's hold: HEAD off the
    /// pin answers `switched`, then the ref off `old` answers `moved`. A detached CAS finding
    /// HEAD attached also answers `switched`, including an `Any` pin whose `moved` stays false.
    /// Anything else (a stale ref `.lock`) keeps git's own error.
    pub(crate) async fn refusal(
        &self,
        repo_path: &str,
        pin: &ExpectedRef,
        old: Option<&str>,
        failed: &GitOutput,
        moved: &str,
        switched: &str,
    ) -> AppResult<AppError> {
        let copy = if pin.moved(repo_path).await? {
            switched
        } else if self.oid(repo_path).await?.as_deref() != old {
            moved
        } else if matches!(self, Self::Detached(_))
            && crate::git::branches::current_branch_ref(repo_path)
                .await?
                .is_some()
        {
            // Unpinned reset reuses "since you confirmed"; detached reset has no production caller.
            switched
        } else {
            return Ok(AppError::Git {
                code: failed.code,
                stderr: failed.full_failure_text(),
            });
        };
        Ok(AppError::Git {
            code: 1,
            stderr: copy.to_string(),
        })
    }
}

/// How a [`CasRef::roll_back`] ended.
pub(crate) enum RolledBack {
    /// The ref holds its old value again.
    Restored,
    /// Another process moved the ref meanwhile, so it stays where that process put it.
    Lost,
    /// The ref still holds the swapped-in value: the rollback failed on its own (a stale ref
    /// `.lock`, not a race). Carries git's text.
    Stuck(String),
    /// The rollback failed and the ref couldn't be re-read, so where it points is unknown.
    /// Carries git's text.
    Unread(String),
}

/// The first seven hex digits a verdict names a commit by.
pub(crate) fn short_oid(oid: &str) -> &str {
    &oid[..oid.len().min(7)]
}

/// The recovery hint every verdict that leaves a ref off its `old` commit after `op` moved it
/// ends its lead with (a failed move back after a caught switch, ops.rs's failed tree-step
/// rollbacks and unconfirmed reset tips, the reset to upstream's post-move refusals). It names
/// that commit in full: git may have logged nothing that records it (`core.logAllRefUpdates`
/// off with no reflog for the ref), and a one-line reflog doesn't list it. `label` names the
/// ref (a branch, or HEAD), since the hint can follow a list of uses it must not read as one of.
pub(crate) fn left_moved_hint(label: &str, old: Option<&str>, op: &str) -> String {
    match old {
        Some(old) => format!("{label} pointed at {old} before the {op}. {SWITCH_ROLLBACK_HINT}"),
        None => format!("{label} didn't exist before the {op}. {SWITCH_ROLLBACK_HINT}"),
    }
}

/// The tail of [`left_moved_hint`].
pub(crate) const SWITCH_ROLLBACK_HINT: &str = "Check the branch in a terminal.";

/// Records `old` in ORIG_HEAD after a reset-style move, as `git reset` does. Best-effort, as
/// in git: the move already landed, so a failed write never fails it.
pub(crate) async fn record_orig_head(repo_path: &str, old: &str) {
    let _ = run_git_raw(
        Some(repo_path),
        &["update-ref", "ORIG_HEAD", old],
        DEFAULT_TIMEOUT,
    )
    .await;
}

/// What one commit adds to a plain `git commit`; the default adds nothing.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct CommitFlags {
    /// Skips the `pre-commit` and `commit-msg` hooks; git still runs the others.
    pub no_verify: bool,
    /// Adds the committer's `Signed-off-by` line unless the message's trailers hold it.
    pub signoff: bool,
}

/// `no_verify` and `signoff` absent read false, a plain commit.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the commit inputs, the amend pins and the two flags
pub async fn git_commit(
    state: State<'_, AppState>,
    repo_path: String,
    title: String,
    body: Option<String>,
    amend: bool,
    expected_head: Option<String>,
    expected_branch: Option<String>,
    no_verify: Option<bool>,
    signoff: Option<bool>,
) -> AppResult<CommitResult> {
    let expected_ref = ExpectedRef::from_wire(expected_branch)?;
    let flags = CommitFlags {
        no_verify: no_verify.unwrap_or(false),
        signoff: signoff.unwrap_or(false),
    };
    git_commit_core_expecting(
        &state,
        repo_path,
        title,
        body,
        amend,
        expected_head,
        expected_ref,
        flags,
    )
    .await
}

/// Whether `git commit --signoff` has a line to add: the message's trailers, which git reads
/// from its last paragraph alone, don't hold the committer's. git itself skips it only when
/// it is the LAST trailer, and would repeat one above another. An identity or trailers that
/// can't be read answer true: git then decides.
async fn signoff_needed(repo_path: &str, title: &str, body: Option<&str>) -> bool {
    let ident = run_git_raw(
        Some(repo_path),
        &["var", "GIT_COMMITTER_IDENT"],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()
    .filter(|out| out.code == 0)
    .map(|out| out.stdout_lossy());
    // `Name <email> <timestamp> <zone>`
    let Some((who, _)) = ident.as_deref().and_then(|text| text.rsplit_once('>')) else {
        return true;
    };
    let line = format!("Signed-off-by: {who}>");
    let holds_line = |text: &str| text.lines().any(|l| l.trim_end() == line);
    // The trailers aren't asked for when the exact line is absent.
    if !holds_line(title) && !body.is_some_and(holds_line) {
        return true;
    }
    // `--no-divider`: a `---` line in the body would otherwise end the message.
    let trailers = run_git_raw_input(
        Some(repo_path),
        &["interpret-trailers", "--parse", "--no-divider"],
        Some(&joined_message(title, body)),
        DEFAULT_TIMEOUT,
    )
    .await;
    // git prints the first of `trailer.separators` whatever the message has, and a pinned
    // one would hide the trailers written with the others.
    let own_trailer = |l: &str| {
        let mut rest = l.strip_prefix("Signed-off-by").unwrap_or("").chars();
        rest.next().is_some() && rest.as_str().trim_end() == format!(" {who}>")
    };
    !trailers.is_ok_and(|out| out.code == 0 && out.stdout_lossy().lines().any(own_trailer))
}

/// The message `git commit -m <title> -m <body>` builds: each part ends its line, with a blank
/// line between them.
fn joined_message(title: &str, body: Option<&str>) -> String {
    let mut message = String::new();
    for part in std::iter::once(title).chain(body) {
        if !message.is_empty() {
            message.push('\n');
        }
        message.push_str(part);
        if !message.ends_with('\n') {
            message.push('\n');
        }
    }
    message
}

/// The refusal an amend gets when HEAD is no longer the commit the user chose.
/// KEEP IN STEP: one wording family with `AMEND_BRANCH_SWITCHED`, the undo pair below
/// and ops.rs's reset pair ("… — nothing was <verb>.").
const AMEND_HEAD_MOVED: &str = "The latest commit changed — nothing was amended.";

/// The refusal an amend gets when HEAD sits on another branch (or none) than the one
/// the user chose, even at the same commit.
const AMEND_BRANCH_SWITCHED: &str = "The checked-out branch changed — nothing was amended.";

/// The unpinned form, kept for test fixtures: every production route passes its pin
/// (or its absence) to [`git_commit_core_expecting`] explicitly.
#[cfg(test)]
pub(crate) async fn git_commit_core(
    state: &AppState,
    repo_path: String,
    title: String,
    body: Option<String>,
    amend: bool,
) -> AppResult<CommitResult> {
    let flags = CommitFlags::default();
    git_commit_core_expecting(
        state,
        repo_path,
        title,
        body,
        amend,
        None,
        ExpectedRef::Any,
        flags,
    )
    .await
}

/// `expected_head` is consulted only when `amend` is set: the amend then runs only
/// if HEAD is still that full oid, and on `expected_ref`'s branch (or detached, as it
/// says), both checked under the same working-tree hold as the commit. The hold
/// serializes this process only, and the amend stays `git commit --amend` (the one route
/// that runs the user's hooks), so a separate process can still move HEAD in the
/// milliseconds before the spawn: such an amend still lands, reported in `raced`.
/// A plain commit that timed out after it provably landed is a success ([`or_landed`]);
/// a timed-out amend never claims that. A plain commit that a hook took back, leaving the
/// branch at the old HEAD or under it, is an error ([`kept_commit`]); one that a hook
/// replaced on that branch succeeds with `unconfirmed` ([`holds_made_commit`]).
#[allow(clippy::too_many_arguments)] // the commit inputs, the amend pins and the flags
pub(crate) async fn git_commit_core_expecting(
    state: &AppState,
    repo_path: String,
    title: String,
    body: Option<String>,
    amend: bool,
    expected_head: Option<String>,
    expected_ref: ExpectedRef,
    flags: CommitFlags,
) -> AppResult<CommitResult> {
    // git's own conflict advice offers `git commit` as the way to conclude a
    // cherry-pick, and the commit box has no mid-op gate, so this route ends picks
    // that never reach `op_continue`. The probe is stat-level because every commit
    // pays it, and the journal read below runs only when a pick really was stopped.
    let was_cherry_picking = crate::git::ops::cherry_pick_marker_present(&repo_path);

    let mut args = vec!["commit"];
    if amend {
        args.push("--amend");
    }
    if flags.no_verify {
        args.push("--no-verify");
    }
    args.extend(["-m", title.as_str()]);
    let body = body.filter(|b| !b.trim().is_empty());
    if let Some(body) = &body {
        args.extend(["-m", body.as_str()]);
    }
    // Raw: a refusing `commit` writes its whole report to stdout and leaves
    // stderr EMPTY (measured, git 2.51.1) — this is the commit box's own error
    // path, so "git exited with code 1" would be the user's only explanation.
    // The sign-off is decided and the new commit's hash read under the arm's hold: a queued
    // switch can change the identity (`includeIf "onbranch:"`) before it, and HEAD after.
    let (hash, raced, unconfirmed) = match expected_head.filter(|_| amend) {
        // The guard drops at the block's end, so the pick-close below takes its
        // store locks outside the working-tree hold.
        Some(expected) => {
            let domain = state.working_tree_lock(&repo_path).await;
            let _guard =
                acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, holder_label("commit")).await?;
            // Both ahead of the two checks, which nothing slow may part from the spawn. Git ends
            // an amend too with the stash that a merge made itself.
            refuse_paused(&repo_path, "Commit", "merge", Paused::Continue).await?;
            if flags.signoff && signoff_needed(&repo_path, &title, body.as_deref()).await {
                args.push("--signoff");
            }
            #[cfg(test)]
            run_phase_hook(&AMEND_SIGNOFF_HOOK).await;
            // The runners' one retry over an index.lock, here with the checks run again: the
            // lock's holder may have committed or switched meanwhile.
            let mut retried = false;
            let commit = loop {
                if expected_ref.moved(&repo_path).await? {
                    return Err(AppError::Git {
                        code: 1,
                        stderr: AMEND_BRANCH_SWITCHED.to_string(),
                    });
                }
                let current =
                    run_git_raw(Some(&repo_path), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await?;
                // A non-zero exit is an unborn HEAD: nothing the user chose is there.
                if current.code != 0 || current.stdout_lossy().trim() != expected {
                    return Err(AppError::Git {
                        code: 1,
                        stderr: AMEND_HEAD_MOVED.to_string(),
                    });
                }
                #[cfg(test)]
                run_phase_hook(&AMEND_PHASE_HOOK).await;
                let out = run_git_raw(Some(&repo_path), &args, WORKTREE_OP_TIMEOUT).await?;
                if retried || out.code == 0 || !blames_index_lock(&out.stderr) {
                    break out;
                }
                retried = true;
                tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
            };
            refuse_failed_commit(&commit)?;
            let hash = head_hash(&repo_path).await?;
            let raced = amend_race(&repo_path, &expected, &expected_ref, &hash).await;
            (Ok(hash), raced, false)
        }
        None => {
            // Held from before the run to the proof, so no queued write lands between them.
            let domain = state.working_tree_lock(&repo_path).await;
            let _guard =
                acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, holder_label("commit")).await?;
            // Git ends any commit with the stash that a merge made itself.
            refuse_paused(&repo_path, "Commit", "merge", Paused::Continue).await?;
            if flags.signoff && signoff_needed(&repo_path, &title, body.as_deref()).await {
                args.push("--signoff");
            }
            let landing = if amend {
                None
            } else {
                ExpectedLanding::before(&repo_path, LandedAs::Message(&title)).await
            };
            let run = run_git_raw_index_retry(&repo_path, &args, WORKTREE_OP_TIMEOUT).await;
            let (commit, landed) = or_landed(run, &repo_path, landing.as_ref()).await?;
            refuse_failed_commit(&commit)?;
            // An error here is returned after the pick-close below: git made the commit.
            let hash = match (landed, &landing) {
                (Some(hash), _) => Ok(hash),
                (None, Some(landing)) => kept_commit(&repo_path, landing, &commit).await,
                (None, None) => head_hash(&repo_path).await,
            };
            let unconfirmed = match &hash {
                Ok(tip) if !amend => {
                    holds_made_commit(&repo_path, &commit, tip).await != Some(true)
                }
                _ => false,
            };
            (hash, None, unconfirmed)
        }
    };
    // The widest of the close routes, and the loosest: this is also the MCP commit
    // tool's choke point, and ANY commit that clears a `CHERRY_PICK_HEAD` fires it —
    // so a plain unjournaled `cherry-pick` resolved here closes whatever paused
    // record the repo still holds. Wrong only when a stale record predates it, and
    // only until a `git_oplog_check` that finds no pick in progress retires it.
    if was_cherry_picking && !crate::git::ops::cherry_pick_marker_present(&repo_path) {
        crate::oplog::close_paused_pick(&repo_path, crate::oplog::PausedOutcome::Continued).await;
    }
    Ok(CommitResult {
        hash: hash?,
        raced,
        unconfirmed,
    })
}

fn refuse_failed_commit(commit: &GitOutput) -> AppResult<()> {
    if commit.code == 0 {
        return Ok(());
    }
    Err(AppError::Git {
        code: commit.code,
        stderr: commit.full_failure_text(),
    })
}

async fn head_hash(repo_path: &str) -> AppResult<String> {
    let out = run_git(Some(repo_path), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await?;
    Ok(out.stdout_lossy().trim().to_string())
}

/// The answer for a commit git made that its branch, a full ref (none when detached), no
/// longer holds.
fn commit_not_kept(branch: Option<&str>) -> String {
    let place = branch.map_or("in place".to_string(), |full| {
        format!("on {}", full.strip_prefix("refs/heads/").unwrap_or(full))
    });
    format!(
        "The commit didn't stay {place}: a hook or another Git command moved or undid it. Look for it in the reflog if you need it."
    )
}

/// The one read of a branch's commit id and parents, by its exact full name: the revision
/// rules would answer with a tag spelled `refs/heads/<branch>` once the branch is gone
/// (measured, git 2.51.1).
pub(crate) fn branch_tip_args(full_ref: &str) -> [&str; 3] {
    [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(parent)",
        full_ref,
    ]
}

/// `full_ref`'s commit id and parents, `None` when git lists no such branch.
async fn branch_tip(repo_path: &str, full_ref: &str) -> AppResult<Option<(String, Vec<String>)>> {
    let out = run_git(Some(repo_path), &branch_tip_args(full_ref), DEFAULT_TIMEOUT).await?;
    let text = out.stdout_lossy();
    // The pattern also matches below a slash.
    let line = text.lines().find_map(|line| {
        let (name, rest) = line.split_once('\0')?;
        rest.split_once('\0').filter(|_| name == full_ref)
    });
    Ok(line.map(|(tip, parents)| {
        let parents = parents.split_whitespace().map(str::to_string);
        (tip.to_string(), parents.collect())
    }))
}

/// HEAD's commit id and parents. Not `log`, which exits 128 on config values that `commit`
/// accepts (a bad `log.date`; measured, git 2.51.1). It ends with `--` because a file can be
/// named like `HEAD`.
async fn head_tip(repo_path: &str) -> AppResult<(String, Vec<String>)> {
    let args = ["rev-list", "--parents", "--max-count=1", "HEAD", "--"];
    let out = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    let text = out.stdout_lossy();
    let mut ids = text.split_whitespace().map(str::to_string);
    let tip = ids
        .next()
        .ok_or_else(|| AppError::Command("git named no commit for HEAD".to_string()))?;
    Ok((tip, ids.collect()))
}

/// The id a commit that exited 0 answers with: the tip of the branch it was made on, since a
/// `post-commit` hook can leave HEAD on another. An error when that tip is the old HEAD or an
/// ancestor of it: a hook moved or undid the commit. An ancestor check that can't answer counts
/// as kept, and the old HEAD among the tip's parents settles it with no second git process.
/// When the branch isn't there, because a hook renamed or deleted it, HEAD is judged instead.
/// When it is at or under the old HEAD, a HEAD made on the old one still answers, unless
/// `commit`, git's report, names a commit that HEAD doesn't hold ([`holds_made_commit`]).
async fn kept_commit(
    repo_path: &str,
    landing: &ExpectedLanding<'_>,
    commit: &GitOutput,
) -> AppResult<String> {
    let branch = landing.branch.as_deref();
    // A name that isn't UTF-8 was decoded lossily and can spell another branch.
    let read = match branch.filter(|full| !full.contains(char::REPLACEMENT_CHARACTER)) {
        Some(full_ref) => branch_tip(repo_path, full_ref).await?,
        None => None,
    };
    let on_head = read.is_none();
    let (tip, parents) = match read {
        Some(read) => read,
        None => head_tip(repo_path).await?,
    };
    if parents.contains(&landing.head) {
        return Ok(tip);
    }
    let taken_back = tip == landing.head
        || crate::git::worktree::is_ancestor(repo_path, &tip, &landing.head)
            .await
            .unwrap_or(false);
    if !taken_back {
        return Ok(tip);
    }
    // A `pre-commit` hook that switches branches has git commit onto the new one, so the old
    // branch never moved and nothing was taken back. A commit that was there before can have
    // the old HEAD as its parent too, so the report has a say.
    if !on_head {
        if let Ok((head, parents)) = head_tip(repo_path).await {
            if parents.contains(&landing.head)
                && holds_made_commit(repo_path, commit, &head).await != Some(false)
            {
                return Ok(head);
            }
        }
    }
    Err(AppError::Git {
        code: 1,
        stderr: commit_not_kept(branch),
    })
}

/// Whether `tip`, the answer to a plain commit, is the commit git made or has it in its
/// stored history. git names that commit in its report whatever a hook did next, so an
/// ordinary commit is proven with no git process. A rewrite never counts: git hands the
/// commit's author and date to its hooks, so nothing tells an amend from a hook's own commit.
/// `None` when it can't be read: no report line (a commit recognised after a timeout has
/// none), an id that isn't one object's, or a failed ancestor check.
async fn holds_made_commit(repo_path: &str, commit: &GitOutput, tip: &str) -> Option<bool> {
    let report = commit.stdout_lossy();
    let printed = printed_commit(&report)?;
    if tip.starts_with(printed) {
        return Some(true);
    }
    // Lists objects alone: `rev-parse <id>` prefers a branch or tag of that name.
    let named = format!("--disambiguate={printed}");
    let out = run_git(Some(repo_path), &["rev-parse", &named], DEFAULT_TIMEOUT).await;
    let text = out.ok()?.stdout_lossy();
    let mut ids = text.lines();
    let (Some(made), None) = (ids.next(), ids.next()) else {
        return None;
    };
    crate::git::branches::is_strict_ancestor(repo_path, made, tip)
        .await
        .ok()
}

/// The commit id in `git commit`'s report line, `[<branch> <id>] <subject>`: the hex word
/// ahead of a `] `. A branch name holds no space, but it can end in `]`. The last line that
/// parses: a signing program's output comes ahead of it, and git indents every line below.
fn printed_commit(report: &str) -> Option<&str> {
    report.lines().rev().find_map(|line| {
        let line = line.strip_prefix('[')?;
        line.match_indices("] ").find_map(|(end, _)| {
            let (_, id) = line[..end].rsplit_once(' ')?;
            let hex = id.bytes().all(|b| b.is_ascii_hexdigit());
            (hex && (4..=64).contains(&id.len())).then_some(id)
        })
    })
}

/// What a pinned amend rewrote instead of `expected` on the pinned ref, `None` when it
/// rewrote exactly that commit; read under the commit's hold right after it landed. Three
/// signals: HEAD off the pin, a parent set unlike the pin's (a commit landed on top first),
/// and HEAD's reflog naming another previous tip (another amend kept the pin's parents).
/// A probe that can't answer abstains, since the amend itself already happened.
async fn amend_race(
    repo_path: &str,
    expected: &str,
    pin: &ExpectedRef,
    hash: &str,
) -> Option<AmendRace> {
    let switched = pin.moved(repo_path).await.unwrap_or(false);
    let parents_differ = match (
        commit_parents(repo_path, hash).await,
        commit_parents(repo_path, expected).await,
    ) {
        (Some(now), Some(pinned)) => now != pinned,
        _ => false,
    };
    // Best-effort: a HEAD move that skipped HEAD's reflog reads as a race here, and so does
    // a post-commit or post-rewrite hook that itself commits or amends (HEAD@{1} is then
    // this amend's own intermediate commit).
    let rewrote = ref_oid(repo_path, "HEAD@{1}")
        .await
        .ok()
        .flatten()
        .filter(|previous| previous != expected);
    if !switched && !parents_differ && rewrote.is_none() {
        return None;
    }
    let (branch, detached) = if switched {
        match crate::git::branches::current_branch_name(repo_path).await {
            Ok(Some(name)) => (Some(name), false),
            Ok(None) => (None, true),
            Err(_) => (None, false),
        }
    } else {
        (None, false)
    };
    Some(AmendRace {
        rewrote,
        branch,
        detached,
    })
}

/// The parent oids of `oid` as `commit --amend` sees them, `None` when they can't be read.
/// Through the shallow graft, unlike the root undo's raw-object read: a depth-1 clone's
/// boundary commit has no parents there, so the amend of it is parentless too (measured,
/// git 2.51.1), and comparing the raw header would call that clean amend a race.
async fn commit_parents(repo_path: &str, oid: &str) -> Option<Vec<String>> {
    let out = run_git_raw(
        Some(repo_path),
        // A user's `log.showSignature` would otherwise print gpg output into the list.
        &["log", "-1", "--no-show-signature", "--format=%P", oid],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    if out.code != 0 {
        return None;
    }
    Some(
        out.stdout_lossy()
            .split_whitespace()
            .map(str::to_string)
            .collect(),
    )
}

/// The commit a run was asked to make, as its proof recognises it afterwards.
pub(crate) enum LandedAs<'a> {
    /// A commit under this message, matched by its first non-blank line.
    Message(&'a str),
    /// The conclusion of the merge in progress, matched by its parents alone.
    MergeConclusion,
    /// A pick of the commit `of` (a full id), matched by its subject, author and author date.
    /// `marker_may_remain` allows a `CHERRY_PICK_HEAD` naming `of`: `cherry-pick <hash>`
    /// deletes it only after its `post-commit` hook, a `--continue` before (measured, git
    /// 2.51.1).
    CherryPick {
        of: &'a str,
        marker_may_remain: bool,
    },
    /// A revert of the commit `of` (a full id), matched by git's own line naming it.
    Revert { of: &'a str },
}

/// What a commit-making run starts from, read under the caller's working-tree hold before
/// the run, for [`or_landed`] to compare HEAD with if the run times out.
pub(crate) struct ExpectedLanding<'a> {
    head: String,
    /// The branch's full ref, `None` when detached.
    branch: Option<String>,
    /// The commit `MERGE_HEAD` names, tags peeled, which the new commit gets as a parent.
    merge_head: Option<String>,
    made: LandedAs<'a>,
}

impl<'a> ExpectedLanding<'a> {
    /// `None`, which proves nothing later, when HEAD is unborn, an octopus merge is in
    /// progress, or a read fails.
    pub(crate) async fn before(repo_path: &str, made: LandedAs<'a>) -> Option<Self> {
        // Side by side, since every commit waits for them; boxed to keep that future small.
        let (head, branch, git_dir) = tokio::join!(
            Box::pin(ref_oid(repo_path, "HEAD^{commit}")),
            Box::pin(crate::git::branches::current_branch_ref(repo_path)),
            Box::pin(crate::git::ops::absolute_git_dir(repo_path)),
        );
        let (head, branch, git_dir) = (head.ok()??, branch.ok()?, git_dir?);
        // A file under every ref format, one line per merged head.
        let merge_head = match std::fs::read_to_string(git_dir.join("MERGE_HEAD")) {
            Ok(heads) if heads.lines().count() == 1 => {
                Some(ref_oid(repo_path, "MERGE_HEAD^{commit}").await.ok()??)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            _ => return None,
        };
        Some(Self {
            head,
            branch,
            merge_head,
            made,
        })
    }
}

/// `run`'s outcome, except that a timeout whose commit provably landed answers as the exit
/// 0 it would have been, with the new HEAD's id beside it. A timeout under any doubt, and
/// every other outcome, passes through unchanged. Lock-free runners only: the caller has
/// held the working tree since `landing` was read.
pub(crate) async fn or_landed(
    run: AppResult<GitOutput>,
    repo_path: &str,
    landing: Option<&ExpectedLanding<'_>>,
) -> AppResult<(GitOutput, Option<String>)> {
    if let (true, Some(landing)) = (matches!(run, Err(AppError::Timeout(_))), landing) {
        if let Some(head) = landed_commit(repo_path, landing).await {
            let exited = GitOutput {
                stdout: Vec::new(),
                stderr: String::new(),
                code: 0,
            };
            return Ok((exited, Some(head)));
        }
    }
    run.map(|out| (out, None))
}

/// HEAD's id when it is the commit `landing` expects: on the same branch, a single step
/// from the old HEAD with exactly the expected parents, recognised as [`LandedAs`] says, and
/// with no `sequencer` folder and none of the four markers read below left. Any read that
/// fails or can't answer is a `None`. A commit made in a rebase's edit pause lands: it is done
/// though the rebase isn't.
///
/// Missed, so reported as a timeout: a hook that rewrites the message's first line, a pick's
/// subject or a revert's sentence; a cleanup that drops it (a pick's `--continue` drops a
/// subject starting with `#` by default, measured, git 2.51.1); `revert.reference`; a
/// message that isn't UTF-8, or an accented first line under another `i18n.commitEncoding`
/// (measured, git 2.51.1); a continue that makes several commits; a leftover `sequencer`
/// folder. Wrongly accepted: another program's commit on the same HEAD, made while this run
/// waited in a hook, that matches the same way: the first line, a pick's subject, author and
/// author date together, a revert's sentence on a line of its own, or a merge's parents.
/// Not seen: an operation started in the split second between its marker's read and
/// the caller's cleanup.
async fn landed_commit(repo_path: &str, landing: &ExpectedLanding<'_>) -> Option<String> {
    let head = ref_oid(repo_path, "HEAD^{commit}").await.ok()??;
    let branch = crate::git::branches::current_branch_ref(repo_path)
        .await
        .ok()?;
    if head == landing.head || branch != landing.branch {
        return None;
    }
    let parents = commit_parents(repo_path, &head).await?;
    if !parents
        .iter()
        .eq([&landing.head].into_iter().chain(&landing.merge_head))
    {
        return None;
    }
    let recognised = match landing.made {
        LandedAs::Message(message) => {
            // ASCII whitespace alone, as git trims: it keeps a no-break space.
            let mut asked = message.lines().map(str::trim_ascii_end);
            let asked = asked.find(|l| !l.is_empty())?;
            let landed = commit_message(repo_path, &head).await?;
            landed.lines().next()?.trim_ascii_end() == asked
        }
        LandedAs::MergeConclusion => landing.merge_head.is_some(),
        LandedAs::CherryPick { of, .. } => is_pick_of(repo_path, &head, of).await?,
        LandedAs::Revert { of } => {
            // The second is a merge's, which goes on in the next line (measured, git 2.51.1).
            let own = [
                format!("This reverts commit {of}."),
                format!("This reverts commit {of}, reversing"),
            ];
            let landed = commit_message(repo_path, &head).await?;
            landed
                .lines()
                .any(|l| own.iter().any(|o| o == l.trim_ascii_end()))
        }
    };
    if !recognised {
        return None;
    }
    // Read last: the caller may clear git's state on this answer, and a terminal can start
    // an operation at any time.
    let git_dir = crate::git::ops::absolute_git_dir(repo_path).await?;
    if !matches!(git_dir.join("sequencer").try_exists(), Ok(false)) {
        return None;
    }
    let own_marker = match landing.made {
        LandedAs::CherryPick {
            of,
            marker_may_remain: true,
        } => {
            marker_oid(repo_path, "CHERRY_PICK_HEAD")
                .await
                .ok()?
                .as_deref()
                == Some(of)
        }
        _ => false,
    };
    // MERGE_AUTOSTASH too: git re-applies it after `post-commit`, so while it is there the
    // user's own edits are in no file.
    for marker in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "MERGE_AUTOSTASH",
    ] {
        let own = own_marker && marker == "CHERRY_PICK_HEAD";
        if !own && !ref_is_absent(repo_path, marker).await {
            return None;
        }
    }
    Some(head)
}

/// Whether `oid` has the subject, author, email and author date of the commit `of`; `None`
/// when either can't be read.
async fn is_pick_of(repo_path: &str, oid: &str, of: &str) -> Option<bool> {
    let picked = "--format=%an%x00%ae%x00%ad%x00%s";
    let made = commit_text(repo_path, oid, picked).await?;
    Some(made == commit_text(repo_path, of, picked).await?)
}

/// Whether git's own marker `name` (`CHERRY_PICK_HEAD` and its like) is there; a failed read
/// is an error. Asked of git because a reftable repository keeps markers out of the git dir,
/// and by full name because `rev-parse` also finds a tag or a branch called that. With the
/// setting off git answers with the marker first, never "ambiguous" (measured, git 2.51.1).
pub(super) async fn marker_present(repo_path: &str, name: &str) -> AppResult<bool> {
    let args = [
        "-c",
        "core.warnAmbiguousRefs=false",
        "rev-parse",
        "--verify",
        "--quiet",
        "--symbolic-full-name",
        name,
    ];
    let out = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    match out.code {
        0 => Ok(out.stdout_lossy().trim() == name),
        1 if out.stdout.is_empty() && out.stderr.is_empty() => Ok(false),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// The object git's own marker `name` holds, `None` when there is no such marker. One that is
/// there and can't be resolved is a failed read.
pub(crate) async fn marker_oid(repo_path: &str, name: &str) -> AppResult<Option<String>> {
    if !marker_present(repo_path, name).await? {
        return Ok(None);
    }
    let oid = ref_oid(repo_path, name).await?;
    oid.map(Some)
        .ok_or_else(|| AppError::Command(format!("couldn't read {name}")))
}

/// Whether git answers that its own marker `name` isn't there. A failed read is no answer.
pub(crate) async fn ref_is_absent(repo_path: &str, name: &str) -> bool {
    matches!(marker_present(repo_path, name).await, Ok(false))
}

/// `oid` through one `log` format, dates raw; `None` when it can't be read. In UTF-8 whatever
/// `i18n.logOutputEncoding` says, and as bytes, since a lossy decode makes texts equal that
/// aren't.
async fn commit_text(repo_path: &str, oid: &str, format: &str) -> Option<Vec<u8>> {
    let args = [
        "log",
        "-1",
        "--no-show-signature",
        "--encoding=UTF-8",
        "--date=raw",
        format,
        oid,
    ];
    let out = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT)
        .await
        .ok()?;
    (out.code == 0).then_some(out.stdout)
}

/// `oid`'s whole message; `None` when it can't be read or isn't UTF-8.
async fn commit_message(repo_path: &str, oid: &str) -> Option<String> {
    String::from_utf8(commit_text(repo_path, oid, "--format=%B").await?).ok()
}

/// The refusal an undo gets when HEAD is no longer the commit the user chose.
/// KEEP IN STEP: this exact sentence is the one wording for a moved-HEAD undo on
/// every route (GUI toast, MCP tool error); ops.rs and branches/ carry the
/// ref-move refusals (reset and delete) of its "… — nothing was <verb>." shape.
const UNDO_HEAD_MOVED: &str = "The latest commit changed — nothing was undone.";

/// The refusal an undo gets when HEAD sits on another branch (or none) than the one
/// the user saw, even at the same commit. KEEP IN STEP with the family above.
const UNDO_BRANCH_SWITCHED: &str = "The checked-out branch changed — nothing was undone.";

/// The refusal for an undo while a merge is stopped (MERGE_HEAD): `reset --soft` refuses
/// there, and the undo's `update-ref` would not. KEEP IN STEP with the family above.
// KEEP IN STEP: HistoryPanel.tsx's `UNDO_MID_MERGE` toasts this exact sentence on the
// hotkey and palette routes, and its menu row shows a short form.
const UNDO_MID_MERGE: &str =
    "A merge is in progress — finish or abort it first; nothing was undone.";

/// The refusal for an undo over unmerged entries with no merge stopped (a conflicted
/// squash, stash pop or rebase), the other half of `reset --soft`'s refusal. KEEP IN STEP
/// with the family above.
// KEEP IN STEP: HistoryPanel.tsx's `UNDO_UNRESOLVED` toasts this exact sentence on the
// hotkey and palette routes, and its menu row shows a short form.
const UNDO_UNRESOLVED: &str = "Resolve the conflicts first; nothing was undone.";

/// The refusal for an undo whose operation-state read could not resolve the git dir:
/// without it a stopped merge or pick is invisible, and the undo would move the branch
/// under it. KEEP IN STEP with the family above.
const UNDO_STATE_UNREAD: &str = "Couldn't read the repository's state; nothing was undone.";

/// The GUI undo's refusal for a HEAD a remote already has, by the History menu's own
/// test (`head_published`). KEEP IN STEP with the family above.
// KEEP IN STEP: HistoryPanel.tsx's `UNDO_ALREADY_PUSHED` carries this exact sentence.
const UNDO_ALREADY_PUSHED: &str = "The latest commit is already pushed — nothing was undone.";

/// The GUI undo's refusal when a publication probe fails: a defaulted "not pushed"
/// would undo a commit a remote may have. KEEP IN STEP with the family above.
// KEEP IN STEP: HistoryPanel.tsx's `UNDO_PUSHED_UNCHECKED` carries this exact sentence.
const UNDO_PUSHED_UNCHECKED: &str = "Couldn't check which commits are pushed; nothing was undone.";

/// The refusal for an undo while a cherry-pick or revert is stopped: `reset --soft` would
/// cancel it, clearing its sequencer only on the last pick. KEEP IN STEP with the family above.
// KEEP IN STEP: HistoryPanel.tsx's `UNDO_MID_PICK` toasts this exact sentence on the
// hotkey and palette routes, and its menu row shows a short form.
const UNDO_MID_PICK: &str =
    "A cherry-pick or revert is in progress — finish or abort it first; nothing was undone.";

/// The refusal for a detached HEAD at a parentless commit: `update-ref -d HEAD`
/// there deletes `.git/HEAD` itself and git stops recognizing the repository
/// (measured, git 2.51.1).
/// KEEP IN STEP: HistoryPanel.tsx's `UNDO_DETACHED_ROOT` toasts this exact sentence on
/// the hotkey and palette routes; its menu item shows a short form.
const UNDO_DETACHED_ROOT: &str =
    "HEAD is detached at the repository's first commit — nothing to undo onto.";

/// The refusal for a shallow clone's boundary commit: its parent is recorded but was
/// never fetched, so `HEAD~1` can't resolve, and the root arm would delete the branch.
/// KEEP IN STEP: HistoryPanel.tsx's `UNDO_SHALLOW_BOUNDARY` carries this exact
/// sentence.
const UNDO_SHALLOW_BOUNDARY: &str =
    "The latest commit's parent isn't in this shallow clone — nothing was undone. Run git fetch --deepen=1 in a terminal, then undo again.";

async fn records_parent(repo_path: &str, oid: &str) -> AppResult<bool> {
    // The raw object, not `rev-list --parents`: a shallow graft hides the parent
    // line from traversal but not from the commit itself (measured, git 2.51.1).
    let object = run_git_raw(
        Some(repo_path),
        &["cat-file", "commit", oid],
        DEFAULT_TIMEOUT,
    )
    .await?;
    if object.code != 0 {
        return Err(AppError::Git {
            code: object.code,
            stderr: object.full_failure_text(),
        });
    }
    let text = object.stdout_lossy();
    let mut header = text.lines().take_while(|line| !line.is_empty());
    Ok(header.any(|line| line.starts_with("parent ")))
}

/// Whether a remote already has `head_oid`, by the History menu's own test
/// (`undoPushedHold`): a branch whose upstream resolves asks whether that upstream
/// contains it (a local upstream included); detached, with no upstream, or with one gone,
/// whether any remote-tracking ref does. Any failed probe is an Err, never a defaulted
/// "not pushed". The branch is the pin's, read from HEAD only when unpinned: a switch
/// after the caller's pin check must not swap in another branch's upstream.
async fn head_published(repo_path: &str, head_oid: &str, pin: &ExpectedRef) -> AppResult<bool> {
    let failed = |out: &GitOutput| AppError::Git {
        code: out.code,
        stderr: out.full_failure_text(),
    };
    let branch_ref = match pin.cas_ref(repo_path).await? {
        CasRef::Branch(full) => Some(full),
        CasRef::Detached(_) => None,
    };
    let upstream_oid = match branch_ref {
        Some(branch_ref) => {
            let listed = run_git_raw(
                Some(repo_path),
                &["for-each-ref", "--format=%(upstream)", &branch_ref],
                DEFAULT_TIMEOUT,
            )
            .await?;
            if listed.code != 0 {
                return Err(failed(&listed));
            }
            // Only the line terminator: git allows trailing Unicode whitespace in a name.
            let listed = listed.stdout_lossy();
            let upstream_ref = listed.trim_end_matches(['\r', '\n']);
            if upstream_ref.is_empty() {
                None
            } else {
                upstream_tip(repo_path, upstream_ref).await?
            }
        }
        None => None,
    };
    let Some(upstream_oid) = upstream_oid else {
        return crate::git::branches::commit_on_remote(repo_path.to_string(), head_oid.to_string())
            .await;
    };
    let ancestor = run_git_raw(
        Some(repo_path),
        &["merge-base", "--is-ancestor", head_oid, &upstream_oid],
        DEFAULT_TIMEOUT,
    )
    .await?;
    match ancestor.code {
        0 => Ok(true),
        1 => Ok(false),
        _ => Err(failed(&ancestor)),
    }
}

/// The commit `upstream_ref` names, by that exact full ref; `None` when it is absent (the
/// menu's "gone"). `for-each-ref`, never `rev-parse`: revision lookup would resolve a
/// same-named tag for an absent ref, and exits as for an absent one on a missing object,
/// which `for-each-ref` refuses (exit 128). A tip that isn't a commit is an Err too.
async fn upstream_tip(repo_path: &str, upstream_ref: &str) -> AppResult<Option<String>> {
    let out = run_git_raw(
        Some(repo_path),
        &[
            "for-each-ref",
            "--format=%(objecttype) %(objectname) %(refname)",
            upstream_ref,
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    // The pattern also matches refs below it (`<ref>/x`), so only the exact name counts.
    let text = out.stdout_lossy();
    let Some(line) = text
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .find(|line| line.splitn(3, ' ').nth(2) == Some(upstream_ref))
    else {
        return Ok(None);
    };
    match line.split_once(' ') {
        Some(("commit", rest)) => Ok(rest.split_once(' ').map(|(oid, _)| oid.to_string())),
        _ => Err(AppError::Git {
            code: 1,
            stderr: format!("{upstream_ref} doesn't point at a commit: {line}"),
        }),
    }
}

#[tauri::command]
pub async fn git_commit_records_parent(repo_path: String, hash: String) -> AppResult<bool> {
    crate::git::history::validate_hash(&hash)?;
    records_parent(&repo_path, &hash).await
}

#[tauri::command]
pub async fn git_undo_commit(
    state: State<'_, AppState>,
    repo_path: String,
    expected_head: String,
    expected_branch: String,
) -> AppResult<()> {
    let expected_ref = ExpectedRef::from_wire(Some(expected_branch))?;
    undo_commit_inner(&state, repo_path, Some(expected_head), expected_ref, true).await
}

/// The MCP undo: `undo_commit_inner` without the publication check, so the tool keeps
/// undoing whatever HEAD is, pushed or not.
pub(crate) async fn git_undo_commit_core(
    state: &AppState,
    repo_path: String,
    expected_head: Option<String>,
    expected_ref: ExpectedRef,
) -> AppResult<()> {
    undo_commit_inner(state, repo_path, expected_head, expected_ref, false).await
}

/// Undoes the latest commit, keeping its changes staged (soft reset). A root commit
/// has no parent to reset to, so the branch ref is deleted instead, leaving the repo
/// in the pre-first-commit state.
///
/// Every read and the mutation share one working-tree hold. With `expected_head`
/// the undo runs only while HEAD is still that full oid, and with `expected_ref` only
/// while HEAD names that branch (or none); `None` and `Any` (the MCP default)
/// undo whatever HEAD is. Either way the ref moves (or, at a root commit, is deleted) by
/// compare-and-swap against the oid read under the hold, so a commit a separate process
/// lands after the checks refuses the undo, and HEAD is re-read right after the move, so
/// that process's branch switch puts the branch back and refuses too. A switch landing
/// after that re-read is unseen.
///
/// With `refuse_published` (the GUI) a HEAD a remote already has refuses after the
/// mid-operation refusals, which outrank it. A push landing after that check and before
/// the ref move is unseen too.
///
/// `update-ref` skips both `reset --soft`'s mid-merge refusal and its cancelling of a
/// stopped pick, so both arms refuse those states first.
async fn undo_commit_inner(
    state: &AppState,
    repo_path: String,
    expected_head: Option<String>,
    expected_ref: ExpectedRef,
    refuse_published: bool,
) -> AppResult<()> {
    let moved = || AppError::Git {
        code: 1,
        stderr: UNDO_HEAD_MOVED.to_string(),
    };
    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "an undo").await?;
    if expected_ref.moved(&repo_path).await? {
        return Err(AppError::Git {
            code: 1,
            stderr: UNDO_BRANCH_SWITCHED.to_string(),
        });
    }
    // `None` is an unborn HEAD: nothing a pin could name is there. Unpinned, it
    // falls through to the root arm unchanged, where git's update-ref is a no-op.
    let head = ref_oid(&repo_path, "HEAD").await?;
    if let Some(expected) = &expected_head {
        if head.as_deref() != Some(expected.as_str()) {
            return Err(moved());
        }
    }
    if head.is_some() {
        let refuse = |copy: &str| AppError::Git {
            code: 1,
            stderr: copy.to_string(),
        };
        let ops = crate::git::ops::op_state_strict(&repo_path)
            .await
            .map_err(|_| refuse(UNDO_STATE_UNREAD))?;
        if ops.cherry_picking || ops.reverting {
            return Err(refuse(UNDO_MID_PICK));
        }
        // The pair `reset --soft` itself refuses on (measured, git 2.51.1).
        if ops.merging {
            return Err(refuse(UNDO_MID_MERGE));
        }
        if crate::git::ops::has_unmerged(&repo_path).await? {
            return Err(refuse(UNDO_UNRESOLVED));
        }
        if let (true, Some(head_oid)) = (refuse_published, &head) {
            match head_published(&repo_path, head_oid, &expected_ref).await {
                Ok(false) => {}
                Ok(true) => return Err(refuse(UNDO_ALREADY_PUSHED)),
                Err(_) => return Err(refuse(UNDO_PUSHED_UNCHECKED)),
            }
        }
    }
    // The parent of the oid read above, never `HEAD~1` again: a switch between two
    // HEAD-relative reads would aim this branch at another branch's parent.
    let parent = match &head {
        Some(head_oid) => ref_oid(&repo_path, &format!("{head_oid}~1")).await?,
        None => None,
    };
    if let (Some(head_oid), Some(parent)) = (&head, parent) {
        return soft_undo(&repo_path, &expected_ref, head_oid, &parent).await;
    }
    let head_oid = head.unwrap_or_default();
    // What the root arm deletes: the pinned branch, or unpinned the ref HEAD names under
    // this hold; `None` when unborn, where the arm deletes `HEAD` and git does nothing.
    let mut target: Option<String> = None;
    if !head_oid.is_empty() {
        if records_parent(&repo_path, &head_oid).await? {
            return Err(AppError::Git {
                code: 1,
                stderr: UNDO_SHALLOW_BOUNDARY.to_string(),
            });
        }
        #[cfg(test)]
        run_phase_hook(&UNDO_ROOT_TARGET_HOOK).await;
        // Fails closed: a detached HEAD refuses, and a failed read refuses with git's own
        // error rather than risk deleting HEAD itself.
        let CasRef::Branch(named) = expected_ref.cas_ref(&repo_path).await? else {
            return Err(AppError::Git {
                code: 1,
                stderr: UNDO_DETACHED_ROOT.to_string(),
            });
        };
        target = Some(named);
    }
    #[cfg(test)]
    run_phase_hook(&UNDO_ROOT_HOOK).await;
    // The old value (passed even unpinned) means a branch that just gained a commit is
    // never deleted; naming the ref means another process's switch can't redirect it.
    let out = match &target {
        None => {
            run_git_raw_index_retry(&repo_path, &["update-ref", "-d", "HEAD"], DEFAULT_TIMEOUT)
                .await?
        }
        Some(full_ref) => delete_root_ref(&repo_path, full_ref, &head_oid).await?,
    };
    if out.code != 0 {
        // A failed compare-and-swap reads as moved only when that ref really moved; a
        // stale ref `.lock` keeps git's own error.
        if let Some(full_ref) = &target {
            if ref_oid(&repo_path, full_ref).await?.as_deref() != Some(head_oid.as_str()) {
                return Err(moved());
            }
        }
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    if let Some(full_ref) = target {
        #[cfg(test)]
        run_phase_hook(&UNDO_ROOT_DELETED_HOOK).await;
        // A switch that lands on another branch after the delete gets the branch re-created,
        // only while it is still absent.
        CasRef::Branch(full_ref)
            .refuse_if_switched(
                &repo_path,
                Some(&head_oid),
                None,
                UNDO_BRANCH_SWITCHED,
                "undo",
                false,
            )
            .await?;
    }
    Ok(())
}

/// The undo of a commit with a parent: `reset --soft`'s ref move as a compare-and-swap of
/// the ref HEAD named under the hold, from `head_oid` to `parent`. The index and tree stay
/// as they are, so the undone commit's changes stay staged. The caller has already refused
/// the mid-operation states.
async fn soft_undo(
    repo_path: &str,
    pin: &ExpectedRef,
    head_oid: &str,
    parent: &str,
) -> AppResult<()> {
    let cas = pin.cas_ref(repo_path).await?;
    #[cfg(test)]
    run_phase_hook(&UNDO_SOFT_HOOK).await;
    let out = cas
        .swap(repo_path, "reset: moving to HEAD~1", parent, Some(head_oid))
        .await?;
    if out.code != 0 {
        return Err(cas
            .refusal(
                repo_path,
                pin,
                Some(head_oid),
                &out,
                UNDO_HEAD_MOVED,
                UNDO_BRANCH_SWITCHED,
            )
            .await?);
    }
    #[cfg(test)]
    run_phase_hook(&UNDO_SWAPPED_HOOK).await;
    cas.refuse_if_switched(
        repo_path,
        Some(head_oid),
        Some(parent),
        UNDO_BRANCH_SWITCHED,
        "undo",
        false,
    )
    .await?;
    record_orig_head(repo_path, head_oid).await;
    crate::git::ops::clear_branch_state(repo_path).await;
    Ok(())
}

/// A test seam awaited inside a rewrite's hold, where a raw `git` spawned by the test is a
/// separate process: exactly the racer the compare-and-swaps answer.
#[cfg(test)]
pub(crate) type PhaseHook = std::sync::Arc<
    dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync,
>;

#[cfg(test)]
tokio::task_local! {
    /// After the detached re-check and before the swap, including rollback swaps.
    static DETACHED_SWAP_HOOK: PhaseHook;
    /// After the re-attachment pre-check and before its ref write.
    static REATTACH_HOOK: PhaseHook;
    /// Awaited by the root undo it is scoped to, after it chose the ref to delete and
    /// before the delete, so a test can switch HEAD inside that window.
    static UNDO_ROOT_HOOK: PhaseHook;
    /// Awaited by the root undo it is scoped to, after the pin checks and before it
    /// chooses the ref to delete, so a test can switch HEAD inside that window.
    static UNDO_ROOT_TARGET_HOOK: PhaseHook;
    /// Awaited by the pinned amend it is scoped to, after its sign-off is decided and before
    /// the pin checks, so a test can move HEAD inside that window.
    static AMEND_SIGNOFF_HOOK: PhaseHook;
    /// Awaited by the pinned amend it is scoped to, after the pin checks and before the
    /// `commit --amend` spawn, so a test can move HEAD inside that window.
    static AMEND_PHASE_HOOK: PhaseHook;
    /// Awaited by the soft undo it is scoped to, after the head and parent reads and
    /// before the compare-and-swap, so a test can move HEAD inside that window.
    static UNDO_SOFT_HOOK: PhaseHook;
    /// Awaited by the soft undo it is scoped to, after the compare-and-swap landed and
    /// before HEAD is re-read, so a test can switch branches inside that window.
    static UNDO_SWAPPED_HOOK: PhaseHook;
    /// Awaited by the root undo it is scoped to, after the branch delete landed and before
    /// HEAD is re-read, so a test can switch branches inside that window.
    static UNDO_ROOT_DELETED_HOOK: PhaseHook;
}

/// Runs `hook`'s seam when the calling task is scoped to one.
#[cfg(test)]
pub(crate) async fn run_phase_hook(hook: &'static tokio::task::LocalKey<PhaseHook>) {
    if let Ok(wait) = hook.try_with(|hook| hook()) {
        wait.await;
    }
}

/// A seam that runs each of `steps` in `repo` as a raw `git` process. Test-only.
#[cfg(test)]
pub(crate) fn racing_git(repo: &str, steps: &[&[&str]]) -> PhaseHook {
    let repo = repo.to_string();
    let steps: Vec<Vec<String>> = steps
        .iter()
        .map(|step| step.iter().map(|arg| arg.to_string()).collect())
        .collect();
    std::sync::Arc::new(move || {
        let (repo, steps) = (repo.clone(), steps.clone());
        Box::pin(async move {
            for step in &steps {
                let args: Vec<&str> = step.iter().map(String::as_str).collect();
                run_git(Some(&repo), &args, crate::git::runner::TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap_or_else(|e| panic!("the racer's git {args:?} failed: {e}"));
            }
        })
    })
}

/// A racer fires once even when a rollback reaches the same seam again.
#[cfg(test)]
fn once(hook: PhaseHook) -> PhaseHook {
    let fired = std::sync::atomic::AtomicBool::new(false);
    std::sync::Arc::new(move || {
        if fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
            Box::pin(async {})
        } else {
            hook()
        }
    })
}

/// A seam that commits a new `file` in `repo` through raw `git`, recording the racer's
/// commit in the returned slot. Test-only.
#[cfg(test)]
pub(crate) fn racing_commit(
    repo: &str,
    file: &str,
) -> (PhaseHook, std::sync::Arc<std::sync::Mutex<Option<String>>>) {
    let landed = std::sync::Arc::new(std::sync::Mutex::new(None));
    let (repo, file, slot) = (repo.to_string(), file.to_string(), landed.clone());
    let hook: PhaseHook = std::sync::Arc::new(move || {
        let (repo, file, slot) = (repo.clone(), file.clone(), slot.clone());
        Box::pin(async move {
            std::fs::write(std::path::Path::new(&repo).join(&file), "racer\n").unwrap();
            for args in [&["add", "-A"][..], &["commit", "-qm", "racer"]] {
                run_git(Some(&repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap();
            }
            *slot.lock().unwrap() = Some(head_hash(&repo).await.unwrap());
        })
    });
    (hook, landed)
}

/// The root undo's mutation: deletes `full_ref` only while it still points at `oid`.
/// Never `HEAD`: `update-ref` dereferences a symbolic HEAD when it runs, so a switch
/// that lands after the caller's checks would redirect the delete to another branch.
/// It can't also verify HEAD in the same transaction: git 2.51.1 refuses `symref-verify
/// HEAD` beside a delete of its referent ("fatal: prepare: multiple updates for 'HEAD'
/// (including one via its referent 'refs/heads/main') are not allowed", measured).
async fn delete_root_ref(repo_path: &str, full_ref: &str, oid: &str) -> AppResult<GitOutput> {
    run_git_raw_index_retry(
        repo_path,
        &["update-ref", "-d", full_ref, oid],
        DEFAULT_TIMEOUT,
    )
    .await
}

/// The oid `name` resolves to, `None` when it doesn't resolve.
pub(crate) async fn ref_oid(repo_path: &str, name: &str) -> AppResult<Option<String>> {
    let out = run_git_raw(
        Some(repo_path),
        &["rev-parse", "--verify", "--quiet", name],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok((out.code == 0).then(|| out.stdout_lossy().trim().to_string()))
}

#[tauri::command]
pub async fn git_recent_commits(repo_path: String, limit: u32) -> AppResult<Vec<CommitSummary>> {
    let head_exists = run_git_raw(
        Some(&repo_path),
        &["rev-parse", "--verify", "--quiet", "HEAD"],
        DEFAULT_TIMEOUT,
    )
    .await?
    .code
        == 0;
    if !head_exists {
        return Ok(Vec::new());
    }

    let limit_arg = limit.to_string();
    let out = run_git(
        Some(&repo_path),
        &["log", "-n", &limit_arg, LOG_FORMAT],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(parse_commit_log(&out.stdout_lossy()))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::branch_state_fixtures::{
        branch_state_present, stop_an_autostashed_squash, write_unguarded_branch_state,
    };
    use crate::git::runner::{
        expire_before_spawn, expire_in_hook, GIT_RUN_EXPIRY, TEST_GIT_HANG_GUARD,
    };
    use crate::proc_tree::test_support::remove_when_free;

    async fn run(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    #[tokio::test]
    async fn a_default_branch_is_refused_as_a_first_branch_is() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("global.config");
        let before = "[user]\n\tname = Sam\n";
        std::fs::write(&file, before).unwrap();
        let path = file.to_string_lossy().into_owned();
        let own = [("GIT_CONFIG_GLOBAL", path.as_str())];
        for bad in ["end.lock", "a//b", "gd/session/x", "GD/Session/x", "", "  "] {
            let set = set_global_default_branch(bad, &own).await;
            assert!(
                matches!(&set, Err(AppError::InvalidArgument(_))),
                "{bad:?}: {set:?}"
            );
            assert_eq!(std::fs::read_to_string(&file).unwrap(), before, "{bad:?}");
        }
        set_global_default_branch(" feat/x ", &own).await.unwrap();
        let read = ["config", "--global", "--get", "init.defaultBranch"];
        let saved = run_git_raw_env(None, &read, &own, TEST_GIT_HANG_GUARD).await;
        assert_eq!(saved.unwrap().stdout_lossy(), "feat/x\n");
    }

    /// The next `git init` anywhere takes this name, and git makes a branch `@` without a word.
    #[tokio::test]
    async fn a_default_branch_that_reads_as_a_revision_is_refused() {
        for bad in ["@", " @ ", "a~1", "a^", "a..b", "a@{1}", "a b", "-x", ""] {
            let set = git_set_global_default_branch(bad.into()).await;
            assert!(
                matches!(&set, Err(AppError::InvalidArgument(_))),
                "{bad:?}: {set:?}"
            );
        }
    }

    /// The author of an agent session's snapshot is GitDesktop, nobody's co-author.
    #[tokio::test]
    async fn commit_authors_leave_out_session_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        run(&repo, &["init", "-q"]).await;
        run(&repo, &["config", "user.name", "Ann"]).await;
        run(&repo, &["config", "user.email", "ann@example.com"]).await;
        let snapshot = [
            "-c",
            "user.name=GitDesktop",
            "-c",
            "user.email=checkpoints@gitdesktop.invalid",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "snapshot",
        ];
        run(&repo, &snapshot).await;
        let hidden = "refs/gitdesktop/checkpoints/s1/0-before";
        run(&repo, &["update-ref", hidden, "HEAD"]).await;
        run(&repo, &["update-ref", "-d", "HEAD"]).await;
        let names = async || {
            let authors = git_commit_authors(repo.clone()).await.unwrap();
            authors.into_iter().map(|a| a.name).collect::<Vec<_>>()
        };
        assert_eq!(names().await, [""; 0], "the only ref is a hidden one");

        run(&repo, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
        assert_eq!(names().await, ["Ann"]);
    }

    async fn supports_symref_transactions() -> bool {
        static SUPPORTED: tokio::sync::OnceCell<bool> = tokio::sync::OnceCell::const_new();
        *SUPPORTED
            .get_or_init(|| async {
                let version = run_git(None, &["version"], TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
                    .stdout_lossy();
                let mut parts = version
                    .trim()
                    .strip_prefix("git version ")
                    .expect("git version prefix")
                    .split('.');
                let major: u32 = parts.next().unwrap().parse().expect("git major version");
                let minor: u32 = parts.next().unwrap().parse().expect("git minor version");
                (major, minor) >= (2, 46)
            })
            .await
    }

    /// Every local value of `key`, empty when unset.
    async fn local_values(repo: &str, key: &str) -> Vec<String> {
        run_git_raw(
            Some(repo),
            &["config", "--local", "--get-all", key],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy()
        .lines()
        .map(str::to_string)
        .collect()
    }

    /// Under the held-lock seam, neither identity path leaves a half-set author: a
    /// first-attempt loss lands both keys through the retry (name: two attempts, then
    /// email: one), a lock held throughout fails before either key changes, and setting
    /// or clearing replaces or removes every value of a multi-valued key. Clearing what
    /// was never set is git's exit 5, a success.
    #[tokio::test]
    async fn the_identity_override_never_lands_half_set() {
        use crate::git::runner::{
            hold_config_lock, is_config_lock_contention, release_config_lock_before_attempt,
            CONFIG_WRITE_ATTEMPT_HOOK,
        };
        use std::sync::atomic::Ordering;
        let dir = tempfile::Builder::new()
            .prefix("gd-identity-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        run(&repo, &["init", "-q"]).await;
        let lock = dir.path().join(".git").join("config.lock");
        let identity = || async {
            (
                local_values(&repo, "user.name").await,
                local_values(&repo, "user.email").await,
            )
        };
        let set = |name: &str, email: &str| {
            git_set_local_identity(repo.clone(), name.into(), email.into())
        };

        git_set_local_identity(repo.clone(), String::new(), String::new())
            .await
            .expect("clearing a never-set override succeeds");

        hold_config_lock(dir.path());
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), 2);
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(hook, set("Ann", "ann@t.local"))
            .await
            .expect("the set lands through the retry");
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        let ann = (vec!["Ann".to_string()], vec!["ann@t.local".to_string()]);
        assert_eq!(identity().await, ann);

        hold_config_lock(dir.path());
        // The canary: a set or unset that loses the lock exits 255 with nothing changed.
        for args in [
            &["config", "--local", "user.name", "Bob"][..],
            &["config", "--local", "--replace-all", "user.name", "Bob"],
            &["config", "--local", "--unset-all", "user.name"],
        ] {
            let raw = run_git_raw(Some(&repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(raw.code, 255, "{args:?}: {}", raw.stderr);
            assert!(is_config_lock_contention(&raw.stderr), "{}", raw.stderr);
        }
        for result in [set("Bob", "bob@t.local").await, set("", "").await] {
            let err = result.expect_err("a lock held through the retry fails");
            assert!(
                matches!(&err, AppError::Git { stderr, .. } if is_config_lock_contention(stderr)),
                "{err:?}"
            );
            assert_eq!(identity().await, ann, "neither key changed");
        }
        std::fs::remove_file(&lock).unwrap();

        run(&repo, &["config", "--local", "--add", "user.name", "Extra"]).await;
        // Why the clear is `--unset-all`: plain `--unset` exits 5, the never-set code,
        // on a multi-valued key while removing nothing.
        let plain = run_git_raw(
            Some(&repo),
            &["config", "--local", "--unset", "user.name"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(plain.code, 5, "{}", plain.stderr);
        assert_eq!(local_values(&repo, "user.name").await, ["Ann", "Extra"]);
        // Why the set is `--replace-all`: a plain set exits 5 there too, writing nothing.
        let plain = run_git_raw(
            Some(&repo),
            &["config", "--local", "user.name", "Bob"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(plain.code, 5, "{}", plain.stderr);
        assert_eq!(local_values(&repo, "user.name").await, ["Ann", "Extra"]);
        set("Cara", "cara@t.local")
            .await
            .expect("the set replaces every value");
        assert_eq!(
            identity().await,
            (vec!["Cara".to_string()], vec!["cara@t.local".to_string()])
        );

        run(&repo, &["config", "--local", "--add", "user.name", "Extra"]).await;
        hold_config_lock(dir.path());
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), 2);
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(hook, set("", ""))
            .await
            .expect("the clear lands through the retry");
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        assert_eq!(identity().await, (vec![], vec![]), "no value survives");
    }

    /// The recent-commits list shares History's log format + parser, so its rows
    /// carry the `%D` tag decorations and the `%P` merge flag.
    #[tokio::test]
    async fn recent_commits_carry_tags_and_merge_flags() {
        let dir = tempfile::Builder::new()
            .prefix("gd-recent-commits-")
            .tempdir()
            .expect("create temp dir");
        let root = dir.path();
        let repo = root.to_string_lossy().into_owned();
        run(&repo, &["init", "-q"]).await;
        run(&repo, &["config", "user.email", "t@t.local"]).await;
        run(&repo, &["config", "user.name", "T"]).await;

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        // `git init` picks the default branch name from the host's config.
        let base_branch = run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();

        run(&repo, &["checkout", "-qb", "feature"]).await;
        std::fs::write(root.join("feature.txt"), "feature\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "feature work"]).await;

        run(&repo, &["checkout", "-q", &base_branch]).await;
        std::fs::write(root.join("base.txt"), "base\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base work"]).await;
        run(&repo, &["tag", "v1.0"]).await;
        // `--no-ff` so the fixture has a real two-parent commit to report on.
        run(&repo, &["merge", "-q", "--no-ff", "--no-edit", "feature"]).await;

        let commits = git_recent_commits(repo.clone(), 10)
            .await
            .expect("the log reads");

        assert!(
            commits[0].is_merge,
            "the newest commit is the merge: {:?}",
            commits[0]
        );
        assert!(commits[0].tags.is_empty(), "the merge carries no tag");
        let tagged = commits
            .iter()
            .find(|c| c.subject == "base work")
            .expect("the tagged commit is in range");
        assert_eq!(tagged.tags, vec!["v1.0".to_string()]);
        assert!(!tagged.is_merge, "an ordinary commit has one parent");
    }

    /// A temp repo with a local identity, so commits work on any host config.
    async fn amend_fixture(prefix: &str, init_args: &[&str]) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(prefix)
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        let mut init = vec!["init", "-q"];
        init.extend_from_slice(init_args);
        run(&repo, &init).await;
        run(&repo, &["config", "user.email", "t@t.local"]).await;
        run(&repo, &["config", "user.name", "T"]).await;
        (dir, repo)
    }

    /// Commits `file` with `subject` through raw git and returns the new HEAD.
    async fn raw_commit(dir: &tempfile::TempDir, repo: &str, file: &str, subject: &str) -> String {
        std::fs::write(dir.path().join(file), format!("{subject}\n")).unwrap();
        run(repo, &["add", "-A"]).await;
        run(repo, &["commit", "-qm", subject]).await;
        head(repo).await
    }

    async fn head(repo: &str) -> String {
        run(repo, &["rev-parse", "HEAD"]).await.trim().to_string()
    }

    async fn head_subject(repo: &str) -> String {
        run(repo, &["log", "-1", "--format=%s"])
            .await
            .trim()
            .to_string()
    }

    async fn amend_expecting(
        repo: &str,
        title: &str,
        expected: Option<String>,
    ) -> AppResult<CommitResult> {
        amend_on(repo, title, expected, ExpectedRef::Any).await
    }

    async fn amend_on(
        repo: &str,
        title: &str,
        expected: Option<String>,
        expected_ref: ExpectedRef,
    ) -> AppResult<CommitResult> {
        let state = AppState::default();
        git_commit_core_expecting(
            &state,
            repo.to_string(),
            title.to_string(),
            None,
            true,
            expected,
            expected_ref,
            CommitFlags::default(),
        )
        .await
    }

    fn assert_refused(result: AppResult<CommitResult>) {
        match result {
            Err(AppError::Git { stderr, .. }) => assert_eq!(stderr, AMEND_HEAD_MOVED),
            other => panic!("expected the head-moved refusal, got {other:?}"),
        }
    }

    /// The amend the user chose for A must not rewrite an outside commit B that
    /// became HEAD meanwhile. B carries a file: git itself refuses to amend past an
    /// empty commit, which would hide the defect.
    #[tokio::test]
    async fn amend_refuses_when_head_moved_and_leaves_head_alone() {
        let (dir, repo) = amend_fixture("gd-amend-moved-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;

        let result = amend_expecting(&repo, "A reworded", Some(a)).await;

        assert_eq!(head(&repo).await, b, "HEAD is still the outside commit");
        assert_eq!(head_subject(&repo).await, "B", "B's message is untouched");
        assert_refused(result);
    }

    #[tokio::test]
    async fn amend_with_current_head_rewrites_it() {
        let (dir, repo) = amend_fixture("gd-amend-current-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;

        let result = amend_expecting(&repo, "B reworded", Some(b.clone()))
            .await
            .expect("amending the current HEAD succeeds");

        assert_ne!(result.hash, b, "the amend minted a new commit");
        assert_eq!(head(&repo).await, result.hash);
        assert_eq!(head_subject(&repo).await, "B reworded");
        let parent = run(&repo, &["rev-parse", "HEAD~1"]).await;
        assert_eq!(parent.trim(), a, "the parent is preserved");
    }

    #[tokio::test]
    async fn amend_with_expected_head_works_detached() {
        let (dir, repo) = amend_fixture("gd-amend-detached-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        run(&repo, &["checkout", "-q", "--detach"]).await;

        amend_expecting(&repo, "B detached", Some(b))
            .await
            .expect("a detached HEAD amends when it matches");

        assert_eq!(head_subject(&repo).await, "B detached");
    }

    /// git's own unborn-amend error words it differently, so the exact refusal text
    /// proves the CAS answered before any commit spawned.
    #[tokio::test]
    async fn amend_expected_head_refuses_on_unborn() {
        let (_dir, repo) = amend_fixture("gd-amend-unborn-", &[]).await;

        let result = amend_expecting(&repo, "first", Some("0".repeat(40))).await;

        assert_refused(result);
        let probe = run_git_raw(
            Some(&repo),
            &["rev-parse", "--verify", "--quiet", "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(probe.code, 0, "the repo still has no HEAD");
    }

    /// The MCP commit tool passes no expected head and keeps amending whatever HEAD is.
    #[tokio::test]
    async fn amend_without_expected_keeps_rewriting_current_head() {
        let (dir, repo) = amend_fixture("gd-amend-none-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        raw_commit(&dir, &repo, "b.txt", "B").await;

        amend_expecting(&repo, "B via mcp", None)
            .await
            .expect("an amend with no expectation runs");

        assert_eq!(head_subject(&repo).await, "B via mcp");
    }

    #[tokio::test]
    async fn expected_head_compare_is_full_hash_in_sha256_repos() {
        let (dir, repo) = amend_fixture("gd-amend-sha256-", &["--object-format=sha256"]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        assert_eq!(a.len(), 64, "a sha256 oid");

        // Same 63-char prefix, different last digit: only a full compare tells them apart.
        let last = if a.ends_with('0') { '1' } else { '0' };
        let near_miss = format!("{}{last}", &a[..63]);
        assert_refused(amend_expecting(&repo, "A near miss", Some(near_miss)).await);
        assert_eq!(head(&repo).await, a);

        amend_expecting(&repo, "A sha256", Some(a))
            .await
            .expect("the full oid matches");
        assert_eq!(head_subject(&repo).await, "A sha256");
    }

    async fn undo(repo: &str, expected: Option<String>) -> AppResult<()> {
        undo_on(repo, expected, ExpectedRef::Any).await
    }

    async fn undo_on(repo: &str, expected: Option<String>, on: ExpectedRef) -> AppResult<()> {
        let state = AppState::default();
        git_undo_commit_core(&state, repo.to_string(), expected, on).await
    }

    /// The GUI route (`git_undo_commit`), whose `State` a test can't build.
    async fn undo_gui(repo: &str, expected: Option<String>, on: ExpectedRef) -> AppResult<()> {
        let state = AppState::default();
        undo_commit_inner(&state, repo.to_string(), expected, on, true).await
    }

    /// HEAD's branch name, as the GUI's status read reports it.
    async fn branch_here(repo: &str) -> ExpectedRef {
        ExpectedRef::Branch(
            run(repo, &["symbolic-ref", "--short", "HEAD"])
                .await
                .trim()
                .to_string(),
        )
    }

    fn assert_undo_refused(result: AppResult<()>, copy: &str) {
        match result {
            Err(AppError::Git { stderr, .. }) => assert_eq!(stderr, copy),
            other => panic!("expected the refusal {copy:?}, got {other:?}"),
        }
    }

    async fn porcelain(repo: &str) -> String {
        run(repo, &["status", "--porcelain"]).await
    }

    async fn has_head(repo: &str) -> bool {
        run_git_raw(
            Some(repo),
            &["rev-parse", "--verify", "--quiet", "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .code
            == 0
    }

    /// The undo the user chose for B must not unwind an outside commit C that became
    /// HEAD meanwhile; HEAD, index and tree stay exactly as C left them.
    #[tokio::test]
    async fn undo_commit_refuses_when_head_moved() {
        let (dir, repo) = amend_fixture("gd-undo-moved-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let c = raw_commit(&dir, &repo, "c.txt", "C").await;

        let result = undo(&repo, Some(b)).await;

        assert_undo_refused(result, UNDO_HEAD_MOVED);
        assert_eq!(head(&repo).await, c, "the outside commit is kept");
        assert_eq!(porcelain(&repo).await, "", "index and tree are untouched");
    }

    #[tokio::test]
    async fn undo_commit_with_current_head_undoes() {
        let (dir, repo) = amend_fixture("gd-undo-current-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;

        undo(&repo, Some(b))
            .await
            .expect("undoing the current HEAD succeeds");

        assert_eq!(head(&repo).await, a, "HEAD is back on the parent");
        assert_eq!(
            run(&repo, &["diff", "--cached", "--name-only"])
                .await
                .trim(),
            "b.txt",
            "the undone commit's changes stay staged"
        );
    }

    #[tokio::test]
    async fn undo_commit_root_arm_deletes_ref_when_expected_matches() {
        let (dir, repo) = amend_fixture("gd-undo-root-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;

        undo(&repo, Some(a))
            .await
            .expect("undoing the only commit succeeds");

        assert!(!has_head(&repo).await, "the branch is unborn again");
        assert_eq!(
            porcelain(&repo).await.trim(),
            "A  a.txt",
            "its file stays staged"
        );
    }

    /// A root-only branch measured by the user gains an outside commit before the
    /// undo runs: deleting the branch ref now would drop both commits.
    #[tokio::test]
    async fn undo_commit_refuses_root_arm_when_branch_gained_a_commit() {
        let (dir, repo) = amend_fixture("gd-undo-root-moved-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;

        let result = undo(&repo, Some(a.clone())).await;

        assert_undo_refused(result, UNDO_HEAD_MOVED);
        assert_eq!(head(&repo).await, b, "the branch ref survives");
        assert_eq!(run(&repo, &["rev-parse", "HEAD~1"]).await.trim(), a);
        assert_eq!(porcelain(&repo).await, "");
    }

    #[tokio::test]
    async fn undo_commit_expected_head_compare_is_full_hash_in_sha256_repos() {
        let (dir, repo) = amend_fixture("gd-undo-sha256-", &["--object-format=sha256"]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        assert_eq!(b.len(), 64, "a sha256 oid");

        // Same 63-char prefix, different last digit: only a full compare tells them apart.
        let last = if b.ends_with('0') { '1' } else { '0' };
        for stale in [format!("{}{last}", &b[..63]), b[..40].to_string()] {
            assert_undo_refused(undo(&repo, Some(stale)).await, UNDO_HEAD_MOVED);
            assert_eq!(head(&repo).await, b);
        }

        undo(&repo, Some(b)).await.expect("the full oid matches");
        assert_eq!(head(&repo).await, a);
    }

    #[tokio::test]
    async fn undo_commit_refuses_on_unborn_head() {
        let (_dir, repo) = amend_fixture("gd-undo-unborn-", &[]).await;

        assert_undo_refused(undo(&repo, Some("0".repeat(40))).await, UNDO_HEAD_MOVED);

        assert!(!has_head(&repo).await, "the repo still has no HEAD");
    }

    /// The MCP undo tool passes no expected head and keeps undoing whatever HEAD is.
    #[tokio::test]
    async fn undo_commit_without_expected_undoes_current_head() {
        let (dir, repo) = amend_fixture("gd-undo-none-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        raw_commit(&dir, &repo, "c.txt", "C").await;

        undo(&repo, None)
            .await
            .expect("an undo with no expectation runs");

        assert_eq!(head(&repo).await, b);
    }

    /// A stale ref lock fails the root arm's compare-and-swap with HEAD unmoved: that
    /// is git's own error, never the moved refusal. Clearing it is the success twin.
    #[tokio::test]
    async fn undo_commit_root_arm_keeps_gits_error_for_a_stale_ref_lock() {
        let (dir, repo) = amend_fixture("gd-undo-root-lock-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let full_ref = run(&repo, &["symbolic-ref", "HEAD"]).await;
        let lock = dir
            .path()
            .join(".git")
            .join(format!("{}.lock", full_ref.trim()));
        std::fs::write(&lock, "").unwrap();

        match undo(&repo, Some(a.clone())).await {
            Err(AppError::Git { stderr, .. }) => {
                assert_ne!(stderr, UNDO_HEAD_MOVED);
                assert!(stderr.contains(".lock"), "git's own error: {stderr}");
            }
            other => panic!("expected git's lock error, got {other:?}"),
        }
        assert_eq!(head(&repo).await, a, "the branch survives");

        std::fs::remove_file(&lock).unwrap();
        undo(&repo, Some(a))
            .await
            .expect("with the lock gone, the undo runs");
        assert!(!has_head(&repo).await);
    }

    /// Only the object's header counts toward the shallow check: a root commit whose
    /// MESSAGE carries a line starting `parent ` still takes the root arm.
    #[tokio::test]
    async fn undo_commit_root_arm_ignores_a_parent_line_in_the_message() {
        let (dir, repo) = amend_fixture("gd-undo-root-parent-msg-", &[]).await;
        std::fs::write(dir.path().join("a.txt"), "A\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        let fake = format!("parent {}", "1".repeat(40));
        run(&repo, &["commit", "-qm", "A", "-m", &fake]).await;
        let a = head(&repo).await;

        undo(&repo, Some(a))
            .await
            .expect("a message line is not a parent");

        assert!(!has_head(&repo).await, "the branch is unborn again");
    }

    #[tokio::test]
    async fn records_parent_is_false_for_a_true_root() {
        let (dir, repo) = amend_fixture("gd-records-parent-root-", &[]).await;
        let root = raw_commit(&dir, &repo, "a.txt", "A").await;

        assert!(!records_parent(&repo, &root).await.unwrap());
    }

    async fn shallow_boundary_fixture(prefix: &str) -> (tempfile::TempDir, String, String) {
        let (dir, source) = amend_fixture(prefix, &[]).await;
        raw_commit(&dir, &source, "a.txt", "A").await;
        raw_commit(&dir, &source, "b.txt", "B").await;
        // `--depth` is ignored for a plain local path, so the source goes by URL.
        let path = source.replace('\\', "/");
        let url = if path.starts_with('/') {
            format!("file://{path}")
        } else {
            format!("file:///{path}")
        };
        let clone = dir.path().join("clone").to_string_lossy().into_owned();
        run_git(
            None,
            &["clone", "-q", "--depth", "1", &url, &clone],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("the shallow clone succeeds");
        assert!(
            run_git_raw(
                Some(&clone),
                &["rev-parse", "--verify", "--quiet", "HEAD~1"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap()
            .code
                != 0,
            "fixture sanity: the boundary's parent does not resolve"
        );
        (dir, source, clone)
    }

    #[tokio::test]
    async fn records_parent_is_true_at_a_shallow_boundary() {
        let (_dir, _source, clone) = shallow_boundary_fixture("gd-records-parent-shallow-").await;
        let boundary = head(&clone).await;

        assert!(records_parent(&clone, &boundary).await.unwrap());
    }

    /// A depth-1 clone's only commit records a parent it never fetched: `HEAD~1` fails
    /// to resolve there, and taking the root arm would delete the branch.
    #[tokio::test]
    async fn undo_commit_refuses_a_shallow_clones_boundary_commit() {
        let (_dir, source, clone) = shallow_boundary_fixture("gd-undo-shallow-").await;
        let b = head(&clone).await;

        for expected in [Some(b.clone()), None] {
            assert_undo_refused(undo(&clone, expected).await, UNDO_SHALLOW_BOUNDARY);
            assert_eq!(head(&clone).await, b, "the branch survives");
        }
        undo(&source, None)
            .await
            .expect("the same commit undoes where its parent exists");
    }

    /// `update-ref -d HEAD` on a detached HEAD deletes `.git/HEAD` itself, so the
    /// detached-at-root case refuses on both routes. The attached root arm above is
    /// the success twin.
    #[tokio::test]
    async fn undo_commit_refuses_a_detached_head_at_the_root_commit() {
        let (dir, repo) = amend_fixture("gd-undo-detached-root-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["checkout", "-q", "--detach"]).await;

        for expected in [Some(a.clone()), None] {
            assert_undo_refused(undo(&repo, expected).await, UNDO_DETACHED_ROOT);
            assert!(dir.path().join(".git").join("HEAD").is_file());
            assert_eq!(head(&repo).await, a, "HEAD still names the commit");
        }
    }

    /// A switch to another branch at the SAME commit passes the oid pin; the branch
    /// pin refuses it, and the branch the user saw proceeds.
    #[tokio::test]
    async fn undo_commit_refuses_a_same_oid_switch_to_another_branch() {
        let (dir, repo) = amend_fixture("gd-undo-switched-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let seen = branch_here(&repo).await;
        run(&repo, &["switch", "-qc", "other"]).await;

        let result = undo_on(&repo, Some(b.clone()), seen).await;

        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(head(&repo).await, b, "HEAD is untouched");
        assert_eq!(porcelain(&repo).await, "");
        undo_on(&repo, Some(b), ExpectedRef::Branch("other".into()))
            .await
            .expect("the branch HEAD is on undoes");
        assert_eq!(head(&repo).await, a);
    }

    /// Detached and attached are different answers at the same commit, both ways.
    #[tokio::test]
    async fn undo_commit_refuses_a_detached_flip_either_way() {
        let (dir, repo) = amend_fixture("gd-undo-flip-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let attached = branch_here(&repo).await;

        assert_undo_refused(
            undo_on(&repo, Some(b.clone()), ExpectedRef::Detached).await,
            UNDO_BRANCH_SWITCHED,
        );
        run(&repo, &["checkout", "-q", "--detach"]).await;
        assert_undo_refused(
            undo_on(&repo, Some(b.clone()), attached).await,
            UNDO_BRANCH_SWITCHED,
        );
        assert_eq!(head(&repo).await, b);

        undo_on(&repo, Some(b), ExpectedRef::Detached)
            .await
            .expect("a detached HEAD undoes when the pin says detached");
        assert_eq!(head(&repo).await, a);
    }

    /// Adds a bare `origin` outside the working tree, alive while the guard is.
    async fn bare_origin(repo: &str) -> tempfile::TempDir {
        let remote = tempfile::Builder::new()
            .prefix("gd-undo-remote-")
            .tempdir()
            .expect("create temp dir");
        let bare = remote.path().to_string_lossy().into_owned();
        run(&bare, &["init", "--bare", "-q", "-b", "main"]).await;
        run(repo, &["remote", "add", "origin", &bare]).await;
        remote
    }

    /// A repo on `main` with commits A then B (only A when `root`) and a bare `origin`.
    async fn remote_fixture(
        prefix: &str,
        root: bool,
    ) -> (tempfile::TempDir, tempfile::TempDir, String, String) {
        let (dir, repo) = amend_fixture(prefix, &["-b", "main"]).await;
        let remote = bare_origin(&repo).await;
        let mut top = raw_commit(&dir, &repo, "a.txt", "A").await;
        if !root {
            top = raw_commit(&dir, &repo, "b.txt", "B").await;
        }
        (dir, remote, repo, top)
    }

    /// HEAD's oid, the ref it names (or "detached"), the index and the porcelain status.
    async fn undo_snapshot(repo: &str) -> (String, String, String, String) {
        let named = run_git_raw(
            Some(repo),
            &["symbolic-ref", "-q", "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let branch_ref = if named.code == 0 {
            let name = named.stdout_lossy().trim().to_string();
            format!("{name} {}", run(repo, &["rev-parse", &name]).await.trim())
        } else {
            "detached".to_string()
        };
        (
            head(repo).await,
            branch_ref,
            run(repo, &["ls-files", "-s"]).await,
            porcelain(repo).await,
        )
    }

    /// What the menu reads as published, built three times over: the GUI undo refuses it
    /// with nothing moved, and the MCP route still undoes it, pinned and unpinned.
    async fn assert_gui_refuses_a_published_head(
        prefix: &str,
        root: bool,
        publish: &[&[&str]],
        on: fn(&str) -> ExpectedRef,
    ) {
        for mcp_pin in [None, Some(true), Some(false)] {
            let (_dir, _remote, repo, top) = remote_fixture(prefix, root).await;
            for step in publish {
                run(&repo, step).await;
            }
            let pin = on(&run(&repo, &["branch", "--show-current"]).await);
            match mcp_pin {
                None => {
                    let before = undo_snapshot(&repo).await;
                    assert_undo_refused(
                        undo_gui(&repo, Some(top.clone()), pin).await,
                        UNDO_ALREADY_PUSHED,
                    );
                    assert_eq!(undo_snapshot(&repo).await, before, "nothing moved");
                }
                Some(pinned) => {
                    let expected = pinned.then(|| top.clone());
                    undo_on(&repo, expected, pin)
                        .await
                        .expect("the MCP route undoes a pushed commit");
                    if root {
                        assert!(!has_head(&repo).await, "the root arm ran");
                    } else {
                        assert_ne!(head(&repo).await, top, "the soft arm ran");
                    }
                }
            }
        }
    }

    fn on_branch(shown: &str) -> ExpectedRef {
        ExpectedRef::Branch(shown.trim().to_string())
    }

    fn on_detached(_: &str) -> ExpectedRef {
        ExpectedRef::Detached
    }

    #[tokio::test]
    async fn gui_undo_refuses_a_head_pushed_under_another_name() {
        assert_gui_refuses_a_published_head(
            "gd-undo-pushed-other-",
            false,
            &[&["push", "-q", "origin", "HEAD:refs/heads/other"]],
            on_branch,
        )
        .await;
    }

    #[tokio::test]
    async fn gui_undo_refuses_a_head_its_upstream_has() {
        assert_gui_refuses_a_published_head(
            "gd-undo-pushed-upstream-",
            false,
            &[&["push", "-q", "-u", "origin", "HEAD"]],
            on_branch,
        )
        .await;
    }

    #[tokio::test]
    async fn gui_undo_refuses_a_detached_head_a_remote_has() {
        assert_gui_refuses_a_published_head(
            "gd-undo-pushed-detached-",
            false,
            &[
                &["push", "-q", "-u", "origin", "HEAD"],
                &["checkout", "-q", "--detach"],
            ],
            on_detached,
        )
        .await;
    }

    /// The refusal precedes the root arm, so the pushed branch's ref survives it.
    #[tokio::test]
    async fn gui_undo_refuses_a_pushed_root_commit() {
        assert_gui_refuses_a_published_head(
            "gd-undo-pushed-root-",
            true,
            &[&["push", "-q", "-u", "origin", "HEAD"]],
            on_branch,
        )
        .await;
    }

    /// An upstream whose tracking ref is gone reads as no upstream, as the menu's
    /// `isNoUpstream` does, so any remote ref holding HEAD refuses.
    #[tokio::test]
    async fn gui_undo_refuses_when_the_upstream_is_gone_and_another_remote_ref_has_head() {
        assert_gui_refuses_a_published_head(
            "gd-undo-pushed-gone-",
            false,
            &[
                &["push", "-q", "-u", "origin", "HEAD"],
                &["push", "-q", "origin", "HEAD:refs/heads/other"],
                &["update-ref", "-d", "refs/remotes/origin/main"],
            ],
            on_branch,
        )
        .await;
    }

    /// Nothing the menu reads as published blocks the GUI undo: no remote, a remote that
    /// lacks HEAD, and an upstream branch ahead by one while another remote ref has HEAD
    /// (the menu reads the upstream alone there).
    #[tokio::test]
    async fn gui_undo_runs_when_no_remote_ref_the_menu_reads_has_head() {
        let (dir, repo) = amend_fixture("gd-undo-unpushed-none-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        undo_gui(&repo, Some(b), branch_here(&repo).await)
            .await
            .expect("no remote at all");
        assert_eq!(head(&repo).await, a);

        let (_dir, _remote, repo, b) = remote_fixture("gd-undo-unpushed-lacks-", false).await;
        let a = run(&repo, &["rev-parse", "HEAD~1"])
            .await
            .trim()
            .to_string();
        run(&repo, &["push", "-q", "origin", "HEAD~1:refs/heads/other"]).await;
        undo_gui(&repo, Some(b), branch_here(&repo).await)
            .await
            .expect("the remote lacks HEAD");
        assert_eq!(head(&repo).await, a);

        let (_dir, _remote, repo, b) = remote_fixture("gd-undo-unpushed-ahead-", false).await;
        let a = run(&repo, &["rev-parse", "HEAD~1"])
            .await
            .trim()
            .to_string();
        run(&repo, &["push", "-q", "origin", "HEAD~1:refs/heads/main"]).await;
        run(&repo, &["config", "branch.main.remote", "origin"]).await;
        run(&repo, &["config", "branch.main.merge", "refs/heads/main"]).await;
        run(&repo, &["push", "-q", "origin", "HEAD:refs/heads/other"]).await;
        assert_eq!(
            run(&repo, &["rev-parse", "@{upstream}"]).await.trim(),
            a,
            "fixture: the upstream is one behind"
        );
        undo_gui(&repo, Some(b), branch_here(&repo).await)
            .await
            .expect("the upstream lacks HEAD, whatever another remote ref holds");
        assert_eq!(head(&repo).await, a);
    }

    /// A publication probe that fails refuses rather than read as "not pushed": the
    /// upstream's history misses an object, so `merge-base --is-ancestor` exits 128
    /// (measured, git 2.51.1).
    #[tokio::test]
    async fn gui_undo_refuses_when_the_publication_probe_fails() {
        let (dir, _remote, repo, b) = remote_fixture("gd-undo-probe-fails-", false).await;
        let tree = run(&repo, &["rev-parse", "HEAD^{tree}"])
            .await
            .trim()
            .to_string();
        let lost = run(&repo, &["commit-tree", &tree, "-m", "lost"])
            .await
            .trim()
            .to_string();
        let tip = run(&repo, &["commit-tree", &tree, "-p", &lost, "-m", "tip"])
            .await
            .trim()
            .to_string();
        run(&repo, &["update-ref", "refs/remotes/origin/main", &tip]).await;
        run(&repo, &["config", "branch.main.remote", "origin"]).await;
        run(&repo, &["config", "branch.main.merge", "refs/heads/main"]).await;
        std::fs::remove_file(
            dir.path()
                .join(".git")
                .join("objects")
                .join(&lost[..2])
                .join(&lost[2..]),
        )
        .unwrap();
        let probe = run_git_raw(
            Some(&repo),
            &["merge-base", "--is-ancestor", &b, &tip],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(probe.code, 128, "fixture: the walk fails: {}", probe.stderr);

        let before = undo_snapshot(&repo).await;
        assert_undo_refused(
            undo_gui(&repo, Some(b.clone()), branch_here(&repo).await).await,
            UNDO_PUSHED_UNCHECKED,
        );
        assert_eq!(undo_snapshot(&repo).await, before, "nothing moved");
    }

    /// A remote-tracking tip whose object is missing can't be read, so the probe refuses
    /// rather than read the skipped ref as "not pushed": on a branch with no upstream (the
    /// any-remote probe), and on one whose upstream is that tip (`upstream_tip`'s
    /// `for-each-ref` exits 128 on the missing object).
    #[tokio::test]
    async fn gui_undo_refuses_when_a_remote_tracking_tip_is_missing() {
        for with_upstream in [false, true] {
            let (dir, _remote, repo, b) = remote_fixture("gd-undo-missing-tip-", false).await;
            // update-ref refuses a missing object, so the loose ref is written directly.
            let refs = dir
                .path()
                .join(".git")
                .join("refs")
                .join("remotes")
                .join("origin");
            std::fs::create_dir_all(&refs).unwrap();
            std::fs::write(
                refs.join("main"),
                "0123456789abcdef0123456789abcdef01234567\n",
            )
            .unwrap();
            if with_upstream {
                run(&repo, &["config", "branch.main.remote", "origin"]).await;
                run(&repo, &["config", "branch.main.merge", "refs/heads/main"]).await;
            }
            let before = undo_snapshot(&repo).await;
            assert_undo_refused(
                undo_gui(&repo, Some(b.clone()), branch_here(&repo).await).await,
                UNDO_PUSHED_UNCHECKED,
            );
            assert_eq!(
                undo_snapshot(&repo).await,
                before,
                "nothing moved (upstream: {with_upstream})"
            );
        }
    }

    /// The publication probe tests the pinned branch's upstream, not that of a branch
    /// HEAD was switched to after the pin check.
    #[tokio::test]
    async fn head_published_tests_the_pinned_branch_not_the_one_head_names() {
        let (dir, repo) = amend_fixture("gd-undo-pin-upstream-", &["-b", "main"]).await;
        let b = raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["branch", "base"]).await;
        run(&repo, &["config", "branch.main.remote", "."]).await;
        run(&repo, &["config", "branch.main.merge", "refs/heads/base"]).await;
        run(&repo, &["switch", "-qc", "other"]).await;
        let pinned = ExpectedRef::Branch("main".into());
        assert!(
            head_published(&repo, &b, &pinned).await.unwrap(),
            "main's upstream contains HEAD"
        );
        assert!(
            !head_published(&repo, &b, &ExpectedRef::Any).await.unwrap(),
            "unpinned reads HEAD's branch, which has no upstream"
        );
    }

    /// A pinned root undo deletes the pinned branch even when HEAD is switched to another
    /// branch at the same root commit before the target is chosen; the switch is then
    /// seen, the pinned branch put back, and the other branch left alone.
    #[tokio::test]
    async fn root_undo_targets_the_pinned_branch_when_head_switches_before_the_choice() {
        let (dir, repo) = amend_fixture("gd-undo-root-pinned-", &["-b", "main"]).await;
        let root = raw_commit(&dir, &repo, "a.txt", "A").await;
        let pinned = branch_here(&repo).await;

        let result = UNDO_ROOT_TARGET_HOOK
            .scope(
                racing_git(&repo, &[&["switch", "-qc", "other"]]),
                undo_on(&repo, Some(root.clone()), pinned),
            )
            .await;

        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(
            ref_oid(&repo, "refs/heads/other").await.unwrap(),
            Some(root.clone()),
            "the branch HEAD switched to is untouched"
        );
        assert_eq!(
            ref_oid(&repo, "refs/heads/main").await.unwrap(),
            Some(root),
            "the pinned branch is back"
        );
        assert_eq!(
            run(&repo, &["symbolic-ref", "HEAD"]).await.trim(),
            "refs/heads/other"
        );
    }

    /// git allows trailing Unicode whitespace (U+00A0) in a ref name, so the probe strips
    /// only line terminators from the branch and upstream names it reads.
    #[tokio::test]
    async fn head_published_keeps_trailing_unicode_whitespace_in_ref_names() {
        let (dir, repo) = amend_fixture("gd-undo-nbsp-", &["-b", "main"]).await;
        let b = raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["switch", "-qc", "nb\u{a0}"]).await;
        run(&repo, &["branch", "up\u{a0}"]).await;
        run(&repo, &["branch", "--set-upstream-to=up\u{a0}"]).await;
        assert!(head_published(&repo, &b, &ExpectedRef::Any).await.unwrap());
    }

    /// An absent upstream reads as gone even when a tag is named like it: revision
    /// lookup would resolve the tag (pinned here), so the probe must not use it.
    #[tokio::test]
    async fn head_published_reads_past_a_tag_named_like_a_gone_upstream() {
        let (_dir, _remote, repo, b) = remote_fixture("gd-undo-gone-tag-", false).await;
        run(&repo, &["config", "branch.main.remote", "origin"]).await;
        run(&repo, &["config", "branch.main.merge", "refs/heads/gone"]).await;
        run(&repo, &["tag", "refs/remotes/origin/gone", &b]).await;
        let dwim = run_git_raw(
            Some(&repo),
            &[
                "rev-parse",
                "--verify",
                "-q",
                "refs/remotes/origin/gone^{commit}",
            ],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(dwim.code, 0, "fixture: revision lookup finds the tag");
        let pinned = branch_here(&repo).await;
        assert!(!head_published(&repo, &b, &pinned).await.unwrap());
    }

    /// A local upstream whose tip object is missing can't be read, so the GUI undo
    /// refuses rather than read it as gone and fall back to "not on a remote".
    #[tokio::test]
    async fn gui_undo_refuses_when_a_local_upstream_tip_is_missing() {
        let (dir, repo) = amend_fixture("gd-undo-local-missing-", &["-b", "main"]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        run(&repo, &["config", "branch.main.remote", "."]).await;
        run(&repo, &["config", "branch.main.merge", "refs/heads/base"]).await;
        // update-ref refuses a missing object, so the loose ref is written directly.
        std::fs::write(
            dir.path()
                .join(".git")
                .join("refs")
                .join("heads")
                .join("base"),
            "0123456789abcdef0123456789abcdef01234567\n",
        )
        .unwrap();
        let before = undo_snapshot(&repo).await;
        assert_undo_refused(
            undo_gui(&repo, Some(b), branch_here(&repo).await).await,
            UNDO_PUSHED_UNCHECKED,
        );
        assert_eq!(undo_snapshot(&repo).await, before, "nothing moved");
    }

    /// A local upstream (`branch.main.remote = .`) is read like any other, as the menu's
    /// `ahead` is: a `base` that contains HEAD refuses with no remote anywhere, and a
    /// `base` one commit behind lets the undo run.
    #[tokio::test]
    async fn gui_undo_reads_a_local_upstream_like_a_remote_one() {
        for contains_head in [true, false] {
            let (dir, repo) = amend_fixture("gd-undo-local-upstream-", &["-b", "main"]).await;
            let a = raw_commit(&dir, &repo, "a.txt", "A").await;
            let b = raw_commit(&dir, &repo, "b.txt", "B").await;
            let base_at = if contains_head { &b } else { &a };
            run(&repo, &["branch", "base", base_at]).await;
            run(&repo, &["config", "branch.main.remote", "."]).await;
            run(&repo, &["config", "branch.main.merge", "refs/heads/base"]).await;
            assert_eq!(
                run(&repo, &["rev-parse", "--symbolic-full-name", "@{upstream}"])
                    .await
                    .trim(),
                "refs/heads/base",
                "fixture: the upstream is the local branch"
            );

            let before = undo_snapshot(&repo).await;
            let result = undo_gui(&repo, Some(b.clone()), branch_here(&repo).await).await;
            if contains_head {
                assert_undo_refused(result, UNDO_ALREADY_PUSHED);
                assert_eq!(undo_snapshot(&repo).await, before, "nothing moved");
            } else {
                result.expect("the local upstream lacks HEAD");
                assert_eq!(head(&repo).await, a);
            }
        }
    }

    /// A stopped merge outranks a pushed HEAD, as the menu orders them.
    #[tokio::test]
    async fn gui_undo_of_a_pushed_head_mid_merge_refuses_the_merge_first() {
        let (dir, repo) = amend_fixture("gd-undo-pushed-mid-merge-", &[]).await;
        let _remote = bare_origin(&repo).await;
        let (_, b) = diverged(&dir, &repo).await;
        run(&repo, &["push", "-q", "-u", "origin", "HEAD"]).await;
        let merge = run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "feature"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(merge.code, 0, "fixture: the merge stops on its conflict");
        resolve_ours(&repo).await;
        assert_undo_refused(
            undo_gui(&repo, Some(b.clone()), branch_here(&repo).await).await,
            UNDO_MID_MERGE,
        );
        assert_eq!(head(&repo).await, b);
    }

    #[tokio::test]
    async fn amend_refuses_a_same_oid_switch_to_another_branch() {
        let (dir, repo) = amend_fixture("gd-amend-switched-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let seen = branch_here(&repo).await;
        run(&repo, &["switch", "-qc", "other"]).await;

        match amend_on(&repo, "B reworded", Some(b.clone()), seen).await {
            Err(AppError::Git { stderr, .. }) => assert_eq!(stderr, AMEND_BRANCH_SWITCHED),
            other => panic!("expected the branch-switched refusal, got {other:?}"),
        }
        assert_eq!(head(&repo).await, b, "HEAD is untouched");
        assert_eq!(head_subject(&repo).await, "B");

        amend_on(
            &repo,
            "B reworded",
            Some(b),
            ExpectedRef::Branch("other".into()),
        )
        .await
        .expect("the branch HEAD is on amends");
        assert_eq!(head_subject(&repo).await, "B reworded");
    }

    #[tokio::test]
    async fn amend_refuses_a_detached_flip_either_way() {
        let (dir, repo) = amend_fixture("gd-amend-flip-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let attached = branch_here(&repo).await;
        let refused = |result: AppResult<CommitResult>| match result {
            Err(AppError::Git { stderr, .. }) => assert_eq!(stderr, AMEND_BRANCH_SWITCHED),
            other => panic!("expected the branch-switched refusal, got {other:?}"),
        };

        refused(amend_on(&repo, "x", Some(b.clone()), ExpectedRef::Detached).await);
        run(&repo, &["checkout", "-q", "--detach"]).await;
        refused(amend_on(&repo, "x", Some(b.clone()), attached).await);
        assert_eq!(head_subject(&repo).await, "B");

        amend_on(&repo, "B detached", Some(b), ExpectedRef::Detached)
            .await
            .expect("a detached HEAD amends when the pin says detached");
        assert_eq!(head_subject(&repo).await, "B detached");
    }

    #[test]
    fn expected_ref_reads_the_wire_form() {
        assert_eq!(ExpectedRef::from_wire(None).unwrap(), ExpectedRef::Any);
        assert_eq!(
            ExpectedRef::from_wire(Some("HEAD".into())).unwrap(),
            ExpectedRef::Detached
        );
        assert_eq!(
            ExpectedRef::from_wire(Some("feature/x".into())).unwrap(),
            ExpectedRef::Branch("feature/x".into())
        );
        assert!(ExpectedRef::from_wire(Some("-x".into())).is_err());
    }

    /// A switch that lands after the root undo's `symbolic-ref` read and before its
    /// delete must not redirect it: the delete takes the branch read under the hold, the
    /// re-read after it sees HEAD on the other branch, and the deleted branch is re-created.
    /// The branch HEAD switched to (same root commit) survives with HEAD still on it.
    #[tokio::test]
    async fn root_undo_puts_back_the_branch_it_read_when_head_switches_before_the_delete() {
        let (dir, repo) = amend_fixture("gd-undo-root-switched-", &[]).await;
        let root = raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["branch", "-m", "checked"]).await;
        let hook_repo = repo.clone();
        let switch: PhaseHook = std::sync::Arc::new(move || {
            let repo = hook_repo.clone();
            Box::pin(async move {
                run(&repo, &["switch", "-qc", "switched-to"]).await;
            })
        });

        let result = UNDO_ROOT_HOOK
            .scope(switch, undo(&repo, Some(root.clone())))
            .await;

        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(
            ref_oid(&repo, "refs/heads/checked").await.unwrap(),
            Some(root.clone()),
            "the branch the undo read is back"
        );
        assert_eq!(
            ref_oid(&repo, "refs/heads/switched-to").await.unwrap(),
            Some(root),
            "the branch HEAD switched to survives"
        );
        assert_eq!(
            run(&repo, &["symbolic-ref", "HEAD"]).await.trim(),
            "refs/heads/switched-to"
        );
    }

    /// Another process switches branches right after the root undo's delete landed: the
    /// re-read sees HEAD elsewhere, so the deleted branch is re-created at its commit (only
    /// while still absent) and the undo refuses, with the index exactly as it was.
    #[tokio::test]
    async fn root_undo_recreates_and_refuses_a_switch_right_after_its_delete() {
        let (dir, repo) = amend_fixture("gd-undo-root-deleted-", &[]).await;
        let root = raw_commit(&dir, &repo, "a.txt", "A").await;
        let full = run(&repo, &["symbolic-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        let seen = branch_here(&repo).await;
        run(&repo, &["branch", "twin"]).await;
        let index = run(&repo, &["ls-files", "--stage"]).await;

        let result = UNDO_ROOT_DELETED_HOOK
            .scope(
                racing_git(&repo, &[&["switch", "-q", "twin"]]),
                undo_on(&repo, Some(root.clone()), seen),
            )
            .await;

        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(ref_oid(&repo, &full).await.unwrap(), Some(root.clone()));
        assert_eq!(reflog_subject(&repo, &full).await, "reset: rolling back");
        assert_eq!(
            run(&repo, &["symbolic-ref", "--short", "HEAD"])
                .await
                .trim(),
            "twin",
            "the switch stands"
        );
        assert_eq!(run(&repo, &["ls-files", "--stage"]).await, index);
        assert_eq!(
            porcelain(&repo).await,
            "",
            "index and tree match the commit"
        );
    }

    async fn reflog_subject(repo: &str, name: &str) -> String {
        run(repo, &["reflog", "-1", "--format=%gs", name])
            .await
            .trim()
            .to_string()
    }

    fn racer_landed(slot: &std::sync::Mutex<Option<String>>) -> String {
        slot.lock().unwrap().clone().expect("the racer committed")
    }

    /// Another process commits on top of the pin after the undo's checks: the swap from
    /// the pin refuses, so the racer's commit stays the tip and nothing is recorded.
    #[tokio::test]
    async fn soft_undo_refuses_a_commit_landing_before_its_swap() {
        let (dir, repo) = amend_fixture("gd-undo-soft-raced-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let seen = branch_here(&repo).await;
        let (commit, landed) = racing_commit(&repo, "c.txt");

        let result = UNDO_SOFT_HOOK
            .scope(commit, undo_on(&repo, Some(b.clone()), seen))
            .await;

        assert_undo_refused(result, UNDO_HEAD_MOVED);
        assert_eq!(
            head(&repo).await,
            racer_landed(&landed),
            "the racer's tip stands"
        );
        assert_eq!(run(&repo, &["rev-parse", "HEAD~1"]).await.trim(), b);
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
        assert_eq!(porcelain(&repo).await, "", "index and tree are untouched");
    }

    #[test]
    fn detached_race_classifies_bounded_reflog_deltas() {
        const MSG: &str = "reset: test swap";
        const NEW: &str = "7777777";
        let entry = |oid: &str, subject: &str| (oid.to_string(), subject.to_string());
        let ours = entry(NEW, MSG);
        let s0 = entry("1111111", "snapshot zero");
        let s1 = entry("2222222", "snapshot one");
        let s2 = entry("3333333", "snapshot two");
        let f1 = entry("4444444", "foreign one");
        let f2 = entry("5555555", "foreign two");
        let x = entry("6666666", "intervening entry");
        let snapshot = vec![s0.clone(), s1.clone()];
        let cases = [
            (
                "a: empty post-read abstains",
                snapshot.clone(),
                vec![],
                DetachedRace::Abstain,
            ),
            (
                "b: ours directly above the snapshot is clean",
                snapshot.clone(),
                vec![ours.clone(), s0.clone(), s1.clone()],
                DetachedRace::Clean,
            ),
            (
                "c: one foreign entry above ours is clean",
                snapshot.clone(),
                vec![f1.clone(), ours.clone(), s0.clone(), s1.clone()],
                DetachedRace::Clean,
            ),
            (
                "d: two foreign entries hide ours",
                snapshot.clone(),
                vec![f1.clone(), f2, ours.clone(), s0.clone()],
                DetachedRace::Raced { interloper: None },
            ),
            (
                "e: an entry between ours and the snapshot is the interloper",
                snapshot.clone(),
                vec![ours.clone(), x.clone(), s0.clone(), s1.clone()],
                DetachedRace::Raced {
                    interloper: Some(x.clone()),
                },
            ),
            (
                "f: only ours above an empty snapshot is clean",
                vec![],
                vec![ours.clone()],
                DetachedRace::Clean,
            ),
            (
                "g: an entry below ours with an empty snapshot is the interloper",
                vec![],
                vec![ours.clone(), x.clone()],
                DetachedRace::Raced {
                    interloper: Some(x.clone()),
                },
            ),
            (
                "h: partial expiry is a race without an interloper",
                snapshot.clone(),
                vec![ours.clone(), s0.clone(), s2],
                DetachedRace::Raced { interloper: None },
            ),
            (
                "i: the interloper is below ours at index one",
                snapshot.clone(),
                vec![f1, ours, x.clone(), s0.clone()],
                DetachedRace::Raced {
                    interloper: Some(x),
                },
            ),
            (
                "j: our oid with another subject is not ours",
                snapshot,
                vec![entry(NEW, "another subject"), s0, s1],
                DetachedRace::Raced { interloper: None },
            ),
        ];
        for (label, snapshot, post, expected) in cases {
            assert_eq!(
                CasRef::detached_race(&snapshot, &post, MSG, NEW),
                expected,
                "{label}"
            );
        }
    }

    async fn detached_twin_fixture() -> (tempfile::TempDir, String, String, String) {
        let (dir, repo) = amend_fixture("gd-detached-swap-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        run(&repo, &["branch", "twin"]).await;
        run(&repo, &["checkout", "-q", "--detach"]).await;
        (dir, repo, a, b)
    }

    async fn remove_reflogs(repo: &str) {
        run(repo, &["config", "core.logAllRefUpdates", "false"]).await;
        let logs = run(repo, &["rev-parse", "--git-path", "logs"]).await;
        let logs = std::path::Path::new(repo).join(logs.trim());
        if logs.exists() {
            std::fs::remove_dir_all(logs).unwrap();
        }
        let exists = run_git_raw(
            Some(repo),
            &["reflog", "exists", "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(exists.code, 0, "fixture: HEAD has no reflog");
    }

    async fn assert_attach_refused(
        result: AppResult<()>,
        repo: &str,
        old: &str,
        index: &str,
        copy: &str,
    ) {
        let branch = crate::git::branches::current_branch_ref(repo)
            .await
            .unwrap();
        assert!(
            result.is_err(),
            "expected refusal, got {result:?}; HEAD branch = {branch:?}, oid = {}",
            head(repo).await
        );
        assert_undo_refused(result, copy);
        assert_eq!(branch.as_deref(), Some("refs/heads/twin"));
        assert_eq!(head(repo).await, old);
        assert_eq!(
            ref_oid(repo, "refs/heads/twin").await.unwrap().as_deref(),
            Some(old)
        );
        assert_eq!(run(repo, &["ls-files", "--stage"]).await, index);
        assert_eq!(porcelain(repo).await, "");
        assert_eq!(
            std::fs::read_to_string(std::path::Path::new(repo).join("a.txt")).unwrap(),
            "A\n"
        );
        assert_eq!(
            std::fs::read_to_string(std::path::Path::new(repo).join("b.txt")).unwrap(),
            "B\n"
        );
        assert_eq!(ref_oid(repo, "ORIG_HEAD").await.unwrap(), None);
    }

    async fn undo_attach_before_swap(pin: ExpectedRef, without_logs: bool) {
        let (_dir, repo, _a, b) = detached_twin_fixture().await;
        if without_logs {
            remove_reflogs(&repo).await;
        }
        let index = run(&repo, &["ls-files", "--stage"]).await;
        let result = UNDO_SOFT_HOOK
            .scope(
                racing_git(&repo, &[&["switch", "-q", "twin"]]),
                undo_on(&repo, Some(b.clone()), pin),
            )
            .await;
        assert_attach_refused(result, &repo, &b, &index, UNDO_BRANCH_SWITCHED).await;
    }

    #[tokio::test]
    async fn detached_undo_refuses_an_attach_before_its_swap() {
        undo_attach_before_swap(ExpectedRef::Detached, false).await;
    }

    #[tokio::test]
    async fn detached_any_undo_refuses_an_attach_before_its_swap() {
        undo_attach_before_swap(ExpectedRef::Any, false).await;
    }

    #[tokio::test]
    async fn detached_undo_without_reflogs_refuses_an_attach_before_its_swap() {
        undo_attach_before_swap(ExpectedRef::Detached, true).await;
    }

    #[tokio::test]
    async fn detached_undo_without_reflogs_succeeds() {
        let (_dir, repo, a, b) = detached_twin_fixture().await;
        remove_reflogs(&repo).await;
        undo_on(&repo, Some(b.clone()), ExpectedRef::Detached)
            .await
            .expect("a clean detached undo needs no reflog");
        assert_eq!(head(&repo).await, a);
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), Some(b));
    }

    #[tokio::test]
    async fn detached_swap_refuses_an_attach_after_resolving_the_cas() {
        let (_dir, repo, a, b) = detached_twin_fixture().await;
        let pin = ExpectedRef::Detached;
        assert!(!pin.moved(&repo).await.unwrap());
        let cas = pin.cas_ref(&repo).await.unwrap();
        let old = cas.oid(&repo).await.unwrap();
        let index = run(&repo, &["ls-files", "--stage"]).await;
        run(&repo, &["switch", "-q", "twin"]).await;
        let out = cas
            .swap(&repo, "reset: test", &a, old.as_deref())
            .await
            .unwrap();
        assert_ne!(
            out.code,
            0,
            "swap succeeded; HEAD branch = {:?}, oid = {}",
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            head(&repo).await
        );
        let refusal = cas
            .refusal(
                &repo,
                &pin,
                old.as_deref(),
                &out,
                UNDO_HEAD_MOVED,
                UNDO_BRANCH_SWITCHED,
            )
            .await
            .unwrap();
        assert_attach_refused(Err(refusal), &repo, &b, &index, UNDO_BRANCH_SWITCHED).await;
        assert_undo_refused(
            cas.refuse_if_switched(
                &repo,
                Some(&b),
                Some(&a),
                UNDO_BRANCH_SWITCHED,
                "undo",
                false,
            )
            .await,
            UNDO_BRANCH_SWITCHED,
        );
    }

    #[tokio::test]
    async fn detached_any_undo_keeps_the_moved_verdict_for_a_different_commit() {
        let (_dir, repo, a, b) = detached_twin_fixture().await;
        run(&repo, &["branch", "side", &a]).await;
        let result = UNDO_SOFT_HOOK
            .scope(
                racing_git(&repo, &[&["switch", "-q", "side"]]),
                undo_on(&repo, Some(b), ExpectedRef::Any),
            )
            .await;
        assert_undo_refused(result, UNDO_HEAD_MOVED);
        assert_eq!(head(&repo).await, a);
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap()
                .as_deref(),
            Some("refs/heads/side")
        );
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_undo_reattaches_after_an_attach_inside_its_swap() {
        for pin in [ExpectedRef::Detached, ExpectedRef::Any] {
            let (_dir, repo, _a, b) = detached_twin_fixture().await;
            let index = run(&repo, &["ls-files", "--stage"]).await;
            let result = DETACHED_SWAP_HOOK
                .scope(
                    once(racing_git(&repo, &[&["switch", "-q", "twin"]])),
                    undo_on(&repo, Some(b.clone()), pin),
                )
                .await;
            if supports_symref_transactions().await {
                assert_attach_refused(result, &repo, &b, &index, UNDO_BRANCH_SWITCHED).await;
            } else {
                assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
                assert_eq!(
                    crate::git::branches::current_branch_ref(&repo)
                        .await
                        .unwrap(),
                    None
                );
                assert_eq!(head(&repo).await, b);
                assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(b));
            }
        }
    }

    #[tokio::test]
    async fn detached_reset_reattaches_after_an_attach_inside_its_swap() {
        let (_dir, repo, a, b) = detached_twin_fixture().await;
        let index = run(&repo, &["ls-files", "--stage"]).await;
        let state = AppState::default();
        let result = DETACHED_SWAP_HOOK
            .scope(
                once(racing_git(&repo, &[&["switch", "-q", "twin"]])),
                crate::git::ops::git_reset_core_expecting(
                    &state,
                    repo.clone(),
                    a,
                    Some("hard".into()),
                    Some(b.clone()),
                    ExpectedRef::Detached,
                ),
            )
            .await;
        if supports_symref_transactions().await {
            assert_attach_refused(
                result,
                &repo,
                &b,
                &index,
                "The checked-out branch changed since you confirmed — nothing was reset.",
            )
            .await;
        } else {
            assert_undo_refused(
                result,
                "The checked-out branch changed since you confirmed — nothing was reset.",
            );
            assert_eq!(
                crate::git::branches::current_branch_ref(&repo)
                    .await
                    .unwrap(),
                None
            );
            assert_eq!(head(&repo).await, b);
            assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(b));
        }
    }

    #[tokio::test]
    async fn detached_swap_rolls_back_when_the_interloper_is_not_an_attach() {
        let (_dir, repo, _a, b) = detached_twin_fixture().await;
        run(&repo, &["tag", "at-tip"]).await;
        let index = run(&repo, &["ls-files", "--stage"]).await;
        let result = DETACHED_SWAP_HOOK
            .scope(
                once(racing_git(
                    &repo,
                    &[&["switch", "-q", "twin"], &["checkout", "-q", "at-tip"]],
                )),
                undo_on(&repo, Some(b.clone()), ExpectedRef::Detached),
            )
            .await;
        let subjects = run(&repo, &["reflog", "--format=%gs", "HEAD"]).await;
        assert_eq!(
            subjects.lines().filter(|s| s.ends_with(" to twin")).count(),
            1
        );
        assert_eq!(
            subjects
                .lines()
                .filter(|s| *s == "checkout: moving from twin to at-tip")
                .count(),
            1
        );
        assert!(
            result.is_err(),
            "expected refusal, got {result:?}; HEAD branch = {:?}, oid = {}",
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            head(&repo).await
        );
        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(head(&repo).await, b);
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None
        );
        assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(b));
        assert_eq!(run(&repo, &["ls-files", "--stage"]).await, index);
        assert_eq!(porcelain(&repo).await, "");
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_reattach_preserves_a_commit_landing_after_its_precheck() {
        let (_dir, repo, _a, b) = detached_twin_fixture().await;
        let (commit, landed) = racing_commit(&repo, "racer.txt");
        let result = REATTACH_HOOK
            .scope(
                once(commit),
                DETACHED_SWAP_HOOK.scope(
                    once(racing_git(&repo, &[&["switch", "-q", "twin"]])),
                    undo_on(&repo, Some(b.clone()), ExpectedRef::Detached),
                ),
            )
            .await;
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None,
            "re-attachment must preserve the racer's detached HEAD"
        );
        assert_eq!(head(&repo).await, racer_landed(&landed));
        assert_eq!(
            ref_oid(&repo, "refs/heads/twin").await.unwrap(),
            Some(b.clone())
        );
        assert_undo_refused(
            result,
            &format!(
                "The checked-out branch changed, and another Git process moved HEAD before \
                 it could be moved back. {}",
                left_moved_hint("HEAD", Some(&b), "undo")
            ),
        );
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_reattach_refuses_a_branch_move_after_its_precheck() {
        let (_dir, repo, a, b) = detached_twin_fixture().await;
        let result = REATTACH_HOOK
            .scope(
                once(racing_git(&repo, &[&["branch", "-f", "twin", &a]])),
                DETACHED_SWAP_HOOK.scope(
                    once(racing_git(&repo, &[&["switch", "-q", "twin"]])),
                    undo_on(&repo, Some(b.clone()), ExpectedRef::Detached),
                ),
            )
            .await;
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None,
            "re-attachment must refuse a destination branch that moved"
        );
        assert_eq!(head(&repo).await, b);
        assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(a));
        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_reattach_rolls_back_when_the_checkout_target_has_no_branch() {
        let (_dir, repo, _a, b) = detached_twin_fixture().await;
        assert_eq!(ref_oid(&repo, "refs/heads/tg").await.unwrap(), None);
        let subject = format!("checkout: moving from {b} to tg");
        let result = DETACHED_SWAP_HOOK
            .scope(
                once(racing_git(
                    &repo,
                    &[&["symbolic-ref", "-m", &subject, "HEAD", "refs/heads/twin"]],
                )),
                undo_on(&repo, Some(b.clone()), ExpectedRef::Detached),
            )
            .await;
        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        let subjects = run(&repo, &["reflog", "-3", "--format=%gs", "HEAD"]).await;
        assert_eq!(
            subjects.lines().collect::<Vec<_>>(),
            [
                "reset: rolling back",
                "reset: moving to HEAD~1",
                subject.as_str(),
            ]
        );
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None
        );
        assert_eq!(head(&repo).await, b);
        assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(b));
        assert_eq!(ref_oid(&repo, "refs/heads/tg").await.unwrap(), None);
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_reattach_rolls_back_when_the_checkout_target_is_invalid() {
        let (_dir, repo, _a, b) = detached_twin_fixture().await;
        let subject = format!("checkout: moving from {b} to bad..name");
        let result = DETACHED_SWAP_HOOK
            .scope(
                once(racing_git(
                    &repo,
                    &[&["symbolic-ref", "-m", &subject, "HEAD", "refs/heads/twin"]],
                )),
                undo_on(&repo, Some(b.clone()), ExpectedRef::Detached),
            )
            .await;
        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        let subjects = run(&repo, &["reflog", "-3", "--format=%gs", "HEAD"]).await;
        assert_eq!(
            subjects.lines().collect::<Vec<_>>(),
            [
                "reset: rolling back",
                "reset: moving to HEAD~1",
                subject.as_str(),
            ]
        );
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None
        );
        assert_eq!(head(&repo).await, b);
        assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(b));
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_reattach_rolls_back_when_the_branch_moved_before_its_precheck() {
        let (_dir, repo, a, b) = detached_twin_fixture().await;
        let result = UNDO_SWAPPED_HOOK
            .scope(
                once(racing_git(&repo, &[&["branch", "-f", "twin", &a]])),
                DETACHED_SWAP_HOOK.scope(
                    once(racing_git(&repo, &[&["switch", "-q", "twin"]])),
                    undo_on(&repo, Some(b.clone()), ExpectedRef::Detached),
                ),
            )
            .await;
        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None
        );
        assert_eq!(head(&repo).await, b);
        assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(a));
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_swap_preserves_a_switch_followed_by_a_detach() {
        let (_dir, repo, _a, b) = detached_twin_fixture().await;
        let index = run(&repo, &["ls-files", "--stage"]).await;
        let result = DETACHED_SWAP_HOOK
            .scope(
                once(racing_git(
                    &repo,
                    &[
                        &["switch", "-q", "twin"],
                        &["checkout", "-q", "--detach", "twin"],
                    ],
                )),
                undo_on(&repo, Some(b.clone()), ExpectedRef::Detached),
            )
            .await;
        assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None,
            "the interloper ended detached"
        );
        assert_eq!(head(&repo).await, b);
        assert_eq!(ref_oid(&repo, "refs/heads/twin").await.unwrap(), Some(b));
        assert_eq!(run(&repo, &["ls-files", "--stage"]).await, index);
        assert_eq!(porcelain(&repo).await, "");
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None);
    }

    #[tokio::test]
    async fn detached_same_value_swap_succeeds_and_abstains() {
        let (_dir, repo, _a, b) = detached_twin_fixture().await;
        let cas = ExpectedRef::Detached.cas_ref(&repo).await.unwrap();
        assert_eq!(
            cas.swap(&repo, "reset: test", &b, Some(&b))
                .await
                .unwrap()
                .code,
            0
        );
        let CasRef::Detached(slot) = &cas else {
            panic!("fixture: the CAS is detached");
        };
        assert_eq!(slot.get(), Some(&DetachedRace::Abstain));
        cas.refuse_if_switched(
            &repo,
            Some(&b),
            Some(&b),
            UNDO_BRANCH_SWITCHED,
            "undo",
            false,
        )
        .await
        .expect("a same-value swap has no race verdict");
        assert_eq!(head(&repo).await, b);
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn detached_rollback_preserves_an_attach_after_the_swap() {
        let (_dir, repo, a, b) = detached_twin_fixture().await;
        run(&repo, &["branch", "current", &a]).await;
        let cas = ExpectedRef::Detached.cas_ref(&repo).await.unwrap();
        assert_eq!(
            cas.swap(&repo, "reset: test", &a, Some(&b))
                .await
                .unwrap()
                .code,
            0
        );
        run(&repo, &["switch", "-q", "current"]).await;
        match cas.roll_back(&repo, Some(&b), Some(&a)).await {
            RolledBack::Stuck(why) => {
                assert_eq!(why, "HEAD stopped being detached, so it was not moved.");
            }
            _ => panic!("rollback must refuse the attach at current as Stuck"),
        }
        assert_eq!(head(&repo).await, a);
        assert_eq!(ref_oid(&repo, "refs/heads/current").await.unwrap(), Some(a));
        assert_eq!(
            crate::git::branches::current_branch_ref(&repo)
                .await
                .unwrap()
                .as_deref(),
            Some("refs/heads/current")
        );
    }

    /// The swap records what `reset --soft` does: ORIG_HEAD at the undone tip, and the move
    /// in the branch's reflog AND HEAD's, which git logs when it moves HEAD's referent.
    /// Detached, HEAD itself moves and logs, and the branch stays put.
    #[tokio::test]
    async fn soft_undo_records_orig_head_and_logs_both_reflogs() {
        let (dir, repo) = amend_fixture("gd-undo-soft-logs-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let full = run(&repo, &["symbolic-ref", "HEAD"])
            .await
            .trim()
            .to_string();

        undo_on(&repo, Some(b.clone()), branch_here(&repo).await)
            .await
            .expect("the undo runs");

        assert_eq!(head(&repo).await, a);
        assert_eq!(
            run(&repo, &["diff", "--cached", "--name-only"])
                .await
                .trim(),
            "b.txt",
            "the undone commit's changes stay staged"
        );
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), Some(b));
        for log in [full.as_str(), "HEAD"] {
            assert_eq!(
                reflog_subject(&repo, log).await,
                "reset: moving to HEAD~1",
                "{log}"
            );
        }

        let c = raw_commit(&dir, &repo, "c.txt", "C").await;
        run(&repo, &["checkout", "-q", "--detach"]).await;
        undo_on(&repo, Some(c.clone()), ExpectedRef::Detached)
            .await
            .expect("a detached undo runs");

        assert_eq!(head(&repo).await, a);
        assert_eq!(ref_oid(&repo, &full).await.unwrap(), Some(c.clone()));
        assert_eq!(
            reflog_subject(&repo, "HEAD").await,
            "reset: moving to HEAD~1"
        );
        assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), Some(c));
    }

    /// `feature` and the base branch each rewrite `a.txt` on top of A, so merging or
    /// picking `feature` conflicts. HEAD ends on the base branch at B; returns (A, B).
    async fn diverged(dir: &tempfile::TempDir, repo: &str) -> (String, String) {
        let a = raw_commit(dir, repo, "a.txt", "A").await;
        let base = run(repo, &["symbolic-ref", "--short", "HEAD"])
            .await
            .trim()
            .to_string();
        run(repo, &["switch", "-qc", "feature"]).await;
        raw_commit(dir, repo, "a.txt", "theirs").await;
        run(repo, &["switch", "-q", &base]).await;
        let b = raw_commit(dir, repo, "a.txt", "mine").await;
        (a, b)
    }

    async fn resolve_ours(repo: &str) {
        run(repo, &["checkout", "--ours", "--", "a.txt"]).await;
        run(repo, &["add", "a.txt"]).await;
    }

    /// The swap would move a branch under a stopped merge, so the undo refuses on the pair
    /// `reset --soft` refuses on, each with its own copy: MERGE_HEAD, or unmerged entries
    /// without it (a conflicted squash). Once the squash is resolved neither is left, and
    /// the undo runs as git's would, clearing the squash's message files with it.
    #[tokio::test]
    async fn soft_undo_refuses_mid_merge_and_runs_after_a_resolved_squash() {
        let (dir, repo) = amend_fixture("gd-undo-mid-merge-", &[]).await;
        let (_, b) = diverged(&dir, &repo).await;
        let merge = run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "feature"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(merge.code, 0, "fixture: the merge stops on its conflict");
        resolve_ours(&repo).await;
        assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
        assert_undo_refused(
            undo_on(&repo, Some(b.clone()), branch_here(&repo).await).await,
            UNDO_MID_MERGE,
        );
        assert_eq!(head(&repo).await, b);

        let (dir, repo) = amend_fixture("gd-undo-mid-squash-", &[]).await;
        let (a, b) = diverged(&dir, &repo).await;
        let squash = run_git_raw(
            Some(&repo),
            &["merge", "--squash", "feature"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(squash.code, 0, "fixture: the squash stops on its conflict");
        assert_eq!(ref_oid(&repo, "MERGE_HEAD").await.unwrap(), None);
        assert_undo_refused(
            undo_on(&repo, Some(b.clone()), branch_here(&repo).await).await,
            UNDO_UNRESOLVED,
        );
        assert_eq!(head(&repo).await, b);

        resolve_ours(&repo).await;
        assert!(
            branch_state_present(&repo).await.contains(&"SQUASH_MSG"),
            "fixture: the resolved squash leaves its message behind"
        );
        undo_on(&repo, Some(b), branch_here(&repo).await)
            .await
            .expect("a resolved squash leaves nothing to refuse");
        assert_eq!(head(&repo).await, a);
        assert!(branch_state_present(&repo).await.is_empty());
    }

    /// A git-dir probe that fails can't tell a stopped merge from none, so the undo
    /// refuses instead of moving the branch under the merge. The fault is scoped to the
    /// undo alone: the fail-open `op_state` stays "nothing in flight" under it, and the
    /// same undo outside it refuses on the merge itself.
    #[tokio::test]
    async fn undo_refuses_when_the_git_dir_probe_fails() {
        assert_eq!(
            UNDO_STATE_UNREAD,
            "Couldn't read the repository's state; nothing was undone."
        );
        let (dir, repo) = amend_fixture("gd-undo-git-dir-probe-", &[]).await;
        let (_, b) = diverged(&dir, &repo).await;
        let merge = run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "feature"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(merge.code, 0, "fixture: the merge stops on its conflict");
        resolve_ours(&repo).await;
        assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
        let merge_head = ref_oid(&repo, "MERGE_HEAD").await.unwrap();
        assert!(merge_head.is_some(), "fixture: MERGE_HEAD is written");

        let on = branch_here(&repo).await;
        let result =
            crate::git::ops::with_git_dir_probe_fault(undo_on(&repo, Some(b.clone()), on)).await;
        assert_undo_refused(result, UNDO_STATE_UNREAD);
        assert_eq!(head(&repo).await, b);
        assert_eq!(ref_oid(&repo, "MERGE_HEAD").await.unwrap(), merge_head);

        // The fail-open contract holds under the same fault.
        let open = crate::git::ops::with_git_dir_probe_fault(async {
            (
                crate::git::ops::op_state(&repo).await.unwrap(),
                crate::git::ops::op_in_progress(&repo).await,
            )
        })
        .await;
        assert!(!open.0.merging && !open.0.rebasing && !open.0.cherry_picking);
        assert!(!open.0.reverting && !open.0.edit_paused && open.0.rebase_stop.is_none());
        assert!(!open.1, "op_in_progress stays fail-open");

        // Unscoped, the seam is inert: the merge's own refusal wins.
        assert_undo_refused(
            undo_on(&repo, Some(b.clone()), branch_here(&repo).await).await,
            UNDO_MID_MERGE,
        );
        assert_eq!(head(&repo).await, b);
    }

    /// Parity with git's own `reset --soft HEAD~1`, measured on twin repos (git 2.51.1):
    /// both clear MERGE_MSG, SQUASH_MSG, MERGE_MODE, MERGE_RR and AUTO_MERGE. git's reset
    /// also clears CHERRY_PICK_HEAD and REVERT_HEAD, which the undo never reaches: it
    /// refuses a stopped pick or revert (the test below) rather than cancel it. Both file a
    /// stopped autostash in the stash list.
    #[tokio::test]
    async fn soft_undo_clears_the_branch_state_git_reset_clears() {
        let unguarded = [
            "MERGE_MSG",
            "SQUASH_MSG",
            "MERGE_MODE",
            "MERGE_RR",
            "AUTO_MERGE",
        ];
        for ours in [false, true] {
            let (dir, repo) = amend_fixture("gd-undo-parity-", &[]).await;
            raw_commit(&dir, &repo, "a.txt", "A").await;
            let b = raw_commit(&dir, &repo, "b.txt", "B").await;
            write_unguarded_branch_state(&repo, &b).await;
            assert_eq!(branch_state_present(&repo).await, unguarded);

            if ours {
                undo(&repo, Some(b)).await.expect("the undo runs");
            } else {
                run(&repo, &["reset", "--soft", "HEAD~1"]).await;
            }

            assert!(branch_state_present(&repo).await.is_empty(), "ours: {ours}");
        }
        for name in ["CHERRY_PICK_HEAD", "REVERT_HEAD"] {
            let (dir, repo) = amend_fixture("gd-undo-parity-pick-", &[]).await;
            raw_commit(&dir, &repo, "a.txt", "A").await;
            let b = raw_commit(&dir, &repo, "b.txt", "B").await;
            run(&repo, &["update-ref", name, &b]).await;
            run(&repo, &["reset", "--soft", "HEAD~1"]).await;
            assert!(
                branch_state_present(&repo).await.is_empty(),
                "git's reset clears {name}"
            );
        }
        // A stopped `merge --squash --autostash`: git files MERGE_AUTOSTASH in the stash
        // list as "autostash" instead of dropping it.
        for ours in [false, true] {
            let (dir, repo) = amend_fixture("gd-undo-parity-autostash-", &[]).await;
            raw_commit(&dir, &repo, "a.txt", "A").await;
            let autostash = stop_an_autostashed_squash(&repo).await;
            let tip = head(&repo).await;

            if ours {
                undo(&repo, Some(tip)).await.expect("the undo runs");
            } else {
                run(&repo, &["reset", "--soft", "HEAD~1"]).await;
            }

            assert!(branch_state_present(&repo).await.is_empty(), "ours: {ours}");
            assert_eq!(
                run(&repo, &["stash", "list", "--format=%gs"]).await,
                "autostash\n",
                "ours: {ours}"
            );
            assert_eq!(
                run(&repo, &["rev-parse", "stash@{0}"]).await.trim(),
                autostash,
                "ours: {ours}"
            );
        }
    }

    /// A stopped cherry-pick or revert refuses the undo: git's `reset --soft` would cancel
    /// it, keeping or clearing its sequencer by how many picks remain. The pick stays
    /// exactly as it was, to finish or abort.
    #[tokio::test]
    async fn soft_undo_refuses_while_a_pick_or_revert_is_stopped() {
        for (verb, marker) in [
            ("cherry-pick", "CHERRY_PICK_HEAD"),
            ("revert", "REVERT_HEAD"),
        ] {
            let (dir, repo) = amend_fixture("gd-undo-mid-pick-", &[]).await;
            let (_, b) = diverged(&dir, &repo).await;
            let target = if verb == "revert" {
                // Rewritten again on top, so reverting B conflicts.
                raw_commit(&dir, &repo, "a.txt", "later").await;
                b
            } else {
                "feature".to_string()
            };
            let stopped = run_git_raw(
                Some(&repo),
                &[verb, "--no-edit", &target],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert_ne!(stopped.code, 0, "fixture: the {verb} stops on its conflict");
            resolve_ours(&repo).await;
            let tip = head(&repo).await;

            assert_undo_refused(
                undo_on(&repo, Some(tip.clone()), branch_here(&repo).await).await,
                UNDO_MID_PICK,
            );
            assert_eq!(head(&repo).await, tip);
            assert!(
                ref_oid(&repo, marker).await.unwrap().is_some(),
                "the {verb} is still there to finish or abort"
            );
        }
    }

    /// The root arm shares those refusals: a branch whose only commit has a stopped
    /// cherry-pick on it refuses the undo rather than deleting the branch under the pick.
    #[tokio::test]
    async fn root_undo_refuses_while_a_pick_is_stopped() {
        let (dir, repo) = amend_fixture("gd-undo-root-mid-pick-", &[]).await;
        let a = raw_commit(&dir, &repo, "a.txt", "A").await;
        let full = run(&repo, &["symbolic-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        let start = run(&repo, &["symbolic-ref", "--short", "HEAD"])
            .await
            .trim()
            .to_string();
        // A root commit of its own writing `a.txt` too, so picking it is an add/add conflict.
        run(&repo, &["switch", "-q", "--orphan", "other"]).await;
        let other = raw_commit(&dir, &repo, "a.txt", "other").await;
        run(&repo, &["switch", "-q", &start]).await;
        let stopped = run_git_raw(Some(&repo), &["cherry-pick", &other], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(stopped.code, 0, "fixture: the pick stops on its conflict");
        resolve_ours(&repo).await;

        assert_undo_refused(
            undo_on(&repo, Some(a.clone()), branch_here(&repo).await).await,
            UNDO_MID_PICK,
        );
        assert_eq!(
            ref_oid(&repo, &full).await.unwrap(),
            Some(a),
            "the branch is intact"
        );
        assert!(
            ref_oid(&repo, "CHERRY_PICK_HEAD").await.unwrap().is_some(),
            "the pick is still there to finish or abort"
        );
    }

    /// Another process commits on top of the pin after the amend's checks. The amend still
    /// lands, rewriting the racer's commit, and reports that commit by its oid.
    #[tokio::test]
    async fn a_raced_amend_reports_the_commit_it_rewrote() {
        let (dir, repo) = amend_fixture("gd-amend-raced-commit-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let seen = branch_here(&repo).await;
        let (commit, landed) = racing_commit(&repo, "c.txt");

        let result = AMEND_PHASE_HOOK
            .scope(commit, amend_on(&repo, "B reworded", Some(b.clone()), seen))
            .await
            .expect("a raced amend still lands");

        let racer = racer_landed(&landed);
        assert_eq!(
            result.raced,
            Some(AmendRace {
                rewrote: Some(racer.clone()),
                branch: None,
                detached: false,
            })
        );
        assert_eq!(head(&repo).await, result.hash);
        assert_eq!(head_subject(&repo).await, "B reworded");
        assert_eq!(run(&repo, &["rev-parse", "HEAD~1"]).await.trim(), b);
        assert_eq!(
            run(&repo, &["rev-parse", "HEAD@{1}"]).await.trim(),
            racer,
            "the racer's commit is in the reflog"
        );
    }

    /// A racer that amends the pin itself keeps the pin's parents, so HEAD's reflog is
    /// what names the commit the amend rewrote.
    #[tokio::test]
    async fn a_raced_amend_reports_a_racers_amend_of_the_pin() {
        let (dir, repo) = amend_fixture("gd-amend-raced-amend-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let seen = branch_here(&repo).await;
        let amend = racing_git(&repo, &[&["commit", "--amend", "-qm", "B by racer"]]);

        let result = AMEND_PHASE_HOOK
            .scope(amend, amend_on(&repo, "B reworded", Some(b.clone()), seen))
            .await
            .expect("a raced amend still lands");

        let race = result.raced.expect("the race is reported");
        assert_eq!(race.branch, None);
        let rewrote = race
            .rewrote
            .expect("HEAD's reflog names the rewritten commit");
        assert_ne!(rewrote, b);
        assert_eq!(
            run(&repo, &["log", "-1", "--format=%s", &rewrote])
                .await
                .trim(),
            "B by racer"
        );
        assert_eq!(head_subject(&repo).await, "B reworded");
    }

    /// Another process switches to a new branch at the pinned commit after the checks:
    /// the amend lands there, reported by that branch's name, and the pinned branch keeps
    /// the commit the user saw.
    #[tokio::test]
    async fn a_raced_amend_reports_the_branch_it_landed_on() {
        let (dir, repo) = amend_fixture("gd-amend-raced-switch-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let full = run(&repo, &["symbolic-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        let seen = branch_here(&repo).await;
        let switch = racing_git(&repo, &[&["switch", "-qc", "other"]]);

        let result = AMEND_PHASE_HOOK
            .scope(switch, amend_on(&repo, "B reworded", Some(b.clone()), seen))
            .await
            .expect("a raced amend still lands");

        assert_eq!(
            result.raced,
            Some(AmendRace {
                rewrote: None,
                branch: Some("other".into()),
                detached: false,
            })
        );
        assert_eq!(
            ref_oid(&repo, &full).await.unwrap(),
            Some(b),
            "the pin's branch"
        );
        assert_eq!(
            ref_oid(&repo, "refs/heads/other").await.unwrap(),
            Some(result.hash)
        );
    }

    /// Another process detaches HEAD at the pinned commit after the checks: the amend lands
    /// on the detached HEAD, reported as detached, and the pinned branch keeps its commit.
    #[tokio::test]
    async fn a_raced_amend_reports_a_detached_head() {
        let (dir, repo) = amend_fixture("gd-amend-raced-detach-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let full = run(&repo, &["symbolic-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        let seen = branch_here(&repo).await;
        let detach = racing_git(&repo, &[&["checkout", "-q", "--detach"]]);

        let result = AMEND_PHASE_HOOK
            .scope(detach, amend_on(&repo, "B reworded", Some(b.clone()), seen))
            .await
            .expect("a raced amend still lands");

        assert_eq!(
            result.raced,
            Some(AmendRace {
                rewrote: None,
                branch: None,
                detached: true,
            })
        );
        assert_eq!(
            ref_oid(&repo, &full).await.unwrap(),
            Some(b),
            "the pin's branch"
        );
        assert_eq!(head(&repo).await, result.hash);
    }

    /// Another process switches branches right after the undo's swap landed, which the swap
    /// (it compares only the branch's own oid) can't see: HEAD's re-read moves the branch
    /// back exactly and refuses. A branch at another commit and one at the pinned tip both
    /// count.
    #[tokio::test]
    async fn soft_undo_moves_back_and_refuses_a_switch_right_after_its_swap() {
        for target in ["side", "twin"] {
            let (dir, repo) = amend_fixture("gd-undo-switched-after-", &[]).await;
            raw_commit(&dir, &repo, "a.txt", "A").await;
            let b = raw_commit(&dir, &repo, "b.txt", "B").await;
            let full = run(&repo, &["symbolic-ref", "HEAD"])
                .await
                .trim()
                .to_string();
            let seen = branch_here(&repo).await;
            let start = run(&repo, &["symbolic-ref", "--short", "HEAD"])
                .await
                .trim()
                .to_string();
            run(&repo, &["branch", "twin"]).await;
            run(&repo, &["switch", "-qc", "side"]).await;
            raw_commit(&dir, &repo, "s.txt", "S").await;
            run(&repo, &["switch", "-q", &start]).await;

            let result = UNDO_SWAPPED_HOOK
                .scope(
                    racing_git(&repo, &[&["switch", "-q", target]]),
                    undo_on(&repo, Some(b.clone()), seen),
                )
                .await;

            assert_undo_refused(result, UNDO_BRANCH_SWITCHED);
            assert_eq!(ref_oid(&repo, &full).await.unwrap(), Some(b), "{target}");
            assert_eq!(
                run(&repo, &["symbolic-ref", "--short", "HEAD"])
                    .await
                    .trim(),
                target,
                "the switch stands"
            );
            assert_eq!(ref_oid(&repo, "ORIG_HEAD").await.unwrap(), None, "{target}");
            assert_eq!(reflog_subject(&repo, &full).await, "reset: rolling back");
        }
    }

    /// A depth-1 clone's boundary commit records a parent it never fetched, and
    /// `commit --amend` reads it through the shallow graft, minting a parentless commit. A
    /// clean amend there is no race. A commit landing on top of the boundary still is,
    /// caught by the parents alone once the racer's reflog is gone.
    #[tokio::test]
    async fn an_amend_of_a_shallow_boundary_reads_parents_through_the_graft() {
        let (dir, source) = amend_fixture("gd-amend-shallow-", &[]).await;
        raw_commit(&dir, &source, "a.txt", "A").await;
        raw_commit(&dir, &source, "b.txt", "B").await;
        // `--depth` is ignored for a plain local path, so the source goes by URL.
        let path = source.replace('\\', "/");
        let url = if path.starts_with('/') {
            format!("file://{path}")
        } else {
            format!("file:///{path}")
        };
        let clone = dir.path().join("clone").to_string_lossy().into_owned();
        run_git(
            None,
            &["clone", "-q", "--depth", "1", &url, &clone],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("the shallow clone succeeds");
        run(&clone, &["config", "user.email", "t@t.local"]).await;
        run(&clone, &["config", "user.name", "T"]).await;
        let boundary = head(&clone).await;

        let clean = amend_on(
            &clone,
            "B reworded",
            Some(boundary),
            branch_here(&clone).await,
        )
        .await
        .expect("the amend runs");
        assert_eq!(
            clean.raced, None,
            "a clean amend of the boundary is no race"
        );

        // HEAD@{1} answers from a fresh log's one entry, and from the branch's log when HEAD
        // has none, so the reflog signal is silenced only by no logs at all (measured, git
        // 2.51.1).
        run(&clone, &["config", "core.logAllRefUpdates", "false"]).await;
        let (commit, landed) = racing_commit(&clone, "c.txt");
        let expire: PhaseHook = std::sync::Arc::new({
            let clone = clone.clone();
            move || {
                let (clone, commit) = (clone.clone(), commit.clone());
                Box::pin(async move {
                    commit().await;
                    let logs = run(&clone, &["rev-parse", "--git-path", "logs"]).await;
                    std::fs::remove_dir_all(std::path::Path::new(&clone).join(logs.trim()))
                        .unwrap();
                })
            }
        });
        let raced = AMEND_PHASE_HOOK
            .scope(
                expire,
                amend_on(
                    &clone,
                    "B again",
                    Some(clean.hash.clone()),
                    branch_here(&clone).await,
                ),
            )
            .await
            .expect("a raced amend still lands");
        assert_eq!(
            raced.raced,
            Some(AmendRace {
                rewrote: None,
                branch: None,
                detached: false,
            }),
            "with no reflog to read, the parents name the race"
        );
        assert_eq!(
            run(&clone, &["rev-parse", "HEAD~1"]).await.trim(),
            clean.hash,
            "the amend replaced the racer's {}",
            racer_landed(&landed)
        );
    }

    /// No race, no report: a pinned amend on the branch it saw, and an unpinned one.
    #[tokio::test]
    async fn a_clean_amend_reports_no_race() {
        let (dir, repo) = amend_fixture("gd-amend-clean-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let b = raw_commit(&dir, &repo, "b.txt", "B").await;
        let seen = branch_here(&repo).await;

        let pinned = amend_on(&repo, "B reworded", Some(b), seen)
            .await
            .expect("the amend runs");
        assert_eq!(pinned.raced, None);
        assert_eq!(pinned.hash, head(&repo).await);

        let unpinned = amend_expecting(&repo, "B again", None)
            .await
            .expect("the amend runs");
        assert_eq!(unpinned.raced, None);
        assert_eq!(head_subject(&repo).await, "B again");
    }

    /// What a run that timed out answers, given what was read before it: the proven id, or
    /// `None` for its own timeout.
    async fn verdict(repo: &str, landing: Option<ExpectedLanding<'_>>) -> Option<String> {
        match or_landed(Err(AppError::Timeout(600)), repo, landing.as_ref()).await {
            Ok((out, Some(id))) => {
                assert_eq!(out.code, 0);
                Some(id)
            }
            Err(AppError::Timeout(600)) => None,
            Ok((_, None)) => panic!("a timeout became an exit without a commit"),
            Err(e) => panic!("the timeout changed: {e:?}"),
        }
    }

    async fn commit_empty(repo: &str, message: &str) -> String {
        run(repo, &["commit", "-q", "--allow-empty", "-m", message]).await;
        head(repo).await
    }

    #[tokio::test]
    async fn only_this_calls_own_commit_reads_as_landed() {
        let (_dir, repo) = amend_fixture("gd-landed-message-", &["-b", "main"]).await;
        let asked = "\n   \nsubject  \n\nbody";
        let before = || ExpectedLanding::before(&repo, LandedAs::Message(asked));
        let unborn = before().await;
        assert!(unborn.is_none(), "an unborn HEAD anchors nothing");
        commit_empty(&repo, asked).await;
        assert_eq!(verdict(&repo, unborn).await, None, "a first commit");

        assert_eq!(verdict(&repo, before().await).await, None, "nothing moved");

        let landing = before().await;
        let landed = commit_empty(&repo, asked).await;
        assert_eq!(verdict(&repo, landing).await, Some(landed));

        let landing = before().await;
        commit_empty(&repo, "other\n\nsubject").await;
        assert_eq!(verdict(&repo, landing).await, None, "another message");

        let landing = before().await;
        commit_empty(&repo, "subject\u{a0}").await;
        assert_eq!(verdict(&repo, landing).await, None, "a no-break space");

        let landing = before().await;
        commit_empty(&repo, asked).await;
        commit_empty(&repo, asked).await;
        assert_eq!(verdict(&repo, landing).await, None, "two commits");

        let landing = before().await;
        run(
            &repo,
            &["commit", "-q", "--allow-empty", "--amend", "-m", "subject"],
        )
        .await;
        assert_eq!(verdict(&repo, landing).await, None, "an amend");

        let landing = before().await;
        run(&repo, &["switch", "-qc", "other"]).await;
        commit_empty(&repo, asked).await;
        assert_eq!(verdict(&repo, landing).await, None, "another branch");

        let landing = before().await;
        run(&repo, &["switch", "-q", "--detach"]).await;
        commit_empty(&repo, asked).await;
        assert_eq!(verdict(&repo, landing).await, None, "detached meanwhile");

        let landing = before().await;
        let landed = commit_empty(&repo, asked).await;
        assert_eq!(verdict(&repo, landing).await, Some(landed), "detached");

        let landing = before().await;
        commit_empty(&repo, asked).await;
        let elsewhere = format!("{repo}-missing");
        assert_eq!(verdict(&elsewhere, landing).await, None, "reads that fail");
    }

    /// Each leftover holds the claim back by itself: the same commit reads as landed once
    /// it is gone.
    #[tokio::test]
    async fn a_leftover_marker_or_sequencer_is_no_landing() {
        let (dir, repo) = amend_fixture("gd-landed-markers-", &[]).await;
        let start = commit_empty(&repo, "start").await;
        let git_dir = dir.path().join(".git");
        for left in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "MERGE_AUTOSTASH",
            "sequencer",
        ] {
            let landing = ExpectedLanding::before(&repo, LandedAs::Message("subject")).await;
            let landed = commit_empty(&repo, "subject").await;
            let path = git_dir.join(left);
            if left == "sequencer" {
                std::fs::create_dir(&path).unwrap();
            } else {
                std::fs::write(&path, format!("{start}\n")).unwrap();
            }
            let landing = landing.as_ref();
            let held = or_landed(Err(AppError::Timeout(600)), &repo, landing).await;
            assert!(matches!(held, Err(AppError::Timeout(600))), "{left}");
            if left == "sequencer" {
                std::fs::remove_dir(&path).unwrap();
            } else {
                std::fs::remove_file(&path).unwrap();
            }
            let (_, id) = or_landed(Err(AppError::Timeout(600)), &repo, landing)
                .await
                .unwrap_or_else(|e| panic!("{left} gone: {e:?}"));
            assert_eq!(id, Some(landed), "{left} gone");
        }
    }

    #[tokio::test]
    async fn a_commit_in_a_rebases_edit_pause_lands() {
        let (_dir, repo) = amend_fixture("gd-landed-edit-pause-", &[]).await;
        commit_empty(&repo, "start").await;
        commit_empty(&repo, "paused on").await;
        let editor = "sequence.editor=sed -i -e s/^pick/edit/";
        run(&repo, &["-c", editor, "rebase", "-i", "HEAD~1"]).await;
        let landing = ExpectedLanding::before(&repo, LandedAs::Message("subject")).await;
        let landed = commit_empty(&repo, "subject").await;
        assert!(
            crate::git::ops::rebase_marker_present(&repo),
            "still paused"
        );
        assert_eq!(verdict(&repo, landing).await, Some(landed));
    }

    /// A tag or a branch called like a marker is no marker, and never hides one.
    #[tokio::test]
    async fn a_marker_is_read_apart_from_a_ref_of_its_name() {
        let name = "CHERRY_PICK_HEAD";
        for format in [&[][..], &["--ref-format=reftable"]] {
            let dir = tempfile::tempdir().expect("create temp dir");
            let repo = dir.path().to_string_lossy().into_owned();
            let init = [&["init", "-q"], format].concat();
            let init = run_git_raw(Some(&repo), &init, TEST_GIT_HANG_GUARD).await;
            // git before 2.45 knows no reftable.
            if init.unwrap().code != 0 {
                assert!(!format.is_empty(), "a plain init works");
                continue;
            }
            run(&repo, &["config", "user.email", "t@t.local"]).await;
            run(&repo, &["config", "user.name", "T"]).await;
            let tagged = commit_empty(&repo, "tagged").await;
            let marked = commit_empty(&repo, "marked").await;
            let marker = || marker_oid(&repo, name);
            assert_eq!(marker().await.unwrap(), None);
            for kind in ["tags", "heads"] {
                let full = format!("refs/{kind}/{name}");
                run(&repo, &["update-ref", &full, &tagged]).await;
                assert_eq!(marker().await.unwrap(), None, "{kind}");
                assert!(ref_is_absent(&repo, name).await, "{kind}");
            }
            run(&repo, &["update-ref", "--no-deref", name, &marked]).await;
            assert_eq!(marker().await.unwrap(), Some(marked));
            assert!(!ref_is_absent(&repo, name).await);
            let elsewhere = format!("{repo}-missing");
            assert!(marker_oid(&elsewhere, name).await.is_err());
            assert!(!ref_is_absent(&elsewhere, name).await, "a failed read");
        }
    }

    /// It breaks between the two reads, since git answers both alike from one state.
    #[tokio::test]
    async fn a_marker_that_is_there_and_cant_be_resolved_is_a_failed_read() {
        let (dir, repo) = amend_fixture("gd-marker-breaks-", &[]).await;
        let marked = commit_empty(&repo, "marked").await;
        let name = "CHERRY_PICK_HEAD";
        run(&repo, &["update-ref", "--no-deref", name, &marked]).await;
        let marker = dir.path().join(".git").join(name);
        let log = std::sync::Arc::new(move |args: &[&str]| {
            if args == ["rev-parse", "--verify", "--quiet", name] {
                std::fs::write(&marker, "garbage\n").unwrap();
            }
        });
        let read = crate::git::runner::GIT_SPAWN_LOG
            .scope(log, marker_oid(&repo, name))
            .await;
        assert!(
            matches!(&read, Err(AppError::Command(said)) if said == "couldn't read CHERRY_PICK_HEAD"),
            "{read:?}"
        );
    }

    #[tokio::test]
    async fn a_merge_reads_as_landed_only_with_the_parents_it_had() {
        let (dir, repo) = amend_fixture("gd-landed-merge-", &["-b", "main"]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        for side in ["one", "two"] {
            run(&repo, &["switch", "-qc", side, "main"]).await;
            raw_commit(&dir, &repo, &format!("{side}.txt"), side).await;
        }
        run(&repo, &["tag", "-a", "-m", "tag", "tagged", "one"]).await;
        run(&repo, &["switch", "-q", "main"]).await;
        let conclusion = || LandedAs::MergeConclusion;
        let message = || LandedAs::Message("subject");
        let kinds: [&dyn Fn() -> LandedAs<'static>; 2] = [&conclusion, &message];
        for made in kinds {
            for merged in ["one", "tagged"] {
                let at = head(&repo).await;
                run(&repo, &["merge", "-q", "--no-ff", "--no-commit", merged]).await;
                let landing = ExpectedLanding::before(&repo, made()).await;
                run(&repo, &["commit", "-qm", "subject"]).await;
                let landed = head(&repo).await;
                assert_eq!(verdict(&repo, landing).await, Some(landed), "{merged}");

                run(&repo, &["reset", "-q", "--hard", &at]).await;
                run(&repo, &["merge", "-q", "--no-ff", "--no-commit", merged]).await;
                let landing = ExpectedLanding::before(&repo, made()).await;
                run(&repo, &["merge", "--abort"]).await;
                run(&repo, &["merge", "-q", "--no-ff", "-m", "subject", "two"]).await;
                assert_eq!(verdict(&repo, landing).await, None, "another merge");

                run(&repo, &["reset", "-q", "--hard", &at]).await;
                run(&repo, &["merge", "-q", "--no-ff", "--no-commit", merged]).await;
                let landing = ExpectedLanding::before(&repo, made()).await;
                run(&repo, &["merge", "--abort"]).await;
                commit_empty(&repo, "subject").await;
                assert_eq!(verdict(&repo, landing).await, None, "a plain commit");
                run(&repo, &["reset", "-q", "--hard", &at]).await;
            }
        }

        let landing = ExpectedLanding::before(&repo, conclusion()).await;
        commit_empty(&repo, "subject").await;
        assert_eq!(verdict(&repo, landing).await, None, "no merge to conclude");

        run(&repo, &["merge", "-q", "--no-commit", "one", "two"]).await;
        let octopus = ExpectedLanding::before(&repo, message()).await;
        assert!(octopus.is_none(), "an octopus merge anchors nothing");
    }

    #[tokio::test]
    async fn a_pick_reads_as_landed_by_the_picked_commits_author_and_subject() {
        let (dir, repo) = amend_fixture("gd-landed-pick-", &["-b", "main"]).await;
        let start = raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["switch", "-qc", "feature"]).await;
        std::fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        let author = |who: &str, day: &str| {
            [
                format!("--author={who}"),
                format!("--date=2020-01-0{day}T00:00:00Z"),
            ]
        };
        let [who, when] = author("Ada <ada@t.local>", "1");
        run(&repo, &["commit", "-qm", "picked", &who, &when]).await;
        let of = head(&repo).await;
        run(&repo, &["switch", "-q", "main"]).await;
        let pick = |marker_may_remain| LandedAs::CherryPick {
            of: &of,
            marker_may_remain,
        };

        let landing = ExpectedLanding::before(&repo, pick(false)).await;
        run(&repo, &["cherry-pick", &of]).await;
        let landed = head(&repo).await;
        assert_eq!(verdict(&repo, landing).await, Some(landed));

        // What a pick stopped in its `post-commit` hook leaves, and another pick's marker.
        let marker = dir.path().join(".git").join("CHERRY_PICK_HEAD");
        for (named, may_remain, lands) in [
            (&of, true, true),
            (&of, false, false),
            (&start, true, false),
        ] {
            run(&repo, &["reset", "-q", "--hard", &start]).await;
            let landing = ExpectedLanding::before(&repo, pick(may_remain)).await;
            run(&repo, &["cherry-pick", &of]).await;
            std::fs::write(&marker, format!("{named}\n")).unwrap();
            let landed = lands.then_some(head(&repo).await);
            assert_eq!(verdict(&repo, landing).await, landed, "{may_remain}");
            std::fs::remove_file(&marker).unwrap();
        }

        for (who, day, subject) in [
            ("Bob <ada@t.local>", "1", "picked"),
            ("Ada <bob@t.local>", "1", "picked"),
            ("Ada <ada@t.local>", "2", "picked"),
            ("Ada <ada@t.local>", "1", "another"),
        ] {
            let landing = ExpectedLanding::before(&repo, pick(true)).await;
            let [who, when] = author(who, day);
            let args = ["commit", "-q", "--allow-empty", "-m", subject, &who, &when];
            run(&repo, &args).await;
            let landed = verdict(&repo, landing).await;
            assert_eq!(landed, None, "{who} {when} {subject}");
        }
    }

    #[tokio::test]
    async fn a_revert_reads_as_landed_by_the_commit_it_names() {
        let (dir, repo) = amend_fixture("gd-landed-revert-", &[]).await;
        let other = raw_commit(&dir, &repo, "a.txt", "A").await;
        let of = raw_commit(&dir, &repo, "b.txt", "B").await;
        let revert = || LandedAs::Revert { of: &of };

        let landing = ExpectedLanding::before(&repo, revert()).await;
        run(&repo, &["revert", "--no-edit", &of]).await;
        let landed = head(&repo).await;
        assert_eq!(verdict(&repo, landing).await, Some(landed));

        for message in [
            "Revert \"B\"".to_string(),
            format!("Revert \"B\"\n\nThis reverts commit {other}."),
            format!("Note\n\nExample: This reverts commit {of}."),
            format!("Note\n\nThis reverts commit {of}. Or does it?"),
            format!("Note\n\nThis reverts commit {of}.\u{a0}"),
        ] {
            let landing = ExpectedLanding::before(&repo, revert()).await;
            commit_empty(&repo, &message).await;
            assert_eq!(verdict(&repo, landing).await, None, "{message}");
        }
    }

    /// git's line for a reverted merge ends in `, reversing`, and a revert of that revert is
    /// a plain one again.
    #[tokio::test]
    async fn a_revert_of_a_merge_and_its_own_revert_read_as_landed() {
        let (dir, repo) = amend_fixture("gd-landed-revert-merge-", &["-b", "main"]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["switch", "-qc", "side"]).await;
        raw_commit(&dir, &repo, "b.txt", "B").await;
        run(&repo, &["switch", "-q", "main"]).await;
        run(&repo, &["merge", "-q", "--no-ff", "-m", "merged", "side"]).await;
        for args in [&["-m", "1"][..], &[]] {
            let of = head(&repo).await;
            let landing = ExpectedLanding::before(&repo, LandedAs::Revert { of: &of }).await;
            run(&repo, &[&["revert", "--no-edit"], args, &[&of]].concat()).await;
            let landed = head(&repo).await;
            assert_eq!(verdict(&repo, landing).await, Some(landed), "{args:?}");
        }
    }

    /// `i18n.logOutputEncoding` makes a plain `log` print Latin-1, where a lossy decode turns
    /// both accents into the same character.
    #[tokio::test]
    async fn a_pick_is_told_from_a_commit_differing_in_one_accent() {
        let (dir, repo) = amend_fixture("gd-landed-accent-pick-", &["-b", "main"]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["config", "i18n.logOutputEncoding", "ISO-8859-1"]).await;
        run(&repo, &["switch", "-qc", "feature"]).await;
        std::fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        let when = "--date=2020-01-01T00:00:00Z";
        run(&repo, &["commit", "-qm", "caf\u{e9}", when]).await;
        let of = head(&repo).await;
        run(&repo, &["switch", "-q", "main"]).await;
        let pick = || LandedAs::CherryPick {
            of: &of,
            marker_may_remain: true,
        };

        let landing = ExpectedLanding::before(&repo, pick()).await;
        run(&repo, &["cherry-pick", &of]).await;
        let landed = head(&repo).await;
        assert_eq!(verdict(&repo, landing).await, Some(landed));

        let landing = ExpectedLanding::before(&repo, pick()).await;
        let other = ["commit", "-q", "--allow-empty", "-m", "caf\u{e8}", when];
        run(&repo, &other).await;
        assert_eq!(verdict(&repo, landing).await, None);
    }

    #[tokio::test]
    async fn an_accented_message_reads_as_landed_under_another_log_encoding() {
        let (_dir, repo) = amend_fixture("gd-landed-accent-", &[]).await;
        commit_empty(&repo, "start").await;
        run(&repo, &["config", "i18n.logOutputEncoding", "ISO-8859-1"]).await;
        let landing = ExpectedLanding::before(&repo, LandedAs::Message("caf\u{e9}")).await;
        let landed = commit_empty(&repo, "caf\u{e9}").await;
        assert_eq!(verdict(&repo, landing).await, Some(landed));
    }

    /// A commit that would prove a landing changes no outcome but the timeout's.
    #[tokio::test]
    async fn every_outcome_but_a_timeout_passes_through() {
        let (_dir, repo) = amend_fixture("gd-landed-others-", &[]).await;
        commit_empty(&repo, "start").await;
        let landing = ExpectedLanding::before(&repo, LandedAs::Message("subject")).await;
        commit_empty(&repo, "subject").await;
        for code in [0, 1] {
            let ran = GitOutput {
                stdout: b"out".to_vec(),
                stderr: "err".into(),
                code,
            };
            let (out, id) = or_landed(Ok(ran), &repo, landing.as_ref()).await.unwrap();
            assert_eq!((out.code, id), (code, None));
            assert_eq!((&out.stdout[..], &out.stderr[..]), (&b"out"[..], "err"));
        }
        let holder = "a commit".to_string();
        let busy = or_landed(Err(AppError::Busy { holder }), &repo, landing.as_ref()).await;
        assert!(matches!(busy, Err(AppError::Busy { .. })));
        let missing = or_landed(Err(AppError::GitNotFound), &repo, landing.as_ref()).await;
        assert!(matches!(missing, Err(AppError::GitNotFound)));
        assert!(verdict(&repo, landing).await.is_some(), "the landing holds");
    }

    /// The commit box's commit of a staged `new.txt`, stopped in `hook` or, with none,
    /// before git runs.
    async fn stopped_commit(repo: &str, hook: Option<&str>) -> AppResult<CommitResult> {
        std::fs::write(std::path::Path::new(repo).join("new.txt"), "new\n").unwrap();
        run(repo, &["add", "new.txt"]).await;
        let (expiry, _hold) = match hook {
            Some(hook) => {
                let (expiry, hold) = expire_in_hook(repo, hook, &["commit"]).await;
                (expiry, Some(hold))
            }
            None => (expire_before_spawn(&["commit"]), None),
        };
        let state = AppState::default();
        let (title, body) = ("subject".to_string(), Some("body".to_string()));
        GIT_RUN_EXPIRY
            .scope(
                expiry,
                git_commit_core(&state, repo.to_string(), title, body, false),
            )
            .await
    }

    #[tokio::test]
    async fn a_commit_stopped_after_it_landed_is_a_success() {
        let (dir, repo) = amend_fixture("gd-commit landed-", &[]).await;
        let start = raw_commit(&dir, &repo, "a.txt", "A").await;
        let result = stopped_commit(&repo, Some("post-commit")).await;
        let landed = head(&repo).await;
        assert_ne!(landed, start);
        let result = result.expect("the commit is at HEAD");
        assert_eq!((result.hash, result.raced), (landed, None));
        assert!(result.unconfirmed, "told by its message alone");
        remove_when_free(dir);
    }

    #[tokio::test]
    async fn a_commit_stopped_before_it_landed_stays_a_timeout() {
        for hook in [None, Some("pre-commit")] {
            let (dir, repo) = amend_fixture("gd-commit stopped-", &[]).await;
            let start = raw_commit(&dir, &repo, "a.txt", "A").await;
            let result = stopped_commit(&repo, hook).await;
            assert!(matches!(result, Err(AppError::Timeout(600))), "{result:?}");
            assert_eq!(head(&repo).await, start);
            let staged = run(&repo, &["diff", "--cached", "--name-only"]).await;
            assert_eq!(staged, "new.txt\n", "{hook:?}");
            remove_when_free(dir);
        }
    }

    /// An amend keeps its commit's parents, so a landed one is not told from an outside one.
    #[tokio::test]
    async fn an_amend_stopped_after_it_landed_stays_a_timeout() {
        for pinned in [true, false] {
            let (dir, repo) = amend_fixture("gd-amend landed-", &[]).await;
            raw_commit(&dir, &repo, "a.txt", "A").await;
            let b = raw_commit(&dir, &repo, "b.txt", "B").await;
            let (expiry, _hold) = expire_in_hook(&repo, "post-commit", &["commit"]).await;
            let pin = pinned.then(|| b.clone());
            let result = GIT_RUN_EXPIRY
                .scope(expiry, amend_expecting(&repo, "B reworded", pin))
                .await;
            assert_ne!(head(&repo).await, b, "fixture: the amend landed");
            assert!(matches!(result, Err(AppError::Timeout(600))), "{result:?}");
            remove_when_free(dir);
        }
    }

    /// The wire shape the commit box and the MCP commit tool read: exactly `hash`, `raced` and
    /// `unconfirmed`, the race's single-word fields inside, and `raced: null` when clean.
    #[test]
    fn commit_result_serializes_its_race_report() {
        let clean = CommitResult {
            hash: "abc".into(),
            raced: None,
            unconfirmed: false,
        };
        assert_eq!(
            serde_json::to_value(&clean).unwrap(),
            serde_json::json!({ "hash": "abc", "raced": null, "unconfirmed": false })
        );
        let raced = CommitResult {
            hash: "abc".into(),
            raced: Some(AmendRace {
                rewrote: Some("def".into()),
                branch: None,
                detached: false,
            }),
            unconfirmed: true,
        };
        assert_eq!(
            serde_json::to_value(&raced).unwrap(),
            serde_json::json!({
                "hash": "abc",
                "raced": { "rewrote": "def", "branch": null, "detached": false },
                "unconfirmed": true
            })
        );
    }

    const NO_VERIFY: CommitFlags = CommitFlags {
        no_verify: true,
        signoff: false,
    };
    const SIGNOFF: CommitFlags = CommitFlags {
        no_verify: false,
        signoff: true,
    };
    /// The sign-off [`amend_fixture`]'s identity gets.
    const OWN_LINE: &str = "Signed-off-by: T <t@t.local>";

    /// Commits the index with `flags` and returns the landed message.
    async fn commit_flagged(
        repo: &str,
        title: &str,
        body: Option<&str>,
        amend: bool,
        flags: CommitFlags,
    ) -> AppResult<String> {
        let result = git_commit_core_expecting(
            &AppState::default(),
            repo.to_string(),
            title.to_string(),
            body.map(str::to_string),
            amend,
            None,
            ExpectedRef::Any,
            flags,
        )
        .await?;
        assert_eq!(result.hash, head(repo).await);
        Ok(head_message(repo).await)
    }

    async fn head_message(repo: &str) -> String {
        run(repo, &["log", "-1", "--format=%B"])
            .await
            .trim_end()
            .to_string()
    }

    fn write_hook(dir: &tempfile::TempDir, name: &str, script: &str) {
        let hooks = dir.path().join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        crate::test_exec::write_executable(&hooks.join(name), &format!("#!/bin/sh\n{script}\n"));
    }

    async fn stage(dir: &tempfile::TempDir, repo: &str, file: &str) {
        std::fs::write(dir.path().join(file), "x\n").unwrap();
        run(repo, &["add", "-A"]).await;
    }

    /// Refusing `pre-commit` and `commit-msg` hooks, each alone, stop a commit, an amend and a
    /// merge's concluding commit; `no_verify` lands all three while `prepare-commit-msg` and
    /// `post-commit` still run.
    #[tokio::test]
    async fn no_verify_skips_only_the_two_refusing_hooks() {
        let (dir, repo) = amend_fixture("gd-no-verify-", &["-b", "main"]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        run(&repo, &["checkout", "-q", "-b", "side"]).await;
        raw_commit(&dir, &repo, "side.txt", "side").await;
        run(&repo, &["checkout", "-q", "main"]).await;
        raw_commit(&dir, &repo, "b.txt", "B").await;
        write_hook(&dir, "prepare-commit-msg", "echo prepare >> .git/marks");
        write_hook(&dir, "post-commit", "echo post >> .git/marks");

        for step in ["commit", "amend", "merge"] {
            match step {
                "merge" => {
                    run(&repo, &["merge", "-q", "--no-commit", "--no-ff", "side"]).await;
                }
                _ => stage(&dir, &repo, &format!("{step}.txt")).await,
            }
            let amend = step == "amend";
            let before = head(&repo).await;
            for hook in ["pre-commit", "commit-msg"] {
                write_hook(&dir, "pre-commit", "exit 0");
                write_hook(&dir, "commit-msg", "exit 0");
                write_hook(&dir, hook, "exit 1");
                let refused =
                    commit_flagged(&repo, step, None, amend, CommitFlags::default()).await;
                assert!(
                    matches!(&refused, Err(AppError::Git { .. })),
                    "{step}, {hook}: {refused:?}"
                );
                assert_eq!(head(&repo).await, before, "{step}, {hook}");
            }
            write_hook(&dir, "pre-commit", "exit 1");
            let _ = std::fs::remove_file(dir.path().join(".git/marks"));
            let message = commit_flagged(&repo, step, None, amend, NO_VERIFY)
                .await
                .unwrap_or_else(|e| panic!("{step} lands: {e:?}"));
            assert_eq!(message, step, "no sign-off either");
            let marks = std::fs::read_to_string(dir.path().join(".git/marks")).unwrap();
            assert_eq!(marks, "prepare\npost\n", "{step}");
        }
        let parents = run(&repo, &["log", "-1", "--format=%P"]).await;
        assert_eq!(parents.split_whitespace().count(), 2, "a merge commit");
    }

    /// Where the sign-off lands, and that the default flags add none.
    #[tokio::test]
    async fn signoff_adds_the_committers_line_after_the_message() {
        let ada = "Co-authored-by: Ada <ada@example.invalid>";
        let pat = "Signed-off-by: Pat <pat@example.invalid>";
        let (dir, repo) = amend_fixture("gd-signoff-", &[]).await;
        let rows = [
            (None, format!("t\n\n{OWN_LINE}")),
            (Some("why".to_string()), format!("t\n\nwhy\n\n{OWN_LINE}")),
            (
                Some(format!("why\n\n{ada}")),
                format!("t\n\nwhy\n\n{ada}\n{OWN_LINE}"),
            ),
            (Some(pat.to_string()), format!("t\n\n{pat}\n{OWN_LINE}")),
        ];
        for (i, (body, want)) in rows.into_iter().enumerate() {
            stage(&dir, &repo, &format!("{i}.txt")).await;
            let got = commit_flagged(&repo, "t", body.as_deref(), false, SIGNOFF)
                .await
                .unwrap();
            assert_eq!(got, want);
        }
        stage(&dir, &repo, "plain.txt").await;
        let got = commit_flagged(&repo, "t", None, false, CommitFlags::default())
            .await
            .unwrap();
        assert_eq!(got, "t");
    }

    /// The landed message's trailers hold the committer's line exactly once, on a commit and on
    /// an amend: not added again beside another trailer, where git alone would, and added where
    /// git doesn't read the message's own line as a trailer.
    #[tokio::test]
    async fn signoff_leaves_exactly_one_trailer_of_the_committer() {
        let (dir, repo) = amend_fixture("gd-signoff-once-", &[]).await;
        let ada = "Co-authored-by: Ada <ada@example.invalid>";
        // The lines in the whole message, a line that is no trailer included.
        let rows = [
            (format!("why\n\n{OWN_LINE}"), 1),
            (format!("{OWN_LINE}\n{ada}"), 1),
            (format!("why\n---\nstat\n\n{OWN_LINE}\n{ada}"), 1),
            (format!("{OWN_LINE}\n\n{ada}"), 2),
            (format!("why\n\n{OWN_LINE}  \n\n{ada}"), 2),
            (format!("{OWN_LINE}\n\nmore prose"), 2),
        ];
        for (i, (body, lines)) in rows.into_iter().enumerate() {
            for amend in [false, true] {
                stage(&dir, &repo, &format!("{i}-{amend}.txt")).await;
                let got = commit_flagged(&repo, "t", Some(&body), amend, SIGNOFF)
                    .await
                    .unwrap();
                assert_eq!(got.matches(OWN_LINE).count(), lines, "{body:?}: {got:?}");
                let format = "--format=%(trailers:key=Signed-off-by)";
                let trailers = run(&repo, &["log", "-1", format]).await;
                assert_eq!(trailers.trim(), OWN_LINE, "{body:?}: {got:?}");
            }
        }
        let body = format!("{OWN_LINE}\n{ada}");
        let alone = [
            "commit",
            "-q",
            "--amend",
            "--signoff",
            "-m",
            "t",
            "-m",
            &body,
        ];
        run(&repo, &alone).await;
        let git_alone = head_message(&repo).await;
        assert_eq!(git_alone.matches(OWN_LINE).count(), 2, "{git_alone:?}");
    }

    /// Only the committer's exact trailer counts, and an identity git can't build answers
    /// "needed": the commit then fails with the text it fails with unflagged.
    #[tokio::test]
    async fn signoff_needed_matches_the_exact_trailer_and_defers_to_git() {
        let (dir, repo) = amend_fixture("gd-signoff-ident-", &[]).await;
        for (body, needed) in [
            (None, true),
            (Some(OWN_LINE.to_string()), false),
            (Some(format!("x\r\n{OWN_LINE}\r\ny")), false),
            (Some(format!("see {OWN_LINE}")), true),
            (Some(format!("{OWN_LINE}\n\nprose")), true),
            (Some(format!("why\n---\nstat\n\n{OWN_LINE}")), false),
            (Some("Signed-off-by: T <other@t.local>".to_string()), true),
            (Some("signed-off-by: T <t@t.local>".to_string()), true),
        ] {
            assert_eq!(
                signoff_needed(&repo, "t", body.as_deref()).await,
                needed,
                "{body:?}"
            );
        }
        assert!(signoff_needed(&repo, OWN_LINE, None).await, "a title");
        // Trailers written with another separator count towards the block git recognises.
        let mixed = format!("{OWN_LINE}\nA=1\nB=2\nC=3\nD=4");
        for (separators, body) in [(":=", mixed.as_str()), ("=:", OWN_LINE)] {
            run(&repo, &["config", "trailer.separators", separators]).await;
            let needed = signoff_needed(&repo, "t", Some(body)).await;
            assert!(!needed, "{separators}");
        }
        run(&repo, &["config", "--unset", "trailer.separators"]).await;
        stage(&dir, &repo, "a.txt").await;
        for key in ["user.name", "user.email"] {
            run(&repo, &["config", "--unset", key]).await;
        }
        run(&repo, &["config", "user.useConfigOnly", "true"]).await;
        assert!(signoff_needed(&repo, "t", Some(OWN_LINE)).await);
        let mut texts = Vec::new();
        for flags in [CommitFlags::default(), SIGNOFF] {
            match commit_flagged(&repo, "t", None, false, flags).await {
                Err(AppError::Git { stderr, .. }) => texts.push(stderr),
                other => panic!("expected git's identity failure, got {other:?}"),
            }
        }
        assert!(texts[0].contains("user.email"), "{texts:?}");
        assert_eq!(texts[0], texts[1]);
    }

    /// The sign-off names the committer of the branch the commit lands on, also when a switch
    /// changes that identity (`includeIf "onbranch:"`) while the commit waits for the lock.
    #[tokio::test]
    async fn the_signoff_is_decided_under_the_lock() {
        const MAIN: &str = "Signed-off-by: M <m@t.local>";
        const OTHER: &str = "Signed-off-by: O <o@t.local>";
        const ADA: &str = "Co-authored-by: Ada <ada@example.invalid>";
        let (dir, repo) = amend_fixture("gd-signoff-lock-", &["-b", "main"]).await;
        for (branch, name) in [("main", "M"), ("other", "O")] {
            let user = format!(
                "[user]\n\tname = {name}\n\temail = {}@t.local\n",
                name.to_lowercase()
            );
            std::fs::write(dir.path().join(".git").join(branch), user).unwrap();
            let key = format!("includeIf.onbranch:{branch}.path");
            run(&repo, &["config", &key, branch]).await;
        }
        let state = AppState::default();
        // The first round has the other branch's line, the second its own above a trailer,
        // which git alone would repeat.
        let rounds = [
            (false, MAIN.to_string(), format!("t\n\n{MAIN}\n{OTHER}")),
            (
                false,
                format!("{OTHER}\n{ADA}"),
                format!("t\n\n{OTHER}\n{ADA}"),
            ),
            (true, MAIN.to_string(), format!("t\n\n{MAIN}\n{OTHER}")),
        ];
        for (i, (amend, body, want)) in rounds.into_iter().enumerate() {
            run(&repo, &["checkout", "-q", "-B", "main"]).await;
            let tip = raw_commit(&dir, &repo, "seed.txt", &format!("seed {amend} {body}")).await;
            run(&repo, &["branch", "-f", "other"]).await;
            stage(&dir, &repo, &format!("{i}.txt")).await;
            let domain = state.working_tree_lock(&repo).await;
            let hold = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test")
                .await
                .unwrap();
            let commit = git_commit_core_expecting(
                &state,
                repo.clone(),
                "t".to_string(),
                Some(body),
                amend,
                amend.then_some(tip),
                ExpectedRef::Any,
                SIGNOFF,
            );
            let spawned = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let log = spawned.clone();
            let log = std::sync::Arc::new(move |args: &[&str]| {
                log.lock().unwrap().push(args.join(" "));
            });
            let mut commit = Box::pin(crate::git::runner::GIT_SPAWN_LOG.scope(log, commit));
            // One poll runs it up to the held lock, whose key is already cached.
            let waits = tokio::time::timeout(std::time::Duration::ZERO, &mut commit).await;
            assert!(waits.is_err(), "the lock is held");
            assert_eq!(*spawned.lock().unwrap(), Vec::<String>::new());
            run(&repo, &["checkout", "-q", "other"]).await;
            drop(hold);
            commit.await.unwrap();
            assert_eq!(head_message(&repo).await, want, "amend: {amend}");
        }
    }

    /// A signed amend decides its sign-off, a git process or two, ahead of the pin checks, so
    /// a commit made meanwhile is seen and left alone.
    #[tokio::test]
    async fn a_signed_amend_sees_a_head_that_moved_while_it_decided_the_signoff() {
        let (dir, repo) = amend_fixture("gd-signoff-moved-", &["-b", "main"]).await;
        let pinned = raw_commit(&dir, &repo, "a.txt", "A").await;
        stage(&dir, &repo, "b.txt").await;
        let state = AppState::default();
        let amend = git_commit_core_expecting(
            &state,
            repo.clone(),
            "A reworded".to_string(),
            None,
            true,
            Some(pinned),
            ExpectedRef::Branch("main".to_string()),
            SIGNOFF,
        );
        let (racer, landed) = racing_commit(&repo, "racer.txt");
        assert_refused(AMEND_SIGNOFF_HOOK.scope(racer, amend).await);
        assert_eq!(head(&repo).await, racer_landed(&landed));
        assert_eq!(head_subject(&repo).await, "racer");
    }

    /// An amend whose first spawn meets another process's index.lock tries once more, and
    /// checks its pins again first: a commit made meanwhile refuses it.
    #[tokio::test]
    async fn a_pinned_amend_checks_its_pins_again_before_its_retry() {
        use crate::git::runner::TestGitEnv;
        use std::sync::atomic::{AtomicUsize, Ordering};
        for moves in [true, false] {
            let (dir, repo) = amend_fixture("gd-amend-retry-", &["-b", "main"]).await;
            let pinned = raw_commit(&dir, &repo, "a.txt", "A").await;
            let lock = dir.path().join(".git").join("index.lock");
            let step = std::sync::Arc::new(AtomicUsize::new(0));
            let log = std::sync::Arc::new({
                let (step, lock, repo) = (step.clone(), lock.clone(), repo.clone());
                move |args: &[&str]| match step.load(Ordering::SeqCst) {
                    0 if args[0] == "commit" => {
                        step.store(1, Ordering::SeqCst);
                        std::fs::write(&lock, "").unwrap();
                    }
                    // The first spawn after the wait, whichever it is.
                    1 => {
                        step.store(2, Ordering::SeqCst);
                        std::fs::remove_file(&lock).unwrap();
                        if moves {
                            let racer = std::process::Command::new("git")
                                .test_git_env()
                                .current_dir(&repo)
                                .args(["commit", "-q", "--allow-empty", "-m", "racer"])
                                .status();
                            assert!(racer.unwrap().success());
                        }
                    }
                    _ => {}
                }
            });
            let on_main = ExpectedRef::Branch("main".to_string());
            let amend = amend_on(&repo, "A reworded", Some(pinned.clone()), on_main);
            let result = crate::git::runner::GIT_SPAWN_LOG.scope(log, amend).await;
            assert_eq!(step.load(Ordering::SeqCst), 2, "fixture: a second try");
            if moves {
                assert_refused(result);
                assert_eq!(head_subject(&repo).await, "racer");
                assert_eq!(oid_of(&repo, "HEAD~1").await, pinned);
            } else {
                let made = result.expect("the second try lands");
                assert_eq!((made.hash, made.raced), (head(&repo).await, None));
                assert_eq!(head_subject(&repo).await, "A reworded");
            }
        }
    }

    /// A commit of a staged file on `main`, which is two commits deep, under a `hook`
    /// script. Returns the outcome and the tip before it.
    async fn hooked_commit(
        tag: &str,
        detached: bool,
        hook: &str,
        script: &str,
    ) -> (tempfile::TempDir, String, AppResult<String>, String) {
        let (dir, repo, result, start) = hooked_result(tag, detached, hook, script).await;
        (dir, repo, result.map(|made| made.hash), start)
    }

    /// [`hooked_commit`] with the whole answer.
    async fn hooked_result(
        tag: &str,
        detached: bool,
        hook: &str,
        script: &str,
    ) -> (tempfile::TempDir, String, AppResult<CommitResult>, String) {
        let (dir, repo) = amend_fixture(tag, &["-b", "main"]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        let start = raw_commit(&dir, &repo, "b.txt", "B").await;
        run(&repo, &["branch", "other"]).await;
        if detached {
            run(&repo, &["checkout", "-q", "--detach"]).await;
        }
        write_hook(&dir, hook, script);
        stage(&dir, &repo, "c.txt").await;
        let state = AppState::default();
        let result = git_commit_core(&state, repo.clone(), "C".to_string(), None, false).await;
        (dir, repo, result, start)
    }

    /// In a `post-commit` hook: `$1`, a child of the old HEAD with its tree, by the author and
    /// date of the commit git made, which git hands to its hooks.
    const SIBLING: &str = "sibling() { git commit-tree HEAD~1^{tree} -p HEAD~1 -m \"$1\"; }";

    /// A branch that a hook reset to another commit: the answer is that commit, and says it
    /// isn't proven, whatever the two share: author and date, subject, parent, tree, or a ref
    /// named like the id git printed. Under `set -e` a step that fails skips the reset, so the
    /// made commit stays and the row is red.
    #[tokio::test]
    async fn a_sibling_in_the_commits_place_is_unconfirmed() {
        let same_tree = "export GIT_AUTHOR_NAME=E GIT_AUTHOR_EMAIL=e@e.local GIT_AUTHOR_DATE=2001-01-01T00:00:00Z\nq=$(git commit-tree HEAD^{tree} -p HEAD~1 -m Q)";
        let mut proven = Vec::new();
        for (step, subject, parent) in [
            ("", "Q", ""),
            ("git branch $made $q", "Q", ""),
            ("git tag $made $q", "Q", ""),
            (same_tree, "Q", ""),
            ("q=$(sibling C)", "C", ""),
            ("q=$(git commit-tree HEAD^{tree} -p HEAD~2 -m C)", "C", "~1"),
        ] {
            let script = format!(
                "set -e\n{SIBLING}\nmade=$(git rev-parse --short HEAD)\nq=$(sibling Q)\n{step}\ngit reset -q --hard $q"
            );
            let (_dir, repo, result, start) =
                hooked_result("gd-sibling-", false, "post-commit", &script).await;
            let made = result.unwrap();
            assert_eq!(head_subject(&repo).await, subject, "{step}");
            let under = oid_of(&repo, &format!("{start}{parent}")).await;
            assert_eq!(oid_of(&repo, "HEAD~1").await, under, "{step}");
            assert_eq!(made.hash, head(&repo).await, "{step}");
            if !made.unconfirmed {
                proven.push(step);
            }
        }
        assert_eq!(proven, Vec::<&str>::new());
    }

    /// A hook's amend or rebase of the commit is unconfirmed, whatever it kept, and the answer
    /// is still the tip.
    #[tokio::test]
    async fn a_commit_a_hook_rewrote_is_unconfirmed() {
        let mut proven = Vec::new();
        for (step, subject) in [
            ("git commit -q --amend -m amended", "amended"),
            (
                "echo more > more.txt\ngit add more.txt\ngit commit -q --amend -m formatted",
                "formatted",
            ),
            (
                "echo more > more.txt\ngit add more.txt\ngit commit -q --amend --no-edit",
                "C",
            ),
            (
                "git commit -q --amend --no-edit --author='E <e@e.local>'",
                "C",
            ),
            (
                "git commit -q --amend --no-edit --date=2002-02-02T00:00:00Z",
                "C",
            ),
            (
                "base=$(sibling base)\ngit rebase -q --onto $base HEAD~1",
                "C",
            ),
        ] {
            let script = format!(
                "[ -e .git/made ] && exit 0\nset -e\ngit rev-parse HEAD > .git/made\n{SIBLING}\n{step}"
            );
            let (dir, repo, result, _) =
                hooked_result("gd-rewritten-", false, "post-commit", &script).await;
            let made = result.unwrap();
            let first = std::fs::read_to_string(dir.path().join(".git/made")).unwrap();
            assert_ne!(first.trim(), made.hash, "the hook did its part: {step}");
            assert_eq!(head_subject(&repo).await, subject, "{step}");
            assert_eq!(made.hash, head(&repo).await, "{step}");
            if !made.unconfirmed {
                proven.push(step);
            }
        }
        assert_eq!(proven, Vec::<&str>::new());
    }

    /// A local replacement that puts the made commit under the sibling proves nothing: a push
    /// sends the sibling as stored.
    #[tokio::test]
    async fn a_replacement_is_no_proof_of_the_commit() {
        let script = format!(
            "{SIBLING}\nq=$(sibling Q)\ngit replace $q $(git commit-tree $q^{{tree}} -p HEAD -m Q)\ngit rev-parse HEAD > .git/made\ngit reset -q --hard $q"
        );
        let (dir, repo, result, _) =
            hooked_result("gd-replaced-", false, "post-commit", &script).await;
        let made = result.unwrap();
        let recorded = std::fs::read_to_string(dir.path().join(".git/made")).unwrap();
        assert_eq!(oid_of(&repo, "HEAD~1").await, recorded.trim(), "fixture");
        assert_eq!(made.hash, head(&repo).await);
        assert!(made.unconfirmed);
    }

    /// The hook's own commit on another branch carries the author and date of the commit git
    /// made, and is no proof of it.
    #[tokio::test]
    async fn a_hooks_own_commit_elsewhere_is_unconfirmed() {
        let script = format!(
            "[ -e .git/ran ] && exit 0\n: > .git/ran\n{SIBLING}\ngit branch q $(sibling Q)\ngit checkout -q q\ngit commit -q --allow-empty -m priv\ngit checkout -q main\ngit reset -q --hard q"
        );
        let (_dir, repo, result, start) =
            hooked_result("gd-hooks-own-", false, "post-commit", &script).await;
        let made = result.unwrap();
        assert_eq!(head_subject(&repo).await, "priv");
        assert_eq!(oid_of(&repo, "HEAD~2").await, start);
        assert_eq!(made.hash, head(&repo).await);
        assert!(made.unconfirmed);
    }

    /// The commit stays proven with no hook, under a hook's commits on top, detached, on a
    /// renamed branch and one whose name holds `]`, and with full ids printed.
    #[tokio::test]
    async fn a_commit_the_answer_holds_is_confirmed() {
        let on_top = "[ -e .git/ran ] && exit 0\n: > .git/ran\ngit commit -q --allow-empty -m one\ngit commit -q --allow-empty -m two";
        for (detached, script, subject, branch) in [
            (false, "exit 0", "C", "main"),
            (true, "exit 0", "C", ""),
            (false, on_top, "two", "main"),
            (false, "git branch -m main renamed", "C", "renamed"),
        ] {
            let (_dir, repo, result, _) =
                hooked_result("gd-confirmed-", detached, "post-commit", script).await;
            let made = result.unwrap();
            assert_eq!(head_subject(&repo).await, subject, "{script}");
            let on = run(&repo, &["branch", "--show-current"]).await;
            assert_eq!(on.trim(), branch, "{script}");
            assert_eq!(made.hash, head(&repo).await, "{script}");
            assert!(!made.unconfirmed, "{script}");
        }

        let (dir, repo) = amend_fixture("gd-confirmed-", &["-b", "main"]).await;
        let state = AppState::default();
        let commit = |amend| git_commit_core(&state, repo.clone(), "C".to_string(), None, amend);
        stage(&dir, &repo, "first.txt").await;
        assert!(
            !commit(false).await.unwrap().unconfirmed,
            "the first commit"
        );
        for branch in ["a]b", "a]", "side"] {
            run(&repo, &["checkout", "-q", "-b", branch]).await;
            stage(&dir, &repo, &format!("{branch}.txt")).await;
            assert!(!commit(false).await.unwrap().unconfirmed, "{branch}");
        }
        run(&repo, &["checkout", "-q", "main"]).await;
        run(&repo, &["config", "core.abbrev", "no"]).await;
        stage(&dir, &repo, "main.txt").await;
        assert!(!commit(false).await.unwrap().unconfirmed, "full ids");
        run(&repo, &["merge", "-q", "--no-commit", "--no-ff", "side"]).await;
        assert!(!commit(false).await.unwrap().unconfirmed, "a merge");
        assert_eq!(commit_parents(&repo, "HEAD").await.unwrap().len(), 2);
        assert!(!commit(true).await.unwrap().unconfirmed, "an amend");
        let pinned = amend_expecting(&repo, "D", Some(head(&repo).await)).await;
        assert!(!pinned.unwrap().unconfirmed, "a pinned amend");
    }

    #[test]
    fn printed_commit_reads_the_id_git_reports() {
        let full = "a942240f".repeat(5);
        let full_line = format!("[main {full}] mine");
        let mut wrong = Vec::new();
        for (report, id) in [
            ("[main 17e53e7] mine\n 1 file changed\n", Some("17e53e7")),
            ("[detached HEAD 876fe38] mine", Some("876fe38")),
            ("[main (root-commit) d119b7e] root", Some("d119b7e")),
            ("[a]b 7b5f37d] mine", Some("7b5f37d")),
            ("[a] c572] x] y", Some("c572")),
            ("[beef] c572] mine", Some("c572")),
            ("[main 17e53e7] [x 1234567] y", Some("17e53e7")),
            ("[main 17e53e7] fix a[1] and beef] z", Some("17e53e7")),
            ("[main 17e53e7] ", Some("17e53e7")),
            (full_line.as_str(), Some(full.as_str())),
            ("[main 17e] mine", None),
            ("[main topic] mine", None),
            ("[17e53e7] mine", None),
            ("main 17e53e7] mine", None),
            ("hint\n[main 17e53e7] mine", Some("17e53e7")),
            (
                "[agent 4A5B6C7D] signing\n[main 17e53e7] mine\n 1 file changed\n",
                Some("17e53e7"),
            ),
            (
                "[main 876fe38] signing\n[main 17e53e7] mine\n 1 file changed\n",
                Some("17e53e7"),
            ),
            (
                "[main 17e53e7] mine\n create mode 100644 [x 1234567] y\n [x 1234567] y\n",
                Some("17e53e7"),
            ),
            ("hint\n [x 1234567] y", None),
            ("", None),
        ] {
            let read = printed_commit(report);
            if read != id {
                wrong.push((report, read));
            }
        }
        assert_eq!(wrong, []);
    }

    /// A tag spelled like the branch's full name never answers for a branch that is gone.
    #[tokio::test]
    async fn a_tag_spelled_like_the_branch_never_stands_in_for_it() {
        let script = format!(
            "{SIBLING}\ngit update-ref refs/tags/refs/heads/main $(sibling twin)\ngit branch -m main renamed"
        );
        let (_dir, repo, result, _) =
            hooked_result("gd-spelled-tag-", false, "post-commit", &script).await;
        let made = result.unwrap();
        let tag = oid_of(&repo, "refs/tags/refs/heads/main").await;
        assert_eq!(oid_of(&repo, "refs/heads/main").await, tag, "fixture");
        assert_eq!(made.hash, oid_of(&repo, "refs/heads/renamed").await);
        assert_eq!(head_subject(&repo).await, "C");
        assert!(!made.unconfirmed);
    }

    async fn oid_of(repo: &str, name: &str) -> String {
        run(repo, &["rev-parse", name]).await.trim().to_string()
    }

    fn assert_not_kept(result: AppResult<String>, want: &str) {
        match result {
            Err(AppError::Git { code: 1, stderr }) => assert_eq!(stderr, want),
            other => panic!("expected {want:?}, got {other:?}"),
        }
    }

    const NOT_ON_MAIN: &str = "The commit didn't stay on main: a hook or another Git command moved or undid it. Look for it in the reflog if you need it.";

    #[tokio::test]
    async fn a_commit_a_hook_took_back_is_an_error() {
        for (script, back) in [
            ("git reset -q --hard HEAD~1", 0),
            ("git reset -q --soft HEAD~1", 0),
            ("git reset -q --hard HEAD~2", 1),
        ] {
            let (_dir, repo, result, start) =
                hooked_commit("gd-taken-back-", false, "post-commit", script).await;
            assert_not_kept(result, NOT_ON_MAIN);
            assert_eq!(
                head(&repo).await,
                oid_of(&repo, &format!("{start}~{back}")).await
            );
        }
    }

    #[tokio::test]
    async fn a_detached_commit_a_hook_took_back_is_an_error() {
        let script = "git reset -q --hard HEAD~1";
        let (_dir, repo, result, start) =
            hooked_commit("gd-taken-back-", true, "post-commit", script).await;
        assert_not_kept(
            result,
            "The commit didn't stay in place: a hook or another Git command moved or undid it. Look for it in the reflog if you need it.",
        );
        assert_eq!(head(&repo).await, start);
    }

    /// A hook that leaves HEAD on another branch hides neither the commit nor its loss.
    #[tokio::test]
    async fn a_commit_is_read_from_the_branch_it_was_made_on() {
        let away = "git checkout -q other";
        let (_dir, repo, result, start) =
            hooked_commit("gd-switched-", false, "post-commit", away).await;
        let made = oid_of(&repo, "refs/heads/main").await;
        assert_eq!(
            head(&repo).await,
            start,
            "fixture: HEAD is on the other tip"
        );
        assert_ne!(made, start);
        assert_eq!(result.unwrap(), made);

        let lost = "git reset -q --hard HEAD~1\ngit checkout -q other";
        let (_dir, _repo, result, _) =
            hooked_commit("gd-switched-", false, "post-commit", lost).await;
        assert_not_kept(result, NOT_ON_MAIN);
    }

    /// A hook takes the commit back and checks out a branch whose own commit, there before, is
    /// a child of the same one: it isn't the new commit. In UTF-16 the report's id can't be
    /// read, and an unread one proves no loss, so HEAD answers, unconfirmed.
    #[tokio::test]
    async fn an_older_commit_is_not_taken_for_the_new_one() {
        for (encoding, read) in [("UTF-8", true), ("UTF-16", false)] {
            let (dir, repo) = amend_fixture("gd-older-", &["-b", "main"]).await;
            let start = raw_commit(&dir, &repo, "b.txt", "B").await;
            run(&repo, &["checkout", "-q", "-b", "other"]).await;
            let older = raw_commit(&dir, &repo, "d.txt", "D").await;
            run(&repo, &["checkout", "-q", "main"]).await;
            run(&repo, &["config", "i18n.logOutputEncoding", encoding]).await;
            write_hook(
                &dir,
                "post-commit",
                "set -e\ngit reset -q --hard HEAD~1\ngit checkout -q other",
            );
            stage(&dir, &repo, "c.txt").await;
            let state = AppState::default();
            let result = git_commit_core(&state, repo.clone(), "C".to_string(), None, false).await;
            assert_eq!(oid_of(&repo, "refs/heads/main").await, start);
            assert_eq!(oid_of(&repo, "refs/heads/other").await, older);
            let on = run(&repo, &["branch", "--show-current"]).await;
            assert_eq!(on.trim(), "other");
            if read {
                assert_not_kept(result.map(|made| made.hash), NOT_ON_MAIN);
            } else {
                let made = result.unwrap();
                assert_eq!((made.hash, made.unconfirmed), (older, true));
            }
        }
    }

    /// The branch a `pre-commit` hook switches to is the one git commits onto.
    #[tokio::test]
    async fn a_commit_a_hook_moved_to_a_new_branch_is_kept() {
        let script = "git switch -q -c side";
        let (_dir, repo, result, start) =
            hooked_result("gd-moved-", false, "pre-commit", script).await;
        let made = oid_of(&repo, "refs/heads/side").await;
        assert_ne!(made, start);
        assert_eq!(oid_of(&repo, "refs/heads/main").await, start);
        let result = result.unwrap();
        assert_eq!((result.hash, result.unconfirmed), (made, false));
    }

    /// A renamed or deleted branch can't be read, so HEAD answers when it has the commit.
    #[tokio::test]
    async fn a_commit_on_a_branch_a_hook_renamed_or_deleted_reads_head() {
        for (script, now_on) in [
            ("git branch -m main renamed", "refs/heads/renamed"),
            (
                "git switch -q other\ngit merge -q --ff-only main\ngit branch -q -D main",
                "refs/heads/other",
            ),
        ] {
            let (_dir, repo, result, start) =
                hooked_commit("gd-renamed-", false, "post-commit", script).await;
            assert!(ref_oid(&repo, "refs/heads/main").await.unwrap().is_none());
            let made = oid_of(&repo, now_on).await;
            assert_ne!(made, start);
            assert_eq!(result.unwrap(), made);
        }
    }

    /// HEAD without the commit is no answer for it, also while a renamed branch still has it:
    /// the error names the branch it was made on.
    #[tokio::test]
    async fn a_commit_lost_with_its_branch_is_an_error() {
        for script in [
            "git branch -m main renamed\ngit checkout -q other",
            "git branch -m main renamed\ngit reset -q --hard HEAD~1",
            "git switch -q other\ngit branch -q -D main",
        ] {
            let (_dir, repo, result, start) =
                hooked_commit("gd-lost-branch-", false, "post-commit", script).await;
            assert!(ref_oid(&repo, "refs/heads/main").await.unwrap().is_none());
            assert_eq!(head(&repo).await, start);
            assert_not_kept(result, NOT_ON_MAIN);
        }
    }

    /// A branch whose name isn't UTF-8 is judged through HEAD, never through the branch that
    /// really has the name it decodes to.
    #[cfg(all(unix, not(target_os = "macos")))]
    #[tokio::test]
    async fn a_commit_on_a_branch_it_cant_spell_reads_head() {
        use crate::git::runner::TestGitEnv;
        use std::os::unix::ffi::OsStrExt;
        let (dir, repo) = amend_fixture("gd-undecodable-", &["-b", "main"]).await;
        let start = raw_commit(&dir, &repo, "a.txt", "A").await;
        // A commit of its own on top of the old tip, which would pass for the new one.
        let twin = ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "twin"];
        let twin = run(&repo, &twin).await.trim().to_string();
        run(&repo, &["branch", "odd-\u{FFFD}", &twin]).await;
        let switched = std::process::Command::new("git")
            .test_git_env()
            .current_dir(dir.path())
            .args(["checkout", "-q", "-b"])
            .arg(std::ffi::OsStr::from_bytes(b"odd-\xff"))
            .status();
        assert!(switched.unwrap().success());
        stage(&dir, &repo, "b.txt").await;
        let state = AppState::default();
        let commit = || git_commit_core(&state, repo.clone(), "B".to_string(), None, false);
        let made = commit().await.unwrap().hash;
        assert_eq!(made, head(&repo).await);
        assert_eq!(oid_of(&repo, "refs/heads/odd-\u{FFFD}").await, twin);
        assert_ne!(made, start);

        write_hook(&dir, "post-commit", "git reset -q --hard HEAD~1");
        stage(&dir, &repo, "c.txt").await;
        assert_not_kept(
            commit().await.map(|made| made.hash),
            &NOT_ON_MAIN.replace("on main:", "on odd-\u{FFFD}:"),
        );
    }

    /// Config values that `git log` refuses and `git commit` doesn't, set by the hook so only
    /// the read after it meets them: a kept commit stays kept, a lost one is still seen.
    #[tokio::test]
    async fn a_commit_is_judged_under_config_that_git_log_refuses() {
        for setting in [
            "format.pretty missing-alias",
            "log.date bogus",
            "log.diffMerges bogus",
            "log.follow maybe",
        ] {
            let keeps = format!("git config {setting}");
            let (_dir, repo, result, start) =
                hooked_commit("gd-log-config-", true, "post-commit", &keeps).await;
            let log = run_git_raw(Some(&repo), &["log", "-1"], TEST_GIT_HANG_GUARD).await;
            assert_eq!(log.unwrap().code, 128, "fixture: log refuses {setting}");
            let made = head(&repo).await;
            assert_ne!(made, start);
            assert_eq!(result.unwrap(), made, "{setting}");

            let loses = format!("git reset -q --hard HEAD~1\n{keeps}");
            let (_dir, _repo, result, _) =
                hooked_commit("gd-log-config-", false, "post-commit", &loses).await;
            assert_not_kept(result, NOT_ON_MAIN);
        }
    }

    #[tokio::test]
    async fn a_hook_that_rewrites_or_adds_a_commit_answers_with_the_branchs_tip() {
        for (step, subject) in [
            ("--amend -m amended", "amended"),
            ("--allow-empty -m added", "added"),
        ] {
            let script = format!("[ -e .git/ran ] && exit 0\n: > .git/ran\ngit commit -q {step}");
            let (_dir, repo, result, _) =
                hooked_commit("gd-hook-commits-", false, "post-commit", &script).await;
            assert_eq!(head_subject(&repo).await, subject);
            assert_eq!(result.unwrap(), head(&repo).await);
        }
    }

    /// A first commit and a merge's conclusion answer with HEAD, and once an ordinary commit
    /// ran, its id takes one git process.
    #[tokio::test]
    async fn an_untouched_commit_is_read_once() {
        let (dir, repo) = amend_fixture("gd-kept-", &["-b", "main"]).await;
        stage(&dir, &repo, "first.txt").await;
        commit_flagged(&repo, "first", None, false, CommitFlags::default())
            .await
            .unwrap();
        run(&repo, &["checkout", "-q", "-b", "side"]).await;
        raw_commit(&dir, &repo, "side.txt", "side").await;
        run(&repo, &["checkout", "-q", "main"]).await;
        stage(&dir, &repo, "second.txt").await;

        let spawned = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = spawned.clone();
        let log = std::sync::Arc::new(move |args: &[&str]| {
            log.lock().unwrap().push(args.join(" "));
        });
        let state = AppState::default();
        let commit = git_commit_core(&state, repo.clone(), "second".to_string(), None, false);
        let made = crate::git::runner::GIT_SPAWN_LOG.scope(log, commit).await;
        assert_eq!(made.unwrap().hash, head(&repo).await);
        let spawned = spawned.lock().unwrap().clone();
        let ran = spawned.iter().position(|a| a.starts_with("commit "));
        assert_eq!(
            spawned[ran.expect("the commit ran") + 1..],
            [branch_tip_args("refs/heads/main").join(" ")]
        );

        run(&repo, &["merge", "-q", "--no-commit", "--no-ff", "side"]).await;
        let message = commit_flagged(&repo, "merged", None, false, CommitFlags::default()).await;
        assert_eq!(message.unwrap(), "merged");
        let parents = commit_parents(&repo, "HEAD").await.unwrap();
        assert_eq!(parents.len(), 2, "a merge commit");
    }

    /// The commit ended the pick whatever the hook did next, so its record closes.
    #[tokio::test]
    async fn a_pick_whose_commit_a_hook_took_back_still_closes_its_record() {
        let (dir, repo) = amend_fixture("gd-pick-taken-back-", &["-b", "main"]).await;
        raw_commit(&dir, &repo, "a.txt", "base").await;
        run(&repo, &["checkout", "-q", "-b", "feature"]).await;
        let picked = [raw_commit(&dir, &repo, "a.txt", "feature").await];
        run(&repo, &["checkout", "-q", "main"]).await;
        let start = raw_commit(&dir, &repo, "a.txt", "main").await;
        let state = AppState::default();
        let pick = crate::git::ops::cherry_pick_onto(&state, &repo, &picked, "main", None);
        assert!(pick.await.is_err(), "fixture: the pick conflicts");
        let status = || async {
            let entries = crate::oplog::git_oplog_list(repo.clone()).await.unwrap();
            let pick = entries.into_iter().find(|e| e.op == "cherry_pick_onto");
            pick.expect("the pick is journaled").status
        };
        assert_eq!(status().await, "paused");
        write_hook(&dir, "post-commit", "git reset -q --hard HEAD~1");
        stage(&dir, &repo, "a.txt").await;
        let result = git_commit_core(&state, repo.clone(), "C".to_string(), None, false).await;
        assert_not_kept(result.map(|made| made.hash), NOT_ON_MAIN);
        assert_eq!(head(&repo).await, start);
        assert_eq!(status().await, "done");
    }

    /// The reported hash is the branch's tip after the hooks ran, so a `post-commit` hook's own
    /// commit is what a caller pins next.
    #[tokio::test]
    async fn the_hash_is_head_after_a_post_commit_hook_commits() {
        let (dir, repo) = amend_fixture("gd-post-commit-", &[]).await;
        raw_commit(&dir, &repo, "a.txt", "A").await;
        write_hook(
            &dir,
            "post-commit",
            "[ -e .git/ran ] && exit 0\n: > .git/ran\ngit commit -q --allow-empty -m hook",
        );
        stage(&dir, &repo, "b.txt").await;
        let message = commit_flagged(&repo, "B", None, false, CommitFlags::default())
            .await
            .unwrap();
        assert_eq!(message, "hook");
    }
}
