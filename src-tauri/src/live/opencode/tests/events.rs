//! Measured streams compared whole with what the actor should hear, and the cases no log has.

use std::collections::HashSet;

use super::*;
use crate::live::contract::{Approval, Item, Outcome, SubagentStatus};
use crate::live::opencode::catch_up::{self, Found, From};
use crate::live::opencode::mapping::Refusal;
use crate::live::opencode::state::End;
use crate::live::redact::Secrets;

fn ev(name: &str, mut data: Value) -> Value {
    if data["sessionID"].is_null() {
        data["sessionID"] = json!("ses_main");
    }
    json!({ "type": name, "data": data })
}

/// Every log that is played, and whether it begins with the prompt of our turn being read.
const PLAYED: [(&str, bool); 25] = [
    ("edit-command", true),
    ("output", false),
    ("todos", true),
    ("write-fail", true),
    ("background", true),
    ("model-error", true),
    ("retry", true),
    ("compound", true),
    ("outside", true),
    ("ask-edit", true),
    ("decline", true),
    ("bare-reject", false),
    ("child", true),
    ("child-asks", true),
    ("reasoning", true),
    ("steer", true),
    ("stop-approval", true),
    ("stop-command", true),
    ("stop-child", true),
    ("stop-wakes", false),
    ("question", true),
    ("skip", true),
    ("mcp", false),
    ("cut", true),
    ("crash", true),
];

fn played(name: &str) -> Vec<Value> {
    let reads_prompt = PLAYED.iter().find(|(n, _)| *n == name).unwrap().1;
    let mut state = state(Level::AskAll);
    if name == "steer" {
        state.steer_sent("msg_3", "steer-item");
    }
    let created = events(name).into_iter();
    let mut created = created.filter(|e| e["type"] == "session.created");
    if let Some(rules) = created.next().and_then(|e| agent_rules(&e["data"])) {
        state.set_rules(rules);
    }
    let mut inbox = lines(name)
        .into_iter()
        .filter_map(|line| Some(line["event"]["data"]["inboxID"].as_str()?.to_string()));
    let prompt = inbox.next().filter(|_| reads_prompt);
    let ours = prompt.clone().unwrap_or("msg_ours".into());
    state.begin(&ours);
    if prompt.is_none() {
        state.apply(&ev("session.inbox.delivered", json!({ "inboxID": ours })));
    }
    let mut item = String::new();
    for line in lines(name) {
        let event = &line["event"];
        if event.is_object() {
            let data = &event["data"];
            if event["type"] == "session.tool.progress" {
                let part = |key: &str| data[key].as_str().unwrap().to_string();
                item = format!("{}-{}", part("assistantMessageID"), part("id"));
            }
            play(&mut state, event);
            continue;
        }
        let path = line["reply"]["path"].as_str().unwrap();
        if let Some((_, from)) = path.split_once("/output?cursor=") {
            let reply = &line["reply"]["body"]["data"];
            state.output_read(&item, from.parse().unwrap(), reply);
        }
        // The yes in the log, given through the driver. The two that say no are played as if
        // another client had said it.
        let says_no = name == "decline" || name == "bare-reject" || name == "reasoning";
        if path.contains("/permission/") && line["reply"]["status"] == 204 && !says_no {
            let once = Reply::Approve {
                option_id: "once".into(),
            };
            let id = path.split('/').nth(5).unwrap();
            state.answer(id, &once).unwrap();
        }
    }
    out(&mut state)
}

/// `expected.json` was read line by line against the logs. With `GD_WRITE_EXPECTED` it is
/// written anew, and has to be read again.
#[test]
fn every_measured_stream_gives_exactly_its_events() {
    let mut now = serde_json::Map::new();
    for (name, _) in PLAYED {
        let lines: Vec<Value> = played(name).iter().map(|e| json!(e.to_string())).collect();
        now.insert(name.into(), json!(lines));
    }
    if std::env::var_os("GD_WRITE_EXPECTED").is_some() {
        let text = serde_json::to_string_pretty(&now).unwrap() + "\n";
        std::fs::write(fixtures().join("expected.json"), text).unwrap();
        return;
    }
    let expected: Value = serde_json::from_str(&fixture("expected.json")).unwrap();
    for (name, events) in &now {
        assert_eq!(events, &expected[name], "{name}");
    }
    assert_eq!(expected.as_object().unwrap().len(), PLAYED.len());
}

#[test]
fn each_turn_ends_once() {
    for (name, turns) in [
        ("edit-command", 1),
        ("background", 2),
        ("child", 2),
        ("child-asks", 2),
        ("retry", 1),
        ("steer", 1),
        ("question", 0),
    ] {
        let events = played(name);
        let done = events.iter().filter(|e| e["kind"] == "turnDone").count();
        assert_eq!(done, turns, "{name}");
    }
}

/// A turn of ours that opencode has begun to answer.
fn started(level: Level) -> State {
    let mut state = state(level);
    state.begin("p");
    state.apply(&ev("session.execution.started", json!({})));
    state.apply(&ev("session.inbox.delivered", json!({ "inboxID": "p" })));
    state
}

