//! What the first watch sets going, and repositories that moved.

use super::*;
use crate::git::container_worktree::recorded_repository;
use crate::git::worktree::{normalize_wt_path, repair_worktrees};
use crate::live::checkpoint;
use crate::live::contract::{Phase, Workspace, WorkspaceMode};
use crate::live::import::{ImportFailure, ImportProblem};

/// How many sessions pick up their last turn at the same time.
const CONTINUED_AT_ONCE: usize = 3;
const CONTINUED_WITHIN_MS: i64 = 24 * 60 * 60 * 1000;

/// An older app may still have been writing a session; this much later it is done.
const LOOK_FOR_LATE_ONES: Duration = Duration::from_secs(60);

impl<O: Outside> Manager<O> {
    // ------------------------------------------------------------------ continuing

    /// The sessions whose last turn the end of the app cut off, the newest first. One that came
    /// with the import is never among them: its turns have an end.
    pub(super) fn cut_off(&self) -> Vec<(i64, String)> {
        let all = self.list().standings().into_iter();
        let mut cut_off: Vec<(i64, String)> = all
            .filter_map(|one| Some((one.cut_off?, one.summary.id)))
            .collect();
        cut_off.sort_unstable_by(|a, b| b.cmp(a));
        cut_off
    }

    pub(super) async fn go_on_with(self, cut_off: Vec<(i64, String)>) {
        let mut going: Vec<String> = Vec::new();
        for (at, id) in cut_off {
            let is_ended = self
                .list()
                .until(|list| {
                    // One that waits for the user may do so for hours.
                    let works = |id: &String| {
                        let phase = list.standing(id).map(|row| row.summary.phase);
                        phase.is_some_and(|now| !matches!(now, Phase::Idle | Phase::Waiting))
                    };
                    going.retain(works);
                    let ended = list.is_closed();
                    (ended || going.len() < CONTINUED_AT_ONCE).then_some(ended)
                })
                .await;
            // This one may have waited long for its turn. Those after it were cut off earlier.
            let is_old = at < self.host().now_ms() - CONTINUED_WITHIN_MS;
            if is_ended || is_old || !self.host().continues_after_restart().await {
                return;
            }
            // Asked before each: hiding AI also stops those that still wait.
            if self.host().shows_ai().await.is_err() {
                return;
            }
            let Some(turns) = self.list().standing(&id).map(|row| row.turns) else {
                continue;
            };
            // Refused when the user was faster, or another window.
            if self.go_on(&id).await.is_err() {
                continue;
            }
            self.list()
                .until(|list| {
                    let row = list.standing(&id);
                    let began = row.is_none_or(|row| row.turns > turns);
                    (began || list.is_closed()).then_some(())
                })
                .await;
            going.push(id);
        }
    }

    // ------------------------------------------------------------------ old sessions

    /// Brings the sessions of older versions over. The list never waits for it: each one
    /// arrives like a new session.
    pub(super) async fn bring_over(self) {
        if !self.host().imports() {
            return;
        }
        self.list().importing(None);
        let mut looked_late = false;
        let mut others = false;
        loop {
            let report = self.import_once().await;
            if report.stopped == Some(ImportFailure::Busy) {
                // Another window does it. It has waited for that one's end already.
                others = true;
                continue;
            }
            if others {
                // What that window brought over never passes through `arrived`.
                let _ = self.scan().await;
            }
            // They hold no text of a record.
            for ImportProblem { store, id, why } in &report.problems {
                eprintln!("gitdesktop: importing older agent sessions: {store:?} {id:?} {why:?}");
            }
            self.list().importing(Some(&report));
            if report.later == 0 || looked_late {
                return;
            }
            looked_late = true;
            self.host().pause(LOOK_FOR_LATE_ONES).await;
        }
    }

    async fn import_once(&self) -> ImportReport {
        let (today, arrived) = (self.clone(), self.clone());
        let today = Box::new(move |path: &str| today.moved_to(path));
        let arrived = Box::new(move |session| arrived.arrived(session));
        self.host().import(today, arrived).await
    }

    /// On a thread that may block.
    fn arrived(&self, session: LoadedSession) {
        let id = session.record.id.clone();
        let dir = self.dir(&id);
        let mut session = self.pointed(&id, session);
        loop {
            // Before the row, whose changes git counts in the folder. The session says itself
            // when this doesn't help.
            let _ = tokio::runtime::Handle::current().block_on(self.link(&session.record));
            let path = session.record.repo_path.clone();
            let standing = Standing::on_disk(session.clone(), false);
            let length = SessionLog::length(&dir);
            self.list().found(&id, &dir, standing, length);
            // It may have moved between the two, when `relocate` couldn't see the row yet.
            session = self.pointed(&id, session);
            if session.record.repo_path == path {
                return;
            }
        }
    }

