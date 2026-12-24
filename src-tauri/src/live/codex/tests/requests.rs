use serde_json::{json, Value};

use super::super::approvals::{answer_message, Asked};
use super::*;
use crate::live::contract::{Answer, Question, Reply, Request};
use crate::live::proposed::OnDisk;

/// Every method of codex-cli 0.177.4's `ServerRequest`.
const METHODS: [&str; 10] = [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/tool/requestUserInput",
    "mcpServer/elicitation/request",
    "item/permissions/requestApproval",
    "item/tool/call",
    "account/chatgptAuthTokens/refresh",
    "attestation/generate",
    "applyPatchApproval",
    "execCommandApproval",
];

/// Hands one server request to `mapper` and returns what it reports and what it answers, as if
/// nothing were at any place it puts a file.
fn asked(mapper: &mut Mapper, method: &str, params: Value) -> (Vec<Value>, Vec<Value>) {
    let message = json!({ "id": 0, "method": method, "params": params });
    if let Some((request, paths)) = mapper.needs(&message.to_string()) {
        let nothing = paths.into_iter().map(|path| (path, OnDisk::Missing));
        mapper.found(request, nothing.collect());
    }
    mapper.handle(message);
    let (events, answers) = mapper.take();
    (events.iter().map(wire).collect(), answers)
}

/// The request a call opens.
fn opened(mapper: &mut Mapper, method: &str, params: Value) -> Value {
    let (events, answers) = asked(mapper, method, ours(params));
    assert_eq!(answers, NOTHING, "nothing is answered for the user");
    match &events[..] {
        [event] if event["kind"] == "request" => event["request"].clone(),
        _ => panic!("not one request: {events:?}"),
    }
}

fn server_call() -> Value {
    json!({
        "serverName": "linear", "mode": "form", "message": "Allow?",
        "_meta": {
            "codex_approval_kind": "mcp_tool_call", "persist": ["session", "always"],
            "tool_name": "close", "tool_params": { "id": 7 },
        },
    })
}

#[test]
fn every_server_request_gets_one_answer_or_stays_open_once() {
    let refused = |method: &str| {
        json!({ "kind": "note", "code": "declinedUnknown", "text": format!(
            "GitDesktop doesn't support a request Codex made ({method}), so it answered no."
        ) })
    };
    let unsupported = json!({ "error": { "code": -32601, "message": "GitDesktop doesn't support this request." } });
    let denied = json!({ "result": {
        "decision": { "denied": { "rejection": "GitDesktop can't show this request." } },
    } });
    let decline = json!({ "result": { "decision": "decline" } });
    for method in METHODS.into_iter().chain(["someday/ask"]) {
        // The fields a request needs are missing here, so there is nothing to put to the user.
        let mut mapper = running();
        let (events, mut answers) = asked(&mut mapper, method, ours(json!({ "itemId": "i" })));
        let expected = match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                decline.clone()
            }
            "item/permissions/requestApproval" => {
                json!({ "result": { "permissions": {}, "scope": "turn" } })
            }
            "item/tool/requestUserInput" => json!({ "result": { "answers": {} } }),
            "mcpServer/elicitation/request" => {
                json!({ "result": { "action": "decline", "content": null, "_meta": null } })
            }
            "item/tool/call" => json!({ "result": { "contentItems": [], "success": false } }),
            "applyPatchApproval" | "execCommandApproval" => denied.clone(),
            _ => unsupported.clone(),
        };
        let note = match method.ends_with("/requestApproval") {
            true => json!({ "kind": "note", "code": "declinedUnknown", "text": CANT_SHOW }),
            false => refused(method),
        };
        let mut expected = expected;
        expected["id"] = json!(0);
        assert_eq!(answers, [expected.clone()], "{method}");
        assert_eq!(events, [note], "{method}");
        // The note comes once, the answer every time.
        let (events, again) = asked(&mut mapper, method, ours(json!({})));
        answers.extend(again);
        assert_eq!(events, NOTHING, "{method}");
        assert_eq!(answers.len(), 2, "{method}");
    }
}

