//! What each CLI is started with, may do, and says it can do.

use std::path::Path;

use super::super::cli::{
    home_is_safe, model_and_level, rules_file, starts_outside, BYTE_ORDER_MARK,
};
use super::super::options::Options;
use super::super::{input, preview, server_params};
use super::*;
use crate::error::{AgentSessionRefusal, AppError};
use crate::live::driver::Launch;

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
fn every_access_and_permission() {
    let quiet = "--disable-builtin-mcps";
    for (agent, access, permission) in [Agent::Copilot, Agent::Antigravity]
        .iter()
        .flat_map(|a| ACCESS.iter().map(move |b| (a, b)))
        .flat_map(|(a, b)| PERMISSIONS.iter().map(move |c| (*a, *b, *c)))
    {
        let cli = Cli::of(agent).unwrap();
        let policy = cli.policy(&turn_settings(access, permission));
        let what = format!("{agent:?} {access:?} {permission:?}");
        let expected: Option<(&[&str], &str, Option<&str>)> = match (agent, access, permission) {
            (_, Access::Unknown, _) | (_, _, Permission::Unknown) => None,
            (_, Access::Edit, Permission::Auto) => None,
            (Agent::Copilot, Access::Edit, Permission::Full) => {
                Some((&["--acp", quiet], "#agent", Some("on")))
            }
            (Agent::Copilot, Access::Edit, _) => Some((&["--acp", quiet], "#agent", Some("off"))),
            (Agent::Copilot, Access::Research, _) => Some((
                &["--acp", "--deny-tool=write", "--deny-tool=shell"],
                "#agent",
                Some("off"),
            )),
            (Agent::Copilot, ..) => Some((
                &["--acp", quiet, "--deny-tool=write", "--deny-tool=shell"],
                "#agent",
                Some("off"),
            )),
            (_, Access::Edit, Permission::Full) => {
                Some((&["acp", "--dangerously-skip-permissions"], "default", None))
            }
            _ => Some((&["acp"], "default", None)),
        };
        match (policy, expected) {
            (Ok(policy), Some((arguments, mode, allow_all))) => {
                assert_eq!(cli.arguments(&policy), arguments, "{what}");
                assert_eq!((policy.mode, policy.allow_all), (mode, allow_all), "{what}");
            }
            (Err(AppError::AgentSession { code, .. }), None) => {
                assert_eq!(code, AgentSessionRefusal::PermissionNotOffered);
            }
            (policy, _) => panic!("{what}: {policy:?}"),
        }
    }
    for agent in [Agent::Claude, Agent::Codex, Agent::Opencode, Agent::Unknown] {
        assert!(Cli::of(agent).is_err());
    }
}

#[test]
fn which_changes_need_a_new_connection() {
    let base = editing();
    let with = |change: fn(&mut TurnSettings)| {
        let mut next = editing();
        change(&mut next);
        next
    };
    let ask_all = with(|s| s.permission = Permission::AskAll);
    let full = with(|s| s.permission = Permission::Full);
    for agent in [Agent::Copilot, Agent::Antigravity] {
        let cli = Cli::of(agent).unwrap();
        let reopens = |next: &TurnSettings| cli.needs_reopen(&base, next);
        assert!(!reopens(&base));
        assert!(!reopens(&with(|s| s.model = "m".into())));
        assert!(!reopens(&with(|s| s.effort = "low".into())));
        assert!(reopens(&with(|s| s.cwd = "elsewhere".into())));
        assert!(reopens(&with(|s| s.access = Access::Plan)));
        assert!(reopens(&with(|s| s.mcp = vec![server("a")])));
        assert!(reopens(&full));
        assert!(cli.needs_reopen(&full, &base));
        assert_eq!(reopens(&ask_all), agent == Agent::Copilot);
    }
}

#[test]
fn versions() {
    for (agent, version, live) in [
        (Agent::Copilot, Some("1.0.105"), true),
        (Agent::Copilot, Some("GitHub Copilot CLI 1.0.105."), true),
        (Agent::Copilot, Some("1.0.104"), false),
        (Agent::Copilot, Some("1.1.0-beta"), true),
        (Agent::Copilot, Some("new"), false),
        (Agent::Copilot, Some(""), false),
        (Agent::Copilot, None, false),
        (Agent::Antigravity, Some("1.6.1"), true),
        (Agent::Antigravity, Some("1.6.0"), false),
        (Agent::Antigravity, None, false),
        (Agent::Codex, Some("9.9.9"), false),
    ] {
        assert_eq!(
            preview(agent, version, Access::Edit).live,
            live,
            "{agent:?} {version:?}"
        );
    }
}