fn with(mut data: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

fn step(message: &str, extra: Value) -> Value {
    let tokens = json!({
        "input": 10, "output": 5, "reasoning": 26, "cache": { "read": 3, "write": 1 },
    });
    let data = json!({
        "assistantMessageID": message, "finish": "stop", "cost": 0, "tokens": tokens,
    });
    ev("session.step.ended", with(data, extra))
}

/// The tool `id` of message `m1`.
fn tool(id: &str, extra: Value) -> Value {
    with(json!({ "assistantMessageID": "m1", "id": id }), extra)
}

fn call(state: &mut State, id: &str, name: &str, input: Value) {
    let data = tool(id, json!({ "name": name, "input": input }));
    state.apply(&ev("session.tool.input.started", data.clone()));
    play(state, &ev("session.tool.called", data));
}

fn command(state: &mut State, id: &str) {
    call(state, id, "shell", json!({ "command": id }));
}

fn asks(state: &mut State, request: &str, extra: Value) -> Vec<Todo> {
    let data = json!({ "id": request, "action": "shell", "resources": ["ls"] });
    play(state, &ev("permission.asked", with(data, extra)))
}

/// A request about the tool `id` of message `m1`.
fn asks_for(state: &mut State, request: &str, id: &str) -> Vec<Todo> {
    let source = json!({ "source": { "messageID": "m1", "id": id } });
    asks(state, request, source)
}

fn runs_in(state: &mut State, id: &str, shell: &str) {
    let info = json!({
        "id": "sh", "shell": shell, "metadata": { "sessionID": "ses_main" },
    });
    state.apply(&json!({ "type": "shell.created", "data": { "info": info } }));
    let progress = tool(id, json!({ "metadata": { "shellID": "sh" } }));
    play(state, &ev("session.tool.progress", progress));
}

fn subagent(id: &str, parent: &str) -> Value {
    let rules = json!([{ "action": "shell", "resource": "*", "effect": "ask" }]);
    let data = json!({
        "sessionID": id, "parentID": parent, "agent": "general", "permissions": rules,
    });
    ev("session.created", data)
}

fn no() -> Reply {
    Reply::Decline { feedback: None }
}

fn ends(name: &str) -> Value {
    ev(&format!("session.execution.{name}"), json!({}))
}

#[test]
fn a_wake_up_that_wins_the_race_ends_nothing_and_its_usage_is_kept() {
    let mut state = state(Level::AskAll);
    state.begin("p");
    state.apply(&ends("started"));
    state.apply(&step("m1", json!({ "cost": 0.5 })));
    assert!(play(&mut state, &ends("succeeded")).is_empty());
    assert!(!kinds(&out(&mut state)).contains(&"turnDone"));
    assert!(!state.is_idle());

    state.apply(&ends("started"));
    state.apply(&ev("session.inbox.delivered", json!({ "inboxID": "p" })));
    state.apply(&step("m2", json!({ "cost": 0.25 })));
    play(&mut state, &ends("succeeded"));
    let events = out(&mut state);
    let end = done(&events);
    assert_eq!(end["outcome"], "done");
    let usage = json!({ "input": 20, "output": 62, "cacheRead": 6, "cacheWrite": 2 });
    assert_eq!(end["usage"], usage);
    assert_eq!(end["costUsd"], 0.75);

    // Had it been cut off, nothing might read our prompt any more.
    state.begin("q");
    state.apply(&ends("started"));
    assert_eq!(play(&mut state, &ends("interrupted")), [Todo::Recheck]);
    state.prompt_lost();
    work(&mut state);
    let events = out(&mut state);
    assert_eq!(done(&events)["outcome"], "failed");
    assert_eq!(done(&events)["unread"], true);
    assert!(!kinds(&events).contains(&"nativeTurn"));
}

/// Only what opencode has of the turn can name it: our prompt once it was read, or else a message
/// of the turn that its server began.
#[test]
fn a_stopped_turn_says_whether_its_prompt_was_read() {
    for (woke, read, native_id) in [
        (false, false, None),
        (true, false, Some("m1")),
        (false, true, Some("p")),
    ] {
        let mut state = state(Level::AskAll);
        state.begin("p");
        if woke {
            state.apply(&ends("started"));
            let step = json!({ "assistantMessageID": "m1" });
            state.apply(&ev("session.step.started", step));
        }
        if read {
            state.apply(&ev("session.inbox.delivered", json!({ "inboxID": "p" })));
        }
        assert!(state.begin_stop());
        state.finish_stop();
        let events = out(&mut state);
        let told = events.iter().find(|event| event["kind"] == "nativeTurn");
        let told = told.map(|event| event["nativeId"].as_str().unwrap());
        assert_eq!(told, native_id);
        assert_eq!(state.seen(), native_id);
        assert_eq!(done(&events)["unread"] == true, !read);
    }
}

#[test]
fn a_wake_up_is_told_once_before_its_first_item_with_the_steers_it_read() {
    let mut state = state(Level::AskAll);
    state.steer_sent("m-a", "a");
    state.steer_sent("m-b", "b");
    let item = json!({ "type": "synthetic", "payload": { "text": "t", "description": "kid" } });
    let report = json!({ "inboxID": "s1", "item": item });
    state.apply(&ev("session.inbox.enqueued", report));
    assert_eq!(play(&mut state, &ends("started")), [Todo::CheckRules]);
    for id in ["m-a", "s1", "m-b"] {
        state.apply(&ev("session.inbox.delivered", json!({ "inboxID": id })));
    }
    assert!(out(&mut state).is_empty(), "held until something happens");
    assert!(state.wake_deadline().is_some());
    let text = json!({ "assistantMessageID": "m1", "ordinal": 0 });
    state.apply(&ev("session.text.started", text.clone()));
    state.apply(&ev("session.text.started", text));
    let told = out(&mut state);
    assert_eq!(kinds(&told), ["turnStarted", "item"]);
    assert_eq!(told[0]["prompt"], "Background work ended: kid");
    assert_eq!(told[0]["steerIds"], json!(["a", "b"]));
    assert!(state.wake_deadline().is_none());

    // One that doesn't say why takes no steers.
    let mut state = super::state(Level::AskAll);
    state.apply(&ends("started"));
    state.announce();
    let told = json!({ "kind": "turnStarted", "prompt": null, "steerIds": [] });
    assert_eq!(out(&mut state), [told]);
}

#[test]
fn a_prompt_that_is_taken_back_leaves_the_turn_to_the_wake_up() {
    let mut state = state(Level::AskAll);
    state.begin("p");
    state.apply(&ends("started"));
    state.take_back("p");
    assert!(!state.is_idle());
    state.announce();
    assert_eq!(kinds(&out(&mut state)), ["turnStarted"]);
    state.begin("q");
    state.main_ended();
}

#[test]
fn how_a_turn_ended() {
    let failed = |error: Value| ("failed", json!({ "error": error }), "stop");
    let ended = |finish: &'static str| ("succeeded", json!({}), finish);
    const LENGTH: &str =
        "opencode reached the length limit of one answer. Send another message to go on.";
    let refused = json!({ "message": "bad", "status": 400, "response": { "body": "hush" } });
    for ((name, data, finish), outcome, error, limit) in [
        (ended("stop"), "done", None, false),
        (ended("length"), "failed", Some(LENGTH), false),
        (
            ended("content-filter"),
            "failed",
            Some("The model's reply was blocked by a content filter."),
            false,
        ),
        (failed(refused), "failed", Some("bad"), false),
        (
            failed(json!({ "message": 7 })),
            "failed",
            Some("opencode reported an error."),
            false,
        ),
        (
            failed(json!({ "message": "slow down", "status": 429 })),
            "failed",
            Some("slow down"),
            true,
        ),
        (
            failed(json!({ "message": "pay", "status": 402 })),
            "failed",
            Some("pay"),
            true,
        ),
        (
            ("interrupted", json!({ "reason": "user" }), "stop"),
            "failed",
            Some("opencode ended this turn early."),
            false,
        ),
    ] {
        let mut state = started(Level::AskAll);
        let text = json!({ "assistantMessageID": "m1", "ordinal": 0, "text": "the answer" });
        state.apply(&ev("session.text.ended", text));
        state.apply(&step("m1", json!({ "finish": finish })));
        play(&mut state, &ev(&format!("session.execution.{name}"), data));
        let events = out(&mut state);
        let end = done(&events);
        assert_eq!(end["outcome"], outcome);
        assert_eq!(end["error"].as_str(), error);
        assert_eq!(end["costUsd"], Value::Null, "0 is no price");
        let noted = events.iter().any(|e| e["code"] == "limit");
        assert_eq!(noted, limit, "{error:?}");
        assert!(!format!("{events:?}").contains("hush"));
        let last = events.iter().any(|e| e["item"]["final"] == true);
        assert_eq!(last, outcome == "done");
        assert_eq!(events.last().unwrap()["kind"], "turnDone");
    }
}

#[test]
fn usage_counts_subagents_and_never_the_running_total() {
    let mut state = started(Level::AskAll);
    state.windows.insert("f/f".into(), Some(1_000));
    state.windows.insert("f/g".into(), None);
    let begins = |model: &str, message: &str| {
        let model = json!({ "providerID": "f", "id": model });
        let data = json!({ "assistantMessageID": message, "model": model });
        ev("session.step.started", data)
    };
    state.apply(&subagent("kid", "ses_main"));
    state.apply(&begins("f", "m1"));
    state.apply(&step("m1", json!({})));
    state.apply(&step("m1", json!({})));
    state.apply(&step("k1", json!({ "sessionID": "kid" })));
    let total = json!({ "tokens": { "input": 999, "output": 999 }, "cost": 9 });
    state.apply(&ev("session.usage.updated", total));
    state.apply(&begins("g", "m2"));
    state.apply(&step("m2", json!({})));
    let meters = out(&mut state);
    assert_eq!(kinds(&meters), ["meter"], "none without a known window");
    assert_eq!(meters[0]["context"], json!({ "used": 45, "window": 1000 }));
    play(&mut state, &ends("succeeded"));
    assert_eq!(done(&out(&mut state))["usage"]["input"], 30);
}

#[test]
fn a_stop_says_nothing_of_the_end_until_it_is_finished() {
    let mut state = started(Level::AskAll);
    command(&mut state, "c1");
    runs_in(&mut state, "c1", BASH);
    command(&mut state, "c2");
    asks_for(&mut state, "r", "c2");
    assert!(state.begin_stop());
    out(&mut state);
    asks_for(&mut state, "late", "c2");
    for id in ["c1", "c2"] {
        let failed = tool(id, json!({ "error": { "message": "x" } }));
        play(&mut state, &ev("session.tool.failed", failed));
    }
    play(&mut state, &ends("interrupted"));
    let before = out(&mut state);
    assert!(state.main_ended());
    assert!(!kinds(&before).contains(&"turnDone"));
    assert!(!kinds(&before).contains(&"request"), "one that came late");
    let stopped = before.iter().filter(|e| e["item"]["status"] == "stopped");
    assert_eq!(stopped.count(), 2);
    assert!(kinds(&before).contains(&"requestGone"));
    state.finish_stop();
    assert_eq!(done(&out(&mut state))["outcome"], "stopped");
    assert!(state.is_idle() && !state.begin_stop());
}

#[test]
fn an_interrupted_command_is_stopped_only_where_nothing_stays_behind() {
    for (shell, status) in [
        (BASH, "stopped"),
        ("C:/pwsh.exe", "running"),
        ("/bin/sh", "running"),
    ] {
        for told in [true, false] {
            let mut state = started(Level::AskAll);
            command(&mut state, "c1");
            runs_in(&mut state, "c1", shell);
            state.begin_stop();
            if told {
                let failed = tool("c1", json!({ "error": { "message": "x" } }));
                play(&mut state, &ev("session.tool.failed", failed));
            }
            play(&mut state, &ends("interrupted"));
            state.finish_stop();
            let events = out(&mut state);
            let last = events.iter().rfind(|e| e["item"]["type"] == "tool");
            assert_eq!(last.unwrap()["item"]["status"], status, "{shell}");
            let noted = events.iter().any(|e| e["code"] == "shell");
            assert_eq!(noted, shell != BASH);
        }
    }
}

#[test]
fn background_output_settles_after_the_turn_and_no_storage_path_is_shown() {
    let events = played("background");
    let end = events.iter().position(|e| e["kind"] == "turnDone").unwrap();
    let mut after = events[end..].iter();
    let settled = after.find(|e| e["item"]["status"] == "done").unwrap();
    assert_eq!(settled["item"]["exitCode"], 0);
    for name in ["background", "stop-command", "stop-wakes", "output"] {
        for event in played(name) {
            let output = event["item"]["output"]["text"].as_str().unwrap_or_default();
            for path in ["C:", "saved to", "streaming to", "output file"] {
                assert!(!output.contains(path), "{name}: {output}");
            }
        }
    }
}

#[test]
fn output_comes_in_order_once_and_a_long_one_keeps_both_ends() {
    let mut state = started(Level::AskAll);
    command(&mut state, "c1");
    runs_in(&mut state, "c1", BASH);
    out(&mut state);
    let page =
        |text: &str, from: u64| json!({ "output": text, "cursor": from + text.len() as u64 });
    assert!(state.output_read("m1-c1", 0, &page("one", 0)));
    assert!(
        !state.output_read("m1-c1", 0, &page("one", 0)),
        "read twice"
    );
    assert!(state.output_read("m1-c1", 3, &page("two", 3)));
    let deltas = out(&mut state);
    let texts: Vec<_> = deltas.iter().map(|d| d["text"].as_str().unwrap()).collect();
    assert_eq!(texts, ["one", "two"]);

    // Far ahead: the middle is skipped, and a character cut at the new start is dropped.
    let size = 700_000;
    assert_eq!(state.skip_to("m1-c1", 6 + 200_000), 6);
    let to = state.skip_to("m1-c1", size);
    assert_eq!(to, size - 192 * 1024);
    let party = "\u{1F389}".repeat(48 * 1024);
    let tail = format!("{}{party}", char::REPLACEMENT_CHARACTER);
    let reply = json!({ "output": tail, "cursor": size });
    assert!(state.output_read("m1-c1", to, &reply));
    let whole = out(&mut state);
    assert_eq!(kinds(&whole), ["item"]);
    assert_eq!(whole[0]["item"]["output"]["droppedBytes"], to - 6);
    let ended = json!({ "metadata": { "exit": 3 }, "content": [{ "text": "no" }] });
    play(&mut state, &ev("session.tool.success", tool("c1", ended)));
    let last = out(&mut state).pop().unwrap();
    assert_eq!(last["item"]["status"], "failed");
    assert_eq!(last["item"]["exitCode"], 3);
    let text = last["item"]["output"]["text"].as_str().unwrap();
    assert!(text.starts_with("onetwo\u{1F389}") && text.ends_with('\u{1F389}'));
    assert!(!text.contains(char::REPLACEMENT_CHARACTER));

    // Read page by page, it is capped between two whole characters.
    let mut state = started(Level::AskAll);
    command(&mut state, "c1");
    runs_in(&mut state, "c1", BASH);
    let mut from = 0;
    let part = format!("x{}", "\u{1F389}".repeat(16_000));
    while from < size {
        assert!(state.output_read("m1-c1", from, &page(&part, from)));
        from += part.len() as u64;
    }
    let ended = tool("c1", json!({ "metadata": { "exit": 0 } }));
    play(&mut state, &ev("session.tool.success", ended));
    let last = out(&mut state).pop().unwrap();
    let output = &last["item"]["output"];
    let kept = output["text"].as_str().unwrap().len() as u64;
    assert!(kept <= 256 * 1024, "{kept}");
    assert_eq!(kept + output["droppedBytes"].as_u64().unwrap(), from);
}

#[test]
fn one_no_declines_the_other_requests_of_its_step_too() {
    let mut state = started(Level::AskAll);
    for id in ["c1", "c2"] {
        command(&mut state, id);
        asks_for(&mut state, &format!("r-{id}"), id);
    }
    out(&mut state);
    assert!(state.answer("r-c1", &no()).unwrap().is_some());
    for id in ["r-c1", "r-c2"] {
        let replied = json!({ "requestID": id, "reply": "reject" });
        state.apply(&ev("permission.replied", replied));
    }
    for id in ["c1", "c2"] {
        let failed = tool(id, json!({ "error": { "message": "no" } }));
        play(&mut state, &ev("session.tool.failed", failed));
    }
    let events = out(&mut state);
    let gone = events.iter().filter_map(|e| e["requestId"].as_str());
    assert_eq!(gone.collect::<Vec<_>>(), ["r-c2"], "ours closes unsaid");
    let status = events.iter().filter_map(|e| e["item"]["status"].as_str());
    assert_eq!(status.collect::<Vec<_>>(), ["declined", "declined"]);
}

#[test]
fn a_read_only_session_says_no_unasked() {
    let mut state = started(Level::Plan);
    call(&mut state, "c1", "write", json!({ "path": "a" }));
    out(&mut state);
    let source = json!({ "messageID": "m1", "id": "c1" });
    for (id, action) in [("r1", "edit"), ("r2", "shell"), ("r3", "browser")] {
        let extra = json!({ "action": action, "source": source });
        let left = asks(&mut state, id, extra);
        let [Todo::Decline { refusal, .. }] = &left[..] else {
            panic!("{left:?}");
        };
        assert_eq!(*refusal, Refusal::ReadOnly);
    }
    let events = out(&mut state);
    assert_eq!(kinds(&events), ["note"], "said once a turn");
    assert_eq!(events[0]["code"], "readOnly");
    // A picked server is asked about at every level.
    let extra = json!({ "action": "gd-web_find", "source": source });
    assert!(asks(&mut state, "r4", extra).is_empty());
    assert_eq!(kinds(&out(&mut state)), ["request"]);
}

fn rules_for(foreign: bool) -> Vec<Todo> {
    let session = "kid".into();
    vec![Todo::RuleChild { session, foreign }]
}

fn effect_of(state: &State, session: &str, action: &str) -> Effect {
    crate::live::opencode::rules::effect(&state.rules_of(session), action, "a.txt")
}

#[test]
fn a_subagent_gets_its_own_agents_rules_and_one_with_foreign_ones_is_stopped_too() {
    let allow = json!([{ "action": "*", "resource": "*", "effect": "allow" }]);
    for list in [Value::Null, json!([]), json!("x"), allow] {
        let mut state = started(Level::AskAll);
        let mut created = subagent("kid", "ses_main");
        created["data"]["permissions"] = list;
        assert_eq!(play(&mut state, &created), rules_for(true));
    }
    // It copied its parent's, which isn't what its own agent may do.
    for level in [
        Level::Research,
        Level::Plan,
        Level::AskAll,
        Level::EditFreely,
        Level::Full,
    ] {
        let mut state = started(level);
        state.set_level(level);
        let mut created = subagent("kid", "ses_main");
        created["data"]["agent"] = json!("reviewer");
        created["data"]["permissions"] = super::super::rules::to_wire(&state.rules);
        // A session that only reads has no edit to lose.
        let expected = if level.reads_only() {
            Vec::new()
        } else {
            rules_for(false)
        };
        assert_eq!(play(&mut state, &created), expected);
        assert_eq!(effect_of(&state, "kid", "edit"), Effect::Deny, "{level:?}");
        // It has it now, so nothing is left to do for its own subagent.
        let own = state.rules_of("kid");
        state.gave(&own);
        created["data"]["permissions"] = super::super::rules::to_wire(&own);
        created["data"]["sessionID"] = json!("grandkid");
        created["data"]["parentID"] = json!("kid");
        assert!(play(&mut state, &created).is_empty());
        // More work for it, as another agent.
        let other = json!({ "sessionID": "kid", "agent": "general" });
        let selected = ev("session.agent.selected", other);
        assert_eq!(play(&mut state, &selected), rules_for(false));
        assert!(
            play(&mut state, &selected).is_empty(),
            "it runs as that already"
        );
        let edits = effect_of(&state, "kid", "edit");
        let main = effect_of(&state, "ses_main", "edit");
        assert_eq!(edits, main, "{level:?}");
        // One nobody knows may do nothing.
        let unknown = json!({ "sessionID": "kid", "agent": "new" });
        play(&mut state, &ev("session.agent.selected", unknown));
        assert_eq!(effect_of(&state, "kid", "read"), Effect::Deny);
    }
    // One this connection only hears of through the tool that started it is read first.
    let mut state = started(Level::AskAll);
    call(
        &mut state,
        "c1",
        "subagent",
        json!({ "description": "kid" }),
    );
    let progress = tool("c1", json!({ "metadata": { "sessionID": "old" } }));
    let read = Todo::CheckChild {
        session: "old".into(),
    };
    assert_eq!(
        play(&mut state, &ev("session.tool.progress", progress)),
        [read]
    );
}

#[test]
fn what_the_plan_agent_may_not_holds_for_every_agent_that_reads_only() {
    let mut state = started(Level::Research);
    let list = |action: &str| json!([{ "action": action, "resource": "*", "effect": "deny" }]);
    let agents = json!([
        { "id": "build", "permissions": list("webfetch") }, { "id": "plan", "permissions": list("grep") },
        { "id": "general", "permissions": list("glob") },
    ]);
    state.set_agents("build", &agents);
    state.set_level(Level::Research);
    play(&mut state, &subagent("kid", "ses_main"));
    let denied = |session: &str| {
        let all = ["read", "grep", "glob", "webfetch"].into_iter();
        let denied = all.filter(|action| effect_of(&state, session, action) == Effect::Deny);
        denied.collect::<Vec<_>>()
    };
    assert_eq!(denied("ses_main"), ["grep", "webfetch"]);
    assert_eq!(denied("kid"), ["grep", "glob"]);
}

/// What a file above forbids one agent, or every one, and never what it allows.
#[test]
fn what_the_settings_above_forbid_holds_for_each_agent() {
    let mut state = started(Level::Research);
    let bans = r#"{"permission":{"webfetch":"deny","edit":"allow"},"agent":{"general":{"permission":{"glob":"deny"}},
      "plan":{"permission":{"read":{"a.txt":"ask","b.txt":"deny"}}},"reviewer":{"permission":{"grep":"deny"}}}}"#;
    state.above = crate::agent::above::Above::of_text(bans);
    let allow = json!([{ "action": "*", "resource": "*", "effect": "allow" }]);
    let agents = ["build", "plan", "general"].map(|id| json!({ "id": id, "permissions": allow }));
    state.set_agents("build", &json!(agents));
    state.set_level(Level::Research);
    play(&mut state, &subagent("kid", "ses_main"));
    for (action, main, kid) in [
        ("webfetch", Effect::Deny, Effect::Deny),
        ("glob", Effect::Allow, Effect::Deny),
        ("grep", Effect::Allow, Effect::Allow),
        ("read", Effect::Ask, Effect::Ask),
        ("edit", Effect::Deny, Effect::Deny),
    ] {
        assert_eq!(effect_of(&state, "ses_main", action), main, "{action}");
        assert_eq!(effect_of(&state, "kid", action), kid, "{action}");
    }
    // What the plan agent may not counts where the user has switched that agent off as well.
    state.set_agents("build", &json!(agents[..1]));
    state.set_level(Level::Research);
    assert_eq!(effect_of(&state, "ses_main", "read"), Effect::Ask);
}

