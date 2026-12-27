use std::path::PathBuf;

use serde_json::{json, Value};

use super::*;
use crate::live::proposed::OnDisk;

/// Every item type of codex-cli 0.177.4's `ThreadItem`.
const ITEM_TYPES: [&str; 19] = [
    "userMessage",
    "hookPrompt",
    "agentMessage",
    "functionCallOutput",
    "plan",
    "reasoning",
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "dynamicToolCall",
    "collabAgentToolCall",
    "subAgentActivity",
    "webSearch",
    "imageView",
    "sleep",
    "imageGeneration",
    "enteredReviewMode",
    "exitedReviewMode",
    "contextCompaction",
];

/// The methods of its `ServerNotification` that do something here.
const ACTING: [&str; 21] = [
    "turn/started",
    "turn/completed",
    "item/started",
    "item/completed",
    "item/agentMessage/delta",
    "item/commandExecution/outputDelta",
    "item/fileChange/patchUpdated",
    "item/reasoning/summaryTextDelta",
    "turn/plan/updated",
    "thread/tokenUsage/updated",
    "account/rateLimits/updated",
    "serverRequest/resolved",
    "error",
    "thread/started",
    "model/rerouted",
    "mcpServer/startupStatus/updated",
    "warning",
    "thread/settings/updated",
    "item/autoApprovalReview/started",
    "item/autoApprovalReview/completed",
    "guardianWarning",
];

/// The rest of them. A method in neither list is new, and needs a decision.
const IGNORED: [&str; 69] = [
    "thread/status/changed",
    "thread/readState/changed",
    "thread/archived",
    "thread/deleted",
    "thread/unarchived",
    "thread/closed",
    "thread/reverted",
    "skills/changed",
    "thread/name/updated",
    "thread/section/changed",
    "thread/attachment/updated",
    "thread/goal/updated",
    "thread/prediction/updated",
    "thread/goal/cleared",
    "thread/queue/changed",
    "project/changed",
    "thread/project/updated",
    "thread/environment/connected",
    "thread/environment/disconnected",
    "thread/sample/textDelta",
    "hook/started",
    "hook/completed",
    "turn/diff/updated",
    "autoApprovalReview/strictReviewRequired",
    "rawResponseItem/completed",
    "rawResponse/completed",
    "item/plan/delta",
    "command/exec/outputDelta",
    "process/outputDelta",
    "thread/search/partial",
    "process/exited",
    "item/commandExecution/terminalInteraction",
    "item/fileChange/outputDelta",
    "item/mcpToolCall/progress",
    "mcpServer/oauthLogin/completed",
    "mcpServer/event/stream/notification",
    "account/updated",
    "account/gatewayOAuth/changed",
    "app/list/updated",
    "remoteControl/status/changed",
    "externalAgentConfig/import/progress",
    "externalAgentConfig/import/completed",
    "fs/changed",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta",
    "thread/compacted",
    "model/verification",
    "modelProvider/authRecoveryStarted",
    "modelProvider/authRecoveryCompleted",
    "turn/moderationMetadata",
    "model/safetyBuffering/updated",
    "deprecationNotice",
    "configWarning",
    "fuzzyFileSearch/sessionUpdated",
    "fuzzyFileSearch/sessionCompleted",
    "thread/realtime/started",
    "thread/realtime/itemAdded",
    "thread/realtime/item/started",
    "thread/realtime/item/transcript/delta",
    "thread/realtime/item/completed",
    "thread/realtime/transcript/delta",
    "thread/realtime/transcript/done",
    "thread/realtime/outputAudio/delta",
    "thread/realtime/sdp",
    "thread/realtime/error",
    "thread/realtime/closed",
    "windows/worldWritableWarning",
    "windowsSandbox/setupCompleted",
    "account/login/completed",
];

#[test]
fn every_notification_is_acted_on_or_ignored_on_purpose() {
    assert_eq!(ACTING.len() + IGNORED.len(), 90);
    let full = ours(json!({
        "itemId": "item-1", "delta": "d", "message": "m", "error": "e", "status": "failed",
        "name": "n", "turn": { "id": "turn-1", "status": "completed" },
        "item": { "type": "agentMessage", "id": "item-1", "text": "t" },
    }));
    for method in IGNORED {
        let events = told(&mut running(), method, full.clone());
        assert_eq!(events, NOTHING, "{method}");
    }
    // With nothing they need, and with a value of the wrong kind in every field.
    for method in ACTING.into_iter().chain(IGNORED) {
        for params in [Value::Null, json!({}), json!([]), ours(json!({}))] {
            told(&mut running(), method, params);
        }
        let mut odd = full.clone();
        for (_, value) in odd.as_object_mut().unwrap() {
            *value = json!([1]);
        }
        told(&mut running(), method, odd);
    }
}

