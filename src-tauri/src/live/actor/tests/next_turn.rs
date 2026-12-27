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
    async fn heard(&self) {
        self.emit(text(&new_id(), "hm", true)).await;
    }

    /// The level of the newest turn, as its record says it.
    async fn last_level(&self) -> Permission {
        self.look().await.turns.last().unwrap().permission
    }
}

fn names(live: ConfigureResult) -> (Vec<String>, Vec<String>) {
    (live.now, live.next_turn)
}

#[derive(Debug, Clone, Copy)]
enum Step {
    /// The user picks a level, and the driver says this of it.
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
    for (at, step) in steps.iter().enumerate() {
        let case = format!("{case}, step {at}: {step:?}");
        match *step {
            Pick(applied, level) => {
                rig.script.set_applied(applied);
                let told = rig.configure(to(level)).await.unwrap();
                if applied != NOW {
                    assert!(told.now.is_empty(), "{case}");
                }
                rig.script.set_applied(NEXT);
            }
            Fails(level) => {
                rig.script.fail("configure", "no answer");
                let told = rig.configure(to(level)).await.unwrap();
                assert!(told.now.is_empty(), "{case}");
                rig.script.mend("configure");
            }
            Send | SendUnheard => {
                rig.page.phase(Phase::Idle).await;
                rig.started("on").await;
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

/// What a turn that was taken back asked for is in force between two turns.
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
