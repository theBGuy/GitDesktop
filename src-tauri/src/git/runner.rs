use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::process::Command;
use tokio::sync::OnceCell;

use crate::error::{AppError, AppResult};
use crate::proc_tree::TreeGuard;
use crate::state::{AppState, HolderSlot, LockDomain};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// Hang guard for git that tests run, as a per-spawn budget or an outer bound around
/// product calls; not a contract. Headroom over `DEFAULT_TIMEOUT` so ordinary machine
/// load does not fail a fixture step; a wedged child still fails the test.
#[cfg(test)]
pub(crate) const TEST_GIT_HANG_GUARD: Duration = Duration::from_secs(120);
/// The env `run_git_spawn` applies to every git child of a test build, so git run
/// through it discovers no system, global or XDG config. A test that spawns git
/// itself calls `.test_git_env()` ([`TestGitEnv`]); without it that git reads the
/// developer's config. The NOSYSTEM pair closes the system config and attributes,
/// `GIT_CONFIG_GLOBAL` the global config file, and `XDG_CONFIG_HOME` the default
/// global ignore and attributes files. A caller's own pairs are applied after these
/// and win, so a test that needs global config passes its own `GIT_CONFIG_GLOBAL`
/// file per call; the runner refuses a `config --global` write without one. Git for
/// Windows reads `/dev/null` there as an empty file and fails a write with "could not
/// lock config file", creating nothing, when the drive has no `\dev` folder
/// (measured, 2.51.1). The `GIT_CONFIG_COUNT` triple lets submodule fixtures clone from a
/// local path, which git refuses by default (`fatal: transport 'file' not allowed`): the
/// refusal lives in the child git, which no repository config reaches, while git hands
/// these variables on to the clones a submodule command starts (it drops the count for the
/// far side of a local transport; measured). Production code must never add the setting.
/// No test sets a `GIT_CONFIG_*` variable on the process, since that changes the config
/// other running tests read mid-operation. The runner then removes
/// [`TEST_GIT_ENV_REMOVED`]: `GIT_CONFIG` has no neutral value (an empty one fails every
/// `git config` read) and `GIT_CONFIG_PARAMETERS` would inject a parent `git -c`'s keys.
/// The repository variables (git(1) ENVIRONMENT "The Git Repository", plus the
/// `GIT_PREFIX` and `GIT_QUARANTINE_PATH` git exports to hooks) would aim a test's git
/// at another repository. Both lists stay private so every test git takes them through
/// [`TestGitEnv`].
#[cfg(test)]
const TEST_GIT_ENV: [(&str, &str); 7] = [
    ("GIT_CONFIG_NOSYSTEM", "1"),
    ("GIT_ATTR_NOSYSTEM", "1"),
    ("GIT_CONFIG_GLOBAL", "/dev/null"),
    ("XDG_CONFIG_HOME", "/dev/null"),
    ("GIT_CONFIG_COUNT", "1"),
    ("GIT_CONFIG_KEY_0", "protocol.file.allow"),
    ("GIT_CONFIG_VALUE_0", "always"),
];
/// Inherited config and repository redirects removed from every test-build git spawned
/// through the runner or [`TestGitEnv`], after [`TEST_GIT_ENV`] and before the caller's
/// pairs. Bound: git's `local_repo_env` at v2.51.1 minus `GIT_CONFIG_COUNT`, plus
/// `GIT_TEMPLATE_DIR` and the names below it; the author and committer ones are there because
/// they outrank every config a test sets. `GIT_CONFIG_COUNT` is absent because
/// [`TEST_GIT_ENV`] sets it; `GIT_CEILING_DIRECTORIES` stays because it only narrows
/// discovery and a site sets it before `.test_git_env()`.
#[cfg(test)]
const TEST_GIT_ENV_REMOVED: [&str; 25] = [
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_SHALLOW_FILE",
    "GIT_TEMPLATE_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_INDEX_VERSION",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_DEFAULT_HASH",
    "GIT_DEFAULT_REF_FORMAT",
    "GIT_PREFIX",
    "GIT_QUARANTINE_PATH",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
];
/// Gives a test-build git the hermetic env: `TEST_GIT_ENV`'s pairs, then
/// `TEST_GIT_ENV_REMOVED`'s removals. Call it before the site's own `.env`s, which win.
#[cfg(test)]
pub(crate) trait TestGitEnv {
    fn test_git_env(&mut self) -> &mut Self;
}
#[cfg(test)]
impl TestGitEnv for std::process::Command {
    fn test_git_env(&mut self) -> &mut Self {
        self.envs(TEST_GIT_ENV);
        for key in TEST_GIT_ENV_REMOVED {
            self.env_remove(key);
        }
        self
    }
}
#[cfg(test)]
impl TestGitEnv for Command {
    fn test_git_env(&mut self) -> &mut Self {
        self.as_std_mut().test_git_env();
        self
    }
}
pub const NETWORK_TIMEOUT: Duration = Duration::from_secs(600);
/// Adding and removing a worktree both write or delete a whole checkout, so their
/// cost is proportional to the tree rather than fixed. A node_modules-scale
/// worktree exceeds the default budget by a wide margin on Windows, and the kill
/// lands mid-materialize or mid-delete — leaving exactly the half-state the
/// registered/prunable reconciliation in `git::worktree` then has to clean up.
/// Commit, cherry-pick and revert runs that wait for the user's hooks take it too.
pub const WORKTREE_OP_TIMEOUT: Duration = Duration::from_secs(600);

/// How long a run whose git has exited waits for its output pipes to end. A process git
/// started and left running can still hold one: a hook's, an alias's, a helper, an ssh
/// master. The grace gives an output filter (`tee`) time to finish, and starts after git's
/// budget, so it never turns an exit into a timeout.
const HELD_PIPE_GRACE: Duration = Duration::from_secs(2);

/// How long each read may take once [`HELD_PIPE_GRACE`] is used up. Bytes git wrote are
/// already in the pipe, so this only has to outlast the start of a read.
const LATE_READ_LIMIT: Duration = Duration::from_millis(250);

/// How long a caller waits for the working-tree or worktree-admin lock before
/// reporting [`AppError::Busy`]. Short on purpose, though a commit waiting for a hook,
/// or a merge, can hold one for its whole `WORKTREE_OP_TIMEOUT`: the user is told what
/// they are queued behind rather than watching a spinner.
pub(crate) const LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

/// The same bound for the network domain, where a legitimate holder is a transfer
/// whose own budget is `NETWORK_TIMEOUT` — a wait of a minute is still ordinary.
pub(crate) const NETWORK_LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(60);

/// The holder label for a hold whose operation has no better name.
pub(crate) const DEFAULT_HOLDER: &str = "another Git operation";

/// A held domain lock, which publishes its holder's label for as long as it lives
/// so a waiter that times out can name what it lost to.
#[derive(Debug)]
pub(crate) struct RepoLockGuard {
    _guard: tokio::sync::OwnedMutexGuard<()>,
    holder: HolderSlot,
}

impl Drop for RepoLockGuard {
    fn drop(&mut self) {
        *self.holder.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

/// Publish `label` as the domain's holder and wrap the guard, so the label is
/// cleared on every release path.
fn hold(
    domain: &LockDomain,
    guard: tokio::sync::OwnedMutexGuard<()>,
    label: &'static str,
) -> RepoLockGuard {
    let holder = domain.holder_slot();
    *holder.lock().unwrap_or_else(|p| p.into_inner()) = Some(label);
    RepoLockGuard {
        _guard: guard,
        holder,
    }
}

/// Wait up to `bound` for `domain`, labelling the hold `label`. On expiry the
/// CURRENT holder's label rides the error, so the user reads what they are waiting
/// for instead of watching an unbounded hang.
///
/// `bound` is a parameter rather than a constant so tests can pass
/// `Duration::ZERO`: `tokio::time::timeout` polls its inner future first, so a zero
/// budget still succeeds against a FREE lock and fails immediately against a held
/// one — free/held is decided by the lock, never by scheduling.
pub(crate) async fn acquire_repo_lock(
    domain: &LockDomain,
    bound: Duration,
    label: &'static str,
) -> AppResult<RepoLockGuard> {
    match tokio::time::timeout(bound, domain.lock().lock_owned()).await {
        Ok(guard) => Ok(hold(domain, guard, label)),
        Err(_) => Err(AppError::Busy {
            holder: domain.holder_label().unwrap_or(DEFAULT_HOLDER).to_string(),
        }),
    }
}

/// Wait indefinitely for `domain`. For the holds a user never initiated (agent
/// session turns) and the ones that ARE the long operation: erroring there would
/// only move the failure, so they queue.
pub(crate) async fn acquire_repo_lock_unbounded(
    domain: &LockDomain,
    label: &'static str,
) -> RepoLockGuard {
    let guard = domain.lock().lock_owned().await;
    hold(domain, guard, label)
}

/// Take `domain` only if it is free right now. `None` means someone else holds it
/// and the caller's work is skippable — never a queue.
pub(crate) fn try_acquire_repo_lock(
    domain: &LockDomain,
    label: &'static str,
) -> Option<RepoLockGuard> {
    let guard = domain.lock().try_lock_owned().ok()?;
    Some(hold(domain, guard, label))
}

/// How a git subcommand is named to the NEXT caller waiting on the same domain.
/// The user's word for the operation, not git's — this text lands in a toast.
///
/// Compound holds pass their own label instead (`"a history rewrite"`,
/// `"a submodule change"`), since the sequence is what the user did, not any one
/// of its commands.
pub(crate) fn holder_label(subcommand: &str) -> &'static str {
    match subcommand {
        "commit" => "a commit",
        // `apply` reaches this runner only as diff.rs's hunk stage/unstage/discard,
        // which the user knows as staging — never as a standalone patch tool.
        "add" | "apply" => "a staging operation",
        "restore" => "a file restore",
        // git::submodule's paths hold the working-tree lock themselves under
        // their own labels; the arm keeps a future submodule argv from being
        // mislabeled.
        "submodule" => "a submodule update",
        "checkout" | "switch" => "a checkout",
        "stash" => "a stash operation",
        "worktree" => "a worktree operation",
        "branch" => "a branch update",
        "merge" => "a merge",
        "rebase" => "a rebase",
        "cherry-pick" => "a cherry-pick",
        "revert" => "a revert",
        "reset" => "a reset",
        "pull" => "a pull",
        "push" => "a push",
        "fetch" => "a fetch",
        // `remote set-head --auto` — a real network call holding the network domain.
        "remote" => "a remote change",
        _ => DEFAULT_HOLDER,
    }
}

/// The subcommand in an argv that may open with `-c key=value` config pairs
/// (`op_continue`'s `core.editor`, the forge pushes' credential entries), which
/// would otherwise label every one of those holds generically.
pub(crate) fn subcommand_of<'a>(args: &[&'a str]) -> &'a str {
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if *arg == "-c" {
            rest.next();
        } else if !arg.starts_with('-') {
            return arg;
        }
    }
    ""
}

pub struct GitOutput {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub code: i32,
}

impl GitOutput {
    pub fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    /// [`run_git`]'s verdict over a raw run: a non-zero exit is [`AppError::Git`]
    /// carrying stderr alone.
    pub(crate) fn exit_verdict(self) -> AppResult<Self> {
        if self.code != 0 {
            return Err(AppError::Git {
                code: self.code,
                stderr: self.stderr,
            });
        }
        Ok(self)
    }

    /// The text describing a non-zero exit: stderr, or stdout when stderr is
    /// EMPTY. Correct only for the families that report on stdout ALONE — a
    /// conflicted merge or `stash pop` (measured, git 2.51.1) — where an error
    /// carrying that empty stderr renders as "git exited with code N". Anything
    /// that splits ONE report across both streams needs
    /// [`full_failure_text`](Self::full_failure_text) instead.
    pub fn failure_text(&self) -> String {
        let stderr = self.stderr.trim();
        if stderr.is_empty() {
            self.stdout_lossy().trim().to_string()
        } else {
            stderr.to_string()
        }
    }

