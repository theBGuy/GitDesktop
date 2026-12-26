//! What Codex's own reviewer decided, as the conversation tells it.

use serde_json::{json, Value};

use super::super::settings;
use super::*;

const STARTED: &str = "item/autoApprovalReview/started";
const COMPLETED: &str = "item/autoApprovalReview/completed";
const WARNING: &str = "guardianWarning";

/// Our turn `turn-1` at Auto.
fn at_auto() -> Mapper {
    let picked = [server("linear", "hush-hush")];
    let mut mapper = running_with(&picked);
    let sent = turn_settings(Access::Edit, Permission::Auto);
    mapper.sent = Some(settings::policy(&sent).unwrap());
    mapper.starting(Access::Edit, Permission::Auto);
    mapper.accepted("turn-1");
    mapper.take();
    mapper
}

/// A review of `action`; `status` with its reason, if any.
fn review(id: &str, action: Value, status: &str, reason: Value) -> Value {
    ours(json!({
        "reviewId": id, "targetItemId": null, "action": action,
        "review": { "status": status, "rationale": reason },
    }))
}

fn command(command: &str) -> Value {
    json!({ "type": "command", "source": "unifiedExec", "command": command, "cwd": "/work/app" })
}

fn note(id: &str, code: &str, text: &str) -> Value {
    let item = json!({ "type": "note", "id": id, "code": code, "text": text });
    json!({ "kind": "item", "item": item })
}

/// A warning is a note of its own each time.
fn warned(text: &str) -> Value {
    json!({ "kind": "note", "code": "reviewWarning", "text": text })
}

fn warning(text: &str) -> Value {
    json!({ "threadId": "thread-1", "message": text })
}

/// Lines captured from codex-cli 0.177.4: a step it refused, one it didn't decide in time and
/// two it allowed.
#[test]
fn captured_reviews() {
    let mut mapper = at_auto();
    let (events, answers) = replay(&mut mapper, include_str!("../fixtures/reviews.jsonl"));
    assert_eq!(answers, NOTHING);
    let notes: Vec<Value> = events
        .iter()
        .filter(|event| event["kind"] == "note" || event["item"]["type"] == "note")
        .cloned()
        .collect();
    let step = "“Get-Content AGENTS.md”";
    let asked = |id: &str, step: &str| {
        let text = format!("Codex asked its reviewer about {step}.");
        note(&format!("turn-1/review-{id}"), "reviewing", &text)
    };
    let told = |id: &str, code: &str, text: &str| note(&format!("turn-1/review-{id}"), code, text);
    // Codex wrote these lines on Windows, and only there a backslash parts a path.
    let edit = match cfg!(windows) {
        true => "an edit of pre-commit",
        false => r"an edit of C:\work\app\.husky\pre-commit",
    };
    let allowed = format!("Codex's reviewer allowed {edit}. The user asked for this line.");
    assert_eq!(
        notes,
        [
            asked("r-1", step),
            told("r-1", "reviewRefused", "Codex's reviewer refused “Get-Content AGENTS.md”, so it didn't run. The action only reads local files, but the policy denies every request."),
            asked("r-2", step),
            told("r-2", "reviewUndecided", "Codex's reviewer didn't answer in time about “Get-Content AGENTS.md”, so it didn't run."),
            asked("r-3", edit),
            told("r-3", "reviewAllowed", &allowed),
            asked("r-4", "probe/say_hello"),
            told("r-4", "reviewAllowed", "Codex's reviewer allowed probe/say_hello. The user asked for one call."),
        ]
    );
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["item"]["type"] == "tool" && event["item"]["status"] != "running")
        .map(|event| &event["item"]["status"])
        .collect();
    assert_eq!(ends, ["declined", "declined", "done", "done"]);
    assert_eq!(events.last().unwrap()["outcome"], "done");
}

