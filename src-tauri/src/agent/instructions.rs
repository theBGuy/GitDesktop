//! The instruction files a session that only reads names to its opencode. The repository's
//! opencode config is kept out of such a run (`opencode2::project_disable_env`), and opencode
//! then starts without the repository's files: neither its AGENTS.md, nor one that a relative path
//! in the user's own `instructions` means (measured, 1.17.0 to 2.6.7). Named by their whole path
//! in `instructions`, they are read as before, each once. The AGENTS.md of a subfolder still comes
//! along with what the agent reads in there.
//!
//! That covers how opencode is documented to be set up, not every version's fine print. Left out:
//! for opencode 1 a pattern with a `*` in a folder's name, and files that start with a dot where
//! the pattern doesn't (measured, 1.19.6, since opencode does the matching and a whole path is
//! matched in another way); a `{file:}` among the `instructions`; lists in settings that a company
//! hands out over the network; and for opencode 2 those in settings of the folders above the
//! repository, `~/.opencode` among them, which go together with the repository's, and a pattern with
//! a `**` where the repository's own path holds a `[` or a `{`.

use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use super::{
    app_env_var, opencode_child_env, opencode_config_sources, opencode_home, opencode_managed_dir,
    parse_jsonc, read_config_file, run_dir, substitute_env, ConfigRead, OpencodeConfigSource,
};

/// The major version of the opencode that is told. Each looks in places of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Major {
    One,
    Two,
}

type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// For a session in `repo` on this computer: none when it edits, since it finds them by itself.
/// `config_path` as in `opencode_config_sources`, `starts_in` the folder its opencode starts in.
/// None either when the user's environment switches the files of every project off, or, for
/// opencode 2, holds the variable they ride in: it isn't started then
/// (`opencode2::probe_document`).
pub(crate) fn on_this_computer(
    reads: bool,
    major: Major,
    config_path: Option<&str>,
    repo: &Path,
    starts_in: &Path,
) -> Vec<String> {
    if !reads {
        return Vec::new();
    }
    let own = |env: Env, home: Option<&Path>, read: &dyn Fn(&Path) -> ConfigRead| {
        let settings = own_settings(major, config_path, starts_in, env, home);
        named(major, &settings, repo, env, home, read)
    };
    // No test looks at the developer's environment, home or settings.
    if cfg!(test) {
        return own(&|_| None, None, &|_| ConfigRead::Missing);
    }
    with_child_env(config_path, |env| {
        let home = opencode_home(env, cfg!(windows), &std::env::home_dir);
        own(env, home.as_deref(), &read_config_file)
    })
}

/// `look` over the environment that an opencode started here sees.
pub(super) fn with_child_env<T>(config_path: Option<&str>, look: impl FnOnce(Env) -> T) -> T {
    let path = super::merged_shell_path();
    let (overrides, fold) = (super::child_env_overrides(), cfg!(windows));
    look(&opencode_child_env(
        config_path,
        overrides,
        path.as_deref(),
        fold,
        &app_env_var,
    ))
}

/// The settings text that hands `files` to an opencode 1, for `CONTENT_ENV`. Where the user's
/// environment has a text of its own there, `files` are added to it. `None` where that one can't
/// be read, so that it stays as it is.
pub(super) fn for_opencode_1(config_path: Option<&str>, files: &[String]) -> Option<String> {
    let own = |env: Env| match env(crate::opencode2::CONTENT_ENV) {
        Some(own) if !own.is_empty() => added_to(&own, files, env),
        _ => Some(list_text(files.iter().map(|file| file.as_str().into()))),
    };
    match cfg!(test) {
        true => own(&|_| None),
        false => with_child_env(config_path, own),
    }
}

fn list_text(list: impl Iterator<Item = Value>) -> String {
    let list: Vec<Value> = list.collect();
    crate::opencode2::settings_text(&serde_json::json!({ "instructions": list }))
}

