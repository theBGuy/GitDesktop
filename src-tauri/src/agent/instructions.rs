//! The instruction files a session that only reads names to its opencode. The repository's
//! opencode config is kept out of such a run (`opencode2::project_disable_env`), and opencode
//! then looks for no file of the repository by itself: neither its AGENTS.md, nor one that a
//! relative path in the user's own `instructions` means (measured, 1.17.0 to 2.6.7). Named by
//! their whole path in `instructions`, they are read as before, each once.

use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use super::{
    app_env_var, opencode_child_env, opencode_config_sources, opencode_home, parse_jsonc,
    read_config_file, run_dir, substitute_env, ConfigRead, OpencodeConfigSource,
};

/// The major version of the opencode that is told. Each looks in places of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Major {
    One,
    Two,
}

type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// For a session in `repo` on this computer: none when it edits, since it finds them by itself.
/// `config_path` as in `opencode_config_sources`. None either when the user's environment holds
/// the variable they ride in: opencode 2 isn't started then (`opencode2::probe_document`), and
/// for opencode 1, replacing it would drop settings of the user's own.
pub(crate) fn on_this_computer(
    reads: bool,
    major: Major,
    config_path: Option<&str>,
    repo: &Path,
) -> Vec<String> {
    if !reads {
        return Vec::new();
    }
    // No test looks at the developer's environment, home or settings.
    let real = !cfg!(test);
    let inherited = |key: &str| app_env_var(key).filter(|_| real);
    let env = opencode_child_env(
        config_path,
        super::child_env_overrides(),
        super::merged_shell_path().as_deref(),
        cfg!(windows),
        &inherited,
    );
    let home = opencode_home(&env, cfg!(windows), &std::env::home_dir).filter(|_| real);
    let read = |path: &Path| match real {
        true => read_config_file(path),
        false => ConfigRead::Missing,
    };
    named(major, config_path, repo, &env, home.as_deref(), &read)
}

/// For a session in a container: looked for in `worktree_path`, named as the container sees it.
/// The user's own settings aren't in there, and a link with a whole path leads elsewhere.
pub(super) fn in_container(reads: bool, worktree_path: &str) -> Vec<String> {
    let names = names(Major::Two, &|_| None);
    let own = reads.then(|| own_file(Path::new(worktree_path), &names, true));
    let own = own.flatten().into_iter();
    own.map(|name| format!("{}/{name}", run_dir(true, worktree_path)))
        .collect()
}

/// [`on_this_computer`] over its environment, home and file reads.
fn named(
    major: Major,
    config_path: Option<&str>,
    repo: &Path,
    env: Env,
    home: Option<&Path>,
    read: &dyn Fn(&Path) -> ConfigRead,
) -> Vec<String> {
    let taken = env(crate::opencode2::CONTENT_ENV).is_some_and(|own| !own.is_empty());
    if taken {
        return Vec::new();
    }
    let names = names(major, env);
    let in_folder = |folder: &Path| {
        let name = own_file(folder, &names, cfg!(windows));
        name.map(|name| folder.join(name))
    };
    let mut files: Vec<PathBuf> = in_folder(repo).into_iter().collect();
    // Opencode 2 reads those of the folders above as well, as far up as the home folder. It
    // compares the folders' real paths.
    let real = |path: &Path| std::fs::canonicalize(path).ok();
    let under_home = home.filter(|_| major == Major::Two).and_then(real);
    if let Some((home, repo)) = under_home.zip(real(repo)) {
        let above = repo.ancestors().skip(1);
        let above = above.take_while(|folder| folder.starts_with(&home));
        files.extend(above.filter_map(|folder| in_folder(dunce::simplified(folder))));
    }
    let asked = users_own(major, config_path, repo, env, home, read);
    files.extend(asked.iter().map(|path| repo.join(path)));
    let text = |file: &PathBuf| file.to_str().map(str::to_string);
    files.iter().filter_map(text).collect()
}

/// The names looked for in a folder, where the first one found counts.
fn names(major: Major, env: Env) -> Vec<&'static str> {
    // What either opencode takes for a yes.
    let yes = ["1", "true", "yes", "on", "y"];
    let on =
        |key| env(key).is_some_and(|set| yes.iter().any(|word| set.eq_ignore_ascii_case(word)));
    let without_claude =
        on("OPENCODE_DISABLE_CLAUDE_CODE") || on("OPENCODE_DISABLE_CLAUDE_CODE_PROMPT");
    let mut names = vec!["AGENTS.md"];
    names.extend((!without_claude).then_some("CLAUDE.md"));
    names.extend((major == Major::One).then_some("CONTEXT.md"));
    names
}

