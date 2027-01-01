//! Settings, another agent, what is allowed for the session, one item stopped, and going on.

use super::super::connection::TEST_STEER_LIMIT;
use super::steers::question;
use super::*;

fn code_of<T: std::fmt::Debug>(result: AppResult<T>) -> AgentSessionRefusal {
    match result {
        Err(AppError::AgentSession { code, .. }) => code,
        other => panic!("{other:?}"),
    }
}

fn result(now: &[&str], next_turn: &[&str]) -> ConfigureResult {
    let names = |names: &[&str]| names.iter().map(|name| name.to_string()).collect();
    ConfigureResult {
        now: names(now),
        next_turn: names(next_turn),
    }
}

impl Rig {
    pub(super) async fn finish(&self, times: usize) {
        self.emit(turn_done(Outcome::Done)).await;
        self.page.ended(times).await;
        self.page.phase(Phase::Idle).await;
    }

    pub(super) async fn configured(&self, times: usize) -> TurnSettings {
        match self.script.called("configure", times).await {
            Call::Configure { settings } => settings,
            other => panic!("{other:?}"),
        }
    }

    /// Lets the session go, and another window has a turn there with each of `agents`.
    /// Codex has its conversation under the id given.
    pub(super) async fn had_elsewhere(&self, codex: &str, agents: &[Agent]) {
        self.name_conversation(Agent::Codex, codex).await;
        for agent in agents {
            let patch = SessionPatch {
                agent: Some(*agent),
                ..SessionPatch::default()
            };
            self.write_as_another(SessionEvent::SessionPatched { patch })
                .await;
            let mut turn = self.logged().turns.pop().unwrap();
            (turn.id, turn.index, turn.agent) = (new_id(), turn.index + 1, *agent);
            self.write_as_another(SessionEvent::TurnStarted { turn })
                .await;
        }
    }
}

// ------------------------------------------------------------- settings

#[tokio::test]
async fn a_change_is_kept_and_says_when_it_holds() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.finish(1).await;
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    let patch = json!({ "title": "  Mine ", "model": "m2", "pinned": true,
        "mcpServers": ["linear"], "savedReport": "docs/a.md" });
    let told = rig.configure(patch).await.unwrap();
    let expected = result(
        &["pinned", "savedReport", "title"],
        &["mcpServers", "model"],
    );
    assert_eq!(told, expected);
    let again = json!({ "savedReport": "docs/b.md" });
    rig.configure(again).await.unwrap();
    let record = rig.logged().record;
    assert_eq!((&*record.title, &*record.model), ("Mine", "m2"));
    assert_eq!(record.title_source, TitleSource::User);
    let path = "docs/b.md".to_string();
    assert_eq!(record.links, [Link::SavedReport { path }]);
    // It owned the session only for the change.
    rig.let_go().await;

    // "Everything so far" ends at what there is, and unread again is unread.
    let all: u64 = 9_007_199_254_740_991;
    let last = rig.logged().seq;
    rig.configure(json!({ "seenSeq": all })).await.unwrap();
    assert_eq!(rig.logged().record.seen_seq, last);
    rig.configure(json!({ "seenSeq": 0 })).await.unwrap();
    assert_eq!(rig.logged().record.seen_seq, 0);
}

#[tokio::test]
async fn a_change_the_engine_doesnt_take_changes_nothing() {
    let rig = Rig::new(EDIT).await;
    let before = rig.logged().record;
    for patch in [
        json!({ "id": "x" }),
        json!({ "createdAt": 1 }),
        json!({ "repoPath": "x" }),
        json!({ "titleSource": "user" }),
        json!({ "workspace": { "mode": "none", "path": "", "branch": "", "base": "" } }),
        json!({ "isolation": "host" }),
        json!({ "conversations": {} }),
        json!({ "links": [] }),
        json!({ "groupId": null }),
        json!({ "kept": true }),
        json!({ "importedFrom": null }),
        json!({ "agent": "later" }),
        json!({ "access": "later" }),
        json!({ "permission": "later" }),
        json!({ "researchStyle": "later" }),
        json!({ "title": "  " }),
    ] {
        let refused = rig.configure(patch.clone()).await;
        assert!(refused.is_err(), "{patch}");
    }
    assert_eq!(rig.logged().record, before);

    let rig = Rig::new(PLAN).await;
    let editing = rig.configure(json!({ "access": "edit" })).await;
    assert_eq!(code_of(editing), AgentSessionRefusal::UseStartEditing);
}

#[tokio::test]
async fn a_level_is_checked_against_the_agent_it_leads_to() {
    let rig = Rig::new(EDIT).await;
    let held = DriverLock::acquire(&rig.root.path().join("s1"))
        .await
        .unwrap();
    let elsewhere = rig.configure(json!({ "pinned": true })).await;
    assert_eq!(code_of(elsewhere), AgentSessionRefusal::HeldElsewhere);
    drop(held);
    rig.let_go().await;

    let not_offered = AgentSessionRefusal::PermissionNotOffered;
    let auto = rig.configure(json!({ "permission": "auto" })).await;
    assert_eq!(code_of(auto), not_offered);
    let only = |permission| Capabilities {
        permissions: vec![permission],
        ..fake::capabilities()
    };
    rig.host.world(|world| {
        let codex = only(Permission::AskAll);
        world.previews.insert(Agent::Codex, Ok(codex));
        let gone = AppError::Command("Copilot CLI not found.".into());
        world.previews.insert(Agent::Copilot, Err(gone));
    });
    // The level the session has counts too, and is never swapped for another one.
    let codex = rig.configure(json!({ "agent": "codex" })).await;
    assert_eq!(code_of(codex), not_offered);
    let unread = rig.configure(json!({ "agent": "copilot" })).await;
    assert!(unread.unwrap_err().to_string().contains("not found"));
    let record = rig.logged().record;
    assert_eq!((record.agent, &*record.model), (Agent::Claude, "m"));

    // With a level it offers in the same change it works, and its models are its own.
    let patch = json!({ "agent": "codex", "permission": "askAll" });
    let told = rig.configure(patch).await.unwrap();
    assert_eq!(told, result(&[], &["agent", "permission"]));
    let record = rig.logged().record;
    assert_eq!(
        (record.agent, record.permission),
        (Agent::Codex, Permission::AskAll)
    );
    assert_eq!((&*record.model, &*record.effort), ("", ""));
    let page = Box::new(TestPage::new());
    let shown = rig.handle.open(2, page).await.unwrap().capabilities;
    assert_eq!(shown.permissions, [Permission::AskAll]);
    // The same agent again keeps the model that was picked for it.
    let patch = json!({ "agent": "codex", "model": "big" });
    rig.configure(patch).await.unwrap();
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    assert_eq!(rig.logged().record.model, "big");
}

#[tokio::test]
async fn a_live_change_reaches_the_running_turn() {
    let rig = Rig::new(EDIT).await;
    let can = Capabilities {
        model_live: false,
        ..fake::capabilities()
    };
    rig.script.set_capabilities([can]);
    rig.started("go").await;
    rig.script.hold("configure");
    let handle = rig.handle.clone();
    let change = |patch: Value| {
        let handle = handle.clone();
        let patch = serde_json::from_value(patch).unwrap();
        tokio::spawn(async move { handle.configure(patch).await.unwrap() })
    };
    let first = change(json!({ "permission": "askAll", "model": "m2" }));
    let settings = rig.configured(1).await;
    assert_eq!(settings.permission, Permission::AskAll);
    assert_eq!(settings.model, "m", "the driver can't change that one live");
    // A second change on its heels doesn't bring the first one's old value back.
    let second = change(json!({ "access": "plan" }));
    let logged = |event: &SessionEvent| match event {
        SessionEvent::SessionPatched { patch } => patch.access,
        _ => None,
    };
    rig.page.see("the second change", 1, logged).await;
    rig.script.release("configure");
    let settings = rig.configured(2).await;
    let pair = (settings.permission, settings.access);
    assert_eq!(pair, (Permission::AskAll, Access::Plan));
    rig.script.release("configure");
    assert_eq!(first.await.unwrap(), result(&["permission"], &["model"]));
    assert_eq!(second.await.unwrap(), result(&["access"], &[]));
    rig.look().await;
    assert_eq!(rig.page.count("turnEnded"), 0);
}

