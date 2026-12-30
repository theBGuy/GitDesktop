//! Keeps a git call that writes a working tree from emptying the folder behind a junction.
//!
//! Where git for Windows puts a file at a place that holds a junction, or at a folder that holds
//! one, it first deletes everything the junction leads to; where the junction stands in the place
//! of a folder, it writes and deletes through it (measured, 2.51.1 and 2.56.0). So each route asks
//! here first, with what its git call will write: [`refuse`] stops the route and names the link,
//! [`take_out`] deletes only the link, for a route whose user wants the changes gone. The caller
//! holds the working-tree lock from the look until git has ended; only the checkout through gh
//! holds none. Symbolic links are safe, and so is every link on macOS and Linux: nothing is looked
//! at there.
//!
//! A junction that git tracks files through, both in HEAD and in the tree that the call moves to,
//! is no obstacle: git works in it as in a folder. For a call that never reads HEAD the index is
//! both.
//!
//! Not covered:
//! - A junction made between the look and git's own write.
//! - Commits that a bare `git pull` brings in by its own transfer, and what `pull.ff` makes of it.
//!   Nor those that `git submodule update --remote` and gh bring in by a fetch of their own after
//!   the look.
//! - A stash of git's own by the `branch.<name>.mergeoptions` of a branch that a list only moves to
//!   first, or of a submodule's.
//! - Renames of whole folders that a merge follows, a file that both sides of it renamed and one
//!   edited, and a conflict in a renamed file that a sparse checkout leaves out.
//! - A conflict of a rebase in a file that a sparse checkout leaves out.
//! - What a `reset` line writes when a rebase that makes merges again goes on.
//! - A path that a pull request changed and then put back, when the branch that is checked out for
//!   its merge isn't open yet and the open one has that path as well.
//! - A checkout reached THROUGH a junction, the repository's own folder or a submodule's that is
//!   one: that is the user's checkout. Nor what lies inside a submodule that `submodule.recurse`
//!   makes git delete, or fills from an earlier clone.
//! - Names that aren't UTF-8.
//! - Agents and terminals, which run git themselves, and programs that hooks and filters start.

use std::future::Future;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use crate::error::{AppError, AppResult};
use crate::git::branches::branch_first_rev;
use crate::git::commit::marker_oid;
use crate::git::ignored_guard::upstream_commit;
use crate::git::junctions::TakenOut;
#[cfg(windows)]
use crate::git::ops::merge_never_forwards;
use crate::git::ops::{merge_options_autostash, resolve_git_admin_dir};
use crate::git::pull_guard::submodule_recurse;
use crate::git::runner::{
    run_git_raw, run_git_raw_input, GitOutput, DEFAULT_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::git::submodule::{refuse_update_over_links, SubmoduleUpdate};

#[cfg(not(windows))]
use elsewhere as platform;
#[cfg(windows)]
use on_windows as platform;

#[cfg(test)]
mod look_tests;
#[cfg(test)]
mod route_scan;
#[cfg(test)]
mod tests;

/// What the argv of a merge says of fast-forwarding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Ff {
    /// `--no-ff`.
    Never,
    /// `--ff`, `--ff-only` or `--squash`: git does it where it can, whatever is set.
    Can,
    /// Nothing, so the branch's merge options and `merge.ff` count.
    Unsaid,
}

/// What a git call is about to write into a checkout. A revision that doesn't resolve writes
/// nothing: git answers for it itself. `recurses`: the call follows the user's
/// `submodule.recurse`, as switch, checkout, reset, read-tree and restore do without
/// `--no-recurse-submodules`, and as a pull does in every mode. A merge or a rebase of its own
/// doesn't, nor do a pick and a stash (measured, 2.51.1 and 2.56.0).
#[derive(Clone, Copy, Debug)]
#[cfg_attr(
    not(windows),
    allow(dead_code, reason = "only the Windows half reads what a call writes")
)]
pub(crate) enum Writes<'a> {
    /// From HEAD to a commit: a switch, a checkout, a fast-forward.
    Move { to: &'a str, recurses: bool },
    /// A merge of `from` into HEAD. One that git refuses resets the whole checkout to HEAD first
    /// (measured, 2.51.1 and 2.56.0). Behind a `Move` in the same list it only fast-forwards.
    Merge {
        from: &'a str,
        ff: Ff,
        recurses: bool,
    },
    /// The files as `to` has them, whatever is there now. `only`: pathspecs, empty = all.
    Reset {
        to: &'a str,
        only: &'a [String],
        recurses: bool,
    },
    /// `--abort` of a merge, a cherry-pick or a revert.
    Undo,
    /// Cherry-picks, or reverts, of `commits` onto HEAD.
    Picks {
        commits: &'a [String],
        is_revert: bool,
        mainline: Option<u32>,
    },
    /// The commits of `upstream..HEAD` onto `onto`.
    Rebase {
        onto: &'a str,
        upstream: &'a str,
        recurses: bool,
    },
    /// A pop or an apply of the stash commit `entry`.
    Stash { entry: &'a str },
    /// These paths as files, whatever a commit says: one side of a conflict.
    Files(&'a [String]),
    /// These paths as the index has them.
    Indexed { paths: &'a [String], recurses: bool },
    /// The files that git doesn't track, which `stash push --include-untracked` with a pathspec
    /// deletes one by one, through a link too. Without a pathspec it deletes only the link
    /// (measured, 2.51.1 and 2.56.0).
    Untracked {
        /// Pathspecs, empty = all.
        only: &'a [String],
        /// Exclusions that count beside them.
        except: &'a [String],
    },
}

impl Writes<'_> {
    /// A stash of everything, which leaves the files as HEAD has them.
    pub(crate) const STASH_PUSH: Self = Writes::Reset {
        to: "HEAD",
        only: &[],
        recurses: false,
    };
}

/// Runs git in one checkout. Gives its answer whatever the exit code, as the raw runners do.
#[cfg_attr(
    not(windows),
    allow(dead_code, reason = "only the Windows half runs git")
)]
pub(crate) trait Git: Sync {
    fn run(
        &self,
        args: &[&str],
        input: Option<&str>,
    ) -> impl Future<Output = AppResult<GitOutput>> + Send;
}

/// The app's own runner, in the folder named.
#[cfg_attr(
    not(windows),
    allow(dead_code, reason = "only the Windows half runs git")
)]
struct InFolder<'a>(&'a str);

impl Git for InFolder<'_> {
    async fn run(&self, args: &[&str], input: Option<&str>) -> AppResult<GitOutput> {
        run_git_raw_input(Some(self.0), args, input, WORKTREE_OP_TIMEOUT).await
    }
}

/// How a message names a link.
#[derive(Clone, Copy)]
enum Named {
    /// From the top folder and with forward slashes, as git and the Changes list do.
    InCheckout,
    /// By its full Windows path.
    InFull,
}