/// `own` with `files` behind its `instructions`. As text, since the order of its permissions
/// counts and a `Value` sorts its keys. Of two lists in one text, opencode 1 takes the last
/// (measured, 1.19.6).
fn added_to(own: &str, files: &[String], env: Env) -> Option<String> {
    let read = |text: &str| parse_jsonc::<Value>(&substitute_env(text, env));
    let mut want = read(own)?;
    let settings = want.as_object_mut()?;
    let mut list = match settings.remove("instructions") {
        None => Vec::new(),
        Some(theirs) => theirs.as_array()?.clone(),
    };
    list.extend(files.iter().map(|file| file.as_str().into()));
    settings.insert("instructions".into(), list.clone().into());
    let added = list_text(list.into_iter());
    // The last one may stand in a comment behind the settings.
    let ends = own.rmatch_indices('}').map(|(at, _)| &own[..at]);
    let joined =
        ends.flat_map(|head| ["", ","].map(|comma| format!("{head}{comma}{}", &added[1..])));
    joined
        .into_iter()
        .find(|text| read(text).as_ref() == Some(&want))
}

/// For a session in a container: looked for in `worktree_path`, named as the container sees it.
/// The user's own settings aren't in there.
pub(super) fn in_container(reads: bool, worktree_path: &str) -> Vec<String> {
    let names = names(Major::Two, &|_| None);
    // Nothing else of this computer is in there.
    let own = reads.then(|| own_file(Path::new(worktree_path), &names, &|_| false));
    let own = own.flatten().into_iter();
    own.map(|name| format!("{}/{name}", run_dir(true, worktree_path)))
        .collect()
}

/// [`on_this_computer`] over the user's settings files, environment, home and file reads.
fn named(
    major: Major,
    settings: &[Vec<PathBuf>],
    repo: &Path,
    env: Env,
    home: Option<&Path>,
    read: &dyn Fn(&Path) -> ConfigRead,
) -> Vec<String> {
    let content = env(crate::opencode2::CONTENT_ENV).filter(|own| !own.is_empty());
    if projects_are_off(major, env) || (major == Major::Two && content.is_some()) {
        return Vec::new();
    }
    let names = names(major, env);
    let in_folder = |folder: &Path| {
        // On Windows one that leads out counts unseen (`leads`).
        let name = own_file(folder, &names, &|link| cfg!(windows) || link.is_file());
        name.map(|name| folder.join(name))
    };
    let mut files: Vec<PathBuf> = in_folder(repo).into_iter().collect();
    // Opencode 2 reads those of the folders above as well, as far up as the home folder. It
    // compares the folders' real paths.
    let real = |path: &Path| std::fs::canonicalize(path).ok();
    let under_home = home.filter(|_| major == Major::Two).and_then(real);
    if let Some((home, repo)) = under_home.and_then(|home| Some((home, real(repo)?))) {
        let above = repo.ancestors().skip(1);
        let above = above.take_while(|folder| folder.starts_with(&home));
        files.extend(above.filter_map(|folder| in_folder(dunce::simplified(folder))));
    }
    let lists = settings.iter().filter_map(|files| {
        let mut latest_first = files.iter().rev();
        latest_first.find_map(|file| match read(file) {
            ConfigRead::Bytes(bytes) => listed(&String::from_utf8_lossy(&bytes), env),
            _ => None,
        })
    });
    // Where a file's folder isn't there, opencode 2 takes the whole path for a pattern, and a `[`
    // in the repository's own path would lead it to other folders (measured, 2.6.5 and 2.6.7).
    let is_pattern = repo.to_string_lossy().contains(['*', '?', '[', '{']);
    let could_stray = major == Major::Two && is_pattern;
    let has_folder = |path: &String| {
        let folder = Path::new(path).parent().unwrap_or(Path::new(""));
        match leads(repo, folder) {
            Leads::To(folder) => folder.is_dir(),
            // By the user's own words, or by a link of the repository.
            Leads::Outside if cfg!(windows) && !folder.starts_with("..") => false,
            Leads::Outside => repo.join(folder).is_dir(),
            Leads::Nowhere => false,
        }
    };
    let lists = lists.chain(content.and_then(|own| listed(&own, env)));
    let asked = lists.flatten().filter(|path| is_relative(path));
    let asked = asked.filter(|path| !could_stray || has_folder(path));
    files.extend(asked.map(|path| repo.join(path)));
    let text = |file: &PathBuf| file.to_str().map(str::to_string);
    files.iter().filter_map(text).collect()
}

