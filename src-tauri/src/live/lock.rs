//! `driver.lock`: at most one GitDesktop process drives a session.

use std::fs::{File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

use crate::error::AppResult;

/// Always empty: on Windows no other process can read or write the file while it is locked.
const LOCK_FILE: &str = "driver.lock";

/// A probe holds the lock for an instant, so one failed try doesn't mean a holder.
const RETRY_AFTER: Duration = Duration::from_millis(50);

/// On macOS and Linux a child holds every lock this process held as it was forked, until its
/// exec. On a busy computer that takes a while.
const PATIENCE: Duration = Duration::from_secs(1);

/// Held until it is dropped or its process ends. A second handle in this same process is
/// refused like another process's.
#[derive(Debug)]
pub(crate) struct DriverLock {
    _file: File,
}

impl DriverLock {
    /// `None` = something else holds it, and has for [`PATIENCE`].
    pub(crate) async fn acquire(dir: &Path) -> AppResult<Option<Self>> {
        Self::acquire_within(dir, PATIENCE).await
    }

    /// The same for a caller that tries again by itself.
    pub(crate) async fn try_acquire(dir: &Path) -> AppResult<Option<Self>> {
        Self::acquire_within(dir, RETRY_AFTER).await
    }

    async fn acquire_within(dir: &Path, patience: Duration) -> AppResult<Option<Self>> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(LOCK_FILE))?;
        let is_ours = lock(&file, patience).await?;
        Ok(is_ours.then_some(Self { _file: file }))
    }

    /// Whether the lock is held right now, by this process or another. A lock that can't be
    /// read counts as held, so nobody treats that session as their own to settle.
    pub(crate) async fn probe(dir: &Path) -> bool {
        // Never creates the file: reading a session leaves its folder as it is.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(dir.join(LOCK_FILE));
        match file {
            Ok(file) => !lock(&file, RETRY_AFTER).await.unwrap_or(false),
            Err(e) => e.kind() != ErrorKind::NotFound,
        }
    }
}

async fn lock(file: &File, patience: Duration) -> std::io::Result<bool> {
    let since = tokio::time::Instant::now();
    loop {
        if try_lock(file)? {
            return Ok(true);
        }
        if since.elapsed() >= patience {
            return Ok(false);
        }
        tokio::time::sleep(RETRY_AFTER).await;
    }
}

fn try_lock(file: &File) -> std::io::Result<bool> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(TryLockError::WouldBlock) => Ok(false),
        Err(TryLockError::Error(e)) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_second_handle_in_one_process_gets_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let held = DriverLock::acquire(dir.path()).await.unwrap();
        assert!(held.is_some(), "a free lock is taken");
        let second = DriverLock::acquire(dir.path()).await.unwrap();
        assert!(second.is_none(), "the lock was handed out twice");

        // A child another test forks can keep a unix lock alive past this drop.
        #[cfg(windows)]
        {
            drop(held);
            let again = DriverLock::acquire(dir.path()).await.unwrap();
            assert!(again.is_some(), "dropping the lock frees it");
        }
    }

    #[tokio::test]
    async fn a_probe_is_true_only_while_the_lock_is_held() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!DriverLock::probe(dir.path()).await, "never locked");
        assert!(
            !dir.path().join(LOCK_FILE).exists(),
            "a probe leaves no file behind"
        );
        let held = DriverLock::acquire(dir.path()).await.unwrap();
        assert!(DriverLock::probe(dir.path()).await, "held");
        drop(held);
        #[cfg(windows)]
        assert!(!DriverLock::probe(dir.path()).await, "let go");
    }

    /// Another process's probe takes the lock for an instant.
    #[tokio::test]
    async fn an_instant_holder_does_not_read_as_a_driver() {
        let dir = tempfile::tempdir().unwrap();
        let probe = File::create(dir.path().join(LOCK_FILE)).unwrap();
        probe.try_lock().unwrap();
        let (taken, ()) = tokio::join!(DriverLock::acquire(dir.path()), async {
            // Both run on this one thread, so the first try has already failed here.
            tokio::task::yield_now().await;
            probe.unlock().unwrap();
        });
        assert!(taken.unwrap().is_some(), "one failed try was the answer");
    }

    /// A child that is being started holds every lock its parent held then, until its exec.
    #[tokio::test]
    async fn a_child_that_is_being_started_does_not_read_as_a_driver() {
        let dir = tempfile::tempdir().unwrap();
        let child = File::create(dir.path().join(LOCK_FILE)).unwrap();
        child.try_lock().unwrap();
        let (taken, ()) = tokio::join!(DriverLock::acquire(dir.path()), async {
            tokio::time::sleep(Duration::from_millis(400)).await;
            child.unlock().unwrap();
        });
        assert!(taken.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_missing_session_folder_is_an_error_not_a_free_lock() {
        let dir = tempfile::tempdir().unwrap();
        let gone = dir.path().join("gone");
        assert!(DriverLock::acquire(&gone).await.is_err());
        assert!(!DriverLock::probe(&gone).await, "nothing holds it either");
    }
}