    /// The session with its repository's path of today, as far as its log takes it. Whoever has
    /// opened it meanwhile writes that there.
    fn pointed(&self, id: &str, session: LoadedSession) -> LoadedSession {
        let to = self.found_at(&session.record);
        if to == session.record.repo_path {
            return session;
        }
        let patch = repointed(&session.record.workspace, &to);
        let dir = self.dir(id);
        let runtime = tokio::runtime::Handle::current();
        let logged = match runtime.block_on(DriverLock::acquire(&dir)) {
            Ok(Some(lock)) => SessionLog::open(&dir, lock)
                .and_then(|mut log| log.append(&SessionEvent::SessionPatched { patch }))
                .map(|_| ()),
            Ok(None) => runtime.block_on(self.repoint(id, patch)),
            Err(e) => Err(e),
        };
        let read = logged.and_then(|()| load(&dir));
        read.ok().flatten().unwrap_or(session)
    }

    // ------------------------------------------------------------------ moved repositories

    fn moved_to(&self, path: &str) -> String {
        let moved = lock(&self.0.moved);
        let last = |path: String, (from, to): &(String, String)| match same_path(&path, from) {
            true => to.clone(),
            false => path,
        };
        moved.iter().fold(path.to_string(), last)
    }

    /// Where the repository of an imported session is today. For one that moved before this
    /// process began, its worktree may know.
    pub(super) fn found_at(&self, record: &SessionRecord) -> String {
        let path = self.moved_to(&record.repo_path);
        if Path::new(&path).is_dir() || record.workspace.mode != WorkspaceMode::Worktree {
            return path;
        }
        let worktree = Path::new(&record.workspace.path);
        let named = match record.isolation {
            Isolation::Host => repository_of(worktree),
            // The agent can have written that file.
            _ => recorded_repository(worktree).filter(|path| Path::new(path).is_dir()),
        };
        named.unwrap_or(path)
    }

    /// Points every session of the repository `from` at `to`, and returns the ids of those
    /// another window holds. It never waits for the import: what comes over later is pointed
    /// there as it comes.
    pub(crate) async fn relocate(&self, from: &str, to: &str) -> AppResult<Vec<String>> {
        lock(&self.0.moved).push((from.to_string(), to.to_string()));
        self.move_schedules(from, to).await;
        self.load().await?;
        let mut all = self.list().standings();
        all.retain(|one| same_path(&one.summary.repo_path, from));
        let has_worktree = |one: &Standing| {
            let workspace = &one.summary.workspace;
            workspace.mode == WorkspaceMode::Worktree && Path::new(&workspace.path).is_dir()
        };
        if all.iter().any(has_worktree) && Path::new(to).is_dir() {
            self.repair(to).await;
        }
        let mut left = Vec::new();
        for Standing { summary, .. } in all {
            let id = summary.id.clone();
            let patch = repointed(&summary.workspace, to);
            if self.repoint(&id, patch).await.is_err() {
                left.push(id);
            }
        }
        Ok(left)
    }

    async fn repoint(&self, id: &str, patch: SessionPatch) -> AppResult<()> {
        match self.actor_or_seat(id).await? {
            Holder::Actor(handle) => handle.patch(patch).await,
            Holder::Seat(_seat) => {
                let change = |_: &LoadedSession| Ok((patched(patch), ()));
                self.change_unheld(id, change).await
            }
        }
    }

    /// Links the worktrees of the repository at `repo_path` to where it is now.
    pub(super) async fn repair(&self, repo_path: &str) {
        if let Err(e) = repair_worktrees(self.host().state(), repo_path).await {
            eprintln!("gitdesktop: the worktrees of a moved repository couldn't be repaired: {e}");
        }
    }

    /// Makes git work again in a session's worktree whose repository has moved, or says that it
    /// can't.
    pub(super) async fn link(&self, record: &SessionRecord) -> AppResult<()> {
        let folder = Path::new(&record.workspace.path);
        if record.workspace.mode != WorkspaceMode::Worktree || !checkpoint::is_unlinked(folder) {
            return Ok(());
        }
        if Path::new(&record.repo_path).is_dir() {
            self.repair(&record.repo_path).await;
        }
        match checkpoint::is_unlinked(folder) {
            true => Err(checkpoint::not_linked()),
            false => Ok(()),
        }
    }
}

fn repointed(workspace: &Workspace, to: &str) -> SessionPatch {
    let is_checkout = workspace.mode == WorkspaceMode::Checkout;
    SessionPatch {
        repo_path: Some(to.to_string()),
        workspace: is_checkout.then(|| Workspace {
            path: to.to_string(),
            ..workspace.clone()
        }),
        ..SessionPatch::default()
    }
}

/// Two spellings of one folder. Windows ignores letter case, and the two slashes are one there.
pub(super) fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        let plain = |path| normalize_wt_path(path).trim_end_matches('/').to_string();
        return plain(a) == plain(b);
    }
    a.trim_end_matches('/') == b.trim_end_matches('/')
}

/// The repository a linked worktree names in its `.git` file, when that is still there.
fn repository_of(worktree: &Path) -> Option<String> {
    let named = std::fs::read_to_string(worktree.join(".git")).ok()?;
    let git_dir = PathBuf::from(named.trim().strip_prefix("gitdir:")?.trim());
    // `<repository>/.git/worktrees/<name>`
    let common = git_dir.parent()?.parent()?;
    let is_plain = common.file_name().is_some_and(|name| name == ".git") && common.is_dir();
    let repository = is_plain.then(|| common.parent())??;
    // Git writes `/` everywhere; the app keeps the system's own.
    let path: PathBuf = repository.components().collect();
    Some(path.to_string_lossy().into_owned())
}
