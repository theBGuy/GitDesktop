//! The question about a flagged message, and what becomes of one that the user takes back to edit.

use super::*;
use crate::live::contract::{Flagged, Question, EDIT_MESSAGE};

pub(in crate::live::actor::tests) const OURS: &str = "Claude's safety check flagged this message.";
const SWITCH: &str = "Switch to X";

/// Names what Claude hasn't answered yet, or else the last message it read, by the driver's own
/// ids.
fn asks_about(own: bool, steers: &[&str]) -> DriverEvent {
    let options =
        [SWITCH, EDIT_MESSAGE].map(|label| json!({ "label": label, "recommended": false }));
    let request = json!({
        "type": "question", "id": "q", "turnId": "", "at": 1, "blocking": true,
        "flagged": { "own": own, "steers": steers },
        "questions": [{ "id": "0", "text": OURS, "multi": false, "allowText": false,
            "options": options }],
    });
    let request = serde_json::from_value(request).unwrap();
    DriverEvent::Request { request }
}

fn about_flagged(event: &SessionEvent) -> Option<Question> {
    match event {
        SessionEvent::RequestOpened {
            request: Request::Question(question),
        } => question.flagged.is_some().then(|| question.clone()),
        _ => None,
    }
}

fn picked(label: &str) -> Reply {
    let answers = json!([{ "questionId": "0", "labels": [label] }]);
    serde_json::from_value(json!({ "type": "answer", "answers": answers })).unwrap()
}

pub(in crate::live::actor::tests) fn edit() -> Reply {
    picked(EDIT_MESSAGE)
}

/// How Claude's driver ends a turn whose message the user took back.
fn edited() -> [DriverEvent; 2] {
    let mut end = turn_done(Outcome::Failed);
    if let DriverEvent::TurnDone { error, .. } = &mut end {
        *error = Some(OURS.into());
    }
    [flagged_now(), end]
}

fn gone() -> DriverEvent {
    let request_id = "q".to_string();
    DriverEvent::RequestGone { request_id }
}

fn labels(question: &Question) -> Vec<&str> {
    let options = question.questions[0].options.iter();
    options.map(|option| &*option.label).collect()
}

type Marks = (Option<Outcome>, Option<Withheld>, bool);

const FLAG: Option<Withheld> = Some(Withheld::Flagged);
const FAILED: Option<Outcome> = Some(Outcome::Failed);
const TAKEN_BACK: Marks = (FAILED, FLAG, true);
const STAYS: Marks = (FAILED, FLAG, false);

impl Rig {
    /// The safety check flags the message, and Claude asks. Gives the question as the page has it.
    pub(in crate::live::actor::tests) async fn is_asked(
        &self,
        own: bool,
        steers: &[&str],
    ) -> Question {
        let events = self.page.events();
        let opened = events.iter().filter_map(|(_, event)| about_flagged(event));
        let opened = opened.count();
        self.emit(flagged_now()).await;
        self.emit(asks_about(own, steers)).await;
        self.page
            .see("the question", opened + 1, about_flagged)
            .await
    }

    pub(in crate::live::actor::tests) async fn picks(
        &self,
        question: &Question,
        reply: Reply,
    ) -> AppResult<Replied> {
        let replied = self.handle.reply(question.id.clone(), reply);
        let replied = tokio::time::timeout(HANG_GUARD, replied);
        replied.await.expect("the answer is answered")
    }

    /// The turn number `times` ends with `events`, and all that follows from it is over.
    async fn ends_after(&self, times: usize, events: impl IntoIterator<Item = DriverEvent>) {
        for event in events {
            self.emit(event).await;
        }
        self.page.ended(times).await;
        self.page.phase(Phase::Idle).await;
    }

    /// Asks, and the user takes the message back.
    pub(in crate::live::actor::tests) async fn edits(
        &self,
        own: bool,
        steers: &[&str],
        times: usize,
    ) {
        let question = self.is_asked(own, steers).await;
        assert_eq!(self.picks(&question, edit()).await.unwrap(), Replied::Sent);
        self.ends_after(times, edited()).await;
    }

    /// One that was sent into the running turn, and read there.
    async fn read_there(&self, text: &str) -> String {
        let item_id = self.steered(text).await;
        let read = item_id.clone();
        self.emit(DriverEvent::SteerRead { item_id: read }).await;
        item_id
    }

    /// After the turn "one", with `text` sent. Gives the id of that second turn.
    async fn after_one_with(text: &str) -> (Self, String) {
        let rig = Self::that_goes_back().await;
        rig.turned("one").await;
        let two = rig.started(text).await;
        (rig, two)
    }

    fn last_marks(&self) -> Marks {
        let last = self.logged().turns.pop().unwrap();
        (last.outcome, last.withheld, last.taken_back)
    }

    fn last_error(&self) -> Option<String> {
        self.logged().turns.pop().unwrap().error
    }

    fn steer_states(&self) -> Vec<(SteerState, Option<String>)> {
        steers_in(&self.logged().turns)
    }

    /// The driver's own ids of every message sent into a turn.
    fn steer_ids(&self) -> Vec<String> {
        let turns = self.logged().turns.into_iter();
        let items = turns.flat_map(|turn| turn.items);
        let ids = items.filter_map(|item| match item {
            Item::Steer { id, .. } => Some(native_id(&id).to_string()),
            _ => None,
        });
        ids.collect()
    }

    fn waiting_texts(&self) -> Vec<String> {
        let queue = self.logged().queue.into_iter();
        queue.map(|message| message.prompt.text).collect()
    }

    fn steer_calls(&self) -> usize {
        let calls = self.script.names();
        calls.iter().filter(|name| **name == "steer").count()
    }

    /// Nothing starts after the last turn: these wait, and the driver was given `asked` messages.
    async fn rests_with(&self, waiting: &[&str], asked: usize, case: &str) {
        let is_settled = || {
            let is_idle = self.page.phases().last() == Some(&Phase::Idle);
            let turns = self.logged().turns;
            let runs = turns.last().is_some_and(|turn| turn.outcome.is_none());
            (is_idle || runs).then_some(())
        };
        super::super::until(&self.page.changed, "what follows", is_settled).await;
        assert_eq!(self.waiting_texts(), waiting, "{case}");
        assert_eq!(self.logged().paused, Some(Paused::Failed), "{case}");
        assert_eq!(self.asks_so_far(), asked, "{case}");
    }