#[tokio::test]
async fn a_live_change_the_driver_cant_make_waits_for_the_next_turn() {
    for (applied, fails, calls) in [
        (
            Applied::Reopen,
            false,
            &["configure", "close", "open", "startTurn"][..],
        ),
        (Applied::Now, true, &["configure", "startTurn"]),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        rig.script.set_applied(applied);
        if fails {
            rig.script.fail("configure", "busy");
        }
        let told = rig.configure(json!({ "permission": "askAll" })).await;
        assert_eq!(told.unwrap(), result(&[], &["permission"]));
        rig.script.mend("configure");
        assert_eq!(rig.look().await.phase, Phase::Running);
        rig.finish(1).await;
        if fails {
            // The driver may have taken it all the same, so going back is said too.
            let back = json!({ "permission": "editFreely" });
            let told = rig.configure(back).await.unwrap();
            assert_eq!(told, result(&["permission"], &[]));
        }
        rig.started("on").await;
        assert_eq!(rig.script.names()[3..], *calls);
    }
}

pub(super) fn to(level: &str) -> Value {
    json!({ "permission": level })
}

/// What the driver took for the next turn isn't what the running one has, however often the user
/// picks it.
#[tokio::test]
async fn a_level_that_waits_isnt_told_as_in_force() {
    let now = result(&["permission"], &[]);
    let later = result(&[], &["permission"]);
    for ends_first in [false, true] {
        let rig = Rig::new(EDIT).await;
        let mut can = fake::capabilities();
        can.permissions.push(Permission::Auto);
        rig.script.set_capabilities([can]);
        rig.started("go").await;
        assert_eq!(rig.configure(to("full")).await.unwrap(), now);
        // The driver has it already and isn't asked.
        rig.script.set_applied(Applied::Reopen);
        assert_eq!(rig.configure(to("full")).await.unwrap(), now);
        rig.script.set_applied(Applied::NextTurn);
        assert_eq!(rig.configure(to("askAll")).await.unwrap(), later);
        rig.script.set_applied(Applied::Reopen);
        assert_eq!(rig.configure(to("auto")).await.unwrap(), later);
        rig.configured(3).await;
        if ends_first {
            rig.finish(1).await;
        }
        // A turn that the CLI begins next wouldn't have it either.
        assert_eq!(rig.configure(to("askAll")).await.unwrap(), later);
        if !ends_first {
            rig.finish(1).await;
        }

        // A turn of the CLI's own doesn't bring it.
        rig.emit(cli_turn(None)).await;
        rig.page.phase(Phase::Running).await;
        assert_eq!(rig.configure(to("askAll")).await.unwrap(), later);
        rig.finish(2).await;
        // Ours does.
        rig.started("on").await;
        assert_eq!(rig.configure(to("askAll")).await.unwrap(), now);
        let asked = rig.script.names().into_iter();
        let asked = asked.filter(|name| *name == "configure").count();
        assert_eq!(asked, 3, "nothing new for the driver to hear");
    }
}

/// The CLI's own turn began before ours, whose settings only ours has.
#[tokio::test]
async fn a_level_waits_with_the_turn_that_brings_it() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.script.set_applied(Applied::NextTurn);
    rig.configure(to("askAll")).await.unwrap();
    rig.finish(1).await;
    rig.started("on").await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    let told = rig.configure(to("askAll")).await.unwrap();
    assert_eq!(told, result(&[], &["permission"]));
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    assert_eq!(rig.look().await.phase, Phase::Running);
    let told = rig.configure(to("askAll")).await.unwrap();
    assert_eq!(told, result(&["permission"], &[]));
}

/// Nobody knows what is in force, the old level included.
#[tokio::test]
async fn a_change_taken_in_part_is_told_as_nothing_in_force() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.script.set_applied(Applied::InPart);
    let later = result(&[], &["permission"]);
    assert_eq!(rig.configure(to("full")).await.unwrap(), later);
    assert_eq!(rig.configure(to("editFreely")).await.unwrap(), later);
    rig.look().await;
    assert_eq!(rig.script.names()[2..], ["configure"; 2]);
    rig.finish(1).await;
    rig.started("on").await;
    let calls = ["configure", "close", "open", "startTurn"];
    assert_eq!(rig.script.names()[4..], calls);
}

/// What went wrong was one pick. The next is made on what the driver had before it, and what the
/// driver says of it counts.
#[tokio::test]
async fn a_pick_after_one_that_went_wrong_reaches_the_driver() {
    let now = result(&["permission"], &[]);
    let later = result(&[], &["permission"]);
    let seen = |settings: &TurnSettings| (settings.model.clone(), settings.permission);
    for (fails, answer, told) in [
        (true, Applied::Now, &now),
        (false, Applied::Now, &now),
        (true, Applied::NextTurn, &later),
        (false, Applied::NextTurn, &later),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        rig.script.set_applied(Applied::InPart);
        if fails {
            rig.script.fail("configure", "no such model");
        }
        let typo = rig.configure(json!({ "model": "typo" })).await.unwrap();
        assert_eq!(typo, result(&[], &["model"]));
        rig.script.mend("configure");
        // The level it had isn't known to be there any more, and a refusal doesn't change that.
        rig.script.set_applied(Applied::Reopen);
        for times in [2, 3] {
            let told = rig.configure(to("editFreely")).await.unwrap();
            assert_eq!(told, later);
            let had = ("m".to_string(), Permission::EditFreely);
            assert_eq!(seen(&rig.configured(times).await), had);
        }
        rig.script.set_applied(answer);
        assert_eq!(rig.configure(to("askAll")).await.unwrap(), *told);
        let picked = ("m".to_string(), Permission::AskAll);
        assert_eq!(seen(&rig.configured(4).await), picked);
        // Known again.
        assert_eq!(rig.configure(to("askAll")).await.unwrap(), *told);
        rig.finish(1).await;
        rig.started("on").await;
        let next = ("typo".to_string(), Permission::AskAll);
        assert_eq!(seen(&rig.configured(5).await), next);
        let calls = ["configure"; 5].into_iter().chain(["startTurn"]);
        assert_eq!(rig.script.names()[2..], calls.collect::<Vec<_>>());
    }
}

/// Also while other things are picked, and when the user goes back to what the turn had.
#[tokio::test]
async fn a_level_stays_marked_while_nobody_knows_what_runs() {
    for fails in [true, false] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        let servers = json!({ "mcpServers": ["linear"] });
        let later = result(&[], &["mcpServers"]);
        assert_eq!(rig.configure(servers.clone()).await.unwrap(), later);
        rig.script.set_applied(Applied::InPart);
        if fails {
            rig.script.fail("configure", "no answer");
        }
        let told = rig.configure(to("full")).await.unwrap();
        assert_eq!(told, result(&[], &["permission"]));
        // Nothing of these is the driver's to answer.
        assert_eq!(rig.configure(servers.clone()).await.unwrap(), later);
        rig.marks(&["permission", "mcpServers"]).await;
        let told = rig.configure(json!({ "agent": "codex" })).await.unwrap();
        assert_eq!(told, result(&[], &["agent"]));
        let agents = ["agent", "model", "effort"];
        rig.marks(&[&agents[..], &["permission", "mcpServers"]].concat())
            .await;
        let back = json!({ "agent": "claude", "model": "m", "effort": "high" });
        rig.configure(back).await.unwrap();
        rig.marks(&["permission", "mcpServers"]).await;

        rig.script.mend("configure");
        rig.script.set_applied(Applied::Now);
        let told = rig.configure(to("full")).await.unwrap();
        assert_eq!(told, result(&["permission"], &[]));
        assert_eq!(rig.configure(servers.clone()).await.unwrap(), later);
        rig.marks(&["mcpServers"]).await;

        // The CLI can begin a turn by itself, so it counts at rest too.
        rig.script.fail("configure", "no answer");
        rig.configure(to("askAll")).await.unwrap();
        rig.finish(1).await;
        for level in ["askAll", "full"] {
            let told = rig.configure(to(level)).await.unwrap();
            assert_eq!(told, result(&[], &["permission"]));
            rig.marks(&["permission", "mcpServers"]).await;
        }
        assert_eq!(rig.configure(servers).await.unwrap(), later);
    }
}

/// The last turn had the level that the user goes back to, and a turn that the CLI begins next
/// may have the other one.
#[tokio::test]
async fn a_change_at_rest_without_an_answer_is_told_as_one() {
    let later = result(&[], &["permission"]);
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.finish(1).await;
    rig.script.fail("configure", "no answer");
    assert_eq!(rig.configure(to("full")).await.unwrap(), later);
    rig.script.mend("configure");
    for applied in [Applied::Reopen, Applied::InPart] {
        rig.script.set_applied(applied);
        assert_eq!(rig.configure(to("editFreely")).await.unwrap(), later);
    }
    rig.emit(cli_turn(None)).await;
    rig.page.phase(Phase::Running).await;
    assert_eq!(rig.configure(to("editFreely")).await.unwrap(), later);
    rig.finish(2).await;

    rig.script.set_applied(Applied::Now);
    let told = rig.configure(to("editFreely")).await.unwrap();
    assert_eq!(told, result(&["permission"], &[]));

    // Whatever it says of the next message's settings, that one goes out once.
    rig.script.set_applied(Applied::InPart);
    assert_eq!(rig.configure(to("full")).await.unwrap(), later);
    let so_far = rig.script.names().len();
    rig.started("on").await;
    let calls = ["configure", "close", "open", "startTurn"];
    assert_eq!(rig.script.names()[so_far..], calls);
    let told = rig.configure(to("full")).await.unwrap();
    assert_eq!(told, result(&["permission"], &[]));
}