/// The name of the folder's own file. `only_near` as in [`is_inside`].
fn own_file(folder: &Path, names: &[&'static str], only_near: bool) -> Option<&'static str> {
    let counts = |name: &&'static str| {
        is_inside(folder, Path::new(name), only_near) && folder.join(name).is_file()
    };
    names.iter().copied().find(counts)
}

/// Whether `path` in `folder` leads to a place in it: the author of a commit picks where a link
/// goes. With `only_near` a link counts only as [`stays_near`] allows.
fn is_inside(folder: &Path, path: &Path, only_near: bool) -> bool {
    let Some(root) = folder.to_str() else {
        return false;
    };
    (!only_near || stays_near(folder, path))
        && crate::fsops::is_led_away(root, path).is_ok_and(|away| !away)
}

/// Whether each link on the way to `path` names something beside or below itself, with no further
/// link. Windows signs the user in to whatever computer a link names as soon as something looks
/// behind it, so nothing does here, and a link with a whole path is refused, the user's own too.
fn stays_near(folder: &Path, path: &Path) -> bool {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let mut at = folder.to_path_buf();
    path.components().all(|part| {
        let Component::Normal(name) = part else {
            return part == Component::CurDir;
        };
        at.push(name);
        match at.symlink_metadata() {
            Ok(there) if !there.is_symlink() => true,
            Ok(_) => at.read_link().is_ok_and(|target| {
                at.pop();
                target.components().all(|part| {
                    let Component::Normal(name) = part else {
                        return part == Component::CurDir;
                    };
                    at.push(name);
                    at.symlink_metadata().is_ok_and(|there| !there.is_symlink())
                })
            }),
            Err(e) => matches!(e.kind(), NotFound | NotADirectory),
        }
    })
}

/// The relative paths among the user's own `instructions`, without those that a link leads out of
/// the repository before their first `*`; what one matches isn't checked. Opencode 1 finds nothing
/// by such a path once it is a whole one with a `*` in a folder's name (measured, 1.19.6).
fn users_own(
    major: Major,
    config_path: Option<&str>,
    repo: &Path,
    env: Env,
    home: Option<&Path>,
    read: &dyn Fn(&Path) -> ConfigRead,
) -> Vec<String> {
    let mut found = Vec::new();
    for source in opencode_config_sources(config_path, repo, env, home) {
        let OpencodeConfigSource::File(file) = source else {
            continue;
        };
        if major == Major::Two && !is_read_by_opencode_2(&file, repo, env, home) {
            continue;
        }
        let ConfigRead::Bytes(bytes) = read(&file) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        let settings = parse_jsonc::<Value>(&substitute_env(&text, env)).unwrap_or_default();
        let listed = settings["instructions"].as_array().into_iter().flatten();
        let paths = listed.filter_map(Value::as_str);
        let paths = paths.filter(|path| is_relative(path) && stays_in(repo, path));
        found.extend(paths.map(str::to_string));
    }
    found
}

/// Whether opencode 2 loads `file`, one that opencode 1 does: it knows no `config.json`, takes
/// `OPENCODE_CONFIG_DIR` in place of the global folder, and leaves `~/.opencode` out together with
/// the repository's settings (read in 2.3.2 and 2.6.5).
fn is_read_by_opencode_2(file: &Path, repo: &Path, env: Env, home: Option<&Path>) -> bool {
    let set = |key: &str| env(key).filter(|value| !value.is_empty());
    let global = set("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home.map(|home| home.join(".config")))
        .map(|folder| repo.join(folder).join("opencode"));
    let picked = set("OPENCODE_CONFIG_DIR").map(|folder| repo.join(folder));
    let dot = home.map(|home| home.join(".opencode"));
    let is_in = |folder: &Option<PathBuf>| folder.is_some() && folder.as_deref() == file.parent();
    let replaced = is_in(&dot) || (is_in(&global) && picked.is_some());
    let unknown = is_in(&global) && file.ends_with("config.json");
    !unknown && (is_in(&picked) || !replaced)
}

/// Whether opencode takes `path` from the folder it works in: no address, no `~/`, no whole path.
fn is_relative(path: &str) -> bool {
    let elsewhere = ["~/", "http://", "https://"]
        .iter()
        .any(|lead| path.starts_with(lead));
    let first = Path::new(path).components().next();
    let whole = matches!(first, Some(Component::Prefix(_) | Component::RootDir));
    !path.is_empty() && !elsewhere && !whole
}

/// Whether no link leads the part of `path` before its first `*` out of the repository. One with
/// a `..` names a place elsewhere by itself, and the user picked that.
fn stays_in(repo: &Path, path: &str) -> bool {
    let parts = || Path::new(path).components();
    let is_plain = |part: &Component| {
        let name = part.as_os_str().to_string_lossy();
        !name.contains(['*', '?', '[', '{'])
    };
    let plain: PathBuf = parts().take_while(is_plain).collect();
    let climbs = parts().any(|part| part == Component::ParentDir);
    climbs || plain.as_os_str().is_empty() || is_inside(repo, &plain, cfg!(windows))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// A made-up home with a repository two folders below it, and the environment that is seen.
    struct Place {
        root: tempfile::TempDir,
        env: HashMap<&'static str, String>,
    }

    impl Place {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let managed = root.path().join("managed").display().to_string();
            let env = HashMap::from([("OPENCODE_TEST_MANAGED_CONFIG_DIR", managed)]);
            let place = Self { root, env };
            std::fs::create_dir_all(place.repo()).unwrap();
            place
        }

        fn at(&self, path: &str) -> PathBuf {
            self.root.path().join(path)
        }

        fn repo(&self) -> PathBuf {
            self.at("home").join("work").join("repo")
        }

        fn write(&self, path: &str, text: &str) {
            let at = self.at(path);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, text).unwrap();
        }

        /// What `major` is told in the repository, each path from `root` on, with `/`.
        fn told(&self, major: Major) -> Vec<String> {
            self.told_with_home(major, Some(&self.at("home")))
        }

        fn told_with_home(&self, major: Major, home: Option<&Path>) -> Vec<String> {
            let env = |key: &str| self.env.get(key).cloned();
            let read = |path: &Path| match path.starts_with(self.root.path()) {
                true => read_config_file(path),
                false => ConfigRead::Missing,
            };
            let roots = [
                self.root.path().to_path_buf(),
                dunce::canonicalize(self.root.path()).unwrap(),
            ];
            let short = |file: String| {
                let below = roots
                    .iter()
                    .find_map(|root| Path::new(&file).strip_prefix(root).ok());
                below
                    .unwrap_or_else(|| panic!("{file}"))
                    .to_str()
                    .unwrap()
                    .replace('\\', "/")
            };
            let files = named(major, None, &self.repo(), &env, home, &read);
            files.into_iter().map(short).collect()
        }
    }

    const BOTH: [Major; 2] = [Major::One, Major::Two];

    #[test]
    fn the_repositorys_file_is_the_one_opencode_would_take() {
        let mut place = Place::new();
        let nothing: [&str; 0] = [];
        for major in BOTH {
            assert_eq!(place.told(major), nothing, "{major:?}");
        }
        place.write("home/work/repo/CONTEXT.md", "x");
        assert_eq!(place.told(Major::One), ["home/work/repo/CONTEXT.md"]);
        assert_eq!(place.told(Major::Two), nothing);
        place.write("home/work/repo/CLAUDE.md", "x");
        // A folder of that name is no file, and one further down is read along with what is there.
        std::fs::create_dir(place.repo().join("AGENTS.md")).unwrap();
        place.write("home/work/repo/sub/AGENTS.md", "x");
        for major in BOTH {
            assert_eq!(place.told(major), ["home/work/repo/CLAUDE.md"], "{major:?}");
        }
        // Turned off by the user, it isn't handed over either.
        for key in [
            "OPENCODE_DISABLE_CLAUDE_CODE",
            "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
        ] {
            for (value, off) in [
                ("1", true),
                ("TRUE", true),
                ("yes", true),
                ("on", true),
                ("y", true),
                ("0", false),
                ("", false),
            ] {
                place.env.insert(key, value.to_string());
                assert_eq!(place.told(Major::Two).is_empty(), off, "{key}={value:?}");
                let kept = match off {
                    true => "home/work/repo/CONTEXT.md",
                    false => "home/work/repo/CLAUDE.md",
                };
                assert_eq!(place.told(Major::One), [kept], "{key}={value:?}");
            }
            place.env.remove(key);
        }
        std::fs::remove_dir(place.repo().join("AGENTS.md")).unwrap();
        place.write("home/work/repo/AGENTS.md", "x");
        for major in BOTH {
            assert_eq!(place.told(major), ["home/work/repo/AGENTS.md"], "{major:?}");
        }
    }

    #[test]
    fn opencode_2_is_told_of_the_folders_above_up_to_the_home_folder() {
        let place = Place::new();
        let files = [
            "home/work/repo/AGENTS.md",
            "home/work/CLAUDE.md",
            "home/AGENTS.md",
        ];
        for file in files.iter().chain(&["AGENTS.md"]) {
            place.write(file, "x");
        }
        assert_eq!(place.told(Major::Two), files);
        assert_eq!(place.told(Major::One), files[..1]);
        let repo = place.repo();
        // No home, one elsewhere, one that isn't there, an empty one, and the repository itself.
        for home in [
            None,
            Some(place.at("home/other")),
            Some(place.at("gone")),
            Some(PathBuf::new()),
            Some(repo.clone()),
        ] {
            std::fs::create_dir_all(place.at("home/other")).unwrap();
            let told = place.told_with_home(Major::Two, home.as_deref());
            assert_eq!(told, files[..1], "{home:?}");
        }
        std::fs::remove_file(repo.join("AGENTS.md")).unwrap();
        assert_eq!(place.told(Major::Two), files[1..]);
    }

    /// A home folder spelled in another way is the same one.
    #[test]
    fn the_home_folder_counts_by_its_real_path() {
        let place = Place::new();
        place.write("home/AGENTS.md", "x");
        #[cfg(unix)]
        let other = {
            std::os::unix::fs::symlink(place.at("home"), place.at("alias")).unwrap();
            place.at("alias")
        };
        #[cfg(windows)]
        let other = PathBuf::from(place.at("home").to_str().unwrap().to_uppercase());
        let told = place.told_with_home(Major::Two, Some(&other));
        assert_eq!(told, ["home/AGENTS.md"]);
    }

    #[test]
    fn the_users_own_relative_paths_still_mean_the_repository() {
        let mut place = Place::new();
        place.write(
            "home/.config/opencode/opencode.jsonc",
            r#"{ // one of each
              "instructions": ["CONTRIBUTING.md", "docs/*.md", "../beside.md", "{env:TEAM}.md",
                "~/mine.md", "/etc/rules.md", "https://example.com/rules.md", "", 7,],
            }"#,
        );
        place.write(
            "home/.config/opencode/config.json",
            r#"{"instructions":["old.md"]}"#,
        );
        place.write("home/.config/opencode/opencode.json", "no JSON");
        place.write(
            "home/.opencode/opencode.json",
            r#"{"instructions":["dot.md"]}"#,
        );
        place.write(
            "picked/opencode.json",
            r#"{"instructions":["picked.md",7]}"#,
        );
        place.env.insert("TEAM", "team".to_string());
        place.write("home/work/repo/AGENTS.md", "x");
        let listed = ["CONTRIBUTING.md", "docs/*.md", "../beside.md", "team.md"];
        let whole = |paths: &[&[&str]]| -> Vec<String> {
            let paths = ["AGENTS.md"].into_iter().chain(paths.concat());
            paths.map(|path| format!("home/work/repo/{path}")).collect()
        };
        let want = whole(&[&listed]);
        assert_eq!(place.told(Major::Two), want);
        let first = whole(&[&["old.md"], &listed, &["dot.md"]]);
        assert_eq!(place.told(Major::One), first);
        let picked = place.at("picked").display().to_string();
        place.env.insert("OPENCODE_CONFIG_DIR", picked);
        assert_eq!(place.told(Major::Two), whole(&[&["picked.md"]]));
        let both = whole(&[&["old.md"], &listed, &["dot.md", "picked.md"]]);
        assert_eq!(place.told(Major::One), both);
        place.env.remove("OPENCODE_CONFIG_DIR");
        // What the repository's own settings name stays out with them.
        place.write(
            "home/work/repo/opencode.json",
            r#"{"instructions":["theirs.md"]}"#,
        );
        assert_eq!(place.told(Major::Two), want);
        // The variable the files ride in is the user's where it is set.
        place.env.insert(crate::opencode2::CONTENT_ENV, "{}".into());
        for major in BOTH {
            assert!(place.told(major).is_empty(), "{major:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_path_on_a_drive_is_not_relative() {
        for path in [r"C:\rules.md", "C:/rules.md", "C:rules.md", r"\rules.md"] {
            assert!(!is_relative(path), "{path}");
        }
        assert!(is_relative(r"docs\rules.md"));
    }

    #[test]
    fn a_session_that_edits_is_told_nothing_and_a_container_its_own_path() {
        let repo = tempfile::tempdir().unwrap();
        std::fs::write(repo.path().join("CLAUDE.md"), "x").unwrap();
        let path = repo.path().to_str().unwrap();
        assert_eq!(in_container(true, path), ["/workspace/CLAUDE.md"]);
        assert!(in_container(false, path).is_empty());
        for major in BOTH {
            assert!(on_this_computer(false, major, None, repo.path()).is_empty());
        }
        let empty = tempfile::tempdir().unwrap();
        assert!(in_container(true, empty.path().to_str().unwrap()).is_empty());
    }

    /// Makes a link to a file, or says that this account can't: on Windows it takes a right. There
    /// a target needs backslashes, as Git writes them.
    fn link(target: &str, at: &Path) -> bool {
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(target, at);
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(target.replace('/', "\\"), at);
        assert!(made.is_ok() || cfg!(windows), "{made:?}");
        made.is_ok()
    }

    #[test]
    fn a_link_counts_only_while_it_stays_in_the_repository() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("repo");
        std::fs::create_dir_all(repo.join("docs")).unwrap();
        std::fs::create_dir(repo.join(".git")).unwrap();
        for file in ["docs/rules.md", ".git/config", "../outside.md"] {
            std::fs::write(repo.join(file), "x").unwrap();
        }
        let named = || own_file(&repo, &["AGENTS.md", "CLAUDE.md"], cfg!(windows));
        let at = repo.join("AGENTS.md");
        let docs = "docs/rules.md";
        let outside = repo.join("../outside.md");
        for (target, counts) in [
            (docs, true),
            ("../outside.md", false),
            (outside.to_str().unwrap(), false),
            (".git/config", false),
            ("gone.md", false),
        ] {
            if !link(target, &at) {
                return;
            }
            assert_eq!(named(), counts.then_some("AGENTS.md"), "{target}");
            std::fs::remove_file(&at).unwrap();
        }
        // The next name still counts.
        link("../outside.md", &at);
        std::fs::write(repo.join("CLAUDE.md"), "x").unwrap();
        assert_eq!(named(), Some("CLAUDE.md"));
        // A link to a link is followed where a look behind it signs nobody in.
        std::fs::remove_file(&at).unwrap();
        link(docs, &repo.join("second.md"));
        link("./second.md", &at);
        let want = if cfg!(windows) {
            "CLAUDE.md"
        } else {
            "AGENTS.md"
        };
        assert_eq!(named(), Some(want));
        // A container sees the repository at another path.
        let in_box = || in_container(true, repo.to_str().unwrap());
        std::fs::remove_file(&at).unwrap();
        link(repo.join("docs/rules.md").to_str().unwrap(), &at);
        assert_eq!(in_box(), ["/workspace/CLAUDE.md"]);
        std::fs::remove_file(&at).unwrap();
        link("./CLAUDE.md", &at);
        assert_eq!(in_box(), ["/workspace/AGENTS.md"]);
        assert_eq!(named(), Some("AGENTS.md"));
    }

    /// The folders above can be someone else's repository, and a file of the user's own list too.
    #[test]
    fn a_link_that_leads_out_is_named_from_nowhere() {
        let place = Place::new();
        place.write("outside/rules.md", "x");
        place.write("home/shared/rules.md", "x");
        place.write("home/work/repo/docs/one.md", "x");
        place.write(
            "home/.config/opencode/opencode.json",
            r#"{"instructions":["AGENTS.md","docs/one.md","away/*.md","away/rules.md","*.md"]}"#,
        );
        let out = place.at("outside").join("rules.md");
        let out = out.to_str().unwrap();
        let folder = place.repo().join("away");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(place.at("outside"), &folder).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(place.at("outside"), &folder).is_ok();
        let linked = linked
            && link(out, &place.repo().join("AGENTS.md"))
            && link(out, &place.at("home/work/AGENTS.md"))
            && link("shared/rules.md", &place.at("home/AGENTS.md"));
        assert!(linked || cfg!(windows));
        if !linked {
            return;
        }
        let want = [
            "home/AGENTS.md",
            "home/work/repo/docs/one.md",
            "home/work/repo/*.md",
        ];
        assert_eq!(place.told(Major::Two), want);
        assert_eq!(place.told(Major::One), want[1..]);
    }
}