    /// "two" is being prepared when Claude begins a turn of its own with the message "held", which
    /// was sent into the turn "one". Gives the driver's id of that.
    async fn that_overtakes() -> (Self, String) {
        let rig = Self::that_goes_back().await;
        rig.started("one").await;
        rig.emit(native("c1", false)).await;
        let item_id = rig.steered("held").await;
        let native_id = "n1".to_string();
        rig.emit(DriverEvent::NativeTurn { native_id }).await;
        // It goes back to the queue, where the user deletes it. Claude has it all the same.
        let saving = rig.gate_checkpoints();
        rig.emit(done_holding(&[])).await;
        rig.page.ended(1).await;
        let id = rig.logged().queue[0].id.clone();
        rig.handle.queue(QueueOp::Remove { id }).await.unwrap();
        saving.add_permits(9);
        rig.page.phase(Phase::Idle).await;
        let gate = Arc::new(Semaphore::new(0));
        rig.host.world(|world| {
            world.instructed_for = None;
            world.prepare_gate = Some(Arc::clone(&gate));
        });
        rig.send_and_forget("two");
        rig.is_preparing().await;
        rig.emit(started_with(&[&item_id])).await;
        rig.look().await;
        gate.add_permits(9);
        assert_eq!(rig.waiting_texts(), ["two"]);
        (rig, item_id)
    }
}

#[tokio::test]
async fn edit_is_offered_only_for_the_users_own_words() {
    let whole = |own: bool, steers: &[String]| {
        let steers = steers.to_vec();
        Some(Flagged { own, steers })
    };
    for (trigger, is_the_users) in [
        (Trigger::User, true),
        (Trigger::Queue, true),
        (Trigger::Schedule, true),
        (Trigger::Continue, false),
        (Trigger::Goal, false),
        (Trigger::Asked, false),
        (Trigger::Agent, false),
    ] {
        let rig = Rig::new(EDIT).await;
        let begun = rig.handle.begin(plain_prompt("hello"), trigger, false);
        assert_eq!(begun.await.unwrap(), Sent::Started);
        rig.asked(1).await;
        // One that nobody knows here isn't given back either.
        let question = rig.is_asked(true, &["nobody's"]).await;
        assert_eq!(question.flagged, whole(is_the_users, &[]), "{trigger:?}");
        let options = &[SWITCH, EDIT_MESSAGE][..if is_the_users { 2 } else { 1 }];
        assert_eq!(labels(&question), options, "{trigger:?}");
    }

    // What the user sent into it is theirs, whoever began the turn.
    let rig = Rig::new(EDIT).await;
    let begun = rig
        .handle
        .begin(plain_prompt("hello"), Trigger::Asked, false);
    assert_eq!(begun.await.unwrap(), Sent::Started);
    let turn = rig.asked(1).await;
    let item_id = rig.read_there("a pineapple").await;
    let question = rig.is_asked(true, &[&item_id]).await;
    let steers = [format!("{turn}/{item_id}")];
    assert_eq!(question.flagged, whole(false, &steers));
    assert_eq!(labels(&question), [SWITCH, EDIT_MESSAGE]);
}

/// Its answer is the agent's, and gives nothing back.
#[tokio::test]
async fn an_ordinary_question_can_have_an_option_that_reads_the_same() {
    let (rig, turn) = Rig::after_one_with("hello").await;
    let DriverEvent::Request { mut request } = asks_about(true, &[]) else {
        unreachable!()
    };
    if let Request::Question(question) = &mut request {
        question.flagged = None;
    }
    rig.emit(DriverEvent::Request { request }).await;
    let open = rig.look().await.requests;
    let [Request::Question(question)] = &open[..] else {
        panic!("{open:?}")
    };
    assert_eq!(labels(question), [SWITCH, EDIT_MESSAGE]);
    rig.picks(question, edit()).await.unwrap();
    rig.steered("a pineapple").await;
    rig.ends_after(2, declined()).await;
    assert_eq!(rig.last_marks(), STAYS);
    let said = rig.logged().turns.pop().unwrap().items;
    let is_answer = |item: &Item| match item {
        Item::Answered { request_id, .. } => *request_id == format!("{turn}/q"),
        _ => false,
    };
    assert!(said.iter().any(is_answer), "{said:?}");
}

/// Claude's own turn is over, and nothing says yet whether its driver took ours.
#[tokio::test]
async fn a_question_waits_until_its_turn_is_known() {
    let rig = Rig::after_one().await;
    let sending = rig.on_its_way().await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.emit(turn_done(Outcome::Done)).await;
    // The second end is that of ours, which made way.
    rig.page.ended(3).await;
    rig.emit(asks_about(true, &[])).await;
    // It is heard before this is answered.
    rig.handle
        .open(98, Box::new(TestPage::new()))
        .await
        .unwrap();
    rig.script.release("startTurn");
    sending.await.unwrap().unwrap();
    let question = rig.page.see("the question", 1, about_flagged).await;
    let last = rig.logged().turns.pop().unwrap();
    assert_eq!(last.prompt.text, "two");
    assert_eq!(question.turn_id, last.id);
    assert!(question.flagged.is_some_and(|flagged| flagged.own));
}

