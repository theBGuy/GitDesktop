use super::*;
use crate::agy::no_git_entry;
use crate::source_scan::{first_failing, flips, open_text, Kind, Scan};

fn text_of(error: AppError) -> String {
    error.to_string()
}

/// A folder with Copilot's own, a repository and two places to start in.
struct World {
    root: tempfile::TempDir,
}

impl World {
    fn new() -> Self {
        let root = tempfile::tempdir().expect("temp dir");
        for name in ["copilot", "repo", "one", "two"] {
            std::fs::create_dir(root.path().join(name)).expect("fixture dir");
        }
        Self { root }
    }

    fn at(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    fn trusts(&self, file: &str, folders: &[&Path]) {
        let config = serde_json::json!({ "trustedFolders": folders });
        let text = format!("// Managed by Copilot.\n{config:#}\n");
        std::fs::write(self.at("copilot").join(file), text).expect("config");
    }

    fn places(&self) -> Places {
        Places {
            data: self.at("one"),
            second: self.at("two"),
            copilot: Some(self.at("copilot")),
            home: crate::agent::home_dir(),
            probe: no_git_entry,
            now: SystemTime::now(),
        }
    }

    fn open(&self) -> AppResult<Away> {
        Away::open(&self.places(), &self.at("repo"), true)
    }

    /// How many folders are left in each place.
    fn left(&self) -> (usize, usize) {
        let count = |at: PathBuf| std::fs::read_dir(at).map_or(0, Iterator::count);
        (
            count(self.at("one").join("copilot-empty")),
            count(self.at("two")),
        )
    }
}

// ------------------------------------------------------------ the empty folder

#[test]
fn a_run_starts_where_nothing_of_a_repository_is() {
    let world = World::new();
    let repo = world.at("repo");
    let make = |folder: &Path| empty_folder(&COPILOT, folder, &repo, no_git_entry, false);
    let fresh = world.at("one").join("a").join("b");
    make(&fresh).expect("made with its parents");
    make(&fresh).expect("and good again while it is empty");
    let other = empty_folder(&COPILOT, &fresh, &repo, no_git_entry, true);
    assert_eq!(
        text_of(other.unwrap_err()),
        UNPREPARED,
        "not where others write"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&fresh)
            .expect("folder")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
    }
    std::fs::create_dir_all(fresh.join(".github").join("hooks")).expect("hooks");
    assert_eq!(text_of(make(&fresh).unwrap_err()), UNPREPARED);
    let file = world.at("file");
    std::fs::write(&file, "x").expect("file");
    assert_eq!(text_of(make(&file).unwrap_err()), UNPREPARED);
    // The repository itself, a folder in it, and one that would hold it.
    // One that isn't there can't be resolved, so this is the system's own spelling.
    let root = world.root.path().canonicalize().expect("root");
    let holds_it = root.join("holder");
    for folder in [repo.clone(), repo.join("below")] {
        assert_eq!(text_of(make(&folder).unwrap_err()), IN_A_REPOSITORY);
    }
    let above = empty_folder(
        &COPILOT,
        &holds_it,
        &holds_it.join("gone"),
        no_git_entry,
        false,
    );
    assert_eq!(text_of(above.unwrap_err()), IN_A_REPOSITORY);
}

#[test]
fn a_repository_above_the_folder_refuses_it() {
    let world = World::new();
    let folder = world.at("one").join("a");
    std::fs::create_dir(world.root.path().join(".git")).expect("git dir");
    let made = empty_folder(
        &COPILOT,
        &folder,
        Path::new("elsewhere"),
        git_entry_on_disk,
        false,
    );
    assert_eq!(text_of(made.unwrap_err()), IN_A_REPOSITORY);
    assert!(!folder.exists(), "refused before anything is made");
    let unsure = |_: &Path| Err(ErrorKind::PermissionDenied.into());
    let made = empty_folder(&COPILOT, &folder, Path::new("elsewhere"), unsure, false);
    assert_eq!(text_of(made.unwrap_err()), UNPREPARED);
}

#[cfg(unix)]
#[test]
fn a_link_isnt_a_folder_of_our_own() {
    let world = World::new();
    let link = world.at("link");
    std::os::unix::fs::symlink(world.at("two"), &link).expect("link");
    let made = empty_folder(&COPILOT, &link, &world.at("repo"), no_git_entry, false);
    assert_eq!(text_of(made.unwrap_err()), UNPREPARED);
}

#[tokio::test]
async fn each_run_has_a_folder_that_goes_with_it() {
    let world = World::new();
    let (first, second) = (world.open().expect("one"), world.open().expect("two"));
    assert_ne!(first.path(), second.path());
    let (one, two) = (first.path().to_path_buf(), second.path().to_path_buf());
    assert!(one.is_dir() && one.starts_with(world.at("one")));
    first.remove().await;
    assert!(!one.exists() && two.is_dir());
    drop(second);
    assert!(!two.exists());
}

// ------------------------------------------------------------ what Copilot trusts

/// In a folder it trusts, Copilot runs the hooks of the folder that `--add-dir` names.
#[test]
fn a_run_never_starts_in_a_folder_copilot_trusts() {
    let world = World::new();
    world.trusts("config.json", &[&world.at("one")]);
    let away = world.open().expect("the other place");
    assert!(away.path().starts_with(world.at("two")));
    drop(away);
    assert_eq!(world.left(), (0, 0), "nothing stays behind");

    world.trusts("settings.json", &[&world.at("two")]);
    assert_eq!(text_of(world.open().unwrap_err()), TRUSTED);
    world.trusts("settings.json", &[world.root.path()]);
    world.trusts("config.json", &[]);
    assert_eq!(
        text_of(world.open().unwrap_err()),
        TRUSTED,
        "a parent of both"
    );
    let mut places = world.places();
    places.probe = |entry| match entry.to_string_lossy().contains("copilot-empty") {
        true => Ok(()),
        false => no_git_entry(entry),
    };
    let both = Away::open(&places, &world.at("repo"), true).unwrap_err();
    assert_eq!(text_of(both), TRUSTED, "the reason the user can remove");
    world.trusts("settings.json", &[&world.at("repo")]);
    assert!(world.open().is_ok(), "the repository itself may be");
    assert_eq!(world.left(), (0, 0));
}

/// Without `--add-dir` no hook of the repository runs, wherever Copilot starts.
#[test]
fn what_copilot_trusts_matters_only_to_a_run_that_adds_the_repository() {
    let world = World::new();
    let repo = world.at("repo");
    let open = |places: &Places| {
        let away = Away::open(places, &repo, false).expect("a run given all it needs");
        assert!(away.path().starts_with(world.at("one")));
        let live = places.start_in(places.of_conversation("c"), &repo, false);
        assert!(live.expect("a live session").starts_with(world.at("one")));
    };
    world.trusts("config.json", &[world.root.path()]);
    open(&world.places());
    std::fs::write(world.at("copilot").join("config.json"), "{ not json").expect("config");
    open(&world.places());
    let mut places = world.places();
    places.copilot = None;
    open(&places);
}

/// Beside the last place other accounts write, so there it matters to every run.
#[test]
fn no_run_starts_in_the_last_place_when_copilot_trusts_it() {
    let world = World::new();
    let repo = world.at("repo");
    let mut places = world.places();
    places.probe = |entry| match entry.parent().is_some_and(|at| at.ends_with("one")) {
        true => Ok(()),
        false => no_git_entry(entry),
    };
    let live = || places.start_in(places.of_conversation("c"), &repo, false);
    assert!(live()
        .expect("the second place")
        .starts_with(world.at("two")));
    world.trusts("config.json", &[&world.at("two")]);
    assert_eq!(text_of(live().unwrap_err()), TRUSTED);
    std::fs::write(world.at("copilot").join("config.json"), "{ not json").expect("config");
    assert!(text_of(live().unwrap_err()).contains("which folders Copilot trusts"));
}

/// `%ProgramData%` hands every account read access and the right to add files down to it.
#[cfg(windows)]
#[test]
fn the_folder_in_the_last_place_is_the_users_alone() {
    let world = World::new();
    let show = |folder: &Path| {
        let said = std::process::Command::new("icacls").arg(folder).output();
        let said = String::from_utf8_lossy(&said.expect("icacls").stdout).into_owned();
        let path = folder.to_string_lossy().into_owned();
        let rights = said.lines().map(|line| line.replace(&path, ""));
        let rights: Vec<String> = rights.map(|line| line.trim().to_string()).collect();
        let named = |line: &&String| line.contains(":(");
        rights.iter().filter(named).cloned().collect::<Vec<_>>()
    };
    let open = world.at("open");
    create_with(&open, "D:(A;OICI;FA;;;WD)(A;OICI;FA;;;BA)").expect("open to all");
    std::fs::create_dir(open.join("plain")).expect("plain");
    let handed = show(&open.join("plain"));
    assert_eq!(handed.len(), 2, "control: {handed:?}");
    for above in [world.at("two"), open] {
        let folder = above.join("a");
        empty_folder(&COPILOT, &folder, &world.at("repo"), no_git_entry, true).expect("made");
        let only = show(&folder);
        assert_eq!(only.len(), 1, "one entry: {only:?}");
        assert!(only[0].ends_with(":(OI)(CI)(F)"), "{only:?}");
        let file = folder.join("AGENTS.md");
        std::fs::write(&file, "x").expect("the owner writes");
        assert_eq!(show(&file).len(), 1, "and so are its files");
        assert_eq!(std::fs::read_to_string(&file).expect("reads"), "x");
        std::fs::remove_dir_all(&folder).expect("and removes");
    }
}

/// The data folder of a user whose home folder is a repository.
#[test]
fn a_repository_above_the_data_folder_leaves_the_second_place() {
    let world = World::new();
    let repo = world.at("repo");
    let mut places = world.places();
    places.probe = |entry| match entry.parent().is_some_and(|at| at.ends_with("one")) {
        true => Ok(()),
        false => no_git_entry(entry),
    };
    for adds_repo in [true, false] {
        let away = Away::open(&places, &repo, adds_repo).expect("the second place");
        assert!(away.path().starts_with(world.at("two")), "{adds_repo}");
    }
    let live = places.start_in(places.of_conversation("c"), &repo, false);
    assert!(live.expect("the second place").starts_with(world.at("two")));
    places.probe = |_| Ok(());
    let nowhere = Away::open(&places, &repo, false).unwrap_err();
    assert_eq!(text_of(nowhere), IN_A_REPOSITORY);
}