#[test]
fn a_command_approval() {
    let options = json!([
        { "id": "once", "effect": "allowOnce" },
        { "id": "session", "effect": "allowSession" },
        { "id": "no", "effect": "decline" },
    ]);
    let command = json!({
        "kind": "command", "itemId": "i", "startedAtMs": 5, "command": "npm i", "cwd": "/work/app",
        "reason": "I need it", "proposedExecpolicyAmendment": ["npm", "i"],
        "availableDecisions": ["accept", { "acceptWithExecpolicyAmendment": {} }, "cancel"],
    });
    let mut request = opened(&mut running(), METHODS[0], command.clone());
    let id = request["id"].take();
    let id = id.as_str().unwrap();
    assert!(
        id.starts_with("turn-1/") && id.len() == "turn-1/".len() + 36,
        "{id}"
    );
    assert_eq!(
        request,
        json!({
            "type": "approval", "id": null, "turnId": "", "itemId": "turn-1/i", "at": 5,
            "action": "command", "title": "Codex wants to run a command outside the sandbox",
            "why": "This needs more than the sandbox allows.", "reason": "I need it",
            "command": "npm i", "cwd": "/work/app", "options": options, "takesFeedback": true,
        })
    );

    let with = |changes: Value| {
        let mut changed = command.clone();
        for (key, value) in changes.as_object().unwrap() {
            changed[key] = value.clone();
        }
        opened(&mut running(), METHODS[0], changed)
    };
    let input = with(json!({ "kind": "writeStdin" }));
    assert_eq!(
        input["title"],
        "Codex wants to send input to a running command outside the sandbox"
    );
    let network =
        with(json!({ "networkApprovalContext": { "host": "a.dev", "protocol": "https" } }));
    assert_eq!(network["action"], "network");
    assert_eq!(network["title"], "Codex wants to reach a.dev");
    assert_eq!(network["why"], "This command connects to a.dev.");
    // What else a yes would grant is shown, and in what tells one rule from another.
    let more = with(
        json!({ "additionalPermissions": { "network": null, "fileSystem": {
        "read": ["/etc"], "write": ["/srv", "/etc"],
    } } }),
    );
    assert_eq!(more["title"], "Codex wants to run a command");
    assert_eq!(
        more["paths"],
        json!(["/etc (read)", "/srv (write)", "/etc (write)"])
    );
    let online = with(json!({ "additionalPermissions": { "network": { "enabled": true } } }));
    assert_eq!(
        online["title"],
        "Codex wants to run a command, with access to the whole network"
    );
    let hidden = json!({ "itemId": "i", "additionalPermissions": { "devices": ["usb"] } });
    let (events, answers) = asked(&mut running(), METHODS[0], ours(hidden));
    assert_eq!(
        answers,
        [json!({ "id": 0, "result": { "decision": "decline" } })]
    );
    assert_eq!(events[0]["text"], CANT_SHOW);

    // A yes for the session to the first must never pass the second unseen.
    let ask_all = |command: &Value| {
        let mut mapper = conversation();
        mapper.starting(Access::Edit, Permission::AskAll);
        mapper.accepted("turn-1");
        mapper.take();
        let request = opened(&mut mapper, METHODS[0], command.clone());
        json!([
            request["title"],
            request["why"],
            request["options"][1]["label"]
        ])
    };
    let asked_for = "You asked to approve each command and edit.";
    let untold = format!("{asked_for} Codex doesn't say whether this runs inside its sandbox.");
    let also = "Allow this command for this session, also outside the sandbox";
    let escalated = command.clone();
    let mut plain = command;
    for no_reason in [Value::Null, json!(" ")] {
        plain["reason"] = no_reason;
        assert_eq!(
            ask_all(&plain),
            json!(["Codex wants to run a command", untold, also])
        );
    }
    assert_eq!(
        ask_all(&escalated),
        json!([
            "Codex wants to run a command outside the sandbox",
            asked_for,
            null
        ])
    );
    let mut online = plain.clone();
    online["additionalPermissions"] = json!({ "network": { "enabled": true } });
    let title = "Codex wants to run a command, with access to the whole network";
    assert_eq!(ask_all(&online), json!([title, untold, also]));
    let mut host = plain.clone();
    host["networkApprovalContext"] = json!({ "host": "a.dev" });
    let why = "This command connects to a.dev.";
    assert_eq!(
        ask_all(&host),
        json!(["Codex wants to reach a.dev", why, null])
    );
    // Without a reason, a command is only asked about here when it leaves the sandbox.
    let free = opened(&mut running(), METHODS[0], plain);
    assert_eq!(
        free["title"],
        "Codex wants to run a command outside the sandbox"
    );
    assert_eq!(free["why"], "This needs more than the sandbox allows.");
    assert_eq!(free["options"], options);
}

/// An empty question would only teach the user to say yes, and one yes for the session would
/// pass every later one.
#[test]
fn a_request_with_nothing_to_show_never_opens() {
    let cwd = "/work/app";
    let nowhere = json!({ "type": "path", "path": "" });
    for (method, params) in [
        (METHODS[0], json!({ "cwd": cwd, "reason": "Trust me" })),
        (METHODS[0], json!({ "command": " ", "cwd": cwd })),
        (METHODS[0], json!({ "command": null, "kind": "writeStdin" })),
        (
            METHODS[0],
            json!({ "networkApprovalContext": { "host": "" } }),
        ),
        (
            METHODS[1],
            json!({ "itemId": "unseen", "reason": "Trust me" }),
        ),
        (METHODS[1], json!({ "itemId": "empty" })),
        (
            METHODS[1],
            json!({ "itemId": "empty", "grantRoot": "/srv" }),
        ),
        (METHODS[4], json!({ "permissions": {} })),
        (
            METHODS[4],
            json!({ "permissions": null, "reason": "Trust me" }),
        ),
        (
            METHODS[4],
            json!({ "permissions": { "network": { "enabled": false } } }),
        ),
        (
            METHODS[4],
            json!({ "permissions": { "fileSystem": { "read": [], "entries": [] } } }),
        ),
        (
            METHODS[4],
            json!({ "permissions": { "fileSystem": { "write": [""] } } }),
        ),
        (
            METHODS[4],
            json!({ "permissions": { "fileSystem": { "entries": [
            { "path": nowhere, "access": "write" },
        ] } } }),
        ),
    ] {
        let mut mapper = running();
        let change = json!({ "type": "fileChange", "id": "empty", "changes": [] });
        item(&mut mapper, "item/started", change);
        let (events, answers) = asked(&mut mapper, method, ours(params.clone()));
        assert_eq!(kinds_of(&events), ["note"], "{method} {params}");
        assert_eq!(events[0]["code"], "declinedUnknown");
        assert_eq!(events[0]["text"], CANT_SHOW);
        let answer = &answers[0]["result"];
        let no = answer["decision"] == "decline" || answer["permissions"] == json!({});
        assert!(no && answers.len() == 1, "{params}: {answers:?}");
    }
}