#[tokio::test]
async fn an_edited_message_is_told_to_nobody() {
    for restarts in [false, true] {
        let rig = Rig::that_goes_back().await;
        let one = rig.turned("one").await;
        let sent = rig
            .handle
            .send(with_a_word_everywhere(), Delivery::Auto, None);
        assert_eq!(sent.await.unwrap(), Sent::Started);
        let two = rig.asked(2).await;
        rig.emit(text("h", "", true)).await;
        rig.edits(true, &[], 2).await;
        let Call::Reply { request, reply } = rig.script.called("reply", 1).await else {
            unreachable!()
        };
        assert_eq!((request.id(), reply), (Some("q"), edit()));
        let turns = rig.logged().turns;
        let mut items = turns.iter().flat_map(|turn| &turn.items);
        assert!(!items.any(|item| matches!(item, Item::Answered { .. })));
        assert_eq!(rig.last_marks(), TAKEN_BACK);
        assert_eq!(rig.page.ended(2).await.1.as_deref(), Some(OURS));
        assert_eq!(rig.went_to(), ["n1"]);
        assert_eq!(rig.memory(), memory("c2", &one));
        let told = format!("### Turn 1\nUser: one\n\n{}", line_of(2));
        for reader in [Agent::Claude, Agent::Codex] {
            assert_eq!(rig.hears(reader, &two), told, "{reader:?}");
        }
        let rig = match restarts {
            true => rig.over_again().await,
            false => rig,
        };
        assert_eq!(rig.tells_next().await, line_of(2));
        assert_eq!(rig.opened().as_deref(), Some("c2"));
    }
}

/// Claude had answered the turn's own message by then, so it keeps that.
#[tokio::test]
async fn a_steer_that_was_flagged_comes_back_alone() {
    let (rig, two) = Rig::after_one_with("hello").await;
    rig.emit(text("a", "Yes", true)).await;
    let item_id = rig.read_there("a pineapple").await;
    rig.edits(false, &[&item_id], 2).await;
    let taken = [(SteerState::TakenBack, None)];
    assert_eq!(rig.steer_states(), taken);
    assert_eq!(rig.last_marks(), STAYS);
    assert_eq!(rig.went_to(), Vec::<String>::new());
    let ends = ["\"takenBack\"", "\"turnEnded\""].map(|word| {
        let lines = rig.lines();
        lines
            .iter()
            .rposition(|line| line.to_string().contains(word))
    });
    assert!(ends[0].is_some() && ends[0] < ends[1], "{ends:?}");
    let one = "### Turn 1\nUser: one\n\n";
    let theirs = format!("{one}### Turn 2\nUser: hello\n{FLAGGED}\nAgent: Yes");
    assert_eq!(rig.hears(Agent::Codex, &two), theirs);
    let claudes = format!("{one}{}", line_of(2));
    assert_eq!(rig.hears(Agent::Claude, &two), claudes);

    // Whatever its driver still says of it.
    rig.started("three").await;
    let read = item_id.clone();
    rig.emit(DriverEvent::SteerRead { item_id: read }).await;
    rig.emit(DriverEvent::SteerRefused { item_id }).await;
    rig.look().await;
    assert_eq!(rig.steer_states(), taken);
    assert!(rig.logged().queue.is_empty());
}

#[tokio::test]
async fn messages_of_claudes_own_turn_come_back() {
    let (rig, _, two) = Rig::that_holds(2).await;
    rig.goes_back_to("c2");
    let ids = rig.steer_ids();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    rig.edits(false, &ids, 2).await;
    let taken = (SteerState::TakenBack, Some(two.clone()));
    assert_eq!(rig.steer_states(), [taken.clone(), taken.clone()]);
    assert_eq!(rig.last_marks(), TAKEN_BACK);
    assert_eq!(rig.went_to(), ["n1"]);
    let told = format!("{}\n\n{}", one_with(""), line_of(2));
    assert_eq!(rig.hears(Agent::Codex, &two), told);
    assert_eq!(rig.tells_next().await, line_of(2));

    // Claude answered the first one.
    let (rig, _, two) = Rig::that_holds(2).await;
    rig.goes_back_to("c2");
    let ids = rig.steer_ids();
    rig.edits(false, &[&ids[1]], 2).await;
    let read = (SteerState::Read, Some(two.clone()));
    let taken = (SteerState::TakenBack, Some(two));
    assert_eq!(rig.steer_states(), [read, taken]);
    assert_eq!(rig.last_marks(), STAYS);
    assert_eq!(rig.went_to(), Vec::<String>::new());

    // It began on something else, and read the message later.
    let rig = Rig::that_goes_back().await;
    rig.turned("one").await;
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    let item_id = rig.read_there("a pineapple").await;
    rig.edits(false, &[&item_id], 2).await;
    assert_eq!(rig.steer_states(), [(SteerState::TakenBack, None)]);
    assert_eq!(rig.last_marks(), STAYS);
    assert_eq!(rig.went_to(), Vec::<String>::new());
}

#[tokio::test]
async fn whatever_ends_the_turn_gives_the_message_back() {
    let (failed, stopped) = (Outcome::Failed, Outcome::Stopped);
    for (how, outcome, error) in [
        ("its result", failed, Some(OURS)),
        ("a stop behind it", stopped, None),
        ("a stop during the answer", stopped, None),
        ("no answer, and the process ends", failed, Some("boom")),
        ("the process ends", failed, Some("boom")),
        ("the app quits", failed, Some(OURS)),
        ("another answer, then its result", failed, Some(OURS)),
    ] {
        let (rig, two) = Rig::after_one_with("a pineapple").await;
        let item_id = rig.read_there("more pineapple").await;
        if how.starts_with("another") {
            rig.emit(approval("r", None)).await;
        }
        let question = rig.is_asked(true, &[&item_id]).await;
        match how {
            "a stop during the answer" => {
                rig.script.hold("reply");
                let (handle, id) = (rig.handle.clone(), question.id.clone());
                tokio::spawn(async move { handle.reply(id, edit()).await });
                rig.script.called("reply", 1).await;
            }
            "no answer, and the process ends" => {
                rig.script.fail("reply", "no pipe");
                assert!(rig.picks(&question, edit()).await.is_err());
            }
            _ => _ = rig.picks(&question, edit()).await.unwrap(),
        }
        match how {
            "a stop during the answer" => rig.handle.stop().await.unwrap(),
            "a stop behind it" => {
                rig.look().await;
                rig.handle.stop().await.unwrap();
                rig.script.called("interrupt", 1).await;
                rig.emit(flagged_now()).await;
                rig.emit(turn_done(stopped)).await;
            }
            "no answer, and the process ends" | "the process ends" => {
                rig.emit(exited("boom")).await;
            }
            "the app quits" => rig.handle.shutdown().await,
            _ => {
                if how.starts_with("another") {
                    let option_id = "yes".to_string();
                    let yes = Reply::Approve { option_id };
                    let replied = rig.handle.reply(format!("{two}/r"), yes).await;
                    assert_eq!(replied.unwrap(), Replied::Sent);
                }
                rig.ends_after(2, edited()).await;
            }
        }
        if how != "the app quits" {
            let ended = rig.page.ended(2).await;
            assert_eq!(ended, (outcome, error.map(String::from)), "{how}");
            rig.page.phase(Phase::Idle).await;
        }
        assert_eq!(rig.last_marks(), (Some(outcome), FLAG, true), "{how}");
        assert_eq!(rig.last_error().as_deref(), error, "{how}");
        let taken = [(SteerState::TakenBack, None)];
        assert_eq!(rig.steer_states(), taken, "{how}");
        // What came back stands ahead of the end, in one line with the mark.
        let lines = rig.lines();
        let is_steer = |line: &Value| line["item"]["state"] == "takenBack";
        let is_end = |line: &Value| line["kind"] == "turnEnded" && line["takenBack"] == true;
        let steer = lines.iter().position(is_steer);
        let end = lines.iter().position(is_end);
        assert!(steer.is_some() && steer < end, "{how}: {steer:?} {end:?}");
    }
}