    /// Both halves of a non-zero exit, stderr first and stdout below it, each
    /// omitted when empty.
    ///
    /// [`failure_text`](Self::failure_text) substitutes rather than combines, so
    /// it is a silent no-op wherever git splits ONE report across both streams:
    /// a conflicted revert/cherry-pick/rebase puts its diagnostic on stderr and
    /// its `CONFLICT (…)` file list on stdout, and a merge-mode `pull` puts the
    /// fetch summary on stderr and the whole merge verdict on stdout (measured,
    /// git 2.51.1). Dropping either half is data loss at the moment the user is
    /// deciding how to resolve.
    ///
    /// stderr leads because the frontend reads line 1 alone: `ROLLBACK_VERDICTS`
    /// and `firstMeaningfulLine` (`src/lib/error-summary.ts`), and the rollback
    /// funnels in `git::ops` prepend their verdict above whatever this returns.
    /// `strip_eol_warnings` runs over the stdout half too — the runner filters
    /// only stderr, so autocrlf advisories would otherwise ride into Details.
    ///
    /// One consequence to know: git's sequencer status stdout can carry
    /// `(all conflicts fixed: run "git cherry-pick --continue")`, which matches
    /// the frontend's `OP_ADVICE`, so combining the streams puts stdout advice
    /// within reach of the summary scanner.
    pub fn full_failure_text(&self) -> String {
        let stdout = strip_eol_warnings(&self.stdout_lossy());
        [self.stderr.trim(), stdout.trim()]
            .into_iter()
            .filter(|half| !half.is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// The resolved `git` binary, memoized for the process lifetime.
///
/// `run_git_spawn` is the base of the whole git call stack (status, diffs,
/// history, staging — all firing continuously as the user works), and a packaged
/// GUI app on macOS doesn't inherit the user's shell PATH. So we resolve `git`
/// the way the About screen does (`crate::agent::resolve_named`: PATH + known
/// install dirs + a macOS/Linux login-shell fallback / the live Windows registry
/// PATH) rather than a bare `Command::new("git")`, which finds nothing when the app
/// is launched from Finder/Dock.
///
/// The result is cached because resolving isn't free: the login-shell fallback
/// (for a git install outside `candidate_dirs()`, e.g. MacPorts `/opt/local/bin`)
/// spawns `$SHELL -lic` with a 20s timeout, and re-running it on every git call
/// would serialize the whole app behind it. Only a *successful* resolution is
/// cached — `get_or_try_init` leaves the cell empty on error — so a git installed
/// after launch is still picked up on the next call, unless only the login shell
/// can find it: the resolver remembers that shell's miss (macOS/Linux) until
/// the process restarts, or in the app until About > Re-check.
static GIT_BIN: OnceCell<PathBuf> = OnceCell::const_new();

pub(crate) async fn git_bin() -> AppResult<PathBuf> {
    GIT_BIN
        .get_or_try_init(|| async {
            crate::agent::resolve_named(&["git"], None)
                .await
                .ok_or(AppError::GitNotFound)
        })
        .await
        .cloned()
}

/// Runs git and returns the raw output regardless of exit code.
/// Only spawn failures and timeouts are errors.
pub async fn run_git_raw(
    repo_path: Option<&str>,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    run_git_raw_input(repo_path, args, None, timeout).await
}

/// Like `run_git_raw`, but optionally feeds `input` to git's stdin
/// (e.g. a patch for `git apply -`).
pub async fn run_git_raw_input(
    repo_path: Option<&str>,
    args: &[&str],
    input: Option<&str>,
    timeout: Duration,
) -> AppResult<GitOutput> {
    run_git_raw_input_bytes(repo_path, args, input.map(str::as_bytes), timeout).await
}

/// [`run_git_raw_input`] over a stdin that need not be text. Callers whose input
/// carries PATH bytes want this: git's path handling is byte-domain, so a name
/// that is not valid UTF-8 has no `&str` spelling that reaches git unchanged.
pub async fn run_git_raw_input_bytes(
    repo_path: Option<&str>,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
) -> AppResult<GitOutput> {
    git_call(repo_path, args, input, &[], timeout).await
}

/// [`run_git_raw`] with extra environment pairs set on the git process, after the
/// runner's own. A rebase pins GIT_SEQUENCE_EDITOR and GIT_EDITOR here because env
/// vars outrank any `-c` editor config; git exports both to every exec line and hook
/// the rebase runs, so only GIT_EDITOR=true makes an editor launch there a no-op.
pub(crate) async fn run_git_raw_env(
    repo_path: Option<&str>,
    args: &[&str],
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<GitOutput> {
    git_call(repo_path, args, None, envs, timeout).await
}

/// [`run_git_raw_input`] with extra environment pairs, set after the runner's own.
pub(crate) async fn run_git_raw_input_env(
    repo_path: Option<&str>,
    args: &[&str],
    input: Option<&str>,
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<GitOutput> {
    git_call(repo_path, args, input.map(str::as_bytes), envs, timeout).await
}

/// Every public runner's one way to [`run_git_spawn`]. A call on a container session's
/// folder, which is untrusted input to git, takes [`container_worktree`]'s hardened form;
/// one in a checkout the app made out of sight takes [`hidden_checkout`]'s; any other runs with
/// the caller's own arguments and nothing added.
///
/// [`container_worktree`]: crate::git::container_worktree
/// [`hidden_checkout`]: crate::git::hidden_checkout
async fn git_call(
    repo_path: Option<&str>,
    args: &[&str],
    input: Option<&[u8]>,
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<GitOutput> {
    // Boxed so an ordinary call's future doesn't carry the hardened one's size.
    if let Some(call) = crate::git::container_worktree::container_call(repo_path, args, envs)? {
        return Box::pin(call.run(input, timeout)).await;
    }
    match crate::git::hidden_checkout::hidden_call(repo_path, args) {
        None => run_git_spawn(repo_path, args, input, envs, timeout).await,
        Some(call) => Box::pin(call.run(input, envs, timeout)).await,
    }
}

/// Test builds panic before spawning a `config --global` write that `TEST_GIT_ENV`
/// would aim at `/dev/null` (as root on unix it replaces the device with a regular
/// file). A panic, not an Err, because product code under test may swallow an Err.
/// The check is [`writes_global_config`].
#[cfg(test)]
fn refuse_global_config_write(args: &[&str], envs: &[(&str, &str)]) {
    assert!(
        !writes_global_config(args, envs),
        "tests never write the global git config through the runner (TEST_GIT_ENV points \
         it at /dev/null): pass a GIT_CONFIG_GLOBAL file of the test's own; {args:?}"
    );
}

/// Whether `args` run `git config` against the global file without a caller-owned one.
/// Past the top-level options and the separate values of `-c`, `-C`, `--git-dir`,
/// `--work-tree`, `--namespace`, `--config-env` and `--super-prefix`, the subcommand
/// must be `config`. A subcommand word (`get`, `set`, ...) counts only directly after
/// it, as in git, which reads one anywhere later as an old-style key or section name.
/// Only the options after `config` (or after its word) up to the first positional or
/// `--` count, each valued one taking the next token as its value; later tokens are
/// operands. `--global` or a prefix of it down to `--gl` selects the global file, and
/// only a `get` or `list` word, or with no word a dashed read option, reads: anything
/// else is a write, the one-key read (`config --global user.name`) included. A caller's
/// last `GIT_CONFIG_GLOBAL` pair exempts it unless it names `/dev/null`; the name
/// ignores ASCII case on Windows.
#[cfg(test)]
fn writes_global_config(args: &[&str], envs: &[(&str, &str)]) -> bool {
    const VALUED: [&str; 7] = [
        "-c",
        "-C",
        "--git-dir",
        "--work-tree",
        "--namespace",
        "--config-env",
        "--super-prefix",
    ];
    const WORDS: [&str; 7] = [
        "list",
        "get",
        "set",
        "unset",
        "rename-section",
        "remove-section",
        "edit",
    ];
    const DASHED_READS: [&str; 8] = [
        "--get",
        "--get-all",
        "--get-regexp",
        "--get-urlmatch",
        "--get-color",
        "--get-colorbool",
        "--list",
        "-l",
    ];
    // `git config -h` (2.51.1) across its modes: the options that take a separate value.
    const CONFIG_VALUED: [&str; 9] = [
        "--file",
        "-f",
        "--blob",
        "--type",
        "-t",
        "--default",
        "--comment",
        "--value",
        "--url",
    ];
    let mut tokens = args.iter().copied();
    loop {
        match tokens.next() {
            Some(t) if VALUED.contains(&t) => {
                tokens.next();
            }
            Some(t) if t.starts_with('-') => {}
            Some("config") => break,
            _ => return false,
        }
    }
    let after: Vec<&str> = tokens.collect();
    let word = after.first().copied().filter(|w| WORDS.contains(w));
    let mut read = Vec::new();
    let mut rest = after[usize::from(word.is_some())..].iter().copied();
    while let Some(t) = rest.next() {
        if t == "--" || !t.starts_with('-') {
            break;
        }
        if CONFIG_VALUED.contains(&t) {
            rest.next();
        }
        read.push(t);
    }
    let global = read
        .iter()
        .any(|t| t.len() >= "--gl".len() && "--global".starts_with(t));
    let reads = match word {
        Some(w) => ["get", "list"].contains(&w),
        None => read.iter().any(|t| DASHED_READS.contains(t)),
    };
    // `Command::envs` hands the child the last pair of a name, so that pair decides.
    let own_file = envs
        .iter()
        .rev()
        .find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case("GIT_CONFIG_GLOBAL")
            } else {
                *k == "GIT_CONFIG_GLOBAL"
            }
        })
        .is_some_and(|(_, v)| *v != "/dev/null");
    global && !reads && !own_file
}

#[cfg(windows)]
tokio::task_local! {
    /// Set by [`ending_with_its_tree`].
    static ENDS_WITH_ITS_TREE: ();
}

/// Runs `git` so that a git that exits with anything but success takes the rest of its job
/// with it. Git for Windows' `git.exe` on PATH only starts the real one, so when it alone is
/// ended that one goes on deleting, and must not once a link in its way is back.
#[cfg(windows)]
pub(super) async fn ending_with_its_tree<T>(git: impl std::future::Future<Output = T>) -> T {
    ENDS_WITH_ITS_TREE.scope((), git).await
}

/// The one spawn path under every raw runner. An abandoned run (a timeout, a failed
/// wait) kills git's whole process tree on both platforms (`TreeGuard`), and so does a
/// failed one in `ending_with_its_tree`. Any other run ends with git: a process left
/// holding git's output lives on and delays the return only by what [`Drain::settle`]
/// allows. Only [`git_call`] and the hardened calls it hands over spawn through this.
pub(super) async fn run_git_spawn(
    repo_path: Option<&str>,
    args: &[&str],
    input: Option<&[u8]>,
    envs: &[(&str, &str)],
    timeout: Duration,
) -> AppResult<GitOutput> {
    // A zero budget refuses before spawning — no production caller passes one (they
    // all use a *_TIMEOUT constant), and it makes the tests' `Duration::ZERO` seam
    // deterministic: a nonzero expired budget loses the race to a fast child (Linux).
    if timeout.is_zero() {
        return Err(AppError::Timeout(0));
    }
    #[cfg(test)]
    refuse_global_config_write(args, envs);
    #[cfg(test)]
    let _ = GIT_SPAWN_LOG.try_with(|log| log(args));
    #[cfg(test)]
    let expiry = GIT_RUN_EXPIRY
        .try_with(|expiry| expiry(args))
        .ok()
        .flatten();
    let git = git_bin().await?;
    let mut cmd = Command::new(&git);
    // Also covers the credential helpers git spawns in turn, and puts the login-shell
    // PATH on hooks, filter drivers, ssh and by-name helpers.
    crate::agent::sanitize_child_env(&mut cmd);
    // A launch environment's `GIT_CONFIG` would narrow every `git config` read to one file,
    // hiding the scopes git itself applies to the merges the app guards.
    cmd.env_remove("GIT_CONFIG");
    // Git for Windows gates long-path support on core.longpaths — the OS
    // LongPathsEnabled flag alone is not enough (probe-proven). Per-invocation so
    // the user's own git config is never mutated; other platforms ignore the key.
    // Diff section keying (diff split, AI ignore) needs literal `a/` `b/` headers, so
    // the prefix keys are pinned over diff.noprefix / custom / mnemonic user config.
    cmd.args([
        "-c",
        "core.quotePath=false",
        "-c",
        "color.ui=false",
        "-c",
        "core.longpaths=true",
        "-c",
        "diff.noprefix=false",
        "-c",
        "diff.srcPrefix=a/",
        "-c",
        "diff.dstPrefix=b/",
        "-c",
        "diff.mnemonicPrefix=false",
        // Machine-read log/show output must not carry signature text; an explicit
        // `--show-signature` on the command line still overrides it.
        "-c",
        "log.showSignature=false",
    ]);
    cmd.args(args);
    if let Some(repo) = repo_path {
        cmd.current_dir(repo);
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C");
    // Before the caller's pairs, which win over it.
    #[cfg(test)]
    cmd.test_git_env();
    #[cfg(test)]
    let _ = TEST_GLOBAL_CONFIG.try_with(|file| {
        cmd.env("GIT_CONFIG_GLOBAL", file);
    });
    cmd.envs(envs.iter().copied());
    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    TreeGuard::prepare(&mut cmd);
    cmd.kill_on_drop(true);

    // `git_bin()` already confirmed the binary exists, so a spawn-time NotFound
    // means the memoized path went stale mid-session (git moved/removed) — still
    // "git not found" to the user; anything else is a genuine I/O error.
    let spawn_err = |e: std::io::Error| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppError::GitNotFound
        } else {
            AppError::Io(e)
        }
    };
    let run = async {
        let mut child = cmd.spawn().map_err(spawn_err)?;
        // Declared after `child`, so on an abandoned run it drops (and kills) while
        // the unreaped leader still holds the group id.
        let guard = TreeGuard::arm(&child);

        // git interleaves reading stdin with writing stdout, so the write and both
        // drains have to run CONCURRENTLY: writing all of stdin first wedges as soon
        // as git's output fills its pipe buffer — git stops reading, our write
        // blocks behind it, and the whole exchange dies on the timeout below.
        // Local futures rather than `tokio::spawn`, because `input` is borrowed and
        // a `'static` copy would clone a multi-MB patch on every hunk stage.
        let stdin_pipe = child.stdin.take();
        let mut stdout = Drain::new(child.stdout.take().expect("stdout was piped"));
        let mut stderr = Drain::new(child.stderr.take().expect("stderr was piped"));
        // A process git leaves running keeps git's output open, so git's own exit ends
        // the run too; an unfinished stdin write is dropped then, since nobody reads it.
        let (written, exited) = tokio::select! {
            biased;
            written = exchange(stdin_pipe, input, &mut stdout, &mut stderr) => (written, None),
            exited = child.wait() => (Ok(()), Some(exited)),
        };

        // The child's own verdict outranks a failed stdin write: that write fails
        // almost exclusively as a broken pipe from git exiting early, and git's
        // stderr and exit code are what say why. The write error surfaces only when
        // there is no child result to report instead.
        let reaped = match exited {
            Some(exited) => exited,
            None => match stdout.take_error().or_else(|| stderr.take_error()) {
                Some(e) => Err(e),
                None => child.wait().await,
            },
        };
        let status = match reaped {
            Ok(status) => status,
            // Abandoned without a reaped child, so the guard stays ARMED (see `disarm`).
            Err(e) => return Err(AppError::Io(written.err().unwrap_or(e))),
        };
        // Before any further await: a reaped leader no longer pins its group id.
        #[cfg(not(windows))]
        guard.disarm();
        #[cfg(windows)]
        match !status.success() && ENDS_WITH_ITS_TREE.try_with(|()| ()).is_ok() {
            true => guard.kill(),
            false => guard.disarm(),
        }
        Ok((stdout, stderr, status))
    };
    // The expiry is polled first, so one already complete ends the run before its spawn;
    // a later one drops the run with its guard armed, as the timeout below does.
    #[cfg(test)]
    let run = async {
        let Some(expiry) = expiry else {
            return run.await;
        };
        tokio::select! {
            biased;
            () = expiry => Err(AppError::Timeout(timeout.as_secs())),
            out = run => out,
        }
    };
    let (mut stdout, mut stderr, status) = tokio::time::timeout(timeout, run)
        .await
        .map_err(|_| AppError::Timeout(timeout.as_secs()))??;
    tokio::join!(
        stdout.settle(HELD_PIPE_GRACE, LATE_READ_LIMIT),
        stderr.settle(HELD_PIPE_GRACE, LATE_READ_LIMIT)
    );
    let (stdout, stderr) = (stdout.finish(), stderr.finish());
    Ok(GitOutput {
        stdout: stdout?,
        stderr: strip_eol_warnings(&String::from_utf8_lossy(&stderr?)),
        code: status.code().unwrap_or(-1),
    })
}

/// One of git's output pipes with what was read from it so far. The bytes live here and
/// each read is cancel-safe, so dropping one halfway loses none of them.
struct Drain<R> {
    pipe: R,
    read: Vec<u8>,
    /// The end of the pipe, or the error that ended the reading.
    ended: Option<std::io::Result<()>>,
}

impl<R: tokio::io::AsyncRead + Unpin> Drain<R> {
    /// The room each read gets at least; `read_buf` alone would start at 64 bytes.
    const ROOM: usize = 8 * 1024;

    /// The late reads [`settle`](Self::settle) makes at most. The buffer doubles as it
    /// fills, so they empty a full pipe: usually 64 KiB, but a hook's program can raise its
    /// Linux pipe to 1 MiB without privileges (`pipe-max-size`).
    const LATE_READS: usize = 16;

    fn new(pipe: R) -> Self {
        Self {
            pipe,
            read: Vec::new(),
            ended: None,
        }
    }

    async fn read_once(&mut self) {
        use tokio::io::AsyncReadExt;

        self.read.reserve(Self::ROOM);
        match self.pipe.read_buf(&mut self.read).await {
            Ok(0) => self.ended = Some(Ok(())),
            Ok(_) => {}
            Err(e) => self.ended = Some(Err(e)),
        }
    }

    /// Reads until the pipe ends or fails; returns at once when it already has.
    async fn fill(&mut self) {
        while self.ended.is_none() {
            self.read_once().await;
        }
    }

    /// Reads on after git's exit. One deadline over all of it would drop bytes git wrote when
    /// this task isn't polled for `grace` (a busy runtime, a computer that slept), so past
    /// `grace` each read gets `late` of its own: the first to bring nothing ends the reading,
    /// and their count bounds a process that keeps writing.
    async fn settle(&mut self, grace: Duration, late: Duration) {
        use tokio::time::{timeout, Instant};

        let until = Instant::now() + grace;
        let mut late_reads = 0;
        while self.ended.is_none() && late_reads < Self::LATE_READS {
            let left = until.saturating_duration_since(Instant::now());
            let read = self.read_once();
            // `timeout` polls the read before its limit, so a finished read always counts.
            if !left.is_zero() {
                let _ = timeout(left, read).await;
            } else if timeout(late, read).await.is_ok() {
                late_reads += 1;
            } else {
                break;
            }
        }
    }

    fn take_error(&mut self) -> Option<std::io::Error> {
        self.ended.take_if(|ended| ended.is_err())?.err()
    }

    /// What was read. A pipe that is still open is read on to its end in a detached task
    /// that throws the bytes away: closing it would break the next write of the process
    /// holding it, which a terminal never does.
    fn finish(self) -> std::io::Result<Vec<u8>>
    where
        R: Send + 'static,
    {
        let Self {
            mut pipe,
            read,
            ended,
        } = self;
        match ended {
            Some(ended) => ended.map(|()| read),
            None => {
                tokio::spawn(async move {
                    let _ = tokio::io::copy(&mut pipe, &mut tokio::io::sink()).await;
                });
                Ok(read)
            }
        }
    }
}

/// `run_git_spawn`'s stdin write and output drains, generic over the pipes so the
/// concurrency contract is testable over in-memory streams without spawning git.
/// Returns the write's result; each drain keeps its own.
async fn exchange<W, O, E>(
    stdin_pipe: Option<W>,
    input: Option<&[u8]>,
    stdout: &mut Drain<O>,
    stderr: &mut Drain<E>,
) -> std::io::Result<()>
where
    W: tokio::io::AsyncWrite + Unpin,
    O: tokio::io::AsyncRead + Unpin,
    E: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncWriteExt;

    let write = async move {
        let (Some(mut pipe), Some(bytes)) = (stdin_pipe, input) else {
            return Ok(());
        };
        let written = pipe.write_all(bytes).await;
        // Close the pipe the moment the write ends (error path included) so
        // git sees EOF while the drains still poll — `--stdin` blocks forever
        // without it; the explicit drop pins that close point across refactors.
        drop(pipe);
        written
    };
    let (written, (), ()) = tokio::join!(write, stdout.fill(), stderr.fill());
    written
}

/// With core.autocrlf on, git emits a "LF will be replaced by CRLF the next
/// time Git touches it" advisory for every touched file. It's harmless noise
/// that bloats error toasts (and rides along when a command genuinely fails),
/// so drop those lines — and the CRLF→LF variant — from captured stderr.
fn strip_eol_warnings(stderr: &str) -> String {
    stderr
        .lines()
        .filter(|line| !is_eol_warning(line))
        .collect::<Vec<_>>()
        .join("\n")
}

fn is_eol_warning(line: &str) -> bool {
    line.contains("will be replaced by CRLF")
        || line.contains("will be replaced by LF")
        || line.contains("original line endings in your working directory")
}

/// Runs git, treating any non-zero exit code as an error carrying stderr.
pub async fn run_git(
    repo_path: Option<&str>,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    run_git_input(repo_path, args, None, timeout).await
}

/// `run_git` with optional stdin input.
pub async fn run_git_input(
    repo_path: Option<&str>,
    args: &[&str],
    input: Option<&str>,
    timeout: Duration,
) -> AppResult<GitOutput> {
    run_git_raw_input(repo_path, args, input, timeout)
        .await?
        .exit_verdict()
}

/// The path that `rev-parse --show-toplevel` printed; empty when it printed none. Git adds one
/// `\n` to the folder's own bytes, so anything more taken off or replaced could name another
/// folder. On Windows, where no name can hold a line break, all of them go.
pub(crate) fn toplevel_from(stdout: &[u8]) -> AppResult<String> {
    let mut path = stdout.strip_suffix(b"\n").unwrap_or(stdout);
    while let [rest @ .., b'\r' | b'\n'] = path {
        if !cfg!(windows) {
            return Err(AppError::Command(
                "GitDesktop can't open a repository whose folder name ends in a line break.".into(),
            ));
        }
        path = rest;
    }
    String::from_utf8(path.to_vec()).map_err(|_| {
        AppError::Command(
            "GitDesktop can't open a repository whose path isn't valid Unicode.".into(),
        )
    })
}

/// The working tree's toplevel for `repo_path`, which may be any directory
/// inside it.
///
/// Anything that reads repo-relative NAMES out of git, or hands git pathspecs
/// meant to match them, has to bind to this rather than to the path it was
/// given: git prints and resolves both relative to the cwd, so a subdirectory
/// silently re-scopes the answer while still looking well-formed. The MCP server
/// takes `--repo` verbatim, so that subdirectory is reachable.
pub(crate) async fn worktree_toplevel(repo_path: &str) -> AppResult<String> {
    let out = run_git(
        Some(repo_path),
        &["rev-parse", "--show-toplevel"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let toplevel = toplevel_from(&out.stdout)?;
    if toplevel.is_empty() {
        return Err(AppError::NotARepo(repo_path.to_string()));
    }
    Ok(toplevel)
}

/// Runs a mutating git command under the repo's WORKING-TREE lock, retrying once
/// on index.lock contention caused by external tools (editors, other clients). The
/// wait is bounded by [`LOCK_WAIT_TIMEOUT`] and reports [`AppError::Busy`] naming
/// the current holder, so a caller is never queued behind a long op with no word.
///
/// A repo has three independent domains — working-tree, worktree-admin
/// (`run_git_worktree_admin`), network (`remote::run_git_mutating_with_creds`) —
/// and every one of them is non-reentrant. Compound sequences take their domain's
/// lock themselves, so their guards, anchors and rollback see one unbroken view,
/// and must NOT call a mutating runner of THAT domain from inside the hold: use the
/// lock-free runners (`run_git`, `run_git_raw`, the `_input` pair,
/// `remote::run_git_with_creds_once`), which lose the retry above, or
/// `run_git_raw_index_retry`, which keeps it for a raw run.
/// Crossing domains is allowed in ONE direction: a working-tree hold may take the
/// network lock (a pull is a transfer plus a merge), never the reverse, which is
/// what keeps the wait graph acyclic. Either way the locks serialize callers in
/// THIS process: a separate MCP-server process has its own and is not covered.
pub async fn run_git_mutating(
    state: &AppState,
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    run_git_mutating_input(state, repo_path, args, None, timeout).await
}

/// `run_git_mutating` without its non-zero-exit verdict: same lock and same
/// one-shot index.lock retry, but the raw output comes back so the caller can
/// read STDOUT on failure. [`GitOutput::full_failure_text`] is the shaping those
/// callers share; [`GitOutput::failure_text`] only suits the ones whose failure
/// lands on stdout ALONE, which is merge.
pub async fn run_git_mutating_raw(
    state: &AppState,
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    let domain = state.working_tree_lock(repo_path).await;
    let _guard = acquire_repo_lock(
        &domain,
        LOCK_WAIT_TIMEOUT,
        holder_label(subcommand_of(args)),
    )
    .await?;
    run_git_raw_index_retry(repo_path, args, timeout).await
}

/// How long a mutating run waits before its one retry over an index.lock.
pub(crate) const INDEX_LOCK_RETRY_DELAY: Duration = Duration::from_millis(300);

/// Whether a failed git run's stderr blames another process's index.lock.
pub(crate) fn blames_index_lock(stderr: &str) -> bool {
    stderr.contains("index.lock")
}

/// The mutating runners' one-shot index.lock retry over a raw run, lock-free — the
/// caller already holds the working-tree domain.
pub(crate) async fn run_git_raw_index_retry(
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    let out = run_git_raw(Some(repo_path), args, timeout).await?;
    if out.code != 0 && blames_index_lock(&out.stderr) {
        tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
        return run_git_raw(Some(repo_path), args, timeout).await;
    }
    Ok(out)
}

/// `run_git_mutating` with optional stdin input.
pub async fn run_git_mutating_input(
    state: &AppState,
    repo_path: &str,
    args: &[&str],
    input: Option<&str>,
    timeout: Duration,
) -> AppResult<GitOutput> {
    let domain = state.working_tree_lock(repo_path).await;
    let _guard = acquire_repo_lock(
        &domain,
        LOCK_WAIT_TIMEOUT,
        holder_label(subcommand_of(args)),
    )
    .await?;
    match run_git_input(Some(repo_path), args, input, timeout).await {
        Err(AppError::Git { ref stderr, .. }) if blames_index_lock(stderr) => {
            tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
            run_git_input(Some(repo_path), args, input, timeout).await
        }
        other => other,
    }
}

/// How long a config write waits before its one retry. git never waits on
/// `.git/config.lock` itself, and the writers it collides with hold it for milliseconds.
pub(crate) const CONFIG_LOCK_RETRY_DELAY: Duration = Duration::from_millis(250);

/// Whether a failed git run lost `.git/config.lock` to another writer. Read per line in
/// git's C-locale text: a lock line counts when bare or ending `: File exists`; bare lines
/// must count, as section rename/remove print no reason (measured, git 2.51.1), so a
/// read-only disk there still does. Any other reason on any lock line means no retry
/// helps. Colon-space delimits the reason, so a drive-letter path never reads as one.
pub(crate) fn is_config_lock_contention(stderr: &str) -> bool {
    let mut lost = false;
    for line in stderr.lines() {
        let Some((_, rest)) = line.split_once("could not lock config file") else {
            continue;
        };
        if let Some((_, reason)) = rest.rsplit_once(": ") {
            if reason.trim_end() != "File exists" {
                return false;
            }
        }
        lost = true;
    }
    lost
}

/// The lead every [`config_lock_busy`] refusal opens with, so a wrapping caller can
/// recognize one and re-tail it.
pub(crate) const CONFIG_LOCK_BUSY_LEAD: &str =
    "Another Git process was saving this repository's settings, so ";

/// The refusal once a writer's repair failed after a lost config lock: `tail` says what
/// landed and the next step. The text never carries git's lock-file path, and line 1
/// is the toast title.
pub(crate) fn config_lock_busy(tail: &str) -> AppError {
    AppError::Command(format!("{CONFIG_LOCK_BUSY_LEAD}{tail}"))
}

/// Runs `attempt` once more after [`CONFIG_LOCK_RETRY_DELAY`] when its first run lost
/// the config lock; any other outcome, the retry's included, comes back as-is. Generic
/// over the run so the policy is testable without timing a real collision.
pub(crate) async fn retry_on_config_lock<F, Fut>(mut attempt: F) -> AppResult<GitOutput>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = AppResult<GitOutput>>,
{
    let out = attempt().await?;
    if out.code != 0 && is_config_lock_contention(&out.stderr) {
        tokio::time::sleep(CONFIG_LOCK_RETRY_DELAY).await;
        return attempt().await;
    }
    Ok(out)
}

/// A `git config` write under the repo's config-write mutex alone (no domain lock),
/// with the one config-lock retry; raw output, so the caller maps exit codes
/// (`--unset`'s 5) and a second lost race itself.
pub(crate) async fn run_git_config_write(
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    with_config_write_lock(repo_path, |held| async move {
        run_git_config_write_held(&held, repo_path, args, timeout).await
    })
    .await
}

type ConfigWriteLocks = std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>;

/// One mutex per repository for this process's `.git/config` writers: held across short
/// writes' spawns; across only the repair leg of long ones (`push -u`, submodule
/// add/update/deinit, `worktree add -b`, whose case-twin check takes its own short hold
/// before the add); across the checkout of tracking switches and of checked-out creates;
/// and across the app's plain switches onto an existing branch for their HEAD move, so
/// none lands inside the guarded window of a branch delete or of a branch fast-forward,
/// which holds it for its reads and ref writes. PR checkout's two switches skip it and are
/// excluded by the worktree-admin hold that both of those take. The long
/// commands' unheld first runs, and other processes, can still collide, which the retry
/// and repairs cover. A LEAF lock: taken after any domain lock, never before one.
static CONFIG_WRITE_LOCKS: OnceLock<ConfigWriteLocks> = OnceLock::new();

/// The config-write mutex for `repo_path`, keyed by the common git dir because every
/// checkout of a repository writes the same `.git/config`. An unresolvable identity
/// falls back to the raw spelling, which can only under-serialize onto the retry; it
/// also loses the switch-versus-delete exclusion, leaving the delete's second guard pass
/// as the backstop.
async fn config_write_lock(repo_path: &str) -> Arc<tokio::sync::Mutex<()>> {
    let identity = crate::git::repo::repo_identity(repo_path)
        .await
        .unwrap_or_else(|_| repo_path.to_string());
    config_mutex(&identity)
}

/// The config-write mutex of the repository whose `repo_identity` is `identity`: no git
/// and no wait, for a caller that must have it in hand before it takes another lock.
pub(crate) fn config_mutex(identity: &str) -> Arc<tokio::sync::Mutex<()>> {
    let key = crate::git::worktree::normalize_wt_path(identity);
    let mut locks = CONFIG_WRITE_LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    Arc::clone(locks.entry(key).or_default())
}

/// Proof that the holder is inside [`with_config_write_lock`], so the held runner
/// below is never reached without the mutex (re-taking it inside would deadlock).
/// Only that function mints one, and a body may make any number of writes with a
/// borrow of it. Callers must keep those writes inside the body: nothing in the type
/// stops the token escaping through the body's return value, past the hold.
pub(crate) struct ConfigWriteHeld(());

/// Runs `body` holding `repo_path`'s config-write mutex. The wait is unbounded and a
/// hold lasts as long as its git work: a tracking switch, a plain switch onto an existing
/// branch, or any checked-out create keeps it across the whole checkout (filters, hooks)
/// plus its repairs, and a branch fast-forward, through [`try_with_config_write_lock`],
/// across its reads and its transactions' hooks. A waiter keeps the domains it holds
/// meanwhile, among them any create's, rename's, switch's or plain delete's working-tree
/// domain, and the worktree-admin domain of a branch delete or a new-branch worktree add,
/// so commands in those domains can report Busy.
pub(crate) async fn with_config_write_lock<F, Fut, T>(repo_path: &str, body: F) -> T
where
    F: FnOnce(ConfigWriteHeld) -> Fut,
    Fut: std::future::Future<Output = T>,
{
    let lock = config_write_lock(repo_path).await;
    #[cfg(test)]
    let _ = CONFIG_WRITE_LOCK_EVENTS.try_with(|event| event("waiting"));
    let held = lock.lock().await;
    #[cfg(test)]
    let _ = CONFIG_WRITE_LOCK_EVENTS.try_with(|event| event("acquired"));
    let out = body(ConfigWriteHeld(())).await;
    drop(held);
    #[cfg(test)]
    let _ = CONFIG_WRITE_LOCK_EVENTS.try_with(|event| event("freed"));
    out
}

/// Runs `body` holding `mutex`, a [`config_mutex`], if it is free right now, else `None`
/// without waiting: for skippable work that must not queue behind a checkout while it keeps
/// the domain locks. `body` gets no [`ConfigWriteHeld`], so it writes no config.
pub(crate) async fn try_with_config_write_lock<F, Fut, T>(
    mutex: &tokio::sync::Mutex<()>,
    body: F,
) -> Option<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = T>,
{
    let _held = mutex.try_lock().ok()?;
    Some(body().await)
}

#[cfg(test)]
tokio::task_local! {
    /// Runs before each held config-write attempt, so a test can release a held
    /// `.git/config.lock` between a first attempt and its retry without timing either.
    pub(crate) static CONFIG_WRITE_ATTEMPT_HOOK: Arc<dyn Fn() + Send + Sync>;

    /// Told "waiting" just before the config-write mutex is requested, "acquired" once
    /// it is held and "freed" once released, so a test can order a parked writer
    /// against its own release, and a long command against the hold.
    pub(crate) static CONFIG_WRITE_LOCK_EVENTS: Arc<dyn Fn(&'static str) + Send + Sync>;

    /// Told each git argv (without the runner's own `-c` pairs) just before it spawns,
    /// so a test can count and order the reads one operation makes.
    pub(crate) static GIT_SPAWN_LOG: Arc<dyn Fn(&[&str]) + Send + Sync>;

    /// The test's own global config file, for every git in its scope: for code under test
    /// that makes its runs itself, where no caller can pass a `GIT_CONFIG_GLOBAL` pair.
    pub(crate) static TEST_GLOBAL_CONFIG: PathBuf;

    /// Asked, with each git argv (without the runner's own `-c` pairs), for a future that
    /// ends that run as its own budget's timeout when it completes; `None` leaves the run
    /// alone. So a test expires a run on an observed event instead of a short budget.
    pub(crate) static GIT_RUN_EXPIRY: RunExpiryHook;
}

/// See [`GIT_RUN_EXPIRY`].
#[cfg(test)]
pub(crate) type RunExpiry = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;
#[cfg(test)]
pub(crate) type RunExpiryHook = Arc<dyn Fn(&[&str]) -> Option<RunExpiry> + Send + Sync>;

/// A [`GIT_RUN_EXPIRY`] that ends the first run of one of `verbs` when `expiry`'s future
/// completes, and no run after it. An argv holding `--quit`, `--skip` or `--abort` never
/// matches: those share a verb with the run a test means.
#[cfg(test)]
fn expire_first_run(
    verbs: &'static [&'static str],
    expiry: impl Fn() -> RunExpiry + Send + Sync + 'static,
) -> RunExpiryHook {
    let spent = std::sync::atomic::AtomicBool::new(false);
    Arc::new(move |args| {
        let matches = verbs.contains(&subcommand_of(args))
            && !args
                .iter()
                .any(|arg| matches!(*arg, "--quit" | "--skip" | "--abort"));
        (matches && !spent.swap(true, std::sync::atomic::Ordering::SeqCst)).then(&expiry)
    })
}

/// A [`GIT_RUN_EXPIRY`] that ends the first run of one of `verbs` before git is spawned.
#[cfg(test)]
pub(crate) fn expire_before_spawn(verbs: &'static [&'static str]) -> RunExpiryHook {
    expire_first_run(verbs, || Box::pin(std::future::ready(())))
}

/// Writes `hook` (a hook's name, such as `post-commit`) where git runs `repo`'s hooks, a
/// linked worktree's included. It records its start and then holds until the returned
/// guard drops; the [`GIT_RUN_EXPIRY`] ends the first run of one of `verbs` once that
/// start is on disk. Call it outside the expiry's scope.
#[cfg(test)]
pub(crate) async fn expire_in_hook(
    repo: &str,
    hook: &str,
    verbs: &'static [&'static str],
) -> (RunExpiryHook, HoldFile) {
    let args = ["rev-parse", "--path-format=absolute", "--git-path", "hooks"];
    let hooks = run_git(Some(repo), &args, TEST_GIT_HANG_GUARD)
        .await
        .expect("find the hooks dir");
    let hooks = PathBuf::from(hooks.stdout_lossy().trim());
    std::fs::create_dir_all(&hooks).expect("create the hooks dir");
    let started = hooks.join(format!("{hook}.started"));
    let _ = std::fs::remove_file(&started);
    let hold = HoldFile::create(&hooks.join(format!("{hook}.hold")));
    crate::test_exec::write_executable(
        &hooks.join(hook),
        &format!(
            "#!/bin/sh\n: > {}\n{}\n",
            sh_path(&started),
            hold_loop(&hold.0)
        ),
    );
    let expiry = expire_first_run(verbs, move || {
        let started = started.clone();
        Box::pin(async move {
            while !started.exists() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
    });
    (expiry, hold)
}

/// Single-quotes `path` for sh, an apostrophe as `'\''`. Git for Windows' sh reads
/// the path in its own builtins, so it gets forward slashes there.
#[cfg(test)]
fn sh_path(path: &std::path::Path) -> String {
    let text = path.display().to_string();
    #[cfg(windows)]
    let text = text.replace('\\', "/");
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// Waits while the hold file exists, in at most 18000 delayed passes (at least 15
/// minutes): a leak cap, never a time anything waits for.
#[cfg(test)]
fn hold_loop(hold: &std::path::Path) -> String {
    format!(
        "i=0; while [ -e {} ] && [ \"$i\" -lt 18000 ]; do sleep 0.05; i=$((i+1)); done",
        sh_path(hold)
    )
}

/// Creates the hold file; removing it on drop lets a failed test's hook exit.
#[cfg(test)]
pub(crate) struct HoldFile(PathBuf);

#[cfg(test)]
impl HoldFile {
    fn create(path: &std::path::Path) -> Self {
        std::fs::write(path, "").expect("create the hold file");
        Self(path.to_path_buf())
    }
}

#[cfg(test)]
impl Drop for HoldFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A [`CONFIG_WRITE_ATTEMPT_HOOK`] that deletes `lock` just before held attempt
/// number `release_at` (1-based), plus the attempt counter it bumps.
#[cfg(test)]
pub(crate) fn release_config_lock_before_attempt(
    lock: PathBuf,
    release_at: usize,
) -> (
    Arc<dyn Fn() + Send + Sync>,
    Arc<std::sync::atomic::AtomicUsize>,
) {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&calls);
    let hook = move || {
        if counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1 == release_at {
            std::fs::remove_file(&lock).expect("the held config.lock is released");
        }
    };
    (Arc::new(hook), calls)
}

/// Holds `repo`'s `.git/config.lock` the way another writer would, until the returned
/// path is removed.
#[cfg(test)]
pub(crate) fn hold_config_lock(repo: impl AsRef<std::path::Path>) -> PathBuf {
    let lock = repo.as_ref().join(".git").join("config.lock");
    std::fs::write(&lock, b"").expect("the config.lock is held");
    lock
}

/// Each config-write mutex event, with a probe's verdict at that moment.
#[cfg(test)]
pub(crate) type LockLog = Arc<std::sync::Mutex<Vec<(&'static str, bool)>>>;

/// A [`CONFIG_WRITE_LOCK_EVENTS`] hook logging each mutex event with `probe()`'s
/// verdict at that moment, so a test can place a long command against the hold.
#[cfg(test)]
pub(crate) fn lock_events(
    probe: impl Fn() -> bool + Send + Sync + 'static,
) -> (Arc<dyn Fn(&'static str) + Send + Sync>, LockLog) {
    let log = LockLog::default();
    let sink = Arc::clone(&log);
    let hook = move |event| sink.lock().unwrap().push((event, probe()));
    (Arc::new(hook), log)
}

/// [`run_git_config_write`] for a caller already holding the config-write mutex.
pub(crate) async fn run_git_config_write_held(
    _held: &ConfigWriteHeld,
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    retry_on_config_lock(|| {
        #[cfg(test)]
        let _ = CONFIG_WRITE_ATTEMPT_HOOK.try_with(|hook| hook());
        run_git_raw(Some(repo_path), args, timeout)
    })
    .await
}

/// A working-tree mutation that also rewrites `.git/config` (`branch -m`/`-D`, a
/// tracking switch, the `remote` verbs): the working-tree domain, then the config-write
/// mutex, each taken ONCE. On a lost config lock `repair` gets the raw output and the
/// held mutex and redoes only what the loss left undone, never a branch command's ref
/// change, which lands before git writes the config. Busy as [`run_git_mutating`]; a
/// non-zero exit is [`AppError::Git`] with [`GitOutput::full_failure_text`].
pub(crate) async fn run_git_mutating_config_write<F, Fut>(
    state: &AppState,
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
    repair: F,
) -> AppResult<GitOutput>
where
    F: FnOnce(GitOutput, ConfigWriteHeld) -> Fut,
    Fut: std::future::Future<Output = AppResult<GitOutput>>,
{
    let domain = state.working_tree_lock(repo_path).await;
    let _guard = acquire_repo_lock(
        &domain,
        LOCK_WAIT_TIMEOUT,
        holder_label(subcommand_of(args)),
    )
    .await?;
    let out = with_config_write_lock(repo_path, |held| async move {
        let out = run_git_raw_index_retry(repo_path, args, timeout).await?;
        if is_config_lock_contention(&out.stderr) {
            return repair(out, held).await;
        }
        Ok(out)
    })
    .await?;
    if out.code != 0 {
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    Ok(out)
}

/// Runs a `git worktree …` admin command under the repo's WORKTREE-ADMIN lock —
/// the domain that keeps a multi-minute removal from stalling staging, commits and
/// the worktree list. Same bounded wait and [`AppError::Busy`] contract as
/// [`run_git_mutating`]; no index.lock retry, since these commands touch the admin
/// registry rather than the index.
pub(crate) async fn run_git_worktree_admin(
    state: &AppState,
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    let domain = state.worktree_admin_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await?;
    run_git(Some(repo_path), args, timeout).await
}

#[cfg(test)]
mod lock_tests {
    use super::*;

    /// A zero budget is the deterministic seam for both verdicts: it resolves for a
    /// FREE lock (timeout polls its inner future first) and expires immediately for
    /// a held one, so neither arm rests on scheduling.
    #[tokio::test]
    async fn a_bounded_acquire_names_the_current_holder() {
        let state = AppState::default();
        let domain = state.worktree_admin_lock("C:/repos/busy").await;

        let held = acquire_repo_lock(&domain, Duration::ZERO, "a worktree removal")
            .await
            .expect("a free lock is taken at a zero budget");

        let err = acquire_repo_lock(&domain, Duration::ZERO, "a commit")
            .await
            .expect_err("a held lock refuses rather than queueing");
        let AppError::Busy { holder } = &err else {
            panic!("expected Busy, got {err:?}");
        };
        assert_eq!(holder, "a worktree removal");
        assert_eq!(
            err.to_string(),
            "A worktree removal is still running — try again when it finishes."
        );

        // Released ⇒ free again, and the stale label is gone with it.
        drop(held);
        assert_eq!(domain.holder_label(), None);
        acquire_repo_lock(&domain, Duration::ZERO, "a commit")
            .await
            .expect("the released lock is taken immediately");
    }

    /// An unlabeled holder still has to produce a sentence, so the waiter never
    /// reads a headless one.
    #[tokio::test]
    async fn an_unlabeled_holder_falls_back_to_the_generic_name() {
        let state = AppState::default();
        let domain = state.working_tree_lock("C:/repos/unlabeled").await;
        let raw = domain.lock();
        let _held = raw.lock().await;

        let err = acquire_repo_lock(&domain, Duration::ZERO, "a commit")
            .await
            .expect_err("the raw hold still blocks");
        assert!(
            matches!(&err, AppError::Busy { holder } if holder == DEFAULT_HOLDER),
            "{err:?}"
        );
    }

    /// The domains are independent by construction: a removal holding ADMIN must
    /// not delay a commit, which is the whole point of the split.
    #[tokio::test]
    async fn the_three_domains_do_not_block_each_other() {
        let state = AppState::default();
        let repo = "C:/repos/domains";
        let _admin = acquire_repo_lock(
            &state.worktree_admin_lock(repo).await,
            Duration::ZERO,
            "a worktree removal",
        )
        .await
        .expect("admin is free");

        for domain in [
            state.working_tree_lock(repo).await,
            state.network_lock(repo).await,
        ] {
            acquire_repo_lock(&domain, Duration::ZERO, "a commit")
                .await
                .expect("another domain is unaffected by the admin hold");
        }
    }

    /// Every accessor call for one repo path hands back the SAME mutex, and a
    /// different path a different one. The whole scheme rests on this: a registry
    /// that minted a fresh domain per call would serialize nothing while every
    /// acquire still succeeded, and one that ignored the path would serialize every
    /// repo against every other.
    #[tokio::test]
    async fn one_repo_path_shares_one_working_tree_mutex() {
        let state = AppState::default();
        let repo = "C:/repos/same-mutex";
        let _held = state
            .working_tree_lock(repo)
            .await
            .lock()
            .lock_owned()
            .await;

        assert!(
            state
                .working_tree_lock(repo)
                .await
                .lock()
                .try_lock()
                .is_err(),
            "a second lookup of the same path must find the held mutex"
        );
        assert!(
            state
                .working_tree_lock("C:/repos/other")
                .await
                .lock()
                .try_lock()
                .is_ok(),
            "another repo path must be an independent mutex"
        );
    }

    /// The classifier keys on git's own config-lock wording and nothing nearby:
    /// index.lock has its own retry, a permissions failure is no transient hold, and a
    /// different failure must surface unretried.
    #[test]
    fn config_lock_contention_matches_only_the_config_lock_failure() {
        assert!(is_config_lock_contention(
            "error: could not lock config file .git/config: File exists"
        ));
        assert!(is_config_lock_contention(
            "warning: could not lock config file C:/r/.git/config: File exists\n"
        ));
        for other in [
            "",
            "error: could not lock config file .git/config: Permission denied",
            "fatal: Unable to create 'C:/r/.git/index.lock': File exists.",
            "error: key does not contain a section: gitdesktopArchived",
            "fatal: not a git repository (or any of the parent directories): .git",
        ] {
            assert!(!is_config_lock_contention(other), "{other:?}");
        }
    }

    /// The per-line reason rule: git's bare form (no reason, as the section rename and
    /// remove paths print it) and `File exists` count, a drive-letter path never reads
    /// as a reason, and any other reason is no transient hold.
    #[test]
    fn config_lock_contention_reads_only_the_lines_reason() {
        for held in [
            "error: could not lock config file .git/config\nwarning: update of config-file failed",
            "error: could not lock config file .git/config",
            "error: could not lock config file .git/config\n\
             error: Could not remove config section 'remote.origin'",
            "error: could not lock config file .git/config: File exists",
            "error: could not lock config file C:/Users/me/repo/.git/config: File exists\r\n",
            "error: could not lock config file .git/config\n\
             error: could not lock config file .git/config: File exists",
            "error: could not lock config file .git/config\n\
             error: could not lock config file .git/config",
        ] {
            assert!(is_config_lock_contention(held), "{held:?}");
        }
        for other in [
            "error: could not lock config file .git/config\n\
             error: could not lock config file .git/config: Permission denied",
            "error: could not lock config file C:/r/.git/config: Permission denied",
            "error: could not lock config file .git/config: Read-only file system",
            "error: could not lock config file .git/config: No space left on device",
            "fatal: could not unset 'remote.pushDefault'",
        ] {
            assert!(!is_config_lock_contention(other), "{other:?}");
        }
    }

    fn output(code: i32, stderr: &str) -> GitOutput {
        GitOutput {
            stdout: Vec::new(),
            stderr: stderr.to_string(),
            code,
        }
    }

    /// A lost config lock gets exactly one more attempt; success, an unrelated
    /// failure, and a second lost race all stop there.
    #[tokio::test]
    async fn the_config_write_retries_once_and_only_on_the_config_lock() {
        const LOST: &str = "error: could not lock config file .git/config: File exists";
        for (script, want_calls, want_code) in [
            (vec![output(255, LOST), output(0, "")], 2, 0),
            (vec![output(255, LOST), output(255, LOST)], 2, 255),
            (vec![output(0, "")], 1, 0),
            (vec![output(5, "")], 1, 5),
            (vec![output(128, "fatal: other")], 1, 128),
        ] {
            let calls = std::sync::atomic::AtomicUsize::new(0);
            let script = std::sync::Mutex::new(std::collections::VecDeque::from(script));
            let out = retry_on_config_lock(|| {
                calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let next = script.lock().unwrap().pop_front().expect("a scripted run");
                async move { Ok(next) }
            })
            .await
            .expect("the scripted runs never error");
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), want_calls);
            assert_eq!(out.code, want_code);
        }
    }

    /// The label a waiter reads comes from the argv, and a leading `-c` pair must
    /// not hide the subcommand behind it.
    #[test]
    fn the_holder_label_reads_past_leading_config_pairs() {
        assert_eq!(subcommand_of(&["commit", "-m", "x"]), "commit");
        assert_eq!(
            subcommand_of(&["-c", "core.editor=true", "rebase", "--continue"]),
            "rebase"
        );
        assert_eq!(subcommand_of(&["-c", "a=b", "-c", "c=d", "push"]), "push");
        assert_eq!(subcommand_of(&[]), "");
        assert_eq!(holder_label("cherry-pick"), "a cherry-pick");
        assert_eq!(holder_label("bisect"), DEFAULT_HOLDER);
    }
}

#[cfg(test)]
mod stdin_tests {
    use super::*;

    #[tokio::test]
    async fn nosystem_suppresses_an_explicitly_redirected_system_config() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("system.config");
        std::fs::write(&config, "[gitdesktopFixture]\n poison = visible\n").unwrap();
        let git = git_bin().await.unwrap();
        // The config poison is measured; attribute suppression relies on Git's
        // behavior confirmed with `git var GIT_ATTR_SYSTEM`, not a redirected
        // system-attributes fixture. Explicit `config --system` bypasses NOSYSTEM.
        for suppress in [false, true] {
            let mut cmd = Command::new(&git);
            cmd.current_dir(dir.path())
                .args(["config", "--get", "gitdesktopFixture.poison"])
                .test_git_env()
                .env("GIT_CONFIG_SYSTEM", &config)
                .env_remove("GIT_CONFIG_NOSYSTEM");
            if suppress {
                cmd.env("GIT_CONFIG_NOSYSTEM", "1");
            }
            let out = cmd.output().await.unwrap();
            assert_eq!(out.status.code(), Some(if suppress { 1 } else { 0 }));
            assert_eq!(
                out.stdout,
                if suppress {
                    b"".as_slice()
                } else {
                    b"visible\n"
                },
            );
            assert!(
                out.stderr.is_empty(),
                "{}",
                String::from_utf8_lossy(&out.stderr),
            );
        }
    }

    /// Both sides must pass where a write-then-read runner wedges: the 64 KiB stdin
    /// pipe on unix, tokio's `Blocking` write buffer (`DEFAULT_MAX_BUF_SIZE`, 2 MiB) on
    /// Windows. git flushes once per record under `--stdin`, so the cost under load
    /// scales with the record count, not the byte count: keep records few and long.
    /// Each path is 16 directories of 250 bytes, since one component past NAME_MAX
    /// (255) is a different input on unix.
    const PATH_COUNT: usize = 1_200;
    const SEGMENT: usize = 250;
    const SEGMENTS: usize = 16;

    /// Output far larger than the pipe buffer, produced while stdin is still being
    /// written: the shape that deadlocked a write-then-read runner into a spurious
    /// timeout. `git_ignored_files` hits it for real — every path it sends matches
    /// by construction, and `--verbose` answers with four tokens per one sent.
    #[tokio::test]
    async fn large_interleaved_stdin_and_output_complete() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-stdin-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        // `*` in the repo's own `.gitignore` outranks any global excludes the
        // machine happens to carry, so every path matches this one rule.
        std::fs::write(dir.path().join(".gitignore"), "*\n").unwrap();

        // One shared directory chain, so git has a single set of parents to look
        // for nested ignore files in.
        let dirs = format!("{}/", "d".repeat(SEGMENT)).repeat(SEGMENTS);
        let paths: Vec<String> = (0..PATH_COUNT)
            .map(|i| format!("generated/{dirs}{i:06}.bin"))
            .collect();
        let input: String = paths.iter().map(|p| format!("{p}\0")).collect();
        assert!(
            input.len() > 4 * 1024 * 1024,
            "stdin must outrun tokio's 2 MiB Windows write buffer, got {} bytes",
            input.len()
        );

        // Over real pipes a deadlock can only present as a timeout, so the bound
        // keeps a regression finite; the clock-free contract is
        // `exchange_writes_while_draining_both_outputs`.
        let out = run_git_raw_input(
            Some(&repo),
            &["check-ignore", "--verbose", "-z", "--stdin"],
            Some(&input),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("check-ignore answers inside the timeout");
        assert_eq!(out.code, 0, "stderr: {}", out.stderr);
        assert!(
            out.stdout.len() > 1024 * 1024,
            "output must exceed every pipe buffer, got {} bytes",
            out.stdout.len()
        );

        // Byte-compared, not lossy-parsed: partial or interleaved drains would
        // corrupt exactly here. `-z` terminates every token, so the split's last
        // element is empty.
        let tokens: Vec<&[u8]> = out.stdout.split(|b| *b == 0).collect();
        assert_eq!(tokens.len(), PATH_COUNT * 4 + 1, "one record per path sent");
        assert_eq!(tokens[PATH_COUNT * 4], b"");
        for (i, path) in paths.iter().enumerate() {
            assert_eq!(tokens[i * 4], b".gitignore");
            assert_eq!(tokens[i * 4 + 1], b"1");
            assert_eq!(tokens[i * 4 + 2], b"*");
            assert_eq!(tokens[i * 4 + 3], path.as_bytes(), "record {i}");
        }
    }

    /// The exchange over 64-byte in-memory pipes, against a peer that answers each
    /// record before reading the next, as `check-ignore --stdin` does: writing all of
    /// stdin first, holding it open, or draining one output before the other wedges.
    /// One thread and no clock, so a correct run takes the same polls under any load
    /// and a wedge always exhausts the yield budget.
    #[tokio::test(flavor = "current_thread")]
    async fn exchange_writes_while_draining_both_outputs() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

        const RECORDS: usize = 2_000;
        // A correct run used 2,375 yields on every run (measured on tokio 1.54.1,
        // Windows); about 100x that keeps a wedge's failure fast.
        const BUDGET: usize = 250_000;

        let record = |i: usize| format!("generated/{}{i:06}.bin\0", "f".repeat(40));
        let input: String = (0..RECORDS).map(record).collect();
        let mut expected_stdout = Vec::new();
        let mut expected_stderr = Vec::new();
        for i in 0..RECORDS {
            expected_stdout.extend_from_slice(b".gitignore\0");
            expected_stdout.extend_from_slice(b"1\0*\0");
            expected_stdout.extend_from_slice(record(i).as_bytes());
            expected_stderr.extend_from_slice(format!("{i}\n").as_bytes());
        }

        let (stdin, peer_stdin) = tokio::io::duplex(64);
        let (mut peer_stdout, stdout) = tokio::io::duplex(64);
        let (mut peer_stderr, stderr) = tokio::io::duplex(64);
        // The peer owns its write halves, so they close when it returns and the
        // drains see EOF; each answer alone outgrows the 64-byte pipe.
        let peer = tokio::spawn(async move {
            let mut reader = tokio::io::BufReader::new(peer_stdin);
            let mut record = Vec::new();
            let mut answered = 0usize;
            while reader.read_until(0, &mut record).await.unwrap() > 0 {
                let answer = [&b".gitignore\0"[..], b"1\0*\0", &record].concat();
                peer_stdout.write_all(&answer).await.unwrap();
                let token = format!("{answered}\n");
                peer_stderr.write_all(token.as_bytes()).await.unwrap();
                answered += 1;
                record.clear();
            }
            answered
        });

        let (mut stdout, mut stderr) = (Drain::new(stdout), Drain::new(stderr));
        let written = tokio::select! {
            biased;
            r = exchange(Some(stdin), Some(input.as_bytes()), &mut stdout, &mut stderr) => r,
            () = async {
                for _ in 0..BUDGET {
                    tokio::task::yield_now().await;
                }
            } => panic!("exchange wedged: no completion within {BUDGET} yields"),
        };
        let answered = match peer.await {
            Ok(answered) => answered,
            Err(e) => std::panic::resume_unwind(e.into_panic()),
        };

        written.expect("stdin write");
        assert_eq!(answered, RECORDS, "the peer answers every record sent");
        assert!(
            stdout.ended.is_some() && stderr.ended.is_some(),
            "the exchange reads both outputs to their end"
        );
        let stdout = stdout.finish().expect("stdout drain");
        let stderr = stderr.finish().expect("stderr drain");
        assert!(
            stdout == expected_stdout,
            "stdout differs: {} bytes, expected {}",
            stdout.len(),
            expected_stdout.len()
        );
        assert!(
            stderr == expected_stderr,
            "stderr differs: {} bytes, expected {}",
            stderr.len(),
            expected_stderr.len()
        );
    }
}

#[cfg(test)]
mod drain_tests {
    use super::*;
    use crate::proc_tree::test_support::HANG_GUARD;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::io::ReadBuf;

    /// An in-memory output pipe. A read is never answered at its first poll, as on Windows,
    /// where a pool thread answers it.
    struct TestPipe {
        waiting: usize,
        /// The bytes a read brings at most.
        chunk: usize,
        /// The polls each read stays unanswered for.
        delay: usize,
        /// A process holds the pipe, so it stays silent once empty instead of ending.
        held: bool,
        polls: usize,
        reads: usize,
        unanswered: usize,
    }

    impl TestPipe {
        fn new(waiting: usize, chunk: usize, held: bool) -> Self {
            Self {
                waiting,
                chunk,
                delay: 1,
                held,
                polls: 0,
                reads: 0,
                unanswered: 0,
            }
        }
    }

    impl tokio::io::AsyncRead for TestPipe {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            self.polls += 1;
            assert!(self.polls < 10_000, "the drain never stops reading");
            if self.waiting == 0 && self.held {
                return Poll::Pending;
            }
            if self.unanswered < self.delay {
                self.unanswered += 1;
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            self.unanswered = 0;
            self.reads += 1;
            let n = self.waiting.min(self.chunk).min(buf.remaining());
            self.waiting -= n;
            buf.put_slice(&vec![b'x'; n]);
            Poll::Ready(Ok(()))
        }
    }

    /// The task's own thread is busy until the grace is long over, so every later read
    /// starts past it. `HANG_GUARD` as the late limit keeps the clock out of the verdict.
    #[tokio::test]
    async fn a_drain_not_polled_past_its_grace_returns_every_byte() {
        const WAITING: usize = 64 * 1024;
        for grace in [Duration::ZERO, Duration::from_millis(1)] {
            let mut drain = Drain::new(TestPipe::new(WAITING, 8 * 1024, false));
            tokio::join!(drain.settle(grace, HANG_GUARD), async {
                std::thread::sleep(Duration::from_millis(20));
            });
            assert_eq!(drain.read.len(), WAITING, "grace {grace:?}");
            assert!(matches!(drain.ended, Some(Ok(()))), "grace {grace:?}");
        }
    }

    #[tokio::test]
    async fn the_late_reads_empty_the_fullest_pipe() {
        const FULLEST: usize = 1024 * 1024;
        let mut drain = Drain::new(TestPipe::new(FULLEST, usize::MAX, false));
        drain.settle(Duration::ZERO, HANG_GUARD).await;
        assert_eq!(drain.read.len(), FULLEST);
    }

    /// A pipe answered after 20 polls, with this thread busy for 5 ms between them, so a
    /// limit of a millisecond or less has always run out by then.
    async fn settle_slowly(grace: Duration, late: Duration) -> Drain<TestPipe> {
        let mut pipe = TestPipe::new(5, usize::MAX, false);
        pipe.delay = 20;
        let mut drain = Drain::new(pipe);
        tokio::join!(drain.settle(grace, late), async {
            for _ in 0..20 {
                std::thread::sleep(Duration::from_millis(5));
                tokio::task::yield_now().await;
            }
        });
        drain
    }

    #[tokio::test]
    async fn a_read_inside_the_grace_may_take_all_of_it() {
        let drain = settle_slowly(HANG_GUARD, Duration::ZERO).await;
        assert_eq!(drain.read, b"xxxxx");
        assert!(matches!(drain.ended, Some(Ok(()))));
    }

    /// The grace can pass before the pool has started the read, so its end alone proves no
    /// silence.
    #[tokio::test]
    async fn a_read_the_grace_cuts_short_gets_a_late_limit() {
        let drain = settle_slowly(Duration::from_millis(1), HANG_GUARD).await;
        assert_eq!(drain.read, b"xxxxx");
        assert!(matches!(drain.ended, Some(Ok(()))));
    }

    #[tokio::test]
    async fn a_process_that_keeps_writing_never_holds_the_drain() {
        let mut drain = Drain::new(TestPipe::new(usize::MAX, 1, true));
        drain.settle(Duration::ZERO, HANG_GUARD).await;
        assert_eq!(drain.pipe.reads, Drain::<TestPipe>::LATE_READS);
        assert!(drain.ended.is_none());
    }

    #[tokio::test]
    async fn the_first_late_read_to_bring_nothing_ends_the_drain() {
        const LIMIT: Duration = Duration::from_millis(1);
        for grace in [Duration::ZERO, LIMIT] {
            let mut drain = Drain::new(TestPipe::new(0, 1, true));
            drain.settle(grace, LIMIT).await;
            // Two polls a read: its start and its expiry.
            let polls = drain.pipe.polls;
            assert!(polls <= 6, "grace {grace:?}: {polls} polls");
            assert!(drain.read.is_empty() && drain.ended.is_none());
        }
    }
}

#[cfg(test)]
mod config_tests {
    use super::*;

    /// The per-invocation `-c` block is a behavior contract, not a preference:
    /// `core.longpaths` is what lets Git for Windows write past 260 chars, and
    /// the parse/color settings are what every output parser in the app assumes.
    /// Read back through git so the assertion covers the value REACHING the
    /// child, not merely the argv we build.
    #[tokio::test]
    async fn injected_config_reaches_git() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-config-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        // `-c` is the command-line scope, which outranks the machine's own
        // system/global/local config — so this holds on any dev box.
        for (key, want) in [
            ("core.longpaths", "true"),
            ("core.quotepath", "false"),
            ("color.ui", "false"),
            ("diff.noprefix", "false"),
            ("diff.srcprefix", "a/"),
            ("diff.dstprefix", "b/"),
            ("diff.mnemonicprefix", "false"),
        ] {
            let out = run_git(Some(&repo), &["config", "--get", key], TEST_GIT_HANG_GUARD)
                .await
                .unwrap_or_else(|e| panic!("read {key}: {e}"));
            assert_eq!(out.stdout_lossy().trim(), want, "{key}");
        }
    }

    /// The prefix pins reach a real `git diff`: a repo whose own config asks for
    /// `diff.noprefix`, `diff.mnemonicPrefix` and custom prefixes still gets `a/` `b/`
    /// headers, which every section-keying parser downstream assumes. Unpinned, the
    /// same repo prints `diff --git x x` (measured, git 2.51.1).
    #[tokio::test]
    async fn diff_headers_keep_literal_prefixes_against_repo_config() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-prefix-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        let git = |args: &'static [&'static str]| {
            let repo = repo.clone();
            async move {
                run_git(Some(&repo), args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
                    .stdout_lossy()
            }
        };
        git(&["init", "-q"]).await;
        git(&["config", "user.email", "t@t.local"]).await;
        git(&["config", "user.name", "T"]).await;
        std::fs::write(dir.path().join("x"), "one\n").unwrap();
        git(&["add", "x"]).await;
        git(&["commit", "-qm", "seed"]).await;
        git(&["config", "diff.noprefix", "true"]).await;
        git(&["config", "diff.mnemonicPrefix", "true"]).await;
        git(&["config", "diff.srcPrefix", "SRC/"]).await;
        git(&["config", "diff.dstPrefix", "DST/"]).await;
        std::fs::write(dir.path().join("x"), "two\n").unwrap();

        let first_line = |text: String| text.lines().next().unwrap_or_default().to_string();
        assert_eq!(first_line(git(&["diff"]).await), "diff --git a/x b/x");
        assert_eq!(
            first_line(git(&["diff", "HEAD"]).await),
            "diff --git a/x b/x"
        );

        // mnemonicPrefix OUTRANKS srcPrefix/dstPrefix whatever the `-c` order, so
        // its own pin is required (measured, git 2.51.1): re-enabled after the
        // runner's block, it wins over the still-pinned `a/` `b/`.
        assert_eq!(
            first_line(git(&["-c", "diff.mnemonicPrefix=true", "diff"]).await),
            "diff --git i/x w/x"
        );
    }

