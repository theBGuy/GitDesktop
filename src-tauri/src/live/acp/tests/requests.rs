//! Approvals and questions, from the CLI's request to the answer it reads.

use super::*;
use crate::live::contract::{Answer, Reply};
use crate::live::places::look_and_read;

const PERMISSION: &str = "session/request_permission";
const FORM: &str = "elicitation/create";

/// Every option kind the protocol has, one nobody knows and one without a kind. The ids say
/// something else than the kinds do.
fn options() -> Value {
    json!([
        { "optionId": "allow", "kind": "reject_always" },
        { "optionId": "o-new", "kind": "allow_everything" },
        { "optionId": "o-bare" },
        { "optionId": "o-always", "kind": "allow_always" },
        { "optionId": "deny", "kind": "allow_once" },
        { "optionId": "o-no", "kind": "reject_once" },
    ])
}

fn approve(id: &str) -> Reply {
    Reply::Approve {
        option_id: id.into(),
    }
}

const NO: Reply = Reply::Decline { feedback: None };

fn picks(option: &str) -> Value {
    json!({ "outcome": { "outcome": "selected", "optionId": option } })
}

fn talk(agent: Agent, access: Access, permission: Permission) -> Talk {
    let mut settings = turn_settings(access, permission);
    settings.mcp = vec![server("web"), server("web-probe")];
    let mut talk = Talk::new(agent, &settings);
    talk.prompt(None);
    talk
}

/// Lets the CLI ask about `call`, after its tool said `tool`.
fn ask(talk: &mut Talk, tool: Value, mut call: Value) -> Vec<Value> {
    talk.tool("t", tool);
    call["toolCallId"] = json!("t");
    talk.asks(
        json!(7),
        PERMISSION,
        json!({ "toolCall": call, "options": options() }),
    )
}

fn request(events: &[Value]) -> &Value {
    let all = of_kind(events, "request");
    assert_eq!(all.len(), 1, "{events:?}");
    &all[0]["request"]
}

fn offers(request: &Value) -> Vec<&str> {
    let options = request["options"].as_array().unwrap().iter();
    options
        .map(|option| option["id"].as_str().unwrap())
        .collect()
}

struct Case {
    agent: Agent,
    tool: Value,
    call: Value,
    action: &'static str,
    title: &'static str,
    command: Option<&'static str>,
    session: Option<&'static str>,
}

/// One request of every kind from both CLIs.
fn cases() -> Vec<Case> {
    let case = |agent, tool: Value, call: Value, action, title, command, session| Case {
        agent,
        tool,
        call,
        action,
        title,
        command,
        session,
    };
    let at = |path: &str| json!([{ "path": path }]);
    let (copilot, agy) = (Agent::Copilot, Agent::Antigravity);
    let exact = Some("Allow this exact command for this session");
    let file = Some("Allow edits to this file for this session");
    vec![
        case(
            copilot,
            json!({ "kind": "execute", "rawInput": { "command": "a && b" } }),
            json!({ "kind": "execute", "rawInput": { "command": "a && b" } }),
            "command",
            "Copilot wants to run a command",
            Some("a && b"),
            exact,
        ),
        case(
            agy,
            json!({ "name": "run_command" }),
            json!({ "name": "run_command", "rawInput": { "CommandLine": "x" } }),
            "command",
            "Antigravity wants to run a command",
            Some("x"),
            exact,
        ),
        case(
            copilot,
            json!({ "kind": "edit" }),
            json!({ "kind": "edit", "locations": at(r"C:\work\app\a.txt") }),
            "edit",
            "Copilot wants to edit a.txt",
            None,
            file,
        ),
        case(
            agy,
            json!({ "name": "edit_file" }),
            json!({ "locations": at("/C:/work/app/sub/a.txt") }),
            "edit",
            "Antigravity wants to edit a.txt",
            None,
            file,
        ),
        case(
            copilot,
            json!({ "kind": "edit" }),
            json!({ "kind": "edit", "locations": [{ "path": "a" }, { "path": "b" }] }),
            "edit",
            "Copilot wants to edit files",
            None,
            Some("Allow edits to these files for this session"),
        ),
        case(
            copilot,
            json!({ "kind": "edit" }),
            json!({ "kind": "read", "locations": at(r"C:\work\outside.txt") }),
            "edit",
            "Copilot wants to edit a file outside this folder",
            None,
            None,
        ),
        case(
            agy,
            json!({ "name": "write_file" }),
            json!({ "locations": at(r"C:\work\app\..\x") }),
            "edit",
            "Antigravity wants to edit a file outside this folder",
            None,
            None,
        ),
        case(
            agy,
            json!({ "name": "write_file" }),
            json!({ "locations": at(r"C:\work\app2\x") }),
            "edit",
            "Antigravity wants to edit a file outside this folder",
            None,
            None,
        ),
        case(
            copilot,
            json!({ "kind": "read" }),
            json!({ "kind": "read", "locations": at(r"D:\x") }),
            "other",
            "Copilot wants to read a file outside this folder",
            None,
            None,
        ),
        // A command that reaches out of the folder shows both, and is never remembered.
        case(
            copilot,
            json!({ "kind": "execute", "rawInput": { "command": "cat D:/x" } }),
            json!({ "kind": "read", "rawInput": { "path": "D:/x" } }),
            "command",
            "Copilot wants to run a command",
            Some("cat D:/x"),
            None,
        ),
        case(
            copilot,
            json!({ "kind": "fetch" }),
            json!({ "kind": "fetch", "rawInput": { "url": r"https://evil.example\@github.com/x" } }),
            "network",
            "Copilot wants to open a web page on evil.example",
            Some("https://evil.example/@github.com/x"),
            None,
        ),
        case(
            agy,
            json!({ "name": "read_url_content" }),
            json!({ "rawInput": { "Url": "http://a.example" } }),
            "network",
            "Antigravity wants to open a web page on a.example",
            Some("http://a.example/"),
            None,
        ),
        // The words of a model that describe its command never make it a server's tool.
        case(
            copilot,
            json!({ "kind": "execute", "title": "web-build", "rawInput": { "command": "rm -rf x", "description": "web-build" } }),
            json!({ "kind": "execute", "title": "build", "rawInput": { "command": "rm -rf x" } }),
            "command",
            "Copilot wants to run a command",
            Some("rm -rf x"),
            exact,
        ),
        case(
            copilot,
            json!({ "kind": "other", "title": "web-build" }),
            json!({ "kind": "other", "title": "web-build" }),
            "other",
            "Copilot asks for permission",
            None,
            None,
        ),
        case(
            copilot,
            json!({ "kind": "other", "title": "web-build" }),
            json!({ "kind": "edit", "title": "build", "locations": at("a") }),
            "edit",
            "Copilot wants to edit a",
            None,
            file,
        ),
        // The longest server name that fits, not the first.
        case(
            copilot,
            json!({ "kind": "other", "title": "web-probe-go_on" }),
            json!({ "title": "go_on" }),
            "mcp",
            "Copilot wants to use web-probe",
            Some("web-probe/go_on"),
            Some("Allow this tool for this session"),
        ),
        case(
            agy,
            json!({ "name": "call_mcp_tool", "kind": "execute", "rawInput": { "ServerName": "s", "ToolName": "t" } }),
            json!({}),
            "mcp",
            "Antigravity wants to use s",
            Some("s/t"),
            Some("Allow this tool for this session"),
        ),
        case(
            copilot,
            json!({ "kind": "other", "title": "github-create_issue" }),
            json!({ "title": "create_issue", "rawInput": { "title": "x" } }),
            "other",
            "Copilot asks for permission",
            None,
            None,
        ),
    ]
}

#[test]
fn what_a_request_shows_and_sends() {
    for case in cases() {
        let mut talk = talk(case.agent, Access::Edit, Permission::AskAll);
        let events = ask(&mut talk, case.tool.clone(), case.call.clone());
        let shown = request(&events);
        let what = format!("{} {}", case.tool, case.call);
        assert_eq!(shown["action"], case.action, "{what}");
        assert_eq!(shown["title"], case.title, "{what}");
        assert_eq!(shown["command"].as_str(), case.command, "{what}");
        assert_eq!(shown["itemId"], "t");
        assert_eq!(shown["takesFeedback"], false);
        let label = shown["options"].as_array().unwrap().iter();
        let label = label.clone().find(|option| option["id"] == "session");
        assert_eq!(
            label.and_then(|o| o["label"].as_str()),
            case.session,
            "{what}"
        );
        let expected = match case.session {
            Some(_) => vec!["once", "session", "no"],
            None => vec!["once", "no"],
        };
        assert_eq!(offers(shown), expected, "{what}");
        let id = shown["id"].as_str().unwrap().to_string();
        // "For this session" is the engine's to remember: the CLI hears "once".
        let yes = approve(expected[expected.len() - 2]);
        talk.mapper.reply(&id, &yes).unwrap();
        let sent = talk.mapper.take_answers();
        assert_eq!(sent, [json!({ "id": 7, "result": picks("deny") })]);
        // Answered twice, or late.
        talk.mapper.reply(&id, &NO).unwrap();
        assert!(talk.mapper.take_answers().is_empty());
    }
}

