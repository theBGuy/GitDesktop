//! What the CLIs say, as events.

use std::collections::HashMap;

use super::super::client::CallError;
use super::super::options::Options;
use super::*;
use crate::live::contract::{Answer, Reply};

const FIXTURES: [(&str, &str); 29] = {
    macro_rules! fixture {
        ($name:literal) => {
            (
                $name,
                include_str!(concat!("../../fixtures/acp/", $name, ".jsonl")),
            )
        };
    }
    [
        fixture!("copilot-edit-command"),
        fixture!("copilot-outside"),
        fixture!("copilot-decline"),
        fixture!("copilot-stop-command"),
        fixture!("copilot-stop-approval"),
        fixture!("copilot-subagent"),
        fixture!("copilot-two-subagents"),
        fixture!("copilot-background"),
        fixture!("copilot-async-command"),
        fixture!("copilot-mcp"),
        fixture!("copilot-todos"),
        fixture!("copilot-quota"),
        fixture!("copilot-gave-up"),
        fixture!("copilot-load"),
        fixture!("copilot-options"),
        fixture!("copilot-effort-refused"),
        fixture!("agy-edit-command"),
        fixture!("agy-ask-edit"),
        fixture!("agy-decline"),
        fixture!("agy-stop-command"),
        fixture!("agy-stop-steer"),
        fixture!("agy-question"),
        fixture!("agy-several-picks"),
        fixture!("agy-steer"),
        fixture!("agy-mcp-steps"),
        fixture!("agy-subagent"),
        fixture!("agy-late-command"),
        fixture!("agy-resume"),
        fixture!("agy-options"),
    ]
};

fn fixture(name: &str) -> &'static str {
    let found = FIXTURES.iter().find(|(known, _)| *known == name);
    found.unwrap_or_else(|| panic!("no fixture {name}")).1
}

/// The reply a user would have given for the answer that was captured, and what goes out.
fn user_reply(asked: &Value, sent: &Value) -> (Reply, Value) {
    let result = &sent["result"];
    if let Some(content) = result["content"].as_object() {
        let answer = |(key, value): (&String, &Value)| {
            let schema = &asked["requestedSchema"]["properties"][key];
            let list = [&schema["oneOf"], &schema["items"]["anyOf"]];
            let list = list.into_iter().find_map(Value::as_array).unwrap();
            let picked = match value.as_array() {
                Some(picked) => picked.clone(),
                None => vec![value.clone()],
            };
            let label = |value: &Value| {
                let choice = list.iter().find(|choice| choice["const"] == *value);
                choice.unwrap()["title"].as_str().unwrap().to_string()
            };
            Answer {
                question_id: key.clone(),
                labels: picked.iter().map(label).collect(),
                text: None,
            }
        };
        let answers = content.iter().map(answer).collect();
        return (Reply::Answer { answers }, sent.clone());
    }
    let option = result["outcome"]["optionId"].as_str().unwrap();
    let approve = |id: &str| Reply::Approve {
        option_id: id.into(),
    };
    let mut goes_out = sent.clone();
    let reply = match option {
        "allow_once" | "allow" => approve("once"),
        // The CLI is told "once" whatever the engine remembers.
        "allow_always" => {
            goes_out["result"]["outcome"]["optionId"] = json!("allow_once");
            approve("session")
        }
        "reject_once" | "deny" => Reply::Decline { feedback: None },
        other => panic!("no such option: {other}"),
    };
    (reply, goes_out)
}

/// Plays a captured conversation: what GitDesktop sent goes through the mapper's own
/// methods, and each answer has to come out as it was sent.
fn play(name: &str) -> (Talk, Vec<Value>) {
    let agent = if name.starts_with("copilot") {
        Agent::Copilot
    } else {
        Agent::Antigravity
    };
    let mut settings = turn_settings(Access::Edit, Permission::AskAll);
    if name == "copilot-mcp" {
        settings.mcp = vec![server("web"), server("webprobe")];
    }
    let mut talk = Talk::new(agent, &settings);
    let lines = fixture(name).lines();
    let lines: Vec<Value> = lines.map(|l| serde_json::from_str(l).unwrap()).collect();
    let session = lines.iter().find_map(|line| {
        let m = &line["m"];
        let ids = [&m["params"]["sessionId"], &m["result"]["sessionId"]];
        ids.into_iter().find_map(Value::as_str)
    });
    talk.mapper.session = session.map(str::to_string);
    let mut calls = HashMap::new();
    let mut asked = HashMap::new();
    let mut unsent = Vec::new();
    let mut seen = Vec::new();
    for line in &lines {
        let m = &line["m"];
        let method = m["method"].as_str();
        let now = talk.now();
        if line["dir"] == "in" {
            match (method, m.get("id")) {
                (Some(method), None) => talk.mapper.notified(method, &m["params"], now),
                (Some(method), Some(id)) => {
                    talk.mapper.asked(id.clone(), method, &m["params"], now);
                    talk.look(now);
                    let new = talk.events();
                    let request = of_kind(&new, "request")[0]["request"]["id"].clone();
                    asked.insert(id.to_string(), (request, m["params"].clone()));
                    seen.extend(new);
                }
                (None, _) => {
                    let id = m["id"].as_u64().unwrap();
                    let result = match m.get("error") {
                        Some(error) => Err(CallError::Refused {
                            code: error["code"].as_i64().unwrap(),
                            message: error["message"].as_str().unwrap().into(),
                        }),
                        None => Ok(m["result"].clone()),
                    };
                    match calls.get(&id).copied() {
                        Some("session/prompt") => talk.mapper.answered(id, result, now),
                        _ => talk.mapper.configured(&m["result"]),
                    }
                }
            }
        } else {
            match method {
                Some("session/prompt") => {
                    let steer = talk.mapper.is_running().then(|| "the-steer".to_string());
                    talk.mapper.prompted(m["id"].as_u64().unwrap(), steer);
                }
                Some("session/cancel") => {
                    talk.mapper.interrupt();
                    unsent = talk.mapper.take_answers();
                    assert_eq!(unsent.remove(0), *m, "{name}");
                }
                None if m["result"]["outcome"]["outcome"] == "cancelled" => {
                    assert_eq!(unsent.remove(0), *m, "{name}");
                }
                None => {
                    let (request, params) = &asked[&m["id"].to_string()];
                    let (reply, goes_out) = user_reply(params, m);
                    let request = request.as_str().unwrap();
                    talk.mapper.reply(request, &reply).unwrap();
                    assert_eq!(talk.mapper.take_answers(), [goes_out], "{name}");
                }
                Some(_) => {}
            }
            if let (Some(id), Some(method)) = (m["id"].as_u64(), method) {
                calls.insert(id, method);
            }
        }
        seen.extend(talk.events());
    }
    assert!(unsent.is_empty(), "{name}: {unsent:?}");
    assert!(talk.mapper.take_answers().is_empty(), "{name}");
    (talk, seen)
}