    /// A fixture home whose global config, default ignore and default attributes
    /// each have a rule the fixture repo's files match.
    struct GlobalFixture {
        _dir: tempfile::TempDir,
        home: String,
        gitconfig: String,
        repo: String,
    }

    async fn global_fixture() -> GlobalFixture {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-global-")
            .tempdir()
            .expect("create temp dir");
        let home = dir.path().join("home");
        let xdg_git = home.join(".config").join("git");
        std::fs::create_dir_all(&xdg_git).unwrap();
        let gitconfig = home.join(".gitconfig");
        std::fs::write(&gitconfig, "[gdfixture]\n\tpoison = global\n").unwrap();
        std::fs::write(xdg_git.join("ignore"), "ignored.txt\n").unwrap();
        std::fs::write(xdg_git.join("attributes"), "attr.txt gdattr\n").unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        std::fs::write(repo.join("ignored.txt"), "x\n").unwrap();
        std::fs::write(repo.join("attr.txt"), "x\n").unwrap();
        let repo = repo.to_string_lossy().into_owned();
        run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .expect("init");
        GlobalFixture {
            _dir: dir,
            home: home.to_string_lossy().into_owned(),
            gitconfig: gitconfig.to_string_lossy().into_owned(),
            repo,
        }
    }

    const POISON_READ: [&str; 3] = ["config", "--get", "gdfixture.poison"];
    const UNTRACKED: [&str; 3] = ["ls-files", "--others", "--exclude-standard"];
    const ATTR_READ: [&str; 4] = ["check-attr", "gdattr", "--", "attr.txt"];