/// The driver may have taken the stricter level all the same, and what is known is the looser
/// one: another model must not bring that back.
#[tokio::test]
async fn a_model_never_undoes_a_level_that_isnt_known() {
    let model = |name: &str| json!({ "model": name });
    let now = result(&["model"], &[]);
    let later = result(&[], &["model"]);
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    // After a model that went wrong, the right one is sent.
    rig.script.fail("configure", "no such model");
    assert_eq!(rig.configure(model("typo")).await.unwrap(), later);
    rig.script.mend("configure");
    assert_eq!(rig.configure(model("m2")).await.unwrap(), now);

    rig.script.fail("configure", "no answer");
    rig.configure(to("askAll")).await.unwrap();
    rig.script.mend("configure");
    for name in ["m3", "m4"] {
        assert_eq!(rig.configure(model(name)).await.unwrap(), later);
    }
    rig.look().await;
    assert_eq!(rig.script.names()[2..], ["configure"; 3]);
    let told = rig.configure(to("askAll")).await.unwrap();
    assert_eq!(told, result(&["permission"], &[]));
    assert_eq!(rig.configure(model("m5")).await.unwrap(), now);
    let settings = rig.configured(5).await;
    let has = (&*settings.model, settings.permission);
    assert_eq!(has, ("m5", Permission::AskAll));
}

/// The way back didn't get through either, so the stricter level may still be there.
#[tokio::test]
async fn a_failed_way_back_doesnt_make_the_level_known() {
    let model = |name: &str| json!({ "model": name });
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.script.fail("configure", "no answer");
    rig.configure(to("askAll")).await.unwrap();
    rig.configure(to("editFreely")).await.unwrap();
    rig.script.mend("configure");
    let later = result(&[], &["model"]);
    assert_eq!(rig.configure(model("m2")).await.unwrap(), later);
    rig.look().await;
    assert_eq!(rig.script.names()[2..], ["configure"; 2]);

    let told = rig.configure(to("askAll")).await.unwrap();
    assert_eq!(told, result(&["permission"], &[]));
    let now = result(&["model"], &[]);
    assert_eq!(rig.configure(model("m3")).await.unwrap(), now);
    let settings = rig.configured(4).await;
    let has = (&*settings.model, settings.permission);
    assert_eq!(has, ("m3", Permission::AskAll));
}

/// The record has the level that didn't get through.
#[tokio::test]
async fn a_turn_of_the_clis_own_is_shown_at_the_last_known_level() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.script.fail("configure", "busy");
    rig.configure(to("askAll")).await.unwrap();
    rig.finish(1).await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    let logged = rig.logged();
    assert_eq!(logged.record.permission, Permission::AskAll);
    let turn = logged.turns.last().unwrap();
    assert_eq!(turn.permission, Permission::EditFreely);
}

/// The driver takes no turn on this connection any more, so each one has to ask for its
/// settings, which gets it a new one.
#[tokio::test]
async fn a_turn_after_a_refused_start_says_its_settings_again() {
    for is_withdrawn in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.finish(1).await;
        rig.script.set_applied(Applied::Reopen);
        rig.script.fail("startTurn", "a new connection, please");
        rig.script.hold("startTurn");
        rig.send_and_forget("two");
        rig.script.called("startTurn", 2).await;
        if is_withdrawn {
            rig.emit(cli_turn(None)).await;
            rig.page.phase(Phase::Running).await;
            rig.look().await;
        }
        rig.script.hold("configure");
        rig.script.release("startTurn");
        if is_withdrawn {
            rig.look().await;
            rig.emit(turn_done(Outcome::Done)).await;
        } else {
            assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
            rig.page.phase(Phase::Idle).await;
            rig.send_and_forget("three");
        }
        rig.configured(1).await;
        rig.script.mend("startTurn");
        rig.script.release("configure");
        rig.script.called("startTurn", 3).await;
        let calls = ["configure", "close", "open", "startTurn"];
        assert_eq!(rig.script.names()[3..], calls, "{is_withdrawn}");
    }
}

/// The message is sent while a change is on its way and another one waits behind it. Whatever
/// becomes of the first, the turn never starts on a guess.
#[tokio::test]
async fn a_start_never_overtakes_a_change() {
    let now = result(&["permission"], &[]);
    let later = result(&[], &["permission"]);
    let reopened = ["close", "open", "startTurn"];
    let (full, freely) = (Permission::Full, Permission::EditFreely);
    // What becomes of the first; what a driver like Claude's says after that; what the two picks
    // are told; the levels it is asked for.
    for (first, then, told, asked) in [
        (
            None,
            Applied::Reopen,
            [&later, &later],
            &[full, freely, freely][..],
        ),
        (
            Some(Applied::InPart),
            Applied::Reopen,
            [&later, &later],
            &[full, freely, freely],
        ),
        (
            Some(Applied::Reopen),
            Applied::Now,
            [&later, &now],
            &[full, freely],
        ),
        (
            Some(Applied::Now),
            Applied::Now,
            [&now, &now],
            &[full, freely, freely],
        ),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.started("one").await;
        rig.finish(1).await;
        rig.script.hold("configure");
        let pick = |level: &str| {
            let handle = rig.handle.clone();
            let patch = serde_json::from_value(to(level)).unwrap();
            tokio::spawn(async move { handle.configure(patch).await.unwrap() })
        };
        let picks = [pick("full"), pick("editFreely")];
        let logged = |event: &SessionEvent| match event {
            SessionEvent::SessionPatched { patch } => patch.permission,
            _ => None,
        };
        rig.page.see("both picks", 2, logged).await;
        assert_eq!(rig.configured(1).await.permission, full);
        rig.send_and_forget("two");
        // Prepared, so it is on its way to the driver.
        let before = |event: &SessionEvent| match event {
            SessionEvent::TurnPatched { before, .. } => before.clone(),
            _ => None,
        };
        rig.page.see("its turn", 2, before).await;
        // One after the message is for the turn after it.
        assert_eq!(rig.configure(to("askAll")).await.unwrap(), later);
        assert_eq!(rig.script.names()[2..], ["configure"], "{first:?}");
        match first {
            Some(applied) => rig.script.set_applied(applied),
            None => rig.script.fail("configure", "no answer"),
        }
        rig.script.release("configure");
        for (at, level) in asked.iter().enumerate().skip(1) {
            assert_eq!(rig.configured(at + 1).await.permission, *level, "{first:?}");
            assert_eq!(rig.script.names().len(), 3 + at, "{first:?}");
            rig.script.mend("configure");
            rig.script.set_applied(then);
            rig.script.release("configure");
        }
        rig.asked(2).await;
        rig.look().await;
        for (pick, told) in picks.into_iter().zip(told) {
            assert_eq!(pick.await.unwrap(), *told, "{first:?}");
        }
        let starts = match then {
            Applied::Reopen => &reopened[..],
            _ => &reopened[2..],
        };
        assert_eq!(rig.script.names()[2 + asked.len()..], *starts, "{first:?}");
        assert_eq!(rig.logged().turns[1].permission, freely);
        assert!(rig.logged().queue.is_empty());
    }
}

#[tokio::test]
async fn a_turn_never_starts_on_a_change_taken_in_part() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.finish(1).await;
    rig.host.world(|world| world.mcp = vec![linear()]);
    rig.script.set_applied(Applied::InPart);
    rig.started("on").await;
    let calls = ["configure", "close", "open", "startTurn"];
    assert_eq!(rig.script.names()[2..], calls);

    // The CLI's own turn took its place, and goes on as it is.
    rig.finish(2).await;
    rig.host.world(|world| world.mcp = Vec::new());
    rig.script.hold("configure");
    rig.send_and_forget("more");
    rig.configured(2).await;
    rig.emit(cli_turn(None)).await;
    rig.look().await;
    // Once for the turn's, and once for the pick, which is sent although nothing changes.
    rig.script.release("configure");
    rig.script.release("configure");
    let told = rig.configure(to("editFreely")).await.unwrap();
    assert_eq!(told, result(&[], &["permission"]));
}