#[test]
fn every_fixture_gives_its_events() {
    let expected = include_str!("../../fixtures/acp/expected.json");
    let expected: Value = serde_json::from_str(expected).unwrap();
    assert_eq!(expected.as_object().unwrap().len(), FIXTURES.len());
    let mut wrong = Vec::new();
    for (name, _) in FIXTURES {
        let (_, events) = play(name);
        let ends = of_kind(&events, "turnDone").len();
        let prompts = fixture(name).contains("session/prompt");
        let unfinished = ["agy-options", "agy-resume"].contains(&name);
        assert_eq!(ends, usize::from(prompts && !unfinished), "{name}");
        if Value::from(events.clone()) != expected[name] {
            wrong.push(format!("@@{name} {}", Value::from(events)));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// The texts of `events`, and whether each is the final one.
fn texts(events: &[Value]) -> Vec<(String, bool)> {
    let items = of_kind(events, "item").into_iter().map(|e| &e["item"]);
    let items = items.filter(|item| item["type"] == "text");
    items
        .map(|item| {
            let text = item["text"].as_str().unwrap().to_string();
            (text, item["final"] == true)
        })
        .collect()
}

#[test]
fn a_steered_turn_ends_with_its_last_answer() {
    let (_, events) = play("agy-steer");
    let end = done(&events);
    assert_eq!(end["outcome"], "done");
    let used = json!({ "input": 4442, "output": 127, "cacheRead": 25541, "cacheWrite": 0 });
    assert_eq!(end["usage"], used);
    let read = events.iter().position(|e| e["kind"] == "steerRead");
    assert_eq!(events[read.unwrap()]["itemId"], "the-steer");
}

const END: &str = r#"{ "stopReason": "end_turn" }"#;

fn end_turn() -> Value {
    serde_json::from_str(END).unwrap()
}

fn model_call(talk: &mut Talk) -> Vec<Value> {
    talk.told(json!({
        "sessionUpdate": "usage_update", "used": 1, "size": 2,
        "_meta": { "antigravity": { "turnUsage": {} } },
    }))
}

#[test]
fn a_steer_counts_as_read_only_when_it_must_have_been() {
    let mut talk = Talk::running(Agent::Antigravity);
    let first = talk.calls;
    let second = talk.prompt(Some("a"));
    model_call(&mut talk);
    model_call(&mut talk);
    assert!(talk.answered(first, end_turn()).is_empty());
    assert!(of_kind(&model_call(&mut talk), "steerRead").is_empty());
    // A third message gets the second one answered too, read or not.
    let third = talk.prompt(Some("b"));
    assert!(talk.answered(second, end_turn()).is_empty());
    let read = model_call(&mut talk);
    assert_eq!(of_kind(&read, "steerRead")[0]["itemId"], "a");
    assert!(of_kind(&model_call(&mut talk), "steerRead")
        .iter()
        .all(|e| e["itemId"] == "b"));
    let events = talk.answered(third, end_turn());
    assert_eq!(done(&events)["outcome"], "done");
}

#[test]
fn an_unread_steer_stays_unread_after_a_stop() {
    let (_, events) = play("agy-stop-steer");
    assert!(of_kind(&events, "steerRead").is_empty());
    assert_eq!(done(&events)["outcome"], "stopped");
}

#[test]
fn a_steer_that_fails_leaves_the_turn_alone() {
    for first_answered in [true, false] {
        let mut talk = Talk::running(Agent::Antigravity);
        let first = talk.calls;
        let second = talk.prompt(Some("a"));
        if first_answered {
            assert!(talk.answered(first, end_turn()).is_empty());
        }
        let now = talk.now();
        let error = CallError::Refused {
            code: -32603,
            message: "no".into(),
        };
        talk.mapper.answered(second, Err(error), now);
        let mut events = talk.events();
        if !first_answered {
            assert!(events.is_empty());
            events = talk.answered(first, end_turn());
        }
        assert_eq!(done(&events)["outcome"], "done");
        assert!(of_kind(&events, "steerRead").is_empty());
    }
}

#[test]
fn a_stop_outranks_every_answer() {
    let answers = [
        Ok(end_turn()),
        Ok(json!({ "stopReason": "cancelled" })),
        Err(CallError::Refused {
            code: -32800,
            message: "Request cancelled".into(),
        }),
    ];
    for answer in answers {
        let mut talk = Talk::running(Agent::Copilot);
        talk.tool("t", json!({ "kind": "read" }));
        talk.mapper.interrupt();
        let sent = talk.mapper.take_answers();
        assert_eq!(sent[0]["method"], "session/cancel");
        let now = talk.now();
        talk.mapper.answered(1, answer, now);
        let events = talk.events();
        assert_eq!(events[0]["item"]["status"], "stopped");
        assert_eq!(done(&events)["outcome"], "stopped");
        assert_eq!(done(&events)["error"], Value::Null);
    }
}

#[test]
fn the_cancel_goes_ahead_of_the_answers() {
    let mut talk = Talk::running(Agent::Antigravity);
    let call = json!({ "toolCallId": "t", "kind": "execute", "rawInput": { "CommandLine": "x" } });
    let options = json!([{ "optionId": "deny", "kind": "reject_once" }]);
    let params = json!({ "toolCall": call, "options": options });
    talk.asks(json!("1"), "session/request_permission", params.clone());
    let form = json!({ "mode": "form", "requestedSchema": { "properties": {
        "q": { "type": "string", "title": "?" },
    } } });
    talk.asks(json!("2"), "elicitation/create", form);
    talk.mapper.interrupt();
    let sent = talk.mapper.take_answers();
    assert_eq!(sent[0]["method"], "session/cancel");
    assert_eq!(
        sent[1]["result"],
        json!({ "outcome": { "outcome": "cancelled" } })
    );
    assert_eq!(sent[2]["result"], json!({ "action": "cancel" }));
    // One that was already on its way is answered too.
    assert!(talk
        .asks(json!("3"), "session/request_permission", params)
        .is_empty());
    let late = talk.mapper.take_answers();
    assert_eq!(
        late[0]["result"],
        json!({ "outcome": { "outcome": "cancelled" } })
    );
}

#[test]
fn stopping_an_idle_conversation_sends_nothing() {
    let mut talk = Talk::new(Agent::Copilot, &editing());
    talk.mapper.interrupt();
    assert!(talk.mapper.take_answers().is_empty());
}

#[test]
fn a_decline_leaves_nothing_after_the_no() {
    for name in ["copilot-decline", "agy-decline"] {
        let (_, events) = play(name);
        let asked = events.iter().position(|e| e["kind"] == "request").unwrap();
        let after = &events[asked + 1..];
        let [tool, end] = after else {
            panic!("{name}: {after:?}")
        };
        assert_eq!(tool["item"]["status"], "declined", "{name}");
        assert_eq!(tool["item"].get("output"), None, "{name}");
        assert_eq!(end["outcome"], "done", "{name}");
    }
}

// ----------------------------------------------------------------- failures told as text

#[test]
fn copilot_out_of_quota() {
    let (_, events) = play("copilot-quota");
    assert!(texts(&events).is_empty());
    let [.., note, end] = &events[..] else {
        panic!("{events:?}")
    };
    assert_eq!(note["code"], "limit");
    assert_eq!(end["outcome"], "failed");
    assert_eq!(end["error"], "You have no quota (Request ID: 0000:1111)");
}

#[test]
fn an_answer_that_starts_like_a_failure() {
    let used =
        json!({ "stopReason": "end_turn", "usage": { "inputTokens": 5, "outputTokens": 1 } });
    for (text, pieces) in [
        ("Error: 404 means the page is missing.", 1),
        ("Error: 404 means the page is missing.", 4),
        ("Error: your quota page is empty (see the docs)", 2),
    ] {
        let mut talk = Talk::running(Agent::Copilot);
        let size = text.len().div_ceil(pieces);
        let mut events = Vec::new();
        for at in (0..text.len()).step_by(size) {
            events.extend(talk.says(&text[at..text.len().min(at + size)]));
        }
        assert!(events.is_empty(), "held back: {events:?}");
        let events = talk.answered(1, used.clone());
        assert_eq!(
            texts(&events),
            [(text.to_string(), false), (text.to_string(), true)]
        );
        assert_eq!(done(&events)["outcome"], "done", "{text}");
        assert!(of_kind(&events, "note").is_empty());
    }
}

/// The reply repeats the total of the turn before, so this one used nothing.
#[test]
fn a_failure_in_a_later_turn() {
    let total = json!({ "stopReason": "end_turn", "usage": {
        "inputTokens": 1000, "outputTokens": 20, "totalTokens": 1020,
    } });
    let mut talk = Talk::running(Agent::Copilot);
    talk.says("done");
    talk.answered(1, total.clone());
    let second = talk.prompt(None);
    assert!(talk.says("Error: 402 Pay first.").is_empty());
    let events = talk.answered(second, total);
    assert_eq!(done(&events)["outcome"], "failed");
    assert_eq!(done(&events)["error"], "402 Pay first.");
    assert!(texts(&events).is_empty());
}

#[test]
fn text_is_held_only_while_it_can_be_a_failure() {
    let mut talk = Talk::running(Agent::Copilot);
    assert!(talk.says("Err").is_empty());
    assert_eq!(
        texts(&talk.says("ands take time")),
        [("Errands take time".into(), false)]
    );
    let mut talk = Talk::running(Agent::Copilot);
    assert!(talk.says("Error: one").is_empty());
    assert!(
        talk.says("\nand more").is_empty(),
        "a failure can have lines"
    );
    assert_eq!(talk.says(&"x".repeat(4_000)).len(), 1);
    let mut talk = Talk::running(Agent::Copilot);
    assert!(talk.says("Error: x").is_empty());
    let shown = talk.tool("t", json!({ "kind": "read" }));
    assert_eq!(texts(&shown), [("Error: x".into(), false)]);
    // Antigravity reports a failure as one.
    let mut talk = Talk::running(Agent::Antigravity);
    assert_eq!(talk.says("Error: x").len(), 1);
}

#[test]
fn how_a_turn_can_end() {
    let reason = |reason: &str| Ok(json!({ "stopReason": reason }));
    let refused = |code, message: &str| {
        Err(CallError::Refused {
            code,
            message: message.into(),
        })
    };
    let long = "x".repeat(400);
    let cases = [
        (reason("cancelled"), "Antigravity ended this turn early."),
        (reason("max_tokens"), "Antigravity reached the length limit of one answer. Send another message to go on."),
        (reason("max_turn_requests"), "Antigravity reached its limit of steps for one message. Send another message to go on."),
        (reason("refusal"), "Antigravity wouldn't answer this message."),
        (reason("a new reason"), "Antigravity ended this turn early."),
        (Ok(json!({})), "Antigravity ended this turn early."),
        (Ok(Value::Null), "Antigravity ended this turn early."),
        (refused(-32000, "Authentication required"), "Antigravity isn't signed in. Run \"agy login\" in a terminal, then try again."),
        (refused(-32603, "it broke"), "it broke"),
        (refused(-32603, " "), "Antigravity reported an error."),
        (refused(-32603, &long), &format!("{}…", "x".repeat(300))),
    ];
    for (answer, error) in cases {
        let mut talk = Talk::running(Agent::Antigravity);
        let now = talk.now();
        talk.mapper.answered(1, answer, now);
        let events = talk.events();
        assert_eq!(done(&events)["outcome"], "failed");
        assert_eq!(done(&events)["error"], *error);
    }
}

#[test]
fn a_turn_with_nothing_in_it() {
    let mut talk = Talk::running(Agent::Copilot);
    let events = talk.answered(1, end_turn());
    assert_eq!(events.len(), 1);
    assert_eq!(done(&events)["outcome"], "done");
    assert_eq!(done(&events)["usage"], Value::Null);
}

#[test]
fn tokens_without_the_cached_ones() {
    for (agent, usage, expected) in [
        // The input still holds what was cached.
        (
            Agent::Copilot,
            json!({ "inputTokens": 100, "outputTokens": 10, "totalTokens": 110, "cachedReadTokens": 60, "cachedWriteTokens": 5 }),
            json!({ "input": 35, "output": 10, "cacheRead": 60, "cacheWrite": 5 }),
        ),
        (
            Agent::Antigravity,
            json!({ "inputTokens": 2528, "outputTokens": 86, "totalTokens": 14185, "cachedReadTokens": 11571, "cachedWriteTokens": 0 }),
            json!({ "input": 2528, "output": 86, "cacheRead": 11571, "cacheWrite": 0 }),
        ),
    ] {
        let mut talk = Talk::running(agent);
        let events = talk.answered(1, json!({ "stopReason": "end_turn", "usage": usage }));
        assert_eq!(done(&events)["usage"], expected);
    }
}

// ----------------------------------------------------------------- subagents

#[test]
fn a_subagents_words_are_only_its_summary() {
    let (_, events) = play("copilot-subagent");
    assert_eq!(
        texts(&events),
        [("done".into(), false), ("done".into(), true)]
    );
    let items: Vec<_> = of_kind(&events, "item")
        .iter()
        .map(|e| &e["item"])
        .collect();
    let command = items.iter().find(|item| item["type"] == "tool").unwrap();
    assert_eq!(command["parentId"], "call_21_0");
    let agent = items
        .iter()
        .rfind(|item| item["type"] == "subagent")
        .unwrap();
    assert_eq!(
        (&agent["status"], &agent["summary"]),
        (&json!("done"), &json!("child says hi"))
    );
    let used = of_kind(&events, "meter")
        .into_iter()
        .map(|m| m["context"]["used"].clone());
    assert_eq!(used.collect::<Vec<_>>(), [12656, 12689]);
}

#[test]
fn a_tool_of_one_of_two_subagents_names_neither() {
    let (_, events) = play("copilot-two-subagents");
    let items = of_kind(&events, "item").into_iter().map(|e| &e["item"]);
    let mut tools = items.filter(|item| item["type"] == "tool");
    assert!(tools.all(|item| item.get("parentId").is_none()));
    // The one that is left can't be told from the one that was there before it.
    let mut talk = Talk::running(Agent::Copilot);
    let task = json!({ "rawInput": { "agent_type": "a", "mode": "sync" } });
    let child = |agent: &str| json!({ "kind": "read", "_meta": { "github.com/copilot": { "agentId": agent } } });
    talk.tool("one", task.clone());
    talk.tool("two", task.clone());
    talk.tool("x", child("agent-1"));
    talk.tool("one", json!({ "status": "completed" }));
    let item = only_item(talk.tool("y", child("agent-2")));
    assert_eq!(item.get("parentId"), None);
}

#[test]
fn a_background_subagent_runs_until_it_is_read() {
    let (_, events) = play("copilot-background");
    let items = of_kind(&events, "item").into_iter().map(|e| &e["item"]);
    let agent: Vec<_> = items.clone().filter(|i| i["type"] == "subagent").collect();
    let states: Vec<_> = agent.iter().map(|item| &item["status"]).collect();
    assert_eq!(states, ["running", "done"]);
    assert_eq!(agent[1]["summary"], "child finished");
    let command = items.clone().find(|item| item["tool"] == "run").unwrap();
    assert_eq!(command["parentId"], agent[0]["id"]);
}

/// The texts as they stand at the end, by the order they began in.
fn standing(events: &[Value]) -> Vec<String> {
    let mut texts: Vec<(Value, String)> = Vec::new();
    for event in events {
        let item = &event["item"];
        if item["type"] == "text" {
            let text = item["text"].as_str().unwrap().to_string();
            match texts.iter_mut().find(|(id, _)| *id == item["id"]) {
                Some(known) => known.1 = text,
                None => texts.push((item["id"].clone(), text)),
            }
        } else if event["kind"] == "delta" {
            let known = texts.iter_mut().find(|(id, _)| *id == event["itemId"]);
            known.unwrap().1 += event["text"].as_str().unwrap();
        }
    }
    texts.into_iter().map(|(_, text)| text).collect()
}

#[test]
fn a_background_subagents_words_stand_once_with_it() {
    let (_, events) = play("copilot-background");
    assert_eq!(standing(&events), ["parent done", "", "ok"]);

    let task = json!({ "rawInput": { "agent_type": "a", "mode": "background" } });
    let began = json!({ "status": "completed", "rawOutput":
        { "content": "Agent started in background with agent_id: kid. " },
        "content": [{ "type": "content", "content": { "type": "text",
            "text": "Agent started in background with agent_id: kid. " } }] });
    let read = |text: &str| {
        json!({ "status": "completed", "rawInput": { "agent_id": "kid" },
            "content": output(&format!("status: idle\n\n[Turn 0]\n{text}")) })
    };
    // What was said before the subagent began, after it, and once its answer was read; and what
    // is left of all that.
    for (before, after, later, left) in [
        ("so", &["found it"][..], &["ok"][..], &["so", "", "ok"][..]),
        (
            "found it",
            &["found it\n"],
            &["ok"],
            &["found it", "", "ok"],
        ),
        ("so", &["found it", "and"], &[], &["so", "", "and"]),
        ("found it", &[], &[], &["found it"]),
        // The last one can be the main agent's own.
        ("so", &["found it"], &[], &["so", "found it"]),
        ("so", &["found it"], &["\n"], &["so", "found it", "\n"]),
        // It is more than the answer, or can't be told from the main agent's.
        (
            "so",
            &["I see. found it"],
            &["ok"],
            &["so", "I see. found it", "ok"],
        ),
        (
            "so",
            &["found it", "found it"],
            &["ok"],
            &["so", "found it", "found it", "ok"],
        ),
    ] {
        let mut talk = Talk::running(Agent::Copilot);
        let mut events = talk.says(before);
        events.extend(talk.tool("task", task.clone()));
        events.extend(talk.tool("task", began.clone()));
        for (at, text) in after.iter().enumerate() {
            events.extend(talk.says(text));
            // A tool between two texts parts them.
            events.extend(talk.tool(&format!("look-{at}"), json!({ "kind": "read" })));
        }
        events.extend(talk.tool("reads", read("found it")));
        let agent = events.iter().rfind(|e| e["item"]["type"] == "subagent");
        assert_eq!(agent.unwrap()["item"]["summary"], "found it", "{after:?}");
        for text in later {
            events.extend(talk.says(text));
        }
        assert_eq!(standing(&events), left, "{after:?} {later:?}");
        // The answer of the turn is the newest of the main agent's own.
        let mut end = talk.answered(1, end_turn());
        end.retain(|e| e["item"]["type"] == "text");
        let last = left.iter().rfind(|text| !text.is_empty()).unwrap();
        assert_eq!(texts(&end), [(last.to_string(), true)], "{after:?}");
    }
}

// ----------------------------------------------------------------- tools

fn output(text: &str) -> Value {
    json!([{ "type": "content", "content": { "type": "text", "text": text } }])
}

#[test]
fn command_output_without_the_clis_own_words() {
    let shell = |text: &str, code: i64| {
        json!({
            "kind": "execute", "status": "completed", "content": output(text),
            "rawOutput": { "contents": [{ "type": "shell_exit", "exitCode": code }] },
        })
    };
    let agy = |text: &str, code: i64| {
        json!({
            "name": "run_command", "status": "completed",
            "rawOutput": { "output": text, "exit_code": code },
        })
    };
    let cases = [
        (
            Agent::Copilot,
            shell("42\n<shellId: 0 completed with exit code 3>", 3),
            Some("42\n"),
        ),
        (
            Agent::Copilot,
            shell("<shellId: 0 completed with exit code 3>", 3),
            None,
        ),
        // Another code, or more behind it: the command's own words.
        (
            Agent::Copilot,
            shell("<shellId: 0 completed with exit code 4>", 3),
            Some("<shellId: 0 completed with exit code 4>"),
        ),
        (
            Agent::Copilot,
            shell("a <shellId: 0 completed with exit code 3>", 3),
            Some("a <shellId: 0 completed with exit code 3>"),
        ),
        (
            Agent::Antigravity,
            agy("Command exited with code 0.\n\nCommand output:\n42\n", 0),
            Some("42\n"),
        ),
        (
            Agent::Antigravity,
            agy(
                "Duration: 13s\nCommand exited with code 0.\n\nCommand output:\n77\n",
                0,
            ),
            Some("77\n"),
        ),
        (
            Agent::Antigravity,
            agy(
                "Command exited with code 0.\n\nNo output from the command.",
                0,
            ),
            None,
        ),
        (
            Agent::Antigravity,
            agy(
                "Command was terminated by signal or canceled.\n\nCommand output:\n1\n",
                -1,
            ),
            Some("1\n"),
        ),
        (
            Agent::Antigravity,
            agy("Command exited with code 1.\n\nCommand output:\n42\n", 0),
            Some("Command exited with code 1.\n\nCommand output:\n42\n"),
        ),
        (
            Agent::Antigravity,
            agy("Command exited with code 0.\n\nSomething else.", 0),
            Some("Command exited with code 0.\n\nSomething else."),
        ),
    ];
    for (agent, update, expected) in cases {
        let mut talk = Talk::running(agent);
        let item = only_item(talk.tool("t", update));
        assert_eq!(item["output"]["text"].as_str(), expected);
        assert_eq!(item["tool"], "run");
    }
}

#[test]
fn long_output_is_cut_between_characters() {
    // Four bytes each, after one byte: both cuts would fall inside one.
    let text = format!("x{}", "\u{1F600}".repeat(75_000));
    let mut talk = Talk::running(Agent::Copilot);
    let item = only_item(talk.tool("t", json!({ "kind": "execute", "content": output(&text) })));
    let kept = item["output"]["text"].as_str().unwrap();
    assert!(kept.len() <= 256 * 1024 && kept.len() > 256 * 1024 - 8);
    let dropped = item["output"]["droppedBytes"].as_u64().unwrap();
    assert_eq!(kept.len() as u64 + dropped, text.len() as u64);
}

#[test]
fn a_chatty_tool_is_reported_now_and_then() {
    let mut talk = Talk::running(Agent::Copilot);
    talk.tool("t", json!({ "kind": "execute" }));
    talk.wait(200);
    let say = |talk: &mut Talk, text: &str| {
        let now = talk.wait(0);
        let update = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "content": output(text) });
        let params = json!({ "sessionId": SESSION, "update": update });
        talk.mapper.notified("session/update", &params, now);
        talk.events()
    };
    let mut events = Vec::new();
    for line in 1..=50 {
        events.extend(say(&mut talk, &format!("{line}")));
    }
    assert_eq!(events.len(), 1);
    let due = talk.mapper.due().expect("the newest one waits");
    let now = talk.wait(100);
    assert_eq!(due, now.at);
    talk.mapper.tick(now);
    assert_eq!(only_item(talk.events())["output"]["text"], "50");
    assert_eq!(talk.mapper.due(), None);
    // One that ended is no longer held back.
    say(&mut talk, "51");
    let now = talk.wait(0);
    let end =
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "completed" });
    let params = json!({ "sessionId": SESSION, "update": end });
    talk.mapper.notified("session/update", &params, now);
    let item = only_item(talk.events());
    assert_eq!(
        (&item["status"], &item["output"]["text"]),
        (&json!("done"), &json!("51"))
    );
    assert_eq!(talk.mapper.due(), None);
}

