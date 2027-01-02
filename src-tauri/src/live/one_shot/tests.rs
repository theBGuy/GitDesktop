use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::json;
use tokio::sync::{Notify, Semaphore};

use super::*;
use crate::live::driver::{DriverKind, Launch};
use crate::live::redact::filled_in;
use crate::mcp::McpServerSpec;

const HANG_GUARD: Duration = Duration::from_secs(60);
const OLD: &str = "11111111-2222-3333-4444-555555555555";

// ------------------------------------------------------------------- the rig

/// Cancels are stored like the app's: one that comes first still counts.
#[derive(Clone, Default)]
struct Cancels(Arc<Mutex<HashMap<String, Arc<Notify>>>>);

impl Cancels {
    fn of(&self, run_id: &str) -> Arc<Notify> {
        let mut all = self.0.lock().unwrap();
        all.entry(run_id.into()).or_default().clone()
    }
}

struct Play {
    sink: SharedSink,
    cancelled: Arc<Notify>,
    nth: usize,
}

type Playing = Pin<Box<dyn Future<Output = RunEnd> + Send>>;

struct Rig {
    driver: Option<OneShot>,
    capabilities: Capabilities,
    events: mpsc::Receiver<DriverEvent>,
    runs: Arc<Mutex<Vec<Seen>>>,
}

/// What a test compares of a run.
#[derive(Clone)]
struct Seen {
    cli_id: Option<String>,
    native_id: Option<String>,
    resume: bool,
    read_only: bool,
    web: bool,
    container: bool,
    prompt: String,
    instructions: String,
    mcp: Vec<String>,
    model: String,
    limits: RunLimits,
}

fn settings(access: Access, permission: Permission) -> TurnSettings {
    TurnSettings {
        model: "m".into(),
        effort: String::new(),
        access,
        permission,
        cwd: PathBuf::from("the-folder"),
        mcp: Vec::new(),
        kept: Default::default(),
    }
}

fn plan() -> TurnSettings {
    settings(Access::Plan, Permission::EditFreely)
}

fn request(agent: Agent, native_id: Option<&str>, settings: TurnSettings) -> OpenRequest {
    OpenRequest {
        driver: DriverKind::OneShot,
        agent,
        launch: Launch {
            program: PathBuf::new(),
            args: Vec::new(),
            env: Vec::new(),
            cwd: settings.cwd.clone(),
            container: None,
        },
        conversation: Conversation {
            id: "0123456789abcdef0123456789abcdef".into(),
            native_id: native_id.map(str::to_string),
            cwd: "the-folder".into(),
            last_turn_id: None,
        },
        settings,
        instructions: "Be brief.".into(),
        app: None,
    }
}

fn turn_of(text: &str, settings: TurnSettings) -> TurnInput {
    TurnInput {
        turn_id: "t".into(),
        text: text.into(),
        attachments: Vec::new(),
        held_files: Vec::new(),
        settings,
        instructions: None,
        when_flagged: Default::default(),
    }
}

impl Rig {
    fn open(request: OpenRequest, play: impl Fn(Play) -> Playing + Send + Sync + 'static) -> Self {
        Self::open_with(request, None, play)
    }

    fn open_with(
        request: OpenRequest,
        own: Option<Servers>,
        play: impl Fn(Play) -> Playing + Send + Sync + 'static,
    ) -> Self {
        let cancels = Cancels::default();
        let runs: Arc<Mutex<Vec<Seen>>> = Arc::default();
        let (seen, waiting) = (runs.clone(), cancels.clone());
        let nth = AtomicUsize::new(0);
        let runner: Runner = Arc::new(move |run, sink| {
            seen.lock().unwrap().push(Seen {
                cli_id: run.cli_id.clone(),
                native_id: run.native_id.clone(),
                resume: run.resume,
                read_only: run.read_only,
                web: run.web,
                container: run.container,
                prompt: run.prompt.clone(),
                instructions: run.instructions.clone(),
                mcp: run.mcp.iter().map(|server| server.0.name.clone()).collect(),
                model: run.model.clone(),
                limits: run.limits.clone(),
            });
            let cancelled = waiting.of(&run.run_id);
            play(Play {
                sink,
                cancelled,
                nth: nth.fetch_add(1, Ordering::SeqCst),
            })
        });
        let cancel: Cancel = Arc::new(move |run_id| cancels.of(run_id).notify_one());
        let (sink, events) = DriverSink::channel();
        let (driver, capabilities) = OneShot::with(request, sink, (runner, cancel), own);
        Self {
            driver: Some(driver),
            capabilities,
            events,
            runs,
        }
    }

    fn driver(&mut self) -> &mut OneShot {
        self.driver.as_mut().expect("still open")
    }

    fn run(&self, nth: usize) -> Seen {
        self.runs.lock().unwrap()[nth].clone()
    }

    async fn next(&mut self) -> DriverEvent {
        tokio::time::timeout(HANG_GUARD, self.events.recv())
            .await
            .expect("an event in time")
            .expect("the sink is open")
    }

    /// Every event up to the turn's end or `Fresh`, one line each, ids counted from one.
    async fn rest(&mut self) -> Vec<String> {
        let mut lines = Vec::new();
        loop {
            let event = self.next().await;
            let last = matches!(
                event,
                DriverEvent::TurnDone { .. } | DriverEvent::Fresh { .. }
            );
            lines.push(line(&event));
            if last {
                return lines;
            }
        }
    }

    async fn turn(&mut self, text: &str, settings: TurnSettings) -> Vec<String> {
        let input = turn_of(text, settings);
        self.driver().start_turn(input).await.expect("started");
        self.rest().await
    }

    fn assert_quiet_or_gone(&mut self) {
        assert!(self.events.try_recv().is_err(), "one more event");
    }

    /// Nothing more has come. That nothing more will come it proves only once every run has ended.
    fn assert_quiet(&mut self) {
        if let Ok(event) = self.events.try_recv() {
            panic!("one more event: {event:?}");
        }
    }
}