#[test]
fn what_each_kind_of_step_is_called() {
    let (run, happen) = ("run", "happen");
    let long = "x".repeat(200);
    let short = format!("{}…", "x".repeat(80));
    let cut = format!("“{short}”");
    let one_long = format!("an edit of {short}");
    let long_and_more = format!("an edit of {short} and 4 more");
    let stdin = json!({ "type": "writeStdin", "stdin": "yes", "processId": "7" });
    let files = |files: Value| json!({ "type": "applyPatch", "files": files });
    let server =
        |server: Value| json!({ "type": "mcpToolCall", "server": server, "toolName": "find" });
    for (action, words, does) in [
        (command("npm  i\n --quiet"), "“npm i --quiet”", run),
        (command(&long), &cut, run),
        (
            command("curl -H hush-hush a.dev"),
            "“curl -H [hidden] a.dev”",
            run,
        ),
        (
            json!({ "type": "execve", "program": "/bin/rm", "argv": ["rm", "-r", "x"] }),
            "“/bin/rm -r x”",
            run,
        ),
        (
            json!({ "type": "execve", "program": "/bin/rm", "argv": [] }),
            "“/bin/rm”",
            run,
        ),
        (
            json!({ "type": "execve", "program": "/bin/rm", "argv": [" "] }),
            "“/bin/rm”",
            run,
        ),
        (
            json!({ "type": "execve", "program": "/bin/rm", "argv": ["/bin/rm", "x"] }),
            "“/bin/rm x”",
            run,
        ),
        // Its caller can call it anything, and one program that is many goes by that.
        (
            json!({ "type": "execve", "program": "/bin/rm", "argv": ["ls", "x"] }),
            "“/bin/rm ls x”",
            run,
        ),
        (
            json!({ "type": "execve", "program": "/bin/busybox", "argv": ["cat", "report"] }),
            "“/bin/busybox cat report”",
            run,
        ),
        (
            json!({ "type": "execve", "program": "/bin/rm", "argv": [5, "rm"] }),
            "“/bin/rm rm”",
            run,
        ),
        (
            json!({ "type": "execve", "argv": ["rm", "x"] }),
            "“rm x”",
            run,
        ),
        (json!({ "type": "execve" }), "a step", run),
        (stdin, "input to a running command", happen),
        (json!({ "type": "command", "command": " " }), "a step", run),
        (
            files(json!(["/a/.husky/pre-commit"])),
            "an edit of pre-commit",
            happen,
        ),
        (
            files(json!(["/a/b", "/c", "d/"])),
            "an edit of b, c, d",
            happen,
        ),
        (
            files(json!(["a", "b", "c", "d", 5])),
            "an edit of a, b, c and 2 more",
            happen,
        ),
        (files(json!([long])), &one_long, happen),
        (
            files(json!([long, "b", "c", "d", "e"])),
            &long_and_more,
            happen,
        ),
        (files(json!([])), "a step", happen),
        (files(json!("a")), "a step", happen),
        (
            json!({ "type": "networkAccess", "host": "a.dev", "target": "https://a.dev:443" }),
            "a connection to a.dev",
            happen,
        ),
        (json!({ "type": "networkAccess" }), "a step", happen),
        (server(json!("linear-gd")), "linear/find", happen),
        (server(json!("probe")), "probe/find", happen),
        (server(Value::Null), "a step", happen),
        (
            json!({ "type": "requestPermissions", "reason": "x" }),
            "a request for more access",
            happen,
        ),
        (json!({ "type": "someday" }), "a step", happen),
        (Value::Null, "a step", happen),
    ] {
        let mut mapper = at_auto();
        let id = "turn-1/review-r";
        assert_eq!(
            told(
                &mut mapper,
                STARTED,
                review("r", action.clone(), "inProgress", Value::Null)
            ),
            [note(
                id,
                "reviewing",
                &format!("Codex asked its reviewer about {words}.")
            )]
        );
        assert_eq!(
            told(
                &mut mapper,
                COMPLETED,
                review("r", action, "denied", json!("No."))
            ),
            [note(
                id,
                "reviewRefused",
                &format!("Codex's reviewer refused {words}, so it didn't {does}. No.")
            )]
        );
    }
}

