//! Which settings the pages are told that they wait for the next turn.

use super::changes::{linear, to};
use super::*;
use Step::*;

const LEVEL: &[&str] = &["permission"];
const NONE: &[&str] = &[];

impl TestPage {
    /// What each `NextTurnChanged` said.
    fn told_marks(&self) -> Vec<Vec<String>> {
        let told = self.events().into_iter().filter_map(|(seq, event)| {
            let SessionEvent::NextTurnChanged { next_turn } = event else {
                return None;
            };
            assert_eq!(seq, None, "it isn't logged");
            Some(next_turn)
        });
        told.collect()
    }
}

impl Rig {
    /// The marks as a page finds them that opens the session now, and as the one that was there
    /// before was told.
    async fn found_marks(&self) -> Vec<String> {
        let page = Box::new(TestPage::new());
        let found = self.handle.open(98, page).await.unwrap().next_turn;
        let mut told = vec![Vec::new()];
        told.extend(self.page.told_marks());
        assert!(told.windows(2).all(|two| two[0] != two[1]), "{told:?}");
        assert_eq!(told.last(), Some(&found));
        found
    }

    /// The same once everything that was emitted before has been taken in. Its marker says that
    /// the connection stays open between two turns.
    pub(super) async fn marks(&self, expected: &[&str]) {
        self.look().await;
        assert_eq!(self.found_marks().await, expected);
    }

    /// Waits until the page that was there all along is told these marks last. Nothing else is
    /// asked of the session meanwhile: whoever opens a page makes it look at its marks again.
    pub(super) async fn told_last(&self, expected: &[&str]) {
        let is_told = || {
            let told = self.page.told_marks();
            told.last()
                .is_some_and(|last| *last == expected)
                .then_some(())
        };
        until(&self.page.changed, "the marks", is_told).await;
    }

    pub(super) fn change(&self, patch: Value) -> tokio::task::JoinHandle<ConfigureResult> {
        let handle = self.handle.clone();
        let patch = serde_json::from_value(patch).unwrap();
        tokio::spawn(async move {
            let configured = tokio::time::timeout(HANG_GUARD, handle.configure(patch));
            configured.await.expect("the change is answered").unwrap()
        })
    }

    /// Waits until the record has the `times`th change of a field that `found` reads.
    pub(super) async fn changed<T>(
        &self,
        times: usize,
        found: impl Fn(&SessionPatch) -> Option<T>,
    ) {
        let logged = |event: &SessionEvent| match event {
            SessionEvent::SessionPatched { patch } => found(patch).map(|_| ()),
            _ => None,
        };
        self.page.see("the change", times, logged).await;
    }

    async fn prepared_slowly(&self) -> Arc<Semaphore> {
        let gate = Arc::new(Semaphore::new(0));
        let world = Some(Arc::clone(&gate));
        self.host.world(|w| w.prepare_gate = world);
        gate
    }

    /// The agent has said something in the turn that runs.
    pub(super) async fn heard(&self) {
        self.emit(text(&new_id(), "hm", true)).await;
    }

    /// A session of `agent`'s, which has read nothing yet.
    pub(super) async fn of(agent: Agent, shape: Shape) -> Self {
        let mut rig = Self::new(shape).await;
        let mut conversations = rig.logged().record.conversations;
        let own = Conversation {
            id: new_id(),
            ..conversations[&Agent::Claude].clone()
        };
        rig.script = Script::register(&own.id);
        conversations.insert(agent, own);
        let patch = SessionPatch {
            agent: Some(agent),
            conversations: Some(conversations),
            ..SessionPatch::default()
        };
        rig.write_as_another(SessionEvent::SessionPatched { patch })
            .await;
        rig
    }

    /// The agent reads a first message, and the connection is closed after its turn.
    pub(super) async fn reads_one_and_closes(&self) {
        self.started("one").await;
        let (id, replaces) = ("c1".to_string(), false);
        self.emit(DriverEvent::NativeId { id, replaces }).await;
        self.heard().await;
        self.finish(1).await;
        self.close().await;
    }

    /// Sends the second message, and the CLI begins a turn of its own while the connection for it
    /// still opens.
    pub(super) async fn overtaken_while_it_opens(&self) {
        self.script.hold("open");
        self.send_and_forget("two");
        self.script.called("open", 2).await;
        self.emit(cli_turn(None)).await;
        self.look().await;
    }

    /// The connection is open now.
    pub(super) async fn opens_at_last(&self) {
        let before = self.page.count("connectionChanged");
        self.script.release("open");
        let opened = |event: &SessionEvent| {
            matches!(event, SessionEvent::ConnectionChanged { .. }).then_some(())
        };
        self.page.see("the connection", before + 1, opened).await;
    }

    /// The user stops the turn before its agent says anything.
    pub(super) async fn stops_unread(&self, times: usize) {
        self.handle.stop().await.unwrap();
        self.emit(turn_done(Outcome::Stopped)).await;
        self.page.ended(times).await;
        self.page.phase(Phase::Idle).await;
    }

    /// The user stops the turn, and its driver says that the agent never got the message.
    async fn stops_given_back(&self, times: usize) {
        self.handle.stop().await.unwrap();
        self.emit(DriverEvent::TurnDone {
            outcome: Outcome::Stopped,
            error: None,
            usage: None,
            cost_usd: None,
            held_steers: Vec::new(),
            unread: true,
        })
        .await;
        self.page.ended(times).await;
        self.page.phase(Phase::Idle).await;
    }

    /// Whether the `times`th message brings instructions, and what the last ones were for.
    async fn brings(&self, times: usize) -> (bool, Option<(Access, Option<ResearchStyle>)>) {
        let call = self.script.called("startTurn", times).await;
        let Call::StartTurn { instructions, .. } = call else {
            unreachable!()
        };
        let switched = self.host.world(|world| world.switched_to);
        (instructions.is_some(), switched)
    }

    /// The level of the newest turn, as its record says it.
    async fn last_level(&self) -> Permission {
        self.look().await.turns.last().unwrap().permission
    }

    /// How many connections were opened.
    fn opens(&self) -> usize {
        let names = self.script.names();
        names.iter().filter(|name| **name == "open").count()
    }
}

fn names(live: ConfigureResult) -> (Vec<String>, Vec<String>) {
    (live.now, live.next_turn)
}