/// Its sender would get the files a second time, with the word that nobody read it.
#[tokio::test]
async fn a_steer_whose_call_never_ended_comes_back_once() {
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("hello").await;
    rig.script.hold("steer");
    let mut prompt = plain_prompt("a pineapple");
    let file = json!({ "id": "f1", "name": "a.png", "mime": "image/png", "bytes": 4 });
    prompt.attachments = vec![serde_json::from_value(file).unwrap()];
    let handle = rig.handle.clone();
    let sending = tokio::spawn(async move {
        let sent = handle.send(prompt, Delivery::Steer, Some("d1".into()));
        sent.await
    });
    let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    let read = item_id.clone();
    rig.emit(DriverEvent::SteerRead { item_id: read }).await;
    let question = rig.is_asked(false, &[&item_id]).await;
    // It waits behind the call that is under way.
    let handle = rig.handle.clone();
    tokio::spawn(async move { handle.reply(question.id, edit()).await });
    rig.page.phase(Phase::Running).await;
    rig.emit(exited("boom")).await;
    rig.page.ended(1).await;
    let sent = tokio::time::timeout(HANG_GUARD, sending).await;
    let sent = sent.expect("the message is answered").unwrap();
    assert_eq!(sent.map_err(|e| e.to_string()), Ok(Sent::Steered));
    assert_eq!(rig.steer_states(), [(SteerState::TakenBack, None)]);
    assert!(!rig.root.path().join("drafts/d1/f1").exists());
}

#[tokio::test]
async fn an_answer_the_driver_never_got_still_counts() {
    for (how, marks) in [
        ("skipped", STAYS),
        ("ran out", TAKEN_BACK),
        ("lost", TAKEN_BACK),
    ] {
        let (rig, _) = Rig::after_one_with("a pineapple").await;
        let question = rig.is_asked(true, &[]).await;
        rig.script.fail("reply", "no pipe");
        assert!(rig.picks(&question, edit()).await.is_err());
        let open = rig.look().await.requests;
        let ids: Vec<_> = open.iter().filter_map(Request::id).collect();
        assert_eq!(ids, [&*question.id], "{how}: the user can try again");
        match how {
            "skipped" => {
                rig.script.mend("reply");
                rig.picks(&question, Reply::Skip).await.unwrap();
                rig.ends_after(2, declined()).await;
            }
            "ran out" => {
                rig.emit(gone()).await;
                rig.ends_after(2, declined()).await;
            }
            _ => rig.ends_after(2, [exited("")]).await,
        }
        assert_eq!(rig.last_marks(), marks, "{how}");
    }
}

/// No page sends one. The driver takes none of them, so they give nothing back either.
#[tokio::test]
async fn an_answer_that_isnt_edit_alone_gives_nothing_back() {
    let answers = |answers: Value| -> Reply {
        serde_json::from_value(json!({ "type": "answer", "answers": answers })).unwrap()
    };
    let one = |labels: &[&str]| json!({ "questionId": "0", "labels": labels });
    let mut typed = one(&[EDIT_MESSAGE]);
    typed["text"] = json!("Hello");
    let mut elsewhere = one(&[EDIT_MESSAGE]);
    elsewhere["questionId"] = json!("1");
    for reply in [
        answers(json!([one(&[SWITCH, EDIT_MESSAGE])])),
        answers(json!([one(&[EDIT_MESSAGE]), one(&[SWITCH])])),
        answers(json!([typed])),
        answers(json!([elsewhere])),
    ] {
        let case = format!("{reply:?}");
        let (rig, _) = Rig::after_one_with("a pineapple").await;
        let question = rig.is_asked(true, &[]).await;
        rig.script.fail("reply", "that reply doesn't fit");
        assert!(rig.picks(&question, reply).await.is_err(), "{case}");
        rig.emit(gone()).await;
        rig.ends_after(2, declined()).await;
        assert_eq!(rig.last_marks(), STAYS, "{case}");
    }
    // Nor does Edit where it wasn't offered.
    let DriverEvent::Request { mut request } = asks_about(true, &[]) else {
        unreachable!()
    };
    assert!(takes_back(&request, &edit()));
    if let Request::Question(question) = &mut request {
        question.questions[0].options.truncate(1);
    }
    assert!(!takes_back(&request, &edit()));
}

/// Claude Code has given up waiting, and the user presses before anyone here knows of that.
#[tokio::test]
async fn an_edit_that_crosses_the_deadline_gives_the_message_back() {
    let (rig, _) = Rig::after_one_with("a pineapple").await;
    let question = rig.is_asked(true, &[]).await;
    // The actor doesn't run between these lines, and gets to the press first.
    rig.emit(gone()).await;
    let replied = rig.picks(&question, edit()).await;
    assert_eq!(replied.unwrap(), Replied::Sent);
    rig.ends_after(2, declined()).await;
    assert_eq!(rig.page.ended(2).await.1.as_deref(), Some("No pineapple"));
    assert_eq!(rig.last_marks(), TAKEN_BACK);
    assert_eq!(rig.went_to(), ["n1"]);
}