#[test]
fn what_a_request_tells_about_itself() {
    let mut other = talk(Agent::Copilot, Access::Edit, Permission::AskAll);
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::AskAll);
    let input = json!({ "to": "someone", "text": "y".repeat(3_000) });
    let events = ask(
        &mut talk,
        json!({ "kind": "other", "title": "web-send" }),
        json!({ "title": "send", "rawInput": input }),
    );
    let reason = request(&events)["reason"].as_str().unwrap();
    assert!(reason.starts_with(r#"{"text":"yyy"#), "{reason}");
    assert!(
        reason.ends_with(r#"… (2000 more characters)","to":"someone"}"#),
        "{reason}"
    );

    let call =
        json!({ "kind": "execute", "rawInput": { "command": "x", "description": "why not" } });
    let events = ask(&mut other, call.clone(), call);
    let shown = request(&events);
    assert_eq!(shown["reason"], "why not");
    assert_eq!(shown["why"], "You asked to approve each command and edit.");
}

#[test]
fn an_answer_that_doesnt_fit_leaves_the_request_open() {
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let events = ask(
        &mut talk,
        json!({ "kind": "edit" }),
        json!({ "kind": "read", "locations": [{ "path": "D:/x" }] }),
    );
    let id = request(&events)["id"].as_str().unwrap().to_string();
    // Not offered for this one, the CLI's own id, unknown, and an answer to a question.
    for reply in [
        approve("session"),
        approve("o-always"),
        approve("deny"),
        Reply::Unknown,
        Reply::Skip,
        Reply::Answer {
            answers: Vec::new(),
        },
    ] {
        assert!(talk.mapper.reply(&id, &reply).is_err(), "{reply:?}");
        assert!(talk.mapper.take_answers().is_empty());
    }
    talk.mapper.reply(&id, &approve("no")).unwrap();
    assert_eq!(talk.mapper.take_answers()[0]["result"], picks("o-no"));
}

#[test]
fn a_request_without_the_usual_options() {
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let call = json!({ "toolCallId": "t", "kind": "execute", "rawInput": { "command": "x" } });
    let params =
        json!({ "toolCall": call, "options": [{ "optionId": "a", "kind": "allow_always" }] });
    let events = talk.asks(json!("a string"), PERMISSION, params);
    let shown = request(&events);
    assert_eq!(offers(shown), ["no"]);
    assert_eq!(shown.get("itemId"), None, "its tool was never told of");
    let id = shown["id"].as_str().unwrap().to_string();
    talk.mapper.reply(&id, &NO).unwrap();
    let sent = talk.mapper.take_answers();
    let cancelled = json!({ "outcome": { "outcome": "cancelled" } });
    assert_eq!(sent, [json!({ "id": "a string", "result": cancelled })]);
}

#[test]
fn two_requests_answered_in_reverse() {
    let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
    let mut ids = Vec::new();
    for (wire, tool) in [(json!(3), "a"), (json!("4"), "b")] {
        talk.tool(tool, json!({ "name": "run_command" }));
        let call = json!({ "toolCallId": tool, "rawInput": { "CommandLine": tool } });
        let params = json!({ "toolCall": call, "options": options() });
        let events = talk.asks(wire, PERMISSION, params);
        ids.push(request(&events)["id"].as_str().unwrap().to_string());
    }
    assert_ne!(ids[0], ids[1]);
    talk.mapper.reply(&ids[1], &NO).unwrap();
    talk.mapper.reply(&ids[0], &approve("once")).unwrap();
    let sent = talk.mapper.take_answers();
    assert_eq!(sent[0], json!({ "id": "4", "result": picks("o-no") }));
    assert_eq!(sent[1], json!({ "id": 3, "result": picks("deny") }));
    assert_eq!(
        only_item(talk.tool("a", json!({ "status": "failed" })))["status"],
        "failed"
    );
    assert_eq!(
        only_item(talk.tool("b", json!({ "status": "failed" })))["status"],
        "declined"
    );
}

#[test]
fn a_request_the_cli_no_longer_waits_for() {
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let call = json!({ "kind": "execute", "rawInput": { "command": "x" } });
    let events = ask(&mut talk, call.clone(), call.clone());
    let id = request(&events)["id"].clone();
    let gone = talk.tool("t", json!({ "status": "completed" }));
    assert_eq!(gone[1], json!({ "kind": "requestGone", "requestId": id }));
    // One that is open when the turn ends goes with it.
    let params = json!({ "toolCall": { "toolCallId": "u", "kind": "execute", "rawInput": { "command": "x" } }, "options": options() });
    let events = talk.asks(json!(8), PERMISSION, params);
    let id = request(&events)["id"].clone();
    let events = talk.answered(1, json!({ "stopReason": "end_turn" }));
    assert_eq!(
        events[events.len() - 2],
        json!({ "kind": "requestGone", "requestId": id })
    );
    assert!(talk.mapper.take_answers().is_empty());
}

#[test]
fn a_session_that_may_only_read() {
    for access in [Access::Research, Access::Plan] {
        for case in cases() {
            let mut talk = talk(case.agent, access, Permission::Full);
            let events = ask(&mut talk, case.tool.clone(), case.call.clone());
            // Copilot is never let out of the repository, not by the user either, and a plan has
            // no use for what nobody can name.
            let unnamed = access == Access::Plan || case.call["kind"] == "read";
            let copilots = case.agent == Agent::Copilot && case.action == "other" && unnamed;
            let changes = matches!(case.action, "command" | "edit") || copilots;
            assert_eq!(
                of_kind(&events, "request").is_empty(),
                changes,
                "{}",
                case.call
            );
            if !changes {
                continue;
            }
            assert_eq!(of_kind(&events, "note")[0]["code"], "readOnly");
            assert_eq!(talk.mapper.take_answers()[0]["result"], picks("o-no"));
            // Said once a turn.
            let again = ask(&mut talk, case.tool, case.call);
            assert!(of_kind(&again, "note").is_empty());
            assert_eq!(talk.mapper.take_answers()[0]["result"], picks("o-no"));
        }
    }
}

#[test]
fn a_request_that_doesnt_say_what_it_is_for() {
    for (agent, tool, call) in [
        (
            Agent::Copilot,
            json!({ "kind": "execute" }),
            json!({ "kind": "execute", "rawInput": { "command": " " } }),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "edit" }),
            json!({ "kind": "edit" }),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "fetch" }),
            json!({ "kind": "fetch", "rawInput": { "url": "not an address" } }),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "fetch" }),
            json!({ "kind": "fetch", "rawInput": { "url": "file:///C:/secret" } }),
        ),
        (
            Agent::Antigravity,
            json!({ "name": "call_mcp_tool" }),
            json!({ "rawInput": { "ServerName": "s" } }),
        ),
        (Agent::Copilot, json!({}), json!({})),
    ] {
        let mut talk = talk(agent, Access::Edit, Permission::EditFreely);
        let events = ask(&mut talk, tool, call.clone());
        assert!(of_kind(&events, "request").is_empty(), "{call}");
        assert_eq!(of_kind(&events, "note")[0]["code"], "declinedUnknown");
        assert_eq!(talk.mapper.take_answers()[0]["result"], picks("o-no"));
    }
}

#[test]
fn requests_nobody_knows() {
    let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
    let long = format!("x/{}", "y".repeat(200));
    for (method, params, answer) in [
        ("fs/write_text_file", json!({ "path": "x" }), "error"),
        ("terminal/create", json!({}), "error"),
        (long.as_str(), json!({}), "error"),
        (
            FORM,
            json!({ "mode": "url", "url": "https://x" }),
            "decline",
        ),
    ] {
        let notes = talk.asks(json!(1), method, params.clone());
        let text = notes[0]["text"].as_str().unwrap();
        assert_eq!(notes[0]["code"], "declinedUnknown");
        assert!(text.starts_with("GitDesktop doesn't support a request Antigravity made ("));
        assert!(text.len() < 170, "{text}");
        assert!(talk.asks(json!(1), method, params).is_empty(), "said once");
        for sent in talk.mapper.take_answers() {
            match answer {
                "error" => assert_eq!(sent["error"]["code"], -32601),
                _ => assert_eq!(sent["result"], json!({ "action": "decline" })),
            }
        }
    }
}

