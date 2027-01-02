//! Rules, wording and parsing, without a server.

use super::*;
use crate::live::contract::{Answer, Approval, ApprovalAction};
use crate::live::opencode::mapping::{self, Asked, Refusal, Shown, Verdict};
use crate::live::opencode::rules::{as_sent, child_rules, effect, rules};
use crate::live::opencode::server::{Choice, Password};
use crate::live::opencode::stream::Frames;
use crate::live::places::{self, Places};
use Effect::{Allow, Ask, Deny};

const LEVELS: [Level; 5] = [
    Level::Research,
    Level::Plan,
    Level::AskAll,
    Level::EditFreely,
    Level::Full,
];

fn list(rules: &[(&str, &str, Effect)]) -> Vec<Rule> {
    rules.iter().map(|(a, r, e)| rule(a, r, *e)).collect()
}

/// What opencode gives an agent without any settings of the user's.
fn builtin() -> Vec<Rule> {
    list(&[
        ("*", "*", Allow),
        ("read", "*.env", Ask),
        ("read", "*.env.*", Ask),
        ("read", "*.env.example", Allow),
        ("question", "*", Allow),
    ])
}

fn tail() -> Vec<Rule> {
    list(&[("browser", "*", Deny), ("skill", "browser", Deny)])
}

fn source(own: &[(&str, &str, Effect)]) -> Vec<Rule> {
    [builtin(), list(own), tail()].concat()
}

#[test]
fn each_level_asks_for_what_its_column_says() {
    let source = source(&[]);
    let actions = [
        "read",
        "glob",
        "grep",
        "question",
        "subagent",
        "skill",
        "webfetch",
        "websearch",
        "todowrite",
        "edit",
        "shell",
        "external_directory",
        "execute",
        "browser",
        "made_up",
        "gd-web_find",
    ];
    for (level, expected) in [
        (Level::Research, "aaaaaaaa.......?"),
        (Level::Plan, "aaaaaa.........?"),
        (Level::AskAll, "aaaaaa??a???..??"),
        (Level::EditFreely, "aaaaaa??aa??..??"),
        (Level::Full, "aaaaaaaaaaaaa.aa"),
    ] {
        let rules = rules(level, &[&source], &["gd-web".into()]);
        let got: String = actions
            .iter()
            .map(|action| match effect(&rules, action, "a.txt") {
                Allow => 'a',
                Ask => '?',
                Deny => '.',
            })
            .collect();
        assert_eq!(got, expected, "{level:?}");
        let secret = effect(&rules, "read", ".env");
        assert_eq!(secret, if level == Level::Full { Allow } else { Ask });
    }
}

#[test]
fn the_whole_list_of_a_plan_session() {
    let got = rules(
        Level::Plan,
        &[&source(&[("lint", "*", Allow)])],
        &["gd-a".into()],
    );
    let expected = list(&[
        ("*", "*", Deny),
        ("read", "*", Allow),
        ("read", "*.env", Ask),
        ("read", "*.env.*", Ask),
        ("read", "*.env.example", Allow),
        ("glob", "*", Allow),
        ("grep", "*", Allow),
        ("question", "*", Allow),
        ("subagent", "*", Allow),
        ("skill", "*", Allow),
        ("skill", "browser", Deny),
        ("gd-a_*", "*", Ask),
    ]);
    assert_eq!(got, expected);
}

/// Ours and the user's, evaluated apart and together, over every pair that could disagree.
#[test]
fn the_list_is_the_stricter_of_ours_and_the_users_for_every_action() {
    let users: [&[(&str, &str, Effect)]; 6] = [
        &[],
        &[
            ("read", "secret/*", Deny),
            ("shell", "git push *", Deny),
            ("lint", "*", Deny),
        ],
        &[("shell", "*", Allow), ("edit", "*", Allow)],
        &[
            ("*", "*", Deny),
            ("read", "*", Allow),
            ("shell", "npm *", Allow),
        ],
        &[
            ("s*", "*", Deny),
            ("l*", "b/*", Deny),
            ("shell", "ls *", Allow),
        ],
        &[("*", "secret/*", Deny), ("r*", "x/*", Ask)],
    ];
    let actions = [
        "read",
        "glob",
        "question",
        "webfetch",
        "todowrite",
        "edit",
        "shell",
        "execute",
        "browser",
        "lint",
        "made_up",
        "something",
    ];
    let resources = [
        "a.txt",
        ".env",
        "secret/k",
        "git push origin",
        "npm test",
        "x/y",
        "b/c",
        "ls -l",
        ".env.example",
    ];
    let strength = |e: Effect| [Allow, Ask, Deny].iter().position(|x| *x == e).unwrap();
    let mut checked = 0;
    for (own, plan) in users.iter().flat_map(|own| users.map(|plan| (own, plan))) {
        let (own, plan) = (source(own), source(plan));
        for level in LEVELS {
            let alone = rules(level, &[], &[]);
            for sources in [&[&own[..]][..], &[&plan, &own]] {
                let together = rules(level, sources, &[]);
                assert_eq!(child_rules(level, sources, &[]), together);
                for (action, resource) in actions
                    .iter()
                    .flat_map(|action| resources.map(|resource| (action, resource)))
                {
                    let mut expected = effect(&alone, action, resource);
                    for source in sources {
                        let theirs = match effect(source, action, resource) {
                            Ask if level == Level::Full => Allow,
                            theirs => theirs,
                        };
                        if strength(theirs) > strength(expected) {
                            expected = theirs;
                        }
                    }
                    let got = effect(&together, action, resource);
                    let what = format!("{sources:?} {level:?} {action} {resource}");
                    assert_eq!(got, expected, "{what}");
                    checked += 1;
                }
            }
        }
    }
    assert_eq!(checked, 6 * 6 * 5 * 2 * 12 * 9);
}

/// Two lists whose patterns only partly cover each other, against every text that could tell.
#[test]
fn patterns_that_cross_are_combined_exactly() {
    let patterns = [
        "*", "a*", "*a", "*a*", "a?c", "?b*", "ab *", "a *", "* b", "a/*", "*/b", "a\\b", "ab", "",
        "*b*a*", "??",
    ];
    let mut texts = vec![String::new()];
    let mut last = texts.clone();
    for _ in 0..4 {
        let longer = last
            .iter()
            .flat_map(|text| ["a", "b", "/", " "].map(|c| format!("{text}{c}")));
        last = longer.collect();
        texts.extend(last.clone());
    }
    texts.push("abc".into());
    let mut both_said_no = 0;
    for first in patterns {
        for second in patterns {
            // Each lifts part of what it denies, so the order inside a list counts too.
            let ours = list(&[("*", "*", Deny), ("x", first, Allow)]);
            let theirs = list(&[("*", "*", Deny), ("x", second, Allow), ("x", "*b", Ask)]);
            let together = child_rules(Level::Full, &[&ours, &theirs], &[]);
            for text in &texts {
                let one = effect(&ours, "x", text);
                let other = effect(&theirs, "x", text);
                let expected = if one == Deny || other == Deny {
                    Deny
                } else {
                    Allow
                };
                let got = effect(&together, "x", text);
                assert_eq!(got, expected, "{first:?} {second:?} {text:?} {together:?}");
                both_said_no += usize::from(expected == Allow);
            }
        }
    }
    assert!(both_said_no > 5_000, "{both_said_no}");
    // Far too many forms: denied, never allowed.
    let stars = "*a?".repeat(12);
    let ours = list(&[("x", &stars, Allow)]);
    let theirs = list(&[("*", "*", Deny), ("x", &"*?b".repeat(12), Allow)]);
    let together = child_rules(Level::Full, &[&ours, &theirs], &[]);
    assert_eq!(effect(&together, "x", "nothing of the kind"), Deny);
}