/// Also when the turn wants what the driver had before it: a part of the change may be there.
#[tokio::test]
async fn a_turn_after_a_failed_change_says_its_settings_again() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.finish(1).await;
    rig.host.world(|world| world.mcp = vec![linear()]);
    rig.script.fail("configure", "no answer");
    rig.send_and_forget("on");
    assert_eq!(rig.page.ended(2).await.0, Outcome::Failed);
    rig.page.phase(Phase::Idle).await;
    rig.host.world(|world| world.mcp = Vec::new());
    rig.script.mend("configure");
    rig.started("more").await;
    let calls = ["configure", "configure", "startTurn"];
    assert_eq!(rig.script.names()[2..], calls);
}

pub(super) fn linear() -> ResolvedMcp {
    let server = json!({ "id": "linear", "name": "Linear", "transport": "stdio", "command": "c",
        "args": [], "env": [], "url": "", "headers": [] });
    ResolvedMcp(serde_json::from_value(server).unwrap())
}

/// What is set while another agent is picked is for the next turn, and so is what comes with
/// picking the one that works again.
#[tokio::test]
async fn a_live_change_brings_nothing_else_along() {
    let fields = [
        ("permission", json!("full")),
        ("access", json!("plan")),
        ("model", json!("m2")),
        ("effort", json!("low")),
    ];
    let shown = |settings: &TurnSettings| {
        json!({ "permission": settings.permission, "access": settings.access,
            "model": settings.model, "effort": settings.effort })
    };
    let runs = json!({ "permission": "editFreely", "access": "edit", "model": "m",
        "effort": "high" });
    for (set, its) in &fields {
        for (asked, value) in fields.iter().filter(|(name, _)| name != set) {
            let rig = Rig::new(EDIT).await;
            rig.started("go").await;
            let patch = json!({ "agent": "codex", *set: its });
            let told = rig.configure(patch).await.unwrap();
            let mut named = ["agent", *set];
            named.sort_unstable();
            assert_eq!(told, result(&[], &named));
            let patch = json!({ "agent": "claude", *asked: value });
            let told = rig.configure(patch).await.unwrap();
            let mut named = ["agent", *asked];
            named.sort_unstable();
            assert_eq!(told, result(&[], &named), "{set}, then {asked}");
            // Pressed once more, now that its agent is the picked one.
            let told = rig.configure(json!({ *asked: value })).await.unwrap();
            assert_eq!(told, result(&[*asked], &[]));
            let mut expected = runs.clone();
            expected[*asked] = value.clone();
            let settings = rig.configured(1).await;
            assert_eq!(shown(&settings), expected, "{set}, then {asked}");

            // The next turn has all of it.
            rig.finish(1).await;
            rig.started("on").await;
            let record = rig.logged().record;
            let settings = rig.configured(2).await;
            assert_eq!(settings.permission, record.permission);
            assert_eq!(settings.access, record.access);
            assert_eq!(
                (settings.model, settings.effort),
                (record.model, record.effort)
            );
        }
    }
}

/// As the page sends it: with a model and an effort nobody pressed.
#[tokio::test]
async fn an_agent_that_is_picked_again_works_on_as_it_did() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let told = rig.configure(json!({ "model": "m2" })).await.unwrap();
    assert_eq!(told, result(&["model"], &[]));
    assert_eq!(rig.configured(1).await.model, "m2");
    let patch = json!({ "agent": "codex", "permission": "full" });
    rig.configure(patch).await.unwrap();
    let patch = json!({ "agent": "claude", "model": "m", "effort": "low", "access": "plan" });
    let told = rig.configure(patch).await.unwrap();
    assert_eq!(told, result(&[], &["access", "agent", "effort", "model"]));
    rig.look().await;
    let changes = rig.script.names().into_iter();
    assert_eq!(changes.filter(|name| *name == "configure").count(), 1);

    rig.finish(1).await;
    rig.started("on").await;
    let next = rig.configured(2).await;
    assert_eq!((&*next.model, &*next.effort), ("m", "low"));
    let level = (next.access, next.permission);
    assert_eq!(level, (Access::Plan, Permission::Full));
}

/// One that waits for a call before it isn't changed by what the user picks meanwhile.
#[tokio::test]
async fn a_live_change_that_waits_stays_what_it_was() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.script.hold("configure");
    let change = |patch: Value| {
        let handle = rig.handle.clone();
        let patch = serde_json::from_value(patch).unwrap();
        tokio::spawn(async move { handle.configure(patch).await.unwrap() })
    };
    let first = change(json!({ "effort": "low" }));
    rig.configured(1).await;
    let second = change(json!({ "model": "m2", "permission": "askAll" }));
    let logged = |event: &SessionEvent| match event {
        SessionEvent::SessionPatched { patch } => patch.permission,
        _ => None,
    };
    rig.page.see("the second change", 1, logged).await;
    let patch = json!({ "agent": "codex", "permission": "full" });
    rig.configure(patch).await.unwrap();
    rig.configure(json!({ "agent": "claude" })).await.unwrap();
    rig.script.release("configure");
    let settings = rig.configured(2).await;
    rig.script.release("configure");
    let told = (first.await.unwrap(), second.await.unwrap());
    let expected = result(&["model", "permission"], &[]);
    assert_eq!(told, (result(&["effort"], &[]), expected));
    assert_eq!(settings.permission, Permission::AskAll);
    assert_eq!((&*settings.model, &*settings.effort), ("m2", "low"));
}

pub(super) fn with_draft(rig: &Rig) {
    let drafts = rig.root.path().join("drafts");
    std::fs::create_dir_all(drafts.join("d1")).unwrap();
    std::fs::write(drafts.join("d1/f1"), "data").unwrap();
    rig.host.world(|world| world.drafts = drafts);
}

/// A message for the agent that works, with the file of `with_draft`.
fn stop_there(rig: &Rig) -> impl Future<Output = AppResult<Sent>> + Send + 'static {
    let mut prompt = plain_prompt("Claude, stop there");
    let file = json!({ "id": "f1", "name": "a.png", "mime": "image/png", "bytes": 4 });
    prompt.attachments = vec![serde_json::from_value(file).unwrap()];
    let handle = rig.handle.clone();
    async move {
        let sent = handle.send(prompt, Delivery::Steer, Some("d1".into()));
        let sent = tokio::time::timeout(HANG_GUARD, sent);
        sent.await.expect("the message is answered")
    }
}

/// Said before anything is taken: the page puts the text and its files back.
#[tokio::test]
async fn a_steer_for_the_one_that_works_never_goes_to_the_one_picked() {
    let refused = |rig: &Rig| {
        let sent = stop_there(rig);
        async move { sent.await.unwrap_err().to_string() }
    };
    let is_untouched = |rig: &Rig, turns: usize| {
        let logged = rig.logged();
        assert_eq!((logged.turns.len(), logged.queue.len()), (turns, 0));
        assert!(rig.root.path().join("drafts/d1/f1").exists());
    };

    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.send("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    assert_eq!(
        refused(&rig).await,
        "Claude is still starting, so this wasn't sent. Try again in a moment."
    );
    is_untouched(&rig, 1);
    gate.add_permits(9);
    rig.asked(1).await;
    assert_eq!(rig.deliver("now", Delivery::Steer).await, Sent::Steered);
    rig.script.hold("interrupt");
    rig.handle.stop().await.unwrap();
    assert_eq!(
        refused(&rig).await,
        "Claude is stopping, so this wasn't sent."
    );
    rig.script.release("interrupt");
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.page.ended(1).await;
    rig.page.phase(Phase::Idle).await;
    let finished = "Claude has finished, so this wasn't sent.";
    assert_eq!(refused(&rig).await, finished);
    is_untouched(&rig, 1);
    // It is Claude's own again.
    rig.configure(json!({ "agent": "claude" })).await.unwrap();
    assert_eq!(rig.deliver("on", Delivery::Steer).await, Sent::Started);

    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.script.set_capabilities([Capabilities {
        steer: false,
        ..fake::capabilities()
    }]);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    assert_eq!(
        refused(&rig).await,
        "Claude can't read a message while it works, so this wasn't sent."
    );
    is_untouched(&rig, 1);
}

const FINISHED: &str = "Claude has finished, so this wasn't sent.";

fn steers_of(session: &LoadedSession) -> Vec<SteerState> {
    let items = session.turns.iter().flat_map(|turn| &turn.items);
    let steers = items.filter_map(|item| match item {
        Item::Steer { state, .. } => Some(*state),
        _ => None,
    });
    steers.collect()
}