#[test]
fn both_are_live_at_every_access() {
    for access in [Access::Research, Access::Plan, Access::Edit] {
        assert!(preview(Agent::Copilot, Some("1.0.105"), access).live);
        assert!(preview(Agent::Antigravity, Some("1.6.1"), access).live);
    }
}

/// Copilot asks to "read" the path of a write too, so its rules have to refuse the write.
#[test]
fn copilot_may_neither_write_nor_run_anything_while_it_reads() {
    let copilot = Cli::of(Agent::Copilot).unwrap();
    let flags = |access, permission| {
        let policy = copilot.policy(&turn_settings(access, permission)).unwrap();
        assert_eq!(
            policy.allow_all == Some("on"),
            access == Access::Edit && permission == Permission::Full
        );
        policy.flags
    };
    let denied = ["--deny-tool=write", "--deny-tool=shell"];
    for permission in [Permission::AskAll, Permission::EditFreely, Permission::Full] {
        assert_eq!(flags(Access::Research, permission), denied);
        let plan = flags(Access::Plan, permission);
        assert_eq!(plan, ["--disable-builtin-mcps", denied[0], denied[1]]);
        assert!(!flags(Access::Edit, permission)
            .iter()
            .any(|flag| flag.starts_with("--deny")));
    }
}

#[test]
fn capabilities_and_their_notes() {
    for (agent, version) in [(Agent::Copilot, "1.0.105"), (Agent::Antigravity, "1.6.1")] {
        let can = preview(agent, Some(version), Access::Edit);
        let copilot = agent == Agent::Copilot;
        assert_eq!(
            (can.steer, can.permission_live, can.tasks),
            (!copilot, !copilot, !copilot)
        );
        assert_eq!((can.subagents, can.reasoning), (copilot, !copilot));
        assert!(can.approvals && can.mcp && can.usage && can.move_folder && can.model_live);
        assert!(!(can.stop_item || can.fork || can.rewind || can.goal || can.limits));
        assert!(!(can.decline_feedback || can.access_live));
        let full = [Permission::AskAll, Permission::EditFreely, Permission::Full];
        assert_eq!(can.permissions, full);
        // Whatever is off has a sentence, and none has a gap left in it.
        let noted: Vec<_> = can.notes.iter().map(|note| note.feature.as_str()).collect();
        for feature in [
            "stopItem",
            "fork",
            "rewind",
            "limits",
            "declineFeedback",
            "auto",
        ] {
            assert!(noted.contains(&feature), "{feature}");
        }
        assert!(!noted.contains(&"goal"), "GitDesktop drives goals itself");
        assert_eq!(noted.contains(&"steer"), copilot);
        // Copilot may read only the repository then, and Antigravity everything.
        let texts = |feature: &str| -> Vec<&str> {
            let of = can.notes.iter().filter(|note| note.feature == feature);
            of.map(|note| note.text.as_str()).collect()
        };
        for access in ["research", "plan"] {
            let outside = "Antigravity can read files outside this repository.";
            assert_eq!(texts(access) == [outside], !copilot, "{access}");
        }
        let added = "An MCP server that is added to Copilot's settings or to this repository during the session can start too.";
        assert_eq!(texts("mcp") == [added], copilot);
        // While it only reads, Copilot starts outside the repository.
        for access in [Access::Research, Access::Plan] {
            let can = preview(agent, Some(version), access);
            let mut mcp = can.notes.iter().filter(|note| note.feature == "mcp");
            let added = "An MCP server that is added to Copilot's settings during the session can start too.";
            assert_eq!(
                mcp.next().map(|note| note.text.as_str()),
                copilot.then_some(added)
            );
        }
        // Only Copilot lets a saved approval or a hook answer for the user.
        let unasked =
            "Copilot doesn't ask about what your saved approvals or this repository's hooks allow.";
        for permission in ["askAll", "editFreely"] {
            assert_eq!(noted.contains(&permission), copilot, "{permission}");
            assert_eq!(texts(permission) == [unasked], copilot, "{permission}");
        }
        assert!(!noted.contains(&"full"));
        assert!(can.notes.iter().all(|note| !note.text.contains('{')));
    }
}