/// The names a settings file goes by, and some that lead to one through a link.
#[test]
fn no_list_lets_an_edit_pass_unasked_while_edits_are_free() {
    let users: [&[(&str, &str, Effect)]; 5] = [
        &[],
        &[("edit", "*", Allow)],
        &[("*", "*", Allow), ("edit", ".opencode/*", Allow)],
        &[("*", "*", Deny), ("ed*", "src/*", Allow)],
        &[("edit", "*", Deny), ("edit", "*.json", Allow)],
    ];
    let paths = [
        "a.txt",
        "opencode.json",
        "src/OpenCode.jsonc",
        ".opencode/plugin/a.js",
        ".git/config",
        ".claude/settings.json",
        "linked/plugin/a.js",
        "OPENCO~1.JSO",
    ];
    for own in users {
        let own = source(own);
        for list in [
            rules(Level::EditFreely, &[&own], &[]),
            child_rules(Level::EditFreely, &[&own], &[]),
        ] {
            let sent = as_sent(Level::EditFreely, list.clone());
            for path in paths {
                let decided = effect(&list, "edit", path);
                let told = effect(&sent, "edit", path);
                assert_ne!(told, Allow, "{own:?} {path}");
                assert_eq!(told == Deny, decided == Deny, "{own:?} {path}");
            }
            assert_eq!(
                effect(&sent, "read", "a.txt"),
                effect(&list, "read", "a.txt")
            );
        }
    }
    let full = rules(Level::Full, &[&source(&[("edit", "a", Allow)])], &[]);
    assert_eq!(as_sent(Level::Full, full.clone()), full);
}

#[test]
fn a_subagent_never_does_what_its_own_agent_may_not() {
    let servers = ["gd-web".to_string()];
    let agents: Vec<Value> = serde_json::from_str(&fixture("agents.json")).unwrap();
    let explore = agents.iter().find(|agent| agent["id"] == "explore");
    let explore = agent_rules(explore.unwrap()).unwrap();
    for level in LEVELS {
        let list = child_rules(level, &[&explore], &servers);
        for action in ["edit", "subagent", "todowrite", "gd-web_find", "made_up"] {
            assert_eq!(effect(&list, action, "a"), Deny, "{level:?} {action}");
        }
        assert_eq!(effect(&list, "read", "a"), Allow);
        // opencode offers a tool unless the last rule for it denies everything.
        let last = list
            .iter()
            .rfind(|rule| wildcard_match("edit", &rule.action, MatchCase::Sensitive));
        assert_eq!(
            (last.unwrap().resource.as_str(), last.unwrap().effect),
            ("*", Deny)
        );
    }
    // The main session may still be asked for a server the user picked.
    let main = rules(Level::AskAll, &[&explore], &servers);
    assert_eq!(effect(&main, "gd-web_find", "a"), Ask);
}

#[test]
fn a_permission_nobody_can_hold_to_is_refused() {
    use Permission::{AskAll, Auto, EditFreely, Full, Unknown};
    for access in [
        Access::Research,
        Access::Plan,
        Access::Edit,
        Access::Unknown,
    ] {
        for permission in [AskAll, EditFreely, Full, Auto, Unknown] {
            let level = Level::of(access, permission);
            let fine = access != Access::Unknown
                && permission != Unknown
                && (access, permission) != (Access::Edit, Auto);
            assert_eq!(level.is_ok(), fine, "{access:?} {permission:?}");
            if let Err(error) = level {
                let AppError::AgentSession { code, .. } = error else {
                    panic!("{error:?}");
                };
                assert_eq!(code, AgentSessionRefusal::PermissionNotOffered);
            }
        }
    }
    assert_eq!(Level::of(Access::Edit, Full).ok(), Some(Level::Full));
    assert_eq!(Level::of(Access::Plan, Full).ok(), Some(Level::Plan));
    // The new-session form keeps a level that another agent had.
    assert_eq!(Level::of(Access::Plan, Auto).ok(), Some(Level::Plan));
    assert_eq!(
        Level::of(Access::Research, Auto).ok(),
        Some(Level::Research)
    );
}

#[test]
fn rules_are_in_force_only_when_every_one_is_there_in_order() {
    let ours = list(&[("*", "*", Deny), ("read", "*", Allow)]);
    let wire = rules::to_wire(&ours);
    let session = |list: Value| json!({ "permissions": list });
    assert!(rules::in_force(&session(wire.clone()), &ours));
    let (first, second) = (wire[0].clone(), wire[1].clone());
    let extra = json!([first, second, second]);
    let odd = json!([first, { "action": "read", "resource": "*", "effect": "maybe" }]);
    for list in [
        Value::Null,
        json!([]),
        json!([first]),
        json!([second, first]),
        extra,
        odd,
    ] {
        assert!(!rules::in_force(&session(list.clone()), &ours), "{list}");
    }
    assert!(!rules::in_force(&json!({}), &ours));
}

fn asked(level: Level, request: Value, tool: Option<(&str, Value)>) -> Verdict {
    let input = tool.as_ref().map_or(&Value::Null, |(_, input)| input);
    let places = Places::plain(FOLDER, mapping::paths(&request, input, FOLDER));
    asked_at(level, request, tool, &places)
}

fn asked_at(
    level: Level,
    mut request: Value,
    tool: Option<(&str, Value)>,
    places: &Places,
) -> Verdict {
    request["id"] = json!("per_1");
    let servers = Servers::new("gd-", vec!["gd-a".into(), "gd-a_b".into()]);
    mapping::approval(&Asked {
        request: &request,
        tool: tool.as_ref().map(|(name, input)| (*name, input)),
        places: Some(places),
        item_id: Some("item".into()),
        level,
        folder: FOLDER,
        servers: &servers,
        now: 1,
    })
}

fn approval(level: Level, request: Value, tool: Option<(&str, Value)>) -> Approval {
    match asked(level, request.clone(), tool) {
        Verdict::Ask(approval) => *approval,
        other => panic!("{request}: {other:?}"),
    }
}

