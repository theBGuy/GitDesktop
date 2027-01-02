//! What the user's opencode settings in the folders above a repository forbid, `~/.opencode` among
//! them. Opencode 2 finds those on its way up from the repository, so a session that only reads,
//! which leaves the repository's settings out (`opencode2::project_disable_env`), starts without
//! them, a ban on reading a file included. Opencode 1 reads none of them but `~/.opencode`, which
//! that switch leaves in.
//!
//! GitDesktop reads the files itself: an opencode asked without the switch also starts the plugins
//! and tool servers that lie there (measured, 2.6.5 and 2.6.7). A folder above isn't always the
//! user's, so each file can only forbid: what it allows counts against its own bans alone. Left
//! out: rules in an agent's own Markdown file there, and a rule that a `{file:}` is part of.

use std::collections::HashMap;
use std::path::Path;

use serde::de::IgnoredAny;
use serde_json::Value;

use super::instructions::{projects_are_off, settings, with_child_env, Major};
use super::{js_set, node_path_join, opencode_home, read_config_file, ConfigRead, ConfigValue};
use crate::error::{AppError, AppResult};
use crate::opencode2::{Effect, Rule};

type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// More rules than this in all would fill the lock, and hold up a live session.
const MOST_RULES: usize = 1_000;

/// The rules of each settings file, as opencode 2 takes them over.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Above(Vec<Settings>);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Settings {
    everyone: Vec<Rule>,
    /// A file can name an agent more than once. Opencode takes the last form that it finds valid,
    /// so each of them counts here.
    agents: Vec<(String, Vec<Rule>)>,
}

impl Settings {
    fn size(&self) -> usize {
        let agents = self.agents.iter().map(|(_, rules)| rules.len());
        self.everyone.len() + agents.sum::<usize>()
    }

    /// Every list that counts for `agent`, from its first ban on.
    fn lists<'a>(&'a self, agent: &'a str) -> impl Iterator<Item = Vec<Rule>> + 'a {
        let own = self.agents.iter().filter(move |(name, _)| name == agent);
        let own: Vec<&[Rule]> = own.map(|(_, rules)| rules.as_slice()).collect();
        let own = if own.is_empty() { vec![&[][..]] } else { own };
        own.into_iter().map(move |own| {
            let all = self.everyone.iter().chain(own);
            let from = all.skip_while(|rule| rule.effect == Effect::Allow);
            from.cloned().collect()
        })
    }
}

impl Above {
    /// What is forbidden to any of `agents`, as lists that count side by side. Those that lift
    /// nothing of their own are gathered in the first one, because a live session works out every
    /// pair of rules, list after list.
    pub(crate) fn for_agents<'a>(
        &self,
        agents: impl IntoIterator<Item = &'a str>,
    ) -> Vec<Vec<Rule>> {
        let (mut asks, mut bans, mut lists) = (Vec::new(), Vec::new(), Vec::new());
        for agent in agents {
            for list in self.0.iter().flat_map(|file| file.lists(agent)) {
                let strength = |rule: &Rule| match rule.effect {
                    Effect::Allow => 0,
                    Effect::Ask => 1,
                    Effect::Deny => 2,
                };
                if !list.is_sorted_by_key(strength) {
                    if !lists.contains(&list) {
                        lists.push(list);
                    }
                    continue;
                }
                for rule in list {
                    let same = if rule.effect == Effect::Ask {
                        &mut asks
                    } else {
                        &mut bans
                    };
                    if !same.contains(&rule) {
                        same.push(rule);
                    }
                }
            }
        }
        asks.append(&mut bans);
        if !asks.is_empty() {
            lists.insert(0, asks);
        }
        lists
    }
}

#[cfg(test)]
impl Above {
    /// Of one file with `text`.
    pub(crate) fn of_text(text: &str) -> Self {
        Self(vec![rules_in(text, &|_| None, None).expect("settings")])
    }
}

/// For a session in `repo` on this computer: nothing when it edits, since its opencode finds them
/// itself, and where the user keeps the settings of every project out.
pub(crate) fn of_repository(reads: bool, repo: &Path) -> AppResult<Above> {
    // No test looks at the developer's environment or folders.
    if cfg!(test) {
        return Ok(Above::default());
    }
    with_child_env(None, |env| {
        let home = opencode_home(env, cfg!(windows), &std::env::home_dir);
        read_above(reads, repo, env, home.as_deref(), &read_config_file)
    })
}

