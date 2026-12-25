//! What a subagent does once its turn is over.

use super::*;

fn subagent(id: &str, status: &str) -> DriverEvent {
    let item = json!({ "type": "subagent", "id": id, "name": "kid", "status": status });
    DriverEvent::Item {
        item: serde_json::from_value(item).unwrap(),
    }
}

fn step(id: &str, parent: &str, status: &str) -> DriverEvent {
    let item = json!({
        "type": "tool", "id": id, "tool": "run", "title": id, "status": status,
        "stoppable": false, "parentId": parent,
    });
    DriverEvent::Item {
        item: serde_json::from_value(item).unwrap(),
    }
}

/// Each item of `turn`, with the one it stands under.
fn items(turn: &Turn) -> Vec<(String, Option<String>)> {
    let items = turn.items.iter().map(|item| {
        let parent = match item {
            Item::Tool { parent_id, .. } => parent_id.clone(),
            _ => None,
        };
        (item.id().unwrap().to_string(), parent)
    });
    items.collect()
}

#[tokio::test]
async fn a_subagents_new_step_joins_the_turn_the_subagent_stands_in() {
    let rig = Rig::new(EDIT).await;
    let first = rig.started("one").await;
    rig.emit(subagent("kid", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;

    // With no turn running, then beside another one.
    rig.emit(step("a", "kid", "running")).await;
    rig.emit(step("a", "kid", "failed")).await;
    rig.emit(step("lost", "nobody", "running")).await;
    rig.look().await;
    let second = rig.started("two").await;
    rig.emit(step("b", "kid", "running")).await;
    rig.emit(step("b", "kid", "done")).await;
    rig.emit(step("c", "nobody", "done")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    rig.emit(subagent("kid", "done")).await;
    rig.look().await;

    let logged = rig.logged();
    let kid = Some(format!("{first}/kid"));
    assert_eq!(
        items(&logged.turns[0]),
        [
            (format!("{first}/kid"), None),
            (format!("{first}/a"), kid.clone()),
            (format!("{first}/b"), kid),
        ]
    );
    // Nobody knows its subagent, so it stays where it was heard.
    let unknown = Some(format!("{second}/nobody"));
    assert_eq!(items(&logged.turns[1]), [(format!("{second}/c"), unknown)]);
    let status = |id: &str| status_of(&logged, &format!("{first}/{id}"));
    assert_eq!(status("a"), Some(ToolStatus::Failed));
    assert_eq!(status("b"), Some(ToolStatus::Done));
}

#[tokio::test]
async fn what_a_subagents_command_prints_is_shown_after_its_turn() {
    let rig = Rig::new(EDIT).await;
    let first = rig.started("one").await;
    rig.emit(subagent("kid", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    let prints = |id: &str, text: &str| {
        let delta = json!({ "kind": "delta", "itemId": id, "field": "output", "text": text });
        serde_json::from_value::<DriverEvent>(delta).unwrap()
    };
    let output = async |id: &str| {
        let id = format!("{first}/{id}");
        let turns = rig.look().await.turns;
        let mut items = turns.iter().flat_map(|turn| &turn.items);
        let item = items.find(|item| item.id() == Some(&id)).cloned();
        match item {
            Some(Item::Tool { output, .. }) => output.map(|output| output.text),
            other => panic!("{other:?}"),
        }
    };
    // With no turn running, then beside another one.
    rig.emit(step("a", "kid", "running")).await;
    rig.emit(prints("a", "one ")).await;
    assert_eq!(output("a").await.as_deref(), Some("one "));
    rig.started("two").await;
    rig.emit(prints("a", "two")).await;
    assert_eq!(output("a").await.as_deref(), Some("one two"));
    rig.emit(step("a", "kid", "done")).await;
    let settled = output("a").await;
    rig.emit(prints("a", "again")).await;
    assert_eq!(output("a").await, settled, "it is over");
}

#[tokio::test]
async fn a_subagent_of_a_subagent_is_kept_with_its_steps() {
    let rig = Rig::new(EDIT).await;
    let first = rig.started("one").await;
    rig.emit(subagent("kid", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.emit(subagent("grandkid", "running")).await;
    rig.emit(step("a", "grandkid", "done")).await;
    rig.emit(subagent("grandkid", "done")).await;
    rig.emit(subagent("kid", "done")).await;
    // Nothing runs that could have started it.
    rig.emit(subagent("stray", "running")).await;
    rig.look().await;
    assert_eq!(
        items(&rig.logged().turns[0]),
        [
            (format!("{first}/kid"), None),
            (format!("{first}/grandkid"), None),
            (format!("{first}/a"), Some(format!("{first}/grandkid"))),
        ]
    );
}

#[tokio::test]
async fn a_subagents_step_keeps_no_declined_turn_from_being_one() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.emit(subagent("kid", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;

    let second = rig.started("two").await;
    rig.emit(tool("asks", "running")).await;
    rig.emit(approval("r", Some("asks"))).await;
    rig.page.phase(Phase::Waiting).await;
    let no = Reply::Decline { feedback: None };
    let replied = rig.handle.reply(format!("{second}/r"), no).await.unwrap();
    assert_eq!(replied, Replied::Sent);
    rig.emit(tool("asks", "declined")).await;
    rig.emit(step("b", "kid", "done")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    assert_eq!(rig.page.ended(2).await.0, Outcome::Declined);
}