/// Its call went well, so nobody waits for an answer any more when it comes back.
#[tokio::test]
async fn a_steer_nobody_read_never_goes_to_the_agent_picked_meanwhile() {
    for how in ["held", "loose", "exited", "failed"] {
        let rig = Rig::new(EDIT).await;
        with_draft(&rig);
        rig.started("go").await;
        // Whichever of the two is picked as it is sent.
        let is_picked_first = matches!(how, "held" | "exited");
        if is_picked_first {
            rig.configure(json!({ "agent": "codex" })).await.unwrap();
        }
        assert_eq!(stop_there(&rig).await.unwrap(), Sent::Steered);
        let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
            unreachable!()
        };
        if !is_picked_first {
            rig.configure(json!({ "agent": "codex" })).await.unwrap();
        }
        let outcome = match how {
            "failed" => Outcome::Failed,
            _ => Outcome::Done,
        };
        let mut end = turn_done(outcome);
        if let (DriverEvent::TurnDone { held_steers, .. }, "held") = (&mut end, how) {
            held_steers.push(item_id);
        }
        rig.emit(match how {
            "exited" => exited("gone"),
            _ => end,
        })
        .await;
        rig.page.checkpointed(1).await;
        if how == "held" {
            rig.host.fire(Timer::HeldSteer).await;
        }
        rig.page.phase(Phase::Idle).await;
        let logged = rig.logged();
        assert_eq!(steers_of(&logged), [SteerState::Returned], "{how}");
        assert_eq!((logged.turns.len(), logged.queue.len()), (1, 0), "{how}");
        assert_eq!(rig.page.count("queueChanged"), 0, "{how}");
        // What the user sends to the one they picked goes there alone.
        assert_eq!(rig.send("Codex, go").await, Sent::Started);
        let next = rig.logged().turns.pop().unwrap();
        let what = (next.agent, &*next.prompt.text);
        assert_eq!(what, (Agent::Codex, "Codex, go"));
    }
}

/// Nobody was there to take it when the app closed. The page that is there next hears of it.
#[tokio::test]
async fn a_steer_from_before_a_restart_comes_back_to_the_user() {
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    assert_eq!(stop_there(&rig).await.unwrap(), Sent::Steered);
    rig.handle.shutdown().await;
    assert_eq!(steers_of(&rig.logged()), [SteerState::Sent]);

    let rig = Rig::over(rig.root, rig.script).await;
    rig.configure(json!({ "pinned": true })).await.unwrap();
    let returned = |event: &SessionEvent| match event {
        SessionEvent::ItemUpserted {
            item: Item::Steer { state, prompt, .. },
            ..
        } => (*state == SteerState::Returned).then(|| prompt.text.clone()),
        _ => None,
    };
    let text = rig.page.see("the message", 1, returned).await;
    assert_eq!(text, "Claude, stop there");
    let logged = rig.logged();
    assert_eq!((logged.turns.len(), logged.queue.len()), (1, 0));
}

/// A page that only watched leaves its draft alone until the session is free.
#[tokio::test]
async fn a_page_hears_that_the_session_is_free_before_what_comes_back() {
    for is_another_picked in [false, true] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        rig.steered("quick").await;
        if is_another_picked {
            rig.configure(json!({ "agent": "codex" })).await.unwrap();
        }
        // As a crash leaves it, and another window has it as the page opens.
        let log = std::fs::read(rig.root.path().join("s1/log.jsonl")).unwrap();
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("s1");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("log.jsonl"), log).unwrap();
        let held = DriverLock::acquire(&dir).await.unwrap().unwrap();
        let rig = Rig::over(root, rig.script.clone()).await;
        drop(held);
        rig.let_go().await;
        assert_eq!(steers_of(&rig.logged()), [SteerState::Sent]);

        rig.configure(json!({ "pinned": true })).await.unwrap();
        let events = rig.page.events();
        let at = |is: &dyn Fn(&SessionEvent) -> bool| events.iter().position(|(_, e)| is(e));
        let free = at(&|event| match event {
            SessionEvent::ConnectionChanged { held_elsewhere, .. } => !held_elsewhere,
            _ => false,
        });
        let returned = at(&|event| match event {
            SessionEvent::ItemUpserted {
                item: Item::Steer { state, .. },
                ..
            } => *state == SteerState::Returned,
            _ => false,
        });
        assert!(free.is_some() && free < returned, "{free:?} {returned:?}");
    }
}

/// It has gone back to the user, and then its agent says that it has it after all.
#[tokio::test]
async fn a_steer_that_is_read_after_it_came_back_was_read() {
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    assert_eq!(stop_there(&rig).await.unwrap(), Sent::Steered);
    let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    assert_eq!(steers_of(&rig.logged()), [SteerState::Returned]);
    rig.emit(DriverEvent::SteerRead { item_id }).await;
    rig.look().await;
    assert_eq!(steers_of(&rig.logged()), [SteerState::Read]);
}

/// The session is as if the message had never been sent, and its sender has the file again.
fn came_back(rig: &Rig, turns: usize) {
    let logged = rig.logged();
    let queue: Vec<_> = logged.queue.iter().map(|one| &one.prompt.text).collect();
    assert_eq!((logged.turns.len(), queue), (turns, vec![]));
    assert_eq!(steers_of(&logged), [SteerState::Returned]);
    for place in ["drafts/d1/f1", "s1/attachments/f1"] {
        let file = std::fs::read_to_string(rig.root.path().join(place));
        assert_eq!(file.unwrap(), "data", "{place}");
    }
}

/// The queue is the picked agent's, so it never has what was meant for the one that works.
#[tokio::test]
async fn a_steer_the_agent_refuses_goes_back_to_its_sender() {
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    let why = "An attached file couldn't be read.";
    rig.script.fail("steer", why);
    let refused = stop_there(&rig).await;
    assert_eq!(refused.unwrap_err().to_string(), why, "Claude still works");
    came_back(&rig, 1);
    assert_eq!(rig.page.count("queueChanged"), 0, "it was in the queue");
    // It can be sent again.
    rig.script.mend("steer");
    assert_eq!(stop_there(&rig).await.unwrap(), Sent::Steered);

    // The driver tells of the turn's end first, and only then refuses.
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.hold("steer");
    let sending = tokio::spawn(stop_there(&rig));
    rig.script.called("steer", 1).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.look().await;
    assert_eq!(rig.logged().turns.len(), 1, "nobody knows yet whose it is");
    rig.script.fail("steer", "no turn is running");
    rig.script.release("steer");
    let refused = sending.await.unwrap();
    assert_eq!(refused.unwrap_err().to_string(), FINISHED);
    came_back(&rig, 1);
}

fn steer_logged(event: &SessionEvent) -> Option<()> {
    let is_steer = |item: &Item| matches!(item, Item::Steer { .. });
    matches!(event, SessionEvent::ItemUpserted { item, .. } if is_steer(item)).then_some(())
}

/// It waits behind another call when the turn ends or is stopped.
#[tokio::test]
async fn a_steer_its_agent_never_got_goes_back_to_its_sender() {
    for stops in [false, true] {
        let rig = Rig::new(EDIT).await;
        with_draft(&rig);
        rig.started("go").await;
        rig.script.hold("configure");
        let handle = rig.handle.clone();
        let patch = serde_json::from_value(json!({ "permission": "askAll" })).unwrap();
        let changing = tokio::spawn(async move { handle.configure(patch).await });
        rig.configured(1).await;
        rig.configure(json!({ "agent": "codex" })).await.unwrap();
        let sending = tokio::spawn(stop_there(&rig));
        rig.page.see("the message", 1, steer_logged).await;
        let expected = if stops {
            rig.handle.stop().await.unwrap();
            "Claude is stopping, so this wasn't sent."
        } else {
            rig.emit(turn_done(Outcome::Done)).await;
            FINISHED
        };
        let refused = sending.await.unwrap();
        assert_eq!(refused.unwrap_err().to_string(), expected);
        rig.script.release("configure");
        changing.await.unwrap().unwrap();
        rig.page.ended(1).await;
        rig.page.phase(Phase::Idle).await;
        came_back(&rig, 1);
        assert!(!rig.script.names().contains(&"steer"));
    }
}