#[test]
fn the_places_are_read_from_the_app_and_the_variables() {
    let of = |set: &'static [(&'static str, &'static str)]| {
        let variable = move |name: &str| {
            let found = set.iter().find(|(known, _)| *known == name);
            found.map(|(_, value)| OsString::from(value))
        };
        Places::new("DATA".into(), &variable, Some("HOME".into()), "TEMP".into())
    };
    let own = Some(Path::new("HOME").join(".copilot"));
    let unset = of(&[]);
    assert_eq!(unset.copilot, own);
    assert_eq!((unset.data, unset.second), ("DATA".into(), "TEMP".into()));
    // Copilot takes an empty one for its folder in the home folder.
    let empty = of(&[("COPILOT_HOME", ""), ("ProgramData", "")]);
    assert_eq!((empty.copilot, empty.second), (own, "TEMP".into()));
    let set = of(&[("COPILOT_HOME", "MINE"), ("ProgramData", "SHARED")]);
    assert_eq!(set.copilot, Some("MINE".into()));
    let second = if cfg!(windows) { "SHARED" } else { "TEMP" };
    assert_eq!(set.second, PathBuf::from(second));
    // The disk is asked for repositories, and the time is now.
    let world = World::new();
    std::fs::create_dir(world.root.path().join(".git")).expect("git dir");
    assert!((set.probe)(&world.root.path().join(".git")).is_ok());
    assert!(set
        .now
        .elapsed()
        .is_ok_and(|ago| ago < Duration::from_secs(60)));
}

/// What is read there needs the app and the process's own variables.
#[test]
fn the_app_hands_the_places_its_own() {
    const HANDED: &str = "the data folder, the variables, the user's home and the temporary folder";
    let check = |scan: &Scan| {
        let made = scan.calls("new");
        let args = [
            "data",
            "&variable",
            "super::home_dir()",
            "std::env::temp_dir()",
        ];
        let let_is = |code: &str| scan.stmts().iter().any(|stmt| stmt.is(code));
        first_failing(&[(
            made.len() == 1
                && made.expect_one().args_are(&args)
                && let_is("let data = app.path().app_local_data_dir().map_err(unprepared)?;")
                && let_is("let variable = |name: &str| std::env::var_os(name);"),
            HANDED,
        )])
    };
    let scan = Scan::of_fn("outside.rs", include_str!("../outside.rs"), "of");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to) in [
        ("super::home_dir()", "None"),
        ("std::env::var_os(name)", "None"),
        ("app_local_data_dir()", "app_data_dir()"),
    ] {
        let mutant = open.replacen(from, to, 1);
        assert_ne!(mutant, open, "{from}");
        flips(&check, &scan, &mutant, from, HANDED);
    }
}

#[test]
fn a_start_clears_away_what_a_crash_left() {
    let world = World::new();
    let repo = world.at("repo");
    let empty = world.at("one").join("copilot-empty");
    let of_a_run = || format!("{}{}", COPILOT.run, uuid::Uuid::new_v4().simple());
    let old = [empty.join(of_a_run()), world.at("two").join(of_a_run())];
    std::fs::create_dir_all(old[0].join("inside")).expect("folder");
    std::fs::create_dir(&old[1]).expect("folder");
    // Both places can hold a project of the user's, and the second one other people's folders.
    let whole = of_a_run();
    let others = [
        world.at("two").join("gitdesktop-session-c"),
        world.at("two").join("somebody-elses"),
        world.at("two").join("gitdesktop-copilot-demo"),
        world.at("two").join(&whole),
        empty.join("gitdesktop-copilot-demo"),
        empty.join(format!("{whole}0")),
        empty.join(
            whole
                .to_uppercase()
                .replace("GITDESKTOP-COPILOT", "gitdesktop-copilot"),
        ),
    ];
    for folder in &others {
        std::fs::create_dir_all(folder.join(".git")).expect("folder");
    }
    let bare = world.at("two").join("gitdesktop-copilot-empty");
    std::fs::create_dir(&bare).expect("folder");
    let file = world.at("two").join(of_a_run());
    std::fs::write(&file, "x").expect("file");
    let mut places = world.places();
    let live = |places: &Places| {
        let folders = places.of_conversation("another");
        places.start_in(folders, &repo, false).expect("start");
    };
    places.now += LEFT_BEHIND - Duration::from_secs(600);
    live(&places);
    assert!(old.iter().all(|folder| folder.exists()), "it may still run");
    places.now += Duration::from_secs(1200);
    live(&places);
    assert!(!old.iter().any(|folder| folder.exists()));
    for folder in &others {
        assert!(folder.join(".git").exists(), "{}", folder.display());
    }
    assert!(bare.exists() && file.exists());
}

/// Another account can have made it there first, and what it holds can be anybody's.
#[test]
fn what_is_in_a_conversations_folder_beside_others_stays() {
    let world = World::new();
    let repo = world.at("repo");
    let mut places = world.places();
    places.probe = |entry| match entry.parent().is_some_and(|at| at.ends_with("one")) {
        true => Ok(()),
        false => no_git_entry(entry),
    };
    let start = || places.start_in(places.of_conversation("c"), &repo, false);
    let folder = start().expect("the second place");
    assert!(folder.starts_with(world.at("two")));
    assert_eq!(start().expect("again while it is empty"), folder);
    let file = folder.join("work.txt");
    std::fs::write(&file, "x").expect("file");
    assert_eq!(text_of(start().unwrap_err()), IN_A_REPOSITORY);
    assert!(file.exists());
}

/// A stray file would refuse every start from then on.
#[test]
fn a_folder_used_again_is_emptied_first() {
    let world = World::new();
    let places = world.places();
    let start = || places.start_in(places.of_conversation("c"), &world.at("repo"), false);
    let folder = start().expect("start");
    std::fs::write(folder.join("AGENTS.md"), "x").expect("file");
    assert_eq!(start().expect("again"), folder);
    assert_eq!(std::fs::read_dir(&folder).expect("dir").count(), 0);
}

/// Held open like this, a folder can't be removed: another account's can't be either.
#[cfg(windows)]
#[test]
fn a_folder_that_stays_is_used_only_in_the_apps_own_place() {
    use std::os::windows::fs::OpenOptionsExt;
    let world = World::new();
    let mut places = world.places();
    let repo = world.at("repo");
    let hold = |folder: &Path| {
        std::fs::create_dir_all(folder).expect("folder");
        // Shared for reading and writing, not for deleting; the flag opens a folder.
        let mut open = std::fs::OpenOptions::new();
        open.read(true).share_mode(3).custom_flags(0x0200_0000);
        open.open(folder).expect("held open")
    };
    let folders = places.of_conversation("c");
    let _held = [hold(&folders[0]), hold(&folders[1])];
    let start = |places: &Places| places.start_in(places.of_conversation("c"), &repo, false);
    assert_eq!(start(&places).expect("our own"), folders[0]);
    places.probe = |entry| match entry.parent().is_some_and(|at| at.ends_with("one")) {
        true => Ok(()),
        false => no_git_entry(entry),
    };
    assert!(start(&places).is_err(), "it may be another account's");
}

#[test]
fn what_cant_be_read_of_copilots_trust_stops_the_run() {
    let world = World::new();
    for (name, other) in [
        ("config.json", "settings.json"),
        ("settings.json", "config.json"),
    ] {
        let file = world.at("copilot").join(name);
        for text in [
            "{ not json",
            "[]",
            "{} {}",
            "{},{}",
            "{ /* no end",
            r#"{"trustedFolders":"C:/"}"#,
            r#"{"trustedFolders":[7]}"#,
            r#"{"trusted_folders":{}}"#,
        ] {
            std::fs::write(&file, text).expect("config");
            let error = text_of(world.open().unwrap_err());
            assert!(error.contains("which folders Copilot trusts"), "{error}");
            assert!(error.contains(name) && !error.contains(other), "{error}");
        }
        for text in [
            "",
            "// only a comment\n",
            "/* only\na comment */",
            "// without an end",
            "{}",
            r#"{"trustedFolders":null,"x":1}"#,
            "\u{FEFF}{\"trustedFolders\":[\"\"]}",
        ] {
            std::fs::write(&file, text).expect("config");
            assert!(world.open().is_ok(), "{text:?}");
        }
    }
    let mut places = world.places();
    places.copilot = None;
    assert!(Away::open(&places, &world.at("repo"), true).is_err());
}

/// Copilot reads its files with comments anywhere and with trailing commas.
#[test]
fn both_names_of_the_list_count_and_the_file_reads_as_copilot_reads_it() {
    let text = "  // a\n{\"trustedFolders\":[\"C:/a\", // mine\n],/* \"trustedFolders\": 7 */\n\"url\":\"https://x/*y*/\",\n\"trusted_folders\":[\"C:/b\",],}\n// end";
    let folders = listed(text).expect("read");
    assert_eq!(folders, [PathBuf::from("C:/a"), PathBuf::from("C:/b")]);
}