/// The row's command comes without the shell around it, which can fill the whole note. A row
/// that shows only a file or a query still has it.
#[test]
fn a_step_is_called_by_the_command_of_its_row() {
    let action = |kind: &str, command: &str| json!({ "type": kind, "command": command });
    let shell = json!("pwsh -Command \"it\"");
    for (whole, actions, words) in [
        (&shell, json!([action("unknown", "git log")]), "“git log”"),
        (
            &shell,
            json!([{ "type": "read", "command": "cat ~/.ssh/config", "path": "config" }]),
            "“cat ~/.ssh/config”",
        ),
        (
            &shell,
            json!([{ "type": "search", "command": "rg key ~", "query": "key" }]),
            "“rg key ~”",
        ),
        (
            &shell,
            json!([action("read", "cat a"), action("listFiles", "ls")]),
            "“cat a; ls”",
        ),
        (&json!("ls"), json!([]), "“ls”"),
        (&Value::Null, Value::Null, "a step"),
    ] {
        let mut mapper = at_auto();
        let row = json!({
            "type": "commandExecution", "id": "c", "status": "inProgress",
            "command": whole, "commandActions": actions,
        });
        item(&mut mapper, "item/started", row);
        let input = match words {
            "a step" => "input to a running command".to_string(),
            words => format!("input to {words}"),
        };
        let stdin = json!({ "type": "writeStdin", "stdin": "yes", "processId": "7" });
        let program =
            json!({ "type": "execve", "program": "/bin/python", "argv": ["python", "x"] });
        for (action, target, expected) in [
            (command("whole"), json!("c"), words),
            (command("whole"), json!("gone"), "“whole”"),
            (command("whole"), Value::Null, "“whole”"),
            (stdin.clone(), json!("c"), &input),
            (stdin, json!("gone"), "input to a running command"),
            // Its row runs already, whatever becomes of the program.
            (program, json!("c"), "“/bin/python x”"),
        ] {
            let mut params = review("r", action, "inProgress", Value::Null);
            params["targetItemId"] = target;
            let shown = only_item(told(&mut mapper, STARTED, params));
            assert_eq!(
                shown["text"],
                format!("Codex asked its reviewer about {expected}.")
            );
        }
    }
}

/// Codex names a command outside its sandbox with its shell until it has ended.
#[test]
fn neither_the_note_nor_the_row_shows_the_shell() {
    let line =
        r#""C:\\Windows\\v1.0\\powershell.exe" -NoProfile -Command "Set-Content C:\\a.txt \"x\"""#;
    let inner = r#"Set-Content C:\a.txt "x""#;
    let row = |status: &str| {
        json!({
            "type": "commandExecution", "id": "c", "status": status, "command": line,
            "commandActions": [{ "type": "unknown", "command": line }],
        })
    };
    let mut mapper = at_auto();
    let shown = only_item(item(&mut mapper, "item/started", row("inProgress")));
    assert_eq!(shown["target"], inner);
    for target in [json!("c"), Value::Null] {
        let mut params = review("r", command(line), "inProgress", Value::Null);
        params["targetItemId"] = target;
        let note = only_item(told(&mut mapper, STARTED, params));
        let text = format!("Codex asked its reviewer about “{inner}”.");
        assert_eq!(note["text"], text);
    }
    // A card has to show exactly what runs.
    mapper.handle(json!({
        "id": 0, "method": "item/commandExecution/requestApproval",
        "params": ours(json!({ "itemId": "c", "command": line })),
    }));
    let asked = events(&mut mapper).pop().unwrap();
    assert_eq!(asked["request"]["command"], line);

    let shown = only_item(item(&mut mapper, "item/completed", row("declined")));
    assert_eq!(shown["target"], inner);
}

/// Codex ends it as failed, and a failed command is shown as one that ran.
#[test]
fn a_command_whose_review_timed_out_didnt_run() {
    let row = |id: &str, status: &str| json!({ "type": "commandExecution", "id": id, "status": status, "command": "ls" });
    let stdin = json!({ "type": "writeStdin", "stdin": "yes", "processId": "7" });
    for (action, status, target, is_over, ended_as, shown) in [
        (command("ls"), "timedOut", "c", false, "failed", "declined"),
        (command("ls"), "timedOut", "c", false, "completed", "done"),
        (command("ls"), "approved", "c", false, "failed", "failed"),
        (
            command("ls"),
            "timedOut",
            "other",
            false,
            "failed",
            "failed",
        ),
        // The row is the command that takes the input, and it ran.
        (stdin, "timedOut", "c", false, "failed", "failed"),
        // With its turn over, Codex's own word stands.
        (command("ls"), "timedOut", "c", true, "failed", "failed"),
    ] {
        let mut mapper = at_auto();
        for id in ["c", "other"] {
            item(&mut mapper, "item/started", row(id, "inProgress"));
        }
        let mut params = review("r", action, status, Value::Null);
        params["targetItemId"] = json!(target);
        told(&mut mapper, COMPLETED, params);
        if is_over {
            told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
        }
        let end = only_item(item(&mut mapper, "item/completed", row("c", ended_as)));
        let case = format!("{status} {target} {ended_as}, over {is_over}");
        assert_eq!(end["status"], shown, "{case}");
    }
}

