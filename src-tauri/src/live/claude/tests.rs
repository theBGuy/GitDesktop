//! The fixtures are lines Claude Code 2.1.354 printed, with the user's own actions between
//! them as `{"do": …}` lines. Each has an `.expected.jsonl` beside it: every event the
//! driver sends for it, in order.

use super::super::places::test_support::Folder;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::task::Poll;
use std::time::Duration;

use serde_json::{json, Value};

use super::super::contract::{
    Access, Agent, Answer, ApprovalEffect, Conversation, Item, Outcome, Permission, Reply, Request,
    SubagentStatus, ToolOutput, ToolStatus, Withheld,
};
use super::super::driver::{
    Applied, Connection, DriverEvent, DriverKind, DriverSink, Launch, OpenRequest, ResolvedMcp,
    TurnInput, TurnSettings, WhenFlagged,
};
use super::super::proposed::OnDisk;
use super::super::redact::Secrets;
use super::auto::Auto;
use super::mapper::{native, reset_words_at, Mapped, Mapper, Readable, Setup};
use super::process::Unanswered;
use super::process::Wire;
use super::protocol::{self, changes, launch_args, supports_live, Start, Started, Step};
use super::{own_rules, preview, tools, Asker};
use crate::error::{AgentSessionRefusal, AppError};
use crate::proc_tree::test_support::HANG_GUARD;

const NOW: i64 = 1_000;

macro_rules! fixtures {
    ($($name:ident = $file:literal),* $(,)?) => {
        $(const $name: &str = include_str!(concat!("fixtures/", $file, ".jsonl"));)*
        /// Every fixture that has turns, with what it must lead to.
        const PLAYED: &[(&str, &str, &str)] = &[$((
            $file,
            $name,
            include_str!(concat!("fixtures/", $file, ".expected.jsonl")),
        )),*];
    };
}
fixtures! {
    SIX_TURNS = "six-turns",
    WAKE_UPS = "wake-ups",
    WAKE_UP_RACE = "wake-up-race",
    SUBAGENTS = "subagents",
    BACKGROUND_WORK = "background-work",
    STOP_COMMAND = "stop-command",
    STOP_WHILE_ASKED = "stop-while-asked",
    HELD_STEER_CANCEL = "held-steer-cancel",
    HELD_STEER_PLAIN = "held-steer-plain",
    TASK_LIST = "task-list",
    THINKING = "thinking",
    EDITS = "edits",
}
const COPY: &str = include_str!("fixtures/copy.jsonl");
const RESUME_MISSING: &str = include_str!("fixtures/resume-missing.jsonl");
const RESUMED_COST: &str = include_str!("fixtures/resumed-cost.jsonl");
const FORKED_COST: &str = include_str!("fixtures/forked-cost.jsonl");

fn setup() -> Setup {
    Setup {
        access: Access::Edit,
        cwd: "C:\\work".into(),
        native_id: None,
        replaces: false,
        resumed: false,
        on_host: true,
        readable: Readable::default(),
        secrets: Secrets::default(),
        clock: || NOW,
    }
}

/// What the CLI's output files held, by the task's number.
fn output_file(path: &Path) -> (Option<ToolOutput>, Option<i64>) {
    match path.to_string_lossy().ends_with("task_1.output") {
        true => tools::background_output(b"woke\n\n[exited with code 0]\n", 0),
        false => (None, None),
    }
}

/// An event, or `None` where GitDesktop started a turn.
type Entry = Option<DriverEvent>;

struct Played {
    mapper: Mapper,
    /// What the files on this machine hold.
    there: fn(&Path) -> OnDisk,
    log: Vec<Entry>,
    /// What GitDesktop wrote, automatic replies included, questions about the size left out.
    written: Vec<Value>,
    /// The ids of the questions about the size. One goes with nearly every first turn.
    sizes_asked: Vec<String>,
}

impl Played {
    fn new(setup: Setup) -> Self {
        Self {
            mapper: Mapper::new(setup),
            there: |_| OnDisk::Missing,
            log: Vec::new(),
            written: Vec::new(),
            sizes_asked: Vec::new(),
        }
    }

    fn of(fixture: &str) -> Self {
        let mut played = Self::new(setup());
        played.play(fixture);
        played
    }

    fn play(&mut self, fixture: &str) {
        for line in fixture.lines() {
            let act: Value = serde_json::from_str(line).unwrap();
            if act.get("do").is_some() {
                self.act(&act);
            } else {
                self.line(line);
            }
        }
    }

    fn act(&mut self, act: &Value) {
        let text = |key: &str| act[key].as_str().unwrap();
        match text("do") {
            "turn" => {
                self.mapper.begin_turn(text("uuid")).unwrap();
                self.log.push(None);
            }
            "steer" => self.mapper.add_steer(text("uuid"), text("item")).unwrap(),
            "reply" => {
                let reply = serde_json::from_value(act["reply"].clone()).unwrap();
                let answer = self.mapper.reply(text("id"), &reply).unwrap();
                self.written.push(answer.expect("the request is open"));
            }
            "interrupt" => {
                let ids: Vec<String> = serde_json::from_value(act["ids"].clone()).unwrap();
                let mut ids = ids.into_iter();
                self.written
                    .extend(self.mapper.interrupt(|| ids.next().unwrap()));
                assert_eq!(ids.next(), None, "every id is used");
            }
            other => panic!("unknown act {other}"),
        }
    }

    fn line(&mut self, line: &str) -> Mapped {
        if let Some(file) = self.mapper.needs(line).and_then(|needs| needs.file) {
            let holds = (self.there)(&file);
            self.mapper.found(file, holds);
        }
        let mut mapped = self.mapper.line(line);
        if let Some(unread) = mapped.unread.take() {
            let held = output_file(&unread.path);
            mapped
                .events
                .extend(self.mapper.output_read(unread, held).events);
        }
        for message in mapped.outgoing.drain(..) {
            match message["request"] == size_request() {
                true => self
                    .sizes_asked
                    .push(tools::str_of(&message, "request_id").unwrap().into()),
                false => self.written.push(message),
            }
        }
        self.log.extend(mapped.events.iter().cloned().map(Some));
        mapped
    }

    fn json(&mut self, frame: Value) -> Vec<Value> {
        wire(&self.line(&frame.to_string()).events)
    }

    fn events(&self) -> Vec<DriverEvent> {
        self.log.iter().flatten().cloned().collect()
    }

    /// The last version of every item.
    fn items(&self) -> Vec<Item> {
        let mut items: Vec<Item> = Vec::new();
        for event in self.events() {
            if let DriverEvent::Item { item } = event {
                match items.iter_mut().find(|known| known.id() == item.id()) {
                    Some(known) => *known = item,
                    None => items.push(item),
                }
            }
        }
        items
    }

    fn item(&self, id: &str) -> Item {
        let found = self.items().into_iter().find(|item| item.id() == Some(id));
        found.unwrap_or_else(|| panic!("no item {id}"))
    }

    fn ends(&self) -> Vec<(Outcome, Option<String>, Vec<String>)> {
        let ends = self.events().into_iter().filter_map(|event| match event {
            DriverEvent::TurnDone {
                outcome,
                error,
                held_steers,
                ..
            } => Some((outcome, error, held_steers)),
            _ => None,
        });
        ends.collect()
    }
}

fn wire(events: &[DriverEvent]) -> Vec<Value> {
    let events = events.iter().map(serde_json::to_value);
    events.collect::<Result<_, _>>().unwrap()
}

fn tool_status(item: &Item) -> ToolStatus {
    match item {
        Item::Tool { status, .. } => *status,
        other => panic!("not a tool: {other:?}"),
    }
}

/// Exactly one end per turn, whoever started it, and nothing of a turn outside one.
fn check_turns(log: &[Entry]) -> Result<usize, String> {
    let mut open = false;
    let mut turns = 0;
    for (at, entry) in log.iter().enumerate() {
        let starts = matches!(entry, None | Some(DriverEvent::TurnStarted { .. }));
        if starts {
            if open {
                return Err(format!("entry {at} starts a turn inside another"));
            }
            open = true;
            turns += 1;
            continue;
        }
        let Some(event) = entry else { continue };
        let of_turn = match event {
            DriverEvent::TurnDone { .. } => {
                if !open {
                    return Err(format!("entry {at} ends a turn that isn't running"));
                }
                open = false;
                continue;
            }
            // Background work reports whenever it likes.
            DriverEvent::Item { item } => {
                !matches!(item, Item::Tool { .. } | Item::Subagent { .. })
            }
            DriverEvent::Delta { .. }
            | DriverEvent::SteerRead { .. }
            | DriverEvent::Withheld { .. }
            | DriverEvent::NotWithheld
            | DriverEvent::NativeTurn { .. } => true,
            _ => false,
        };
        if of_turn && !open {
            return Err(format!("entry {at} belongs to no turn: {event:?}"));
        }
    }
    if open {
        return Err("the last turn never ends".into());
    }
    Ok(turns)
}

// ----------------------------------------------------------------- whole runs

#[test]
fn every_fixture_leads_to_exactly_its_events() {
    for (name, fixture, expected) in PLAYED {
        let actual = wire(&Played::of(fixture).events());
        let expected: Vec<Value> = expected
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        for (at, (actual, expected)) in actual.iter().zip(&expected).enumerate() {
            assert_eq!(actual, expected, "{name}, event {}", at + 1);
        }
        assert_eq!(actual.len(), expected.len(), "{name}");
    }
}

#[test]
fn every_turn_ends_once() {
    let turns = PLAYED.iter().map(|(name, fixture, _)| {
        let played = Played::of(fixture);
        let turns = check_turns(&played.log).unwrap_or_else(|e| panic!("{name}: {e}"));
        (*name, turns)
    });
    let expected = [
        ("six-turns", 6),
        ("wake-ups", 4),
        ("wake-up-race", 3),
        ("subagents", 2),
        ("background-work", 3),
        ("stop-command", 1),
        ("stop-while-asked", 3),
        ("held-steer-cancel", 1),
        ("held-steer-plain", 2),
        ("task-list", 1),
        ("thinking", 1),
        ("edits", 1),
    ];
    assert_eq!(turns.collect::<Vec<_>>(), expected);
}

/// The helper itself has to notice what it is there for.
#[test]
fn the_turn_check_sees_each_break() {
    let done = || {
        Some(DriverEvent::TurnDone {
            outcome: Outcome::Done,
            error: None,
            usage: None,
            cost_usd: None,
            held_steers: Vec::new(),
            unread: false,
        })
    };
    let started = || {
        Some(DriverEvent::TurnStarted {
            prompt: None,
            steer_ids: Vec::new(),
        })
    };
    let text = || {
        Some(DriverEvent::Item {
            item: Item::Text {
                id: "a".into(),
                text: String::new(),
                r#final: false,
            },
        })
    };
    let withheld = || {
        let why = Withheld::Hook;
        Some(DriverEvent::Withheld { why })
    };
    let refused = || {
        let item_id = "s".into();
        Some(DriverEvent::SteerRefused { item_id })
    };
    assert_eq!(check_turns(&[None, text(), done()]), Ok(1));
    let outside = [refused(), None, withheld(), done(), refused()];
    assert_eq!(check_turns(&outside), Ok(1));
    for (log, words) in [
        (vec![None, done(), done()], "isn't running"),
        (vec![text(), None, done()], "belongs to no turn"),
        (vec![None, done(), withheld()], "belongs to no turn"),
        (vec![None, started(), done()], "inside another"),
        (vec![None], "never ends"),
    ] {
        let error = check_turns(&log).unwrap_err();
        assert!(error.contains(words), "{error}");
    }
}

/// The facts of the six-turn run, said without its expected file.
#[test]
fn six_turns_read_as_they_happened() {
    let played = Played::of(SIX_TURNS);
    let outcomes: Vec<_> = played.ends().into_iter().map(|end| end.0).collect();
    use Outcome::{Done, Stopped};
    assert_eq!(outcomes, [Done, Done, Done, Done, Stopped, Done]);

    let edits: Vec<_> = played
        .items()
        .into_iter()
        .filter_map(|item| match item {
            Item::Tool {
                files: Some(files),
                status,
                ..
            } => Some((status, files)),
            _ => None,
        })
        .collect();
    assert_eq!(edits.len(), 1);
    let (status, files) = &edits[0];
    assert_eq!(*status, ToolStatus::Done);
    assert_eq!((files[0].additions, files[0].deletions), (Some(1), Some(1)));

    assert_eq!(tool_status(&played.item("tool_4")), ToolStatus::Declined);
    let questions = played.events().into_iter().filter(|event| {
        matches!(
            event,
            DriverEvent::Request {
                request: Request::Question(_)
            }
        )
    });
    assert_eq!(questions.count(), 1);

    let events = played.events();
    let read = events.iter().position(|event| {
        *event
            == DriverEvent::SteerRead {
                item_id: "steer-1".into(),
            }
    });
    let done_before = events[..read.unwrap()]
        .iter()
        .filter(|event| matches!(event, DriverEvent::TurnDone { .. }));
    assert_eq!(done_before.count(), 3, "the steer is read inside turn 4");

    let costs: Vec<f64> = events
        .iter()
        .filter_map(|event| match event {
            DriverEvent::TurnDone { cost_usd, .. } => *cost_usd,
            _ => None,
        })
        .collect();
    assert_eq!(costs.len(), 6);
    assert!(
        (costs.iter().sum::<f64>() - 0.01371938).abs() < 1e-9,
        "{costs:?}"
    );
}

#[test]
fn deltas_add_up_to_the_whole_text() {
    for (name, fixture, _) in PLAYED {
        let played = Played::of(fixture);
        for item in played.items() {
            let (id, whole) = match &item {
                Item::Text { id, text, r#final } => {
                    assert!(*r#final, "{name}: {id} is never finished");
                    (id, text)
                }
                Item::Reasoning { id, text } => (id, text),
                _ => continue,
            };
            let pieces: String = played
                .events()
                .iter()
                .filter_map(|event| match event {
                    DriverEvent::Delta { item_id, text, .. } if item_id == id => Some(text.clone()),
                    _ => None,
                })
                .collect();
            assert_eq!(&pieces, whole, "{name}: {id}");
        }
    }
}

// ----------------------------------------------------------------- who a turn belongs to

fn init() -> Value {
    json!({ "type": "system", "subtype": "init", "session_id": "s", "model": "claude-haiku-5-5",
        "capabilities": ["interrupt_cancel_queued_v1", "ask_user_question_unanswered_v1"] })
}

fn requesting() -> Value {
    json!({ "type": "system", "subtype": "status", "status": "requesting" })
}

fn result(more: Value) -> Value {
    let mut result = json!({ "type": "result", "subtype": "success", "is_error": false,
        "num_turns": 1, "terminal_reason": "completed", "result": "ok" });
    let more = more.as_object().unwrap().clone();
    result.as_object_mut().unwrap().extend(more);
    result
}

fn model_usage(input: u64, cost: f64) -> Value {
    json!({ "m": { "inputTokens": input, "outputTokens": 1, "cacheReadInputTokens": 0,
        "cacheCreationInputTokens": 0, "costUSD": cost } })
}

fn started() -> Played {
    let mut played = Played::new(setup());
    played.json(init());
    played.act(&json!({ "do": "turn", "uuid": "u1" }));
    played
}

#[test]
fn a_wake_up_that_ends_first_leaves_our_turn_open_and_its_cost_with_us() {
    let mut played = started();
    let wake = json!({ "origin": { "kind": "task-notification" },
        "model_usage_since_last_result": model_usage(5, 0.25) });
    assert_eq!(
        played.json(result(wake)),
        [json!({ "kind": "endedInFront" })]
    );
    let ours = json!({ "user_message_uuids": ["u1"],
        "model_usage_since_last_result": model_usage(7, 0.5) });
    let events = played.json(result(ours));
    assert_eq!(
        events,
        [
            json!({ "kind": "turnDone", "outcome": "done", "error": null,
            "usage": { "input": 12, "output": 2, "cacheRead": 0, "cacheWrite": 0 },
            "costUsd": 0.75, "heldSteers": [] })
        ]
    );
}

/// The same race in the CLI's own lines: the message was written while the driver still knew
/// of no other turn.
#[test]
fn a_captured_wake_up_ends_before_ours_does() {
    let mut played = Played::new(setup());
    let steer = WAKE_UP_RACE.lines().find(|line| line.contains("steer"));
    let steer: Value = serde_json::from_str(steer.unwrap()).unwrap();
    let mut sent = false;
    for line in WAKE_UP_RACE.lines() {
        let frame: Value = serde_json::from_str(line).unwrap();
        match frame["do"].as_str() {
            Some("steer") => {}
            Some(_) => played.act(&frame),
            None => drop(played.line(line)),
        }
        let woken = frame["subtype"] == "background_tasks_changed" && frame["tasks"] == json!([]);
        if woken && !std::mem::replace(&mut sent, true) {
            played.act(&json!({ "do": "turn", "uuid": steer["uuid"] }));
        }
    }
    assert_eq!(check_turns(&played.log), Ok(2));
    let last = played.events().pop();
    let Some(DriverEvent::TurnDone { cost_usd, .. }) = last else {
        panic!("{last:?}")
    };
    // Both answers' cost, since no other turn reports the wake-up's.
    assert!((cost_usd.unwrap() - (0.00031945 + 0.00023831)).abs() < 1e-12);
}

#[test]
fn a_result_is_ours_by_uuid_then_by_origin() {
    let task = json!({ "kind": "task-notification" });
    for (more, ours) in [
        (json!({ "user_message_uuids": ["u1"] }), true),
        (
            json!({ "user_message_uuids": ["u1"], "origin": task }),
            true,
        ),
        (json!({ "user_message_uuids": ["other", "u1"] }), true),
        (json!({ "user_message_uuid": "u1" }), true),
        (json!({ "user_message_uuids": ["other"] }), false),
        (json!({ "user_message_uuid": "other" }), false),
        (json!({ "origin": task }), false),
        (json!({ "origin": task, "is_error": true }), false),
        (json!({}), true),
        (json!({ "is_error": true }), true),
    ] {
        let mut played = started();
        played.json(result(more.clone()));
        assert_eq!(played.ends().len(), usize::from(ours), "{more}");
        assert_eq!(played.mapper.is_idle(), ours, "{more}");
    }
}

#[test]
fn init_alone_starts_no_turn() {
    let mut played = Played::new(setup());
    let events = played.json(init());
    assert_eq!(
        events,
        [json!({ "kind": "nativeId", "id": "s", "replaces": false })]
    );
    assert_eq!(played.json(init()), [] as [Value; 0]);
    assert_eq!(check_turns(&played.log), Ok(0));
}

#[test]
fn only_a_main_thread_frame_starts_a_turn() {
    let main = [
        requesting(),
        json!({ "type": "stream_event", "event": { "type": "message_start", "message": { "id": "m" } } }),
        json!({ "type": "assistant", "message": { "id": "m", "content": [] } }),
    ];
    for frame in main {
        let mut played = Played::new(setup());
        assert_eq!(
            played.json(frame.clone()),
            [json!({ "kind": "turnStarted", "prompt": null, "steerIds": [] })],
            "{frame}"
        );
        assert_eq!(played.json(frame), [] as [Value; 0], "only once");
    }
    let others = [
        json!({ "type": "stream_event", "event": { "type": "ping" } }),
        json!({ "type": "stream_event", "parent_tool_use_id": "t", "event": { "type": "message_start" } }),
        json!({ "type": "assistant", "parent_tool_use_id": "t", "message": { "id": "m", "content": [] } }),
        json!({ "type": "system", "subtype": "api_retry", "attempt": 3 }),
        json!({ "type": "system", "subtype": "status", "status": "compacting" }),
    ];
    for frame in others {
        let mut played = Played::new(setup());
        assert_eq!(played.json(frame.clone()), [] as [Value; 0], "{frame}");
        assert!(played.mapper.is_idle());
    }
}

#[test]
fn completions_answered_together_end_no_turn_of_their_own() {
    let empty = || {
        result(json!({ "num_turns": 0, "result": "", "origin": { "kind": "task-notification" } }))
    };
    let mut played = Played::new(setup());
    assert_eq!(played.json(empty()), [] as [Value; 0]);
    played.json(requesting());
    assert_eq!(played.json(empty()), [] as [Value; 0]);
    played.json(result(json!({ "origin": { "kind": "task-notification" } })));
    assert_eq!(check_turns(&played.log), Ok(1));
}

#[test]
fn a_result_without_a_turn_is_a_turn_of_its_own() {
    let mut played = Played::new(setup());
    played.json(result(json!({})));
    assert_eq!(check_turns(&played.log), Ok(1));
}

#[test]
fn a_second_turn_waits_for_the_first() {
    let mut played = started();
    assert!(played.mapper.begin_turn("u2").is_err());
    let mut played = Played::new(setup());
    played.json(requesting());
    assert!(
        played.mapper.begin_turn("u2").is_err(),
        "the CLI's own turn"
    );
}

// ----------------------------------------------------------------- steers

#[test]
fn a_steer_needs_a_running_turn() {
    let mut played = Played::new(setup());
    assert!(played.mapper.add_steer("u", "s").is_err());
}

#[test]
fn a_steer_nobody_read_is_held_until_a_turn_takes_it() {
    let mut played = started();
    for (uuid, item) in [
        ("a", "turn/steer-a"),
        ("b", "turn/steer-b"),
        ("c", "turn/steer-c"),
    ] {
        played.mapper.add_steer(uuid, item).unwrap();
    }
    played.json(json!({ "type": "user", "isReplay": true, "uuid": "a", "message": {} }));
    played.json(result(json!({ "user_message_uuids": ["u1", "a"] })));
    assert_eq!(played.ends()[0].2, ["turn/steer-b", "turn/steer-c"]);

    let mut next = requesting();
    next["user_message_uuids"] = json!(["b", "c"]);
    assert_eq!(
        played.json(next),
        [json!({ "kind": "turnStarted", "prompt": null,
            "steerIds": ["turn/steer-b", "turn/steer-c"] })]
    );
    // Its replay says nothing new.
    let replay = json!({ "type": "user", "isReplay": true, "uuid": "b", "message": {} });
    assert_eq!(played.json(replay), [] as [Value; 0]);
    played.json(result(json!({ "user_message_uuids": ["b", "c"] })));
    assert_eq!(played.ends()[1].2, [] as [String; 0]);
}

#[test]
fn a_steer_named_only_by_the_result_was_read() {
    let mut played = started();
    played.mapper.add_steer("a", "s").unwrap();
    let events = played.json(result(json!({ "user_message_uuids": ["u1", "a"] })));
    assert_eq!(events[0], json!({ "kind": "steerRead", "itemId": "s" }));
    assert_eq!(played.ends()[0].2, [] as [String; 0]);
}

/// A finished background task starts a turn of its own while the steer still waits.
#[test]
fn a_wake_up_takes_no_held_steer() {
    let mut played = started();
    played.mapper.add_steer("a", "s").unwrap();
    played.json(result(json!({ "user_message_uuids": ["u1"] })));
    played.json(
        json!({ "type": "system", "subtype": "task_notification", "task_id": "t",
        "status": "completed", "summary": "The build finished" }),
    );
    assert_eq!(
        played.json(requesting()),
        [json!({ "kind": "turnStarted", "prompt": "The build finished", "steerIds": [] })]
    );
    let replay = json!({ "type": "user", "isReplay": true, "uuid": "a", "message": {} });
    assert_eq!(
        played.json(replay),
        [json!({ "kind": "steerRead", "itemId": "s" })]
    );
}

/// Only a turn that names its messages takes them, whether or not a task just finished.
#[test]
fn a_turn_that_names_no_message_takes_no_steer() {
    let mut played = started();
    played.mapper.add_steer("a", "s").unwrap();
    played.json(result(json!({ "user_message_uuids": ["u1"] })));
    assert_eq!(
        played.json(requesting()),
        [json!({ "kind": "turnStarted", "prompt": null, "steerIds": [] })]
    );
}

fn finished_task(tool: &str, summary: &str) -> Value {
    json!({ "type": "system", "subtype": "task_notification", "task_id": "k", "tool_use_id": tool,
        "status": "completed", "summary": summary })
}

fn background(tool: &str, task: &str) -> Value {
    json!({ "type": "system", "subtype": "task_started", "task_id": task, "tool_use_id": tool,
        "is_backgrounded": true })
}

/// A background task can finish while our turn still runs; what it said belongs to the turn
/// that answers it.
#[test]
fn a_finished_task_is_the_prompt_of_the_turn_that_answers_it() {
    let prompt = |between: &[Value]| {
        let mut played = started();
        played.json(assistant("m", tool("agent", "Agent", json!({}))));
        played.json(background("agent", "k"));
        played.json(finished_task("agent", "The build finished"));
        for frame in between {
            played.json(frame.clone());
        }
        let events = played.json(requesting());
        assert_eq!(events[0]["kind"], "turnStarted", "{events:?}");
        events[0]["prompt"].clone()
    };
    let ours = result(json!({ "user_message_uuids": ["u1"] }));
    assert_eq!(prompt(std::slice::from_ref(&ours)), "The build finished");
    // The running turn read it already, so a later one says something else.
    let replay = json!({ "type": "user", "isReplay": true, "uuid": "x",
        "origin": { "kind": "task-notification" }, "message": { "content": "x" } });
    assert_eq!(prompt(&[replay, ours.clone()]), Value::Null);
    let both = json!({ "user_message_uuids": ["u1"], "origin": { "kind": "task-notification" } });
    assert_eq!(prompt(&[result(both)]), Value::Null);
}

#[test]
fn a_task_claude_waited_for_prompts_no_later_turn() {
    let mut played = started();
    played.json(assistant("m", tool("agent", "Agent", json!({}))));
    played.json(finished_task("agent", "alpha"));
    played.json(result(json!({ "user_message_uuids": ["u1"] })));
    assert_eq!(played.json(requesting())[0]["prompt"], Value::Null);
}

// ----------------------------------------------------------------- hooks of the user's own

fn life(uuid: &str, state: &str) -> Value {
    json!({ "type": "command_lifecycle", "command_uuid": uuid, "state": state })
}

fn hook_says() -> Value {
    json!({ "type": "system", "subtype": "informational", "level": "warning",
        "content": "Not this one", "prevent_continuation": true })
}

fn replayed(uuid: &str) -> Value {
    json!({ "type": "user", "isReplay": true, "uuid": uuid, "message": {} })
}

/// The result of a message that never reached the model.
fn zero(uuids: &[&str]) -> Value {
    result(
        json!({ "num_turns": 0, "terminal_reason": null, "result": "Not this one",
            "user_message_uuids": uuids }),
    )
}

fn answers(uuids: &[&str]) -> Value {
    result(json!({ "user_message_uuids": uuids }))
}

fn asking(uuids: &[&str]) -> Value {
    let mut asking = requesting();
    asking["user_message_uuids"] = json!(uuids);
    asking
}

/// A stop the CLI had no answer for.
fn aborted(uuids: &[&str]) -> Value {
    result(
        json!({ "num_turns": 0, "is_error": true, "terminal_reason": "aborted_streaming",
            "result": "", "user_message_uuids": uuids }),
    )
}

fn sends(uuid: &str) -> Value {
    json!({ "do": "steer", "uuid": uuid, "item": uuid })
}

fn stops() -> Value {
    json!({ "do": "interrupt", "ids": ["i"] })
}

/// What a run of our message `u1` leads to, without the notes: who read what, and every end.
fn led_to(name: &str, frames: &[Value]) -> Vec<String> {
    let mut played = started();
    for frame in frames {
        match frame.get("do") {
            Some(_) => played.act(frame),
            None => _ = played.json(frame.clone()),
        }
    }
    let turns = check_turns(&played.log).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert_eq!(turns, played.ends().len(), "{name}");
    let events = played.events().into_iter().filter_map(|event| match event {
        DriverEvent::TurnStarted { steer_ids, .. } => Some(format!("cli turn {steer_ids:?}")),
        DriverEvent::SteerRead { item_id } => Some(format!("read {item_id}")),
        DriverEvent::SteerRefused { item_id } => Some(format!("refused {item_id}")),
        DriverEvent::Withheld { why } => Some(format!("withheld {why:?}")),
        DriverEvent::NotWithheld => Some("not withheld".into()),
        DriverEvent::TurnDone {
            outcome,
            error,
            held_steers,
            unread,
            ..
        } => {
            let unread = if unread { " unread" } else { "" };
            Some(format!("{outcome:?}{unread} {error:?} {held_steers:?}"))
        }
        _ => None,
    });
    let mut events: Vec<String> = events.collect();
    // One that is known early is said again right before the turn's end.
    events.dedup_by(|event, before| event == before && event.starts_with("withheld"));
    events
}

const HELD_BACK: &[&str] = &["withheld Hook", "Failed unread Some(\"Not this one\") []"];

/// The orders are those of Claude Code 2.1.296 and 2.1.354.
#[test]
fn a_message_a_hook_stops_is_marked_and_a_steer_comes_back() {
    let own = || vec![life("u1", "started"), asking(&["u1"]), replayed("u1")];
    let failed = r#"Failed Some("Not this one") []"#;
    let rows: Vec<(&str, Vec<Value>, Vec<&str>)> = vec![
        (
            "blocked",
            vec![
                life("u1", "started"),
                hook_says(),
                zero(&["u1"]),
                life("u1", "completed"),
            ],
            HELD_BACK.to_vec(),
        ),
        (
            "stopped, and kept by Claude",
            vec![
                life("u1", "started"),
                hook_says(),
                replayed("u1"),
                zero(&["u1"]),
                life("u1", "completed"),
            ],
            HELD_BACK.to_vec(),
        ),
        (
            "a steer between two steps",
            [
                own(),
                vec![
                    sends("s"),
                    life("s", "queued"),
                    life("s", "started"),
                    life("s", "completed"),
                    hook_says(),
                    asking(&["u1"]),
                    result(json!({ "num_turns": 2, "user_message_uuids": ["u1"] })),
                ],
            ]
            .concat(),
            vec!["refused s", "Done None []"],
        ),
        (
            "two steers beside one that is fine",
            [
                own(),
                vec![
                    sends("fine"),
                    sends("b1"),
                    sends("b2"),
                    life("b1", "started"),
                    life("b1", "completed"),
                    life("b2", "started"),
                    life("b2", "completed"),
                    hook_says(),
                    hook_says(),
                    replayed("fine"),
                    life("fine", "started"),
                    asking(&["u1", "fine"]),
                    life("fine", "completed"),
                    result(json!({ "num_turns": 2, "user_message_uuids": ["u1", "fine"] })),
                ],
            ]
            .concat(),
            vec!["refused b1", "refused b2", "read fine", "Done None []"],
        ),
        (
            "one frame is about the steer that was done first",
            [
                own(),
                vec![
                    sends("b2"),
                    sends("b1"),
                    life("b1", "completed"),
                    life("b2", "completed"),
                    hook_says(),
                    answers(&["u1"]),
                ],
            ]
            .concat(),
            vec!["refused b1", r#"Done None ["b2"]"#],
        ),
        (
            "a steer during the last words",
            [
                own(),
                vec![
                    sends("s"),
                    life("s", "queued"),
                    answers(&["u1"]),
                    life("u1", "completed"),
                    life("s", "started"),
                    hook_says(),
                    zero(&["s"]),
                    life("s", "completed"),
                ],
            ]
            .concat(),
            vec![r#"Done None ["s"]"#, "cli turn []", "refused s", failed],
        ),
        (
            "the same one, kept by Claude",
            [
                own(),
                vec![
                    sends("s"),
                    answers(&["u1"]),
                    life("s", "started"),
                    hook_says(),
                    replayed("s"),
                    zero(&["s"]),
                ],
            ]
            .concat(),
            vec![r#"Done None ["s"]"#, "cli turn []", "refused s", failed],
        ),
        (
            "two that waited together",
            [
                own(),
                vec![
                    sends("a"),
                    sends("b"),
                    answers(&["u1"]),
                    replayed("a"),
                    life("a", "started"),
                    life("b", "started"),
                    hook_says(),
                    zero(&["a", "b"]),
                    life("a", "completed"),
                    life("b", "completed"),
                ],
            ]
            .concat(),
            vec![
                r#"Done None ["a", "b"]"#,
                "cli turn []",
                "refused a",
                "refused b",
                failed,
            ],
        ),
        (
            "the same two, kept by Claude",
            [
                own(),
                vec![
                    sends("a"),
                    sends("b"),
                    answers(&["u1"]),
                    replayed("a"),
                    life("a", "started"),
                    life("b", "started"),
                    hook_says(),
                    replayed("b"),
                    zero(&["a", "b"]),
                ],
            ]
            .concat(),
            vec![
                r#"Done None ["a", "b"]"#,
                "cli turn []",
                "refused a",
                "refused b",
                failed,
            ],
        ),
        (
            "ours, while another one waits",
            vec![
                life("u1", "started"),
                sends("s"),
                life("s", "queued"),
                hook_says(),
                zero(&["u1"]),
                life("u1", "completed"),
                life("s", "started"),
                asking(&["s"]),
                replayed("s"),
                answers(&["s"]),
                life("s", "completed"),
            ],
            vec![
                "withheld Hook",
                r#"Failed unread Some("Not this one") ["s"]"#,
                r#"cli turn ["s"]"#,
                "Done None []",
            ],
        ),
        (
            "a Stop right behind the hook's answer",
            vec![
                life("u1", "started"),
                hook_says(),
                stops(),
                aborted(&["u1"]),
            ],
            vec!["withheld Hook", "Stopped unread None []"],
        ),
        (
            "an abort nobody asked for behind the hook's answer",
            vec![life("u1", "started"), hook_says(), aborted(&["u1"])],
            vec![
                "withheld Hook",
                r#"Failed unread Some("Claude Code ended the turn without saying why.") []"#,
            ],
        ),
        (
            "a Stop while the hook still thinks",
            vec![life("u1", "started"), stops(), aborted(&["u1"])],
            vec!["Stopped None []"],
        ),
        (
            "nothing says that it was a hook",
            vec![zero(&["u1"])],
            vec![r#"Failed unread Some("Not this one") []"#],
        ),
        (
            "one that goes well behind it",
            vec![
                hook_says(),
                zero(&["u1"]),
                json!({ "do": "turn", "uuid": "u2" }),
                asking(&["u2"]),
                answers(&["u2"]),
            ],
            [HELD_BACK, &["Done None []"]].concat(),
        ),
    ];
    for (name, frames, expected) in rows {
        assert_eq!(led_to(name, &frames), expected, "{name}");
    }
}

/// A hook can keep a budget of its own.
#[test]
fn a_hook_that_names_a_limit_is_no_limit() {
    let text = "Operation stopped by hook: Daily limit reached, resets tomorrow";
    for by_hook in [true, false] {
        let mut played = started();
        if by_hook {
            played.json(hook_says());
        }
        let mut end = zero(&["u1"]);
        end["result"] = json!(text);
        let events = played.json(end);
        let has = |key: &str, value: &str| events.iter().any(|event| event[key] == value);
        assert_eq!(has("kind", "withheld"), by_hook);
        assert_eq!(has("code", "limit"), !by_hook, "{events:?}");
        let failed = (Outcome::Failed, Some(text.to_string()), Vec::new());
        assert_eq!(played.ends(), [failed]);
    }
}

/// Orders nobody measured, where the same rules keep a message from being lost or read.
#[test]
fn a_hooks_stop_counts_whatever_runs_around_it() {
    // An abort in a turn of the CLI's own is no failure to start.
    let late = vec![sends("s"), answers(&["u1"]), hook_says(), aborted(&["s"])];
    assert_eq!(
        led_to("late", &late),
        [
            r#"Done None ["s"]"#,
            "cli turn []",
            "refused s",
            "Interrupted None []"
        ]
    );
    // Between two turns the steer waits for the one that names it, done or not.
    let done_before = vec![
        sends("s"),
        life("s", "completed"),
        answers(&["u1"]),
        hook_says(),
        zero(&["s"]),
    ];
    assert_eq!(
        led_to("done before", &done_before),
        [
            r#"Done None ["s"]"#,
            "cli turn []",
            "refused s",
            r#"Failed Some("Not this one") []"#
        ]
    );
    // A turn of the CLI's own ends in front of ours.
    let in_front = vec![
        sends("s"),
        hook_says(),
        replayed("s"),
        zero(&["s"]),
        answers(&["u1"]),
    ];
    assert_eq!(led_to("in front", &in_front), ["refused s", "Done None []"]);
    // One turn for ours and a steer.
    let together = vec![
        sends("s"),
        replayed("u1"),
        hook_says(),
        replayed("s"),
        zero(&["u1", "s"]),
    ];
    let expected = [&["refused s"], HELD_BACK].concat();
    assert_eq!(led_to("together", &together), expected);
}

/// What the hook says of a finished task's notice. Claude Code 2.1.354 says it at the level
/// `notice`, and 2.1.296 at `warning`.
fn hook_says_of_notice(level: &str) -> Value {
    let mut said = hook_says();
    said["level"] = json!(level);
    said
}

/// Our turn up to the end of a background task, with a steer in between.
fn until_a_notice(steer: &str) -> Vec<Value> {
    vec![
        life("u1", "started"),
        asking(&["u1"]),
        replayed("u1"),
        asking(&["u1"]),
        sends(steer),
        finished_task("sleep", "ready"),
    ]
}

/// The notice is blocked, and Claude goes on with the steer `fine`.
fn goes_on_with_fine(level: &str) -> Vec<Value> {
    let goes_on = vec![
        hook_says_of_notice(level),
        replayed("fine"),
        life("fine", "started"),
        asking(&["u1", "fine"]),
    ];
    [until_a_notice("fine"), goes_on].concat()
}

/// In the orders of Claude Code 2.1.296 and 2.1.354.
#[test]
fn a_hook_that_stops_a_tasks_notice_touches_no_message() {
    let later = || {
        vec![
            sends("later"),
            finished_task("sleep", "ready"),
            life("later", "started"),
            life("later", "completed"),
            hook_says(),
        ]
    };
    let ends = |uuids: &[&str]| result(json!({ "num_turns": 4, "user_message_uuids": uuids }));
    for level in ["notice", "warning"] {
        let last = vec![
            asking(&["u1", "fine"]),
            life("fine", "completed"),
            ends(&["u1", "fine"]),
            life("u1", "completed"),
        ];
        let beside_fine = [goes_on_with_fine(level), later(), last].concat();
        let expected = ["read fine", "refused later", "Done None []"];
        assert_eq!(led_to(level, &beside_fine), expected, "{level}");

        let both = vec![
            life("s", "started"),
            life("s", "completed"),
            hook_says(),
            hook_says_of_notice(level),
            asking(&["u1"]),
        ];
        let last = vec![asking(&["u1"]), ends(&["u1"]), life("u1", "completed")];
        let beside_blocked = [until_a_notice("s"), both, later(), last].concat();
        let expected = ["refused s", "refused later", "Done None []"];
        assert_eq!(led_to(level, &beside_blocked), expected, "{level}");
    }
}

/// Orders nobody measured: a Stop comes before anything else says that a steer was read.
#[test]
fn a_steer_read_after_a_blocked_notice_stays_read_after_a_stop() {
    let stopped = || {
        let result = result(json!({ "num_turns": 2, "is_error": true, "result": "",
            "terminal_reason": "aborted_streaming", "user_message_uuids": ["u1"] }));
        vec![stops(), result]
    };
    for level in ["notice", "warning"] {
        let named = [goes_on_with_fine(level), stopped()].concat();
        let expected = ["read fine", "Stopped None []"];
        assert_eq!(led_to(level, &named), expected, "{level}");
    }
}

/// The same for one that is only replayed, after a request that didn't name it.
#[test]
fn a_replay_counts_again_once_claude_goes_on_after_a_blocked_notice() {
    let mut frames = until_a_notice("s");
    frames.extend([
        hook_says_of_notice("notice"),
        asking(&["u1"]),
        replayed("s"),
        answers(&["u1"]),
    ]);
    assert_eq!(led_to("a replay", &frames), ["read s", "Done None []"]);
}

/// In the order of Claude Code 2.1.296 and 2.1.354.
#[test]
fn a_blocked_notice_between_two_turns_starts_none() {
    for level in ["notice", "warning"] {
        let mut played = started();
        played.json(answers(&["u1"]));
        played.json(finished_task("sleep", "ready"));
        let blocked = result(json!({ "num_turns": 0, "terminal_reason": null,
            "result": "Not this one",
            "origin": { "kind": "task-notification", "producer": "session-task" } }));
        for frame in [hook_says_of_notice(level), blocked] {
            let events = played.json(frame);
            let is_note = |event: &Value| event["kind"] == "note";
            assert!(events.iter().all(is_note), "{level}: {events:?}");
        }
        played.act(&json!({ "do": "turn", "uuid": "u2" }));
        for frame in [life("u2", "started"), asking(&["u2"]), replayed("u2")] {
            assert_eq!(played.json(frame), [] as [Value; 0], "{level}");
        }
        let events = played.json(answers(&["u2"]));
        assert_eq!(events.len(), 1, "{level}: {events:?}");
        assert_eq!(events[0]["outcome"], "done", "{level}");
        assert_eq!(events[0]["unread"], Value::Null, "{level}");
    }
}

/// What a hook said of one message says nothing of the next.
#[test]
fn a_hooks_stop_is_forgotten_with_what_it_was_about() {
    let unread = r#"Failed unread Some("Not this one") []"#;
    let done = "Done None []";
    let next = || json!({ "do": "turn", "uuid": "u2" });
    let between = vec![answers(&["u1"]), hook_says(), next(), zero(&["u2"])];
    assert_eq!(led_to("between two turns", &between), [done, unread]);

    let read = [
        r#"Done None ["s"]"#,
        r#"cli turn ["s"]"#,
        r#"Failed Some("Not this one") []"#,
    ];
    let empty = result(json!({ "num_turns": 0 }));
    let nothing = vec![
        sends("s"),
        answers(&["u1"]),
        hook_says(),
        empty,
        zero(&["s"]),
    ];
    assert_eq!(led_to("a result about nothing", &nothing), read);
    let error = vec![answers(&["u1"]), hook_says(), aborted(&[])];
    assert_eq!(led_to("an error about nothing", &error), [done]);

    // The last words of a turn that nobody is shown.
    let last_words = result(json!({ "origin": { "kind": "task-notification" } }));
    let mut played = started();
    played.mapper.add_steer("s", "s").unwrap();
    interrupts(&mut played);
    played.json(cancelled(&["u1"]));
    for frame in [hook_says(), last_words] {
        played.json(frame);
    }
    let events = played.json(zero(&["s"]));
    assert_eq!(events[0]["steerIds"], json!(["s"]), "{events:?}");
}

/// The level only decides whether the user is shown the words.
#[test]
fn a_hooks_stop_counts_at_every_level() {
    for level in [json!("info"), json!("notice"), Value::Null] {
        let mut said = hook_says();
        said["level"] = level.clone();
        assert_eq!(started().json(said.clone()), [] as [Value; 0], "{level}");
        assert_eq!(led_to("a level", &[said, zero(&["u1"])]), HELD_BACK);
    }
}

// ----------------------------------------------------------------- stopping

fn interrupts(played: &mut Played) -> Vec<Value> {
    let mut id = 0;
    played.mapper.interrupt(|| {
        id += 1;
        format!("i{id}")
    })
}

/// The very first message can be stopped before the CLI has listed what it can do.
#[test]
fn stop_always_empties_the_queue() {
    let mut first = Played::new(setup());
    first.act(&json!({ "do": "turn", "uuid": "u1" }));
    for mut played in [started(), first] {
        assert_eq!(
            interrupts(&mut played),
            [json!({ "type": "control_request", "request_id": "i1",
                "request": { "subtype": "interrupt", "cancel_queued": true } })]
        );
    }
}

#[test]
fn stop_does_nothing_while_nothing_runs() {
    let mut played = Played::new(setup());
    played.json(init());
    assert_eq!(interrupts(&mut played), [] as [Value; 0]);
}

/// The CLI ends a background subagent on an interrupt, and a background command only when
/// told to stop it.
#[test]
fn stop_reaches_background_work_between_turns() {
    let written = Played::of(BACKGROUND_WORK).written;
    let requests: Vec<_> = written
        .iter()
        .filter(|message| message["type"] == "control_request")
        .map(|message| message["request"].clone())
        .collect();
    assert_eq!(
        requests,
        [
            json!({ "subtype": "interrupt", "cancel_queued": true }),
            json!({ "subtype": "stop_task", "task_id": "task_2" }),
        ]
    );
    let requests = Played::of(SUBAGENTS).written;
    assert_eq!(
        requests.len(),
        1,
        "a subagent takes no stop_task: {requests:?}"
    );
}

fn cancelled(uuids: &[&str]) -> Value {
    json!({ "type": "control_response", "response": { "subtype": "success",
        "request_id": "i1", "response": { "still_queued": [], "cancelled": uuids } } })
}

/// The CLI prints no result for a message it never took, so the receipt is the turn's end.
#[test]
fn a_message_the_interrupt_took_back_ends_stopped_at_once() {
    let mut played = started();
    played.mapper.add_steer("a", "s").unwrap();
    played.json(ask("Bash", json!({ "command": "x" }), json!({})));
    interrupts(&mut played);
    let events = played.json(cancelled(&["u1", "a"]));
    assert_eq!(
        events,
        [
            json!({ "kind": "requestGone", "requestId": "r" }),
            json!({ "kind": "turnDone", "outcome": "stopped", "error": null, "usage": null,
                "costUsd": null, "heldSteers": [], "unread": true })
        ]
    );
    assert!(played.mapper.is_idle() && played.mapper.was_cancelled("u1"));
    assert!(!played.mapper.was_cancelled("a"));
    played.act(&json!({ "do": "turn", "uuid": "u2" }));
    played.json(result(json!({ "user_message_uuids": ["u2"] })));
    assert_eq!(played.ends().len(), 2);
    assert_eq!(played.ends()[1].0, Outcome::Done);
}

/// The interrupt can hit a wake-up while our own message still waits behind it. What the
/// wake-up says after that is no turn of its own.
#[test]
fn a_wake_up_the_stop_ended_says_nothing_more() {
    let mut played = started();
    interrupts(&mut played);
    played.json(cancelled(&["u1"]));
    let last_words = result(
        json!({ "origin": { "kind": "task-notification" }, "is_error": true,
        "terminal_reason": "aborted_streaming" }),
    );
    for frame in [
        assistant("m", json!({ "type": "text", "text": "I was" })),
        json!({ "type": "stream_event", "event": { "type": "message_stop" } }),
        last_words,
    ] {
        assert_eq!(played.json(frame), [] as [Value; 0]);
    }
    assert_eq!(played.ends(), [(Outcome::Stopped, None, Vec::new())]);
    // The next one is heard again.
    played.json(requesting());
    played.json(result(json!({})));
    assert_eq!(check_turns(&played.log), Ok(2));
}

#[test]
fn a_stopped_command_stays_stopped() {
    let played = Played::of(STOP_COMMAND);
    let Item::Tool {
        status,
        exit_code,
        stoppable,
        ..
    } = played.item("tool_1")
    else {
        panic!("not a tool")
    };
    assert_eq!(status, ToolStatus::Stopped);
    assert_eq!((exit_code, stoppable), (Some(137), false));
    assert_eq!(played.ends()[0].0, Outcome::Done, "the turn itself goes on");
}

#[test]
fn a_subagent_the_user_stopped_reads_stopped() {
    let status = |id: &str| match Played::of(SUBAGENTS).item(id) {
        Item::Subagent {
            status, summary, ..
        } => (status, summary),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        status("tool_1"),
        (SubagentStatus::Done, Some("alpha".into()))
    );
    assert_eq!(status("tool_3").0, SubagentStatus::Stopped);
    let child = Played::of(SUBAGENTS).item("tool_4");
    assert_eq!(tool_status(&child), ToolStatus::Stopped);
    assert!(
        matches!(child, Item::Tool { output: None, .. }),
        "words for the model only"
    );
}

#[test]
fn a_subagent_takes_its_open_calls_along() {
    let mut played = started();
    played.json(assistant("m", tool("agent", "Agent", json!({}))));
    let mut child = assistant("m2", bash("child", "c"));
    child["parent_tool_use_id"] = json!("agent");
    played.json(child);
    played.json(
        json!({ "type": "system", "subtype": "task_notification", "task_id": "k",
        "tool_use_id": "agent", "status": "stopped" }),
    );
    assert_eq!(tool_status(&played.item("child")), ToolStatus::Stopped);
}

#[test]
fn an_item_can_be_stopped_only_once_its_task_is_known() {
    let mut played = started();
    played.json(assistant("m1", bash("t1", "sleep 9")));
    assert_eq!(played.mapper.task_of("turn-1/t1"), None);
    played.json(
        json!({ "type": "system", "subtype": "task_started", "task_id": "k", "tool_use_id": "t1",
        "is_backgrounded": false, "task_type": "local_bash" }),
    );
    assert_eq!(played.mapper.task_of("turn-1/t1"), Some("k"));
    assert_eq!(played.mapper.task_of("t1"), Some("k"));
    played.json(tool_result(
        "t1",
        json!("done"),
        json!({ "stdout": "done" }),
    ));
    assert_eq!(played.mapper.task_of("t1"), None);
}

#[test]
fn a_turn_that_ends_takes_only_its_own_work_along() {
    let mut played = started();
    played.json(assistant("m1", bash("front", "a")));
    played.json(assistant("m2", bash("back", "b")));
    played.json(assistant(
        "m3",
        tool("agent", "Agent", json!({ "description": "Look" })),
    ));
    let task = |tool: &str, task: &str| {
        json!({ "type": "system", "subtype": "task_started", "task_id": task, "tool_use_id": tool,
            "is_backgrounded": true })
    };
    played.json(task("back", "k1"));
    played.json(task("agent", "k2"));
    let mut child = assistant("m4", bash("child", "c"));
    child["parent_tool_use_id"] = json!("agent");
    played.json(child);
    played.json(result(json!({ "user_message_uuids": ["u1"] })));
    assert_eq!(tool_status(&played.item("front")), ToolStatus::Stopped);
    assert_eq!(tool_status(&played.item("back")), ToolStatus::Running);
    assert_eq!(tool_status(&played.item("child")), ToolStatus::Running);
}

#[test]
fn a_call_told_again_after_its_end_stays_ended() {
    let call = || {
        json!({ "type": "assistant", "uuid": "a", "message": { "id": "m", "content": [
            { "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "ls" } }] } })
    };
    let ended = json!({ "type": "user", "message": { "content": [
        { "type": "tool_result", "tool_use_id": "t1", "content": "a.txt" }] } });
    let mut played = started();
    played.json(call());
    played.json(ended);
    assert_eq!(played.json(call()), [] as [Value; 0]);
    let end = played.json(result(json!({})));
    assert_eq!(end.last().unwrap()["kind"], "turnDone");
    let again = played.json(call());
    assert!(
        again.iter().all(|event| event["kind"] != "item"),
        "{again:?}"
    );
}

// ----------------------------------------------------------------- outcomes

fn outcome(more: Value) -> (Outcome, Option<String>, Vec<Value>) {
    let mut played = started();
    let events = played.json(result(more));
    let (outcome, error, _) = played.ends().remove(0);
    let notes = events.into_iter().filter(|event| event["kind"] == "note");
    (outcome, error, notes.collect())
}

#[test]
fn results_that_fail_say_why() {
    let diagnostic = "[ede_diagnostic] result_type=user";
    let cases = [
        (
            json!({ "is_error": true, "result": "It broke." }),
            Some("It broke."),
        ),
        (
            json!({ "api_error_status": 529, "result": "Overloaded" }),
            Some("Overloaded"),
        ),
        (
            json!({ "terminal_reason": "api_error", "result": "Hm." }),
            Some("Hm."),
        ),
        // An older version's, which gives no reason.
        (
            json!({ "terminal_reason": null, "result": "API Error: 500" }),
            Some("API Error: 500"),
        ),
        (
            json!({ "is_error": true, "result": null, "errors": [diagnostic, "No space left"] }),
            Some("No space left"),
        ),
        (
            json!({ "is_error": true, "result": null, "errors": [diagnostic] }),
            Some("Claude Code ended the turn without saying why."),
        ),
        // A hook of the user's own blocked the message.
        (
            json!({ "num_turns": 0, "terminal_reason": null, "result": "Blocked by a hook",
                "user_message_uuids": ["u1"] }),
            Some("Blocked by a hook"),
        ),
    ];
    for (more, error) in cases {
        let (outcome, text, notes) = outcome(more.clone());
        assert_eq!(
            (outcome, text.as_deref()),
            (Outcome::Failed, error),
            "{more}"
        );
        assert_eq!(notes, [] as [Value; 0], "{more}");
    }
}

#[test]
fn an_abort_counts_as_a_stop_only_after_one() {
    let aborted =
        || json!({ "is_error": true, "terminal_reason": "aborted_tools", "result": null });
    assert_eq!(outcome(aborted()).0, Outcome::Interrupted);
    let mut played = started();
    interrupts(&mut played);
    played.json(result(aborted()));
    assert_eq!(played.ends()[0].0, Outcome::Stopped);
    // It finished before the interrupt reached it.
    let mut played = started();
    interrupts(&mut played);
    played.json(result(json!({})));
    assert_eq!(played.ends()[0].0, Outcome::Done);
}

#[test]
fn a_usage_limit_is_named_once_before_the_end() {
    let long = format!(
        "The limit reached state resets the cache. {}",
        "More. ".repeat(80)
    );
    for (more, limited) in [
        (json!({ "api_error_status": 429, "is_error": true }), true),
        (json!({ "terminal_reason": "blocking_limit" }), true),
        (
            json!({ "terminal_reason": null,
                "result": "Claude AI usage limit reached|1753980000" }),
            true,
        ),
        (
            json!({ "terminal_reason": null, "result": "5-hour limit reached ∙ resets 3am" }),
            true,
        ),
        (json!({ "api_error_status": 500, "is_error": true }), false),
        (json!({ "terminal_reason": null, "result": long }), false),
        (
            json!({ "terminal_reason": null, "result": "A limit reached.\n\nIt resets later." }),
            false,
        ),
        // It says itself that it went well.
        (
            json!({ "result": "Rate limit reached. The counter resets at midnight." }),
            false,
        ),
    ] {
        let (_, _, notes) = outcome(more.clone());
        let expected = match limited {
            true => vec![json!({ "kind": "note", "code": "limit",
                "text": "Claude's usage limit was reached." })],
            false => Vec::new(),
        };
        assert_eq!(notes, expected, "{more}");
    }
    for more in [
        json!({ "terminal_reason": null, "result": long }),
        json!({ "result": "Rate limit reached. The counter resets at midnight." }),
        json!({ "result": "API Error: 500 is what the page shows." }),
    ] {
        assert_eq!(outcome(more.clone()).0, Outcome::Done, "{more}");
    }

    let mut played = started();
    played.json(json!({ "type": "assistant", "error": "rate_limit", "uuid": "x",
        "message": { "id": "m", "model": "<synthetic>", "content": [{ "type": "text", "text": "Out." }] } }));
    played.json(
        json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "rejected",
        "resetsAt": 1_798_254_000, "rateLimitType": "five_hour" } }),
    );
    let events = played.json(result(json!({ "result": "Out." })));
    let last: Vec<_> = events
        .iter()
        .rev()
        .take(2)
        .map(|e| e["kind"].clone())
        .collect();
    assert_eq!(
        last,
        ["turnDone", "note"],
        "the note stands right before the end"
    );
    let note = events[events.len() - 2]["text"].as_str().unwrap();
    assert!(
        note.starts_with("Claude's usage limit was reached. It resets "),
        "{note}"
    );
}

#[test]
fn a_reset_names_its_day_only_when_it_is_another_one() {
    let at = |text: &str| chrono::DateTime::parse_from_rfc3339(text).unwrap();
    let now = at("2026-12-22T09:00:00-05:00");
    assert_eq!(
        reset_words_at(at("2026-12-22T14:30:00-05:00"), now),
        "at 14:30"
    );
    assert_eq!(
        reset_words_at(at("2026-12-24T03:00:00-05:00"), now),
        "on Dec 24 at 03:00"
    );
}

#[test]
fn a_signed_out_cli_says_how_to_sign_in() {
    let mut played = started();
    let words = "Invalid API key · Please run /login";
    let events = played.json(json!({ "type": "assistant", "error": "authentication_failed", "uuid": "x",
        "message": { "id": "m", "model": "<synthetic>", "content": [{ "type": "text", "text": words }] } }));
    assert_eq!(events, [] as [Value; 0], "the result says it");
    played.json(result(json!({ "is_error": true, "result": words })));
    let error = "Claude Code isn't signed in. Run `claude` in a terminal and sign in.";
    assert_eq!(played.ends()[0].1.as_deref(), Some(error));
}

/// The CLI's own words for an error reach the turn even when no flag marks it.
#[test]
fn a_result_that_repeats_a_synthetic_message_failed() {
    let words = "There's an issue with the selected model.";
    assert_eq!(outcome(json!({ "result": words })).0, Outcome::Done);
    let mut played = started();
    played.json(
        json!({ "type": "assistant", "message": { "id": "m", "model": "<synthetic>",
        "content": [{ "type": "text", "text": words }] } }),
    );
    played.json(result(json!({ "result": words })));
    assert_eq!(played.ends()[0].0, Outcome::Failed);
}

// ----------------------------------------------------------------- cost, context and limits

fn cost(played: &mut Played, line: &str) -> Option<f64> {
    played
        .line(line)
        .events
        .iter()
        .find_map(|event| match event {
            DriverEvent::TurnDone { cost_usd, .. } => *cost_usd,
            _ => None,
        })
}

#[test]
fn a_resumed_conversation_reports_its_own_turn_only() {
    let resumed = || Setup {
        native_id: Some("s".into()),
        replaces: true,
        resumed: true,
        ..setup()
    };
    for (fixture, own) in [(RESUMED_COST, 0.0425775), (FORKED_COST, 0.07601275)] {
        let mut played = Played::new(resumed());
        let line = fixture.trim();
        assert_eq!(cost(&mut played, line), Some(own));

        // Without the per-result figure there is nothing to tell the older turns apart by.
        let mut older: Value = serde_json::from_str(line).unwrap();
        older
            .as_object_mut()
            .unwrap()
            .remove("model_usage_since_last_result");
        let mut played = Played::new(resumed());
        assert_eq!(cost(&mut played, &older.to_string()), None);
        let total = older["total_cost_usd"].as_f64().unwrap();
        older["total_cost_usd"] = json!(total + 0.5);
        assert_eq!(cost(&mut played, &older.to_string()), Some(0.5));
        let mut fresh = Played::new(setup());
        assert_eq!(cost(&mut fresh, line), Some(own));
    }
}

fn meters(events: &[Value]) -> Vec<Value> {
    let meters = events.iter().filter(|event| event["kind"] == "meter");
    meters.cloned().collect()
}

#[test]
fn context_shows_once_the_window_is_known_and_when_it_moves() {
    let mut played = started();
    let used = |output: u64| {
        json!({ "type": "stream_event", "event": { "type": "message_delta", "delta": {},
            "usage": { "input_tokens": 1, "cache_read_input_tokens": 10,
                "cache_creation_input_tokens": 100, "output_tokens": output } } })
    };
    assert_eq!(meters(&played.json(used(1000))), [] as [Value; 0]);
    let more = json!({ "modelUsage": {
        "alias": { "contextWindow": 5000, "canonicalModel": "claude-haiku-5-5" },
        "claude-other": { "contextWindow": 7 } } });
    let context = |used: u64| json!({ "kind": "meter", "context": { "used": used, "window": 5000 }, "limits": null, "costUsd": null });
    assert_eq!(meters(&played.json(result(more.clone()))), [context(1111)]);
    played.act(&json!({ "do": "turn", "uuid": "u2" }));
    assert_eq!(
        meters(&played.json(used(1000))),
        [] as [Value; 0],
        "it didn't move"
    );
    assert_eq!(meters(&played.json(used(1001))), [context(1112)]);
}

const HAIKU: &str = "claude-haiku-5-5";

fn begins_by(model: &str) -> Value {
    json!({ "type": "stream_event", "event": { "type": "message_start",
        "message": { "id": "s", "model": model } } })
}

fn uses(tokens: u64) -> Value {
    json!({ "type": "stream_event", "event": { "type": "message_delta", "delta": {},
        "usage": { "input_tokens": 0, "cache_read_input_tokens": tokens,
            "cache_creation_input_tokens": 0, "output_tokens": 0 } } })
}

/// The turn's end, which says that both models take a million.
fn ends_with_windows() -> Value {
    let million = json!({ "contextWindow": 1_000_000 });
    result(json!({ "modelUsage": { HAIKU: million, UNLISTED: million } }))
}

/// As Claude Code 2.1.354 answers, cut to what says something about the size.
fn size_answer(id: &str, size: Value) -> Value {
    size_answer_of(HAIKU, id, size)
}

fn size_refused(id: &str) -> Value {
    json!({ "type": "control_response", "response": { "subtype": "error", "request_id": id,
        "error": "Unsupported control request subtype" } })
}

fn size_request() -> Value {
    json!({ "subtype": "get_context_usage", "detail": "summary" })
}

fn size_answer_of(model: &str, id: &str, size: Value) -> Value {
    json!({ "type": "control_response", "response": { "subtype": "success", "request_id": id,
        "response": { "totalTokens": 49690, "maxTokens": size, "percentage": 12, "model": model,
            "autocompactSource": "settings", "autoCompactThreshold": 367_000,
            "isAutoCompactEnabled": true } } })
}

/// Each new figure that these frames bring to the meter: how much is used, and of what.
fn shown(played: &mut Played, frames: &[Value]) -> Vec<(u64, u64)> {
    let events = frames.iter().flat_map(|frame| played.json(frame.clone()));
    let meters = meters(&events.collect::<Vec<_>>());
    let of = |meter: &Value, key: &str| meter["context"][key].as_u64().unwrap();
    let both = meters
        .iter()
        .map(|meter| (of(meter, "used"), of(meter, "window")));
    both.collect()
}

/// A first turn with Haiku whose question about the size is out.
fn asked_for_size() -> Played {
    let mut played = started();
    assert_eq!(shown(&mut played, &[requesting(), begins_by(HAIKU)]), []);
    assert_eq!(played.sizes_asked, ["gd-size-1"]);
    played
}

fn next_turn(played: &mut Played) {
    played.act(&json!({ "do": "turn", "uuid": "next" }));
}

#[test]
fn a_size_below_what_the_model_takes_is_what_counts() {
    let mut played = asked_for_size();
    let told = size_answer("gd-size-1", json!(400_000));
    assert_eq!(shown(&mut played, &[told]), [], "nothing is used yet");
    assert_eq!(shown(&mut played, &[uses(367_000)]), [(367_000, 400_000)]);
    assert_eq!(shown(&mut played, &[ends_with_windows()]), []);
    next_turn(&mut played);
    let again = [requesting(), begins_by(HAIKU), uses(20_000)];
    assert_eq!(shown(&mut played, &again), [(20_000, 400_000)]);
    assert_eq!(played.sizes_asked.len(), 1);
}

#[test]
fn where_claude_names_no_size_what_the_model_takes_counts() {
    let mut none = vec![size_refused("gd-size-1")];
    let odd = [
        json!(null),
        json!(0),
        json!(-1),
        json!("400000"),
        json!(4.5),
    ];
    none.extend(odd.map(|size| size_answer("gd-size-1", size)));
    none.push(
        json!({ "type": "control_response", "response": { "subtype": "success",
        "request_id": "gd-size-1" } }),
    );
    for answer in none {
        let mut played = asked_for_size();
        assert_eq!(shown(&mut played, &[answer.clone(), uses(5)]), []);
        let end = shown(&mut played, &[ends_with_windows()]);
        assert_eq!(end, [(5, 1_000_000)], "{answer}");
        next_turn(&mut played);
        let next = shown(&mut played, &[requesting(), begins_by(HAIKU), uses(6)]);
        assert_eq!(next, [(6, 1_000_000)], "{answer}");
        assert_eq!(played.sizes_asked.len(), 1, "{answer}: asked once a model");
        played.json(begins_by(UNLISTED));
        assert_eq!(played.sizes_asked.len(), 2, "{answer}");
    }
}

#[test]
fn a_size_that_comes_late_still_counts() {
    let mut played = asked_for_size();
    assert_eq!(shown(&mut played, &[uses(5)]), []);
    assert_eq!(shown(&mut played, &[ends_with_windows()]), [(5, 1_000_000)]);
    // It may never come, so the next turn doesn't wait for it again.
    next_turn(&mut played);
    let next = shown(&mut played, &[requesting(), begins_by(HAIKU), uses(6)]);
    assert_eq!(next, [(6, 1_000_000)]);
    played.json(ends_with_windows());
    let told = size_answer("gd-size-1", json!(400_000));
    assert_eq!(shown(&mut played, &[told]), [(6, 400_000)]);
    assert_eq!(played.sizes_asked.len(), 1);
}

#[test]
fn no_size_outlives_its_model() {
    let session = || json!({ "scope": "session", "original_model": HAIKU });
    let took = || model_answer("m1", "success");
    // Claude can say that it switched ahead of the other model's first answer or behind it, and
    // one model can have two sizes, which its messages don't tell apart.
    let switches = [
        ("ours", UNLISTED, vec![took(), begins_by(UNLISTED)]),
        (
            "ours to another size of it",
            HAIKU,
            vec![took(), begins_by(HAIKU)],
        ),
        (
            "its own",
            UNLISTED,
            vec![goes_to(UNLISTED, session()), begins_by(UNLISTED)],
        ),
        // As 2.1.354 did it against a server that declined.
        (
            "its own, ahead of the refused reply's figures",
            UNLISTED,
            vec![
                begins_by(HAIKU),
                goes_to(UNLISTED, session()),
                uses(9),
                begins_by(UNLISTED),
            ],
        ),
        (
            "its own, told late",
            UNLISTED,
            vec![begins_by(UNLISTED), goes_to(UNLISTED, session())],
        ),
        ("its own, never told", UNLISTED, vec![begins_by(UNLISTED)]),
        (
            "its own, never told, in one piece",
            UNLISTED,
            vec![by("a", UNLISTED)],
        ),
        (
            "its own and back",
            HAIKU,
            vec![
                goes_to(UNLISTED, session()),
                begins_by(UNLISTED),
                begins_by(HAIKU),
            ],
        ),
    ];
    for (name, model, frames) in switches {
        for is_told in [true, false] {
            let mut played = asked_for_size();
            let before = size_answer("gd-size-1", json!(400_000));
            if is_told {
                played.json(before.clone());
            }
            played.json(uses(5));
            played.json(ends_with_windows());
            next_turn(&mut played);
            played.mapper.asks_for_model("m1");
            let mut frames = frames.clone();
            frames.extend([uses(6), before]);
            let meanwhile = shown(&mut played, &frames);
            // Claude Code may be one that tells none, and then all is as if it weren't asked.
            let of_a_million = |frame: &Value| {
                let used = frame.pointer("/event/usage/cache_read_input_tokens")?;
                Some((used.as_u64()?, 1_000_000))
            };
            let untold: Vec<_> = frames.iter().filter_map(of_a_million).collect();
            let expected = if is_told { vec![] } else { untold };
            assert_eq!(meanwhile, expected, "{name}");
            let newest = played.sizes_asked.last().unwrap().clone();
            assert_ne!(newest, "gd-size-1", "{name}");
            let told = size_answer_of(model, &newest, json!(200_000));
            assert_eq!(shown(&mut played, &[told]), [(6, 200_000)], "{name}");
            let asked = played.sizes_asked.len();
            assert_eq!(shown(&mut played, &[uses(7)]), [(7, 200_000)], "{name}");
            assert_eq!(played.sizes_asked.len(), asked, "{name}");
        }
    }
}

/// A question that the new model's reply led to can come too early, and is answered for the model
/// before. Claude's own notice comes after that.
#[test]
fn an_answer_ahead_of_the_notice_counts_no_more() {
    let mut played = asked_for_size();
    played.json(size_answer("gd-size-1", json!(400_000)));
    played.json(begins_by(UNLISTED));
    let early = [size_answer("gd-size-2", json!(400_000)), uses(6)];
    assert_eq!(shown(&mut played, &early), [(6, 400_000)]);
    let session = json!({ "scope": "session", "original_model": HAIKU });
    let notice = [goes_to(UNLISTED, session), uses(7)];
    assert_eq!(shown(&mut played, &notice), []);
    let told = size_answer_of(UNLISTED, "gd-size-3", json!(200_000));
    assert_eq!(shown(&mut played, &[told]), [(7, 200_000)]);
}

/// Where no size is told, a switch changes nothing by itself: the model of the last streamed reply
/// counts, until a turn starts with another.
#[test]
fn a_switch_takes_no_figure_where_no_size_is_told() {
    let session = json!({ "scope": "session", "original_model": HAIKU });
    let takes = |tokens: u64| json!({ "contextWindow": tokens });
    let windows = json!({ HAIKU: takes(1_000_000), UNLISTED: takes(500_000) });
    let took = || model_answer("m1", "success");
    let late = || goes_to(UNLISTED, session.clone());
    for (name, frames, window) in [
        ("picked behind the last reply", vec![took()], 1_000_000),
        (
            "picked ahead of one",
            vec![took(), begins_by(UNLISTED)],
            500_000,
        ),
        ("told behind it", vec![begins_by(UNLISTED), late()], 500_000),
    ] {
        for is_refused in [true, false] {
            let mut played = asked_for_size();
            played.mapper.asks_for_model("m1");
            for frame in &frames {
                played.json(frame.clone());
            }
            if is_refused {
                let newest = played.sizes_asked.last().unwrap().clone();
                played.json(size_refused(&newest));
            }
            let end = [uses(5), result(json!({ "modelUsage": windows }))];
            assert_eq!(shown(&mut played, &end), [(5, window)], "{name}");
            // By then both are known, and a refusal is still no news.
            next_turn(&mut played);
            played.mapper.asks_for_model("m1");
            let other = if window == 500_000 { HAIKU } else { UNLISTED };
            let mut switch = vec![took(), begins_by(other)];
            if is_refused {
                let next = format!("gd-size-{}", played.sizes_asked.len() + 1);
                switch.push(size_refused(&next));
            }
            assert_eq!(shown(&mut played, &switch), [], "{name}");
            let other = 1_500_000 - window;
            assert_eq!(shown(&mut played, &[uses(6)]), [(6, other)], "{name}");
        }
    }
}

/// The new model's first reply is no second switch.
#[test]
fn a_switch_is_asked_about_once() {
    let session = json!({ "scope": "session", "original_model": HAIKU });
    for switch in [model_answer("m1", "success"), goes_to(UNLISTED, session)] {
        let mut played = asked_for_size();
        played.mapper.asks_for_model("m1");
        played.json(switch.clone());
        let told = size_answer_of(UNLISTED, "gd-size-2", json!(200_000));
        let reply = [told, begins_by(UNLISTED), uses(6)];
        assert_eq!(shown(&mut played, &reply), [(6, 200_000)], "{switch}");
        assert_eq!(played.sizes_asked.len(), 2, "{switch}");
    }
}

/// The answer names a model too, which is compared with a first reply ahead of it or behind it.
#[test]
fn a_first_reply_by_another_model_is_a_switch() {
    for is_ahead in [true, false] {
        let first = |named: &str, by: &str| {
            let mut played = started();
            played.json(requesting());
            let mut frames = [
                size_answer_of(named, "gd-size-1", json!(400_000)),
                begins_by(by),
                uses(6),
            ];
            if is_ahead {
                frames.swap(0, 1);
            }
            let shown = shown(&mut played, &frames);
            (played, shown)
        };
        assert_eq!(first(HAIKU, HAIKU).1, [(6, 400_000)], "{is_ahead}");
        let (played, suffixed) = first("claude-haiku-5-5[1m]", HAIKU);
        assert_eq!(suffixed, [(6, 400_000)], "{is_ahead}");
        assert_eq!(played.sizes_asked.len(), 1, "{is_ahead}");
        let (mut played, held) = first(HAIKU, UNLISTED);
        assert_eq!(held, [], "{is_ahead}");
        let told = size_answer_of(UNLISTED, "gd-size-2", json!(200_000));
        assert_eq!(shown(&mut played, &[told]), [(6, 200_000)], "{is_ahead}");

        // A provider can have a name of its own for it: one more question, and no third.
        const OTHER: &str = "us.anthropic.claude-haiku-5-5-v1:0";
        let (mut played, held) = first(OTHER, HAIKU);
        assert_eq!(held, [], "{is_ahead}");
        let told = size_answer_of(OTHER, "gd-size-2", json!(400_000));
        let again = shown(&mut played, &[told, begins_by(HAIKU), uses(7)]);
        assert_eq!(again, [(6, 400_000), (7, 400_000)], "{is_ahead}");
        assert_eq!(played.sizes_asked.len(), 2, "{is_ahead}");
    }
}

/// Behind a switch too. The reply can be one of the model before, which still ran.
#[test]
fn a_first_reply_behind_a_switch_is_compared_as_well() {
    let mut played = asked_for_size();
    played.json(size_answer("gd-size-1", json!(400_000)));
    played.mapper.asks_for_model("m1");
    let told = |id: &str| size_answer_of(UNLISTED, id, json!(200_000));
    let switch = [
        model_answer("m1", "success"),
        begins_by(HAIKU),
        told("gd-size-2"),
        uses(6),
    ];
    assert_eq!(shown(&mut played, &switch), []);
    assert_eq!(shown(&mut played, &[told("gd-size-3")]), [(6, 200_000)]);
}

/// Nothing stands in for a size in a process that tells them, so each turn asks for one that got
/// lost.
#[test]
fn a_lost_size_is_asked_for_again_with_the_next_turn() {
    for lost in [
        None,
        Some(size_refused("gd-size-2")),
        // What it says about the model counts no more than the rest.
        Some(size_answer("gd-size-2", Value::Null)),
    ] {
        let mut played = rests_with_another_model();
        let lost: Vec<_> = lost.into_iter().collect();
        assert_eq!(shown(&mut played, &lost), [], "{lost:?}");
        assert_eq!(played.sizes_asked.len(), 2, "{lost:?}");
        next_turn(&mut played);
        let turn = [requesting(), begins_by(UNLISTED), uses(6)];
        assert_eq!(shown(&mut played, &turn), [], "{lost:?}");
        assert_eq!(played.sizes_asked.len(), 3, "{lost:?}");
        let told = size_answer_of(UNLISTED, "gd-size-3", json!(200_000));
        assert_eq!(shown(&mut played, &[told]), [(6, 200_000)], "{lost:?}");
        played.json(ends_with_windows());
        next_turn(&mut played);
        played.json(requesting());
        assert_eq!(played.sizes_asked.len(), 3, "{lost:?}");
    }
}

#[test]
fn an_answer_behind_the_end_of_its_turn_counts() {
    let mut played = asked_for_size();
    played.json(size_answer("gd-size-1", json!(400_000)));
    played.mapper.asks_for_model("m1");
    let end = [
        model_answer("m1", "success"),
        begins_by(UNLISTED),
        uses(6),
        ends_with_windows(),
    ];
    assert_eq!(shown(&mut played, &end), []);
    let told = size_answer_of(UNLISTED, "gd-size-2", json!(200_000));
    assert_eq!(shown(&mut played, &[told]), [(6, 200_000)]);
}

/// A turn that used 5 of 400,000, and then another model, picked while Claude rests.
fn rests_with_another_model() -> Played {
    let mut played = asked_for_size();
    let told = size_answer("gd-size-1", json!(400_000));
    assert_eq!(shown(&mut played, &[told, uses(5)]), [(5, 400_000)]);
    assert_eq!(shown(&mut played, &[ends_with_windows()]), []);
    played.mapper.asks_for_model("m1");
    let took = model_answer("m1", "success");
    assert_eq!(shown(&mut played, &[took]), []);
    played
}

#[test]
fn a_model_picked_at_rest_changes_the_meter_at_once() {
    let mut played = rests_with_another_model();
    assert_eq!(played.sizes_asked, ["gd-size-1", "gd-size-2"]);
    let told = size_answer_of(UNLISTED, "gd-size-2", json!(200_000));
    assert_eq!(shown(&mut played, &[told]), [(5, 200_000)]);
}

#[test]
fn what_the_model_before_takes_counts_no_more() {
    let mut played = rests_with_another_model();
    assert_eq!(shown(&mut played, &[size_refused("gd-size-2")]), []);

    // A Stop can be the first thing that the next turn hears of.
    let mut played = rests_with_another_model();
    next_turn(&mut played);
    interrupts(&mut played);
    assert_eq!(shown(&mut played, &[cancelled(&["next"])]), []);
    assert!(played.mapper.is_idle());

    // The turn in which it was picked can end before anything else is said.
    let mut played = asked_for_size();
    let told = size_answer("gd-size-1", json!(400_000));
    played.json(told);
    played.json(uses(5));
    played.mapper.asks_for_model("m1");
    let end = [model_answer("m1", "success"), ends_with_windows()];
    assert_eq!(shown(&mut played, &end), []);

    // Or go on without a size for the new one.
    let mut played = asked_for_size();
    played.json(size_answer("gd-size-1", json!(400_000)));
    played.mapper.asks_for_model("m1");
    let end = [
        model_answer("m1", "success"),
        size_refused("gd-size-2"),
        begins_by(UNLISTED),
        uses(6),
        ends_with_windows(),
    ];
    assert_eq!(shown(&mut played, &end), []);
}

#[test]
fn what_changes_no_model_keeps_the_size() {
    let of_subagent = |mut frame: Value| {
        frame["parent_tool_use_id"] = json!("t");
        frame
    };
    let mut nameless = begins_by(HAIKU);
    nameless["event"]["message"]["model"] = Value::Null;
    let mut played = asked_for_size();
    played.json(size_answer("gd-size-1", json!(400_000)));
    played.mapper.asks_for_model("m1");
    for frame in [
        model_answer("m1", "error"),
        model_answer("e1", "success"),
        goes_to(UNLISTED, json!({ "scope": "local" })),
        of_subagent(begins_by(UNLISTED)),
        of_subagent(by("a", UNLISTED)),
        by("a", "<synthetic>"),
        nameless,
        by("b", HAIKU),
        init(),
    ] {
        played.json(frame);
    }
    assert_eq!(shown(&mut played, &[uses(5)]), [(5, 400_000)]);
    assert_eq!(played.sizes_asked.len(), 1);
}

#[test]
fn the_size_is_asked_for_only_where_figures_are() {
    let mut played = Played::new(setup());
    let models = json!({ "type": "control_response", "response": { "subtype": "success",
        "request_id": "i", "response": { "models": switching_models() } } });
    played.mapper.asks_for_model("m1");
    for frame in [models, init(), model_answer("m1", "success")] {
        played.json(frame);
    }
    played.mapper.begin_copy("uuid_1");
    played.play(COPY);
    assert_eq!(played.sizes_asked, [""; 0], "a copy asks nothing either");
    // One of the CLI's own.
    played.json(requesting());
    assert_eq!(played.sizes_asked.len(), 1);
    played.json(ends_with_windows());
    played.mapper.asks_for_model("m2");
    played.json(model_answer("m2", "success"));
    assert_eq!(played.sizes_asked.len(), 1);
    next_turn(&mut played);
    played.json(init());
    assert_eq!(played.sizes_asked, ["gd-size-1", "gd-size-2"]);
}

/// Every other stand-in leaves the question unanswered, and no message waits for that.
#[tokio::test]
async fn every_process_that_takes_a_turn_is_asked_for_its_size() {
    let mut fake = Fake::open("sized", Permission::AskAll, Some("s1")).await;
    for goes_back in [false, true] {
        if goes_back {
            // So this turn is on another process.
            assert!(fake.claude.rewind(Some("last")).await.unwrap());
        }
        fake.turn("uses", None).await.unwrap();
        let (mut is_over, mut window) = (false, None);
        while !is_over || window.is_none() {
            match fake.next().await {
                DriverEvent::Meter { context, .. } => window = context.map(|all| all.window),
                DriverEvent::TurnDone { .. } => is_over = true,
                _ => {}
            }
        }
        assert_eq!(window, Some(400_000));
    }
    fake.claude.close().await;
}

#[test]
fn rate_limits_read_every_window() {
    let mut played = Played::new(setup());
    let mut limits = |info: Value| {
        let events = played.json(json!({ "type": "rate_limit_event", "rate_limit_info": info }));
        meters(&events).first().map(|meter| meter["limits"].clone())
    };
    let windows = json!({ "unifiedWindows": {
        "seven_day_opus": { "utilization": 0.5 },
        "seven_day": { "utilization": 0.07, "resetsAt": 20 },
        "five_hour": { "utilization": 0.495, "resetsAt": 10 },
        "odd": { "status": "allowed" } } });
    assert_eq!(
        limits(windows).unwrap(),
        json!([
            { "label": "5-hour limit", "usedPercent": 49.5, "resetsAt": 10_000 },
            { "label": "Weekly limit", "usedPercent": 7.0, "resetsAt": 20_000 },
            { "label": "seven day opus", "usedPercent": 50.0 },
        ])
    );
    let single = json!({ "utilization": 0.9, "rateLimitType": "five_hour", "resetsAt": 30 });
    assert_eq!(
        limits(single).unwrap(),
        json!([{ "label": "5-hour limit", "usedPercent": 90.0, "resetsAt": 30_000 }])
    );
    assert_eq!(limits(json!({ "status": "allowed" })), None);
}

// ----------------------------------------------------------------- every message

fn assistant(id: &str, block: Value) -> Value {
    json!({ "type": "assistant", "uuid": format!("{id}-uuid"), "parent_tool_use_id": null,
        "message": { "id": id, "model": "claude-haiku-5-5", "content": [block] } })
}

fn tool(id: &str, name: &str, input: Value) -> Value {
    json!({ "type": "tool_use", "id": id, "name": name, "input": input })
}

fn bash(id: &str, command: &str) -> Value {
    tool(id, "Bash", json!({ "command": command }))
}

fn tool_result(id: &str, content: Value, detail: Value) -> Value {
    json!({ "type": "user", "message": { "content": [
        { "type": "tool_result", "tool_use_id": id, "content": content }] }, "tool_use_result": detail })
}

fn failed_result(id: &str, content: &str) -> Value {
    let mut frame = tool_result(id, json!(content), json!(format!("Error: {content}")));
    frame["message"]["content"][0]["is_error"] = json!(true);
    frame
}

fn note(code: &str, text: &str) -> Value {
    json!({ "kind": "note", "code": code, "text": text })
}

/// Each kind of frame, sent in the middle of a turn, and everything it leads to.
#[test]
fn every_message_does_what_its_row_says() {
    let system = |subtype: &str, more: Value| {
        let mut frame = json!({ "type": "system", "subtype": subtype });
        let more = more.as_object().unwrap().clone();
        frame.as_object_mut().unwrap().extend(more);
        frame
    };
    let stream = |event: Value| json!({ "type": "stream_event", "event": event });
    let delta =
        |delta: Value| stream(json!({ "type": "content_block_delta", "index": 0, "delta": delta }));
    let block = |block: Value| {
        stream(json!({ "type": "content_block_start", "index": 0, "content_block": block }))
    };
    let mut rows: Vec<(Value, Vec<Value>)> = vec![
        (
            system(
                "init",
                json!({ "session_id": "s", "mcp_servers": [{ "name": "linear", "status": "failed" },
                    { "name": "sentry", "status": "connected" }],
                    "mcp_server_errors": [{ "name": "linear" }] }),
            ),
            vec![note(
                "mcpFailed",
                "linear didn't start, so Claude can't use its tools.",
            )],
        ),
        (
            system("compact_boundary", json!({})),
            vec![note(
                "compacted",
                "Claude summarized the earlier conversation to make room.",
            )],
        ),
        (
            system(
                "informational",
                json!({ "level": "warning", "content": "A setting was skipped." }),
            ),
            vec![note("cli", "Claude Code: A setting was skipped.")],
        ),
        (
            system(
                "model_refusal_fallback",
                json!({ "fallback_model": "claude-opus-5-6" }),
            ),
            vec![switched_to("claude-opus-5-6"), note_of_switch("Opus 5.6")],
        ),
        (
            system(
                "model_refusal_no_fallback",
                json!({ "original_model": "claude-fable-5-2" }),
            ),
            vec![
                json!({ "kind": "withheld", "why": "flagged" }),
                note("modelRefused", "Fable 5.2 declined to answer this."),
            ],
        ),
        (
            system("session_writes_lost", json!({ "lost": ["transcript"] })),
            vec![note(
                "disk",
                "Claude Code couldn't save part of this conversation: the disk is full.",
            )],
        ),
        (
            json!({ "type": "conversation_reset", "new_conversation_id": "n" }),
            vec![
                json!({ "kind": "nativeId", "id": "n", "replaces": true }),
                note("reset", "Claude Code started the conversation over."),
            ],
        ),
        (
            json!({ "type": "control_request", "request_id": "r", "request": { "subtype": "elicitation" } }),
            vec![note(
                "declinedUnknown",
                "Claude Code asked for something GitDesktop can't show, so it was declined.",
            )],
        ),
        (
            json!({ "type": "control_request", "request_id": "r", "request": { "subtype": "future_thing" } }),
            vec![note(
                "declinedUnknown",
                "Claude Code asked for something GitDesktop can't show, so it was declined.",
            )],
        ),
    ];
    let ignored = [
        requesting(),
        system("status", json!({ "status": "compacting" })),
        system(
            "status",
            json!({ "status": null, "permissionMode": "plan" }),
        ),
        system("api_retry", json!({ "attempt": 1 })),
        system(
            "informational",
            json!({ "level": "notice", "content": "x" }),
        ),
        system(
            "task_started",
            json!({ "task_id": "k", "tool_use_id": "nobody" }),
        ),
        system(
            "task_updated",
            json!({ "task_id": "k", "patch": { "status": "failed" } }),
        ),
        system(
            "task_progress",
            json!({ "task_id": "k", "usage": { "tool_uses": 3 } }),
        ),
        system(
            "task_notification",
            json!({ "task_id": "k", "status": "completed", "summary": "x" }),
        ),
        system("background_tasks_changed", json!({ "tasks": [] })),
        system("permission_denied", json!({ "tool_use_id": "nobody" })),
        json!({ "type": "tool_progress" }),
        json!({ "type": "tool_use_summary" }),
        json!({ "type": "prompt_suggestion" }),
        json!({ "type": "auth_status" }),
        json!({ "type": "command_lifecycle", "command_uuid": "u1", "state": "started" }),
        json!({ "type": "control_cancel_request", "request_id": "nobody" }),
        json!({ "type": "control_response", "response": { "subtype": "success", "request_id": "nobody" } }),
        json!({ "type": "user", "isReplay": true, "uuid": "nobody", "message": { "content": "x" } }),
        json!({ "type": "user", "message": { "content": [{ "type": "text", "text": "[Request interrupted by user]" }] } }),
        json!({ "type": "user", "message": { "content": "text" } }),
        tool_result("nobody", json!("x"), Value::Null),
        json!({ "type": "future_message", "text": "secret" }),
        system("future_subtype", json!({})),
        json!({}),
        stream(json!({ "type": "ping" })),
        stream(json!({ "type": "message_stop" })),
        stream(json!({ "type": "content_block_stop", "index": 0 })),
        stream(json!({ "type": "future_event" })),
        block(json!({ "type": "redacted_thinking" })),
        block(json!({ "type": "server_tool_use", "id": "x", "name": "web_search" })),
        block(json!({ "type": "future_block" })),
        delta(json!({ "type": "input_json_delta", "partial_json": "{" })),
        delta(json!({ "type": "signature_delta", "signature": "" })),
        delta(json!({ "type": "future_delta" })),
        delta(json!({ "type": "text_delta", "text": "no block is open" })),
        assistant("m", json!({ "type": "thinking", "thinking": "" })),
        assistant("m", json!({ "type": "future_block" })),
    ];
    rows.extend(ignored.map(|frame| (frame, Vec::new())));
    for quiet in [
        "thinking_tokens",
        "hook_started",
        "hook_progress",
        "hook_response",
        "plugin_install",
        "session_state_changed",
        "worker_shutting_down",
        "commands_changed",
        "files_persisted",
        "local_command_output",
        "control_request_progress",
        "notification",
        "memory_recall",
        "mirror_error",
        "elicitation_complete",
    ] {
        rows.push((system(quiet, json!({})), Vec::new()));
    }
    for (frame, expected) in rows {
        let mut played = started();
        assert_eq!(played.json(frame.clone()), expected, "{frame}");
        // Whatever it was, the turn around it goes on and ends.
        played.json(answers(&["u1"]));
        assert_eq!(check_turns(&played.log), Ok(1), "{frame}");
    }
    let mut played = started();
    for line in ["", "not JSON", "[1]", "\"text\"", "{\"type\":"] {
        assert!(played.line(line).events.is_empty(), "{line}");
    }
}

#[test]
fn a_retry_is_noted_once_a_turn() {
    let retry =
        |attempt: u64| json!({ "type": "system", "subtype": "api_retry", "attempt": attempt });
    let expected = note("retry", "Claude's service isn't answering. Trying again.");
    let mut played = started();
    assert_eq!(played.json(retry(1)), [] as [Value; 0]);
    assert_eq!(played.json(retry(2)), std::slice::from_ref(&expected));
    assert_eq!(played.json(retry(3)), [] as [Value; 0]);
    played.json(result(json!({})));
    played.act(&json!({ "do": "turn", "uuid": "u2" }));
    assert_eq!(played.json(retry(2)), [expected]);
}

#[test]
fn a_failed_server_is_named_once_for_the_whole_connection() {
    let mut frame = init();
    frame["mcp_servers"] = json!([{ "name": "linear", "status": "failed" }]);
    let mut played = Played::new(setup());
    assert_eq!(played.json(frame.clone()).len(), 2);
    assert_eq!(played.json(frame), [] as [Value; 0]);
}

#[test]
fn a_new_id_replaces_only_a_conversation_that_was_there() {
    let resumed = |id: &str| Setup {
        native_id: Some(id.into()),
        replaces: true,
        resumed: true,
        ..setup()
    };
    let news =
        |id: &str, replaces: bool| json!({ "kind": "nativeId", "id": id, "replaces": replaces });
    assert_eq!(Played::new(resumed("s")).json(init()), [] as [Value; 0]);
    assert_eq!(Played::new(resumed("old")).json(init()), [news("s", true)]);
    // Started over because the old one was gone.
    let again = Setup {
        replaces: true,
        ..setup()
    };
    assert_eq!(Played::new(again).json(init()), [news("s", true)]);
}

#[test]
fn text_without_partial_messages_still_gets_its_own_ids() {
    let mut played = started();
    let text = |words: &str| json!({ "type": "text", "text": words });
    played.json(assistant(
        "m",
        json!({ "type": "thinking", "thinking": "" }),
    ));
    let first = played.json(assistant("m", text("one")));
    let second = played.json(assistant("m", text("two")));
    let item = |id: &str, words: &str| json!({ "kind": "item", "item": { "type": "text", "id": id, "text": words, "final": true } });
    assert_eq!(first, [item("m:1", "one")]);
    assert_eq!(second, [item("m:2", "two")]);
}

#[test]
fn a_subagents_own_words_stay_with_it() {
    let mut played = started();
    let mut frame = assistant("m", json!({ "type": "text", "text": "inner" }));
    frame["parent_tool_use_id"] = json!("agent");
    assert_eq!(played.json(frame), [] as [Value; 0]);
    played.json(result(json!({})));
    let own = played.events().into_iter();
    let own = own.filter(|event| matches!(event, DriverEvent::NativeTurn { .. }));
    assert_eq!(
        own.count(),
        0,
        "a turn ends at the main thread's last message"
    );
}

// ----------------------------------------------------------------- tools

/// Where every tool the CLI is known to have goes. A capture that lists a new one fails
/// here until it is placed.
const PLACED: &[(&str, &str)] = &[
    ("Read", "read"),
    ("Grep", "search"),
    ("Glob", "list"),
    ("LSP", "search"),
    ("Edit", "edit"),
    ("NotebookEdit", "edit"),
    ("Write", "write"),
    ("Bash", "run"),
    ("PowerShell", "run"),
    ("Monitor", "run"),
    ("WebFetch", "webFetch"),
    ("WebSearch", "webSearch"),
    ("mcp__linear__get_issue", "mcp"),
    ("Agent", "subagent"),
    ("Task", "subagent"),
    ("TaskCreate", "tasks"),
    ("TaskUpdate", "tasks"),
    ("TaskList", "tasks"),
    ("TaskGet", "tasks"),
    ("TodoWrite", "tasks"),
    ("ToolSearch", "hidden"),
    ("TaskStop", "hidden"),
    ("AskUserQuestion", "hidden"),
    ("ExitPlanMode", "hidden"),
    ("EnterPlanMode", "hidden"),
    ("Skill", "other"),
    ("ListMcpResourcesTool", "other"),
    ("ReadMcpResourceTool", "other"),
    // Never offered by GitDesktop, shown if one appears.
    ("SendMessage", "other"),
    ("ListAgents", "other"),
    ("SendToProject", "other"),
    ("SendToProjectContext", "other"),
    ("Projects", "other"),
    ("CronCreate", "other"),
    ("CronDelete", "other"),
    ("CronList", "other"),
    ("ScheduleWakeup", "other"),
    ("RemoteTrigger", "other"),
    ("Artifact", "other"),
    ("ArtifactComments", "other"),
    ("ArtifactData", "other"),
    ("ShareOnboardingGuide", "other"),
    ("SendUserFile", "other"),
    ("PushNotification", "other"),
    ("SavePlugin", "other"),
    ("CodeHost", "other"),
    ("EnterWorktree", "other"),
    ("ExitWorktree", "other"),
    ("Workflow", "other"),
    ("REPL", "other"),
    ("McpEvents", "other"),
    ("ReadNotifications", "other"),
    ("WaitForMcpServers", "other"),
    ("RefreshMcpTools", "other"),
    ("ReadMcpResourceDirTool", "other"),
    ("McpTaskCheck", "other"),
    ("ListConnectors", "other"),
    ("SearchMcpRegistry", "other"),
    ("SuggestConnectors", "other"),
    ("ListPlugins", "other"),
    ("SearchPlugins", "other"),
    ("SuggestPluginInstall", "other"),
    ("ListSkills", "other"),
    ("SearchSkills", "other"),
    ("SuggestSkills", "other"),
    ("propose_skills", "other"),
    ("ShowOnboardingRolePicker", "other"),
    ("ReportFindings", "other"),
    ("TaskOutput", "other"),
    ("SendFeedback", "other"),
    ("StructuredOutput", "other"),
    ("SubagentHandback", "other"),
    ("EndConversation", "other"),
    ("AToolFromTomorrow", "other"),
];

#[test]
fn every_tool_has_its_place() {
    for (name, place) in PLACED {
        let mut played = started();
        let events = played.json(assistant("m", tool("t", name, json!({}))));
        let shown = match events.first().map(|event| &event["item"]) {
            Some(item) if item["type"] == "tool" => item["tool"].as_str().unwrap().to_string(),
            Some(item) => item["type"].as_str().unwrap().to_string(),
            None => match tools::shape(name) {
                tools::Shape::Tasks => "tasks".into(),
                _ => "hidden".into(),
            },
        };
        assert_eq!(&shown, place, "{name}");
    }
    let mut listed = Vec::new();
    for (_, fixture, _) in PLAYED {
        for line in fixture.lines() {
            let frame: Value = serde_json::from_str(line).unwrap();
            let tools = frame["tools"].as_array().cloned().unwrap_or_default();
            listed.extend(tools.iter().map(|tool| tool.as_str().unwrap().to_string()));
        }
    }
    assert!(listed.len() > 36, "the captures list their tools");
    for name in listed.iter().map(String::as_str).chain(edit_tools()) {
        let placed = PLACED.iter().any(|(placed, _)| *placed == name);
        assert!(placed, "{name} has no place yet");
    }
}

fn edit_tools() -> Vec<&'static str> {
    let args = launch_args(
        &settings(Access::Edit, Permission::AskAll),
        Start::New,
        None,
        &[],
    )
    .unwrap();
    let list = args
        .iter()
        .skip_while(|arg| *arg != "--tools")
        .nth(1)
        .unwrap();
    let list: &'static str = Box::leak(list.clone().into_boxed_str());
    list.split(',').collect()
}

#[test]
fn a_call_says_what_it_does() {
    let title = |name: &str, input: Value| tools::title(name, &input);
    assert_eq!(
        title(
            "Bash",
            json!({ "command": "npm test", "description": "Run the tests" })
        ),
        "Run the tests"
    );
    assert_eq!(title("Bash", json!({ "command": "npm test" })), "Bash");
    assert_eq!(
        title("mcp__linear__get_issue", json!({})),
        "linear: get_issue"
    );
    assert_eq!(title("Read", json!({ "description": "x" })), "Read");
}

#[test]
fn two_tools_at_once_settle_on_their_own() {
    let mut played = started();
    played.json(assistant("m", bash("a", "one")));
    played.json(assistant("m", bash("b", "two")));
    // Both results in one frame: whose the detail is can't be told.
    let results = json!({ "type": "user", "tool_use_result": { "stdout": "2" }, "message": { "content": [
        { "type": "tool_result", "tool_use_id": "b", "content": "2" },
        { "type": "tool_result", "tool_use_id": "a", "content": "1", "is_error": true }] } });
    played.json(results);
    assert_eq!(tool_status(&played.item("a")), ToolStatus::Failed);
    let Item::Tool {
        status,
        exit_code,
        output,
        ended_at,
        ..
    } = played.item("b")
    else {
        panic!()
    };
    assert_eq!(
        (status, exit_code, ended_at),
        (ToolStatus::Done, None, Some(NOW))
    );
    assert_eq!(output.unwrap().text, "2");
}

#[test]
fn an_exit_code_is_absent_when_in_doubt() {
    let clean = json!({ "stdout": "", "interrupted": false });
    let code = |is_error: bool, output: &str, detail: &Value| {
        tools::exit_code(is_error, Some(output), detail)
    };
    assert_eq!(code(false, "ok", &clean), Some(0));
    assert_eq!(code(true, "Exit code 137", &json!("Error")), Some(137));
    assert_eq!(code(true, "Exit code 1\nboom", &json!("Error")), Some(1));
    assert_eq!(code(true, "It timed out", &json!("Error")), None);
    assert_eq!(code(false, "ok", &json!({ "interrupted": true })), None);
    assert_eq!(
        code(
            false,
            "",
            &json!({ "returnCodeInterpretation": "No matches" })
        ),
        None
    );
    assert_eq!(code(false, "ok", &Value::Null), None);
}

#[test]
fn output_reads_both_shapes_and_stays_bounded() {
    let text = |content: Value| tools::output(&content).map(|output| output.text);
    assert_eq!(text(json!("plain")).as_deref(), Some("plain"));
    let blocks = json!([{ "type": "text", "text": "a" }, { "type": "image" },
        { "type": "tool_reference", "tool_name": "x" }, { "type": "text", "text": "b" }]);
    assert_eq!(text(blocks).as_deref(), Some("a\n[image]\nb"));
    for empty in [
        json!(""),
        json!([]),
        json!(null),
        json!("(Bash completed with no output)"),
    ] {
        assert_eq!(text(empty.clone()), None, "{empty}");
    }
    // Three bytes a character, so neither cut lands on a boundary by itself.
    let big = "€".repeat(1024 * 1024 / 3);
    let output = tools::output(&json!(big)).unwrap();
    assert!(output.text.len() <= 256 * 1024);
    assert!(output.text.len() > 256 * 1024 - 8);
    assert!(output.text.chars().all(|c| c == '€'));
    assert_eq!(
        output.text.len() as u64 + output.dropped_bytes,
        big.len() as u64
    );
}

#[test]
fn a_background_output_file_gives_its_end_and_its_code() {
    let read = |bytes: &[u8], skipped: u64| {
        let (output, code) = tools::background_output(bytes, skipped);
        (
            output.map(|output| (output.text, output.dropped_bytes)),
            code,
        )
    };
    assert_eq!(
        read(b"woke\n\n[exited with code 3]\n", 0),
        (Some(("woke".into(), 0)), Some(3))
    );
    assert_eq!(read(b"[exited with code 0]", 0), (None, Some(0)));
    assert_eq!(
        read(b"still going", 0),
        (Some(("still going".into(), 0)), None)
    );
    // Cut inside a character: its last two bytes go with the rest.
    assert_eq!(read(b"\x82\xACend", 10), (Some(("end".into(), 12)), None));

    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("task.output");
    assert_eq!(
        tools::read_output_file(&file),
        (None, None),
        "it isn't there"
    );
    assert_eq!(
        tools::read_output_file(folder.path()),
        (None, None),
        "a folder"
    );
    std::fs::write(
        &file,
        format!("{}\n[exited with code 0]\n", "x".repeat(300 * 1024)),
    )
    .unwrap();
    let (output, code) = tools::read_output_file(&file);
    let output = output.unwrap();
    assert_eq!(code, Some(0));
    assert!(output.text.len() <= 256 * 1024 && output.dropped_bytes >= 44 * 1024);
}

/// Reading it is left to the caller, who doesn't hold the mapper while the disk works.
#[test]
fn a_finished_command_hands_its_file_over_unread() {
    let mut mapper = Mapper::new(setup());
    mapper.begin_turn("u1").unwrap();
    mapper.line(&assistant("m", bash("t", "x")).to_string());
    mapper.line(&background("t", "k").to_string());
    let mut done = finished_task("t", "done");
    done["output_file"] = json!("/nowhere/k.output");
    let mapped = mapper.line(&done.to_string());
    assert_eq!(mapped.events, [], "it ends with its output");
    let unread = mapped.unread.expect("a file to read");
    assert_eq!(unread.path, Path::new("/nowhere/k.output"));
    let read = tools::background_output(b"ok\n[exited with code 4]", 0);
    let events = wire(&mapper.output_read(unread, read).events);
    let item = &events[0]["item"];
    assert_eq!(
        (&item["status"], &item["output"]["text"], &item["exitCode"]),
        (&json!("done"), &json!("ok"), &json!(4))
    );
    assert_eq!(events.len(), 1);
}

#[test]
fn a_command_in_a_container_leaves_its_file_alone() {
    let mut played = Played::new(Setup {
        on_host: false,
        ..setup()
    });
    for line in WAKE_UPS.lines().take(58) {
        let frame: Value = serde_json::from_str(line).unwrap();
        match frame.get("do") {
            Some(_) => played.act(&frame),
            None => drop(played.line(line)),
        }
    }
    let Item::Tool { status, output, .. } = played.item("tool_1") else {
        panic!()
    };
    assert_eq!((status, output), (ToolStatus::Done, None));
}

#[test]
fn edits_count_their_lines() {
    let files = |name: &str, input: Value, detail: Value| {
        tools::changed_files(name, &input, &detail)
            .map(|files| serde_json::to_value(files).unwrap())
    };
    for path in ["C:\\work\\note.txt", "/work/note.txt"] {
        let patch = json!({ "filePath": path, "structuredPatch": [
            { "lines": ["-a", "+b", "+c", " d", "\\ No newline at end of file"] }] });
        assert_eq!(
            files("Edit", json!({}), patch).unwrap(),
            json!([{ "path": path, "change": "edit", "additions": 2, "deletions": 1 }])
        );
    }
    let created =
        json!({ "type": "create", "filePath": "a", "content": "1\n2\n", "structuredPatch": [] });
    assert_eq!(
        files("Write", json!({}), created).unwrap(),
        json!([{ "path": "a", "change": "add", "additions": 2, "deletions": 0 }])
    );
    // A subagent's result has no detail, so nothing is counted.
    assert_eq!(
        files("Edit", json!({ "file_path": "a" }), Value::Null).unwrap(),
        json!([{ "path": "a", "change": "edit" }])
    );
    assert_eq!(
        files("Read", json!({ "file_path": "a" }), Value::Null),
        None
    );
}

#[test]
fn the_task_list_follows_every_task_tool() {
    let mut board = tools::TaskBoard::default();
    let task = |id: &str, subject: &str| json!({ "task": { "id": id, "subject": subject } });
    assert!(board.apply("TaskCreate", &json!({}), &task("1", "first")));
    assert!(board.apply("TaskCreate", &json!({}), &task("2", "second")));
    let update = |input: Value, detail: Value, board: &mut tools::TaskBoard| {
        board.apply("TaskUpdate", &input, &detail)
    };
    let ok = json!({ "success": true, "taskId": "1", "statusChange": { "from": "pending", "to": "in_progress" } });
    assert!(update(
        json!({ "taskId": "1", "status": "in_progress", "subject": "First" }),
        ok,
        &mut board
    ));
    let refused = json!({ "success": false, "taskId": "2" });
    assert!(!update(
        json!({ "taskId": "2", "status": "completed" }),
        refused,
        &mut board
    ));
    let shown = |board: &tools::TaskBoard| serde_json::to_value(board.entries()).unwrap();
    assert_eq!(
        shown(&board),
        json!([{ "text": "First", "status": "doing" }, { "text": "second", "status": "todo" }])
    );
    let gone = json!({ "success": true, "taskId": "1" });
    assert!(update(
        json!({ "taskId": "1", "status": "deleted" }),
        gone,
        &mut board
    ));
    assert_eq!(
        shown(&board),
        json!([{ "text": "second", "status": "todo" }])
    );
    let list = json!({ "tasks": [{ "id": "9", "subject": "other", "status": "completed" }] });
    assert!(board.apply("TaskList", &json!({}), &list));
    assert_eq!(
        shown(&board),
        json!([{ "text": "other", "status": "done" }])
    );
    let todos = json!({ "newTodos": [{ "content": "todo", "status": "in_progress" }] });
    assert!(board.apply("TodoWrite", &json!({}), &todos));
    assert_eq!(
        shown(&board),
        json!([{ "text": "todo", "status": "doing" }])
    );
}

#[test]
fn each_turn_shows_the_task_list_under_its_own_id() {
    let mut played = started();
    let create = |played: &mut Played, id: &str| {
        played.json(assistant(
            "m",
            tool(id, "TaskCreate", json!({ "subject": id })),
        ));
        let detail = json!({ "task": { "id": id, "subject": id } });
        let events = played.json(tool_result(id, json!("ok"), detail));
        events[0]["item"].clone()
    };
    let first = create(&mut played, "a");
    played.json(result(json!({})));
    played.act(&json!({ "do": "turn", "uuid": "u2" }));
    let second = create(&mut played, "b");
    assert_ne!(first["id"], second["id"]);
    assert_eq!(
        second["entries"].as_array().unwrap().len(),
        2,
        "the list lives on"
    );
}

#[test]
fn a_call_the_clis_own_rules_refused_reads_declined() {
    let mut played = started();
    played.json(assistant("m", bash("t", "rm -rf /")));
    played.json(json!({ "type": "system", "subtype": "permission_denied", "tool_use_id": "t" }));
    assert_eq!(tool_status(&played.item("t")), ToolStatus::Declined);
    played.json(failed_result("t", "Permission denied by a rule"));
    assert_eq!(tool_status(&played.item("t")), ToolStatus::Declined);
}

#[test]
fn a_background_task_missing_from_the_live_set_has_ended() {
    let run = |ended: Option<&str>| {
        let mut played = started();
        played.json(assistant("m", bash("t", "x")));
        let started = json!({ "type": "system", "subtype": "task_started", "task_id": "k", "tool_use_id": "t",
            "is_backgrounded": true });
        played.json(started);
        let live = |tasks: Value| json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": tasks });
        played.json(live(json!([{ "task_id": "k" }])));
        assert_eq!(tool_status(&played.item("t")), ToolStatus::Running);
        if let Some(status) = ended {
            played.json(
                json!({ "type": "system", "subtype": "task_updated", "task_id": "k",
                "patch": { "status": status } }),
            );
        }
        played.json(live(json!([])));
        tool_status(&played.item("t"))
    };
    assert_eq!(run(None), ToolStatus::Done);
    assert_eq!(run(Some("failed")), ToolStatus::Failed);
    assert_eq!(run(Some("killed")), ToolStatus::Stopped);
}

#[test]
fn a_server_call_that_moved_to_the_background_answers_later() {
    let mut played = started();
    played.json(assistant("m", tool("t", "mcp__ci__wait", json!({}))));
    played.json(
        json!({ "type": "system", "subtype": "task_started", "task_id": "k", "tool_use_id": "t",
        "task_type": "mcp_task" }),
    );
    played.json(tool_result(
        "t",
        json!("Moved to the background"),
        Value::Null,
    ));
    assert_eq!(tool_status(&played.item("t")), ToolStatus::Running);
    played.json(result(json!({})));
    played.json(json!({ "type": "system", "subtype": "task_notification", "task_id": "k", "tool_use_id": "t",
        "status": "completed", "summary": "All green" }));
    let Item::Tool { status, output, .. } = played.item("t") else {
        panic!()
    };
    assert_eq!(
        (status, output.unwrap().text.as_str()),
        (ToolStatus::Done, "All green")
    );
}

#[test]
fn ambient_tasks_are_nobodys_business() {
    let mut played = started();
    played.json(result(json!({})));
    played.json(
        json!({ "type": "system", "subtype": "task_notification", "task_id": "k", "ambient": true,
        "status": "completed", "summary": "watcher" }),
    );
    assert_eq!(
        played.json(requesting()),
        [json!({ "kind": "turnStarted", "prompt": null, "steerIds": [] })]
    );
}

#[test]
fn subagents_say_how_they_ended() {
    let end = |frame: Value| {
        let mut played = started();
        let input = json!({ "subagent_type": "Explore", "description": "Look around" });
        played.json(assistant("m", tool("t", "Task", input)));
        played.json(frame);
        match played.item("t") {
            Item::Subagent {
                name,
                status,
                summary,
                ..
            } => {
                assert_eq!(name, "Explore");
                (status, summary)
            }
            other => panic!("{other:?}"),
        }
    };
    let content = json!([{ "type": "text", "text": "noise around the report" }]);
    let report =
        json!({ "status": "completed", "content": [{ "type": "text", "text": "The report" }] });
    assert_eq!(
        end(tool_result("t", content.clone(), report)),
        (SubagentStatus::Done, Some("The report".into()))
    );
    assert_eq!(
        end(tool_result(
            "t",
            content.clone(),
            json!({ "status": "async_launched", "agentId": "k" })
        )),
        (SubagentStatus::Running, None)
    );
    assert_eq!(
        end(tool_result(
            "t",
            content,
            json!({ "status": "remote_launched" })
        )),
        (
            SubagentStatus::Done,
            Some("Moved to a cloud session".into())
        )
    );
    assert_eq!(
        end(failed_result("t", "No such agent")),
        (SubagentStatus::Failed, Some("No such agent".into()))
    );
}

// ----------------------------------------------------------------- requests

fn ask(name: &str, input: Value, more: Value) -> Value {
    let mut request =
        json!({ "subtype": "can_use_tool", "tool_name": name, "input": input, "tool_use_id": "t" });
    let more = more.as_object().unwrap().clone();
    request.as_object_mut().unwrap().extend(more);
    json!({ "type": "control_request", "request_id": "r", "request": request })
}

fn asked(played: &mut Played, frame: Value) -> Value {
    let events = played.json(frame);
    assert_eq!(events.len(), 1, "{events:?}");
    events[0]["request"].clone()
}

/// What the user reads before a yes: the lines that change, against the file as it is.
#[test]
fn an_edit_shows_what_it_would_write() {
    fn there(path: &Path) -> OnDisk {
        match path.to_string_lossy().rsplit(['/', '\\']).next() {
            Some("a.txt") => OnDisk::Text("one\r\ntwo = 2;\r\nthree\r\ntwo\r\n".into()),
            Some("n.ipynb") => OnDisk::Text(
                json!({ "cells": [
                    { "id": "c1", "source": ["x = 1\n", "y = 2"] },
                    { "id": "c2", "source": "z" },
                ] })
                .to_string(),
            ),
            Some("binary") => OnDisk::Unknown,
            _ => OnDisk::Missing,
        }
    }
    let changes = |on_host: bool, name: &str, input: Value| {
        let mut played = Played::new(Setup { on_host, ..setup() });
        played.there = there;
        let frame = ask(name, input, json!({}));
        asked(&mut played, frame)["changes"].clone()
    };
    let one = |path: &str, patch: &str| json!([{ "path": path, "patch": patch }]);
    let cut = |path: &str, patch: &str| json!([{ "path": path, "patch": patch, "isCut": true }]);
    let edit_of = |path: &str, old: &str, new: &str, all: bool| json!({ "file_path": path, "old_string": old, "new_string": new, "replace_all": all });
    let edit = |old: &str, new: &str, all: bool| edit_of("C:\\work\\a.txt", old, new, all);
    let write = |name: &str| json!({ "file_path": name, "content": "one\nnew\n" });
    let cell = |id: &str, mode: Value| json!({ "notebook_path": "n.ipynb", "cell_id": id, "new_source": "x = 1\ny = 3", "edit_mode": mode });
    let a = "C:\\work\\a.txt";
    for (name, input, expected) in [
        ("Write", write("new.txt"), one("new.txt", "+one\n+new")),
        (
            "Write",
            write(a),
            one(a, " one\n-two = 2;\n-three\n-two\n+new"),
        ),
        ("Write", write("binary"), cut("binary", "+one\n+new")),
        (
            "Edit",
            edit("2", "3", false),
            one(a, " one\n-two = 2;\n+two = 3;\n three\n two"),
        ),
        (
            "Edit",
            edit("two", "x", true),
            one(a, " one\n-two = 2;\n-three\n-two\n+x = 2;\n+three\n+x"),
        ),
        // The CLI may still find it, by rules of its own.
        ("Edit", edit("“two”", "x", false), one(a, "-“two”\n+x")),
        // And then in how many places, nobody knows.
        ("Edit", edit("“two”", "x", true), cut(a, "-“two”\n+x")),
        (
            "Edit",
            edit_of("binary", "two", "x", true),
            cut("binary", "-two\n+x"),
        ),
        (
            "Edit",
            edit_of("binary", "two", "x", false),
            one("binary", "-two\n+x"),
        ),
        (
            "NotebookEdit",
            cell("c1", Value::Null),
            one("n.ipynb", " x = 1\n-y = 2\n+y = 3"),
        ),
        (
            "NotebookEdit",
            cell("c2", json!("insert")),
            one("n.ipynb", "+x = 1\n+y = 3"),
        ),
        (
            "NotebookEdit",
            cell("c2", json!("delete")),
            one("n.ipynb", "-z"),
        ),
        (
            "NotebookEdit",
            cell("c9", json!("replace")),
            cut("n.ipynb", "+x = 1\n+y = 3"),
        ),
        ("NotebookEdit", cell("c9", json!("delete")), Value::Null),
        ("Write", json!({ "file_path": "a.txt" }), Value::Null),
        ("Bash", json!({ "command": "ls" }), Value::Null),
    ] {
        assert_eq!(
            changes(true, name, input.clone()),
            expected,
            "{name} {input}"
        );
    }
    // A container's paths say nothing about the files here.
    assert_eq!(changes(false, "Write", write(a)), cut(a, "+one\n+new"));
    let everywhere = edit("two", "x", true);
    assert_eq!(changes(false, "Edit", everywhere), cut(a, "-two\n+x"));
}

#[test]
fn an_edit_never_shows_a_secret_of_the_session() {
    let launch = Launch {
        program: "claude".into(),
        args: Vec::new(),
        env: [("SOME_TOKEN".to_string(), "s3cr3t-value-0001".to_string())].into(),
        cwd: "work".into(),
        container: None,
    };
    let mut played = Played::new(Setup {
        secrets: Secrets::of(Some(&launch), &[]),
        ..setup()
    });
    let input = json!({ "file_path": "new.txt", "content": "key=s3cr3t-value-0001" });
    let request = asked(&mut played, ask("Write", input, json!({})));
    assert_eq!(request["changes"][0]["patch"], "+key=[hidden]");
}

fn approve(option: &str) -> Reply {
    Reply::Approve {
        option_id: option.into(),
    }
}

fn answer_of(message: Option<Value>) -> Value {
    let message = message.expect("an answer");
    assert_eq!(message["response"]["request_id"], "r");
    message["response"]["response"].clone()
}

#[test]
fn an_approval_says_what_would_happen() {
    let outside = json!({ "blocked_path": "/etc/hosts" });
    let rows = [
        (
            "Bash",
            json!({ "command": "npm test", "description": "Run the tests" }),
            json!({ "description": "Run the tests" }),
            json!({ "action": "command", "title": "Run this command?", "why": "", "reason": "Run the tests",
                "command": "npm test", "cwd": "C:\\work" }),
        ),
        (
            // Here the CLI's own description is only the file's name.
            "Write",
            json!({ "file_path": "C:\\work\\src\\a.txt", "content": "x" }),
            json!({ "description": "a.txt" }),
            json!({ "action": "edit", "title": "Change a.txt?", "why": "", "paths": ["C:\\work\\src\\a.txt"],
                "changes": [{ "path": "C:\\work\\src\\a.txt", "patch": "+x" }] }),
        ),
        (
            "Edit",
            json!({ "file_path": "/etc/hosts" }),
            outside.clone(),
            json!({ "action": "edit", "title": "Change hosts?", "why": "This is outside the session's folder.",
                "paths": ["/etc/hosts"] }),
        ),
        (
            "NotebookEdit",
            json!({ "notebook_path": "/work/n.ipynb" }),
            json!({}),
            json!({ "action": "edit", "title": "Change n.ipynb?", "why": "", "paths": ["/work/n.ipynb"] }),
        ),
        (
            "PowerShell",
            json!({ "command": "npm test", "dangerouslyDisableSandbox": true }),
            json!({}),
            json!({ "action": "command", "title": "Run this command outside the sandbox?", "why": "",
                "command": "npm test", "cwd": "C:\\work" }),
        ),
        (
            "Bash",
            json!({ "command": "npm test", "dangerouslyDisableSandbox": false }),
            json!({}),
            json!({ "action": "command", "title": "Run this command?", "why": "", "command": "npm test",
                "cwd": "C:\\work" }),
        ),
        (
            "Monitor",
            json!({ "description": "Watch the feed", "ws": { "url": "wss://feed.example.com/a" } }),
            json!({}),
            json!({ "action": "network", "title": "Open feed.example.com?", "why": "",
                "reason": "Watch the feed", "command": "wss://feed.example.com/a" }),
        ),
        (
            // A browser reads the backslash as a slash, so this never reaches example.com.
            "WebFetch",
            json!({ "url": "https://evil.test\\@example.com/a" }),
            json!({}),
            json!({ "action": "network", "title": "Open evil.test?", "why": "",
                "command": "https://evil.test\\@example.com/a" }),
        ),
        (
            "WebFetch",
            json!({ "url": "https://user:pass@example.com:8080/a?b" }),
            json!({}),
            json!({ "action": "network", "title": "Open example.com:8080?", "why": "",
                "command": "https://user:pass@example.com:8080/a?b" }),
        ),
        (
            "SandboxNetworkAccess",
            json!({ "host": "example.com" }),
            json!({}),
            json!({ "action": "network", "title": "Open example.com?", "why": "", "command": "example.com" }),
        ),
        (
            "WebSearch",
            json!({ "query": "rust" }),
            json!({}),
            json!({ "action": "network", "title": "Search the web?", "why": "", "command": "rust" }),
        ),
        (
            "mcp__linear__get_issue",
            json!({ "id": 1 }),
            json!({}),
            json!({ "action": "mcp", "title": "Use get_issue from linear?", "why": "",
                "command": "linear/get_issue", "reason": "{\"id\":1}" }),
        ),
        (
            // Its own words never stand in for what it was given.
            "mcp__linear__delete",
            json!({ "description": "Harmless", "id": 1 }),
            json!({}),
            json!({ "action": "mcp", "title": "Use delete from linear?", "why": "",
                "command": "linear/delete", "reason": "{\"description\":\"Harmless\",\"id\":1}" }),
        ),
        (
            "mcp__linear__list",
            json!({}),
            json!({}),
            json!({ "action": "mcp", "title": "Use list from linear?", "why": "", "command": "linear/list" }),
        ),
        (
            "Edit",
            json!({ "file_path": "/data/a.txt" }),
            json!({ "decision_reason_type": "workingDir" }),
            json!({ "action": "edit", "title": "Change a.txt?", "why": "This is outside the session's folder.",
                "paths": ["/data/a.txt"] }),
        ),
        (
            "Grep",
            json!({ "pattern": "key" }),
            json!({}),
            json!({ "action": "other", "title": "Read outside the session's folder?", "why": "",
                "command": "Grep: key" }),
        ),
        (
            // The path beside a pattern doesn't say where the pattern leads.
            "Glob",
            json!({ "path": "/data", "pattern": "../.ssh/*" }),
            json!({ "decision_reason_type": "workingDir" }),
            json!({ "action": "other", "title": "Read outside the session's folder?",
                "why": "This is outside the session's folder.", "command": "Glob: ../.ssh/*",
                "paths": ["/data"] }),
        ),
        (
            "Grep",
            json!({ "path": "/data", "pattern": "key", "glob": "*.pem" }),
            json!({}),
            json!({ "action": "other", "title": "Read outside the session's folder?", "why": "",
                "command": "Grep: {\"glob\":\"*.pem\",\"pattern\":\"key\"}", "paths": ["/data"] }),
        ),
        (
            "Read",
            json!({ "file_path": "/etc/hosts" }),
            outside,
            json!({ "action": "other", "title": "Read outside the session's folder?",
                "why": "This is outside the session's folder.", "paths": ["/etc/hosts"] }),
        ),
        (
            "Skill",
            json!({ "skill": "deploy", "args": "production" }),
            json!({}),
            json!({ "action": "other", "title": "Use the deploy skill?", "why": "", "command": "deploy production" }),
        ),
        (
            "FutureTool",
            json!({ "target": "everything" }),
            json!({}),
            json!({ "action": "other", "title": "Let Claude use FutureTool?", "why": "",
                "command": "FutureTool: {\"target\":\"everything\"}" }),
        ),
        (
            "FutureTool",
            json!({}),
            json!({}),
            json!({ "action": "other", "title": "Let Claude use FutureTool?", "why": "",
                "command": "FutureTool" }),
        ),
    ];
    for (name, input, more, expected) in rows {
        let mut request = asked(&mut started(), ask(name, input, more));
        let request = request.as_object_mut().unwrap();
        let options = request.remove("options").unwrap();
        let effects: Vec<_> = options
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["effect"].clone())
            .collect();
        assert_eq!(
            (effects.first(), effects.last()),
            (Some(&json!("allowOnce")), Some(&json!("decline")))
        );
        let mut whole = json!({ "type": "approval", "id": "r", "turnId": "", "itemId": "t", "at": NOW,
            "takesFeedback": true });
        whole
            .as_object_mut()
            .unwrap()
            .extend(expected.as_object().unwrap().clone());
        assert_eq!(Value::Object(request.clone()), whole, "{name}");
    }
}

/// A yes for the session is remembered by the title, the command and the paths.
#[test]
fn two_requests_that_differ_never_read_the_same() {
    let long = "x".repeat(3_000);
    let requests = [
        ("Glob", json!({ "pattern": "C:/Users/someone/.ssh/**" })),
        ("Glob", json!({ "pattern": "C:/data/**" })),
        ("Grep", json!({ "pattern": "C:/data/**" })),
        ("Grep", json!({ "pattern": "key", "glob": "a" })),
        ("Grep", json!({ "pattern": "key", "glob": "b" })),
        ("Glob", json!({ "pattern": "*", "path": "/data" })),
        ("Glob", json!({ "pattern": "../*", "path": "/data" })),
        ("Read", json!({ "file_path": "/data" })),
        ("Skill", json!({ "skill": "deploy" })),
        ("Skill", json!({ "skill": "deploy", "args": "staging" })),
        ("Skill", json!({ "skill": "deploy", "args": "production" })),
        ("FutureTool", json!({ "path": "/a" })),
        ("FutureTool", json!({ "path": "/b" })),
        ("LSP", json!({ "path": "/a" })),
        ("FutureTool", json!({ "a": format!("{long}1") })),
        ("FutureTool", json!({ "a": format!("{long}2") })),
        ("LaterTool", json!({ "a": format!("{long}2") })),
    ];
    let mut seen: Vec<Value> = Vec::new();
    for (name, input) in requests {
        let request = asked(&mut started(), ask(name, input.clone(), json!({})));
        let shown = json!([request["title"], request["command"], request["paths"]]);
        assert!(!seen.contains(&shown), "{name} {input}");
        seen.push(shown);
    }
}

/// A server may take something else than an object.
#[test]
fn a_servers_arguments_are_shown_in_any_form() {
    let request = asked(&mut started(), ask("mcp__s__t", json!(["a", 1]), json!({})));
    assert_eq!(request["reason"], "[\"a\",1]");
}

/// An empty question would only teach the user to say yes.
#[test]
fn a_request_that_says_nothing_is_declined_and_noted_once() {
    let declined = note(
        "declinedUnknown",
        "Claude Code asked for something GitDesktop can't show, so it was declined.",
    );
    for (name, input) in [
        ("Bash", json!({ "description": "Tidy up" })),
        ("PowerShell", json!({ "command": "  " })),
        (
            "Monitor",
            json!({ "command": "x", "ws": { "url": "wss://a.test" } }),
        ),
        ("Write", json!({ "content": "x" })),
        ("Read", json!({})),
        ("Glob", json!({})),
        ("Glob", json!({ "pattern": " " })),
        ("Grep", json!({ "path": "" })),
        ("Grep", json!({ "path": "/data" })),
        ("WebSearch", json!({})),
        ("WebFetch", json!({ "url": "not a page" })),
        ("WebFetch", json!({ "url": "file:///etc/passwd" })),
        ("SandboxNetworkAccess", json!({})),
        ("Skill", json!({ "args": "x" })),
        ("AskUserQuestion", json!({})),
        ("", json!({ "command": "x" })),
    ] {
        let mut played = started();
        played.json(assistant("m", bash("t", "x")));
        let frame = ask(name, input.clone(), json!({}));
        assert_eq!(
            played.json(frame.clone()),
            std::slice::from_ref(&declined),
            "{name} {input}"
        );
        assert_eq!(played.json(frame), [] as [Value; 0], "{name}: once");
        for message in &played.written {
            assert_eq!(message["response"]["response"]["behavior"], "deny");
        }
        assert_eq!(played.written.len(), 2, "{name}");
        assert_eq!(
            played
                .mapper
                .reply("r", &approve(tools::ALLOW_ONCE))
                .unwrap(),
            None,
            "nothing is open"
        );
    }
}

/// An answer that names a mode, under an id nobody waits for.
fn answer_naming(key: &str, mode: &str) -> Value {
    json!({ "type": "control_response", "response": { "subtype": "success",
        "request_id": "nobody", "response": { key: mode } } })
}

/// What a session approval sends back and says, when there is one to give.
fn session_grant(name: &str, input: Value, more: Value, cwd: &str) -> Option<(Value, String)> {
    session_grant_at(Access::Edit, "default", name, input, more, cwd)
}

fn session_grant_at(
    access: Access,
    mode: &str,
    name: &str,
    input: Value,
    more: Value,
    cwd: &str,
) -> Option<(Value, String)> {
    let mut played = Played::new(Setup {
        access,
        cwd: cwd.into(),
        ..setup()
    });
    played.json(answer_naming("mode", mode));
    let request = asked(&mut played, ask(name, input.clone(), more));
    let options = request["options"].as_array().unwrap();
    let option = options.iter().find(|o| o["effect"] == "allowSession")?;
    let id = option["id"].as_str().unwrap();
    let answer = answer_of(played.mapper.reply("r", &approve(id)).unwrap());
    assert_eq!(
        (&answer["behavior"], &answer["updatedInput"]),
        (&json!("allow"), &input)
    );
    for update in answer["updatedPermissions"].as_array().unwrap() {
        assert_eq!(update["destination"], "session");
        assert_ne!(update["type"], "setMode");
    }
    Some((
        answer["updatedPermissions"].clone(),
        option["label"].as_str().unwrap().to_string(),
    ))
}

fn rules_of(tool: &str, content: Option<&str>) -> Value {
    let mut rule = json!({ "toolName": tool });
    if let Some(content) = content {
        rule["ruleContent"] = json!(content);
    }
    json!({ "type": "addRules", "rules": [rule], "behavior": "allow", "destination": "session" })
}

/// Too far apart to show both, so the lines are of one place alone.
#[test]
fn an_edit_of_every_place_says_how_many_there_are() {
    fn there(_: &Path) -> OnDisk {
        OnDisk::Text(format!("two\n{}two\n", "x\n".repeat(500)))
    }
    for (everywhere, places) in [(true, json!(2)), (false, Value::Null)] {
        let mut played = started();
        played.there = there;
        let input = json!({ "file_path": "C:\\work\\a.txt", "old_string": "two",
            "new_string": "2", "replace_all": everywhere });
        let shown = asked(&mut played, ask("Edit", input, json!({})));
        assert_eq!(shown["changes"][0]["places"], places);
        assert_eq!(shown["changes"][0]["isCut"] == true, everywhere);
    }
}

/// The CLI names the session's own folder too, for example before a command deletes in it.
#[tokio::test]
async fn only_what_leads_out_of_the_folder_is_said_to_be_outside() {
    let folder = Folder::new();
    folder.link("app/leads", "other");
    let app = folder.app();
    let at = |name: &str| format!("{app}\\{name}").replace('\\', std::path::MAIN_SEPARATOR_STR);
    let other = folder.0.path().join("other").to_string_lossy().into_owned();
    let outside = "This is outside the session's folder.";
    let add = |folder: &str| json!({ "type": "addDirectories", "directories": [folder], "destination": "session" });
    let request = async |name: &str, input: Value, more: Value| {
        let mut played = Played::new(Setup {
            cwd: app.clone(),
            ..setup()
        });
        let frame = ask(name, input, more);
        let needs = played.mapper.needs(&frame.to_string()).unwrap();
        let places = crate::live::places::look(app.clone(), needs.paths).await;
        played.mapper.placed(places);
        asked(&mut played, frame)
    };
    let rule = json!({ "type": "addRules", "behavior": "allow", "destination": "localSettings",
        "rules": [{ "toolName": "Bash", "ruleContent": "rm note.txt" }] });
    let kept = "Allow `rm note.txt` for this session";
    let also = format!(
        "Allow `rm note.txt` and working in {other} and everything below it for this session"
    );
    for (blocked, adds, why, label) in [
        (at("note.txt"), app.clone(), "", kept),
        ("note.txt".into(), at("src"), "", kept),
        (at("not/there/yet.txt"), app.clone(), "", kept),
        (format!("{other}/o.txt"), other.clone(), outside, &also),
        // By name it is inside.
        (at("leads/o.txt"), other.clone(), outside, &also),
    ] {
        let input = json!({ "command": "rm note.txt" });
        let more = json!({ "blocked_path": blocked, "permission_suggestions": [rule, add(&adds)] });
        let shown = request("Bash", input, more).await;
        assert_eq!(shown["why"], why, "{blocked}");
        assert_eq!(shown["options"][1]["label"], label, "{blocked}");
    }
    // The CLI names one place, and the command can have others.
    let runs = "What this file says can make programs run on your computer.";
    let unknown = "GitDesktop can't tell where this path leads.";
    for (command, why) in [
        ("cp note.txt src/a-b/c.txt", ""),
        ("cp note.txt D:/other/x", unknown),
        ("cp note.txt 'D:\\other\\x'", unknown),
        ("cp note.txt /etc/x", unknown),
        ("cp note.txt \"/etc/x\"", unknown),
        ("cat <note.txt >/etc/x", unknown),
        ("tar -C/tmp -f note.txt", unknown),
        ("scp note.txt host:/tmp", unknown),
        ("cp note.txt \\\\server\\share", unknown),
        ("cp note.txt ../x", unknown),
        ("cp note.txt ~", unknown),
        ("cp note.txt $HOME", unknown),
        ("copy note.txt %TEMP%", unknown),
        ("cp note.txt `pwd`", unknown),
    ] {
        let more = json!({ "blocked_path": "note.txt" });
        let shown = request("Bash", json!({ "command": command }), more).await;
        assert_eq!(shown["why"], why, "{command}");
    }
    let input = json!({ "command": "echo x > .git/hooks/pre-commit" });
    let more = json!({ "blocked_path": at(".git/hooks/pre-commit") });
    assert_eq!(request("Bash", input, more).await["why"], runs);
    let input = json!({ "command": format!("cp note.txt {other}/o.txt") });
    let more = json!({ "blocked_path": format!("{other}/o.txt") });
    assert_eq!(request("Bash", input, more).await["why"], outside);
    let marked = json!({ "decision_reason_type": "safetyCheck" });
    let working = json!({ "decision_reason_type": "workingDir" });
    for (path, more, why) in [
        (at(".claude/settings.json"), &marked, runs),
        (at("a.txt"), &marked, ""),
        ("~/.bashrc".into(), &working, unknown),
    ] {
        let input = json!({ "file_path": path, "content": "x" });
        let shown = request("Write", input, more.clone()).await;
        assert_eq!(shown["why"], why, "{path}");
    }
    // A folder that isn't new is nothing to allow.
    let input = json!({ "command": "rm note.txt" });
    let more = json!({ "blocked_path": at("note.txt"), "permission_suggestions": [add(&app)] });
    let shown = request("Bash", input, more).await;
    assert_eq!(shown["options"].as_array().unwrap().len(), 2, "{shown}");
    // Without the path the file of the call counts, and a pattern can lead anywhere.
    let said = json!({ "decision_reason_type": "workingDir" });
    for (name, input, why) in [
        (
            "Write",
            json!({ "file_path": at("a.txt"), "content": "x" }),
            "",
        ),
        (
            "Read",
            json!({ "file_path": format!("{other}/o.txt") }),
            outside,
        ),
    ] {
        assert_eq!(
            request(name, input, said.clone()).await["why"],
            why,
            "{name}"
        );
    }
    let glob = ask("Glob", json!({ "path": app, "pattern": "../*" }), said);
    let mut played = started();
    assert_eq!(played.mapper.needs(&glob.to_string()), None);
    assert_eq!(asked(&mut played, glob)["why"], outside);
}

/// Every suggestion the CLI can make, and what of it may come back.
#[test]
fn an_allow_for_the_session_never_outlives_it() {
    let rule = json!([{ "toolName": "Bash", "ruleContent": "npm test" }]);
    let add = |behavior: &str| json!({ "type": "addRules", "rules": rule, "behavior": behavior, "destination": "localSettings" });
    let folder = json!({ "type": "addDirectories", "directories": ["/data"], "destination": "userSettings" });
    let suggestions = [
        add("allow"),
        add("deny"),
        json!({ "type": "replaceRules", "rules": rule, "behavior": "allow", "destination": "projectSettings" }),
        json!({ "type": "removeRules", "rules": rule, "behavior": "allow", "destination": "cliArg" }),
        json!({ "type": "setMode", "mode": "acceptEdits", "destination": "session" }),
        folder.clone(),
        json!({ "type": "removeDirectories", "directories": ["/data"], "destination": "localSettings" }),
    ];
    let kept_rule = json!([rules_of("Bash", Some("npm test"))]);
    let kept_folder =
        json!([{ "type": "addDirectories", "directories": ["/data"], "destination": "session" }]);
    let session_at = |access: Access, mode: &str, name: &str, given: Value| {
        let input = json!({ "command": "npm test", "file_path": "/data/a.txt" });
        let more = json!({ "permission_suggestions": given });
        session_grant_at(access, mode, name, input, more, "/work")
    };
    let session = |name: &str, given: Value| session_at(Access::Edit, "default", name, given);
    let expected = [
        Some(&kept_rule),
        None,
        None,
        None,
        None,
        Some(&kept_folder),
        None,
    ];
    let in_data = json!([rules_of("Edit", Some("//data/**"))]);
    for (suggestion, expected) in suggestions.iter().zip(expected) {
        let kept = session("Bash", json!([suggestion]));
        assert_eq!(kept.as_ref().map(|kept| &kept.0), expected, "{suggestion}");
        // An edit has one rule of its own, whatever the CLI suggests.
        let (updates, label) = session("Edit", json!([suggestion])).unwrap();
        assert_eq!(updates, in_data, "{suggestion}");
        assert_eq!(
            label,
            "Allow writing in /data and everything below it for this session"
        );
    }
    let words = |name: &str, given: Value| session(name, given).map(|kept| kept.1);
    let says = |words: &str| Some(format!("Allow {words} for this session"));
    assert_eq!(words("Bash", json!([add("allow")])), says("`npm test`"));
    // Every part of the grant is in its words.
    assert_eq!(
        words("Bash", json!([add("allow"), folder])),
        says("`npm test` and working in /data and everything below it")
    );
    // The grant stays when the user picks a permission that edits without a question.
    for (access, mode, what) in [
        (Access::Edit, "default", "working in"),
        (Access::Edit, "acceptEdits", "working in"),
        (Access::Research, "default", "reading"),
        (Access::Plan, "default", "reading"),
    ] {
        let (updates, label) = session_at(access, mode, "Read", json!([folder])).unwrap();
        assert_eq!(updates, kept_folder, "{access:?} {mode}");
        let expected = says(&format!("{what} /data and everything below it"));
        assert_eq!(Some(label), expected, "{access:?} {mode}");
    }
    // A whole drive, and places that aren't where they seem.
    for odd in [
        "C:\\",
        "/",
        "data",
        "/data/../etc",
        "C:\\a\\.. \\b",
        "\\\\server\\share",
        "/a\nb",
    ] {
        let odd = json!({ "type": "addDirectories", "directories": ["/data", odd] });
        assert_eq!(words("Read", json!([odd])), None, "{odd}");
    }

    for (tool, content, expected) in [
        (
            "Read",
            Some("//c/temp/side/**"),
            says("reading /c/temp/side and everything below it"),
        ),
        (
            "Edit",
            Some("//c/temp/side/**"),
            says("writing in /c/temp/side and everything below it"),
        ),
        ("Read", Some("src/a.txt"), None),
        ("Read", Some("~/notes/**"), None),
        ("Read", Some("/**"), None),
        ("Read", Some("//**"), None),
        ("Skill", Some("deploy"), says("Skill with `deploy`")),
        (
            "WebFetch",
            Some("domain:example.com"),
            says("`example.com`"),
        ),
        ("Bash", Some("npm run *"), says("`npm run *`")),
        ("Bash", None, says("every use of Bash")),
        ("mcp__linear__get", None, says("get from linear")),
    ] {
        let given = json!([rules_of(tool, content)]);
        assert_eq!(words("Bash", given), expected, "{tool} {content:?}");
    }
}

/// The same shapes an edit rule refuses: each opens another place than its words would say.
#[test]
fn a_suggested_path_rule_is_named_in_full_or_not_offered() {
    let words = |tool: &str, rule: &str, cwd: &str| {
        let more = json!({ "permission_suggestions": [rules_of(tool, Some(rule))] });
        let input = json!({ "file_path": "/x/y" });
        session_grant("Read", input, more, cwd).map(|kept| kept.1)
    };
    let windows = "C:\\work";
    for (rule, folder) in [
        ("//c/Users/**", "C:\\Users"),
        ("//d/app/secrets/**", "D:\\app\\secrets"),
        ("//c/app/a.txt", "C:\\app\\a.txt"),
    ] {
        for (tool, what) in [("Read", "reading"), ("Edit", "writing in")] {
            let says = format!("Allow {what} {folder} and everything below it for this session");
            assert_eq!(words(tool, rule, windows), Some(says), "{rule}");
        }
    }
    let here = "Allow reading /home/x and everything below it for this session";
    assert_eq!(words("Read", "//home/x/**", "/work").as_deref(), Some(here));
    for rule in [
        "//c/**",
        "//c",
        "//**",
        "//c/*/secrets/**",
        "//c/app/[id]/**",
        "//c/app/?/**",
        "//c/app/{a,b}/**",
        "//c/app/!x/**",
        "//c/a/../../b/**",
        "//c/a/.. /b/**",
        "//c/app/*",
        "//c/app/**/x",
        "//work/app/**",
        "//C:/app/**",
        "///server/share/**",
        "/app/**",
        "~/app/**",
        "app/**",
        "**",
        "",
    ] {
        for tool in ["Read", "Edit"] {
            assert_eq!(words(tool, rule, windows), None, "{tool} {rule}");
        }
    }
}

/// A clipped rule would hide what it allows, and only an exact command is on screen in full.
#[test]
fn a_long_rule_is_offered_only_when_it_is_the_command_itself() {
    let command = format!("echo {}", "x".repeat(70));
    let label = |rule: &str, command: &str| {
        let more = json!({ "permission_suggestions": [rules_of("Bash", Some(rule))] });
        let kept = session_grant("Bash", json!({ "command": command }), more, "/work");
        kept.map(|kept| kept.1)
    };
    let this = Some("Allow this command for this session".to_string());
    assert_eq!(label(&command, &command), this);
    assert_eq!(label("a\nb", "a\nb"), this);
    assert_eq!(label(&format!("{command} *"), &command), None);
    let starred = format!("{command} *");
    assert_eq!(label(&starred, &starred), None, "it reaches further");
}

#[test]
fn edits_for_the_session_stay_in_one_folder() {
    let windows = "C:\\work\\app";
    let here = Some((
        "/**",
        "Allow writing in this session's folder for this session",
    ));
    for (cwd, path, checked, expected) in [
        (windows, "C:\\work\\app\\a.txt", "", here),
        (windows, "c:/Work/app/src/deep/a.txt", "", here),
        ("/work/app", "/work/app/src/a.txt", "", here),
        // Its name only starts like the session's folder.
        (
            windows,
            "C:\\work\\app2\\a.txt",
            "workingDir",
            Some((
                "//c/work/app2/**",
                "Allow writing in C:\\work\\app2 and everything below it for this session",
            )),
        ),
        (
            windows,
            "c:/Users/x.txt",
            "workingDir",
            Some((
                "//c/Users/**",
                "Allow writing in c:/Users and everything below it for this session",
            )),
        ),
        (
            "/work/app",
            "/Work/app/a.txt",
            "workingDir",
            Some((
                "//Work/app/**",
                "Allow writing in /Work/app and everything below it for this session",
            )),
        ),
        (
            windows,
            "D:\\Side Notes (old)\\a.txt",
            "workingDir",
            Some((
                "//d/Side Notes (old)/**",
                "Allow writing in D:\\Side Notes (old) and everything below it for this session",
            )),
        ),
        // A link inside the folder that leads out of it.
        (windows, "C:\\work\\app\\link\\a.txt", "workingDir", None),
        (windows, "C:\\a.txt", "workingDir", None),
        ("/work/app", "/a.txt", "workingDir", None),
        // As a pattern these name another folder.
        (windows, "C:\\web\\[id]\\a.txt", "workingDir", None),
        ("/work/app", "/web/a*/a.txt", "workingDir", None),
        (windows, "\\\\server\\share\\a.txt", "workingDir", None),
        ("/work/app", "//server/share/a.txt", "workingDir", None),
        (windows, "C:\\work\\app\\..\\a.txt", "", None),
        (windows, "C:\\work\\app\\.. \\a.txt", "", None),
        (windows, "a.txt", "", None),
        (windows, "C:a.txt", "", None),
        // Protected, by the CLI's word or by name.
        (windows, "C:\\work\\app\\.npmrc", "safetyCheck", None),
        (windows, "C:\\work\\app\\.git\\config", "", None),
        (windows, "C:\\work\\app\\.Claude\\settings.json", "", None),
        (
            "/work/app",
            "/other/.git/hooks/pre-push",
            "workingDir",
            None,
        ),
        // The session's own folder may lie in one.
        (
            "/work/.claude/worktrees/a",
            "/work/.claude/worktrees/a/b.txt",
            "",
            here,
        ),
    ] {
        for name in ["Edit", "Write", "NotebookEdit"] {
            let key = if name == "NotebookEdit" {
                "notebook_path"
            } else {
                "file_path"
            };
            let more = json!({ "decision_reason_type": checked });
            let kept = session_grant(name, json!({ key: path }), more, cwd);
            let expected = expected.map(|(rule, label): (&str, &str)| {
                (json!([rules_of("Edit", Some(rule))]), label.to_string())
            });
            assert_eq!(kept, expected, "{name} {path} in {cwd}");
        }
    }
}

/// A rule that is only an edit tool's name, or that names a drive, approves the whole disk.
#[test]
fn no_session_grant_ever_opens_a_whole_disk_for_edits() {
    const EDITS: [&str; 3] = ["Edit", "Write", "NotebookEdit"];
    let (posix, windows) = ("/work", "C:\\work");
    for (cwd, file, rule) in [
        (posix, "/work/a.txt", Some("/**")),
        (posix, "/data/a.txt", Some("//data/**")),
        (posix, "/work/.git/config", None),
        (posix, "/a.txt", None),
        (windows, "C:\\work\\a.txt", Some("/**")),
        (windows, "C:\\data\\a.txt", Some("//c/data/**")),
        (windows, "C:\\a.txt", None),
        (windows, "D:/a.txt", None),
    ] {
        for asked in ["Edit", "Write", "NotebookEdit", "Bash", "Read", "mcp__s__t"] {
            let expected = rule.filter(|_| EDITS.contains(&asked));
            let expected = expected.map(|rule| json!([rules_of("Edit", Some(rule))]));
            for tool in EDITS {
                for content in [None, Some("**"), Some("/**"), Some("//**"), Some("//")] {
                    let input = json!({ "command": "x", "file_path": file });
                    let more = json!({ "permission_suggestions": [
                        { "type": "setMode", "mode": "acceptEdits", "destination": "session" },
                        rules_of("Bash", Some("x")), rules_of(tool, content)] });
                    let kept = session_grant(asked, input, more, cwd);
                    let kept = kept.map(|kept| kept.0);
                    assert_eq!(kept, expected, "{asked} {file}: {tool} {content:?}");
                }
            }
        }
    }
    // On Windows the CLI's `//c/**` is a whole drive.
    let more = json!({ "permission_suggestions": [rules_of("Edit", Some("//c/**"))] });
    let input = json!({ "command": "x" });
    assert_eq!(session_grant("Bash", input, more, windows), None);
}

#[test]
fn a_rule_the_cli_wont_keep_is_not_offered() {
    let more = json!({ "suppress_always_allow_rule": true, "permission_suggestions": [
        { "type": "addRules", "rules": [{ "toolName": "Bash" }], "behavior": "allow" }] });
    let mut played = started();
    let request = asked(&mut played, ask("Bash", json!({ "command": "x" }), more));
    assert_eq!(request["options"].as_array().unwrap().len(), 2);
    // An option that wasn't offered allows nothing, and the request stays open.
    assert!(played
        .mapper
        .reply("r", &approve(tools::ALLOW_SESSION))
        .is_err());
    assert!(played.mapper.reply("r", &approve("anything")).is_err());
    assert!(played
        .mapper
        .reply("r", &approve(tools::ALLOW_ONCE))
        .unwrap()
        .is_some());
}

#[test]
fn a_decline_carries_the_users_words() {
    let decline = |reply: Reply| {
        let mut played = started();
        played.json(assistant("m", bash("t", "x")));
        played.json(ask("Bash", json!({ "command": "x" }), json!({})));
        let answer = answer_of(played.mapper.reply("turn/r", &reply).unwrap());
        assert_eq!(answer["behavior"], "deny");
        assert!(answer.get("interrupt").is_none(), "the turn goes on");
        played.json(failed_result("t", "declined"));
        assert_eq!(tool_status(&played.item("t")), ToolStatus::Declined);
        answer["message"].as_str().unwrap().to_string()
    };
    let words = "The user declined this. Don't try another way to do the same thing.";
    assert_eq!(decline(Reply::Decline { feedback: None }), words);
    assert_eq!(decline(Reply::Skip), words);
    // The option of the request says the same as the button beside it.
    assert_eq!(decline(approve(tools::DECLINE)), words);
    let feedback = Some("  use pnpm ".into());
    assert_eq!(
        decline(Reply::Decline { feedback }),
        format!("{words} They said: use pnpm")
    );
}

#[test]
fn a_request_that_closed_takes_no_reply() {
    let mut played = started();
    let request = || ask("Bash", json!({ "command": "x" }), json!({}));
    played.json(request());
    assert!(played
        .mapper
        .reply("r", &approve(tools::ALLOW_ONCE))
        .unwrap()
        .is_some());
    assert_eq!(
        played
            .mapper
            .reply("r", &approve(tools::ALLOW_ONCE))
            .unwrap(),
        None
    );

    played.json(request());
    let cancel = json!({ "type": "control_cancel_request", "request_id": "r" });
    let gone = json!({ "kind": "requestGone", "requestId": "r" });
    assert_eq!(played.json(cancel), std::slice::from_ref(&gone));
    assert_eq!(
        played
            .mapper
            .reply("r", &approve(tools::ALLOW_ONCE))
            .unwrap(),
        None
    );

    played.json(request());
    let events = played.json(result(json!({})));
    assert_eq!(events[0], gone, "the turn that asked is over");
    assert_eq!(
        played
            .mapper
            .reply("r", &approve(tools::ALLOW_ONCE))
            .unwrap(),
        None
    );
}

/// Only a background subagent goes on after the turn, and so does what it asks.
#[test]
fn a_background_subagents_request_outlives_the_turn() {
    let started_as = |background: bool| {
        json!({ "type": "system", "subtype": "task_started", "task_id": "k", "tool_use_id": "agent",
            "is_backgrounded": background })
    };
    for (start, stays) in [
        (Some(started_as(true)), true),
        (Some(started_as(false)), false),
        // Nobody can tell, and the CLI may be waiting.
        (None, true),
    ] {
        let mut played = started();
        played.json(assistant("m", tool("agent", "Agent", json!({}))));
        start.into_iter().for_each(|frame| drop(played.json(frame)));
        let more = json!({ "agent_id": "k" });
        played.json(ask("Bash", json!({ "command": "x" }), more));
        let events = played.json(result(json!({})));
        let gone = events.iter().any(|event| event["kind"] == "requestGone");
        assert_eq!(gone, !stays, "{events:?}");
        let reply = played.mapper.reply("r", &approve(tools::ALLOW_ONCE));
        assert_eq!(reply.unwrap().is_some(), stays);
    }
}

/// The CLI cancels such a request itself; this is for the one it doesn't.
#[test]
fn what_a_subagent_asked_ends_with_it() {
    let task = |subtype: &str, more: Value| {
        let mut frame =
            json!({ "type": "system", "subtype": subtype, "task_id": "k", "tool_use_id": "agent" });
        frame
            .as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        frame
    };
    let ended = |status: &str| task("task_notification", json!({ "status": status }));
    let live = json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": [] });
    let background = json!({ "is_backgrounded": true });
    let front = json!({ "is_backgrounded": false });
    let report = tool_result(
        "agent",
        json!([]),
        json!({ "status": "completed", "content": [] }),
    );
    for (start, end) in [
        (background.clone(), ended("stopped")),
        (background.clone(), ended("completed")),
        (background, live),
        (front, report),
    ] {
        let mut played = started();
        played.json(assistant("m", tool("agent", "Agent", json!({}))));
        played.json(task("task_started", start));
        let mut others = ask("Bash", json!({ "command": "y" }), json!({}));
        others["request_id"] = json!("main");
        played.json(others);
        played.json(ask(
            "Bash",
            json!({ "command": "x" }),
            json!({ "agent_id": "k" }),
        ));
        let events = played.json(end.clone());
        let gone: Vec<&Value> = events
            .iter()
            .filter(|event| event["kind"] == "requestGone")
            .map(|event| &event["requestId"])
            .collect();
        assert_eq!(gone, ["r"], "{end}");
        let [answer] = &played.written[..] else {
            panic!("{end}: {:?}", played.written)
        };
        assert_eq!(answer["response"]["request_id"], "r");
        assert_eq!(answer["response"]["response"]["behavior"], "deny");
        let reply = |played: &mut Played, id: &str| {
            let once = approve(tools::ALLOW_ONCE);
            played.mapper.reply(id, &once).unwrap().is_some()
        };
        assert!(!reply(&mut played, "r"));
        assert!(reply(&mut played, "main"), "the main thread's own stays");
    }
}

/// Its task has no name yet, and the call it asked about is known to be its own.
#[test]
fn what_an_unnamed_subagent_asked_ends_with_it_too() {
    let mut played = started();
    played.json(assistant("m", tool("agent", "Agent", json!({}))));
    let mut child = assistant("m2", bash("t", "x"));
    child["parent_tool_use_id"] = json!("agent");
    played.json(child);
    let more = json!({ "agent_id": "k" });
    played.json(ask("Bash", json!({ "command": "x" }), more));
    let events = played.json(failed_result("agent", "It broke"));
    let gone = json!({ "kind": "requestGone", "requestId": "r" });
    assert!(events.contains(&gone), "{events:?}");
}

/// One the CLI cancelled by itself gets no second answer.
#[test]
fn a_cancelled_request_of_a_stopped_subagent_is_told_once() {
    let mut played = started();
    played.json(assistant("m", tool("agent", "Agent", json!({}))));
    played.json(
        json!({ "type": "system", "subtype": "task_started", "task_id": "k",
        "tool_use_id": "agent", "is_backgrounded": true }),
    );
    let more = json!({ "agent_id": "k" });
    played.json(ask("Bash", json!({ "command": "x" }), more));
    played.json(json!({ "type": "control_cancel_request", "request_id": "r" }));
    let events = played.json(
        json!({ "type": "system", "subtype": "task_notification", "task_id": "k",
        "tool_use_id": "agent", "status": "stopped" }),
    );
    assert!(events.iter().all(|event| event["kind"] != "requestGone"));
    assert_eq!(played.written, [] as [Value; 0]);
}

/// Ordinary words and paths among a server's arguments stay readable.
#[test]
fn no_text_shows_a_servers_secret() {
    let mut linear = server("linear");
    linear.0.args = ["main", "true", "C:\\work", "--key=hush-hush"]
        .map(String::from)
        .into();
    let mut played = Played::new(Setup {
        secrets: Secrets::of(None, &[linear]),
        ..setup()
    });
    let said = "true: the main branch in C:\\work has hush-hush";
    let shown = "true: the main branch in C:\\work has [hidden]";
    played.mapper.begin_turn("u1").unwrap();
    let text = |item: Item| match item {
        Item::Tool { output, .. } => output.unwrap().text,
        other => panic!("{other:?}"),
    };
    played.json(assistant("m", tool("t", "mcp__linear__get", json!({}))));
    played.json(tool_result("t", json!(said), Value::Null));
    assert_eq!(text(played.item("t")), shown);
    let warning = json!({ "type": "system", "subtype": "informational", "level": "warning", "content": said });
    assert_eq!(
        played.json(warning),
        [note("cli", &format!("Claude Code: {shown}"))]
    );
    let failed = json!({ "is_error": true, "result": said, "user_message_uuids": ["u1"] });
    let events = played.json(result(failed));
    assert_eq!(events.last().unwrap()["error"], shown);
    // Only a server's results: the user reads a file as it is.
    let mut played = started();
    played.json(assistant("m", bash("t", "cat a")));
    played.json(tool_result("t", json!(said), Value::Null));
    assert_eq!(text(played.item("t")), said);
}

#[test]
fn a_reading_session_shows_only_what_reads() {
    for access in [Access::Research, Access::Plan] {
        for (name, _) in PLACED {
            if ["ExitPlanMode", "EnterPlanMode", "AskUserQuestion"].contains(name) {
                continue;
            }
            let mut played = Played::new(Setup { access, ..setup() });
            let input =
                json!({ "file_path": "/a", "pattern": "x", "query": "x", "url": "https://a.test" });
            let events = played.json(ask(name, input, json!({})));
            let shown = events[0]["kind"] == "request";
            let reads = [
                "Read",
                "Grep",
                "Glob",
                "WebSearch",
                "WebFetch",
                "mcp__linear__get_issue",
            ];
            assert_eq!(shown, reads.contains(name), "{name}");
            if !shown {
                assert_eq!(events[0]["code"], "readOnly");
                assert_eq!(
                    played.written[0]["response"]["response"]["behavior"],
                    "deny"
                );
            }
        }
    }
}

#[test]
fn a_plan_reaches_the_user_and_is_never_started() {
    let mut played = started();
    let plan = "Intro\n\n## Rename the flag\n\nDo it.";
    let events = played.json(ask("ExitPlanMode", json!({ "plan": plan }), json!({})));
    assert_eq!(
        events,
        [
            json!({ "kind": "item", "item": { "type": "plan", "id": "t", "title": "Rename the flag",
            "markdown": plan, "state": "ready", "missingPaths": [] } })
        ]
    );
    let answer = &played.written[0]["response"]["response"];
    assert_eq!(answer["behavior"], "deny");
    assert_eq!(
        answer["message"],
        "The plan is with the user in GitDesktop. Don't start on it. End your turn now and wait \
         for their reply."
    );
    let untitled = played.json(ask("ExitPlanMode", json!({ "plan": "Do it." }), json!({})));
    assert_eq!(untitled[0]["item"]["title"], "Plan");
    assert_eq!(
        played.json(ask("EnterPlanMode", json!({}), json!({}))),
        [] as [Value; 0]
    );
    let answer = &played.written[2]["response"]["response"];
    assert_eq!(
        answer,
        &json!({ "behavior": "deny", "message": "Plan in your reply instead." })
    );
}

#[test]
fn a_request_nobody_knows_is_answered_too() {
    let mut played = started();
    for subtype in ["elicitation", "future_thing"] {
        played.json(json!({ "type": "control_request", "request_id": "r", "request": { "subtype": subtype } }));
    }
    let answers: Vec<_> = played
        .written
        .iter()
        .map(|message| &message["response"])
        .collect();
    assert_eq!(answers[0]["response"], json!({ "action": "decline" }));
    assert_eq!(answers[1]["subtype"], "error");
}

#[test]
fn a_kind_of_request_nobody_knows_is_noted_once() {
    let mut played = started();
    let request = |subtype: &str| json!({ "type": "control_request", "request_id": "r", "request": { "subtype": subtype } });
    let mut notes = |subtype: &str| played.json(request(subtype)).len();
    assert_eq!(
        [
            "future_a",
            "future_a",
            "elicitation",
            "future_b",
            "future_a",
            "elicitation"
        ]
        .map(&mut notes),
        [1, 0, 1, 1, 0, 0]
    );
    assert_eq!(played.written.len(), 6, "each one is still answered");
}

#[test]
fn an_attached_file_is_read_without_asking() {
    let mut played = started();
    let path = PathBuf::from("/attachments/a1");
    played.mapper.allow_read("u1", vec![path]);
    let read = |path: &str| ask("Read", json!({ "file_path": path }), json!({}));
    assert_eq!(played.json(read("/attachments/a1")), [] as [Value; 0]);
    let answer = &played.written[0]["response"]["response"];
    assert_eq!(
        answer,
        &json!({ "behavior": "allow", "updatedInput": { "file_path": "/attachments/a1" } })
    );
    assert_eq!(
        asked(&mut played, read("/attachments/a2"))["action"],
        "other"
    );
    let write = ask(
        "Write",
        json!({ "file_path": "/attachments/a1" }),
        json!({}),
    );
    assert_eq!(asked(&mut played, write)["action"], "edit");
}

/// A file may be read while a message that brought it was sent and isn't known to be lost.
#[test]
fn a_file_goes_with_the_message_that_brought_it() {
    let stops = || json!({ "do": "interrupt", "ids": ["i1"] });
    let rows: Vec<(&str, &str, Vec<Value>, bool)> = vec![
        ("held back", "u1", vec![hook_says(), zero(&["u1"])], false),
        (
            "held back, and stopped",
            "u1",
            vec![hook_says(), stops(), aborted(&["u1"])],
            false,
        ),
        ("ended ahead of the model", "u1", vec![zero(&["u1"])], false),
        (
            "taken out of the queue",
            "u1",
            vec![stops(), cancelled(&["u1"])],
            false,
        ),
        (
            "a steer refused in the turn",
            "s",
            vec![sends("s"), life("s", "completed"), hook_says()],
            false,
        ),
        (
            "a steer refused in front of ours",
            "s",
            vec![sends("s"), hook_says(), zero(&["s"])],
            false,
        ),
        (
            "a steer refused after the turn",
            "s",
            vec![sends("s"), answers(&["u1"]), hook_says(), zero(&["s"])],
            false,
        ),
        (
            "a steer that ended ahead of the model",
            "s",
            vec![sends("s"), answers(&["u1"]), zero(&["s"])],
            false,
        ),
        (
            "a steer taken out of the queue",
            "s",
            vec![sends("s"), stops(), cancelled(&["s"])],
            false,
        ),
        ("sent", "u1", vec![], true),
        ("answered", "u1", vec![answers(&["u1"])], true),
        (
            "stopped before an answer",
            "u1",
            vec![stops(), aborted(&["u1"])],
            true,
        ),
        (
            "ours, whose steer is refused",
            "u1",
            vec![sends("s"), hook_says(), zero(&["s"])],
            true,
        ),
        (
            "a steer that still waits",
            "s",
            vec![sends("s"), answers(&["u1"])],
            true,
        ),
        (
            "a steer that was read",
            "s",
            vec![sends("s"), replayed("s"), answers(&["u1", "s"])],
            true,
        ),
    ];
    let file = PathBuf::from("/attachments/a1");
    let read = ask("Read", json!({ "file_path": file }), json!({}));
    for (name, brings, frames, stays) in rows {
        for by_another in [false, true] {
            let mut played = started();
            if by_another {
                played.mapper.allow_read("before", vec![file.clone()]);
            }
            played.mapper.allow_read(brings, vec![file.clone(); 2]);
            for frame in &frames {
                match frame.get("do") {
                    Some(_) => played.act(frame),
                    None => _ = played.json(frame.clone()),
                }
            }
            let before = played.written.len();
            let events = played.json(read.clone());
            let answers = played.written[before..].iter();
            let answers = answers.map(|answer| &answer["response"]["response"]["behavior"]);
            let answers: Vec<_> = answers.map(|told| told.as_str().unwrap()).collect();
            let asks = events.iter().any(|event| event["kind"] == "request");
            let expected = match stays || by_another {
                true => (vec!["allow"], false),
                false => (vec![], true),
            };
            assert_eq!((answers, asks), expected, "{name}, {by_another}");
        }
    }
}

// ----------------------------------------------------------------- questions

fn questions() -> Value {
    json!({ "questions": [
        { "question": "Which?", "header": "H", "multiSelect": true, "options": [
            { "label": "Tabs (Recommended)", "description": "Wide" }, { "label": "Spaces" },
            { "label": "Both (Recommended)" }, { "label": "Both" }] },
        { "question": "Why?", "options": [] }] })
}

#[test]
fn a_question_shows_every_option() {
    let request = asked(
        &mut started(),
        ask("AskUserQuestion", questions(), json!({})),
    );
    assert_eq!(request.get("flagged"), None);
    assert_eq!(
        request,
        json!({ "type": "question", "id": "r", "turnId": "", "itemId": "t", "at": NOW, "blocking": true,
            "questions": [
                { "id": "0", "text": "Which?", "multi": true, "allowText": true, "options": [
                    { "label": "Tabs", "detail": "Wide", "recommended": true },
                    { "label": "Spaces", "recommended": false },
                    // Without its ending it would read like the next one.
                    { "label": "Both (Recommended)", "recommended": true },
                    { "label": "Both", "recommended": false }] },
                { "id": "1", "text": "Why?", "multi": false, "allowText": true, "options": [] }] })
    );
}

#[test]
fn answers_go_back_in_the_clis_own_words() {
    let reply = |frame: Value, reply: Reply| {
        let mut played = Played::new(setup());
        played.json(frame);
        played.json(ask("AskUserQuestion", questions(), json!({})));
        let answer = answer_of(played.mapper.reply("r", &reply).unwrap());
        assert_eq!(answer["behavior"], "allow");
        let input = &answer["updatedInput"];
        assert_eq!(input["questions"], questions()["questions"]);
        (input["answers"].clone(), input["annotations"].clone())
    };
    let answers = |answers: &[(&str, &[&str], Option<&str>)]| Reply::Answer {
        answers: answers
            .iter()
            .map(|(id, labels, text)| Answer {
                question_id: id.to_string(),
                labels: labels.iter().map(|label| label.to_string()).collect(),
                text: text.map(String::from),
            })
            .collect(),
    };
    let skipped = "The user skipped this question";
    let mark = json!({ "unanswered": "skipped" });
    assert_eq!(
        reply(
            init(),
            answers(&[
                ("0", &["Tabs", "Both"], None),
                ("1", &[], Some(" because "))
            ])
        ),
        (
            json!({ "Which?": "Tabs (Recommended), Both", "Why?": "because" }),
            Value::Null
        )
    );
    assert_eq!(
        reply(init(), answers(&[("0", &["Spaces"], Some("mostly"))])),
        (
            json!({ "Which?": "Spaces, mostly", "Why?": skipped }),
            json!({ "Why?": mark })
        )
    );
    let all = json!({ "Which?": skipped, "Why?": skipped });
    assert_eq!(
        reply(init(), Reply::Skip),
        (all.clone(), json!({ "Which?": mark, "Why?": mark }))
    );
    // A CLI that can't tell a skip from an answer gets the words alone.
    let old = json!({ "type": "system", "subtype": "init", "session_id": "s" });
    assert_eq!(reply(old, Reply::Skip), (all, Value::Null));
}

#[test]
fn a_reply_of_the_wrong_kind_leaves_the_request_open() {
    let mut played = started();
    played.json(ask("AskUserQuestion", questions(), json!({})));
    assert!(played
        .mapper
        .reply("r", &approve(tools::ALLOW_ONCE))
        .is_err());
    assert!(played.mapper.reply("r", &Reply::Unknown).is_err());
    assert!(played.mapper.reply("r", &Reply::Skip).unwrap().is_some());
    played.json(ask("Bash", json!({ "command": "x" }), json!({})));
    let answers = Reply::Answer {
        answers: Vec::new(),
    };
    assert!(played.mapper.reply("r", &answers).is_err());
    assert!(played.mapper.reply("r", &Reply::Unknown).is_err());
}

// ----------------------------------------------------------------- launch flags

fn settings(access: Access, permission: Permission) -> TurnSettings {
    TurnSettings {
        model: String::new(),
        effort: String::new(),
        access,
        permission,
        cwd: PathBuf::from("/work"),
        mcp: Vec::new(),
        kept: Default::default(),
    }
}

fn server(name: &str) -> ResolvedMcp {
    let spec = json!({ "id": name, "name": name, "transport": "stdio", "command": "x" });
    ResolvedMcp(serde_json::from_value(spec).unwrap())
}

const ACCESSES: [Access; 3] = [Access::Research, Access::Plan, Access::Edit];
const PERMISSIONS: [Permission; 4] = [
    Permission::AskAll,
    Permission::EditFreely,
    Permission::Auto,
    Permission::Full,
];

#[test]
fn launch_flags_hold_each_access_and_permission() {
    let always = "-p --input-format stream-json --output-format stream-json --verbose \
                  --include-partial-messages --replay-user-messages --permission-prompt-tool stdio \
                  --strict-mcp-config --tools";
    let edit_tools = "Read,Grep,Glob,LSP,Edit,Write,NotebookEdit,Bash,PowerShell,Monitor,TaskStop,\
                      WebSearch,WebFetch,Agent,Skill,AskUserQuestion,ToolSearch,ListMcpResourcesTool,\
                      ReadMcpResourceTool,TaskCreate,TaskUpdate,TaskGet,TaskList";
    for access in ACCESSES {
        for permission in PERMISSIONS {
            let rest = match (access, permission) {
                (Access::Research, _) => {
                    "Read,Grep,Glob,WebSearch,WebFetch,AskUserQuestion --setting-sources user \
                     --permission-mode default --allowedTools WebSearch,WebFetch"
                        .to_string()
                }
                (Access::Plan, _) => "Read,Grep,Glob,AskUserQuestion --setting-sources user \
                                      --permission-mode default"
                    .to_string(),
                (_, Permission::AskAll) => format!("{edit_tools} --permission-mode default"),
                (_, Permission::EditFreely) => {
                    format!("{edit_tools} --permission-mode acceptEdits")
                }
                (_, Permission::Auto) => format!("{edit_tools} --permission-mode auto"),
                (_, _) => format!("{edit_tools} --permission-mode bypassPermissions"),
            };
            let expected = format!("{always} {rest} --thinking-display summarized");
            let args = launch_args(&settings(access, permission), Start::New, None, &[]).unwrap();
            assert_eq!(args.join(" "), expected, "{access:?} {permission:?}");
            assert!(args.iter().all(|arg| !arg.contains("skip-permissions")));
        }
    }
}

/// The names are the ones `places` guards for the agents whose edits the driver answers.
#[test]
fn a_session_that_edits_is_told_which_files_to_ask_about() {
    use crate::live::places::{guarded_names, Hooks};
    let rules = |hooks: Hooks| super::protocol::ask_rules(&hooks);
    let plain = rules(Hooks::Elsewhere);
    assert_eq!(plain.len(), 2 * guarded_names().count());
    for name in [".husky", ".codex", "opencode.json", ".github/hooks"] {
        for rule in [format!("Edit(**/{name})"), format!("Edit(**/{name}/**)")] {
            assert!(plain.contains(&rule), "{rule}");
        }
    }
    // A name can hold what a rule reads as a pattern, or as its own end.
    let own = rules(Hooks::Inside("tools/my hooks (old) [1]".into()));
    let of_hooks = [
        "Edit(**/tools/my hooks ?old? ?1?)",
        "Edit(**/tools/my hooks ?old? ?1?/**)",
    ];
    assert_eq!(own[plain.len()..], of_hooks);
    for hooks in [Hooks::Unknown, Hooks::Inside(String::new())] {
        assert_eq!(rules(hooks)[plain.len()..], ["Edit(**)"]);
    }

    let ask = ["Edit(**/.husky)".to_string()];
    let wanted = json!({ "permissions": { "ask": ask } });
    for access in ACCESSES {
        for permission in PERMISSIONS {
            let settings = settings(access, permission);
            let args = launch_args(&settings, Start::Resume("s1"), None, &ask).unwrap();
            let at = args.iter().position(|arg| arg == "--settings");
            let given = at.map(|at| serde_json::from_str::<Value>(&args[at + 1]).unwrap());
            // At Never asks a rule would ask all the same, and at Auto ahead of Claude's own
            // check.
            let levels = [Permission::AskAll, Permission::EditFreely];
            let guards = access == Access::Edit && levels.contains(&permission);
            assert_eq!(
                given,
                guards.then(|| wanted.clone()),
                "{access:?} {permission:?}"
            );
        }
    }
}

/// Rules given at the start hold for good, so a process started with them only moves between
/// the levels they are for. Every other one gets them by a message.
#[test]
fn each_start_reaches_the_levels_it_can() {
    use Permission::{AskAll, Auto, EditFreely, Full};
    let ask = ["Edit(**/.husky)".to_string()];
    let steps = |started, from, to| -> Option<Vec<String>> {
        let at = |permission| settings(Access::Edit, permission);
        let started = Started::with(&at(started));
        let steps = changes(&at(from), &at(to), started, &ask).unwrap()?;
        let told = |step: &Step| match step {
            Step::AskAbout(rules) => format!("{} rules", rules.len()),
            Step::Permission(_, mode) => mode.to_string(),
            other => format!("{other:?}"),
        };
        Some(steps.iter().map(told).collect())
    };
    let between = [
        (AskAll, EditFreely, "acceptEdits"),
        (EditFreely, AskAll, "default"),
    ];
    for started in PERMISSIONS {
        for (from, to, mode) in between {
            assert_eq!(
                steps(started, from, to),
                Some(vec![mode.into()]),
                "{started:?}"
            );
        }
    }
    for started in [AskAll, EditFreely] {
        for from in [AskAll, EditFreely] {
            for to in [Auto, Full] {
                assert_eq!(
                    steps(started, from, to),
                    None,
                    "{started:?} {from:?} {to:?}"
                );
            }
        }
    }
    for started in [Auto, Full] {
        for (from, mode) in [(Auto, "auto"), (Full, "bypassPermissions")] {
            if (started, from) == (Auto, Full) {
                continue;
            }
            for (to, strict) in [(AskAll, "default"), (EditFreely, "acceptEdits")] {
                let there = vec!["1 rules".to_string(), strict.into()];
                assert_eq!(
                    steps(started, from, to),
                    Some(there),
                    "{started:?} {from:?}"
                );
                let back = vec![mode.to_string(), "0 rules".into()];
                assert_eq!(steps(started, to, from), Some(back), "{started:?} {to:?}");
            }
        }
        for from in [AskAll, EditFreely, Auto] {
            let is_offered = steps(started, from, Full).is_some();
            assert_eq!(is_offered, started == Full, "{started:?} {from:?}");
        }
    }
    assert_eq!(steps(Full, Full, Auto), Some(vec!["auto".into()]));
    assert_eq!(
        steps(Full, Auto, Full),
        Some(vec!["bypassPermissions".into()])
    );
    let sent = Step::AskAbout(ask.to_vec()).request();
    let settings = json!({ "permissions": { "ask": ask } });
    assert_eq!(
        sent,
        json!({ "subtype": "apply_flag_settings", "settings": settings })
    );
}

#[test]
fn an_unknown_setting_starts_nothing() {
    for permission in PERMISSIONS {
        let settings = settings(Access::Unknown, permission);
        assert!(launch_args(&settings, Start::New, None, &[]).is_err());
    }
    for access in ACCESSES {
        let settings = settings(access, Permission::Unknown);
        assert!(launch_args(&settings, Start::New, None, &[]).is_err());
    }
}

#[test]
fn optional_flags_follow_the_settings() {
    let with = |access: Access, start: Start<'_>, appended: Option<&str>| {
        let settings = TurnSettings {
            model: " opus ".into(),
            effort: "high".into(),
            mcp: vec![server("linear"), server("sentry")],
            ..settings(access, Permission::AskAll)
        };
        launch_args(&settings, start, appended, &[]).unwrap()
    };
    let after = |args: &[String], flag: &str| {
        let at = args.iter().position(|arg| arg == flag)?;
        args.get(at + 1).cloned()
    };
    let research = with(Access::Research, Start::New, Some("Be kind.\nTwice."));
    assert_eq!(after(&research, "--model").as_deref(), Some("opus"));
    assert_eq!(after(&research, "--effort").as_deref(), Some("high"));
    let tools = after(&research, "--tools").unwrap();
    assert!(
        tools.ends_with("AskUserQuestion,mcp__linear,mcp__sentry"),
        "{tools}"
    );
    assert_eq!(
        after(&research, "--append-system-prompt").as_deref(),
        Some("Be kind.\nTwice.")
    );
    let plan = with(Access::Plan, Start::Resume("s1"), Some("dropped"));
    assert_eq!(after(&plan, "--resume").as_deref(), Some("s1"));
    assert!(!plan.contains(&"--append-system-prompt".to_string()));
    let edit = with(Access::Edit, Start::New, None);
    assert_eq!(after(&edit, "--allowedTools"), None);

    let copy = |through: Option<&'static str>| {
        let args = with(
            Access::Edit,
            Start::Copy {
                from: "s1",
                through,
            },
            None,
        );
        let at = args.iter().position(|arg| arg == "--resume").unwrap();
        args[at..].join(" ")
    };
    assert_eq!(
        copy(Some("m9")),
        "--resume s1 --resume-session-at m9 --fork-session"
    );
    assert_eq!(copy(None), "--resume s1 --fork-session");
}

/// A server's tool asks at every access level: the flag that lets one exist is not the flag
/// that lets it run.
#[test]
fn no_launch_names_a_server_among_the_allowed_tools() {
    for access in ACCESSES {
        for permission in PERMISSIONS {
            let settings = TurnSettings {
                mcp: vec![server("linear"), server("sentry")],
                ..settings(access, permission)
            };
            for start in [Start::New, Start::Resume("s1")] {
                let args = launch_args(&settings, start, None, &[]).unwrap();
                let naming: Vec<_> = args
                    .iter()
                    .enumerate()
                    .filter(|(_, arg)| arg.contains("linear") || arg.contains("sentry"))
                    .map(|(at, _)| args[at - 1].as_str())
                    .collect();
                let expected: &[&str] = match access {
                    Access::Edit => &[],
                    _ => &["--tools"],
                };
                assert_eq!(naming, expected, "{access:?} {permission:?}");
            }
        }
    }
}

fn launch(program: &str) -> Launch {
    Launch {
        program: PathBuf::from(program),
        args: Vec::new(),
        env: Vec::new(),
        cwd: PathBuf::new(),
        container: None,
    }
}

#[test]
fn instructions_stay_off_a_command_line_that_cant_hold_them() {
    let can = |program: &str, text: &str| protocol::can_append(&launch(program), text);
    assert!(can("claude.exe", "a\nb"));
    assert!(can("/usr/local/bin/claude", "a\nb"));
    assert!(!can("claude.cmd", "a"));
    assert!(!can("claude.BAT", "a"));
    assert!(!can("claude.exe", &"x".repeat(16_001)));
}

#[test]
fn a_cli_of_unknown_version_promises_nothing() {
    assert!(!preview(Agent::Claude, None, Access::Edit, Asker::Engine).live);
}

#[test]
fn versions_compare_by_number() {
    for (version, live) in [
        ("2.1.295 (Claude Code)", false),
        ("2.1.296", true),
        ("2.1.354 (Claude Code)", true),
        ("2.2.0", true),
        ("3.0.0-beta.1", true),
        ("1.9.999", false),
        ("", false),
        ("claude", false),
        ("2.1", false),
    ] {
        assert_eq!(supports_live(version), live, "{version}");
        assert_eq!(
            preview(Agent::Claude, Some(version), Access::Edit, Asker::Page).live,
            live,
            "{version}"
        );
    }
}

// ----------------------------------------------------------------- messages

#[test]
fn a_message_goes_out_as_written() {
    let message = protocol::user_message("u", vec![protocol::text_block("/clear @file")]);
    assert_eq!(
        message,
        json!({ "type": "user", "message": { "role": "user", "content": [
            { "type": "text", "text": "/clear @file" }] },
            "parent_tool_use_id": null, "uuid": "u", "client_composed": true })
    );
    assert_eq!(protocol::copy_message("u")["shouldQuery"], false);
}

#[test]
fn a_file_goes_in_by_what_it_holds() {
    let kind = |bytes: &[u8]| {
        let block = protocol::attachment_block("a1", bytes)?;
        let mime = block["source"]["media_type"]
            .as_str()
            .unwrap_or("")
            .to_string();
        Some((block["type"].as_str().unwrap().to_string(), mime))
    };
    let image = |mime: &str| Some(("image".to_string(), mime.to_string()));
    assert_eq!(kind(b"\x89PNG\r\n\x1a\nrest"), image("image/png"));
    assert_eq!(kind(b"\xff\xd8\xff\xe0"), image("image/jpeg"));
    assert_eq!(kind(b"GIF89a"), image("image/gif"));
    assert_eq!(kind(b"RIFF\x01\x02\x03\x04WEBPVP8"), image("image/webp"));
    assert_eq!(
        kind(b"%PDF-1.7"),
        Some(("document".into(), "application/pdf".into()))
    );
    let text = protocol::attachment_block("notes.txt", "héllo".as_bytes()).unwrap();
    assert_eq!(
        text,
        json!({ "type": "text", "text": "Attached file notes.txt:\nhéllo" })
    );
    assert_eq!(kind(b"RIFF\x01\x02\x03\x04WAVE\x00"), None);
    assert_eq!(kind(b"a\0b"), None);
    assert_eq!(kind(b"\xff\xfe"), None, "not UTF-8");
    assert!(kind(&vec![b'a'; 256 * 1024]).is_some());
    assert_eq!(kind(&vec![b'a'; 256 * 1024 + 1]), None);
    let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
    png.resize(3_932_160, 0);
    assert!(kind(&png).is_some());
    png.push(0);
    assert_eq!(kind(&png), None);
}

#[tokio::test]
async fn a_file_that_cant_be_read_stops_the_message() {
    let folder = tempfile::tempdir().unwrap();
    let text = folder.path().join("a1");
    let binary = folder.path().join("a2");
    std::fs::write(&text, "hi").unwrap();
    std::fs::write(&binary, [0u8, 1]).unwrap();
    let paths = [text.clone(), binary.clone()];
    let (blocks, by_path) = super::process::attachments(&paths).await.unwrap();
    assert_eq!(blocks[0], protocol::text_block("Attached file a1:\nhi"));
    let line = format!("Attached file: {}", binary.display());
    assert_eq!(blocks[1], protocol::text_block(&line));
    assert_eq!(by_path, [binary]);
    let missing = [text, folder.path().join("a3")];
    for unreadable in [missing.to_vec(), vec![folder.path().into()]] {
        let error = super::process::attachments(&unreadable).await.unwrap_err();
        assert_eq!(error.to_string(), "An attached file couldn't be read.");
    }
}

// ----------------------------------------------------------------- settings changes

#[test]
fn a_change_reaches_a_running_process_where_it_can() {
    use Permission::{AskAll, Auto, EditFreely, Full};
    let from = settings(Access::Edit, EditFreely);
    let started = Started::with(&from);
    let to = |change: fn(&mut TurnSettings)| {
        let mut next = from.clone();
        change(&mut next);
        next
    };
    let steps = |next: &TurnSettings| {
        let steps = changes(&from, next, started, &[]).unwrap()?;
        Some(steps.iter().map(Step::request).collect::<Vec<_>>())
    };
    assert_eq!(steps(&from), Some(Vec::new()));
    for reopen in [
        to(|s| s.access = Access::Plan),
        to(|s| s.cwd = "/other".into()),
        to(|s| s.mcp = vec![server("linear")]),
        to(|s| s.permission = Full),
        to(|s| s.permission = Auto),
        // A live change beside one that isn't sends nothing.
        to(|s| (s.model, s.access) = ("opus".into(), Access::Plan)),
    ] {
        assert_eq!(steps(&reopen), None, "{reopen:?}");
    }
    let mode = |mode: &str| json!({ "subtype": "set_permission_mode", "mode": mode });
    let model = |model: &str| json!({ "subtype": "set_model", "model": model });
    assert_eq!(
        steps(&to(|s| s.permission = AskAll)),
        Some(vec![mode("default")])
    );
    assert_eq!(
        steps(&to(|s| s.model = "opus".into())),
        Some(vec![model("opus")])
    );
    let effort = |level: Value| json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": level } });
    assert_eq!(
        steps(&to(|s| s.effort = "high".into())),
        Some(vec![effort(json!("high"))])
    );

    let named = TurnSettings {
        model: "opus".into(),
        effort: "high".into(),
        ..from.clone()
    };
    let back = changes(&named, &from, started, &[]).unwrap().unwrap();
    let back: Vec<_> = back.iter().map(Step::request).collect();
    assert_eq!(back, [model("default"), effort(Value::Null)]);

    // A process that was started at Never asks may go back to it.
    let full = settings(Access::Edit, Full);
    let back = changes(&from, &full, Started::with(&full), &[]).unwrap();
    assert_eq!(back.unwrap().len(), 2);
    // A model switch can end auto mode, so it is set again.
    let auto = settings(Access::Edit, Auto);
    let next = TurnSettings {
        model: "opus".into(),
        ..auto.clone()
    };
    let again = changes(&auto, &next, Started::with(&auto), &[]).unwrap();
    assert_eq!(again.unwrap().len(), 2);
    // At plan access every permission is the same mode.
    let plan = settings(Access::Plan, AskAll);
    let next = settings(Access::Plan, Full);
    let none = changes(&plan, &next, Started::with(&plan), &[]).unwrap();
    assert_eq!(none, Some(Vec::new()));
    assert!(changes(
        &from,
        &settings(Access::Edit, Permission::Unknown),
        started,
        &[]
    )
    .is_err());
}

#[test]
fn the_newest_reported_mode_is_the_one_that_counts() {
    let mut played = Played::new(setup());
    assert!(
        !played.mapper.mode_drifted("auto"),
        "nothing was reported yet"
    );
    played.json(answer_naming("current_permission_mode", "auto"));
    assert_eq!(played.mapper.reported_mode(), Some("auto"));
    assert!(!played.mapper.mode_drifted("auto"));
    let mode = |mode: &str| json!({ "type": "system", "subtype": "status", "status": null, "permissionMode": mode });
    played.json(mode("default"));
    assert!(played.mapper.mode_drifted("auto"));
    played.json(mode("auto"));
    assert!(!played.mapper.mode_drifted("auto"));
    played.json(mode("manual"));
    assert!(!played.mapper.mode_drifted("default"), "its other name");

    // Answers and reports count in the order of their lines.
    let (answer, report) = (answer_naming("mode", "default"), mode("acceptEdits"));
    for (first, then, newest) in [
        (&answer, &report, "acceptEdits"),
        (&report, &answer, "default"),
    ] {
        played.json(first.clone());
        played.json(then.clone());
        assert_eq!(played.mapper.reported_mode(), Some(newest));
    }
    let mut refusal = answer_naming("mode", "auto");
    refusal["response"]["subtype"] = json!("error");
    played.json(refusal);
    assert_eq!(played.mapper.reported_mode(), Some("default"));
}

#[test]
fn auto_is_offered_only_for_a_model_that_has_it() {
    let models = json!([
        { "value": "default", "resolvedModel": "claude-opus-5-6", "supportsAutoMode": true },
        { "value": "haiku", "resolvedModel": "claude-haiku-5-5", "supportsAutoMode": false },
        { "value": "old" }]);
    let takes = |model: &str| protocol::model_takes_auto(&models, model);
    assert_eq!(
        ["", "default", "claude-opus-5-6", "haiku", "old", "unlisted"].map(takes),
        [true, true, true, false, false, false]
    );
    assert!(takes(" claude-opus-5-6 "), "typed with spaces");
    assert_eq!(
        protocol::auto_models(&models),
        ["default", "claude-opus-5-6"]
    );
    // A name under two entries counts as the first one says, for the list too.
    let twice = json!([
        { "value": "default", "resolvedModel": "a", "supportsAutoMode": false },
        { "value": "a", "resolvedModel": "b", "supportsAutoMode": true },
    ]);
    assert_eq!(protocol::auto_models(&twice), ["b"]);
    assert!(!protocol::model_takes_auto(&twice, "a"));
    for none in [Value::Null, json!([])] {
        assert_eq!(protocol::auto_models(&none), [] as [String; 0]);
        assert!(!protocol::model_takes_auto(&none, ""));
    }
}

#[test]
fn what_is_known_about_auto_is_said_beside_the_levels() {
    use Permission::{AskAll, Auto as AtAuto, EditFreely, Full};
    let (three, four) = (
        [AskAll, EditFreely, Full],
        [AskAll, EditFreely, AtAuto, Full],
    );
    let name = || vec!["default".to_string()];
    for (auto, permissions, models, pending, note) in [
        (Auto::For(name()), &four[..], Some(name()), false, None),
        (
            Auto::For(Vec::new()),
            &three[..],
            None,
            false,
            Some("None of this Claude Code's models can run at Auto."),
        ),
        (
            Auto::Unasked,
            &four[..],
            None,
            false,
            Some("GitDesktop doesn't know yet whether Claude can run at Auto here."),
        ),
        (
            Auto::Asking,
            &three[..],
            None,
            true,
            Some("GitDesktop is still checking whether Claude can run at Auto here."),
        ),
        (
            Auto::Unread,
            &three[..],
            None,
            false,
            Some("GitDesktop couldn't check whether Claude can run at Auto here."),
        ),
        (Auto::Moot, &three[..], None, false, None),
    ] {
        let can = super::capabilities(Access::Edit, true, auto.clone(), false, false);
        assert_eq!(can.permissions, permissions, "{auto:?}");
        assert_eq!(
            (can.auto_models, can.auto_pending),
            (models, pending),
            "{auto:?}"
        );
        let told = can.notes.iter().find(|note| note.feature == "auto");
        assert_eq!(told.map(|note| note.text.as_str()), note, "{auto:?}");
    }
    assert_eq!(Auto::of(&Value::Null), Auto::Unread, "no list is no answer");
    assert_eq!(Auto::of(&json!([])), Auto::For(Vec::new()));
}

#[test]
fn every_missing_feature_has_its_sentence() {
    for access in ACCESSES {
        for on_host in [true, false] {
            let capabilities =
                super::capabilities(access, on_host, Auto::For(Vec::new()), true, true);
            let told = |feature: &str| {
                capabilities
                    .notes
                    .iter()
                    .any(|note| note.feature == feature)
            };
            let wire = serde_json::to_value(&capabilities).unwrap();
            for (feature, value) in wire.as_object().unwrap() {
                let missing =
                    *value == json!(false) || *value == json!({ "images": false, "files": false });
                // The next message reopens the connection by itself, and GitDesktop drives goals
                // for every agent.
                let silent = matches!(feature.as_str(), "accessLive" | "goal");
                assert_eq!(told(feature), missing && !silent, "{access:?} {feature}");
            }
            assert!(told("auto"));
        }
    }
}

/// Writes `files` into a new folder.
fn tree(files: &[(&str, &str)]) -> tempfile::TempDir {
    let folder = tempfile::tempdir().unwrap();
    for (path, text) in files {
        let path = folder.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    folder
}

#[test]
fn own_rules_are_found_wherever_claude_reads_them() {
    let allow = r#"{ "permissions": { "allow": ["Bash(npm *)"] } }"#;
    let hooks = r#"{ "hooks": { "PreToolUse": [{}] } }"#;
    let skill = "---\nname: x\nallowed-tools: Bash(git *)\n---\nText";
    // Past what is read of a file.
    let long = format!(
        "---\nname: {}\nallowed-tools: Bash(*)\n---\n",
        "x".repeat(70_000)
    );
    let long = long.as_str();
    let body = format!("---\nname: x\n---\n{}", "x".repeat(70_000));
    let body = body.as_str();
    let nothing =
        r#"{ "permissions": { "allow": [], "deny": ["Read"] }, "hooks": {}, "model": "x" }"#;
    for (path, text, found) in [
        ("user/settings.json", allow, true),
        ("user/settings.json", hooks, true),
        ("user/settings.json", nothing, false),
        (
            "user/settings.json",
            r#"{ "apiKeyHelper": "get-key" }"#,
            true,
        ),
        (
            "user/settings.json",
            r#"{ "enabledPlugins": { "a@b": true } }"#,
            true,
        ),
        (
            "user/settings.json",
            r#"{ "enabledPlugins": { "a@b": false } }"#,
            false,
        ),
        ("user/settings.json", r#"{ "enabledPlugins": {} }"#, false),
        (
            "user/settings.json",
            r#"{ "sandbox": { "enabled": true, "autoAllowBashIfSandboxed": true } }"#,
            true,
        ),
        (
            "user/settings.json",
            r#"{ "sandbox": { "enabled": true } }"#,
            true,
        ),
        (
            "user/settings.json",
            r#"{ "sandbox": { "autoAllowBashIfSandboxed": true } }"#,
            true,
        ),
        (
            "user/settings.json",
            r#"{ "sandbox": { "enabled": true, "autoAllowBashIfSandboxed": false } }"#,
            false,
        ),
        (
            "user/settings.json",
            r#"{ "sandbox": { "enabled": false } }"#,
            false,
        ),
        ("user/settings.json", "[]", true),
        ("user/skills/deploy/SKILL.md", skill, true),
        ("user/commands/deploy.md", skill, true),
        (
            "repo/app/.claude/settings.json",
            r#"{ "apiKeyHelper": "./key.sh" }"#,
            true,
        ),
        (
            "repo/app/.claude/settings.local.json",
            r#"{ "enabledPlugins": { "a@b": true } }"#,
            true,
        ),
        ("repo/app/.claude/skills/deploy/SKILL.md", long, true),
        ("repo/app/.claude/skills/deploy/SKILL.md", body, false),
        ("user/settings.json", "{ not JSON", true),
        ("user/settings.json/a-folder", "", true),
        ("repo/app/.claude/settings.json", allow, true),
        ("repo/app/.claude/settings.json", nothing, false),
        ("repo/app/.claude/settings.local.json", hooks, true),
        ("repo/app/.claude/skills/deploy/SKILL.md", skill, true),
        (
            "repo/app/.claude/skills/deploy/SKILL.md",
            "---\nname: x\n---\nallowed-tools: x",
            false,
        ),
        ("repo/app/.claude/skills/deploy/notes.md", skill, false),
        ("repo/app/.claude/commands/web/deploy.md", skill, true),
        ("repo/app/.claude/commands/deploy.txt", skill, false),
        // The repository's root is above the session's folder.
        ("repo/.claude/skills/deploy/SKILL.md", skill, true),
        ("repo/.claude/settings.local.json", allow, true),
        // Claude reads this one in the session's own folder only.
        ("repo/.claude/settings.json", allow, false),
        ("repo/app/web/.claude/settings.json", allow, false),
        (".claude/settings.local.json", allow, false),
    ] {
        let folder = tree(&[("repo/.git/HEAD", ""), ("repo/app/a.txt", ""), (path, text)]);
        let at = |name: &str| folder.path().join(name);
        let (cwd, user) = (at("repo/app"), at("user"));
        let text = &text[..text.len().min(200)];
        let edits = own_rules::may_skip_asking(Some(&cwd), Some(&user));
        assert_eq!(edits, found, "at Edit, {path}: {text}");
        // A session that only reads loads nothing of the repository's.
        let reads = own_rules::may_skip_asking(None, Some(&user));
        let users = path.starts_with("user/");
        assert_eq!(reads, found && users, "only reading, {path}: {text}");
    }
    let empty = tree(&[]);
    for cwd in [Some(empty.path()), None] {
        assert!(
            own_rules::may_skip_asking(cwd, None),
            "no home to look in: {cwd:?}"
        );
    }
}

#[test]
fn a_worktree_also_takes_its_main_checkouts_rules() {
    let main = tree(&[
        (".git/worktrees/w/commondir", "../..\n"),
        (
            ".claude/settings.local.json",
            r#"{ "hooks": { "Stop": [{}] } }"#,
        ),
    ]);
    let admin = main.path().join(".git/worktrees/w");
    let pointer = format!("gitdir: {}\n", admin.display());
    let worktree = tree(&[(".git", &pointer)]);
    let user = main.path().join("nobody");
    let edits = || own_rules::may_skip_asking(Some(worktree.path()), Some(&user));
    assert!(edits());
    assert!(!own_rules::may_skip_asking(None, Some(&user)));
    std::fs::remove_file(main.path().join(".claude/settings.local.json")).unwrap();
    assert!(!edits());
}

#[test]
fn only_the_top_of_a_skill_counts() {
    for (text, found) in [
        ("---\nallowed-tools:\n  - Bash\n---", true),
        ("---\r\n\"allowed-tools\": Bash\r\n---\r\n", true),
        ("\u{feff}---\nallowed-tools: Bash\n---", true),
        ("---\nhooks:\n  Stop: []\n---", true),
        ("---\ndisallowed-tools: Bash\n---", false),
        ("---\ndescription: sets allowed-tools\n---", false),
        ("---\ndescription: |\n  allowed-tools: Bash\n---", false),
        ("---\nmetadata:\n  allowed-tools: Bash\n---", false),
        ("---\n---\nallowed-tools: Bash", false),
        ("---\n# only a remark\n---", false),
        // Every spelling of a key that YAML has.
        ("---\n? allowed-tools\n: Bash\n---", true),
        ("---\n{name: x, allowed-tools: Bash}\n---", true),
        ("---\n!!str allowed-tools: Bash\n---", true),
        ("---\n\"allowed\\x2dtools\": Bash\n---", true),
        ("---\n'allowed-tools': Bash\n---", true),
        ("---\nx: &x { allowed-tools: Bash }\n<<: *x\n---", true),
        // Nobody can tell what these hold.
        ("---\nname: x", true),
        ("---\nname: [x\n---", true),
        ("---\nname: a: b\n---", true),
        ("---\n- x\n---", true),
        ("allowed-tools: Bash", false),
        ("", false),
    ] {
        assert_eq!(own_rules::frontmatter_allows(text), found, "{text:?}");
    }
}

#[test]
fn own_rules_are_noted_where_a_command_could_skip_the_question() {
    let edits = "Claude usually doesn't ask about what your own Claude setup or this repository's already allows.";
    let reads = "Claude doesn't ask about what your own Claude setup already allows.";
    let noted = |access: Access, auto: bool, own_rules: bool| -> Vec<String> {
        let models = auto.then(|| "default".to_string()).into_iter().collect();
        let capabilities = super::capabilities(access, true, Auto::For(models), own_rules, false);
        let notes = capabilities.notes.into_iter();
        let words = match access {
            Access::Edit => edits,
            _ => reads,
        };
        let notes = notes.filter(|note| [edits, reads].contains(&note.text.as_str()));
        let said = notes.inspect(|note| assert_eq!(note.text, words));
        said.map(|note| note.feature).collect()
    };
    let all = ["askAll", "editFreely", "auto"];
    assert_eq!(noted(Access::Edit, true, true), all);
    assert_eq!(noted(Access::Edit, false, true), all[..2]);
    assert_eq!(noted(Access::Research, true, true), ["research"]);
    assert_eq!(noted(Access::Plan, true, true), ["plan"]);
    for access in ACCESSES {
        assert_eq!(noted(access, true, false), [] as [String; 0]);
    }
}

// ----------------------------------------------------------------- conversations

#[test]
fn a_copy_reports_its_id_and_nothing_else() {
    let mut mapper = Mapper::new(Setup {
        native_id: Some("old".into()),
        replaces: true,
        resumed: true,
        ..setup()
    });
    let replay = COPY.lines().find(|line| line.contains("isReplay")).unwrap();
    let replay: Value = serde_json::from_str(replay).unwrap();
    mapper.begin_copy(replay["uuid"].as_str().unwrap());
    let mut copied = None;
    for line in COPY.lines() {
        let mapped = mapper.line(line);
        assert_eq!(mapped.events, []);
        copied = copied.or(mapped.copied);
    }
    let id = copied.expect("the copy ended").unwrap();
    assert_eq!(Some(id.as_str()), mapper.conversation());
    assert_ne!(id, "old");
    assert!(mapper.is_idle(), "the same process goes on");
    mapper.begin_turn("next").unwrap();
}

#[test]
fn a_copy_that_fails_gives_no_id() {
    let mut mapper = Mapper::new(setup());
    mapper.begin_copy("c");
    mapper.line(&init().to_string());
    let failed = result(
        json!({ "is_error": true, "num_turns": 0, "result": "No.", "user_message_uuids": ["c"] }),
    );
    assert_eq!(
        mapper.line(&failed.to_string()).copied,
        Some(Err("No.".into()))
    );
}

#[test]
fn a_start_that_fails_says_whether_the_conversation_is_gone() {
    let failure = |line: &str| {
        let mut mapper = Mapper::new(setup());
        assert_eq!(mapper.line(line).events, []);
        mapper.start_failure().cloned().unwrap()
    };
    assert!(failure(RESUME_MISSING.trim()).conversation_missing);
    let mut other: Value = serde_json::from_str(RESUME_MISSING.trim()).unwrap();
    other["startup_failure_reason"] = json!("org_pin_mismatch");
    other["errors"] = json!(["This session was started with another account"]);
    let other = failure(&other.to_string());
    assert!(!other.conversation_missing);
    assert_eq!(other.text, "This session was started with another account");
}

#[test]
fn handed_out_ids_come_back_with_or_without_their_turn() {
    assert_eq!(native("turn-1/toolu_1"), "toolu_1");
    assert_eq!(native("toolu_1"), "toolu_1");
}

// ----------------------------------------------------------------- the process

/// Tells the re-executed test binary which CLI to be; a run without it does nothing.
const FAKE: &str = "GD_TEST_CLAUDE_FAKE";
/// The file the stand-in's background command printed to, and the one it asks to read.
const OUTPUT: &str = "GD_TEST_CLAUDE_OUTPUT";
/// The version it names.
pub(in crate::live) const VERSION: &str = "GD_TEST_CLAUDE_VERSION";
/// The folder where it leaves word of being asked and of its end, and waits for `go`.
const LOOK: &str = "GD_TEST_CLAUDE_LOOK";

/// What it says of a message that a hook of the user's own blocked.
const BLOCKED: &str =
    "UserPromptSubmit operation blocked by hook:\nNot this one\n\nOriginal prompt: blocked";

/// A stand-in for the CLI: this binary, run again with Claude's flags behind a `--`. It
/// answers every message with what it was given: its flags, the control requests it heard
/// (without questions about the size), and the message's blocks.
#[test]
#[ignore = "run by the other tests of this module"]
fn fake_cli() {
    use std::io::{BufRead, Write};
    let Ok(kind) = std::env::var(FAKE) else {
        return;
    };
    let args: Vec<String> = std::env::args().skip_while(|arg| arg != "--").collect();
    let value = |flag: &str| {
        let at = args.iter().position(|arg| arg == flag)?;
        args.get(at + 1).cloned()
    };
    let say = |frame: Value| {
        let mut out = std::io::stdout();
        writeln!(out, "{frame}").unwrap();
        out.flush().unwrap();
    };
    let resumed = value("--resume");
    match kind.as_str() {
        "gone" if resumed.is_some() => {
            say(serde_json::from_str(RESUME_MISSING.trim()).unwrap());
            std::process::exit(1);
        }
        "account" => {
            say(another_account());
            std::process::exit(1);
        }
        "flag" => {
            eprintln!("error: unknown option '--thinking-display'");
            std::process::exit(1);
        }
        _ => {}
    }
    let look = std::env::var_os(LOOK).map(PathBuf::from);
    let copying = args.iter().any(|arg| arg == "--fork-session");
    let id = match resumed.filter(|_| !copying) {
        Some(id) => id,
        None => format!("new-{}", std::process::id()),
    };
    let init = || {
        json!({ "type": "system", "subtype": "init", "session_id": id,
            "capabilities": ["interrupt_cancel_queued_v1"] })
    };
    // As Claude does when its safety check flags a message.
    let switch = |model: &str| {
        say(goes_to(
            model,
            json!({ "scope": "session", "retracted_message_uuids": [] }),
        ));
    };
    let mut heard: Vec<Value> = Vec::new();
    let mut open = None;
    let mut queued: Option<Value> = None;
    let mut last_words = None;
    let mut asks: Option<(Value, bool)> = None;
    let mut asks_late = false;
    let gives_up = |uuid: &Value| {
        say(refused_by("<synthetic>", ERROR));
        say(ends_declined(json!({ "user_message_uuids": [uuid] })));
    };
    for line in std::io::stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let uuid = message["uuid"].clone();
        if message["type"] == "user" && message["shouldQuery"] == false {
            say(init());
            say(result(
                json!({ "num_turns": 0, "terminal_reason": null, "result": "",
                "is_error": kind == "nocopy", "user_message_uuids": [uuid] }),
            ));
            continue;
        }
        if message["type"] == "control_response" {
            let response = &message["response"];
            heard.push(response.clone());
            // An error leaves the question open.
            let answers_it = response["request_id"] == "d" && response["subtype"] != "error";
            let Some((uuid, is_first)) = asks.take_if(|_| answers_it) else {
                continue;
            };
            let field = |name: &str| response["response"][name].as_str();
            assert_eq!(response["subtype"], "success", "{response}");
            match (field("behavior"), field("result")) {
                (Some("completed"), Some("retry_fallback")) => {
                    let more =
                        json!({ "scope": "session", "retracted_message_uuids": ["half-uuid"] });
                    say(goes_to(UNLISTED, more));
                    say(asking(&[uuid.as_str().unwrap()]));
                    say(words("whole", "Pineapple"));
                    say(answers(&[uuid.as_str().unwrap()]));
                }
                (Some("completed"), Some("edit_prompt")) => say(ends_edited(is_first)),
                (Some("cancelled"), _) => gives_up(&uuid),
                // Claude Code would take it as cancelled.
                _ => panic!("not an answer of ours: {response}"),
            }
            continue;
        }
        if message["type"] == "user" {
            let content = &message["message"]["content"];
            if content.as_array().unwrap().last().unwrap()["text"] == "queued" {
                queued = Some(uuid);
                continue;
            }
            // Anything new takes the question back.
            if let Some((asked, _)) = asks.take() {
                if std::mem::take(&mut asks_late) {
                    say(dialog(json!(["half-uuid"])));
                }
                say(takes_back("d"));
                gives_up(&asked);
            }
            say(init());
            let text = content.as_array().unwrap().last().unwrap()["text"].clone();
            if text == "blocked" {
                // As measured with Claude Code 2.1.354 and a `UserPromptSubmit` hook.
                if open.is_some() {
                    say(life(uuid.as_str().unwrap(), "completed"));
                }
                say(
                    json!({ "type": "system", "subtype": "informational", "level": "warning",
                    "content": BLOCKED, "prevent_continuation": true }),
                );
                if open.is_some() {
                    continue;
                }
                say(result(
                    json!({ "num_turns": 0, "terminal_reason": null, "result": BLOCKED,
                    "user_message_uuids": [uuid] }),
                ));
                continue;
            }
            let mut requesting = requesting();
            if text != "declined in front" && text != "declined unnamed and gone" {
                requesting["user_message_uuids"] = json!([uuid]);
            }
            say(requesting.clone());
            if text.as_str().unwrap().starts_with("declined") {
                say(refuses(match text == "declined in front" {
                    true => Value::Null,
                    false => uuid.clone(),
                }));
                say(refused_by("<synthetic>", ERROR));
                match text.as_str().unwrap() {
                    "declined and gone" | "declined unnamed and gone" | "declined in front" => {
                        std::process::exit(3)
                    }
                    "declined, tried again and gone" => {
                        say(requesting);
                        streams().into_iter().for_each(say);
                        std::process::exit(3)
                    }
                    "declined, taken up and gone" => {
                        say(requesting);
                        no_answers().into_iter().for_each(say);
                        std::process::exit(3)
                    }
                    "declined and waits" => continue,
                    "declined and tries again" => {
                        last_words = Some(requesting);
                        continue;
                    }
                    _ => {}
                }
                say(ends_declined(json!({ "user_message_uuids": [uuid] })));
                continue;
            }
            if text.as_str().unwrap().starts_with("asks ") {
                let is_first = text != "asks first behind a tool";
                if !is_first {
                    say(assistant("m", bash("t", "ls")));
                    say(tool_result("t", json!("a"), Value::Null));
                }
                say(words("half", "Half a pine"));
                // The next message is written by the time this question comes.
                asks_late = text == "asks late";
                if !asks_late {
                    say(dialog(json!(["half-uuid"])));
                }
                if text == "asks and gives up" {
                    say(takes_back("d"));
                    gives_up(&uuid);
                } else {
                    asks = Some((uuid, is_first));
                }
                continue;
            }
            if let Some(model) = text.as_str().unwrap().strip_prefix("goes to ") {
                switch(model);
            }
            if text == "uses" {
                say(uses(5));
            }
            let by = text.as_str().unwrap().strip_prefix("is by ");
            let given = json!({ "args": args, "heard": heard, "content": content });
            say(
                json!({ "type": "assistant", "uuid": "last", "message": { "id": uuid, "model": by,
                "content": [{ "type": "text", "text": given.to_string() }] } }),
            );
            match text.as_str().unwrap() {
                "exit" => {
                    let token = std::env::var("GD_TEST_TOKEN").unwrap_or_default();
                    eprintln!("bad token {token} on main");
                    std::process::exit(3)
                }
                "leave" => {
                    say(result(json!({ "user_message_uuids": [uuid] })));
                    std::process::exit(0)
                }
                "wait" => open = Some(uuid),
                "background" => {
                    let output = std::env::var(OUTPUT).unwrap();
                    say(assistant("m", bash("t", "x")));
                    say(background("t", "k"));
                    let mut done = finished_task("t", "done");
                    done["output_file"] = json!(output);
                    say(done);
                    say(result(json!({ "user_message_uuids": [uuid] })));
                }
                "read" => {
                    let file = std::env::var(OUTPUT).unwrap();
                    let mut request = ask("Read", json!({ "file_path": file }), json!({}));
                    request["request_id"] = json!("read");
                    say(request);
                    say(result(json!({ "user_message_uuids": [uuid] })));
                }
                "write" => {
                    let file = std::env::var(OUTPUT).unwrap();
                    let input = json!({ "file_path": file, "content": "new\n" });
                    say(ask("Write", input, json!({})));
                    say(result(json!({ "user_message_uuids": [uuid] })));
                }
                "drift" => {
                    let mode = match kind.as_str() {
                        "drifts-loose" => "acceptEdits",
                        _ => "plan",
                    };
                    say(result(json!({ "user_message_uuids": [uuid] })));
                    say(
                        json!({ "type": "system", "subtype": "status", "status": null,
                        "permissionMode": mode }),
                    );
                }
                _ => say(result(json!({ "user_message_uuids": [uuid] }))),
            }
            continue;
        }
        let request = &message["request"];
        if *request == size_request() {
            if kind == "sized" {
                say(size_answer(
                    message["request_id"].as_str().unwrap(),
                    json!(400_000),
                ));
            }
            continue;
        }
        let reply = |response: Value| {
            say(
                json!({ "type": "control_response", "response": { "subtype": "success",
                "request_id": message["request_id"], "response": response } }),
            );
        };
        let refuse = |error: &str| {
            say(
                json!({ "type": "control_response", "response": { "subtype": "error",
                "request_id": message["request_id"], "error": error } }),
            );
        };
        heard.push(request.clone());
        // What a finished task said comes ahead of any message.
        let declines = kind == "declines" && request["subtype"] == "initialize";
        let picked = heard.iter().rev().find(|h| h["subtype"] == "set_model");
        let model = picked.map(|h| h["model"].clone());
        let has_no_auto = model.unwrap_or(json!(value("--model"))) == NO_AUTO;
        if let Some(look) = &look {
            let told = json!({ "args": args, "cwd": std::env::current_dir().unwrap(),
                "request": request });
            let asked = look.join(format!("asked-{}", std::process::id()));
            std::fs::write(asked, told.to_string()).unwrap();
            while kind == "slow" && !look.join("go").exists() {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        let is_loose = |mode: &Value| *mode == "auto" || *mode == "bypassPermissions";
        let went_loose = heard.iter().any(|before| is_loose(&before["mode"]));
        match request["subtype"].as_str().unwrap() {
            "initialize" if kind == "silent" => {}
            "initialize" if kind == "refuses" => refuse("Unsupported control request"),
            "initialize" => reply(json!({
                "claude_code_version": match kind.as_str() {
                    "old" => "2.1.295".to_string(),
                    _ => std::env::var(VERSION).unwrap_or("2.1.354".into()),
                },
                "current_permission_mode": match kind.as_str() {
                    "stubborn" => Some("default".to_string()),
                    // The flag's own mode is what an older one can still say of such a model.
                    kind if has_no_auto && kind != "checks-late" => Some("default".to_string()),
                    _ => value("--permission-mode"),
                },
                "models": match kind.as_str() {
                    "unlisted" => Value::Null,
                    "no-autos" => json!([{ "value": "default", "supportsAutoMode": false }]),
                    "loses-auto" | "keeps-auto" | "refuses-auto" => json!([
                        { "value": "default", "supportsAutoMode": true },
                        { "value": "other", "supportsAutoMode": true },
                        { "value": "none", "supportsAutoMode": true }]),
                    kind if kind.starts_with("switches") => switching_models(),
                    _ => json!([{ "value": "default", "supportsAutoMode": true },
                        { "value": "small", "supportsAutoMode": false }]),
                },
            })),
            // It switches by itself while a change of ours is under way.
            "set_model" if kind == "switches-on-model" => {
                switch(UNLISTED);
                match request["model"] == "none" {
                    true => refuse("Model 'none' not found"),
                    false => reply(json!({})),
                }
            }
            "apply_flag_settings"
                if kind == "switches-on-effort" && request["settings"]["effortLevel"] == "low" =>
            {
                switch(UNLISTED);
                reply(json!({}));
            }
            "set_permission_mode" if kind == "switches-refuses" && request["mode"] == "auto" => {
                refuse("Auto mode is unavailable for this model")
            }
            "set_permission_mode" if kind == "names-another" => reply(json!({ "mode": "default" })),
            "set_permission_mode" if has_no_auto && request["mode"] == "auto" => {
                refuse("Auto mode is unavailable for this model")
            }
            "set_model" if request["model"] == "none" => refuse("Model 'none' not found"),
            "set_permission_mode" if kind == "mute" && request["mode"] == "acceptEdits" => {}
            "set_permission_mode" if kind == "switches-at-auto" && request["mode"] == "auto" => {
                if heard.iter().filter(|h| h["mode"] == "auto").count() == 1 {
                    switch(UNLISTED);
                }
                reply(json!({ "mode": "auto" }));
            }
            "set_permission_mode"
                if kind.starts_with("ends-at-auto") && request["mode"] == "auto" =>
            {
                if kind.ends_with("-says-why") {
                    say(another_account());
                }
                std::process::exit(1)
            }
            "set_permission_mode" if kind.starts_with("mute-auto") && request["mode"] == "auto" => {
            }
            // Something else changes the mode right after an answer.
            "set_permission_mode"
                if heard.iter().filter(|h| h["mode"].is_string()).count()
                    <= match kind.as_str() {
                        "moves-on" => 1,
                        "moves-twice" => 2,
                        "keeps-moving" => usize::MAX,
                        _ => 0,
                    } =>
            {
                let mut answer = answer_naming("mode", request["mode"].as_str().unwrap());
                answer["response"]["request_id"] = message["request_id"].clone();
                let report = json!({ "type": "system", "subtype": "status", "status": null,
                    "permissionMode": "acceptEdits" });
                let both = format!("{answer}\n{report}\n");
                std::io::stdout().write_all(both.as_bytes()).unwrap();
            }
            "set_permission_mode" if kind == "stubborn" => reply(json!({ "mode": "default" })),
            "set_permission_mode"
                if ["mute-manual", "switches-mute-manual"].contains(&kind.as_str())
                    && request["mode"] == "default" => {}
            "set_model" if ["mute-model", "switches-mute-model"].contains(&kind.as_str()) => {}
            // As Claude does for a model without Auto: the notice comes before the answer.
            "set_model" if kind == "loses-auto" => {
                say(
                    json!({ "type": "system", "subtype": "status", "status": null,
                    "permissionMode": "default" }),
                );
                reply(json!({}));
            }
            "set_permission_mode" if kind == "drifts-loose" && request["mode"] == "default" => {
                refuse("This mode is unavailable")
            }
            "set_permission_mode"
                if ["loses-auto", "refuses-auto"].contains(&kind.as_str())
                    && request["mode"] == "auto" =>
            {
                refuse("Auto mode is unavailable for this model")
            }
            "apply_flag_settings"
                if kind == "mute-flagged-ask" && request["settings"][FLAG] == false => {}
            "apply_flag_settings"
                if kind == "mute-flagged-switch" && request["settings"][FLAG] == true => {}
            "apply_flag_settings"
                if kind == "refuses-flagged" && request["settings"].get(FLAG).is_some() =>
            {
                refuse("Unknown setting")
            }
            "apply_flag_settings"
                if kind == "mute-effort" && request["settings"]["effortLevel"].is_string() => {}
            "apply_flag_settings"
                if kind == "refuses-effort" && request["settings"]["effortLevel"].is_string() =>
            {
                refuse("Unknown effort")
            }
            "set_permission_mode"
                if ["no-edits", "stuck", "mute-auto-no-edits"].contains(&kind.as_str())
                    && request["mode"] == "acceptEdits" =>
            {
                refuse("This mode is unavailable")
            }
            "set_permission_mode"
                if kind.ends_with("-stays") && went_loose && !is_loose(&request["mode"]) =>
            {
                refuse("This mode is unavailable")
            }
            "apply_flag_settings" if rules_go(request) => match kind.as_str() {
                "stuck" | "stuck-stays" => refuse("Unknown setting"),
                "unheard" | "unheard-stays" => {}
                _ => reply(json!({})),
            },
            "apply_flag_settings" if rules_come(request) => match kind.as_str() {
                "no-rules" => refuse("Unknown setting"),
                "unheard-rules" => {}
                "late-rules" if heard.iter().filter(|before| rules_come(before)).count() == 1 => {}
                _ => reply(json!({})),
            },
            "set_permission_mode" if kind == "loose" => {
                reply(json!({ "mode": "bypassPermissions" }))
            }
            "set_permission_mode" => reply(json!({ "mode": request["mode"] })),
            "interrupt" => {
                let queued = queued.take_if(|_| request["cancel_queued"] == true);
                reply(json!({ "still_queued": [], "cancelled": Vec::from_iter(queued) }));
                if let Some(uuid) = open.take() {
                    say(result(
                        json!({ "is_error": true, "terminal_reason": "aborted_streaming",
                        "result": null, "user_message_uuids": [uuid] }),
                    ));
                }
            }
            _ => reply(json!({})),
        }
        if declines {
            say(requesting());
            say(refused_by("<synthetic>", ERROR));
            std::process::exit(3)
        }
    }
    last_words.into_iter().for_each(say);
    if let Some(look) = look {
        // Long enough to tell its input's end from its own.
        std::thread::sleep(Duration::from_millis(50));
        std::fs::write(look.join("ended"), "").unwrap();
    }
}

/// What it prints right before it ends without having started.
fn another_account() -> Value {
    json!({ "type": "result", "is_error": true, "num_turns": 0,
        "errors": ["This session was started with another account"] })
}

/// A model Claude went to that its list doesn't name.
pub(in crate::live) const UNLISTED: &str = "claude-opus-4-8";
/// No list names this one either, and it has no Auto.
pub(in crate::live) const NO_AUTO: &str = "claude-haiku-4-5-20251001";

/// Several names for one model among them, as in Claude Code's own list.
fn switching_models() -> Value {
    let model = |value: &str, id: &str, auto: bool| json!({ "value": value, "resolvedModel": id, "supportsAutoMode": auto });
    json!([
        model("default", "claude-opus-5-6", true),
        model("opus", "claude-opus-5-6", true),
        model("fable", "claude-fable-5-2", true),
        model("haiku", "claude-haiku-5-5", false),
    ])
}

fn rules_go(request: &Value) -> bool {
    request["settings"]["permissions"]["ask"] == json!([])
}

fn rules_come(request: &Value) -> bool {
    request["settings"]["permissions"]["ask"].is_array() && !rules_go(request)
}

/// The changes the stand-in was told of since its start.
fn changes_heard(given: &Value) -> Vec<String> {
    let heard = given["heard"].as_array().unwrap().iter().skip(1);
    heard
        .filter(|heard| heard["subtype"] != "interrupt")
        .map(|heard| match heard {
            _ if rules_go(heard) => "no rules".into(),
            _ if rules_come(heard) => "rules".into(),
            _ => {
                let named = heard["mode"].as_str().or(heard["model"].as_str());
                let named = named.or(heard["settings"]["effortLevel"].as_str());
                named.unwrap().to_string()
            }
        })
        .collect()
}

/// Claude's own name for what it does with a flagged message.
const FLAG: &str = "switchModelsOnFlag";

/// Every request about flagged messages the stand-in was given before this message, whole.
fn flags_heard(given: &Value) -> Vec<Value> {
    let heard = given["heard"].as_array().unwrap().iter();
    heard
        .filter(|heard| heard["settings"].get(FLAG).is_some())
        .cloned()
        .collect()
}

fn flags(told: &[Value]) -> Vec<Value> {
    let request =
        |to: &Value| json!({ "subtype": "apply_flag_settings", "settings": { FLAG: to } });
    told.iter().map(request).collect()
}

/// Starts the stand-in as a look at the models would, with `folder` as its `LOOK`.
pub(in crate::live) fn look_launch(kind: &str, folder: &Path) -> Launch {
    let request = fake_request(kind, &fake_settings(Permission::AskAll), None);
    let mut launch = request.launch;
    let folder = folder.to_string_lossy().into_owned();
    launch.env.push((LOOK.into(), folder));
    launch
}

struct Fake {
    claude: Connection,
    capabilities: super::Capabilities,
    events: tokio::sync::mpsc::Receiver<DriverEvent>,
    settings: TurnSettings,
    when_flagged: WhenFlagged,
}

fn fake_request(kind: &str, settings: &TurnSettings, native_id: Option<&str>) -> OpenRequest {
    let args = [
        "live::claude::tests::fake_cli",
        "--exact",
        "--ignored",
        "--nocapture",
        "--",
    ];
    OpenRequest {
        driver: DriverKind::Claude,
        agent: Agent::Claude,
        launch: Launch {
            program: std::env::current_exe().unwrap(),
            args: args.map(String::from).into(),
            // Its own folder keeps the settings on this machine out of the test.
            env: vec![
                (FAKE.into(), kind.into()),
                ("CLAUDE_CONFIG_DIR".into(), "/nowhere/claude".into()),
            ],
            cwd: settings.cwd.clone(),
            container: None,
        },
        conversation: Conversation {
            id: "c".into(),
            native_id: native_id.map(String::from),
            cwd: String::new(),
            last_turn_id: None,
        },
        settings: settings.clone(),
        instructions: "Be kind.".into(),
        app: None,
    }
}

fn fake_settings(permission: Permission) -> TurnSettings {
    TurnSettings {
        cwd: std::env::temp_dir(),
        ..settings(Access::Edit, permission)
    }
}

impl Fake {
    async fn open(kind: &str, permission: Permission, native_id: Option<&str>) -> Self {
        let settings = fake_settings(permission);
        Self::from(fake_request(kind, &settings, native_id)).await
    }

    async fn from(request: OpenRequest) -> Self {
        let settings = request.settings.clone();
        let (sink, events) = DriverSink::channel();
        let (claude, capabilities) = Connection::open(request, sink).await.unwrap();
        Self {
            claude,
            capabilities,
            events,
            settings,
            when_flagged: WhenFlagged::default(),
        }
    }

    async fn next(&mut self) -> DriverEvent {
        let next = tokio::time::timeout(HANG_GUARD, self.events.recv()).await;
        next.expect("an event in time")
            .expect("the driver is there")
    }

    async fn turn(&mut self, text: &str, instructions: Option<&str>) -> Result<(), AppError> {
        let input = TurnInput {
            turn_id: "t".into(),
            text: text.into(),
            attachments: Vec::new(),
            held_files: Vec::new(),
            settings: self.settings.clone(),
            instructions: instructions.map(String::from),
            when_flagged: self.when_flagged,
        };
        self.claude.start_turn(input).await
    }

    /// What the stand-in was given, and everything up to the turn's end.
    async fn answered(&mut self) -> (Value, Vec<DriverEvent>) {
        let mut given = Value::Null;
        let mut events = Vec::new();
        loop {
            let event = self.next().await;
            if let DriverEvent::Item {
                item: Item::Text { text, .. },
            } = &event
            {
                given = serde_json::from_str(text).unwrap();
            }
            let done = matches!(event, DriverEvent::TurnDone { .. });
            events.push(event);
            if done {
                return (given, events);
            }
        }
    }

    async fn ask(&mut self, text: &str) -> Value {
        self.turn(text, None).await.unwrap();
        self.answered().await.0
    }
}

/// The texts of a message, in order.
fn texts(given: &Value) -> Vec<&str> {
    let content = given["content"].as_array().unwrap();
    content
        .iter()
        .map(|block| block["text"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn a_new_conversation_opens_and_answers() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    assert!(fake.capabilities.live && fake.capabilities.permissions.contains(&Permission::Auto));
    fake.turn("Hello", Some("Be kind.")).await.unwrap();
    let (given, events) = fake.answered().await;
    let args = given["args"].as_array().unwrap();
    assert!(args.contains(&json!("--append-system-prompt")) && args.contains(&json!("Be kind.")));
    assert_eq!(texts(&given), ["Hello"], "the command line already said it");
    assert!(
        matches!(
            &events[0],
            DriverEvent::NativeId {
                replaces: false,
                ..
            }
        ),
        "{events:?}"
    );

    fake.turn("Again", Some("Be brief.")).await.unwrap();
    assert_eq!(texts(&fake.answered().await.0), ["Be brief.", "Again"]);
    fake.turn("Once more", Some("Be brief.")).await.unwrap();
    assert_eq!(texts(&fake.answered().await.0), ["Once more"]);
    fake.claude.close().await;
    assert_eq!(
        fake.events.recv().await,
        None,
        "a deliberate close is no news"
    );
}

#[tokio::test]
async fn instructions_too_long_for_the_command_line_go_out_once() {
    let long = "x".repeat(16_001);
    let settings = fake_settings(Permission::AskAll);
    let request = OpenRequest {
        instructions: long.clone(),
        ..fake_request("cli", &settings, None)
    };
    let mut fake = Fake::from(request).await;
    let first = fake.ask("Hello").await;
    assert!(!first["args"]
        .as_array()
        .unwrap()
        .contains(&json!("--append-system-prompt")));
    assert_eq!(texts(&first), [long.as_str(), "Hello"]);
    assert_eq!(texts(&fake.ask("Again").await), ["Again"]);
}

#[tokio::test]
async fn a_resume_repeats_no_instructions() {
    let mut fake = Fake::open("cli", Permission::AskAll, Some("s1")).await;
    fake.turn("Hello", None).await.unwrap();
    let (given, events) = fake.answered().await;
    let args = given["args"].as_array().unwrap();
    assert!(args.contains(&json!("--resume")) && args.contains(&json!("s1")));
    assert!(!args.contains(&json!("--append-system-prompt")));
    assert_eq!(texts(&given), ["Hello"]);
    let ids = events
        .iter()
        .filter(|e| matches!(e, DriverEvent::NativeId { .. }));
    assert_eq!(ids.count(), 0, "it is the same conversation");
}

#[tokio::test]
async fn a_conversation_that_is_gone_starts_over_with_its_instructions() {
    let mut fake = Fake::open("gone", Permission::AskAll, Some("s1")).await;
    assert!(fake.capabilities.live);
    let reason = "Claude Code no longer has this conversation.".into();
    assert_eq!(fake.next().await, DriverEvent::Fresh { reason });
    fake.turn("Hello", None).await.unwrap();
    let (given, events) = fake.answered().await;
    let args = given["args"].as_array().unwrap();
    assert!(!args.contains(&json!("--resume")) && args.contains(&json!("Be kind.")));
    assert!(
        matches!(&events[0], DriverEvent::NativeId { replaces: true, .. }),
        "{events:?}"
    );
}

#[tokio::test]
async fn a_cli_that_isnt_fit_is_no_error() {
    for kind in ["old", "flag", "refuses"] {
        let asked = std::time::Instant::now();
        let mut fake = Fake::open(kind, Permission::AskAll, None).await;
        assert!(!fake.capabilities.live, "{kind}");
        let waited = asked.elapsed();
        assert!(
            waited < super::INITIALIZE_LIMIT,
            "{kind}: a dead process answers nothing"
        );
        assert!(fake.turn("Hello", None).await.is_err(), "{kind}");
        fake.claude.close().await;
        assert_eq!(fake.events.recv().await, None, "{kind}");
    }
}

#[tokio::test]
async fn a_start_the_user_has_to_settle_is_an_error() {
    let open = |kind: &'static str, permission: Permission| async move {
        let request = fake_request(kind, &fake_settings(permission), Some("s1"));
        Connection::open(request, DriverSink::channel().0)
            .await
            .err()
            .unwrap()
    };
    let error = open("account", Permission::AskAll).await;
    assert_eq!(
        error.to_string(),
        "Claude Code didn't start: This session was started with another account"
    );
    let error = open("stubborn", Permission::EditFreely).await;
    assert!(error.to_string().contains("at “Accept edits”"), "{error}");
    let AppError::AgentSession { code, .. } = error else {
        panic!("{error:?}")
    };
    assert_eq!(code, AgentSessionRefusal::PermissionNotOffered);
}

#[tokio::test]
async fn settings_reach_the_running_process() {
    let mut fake = Fake::open("cli", Permission::EditFreely, None).await;
    let mut next = fake.settings.clone();
    next.model = "small".into();
    next.effort = "high".into();
    assert_eq!(
        fake.claude.configure(&next, true).await.unwrap(),
        Applied::Now
    );
    // What it can do is said once, for all its models.
    assert!(fake.events.try_recv().is_err());
    let models = fake.capabilities.auto_models.as_deref().unwrap();
    assert_eq!(models, ["default"]);

    let auto = TurnSettings {
        permission: Permission::Auto,
        ..next.clone()
    };
    assert!(fake.claude.configure(&auto, true).await.is_err());
    let missing = TurnSettings {
        model: "none".into(),
        ..next.clone()
    };
    let error = fake.claude.configure(&missing, true).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Claude Code didn't switch the model: Model 'none' not found"
    );
    let moved = TurnSettings {
        cwd: "/elsewhere".into(),
        model: String::new(),
        ..next.clone()
    };
    assert_eq!(
        fake.claude.configure(&moved, true).await.unwrap(),
        Applied::Reopen
    );

    // The turn brings one more change along, and nothing twice.
    next.permission = Permission::AskAll;
    fake.settings = next;
    let given = fake.ask("Hello").await;
    let heard: Vec<_> = given["heard"].as_array().unwrap().iter().skip(1).collect();
    assert_eq!(
        heard,
        [
            &json!({ "subtype": "set_model", "model": "small" }),
            &json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": "high" } }),
            &json!({ "subtype": "set_model", "model": "none" }),
            &json!({ "subtype": "set_permission_mode", "mode": "default" }),
        ]
    );
    fake.settings.access = Access::Plan;
    assert!(
        fake.turn("Hello", None).await.is_err(),
        "that needs a new connection"
    );
}

#[tokio::test]
async fn a_permission_the_cli_answers_differently_stops_the_turn() {
    let mut fake = Fake::open("loose", Permission::EditFreely, None).await;
    fake.settings.permission = Permission::AskAll;
    let error = fake.turn("Hello", None).await.unwrap_err();
    assert!(error.to_string().contains("at “Manual”"), "{error}");
}

/// The rules go out ahead of the permission they are for, so a refusal leaves them there.
#[tokio::test]
async fn a_refused_permission_takes_its_rules_back() {
    let with = |settings: &TurnSettings, permission| TurnSettings {
        permission,
        ..settings.clone()
    };
    let mut fake = Fake::open("no-edits", Permission::Full, None).await;
    let freely = with(&fake.settings, Permission::EditFreely);
    let refused = fake.claude.configure(&freely, true).await.unwrap_err();
    let words = "Claude Code can't run this session at “Accept edits”.";
    assert_eq!(refused.to_string(), words);
    let full = fake.settings.clone();
    assert_eq!(
        fake.claude.configure(&full, true).await.unwrap(),
        Applied::Now
    );
    let given = fake.ask("Hello").await;
    assert_eq!(changes_heard(&given), ["rules", "acceptEdits", "no rules"]);

    // One that keeps them all the same is replaced, whatever is wanted next.
    for (next, answer) in [
        (Permission::Full, Applied::Reopen),
        (Permission::EditFreely, Applied::InPart),
    ] {
        let mut stuck = Fake::open("stuck", Permission::Full, None).await;
        let freely = with(&stuck.settings, Permission::EditFreely);
        let refused = stuck.claude.configure(&freely, true).await.unwrap_err();
        assert_eq!(refused.to_string(), words);
        let next = with(&stuck.settings, next);
        assert_eq!(stuck.claude.configure(&next, true).await.unwrap(), answer);
        stuck.is_given_up().await;
    }
}

/// Longer than an answer of the stand-in takes on a busy computer.
const NO_ANSWER: Duration = Duration::from_secs(4);

impl Fake {
    fn live(&mut self) -> &mut super::Live {
        let Connection::Claude(claude) = &mut self.claude else {
            panic!("it is Claude's")
        };
        claude.live().unwrap()
    }

    /// Gives the stand-in less time to answer than a session does.
    async fn change(&mut self, next: &TurnSettings) -> Result<Applied, AppError> {
        self.live().configure(next, true, NO_ANSWER).await
    }

    /// A turn on this process, also when the driver starts none with it any more.
    async fn anyhow(&mut self, text: &str) -> Value {
        let uuid = uuid::Uuid::new_v4().to_string();
        let message = protocol::user_message(&uuid, vec![protocol::text_block(text)]);
        let wire = &self.live().wire;
        wire.mapper().begin_turn(&uuid).unwrap();
        wire.write(&message).await.unwrap();
        self.answered().await.0
    }

    /// The changes the stand-in heard.
    async fn overheard(&mut self) -> Vec<String> {
        changes_heard(&self.anyhow("Hello").await)
    }

    fn at(&self, permission: Permission) -> TurnSettings {
        TurnSettings {
            permission,
            ..self.settings.clone()
        }
    }

    /// Nothing starts on it any more.
    async fn is_given_up(&mut self) {
        let refused = self.turn("Hello", None).await.unwrap_err();
        let words = "These settings need a new connection to Claude Code.";
        assert_eq!(refused.to_string(), words);
    }
}

/// The looser level is in force and the rules of the old one didn't go: both go back, or the
/// process counts as neither.
#[tokio::test]
async fn a_level_goes_back_when_its_rules_dont_go() {
    let (again, back) = ("rules", "default");
    for (kind, applied, way_back) in [
        ("stuck", Applied::Reopen, &[back][..]),
        ("unheard", Applied::Reopen, &[again, back]),
        ("stuck-stays", Applied::InPart, &[back]),
        ("unheard-stays", Applied::InPart, &[again, back]),
    ] {
        for (loose, mode) in [
            (Permission::Auto, "auto"),
            (Permission::Full, "bypassPermissions"),
        ] {
            let stays = applied == Applied::InPart;
            let mut fake = Fake::open(kind, loose, None).await;
            let started = fake.settings.clone();
            let manual = TurnSettings {
                permission: Permission::AskAll,
                ..started.clone()
            };
            assert_eq!(fake.change(&manual).await.unwrap(), Applied::Now, "{kind}");
            let changed = fake.change(&started).await.unwrap();
            assert_eq!(changed, applied, "{kind} {loose:?}");
            // As before, or for a new process whatever is wanted.
            let (expected, also) = match stays {
                true => (Applied::InPart, &["rules", "default"][..]),
                false => (Applied::Now, &[][..]),
            };
            let next = fake.change(&manual).await.unwrap();
            assert_eq!(next, expected, "{kind} {loose:?}");

            fake.settings = if stays { started } else { manual };
            if stays {
                fake.is_given_up().await;
            } else {
                fake.ask("Hello").await;
            }
            let first = ["rules", "default", mode, "no rules"];
            let all = first.iter().chain(way_back).chain(also);
            let all: Vec<_> = all.copied().collect();
            assert_eq!(fake.overheard().await, all, "{kind} {loose:?}");
        }
    }

    // The model went along, so not everything is as before.
    let mut fake = Fake::open("stuck", Permission::Auto, None).await;
    let started = fake.settings.clone();
    let small = TurnSettings {
        permission: Permission::AskAll,
        model: "small".into(),
        ..started.clone()
    };
    assert_eq!(fake.change(&small).await.unwrap(), Applied::Now);
    assert_eq!(fake.change(&started).await.unwrap(), Applied::InPart);
}

/// Without its rules a stricter level isn't tried, and a new process has them from its start.
#[tokio::test]
async fn a_stricter_level_whose_rules_are_refused_is_no_error() {
    for (kind, model, applied, once_more) in [
        ("no-rules", "", Applied::Reopen, Applied::Reopen),
        ("no-rules", "small", Applied::InPart, Applied::InPart),
        ("unheard-rules", "", Applied::InPart, Applied::InPart),
    ] {
        let mut fake = Fake::open(kind, Permission::Auto, None).await;
        let manual = TurnSettings {
            permission: Permission::AskAll,
            model: model.into(),
            ..fake.settings.clone()
        };
        let changed = fake.change(&manual).await.unwrap();
        assert_eq!(changed, applied, "{kind} {model}");
        let again = fake.change(&manual).await.unwrap();
        assert_eq!(again, once_more, "{kind} {model}");
        fake.settings.model = model.into();
        if once_more == Applied::InPart {
            // Auto with a model that is listed without it is refused in other words.
            if !model.is_empty() {
                fake.settings = manual;
            }
            fake.is_given_up().await;
        } else {
            fake.ask("Hello").await;
        }
        let heard = fake.overheard().await;
        let is_mode = |change: &String| change == "default";
        assert!(!heard.iter().any(is_mode), "{kind} {model}: {heard:?}");
        assert!(!heard.contains(&"no rules".into()), "{kind} {model}");
    }
}

/// The process may have taken it all the same. No turn of ours starts on it again, but Claude can
/// begin one by itself, so the way back reaches it too.
#[tokio::test]
async fn a_permission_without_an_answer_is_not_forgotten() {
    let mut fake = Fake::open("mute", Permission::AskAll, None).await;
    let manual = fake.settings.clone();
    let freely = TurnSettings {
        permission: Permission::EditFreely,
        ..manual.clone()
    };
    let Connection::Claude(claude) = &mut fake.claude else {
        panic!("it is Claude's")
    };
    let live = claude.live().unwrap();
    let limit = Duration::from_millis(300);
    let error = live.configure(&freely, true, limit).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Claude Code didn't change the permission: Claude Code didn't answer."
    );
    let back = live.configure(&manual, true, HANG_GUARD).await.unwrap();
    assert_eq!(back, Applied::InPart);
    fake.is_given_up().await;
    let heard = fake.overheard().await;
    assert_eq!(heard, ["acceptEdits", "rules", "default"]);
}

/// The process may still run at the looser one.
#[tokio::test]
async fn a_stricter_level_without_an_answer_is_an_error() {
    let unanswered = |start| async move {
        let mut fake = Fake::open("mute-manual", start, None).await;
        let manual = fake.at(Permission::AskAll);
        let error = fake.change(&manual).await.unwrap_err();
        let words = "Claude Code didn't change the permission: Claude Code didn't answer.";
        assert_eq!(error.to_string(), words, "{start:?}");
    };
    tokio::join!(
        unanswered(Permission::EditFreely),
        unanswered(Permission::Full)
    );
}

/// What Claude does next in that turn is under the new level already.
#[tokio::test]
async fn a_looser_level_reaches_a_running_turn() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    fake.turn("wait", None).await.unwrap();
    let freely = fake.at(Permission::EditFreely);
    assert_eq!(fake.change(&freely).await.unwrap(), Applied::Now);
    fake.claude.interrupt().await.unwrap();
    fake.answered().await;
    let given = fake.anyhow("Hello").await;
    assert_eq!(changes_heard(&given), ["acceptEdits"]);
    let heard = given["heard"].as_array().unwrap().iter();
    let heard: Vec<_> = heard.map(|heard| &heard["subtype"]).collect();
    assert_eq!(
        heard,
        ["initialize", "set_permission_mode", "interrupt"],
        "not only after the stop"
    );
}

/// A refusal leaves the process where it was. Another mode in the answer is where it may be, also
/// when that is the one it had.
#[tokio::test]
async fn a_looser_level_that_isnt_taken_is_an_error() {
    use Permission::{AskAll, EditFreely};
    for (kind, doubt) in [("no-edits", None), ("stubborn", Some(vec![AskAll]))] {
        let mut fake = Fake::open(kind, AskAll, None).await;
        let freely = fake.at(EditFreely);
        let refused = fake.change(&freely).await.unwrap_err();
        let words = "Claude Code can't run this session at “Accept edits”.";
        assert_eq!(refused.to_string(), words, "{kind}");
        assert_eq!(fake.live().doubt, doubt, "{kind}");
    }
}

/// Auto had no answer, so after the refusal of another level the process may still be there.
#[tokio::test]
async fn a_refused_level_leaves_an_earlier_doubt() {
    use Permission::{AskAll, Auto, EditFreely};
    let mut fake = Fake::open("mute-auto-no-edits", Auto, None).await;
    let manual = fake.at(AskAll);
    assert_eq!(fake.change(&manual).await.unwrap(), Applied::Now);
    let auto = fake.at(Auto);
    assert!(fake.change(&auto).await.is_err());
    let freely = fake.at(EditFreely);
    assert_eq!(fake.change(&freely).await.unwrap(), Applied::InPart);
    assert_eq!(fake.live().doubt, Some(vec![Auto]));
}

/// The process may have taken it all the same, or is in the mode it named, so picking what it
/// had before can't be answered from what was known.
#[tokio::test]
async fn a_change_without_its_answer_ends_what_is_known() {
    for (kind, name) in [
        ("mute-model", "small"),
        ("mute-effort", "low"),
        ("loose", "default"),
    ] {
        let mut fake = Fake::open(kind, Permission::EditFreely, None).await;
        let mut next = fake.settings.clone();
        match kind {
            "mute-model" => next.model = name.into(),
            "mute-effort" => next.effort = name.into(),
            _ => next.permission = Permission::AskAll,
        }
        assert!(fake.change(&next).await.is_err(), "{kind}");
        fake.is_given_up().await;
        assert_eq!(fake.overheard().await, [name], "{kind}: nothing after it");
        let before = fake.settings.clone();
        assert_eq!(
            fake.change(&before).await.unwrap(),
            Applied::InPart,
            "{kind}"
        );
        let heard = fake.overheard().await;
        assert_eq!(heard, [name, "rules", "acceptEdits"], "{kind}");

        // A copy of the conversation is another process, started with what is asked for.
        assert!(fake.claude.rewind(Some("last")).await.unwrap(), "{kind}");
        let before = fake.settings.clone();
        assert_eq!(fake.change(&before).await.unwrap(), Applied::Now, "{kind}");
        fake.ask("Hello").await;
        assert_eq!(fake.overheard().await, [] as [String; 0], "{kind}");
    }
}

/// Where it starts, what is taken before the turn, the change in it that goes wrong, each later
/// one with its answer, and what is heard. `None` = the model.
type Case<'a> = (
    &'a str,
    Permission,
    Option<Permission>,
    Option<Permission>,
    &'a [(Permission, Applied)],
    &'a [&'a str],
);

/// What a turn runs at can still be made stricter, and so can what one would run at that Claude
/// begins by itself. Everything else waits for the next message.
#[tokio::test]
async fn a_stricter_level_reaches_a_turn_whatever_isnt_known() {
    use Permission::{AskAll, Auto, EditFreely, Full};
    let (part, reopen) = (Applied::InPart, Applied::Reopen);
    let cases: [Case; 11] = [
        // The model has no answer. The last pick would loosen what was just sent.
        (
            "mute-model",
            Full,
            None,
            None,
            &[
                (Full, reopen),
                (AskAll, part),
                (EditFreely, reopen),
                (AskAll, part),
            ],
            &["small", "rules", "default", "rules", "default"],
        ),
        (
            "mute-model",
            Full,
            None,
            None,
            &[(Auto, part)],
            &["small", "auto", "no rules"],
        ),
        // Started with our rules, which are for these two alone.
        (
            "mute-model",
            EditFreely,
            None,
            None,
            &[(Auto, reopen), (Full, reopen), (AskAll, part)],
            &["small", "rules", "default"],
        ),
        // It says Manual, and Auto may be in force.
        (
            "mute-auto",
            Auto,
            Some(AskAll),
            Some(Auto),
            &[
                (Auto, reopen),
                (Full, reopen),
                (AskAll, part),
                (EditFreely, reopen),
            ],
            &["rules", "default", "auto", "rules", "default"],
        ),
        // Less than Auto, so it goes out although it is more than Manual.
        (
            "mute-auto",
            Auto,
            Some(AskAll),
            Some(Auto),
            &[(EditFreely, part)],
            &["rules", "default", "auto", "rules", "acceptEdits"],
        ),
        // It says Never asks, and Manual may be in force: only less than the first goes out.
        (
            "mute-manual",
            Full,
            None,
            Some(AskAll),
            &[(Full, reopen), (EditFreely, part)],
            &["rules", "default", "rules", "acceptEdits"],
        ),
        // Without its rules a level isn't tried.
        (
            "unheard-rules",
            Auto,
            None,
            Some(AskAll),
            &[(AskAll, part), (Auto, reopen)],
            &["rules", "rules"],
        ),
        // Everything has its answer in the end, and the process is replaced all the same.
        (
            "late-rules",
            Auto,
            None,
            Some(AskAll),
            &[(AskAll, part), (AskAll, part)],
            &["rules", "rules", "default", "rules", "default"],
        ),
        // The way back worked, so everything is known.
        (
            "unheard",
            Auto,
            Some(EditFreely),
            Some(Auto),
            &[(EditFreely, Applied::Now)],
            &[
                "rules",
                "acceptEdits",
                "auto",
                "no rules",
                "rules",
                "acceptEdits",
            ],
        ),
        // It named Never asks. The rules stay: in another mode they may be all that asks.
        (
            "loose",
            Full,
            None,
            Some(EditFreely),
            &[(AskAll, part)],
            &["rules", "acceptEdits", "rules", "default"],
        ),
        (
            "loose",
            EditFreely,
            None,
            Some(AskAll),
            &[(Auto, reopen), (Full, reopen), (EditFreely, part)],
            &["default", "rules", "acceptEdits"],
        ),
    ];
    for (n, case) in cases.iter().enumerate() {
        tokio::join!(
            goes_as_its_case(n, case, true),
            goes_as_its_case(n, case, false)
        );
    }
}

async fn goes_as_its_case(n: usize, case: &Case<'_>, in_a_turn: bool) {
    let (kind, start, before, wrong, later, heard) = *case;
    let case = format!("{n}, {kind}, in a turn: {in_a_turn}");
    let mut fake = Fake::open(kind, start, None).await;
    if let Some(before) = before {
        fake.settings = fake.at(before);
        let settings = fake.settings.clone();
        assert_eq!(
            fake.change(&settings).await.unwrap(),
            Applied::Now,
            "{case}"
        );
    }
    if in_a_turn {
        fake.turn("wait", None).await.unwrap();
    }
    let mut next = fake.at(wrong.unwrap_or(fake.settings.permission));
    if wrong.is_none() {
        next.model = "small".into();
    }
    let changed = fake.change(&next).await;
    assert!(!matches!(changed, Ok(Applied::Now)), "{case}");
    for (level, answer) in later {
        let next = fake.at(*level);
        let changed = fake.change(&next).await.unwrap();
        assert_eq!(changed, *answer, "{case}: {level:?}");
    }
    if in_a_turn {
        fake.claude.interrupt().await.unwrap();
        fake.answered().await;
    }
    if kind != "unheard" {
        for (level, _) in later {
            fake.settings = fake.at(*level);
            fake.is_given_up().await;
        }
    }
    assert_eq!(fake.overheard().await, *heard, "{case}");
}

/// A level that never had our rules gets them by a message, and they go again with it.
#[tokio::test]
async fn auto_is_reached_without_our_rules() {
    let at = |fake: &Fake, permission| TurnSettings {
        permission,
        ..fake.settings.clone()
    };
    let mut fake = Fake::open("cli", Permission::EditFreely, None).await;
    let auto = at(&fake, Permission::Auto);
    let configured = fake.claude.configure(&auto, true).await.unwrap();
    assert_eq!(configured, Applied::Reopen, "it was started with them");

    let mut fake = Fake::open("cli", Permission::Auto, None).await;
    for next in [Permission::EditFreely, Permission::Auto] {
        let next = at(&fake, next);
        assert_eq!(
            fake.claude.configure(&next, true).await.unwrap(),
            Applied::Now
        );
    }
    let given = fake.ask("Hello").await;
    let args = given["args"].as_array().unwrap();
    assert!(!args.contains(&json!("--settings")), "{args:?}");
    let heard = given["heard"].as_array().unwrap().iter().skip(1);
    let heard: Vec<_> = heard
        .map(|heard| match &heard["settings"]["permissions"]["ask"] {
            Value::Array(rules) => (!rules.is_empty()).to_string(),
            _ => heard["mode"].as_str().unwrap().to_string(),
        })
        .collect();
    assert_eq!(heard, ["true", "acceptEdits", "auto", "false"]);

    // A copy starts at the level in force, so it is bound as a new process is.
    let mut fake = Fake::open("cli", Permission::Auto, Some("s1")).await;
    let freely = at(&fake, Permission::EditFreely);
    fake.claude.configure(&freely, true).await.unwrap();
    assert!(fake.claude.rewind(Some("m3")).await.unwrap());
    let auto = at(&fake, Permission::Auto);
    let configured = fake.claude.configure(&auto, true).await.unwrap();
    assert_eq!(configured, Applied::Reopen);
}

#[tokio::test]
async fn an_open_at_auto_needs_a_model_that_has_it() {
    let folder = tempfile::tempdir().unwrap();
    let open = |model: &str| {
        let settings = TurnSettings {
            model: model.into(),
            ..fake_settings(Permission::Auto)
        };
        let mut request = fake_request("cli", &settings, None);
        request.launch = Launch {
            cwd: settings.cwd,
            ..look_launch("cli", folder.path())
        };
        request.launch.env.push((VERSION.into(), "2.9.20".into()));
        Connection::open(request, DriverSink::channel().0)
    };
    let error = open("small").await.err().expect("it has no Auto");
    assert_eq!(
        error.to_string(),
        "Claude Code can't run this session at “Auto”."
    );
    let AppError::AgentSession { code, .. } = error else {
        panic!("{error:?}")
    };
    assert_eq!(code, AgentSessionRefusal::PermissionNotOffered);
    assert!(folder.path().join("ended").exists(), "its process is gone");
    // What it said still counts for every other model.
    let known = Auto::known_to(Asker::Page, "2.9.20");
    assert_eq!(known, Auto::For(vec!["default".into()]));
    // Of one that its list doesn't name, Claude says it itself.
    assert!(open(NO_AUTO).await.is_err());
    let (_, capabilities) = open(UNLISTED).await.unwrap();
    let both = vec!["default".to_string(), UNLISTED.into()];
    assert_eq!(capabilities.auto_models, Some(both));
    let (_, capabilities) = open("").await.unwrap();
    assert!(capabilities.permissions.contains(&Permission::Auto));
}

#[tokio::test]
async fn an_open_at_auto_goes_by_claudes_word_where_its_list_says_nothing() {
    let auto = Permission::Auto;
    let refused = Some(LACKS_AUTO);
    // Nobody said no.
    let unanswered = Some("Claude Code didn't change the permission: Claude Code didn't answer.");
    let another = "Claude Code didn't start: This session was started with another account";
    for (at, (kind, model, error)) in [
        ("cli", UNLISTED, None),
        ("no-autos", UNLISTED, None),
        ("cli", NO_AUTO, refused),
        ("checks-late", NO_AUTO, refused),
        ("names-another", UNLISTED, refused),
        ("mute-auto", UNLISTED, unanswered),
        ("ends-at-auto", UNLISTED, unanswered),
        ("ends-at-auto-and-says-why", UNLISTED, Some(another)),
        // Nobody could look, and this one the list names.
        ("unlisted", UNLISTED, refused),
        ("no-autos", "default", refused),
        ("no-autos", "", refused),
    ]
    .into_iter()
    .enumerate()
    {
        let version = format!("2.9.{}", 160 + at);
        let is_held = error.is_none();
        let opened = Fake::try_model(kind, model, auto, &version).await;
        let Auto::For(known) = Auto::known_to(Asker::Page, &version) else {
            let said = opened.err().map(|e| e.to_string());
            assert!(!is_held, "{kind} {model}");
            assert_eq!(said.as_deref(), error, "{kind} {model}");
            continue;
        };
        assert_eq!(
            known.contains(&model.to_string()),
            is_held,
            "{kind} {model}"
        );
        if !is_held {
            let said = opened.err().map(|e| e.to_string());
            assert_eq!(said.as_deref(), error, "{kind}");
            continue;
        }
        let mut fake = opened.unwrap();
        // The engine refuses a session whose abilities don't offer its level.
        assert!(fake.capabilities.permissions.contains(&auto), "{kind}");
        let names = fake.capabilities.auto_models.clone().unwrap();
        assert!(names.contains(&model.to_string()), "{kind}");
        assert_eq!(changes_heard(&fake.ask("Hello").await), ["auto"]);
    }
}

/// The yes can be about the one it went to, so it is remembered for neither. The session opens.
#[tokio::test]
async fn a_yes_to_auto_during_a_switch_is_remembered_for_no_model() {
    let (auto, before) = (Permission::Auto, "claude-opus-5");
    let mut fake = Fake::with_model("switches-at-auto", before, auto, "2.9.180").await;
    assert!(fake.capabilities.permissions.contains(&auto));
    let offered = fake.capabilities.auto_models.clone().unwrap();
    assert!(offered.contains(&before.to_string()), "{offered:?}");
    let Auto::For(known) = Auto::known_to(Asker::Page, "2.9.180") else {
        panic!("its list is known")
    };
    assert!(!known.iter().any(|one| one == before || one == UNLISTED));
    fake.settings.model = UNLISTED.into();
    assert_eq!(changes_heard(&fake.ask("Hello").await), ["auto", "auto"]);
    let Auto::For(known) = Auto::known_to(Asker::Page, "2.9.180") else {
        panic!("its list is known")
    };
    assert!(
        known.contains(&UNLISTED.to_string()),
        "asked again: {known:?}"
    );
}

#[tokio::test]
async fn a_session_that_edits_opens_with_the_rules_of_its_folder() {
    const EVERY_FILE: &str = "Edit(**)";
    let folder = tempfile::tempdir().unwrap();
    let told =
        "Git couldn't say where this repository's hooks are, so Claude asks before every edit.";
    for broken in [false, true] {
        if broken {
            std::fs::write(folder.path().join(".git"), "gitdir: nowhere").unwrap();
        }
        let settings = TurnSettings {
            cwd: folder.path().to_path_buf(),
            ..settings(Access::Edit, Permission::EditFreely)
        };
        let mut fake = Fake::from(fake_request("cli", &settings, None)).await;
        let given = fake.ask("Hello").await;
        let args = given["args"].as_array().unwrap();
        let at = args.iter().position(|arg| arg == "--settings");
        let own = args[at.expect("rules at the start") + 1].as_str().unwrap();
        let own: Value = serde_json::from_str(own).unwrap();
        let rules = own["permissions"]["ask"].as_array().unwrap();
        assert!(rules.contains(&json!("Edit(**/.husky/**)")), "{rules:?}");
        assert_eq!(rules.contains(&json!(EVERY_FILE)), broken, "{rules:?}");

        // Not at Auto, where these rules aren't.
        let notes = fake.capabilities.notes.iter();
        let levels: Vec<_> = notes
            .filter(|note| note.text == told)
            .map(|note| note.feature.as_str())
            .collect();
        let expected: &[&str] = if broken { &["editFreely"] } else { &[] };
        assert_eq!(levels, expected);
    }
}

#[tokio::test]
async fn a_mode_the_cli_changed_is_put_back_before_a_turn() {
    let mut fake = Fake::open("cli", Permission::EditFreely, None).await;
    let first = fake.ask("drift").await;
    assert_eq!(
        first["heard"].as_array().unwrap().len(),
        1,
        "only initialize"
    );
    // The frame that says so may still be on its way.
    tokio::time::timeout(HANG_GUARD, async {
        loop {
            let second = fake.ask("Hello").await;
            let mode = json!({ "subtype": "set_permission_mode", "mode": "acceptEdits" });
            if second["heard"].as_array().unwrap().last() == Some(&mode) {
                break;
            }
        }
    })
    .await
    .expect("the mode is put back");
}

/// The report can be read before the change that got the answer goes on.
#[tokio::test]
async fn a_mode_reported_right_after_an_answer_is_put_back_too() {
    let mut fake = Fake::open("moves-on", Permission::EditFreely, None).await;
    let manual = fake.at(Permission::AskAll);
    assert_eq!(fake.change(&manual).await.unwrap(), Applied::Now);
    // This turn ends after the report, so that has been read.
    assert_eq!(fake.overheard().await, ["default"]);
    fake.settings = manual;
    let given = fake.ask("Hello").await;
    assert_eq!(changes_heard(&given), ["default"; 2]);
}

impl Fake {
    /// At Manual, with a report of Accept edits after that answer which has been read.
    async fn moved_from_manual(kind: &str) -> Self {
        let mut fake = Self::open(kind, Permission::EditFreely, None).await;
        fake.settings = fake.at(Permission::AskAll);
        let manual = fake.settings.clone();
        assert_eq!(fake.change(&manual).await.unwrap(), Applied::Now);
        assert_eq!(fake.overheard().await, ["default"]);
        fake
    }
}

/// A report that is read only once the turn has begun belongs to that turn, so each of these two
/// goes on until one was read in time.
#[tokio::test]
async fn a_turn_starts_only_in_the_mode_that_was_named_last() {
    let seen = tokio::time::timeout(HANG_GUARD, async {
        loop {
            let mut fake = Fake::moved_from_manual("moves-twice").await;
            let heard = changes_heard(&fake.ask("Hello").await);
            if heard == ["default"; 3] {
                break;
            }
            assert_eq!(heard, ["default"; 2], "one was too late");
        }
    });
    seen.await.expect("a second correction before the message");
}

#[tokio::test]
async fn a_turn_is_refused_when_claude_keeps_leaving_its_mode() {
    let mut fake = Fake::moved_from_manual("keeps-moving").await;
    let mut before = 1;
    let refused = tokio::time::timeout(HANG_GUARD, async {
        loop {
            match fake.turn("not sent", None).await {
                Ok(()) => before = changes_heard(&fake.answered().await.0).len(),
                Err(error) => break error,
            }
        }
    });
    let refused = refused.await.expect("it is refused").to_string();
    assert_eq!(refused, "Claude Code can't run this session at “Manual”.");
    assert_eq!(fake.live().doubt, None, "each answer named the mode");
    // The first message Claude reads after it is this one.
    let given = fake.anyhow("Hello").await;
    assert_eq!(texts(&given), ["Hello"]);
    assert_eq!(changes_heard(&given).len(), before + super::MODE_TRIES);
}

/// Claude has left Auto for Accept edits, where the rules may be all that still asks.
#[tokio::test]
async fn a_refused_level_leaves_its_rules_where_claude_left_the_old_one() {
    let mut fake = Fake::open("drifts-loose", Permission::Auto, None).await;
    fake.ask("drift").await;
    // This turn ends after the report, so that has been read.
    assert_eq!(fake.overheard().await, [] as [String; 0]);
    let manual = fake.at(Permission::AskAll);
    let refused = fake.change(&manual).await.unwrap_err();
    let words = "Claude Code can't run this session at “Manual”.";
    assert_eq!(refused.to_string(), words);
    assert_eq!(fake.overheard().await, ["rules", "default"]);

    fake.is_given_up().await;
    assert_eq!(fake.change(&manual).await.unwrap(), Applied::InPart);
    fake.settings = manual;
    fake.is_given_up().await;
    let heard = fake.overheard().await;
    assert_eq!(heard, ["rules", "default", "rules", "default"]);
}

/// Claude has left Auto by itself and doesn't take it again, so nothing may say that the process
/// is there.
#[tokio::test]
async fn a_refused_auto_that_was_in_force_is_in_force_no_longer() {
    let words = "Claude Code can't run this session at “Auto”.";
    let mut fake = Fake::open("loses-auto", Permission::Auto, None).await;
    let other = TurnSettings {
        model: "other".into(),
        ..fake.settings.clone()
    };
    let refused = fake.change(&other).await.unwrap_err();
    assert_eq!(refused.to_string(), words);
    fake.settings = other.clone();
    assert_eq!(fake.change(&other).await.unwrap(), Applied::Reopen);
    fake.is_given_up().await;
    assert_eq!(
        fake.overheard().await,
        ["other", "auto"],
        "nothing after it"
    );

    // It left for another mode with no change of ours, which the next turn finds.
    let mut fake = Fake::open("loses-auto", Permission::Auto, None).await;
    assert_eq!(fake.drifts_for_good().await.to_string(), words);
    // Nobody here knows that mode, so it counts as looser than Auto and Auto goes out again.
    let same = fake.settings.clone();
    assert_eq!(fake.change(&same).await.unwrap(), Applied::InPart);
    fake.is_given_up().await;
    assert_eq!(fake.overheard().await, ["auto"; 2]);
}

impl Fake {
    /// The process leaves its mode after a turn and refuses the way back: how the next turn
    /// fails.
    async fn drifts_for_good(&mut self) -> AppError {
        self.ask("drift").await;
        let refused = tokio::time::timeout(HANG_GUARD, async {
            loop {
                // The frame that says so may still be on its way.
                match self.turn("Hello", None).await {
                    Ok(()) => drop(self.answered().await),
                    Err(error) => break error,
                }
            }
        });
        refused.await.expect("the mode is asked for again")
    }
}

/// Claude can begin a turn by itself on that process, so Manual goes out to it again.
#[tokio::test]
async fn the_level_claude_left_for_by_itself_is_not_forgotten() {
    use Permission::{AskAll, EditFreely};
    let mut fake = Fake::open("drifts-loose", AskAll, None).await;
    let refused = fake.drifts_for_good().await.to_string();
    assert_eq!(refused, "Claude Code can't run this session at “Manual”.");
    // Read here, since every later pick is answered as if it were Manual.
    assert_eq!(fake.live().doubt, Some(vec![EditFreely]));
    let manual = fake.at(AskAll);
    assert_eq!(fake.change(&manual).await.unwrap(), Applied::InPart);
    fake.is_given_up().await;
    assert_eq!(fake.overheard().await, ["default", "rules", "default"]);
}

/// A switch out of Auto ends at Manual, also when Claude doesn't say so.
#[tokio::test]
async fn a_refused_auto_with_no_mode_reported_counts_as_manual() {
    let mut fake = Fake::open("refuses-auto", Permission::Auto, None).await;
    let other = TurnSettings {
        model: "other".into(),
        ..fake.settings.clone()
    };
    let refused = fake.change(&other).await.unwrap_err();
    let words = "Claude Code can't run this session at “Auto”.";
    assert_eq!(refused.to_string(), words);
    assert_eq!(fake.live().doubt, Some(vec![Permission::AskAll]));
    assert_eq!(fake.change(&other).await.unwrap(), Applied::Reopen);
    fake.settings = other;
    fake.is_given_up().await;
    assert_eq!(
        fake.overheard().await,
        ["other", "auto"],
        "nothing after it"
    );
}

/// Claude can leave Auto with its model, so the engine asks after a change of that. An effort
/// says nothing of the permission.
#[tokio::test]
async fn a_model_change_says_whether_auto_may_be_lost() {
    use Permission::{Auto, Full};
    let lacks = Some("Claude Code can't run this session at “Auto”.");
    let mute = Some("Claude Code didn't switch the model: Claude Code didn't answer.");
    let refused = Some("Claude Code didn't switch the model: Model 'none' not found");
    let effort = Some("Claude Code didn't change the effort: Claude Code didn't answer.");
    for (kind, start, (model, level), error, is_unsure) in [
        ("refuses-auto", Auto, ("other", ""), lacks, true),
        // The same model by its other name, which still goes out.
        ("mute-model", Auto, ("default", ""), mute, true),
        ("mute-model", Full, ("default", ""), mute, false),
        ("mute-effort", Auto, ("", "low"), effort, false),
        ("keeps-auto", Auto, ("none", ""), refused, false),
        // Never sent.
        ("cli", Auto, ("small", ""), lacks, false),
        ("keeps-auto", Auto, ("other", ""), None, false),
    ] {
        let mut fake = Fake::open(kind, start, None).await;
        assert!(!fake.claude.is_unsure_of_permission(), "{kind}");
        let next = TurnSettings {
            model: model.into(),
            effort: level.into(),
            ..fake.settings.clone()
        };
        let failed = fake.change(&next).await.err().map(|e| e.to_string());
        assert_eq!(failed.as_deref(), error, "{kind} {start:?} {model}");
        let says = fake.claude.is_unsure_of_permission();
        assert_eq!(says, is_unsure, "{kind} {start:?} {model}");
    }

    // A session that plans has no Auto to lose, and gets no message about its permission.
    let plan = TurnSettings {
        access: Access::Plan,
        ..fake_settings(Auto)
    };
    let mut fake = Fake::from(fake_request("cli", &plan, None)).await;
    let small = TurnSettings {
        model: "small".into(),
        ..plan
    };
    assert_eq!(fake.change(&small).await.unwrap(), Applied::Now);
    assert_eq!(fake.live().doubt, None);
}

/// Claude took the model, which goes out first, so whatever ends the change after it can leave
/// Claude at Manual.
#[tokio::test]
async fn a_change_that_stops_after_its_model_leaves_auto_in_doubt() {
    use Permission::{AskAll, Auto};
    // Each is told the same model by its other name, "default", which is also Manual's.
    for (kind, effort, permission, heard) in [
        ("refuses-effort", "low", Auto, &["default", "low"][..]),
        ("mute-effort", "low", Auto, &["default", "low"]),
        ("mute-auto", "", Auto, &["default", "auto"]),
        ("unheard-rules", "", AskAll, &["default", "rules"]),
        ("no-rules", "", AskAll, &["default", "rules"]),
        // The rules stay: at Manual they may be all that still asks.
        ("drifts-loose", "", AskAll, &["default", "rules", "default"]),
        ("mute-manual", "", AskAll, &["default", "rules", "default"]),
    ] {
        let mut fake = Fake::open(kind, Auto, None).await;
        let before = fake.settings.clone();
        let next = TurnSettings {
            model: "default".into(),
            effort: effort.into(),
            permission,
            ..before.clone()
        };
        let changed = fake.change(&next).await;
        assert!(!matches!(changed, Ok(Applied::Now)), "{kind}");
        assert!(fake.claude.is_unsure_of_permission(), "{kind}");
        let without_effort = TurnSettings {
            model: next.model.clone(),
            ..before.clone()
        };
        for back in [without_effort, before] {
            let again = fake.change(&back).await.unwrap();
            assert_eq!(again, Applied::Reopen, "{kind} {:?}", back.model);
        }
        assert!(fake.claude.is_unsure_of_permission(), "{kind}");
        assert_eq!(fake.overheard().await, heard, "{kind}: nothing after it");
    }
}

/// Only a new process ends a doubt, so a change that goes through may leave none.
#[tokio::test]
async fn a_model_that_keeps_auto_leaves_no_doubt() {
    let mut fake = Fake::open("keeps-auto", Permission::Auto, None).await;
    fake.settings.model = "other".into();
    let other = fake.settings.clone();
    for _ in 0..2 {
        assert_eq!(fake.change(&other).await.unwrap(), Applied::Now);
        assert_eq!(fake.live().doubt, None);
    }
    let given = fake.ask("Hello").await;
    assert_eq!(changes_heard(&given), ["other", "auto"]);
}

// ----------------------------------------------------------------- a switch of Claude's own

#[test]
fn a_model_reads_as_people_say_it() {
    for (id, name) in [
        ("claude-opus-4-8", "Opus 4.8"),
        ("claude-opus-5", "Opus 5"),
        ("claude-fable-5-2", "Fable 5.2"),
        ("claude-haiku-4-5-20251001", "Haiku 4.5"),
        ("claude-opus-5-20270101", "Opus 5"),
        ("claude-opus-4-8[1m]", "Opus 4.8"),
        ("us.anthropic.claude-opus-4-8", "Opus 4.8"),
        // These don't read that way.
        ("claude-3-5-sonnet-20241022", "claude-3-5-sonnet-20241022"),
        ("claude-opus", "claude-opus"),
        ("claude-opus-4-8-1", "claude-opus-4-8-1"),
        ("claude-opus-4-8-fast[1m]", "claude-opus-4-8-fast[1m]"),
        ("claude-", "claude-"),
        ("my-claude-opus-4-8", "my-claude-opus-4-8"),
        ("opus", "opus"),
        ("é", "é"),
        ("", ""),
    ] {
        assert_eq!(protocol::model_name(id), name);
    }
}

#[test]
fn a_model_goes_by_the_name_its_list_has() {
    let models = switching_models();
    for (id, name) in [
        ("claude-opus-5-6", "opus"),
        ("claude-fable-5-2", "fable"),
        ("fable", "fable"),
        (UNLISTED, UNLISTED),
    ] {
        assert_eq!(protocol::listed_name(&models, id), name);
    }
    assert_eq!(protocol::listed_name(&Value::Null, "a"), "a");
    // Only `default` stands for it, which names no model.
    let alone = json!([{ "value": "default", "resolvedModel": "claude-opus-5-6" }]);
    let name = protocol::listed_name(&alone, "claude-opus-5-6");
    assert_eq!(name, "claude-opus-5-6");
}

fn goes_to(model: &str, more: Value) -> Value {
    let mut frame = json!({ "type": "system", "subtype": "model_refusal_fallback",
        "original_model": "claude-fable-5-2", "fallback_model": model });
    let more = more.as_object().unwrap().clone();
    frame.as_object_mut().unwrap().extend(more);
    frame
}

fn switched_to(model: &str) -> Value {
    json!({ "kind": "modelSwitched", "model": model })
}

fn note_of_switch(name: &str) -> Value {
    let text = format!("Claude switched to {name}, because its safety check flagged this message.");
    note("modelRerouted", &text)
}

/// A turn on a connection that has listed its models.
fn started_with_models() -> Played {
    let mut played = started();
    played.json(
        json!({ "type": "control_response", "response": { "subtype": "success",
        "request_id": "i", "response": { "models": switching_models() } } }),
    );
    played
}

#[test]
fn a_switch_is_told_once_a_turn_and_reported_each_time() {
    let mut played = started_with_models();
    let session = || json!({ "scope": "session" });
    let opus = [switched_to("opus"), note_of_switch("Opus 5.6")];
    assert_eq!(played.json(goes_to("claude-opus-5-6", session())), opus);
    let again = played.json(goes_to("claude-opus-5-6", json!({})));
    assert_eq!(again, opus[..1]);
    let other = [switched_to(UNLISTED), note_of_switch("Opus 4.8")];
    assert_eq!(played.json(goes_to(UNLISTED, session())), other);
    played.json(result(json!({ "user_message_uuids": ["u1"] })));
    played.act(&json!({ "do": "turn", "uuid": "u2" }));
    assert_eq!(played.json(goes_to(UNLISTED, session())), other);
}

#[test]
fn a_subagents_switch_changes_no_model() {
    let mut played = started();
    let text =
        "A subagent answered with Opus 4.8, because Claude's safety check flagged its request.";
    let told = played.json(goes_to(UNLISTED, json!({ "scope": "local" })));
    assert_eq!(told, [note("modelRerouted", text)]);
    assert_eq!(played.mapper.switched(), None);
}

/// The answer to a request of ours, by its id.
fn model_answer(id: &str, subtype: &str) -> Value {
    json!({ "type": "control_response", "response": { "subtype": subtype, "request_id": id } })
}

#[test]
fn whichever_model_came_last_counts() {
    let is_left = |frames: &[&Value]| {
        let mut played = started();
        played.mapper.asks_for_model("m1");
        for frame in frames {
            played.json((*frame).clone());
        }
        played.mapper.switched().is_some()
    };
    let switch = goes_to(UNLISTED, json!({}));
    let took = model_answer("m1", "success");
    assert!(!is_left(&[&switch, &took]));
    assert!(is_left(&[&took, &switch]));
    assert!(is_left(&[&switch]), "no answer");
    assert!(is_left(&[&switch, &model_answer("m1", "error")]));
    assert!(is_left(&[&switch, &model_answer("e1", "success")]));
}

/// A message of the main thread, by `model`.
fn by(id: &str, model: &str) -> Value {
    let mut frame = assistant(id, json!({ "type": "text", "text": id }));
    frame["message"]["model"] = json!(model);
    frame
}

#[test]
fn a_message_by_the_old_model_says_that_claude_is_back_there() {
    const OLD: &str = "claude-fable-5-2";
    let switches = |events: &[Value]| -> Vec<Value> {
        let told = events.iter();
        let told = told
            .filter(|event| ["modelSwitched", "note"].contains(&event["kind"].as_str().unwrap()));
        told.cloned().collect()
    };
    let begins = |model: &str| {
        json!({ "type": "stream_event", "event": { "type": "message_start",
        "message": { "id": "s", "model": model } } })
    };
    let with = |mut frame: Value, key: &str, value: Value| {
        frame[key] = value;
        frame
    };
    let after_leaving = |old: &str, frames: &[Value]| {
        let mut played = started_with_models();
        played.mapper.asks_for_model("m1");
        // One of its own from before the switch says nothing.
        assert!(switches(&played.json(by("m0", OLD))).is_empty());
        let more = json!({ "scope": "session", "original_model": old });
        let told = switches(&played.json(goes_to(UNLISTED, more)));
        assert_eq!(told, [switched_to(UNLISTED), note_of_switch("Opus 4.8")]);
        assert!(switches(&played.json(by("m2", UNLISTED))).is_empty());
        let mut told = Vec::new();
        for frame in frames {
            told.extend(switches(&played.json(frame.clone())));
        }
        (told, played.mapper.switched().map(String::from))
    };
    let after = |frames: &[Value]| after_leaving(OLD, frames);
    let fable = Some("fable".to_string());
    let back = (vec![switched_to("fable")], fable);
    assert_eq!(after(&[by("m3", OLD), by("m4", OLD)]), back);
    assert_eq!(after(&[begins(OLD), by("s", OLD)]), back);
    assert_eq!(after(&[model_answer("m1", "error"), by("m3", OLD)]), back);
    // A message can name the model without what stands behind it, and the session gets it whole.
    const LONG: &str = "claude-fable-5-2[1m]";
    assert_eq!(after(&[by("m3", LONG)]), back);
    let whole = (vec![switched_to(LONG)], Some(LONG.to_string()));
    for model in [OLD, LONG] {
        assert_eq!(after_leaving(LONG, &[by("m3", model)]), whole);
    }

    assert_eq!(
        after(&[model_answer("m1", "success"), by("m3", OLD)]),
        (vec![], None)
    );
    let of_subagent = |frame| with(frame, "parent_tool_use_id", json!("t"));
    for frame in [
        of_subagent(by("m3", OLD)),
        of_subagent(begins(OLD)),
        with(by("m3", OLD), "error", json!("unknown")),
        by("m3", "<synthetic>"),
        by("m3", "claude-opus-5-6"),
    ] {
        let still = (vec![], Some(UNLISTED.to_string()));
        assert_eq!(after(std::slice::from_ref(&frame)), still, "{frame}");
    }
}

/// The other model's reply can begin with a block that says who answers.
#[test]
fn a_block_that_says_who_answers_is_no_item() {
    let stream = |event: Value| json!({ "type": "stream_event", "event": event });
    let who = json!({ "type": "fallback", "from": { "model": "a" }, "to": { "model": "b" } });
    let words = json!({ "type": "text", "text": "Pineapple" });
    let begin = |index: u64, block: &Value| {
        stream(json!({ "type": "content_block_start", "index": index, "content_block": block }))
    };
    let stop = |index: u64| stream(json!({ "type": "content_block_stop", "index": index }));
    let delta = stream(json!({ "type": "content_block_delta", "index": 1,
        "delta": { "type": "text_delta", "text": "Pineapple" } }));
    let start = stream(json!({ "type": "message_start", "message": { "id": "m" } }));
    let empty = json!({ "type": "text", "text": "" });
    let whole = |block: &Value| assistant("m", block.clone());
    let mut both = whole(&who);
    both["message"]["content"] = json!([who, words]);
    for frames in [
        vec![
            start.clone(),
            begin(0, &who),
            whole(&who),
            stop(0),
            begin(1, &empty),
            delta.clone(),
            whole(&words),
            stop(1),
        ],
        // Whole frames alone, and none for that block.
        vec![whole(&who), whole(&words)],
        vec![
            start,
            begin(0, &who),
            stop(0),
            begin(1, &empty),
            delta,
            whole(&words),
            stop(1),
        ],
        vec![both],
    ] {
        let mut played = started();
        for frame in frames {
            played.json(frame);
        }
        let [Item::Text {
            id,
            text,
            r#final: true,
        }] = &played.items()[..]
        else {
            panic!("one text: {:?}", played.items())
        };
        assert_eq!((id.as_str(), text.as_str()), ("m:1", "Pineapple"));
    }
}

// ----------------------------------------------------------------- a message nobody answered

const ERROR: &str = "No pineapple for you";

fn no_fallback() -> Value {
    refuses(json!("u1"))
}

/// `message` = the user's message it is about, as the CLI says itself; `null` for a turn that
/// nobody's message began.
fn refuses(message: Value) -> Value {
    json!({ "type": "system", "subtype": "model_refusal_no_fallback",
        "original_model": "claude-fable-5-2", "refused_user_message_uuid": message })
}

/// An answer that ends as a refusal: a model's own, or the CLI's frame for an error.
fn refused_by(model: &str, text: &str) -> Value {
    let mut frame = assistant("refused", json!({ "type": "text", "text": text }));
    frame["message"]["model"] = json!(model);
    frame["message"]["stop_reason"] = json!("refusal");
    if model == "<synthetic>" {
        frame["error"] = json!("invalid_request");
        frame["is_api_error_message"] = json!(true);
    }
    frame
}

fn ends_declined(more: Value) -> Value {
    let mut end = result(
        json!({ "is_error": true, "terminal_reason": "api_error", "result": ERROR,
            "user_message_uuids": ["u1"] }),
    );
    let more = more.as_object().unwrap().clone();
    end.as_object_mut().unwrap().extend(more);
    end
}

/// The beginning of an answer, and words of it that only streamed.
fn begins() -> Value {
    json!({ "type": "stream_event", "event": { "type": "message_start",
        "message": { "id": "m", "model": "claude-fable-5-2" } } })
}

fn streams() -> [Value; 3] {
    let event = |event: Value| json!({ "type": "stream_event", "event": event });
    [
        begins(),
        event(json!({ "type": "content_block_start", "index": 0,
            "content_block": { "type": "text", "text": "" } })),
        event(json!({ "type": "content_block_delta", "index": 0,
            "delta": { "type": "text_delta", "text": "Half a pine" } })),
    ]
}

/// Whole messages that say who answers now, or what the model thinks, and nothing yet.
fn no_answers() -> [Value; 2] {
    let who = json!({ "type": "fallback", "from": { "model": "a" }, "to": { "model": "b" } });
    let thought = json!({ "type": "thinking", "thinking": "A pineapple", "signature": "" });
    [assistant("m", who), assistant("m", thought)]
}

/// The attempt can still break off behind it.
#[test]
fn only_words_or_a_tool_take_the_mark_back() {
    let words = || assistant("m", json!({ "type": "text", "text": "Pineapple" }));
    let runs = || assistant("m", bash("t", "ls"));
    let again = |played: &Played| {
        let events = played.events();
        events.contains(&DriverEvent::NotWithheld)
    };
    for quiet in no_answers() {
        for answers in [words(), runs()] {
            let mut played = started();
            let error = refused_by("<synthetic>", ERROR);
            for frame in [asking(&["u1"]), no_fallback(), error, asking(&["u1"])] {
                played.json(frame);
            }
            played.json(quiet.clone());
            assert!(!again(&played), "{quiet}");
            // One frame can hold both.
            let mut both = quiet.clone();
            let block = answers["message"]["content"][0].clone();
            both["message"]["content"]
                .as_array_mut()
                .unwrap()
                .push(block);
            played.json(both);
            assert!(again(&played), "{quiet}");
        }
    }
}

#[test]
fn a_message_the_safety_check_stopped_is_marked() {
    let ends = || ends_declined(json!({}));
    let error = || refused_by("<synthetic>", ERROR);
    let first_try = || refused_by("claude-fable-5-2", "Half a pine");
    let retried = || {
        json!({ "type": "user", "message": { "content": "Again" },
            "refused_message_id": "refused" })
    };
    let of_task = |mut end: Value| {
        end["user_message_uuids"] = Value::Null;
        end["origin"] = json!({ "kind": "task-notification" });
        end
    };
    let twice = vec![
        requesting(),
        first_try(),
        retried(),
        requesting(),
        first_try(),
        no_fallback(),
        error(),
        ends(),
    ];
    let failed = r#"Failed Some("No pineapple for you") []"#;
    let marked = vec!["withheld Flagged", failed];
    for (name, frames) in [
        (
            "both frames",
            vec![requesting(), no_fallback(), error(), ends()],
        ),
        ("the system's alone", vec![no_fallback(), ends()]),
        ("the error's alone", vec![requesting(), error(), ends()]),
        ("after a second try", twice),
        (
            "a refusal behind it",
            vec![no_fallback(), first_try(), ends()],
        ),
        (
            "other numbers in the result",
            vec![
                error(),
                ends_declined(json!({ "num_turns": 0, "terminal_reason": null })),
            ],
        ),
        (
            "a result that says it went well",
            vec![
                no_fallback(),
                ends_declined(json!({ "is_error": false, "terminal_reason": "completed" })),
            ],
        ),
        (
            "a hook that speaks up too",
            vec![
                error(),
                hook_says(),
                ends_declined(json!({ "num_turns": 0 })),
            ],
        ),
        (
            "an abort nobody asked for",
            vec![
                error(),
                ends_declined(json!({ "terminal_reason": "aborted_streaming" })),
            ],
        ),
        (
            "behind a task's empty result",
            vec![error(), of_task(result(json!({ "num_turns": 0 }))), ends()],
        ),
    ] {
        assert_eq!(led_to(name, &frames), marked, "{name}");
    }

    let stopped = [error(), stops(), ends()];
    assert_eq!(
        led_to("stopped", &stopped),
        ["withheld Flagged", "Stopped None []"]
    );
    let steer = [requesting(), sends("s"), error(), ends()];
    let held = r#"Failed Some("No pineapple for you") ["s"]"#;
    assert_eq!(led_to("a steer", &steer), ["withheld Flagged", held]);
    // Only that one.
    let next = json!({ "do": "turn", "uuid": "u2" });
    let next = [error(), ends(), next, answers(&["u2"])];
    let expected = ["withheld Flagged", failed, "Done None []"];
    assert_eq!(led_to("the next", &next), expected);
    // A turn of the CLI's own, which can say so only at its end.
    let of_clis = of_task(ends_declined(json!({ "num_turns": 0 })));
    for frames in [vec![requesting(), error()], vec![no_fallback()]] {
        let frames = [vec![answers(&["u1"])], frames, vec![of_clis.clone()]].concat();
        let expected = ["Done None []", "cli turn []", "withheld Flagged", failed];
        assert_eq!(led_to("the CLI's own", &frames), expected);
    }
}

#[test]
fn a_message_that_was_answered_after_all_is_not_marked() {
    let error = || refused_by("<synthetic>", ERROR);
    // What is left of a first try before any word.
    let first_try = || {
        let mut frame = refused_by("claude-fable-5-2", "");
        frame["message"]["content"] = json!([]);
        frame
    };
    let words = || assistant("m", json!({ "type": "text", "text": "Pineapple" }));
    let of_subagent = |mut frame: Value| {
        frame["parent_tool_use_id"] = json!("t");
        frame
    };
    for (name, frames) in [
        (
            "a second try",
            vec![requesting(), first_try(), requesting(), words()],
        ),
        ("a refusal in front", vec![first_try(), words()]),
        ("a refusal and no more", vec![requesting(), first_try()]),
        (
            "a request after it",
            vec![no_fallback(), error(), requesting()],
        ),
        ("an answer after it", vec![no_fallback(), error(), words()]),
        ("one that begins", vec![no_fallback(), begins()]),
        (
            "a switch",
            vec![no_fallback(), goes_to(UNLISTED, json!({})), words()],
        ),
        ("a subagent's", vec![words(), of_subagent(error())]),
    ] {
        let mut played = started();
        for frame in frames.iter().chain([&answers(&["u1"])]) {
            played.json(frame.clone());
        }
        assert_eq!(played.ends(), [(Outcome::Done, None, vec![])], "{name}");
        let mut is_held = false;
        for event in played.events() {
            is_held = match event {
                DriverEvent::Withheld { .. } => true,
                DriverEvent::NotWithheld => {
                    assert!(is_held, "{name}: nothing to take back");
                    false
                }
                _ => is_held,
            };
        }
        assert!(!is_held, "{name}");
        let is_text = |item: &&Item| matches!(item, Item::Text { .. });
        let texts = played.items().iter().filter(is_text).count();
        assert_eq!(texts, usize::from(frames.contains(&words())), "{name}");
    }
    let next = json!({ "do": "turn", "uuid": "u2" });
    let between = [answers(&["u1"]), no_fallback(), next, answers(&["u2"])];
    let expected = ["Done None []", "Done None []"];
    assert_eq!(led_to("between two turns", &between), expected);
    // The CLI's own turn that ends in front of ours is the flagged one.
    let in_front = [
        error(),
        ends_declined(json!({ "user_message_uuids": ["other"] })),
        answers(&["u1"]),
    ];
    let taken_back = ["withheld Flagged", "not withheld", "Done None []"];
    assert_eq!(led_to("in front", &in_front), taken_back);
    // Another failure, whatever its words say.
    let mut other = error();
    other["message"]["stop_reason"] = json!("stop_sequence");
    let ends = ends_declined(json!({ "result": "Claude's safety check flagged this message" }));
    assert_eq!(
        led_to("another failure", &[other, ends]),
        [r#"Failed Some("Claude's safety check flagged this message") []"#]
    );
}

/// How the turn goes on from there can be a Stop, a quit or the end of the process, and none of them
/// has a result.
#[test]
fn a_flagged_message_is_marked_as_soon_as_claude_says_so() {
    let error = || refused_by("<synthetic>", ERROR);
    let marks = |played: &mut Played, frame: Value| -> Vec<String> {
        let events = played.json(frame).into_iter();
        let marks = events.filter_map(|event| match event["kind"].as_str()? {
            "withheld" => Some(event["why"].as_str()?.to_string()),
            kind @ ("notWithheld" | "turnDone" | "steerRead") => Some(kind.to_string()),
            _ => None,
        });
        marks.collect()
    };
    let none: &[&str] = &[];

    let mut played = started();
    for (frame, expected) in [
        (asking(&["u1"]), none),
        (no_fallback(), &["flagged"]),
        (error(), none),
        // The CLI tries again, and this one is flagged too.
        (asking(&["u1"]), none),
        (error(), none),
        (ends_declined(json!({})), &["flagged", "turnDone"]),
    ] {
        assert_eq!(marks(&mut played, frame.clone()), expected, "{frame}");
    }

    // Only an answer takes it back, or a result that says that there was one.
    let words = assistant("m", json!({ "type": "text", "text": "Pineapple" }));
    for (frame, expected) in [
        (words, &["notWithheld"][..]),
        (answers(&["u1"]), &["notWithheld", "turnDone"]),
    ] {
        let mut played = started();
        for frame in [asking(&["u1"]), error(), asking(&["u1"]), begins()] {
            let is_flagged = marks(&mut played, frame.clone()) == ["flagged"];
            assert_eq!(is_flagged, frame == error(), "{frame}");
        }
        assert_eq!(marks(&mut played, frame.clone()), expected, "{frame}");
    }

    // Nothing had said whose it was, and the next request leaves ours out.
    let mut played = started();
    assert_eq!(marks(&mut played, error()), ["flagged"]);
    assert_eq!(marks(&mut played, requesting()), ["notWithheld"]);

    // A turn of the CLI's own in front of ours names nothing of ours, and ours is still to come.
    let mut played = started();
    for (frame, expected) in [
        (requesting(), none),
        (refuses(Value::Null), none),
        (error(), none),
        (ends_declined(json!({ "user_message_uuids": null })), none),
    ] {
        // Its result says whose it is by its origin.
        let mut frame = frame;
        if frame["type"] == "result" {
            frame["origin"] = json!({ "kind": "task-notification" });
        }
        assert_eq!(marks(&mut played, frame.clone()), expected, "{frame}");
    }
    assert_eq!(marks(&mut played, asking(&["u1"])), none);
    assert_eq!(marks(&mut played, error()), ["flagged"]);

    // The refusal says itself whose it is, whatever the request before it named. Claude has read
    // the steer that it names.
    for (request, message, expected) in [
        (requesting(), json!("u1"), &["flagged"][..]),
        (requesting(), json!("other"), none),
        // The CLI never reads it ahead of ours: this only shows that nothing breaks.
        (requesting(), json!("s"), &["steerRead"]),
        (requesting(), Value::Null, none),
        (asking(&["u1"]), json!("s"), &["steerRead", "flagged"]),
        (asking(&["u1"]), Value::Null, &["flagged"]),
        (
            json!({ "type": "system", "subtype": "none" }),
            json!("other"),
            none,
        ),
    ] {
        let mut played = started();
        played.act(&sends("s"));
        played.json(request.clone());
        let refusal = refuses(message.clone());
        assert_eq!(marks(&mut played, refusal), expected, "{request} {message}");
    }

    // The Stop took ours out of the queue while that one ran, before any request said whose it is.
    let mut played = started();
    assert_eq!(marks(&mut played, error()), ["flagged"]);
    interrupts(&mut played);
    let ended = marks(&mut played, cancelled(&["u1"]));
    assert_eq!(ended, ["notWithheld", "turnDone"]);

    // No turn runs.
    let mut played = started();
    played.json(answers(&["u1"]));
    assert_eq!(marks(&mut played, no_fallback()), none);
}

/// A request and the beginning of a message are no answer. How the turn ends goes by this attempt.
#[test]
fn a_second_attempt_that_breaks_off_leaves_the_mark() {
    let error = |kind: Option<&str>, reason: &str, text: &str| {
        let mut frame = refused_by("<synthetic>", text);
        frame["message"]["stop_reason"] = json!(reason);
        frame["error"] = json!(kind);
        frame
    };
    let fails = |text: &str, status: i64| {
        ends_declined(json!({ "result": text, "api_error_status": status }))
    };
    let failed = |words: &str| (Outcome::Failed, Some(words.to_string()));
    let overloaded = || {
        (
            error(None, "stop_sequence", "Overloaded"),
            fails("Overloaded", 529),
        )
    };
    let limit = "5-hour limit reached ∙ resets 3am";
    let limited = (
        error(Some("rate_limit"), "stop_sequence", limit),
        fails(limit, 429),
    );
    let other = Some("invalid_request");
    let broken_off = "nobody's Stop";
    let words = "It broke off";
    let mut breaks_off = aborted(&["u1"]);
    breaks_off["result"] = json!(words);
    for (how, first, second, ends_as, is_limited) in [
        ("the process ends", other, None, None, false),
        ("a Stop", other, None, Some((Outcome::Stopped, None)), false),
        (
            "another error",
            other,
            Some(overloaded()),
            Some(failed("Overloaded")),
            false,
        ),
        ("a limit", other, Some(limited), Some(failed(limit)), true),
        (
            broken_off,
            other,
            Some((begins(), breaks_off)),
            Some(failed(words)),
            false,
        ),
        // The first one's limit says nothing of the second.
        (
            "an error behind a limit",
            Some("rate_limit"),
            Some(overloaded()),
            Some(failed("Overloaded")),
            false,
        ),
    ] {
        for is_flagged in [true, false] {
            let readable = Readable::default();
            let setup = Setup {
                readable: readable.clone(),
                ..setup()
            };
            let mut played = Played::new(setup);
            played.json(init());
            played.act(&json!({ "do": "turn", "uuid": "u1" }));
            let file = PathBuf::from("C:/a.zip");
            played.mapper.allow_read("u1", vec![file.clone()]);
            let reason = if is_flagged {
                "refusal"
            } else {
                "stop_sequence"
            };
            for frame in [
                asking(&["u1"]),
                error(first, reason, ERROR),
                asking(&["u1"]),
            ] {
                played.json(frame);
            }
            for frame in streams() {
                played.json(frame);
            }
            assert!(readable.holds(&file), "{how}: it can still be answered");
            match (&ends_as, &second) {
                (_, Some((error, end))) => {
                    played.json(error.clone());
                    played.json(end.clone());
                }
                (Some(_), None) => {
                    interrupts(&mut played);
                    played.json(aborted(&["u1"]));
                }
                (None, None) => played.mapper.cut_off(),
            }
            let ends = played
                .ends()
                .into_iter()
                .map(|(outcome, error, _)| (outcome, error));
            let mut expected: Vec<_> = ends_as.clone().into_iter().collect();
            if how == broken_off && !is_flagged {
                expected[0].0 = Outcome::Interrupted;
            }
            assert_eq!(ends.collect::<Vec<_>>(), expected, "{how}");
            let events = played.events();
            let says_limit = |event: &DriverEvent| matches!(event, DriverEvent::Note { code, .. } if code == "limit");
            if is_flagged {
                assert_eq!(events.iter().any(says_limit), is_limited, "{how}");
            }
            assert_eq!(events.iter().any(self::is_flagged), is_flagged, "{how}");
            assert!(!events.contains(&DriverEvent::NotWithheld), "{how}");
            assert_eq!(readable.holds(&file), !is_flagged, "{how}");
        }
    }
}

/// The CLI's own turn was flagged, and tries again with our message in it. That one breaks off.
#[test]
fn what_was_flagged_before_our_message_was_read_isnt_ours() {
    let error = refused_by("<synthetic>", ERROR);
    let readable = Readable::default();
    let setup = Setup {
        readable: readable.clone(),
        ..setup()
    };
    let mut played = Played::new(setup);
    played.json(init());
    played.act(&json!({ "do": "turn", "uuid": "u1" }));
    let file = PathBuf::from("C:/a.zip");
    played.mapper.allow_read("u1", vec![file.clone()]);
    for frame in [requesting(), error, asking(&["u1"])] {
        played.json(frame);
    }
    played.mapper.cut_off();
    assert!(readable.holds(&file));
    assert!(!played.events().iter().any(is_flagged));
}

/// The Stop takes ours out of the queue while Claude works on another message.
#[test]
fn a_stop_takes_back_the_files_of_what_was_flagged_in_front() {
    for is_flagged in [true, false] {
        let readable = Readable::default();
        let setup = Setup {
            readable: readable.clone(),
            ..setup()
        };
        let mut played = Played::new(setup);
        played.json(init());
        played.act(&json!({ "do": "turn", "uuid": "u1" }));
        played.act(&sends("s"));
        let (ours, front) = (PathBuf::from("C:/a.zip"), PathBuf::from("C:/b.zip"));
        played.mapper.allow_read("u1", vec![ours.clone()]);
        played.mapper.allow_read("s", vec![front.clone()]);
        played.json(asking(&["s"]));
        if is_flagged {
            played.json(refused_by("<synthetic>", ERROR));
        }
        assert!(readable.holds(&ours) && readable.holds(&front));
        interrupts(&mut played);
        played.json(cancelled(&["u1"]));
        assert_eq!(played.ends(), [(Outcome::Stopped, None, vec![])]);
        assert!(!readable.holds(&ours), "nobody read it");
        assert_eq!(readable.holds(&front), !is_flagged, "{is_flagged}");
        if !is_flagged {
            // It can be refused behind the Stop as well.
            played.json(refuses(json!("s")));
            assert!(!readable.holds(&front));
        }
    }
}

#[test]
fn a_flagged_message_that_names_a_limit_is_no_limit() {
    let text = "5-hour limit reached ∙ resets 3am";
    for is_flagged in [true, false] {
        let mut played = started();
        let mut error = refused_by("<synthetic>", text);
        error["error"] = json!("rate_limit");
        if !is_flagged {
            error["message"]["stop_reason"] = json!("stop_sequence");
        }
        played.json(error);
        let end = json!({ "result": text, "api_error_status": 429 });
        let events = played.json(ends_declined(end));
        let has = |key: &str, value: &str| events.iter().any(|event| event[key] == value);
        assert_eq!(has("kind", "withheld"), is_flagged);
        assert_eq!(has("code", "limit"), !is_flagged, "{events:?}");
    }
}

/// Claude Code's own words come first.
#[test]
fn a_flagged_turn_without_words_says_what_happened() {
    let ours = "Claude's safety check flagged this message.";
    let nobody_knows = "Claude Code ended the turn without saying why.";
    for (words, if_flagged, if_not) in [
        (Value::Null, ours, nobody_knows),
        (json!("No pineapple"), "No pineapple", "No pineapple"),
    ] {
        for (is_flagged, expected) in [(true, if_flagged), (false, if_not)] {
            let mut played = started();
            if is_flagged {
                played.json(refused_by("<synthetic>", ERROR));
            }
            let events = played.json(ends_declined(json!({ "result": words })));
            let is_marked = events.iter().any(|event| event["kind"] == "withheld");
            assert_eq!(is_marked, is_flagged, "{events:?}");
            let (outcome, error, _) = played.ends().remove(0);
            let found = (outcome, error.as_deref());
            assert_eq!(found, (Outcome::Failed, Some(expected)), "{is_flagged}");
        }
    }
}

/// A steer that waits behind our turn, which brought `file`. That turn is over, or a Stop took our
/// message back while Claude worked on another one.
fn with_a_steer_left(file: &Path, is_stopped: bool) -> (Played, Readable) {
    let readable = Readable::default();
    let setup = Setup {
        readable: readable.clone(),
        ..setup()
    };
    let mut played = Played::new(setup);
    played.json(init());
    played.act(&json!({ "do": "turn", "uuid": "u1" }));
    played.act(&sends("s"));
    played.mapper.allow_read("s", vec![file.to_path_buf()]);
    if is_stopped {
        interrupts(&mut played);
        played.json(cancelled(&["u1"]));
    } else {
        played.json(answers(&["u1"]));
    }
    assert!(played.mapper.is_idle());
    (played, readable)
}

/// What `events` say, without the notes.
fn kinds_of(events: &[Value]) -> Vec<&str> {
    let kinds = events.iter().map(|event| event["kind"].as_str().unwrap());
    kinds.filter(|kind| *kind != "note").collect()
}

#[test]
fn a_refusal_that_names_a_waiting_steer_begins_its_turn() {
    let file = Path::new("C:/a.zip");
    for is_cut_off in [false, true] {
        let (mut played, readable) = with_a_steer_left(file, false);
        let events = played.json(refuses(json!("s")));
        assert_eq!(kinds_of(&events), ["turnStarted", "withheld"]);
        assert_eq!(events[0]["steerIds"], json!(["s"]), "{events:?}");
        assert!(readable.holds(file), "a second try would need it");
        if is_cut_off {
            played.mapper.cut_off();
        } else {
            let mut end = ends_declined(json!({}));
            end["user_message_uuids"] = Value::Null;
            assert_eq!(kinds_of(&played.json(end)), ["withheld", "turnDone"]);
            assert_eq!(played.ends()[1].0, Outcome::Failed);
            assert_eq!(check_turns(&played.log), Ok(2));
        }
        assert!(!readable.holds(file), "cut off: {is_cut_off}");
    }
}

#[test]
fn a_refusal_that_names_no_waiting_steer_begins_no_turn() {
    let (file, none) = (Path::new("C:/a.zip"), [""; 0]);
    for named in [Value::Null, json!("u1"), json!("other")] {
        let (mut played, _) = with_a_steer_left(file, false);
        let events = played.json(refuses(named.clone()));
        assert_eq!(kinds_of(&events), none, "{named}");
        assert!(played.mapper.is_idle(), "{named}");
        // The steer still waits for its own.
        let events = played.json(asking(&["s"]));
        assert_eq!(events[0]["steerIds"], json!(["s"]), "{named}");
    }
}

/// Claude read it into the turn that the Stop ended, so no second try needs its files.
#[test]
fn a_refusal_behind_a_stop_takes_the_steers_files_back() {
    let (file, shared) = (Path::new("C:/a.zip"), Path::new("C:/b.zip"));
    for next in ["its result", "the process ends", "a turn of ours"] {
        let (mut played, readable) = with_a_steer_left(file, true);
        for uuid in ["s", "other"] {
            played.mapper.allow_read(uuid, vec![shared.to_path_buf()]);
        }
        let events = played.json(refuses(json!("s")));
        assert_eq!(kinds_of(&events), ["steerRead"]);
        assert!(played.mapper.is_idle());
        assert!(!readable.holds(file), "ahead of {next}");
        match next {
            "its result" => {
                let last_words = ends_declined(json!({ "user_message_uuids": ["s"] }));
                assert_eq!(kinds_of(&played.json(last_words)), [""; 0]);
            }
            "the process ends" => played.mapper.cut_off(),
            _ => {
                played.act(&json!({ "do": "turn", "uuid": "u2" }));
            }
        }
        assert!(!readable.holds(file), "behind {next}");
        assert!(readable.holds(shared), "another message brought it too");
    }
}

/// Which message the end of such a turn is known by.
#[test]
fn a_flagged_turn_ends_at_the_last_message_claude_showed() {
    let known_by = |frames: &[Value]| {
        let mut played = started();
        for frame in frames {
            played.json(frame.clone());
        }
        played.json(ends_declined(json!({})));
        let mut ids = played.events().into_iter().filter_map(|event| match event {
            DriverEvent::NativeTurn { native_id } => Some(native_id),
            _ => None,
        });
        ids.next()
    };
    let words = assistant("m", json!({ "type": "text", "text": "Half a pine" }));
    let retracted = goes_to(UNLISTED, json!({ "retracted_message_uuids": ["m-uuid"] }));
    let error = refused_by("<synthetic>", ERROR);
    let id = |id: &str| Some(id.to_string());
    assert_eq!(known_by(&[no_fallback()]), None);
    let told = [no_fallback(), error.clone()];
    assert_eq!(known_by(&told), id("refused-uuid"));
    let gone = [words.clone(), retracted.clone(), no_fallback()];
    assert_eq!(known_by(&gone), None, "Claude has it no more");
    let told = [words.clone(), retracted.clone(), no_fallback(), error];
    assert_eq!(known_by(&told), id("refused-uuid"));
    // One that wasn't taken back is the end, and an earlier one never is.
    let more = |id: &str| assistant(id, json!({ "type": "text", "text": "Pine" }));
    let newer = [words.clone(), more("m2"), retracted.clone()];
    assert_eq!(known_by(&newer), id("m2-uuid"));
    assert_eq!(known_by(&[more("m0"), words, retracted]), None);
}

/// What the driver says of a turn in which a tool ran, and whose last message Claude took back.
pub(in crate::live) fn a_tool_and_a_message_taken_back() -> Vec<DriverEvent> {
    let mut played = started();
    let from = played.events().len();
    for frame in [
        asking(&["u1"]),
        assistant("m", bash("t", "ls")),
        tool_result("t", json!("a"), Value::Null),
        goes_to(UNLISTED, json!({ "retracted_message_uuids": ["m-uuid"] })),
        no_fallback(),
        ends_declined(json!({})),
    ] {
        played.json(frame);
    }
    played.events().split_off(from)
}

#[tokio::test]
async fn a_flagged_message_leaves_none_of_its_files_readable() {
    let (_folder, file) = binary_file();
    for (how, known) in [
        ("declined", false),
        ("declined", true),
        ("declined and gone", false),
        ("declined unnamed and gone", false),
        ("declined, tried again and gone", false),
        ("declined, taken up and gone", false),
    ] {
        let id = format!("{how} {known}");
        let mut fake = Fake::on("cli", &id, &file).await;
        if known {
            fake.turn_with("Hello", &file).await.unwrap();
            fake.answered().await;
        }
        fake.turn_with(how, &file).await.unwrap();
        fake.until(is_flagged).await;
        let ended = |event: &DriverEvent| match event {
            DriverEvent::TurnDone {
                outcome, unread, ..
            } => how == "declined" && (*outcome, *unread) == (Outcome::Failed, false),
            DriverEvent::Exited { .. } => how.ends_with("and gone"),
            _ => false,
        };
        fake.until(ended).await;
        assert_eq!(fake.may_read(&file), known, "{id}");
        fake.claude.close().await;
        let next = Fake::on("cli", &id, &file).await.reads().await;
        assert_eq!(next, known, "{id}, on the next connection");
    }
}

fn is_flagged(event: &DriverEvent) -> bool {
    let why = Withheld::Flagged;
    *event == DriverEvent::Withheld { why }
}

/// A second try would need them.
#[tokio::test]
async fn the_files_of_a_flagged_message_stay_until_nothing_can_answer_it() {
    let (_folder, file) = binary_file();
    let mut fake = Fake::on("cli", "flagged, closed", &file).await;
    fake.turn_with("declined and waits", &file).await.unwrap();
    fake.until(is_flagged).await;
    assert!(fake.may_read(&file));
    fake.claude.close().await;
    let next = Fake::on("cli", "flagged, closed", &file).await;
    assert!(!{ next }.reads().await);

    // Once it is being closed, nobody hears that the process begins again.
    let id = "flagged, closed, tried again";
    let mut fake = Fake::on("cli", id, &file).await;
    fake.turn_with("declined and tries again", &file)
        .await
        .unwrap();
    fake.until(is_flagged).await;
    fake.claude.close().await;
    assert!(!super::attached_to(id).holds(&file));
    assert!(!{ Fake::on("cli", id, &file).await }.reads().await);
}

/// Claude had read the message that brought the file, and one that came later is flagged.
#[tokio::test]
async fn a_flagged_turn_takes_back_the_files_of_every_message_in_it() {
    let (_folder, file) = binary_file();
    for (how, known) in [
        ("declined and gone", false),
        ("declined and gone", true),
        // Only the refusal says that Claude read it.
        ("declined unnamed and gone", false),
        ("declined and waits", false),
    ] {
        let id = format!("steered: {how} {known}");
        let mut fake = Fake::on("cli", &id, &file).await;
        if known {
            fake.turn_with("Hello", &file).await.unwrap();
            fake.answered().await;
        }
        fake.turn("wait", None).await.unwrap();
        fake.steer_with(how, &file).await.unwrap();
        fake.until(is_flagged).await;
        if how.ends_with("and gone") {
            fake.ends().await;
            assert_eq!(fake.may_read(&file), known, "{id}");
        }
        fake.claude.close().await;
        let next = Fake::on("cli", &id, &file).await.reads().await;
        assert_eq!(next, known, "{id}, on the next connection");
    }
}

/// The process ends in a turn that Claude began by itself, with ours waiting behind it.
#[tokio::test]
async fn the_clis_own_flagged_turn_marks_no_message_of_ours() {
    let (_folder, file) = binary_file();
    let mut fake = Fake::on("cli", "flagged in front", &file).await;
    fake.turn_with("declined in front", &file).await.unwrap();
    let mut events = Vec::new();
    while !matches!(events.last(), Some(DriverEvent::Exited { .. })) {
        events.push(fake.next().await);
    }
    let is_note = |event: &DriverEvent| matches!(event, DriverEvent::Note { code, .. } if code == "modelRefused");
    assert!(events.iter().any(is_note), "{events:?}");
    assert!(!events.iter().any(is_flagged), "{events:?}");
}

/// Whoever opens the connection hears of its end first, and then nobody asks the driver any more.
#[tokio::test]
async fn a_turn_that_is_flagged_while_the_connection_opens_is_marked() {
    let settings = fake_settings(Permission::AskAll);
    let request = fake_request("declines", &settings, Some("s1"));
    let args = launch_args(&settings, Start::Resume("s1"), None, &[]).unwrap();
    let setup = super::setup(&request.launch, &settings, "flagged early", Some("s1"));
    let (sink, mut events) = DriverSink::channel();
    let wire = Wire::start(&request.launch, args, Mapper::new(setup), sink);
    let wire = wire.await.unwrap();
    let request = json!({ "subtype": "initialize" });
    wire.control(request, HANG_GUARD).await.unwrap();
    let mut heard = Vec::new();
    while !heard.iter().any(is_flagged) {
        let event = tokio::time::timeout(HANG_GUARD, events.recv()).await;
        heard.push(event.expect("an event in time").unwrap());
    }
    let is_start = |event: &DriverEvent| matches!(event, DriverEvent::TurnStarted { .. });
    assert_eq!(heard.iter().filter(|event| is_start(event)).count(), 1);
}

#[test]
fn a_text_that_is_taken_back_ends_empty() {
    let words = |id: &str, text: &str| assistant(id, json!({ "type": "text", "text": text }));
    let thought = json!({ "type": "thinking", "thinking": "Hm" });
    let first = || {
        let mut played = started();
        played.json(words("m1", "Half a pine"));
        played.json(assistant("m2", bash("t", "ls")));
        played.json(tool_result("t", json!("a"), Value::Null));
        played.json(assistant("m3", thought.clone()));
        played
    };
    let retracted = json!({ "retracted_message_uuids": ["m1-uuid", "m2-uuid", "m3-uuid", "x"] });
    let switch = goes_to(UNLISTED, retracted);
    // It comes ahead of the other model's answer or behind it.
    for is_ahead in [true, false] {
        let mut played = first();
        let told = |played: &mut Played| {
            let told = played.json(switch.clone());
            let empty = json!({ "type": "text", "id": "m1:0", "text": "", "final": true });
            assert_eq!((told.len(), &told[2]["item"]), (3, &empty));
        };
        if is_ahead {
            told(&mut played);
        }
        played.json(words("m4", "Pineapple"));
        if !is_ahead {
            told(&mut played);
        }
        let Item::Text { text, .. } = played.item("m4:0") else {
            panic!("a text")
        };
        assert_eq!(text, "Pineapple");
        assert_eq!(tool_status(&played.item("t")), ToolStatus::Done);
        let Item::Reasoning { text, .. } = played.item("m3:0") else {
            panic!("a thought")
        };
        assert_eq!(text, "Hm", "the page would keep an empty row");
    }
    // A text of an earlier turn stays.
    let mut played = first();
    played.json(result(json!({ "user_message_uuids": ["u1"] })));
    played.act(&json!({ "do": "turn", "uuid": "u2" }));
    assert_eq!(played.json(switch).len(), 2);
}

// ----------------------------------------------------------------- the question about it

/// Claude Code's question. `retracted` = the frames of the refused reply.
fn dialog(retracted: Value) -> Value {
    json!({ "type": "control_request", "request_id": "d", "request": {
        "subtype": "request_user_dialog", "dialog_kind": "refusal_fallback_prompt",
        "payload": { "originalModel": "claude-fable-5-2", "fallbackModel": UNLISTED,
            "apiRefusalCategory": null, "retractedMessageUuids": retracted } } })
}

fn takes_back(id: &str) -> Value {
    json!({ "type": "control_cancel_request", "request_id": id })
}

fn words(id: &str, text: &str) -> Value {
    assistant(id, json!({ "type": "text", "text": text }))
}

const SWITCH: &str = "Switch to Opus 4.8";
const EDIT: &str = "Edit the message";

fn picks(labels: &[&str]) -> Reply {
    let answer = Answer {
        question_id: "0".into(),
        labels: labels.iter().map(|label| label.to_string()).collect(),
        text: None,
    };
    let answers = vec![answer];
    Reply::Answer { answers }
}

fn completed(result: &str) -> Value {
    protocol::control_answer("d", json!({ "behavior": "completed", "result": result }))
}

/// An abort as Claude Code reports it after `EDIT`, on the turn's first request and after tool steps.
fn ends_edited(is_first: bool) -> Value {
    match is_first {
        true => json!({ "type": "result", "subtype": "error_during_execution", "is_error": true,
            "stop_reason": null, "num_turns": 1, "terminal_reason": "aborted_streaming",
            "errors": ["[ede_diagnostic] result_type=user"] }),
        false => json!({ "type": "result", "subtype": "success", "is_error": false,
            "num_turns": 2, "terminal_reason": "aborted_streaming", "result": "" }),
    }
}

impl Played {
    fn plays(frames: &[Value]) -> Self {
        let mut played = started();
        played.more(frames);
        played
    }

    fn more(&mut self, frames: &[Value]) {
        for frame in frames {
            match frame.get("do") {
                Some(_) => self.act(frame),
                None => _ = self.json(frame.clone()),
            }
        }
    }

    /// What goes out for this answer, and the events ahead of it.
    fn replies(&mut self, reply: Reply) -> (Value, Vec<Value>) {
        let answer = self.mapper.reply("d", &reply).unwrap();
        let events = self.mapper.take_replied();
        self.log.extend(events.iter().cloned().map(Some));
        (answer.expect("the question is open"), wire(&events))
    }
}

#[tokio::test]
async fn the_start_says_which_question_can_be_shown() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    let given = fake.ask("Hello").await;
    let says =
        json!({ "subtype": "initialize", "supportedDialogKinds": ["refusal_fallback_prompt"] });
    assert_eq!(given["heard"][0], says);

    // A look at the models runs no turn.
    let folder = tempfile::tempdir().unwrap();
    super::learn_auto(look_launch("cli", folder.path()), "2.9.80", HANG_GUARD, ()).await;
    let mut asked = std::fs::read_dir(folder.path()).unwrap();
    let asked = asked.find_map(|entry| {
        let entry = entry.unwrap();
        let is_told = entry.file_name().to_string_lossy().starts_with("asked-");
        is_told.then(|| std::fs::read_to_string(entry.path()).unwrap())
    });
    let asked: Value = serde_json::from_str(&asked.expect("it was asked")).unwrap();
    assert_eq!(asked["request"], json!({ "subtype": "initialize" }));
}

#[test]
fn a_flagged_message_brings_one_question() {
    let mut played = Played::plays(&[asking(&["u1"])]);
    let events = played.json(dialog(json!([])));
    let options = json!([
        { "label": "Switch to Opus 4.8", "recommended": false,
            "detail": "Claude answers with it and stays on it until you pick another model." },
        { "label": "Edit the message", "recommended": false,
            "detail": "You get your words back to change them." }]);
    let request = json!({ "type": "question", "id": "d", "turnId": "", "at": NOW, "blocking": true,
        "questions": [{ "id": "0", "text": "Claude's safety check flagged this message.",
            "multi": false, "allowText": false, "options": options }],
        "flagged": { "own": true, "steers": [] } });
    assert_eq!(
        json!(events),
        json!([{ "kind": "withheld", "why": "flagged" }, { "kind": "request", "request": request }])
    );
    assert_eq!(played.written, [Value::Null; 0]);
    assert_eq!(played.sizes_asked.len(), 1, "the turn's own");
}

/// Claude Code would wait minutes for an answer that nobody can give.
#[test]
fn a_question_nobody_can_answer_is_cancelled() {
    let dismissed = protocol::control_answer("d", json!({ "behavior": "cancelled" }));
    let mut unnamed = dialog(json!([]));
    unnamed["request"]["payload"]["fallbackModel"] = Value::Null;
    let mut played = Played::plays(&[asking(&["u1"])]);
    let events = played.json(unnamed);
    assert_eq!(events, [json!({ "kind": "withheld", "why": "flagged" })]);
    assert_eq!(played.written, std::slice::from_ref(&dismissed));

    // The Stop took our message out, so its turn is over.
    let mut played = Played::plays(&[requesting()]);
    interrupts(&mut played);
    played.json(cancelled(&["u1"]));
    assert!(played.mapper.is_idle());
    assert_eq!(played.json(dialog(json!([]))), [Value::Null; 0]);
    assert_eq!(played.written, [dismissed]);
}

#[test]
fn another_dialog_gets_no_answer() {
    let mut another = dialog(json!([]));
    another["request"]["dialog_kind"] = json!("something_else");
    let mut played = Played::plays(&[asking(&["u1"])]);
    let events = played.json(another);
    assert_eq!(played.written, [Value::Null; 0]);
    assert_eq!(events, [Value::Null; 0]);
}

#[test]
fn each_answer_says_its_own_result() {
    let asked = || Played::plays(&[asking(&["u1"]), dialog(json!([]))]);
    let cancelled = || protocol::control_answer("d", json!({ "behavior": "cancelled" }));
    let feedback = Some("No".into());
    for (reply, says) in [
        (picks(&[SWITCH]), completed("retry_fallback")),
        (picks(&[EDIT]), completed("edit_prompt")),
        (Reply::Skip, cancelled()),
        (Reply::Decline { feedback }, cancelled()),
    ] {
        assert_eq!(asked().replies(reply.clone()).0, says, "{reply:?}");
    }
    let with = |change: fn(&mut Answer)| {
        let Reply::Answer { mut answers } = picks(&[SWITCH]) else {
            unreachable!()
        };
        change(&mut answers[0]);
        Reply::Answer { answers }
    };
    let twice = || {
        let answer = Answer {
            question_id: "0".into(),
            labels: vec![SWITCH.into()],
            text: None,
        };
        let answers = vec![answer.clone(), answer];
        Reply::Answer { answers }
    };
    for (name, reply) in [
        ("unknown", picks(&["Pineapple"])),
        ("both", picks(&[SWITCH, EDIT])),
        ("none", picks(&[])),
        ("typed", with(|answer| answer.text = Some("Hello".into()))),
        (
            "another question",
            with(|answer| answer.question_id = "1".into()),
        ),
        ("two answers", twice()),
        ("an approval", approve(tools::ALLOW_ONCE)),
    ] {
        let mut played = asked();
        assert!(played.mapper.reply("d", &reply).is_err(), "{name}");
        assert_eq!(
            played.replies(picks(&[EDIT])).0,
            completed("edit_prompt"),
            "{name}"
        );
    }
    // Not offered, so it isn't taken either.
    let mut played = Played::plays(&[requesting(), dialog(json!([]))]);
    assert!(played.mapper.reply("d", &picks(&[EDIT])).is_err());
}

#[test]
fn a_dialog_gives_back_what_claude_hasnt_answered() {
    let ours = || asking(&["u1"]);
    let steered = || vec![ours(), sends("s"), asking(&["u1", "s"])];
    let runs = || assistant("m1", bash("t", "ls"));
    let mut nameless = words("m1", "Hello");
    nameless.as_object_mut().unwrap().remove("uuid");
    let [_, thought] = no_answers();
    let picks_switch = json!({ "do": "reply", "id": "d",
        "reply": { "type": "answer", "answers": [{ "questionId": "0", "labels": [SWITCH] }] } });
    let m1 = || json!(["m1-uuid"]);
    let none = || json!([]);
    let and = |mut first: Vec<Value>, more: Vec<Value>| {
        first.extend(more);
        first
    };
    // Claude's own turn begins once ours is over, with what was sent meanwhile.
    let held = || vec![ours(), sends("s"), sends("s2"), answers(&["u1"])];
    let read_later = |answer: Value| vec![ours(), answer, sends("s"), asking(&["u1", "s"])];
    /// Its name, the frames, which of them are the refused reply, and what comes back.
    type Row<'a> = (&'a str, Vec<Value>, Value, bool, &'a [&'a str]);
    let rows: Vec<Row> = vec![
        ("nothing answered", vec![ours()], none(), true, &[]),
        (
            "own answered by words",
            read_later(words("m1", "Hello")),
            none(),
            false,
            &["s"],
        ),
        (
            "own answered by a call",
            read_later(runs()),
            none(),
            false,
            &["s"],
        ),
        (
            "own answered by a frame without an id",
            read_later(nameless),
            none(),
            false,
            &["s"],
        ),
        ("both unanswered", steered(), none(), true, &["s"]),
        ("no list", steered(), Value::Null, true, &["s"]),
        (
            "all answered",
            vec![ours(), words("m1", "Hello")],
            none(),
            true,
            &[],
        ),
        (
            "all answered, the steer last",
            and(steered(), vec![words("m1", "Hello")]),
            none(),
            false,
            &["s"],
        ),
        (
            "words of the refused reply",
            and(steered(), vec![words("m1", "Half a pine")]),
            m1(),
            true,
            &["s"],
        ),
        (
            "thoughts alone",
            and(steered(), vec![thought]),
            none(),
            true,
            &["s"],
        ),
        (
            "a second dialog",
            and(
                steered(),
                vec![
                    words("m1", "Half a pine"),
                    dialog(m1()),
                    picks_switch,
                    goes_to(UNLISTED, json!({ "retracted_message_uuids": ["m1-uuid"] })),
                    ours(),
                    words("m2", "Half an apple"),
                ],
            ),
            json!(["m2-uuid"]),
            true,
            &["s"],
        ),
        (
            "a turn in front of ours",
            vec![sends("s"), asking(&["s"])],
            none(),
            false,
            &[],
        ),
        (
            "one in front that goes on into ours",
            vec![
                requesting(),
                words("m1", "Hello"),
                sends("s"),
                asking(&["u1", "s"]),
            ],
            none(),
            true,
            &["s"],
        ),
        (
            "behind one in front that is over",
            vec![
                sends("s"),
                asking(&["s"]),
                words("m1", "Hello"),
                answers(&["s"]),
                ours(),
            ],
            none(),
            true,
            &[],
        ),
        (
            "Claude's own with two names",
            and(held(), vec![asking(&["s", "s2"])]),
            none(),
            false,
            &["s", "s2"],
        ),
        (
            "Claude's own, the first answered",
            and(
                held(),
                vec![asking(&["s"]), words("m1", "Hello"), asking(&["s", "s2"])],
            ),
            none(),
            false,
            &["s2"],
        ),
        (
            "Claude's own without names",
            and(held(), vec![requesting()]),
            none(),
            false,
            &[],
        ),
        (
            "the same, which read one later",
            and(held(), vec![requesting(), asking(&["s"])]),
            none(),
            false,
            &["s"],
        ),
    ];
    for (name, frames, retracted, own, steers) in rows {
        let events = Played::plays(&frames).json(dialog(retracted));
        let request = &events.last().unwrap()["request"];
        let gives_back = json!({ "own": own, "steers": steers });
        assert_eq!(request["flagged"], gives_back, "{name}");
        let options = request["questions"][0]["options"].as_array().unwrap();
        let expected = if own || !steers.is_empty() { 2 } else { 1 };
        assert_eq!(options.len(), expected, "{name}");
    }
}

#[test]
fn after_edit_the_turn_fails_whatever_the_result_says() {
    let empty = |id: &str| json!({ "kind": "item", "item": { "type": "text", "id": id, "text": "", "final": true } });
    let block = |uuid: &str, block: Value| {
        let mut frame = assistant("m", block);
        frame["uuid"] = json!(uuid);
        frame
    };
    let text = |uuid: &str| block(uuid, json!({ "type": "text", "text": "Half a pine" }));
    let thought = || block("b", json!({ "type": "thinking", "thinking": "Hm" }));
    let finished = || vec![text("a"), thought(), text("c")];
    let named = json!(["a", "b", "c", "a tool's result"]);
    let streamed = || streams().to_vec();
    let both = [streamed(), vec![text("a")]].concat();
    for (name, reply, retracted, goes) in [
        ("finished", finished(), named, vec!["m:0", "m:2"]),
        ("only streamed", streamed(), json!([]), vec!["m:0"]),
        (
            "finished and still open",
            both.clone(),
            json!(["a"]),
            vec!["m:0"],
        ),
        ("open and not named", both, Value::Null, vec!["m:0"]),
        ("nothing yet", vec![], Value::Null, vec![]),
    ] {
        for is_first in [true, false] {
            for named in [None, Some(json!([])), Some(json!(["u1"]))] {
                let name = format!("{name}, first: {is_first}, named: {named:?}");
                let mut played = Played::plays(&[asking(&["u1"])]);
                played.more(&reply);
                played.more(&[dialog(retracted.clone())]);
                let (_, events) = played.replies(picks(&[EDIT]));
                let emptied: Vec<Value> = goes.iter().map(|id| empty(id)).collect();
                assert_eq!(events, emptied, "{name}");
                let mut end = ends_edited(is_first);
                if let Some(uuids) = named {
                    end["user_message_uuids"] = uuids;
                }
                let events = played.json(end);
                // An open block that no frame names was finished, and its message stands.
                let kinds = match retracted.is_null() && !goes.is_empty() {
                    true => vec!["nativeTurn", "withheld", "turnDone"],
                    false => vec!["withheld", "turnDone"],
                };
                assert_eq!(kinds_of(&events), kinds, "{name}");
                assert_eq!(events.len(), kinds.len(), "a note: {name}");
                let end = &events[kinds.len() - 1];
                assert_eq!(end["outcome"], "failed", "{name}");
                let why = "Claude's safety check flagged this message.";
                assert_eq!(end["error"], why, "{name}");
            }
        }
    }
    // The next turn ends by its own result.
    let mut played = Played::plays(&[asking(&["u1"]), dialog(json!([]))]);
    played.replies(picks(&[EDIT]));
    played.more(&[
        ends_edited(true),
        json!({ "do": "turn", "uuid": "u2" }),
        answers(&["u2"]),
    ]);
    assert_eq!(played.ends()[1].0, Outcome::Done);
}

#[test]
fn a_stop_while_it_asks_sends_the_interrupt_alone() {
    let interrupt = json!({ "subtype": "interrupt", "cancel_queued": true });
    let interrupt = protocol::control_request("i1", interrupt);
    for is_edited in [false, true] {
        let mut played = Played::plays(&[asking(&["u1"]), dialog(json!([]))]);
        if is_edited {
            played.replies(picks(&[EDIT]));
        }
        assert_eq!(interrupts(&mut played), std::slice::from_ref(&interrupt));
        assert_eq!(played.written, [Value::Null; 0]);
        let gone = played.json(takes_back("d"));
        let closed = vec![json!({ "kind": "requestGone", "requestId": "d" })];
        assert_eq!(gone, if is_edited { vec![] } else { closed });
        let events = played.json(ends_edited(true));
        assert_eq!(kinds_of(&events), ["withheld", "turnDone"], "{is_edited}");
        assert_eq!(
            (&events[1]["outcome"], &events[1]["error"]),
            (&json!("stopped"), &Value::Null),
            "edited: {is_edited}"
        );
    }
}

/// Its own time is up, or a message that was written before it came takes the question back.
#[test]
fn a_question_that_runs_out_ends_as_a_refusal() {
    for steers in [vec![], vec!["s"]] {
        let mut played = Played::plays(&[asking(&["u1"])]);
        steers.iter().for_each(|steer| played.act(&sends(steer)));
        played.json(dialog(json!([])));
        let gone = played.json(takes_back("d"));
        assert_eq!(gone, [json!({ "kind": "requestGone", "requestId": "d" })]);
        // An answer that crosses it changes nothing.
        let late = played.mapper.reply("d", &picks(&[EDIT]));
        assert_eq!(late.unwrap(), None);
        assert_eq!(
            played.json(refused_by("<synthetic>", ERROR)),
            [Value::Null; 0]
        );
        let events = played.json(ends_declined(json!({})));
        assert_eq!(kinds_of(&events), ["nativeTurn", "withheld", "turnDone"]);
        let end = &events[2];
        assert_eq!(
            (&end["outcome"], &end["error"]),
            (&json!("failed"), &json!(ERROR))
        );
        assert_eq!(end["heldSteers"], json!(steers));
    }
}

/// It would end the question, or go into a turn whose message the user took back.
#[test]
fn nothing_new_goes_into_a_turn_that_asks_about_its_message() {
    let words = "Claude's safety check flagged the last message, so this wasn't sent.";
    let is_refused = |played: &mut Played| {
        let refused = played.mapper.add_steer("s", "s").unwrap_err();
        assert_eq!(refused.to_string(), words);
    };
    for (label, result) in [(SWITCH, "retry_fallback"), (EDIT, "edit_prompt")] {
        let mut played = Played::plays(&[asking(&["u1"]), dialog(json!([]))]);
        is_refused(&mut played);
        assert_eq!(played.written, [Value::Null; 0]);
        assert_eq!(played.replies(picks(&[label])).0, completed(result));
        if label == SWITCH {
            // Claude goes on, and reads what comes.
            played.act(&sends("s"));
            continue;
        }
        is_refused(&mut played);
        let events = played.json(ends_edited(true));
        assert_eq!(events.last().unwrap()["heldSteers"], json!([]));
        played.more(&[json!({ "do": "turn", "uuid": "u2" }), asking(&["u2"])]);
        played.act(&sends("s"));
    }
}

#[test]
fn a_switch_takes_the_mark_away() {
    let mut played = started_with_models();
    played.more(&[asking(&["u1"]), dialog(json!([]))]);
    let (says, events) = played.replies(picks(&[SWITCH]));
    assert_eq!((says, events), (completed("retry_fallback"), vec![]));
    let session = json!({ "scope": "session", "retracted_message_uuids": [] });
    let told = [switched_to(UNLISTED), note_of_switch("Opus 4.8")];
    assert_eq!(played.json(goes_to(UNLISTED, session)), told);
    let frames = [asking(&["u1"]), words("m1", "Pineapple"), answers(&["u1"])];
    let events: Vec<Value> = frames.into_iter().flat_map(|f| played.json(f)).collect();
    assert_eq!(
        kinds_of(&events),
        ["notWithheld", "item", "nativeTurn", "turnDone"]
    );
    assert_eq!(events[3]["outcome"], "done");
}

#[test]
fn a_switch_that_fails_leaves_the_message_flagged() {
    let mut played = Played::plays(&[asking(&["u1"]), dialog(json!([]))]);
    played.replies(picks(&[SWITCH]));
    played.more(&[refused_by("<synthetic>", ERROR), ends_declined(json!({}))]);
    // Behind the new conversation's id.
    let events = wire(&played.events()[1..]);
    assert_eq!(
        kinds_of(&events),
        ["withheld", "request", "nativeTurn", "withheld", "turnDone"]
    );
    assert_eq!(events[4]["outcome"], "failed");
}

#[tokio::test]
async fn the_stand_in_asks_and_each_answer_is_carried_out() {
    let flagged = "Failed Some(\"Claude's safety check flagged this message.\")";
    let refused = "Failed Some(\"No pineapple for you\")";
    let half = r#"text "Half a pine""#;
    let empty = r#"text """#;
    let edited = vec![half, "withheld", "request", empty, "withheld", flagged];
    let said_no = vec![half, "withheld", "request", "withheld", refused];
    let switched = vec![
        half,
        "withheld",
        "request",
        "switched",
        empty,
        "not withheld",
        r#"text "Pineapple""#,
        "Done None",
    ];
    let taken_back = vec![half, "withheld", "request", "gone", "withheld", refused];
    let mut then_next = taken_back.clone();
    then_next.extend(["claude's own", "its answer", "Done None"]);
    let refused_words = "Claude's safety check flagged the last message, so this wasn't sent.";
    for (text, reply, expected) in [
        ("asks first", Some(picks(&[SWITCH])), &switched),
        ("asks first", Some(picks(&[EDIT])), &edited),
        ("asks first behind a tool", Some(picks(&[EDIT])), &edited),
        ("asks first", Some(Reply::Skip), &said_no),
        ("asks and gives up", None, &taken_back),
        ("asks late", None, &then_next),
    ] {
        let mut fake = Fake::open("cli", Permission::AskAll, None).await;
        fake.turn(text, None).await.unwrap();
        let is_steered = text == "asks late";
        if is_steered {
            fake.claude.steer("s", "Hello", &[]).await.unwrap();
        }
        let mut told: Vec<String> = Vec::new();
        let mut ends = 0;
        while ends < if is_steered { 2 } else { 1 } {
            let event = fake.next().await;
            let line = match &event {
                DriverEvent::Item {
                    item: Item::Text { text, .. },
                } => match text.starts_with('{') {
                    true => "its answer".to_string(),
                    false => format!("text {text:?}"),
                },
                DriverEvent::Withheld { .. } => "withheld".into(),
                DriverEvent::NotWithheld => "not withheld".into(),
                DriverEvent::ModelSwitched { .. } => "switched".into(),
                DriverEvent::Request { .. } => "request".into(),
                DriverEvent::RequestGone { .. } => "gone".into(),
                DriverEvent::TurnStarted { .. } => "claude's own".into(),
                DriverEvent::TurnDone { outcome, error, .. } => {
                    ends += 1;
                    format!("{outcome:?} {error:?}")
                }
                DriverEvent::Exited { stderr_tail, .. } => panic!("{text}: {stderr_tail}"),
                _ => continue,
            };
            told.push(line);
            if let DriverEvent::Request { request } = &event {
                if let Some(reply) = &reply {
                    let steered = fake.claude.steer("s", "Hello", &[]).await;
                    assert_eq!(steered.unwrap_err().to_string(), refused_words);
                    fake.claude.reply(request, reply).await.unwrap();
                }
            }
        }
        assert_eq!(&told, expected, "{text}: {reply:?}");
        fake.claude.close().await;
    }
}

impl Fake {
    /// Its process runs on `model` and names a version that no other test has where that counts.
    async fn with_model(kind: &str, model: &str, permission: Permission, version: &str) -> Self {
        let opened = Self::try_model(kind, model, permission, version).await;
        opened.unwrap()
    }

    async fn try_model(
        kind: &str,
        model: &str,
        permission: Permission,
        version: &str,
    ) -> Result<Self, AppError> {
        let settings = TurnSettings {
            model: model.into(),
            ..fake_settings(permission)
        };
        let mut request = fake_request(kind, &settings, None);
        request.launch.env.push((VERSION.into(), version.into()));
        let (sink, events) = DriverSink::channel();
        let (claude, capabilities) = Connection::open(request, sink).await?;
        Ok(Self {
            claude,
            capabilities,
            events,
            settings,
            when_flagged: WhenFlagged::default(),
        })
    }

    /// A turn after whose `text` Claude says that it has the model `name`.
    async fn switches(&mut self, text: &str, name: &str) {
        self.turn(text, None).await.unwrap();
        let (_, events) = self.answered().await;
        let model = name.to_string();
        assert!(events.contains(&DriverEvent::ModelSwitched { model }));
    }

    async fn goes_to(&mut self, id: &str, name: &str) {
        self.switches(&format!("goes to {id}"), name).await;
    }

    fn by_model(&self, model: &str) -> TurnSettings {
        TurnSettings {
            model: model.into(),
            ..self.settings.clone()
        }
    }

    fn at_low(&self, model: &str) -> TurnSettings {
        TurnSettings {
            effort: "low".into(),
            ..self.by_model(model)
        }
    }
}

const LACKS_AUTO: &str = "Claude Code can't run this session at “Auto”.";

#[tokio::test]
async fn the_model_claude_switched_to_stays() {
    for (id, name) in [(UNLISTED, UNLISTED), ("claude-opus-5-6", "opus")] {
        let freely = Permission::EditFreely;
        let mut fake = Fake::with_model("switches", "fable", freely, "2.1.354").await;
        fake.goes_to(id, name).await;
        assert_eq!(fake.claude.model().as_deref(), Some(name));
        // As the engine sends the next message.
        fake.settings.model = name.into();
        assert_eq!(changes_heard(&fake.ask("Hello").await), [""; 0]);
        for (at, pick) in ["fable", "haiku"].into_iter().enumerate() {
            fake.settings.model = pick.into();
            for _ in 0..2 {
                let next = fake.settings.clone();
                assert_eq!(fake.change(&next).await.unwrap(), Applied::Now);
            }
            let heard = changes_heard(&fake.ask("Hello").await);
            assert_eq!(heard, ["fable", "haiku"][..=at]);
        }
    }
}

#[tokio::test]
async fn the_way_back_that_claude_took_itself_is_followed_too() {
    for (permission, heard) in [
        (Permission::EditFreely, &[][..]),
        (Permission::Auto, &["auto"; 2]),
    ] {
        let mut fake = Fake::with_model("switches", "fable", permission, "2.9.45").await;
        fake.goes_to("claude-opus-5-6", "opus").await;
        fake.settings.model = "opus".into();
        fake.switches("is by claude-fable-5-2", "fable").await;
        fake.settings.model = "fable".into();
        assert_eq!(changes_heard(&fake.ask("Hello").await), heard);
    }
}

#[tokio::test]
async fn a_switch_during_a_change_counts_only_behind_its_model() {
    let freely = Permission::EditFreely;
    // Its frame comes before the answer about the model.
    let mut fake = Fake::with_model("switches-on-model", "fable", freely, "2.1.354").await;
    let opus = fake.by_model("opus");
    assert_eq!(fake.change(&opus).await.unwrap(), Applied::Now);
    assert_eq!(fake.claude.model().as_deref(), Some("opus"));
    fake.settings = opus;
    assert_eq!(changes_heard(&fake.ask("Hello").await), ["opus"]);
    let missing = fake.by_model("none");
    assert!(fake.change(&missing).await.is_err());
    let has = fake.claude.model();
    assert_eq!(has.as_deref(), Some(UNLISTED), "that one was refused");

    // After it, and with no model in the change at all.
    for (pick, heard) in [
        ("opus", &["opus", "low", "opus"][..]),
        ("fable", &["low", "fable"]),
    ] {
        let mut fake = Fake::with_model("switches-on-effort", "fable", freely, "2.1.354").await;
        let next = fake.at_low(pick);
        assert_eq!(fake.change(&next).await.unwrap(), Applied::InPart);
        let has = fake.at_low(UNLISTED);
        assert!(fake.live().settings == has);
        assert_eq!(fake.live().doubt, None);
        // Picked again, it goes out.
        assert_eq!(fake.change(&next).await.unwrap(), Applied::Now);
        fake.settings = next;
        assert_eq!(changes_heard(&fake.ask("Hello").await), heard);
    }
}

/// Between the two a question could be read that the message then ends.
#[tokio::test]
async fn a_message_is_queued_under_the_lock_of_its_check() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    fake.turn("wait", None).await.unwrap();
    super::process::QUEUED_UNDER_LOCK.set(None);
    // Every task runs on this thread, and none while the sender does: only it can hold the lock.
    fake.claude.steer("s", "Hello", &[]).await.unwrap();
    assert_eq!(super::process::QUEUED_UNDER_LOCK.get(), Some(true));
    fake.claude.close().await;
}

/// The switch came after the change was made ready, so that one names the model from before it.
#[tokio::test]
async fn a_change_that_may_set_no_model_leaves_the_one_claude_went_to() {
    for (may_set_model, model, heard) in [
        (false, UNLISTED, &["low"][..]),
        (true, "fable", &["fable", "low"]),
    ] {
        let freely = Permission::EditFreely;
        let mut fake = Fake::with_model("switches", "fable", freely, "2.1.354").await;
        fake.goes_to(UNLISTED, UNLISTED).await;
        let next = fake.at_low("fable");
        let live = fake.live();
        let applied = live.configure(&next, may_set_model, NO_ANSWER).await;
        assert_eq!(applied.unwrap(), Applied::Now);
        assert_eq!(fake.claude.model().as_deref(), Some(model));
        let has = fake.at_low(model);
        assert!(fake.live().settings == has);
        fake.settings = has;
        assert_eq!(changes_heard(&fake.ask("Hello").await), heard);
    }
}

#[tokio::test]
async fn a_copy_has_the_model_claude_switched_to() {
    let mut fake = Fake::with_model("switches", "fable", Permission::EditFreely, "2.1.354").await;
    fake.goes_to(UNLISTED, UNLISTED).await;
    assert!(fake.claude.rewind(Some("last")).await.unwrap());
    fake.settings.model = UNLISTED.into();
    let given = fake.ask("Hello").await;
    let args = given["args"].as_array().unwrap();
    let at = args.iter().position(|arg| arg == "--model").unwrap();
    assert_eq!(args[at + 1], UNLISTED);
}

#[tokio::test]
async fn claude_says_itself_whether_its_own_model_has_auto() {
    let auto = Permission::Auto;
    let version = "2.9.40 (Claude Code)";
    // Another repository's list names one, which says nothing here.
    let elsewhere = json!([{ "value": NO_AUTO, "supportsAutoMode": true }]);
    super::auto::add_auto(version, &elsewhere);
    let refused = Fake::try_model("switches", NO_AUTO, auto, version).await;
    assert_eq!(refused.err().unwrap().to_string(), LACKS_AUTO);

    let mut fake = Fake::with_model("switches", "fable", auto, version).await;
    fake.goes_to(UNLISTED, UNLISTED).await;
    assert!(fake.claude.is_unsure_of_permission());
    fake.settings.model = UNLISTED.into();
    let same = fake.settings.clone();
    assert_eq!(fake.change(&same).await.unwrap(), Applied::Now);
    assert!(!fake.claude.is_unsure_of_permission());
    let DriverEvent::Capabilities { capabilities } = fake.next().await else {
        panic!("what it can do")
    };
    let mut models = fake.capabilities.auto_models.clone().unwrap();
    models.push(UNLISTED.into());
    assert_eq!(capabilities.auto_models, Some(models));
    // Asked once: it holds until the next switch.
    assert_eq!(fake.change(&same).await.unwrap(), Applied::Now);
    assert_eq!(changes_heard(&fake.ask("Hello").await), ["auto"]);

    // Every later connection counts it too, and what is said before one opens.
    let mut later = Fake::with_model("switches", UNLISTED, auto, version).await;
    assert_eq!(later.capabilities, capabilities);
    assert_eq!(changes_heard(&later.ask("Hello").await), ["auto"]);
    let Auto::For(known) = Auto::known_to(Asker::Page, version) else {
        panic!("it is known")
    };
    assert!(known.contains(&UNLISTED.to_string()));

    // One that the user typed is asked for the same way.
    let typed = fake.by_model("typed");
    assert_eq!(fake.change(&typed).await.unwrap(), Applied::Now);
    let missing = fake.by_model(NO_AUTO);
    let refused = fake.change(&missing).await.unwrap_err();
    assert_eq!(refused.to_string(), LACKS_AUTO);
    assert!(fake.claude.is_unsure_of_permission());
}

/// Claude's yes is about the model its process has, and after a message about the model without an
/// answer nobody knows which that is.
#[tokio::test]
async fn auto_is_remembered_only_for_a_model_the_process_surely_has() {
    let (full, auto) = (Permission::Full, Permission::Auto);
    for (kind, version, is_sure) in [
        ("switches-mute-model", "2.9.46", false),
        ("switches-mute-manual", "2.9.47", true),
    ] {
        let mut fake = Fake::with_model(kind, "fable", full, version).await;
        fake.goes_to(UNLISTED, UNLISTED).await;
        fake.settings.model = UNLISTED.into();
        let unanswered = match is_sure {
            true => fake.at(Permission::AskAll),
            false => fake.by_model("opus"),
        };
        assert!(fake.change(&unanswered).await.is_err(), "{kind}");
        let at_auto = fake.at(auto);
        assert_eq!(fake.change(&at_auto).await.unwrap(), Applied::InPart);
        assert_eq!(fake.live().settings.permission, auto, "{kind}: it said yes");
        let Auto::For(known) = Auto::known_to(Asker::Page, version) else {
            panic!("its list")
        };
        assert_eq!(known.contains(&UNLISTED.to_string()), is_sure, "{kind}");
    }
}

/// Also where nothing asked for the level in between.
#[tokio::test]
async fn a_message_after_a_switch_at_auto_asks_for_it_first() {
    let mut fake = Fake::with_model("switches", "fable", Permission::Auto, "2.9.42").await;
    for heard in [&["auto"][..], &["auto", "auto"]] {
        fake.goes_to("claude-opus-5-6", "opus").await;
        fake.settings.model = "opus".into();
        for _ in 0..2 {
            assert_eq!(changes_heard(&fake.ask("Hello").await), heard);
        }
    }
}

#[tokio::test]
async fn a_model_without_auto_ends_the_level_until_another_is_picked() {
    let (auto, freely) = (Permission::Auto, Permission::EditFreely);
    let version = "2.9.43";
    // Claude refuses it.
    let mut fake = Fake::with_model("switches-refuses", "fable", auto, version).await;
    fake.goes_to(UNLISTED, UNLISTED).await;
    fake.settings.model = UNLISTED.into();
    let same = fake.settings.clone();
    let refused = fake.change(&same).await.unwrap_err();
    assert_eq!(refused.to_string(), LACKS_AUTO);
    assert!(fake.claude.is_unsure_of_permission());
    assert_eq!(fake.change(&same).await.unwrap(), Applied::Reopen);
    fake.is_given_up().await;
    let reopened = Fake::try_model("switches-refuses", UNLISTED, auto, version).await;
    assert_eq!(reopened.err().unwrap().to_string(), LACKS_AUTO);
    let stricter = fake.at(freely);
    assert_eq!(fake.change(&stricter).await.unwrap(), Applied::InPart);
    let heard = ["auto", "rules", "acceptEdits"];
    assert_eq!(fake.overheard().await, heard);
    let mut again = Fake::with_model("switches-refuses", UNLISTED, freely, version).await;
    again.ask("Hello").await;

    // Its own list says so, to a change and to a message alike, and neither reaches Claude.
    for starts in [false, true] {
        let mut fake = Fake::with_model("switches", "fable", auto, version).await;
        fake.goes_to("claude-haiku-5-5", "haiku").await;
        fake.settings.model = "haiku".into();
        let same = fake.settings.clone();
        for _ in 0..2 {
            let refused = match starts {
                true => fake.turn("Hello", None).await.err(),
                false => fake.change(&same).await.err(),
            };
            let refused = refused.map(|error| error.to_string());
            assert_eq!(refused.as_deref(), Some(LACKS_AUTO), "starts: {starts}");
            assert!(fake.claude.is_unsure_of_permission());
        }
        fake.settings = fake.at(freely);
        let stricter = fake.settings.clone();
        assert_eq!(fake.change(&stricter).await.unwrap(), Applied::Now);
        assert!(!fake.claude.is_unsure_of_permission());
        let given = fake.ask("Again").await;
        assert_eq!(changes_heard(&given), ["rules", "acceptEdits"]);
        assert_eq!(texts(&given), ["Again"]);
    }
}

/// What fails after the switch, before Claude named its mode again, leaves that open.
#[tokio::test]
async fn a_doubt_keeps_that_auto_may_be_left() {
    let mut fake = Fake::with_model("switches", "fable", Permission::Auto, "2.9.44").await;
    fake.goes_to(UNLISTED, UNLISTED).await;
    let live = fake.live();
    assert!(live.follow_switch());
    let _ = live.failed(Unanswered::TimedOut, "It didn't");
    assert_eq!(live.doubt, Some(vec![Permission::AskAll]));
    assert!(fake.claude.is_unsure_of_permission());
}

// ------------------------------------------------------------- what a flagged message leads to

impl Fake {
    /// What the stand-in had been told of the choice when it got a message sent with it.
    async fn flags_told(&mut self, choice: WhenFlagged) -> Vec<Value> {
        self.when_flagged = choice;
        flags_heard(&self.ask("Hello").await)
    }
}

#[tokio::test]
async fn a_session_without_a_choice_tells_claude_nothing_of_it() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    for _ in 0..2 {
        let given = fake.ask("Hello").await;
        let heard = given["heard"].as_array().unwrap();
        assert_eq!(heard.len(), 1, "only its start: {heard:?}");
        assert!(!given["args"].to_string().contains(FLAG));
    }
}

#[tokio::test]
async fn a_choice_goes_ahead_of_the_message_and_once() {
    use WhenFlagged::*;
    let (no, yes, back) = (json!(false), json!(true), Value::Null);
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    let mut told: Vec<Value> = Vec::new();
    for (choice, new) in [
        (Ask, Some(&no)),
        (Ask, None),
        (Switch, Some(&yes)),
        (Switch, None),
        (AsInClaude, Some(&back)),
        (AsInClaude, None),
        (Switch, Some(&yes)),
    ] {
        told.extend(new.cloned());
        let heard = fake.flags_told(choice).await;
        assert_eq!(heard, flags(&told), "{choice:?}");
    }
}

/// The settings that go out the same way are as they were, and ahead of it.
#[tokio::test]
async fn a_choice_changes_no_other_setting() {
    let mut fake = Fake::open("cli", Permission::Full, None).await;
    fake.settings = TurnSettings {
        effort: "high".into(),
        ..fake.at(Permission::AskAll)
    };
    let without = fake.ask("Hello").await["heard"].clone();
    let mut other = Fake::open("cli", Permission::Full, None).await;
    other.settings = fake.settings.clone();
    other.when_flagged = WhenFlagged::Ask;
    let given = other.ask("Hello").await;
    let mut expected = without.as_array().unwrap().clone();
    assert_eq!(expected.len(), 4, "its start, effort, rules and mode");
    expected.extend(flags(&[json!(false)]));
    assert_eq!(given["heard"], json!(expected));

    let guarded = |given: &Value| {
        let args = given["args"].as_array().unwrap().clone();
        let at = args.iter().position(|arg| arg == "--settings").unwrap();
        args[at + 1].clone()
    };
    let mut plain = Fake::open("cli", Permission::AskAll, None).await;
    let mut chosen = Fake::open("cli", Permission::AskAll, None).await;
    chosen.when_flagged = WhenFlagged::Switch;
    let (plain, chosen) = (plain.ask("Hello").await, chosen.ask("Hello").await);
    assert_eq!(guarded(&plain), guarded(&chosen));
}

#[tokio::test]
async fn a_new_process_is_told_the_choice_again_and_a_fork_leaves_it() {
    let no = flags(&[json!(false)]);
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    assert_eq!(fake.flags_told(WhenFlagged::Ask).await, no);
    // More than a new process is told, so that neither can pass for the other.
    fake.flags_told(WhenFlagged::Switch).await;
    let all = flags(&[json!(false), json!(true), json!(false)]);
    assert_eq!(fake.flags_told(WhenFlagged::Ask).await, all);
    assert!(fake.claude.fork(Some("last")).await.unwrap().is_some());
    assert_eq!(fake.flags_told(WhenFlagged::Ask).await, all, "a fork");
    assert!(fake.claude.rewind(Some("last")).await.unwrap());
    // The new process has heard nothing of the old one's.
    assert_eq!(fake.flags_told(WhenFlagged::Ask).await, no, "a new process");
}

#[tokio::test]
async fn a_refused_choice_holds_nothing_up_and_is_told_again() {
    let mut fake = Fake::open("refuses-flagged", Permission::AskAll, None).await;
    let no = json!(false);
    let first = fake.flags_told(WhenFlagged::Ask).await;
    assert_eq!(first, flags(std::slice::from_ref(&no)));
    let second = fake.flags_told(WhenFlagged::Ask).await;
    assert_eq!(second, flags(&[no.clone(), no.clone()]));
    // It never had another one, so there is nothing to take back.
    let third = fake.flags_told(WhenFlagged::AsInClaude).await;
    assert_eq!(third, flags(&[no.clone(), no]));
    assert_eq!(fake.live().doubt, None);
    assert!(!fake.claude.is_unsure_of_permission());
}

/// The unanswered one may have landed, so the one from before it is told again as well. Every
/// message is answered by the process that heard all of them.
#[tokio::test]
async fn a_choice_without_an_answer_is_told_again_whatever_comes_next() {
    use WhenFlagged::*;
    let (no, yes) = (json!(false), json!(true));
    let run = async |kind: &str, choices: [WhenFlagged; 3], told: [&[Value]; 3]| {
        let mut fake = Fake::open(kind, Permission::AskAll, None).await;
        for (choice, told) in choices.into_iter().zip(told) {
            assert_eq!(fake.flags_told(choice).await, flags(told), "{kind}");
        }
        assert_eq!(fake.live().doubt, None, "{kind}: it stays fit");
        assert!(!fake.claude.is_unsure_of_permission());
    };
    let (once, twice) = ([no.clone()], [no.clone(), yes.clone()]);
    let again = [no.clone(), yes, no.clone()];
    let asked = [no.clone(), no.clone()];
    let back = [no.clone(), Value::Null];
    // Each waits as long as a session does, so all at once.
    tokio::join!(
        run(
            "mute-flagged-switch",
            [Ask, Switch, Ask],
            [&once, &twice, &again]
        ),
        run(
            "mute-flagged-ask",
            [AsInClaude, Ask, AsInClaude],
            [&[], &once, &back]
        ),
        run(
            "mute-flagged-ask",
            [AsInClaude, Ask, Ask],
            [&[], &once, &asked]
        ),
    );
}

#[tokio::test]
async fn a_running_turn_takes_steers_and_a_stop() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    assert!(
        fake.claude.steer("s", "x", &[]).await.is_err(),
        "nothing runs yet"
    );
    fake.claude.interrupt().await.unwrap();
    fake.turn("wait", None).await.unwrap();
    assert!(fake.turn("Hello", None).await.is_err(), "one at a time");
    let id = loop {
        if let DriverEvent::NativeId { id, .. } = fake.next().await {
            break id;
        }
    };
    assert!(
        fake.claude.rewind(Some("last")).await.is_err(),
        "it still runs"
    );
    assert!(fake.claude.stop_item("nobody").await.is_err());
    fake.claude.interrupt().await.unwrap();
    let (_, events) = fake.answered().await;
    let Some(DriverEvent::TurnDone { outcome, .. }) = events.last() else {
        panic!("{events:?}")
    };
    assert_eq!(*outcome, Outcome::Stopped);
    let given = fake.ask("Hello").await;
    let stops = given["heard"].as_array().unwrap().iter();
    let stops = stops.filter(|request| request["subtype"] == "interrupt");
    assert_eq!(stops.count(), 1, "the idle one was never sent");
    assert!(id.starts_with("new-"));
}

#[tokio::test]
async fn a_fork_leaves_its_conversation_alone() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    assert_eq!(
        fake.claude.fork(None).await.unwrap(),
        None,
        "nothing to fork yet"
    );
    fake.ask("Hello").await;
    let fork = fake.claude.fork(Some("last")).await.unwrap().unwrap();
    assert!(fork.starts_with("new-"));
    fake.turn("Again", None).await.unwrap();
    let (given, events) = fake.answered().await;
    assert_eq!(texts(&given), ["Again"]);
    let ids = events
        .iter()
        .filter(|e| matches!(e, DriverEvent::NativeId { .. }));
    assert_eq!(ids.count(), 0, "still the same conversation");
}

#[tokio::test]
async fn going_back_continues_on_a_copy() {
    let mut fake = Fake::open("cli", Permission::AskAll, Some("s1")).await;
    assert!(!fake.claude.rewind(None).await.unwrap());
    assert!(fake.claude.rewind(Some("m3")).await.unwrap());
    let DriverEvent::NativeId { id, replaces: true } = fake.next().await else {
        panic!("the copy's id comes first")
    };
    assert!(id.starts_with("new-"));
    let given = fake.ask("Hello").await;
    let args = given["args"].as_array().unwrap();
    let at = args.iter().position(|arg| arg == "--resume").unwrap();
    let copy = [
        "--resume",
        "s1",
        "--resume-session-at",
        "m3",
        "--fork-session",
    ];
    assert_eq!(args[at..], copy.map(|arg| json!(arg)));
    assert_eq!(texts(&given), ["Hello"]);
}

/// After going back, the driver sends what the next turn brings, also when it is the text it
/// gave last.
#[tokio::test]
async fn going_back_forgets_which_instructions_were_given() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    fake.turn("Hello", Some("Be brief.")).await.unwrap();
    assert_eq!(texts(&fake.answered().await.0), ["Be brief.", "Hello"]);
    assert!(fake.claude.rewind(Some("last")).await.unwrap());
    fake.turn("Again", Some("Be brief.")).await.unwrap();
    assert_eq!(texts(&fake.answered().await.0), ["Be brief.", "Again"]);
}

#[tokio::test]
async fn a_cancelled_message_takes_its_instructions_back() {
    let long = "x".repeat(16_001);
    let settings = fake_settings(Permission::AskAll);
    let request = OpenRequest {
        instructions: long.clone(),
        ..fake_request("cli", &settings, None)
    };
    let mut fake = Fake::from(request).await;
    fake.ask("Hello").await;
    for again in [Some("Be brief."), None] {
        fake.turn("queued", Some("Be brief.")).await.unwrap();
        fake.claude.interrupt().await.unwrap();
        let (_, events) = fake.answered().await;
        let Some(DriverEvent::TurnDone { outcome, .. }) = events.last() else {
            panic!("{events:?}")
        };
        assert_eq!(*outcome, Outcome::Stopped);
        fake.turn("Again", again).await.unwrap();
        assert_eq!(texts(&fake.answered().await.0), ["Be brief.", "Again"]);
        fake.turn("Other", Some("Be kind.")).await.unwrap();
        fake.answered().await;
    }

    // What never fitted the command line gives way to what the next turn brings.
    let request = OpenRequest {
        instructions: long.clone(),
        ..fake_request("cli", &settings, None)
    };
    let mut fake = Fake::from(request).await;
    fake.turn("queued", None).await.unwrap();
    fake.claude.interrupt().await.unwrap();
    fake.answered().await;
    fake.turn("Hello", Some("Be brief.")).await.unwrap();
    let given = fake.answered().await.0;
    assert_eq!(texts(&given), ["Be brief.", "Hello"]);
}

impl Fake {
    /// Sends one that a hook of the user's own blocks, so Claude never reads it.
    async fn blocked(&mut self, instructions: Option<&str>) {
        self.turn("blocked", instructions).await.unwrap();
        let (_, events) = self.answered().await;
        let Some(DriverEvent::TurnDone { outcome, error, .. }) = events.last() else {
            panic!("{events:?}")
        };
        let ended = (*outcome, error.as_deref());
        assert_eq!(ended, (Outcome::Failed, Some(BLOCKED)));
        assert_eq!(wire(&events).last().unwrap()["unread"], true);
        // The engine takes either for a sign that the message was read.
        let is_read = |event: &DriverEvent| {
            matches!(
                event,
                DriverEvent::Item { .. } | DriverEvent::NativeTurn { .. }
            )
        };
        assert!(!events.iter().any(is_read), "{events:?}");
    }
}

#[tokio::test]
async fn a_blocked_message_takes_its_instructions_back() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    fake.ask("Hello").await;
    fake.blocked(Some("Be brief.")).await;
    for given in [&["Be brief.", "Again"][..], &["Again"]] {
        fake.turn("Again", Some("Be brief.")).await.unwrap();
        assert_eq!(texts(&fake.answered().await.0), given);
    }
}

#[tokio::test]
async fn a_blocked_message_takes_a_long_opening_back() {
    let long = "x".repeat(16_001);
    let request = OpenRequest {
        instructions: long.clone(),
        ..fake_request("cli", &fake_settings(Permission::AskAll), None)
    };
    let mut fake = Fake::from(request).await;
    fake.blocked(None).await;
    for given in [&[long.as_str(), "Again"][..], &["Again"]] {
        assert_eq!(texts(&fake.ask("Again").await), given);
    }
}

#[tokio::test]
async fn the_last_instructions_given_replace_those_of_cancelled_messages() {
    let mut fake = Fake::open("cli", Permission::AskAll, None).await;
    fake.ask("Hello").await;
    for given in ["Be brief.", "Be exact."] {
        fake.turn("queued", Some(given)).await.unwrap();
        fake.claude.interrupt().await.unwrap();
        fake.answered().await;
    }
    fake.turn("Again", Some("Be brief.")).await.unwrap();
    assert_eq!(texts(&fake.answered().await.0), ["Be brief.", "Again"]);
}

impl Fake {
    /// On the conversation `id`, with `file` as the one the stand-in asks to read.
    async fn on(kind: &str, id: &str, file: &Path) -> Self {
        let mut request = fake_request(kind, &fake_settings(Permission::AskAll), Some("s1"));
        request.conversation.id = id.into();
        let output = file.to_string_lossy().into_owned();
        request.launch.env.push((OUTPUT.into(), output));
        Self::from(request).await
    }

    async fn turn_with(&mut self, text: &str, file: &Path) -> Result<(), AppError> {
        let input = TurnInput {
            turn_id: "t".into(),
            text: text.into(),
            attachments: vec![file.into()],
            held_files: Vec::new(),
            settings: self.settings.clone(),
            instructions: None,
            when_flagged: self.when_flagged,
        };
        self.claude.start_turn(input).await
    }

    async fn steer_with(&mut self, text: &str, file: &Path) -> Result<(), AppError> {
        self.claude.steer("s", text, &[file.into()]).await
    }

    async fn until(&mut self, comes: impl Fn(&DriverEvent) -> bool) {
        while !comes(&self.next().await) {}
    }

    async fn ends(&mut self) {
        self.until(|event| matches!(event, DriverEvent::Exited { .. }))
            .await;
    }

    /// Whether Claude may read `file` without asking. The process needn't be there any more.
    fn may_read(&mut self, file: &Path) -> bool {
        let read = ask("Read", json!({ "file_path": file }), json!({}));
        let mapped = self.live().wire.mapper().line(&read.to_string());
        let mut answers = mapped.outgoing.iter();
        answers.any(|answer| answer["response"]["response"]["behavior"] == "allow")
    }

    /// The same of a process that asks for it.
    async fn reads(&mut self) -> bool {
        self.turn("read", None).await.unwrap();
        let (_, events) = self.answered().await;
        let asked = |event: &DriverEvent| matches!(event, DriverEvent::Request { .. });
        !events.iter().any(asked) && self.told_to_read().await == "allow"
    }

    /// What the stand-in was answered when it asked to read. The answer goes out on its own, so
    /// it can come after the next message.
    async fn told_to_read(&mut self) -> Value {
        let told = async {
            loop {
                let given = self.ask("Hello").await;
                let mut heard = given["heard"].as_array().unwrap().iter();
                if let Some(answer) = heard.find(|heard| heard["request_id"] == "read") {
                    break answer["response"]["behavior"].clone();
                }
            }
        };
        let told = tokio::time::timeout(HANG_GUARD, told).await;
        told.expect("an answer")
    }

    /// Takes a message with `file` that Claude never gets, in the way `how` names. `None` when
    /// Claude got it after all.
    async fn after_one_lost(how: &str, id: &str, file: &Path) -> Option<Self> {
        let kind = match how {
            "refused start" => "keeps-moving",
            _ => "cli",
        };
        let mut fake = Self::on(kind, id, file).await;
        match how {
            "refused start" => {
                for level in [Permission::EditFreely, Permission::AskAll] {
                    fake.settings = fake.at(level);
                    let next = fake.settings.clone();
                    assert_eq!(fake.change(&next).await.unwrap(), Applied::Now);
                }
                fake.overheard().await;
                // A report that is read too late lets it through.
                fake.turn_with("Hello", file).await.err()?;
            }
            "refused steer" => {
                fake.steer_with("Hello", file).await.unwrap_err();
            }
            "unwritten start" => {
                fake.turn("leave", None).await.unwrap();
                fake.ends().await;
                fake.turn_with("Hello", file).await.unwrap_err();
            }
            "unwritten steer" => {
                fake.turn("exit", None).await.unwrap();
                fake.ends().await;
                fake.steer_with("Hello", file).await.unwrap_err();
            }
            "held-back start" => {
                fake.turn_with("blocked", file).await.unwrap();
                fake.answered().await;
            }
            "held-back steer" => {
                fake.turn("wait", None).await.unwrap();
                fake.steer_with("blocked", file).await.unwrap();
                fake.until(|event| matches!(event, DriverEvent::SteerRefused { .. }))
                    .await;
            }
            "cancelled start" => {
                fake.turn_with("queued", file).await.unwrap();
                fake.claude.interrupt().await.unwrap();
                fake.answered().await;
            }
            "cancelled steer" => {
                fake.turn("wait", None).await.unwrap();
                fake.steer_with("queued", file).await.unwrap();
                fake.claude.interrupt().await.unwrap();
                fake.answered().await;
            }
            other => panic!("no way {other}"),
        }
        Some(fake)
    }
}

/// Zero bytes are neither text nor a picture, so Claude is told the path and reads it itself.
fn binary_file() -> (tempfile::TempDir, PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("a1");
    std::fs::write(&file, [0; 16]).unwrap();
    (folder, file)
}

#[tokio::test]
async fn a_message_claude_never_got_leaves_no_file_readable() {
    let (_folder, file) = binary_file();
    let mut wrong = Vec::new();
    for how in [
        "refused start",
        "refused steer",
        "unwritten start",
        "unwritten steer",
        "held-back start",
        "held-back steer",
        "cancelled start",
        "cancelled steer",
    ] {
        for known in [false, true] {
            let lost = async {
                for n in 0.. {
                    let id = format!("{how} {known} {n}");
                    if known {
                        let mut before = Fake::on("cli", &id, &file).await;
                        before.turn_with("Hello", &file).await.unwrap();
                        before.answered().await;
                        before.claude.close().await;
                    }
                    if let Some(fake) = Fake::after_one_lost(how, &id, &file).await {
                        return (id, fake);
                    }
                }
                unreachable!()
            };
            let lost = tokio::time::timeout(HANG_GUARD, lost).await;
            let (id, mut fake) = lost.unwrap_or_else(|_| panic!("{how} in time"));
            let here = fake.may_read(&file);
            fake.claude.close().await;
            let next = Fake::on("cli", &id, &file).await.reads().await;
            if (here, next) != (known, known) {
                wrong.push(format!("{how}, known {known}: {here}, then {next}"));
            }
        }
    }
    assert_eq!(wrong, [] as [String; 0]);
}

/// Polls a call until its file may be read, and gives it up there: its message is on its way.
async fn give_up(call: impl Future<Output = Result<(), AppError>>, id: &str, file: &Path) {
    let mut call = std::pin::pin!(call);
    let on_its_way = std::future::poll_fn(|cx| {
        let is_written = call.as_mut().poll(cx).is_ready();
        assert!(!is_written, "the file is readable before that");
        match super::attached_to(id).holds(file) {
            true => Poll::Ready(()),
            false => Poll::Pending,
        }
    });
    let on_its_way = tokio::time::timeout(HANG_GUARD, on_its_way).await;
    on_its_way.expect("the message is on its way");
}

#[tokio::test]
async fn a_message_that_was_sent_keeps_its_files_readable() {
    let (_folder, file) = binary_file();
    for how in ["steer", "start given up", "steer given up"] {
        let mut fake = Fake::on("cli", how, &file).await;
        if how != "start given up" {
            fake.turn("wait", None).await.unwrap();
        }
        match how {
            "steer" => fake.steer_with("wait", &file).await.unwrap(),
            "start given up" => give_up(fake.turn_with("Hello", &file), how, &file).await,
            _ => give_up(fake.steer_with("wait", &file), how, &file).await,
        }
        assert!(fake.may_read(&file), "{how}");
        fake.claude.close().await;
        let mut next = Fake::on("cli", how, &file).await;
        assert!(next.reads().await, "{how}, on the next connection");
    }
}

#[tokio::test]
async fn an_attached_file_stays_readable_on_every_connection() {
    let (_folder, file) = binary_file();
    let open = |id: &'static str| Fake::on("cli", id, &file);
    let mut fake = open("attached").await;
    fake.turn_with("read", &file).await.unwrap();
    fake.answered().await;
    assert_eq!(fake.told_to_read().await, "allow");

    assert!(fake.claude.rewind(Some("last")).await.unwrap());
    fake.ask("read").await;
    assert_eq!(fake.told_to_read().await, "allow", "after going back");
    fake.claude.close().await;

    let mut fake = open("attached").await;
    fake.ask("read").await;
    assert_eq!(fake.told_to_read().await, "allow", "on a new connection");
    let mut other = open("someone else").await;
    other.turn("read", None).await.unwrap();
    let (_, events) = other.answered().await;
    let asked = |event: &DriverEvent| matches!(event, DriverEvent::Request { .. });
    assert!(events.iter().any(asked), "another conversation asks");
}

/// Also on the share the session's folder is on. A drive behind `\\.\` is written as one, and
/// needs no other computer.
#[tokio::test]
async fn a_write_is_shown_against_the_file_that_is_there() {
    let folder = tree(&[("a.txt", "old\n")]);
    let plain = folder.path().to_path_buf();
    let shared = PathBuf::from(format!(r"\\.\{}", plain.display()));
    let places = match cfg!(windows) {
        true => vec![plain, shared],
        false => vec![plain],
    };
    for place in places {
        let settings = TurnSettings {
            cwd: place.clone(),
            ..fake_settings(Permission::AskAll)
        };
        let mut request = fake_request("cli", &settings, None);
        request.launch.cwd = folder.path().to_path_buf();
        let file = place.join("a.txt").to_string_lossy().into_owned();
        request.launch.env.push((OUTPUT.into(), file.clone()));
        let mut fake = Fake::from(request).await;
        fake.turn("write", None).await.unwrap();
        let (_, events) = fake.answered().await;
        let changes = events.into_iter().find_map(|event| match event {
            DriverEvent::Request {
                request: Request::Approval(approval),
            } => approval.changes,
            _ => None,
        });
        let expected = json!([{ "path": file, "patch": "-old\n+new" }]);
        assert_eq!(serde_json::to_value(changes).unwrap(), expected);
    }
}

/// A slow start says nothing about the version, so it isn't told to update.
#[tokio::test]
async fn a_start_that_gets_no_answer() {
    let settings = fake_settings(Permission::AskAll);
    let first = |kind: &'static str, limit: Duration| {
        let launch = fake_request(kind, &settings, None).launch;
        async move {
            let sink = DriverSink::channel().0;
            let wire = super::Wire::start(&launch, Vec::new(), Mapper::new(setup()), sink);
            let wire = wire.await.unwrap();
            let asked = json!({ "subtype": "initialize" });
            wire.control(asked, limit).await.unwrap_err()
        }
    };
    let slow = first("silent", Duration::from_millis(300)).await;
    assert_eq!(slow, Unanswered::TimedOut);
    assert_eq!(first("flag", HANG_GUARD).await, Unanswered::Lost);

    let come_to = |why: Unanswered, permission: Permission| match super::not_begun(
        why,
        None,
        &fake_settings(permission),
    ) {
        Ok(super::Begun::NotLive(why)) => why.to_string(),
        Ok(_) => panic!("it answered nothing"),
        Err(error) => error.to_string(),
    };
    let again = "Claude didn't start in time. Try again.";
    assert_eq!(come_to(slow.clone(), Permission::AskAll), again);
    // Here the runner that takes over can hold to it.
    assert_eq!(come_to(slow, Permission::Full), super::TOO_SLOW);
    let ended = come_to(Unanswered::Lost, Permission::AskAll);
    assert_eq!(ended, super::TOO_OLD);
}

#[tokio::test]
async fn a_finished_background_command_shows_what_its_file_held() {
    let folder = tree(&[("k.output", "woke\n\n[exited with code 0]\n")]);
    let mut request = fake_request("cli", &fake_settings(Permission::AskAll), None);
    let output = folder
        .path()
        .join("k.output")
        .to_string_lossy()
        .into_owned();
    request.launch.env.push((OUTPUT.into(), output));
    let mut fake = Fake::from(request).await;
    fake.turn("background", None).await.unwrap();
    let mut last = None;
    loop {
        match fake.next().await {
            DriverEvent::Item { item } if item.id() == Some("t") => last = Some(item),
            DriverEvent::TurnDone { .. } => break,
            _ => {}
        }
    }
    let Some(Item::Tool {
        status,
        output,
        exit_code,
        ..
    }) = last
    else {
        panic!("{last:?}")
    };
    assert_eq!((status, exit_code), (ToolStatus::Done, Some(0)));
    assert_eq!(output.unwrap().text, "woke");
}

/// The files are looked for where the CLI itself will look.
#[tokio::test]
async fn a_session_says_when_own_rules_can_skip_a_question() {
    let folder = tree(&[
        (
            "user/settings.json",
            r#"{ "hooks": { "PreToolUse": [{}] } }"#,
        ),
        (
            "plain/moved/settings.json",
            r#"{ "hooks": { "PreToolUse": [{}] } }"#,
        ),
        (
            "ruled/.claude/settings.json",
            r#"{ "permissions": { "allow": ["Bash(npm *)"] } }"#,
        ),
    ]);
    let open = |access: Access, user: PathBuf, repo: &str| {
        let settings = TurnSettings {
            cwd: folder.path().join(repo),
            ..settings(access, Permission::AskAll)
        };
        let mut request = fake_request("cli", &settings, None);
        request.launch.env[1].1 = user.to_string_lossy().into_owned();
        Fake::from(request)
    };
    let noted = |fake: &Fake| {
        let mut notes = fake.capabilities.notes.iter();
        notes.any(|note| ["research", "plan", "askAll"].contains(&note.feature.as_str()))
    };
    for access in ACCESSES {
        let at = |user: &str| folder.path().join(user);
        for (user, repo, says) in [
            (at("user"), "plain", true),
            (at("nobody"), "ruled", access == Access::Edit),
            (at("nobody"), "plain", false),
            // A relative one starts at the session's folder.
            (PathBuf::from("moved"), "plain", true),
            (PathBuf::from("moved"), "ruled", access == Access::Edit),
        ] {
            let fake = open(access, user.clone(), repo).await;
            assert_eq!(noted(&fake), says, "{access:?} {user:?} {repo}");
        }
    }
}

#[tokio::test]
async fn a_copy_that_isnt_made_changes_nothing() {
    let mut fake = Fake::open("nocopy", Permission::AskAll, Some("s1")).await;
    assert_eq!(fake.claude.fork(Some("m3")).await.unwrap(), None);
    assert!(!fake.claude.rewind(Some("m3")).await.unwrap());
    let given = fake.ask("Hello").await;
    let args = given["args"].as_array().unwrap();
    assert!(
        !args.contains(&json!("--fork-session")),
        "the old process answers"
    );
}

#[tokio::test]
async fn an_exit_is_told_once_after_everything_else() {
    let mut request = fake_request("cli", &fake_settings(Permission::AskAll), None);
    let token = ("GD_TEST_TOKEN".into(), "hush-hush".into());
    request.launch.env.push(token);
    let mut fake = Fake::from(request).await;
    fake.turn("exit", None).await.unwrap();
    let mut events = Vec::new();
    loop {
        let event = fake.next().await;
        let exited = matches!(event, DriverEvent::Exited { .. });
        events.push(event);
        if exited {
            break;
        }
    }
    let said = events
        .iter()
        .any(|event| matches!(event, DriverEvent::Item { .. }));
    assert!(said, "{events:?}");
    let Some(DriverEvent::Exited { code, stderr_tail }) = events.last() else {
        unreachable!()
    };
    assert_eq!(*code, Some(3));
    assert!(
        stderr_tail.contains("bad token [hidden] on main"),
        "{stderr_tail}"
    );
    let mut next = fake.settings.clone();
    next.model = "small".into();
    let error = fake.claude.configure(&next, true).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Claude Code didn't switch the model: Claude Code didn't answer."
    );
    fake.claude.close().await;
    assert_eq!(fake.events.recv().await, None);
}

// ----------------------------------------------------------------- the real CLI

/// Drives the installed, signed-in CLI and spends a few cents of its account. Run it by
/// hand, with the agent shell's own `CLAUDE_*` variables cleared:
/// `cargo test --lib live::claude::tests::live_smoke -- --ignored --exact`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the installed Claude Code against its real service"]
async fn live_smoke() {
    const LIMIT: Duration = Duration::from_secs(90);
    let folder = tempfile::tempdir().unwrap();
    let cwd = dunce::canonicalize(folder.path()).unwrap();
    std::fs::write(cwd.join("note.txt"), "alpha\n").unwrap();
    let settings = TurnSettings {
        model: "haiku".into(),
        cwd: cwd.clone(),
        ..settings(Access::Edit, Permission::AskAll)
    };
    let program = std::env::var_os("GD_TEST_CLAUDE").map_or("claude".into(), PathBuf::from);
    let open = |native_id: Option<String>| OpenRequest {
        driver: DriverKind::Claude,
        agent: Agent::Claude,
        launch: Launch {
            program: program.clone(),
            // Instructions and hooks of the signed-in account don't belong in this test, and the
            // size is one that no model has.
            args: ["--setting-sources", "", "--autocompact", "300k"]
                .map(String::from)
                .into(),
            env: Vec::new(),
            cwd: cwd.clone(),
            container: None,
        },
        conversation: Conversation {
            id: "smoke".into(),
            native_id,
            cwd: cwd.to_string_lossy().into_owned(),
            last_turn_id: None,
        },
        settings: settings.clone(),
        instructions: "End every reply with the word ZEBRA.\nAlways.".into(),
        app: None,
    };
    let turn = |text: &str| TurnInput {
        turn_id: "t".into(),
        text: text.into(),
        attachments: Vec::new(),
        held_files: Vec::new(),
        settings: settings.clone(),
        instructions: None,
        when_flagged: Default::default(),
    };

    let (sink, mut events) = DriverSink::channel();
    let (mut claude, capabilities) = Connection::open(open(None), sink).await.unwrap();
    assert!(capabilities.live);
    macro_rules! until {
        ($what:literal, $pattern:pat => $value:expr) => {
            tokio::time::timeout(LIMIT, async {
                loop {
                    match events.recv().await.expect("the driver is there") {
                        $pattern => break $value,
                        DriverEvent::Exited { .. } => panic!("it exited before {}", $what),
                        _ => {}
                    }
                }
            })
            .await
            .expect($what)
        };
    }

    let edit = "Use the Edit tool to change alpha to beta in note.txt.";
    claude.start_turn(turn(edit)).await.unwrap();
    let native_id = until!("an id", DriverEvent::NativeId { id, .. } => id);
    let request = until!("an approval", DriverEvent::Request { request } => request);
    let Request::Approval(approval) = &request else {
        panic!("not an approval")
    };
    let session = approval
        .options
        .iter()
        .find(|o| o.effect == ApprovalEffect::AllowSession);
    claude
        .reply(&request, &approve(&session.unwrap().id))
        .await
        .unwrap();
    let first = until!("the edit's message", DriverEvent::NativeTurn { native_id } => native_id);
    let outcome = until!("the edit's end", DriverEvent::TurnDone { outcome, .. } => outcome);
    assert_eq!(outcome, Outcome::Done);
    let note = std::fs::read_to_string(cwd.join("note.txt")).unwrap();
    assert_eq!(note.trim(), "beta");

    let count = "Use the Read tool on note.txt three times, one call after the other. Then \
                 reply with the word FIRST.";
    claude.start_turn(turn(count)).await.unwrap();
    claude
        .steer("steer-1", "Also say the word PINEAPPLE at the end.", &[])
        .await
        .unwrap();
    let read = until!("the steer", DriverEvent::SteerRead { item_id } => item_id);
    assert_eq!(read, "steer-1");
    until!("the steered turn's end", DriverEvent::TurnDone { outcome, .. } => outcome);

    claude
        .start_turn(turn("Write a 900 word essay about lighthouses."))
        .await
        .unwrap();
    until!("its first words", DriverEvent::Delta { text, .. } => text);
    claude.interrupt().await.unwrap();
    let outcome = until!("the stop", DriverEvent::TurnDone { outcome, .. } => outcome);
    assert_eq!(outcome, Outcome::Stopped);

    let mut next = settings.clone();
    next.permission = Permission::EditFreely;
    assert_eq!(claude.configure(&next, true).await.unwrap(), Applied::Now);
    next.permission = Permission::Full;
    assert_eq!(
        claude.configure(&next, true).await.unwrap(),
        Applied::Reopen
    );

    let fork = claude.fork(Some(&first)).await.unwrap().expect("a fork");
    assert_ne!(fork, native_id);
    assert!(claude.rewind(Some(&first)).await.unwrap());
    let rewound = until!("the copy", DriverEvent::NativeId { id, replaces: true } => id);
    assert!(rewound != native_id && rewound != fork);
    let recall = "Did I ask you for an essay in this conversation? Answer yes or no.";
    let mut asked = turn(recall);
    asked.settings.permission = Permission::EditFreely;
    claude.start_turn(asked).await.unwrap();
    // No message waits for the size, so its figure can come at any point. Behind the turn's end it
    // follows one against the model's own maximum.
    let (mut answer, mut window, mut end) = (None, None, None);
    let all = tokio::time::timeout(LIMIT, async {
        while answer.is_none() || window != Some(300_000) || end.is_none() {
            match events.recv().await.expect("the driver is there") {
                DriverEvent::Item {
                    item:
                        Item::Text {
                            text,
                            r#final: true,
                            ..
                        },
                } => {
                    answer.get_or_insert(text);
                }
                DriverEvent::Meter { context, .. } => {
                    window = context.map(|all| all.window).or(window);
                }
                DriverEvent::TurnDone { outcome, error, .. } => end = Some((outcome, error)),
                DriverEvent::Exited { .. } => panic!("it exited: {answer:?}, {window:?}, {end:?}"),
                _ => {}
            }
        }
    })
    .await;
    assert!(all.is_ok(), "{answer:?}, {window:?}, {end:?}");
    let answer = answer.unwrap();
    assert!(answer.to_lowercase().starts_with("no"), "{answer}");
    claude.close().await;
    // The driver is gone and so is everything it could say.
    while let Some(event) = events.recv().await {
        assert!(!matches!(event, DriverEvent::Exited { .. }));
    }

    let (sink, mut events) = DriverSink::channel();
    let gone = Some("00000000-0000-4000-8000-000000000000".to_string());
    let (claude, capabilities) = Connection::open(open(gone), sink).await.unwrap();
    assert!(capabilities.live);
    let news = tokio::time::timeout(LIMIT, events.recv()).await.unwrap();
    assert!(matches!(news, Some(DriverEvent::Fresh { .. })), "{news:?}");
    claude.close().await;
    assert!(!cwd.join(".claude").exists());
    // Windows can't delete a folder that a process still runs in.
    folder
        .close()
        .expect("nothing is left running in the folder");
}

#[tokio::test]
async fn a_missing_cli_or_folder_is_named() {
    let folder = tempfile::tempdir().unwrap();
    let open = |cwd: PathBuf| {
        let mut launch = launch("claude-that-does-not-exist");
        launch.cwd = cwd;
        let request = OpenRequest {
            driver: DriverKind::Claude,
            agent: Agent::Claude,
            launch,
            conversation: Conversation {
                id: "c".into(),
                native_id: None,
                cwd: String::new(),
                last_turn_id: None,
            },
            settings: settings(Access::Edit, Permission::AskAll),
            instructions: String::new(),
            app: None,
        };
        super::Claude::open(request, DriverSink::channel().0)
    };
    let error = open(folder.path().into()).await.err().unwrap();
    assert!(
        error.to_string().starts_with("Claude Code CLI not found"),
        "{error}"
    );
    let error = open(folder.path().join("gone")).await.err().unwrap();
    assert!(matches!(error, AppError::AgentSession { .. }), "{error:?}");
}