const CANT_SHOW: &str =
    "Codex asked for a kind of access GitDesktop can't show, so it answered no.";

#[test]
fn an_edit_and_an_access_approval() {
    let mut mapper = running();
    let change = json!({ "type": "fileChange", "id": "i", "changes": [
        { "path": "/work/app/a", "kind": { "type": "add" }, "diff": "" },
    ] });
    item(&mut mapper, "item/started", change);
    let edit = json!({ "itemId": "i", "grantRoot": null, "reason": null });
    let edit = opened(&mut mapper, METHODS[1], edit);
    assert_eq!(edit["action"], "edit");
    assert_eq!(edit["paths"], json!(["/work/app/a"]));
    assert_eq!(edit["reason"], Value::Null);

    let access = |permissions: Value| {
        let params = json!({ "itemId": "i", "permissions": permissions });
        opened(&mut running(), METHODS[4], params)
    };
    let network = access(json!({ "network": { "enabled": true }, "fileSystem": null }));
    assert_eq!(network["action"], "network");
    assert_eq!(network["paths"], Value::Null);
    assert_eq!(network["title"], "Codex wants to use the network");
    let both = access(json!({
        "network": { "enabled": true }, "fileSystem": { "read": null, "write": ["/srv"] },
    }));
    assert_eq!(both["action"], "other");
    assert_eq!(both["paths"], json!(["/srv (write)"]));
    assert_eq!(both["title"], "Codex wants more access, and the network");
    let files = access(json!({
        "network": { "enabled": null }, "fileSystem": { "read": ["/srv"], "write": null },
    }));
    assert_eq!(files["title"], "Codex wants more access");
    assert_eq!(files["paths"], json!(["/srv (read)"]));
}

/// What the item of an edit says of each file goes on its card.
#[test]
fn an_edit_shows_what_it_would_write() {
    let mut mapper = running_with(&[server("web", "s3cr3t-value-0001")]);
    let change =
        |path: &str, kind: Value, diff: Value| json!({ "path": path, "kind": kind, "diff": diff });
    let update = json!({ "type": "update", "move_path": null });
    let changes = json!([
        change("C:/w/a.txt", json!({ "type": "add" }), json!("one\n+two\n")),
        change(
            "C:/w/b.txt",
            update.clone(),
            json!("@@ -1 +1 @@\n-alpha\n+s3cr3t-value-0001\n")
        ),
        change("C:/w/c.txt", json!({ "type": "delete" }), json!("gone\n")),
        change(
            "C:/w/d.txt",
            json!({ "type": "update", "move_path": "C:/w/e.txt" }),
            json!("@@ -1 +1 @@\n-x\n+y\n\nMoved to: C:/w/e.txt")
        ),
        change("C:/w/f.txt", update.clone(), Value::Null),
        // One that only moves, and one that goes without a word of what it held.
        change(
            "C:/w/g.txt",
            json!({ "type": "update", "move_path": "C:/w/h.txt" }),
            json!("\n\nMoved to: C:/w/h.txt")
        ),
        change("C:/w/i.txt", json!({ "type": "delete" }), json!("")),
    ]);
    let started = json!({ "type": "fileChange", "id": "i", "changes": changes });
    item(&mut mapper, "item/started", started);
    let edit = json!({ "itemId": "i", "grantRoot": null, "reason": null });
    let edit = opened(&mut mapper, METHODS[1], edit);
    assert_eq!(
        edit["changes"],
        json!([
            { "path": "C:/w/a.txt", "patch": "+one\n++two" },
            { "path": "C:/w/b.txt", "patch": "-alpha\n+[hidden]" },
            { "path": "C:/w/c.txt", "patch": "-gone" },
            { "path": "C:/w/d.txt", "patch": "-x\n+y" },
            { "path": "C:/w/f.txt", "patch": "", "isCut": true },
            { "path": "C:/w/g.txt", "patch": "" },
            { "path": "C:/w/i.txt", "patch": "", "isCut": true },
        ])
    );
    let untold = json!([change("C:/w/f.txt", update, Value::Null)]);
    let mut mapper = running();
    let started = json!({ "type": "fileChange", "id": "i", "changes": untold });
    item(&mut mapper, "item/started", started);
    let edit = json!({ "itemId": "i", "grantRoot": null, "reason": null });
    assert_eq!(
        opened(&mut mapper, METHODS[1], edit)["changes"],
        Value::Null
    );
}