/// Whether the user's environment keeps the settings and files of every project out.
pub(super) fn projects_are_off(major: Major, env: Env) -> bool {
    // Opencode 2 goes by its own name for the switch where that is set at all.
    let newer = env("OPENCODE_CONFIG_PROJECT_DISABLE").filter(|_| major == Major::Two);
    let switch = newer.or_else(|| env("OPENCODE_DISABLE_PROJECT_CONFIG"));
    switch.is_some_and(|set| set == "1" || set.eq_ignore_ascii_case("true"))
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

/// The name of the folder's own file. One that leads out of the folder counts where `outside`
/// says so.
fn own_file(
    folder: &Path,
    names: &[&'static str],
    outside: &dyn Fn(&Path) -> bool,
) -> Option<&'static str> {
    let counts = |name: &&'static str| match leads(folder, Path::new(name)) {
        Leads::To(file) => file.is_file(),
        Leads::Outside => outside(&folder.join(name)),
        Leads::Nowhere => false,
    };
    names.iter().copied().find(counts)
}

/// Where a path in a folder ends up.
#[derive(Debug, PartialEq, Eq)]
enum Leads {
    To(PathBuf),
    Outside,
    Nowhere,
}

/// As many links as Linux follows for one path.
const MOST_LINKS: usize = 40;

/// Where `path` in `folder` ends up, with each link on the way followed by hand. Nothing looks at
/// a place outside `folder`: Windows signs the user in to whatever computer a link names as soon
/// as something does.
fn leads(folder: &Path, path: &Path) -> Leads {
    let parts = |path: &Path| -> Vec<OsString> {
        let parts = path.components().rev();
        parts.map(|part| part.as_os_str().into()).collect()
    };
    let (mut ahead, mut at) = (parts(path), folder.to_path_buf());
    let (mut depth, mut links) = (0, 0);
    while let Some(part) = ahead.pop() {
        match Path::new(&part).components().next() {
            None | Some(Component::CurDir) => {}
            // Nothing leads on through a file.
            Some(Component::ParentDir) if depth > 0 && !at.is_dir() => return Leads::Nowhere,
            Some(Component::ParentDir) if depth > 0 => {
                at.pop();
                depth -= 1;
            }
            Some(Component::Normal(name)) => {
                let next = at.join(name);
                let Ok(there) = next.symlink_metadata() else {
                    return Leads::Nowhere;
                };
                if there.is_symlink() {
                    links += 1;
                    match next.read_link() {
                        Ok(target) if links <= MOST_LINKS => ahead.extend(parts(&target)),
                        _ => return Leads::Nowhere,
                    }
                } else {
                    at = next;
                    depth += 1;
                }
            }
            Some(_) => return Leads::Outside,
        }
    }
    Leads::To(at)
}