fn line(event: &DriverEvent) -> String {
    let short = |id: &str| id.split_once('/').map_or(id, |(_, nth)| nth).to_string();
    match event {
        DriverEvent::Item {
            item: Item::Text { id, text, r#final },
        } => {
            let kind = if *r#final { "final" } else { "text" };
            format!("{kind} {} {text:?}", short(id))
        }
        DriverEvent::Item {
            item:
                Item::Tool {
                    id,
                    tool,
                    title,
                    target,
                    status,
                    output: None,
                    exit_code: None,
                    files: None,
                    started_at: None,
                    ended_at: None,
                    parent_id: None,
                    stoppable: false,
                    shown_elsewhere: false,
                },
        } => format!(
            "tool {} {tool:?} {title:?} {} {status:?}",
            short(id),
            target.as_deref().unwrap_or("-")
        ),
        DriverEvent::Delta {
            item_id,
            field: DeltaField::Text,
            text,
        } => format!("delta {} {text:?}", short(item_id)),
        DriverEvent::NativeId { id, replaces } => format!("native {id} replaces={replaces}"),
        DriverEvent::Note { code, text } => format!("note {code}: {text}"),
        DriverEvent::Fresh { reason } => format!("fresh: {reason}"),
        DriverEvent::Withheld { why } => format!("withheld {why:?}"),
        DriverEvent::TurnDone {
            outcome,
            error,
            usage: None,
            cost_usd,
            held_steers,
            unread,
        } if held_steers.is_empty() => {
            let unread = if *unread { " unread" } else { "" };
            let error = error
                .as_deref()
                .map(|e| format!(": {e}"))
                .unwrap_or_default();
            let cost = cost_usd.map(|c| format!(" ${c}")).unwrap_or_default();
            format!("{outcome:?}{unread}{cost}{error}")
        }
        other => panic!("unexpected {other:?}"),
    }
}

fn delta(text: &str) -> ReviewEvent {
    ReviewEvent::Delta { text: text.into() }
}
fn tool(tool: &str, target: Option<&str>) -> ReviewEvent {
    ReviewEvent::Tool {
        tool: tool.into(),
        target: target.map(str::to_string),
    }
}
fn done(text: &str) -> ReviewEvent {
    ReviewEvent::Done {
        text: text.into(),
        is_error: false,
        cost_usd: None,
    }
}
fn bad(text: &str) -> ReviewEvent {
    ReviewEvent::Done {
        text: text.into(),
        is_error: true,
        cost_usd: Some(0.5),
    }
}
fn told(code: &'static str, text: &str) -> ReviewEvent {
    ReviewEvent::Notice {
        code,
        text: text.into(),
    }
}
fn named(id: &str) -> ReviewEvent {
    ReviewEvent::NativeSession { id: id.into() }
}

/// Plays `events`, then ends with the last of them, as the runner does.
fn says(events: Vec<ReviewEvent>) -> impl Fn(Play) -> Playing + Send + Sync {
    move |play| {
        let events = events.clone();
        Box::pin(async move {
            for event in &events {
                play.sink.send(event.clone());
            }
            Ok(events.last().cloned())
        })
    }
}

/// Plays `events` and works until it is stopped.
fn works(events: Vec<ReviewEvent>) -> impl Fn(Play) -> Playing + Send + Sync {
    move |play| {
        let events = events.clone();
        Box::pin(async move {
            for event in events {
                play.sink.send(event);
            }
            play.cancelled.notified().await;
            Ok(None)
        })
    }
}

async fn one_turn(agent: Agent, native: Option<&str>, events: Vec<ReviewEvent>) -> Vec<String> {
    let mut rig = Rig::open(request(agent, native, plan()), says(events));
    let lines = rig.turn("hi", plan()).await;
    rig.assert_quiet();
    lines
}

fn server(name: &str) -> McpServerSpec {
    serde_json::from_value(json!({ "id": name, "name": name, "transport": "stdio" })).unwrap()
}

// -------------------------------------------------------------- every event

#[tokio::test]
async fn text_opens_an_item_and_grows_it() {
    let lines = one_turn(
        Agent::Codex,
        Some(OLD),
        vec![
            delta(""),
            delta("\n\nHel"),
            delta("lo\n"),
            delta(""),
            done("Hello"),
        ],
    )
    .await;
    assert_eq!(
        lines,
        [
            "text 1 \"Hel\"",
            "delta 1 \"lo\\n\"",
            "final 1 \"Hello\"",
            "Done"
        ]
    );
}

#[tokio::test]
async fn a_step_runs_until_the_next_event_of_its_turn() {
    let lines = one_turn(
        Agent::Codex,
        Some(OLD),
        vec![
            delta("I look."),
            tool("read", Some("a.rs")),
            tool("run", None),
            delta("\n\nFound."),
            tool("web-fetch", Some("https://x")),
            done("Found."),
        ],
    )
    .await;
    assert_eq!(
        lines,
        [
            "text 1 \"I look.\"",
            "tool 2 Read \"Read\" a.rs Running",
            "tool 2 Read \"Read\" a.rs Done",
            "tool 3 Run \"Run a command\" - Running",
            "tool 3 Run \"Run a command\" - Done",
            "text 4 \"Found.\"",
            "tool 5 WebFetch \"Read a web page\" https://x Running",
            "tool 5 WebFetch \"Read a web page\" https://x Done",
            "final 4 \"Found.\"",
            "Done"
        ]
    );
}

/// The left side is every name `normalize_tool` gives, and one it doesn't.
#[test]
fn every_kind_of_step_has_a_title() {
    let source = include_str!("../../agent.rs");
    let scan = crate::source_scan::Scan::of_fn("agent.rs", source, "normalize_tool");
    let titles = [
        ("read", ToolKind::Read, "Read"),
        ("search", ToolKind::Search, "Search"),
        ("list", ToolKind::List, "List files"),
        ("edit", ToolKind::Edit, "Edit a file"),
        ("write", ToolKind::Write, "Write a file"),
        ("run", ToolKind::Run, "Run a command"),
        ("web-fetch", ToolKind::WebFetch, "Read a web page"),
        ("web-search", ToolKind::WebSearch, "Search the web"),
        ("task", ToolKind::Task, "Start a subagent"),
        ("other", ToolKind::Other, "Use a tool"),
    ];
    for (name, kind, title) in titles {
        assert_eq!(step(name), (kind, title));
        let given = scan.lits().iter().any(|lit| lit.value() == Some(name));
        assert!(given, "normalize_tool gives {name}");
    }
    assert_eq!(step("teleport"), (ToolKind::Other, "Use a tool"));
}

/// A variant added to the runner fails here until this file says what becomes of it.
#[test]
fn every_event_of_the_runner_is_known_here() {
    let source = crate::source_scan::Scan::file("agent.rs", include_str!("../../agent.rs"));
    let names = source.ast().items.iter().find_map(|item| match item {
        syn::Item::Enum(e) if e.ident == "ReviewEvent" => {
            Some(e.variants.iter().map(|v| v.ident.to_string()).collect())
        }
        _ => None,
    });
    let names: Vec<String> = names.expect("ReviewEvent");
    assert_eq!(
        names,
        [
            "Delta",
            "Status",
            "Tool",
            "Done",
            "Error",
            "NativeSession",
            "Notice"
        ]
    );
}

#[tokio::test]
async fn an_error_that_may_pass_shows_nothing() {
    let status = ReviewEvent::Status {
        text: "Reconnecting".into(),
    };
    let lines = one_turn(Agent::Codex, Some(OLD), vec![status, done("Fine.")]).await;
    assert_eq!(lines, ["final 1 \"Fine.\"", "Done"]);
}

#[tokio::test]
async fn notices_show_unless_they_say_that_all_went_well() {
    let lines = one_turn(
        Agent::Opencode,
        Some(OLD),
        vec![
            told(NOTICE_SIGN_INS_COPIED, "Copied."),
            told("signInsNotCopied", "Not copied."),
            told("brandNew", "A new one."),
            told("blank", "  "),
            done("x"),
        ],
    )
    .await;
    assert_eq!(
        lines,
        [
            "note signInsNotCopied: Not copied.",
            "note brandNew: A new one.",
            "final 1 \"x\"",
            "Done"
        ]
    );
}

#[tokio::test]
async fn an_unusable_dockerfile_is_told_once_until_something_changed() {
    #[derive(Clone, Copy)]
    enum End {
        Answered,
        /// The CLI ran, and gave an error.
        Erred,
        /// Ended ahead of the CLI, by an error or a Stop.
        Refused,
        Stopped,
    }
    use End::{Answered, Erred, Refused, Stopped};
    type Notice = (&'static str, &'static str);
    const A: Notice = (NOTICE_CUSTOM_IMAGE_UNUSED, "Reason A.");
    const B: Notice = (NOTICE_CUSTOM_IMAGE_UNUSED, "Reason B.");
    const SIGN_IN: Notice = ("signInsNotCopied", "Not copied.");
    /// The runs of one connection: what each tells, how it ends, and which note shows.
    type Runs = &'static [(Option<Notice>, End, Option<Notice>)];
    #[rustfmt::skip]
    let cases: [(&str, Runs); 9] = [
        ("the same three times", &[
            (Some(A), Answered, Some(A)), (Some(A), Answered, None), (Some(A), Answered, None),
        ]),
        ("another reason, and back", &[
            (Some(A), Answered, Some(A)), (Some(B), Answered, Some(B)), (Some(B), Answered, None),
            (Some(A), Answered, Some(A)),
        ]),
        ("repaired in between", &[
            (Some(A), Answered, Some(A)), (None, Answered, None), (Some(A), Answered, Some(A)),
        ]),
        ("repaired, and the CLI failed", &[
            (Some(A), Answered, Some(A)), (None, Erred, None), (Some(A), Answered, Some(A)),
        ]),
        ("failed ahead of the image", &[
            (Some(A), Answered, Some(A)), (None, Refused, None), (Some(A), Answered, None),
        ]),
        ("stopped ahead of the image", &[
            (Some(A), Answered, Some(A)), (None, Stopped, None), (Some(A), Answered, None),
        ]),
        ("failed ahead of the image, after another notice", &[
            (Some(A), Answered, Some(A)), (Some(SIGN_IN), Refused, Some(SIGN_IN)),
            (Some(A), Answered, None),
        ]),
        ("failed right after it was told", &[
            (Some(A), Refused, Some(A)), (Some(A), Answered, None),
        ]),
        ("another notice, twice", &[
            (Some(SIGN_IN), Answered, Some(SIGN_IN)), (Some(SIGN_IN), Answered, Some(SIGN_IN)),
        ]),
    ];
    let mut wrong = Vec::new();
    for (case, runs) in cases {
        let mut rig = Rig::open(request(Agent::Claude, Some(OLD), plan()), move |play| {
            let (notice, end, _) = runs[play.nth];
            Box::pin(async move {
                if let Some((code, text)) = notice {
                    play.sink.send(told(code, text));
                }
                let last = match end {
                    Answered => done("x"),
                    Erred => ReviewEvent::error("It broke."),
                    Refused => return Err(AppError::Command("No engine.".into())),
                    Stopped => return Ok(None),
                };
                play.sink.send(last.clone());
                Ok(Some(last))
            })
        });
        let (mut got, mut expected) = (Vec::new(), Vec::new());
        for (_, _, shows) in runs {
            let mut lines = rig.turn("hi", plan()).await;
            lines.retain(|line| line.starts_with("note "));
            got.push(lines);
            let note = shows.map(|(code, text)| format!("note {code}: {text}"));
            expected.push(Vec::from_iter(note));
        }
        if got != expected {
            wrong.push(format!("{case}: got {got:?}, not {expected:?}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Everything else comes from the CLI, which starts once the image is chosen: that is how this
/// driver knows that a run got as far as the image.
#[test]
fn a_container_turn_sends_nothing_but_notices_of_its_own() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const NOTICES: &str = "notices alone";
    let check = |scan: &Scan| {
        let nodes = scan.nodes();
        let events = nodes.filter(|node| node.path().starts_with("ReviewEvent::"));
        let notices = events
            .iter()
            .all(|event| event.path() == "ReviewEvent::Notice");
        first_failing(&[(!events.is_empty() && notices, NOTICES)])
    };
    for turn in ["agent_session", "opencode2_container_session"] {
        let scan = Scan::of_fn("agent.rs", include_str!("../../agent.rs"), turn);
        assert_eq!(check(&scan), Ok(()), "{turn}");
        let other = open_text(&scan).replacen("ReviewEvent::Notice", "ReviewEvent::Other", 1);
        flips(&check, &scan, &other, "another event", NOTICES);
    }
}

#[tokio::test]
async fn a_failed_end_gives_the_clis_reason_and_keeps_the_cost() {
    let long = "x".repeat(301);
    let after = vec![delta("Working."), tool("run", None), bad("API Error: 500")];
    assert_eq!(
        one_turn(Agent::Codex, Some(OLD), after).await[2..],
        [
            "tool 2 Run \"Run a command\" - Stopped",
            "Failed $0.5: API Error: 500"
        ]
    );
    for (text, why) in [
        ("", "The agent reported an error."),
        (long.as_str(), "The agent reported an error."),
        (
            "I read the files and looked around in all of them.\r\n\r\nThen I ended.",
            "The agent reported an error.",
        ),
        ("two\nlines", "two\nlines"),
    ] {
        let lines = one_turn(Agent::Codex, Some(OLD), vec![bad(text)]).await;
        assert_eq!(lines, [format!("Failed $0.5: {why}")], "{text:?}");
    }
}

#[tokio::test]
async fn what_a_killed_run_had_is_kept_when_nothing_was_streamed() {
    let killed = |partial: &str| ReviewEvent::Error {
        message: "It timed out after 30 minutes.".into(),
        partial_text: Some(partial.into()),
        timed_out: true,
    };
    let end = "Failed: It timed out after 30 minutes.";
    assert_eq!(
        one_turn(Agent::Codex, Some(OLD), vec![killed("Half.")]).await,
        ["text 1 \"Half.\"", end]
    );
    assert_eq!(
        one_turn(
            Agent::Codex,
            Some(OLD),
            vec![delta("Half."), killed("Half.")]
        )
        .await,
        ["text 1 \"Half.\"", end]
    );
    assert_eq!(
        one_turn(Agent::Codex, Some(OLD), vec![killed(" ")]).await,
        [end]
    );
}

#[tokio::test]
async fn a_run_that_never_began_fails_in_its_own_words() {
    for (error, why) in [
        (
            AppError::InvalidArgument("unknown agent".into()),
            "unknown agent",
        ),
        (
            AppError::Command(
                "Codex CLI not found. Install it or set its path in Settings.".into(),
            ),
            "Codex CLI not found. Install it, then try again.",
        ),
        (AppError::Timeout(5), "git operation timed out after 5s"),
    ] {
        let error = Mutex::new(Some(error));
        let mut rig = Rig::open(request(Agent::Codex, None, plan()), move |_| {
            let error = error.lock().unwrap().take().unwrap();
            Box::pin(async move { Err(error) })
        });
        assert_eq!(
            rig.turn("hi", plan()).await,
            [format!("Failed unread: {why}")]
        );
        rig.assert_quiet();
    }
}

/// The errors of a turn's files: a file that can't be read, one that can't be copied, and a
/// folder that can't be cleared.
fn refused_files(room: &std::path::Path) -> [AppError; 3] {
    let file = room.join("0123456789abcdef0123456789abcdef");
    std::fs::write(&file, "x").unwrap();
    let show = |folder: PathBuf, file: PathBuf| {
        let looked = attached::look(crate::agent::AgentKind::Codex, &folder, &[file], &[]);
        let put_down = looked.and_then(|(_, copies)| copies.put_down());
        put_down.unwrap_err()
    };
    let missing = room.join("fedcba9876543210fedcba9876543210");
    let unread = show(room.join("a"), missing);
    let under_a_file = file.join("a");
    #[cfg(windows)]
    let (uncopied, uncleared) = {
        use std::os::windows::fs::OpenOptionsExt;
        let folder = room.join("b");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("x"), "x").unwrap();
        let mut alone = std::fs::OpenOptions::new();
        let alone = alone.read(true).share_mode(0);
        let _held = alone.open(folder.join("x")).unwrap();
        (show(under_a_file, file.clone()), show(folder, file))
    };
    #[cfg(unix)]
    let (uncopied, uncleared) = {
        let nowhere = room.join("b");
        std::os::unix::fs::symlink(room.join("nowhere"), &nowhere).unwrap();
        let uncopied = show(nowhere.join("a"), file.clone());
        (uncopied, show(under_a_file, file))
    };
    [unread, uncopied, uncleared]
}

/// As unread it would come with every later message, and none of them would ever start.
#[tokio::test]
async fn a_message_that_a_file_keeps_from_starting_doesnt_count_as_unread() {
    let room = tempfile::tempdir().unwrap();
    let [unread, uncopied, uncleared] = refused_files(room.path());
    let docker = "Docker is installed but its engine isn't running. Start it, then try again.";
    let program = std::env::current_exe().unwrap();
    let mut long = std::process::Command::new(program);
    let too_long = long.arg("x".repeat(3_000_000)).spawn().unwrap_err();
    for (error, why) in [
        (unread, "Failed: An attached file couldn't be read."),
        (
            uncopied,
            "Failed: GitDesktop couldn't copy an attached file",
        ),
        (
            uncleared,
            "Failed unread: GitDesktop couldn't clear the folder",
        ),
        (
            AppError::Io(too_long),
            "Failed: Codex couldn't be started because its message is too long. Send fewer files or a shorter message.",
        ),
        // On Windows it has the kind of the one above.
        (
            AppError::Io(std::io::Error::from_raw_os_error(123)),
            "Failed unread: The agent couldn't be started: ",
        ),
        (
            AppError::Command(docker.into()),
            "Failed unread: Docker is installed but",
        ),
    ] {
        let error = Mutex::new(Some(error));
        let mut rig = Rig::open(request(Agent::Codex, None, plan()), move |_| {
            let error = error.lock().unwrap().take().unwrap();
            Box::pin(async move { Err(error) })
        });
        let lines = rig.turn("hi", plan()).await;
        assert!(lines.len() == 1 && lines[0].starts_with(why), "{lines:?}");
    }
}

#[tokio::test]
async fn a_conversation_is_named_once_and_replaced_only_when_told() {
    let lines = one_turn(
        Agent::Opencode,
        None,
        vec![
            named("oc2:p:1"),
            named("oc2:p:1"),
            delta("a"),
            named("oc2:p:2"),
            done("a"),
        ],
    )
    .await;
    assert_eq!(
        lines,
        [
            "native oc2:p:1 replaces=false",
            "text 1 \"a\"",
            "final 1 \"a\"",
            "Done"
        ]
    );
    let lines = one_turn(
        Agent::Opencode,
        Some("ses_old"),
        vec![
            named("ses_old"),
            told(NOTICE_SESSION_REKEY, "Moved."),
            named("oc2:p:1"),
            named("oc2:p:1"),
            done("a"),
        ],
    )
    .await;
    assert_eq!(
        lines,
        ["native oc2:p:1 replaces=true", "final 1 \"a\"", "Done"]
    );
}

// --------------------------------------------------------------- the answer

#[tokio::test]
async fn the_answer_is_the_last_final_text_and_shows_once() {
    let cases: [(Vec<ReviewEvent>, Vec<&str>); 6] = [
        (
            vec![
                delta("I look.\n\n# Plan\r\n\r\nDo it.\n"),
                done("# Plan\n\nDo it."),
            ],
            vec![
                "text 1 \"I look.\\n\\n# Plan\\r\\n\\r\\nDo it.\\n\"",
                "text 1 \"I look.\"",
                "final 2 \"# Plan\\n\\nDo it.\"",
            ],
        ),
        (
            vec![delta("# Plan"), tool("read", None), done("# Plan")],
            vec![
                "text 1 \"# Plan\"",
                "tool 2 Read \"Read\" - Running",
                "tool 2 Read \"Read\" - Done",
                "final 1 \"# Plan\"",
            ],
        ),
        (
            vec![
                tool("read", None),
                tool("list", None),
                tool("run", None),
                done("Whole."),
            ],
            vec![
                "tool 1 Read \"Read\" - Running",
                "tool 1 Read \"Read\" - Done",
                "tool 2 List \"List files\" - Running",
                "tool 2 List \"List files\" - Done",
                "tool 3 Run \"Run a command\" - Running",
                "tool 3 Run \"Run a command\" - Done",
                "final 4 \"Whole.\"",
            ],
        ),
        (
            vec![
                delta("One."),
                tool("read", None),
                delta("Two."),
                tool("read", None),
                delta("Three."),
                done("Three."),
            ],
            vec![
                "text 1 \"One.\"",
                "tool 2 Read \"Read\" - Running",
                "tool 2 Read \"Read\" - Done",
                "text 3 \"Two.\"",
                "tool 4 Read \"Read\" - Running",
                "tool 4 Read \"Read\" - Done",
                "text 5 \"Three.\"",
                "final 5 \"Three.\"",
            ],
        ),
        (
            vec![delta("Something."), done("Else.")],
            vec!["text 1 \"Something.\"", "final 2 \"Else.\""],
        ),
        (vec![done("")], vec![]),
    ];
    for (events, mut wanted) in cases {
        wanted.push("Done");
        assert_eq!(one_turn(Agent::Codex, Some(OLD), events).await, wanted);
    }
}

// ------------------------------------------------------------------ one end

#[tokio::test]
async fn a_turn_ends_once_after_every_event() {
    type End = fn() -> RunEnd;
    let ends: [(Vec<ReviewEvent>, End, &str); 4] = [
        (
            vec![done("a"), done("b"), delta("late")],
            || Ok(Some(done("a"))),
            "Done",
        ),
        (vec![bad("no")], || Ok(None), "Stopped"),
        (
            vec![done("a")],
            || Err(AppError::Command("gone".into())),
            "Failed: gone",
        ),
        (vec![], || Ok(None), "Stopped unread"),
    ];
    for (events, end, wanted) in ends {
        let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), move |play| {
            let events = events.clone();
            Box::pin(async move {
                for event in events {
                    play.sink.send(event);
                }
                end()
            })
        });
        let lines = rig.turn("hi", plan()).await;
        assert_eq!(lines.last().unwrap(), wanted);
        rig.driver.take().unwrap().close().await;
        rig.assert_quiet();
    }
}

#[tokio::test]
async fn a_full_sink_loses_nothing_and_keeps_the_order() {
    let pieces: Vec<ReviewEvent> = (0..1000).map(|n| delta(&format!("{n} "))).collect();
    let mut rig = Rig::open(
        request(Agent::Codex, Some(OLD), plan()),
        says([pieces, vec![done("the end")]].concat()),
    );
    let started = rig.driver().start_turn(turn_of("hi", plan()));
    let started = tokio::time::timeout(HANG_GUARD, started).await;
    started
        .expect("it doesn't wait for the sink")
        .expect("started");
    tokio::time::sleep(Duration::from_millis(50)).await;
    let lines = rig.rest().await;
    assert_eq!(lines.len(), 1002);
    assert_eq!(lines[999], "delta 1 \"999 \"");
}

// ---------------------------------------------------------- the CLI's own id

#[tokio::test]
async fn a_new_claude_or_copilot_conversation_is_named_once_it_answers() {
    for agent in [Agent::Claude, Agent::Copilot] {
        for first in [delta("Hi"), tool("read", None), done("Hi")] {
            let played = vec![first.clone(), done("Hi")];
            let mut rig = Rig::open(request(agent, None, plan()), says(played));
            let lines = rig.turn("hi", plan()).await;
            let run = rig.run(0);
            let id = run.cli_id.clone().expect("an id of ours");
            assert_eq!(id.len(), 36, "with hyphens");
            assert!(!run.resume && run.native_id.is_none());
            assert_eq!(lines[0], format!("native {id} replaces=false"));
            assert_eq!(lines.iter().filter(|l| l.starts_with("native")).count(), 1);
            rig.turn("again", plan()).await;
            let next = rig.run(1);
            assert_eq!((next.cli_id, next.resume), (Some(id), true));
        }
    }
}

#[tokio::test]
async fn a_conversation_that_never_answered_is_not_named() {
    let mut rig = Rig::open(request(Agent::Claude, None, plan()), works(vec![]));
    for _ in 0..2 {
        rig.driver()
            .start_turn(turn_of("hi", plan()))
            .await
            .unwrap();
        rig.driver().interrupt().await.unwrap();
        assert_eq!(rig.rest().await, ["Stopped unread"]);
    }
    assert!(!rig.run(1).resume);
    assert_ne!(rig.run(0).cli_id, rig.run(1).cli_id);
}

#[tokio::test]
async fn an_old_conversation_goes_on_under_its_own_id() {
    for (agent, cli, native) in [
        (Agent::Claude, Some(OLD), None),
        (Agent::Codex, None, Some(OLD)),
        (Agent::Antigravity, None, Some(OLD)),
    ] {
        let mut rig = Rig::open(request(agent, Some(OLD), plan()), says(vec![done("x")]));
        rig.turn("hi", plan()).await;
        let run = rig.run(0);
        assert!(run.resume, "{agent:?}");
        assert_eq!(
            (run.cli_id.as_deref(), run.native_id.as_deref()),
            (cli, native)
        );
    }
}

// ---------------------------------------------------------- what a run gets

#[tokio::test]
async fn access_decides_what_a_run_may_do() {
    let agents = [
        Agent::Claude,
        Agent::Codex,
        Agent::Copilot,
        Agent::Opencode,
        Agent::Antigravity,
    ];
    for agent in agents {
        for access in [Access::Research, Access::Plan, Access::Edit] {
            let permission = permissions(agent, false)[0];
            let asked = settings(access, permission);
            let mut rig = Rig::open(request(agent, None, asked.clone()), says(vec![done("x")]));
            rig.turn("hi", asked).await;
            let run = rig.run(0);
            assert_eq!(
                run.read_only,
                access != Access::Edit,
                "{agent:?} {access:?}"
            );
            assert_eq!(run.web, access == Access::Research, "{agent:?} {access:?}");
            assert!(!run.container);
        }
    }
}

#[tokio::test]
async fn new_instructions_go_in_front_of_a_message_that_resumes() {
    let mut rig = Rig::open(
        request(Agent::Codex, None, plan()),
        says(vec![named("n"), done("x")]),
    );
    let mut first = turn_of("hi", plan());
    first.instructions = Some("Now research.".into());
    rig.driver().start_turn(first).await.unwrap();
    rig.rest().await;
    let mut second = turn_of("more", plan());
    second.instructions = Some("Now plan.".into());
    rig.driver().start_turn(second).await.unwrap();
    rig.rest().await;
    rig.turn("last", plan()).await;
    let seen: Vec<(String, String)> = (0..3)
        .map(|n| (rig.run(n).instructions, rig.run(n).prompt))
        .collect();
    assert_eq!(
        seen,
        [
            ("Now research.".to_string(), "hi".to_string()),
            ("Now plan.".to_string(), "Now plan.\n\nmore".to_string()),
            ("Now plan.".to_string(), "last".to_string()),
        ]
    );
}

#[tokio::test]
async fn the_runner_gets_a_turns_files_here_and_in_a_container() {
    for container in [None, Some("gd-agent-x".to_string())] {
        let mut open = request(Agent::Codex, None, plan());
        open.launch.container = container.clone();
        let mut rig = Rig::open(open, says(vec![done("x")]));
        let mut input = turn_of("look", plan());
        input.attachments = vec![PathBuf::from("a.png"), PathBuf::from("b.txt")];
        input.held_files = vec!["earlier".into(), "a".into(), "b".into()];
        rig.driver().start_turn(input.clone()).await.unwrap();
        let lines = rig.rest().await;
        let run = rig.run(0);
        assert_eq!(run.limits.attached, input.attachments, "{container:?}");
        assert_eq!(run.limits.held_files, input.held_files, "{container:?}");
        assert_eq!(run.prompt, "look");
        assert_eq!(run.container, container.is_some());
        let said = |line: &String| line.starts_with("note attachments");
        assert!(!lines.iter().any(said), "{lines:?}");
        rig.turn("again", plan()).await;
        assert!(rig.run(1).limits.attached.is_empty());
    }
}

#[tokio::test]
async fn servers_are_said_to_run_unasked_or_not_at_all() {
    let unasked = "note mcp: Claude can't ask in this mode, so the MCP servers you picked run without asking.";
    let none =
        "note mcp: Codex can't use this session's MCP servers while it runs one turn at a time.";
    for (agent, access, note, passed) in [
        (Agent::Claude, Access::Plan, Some(unasked), 1),
        (Agent::Claude, Access::Edit, None, 1),
        (Agent::Codex, Access::Plan, Some(none), 0),
        (Agent::Codex, Access::Edit, Some(none), 0),
    ] {
        let mut asked = settings(access, permissions(agent, false)[0]);
        asked.mcp = vec![ResolvedMcp(server("one"))];
        let open = request(agent, Some(OLD), asked.clone());
        let mut rig = Rig::open(open, says(vec![done("x")]));
        let first = rig.turn("hi", asked.clone()).await;
        let notes: Vec<&str> = first
            .iter()
            .map(String::as_str)
            .filter(|l| l.starts_with("note"))
            .collect();
        assert_eq!(
            notes,
            note.into_iter().collect::<Vec<_>>(),
            "{agent:?} {access:?}"
        );
        assert_eq!(rig.run(0).mcp.len(), passed);
        let second = rig.turn("again", asked).await;
        assert!(!second[0].starts_with("note"), "said once: {second:?}");
    }
}

/// Answers with `nth`'s servers, or fails.
fn own_servers(answers: Vec<AppResult<Vec<&'static str>>>) -> Servers {
    let answers = Mutex::new(answers.into_iter());
    Arc::new(move |_| {
        let next = answers.lock().unwrap().next().expect("asked once more");
        Box::pin(async move { next.map(|names| names.into_iter().map(str::to_string).collect()) })
    })
}

/// Each turn is a new process, so a server added since the last one has to be found.
#[tokio::test]
async fn copilots_own_servers_are_asked_for_ahead_of_every_run() {
    let own = own_servers(vec![
        Ok(vec!["theirs", "--allow-all", "same"]),
        Ok(vec!["theirs", "added"]),
    ]);
    let mut asked = plan();
    let open = request(Agent::Copilot, None, asked.clone());
    let mut rig = Rig::open_with(open, Some(own), says(vec![done("x")]));
    asked.mcp = vec![ResolvedMcp(server("same"))];
    rig.turn("hi", asked.clone()).await;
    rig.turn("again", asked).await;
    let off = |nth: usize| rig.run(nth).limits.copilot_servers_off.unwrap();
    assert_eq!(off(0), ["theirs", "--allow-all"]);
    assert_eq!(off(1), ["theirs", "added"]);
    assert_eq!(rig.run(0).limits.codex_temp, None);
}

#[tokio::test]
async fn a_list_that_cant_be_read_ends_the_turn_before_the_run() {
    let own = own_servers(vec![
        Err(AppError::Command("No list.".into())),
        Ok(Vec::new()),
    ]);
    let open = request(Agent::Copilot, None, plan());
    let mut rig = Rig::open_with(open, Some(own), says(vec![done("x")]));
    assert_eq!(rig.turn("hi", plan()).await, ["Failed unread: No list."]);
    assert!(rig.runs.lock().unwrap().is_empty());
    assert_eq!(rig.turn("again", plan()).await.last().unwrap(), "Done");
}

#[tokio::test]
async fn stop_and_close_dont_wait_for_that_list() {
    let never: Servers = Arc::new(|_| Box::pin(std::future::pending()));
    for close in [false, true] {
        let open = request(Agent::Copilot, None, plan());
        let mut rig = Rig::open_with(open, Some(never.clone()), says(vec![done("x")]));
        rig.driver()
            .start_turn(turn_of("hi", plan()))
            .await
            .unwrap();
        if close {
            let closing = rig.driver.take().unwrap().close();
            let closed = tokio::time::timeout(HANG_GUARD, closing).await;
            closed.expect("closed");
            rig.assert_quiet_or_gone();
        } else {
            rig.driver().interrupt().await.unwrap();
            assert_eq!(rig.rest().await, ["Stopped unread"]);
        }
        assert!(rig.runs.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn codexs_folder_goes_into_every_run() {
    let mut open = request(Agent::Codex, None, plan());
    open.launch.env = vec![
        ("TEMP".into(), "small".into()),
        ("TMP".into(), "small".into()),
    ];
    let mut rig = Rig::open(open, says(vec![done("x")]));
    rig.turn("hi", plan()).await;
    assert_eq!(rig.run(0).limits.codex_temp, Some(PathBuf::from("small")));
}

// ------------------------------------------------------- a lost conversation

const SESSION_GONE: &str =
    "No conversation found with session ID: 11111111-2222-3333-4444-555555555555";

fn gone(agent: Agent) -> ReviewEvent {
    let line = match agent {
        Agent::Claude => return bad(&format!(" {SESSION_GONE}\n")),
        Agent::Copilot => format!("Error: No session, task, or name matched '{OLD}'.\r\nTry x."),
        _ => format!("error: conversation \"{OLD}\" not found\nmore"),
    };
    ReviewEvent::error(line)
}

#[tokio::test]
async fn a_conversation_the_cli_lost_is_reported_and_started_again_with_a_digest() {
    for (agent, name) in [
        (Agent::Claude, "Claude"),
        (Agent::Copilot, "Copilot"),
        (Agent::Antigravity, "Antigravity"),
    ] {
        let mut rig = Rig::open(request(agent, Some(OLD), plan()), move |play| {
            let end = if play.nth == 0 {
                gone(agent)
            } else {
                done("x")
            };
            Box::pin(async move {
                // The other two never name one themselves.
                if play.nth == 1 && agent == Agent::Antigravity {
                    play.sink.send(named("new-one"));
                }
                play.sink.send(end.clone());
                Ok(Some(end))
            })
        });
        let lines = rig.turn("hi", plan()).await;
        assert_eq!(
            lines,
            [format!(
                "fresh: {name} couldn't continue the earlier conversation."
            )]
        );
        rig.assert_quiet();
        assert_eq!(rig.runs.lock().unwrap().len(), 1, "no second attempt here");
        let lines = rig.turn("digest and hi", plan()).await;
        let run = rig.run(1);
        assert!(!run.resume && run.cli_id.as_deref() != Some(OLD) && run.native_id.is_none());
        let id = run.cli_id.unwrap_or("new-one".into());
        assert_eq!(lines[0], format!("native {id} replaces=true"));
    }
}

#[tokio::test]
async fn only_the_exact_sentence_at_the_start_means_a_lost_conversation() {
    let late = one_turn(
        Agent::Claude,
        Some(OLD),
        vec![delta("a"), gone(Agent::Claude)],
    )
    .await;
    assert_eq!(
        late.last().unwrap(),
        &format!("Failed $0.5: {SESSION_GONE}")
    );
    for event in [
        bad("No conversation was found with session ID"),
        bad("No conversation found with session ID: another"),
    ] {
        let lines = one_turn(Agent::Claude, Some(OLD), vec![event]).await;
        assert!(lines[0].starts_with("Failed"), "{lines:?}");
    }
    let first = one_turn(Agent::Claude, None, vec![gone(Agent::Claude)]).await;
    assert!(
        first[0].starts_with("Failed"),
        "nothing was resumed: {first:?}"
    );
}

#[tokio::test]
async fn a_message_a_hook_stopped_is_no_answer() {
    let blocked =
        "UserPromptSubmit operation blocked by hook:\nNot this one\n\nOriginal prompt: hi";
    let stopped = "Operation stopped by hook: Not this one";
    for text in [blocked, stopped] {
        // The conversation exists all the same.
        let lines = one_turn(Agent::Claude, None, vec![done(text)]).await;
        assert_eq!(lines[0], "withheld Hook");
        assert!(lines[1].starts_with("native "), "{lines:?}");
        let end = format!("Failed unread: {text}");
        assert_eq!(lines[2..], ["withheld Hook".to_string(), end], "{text}");

        // An answer that quotes it was streamed, or came after a step.
        let quoted = [delta(&text[..9]), tool("read", Some("a.txt"))];
        for before in quoted {
            let lines = one_turn(Agent::Claude, None, vec![before, done(text)]).await;
            assert_eq!(lines.last().unwrap(), "Done", "{lines:?}");
            let answers = |line: &String| line.starts_with("final ") && line.contains(&text[..9]);
            assert!(lines.iter().any(answers), "{lines:?}");
        }
        let lines = one_turn(Agent::Copilot, None, vec![done(text)]).await;
        assert_eq!(lines.last().unwrap(), "Done", "{lines:?}");
    }
}

/// Claude has said it, and its process still runs.
#[tokio::test]
async fn a_hooks_block_is_told_before_the_run_ends_and_holds_for_a_stop() {
    let blocked = done("UserPromptSubmit operation blocked by hook: Not this one");
    let mut rig = Rig::open(request(Agent::Claude, None, plan()), works(vec![blocked]));
    let turn = turn_of("hi", plan());
    rig.driver().start_turn(turn).await.unwrap();
    assert_eq!(line(&rig.next().await), "withheld Hook");
    rig.assert_quiet();
    rig.driver().interrupt().await.unwrap();
    assert_eq!(rig.rest().await, ["Stopped"]);
}

/// The runner reads such words as Claude's usage limit, and hands them on as an error.
#[tokio::test]
async fn a_hook_that_names_a_limit_is_no_limit() {
    let text = "Operation stopped by hook: Daily limit reached, resets tomorrow";
    let lines = one_turn(Agent::Claude, None, vec![bad(text)]).await;
    assert_eq!(lines[0], "withheld Hook");
    assert!(lines[1].starts_with("native "), "{lines:?}");
    let end = format!("Failed unread $0.5: {text}");
    assert_eq!(lines[2..], ["withheld Hook".to_string(), end]);

    // Claude had begun to answer, so it is no word of a hook's.
    let lines = one_turn(Agent::Claude, None, vec![delta("a"), bad(text)]).await;
    assert!(lines.contains(&format!("note limit: {text}")), "{lines:?}");
    assert!(!lines.contains(&"withheld Hook".into()), "{lines:?}");
}

/// The runner says so in five places, each before it reads a stored cancel and starts the CLI.
#[tokio::test]
async fn a_conversation_the_runner_gives_up_never_starts() {
    let returned = Arc::new(AtomicBool::new(false));
    let slow = returned.clone();
    let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), move |play| {
        let slow = slow.clone();
        Box::pin(async move {
            if play.nth > 0 {
                return Ok(Some(done("x")));
            }
            play.sink
                .send(told(NOTICE_SESSION_RESET, "It starts over."));
            let stored = tokio::time::timeout(Duration::ZERO, play.cancelled.notified()).await;
            assert!(stored.is_ok(), "cancelled as the notice passed");
            tokio::time::sleep(Duration::from_millis(100)).await;
            slow.store(true, Ordering::SeqCst);
            Ok(None)
        })
    });
    let lines = rig.turn("hi", plan()).await;
    assert_eq!(
        lines,
        ["fresh: Codex couldn't continue the earlier conversation."]
    );
    assert!(returned.load(Ordering::SeqCst), "only once the run is over");
    // At once, as the engine does.
    assert_eq!(rig.turn("digest", plan()).await, ["final 1 \"x\"", "Done"]);
    assert!(!rig.run(1).resume && rig.run(1).native_id.is_none());
}

#[tokio::test]
async fn an_error_after_the_notice_is_an_ordinary_failure() {
    let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), |play| {
        Box::pin(async move {
            play.sink
                .send(told(NOTICE_SESSION_RESET, "It starts over."));
            Err(AppError::Command("No room.".into()))
        })
    });
    assert_eq!(rig.turn("hi", plan()).await, ["Failed unread: No room."]);
}

#[test]
fn the_runner_says_so_in_the_places_this_driver_knows() {
    let source = include_str!("../../agent.rs");
    let source = source.split("\n#[cfg(test)]\n").next().unwrap();
    let scan = crate::source_scan::Scan::file("agent.rs", source);
    let sent = scan.paths("NOTICE_SESSION_RESET").len();
    assert_eq!(
        sent, 5,
        "a new place must also reach stream_agent's stored cancel"
    );
}

// --------------------------------------------------------------------- limit

#[tokio::test]
async fn a_usage_limit_is_noted_right_before_the_failure() {
    for (agent, text) in [
        (Agent::Claude, "Claude AI usage limit reached|1766400000"),
        (Agent::Claude, "5-hour limit reached ∙ resets 3am"),
        (
            Agent::Codex,
            "You've hit your usage limit. Try again later.",
        ),
        (Agent::Copilot, "You have no quota left."),
    ] {
        let lines = one_turn(agent, Some(OLD), vec![ReviewEvent::error(text)]).await;
        assert_eq!(
            lines,
            [format!("note limit: {text}"), format!("Failed: {text}")]
        );
    }
    let other = one_turn(
        Agent::Opencode,
        Some(OLD),
        vec![ReviewEvent::error("usage limit")],
    )
    .await;
    assert_eq!(other, ["Failed: usage limit"]);
}

// ------------------------------------------------------------------- secrets

#[tokio::test]
async fn no_event_shows_a_servers_secrets() {
    let holding: McpServerSpec = serde_json::from_value(json!({
        "id": "s", "name": "s", "transport": "http", "command": "node",
        "args": ["--api-key=MARK-ARG-1", "--token", "MARK-ARG-2", "readable"],
        "env": [{ "key": "K", "value": "MARK-ENV" }, { "key": "L", "value": "MARK-ENV-LONG" }],
        "secretKeys": [filled_in("K"), filled_in("L")],
        "url": "https://x.example/MARKq8Zk2Lw9Tr5Vb3Nc7Xd1",
        "headers": [{ "key": "Authorization", "value": "Bearer MARK-HEADER" }],
    }))
    .unwrap();
    let all = "MARK-ARG-1 MARK-ARG-2 MARK-ENV MARK-ENV-LONG https://x.example/MARKq8Zk2Lw9Tr5Vb3Nc7Xd1 MARK-HEADER readable";
    let shown = "[hidden] [hidden] [hidden] [hidden] https://x.example/[hidden] [hidden] readable";
    let mut asked = plan();
    asked.mcp = vec![ResolvedMcp(holding)];
    let ends: [fn(String) -> RunEnd; 4] = [
        |text| Ok(Some(ReviewEvent::error(format!("stderr: {text}")))),
        |text| Ok(Some(bad(&text))),
        |text| Err(AppError::Command(text)),
        |text| Ok(Some(done(&format!("Operation stopped by hook: {text}")))),
    ];
    for end in ends {
        let open = request(Agent::Claude, Some(OLD), asked.clone());
        let mut rig = Rig::open(open, move |play| {
            Box::pin(async move {
                play.sink.send(told("brandNew", all));
                end(all.to_string())
            })
        });
        let lines = rig.turn("hi", asked.clone()).await.join("\n");
        assert!(!lines.contains("MARK"), "{lines}");
        let is_by_hook = lines.contains("stopped by hook");
        assert_eq!(lines.contains("withheld Hook"), is_by_hook, "{lines}");
        assert_eq!(
            lines.matches(shown).count(),
            2,
            "the note and the end: {lines}"
        );
    }
}

// ----------------------------------------------------- stop, close and drop

#[tokio::test]
async fn stop_ends_the_turn_once_wherever_the_run_is() {
    // Before the run looked for a cancel, and while it works.
    for wait in [false, true] {
        let mut rig = Rig::open(
            request(Agent::Codex, Some(OLD), plan()),
            works(vec![tool("run", None)]),
        );
        rig.driver()
            .start_turn(turn_of("hi", plan()))
            .await
            .unwrap();
        if wait {
            rig.next().await;
        }
        rig.driver().interrupt().await.unwrap();
        rig.driver().interrupt().await.unwrap();
        let lines = rig.rest().await;
        assert_eq!(
            lines[lines.len() - 2..],
            ["tool 1 Run \"Run a command\" - Stopped", "Stopped"]
        );
        rig.driver().interrupt().await.unwrap();
        rig.assert_quiet();
    }
}

#[tokio::test]
async fn stop_returns_before_the_run_does() {
    let hold = Arc::new(Semaphore::new(0));
    let held = hold.clone();
    let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), move |play| {
        let held = held.clone();
        Box::pin(async move {
            play.cancelled.notified().await;
            let _ = held.acquire().await;
            Ok(None)
        })
    });
    rig.driver()
        .start_turn(turn_of("hi", plan()))
        .await
        .unwrap();
    let stop = tokio::time::timeout(Duration::from_secs(5), rig.driver().interrupt()).await;
    stop.expect("at once").unwrap();
    rig.assert_quiet();
    let next = rig.driver().start_turn(turn_of("next", plan())).await;
    assert!(matches!(
        next,
        Err(AppError::AgentSession {
            code: AgentSessionRefusal::Running,
            ..
        })
    ));
    hold.add_permits(1);
    assert_eq!(rig.rest().await, ["Stopped unread"]);
    assert_eq!(rig.runs.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn stop_after_the_last_line_keeps_the_finished_end() {
    let (said, end) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (saying, ending) = (said.clone(), end.clone());
    let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), move |play| {
        let (saying, ending) = (saying.clone(), ending.clone());
        Box::pin(async move {
            play.sink.send(done("All."));
            saying.notify_one();
            ending.notified().await;
            Ok(Some(done("All.")))
        })
    });
    rig.driver()
        .start_turn(turn_of("hi", plan()))
        .await
        .unwrap();
    said.notified().await;
    rig.driver().interrupt().await.unwrap();
    end.notify_one();
    assert_eq!(rig.rest().await, ["final 1 \"All.\"", "Done"]);
    rig.assert_quiet();
}