#[test]
fn a_trusted_folder_is_found_however_it_is_spelled() {
    let folder = Path::new("C:/Users/me/Data/copilot-empty/x");
    for (trusted, found) in [
        (r"C:\Users\me", true),
        (r"c:\users\ME\", true),
        (r"\\?\C:\Users\me\Data", true),
        ("C:/Users/me/Data/copilot-empty/x", true),
        ("C:\\", true),
        (r"C:\Users\m", false),
        (r"C:\Users\me\Data\copilot-empty\x\y", false),
        (r"D:\Users\me", false),
        ("", false),
    ] {
        assert_eq!(
            is_trusted(&[PathBuf::from(trusted)], folder),
            found,
            "{trusted}"
        );
    }
}

// ------------------------------------------------------------ Codex's settings

/// `folder` as the root of a project.
fn project(folder: &Path) -> PathBuf {
    std::fs::create_dir_all(folder.join(".git")).expect("git dir");
    std::fs::write(folder.join(".git").join("HEAD"), "ref: refs/heads/main\n").expect("HEAD");
    folder.to_path_buf()
}

/// Whether a walk up from a folder of `world` without a repository of its own can end in one of
/// the computer's, whose settings aren't the test's to know.
fn is_in_a_repository(world: &World) -> bool {
    let mut above = world.root.path().ancestors();
    let found = above.any(|at| at.join(".git").exists());
    if found {
        println!("not checked: the temporary folder is in a repository");
    }
    found
}

fn link(at: &Path, to: &Path) {
    #[cfg(windows)]
    crate::test_junction::make_junction(at, to);
    #[cfg(unix)]
    std::os::unix::fs::symlink(to, at).expect("link");
}

/// Waits for what asks Git. On a thread of its own, since an async test has a runtime already.
fn waited<T: Send>(work: impl std::future::Future<Output = T> + Send) -> T {
    let wait = || tauri::async_runtime::block_on(work);
    std::thread::scope(|scope| scope.spawn(wait).join().expect("the work"))
}

fn settings_in_the_way(loads: Loads, folder: &Path) -> bool {
    waited(super::settings_in_the_way(loads, folder))
}

/// Where Git names no root, as for the empty folders of ours, and with a home folder of its own.
fn in_the_way(loads: Loads, folder: &Path, home: Option<&Path>) -> bool {
    super::in_the_way(loads, folder, None, home)
}

fn settings_place(
    loads: Loads,
    places: impl FnOnce() -> AppResult<Places> + Send,
    repo: &Path,
    at_commit: bool,
) -> AppResult<Option<Away>> {
    waited(super::settings_place(loads, places, repo, at_commit))
}

fn codex_settings_in_the_way(folder: &Path) -> bool {
    settings_in_the_way(Loads::Codex, folder)
}

fn codex_place(
    places: impl FnOnce() -> AppResult<Places> + Send,
    repo: &Path,
    at_commit: bool,
) -> AppResult<Option<Away>> {
    settings_place(Loads::Codex, places, repo, at_commit)
}

#[test]
fn codexs_settings_count_on_the_way_up_to_the_projects_root_only() {
    let world = World::new();
    let repo = project(&world.at("repo"));
    let start = repo.join("a").join("b");
    std::fs::create_dir_all(&start).expect("folder");
    for (settings, counts) in [
        (repo.join(".codex"), true),
        (repo.join("a").join(".codex"), true),
        (start.join(".codex"), true),
        (repo.join("beside").join(".codex"), false),
        (repo.join("a").join("beside").join(".codex"), false),
        (start.join("below").join(".codex"), false),
        (world.at(".codex"), false),
    ] {
        assert!(!codex_settings_in_the_way(&start), "control");
        std::fs::create_dir_all(&settings).expect("settings");
        let found = codex_settings_in_the_way(&start);
        assert_eq!(found, counts, "{}", settings.display());
        std::fs::remove_dir(&settings).expect("settings");
    }
}

/// What it leads to doesn't matter, nor whether that is there.
#[test]
fn whatever_is_named_like_codexs_settings_counts() {
    let world = World::new();
    let repo = project(&world.at("repo"));
    let settings = repo.join(".codex");
    std::fs::write(&settings, "x").expect("file");
    assert!(codex_settings_in_the_way(&repo), "a file");
    std::fs::remove_file(&settings).expect("file");
    assert!(!codex_settings_in_the_way(&repo));
    link(&settings, &world.at("one"));
    assert!(codex_settings_in_the_way(&repo), "a link");
    std::fs::remove_dir(world.at("one")).expect("target");
    assert!(codex_settings_in_the_way(&repo), "one that leads nowhere");
}

/// A `.git` folder without a `HEAD` isn't a repository to Codex, a `.git` file is one, and
/// without any above it there is only the folder itself.
#[test]
fn the_projects_root_is_the_one_codex_finds() {
    let world = World::new();
    let repo = project(&world.at("repo"));
    let inner = repo.join("inner");
    std::fs::create_dir_all(inner.join(".git")).expect("no repository");
    std::fs::create_dir(repo.join(".codex")).expect("settings");
    assert!(codex_settings_in_the_way(&inner), "passed over");
    std::fs::write(inner.join(".git").join("HEAD"), "x").expect("HEAD");
    assert!(!codex_settings_in_the_way(&inner), "a root of its own");
    std::fs::remove_dir_all(inner.join(".git")).expect("git dir");
    std::fs::write(inner.join(".git"), "gitdir: elsewhere\n").expect("git file");
    assert!(!codex_settings_in_the_way(&inner), "so is a worktree");
    std::fs::remove_file(inner.join(".git")).expect("git file");
    #[cfg(unix)]
    {
        link(&inner.join(".git"), Path::new("/dev/null"));
        assert!(
            !codex_settings_in_the_way(&inner),
            "neither file nor folder"
        );
        std::fs::remove_file(inner.join(".git")).expect("link");
    }
    std::fs::remove_dir_all(repo.join(".git")).expect("git dir");
    if is_in_a_repository(&world) {
        return;
    }
    assert!(!codex_settings_in_the_way(&inner), "no root above");
    std::fs::create_dir(inner.join(".codex")).expect("settings");
    assert!(codex_settings_in_the_way(&inner), "the folder itself");
}

/// Codex can walk up from either spelling of its folder.
#[test]
fn both_spellings_of_a_linked_folder_are_looked_along() {
    let world = World::new();
    let (repo, other) = (project(&world.at("repo")), project(&world.at("one")));
    std::fs::create_dir(repo.join("inner")).expect("folder");
    link(&other.join("linked"), &repo.join("inner"));
    let start = other.join("linked");
    for settings in [repo.join(".codex"), other.join(".codex")] {
        assert!(!codex_settings_in_the_way(&start), "control");
        std::fs::create_dir(&settings).expect("settings");
        assert!(codex_settings_in_the_way(&start), "{}", settings.display());
        std::fs::remove_dir(&settings).expect("settings");
    }
}

/// A link that leads to itself can't be looked behind.
#[cfg(unix)]
#[test]
fn a_root_that_cant_be_told_counts_as_in_the_way() {
    let world = World::new();
    let repo = world.at("repo");
    link(&repo.join(".git"), &repo.join(".git"));
    assert!(codex_settings_in_the_way(&repo), ".git");
    std::fs::remove_file(repo.join(".git")).expect("link");
    std::fs::create_dir(repo.join(".git")).expect("git dir");
    let head = repo.join(".git").join("HEAD");
    link(&head, &head);
    assert!(codex_settings_in_the_way(&repo), "HEAD");
    std::fs::remove_file(&head).expect("link");
    assert!(
        is_in_a_repository(&world) || !codex_settings_in_the_way(&repo),
        "control"
    );
}

// ------------------------------------------------------------ where Codex starts

impl World {
    /// The repository with Codex settings of its own.
    fn with_codex_settings(&self) -> PathBuf {
        let repo = project(&self.at("repo"));
        std::fs::create_dir(repo.join(".codex")).expect("settings");
        repo
    }

    fn codex(&self, places: Places) -> AppResult<Away> {
        let away = codex_place(|| Ok(places), &self.at("repo"), false);
        away.map(|away| away.expect("a folder of its own"))
    }
}

#[test]
fn codex_starts_in_a_repository_without_settings_for_it() {
    let world = World::new();
    let repo = project(&world.at("repo"));
    for at_commit in [false, true] {
        let place = codex_place(|| panic!("no folder is needed"), &repo, at_commit);
        assert!(place.expect("starts").is_none(), "{at_commit}");
    }
}

#[tokio::test]
async fn codex_starts_in_an_empty_folder_where_its_settings_are() {
    let world = World::new();
    let repo = world.with_codex_settings();
    let away = world.codex(world.places()).expect("a folder");
    let folder = away.path().to_path_buf();
    assert_eq!(folder.parent(), Some(&*world.at("one").join("codex-empty")));
    let name = folder.file_name().and_then(|name| name.to_str());
    assert!(name.is_some_and(|name| name.starts_with("gitdesktop-codex-") && is_of_a_run(name)));
    assert_eq!(std::fs::read_dir(&folder).expect("folder").count(), 0);
    assert_eq!(away.as_text().ok(), folder.to_str());
    assert!(is_in_a_repository(&world) || !codex_settings_in_the_way(&folder));
    away.remove().await;
    assert!(!folder.exists());
    // A run that ends early only drops it.
    let away = world.codex(world.places()).expect("a folder");
    let folder = away.path().to_path_buf();
    drop(away);
    assert!(!folder.exists());
    assert!(
        repo.join(".codex").is_dir(),
        "nothing goes from the repository"
    );
}

/// Its prompt says that the repository's files are there.
#[test]
fn a_review_that_was_prepared_doesnt_start_elsewhere() {
    let world = World::new();
    let repo = world.with_codex_settings();
    let place = codex_place(|| panic!("no folder is made"), &repo, true);
    assert_eq!(text_of(place.unwrap_err()), CODEX_FOUND);
}

/// In neither place, whatever is wrong with Copilot's files.
#[test]
fn nothing_of_copilots_is_asked_for_codex() {
    let world = World::new();
    world.with_codex_settings();
    let away = |second: bool| {
        let mut places = world.places();
        if second {
            places.probe = |entry| match entry.parent().is_some_and(|at| at.ends_with("one")) {
                true => Ok(()),
                false => no_git_entry(entry),
            };
        }
        let away = world.codex(places).expect("a folder");
        let place = if second { "two" } else { "one" };
        assert!(away.path().starts_with(world.at(place)), "{place}");
    };
    world.trusts("config.json", &[world.root.path()]);
    away(false);
    away(true);
    std::fs::write(world.at("copilot").join("config.json"), "{ not json").expect("config");
    away(false);
    away(true);
    let mut places = world.places();
    places.copilot = None;
    assert!(world.codex(places).is_ok());
}

#[test]
fn a_codex_run_without_a_folder_says_why_in_its_own_words() {
    let world = World::new();
    let repo = world.with_codex_settings();
    let mut places = world.places();
    places.probe = |_| Ok(());
    let nowhere = world.codex(places).unwrap_err();
    assert_eq!(text_of(nowhere), CODEX_IN_A_REPOSITORY);
    let mut places = world.places();
    let file = world.at("file");
    std::fs::write(&file, "x").expect("file");
    (places.data, places.second) = (file.join("data"), file.join("second"));
    let unmade = world.codex(places).unwrap_err();
    assert_eq!(text_of(unmade), CODEX_UNPREPARED);
    let none = codex_place(|| Err(unprepared(())), &repo, false);
    assert_eq!(text_of(none.unwrap_err()), CODEX_UNPREPARED);
}

/// A folder whose name isn't Unicode can't be an argument.
#[cfg(target_os = "linux")]
#[test]
fn a_folder_codex_cant_be_told_refuses_the_run() {
    use std::os::unix::ffi::OsStrExt;
    let world = World::new();
    world.with_codex_settings();
    let mut places = world.places();
    places.data = world.at("one").join(std::ffi::OsStr::from_bytes(b"\xFF"));
    let away = world.codex(places).expect("a folder");
    assert_eq!(text_of(away.as_text().unwrap_err()), CODEX_UNPREPARED);
}

/// Whichever of them starts next, the old folders of all go.
#[test]
fn a_start_clears_away_what_a_crash_left_of_any() {
    let world = World::new();
    let repo = world.with_codex_settings();
    std::fs::write(repo.join("opencode.json"), "{}").expect("settings");
    let old = || {
        let names = [
            ("copilot-empty", &COPILOT),
            ("codex-empty", &CODEX),
            ("opencode-empty", &OPENCODE),
        ];
        let folders = names.map(|(data, program)| {
            let name = || format!("{}{}", program.run, uuid::Uuid::new_v4().simple());
            let own = world.at("one").join(data).join(name());
            std::fs::create_dir_all(own.join("inside")).expect("folder");
            let shared = [world.at("two").join(name()), world.at("two").join(name())];
            std::fs::create_dir(&shared[0]).expect("folder");
            std::fs::create_dir_all(shared[1].join("inside")).expect("folder");
            (own, shared)
        });
        // A project of the user's whose name begins the same way.
        std::fs::create_dir_all(world.at("two").join("gitdesktop-codex-demo")).expect("folder");
        folders
    };
    // Below settings of the computer's own there is no place for it.
    let opencode = (!is_below_settings(&world)).then_some("opencode");
    for program in ["Codex", "Copilot"].into_iter().chain(opencode) {
        let folders = old();
        let mut places = world.places();
        places.now += LEFT_BEHIND + Duration::from_secs(600);
        let away = match program {
            "Codex" => world.codex(places),
            "opencode" => world.opencode(places),
            _ => Away::open(&places, &repo, true),
        };
        drop(away.expect("a folder"));
        for (own, [empty, full]) in folders {
            assert!(!own.exists(), "{program}: {}", own.display());
            assert!(!empty.exists(), "{program}: {}", empty.display());
            assert!(
                full.exists(),
                "{program}: another account's can hold anything"
            );
        }
        assert!(world.at("two").join("gitdesktop-codex-demo").exists());
    }
}

// ------------------------------------------------------------ opencode 1.x

const OPENCODE_1: Loads = Loads::Opencode1(Some(Version::new(1, 19, 6)));

/// A repository as Git takes it for one.
fn git_project(folder: &Path) -> PathBuf {
    for part in ["objects", "refs"] {
        std::fs::create_dir_all(folder.join(".git").join(part)).expect("git dir");
    }
    project(folder)
}

#[test]
fn opencode_takes_a_config_json_for_settings_in_some_versions_only() {
    let usual = [".opencode", "opencode.json", "opencode.jsonc"];
    let with_config = [&usual[..], &["config.json"]].concat();
    for (version, names) in [
        (None, &with_config[..]),
        (Some((1, 17, 1)), &with_config),
        (Some((1, 17, 11)), &with_config),
        (Some((1, 17, 12)), &usual[..]),
        (Some((1, 19, 6)), &usual),
    ] {
        let version = version.map(|(major, minor, patch)| Version::new(major, minor, patch));
        assert_eq!(Loads::Opencode1(version).names(), names, "{version:?}");
    }
    assert_eq!(Loads::Codex.names(), [".codex"]);
}

#[test]
fn opencodes_settings_count_on_the_way_up_to_gits_root_only() {
    let world = World::new();
    let repo = git_project(&world.at("repo"));
    let start = repo.join("a").join("b");
    for folder in [
        start.join("below"),
        repo.join("beside"),
        repo.join("a/beside"),
    ] {
        std::fs::create_dir_all(folder).expect("folder");
    }
    let root = waited(root_by_git(&start));
    let in_the_way = |loads| super::in_the_way(loads, &start, root.as_deref(), None);
    for name in OPENCODE_1.names() {
        for (folder, counts) in [
            (repo.clone(), true),
            (repo.join("a"), true),
            (start.clone(), true),
            (repo.join("beside"), false),
            (repo.join("a").join("beside"), false),
            (start.join("below"), false),
            (world.root.path().to_path_buf(), false),
        ] {
            let settings = folder.join(name);
            assert!(!in_the_way(OPENCODE_1), "control");
            std::fs::write(&settings, "{}").expect("settings");
            let at = settings.display();
            assert_eq!(in_the_way(OPENCODE_1), counts, "{at}");
            assert!(!in_the_way(Loads::Codex), "not Codex's: {at}");
            std::fs::remove_file(&settings).expect("settings");
        }
    }
    std::fs::create_dir(repo.join(".codex")).expect("settings");
    assert!(!settings_in_the_way(OPENCODE_1, &start), "not opencode's");
}

/// What it leads to doesn't matter, nor whether that is there.
#[test]
fn whatever_is_named_like_opencodes_settings_counts() {
    let world = World::new();
    let repo = git_project(&world.at("repo"));
    for name in OPENCODE_1.names() {
        let settings = repo.join(name);
        std::fs::create_dir(&settings).expect("folder");
        assert!(settings_in_the_way(OPENCODE_1, &repo), "a folder: {name}");
        std::fs::remove_dir(&settings).expect("folder");
        std::fs::create_dir(world.at("gone")).expect("target");
        link(&settings, &world.at("gone"));
        assert!(settings_in_the_way(OPENCODE_1, &repo), "a link: {name}");
        std::fs::remove_dir(world.at("gone")).expect("target");
        assert!(settings_in_the_way(OPENCODE_1, &repo), "to nowhere: {name}");
        crate::fsops::remove_entry(&settings).expect("link");
        assert!(!settings_in_the_way(OPENCODE_1, &repo), "control: {name}");
    }
}

/// The folder that Git works in can be another one than that with the `.git`. Git is asked there,
/// so a folder below that looks like a bare repository doesn't count as one.
#[test]
fn the_root_for_opencode_is_where_git_says_the_working_tree_begins() {
    let world = World::new();
    let repo = git_project(&world.at("repo"));
    let inner = git_project(&repo.join("inner"));
    std::fs::write(repo.join("opencode.json"), "{}").expect("settings");
    assert!(!settings_in_the_way(OPENCODE_1, &inner), "its own root");
    let bare = inner.join("bare");
    for part in ["objects", "refs"] {
        std::fs::create_dir_all(bare.join(part)).expect("part");
    }
    std::fs::write(bare.join("HEAD"), "ref: refs/heads/main\n").expect("HEAD");
    assert!(!settings_in_the_way(OPENCODE_1, &bare), "below that root");
    let config = "[core]\n\trepositoryformatversion = 0\n\tworktree = ../..\n";
    std::fs::write(inner.join(".git").join("config"), config).expect("config");
    assert!(settings_in_the_way(OPENCODE_1, &inner), "a root above it");
}

/// It gathers every `.git` above before it asks next to the first, so one that can't be looked at
/// ends its search, and it looks in every folder above.
#[cfg(unix)]
#[test]
fn a_git_entry_above_that_cant_be_looked_at_leaves_opencode_without_a_root() {
    let world = World::new();
    let repo = git_project(&world.at("outer").join("repo"));
    std::fs::write(world.at("outer").join("opencode.json"), "{}").expect("settings");
    assert!(!settings_in_the_way(OPENCODE_1, &repo), "control");
    let above = world.at("outer").join(".git");
    link(&above, &above);
    assert!(settings_in_the_way(OPENCODE_1, &repo));
}

/// Git passes over a `.git` folder that isn't a whole one.
#[test]
fn the_root_is_the_one_git_finds_for_opencode() {
    let world = World::new();
    let repo = git_project(&world.at("repo"));
    let inner = git_project(&repo.join("inner"));
    let git = inner.join(".git");
    std::fs::write(repo.join("opencode.json"), "{}").expect("settings");
    for part in ["objects", "refs"] {
        assert!(!settings_in_the_way(OPENCODE_1, &inner), "a whole one");
        std::fs::remove_dir(git.join(part)).expect("part");
        assert!(settings_in_the_way(OPENCODE_1, &inner), "without {part}");
        std::fs::create_dir(git.join(part)).expect("part");
    }
    std::fs::remove_file(git.join("HEAD")).expect("HEAD");
    assert!(settings_in_the_way(OPENCODE_1, &inner), "without a HEAD");
    std::fs::write(git.join("HEAD"), "").expect("HEAD");
    assert!(settings_in_the_way(OPENCODE_1, &inner), "a damaged HEAD");
    std::fs::write(git.join("HEAD"), "ref: refs/heads/main").expect("HEAD");
    assert!(!settings_in_the_way(OPENCODE_1, &inner), "a whole one");
    std::fs::write(git.join("commondir"), "").expect("commondir");
    assert!(settings_in_the_way(OPENCODE_1, &inner), "names no folder");
    // One that names another folder for the rest is whole with that folder.
    for (common, counts) in [("../../.git\n", false), ("../../gone\n", true)] {
        for part in ["objects", "refs"] {
            let _ = std::fs::remove_dir(git.join(part));
        }
        std::fs::write(git.join("commondir"), common).expect("commondir");
        let found = settings_in_the_way(OPENCODE_1, &inner);
        assert_eq!(found, counts, "{common}");
    }
}

/// A `.git` file is a root where Git can follow it, as in a linked worktree and a submodule. At any
/// other Git ends with an error, and opencode then looks in every folder above.
#[test]
fn a_git_file_is_a_root_for_opencode_while_git_can_follow_it() {
    let world = World::new();
    if is_below_settings(&world) {
        return;
    }
    let repo = git_project(&world.at("repo"));
    let start = repo.join("inner").join("a");
    std::fs::create_dir_all(&start).expect("folder");
    let record = repo.join(".git").join("worktrees").join("inner");
    std::fs::create_dir_all(&record).expect("record");
    let head = record.join("HEAD");
    std::fs::write(&head, "ref: refs/heads/other\n").expect("HEAD");
    std::fs::write(record.join("commondir"), "../..\n").expect("record");
    // A submodule's folder is a whole one and names no other.
    let module = repo.join(".git").join("modules").join("inner");
    for part in ["objects", "refs"] {
        std::fs::create_dir_all(module.join(part)).expect("module");
    }
    std::fs::write(module.join("HEAD"), "ref: refs/heads/main\n").expect("HEAD");
    let check = |text: &str, counts: bool| {
        let git = repo.join("inner").join(".git");
        std::fs::write(git, text).expect("git file");
        assert!(!settings_in_the_way(OPENCODE_1, &start), "control: {text}");
        for folder in [repo.as_path(), world.root.path()] {
            let settings = folder.join("opencode.json");
            std::fs::write(&settings, "{}").expect("settings");
            let found = settings_in_the_way(OPENCODE_1, &start);
            assert_eq!(found, counts, "{text}: {}", settings.display());
            std::fs::remove_file(&settings).expect("settings");
        }
    };
    let worktree = "gitdir: ../.git/worktrees/inner\n";
    check(worktree, false);
    check(&format!("gitdir: {}\n", record.display()), false);
    check("gitdir: ../.git/modules/inner\n", false);
    check("gitdir: elsewhere\n", true);
    check("", true);
    check(&format!("\n{worktree}"), true);
    check(&format!("{worktree}more\n"), true);
    std::fs::write(&head, "").expect("HEAD");
    check(worktree, true);
    std::fs::remove_file(&head).expect("HEAD");
    check(worktree, true);
    std::fs::write(&head, "ref: refs/heads/other\n").expect("HEAD");
    for common in ["../gone\n", ""] {
        std::fs::write(record.join("commondir"), common).expect("record");
        check(worktree, true);
    }
}

/// It resolves its folder before it looks, so what is beside a link to it isn't on the way.
#[test]
fn opencode_looks_along_the_folder_a_link_leads_to() {
    let world = World::new();
    let (repo, other) = (
        git_project(&world.at("repo")),
        git_project(&world.at("one")),
    );
    std::fs::create_dir(repo.join("inner")).expect("folder");
    let start = other.join("linked");
    link(&start, &repo.join("inner"));
    for (folder, counts) in [(&repo, true), (&other, false)] {
        assert!(!settings_in_the_way(OPENCODE_1, &start), "control");
        let settings = folder.join("opencode.json");
        std::fs::write(&settings, "{}").expect("settings");
        let found = settings_in_the_way(OPENCODE_1, &start);
        assert_eq!(found, counts, "{}", settings.display());
        std::fs::remove_file(&settings).expect("settings");
    }
}

/// Whether something above `world` stands in the way of a folder without a repository. Real
/// folders are there, whose settings aren't the test's to know.
fn is_below_settings(world: &World) -> bool {
    let above = world.root.path().parent().expect("the temporary folder");
    let found = in_the_way(OPENCODE_1, above, crate::agent::home_dir().as_deref());
    if found {
        println!("not checked: the temporary folder is below opencode settings");
    }
    found
}

/// Outside Git it looks in every folder above. What is right in the home folder is the user's own
/// there, and nothing else is.
#[test]
fn without_a_root_only_the_home_folders_settings_are_the_users_own() {
    let world = World::new();
    if is_in_a_repository(&world) || in_the_way(OPENCODE_1, world.root.path(), None) {
        println!("not checked: the folders above hold settings");
        return;
    }
    let home = world.at("home");
    let start = home.join("data").join("run");
    std::fs::create_dir_all(&start).expect("folder");
    let in_home = |home: Option<&Path>| in_the_way(OPENCODE_1, &start, home);
    for (folder, counts) in [
        (home.clone(), false),
        (home.join("data"), true),
        (start.clone(), true),
        (world.root.path().to_path_buf(), true),
    ] {
        assert!(!in_home(Some(&home)), "control");
        let settings = folder.join("opencode.json");
        std::fs::write(&settings, "{}").expect("settings");
        assert_eq!(in_home(Some(&home)), counts, "{}", settings.display());
        for unknown in [None, Some(Path::new("")), Some(Path::new("elsewhere"))] {
            assert!(in_home(unknown), "{unknown:?}: {}", settings.display());
        }
        assert!(!in_the_way(Loads::Codex, &start, Some(&home)), "Codex");
        std::fs::remove_file(&settings).expect("settings");
    }
    std::fs::write(home.join("opencode.json"), "{}").expect("settings");
    std::fs::create_dir(home.join(".git")).expect("no repository");
    assert!(in_home(Some(&home)), "a .git that was passed over");
}

/// Two folders there can differ in letter case alone.
#[cfg(target_os = "linux")]
#[test]
fn a_folder_spelled_like_the_home_folder_isnt_it() {
    let world = World::new();
    if in_the_way(OPENCODE_1, world.root.path(), None) {
        println!("not checked: the folders above hold settings");
        return;
    }
    let start = world.at("Home").join("run");
    std::fs::create_dir_all(&start).expect("folder");
    std::fs::create_dir(world.at("home")).expect("folder");
    std::fs::write(world.at("Home").join("opencode.json"), "{}").expect("settings");
    for (home, counts) in [("Home", false), ("home", true)] {
        let found = in_the_way(OPENCODE_1, &start, Some(&world.at(home)));
        assert_eq!(found, counts, "{home}");
    }
}

impl World {
    /// The repository with opencode settings of its own.
    fn with_opencode_settings(&self) -> PathBuf {
        let repo = git_project(&self.at("repo"));
        std::fs::write(repo.join("opencode.json"), "{}").expect("settings");
        repo
    }

    fn opencode(&self, places: Places) -> AppResult<Away> {
        let away = settings_place(OPENCODE_1, || Ok(places), &self.at("repo"), false);
        away.map(|away| away.expect("a folder of its own"))
    }
}

#[test]
fn opencode_starts_in_a_repository_without_settings_for_it() {
    let world = World::new();
    let repo = git_project(&world.at("repo"));
    for at_commit in [false, true] {
        let places = || panic!("no folder is needed");
        let place = settings_place(OPENCODE_1, places, &repo, at_commit);
        assert!(place.expect("starts").is_none(), "{at_commit}");
    }
}

/// It reads no `AGENTS.md` in the repository either, so none is put there.
#[tokio::test]
async fn opencode_starts_in_an_empty_folder_where_its_settings_are() {
    let world = World::new();
    if is_below_settings(&world) {
        return;
    }
    let repo = world.with_opencode_settings();
    std::fs::write(repo.join("AGENTS.md"), "text").expect("instructions");
    let away = world.opencode(world.places()).expect("a folder");
    let folder = away.path().to_path_buf();
    assert_eq!(
        folder.parent(),
        Some(&*world.at("one").join("opencode-empty"))
    );
    let name = folder.file_name().and_then(|name| name.to_str());
    assert!(name.is_some_and(|name| name.starts_with("gitdesktop-opencode-") && is_of_a_run(name)));
    assert_eq!(away.add_instructions(&repo), None);
    assert_eq!(std::fs::read_dir(&folder).expect("folder").count(), 0);
    away.remove().await;
    assert!(!folder.exists());
    assert!(
        repo.join("opencode.json").is_file(),
        "nothing goes from the repository"
    );
}

/// Its prompt says that the repository's files are there.
#[test]
fn an_opencode_review_that_was_prepared_doesnt_start_elsewhere() {
    let world = World::new();
    let repo = world.with_opencode_settings();
    let place = settings_place(OPENCODE_1, || panic!("no folder is made"), &repo, true);
    assert_eq!(text_of(place.unwrap_err()), OPENCODE_FOUND);
}

/// A place below settings that aren't the user's own isn't taken, and the folder made there goes.
#[test]
fn an_empty_folder_below_other_settings_isnt_taken() {
    let world = World::new();
    world.with_opencode_settings();
    let left = |place: &str| std::fs::read_dir(world.at(place)).map_or(0, Iterator::count);
    let above = world.root.path().join("opencode.json");
    std::fs::write(&above, "{}").expect("settings");
    let nowhere = world.opencode(world.places()).unwrap_err();
    assert_eq!(text_of(nowhere), OPENCODE_IN_A_REPOSITORY);
    assert_eq!(left("one/opencode-empty"), 0);
    assert_eq!(left("two"), 0);
    std::fs::remove_file(&above).expect("settings");
    // With a home of its own here, what is in the real one counts.
    if in_the_way(OPENCODE_1, world.root.path(), None) {
        println!("not checked: the folders above hold settings");
        return;
    }
    // Right in the home folder they are the user's own, and elsewhere they cost the one place.
    std::fs::create_dir(world.at("one").join(".opencode")).expect("settings");
    for (home, place) in [("one", "one"), ("copilot", "two")] {
        let mut places = world.places();
        places.home = Some(world.at(home));
        let away = world.opencode(places).expect("a folder");
        assert!(away.path().starts_with(world.at(place)), "{home}");
    }
}

#[test]
fn an_opencode_run_without_a_folder_says_why_in_its_own_words() {
    let world = World::new();
    let repo = world.with_opencode_settings();
    let mut places = world.places();
    places.probe = |_| Ok(());
    let nowhere = world.opencode(places).unwrap_err();
    assert_eq!(text_of(nowhere), OPENCODE_IN_A_REPOSITORY);
    let mut places = world.places();
    let file = world.at("file");
    std::fs::write(&file, "x").expect("file");
    (places.data, places.second) = (file.join("data"), file.join("second"));
    let unmade = world.opencode(places).unwrap_err();
    assert_eq!(text_of(unmade), OPENCODE_UNPREPARED);
    let none = settings_place(OPENCODE_1, || Err(unprepared(())), &repo, false);
    assert_eq!(text_of(none.unwrap_err()), OPENCODE_UNPREPARED);
}

/// What Codex finds in the empty folder when it would have started in `repo`, a folder of the
/// repository with `files`.
fn codex_told_in(repo: &str, files: &[(&str, &[u8])]) -> Option<String> {
    let world = World::new();
    world.with_codex_settings();
    let start = world.at("repo").join(repo);
    std::fs::create_dir_all(&start).expect("folder");
    for (name, bytes) in files {
        let file = world.at("repo").join(name);
        std::fs::create_dir_all(file.parent().expect("folder")).expect("folder");
        std::fs::write(file, bytes).expect("file");
    }
    let away = codex_place(|| Ok(world.places()), &start, false);
    let away = away.expect("starts").expect("a folder of its own");
    assert_eq!(away.add_instructions(&start), None);
    std::fs::read_to_string(away.path().join("AGENTS.md")).ok()
}

#[test]
fn codex_is_told_what_it_would_have_read_itself() {
    let files: [(&str, &[u8]); 9] = [
        ("AGENTS.md", b"root"),
        ("a/AGENTS.md", b"passed over"),
        ("a/AGENTS.override.md", b"a\r\nfirst"),
        ("a/b/AGENTS.md", b"b"),
        ("a/b/c/AGENTS.md", b"below"),
        ("beside/AGENTS.md", b"beside"),
        ("CLAUDE.md", b"for another agent"),
        ("GEMINI.md", b"for another agent"),
        (".github/copilot-instructions.md", b"for another agent"),
    ];
    assert_eq!(codex_told_in("a/b", &files), own("root\n\na\nfirst\n\nb"));
    assert_eq!(codex_told_in("", &files), own("root"));
    assert_eq!(codex_told_in("", &files[6..]), None);
    // A folder of that name isn't a file to read.
    let folder: [(&str, &[u8]); 2] = [("AGENTS.override.md/x", b"no"), ("AGENTS.md", b"root")];
    assert_eq!(codex_told_in("", &folder), own("root"));
}

#[test]
fn codexs_instructions_are_cut_at_its_own_limit() {
    let half = format!("{}\n", "a".repeat(8)).repeat(2_500);
    let files: [(&str, &[u8]); 2] = [
        ("AGENTS.md", half.as_bytes()),
        ("a/AGENTS.md", half.as_bytes()),
    ];
    let whole = codex_told_in("", &files).expect("instructions");
    assert!(!whole.contains(CUT), "one of them fits");
    let told = codex_told_in("a", &files).expect("instructions");
    assert_eq!(told.len(), 32 * 1024, "the last line in part");
    assert!(told.ends_with(&format!("a\n{CUT}")));
    // With the limit passed at the root, nothing below it counts.
    let long = half.repeat(2);
    let told = |below: &[u8]| {
        let files: [(&str, &[u8]); 2] = [("AGENTS.md", long.as_bytes()), ("a/AGENTS.md", below)];
        codex_told_in("a", &files).expect("instructions")
    };
    let alone = codex_told_in("", &[("AGENTS.md", long.as_bytes())]);
    assert!(alone.as_ref().is_some_and(|told| told.ends_with(CUT)));
    for below in ["", "below", long.as_str()] {
        assert!(alone.as_ref() == Some(&told(below.as_bytes())));
    }
}

/// Codex itself cuts inside a line too.
#[test]
fn one_long_line_of_codexs_instructions_is_cut_where_the_limit_is() {
    let room = CODEXS_BYTES - OWN.len() - CUT.len() - 1;
    // Three starts, so the limit falls on each byte of a character of three.
    for start in ["", "a", "aa"] {
        let line = start.to_string() + &"\u{20AC}".repeat(CODEXS_BYTES);
        let told = codex_told_in("", &[("AGENTS.md", line.as_bytes())]).expect("instructions");
        let whole = (room - start.len()) / 3;
        let part = start.to_string() + &"\u{20AC}".repeat(whole);
        assert!(told == format!("{OWN}{part}\n{CUT}"), "{start:?}");
        assert!(told.len() <= CODEXS_BYTES && told.len() > CODEXS_BYTES - 3);
    }
}

#[cfg(unix)]
#[test]
fn a_link_out_of_the_repository_isnt_read_for_codex() {
    let world = World::new();
    let repo = world.with_codex_settings();
    let read = |to: PathBuf| {
        std::fs::write(&to, "one").expect("file");
        link(&repo.join("AGENTS.md"), &to);
        let told = codexs_instructions(&repo);
        std::fs::remove_file(repo.join("AGENTS.md")).expect("link");
        told
    };
    assert_eq!(read(repo.join("docs.md")), own("one"), "control");
    assert_eq!(read(world.at("two").join("AGENTS.md")), None);
}

#[test]
fn codex_runs_without_the_instructions_and_says_so() {
    let world = World::new();
    let repo = world.with_codex_settings();
    let away = world.codex(world.places()).expect("folder");
    // Only the file can't be written: Codex can still start in the folder.
    let taken = away.path().join("AGENTS.md");
    std::fs::create_dir(&taken).expect("folder");
    assert_eq!(away.add_instructions(&repo), None, "nothing to miss");
    std::fs::write(repo.join("AGENTS.md"), "one").expect("file");
    assert_eq!(away.add_instructions(&repo).as_deref(), Some(CODEX_UNTOLD));
    assert!(
        away.path().is_dir() && taken.is_dir(),
        "the start folder stays"
    );
}

// ------------------------------------------------------------ arguments and text

#[test]
fn only_a_run_that_reads_gets_the_repository_from_outside() {
    let world = World::new();
    let away = world.open().expect("folder");
    let folder = away.path().to_str().expect("utf-8").to_string();
    let given = |away: Option<&Away>, told: bool| {
        let mut args = vec!["-p".to_string()];
        arguments(&mut args, away, "REPO", told).expect("arguments");
        args.split_off(1)
    };
    let reads = ["--add-dir", "REPO", "--excluded-tools=task"];
    assert_eq!(given(Some(&away), false), reads);
    let resumed = given(Some(&away), true);
    assert_eq!(resumed[..2], ["-C".to_string(), folder]);
    assert_eq!(resumed[2..], reads);
    assert!(given(None, false).is_empty());
    assert_eq!(given(None, true), ["-C", "REPO"]);
    // One that is given all it needs hears nothing of the repository.
    let apart = Away::open(&world.places(), &world.at("repo"), false).expect("folder");
    assert!(given(Some(&apart), false).is_empty());
}

/// A program that prints `says` for any argument and notes each time it was asked.
fn program(folder: &Path, says: &str) -> PathBuf {
    let asked = folder.join("asked");
    if cfg!(windows) {
        let file = folder.join("copilot.cmd");
        let text = format!("@echo {says}\r\n@echo x>>\"{}\"\r\n", asked.display());
        std::fs::write(&file, text).expect("program");
        return file;
    }
    let file = folder.join("copilot");
    let text = format!(
        "#!/bin/sh\necho '{says}'\necho x >> '{}'\n",
        asked.display()
    );
    crate::test_exec::write_executable(&file, &text);
    file
}

/// Copilot before 1.0.42 ends at `-C` with an error about an unknown option.
#[tokio::test]
async fn an_older_copilot_isnt_told_its_folder() {
    let world = World::new();
    let asked = |name: &str| {
        let text = std::fs::read_to_string(world.at(name).join("asked"));
        text.map_or(0, |text| text.lines().count())
    };
    let old = program(&world.at("one"), "GitHub Copilot CLI 1.0.41.");
    for _ in 0..2 {
        assert!(!takes_a_folder(&old, false).await.expect("an edit goes on"));
    }
    let read = takes_a_folder(&old, true).await.unwrap_err();
    assert_eq!(text_of(read), TOO_OLD_TO_CONTINUE);
    assert_eq!(asked("one"), 3, "an update is seen at once");
    let new = program(&world.at("two"), "GitHub Copilot CLI 1.0.42.");
    for reads in [true, false] {
        assert!(takes_a_folder(&new, reads).await.expect("new enough"));
    }
    assert_eq!(asked("two"), 1, "asked once");
    let odd = program(&world.at("copilot"), "Hello.");
    for reads in [true, false] {
        assert!(takes_a_folder(&odd, reads).await.expect("no answer"));
    }
    // The one the user picked in Settings is the one that is asked.
    let picked = old.to_str().expect("utf-8");
    let read = is_told_its_folder(Some(picked), true).await.unwrap_err();
    assert_eq!(text_of(read), TOO_OLD_TO_CONTINUE);
}

/// Everything the text forbids: a web page, a picked server and what the persona asks for are
/// not its to refuse.
#[test]
fn the_text_forbids_three_things_and_overrides_nothing_else() {
    let repo = Path::new("REPO");
    let says = |more: &str| {
        format!("Repository: REPO\nYou start in an empty folder outside it. Open, list and search its files by their full path. Where this message says \"working directory\", it means the repository.\nOpening files outside the repository, changing files and running commands are refused here.{more}")
    };
    assert_eq!(repository_text(repo, Reader::Run, false), says(""));
    let live = "\nTrying one of these three ends your turn.";
    assert_eq!(repository_text(repo, Reader::Live, false), says(live));
    let resumed =
        "\nThis replaces any folder or repository path given earlier in this conversation.";
    assert_eq!(repository_text(repo, Reader::Run, true), says(resumed));
    let both = format!("{live}{resumed}");
    assert_eq!(repository_text(repo, Reader::Live, true), says(&both));
}

#[test]
fn the_text_names_only_the_instructions_that_exist() {
    let world = World::new();
    let repo = world.at("repo");
    let folder = repo.join(".github").join("instructions");
    std::fs::create_dir_all(&folder).expect("folder");
    std::fs::write(repo.join("AGENTS.md"), "x").expect("file");
    std::fs::create_dir(repo.join("CLAUDE.md")).expect("not a file");
    let named = |text: &str, path: &Path| text.contains(&path.display().to_string());
    let text = repository_text(&repo, Reader::Run, false);
    assert!(named(&text, &repo.join("AGENTS.md")) && !text.contains("CLAUDE.md"));
    assert!(!named(&text, &folder), "an empty folder says nothing");
    std::fs::write(folder.join("a.instructions.md"), "x").expect("file");
    for reader in [Reader::Run, Reader::Live] {
        let text = repository_text(&repo, reader, false);
        assert!(named(&text, &folder) && text.contains("Read these first"));
        assert!(!repository_text(&repo, reader, true).contains("AGENTS.md"));
    }
}

// ------------------------------------------- the instructions of a run that reads nothing

const FOR_PATHS: &str = ".github/instructions";

/// What Copilot finds in the folder of a run that is given all it needs, for a repository with
/// these files.
fn told_with(files: &[(&str, &[u8])]) -> Option<String> {
    let world = World::new();
    for (name, bytes) in files {
        let file = world.at("repo").join(name);
        std::fs::create_dir_all(file.parent().expect("folder")).expect("folder");
        std::fs::write(file, bytes).expect("file");
    }
    told_in(&world)
}

fn told_in(world: &World) -> Option<String> {
    let away = Away::open(&world.places(), &world.at("repo"), false).expect("folder");
    assert_eq!(away.add_instructions(&world.at("repo")), None);
    let told = std::fs::read_to_string(away.path().join("AGENTS.md")).ok();
    let files = std::fs::read_dir(away.path()).expect("folder").count();
    assert_eq!(files, usize::from(told.is_some()), "nothing else is there");
    let repo = world.at("repo").display().to_string();
    assert!(!told.as_ref().is_some_and(|told| told.contains(&repo)));
    told
}

fn own(text: &str) -> Option<String> {
    Some(format!("{OWN}{text}\n"))
}

#[test]
fn a_run_that_reads_nothing_finds_the_repositorys_instructions() {
    let every: [(&str, &[u8]); 6] = [
        (".github/instructions/a.instructions.md", b"five"),
        (".github/copilot-instructions.md", b"four"),
        ("GEMINI.md", b"three"),
        ("CLAUDE.md", b"\xEF\xBB\xBFtwo\r\nlines\r\n"),
        ("AGENTS.md", b"\n one\n\n"),
        ("README.md", b"not one of them"),
    ];
    let all = "one\n\ntwo\nlines\n\nthree\n\nfour\n\nfive";
    assert_eq!(told_with(&every), own(all));
    for (file, text) in every
        .iter()
        .zip(["five", "four", "three", "two\nlines", "one"])
    {
        assert_eq!(told_with(&[*file]), own(text), "{}", file.0);
    }
}

#[test]
fn without_instructions_the_folder_stays_empty() {
    assert_eq!(told_with(&[]), None);
    assert_eq!(told_with(&[("AGENTS.md", b" \r\n")]), None);
    assert_eq!(
        told_with(&[("AGENTS.md", b"\x7FELF\0\0")]),
        None,
        "not text"
    );
}

#[test]
fn a_run_that_reads_the_repository_finds_nothing() {
    let world = World::new();
    std::fs::write(world.at("repo").join("AGENTS.md"), "one").expect("file");
    let away = world.open().expect("folder");
    assert_eq!(away.add_instructions(&world.at("repo")), None);
    assert_eq!(std::fs::read_dir(away.path()).expect("folder").count(), 0);
}

#[test]
fn the_same_text_goes_in_once() {
    let copies: [(&str, &[u8]); 4] = [
        ("AGENTS.md", b"one\ntwo\n"),
        ("CLAUDE.md", b"three"),
        ("GEMINI.md", b"one\r\ntwo"),
        (
            ".github/instructions/a.instructions.md",
            b"---\napplyTo: '**'\n---\n\nthree\n",
        ),
    ];
    assert_eq!(told_with(&copies), own("one\ntwo\n\nthree"));
}

#[test]
fn a_file_in_utf_16_is_read_as_text() {
    let text = "\u{FEFF}Größe\r\n日本";
    let little: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let big: Vec<u8> = text.encode_utf16().flat_map(u16::to_be_bytes).collect();
    for bytes in [little, big] {
        assert_eq!(told_with(&[("AGENTS.md", &bytes)]), own("Größe\n日本"));
    }
}

/// Each head as Copilot 1.0.105 took it at the start of a run in the repository.
#[test]
fn only_instructions_for_every_file_go_in() {
    for (head, goes_in) in [
        ("applyTo: \"**\"", true),
        ("applyTo: '**'", true),
        ("applyTo: **", true),
        ("applyTo: \" ** \"", true),
        ("applyTo: [\"**\"]", true),
        ("description: \"x\"\napplyTo: \"**\" # all", true),
        ("applyTo: \"**/*\"", true),
        ("applyTo: \"*\"", true),
        ("description: x", true),
        ("applyTo: \"**\"\nexcludeAgent: \"code-review\"", true),
        ("applyTo: \"**\"\nexcludeAgent: \"coding-agent\"", false),
        ("applyTo: \"**/*.txt\"", false),
        ("applyTo: \"**/*.ts,**\"", false),
        ("applyTo:\n  - \"**\"\n  - \"src/**\"", false),
    ] {
        let expected = goes_in.then(|| own("Rule.")).flatten();
        for text in [
            format!("---\n{head}\n---\nRule.\n"),
            format!("---\n{head}\n---\n\nRule.\n").replace('\n', "\r\n"),
        ] {
            let told = told_with(&[(&format!("{FOR_PATHS}/a.instructions.md"), text.as_bytes())]);
            assert_eq!(told, expected, "{text}");
        }
    }
    let files: [(&str, &[u8]); 4] = [
        (".github/instructions/b.instructions.md", b"two"),
        (".github/instructions/a/deep.instructions.md", b"one"),
        (".github/instructions/c.md", b"no"),
        (
            ".github/instructions/empty.instructions.md",
            b"---\napplyTo: \"**\"\n---",
        ),
    ];
    assert_eq!(told_with(&files), own("one\n\ntwo"));
}

#[test]
fn a_link_out_of_the_repository_is_left_out() {
    let world = World::new();
    let repo = world.at("repo");
    std::fs::write(repo.join("AGENTS.md"), "one").expect("file");
    let link = repo.join(".github");
    for (folder, text) in [
        (world.at("copilot"), "one"),
        (repo.join("docs"), "one\n\nfour\n\nfive"),
    ] {
        std::fs::create_dir_all(folder.join("instructions")).expect("folder");
        std::fs::write(folder.join("copilot-instructions.md"), "four").expect("file");
        std::fs::write(folder.join("instructions/a.instructions.md"), "five").expect("file");
        #[cfg(windows)]
        crate::test_junction::make_junction(&link, &folder);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&folder, &link).expect("link");
        assert!(link.join("copilot-instructions.md").is_file());
        assert_eq!(told_in(&world), own(text));
        #[cfg(windows)]
        std::fs::remove_dir(&link).expect("only the link");
        #[cfg(unix)]
        std::fs::remove_file(&link).expect("only the link");
    }
}