    /// Pins `TEST_GIT_ENV`: through the runner a home's global config, default ignore
    /// and default attributes are all invisible; the same home is visible to a git
    /// spawned without the seam, and a caller's own `GIT_CONFIG_GLOBAL` still wins.
    #[tokio::test]
    async fn the_test_env_hides_global_and_default_xdg_config() {
        let fx = global_fixture().await;
        let home_env = [
            ("HOME", fx.home.as_str()),
            ("USERPROFILE", fx.home.as_str()),
        ];
        let runner = |args: &'static [&'static str]| {
            let repo = fx.repo.clone();
            async move {
                run_git_raw_env(Some(&repo), args, &home_env, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
            }
        };

        let poison = runner(&POISON_READ).await;
        assert_eq!(
            (poison.code, poison.stdout_lossy()),
            (1, String::new()),
            "the global config reached the runner"
        );
        let untracked = runner(&UNTRACKED).await.stdout_lossy();
        assert!(
            untracked.lines().any(|l| l == "ignored.txt"),
            "the default global ignore reached the runner: {untracked:?}"
        );
        let attr = runner(&ATTR_READ).await.stdout_lossy();
        assert_eq!(
            attr.trim(),
            "attr.txt: gdattr: unspecified",
            "the default global attributes reached the runner"
        );

        // The fixture is live: with only the seam's global and XDG arms lifted (the
        // NOSYSTEM pair kept, so a system excludesFile or attributesFile cannot mask
        // it) git reads all three rules.
        let git = git_bin().await.expect("resolve git");
        let direct = |args: &'static [&'static str]| {
            let mut cmd = Command::new(&git);
            cmd.args(args)
                .current_dir(&fx.repo)
                .test_git_env()
                .envs(home_env)
                .env_remove("GIT_CONFIG_GLOBAL")
                .env_remove("XDG_CONFIG_HOME")
                .stdin(Stdio::null());
            async move { cmd.output().await.expect("spawn git") }
        };
        let poison = direct(&POISON_READ).await;
        assert_eq!(String::from_utf8_lossy(&poison.stdout).trim(), "global");
        let untracked = direct(&UNTRACKED).await;
        let untracked = String::from_utf8_lossy(&untracked.stdout);
        assert!(
            !untracked.lines().any(|l| l == "ignored.txt") && untracked.contains("attr.txt"),
            "{untracked:?}"
        );
        let attr = direct(&ATTR_READ).await;
        assert_eq!(
            String::from_utf8_lossy(&attr.stdout).trim(),
            "attr.txt: gdattr: set"
        );