fn read_above(
    reads: bool,
    repo: &Path,
    env: Env,
    home: Option<&Path>,
    read: &dyn Fn(&Path) -> ConfigRead,
) -> AppResult<Above> {
    if !reads || projects_are_off(Major::Two, env) {
        return Ok(Above::default());
    }
    // A program's own folder is its real path, except on Windows, where it is the one it got.
    let real = (!cfg!(windows)).then(|| std::fs::canonicalize(repo).ok());
    let repo = real.flatten().unwrap_or_else(|| repo.to_path_buf());
    let mut found = Vec::new();
    for folder in repo.ancestors().skip(1) {
        let places = [folder.to_path_buf(), folder.join(".opencode")];
        // The repository itself can be a folder named `.opencode`.
        for place in places.iter().filter(|place| **place != repo) {
            for name in ["opencode.json", "opencode.jsonc"] {
                let file = place.join(name);
                let text = match read(&file) {
                    ConfigRead::Missing => continue,
                    ConfigRead::TooLarge | ConfigRead::Failed => return Err(unread(&file)),
                    ConfigRead::Bytes(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                };
                match rules_in(&text, env, home) {
                    Some(rules) => found.push(rules),
                    // JSON, but too deep or with a number too large to be read here.
                    None if settings::<IgnoredAny>(&text, env).is_some() => {
                        return Err(unread(&file))
                    }
                    // Opencode skips one that is no JSON as well (measured, 2.6.5 and 2.6.7).
                    None => {}
                }
                if found.iter().map(Settings::size).sum::<usize>() > MOST_RULES {
                    return Err(unread(&file));
                }
            }
        }
    }
    Ok(Above(found))
}

fn unread(file: &Path) -> AppError {
    AppError::Command(format!(
        "GitDesktop can't read the permissions in {}, so it didn't start opencode.",
        file.display()
    ))
}

type Entries = Vec<(String, ConfigValue)>;

/// The rules in one file's text, in the order opencode 2 puts them (2.6.5, `normalize.ts` and
/// `config/plugin/agent.ts`). `None` where it can't be read.
fn rules_in(text: &str, env: Env, home: Option<&Path>) -> Option<Settings> {
    // Opencode 1's forms hang on the order of their keys, which a `Value` sorts. Opencode 2's are
    // lists.
    let newer_forms: Value = settings(text, env)?;
    let ConfigValue::Object(older_forms) = settings(text, env)? else {
        return Some(Settings::default());
    };
    let mut everyone = Vec::new();
    let mut agents: Vec<(String, Vec<Rule>)> = Vec::new();
    let of = |key: &str| older_forms.iter().find(|(name, _)| name == key);
    let object = |key: &str| match of(key) {
        Some((_, ConfigValue::Object(entries))) => entries.as_slice(),
        _ => &[],
    };
    for (tool, _) in object("tools") {
        let on = newer_forms["tools"][tool].as_bool();
        everyone.extend(on.map(|on| rule(tool, "*", switched(on))));
    }
    everyone.extend(older(of("permission").map(|(_, value)| value)));
    everyone.extend(newer(&newer_forms["permissions"]));
    for key in ["agent", "mode", "agents"] {
        for (agent, its) in object(key) {
            let ConfigValue::Object(its) = its else {
                continue;
            };
            let of = |key: &str| its.iter().find(|(name, _)| name == key).map(|(_, it)| it);
            let rules = match key {
                "agents" => newer(&newer_forms[key][agent]["permissions"]),
                _ => {
                    let tools = match of("tools") {
                        Some(ConfigValue::Object(tools)) => tools.as_slice(),
                        _ => &[],
                    };
                    let on = |tool: &str| newer_forms[key][agent]["tools"][tool].as_bool();
                    let tools = tools.iter().map(|(tool, _)| tool.as_str());
                    let tools = tools.filter_map(|tool| Some((tool, on(tool)?)));
                    of_older_agent(tools, of("permission"))
                }
            };
            agents.push((agent.clone(), rules));
        }
    }
    let lists = agents.iter_mut().map(|(_, rules)| rules);
    for rule in lists.chain([&mut everyone]).flatten() {
        if ["read", "edit", "external_directory"].contains(&rule.action.as_str()) {
            rule.resource = at_home(&rule.resource, home);
        }
    }
    Some(Settings { everyone, agents })
}

fn rule(action: &str, resource: &str, effect: Effect) -> Rule {
    // The names of opencode 1's tools.
    let action = match action {
        "write" | "patch" | "apply_patch" => "edit",
        "task" => "subagent",
        "bash" => "shell",
        other => other,
    };
    Rule {
        action: action.into(),
        resource: resource.into(),
        effect,
    }
}

/// What a `tools` entry says.
fn switched(on: bool) -> Effect {
    if on {
        Effect::Allow
    } else {
        Effect::Deny
    }
}

fn effect(value: &ConfigValue) -> Option<Effect> {
    match value {
        ConfigValue::String(name) => Effect::parse(name),
        _ => None,
    }
}

/// A `permission`, as opencode 1 writes it.
fn older(permission: Option<&ConfigValue>) -> Vec<Rule> {
    match permission {
        Some(ConfigValue::Object(actions)) => {
            let rules = actions.iter().flat_map(|(action, value)| match value {
                ConfigValue::Object(resources) => resources
                    .iter()
                    .filter_map(|(resource, value)| Some(rule(action, resource, effect(value)?)))
                    .collect(),
                value => Vec::from_iter(effect(value).map(|effect| rule(action, "*", effect))),
            });
            rules.collect()
        }
        Some(value) => Vec::from_iter(effect(value).map(|effect| rule("*", "*", effect))),
        None => Vec::new(),
    }
}

/// The same for one agent, whose `permission` takes the place of a `tools` entry of that name.
fn of_older_agent<'a>(
    tools: impl Iterator<Item = (&'a str, bool)>,
    permission: Option<&ConfigValue>,
) -> Vec<Rule> {
    let (mut entries, mut at) = (Entries::new(), HashMap::new());
    for (tool, on) in tools {
        let name = match tool {
            "write" | "patch" => "edit",
            other => other,
        };
        let effect = ConfigValue::String(switched(on).as_str().into());
        js_set(&mut entries, &mut at, name.into(), effect);
    }
    let all = |effect: &ConfigValue| vec![("*".to_string(), effect.clone())];
    let permission = match permission {
        Some(ConfigValue::Object(actions)) => actions.clone(),
        Some(effect @ ConfigValue::String(_)) => all(effect),
        _ => Vec::new(),
    };
    for (action, value) in permission {
        js_set(&mut entries, &mut at, action, value);
    }
    older(Some(&ConfigValue::Object(entries)))
}

/// A list of `permissions`, as opencode 2 writes it.
fn newer(permissions: &Value) -> Vec<Rule> {
    let rules = permissions.as_array().into_iter().flatten();
    let rules = rules.filter_map(|entry| {
        Some(Rule {
            action: entry["action"].as_str()?.into(),
            resource: entry["resource"].as_str()?.into(),
            effect: Effect::parse(entry["effect"].as_str()?)?,
        })
    });
    rules.collect()
}

fn at_home(resource: &str, home: Option<&Path>) -> String {
    let below = ["~", "$HOME"].iter().find_map(|name| {
        let rest = resource.strip_prefix(name)?;
        let below = rest.strip_prefix('/');
        // Opencode knows `$HOME\` and no `~\`.
        let below = below.or_else(|| rest.strip_prefix('\\').filter(|_| *name == "$HOME"));
        below.or_else(|| rest.is_empty().then_some(""))
    });
    match below.zip(home) {
        Some(("", home)) => home.to_string_lossy().into_owned(),
        Some((below, at)) => {
            let home = at.to_string_lossy();
            // Opencode goes by how the home folder is written, not by the system.
            let joined = node_path_join(&[&home, below], !home.starts_with('/'));
            joined.unwrap_or_else(|| at.join(below).to_string_lossy().into_owned())
        }
        None => resource.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deny(action: &str, resource: &str) -> Rule {
        rule(action, resource, Effect::Deny)
    }

    fn allow(action: &str, resource: &str) -> Rule {
        rule(action, resource, Effect::Allow)
    }

    /// Every form of rule that opencode 2 takes over, and nothing else.
    #[test]
    fn a_settings_file_gives_the_rules_that_opencode_makes_of_it() {
        let rules = |text: &str| {
            let home = Some(Path::new("/home/me"));
            rules_in(text, &|_| None, home).expect(text)
        };
        for (text, want) in [
            (r#"{"permission":"deny"}"#, vec![deny("*", "*")]),
            (
                r#"{"permission":{"bash":"deny","read":{"z.txt":"ask","a.txt":"allow"}}}"#,
                vec![
                    deny("shell", "*"),
                    rule("read", "z.txt", Effect::Ask),
                    allow("read", "a.txt"),
                ],
            ),
            (
                r#"{"permissions":[{"action":"read","resource":"b.txt","effect":"deny"}],
                  "permission":{"task":"deny"},"tools":{"write":false,"grep":true}}"#,
                vec![
                    deny("edit", "*"),
                    allow("grep", "*"),
                    deny("subagent", "*"),
                    deny("read", "b.txt"),
                ],
            ),
            // What opencode can't make out it leaves out, too.
            (
                r#"{"permission":{"read":"never","grep":["deny"],"glob":{"x":1}},
                  "tools":{"read":"no","grep":0,"glob":null,"edit":1,"shell":[]},
                  "permissions":[7,{"action":"read","effect":"deny"},{"action":"read","resource":"x"}]}"#,
                vec![],
            ),
            (
                r#"{"permission":7,"permissions":{"read":"deny"},"tools":[]}"#,
                vec![],
            ),
            (r#"{"model":"own/model"}"#, vec![]),
            ("[]", vec![]),
        ] {
            let found = rules(text);
            assert_eq!(found.everyone, want, "{text}");
            assert!(found.agents.is_empty(), "{text}");
        }
        let found = rules(
            r#"{"agent":{"plan":{"tools":{"read":false,"write":false,"glob":false,"webfetch":1},
                "permission":{"read":{"o.txt":"deny"},"edit":"allow"}}},
              "permission":{"grep":"deny"},
              "agents":{"build":{"permissions":[{"action":"read","resource":"n.txt","effect":"deny"}]},"x":7}}"#,
        );
        let above = Above(vec![found]);
        let plan = vec![
            deny("grep", "*"),
            deny("read", "o.txt"),
            allow("edit", "*"),
            deny("glob", "*"),
        ];
        assert_eq!(above.for_agents(["plan"]), std::slice::from_ref(&plan));
        let build = vec![deny("grep", "*"), deny("read", "n.txt")];
        assert_eq!(above.for_agents(["build"]), std::slice::from_ref(&build));
        assert_eq!(above.for_agents(["x"]), [vec![deny("grep", "*")]]);
        // Two agents that have to agree: one list for what lifts nothing, and no list twice.
        assert_eq!(above.for_agents(["build", "plan", "plan"]), [build, plan]);
        // Of an agent that a file names more than once, no form can lift another's ban.
        let found = rules(
            r#"{"agent":{"plan":{"permission":{"read":"deny"}}},"mode":{"plan":{"tools":{"read":true,"edit":false}}},
              "agents":{"plan":{"steps":0,"permissions":[{"action":"glob","resource":"*","effect":"ask"}]}}}"#,
        );
        assert_eq!(
            Above(vec![found]).for_agents(["plan"]),
            [vec![
                rule("glob", "*", Effect::Ask),
                deny("read", "*"),
                deny("edit", "*")
            ]]
        );
        // An ask behind a ban lifts it, so that list stays one of its own.
        let text = r#"{"permission":{"read":{"*":"deny","public/*":"ask"}}}"#;
        let asks = vec![deny("read", "*"), rule("read", "public/*", Effect::Ask)];
        assert_eq!(Above(vec![rules(text)]).for_agents(["plan"]), [asks]);
    }

    #[test]
    fn a_path_at_home_is_written_out_where_opencode_does_it() {
        let home = Path::new("/home/me");
        for (resource, want) in [
            ("~", "/home/me"),
            ("$HOME", "/home/me"),
            ("~/x/**", "/home/me/x/**"),
            ("$HOME/x/**", "/home/me/x/**"),
            (r"$HOME\x/**", "/home/me/x/**"),
            ("~/work/../x/**", "/home/me/x/**"),
            (r"~\x", r"~\x"),
            ("~x", "~x"),
            ("a/~/b", "a/~/b"),
        ] {
            assert_eq!(at_home(resource, Some(home)), want, "{resource}");
        }
        assert_eq!(at_home("~/x", None), "~/x");
        let on_windows = Some(Path::new(r"C:\Users\me"));
        assert_eq!(at_home("~/y/../x/**", on_windows), r"C:\Users\me\x\**");
        let text = r#"{"permission":{"read":{"~":"deny"},"bash":{"~":"deny"}}}"#;
        let found = rules_in(text, &|_| None, Some(home)).unwrap();
        assert_eq!(
            found.everyone,
            [deny("read", "/home/me"), deny("shell", "~")]
        );
    }

    #[test]
    fn the_folders_above_the_repository_are_read_and_no_other() {
        let root = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(root.path()).unwrap();
        let repo = root.join("home/work/repo");
        let ban = |name: &str| format!(r#"{{"permission":{{"read":{{"{name}":"deny"}}}}}}"#);
        let put = |file: &str, text: &str| {
            let at = root.join(file);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, text).unwrap();
        };
        for (file, name) in [
            ("opencode.json", "over home"),
            ("home/opencode.jsonc", "home"),
            ("home/.opencode/opencode.json", "dot"),
            ("home/work/opencode.json", "work"),
            ("home/work/.opencode/opencode.jsonc", "work dot"),
            ("home/work/repo/opencode.json", "own"),
            ("home/work/repo/.opencode/opencode.json", "own dot"),
            ("home/work/other/opencode.json", "beside"),
            ("home/.config/opencode/opencode.json", "global"),
        ] {
            put(file, &ban(name));
        }
        // Nothing outside this test's own folder counts.
        let read = |path: &Path| match path.starts_with(&root) {
            true => read_config_file(path),
            false => ConfigRead::Missing,
        };
        let above = |env: Env| read_above(true, &repo, env, None, &read);
        let names = |found: AppResult<Above>| {
            let lists = found.unwrap().for_agents(["plan"]).into_iter();
            lists
                .flatten()
                .map(|rule| rule.resource)
                .collect::<Vec<_>>()
        };
        let all = ["work", "work dot", "home", "dot", "over home"];
        assert_eq!(names(above(&|_| None)), all);
        // The opencode of a session that edits finds them by itself.
        assert!(names(read_above(false, &repo, &|_| None, None, &read)).is_empty());
        // Someone who keeps the settings of every project out has none above either.
        for key in [
            "OPENCODE_DISABLE_PROJECT_CONFIG",
            "OPENCODE_CONFIG_PROJECT_DISABLE",
        ] {
            let off = |name: &str| (name == key).then(|| "1".to_string());
            assert!(names(above(&off)).is_empty(), "{key}");
        }
        // Opencode skips a file that is no JSON, and one that only allows changes nothing.
        put("home/work/opencode.json", "{ not JSON");
        put("home/opencode.jsonc", r#"{"permission":"allow"}"#);
        assert_eq!(names(above(&|_| None)), ["work dot", "dot", "over home"]);
        let with = r#"{"permission":{"read":{"{env:NAME}":"deny"}},"username":"{env:DIR}"}"#;
        put("home/work/opencode.json", with);
        let env = |key: &str| match key {
            "NAME" => Some("named".to_string()),
            "DIR" => Some(r"C:\dir".to_string()),
            _ => None,
        };
        assert_eq!(
            names(above(&env)),
            ["named", "work dot", "dot", "over home"]
        );
        // Opencode puts a file's text in as a string, which makes this no JSON either.
        put(
            "home/work/opencode.json",
            r#"{"permission":{file:bans.json}}"#,
        );
        assert_eq!(names(above(&env)), ["work dot", "dot", "over home"]);
        // One that can't be read here could hold a ban, so it ends the start by name.
        let deep = format!(
            r#"{{"permission":{{"read":"deny"}},"x":{}{}}}"#,
            "[".repeat(200),
            "]".repeat(200)
        );
        // In two files, each with half of what is too much.
        let bans = (0..=MOST_RULES / 2).map(|n| format!(r#""{n}":"deny""#));
        let many = format!(
            r#"{{"permission":{{"read":{{{}}}}}}}"#,
            bans.collect::<Vec<_>>().join(",")
        );
        for content in ["large", "failed", &deep, &many] {
            let large = |path: &Path| match path.ends_with("home/opencode.jsonc") {
                true => match content {
                    "large" => ConfigRead::TooLarge,
                    "failed" => ConfigRead::Failed,
                    text => ConfigRead::Bytes(text.into()),
                },
                _ if path.ends_with("work/opencode.json") => {
                    ConfigRead::Bytes(many.clone().into_bytes())
                }
                _ => ConfigRead::Missing,
            };
            let error = read_above(true, &repo, &|_| None, None, &large).unwrap_err();
            assert!(error.to_string().contains("opencode.jsonc"), "{error}");
        }
        // A repository that is itself such a folder has its own settings out of it too.
        let own = root.join("home/.opencode");
        let inside = read_above(true, &own, &|_| None, None, &read);
        assert_eq!(names(inside), ["over home"]);
    }
}