/// Err = a junction is in the way, or the look had no answer, and nothing was changed. `op` leads
/// the sentence: "Switch", "Rebase". `dir` is a folder of the checkout, and the paths in `writes`
/// are from its top one. Over a folder that is no checkout to git the look steps aside.
pub(crate) async fn refuse(dir: &str, op: &str, writes: &[Writes<'_>]) -> AppResult<()> {
    Box::pin(async {
        let Some(top) = platform::top_of(dir, op).await? else {
            return Ok(());
        };
        platform::refuse(&InFolder(&top), &top, op, writes, Named::InCheckout).await
    })
    .await
}

/// [`refuse`] for a stash of everything but `except`, which git needs a pathspec for.
pub(crate) async fn refuse_stashing_except(dir: &str, except: &[String]) -> AppResult<()> {
    let untracked = Writes::Untracked { only: &[], except };
    refuse(dir, "Stash", &[untracked]).await
}

/// [`refuse`] for a checkout that isn't the open one: the message has the link's full path.
pub(crate) async fn refuse_elsewhere(dir: &str, op: &str, writes: &[Writes<'_>]) -> AppResult<()> {
    Box::pin(async {
        let Some(top) = platform::top_of(dir, op).await? else {
            return Ok(());
        };
        platform::refuse(&InFolder(&top), &top, op, writes, Named::InFull).await
    })
    .await
}

/// [`refuse_elsewhere`] for a caller whose git runs need a runner of their own, in the top folder
/// `top`.
pub(crate) async fn refuse_with(
    git: &impl Git,
    top: &str,
    op: &str,
    writes: &[Writes<'_>],
) -> AppResult<()> {
    Box::pin(platform::refuse(git, top, op, writes, Named::InFull)).await
}

/// Deletes the junctions in the way, and nothing that they lead to. Git then finds nothing at
/// their places. Err = nothing was changed.
pub(crate) async fn take_out(dir: &str, op: &str, writes: &[Writes<'_>]) -> AppResult<TakenOut> {
    Box::pin(async {
        let Some(top) = platform::top_of(dir, op).await? else {
            return platform::none_out();
        };
        platform::take_out(&InFolder(&top), &top, op, writes).await
    })
    .await
}

/// [`take_out`] for a caller whose git runs need a runner of their own, in the top folder `top`.
pub(crate) async fn take_out_with(
    git: &impl Git,
    top: &str,
    op: &str,
    writes: &[Writes<'_>],
) -> AppResult<TakenOut> {
    Box::pin(platform::take_out(git, top, op, writes)).await
}

/// The refusal over a junction that leads out of `folder`, a submodule's that git may fill, with no
/// commit to say what it writes there. None = there is no such junction: one that leads to a folder
/// inside is passed.
pub(crate) async fn refusal_to_fill(op: &str, folder: &Path) -> AppResult<Option<AppError>> {
    platform::refusal_to_fill(op, folder).await
}

/// The refusal for a look that gave no answer, for a caller that reads what git will write itself.
/// An error that isn't about that reading, as of a git that isn't there, stays as it is.
pub(crate) fn unanswered(op: &str, e: AppError) -> AppError {
    platform::unanswered(op, e)
}

/// What every [`unanswered`] refusal says behind its `op`.
const NO_ANSWER: &str = " stopped: couldn't check for links that Git would write through, so \
                         nothing was changed. Try again in a moment.\n";

/// Whether `e` is a refusal for a look without an answer, not one over a junction.
pub(crate) fn is_unanswered(e: &AppError) -> bool {
    matches!(e, AppError::Command(said) if said.contains(NO_ANSWER))
}

/// For a route that failed with its links out: makes them again, and gives its error with what
/// to say of each one that couldn't be.
pub(crate) async fn put_back_into(taken: TakenOut, err: AppError) -> AppError {
    adding(err, &taken.put_back().await)
}

/// `err` with each of `sentences` on a line below its own words, which stay the first. A kind
/// that carries no text of its own becomes a `Command`.
pub(crate) fn adding(err: AppError, sentences: &[String]) -> AppError {
    if sentences.is_empty() {
        return err;
    }
    let with = |said: String| [&[said], sentences].concat().join("\n");
    match err {
        AppError::Git { code, .. } => AppError::Git {
            code,
            stderr: with(err.to_string()),
        },
        AppError::InvalidArgument(said) => AppError::InvalidArgument(with(said)),
        AppError::Io(e) => AppError::Io(std::io::Error::new(e.kind(), with(e.to_string()))),
        err => AppError::Command(with(err.to_string())),
    }
}

/// The settings by which git stashes the changes itself, before the call and without being told to.
#[derive(Clone, Copy, Debug)]
pub(crate) enum OwnStash {
    Rebase,
    Merge,
    PullRebase,
    PullMerge,
}

/// [`refuse`] for a merge or a rebase that git may put a stash of its own around.
pub(crate) async fn refuse_stashing(
    dir: &str,
    op: &str,
    writes: &[Writes<'_>],
    own: OwnStash,
) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    Box::pin(async {
        match own.around(dir, writes).await {
            Ok(writes) => refuse(dir, op, &writes).await,
            Err(e) => platform::gave_up(&InFolder(dir), op, e).await,
        }
    })
    .await
}

/// [`refuse_stashing`] for a checkout that isn't the open one, as [`refuse_elsewhere`].
pub(crate) async fn refuse_stashing_elsewhere(
    dir: &str,
    op: &str,
    writes: &[Writes<'_>],
    own: OwnStash,
) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    Box::pin(async {
        match own.around(dir, writes).await {
            Ok(writes) => refuse_elsewhere(dir, op, &writes).await,
            Err(e) => platform::gave_up(&InFolder(dir), op, e).await,
        }
    })
    .await
}

/// [`refuse`] for a bare `git pull`: of each commit in `fetched`, which the caller's own fetch
/// marked for merge, and of the upstream as it stands. `mode` is the pull's, `stashing`: the caller
/// stashes the changes first. With `submodule.recurse` on, of the update of all submodules that
/// ends the pull, too. Without an upstream git has its own words. What the pull's own transfer
/// brings isn't looked at.
pub(crate) async fn refuse_bare_pull(
    dir: &str,
    mode: &str,
    fetched: &[String],
    stashing: bool,
) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    Box::pin(async {
        let upstream = upstream_commit(dir).await?;
        let is_rebase = mode == "rebase";
        let mut writes: Vec<_> = match (&upstream, is_rebase) {
            (Some(onto), true) => vec![Writes::Rebase {
                onto,
                upstream: onto,
                recurses: true,
            }],
            (_, true) => Vec::new(),
            (_, false) => {
                let mut tips: Vec<&String> = fetched.iter().chain(&upstream).collect();
                tips.sort_unstable();
                tips.dedup();
                let ff = match mode {
                    "merge" => Ff::Unsaid,
                    _ => Ff::Can,
                };
                let merge = |from| Writes::Merge {
                    from,
                    ff,
                    recurses: true,
                };
                tips.into_iter().map(String::as_str).map(merge).collect()
            }
        };
        if stashing {
            writes.insert(0, Writes::STASH_PUSH);
            refuse(dir, "Pull", &writes).await?;
        } else {
            let own = match is_rebase {
                true => OwnStash::PullRebase,
                false => OwnStash::PullMerge,
            };
            refuse_stashing(dir, "Pull", &writes, own).await?;
        }
        if !submodule_recurse(dir).await {
            return Ok(());
        }
        // Git then ends the pull by setting every submodule to its recorded commit, one that the
        // pull doesn't touch too, and with nothing to pull as well (measured, 2.51.1).
        let update = SubmoduleUpdate {
            spec: None,
            inits: false,
            is_remote: false,
            mode: Some(if is_rebase { "rebase" } else { "checkout" }),
        };
        let looked = refuse_update_over_links(dir, &update).await;
        looked.map_err(|refusal| {
            let lead = "Nothing was pulled, because a pull here also updates every submodule.";
            AppError::Command(format!("{lead}\n{refusal}"))
        })
    })
    .await
}

/// Where the junctions in a folder lead, however deep they are.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    not(windows),
    allow(dead_code, reason = "only Windows has junctions to tell apart")
)]
pub(crate) enum Junctions {
    /// There is none.
    None,
    /// To folders inside it, all of them, as pnpm makes them.
    Inside,
    /// At least one leads out.
    Out,
}

/// The junctions in `folder`, which a look is still to come for.
pub(crate) async fn junctions_in(op: &str, folder: &Path) -> AppResult<Junctions> {
    platform::junctions_in(op, folder).await
}

impl OwnStash {
    /// `writes`, behind the stash that git makes itself, if it makes one.
    async fn around<'w>(self, dir: &str, writes: &[Writes<'w>]) -> AppResult<Vec<Writes<'w>>> {
        let is_made = self.is_made(dir, writes).await?;
        let stash = is_made.then_some(Writes::STASH_PUSH);
        Ok(stash.into_iter().chain(writes.iter().copied()).collect())
    }

    /// A merge of a commit that is there already makes none; a rebase makes one even when there
    /// is nothing to do (measured, 2.51.1 and 2.56.0).
    async fn is_made(self, dir: &str, writes: &[Writes<'_>]) -> AppResult<bool> {
        if !self.is_on(dir).await? {
            return Ok(false);
        }
        if matches!(self, OwnStash::Rebase | OwnStash::PullRebase) {
            return Ok(true);
        }
        let mut at = "HEAD";
        for write in writes {
            match *write {
                Writes::Move { to, .. } => at = to,
                Writes::Merge { from, .. } => {
                    let asked = ["merge-base", "--is-ancestor", from, at];
                    let out = run_git_raw(Some(dir), &asked, DEFAULT_TIMEOUT).await?;
                    if out.code != 0 {
                        return Ok(true);
                    }
                }
                _ => {}
            }
        }
        Ok(false)
    }

    /// The first one that is set counts. Of `branch.<name>.mergeoptions` those of the branch count
    /// that is checked out now, not of one that a list only moves to first.
    async fn is_on(self, dir: &str) -> AppResult<bool> {
        const OF_THE_BRANCH: &str = "mergeoptions";
        let keys: &[&str] = match self {
            OwnStash::Rebase => &["rebase.autoStash"],
            OwnStash::Merge => &[OF_THE_BRANCH, "merge.autoStash"],
            OwnStash::PullRebase => &["pull.autoStash", "rebase.autoStash"],
            OwnStash::PullMerge => &["pull.autoStash", OF_THE_BRANCH, "merge.autoStash"],
        };
        for key in keys {
            if *key == OF_THE_BRANCH {
                match merge_options_autostash(dir).await? {
                    Some(is_on) => return Ok(is_on),
                    None => continue,
                }
            }
            let asked = ["config", "--type=bool", "--get", key];
            let out = run_git_raw(Some(dir), &asked, DEFAULT_TIMEOUT).await?;
            match out.code {
                0 => return Ok(out.stdout_lossy().trim() == "true"),
                1 => {}
                _ => {
                    out.exit_verdict()?;
                }
            }
        }
        Ok(false)
    }
}

/// [`refuse`] for a rebase that the caller stashes the changes for first. The caller reads both
/// names again after that stash: it can make `refs/stash`, which the short name `stash` means
/// from then on, and no longer a branch of that name.
pub(crate) async fn refuse_stashed_rebase(dir: &str, onto: &str, upstream: &str) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    Box::pin(async {
        let new_base = branch_first_rev(dir, onto).await;
        let old_base = match upstream == onto {
            true => new_base.clone(),
            false => branch_first_rev(dir, upstream).await,
        };
        let rebase = Writes::Rebase {
            onto: &new_base,
            upstream: &old_base,
            recurses: false,
        };
        refuse(dir, "Rebase", &[Writes::STASH_PUSH, rebase]).await
    })
    .await
}

/// [`refuse`] for a switch to `name`, a local branch or else, unless `no_guess`, the one that git
/// makes from a remote's branch of that name. `stashing`: the caller stashes the changes first.
pub(crate) async fn refuse_switch(
    dir: &str,
    op: &str,
    name: &str,
    no_guess: bool,
    stashing: bool,
) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    Box::pin(async {
        let targets = match switch_targets(dir, name, no_guess).await {
            Ok(targets) => targets,
            Err(e) => return platform::gave_up(&InFolder(dir), op, e).await,
        };
        let moves = targets.iter().map(|to| Writes::Move { to, recurses: true });
        let stash = stashing.then_some(Writes::STASH_PUSH);
        let writes: Vec<_> = stash.into_iter().chain(moves).collect();
        refuse(dir, op, &writes).await
    })
    .await
}

/// Where a switch to `name` can lead. With such a branch on two remotes git refuses or takes the
/// one that a setting names, so both count.
async fn switch_targets(dir: &str, name: &str, no_guess: bool) -> AppResult<Vec<String>> {
    // `@{-1}` is the branch before this one, and no ref of its own.
    if name.starts_with("@{") {
        return Ok(vec![name.to_string()]);
    }
    let local = format!("refs/heads/{name}");
    let tip = format!("{local}^{{commit}}");
    let asked = ["rev-parse", "--verify", "--quiet", &tip];
    let found = run_git_raw(Some(dir), &asked, DEFAULT_TIMEOUT).await?;
    if found.code == 0 || no_guess {
        return Ok(vec![local]);
    }
    let remotes = run_git_raw(Some(dir), &["remote"], DEFAULT_TIMEOUT).await?;
    let remotes = remotes.exit_verdict()?.stdout_lossy();
    let of_remote = |remote: &str| format!("refs/remotes/{remote}/{name}");
    Ok(remotes.lines().map(of_remote).collect())
}

/// What the user does with an operation that stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Paused {
    Continue,
    Abort,
}

/// [`refuse`] for the `--continue` or the `--abort` of `op`, a merge, rebase, cherry-pick or
/// revert that stopped, by git's own notes of what is still to come. `word` leads the sentence.
/// Without such an operation there is nothing to look for, and git says so itself. What a `reset`
/// line of a rebase that makes merges again writes isn't looked at.
pub(crate) async fn refuse_paused(dir: &str, word: &str, op: &str, what: Paused) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    Box::pin(async {
        let to_come = match ToCome::read(dir, op, what).await {
            Ok(to_come) => to_come,
            Err(e) => return platform::gave_up(&InFolder(dir), word, e).await,
        };
        match to_come.writes().as_slice() {
            [] => Ok(()),
            writes => refuse(dir, word, writes).await,
        }
    })
    .await
}

/// What git still writes for an operation that stopped, as commits.
#[derive(Default)]
struct ToCome {
    /// Where a rebase began, which its abort goes back to whatever is there.
    reset: Option<String>,
    undo: bool,
    /// Where a sequence of picks began.
    back: Option<String>,
    picks: Vec<String>,
    reverts: Vec<String>,
    /// Merges that a rebase makes again.
    merges: Vec<String>,
    mainline: Option<u32>,
    /// The stash that git made itself and brings back at the end.
    stash: Option<String>,
}

impl ToCome {
    async fn read(dir: &str, op: &str, what: Paused) -> AppResult<Self> {
        let Some(git_dir) = own_git_dir(dir)? else {
            return Ok(Self::default());
        };
        match op {
            "merge" => Self::of_merge(dir, &git_dir, what).await,
            "rebase" => Self::of_rebase(&git_dir, what),
            _ => Self::of_picks(dir, &git_dir, op, what).await,
        }
    }

    /// Every commit asks, so git runs only where its files leave it open. `MERGE_HEAD` is a file
    /// with either kind of ref storage. `MERGE_AUTOSTASH` is no file with a reftable, which every
    /// checkout's own git folder then holds (measured, 2.51.1), so there each commit pays one or
    /// two git calls.
    async fn of_merge(dir: &str, git_dir: &Path, what: Paused) -> AppResult<Self> {
        let is_merging = git_dir.join("MERGE_HEAD").try_exists()?;
        let can_have_stash = is_merging
            || git_dir.join("MERGE_AUTOSTASH").try_exists()?
            || git_dir.join("reftable").try_exists()?;
        if !can_have_stash {
            return Ok(Self::default());
        }
        Ok(Self {
            undo: is_merging && what == Paused::Abort,
            stash: marker_oid(dir, "MERGE_AUTOSTASH").await?,
            ..Self::default()
        })
    }

    async fn of_picks(dir: &str, git_dir: &Path, op: &str, what: Paused) -> AppResult<Self> {
        let sequence = git_dir.join("sequencer");
        let mut to_come = Self::default();
        if what == Paused::Abort {
            let marker = match op {
                "revert" => "REVERT_HEAD",
                _ => "CHERRY_PICK_HEAD",
            };
            to_come.back = note(&sequence.join("head"))?;
            to_come.undo = to_come.back.is_some() || marker_oid(dir, marker).await?.is_some();
            return Ok(to_come);
        }
        // The first line is the one that stopped: its changes are in the index already.
        let todo = note(&sequence.join("todo"))?.unwrap_or_default();
        if let Some((_, rest)) = todo.split_once('\n') {
            to_come.take_todo(rest);
            let options = note(&sequence.join("opts"))?.unwrap_or_default();
            to_come.mainline = mainline_of(&options)?;
        }
        Ok(to_come)
    }