#[test]
fn what_a_tool_is_called() {
    let cases = [
        (
            Agent::Copilot,
            json!({ "kind": "execute" }),
            "run",
            "Run a command",
        ),
        (
            Agent::Copilot,
            json!({ "kind": "edit" }),
            "edit",
            "Edit a file",
        ),
        (
            Agent::Copilot,
            json!({ "kind": "delete" }),
            "edit",
            "Delete a file",
        ),
        (
            Agent::Copilot,
            json!({ "kind": "move" }),
            "edit",
            "Move a file",
        ),
        (Agent::Copilot, json!({ "kind": "read" }), "read", "Read"),
        (
            Agent::Copilot,
            json!({ "kind": "search" }),
            "search",
            "Search",
        ),
        (
            Agent::Copilot,
            json!({ "kind": "fetch" }),
            "webFetch",
            "Open a page",
        ),
        (
            Agent::Copilot,
            json!({ "kind": "a new kind", "title": "T" }),
            "other",
            "T",
        ),
        (Agent::Copilot, json!({ "title": "T" }), "other", "T"),
        (Agent::Copilot, json!({}), "other", "Use a tool"),
        (
            Agent::Antigravity,
            json!({ "name": "list_dir", "kind": "read" }),
            "list",
            "List files",
        ),
        (
            Agent::Antigravity,
            json!({ "name": "find_by_name" }),
            "list",
            "List files",
        ),
        (
            Agent::Antigravity,
            json!({ "name": "grep_search" }),
            "search",
            "Search",
        ),
        (
            Agent::Antigravity,
            json!({ "name": "view_file" }),
            "read",
            "Read",
        ),
        (
            Agent::Antigravity,
            json!({ "name": "read_url_content" }),
            "webFetch",
            "Open a page",
        ),
        (
            Agent::Antigravity,
            json!({ "name": "search_web" }),
            "webSearch",
            "Search the web",
        ),
        (
            Agent::Antigravity,
            json!({ "name": "invoke_subagent" }),
            "task",
            "Start a subagent",
        ),
        (
            Agent::Antigravity,
            json!({ "name": "a_new_tool", "title": "T" }),
            "other",
            "a_new_tool",
        ),
    ];
    for (agent, update, tool, title) in cases {
        let item = only_item(Talk::running(agent).tool("t", update.clone()));
        assert_eq!(
            (&item["tool"], &item["title"]),
            (&json!(tool), &json!(title)),
            "{update}"
        );
    }
}