#[tokio::test]
async fn a_steer_that_isnt_its_senders_any_more_doesnt_go_back() {
    // It came from there.
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.later("later").await;
    rig.script.hold("steer");
    let id = rig.logged().queue[0].id.clone();
    rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
    rig.script.called("steer", 1).await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.fail("steer", "no turn is running");
    rig.script.release("steer");
    rig.look().await;
    // It was sent on to Claude, and nobody waits for an answer.
    let logged = rig.logged();
    assert_eq!(steers_of(&logged), [SteerState::Returned]);
    assert!(logged.queue.is_empty());

    // The agent has read it, whatever became of the call.
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.hold("steer");
    let sending = tokio::spawn(stop_there(&rig));
    let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    rig.emit(DriverEvent::SteerRead { item_id }).await;
    rig.look().await;
    rig.script.fail("steer", "it took too long");
    rig.script.release("steer");
    assert_eq!(sending.await.unwrap().unwrap(), Sent::Steered);

    // The app closes, and its page with it.
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.hold("steer");
    let sending = tokio::spawn(stop_there(&rig));
    rig.script.called("steer", 1).await;
    rig.handle.shutdown().await;
    let _ = sending.await.unwrap();
    let logged = rig.logged();
    assert_eq!(steers_of(&logged), [SteerState::Sent]);
    assert!(logged.queue.is_empty());

    // The agent that works is the picked one: the message is its next turn.
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    let gate = rig.gate_checkpoints();
    rig.script.hold("steer");
    let sending = tokio::spawn(stop_there(&rig));
    rig.script.called("steer", 1).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(1).await;
    rig.script.release("steer");
    assert_eq!(sending.await.unwrap().unwrap(), Sent::Queued);
    gate.add_permits(9);
    rig.asked(2).await;
    let next = rig.logged().turns.pop().unwrap();
    let what = (next.agent, &*next.prompt.text);
    assert_eq!(what, (Agent::Claude, "Claude, stop there"));
}

/// Whatever its driver says of the call after that: the picked agent would get it.
#[tokio::test]
async fn a_steer_whose_turn_ends_during_its_call_goes_back_to_its_sender() {
    for outcome in [Outcome::Done, Outcome::Failed, Outcome::Stopped] {
        let rig = Rig::new(EDIT).await;
        with_draft(&rig);
        rig.started("go").await;
        rig.configure(json!({ "agent": "codex" })).await.unwrap();
        rig.script.hold("steer");
        let sending = tokio::spawn(stop_there(&rig));
        rig.script.called("steer", 1).await;
        rig.emit(turn_done(outcome)).await;
        rig.page.checkpointed(1).await;
        rig.script.release("steer");
        let refused = sending.await.unwrap();
        assert_eq!(refused.unwrap_err().to_string(), FINISHED, "{outcome:?}");
        rig.page.phase(Phase::Idle).await;
        came_back(&rig, 1);
    }
}

/// Nor has the driver to say anything.
#[tokio::test]
async fn a_steer_without_an_answer_goes_back_when_its_turn_is_over() {
    struct Limit;
    impl Drop for Limit {
        fn drop(&mut self) {
            TEST_STEER_LIMIT.set(None);
        }
    }
    let _limit = Limit;
    TEST_STEER_LIMIT.set(Some(Duration::from_millis(1)));
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.during("steer", vec![turn_done(Outcome::Done)]);
    rig.script.hold("steer");
    let refused = stop_there(&rig).await;
    assert_eq!(refused.unwrap_err().to_string(), FINISHED);
    rig.page.phase(Phase::Idle).await;
    came_back(&rig, 1);
}

/// The CLI says that it will go on with a message whose call then fails.
#[tokio::test]
async fn a_steer_that_went_back_holds_nothing_up() {
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.hold("steer");
    let sending = tokio::spawn(stop_there(&rig));
    let Call::Steer { item_id, .. } = rig.script.called("steer", 1).await else {
        unreachable!()
    };
    let mut done = turn_done(Outcome::Done);
    if let DriverEvent::TurnDone { held_steers, .. } = &mut done {
        held_steers.push(item_id);
    }
    rig.emit(done).await;
    rig.page.checkpointed(1).await;
    rig.script.fail("steer", "it no longer listens");
    rig.script.release("steer");
    let refused = sending.await.unwrap();
    assert_eq!(refused.unwrap_err().to_string(), FINISHED);
    rig.page.phase(Phase::Idle).await;
    came_back(&rig, 1);
}

#[tokio::test]
async fn every_steer_that_wasnt_read_goes_back_to_its_sender() {
    let rig = Rig::new(EDIT).await;
    with_draft(&rig);
    rig.started("go").await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();
    rig.script.hold("steer");
    let in_its_call = tokio::spawn(stop_there(&rig));
    rig.script.called("steer", 1).await;
    // Both of these leave at once, when the turn ends.
    let waiting = [(); 2].map(|()| tokio::spawn(stop_there(&rig)));
    rig.page.see("every message", 3, steer_logged).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.script.release("steer");
    for sending in waiting.into_iter().chain([in_its_call]) {
        let refused = sending.await.unwrap();
        assert_eq!(refused.unwrap_err().to_string(), FINISHED);
    }
    rig.page.phase(Phase::Idle).await;
    let logged = rig.logged();
    assert_eq!((logged.turns.len(), logged.queue.len()), (1, 0));
    let called = rig.script.names();
    assert_eq!(called.iter().filter(|name| **name == "steer").count(), 1);
}

/// The user picks another agent and sends at once.
#[tokio::test]
async fn a_message_waits_for_the_change_before_it() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    let codex = Script::register("codex-3");
    rig.name_conversation(Agent::Codex, "codex-3").await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.preview_gate = Some(Arc::clone(&gate)));
    let handle = rig.handle.clone();
    let patch = serde_json::from_value(json!({ "agent": "codex" })).unwrap();
    let first = tokio::spawn(async move { handle.configure(patch).await });
    let asked = || {
        let world = rig.host.world.lock().unwrap();
        (!world.previewed.is_empty()).then_some(())
    };
    until(&rig.host.changed, "the preview", asked).await;
    let handle = rig.handle.clone();
    let patch = serde_json::from_value(json!({ "model": "big" })).unwrap();
    let second = tokio::spawn(async move { handle.configure(patch).await });
    assert_eq!(rig.send("two").await, Sent::Queued);
    gate.add_permits(9);
    first.await.unwrap().unwrap();
    second.await.unwrap().unwrap();
    codex.called("startTurn", 1).await;
    let turn = rig.logged().turns[1].clone();
    assert_eq!((turn.agent, &*turn.model), (Agent::Codex, "big"));
}

/// What the user changes while a turn is being prepared is for the one after it.
#[tokio::test]
async fn a_turn_being_prepared_keeps_what_it_was_started_with() {
    let rig = Rig::new(EDIT).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.send("go").await;
    let patch = json!({ "agent": "codex", "access": "plan" });
    rig.configure(patch).await.unwrap();
    gate.add_permits(9);
    let Call::Open { instructions, .. } = rig.script.called("open", 1).await else {
        unreachable!()
    };
    assert_eq!(instructions, "Edit instructions");
    rig.asked(1).await;
    // Once ours runs, there is no other turn beside it.
    rig.emit(text("m", "hm", false)).await;
    rig.emit(cli_turn(None)).await;
    rig.finish(1).await;
    rig.emit(cli_turn(Some("a wake-up"))).await;
    rig.look().await;
    let agents: Vec<_> = rig
        .logged()
        .turns
        .iter()
        .map(|t| (t.agent, t.access))
        .collect();
    let claude = (Agent::Claude, Access::Edit);
    assert_eq!(agents, [claude, claude], "the CLI's own turn is its own");
}

// ------------------------------------------------------------- another agent

#[tokio::test]
async fn another_agent_takes_over_with_what_it_hasnt_seen() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("one").await;
    let id = "c1".to_string();
    let replaces = false;
    rig.emit(DriverEvent::NativeId { id, replaces }).await;
    rig.emit(question("q")).await;
    rig.finish(1).await;
    let codex = Script::register("codex-4");
    rig.switch_to("codex-4").await;
    assert_eq!(
        rig.logged().requests.len(),
        1,
        "nothing has changed hands yet"
    );

    rig.send("two").await;
    let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
        unreachable!()
    };
    assert_eq!(text, "[one] two");
    assert_eq!(
        closed_by(&rig.page),
        [(format!("{turn}/q"), ClosedBy::Agent)]
    );
    let id = "x1".to_string();
    codex.emit(DriverEvent::NativeId { id, replaces }).await;
    codex.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;
    rig.page.phase(Phase::Idle).await;
    let record = rig.logged().record;
    let ids = record.conversations.values().map(|c| c.native_id.clone());
    assert_eq!(
        ids.collect::<Vec<_>>(),
        [Some("c1".into()), Some("x1".into())]
    );

    // Back again, with the other one's connection still open: only what it missed.
    rig.configure(json!({ "agent": "claude" })).await.unwrap();
    assert!(
        !codex.names().contains(&"close"),
        "not before the next turn"
    );
    rig.started("three").await;
    codex.called("close", 1).await;
    let Call::StartTurn { text, .. } = rig.script.called("startTurn", 2).await else {
        unreachable!()
    };
    assert_eq!(text, "[two] three");
    let Call::Open { native_id, .. } = rig.script.called("open", 2).await else {
        unreachable!()
    };
    assert_eq!(native_id.as_deref(), Some("c1"));
}