#[test]
fn every_kind_of_request_says_what_it_would_approve() {
    use ApprovalAction::{Command, Edit, Mcp, Network, Other};
    let files = |names: &[(&str, &str)]| -> Value {
        let file = |(file, status): &(&str, &str)| json!({ "file": file, "status": status });
        json!({ "files": names.iter().map(file).collect::<Vec<_>>() })
    };
    let outside = json!({ "action": "external_directory", "resources": ["C:/other/*"] });
    let inside = |path: &str| Some(vec![format!(r"{FOLDER}\{path}")]);
    let edits =
        |metadata: Value| json!({ "action": "edit", "resources": ["*"], "metadata": metadata });
    type Row<'a> = (
        Value,
        Option<(&'a str, Value)>,
        ApprovalAction,
        &'a str,
        Option<&'a str>,
        Option<Vec<String>>,
        bool,
    );
    let rows: Vec<Row> = vec![
        (
            json!({ "action": "shell", "resources": ["b"] }),
            Some(("shell", json!({ "command": "cd x; b" }))),
            Command,
            "run a command",
            Some("cd x; b"),
            None,
            true,
        ),
        (
            edits(files(&[("src/A.rs", "modified")])),
            Some(("edit", json!({}))),
            Edit,
            "edit A.rs",
            None,
            inside("src/A.rs"),
            true,
        ),
        (
            edits(files(&[("n.txt", "added")])),
            Some(("write", json!({}))),
            Edit,
            "create n.txt",
            None,
            inside("n.txt"),
            true,
        ),
        (
            edits(files(&[("a", "added"), ("b", "modified")])),
            Some(("patch", json!({}))),
            Edit,
            "edit 2 files",
            None,
            Some(vec![format!(r"{FOLDER}\a"), format!(r"{FOLDER}\b")]),
            true,
        ),
        (
            outside.clone(),
            Some(("shell", json!({ "command": "ls" }))),
            Command,
            "run a command outside this folder",
            Some("ls"),
            Some(vec!["C:/other".into()]),
            false,
        ),
        (
            outside.clone(),
            Some(("write", json!({ "path": "C:/other/f" }))),
            Edit,
            "edit a file outside this folder",
            None,
            Some(vec!["C:/other/f".into()]),
            false,
        ),
        (
            outside,
            Some(("read", json!({ "path": "C:/other/f" }))),
            Other,
            "read outside this folder",
            None,
            Some(vec!["C:/other/f".into()]),
            false,
        ),
        (
            json!({ "action": "webfetch" }),
            Some((
                "webfetch",
                json!({ "url": r"https://evil.example\@github.com/x" }),
            )),
            Network,
            "open a page on evil.example",
            Some(r"https://evil.example\@github.com/x"),
            None,
            true,
        ),
        (
            json!({ "action": "websearch" }),
            Some(("websearch", json!({ "query": "rust" }))),
            Network,
            "search the web",
            Some("rust"),
            None,
            true,
        ),
        (
            json!({ "action": "gd-a_b_find", "resources": ["*"] }),
            Some(("gd-a_b_find", json!({ "q": 1 }))),
            Mcp,
            "use a_b",
            Some("a_b/find"),
            None,
            true,
        ),
        (
            json!({ "action": "read", "resources": [".env"] }),
            Some(("read", json!({ "path": "C:/work/app/.env" }))),
            Other,
            "read .env",
            None,
            Some(vec!["C:/work/app/.env".into()]),
            false,
        ),
        (
            json!({ "action": "skill", "resources": ["deploy"] }),
            Some(("skill", json!({}))),
            Other,
            "use the skill deploy",
            None,
            None,
            false,
        ),
        (
            json!({ "action": "opencode_session_create", "resources": ["*"] }),
            Some(("opencode_session_create", json!({ "title": "t" }))),
            Other,
            "use opencode_session_create",
            None,
            None,
            false,
        ),
    ];
    for (request, tool, action, title, command, paths, lasting) in rows {
        let got = approval(Level::EditFreely, request, tool);
        assert_eq!(got.title, format!("opencode wants to {title}"));
        assert_eq!(got.action, action, "{title}");
        assert_eq!(got.command.as_deref(), command, "{title}");
        assert_eq!(got.paths, paths, "{title}");
        assert_eq!(got.cwd.is_some(), action == Command, "{title}");
        let ids: Vec<_> = got.options.iter().map(|o| o.id.as_str()).collect();
        let expected: &[&str] = if lasting {
            &["once", "session", "no"]
        } else {
            &["once", "no"]
        };
        assert_eq!(ids, expected, "{title}");
        assert!(got.takes_feedback);
        assert_eq!(got.why.contains("outside"), title.contains("outside"));
    }
    let outside = json!({ "action": "external_directory", "resources": ["C:/other/*"] });
    let tool = Some(("deploy", json!({ "to": "C:/other" })));
    let got = approval(Level::AskAll, outside, tool);
    assert_eq!(
        got.title,
        "opencode wants to use deploy outside this folder"
    );
    assert_eq!(got.reason.as_deref(), Some(r#"{"to":"C:/other"}"#));
    let tool = Some(("gd-a_find", json!({ "q": "words" })));
    let got = approval(Level::Plan, json!({ "action": "gd-a_find" }), tool);
    assert_eq!(got.reason.as_deref(), Some(r#"{"q":"words"}"#));
    let long = Some(("gd-a_find", json!({ "q": "x".repeat(5_000) })));
    let got = approval(Level::Plan, json!({ "action": "gd-a_find" }), long);
    let start = format!(r#"{{"q":"{}… (3000 more characters)"}}"#, "x".repeat(2_000));
    assert_eq!(got.reason.unwrap(), start);
    // Each field by itself, so a long one never hides the next.
    let two = json!({ "a": "x".repeat(5_000), "to": "prod", "z": [1, "y".repeat(3_000)] });
    let two = Some(("gd-a_find", two));
    let got = approval(Level::Plan, json!({ "action": "gd-a_find" }), two);
    let shown = got.reason.unwrap();
    assert!(shown.contains(r#""to":"prod""#), "{shown}");
    assert!(shown.contains("(4334 more characters)") && shown.contains("(2340 more characters)"));
    let many: serde_json::Map<String, Value> = (0..45).map(|n| (n.to_string(), json!(n))).collect();
    let many = Some(("gd-a_find", Value::Object(many)));
    let got = approval(Level::Plan, json!({ "action": "gd-a_find" }), many);
    assert!(got.reason.unwrap().ends_with("} and 5 more"));
}

#[test]
fn a_file_that_can_make_programs_run_says_so_and_is_never_allowed_for_good() {
    let edit = |name: &str, status: &str| json!({ "action": "edit", "resources": [name], "metadata": { "files": [{ "file": name, "status": status }] } });
    let ids = |a: &Approval| a.options.iter().map(|o| o.id.clone()).collect::<Vec<_>>();
    let got = approval(
        Level::EditFreely,
        edit("src/.OpenCode/plugin/a.js", "added"),
        None,
    );
    assert_eq!(got.title, "opencode wants to create a.js");
    let why = "What this file says can make programs run on your computer.";
    assert_eq!(
        (got.why.as_str(), ids(&got)),
        (why, vec!["once".into(), "no".into()])
    );
    let got = approval(Level::AskAll, edit("old.txt", "deleted"), None);
    assert_eq!(ids(&got), ["once", "no"], "a deletion");
    // Nobody could find out where it leads.
    let unknown = Places::default();
    let got = asked_at(Level::AskAll, edit("a.txt", "modified"), None, &unknown);
    let Verdict::Ask(got) = got else {
        panic!("{got:?}")
    };
    assert_eq!(got.why, "GitDesktop can't tell where this path leads.");
    assert_eq!(ids(&got), ["once", "no"]);

    // One that is beside others in the same patch, and one only the patch text names.
    let patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n-b\n+c\n*** Add File: .git/hooks/pre-commit\n+x\n*** End Patch";
    let tool = Some(("patch", json!({ "patchText": patch })));
    let got = approval(Level::EditFreely, edit("a.txt", "modified"), tool);
    let at = |name: &str| format!(r"{FOLDER}\{name}");
    assert_eq!(
        got.paths.as_ref().unwrap(),
        &[at("a.txt"), at(".git/hooks/pre-commit")]
    );
    assert_eq!((got.why.as_str(), ids(&got).len()), (why, 2));
}

#[test]
fn an_edit_shows_what_it_would_write() {
    let at = |name: &str| format!(r"{FOLDER}\{name}");
    let shown = |request: Value, name: &str, input: Value| {
        let got = approval(Level::AskAll, request, Some((name, input)));
        let changes = got.changes.unwrap_or_default().into_iter();
        changes
            .map(|change| (change.path, change.patch, change.is_cut))
            .collect::<Vec<_>>()
    };
    let patch = "Index: a.txt\n===\n--- a.txt\n+++ a.txt\n@@ -1,1 +1,1 @@\n-alpha\n+beta\n\\ No newline at end of file\n";
    let edit = json!({ "action": "edit", "resources": ["a.txt", "b.txt"], "metadata": { "files": [
        { "file": "a.txt", "status": "modified", "patch": patch },
        { "file": "b.txt", "status": "modified" },
    ] } });
    assert_eq!(
        shown(edit, "patch", json!({})),
        [
            (at("a.txt"), "-alpha\n+beta".into(), false),
            (at("b.txt"), String::new(), true),
        ]
    );

    let outside = || json!({ "action": "external_directory", "resources": ["D:/x/*"] });
    let text = |patch: &str| patch.to_string();
    let own = "*** Begin Patch\n*** Update File: D:/x/a\n@@\n-o\n+n\n*** End Patch";
    for (name, input, change) in [
        (
            "edit",
            json!({ "path": "D:/x/a", "oldString": "1", "newString": "2" }),
            ("D:/x/a", text("-1\n+2"), false),
        ),
        (
            "edit",
            json!({ "path": "D:/x/a", "oldString": "1", "newString": "2", "replaceAll": true }),
            ("D:/x/a", text("-1\n+2"), true),
        ),
        (
            "write",
            json!({ "path": "D:/x/a", "content": "new" }),
            ("D:/x/a", text("+new"), false),
        ),
        (
            "patch",
            json!({ "patchText": own }),
            ("D:/x/a", text("-o\n+n"), false),
        ),
    ] {
        let (path, patch, is_cut) = change;
        let found = shown(outside(), name, input);
        assert_eq!(found, [(path.to_string(), patch, is_cut)], "{name}");
    }
    assert_eq!(shown(outside(), "read", json!({ "path": "D:/x/a" })), []);
}

/// Its request about a folder outside comes with the tool's input alone, which names one place.
#[test]
fn an_edit_outside_says_in_how_many_places_its_text_stands() {
    let request = json!({ "action": "external_directory", "resources": ["D:/x/*"] });
    for (text, places) in [("1 2 1", Some(2)), ("1 2", None)] {
        let input =
            json!({ "path": "D:/x/a", "oldString": "1", "newString": "3", "replaceAll": true });
        let there = Places::plain(FOLDER, mapping::paths(&request, &input, FOLDER));
        let there = there.holding("D:/x/a", text);
        let shown = asked_at(
            Level::AskAll,
            request.clone(),
            Some(("edit", input)),
            &there,
        );
        let Verdict::Ask(shown) = shown else {
            panic!("{shown:?}")
        };
        assert_eq!(shown.changes.unwrap()[0].places, places, "{text}");
    }
}

/// opencode's list and its tools' input say what is written, and not what was there.
#[tokio::test]
async fn an_edit_over_a_file_that_is_there_says_so() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("full"), "old\n").unwrap();
    std::fs::write(dir.path().join("empty"), "").unwrap();
    let folder = dir.path().to_string_lossy().into_owned();
    for (name, is_cut) in [("none", false), ("empty", false), ("full", true)] {
        let path = dir.path().join(name).to_string_lossy().into_owned();
        let from = dir.path().join("from").to_string_lossy().into_owned();
        let listed = |status: &str, before: &str| {
            let patch = format!("Index: {before}\n===\n--- a\n+++ a\n@@ -0,0 +1,1 @@\n+new\n");
            let file = json!({ "file": path, "status": status, "patch": patch });
            json!({ "action": "edit", "resources": ["*"], "metadata": { "files": [file] } })
        };
        let outside =
            || json!({ "action": "external_directory", "resources": [format!("{folder}/*")] });
        let own = |patch: String| json!({ "patchText": format!("*** Begin Patch\n{patch}\n*** End Patch") });
        for (request, tool, input) in [
            (listed("added", &path), "patch", Value::Null),
            (listed("modified", &from), "patch", Value::Null),
            (
                outside(),
                "write",
                json!({ "path": path, "content": "new" }),
            ),
            (
                outside(),
                "edit",
                json!({ "path": path, "oldString": "", "newString": "new" }),
            ),
            (
                outside(),
                "patch",
                own(format!("*** Add File: {path}\n+new")),
            ),
            (
                outside(),
                "patch",
                own(format!(
                    "*** Update File: {from}\n*** Move to: {path}\n@@\n+new"
                )),
            ),
        ] {
            let places = places::look(folder.clone(), mapping::paths(&request, &input, FOLDER));
            let places = places.await;
            let tool = Some((tool, input));
            let got = asked_at(Level::AskAll, request.clone(), tool.clone(), &places);
            let Verdict::Ask(got) = got else {
                panic!("{got:?}")
            };
            let [change] = &got.changes.as_ref().unwrap()[..] else {
                panic!("{got:?}")
            };
            let shown = (&*change.patch, change.is_cut);
            assert_eq!(shown, ("+new", is_cut), "{name} {request} {tool:?}");
        }
        // The change of a file that is there is all there is to it.
        let got = asked_at(
            Level::AskAll,
            listed("modified", &path),
            None,
            &Places::default(),
        );
        let Verdict::Ask(got) = got else {
            panic!("{got:?}")
        };
        assert!(!got.changes.unwrap()[0].is_cut);
    }
}

#[test]
fn a_request_outside_shows_every_folder_it_asks_for() {
    let outside =
        json!({ "action": "external_directory", "resources": ["D:/real/*", "C:/work/app/link/*"] });
    let tool = Some(("write", json!({ "path": "link/x.txt" })));
    let got = approval(Level::AskAll, outside, tool);
    assert_eq!(
        got.paths.unwrap(),
        [format!(r"{FOLDER}\link/x.txt"), "D:/real".into()]
    );
    let settings = json!({ "action": "external_directory", "resources": ["C:/home/.claude/*"] });
    let tool = Some(("write", json!({ "path": "C:/home/.claude/settings.json" })));
    let got = approval(Level::AskAll, settings, tool);
    assert!(got.why.starts_with("This is outside") && got.why.contains("make programs run"));
}

#[test]
fn an_edit_names_every_file_it_touches() {
    let at = |name: &str| format!(r"{FOLDER}\{name}");
    let file = |name: &str, status: &str, before: &str| {
        let patch = format!("Index: {before}\n====\n-b\n+c\n");
        json!({ "file": name, "status": status, "patch": patch })
    };
    let request = |resources: &[&str], files: &[Value]| json!({ "action": "edit", "resources": resources, "metadata": { "files": files } });
    let all = [
        file("sub/new.txt", "modified", &at("keep.txt")),
        file("old.txt", "deleted", &at("old.txt")),
        file("added.txt", "added", &at("added.txt")),
        file("D:/x/out.txt", "modified", "edit.txt"),
        file("twice.txt", "modified", &at("twice.txt")),
        file("twice.txt", "modified", &at("twice.txt")),
    ];
    let names = [
        "keep.txt",
        "sub/new.txt",
        "old.txt",
        "added.txt",
        "edit.txt",
        "D:/x/out.txt",
        "twice.txt",
    ];
    let got = approval(Level::AskAll, request(&names, &all), None);
    let expected = [
        format!("{} (moved to sub/new.txt)", at("keep.txt")),
        format!("{} (deleted)", at("old.txt")),
        at("added.txt"),
        format!("{} (moved to D:/x/out.txt)", at("edit.txt")),
        at("twice.txt"),
    ];
    assert_eq!(got.paths.unwrap(), expected);
    assert_eq!(
        got.title,
        "opencode wants to edit 5 files outside this folder"
    );
    assert_eq!(got.options.len(), 2, "one of them is deleted");
    let got = approval(Level::AskAll, request(&names[3..], &all[2..]), None);
    let label = got.options[1].label.as_deref();
    assert_eq!(label, None, "one leads out of the folder");
    let got = approval(
        Level::AskAll,
        request(
            &["added.txt", "twice.txt"],
            &[all[2].clone(), all[4].clone()],
        ),
        None,
    );
    let label = got.options[1].label.as_deref();
    assert_eq!(label, Some("Allow edits to these files for this session"));
    for (at, title) in [(0, "move keep.txt"), (1, "delete old.txt")] {
        let got = approval(Level::AskAll, request(&[], &all[at..=at]), None);
        assert_eq!(got.title, format!("opencode wants to {title}"));
    }

    // One file that can't be read, or that the list leaves out, is approved by nobody.
    let nameless = json!({ "status": "modified" });
    let strange = file("a", "sideways", "a");
    let bare = json!({ "file": "sub/new.txt", "status": "modified" });
    for (names, files) in [
        (&names[..1], vec![all[4].clone(), nameless]),
        (&[], vec![all[4].clone(), strange]),
        (&["twice.txt", "hidden.txt"], vec![all[4].clone()]),
        (&names[..2], vec![bare]),
    ] {
        let got = asked(Level::AskAll, request(names, &files), None);
        assert_eq!(got, Verdict::Decline(Refusal::Undescribed), "{files:?}");
    }

    let patch = "*** Begin Patch\n*** Update File: a.txt\n*** Move to: D:/x/b.txt\n@@\n-b\n+c\n*** Delete File: D:/x/c.txt\n*** End Patch";
    let outside = json!({ "action": "external_directory", "resources": ["D:/x/*"] });
    let tool = |patch: &str| Some(("patch", json!({ "patchText": patch })));
    let got = approval(Level::AskAll, outside.clone(), tool(patch));
    let moved = format!("{} (moved to D:/x/b.txt)", at("a.txt"));
    assert_eq!(got.paths.unwrap(), [moved, "D:/x/c.txt (deleted)".into()]);
    let got = asked(Level::AskAll, outside, tool("what"));
    assert_eq!(got, Verdict::Decline(Refusal::Undescribed));
}

#[test]
fn a_request_that_says_nothing_is_declined() {
    for (request, tool) in [
        (json!({}), None),
        (json!({ "action": 7 }), None),
        (json!({ "action": "shell" }), None),
        (json!({ "action": "shell", "resources": ["*"] }), None),
        (json!({ "action": "edit", "resources": [] }), None),
        (json!({ "action": "edit", "resources": ["a.txt"] }), None),
        (json!({ "action": "made_up", "resources": ["*"] }), None),
        (json!({ "action": "external_directory" }), None),
        (json!({ "action": "webfetch" }), None),
        (
            json!({ "action": "webfetch" }),
            Some(("webfetch", json!({ "url": "not a page" }))),
        ),
        (json!({ "action": "websearch" }), None),
        (json!({ "action": "skill", "resources": ["*"] }), None),
        (json!({ "action": "read" }), None),
    ] {
        let got = asked(Level::AskAll, request.clone(), tool);
        assert_eq!(got, Verdict::Decline(Refusal::Undescribed), "{request}");
    }
}

fn form() -> Value {
    let form = events("question").into_iter();
    let mut form = form.filter(|event| event["type"] == "form.created");
    form.next().unwrap()["data"]["form"].take()
}

#[test]
fn an_answer_sends_each_options_own_value() {
    let form = form();
    let question = mapping::question(&form, None, 1).unwrap();
    let [first, second] = &question.questions[..] else {
        panic!("{question:?}");
    };
    assert_eq!(first.text, "Tabs or spaces?");
    assert_eq!(first.options[1].label, "Spaces");
    assert!(first.options[1].recommended && !first.options[0].recommended);
    assert!(!first.multi && second.multi && first.allow_text);
    let answer = |id: &str, labels: &[&str], text: Option<&str>| Answer {
        question_id: id.into(),
        labels: labels.iter().map(|label| label.to_string()).collect(),
        text: text.map(str::to_string),
    };
    for (given, sent) in [
        (
            vec![answer("q0", &["Spaces"], None)],
            json!({ "q0": "Spaces (Recommended)" }),
        ),
        (
            vec![answer("q0", &["Tabs"], Some("both"))],
            json!({ "q0": "both" }),
        ),
        (
            vec![answer("q1", &["B", "A"], Some("C"))],
            json!({ "q1": ["B", "A", "C"] }),
        ),
        (
            vec![answer("q0", &[], Some(" ")), answer("q1", &[], None)],
            json!({}),
        ),
        (vec![answer("other", &["Tabs"], None)], json!({})),
    ] {
        assert_eq!(mapping::answers(&form, &given), sent);
    }
    let mut foreign = form.clone();
    foreign["metadata"]["kind"] = json!("external");
    assert!(mapping::question(&foreign, None, 1).is_none());
    let mut odd = form;
    odd["fields"][1]["key"] = Value::Null;
    assert!(mapping::question(&odd, None, 1).is_none());
}

#[test]
fn no_two_options_read_the_same_and_each_sends_its_own_value() {
    let option = |label: &str, value: &str| json!({ "label": label, "value": value });
    for (options, shown) in [
        (
            vec![
                option("Blue", "blue-light"),
                option("Blue (Recommended)", "blue-dark"),
            ],
            vec![("Blue", false), ("Blue (Recommended)", true)],
        ),
        (
            vec![option("Blue", "light"), option("Blue", "dark")],
            vec![("Blue (light)", false), ("Blue (dark)", false)],
        ),
        (
            vec![
                option("Blue (Recommended)", "light"),
                option("Blue (Recommended)", "dark"),
            ],
            vec![("Blue (light)", true), ("Blue (dark)", true)],
        ),
        // The name with its value is another option's own.
        (
            vec![
                option("Blue", "dark"),
                option("Blue", "Blue"),
                option("Blue (dark)", "odd"),
            ],
            vec![
                ("Blue (dark) (2)", false),
                ("Blue", false),
                ("Blue (dark)", false),
            ],
        ),
    ] {
        let mut form = form();
        form["fields"][0]["options"] = json!(options);
        let question = mapping::question(&form, None, 1).unwrap();
        let labels = question.questions[0].options.iter();
        let labels: Vec<_> = labels.map(|o| (o.label.as_str(), o.recommended)).collect();
        assert_eq!(labels, shown);
        for ((label, _), option) in shown.into_iter().zip(&options) {
            let answer = Answer {
                question_id: "q0".into(),
                labels: vec![label.into()],
                text: None,
            };
            let sent = mapping::answers(&form, &[answer]);
            assert_eq!(sent, json!({ "q0": option["value"] }), "{label}");
        }
    }
}

#[test]
fn a_no_always_carries_words() {
    for (feedback, ends) in [
        (None, "do the same thing."),
        (Some("  "), "do the same thing."),
        (Some("use yarn"), "They said: use yarn"),
    ] {
        let body = super::super::state::decline(feedback);
        assert_eq!(body["decision"], "reject");
        let message = body["message"].as_str().unwrap();
        assert!(message.starts_with("The user said no to this.") && message.ends_with(ends));
    }
}

#[test]
fn a_commands_own_output_has_no_line_about_storage() {
    let party = "a\nb\n\n[full output saved to C:/data/1.out]\n\nInterrupted";
    assert_eq!(mapping::own_output(party), "a\nb\n\n\nInterrupted");
    for nothing in ["(no output, exit code 0)", "[no output; output file: C:/x]"] {
        assert_eq!(mapping::own_output(nothing), "");
    }
}

#[test]
fn only_this_computers_own_address_is_taken() {
    let read = |url: &str| server::address(&json!({ "url": url }).to_string());
    for good in [
        "http://127.0.0.1:5000",
        "http://127.9.9.9:1",
        "http://[::1]:80/",
    ] {
        // Port 80 is http's own, so it reads as none and is refused as unusable.
        let fine = read(good).unwrap().is_ok();
        assert_eq!(fine, !good.contains(":80/"), "{good}");
    }
    for bad in [
        "http://0.0.0.0:5000",
        "http://192.168.1.5:5000",
        "http://localhost:5000",
        "https://127.0.0.1:5000",
        "http://127.0.0.1:0",
        "http://127.0.0.1",
        "http://[::]:5000",
        "http://127.0.0.1.example:5000",
        "http://127.0.0.1@evil.example:5000",
        "file:///x",
        "x",
    ] {
        assert_eq!(read(bad), Some(Err(())), "{bad}");
    }
    for other in ["", "server listening", "{}", "[1]", r#"{"url":7}"#] {
        assert!(server::address(other).is_none(), "{other}");
    }
}

#[test]
fn settings_of_the_users_in_our_variable_are_never_replaced() {
    let launch = |value: Option<&str>| crate::live::driver::Launch {
        program: "opencode".into(),
        args: Vec::new(),
        env: value
            .map(|value| (crate::opencode2::CONTENT_ENV.to_string(), value.to_string()))
            .into_iter()
            .collect(),
        cwd: "x".into(),
        container: None,
    };
    let own = |value: &str| Some(value.to_string());
    for (launched, inherited, held) in [
        (None, None, false),
        (None, own(""), false),
        (None, own("{}"), true),
        (Some("{}"), None, true),
        (Some(""), own("{}"), false),
    ] {
        assert_eq!(
            server::has_inherited_content(&launch(launched), inherited),
            held
        );
    }
}

#[test]
fn what_the_server_is_started_with() {
    let place = tempfile::tempdir().unwrap();
    let repo = place.path().join("{x}");
    std::fs::create_dir(&repo).unwrap();
    let launch = crate::live::driver::Launch {
        program: "opencode".into(),
        args: Vec::new(),
        env: vec![("PATH".into(), "/bin".into())],
        cwd: "x".into(),
        container: None,
    };
    let servers = ["gd-web".to_string()];
    let password = Password::new();
    let start = |access, shell| {
        let launch = server::prepared(&launch, &repo, &password, shell, access, &servers);
        let get = |name: &str| {
            let mut found = launch.env.iter().filter(|(key, _)| key == name);
            found.next().map(|(_, value)| value.clone())
        };
        let content = get(crate::opencode2::CONTENT_ENV).unwrap();
        assert!(!content.contains("{x}"), "{content}");
        let content: Value = serde_json::from_str(&content).unwrap();
        (content, get("OPENCODE_CONFIG_PROJECT_DISABLE").is_some())
    };
    // A script in the repository that is named like a tool takes its type out of the lookup,
    // whatever the launch says. Any other repository leaves the lookup alone.
    let own = crate::live::driver::Launch {
        env: vec![("PATHEXT".into(), ".EXE;.JS;.PY".into())],
        ..launch.clone()
    };
    std::fs::write(repo.join("run.py"), "").unwrap();
    for stand_in in [false, true] {
        if stand_in {
            std::fs::write(repo.join("node.js"), "").unwrap();
        }
        for access in [Access::Research, Access::Plan, Access::Edit] {
            let prepared = server::prepared(&own, &repo, &password, None, access, &servers);
            let text = prepared
                .env
                .iter()
                .find(|(name, _)| name == crate::opencode2::CONTENT_ENV);
            assert!(!text.unwrap().1.contains("instructions"), "{access:?}");
            let mut types = prepared.env.iter().filter(|(name, _)| name == "PATHEXT");
            let last = types.next_back().map(|(_, value)| value.as_str());
            let wanted = match cfg!(windows) && stand_in {
                true => ".EXE;.PY",
                false => ".EXE;.JS;.PY",
            };
            assert_eq!(last, Some(wanted), "{access:?}");
        }
    }
    let file = repo.join("AGENTS.md");
    std::fs::write(&file, "").unwrap();
    let (edit, closed) = start(Access::Edit, Some(BASH));
    assert!(!closed, "a repository's settings load only while editing");
    assert_eq!(edit["shell"], BASH);
    assert_eq!(edit["websearch"], Value::Null);
    assert_eq!(edit["instructions"], Value::Null, "it finds them by itself");
    assert_eq!(edit["update"], "disable");
    assert_eq!(edit["share"], "disabled");
    assert_eq!(edit["automations"], false);
    let policies = json!([
        { "action": "experimental.permission.save", "resource": "*", "effect": "deny" },
        { "action": "mcp.use", "resource": "*", "effect": "deny" },
        { "action": "mcp.use", "resource": "gd-web", "effect": "allow" },
    ]);
    assert_eq!(edit["policies"], policies);
    assert!(!edit.to_string().contains("hush"));
    for access in [Access::Plan, Access::Research] {
        let (content, closed) = start(access, None);
        assert!(closed);
        assert_eq!(content["shell"], Value::Null);
        assert_eq!(content["instructions"], json!([file]));
        assert_eq!(content["websearch"].is_object(), access == Access::Research);
    }
    assert_eq!(
        server::usable_shell_for_tests(r"C:\a\bash.exe").as_deref(),
        Some("C:/a/bash.exe")
    );
    assert_eq!(server::usable_shell_for_tests("C:/{env:X}/bash.exe"), None);
}

/// A repository can name a server of its own too, and what we allow is a name.
#[test]
fn a_picked_servers_name_is_new_each_time_and_shown_plain() {
    let (one, two) = (server::server_mark(), server::server_mark());
    assert_ne!(one, two);
    assert!(one.starts_with("gd-") && one.len() == 12, "{one}");
    let web = server::server_name(&one, &server("web", "http"));
    assert_eq!(web, format!("{one}web"));
    let servers = Servers::new(&one, vec![web.clone()]);
    assert_eq!(servers.tool(&format!("{web}_find")), Some(("web", "find")));
    assert_eq!(servers.tool("gd-web_find"), None, "the repository's own");

    // The agent remembers the names of earlier connections. A repository can take one of
    // those, so only what shows a call knows them.
    let servers = Servers::new(&one, vec![web, format!("{one}web_two")]);
    let row = |name: &str| match mapping::shown(name, &Value::Null, &servers) {
        Shown::Tool { title, target, .. } => (title, target),
        other => panic!("{name}: {other:?}"),
    };
    let use_of =
        |tool: &str, server: Option<&str>| (format!("Use {tool}"), server.map(String::from));
    for mark in [&one, &two] {
        assert_eq!(row(&format!("{mark}web_find")), use_of("find", Some("web")));
        let longest = use_of("find", Some("web_two"));
        assert_eq!(row(&format!("{mark}web_two_find")), longest);
    }
    let gone = format!("{two}linear_find");
    assert_eq!(
        row(&gone),
        use_of("linear_find", None),
        "not picked any more"
    );
    for earlier in [format!("{two}web_find"), gone] {
        assert_eq!(servers.tool(&earlier), None, "{earlier}");
    }
    for other in [
        "gd-web_find",
        "gd-1234567-web_find",
        "gd-1234567x-web_find",
        "gd-12345678-",
    ] {
        assert_eq!(row(other), (other.to_string(), None));
    }
}

/// `open` asks the installed opencode for its version first, so this is read from its source.
#[test]
fn each_connection_makes_a_mark_of_its_own() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const MADE: &str = "a new mark";
    const PASSED: &str = "the mark handed on";
    let check = |scan: &Scan| {
        let passed = scan.calls("open_with");
        let made = scan.calls("server_mark");
        let named = scan.stmts().iter().any(|statement| {
            statement.is("let (version, mark) = (version.as_deref(), server::server_mark());")
        });
        first_failing(&[
            (made.len() == 1 && named, MADE),
            (
                passed.len() == 1
                    && passed
                        .expect_one()
                        .last_arg()
                        .is_some_and(|arg| arg.is("&mark")),
                PASSED,
            ),
        ])
    };
    let scan = Scan::of_fn("mod.rs", include_str!("../mod.rs"), "open");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    let fixed = open.replacen("server::server_mark()", "\"gd-\".to_string()", 1);
    flips(&check, &scan, &fixed, "one mark for all", MADE);
    let dropped = open.replacen("&mark)", "\"gd-\")", 1);
    flips(&check, &scan, &dropped, "a mark nobody uses", PASSED);
}

/// The first folder of a `PATH` wins, as it would for opencode itself.
#[tokio::test]
async fn a_picked_servers_program_is_the_first_on_its_path() {
    let folders = [(); 3].map(|()| tempfile::tempdir().unwrap());
    let [first, second, own] = &folders;
    // On Windows the general lookup takes an `.exe` ahead of any script.
    let (script, program) = match cfg!(windows) {
        true => ("gd-tool.cmd", "gd-tool.exe"),
        false => ("gd-tool", "gd-tool"),
    };
    let write = |folder: &tempfile::TempDir, file: &str| {
        let file = folder.path().join(file);
        std::fs::write(&file, "").unwrap();
        file
    };
    let earlier = write(first, script);
    write(second, program);
    let own_one = write(own, program);
    let path = std::env::join_paths([first.path(), second.path()]).unwrap();
    let path = path.to_str().unwrap();
    let mut picked = server("web", "stdio");
    picked.0.command = "gd-tool".into();
    let found = |picked: crate::live::driver::ResolvedMcp, path: Option<String>| async move {
        let whole = server::with_whole_command(&picked, path.as_deref()).await?;
        Some(std::path::PathBuf::from(whole.0.command))
    };
    let of = found(picked.clone(), Some(path.to_string())).await;
    assert_eq!(of, Some(earlier.clone()));
    assert_eq!(found(picked.clone(), None).await, None);
    let mut with_own = |folder: &tempfile::TempDir| {
        picked.0.env = vec![crate::mcp::KeyValue {
            key: "PATH".into(),
            value: folder.path().to_string_lossy().into_owned(),
        }];
        found(picked.clone(), Some(path.to_string()))
    };
    assert_eq!(with_own(own).await, Some(own_one), "its own comes first");
    let empty = tempfile::tempdir().unwrap();
    assert_eq!(with_own(&empty).await, Some(earlier), "then opencode's");
}

#[test]
fn a_password_is_long_and_new_each_time() {
    let (one, two) = (Password::new(), Password::new());
    assert_ne!(one.reveal(), two.reveal());
    assert_eq!(one.reveal().len(), 64);
    assert!(one.reveal().chars().all(|c| c.is_ascii_hexdigit()));
}

#[cfg(windows)]
#[test]
fn without_git_bash_windows_own_powershell_is_named_whole() {
    let shell = server::windows_powershell().unwrap();
    assert!(shell.ends_with("/System32/WindowsPowerShell/v1.0/powershell.exe"));
    assert_eq!(shell.as_bytes()[1], b':');
    let bash = server::git_bash();
    assert_eq!(server::shell(), bash.or(Some(shell)));
}

#[test]
fn a_model_and_effort_are_taken_only_as_the_server_offers_them() {
    let models = Models::read(&serde_json::from_str(&fixture("models.json")).unwrap());
    const DEEP: &str = "opencode/deepseek-v4.1-flash-free";
    let choose = |model: &str, effort: &str| models.choose(model, effort);
    let variant = |choice: Option<Choice>| choice.unwrap().variant;
    assert_eq!(variant(choose(DEEP, "low")).as_deref(), Some("low"));
    assert_eq!(variant(choose(DEEP, "xhigh")).as_deref(), Some("max"));
    assert_eq!(variant(choose(DEEP, "")), None);
    assert!(!choose(DEEP, "").unwrap().effort_ignored);
    assert!(choose(DEEP, "medium").unwrap().effort_ignored);
    assert!(choose("fake/fake", "medium").unwrap().effort_ignored);
    assert_eq!(
        variant(choose(&format!("{DEEP}#high"), "low")).as_deref(),
        Some("high")
    );
    for unknown in ["", "nope/x", "fake", &format!("{DEEP}#nope")] {
        assert!(choose(unknown, "").is_none(), "{unknown}");
    }
    assert_eq!(models.windows[DEEP], Some(200_000));
    let choice = choose(DEEP, "low").unwrap();
    assert!(choice.is(&choice.to_wire()));
    let other = choose(DEEP, "high").unwrap().to_wire();
    assert!(!choice.is(&other) && !choice.is(&Value::Null));
}

#[test]
fn a_frame_may_arrive_in_any_pieces() {
    let party = json!({ "a": "\u{1F389}" }).to_string();
    let stream = format!(": heartbeat\n\ndata: {{\"n\":1}}\r\n\r\ndata:{{\"b\":\ndata: 2}}\n\nevent: x\ndata: {party}\n\ndata: broken\n\ndata: {{\"n\":2}}\n\n");
    let expected = vec![
        json!({ "n": 1 }),
        json!({ "b": 2 }),
        json!({ "a": "\u{1F389}" }),
        json!({ "n": 2 }),
    ];
    for size in 1..stream.len() {
        let mut frames = Frames::default();
        let chunks = stream.as_bytes().chunks(size);
        let events: Vec<Value> = chunks.flat_map(|chunk| frames.push(chunk)).collect();
        assert_eq!(events, expected, "in pieces of {size}");
    }
    // One that is far too long costs only itself.
    let mut frames = Frames::default();
    frames.push(b"data: ");
    for _ in 0..33 {
        assert!(frames.push(&vec![b'x'; 1024 * 1024]).is_empty());
    }
    assert!(frames.push(b"\n\n").is_empty());
    assert_eq!(frames.push(b"data: 1\n\n"), [json!(1)]);
}

#[test]
fn where_a_turn_ends_in_the_conversation() {
    let talk = |kinds: &[&str]| -> Vec<Value> {
        let named = kinds.iter().enumerate();
        named
            .map(|(at, kind)| json!({ "id": at.to_string(), "type": kind }))
            .collect()
    };
    let next = |at: usize| Boundary::Message(at.to_string());
    let (user, says, idle) = ("user", "assistant", "idle");
    let two = [user, says, user, says, idle, user, says, idle];
    // A steer inside the first turn is no boundary.
    assert_eq!(boundary(&talk(&two), Some("3")), next(5));
    assert_eq!(boundary(&talk(&two), Some("6")), Boundary::End);
    assert_eq!(boundary(&talk(&two), None), next(0));
    assert_eq!(boundary(&talk(&two), Some("nope")), Boundary::Unknown);
    assert_eq!(boundary(&[], None), Boundary::End);
    // A turn without an answer is named by its prompt, and a steer may follow that.
    let unanswered = [user, user, idle, user, says, idle];
    assert_eq!(boundary(&talk(&unanswered), Some("0")), next(3));
    // A finished background task begins a turn as a message does.
    let woken = [user, says, idle, "synthetic", says, idle];
    assert_eq!(boundary(&talk(&woken), Some("1")), next(3));
    // From 1.x, without marks, and gone on with in 2.x.
    let older = [user, says, user, says, user, says, idle];
    assert_eq!(boundary(&talk(&older), Some("1")), next(2));
    assert_eq!(boundary(&talk(&older), Some("3")), next(4));
    assert_eq!(boundary(&talk(&[user, says]), Some("1")), Boundary::End);
}

#[test]
fn what_an_opencode_could_do_before_one_runs() {
    let of = |version: &str, access| preview(Agent::Opencode, Some(version), access);
    for access in [Access::Research, Access::Plan, Access::Edit] {
        for old in ["1.19.5", "opencode 2.6.5", "opencode 3.0.0", "what", ""] {
            assert_eq!(of(old, access), not_live(), "{old}");
        }
        assert_eq!(preview(Agent::Opencode, None, access), not_live());
        for live in ["opencode 2.6.6", "opencode 2.7.0", "opencode 2.6.6\n"] {
            let expected = capabilities(access, server::git_bash().is_some());
            assert_eq!(of(live, access), expected, "{live}");
        }
        for bash in [true, false] {
            let got = capabilities(access, bash);
            let edits = access == Access::Edit;
            assert_eq!(got.tasks, edits);
            assert_eq!(got.web, access != Access::Plan);
            let has = |feature: &str| got.notes.iter().any(|note| note.feature == feature);
            assert_eq!(has("tasks"), !got.tasks);
            assert_eq!(has("web"), !got.web);
            assert_eq!(has("askAll"), edits);
            assert_eq!(has("askAll"), has("editFreely"));
            let levels = ["askAll", "editFreely"];
            let unasked = got.notes.iter();
            let unasked = unasked.filter(|note| levels.contains(&note.feature.as_str()));
            for note in unasked {
                let expected = match cfg!(windows) && !bash {
                    true => "opencode doesn't ask about plugins or formatters, yours or this repository's, or about some PowerShell commands that read or write files. With Git for Windows installed, it asks about more of those.",
                    false => "opencode doesn't ask about plugins or formatters, yours or this repository's, or about a `cd` with a redirect, which can create or empty a file.",
                };
                assert_eq!(note.text, expected);
            }
            assert!(!got.access_live && !got.goal && !got.permissions.contains(&Permission::Auto));
        }
    }
}