/// An item as it completes, and the events that gives.
fn completed_items() -> Vec<(Value, Value)> {
    let tool = |tool: &str, title: &str, rest: Value| {
        let mut item = json!({
            "type": "tool", "id": "turn-1/i", "tool": tool, "title": title, "status": "done",
            "startedAt": 1, "endedAt": 2, "stoppable": false,
        });
        for (key, value) in rest.as_object().unwrap() {
            item[key] = value.clone();
        }
        json!([{ "kind": "item", "item": item }])
    };
    let output = |text: &str| json!({ "text": text, "droppedBytes": 0 });
    let text = |text: &str, answer: bool| {
        json!([{ "kind": "item", "item": {
            "type": "text", "id": "turn-1/i", "text": text, "final": answer,
        } }])
    };
    vec![
        (
            json!({ "type": "userMessage", "clientId": "turn-id" }),
            json!([]),
        ),
        (json!({ "type": "hookPrompt" }), json!([])),
        (
            json!({ "type": "agentMessage", "text": "Hi", "phase": "final_answer" }),
            text("Hi", true),
        ),
        (
            json!({ "type": "agentMessage", "text": "Hm", "phase": null }),
            text("Hm", false),
        ),
        (json!({ "type": "functionCallOutput" }), json!([])),
        (
            json!({ "type": "plan", "text": "intro\n\n# Add a flag\n\nDo it." }),
            json!([{ "kind": "item", "item": {
                "type": "plan", "id": "turn-1/i", "title": "Add a flag", "state": "ready",
                "markdown": "intro\n\n# Add a flag\n\nDo it.", "missingPaths": [],
            } }]),
        ),
        (json!({ "type": "plan", "text": " " }), json!([])),
        (
            json!({ "type": "reasoning", "summary": ["One", "", "Two"] }),
            json!([{ "kind": "item", "item": {
                "type": "reasoning", "id": "turn-1/i", "text": "One\n\nTwo",
            } }]),
        ),
        (json!({ "type": "reasoning", "summary": [] }), json!([])),
        (
            json!({
                "type": "commandExecution", "command": "pwsh -c build", "status": "completed",
                "commandActions": [{ "type": "unknown", "command": "build" }],
                "aggregatedOutput": "ok\n", "exitCode": 4294967295_u32,
            }),
            tool(
                "run",
                "Run a command",
                json!({ "target": "build", "output": output("ok\n"), "exitCode": 4294967295_u32 }),
            ),
        ),
        (
            json!({
                "type": "commandExecution", "command": "cat a b", "status": "failed",
                "commandActions": [
                    { "type": "read", "command": "cat a", "path": "a" },
                    { "type": "read", "command": "cat b", "path": "b" },
                ], "exitCode": 1,
            }),
            tool(
                "read",
                "Read",
                json!({ "target": "a, b", "status": "failed", "exitCode": 1 }),
            ),
        ),
        (
            json!({
                "type": "commandExecution", "command": "rg x", "status": "someday",
                "commandActions": [{ "type": "search", "command": "rg x", "query": "x" }],
            }),
            tool("search", "Search", json!({ "target": "x" })),
        ),
        (
            json!({
                "type": "commandExecution", "command": "ls", "status": "completed",
                "commandActions": [{ "type": "listFiles", "command": "ls", "path": null }],
            }),
            tool("list", "List files", json!({ "target": "ls" })),
        ),
        (
            json!({
                "type": "commandExecution", "command": "ls && make", "status": "declined",
                "commandActions": [
                    { "type": "listFiles", "command": "ls", "path": "src" },
                    { "type": "unknown", "command": "make" },
                ],
            }),
            tool(
                "run",
                "Run a command",
                json!({ "target": "ls; make", "status": "declined" }),
            ),
        ),
        (
            json!({ "type": "fileChange", "status": "completed", "changes": [
                { "path": "/w/new.txt", "kind": { "type": "add" }, "diff": "+one\ntwo\n" },
            ] }),
            tool(
                "write",
                "Write a file",
                json!({ "target": "/w/new.txt", "files": [
                    { "path": "/w/new.txt", "change": "add", "additions": 2, "deletions": 0 },
                ] }),
            ),
        ),
        (
            json!({ "type": "fileChange", "status": "completed", "changes": [
                { "path": "/w/a", "kind": { "type": "update", "move_path": "/w/b" },
                  "diff": "@@ -1,2 +1 @@\n-x\n--- y\n+z\n\nMoved to: /w/b" },
                { "path": "/w/c", "kind": { "type": "delete" }, "diff": "gone\n" },
                { "path": "/w/d", "kind": { "type": "update", "move_path": null }, "diff": "" },
                { "kind": { "type": "add" }, "diff": "no path" },
            ] }),
            tool(
                "edit",
                "Edit 3 files",
                json!({ "files": [
                    { "path": "/w/b", "change": "rename", "additions": 1, "deletions": 2 },
                    { "path": "/w/c", "change": "delete", "additions": 0, "deletions": 1 },
                    { "path": "/w/d", "change": "edit", "additions": 0, "deletions": 0 },
                ] }),
            ),
        ),
        (
            json!({
                "type": "mcpToolCall", "server": "linear", "tool": "find", "status": "completed",
                "result": { "content": [
                    { "type": "text", "text": "a" }, { "type": "image" }, { "type": "text", "text": "b" },
                ] },
            }),
            tool(
                "mcp",
                "Use find",
                json!({ "target": "linear", "output": output("a\nb") }),
            ),
        ),
        (
            json!({
                "type": "mcpToolCall", "server": "linear", "tool": "find", "status": "failed",
                "error": { "message": "no" },
            }),
            tool(
                "mcp",
                "Use find",
                json!({ "target": "linear", "status": "failed", "output": output("no") }),
            ),
        ),
        (
            json!({ "type": "dynamicToolCall", "tool": "clock", "status": "completed" }),
            tool("other", "clock", json!({})),
        ),
        (
            json!({
                "type": "collabAgentToolCall", "tool": "spawnAgent", "status": "completed",
                "receiverThreadIds": ["child-1"],
                "agentsStates": { "child-1": { "status": "completed", "message": "Found it" } },
            }),
            json!([
                { "kind": "item", "item": {
                    "type": "subagent", "id": "turn-1/child-1", "name": "Subagent", "status": "running",
                } },
                { "kind": "item", "item": {
                    "type": "subagent", "id": "turn-1/child-1", "name": "Subagent", "status": "done",
                    "summary": "Found it",
                } },
            ]),
        ),
        (
            json!({
                "type": "collabAgentToolCall", "tool": "wait", "receiverThreadIds": ["child-1"],
                "agentsStates": { "child-1": { "status": "running", "message": null } },
            }),
            json!([]),
        ),
        (
            json!({
                "type": "subAgentActivity", "kind": "interrupted", "agentThreadId": "child-1",
                "agentPath": "/root/scout",
            }),
            json!([{ "kind": "item", "item": {
                "type": "subagent", "id": "turn-1/child-1", "name": "scout", "status": "failed",
            } }]),
        ),
        (
            json!({ "type": "webSearch", "query": "rust", "action": { "type": "search" } }),
            tool("webSearch", "Search the web", json!({ "target": "rust" })),
        ),
        (
            json!({
                "type": "webSearch", "query": "",
                "action": { "type": "openPage", "url": "https://a.dev" },
            }),
            tool(
                "webFetch",
                "Open a page",
                json!({ "target": "https://a.dev" }),
            ),
        ),
        (
            json!({ "type": "imageView", "path": "/w/a.png" }),
            tool("read", "Look at an image", json!({ "target": "/w/a.png" })),
        ),
        (
            json!({ "type": "sleep", "durationMs": 30000 }),
            tool("other", "Wait", json!({ "target": "30 s" })),
        ),
        (
            json!({
                "type": "imageGeneration", "status": "done", "failure": {}, "savedPath": "/w/b.png",
            }),
            tool(
                "other",
                "Make an image",
                json!({ "target": "/w/b.png", "status": "failed" }),
            ),
        ),
        (json!({ "type": "enteredReviewMode" }), json!([])),
        (json!({ "type": "exitedReviewMode" }), json!([])),
        (
            json!({ "type": "contextCompaction" }),
            json!([{ "kind": "note", "code": "compacted",
                "text": "Codex summarized the earlier conversation to free up space." }]),
        ),
        // One this version doesn't have.
        (
            json!({ "type": "holodeck", "status": "failed" }),
            tool("other", "Codex: holodeck", json!({})),
        ),
    ]
}

#[test]
fn every_item_type_has_its_own_events() {
    let cases = completed_items();
    for kind in ITEM_TYPES {
        assert!(cases.iter().any(|(item, _)| item["type"] == kind), "{kind}");
    }
    for (mut sent, expected) in cases {
        sent["id"] = json!("i");
        sent["startedAtMs"] = json!(1);
        sent["completedAtMs"] = json!(2);
        sent["later"] = json!({});
        let got = item(&mut running(), "item/completed", sent.clone());
        assert_eq!(json!(got), expected, "{sent}");

        // While it runs, a tool says so whatever its status field holds.
        sent["completedAtMs"] = Value::Null;
        for event in item(&mut running(), "item/started", sent.clone()) {
            if event["item"]["type"] == "tool" {
                assert_eq!(event["item"]["status"], "running", "{sent}");
            }
        }
    }
}

#[test]
fn an_item_without_an_id_or_a_type_is_skipped() {
    for broken in [
        json!({ "type": "sleep" }),
        json!({ "id": "i" }),
        json!(null),
        json!([]),
    ] {
        assert_eq!(item(&mut running(), "item/completed", broken), NOTHING);
    }
}