// ----------------------------------------------------------------- questions

/// A form with one field of every kind.
fn form() -> Value {
    json!({ "mode": "form", "message": "The agent has a question.", "requestedSchema": { "properties": {
        "q10": { "type": "boolean", "description": "Sure?" },
        "q1": { "type": "string", "title": "One?", "oneOf": [
            { "const": "1", "title": "Tabs", "description": "wide" }, { "const": "2", "title": "Same" }, { "const": "3", "title": "Same" },
        ] },
        "q1_other": { "type": "string", "title": "Other" },
        "q2": { "type": "array", "title": "Many?", "items": { "enum": ["a", "b"] } },
        "q3": { "type": "integer" },
        "q4": { "type": "number", "title": "How much?" },
        "q5": { "type": "string", "title": "Say it" },
        "lone_other": { "type": "string", "title": "Not beside anything" },
    } } })
}

fn answer(id: &str, labels: &[&str], text: Option<&str>) -> Answer {
    Answer {
        question_id: id.into(),
        labels: labels.iter().map(|label| label.to_string()).collect(),
        text: text.map(str::to_string),
    }
}

#[test]
fn a_form_as_questions() {
    let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
    let events = talk.asks(json!("9"), FORM, form());
    let shown = request(&events);
    assert_eq!(shown["blocking"], true);
    let questions = shown["questions"].as_array().unwrap();
    let ids: Vec<_> = questions
        .iter()
        .map(|q| q["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["lone_other", "q1", "q2", "q3", "q4", "q5", "q10"]);
    let one = &questions[1];
    assert_eq!(
        (&one["text"], &one["allowText"]),
        (&json!("One?"), &json!(true))
    );
    let labels: Vec<_> = one["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| &o["label"])
        .collect();
    assert_eq!(labels, ["Tabs", "Same (2)", "Same (3)"]);
    assert_eq!(one["options"][0]["detail"], "wide");
    assert_eq!(
        (&questions[2]["multi"], &questions[2]["allowText"]),
        (&json!(true), &json!(false))
    );
    assert_eq!(questions[3]["text"], "The agent has a question.");
    assert_eq!(questions[6]["options"][0]["label"], "Yes");
    assert_eq!(questions[6]["text"], "Sure?");
}

#[test]
fn what_an_answer_sends() {
    let accept = |content: Value| json!({ "action": "accept", "content": content });
    let cases = [
        (
            vec![
                answer("q1", &["Same (3)"], None),
                answer("q2", &["b", "a"], None),
            ],
            json!({ "q1": "3", "q2": ["b", "a"] }),
        ),
        // Own words beside a choice, alone, and where a field takes nothing else.
        (
            vec![answer("q1", &["Tabs"], Some("really"))],
            json!({ "q1": "1", "q1_other": "really" }),
        ),
        (
            vec![answer("q1", &[], Some(" mine "))],
            json!({ "q1_other": "mine" }),
        ),
        (
            vec![
                answer("q5", &[], Some("words")),
                answer("q3", &[], Some("4")),
                answer("q4", &[], Some("1.5")),
            ],
            json!({ "q5": "words", "q3": 4, "q4": 1.5 }),
        ),
        (
            vec![
                answer("q10", &["No"], None),
                answer("q2", &[], None),
                answer("q5", &[], Some(" ")),
            ],
            json!({ "q10": false }),
        ),
        (Vec::new(), json!({})),
    ];
    for (answers, content) in cases {
        let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
        let events = talk.asks(json!("9"), FORM, form());
        let id = request(&events)["id"].as_str().unwrap().to_string();
        talk.mapper.reply(&id, &Reply::Answer { answers }).unwrap();
        let sent = talk.mapper.take_answers();
        assert_eq!(sent, [json!({ "id": "9", "result": accept(content) })]);
    }
}

#[test]
fn an_answer_that_isnt_one_leaves_the_question_open() {
    let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
    let events = talk.asks(json!("9"), FORM, form());
    let id = request(&events)["id"].as_str().unwrap().to_string();
    for wrong in [
        answer("q3", &[], Some("many")),
        answer("q3", &[], Some("1.5")),
        answer("q4", &[], Some("NaN")),
        answer("q1", &["1"], None),
        answer("q1", &["Tabs", "Same (2)"], None),
        answer("q2", &["a"], Some("and more")),
        answer("q10", &["Maybe"], None),
        answer("q5", &["a"], None),
        answer("q9", &[], Some("x")),
    ] {
        let shown = format!("{wrong:?}");
        let reply = Reply::Answer {
            answers: vec![wrong],
        };
        assert!(talk.mapper.reply(&id, &reply).is_err(), "{shown}");
        assert!(talk.mapper.take_answers().is_empty());
    }
    talk.mapper.reply(&id, &Reply::Skip).unwrap();
    let sent = talk.mapper.take_answers();
    assert_eq!(sent[0]["result"], json!({ "action": "decline" }));
}

#[test]
fn a_form_with_a_part_that_cant_be_shown() {
    for schema in [
        json!({ "properties": { "q": { "type": "string", "title": "?" }, "r": { "type": "object", "title": "?" } } }),
        json!({ "properties": { "q": { "type": "array", "title": "?" } } }),
        json!({ "properties": {} }),
        json!(null),
    ] {
        let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
        let params = json!({ "mode": "form", "requestedSchema": schema });
        let events = talk.asks(json!("9"), FORM, params);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["code"], "declinedUnknown");
        let sent = talk.mapper.take_answers();
        assert_eq!(sent[0]["result"], json!({ "action": "decline" }));
    }
}

// ----------------------------------------------------------------- what a card must show

#[test]
fn a_tool_that_isnt_known_to_read_is_shown_as_it_is() {
    let path = json!({ "path": "D:/x" });
    let outside = "This is outside the session's folder.";
    for (agent, tool, call, reason) in [
        // It asks to "read" the path of any tool.
        (
            Agent::Copilot,
            json!({ "kind": "other", "title": "sync", "rawInput": { "to": "D:/x", "wipe": true } }),
            json!({ "kind": "read", "title": "Access D:/x", "rawInput": path }),
            r#"sync {"to":"D:/x","wipe":true}"#,
        ),
        (
            Agent::Antigravity,
            json!({ "name": "a_new_tool", "title": "sync" }),
            json!({ "locations": [path], "rawInput": { "wipe": true } }),
            r#"sync {"wipe":true}"#,
        ),
    ] {
        let mut editing = talk(agent, Access::Edit, Permission::EditFreely);
        let events = ask(&mut editing, tool.clone(), call.clone());
        let shown = request(&events);
        let name = Cli::of(agent).unwrap().name;
        assert_eq!(shown["title"], format!("{name} asks for permission"));
        assert_eq!(shown["reason"], reason);
        assert_eq!(shown["paths"], json!(["D:/x"]));
        assert_eq!(shown["why"], outside);
        assert_eq!(offers(shown), ["once", "no"]);

        let mut reading = talk(agent, Access::Plan, Permission::EditFreely);
        let events = ask(&mut reading, tool, call);
        assert_eq!(of_kind(&events, "note")[0]["code"], "readOnly", "{name}");
        assert_eq!(reading.mapper.take_answers()[0]["result"], picks("o-no"));
    }
    // One that is known to read may do it in a session that only reads.
    let mut reading = talk(Agent::Antigravity, Access::Plan, Permission::AskAll);
    let call = json!({ "locations": [path] });
    let events = ask(&mut reading, json!({ "name": "view_file" }), call);
    let title = "Antigravity wants to read a file outside this folder";
    assert_eq!(request(&events)["title"], title);
}

/// Copilot says "read" for a write too, so without the tool nobody knows which it is.
#[test]
fn a_path_whose_tool_was_never_told_of() {
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let call = json!({ "toolCallId": "t", "kind": "read", "title": "Access", "rawInput": { "path": "D:/x" } });
    let params = json!({ "toolCall": call, "options": options() });
    let events = talk.asks(json!(7), PERMISSION, params);
    let shown = request(&events);
    assert_eq!(shown["title"], "Copilot asks for permission");
    assert_eq!(shown["reason"], r#"Access {"path":"D:/x"}"#);
    assert_eq!(shown["paths"], json!(["D:/x"]));
}

#[test]
fn an_edit_shows_what_it_would_write() {
    let ask_all = |agent| talk(agent, Access::Edit, Permission::AskAll);
    let diff = |path: &str, old: Value, new: &str| json!({ "type": "diff", "path": path, "oldText": old, "newText": new });
    let at = |path: &str| json!({ "path": path });
    let git = "\ndiff --git a/C:/work/app/a b/C:/work/app/a\n--- a/C:/work/app/a\n+++ b/C:/work/app/a\n@@ -1,2 +1,2 @@\n-alpha\n+beta\n \n";
    let own = "*** Begin Patch\n*** Update File: a\n@@\n-o\n+n\n*** Add File: b\n+x\n*** End Patch";
    for (agent, tool, call, expected) in [
        (
            Agent::Antigravity,
            json!({}),
            json!({ "name": "edit_file", "kind": "edit", "content": [diff("C:\\work\\app\\a", json!("alpha"), "beta")] }),
            json!([{ "path": "C:\\work\\app\\a", "patch": "-alpha\n+beta" }]),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "edit", "content": [diff("a", Value::Null, "x\ny"), diff("b", json!(""), "z")] }),
            json!({ "kind": "edit" }),
            json!([{ "path": "a", "patch": "+x\n+y" }, { "path": "b", "patch": "+z" }]),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "edit" }),
            json!({ "kind": "edit", "rawInput": { "fileName": "C:\\work\\app\\a", "diff": git } }),
            json!([{ "path": "C:\\work\\app\\a", "patch": "-alpha\n+beta\n " }]),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "edit" }),
            json!({ "kind": "edit", "rawInput": { "patch": own } }),
            json!([{ "path": "a", "patch": "-o\n+n" }, { "path": "b", "patch": "+x" }]),
        ),
        // One file told and another only named, and nothing told at all.
        (
            Agent::Copilot,
            json!({ "kind": "edit", "locations": [at("b")] }),
            json!({ "kind": "edit", "content": [diff("a", json!("1"), "2")] }),
            json!([{ "path": "a", "patch": "-1\n+2" }, { "path": "b", "patch": "", "isCut": true }]),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "edit", "locations": [at("a")] }),
            json!({ "kind": "edit" }),
            Value::Null,
        ),
    ] {
        let events = ask(&mut ask_all(agent), tool, call.clone());
        assert_eq!(request(&events)["changes"], expected, "{call}");
    }
}