#[tokio::test]
async fn nothing_waiting_goes_out_after_a_flagged_message() {
    for how in ["edited", "skipped", "ran out", "not asked"] {
        let (rig, _) = Rig::after_one_with("a pineapple").await;
        for text in ["a", "b"] {
            assert_eq!(rig.later(text).await, Sent::Queued);
        }
        if how != "not asked" {
            let question = rig.is_asked(true, &[]).await;
            match how {
                "edited" => _ = rig.picks(&question, edit()).await.unwrap(),
                "skipped" => _ = rig.picks(&question, Reply::Skip).await.unwrap(),
                _ => rig.emit(gone()).await,
            }
        }
        let end = if how == "edited" {
            edited()
        } else {
            declined()
        };
        for event in end {
            rig.emit(event).await;
        }
        rig.page.ended(2).await;
        assert_eq!(rig.logged().paused, Some(Paused::Failed), "{how}");
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.waiting_texts(), ["a", "b"], "{how}");
        assert_eq!(rig.asks_so_far(), 2, "{how}");
        assert_eq!(rig.last_marks().2, how == "edited", "{how}");
    }
}

/// Its driver never had it, so nothing makes it go out but what the user does.
#[tokio::test]
async fn a_message_put_off_by_a_flagged_turn_waits_with_the_rest() {
    for how in ["edited", "skipped", "not asked", "sent now", "answered"] {
        let (rig, item_id) = Rig::that_overtakes().await;
        assert_eq!(rig.later("rest").await, Sent::Queued);
        if how == "answered" {
            // As after any other turn of Claude's own.
            rig.emit(turn_done(Outcome::Done)).await;
            let (text, _) = rig.history(2).await;
            assert!(text.contains("two"), "{text}");
            continue;
        }
        if how != "not asked" {
            let question = rig.is_asked(false, &[&item_id]).await;
            assert_eq!(labels(&question), [SWITCH, EDIT_MESSAGE]);
            if how == "sent now" {
                let id = rig.logged().queue[0].id.clone();
                rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
            }
            let reply = if how == "skipped" {
                Reply::Skip
            } else {
                edit()
            };
            rig.picks(&question, reply).await.unwrap();
        }
        // The one before was that of "two", which made way.
        let (closed, turns) = (rig.closed(), rig.logged().turns.len());
        for event in declined() {
            rig.emit(event).await;
        }
        rig.page.ended(3).await;
        if how == "sent now" {
            let (text, _) = rig.history(2).await;
            assert!(text.contains("two"), "{text}");
            assert_eq!(rig.waiting_texts(), ["rest"]);
            continue;
        }
        let is_over = || {
            let is_idle = rig.page.phases().last() == Some(&Phase::Idle);
            (is_idle || rig.logged().turns.len() > turns).then_some(())
        };
        super::super::until(&rig.page.changed, "what follows", is_over).await;
        assert_eq!(rig.waiting_texts(), ["two", "rest"], "{how}");
        assert_eq!(rig.logged().paused, Some(Paused::Failed), "{how}");
        assert_eq!(rig.asks_so_far(), 1, "{how}");
        if how != "edited" {
            // An edit closes it to go back to before the message.
            assert_eq!(rig.closed(), closed, "{how}");
        }
    }

    // Its driver has this one, and goes on with it.
    for skips in [true, false] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        rig.started("two").await;
        rig.look().await;
        rig.emit(cli_turn(Some("woke"))).await;
        rig.look().await;
        if skips {
            let question = rig.is_asked(false, &[]).await;
            rig.picks(&question, Reply::Skip).await.unwrap();
        }
        for event in declined() {
            rig.emit(event).await;
        }
        rig.page.ended(3).await;
        rig.look().await;
        let shown = rig.logged();
        let last = shown.turns.last().unwrap();
        assert_eq!((&*last.prompt.text, last.outcome), ("two", None));
        assert_eq!((shown.queue.len(), rig.asks_so_far()), (0, 2));
        assert_eq!(rig.closed(), 0);
    }

    // Nobody knows by the end of that turn whether its driver takes this one.
    for takes in [true, false] {
        let rig = Rig::that_goes_back().await;
        rig.turned("one").await;
        let _sending = rig.on_its_way().await;
        rig.emit(cli_turn(Some("woke"))).await;
        for event in declined() {
            rig.emit(event).await;
        }
        rig.page.ended(3).await;
        if !takes {
            rig.script.fail("startTurn", "busy");
        }
        rig.script.release("startTurn");
        rig.look().await;
        let shown = rig.logged();
        let last = &shown.turns.last().unwrap().prompt.text;
        assert_eq!(last == "two", takes);
        assert_eq!(rig.waiting_texts().len(), usize::from(!takes));
        assert_eq!(shown.paused, (!takes).then_some(Paused::Failed));
        assert_eq!(rig.asks_so_far(), 2);
    }
}

/// One turn of Claude's own put it off and ended well, and only the next one is flagged.
#[tokio::test]
async fn a_message_stays_put_off_until_it_starts() {
    for how in [
        "edited",
        "skipped",
        "ran out",
        "not asked",
        "sent now",
        "sent now between",
        "answered",
    ] {
        let (rig, _) = Rig::that_overtakes().await;
        assert_eq!(rig.later("rest").await, Sent::Queued);
        let item_id = rig.steered("more").await;
        let send_now = || async {
            let id = rig.logged().queue[0].id.clone();
            rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
        };
        rig.emit(done_holding(&[&item_id])).await;
        rig.page.ended(3).await;
        rig.page.phase(Phase::Starting).await;
        assert_eq!(rig.waiting_texts(), ["two", "rest"], "{how}");
        if how == "sent now between" {
            send_now().await;
        }
        rig.emit(started_with(&[&item_id])).await;
        rig.look().await;
        if ["edited", "skipped", "ran out", "sent now"].contains(&how) {
            let question = rig.is_asked(false, &[&item_id]).await;
            if how == "sent now" {
                send_now().await;
            }
            match how {
                "edited" | "sent now" => _ = rig.picks(&question, edit()).await.unwrap(),
                "skipped" => _ = rig.picks(&question, Reply::Skip).await.unwrap(),
                _ => rig.emit(gone()).await,
            }
        }
        if how == "answered" {
            rig.emit(turn_done(Outcome::Done)).await;
        } else {
            for event in declined() {
                rig.emit(event).await;
            }
        }
        rig.page.ended(4).await;
        if how == "answered" || how.starts_with("sent now") {
            let (text, _) = rig.history(2).await;
            assert!(text.contains("two"), "{how}: {text}");
            assert_eq!(rig.waiting_texts(), ["rest"], "{how}");
            continue;
        }
        rig.rests_with(&["two", "rest"], 1, how).await;
    }
}