        // A caller's own pair is applied after the seam's and wins.
        let own = [
            ("HOME", fx.home.as_str()),
            ("USERPROFILE", fx.home.as_str()),
            ("GIT_CONFIG_GLOBAL", fx.gitconfig.as_str()),
        ];
        let poison = run_git_raw_env(Some(&fx.repo), &POISON_READ, &own, TEST_GIT_HANG_GUARD)
            .await
            .expect("read with a caller GIT_CONFIG_GLOBAL");
        assert_eq!(
            poison.stdout_lossy().trim(),
            "global",
            "a caller's GIT_CONFIG_GLOBAL lost to the seam"
        );
    }

    /// The refusal's parse over argv and env shapes; no git is spawned.
    #[test]
    fn the_global_write_check_reads_the_config_subcommand_only() {
        let own = [("GIT_CONFIG_GLOBAL", "own.config")];
        let lower = [("git_config_global", "own.config")];
        let null = [("GIT_CONFIG_GLOBAL", "/dev/null")];
        let own_then_null = [own[0], null[0]];
        let null_then_own = [null[0], own[0]];
        let own_then_lower_null = [own[0], ("git_config_global", "/dev/null")];
        // (argv, caller env, whether it writes the global file)
        type Row<'a> = (&'a [&'a str], &'a [(&'a str, &'a str)], bool);
        let table: [Row; 34] = [
            (&["config", "--global", "gd.fixture", "1"], &[], true),
            (
                &["config", "--global", "init.defaultBranch", "list"],
                &[],
                true,
            ),
            (&["config", "--global", "gd.fixture", "get"], &[], true),
            // After a leading option a subcommand word is an old-style key or section.
            (&["config", "--global", "--unset", "get"], &[], true),
            (
                &["config", "--global", "--remove-section", "get"],
                &[],
                true,
            ),
            (
                &["config", "--global", "--rename-section", "get", "got"],
                &[],
                true,
            ),
            (
                &["config", "--type", "bool", "--global", "k", "v"],
                &[],
                true,
            ),
            (
                &["config", "--type", "bool", "--global", "--get", "k"],
                &[],
                false,
            ),
            (
                &["config", "set", "--type", "bool", "--global", "k", "v"],
                &[],
                true,
            ),
            // git refuses two file options and writes nothing, so refusing it here is free.
            (&["config", "--file", "x", "--global", "k", "v"], &[], true),
            (&["config", "--global", "user.name", "--get"], &[], true),
            (
                &["config", "set", "--global", "user.name", "--list"],
                &[],
                true,
            ),
            (&["config", "--global", "--", "k", "--get"], &[], true),
            (
                &["--git-dir", ".git", "config", "set", "--global", "k", "v"],
                &[],
                true,
            ),
            (
                &["--namespace", "config", "config", "--global", "k", "v"],
                &[],
                true,
            ),
            (&["config", "--glob", "k", "v"], &[], true),
            (&["config", "--g", "k", "v"], &[], false),
            (&["config", "user.name", "--global"], &[], false),
            (&["config", "set", "user.name", "--global"], &[], false),
            (&["config", "--global", "--get", "k"], &[], false),
            (&["config", "--global", "gd.fixture", "1"], &null, true),
            (&["add", "--", "config", "--global"], &[], false),
            (
                &["-c", "k=v", "config", "--global", "--get", "x"],
                &[],
                false,
            ),
            (&["-C", "config", "add", "config", "--global"], &[], false),
            (&["config", "get", "--global", "k"], &[], false),
            (&["config", "list", "--global"], &[], false),
            (&["config", "--global", "-l"], &[], false),
            (
                &["config", "--global", "--type=bool", "--get", "x"],
                &[],
                false,
            ),
            (&["config", "user.name", "x"], &[], false),
            (&["config", "--global", "gd.fixture", "1"], &own, false),
            (
                &["config", "--global", "gd.fixture", "1"],
                &lower,
                !cfg!(windows),
            ),
            // The child sees the last pair of a name.
            (&["config", "--global", "k", "v"], &own_then_null, true),
            (&["config", "--global", "k", "v"], &null_then_own, false),
            (
                &["config", "--global", "k", "v"],
                &own_then_lower_null,
                cfg!(windows),
            ),
        ];
        for (args, envs, writes) in table {
            assert_eq!(
                writes_global_config(args, envs),
                writes,
                "{args:?} {envs:?}"
            );
        }
    }

    #[tokio::test]
    #[should_panic(expected = "tests never write the global git config through the runner")]
    async fn a_global_config_write_is_refused_in_tests() {
        // Harmless if the refusal regresses: unsetting a missing key never replaces the file.
        let _ = run_git(
            None,
            &["config", "--global", "--unset", "gd.fixture-never-set"],
            TEST_GIT_HANG_GUARD,
        )
        .await;
    }

    /// The refusal's companion: a global read and a write to a caller-owned global
    /// file both still run.
    #[tokio::test]
    async fn a_global_read_and_a_caller_owned_global_write_still_run() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-global-")
            .tempdir()
            .expect("create temp dir");
        let cwd = dir.path().to_string_lossy().into_owned();
        let read = run_git_raw(
            Some(&cwd),
            &["config", "--global", "--get", "gd.fixture"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("global read");
        assert_eq!((read.code, read.stdout_lossy()), (1, String::new()));

        let file = dir.path().join("global.config");
        std::fs::write(&file, "").unwrap();
        let file_str = file.to_string_lossy().into_owned();
        let write = run_git_raw_env(
            Some(&cwd),
            &["config", "--global", "gd.fixture", "1"],
            &[("GIT_CONFIG_GLOBAL", file_str.as_str())],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("caller-owned global write");
        assert_eq!(write.code, 0, "{}", write.stderr);
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("fixture = 1"), "{text:?}");
    }

    const INHERITED_PARAMS: &str = "'gdfixture.param'='inherited'";

    /// Child half of `an_inherited_git_config_never_reaches_the_runner`, run in a
    /// re-executed test binary whose environment carries both variables; passes
    /// trivially on its own, since only the parent sets [`PROBE_MARKER`].
    #[tokio::test]
    #[ignore = "run by an_inherited_git_config_never_reaches_the_runner"]
    async fn inherited_config_probe() {
        if std::env::var_os(PROBE_MARKER).is_none() {
            return;
        }
        for key in ["gdfixture.file", "gdfixture.param"] {
            let out = run_git_raw(None, &["config", "--get", key], TEST_GIT_HANG_GUARD)
                .await
                .unwrap_or_else(|e| panic!("git config --get {key}: {e}"));
            assert_eq!(
                (out.code, out.stdout_lossy()),
                (1, String::new()),
                "{key} reached the runner"
            );
        }
        println!("{PROBE_SENTINEL}: inherited_config_probe");
    }

    /// Pins `TEST_GIT_ENV_REMOVED`: an inherited `GIT_CONFIG` or
    /// `GIT_CONFIG_PARAMETERS` never reaches a runner git. Inheritance needs a parent
    /// environment, which a test can't set in-process without racing every other
    /// test's env reads, so the probe runs in a re-executed copy of this binary.
    #[tokio::test]
    async fn an_inherited_git_config_never_reaches_the_runner() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-inherit-")
            .tempdir()
            .expect("create temp dir");
        let file = dir.path().join("inherited.config");
        std::fs::write(&file, "[gdfixture]\n\tfile = inherited\n").unwrap();

        // The fixture is live: a git given the seam's env and then one variable reads
        // that key. One variable per read, since a set `GIT_CONFIG` makes `git config`
        // read that file alone, command-line parameters included (measured, 2.51.1).
        let file_str = file.to_string_lossy().into_owned();
        let git = git_bin().await.expect("resolve git");
        for (key, var, value) in [
            ("gdfixture.file", "GIT_CONFIG", file_str.as_str()),
            ("gdfixture.param", "GIT_CONFIG_PARAMETERS", INHERITED_PARAMS),
        ] {
            let out = Command::new(&git)
                .args(["config", "--get", key])
                .test_git_env()
                .env(var, value)
                .current_dir(dir.path())
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output();
            let out = tokio::time::timeout(TEST_GIT_HANG_GUARD, out)
                .await
                .expect("git hung")
                .expect("spawn git");
            assert_eq!(
                String::from_utf8_lossy(&out.stdout).trim(),
                "inherited",
                "the {key} fixture is not live: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        // A non-repo cwd, so the probe's `run_git_raw(None, …)` reads no repo config.
        let exe = std::env::current_exe().expect("current test binary");
        let child = Command::new(exe)
            .args([
                "--exact",
                "git::runner::config_tests::inherited_config_probe",
                "--ignored",
                "--test-threads=1",
                "--nocapture",
            ])
            .current_dir(dir.path())
            .env(PROBE_MARKER, "1")
            .env("GIT_CONFIG", &file)
            .env("GIT_CONFIG_PARAMETERS", INHERITED_PARAMS)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output();
        let out = tokio::time::timeout(TEST_GIT_HANG_GUARD, child)
            .await
            .expect("the probe binary hung")
            .expect("spawn the probe binary");
        assert_probe_passed(&out, "inherited_config_probe");
    }

    /// Set by a parent for its re-executed child; a child without it skips its checks.
    const PROBE_MARKER: &str = "GD_TEST_GIT_ENV_PROBE";
    /// Printed by a child that ran its checks, followed by its name.
    const PROBE_SENTINEL: &str = "git-env probe checked";

    /// libtest exits 0 with "0 passed" on a filter that matches nothing, and a child
    /// that skipped its checks passes too, so the sentinel must also be printed.
    fn assert_probe_passed(out: &std::process::Output, probe: &str) {
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success()
                && stdout.contains("1 passed")
                && stdout.contains(&format!("{PROBE_SENTINEL}: {probe}")),
            "probe failed ({:?})\nstdout:\n{stdout}\nstderr:\n{}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// Child half of `an_inherited_git_dir_never_reaches_the_runner`, run from the inner
    /// repository with the outer one's `GIT_DIR` and `GIT_INDEX_FILE` inherited; passes
    /// trivially on its own, since only the parent sets [`PROBE_MARKER`].
    #[tokio::test]
    #[ignore = "run by an_inherited_git_dir_never_reaches_the_runner"]
    async fn inherited_repository_probe() {
        if std::env::var_os(PROBE_MARKER).is_none() {
            return;
        }
        for (args, answer) in [
            (&["rev-parse", "--git-dir"][..], ".git"),
            (&["ls-files"][..], "inner.txt"),
        ] {
            let out = run_git_raw(None, args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap_or_else(|e| panic!("git {args:?}: {e}"));
            assert_eq!(
                (out.code, out.stdout_lossy().trim()),
                (0, answer),
                "git {args:?} read another repository"
            );
        }
        println!("{PROBE_SENTINEL}: inherited_repository_probe");
    }

    /// Pins `TEST_GIT_ENV_REMOVED`'s repository arm: an inherited `GIT_DIR` or
    /// `GIT_INDEX_FILE` never aims a runner git at another repository, re-executed for
    /// the same reason as `an_inherited_git_config_never_reaches_the_runner`.
    #[tokio::test]
    async fn an_inherited_git_dir_never_reaches_the_runner() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-inherit-repo-")
            .tempdir()
            .expect("create temp dir");
        let mut repos = Vec::new();
        for name in ["outer", "inner"] {
            let repo = dir.path().join(name);
            std::fs::create_dir(&repo).unwrap();
            std::fs::write(repo.join(format!("{name}.txt")), "x\n").unwrap();
            let path = repo.to_string_lossy().into_owned();
            for args in [
                &["init", "-q"][..],
                &["add", "--", &format!("{name}.txt")][..],
            ] {
                run_git(Some(&path), args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap_or_else(|e| panic!("git {args:?}: {e}"));
            }
            repos.push(repo);
        }
        let (outer, inner) = (&repos[0], &repos[1]);
        let git_dir = outer.join(".git");
        let index = git_dir.join("index");

        // The fixture is live: a git given the seam's env and then one variable reads
        // the outer repository from the inner one's folder.
        let git = git_bin().await.expect("resolve git");
        let git_dir_str = git_dir.to_string_lossy().into_owned();
        for (args, var, value, answer) in [
            (
                &["rev-parse", "--git-dir"][..],
                "GIT_DIR",
                &git_dir,
                git_dir_str.as_str(),
            ),
            (&["ls-files"][..], "GIT_INDEX_FILE", &index, "outer.txt"),
        ] {
            let out = Command::new(&git)
                .args(args)
                .test_git_env()
                .env(var, value)
                .current_dir(inner)
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output();
            let out = tokio::time::timeout(TEST_GIT_HANG_GUARD, out)
                .await
                .expect("git hung")
                .expect("spawn git");
            assert_eq!(
                String::from_utf8_lossy(&out.stdout).trim(),
                answer,
                "the {var} fixture is not live: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        let exe = std::env::current_exe().expect("current test binary");
        let child = Command::new(exe)
            .args([
                "--exact",
                "git::runner::config_tests::inherited_repository_probe",
                "--ignored",
                "--test-threads=1",
                "--nocapture",
            ])
            .current_dir(inner)
            .env(PROBE_MARKER, "1")
            .env("GIT_DIR", &git_dir)
            .env("GIT_INDEX_FILE", &index)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output();
        let out = tokio::time::timeout(TEST_GIT_HANG_GUARD, child)
            .await
            .expect("the probe binary hung")
            .expect("spawn the probe binary");
        assert_probe_passed(&out, "inherited_repository_probe");
    }

    /// git's `local_repo_env` (environment.c at v2.51.1), its macros resolved through
    /// environment.h at the same tag.
    const GIT_LOCAL_REPO_ENV: [&str; 15] = [
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
        "GIT_OBJECT_DIRECTORY",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_GRAFT_FILE",
        "GIT_INDEX_FILE",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_REPLACE_REF_BASE",
        "GIT_PREFIX",
        "GIT_SHALLOW_FILE",
        "GIT_COMMON_DIR",
    ];

    /// Every repository-local name git itself clears is removed, except
    /// `GIT_CONFIG_COUNT` (`TEST_GIT_ENV` sets it, so an inherited count never holds), and
    /// so are the template dir and the names that outrank a test's own author and committer.
    #[test]
    fn removed_env_covers_gits_local_repo_env() {
        for name in GIT_LOCAL_REPO_ENV
            .into_iter()
            .filter(|n| *n != "GIT_CONFIG_COUNT")
            .chain([
                "GIT_TEMPLATE_DIR",
                "GIT_AUTHOR_NAME",
                "GIT_AUTHOR_EMAIL",
                "GIT_COMMITTER_NAME",
                "GIT_COMMITTER_EMAIL",
            ])
        {
            assert!(
                TEST_GIT_ENV_REMOVED.contains(&name),
                "{name} is not removed"
            );
        }
        assert!(!TEST_GIT_ENV_REMOVED.contains(&"GIT_CONFIG_COUNT"));
        assert!(TEST_GIT_ENV
            .iter()
            .any(|(name, _)| *name == "GIT_CONFIG_COUNT"));
        assert!(!TEST_GIT_ENV_REMOVED.contains(&"GIT_CEILING_DIRECTORIES"));
    }

    /// Each `set_var` in `sources` that isn't a call with a literal name outside
    /// `GIT_CONFIG_*`, as `file: code`; a name it can't read counts. An aliased import
    /// (`use std::env::set_var as x`) is out of its sight.
    fn process_git_config_writes(sources: &[(String, String)]) -> Vec<String> {
        let mut found = Vec::new();
        for (file, text) in sources.iter().filter(|(_, text)| text.contains("set_var")) {
            let scan = crate::source_scan::Scan::file(file, text);
            for path in scan.paths("set_var").iter() {
                let call = path.parent().filter(|_| path.is_callee());
                let name = call.and_then(|call| call.arg(0)).and_then(|a| a.value());
                if name.is_none_or(|n| n.to_ascii_uppercase().starts_with("GIT_CONFIG")) {
                    found.push(format!("{file}: {}", call.unwrap_or(path).src()));
                }
            }
        }
        found
    }

    /// Every runner git allows the file transport from its start, so no test needs to
    /// switch it on for the process: a config that changes between two reads makes the
    /// stash compound refuse another test's pull. A caller's own count still wins.
    #[tokio::test]
    async fn the_file_transport_is_allowed_per_child_and_never_by_the_process() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().into_owned();
        let read = ["config", "--get", "protocol.file.allow"];
        for (envs, answer) in [
            (&[][..], (0, "always")),
            (&[("GIT_CONFIG_COUNT", "0")][..], (1, "")),
        ] {
            let out = run_git_raw_env(Some(&cwd), &read, envs, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!((out.code, out.stdout_lossy().trim()), answer, "{envs:?}");
        }

        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut sources = Vec::new();
        crate::github::repo_meta::tests::rust_sources(&root, &mut sources);
        for needed in ["/agent.rs", "/git/runner.rs", "/git/submodule/mod.rs"] {
            assert!(
                sources.iter().any(|(file, _)| file.ends_with(needed)),
                "{needed} was not read"
            );
        }
        assert_eq!(process_git_config_writes(&sources), Vec::<String>::new());

        let planted = r#"
            mod tests {
                fn f(name: &str) {
                    std::env::set_var("GD_OTHER", "1");
                    std::env::set_var("GIT_CONFIG_COUNT", "1");
                    std::env::set_var(name, "1");
                    let set = std::env::set_var;
                }
            }
        "#;
        assert_eq!(
            process_git_config_writes(&[("x.rs".into(), planted.into())]),
            [
                r#"x.rs: std::env::set_var("GIT_CONFIG_COUNT", "1")"#,
                r#"x.rs: std::env::set_var(name, "1")"#,
                "x.rs: std::env::set_var",
            ]
        );
    }
}

#[cfg(test)]
mod toplevel_tests {
    use super::*;

    #[test]
    fn a_toplevel_is_the_printed_path_or_a_refusal() {
        const LINE_BREAK: Result<&str, &str> =
            Err("GitDesktop can't open a repository whose folder name ends in a line break.");
        const NOT_UNICODE: Result<&str, &str> =
            Err("GitDesktop can't open a repository whose path isn't valid Unicode.");
        let everywhere: &[(&[u8], _)] = &[
            (b"", Ok("")),
            (b"\n", Ok("")),
            (b"/a/work", Ok("/a/work")),
            (b"/a/work\n", Ok("/a/work")),
            (b"/a/work \n", Ok("/a/work ")),
            (b"/a\n/work\n", Ok("/a\n/work")),
            (b"/a/wo\r\nrk\n", Ok("/a/wo\r\nrk")),
            (b"/a/caf\xc3\xa9\n", Ok("/a/caf\u{e9}")),
            (b"/a/caf\xe9\n", NOT_UNICODE),
            (b"/a/caf\xe9", NOT_UNICODE),
        ];
        let here: &[(&[u8], _)] = if cfg!(windows) {
            &[
                (b"\r\n", Ok("")),
                (b"C:/a/work\r\n", Ok("C:/a/work")),
                (b"C:/a/work\n\n", Ok("C:/a/work")),
                (b"C:/a/work\r", Ok("C:/a/work")),
            ]
        } else {
            &[
                (b"/a/work\n\n", LINE_BREAK),
                (b"/a/work\r\n", LINE_BREAK),
                (b"/a/work\r", LINE_BREAK),
                (b"/a/work\n\n\n", LINE_BREAK),
            ]
        };
        for (stdout, want) in everywhere.iter().chain(here) {
            let answer = toplevel_from(stdout);
            let answer = match &answer {
                Ok(path) => Ok(path.as_str()),
                Err(AppError::Command(message)) => Err(message.as_str()),
                Err(other) => panic!("{other:?}"),
            };
            assert_eq!(answer, *want, "{}", stdout.escape_ascii());
        }
    }
}

#[cfg(test)]
mod config_write_lock_tests {
    use super::*;

    async fn git(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
            .stdout_lossy()
    }

    async fn seeded_repo(tag: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-runner-{tag}-"))
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo = repo.to_string_lossy().into_owned();
        git(&repo, &["init", "-q"]).await;
        git(&repo, &["config", "user.email", "t@t.local"]).await;
        git(&repo, &["config", "user.name", "T"]).await;
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
        (dir, repo)
    }

    async fn config_value(repo: &str, key: &str) -> String {
        git(repo, &["config", "--get", key])
            .await
            .trim()
            .to_string()
    }

    /// Every checkout of one repository writes the same `.git/config`, so a linked
    /// worktree lands on the main checkout's mutex and another repository on its own.
    #[tokio::test]
    async fn config_writers_share_one_mutex_per_repository() {
        let (dir, repo) = seeded_repo("cfg-mutex-key").await;
        let wt = dir.path().join("wt").to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-q", "-b", "side", &wt, "HEAD"]).await;
        let (_other_dir, other) = seeded_repo("cfg-mutex-other").await;

        let main = config_write_lock(&repo).await;
        assert!(Arc::ptr_eq(&main, &config_write_lock(&wt).await));
        assert!(!Arc::ptr_eq(&main, &config_write_lock(&other).await));
    }

    /// The try form, over the mutex of the app's cached identity, runs only while no waiting
    /// form of the repository does, whichever checkout each names, and leaves it free again.
    #[tokio::test]
    async fn the_config_write_try_form_runs_only_while_the_mutex_is_free() {
        let (dir, repo) = seeded_repo("cfg-mutex-try").await;
        let wt = dir.path().join("wt").to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-q", "-b", "side", &wt, "HEAD"]).await;
        let state = AppState::default();
        for (waits, tries) in [(&repo, &repo), (&repo, &wt), (&wt, &repo)] {
            let mutex = &config_mutex(&state.repo_identity_cached(tries).await.unwrap());
            let inside = with_config_write_lock(waits, |_held| async move {
                try_with_config_write_lock(mutex, || async { 1 }).await
            });
            assert_eq!(inside.await, None, "{waits} {tries}");
            let waiting = &config_write_lock(waits).await;
            let free = || async { waiting.try_lock().is_ok() };
            for _ in 0..2 {
                assert_eq!(try_with_config_write_lock(mutex, free).await, Some(false));
            }
            assert!(free().await);
        }
    }

    /// A config-only writer takes the mutex alone: a held working-tree domain never
    /// delays it. The bound only turns a regression's hang into a failure.
    #[tokio::test]
    async fn a_config_only_write_never_waits_on_the_working_tree_domain() {
        let state = AppState::default();
        let (_dir, repo) = seeded_repo("cfg-no-domain").await;
        let domain = state.working_tree_lock(&repo).await;
        let _held = acquire_repo_lock(&domain, Duration::ZERO, "a commit")
            .await
            .expect("the domain is free");

        let out = tokio::time::timeout(
            Duration::from_secs(60),
            run_git_config_write(&repo, &["config", "gd.probe", "1"], DEFAULT_TIMEOUT),
        )
        .await
        .expect("a config-only write is not queued behind the domain")
        .expect("the write runs");
        assert_eq!(out.code, 0, "{}", out.stderr);
    }

    /// Mutual exclusion, pinned by event order rather than timing. On a current-thread
    /// runtime a writer runs uninterrupted from its "waiting" event to its next await,
    /// so it could log "acquired" ahead of the test's "released" only if the mutex
    /// never parked it. Both writer kinds, the domain-holding one included.
    #[tokio::test(flavor = "current_thread")]
    async fn a_held_config_mutex_parks_every_writer_until_released() {
        let state = Arc::new(AppState::default());
        let (_dir, repo) = seeded_repo("cfg-mutex-exclusion").await;
        for mutating in [false, true] {
            let blocker = config_write_lock(&repo).await.lock_owned().await;
            let log = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
            let (tx, rx) = tokio::sync::oneshot::channel::<()>();
            let tx = std::sync::Mutex::new(Some(tx));
            let events: Arc<dyn Fn(&'static str) + Send + Sync> = {
                let log = Arc::clone(&log);
                Arc::new(move |event| {
                    log.lock().unwrap().push(event);
                    if event == "waiting" {
                        if let Some(tx) = tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                    }
                })
            };
            let (state_w, repo_w) = (Arc::clone(&state), repo.clone());
            let writer = tokio::spawn(CONFIG_WRITE_LOCK_EVENTS.scope(events, async move {
                let args = ["config", "gd.exclusive", "1"];
                if mutating {
                    run_git_mutating_config_write(
                        &state_w,
                        &repo_w,
                        &args,
                        DEFAULT_TIMEOUT,
                        |out, _| async move { Ok(out) },
                    )
                    .await
                } else {
                    run_git_config_write(&repo_w, &args, DEFAULT_TIMEOUT).await
                }
            }));

            rx.await.expect("the writer reached the mutex");
            log.lock().unwrap().push("released");
            drop(blocker);
            let out = tokio::time::timeout(Duration::from_secs(60), writer)
                .await
                .expect("the writer finishes once released")
                .unwrap()
                .expect("the write runs");
            assert_eq!(out.code, 0, "{}", out.stderr);
            assert_eq!(
                *log.lock().unwrap(),
                ["waiting", "released", "acquired", "freed"],
                "mutating writer: {mutating}"
            );
        }
    }

    /// Lock order is domain, then mutex. A mutating config write parked on the
    /// mutex WHILE holding the domain, and a config-only write queued on the same
    /// mutex, both finish once it frees: the wait graph has no cycle. Exclusion
    /// itself is pinned by the event-order test above.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_mutating_and_a_plain_config_write_overlap_without_deadlock() {
        let state = Arc::new(AppState::default());
        let (_dir, repo) = seeded_repo("cfg-lock-order").await;
        let blocker = config_write_lock(&repo).await.lock_owned().await;

        let mutating = tokio::spawn({
            let (state, repo) = (Arc::clone(&state), repo.clone());
            async move {
                run_git_mutating_config_write(
                    &state,
                    &repo,
                    &["config", "gd.mutating", "1"],
                    DEFAULT_TIMEOUT,
                    |out, _| async move { Ok(out) },
                )
                .await
            }
        });
        // Parked holding the domain: its holder label is published only while held.
        let domain = state.working_tree_lock(&repo).await;
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        while domain.holder_label().is_none() {
            assert!(
                std::time::Instant::now() < deadline,
                "the mutating write never took the domain"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let plain = tokio::spawn({
            let repo = repo.clone();
            async move {
                run_git_config_write(&repo, &["config", "gd.plain", "1"], DEFAULT_TIMEOUT).await
            }
        });

        drop(blocker);
        let bound = Duration::from_secs(60);
        tokio::time::timeout(bound, mutating)
            .await
            .expect("no deadlock")
            .unwrap()
            .expect("the mutating write lands");
        let out = tokio::time::timeout(bound, plain)
            .await
            .expect("no deadlock")
            .unwrap()
            .expect("the plain write runs");
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert_eq!(config_value(&repo, "gd.mutating").await, "1");
        assert_eq!(config_value(&repo, "gd.plain").await, "1");
        assert_eq!(domain.holder_label(), None, "and the domain is released");
    }
}

#[cfg(test)]
mod tree_kill_tests {
    use super::*;
    use crate::proc_tree::test_support::{
        remove_when_free, started_within, wait_until, Holder, HostShell, Keeps, HANG_GUARD,
    };
    use std::path::{Path, PathBuf};

    const COMMIT: &[&str] = &["commit", "--allow-empty", "-m", "x"];

    /// A repo whose pre-commit hook the test writes, plus the files the hook waits
    /// on. The gate and hold files sit beside the holder's directory, never in it
    /// (its names are reserved).
    struct HookRepo {
        repo: String,
        gate: PathBuf,
        hold: PathBuf,
        holder_dir: PathBuf,
    }

    /// Fixture steps run through the runner, with a LOCAL identity so the commit
    /// never depends on a global one.
    async fn hook_repo(dir: &Path) -> HookRepo {
        let repo = dir.join("repo");
        let holder_dir = dir.join("hold");
        std::fs::create_dir(&repo).expect("create the repo dir");
        std::fs::create_dir(&holder_dir).expect("create the holder dir");
        let repo = repo.to_string_lossy().into_owned();
        for args in [
            &["init", "-q"][..],
            &["config", "user.email", "t@t.local"],
            &["config", "user.name", "T"],
        ] {
            run_git(Some(&repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap_or_else(|e| panic!("git {args:?}: {e}"));
        }
        HookRepo {
            repo,
            gate: dir.join("gate.flag"),
            hold: dir.join("hook.hold"),
            holder_dir,
        }
    }

    /// Waits while the gate file is absent, under [`hold_loop`]'s leak cap.
    fn gate_loop(gate: &Path) -> String {
        format!(
            "i=0; while [ ! -e {} ] && [ \"$i\" -lt 18000 ]; do sleep 0.05; i=$((i+1)); done",
            sh_path(gate)
        )
    }

    fn write_hook(repo: &str, lines: &[String]) {
        write_named_hook(repo, "pre-commit", lines);
    }

    fn write_named_hook(repo: &str, name: &str, lines: &[String]) {
        let hooks = Path::new(repo).join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).expect("create the hooks dir");
        crate::test_exec::write_executable(
            &hooks.join(name),
            &format!("#!/bin/sh\n{}\n", lines.join("\n")),
        );
    }

    fn open_gate(gate: &Path) {
        std::fs::write(gate, "").expect("open the gate");
    }

    fn describe(result: &AppResult<GitOutput>) -> String {
        match result {
            Ok(out) => format!("exit {}: {}", out.code, out.stderr),
            Err(e) => format!("{e:?}"),
        }
    }

    /// A timed-out git takes its whole process tree down: the hook's holder dies
    /// when the run's future is dropped, which is all a timeout does. The test drives
    /// that drop itself once the holder has started, so no budget races startup.
    /// On Windows the armed process can be the `cmd\git.exe` shim (`git_bin` follows
    /// PATH), and the gate holds neither the real git nor the hook's sh: the verdict
    /// there rests on the accepted assign-after-spawn race, a lost race reading as a
    /// red at the ceiling. The gate opens right after the run's first poll, so it still
    /// holds the hook's first child until then.
    #[tokio::test]
    async fn a_timed_out_git_takes_its_hook_down_with_it() {
        // The spaces test the quoting of the hook's sh paths (`sh_path`, `sh_quote`).
        let dir = tempfile::Builder::new()
            .prefix("gd-runner- q ")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let holder = Holder::new(&fx.holder_dir);
        write_hook(
            &fx.repo,
            &[
                gate_loop(&fx.gate),
                holder.launch_snippet(HostShell::Sh, Keeps::Both),
                hold_loop(&fx.hold),
            ],
        );
        let hold = HoldFile::create(&fx.hold);

        let mut run = Box::pin(run_git(Some(&fx.repo), COMMIT, TEST_GIT_HANG_GUARD));
        let started = async {
            open_gate(&fx.gate);
            assert!(
                started_within(&holder, HANG_GUARD).await,
                "the hook's holder never started"
            );
        };
        tokio::select! {
            biased;
            result = &mut run => panic!("the commit settled under its hook: {}", describe(&result)),
            () = started => {}
        }
        drop(run);
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the hook's holder outlived the abandoned run"
        );
        drop(hold);
        remove_when_free(dir);
    }

    /// The committed control for the test above: the same hook under a git killed
    /// directly, with no tree guard, leaves the holder running. On Windows the killed
    /// child can be the `cmd\git.exe` shim, whose real git finishes the commit once
    /// the hold file goes; the temp dir comes free only when that git has exited.
    #[tokio::test]
    async fn a_directly_killed_git_leaves_its_hook_running() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-direct-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let holder = Holder::new(&fx.holder_dir);
        write_hook(
            &fx.repo,
            &[
                gate_loop(&fx.gate),
                holder.launch_snippet(HostShell::Sh, Keeps::Both),
                hold_loop(&fx.hold),
            ],
        );
        let hold = HoldFile::create(&fx.hold);

        let mut cmd = Command::new(git_bin().await.expect("resolve git"));
        cmd.args(COMMIT)
            .current_dir(&fx.repo)
            .test_git_env()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = cmd.spawn().expect("spawn git");
        open_gate(&fx.gate);
        assert!(
            wait_until(|| holder.started(), HANG_GUARD),
            "the hook's holder never started"
        );
        child.start_kill().expect("kill git");
        child.wait().await.expect("reap git");
        assert!(
            holder.confirm_alive(HANG_GUARD),
            "the holder died with a git killed alone"
        );

        drop(hold);
        holder.release();
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the released holder never exited"
        );
        remove_when_free(dir);
    }

    /// The Timeout mapping: a hook that blocks until released outlasts any budget, so
    /// the error kind is the only thing asserted.
    #[tokio::test]
    async fn an_elapsed_budget_maps_to_timeout() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-budget-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        write_hook(&fx.repo, &[gate_loop(&fx.gate), hold_loop(&fx.hold)]);
        let hold = HoldFile::create(&fx.hold);

        // join! polls the run first, so git is spawned and armed before the gate opens.
        let (result, ()) = tokio::join!(
            run_git(Some(&fx.repo), COMMIT, Duration::from_secs(1)),
            async { open_gate(&fx.gate) },
        );
        assert!(
            matches!(result, Err(AppError::Timeout(1))),
            "{}",
            describe(&result)
        );
        drop(hold);
        remove_when_free(dir);
    }

    /// A reaped git disarms its guard, so a descendant it left behind on purpose
    /// (git's detached helpers) keeps running after the call returns. On Windows, when
    /// the armed process is the `cmd\git.exe` shim and the assignment loses the accepted
    /// race, the holder was never in the job, so its survival says nothing about the
    /// disarm: the unix legs and proc_tree's `disarmed_job_close_leaves_the_tree_running`
    /// and `a_disarmed_guard_spares_the_tree` decide it.
    #[tokio::test]
    async fn a_reaped_git_leaves_a_detached_descendant_running() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-detached-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let holder = Holder::new(&fx.holder_dir);
        write_hook(
            &fx.repo,
            &[
                gate_loop(&fx.gate),
                holder.launch_snippet(HostShell::Sh, Keeps::Neither),
                "exit 0".to_string(),
            ],
        );

        let (result, ()) = tokio::join!(
            run_git(Some(&fx.repo), COMMIT, TEST_GIT_HANG_GUARD),
            async { open_gate(&fx.gate) },
        );
        if let Err(e) = result {
            panic!("the commit returns once its hook exits: {e:?}");
        }
        assert!(
            wait_until(|| holder.started(), HANG_GUARD),
            "the hook's holder never started"
        );
        assert!(
            holder.confirm_alive(HANG_GUARD),
            "the holder died with the reaped git"
        );
        holder.release();
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the released holder never exited"
        );
        remove_when_free(dir);
    }

    /// While a link is a folder, a git that fails leaves no process behind that could delete
    /// through the link once it is back. Any other run leaves its processes alone.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_failed_git_takes_its_tree_along_while_links_are_out() {
        use crate::git::junctions::test_support::{assert_linked, link_inside, spawns_with};
        use crate::git::junctions::Removal;
        use std::sync::atomic::{AtomicBool, Ordering};

        for (has_link, is_asked, hook_exit) in [
            (true, false, 3),
            (true, true, 3),
            (true, false, 0),
            (true, true, 0),
            (false, false, 3),
            (false, true, 3),
        ] {
            let case = format!("link {has_link}, asked {is_asked}, hook exit {hook_exit}");
            let dir = tempfile::Builder::new()
                .prefix("gd-runner-links-")
                .tempdir()
                .expect("create temp dir");
            let fx = hook_repo(dir.path()).await;
            let holder = Holder::new(&fx.holder_dir);
            write_hook(
                &fx.repo,
                &[
                    gate_loop(&fx.gate),
                    holder.launch_snippet(HostShell::Sh, Keeps::Both),
                    gate_loop(&fx.holder_dir.join("started")),
                    format!("exit {hook_exit}"),
                ],
            );
            let (folder, away) = (dir.path().join("wt"), dir.path().join("away"));
            std::fs::create_dir(&folder).unwrap();
            std::fs::create_dir(&away).unwrap();
            let link = folder.join("link");
            let data = has_link.then(|| link_inside(dir.path(), &link, &away));
            let folder = folder.to_string_lossy();
            let removal = Removal::of_submodule(&folder).await.unwrap();
            assert_eq!(removal.has_links(), has_link);

            let git = run_git_raw(Some(&fx.repo), COMMIT, TEST_GIT_HANG_GUARD);
            let guarded = async {
                match is_asked {
                    true => removal.ask(true, git).await,
                    false => removal.run(true, git).await,
                }
            };
            // From that hook on the run doesn't pause before git is spawned and in its job.
            let is_near = Arc::new(AtomicBool::new(false));
            let near = is_near.clone();
            let guarded = spawns_with(
                &["commit"],
                move || near.store(true, Ordering::Relaxed),
                guarded,
            );
            let open = async {
                while !is_near.load(Ordering::Relaxed) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                open_gate(&fx.gate);
            };
            let both = async { tokio::join!(guarded, open) };
            let ended = tokio::time::timeout(HANG_GUARD, both).await;
            let ((out, _), ()) =
                ended.expect("no git ran, or the run waited for its hook's process");
            let out = out.unwrap();
            assert_eq!(out.code == 0, hook_exit == 0, "{case}: {}", out.stderr);
            assert!(holder.started(), "{case}");
            if let Some(data) = data {
                assert_linked(&link, &data);
            }
            match has_link && hook_exit != 0 {
                true => assert!(
                    wait_until(|| !holder.alive(), HANG_GUARD),
                    "{case}: the hook's holder outlived the failed git"
                ),
                false => end_holder(&holder),
            }
            remove_when_free(dir);
        }
    }

    /// A run of `args` whose output a process may still hold. Bounded, so a run that waits
    /// for that process fails here and takes it down.
    async fn run_past_its_holder(repo: &str, args: &[&str], gate: &Path) -> GitOutput {
        let (result, ()) = tokio::join!(
            tokio::time::timeout(
                HANG_GUARD,
                run_git_raw(Some(repo), args, TEST_GIT_HANG_GUARD)
            ),
            async { open_gate(gate) },
        );
        result
            .expect("the run waited for the process its hook left")
            .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
    }

    fn end_holder(holder: &Holder) {
        assert!(
            wait_until(|| holder.started(), HANG_GUARD),
            "the holder never started"
        );
        assert!(
            holder.confirm_alive(HANG_GUARD),
            "the holder died with the reaped git"
        );
        holder.release();
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the released holder never exited"
        );
    }

    /// The holder keeps the commit's stderr open and never ends by itself, so a run that
    /// returns at all returned before it did.
    #[tokio::test]
    async fn a_commit_returns_while_its_hooks_process_still_holds_its_output() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-held-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let holder = Holder::new(&fx.holder_dir);
        write_named_hook(
            &fx.repo,
            "post-commit",
            &[
                gate_loop(&fx.gate),
                "echo 'the hook ran' >&2".to_string(),
                holder.launch_snippet(HostShell::Sh, Keeps::Both),
            ],
        );

        let out = run_past_its_holder(&fx.repo, COMMIT, &fx.gate).await;
        assert_eq!((out.code, out.stderr.as_str()), (0, "the hook ran"));
        let printed = out.stdout_lossy();
        assert!(printed.contains("(root-commit)"), "{printed}");
        end_holder(&holder);
        remove_when_free(dir);
    }

    /// A refused commit keeps its exit code and its hook's message past the holder.
    #[tokio::test]
    async fn a_refused_commit_keeps_its_message_past_a_held_output() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-refused-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let holder = Holder::new(&fx.holder_dir);
        write_hook(
            &fx.repo,
            &[
                gate_loop(&fx.gate),
                holder.launch_snippet(HostShell::Sh, Keeps::Both),
                "echo 'lint failed: a.ts' >&2".to_string(),
                "exit 3".to_string(),
            ],
        );

        let out = run_past_its_holder(&fx.repo, COMMIT, &fx.gate).await;
        assert_eq!((out.code, out.stderr.as_str()), (1, "lint failed: a.ts"));
        let head = ["rev-parse", "--verify", "--quiet", "HEAD"];
        let head = run_git_raw(Some(&fx.repo), &head, TEST_GIT_HANG_GUARD)
            .await
            .expect("read HEAD");
        assert_eq!(head.code, 1, "nothing was committed");
        end_holder(&holder);
        remove_when_free(dir);
    }

    /// About 3 MB of numbered lines, far more than any pipe holds.
    fn long_text() -> String {
        (0..200_000).map(|i| format!("line {i:09}\n")).collect()
    }

    /// Both outputs stay held from before the first byte, so only git's exit ends the run,
    /// and every byte written by then still arrives.
    #[tokio::test]
    async fn a_held_output_loses_no_byte_git_wrote() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-bytes-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let holder = Holder::new(&fx.holder_dir);
        let text = long_text();
        let blob = run_git_input(
            Some(&fx.repo),
            &["hash-object", "-w", "--stdin"],
            Some(&text),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .expect("store the blob")
        .stdout_lossy();
        let print = format!("git cat-file blob {}", blob.trim());
        let script = dir.path().join("print.sh");
        crate::test_exec::write_executable(
            &script,
            &format!(
                "#!/bin/sh\n{}\n{}\n{print} >&2\n{print}\n",
                gate_loop(&fx.gate),
                holder.launch_snippet(HostShell::Sh, Keeps::Both),
            ),
        );
        let alias = format!("alias.print=!sh {}", sh_path(&script));

        let out = run_past_its_holder(&fx.repo, &["-c", &alias, "print"], &fx.gate).await;
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert!(
            out.stdout == text.as_bytes(),
            "stdout: {} bytes, expected {}",
            out.stdout.len(),
            text.len()
        );
        assert!(
            out.stderr == text.trim_end(),
            "stderr: {} bytes, expected {}",
            out.stderr.len(),
            text.trim_end().len()
        );
        end_holder(&holder);
        remove_when_free(dir);
    }

    /// A process a hook left writes to git's stderr after the run returned, more than a
    /// pipe holds, so a closed pipe and an unread one would each stop it.
    #[tokio::test]
    async fn a_process_a_hook_left_can_still_write_after_the_run() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-late-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let text = dir.path().join("late.txt");
        let (wrote, broke) = (dir.path().join("wrote"), dir.path().join("broke"));
        std::fs::write(&text, long_text()).expect("write the late text");
        let writer = format!(
            "( trap '' PIPE; {}; if cat {} >&2 2>/dev/null; then : > {}; else : > {}; fi ) \
             </dev/null >/dev/null &",
            hold_loop(&fx.hold),
            sh_path(&text),
            sh_path(&wrote),
            sh_path(&broke)
        );
        write_named_hook(&fx.repo, "post-commit", &[gate_loop(&fx.gate), writer]);
        let hold = HoldFile::create(&fx.hold);

        let out = run_past_its_holder(&fx.repo, COMMIT, &fx.gate).await;
        assert_eq!((out.code, out.stderr.as_str()), (0, ""));
        let ended = || wrote.exists() || broke.exists();
        assert!(!ended(), "the writer waits for the test");
        drop(hold);
        // Async polls, since the reader runs on this same thread.
        let _ = tokio::time::timeout(HANG_GUARD, async {
            while !ended() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        assert!(!broke.exists(), "the late write broke");
        assert!(wrote.exists(), "the late write never ended");
        remove_when_free(dir);
    }

    /// Ordinary runs beside the same git spawned directly: the same stdout, stderr and exit
    /// code for a success, a refusal, a silent miss, a long hook report, and stdin that git
    /// reads, leaves unread or refuses.
    #[tokio::test]
    async fn an_ordinary_run_returns_what_git_printed() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-plain-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let text = long_text();
        let report = dir.path().join("report.txt");
        std::fs::write(&report, &text).expect("write the report");
        for hook in ["post-commit", "pre-push"] {
            let lines = [format!("cat {} >&2", sh_path(&report))];
            write_named_hook(&fx.repo, hook, &lines);
        }
        let committed = run_git_raw(Some(&fx.repo), COMMIT, TEST_GIT_HANG_GUARD)
            .await
            .expect("commit");
        assert!(
            committed.code == 0 && committed.stderr == text.trim_end(),
            "exit {}, stderr {} bytes, expected {}",
            committed.code,
            committed.stderr.len(),
            text.trim_end().len()
        );

        let runs: [(&[&str], &str); 10] = [
            (&["log", "--format=%H %s"], ""),
            (&["status", "--porcelain=v2", "--branch"], ""),
            (&["rev-parse", "no-such-ref"], ""),
            (&["config", "--get", "no.such"], ""),
            (&["no-such-command"], ""),
            (&["push", "--dry-run", ".", "HEAD:refs/heads/x"], ""),
            (&["hash-object", "--stdin"], &text),
            (&["stripspace"], &text),
            (&["rev-parse", "HEAD"], &text),
            (&["apply", "-"], &text),
        ];
        let stdin = dir.path().join("stdin.txt");
        for (args, input) in runs {
            let given = Some(input).filter(|input| !input.is_empty());
            let ran = run_git_raw_input(Some(&fx.repo), args, given, TEST_GIT_HANG_GUARD)
                .await
                .unwrap_or_else(|e| panic!("git {args:?}: {e}"));
            std::fs::write(&stdin, input).expect("write the stdin file");
            let direct = Command::new(git_bin().await.expect("resolve git"))
                .args(args)
                .current_dir(&fx.repo)
                .test_git_env()
                .env("LC_ALL", "C")
                .stdin(std::fs::File::open(&stdin).expect("open the stdin file"))
                .output()
                .await
                .expect("spawn git");
            assert_eq!(Some(ran.code), direct.status.code(), "git {args:?}");
            assert!(ran.stdout == direct.stdout, "stdout of git {args:?}");
            let stderr = String::from_utf8_lossy(&direct.stderr);
            assert!(ran.stderr == stderr.trim_end(), "stderr of git {args:?}");
        }
        remove_when_free(dir);
    }

    /// A budget no other run here carries, so a `Timeout(77)` is this run's own.
    const BUDGET: Duration = Duration::from_secs(77);

    /// In a folder that does not exist a spawn attempt fails, as the second run shows, so
    /// only a run that never reached its spawn can answer with the timeout.
    #[tokio::test]
    async fn an_expiry_already_complete_ends_the_run_before_git_is_spawned() {
        let dir = tempfile::tempdir().expect("create temp dir");
        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        GIT_RUN_EXPIRY
            .scope(expire_before_spawn(&["commit"]), async {
                let expired = run_git_raw(Some(&missing), COMMIT, BUDGET).await;
                assert!(
                    matches!(expired, Err(AppError::Timeout(77))),
                    "{}",
                    describe(&expired)
                );
                let next = run_git_raw(Some(&missing), COMMIT, BUDGET).await;
                assert!(
                    matches!(next, Err(AppError::Io(_) | AppError::GitNotFound)),
                    "{}",
                    describe(&next)
                );
            })
            .await;
    }

    /// The expiry seam abandons a run as its timeout does: the hook's holder dies. The gate
    /// opens after the run's first poll, so the hook's first child starts under the guard.
    #[tokio::test]
    async fn an_expired_run_takes_its_started_hook_down_with_it() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-expiry-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let holder = Arc::new(Holder::new(&fx.holder_dir));
        write_hook(
            &fx.repo,
            &[
                gate_loop(&fx.gate),
                holder.launch_snippet(HostShell::Sh, Keeps::Both),
                hold_loop(&fx.hold),
            ],
        );
        let hold = HoldFile::create(&fx.hold);

        let (watched, gate) = (Arc::clone(&holder), fx.gate.clone());
        let expiry = expire_first_run(&["commit"], move || {
            let (watched, gate) = (Arc::clone(&watched), gate.clone());
            Box::pin(async move {
                tokio::task::yield_now().await;
                open_gate(&gate);
                assert!(
                    started_within(&watched, HANG_GUARD).await,
                    "the hook's holder never started"
                );
            })
        });
        let result = GIT_RUN_EXPIRY
            .scope(expiry, run_git_raw(Some(&fx.repo), COMMIT, BUDGET))
            .await;
        assert!(
            matches!(result, Err(AppError::Timeout(77))),
            "{}",
            describe(&result)
        );
        assert!(
            wait_until(|| !holder.alive(), HANG_GUARD),
            "the hook's holder outlived the expired run"
        );
        drop(hold);
        drop(holder);
        remove_when_free(dir);
    }

    /// The shared hook helper from a linked worktree, whose hooks live in the main
    /// repository: a `pre-commit` holds before the commit exists, a `post-commit` after it.
    /// Only the first matching run expires; the rest run as they would with no expiry.
    #[tokio::test]
    async fn a_held_hook_expires_only_the_first_run_of_its_verb() {
        let dir = tempfile::Builder::new()
            .prefix("gd-runner-held hook-")
            .tempdir()
            .expect("create temp dir");
        let fx = hook_repo(dir.path()).await;
        let git = |repo: String, args: &'static [&'static str]| async move {
            run_git(Some(&repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
                .stdout_lossy()
                .trim()
                .to_string()
        };
        git(fx.repo.clone(), COMMIT).await;
        git(
            fx.repo.clone(),
            &["worktree", "add", "-q", "--detach", "../linked tree"],
        )
        .await;
        let tree = dir.path().join("linked tree");
        let tree = tree.to_string_lossy().into_owned();

        for (hook, lands) in [("pre-commit", false), ("post-commit", true)] {
            let before = git(tree.clone(), &["rev-parse", "HEAD"]).await;
            let (expiry, hold) = expire_in_hook(&tree, hook, &["commit", "cherry-pick"]).await;
            GIT_RUN_EXPIRY
                .scope(expiry, async {
                    for stop in ["--quit", "--skip", "--abort"] {
                        let left = GIT_RUN_EXPIRY.with(|e| e(&["cherry-pick", stop]).is_none());
                        assert!(left, "{stop} is left alone");
                    }
                    let expired = run_git_raw(Some(&tree), COMMIT, BUDGET).await;
                    assert!(
                        matches!(expired, Err(AppError::Timeout(77))),
                        "{hook}: {}",
                        describe(&expired)
                    );
                    drop(hold);
                    let after = git(tree.clone(), &["rev-parse", "HEAD"]).await;
                    assert_eq!(after != before, lands, "{hook}");
                    let next = run_git_raw(Some(&tree), COMMIT, TEST_GIT_HANG_GUARD).await;
                    assert!(
                        matches!(&next, Ok(out) if out.code == 0),
                        "{hook}: {}",
                        describe(&next)
                    );
                })
                .await;
        }
        remove_when_free(dir);
    }
}