/// The user's own settings files in the order they load, in groups: of a group, the last file
/// with a list of `instructions` counts, and the groups' lists add up. Opencode 1 has one such
/// group, its three global files. Opencode 2 reads no `config.json`, takes `OPENCODE_CONFIG_DIR`
/// in place of the global folder, and leaves `~/.opencode` out together with the repository's
/// settings (read in 2.3.2 and 2.6.5).
fn own_settings(
    major: Major,
    config_path: Option<&str>,
    starts_in: &Path,
    env: Env,
    home: Option<&Path>,
) -> Vec<Vec<PathBuf>> {
    let set = |key: &str| env(key).filter(|value| !value.is_empty());
    let global = set("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home.map(|home| home.join(".config")))
        .map(|folder| starts_in.join(folder).join("opencode"));
    if major == Major::One {
        let sources = opencode_config_sources(config_path, starts_in, env, home);
        let mut files: Vec<PathBuf> = sources
            .into_iter()
            .filter_map(|source| match source {
                OpencodeConfigSource::File(file) => Some(file),
                OpencodeConfigSource::Inline(_) => None,
            })
            .collect();
        let first = files.iter().take(3);
        let global = first
            .take_while(|file| file.parent() == global.as_deref())
            .count();
        let rest = files.split_off(global);
        return std::iter::once(files)
            .chain(rest.into_iter().map(|file| vec![file]))
            .collect();
    }
    let pair = |folder: PathBuf| ["opencode.json", "opencode.jsonc"].map(|name| folder.join(name));
    let folder = set("OPENCODE_CONFIG_DIR").map(|folder| starts_in.join(folder));
    let picked = config_path
        .map(str::to_string)
        .or_else(|| set("OPENCODE_CONFIG"));
    let mut files: Vec<PathBuf> = folder.or(global).into_iter().flat_map(pair).collect();
    files.extend(picked.map(|file| starts_in.join(file)));
    files.extend(pair(opencode_managed_dir(env)));
    files.into_iter().map(|file| vec![file]).collect()
}

/// The `instructions` of one settings text. `None` without such a list.
fn listed(text: &str, env: Env) -> Option<Vec<String>> {
    let settings: Value = settings(text, env)?;
    let list = settings.get("instructions")?.as_array()?;
    let paths = list.iter().filter_map(Value::as_str);
    Some(paths.map(str::to_string).collect())
}

/// One settings text as opencode reads it. `None` where it is no JSON.
pub(super) fn settings<T: serde::de::DeserializeOwned>(text: &str, env: Env) -> Option<T> {
    let escaped = |key: &str| {
        let quoted = Value::String(env(key)?).to_string();
        Some(quoted[1..quoted.len() - 1].to_string())
    };
    // Opencode 2 escapes what it puts in where the text is no JSON without that. Opencode 1 ends
    // there, so its answer doesn't matter.
    parse_jsonc(&substitute_env(text, env)).or_else(|| parse_jsonc(&substitute_env(text, &escaped)))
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
            self.told_from(major, home, &self.repo())
        }

        /// The same for an opencode that starts in another folder.
        fn told_from(&self, major: Major, home: Option<&Path>, starts_in: &Path) -> Vec<String> {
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
            let settings = own_settings(major, None, starts_in, &env, home);
            let files = named(major, &settings, &self.repo(), &env, home, &read);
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

    #[test]
    fn someone_who_switched_off_every_projects_files_is_told_of_none() {
        let mut place = Place::new();
        place.write("home/work/repo/AGENTS.md", "x");
        place.write(
            "home/.config/opencode/opencode.json",
            r#"{"instructions":["near.md"]}"#,
        );
        let (old, new) = (
            "OPENCODE_DISABLE_PROJECT_CONFIG",
            "OPENCODE_CONFIG_PROJECT_DISABLE",
        );
        for (set, one, two) in [
            (vec![(old, "1")], 0, 0),
            (vec![(old, "TRUE")], 0, 0),
            (vec![(old, "0")], 2, 2),
            (vec![(new, "1")], 2, 0),
            (vec![(old, "1"), (new, "")], 0, 2),
        ] {
            place
                .env
                .extend(set.iter().map(|(key, value)| (*key, value.to_string())));
            assert_eq!(place.told(Major::One).len(), one, "{set:?}");
            assert_eq!(place.told(Major::Two).len(), two, "{set:?}");
            set.iter().for_each(|(key, _)| drop(place.env.remove(key)));
        }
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
        let other = place.at("HOME");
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
        place.write("home/.config/opencode/opencode.json", "no JSON");
        place.env.insert("TEAM", "team".to_string());
        place.write("home/work/repo/AGENTS.md", "x");
        let listed = [
            "AGENTS.md",
            "CONTRIBUTING.md",
            "docs/*.md",
            "../beside.md",
            "team.md",
        ];
        let want = listed.map(|path| format!("home/work/repo/{path}"));
        for major in BOTH {
            assert_eq!(place.told(major), want, "{major:?}");
        }
        // What the repository's own settings name stays out with them.
        place.write(
            "home/work/repo/opencode.json",
            r#"{"instructions":["theirs.md"]}"#,
        );
        for major in BOTH {
            assert_eq!(place.told(major), want, "{major:?}");
        }
        // An opencode 2 isn't started with settings in the variable the files ride in. Opencode 1
        // is, and its relative paths there mean the repository as well.
        let content = r#"{"instructions":["more.md","/whole.md"]}"#;
        place
            .env
            .insert(crate::opencode2::CONTENT_ENV, content.into());
        assert!(place.told(Major::Two).is_empty());
        let more = ["home/work/repo/more.md".to_string()];
        assert_eq!(place.told(Major::One), [&want[..], &more[..]].concat());
    }

    /// Opencode 1 takes the last of two lists in one text (measured, 1.19.6).
    #[test]
    fn the_files_join_the_settings_that_the_users_variable_holds() {
        let env = |key: &str| (key == "MODEL").then(|| "own/model".to_string());
        let files = ["/repo/{env:X}/AGENTS.md".to_string()];
        let told = |own: &str| added_to(own, &files, &env);
        let file = r"/repo/\u007benv:X}/AGENTS.md";
        for (own, want) in [
            ("{}", format!(r#"{{"instructions":["{file}"]}}"#)),
            (
                // The order of permissions counts, so the user's text stays as it is.
                r#"{ "model": "{env:MODEL}", "permission": { "read": { "b": "deny", "a": "allow" } } } "#,
                format!(
                    r#"{{ "model": "{{env:MODEL}}", "permission": {{ "read": {{ "b": "deny", "a": "allow" }} }} ,"instructions":["{file}"]}}"#
                ),
            ),
            (
                "{\"a\": 1, // one\n}",
                format!("{{\"a\": 1, // one\n\"instructions\":[\"{file}\"]}}"),
            ),
            (
                r#"{"instructions":["near.md"]}"#,
                format!(r#"{{"instructions":["near.md"],"instructions":["near.md","{file}"]}}"#),
            ),
        ] {
            assert_eq!(told(own).as_deref(), Some(want.as_str()), "{own}");
        }
        for own in ["{} // }", "{} /* } */", "{ /* } */ } // {}"] {
            let text = told(own).unwrap();
            let want = serde_json::json!({ "instructions": files });
            assert_eq!(parse_jsonc::<Value>(&text), Some(want), "{text}");
        }
        // One that can't be read stays as it is.
        for own in ["no JSON", "[]", r#"{"instructions":"a.md"}"#] {
            assert_eq!(told(own), None, "{own}");
        }
        let alone = for_opencode_1(None, &files).unwrap();
        assert_eq!(alone, format!(r#"{{"instructions":["{file}"]}}"#));
    }

    #[test]
    fn each_opencode_goes_by_the_settings_files_it_reads() {
        let mut place = Place::new();
        let list = |names: &[&str]| serde_json::json!({ "instructions": names }).to_string();
        let global = "home/.config/opencode/";
        place.write(&format!("{global}config.json"), &list(&["old.md"]));
        place.write("home/.opencode/opencode.json", &list(&["dot.md"]));
        place.write("home/.opencode/team.json", &list(&["team.md"]));
        place.write("picked/opencode.json", &list(&["picked.md"]));
        place.write("managed/opencode.json", &list(&["managed.md"]));
        let told = |place: &Place, major| {
            let files = place.told(major).into_iter();
            let name = |file: String| file.strip_prefix("home/work/repo/").unwrap().to_string();
            files.map(name).collect::<Vec<_>>()
        };
        assert_eq!(told(&place, Major::One), ["old.md", "dot.md", "managed.md"]);
        assert_eq!(told(&place, Major::Two), ["managed.md"]);
        // Opencode 1 goes by the last of its global files with a list, opencode 2 by both.
        place.write(&format!("{global}opencode.json"), &list(&["json.md"]));
        assert_eq!(
            told(&place, Major::One),
            ["json.md", "dot.md", "managed.md"]
        );
        place.write(&format!("{global}opencode.jsonc"), &list(&["jsonc.md"]));
        assert_eq!(
            told(&place, Major::One),
            ["jsonc.md", "dot.md", "managed.md"]
        );
        assert_eq!(
            told(&place, Major::Two),
            ["json.md", "jsonc.md", "managed.md"]
        );
        place.write(&format!("{global}opencode.jsonc"), r#"{"model":"m"}"#);
        assert_eq!(
            told(&place, Major::One),
            ["json.md", "dot.md", "managed.md"]
        );
        // One that the user names counts wherever it lies, also among those it would skip.
        for (file, name) in [
            ("home/.opencode/team.json", "team.md"),
            ("home/.opencode/opencode.json", "dot.md"),
            ("home/.config/opencode/config.json", "old.md"),
        ] {
            let at = place.at(file).display().to_string();
            place.env.insert("OPENCODE_CONFIG", at);
            assert_eq!(told(&place, Major::Two), ["json.md", name, "managed.md"]);
            let one = ["json.md", name, "dot.md", "managed.md"];
            assert_eq!(told(&place, Major::One), one, "{file}");
        }
        place.env.remove("OPENCODE_CONFIG");
        let picked = place.at("picked").display().to_string();
        place.env.insert("OPENCODE_CONFIG_DIR", picked);
        let one = ["json.md", "dot.md", "picked.md", "managed.md"];
        assert_eq!(told(&place, Major::One), one);
        assert_eq!(told(&place, Major::Two), ["picked.md", "managed.md"]);
    }

    #[test]
    fn a_bracket_in_the_repositorys_path_leads_to_no_other_folder() {
        let root = tempfile::tempdir().unwrap();
        let list = ["docs/one.md", "gone/two.md", "docs/**/three.md", "four.md"];
        let text = serde_json::json!({ "instructions": list }).to_string();
        let read = |_: &Path| ConfigRead::Bytes(text.clone().into_bytes());
        for (name, two) in [
            ("client1", &list[..]),
            ("client[12]", &["docs/one.md", "four.md"]),
            ("{a,b}", &["docs/one.md", "four.md"]),
        ] {
            let repo = root.path().join(name);
            std::fs::create_dir_all(repo.join("docs")).unwrap();
            let told = |major| {
                let settings = [vec![PathBuf::from("x")]];
                let files = named(major, &settings, &repo, &|_| None, None, &read);
                let short = |file: String| {
                    let below = Path::new(&file).strip_prefix(&repo).unwrap();
                    below.to_str().unwrap().replace('\\', "/")
                };
                files.into_iter().map(short).collect::<Vec<_>>()
            };
            assert_eq!(told(Major::Two), two, "{name}");
            // Opencode 1 takes the folder of a whole path as it is written.
            assert_eq!(told(Major::One), list, "{name}");
        }
    }

    #[test]
    fn beside_a_bracket_a_linked_folder_counts_where_it_is_one() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("client[12]");
        for folder in ["real/sub", "../outside"] {
            std::fs::create_dir_all(repo.join(folder)).unwrap();
        }
        let links = [("real", "in"), ("../outside", "out"), ("gone", "dead")];
        if !links.iter().all(|(to, name)| link(to, &repo.join(name))) {
            return;
        }
        let list = [
            "in/a.md",
            "in/sub/a.md",
            "out/a.md",
            "dead/a.md",
            "../outside/a.md",
            "../gone/a.md",
        ];
        let text = serde_json::json!({ "instructions": list }).to_string();
        let read = |_: &Path| ConfigRead::Bytes(text.clone().into_bytes());
        let settings = [vec![PathBuf::from("x")]];
        let files = named(Major::Two, &settings, &repo, &|_| None, None, &read);
        // Windows doesn't look where a link leads out.
        let want = list.into_iter().filter(|path| match *path {
            "out/a.md" => cfg!(unix),
            path => !path.contains("dead") && !path.contains("gone"),
        });
        let want: Vec<String> = want
            .map(|path| repo.join(path).to_str().unwrap().to_string())
            .collect();
        assert_eq!(files, want);
    }

    /// A live session's opencode starts in an empty folder of the app's.
    #[test]
    fn a_relative_settings_path_goes_by_the_folder_opencode_starts_in() {
        let mut place = Place::new();
        place.write(
            "home/work/repo/team.json",
            r#"{"instructions":["theirs.md"]}"#,
        );
        place.write("start/own.json", r#"{"instructions":["own.md"]}"#);
        place.write("start/dir/opencode.json", r#"{"instructions":["dir.md"]}"#);
        let (home, start) = (place.at("home"), place.at("start"));
        for (key, value, want) in [
            ("OPENCODE_CONFIG", "team.json", None),
            ("OPENCODE_CONFIG", "own.json", Some("own.md")),
            ("OPENCODE_CONFIG_DIR", "dir", Some("dir.md")),
        ] {
            place.env.insert(key, value.to_string());
            for major in BOTH {
                let told = place.told_from(major, Some(&home), &start);
                let want = want.map(|name| format!("home/work/repo/{name}"));
                assert_eq!(told, Vec::from_iter(want), "{major:?} {key}={value}");
            }
            place.env.remove(key);
        }
        place.env.insert("OPENCODE_CONFIG", "team.json".to_string());
        for major in BOTH {
            assert_eq!(place.told(major), ["home/work/repo/theirs.md"], "{major:?}");
        }
    }

    #[test]
    fn a_value_that_needs_escaping_loses_no_list() {
        let env = |key: &str| (key == "DIR").then(|| r#"C:\dir "x""#.to_string());
        let text = r#"{"username":"{env:DIR}","instructions":["a.md","{env:NONE}b.md"],}"#;
        assert_eq!(listed(text, &env).unwrap(), ["a.md", "b.md"]);
        // One that fits as it is keeps its meaning.
        let env = |_: &str| Some(r#"a.md","b.md"#.to_string());
        let text = r#"{"instructions":["{env:LIST}"]}"#;
        assert_eq!(listed(text, &env).unwrap(), ["a.md", "b.md"]);
        for none in ["{}", "[]", "no JSON", "", r#"{"instructions":"a.md"}"#] {
            assert_eq!(listed(none, &env), None, "{none}");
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
            let told = |reads| on_this_computer(reads, major, None, repo.path(), repo.path());
            assert!(told(false).is_empty());
            assert_eq!(told(true).len(), 1);
        }
        let empty = tempfile::tempdir().unwrap();
        assert!(in_container(true, empty.path().to_str().unwrap()).is_empty());
    }

    /// Makes a link. False on Windows where this account has no right to.
    fn link(target: &str, at: &Path) -> bool {
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(target, at);
        // A target needs backslashes there, as Git writes them.
        #[cfg(windows)]
        let made = {
            use std::os::windows::fs::{symlink_dir, symlink_file};
            let is_folder = at.parent().unwrap().join(target).is_dir();
            let make = if is_folder {
                symlink_dir::<String, &Path>
            } else {
                symlink_file
            };
            make(target.replace('/', "\\"), at)
        };
        let error = made.as_ref().err().and_then(|e| e.raw_os_error());
        let no_right = cfg!(windows) && error == Some(1314);
        assert!(made.is_ok() || no_right, "{made:?}");
        made.is_ok()
    }

    #[test]
    fn a_link_counts_wherever_it_leads_and_in_a_container_where_it_stays_inside() {
        let place = Place::new();
        for file in ["repo/docs/rules.md", "outside.md", "repo/CLAUDE.md"] {
            place.write(&format!("home/work/{file}"), "x");
        }
        let (repo, at) = (place.repo(), place.repo().join("AGENTS.md"));
        let outside = place.at("home/work/outside.md");
        for (to, name) in [
            ("docs", "linked"),
            ("..", "out"),
            ("../outside.md", "chain.md"),
        ] {
            if !link(to, &repo.join(name)) {
                return;
            }
        }
        for (target, there, inside) in [
            ("docs/rules.md", true, true),
            ("./docs/../docs/rules.md", true, true),
            ("../outside.md", true, false),
            ("docs/../../outside.md", true, false),
            (outside.to_str().unwrap(), true, false),
            ("../gone.md", false, false),
            // Each link on the way counts, and one that leads nowhere in the repository is none.
            ("linked/rules.md", true, true),
            ("linked/../docs/rules.md", true, true),
            ("out/outside.md", true, false),
            ("chain.md", true, false),
            ("docs/gone.md", false, false),
            ("CLAUDE.md/../docs/rules.md", false, false),
            ("docs", false, false),
            ("AGENTS.md", false, false),
        ] {
            if !link(target, &at) {
                return;
            }
            let name = |counts| if counts { "AGENTS.md" } else { "CLAUDE.md" };
            // Windows doesn't look whether something is there where a link leads out.
            let unseen = cfg!(windows) && target == "../gone.md";
            let want = format!("home/work/repo/{}", name(there || unseen));
            for major in BOTH {
                assert_eq!(place.told(major), [want.as_str()], "{major:?} {target}");
            }
            let boxed = in_container(true, repo.to_str().unwrap());
            let want = format!("/workspace/{}", name(inside));
            assert_eq!(boxed, [want], "{target}");
            // Windows takes a link to a folder away as a folder.
            let gone = std::fs::remove_file(&at).or_else(|_| std::fs::remove_dir(&at));
            gone.unwrap();
        }
    }
}