/// A secret's end alone isn't known as one.
#[test]
fn a_secret_across_the_folders_of_a_path_is_hidden() {
    let mut mapper = at_auto();
    mapper.secrets = Secrets::of(None, &[server("linear", "hush/hush-hush")]);
    let files = json!(["/a/hush/hush-hush", "/a/hush/hush-hush/b"]);
    let edit = json!({ "type": "applyPatch", "files": files });
    let started = review("r", edit, "inProgress", Value::Null);
    assert_eq!(
        only_item(told(&mut mapper, STARTED, started))["text"],
        "Codex asked its reviewer about an edit of [hidden], b."
    );
}

#[test]
fn how_a_review_ends() {
    let long = "w".repeat(5_000);
    let kept = format!("Codex's reviewer allowed “ls”. {}…", "w".repeat(300));
    let finished = "Codex's reviewer finished with “ls”.";
    for (status, reason, code, text) in [
        (
            "approved",
            json!("Fine."),
            "reviewAllowed",
            "Codex's reviewer allowed “ls”. Fine.",
        ),
        (
            "approved",
            Value::Null,
            "reviewAllowed",
            "Codex's reviewer allowed “ls”.",
        ),
        (
            "approved",
            json!(" "),
            "reviewAllowed",
            "Codex's reviewer allowed “ls”.",
        ),
        ("approved", json!(long), "reviewAllowed", &kept),
        (
            "denied",
            json!("Has hush-hush."),
            "reviewRefused",
            "Codex's reviewer refused “ls”, so it didn't run. Has [hidden].",
        ),
        (
            "denied",
            json!([1]),
            "reviewRefused",
            "Codex's reviewer refused “ls”, so it didn't run.",
        ),
        (
            "timedOut",
            json!("Late."),
            "reviewUndecided",
            "Codex's reviewer didn't answer in time about “ls”, so it didn't run.",
        ),
        // Too long for the reviewer, so Codex asks the user.
        (
            "aborted",
            json!("Too big."),
            "reviewUndecided",
            "Codex's reviewer didn't decide about “ls”. Too big.",
        ),
        ("someday", json!("New."), "reviewWarning", finished),
        ("inProgress", Value::Null, "reviewWarning", finished),
    ] {
        // Also without a start, which can be lost.
        let ended = review("r", command("ls"), status, reason);
        assert_eq!(
            told(&mut at_auto(), COMPLETED, ended),
            [note("turn-1/review-r", code, text)]
        );
    }
}

/// None of it is worth a turn.
#[test]
fn a_review_that_reads_oddly_ends_nothing() {
    for method in [STARTED, COMPLETED, WARNING, "thread/settings/updated"] {
        for odd in [Value::Null, json!([]), json!("x"), json!(1), json!({})] {
            let mut mapper = at_auto();
            for key in [
                "review",
                "action",
                "reviewId",
                "targetItemId",
                "message",
                "threadSettings",
            ] {
                let mut params = review("r", command("ls"), "denied", json!("No."));
                params["message"] = json!("m");
                params[key] = odd.clone();
                let events = told(&mut mapper, method, params);
                assert!(
                    of_kind(&events, "turnDone").is_empty(),
                    "{method} {key} {odd}"
                );
            }
            told(&mut mapper, method, odd.clone());
            assert_eq!(mapper.running_turn(), Some("turn-1"));
            let end = told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
            assert_eq!(end.last().unwrap()["outcome"], "done", "{method} {odd}");
        }
    }
    let mut nameless = review("r", command("ls"), "denied", json!("No."));
    for id in [Value::Null, json!("")] {
        nameless["reviewId"] = id;
        assert_eq!(told(&mut at_auto(), COMPLETED, nameless.clone()), NOTHING);
    }
}