/// The title goes into the conversation with the answer, where no card stands beside it.
#[test]
fn an_edits_title_names_the_file_and_its_yes_says_how_far_it_goes() {
    let change = |path: &str, kind: &str, to: Value| json!({ "path": path, "kind": { "type": kind, "move_path": to }, "diff": "x" });
    let (this, these) = (
        "Allow every change to this file for this session",
        "Allow every change to these files for this session",
    );
    let long = format!("C:\\work\\{}", "n".repeat(200));
    for (changes, title, label) in [
        (
            json!([change("C:\\work\\src\\a.txt", "update", Value::Null)]),
            "edit a.txt",
            this,
        ),
        (
            json!([change("/work/a.txt", "add", Value::Null)]),
            "edit a.txt",
            this,
        ),
        (
            json!([change("/work/a.txt", "delete", Value::Null)]),
            "delete a.txt",
            this,
        ),
        (
            json!([change("/work/a.txt", "update", json!("/work/b.txt"))]),
            "move a.txt",
            this,
        ),
        (
            json!([
                change("a", "add", Value::Null),
                change("b", "delete", Value::Null),
                change("c", "update", Value::Null)
            ]),
            "edit 3 files",
            these,
        ),
        (
            json!([change(&long, "update", Value::Null)]),
            &format!("edit {}…", "n".repeat(80)),
            this,
        ),
    ] {
        let mut mapper = running();
        let edit = json!({ "type": "fileChange", "id": "i", "changes": changes });
        item(&mut mapper, "item/started", edit);
        let shown = opened(&mut mapper, METHODS[1], json!({ "itemId": "i" }));
        assert_eq!(shown["title"], format!("Codex wants to {title}"));
        assert_eq!(shown["options"][1]["label"], label);
    }
}

/// Every name a yes touches is on screen, and a change nobody can read is never allowed.
#[test]
fn an_edit_shows_what_it_moves_and_deletes() {
    let edit = |changes: Value| {
        let mut mapper = running();
        let change = json!({ "type": "fileChange", "id": "i", "changes": changes });
        item(&mut mapper, "item/started", change);
        asked(&mut mapper, METHODS[1], ours(json!({ "itemId": "i" })))
    };
    let change = |path: &str, kind: Value| json!({ "path": path, "kind": kind, "diff": "" });
    let updated = |to: Value| json!({ "type": "update", "move_path": to });
    let (events, _) = edit(json!([
        change("keep.txt", updated(json!("new.txt"))),
        change("old.txt", json!({ "type": "delete" })),
        change("a.txt", json!({ "type": "add" })),
        change("b.txt", updated(Value::Null)),
    ]));
    assert_eq!(
        events[0]["request"]["paths"],
        json!([
            "keep.txt (moved to new.txt)",
            "old.txt (deleted)",
            "a.txt",
            "b.txt"
        ])
    );
    for odd in [
        json!({ "kind": { "type": "add" }, "diff": "" }),
        change("", json!({ "type": "add" })),
        change("x", Value::Null),
        change("x", json!({ "type": "someday" })),
        change("x", updated(json!(7))),
        change("x", updated(json!(""))),
        json!({ "path": "x", "kind": { "type": "delete", "move_path": "y" }, "diff": "" }),
        json!("x"),
    ] {
        let (events, answers) = edit(json!([change("a.txt", json!({ "type": "add" })), odd]));
        assert_eq!(kinds_of(&events), ["note"], "{odd}");
        assert_eq!(answers[0]["result"]["decision"], "decline", "{odd}");
    }
}

/// Codex would let itself write there until the session ends, whatever the user meant.
#[test]
fn a_folder_to_write_in_is_only_offered_for_the_session() {
    let edit = |root: Value| {
        let mut mapper = running();
        let changes = json!([{ "path": "/srv/a", "kind": { "type": "add" }, "diff": "" }]);
        let change = json!({ "type": "fileChange", "id": "i", "changes": changes });
        item(&mut mapper, "item/started", change);
        let params = ours(json!({ "itemId": "i", "grantRoot": root }));
        let (events, answers) = asked(&mut mapper, METHODS[1], params);
        (mapper, events, answers)
    };
    for root in ["/srv", "C:\\srv", "\\\\server\\share"] {
        let (mut mapper, events, _) = edit(json!(root));
        let request = &events[0]["request"];
        let label = format!("Allow writing in {root} and everything below it for this session");
        assert_eq!(
            request["options"],
            json!([
                { "id": "session", "effect": "allowSession", "label": label },
                { "id": "no", "effect": "decline" },
            ])
        );
        assert_eq!(
            request["paths"],
            json!(["/srv/a", format!("{root} (write)")])
        );
        let id = request["id"].as_str().unwrap();
        assert!(mapper.reply(id, &approve("once")).is_err());
        assert!(mapper.reply(id, &approve("session")).unwrap().is_some());
        let yes = json!({ "id": 0, "result": { "decision": "acceptForSession" } });
        assert_eq!(mapper.take().1, [yes]);
    }
    for odd in [
        json!(""),
        json!("srv"),
        json!("C:srv"),
        json!("/srv/../etc"),
        json!("C:\\srv\\.. \\etc"),
        json!(7),
    ] {
        let (_, events, answers) = edit(odd.clone());
        assert_eq!(kinds_of(&events), ["note"], "{odd}");
        assert_eq!(answers[0]["result"]["decision"], "decline", "{odd}");
    }
}