#[derive(Debug, Clone, Copy)]
enum Step {
    /// The user picks a level, and the driver says this of it. `REOPEN` it says again when the
    /// next message starts, unless another `Pick` came by then.
    Pick(Applied, &'static str),
    /// The driver gives no answer.
    Fails(&'static str),
    /// A turn of ours, which the agent has begun to work on.
    Send,
    /// One that it has said nothing of yet.
    SendUnheard,
    /// The CLI begins a turn by itself.
    Cli,
    /// The running turn ends well. One that waits behind it runs next.
    Ends,
    Marked,
    Unmarked,
}

const NEXT: Applied = Applied::NextTurn;
const NOW: Applied = Applied::Now;
const PART: Applied = Applied::InPart;
const REOPEN: Applied = Applied::Reopen;

/// In a session whose running turn began at `askAll`.
async fn after(case: &str, steps: &[Step]) {
    let rig = Rig::new(EDIT).await;
    rig.configure(to("askAll")).await.unwrap();
    rig.started("one").await;
    rig.heard().await;
    rig.marks(NONE).await;
    let mut reopens = false;
    for (at, step) in steps.iter().enumerate() {
        let case = format!("{case}, step {at}: {step:?}");
        match *step {
            Pick(applied, level) => {
                rig.script.set_applied(applied);
                let told = rig.configure(to(level)).await.unwrap();
                if applied != NOW {
                    assert!(told.now.is_empty(), "{case}");
                }
                reopens = applied == REOPEN;
                if !reopens {
                    rig.script.set_applied(NEXT);
                }
            }
            Fails(level) => {
                rig.script.fail("configure", "no answer");
                let told = rig.configure(to(level)).await.unwrap();
                assert!(told.now.is_empty(), "{case}");
                rig.script.mend("configure");
            }
            Send | SendUnheard => {
                rig.page.phase(Phase::Idle).await;
                let opens = rig.opens() + usize::from(std::mem::take(&mut reopens));
                rig.started("on").await;
                assert_eq!(rig.opens(), opens, "{case}: connections");
                rig.script.set_applied(NEXT);
                if matches!(step, Send) {
                    rig.heard().await;
                }
            }
            Cli => {
                rig.emit(cli_turn(None)).await;
                let now = rig.look().await;
                assert_eq!(now.phase, Phase::Running, "{case}");
                let began = now.turns.iter().any(|turn| {
                    turn.trigger == Trigger::Agent && turn.outcome.is_none() && !turn.hidden
                });
                assert!(began, "{case}");
            }
            Ends => {
                let ended = rig.page.count("turnEnded");
                rig.emit(turn_done(Outcome::Done)).await;
                rig.page.ended(ended + 1).await;
            }
            Marked | Unmarked => {
                rig.look().await;
                let expected = if matches!(step, Marked) { LEVEL } else { NONE };
                assert_eq!(rig.found_marks().await, expected, "{case}");
            }
        }
    }
}

/// The message was sent at `askAll`, and the CLI's own turn began before it.
const BEHIND: [Step; 3] = [Ends, SendUnheard, Cli];

#[tokio::test]
async fn a_waiting_level_is_marked_until_a_turn_of_ours_has_it() {
    after(
        "through turns that the CLI begins",
        &[
            Pick(NEXT, "full"),
            Marked,
            Ends,
            Marked,
            Cli,
            Marked,
            Ends,
            Marked,
            Cli,
            Marked,
            Ends,
            Marked,
            Send,
            Unmarked,
            Ends,
            Unmarked,
        ],
    )
    .await;
    after(
        "picked in such a turn",
        &[
            Ends,
            Cli,
            Pick(NEXT, "full"),
            Marked,
            Ends,
            Marked,
            Cli,
            Marked,
            Ends,
            Marked,
            Send,
            Unmarked,
        ],
    )
    .await;
    after(
        "ours waits behind one",
        &[
            Pick(NEXT, "full"),
            Ends,
            SendUnheard,
            Unmarked,
            Cli,
            Marked,
            Ends,
            Unmarked,
        ],
    )
    .await;
    after(
        "picked between two turns",
        &[
            Ends,
            Pick(NEXT, "full"),
            Marked,
            Cli,
            Marked,
            Ends,
            Marked,
            Send,
            Unmarked,
        ],
    )
    .await;
    after(
        "picked for a new connection",
        &[
            Pick(REOPEN, "full"),
            Marked,
            Ends,
            Marked,
            Send,
            Unmarked,
            Ends,
            Unmarked,
        ],
    )
    .await;
}

#[tokio::test]
async fn a_mark_is_measured_against_what_the_turn_has_by_now() {
    after(
        "another came into force since it began",
        &[
            Pick(NOW, "full"),
            Unmarked,
            Pick(NEXT, "askAll"),
            Marked,
            Pick(NEXT, "full"),
            Unmarked,
        ],
    )
    .await;
    after(
        "only since that turn",
        &[
            Pick(NOW, "full"),
            Pick(NEXT, "askAll"),
            Marked,
            Ends,
            Send,
            Unmarked,
            Pick(NEXT, "full"),
            Marked,
        ],
    )
    .await;
    after(
        "in a turn of the CLI's own",
        &[
            Ends,
            Cli,
            Pick(NOW, "full"),
            Unmarked,
            Pick(NEXT, "askAll"),
            Marked,
        ],
    )
    .await;
    after(
        "taken back",
        &[
            Pick(NEXT, "full"),
            Marked,
            Pick(NEXT, "askAll"),
            Unmarked,
            Pick(NEXT, "full"),
            Marked,
            Pick(NOW, "askAll"),
            Unmarked,
            Ends,
            Unmarked,
        ],
    )
    .await;
    after(
        "at rest, for what is open",
        &[
            Ends,
            Pick(NOW, "full"),
            Unmarked,
            Pick(NEXT, "askAll"),
            Marked,
            Pick(NEXT, "full"),
            Unmarked,
        ],
    )
    .await;
}

/// It is what a turn that the CLI begins would have, although the driver took the change.
#[tokio::test]
async fn a_level_picked_again_after_its_turn_still_waits() {
    after(
        "the same twice",
        &[
            Pick(NEXT, "full"),
            Ends,
            Marked,
            Pick(NEXT, "full"),
            Marked,
            Cli,
            Marked,
            Pick(NEXT, "full"),
            Marked,
        ],
    )
    .await;
}

#[tokio::test]
async fn a_level_that_nobody_confirmed_is_marked_until_one_is_sure() {
    for goes_wrong in [Pick(PART, "full"), Fails("full")] {
        after(
            "whatever is picked after it",
            &[
                goes_wrong,
                Marked,
                Pick(REOPEN, "askAll"),
                Marked,
                Pick(NEXT, "full"),
                Marked,
                Pick(NEXT, "askAll"),
                Marked,
                Ends,
                Marked,
                Send,
                Unmarked,
                Pick(NEXT, "full"),
                Marked,
                Pick(NEXT, "askAll"),
                Unmarked,
            ],
        )
        .await;
        after(
            "in force at once",
            &[goes_wrong, Marked, Pick(NOW, "askAll"), Unmarked],
        )
        .await;
        for way_back in [
            Pick(PART, "askAll"),
            Fails("askAll"),
            Pick(REOPEN, "askAll"),
        ] {
            after(
                "between two turns",
                &[
                    Ends, goes_wrong, Marked, way_back, Marked, Cli, Marked, Ends, Marked, Send,
                    Unmarked, Ends, Unmarked,
                ],
            )
            .await;
        }
        after(
            "a second one that went wrong takes nothing back",
            &[goes_wrong, Fails("askAll"), Marked, Ends, Marked],
        )
        .await;
    }
}

/// What was told in part was the very level the turn has.
#[tokio::test]
async fn a_failed_way_back_to_what_the_turn_has_leaves_no_mark() {
    for way_back in [Pick(PART, "askAll"), Fails("askAll")] {
        after(
            "the first one never came into force",
            &[Pick(NEXT, "full"), Marked, way_back, Unmarked],
        )
        .await;
    }
}

#[tokio::test]
async fn a_turn_whose_message_was_sent_before_the_pick_doesnt_end_the_mark() {
    let picked = [BEHIND.as_slice(), &[Pick(NEXT, "full"), Marked, Ends]].concat();
    let and = |more: &[Step]| [picked.as_slice(), more].concat();
    after(
        "the one after it does",
        &and(&[Marked, Ends, Marked, Send, Unmarked]),
    )
    .await;
    after(
        "taken back",
        &and(&[Marked, Pick(NEXT, "askAll"), Unmarked]),
    )
    .await;
    after(
        "another one",
        &and(&[
            Pick(NEXT, "editFreely"),
            Marked,
            Ends,
            Marked,
            Send,
            Unmarked,
        ]),
    )
    .await;

    let told_now = [
        Pick(NOW, "editFreely"),
        Unmarked,
        Fails("askAll"),
        Marked,
        // Its record says askAll, and so does the session's.
        Ends,
        Marked,
        Ends,
        Marked,
        Send,
        Unmarked,
    ];
    after(
        "what was in force before it began",
        &[BEHIND.as_slice(), &told_now].concat(),
    )
    .await;

    // Ours was sent at askAll too, and may have been told otherwise since.
    let failed = [
        Fails("full"),
        Marked,
        Pick(NEXT, "askAll"),
        Marked,
        Ends,
        Marked,
        Ends,
        Marked,
        Send,
        Unmarked,
    ];
    after(
        "one that nobody confirmed",
        &[BEHIND.as_slice(), &failed].concat(),
    )
    .await;
}

/// The driver takes the message only after the pick.
#[tokio::test]
async fn a_message_that_is_taken_late_keeps_its_own_level() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(NEXT);
    rig.script.hold("startTurn");
    rig.send_and_forget("two");
    rig.asked(2).await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    let pick = rig.change(to("full"));
    rig.changed(1, |patch| patch.permission).await;
    // On its way, so nothing is said of it yet.
    rig.marks(NONE).await;
    rig.script.release("startTurn");
    pick.await.unwrap();
    rig.marks(LEVEL).await;
    let has_both = |turn: &Turn| turn.trigger == Trigger::User && turn.outcome.is_none();
    assert!(rig.look().await.turns.iter().any(has_both), "it is behind");
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.marks(LEVEL).await;
    rig.finish(3).await;
    rig.marks(LEVEL).await;
    rig.script.release("startTurn");
    rig.started("three").await;
    rig.marks(NONE).await;
}

#[tokio::test]
async fn whoever_sends_the_next_turn_brings_what_waited() {
    for trigger in [
        Trigger::User,
        Trigger::Queue,
        Trigger::Continue,
        Trigger::Goal,
        Trigger::Schedule,
        Trigger::Asked,
        Trigger::Unknown,
    ] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.script.set_applied(NEXT);
        rig.configure(to("full")).await.unwrap();
        rig.finish(1).await;
        rig.marks(LEVEL).await;
        let sent = rig.handle.begin(plain_prompt("on"), trigger, false);
        sent.await.unwrap();
        rig.asked(2).await;
        rig.marks(NONE).await;
        rig.finish(2).await;
        rig.marks(NONE).await;
    }
}

/// A driver that takes a change only with the next turn never told the running one of it.
#[tokio::test]
async fn a_turn_the_cli_begins_is_recorded_at_the_older_level() {
    let older = Permission::EditFreely;
    for level in ["full", "askAll"] {
        for ends_first in [false, true] {
            let rig = Rig::new(EDIT).await;
            rig.script.set_applied(NEXT);
            rig.started("one").await;
            if ends_first {
                rig.finish(1).await;
            }
            let told = names(rig.configure(to(level)).await.unwrap());
            assert_eq!(told, (vec![], vec!["permission".to_string()]));
            if !ends_first {
                rig.finish(1).await;
            }
            for ended in [2, 3] {
                rig.emit(cli_turn(None)).await;
                assert_eq!(rig.last_level().await, older, "{level} {ends_first}");
                rig.marks(LEVEL).await;
                rig.finish(ended).await;
            }
            // Ours has it from its beginning, before the agent says anything.
            rig.started("on").await;
            rig.marks(NONE).await;
            assert_ne!(rig.last_level().await, older);
        }
    }
}

/// The next message brings its settings itself. One that never reaches the agent changes nothing
/// of what that may have.
#[tokio::test]
async fn a_failed_change_outlives_a_turn_that_never_reached_its_agent() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.script.fail("configure", "no answer");
    rig.configure(to("askAll")).await.unwrap();
    rig.script.mend("configure");
    rig.marks(LEVEL).await;
    rig.finish(1).await;
    let error = Some("a tool server is gone".to_string());
    rig.host.world(|world| world.mcp_error = error);
    let so_far = rig.page.told_marks().len();
    rig.send("two").await;
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.marks(LEVEL).await;
    assert_eq!(
        rig.page.told_marks()[so_far..],
        [vec![], vec!["permission"]]
    );
    assert_eq!(rig.script.names(), ["open", "startTurn", "configure"]);

    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.last_level().await, Permission::EditFreely);
    rig.marks(LEVEL).await;
    rig.finish(3).await;
    rig.host.world(|world| world.mcp_error = None);
    rig.started("three").await;
    rig.marks(NONE).await;
    rig.heard().await;
    rig.finish(4).await;
    rig.marks(NONE).await;
}

/// The driver was told the turn's settings, and nobody heard of them.
#[tokio::test]
async fn a_start_that_fails_leaves_the_level_unknown() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.script.fail("startTurn", "no answer");
    rig.send_and_forget("two");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.marks(LEVEL).await;
    rig.script.mend("startTurn");
    // What it had before, which it may not have any more.
    rig.configure(to("editFreely")).await.unwrap();
    rig.marks(LEVEL).await;
    rig.started("three").await;
    rig.heard().await;
    rig.finish(3).await;
    rig.marks(NONE).await;
}

/// The CLI may have the turn's level since it took the message, or not yet.
#[tokio::test]
async fn a_level_goes_over_only_with_a_turn_that_was_heard() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.started("two").await;
    rig.marks(NONE).await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    rig.marks(LEVEL).await;
    rig.configure(to("editFreely")).await.unwrap();
    rig.marks(LEVEL).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.last_level().await, Permission::EditFreely);
    rig.marks(LEVEL).await;
    rig.finish(3).await;
    rig.marks(LEVEL).await;
    rig.started("three").await;
    rig.marks(NONE).await;
    rig.heard().await;
    rig.finish(4).await;
    rig.marks(NONE).await;
}