    fn of_rebase(git_dir: &Path, what: Paused) -> AppResult<Self> {
        let (merging, applying) = (git_dir.join("rebase-merge"), git_dir.join("rebase-apply"));
        let is_merging = merging.try_exists()?;
        // Git's rebase leaves a stopped `git am` alone.
        if !is_merging && applying.join("applying").try_exists()? {
            return Ok(Self::default());
        }
        let notes = if is_merging { &merging } else { &applying };
        let mut to_come = Self {
            stash: note(&notes.join("autostash"))?,
            ..Self::default()
        };
        match what {
            Paused::Abort => to_come.reset = note(&notes.join("orig-head"))?,
            Paused::Continue if is_merging => {
                let todo = note(&notes.join("git-rebase-todo"))?;
                to_come.take_todo(&todo.unwrap_or_default());
            }
            Paused::Continue => to_come.picks = patches_after(notes)?,
        }
        Ok(to_come)
    }

    /// Adds the commits that the lines of `todo` name, in any of git's spellings. Any other line
    /// brings none: a letter can lead a comment too (`core.commentChar`), and over a line that git
    /// can't read it stops before it does anything (measured, 2.51.1 and 2.56.0).
    fn take_todo(&mut self, todo: &str) {
        for line in todo.lines() {
            let mut words = line.split_whitespace();
            let (commits, id) = match words.next().unwrap_or_default() {
                "pick" | "p" | "reword" | "r" | "edit" | "e" | "squash" | "s" => {
                    (&mut self.picks, words.next())
                }
                "fixup" | "f" => {
                    let id = words.find(|word| !matches!(*word, "-C" | "-c"));
                    (&mut self.picks, id)
                }
                "revert" => (&mut self.reverts, words.next()),
                "merge" | "m" if matches!(words.next(), Some("-C" | "-c")) => {
                    (&mut self.merges, words.next())
                }
                _ => continue,
            };
            commits.extend(id.map(str::to_string));
        }
    }

    fn writes(&self) -> Vec<Writes<'_>> {
        let mut writes = Vec::new();
        if let Some(to) = &self.reset {
            writes.push(Writes::Reset {
                to,
                only: &[],
                recurses: false,
            });
        }
        if self.undo {
            writes.push(Writes::Undo);
        }
        if let Some(to) = &self.back {
            writes.push(Writes::Move {
                to,
                recurses: false,
            });
        }
        let picks = [
            (&self.picks, false, self.mainline),
            (&self.reverts, true, self.mainline),
            (&self.merges, false, Some(1)),
        ];
        let picks = picks.iter().filter(|(commits, ..)| !commits.is_empty());
        writes.extend(picks.map(|&(commits, is_revert, mainline)| Writes::Picks {
            commits,
            is_revert,
            mainline,
        }));
        if let Some(entry) = &self.stash {
            writes.push(Writes::Stash { entry });
        }
        writes
    }
}

/// The git folder of the checkout that `dir` is a folder of. None = there is no checkout.
fn own_git_dir(dir: &str) -> AppResult<Option<PathBuf>> {
    let mut folders = Path::new(dir).ancestors();
    let Some(top) = folders.find(|folder| folder.join(".git").symlink_metadata().is_ok()) else {
        return Ok(None);
    };
    let unread = || AppError::Command(format!("GitDesktop couldn't read {}/.git", top.display()));
    resolve_git_admin_dir(top).map(Some).ok_or_else(unread)
}

/// One of git's own notes, without the line end behind it. None = there is no such note. A
/// subject in it can be in any encoding.
fn note(path: &Path) -> AppResult<Option<String>> {
    noted(path, std::fs::read(path))
}

/// The first line of such a note, and no more of it read: a patch can be of any size.
fn first_line(path: &Path) -> AppResult<Option<String>> {
    let read = || {
        let mut line = Vec::new();
        BufReader::new(std::fs::File::open(path)?).read_until(b'\n', &mut line)?;
        Ok(line)
    };
    noted(path, read())
}

fn noted(path: &Path, read: std::io::Result<Vec<u8>>) -> AppResult<Option<String>> {
    match read {
        Ok(text) => Ok(Some(String::from_utf8_lossy(&text).trim_end().to_string())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::Command(format!(
            "GitDesktop couldn't read {}: {e}",
            path.display()
        ))),
    }
}

fn unknown_note(line: &str) -> AppError {
    AppError::Command(format!(
        "Git's notes on what is still to come have an unknown line: {line}"
    ))
}

/// The parent that `cherry-pick -m` or `revert -m` named, as the sequence's options keep it.
fn mainline_of(options: &str) -> AppResult<Option<u32>> {
    let set = options.lines().find_map(|line| {
        let (key, value) = line.split_once('=')?;
        (key.trim() == "mainline").then_some((line, value.trim()))
    });
    set.map(|(line, value)| value.parse().map_err(|_| unknown_note(line)))
        .transpose()
}

/// The commits of a rebase by patches that come after the one that stopped.
fn patches_after(notes: &Path) -> AppResult<Vec<String>> {
    let number = |name: &str| -> AppResult<Option<u32>> {
        let said = note(&notes.join(name))?;
        said.map(|said| said.parse().map_err(|_| unknown_note(&said)))
            .transpose()
    };
    let (Some(stopped), Some(last)) = (number("next")?, number("last")?) else {
        return Ok(Vec::new());
    };
    let mut commits = Vec::new();
    for patch in stopped + 1..=last {
        // Git passes over a patch that isn't there.
        let Some(first) = first_line(&notes.join(format!("{patch:04}")))? else {
            continue;
        };
        let id = first.strip_prefix("From ").and_then(|rest| {
            let id = rest.split(' ').next()?;
            id.bytes().all(|b| b.is_ascii_hexdigit()).then_some(id)
        });
        commits.push(id.ok_or_else(|| unknown_note(&first))?.to_string());
    }
    Ok(commits)
}

/// Git deletes a link as a link here, so there is nothing to look for.
#[cfg(not(windows))]
mod elsewhere {
    use std::path::Path;

    use super::{Git, Junctions, Named, Writes};
    use crate::error::{AppError, AppResult};
    use crate::git::junctions::TakenOut;

    pub(super) fn unanswered(_op: &str, e: AppError) -> AppError {
        e
    }

    pub(super) async fn gave_up(_git: &impl Git, _op: &str, e: AppError) -> AppResult<()> {
        Err(e)
    }

    pub(super) async fn top_of(dir: &str, _op: &str) -> AppResult<Option<String>> {
        Ok(Some(dir.to_string()))
    }

    pub(super) fn none_out() -> AppResult<TakenOut> {
        Ok(TakenOut)
    }

    pub(super) async fn refusal_to_fill(_op: &str, _folder: &Path) -> AppResult<Option<AppError>> {
        Ok(None)
    }

    pub(super) async fn junctions_in(_op: &str, _folder: &Path) -> AppResult<Junctions> {
        Ok(Junctions::None)
    }