#[tokio::test]
async fn stop_after_a_lost_conversation_ends_the_turn() {
    let mut rig = Rig::open(
        request(Agent::Claude, Some(OLD), plan()),
        says(vec![gone(Agent::Claude)]),
    );
    assert!(rig.turn("hi", plan()).await[0].starts_with("fresh"));
    rig.driver().interrupt().await.unwrap();
    assert_eq!(rig.rest().await, ["Stopped unread"]);
    rig.driver().interrupt().await.unwrap();
    rig.assert_quiet();
}

#[tokio::test]
async fn a_stop_during_a_lost_conversation_ends_it_as_stopped() {
    let (said, end) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (saying, ending) = (said.clone(), end.clone());
    let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), move |play| {
        let (saying, ending) = (saying.clone(), ending.clone());
        Box::pin(async move {
            play.sink
                .send(told(NOTICE_SESSION_RESET, "It starts over."));
            saying.notify_one();
            ending.notified().await;
            Ok(None)
        })
    });
    rig.driver()
        .start_turn(turn_of("hi", plan()))
        .await
        .unwrap();
    said.notified().await;
    rig.driver().interrupt().await.unwrap();
    end.notify_one();
    assert_eq!(rig.rest().await, ["Stopped unread"]);
}

#[tokio::test]
async fn close_waits_for_the_run_and_nothing_is_sent_after_it() {
    for full in [false, true] {
        let over = Arc::new(AtomicBool::new(false));
        let ended = over.clone();
        let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), move |play| {
            let ended = ended.clone();
            Box::pin(async move {
                for n in 0..if full { 1000 } else { 1 } {
                    play.sink.send(delta(&n.to_string()));
                }
                play.cancelled.notified().await;
                tokio::time::sleep(Duration::from_millis(50)).await;
                play.sink.send(delta("late"));
                ended.store(true, Ordering::SeqCst);
                Ok(None)
            })
        });
        rig.driver()
            .start_turn(turn_of("hi", plan()))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        let closing = rig.driver.take().unwrap().close();
        let closed = tokio::time::timeout(HANG_GUARD, closing).await;
        closed.expect("a full sink doesn't hold it");
        assert!(over.load(Ordering::SeqCst), "the run is over");
        while let Ok(event) = rig.events.try_recv() {
            assert!(!line(&event).contains("late") && !line(&event).contains("Stopped"));
        }
    }
}