/// One that the CLI began meanwhile says nothing about ours.
#[tokio::test]
async fn a_turn_of_the_clis_own_leaves_ours_unheard() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.script.hold("startTurn");
    rig.send_and_forget("two");
    rig.asked(2).await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    rig.script.release("startTurn");
    rig.look().await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.marks(NONE).await;
    rig.handle.stop().await.unwrap();
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.page.ended(3).await;
    rig.page.phase(Phase::Idle).await;
    rig.configure(to("editFreely")).await.unwrap();
    rig.marks(LEVEL).await;
}

/// It can have begun before the CLI took ours, with the older level, or after it.
#[tokio::test]
async fn a_turn_of_the_clis_own_may_have_the_level_ours_was_started_with() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.script.hold("startTurn");
    rig.send_and_forget("two");
    rig.asked(2).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.last_level().await, Permission::EditFreely);
    rig.script.release("startTurn");
    let is_behind = |event: &SessionEvent| match event {
        SessionEvent::TurnStarted { turn } => (turn.prompt.text == "two").then_some(()),
        _ => None,
    };
    rig.page.see("ours behind it", 2, is_behind).await;
    let later = (vec![], vec!["permission".to_string()]);
    for time in ["first", "again"] {
        let told = names(rig.configure(to("editFreely")).await.unwrap());
        rig.marks(LEVEL).await;
        assert_eq!(told, later, "{time}");
    }
}

/// The driver tells of the end alone, and has read the message all the same.
#[tokio::test]
async fn a_turn_that_ended_well_was_heard() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.started("two").await;
    rig.finish(2).await;
    rig.marks(NONE).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.last_level().await, Permission::Full);
}

/// The CLI began a turn while the message was still being prepared.
#[tokio::test]
async fn a_mark_comes_back_with_a_message_that_is_taken_back() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.finish(1).await;
    let gate = rig.prepared_slowly().await;
    rig.send_and_forget("two");
    rig.page.phase(Phase::Starting).await;
    rig.marks(NONE).await;
    rig.emit(cli_turn(None)).await;
    rig.marks(LEVEL).await;
    gate.add_permits(9);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.asked(2).await;
    rig.marks(NONE).await;
}

#[tokio::test]
async fn a_pick_made_while_a_turn_is_prepared_is_marked_at_once() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    let gate = rig.prepared_slowly().await;
    rig.send_and_forget("two");
    rig.page.phase(Phase::Starting).await;
    rig.configure(to("full")).await.unwrap();
    rig.marks(LEVEL).await;
    gate.add_permits(9);
    rig.asked(2).await;
    rig.marks(LEVEL).await;
    rig.heard().await;
    rig.finish(2).await;
    rig.marks(LEVEL).await;

    // Also over an older change of the same field that has no answer yet.
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.hold("configure");
    let first = rig.change(to("full"));
    rig.configured(1).await;
    rig.send_and_forget("two");
    rig.page.phase(Phase::Starting).await;
    rig.marks(NONE).await;
    rig.configure(to("askAll")).await.unwrap();
    rig.marks(LEVEL).await;
    rig.script.release("configure");
    first.await.unwrap();
    rig.script.release("configure");
    rig.asked(2).await;
    rig.marks(LEVEL).await;
}

/// The first is in force and the second refused, and the turn that was sent behind them asks for
/// its own settings.
#[tokio::test]
async fn a_message_behind_two_changes_has_what_it_was_sent_with() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.hold("configure");
    let first = rig.change(to("full"));
    rig.configured(1).await;
    let second = rig.change(to("askAll"));
    rig.changed(2, |patch| patch.permission).await;
    rig.send_and_forget("two");
    rig.page.phase(Phase::Starting).await;
    rig.marks(NONE).await;
    rig.script.release("configure");
    rig.configured(2).await;
    let now = (vec!["permission".to_string()], vec![]);
    assert_eq!(names(first.await.unwrap()), now);
    rig.marks(NONE).await;
    rig.script.fail("configure", "refused");
    rig.script.release("configure");
    let later = (vec![], vec!["permission".to_string()]);
    assert_eq!(names(second.await.unwrap()), later);
    rig.configured(3).await;
    rig.script.mend("configure");
    rig.marks(NONE).await;
    rig.script.release("configure");
    rig.asked(2).await;
    rig.marks(NONE).await;
    rig.heard().await;
    rig.finish(2).await;
    rig.marks(NONE).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.last_level().await, Permission::AskAll);
    rig.marks(NONE).await;
    assert_eq!(rig.page.told_marks(), [[""; 0]; 0], "none ever came");
}

/// The driver is told the last settings with every change, so what waited comes with it.
#[tokio::test]
async fn a_change_in_force_brings_what_waited_before_it() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.script.set_applied(NEXT);
    let model = json!({ "model": "m2" });
    rig.configure(model.clone()).await.unwrap();
    rig.marks(&["model"]).await;
    rig.finish(1).await;
    rig.marks(&["model"]).await;
    rig.script.set_applied(NOW);
    rig.configure(to("askAll")).await.unwrap();
    assert_eq!(rig.configured(2).await.model, "m2");
    rig.marks(NONE).await;
    let told = names(rig.configure(model).await.unwrap());
    assert_eq!(told, (vec!["model".to_string()], vec![]));
    rig.emit(cli_turn(None)).await;
    let turn = rig.look().await.turns.pop().unwrap();
    let has = (&*turn.model, turn.permission);
    assert_eq!(has, ("m2", Permission::AskAll));
    rig.marks(NONE).await;
}

/// The message's own settings reach the driver although its turn was taken back.
#[tokio::test]
async fn a_turn_of_the_clis_own_has_what_is_put_in_force_in_it() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(REOPEN);
    rig.configure(to("full")).await.unwrap();
    rig.marks(LEVEL).await;
    rig.script.hold("configure");
    rig.send_and_forget("two");
    rig.configured(2).await;
    rig.emit(cli_turn(None)).await;
    rig.marks(LEVEL).await;
    rig.script.set_applied(NOW);
    rig.script.release("configure");
    rig.told_last(NONE).await;
    rig.marks(NONE).await;
    // The first is still what its record says.
    assert_eq!(rig.last_level().await, Permission::EditFreely);
}

#[tokio::test]
async fn a_turn_the_cli_begins_while_its_connection_opens_has_what_that_opens_with() {
    let rig = Rig::new(EDIT).await;
    rig.script.hold("open");
    rig.send("one").await;
    rig.script.called("open", 1).await;
    rig.configure(to("askAll")).await.unwrap();
    rig.marks(LEVEL).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.last_level().await, Permission::EditFreely);
    rig.marks(LEVEL).await;
    rig.script.release("open");
    // It is open, and the turn has nothing else.
    let told = names(rig.configure(to("askAll")).await.unwrap());
    assert_eq!(told, (vec!["permission".to_string()], vec![]));
    rig.marks(NONE).await;
}

/// The connection is what it was opened with, whoever's turn runs by then.
#[tokio::test]
async fn a_connection_has_what_it_was_opened_with() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_applied(NEXT);
    rig.started("one").await;
    rig.configure(to("askAll")).await.unwrap();
    rig.finish(1).await;
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    assert_eq!(rig.found_marks().await, NONE);

    rig.script.hold("startTurn");
    rig.send("two").await;
    rig.asked(2).await;
    rig.emit(cli_turn(None)).await;
    assert_eq!(rig.last_level().await, Permission::AskAll);
    rig.marks(NONE).await;
    rig.script.release("startTurn");
    rig.configure(to("full")).await.unwrap();
    rig.marks(LEVEL).await;
}

/// `agent`, with what a switch empties.
#[tokio::test]
async fn another_agent_waits_with_its_model_and_effort() {
    let agents = ["agent", "model", "effort"];
    for fails in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        let level = if fails { LEVEL } else { NONE };
        if fails {
            rig.script.fail("configure", "no answer");
            rig.configure(to("editFreely")).await.unwrap();
            rig.configure(to("full")).await.unwrap();
            rig.configure(to("editFreely")).await.unwrap();
        }
        rig.marks(level).await;
        rig.configure(json!({ "agent": "codex" })).await.unwrap();
        rig.marks(&[&agents[..], level].concat()).await;
        let back = json!({ "agent": "claude", "model": "m", "effort": "high" });
        rig.configure(back.clone()).await.unwrap();
        rig.marks(level).await;
        // Picked although it works already.
        rig.configure(back).await.unwrap();
        rig.marks(level).await;
    }

    let rig = Rig::new(EDIT).await;
    let codex = Script::register("codex-marks");
    rig.started("one").await;
    rig.finish(1).await;
    rig.name_conversation(Agent::Codex, "codex-marks").await;
    rig.started("on").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.finish(2).await;
    rig.marks(&agents).await;
    rig.send("two").await;
    codex.called("startTurn", 1).await;
    assert_eq!(rig.found_marks().await, NONE);
}

/// The change to the other model may have arrived all the same.
#[tokio::test]
async fn a_model_that_nobody_confirmed_stays_marked_on_the_way_back_from_another_agent() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.script.set_applied(PART);
    rig.configure(json!({ "model": "m2" })).await.unwrap();
    rig.marks(&["model"]).await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.marks(&["agent", "model", "effort"]).await;
    let back = json!({ "agent": "claude", "model": "m", "effort": "high" });
    rig.configure(back).await.unwrap();
    rig.marks(&["model"]).await;
}

/// Its answer says nothing of a turn that isn't with its agent yet, so what differs from that one
/// is marked at once.
#[tokio::test]
async fn a_change_on_its_way_hides_nothing_of_a_turn_that_is_prepared() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.hold("configure");
    let first = rig.change(to("full"));
    rig.configured(1).await;
    for agent in ["codex", "claude"] {
        let patch = json!({ "agent": agent, "model": "m", "effort": "high",
            "permission": "editFreely" });
        rig.configure(patch).await.unwrap();
    }
    let gate = rig.prepared_slowly().await;
    rig.send_and_forget("two");
    rig.page.phase(Phase::Starting).await;
    rig.marks(NONE).await;
    rig.configure(to("full")).await.unwrap();
    rig.marks(LEVEL).await;
    rig.script.release("configure");
    first.await.unwrap();
    rig.marks(LEVEL).await;
    gate.add_permits(9);
    rig.script.release("configure");
    rig.asked(2).await;
    rig.marks(LEVEL).await;
}