#[test]
fn a_new_file_and_an_empty_one() {
    let tool = |old: Value, patch: Option<&str>| {
        let mut diff = json!({ "type": "diff", "path": "a.txt", "newText": "x" });
        if !old.is_null() {
            diff["oldText"] = old;
        }
        let update =
            json!({ "kind": "edit", "content": [diff], "rawOutput": { "detailedContent": patch } });
        let item = only_item(Talk::running(Agent::Copilot).tool("t", update));
        let file = &item["files"][0];
        (
            item["tool"].clone(),
            file["change"].clone(),
            file["additions"].clone(),
        )
    };
    let new = "create file mode 100644\n--- a/dev/null\n+++ b/a.txt\n@@ -1,0 +1,1 @@\n+x\n";
    let empty = "--- a/a.txt\n+++ b/a.txt\n@@ -1,0 +1,2 @@\n+++ x\n+y\n";
    assert_eq!(
        tool(Value::Null, None),
        (json!("write"), json!("add"), Value::Null)
    );
    assert_eq!(
        tool(json!(""), None),
        (json!("write"), json!("add"), Value::Null)
    );
    assert_eq!(
        tool(json!(""), Some(new)),
        (json!("write"), json!("add"), json!(1))
    );
    assert_eq!(
        tool(json!(""), Some(empty)),
        (json!("edit"), json!("edit"), json!(2))
    );
    assert_eq!(
        tool(json!("w"), None),
        (json!("edit"), json!("edit"), Value::Null)
    );
}