fn edits(path: &str) -> Value {
    json!({
        "action": "edit", "resources": [path],
        "metadata": { "files": [{ "file": path, "status": "modified" }] },
    })
}

#[test]
fn an_edit_is_answered_without_the_user_only_where_the_session_allows_it() {
    let asks_at = |level: Level, session: &str, agent: Value, path: &str| {
        let mut state = started(level);
        state.set_agents("build", &json!([{ "id": "build", "permissions": agent }, { "id": "general", "permissions": agent }]));
        state.set_level(level);
        play(&mut state, &subagent("kid", "ses_main"));
        out(&mut state);
        let request = with(edits(path), json!({ "sessionID": session }));
        let left = asks(&mut state, "r", request);
        let asked = kinds(&out(&mut state)) == ["request"];
        assert_ne!(
            matches!(left[..], [Todo::Allow { .. }]),
            asked,
            "one of both"
        );
        !asked
    };
    let allow = json!([{ "action": "*", "resource": "*", "effect": "allow" }]);
    let own = json!([
        { "action": "*", "resource": "*", "effect": "allow" },
        { "action": "edit", "resource": "docs/*", "effect": "ask" },
    ]);
    let freely = Level::EditFreely;
    for session in ["ses_main", "kid"] {
        assert!(asks_at(freely, session, allow.clone(), "src/a.rs"));
        for path in [
            "opencode.json",
            ".git/config",
            "D:/other/a.txt",
            "x/.Claude/a",
        ] {
            assert!(!asks_at(freely, session, allow.clone(), path), "{path}");
        }
        assert!(!asks_at(Level::AskAll, session, allow.clone(), "src/a.rs"));
        assert!(!asks_at(freely, session, own.clone(), "docs/a.md"));
        assert!(asks_at(freely, session, own.clone(), "src/a.rs"));
    }

    // Where a path leads isn't known, or our yes didn't arrive: the user is asked.
    let mut state = started(freely);
    state.set_level(freely);
    let request = with(edits("a.rs"), json!({ "id": "r", "sessionID": "ses_main" }));
    state.permission_asked(&request, Some(&Places::default()));
    assert_eq!(kinds(&out(&mut state)), ["request"]);
    let request = with(request, json!({ "id": "r2" }));
    state.ask_instead(&request);
    assert!(work(&mut state).is_empty());
    assert_eq!(kinds(&out(&mut state)), ["request"]);
}