/// The one that is on its way was overtaken by a pick for another agent.
#[tokio::test]
async fn a_late_answer_is_about_what_was_told_and_not_about_the_record() {
    for (level, before) in [("askAll", LEVEL), ("editFreely", NONE)] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.script.hold("configure");
        let late = rig.change(to("full"));
        rig.configured(1).await;
        let patch = json!({ "agent": "codex", "permission": level });
        rig.configure(patch).await.unwrap();
        let agents = ["agent", "model", "effort"];
        rig.marks(&[&agents[..], before].concat()).await;
        rig.script.release("configure");
        let now = (vec!["permission".to_string()], vec![]);
        assert_eq!(names(late.await.unwrap()), now, "the turn has it");
        rig.marks(&[&agents[..], LEVEL].concat()).await;
        let back = json!({ "agent": "claude", "model": "m", "effort": "high" });
        rig.configure(back).await.unwrap();
        rig.marks(LEVEL).await;
        // Its driver has it and isn't asked.
        let told = names(rig.configure(to("full")).await.unwrap());
        assert_eq!(told, (vec!["permission".to_string()], vec![]));
        rig.marks(NONE).await;
        assert_eq!(rig.script.names()[2..], ["configure"]);
    }
}

/// What is picked for another agent never goes to this driver, so it waits for no answer.
#[tokio::test]
async fn a_level_picked_for_another_agent_is_marked_while_a_change_is_on_its_way() {
    let agents = ["agent", "model", "effort"];
    let and_level = [&agents[..], LEVEL].concat();
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.script.hold("configure");
    let change = rig.change(to("full"));
    rig.configured(1).await;
    let codex = json!({ "agent": "codex", "permission": "editFreely" });
    rig.configure(codex).await.unwrap();
    rig.marks(&agents).await;
    rig.configure(to("full")).await.unwrap();
    rig.marks(&and_level).await;
    rig.script.set_applied(NEXT);
    rig.script.release("configure");
    change.await.unwrap();
    rig.marks(&and_level).await;
}

/// Only the answer says that a change waits, and a change is mostly in force by then.
#[tokio::test]
async fn nothing_new_is_said_of_a_change_that_is_on_its_way() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.script.hold("configure");
    // There and back again.
    let picks = [rig.change(to("full"))];
    rig.configured(1).await;
    let and = rig.change(to("editFreely"));
    rig.changed(2, |patch| patch.permission).await;
    rig.marks(NONE).await;
    rig.script.release("configure");
    rig.configured(2).await;
    rig.marks(NONE).await;
    rig.script.release("configure");
    for pick in picks.into_iter().chain([and]) {
        assert_eq!(names(pick.await.unwrap()).1, NONE);
    }
    rig.marks(NONE).await;
    assert!(rig.page.told_marks().is_empty());

    // What isn't the driver's to answer waits for nothing.
    rig.script.set_applied(NEXT);
    let pick = rig.change(to("full"));
    rig.configured(3).await;
    rig.marks(NONE).await;
    let servers = json!({ "mcpServers": ["linear"] });
    rig.configure(servers).await.unwrap();
    rig.marks(&["mcpServers"]).await;
    rig.script.release("configure");
    pick.await.unwrap();
    rig.marks(&["permission", "mcpServers"]).await;

    // One that stood stands, and one that has nothing to say any more goes.
    let pick = rig.change(to("askAll"));
    rig.configured(4).await;
    rig.marks(&["permission", "mcpServers"]).await;
    rig.script.release("configure");
    pick.await.unwrap();
    rig.marks(&["permission", "mcpServers"]).await;
    let pick = rig.change(to("editFreely"));
    rig.configured(5).await;
    rig.marks(&["mcpServers"]).await;
    rig.script.fail("configure", "no answer");
    rig.script.release("configure");
    pick.await.unwrap();
    rig.marks(&["mcpServers"]).await;
}

/// The answers of those that wait come before the one of the change in its call.
#[tokio::test]
async fn a_connection_that_closes_ends_every_change_on_its_way() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.hold("configure");
    let first = rig.change(to("full"));
    rig.configured(1).await;
    let second = rig.change(to("askAll"));
    rig.changed(2, |patch| patch.permission).await;
    rig.script.hold("close");
    let handle = rig.handle.clone();
    let leaving = tokio::spawn(async move { handle.leave().await });
    let later = (vec![], vec!["permission".to_string()]);
    assert_eq!(names(second.await.unwrap()), later);
    assert_eq!(rig.found_marks().await, NONE);
    rig.script.release("close");
    leaving.await.unwrap().unwrap();
    assert_eq!(names(first.await.unwrap()), later);
    assert_eq!(rig.found_marks().await, NONE);

    // A Stop gives up a call that hangs. The change in it says nothing of the level that waited
    // behind it, and the turn is there until its process is gone.
    let stopped = Rig::new(EDIT).await;
    stopped.started("one").await;
    for name in ["configure", "close"] {
        stopped.script.hold(name);
    }
    stopped.change(to("full"));
    stopped.configured(1).await;
    let second = stopped.change(to("askAll"));
    stopped.changed(2, |patch| patch.permission).await;
    stopped.marks(NONE).await;
    stopped.handle.stop().await.unwrap();
    assert_eq!(names(second.await.unwrap()), later);
    assert_eq!(stopped.found_marks().await, LEVEL);
    stopped.script.release("close");
    stopped.page.ended(1).await;
    stopped.let_go().await;
    assert_eq!(stopped.found_marks().await, NONE);

    // Nothing is left over from them.
    for name in ["configure", "close"] {
        rig.script.hold(name);
        rig.script.release(name);
    }
    rig.started("two").await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.marks(LEVEL).await;

    // Whichever of the two were, it would hide the mark of its own level.
    stopped.script.hold("configure");
    stopped.script.set_applied(NEXT);
    for (ended, level) in [(2, "full"), (3, "askAll")] {
        stopped.started("on").await;
        stopped.marks(NONE).await;
        stopped.script.release("configure");
        stopped.configure(to(level)).await.unwrap();
        stopped.marks(LEVEL).await;
        stopped.finish(ended).await;
    }
}

/// The disk refuses what the driver said before its answer, so that is never looked at.
#[cfg(windows)]
#[tokio::test]
async fn a_change_whose_answer_got_lost_hides_no_mark_later() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.heard().await;
    rig.look().await;
    rig.script.hold("configure");
    let (handle, patch) = (rig.handle.clone(), to("full"));
    let patch = serde_json::from_value(patch).unwrap();
    let lost = tokio::spawn(async move { handle.configure(patch).await });
    rig.configured(1).await;
    let file = std::fs::File::open(rig.root.path().join("s1").join("log.jsonl")).unwrap();
    file.lock().unwrap();
    // Neither waits, so the session finds both at once.
    rig.emit(tool("t", "done")).await;
    rig.script.release("configure");
    let lost = tokio::time::timeout(HANG_GUARD, lost).await;
    assert!(lost.expect("it is over").unwrap().is_err());
    rig.page.ended(1).await;
    file.unlock().unwrap();
    rig.let_go().await;
    assert_eq!(rig.script.names().last(), Some(&"close"));

    rig.configure(to("askAll")).await.unwrap();
    rig.script.set_applied(NEXT);
    rig.started("two").await;
    rig.marks(NONE).await;
    rig.script.release("configure");
    rig.configure(to("full")).await.unwrap();
    rig.marks(LEVEL).await;
}

/// Keeps the log from being written once a turn has ended.
#[cfg(windows)]
struct LocksLog(Arc<std::fs::File>);

#[cfg(windows)]
impl Page for LocksLog {
    fn send(&self, json: String) -> bool {
        let event: Value = serde_json::from_str(&json).unwrap();
        if event["kind"] == "turnEnded" {
            self.0.lock().unwrap();
        }
        true
    }
}

/// The end of a stopped turn is written, the start of the next one isn't. Nothing comes
/// after that, since there is no connection that would have to close.
#[cfg(windows)]
#[tokio::test]
async fn no_mark_is_left_when_the_next_turn_cant_be_written() {
    let rig = Rig::new(PLAN).await;
    let file = std::fs::File::open(rig.root.path().join("s1").join("log.jsonl")).unwrap();
    let file = Arc::new(file);
    let locks = Box::new(LocksLog(Arc::clone(&file)));
    rig.handle.open(7, locks).await.unwrap();
    rig.script.hold("open");
    rig.send_and_forget("one");
    rig.script.called("open", 1).await;
    rig.configure(json!({ "mcpServers": ["linear"] }))
        .await
        .unwrap();
    rig.told_last(&["mcpServers"]).await;
    // Neither waits, so the message is there before the opening ends.
    let next = rig.handle.send(plain_prompt("two"), Delivery::Auto, None);
    let (stopped, next) = tokio::join!(rig.handle.stop(), next);
    stopped.unwrap();
    assert_eq!(next.unwrap(), Sent::Queued);
    let failed = |event: &SessionEvent| match event {
        SessionEvent::PhaseChanged { detail, .. } => {
            (detail.as_deref() == Some("logFailed")).then_some(())
        }
        _ => None,
    };
    rig.page.see("the reason", 1, failed).await;
    let told = rig.page.told_marks();
    file.unlock().unwrap();
    assert_eq!(told, [vec!["mcpServers".to_string()], vec![]]);
    let logged = rig.logged();
    assert_eq!(logged.turns.len(), 1, "the next one never began");
    assert_eq!(logged.turns[0].outcome, Some(Outcome::Stopped));
    assert_eq!(logged.queue.len(), 1);
}

/// Between two turns a mark is about one that the CLI begins by itself.
#[tokio::test]
async fn a_session_without_an_open_connection_has_no_marks() {
    let rig = Rig::new(EDIT).await;
    rig.configure(to("askAll")).await.unwrap();
    assert_eq!(rig.found_marks().await, NONE, "just opened");
    rig.script.set_applied(NEXT);
    rig.started("one").await;
    rig.finish(1).await;
    for (level, marks) in [("full", LEVEL), ("askAll", NONE), ("full", LEVEL)] {
        rig.configure(to(level)).await.unwrap();
        rig.told_last(marks).await;
    }
    rig.configure(json!({ "model": "m2", "mcpServers": ["linear"] }))
        .await
        .unwrap();
    let all = ["model", "permission", "mcpServers"];
    rig.marks(&all).await;
    rig.script.hold("close");
    rig.host.fire(Timer::IdleClose).await;
    rig.script.called("close", 1).await;
    rig.told_last(NONE).await;
    assert_eq!(rig.found_marks().await, NONE, "while it closes");
    rig.script.release("close");
    rig.let_go().await;
    assert_eq!(rig.found_marks().await, NONE);
    rig.configure(to("askAll")).await.unwrap();
    assert_eq!(rig.found_marks().await, NONE);

    // A new folder needs a new connection.
    let rig = Rig::new(PLAN).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.script.set_applied(NEXT);
    rig.configure(json!({ "model": "m2" })).await.unwrap();
    rig.marks(&["model"]).await;
    let folder = rig.root.path().join("w1");
    std::fs::create_dir_all(&folder).unwrap();
    let folder = folder.to_string_lossy().into_owned();
    rig.host.world(|world| world.worktree = folder);
    let from = "main".to_string();
    let editing = NewWorkspace::Worktree { from };
    rig.handle.start_editing(editing, None).await.unwrap();
    assert_eq!(rig.found_marks().await, NONE);
}