/// Antigravity starts what this file names, and doesn't ask about it.
#[test]
fn a_repositorys_own_hooks_are_told_when_there_are_some() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    let below = repo.join("below");
    std::fs::create_dir_all(&below).unwrap();
    std::fs::create_dir(repo.join(".git")).unwrap();
    let hooks = |folder: &Path| {
        std::fs::create_dir_all(folder.join(".agents")).unwrap();
        std::fs::write(folder.join(".agents").join("hooks.json"), "{}").unwrap();
    };
    let told = |agent, access| -> Vec<String> {
        let settings = TurnSettings {
            cwd: below.clone(),
            ..turn_settings(access, Permission::EditFreely)
        };
        let notes = Cli::of(agent).unwrap().own_hooks(&settings);
        let said = "This repository's hooks run without asking.";
        assert!(notes.iter().all(|note| note.text == said), "{notes:?}");
        notes.into_iter().map(|note| note.feature).collect()
    };
    hooks(root.path());
    assert!(
        told(Agent::Antigravity, Access::Edit).is_empty(),
        "above the repository"
    );
    hooks(&repo);
    let levels = ["askAll", "editFreely", "full"];
    assert_eq!(told(Agent::Antigravity, Access::Edit), levels);
    for access in [Access::Research, Access::Plan] {
        assert!(
            told(Agent::Antigravity, access).is_empty(),
            "it starts elsewhere"
        );
    }
    assert!(
        told(Agent::Copilot, Access::Edit).is_empty(),
        "it has its own note"
    );
}

fn launch(home: Option<&Path>) -> Launch {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = home.map(|home| (name.to_string(), home.to_string_lossy().into_owned()));
    Launch {
        program: "agy".into(),
        args: Vec::new(),
        env: home.into_iter().collect(),
        cwd: PathBuf::new(),
        container: None,
    }
}

#[test]
fn antigravitys_home_must_hold_the_permission() {
    let deny = crate::agy::agy_settings_json(crate::agy::AgyAccess::RepoRead);
    let plan = turn_settings(Access::Plan, Permission::EditFreely);
    let full = turn_settings(Access::Edit, Permission::Full);
    let full_plan = turn_settings(Access::Plan, Permission::Full);
    let allow = r#"{"permissions":{"allow":["command(*)"]}}"#;
    let mut allowed_too: Value = serde_json::from_str(&deny).unwrap();
    allowed_too["permissions"]["allow"] = json!(["mcp(*)"]);
    let mut one_short: Value = serde_json::from_str(&deny).unwrap();
    one_short["permissions"]["deny"]
        .as_array_mut()
        .unwrap()
        .pop();
    let (allowed_too, one_short) = (allowed_too.to_string(), one_short.to_string());
    // What the file holds, and whether plan, edit and full may run with it.
    for (rules, reads, edits, at_full) in [
        (None, false, true, true),
        (Some(deny.as_str()), true, true, true),
        (Some(one_short.as_str()), false, true, true),
        (Some(allow), false, false, true),
        (Some(allowed_too.as_str()), false, false, true),
        (Some("{"), false, false, true),
    ] {
        let home = tempfile::tempdir().unwrap();
        if let Some(rules) = rules {
            let file = rules_file(home.path());
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, rules).unwrap();
        }
        let launch = launch(Some(home.path()));
        assert_eq!(home_is_safe(&launch, &plan), reads, "{rules:?}");
        assert_eq!(home_is_safe(&launch, &full_plan), reads, "{rules:?}");
        assert_eq!(home_is_safe(&launch, &editing()), edits, "{rules:?}");
        assert_eq!(home_is_safe(&launch, &full), at_full, "{rules:?}");
    }
    assert!(!home_is_safe(&launch(None), &editing()));
    assert!(!home_is_safe(&launch(None), &full));
    // The user's own home has their saved rules and their hooks.
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let own = PathBuf::from(std::env::var_os(name).unwrap());
    assert!(!home_is_safe(&launch(Some(&own)), &full));
    assert!(!home_is_safe(&launch(Some(&own.join("."))), &full));
}