#[tokio::test]
async fn an_agent_picked_mid_turn_leaves_its_requests_open() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("one").await;
    rig.emit(approval("r", None)).await;
    rig.page.phase(Phase::Waiting).await;
    let patch = json!({ "agent": "codex", "permission": "askAll" });
    let told = rig.configure(patch).await.unwrap();
    assert_eq!(told, result(&[], &["agent", "permission"]));
    assert_eq!(rig.look().await.requests.len(), 1);
    let yes = Reply::Approve {
        option_id: "yes".into(),
    };
    rig.handle.reply(format!("{turn}/r"), yes).await.unwrap();
    rig.script.called("reply", 1).await;
    assert!(
        !rig.script.names().contains(&"configure"),
        "it isn't told Codex's"
    );
}

#[tokio::test]
async fn a_message_after_a_change_of_agent_waits_for_the_new_one() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.finish(1).await;
    let codex = Script::register("codex-side-1");
    rig.name_conversation(Agent::Codex, "codex-side-1").await;
    rig.started("two").await;
    assert_eq!(rig.send("still Claude's").await, Sent::Steered);
    rig.script.called("steer", 1).await;
    rig.configure(json!({ "agent": "codex" })).await.unwrap();

    assert_eq!(rig.send("three").await, Sent::Queued);
    assert_eq!(rig.send("four").await, Sent::Queued);
    let queue = rig.logged().queue;
    let texts: Vec<_> = queue.iter().map(|one| one.prompt.text.as_str()).collect();
    assert_eq!(texts, ["three", "four"]);
    let id = queue[1].id.clone();
    rig.handle.queue(QueueOp::SendNow { id }).await.unwrap();
    let queue = rig.logged().queue;
    assert_eq!(queue[0].prompt.text, "four", "it only goes first");

    // Only when the user says so.
    let steered = rig.deliver("Claude, stop there", Delivery::Steer).await;
    assert_eq!(steered, Sent::Steered);
    rig.script.called("steer", 2).await;
    for call in rig.script.calls() {
        if let Call::Steer { item_id, .. } = call {
            rig.emit(DriverEvent::SteerRead { item_id }).await;
        }
    }
    rig.emit(turn_done(Outcome::Done)).await;
    let Call::StartTurn { text, .. } = codex.called("startTurn", 1).await else {
        unreachable!()
    };
    assert_eq!(text, "[one+two] four");
    assert_eq!(rig.logged().turns.last().unwrap().agent, Agent::Codex);
}

// ------------------------------------------------------------- the style of research

#[tokio::test]
async fn a_session_that_begins_to_research_has_a_style() {
    let (brainstorm, deep) = (Some(ResearchStyle::Brainstorm), Some(ResearchStyle::Deep));
    let side = json!([{ "type": "sideOf", "sessionId": "p" }]);
    let asked = json!([{ "type": "sideOf", "sessionId": "p", "byAgent": true }]);
    let research = json!({ "access": "research" });
    let with_codex = json!({ "access": "research", "agent": "codex" });
    let with_deep = json!({ "access": "research", "researchStyle": "deep" });
    let with_none = json!({ "access": "research", "researchStyle": null });
    for (links, had, change, expected) in [
        (json!([]), None, &research, brainstorm),
        (json!([]), deep, &research, deep),
        (json!([]), None, &with_deep, deep),
        (json!([]), None, &with_none, brainstorm),
        (json!([]), None, &with_codex, brainstorm),
        (json!([]), None, &json!({ "access": "edit" }), None),
        (json!([]), None, &json!({ "model": "m2" }), None),
        (side, None, &research, None),
        (asked, None, &research, None),
    ] {
        let case = format!("{links} {had:?} {change}");
        // Only a session without a folder of its own is one beside another.
        let shape = if links == json!([]) { EDIT } else { PLAN };
        let rig = Rig::new(shape).await;
        let patch = SessionPatch {
            links: Some(serde_json::from_value(links).unwrap()),
            research_style: Some(had),
            ..SessionPatch::default()
        };
        rig.write_as_another(SessionEvent::SessionPatched { patch })
            .await;
        rig.configure(change.clone()).await.unwrap();
        assert_eq!(rig.logged().record.research_style, expected, "{case}");
        rig.configure(json!({ "access": "plan" })).await.unwrap();
        assert_eq!(
            rig.logged().record.research_style,
            expected,
            "{case}, and back"
        );
    }
}

/// Whatever a change says of the style, a session at Research keeps one. One that says nothing of
/// it, or of the access, leaves it alone.
#[tokio::test]
async fn a_style_is_taken_away_only_where_none_is_needed() {
    let (brainstorm, deep) = (Some(ResearchStyle::Brainstorm), Some(ResearchStyle::Deep));
    let gone = json!({ "researchStyle": null });
    for (access, had, change, expected) in [
        (Access::Research, deep, &gone, brainstorm),
        (Access::Plan, deep, &gone, None),
        (Access::Research, None, &json!({ "model": "m2" }), None),
        (Access::Research, None, &json!({ "title": "Mine" }), None),
    ] {
        let rig = Rig::new(PLAN).await;
        let patch = SessionPatch {
            access: Some(access),
            research_style: Some(had),
            ..SessionPatch::default()
        };
        rig.write_as_another(SessionEvent::SessionPatched { patch })
            .await;
        rig.configure(change.clone()).await.unwrap();
        let style = rig.logged().record.research_style;
        assert_eq!(style, expected, "{access:?} {had:?} {change}");
    }
}

/// With the app's own instructions, which need a style.
#[tokio::test]
async fn a_session_that_begins_to_research_goes_on() {
    for (shape, has_begun) in [(PLAN, false), (PLAN, true), (EDIT, true)] {
        let rig = Rig::new(shape).await;
        rig.host.world(|world| world.real_instructions = true);
        if has_begun {
            rig.started("one").await;
            rig.finish(1).await;
        }
        rig.configure(json!({ "access": "research" }))
            .await
            .unwrap();
        let turns = rig.logged().turns.len();
        rig.send("look it up").await;
        let reached = until(&rig.page.changed, "the turn", || {
            let events = rig.page.events();
            let mut ends = events.iter().filter_map(|(_, event)| match event {
                SessionEvent::TurnEnded { error, .. } => Some(error.clone()),
                _ => None,
            });
            let phases = rig.page.phases();
            let ran = phases.iter().filter(|p| **p == Phase::Running).count();
            match ends.nth(turns) {
                Some(error) => Some(Err(error)),
                None => (ran > turns).then_some(Ok(())),
            }
        });
        assert_eq!(
            reached.await,
            Ok(()),
            "{:?}, begun: {has_begun}",
            shape.access
        );
    }
}

// ------------------------------------------------------------- allowed for the session

fn asks(id: &str, command: &str, cwd: Option<&str>) -> DriverEvent {
    let mut request = json!({
        "type": "approval", "id": id, "turnId": "", "at": 1, "action": "command",
        "title": "Run this command?", "why": "", "command": command,
        "options": [
            { "id": "yes", "effect": "allowOnce" }, { "id": "all", "effect": "allowSession" },
            { "id": "no", "effect": "decline" },
        ],
        "takesFeedback": true,
    });
    if let Some(cwd) = cwd {
        request["cwd"] = json!(cwd);
    }
    let request = serde_json::from_value(request).unwrap();
    DriverEvent::Request { request }
}