#[tokio::test]
async fn an_agent_that_is_there_for_one_turn_has_marks_only_in_it() {
    let rig = Rig::new(EDIT).await;
    let can = Capabilities {
        live: false,
        ..fake::capabilities()
    };
    rig.script.set_capabilities([can]);
    rig.script.set_applied(NEXT);
    rig.started("one").await;
    rig.configure(to("full")).await.unwrap();
    assert_eq!(rig.found_marks().await, LEVEL);
    rig.finish(1).await;
    assert_eq!(rig.found_marks().await, NONE);
    rig.configure(to("askAll")).await.unwrap();
    assert_eq!(rig.found_marks().await, NONE);
    rig.started("two").await;
    rig.configure(to("full")).await.unwrap();
    assert_eq!(rig.found_marks().await, LEVEL);
}

/// As one that was loaded again in the middle of a turn.
#[tokio::test]
async fn every_page_is_told_the_same_marks() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.script.set_applied(NEXT);
    rig.configure(to("full")).await.unwrap();
    rig.configure(json!({ "mcpServers": ["linear"] }))
        .await
        .unwrap();
    let both = ["permission", "mcpServers"];
    rig.marks(&both).await;
    let pages = [TestPage::new(), TestPage::new()];
    for (id, page) in pages.iter().enumerate() {
        let opened = rig.handle.open(2 + id as u64, Box::new(page.clone()));
        assert_eq!(opened.await.unwrap().next_turn, both);
    }
    rig.finish(1).await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    let again = rig.handle.open(2, Box::new(pages[0].clone())).await;
    assert_eq!(again.unwrap().next_turn, both, "in a turn of the CLI's own");
    rig.finish(2).await;
    rig.started("two").await;
    rig.marks(NONE).await;
    for page in &pages {
        assert_eq!(page.told_marks(), [[""; 0]]);
    }

    // Another window's process knows nothing of what the connection has.
    rig.configure(to("askAll")).await.unwrap();
    rig.marks(LEVEL).await;
    let log = std::fs::read_to_string(rig.root.path().join("s1/log.jsonl")).unwrap();
    assert!(!log.contains("nextTurn"));
    let reader = Rig::over(rig.root, Script::register(&new_id())).await;
    let page = Box::new(reader.page.clone());
    let shown = reader.handle.open(2, page).await.unwrap();
    assert!(shown.held_elsewhere);
    assert_eq!(shown.record.permission, Permission::AskAll);
    assert_eq!(shown.next_turn, NONE);
    reader.handle.look().await.unwrap();
    assert_eq!(reader.page.count("nextTurnChanged"), 0);
}

#[tokio::test]
async fn the_tool_servers_wait_for_a_turn_that_was_prepared_with_them() {
    let servers = |ids: &[&str]| json!({ "mcpServers": ids });
    const SERVERS: &[&str] = &["mcpServers"];
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.heard().await;
    rig.finish(1).await;
    rig.started("sent before").await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    rig.configure(servers(&["a", "b"])).await.unwrap();
    rig.marks(SERVERS).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.marks(SERVERS).await;
    rig.heard().await;
    rig.finish(3).await;
    rig.marks(SERVERS).await;
    rig.started("sent after").await;
    rig.marks(NONE).await;
    rig.heard().await;
    // A tick that is taken away and set again puts its server last.
    rig.configure(servers(&["b"])).await.unwrap();
    rig.marks(SERVERS).await;
    rig.configure(servers(&["b", "a"])).await.unwrap();
    rig.marks(NONE).await;
    rig.finish(4).await;
    rig.marks(NONE).await;

    // Another turn's work is saved first, and only then this one looks at the record.
    let rig = Rig::new(EDIT).await;
    let refused = none(NoCheckpoint::Refused, Some("no"));
    rig.host
        .world(|world| world.checkpoints.push_back(refused.into()));
    rig.started("one").await;
    rig.finish(1).await;
    let gate = rig.gate_checkpoints();
    rig.send_and_forget("two");
    rig.checkpoints_begun(2).await;
    rig.configure(servers(&["linear"])).await.unwrap();
    rig.marks(NONE).await;
    gate.add_permits(9);
    rig.asked(2).await;
    rig.marks(NONE).await;
    rig.heard().await;
    rig.finish(2).await;
    rig.marks(NONE).await;
    assert!(rig.page.told_marks().is_empty());
}

/// The preparation begins with a copy of the record, once the last turn's work is saved.
#[tokio::test]
async fn a_tool_ticked_while_a_message_is_prepared_is_marked_at_once() {
    let servers = |ids: &[&str]| json!({ "mcpServers": ids });
    let rig = Rig::new(EDIT).await;
    let refused = none(NoCheckpoint::Refused, Some("no"));
    rig.host
        .world(|world| world.checkpoints.push_back(refused.into()));
    rig.started("one").await;
    rig.finish(1).await;
    let saving = rig.gate_checkpoints();
    let preparing = rig.prepared_slowly().await;
    rig.send_and_forget("two");
    rig.checkpoints_begun(2).await;
    rig.configure(servers(&["a"])).await.unwrap();
    rig.marks(NONE).await;
    saving.add_permits(9);
    rig.page.checkpointed(2).await;
    rig.marks(NONE).await;
    rig.configure(servers(&["a", "b"])).await.unwrap();
    rig.marks(&["mcpServers"]).await;
    preparing.add_permits(9);
    rig.asked(2).await;
    rig.marks(&["mcpServers"]).await;
    rig.heard().await;
    rig.finish(2).await;
    rig.marks(&["mcpServers"]).await;
    rig.started("three").await;
    rig.marks(NONE).await;
}

/// A start that failed has told the connection its servers all the same.
#[tokio::test]
async fn the_connection_has_the_servers_it_was_told_of() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    rig.configure(json!({ "mcpServers": ["linear"] }))
        .await
        .unwrap();
    rig.host.world(|world| world.mcp = vec![linear()]);
    rig.marks(&["mcpServers"]).await;
    rig.script.hold("startTurn");
    rig.script.fail("startTurn", "no answer");
    rig.send_and_forget("two");
    rig.asked(2).await;
    rig.marks(NONE).await;
    rig.script.release("startTurn");
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    rig.marks(NONE).await;
}

/// The turn between them had the older style, so the message says what changed.
#[tokio::test]
async fn a_research_style_reaches_the_agent_after_a_turn_of_its_own() {
    let shape = Shape {
        mode: WorkspaceMode::None,
        access: Access::Research,
    };
    let style = |style: &str| json!({ "researchStyle": style });
    let rig = Rig::new(shape).await;
    rig.configure(style("deep")).await.unwrap();
    rig.started("one").await;
    let (id, replaces) = ("c1".to_string(), false);
    rig.emit(DriverEvent::NativeId { id, replaces }).await;
    rig.heard().await;
    let told = names(rig.configure(style("brainstorm")).await.unwrap());
    assert_eq!(told, (vec![], vec!["researchStyle".to_string()]));
    rig.marks(&["researchStyle"]).await;
    rig.finish(1).await;
    rig.marks(&["researchStyle"]).await;
    rig.emit(cli_turn(None)).await;
    let turn = rig.look().await.turns.pop().unwrap();
    assert_eq!(turn.research_style, Some(ResearchStyle::Deep));
    rig.marks(&["researchStyle"]).await;
    rig.finish(2).await;
    rig.started("two").await;
    rig.marks(NONE).await;
    let Call::StartTurn { instructions, .. } = rig.script.called("startTurn", 2).await else {
        unreachable!()
    };
    let expected = "From now on: Research instructions";
    assert_eq!(instructions.as_deref(), Some(expected));
    let brainstorm = (Access::Research, Some(ResearchStyle::Brainstorm));
    assert_eq!(rig.host.world(|world| world.switched_to), Some(brainstorm));
}

const RESEARCH: Shape = Shape {
    mode: WorkspaceMode::None,
    access: Access::Research,
};

/// The agent goes on by what it last read, whatever the connection was opened for.
#[tokio::test]
async fn a_turn_of_the_clis_own_before_a_message_hides_no_instructions() {
    let style = |style: &str| json!({ "researchStyle": style });
    for agent in [Agent::Claude, Agent::Codex] {
        let rig = Rig::of(agent, RESEARCH).await;
        rig.configure(style("deep")).await.unwrap();
        rig.reads_one_and_closes().await;
        rig.configure(style("brainstorm")).await.unwrap();
        rig.overtaken_while_it_opens().await;
        let turn = rig.look().await.turns.pop().unwrap();
        let has = (turn.trigger, turn.research_style);
        let deep = Some(ResearchStyle::Deep);
        assert_eq!(has, (Trigger::Agent, deep), "{agent:?}");
        let marks: &[&str] = match agent {
            Agent::Codex => &["effort", "researchStyle"],
            _ => &["researchStyle"],
        };
        rig.marks(marks).await;
        rig.opens_at_last().await;
        rig.emit(turn_done(Outcome::Done)).await;
        let brainstorm = (Access::Research, Some(ResearchStyle::Brainstorm));
        assert_eq!(rig.brings(2).await, (true, Some(brainstorm)), "{agent:?}");
        rig.marks(NONE).await;
    }

    // It is recorded with the access the connection was opened for, and no style tells more.
    let rig = Rig::of(Agent::Claude, EDIT).await;
    rig.configure(json!({ "access": "plan" })).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(json!({ "access": "edit" })).await.unwrap();
    rig.overtaken_while_it_opens().await;
    rig.opens_at_last().await;
    rig.emit(turn_done(Outcome::Done)).await;
    let edit = (Access::Edit, None);
    assert_eq!(rig.brings(2).await, (true, Some(edit)));
}