/// Every form of `FileSystemPath`, with what it may be used for.
#[test]
fn every_place_an_access_request_names_is_shown() {
    let special = |kind: &str| json!({ "type": "special", "value": { "kind": kind } });
    let inside = |path: Value| json!({ "type": "special", "value": { "kind": "project_roots", "subpath": path } });
    let entry = |path: Value, access: &str| json!({ "path": path, "access": access });
    let request = |files: Value| {
        let permissions = json!({ "network": null, "fileSystem": files });
        let params = ours(json!({ "itemId": "i", "permissions": permissions }));
        asked(&mut running(), METHODS[4], params)
    };
    let (events, _) = request(json!({ "globScanMaxDepth": 3, "entries": [
        entry(json!({ "type": "path", "path": "/opt" }), "read"),
        entry(json!({ "type": "path", "path": "/opt" }), "read"),
        entry(json!({ "type": "path", "path": "/opt" }), "write"),
        entry(json!({ "type": "glob_pattern", "pattern": "/srv/*.key" }), "deny"),
        entry(special("root"), "read"),
        entry(special("minimal"), "read"),
        entry(inside(Value::Null), "write"),
        entry(inside(json!("docs")), "write"),
        entry(inside(json!("docs/..a/b..")), "read"),
        entry(special("tmpdir"), "write"),
        entry(special("slash_tmp"), "write"),
    ] }));
    assert_eq!(
        events[0]["request"]["paths"],
        json!([
            "/opt (read)",
            "/opt (write)",
            "/srv/*.key (no access)",
            "Every file on this computer (read)",
            "The system files programs need (read)",
            "The session's folder (write)",
            "docs in the session's folder (write)",
            "docs/..a/b.. in the session's folder (read)",
            "The folder for temporary files (write)",
            "/tmp (write)",
        ])
    );

    // One part without words here, and the user can't say yes to any of it.
    for odd in [
        json!({ "entries": [entry(special("someday"), "read")] }),
        json!({ "entries": [entry(json!({ "type": "special", "value": { "kind": "unknown", "path": "x" } }), "read")] }),
        json!({ "entries": [entry(json!({ "type": "someday", "path": "/x" }), "read")] }),
        json!({ "entries": [entry(json!({ "type": "path", "path": "/x" }), "execute")] }),
        json!({ "read": ["/etc"], "entries": [entry(inside(json!(7)), "read")] }),
        // Each of these leads out of the folder it would be shown in.
        json!({ "entries": [entry(inside(json!("../../.ssh")), "write")] }),
        json!({ "entries": [entry(inside(json!("docs/../../x")), "write")] }),
        json!({ "entries": [entry(inside(json!("docs\\..\\..\\x")), "write")] }),
        json!({ "entries": [entry(inside(json!("docs\\.. \\.. \\x")), "write")] }),
        json!({ "entries": [entry(inside(json!("C:/Users/someone")), "write")] }),
        json!({ "entries": [entry(inside(json!("C:x")), "write")] }),
        json!({ "entries": [entry(inside(json!("/etc")), "write")] }),
        json!({ "entries": [entry(inside(json!("\\\\server\\share")), "write")] }),
        json!({ "entries": [entry(inside(json!("")), "write")] }),
        json!({ "read": ["/etc", 7] }),
        json!({ "read": ["/etc"], "execute": ["/bin"] }),
        json!("everything"),
    ] {
        let (events, answers) = request(odd.clone());
        let nothing = json!({ "permissions": {}, "scope": "turn" });
        assert_eq!(answers, [json!({ "id": 0, "result": nothing })], "{odd}");
        assert_eq!(events[0]["text"], CANT_SHOW, "{odd}");
    }
}

/// A yes gives what the request showed and carries nothing else along.
#[test]
fn an_access_grant_holds_only_what_was_shown() {
    let files = json!({ "read": null, "write": ["/srv"] });
    for (permissions, grant) in [
        (
            json!({ "network": { "enabled": true }, "fileSystem": files }),
            json!({ "network": { "enabled": true }, "fileSystem": files }),
        ),
        (
            json!({ "network": { "enabled": false }, "fileSystem": files, "devices": null }),
            json!({ "fileSystem": files }),
        ),
        (
            json!({ "network": { "enabled": true }, "fileSystem": { "read": null } }),
            json!({ "network": { "enabled": true } }),
        ),
    ] {
        let mut mapper = running();
        let params = json!({ "itemId": "i", "permissions": permissions });
        let request = opened(&mut mapper, METHODS[4], params);
        let id = request["id"].as_str().unwrap();
        assert!(mapper.reply(id, &approve("once")).unwrap().is_some());
        assert_eq!(
            mapper.take().1,
            [json!({ "id": 0, "result": { "permissions": grant, "scope": "turn" } })]
        );
    }
}

