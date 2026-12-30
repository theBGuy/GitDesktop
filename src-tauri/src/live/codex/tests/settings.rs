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
                    (Access::Research | Access::Plan, _) if with_server => {
                        Some((only_servers.clone(), read_only.clone()))
                    }
                    (Access::Research | Access::Plan, _) => {
                        Some((json!("never"), read_only.clone()))
                    }
                    (Access::Edit, Permission::AskAll) => {
                        Some((json!("untrusted"), workspace.clone()))
                    }
                    (Access::Edit, Permission::EditFreely | Permission::Auto) => {
                        Some((json!("on-request"), workspace.clone()))
                    }
                    (Access::Edit, Permission::Full) => {
                        Some((json!("never"), json!({ "type": "dangerFullAccess" })))
                    }
                };
                let case = format!("{access:?} {permission:?} {with_server}");
                let reviewer = match (access, permission) {
                    (Access::Edit, Permission::Auto) => "auto_review",
                    _ => "user",
                };
                match (policy(&settings), expected) {
                    (Ok(got), Some((approval, sandbox))) => {
                        let expected = Policy {
                            approval,
                            reviewer,
                            sandbox,
                        };
                        assert_eq!(got, expected, "{case}");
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

/// Who answers is what the level promises, so whatever Codex says of it is held against that.
#[test]
fn a_reviewer_nobody_asked_for_is_a_contradiction() {
    let sent = |permission| policy(&turn_settings(Access::Edit, permission)).unwrap();
    let (auto, asks, never) = (
        sent(Permission::Auto),
        [sent(Permission::AskAll), sent(Permission::EditFreely)],
        sent(Permission::Full),
    );
    let none = Err(Contradiction::NoReviewer);
    let answers = Err(Contradiction::ReviewerAnswers);
    // At the open, silence is only good enough where the user is asked.
    for (named, at_auto, asked) in [
        (json!("auto_review"), Ok(()), answers),
        (json!("user"), none, Ok(())),
        (json!("guardian_subagent"), none, answers),
        (json!("someone"), none, answers),
        (json!({ "later": 1 }), none, answers),
        (Value::Null, none, Ok(())),
    ] {
        let reply = json!({ "approvalsReviewer": named });
        assert_eq!(auto.check_opened(&reply), at_auto, "{named}");
        for asks in &asks {
            assert_eq!(asks.check_opened(&reply), asked, "{named}");
        }
        assert_eq!(never.check_opened(&reply), Ok(()), "{named}");

        let now =
            |approval: &str| json!({ "approvalPolicy": approval, "approvalsReviewer": named });
        let silent = named.is_null();
        let later = if silent { Ok(()) } else { at_auto };
        for is_ours in [true, false] {
            let strict = now("untrusted");
            assert_eq!(auto.check_settings(&strict, is_ours), later, "{named}");
            for asks in &asks {
                assert_eq!(asks.check_settings(&strict, is_ours), asked, "{named}");
            }
            // Nobody was to be asked.
            let nobody = now("never");
            assert_eq!(never.check_settings(&nobody, is_ours), Ok(()), "{named}");
        }
        for sent in asks.iter().chain([&auto]) {
            assert_eq!(sent.check_settings(&now("never"), false), Ok(()), "{named}");
        }
        // Both are wrong, and the reviewer says more.
        let ours = |sent: &Policy| sent.check_settings(&now("never"), true);
        let or_policy = |reviewer: Result<(), _>| reviewer.and(Err(Contradiction::OtherPolicy));
        assert_eq!(ours(&auto), or_policy(later), "{named}");
        for asks in &asks {
            assert_eq!(ours(asks), or_policy(asked), "{named}");
        }
        let both = json!({ "approvalsReviewer": named, "approvalPolicy": "never" });
        assert_eq!(auto.check_opened(&both), or_policy(at_auto), "{named}");
        assert_eq!(asks[0].check_opened(&both), or_policy(asked), "{named}");
    }
    assert_eq!(auto.check_opened(&json!({})), none);
    for sent in asks.iter().chain([&auto, &never]) {
        assert_eq!(sent.check_settings(&Value::Null, true), Ok(()));
    }
    assert_eq!(auto.check_review(), Ok(()));
    assert_eq!(never.check_review(), Ok(()));
    assert_eq!(asks[0].check_review(), answers);
    assert_eq!(asks[1].check_review(), answers);
}

#[test]
fn an_approval_policy_nobody_sent_is_a_contradiction() {
    let other = Err(Contradiction::OtherPolicy);
    let reads = Err(Contradiction::ReadsOnly);
    let (strict, middle, loose) = ("untrusted", "on-request", "never");
    let mut tools = turn_settings(Access::Plan, Permission::AskAll);
    tools.mcp = vec![server("linear", "hush-hush")];
    let edit = |permission| turn_settings(Access::Edit, permission);
    // What was sent; what each check says to a report of the three, from the strictest on. A
    // thread that opened stricter takes no turn either.
    let reading = |access| turn_settings(access, Permission::AskAll);
    for (settings, opened, later) in [
        (
            edit(Permission::AskAll),
            [Ok(()), other, other],
            [Ok(()), other, other],
        ),
        (
            edit(Permission::EditFreely),
            [other, Ok(()), other],
            [Ok(()), Ok(()), other],
        ),
        (
            edit(Permission::Auto),
            [other, Ok(()), other],
            [Ok(()), Ok(()), other],
        ),
        (edit(Permission::Full), [other, other, Ok(())], [Ok(()); 3]),
        // These refuse what the first two would let Codex ask.
        (
            reading(Access::Plan),
            [reads, reads, Ok(())],
            [reads, reads, Ok(())],
        ),
        (
            reading(Access::Research),
            [reads, reads, Ok(())],
            [reads, reads, Ok(())],
        ),
        // The same, sent as a granular policy.
        (tools, [reads; 3], [reads, reads, Ok(())]),
    ] {
        let sent = policy(&settings).unwrap();
        let says = |approval: &Value| json!({ "approvalPolicy": approval, "approvalsReviewer": sent.reviewer });
        for (at, approval) in [strict, middle, loose].into_iter().enumerate() {
            let says = says(&json!(approval));
            let case = format!("{} {approval}", sent.approval);
            assert_eq!(sent.check_opened(&says), opened[at], "{case}");
            assert_eq!(sent.check_settings(&says, true), later[at], "{case}");
            assert_eq!(sent.check_settings(&says, false), Ok(()), "{case}");
        }
        let differs = match settings.access {
            Access::Edit => other,
            _ => reads,
        };
        let is_granular = !sent.approval.is_string();
        let no_flag = json!({ "granular": {} });
        for silent in [Value::Null, no_flag.clone(), json!(1), json!({ "x": 1 })] {
            let case = format!("{} {silent}", sent.approval);
            let opened = match is_granular && silent == no_flag {
                true => differs,
                false => Ok(()),
            };
            assert_eq!(sent.check_opened(&says(&silent)), opened, "{case}");
            assert_eq!(sent.check_settings(&says(&silent), true), Ok(()), "{case}");
        }
        let unknown = says(&json!("someday"));
        assert_eq!(sent.check_settings(&unknown, true), Ok(()));
        assert_eq!(sent.check_opened(&unknown), differs);

        // The flags; whether they are those of a session that only asks about its servers, and
        // whether one is on that isn't on there.
        for (flags, is_same, asks_more) in [
            (all_flags(false, true), true, false),
            (json!({ "mcp_elicitations": true }), true, false),
            (
                json!({ "mcp_elicitations": true, "someday": false }),
                true,
                false,
            ),
            (
                json!({ "mcp_elicitations": true, "someday": true }),
                false,
                true,
            ),
            (all_flags(true, true), false, true),
            (all_flags(true, false), false, true),
            (all_flags(false, false), false, false),
        ] {
            let now = says(&json!({ "granular": flags }));
            let case = format!("{} {flags}", sent.approval);
            let agrees = is_granular && is_same;
            let opened = if agrees { Ok(()) } else { differs };
            assert_eq!(sent.check_opened(&now), opened, "{case}");
            let any_on = flags.as_object().unwrap().values().any(|on| *on == true);
            let is_looser = match settings.access {
                Access::Edit => sent.approval == strict,
                _ if is_granular => asks_more,
                _ => any_on,
            };
            let later = if is_looser { differs } else { Ok(()) };
            assert_eq!(sent.check_settings(&now, true), later, "{case}");
            assert_eq!(sent.check_settings(&now, false), Ok(()), "{case}");
        }
    }
}

/// The flags of Codex 0.177.4.
fn all_flags(sandbox: bool, servers: bool) -> Value {
    json!({
        "sandbox_approval": sandbox, "rules": false, "skill_approval": false,
        "request_permissions": false, "mcp_elicitations": servers,
    })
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
    assert_eq!(live.permissions, PERMISSIONS[..4]);
    assert!(!live.stop_item && !live.goal);
    let features: Vec<&str> = live
        .notes
        .iter()
        .map(|note| note.feature.as_str())
        .collect();
    assert!(features.starts_with(&["stopItem"]), "{features:?}");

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
        let notes = live(Access::Edit, rewind, windows, bypasses).notes;
        notes.into_iter().map(|note| note.feature).skip(1).collect()
    };
    let outside = "Codex can read files outside this repository.";
    let offline = "Commands are told to stay offline. On Windows, some programs, such as Node, can still connect.";
    let slow = "On Windows, the first command in a large folder can take a minute, while Codex sets up its sandbox.";
    let background = "If you lower the permission, go into or out of Auto, or leave Edit, commands Codex left running in the background stop when your next turn starts.";
    // Each under a name of its own that the page looks for, and under no level.
    let on_windows = [
        ("offline", offline),
        ("firstCommand", slow),
        ("background", background),
        ("research", outside),
        ("plan", outside),
    ];
    for (windows, expected) in [(true, &on_windows[..]), (false, &on_windows[2..])] {
        // The page leaves out what isn't so where a session only reads.
        for access in [Access::Research, Access::Plan, Access::Edit] {
            let notes = live(access, true, windows, none).notes;
            let said = notes[1..].iter();
            let said: Vec<_> = said
                .map(|n| (n.feature.as_str(), n.text.as_str()))
                .collect();
            assert_eq!(said, expected, "{access:?} {windows}");
        }
    }
    assert_eq!(
        features(false, false, none),
        ["rewind", "background", "research", "plan"]
    );
    assert!(!live(Access::Edit, false, false, none).rewind);
}

/// Only for what the session does. Hooks are off where it only reads, and full access promises
/// nothing.
#[test]
fn what_can_run_a_command_unasked_is_said_at_each_level() {
    let levels = ["askAll", "editFreely", "auto"];
    for (rules, hooks, reading, editing) in [
        (true, false, Some("rules"), Some("rules")),
        (false, true, None, Some("hooks")),
        (true, true, Some("rules"), Some("rules or hooks")),
    ] {
        let reads =
            |what: &str| format!("Commands that Codex {what} allow can run outside the sandbox.");
        let edits = |what: &str| {
            format!("Codex doesn't ask about commands that its {what} allow, and those can run outside the sandbox.")
        };
        for (access, features, text) in [
            (Access::Edit, &levels[..], editing.map(edits)),
            (Access::Research, &["research"], reading.map(reads)),
            (Access::Plan, &["plan"], reading.map(reads)),
        ] {
            let of = |text: String| {
                features
                    .iter()
                    .map(move |one| (one.to_string(), text.clone()))
            };
            let expected: Vec<_> = text.into_iter().flat_map(of).collect();
            let notes = live(access, true, false, Bypasses { rules, hooks }).notes;
            let said = notes.into_iter().skip(4).map(|n| (n.feature, n.text));
            assert_eq!(said.collect::<Vec<_>>(), expected, "{access:?}");
        }
    }
}

/// Nobody picks a permission there, so no sentence may ask for another one.
#[test]
fn a_session_that_only_reads_has_a_contradiction_of_its_own() {
    let reads = Err(Contradiction::ReadsOnly);
    for access in [Access::Plan, Access::Research] {
        let mut tools = turn_settings(access, Permission::Full);
        tools.mcp = vec![server("linear", "hush-hush")];
        let sent = policy(&tools).unwrap();
        let named = json!({ "approvalsReviewer": "auto_review" });
        assert_eq!(sent.check_opened(&named), reads);
        for is_ours in [true, false] {
            assert_eq!(sent.check_settings(&named, is_ours), reads);
        }
        assert_eq!(sent.check_review(), reads);
    }
    assert!(!Contradiction::ReadsOnly.sentence().contains("ick another"));
}

#[test]
fn which_policy_is_stricter() {
    let edit = |permission| policy(&turn_settings(Access::Edit, permission)).unwrap();
    // From the strictest on; Auto differs only in who answers.
    let levels = [
        (0, edit(Permission::AskAll)),
        (1, edit(Permission::EditFreely)),
        (1, edit(Permission::Auto)),
        (2, edit(Permission::Full)),
    ];
    for (now, next) in &levels {
        for (before, last) in &levels {
            assert_eq!(next.is_stricter_than(last), now < before, "{now} {before}");
        }
    }
    let full = edit(Permission::Full);
    let sandboxed = Policy {
        sandbox: edit(Permission::AskAll).sandbox,
        ..full.clone()
    };
    assert!(sandboxed.is_stricter_than(&full));
    assert!(!full.is_stricter_than(&sandboxed));
    // A form this can't place counts as stricter, unless nothing changed.
    let unknown = Policy {
        approval: json!("someday"),
        ..full.clone()
    };
    assert!(unknown.is_stricter_than(&full));
    assert!(!unknown.is_stricter_than(&unknown));
}