#[test]
fn the_variables_that_would_loosen_copilot() {
    let env = |list: &[(&str, &str)]| -> Vec<(String, String)> {
        let list = list.iter();
        list.map(|(a, b)| (a.to_string(), b.to_string())).collect()
    };
    let given = env(&[("Copilot_Allow_All", "true"), ("A", "b")]);
    let set = |agent, permission| {
        let cli = Cli::of(agent).unwrap();
        let policy = cli
            .policy(&turn_settings(Access::Edit, permission))
            .unwrap();
        let mut env = given.clone();
        cli.set_variables(&policy, &mut env);
        env
    };
    let assisted = ("COPILOT_ASSISTED_APPROVAL", "false");
    for permission in [Permission::AskAll, Permission::EditFreely] {
        assert_eq!(
            set(Agent::Copilot, permission),
            env(&[("A", "b"), assisted, ("COPILOT_ALLOW_ALL", "false")])
        );
    }
    let mut full = given.clone();
    full.extend(env(&[assisted]));
    assert_eq!(set(Agent::Copilot, Permission::Full), full);
    assert_eq!(set(Agent::Antigravity, Permission::AskAll), given);
}

/// It runs the hooks of the repository it starts in, also when it may only read.
#[test]
fn where_a_session_that_may_only_read_starts() {
    let folder = tempfile::tempdir().unwrap();
    let repo = folder.path().join("repo");
    let below = repo.join("a").join("b");
    let empty = folder.path().join("empty");
    let hooks = folder.path().join("hooks");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::create_dir_all(&below).unwrap();
    std::fs::create_dir_all(&empty).unwrap();
    std::fs::create_dir_all(hooks.join(".agents")).unwrap();
    std::fs::create_dir_all(folder.path().join("another").join("a")).unwrap();
    let mut settings = turn_settings(Access::Plan, Permission::AskAll);
    settings.cwd = folder.path().join("another");
    for (cwd, outside) in [
        (&empty, true),
        (&hooks, false),
        (&folder.path().join("missing"), false),
        (&repo, false),
        (&below, false),
        (&settings.cwd, false),
        (&settings.cwd.join("a"), false),
        // Named by another way round.
        (&empty.join("..").join("another").join("a"), false),
    ] {
        let mut launch = launch(None);
        launch.cwd = cwd.clone();
        assert_eq!(starts_outside(&launch, &settings), outside, "{cwd:?}");
    }
}

#[test]
fn commands_that_are_not_for_a_session() {
    let copilot = Cli::of(Agent::Copilot).unwrap();
    let agy = Cli::of(Agent::Antigravity).unwrap();
    for command in [
        "/add-dir",
        "/after",
        "/allow-all",
        "/autopilot",
        "/cwd",
        "/every",
        "/mcp",
        "/model",
        "/permissions",
        "/plan",
        "/plugin",
        "/remote",
        "/sandbox",
        "/yolo",
    ] {
        for text in [
            format!("{command} on"),
            format!(" \n {command}"),
            command.to_uppercase(),
            format!("{BYTE_ORDER_MARK}{command} on"),
            format!(" {BYTE_ORDER_MARK} {command}{BYTE_ORDER_MARK}on"),
        ] {
            assert!(copilot.blocked_command(&text).is_some(), "{text}");
        }
    }
    for command in ["/goal", "/plan", "/schedule"] {
        assert_eq!(
            agy.blocked_command(&format!("  {command} x")),
            Some(command)
        );
    }
    for text in [
        "/compact",
        "/etc/hosts is wrong",
        "/planned",
        "use /plan",
        "",
        "  ",
    ] {
        assert_eq!(copilot.blocked_command(text), None, "{text}");
        assert_eq!(agy.blocked_command(text), None, "{text}");
    }
}