#[test]
fn an_open_review_stays_as_it_stands_when_its_turn_ends() {
    for (status, outcome, stop) in [
        ("completed", "done", false),
        ("interrupted", "stopped", true),
        ("interrupted", "failed", false),
    ] {
        let mut mapper = at_auto();
        for id in ["a", "b"] {
            let started = review(id, command("ls"), "inProgress", Value::Null);
            assert_eq!(told(&mut mapper, STARTED, started).len(), 1);
        }
        if stop {
            mapper.interrupt();
        }
        let end = told(&mut mapper, "turn/completed", ended("turn-1", status));
        assert_eq!(kinds(&end), ["turnDone"]);
        assert_eq!(end[0]["outcome"], outcome);
        // Under the next turn it would be about nothing.
        let late = review("a", command("ls"), "approved", Value::Null);
        assert_eq!(told(&mut mapper, COMPLETED, late), NOTHING);
    }
}

/// Codex cancels an open review with the turn, and gives no reason.
#[test]
fn a_review_that_a_stop_cancels_changes_nothing() {
    let child = json!({ "id": "child-1", "parentThreadId": "thread-1" });
    let child_turn = |status: &str| json!({ "threadId": "child-1", "turn": { "id": "child-turn", "status": status } });
    let odd = warned("Codex's reviewer says: Odd.");
    for (is_childs, stop, held) in [
        (false, true, true),
        (false, true, false),
        (false, false, true),
        (false, false, false),
        (true, true, true),
        (true, true, false),
        (true, false, true),
        (true, false, false),
    ] {
        let case = format!("a subagent's {is_childs}, stop {stop}, held {held}");
        let of = |mut params: Value| {
            if is_childs {
                params["threadId"] = json!("child-1");
                params["turnId"] = json!("child-turn");
            }
            params
        };
        let mut mapper = at_auto();
        told(&mut mapper, "thread/started", json!({ "thread": child }));
        told(&mut mapper, "turn/started", child_turn("inProgress"));
        let started = review("r", command("ls"), "inProgress", Value::Null);
        assert_eq!(told(&mut mapper, STARTED, of(started)).len(), 1, "{case}");
        if held {
            let said = told(&mut mapper, WARNING, of(warning("Odd.")));
            assert_eq!(said, NOTHING, "{case}");
        }
        if stop {
            mapper.interrupt();
        }
        let aborted = review("r", command("ls"), "aborted", Value::Null);
        let seen = told(&mut mapper, COMPLETED, of(aborted));
        let end = match is_childs {
            true => child_turn("interrupted"),
            false => ended("turn-1", "interrupted"),
        };
        let end = told(&mut mapper, "turn/completed", end);
        if stop {
            assert_eq!(seen, NOTHING, "{case}");
            assert_eq!(end[0] == odd, held, "{case}: {end:?}");
        } else {
            let last = seen.last().unwrap();
            assert_eq!(last["item"]["code"], "reviewUndecided", "{case}");
            assert_eq!(seen[0] == odd, held, "{case}: {seen:?}");
            assert_ne!(end[0], odd, "{case}");
        }
    }
}

fn kinds(events: &[Value]) -> Vec<&str> {
    let kinds = events.iter().filter_map(|event| event["kind"].as_str());
    kinds.collect()
}

#[test]
fn a_warning_is_told_unless_its_review_repeats_it() {
    let said = "Codex's reviewer says: ";
    let other = warned(&format!("{said}Something else."));
    for (warnings, status, reason, before) in [
        (
            vec!["Review denied (risk: low): No."],
            "denied",
            json!("No."),
            vec![],
        ),
        (
            vec!["It timed out."],
            "timedOut",
            json!("It timed out."),
            vec![],
        ),
        (
            vec!["Something else."],
            "denied",
            json!("No."),
            vec![other.clone()],
        ),
        // Every text holds an empty one.
        (
            vec!["Something else."],
            "denied",
            json!(" "),
            vec![other.clone()],
        ),
        (
            vec!["Something else."],
            "approved",
            Value::Null,
            vec![other.clone()],
        ),
        (
            vec!["Something else.", "Denied: No."],
            "denied",
            json!("No."),
            vec![other.clone()],
        ),
        // Compared as they came, and hidden only then.
        (
            vec!["Denied: it has hush-hush."],
            "denied",
            json!("it has hush-hush."),
            vec![],
        ),
    ] {
        let mut mapper = at_auto();
        let mut seen = Vec::new();
        for text in &warnings {
            seen.extend(told(&mut mapper, WARNING, warning(text)));
        }
        let ended = review("r", command("ls"), status, reason);
        seen.extend(told(&mut mapper, COMPLETED, ended));
        let end = seen.pop().unwrap();
        assert_eq!(end["item"]["id"], "turn-1/review-r", "{warnings:?}");
        assert_eq!(seen, before, "{warnings:?} {status}");
    }

    // An end nobody can read says what the warning says.
    let mut mapper = at_auto();
    assert_eq!(
        told(&mut mapper, WARNING, warning("Odd hush-hush.")),
        NOTHING
    );
    let odd = review("r", command("ls"), "someday", Value::Null);
    let shown = only_item(told(&mut mapper, COMPLETED, odd));
    assert_eq!(shown["code"], "reviewWarning");
    assert_eq!(
        shown["text"],
        "Codex's reviewer finished with “ls”. Odd [hidden]."
    );
}