impl Rig {
    /// The process ends in the CLI's own turn, and the message goes to a new connection.
    async fn closes_before_the_message(&self) {
        self.opens_at_last().await;
        self.script.release("open");
        self.emit(exited("boom")).await;
        self.script.called("open", 3).await;
    }
}

/// Such a turn is recorded as the connection was opened, also when nobody told its agent of that.
#[tokio::test]
async fn a_turn_of_the_clis_own_hides_no_instructions_from_the_next_connection() {
    let rig = Rig::of(Agent::Claude, EDIT).await;
    rig.configure(json!({ "access": "plan" })).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(json!({ "access": "edit" })).await.unwrap();
    rig.overtaken_while_it_opens().await;
    rig.closes_before_the_message().await;
    let edit = (Access::Edit, None);
    assert_eq!(rig.brings(2).await, (true, Some(edit)));
}

/// Here the style on that record is the one the session had before.
#[tokio::test]
async fn a_turn_of_the_clis_own_hides_no_instructions_of_an_older_style() {
    let rig = Rig::of(Agent::Claude, RESEARCH).await;
    rig.configure(research("brainstorm")).await.unwrap();
    rig.configure(json!({ "access": "plan" })).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(research("deep")).await.unwrap();
    rig.overtaken_while_it_opens().await;
    let own = rig.look().await.turns.pop().unwrap();
    let brainstorm = (Access::Research, Some(ResearchStyle::Brainstorm));
    assert_eq!((own.access, own.research_style), brainstorm);
    let picked = json!({ "researchStyle": "brainstorm" });
    rig.configure(picked).await.unwrap();
    rig.closes_before_the_message().await;
    assert_eq!(rig.brings(2).await, (true, Some(brainstorm)));
}

/// Work in the background wakes the CLI after our turn, and then the connection closes.
#[tokio::test]
async fn a_turn_of_the_clis_own_after_ours_repeats_no_instructions() {
    let rig = Rig::of(Agent::Claude, RESEARCH).await;
    rig.configure(research("deep")).await.unwrap();
    rig.started("one").await;
    let (id, replaces) = ("c1".to_string(), false);
    rig.emit(DriverEvent::NativeId { id, replaces }).await;
    rig.heard().await;
    rig.finish(1).await;
    rig.emit(cli_turn(None)).await;
    rig.finish(2).await;
    rig.close().await;
    rig.started("two").await;
    assert_eq!(rig.brings(2).await, (false, None));
    assert_eq!(rig.opens(), 2);
    rig.marks(NONE).await;
}

/// The new conversation has the instructions of the turn it began with, whoever read them.
#[tokio::test]
async fn a_conversation_that_starts_over_has_the_style_of_its_turn() {
    let rig = Rig::of(Agent::Claude, RESEARCH).await;
    rig.configure(research("deep")).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(research("brainstorm")).await.unwrap();
    let reason = "gone".to_string();
    let (id, replaces) = ("c2".to_string(), true);
    let news = [
        DriverEvent::Fresh { reason },
        DriverEvent::NativeId { id, replaces },
    ];
    rig.script.during("open", news.into());
    rig.started("two").await;
    rig.stops_unread(2).await;
    rig.marks(NONE).await;
}

/// Also one that nobody was sure of, because the start that brought it was refused.
#[tokio::test]
async fn a_conversation_that_starts_over_has_its_style_for_sure() {
    let marked: &[&str] = &["researchStyle"];
    let rig = Rig::of(Agent::Claude, RESEARCH).await;
    rig.configure(research("deep")).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(research("brainstorm")).await.unwrap();
    rig.script.fail("startTurn", "no answer");
    rig.send_and_forget("two");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.script.mend("startTurn");
    rig.marks(marked).await;
    rig.started("three").await;
    let reason = "gone".to_string();
    rig.emit(DriverEvent::Fresh { reason }).await;
    rig.asked(4).await;
    rig.stops_unread(3).await;
    rig.marks(NONE).await;
}

/// A request that names no item counts as the running turn's, so the message looks read.
#[tokio::test]
async fn a_style_that_came_with_a_message_given_back_unread_is_marked_and_comes_again() {
    let marked: &[&str] = &["researchStyle"];
    let rig = Rig::of(Agent::Claude, RESEARCH).await;
    rig.configure(research("deep")).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(research("brainstorm")).await.unwrap();
    rig.started("two").await;
    rig.emit(approval("r", None)).await;
    rig.look().await;
    rig.stops_given_back(2).await;
    rig.marks(marked).await;
    rig.close().await;
    rig.started("three").await;
    let Call::StartTurn { text, .. } = rig.script.called("startTurn", 3).await else {
        unreachable!()
    };
    assert_eq!(text, "[two] three");
    let brainstorm = (Access::Research, Some(ResearchStyle::Brainstorm));
    assert_eq!(rig.brings(3).await, (true, Some(brainstorm)));
    rig.marks(NONE).await;
}

/// What nobody was sure of before such a message, nobody is after it. Its other settings went to
/// the driver ahead of it.
#[tokio::test]
async fn a_message_given_back_unread_takes_back_its_style_alone() {
    let marked: &[&str] = &["researchStyle"];
    let rig = Rig::of(Agent::Claude, RESEARCH).await;
    rig.configure(research("deep")).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(research("brainstorm")).await.unwrap();
    rig.script.fail("startTurn", "no answer");
    rig.send_and_forget("two");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.script.mend("startTurn");
    rig.script.set_applied(NEXT);
    rig.configure(json!({ "model": "m2" })).await.unwrap();
    rig.marks(&["model", "researchStyle"]).await;
    rig.started("three").await;
    rig.emit(approval("r", None)).await;
    rig.look().await;
    rig.stops_given_back(3).await;
    rig.marks(marked).await;
    rig.configure(research("deep")).await.unwrap();
    rig.marks(marked).await;
}

#[tokio::test]
async fn a_style_stays_marked_until_a_message_that_brings_it_is_read() {
    let style = |style: &str| json!({ "researchStyle": style });
    let rig = Rig::of(Agent::Claude, RESEARCH).await;
    rig.configure(style("deep")).await.unwrap();
    rig.reads_one_and_closes().await;
    rig.configure(style("brainstorm")).await.unwrap();
    rig.started("two").await;
    rig.marks(NONE).await;
    rig.stops_unread(2).await;
    rig.marks(&["researchStyle"]).await;
    rig.started("three").await;
    let brainstorm = (Access::Research, Some(ResearchStyle::Brainstorm));
    assert_eq!(rig.brings(3).await, (true, Some(brainstorm)));
    rig.heard().await;
    rig.finish(3).await;
    rig.marks(NONE).await;
}

/// The driver can have kept what came with it, and no other change takes that back.
#[tokio::test]
async fn a_style_that_came_with_a_refused_message_is_marked_until_one_is_read() {
    let style = |style: &str| json!({ "researchStyle": style });
    let marked: &[&str] = &["researchStyle"];
    let rig = Rig::new(RESEARCH).await;
    rig.configure(style("deep")).await.unwrap();
    rig.started("one").await;
    let (id, replaces) = ("c1".to_string(), false);
    rig.emit(DriverEvent::NativeId { id, replaces }).await;
    rig.heard().await;
    rig.finish(1).await;
    rig.configure(style("brainstorm")).await.unwrap();
    rig.script.fail("startTurn", "no answer");
    rig.send_and_forget("two");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.script.mend("startTurn");
    rig.marks(marked).await;
    rig.configure(style("deep")).await.unwrap();
    rig.marks(marked).await;
    let told = rig.configure(json!({ "model": "m2" })).await.unwrap();
    assert_eq!(told.now, ["model"]);
    rig.marks(marked).await;
    rig.started("three").await;
    rig.marks(NONE).await;
    rig.heard().await;
    rig.finish(3).await;
    rig.marks(NONE).await;
}

/// What the agent is told of its instructions with a message, when each of `picks` was made after
/// a first turn at Plan.
async fn instructed_after(picks: &[Value]) -> Option<String> {
    let rig = Rig::new(PLAN).await;
    rig.started("one").await;
    let (id, replaces) = ("c1".to_string(), false);
    rig.emit(DriverEvent::NativeId { id, replaces }).await;
    rig.heard().await;
    rig.finish(1).await;
    for pick in picks {
        rig.configure(pick.clone()).await.unwrap();
    }
    rig.started("two").await;
    match rig.script.called("startTurn", 2).await {
        Call::StartTurn { instructions, .. } => instructions,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn a_look_at_research_and_back_tells_the_agent_nothing() {
    let picks = [json!({ "access": "research" }), json!({ "access": "plan" })];
    assert_eq!(instructed_after(&picks).await, None);
}

#[tokio::test]
async fn a_style_picked_on_a_look_at_research_tells_the_agent_nothing() {
    let picks = [
        json!({ "access": "research" }),
        json!({ "researchStyle": "deep" }),
        json!({ "access": "plan" }),
    ];
    assert_eq!(instructed_after(&picks).await, None);
}

#[tokio::test]
async fn research_after_a_plan_brings_its_instructions() {
    let told = instructed_after(&[json!({ "access": "research" })]).await;
    let expected = "From now on: Research instructions";
    assert_eq!(told.as_deref(), Some(expected));
}

/// What becomes of a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Message {
    Read,
    /// The user stops it before the agent says anything.
    Unread,
    /// Its start fails.
    Refused,
    /// A hook of the user's stops it.
    Blocked,
}
use Message::*;

/// What happens between two messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Between {
    Nothing,
    /// The connection is closed.
    Closed,
    /// GitDesktop is closed and started again.
    Restarted,
}
use Between::*;

impl Rig {
    pub(super) async fn close(&self) {
        self.host.fire(Timer::IdleClose).await;
        self.let_go().await;
    }

