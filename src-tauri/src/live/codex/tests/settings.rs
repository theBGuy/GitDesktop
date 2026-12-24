use serde_json::{json, Value};

use super::super::settings::*;
use super::*;
use crate::error::{AgentSessionRefusal, AppError};
use crate::live::contract::{Agent, Interrupt, QuestionSupport};

const ACCESS: [Access; 4] = [
    Access::Research,
    Access::Plan,
    Access::Edit,
    Access::Unknown,
];
const PERMISSIONS: [Permission; 5] = [
    Permission::AskAll,
    Permission::EditFreely,
    Permission::Auto,
    Permission::Full,
    Permission::Unknown,
];

#[test]
fn every_access_and_permission_has_one_policy_or_is_refused() {
    let workspace = json!({
        "type": "workspaceWrite", "writableRoots": [], "networkAccess": false,
        "excludeTmpdirEnvVar": false, "excludeSlashTmp": false,
    });
    let read_only = json!({ "type": "readOnly", "networkAccess": false });
    let only_servers = json!({ "granular": {
        "sandbox_approval": false, "rules": false, "skill_approval": false,
        "request_permissions": false, "mcp_elicitations": true,
    } });
    for access in ACCESS {
        for permission in PERMISSIONS {
            for with_server in [false, true] {
                let mut settings = turn_settings(access, permission);
                if with_server {
                    settings.mcp.push(server("linear", "hush-hush"));
                }
                let expected = match (access, permission) {
                    (Access::Unknown, _) | (_, Permission::Unknown) => None,
                    (Access::Edit, Permission::Auto) => None,
                    (Access::Research | Access::Plan, _) if with_server => {
                        Some((only_servers.clone(), read_only.clone()))
                    }
                    (Access::Research | Access::Plan, _) => {
                        Some((json!("never"), read_only.clone()))
                    }
                    (Access::Edit, Permission::AskAll) => {
                        Some((json!("untrusted"), workspace.clone()))
                    }
                    (Access::Edit, Permission::EditFreely) => {
                        Some((json!("on-request"), workspace.clone()))
                    }
                    (Access::Edit, Permission::Full) => {
                        Some((json!("never"), json!({ "type": "dangerFullAccess" })))
                    }
                };
                let case = format!("{access:?} {permission:?} {with_server}");
                match (policy(&settings), expected) {
                    (Ok(got), Some((approval, sandbox))) => {
                        assert_eq!(got, Policy { approval, sandbox }, "{case}");
                    }
                    (Err(AppError::AgentSession { code, .. }), None) => {
                        assert_eq!(code, AgentSessionRefusal::PermissionNotOffered, "{case}");
                    }
                    (got, _) => panic!("{case}: {got:?}"),
                }
            }
        }
    }
}

#[test]
fn the_users_own_servers_are_off_and_the_picked_ones_on() {
    let configured = ["posts".to_string(), "with.dot".to_string()];
    let picked = [server("linear", "hush-hush"), server("posts", "hush-two")];
    let servers = servers(&picked, &configured).unwrap();
    let config = servers.thread_config(Access::Edit, true, &Kept::default());
    // Unset, a tool that calls itself read-only runs unasked.
    let entry = |token: &str| {
        json!({
            "command": "node", "args": ["server.mjs"], "env": { "TOKEN": token, "PORT": "1" },
            "default_tools_approval_mode": "prompt",
        })
    };
    // A picked server that shares a configured one's name goes under another.
    assert_eq!(
        config,
        json!({
            "features.apps": false,
            "features.plugins": false,
            "web_search": "cached",
            "windows": { "sandbox": "unelevated" },
            "mcp_servers": {
                "posts": { "enabled": false }, "with.dot": { "enabled": false },
                "linear": entry("hush-hush"), "posts-gd": entry("hush-two"),
            },
        })
    );
    assert_eq!(servers.shown("posts-gd"), "posts");
    assert_eq!(servers.picked("posts"), None, "the user's own");
}

/// Hooks load only where the session may edit, and neither plugins nor the user's own web
/// setting ever widens a session.
#[test]
fn what_each_access_switches_off() {
    for (access, web, hooks) in [
        (Access::Research, "live", Some(false)),
        (Access::Plan, "cached", Some(false)),
        (Access::Edit, "cached", None),
    ] {
        let mut expected = json!({
            "features.apps": false, "features.plugins": false, "web_search": web,
            "mcp_servers": {},
        });
        if let Some(hooks) = hooks {
            expected["features.hooks"] = json!(hooks);
        }
        let config = servers(&[], &[])
            .unwrap()
            .thread_config(access, false, &Kept::default());
        assert_eq!(config, expected, "{access:?}");
    }
}