#[test]
fn a_tool_after_its_turn() {
    let mut talk = Talk::running(Agent::Copilot);
    talk.tool("open", json!({ "kind": "execute" }));
    talk.tool("ended", json!({ "kind": "read", "status": "completed" }));
    let events = talk.answered(1, end_turn());
    assert_eq!(events[0]["item"]["status"], "stopped");
    // The turn ended first, so the CLI still has a say; once it has, that is final.
    let late = only_item(talk.tool(
        "open",
        json!({ "status": "completed", "content": output("x") }),
    ));
    assert_eq!(
        (&late["status"], &late["output"]["text"]),
        (&json!("done"), &json!("x"))
    );
    assert!(talk.tool("open", json!({ "status": "failed" })).is_empty());
    assert!(talk.tool("ended", json!({ "status": "failed" })).is_empty());
    assert!(talk.tool("new", json!({ "kind": "read" })).is_empty());
    assert!(talk.says("late").is_empty());
    assert!(model_call(&mut talk).is_empty());
}

#[test]
fn a_filled_task_list() {
    let mut talk = Talk::running(Agent::Copilot);
    let entries = json!([
        { "content": "a", "status": "pending" }, { "content": "b", "status": "in_progress" },
        { "content": "c", "status": "completed" }, { "content": "d", "status": "new" }, { "status": "done" },
    ]);
    let item = only_item(talk.told(json!({ "sessionUpdate": "plan", "entries": entries })));
    assert_eq!(item["id"], "tasks-1");
    let states = item["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["status"].clone());
    assert_eq!(
        states.collect::<Vec<_>>(),
        ["todo", "doing", "done", "todo"]
    );
}

#[test]
fn nothing_unknown_changes_what_is_around_it() {
    let mut talk = Talk::running(Agent::Antigravity);
    for update in [
        json!({ "sessionUpdate": "a_new_kind", "text": "x" }),
        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "image", "text": "x" } }),
        json!({ "sessionUpdate": "agent_message_chunk", "content": "x" }),
        json!({ "sessionUpdate": "tool_call" }),
        json!({}),
        json!([1]),
    ] {
        assert!(talk.told(update.clone()).is_empty(), "{update}");
    }
    let odd = json!({ "status": "a new status", "content": 3, "locations": "x", "rawInput": [], "title": 4 });
    let item = only_item(talk.tool("t", odd));
    assert_eq!(item["status"], "running");
    let now = talk.now();
    let other = json!({ "sessionId": "another", "update": { "sessionUpdate": "agent_message_chunk",
        "content": { "type": "text", "text": "x" } } });
    talk.mapper.notified("session/update", &other, now);
    assert!(talk.events().is_empty());
}