#[test]
fn a_server_that_changes_is_looked_at_and_named_once() {
    let mut state = started(Level::AskAll);
    let changed = json!({ "type": "mcp.status.changed", "data": { "server": "x" } });
    assert_eq!(play(&mut state, &changed), [Todo::CheckServers]);
    let is = |name: &str, status: &str| json!({ "name": name, "status": { "status": status } });
    let listed = [
        is("gd-web", "connected"),
        is("x", "connected"),
        is("y", "disabled"),
    ];
    state.name_foreign(&listed);
    state.name_foreign(&listed);
    let events = out(&mut state);
    assert_eq!(kinds(&events), ["note"]);
    assert_eq!(events[0]["code"], "mcpForeign");
    let text = "opencode also uses x, a server GitDesktop didn't add.";
    assert_eq!(events[0]["text"], text);
}

#[test]
fn an_error_is_cut_only_after_its_secrets_are_gone() {
    let env = vec![("API_KEY".into(), "hush-hush-hush-1".into())];
    let launch = crate::live::driver::Launch {
        program: "opencode".into(),
        args: Vec::new(),
        env,
        cwd: "x".into(),
        container: None,
    };
    let mut state = started(Level::AskAll);
    state.secrets = Secrets::of(Some(&launch), &[]);
    let message = format!("{} hush-hush-hush-1 and more", "x".repeat(292));
    let error = json!({ "error": { "message": message } });
    play(&mut state, &ev("session.execution.failed", error));
    let events = out(&mut state);
    let error = done(&events)["error"].as_str().unwrap();
    assert!(!error.contains("hush"), "{error}");
    assert!(error.chars().count() <= 301);
}

