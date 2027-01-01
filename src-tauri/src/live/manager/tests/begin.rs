//! Create, copy, attach, and what the first watch continues.

use super::end::folder_of;
use super::*;
use crate::live::contract::{ForkInput, Permission, TitleSource};
use crate::live::fake::capabilities;
use crate::live::mcp_resolve::is_on;

fn is_empty(folder: &Path) -> bool {
    std::fs::read_dir(folder).map_or(true, |mut entries| entries.next().is_none())
}

#[tokio::test]
async fn a_refused_create_leaves_nothing() {
    let rig = Rig::new().await.watched().await;
    let create = |change: Value| rig.manager.create(rig.input(change));

    let refused = create(json!({ "permission": "auto" })).await;
    assert_eq!(code(refused), AgentSessionRefusal::PermissionNotOffered);
    let refused = create(json!({ "workspace": { "mode": "none" } })).await;
    assert_eq!(code(refused), AgentSessionRefusal::UseStartEditing);
    let gone = "0123456789012345678901234567890123456789";
    let refused = create(json!({ "workspace": { "mode": "worktree", "from": gone } })).await;
    assert_eq!(code(refused), AgentSessionRefusal::CommitGone);
    let refused = create(json!({ "workspace": { "mode": "worktree", "from": "nope" } })).await;
    assert!(why(refused).contains("\"nope\" can't be read"));
    let refused = create(json!({ "repoPath": rig.root.path().join("gone") })).await;
    assert_eq!(code(refused), AgentSessionRefusal::FolderGone);
    // The worktree was made by then.
    let file = json!({ "id": "f1", "name": "a.png", "mime": "image/png", "bytes": 1 });
    let mut lost = prompt("Look");
    lost["attachments"] = json!([file]);
    let refused = create(json!({ "prompt": lost, "draftId": "d1" })).await;
    assert!(why(refused).contains("a.png is no longer there"));
    rig.host
        .world(|world| world.preview_error = Some("Claude CLI not found.".into()));
    assert!(why(create(plan()).await).contains("not found"));

    assert!(is_empty(&rig.root.path().join("sessions")));
    assert!(is_empty(&rig.root.path().join("worktrees")));
    assert_eq!(git(&rig.repo, &["branch", "--list", "gd/*"]).await, "");
    let last = rig.page.kinds().pop().unwrap();
    assert!(last == "all" || last == "removed", "{last}");
}

/// The level only matters where something is edited.
#[tokio::test]
async fn a_read_only_session_starts_at_any_permission() {
    let rig = Rig::new().await.watched().await;
    let mut change = plan();
    change["permission"] = json!("auto");
    rig.started(change).await;
}

#[tokio::test]
async fn a_worktree_starts_from_a_commit_no_branch_holds() {
    let rig = Rig::new().await.watched().await;
    git(&rig.repo, &["checkout", "--detach"]).await;
    git(&rig.repo, &["commit", "--allow-empty", "-m", "loose"]).await;
    let loose = git(&rig.repo, &["rev-parse", "HEAD"]).await;
    git(&rig.repo, &["checkout", "main"]).await;
    let from = json!({ "workspace": { "mode": "worktree", "from": loose } });
    let (id, _) = rig.started(from).await;
    let row = rig.manager.standing(&id).await.unwrap().summary;
    assert_eq!(row.workspace.base, loose);
}

fn of_hooks(rig: &Rig, id: &str) -> Vec<String> {
    let turns = rig.logged(id).turns.into_iter();
    let notes = turns
        .flat_map(|turn| turn.items)
        .filter_map(|item| match item {
            Item::Note { code, text, .. } if code == "hookFailed" => Some(text),
            _ => None,
        });
    notes.collect()
}

/// The start, a Resume, a fork and a session that starts to edit each make a worktree.
#[tokio::test]
async fn a_hook_that_always_fails_is_told_once_and_stops_nobody() {
    let rig = Rig::new().await.watched().await;
    super::again::hook(&rig, "post-checkout", "echo no install\nexit 3");
    let said = "The repository's post-checkout hook failed: no install";
    let (id, _script) = rig.finished(json!({}), "new.txt").await;
    assert_eq!(of_hooks(&rig, &id), [said]);
    for _ in 0..2 {
        rig.manager.keep(&id, false, None).await.unwrap();
        rig.manager.resume(&id).await.unwrap();
        let folder = folder_of(&rig, &id).await;
        assert!(Path::new(&folder.path).join("new.txt").is_file());
        assert_eq!(of_hooks(&rig, &id), [said]);
    }
    rig.manager.keep(&id, false, None).await.unwrap();
    super::again::hook(&rig, "post-checkout", "echo another\nexit 3");
    rig.manager.resume(&id).await.unwrap();
    let another = said.replace("no install", "another");
    assert_eq!(
        of_hooks(&rig, &id),
        [said, &another],
        "it says something else"
    );

    super::again::hook(&rig, "post-checkout", "echo of the fork\nexit 3");
    let copy =
        json!({ "id": id, "as": "fork", "workspace": { "mode": "worktree", "from": "main" } });
    let copy = rig.manager.fork(serde_json::from_value(copy).unwrap());
    let copy = copy.await.unwrap();
    let of_fork = said.replace("no install", "of the fork");
    assert_eq!(of_hooks(&rig, &copy), [said, &another, &of_fork]);

    let reads = json!({ "access": "plan", "workspace": { "mode": "none" } });
    let (reads, _script) = rig.finished(reads, "").await;
    assert_eq!(of_hooks(&rig, &reads), [""; 0]);
    let to = NewWorkspace::Worktree {
        from: "main".into(),
    };
    rig.manager.start_editing(&reads, to, None).await.unwrap();
    assert_eq!(of_hooks(&rig, &reads), [of_fork]);
}