#[test]
fn a_replay_gives_nothing() {
    let (talk, events) = play("copilot-load");
    assert!(events.is_empty());
    let mode = talk.mapper.options.current("mode").unwrap();
    assert!(mode.ends_with("#agent"), "{mode}");
}

#[test]
fn options_as_they_change() {
    let (talk, _) = play("agy-options");
    let options = &talk.mapper.options;
    assert_eq!(options.current("model"), Some("gemini-4-hydrogen"));
    assert_eq!(options.current("thought_level"), Some("low"));
    assert_eq!(options.current("mode"), Some("accept-edits"));
    let (talk, _) = play("agy-resume");
    assert_eq!(talk.mapper.options.current("thought_level"), Some("high"));
    // Grouped options, and entries that aren't options.
    let list = json!([
        { "id": "model", "currentValue": "a", "options": [
            { "name": "G", "options": [{ "value": "a" }, { "value": "b" }] }, { "value": "c" }, 3,
        ] }, { "currentValue": "x" }, null,
    ]);
    let options = Options::read(&list).unwrap();
    assert!(["a", "b", "c"]
        .iter()
        .all(|value| options.offers("model", value)));
    assert_eq!(Options::read(&Value::Null), None);
}

#[test]
fn a_new_conversation_is_named_once_a_prompt_has_arrived() {
    let mut talk = Talk::new(Agent::Copilot, &editing());
    talk.mapper.unannounced = true;
    assert!(talk
        .told(json!({ "sessionUpdate": "current_mode_update" }))
        .is_empty());
    talk.prompt(None);
    let events = talk.says("hi");
    assert_eq!(
        events[0],
        json!({ "kind": "nativeId", "id": SESSION, "replaces": false })
    );
    talk.mapper.announce();
    assert!(talk.events().is_empty());
}