    /// Whether a message sent after `pick` brings instructions. Those it was prepared with are the
    /// pick's own either way.
    /// Another level takes a new connection, as with every driver of today.
    async fn is_instructed(&self, pick: &Value, becomes: Message) -> bool {
        let is_level = json!(self.logged().record.access) != pick["access"];
        self.script.set_applied(match is_level {
            true => Applied::Reopen,
            false => Applied::Now,
        });
        self.configure(pick.clone()).await.unwrap();
        let count = |name| self.script.names().iter().filter(|n| **n == name).count() + 1;
        let (starts, stops) = (count("startTurn"), count("interrupt"));
        let ends = self.page.count("turnEnded") + 1;
        if becomes == Refused {
            self.script.fail("startTurn", "no");
            self.send_and_forget("message");
        } else {
            self.started("message").await;
        }
        let call = self.script.called("startTurn", starts).await;
        let Call::StartTurn { instructions, .. } = call else {
            unreachable!()
        };
        if becomes != Refused {
            let (id, replaces) = ("c1".to_string(), false);
            self.emit(DriverEvent::NativeId { id, replaces }).await;
        }
        let expected = match becomes {
            Read => {
                let native_id = new_id();
                self.emit(DriverEvent::NativeTurn { native_id }).await;
                self.emit(turn_done(Outcome::Done)).await;
                Outcome::Done
            }
            Unread => {
                self.handle.stop().await.unwrap();
                self.script.called("interrupt", stops).await;
                self.emit(turn_done(Outcome::Stopped)).await;
                Outcome::Stopped
            }
            Blocked => {
                for event in held_back(Outcome::Failed) {
                    self.emit(event).await;
                }
                Outcome::Failed
            }
            Refused => Outcome::Failed,
        };
        assert_eq!(self.page.ended(ends).await.0, expected);
        self.page.phase(Phase::Idle).await;
        self.script.mend("startTurn");
        let is_the_pick = |asked: Option<(Access, Option<ResearchStyle>)>, what: &str| {
            let (access, style) = asked.unwrap();
            assert_eq!(json!(access), pick["access"], "{what}");
            // A session that plans keeps the style it had.
            if access == Access::Research {
                assert_eq!(json!(style), pick["researchStyle"], "{what}");
            }
        };
        let prepared = self.host.world(|world| world.instructed_for.take());
        is_the_pick(prepared, "prepared for");
        if instructions.is_some() {
            let switched = self.host.world(|world| world.switched_to.take());
            is_the_pick(switched, "switched to");
        }
        instructions.is_some()
    }
}

/// Whether each of `turns`, sent after its pick, brings instructions.
async fn who_is_instructed(between: Between, turns: &[(Value, Message)]) -> Vec<bool> {
    let mut rig = Rig::new(PLAN).await;
    let (mut brings, mut opened) = (Vec::new(), 1);
    for (at, (pick, becomes)) in turns.iter().enumerate() {
        if at > 0 {
            match between {
                Nothing => {}
                Closed => rig.close().await,
                Restarted => {
                    rig.handle.shutdown().await;
                    rig = Rig::over(rig.root, rig.script).await;
                }
            }
            let is_level = turns[at - 1].0["access"] != pick["access"];
            opened += usize::from(between != Nothing || is_level);
        }
        brings.push(rig.is_instructed(pick, *becomes).await);
    }
    assert_eq!(rig.opens(), opened, "{:?}", rig.script.names());
    brings
}

fn research(style: &str) -> Value {
    json!({ "access": "research", "researchStyle": style })
}

/// The driver, or the conversation, still holds the instructions of the message nobody read.
#[tokio::test]
async fn going_back_after_an_unread_message_brings_the_instructions_again() {
    let plan = || json!({ "access": "plan" });
    for (had, other) in [
        (plan(), research("deep")),
        (research("deep"), research("brainstorm")),
        (research("deep"), plan()),
    ] {
        for lost in [Unread, Refused] {
            let turns = [
                (had.clone(), Read),
                (other.clone(), lost),
                (had.clone(), Read),
                (had.clone(), Read),
            ];
            for between in [Nothing, Closed, Restarted] {
                let brings = who_is_instructed(between, &turns).await;
                let case = format!("{other} {lost:?} {between:?}");
                assert_eq!(brings, [false, true, true, false], "{case}");
            }
        }
    }
}

/// The connection was opened with the first pick, and no turn tells that.
#[tokio::test]
async fn another_pick_after_an_unread_first_message_brings_its_instructions() {
    for (between, lost) in [
        (Nothing, Unread),
        (Nothing, Refused),
        (Closed, Unread),
        (Restarted, Unread),
    ] {
        let turns = [(research("deep"), lost), (research("brainstorm"), Read)];
        let brings = who_is_instructed(between, &turns).await;
        assert_eq!(brings, [false, true], "{between:?} {lost:?}");
    }
}

/// Nobody read the second one either, so no turn that was told says what the agent goes by.
#[tokio::test]
async fn instructions_that_came_with_a_blocked_message_come_again() {
    let plan = || json!({ "access": "plan" });
    let (deep, brainstorm) = (|| research("deep"), || research("brainstorm"));
    for (first, second, third) in [
        (deep(), brainstorm(), brainstorm()),
        (deep(), brainstorm(), deep()),
        (plan(), deep(), deep()),
    ] {
        let turns = [
            (first, Blocked),
            (second, Blocked),
            (third.clone(), Read),
            (third, Read),
        ];
        let brings = who_is_instructed(Nothing, &turns).await;
        assert_eq!(brings, [false, true, true, false], "{turns:?}");
    }
    // The connection was opened with those of the first one.
    let brings = who_is_instructed(Nothing, &[(deep(), Blocked), (deep(), Read)]).await;
    assert_eq!(brings, [false, false]);
}

/// Its call is under way when the CLI begins a turn of its own, so it gets another turn later.
#[tokio::test]
async fn instructions_of_a_message_blocked_behind_the_clis_turn_come_again() {
    let rig = Rig::new(PLAN).await;
    assert!(!rig.is_instructed(&research("deep"), Blocked).await);
    rig.script.set_applied(Applied::Now);
    rig.configure(research("brainstorm")).await.unwrap();
    rig.script.hold("startTurn");
    rig.send_and_forget("two");
    rig.asked(2).await;
    assert!(rig.brings(2).await.0);
    rig.emit(cli_turn(Some("woke"))).await;
    rig.look().await;
    rig.script.release("startTurn");
    rig.look().await;
    rig.emit(turn_done(Outcome::Done)).await;
    for event in held_back(Outcome::Failed) {
        rig.emit(event).await;
    }
    rig.look().await;
    rig.page.phase(Phase::Idle).await;
    let last = rig.logged().turns.pop().unwrap();
    assert_eq!(last.withheld, Some(Withheld::Hook));
    rig.script.release("startTurn");
    assert!(rig.is_instructed(&research("brainstorm"), Read).await);
}