#[test]
fn the_deepest_subagents_are_stopped_first() {
    let mut state = started(Level::AskAll);
    for (id, parent) in [("a", "ses_main"), ("b", "ses_main"), ("c", "a")] {
        play(&mut state, &subagent(id, parent));
    }
    let mut tried = HashSet::new();
    assert_eq!(state.deepest_running("ses_main", &tried), ["c"]);
    assert_eq!(state.deepest_running("a", &tried), ["c"]);
    assert!(state.deepest_running("b", &tried).is_empty());
    tried.insert("c".to_string());
    let mut next = state.deepest_running("ses_main", &tried);
    next.sort_unstable();
    assert_eq!(next, ["a", "b"]);
}

#[test]
fn a_subagents_later_round_sets_it_running_again() {
    let mut state = started(Level::AskAll);
    call(
        &mut state,
        "c1",
        "subagent",
        json!({ "description": "kid" }),
    );
    play(&mut state, &subagent("kid", "ses_main"));
    let progress = tool("c1", json!({ "metadata": { "sessionID": "kid" } }));
    play(&mut state, &ev("session.tool.progress", progress));
    let kids = |name: &str, data: Value| ev(name, with(data, json!({ "sessionID": "kid" })));
    let said = json!({ "assistantMessageID": "k1", "ordinal": 0, "text": "found it" });
    play(&mut state, &kids("session.text.ended", said));
    for end in ["succeeded", "started", "failed", "started", "interrupted"] {
        play(
            &mut state,
            &kids(&format!("session.execution.{end}"), json!({})),
        );
    }
    let seen = state.out.iter().filter_map(|event| match event {
        DriverEvent::Item {
            item: Item::Subagent {
                status, summary, ..
            },
        } => Some((*status, summary.is_some())),
        _ => None,
    });
    use SubagentStatus::{Done, Failed, Running, Stopped};
    assert_eq!(
        seen.collect::<Vec<_>>(),
        [
            (Running, false),
            (Done, true),
            (Running, false),
            (Failed, true),
            (Running, false),
            (Stopped, true)
        ]
    );
}

#[test]
fn a_call_id_with_a_slash_stays_one_part_of_an_items_id() {
    let mut state = started(Level::AskAll);
    call(&mut state, "a/b", "read", json!({ "path": "x" }));
    assert_eq!(out(&mut state)[0]["item"]["id"], "m1-a_b");
}

#[test]
fn fields_of_another_shape_end_no_turn_and_approve_nothing() {
    let mut seen = HashSet::new();
    let mut tried = 0;
    for event in PLAYED.iter().flat_map(|(name, _)| events(name)) {
        let name = event["type"].as_str().unwrap().to_string();
        if !seen.insert(name.clone()) {
            continue;
        }
        play(&mut started(Level::AskAll), &json!({ "type": name }));
        for path in paths(&event["data"], "") {
            for bad in [
                json!(null),
                json!(7),
                json!("x"),
                json!([1]),
                json!({ "a": 1 }),
            ] {
                let mut data = event["data"].clone();
                *data.pointer_mut(&path).unwrap() = bad;
                let mut state = started(Level::AskAll);
                play(&mut state, &json!({ "type": name, "data": data }));
                let ended = kinds(&out(&mut state)).contains(&"turnDone");
                assert!(
                    !ended || name.starts_with("session.execution."),
                    "{name} {path}"
                );
                tried += 1;
            }
        }
    }
    assert!(tried > 500, "{tried}");
}

/// A pointer to every value inside `value`.
fn paths(value: &Value, at: &str) -> Vec<String> {
    let inside: Vec<(String, &Value)> = match value {
        Value::Object(fields) => fields.iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(items) => {
            let items = items.iter().enumerate();
            items.map(|(at, v)| (at.to_string(), v)).collect()
        }
        _ => Vec::new(),
    };
    let mut found = Vec::new();
    for (key, value) in inside {
        let path = format!("{at}/{}", key.replace('~', "~0").replace('/', "~1"));
        found.extend(paths(value, &path));
        found.push(path);
    }
    found
}

fn found(messages: Vec<Value>, outcome: Option<&str>) -> Found {
    Found {
        id: "ses_main".into(),
        parent: None,
        session: Value::Null,
        missed: Vec::new(),
        messages,
        idle: outcome.map(|outcome| json!({ "type": "idle", "outcome": outcome })),
        permissions: json!([]),
        forms: json!([]),
        inbox: json!([]),
    }
}

#[test]
fn after_a_cut_the_text_is_whole_and_nothing_is_said_twice() {
    let all = lines("cut");
    let is_read = |line: &Value| {
        let path = line["reply"]["path"].as_str();
        path.is_some_and(|path| path.contains("/message"))
    };
    let at = all.iter().position(is_read).unwrap();
    let mut state = state(Level::AskAll);
    state.begin("msg_1");
    all[..at].iter().for_each(|line| {
        play(&mut state, &line["event"]);
    });
    let messages = all[at]["reply"]["body"]["data"].as_array().unwrap().clone();
    let active = json!({ "ses_main": { "type": "running" } });
    catch_up::apply(&mut state, &active, &[found(messages, None)], &[]);
    // Held words that are in the text already.
    let held = json!({ "assistantMessageID": "msg_2", "ordinal": 0, "delta": "word24 " });
    play(&mut state, &ev("session.text.delta", held));
    all[at + 1..].iter().for_each(|line| {
        play(&mut state, &line["event"]);
    });
    let mut text = String::new();
    for event in out(&mut state) {
        if event["item"]["type"] == "text" {
            text = event["item"]["text"].as_str().unwrap().into();
        } else if event["kind"] == "delta" {
            text += event["text"].as_str().unwrap();
        }
        let words: Vec<_> = text.split_whitespace().collect();
        let unique: HashSet<_> = words.iter().collect();
        assert_eq!(words.len(), unique.len(), "{text}");
    }
    let expected: Vec<String> = (0..60).map(|n| format!("word{n}")).collect();
    assert_eq!(text.split_whitespace().collect::<Vec<_>>(), expected);
}

fn whole(id: &str, content: Value) -> Value {
    json!({
        "id": id, "type": "assistant", "time": { "completed": 1 }, "finish": "stop",
        "tokens": { "input": 7 }, "content": content,
    })
}