/// Six turns of one conversation, the last of them sent while the fifth still ran.
#[test]
fn a_captured_conversation() {
    let mut mapper = conversation();
    let (events, answers) = replay(&mut mapper, include_str!("../fixtures/live.jsonl"));
    assert_eq!(answers, NOTHING);

    let done = of_kind(&events, "turnDone");
    let outcomes: Vec<&Value> = done.iter().map(|event| &event["outcome"]).collect();
    assert_eq!(outcomes, ["done", "done", "done", "stopped", "done"]);
    let no_tokens = json!({ "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 });
    assert_eq!(done[3]["usage"], no_tokens);
    let spent = |key: &str| -> u64 { done.iter().map(|e| e["usage"][key].as_u64().unwrap()).sum() };
    let whole = spent("input") + spent("cacheRead") + spent("cacheWrite") + spent("output");
    assert_eq!(whole, 309_736, "the conversation's own total at its end");

    // Every turn was ours, and none of the seven messages came back as an item.
    assert!(of_kind(&events, "turnStarted").is_empty());
    let turns: Vec<&Value> = of_kind(&events, "nativeTurn")
        .iter()
        .map(|event| &event["nativeId"])
        .collect();
    assert_eq!(turns, ["turn-1", "turn-2", "turn-3", "turn-4", "turn-5"]);
    let answers: Vec<&str> = events
        .iter()
        .filter(|event| event["item"]["final"] == true)
        .map(|event| event["item"]["text"].as_str().unwrap())
        .filter(|text| !text.is_empty())
        .collect();
    let place = "I edited `note.txt` first. I\u{2019}m in `C:\\work\\app`.";
    assert_eq!(answers, ["done", "refused", "PINEAPPLE", place]);

    // The deltas build the text their item ends with.
    let deltas = of_kind(&events, "delta");
    let id = &deltas
        .iter()
        .rfind(|d| d["itemId"].as_str().unwrap().starts_with("turn-2/"))
        .unwrap()["itemId"];
    let streamed: String = deltas
        .iter()
        .filter(|delta| delta["itemId"] == *id)
        .map(|delta| delta["text"].as_str().unwrap())
        .collect();
    let whole = events.iter().rfind(|event| event["item"]["id"] == *id);
    assert_eq!(whole.unwrap()["item"]["text"], json!(streamed));

    // Two commands failed to start in the sandbox: one note, and the reason of what follows.
    let notes = of_kind(&events, "note");
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert_eq!(notes[0]["code"], "sandbox");
    let requests = of_kind(&events, "request");
    assert_eq!(
        requests[0]["request"]["why"],
        "Codex's sandbox can't start a shell on this PC, so it asks to run this outside it."
    );

    let question = &requests.last().unwrap()["request"];
    let id = question["id"].as_str().unwrap();
    assert!(id.starts_with("turn-5/item-"), "{id}");
    assert_eq!(
        *question,
        json!({
            "type": "question", "id": id, "turnId": "", "at": question["at"], "blocking": false,
            "questions": [{
                "id": "0", "text": "Do you prefer tabs or spaces for indentation?", "multi": false,
                "allowText": true,
                "options": [
                    { "label": "Tabs", "recommended": false },
                    { "label": "Spaces", "recommended": false },
                ],
            }],
        })
    );
    assert!(events.iter().all(|event| event["item"]["id"] != id));
}

#[test]
fn an_interrupt_settles_what_waits_and_the_next_turn_runs() {
    let mut mapper = conversation();
    let (events, answers) = replay(&mut mapper, include_str!("../fixtures/interrupt.jsonl"));
    assert_eq!(answers, NOTHING, "Codex settles its own request");
    let request = &of_kind(&events, "request")[0]["request"];
    let gone = of_kind(&events, "requestGone");
    assert_eq!(gone.len(), 1, "a late `resolved` adds none");
    assert_eq!(gone[0]["requestId"], request["id"]);
    let command = |event: &&Value| event["item"]["id"] == request["itemId"];
    let statuses: Vec<&Value> = events
        .iter()
        .filter(command)
        .map(|event| &event["item"]["status"])
        .collect();
    assert_eq!(statuses, ["running", "stopped"]);
    let done = of_kind(&events, "turnDone");
    let outcomes: Vec<&Value> = done.iter().map(|event| &event["outcome"]).collect();
    assert_eq!(outcomes, ["stopped", "done"]);
}

/// The command outlives the interrupt, so it stays running and the engine can see that.
#[test]
fn a_command_that_survives_its_turn_stays_running() {
    let mut mapper = conversation();
    let (events, _) = replay(&mut mapper, include_str!("../fixtures/background.jsonl"));
    let shown: Vec<&Value> = events
        .iter()
        .map(|event| match event.get("item") {
            Some(item) => &item["status"],
            None => &event["kind"],
        })
        .collect();
    assert_eq!(
        shown,
        ["nativeTurn", "running", "meter", "turnDone", "failed"]
    );
    assert_eq!(events[4]["item"]["id"], events[1]["item"]["id"]);
}

#[test]
fn a_captured_edit() {
    let mut mapper = conversation();
    let (events, _) = replay(&mut mapper, include_str!("../fixtures/edit.jsonl"));
    let (new, old) = ("C:\\work\\app\\a.txt", "C:\\work\\app\\note.txt");
    let files = json!([
        { "path": new, "change": "add", "additions": 1, "deletions": 0 },
        { "path": old, "change": "edit", "additions": 1, "deletions": 1 },
    ]);
    let edits: Vec<&Value> = events
        .iter()
        .filter(|event| event["item"]["type"] == "tool")
        .collect();
    assert_eq!(edits.len(), 2);
    assert!(edits.iter().all(|edit| edit["item"]["files"] == files));
    // The request names no file: they come from its item.
    let request = &of_kind(&events, "request")[0]["request"];
    assert_eq!(request["paths"], json!([new, old]));
    assert_eq!(request["itemId"], edits[0]["item"]["id"]);
}

#[test]
fn a_captured_plan_is_the_answer_of_its_turn() {
    let mut mapper = conversation();
    let (events, _) = replay(&mut mapper, include_str!("../fixtures/plan.jsonl"));
    let items = of_kind(&events, "item");
    let shown: Vec<(&Value, &Value)> = items
        .iter()
        .map(|event| (&event["item"]["type"], &event["item"]["final"]))
        .collect();
    // The commentary goes out as it starts and as it ends, and never as the answer.
    let commentary = (&json!("text"), &json!(false));
    assert_eq!(
        shown,
        [commentary, commentary, (&json!("plan"), &Value::Null)]
    );
    assert_eq!(items[2]["item"]["title"], "Add --version to cli.mjs");
}

#[test]
fn a_steer_is_read_once_and_limits_repeat_nothing() {
    let mut mapper = conversation();
    let (events, _) = replay(&mut mapper, include_str!("../fixtures/steer.jsonl"));
    assert_eq!(
        of_kind(&events, "steerRead"),
        [&json!({ "kind": "steerRead", "itemId": "steer-2" })]
    );
    assert_eq!(of_kind(&events, "turnDone").len(), 1);
    let limits: Vec<&Value> = events
        .iter()
        .map(|event| &event["limits"])
        .filter(|limits| !limits.is_null())
        .collect();
    assert_eq!(
        limits,
        [&json!([{ "label": "Weekly", "usedPercent": 22.0, "resetsAt": 1900000000000_i64 }])]
    );
}

#[test]
fn a_turn_without_a_marked_answer_marks_its_last_text() {
    let mut mapper = running();
    for (id, text) in [("a", "First"), ("b", "Second")] {
        let message = json!({ "type": "agentMessage", "id": id, "text": text });
        item(&mut mapper, "item/completed", message);
    }
    let events = told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    assert_eq!(
        events[0]["item"],
        json!({ "type": "text", "id": "turn-1/b", "text": "Second", "final": true })
    );
    assert_eq!(events[1]["kind"], "turnDone");
}

// ----------------------------------------------------------------- turns

fn kinds(events: &[Value]) -> Vec<&str> {
    events
        .iter()
        .map(|event| event["kind"].as_str().unwrap())
        .collect()
}

fn started(turn: &str) -> Value {
    json!({ "threadId": "thread-1", "turn": { "id": turn } })
}

#[test]
fn a_turn_that_starts_before_its_reply_is_ours() {
    let mut mapper = conversation();
    mapper.starting(Access::Edit, Permission::Full);
    assert_eq!(
        told(&mut mapper, "turn/started", started("turn-1")),
        NOTHING
    );
    let hello = json!({ "type": "agentMessage", "id": "i", "text": "Hi", "phase": "final_answer" });
    assert_eq!(item(&mut mapper, "item/completed", hello), NOTHING);
    mapper.accepted("turn-1");
    assert_eq!(kinds(&events(&mut mapper)), ["nativeTurn", "item"]);
    let end = ended("turn-1", "completed");
    assert_eq!(
        kinds(&told(&mut mapper, "turn/completed", end.clone())),
        ["turnDone"]
    );
    // Neither a repeated end nor a late start makes another turn of it.
    assert_eq!(told(&mut mapper, "turn/completed", end), NOTHING);
    assert_eq!(
        told(&mut mapper, "turn/started", started("turn-1")),
        NOTHING
    );
}

#[test]
fn a_turn_that_ends_before_its_reply_ends_once() {
    let mut mapper = conversation();
    mapper.starting(Access::Edit, Permission::Full);
    told(&mut mapper, "turn/started", started("turn-1"));
    told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    mapper.accepted("turn-1");
    assert_eq!(kinds(&events(&mut mapper)), ["nativeTurn", "turnDone"]);
    assert_eq!(mapper.running_turn(), None);
}

#[test]
fn a_turn_codex_starts_is_reported_as_its_own() {
    for ours_refused in [false, true] {
        let mut mapper = conversation();
        if ours_refused {
            mapper.starting(Access::Edit, Permission::Full);
        }
        mapper.handle(json!({ "method": "turn/started", "params": started("turn-9") }));
        if ours_refused {
            mapper.refused();
        }
        let mut seen = events(&mut mapper);
        let end = ended("turn-9", "completed");
        seen.extend(told(&mut mapper, "turn/completed", end));
        assert_eq!(kinds(&seen), ["turnStarted", "nativeTurn", "turnDone"]);
        assert_eq!(
            seen[1],
            json!({ "kind": "nativeTurn", "nativeId": "turn-9" })
        );
    }
}

#[test]
fn a_turn_codex_never_ended_ends_when_the_next_one_starts() {
    let mut mapper = running();
    let seen = told(&mut mapper, "turn/started", started("turn-2"));
    assert_eq!(kinds(&seen), ["turnDone", "turnStarted", "nativeTurn"]);
    assert_eq!(seen[0]["error"], "Codex ended this turn early.");
}

#[test]
fn how_a_turn_ends() {
    let early = json!("Codex ended this turn early.");
    let error = |message: &str, code: Value| json!({ "message": message, "codexErrorInfo": code });
    for (status, error, outcome, text, limited) in [
        ("completed", Value::Null, "done", Value::Null, false),
        ("interrupted", Value::Null, "failed", early.clone(), false),
        ("inProgress", Value::Null, "failed", early.clone(), false),
        ("someday", Value::Null, "failed", early, false),
        (
            "failed",
            Value::Null,
            "failed",
            json!("Codex reported an error."),
            false,
        ),
        (
            "failed",
            error("Limit hit.", json!("usageLimitExceeded")),
            "failed",
            json!("Limit hit."),
            true,
        ),
        (
            "failed",
            error("No.", json!({ "projectSpendLimitExceeded": {} })),
            "failed",
            json!("No."),
            true,
        ),
        (
            "failed",
            error(
                "Gone.",
                json!({ "httpConnectionFailed": { "httpStatusCode": 500 } }),
            ),
            "failed",
            json!("Gone."),
            false,
        ),
    ] {
        let mut end = ended("turn-1", status);
        end["turn"]["error"] = error;
        let events = told(&mut running(), "turn/completed", end.clone());
        let expected: &[&str] = if limited {
            &["note", "turnDone"]
        } else {
            &["turnDone"]
        };
        assert_eq!(kinds(&events), expected, "{end}");
        assert!(!limited || events[0]["code"] == "limit");
        let done = events.last().unwrap();
        assert_eq!(done["outcome"], outcome, "{end}");
        assert_eq!(done["error"], text, "{end}");
        assert_eq!(done["usage"], Value::Null, "no tokens were reported");
    }
}

#[test]
fn an_error_counts_once_codex_gives_up_on_it() {
    let error = |retry: bool, code: &str| {
        ours(json!({ "willRetry": retry, "error": { "message": code, "codexErrorInfo": code } }))
    };
    let mut mapper = running();
    let failed = ended("turn-1", "failed");
    assert_eq!(
        told(&mut mapper, "error", error(false, "rateLimitExceeded")),
        NOTHING
    );
    assert_eq!(
        told(&mut mapper, "error", error(true, "serverOverloaded")),
        NOTHING
    );
    let events = told(&mut mapper, "turn/completed", failed);
    assert_eq!(events[0]["code"], "limit");
    assert_eq!(events[1]["error"], "rateLimitExceeded");
}

#[test]
fn a_turns_end_closes_its_tools_but_not_its_commands_or_subagents() {
    for (status, left) in [("completed", "stopped"), ("failed", "failed")] {
        let mut mapper = running();
        for (kind, id) in [("commandExecution", "a"), ("sleep", "b")] {
            item(
                &mut mapper,
                "item/started",
                json!({ "type": kind, "id": id }),
            );
        }
        let subagent = json!({
            "type": "subAgentActivity", "id": "c", "kind": "started", "agentThreadId": "child-1",
        });
        item(&mut mapper, "item/started", subagent);
        let events = told(&mut mapper, "turn/completed", ended("turn-1", status));
        assert_eq!(kinds(&events), ["item", "turnDone"]);
        assert_eq!(events[0]["item"]["id"], "turn-1/b");
        assert_eq!(events[0]["item"]["status"], left);

        // The command ends later, under the turn it belongs to.
        let end = json!({ "type": "commandExecution", "id": "a", "status": "completed" });
        let late = only_item(item(&mut mapper, "item/completed", end));
        assert_eq!(late["id"], "turn-1/a");
        assert_eq!(late["status"], "done");
    }
}

#[test]
fn a_start_told_again_after_the_end_changes_nothing() {
    let lines: Vec<&str> = include_str!("../fixtures/live.jsonl").lines().collect();
    let is = |line: &str, what: &str| line.contains(&format!("\"method\":\"{what}\""));
    let end = lines.iter().position(|line| is(line, "turn/completed"));
    let (before, after) = lines.split_at(end.unwrap());
    let mut mapper = conversation();
    let (once, _) = replay(&mut mapper, &before.join("\n"));
    assert!(once.iter().any(|e| e["item"]["status"] == "done"));
    let again: Vec<&str> = before
        .iter()
        .filter(|line| is(line, "item/started") || line.contains("elta\",\"params"))
        .copied()
        .collect();
    assert!(again.len() > 8, "{}", again.len());
    assert_eq!(replay(&mut mapper, &again.join("\n")).0, NOTHING);
    let (ended, _) = replay(&mut mapper, after[0]);
    let kinds = kinds(&ended);
    assert_eq!(kinds, ["turnDone"], "nothing is left running: {ended:?}");
}

#[test]
fn what_a_turns_end_settled_can_still_say_how_it_went() {
    let mut mapper = running();
    let search = |status: &str| {
        json!({ "type": "mcpToolCall", "id": "m", "tool": "t",
        "server": "s", "status": status })
    };
    item(&mut mapper, "item/started", search("inProgress"));
    told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    assert_eq!(
        item(&mut mapper, "item/started", search("inProgress")),
        NOTHING
    );
    let late = item(&mut mapper, "item/completed", search("completed"));
    assert_eq!(only_item(late)["status"], "done");
}

#[test]
fn a_subagents_turn_that_ended_never_begins_again() {
    let mut mapper = running();
    let thread = json!({ "thread": { "id": "thread-2", "parentThreadId": "thread-1" } });
    told(&mut mapper, "thread/started", thread);
    let turn = |id: &str, status: &str| {
        json!({ "threadId": "thread-2",
        "turn": { "id": id, "status": status, "error": null } })
    };
    told(&mut mapper, "turn/started", turn("c1", "inProgress"));
    let done = told(&mut mapper, "turn/completed", turn("c1", "completed"));
    assert_eq!(only_item(done)["status"], "done");
    assert_eq!(
        told(&mut mapper, "turn/started", turn("c1", "inProgress")),
        NOTHING
    );
    let next = told(&mut mapper, "turn/started", turn("c2", "inProgress"));
    assert_eq!(only_item(next)["status"], "running");
}

#[test]
fn a_subagents_start_told_again_leaves_it_ended() {
    let mut mapper = running();
    let start = json!({
        "type": "subAgentActivity", "id": "c", "kind": "started", "agentThreadId": "child-1",
    });
    let began = item(&mut mapper, "item/started", start.clone());
    assert_eq!(only_item(began)["status"], "running");
    let turn = |status: &str| {
        json!({ "threadId": "child-1",
        "turn": { "id": "c1", "status": status, "error": null } })
    };
    told(&mut mapper, "turn/started", turn("inProgress"));
    let end = told(&mut mapper, "turn/completed", turn("completed"));
    assert_eq!(only_item(end)["status"], "done");
    for method in ["item/started", "item/completed", "item/completed"] {
        assert_eq!(
            item(&mut mapper, method, start.clone()),
            NOTHING,
            "{method}"
        );
    }
    assert_eq!(
        told(&mut mapper, "turn/started", turn("inProgress")),
        NOTHING
    );
    // Another message to it is another start.
    let next = with_id(start, "d");
    let next = item(&mut mapper, "item/started", next);
    assert_eq!(only_item(next)["status"], "running");
}

fn with_id(mut item: Value, id: &str) -> Value {
    item["id"] = json!(id);
    item
}

#[test]
fn a_new_thread_is_named_once_a_turn_has_started() {
    let mut mapper = conversation();
    mapper.announce = true;
    mapper.starting(Access::Edit, Permission::Full);
    mapper.accepted("turn-1");
    assert_eq!(kinds(&events(&mut mapper)), ["nativeTurn"]);
    assert_eq!(
        told(&mut mapper, "turn/started", started("turn-1")),
        [json!({ "kind": "nativeId", "id": "thread-1", "replaces": false })]
    );
    let next = told(&mut mapper, "turn/started", started("turn-2"));
    assert!(of_kind(&next, "nativeId").is_empty());
}

// ----------------------------------------------------------------- output and reasoning

fn output_delta(text: &str) -> Value {
    ours(json!({ "itemId": "i", "delta": text }))
}

#[test]
fn a_long_output_keeps_its_ends_and_counts_the_rest() {
    let method = "item/commandExecution/outputDelta";
    let mut mapper = running();
    let command = json!({ "type": "commandExecution", "id": "i", "aggregatedOutput": null });
    item(&mut mapper, "item/started", command.clone());
    let piece = "\u{1F389}".repeat(256);
    let pieces = 600;
    let first = told(&mut mapper, method, output_delta("start"));
    assert_eq!(
        first,
        [json!({ "kind": "delta", "itemId": "turn-1/i", "field": "output", "text": "start" })]
    );
    for _ in 0..pieces {
        assert_eq!(told(&mut mapper, method, output_delta(&piece)).len(), 1);
    }
    let item = only_item(item(&mut mapper, "item/completed", command));
    let text = item["output"]["text"].as_str().unwrap();
    assert!(text.starts_with("start\u{1F389}") && text.ends_with('\u{1F389}'));
    let kept = text.len();
    assert!(
        kept <= 256 * 1024 && kept > 256 * 1024 - 8,
        "{kept} bytes kept"
    );
    let whole = "start".len() + pieces * piece.len();
    assert_eq!(item["output"]["droppedBytes"], json!(whole - kept));
}

#[test]
fn codexs_own_output_wins_over_what_it_streamed() {
    let method = "item/commandExecution/outputDelta";
    let command = |output: Value| json!({ "type": "commandExecution", "id": "i", "aggregatedOutput": output });
    let run = |streamed: Option<&str>, whole: Value| {
        let mut mapper = running();
        item(&mut mapper, "item/started", command(Value::Null));
        if let Some(text) = streamed {
            told(&mut mapper, method, output_delta(text));
        }
        let ended = item(&mut mapper, "item/completed", command(whole));
        // Nothing is left to append to.
        assert_eq!(told(&mut mapper, method, output_delta("late")), NOTHING);
        only_item(ended)["output"]["text"].clone()
    };
    assert_eq!(run(None, Value::Null), Value::Null);
    assert_eq!(run(Some("part"), Value::Null), "part");
    assert_eq!(run(Some("part"), json!("the whole")), "the whole");
}

#[test]
fn reasoning_appears_with_its_first_words() {
    let mut mapper = running();
    let empty = json!({ "type": "reasoning", "id": "i", "summary": [] });
    assert_eq!(item(&mut mapper, "item/started", empty.clone()), NOTHING);
    let mut say = |part: u64, text: &str| {
        let params = ours(json!({ "itemId": "i", "summaryIndex": part, "delta": text }));
        told(&mut mapper, "item/reasoning/summaryTextDelta", params).remove(0)
    };
    let delta = |text: &str| json!({ "kind": "delta", "itemId": "turn-1/i", "field": "text", "text": text });
    assert_eq!(
        say(0, "One")["item"],
        json!({ "type": "reasoning", "id": "turn-1/i", "text": "One" })
    );
    assert_eq!(say(0, " more"), delta(" more"));
    assert_eq!(say(1, "Two"), delta("\n\nTwo"));
    assert_eq!(
        item(&mut mapper, "item/completed", empty),
        NOTHING,
        "what it streamed stands"
    );
    // Told again, its first words would take the place of all of them.
    let again = ours(json!({ "itemId": "i", "summaryIndex": 0, "delta": "One" }));
    let method = "item/reasoning/summaryTextDelta";
    assert_eq!(told(&mut mapper, method, again), NOTHING);
}

const SANDBOX_FAILURE: &str =
    "Failed to create unified exec process: CreateProcessAsUserW failed: 5";

fn sandbox_notes(mapper: &mut Mapper, status: &str, code: i64, output: &str) -> Vec<Value> {
    let command = json!({
        "type": "commandExecution", "id": "i", "status": status, "exitCode": code,
        "aggregatedOutput": output,
    });
    let mut events = item(mapper, "item/completed", command);
    events.retain(|event| event["kind"] == "note");
    events
}

#[test]
fn the_sandbox_note_needs_all_four_signs_and_comes_once() {
    let mut mapper = running();
    let printed = format!("$ {SANDBOX_FAILURE}");
    for (status, code, output) in [
        ("completed", -1, SANDBOX_FAILURE),
        ("failed", 1, SANDBOX_FAILURE),
        ("failed", -1, &printed),
        (
            "failed",
            -1,
            "Failed to create unified exec process: no such file",
        ),
    ] {
        assert_eq!(
            sandbox_notes(&mut mapper, status, code, output),
            NOTHING,
            "{status} {code} {output}"
        );
    }
    assert_eq!(
        sandbox_notes(&mut mapper, "failed", -1, SANDBOX_FAILURE).len(),
        1
    );
    assert_eq!(
        sandbox_notes(&mut mapper, "failed", -1, SANDBOX_FAILURE),
        NOTHING
    );
}

/// Where PowerShell can't start, `cmd.exe` may.
#[test]
fn a_turn_that_ran_a_command_isnt_said_to_run_none() {
    let mut plan = conversation();
    for (turn, commands, is_told) in [
        (
            "turn-1",
            &[("failed", -1, SANDBOX_FAILURE), ("completed", 0, "x")][..],
            false,
        ),
        (
            "turn-2",
            &[
                ("failed", 1, "no such file"),
                ("failed", -1, SANDBOX_FAILURE),
            ],
            false,
        ),
        ("turn-3", &[("completed", 0, "x")], false),
        (
            "turn-4",
            &[
                ("failed", -1, SANDBOX_FAILURE),
                ("failed", -1, SANDBOX_FAILURE),
            ],
            true,
        ),
        // Once is enough.
        ("turn-5", &[("failed", -1, SANDBOX_FAILURE)], false),
    ] {
        plan.starting(Access::Plan, Permission::EditFreely);
        plan.accepted(turn);
        events(&mut plan);
        for (at, (status, code, output)) in commands.iter().enumerate() {
            let command = json!({
                "type": "commandExecution", "id": at.to_string(), "status": status,
                "exitCode": code, "aggregatedOutput": output,
            });
            let params = json!({ "threadId": "thread-1", "turnId": turn, "item": command });
            let said = told(&mut plan, "item/completed", params);
            assert!(
                of_kind(&said, "note").is_empty(),
                "{turn}: only its end tells"
            );
        }
        let end = told(&mut plan, "turn/completed", ended(turn, "completed"));
        let notes = of_kind(&end, "note");
        assert_eq!(notes.len(), usize::from(is_told), "{turn}");
        if let [note] = notes[..] {
            assert_eq!(note["text"], "Codex's sandbox can't start a shell on this PC, so Codex can't run commands while it only reads.");
            assert_eq!(end.last().unwrap()["kind"], "turnDone");
        }
    }
}

/// Codex calls every whole file it writes a new one.
#[test]
fn a_file_written_over_another_counts_the_lines_that_went() {
    let there = |text: &str| OnDisk::Text(text.into());
    for (holds, looks_again, change, additions, deletions) in [
        (there("one\r\ntwo\r\nthree\r\n"), None, "edit", 2, 3),
        (there("four\nold\n"), None, "edit", 1, 1),
        // Only the request was in time.
        (OnDisk::Unknown, Some(there("one\n")), "edit", 2, 1),
        // Looked up after it was written.
        (there("four\nfive\n"), None, "add", 2, 0),
        (OnDisk::Missing, None, "add", 2, 0),
    ] {
        let mut mapper = running();
        let edit = |status: &str| {
            json!({ "type": "fileChange", "id": "i", "status": status, "changes": [
                { "path": "/w/new.txt", "kind": { "type": "add" }, "diff": "four\nfive\n" },
            ] })
        };
        let path = PathBuf::from("/w/new.txt");
        let start = ours(json!({ "item": edit("inProgress") }));
        let line = json!({ "method": "item/started", "params": start });
        let (name, paths) = mapper.needs(&line.to_string()).unwrap();
        assert_eq!(paths, std::slice::from_ref(&path));
        mapper.found(name, [(path.clone(), holds)].into());
        let shown = [only_item(told(&mut mapper, "item/started", start)), {
            let request = ours(json!({ "itemId": "i" }));
            let line =
                json!({ "id": 0, "method": "item/fileChange/requestApproval", "params": request });
            if let Some(holds) = looks_again {
                let (name, _) = mapper.needs(&line.to_string()).unwrap();
                mapper.found(name, [(path, holds)].into());
            }
            mapper.handle(line);
            events(&mut mapper);
            only_item(item(&mut mapper, "item/completed", edit("completed")))
        }];
        let expected = json!([{
            "path": "/w/new.txt", "change": change, "additions": additions, "deletions": deletions,
        }]);
        assert_eq!(shown[1]["files"], expected);
        assert_eq!(shown[1]["title"], "Write a file");
    }
}

// ----------------------------------------------------------------- the smaller notifications

#[test]
fn a_task_list_is_one_item_per_turn() {
    let params = ours(json!({ "plan": [
        { "step": "a", "status": "completed" }, { "step": "b", "status": "inProgress" },
        { "step": "c", "status": "pending" }, { "status": "pending" },
    ] }));
    let tasks = only_item(told(&mut running(), "turn/plan/updated", params));
    assert_eq!(
        tasks,
        json!({ "type": "tasks", "id": "turn-1/tasks", "entries": [
            { "text": "a", "status": "done" }, { "text": "b", "status": "doing" },
            { "text": "c", "status": "todo" },
        ] })
    );
}

#[test]
fn a_patch_update_replaces_the_files() {
    let mut mapper = running();
    let patch = |paths: &[&str]| -> Value {
        paths
            .iter()
            .map(|path| json!({ "path": path, "kind": { "type": "add" }, "diff": "x\n" }))
            .collect()
    };
    let edit = json!({ "type": "fileChange", "id": "i", "changes": patch(&["a"]) });
    item(&mut mapper, "item/started", edit);
    let params = ours(json!({ "itemId": "i", "changes": patch(&["a", "b"]) }));
    let updated = only_item(told(&mut mapper, "item/fileChange/patchUpdated", params));
    assert_eq!(updated["title"], "Write 2 files");
    assert_eq!(updated["status"], "running");
    assert_eq!(updated["files"][1]["path"], "b");
    assert_eq!(updated["target"], Value::Null);
}

/// An edit's approval lists these files, so none may drop out.
#[test]
fn a_changed_file_that_reads_oddly_is_still_listed() {
    let changes = json!([
        { "path": "a", "diff": null, "kind": null }, { "path": "b" },
        { "path": "c", "diff": 7, "kind": "add" }, { "diff": "x" }, 1,
    ]);
    let change = json!({ "type": "fileChange", "id": "i", "changes": changes });
    let shown = only_item(item(&mut running(), "item/started", change));
    let paths: Vec<&Value> = shown["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| &file["path"])
        .collect();
    assert_eq!(paths, ["a", "b", "c"]);
}

#[test]
fn notes_from_codex() {
    let mut mapper = running_with(&[server("linear", "hush-hush")]);
    let rerouted = ours(json!({ "fromModel": "a", "toModel": "b" }));
    assert_eq!(
        told(&mut mapper, "model/rerouted", rerouted),
        [json!({ "kind": "note", "code": "modelRerouted",
            "text": "Codex switched this turn from a to b." })]
    );
    let long = json!({ "threadId": null, "message": "w".repeat(400) });
    let shown = told(&mut mapper, "warning", long.clone()).remove(0);
    assert_eq!(
        shown["text"],
        json!(format!("Codex warns: {}\u{2026}", "w".repeat(300)))
    );
    assert_eq!(told(&mut mapper, "warning", long), NOTHING);

    // Under the name the user gave it, without its token, and only a server of this session.
    let method = "mcpServer/startupStatus/updated";
    let mut status = |name: &str, status: &str| {
        let error = "bad token hush-hush";
        told(
            &mut mapper,
            method,
            json!({ "threadId": "thread-1", "name": name, "status": status, "error": error }),
        )
    };
    assert_eq!(
        status("linear-gd", "failed"),
        [json!({ "kind": "note", "code": "mcpFailed",
            "text": "linear didn't start: bad token [hidden]" })]
    );
    assert_eq!(status("linear-gd", "failed"), NOTHING);
    assert_eq!(status("linear-gd", "ready"), NOTHING);
    assert_eq!(status("linear", "failed"), NOTHING);
    // The user's own of that name is switched off, so it must not run.
    assert_eq!(
        status("linear", "ready"),
        [json!({ "kind": "note", "code": "mcpExtra",
            "text": "Codex started an MCP server you didn't pick for this session: linear" })]
    );
    assert_eq!(status("linear", "ready"), NOTHING);
    // One that starts with a subagent, or before any thread is known, is told as well.
    for thread in [json!("stranger"), Value::Null] {
        let ready = json!({ "threadId": thread, "name": "extra", "status": "ready" });
        assert_eq!(kinds(&told(&mut running(), method, ready)), ["note"]);
    }
}

/// A server's arguments can be ordinary words and the repository's own path.
#[test]
fn only_a_servers_secrets_are_hidden() {
    let mut picked = server("linear", "hush-hush");
    picked.0.args = [
        "main",
        "true",
        "/work/app",
        "production",
        "--key=quiet-word",
    ]
    .map(String::from)
    .into();
    let mut mapper = running_with(&[picked]);
    let failed =
        json!({ "name": "linear-gd", "status": "failed", "error": "no /work/app on main" });
    let note = told(&mut mapper, "mcpServer/startupStatus/updated", failed).remove(0);
    assert_eq!(note["text"], "linear didn't start: no /work/app on main");
    let said =
        "It is true: the main branch in /work/app has hush-hush and quiet-word in production";
    let call = json!({
        "type": "mcpToolCall", "id": "i", "server": "linear-gd", "tool": "find", "status": "completed",
        "result": { "content": [{ "type": "text", "text": said }] },
    });
    let shown = only_item(item(&mut mapper, "item/completed", call));
    assert_eq!(
        shown["output"]["text"],
        "It is true: the main branch in /work/app has [hidden] and [hidden] in production"
    );
}

// ----------------------------------------------------------------- meter

/// Each count is input, cached, written to the cache, and output.
fn tokens(turn: &str, total: [u64; 4], last: [u64; 4]) -> Value {
    let count = |[input, cached, write, output]: [u64; 4]| {
        json!({
            "totalTokens": input + output, "inputTokens": input, "cachedInputTokens": cached,
            "cacheWriteInputTokens": write, "outputTokens": output, "reasoningOutputTokens": 1,
        })
    };
    json!({
        "threadId": "thread-1", "turnId": turn, "tokenUsage": {
            "total": count(total), "last": count(last), "modelContextWindow": 1000,
        },
    })
}

#[test]
fn a_turns_tokens_are_what_the_total_grew_by() {
    let method = "thread/tokenUsage/updated";
    let usage = |mapper: &mut Mapper, turn: &str| {
        let events = told(mapper, "turn/completed", ended(turn, "completed"));
        events.last().unwrap()["usage"].clone()
    };
    // A resume repeats the last turn's count before our first turn.
    let mut mapper = conversation();
    let before = tokens("old", [100, 40, 0, 10], [50, 20, 0, 5]);
    let before = told(&mut mapper, method, before);
    assert_eq!(before[0]["context"], json!({ "used": 55, "window": 1000 }));
    mapper.starting(Access::Edit, Permission::Full);
    mapper.accepted("turn-1");
    for (total, last) in [
        ([160, 80, 5, 20], [60, 40, 5, 10]),
        ([200, 100, 10, 25], [40, 20, 5, 5]),
    ] {
        told(&mut mapper, method, tokens("turn-1", total, last));
    }
    assert_eq!(
        usage(&mut mapper, "turn-1"),
        json!({ "input": 30, "output": 15, "cacheRead": 60, "cacheWrite": 10 })
    );

    // With no count before it, the first one says what came earlier.
    let mut mapper = running();
    let first = json!({ "input": 15, "output": 10, "cacheRead": 40, "cacheWrite": 5 });
    told(
        &mut mapper,
        method,
        tokens("turn-1", [160, 80, 5, 20], [60, 40, 5, 10]),
    );
    assert_eq!(usage(&mut mapper, "turn-1"), first);

    // Going back makes the total smaller.
    mapper.meter.forget_total();
    mapper.starting(Access::Edit, Permission::Full);
    mapper.accepted("turn-2");
    told(
        &mut mapper,
        method,
        tokens("turn-2", [90, 40, 5, 15], [60, 40, 5, 10]),
    );
    assert_eq!(usage(&mut mapper, "turn-2"), first);

    let mut no_window = tokens("turn-1", [1, 0, 0, 0], [1, 0, 0, 0]);
    no_window["tokenUsage"]["modelContextWindow"] = Value::Null;
    assert_eq!(told(&mut running(), method, no_window), NOTHING);
}

#[test]
fn limits_are_merged_and_sent_when_they_change() {
    let mut mapper = conversation();
    let mut send = |limits: Value| {
        let params = json!({ "rateLimits": limits });
        let mut events = told(&mut mapper, "account/rateLimits/updated", params);
        events.pop().map(|event| event["limits"].clone())
    };
    let window = |used: f64, minutes: Option<u64>, resets: Option<i64>| json!({ "usedPercent": used, "windowDurationMins": minutes, "resetsAt": resets });
    let first = send(json!({
        "limitId": "codex", "primary": window(12.5, Some(300), Some(7)),
        "secondary": window(40.0, Some(10080), None),
    }));
    assert_eq!(
        first,
        Some(json!([
            { "label": "5-hour", "usedPercent": 12.5, "resetsAt": 7000 },
            { "label": "Weekly", "usedPercent": 40.0 },
        ]))
    );
    // Null doesn't clear: the window keeps its length and its end.
    let empty = json!({ "limitId": null, "primary": null, "secondary": null });
    assert_eq!(send(empty), None);
    let grown = send(json!({ "limitId": "codex", "primary": window(13.0, None, None) }));
    assert_eq!(
        grown.unwrap()[0],
        json!({ "label": "5-hour", "usedPercent": 13.0, "resetsAt": 7000 })
    );
    let more = send(json!({
        "limitId": "agents", "limitName": "Agents", "primary": window(1.0, Some(1440), None),
        "secondary": window(2.0, Some(90), None),
    }));
    let labels: Vec<Value> = more
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|limit| limit["label"].clone())
        .collect();
    assert_eq!(
        labels,
        ["5-hour", "Weekly", "Agents 1-day", "Agents 90-minute"]
    );
}

// ----------------------------------------------------------------- subagents

/// `params` in a subagent's thread and turn.
fn childs(mut params: Value) -> Value {
    params["threadId"] = json!("child-1");
    params["turnId"] = json!("child-turn");
    params
}

/// A subagent runs in a thread of its own on the same connection.
#[test]
fn a_subagents_thread_ends_no_turn_and_shows_only_its_tools() {
    let mut mapper = running();
    let command = json!({
        "type": "commandExecution", "id": "c", "command": "ls", "status": "completed",
    });
    let command = childs(json!({ "item": command }));
    assert_eq!(
        told(&mut mapper, "item/completed", command.clone()),
        NOTHING,
        "a thread nobody introduced"
    );

    let mut introduce = |thread: Value| {
        let params = json!({ "thread": thread });
        told(&mut mapper, "thread/started", params)
    };
    let child = json!({ "id": "child-1", "parentThreadId": "thread-1", "agentNickname": "Scout" });
    assert_eq!(
        only_item(introduce(child)),
        json!({ "type": "subagent", "id": "turn-1/child-1", "name": "Scout", "status": "running" })
    );
    let grandchild = json!({ "id": "child-2", "parentThreadId": "child-1" });
    assert_eq!(introduce(grandchild).len(), 1);
    assert_eq!(
        introduce(json!({ "id": "x", "parentThreadId": "y" })),
        NOTHING
    );
    assert_eq!(introduce(json!({ "id": "x" })), NOTHING);

    let shown = only_item(told(&mut mapper, "item/completed", command));
    assert_eq!(shown["id"], "child-turn/c");
    assert_eq!(shown["parentId"], "turn-1/child-1");
    for quiet in [
        json!({ "type": "agentMessage", "id": "m", "text": "mine", "phase": "final_answer" }),
        json!({ "type": "reasoning", "id": "r", "summary": ["hm"] }),
        json!({ "type": "plan", "id": "p", "text": "# P" }),
        json!({ "type": "contextCompaction", "id": "k" }),
    ] {
        let params = childs(json!({ "item": quiet }));
        assert_eq!(
            told(&mut mapper, "item/completed", params),
            NOTHING,
            "{quiet}"
        );
    }
    let counted = childs(tokens("", [9, 0, 0, 9], [9, 0, 0, 9]));
    assert_eq!(
        told(&mut mapper, "thread/tokenUsage/updated", counted),
        NOTHING
    );

    // It asks as the main conversation does, and its end takes its own request only.
    mapper.handle(json!({
        "id": "wire-a", "method": "item/commandExecution/requestApproval",
        "params": childs(json!({ "itemId": "c", "command": "rm x" })),
    }));
    let asked = events(&mut mapper).remove(0);
    assert_eq!(asked["request"]["itemId"], "child-turn/c");
    assert_eq!(asked["request"]["takesFeedback"], false);
    let end =
        json!({ "threadId": "child-1", "turn": { "id": "child-turn", "status": "completed" } });
    let seen = told(&mut mapper, "turn/completed", end);
    assert_eq!(kinds(&seen), ["requestGone", "item"]);
    assert_eq!(seen[0]["requestId"], asked["request"]["id"]);
    assert_eq!(mapper.running_turn(), Some("turn-1"));
    let end = told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    assert_eq!(kinds(&end), ["turnDone"]);
}

/// The main conversation doesn't report on a subagent it isn't waiting for.
#[test]
fn a_subagents_own_turns_say_how_it_is_doing() {
    let mut mapper = running();
    let child = json!({ "id": "child-1", "parentThreadId": "thread-1" });
    told(&mut mapper, "thread/started", json!({ "thread": child }));
    told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    let mut turn = |method: &str, id: &str, status: &str| {
        let turn = json!({ "id": id, "status": status });
        told(
            &mut mapper,
            method,
            json!({ "threadId": "child-1", "turn": turn }),
        )
    };
    assert_eq!(
        turn("turn/started", "a", "inProgress"),
        NOTHING,
        "it runs already"
    );
    for (status, shown) in [
        ("completed", "done"),
        ("failed", "failed"),
        ("interrupted", "stopped"),
        ("someday", "failed"),
    ] {
        let ended = only_item(turn("turn/completed", "a", status));
        assert_eq!(ended["id"], "turn-1/child-1", "{status}");
        assert_eq!(ended["status"], shown, "{status}");
        let again = only_item(turn("turn/started", "b", "inProgress"));
        assert_eq!(again["status"], "running", "{status}");
    }
    turn("turn/completed", "b", "interrupted");
    // Stopped is what its own turn said, and no later report makes a failure of it.
    let activity = json!({
        "type": "subAgentActivity", "id": "a", "kind": "interrupted", "agentThreadId": "child-1",
    });
    assert_eq!(item(&mut mapper, "item/completed", activity), NOTHING);

    let stranger = json!({ "threadId": "nobody", "turn": { "id": "z", "status": "completed" } });
    assert_eq!(told(&mut mapper, "turn/completed", stranger), NOTHING);
}

#[test]
fn a_subagent_keeps_its_item_and_follows_its_state() {
    let mut mapper = running();
    let spawn = json!({
        "type": "collabAgentToolCall", "id": "s", "tool": "spawnAgent",
        "receiverThreadIds": ["child-1"], "agentsStates": {},
    });
    item(&mut mapper, "item/completed", spawn);
    told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    let mut state = |status: &str| {
        let wait = json!({
            "type": "collabAgentToolCall", "id": "w", "tool": "wait", "receiverThreadIds": [],
            "agentsStates": { "child-1": { "status": status }, "stranger": { "status": "running" } },
        });
        let params = json!({ "threadId": "thread-1", "turnId": "turn-2", "item": wait });
        told(&mut mapper, "item/completed", params)
    };
    for (status, shown) in [
        ("completed", "done"),
        ("pendingInit", "running"),
        ("errored", "failed"),
        ("running", "running"),
        ("notFound", "failed"),
        ("shutdown", "done"),
        ("interrupted", "failed"),
    ] {
        let subagent = only_item(state(status));
        assert_eq!(subagent["id"], "turn-1/child-1");
        assert_eq!(subagent["status"], shown, "{status}");
    }
    assert_eq!(state("someday"), NOTHING);

    // Interrupted by the user's Stop, it is stopped and not failed.
    let mut mapper = running();
    mapper.interrupt();
    let activity = json!({
        "type": "subAgentActivity", "id": "a", "kind": "interrupted", "agentThreadId": "child-1",
    });
    let stopped = only_item(item(&mut mapper, "item/completed", activity));
    assert_eq!(stopped["status"], "stopped");
}