#[test]
fn a_server_call_names_its_tool() {
    let mut mapper = running_with(&[server("linear", "hush-hush")]);
    let mut call = server_call();
    call["serverName"] = json!("linear-gd");
    let request = opened(&mut mapper, METHODS[3], call);
    assert_eq!(request["action"], "mcp");
    assert_eq!(request["command"], "linear/close");
    assert_eq!(request["title"], "Codex wants to use linear");
    assert_eq!(request["reason"], "{\"id\":7}");
    // A server may take something else than an object.
    let mut list = server_call();
    list["_meta"]["tool_params"] = json!(["a", 1]);
    let request = opened(&mut running(), METHODS[3], list);
    assert_eq!(request["reason"], "[\"a\",1]");

    // Anything but a tool approval in the one form GitDesktop knows is declined.
    for (field, value) in [
        ("mode", json!("url")),
        ("mode", json!("openai/form")),
        ("_meta", Value::Null),
        (
            "_meta",
            json!({ "codex_approval_kind": "someday", "tool_name": "close" }),
        ),
        ("_meta", json!({ "codex_approval_kind": "mcp_tool_call" })),
        (
            "_meta",
            json!({ "codex_approval_kind": "mcp_tool_call", "tool_name": "" }),
        ),
    ] {
        let mut other = server_call();
        other[field] = value;
        let (events, answers) = asked(&mut running(), METHODS[3], ours(other.clone()));
        assert_eq!(answers[0]["result"]["action"], "decline", "{other}");
        assert_eq!(events[0]["code"], "declinedUnknown", "{other}");
    }
}

#[test]
fn a_captured_server_call() {
    let mut mapper = conversation();
    let (events, answers) = replay(&mut mapper, include_str!("../fixtures/mcp.jsonl"));
    assert_eq!(answers, NOTHING);
    let request = &of_kind(&events, "request")[0]["request"];
    assert_eq!(request["command"], "gdprobe/ping");
    assert_eq!(request["reason"], Value::Null, "it takes no arguments");
    assert!(request["id"].as_str().unwrap().starts_with("turn-2/"));
    let calls: Vec<(&Value, &Value)> = of_kind(&events, "item")
        .iter()
        .map(|event| (&event["item"]["status"], &event["item"]["output"]["text"]))
        .collect();
    let refused = json!("MCP tool call requires approval, but approval policy is never");
    assert_eq!(
        calls,
        [
            (&json!("running"), &Value::Null),
            (&json!("failed"), &refused),
            (&json!("running"), &Value::Null),
            (&json!("done"), &json!("pong")),
        ]
    );
}

#[test]
fn a_question_with_a_reply_method() {
    let question = |id: &str, options: Value, other: bool| {
        json!({
            "id": id, "header": "H", "question": format!("{id}?"), "isOther": other,
            "isSecret": false, "options": options,
        })
    };
    let options = json!([
        { "label": "Tabs (Recommended)", "description": "wide" }, { "label": "Spaces", "description": "" },
    ]);
    let params = json!({
        "itemId": "i", "startedAtMs": 5, "isBlocking": true,
        "questions": [question("a", options, false), question("b", Value::Null, false)],
    });
    let mut request = opened(&mut running(), METHODS[2], params.clone());
    request["id"] = Value::Null;
    assert_eq!(
        request,
        json!({
            "type": "question", "id": null, "turnId": "", "itemId": "turn-1/i", "at": 5,
            "blocking": true, "questions": [
                { "id": "a", "text": "a?", "multi": false, "allowText": false, "options": [
                    { "label": "Tabs (Recommended)", "detail": "wide", "recommended": true },
                    { "label": "Spaces", "recommended": false },
                ] },
                { "id": "b", "text": "b?", "multi": false, "allowText": true, "options": [] },
            ],
        })
    );

    // The log keeps every answer, so a secret is never asked for.
    let mut secret = params;
    secret["questions"][1]["isSecret"] = json!(true);
    let (events, answers) = asked(&mut running(), METHODS[2], ours(secret));
    assert_eq!(answers, [json!({ "id": 0, "result": { "answers": {} } })]);
    assert_eq!(kinds_of(&events), ["note"]);
}

fn kinds_of(events: &[Value]) -> Vec<&str> {
    events
        .iter()
        .map(|event| event["kind"].as_str().unwrap())
        .collect()
}

fn approve(option: &str) -> Reply {
    Reply::Approve {
        option_id: option.into(),
    }
}

fn answers(entries: &[(&str, &[&str], Option<&str>)]) -> Reply {
    Reply::Answer {
        answers: entries
            .iter()
            .map(|(id, labels, text)| Answer {
                question_id: id.to_string(),
                labels: labels.iter().map(|label| label.to_string()).collect(),
                text: text.map(str::to_string),
            })
            .collect(),
    }
}