#[test]
fn rules_and_hooks_are_found_by_their_name_where_codex_loads_them() {
    let folder = tempfile::tempdir().unwrap();
    let at = |path: &str| folder.path().join(path);
    let home = at("home");
    std::fs::create_dir_all(&home).unwrap();
    let layer =
        |name: Value, off: Value| json!({ "name": name, "config": {}, "disabledReason": off });
    let project = |path: &str| json!({ "type": "project", "dotCodexFolder": at(path) });
    let reply = json!({ "config": {}, "layers": [
        layer(json!({ "type": "user", "file": at("home/config.toml") }), Value::Null),
        layer(json!({ "type": "system", "file": at("etc/config.toml") }), Value::Null),
        layer(json!({ "type": "sessionFlags" }), Value::Null),
        layer(project("repo/.codex"), Value::Null),
        layer(project("repo/a/.codex"), Value::Null),
        layer(project("untrusted/.codex"), json!("Not a trusted project.")),
    ] });
    let folders = user_config(&reply).folders;
    let found = || {
        let found = Bypasses::find(Some(home.clone()), folders.clone());
        (found.rules, found.hooks)
    };
    let neither = (false, false);
    assert_eq!(found(), neither);
    assert_eq!(Bypasses::find(None, folders.clone()), Bypasses::UNKNOWN);
    let silent = user_config(&json!({ "config": {} })).folders;
    assert_eq!(
        Bypasses::find(Some(home.clone()), silent),
        Bypasses::UNKNOWN
    );
    for (path, counts) in [
        ("home/rules/default.rules", (true, false)),
        ("home/rules/README.md", neither),
        ("home/rules.rules", neither),
        ("etc/rules/x.rules", (true, false)),
        ("repo/a/.codex/rules/x.rules", (true, false)),
        ("repo/.codex/rules/x.rules", (true, false)),
        ("repo/.codex/x.rules", neither),
        ("untrusted/.codex/rules/x.rules", neither),
        ("home/hooks.json", (false, true)),
        ("home/hooks/hooks.json", neither),
        ("repo/a/.codex/hooks.json", (false, true)),
        ("repo/.codex/hooks.json", (false, true)),
        ("repo/hooks.json", neither),
        ("untrusted/.codex/hooks.json", neither),
    ] {
        let file = at(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "").unwrap();
        assert_eq!(found(), counts, "{path}");
        std::fs::remove_file(&file).unwrap();
    }
}

#[test]
fn two_picked_servers_never_share_a_name() {
    let picked = [
        server("a", "hush-1"),
        server("a", "hush-2"),
        server("a", "hush-3"),
    ];
    let config = servers(&picked, &["a-gd".into()]).unwrap().thread_config(
        Access::Edit,
        false,
        &Kept::default(),
    );
    let names: Vec<&String> = config["mcp_servers"].as_object().unwrap().keys().collect();
    assert_eq!(names, ["a", "a-gd", "a-gd2", "a-gd3"]);
}

#[test]
fn a_server_codex_cant_run_is_refused_without_its_values() {
    let mut remote = server("linear", "hush-hush");
    remote.0.transport = "http".into();
    remote.0.url = "https://a.dev".into();
    let mut empty = server("linear", "hush-hush");
    empty.0.command = " ".into();
    for (broken, expected) in [
        (
            remote,
            "Codex sessions support local (stdio) MCP servers only right now; \"linear\" is a remote server.",
        ),
        (empty, "MCP server \"linear\" has no command to run."),
    ] {
        let error = servers(&[broken], &[]).err().unwrap().to_string();
        assert!(error.ends_with(expected), "{error}");
        assert!(!error.contains("hush"), "{error}");
    }
}

#[test]
fn only_what_a_session_needs_is_read_from_the_users_config() {
    let reply = json!({ "config": {
        "mcp_servers": { "b": { "env": { "K": "hush" } }, "a": {} },
        "model": "gpt", "model_reasoning_effort": "low", "other": "hush",
    }, "origins": {} });
    assert_eq!(
        user_config(&reply),
        UserConfig {
            servers: vec!["a".into(), "b".into()],
            model: Some("gpt".into()),
            effort: Some("low".into()),
            hooks: false,
            folders: None,
        }
    );
    // Codex lists every event once one of them has a hook. What it runs isn't kept.
    for (hooks, found) in [
        (json!({ "Stop": [], "PreToolUse": [{ "hooks": [] }] }), true),
        (json!({ "Stop": [], "PreToolUse": [] }), false),
        (json!({ "state": { "k": { "trusted_hash": "h" } } }), false),
        (Value::Null, false),
    ] {
        let config = user_config(&json!({ "config": { "hooks": hooks } }));
        assert_eq!(config.hooks, found, "{hooks}");
    }
    for nothing in [
        Value::Null,
        json!({ "config": { "mcp_servers": null, "model": "" } }),
    ] {
        assert_eq!(user_config(&nothing), UserConfig::default());
    }
}