#[tokio::test]
async fn one_folder_has_one_editor() {
    let rig = Rig::new().await.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (editor, _) = rig.finished(checkout.clone(), "").await;
    let second = || rig.manager.create(rig.input(checkout.clone()));
    assert_eq!(code(second().await), AgentSessionRefusal::FolderBusy);
    let says =
        "\"Do it\" already edits in this folder. Switch it to Plan or discard it, then try again.";
    assert_eq!(why(second().await), says);

    let (reader, _) = rig.finished(plan(), "").await;
    let here = || NewWorkspace::Checkout;
    let refused = rig.manager.start_editing(&reader, here(), None).await;
    assert_eq!(code(refused), AgentSessionRefusal::FolderBusy);

    let to = |access: &str| serde_json::from_value(json!({ "access": access })).unwrap();
    rig.manager.configure(&editor, to("plan")).await.unwrap();
    rig.page
        .row(&editor, "the change", |row| row.access == Access::Plan)
        .await;
    rig.manager
        .start_editing(&reader, here(), None)
        .await
        .unwrap();
    let back = rig.manager.configure(&editor, to("edit")).await;
    assert!(why(back).contains("\"Do it\" already edits in this folder"));
}

/// Most agents keep the access a turn was started with until it is over.
#[tokio::test]
async fn a_turn_that_edits_has_the_folder_until_it_is_over() {
    let rig = Rig::new().await.watched().await;
    let checkout = |access: &str| json!({ "access": access, "workspace": { "mode": "checkout" } });
    let (third, _) = rig.finished(checkout("plan"), "").await;
    let (editor, script) = rig.started(checkout("edit")).await;
    let second = || rig.manager.create(rig.input(checkout("edit")));
    let says = "\"Do it\" is working in this folder. Stop it or wait until it is done, then switch it to Plan or discard it.";
    assert_eq!(why(second().await), says);
    let to = |access: &str| serde_json::from_value(json!({ "access": access })).unwrap();
    rig.manager.configure(&editor, to("plan")).await.unwrap();
    let row = rig.manager.standing(&editor).await.unwrap().summary;
    assert_eq!((row.access, row.phase), (Access::Plan, Phase::Running));

    assert_eq!(code(second().await), AgentSessionRefusal::FolderBusy);
    let copy =
        json!({ "id": third, "as": "fork", "access": "edit", "workspace": { "mode": "checkout" } });
    let copy = rig.manager.fork(serde_json::from_value(copy).unwrap());
    assert_eq!(code(copy.await), AgentSessionRefusal::FolderBusy);
    let refused = why(rig.manager.configure(&third, to("edit")).await);
    let says = "\"Do it\" is still finishing a turn that edits in this folder. Try again once that turn is over.";
    assert_eq!(refused, says);

    script.emit(done()).await;
    let is_over = |row: &SessionSummary| row.phase == Phase::Idle && row.last.is_some();
    rig.page.row(&editor, "its end", is_over).await;
    second().await.unwrap();
}

/// What an earlier turn left running still writes while a later one only reads.
#[tokio::test]
async fn work_that_outlives_a_turn_that_edits_has_the_folder_too() {
    let rig = Rig::new().await.watched().await;
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    let (editor, script) = rig.started(checkout.clone()).await;
    script.emit(tool("job", "running")).await;
    script.emit(done()).await;
    let is_beside = |row: &SessionSummary| row.phase == Phase::Idle && row.background;
    rig.page.row(&editor, "the turn's end", is_beside).await;
    let second = || rig.manager.create(rig.input(checkout.clone()));
    assert!(why(second().await).starts_with("\"Do it\" is working in this folder."));
    let to_plan = serde_json::from_value(json!({ "access": "plan" })).unwrap();
    rig.manager.configure(&editor, to_plan).await.unwrap();
    let says = "Something \"Do it\" started is still running in this folder. Stop it in that session, then try again.";
    assert_eq!(why(second().await), says);
    rig.send(&editor, "Now only read").await.unwrap();
    script.called("startTurn", 2).await;
    assert_eq!(why(second().await), says);
}

#[tokio::test]
async fn sessions_of_a_group_each_get_the_files_of_their_draft() {
    let rig = Rig::plain().watched().await;
    let bytes = Source::Bytes(b"data".to_vec());
    let file = rig
        .manager
        .attach("d1", "a.PNG".into(), bytes)
        .await
        .unwrap();
    assert_eq!((file.mime.as_str(), file.bytes), ("image/png", 4));
    assert!(file.id.ends_with("-png"), "{}", file.id);
    let mut with_file = prompt("Look");
    with_file["attachments"] = json!([file]);
    let mut change = plan();
    change["prompt"] = with_file;
    change["draftId"] = json!("d1");
    change["groupId"] = json!("g");
    let staged = rig.root.path().join("drafts/d1").join(&file.id);
    for _ in 0..2 {
        let (id, _) = rig.started(change.clone()).await;
        let own = rig.dir(&id).join("attachments").join(&file.id);
        assert_eq!(std::fs::read(own).unwrap(), b"data");
        assert!(staged.exists(), "the next one needs it");
    }
    change["groupId"] = Value::Null;
    rig.started(change).await;
    assert!(!staged.exists(), "nobody else will ask for it");
}