#[test]
fn what_was_missed_is_told_from_what_the_sessions_hold_now() {
    let mut state = started(Level::AskAll);
    command(&mut state, "c1");
    asks_for(&mut state, "gone", "c1");
    call(
        &mut state,
        "c2",
        "subagent",
        json!({ "description": "kid" }),
    );
    play(&mut state, &subagent("kid", "ses_main"));
    let progress = tool("c2", json!({ "metadata": { "sessionID": "kid" } }));
    play(&mut state, &ev("session.tool.progress", progress));
    state.steer_sent("m-s", "steer");
    out(&mut state);

    let part = |id: &str, name: &str, input: Value| {
        let now = json!({ "status": "completed", "input": input, "metadata": { "exit": 0 } });
        json!({ "type": "tool", "id": id, "name": name, "state": now })
    };
    let answer = json!([
        part("c1", "shell", json!({ "command": "c1" })),
        { "type": "text", "text": "first" },
        part("c3", "read", json!({ "path": "a" })),
        { "type": "text", "text": "second" },
    ]);
    let steer = json!({ "id": "m-s", "type": "user", "text": "s" });
    let main = found(vec![steer, whole("m1", answer)], Some("succeeded"));
    let said = json!([{ "type": "text", "text": "kid said" }]);
    let mut kid = found(vec![whole("k1", said)], Some("succeeded"));
    kid.id = "kid".into();
    kid.parent = Some("ses_main".into());
    catch_up::apply(&mut state, &json!({}), &[main, kid], &[]);
    work(&mut state);
    let events = out(&mut state);
    for wanted in [
        json!({ "kind": "requestGone", "requestId": "gone" }),
        json!({ "kind": "steerRead", "itemId": "steer" }),
        json!({ "id": "m1-c1", "status": "done" }),
        json!({ "id": "m1-text-0", "text": "first" }),
        json!({ "id": "m1-text-1", "text": "second", "final": true }),
        json!({ "id": "m1-c3", "status": "done" }),
        json!({ "id": "m1-c2", "status": "done", "summary": "kid said" }),
    ] {
        let fits = |event: &&Value| {
            let mut fields = wanted.as_object().unwrap().iter();
            fields.all(|(key, value)| event[key] == *value || event["item"][key] == *value)
        };
        assert!(events.iter().any(|e| fits(&e)), "{wanted} in {events:#?}");
    }
    assert_eq!(done(&events)["usage"]["input"], 14);

    // What opened meanwhile, in a turn the server began.
    let mut state = super::state(Level::AskAll);
    let mut main = found(Vec::new(), None);
    let request = json!({ "id": "new", "sessionID": "ses_main", "action": "webfetch" });
    let page = json!({ "resources": ["https://a.example/"] });
    main.permissions = json!([with(request, page)]);
    let field = json!({ "key": "q0", "title": "Why?", "custom": true });
    let form = json!({ "id": "form", "sessionID": "ses_main", "fields": [field] });
    main.forms = json!([with(form, json!({ "metadata": { "kind": "question" } }))]);
    let active = json!({ "ses_main": { "type": "running" } });
    catch_up::apply(&mut state, &active, &[main], &[]);
    work(&mut state);
    let mut told = kinds(&out(&mut state)).join(" ");
    told = told.replace("turnStarted ", "");
    assert_eq!(told, "request request");
}

#[test]
fn a_background_command_that_ended_unseen_is_settled() {
    let mut state = started(Level::AskAll);
    command(&mut state, "c1");
    runs_in(&mut state, "c1", BASH);
    let moved = tool(
        "c1",
        json!({ "metadata": { "status": "running", "shellID": "sh" } }),
    );
    play(&mut state, &ev("session.tool.success", moved));
    play(&mut state, &ends("succeeded"));
    out(&mut state);
    assert_eq!(state.running_shells(), ["sh"]);
    let shell = json!({ "id": "sh", "status": "exited", "exit": 4 });
    catch_up::apply(&mut state, &json!({}), &[], &[shell]);
    work(&mut state);
    let events = out(&mut state);
    assert_eq!(events[0]["item"]["status"], "failed");
    assert_eq!(events[0]["item"]["exitCode"], 4);
}

#[test]
fn a_turns_own_messages_end_at_its_prompt_or_at_the_work_before() {
    let of = |id: &str, kind: &str| json!({ "id": id, "type": kind });
    let newest_first = [
        of("i2", "idle"),
        of("a2", "assistant"),
        of("p2", "user"),
        of("i1", "idle"),
        of("a1", "assistant"),
        of("i0", "idle"),
        of("a0", "assistant"),
    ];
    let prompt = |id: &str| From::Prompt(id.into());
    let after = |id: &str| From::After(id.into());
    let nothing: &[&str] = &[];
    for (from, works, missed, ids, idle) in [
        (prompt("p2"), true, nothing, &["p2", "a2"][..], Some("i2")),
        // Not read yet, so what is there belongs to the turn before.
        (prompt("p3"), true, nothing, &[], None),
        (From::Newest, true, nothing, &["p2", "a2"], Some("i2")),
        (after("a1"), true, nothing, &["p2", "a2"], Some("i2")),
        (after("a1"), false, nothing, &["p2", "a2"], Some("i2")),
        (after("a0"), false, &["a1"], &["p2", "a2"], Some("i2")),
        // What an idle session said was told when it said it.
        (after("a2"), false, nothing, &[], None),
        (From::Newest, false, nothing, &[], None),
        (after("gone"), false, nothing, &[], None),
        (after("gone"), true, nothing, &["p2", "a2"], Some("i2")),
    ] {
        let (over, messages, end) = catch_up::turns(newest_first.to_vec(), &from, works, works);
        let named = |messages: &[Value]| -> Vec<String> {
            let ids = messages
                .iter()
                .map(|m| m["id"].as_str().unwrap().to_string());
            ids.collect()
        };
        assert_eq!(named(&messages), ids, "{from:?} {works}");
        let end = end.as_ref().and_then(|end| end["id"].as_str());
        assert_eq!(end, idle, "{from:?} {works}");
        let over: Vec<String> = over.iter().flat_map(|(turn, _)| named(turn)).collect();
        assert_eq!(over, missed, "{from:?} {works}");
    }
    // Still running, or cut off without a mark.
    for (works, ids) in [(true, 1), (false, 0)] {
        let (_, messages, end) =
            catch_up::turns(newest_first[1..].to_vec(), &after("p2"), works, works);
        assert_eq!((messages.len(), end), (ids, None));
    }
    // A turn waits for its end here, and the server says that nothing runs: that end is the
    // earlier one, and what came after it is no turn to wait for.
    for (runs, ids, idle) in [(true, 2, None), (false, 1, Some("i1"))] {
        let of_it = newest_first[1..].to_vec();
        let (_, messages, end) = catch_up::turns(of_it, &after("a0"), true, runs);
        let end = end.as_ref().and_then(|end| end["id"].as_str());
        assert_eq!((messages.len(), end), (ids, idle), "{runs}");
    }
}

#[test]
fn turns_missed_whole_are_told_one_by_one() {
    let mut state = state(Level::AskAll);
    let idle = |outcome: &str| json!({ "type": "idle", "outcome": outcome });
    let says = |text: &str| json!([{ "type": "text", "text": text }]);
    let mut main = found(vec![whole("m2", says("second"))], Some("failed"));
    main.missed = vec![(vec![whole("m1", says("first"))], idle("succeeded"))];
    catch_up::apply(&mut state, &json!({}), &[main], &[]);
    work(&mut state);
    let events = out(&mut state);
    let told: Vec<&str> = kinds(&events)
        .into_iter()
        .filter(|kind| kind.starts_with("turn"))
        .collect();
    assert_eq!(told, ["turnStarted", "turnDone", "turnStarted", "turnDone"]);
    let ends: Vec<_> = events.iter().filter(|e| e["kind"] == "turnDone").collect();
    assert_eq!(
        (&ends[0]["outcome"], &ends[1]["outcome"]),
        (&json!("done"), &json!("failed"))
    );
    assert_eq!(ends[0]["usage"]["input"], 7);
    assert_eq!(ends[1]["usage"]["input"], 7, "each its own");
    assert_eq!(state.seen(), Some("m2"));
    assert!(state.is_idle());
}

/// A log's events with the times a server gives them, which the logs here leave out.
fn timed(name: &str) -> Vec<Value> {
    let events = events(name).into_iter().enumerate();
    let timed = events.map(|(at, event)| with(event, json!({ "created": at })));
    timed.collect()
}