/// Its agent has read nothing, so nobody knows what it holds.
#[tokio::test]
async fn a_conversation_that_failed_to_open_is_instructed_with_its_first_message() {
    let rig = Rig::new(PLAN).await;
    let (id, replaces) = ("c1".to_string(), false);
    let named = DriverEvent::NativeId { id, replaces };
    rig.script.during("open", vec![named]);
    rig.script.fail("open", "it can't start");
    rig.send_and_forget("one");
    assert_eq!(rig.page.ended(1).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.script.during("open", Vec::new());
    rig.script.mend("open");
    let plan = json!({ "access": "plan" });
    assert!(rig.is_instructed(&plan, Read).await);
    assert!(!rig.is_instructed(&plan, Read).await);
}

/// The agent went back on a connection of its own, and what its driver still owed went with it.
#[tokio::test]
async fn going_back_past_another_style_brings_the_instructions_again() {
    let rig = Rig::new(PLAN).await;
    rig.script.set_rewinds(true);
    assert!(!rig.is_instructed(&research("deep"), Read).await);
    assert!(rig.is_instructed(&research("brainstorm"), Read).await);
    let first = rig.logged().turns[0].id.clone();
    rig.handle.rewind(Some(first.clone()), false).await.unwrap();
    let conversation = rig.logged().record.conversations[&Agent::Claude].clone();
    assert_eq!(conversation.native_id.as_deref(), Some("c1"));
    assert_eq!(conversation.last_turn_id, Some(first));
    assert!(rig.is_instructed(&research("deep"), Read).await);
    assert!(!rig.is_instructed(&research("deep"), Read).await);
}

/// The driver was opened with them, and gives them to the conversation that it had to begin.
#[tokio::test]
async fn a_conversation_that_starts_over_gets_the_instructions_once() {
    let rig = Rig::new(PLAN).await;
    assert!(!rig.is_instructed(&research("deep"), Read).await);
    assert!(rig.is_instructed(&research("brainstorm"), Unread).await);
    rig.close().await;
    let reason = "gone".to_string();
    let (id, replaces) = ("c2".to_string(), true);
    let news = [
        DriverEvent::Fresh { reason },
        DriverEvent::NativeId { id, replaces },
    ];
    rig.script.during("open", news.into());
    assert!(!rig.is_instructed(&research("deep"), Read).await);
}

/// Nobody can tell whether the driver took them before it refused the message.
#[tokio::test]
async fn instructions_that_came_with_a_refused_message_come_again() {
    let turns = [
        (research("deep"), Unread),
        (research("brainstorm"), Refused),
        (research("brainstorm"), Read),
        (research("brainstorm"), Read),
    ];
    let brings = who_is_instructed(Nothing, &turns).await;
    assert_eq!(brings, [false, true, true, false]);
}

#[tokio::test]
async fn the_same_pick_after_an_unread_message_repeats_nothing() {
    for lost in [Unread, Refused] {
        let deep = |becomes| (research("deep"), becomes);
        let brings = who_is_instructed(Nothing, &[deep(lost), deep(lost), deep(Read)]).await;
        assert_eq!(brings, [false; 3], "the first {lost:?}");
        for between in [Nothing, Closed, Restarted] {
            let brings = who_is_instructed(between, &[deep(Read), deep(lost), deep(Read)]).await;
            assert_eq!(brings, [false; 3], "a later one {lost:?} {between:?}");
        }
    }
}

#[tokio::test]
async fn a_new_connection_after_a_message_that_was_read_repeats_nothing() {
    for between in [Closed, Restarted] {
        let turns = [(); 3].map(|()| (research("deep"), Read));
        let brings = who_is_instructed(between, &turns).await;
        assert_eq!(brings, [false; 3], "{between:?}");
    }
}

/// The page shows both choices, so both say that they wait.
#[tokio::test]
async fn a_style_that_came_with_research_waits_with_it() {
    let rig = Rig::new(PLAN).await;
    rig.started("one").await;
    rig.heard().await;
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(json!({ "access": "research" }))
        .await
        .unwrap();
    rig.marks(&["researchStyle", "access"]).await;
    rig.finish(1).await;
    rig.started("two").await;
    rig.marks(NONE).await;
    let turn = rig.logged().turns.pop().unwrap();
    assert_eq!(turn.research_style, Some(ResearchStyle::Brainstorm));
}

#[tokio::test]
async fn a_model_and_an_effort_wait_as_a_level_does() {
    for (field, had, other) in [
        ("model", "m", "m2"),
        ("effort", "high", "low"),
        ("access", "edit", "plan"),
    ] {
        let pick = |value: &str| json!({ field: value });
        let marked: &[&str] = &[field];
        for is_sure in [true, false] {
            let rig = Rig::new(EDIT).await;
            rig.started("one").await;
            rig.script.set_applied(if is_sure { NEXT } else { PART });
            rig.configure(pick(other)).await.unwrap();
            rig.marks(marked).await;
            rig.script.set_applied(NEXT);
            rig.configure(pick(had)).await.unwrap();
            rig.marks(if is_sure { NONE } else { marked }).await;
            rig.finish(1).await;
            rig.started("two").await;
            rig.marks(NONE).await;
        }
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.finish(1).await;
        rig.started("sent before").await;
        rig.emit(cli_turn(None)).await;
        rig.look().await;
        rig.script.set_applied(NEXT);
        rig.configure(pick(other)).await.unwrap();
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(2).await;
        rig.marks(marked).await;
        rig.finish(3).await;
        rig.marks(marked).await;
        rig.started("sent after").await;
        rig.marks(NONE).await;
    }
}

/// The CLI's own turn is over before the connection is open, so the message is prepared once more
/// while that still opens.
#[tokio::test]
async fn a_message_prepared_while_its_connection_opens_is_started_once() {
    for applied in [NEXT, REOPEN] {
        let rig = Rig::of(Agent::Codex, EDIT).await;
        rig.reads_one_and_closes().await;
        rig.script.set_applied(applied);
        rig.overtaken_while_it_opens().await;
        rig.emit(turn_done(Outcome::Done)).await;
        let begun = |event: &SessionEvent| match event {
            SessionEvent::TurnStarted { turn } if turn.prompt.text == "two" => {
                Some(turn.id.clone())
            }
            _ => None,
        };
        let two = rig.page.see("the message again", 2, begun).await;
        let prepared = |event: &SessionEvent| match event {
            SessionEvent::TurnPatched {
                turn_id,
                before: Some(_),
                ..
            } => (*turn_id == two).then_some(()),
            _ => None,
        };
        rig.page.see("its preparation", 1, prepared).await;
        assert_eq!(rig.script.names().last(), Some(&"open"));

        rig.opens_at_last().await;
        if applied == REOPEN {
            rig.script.release("open");
            rig.script.called("open", 3).await;
        }
        rig.asked(2).await;
        rig.heard().await;
        let ends = rig.page.count("turnEnded") + 1;
        rig.emit(turn_done(Outcome::Done)).await;
        let done = (Outcome::Done, None);
        assert_eq!(rig.page.ended(ends).await, done, "{applied:?}");
        rig.page.phase(Phase::Idle).await;
        assert_eq!(sent_texts(&rig).len(), 2, "{applied:?}");
    }
}

/// Codex opens a conversation without what its first message brings, and a turn that it begins
/// before that one may have something else.
#[tokio::test]
async fn a_turn_codex_begins_first_may_lack_what_the_message_brings() {
    for (model, effort, is_resumed, marks) in [
        ("m", "high", true, &["effort", "access"][..]),
        ("", "high", true, &["model", "effort", "access"]),
        ("", "", true, &["model", "effort", "access"]),
        ("m", "high", false, &["effort", "access"]),
        ("", "", false, &["access"]),
    ] {
        for is_refused in [false, true] {
            let case = format!("{model:?} {effort:?} {is_resumed} {is_refused}");
            let rig = Rig::of(Agent::Codex, EDIT).await;
            let picked = json!({ "model": model, "effort": effort });
            rig.configure(picked).await.unwrap();
            if is_resumed {
                rig.reads_one_and_closes().await;
            }
            let nth = usize::from(is_resumed) + 1;
            rig.script.hold("open");
            rig.send_and_forget("on");
            rig.script.called("open", nth).await;
            rig.marks(NONE).await;
            rig.emit(cli_turn(None)).await;
            rig.look().await;
            assert_eq!(rig.found_marks().await, marks, "{case}");
            rig.opens_at_last().await;
            rig.look().await;
            assert_eq!(rig.found_marks().await, marks, "{case}: open");
            if is_refused {
                rig.script.fail("startTurn", "no");
            }
            rig.emit(turn_done(Outcome::Done)).await;
            rig.asked(nth).await;
            if is_refused {
                assert_eq!(rig.page.ended(nth + 2).await.0, Outcome::Failed, "{case}");
                rig.page.phase(Phase::Idle).await;
                rig.look().await;
                assert_eq!(rig.found_marks().await, marks, "{case}: refused");
                rig.script.mend("startTurn");
                rig.started("again").await;
            }
            rig.heard().await;
            rig.look().await;
            assert_eq!(rig.found_marks().await, NONE, "{case}: heard");
            rig.emit(turn_done(Outcome::Done)).await;
            rig.page.phase(Phase::Idle).await;
            rig.emit(cli_turn(None)).await;
            rig.look().await;
            assert_eq!(rig.found_marks().await, NONE, "{case}: its next");
        }
    }
}

/// Codex has lost the conversation, and the one it opens instead has no earlier turn to keep a model
/// or an effort from.
#[tokio::test]
async fn a_conversation_that_starts_over_lacks_what_a_new_one_does() {
    let rig = Rig::of(Agent::Codex, EDIT).await;
    let picked = json!({ "model": "", "effort": "" });
    rig.configure(picked).await.unwrap();
    rig.reads_one_and_closes().await;
    let reason = "gone".to_string();
    let (id, replaces) = ("c2".to_string(), true);
    let news = [
        DriverEvent::Fresh { reason },
        DriverEvent::NativeId { id, replaces },
    ];
    rig.script.during("open", news.into());
    rig.script.fail("startTurn", "no");
    rig.send_and_forget("two");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.marks(&["access"]).await;
}

/// The message of every start so far.
fn sent_texts(rig: &Rig) -> Vec<String> {
    let calls = rig.script.calls().into_iter();
    let texts = calls.filter_map(|call| match call {
        Call::StartTurn { text, .. } => Some(text),
        _ => None,
    });
    texts.collect()
}

/// Codex's driver ends the process of a start that got no answer, and says so with the same words:
/// the engine can hear of either first.
#[tokio::test]
async fn a_message_whose_start_got_no_answer_is_told_once_more() {
    let words = "it didn't answer in time.";
    for is_exit_first in [false, true] {
        let rig = Rig::of(Agent::Codex, EDIT).await;
        rig.started("one").await;
        let (id, replaces) = ("c1".to_string(), false);
        rig.emit(DriverEvent::NativeId { id, replaces }).await;
        rig.finish(1).await;
        rig.script.hold("startTurn");
        rig.script.fail("startTurn", words);
        rig.send_and_forget("two");
        rig.asked(2).await;
        assert_eq!(rig.later("later").await, Sent::Queued);
        if is_exit_first {
            rig.emit(exited(words)).await;
        } else {
            rig.script.release("startTurn");
        }
        let failed = (Outcome::Failed, Some(words.to_string()));
        assert_eq!(rig.page.ended(2).await, failed, "{is_exit_first}");
        if !is_exit_first {
            rig.emit(exited(words)).await;
        }
        rig.script.called("close", 1).await;
        rig.page.phase(Phase::Idle).await;
        let logged = rig.logged();
        assert_eq!(logged.paused, Some(Paused::Failed), "{is_exit_first}");
        assert_eq!(logged.queue[0].prompt.text, "later");
        assert_eq!(sent_texts(&rig), ["one", "two"], "{is_exit_first}");

        rig.script.mend("startTurn");
        rig.script.release("startTurn");
        rig.started("three").await;
        let texts = sent_texts(&rig);
        assert_eq!(texts[2..], ["[two] three"], "{is_exit_first}");
        rig.heard().await;
        rig.emit(turn_done(Outcome::Done)).await;
        assert_eq!(rig.page.ended(3).await.0, Outcome::Done);
    }
}

/// The driver refuses it while the CLI's own turn runs, and once more when nothing runs.
#[tokio::test]
async fn a_message_refused_beside_the_clis_turn_goes_out_after_it_and_not_again() {
    let rig = Rig::of(Agent::Codex, EDIT).await;
    rig.started("one").await;
    let (id, replaces) = ("c1".to_string(), false);
    rig.emit(DriverEvent::NativeId { id, replaces }).await;
    rig.finish(1).await;
    rig.script.hold("startTurn");
    rig.script.fail("startTurn", "a turn is running");
    rig.send_and_forget("two");
    rig.asked(2).await;
    rig.emit(cli_turn(None)).await;
    rig.script.release("startTurn");
    rig.look().await;
    assert_eq!(rig.logged().queue[0].prompt.text, "two");
    assert_eq!(sent_texts(&rig), ["one", "two"]);

    let ended = rig.page.count("turnEnded");
    rig.emit(turn_done(Outcome::Done)).await;
    rig.asked(3).await;
    rig.script.release("startTurn");
    assert_eq!(rig.page.ended(ended + 2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.look().await;
    assert!(rig.logged().queue.is_empty());
    assert_eq!(sent_texts(&rig), ["one", "two", "two"]);
}

#[cfg(debug_assertions)]
#[test]
#[should_panic(expected = "style isn't in NEXT_TURN")]
fn a_mark_of_no_known_field_is_a_mistake() {
    super::super::configure::Marks::of([("style", true)]);
}

/// Each field has a mark of its own, which only a turn that has it ends.
#[tokio::test]
async fn a_turn_ends_the_marks_of_what_it_has_alone() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_applied(NEXT);
    rig.started("one").await;
    rig.finish(1).await;
    rig.configure(json!({ "effort": "low" })).await.unwrap();
    rig.started("two").await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    rig.configure(to("full")).await.unwrap();
    rig.marks(&["effort", "permission"]).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.marks(LEVEL).await;
    rig.heard().await;
    for (access, marks) in [("plan", &["permission", "access"][..]), ("edit", LEVEL)] {
        rig.configure(json!({ "access": access })).await.unwrap();
        rig.marks(marks).await;
    }
    rig.configure(json!({ "effort": "max", "model": "m2" }))
        .await
        .unwrap();
    rig.marks(&["model", "effort", "permission"]).await;
    rig.configure(json!({ "model": "m" })).await.unwrap();
    rig.marks(&["effort", "permission"]).await;
    rig.finish(3).await;
    rig.started("three").await;
    rig.marks(NONE).await;
}