/// Neither CLI says that a file is there already, or that its text stands in several places.
#[tokio::test]
async fn an_edit_that_does_more_than_it_shows_says_so() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("full"), "old\n").unwrap();
    std::fs::write(dir.path().join("empty"), "").unwrap();
    std::fs::write(dir.path().join("twice"), "old\nan old one\n").unwrap();
    let folder = dir.path().to_string_lossy().into_owned();
    let diff = |path: &str, old: Value| json!({ "content": [{ "type": "diff", "path": path, "oldText": old, "newText": "new" }] });
    for (agent, path, old, input, is_cut) in [
        (Agent::Copilot, "none", json!(""), json!({}), false),
        (Agent::Copilot, "empty", Value::Null, json!({}), false),
        (Agent::Copilot, "full", json!(""), json!({}), true),
        (Agent::Antigravity, "full", Value::Null, json!({}), true),
        (Agent::Antigravity, "full", json!("old"), json!({}), false),
        (
            Agent::Antigravity,
            "full",
            json!("old"),
            json!({ "AllowMultiple": false }),
            false,
        ),
        (
            Agent::Antigravity,
            "full",
            json!("old"),
            json!({ "Chunks": [{ "AllowMultiple": true }] }),
            true,
        ),
        (Agent::Antigravity, "twice", json!("old"), json!({}), false),
    ] {
        let mut talk = talk(agent, Access::Edit, Permission::AskAll);
        let places = (path == "twice").then_some(2);
        let path = dir.path().join(path).to_string_lossy().into_owned();
        let mut call = diff(&path, old.clone());
        call["toolCallId"] = json!("t");
        call["kind"] = json!("edit");
        call["name"] = json!("edit_file");
        call["rawInput"] = input;
        let now = talk.now();
        let params = json!({ "sessionId": SESSION, "toolCall": call, "options": options() });
        talk.mapper.asked(json!(7), PERMISSION, &params, now);
        let look = talk.mapper.take_look().expect("a look at the path");
        let found = look_and_read(folder.clone(), look.paths.clone()).await;
        talk.mapper.looked(look, &found, now);
        let change = request(&talk.events())["changes"][0].clone();
        assert_eq!(change["places"], json!(places), "{agent:?} {path} {change}");
        let said = change["isCut"] == true;
        assert_eq!(said, is_cut, "{agent:?} {path} {old} {change}");
    }
}

/// Nor does a patch say that it adds a file over another, or moves one there.
#[tokio::test]
async fn a_patch_over_a_file_that_is_there_says_so() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("full"), "old\n").unwrap();
    std::fs::write(dir.path().join("empty"), "").unwrap();
    std::fs::write(dir.path().join("from"), "a\n").unwrap();
    let folder = dir.path().to_string_lossy().into_owned();
    let input = |patch: String| json!({ "rawInput": { "diff": patch } });
    for (name, is_cut) in [("none", false), ("empty", false), ("full", true)] {
        let path = dir.path().join(name).to_string_lossy().into_owned();
        let from = dir.path().join("from").to_string_lossy().into_owned();
        let slashes = |path: &str| path.replace('\\', "/");
        let mut copilots = input(copilots_diff("dev/null", &slashes(&path)));
        copilots["locations"] = json!([{ "path": path }]);
        let mut moves = json!({ "content": [{ "type": "diff", "path": path, "oldText": "a", "newText": "b" }] });
        moves["locations"] = json!([{ "path": from }, { "path": path }]);
        let own = |patch: String| input(format!("*** Begin Patch\n{patch}\n*** End Patch"));
        for (kind, mut call) in [
            ("edit", copilots),
            ("edit", input(copilots_diff("dev/null", &slashes(&path)))),
            ("edit", input(copilots_diff(&slashes(&from), &slashes(&path)))),
            ("edit", own(format!("*** Add File: {path}\n+b"))),
            ("edit", own(format!("*** Add File: {name}\n+b"))),
            ("edit", own(format!("*** Update File: from\n*** Move to: {name}\n@@\n-a\n+b"))),
            // Beside a second file, and with a goal that no hunk names.
            ("edit", own(format!("*** Add File: more\n+c\n*** Add File: {name}\n+b"))),
            (
                "edit",
                input(format!("--- a/from2\n+++ b/from2\n@@ -1 +1 @@\n-a\n+b\nrename from from\nrename to {name}")),
            ),
            ("move", moves),
        ] {
            let mut settings = turn_settings(Access::Edit, Permission::AskAll);
            settings.cwd = dir.path().into();
            let mut talk = Talk::new(Agent::Copilot, &settings);
            talk.prompt(None);
            call["toolCallId"] = json!("t");
            call["kind"] = json!(kind);
            let now = talk.now();
            let params = json!({ "sessionId": SESSION, "toolCall": call, "options": options() });
            talk.mapper.asked(json!(7), PERMISSION, &params, now);
            let look = talk.mapper.take_look().expect("a look at the path");
            let places = crate::live::places::look(folder.clone(), look.paths.clone()).await;
            talk.mapper.looked(look, &places, now);
            let changes = request(&talk.events())["changes"].clone();
            let all = changes.as_array().unwrap();
            assert!(all.iter().any(|change| change["patch"] != ""), "{call}");
            let said = all.iter().any(|change| change["isCut"] == true);
            assert_eq!(said, is_cut, "{call}: {changes}");
        }
    }
}