/// What the main session's messages hold once `events` have happened, newest first. Made up
/// from the events, in the shape of the recorded replies.
fn history(events: &[Value]) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::new();
    let mut inbox = std::collections::HashMap::new();
    for event in events {
        let data = &event["data"];
        if data["sessionID"] != "ses_main" {
            continue;
        }
        let name = event["type"].as_str().unwrap();
        let id = data["assistantMessageID"].as_str();
        let mut at = messages.iter_mut().rev();
        let message = at.find(|m| id.is_some() && m["id"].as_str() == id);
        if let Some(outcome) = name.strip_prefix("session.execution.") {
            if outcome != "started" {
                let time = json!({ "created": event["created"] });
                messages.push(json!({ "id": format!("idle-{}", event["created"]),
                    "type": "idle", "outcome": outcome, "time": time }));
            }
            continue;
        }
        match (name, message) {
            ("session.inbox.enqueued", _) => {
                inbox.insert(data["inboxID"].to_string(), data["item"].clone());
            }
            ("session.inbox.delivered", _) => {
                let item = &inbox[&data["inboxID"].to_string()];
                let of = json!({ "id": data["inboxID"], "type": item["type"] });
                messages.push(with(of, item["payload"].clone()));
            }
            ("session.step.started", _) => messages.push(json!({ "id": id, "type": "assistant",
                "model": data["model"], "time": { "completed": null }, "content": [] })),
            ("session.text.ended", Some(message)) => {
                let text = json!({ "type": "text", "text": data["text"] });
                message["content"].as_array_mut().unwrap().push(text);
            }
            ("session.tool.called", Some(message)) => {
                let now = json!({ "status": "running", "input": data["input"] });
                let part = json!({ "type": "tool", "id": data["id"], "name": "subagent",
                    "state": now });
                message["content"].as_array_mut().unwrap().push(part);
            }
            ("session.tool.success", Some(message)) => {
                let part = message["content"]
                    .as_array_mut()
                    .unwrap()
                    .last_mut()
                    .unwrap();
                part["state"]["status"] = json!("completed");
                part["state"]["metadata"] = json!({ "sessionID": "ses_child" });
            }
            ("session.step.ended", Some(message)) => {
                message["time"]["completed"] = json!(1);
                for key in ["finish", "tokens", "cost"] {
                    message[key] = data[key].clone();
                }
            }
            _ => {}
        }
    }
    messages.reverse();
    messages
}

/// What waits in the main session's inbox after `events`.
fn inbox(events: &[Value]) -> Value {
    let of = |name: &str| -> Vec<&Value> {
        let events = events.iter().filter(|e| e["type"] == name);
        let of_main = events.filter(|e| e["data"]["sessionID"] == "ses_main");
        of_main.map(|e| &e["data"]).collect()
    };
    let read = of("session.inbox.delivered");
    let waiting = of("session.inbox.enqueued").into_iter();
    let waiting = waiting.filter(|item| read.iter().all(|r| r["inboxID"] != item["inboxID"]));
    waiting
        .map(|item| with(item["item"].clone(), json!({ "id": item["inboxID"] })))
        .collect()
}

/// Catches up with what the main session holds after `events`, as after a lost stream. `runs`
/// is what the server says before that is read, and what it says afterwards.
fn caught_up(state: &mut State, events: &[Value], (mut runs, still): (bool, bool)) {
    let from = match (state.turn_prompt(), state.seen()) {
        (Some(prompt), _) => From::Prompt(prompt.into()),
        (None, Some(seen)) => From::After(seen.into()),
        (None, None) => From::Newest,
    };
    let works = runs || !state.is_idle();
    let held = history(events);
    catch_up::describe(state, &held);
    let mut told = catch_up::turns(held, &from, works, runs);
    if runs && told.2.is_some() {
        runs = still;
        if still {
            told = catch_up::all_over(told);
        }
    }
    let (missed, messages, idle) = told;
    let mut main = found(messages, None);
    (main.missed, main.idle, main.inbox) = (missed, idle, inbox(events));
    let active = match runs {
        true => json!({ "ses_main": { "type": "running" } }),
        false => json!({}),
    };
    catch_up::apply(state, &active, &[main], &[]);
    work(state);
}

fn end_of_main(events: &[Value], nth: usize) -> usize {
    let is_end = |e: &Value| {
        e["type"] == "session.execution.succeeded" && e["data"]["sessionID"] == "ses_main"
    };
    let mut ends = (0..events.len()).filter(|&at| is_end(&events[at]));
    ends.nth(nth).unwrap()
}

/// Each turn's start, its answer and its end, with what it used.
fn turns_told(events: &[Value]) -> Vec<String> {
    let told = events.iter().filter_map(|e| match e["kind"].as_str()? {
        "turnStarted" => Some(format!("began: {}", e["prompt"].as_str().unwrap_or("-"))),
        "turnDone" => Some(format!(
            "{}: {} in, {}",
            e["outcome"].as_str()?,
            e["usage"]["input"],
            e["costUsd"]
        )),
        "item" if e["item"]["final"] == true => Some(e["item"]["text"].as_str()?.to_string()),
        _ => None,
    });
    told.collect()
}

#[test]
fn a_background_answer_missed_in_our_turn_is_a_turn_of_its_own() {
    let mut events = timed("child");
    // A subagent's own steps count for whichever turn runs, so they would hide what is counted
    // twice.
    events.retain(|e| e["data"]["sessionID"] != "ses_child");
    let (first, second) = (end_of_main(&events, 0), end_of_main(&events, 1));
    let began = events.iter().rposition(|e| {
        e["type"] == "session.execution.started" && e["data"]["sessionID"] == "ses_main"
    });
    let ours = ["started child", "done: 2000 in, 0.0208"];
    let woken = [
        "began: Background work ended: kid",
        "ok",
        "done: 1000 in, 0.0104",
    ];
    let both = [&ours[..], &woken[..]].concat();
    let began = began.unwrap();
    let places = [
        5,
        9,
        12,
        first - 1,
        first,
        first + 1,
        began,
        began + 1,
        began + 2,
        began + 4,
        second - 2,
        second,
        second + 1,
    ];
    let runs_at = |at: usize| at <= first || (began + 1..=second).contains(&at);
    let mut tried = 0;
    // The stream is lost and opened again, then the server is asked what runs, then for the
    // messages. Each can fall anywhere.
    for lost_at in places {
        let later = |at: usize| places.into_iter().filter(move |&place| place >= at);
        for opened_at in later(lost_at) {
            for asked_at in later(opened_at) {
                for read_at in later(asked_at) {
                    let mut state = state(Level::AskAll);
                    state.begin("msg_1");
                    events[..lost_at].iter().for_each(|event| {
                        play(&mut state, event);
                    });
                    let runs = (runs_at(asked_at), runs_at(read_at));
                    caught_up(&mut state, &events[..read_at], runs);
                    events[opened_at..].iter().for_each(|event| {
                        play(&mut state, event);
                    });
                    let case = format!(
                        "lost {lost_at}, opened {opened_at}, asked {asked_at}, read {read_at}"
                    );
                    assert_eq!(turns_told(&out(&mut state)), both, "{case}");
                    assert!(state.is_idle(), "{case}");
                    tried += 1;
                }
            }
        }
    }
    assert!(tried > 1_000, "{tried}");
}

#[test]
fn a_message_not_yet_read_when_a_missed_turn_ended_is_still_held() {
    let mut state = started(Level::AskAll);
    state.steer_sent("m-s", "steer");
    let idle = json!({ "type": "idle", "outcome": "succeeded" });
    let says = |text: &str| json!([{ "type": "text", "text": text }]);
    let steer = json!({ "id": "m-s", "type": "user", "text": "s" });
    let mut main = found(vec![steer, whole("m2", says("second"))], Some("succeeded"));
    main.missed = vec![(vec![whole("m1", says("first"))], idle)];
    catch_up::apply(&mut state, &json!({}), &[main], &[]);
    work(&mut state);
    let events = out(&mut state);
    let of = |kind: &str| -> Vec<&Value> { events.iter().filter(|e| e["kind"] == kind).collect() };
    assert_eq!(of("turnDone")[0]["heldSteers"], json!(["steer"]));
    assert_eq!(of("turnStarted")[0]["steerIds"], json!(["steer"]));
    assert_eq!(of("turnDone")[1]["heldSteers"], json!([]));
}