#[tokio::test]
async fn dropping_it_cancels_and_leaves_the_run_to_finish() {
    let over = Arc::new(Notify::new());
    let ended = over.clone();
    let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), move |play| {
        let ended = ended.clone();
        Box::pin(async move {
            play.cancelled.notified().await;
            tokio::task::yield_now().await;
            ended.notify_one();
            Ok(None)
        })
    });
    rig.driver()
        .start_turn(turn_of("hi", plan()))
        .await
        .unwrap();
    drop(rig.driver.take());
    let ended = tokio::time::timeout(HANG_GUARD, over.notified()).await;
    ended.expect("the run went on to its end");
    assert!(rig.events.recv().await.is_none(), "nothing is sent");
}

// ---------------------------------------------------- changes and refusals

#[tokio::test]
async fn a_new_access_or_folder_needs_a_new_connection() {
    let mut rig = Rig::open(request(Agent::Claude, None, plan()), says(vec![done("x")]));
    let mut next = plan();
    assert_eq!(
        rig.driver().configure(&next).await.unwrap(),
        Applied::NextTurn
    );
    next.model = "other".into();
    next.effort = "high".into();
    next.permission = Permission::Full;
    next.mcp = vec![ResolvedMcp(server("one"))];
    assert_eq!(
        rig.driver().configure(&next).await.unwrap(),
        Applied::NextTurn
    );
    rig.turn("hi", next.clone()).await;
    assert_eq!(
        (rig.run(0).model.as_str(), rig.run(0).mcp.len()),
        ("other", 1)
    );
    let mut moved = next.clone();
    moved.cwd = "elsewhere".into();
    assert_eq!(
        rig.driver().configure(&moved).await.unwrap(),
        Applied::Reopen
    );
    next.access = Access::Research;
    assert_eq!(
        rig.driver().configure(&next).await.unwrap(),
        Applied::Reopen
    );
}