#[tokio::test]
async fn an_attachment_has_a_limit_and_a_draft_an_age() {
    let rig = Rig::plain();
    let large = rig.root.path().join("large.bin");
    let file = std::fs::File::create(&large).unwrap();
    file.set_len(50 * 1024 * 1024 + 1).unwrap();
    let attach = |source| rig.manager.attach("d1", "large.bin".into(), source);
    let path = large.to_string_lossy().into_owned();
    let refused = attach(Source::Path(path.clone())).await;
    assert_eq!(code(refused), AgentSessionRefusal::AttachmentTooLarge);
    let bytes = vec![0; 50 * 1024 * 1024 + 1];
    let refused = attach(Source::Bytes(bytes)).await;
    assert_eq!(code(refused), AgentSessionRefusal::AttachmentTooLarge);
    assert!(
        !rig.root.path().join("drafts").exists(),
        "nothing was written"
    );
    file.set_len(50 * 1024 * 1024).unwrap();
    attach(Source::Path(path)).await.unwrap();
    let folder = rig.repo.clone();
    assert!(why(attach(Source::Path(folder)).await).contains("large.bin"));
    let outside = rig
        .manager
        .attach("../d1", "a".into(), Source::Bytes(Vec::new()));
    assert!(outside.await.is_err(), "a draft's id is no path");

    let drafts = rig.root.path().join("drafts");
    files::sweep(&drafts);
    assert!(drafts.join("d1").exists());
    let old = std::time::SystemTime::now() - Duration::from_secs(61 * 24 * 60 * 60);
    // Only Windows lets a folder be opened for this by asking for it.
    let mut options = std::fs::OpenOptions::new();
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(options.write(true), 0x0200_0000);
    let folder = options.read(true).open(drafts.join("d1")).unwrap();
    folder.set_modified(old).unwrap();
    drop(folder);
    files::sweep(&drafts);
    assert!(!drafts.join("d1").exists());
}

#[tokio::test]
async fn a_forks_worktree_starts_at_the_commit_of_its_turn() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let turn = rig.logged(&id).turns.remove(0);
    rig.send(&id, "More").await.unwrap();
    let input = |workspace: Value, kind: &str| -> ForkInput {
        let input = json!({ "id": id, "turnId": turn.id, "as": kind, "workspace": workspace });
        serde_json::from_value(input).unwrap()
    };
    let from_main = json!({ "mode": "worktree", "from": "main" });
    let copy = rig.manager.fork(input(from_main, "fork")).await.unwrap();
    let copied = rig.logged(&copy);
    let parent = rig.logged(&id).record.workspace;
    let own = &copied.record.workspace;
    assert_eq!(own.base, parent.base, "its changes are the parent's too");
    assert!(Path::new(&own.path).join("b.txt").exists());
    assert_eq!(copied.turns.len(), 1);
    let row = rig
        .page
        .row(&copy, "the copy's turns", |row| row.last.is_some())
        .await;
    assert_eq!(row.phase, Phase::Idle);

    let share = || json!({ "mode": "share" });
    let refused = rig.manager.fork(input(share(), "fork")).await;
    assert_eq!(code(refused), AgentSessionRefusal::UseStartEditing);
    let side = rig.manager.fork(input(share(), "side")).await.unwrap();
    let side = rig.manager.standing(&side).await.unwrap().summary;
    assert_eq!(side.access, Access::Plan);
    assert_eq!(side.workspace.mode, WorkspaceMode::None);
}

#[tokio::test]
async fn each_fork_has_a_name_of_its_own() {
    let rig = Rig::new().await.watched().await;
    let (id, _) = rig.finished(json!({}), "b.txt").await;
    let title = |id: &str| rig.logged(id).record.title;
    let own = title(&id);
    let first = super::end::fork_beside(&rig, &id).await;
    let second = super::end::fork_beside(&rig, &id).await;
    let of_a_fork = super::end::fork_beside(&rig, &first).await;
    let side = super::end::side_chat(&rig, &id).await;
    let titles = [&first, &second, &of_a_fork, &side].map(|id| title(id));
    let numbered = ["fork", "fork 2", "fork 3"].map(|n| format!("{own} ({n})"));
    assert_eq!(titles[..3], numbered);
    assert_eq!(titles[3], own, "a side chat keeps its own rules");
    let row = rig.manager.standing(&second).await.unwrap().summary;
    assert_eq!(row.title, numbered[1]);

    let taken = [numbered[0].clone()];
    for (parent, expected) in [
        ("a (forklift)", "a (forklift) (fork)"),
        ("a (fork x)", "a (fork x) (fork)"),
        ("a (fork 9)", "a (fork)"),
        ("", " (fork)"),
    ] {
        assert_eq!(super::super::life::fork_title(parent, &taken), expected);
    }
}