/// The user moves another one in front, and Claude overtakes that one too.
#[tokio::test]
async fn more_than_one_message_can_be_put_off() {
    let (rig, _) = Rig::that_overtakes().await;
    assert_eq!(rig.later("three").await, Sent::Queued);
    let queue = rig.logged().queue;
    let (id, before_id) = (queue[1].id.clone(), Some(queue[0].id.clone()));
    let moves = QueueOp::Move { id, before_id };
    rig.handle.queue(moves).await.unwrap();
    let gate = Arc::new(Semaphore::new(0));
    rig.host.world(|world| {
        world.instructed_for = None;
        world.prepare_gate = Some(Arc::clone(&gate));
    });
    rig.emit(turn_done(Outcome::Done)).await;
    rig.is_preparing().await;
    assert_eq!(rig.waiting_texts(), ["two"]);
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    gate.add_permits(9);
    for event in declined() {
        rig.emit(event).await;
    }
    rig.page.ended(5).await;
    rig.rests_with(&["three", "two"], 1, "both").await;
    // Only the first of the queue can start, so the other one shows itself now.
    let id = rig.logged().queue[0].id.clone();
    rig.handle.queue(QueueOp::Remove { id }).await.unwrap();
    rig.look().await;
    rig.rests_with(&["two"], 1, "the other").await;
}

/// A message that waits behind another call, as whoever sent it has it.
type Sending = tokio::task::JoinHandle<AppResult<Sent>>;

impl Rig {
    /// The turn "a pineapple" runs, with a change of the effort on its way. With `is_paused`,
    /// "rest" waits since the turn before, which failed.
    async fn that_changes(
        is_paused: bool,
    ) -> (Self, String, tokio::task::JoinHandle<ConfigureResult>) {
        let rig = Self::that_goes_back().await;
        rig.started("one").await;
        if is_paused {
            assert_eq!(rig.later("rest").await, Sent::Queued);
        }
        let outcome = if is_paused {
            Outcome::Failed
        } else {
            Outcome::Done
        };
        rig.ends_after(1, [turn_done(outcome)]).await;
        let paused = is_paused.then_some(Paused::Failed);
        assert_eq!(rig.logged().paused, paused);
        let turn = rig.started("a pineapple").await;
        rig.script.hold("configure");
        let change = rig.change(json!({ "effort": "low" }));
        rig.configured(1).await;
        (rig, turn, change)
    }

    /// Sends `prompt` into the turn, where it waits for the call that is under way.
    async fn sends_behind_it(&self, prompt: Prompt, draft_id: Option<&str>) -> Sending {
        let (handle, sent) = (self.handle.clone(), prompt.clone());
        let draft_id = draft_id.map(str::to_string);
        let sending =
            tokio::spawn(async move { handle.send(sent, Delivery::Steer, draft_id).await });
        let is_it = |event: &SessionEvent| match event {
            SessionEvent::ItemUpserted {
                item: Item::Steer { prompt: of, .. },
                ..
            } => (*of == prompt).then_some(()),
            _ => None,
        };
        self.page.see("the message", 1, is_it).await;
        sending
    }

    async fn is_open(&self, question: &Question) -> bool {
        let open = self.look().await.requests;
        open.iter()
            .any(|request| request.id() == Some(&*question.id))
    }
}

/// Once the call ahead of it is over it would go out, and end the question.
#[tokio::test]
async fn a_message_that_waits_for_a_call_goes_back_when_the_question_comes() {
    for is_paused in [false, true] {
        for how in ["edited", "skipped", "switched"] {
            let case = format!("{how}, paused: {is_paused}");
            let (rig, _, change) = Rig::that_changes(is_paused).await;
            let sending = rig.sends_behind_it(plain_prompt("more"), None).await;
            let question = rig.is_asked(true, &[]).await;
            let rest: &[&str] = if is_paused { &["rest"] } else { &[] };
            let waiting = [&["more"], rest].concat();
            assert_eq!(rig.waiting_texts(), waiting, "{case}");
            let returned = [(SteerState::Returned, None)];
            assert_eq!(rig.steer_states(), returned, "{case}");
            let sent = tokio::time::timeout(HANG_GUARD, sending).await;
            let sent = sent.expect("the message is answered").unwrap();
            assert_eq!(sent.unwrap(), Sent::Queued, "{case}");

            // The call that was ahead of it ends as ever, and nothing follows it.
            rig.script.release("configure");
            assert_eq!(change.await.unwrap().now, ["effort"], "{case}");
            assert!(rig.is_open(&question).await, "{case}");
            assert_eq!(rig.steer_calls(), 0, "{case}");

            let reply = match how {
                "edited" => edit(),
                "skipped" => Reply::Skip,
                _ => picked(SWITCH),
            };
            rig.picks(&question, reply).await.unwrap();
            if how == "switched" {
                rig.emit(DriverEvent::NotWithheld).await;
                rig.emit(turn_done(Outcome::Done)).await;
                let (text, _) = rig.history(3).await;
                assert_eq!(text.lines().next(), Some("more"), "{case}");
                assert_eq!(rig.waiting_texts(), rest, "{case}");
                let last = rig.logged().turns.pop().unwrap();
                assert_eq!(last.trigger, Trigger::Queue, "{case}");
            } else {
                let end = if how == "edited" {
                    edited()
                } else {
                    declined()
                };
                rig.ends_after(2, end).await;
                rig.rests_with(&waiting, 2, &case).await;
            }
            assert_eq!(rig.steer_calls(), 0, "{case}");
        }
    }
}