#[test]
fn what_each_reply_sends() {
    let decision = |word: &str| json!({ "decision": word });
    let server = |action: &str| json!({ "action": action, "content": null, "_meta": null });
    let grant = json!({ "network": { "enabled": true } });
    let nothing = json!({ "permissions": {}, "scope": "turn" });
    let access = |scope: &str| json!({ "permissions": grant, "scope": scope });
    let yes = |keep: Value| json!({ "action": "accept", "content": {}, "_meta": keep });
    let decline = Reply::Decline {
        feedback: Some("no".into()),
    };
    // Once, for the session, no, and the user's Stop.
    for (request, once, session, no, stop) in [
        (
            Asked::Command { session: true },
            decision("accept"),
            decision("acceptForSession"),
            decision("decline"),
            decision("cancel"),
        ),
        (
            Asked::Command { session: false },
            decision("accept"),
            decision("accept"),
            decision("decline"),
            decision("cancel"),
        ),
        (
            Asked::Edit { root: false },
            decision("accept"),
            decision("acceptForSession"),
            decision("decline"),
            decision("cancel"),
        ),
        (
            Asked::Permissions {
                grant: grant.clone(),
            },
            access("turn"),
            access("session"),
            nothing.clone(),
            nothing,
        ),
        (
            Asked::ServerTool { session: true },
            yes(Value::Null),
            yes(json!({ "persist": "session" })),
            server("decline"),
            server("cancel"),
        ),
        (
            Asked::ServerTool { session: false },
            yes(Value::Null),
            yes(Value::Null),
            server("decline"),
            server("cancel"),
        ),
    ] {
        let sent = |reply: &Reply| request.answer(reply).unwrap();
        assert_eq!(sent(&approve("once")), once, "{request:?}");
        assert_eq!(sent(&approve("session")), session, "{request:?}");
        assert_eq!(sent(&approve("no")), no, "{request:?}");
        assert_eq!(sent(&decline), no, "{request:?}");
        assert_eq!(request.cancel(), stop, "{request:?}");
        for unfit in [
            approve("always"),
            approve(""),
            Reply::Skip,
            Reply::Unknown,
            answers(&[]),
        ] {
            assert!(request.answer(&unfit).is_err(), "{request:?} {unfit:?}");
        }
    }

    let question = Asked::Question { blocking: true };
    let given = answers(&[("a", &["Tabs"], Some("")), ("b", &[], Some("mine"))]);
    assert_eq!(
        question.answer(&given).unwrap(),
        json!({ "answers": { "a": { "answers": ["Tabs"] }, "b": { "answers": ["mine"] } } })
    );
    let skipped = json!({ "answers": {} });
    assert_eq!(question.answer(&Reply::Skip).unwrap(), skipped);
    for unfit in [approve("once"), decline, Reply::Unknown] {
        assert!(question.answer(&unfit).is_err(), "{unfit:?}");
    }
}

/// Two open at once, one of them with a word for its id: each answer goes to its own.
#[test]
fn an_answer_echoes_the_id_it_came_with_and_goes_out_once() {
    let mut mapper = running();
    for wire in [json!("wire-a"), json!(0)] {
        let params = ours(json!({ "itemId": "i", "command": wire.to_string() }));
        mapper.handle(json!({ "id": wire, "method": METHODS[0], "params": params }));
    }
    let requests = events(&mut mapper);
    let id = |n: usize| requests[n]["request"]["id"].as_str().unwrap().to_string();

    // A reply that doesn't fit leaves it open.
    assert!(mapper.reply(&id(0), &approve("always")).is_err());
    assert!(mapper.reply(&id(0), &approve("once")).unwrap().is_some());
    assert_eq!(
        mapper.take().1,
        [json!({ "id": "wire-a", "result": { "decision": "accept" } })]
    );
    assert!(mapper.reply(&id(0), &approve("once")).unwrap().is_none());
    assert!(mapper.reply("nobody", &approve("once")).unwrap().is_none());
    assert_eq!(mapper.take().1, NOTHING);

    // Codex says both are settled: only the one still open is gone.
    let resolved = |wire: Value| json!({ "threadId": "thread-1", "requestId": wire });
    let method = "serverRequest/resolved";
    assert_eq!(
        told(&mut mapper, method, resolved(json!("wire-a"))),
        NOTHING
    );
    assert_eq!(
        told(&mut mapper, method, resolved(json!(0))),
        [json!({ "kind": "requestGone", "requestId": id(1) })]
    );
    assert_eq!(told(&mut mapper, method, resolved(json!(0))), NOTHING);
}

#[test]
fn a_turns_end_closes_only_what_blocked_it() {
    let mut mapper = running();
    let ask = |blocking: bool| json!({ "itemId": "i", "isBlocking": blocking, "questions": [{ "id": "a", "question": "?" }] });
    let blocking = opened(&mut mapper, METHODS[2], ask(true));
    let passing = opened(&mut mapper, METHODS[2], ask(false));
    let end = told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
    let gone = of_kind(&end, "requestGone");
    assert_eq!(gone.len(), 1);
    assert_eq!(gone[0]["requestId"], blocking["id"]);
    // The other one waits for a message now, so nothing goes out as its answer.
    let id = passing["id"].as_str().unwrap();
    assert!(mapper.reply(id, &Reply::Skip).unwrap().is_none());
}