#[cfg(test)]
mod git_config_removal_tests {
    use crate::source_scan::{first_failing, flips, open_text, Scan};

    const SOURCE: &str = include_str!("runner.rs");

    /// Starts of the `env_remove` receivers whose statement carries an attribute.
    fn attributed_removals(scan: &Scan) -> Vec<usize> {
        struct Find<'a>(&'a Scan, Vec<usize>);
        impl<'ast> syn::visit::Visit<'ast> for Find<'_> {
            fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
                if call.method == "env_remove" && !call.attrs.is_empty() {
                    self.1.push(self.0.range_of(&*call.receiver).start);
                }
                syn::visit::visit_expr_method_call(self, call);
            }
        }
        let mut find = Find(scan, Vec::new());
        syn::visit::Visit::visit_file(&mut find, scan.ast());
        find.1
    }

    /// Every production git child loses `GIT_CONFIG`: an unconditional removal after
    /// `sanitize_child_env` and before the caller's `envs`, which may set it on purpose.
    fn git_config_removal(scan: &Scan) -> Result<(), String> {
        let removes = scan
            .methods("env_remove")
            .filter(|m| m.args_are(&["\"GIT_CONFIG\""]));
        let gated = attributed_removals(scan);
        let ungated = removes.filter(|m| !gated.contains(&m.at().start));
        first_failing(&[
            (!removes.is_empty(), "removes GIT_CONFIG"),
            (!ungated.is_empty(), "outside any cfg"),
            (
                scan.ordered(&[&scan.reach("sanitize_child_env"), &ungated]),
                "after sanitize_child_env",
            ),
            (
                scan.ordered(&[&ungated, &scan.methods("envs")]),
                "before the caller's envs",
            ),
        ])
    }

    #[test]
    fn every_production_git_child_drops_git_config() {
        let scan = Scan::of_fn("runner.rs", SOURCE, "run_git_spawn");
        assert_eq!(git_config_removal(&scan), Ok(()));
        let open = open_text(&scan);
        let statement = "    cmd.env_remove(\"GIT_CONFIG\");\n";
        assert_eq!(open.matches(statement).count(), 1, "one removal statement");
        flips(
            &git_config_removal,
            &scan,
            &open.replace(statement, ""),
            "the removal deleted",
            "removes GIT_CONFIG",
        );
        flips(
            &git_config_removal,
            &scan,
            &open.replace(statement, &format!("    #[cfg(test)]\n{statement}")),
            "the removal gated to test builds",
            "outside any cfg",
        );
        let envs = "    cmd.envs(envs.iter().copied());\n";
        flips(
            &git_config_removal,
            &scan,
            &open
                .replace(statement, "")
                .replace(envs, &format!("{envs}{statement}")),
            "the removal after the caller's envs",
            "before the caller's envs",
        );
    }
}