#[tokio::test]
async fn what_is_allowed_for_the_session_isnt_asked_again() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    let all = || Reply::Approve {
        option_id: "all".into(),
    };
    rig.emit(asks("r1", "npm test", None)).await;
    rig.page.phase(Phase::Waiting).await;
    rig.handle.reply(format!("{turn}/r1"), all()).await.unwrap();
    rig.page.phase(Phase::Running).await;

    rig.emit(asks("r2", "npm test", None)).await;
    let Call::Reply { request, reply } = rig.script.called("reply", 2).await else {
        unreachable!()
    };
    assert_eq!(request.id(), Some("r2"));
    let once = Reply::Approve {
        option_id: "yes".into(),
    };
    assert_eq!(reply, once, "the CLI never gets a rule of its own");
    rig.look().await;
    let user = |id: &str| (format!("{turn}/{id}"), ClosedBy::User);
    assert_eq!(closed_by(&rig.page), [user("r1"), user("r2")]);
    let answered = rig.logged().turns[0].items.len();
    assert_eq!(answered, 1, "the user answered once");

    // Anything that differs is asked, also in the next turn.
    rig.finish(1).await;
    let turn = rig.started("on").await;
    rig.emit(asks("r3", "npm test", None)).await;
    rig.script.called("reply", 3).await;
    for (id, command, cwd) in [
        ("r4", "npm test --all", None),
        ("r5", "npm test", Some("C:/")),
    ] {
        rig.emit(asks(id, command, cwd)).await;
        assert_eq!(rig.look().await.requests.len(), 1, "{id}");
        let no = Reply::Decline { feedback: None };
        rig.handle.reply(format!("{turn}/{id}"), no).await.unwrap();
    }

    // The driver doesn't take it: the user decides.
    rig.script.fail("reply", "the pipe is full");
    rig.emit(asks("r6", "npm test", None)).await;
    rig.page.phase(Phase::Waiting).await;
    rig.script.mend("reply");
    assert_eq!(rig.look().await.requests.len(), 1);
}

#[test]
fn a_yes_for_the_session_covers_what_was_shown() {
    let shown = |change: Value| {
        let mut request = json!({
            "type": "approval", "id": "r", "turnId": "t", "at": 1, "action": "mcp",
            "title": "Use this tool?", "why": "", "command": "linear/list", "reason": "{}",
            "options": [], "takesFeedback": false,
        });
        for (field, value) in change.as_object().unwrap() {
            request[field] = value.clone();
        }
        Allowed::of(&serde_json::from_value(request).unwrap()).unwrap()
    };
    // Which request it is, and when it came, doesn't count, nor do a tool's arguments.
    let again = json!({ "id": "r2", "turnId": "t2", "at": 9, "reason": "{\"team\":1}" });
    assert_eq!(shown(json!({})), shown(again));
    for change in [
        json!({ "action": "other" }),
        json!({ "title": "Delete this?" }),
        json!({ "command": "linear/delete" }),
        json!({ "cwd": "C:/x" }),
        json!({ "paths": ["a.txt"] }),
    ] {
        assert_ne!(shown(json!({})), shown(change.clone()), "{change}");
    }
    // A command's reason is part of what the user said yes to.
    let command = |reason: &str| shown(json!({ "action": "command", "reason": reason }));
    assert_ne!(command("to test"), command("to deploy"));
}

#[tokio::test]
async fn another_agent_asks_again() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(asks("r1", "npm test", None)).await;
    rig.page.phase(Phase::Waiting).await;
    let all = Reply::Approve {
        option_id: "all".into(),
    };
    rig.handle.reply(format!("{turn}/r1"), all).await.unwrap();
    rig.finish(1).await;
    let codex = Script::register("codex-5");
    rig.switch_to("codex-5").await;
    rig.send("two").await;
    codex.called("startTurn", 1).await;
    codex.emit(asks("r2", "npm test", None)).await;
    rig.page.phase(Phase::Waiting).await;
}

/// A session at rest after a turn in which "npm test" was allowed for all of it.
async fn allowed_npm_test() -> Rig {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(asks("r1", "npm test", None)).await;
    rig.page.phase(Phase::Waiting).await;
    let all = Reply::Approve {
        option_id: "all".into(),
    };
    rig.handle.reply(format!("{turn}/r1"), all).await.unwrap();
    rig.finish(1).await;
    rig
}

const NO: Reply = Reply::Decline { feedback: None };

/// Asks for "npm test" again, and the user declines. What the agent hears first: that, or a yes
/// from what was allowed. The agent's answers are counted from the first of its connections.
async fn first_reply(rig: &Rig, script: &Script, times: usize) -> Reply {
    script.emit(asks("r2", "npm test", None)).await;
    let opened = |event: &SessionEvent| match event {
        SessionEvent::RequestOpened { request } => request.id().map(str::to_string),
        _ => None,
    };
    let id = rig.page.see("the request", 2, opened).await;
    // Refused where it was answered already.
    let _ = rig.handle.reply(id, NO).await;
    match script.called("reply", times).await {
        Call::Reply { reply, .. } => reply,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn an_agent_picked_in_another_window_asks_again() {
    for (id, opens) in [("codex-e1", false), ("codex-e2", true)] {
        let rig = allowed_npm_test().await;
        let codex = Script::register(id);
        rig.had_elsewhere(id, &[Agent::Codex]).await;
        if opens {
            // It reads the log as well, before the next message does.
            let page = Box::new(TestPage::new());
            rig.handle.open(5, page).await.unwrap();
        }
        rig.send("on").await;
        codex.called("startTurn", 1).await;
        let first = first_reply(&rig, &codex, 1).await;
        assert_eq!(first, NO, "nobody was asked, opened before: {opens}");
    }
}

#[tokio::test]
async fn an_agent_that_had_another_after_it_in_another_window_asks_again() {
    let rig = allowed_npm_test().await;
    rig.had_elsewhere("codex-e3", &[Agent::Codex, Agent::Claude])
        .await;
    rig.started("on").await;
    let first = first_reply(&rig, &rig.script, 2).await;
    assert_eq!(first, NO, "nobody was asked");
}

#[tokio::test]
async fn what_is_allowed_for_the_session_outlives_its_agents_turns_in_another_window() {
    let rig = allowed_npm_test().await;
    rig.had_elsewhere("codex-e4", &[Agent::Claude, Agent::Claude])
        .await;
    rig.started("on").await;
    let yes = Reply::Approve {
        option_id: "yes".into(),
    };
    assert_eq!(first_reply(&rig, &rig.script, 2).await, yes);
}

// ------------------------------------------------------------- one item, and going on

#[tokio::test]
async fn one_command_is_stopped_and_the_turn_goes_on() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(tool("cmd", "running")).await;
    rig.emit(tool("old", "done")).await;
    rig.look().await;
    let item = |id: &str| format!("{turn}/{id}");
    rig.handle.stop_item(item("cmd")).await.unwrap();
    let Call::StopItem { item_id } = rig.script.called("stopItem", 1).await else {
        unreachable!()
    };
    assert_eq!(item_id, "cmd");
    assert_eq!(rig.look().await.phase, Phase::Running);
    let no = AgentSessionRefusal::NotStoppable;
    for id in ["old", "nope"] {
        assert_eq!(code_of(rig.handle.stop_item(item(id)).await), no, "{id}");
    }
    rig.script.fail("stopItem", "it is gone");
    assert!(rig.handle.stop_item(item("cmd")).await.is_err());
    let cant = Capabilities {
        stop_item: false,
        ..fake::capabilities()
    };
    rig.emit(DriverEvent::Capabilities { capabilities: cant })
        .await;
    let told = |event: &SessionEvent| match event {
        SessionEvent::ConnectionChanged { capabilities, .. } => {
            (!capabilities.stop_item).then_some(())
        }
        _ => None,
    };
    rig.page.see("the change", 1, told).await;
    assert_eq!(code_of(rig.handle.stop_item(item("cmd")).await), no);
}

#[tokio::test]
async fn a_turn_that_was_cut_off_goes_on() {
    let rig = Rig::new(EDIT).await;
    assert!(rig.handle.go_on().await.is_err(), "nothing was cut off");
    rig.started("go").await;
    let running = AgentSessionRefusal::Running;
    assert_eq!(code_of(rig.handle.go_on().await), running);
    rig.handle.shutdown().await;

    let rig = Rig::over(rig.root, rig.script).await;
    rig.handle.go_on().await.unwrap();
    let Call::StartTurn { text, .. } = rig.script.called("startTurn", 2).await else {
        unreachable!()
    };
    assert!(text.ends_with("Go on."));
    let turns = rig.logged().turns;
    assert_eq!(turns[0].outcome, Some(Outcome::Interrupted));
    assert_eq!(turns[1].trigger, Trigger::Continue);
    rig.finish(1 + 1).await;
    // The user has gone on, or pressed twice.
    assert!(rig.handle.go_on().await.is_err());
    assert_eq!(rig.logged().turns.len(), 2);
}

/// A connection that was closed says nothing any more, however late.
#[tokio::test]
async fn a_closed_connection_is_not_heard() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.finish(1).await;
    let old = rig.script.clone();
    let late = old.sink();
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    rig.started("on").await;
    late.send(tool("ghost", "done")).await;
    late.send(turn_done(Outcome::Failed)).await;
    let look = rig.look().await;
    assert_eq!(look.phase, Phase::Running);
    assert!(look.turns.iter().all(|turn| turn.items.is_empty()));
}