#[test]
fn a_warning_no_review_repeats_comes_ahead_of_the_turns_end() {
    let too_many = "Automatic approval review rejected too many approval requests for this turn (3 consecutive, 3 in the last 50 reviews); interrupting the turn.";
    let mut mapper = at_auto();
    let denied = review("r", command("ls"), "denied", json!("No."));
    told(&mut mapper, WARNING, warning("Denied: No."));
    assert_eq!(told(&mut mapper, COMPLETED, denied).len(), 1);
    assert_eq!(told(&mut mapper, WARNING, warning(too_many)), NOTHING);
    let error = json!({ "message": too_many, "codexErrorInfo": "tooManyDenials" });
    told(
        &mut mapper,
        "error",
        ours(json!({ "error": error, "willRetry": false })),
    );
    let end = told(
        &mut mapper,
        "turn/completed",
        ended("turn-1", "interrupted"),
    );
    assert_eq!(
        end[0],
        warned(&format!("Codex's reviewer says: {too_many}"))
    );
    assert_eq!(end[1]["error"], "Codex ended this turn early.");
    assert_eq!(end.len(), 2);

    // With no turn it is about none that comes.
    let shown = told(&mut mapper, WARNING, warning("Late."));
    assert_eq!(shown, [warned("Codex's reviewer says: Late.")]);
    assert_eq!(told(&mut mapper, WARNING, warning(" ")), NOTHING);
}

/// A warning names no turn, and still waits behind the review it is about.
#[test]
fn what_comes_ahead_of_the_turns_answer_keeps_its_order() {
    let mut mapper = conversation();
    let sent = turn_settings(Access::Edit, Permission::Auto);
    mapper.sent = Some(settings::policy(&sent).unwrap());
    mapper.starting(Access::Edit, Permission::Auto);
    let started = review("r", command("ls"), "inProgress", Value::Null);
    let denied = review("r", command("ls"), "denied", json!("No."));
    let turn = json!({ "threadId": "thread-1", "turn": { "id": "turn-1" } });
    for (method, params) in [
        ("turn/started", turn),
        (STARTED, started),
        (WARNING, warning("Denied: No.")),
        (COMPLETED, denied),
    ] {
        assert_eq!(told(&mut mapper, method, params), NOTHING, "{method}");
    }
    mapper.accepted("turn-1");
    let events = events(&mut mapper);
    assert_eq!(kinds(&events), ["nativeTurn", "item", "item"]);
    assert_eq!(events[2]["item"]["code"], "reviewRefused");
}