#[tokio::test]
async fn an_edit_run_starts_only_at_a_permission_it_can_hold_to() {
    use Permission::{AskAll, Auto, EditFreely, Full};
    for agent in [
        Agent::Claude,
        Agent::Codex,
        Agent::Copilot,
        Agent::Opencode,
        Agent::Antigravity,
    ] {
        for container in [false, true] {
            if agent == Agent::Antigravity && container {
                continue;
            }
            let holds = if agent == Agent::Codex && !container {
                EditFreely
            } else {
                Full
            };
            for permission in [AskAll, EditFreely, Auto, Full, Permission::Unknown] {
                let asked = settings(Access::Edit, permission);
                let mut open = request(agent, None, asked.clone());
                open.launch.container = container.then(|| "c".to_string());
                let mut rig = Rig::open(open, says(vec![done("x")]));
                assert_eq!(rig.capabilities.permissions, [holds]);
                let started = rig.driver().start_turn(turn_of("hi", asked)).await;
                if permission == holds {
                    started.unwrap();
                    rig.rest().await;
                    continue;
                }
                let refused = matches!(
                    started,
                    Err(AppError::AgentSession {
                        code: AgentSessionRefusal::PermissionNotOffered,
                        ..
                    })
                );
                assert!(refused, "{agent:?} {container} {permission:?}");
                assert!(rig.runs.lock().unwrap().is_empty());
            }
            // A plan recorded with a permission it can't hold still plans.
            let mut rig = Rig::open(request(agent, None, plan()), says(vec![done("x")]));
            rig.turn("hi", plan()).await;
        }
    }
}