#[test]
fn instructions_over_the_limit_are_cut_at_a_line() {
    let lines = |letter: &str, lines| format!("{}\n", letter.repeat(8)).repeat(lines);
    let before_the_cut = |files: &[(&str, &[u8])]| {
        let told = told_with(files).expect("instructions");
        assert!(told.len() <= OWN_BYTES);
        let told = told.strip_prefix(OWN).expect("the heading");
        let told = told.strip_suffix(CUT).expect("a word that it was cut");
        told.to_string()
    };
    let fits = (OWN_BYTES - OWN.len() - CUT.len()) / 9;
    let long = lines("a", 10_000);
    let wide: Vec<u8> = format!("\u{FEFF}{long}")
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    for bytes in [long.as_bytes(), &wide] {
        let files: [(&str, &[u8]); 2] = [("AGENTS.md", bytes), ("CLAUDE.md", b"never reached")];
        assert_eq!(before_the_cut(&files), lines("a", fits));
    }
    // The limit is for all of them together.
    let (a, b, c) = (lines("a", 3_000), lines("b", 3_000), lines("c", 3_000));
    let told = before_the_cut(&[
        ("AGENTS.md", a.as_bytes()),
        ("CLAUDE.md", b.as_bytes()),
        ("GEMINI.md", c.as_bytes()),
    ]);
    assert!(told.starts_with(&a) && told.contains(&b) && told.ends_with("\ncccccccc\n"));
    let one_line = "a".repeat(OWN_BYTES);
    assert_eq!(before_the_cut(&[("AGENTS.md", one_line.as_bytes())]), "");
    // Up to the limit itself nothing is cut. The line end after the text counts too.
    let room = OWN_BYTES - OWN.len() - 1;
    let full = (room - 1) / 9;
    let exact = lines("a", full) + &"b".repeat(room - 9 * full);
    let whole = told_with(&[("AGENTS.md", exact.as_bytes())]);
    assert_eq!(whole.as_ref().map(String::len), Some(OWN_BYTES));
    assert!(whole == own(&exact), "it isn't cut");
    let over = exact + "b";
    let told = before_the_cut(&[("AGENTS.md", over.as_bytes())]);
    assert_eq!(told, lines("a", fits));
}