#[tokio::test]
async fn a_session_knows_the_branch_it_was_started_from() {
    let rig = Rig::new().await.watched().await;
    let head = git(&rig.repo, &["rev-parse", "HEAD"]).await;
    for args in [
        &["branch", "both"][..],
        &["tag", "both"],
        &["tag", "v1"],
        &["tag", "origin/v2"],
        &["branch", "a/b"],
        &["update-ref", "refs/remotes/origin/main", "HEAD"],
        &["update-ref", "refs/remotes/origin/v2", "HEAD"],
    ] {
        git(&rig.repo, args).await;
    }
    let came_from = |id: &str| rig.logged(id).record.workspace.started_from;
    let from = |from: &str| json!({ "workspace": { "mode": "worktree", "from": from } });
    for (named, expected) in [
        ("main", Some("main")),
        (" a/b ", Some("a/b")),
        ("both", Some("both")),
        ("origin/main", Some("origin/main")),
        ("", Some("main")),
        ("HEAD", Some("main")),
        ("origin/v2", None),
        ("v1", None),
        (&head, None),
        (&head[..12], None),
        ("main~0", None),
    ] {
        let id = rig.create(from(named)).await;
        assert_eq!(came_from(&id).as_deref(), expected, "{named}");
    }
    let checkout = json!({ "workspace": { "mode": "checkout" } });
    assert_eq!(came_from(&rig.create(checkout).await), None);

    // A copy with a worktree of its own counts from where its parent does.
    let (id, _) = rig.finished(from("a/b"), "b.txt").await;
    let fork = json!({
        "id": id, "as": "fork", "workspace": { "mode": "worktree", "from": "main" },
    });
    let copy = rig.manager.fork(serde_json::from_value(fork).unwrap());
    assert_eq!(came_from(&copy.await.unwrap()).as_deref(), Some("a/b"));
    let (id, _) = rig.finished(plan(), "").await;
    assert_eq!(came_from(&id), None);
    let to = NewWorkspace::Worktree { from: "a/b".into() };
    rig.manager.start_editing(&id, to, None).await.unwrap();
    assert_eq!(came_from(&id).as_deref(), Some("a/b"));

    git(&rig.repo, &["checkout", "--detach"]).await;
    let id = rig.create(from("HEAD")).await;
    assert_eq!(came_from(&id), None);
}

/// It reads the folder of the session it was copied from as that is now, so its edits begin with
/// that and not with what the caller says.
#[tokio::test]
async fn the_edits_of_a_fork_begin_where_it_has_read() {
    let rig = Rig::new().await.watched().await;
    git(&rig.repo, &["checkout", "-b", "other"]).await;
    git(&rig.repo, &["commit", "--allow-empty", "-m", "other"]).await;
    let other = git(&rig.repo, &["rev-parse", "HEAD"]).await;
    git(&rig.repo, &["checkout", "main"]).await;
    let from_other = || json!({ "workspace": { "mode": "worktree", "from": "other" } });
    for (file, commits) in [("b.txt", 1), ("", 0)] {
        let (id, _) = rig.finished(from_other(), file).await;
        let copy = super::end::fork_beside(&rig, &id).await;
        let from = "main".to_string();
        let to = NewWorkspace::Worktree { from };
        rig.manager.start_editing(&copy, to, None).await.unwrap();
        let own = rig.logged(&copy).record.workspace;
        assert_eq!(own.base, other, "its changes are the parent's too");
        assert_eq!(own.started_from.as_deref(), Some("other"));
        let ahead = format!("{other}..HEAD");
        let ahead = git(&own.path, &["rev-list", "--count", &ahead]).await;
        assert_eq!(ahead, commits.to_string());
        assert_eq!(Path::new(&own.path).join("b.txt").exists(), commits == 1);
    }

    // Copied at the first turn, through another copy, and the session went on.
    let (id, _) = rig.finished(from_other(), "b.txt").await;
    let copy = super::end::fork_beside(&rig, &id).await;
    let copy = super::end::fork_beside(&rig, &copy).await;
    let folder = super::end::folder_of(&rig, &id).await;
    let script = super::end::asked(&rig, &id, "More").await;
    std::fs::write(Path::new(&folder.path).join("c.txt"), "c\n").unwrap();
    script.emit(done()).await;
    let idle = |row: &SessionSummary| row.phase == Phase::Idle;
    rig.page.row(&id, "its end", idle).await;
    let edits = async |copy: &str| {
        let to = NewWorkspace::Worktree {
            from: "main".into(),
        };
        rig.manager.start_editing(copy, to, None).await.unwrap();
        rig.logged(copy).record.workspace
    };
    let own = edits(&copy).await;
    assert!(Path::new(&own.path).join("c.txt").exists());
    assert_eq!(own.base, other);

    // Once that folder is gone it reads the user's checkout, and so do its edits begin.
    let copy = super::end::fork_beside(&rig, &id).await;
    rig.manager.keep(&id, false, None).await.unwrap();
    let own = edits(&copy).await;
    let main = git(&rig.repo, &["rev-parse", "main"]).await;
    assert_eq!(
        (own.base, own.started_from.as_deref()),
        (main, Some("main"))
    );

    // One that read the user's checkout starts where it is told to.
    let (id, _) = rig.finished(plan(), "").await;
    let copy = super::end::fork_beside(&rig, &id).await;
    let to = NewWorkspace::Worktree {
        from: "other".into(),
    };
    rig.manager.start_editing(&copy, to, None).await.unwrap();
    assert_eq!(rig.logged(&copy).record.workspace.base, other);
}