#[tokio::test]
async fn what_it_cant_do_is_refused_in_a_sentence() {
    let mut rig = Rig::open(request(Agent::Claude, None, plan()), says(vec![]));
    assert!(rig.driver().steer("i", "x", &[]).await.is_err());
    assert!(rig.driver().stop_item("i").await.is_err());
    assert!(!rig.driver().rewind(None).await.unwrap());
    assert!(rig.driver().fork(None).await.unwrap().is_none());
    let (sink, _events) = DriverSink::channel();
    let opened = OneShot::open(request(Agent::Claude, None, plan()), sink).await;
    assert!(opened.is_err(), "it needs the app");
}

// ------------------------------------------------------------- what it can do

#[test]
fn each_agent_says_what_it_cant_do() {
    for agent in [
        Agent::Claude,
        Agent::Codex,
        Agent::Copilot,
        Agent::Opencode,
        Agent::Antigravity,
    ] {
        for container in [false, true] {
            for access in [Access::Research, Access::Plan, Access::Edit] {
                let can = capabilities(agent, container, access, None, Some("Too old.".into()));
                let case = format!("{agent:?} {container} {access:?}");
                assert!(!can.live && !can.approvals && !can.steer, "{case}");
                assert_eq!(can.interrupt, Interrupt::Kill);
                let has = |feature: &str| can.notes.iter().filter(|n| n.feature == feature).count();
                let mut wanted = vec![
                    "live",
                    "steer",
                    "approvals",
                    "askAll",
                    "auto",
                    "questions",
                    "stopItem",
                    "fork",
                    "rewind",
                    "toolOutput",
                    "reasoning",
                    "tasks",
                    "subagents",
                    "usage",
                    "limits",
                ];
                if !can.permissions.contains(&Permission::EditFreely) {
                    wanted.push("editFreely");
                }
                if !can.permissions.contains(&Permission::Full) {
                    wanted.push("full");
                }
                if !can.web {
                    wanted.push("web");
                }
                // Refused servers, ones that run without asking, and the user's own.
                let theirs = !container && agent == Agent::Opencode;
                if !can.mcp || access != Access::Edit || theirs {
                    wanted.push("mcp");
                }
                let reads = access != Access::Edit;
                let can_look_around = matches!(agent, Agent::Opencode | Agent::Antigravity);
                if !container && (agent == Agent::Codex || can_look_around && reads) {
                    wanted.push(match access {
                        Access::Research => "research",
                        Access::Plan => "plan",
                        _ => "editFreely",
                    });
                }
                for feature in &wanted {
                    assert_eq!(has(feature), 1, "{case}: {feature}");
                }
                assert_eq!(can.notes.len(), wanted.len(), "{case}");
                let live = &can.notes[0].text;
                assert_eq!(live == "Too old.", !container, "{case}: {live}");
            }
        }
    }
}