/// Codex settles the turn's own requests on an interrupt. A subagent's turn isn't that one.
#[test]
fn a_stop_cancels_what_a_subagent_asked() {
    let mut mapper = running();
    let own = opened(
        &mut mapper,
        METHODS[0],
        json!({ "itemId": "i", "command": "a" }),
    );
    let params =
        json!({ "threadId": "child-1", "turnId": "child-turn", "itemId": "c", "command": "b" });
    let (events, _) = asked(&mut mapper, METHODS[0], params);
    assert_eq!(mapper.interrupt(), Some("turn-1".into()));
    let (gone, answers) = mapper.take();
    let gone: Vec<Value> = gone.iter().map(wire).collect();
    assert_eq!(
        gone,
        [json!({ "kind": "requestGone", "requestId": events[0]["request"]["id"] })]
    );
    assert_eq!(
        answers,
        [json!({ "id": 0, "result": { "decision": "cancel" } })]
    );
    let left = mapper.reply(own["id"].as_str().unwrap(), &approve("no"));
    assert!(left.unwrap().is_some());
}

/// The request a subagent's server call opens. Codex may name no turn for it.
fn childs_call(turn: Value) -> Value {
    let mut call = server_call();
    call["threadId"] = json!("child-1");
    call["turnId"] = turn;
    call
}

/// A subagent works on after our turn, and so does what it asked.
#[test]
fn a_subagents_request_outlives_our_turn() {
    for (turn, starts) in [
        (Value::Null, true),
        (Value::Null, false),
        (json!("a"), true),
    ] {
        let mut mapper = running();
        let child = json!({ "id": "child-1", "parentThreadId": "thread-1" });
        told(&mut mapper, "thread/started", json!({ "thread": child }));
        let its_turn =
            json!({ "threadId": "child-1", "turn": { "id": "a", "status": "completed" } });
        if starts {
            told(&mut mapper, "turn/started", its_turn.clone());
        }
        let (events, answers) = asked(&mut mapper, METHODS[3], childs_call(turn));
        assert_eq!(answers, NOTHING);
        let id = events[0]["request"]["id"].as_str().unwrap().to_string();
        let end = told(&mut mapper, "turn/completed", ended("turn-1", "completed"));
        assert_eq!(kinds_of(&end), ["turnDone"]);
        if starts {
            // Its own turn's end does close it.
            let end = told(&mut mapper, "turn/completed", its_turn);
            assert_eq!(kinds_of(&end), ["requestGone", "item"]);
        } else {
            assert!(mapper.reply(&id, &approve("once")).unwrap().is_some());
        }
    }
}

/// Codex doesn't stop a subagent with our turn, so it can still ask after the user's Stop.
#[test]
fn what_a_subagent_asks_after_a_stop_is_cancelled_at_once() {
    let mut mapper = running();
    mapper.interrupt();
    mapper.take();
    let cancelled = json!({ "action": "cancel", "content": null, "_meta": null });
    let cancelled = [json!({ "id": 0, "result": cancelled })];
    let ask = |mapper: &mut Mapper| asked(mapper, METHODS[3], childs_call(json!("a")));
    assert_eq!(
        ask(&mut mapper),
        (Vec::new(), cancelled.to_vec()),
        "before the end"
    );
    told(
        &mut mapper,
        "turn/completed",
        ended("turn-1", "interrupted"),
    );
    assert_eq!(
        ask(&mut mapper),
        (Vec::new(), cancelled.to_vec()),
        "and after it"
    );
    // The user's next message starts anew.
    mapper.starting(Access::Edit, Permission::EditFreely);
    mapper.accepted("turn-2");
    mapper.take();
    let (events, answers) = ask(&mut mapper);
    assert_eq!(answers, NOTHING);
    assert_eq!(kinds_of(&events), ["request"]);
}

#[test]
fn a_question_asked_in_passing_is_answered_in_words() {
    let message = json!({
        "type": "agentMessage", "id": "q", "delivery": "async", "phase": "final_answer", "text": "?",
        "questions": [{ "title": "Indent with?", "options": ["Tabs", "Spaces"] }, { "title": "Why?", "options": null }],
    });
    let events = item(&mut running(), "item/completed", message);
    let request: Request = serde_json::from_value(events[0]["request"].clone()).unwrap();
    let Request::Question(question) = request else {
        panic!("{events:?}");
    };
    let words = |reply: &Reply| answer_message(&question, reply);
    let both = answers(&[("1", &[], Some("habit")), ("0", &["Tabs"], Some("4 wide"))]);
    assert_eq!(
        words(&both).unwrap(),
        "Indent with?: Tabs, 4 wide\nWhy?: habit"
    );
    let one = answers(&[("0", &["Spaces"], None), ("1", &[], None)]);
    assert_eq!(words(&one).unwrap(), "Indent with?: Spaces");
    assert_eq!(
        words(&Reply::Skip).unwrap(),
        "The user skipped this question. Use your best judgment."
    );
    for unfit in [approve("once"), answers(&[]), Reply::Unknown] {
        assert!(words(&unfit).is_err(), "{unfit:?}");
    }
    let _: &Question = &question;
}