#[tokio::test]
async fn two_runs_at_once_each_have_their_own_instructions() {
    let world = World::new();
    std::fs::write(world.at("repo").join("AGENTS.md"), "one").expect("file");
    let open = || {
        let away = Away::open(&world.places(), &world.at("repo"), false).expect("folder");
        assert_eq!(away.add_instructions(&world.at("repo")), None);
        away
    };
    let (first, second) = (open(), open());
    assert_ne!(first.path(), second.path());
    first.remove().await;
    let told = std::fs::read_to_string(second.path().join("AGENTS.md")).ok();
    assert_eq!(told, own("one"), "the other run's end leaves it alone");
    drop(second);
    assert_eq!(world.left(), (0, 0));
}

#[test]
fn a_folder_that_cant_be_written_to_costs_only_the_instructions() {
    let world = World::new();
    let away = Away::open(&world.places(), &world.at("repo"), false).expect("folder");
    std::fs::remove_dir(away.path()).expect("folder");
    let missing = || away.add_instructions(&world.at("repo"));
    assert_eq!(missing(), None, "there is nothing to miss");
    std::fs::write(world.at("repo").join("AGENTS.md"), "one").expect("file");
    assert_eq!(missing().as_deref(), Some(UNTOLD));
}

#[test]
fn a_review_adds_the_instructions_and_says_when_it_cant() {
    const ADDED: &str = "between the folder and the start";
    const SAID: &str = "a note when they are missing";
    let check = |scan: &Scan| {
        let stmts = scan.stmts();
        let of = |code: &str| stmts.iter().find(|stmt| stmt.is(code));
        let added = of("let missing = away.as_ref().and_then(|away| away.add_instructions(repo));");
        let said = of("if let Some(text) = missing { let code = NOTICE_NO_INSTRUCTIONS; on_event.send(ReviewEvent::Notice { code, text }); }");
        let opened = scan.calls("open").first();
        let started = scan.calls("stream_agent").last();
        first_failing(&[
            (
                matches!((&opened, &added, &started), (Some(opened), Some(added), Some(started))
                    if opened.at().start < added.at().start && added.at().start < started.at().start),
                ADDED,
            ),
            (said.is_some(), SAID),
        ])
    };
    let scan = Scan::of_fn("agent.rs", include_str!("../../agent.rs"), "agent_review");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to, clause) in [
        ("away.add_instructions(repo)", "None", ADDED),
        ("if let Some(text) = missing {", "if false {", SAID),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), from, clause);
    }
}