/// With the other calls where they were. In the queue before it is marked, and that before the
/// question is there.
#[tokio::test]
async fn messages_that_go_back_when_the_question_comes_keep_their_order() {
    let (rig, turn, change) = Rig::that_changes(true).await;
    rig.emit(tool("t", "running")).await;
    rig.emit(approval("r", None)).await;
    rig.look().await;
    let first = rig.sends_behind_it(plain_prompt("first"), None).await;
    let (handle, id) = (rig.handle.clone(), format!("{turn}/t"));
    let stopping = tokio::spawn(async move { handle.stop_item(id).await });
    let second = rig.sends_behind_it(plain_prompt("second"), None).await;
    let (handle, id) = (rig.handle.clone(), format!("{turn}/r"));
    let yes = Reply::Approve {
        option_id: "yes".into(),
    };
    let replying = tokio::spawn(async move { handle.reply(id, yes).await });
    rig.look().await;
    let question = rig.is_asked(true, &[]).await;
    assert_eq!(rig.waiting_texts(), ["first", "second", "rest"]);
    for sending in [first, second] {
        assert_eq!(sending.await.unwrap().unwrap(), Sent::Queued);
    }
    let lines = rig.lines();
    let at = |is: &dyn Fn(&Value) -> bool| lines.iter().rposition(is).unwrap();
    let queue = at(&|line| line["kind"] == "queueChanged");
    let is_returned = |line: &Value| line["item"]["state"] == "returned";
    let marked = lines.iter().position(is_returned).unwrap();
    let asked = at(&|line| line["kind"] == "requestOpened");
    assert!(queue < marked && at(&is_returned) < asked, "{lines:?}");
    // Right behind the queue, before either is marked.
    let after = rig.crashed(queue + 1).await;
    after.configure(json!({ "pinned": true })).await.unwrap();
    assert_eq!(after.waiting_texts(), ["first", "second", "rest"]);

    rig.script.release("configure");
    change.await.unwrap();
    stopping.await.unwrap().unwrap();
    assert_eq!(replying.await.unwrap().unwrap(), Replied::Sent);
    assert!(rig.is_open(&question).await);
    let names = rig.script.names();
    let from = names.iter().position(|name| *name == "configure").unwrap();
    assert_eq!(names[from..], ["configure", "stopItem", "reply"]);
}

/// The queue would give it to an agent it wasn't for.
#[tokio::test]
async fn a_message_goes_back_to_its_sender_when_another_agent_is_picked() {
    let (rig, _, _change) = Rig::that_changes(false).await;
    with_draft(&rig);
    let mut prompt = plain_prompt("more");
    let file = json!({ "id": "f1", "name": "a.png", "mime": "image/png", "bytes": 4 });
    prompt.attachments = vec![serde_json::from_value(file).unwrap()];
    let sending = rig.sends_behind_it(prompt, Some("d1")).await;
    assert!(!rig.root.path().join("drafts/d1/f1").exists());
    // Its answer can wait for the change that is under way.
    let codex = rig.change(json!({ "agent": "codex" }));
    rig.changed(1, |patch| patch.agent).await;
    let question = rig.is_asked(true, &[]).await;
    let sent = tokio::time::timeout(HANG_GUARD, sending).await;
    let sent = sent.expect("the message is answered").unwrap();
    assert_eq!(
        sent.unwrap_err().to_string(),
        "Claude didn't read this, so it came back to you."
    );
    assert!(rig.root.path().join("drafts/d1/f1").exists());
    assert_eq!(rig.steer_states(), [(SteerState::Returned, None)]);
    rig.script.release("configure");
    codex.await.unwrap();
    assert!(rig.is_open(&question).await);
    assert_eq!(rig.waiting_texts(), Vec::<String>::new());
    assert_eq!(rig.steer_calls(), 0);
}

/// The answer didn't reach the driver. Once "Switch" or Skip is on its way a message goes into the
/// turn again, behind it; once "Edit the message" is, it waits in the queue from the start.
#[tokio::test]
async fn a_message_behind_an_answer_goes_back_when_the_question_opens_again() {
    for (how, reply) in [
        ("switched", picked(SWITCH)),
        ("skipped", Reply::Skip),
        ("edited", edit()),
    ] {
        let (rig, _) = Rig::after_one_with("a pineapple").await;
        let question = rig.is_asked(true, &[]).await;
        rig.script.hold("reply");
        let (handle, id) = (rig.handle.clone(), question.id.clone());
        let replying = tokio::spawn(async move { handle.reply(id, reply).await });
        rig.script.called("reply", 1).await;
        let sending = if how == "edited" {
            assert_eq!(rig.send("more").await, Sent::Queued);
            None
        } else {
            Some(rig.sends_behind_it(plain_prompt("more"), None).await)
        };
        rig.script.fail("reply", "no pipe");
        rig.script.release("reply");
        assert!(replying.await.unwrap().is_err(), "{how}");
        assert!(rig.is_open(&question).await, "{how}");
        assert_eq!(rig.steer_calls(), 0, "{how}");
        assert_eq!(rig.waiting_texts(), ["more"], "{how}");
        if let Some(sending) = sending {
            assert_eq!(sending.await.unwrap().unwrap(), Sent::Queued, "{how}");
            let returned = [(SteerState::Returned, None)];
            assert_eq!(rig.steer_states(), returned, "{how}");
        }

        rig.script.mend("reply");
        rig.script.release("reply");
        rig.picks(&question, edit()).await.unwrap();
        rig.ends_after(2, edited()).await;
        rig.rests_with(&["more"], 2, how).await;
        assert_eq!(rig.steer_calls(), 0, "{how}");
    }
}