#[test]
fn efforts_are_spelled_codexs_way() {
    for (level, sent) in [
        ("low", Some("low")),
        ("medium", Some("medium")),
        ("high", Some("high")),
        ("xhigh", Some("high")),
        ("", None),
        ("someday", None),
    ] {
        assert_eq!(effort(level), sent, "{level}");
    }
}

#[test]
fn the_version_decides_whether_a_session_is_live() {
    for (user_agent, version) in [
        (
            "gitdesktop/0.177.4 (Windows 10.0.19045; x86_64) term (gitdesktop; 0)",
            Some("0.177.4"),
        ),
        (
            "gitdesktop/0.178.0-alpha.1 (Linux)",
            Some("0.178.0-alpha.1"),
        ),
        ("gitdesktop (Windows 10.0.19045)", None),
        ("gitdesktop/dev", None),
        ("", None),
    ] {
        assert_eq!(version_in_user_agent(user_agent), version, "{user_agent}");
    }
    for (version, live) in [
        ("0.177.3", false),
        ("0.177.4", true),
        ("0.177.10", true),
        ("0.178.0-alpha.1", true),
        ("1.0.0", true),
        ("0.99.9", false),
        ("1.0", false),
        ("1.0.0.0", false),
        ("", false),
    ] {
        assert_eq!(is_live_version(version), live, "{version}");
    }
}

#[test]
fn a_preview_says_what_a_live_codex_can_do() {
    let preview = |version| super::super::preview(Agent::Codex, version, Access::Edit);
    let live = preview(Some("codex-cli 0.177.4\n"));
    assert!(live.live && live.steer && live.approvals && live.fork && live.rewind);
    assert_eq!(live.interrupt, Interrupt::Clean);
    assert_eq!(live.questions, QuestionSupport::Polling);
    assert!(!live.permissions.contains(&Permission::Auto) && live.permissions.len() == 3);
    assert!(!live.stop_item && !live.goal);
    let features: Vec<&str> = live
        .notes
        .iter()
        .map(|note| note.feature.as_str())
        .collect();
    assert!(features.starts_with(&["auto", "stopItem"]), "{features:?}");

    for (version, text) in [
        (
            Some("codex-cli 0.177.3"),
            "Codex 0.177.3 is too old for live sessions. ",
        ),
        (Some("codex"), "Codex is too old for live sessions. "),
        (None, "Codex is too old for live sessions. "),
    ] {
        let old = preview(version);
        assert!(!old.live && !old.steer && old.permissions.is_empty());
        assert!(old.notes[0].text.starts_with(text), "{:?}", old.notes);
        assert_eq!(old.notes.len(), 1);
    }
}

#[test]
fn what_a_live_codex_cant_do_is_said() {
    let none = Bypasses::default();
    let features = |rewind, windows, bypasses| -> Vec<String> {
        let notes = live(rewind, windows, bypasses).notes;
        notes.into_iter().map(|note| note.feature).skip(2).collect()
    };
    let reading = ["research", "plan"];
    assert_eq!(features(true, false, none), reading);
    let outside = "Codex can read files outside this repository.";
    let notes = live(true, false, none).notes;
    assert!(notes[2..].iter().all(|note| note.text == outside));
    let slow = "On Windows, Codex's first command in a folder can take a minute when the folder holds many files.";
    let notes = live(true, true, none).notes;
    let slow = notes.iter().filter(|note| note.text == slow);
    let slow: Vec<&str> = slow.map(|note| note.feature.as_str()).collect();
    assert_eq!(slow, ["editFreely", "askAll"]);
    assert_eq!(
        features(true, true, none),
        [
            "editFreely",
            "editFreely",
            "askAll",
            "askAll",
            "research",
            "plan"
        ]
    );
    assert_eq!(features(false, false, none), ["rewind", "research", "plan"]);
    assert!(!live(false, false, none).rewind);
}

/// Hooks are off where the session only reads, and full access promises nothing.
#[test]
fn what_can_run_a_command_unasked_is_said_at_each_level() {
    for (rules, hooks, reading, editing) in [
        (true, false, Some("rules"), Some("rules")),
        (false, true, None, Some("hooks")),
        (true, true, Some("rules"), Some("rules and hooks")),
    ] {
        let sentence = |what: &str| {
            format!("Codex {what} can let a command run without asking and outside the sandbox.")
        };
        let mut expected = Vec::new();
        for (feature, what) in [
            ("research", reading),
            ("plan", reading),
            ("askAll", editing),
            ("editFreely", editing),
        ] {
            expected.extend(what.map(|what| (feature.to_string(), sentence(what))));
        }
        let notes = live(true, false, Bypasses { rules, hooks }).notes;
        let said: Vec<_> = notes
            .into_iter()
            .skip(4)
            .map(|n| (n.feature, n.text))
            .collect();
        assert_eq!(said, expected);
    }
}