#[test]
fn a_stop_waits_for_what_runs_after_a_missed_end() {
    let mut state = started(Level::AskAll);
    assert!(state.begin_stop());
    let idle = json!({ "type": "idle", "outcome": "succeeded" });
    let says = json!([{ "type": "text", "text": "first" }]);
    let mut main = found(vec![json!({ "id": "w", "type": "synthetic" })], None);
    main.missed = vec![(vec![whole("m1", says)], idle)];
    let active = json!({ "ses_main": { "type": "running" } });
    catch_up::apply(&mut state, &active, &[main], &[]);
    assert!(!state.main_ended());
}

/// The end of the turn stands in the history and waits in the new stream as well.
#[test]
fn a_step_told_twice_counts_once_also_after_its_turn() {
    let events = timed("cut");
    for cut in [6, events.len() - 4] {
        for opened_at in cut..events.len() {
            let mut state = state(Level::AskAll);
            state.begin("msg_1");
            events[..cut].iter().for_each(|event| {
                play(&mut state, event);
            });
            caught_up(&mut state, &events, (false, false));
            assert_eq!(done(&out(&mut state))["usage"]["input"], 1000);
            state.begin("p2");
            events[opened_at..].iter().for_each(|event| {
                play(&mut state, event);
            });
            assert!(out(&mut state).is_empty(), "opened at {opened_at}");
            state.apply(&ev("session.inbox.delivered", json!({ "inboxID": "p2" })));
            play(&mut state, &step("next", json!({ "cost": 0.5 })));
            play(&mut state, &ends("succeeded"));
            let events = out(&mut state);
            let done = done(&events);
            assert_eq!(done["usage"]["input"], 10, "opened at {opened_at}");
            assert_eq!(done["costUsd"], 0.5, "opened at {opened_at}");
        }
    }
}

/// The server's clock is set back between two turns, on a connection that was never lost and on
/// one that was.
#[test]
fn a_live_turn_ends_whatever_the_clock_says() {
    let events = timed("cut");
    for was_lost in [false, true] {
        let mut state = state(Level::AskAll);
        state.begin("msg_1");
        if was_lost {
            caught_up(&mut state, &events, (false, false));
        } else {
            events.iter().for_each(|event| {
                play(&mut state, event);
            });
        }
        done(&out(&mut state));
        for (turn, name) in [(1, "p2"), (2, "p3")] {
            let main = |more: Value| with(json!({ "sessionID": "ses_main" }), more);
            let at = |event: Value| with(event, json!({ "created": -10 * turn }));
            state.begin(name);
            let started = ev("session.execution.started", main(json!({})));
            play(&mut state, &at(started));
            state.apply(&ev(
                "session.inbox.delivered",
                main(json!({ "inboxID": name })),
            ));
            play(&mut state, &step(name, json!({})));
            play(&mut state, &at(ends("succeeded")));
            let told = out(&mut state);
            assert_eq!(done(&told)["outcome"], "done", "{was_lost} {name}");
        }
    }
}

#[test]
fn a_tool_that_ended_never_runs_again() {
    let mut state = started(Level::AskAll);
    command(&mut state, "c1");
    call(
        &mut state,
        "c2",
        "subagent",
        json!({ "description": "kid" }),
    );
    play(&mut state, &subagent("kid", "ses_main"));
    let progress = || {
        let data = tool("c2", json!({ "metadata": { "sessionID": "kid" } }));
        ev("session.tool.progress", data)
    };
    play(&mut state, &progress());
    let success = tool("c1", json!({ "metadata": { "exit": 0 } }));
    play(&mut state, &ev("session.tool.success", success));
    play(
        &mut state,
        &ev("session.execution.succeeded", json!({ "sessionID": "kid" })),
    );
    play(&mut state, &progress());
    assert!(!state.is_running("kid"));
    play(&mut state, &step("m1", json!({})));
    play(&mut state, &ends("succeeded"));
    out(&mut state);

    // Its turn is over, and so is everything known of the call.
    command(&mut state, "c1");
    asks_for(&mut state, "late", "c1");
    let part = json!({ "id": "c1", "name": "shell", "state": { "input": { "command": "c1" } } });
    state.tool_found("ses_main", "m1", &part);
    assert_eq!(out(&mut state), [] as [Value; 0]);
}

#[test]
fn an_answer_belongs_to_its_own_request() {
    let mut state = started(Level::AskAll);
    for id in ["c1", "c2"] {
        command(&mut state, id);
        asks_for(&mut state, &format!("r-{id}"), id);
    }
    let approve = |id: &str| Reply::Approve {
        option_id: id.into(),
    };
    for wrong in [approve("always"), approve(""), Reply::Skip, Reply::Unknown] {
        assert!(state.answer("r-c1", &wrong).is_err());
        assert!(state.is_open("r-c1"));
    }
    for id in ["r-c2", "r-c1"] {
        let send = state.answer(id, &approve("session")).unwrap();
        let once = Send::Permission {
            session: "ses_main".into(),
            body: json!({ "decision": "once" }),
        };
        assert_eq!(send, Some(once));
        state.answered(id);
    }
    assert_eq!(
        state.answer("r-c1", &approve("once")).unwrap(),
        None,
        "over"
    );
    // An answer that didn't get there leaves the request as it was.
    asks_for(&mut state, "again", "c1");
    state.answer("again", &no()).unwrap();
    state.unanswered("again");
    assert!(state.is_open("again"));
    // The option that declines is a no, however it is sent.
    let no = state.answer("again", &approve("no")).unwrap();
    let Some(Send::Permission { body, .. }) = no else {
        panic!("{no:?}");
    };
    assert_eq!(body["decision"], "reject");
}

#[test]
fn a_command_is_shown_whole_and_one_outside_has_no_lasting_yes() {
    let asked = played("compound").into_iter();
    let asked: Vec<Approval> = asked
        .filter(|event| event["kind"] == "request")
        .map(|event| serde_json::from_value(event["request"].clone()).unwrap())
        .collect();
    let [outside, command] = &asked[..] else {
        panic!("{asked:?}");
    };
    for request in [outside, command] {
        let shown = request.command.as_deref();
        assert_eq!(shown, Some("Set-Location C:/temp; Get-Location"));
        assert_eq!(request.cwd.as_deref(), Some(FOLDER));
    }
    let ids = |a: &Approval| -> Vec<String> { a.options.iter().map(|o| o.id.clone()).collect() };
    assert_eq!(ids(outside), ["once", "no"]);
    assert_eq!(ids(command), ["once", "session", "no"]);
    assert_eq!(outside.paths, Some(vec!["C:/temp".into()]));
}

#[test]
fn a_request_whose_command_isnt_known_is_looked_for_once() {
    let mut state = started(Level::AskAll);
    let left = asks_for(&mut state, "r", "c9");
    let [Todo::Look { request }] = &left[..] else {
        panic!("{left:?}");
    };
    let input = json!({ "input": { "command": "echo hi; ls" } });
    let part = json!({ "id": "c9", "name": "shell", "state": input });
    state.tool_found("ses_main", "m1", &part);
    state.permission_asked(request, Some(&Places::default()));
    let shown = out(&mut state).pop().unwrap();
    assert_eq!(shown["request"]["command"], "echo hi; ls");

    let mut state = started(Level::AskAll);
    state.permission_asked(request, Some(&Places::default()));
    let shown = out(&mut state).pop().unwrap();
    assert_eq!(shown["request"]["command"], "ls");
    let options = shown["request"]["options"].as_array().unwrap();
    assert_eq!(
        options.len(),
        2,
        "no lasting yes to a command known in part"
    );
}

#[test]
fn nothing_is_said_after_the_exit() {
    let mut state = started(Level::AskAll);
    state.exited(Some(1), "bye");
    state.end_turn(End {
        outcome: Outcome::Done,
        error: None,
        limit: false,
    });
    work(&mut state);
    let text = json!({ "assistantMessageID": "m", "ordinal": 0 });
    play(&mut state, &ev("session.text.started", text));
    assert_eq!(kinds(&out(&mut state)), ["exited"]);
}