/// What its driver has is Claude Code's by then.
#[tokio::test]
async fn a_message_on_its_way_stays_when_the_question_comes() {
    let (rig, _) = Rig::after_one_with("a pineapple").await;
    rig.script.hold("steer");
    let first = rig.sends_behind_it(plain_prompt("first"), None).await;
    rig.script.called("steer", 1).await;
    let second = rig.sends_behind_it(plain_prompt("second"), None).await;
    rig.is_asked(true, &[]).await;
    let states = [(SteerState::Sent, None), (SteerState::Returned, None)];
    assert_eq!(rig.steer_states(), states);
    assert_eq!(rig.waiting_texts(), ["second"]);
    rig.script.release("steer");
    assert_eq!(first.await.unwrap().unwrap(), Sent::Steered);
    assert_eq!(second.await.unwrap().unwrap(), Sent::Queued);
    rig.look().await;
    assert_eq!(rig.steer_calls(), 1);
}

/// Its driver was still reading its files when the question came.
#[tokio::test]
async fn a_message_that_the_driver_refuses_goes_back_to_the_queue() {
    let (rig, _) = Rig::after_one_with("a pineapple").await;
    rig.script.hold("steer");
    let sending = rig.sends_behind_it(plain_prompt("more"), None).await;
    rig.script.called("steer", 1).await;
    let question = rig.is_asked(true, &[]).await;
    rig.script.fail("steer", "it was flagged");
    rig.script.release("steer");
    assert_eq!(sending.await.unwrap().unwrap(), Sent::Queued);
    assert!(rig.is_open(&question).await);
    assert_eq!(rig.steer_states(), [(SteerState::Returned, None)]);
    assert_eq!(rig.waiting_texts(), ["more"]);
    assert_eq!(rig.steer_calls(), 1);
}

/// Claude Code takes the question back as soon as anything new comes in.
#[tokio::test]
async fn a_new_message_waits_while_the_question_stands() {
    let (rig, _) = Rig::after_one_with("a pineapple").await;
    let question = rig.is_asked(true, &[]).await;
    assert_eq!(rig.send("a").await, Sent::Queued);
    assert_eq!(rig.send("b").await, Sent::Queued);
    let id = rig.logged().queue[1].id.clone();
    rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
    rig.picks(&question, edit()).await.unwrap();
    assert_eq!(rig.send("c").await, Sent::Queued, "the turn ends now");
    assert_eq!(rig.steer_calls(), 0);
    for event in edited() {
        rig.emit(event).await;
    }
    let (text, _) = rig.history(3).await;
    assert_eq!(text.lines().next(), Some("b"), "{text}");
    assert_eq!(rig.waiting_texts(), ["a", "c"]);
    assert_eq!(rig.logged().paused, Some(Paused::Failed));

    // One that goes past the paused queue waits as well, with the rest once that turn failed too.
    let question = rig.is_asked(true, &[]).await;
    assert_eq!(rig.send("d").await, Sent::Queued);
    rig.picks(&question, edit()).await.unwrap();
    rig.ends_after(3, edited()).await;
    assert_eq!(rig.waiting_texts(), ["d", "a", "c"]);
    assert_eq!((rig.asks_so_far(), rig.steer_calls()), (3, 0));

    // Claude goes on, so it reads what comes.
    let (rig, _) = Rig::after_one_with("a pineapple").await;
    let question = rig.is_asked(true, &[]).await;
    assert_eq!(rig.send("a").await, Sent::Queued);
    rig.picks(&question, picked(SWITCH)).await.unwrap();
    rig.steered("b").await;
}

#[tokio::test]
async fn a_restart_closes_the_question() {
    for quits in [false, true] {
        let (rig, _) = Rig::after_one_with("a pineapple").await;
        assert_eq!(rig.later("a").await, Sent::Queued);
        let question = rig.is_asked(true, &[]).await;
        let after = match quits {
            true => rig.over_again().await,
            false => rig.crashed(usize::MAX).await,
        };
        // As the page has it before anything is done here.
        let page = Box::new(TestPage::new());
        let shown = after.handle.open(2, page).await.unwrap().turns.pop();
        let shown = shown.and_then(|turn| turn.error);
        assert_eq!(shown.as_deref(), Some(OURS), "shown, quits: {quits}");
        after.configure(json!({ "effort": "low" })).await.unwrap();
        let logged = after.logged();
        assert!(logged.requests.is_empty(), "{:?}", logged.requests);
        if !quits {
            assert_eq!(closed_by(&after.page), [(question.id, ClosedBy::Lost)]);
        }
        assert_eq!(after.last_marks(), STAYS, "quits: {quits}");
        assert_eq!(after.last_error().as_deref(), Some(OURS), "quits: {quits}");
        assert_eq!(after.waiting_texts(), ["a"], "quits: {quits}");
        assert!(logged.paused.is_some(), "quits: {quits}");
        assert_eq!(after.asks_so_far(), 2, "quits: {quits}");
    }
}

#[tokio::test]
async fn a_copy_that_ends_before_or_behind_it() {
    let whole = format!("{}\n\n{}", one_with(""), line_of(2));
    for (kind, is_before) in [
        (ForkKind::Fork, true),
        (ForkKind::Fork, false),
        (ForkKind::Side, true),
        (ForkKind::Side, false),
    ] {
        let (rig, one, two) = Rig::that_holds(1).await;
        rig.goes_back_to("c2");
        let id = rig.steer_ids().remove(0);
        rig.edits(false, &[&id], 2).await;
        assert_eq!(rig.went_to(), ["n1"]);
        let at = is_before.then_some(one);
        let case = format!("{kind:?}, before: {is_before}");
        let forked = match kind {
            ForkKind::Fork => rig.handle.fork(at).await.unwrap(),
            _ => rig.handle.side(at).await.unwrap(),
        };
        let steer = match is_before {
            true => (SteerState::Returned, None),
            false => (SteerState::TakenBack, Some(two)),
        };
        assert_eq!(steers_in(&forked.turns), [steer], "{case}");
        if kind == ForkKind::Fork {
            let Call::Fork { after } = rig.script.called("fork", 1).await else {
                unreachable!()
            };
            assert_eq!(after.as_deref(), Some("n1"), "{case}");
        }
        let told = rig.copied(forked, kind, Agent::Codex).await;
        let expected = if is_before { &one_with("") } else { &whole };
        assert_eq!(&told, expected, "{case}");
    }
}
