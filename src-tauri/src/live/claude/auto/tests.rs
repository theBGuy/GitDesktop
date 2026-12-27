//! No test here starts a real Claude Code. The record is one for the whole process, so each
//! test has versions that no other uses.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::super::tests::look_launch;
use super::*;
use crate::proc_tree::test_support::HANG_GUARD;

/// Says whether the process had ended when it was dropped.
struct Kept(PathBuf, Arc<Mutex<Option<bool>>>);

impl Drop for Kept {
    fn drop(&mut self) {
        *self.1.lock().unwrap() = Some(self.0.join("ended").exists());
    }
}

/// What each process that was asked left in the folder.
fn asked(folder: &Path) -> Vec<Value> {
    let files = std::fs::read_dir(folder).unwrap().map(|file| file.unwrap());
    let asked = files.filter(|file| file.file_name().to_string_lossy().starts_with("asked-"));
    asked
        .map(|file| serde_json::from_slice(&std::fs::read(file.path()).unwrap()).unwrap())
        .collect()
}

async fn until(what: &str, holds: impl Fn() -> bool) {
    let waiting = async {
        while !holds() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let waited = tokio::time::timeout(HANG_GUARD, waiting).await;
    waited.unwrap_or_else(|_| panic!("{what}"));
}

fn told(version: &str) -> [Auto; 2] {
    [Asker::Page, Asker::Engine].map(|asker| Auto::known_to(asker, version))
}

fn with_auto() -> [Auto; 2] {
    [
        Auto::For(vec!["default".into()]),
        Auto::For(vec!["default".into()]),
    ]
}

#[tokio::test]
async fn two_callers_share_one_look() {
    let version = "2.9.1 (Claude Code)";
    let folder = tempfile::tempdir().unwrap();
    let start = tempfile::tempdir().unwrap();
    assert_eq!(told(version), [Auto::Unread, Auto::Unasked]);
    assert!(!knows_auto(version));
    let ended = Arc::new(Mutex::new(None));
    let ask = || {
        let launch = Launch {
            cwd: start.path().to_path_buf(),
            ..look_launch("cli", folder.path())
        };
        let keep = Kept(folder.path().into(), ended.clone());
        learn_auto(launch, version, HANG_GUARD, keep)
    };
    let second = async {
        // Its own `keep` goes at once: the look isn't its own.
        let launch = look_launch("cli", folder.path());
        learn_auto(launch, version, HANG_GUARD, ()).await;
    };
    tokio::join!(ask(), second);
    assert_eq!(told(version), with_auto());
    assert!(knows_auto(version));
    until("the process ends", || ended.lock().unwrap().is_some()).await;
    assert_eq!(*ended.lock().unwrap(), Some(true), "dropped after its end");

    learn_auto(look_launch("cli", folder.path()), version, HANG_GUARD, ()).await;
    let asked = asked(folder.path());
    let [one] = &asked[..] else {
        panic!("asked once: {asked:?}")
    };
    let cwd = PathBuf::from(one["cwd"].as_str().unwrap());
    let canonical = |path: &Path| dunce::canonicalize(path).unwrap();
    assert_eq!(canonical(&cwd), canonical(start.path()));
    let args: Vec<_> = one["args"].as_array().unwrap().iter().collect();
    let last = [
        "--no-session-persistence",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ];
    assert_eq!(args[args.len() - 3..], last);
    for pair in [
        ["--setting-sources", "user"],
        ["--permission-mode", "default"],
    ] {
        assert!(
            args.windows(2).any(|two| two == pair),
            "{pair:?} in {args:?}"
        );
    }
    assert!(args.iter().any(|arg| *arg == "--strict-mcp-config"));
    assert!(!args.iter().any(|arg| *arg == "--mcp-config"));
}

#[tokio::test]
async fn a_slow_look_goes_on_and_fills_the_record() {
    let version = "2.9.2";
    let folder = tempfile::tempdir().unwrap();
    let launch = || look_launch("slow", folder.path());
    learn_auto(launch(), version, Duration::from_millis(100), ()).await;
    assert_eq!(told(version), [Auto::Asking, Auto::Unasked]);
    assert!(!knows_auto(version), "worth asking again");
    learn_auto(launch(), version, Duration::ZERO, ()).await;
    std::fs::write(folder.path().join("go"), "").unwrap();
    learn_auto(launch(), version, HANG_GUARD, ()).await;
    assert_eq!(told(version), with_auto());
    assert_eq!(asked(folder.path()).len(), 1);
}

#[tokio::test]
async fn a_failed_look_is_remembered_for_a_minute() {
    let folder = tempfile::tempdir().unwrap();
    for (kind, version) in [
        ("flag", "2.9.3"),
        ("refuses", "2.9.4"),
        ("unlisted", "2.9.5"),
    ] {
        let launch = look_launch(kind, folder.path());
        learn_auto(launch, version, HANG_GUARD, ()).await;
        assert_eq!(told(version), [Auto::Unread, Auto::Unasked], "{kind}");
        assert!(knows_auto(version), "{kind}");
    }
    // Nobody is asked again, a CLI that would answer included.
    let fresh = tempfile::tempdir().unwrap();
    let working = look_launch("cli", fresh.path());
    learn_auto(working, "2.9.3", HANG_GUARD, ()).await;
    assert_eq!(asked(fresh.path()).len(), 0);
    let numbers = (2, 9, 3);
    let Some(Look::Failed(at)) = look_at(numbers, Instant::now()) else {
        panic!("a failure")
    };
    let after = |seconds| look_at(numbers, at + Duration::from_secs(seconds));
    assert!(after(59).is_some());
    assert_eq!(after(60), None);
    let again = Running::begin(numbers, at + Duration::from_secs(60)).unwrap();
    assert_eq!(told("2.9.3")[0], Auto::Asking);
    drop(again);

    // One that never answers is no failure until its time is up.
    let launch = look_launch("silent", folder.path());
    let limit = Duration::from_secs(1);
    learn(launch, (2, 9, 6), Duration::from_millis(50), limit, ()).await;
    assert_eq!(told("2.9.6")[0], Auto::Asking);
    until("its time is up", || knows_auto("2.9.6")).await;
    assert_eq!(told("2.9.6"), [Auto::Unread, Auto::Unasked]);

    auto_unread("2.9.7");
    assert_eq!(told("2.9.7")[0], Auto::Unread);
    assert!(knows_auto("2.9.7"));
}

fn list(names: &[&str]) -> Value {
    let entry = |name: &&str| json!({ "value": name, "supportsAutoMode": true });
    Value::from_iter(names.iter().map(entry))
}

fn of(names: &[&str]) -> Auto {
    Auto::For(names.iter().map(|name| name.to_string()).collect())
}

/// What connections name is offered by the page alone where no look runs, until one has answered.
#[tokio::test]
async fn a_connections_list_is_no_answer() {
    let folder = tempfile::tempdir().unwrap();
    let launch = |kind: &str| look_launch(kind, folder.path());

    // First a connection, one without any model for Auto included, and then a look.
    let version = "2.9.8";
    add_auto(version, &Value::Null);
    add_auto(version, &list(&[]));
    assert_eq!(
        told(version),
        [Auto::Unread, Auto::Unasked],
        "it named none"
    );
    add_auto(version, &list(&["b"]));
    assert_eq!(told(version), [of(&["b"]), Auto::Unasked]);
    assert!(!knows_auto(version), "a look still follows");
    learn_auto(launch("cli"), version, HANG_GUARD, ()).await;
    assert_eq!(asked(folder.path()).len(), 1);
    let both = of(&["default", "b"]);
    assert_eq!(told(version), [both.clone(), both]);
    assert!(knows_auto(version));

    // A look that failed, with and without a connection's names.
    let version = "2.9.21";
    learn_auto(launch("flag"), version, HANG_GUARD, ()).await;
    assert_eq!(told(version), [Auto::Unread, Auto::Unasked]);
    add_auto(version, &list(&["b"]));
    assert_eq!(told(version), [of(&["b"]), Auto::Unasked]);
    assert!(knows_auto(version), "a failure just now");
    let Some(Look::Failed(at)) = look_at((2, 9, 21), Instant::now()) else {
        panic!("still a failure")
    };
    let over = at + FAILURE_KEPT;
    assert!(Running::begin((2, 9, 21), over).is_some(), "asked again");
}

#[tokio::test]
async fn names_add_up() {
    let version = "2.9.22";
    let known = |names: &[&str]| assert_eq!(told(version)[0], of(names));
    add_auto(version, &list(&["b", "a"]));
    known(&["b", "a"]);
    // A repository whose settings allow fewer, or that has another provider.
    for fewer in [&[][..], &["a"]] {
        add_auto(version, &list(fewer));
        known(&["b", "a"]);
    }
    add_auto(version, &list(&["c", "a", "aa"]));
    known(&["b", "a", "c", "aa"]);
    auto_unread(version);
    known(&["b", "a", "c", "aa"]);

    // While a look runs, which goes on, and so does whoever waits for it.
    let folder = tempfile::tempdir().unwrap();
    let version = "2.9.9";
    let launch = || look_launch("slow", folder.path());
    learn_auto(launch(), version, Duration::ZERO, ()).await;
    assert_eq!(told(version), [Auto::Asking, Auto::Unasked]);
    let waits = learn_auto(launch(), version, HANG_GUARD, ());
    let mut waits = std::pin::pin!(waits);
    let soon = tokio::time::timeout(Duration::from_millis(50), &mut waits).await;
    assert!(soon.is_err());
    add_auto(version, &list(&["b"]));
    assert_eq!(
        told(version),
        [Auto::Asking, Auto::Unasked],
        "the look can bring more"
    );
    assert!(!knows_auto(version));
    let soon = tokio::time::timeout(Duration::from_millis(50), &mut waits).await;
    assert!(soon.is_err(), "it isn't what they wait for");
    std::fs::write(folder.path().join("go"), "").unwrap();
    waits.await;
    let both = of(&["default", "b"]);
    assert_eq!(told(version), [both.clone(), both]);
    assert_eq!(asked(folder.path()).len(), 1);
}