#[test]
fn a_subagents_review_is_told_and_a_strangers_isnt() {
    let mut mapper = at_auto();
    let of = |mut params: Value, thread: &str| {
        params["threadId"] = json!(thread);
        params["turnId"] = json!("child-turn");
        params
    };
    let started = review("r", command("ls"), "inProgress", Value::Null);
    let denied = review("r", command("ls"), "denied", json!("No."));
    for method in [STARTED, COMPLETED, WARNING] {
        let mut params = of(denied.clone(), "child-1");
        params["message"] = json!("m");
        assert_eq!(
            told(&mut mapper, method, params),
            NOTHING,
            "nobody introduced it"
        );
    }

    let child = json!({ "id": "child-1", "parentThreadId": "thread-1" });
    told(&mut mapper, "thread/started", json!({ "thread": child }));
    let turn =
        json!({ "threadId": "child-1", "turn": { "id": "child-turn", "status": "inProgress" } });
    told(&mut mapper, "turn/started", turn);
    let shown = only_item(told(&mut mapper, STARTED, of(started, "child-1")));
    assert_eq!(shown["id"], "child-turn/review-r");
    // Each thread has its own warning.
    let of_child = |text: &str| json!({ "threadId": "child-1", "message": text });
    assert_eq!(told(&mut mapper, WARNING, warning("Ours.")), NOTHING);
    assert_eq!(told(&mut mapper, WARNING, of_child("Denied: No.")), NOTHING);
    let shown = only_item(told(&mut mapper, COMPLETED, of(denied.clone(), "child-1")));
    assert_eq!(shown["id"], "child-turn/review-r");
    assert_eq!(shown["code"], "reviewRefused");

    // Its own turn's end puts its warning out, and leaves ours.
    assert_eq!(told(&mut mapper, WARNING, of_child("Too many.")), NOTHING);
    let end =
        json!({ "threadId": "child-1", "turn": { "id": "child-turn", "status": "interrupted" } });
    let end = told(&mut mapper, "turn/completed", end);
    assert_eq!(end[0], warned("Codex's reviewer says: Too many."));
    assert_eq!(
        told(&mut mapper, COMPLETED, of(denied, "child-1")),
        NOTHING,
        "it is over"
    );
    let end = told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    assert_eq!(end[0], warned("Codex's reviewer says: Ours."));
}

/// Nobody asks the user there, and nothing GitDesktop does answers for them either.
#[test]
fn at_auto_the_sandbox_note_names_the_reviewer_and_a_request_is_still_a_card() {
    let mut mapper = at_auto();
    let failed = json!({
        "type": "commandExecution", "id": "i", "status": "failed", "exitCode": -1,
        "aggregatedOutput": "Failed to create unified exec process: CreateProcessAsUserW failed: 5",
    });
    let events = item(&mut mapper, "item/completed", failed);
    assert_eq!(
        of_kind(&events, "note")[0]["text"],
        "Codex's sandbox can't start a shell on this PC, so Codex's reviewer is asked about each command outside it."
    );
    mapper.handle(json!({
        "id": 0, "method": "item/commandExecution/requestApproval",
        "params": ours(json!({ "itemId": "c", "command": "rm x" })),
    }));
    let (events, answers) = mapper.take();
    assert_eq!(answers, NOTHING);
    assert_eq!(wire(&events[0])["kind"], "request");
}

fn asked_about(action: Value) -> String {
    let started = review("r", action, "inProgress", Value::Null);
    let shown = only_item(told(&mut at_auto(), STARTED, started));
    let text = shown["text"].as_str().unwrap();
    let step = text
        .strip_prefix("Codex asked its reviewer about ")
        .unwrap();
    step.strip_suffix('.').unwrap().to_string()
}

fn edit_of(files: Value) -> Value {
    json!({ "type": "applyPatch", "files": files })
}

/// A count that leaves one out would say less than was asked.
#[test]
fn every_file_a_note_doesnt_name_is_counted() {
    let (thirty, forty) = ("n".repeat(30), "m".repeat(40));
    let exact = format!("{} and 1 more", ["m".repeat(39), "m".repeat(39)].join(", "));
    for (files, words) in [
        (
            json!([thirty, thirty, thirty, "d"]),
            format!("{thirty}, {thirty} and 2 more"),
        ),
        (json!([forty, forty]), format!("{forty} and 1 more")),
        (json!(["m".repeat(39), "m".repeat(39), "x"]), exact),
        // Nothing after the one that doesn't fit, or the list would seem whole up to there.
        (json!(["a", "x".repeat(200), "c"]), "a and 2 more".into()),
        (json!([" ", "/", "c"]), "c and 2 more".into()),
    ] {
        let expected = format!("an edit of {words}");
        assert_eq!(asked_about(edit_of(files)), expected);
    }
}

#[cfg(windows)]
#[test]
fn a_backslash_parts_a_path_on_windows() {
    let files = json!([r"C:\a\b.md", r"docs/a\c.md"]);
    assert_eq!(asked_about(edit_of(files)), "an edit of b.md, c.md");
}