/// The first answer is no plan by its place, only by what it is.
#[tokio::test]
async fn an_answer_becomes_a_plan_by_its_shape_or_by_its_agent() {
    let handed = json!({ "type": "plan", "id": "p", "title": "", "markdown": "Do x",
        "state": "ready", "missingPaths": [] });
    let handed: Item = serde_json::from_value(handed).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let made = |access: Access, text: &str, plan: Option<Item>| {
        super::super::host::artifact_of(Answer {
            access,
            plan,
            text: text.into(),
            cwd: dir.path().to_path_buf(),
            repo: dir.path().to_path_buf(),
            item_id: "t/artifact".into(),
        })
    };
    let steps = "# Add x\n1. a\n2. b";
    assert_eq!(made(Access::Plan, "It exports `add`.", None).await, None);
    assert_eq!(made(Access::Edit, steps, None).await, None);
    let found = made(Access::Plan, steps, None).await;
    assert!(matches!(found, Some(Item::Plan { title, .. }) if title == "Add x"));
    let found = made(Access::Plan, "Done.", Some(handed.clone())).await;
    assert_eq!(found, Some(handed));
    let found = made(Access::Research, "It exports `add`.", None).await;
    assert!(matches!(found, Some(Item::Report { .. })));
}

fn aside(of: &str, prompt: Value) -> Value {
    json!({ "id": of, "as": "side", "workspace": { "mode": "share" }, "prompt": prompt,
        "draftId": "d1" })
}

#[tokio::test]
async fn a_side_chat_is_made_with_its_question() {
    let rig = Rig::plain().watched().await;
    // The session is at its first turn, which goes on.
    let (id, script) = rig.started(plan()).await;
    let bytes = Source::Bytes(b"data".to_vec());
    let file = rig.manager.attach("d1", "a.png".into(), bytes);
    let file = file.await.unwrap();
    let mut question = prompt("\n What is it doing?\nBriefly.");
    question["attachments"] = json!([file]);
    let side = serde_json::from_value(aside(&id, question)).unwrap();
    let side = guarded("the side chat", rig.manager.fork(side))
        .await
        .unwrap();

    match rig.host.script(&side).await.called("startTurn", 1).await {
        Call::StartTurn { text, .. } => assert!(text.contains("What is it doing?"), "{text}"),
        other => panic!("{other:?}"),
    }
    let row = rig
        .page
        .row(&side, "running", |row| row.phase == Phase::Running)
        .await;
    assert_eq!(row.title, "What is it doing?");
    assert_eq!(row.side_of(), Some(&*id));
    let record = rig.logged(&side).record;
    assert_eq!(record.title_source, TitleSource::Prompt);
    let own = rig.dir(&side).join("attachments").join(&file.id);
    assert_eq!(std::fs::read(own).unwrap(), b"data");
    let staged = rig.root.path().join("drafts/d1");
    assert!(!staged.exists(), "it moved along");
    assert_eq!(script.names(), ["open", "startTurn"]);
}

#[tokio::test]
async fn a_side_chat_that_is_refused_leaves_nothing() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let ask = |input: Value| rig.manager.fork(serde_json::from_value(input).unwrap());
    for own in [
        json!({ "mode": "checkout" }),
        json!({ "mode": "worktree", "from": "main" }),
    ] {
        let mut input = aside(&id, prompt("Why?"));
        input["workspace"] = own;
        assert!(why(ask(input).await).contains("works in its session's folder"));
    }
    let mut fork = aside(&id, prompt("Why?"));
    fork["as"] = json!("fork");
    assert!(why(ask(fork).await).contains("Only a side chat"));

    let file = json!({ "id": "f1", "name": "a.png", "mime": "image/png", "bytes": 1 });
    let mut lost = prompt("Look");
    lost["attachments"] = json!([file]);
    assert!(why(ask(aside(&id, lost)).await).contains("a.png is no longer there"));

    // All of it is there but its first turn, which has no folder to run in.
    let bytes = Source::Bytes(b"data".to_vec());
    let file = rig.manager.attach("d1", "a.png".into(), bytes);
    let file = file.await.unwrap();
    let mut question = prompt("Look");
    question["attachments"] = json!([file]);
    std::fs::remove_dir(&rig.repo).unwrap();
    let refused = ask(aside(&id, question)).await;
    assert_eq!(code(refused), AgentSessionRefusal::FolderGone);

    let folders = std::fs::read_dir(rig.root.path().join("sessions")).unwrap();
    assert_eq!(folders.count(), 1, "only the session it was about");
    assert_eq!(rig.manager.list().standings().len(), 1);
    let staged = rig.root.path().join("drafts/d1").join(&file.id);
    assert!(staged.exists(), "the page still has the question");
}

// ------------------------------------------------------------- after a restart

fn resumable(rig: &Rig) -> Value {
    json!({
        "repoPath": rig.repo,
        "conversations": { "claude": { "id": actor::new_id(), "nativeId": "n", "cwd": "" } },
    })
}