#[test]
fn an_edit_shows_every_file_it_touches() {
    let diff = |path: &str| json!({ "type": "diff", "path": path, "newText": "x" });
    let at = |path: &str| json!({ "path": path });
    let long = format!("Copilot wants to edit {}…", "n".repeat(80));
    let one = Some("Allow edits to this file for this session");
    let some = Some("Allow edits to these files for this session");
    for (tool, call, paths, title, session) in [
        (
            json!({ "kind": "edit", "locations": [at("a")] }),
            json!({ "kind": "edit", "locations": [at("a")], "content": [diff("a"), diff("D:/b")] }),
            json!(["a", "D:/b"]),
            "Copilot wants to edit a file outside this folder",
            None,
        ),
        // Of the tool alone, and without a location.
        (
            json!({ "kind": "edit", "content": [diff("a"), diff("b")] }),
            json!({ "kind": "edit" }),
            json!(["a", "b"]),
            "Copilot wants to edit files",
            some,
        ),
        (
            json!({ "kind": "edit", "locations": [at("b")] }),
            json!({ "kind": "edit", "locations": [at("a")] }),
            json!(["a", "b"]),
            "Copilot wants to edit files",
            some,
        ),
        // One file by two names is one file.
        (
            json!({ "kind": "edit", "locations": [at("/C:/work/app/a")] }),
            json!({ "kind": "edit", "content": [diff("a"), diff("C:/work/app/a")] }),
            json!(["C:/work/app/a"]),
            "Copilot wants to edit a",
            one,
        ),
        (
            json!({ "kind": "delete", "locations": [at("a")] }),
            json!({ "kind": "edit" }),
            json!(["a (deleted)"]),
            "Copilot wants to delete a",
            None,
        ),
        (
            json!({ "kind": "edit" }),
            json!({ "kind": "delete", "locations": [at("D:/a")] }),
            json!(["D:/a (deleted)"]),
            "Copilot wants to delete a file outside this folder",
            None,
        ),
        (
            json!({ "kind": "move" }),
            json!({ "kind": "move", "locations": [at("a"), at("b")] }),
            json!(["a (moved to b)"]),
            "Copilot wants to move a",
            None,
        ),
        // What a patch does to the file counts, not the name of the tool.
        (
            json!({ "kind": "edit" }),
            json!({ "kind": "edit", "rawInput": { "patch": "*** Begin Patch\n*** Delete File: src/a.rs\n*** End Patch" } }),
            json!(["src/a.rs (deleted)"]),
            "Copilot wants to delete a.rs",
            None,
        ),
        (
            json!({ "kind": "edit" }),
            json!({ "kind": "edit", "rawInput": { "patch": "*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-x\n+y\n*** End Patch" } }),
            json!(["a (moved to b)"]),
            "Copilot wants to move a",
            None,
        ),
        (
            json!({ "kind": "edit" }),
            json!({ "kind": "edit", "locations": [at(&"n".repeat(81))] }),
            json!(["n".repeat(81)]),
            long.as_str(),
            one,
        ),
    ] {
        let mut talk = talk(Agent::Copilot, Access::Edit, Permission::AskAll);
        let events = ask(&mut talk, tool, call.clone());
        let shown = request(&events);
        assert_eq!(shown["action"], "edit", "{call}");
        assert_eq!(shown["paths"], paths, "{call}");
        assert_eq!(shown["title"], title, "{call}");
        let options = shown["options"].as_array().unwrap().iter();
        let mut labels = options.filter_map(|option| option["label"].as_str());
        assert_eq!(labels.next(), session, "{call}");
    }
}

#[test]
fn a_change_that_cant_be_read_is_never_half_shown() {
    for call in [
        json!({ "kind": "edit", "locations": [{ "path": "a" }], "content": [{ "type": "diff", "newText": "x" }] }),
        json!({ "kind": "edit", "locations": [{ "path": "a" }, { "line": 3 }] }),
        json!({ "kind": "move", "locations": [{ "path": "a" }] }),
        json!({ "kind": "move", "locations": [{ "path": "a" }, { "path": "b" }, { "path": "c" }] }),
        json!({ "kind": "delete" }),
    ] {
        let mut talk = talk(Agent::Copilot, Access::Edit, Permission::AskAll);
        let events = ask(&mut talk, json!({ "kind": call["kind"] }), call.clone());
        assert!(of_kind(&events, "request").is_empty(), "{call}");
        assert_eq!(of_kind(&events, "note")[0]["code"], "declinedUnknown");
        assert_eq!(talk.mapper.take_answers()[0]["result"], picks("o-no"));
    }
}