// ------------------------------------------------------------ the runs themselves

/// The core needs the app, so what it does with the folder is read from its source.
#[test]
fn every_host_run_that_only_reads_starts_outside() {
    const OPENED: &str = "a folder for each run that only reads, before any file is written";
    const GIVEN: &str = "its arguments";
    const STARTED: &str = "the run starts there";
    const TOLD: &str = "the text about the repository, for a run that reads it";
    const ASKED: &str = "an older Copilot is found out before a folder is made";
    let source = include_str!("../../agent.rs");
    let session = "let away = if host_copilot && read_only { let places = outside::Places::of(&app)?; let repo = Path::new(&worktree_path); Some(outside::Away::open(&places, repo, true)?) } else { None };";
    let review = "let away = match (kind, loads) { (AgentKind::Copilot, _) => { let places = outside::Places::of(&app)?; let repo = Path::new(&repo_path); Some(outside::Away::open(&places, repo, repo_aware)?) } (_, Some(loads)) => { let places = || outside::Places::of(&app); let repo = Path::new(&repo_path); outside::settings_place(loads, places, repo, at_commit.unwrap_or(false)).await? } _ => None, };";
    let told = "let told_its_folder = host_copilot && resume && outside::is_told_its_folder(None, read_only).await?;";
    for (name, opened, repo, resumed, reads) in [
        (
            "agent_session",
            session,
            "&worktree_path",
            "told_its_folder",
            "away.is_some()",
        ),
        ("agent_review", review, "&repo_path", "false", "repo_aware"),
    ] {
        let live = name == "agent_session";
        // A review takes the folder once, for its arguments too, and a session here.
        let (cwd, started) = match live {
            true => (
                "started_in.unwrap_or(&worktree_path)",
                "let started_in = away.as_ref().and_then(|away| away.path().to_str());",
            ),
            false => (
                "start",
                "let start = match &away { Some(away) => away.as_text()?, None => repo_path.as_str(), };",
            ),
        };
        let check = |scan: &Scan| {
            let stmts = scan.stmts();
            let made = stmts.iter().find(|stmt| stmt.is(opened));
            let written = scan.calls("write_copilot_config").first();
            let given = scan.calls("arguments");
            let last = scan.calls("stream_agent").last();
            let text = scan.calls("repository_text");
            let ifs = scan.nodes().kind(Kind::If);
            let read = ifs.filter(|node| node.cond().is_some_and(|cond| cond.is(reads)));
            let asked = stmts.iter().find(|stmt| stmt.is(told));
            first_failing(&[
                (
                    matches!((&made, &written), (Some(made), Some(written)) if made.at().start < written.at().start),
                    OPENED,
                ),
                (
                    given.len() == 1
                        && given.expect_one().args_are(&[
                            "&mut args",
                            "away.as_ref()",
                            repo,
                            resumed,
                        ]),
                    GIVEN,
                ),
                (
                    last.is_some_and(|run| run.arg(5).is_some_and(|given| given.is(cwd)))
                        && scan.stmts().iter().any(|stmt| stmt.is(started)),
                    STARTED,
                ),
                (
                    text.len() == 1 && read.iter().any(|when| text.within(&when).len() == 1),
                    TOLD,
                ),
                (
                    !live
                        || matches!((&asked, &made), (Some(asked), Some(made)) if asked.at().start < made.at().start),
                    ASKED,
                ),
            ])
        };
        let scan = Scan::of_fn("agent.rs", source, name);
        assert_eq!(check(&scan), Ok(()), "{name}");
        let open = open_text(&scan);
        let adds = if live {
            ("repo, true)", "repo, false)")
        } else {
            ("repo, repo_aware)", "repo, true)")
        };
        let starts = if live {
            ("started_in.unwrap_or(", "None.unwrap_or(")
        } else {
            ("Some(away) => away.as_text()?", "Some(_) => &repo_path")
        };
        for (from, to, what, clause) in [
            (
                "Some(outside::Away::open(",
                "None.or(outside::Away::open(",
                "no folder",
                OPENED,
            ),
            (adds.0, adds.1, "the wrong kind of run", OPENED),
            ("away.as_ref(),", "None,", "no arguments", GIVEN),
            (starts.0, starts.1, "in the repository", STARTED),
            ("outside::repository_text(", "other_text(", "no text", TOLD),
            (
                "if away.is_some() {",
                "if true {",
                "the text at Edit too",
                TOLD,
            ),
            (
                "if repo_aware {",
                "if true {",
                "the text for every run",
                TOLD,
            ),
            (
                "is_told_its_folder(None, read_only)",
                "is_told_its_folder(None, false)",
                "a gone folder",
                ASKED,
            ),
        ] {
            let mutant = open.replacen(from, to, 1);
            let of_the_other = match from {
                "if repo_aware {" => live,
                "if away.is_some() {" | "is_told_its_folder(None, read_only)" => !live,
                _ => false,
            };
            assert_eq!(mutant == open, of_the_other, "{name}: {what}");
            if !of_the_other {
                flips(&check, &scan, &mutant, what, clause);
            }
        }
    }
}