#[test]
fn a_model_and_its_level() {
    let list = json!([
        { "id": "model", "options": [{ "value": "gem-4" }, { "value": "gem-4-low" }, { "value": "gem" }] },
        { "id": "thought_level", "options": [{ "value": "low" }, { "value": "high" }] },
        { "id": "reasoning_effort", "options": [{ "value": "low" }, { "value": "high" }] },
    ]);
    let options = Options::read(&list).unwrap();
    let agy = Cli::of(Agent::Antigravity).unwrap();
    let split = |picked| model_and_level(agy, &options, picked);
    assert_eq!(
        split("gem-4-high"),
        Some(("gem-4".into(), Some("high".into())))
    );
    // A model of that very name comes first.
    assert_eq!(split("gem-4-low"), Some(("gem-4-low".into(), None)));
    assert_eq!(split("gem-4-huge"), None);
    assert_eq!(split("other-low"), None);
    let copilot = Cli::of(Agent::Copilot).unwrap();
    assert_eq!(model_and_level(copilot, &options, "gem-4-high"), None);
}

#[test]
fn servers_on_the_wire() {
    let web = json!({
        "id": "w", "name": "w", "transport": "http", "url": "https://w.example",
        "headers": [{ "key": "Auth", "value": "hush-header" }],
    });
    let web = ResolvedMcp(serde_json::from_value(web).unwrap());
    let servers = [server("a"), web];
    assert_eq!(
        Value::from(server_params(&servers)),
        json!([
            { "name": "a", "command": "node", "args": ["server.mjs"],
              "env": [{ "name": "TOKEN", "value": "hush-token" }, { "name": "PORT", "value": "1" }] },
            { "type": "http", "name": "w", "url": "https://w.example",
              "headers": [{ "name": "Auth", "value": "hush-header" }] },
        ])
    );
    let mut launch = launch(None);
    launch.env = vec![("B_KEY".into(), "hush-token-2".into())];
    let cli = Cli::of(Agent::Copilot).unwrap();
    let mut mapper = Mapper::new(cli, &editing(), Secrets::of(Some(&launch), &servers));
    mapper.note("x", "a hush-token b hush-token-2 hush-header".into());
    assert_eq!(
        wire(&mapper.take_events()[0])["text"],
        "a [hidden] b [hidden] [hidden]"
    );
}

#[tokio::test]
async fn attached_files() {
    let folder = tempfile::tempdir().unwrap();
    let file = |name: &str, bytes: &[u8]| {
        let path = folder.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    };
    let copilot = Cli::of(Agent::Copilot).unwrap();
    let agy = Cli::of(Agent::Antigravity).unwrap();
    let mut large = b"\x89PNG\r\n\x1a\n".to_vec();
    large.resize(3_932_161, 0);
    for (name, bytes, kind, mime) in [
        ("png", &b"\x89PNG\r\n\x1a\nrest"[..], "image", "image/png"),
        ("jpeg", b"\xff\xd8\xff\xe0", "image", "image/jpeg"),
        ("gif", b"GIF89a", "image", "image/gif"),
        ("webp", b"RIFF1234WEBPVP8 ", "image", "image/webp"),
        ("wave", b"RIFF1234WAVE\xff", "resource_link", ""),
        ("large", &large, "resource_link", ""),
        ("zero", b"a\0b", "resource_link", ""),
        ("latin", b"caf\xe9", "resource_link", ""),
        ("long", &[b'x'; 256 * 1024 + 1], "resource_link", ""),
        ("empty", b"", "resource_link", ""),
    ] {
        let path = file(name, bytes);
        for cli in [copilot, agy] {
            let block = input::attachment(cli, &path).await.unwrap();
            assert_eq!(block["type"], kind, "{name}");
            assert_eq!(
                block["mimeType"].as_str().unwrap_or_default(),
                mime,
                "{name}"
            );
        }
    }
    let text = file("a b", "one ```\ntwo\n".as_bytes());
    let block = input::attachment(agy, &text).await.unwrap();
    assert_eq!(block["resource"]["text"], "one ```\ntwo\n");
    let uri = block["resource"]["uri"].as_str().unwrap();
    assert!(
        uri.starts_with("file:///") && uri.ends_with("/a%20b"),
        "{uri}"
    );
    // Copilot would only name a temp file to its model, so the words go in the message.
    let block = input::attachment(copilot, &text).await.unwrap();
    assert_eq!(
        block,
        json!({ "type": "text", "text": "Attached file a b:\n````\none ```\ntwo\n````" })
    );
    let missing = input::attachment(copilot, &folder.path().join("none")).await;
    assert_eq!(
        missing.unwrap_err().to_string(),
        "An attached file couldn't be read."
    );
}