// ----------------------------------------------------------------- commands after a Stop

fn command(mode: &str) -> Value {
    json!({ "kind": "execute", "rawInput": { "command": "serve", "mode": mode } })
}

/// Copilot ends no command that it has started, so what may still run stays "running": that is
/// what makes the engine end the process.
#[test]
fn a_copilot_command_isnt_over_with_a_stop() {
    let started = json!({ "status": "completed", "rawOutput": {
        "content": "<command started in background with shellId: 1>" } });
    let allowed = json!([{ "optionId": "a", "kind": "allow_once" }, { "optionId": "b", "kind": "reject_once" }]);
    let once = Reply::Approve {
        option_id: "once".into(),
    };
    // Whether it had been asked about and allowed, had been answered for, or failed late.
    for (agent, asks, yes, answered, late, runs) in [
        (Agent::Copilot, false, false, false, false, true),
        (Agent::Copilot, true, true, false, false, true),
        (Agent::Copilot, true, true, true, false, true),
        (Agent::Copilot, false, false, false, true, true),
        (Agent::Copilot, true, false, false, false, false),
        (Agent::Antigravity, false, false, false, false, false),
        (Agent::Antigravity, false, false, false, true, false),
    ] {
        let mut talk = Talk::running(agent);
        talk.tool("t", command("async"));
        if asks {
            let mut call = command("async");
            call["toolCallId"] = json!("t");
            let params = json!({ "toolCall": call, "options": allowed });
            let events = talk.asks(json!(1), "session/request_permission", params);
            let id = of_kind(&events, "request")[0]["request"]["id"].clone();
            if yes {
                talk.mapper.reply(id.as_str().unwrap(), &once).unwrap();
            }
        }
        if answered {
            assert!(talk.tool("t", started.clone()).is_empty(), "it runs on");
        }
        talk.mapper.interrupt();
        let mut events = Vec::new();
        if late {
            events = talk.tool("t", json!({ "status": "failed" }));
        }
        events.extend(talk.answered(1, json!({ "stopReason": "cancelled" })));
        let what = format!("{agent:?} {asks} {yes} {answered} {late}");
        assert_eq!(done(&events)["outcome"], "stopped", "{what}");
        let stopped = of_kind(&events, "item");
        assert_eq!(stopped.is_empty(), runs, "{what}");
        assert!(stopped.iter().all(|e| e["item"]["status"] == "stopped"));
    }
}

#[test]
fn a_command_in_the_background_runs_until_its_end_is_read() {
    let (_, events) = play("copilot-async-command");
    let items = of_kind(&events, "item").into_iter().map(|e| &e["item"]);
    let of_it: Vec<_> = items.filter(|item| item["id"] == "call_7_0").collect();
    let states: Vec<_> = of_it.iter().map(|item| &item["status"]).collect();
    assert_eq!(states, ["running", "done"]);
    let output = of_it[1]["output"]["text"].as_str().unwrap();
    assert!(
        output.starts_with("Pinging") && !output.contains("shellId"),
        "{output}"
    );
    assert_eq!(of_it[1]["exitCode"], 0);
    // One that the CLI lets go on by itself is done with the turn.
    let mut talk = Talk::running(Agent::Copilot);
    talk.tool("t", command("async"));
    let said = "<command started in detached background with shellId: 1>";
    talk.tool(
        "t",
        json!({ "status": "completed", "rawOutput": { "content": said } }),
    );
    talk.tool(
        "other",
        json!({ "status": "completed", "kind": "execute", "rawInput": { "shellId": "2" },
        "rawOutput": { "contents": [{ "type": "shell_exit", "exitCode": 0 }] } }),
    );
    let events = talk.answered(1, end_turn());
    assert_eq!(events[0]["item"]["status"], "done");
}