#[test]
fn every_known_agent_takes_pictures_and_other_files_everywhere() {
    for (agent, takes) in [
        (Agent::Claude, true),
        (Agent::Codex, true),
        (Agent::Copilot, true),
        (Agent::Opencode, true),
        (Agent::Antigravity, true),
        (Agent::Unknown, false),
    ] {
        for container in [false, true] {
            for access in [Access::Research, Access::Plan, Access::Edit] {
                let can = capabilities(agent, container, access, None, None);
                let both = AttachmentSupport {
                    images: takes,
                    files: takes,
                };
                assert_eq!(can.attachments, both, "{agent:?} {container} {access:?}");
                let about_files = |note: &CapabilityNote| note.feature.starts_with("attachments");
                assert!(!can.notes.iter().any(about_files), "{agent:?}");
            }
        }
    }
}

#[test]
fn whole_values_of_two_sessions() {
    let codex = capabilities(Agent::Codex, false, Access::Edit, None, None);
    let wanted = json!({
        "live": false, "steer": false, "interrupt": "kill", "stopItem": false, "approvals": false,
        "questions": "none", "declineFeedback": false, "permissions": ["editFreely"],
        "permissionLive": false, "modelLive": false, "accessLive": false, "moveFolder": true,
        "fork": false, "rewind": false, "tasks": false, "subagents": false, "reasoning": false,
        "toolOutput": false, "attachments": { "images": true, "files": true }, "mcp": false,
        "web": true, "goal": false, "usage": false, "limits": false,
    });
    let mut value = serde_json::to_value(&codex).unwrap();
    value.as_object_mut().unwrap().remove("notes");
    assert_eq!(value, wanted);
    let text = |of: &Capabilities, feature: &str| {
        let note = of.notes.iter().find(|n| n.feature == feature);
        note.expect(feature).text.clone()
    };
    assert_eq!(text(&codex, "live"), "Codex runs one turn at a time here.");
    let copilot = capabilities(Agent::Copilot, false, Access::Plan, None, None);
    assert_eq!(copilot.permissions, [Permission::Full]);
    assert!(copilot.web && copilot.mcp && !copilot.move_folder);
    assert_eq!(
        text(&copilot, "live"),
        "Copilot runs one turn at a time here."
    );
    let claude = capabilities(Agent::Claude, true, Access::Edit, None, None);
    assert!(!claude.web);
    assert_eq!(
        text(&claude, "live"),
        "Claude runs one turn at a time in a container."
    );
}

/// Something of the repository or the user's can run beside most of these runs.
#[test]
fn no_note_says_that_a_session_only_reads() {
    let agents = [
        Agent::Claude,
        Agent::Codex,
        Agent::Copilot,
        Agent::Opencode,
        Agent::Antigravity,
    ];
    for (agent, container) in agents.into_iter().flat_map(|a| [(a, false), (a, true)]) {
        for access in [Access::Research, Access::Plan, Access::Edit] {
            let notes = capabilities(agent, container, access, None, None).notes;
            for note in &notes {
                // The page takes these for what a live Codex says about its own sandbox.
                let lives = ["offline", "firstCommand", "background"];
                assert!(!lives.contains(&note.feature.as_str()), "{agent:?}");
                assert!(
                    !note.text.contains("only reads"),
                    "{agent:?}: {}",
                    note.text
                );
            }
        }
    }
    let text = |agent, access, feature: &str| {
        let notes = capabilities(agent, false, access, None, None).notes;
        let mut found = notes.into_iter().filter(|note| note.feature == feature);
        found.next().map(|note| note.text).unwrap_or_default()
    };
    let rules = "Commands that Codex rules allow can run outside the sandbox. Codex can read files outside this repository.";
    let outside = "Antigravity can read files outside this repository.";
    assert_eq!(text(Agent::Antigravity, Access::Plan, "plan"), outside);
    assert_eq!(
        text(Agent::Antigravity, Access::Research, "research"),
        outside
    );
    assert_eq!(text(Agent::Codex, Access::Plan, "plan"), rules);
    assert_eq!(text(Agent::Codex, Access::Research, "research"), rules);
    assert_eq!(
        text(Agent::Codex, Access::Edit, "editFreely"),
        "Commands that Codex rules or hooks allow can run outside the sandbox."
    );
    assert!(text(Agent::Codex, Access::Plan, "mcp").ends_with("Codex can't use them here."));
    let theirs = "The MCP servers in your own opencode settings run here too.";
    assert_eq!(text(Agent::Opencode, Access::Edit, "mcp"), theirs);
    assert!(text(Agent::Opencode, Access::Plan, "mcp").ends_with(theirs));
}