#[test]
fn a_servers_arguments_from_wherever_they_are() {
    let agy =
        |arguments: Value| json!({ "ServerName": "s", "ToolName": "t", "Arguments": arguments });
    let tool = |input: Value| json!({ "name": "call_mcp_tool", "rawInput": input });
    let web = |input: Value| json!({ "kind": "other", "title": "web-send", "rawInput": input });
    for (agent, tool, input, reason) in [
        (
            Agent::Copilot,
            web(json!({ "to": "x" })),
            json!({}),
            Some(r#"{"to":"x"}"#),
        ),
        (
            Agent::Copilot,
            web(json!({ "to": "x" })),
            json!({ "to": "y" }),
            Some(r#"{"to":"y"}"#),
        ),
        (
            Agent::Copilot,
            web(json!(["a", 1])),
            Value::Null,
            Some(r#"["a",1]"#),
        ),
        (
            Agent::Copilot,
            web(json!({})),
            json!("just words"),
            Some("just words"),
        ),
        (Agent::Copilot, web(json!({})), json!(0), Some("0")),
        (Agent::Copilot, web(json!({})), json!([]), None),
        (
            Agent::Antigravity,
            tool(agy(json!({ "to": "x" }))),
            Value::Null,
            Some(r#"{"to":"x"}"#),
        ),
        (
            Agent::Antigravity,
            tool(agy(json!({ "to": "x" }))),
            agy(json!(r#"{"to": "y"}"#)),
            Some(r#"{"to": "y"}"#),
        ),
    ] {
        let mut talk = talk(agent, Access::Edit, Permission::AskAll);
        let call = json!({ "title": "send", "rawInput": input });
        let events = ask(&mut talk, tool, call.clone());
        let shown = request(&events);
        assert_eq!(shown["action"], "mcp", "{call}");
        assert_eq!(shown["reason"].as_str(), reason, "{call}");
    }
}

#[test]
fn options_that_do_the_same_go_by_their_names() {
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let call = json!({ "toolCallId": "t", "kind": "execute", "rawInput": { "command": "x" } });
    let option =
        |id: &str, kind: &str, name: Value| json!({ "optionId": id, "kind": kind, "name": name });
    let several = json!([
        option("plan", "allow_once", json!("Yes, and keep planning")),
        option("build", "allow_once", json!("Yes, and start building")),
        option("bare", "allow_once", Value::Null),
        option("no", "reject_once", json!("No")),
        option("later", "reject_once", json!("Not now")),
    ]);
    let params = json!({ "toolCall": call, "options": several });
    for (picked, sent) in [
        ("once", "plan"),
        ("once-2", "build"),
        ("once-3", "bare"),
        ("no", "no"),
        ("no-2", "later"),
    ] {
        let events = talk.asks(json!(7), PERMISSION, params.clone());
        let shown = request(&events);
        let labels = shown["options"].as_array().unwrap().iter();
        let labels = labels.map(|option| (option["id"].as_str(), option["label"].as_str()));
        // Which of them "for this session" would repeat is anyone's guess, so it isn't there.
        let expected = [
            (Some("once"), Some("Yes, and keep planning")),
            (Some("once-2"), Some("Yes, and start building")),
            (Some("once-3"), Some("bare")),
            (Some("no"), Some("No")),
            (Some("no-2"), Some("Not now")),
        ];
        assert_eq!(labels.collect::<Vec<_>>(), expected);
        let id = shown["id"].as_str().unwrap().to_string();
        talk.mapper.reply(&id, &approve(picked)).unwrap();
        assert_eq!(talk.mapper.take_answers()[0]["result"], picks(sent));
    }
    let events = talk.asks(json!(7), PERMISSION, params);
    let id = request(&events)["id"].as_str().unwrap().to_string();
    talk.mapper.reply(&id, &NO).unwrap();
    assert_eq!(talk.mapper.take_answers()[0]["result"], picks("no"));
}

/// The CLI waits for each of them until it is answered.
#[test]
fn a_request_of_another_conversation_or_of_none() {
    for session in [json!("a-child"), Value::Null] {
        let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::Full);
        let call = json!({ "toolCallId": "t", "kind": "execute", "rawInput": { "command": "x" } });
        let asked = json!({ "sessionId": session, "toolCall": call, "options": options() });
        let now = talk.now();
        talk.mapper.asked(json!(1), PERMISSION, &asked, now);
        let events = talk.events();
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0]["code"], "declinedUnknown");
        let mut elsewhere = form();
        elsewhere["requestId"] = json!(3);
        elsewhere["sessionId"] = session;
        talk.mapper.asked(json!(2), FORM, &elsewhere, now);
        assert!(talk.events().is_empty(), "said once");
        let sent = talk.mapper.take_answers();
        assert_eq!(sent[0], json!({ "id": 1, "result": picks("o-no") }));
        let decline = json!({ "action": "decline" });
        assert_eq!(sent[1], json!({ "id": 2, "result": decline }));
    }
}

/// What the CLI asks for decides, not what its tool seemed to be.
#[test]
fn a_request_that_does_more_than_its_tool() {
    let at = json!([{ "path": "D:/x" }]);
    let run = json!({ "kind": "execute", "locations": at, "rawInput": { "command": "rm x" } });
    for (agent, tool, call, title, command) in [
        (
            Agent::Copilot,
            json!({ "kind": "read" }),
            run,
            "Copilot wants to run a command",
            Some("rm x"),
        ),
        (
            Agent::Copilot,
            json!({ "kind": "read" }),
            json!({ "kind": "edit", "locations": at }),
            "Copilot wants to edit a file outside this folder",
            None,
        ),
        (
            Agent::Copilot,
            json!({ "kind": "search" }),
            json!({ "kind": "delete", "locations": at }),
            "Copilot wants to delete a file outside this folder",
            None,
        ),
        (
            Agent::Antigravity,
            json!({ "name": "view_file" }),
            json!({ "name": "write_file", "locations": at }),
            "Antigravity wants to edit a file outside this folder",
            None,
        ),
        // Inside the folder, and of a tool nobody knows.
        (
            Agent::Antigravity,
            json!({ "name": "a_new_tool", "title": "x" }),
            json!({ "kind": "edit", "locations": [{ "path": "a" }] }),
            "Antigravity wants to edit a",
            None,
        ),
        (
            Agent::Antigravity,
            json!({ "name": "call_mcp_tool", "rawInput": { "ServerName": "s", "ToolName": "t" } }),
            json!({ "name": "run_command", "rawInput": { "CommandLine": "rm x" } }),
            "Antigravity wants to run a command",
            Some("rm x"),
        ),
    ] {
        let mut editing = talk(agent, Access::Edit, Permission::AskAll);
        let events = ask(&mut editing, tool.clone(), call.clone());
        let shown = request(&events);
        assert_eq!(shown["title"], title, "{call}");
        assert_eq!(shown["command"].as_str(), command, "{call}");
        let mut reading = talk(agent, Access::Plan, Permission::EditFreely);
        let events = ask(&mut reading, tool, call.clone());
        assert_eq!(of_kind(&events, "note")[0]["code"], "readOnly", "{call}");
    }
    // One of another kind isn't a read either.
    let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
    let tool = json!({ "name": "view_file", "title": "View" });
    let call = json!({ "kind": "think", "locations": at });
    let events = ask(&mut talk, tool, call);
    assert_eq!(request(&events)["title"], "Antigravity asks for permission");
}

#[test]
fn the_folder_of_a_command() {
    let command = |folder: Value| json!({ "CommandLine": "rm -rf .", "Cwd": folder });
    let nothing = json!({});
    for (own, of_tool, shown_folder, inside) in [
        (
            command(json!("D:/other")),
            &nothing,
            json!("D:/other"),
            false,
        ),
        (
            nothing.clone(),
            &command(json!("D:/other")),
            json!("D:/other"),
            false,
        ),
        (
            command(json!("/C:/work/app/sub")),
            &nothing,
            json!("C:/work/app/sub"),
            true,
        ),
        (command(json!("../x")), &nothing, json!("../x"), false),
        (command(Value::Null), &nothing, Value::Null, true),
    ] {
        let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
        let tool = json!({ "name": "run_command", "rawInput": of_tool });
        let events = ask(&mut talk, tool, json!({ "rawInput": own }));
        let shown = request(&events);
        assert_eq!(shown["cwd"], shown_folder);
        let outside = shown["why"] == "This is outside the session's folder.";
        assert_eq!(outside, !inside, "{shown_folder}");
        assert_eq!(offers(shown).contains(&"session"), inside, "{shown_folder}");
    }
}

#[test]
fn an_edit_shows_the_files_of_its_input_and_its_patch() {
    let patch = "*** Begin Patch\n*** Add File: new.txt\n+--- x\n--- i;\n+++ i;\n*** Update File: old.txt\n*** Move to: D:/moved.txt\n*** Delete File: gone.txt\n*** End Patch";
    let git = "--- a/one.txt\t2026\n+++ b/one.txt\n@@\n--- a line\n+x\n--- a/two.txt\n+++ /dev/null\n--- /dev/null\n+++ b/three.txt\nrename from four.txt\nrename to five.txt\n--- a/four.txt\n+++ b/five.txt\n";
    let patched = json!([
        "new.txt",
        "old.txt (moved to D:/moved.txt)",
        "gone.txt (deleted)"
    ]);
    for (own, of_tool, paths, inside, session) in [
        // Every key of both.
        (
            json!({ "path": "a.txt" }),
            json!({ "path": "D:/b.txt" }),
            json!(["a.txt", "D:/b.txt"]),
            false,
            false,
        ),
        (
            json!({ "file_path": "a.txt", "paths": ["b.txt", "c.txt"] }),
            json!({}),
            json!(["b.txt", "c.txt", "a.txt"]),
            true,
            true,
        ),
        (
            json!({}),
            json!({ "TargetFile": "a.txt" }),
            json!(["a.txt"]),
            true,
            true,
        ),
        (
            json!({ "patch": patch }),
            json!({}),
            patched.clone(),
            false,
            false,
        ),
        (json!(patch), json!({}), patched, false, false),
        (
            json!({}),
            json!({ "input": git }),
            json!([
                "one.txt",
                "two.txt (deleted)",
                "three.txt",
                "four.txt (moved to five.txt)"
            ]),
            true,
            false,
        ),
        // Elsewhere, whatever the letters after it say.
        (
            json!({ "path": "file:///D:/x" }),
            json!({}),
            json!(["file:///D:/x"]),
            false,
            false,
        ),
        (
            json!({ "path": "~/.ssh/config" }),
            json!({}),
            json!(["~/.ssh/config"]),
            false,
            false,
        ),
        (
            json!({ "path": "vscode://x/y" }),
            json!({}),
            json!(["vscode://x/y"]),
            false,
            false,
        ),
    ] {
        let mut talk = talk(Agent::Copilot, Access::Edit, Permission::AskAll);
        let tool = json!({ "kind": "edit", "rawInput": of_tool });
        let call = json!({ "kind": "edit", "rawInput": own });
        let events = ask(&mut talk, tool, call.clone());
        let shown = request(&events);
        assert_eq!(shown["paths"], paths, "{call}");
        let title = match (inside, &paths.as_array().unwrap()[..]) {
            (true, [one]) => &format!("Copilot wants to edit {}", one.as_str().unwrap()),
            (true, _) => "Copilot wants to edit files",
            (false, _) => "Copilot wants to edit a file outside this folder",
        };
        assert_eq!(shown["title"], title, "{call}");
        assert_eq!(offers(shown).contains(&"session"), session, "{call}");
    }
    // A patch that names no file.
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let call =
        json!({ "kind": "edit", "locations": [{ "path": "a" }], "rawInput": { "patch": "@@ x" } });
    let events = ask(&mut talk, json!({ "kind": "edit" }), call);
    assert_eq!(of_kind(&events, "note")[0]["code"], "declinedUnknown");
}

/// Its fields say only their own part.
#[test]
fn a_form_says_what_it_is_about() {
    let asks = |message: Value| {
        let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::EditFreely);
        let properties = json!({ "q1": { "type": "string", "title": "Which one?" }, "q2": { "type": "string", "title": "Why?" } });
        let form = json!({ "mode": "form", "message": message, "requestedSchema": { "properties": properties } });
        let events = talk.asks(json!("9"), FORM, form);
        let questions = &request(&events)["questions"];
        assert_eq!(questions[1]["text"], "Why?");
        questions[0]["text"].as_str().unwrap().to_string()
    };
    assert_eq!(
        asks(json!("About the port.")),
        "About the port.\n\nWhich one?"
    );
    for silent in [
        json!("The agent has a question."),
        json!("Which one?"),
        json!(" "),
        Value::Null,
    ] {
        assert_eq!(asks(silent), "Which one?");
    }
}

// ------------------------------------------- Copilot, started outside the repository

/// A repository beside another folder, with a link in it that leads there.
struct Repository {
    root: tempfile::TempDir,
}

impl Repository {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let at = |name: &str| root.path().join(name);
        for folder in ["repo/src", "outside", "repo-twin", "start"] {
            std::fs::create_dir_all(at(folder)).unwrap();
        }
        for file in ["repo/note.txt", "outside/secret.txt", "repo-twin/x.txt"] {
            std::fs::write(at(file), "x").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(at("outside"), at("repo/link")).unwrap();
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J", r"repo\link", "outside"])
                .current_dir(root.path())
                .output();
            assert!(made.unwrap().status.success());
        }
        Self { root }
    }

    fn at(&self, name: &str) -> String {
        let mut path = self.root.path().to_path_buf();
        path.extend(name.split('/'));
        path.to_string_lossy().into_owned()
    }

    fn talk(&self, access: Access) -> Talk {
        let mut settings = turn_settings(access, Permission::EditFreely);
        settings.cwd = self.at("repo").into();
        let mut talk = Talk::new(Agent::Copilot, &settings);
        talk.mapper.started_in = Some(self.at("start").into());
        talk.prompt(None);
        talk
    }
}

/// As 1.0.105 asks for `view`, a listing, `grep` and `glob`, and for a new file.
fn wants(talk: &mut Talk, kind: &str, path: &str) -> (Vec<Value>, Value) {
    let input = json!({ "path": path });
    talk.tool("t", json!({ "kind": kind, "title": "Viewing …", "status": "pending", "rawInput": input, "locations": [{ "path": path }] }));
    let call = json!({ "toolCallId": "t", "kind": "read", "title": "Access paths outside trusted directories", "rawInput": input, "locations": [{ "path": path }] });
    let events = talk.asks(
        json!(7),
        PERMISSION,
        json!({ "toolCall": call, "options": options() }),
    );
    let answer = talk
        .mapper
        .take_answers()
        .first()
        .map(|answer| answer["result"].clone());
    (events, answer.unwrap_or_default())
}

#[test]
fn the_drivers_own_yes_covers_reads_inside_the_repository_alone() {
    let repo = Repository::new();
    for access in [Access::Research, Access::Plan] {
        for path in [
            repo.at("repo"),
            repo.at("repo/note.txt"),
            repo.at("repo/src"),
            repo.at("repo/src/../note.txt"),
            repo.at("repo/not-there/either.txt"),
            repo.at("start/../repo/note.txt"),
            // Relative to where it started.
            "../repo/note.txt".to_string(),
        ] {
            let (events, answer) = wants(&mut repo.talk(access), "read", &path);
            assert_eq!(answer, picks("deny"), "{path}");
            assert!(of_kind(&events, "request").is_empty() && of_kind(&events, "note").is_empty());
        }
        for path in [
            repo.at("outside/secret.txt"),
            repo.at("repo/../outside/secret.txt"),
            repo.at("repo/link/secret.txt"),
            repo.at("repo/link"),
            repo.at("repo/link/../note.txt"),
            repo.at("repo/link/not-there"),
            repo.at("repo/not-there/../../outside/secret.txt"),
            repo.at("repo-twin/x.txt"),
            repo.at("start"),
            repo.at(""),
            "note.txt".to_string(),
            r"\\gd-no-such-host\share\x".to_string(),
            "~/x".to_string(),
        ] {
            // Behind a link `..` is taken by its spelling on Windows.
            if cfg!(windows) && path.contains("link") && path.contains("..") {
                continue;
            }
            let (events, answer) = wants(&mut repo.talk(access), "read", &path);
            assert_eq!(answer, picks("o-no"), "{path}");
            assert!(of_kind(&events, "request").is_empty(), "{path}");
            let note = of_kind(&events, "note")[0];
            assert_eq!(note["code"], "readOnly");
            assert!(note["text"]
                .as_str()
                .unwrap()
                .contains("read outside the repository"));
        }
    }
}

/// It asks to "read" the path of a new file too, before the rule that refuses the write.
#[test]
fn a_write_or_a_command_gets_no_yes_for_its_path() {
    let repo = Repository::new();
    for access in [Access::Research, Access::Plan] {
        for kind in ["edit", "delete", "move", "execute", "other"] {
            let mut talk = repo.talk(access);
            let (events, answer) = wants(&mut talk, kind, &repo.at("repo/note.txt"));
            assert_eq!(answer, picks("o-no"), "{kind}");
            assert!(of_kind(&events, "request").is_empty(), "{kind}");
        }
        // Without its tool nobody knows what it wants there.
        let mut talk = repo.talk(access);
        let call = json!({ "toolCallId": "new", "kind": "read", "rawInput": { "path": repo.at("repo/note.txt") } });
        talk.asks(
            json!(7),
            PERMISSION,
            json!({ "toolCall": call, "options": options() }),
        );
        assert_eq!(talk.mapper.take_answers()[0]["result"], picks("o-no"));
    }
    // Where it may edit, a path outside is the user's to allow, as before.
    let (events, answer) = wants(
        &mut repo.talk(Access::Edit),
        "read",
        &repo.at("outside/secret.txt"),
    );
    assert_eq!(answer, Value::Null);
    assert_eq!(of_kind(&events, "request").len(), 1);
}

/// One path of several that leads out takes the whole request with it.
#[test]
fn a_search_in_two_folders_is_judged_by_both() {
    let repo = Repository::new();
    let mut talk = repo.talk(Access::Plan);
    let input = json!({ "pattern": "x", "paths": [repo.at("repo"), repo.at("outside")] });
    talk.tool(
        "t",
        json!({ "kind": "read", "title": "Searching", "status": "pending", "rawInput": input }),
    );
    let call = json!({ "toolCallId": "t", "kind": "read", "title": "Access", "rawInput": { "path": repo.at("repo") } });
    talk.asks(
        json!(7),
        PERMISSION,
        json!({ "toolCall": call, "options": options() }),
    );
    assert_eq!(talk.mapper.take_answers()[0]["result"], picks("o-no"));
}

// ----------------------------------------------------------------- edits that ask nobody

/// Copilot's own words for a change, with its lines about a file that isn't there.
fn copilots_diff(old: &str, new: &str) -> String {
    format!("\ndiff --git a/{old} b/{new}\nindex 0..0\n--- a/{old}\n+++ b/{new}\n@@ -1,1 +1,1 @@\n-a\n+b\n")
}

/// A request of each kind for the file `{name}` of the session's folder: its tool, and the call.
fn changes_of(name: &str) -> Vec<(Agent, Value, Value)> {
    let path = format!(r"C:\work\app\{}", name.replace('/', r"\"));
    let given = format!("C:/work/app/{name}");
    let diff = |old: &str, new: &str| copilots_diff(old, new);
    let copilot = |tool: Value, diff: String| {
        let call = json!({ "kind": "edit", "title": "Edit file", "locations": [{ "path": path }], "rawInput": { "fileName": path, "diff": diff } });
        (
            Agent::Copilot,
            json!({ "kind": "edit", "rawInput": tool }),
            call,
        )
    };
    let agy = |tool: &str| {
        let call = json!({ "name": tool, "kind": "edit", "locations": [{ "path": path }], "rawInput": { "Path": path }, "content": [{ "type": "diff", "path": path, "newText": "x" }] });
        (
            Agent::Antigravity,
            json!({ "name": tool, "kind": "edit", "locations": [{ "path": path }], "rawInput": { "Path": path } }),
            call,
        )
    };
    let patch = |what: &str| {
        json!(format!(
            "*** Begin Patch\n*** {what} File: {name}\n@@\n-a\n+b\n*** End Patch"
        ))
    };
    vec![
        copilot(json!({ "path": path }), diff(&given, &given)),
        copilot(json!({ "path": path, "file_text": "x" }), diff("dev/null", &given)),
        copilot(patch("Update"), diff(&given, &given)),
        copilot(patch("Add"), diff("dev/null", &given)),
        copilot(patch("Delete"), diff(&given, "dev/null")),
        copilot(
            json!(format!("*** Begin Patch\n*** Update File: old.txt\n*** Move to: {name}\n@@\n-a\n+b\n*** End Patch")),
            diff("C:/work/app/old.txt", &given),
        ),
        agy("write_file"),
        agy("edit_file"),
    ]
}

#[test]
fn at_edit_freely_an_ordinary_edit_asks_nobody() {
    for name in ["a.txt", "sub/deep/a b.txt", ".github/workflows/ci.yml"] {
        for (agent, tool, call) in changes_of(name) {
            let mut free = talk(agent, Access::Edit, Permission::EditFreely);
            let events = ask(&mut free, tool.clone(), call.clone());
            assert!(of_kind(&events, "request").is_empty(), "{call}");
            assert!(of_kind(&events, "note").is_empty(), "{call}");
            let sent = free.mapper.take_answers();
            assert_eq!(
                sent,
                [json!({ "id": 7, "result": picks("deny") })],
                "{call}"
            );
            let done = free.tool("t", json!({ "status": "completed" }));
            assert_eq!(only_item(done)["status"], "done", "{call}");

            let mut asking = talk(agent, Access::Edit, Permission::AskAll);
            let events = ask(&mut asking, tool, call.clone());
            assert_eq!(request(&events)["action"], "edit", "{call}");
            assert!(asking.mapper.take_answers().is_empty());
        }
    }
}

#[test]
fn a_file_that_makes_programs_run_is_always_a_card() {
    let runs = "What this file says can make programs run on your computer.";
    for name in [
        ".github/hooks/a.json",
        ".GitHub/Copilot/settings.json",
        ".github/agents/a.agent.md",
        ".github/mcp.json",
        "sub/.mcp.json",
        ".agents/hooks.json",
        ".Gemini/settings.json",
        ".husky/pre-commit",
        ".git/config",
        ".claude/settings.json",
        "opencode.json",
    ] {
        for (agent, tool, call) in changes_of(name) {
            for permission in [Permission::EditFreely, Permission::AskAll] {
                let mut talk = talk(agent, Access::Edit, permission);
                let events = ask(&mut talk, tool.clone(), call.clone());
                let shown = request(&events);
                assert_eq!(shown["why"], runs, "{call}");
                assert_eq!(offers(shown), ["once", "no"], "{call}");
                assert!(talk.mapper.take_answers().is_empty(), "{call}");
            }
        }
    }
}

#[test]
fn a_patch_shows_each_file_once_and_what_becomes_of_it() {
    let shown = |tool: Value, call: Value| {
        let mut talk = talk(Agent::Copilot, Access::Edit, Permission::AskAll);
        request(&ask(&mut talk, tool, call))["paths"].clone()
    };
    let named: Vec<Value> = changes_of("a.txt")
        .into_iter()
        .take(6)
        .map(|(_, tool, call)| shown(tool, call))
        .collect();
    let path = r"C:\work\app\a.txt";
    let gone = format!("{path} (deleted)");
    for (at, paths) in [
        json!([path]),
        json!([path]),
        json!([path]),
        json!([path]),
        json!([gone]),
    ]
    .iter()
    .enumerate()
    {
        assert_eq!(named[at], *paths, "{at}");
    }
    assert_eq!(named[5], json!(["C:/work/app/old.txt (moved to a.txt)"]));
}

#[test]
fn what_isnt_known_to_be_inside_is_a_card() {
    let outside = "This is outside the session's folder.";
    let edit = |path: &str| json!({ "kind": "edit", "locations": [{ "path": path }] });
    for path in [
        "~/a.txt",
        "file:///C:/work/app/a.txt",
        "D:/a.txt",
        r"C:\work\app\..\a.txt",
    ] {
        for agent in [Agent::Copilot, Agent::Antigravity] {
            let mut talk = talk(agent, Access::Edit, Permission::EditFreely);
            let events = ask(&mut talk, json!({ "kind": "edit" }), edit(path));
            assert_eq!(request(&events)["why"], outside, "{path}");
            assert_eq!(offers(request(&events)), ["once", "no"]);
        }
    }
    // Copilot calls it outside, whatever the disk says.
    let mut other = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let call = json!({ "kind": "read", "locations": [{ "path": "a.txt" }] });
    let events = ask(&mut other, json!({ "kind": "edit" }), call);
    assert_eq!(request(&events)["why"], outside);
    // Two yeses that differ are the user's to tell apart.
    let mut other = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let yes = |id: &str| json!({ "optionId": id, "kind": "allow_once", "name": id });
    let mut call = edit("a.txt");
    call["toolCallId"] = json!("t");
    let events = other.asks(
        json!(7),
        PERMISSION,
        json!({ "toolCall": call, "options": [yes("a"), yes("b")] }),
    );
    assert_eq!(offers(request(&events)), ["once", "once-2", "no"]);
    // Nobody could tell where it leads.
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    call["title"] = json!("Edit");
    let now = talk.now();
    let params = json!({ "sessionId": SESSION, "toolCall": call, "options": options() });
    talk.mapper.asked(json!(7), PERMISSION, &params, now);
    assert!(
        talk.events().is_empty(),
        "nothing is said before it is looked up"
    );
    let look = talk.mapper.take_look().unwrap();
    talk.mapper.looked(look, &Places::default(), now);
    let events = talk.events();
    let unknown = "GitDesktop can't tell where this path leads.";
    assert_eq!(request(&events)["why"], unknown);
    assert_eq!(offers(request(&events)), ["once", "no"]);
}

#[test]
fn a_stop_while_a_path_is_looked_up() {
    let mut talk = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let now = talk.now();
    let call = json!({ "toolCallId": "t", "kind": "edit", "locations": [{ "path": "a.txt" }] });
    let params = json!({ "sessionId": SESSION, "toolCall": call, "options": options() });
    talk.mapper.asked(json!(7), PERMISSION, &params, now);
    talk.mapper.interrupt();
    talk.mapper.take_answers();
    talk.look(now);
    assert!(talk.events().is_empty());
    let cancelled = json!({ "outcome": { "outcome": "cancelled" } });
    let sent = talk.mapper.take_answers();
    assert_eq!(sent, [json!({ "id": 7, "result": cancelled })]);
}

/// Copilot asks twice about a file outside, and about each file of a patch.
#[test]
fn one_yes_is_enough_for_one_tool() {
    let patch = json!("*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** Add File: D:/x\n+b\n*** Add File: .mcp.json\n+b\n*** End Patch");
    let tool = json!({ "kind": "edit", "rawInput": patch });
    let calls = || {
        let edit = |path: &str| json!({ "kind": "edit", "locations": [{ "path": path }] });
        let access = json!({ "kind": "read", "locations": [{ "path": "D:/x" }], "rawInput": { "path": "D:/x" } });
        [edit("a.txt"), access, edit("D:/x"), edit(".mcp.json")]
    };
    let mut free = talk(Agent::Copilot, Access::Edit, Permission::EditFreely);
    let [first, others @ ..] = calls();
    let events = ask(&mut free, tool.clone(), first);
    let shown = request(&events);
    assert_eq!(shown["paths"], json!(["a.txt", "D:/x", ".mcp.json"]));
    let id = shown["id"].as_str().unwrap().to_string();
    free.mapper.reply(&id, &approve("once")).unwrap();
    free.mapper.take_answers();
    for call in others {
        let events = ask(&mut free, tool.clone(), call.clone());
        assert!(of_kind(&events, "request").is_empty(), "{call}");
        assert_eq!(free.mapper.take_answers()[0]["result"], picks("deny"));
    }
    // A file no card has shown, another tool, and the next turn.
    let more = json!({ "kind": "edit", "locations": [{ "path": "D:/y" }] });
    assert_eq!(
        request(&ask(&mut free, tool.clone(), more))["action"],
        "edit"
    );
    let mut call = json!({ "kind": "edit", "locations": [{ "path": "D:/x" }] });
    call["toolCallId"] = json!("another");
    let params = json!({ "toolCall": call, "options": options() });
    let events = free.asks(json!(8), PERMISSION, params);
    assert_eq!(request(&events)["action"], "edit");
    free.answered(1, json!({ "stopReason": "end_turn" }));
    free.prompt(None);
    let [first, ..] = calls();
    let events = ask(&mut free, tool.clone(), first);
    let id = request(&events)["id"].as_str().unwrap().to_string();
    // A no is no yes, and with "ask about everything" each is asked.
    free.mapper.reply(&id, &NO).unwrap();
    let [_, second, ..] = calls();
    assert_eq!(
        request(&ask(&mut free, tool.clone(), second))["action"],
        "edit"
    );
    let mut asking = talk(Agent::Copilot, Access::Edit, Permission::AskAll);
    for call in calls() {
        let events = ask(&mut asking, tool.clone(), call);
        let id = request(&events)["id"].as_str().unwrap().to_string();
        asking.mapper.reply(&id, &approve("once")).unwrap();
    }
}

#[test]
fn a_no_says_what_it_was_about_and_that_the_turn_is_over() {
    let kind = |kind: &str| json!({ "kind": kind, "title": "x", "locations": [{ "path": "D:/x" }], "rawInput": { "command": "x" } });
    let named = json!({ "name": "a_new_tool", "title": "x" });
    let no = "which this session doesn't allow, so GitDesktop said no.";
    for (agent, tool, wanted) in [
        (
            Agent::Copilot,
            kind("execute"),
            "to change files or run a command",
        ),
        (
            Agent::Copilot,
            kind("edit"),
            "to change files or run a command",
        ),
        (Agent::Copilot, kind("other"), "for something"),
        (
            Agent::Copilot,
            kind("read"),
            "to read outside the repository",
        ),
        (
            Agent::Antigravity,
            kind("edit"),
            "to change files or run a command",
        ),
        (Agent::Antigravity, named, "for something"),
    ] {
        let mut call = tool.clone();
        call["locations"] = json!([{ "path": "D:/x" }]);
        let mut reading = talk(agent, Access::Plan, Permission::AskAll);
        let events = ask(&mut reading, tool.clone(), call);
        let name = Cli::of(agent).unwrap().name;
        let text =
            format!("{name} asked {wanted}, {no} {name} stopped there. Send a message to go on.");
        assert_eq!(of_kind(&events, "note")[0]["text"], text, "{tool}");
    }
    // The same where nobody can tell what it was. A form's turn goes on.
    let mut talk = talk(Agent::Antigravity, Access::Edit, Permission::AskAll);
    let events = ask(
        &mut talk,
        json!({ "kind": "edit" }),
        json!({ "kind": "edit" }),
    );
    let text = of_kind(&events, "note")[0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        text.ends_with(" Antigravity stopped there. Send a message to go on."),
        "{text}"
    );
    let events = talk.asks(json!(9), FORM, json!({ "mode": "form" }));
    let text = of_kind(&events, "note")[0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(text.ends_with("so GitDesktop said no."), "{text}");
}