/// A background subagent goes on after a Stop as well.
#[test]
fn a_background_subagent_isnt_over_with_a_stop() {
    let mut talk = Talk::running(Agent::Copilot);
    let task = json!({ "rawInput": { "agent_type": "a", "mode": "background" } });
    talk.tool("t", task);
    let said = json!({ "content": "agent_id: 0-1, started" });
    talk.tool("t", json!({ "status": "completed", "rawOutput": said }));
    talk.mapper.interrupt();
    let events = talk.answered(1, json!({ "stopReason": "cancelled" }));
    assert!(of_kind(&events, "item").is_empty(), "{events:?}");
}

// ----------------------------------------------------------------- secrets

#[test]
fn a_secret_across_the_cut_of_an_error() {
    let mut settings = editing();
    settings.mcp = vec![server("web")];
    let mut talk = Talk::new(Agent::Antigravity, &settings);
    talk.prompt(None);
    let now = talk.now();
    let message = format!("{}hush-token and more", "x".repeat(295));
    let refused = CallError::Refused {
        code: -32603,
        message,
    };
    talk.mapper.answered(1, Err(refused), now);
    let events = talk.events();
    let error = done(&events)["error"].as_str().unwrap();
    assert_eq!(error, format!("{}[hidd…", "x".repeat(295)));
}

#[test]
fn a_servers_answer_without_the_secrets_it_was_given() {
    let mut settings = editing();
    settings.mcp = vec![server("web")];
    let mut talk = Talk::new(Agent::Copilot, &settings);
    talk.prompt(None);
    let said = |title: &str| json!({ "kind": "other", "title": title, "status": "completed", "content": output("env hush-token") });
    let item = only_item(talk.tool("t", said("web-env")));
    assert_eq!(item["output"]["text"], "env [hidden]");
    // What the user's own files and commands say is shown as it is.
    let item = only_item(talk.tool("u", said("env")));
    assert_eq!(item["output"]["text"], "env hush-token");
}

/// Copilot gives a command the description its model wrote as a title.
#[test]
fn a_command_that_is_titled_like_a_servers_tool() {
    let mut settings = editing();
    settings.mcp = vec![server("web")];
    let mut talk = Talk::new(Agent::Copilot, &settings);
    talk.prompt(None);
    let mut titled = command("sync");
    titled["title"] = json!("web-build");
    titled["rawInput"]["agent_type"] = json!("x");
    let item = only_item(talk.tool("t", titled));
    assert_eq!(
        (&item["tool"], &item["target"]),
        (&json!("run"), &json!("serve"))
    );
}

/// The engine ends a turn as declined after the user's no, and then the process with it.
#[test]
fn a_command_that_outlives_the_users_no() {
    let options = json!([{ "optionId": "a", "kind": "allow_once" }, { "optionId": "b", "kind": "reject_once" }]);
    let said = json!({ "content": "<command started in detached background with shellId: 1>" });
    for (no, runs) in [(true, true), (false, false)] {
        let mut talk = Talk::running(Agent::Copilot);
        talk.tool("t", command("async"));
        talk.tool("t", json!({ "status": "completed", "rawOutput": said }));
        talk.tool("u", command("sync"));
        let call = json!({ "toolCallId": "u", "kind": "execute", "rawInput": { "command": "x" } });
        let params = json!({ "toolCall": call, "options": options });
        let events = talk.asks(json!(1), "session/request_permission", params);
        let id = of_kind(&events, "request")[0]["request"]["id"].clone();
        let option_id = if no { "no" } else { "once" }.into();
        let reply = Reply::Approve { option_id };
        talk.mapper.reply(id.as_str().unwrap(), &reply).unwrap();
        let status = if no { "failed" } else { "completed" };
        talk.tool("u", json!({ "status": status }));
        let events = talk.answered(1, end_turn());
        let items = of_kind(&events, "item");
        assert_eq!(items.is_empty(), runs, "{no}: {events:?}");
    }
}

#[test]
fn a_command_that_outlives_a_failed_turn() {
    for (agent, status) in [
        (Agent::Copilot, None),
        (Agent::Antigravity, Some("stopped")),
    ] {
        let mut talk = Talk::running(agent);
        talk.tool("t", command("sync"));
        let events = talk.answered(1, json!({ "stopReason": "max_tokens" }));
        assert_eq!(done(&events)["outcome"], "failed");
        let item = of_kind(&events, "item");
        let settled = item.first().map(|e| e["item"]["status"].as_str().unwrap());
        assert_eq!(settled, status, "{agent:?}");
    }
}

/// A no that GitDesktop gives by itself is one all the same.
#[test]
fn a_tool_that_gitdesktop_said_no_to() {
    for access in [Access::Plan, Access::Edit] {
        let mut settings = editing();
        settings.access = access;
        let mut talk = Talk::new(Agent::Antigravity, &settings);
        talk.prompt(None);
        // Not allowed in the one, and without a path in the other.
        talk.tool("t", json!({ "name": "write_file" }));
        let params = json!({ "toolCall": { "toolCallId": "t" }, "options": [] });
        let events = talk.asks(json!(1), "session/request_permission", params);
        assert_eq!(of_kind(&events, "note").len(), 1, "{events:?}");
        let item = only_item(talk.tool("t", json!({ "status": "failed" })));
        assert_eq!(item["status"], "declined");
    }
}

/// Copilot's failures can be long, and have more than one line.
#[test]
fn a_long_failure_is_a_failure() {
    let used =
        json!({ "stopReason": "end_turn", "usage": { "inputTokens": 5, "outputTokens": 1 } });
    let mut settings = editing();
    settings.mcp = vec![server("web")];
    for text in [
        format!(
            "Error: 500 hush-token {} (Request ID: 0:1)",
            "x".repeat(400)
        ),
        format!(
            "Error: 500 hush-token broke (Request ID: 0:1)\n{}",
            "y".repeat(400)
        ),
    ] {
        let mut talk = Talk::new(Agent::Copilot, &settings);
        talk.prompt(None);
        assert!(talk.says(&text).is_empty());
        let events = talk.answered(1, used.clone());
        assert!(texts(&events).is_empty(), "{events:?}");
        assert_eq!(done(&events)["outcome"], "failed");
        let error = done(&events)["error"].as_str().unwrap();
        assert!(error.starts_with("500 [hidden] "), "{error}");
        assert_eq!(error.chars().count(), 301);
    }
}