#[tokio::test]
async fn at_most_three_go_on_at_once_the_newest_first() {
    let rig = Rig::plain();
    let now = 1_000_000_000;
    for age in 1..=5 {
        let turn = cut_off_turn("t", now - age);
        write_session(&rig.dir(&format!("s{age}")), resumable(&rig), &[turn]);
    }
    let old = cut_off_turn("t", now - 25 * 60 * 60 * 1000);
    write_session(&rig.dir("old"), resumable(&rig), &[old]);
    let mut without = resumable(&rig);
    without["conversations"] = json!({});
    write_session(&rig.dir("no-memory"), without, &[cut_off_turn("t", now)]);
    let mut kept = resumable(&rig);
    kept["kept"] = json!(true);
    write_session(&rig.dir("kept"), kept, &[cut_off_turn("t", now)]);
    // Its safety check had stopped the message when the app went away.
    let mut stopped = serde_json::to_value(cut_off_turn("t", now)).unwrap();
    stopped["turn"]["withheld"] = json!("flagged");
    let stopped = serde_json::from_value(stopped).unwrap();
    write_session(&rig.dir("stopped"), resumable(&rig), &[stopped]);

    rig.manager.load().await.unwrap();
    let all = ["s1", "s2", "s3", "s4", "s5"];
    let cut_off: Vec<_> = rig.manager.cut_off().into_iter().map(|one| one.1).collect();
    assert_eq!(cut_off[..5], all, "the others wait for the user");
    assert_eq!(cut_off[5..], ["old"], "too old when its time comes");
    rig.watch().await;
    let mut scripts = Vec::new();
    for id in ["s1", "s2", "s3"] {
        let script = rig.host.script(id).await;
        script.called("startTurn", 1).await;
        scripts.push(script);
    }
    let started = || {
        rig.host
            .world(|w| w.scripts.keys().cloned().collect::<Vec<_>>())
    };
    // Time enough for a fourth that doesn't wait.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(started(), ["s1", "s2", "s3"]);
    scripts[1].emit(done()).await;
    rig.host.script("s4").await.called("startTurn", 1).await;
    assert_eq!(started(), ["s1", "s2", "s3", "s4"]);
    scripts[0].emit(done()).await;
    rig.host.script("s5").await.called("startTurn", 1).await;
    scripts[2].emit(done()).await;
    rig.page
        .row("s3", "its end", |row| row.phase == Phase::Idle)
        .await;
    // Time enough for the one that is too old.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(started(), all);
}

#[tokio::test]
async fn nothing_goes_on_when_the_setting_is_off_or_nobody_watches() {
    let rig = Rig::plain();
    write_session(
        &rig.dir("s1"),
        resumable(&rig),
        &[cut_off_turn("t", 1_000_000_000)],
    );
    // Neither a search nor an open is a watch.
    rig.manager.search("work").await.unwrap();
    let page = Box::new(TestPage::new());
    let shown = rig.manager.open("s1", 1, page).await.unwrap();
    assert_eq!(shown.turns[0].outcome, Some(Outcome::Interrupted));
    assert!(!rig.manager.0.started.load(Ordering::SeqCst));

    let next = rig.another();
    next.host.world(|world| world.continues = false);
    next.watch().await;
    // It would have gone before a message the user sends now.
    next.send("s1", "Hello").await.unwrap();
    let script = next.host.script("s1").await;
    match script.called("startTurn", 1).await {
        Call::StartTurn { text, .. } => assert_eq!(text, "Hello"),
        other => panic!("{other:?}"),
    }
    let settings = [json!(null), json!(true), json!(false), json!("no")];
    let answers = settings.iter().map(|value| is_on(Some(value)));
    assert_eq!(answers.collect::<Vec<_>>(), [true, true, false, false]);
    assert!(is_on(None));
}

// ------------------------------------------------------------- what an agent can do

#[tokio::test]
async fn an_open_session_shows_what_its_agent_can_do_as_soon_as_that_is_known() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    rig.shut_down().await;
    let next = rig.another().watched().await;
    next.host.world(|world| world.known = false);
    let page = TestPage::new();
    let shown = next.manager.open(&id, 1, Box::new(page.clone())).await;
    let can = shown.unwrap().capabilities;
    assert_eq!(next.host.world(|world| world.opened.clone()), [id.as_str()]);
    assert!(can.permissions.is_empty() && !can.steer);
    assert_eq!(can.notes[0].text, "Checking what Claude can do.");
    let told = page.until("the answer", |events| {
        let told = events.iter().find(|e| e["kind"] == "connectionChanged")?;
        Some(told["capabilities"].clone())
    });
    assert_eq!(told.await, serde_json::to_value(capabilities()).unwrap());
}

#[tokio::test]
async fn a_search_reads_what_was_said_and_nothing_hidden() {
    let rig = Rig::plain().watched().await;
    let (id, script) = rig.finished(plan(), "").await;
    let find = |text: &'static str| async { rig.manager.search(text).await.unwrap() };
    assert_eq!(find("IT IS done").await, [id.as_str()]);
    assert_eq!(find("do it").await, [id.as_str()]);
    assert!(find("  ").await.is_empty());
    rig.send(&id, "Elephants").await.unwrap();
    script.called("startTurn", 2).await;
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    assert_eq!(find("elephant").await, [id.as_str()]);
    let first = rig.logged(&id).turns.remove(0).id;
    script.set_rewinds(true);
    rig.manager.rewind(&id, Some(first), false).await.unwrap();
    assert!(find("elephant").await.is_empty());
}