    pub(super) async fn refuse(
        _git: &impl Git,
        _dir: &str,
        _op: &str,
        _writes: &[Writes<'_>],
        _named: Named,
    ) -> AppResult<()> {
        Ok(())
    }

    pub(super) async fn take_out(
        _git: &impl Git,
        _dir: &str,
        _op: &str,
        _writes: &[Writes<'_>],
    ) -> AppResult<TakenOut> {
        Ok(TakenOut)
    }
}

#[cfg(windows)]
mod on_windows {
    use std::collections::{BTreeSet, HashMap, HashSet};
    use std::io;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use super::{merge_never_forwards, Ff, Git, InFolder, Junctions, Named, Writes, NO_ANSWER};
    use crate::error::{AppError, AppResult};
    use crate::git::ignored_guard::name_paths;
    use crate::git::junctions::{
        is_junction, links_of, links_out_of, target_of, Disk, TakenOut, REAL, WAITS_MS,
    };
    use crate::git::pathspec::literal;
    use crate::git::runner::worktree_toplevel;
    use crate::git::worktree::strip_verbatim;

    /// Every listing has these: raw lines with whole ids, and a rename as its two paths.
    const RAW: [&str; 5] = ["-r", "--raw", "-z", "--no-renames", "--no-abbrev"];

    /// How many characters of paths one git call gets: Windows takes about 32,000 in all.
    const ARGV_CHARS: usize = 20_000;

    /// Up to how many named paths git is asked for each: more of them take it longer than all.
    const NAMED_PATHS: usize = 300;

    /// How many links on the way to one path are followed, each one tracked through.
    const LINKS_ON_A_WAY: usize = 8;

    /// What will be at a path once git is done.
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(super) enum Will {
        File,
        /// The commit it is to be at.
        Submodule(String),
        Gone,
    }

    /// Where to ask whether git still tracks files below a link after the call.
    #[derive(Clone, Debug, PartialEq, Eq, Hash)]
    pub(super) enum After {
        Tree(String),
        Index,
        Nothing,
        /// Only files go that git doesn't track, through any link and whatever a sparse checkout
        /// leaves out.
        Untracked,
    }

    impl After {
        /// Where to ask the same of the time before it: `restore` never reads HEAD.
        fn before(&self) -> Self {
            match self {
                After::Index | After::Untracked => self.clone(),
                After::Tree(_) | After::Nothing => After::Tree("HEAD".into()),
            }
        }
    }

    /// What git merges a step into.
    #[derive(Clone, Debug, PartialEq, Eq)]
    enum There {
        Commit(String),
        /// As a stash is, over changes that are staged too (measured, 2.51.1 and 2.56.0).
        Index,
    }

    /// The paths that one step of a call writes or deletes.
    #[derive(Debug, PartialEq, Eq)]
    pub(super) struct Step {
        pub(super) after: After,
        pub(super) paths: Vec<(String, Will)>,
        /// None = the call leaves submodules alone, else whether it moves them by force.
        moves_submodules: Option<bool>,
        /// What git merges it into, if it does: a path that is there already as `after` has it is
        /// left alone.
        into: Option<There>,
        /// Of such a step, the files that it changes and doesn't add.
        changes: HashSet<String>,
        /// Of its paths, those that only the index has: they go with a file above them.
        staged: HashSet<String>,
        /// Whether git writes it with an index of its own, so that a sparse checkout leaves none of
        /// its paths out: the new files of a stash (measured, 2.51.1).
        ignores_sparse: bool,
        merge: Option<Merge>,
    }

    /// A merge that is no fast-forward, or may be none.
    #[derive(Debug, PartialEq, Eq)]
    struct Merge {
        head: String,
        /// Whether git's settings decide that it is one: `head` is the merge base, and the call
        /// doesn't say.
        by_settings: bool,
        /// Whether changes can be there that make git refuse it: not right after a stash.
        can_reset: bool,
        /// Each merge base, with the files that its other side changed and still has, as path and
        /// id: git writes such a change into the file's new name when HEAD has renamed it.
        bases: Vec<(String, Vec<(String, String)>)>,
    }

    impl Step {
        pub(super) fn new(after: After, paths: Vec<(String, Will)>) -> Self {
            Self {
                after,
                paths,
                moves_submodules: None,
                into: None,
                changes: HashSet::new(),
                staged: HashSet::new(),
                ignores_sparse: false,
                merge: None,
            }
        }

        fn into_head(self, changes: HashSet<String>) -> Self {
            Self {
                into: Some(There::Commit("HEAD".into())),
                changes,
                ..self
            }
        }
    }

    /// What git would do to the folder that a link leads to, the worst first.
    #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
    pub(super) enum What {
        /// A file where the link is.
        File,
        /// A file where this folder is, which holds the link.
        InFolder(String),
        Written,
        Deleted,
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(super) struct Link {
        /// Below the top folder, with forward slashes.
        pub(super) at: String,
        target: Option<String>,
    }

    /// A link in the way of `path`, which step number `step` writes.
    #[derive(Debug)]
    pub(super) struct Hit {
        pub(super) link: Link,
        pub(super) what: What,
        path: String,
        step: usize,
    }

    /// A submodule that git moves along.
    #[derive(Debug)]
    struct Moved {
        path: String,
        to: String,
        by_force: bool,
    }

    /// The top folder of the checkout that `dir` is a folder of: the MCP server takes any. None =
    /// git takes `dir` as no checkout.
    pub(super) async fn top_of(dir: &str, op: &str) -> AppResult<Option<String>> {
        let folder = dir.to_string();
        let looking = tokio::task::spawn_blocking(move || top_folder(&folder).is_ok());
        if looking.await.map_err(|e| unanswered(op, broke_off(e)))? {
            return Ok(Some(dir.to_string()));
        }
        match worktree_toplevel(dir).await {
            Ok(top) => Ok(Some(top)),
            Err(AppError::Git { .. }) => Ok(None),
            Err(e) => Err(unanswered(op, e)),
        }
    }

    /// What becomes of a look that ended with `e`. Ok = git takes the folder as no checkout at
    /// all, as over another user's or a damaged `.git`: its own call then says so next.
    pub(super) async fn gave_up(git: &impl Git, op: &str, e: AppError) -> AppResult<()> {
        if matches!(e, AppError::Git { .. }) {
            let asked = git.run(&["rev-parse", "--show-toplevel"], None).await;
            if asked.is_ok_and(|out| out.code != 0) {
                return Ok(());
            }
        }
        Err(unanswered(op, e))
    }

    pub(super) fn none_out() -> AppResult<TakenOut> {
        TakenOut::take(&[]).map_err(|(_, e, _)| AppError::Io(e))
    }

    pub(super) async fn refuse(
        git: &impl Git,
        dir: &str,
        op: &str,
        writes: &[Writes<'_>],
        named: Named,
    ) -> AppResult<()> {
        let hits = match look(git, dir, writes).await {
            Ok(hits) => hits,
            Err(e) => return gave_up(git, op, e).await,
        };
        match hits.is_empty() {
            true => Ok(()),
            false => Err(refusal(op, dir, &hits, named)),
        }
    }

    pub(super) async fn take_out(
        git: &impl Git,
        dir: &str,
        op: &str,
        writes: &[Writes<'_>],
    ) -> AppResult<TakenOut> {
        let hits = match look(git, dir, writes).await {
            Ok(hits) => hits,
            Err(e) => {
                gave_up(git, op, e).await?;
                return none_out();
            }
        };
        let top = verbatim(dir).map_err(|e| unanswered(op, e))?;
        let links: Vec<_> = hits.iter().map(|hit| below(&top, &hit.link.at)).collect();
        let taking = tokio::task::spawn_blocking(move || TakenOut::take(&links));
        let taken = taking.await.map_err(|e| unanswered(op, broke_off(e)))?;
        taken.map_err(|(at, e, left_out)| {
            let hit = hits.iter().find(|hit| below(&top, &hit.link.at) == at);
            let link = &hit.expect("one of them").link;
            let so_far = match left_out.is_empty() {
                true => " Nothing was changed.",
                false => "",
            };
            let said = format!(
                "{op} stopped: {} is a link to {}, and GitDesktop couldn't take that link out \
                 first ({e}).{so_far} Delete the link itself, not the folder it leads to, then \
                 try again.",
                link.at,
                link.leads_to(),
            );
            AppError::Command([&[said][..], &left_out].concat().join("\n"))
        })
    }

    pub(super) async fn junctions_in(op: &str, folder: &Path) -> AppResult<Junctions> {
        let folder = verbatim(&folder.to_string_lossy()).unwrap_or_else(|_| folder.to_path_buf());
        let walk = tokio::task::spawn_blocking(move || links_of(&REAL, &folder).map_err(unread));
        let found = walk.await.map_err(broke_off).and_then(|found| found);
        let (out, met) = found.map_err(|e| unanswered(op, e))?;
        Ok(match (out.is_empty(), met) {
            (false, _) => Junctions::Out,
            (true, true) => Junctions::Inside,
            (true, false) => Junctions::None,
        })
    }

    pub(super) async fn refusal_to_fill(op: &str, folder: &Path) -> AppResult<Option<AppError>> {
        let root = verbatim(&folder.to_string_lossy()).map_err(|e| unanswered(op, e))?;
        let looking = tokio::task::spawn_blocking(move || {
            let links = links_out_of(&REAL, &root).map_err(unread)?;
            let first = links.into_iter().min();
            Ok(first.map(|link| Link {
                at: strip_verbatim(&link.to_string_lossy()).to_string(),
                target: target_of(&link),
            }))
        });
        let first = looking.await.map_err(broke_off).and_then(|first| first);
        let refusal = |link: Link| {
            AppError::Command(format!(
                "{op} stopped: {} is a link to {}, in a submodule's folder that Git is about to \
                 fill. Nothing was changed. Delete the link itself, not the folder it leads to, \
                 then try again.",
                link.at,
                link.leads_to(),
            ))
        };
        Ok(first.map_err(|e| unanswered(op, e))?.map(refusal))
    }

    pub(super) fn unanswered(op: &str, e: AppError) -> AppError {
        use AppError::{Command, Git, Timeout};
        if !matches!(e, Git { .. } | Command(_) | Timeout(_)) {
            return e;
        }
        Command(format!("{op}{NO_ANSWER}{e}"))
    }

    fn broke_off(e: tokio::task::JoinError) -> AppError {
        AppError::Command(format!("The look at the disk broke off: {e}"))
    }

    /// `hits` holds each link once, the worst first.
    fn refusal(op: &str, dir: &str, hits: &[Hit], named: Named) -> AppError {
        let name = |hit: &Hit| match named {
            Named::InCheckout => hit.link.at.clone(),
            Named::InFull => below(Path::new(dir), &hit.link.at)
                .to_string_lossy()
                .replace('/', "\\"),
        };
        let (first, more) = (&hits[0], &hits[1..]);
        let what = match &first.what {
            What::File => "delete everything in that folder to put its own file there".into(),
            What::InFolder(folder) => {
                format!("delete everything in that folder, because {folder} becomes a file")
            }
            What::Written => "write its own files into that folder".into(),
            What::Deleted => "delete files in that folder".to_string(),
        };
        let more = match more.is_empty() {
            true => String::new(),
            false => {
                let names: Vec<_> = more.iter().map(name).collect();
                format!(" Also in the way: {}.", name_paths(&names))
            }
        };
        AppError::Command(format!(
            "{op} stopped: {} is a link to {}, and Git would {what}.{more} Nothing was changed. \
             Delete the link itself, not the folder it leads to, then try again.",
            name(first),
            first.link.leads_to(),
        ))
    }

    impl Link {
        /// Whether it is at `path`, or in a folder there, in any letter case.
        fn is_at_or_in(&self, path: &str) -> bool {
            let (at, path) = (self.at.to_lowercase(), path.to_lowercase());
            let rest = at.strip_prefix(&path);
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        }

        fn leads_to(&self) -> &str {
            self.target.as_deref().unwrap_or("another folder")
        }
    }

    /// `path`, one of git's, below `folder`.
    fn below(folder: &Path, path: &str) -> PathBuf {
        folder.join(path.replace('/', "\\"))
    }

    fn verbatim(dir: &str) -> AppResult<PathBuf> {
        let whole = crate::fsops::verbatim_path(Path::new(dir));
        whole.ok_or_else(|| AppError::Command(format!("{dir} isn't a full path.")))
    }

    /// The verbatim form of a checkout's top folder. Git names every path from there, so below any
    /// other folder a look would find nothing at all: that is no answer.
    fn top_folder(dir: &str) -> AppResult<PathBuf> {
        let top = verbatim(dir)?;
        match top.join(".git").symlink_metadata() {
            Ok(_) => Ok(top),
            Err(_) => Err(AppError::Command(format!(
                "{dir} isn't the top folder of a checkout."
            ))),
        }
    }

    /// The links in the way of `writes`, each one once and the worst first, in the submodules that
    /// git moves along as well.
    pub(super) async fn look(
        git: &impl Git,
        dir: &str,
        writes: &[Writes<'_>],
    ) -> AppResult<Vec<Hit>> {
        let (mut hits, mut moved) = look_in(git, dir, writes, false).await?;
        while let Some(sub) = moved.pop() {
            let at = format!("{dir}/{}", sub.path);
            let to = sub.to.as_str();
            let writes = [match sub.by_force {
                true => Writes::Reset {
                    to,
                    only: &[],
                    recurses: true,
                },
                false => Writes::Move { to, recurses: true },
            }];
            let (inside, deeper) = look_in(&InFolder(&at), &at, &writes, true).await?;
            let named = |path: String| format!("{}/{path}", sub.path);
            hits.extend(inside.into_iter().map(|mut hit| {
                hit.link.at = named(hit.link.at);
                if let What::InFolder(folder) = hit.what {
                    hit.what = What::InFolder(named(folder));
                }
                hit
            }));
            moved.extend(deeper.into_iter().map(|one| Moved {
                path: named(one.path),
                ..one
            }));
        }
        hits.sort_by(|a, b| a.what.cmp(&b.what));
        // One link can be spelled in the letter case of several paths.
        let mut seen = HashSet::new();
        hits.retain(|hit| seen.insert(hit.link.at.to_lowercase()));
        Ok(hits)
    }

    /// One checkout. `is_moved_along`: git was told to recurse here, whatever the settings say.
    async fn look_in(
        git: &impl Git,
        dir: &str,
        writes: &[Writes<'_>],
        is_moved_along: bool,
    ) -> AppResult<(Vec<Hit>, Vec<Moved>)> {
        let mut steps = Vec::new();
        // The commit that the checkout is at by then. A rebase leaves that open.
        let mut at = Some("HEAD");
        let (mut only_forwards, mut is_reset) = (false, false);
        // Those that go to a commit without a merge, over the index as it is now.
        let (mut forwards, mut is_as_staged) = (Vec::new(), true);
        for (number, write) in writes.iter().enumerate() {
            is_as_staged &= matches!(write, Writes::Move { .. } | Writes::Merge { .. });
            for mut step in steps_of(git, write, is_moved_along).await? {
                // What stands ahead leaves the index as a commit has it.
                if number > 0 || step.into != Some(There::Index) {
                    let at = at.map(|at| There::Commit(at.to_string()));
                    step.into = step.into.and(at);
                }
                step.merge = step.merge.filter(|_| !only_forwards);
                if let Some(merge) = &mut step.merge {
                    merge.can_reset = !is_reset;
                }
                if is_as_staged && step.merge.as_ref().is_none_or(|merge| merge.by_settings) {
                    forwards.push(steps.len());
                }
                steps.push(step);
            }
            match *write {
                Writes::Move { to, .. } => (at, only_forwards) = (Some(to), true),
                Writes::Reset { to, only: [], .. } => (at, is_reset) = (Some(to), true),
                Writes::Rebase { .. } => at = None,
                _ => {}
            }
        }
        let is_nothing = |step: &Step| step.paths.is_empty() && step.merge.is_none();
        if steps.iter().all(is_nothing) {
            return Ok((Vec::new(), Vec::new()));
        }
        let is_moving = |step: &Step| {
            let mut paths = step.paths.iter();
            step.moves_submodules.is_some()
                && paths.any(|(_, will)| matches!(will, Will::Submodule(_)))
        };
        let recurses = steps.iter().any(is_moving) && (is_moved_along || recurses(git).await?);
        let known = add_renamed(git, dir, &mut steps).await?;
        let known = add_staged_below(git, dir, &mut steps, &forwards, known).await?;
        let steps = Arc::new(steps);
        let (mut hits, known) = hits_of(git, dir, &steps, known).await?;
        let (moved, known) = match recurses {
            true => {
                let steps = steps.clone();
                see(dir, known, move |eyes| eyes.moved(&steps)).await?
            }
            false => (Vec::new(), known),
        };
        hits.extend(hits_of_a_refusal(git, dir, &steps, known).await?);
        Ok((hits, moved))
    }

    /// Runs `looks` on a thread that may block, with what is `known` of the disk so far.
    async fn see<T: Send + 'static>(
        dir: &str,
        known: Known,
        looks: impl FnOnce(&mut Eyes<'_>) -> Result<T, Unread> + Send + 'static,
    ) -> AppResult<(T, Known)> {
        let top = dir.to_string();
        let looking = tokio::task::spawn_blocking(move || {
            let mut eyes = Eyes::new(&REAL, top_folder(&top)?);
            eyes.known = known;
            let seen = looks(&mut eyes).map_err(unread)?;
            Ok::<_, AppError>((seen, eyes.known))
        });
        looking.await.map_err(broke_off)?
    }

    /// The links in the way of `steps`. One that git tracks files through before and after is a
    /// folder to it, so the look goes on behind that one.
    async fn hits_of(
        git: &impl Git,
        dir: &str,
        steps: &Arc<Vec<Step>>,
        mut known: Known,
    ) -> AppResult<(Vec<Hit>, Known)> {
        let (mut through, mut answers) = (Through::new(), HashMap::new());
        let mut hits = loop {
            let (all, ways) = (steps.clone(), through.clone());
            let (hits, seen) = see(dir, known, move |eyes| eyes.hits(&all, &ways)).await?;
            known = seen;
            // Each one is new: a link in `through` is no hit any more.
            let more = tracked_through(git, steps, &hits, &mut answers).await?;
            if more.is_empty() {
                break hits;
            }
            through.extend(more);
        };
        if !hits.is_empty() {
            drop_had_already(git, steps, &mut hits).await?;
        }
        if !hits.is_empty() {
            drop_left_out(git, steps, &mut hits).await;
        }
        Ok((hits, known))
    }

    /// The links in the way of the `reset --hard` that a merge begins with when git then refuses
    /// it (measured, 2.51.1 and 2.56.0).
    async fn hits_of_a_refusal(
        git: &impl Git,
        dir: &str,
        steps: &[Step],
        known: Known,
    ) -> AppResult<Vec<Hit>> {
        let merges = steps.iter().filter_map(|step| {
            let merge = step.merge.as_ref().filter(|merge| merge.can_reset)?;
            Some((merge, step))
        });
        let mut merges: Vec<_> = merges.collect();
        let Some((Merge { head, .. }, _)) = merges.first() else {
            return Ok(Vec::new());
        };
        let mut paths = changed_from(git, head, &[], "--ignore-submodules=all").await?;
        paths.extend(assumed_unchanged(git, &[], &paths).await?);
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let reset = Arc::new(vec![Step::new(After::Tree(head.clone()), paths)]);
        let (hits, mut known) = hits_of(git, dir, &reset, known).await?;
        if hits.is_empty() {
            return Ok(hits);
        }
        if merges.iter().any(|(merge, _)| merge.by_settings) && !merge_never_forwards(git).await? {
            merges.retain(|(merge, _)| !merge.by_settings);
            if merges.is_empty() {
                return Ok(Vec::new());
            }
        }
        let staged = ["diff-index", "--cached", "--quiet", "HEAD", "--"];
        let out = git.run(&staged, None).await?;
        match out.code {
            0 => {}
            1 => return Ok(hits),
            code => {
                return Err(AppError::Git {
                    code,
                    stderr: out.full_failure_text(),
                })
            }
        }
        let changed = reset.iter().flat_map(|step| &step.paths);
        let changed: HashSet<_> = changed.map(|(path, _)| path.as_str()).collect();
        for (merge, step) in merges {
            let After::Tree(theirs) = &step.after else {
                continue;
            };
            // A change of the user's in such a file stops git too.
            let (renamed, seen) = renamed(git, dir, merge, Some(&changed), known).await?;
            known = seen;
            let brought = moving(git, Some(head), theirs).await?.paths;
            let brought: HashSet<_> = brought.into_iter().map(|(path, _)| path).collect();
            let written = step.paths.iter().map(|(path, _)| path.clone());
            let written = written.chain(renamed);
            let mut written: Vec<_> = written.filter(|path| brought.contains(path)).collect();
            // Such a path stops git whatever `status` says of it, one that goes too.
            if written
                .iter()
                .any(|path| hits.iter().any(|hit| hit.link.is_at_or_in(path)))
            {
                return Ok(hits);
            }
            let all = written.clone();
            let (above, seen) = see(dir, known, move |eyes| eyes.files_above(&all)).await?;
            known = seen;
            written.extend(above);
            let Some(gone) = only_gone(git, &written).await? else {
                return Ok(hits);
            };
            let (is_there, seen) = see(dir, known, move |eyes| eyes.has_a_folder(&gone)).await?;
            known = seen;
            if is_there {
                return Ok(hits);
            }
        }
        Ok(Vec::new())
    }

    /// None = git refuses a merge that writes `paths` over what is there: a change, or a file that
    /// it neither tracks nor ignores. Else those whose file is gone, which stops it only where
    /// something else is there now. A submodule never does: git leaves it as it is.
    async fn only_gone(git: &impl Git, paths: &[String]) -> AppResult<Option<Vec<String>>> {
        let mut gone = Vec::new();
        if paths.is_empty() {
            return Ok(Some(gone));
        }
        let lead = [
            "status",
            "--porcelain=v2",
            "-z",
            "--no-renames",
            "--ignore-submodules=all",
            "--untracked-files=all",
            "--",
        ];
        let specs: Vec<_> = paths.iter().map(|path| literal(path)).collect();
        for args in in_portions(&lead, &specs) {
            for record in ask(git, &args, None).await?.split_terminator('\0') {
                // `status.showStash` adds a line that starts with `#`.
                if record.starts_with('#') {
                    continue;
                }
                if !record.starts_with("1 .D ") {
                    return Ok(None);
                }
                // The path is the ninth field, and can hold spaces.
                let path = record.splitn(9, ' ').nth(8);
                gone.push(path.ok_or_else(|| unclear(record))?.to_string());
            }
        }
        Ok(Some(gone))
    }

    /// Adds what is staged below a file that goes, where a folder or a junction is by now: without
    /// a merge git deletes that along with the file (measured, 2.51.1 and 2.56.0). `forwards`: the
    /// numbers of the steps that make none.
    async fn add_staged_below(
        git: &impl Git,
        dir: &str,
        steps: &mut [Step],
        forwards: &[usize],
        mut known: Known,
    ) -> AppResult<Known> {
        for &number in forwards {
            let step = &mut steps[number];
            let gone = step.paths.iter().filter(|(_, will)| *will == Will::Gone);
            let gone: Vec<_> = gone.map(|(path, _)| path.clone()).collect();
            if gone.is_empty() {
                continue;
            }
            let (folders, seen) = see(dir, known, move |eyes| eyes.with_a_folder(gone)).await?;
            known = seen;
            if folders.is_empty() {
                continue;
            }
            let below = |path: &String| literal(&format!("{path}/"));
            let specs: Vec<_> = folders.iter().map(below).collect();
            let mut staged = HashSet::new();
            for args in in_portions(&["ls-files", "-z", "--"], &specs) {
                let listed = ask(git, &args, None).await?;
                staged.extend(listed.split_terminator('\0').map(str::to_string));
            }
            for (path, _) in &step.paths {
                staged.remove(path);
            }
            let paths = staged.iter().map(|path| (path.clone(), Will::Gone));
            step.paths.extend(paths);
            step.staged = staged;
        }
        Ok(known)
    }

    /// Adds the new name of each file that HEAD has renamed and the other side of a merge changed,
    /// where a junction is near that name.
    async fn add_renamed(git: &impl Git, dir: &str, steps: &mut [Step]) -> AppResult<Known> {
        let mut known = Known::default();
        for step in steps {
            let Some(merge) = &step.merge else {
                continue;
            };
            let (names, seen) = renamed(git, dir, merge, None, known).await?;
            known = seen;
            step.paths
                .extend(names.into_iter().map(|name| (name, Will::File)));
        }
        Ok(known)
    }

    /// The new names of files that HEAD has renamed and the other side of `merge` changed: those of
    /// `among`, else those near a junction. Only git's own search for renames reads a blob, and in a
    /// partial clone it fetches those that its merge never needs. So nobody asks for it while no
    /// such file is gone from the disk, or no name would count.
    async fn renamed(
        git: &impl Git,
        dir: &str,
        merge: &Merge,
        among: Option<&HashSet<&str>>,
        mut known: Known,
    ) -> AppResult<(Vec<String>, Known)> {
        const OURS: [&str; 5] = [
            "-r",
            "-z",
            "--no-renames",
            "--name-status",
            "--diff-filter=AD",
        ];
        const RENAMES: [&str; 6] = ["-r", "-M", "-z", "--no-abbrev", "--diff-filter=R", "--raw"];
        let Merge { head, bases, .. } = merge;
        let mut names = Vec::new();
        for (base, changed) in bases {
            let theirs: Vec<_> = changed.iter().map(|(path, _)| path.clone()).collect();
            let (without, seen) = see(dir, known, move |eyes| eyes.without_a_file(theirs)).await?;
            known = seen;
            if without.is_empty() {
                continue;
            }
            let args = [&["diff-tree"], &OURS[..], &[base, head, "--"]].concat();
            let listed = ask(git, &args, None).await?;
            let (mut missing, mut added) = (HashSet::new(), Vec::new());
            let mut fields = listed.split_terminator('\0');
            while let Some(status) = fields.next() {
                let path = fields.next().ok_or_else(|| unclear(status))?;
                if status == "A" {
                    added.push(path.to_string());
                } else if without.iter().any(|one| one == path) {
                    missing.insert(path);
                }
            }
            if missing.is_empty() || added.is_empty() {
                continue;
            }
            match among {
                Some(among) => added.retain(|path| among.contains(path.as_str())),
                None => {
                    let looks = move |eyes: &mut Eyes<'_>| eyes.near_a_link(added);
                    (added, known) = see(dir, known, looks).await?;
                }
            }
            if added.is_empty() {
                continue;
            }
            let mut specs: Vec<_> = missing.iter().map(|path| literal(path)).collect();
            specs.extend(added.iter().map(|path| literal(path)));
            let lead = [&["diff-tree"], &RENAMES[..], &[base, head, "--"]].concat();
            let calls = in_portions(&lead, &specs);
            // Git pairs only what one call gives it.
            let args = match calls.as_slice() {
                [only] => only,
                _ => &lead,
            };
            // One that fails is no "nothing was renamed": a junction is in the way if one was.
            let raw = ask(git, args, None).await?;
            let fields: Vec<_> = raw.split_terminator('\0').collect();
            for rename in fields.chunks(3) {
                let [line, old, new] = rename else {
                    return Err(unclear(&rename.join(" ")));
                };
                let theirs = changed.iter().find(|(path, _)| path == old);
                let theirs = theirs.map(|(_, id)| id.as_str());
                // Where both sides changed it alike git leaves it as it is.
                if missing.contains(old) && theirs != line.split(' ').nth(3) {
                    names.push(new.to_string());
                }
            }
        }
        Ok((names, known))
    }

    pub(super) fn unread((at, e): (PathBuf, io::Error)) -> AppError {
        let at = strip_verbatim(&at.to_string_lossy());
        AppError::Command(format!("GitDesktop couldn't read {at}: {e}"))
    }

    /// Git's stdout. Any exit but 0 is an error.
    async fn ask(git: &impl Git, args: &[&str], input: Option<&str>) -> AppResult<String> {
        let out = git.run(args, input).await?;
        match out.code {
            0 => Ok(out.stdout_lossy()),
            code => Err(AppError::Git {
                code,
                stderr: out.full_failure_text(),
            }),
        }
    }

    /// The commit that each of `revs` names, None for one that names none.
    async fn commits<const N: usize>(
        git: &impl Git,
        revs: [&str; N],
    ) -> AppResult<[Option<String>; N]> {
        let found = commits_of(git, &revs).await?;
        Ok(found.try_into().expect("one for each"))
    }

    /// Git takes `A...B` as the one merge base of the two where a branch starts or a rebase gets
    /// its new base, and refuses it itself when there is none or more than one (measured, 2.51.1
    /// and 2.56.0). A side that is empty is HEAD.
    async fn commits_of(git: &impl Git, revs: &[&str]) -> AppResult<Vec<Option<String>>> {
        let mut found = named_by(git, revs).await?;
        for (rev, commit) in revs.iter().zip(&mut found) {
            let Some((a, b)) = rev.split_once("...") else {
                continue;
            };
            let sides = [a, b].map(|side| if side.is_empty() { "HEAD" } else { side });
            if let [Some(a), Some(b)] = named_by(git, &sides).await?.as_slice() {
                let mut bases = merge_bases(git, a, b).await?;
                *commit = bases.pop().filter(|_| bases.is_empty());
            }
        }
        Ok(found)
    }

    async fn named_by(git: &impl Git, revs: &[&str]) -> AppResult<Vec<Option<String>>> {
        let names: Vec<_> = revs.iter().map(|rev| format!("{rev}^{{commit}}")).collect();
        let said = match objects(git, "%(objectname)", &names).await {
            // Over some names git ends the whole batch: `@{upstream}` of a branch without one or
            // on a detached HEAD, and `stash@{3}` with fewer stashes. Asked alone, a missing name
            // gives exit 1, and such a stash 128 without a word (measured, 2.51.1 and 2.56.0).
            Err(AppError::Git { .. }) => {
                let mut said = Vec::new();
                for name in &names {
                    let asked = ["rev-parse", "--verify", "--quiet", name];
                    let out = git.run(&asked, None).await?;
                    said.push(match out.code {
                        0 => out.stdout_lossy().trim().to_string(),
                        1 => String::new(),
                        128 if out.stderr.trim().is_empty() => String::new(),
                        code => {
                            return Err(AppError::Git {
                                code,
                                stderr: out.full_failure_text(),
                            })
                        }
                    });
                }
                said
            }
            said => said?,
        };
        let is_id = |line: &String| !line.is_empty() && line.bytes().all(|b| b.is_ascii_hexdigit());
        Ok(said
            .into_iter()
            .map(|line| Some(line).filter(is_id))
            .collect())
    }

    /// What `cat-file` says of each object named in `lines`, in one git call. Of one that isn't
    /// there it says more than `format` asks for.
    async fn objects(git: &impl Git, format: &str, lines: &[String]) -> AppResult<Vec<String>> {
        let input: String = lines.iter().map(|line| format!("{line}\n")).collect();
        let batch = format!("--batch-check={format}");
        let said = ask(git, &["cat-file", &batch], Some(&input)).await?;
        let said: Vec<_> = said.lines().map(str::to_string).collect();
        match said.len() == lines.len() {
            true => Ok(said),
            false => Err(AppError::Command(format!(
                "Git answered {} of {} questions.",
                said.len(),
                lines.len()
            ))),
        }
    }

    /// Whether `submodule.recurse` is on. In doubt it is off: git itself stops over a value it
    /// can't read.
    async fn recurses(git: &impl Git) -> AppResult<bool> {
        is_on(git, "submodule.recurse").await
    }

    async fn is_on(git: &impl Git, key: &str) -> AppResult<bool> {
        let out = git
            .run(&["config", "--type=bool", "--get", key], None)
            .await?;
        Ok(out.code == 0 && out.stdout_lossy().trim() == "true")
    }

    /// What `write` writes, step by step.
    pub(super) async fn steps_of(
        git: &impl Git,
        write: &Writes<'_>,
        is_moved_along: bool,
    ) -> AppResult<Vec<Step>> {
        let step = match *write {
            Writes::Move { to, recurses } => {
                let [head, Some(to)] = commits(git, ["HEAD", to]).await? else {
                    return Ok(Vec::new());
                };
                Step {
                    moves_submodules: recurses.then_some(false),
                    ..moving(git, head.as_deref(), &to).await?
                }
            }
            Writes::Merge { from, ff, recurses } => {
                let [head, Some(from)] = commits(git, ["HEAD", from]).await? else {
                    return Ok(Vec::new());
                };
                let found = match &head {
                    Some(head) => merge_bases(git, head, &from).await?,
                    None => Vec::new(),
                };
                let can_forward = head.as_ref().is_some_and(|head| found.contains(head));
                let merges = !found.contains(&from) && !(can_forward && ff == Ff::Can);
                let head = head.filter(|_| merges);
                let mut paths = match found.is_empty() {
                    true => moving(git, None, &from).await?.paths,
                    false => Vec::new(),
                };
                let (mut bases, mut listed) = (Vec::new(), HashSet::new());
                let mut changes = HashSet::new();
                for base in found {
                    let lines = between(git, &base, &from).await?;
                    changes.extend(changed_in(&lines));
                    // Against itself HEAD has renamed nothing.
                    if !can_forward {
                        let kept = lines.iter().filter(|line| line.is_change());
                        let kept = kept.map(|line| (line.path.clone(), line.id.clone()));
                        bases.push((base, kept.collect()));
                    }
                    let after = lines.into_iter().map(Line::after);
                    paths.extend(after.filter(|(path, _)| listed.insert(path.clone())));
                }
                let can_reset = true;
                Step {
                    moves_submodules: recurses.then_some(false),
                    merge: head.map(|head| Merge {
                        head,
                        by_settings: can_forward && ff == Ff::Unsaid,
                        can_reset,
                        bases,
                    }),
                    ..Step::new(After::Tree(from), paths).into_head(changes)
                }
            }
            Writes::Reset {
                to,
                only,
                recurses: follows,
            } => {
                let [Some(to)] = commits(git, [to]).await? else {
                    return Ok(Vec::new());
                };
                // With `none` git reads every submodule, so only when it moves them along.
                let recurses = follows && (is_moved_along || recurses(git).await?);
                let submodules = match recurses {
                    true => "--ignore-submodules=none",
                    false => "--ignore-submodules=all",
                };
                let mut paths = changed_from(git, &to, only, submodules).await?;
                paths.extend(assumed_unchanged(git, only, &paths).await?);
                Step {
                    moves_submodules: recurses.then_some(true),
                    ..Step::new(After::Tree(to), paths)
                }
            }
            Writes::Undo => {
                let [Some(head)] = commits(git, ["HEAD"]).await? else {
                    return Ok(Vec::new());
                };
                let what = ["--cached", "--ignore-submodules=all", &head, "--"];
                let raw = ask(git, &[&["diff-index"], &RAW[..], &what].concat(), None).await?;
                let paths = raw_lines(&raw)?.into_iter().map(Line::before).collect();
                Step::new(After::Tree(head), paths)
            }
            Writes::Picks {
                commits,
                is_revert,
                mainline,
            } => return picks(git, commits, is_revert, mainline).await,
            Writes::Rebase {
                onto,
                upstream,
                recurses,
            } => {
                let mut steps = rebase(git, onto, upstream).await?;
                if let Some(first) = steps.first_mut() {
                    first.moves_submodules = recurses.then_some(false);
                }
                return Ok(steps);
            }
            Writes::Stash { entry } => return stash(git, entry).await,
            Writes::Files(paths) => {
                let paths = paths.iter().map(|path| (path.clone(), Will::File));
                Step::new(After::Index, paths.collect())
            }
            Writes::Indexed { paths, recurses } => {
                let mut held = Vec::new();
                if paths.len() > NAMED_PATHS {
                    held = entries(&ask(git, &["ls-files", "-s", "-z"], None).await?)?;
                    let named: HashSet<_> = paths
                        .iter()
                        .map(|path| path.trim_end_matches('/'))
                        .collect();
                    held.retain(|(path, _)| {
                        let mut folders = path.match_indices('/').map(|(end, _)| &path[..end]);
                        named.contains(path.as_str()) || folders.any(|one| named.contains(one))
                    });
                } else if !paths.is_empty() {
                    let specs: Vec<_> = paths.iter().map(|path| literal(path)).collect();
                    for args in in_portions(&["ls-files", "-s", "-z", "--"], &specs) {
                        held.extend(entries(&ask(git, &args, None).await?)?);
                    }
                }
                Step {
                    moves_submodules: recurses.then_some(true),
                    ..Step::new(After::Index, held)
                }
            }
            Writes::Untracked { only, except } => {
                let mut lead = vec!["ls-files", "-o", "--exclude-standard", "-z", "--"];
                lead.extend(except.iter().map(String::as_str));
                let mut paths = Vec::new();
                for args in in_portions(&lead, only) {
                    let listed = ask(git, &args, None).await?;
                    let gone = |path: &str| (path.to_string(), Will::Gone);
                    paths.extend(listed.split_terminator('\0').map(gone));
                }
                Step::new(After::Untracked, paths)
            }
        };
        Ok(vec![step])
    }

    /// What the checkout has another way than `to`, as that has it.
    async fn changed_from(
        git: &impl Git,
        to: &str,
        only: &[String],
        submodules: &str,
    ) -> AppResult<Vec<(String, Will)>> {
        let lead = [&["diff-index"], &RAW[..], &[submodules, to, "--"]].concat();
        let mut paths = Vec::new();
        for args in in_portions(&lead, only) {
            let raw = ask(git, &args, None).await?;
            paths.extend(raw_lines(&raw)?.into_iter().map(Line::before));
        }
        Ok(paths)
    }

    /// The files marked assume-unchanged: git doesn't list them as changed, and a reset writes them
    /// all the same (measured, 2.51.1 and 2.56.0). One that isn't among `listed` is in the index as
    /// the reset leaves it.
    async fn assumed_unchanged(
        git: &impl Git,
        only: &[String],
        listed: &[(String, Will)],
    ) -> AppResult<Vec<(String, Will)>> {
        // Marked as skip-worktree too, as `s` says, one stays as it is.
        let is_marked = |tag: &str| tag != "s" && tag.starts_with(|c: char| c.is_ascii_lowercase());
        let mut marked = String::new();
        for args in in_portions(&["ls-files", "-v", "-s", "-z", "--"], only) {
            for field in ask(git, &args, None).await?.split_terminator('\0') {
                let (tag, entry) = field.split_once(' ').ok_or_else(|| unclear(field))?;
                if is_marked(tag) {
                    marked.push_str(entry);
                    marked.push('\0');
                }
            }
        }
        let listed: HashSet<_> = listed.iter().map(|(path, _)| path.as_str()).collect();
        let mut marked = entries(&marked)?;
        marked.retain(|(path, will)| *will == Will::File && !listed.contains(path.as_str()));
        Ok(marked)
    }

    /// `lead` with `specs` behind it, in as many calls as Windows' limit takes. Each spec is to
    /// select on its own: an exclusion counts only beside those of its own call.
    fn in_portions<'s>(lead: &[&'s str], specs: &'s [String]) -> Vec<Vec<&'s str>> {
        let mut calls = vec![lead.to_vec()];
        let mut chars = 0;
        for spec in specs {
            if chars > 0 && chars + spec.len() > ARGV_CHARS {
                calls.push(lead.to_vec());
                chars = 0;
            }
            chars += spec.len() + 1;
            calls.last_mut().expect("never empty").push(spec);
        }
        calls
    }

    /// From one tree to another; from nothing without the first.
    async fn moving(git: &impl Git, from: Option<&str>, to: &str) -> AppResult<Step> {
        let paths = match from {
            Some(from) => {
                let lines = between(git, from, to).await?.into_iter();
                lines.map(Line::after).collect()
            }
            None => entries(&ask(git, &["ls-tree", "-r", "-z", "--full-tree", to], None).await?)?,
        };
        Ok(Step::new(After::Tree(to.to_string()), paths))
    }

    async fn between(git: &impl Git, from: &str, to: &str) -> AppResult<Vec<Line>> {
        // Settings can hide a submodule that moves.
        let what = ["--ignore-submodules=none", from, to, "--"];
        raw_lines(&ask(git, &[&["diff-tree"], &RAW[..], &what].concat(), None).await?)
    }

    /// None for unrelated histories, several where each side has merged the other before.
    async fn merge_bases(git: &impl Git, a: &str, b: &str) -> AppResult<Vec<String>> {
        let out = git.run(&["merge-base", "--all", a, b], None).await?;
        match out.code {
            0 => Ok(out.stdout_lossy().lines().map(str::to_string).collect()),
            1 => Ok(Vec::new()),
            code => Err(AppError::Git {
                code,
                stderr: out.full_failure_text(),
            }),
        }
    }

    async fn picks(
        git: &impl Git,
        revs: &[String],
        is_revert: bool,
        mainline: Option<u32>,
    ) -> AppResult<Vec<Step>> {
        let revs: Vec<_> = revs.iter().map(String::as_str).collect();
        let found = commits_of(git, &revs).await?;
        let found: Vec<_> = found.into_iter().flatten().collect();
        if found.is_empty() {
            return Ok(Vec::new());
        }
        let args = ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"];
        let said = ask(git, &args, Some(&(found.join("\n") + "\n"))).await?;
        let parent = mainline.unwrap_or(1) as usize;
        let mut parents = HashMap::new();
        for line in said.lines() {
            let ids: Vec<_> = line.split(' ').collect();
            parents.insert(ids[0], (ids.get(parent).copied(), ids.len() == 1));
        }
        // Without the parent that `mainline` names git refuses the pick itself.
        let pairs = found.iter().filter_map(|commit| {
            let (parent, is_root) = *parents.get(commit.as_str())?;
            (parent.is_some() || is_root).then_some((commit.as_str(), parent))
        });
        let input: String = pairs
            .map(|(commit, parent)| match parent {
                Some(parent) => format!("{commit} {parent}\n"),
                None => format!("{commit}\n"),
            })
            .collect();
        let steps = each_commit(git, &input).await?.into_iter();
        let step = |(commit, lines): (String, Vec<Line>)| {
            let changes = changed_in(&lines).collect();
            let step = match is_revert {
                true => {
                    let parent = parents.get(commit.as_str()).and_then(|(parent, _)| *parent);
                    let after = parent.map_or(After::Nothing, |to| After::Tree(to.to_string()));
                    Step::new(after, lines.into_iter().map(Line::before).collect())
                }
                false => {
                    let paths = lines.into_iter().map(Line::after).collect();
                    Step::new(After::Tree(commit), paths)
                }
            };
            step.into_head(changes)
        };
        Ok(steps.map(step).collect())
    }

    /// What each commit in `input` changes, against the parent beside it, else its only one, else
    /// nothing. A merge without a parent beside it is left out.
    async fn each_commit(git: &impl Git, input: &str) -> AppResult<Vec<(String, Vec<Line>)>> {
        if input.is_empty() {
            return Ok(Vec::new());
        }
        let what = ["--ignore-submodules=none", "--stdin", "--root"];
        let args = [&["diff-tree"], &RAW[..], &what].concat();
        let raw = ask(git, &args, Some(input)).await?;
        let mut commits: Vec<(String, Vec<Line>)> = Vec::new();
        let mut fields = raw.split_terminator('\0');
        while let Some(field) = fields.next() {
            match (field.strip_prefix(':'), commits.last_mut()) {
                (None, _) => commits.push((field.to_string(), Vec::new())),
                (Some(line), Some((_, lines))) => lines.push(Line::read(line, fields.next())?),
                (Some(_), None) => return Err(unclear(field)),
            }
        }
        Ok(commits)
    }

    /// The move onto `onto` first, then each commit that is replayed there.
    async fn rebase(git: &impl Git, onto: &str, upstream: &str) -> AppResult<Vec<Step>> {
        let found = commits(git, ["HEAD", onto, upstream]).await?;
        // Whole ids from here on.
        let [Some(tip), Some(onto), Some(since)] = found else {
            return Ok(Vec::new());
        };
        let range = format!("{since}..{tip}");
        if since == onto && merge_bases(git, &onto, &tip).await?.contains(&onto) {
            let args = ["rev-list", "--merges", "--max-count=1", &range];
            if ask(git, &args, None).await?.is_empty() {
                return Ok(Vec::new());
            }
        }
        let replayed = ask(git, &["rev-list", "--reverse", &range], None).await?;
        let mut steps = vec![moving(git, Some(&tip), &onto).await?];
        for (commit, lines) in each_commit(git, &replayed).await? {
            let paths = lines.into_iter().map(Line::after).collect();
            steps.push(Step::new(After::Tree(commit), paths));
        }
        Ok(steps)
    }

    async fn stash(git: &impl Git, entry: &str) -> AppResult<Vec<Step>> {
        let [Some(entry)] = commits(git, [entry]).await? else {
            return Ok(Vec::new());
        };
        // By its id: git takes `stash@{0}^3^{commit}` as the entry itself when that has no third
        // parent (measured, 2.51.1).
        let (base, untracked) = (format!("{entry}^1"), format!("{entry}^3"));
        let [Some(base), untracked] = commits(git, [&base, &untracked]).await? else {
            return Ok(Vec::new());
        };
        let lines = between(git, &base, &entry).await?;
        let changes = changed_in(&lines).collect();
        let paths = lines.into_iter().map(Line::after).collect();
        let mut steps = vec![Step {
            into: Some(There::Index),
            changes,
            ..Step::new(After::Tree(entry.clone()), paths)
        }];
        if let Some(untracked) = untracked {
            let added = moving(git, None, &untracked).await?;
            // That commit holds nothing but the untracked files.
            let after = After::Tree(entry);
            steps.push(Step {
                after,
                ignores_sparse: true,
                ..added
            });
        }
        Ok(steps)
    }

    /// A raw line of a diff: a path, and what it is on either side.
    struct Line {
        path: String,
        before: Will,
        after: Will,
        /// Of what is there after.
        id: String,
    }

    impl Line {
        /// `line` = `<mode> <mode> <id> <id> <status>`.
        fn read(line: &str, path: Option<&str>) -> AppResult<Self> {
            let fields: Vec<_> = line.split(' ').collect();
            let ([before, after, from, to, _], Some(path)) = (fields.as_slice(), path) else {
                return Err(unclear(line));
            };
            Ok(Self {
                path: path.to_string(),
                before: Will::read(before, from),
                after: Will::read(after, to),
                id: to.to_string(),
            })
        }

        /// Whether it is a file on both sides.
        fn is_change(&self) -> bool {
            [&self.before, &self.after] == [&Will::File; 2]
        }

        fn before(self) -> (String, Will) {
            (self.path, self.before)
        }

        fn after(self) -> (String, Will) {
            (self.path, self.after)
        }
    }

    impl Will {
        fn read(mode: &str, id: &str) -> Self {
            match mode {
                "000000" => Will::Gone,
                "160000" => Will::Submodule(id.to_string()),
                _ => Will::File,
            }
        }
    }

    fn changed_in(lines: &[Line]) -> impl Iterator<Item = String> + '_ {
        let changes = lines.iter().filter(|line| line.is_change());
        changes.map(|line| line.path.clone())
    }

    fn raw_lines(raw: &str) -> AppResult<Vec<Line>> {
        let mut fields = raw.split_terminator('\0');
        let mut lines = Vec::new();
        while let Some(field) = fields.next() {
            let line = field.strip_prefix(':').ok_or_else(|| unclear(field))?;
            lines.push(Line::read(line, fields.next())?);
        }
        Ok(lines)
    }

    /// The entries that `ls-tree` lists as `<mode> <type> <id>` and `ls-files` as
    /// `<mode> <id> <stage>`, each with a tab before its path.
    fn entries(listed: &str) -> AppResult<Vec<(String, Will)>> {
        let entry = |field: &str| {
            let (what, path) = field.split_once('\t')?;
            let mut what = what.split(' ');
            let (mode, second, third) = (what.next()?, what.next()?, what.next()?);
            let id = match second {
                "blob" | "commit" => third,
                _ => second,
            };
            Some((path.to_string(), Will::read(mode, id)))
        };
        let fields = listed.split_terminator('\0');
        fields
            .map(|field| entry(field).ok_or_else(|| unclear(field)))
            .collect()
    }

    fn unclear(field: &str) -> AppError {
        AppError::Command(format!(
            "Git's list of changes has an unknown line: {field}"
        ))
    }

    /// The links among `hits` that git tracks files through before and after, for the step that
    /// writes there. `answers` has what git said of each so far.
    async fn tracked_through(
        git: &impl Git,
        steps: &[Step],
        hits: &[Hit],
        answers: &mut HashMap<(After, String), bool>,
    ) -> AppResult<Through> {
        let is_above = |hit: &&Hit| matches!(hit.what, What::Written | What::Deleted);
        let above: Vec<_> = hits.iter().filter(is_above).collect();
        let mut in_trees = Vec::new();
        for hit in &above {
            let after = &steps[hit.step].after;
            for place in [after.before(), after.clone()] {
                let one = (place, hit.link.at.clone());
                if answers.contains_key(&one) {
                    continue;
                }
                let is_tracked = match &one.0 {
                    After::Tree(rev) => {
                        // With the slash git finds no file there, whose kind a partial clone would
                        // fetch it for.
                        in_trees.push((format!("{rev}:{}/", one.1), one.clone()));
                        false
                    }
                    After::Index => {
                        let args = ["ls-files", "-z", "--", &literal(&format!("{}/", one.1))];
                        !ask(git, &args, None).await?.is_empty()
                    }
                    After::Nothing | After::Untracked => false,
                };
                answers.insert(one, is_tracked);
            }
        }
        if !in_trees.is_empty() {
            let (lines, asked): (Vec<_>, Vec<_>) = in_trees.into_iter().unzip();
            let kinds = objects(git, "%(objecttype)", &lines).await?;
            answers.extend(
                asked
                    .into_iter()
                    .zip(kinds.iter().map(|kind| kind == "tree")),
            );
        }
        let is_through = |hit: &&&Hit| {
            let after = &steps[hit.step].after;
            let mut places = [after.before(), after.clone()].into_iter();
            places.all(|place| answers[&(place, hit.link.at.clone())])
        };
        let through = above.iter().filter(is_through);
        Ok(through.map(|hit| (hit.step, hit.link.at.clone())).collect())
    }

    /// Git merges what a step brings into what is there, and doesn't write a path that this has the
    /// same way already (measured, 2.51.1 and 2.56.0). The index has to have it too, since the step
    /// that stopped can have deleted it, and no earlier one of `steps` may touch it.
    async fn drop_had_already(
        git: &impl Git,
        steps: &[Step],
        hits: &mut Vec<Hit>,
    ) -> AppResult<()> {
        for (number, step) in steps.iter().enumerate() {
            let (Some(into), After::Tree(brings)) = (&step.into, &step.after) else {
                continue;
            };
            // No commit has what is only staged.
            let of_step = hits
                .iter()
                .filter(|hit| hit.step == number && !step.staged.contains(&hit.path));
            let mut had: BTreeSet<_> = of_step.map(|hit| hit.path.clone()).collect();
            for (path, _) in steps[..number].iter().flat_map(|step| &step.paths) {
                had.remove(path);
            }
            if had.is_empty() {
                continue;
            }
            let commit = match into {
                There::Index => None,
                There::Commit(into) => {
                    let [found] = commits(git, [into]).await?;
                    // Before the first commit it has nothing.
                    if found.is_none() {
                        continue;
                    }
                    found
                }
            };
            let in_commit = commit.as_deref().map(|commit| ("diff-tree", commit));
            for (verb, first) in in_commit.into_iter().chain([("diff-index", "--cached")]) {
                // Without a path git would list them all.
                if had.is_empty() {
                    break;
                }
                let what = ["--ignore-submodules=none", first, brings, "--"];
                let lead = [&[verb], &RAW[..], &what].concat();
                let specs: Vec<_> = had.iter().map(|path| literal(path)).collect();
                for args in in_portions(&lead, &specs) {
                    for line in raw_lines(&ask(git, &args, None).await?)? {
                        had.remove(&line.path);
                    }
                }
            }
            hits.retain(|hit| hit.step != number || !had.contains(&hit.path));
        }
        Ok(())
    }

    /// Git doesn't touch the paths that a sparse checkout leaves out. When it can't say which
    /// those are (`check-rules` came with 2.41), every hit stays. So does one in the place of a file
    /// that a merging step changes: where that file was deleted here, this is a conflict, and git
    /// writes the file all the same (measured, 2.51.1 and 2.56.0). A file it adds is left out. One
    /// that was staged there isn't, so git deletes it (measured, the same). Nor is a new file that
    /// a stash brings back.
    async fn drop_left_out(git: &impl Git, steps: &[Step], hits: &mut Vec<Hit>) {
        if !is_on(git, "core.sparseCheckout").await.unwrap_or(false) {
            return;
        }
        let paths: String = hits.iter().map(|hit| format!("{}\0", hit.path)).collect();
        let args = ["sparse-checkout", "check-rules", "-z"];
        if let Ok(kept) = ask(git, &args, Some(&paths)).await {
            let kept: HashSet<_> = kept.split_terminator('\0').collect();
            hits.retain(|hit| {
                let step = &steps[hit.step];
                let is_at_file = matches!(hit.what, What::File | What::InFolder(_));
                let can_conflict =
                    is_at_file && step.into.is_some() && step.changes.contains(&hit.path);
                let is_untracked = step.after == After::Untracked;
                let is_staged = step.staged.contains(&hit.path);
                let is_never_left_out = is_untracked || is_staged || step.ignores_sparse;
                is_never_left_out || can_conflict || kept.contains(hit.path.as_str())
            });
        }
    }

    #[derive(Clone)]
    enum Seen {
        /// A real one.
        Folder,
        Junction(Link),
        /// Or a symbolic link. Git does no harm there, nor where nothing is.
        File,
        Nothing,
    }

    /// What was seen so far, by its path below the top folder.
    #[derive(Default)]
    struct Known {
        seen: HashMap<String, Seen>,
        held: HashMap<String, Vec<Link>>,
    }

    /// The look at the disk. Follows no link but those it is told to take as folders, and looks at
    /// no place twice.
    pub(super) struct Eyes<'d> {
        disk: &'d Disk<'d>,
        top: PathBuf,
        known: Known,
    }

    type Unread = (PathBuf, io::Error);

    /// For each step by its number, the links that are folders to it.
    pub(super) type Through = HashSet<(usize, String)>;

    impl<'d> Eyes<'d> {
        /// `top` in its verbatim form.
        pub(super) fn new(disk: &'d Disk<'d>, top: PathBuf) -> Self {
            Self {
                disk,
                top,
                known: Known::default(),
            }
        }

        pub(super) fn hits(
            &mut self,
            steps: &[Step],
            through: &Through,
        ) -> Result<Vec<Hit>, Unread> {
            let mut hits = Vec::new();
            for (step, one) in steps.iter().enumerate() {
                let is_folder = |link: &Link| through.contains(&(step, link.at.clone()));
                for (path, will) in &one.paths {
                    let hit = |link, what| Hit {
                        link,
                        what,
                        path: path.clone(),
                        step,
                    };
                    match self.way_to(path, is_folder)? {
                        Seen::Folder => {}
                        Seen::Junction(link) => {
                            let what = match will {
                                // Git then takes away the link itself at most (measured, 2.51.1
                                // and 2.56.0).
                                Will::Gone if !self.is_held(path)? => continue,
                                Will::Gone => What::Deleted,
                                _ => What::Written,
                            };
                            hits.push(hit(link, what));
                            continue;
                        }
                        Seen::File | Seen::Nothing => continue,
                    }
                    if *will != Will::File {
                        continue;
                    }
                    match self.at(path)? {
                        Seen::Junction(link) => hits.push(hit(link, What::File)),
                        Seen::Folder => {
                            let links = self.links_in(path)?.into_iter();
                            hits.extend(links.map(|link| hit(link, What::InFolder(path.clone()))));
                        }
                        Seen::File | Seen::Nothing => {}
                    }
                }
            }
            Ok(hits)
        }

        /// The first thing on the way to `path` that is no folder, neither a real one nor a link
        /// that `is_folder` takes as one, else its folder.
        fn way_to(
            &mut self,
            path: &str,
            is_folder: impl Fn(&Link) -> bool,
        ) -> Result<Seen, Unread> {
            let mut links = 0;
            for (end, _) in path.match_indices('/') {
                match self.at(&path[..end])? {
                    Seen::Folder => {}
                    Seen::Junction(link) if is_folder(&link) => {
                        links += 1;
                        if links > LINKS_ON_A_WAY {
                            let said = "more links lead there than GitDesktop follows";
                            return Err((below(&self.top, &link.at), io::Error::other(said)));
                        }
                    }
                    other => return Ok(other),
                }
            }
            Ok(Seen::Folder)
        }

        /// Whether anything is at `path`, behind the links above it.
        fn is_held(&mut self, path: &str) -> Result<bool, Unread> {
            Ok(path.split('/').all(can_be) && !matches!(self.at(path)?, Seen::Nothing))
        }

        /// Those of `paths` where a folder is, or a junction, behind any link above them.
        fn with_a_folder(&mut self, paths: Vec<String>) -> Result<Vec<String>, Unread> {
            let mut with = Vec::new();
            for path in paths {
                if matches!(self.way_to(&path, |_| true)?, Seen::Folder)
                    && matches!(self.at(&path)?, Seen::Folder | Seen::Junction(_))
                {
                    with.push(path);
                }
            }
            Ok(with)
        }

        /// Those of `paths` with a junction there, above it, or in a folder there.
        fn near_a_link(&mut self, paths: Vec<String>) -> Result<Vec<String>, Unread> {
            let mut near = Vec::new();
            for path in paths {
                let seen = match self.way_to(&path, |_| false)? {
                    Seen::Folder => self.at(&path)?,
                    other => other,
                };
                let is_near = match seen {
                    Seen::Junction(_) => true,
                    Seen::Folder => !self.links_in(&path)?.is_empty(),
                    Seen::File | Seen::Nothing => false,
                };
                if is_near {
                    near.push(path);
                }
            }
            Ok(near)
        }

        /// Those of `paths` that are no file here, of the names that Windows can hold.
        fn without_a_file(&mut self, paths: Vec<String>) -> Result<Vec<String>, Unread> {
            let mut without = Vec::new();
            for path in paths {
                let is_file = matches!(self.way_to(&path, |_| false)?, Seen::Folder)
                    && matches!(self.at(&path)?, Seen::File);
                if !is_file && path.split('/').all(can_be) {
                    without.push(path);
                }
            }
            Ok(without)
        }

        /// The files that are where one of `paths` needs a folder.
        fn files_above(&mut self, paths: &[String]) -> Result<BTreeSet<String>, Unread> {
            let mut files = BTreeSet::new();
            for path in paths {
                for (end, _) in path.match_indices('/') {
                    match self.at(&path[..end])? {
                        Seen::Folder => continue,
                        Seen::File => files.insert(path[..end].to_string()),
                        Seen::Junction(_) | Seen::Nothing => false,
                    };
                    break;
                }
            }
            Ok(files)
        }

        /// Whether a folder is at one of `paths`, an empty one too.
        fn has_a_folder(&mut self, paths: &[String]) -> Result<bool, Unread> {
            for path in paths {
                if matches!(self.way_to(path, |_| false)?, Seen::Folder)
                    && matches!(self.at(path)?, Seen::Folder)
                {
                    return Ok(true);
                }
            }
            Ok(false)
        }

        /// What is at `path`, which has only folders above it, or links that are taken as such.
        fn at(&mut self, path: &str) -> Result<Seen, Unread> {
            if let Some(seen) = self.known.seen.get(path) {
                return Ok(seen.clone());
            }
            let place = below(&self.top, path);
            let name = path.rsplit('/').next().unwrap_or(path);
            let there = match can_be(name) {
                true => self.there(&place)?,
                false => None,
            };
            let seen = match there.map(|there| there.file_type()) {
                Some(kind) if kind.is_dir() => Seen::Folder,
                Some(kind) if kind.is_symlink() && is_junction(&place) => Seen::Junction(Link {
                    at: path.to_string(),
                    target: target_of(&place),
                }),
                Some(_) => Seen::File,
                None => Seen::Nothing,
            };
            self.known.seen.insert(path.to_string(), seen.clone());
            Ok(seen)
        }

        /// None = nothing is there. Any other failure is read again before it counts, as another
        /// program can hold a place for a moment.
        fn there(&self, place: &Path) -> Result<Option<std::fs::Metadata>, Unread> {
            let mut waits = WAITS_MS.into_iter();
            loop {
                match (self.disk.is_there)(place) {
                    Ok(there) => return Ok(Some(there)),
                    Err(e) if is_nothing(&e) => return Ok(None),
                    Err(e) => match waits.next() {
                        Some(ms) => (self.disk.wait)(ms),
                        None => return Err((place.to_path_buf(), e)),
                    },
                }
            }
        }

        /// The junctions in the folder at `path` that lead out of it.
        fn links_in(&mut self, path: &str) -> Result<Vec<Link>, Unread> {
            if let Some(links) = self.known.held.get(path) {
                return Ok(links.clone());
            }
            let folder = below(&self.top, path);
            let mut links = Vec::new();
            for link in links_out_of(self.disk, &folder)? {
                let inside = link.strip_prefix(&folder).unwrap_or(&link);
                let inside = inside.to_string_lossy().replace('\\', "/");
                links.push(Link {
                    at: format!("{path}/{inside}"),
                    target: target_of(&link),
                });
            }
            links.sort_by(|a, b| a.at.cmp(&b.at));
            self.known.held.insert(path.to_string(), links.clone());
            Ok(links)
        }

        /// The submodules that git moves along: those with a checkout in a real folder here.
        fn moved(&mut self, steps: &[Step]) -> Result<Vec<Moved>, Unread> {
            let mut moved = Vec::new();
            for step in steps {
                let Some(by_force) = step.moves_submodules else {
                    continue;
                };
                for (path, will) in &step.paths {
                    let Will::Submodule(to) = will else {
                        continue;
                    };
                    let is_real = matches!(self.way_to(path, |_| false)?, Seen::Folder)
                        && matches!(self.at(path)?, Seen::Folder);
                    let git = below(&self.top, path).join(".git");
                    if is_real && self.there(&git)?.is_some() {
                        moved.push(Moved {
                            path: path.clone(),
                            to: to.clone(),
                            by_force,
                        });
                    }
                }
            }
            Ok(moved)
        }
    }

    /// Whether Windows can hold a name. A tree from Linux can have others, and one with a colon
    /// would open a stream of another file.
    fn can_be(name: &str) -> bool {
        !name.contains(|c: char| c < ' ' || r#"<>:"|?*\"#.contains(c))
    }

    /// Whether a failed look says that nothing is there, for a name that is too long too.
    fn is_nothing(e: &io::Error) -> bool {
        use io::ErrorKind::{InvalidFilename, NotADirectory, NotFound};
        const INVALID_NAME: i32 = 123;
        matches!(e.kind(), NotFound | NotADirectory | InvalidFilename)
            || e.raw_os_error() == Some(INVALID_NAME)
    }
}

/// Without links to look for, a folder that isn't there is no obstacle either.
#[cfg(test)]
mod everywhere {
    use super::{
        adding, refuse, refuse_elsewhere, refuse_with, take_out, take_out_with, Git, Writes,
    };
    use crate::error::{AppError, AppResult};
    use crate::git::runner::GitOutput;

    struct Never;

    impl Git for Never {
        async fn run(&self, args: &[&str], _input: Option<&str>) -> AppResult<GitOutput> {
            panic!("git was asked: {args:?}");
        }
    }

    #[tokio::test]
    async fn only_windows_has_links_to_look_for() {
        let gone = tempfile::tempdir().unwrap().path().join("gone");
        let gone = gone.to_string_lossy();
        let writes = [Writes::Undo];
        let switched = refuse(&gone, "Switch", &writes).await;
        let pulled = refuse_elsewhere(&gone, "Pull", &writes).await;
        let discarded = take_out(&gone, "Discard", &writes).await;
        let answered = [switched.is_ok(), pulled.is_ok(), discarded.is_ok()];
        assert_eq!(answered, [cfg!(not(windows)); 3]);
        if let Ok(taken) = discarded {
            assert!(taken.is_empty() && !taken.took(gone.as_ref().as_ref()));
            assert_eq!(taken.put_back().await, Vec::<String>::new());
        }
        if cfg!(not(windows)) {
            let answer = refuse_with(&Never, &gone, "Pull", &writes).await;
            assert!(answer.is_ok());
            let taken = take_out_with(&Never, &gone, "Discard", &writes).await;
            taken.ok().unwrap().done();
        }
    }

    #[test]
    fn what_is_added_to_an_error_stands_below_its_own_words() {
        let io = || std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let git = |stderr: &str| AppError::Git {
            code: 1,
            stderr: stderr.to_string(),
        };
        let below = ["one".to_string(), "two".to_string()];
        let cases = [
            (git("fatal: no\n"), "Git", "fatal: no"),
            (git(""), "Git", "git exited with code 1"),
            (AppError::Command("said".into()), "Command", "said"),
            (AppError::Io(io()), "Io", "io error: denied"),
            (
                AppError::InvalidArgument("no".into()),
                "InvalidArgument",
                "invalid argument: no",
            ),
            (
                AppError::Timeout(3),
                "Command",
                "git operation timed out after 3s",
            ),
        ];
        for (err, kind, first) in cases {
            let told = adding(err, &below);
            assert!(format!("{told:?}").starts_with(kind), "{told:?}");
            assert_eq!(told.to_string(), format!("{first}\none\ntwo"));
        }
        let same = adding(AppError::Timeout(3), &[]);
        assert!(matches!(same, AppError::Timeout(3)));
    }
}