#[cfg(not(windows))]
#[test]
fn a_backslash_is_part_of_a_name_elsewhere() {
    let files = json!([r"docs/a\b.md"]);
    assert_eq!(asked_about(edit_of(files)), r"an edit of a\b.md");
}

#[test]
fn no_sign_turns_a_note_around() {
    let step = command("echo \"a\u{202e}b\"\n\u{7}x");
    assert_eq!(asked_about(step), "“echo \"a?b\" ?x”");
    let files = json!(["/a/\u{202e}dm.exe", "b\u{2066}"]);
    assert_eq!(asked_about(edit_of(files)), "an edit of ?dm.exe, b?");

    let odd = "It says\r\n\"no\u{202e}\".\u{1b}[0m";
    let shown = "It says \"no?\".?[0m";
    let denied = review("r", command("ls"), "denied", json!(odd));
    let end = only_item(told(&mut at_auto(), COMPLETED, denied));
    let refused = format!("Codex's reviewer refused “ls”, so it didn't run. {shown}");
    assert_eq!(end["text"], refused);
    let mut mapper = at_auto();
    told(&mut mapper, WARNING, warning(odd));
    let end = told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    assert_eq!(end[0], warned(&format!("Codex's reviewer says: {shown}")));
}

/// A request too long for the reviewer comes to the user. Codex ends the command first, and
/// starts it again after a yes.
#[test]
fn a_command_runs_after_all_once_the_user_allows_it() {
    let row = |status: &str| json!({ "type": "commandExecution", "id": "c", "status": status, "command": "ls" });
    let status = |events: Vec<Value>| only_item(events)["status"].clone();
    let output = |mapper: &mut Mapper| {
        let delta = json!({ "itemId": "c", "delta": "out" });
        told(mapper, "item/commandExecution/outputDelta", ours(delta)).len()
    };
    let reviewed = |mapper: &mut Mapper, end: &str| {
        let mut params = review("r", command("ls"), end, Value::Null);
        params["targetItemId"] = json!("c");
        told(mapper, COMPLETED, params);
    };
    let declined = |end: &str| {
        let mut mapper = at_auto();
        item(&mut mapper, "item/started", row("inProgress"));
        reviewed(&mut mapper, end);
        let shown = status(item(&mut mapper, "item/completed", row("declined")));
        assert_eq!(shown, "declined", "{end}");
        mapper
    };

    let mut mapper = declined("aborted");
    assert_eq!(output(&mut mapper), 0, "nothing runs yet");
    let again = item(&mut mapper, "item/started", row("inProgress"));
    assert_eq!(status(again), "running");
    assert_eq!(output(&mut mapper), 1);
    let end = only_item(item(&mut mapper, "item/completed", row("completed")));
    assert_eq!(end["status"], "done");
    assert_eq!(end["output"]["text"], "out");
    // It was for one start only.
    let told_again = item(&mut mapper, "item/started", row("inProgress"));
    assert_eq!(told_again, NOTHING);

    for end in ["approved", "denied", "timedOut", "someday"] {
        let mut mapper = declined(end);
        let again = item(&mut mapper, "item/started", row("inProgress"));
        assert_eq!(again, NOTHING, "{end}");
    }

    let mut mapper = declined("aborted");
    told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    let late = item(&mut mapper, "item/started", row("inProgress"));
    assert_eq!(late, NOTHING, "its turn is over");
}

/// Codex took its own shell off already, and what is left isn't quoted as POSIX has it.
#[test]
fn a_shell_inside_codexs_own_is_shown() {
    for inner in [
        r"cmd /c scripts\build.bat",
        "./bash -c ls",
        "powershell -Command 'Remove-Item ''a b'''",
    ] {
        let row = json!({
            "type": "commandExecution", "id": "c", "status": "inProgress",
            "command": format!("pwsh.exe -Command \"{inner}\""),
            "commandActions": [{ "type": "unknown", "command": inner }],
        });
        let mut mapper = at_auto();
        let shown = only_item(item(&mut mapper, "item/started", row));
        assert_eq!(shown["target"], inner);
        let mut params = review("r", command("whole"), "inProgress", Value::Null);
        params["targetItemId"] = json!("c");
        let note = only_item(told(&mut mapper, STARTED, params));
        let text = format!("Codex asked its reviewer about “{inner}”.");
        assert_eq!(note["text"], text);
    }
}