#[tokio::test]
async fn a_search_reads_all_the_text_of_a_turn_without_an_answer() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let mut session = rig.logged(&id);
    let says = |session: &LoadedSession, text: &str| super::super::files::says(session, text);
    let text = json!({ "type": "text", "id": "x", "text": "Zebras first", "final": false });
    let items = &mut session.turns[0].items;
    items.insert(0, serde_json::from_value(text).unwrap());
    assert!(says(&session, "it is done") && !says(&session, "zebras"));
    let items = &mut session.turns[0].items;
    items.retain(|item| !matches!(item, Item::Text { r#final: true, .. }));
    assert!(says(&session, "zebras"));
}

/// The words that became a plan stand in the answer no more.
#[tokio::test]
async fn a_search_finds_the_words_of_a_plan_and_of_a_report() {
    let rig = Rig::plain().watched().await;
    let (id, _) = rig.finished(plan(), "").await;
    let mut session = rig.logged(&id);
    let says = |session: &LoadedSession, text: &str| super::super::files::says(session, text);
    for (kind, title, words) in [
        ("plan", "Paint the giraffe", "with a brush"),
        ("report", "On zebras", "striped all over"),
    ] {
        assert!(!says(&session, &title.to_lowercase()) && !says(&session, words));
        let made = json!({ "type": kind, "id": kind, "title": title, "markdown": words,
            "state": "ready", "missingPaths": [] });
        let made = serde_json::from_value(made).unwrap();
        session.turns[0].items.push(made);
        assert!(says(&session, &title.to_lowercase()) && says(&session, words));
    }
}

/// As the import leaves an Antigravity session: at `full`, which its live driver doesn't offer.
#[tokio::test]
async fn a_level_the_agent_does_not_offer_holds_the_session() {
    let rig = Rig::plain();
    let old = json!({
        "repoPath": rig.repo, "access": "edit", "permission": "full",
        "workspace": { "mode": "worktree", "path": rig.repo, "branch": "b", "base": "b" },
    });
    write_session(&rig.dir("old"), old, &[]);
    let mut can = capabilities();
    can.permissions = vec![Permission::AskAll];
    rig.host.world(|world| {
        world.preview = Some(can.clone());
        world.known = false;
    });
    rig.watch().await;
    let page = TestPage::new();
    rig.manager
        .open("old", 1, Box::new(page.clone()))
        .await
        .unwrap();
    page.until("what it can do", |events| {
        let told = |event: &Value| event["kind"] == "connectionChanged";
        events.iter().any(told).then_some(())
    })
    .await;
    let refused = rig.send("old", "Go on").await;
    assert_eq!(code(refused), AgentSessionRefusal::PermissionNotOffered);
    assert!(rig.logged("old").turns.is_empty());
    let level = serde_json::from_value(json!({ "permission": "askAll" })).unwrap();
    rig.manager.configure("old", level).await.unwrap();
    assert_eq!(rig.send("old", "Go on").await.unwrap(), Sent::Started);
}

// ------------------------------------------------------------- hidden AI

#[tokio::test]
async fn nothing_is_shown_or_begun_while_ai_is_hidden() {
    let rig = Rig::plain();
    let resumable = json!({
        "repoPath": rig.repo,
        "conversations": { "claude": { "id": actor::new_id(), "nativeId": "n", "cwd": "" } },
    });
    write_session(
        &rig.dir("s1"),
        resumable,
        &[cut_off_turn("t", 1_000_000_000)],
    );
    rig.host
        .world(|world| (world.hides_ai, world.imports) = (true, true));
    let refused = rig.manager.watch(Box::new(rig.page.clone())).await;
    assert_eq!(why(refused), "AI is hidden");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(rig.page.events().is_empty());
    let begun = rig
        .host
        .world(|world| (world.scripts.len(), world.import_runs));
    assert_eq!(begun, (0, 0));

    // Shown again, all of it begins.
    rig.host.world(|world| world.hides_ai = false);
    rig.watch().await;
    rig.host.script("s1").await.called("startTurn", 1).await;
}

#[tokio::test]
async fn hiding_ai_stops_the_sessions_that_still_wait_to_go_on() {
    let rig = Rig::plain();
    let now = 1_000_000_000;
    for age in 1..=4 {
        let one = json!({
            "repoPath": rig.repo,
            "conversations": { "claude": { "id": actor::new_id(), "nativeId": "n", "cwd": "" } },
        });
        write_session(
            &rig.dir(&format!("s{age}")),
            one,
            &[cut_off_turn("t", now - age)],
        );
    }
    rig.watch().await;
    for id in ["s1", "s2", "s3"] {
        rig.host.script(id).await.called("startTurn", 1).await;
    }
    rig.host.world(|world| world.hides_ai = true);
    rig.host.script("s1").await.emit(done()).await;
    rig.page
        .row("s1", "its end", |row| row.phase == Phase::Idle)
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(rig.host.world(|world| world.scripts.len()), 3);
}

/// A new install has no settings file until something is changed.
#[tokio::test]
async fn which_settings_file_shows_ai() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("settings.json");
    let hidden = "AI features are hidden. Turn them on in Settings to see agent sessions.";
    let unread = "GitDesktop's settings file is damaged, so agent sessions stay closed. Fix or remove it, then try again.";
    for (text, expected) in [
        (None, None),
        (Some("{}"), None),
        (Some(r#"{"settings":{}}"#), None),
        (Some(r#"{"settings":{"hideAi":false}}"#), None),
        (Some(r#"{"settings":{"hideAi":null}}"#), None),
        (Some(r#"{"settings":{"hideAi":true}}"#), Some(hidden)),
        (Some(r#"{"settings":{"hideAi":"yes"}}"#), Some(hidden)),
        (Some(""), Some(unread)),
        (Some(r#"{"settings":{"hideAi":tr"#), Some(unread)),
        (Some("\0\0\0\0"), Some(unread)),
        (Some("[]"), Some(unread)),
    ] {
        match text {
            Some(text) => std::fs::write(&file, text).unwrap(),
            None => assert!(!file.exists()),
        }
        let read = crate::live::mcp_resolve::settings_from(|| tokio::fs::read(&file)).await;
        let shown = host::ai_is_shown(read);
        assert_eq!(
            shown.err().map(|e| e.to_string()).as_deref(),
            expected,
            "{text:?}"
        );
    }
    // A folder in its place can't be read as a file, as one that another program holds can't.
    let read = crate::live::mcp_resolve::settings_from(|| tokio::fs::read(root.path())).await;
    assert_eq!(
        why(host::ai_is_shown(read)),
        "GitDesktop couldn't read its settings file, so agent sessions stay closed. Try again in a moment."
    );
}

/// No file, a damaged one and one nobody can open are no choice.
#[tokio::test]
async fn which_settings_file_holds_a_choice_about_flagged_messages() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("settings.json");
    for (text, expected) in [
        (None, WhenFlagged::AsInClaude),
        (Some(r#"{"settings":{}}"#), WhenFlagged::AsInClaude),
        (
            Some(r#"{"settings":{"agentFlaggedMessage":null}}"#),
            WhenFlagged::AsInClaude,
        ),
        (
            Some(r#"{"settings":{"agentFlaggedMessage":"as"#),
            WhenFlagged::AsInClaude,
        ),
        (
            Some(r#"{"settings":{"agentFlaggedMessage":"ask"}}"#),
            WhenFlagged::Ask,
        ),
    ] {
        match text {
            Some(text) => std::fs::write(&file, text).unwrap(),
            None => assert!(!file.exists()),
        }
        let read = mcp_resolve::settings_at(&file).await;
        assert_eq!(host::when_flagged(read), expected, "{text:?}");
    }
    let read = mcp_resolve::settings_at(root.path()).await;
    assert!(matches!(read, Err(mcp_resolve::Unreadable::Closed(_))));
    assert_eq!(host::when_flagged(read), WhenFlagged::AsInClaude);
}

/// Also in a session without tool servers, whose settings nothing else of its turn needs.
#[tokio::test]
async fn another_choice_in_the_settings_file_counts_from_the_next_message() {
    let rig = Rig::plain().watched().await;
    let file = rig.root.path().join("settings.json");
    let store = |choice: &str| {
        let settings = json!({ "settings": { "agentFlaggedMessage": choice } });
        std::fs::write(&file, settings.to_string()).unwrap();
    };
    rig.host
        .world(|world| world.settings_file = Some(file.clone()));
    let chosen = async |script: &Script, times: usize| match script.called("startTurn", times).await
    {
        Call::StartTurn { when_flagged, .. } => when_flagged,
        other => panic!("{other:?}"),
    };
    store("ask");
    let mut change = plan();
    change["mcpServers"] = json!([]);
    let (id, script) = rig.finished(change, "").await;
    assert_eq!(rig.logged(&id).record.mcp_servers, [] as [String; 0]);
    assert_eq!(chosen(&script, 1).await, WhenFlagged::Ask);
    store("switch");
    rig.send(&id, "And now this").await.unwrap();
    assert_eq!(chosen(&script, 2).await, WhenFlagged::Switch);
}

#[tokio::test]
async fn a_folder_is_no_file() {
    let rig = Rig::plain();
    let folder = rig.repo.clone();
    let attached = rig
        .manager
        .attach("d1", "repo".into(), Source::Path(folder));
    assert_eq!(why(attached.await), "repo isn't a file.");
    assert!(!rig.host.0.drafts.join("d1").exists());
}

/// What Codex leaves on the files it keeps stays there, so only a worktree that goes away with
/// its session has any.
#[tokio::test]
async fn only_a_worktree_of_the_sessions_own_has_kept_places() {
    let rig = Rig::new().await;
    for name in [".mcp.json", "opencode.json"] {
        std::fs::write(Path::new(&rig.repo).join(name), "{}").unwrap();
    }
    git(&rig.repo, &["add", "-A"]).await;
    git(&rig.repo, &["commit", "-m", "settings"]).await;
    let rig = rig.watched().await;
    let checkout = json!({ "mode": "checkout" });
    let worktree = json!({ "mode": "worktree", "from": "main" });
    let mut last = None;
    for (agent, workspace, keeps) in [
        ("codex", &checkout, false),
        ("claude", &worktree, false),
        ("codex", &worktree, true),
    ] {
        let change = json!({ "agent": agent, "workspace": workspace });
        let (id, script) = rig.finished(change, "").await;
        let kept = rig.host.world(|world| {
            let mut launched = world.launched.iter();
            launched.find(|(of, _)| *of == id).unwrap().1.kept.clone()
        });
        let expected: &[&str] = match keeps {
            true => &["opencode.json", ".git", ".mcp.json"],
            false => &[],
        };
        assert_eq!(kept.names, expected, "{agent} {workspace}");
        assert!(!kept.is_unsure);
        if !keeps {
            rig.manager.discard(&id, None, None).await.unwrap();
        }
        last = Some((id, script));
    }
    // With one of them gone the driver hears of it before the next turn.
    let (id, script) = last.unwrap();
    let folder = rig
        .manager
        .standing(&id)
        .await
        .unwrap()
        .summary
        .workspace
        .path;
    rig.send(&id, "More").await.unwrap();
    script.called("startTurn", 2).await;
    script.emit(done()).await;
    rig.page
        .row(&id, "its end", |row| row.phase == Phase::Idle)
        .await;
    assert!(!script.names().contains(&"configure"));
    std::fs::remove_file(Path::new(&folder).join(".mcp.json")).unwrap();
    rig.send(&id, "And more").await.unwrap();
    script.called("configure", 1).await;
}