/// opencode 2 reads under a lock whose rules come after those of the user's settings. opencode 1
/// has none, and of an unknown version nothing better is said.
#[test]
fn only_opencode_1_says_what_can_let_it_do_more_than_read() {
    let own = "Your own opencode settings and plugins can let opencode 1 do more than read. It also starts this repository's plugins.";
    for (version, says) in [
        (Some("1.19.6"), true),
        (None, true),
        (Some("opencode v2.2.0"), false),
        (Some("opencode v2.6.5"), false),
        (Some("opencode v2.6.7"), false),
    ] {
        for (access, level) in [(Access::Research, "research"), (Access::Plan, "plan")] {
            for container in [false, true] {
                let notes = capabilities(Agent::Opencode, container, access, version, None).notes;
                let found: Vec<&str> = notes
                    .iter()
                    .filter(|note| note.feature == level)
                    .map(|note| note.text.as_str())
                    .collect();
                // The image's opencode is a 2.
                let want: &[&str] = if says && !container { &[own] } else { &[] };
                assert_eq!(found, want, "{version:?} {level} {container}");
            }
        }
        let notes = capabilities(Agent::Opencode, false, Access::Edit, version, None).notes;
        assert!(notes.iter().all(|note| note.text != own), "{version:?}");
    }
}

/// On Windows Codex's sandbox can't keep every command offline, so nothing says that it does.
#[test]
fn codex_offline_is_claimed_only_where_it_holds() {
    let on = |windows| how_it_runs(Agent::Codex, false, true, windows);
    assert!(on(false).contains("keeps commands offline"));
    assert_eq!(on(true), "Codex can't ask here. Its sandbox blocks changes outside the folder. Commands are told to stay offline, but on Windows some programs, such as Node, can still connect. To let a command go online, you need a live session, where Codex can ask you first.");
    assert!(!on(true).contains("keeps commands offline"));
    // A live Codex can ask, so no level is needed to go online.
    for text in [on(false), on(true)] {
        let ends =
            " To let a command go online, you need a live session, where Codex can ask you first.";
        assert!(text.ends_with(ends), "{text}");
        assert!(!text.contains("Never asks"), "{text}");
    }
    let notes = capabilities(Agent::Codex, false, Access::Edit, None, None).notes;
    let full = notes.iter().find(|note| note.feature == "full").unwrap();
    assert_eq!(
        full.text,
        "Codex stays in its sandbox here, so “Never asks” needs a live session."
    );
}

#[test]
fn a_permission_from_a_newer_version_is_refused_without_a_name() {
    let error = crate::live::actor::not_offered(Permission::Unknown);
    let AppError::AgentSession { message, .. } = error else {
        panic!("{error:?}")
    };
    assert_eq!(
        message,
        "This session has a permission this version of GitDesktop doesn't know. Pick another one."
    );
}

/// Every place in Settings the runner names but a session doesn't have.
#[test]
fn a_session_is_never_sent_to_a_place_it_doesnt_have() {
    let sources = [
        ("agent.rs", include_str!("../../agent.rs")),
        ("agy.rs", include_str!("../../agy.rs")),
        ("opencode2.rs", include_str!("../../opencode2.rs")),
    ];
    let mut changed = 0;
    for (file, source) in sources {
        let source = source.split("\n#[cfg(test)]\nmod ").next().unwrap();
        let scan = crate::source_scan::Scan::file(file, source);
        for lit in scan.lits().iter().filter_map(|lit| lit.value()) {
            let said = for_sessions(lit);
            changed += usize::from(said != lit);
            for place in ["path in Settings", "binary in Settings", "omposer"] {
                assert!(!said.contains(place), "{file}: {said}");
            }
        }
    }
    assert!(changed >= 6, "the sentences moved: {changed}");
    assert_eq!(
        for_sessions("It reports 3.0. Update it, or pick an opencode 2.x binary in Settings."),
        "It reports 3.0. Update it."
    );
    assert_eq!(
        for_sessions("Install 1.x or pick another binary in Settings, then try again."),
        "Install 1.x, then try again."
    );
}

// ------------------------------------------------------- guards of the driver

/// The runner takes nineteen arguments by place, some of them two of a kind.
#[test]
fn every_part_of_a_run_reaches_its_own_place() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const PLACES: &str = "the runner's arguments, in its own order";
    let check = |scan: &Scan| {
        let calls = scan.calls("agent_session");
        first_failing(&[(
            calls.len() == 1
                && calls.expect_one().args_are(&[
                    "app.clone()",
                    "state",
                    "kind.into()",
                    "run.model",
                    "run.effort",
                    "run.instructions",
                    "run.prompt",
                    "run.cwd",
                    "run.conversation_id",
                    "run.cli_id",
                    "run.run_id",
                    "run.resume",
                    "run.read_only",
                    "run.web",
                    "run.container.then(|| \"container\".to_string())",
                    "run.native_id",
                    "Some(run.mcp.into_iter().map(|server| server.0).collect())",
                    "run.limits",
                    "sink",
                ]),
            PLACES,
        )])
    };
    let scan = Scan::of_fn("one_shot.rs", include_str!("../one_shot.rs"), "runner_of");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (one, other) in [
        ("run.read_only", "run.web"),
        ("run.cli_id", "run.native_id"),
        ("run.instructions", "run.prompt"),
        ("run.conversation_id", "run.run_id"),
    ] {
        let swapped = open
            .replacen(one, "run.held", 1)
            .replacen(other, one, 1)
            .replacen("run.held", other, 1);
        assert_ne!(swapped, open);
        flips(&check, &scan, &swapped, one, PLACES);
    }

    // The names above are only right while the runner still lists them in this order.
    let runner = Scan::file("agent.rs", include_str!("../../agent.rs"));
    let runner = runner.ast().items.iter().find_map(|item| match item {
        syn::Item::Fn(f) if f.sig.ident == "agent_session" => Some(&f.sig.inputs),
        _ => None,
    });
    let names = runner.expect("agent_session").iter().map(|input| {
        let syn::FnArg::Typed(arg) = input else {
            return String::new();
        };
        match &*arg.pat {
            syn::Pat::Ident(name) => name.ident.to_string(),
            _ => String::new(),
        }
    });
    assert_eq!(
        names.collect::<Vec<_>>().join(" "),
        "app state agent model effort system_prompt user_prompt worktree_path session_id \
         cli_conversation run_id resume read_only web isolation native_session_id mcp_servers \
         limits on_event"
    );
}

#[tokio::test]
async fn a_panic_in_the_runner_ends_the_turn() {
    let mut rig = Rig::open(request(Agent::Codex, Some(OLD), plan()), |play| {
        Box::pin(async move {
            play.sink.send(delta("Half"));
            assert!(play.nth > 0, "the first run falls over");
            Ok(Some(done("Whole.")))
        })
    });
    let lines = rig.turn("hi", plan()).await;
    let end = "Failed: GitDesktop ran into an error of its own and ended this turn. Try again.";
    assert_eq!(lines.last().unwrap(), end);
    assert_eq!(rig.turn("again", plan()).await.last().unwrap(), "Done");
    rig.assert_quiet();
}

/// `Fresh` and the end a Stop gives the same turn are sent by two tasks.
#[tokio::test]
async fn nothing_about_a_lost_conversation_overtakes_it() {
    let mut rig = Rig::open(
        request(Agent::Claude, Some(OLD), plan()),
        says(vec![gone(Agent::Claude)]),
    );
    let shared = rig.driver().0.shared.clone();
    let short = Duration::from_millis(60);
    // The run has ended, and waits for its turn to say so.
    let held = shared.ordered.lock().await;
    rig.driver()
        .start_turn(turn_of("hi", plan()))
        .await
        .unwrap();
    assert!(tokio::time::timeout(short, rig.events.recv())
        .await
        .is_err());
    assert!(matches!(shared.state().phase, Phase::Running { .. }));
    drop(held);
    assert!(rig.rest().await[0].starts_with("fresh"));
    // And so does a Stop that comes while `Fresh` is on its way.
    let held = shared.ordered.lock().await;
    let mut driver = rig.driver.take().unwrap();
    let stop = tokio::spawn(async move {
        driver.interrupt().await.unwrap();
        driver
    });
    assert!(tokio::time::timeout(short, rig.events.recv())
        .await
        .is_err());
    drop(held);
    rig.driver = Some(stop.await.unwrap());
    assert_eq!(rig.rest().await, ["Stopped unread"]);
}