/// Runs Copilot (`GD_ACP_PROGRAM`) over the repository `GD_ACP_REPO` as one kind of one-shot run
/// (`GD_ACP_KIND`): "given", "review", "plan" or "research". `GD_ACP_PLACE` is a folder that
/// several runs start in.
#[tokio::test]
#[ignore = "starts a real CLI; run by hand"]
async fn live_review() {
    use crate::agent::{
        copilot_review_args, copilot_session_args, stream_agent, AgentKind, EventSink, ReviewEvent,
    };
    struct Print;
    impl EventSink for Print {
        fn send(&self, event: ReviewEvent) {
            println!("{event:?}");
        }
    }
    let Ok(repo) = std::env::var("GD_ACP_REPO") else {
        return;
    };
    let kind = std::env::var("GD_ACP_KIND").unwrap_or("review".into());
    let parent = tempfile::tempdir().expect("temp dir");
    let place = std::env::var("GD_ACP_PLACE").map_or(parent.path().into(), PathBuf::from);
    let copilot = std::env::var("COPILOT_HOME").expect("a home of its own");
    let places = Places {
        data: place.clone(),
        second: place,
        copilot: Some(copilot.into()),
        home: None,
        probe: git_entry_on_disk,
        now: SystemTime::now(),
    };
    let reads = kind != "given";
    let away = Away::open(&places, Path::new(&repo), reads).expect("folder");
    let mut prompt = std::env::var("GD_ACP_PROMPT").expect("prompt");
    if reads {
        let text = repository_text(Path::new(&repo), Reader::Run, false);
        prompt = format!("{text}\n\n{prompt}");
    }
    let mut args = match kind.as_str() {
        "given" | "review" => copilot_review_args("", &prompt, reads, "", None),
        _ => {
            let id = uuid::Uuid::new_v4().to_string();
            let web = kind == "research";
            copilot_session_args("", &id, false, &repo, &prompt, "", true, web, None)
        }
    };
    arguments(&mut args, Some(&away), &repo, false).expect("arguments");
    assert_eq!(away.add_instructions(Path::new(&repo)), None);
    let ended = stream_agent(
        Default::default(),
        AgentKind::Copilot,
        Path::new(&std::env::var("GD_ACP_PROGRAM").expect("program")),
        args,
        String::new(),
        away.path().to_str().expect("utf-8"),
        std::time::Duration::from_secs(120),
        "review",
        false,
        None,
        true,
        &[],
        &Print,
        None,
        None,
        None,
    )
    .await;
    println!("{ended:?}");
    let folder = away.path().to_path_buf();
    away.remove().await;
    assert!(!folder.exists());
}
