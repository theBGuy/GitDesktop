use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::json;

use super::*;
use crate::live::claude::tests::look_launch;
use crate::live::contract::{Interrupt, Permission};
use crate::proc_tree::test_support::HANG_GUARD;

const ACCESS: [Access; 3] = [Access::Research, Access::Plan, Access::Edit];
const ID: &str = "0123456789abcdef0123456789abcdef";

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let id = uuid::Uuid::new_v4().simple();
        let folder = std::env::temp_dir().join(format!("gd-launch-{name}-{id}"));
        std::fs::create_dir_all(&folder).unwrap();
        Self(folder)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn picked(name: &str) -> ResolvedMcp {
    let server = json!({
        "id": name, "name": name, "transport": "stdio", "command": "node",
        "env": [{ "key": "TOKEN", "value": "MARK-ENV" }], "url": "https://x/MARK-URL",
        "headers": [{ "key": "H", "value": "MARK-HEADER" }],
    });
    ResolvedMcp(serde_json::from_value(server).unwrap())
}

fn message(error: AppError) -> String {
    error.to_string()
}

// ---------------------------------------------------------------- which driver

/// Written out by hand: the driver of every pair, and what may run once it is `oneShot`.
#[test]
fn no_level_is_looser_than_its_row() {
    use DriverKind::{Acp, Claude, Codex, OneShot, Opencode};
    // agent, host drivers at research / plan / edit, what oneShot holds to on the host.
    let rows = [
        (Agent::Claude, [Claude, Claude, Claude], Permission::Full),
        (Agent::Codex, [Codex, Codex, Codex], Permission::EditFreely),
        (Agent::Copilot, [Acp, Acp, Acp], Permission::Full),
        (
            Agent::Opencode,
            [Opencode, Opencode, Opencode],
            Permission::Full,
        ),
        (Agent::Antigravity, [Acp, Acp, Acp], Permission::Full),
    ];
    let driver =
        |agent, isolation, access, one_shot| driver_on(true, agent, isolation, access, one_shot);
    for (agent, host, holds) in rows {
        for (access, wanted) in ACCESS.into_iter().zip(host) {
            let on_host = driver(agent, Isolation::Host, access, false).unwrap();
            assert_eq!(on_host, wanted, "{agent:?} {access:?}");
            let fallen = driver(agent, Isolation::Host, access, true).unwrap();
            assert_eq!(fallen, OneShot, "{agent:?} {access:?}");
            for one_shot in [false, true] {
                let inside = driver(agent, Isolation::Container, access, one_shot);
                if agent == Agent::Antigravity {
                    assert_eq!(
                        message(inside.unwrap_err()),
                        crate::agy::AGY_CONTAINER_REFUSAL
                    );
                } else {
                    assert_eq!(inside.unwrap(), OneShot);
                }
                assert!(driver(agent, Isolation::Unknown, access, one_shot).is_err());
            }
            let offered = one_shot::capabilities(agent, false, access, None, None).permissions;
            assert_eq!(offered, [holds], "{agent:?} {access:?}");
        }
        assert!(driver(agent, Isolation::Host, Access::Unknown, true).is_err());
    }
    for one_shot in [false, true] {
        assert!(driver(Agent::Unknown, Isolation::Host, Access::Plan, one_shot).is_err());
        let elsewhere = driver_on(
            false,
            Agent::Antigravity,
            Isolation::Host,
            Access::Edit,
            one_shot,
        );
        assert_eq!(
            message(elsewhere.unwrap_err()),
            crate::agy::AGY_WINDOWS_ONLY
        );
    }
}

// ------------------------------------------------------------------ arguments

#[test]
fn no_launch_carries_a_loosening_argument_or_a_secret() {
    const LOOSE: [&str; 4] = [
        "--dangerously",
        "--yolo",
        "--allow-all",
        "--allow-all-tools",
    ];
    let (cwd, file) = (Path::new("folder"), Path::new("mcp").join("x.json"));
    let own = vec!["theirs".to_string(), "--allow-all".to_string()];
    for access in ACCESS {
        let launches = [
            for_claude("claude".into(), cwd, Some(&file)),
            for_codex("codex".into(), cwd, None, None),
            plain("opencode".into(), cwd),
            for_copilot("copilot".into(), cwd, access, Some(&file), &own),
            per_turn("claude".into(), cwd, None),
            contained(cwd, ID),
        ];
        for launch in &launches {
            for arg in &launch.args {
                let web = arg == "--allow-all-urls";
                assert!(
                    web || !LOOSE.iter().any(|loose| arg.starts_with(loose)),
                    "{arg}"
                );
                assert!(!arg.contains("MARK"), "{arg}");
                assert!(!web || access == Access::Research, "{access:?}");
            }
        }
        let urls = launches[3].args.iter().any(|arg| arg == "--allow-all-urls");
        assert_eq!(urls, access == Access::Research, "{access:?}");
        assert!(launches.iter().all(|launch| launch.cwd == cwd));
    }
}

#[test]
fn servers_go_in_as_a_file() {
    let cwd = Path::new("folder");
    assert_eq!(
        for_claude("claude".into(), cwd, Some(Path::new("x.json"))).args,
        ["--mcp-config", "x.json"]
    );
    assert!(for_claude("claude".into(), cwd, None).args.is_empty());
    let own = vec!["theirs".to_string(), "--allow-all".to_string()];
    let copilot = for_copilot(
        "copilot".into(),
        cwd,
        Access::Edit,
        Some(Path::new("x.json")),
        &own,
    );
    assert_eq!(
        copilot.args,
        [
            "--additional-mcp-config",
            "@x.json",
            "--disable-mcp-server=theirs",
            "--disable-mcp-server=--allow-all"
        ]
    );
    let env = |name: &str| {
        copilot
            .env
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, v)| v.as_str())
    };
    assert_eq!(env("COPILOT_ALLOW_ALL"), Some("false"));
    assert_eq!(env("COPILOT_ASSISTED_APPROVAL"), Some("false"));
    let inside = contained(cwd, ID);
    assert_eq!(inside.container.unwrap(), format!("gd-agent-{ID}"));
    assert!(inside.args.is_empty() && inside.env.is_empty());
}

#[test]
fn a_file_of_an_earlier_launch_goes_when_nothing_is_picked() {
    let folder = Folder::new("mcp");
    let file = folder.0.join("one.json");
    let write = |servers: &[McpServerSpec]| {
        let text: Vec<String> = servers.iter().map(|server| server.name.clone()).collect();
        std::fs::write(&file, text.join(","))?;
        Ok(Some(file.clone()))
    };
    let forget = || drop(std::fs::remove_file(&file));
    let written = mcp_file(&[picked("a"), picked("b")], &write, &forget).unwrap();
    assert_eq!(written.as_deref(), Some(file.as_path()));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "a,b");
    assert_eq!(mcp_file(&[], &write, &forget).unwrap(), None);
    assert!(!file.exists());
}

#[test]
fn a_containers_files_go_for_one_conversation_only() {
    let folder = Folder::new("home");
    let file = |id: &str, name: &str| {
        let home = folder.0.join("agent-home").join(id);
        let file = home.join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "x").unwrap();
        file
    };
    let names = [
        "claude/mcp.json",
        "codex/config.toml",
        "copilot/mcp-config.json",
        "opencode/opencode-mcp.json",
    ];
    let mine = names.map(|name| file(ID, name));
    let kept = [file("other", names[0]), file(ID, "claude/history.jsonl")];
    forget_container_files(&folder.0, ID);
    assert!(mine.iter().all(|file| !file.exists()));
    assert!(kept.iter().all(|file| file.exists()));
    let source = include_str!("../../agent_sandbox.rs");
    let root = crate::source_scan::Scan::of_fn("agent_sandbox.rs", source, "agent_home_root");
    assert!(root
        .lits()
        .iter()
        .any(|lit| lit.value() == Some("agent-home")));
}

/// What a crash left of a tools file holds the same secrets, and an agent can close its folder.
#[test]
fn a_tools_file_a_crash_left_goes_for_every_agent_and_no_sign_in_does() {
    let folder = Folder::new("left");
    let home = folder.0.join("agent-home").join(ID);
    let put = |agent: &str, name: String| {
        let file = home.join(agent).join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "x").unwrap();
        file
    };
    let left = |file: &str| crate::fsops::temp_name(file, "tmp");
    let (mut gone, mut kept) = (Vec::new(), Vec::new());
    for (agent, tools, sign_in) in [
        ("claude", "mcp.json", ".credentials.json"),
        ("codex", "config.toml", "auth.json"),
        ("copilot", "mcp-config.json", "auth.json"),
        ("opencode", "opencode-mcp.json", "auth.json"),
    ] {
        gone.extend([put(agent, tools.into()), put(agent, left(tools))]);
        kept.extend([put(agent, sign_in.into()), put(agent, left(sign_in))]);
        kept.push(put(agent, "history.jsonl".into()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            const NO_WRITE: u32 = 0o555;
            let closed = std::fs::Permissions::from_mode(NO_WRITE);
            std::fs::set_permissions(home.join(agent), closed).unwrap();
        }
    }
    forget_container_files(&folder.0, ID);
    let still = |files: &[PathBuf]| files.iter().filter(|file| file.exists()).count();
    assert_eq!((still(&gone), still(&kept)), (0, kept.len()));
}

// --------------------------------------------------------- Copilot's own servers

/// Cut from `copilot mcp list --json` of 1.0.105 in a trusted folder.
fn listing() -> String {
    json!({ "mcpServers": {
        "userone": { "type": "local", "command": "node", "args": ["MARK-ARG"], "env": { "TOKEN": "MARK-ENV" }, "tools": ["*"], "source": "user", "enabled": true },
        "repoone": { "type": "local", "command": "node", "args": [], "source": "workspace", "sourcePath": "x", "enabled": true },
        "--allow-all": { "type": "http", "url": "https://MARK", "source": "plugin", "enabled": false },
        "github-mcp-server": { "type": "http", "url": "https://x", "isDefaultServer": true, "source": "builtin", "enabled": true },
    } })
    .to_string()
}

fn exited(code: i32, stdout: &str) -> AppResult<Captured> {
    Ok(Captured::Exited {
        code,
        stdout: stdout.into(),
        stderr: "MARK-STDERR".into(),
    })
}

#[test]
fn copilots_own_servers_are_read_by_name_or_the_launch_fails() {
    let names = names_of(exited(0, &listing())).unwrap();
    assert_eq!(names, ["--allow-all", "repoone", "userone"]);
    let empty = names_of(exited(0, r#"{"mcpServers":{}}"#)).unwrap();
    assert!(empty.is_empty());
    let odd = r#"{"mcpServers":{"a\nb":{"source":"workspace"}}}"#;
    for listed in [
        exited(1, &listing()),
        exited(0, ""),
        exited(0, "[]"),
        exited(0, "{}"),
        exited(0, odd),
        exited(0, r#"{"mcpServers":{"a":{"source":7}}}"#),
        Ok(Captured::TimedOut),
        Ok(Captured::Cancelled),
        Err(AppError::Command("MARK".into())),
    ] {
        assert_eq!(message(names_of(listed).unwrap_err()), LIST_UNREAD);
    }
    // A server of an unknown kind isn't Copilot's own, so it goes too.
    let unknown = names_of(exited(0, r#"{"mcpServers":{"a":{},"b":{"source":"new"}}}"#));
    assert_eq!(unknown.unwrap(), ["a", "b"]);
}

// ------------------------------------------------------------ where Copilot starts

fn turn_settings(access: Access, cwd: &Path) -> TurnSettings {
    TurnSettings {
        model: String::new(),
        effort: String::new(),
        access,
        permission: Permission::EditFreely,
        cwd: cwd.into(),
        mcp: Vec::new(),
        kept: Default::default(),
    }
}

/// The app's data folder and a second place below `root`.
fn places(root: &Path) -> Places {
    let second = root.join("second");
    std::fs::create_dir_all(&second).unwrap();
    let home = Some(root.join("home"));
    Places::new(root.join("data"), &|_| None, home, second)
}

/// Inside a repository it trusts, it runs that repository's hooks and servers.
#[test]
fn copilot_reads_from_an_empty_folder_of_the_conversations_own() {
    let root = Folder::new("copilot");
    let repo = root.0.join("repo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let places = places(&root.0);
    let start = |id: &str, access| copilot_start(&places, id, &turn_settings(access, &repo));
    assert_eq!(start(ID, Access::Edit).unwrap(), repo);
    for access in [Access::Research, Access::Plan] {
        let folder = start(ID, access).unwrap();
        assert!(!folder.starts_with(&repo) && !repo.starts_with(&folder));
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
        // What an earlier process may have left is gone by the next launch.
        std::fs::create_dir_all(folder.join(".github").join("hooks")).unwrap();
        assert_eq!(start(ID, access).unwrap(), folder);
        assert_eq!(
            std::fs::read_dir(&folder).unwrap().count(),
            0,
            "empty again"
        );
        assert_ne!(start("another", access).unwrap(), folder);
    }
    assert!(start("../up", Access::Plan).is_err());
    // GitDesktop's own data inside a repository, the user's home folder say.
    let data = root.0.join("data");
    std::fs::create_dir_all(data.join(".git")).unwrap();
    let second = start(ID, Access::Plan).unwrap();
    assert!(second.starts_with(root.0.join("second")));
    assert_eq!(
        copilot_folders(&places, ID).unwrap()[1],
        second,
        "and forgotten with the conversation"
    );
}

/// opencode runs a program that lies where it starts before the user's own.
#[test]
fn opencode_starts_in_an_empty_folder_of_ours() {
    let root = Folder::new("opencode-start");
    let start = |id: &str| opencode_start(&root.0, id);
    let folder = start(ID).unwrap();
    assert!(folder.starts_with(&root.0) && folder.is_dir());
    std::fs::write(folder.join("git.exe"), "x").unwrap();
    assert_eq!(start(ID).unwrap(), folder);
    assert_eq!(
        std::fs::read_dir(&folder).unwrap().count(),
        0,
        "empty again"
    );
    assert_ne!(start("another").unwrap(), folder);
    assert_eq!(
        opencode_folder(&root.0, ID).unwrap(),
        folder,
        "forgotten too"
    );
    assert!(start("../up").is_err());
    let file = root.0.join("file");
    std::fs::write(&file, "x").unwrap();
    let error = message(opencode_start(&file, ID).unwrap_err());
    assert!(error.contains("so this session didn't start"), "{error}");
}

#[tokio::test]
async fn a_forgotten_conversation_leaves_none_of_its_folders() {
    let root = Folder::new("forget");
    let places = places(&root.0);
    let folders = |id: &str| -> Vec<PathBuf> {
        let own = [
            codex_temp_folder(&root.0, id).unwrap(),
            opencode_folder(&root.0, id).unwrap(),
            attached_in(&root.0, id).unwrap(),
        ];
        let copilots = copilot_folders(&places, id).unwrap();
        own.into_iter().chain(copilots).collect()
    };
    for folder in folders(ID).iter().chain(&folders("another")) {
        std::fs::create_dir_all(folder.join("below")).unwrap();
    }
    forget_folders(&root.0, &places, ID).await;
    // The last one lies beside other people's folders, so it goes only while it is empty.
    let mine = folders(ID);
    let (shared, own) = mine.split_last().unwrap();
    for folder in own {
        assert!(!folder.exists(), "{}", folder.display());
    }
    assert!(shared.join("below").is_dir());
    std::fs::remove_dir(shared.join("below")).unwrap();
    forget_folders(&root.0, &places, ID).await;
    assert!(!shared.exists());
    assert!(folders("another").iter().all(|folder| folder.is_dir()));
    assert!(attached_in(&root.0, "../up").is_err(), "an id is no path");
}

/// `launch` needs the app, so what it refuses and hands on is read from its source.
#[test]
fn what_a_launch_checks_and_hands_on() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const GONE: &str = "a missing folder is refused before anything is made";
    const RULES: &str = "no rule of a live Antigravity in a run of its own";
    const PER_TURN: &str = "a run gets the folder and Codex's own";
    const DISCARDED: &str = "a discarded session is looked up and refused";
    const AWAY: &str = "Copilot starts where `copilot_start` says";
    const COPILOT: &str = "with its own access, and with every server off that isn't the session's";
    const OPENCODE: &str = "opencode starts in the empty folder";
    let check = |scan: &Scan| {
        let stmts = scan.stmts();
        // By statement, so a line that is commented out counts for nothing.
        let within = |found: crate::source_scan::Nodes, code: &str| {
            found.len() == 1 && found.expect_one().stmt().is_some_and(|stmt| stmt.is(code))
        };
        let gone = stmts.iter().find(|stmt| {
            stmt.is(r#"if !cwd.is_dir() { return Err(AppError::AgentSession { code: AgentSessionRefusal::FolderGone, message: "The session's folder no longer exists.".into(), }); }"#)
        });
        let temp = scan.calls("codex_temp").first();
        let one = |call: &str, args: &[&str]| {
            let calls = scan.calls(call);
            calls.len() == 1 && calls.expect_one().args_are(args)
        };
        first_failing(&[
            (
                matches!((&gone, &temp), (Some(gone), Some(temp)) if gone.at().start < temp.at().start),
                GONE,
            ),
            (
                one(
                    "write_rules",
                    &["&agy_home(&local_data(app)?, id)?", "false"],
                ),
                RULES,
            ),
            (one("per_turn", &["found", "cwd", "temp.as_deref()"]), PER_TURN),
            (
                within(
                    scan.methods("holds"),
                    "let discarded = crate::agy::discarded_sessions().holds(id, Instant::now());",
                ) && scan.reach("prepare").len() == 1
                    && scan
                        .reach("prepare")
                        .expect_one()
                        .arg(6)
                        .is_some_and(|arg| arg.is("discarded")),
                DISCARDED,
            ),
            (
                within(
                    scan.calls("copilot_start"),
                    "let start = copilot_start(&Places::of(app)?, id, settings)?;",
                ) && scan
                    .calls("for_copilot")
                    .first()
                    .is_some_and(|run| run.arg(1).is_some_and(|arg| arg.is("&start"))),
                AWAY,
            ),
            (
                one(
                    "for_copilot",
                    &[
                        "program",
                        "&start",
                        "settings.access",
                        "file.as_deref()",
                        "&off",
                    ],
                ) && within(
                    scan.calls("copilots_servers"),
                    "let own = copilots_servers(app, &program, cwd, settings.access == Access::Edit).await?;",
                ) && within(
                    scan.calls("without_picked"),
                    "let off = without_picked(own, &settings.mcp);",
                ),
                COPILOT,
            ),
            (
                one("plain", &["program", "&opencode_start(&local_data(app)?, id)?"]),
                OPENCODE,
            ),
        ])
    };
    let scan = Scan::of_fn("launch.rs", include_str!("../launch.rs"), "launch");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to, what, clause) in [
        ("!cwd.is_dir()", "false", "a missing folder goes on", GONE),
        (
            "id)?, false)?",
            "id)?, true)?",
            "a live session's rules",
            RULES,
        ),
        (
            "per_turn(found, cwd, temp",
            "per_turn(found, cwd, None.or(temp)",
            "no folder for Codex",
            PER_TURN,
        ),
        (
            "discarded_sessions().holds(",
            "other_sessions().holds(",
            "never looked up",
            DISCARDED,
        ),
        ("&start,", "cwd,", "Copilot in the repository", AWAY),
        (
            "let start = copilot_start(",
            "let start = cwd; // copilot_start(",
            "its folder commented out",
            AWAY,
        ),
        (
            "let discarded = crate::agy::discarded_sessions()",
            "let discarded = false; // crate::agy::discarded_sessions()",
            "the look-up commented out",
            DISCARDED,
        ),
        (
            "&start, settings.access,",
            "&start, Access::Research,",
            "web pages unasked",
            COPILOT,
        ),
        ("&off)", "&[])", "the user's own servers", COPILOT),
        (
            "&opencode_start(&local_data(app)?, id)?",
            "cwd",
            "opencode in the repository",
            OPENCODE,
        ),
        (
            "without_picked(own,",
            "without_picked(Vec::new(),",
            "a list that isn't used",
            COPILOT,
        ),
    ] {
        let mutant = open.replacen(from, to, 1);
        let mutant = match to.starts_with("per_turn") {
            true => mutant.replacen("None.or(temp).as_deref()", "None", 1),
            false => mutant,
        };
        assert_ne!(mutant, open, "{what}");
        flips(&check, &scan, &mutant, what, clause);
    }
}

#[test]
fn only_a_copilot_known_to_be_older_is_told_to_update() {
    let said = |version: AppResult<String>| {
        message(list_failure(AppError::Command(LIST_UNREAD.into()), version))
    };
    for old in ["GitHub Copilot CLI 1.0.63.", "GitHub Copilot CLI 0.0.373."] {
        assert_eq!(said(Ok(old.into())), TOO_OLD_TO_LIST);
    }
    assert!(TOO_OLD_TO_LIST.contains("1.0.64"));
    assert_eq!(said(Ok("GitHub Copilot CLI 1.0.64.".into())), LIST_UNREAD);
    assert_eq!(said(Err(version_unread(AgentKind::Copilot))), LIST_UNREAD);
}

/// Measured: ours replaces theirs whole, and switching the name off takes ours with it.
#[test]
fn a_picked_server_keeps_its_name() {
    let own = vec!["same".to_string(), "other".to_string()];
    assert_eq!(without_picked(own.clone(), &[picked("same")]), ["other"]);
    assert_eq!(without_picked(own.clone(), &[]), own);
}

// ----------------------------------------------------------- Codex on Windows

const STORE: &str = r"C:\Users\me\AppData\Local\Microsoft\WindowsApps";

fn pwsh_in<'a>(folders: &'a [&'a str]) -> impl Fn(&Path) -> bool + 'a {
    move |file| {
        let named = |folder: &&str| file == Path::new(folder).join("pwsh.exe");
        folders.iter().any(named)
    }
}

#[test]
fn codex_leaves_the_store_folder_out_only_when_its_shell_comes_from_there() {
    let real = r"C:\Program Files\PowerShell\7";
    let path = |folders: &[&str]| folders.join(";");
    let short = |path: &str, holds: &[&str]| codex_path(path, &pwsh_in(holds)).map(|p| p.short);
    let first = path(&[r"C:\Windows", STORE, real, r"D:\x"]);
    let both = [STORE, real];
    assert_eq!(
        short(&first, &both),
        Some(path(&[r"C:\Windows", real, r"D:\x"]))
    );
    let full = codex_path(&first, &pwsh_in(&both)).unwrap().full;
    assert_eq!(full, first, "the commands get the whole of it");
    assert_eq!(
        short(&path(&[real, STORE]), &both),
        None,
        "a real one comes first"
    );
    assert_eq!(
        short(&path(&[r"C:\Windows", STORE]), &[]),
        None,
        "no pwsh at all"
    );
    assert_eq!(short("", &both), None);
    let odd = STORE.to_uppercase() + r"\";
    assert_eq!(
        short(&path(&[r"C:\a", &odd]), &[&odd]),
        Some(r"C:\a".into())
    );
    let quoted = format!("\"C:\\a;b\";\"{STORE}\";{real}");
    assert_eq!(short(&quoted, &both), Some(format!("\"C:\\a;b\";{real}")));
    for below in [
        r"C:\Users\me\AppData\Local\Microsoft\WindowsApps\Microsoft.PowerShell_8wekyb3d8bbwe",
        r"C:\program files\windowsapps\Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe\",
        r"C:\Program Files\\WindowsApps\PowerShell",
        r"C:\Program Files/.\WindowsApps\PowerShell",
        r"C:\Program Files\PowerShell\..\WindowsApps\PowerShell",
        r"C:\Program Files\PowerShell/7\..\.\..//WindowsApps",
        r"C:\Program Files\WindowsApps\PowerShell\..",
        r"C:\..\Program Files\WindowsApps",
    ] {
        let from_store = path(&[below, STORE, real]);
        let holds = [below, STORE, real];
        assert_eq!(short(&from_store, &holds), Some(real.into()), "{below}");
    }
    for lookalike in [
        r"C:\Tools\WindowsApps",
        r"C:\Tools\WindowsApps\PowerShell",
        r"C:\Program Files\WindowsApps-old\PowerShell",
        r"C:\Program Files\My WindowsApps",
        r"C:\Program Files\WindowsApps\..\PowerShell\7",
        r"C:\Program Files\WindowsApps\PowerShell\..\..\7",
        r"C:\Program Files\..\WindowsApps",
        r"C:\Program Files\WindowsApps\..",
    ] {
        assert_eq!(short(lookalike, &[lookalike]), None, "{lookalike}");
    }
}

#[test]
fn codexs_commands_get_the_full_path_back_when_it_fits() {
    let (exe, cmd) = (Path::new("codex.exe"), Path::new("codex.CMD"));
    let given = path_setting(r#"C:\a;"D:\b;c""#, cmd).unwrap();
    assert_eq!(
        given,
        r#"shell_environment_policy.set.PATH="C:\\a;\"D:\\b;c\"""#
    );
    let long = |chars: usize| "x".repeat(chars);
    assert!(path_setting(&long(3_123), cmd).is_some());
    assert!(path_setting(&long(7_000), exe).is_some());
    assert_eq!(path_setting(&long(7_000), cmd), None);
    assert_eq!(path_setting(&long(31_000), exe), None);
    // One character and two UTF-16 units, which is what the limit counts.
    let wide = |chars: usize| char::from_u32(0x1F600).unwrap().to_string().repeat(chars);
    let frame = path_setting("", cmd).unwrap().len();
    let most = (SHIM_SETTING_CHARS - frame) / 2;
    assert!(path_setting(&wide(most), cmd).is_some());
    assert_eq!(path_setting(&wide(most + 1), cmd), None);
    assert_eq!(path_setting("C:\\a\nb", exe), None);

    let path = |full: String| {
        Some(CodexPath {
            short: "S".into(),
            full,
        })
    };
    let back = for_codex("codex.exe".into(), Path::new("f"), path("P".into()), None);
    assert_eq!(back.args, ["-c", "shell_environment_policy.set.PATH=\"P\""]);
    assert_eq!(back.env, [("PATH".to_string(), "S".to_string())]);
    let kept = for_codex("codex.cmd".into(), Path::new("f"), path(long(7_000)), None);
    assert!(kept.args.is_empty());
    assert_eq!(kept.env, [("PATH".to_string(), "S".to_string())]);
    let same = for_codex("codex".into(), Path::new("f"), None, None);
    assert!(same.args.is_empty() && same.env.is_empty());
}

/// Its driver starts what `launch` built, and only that. The per-turn runner's Codex gets the
/// pair where `stream_agent` starts it, so nothing here hands it one.
#[test]
fn a_live_codex_gets_its_path_once_from_its_launch() {
    use crate::source_scan::{first_failing, flips, open_text, prepended, Scan};
    const BUILT: &str = "built once, with the PATH looked up here and the temporary folder";
    const NO_HELPER: &str = "no helper of a turn's";
    const NO_RUNNER: &str = "the per-turn runner isn't called";
    const NO_SHELL: &str = "nor what adds a turn's path";
    const STARTED: &str = "one start, of the launch it was handed, in the session's folder";
    let path = CodexPath {
        short: "S".into(),
        full: "P".into(),
    };
    let live = for_codex("codex.exe".into(), Path::new("f"), Some(path), None);
    let setting = |arg: &&String| arg.starts_with("shell_environment_policy");
    assert_eq!(live.args.iter().filter(setting).count(), 1);
    assert_eq!(
        live.env.iter().filter(|(name, _)| name == "PATH").count(),
        1
    );

    let check = |scan: &Scan| {
        let built = scan.calls("for_codex");
        let given = [
            "program",
            "cwd",
            "look_up_codex_path().await",
            "temp.as_deref()",
        ];
        first_failing(&[
            (
                built.len() == 1 && built.expect_one().args_are(&given),
                BUILT,
            ),
            (scan.idents("codex_shell_path").is_empty(), NO_HELPER),
        ])
    };
    let scan = Scan::of_fn("launch.rs", include_str!("../launch.rs"), "launch");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to) in [
        ("for_codex(program, cwd,", "for_codex(program, other,"),
        ("look_up_codex_path().await, temp", "None, temp"),
        ("().await, temp.as_deref()", "().await, None"),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, BUILT);
    }
    for (first, clause) in [
        ("for_codex(program, cwd, None, None);", BUILT),
        ("codex_shell_path(cwd).await;", NO_HELPER),
    ] {
        let mutant = prepended("launch", &open, first);
        flips(&check, &scan, &mutant, first, clause);
    }

    let driver = include_str!("../codex/mod.rs");
    let check = |text: &str| {
        let scan = Scan::file("codex/mod.rs", text);
        first_failing(&[
            (scan.idents("stream_agent").is_empty(), NO_RUNNER),
            (scan.idents("codex_shell").is_empty(), NO_SHELL),
        ])
    };
    assert_eq!(check(driver), Ok(()));
    for (call, clause) in [
        ("crate::agent::stream_agent()", NO_RUNNER),
        ("crate::live::launch::codex_shell_path()", NO_SHELL),
    ] {
        let mutant = format!("{driver}\nfn more() {{ {call}; }}\n");
        assert_eq!(check(&mutant), Err(clause.to_string()), "{call}");
    }

    let check = |scan: &Scan| {
        let started = scan.calls("LineProcess::spawn");
        let given = [
            "&request.launch",
            "&request.settings.cwd",
            "[\"app-server\"]",
        ];
        first_failing(&[(
            started.len() == 1 && started.expect_one().args_are(&given),
            STARTED,
        )])
    };
    let scan = Scan::of_fn("codex/mod.rs", driver, "open");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to) in [
        ("spawn(&request.launch,", "spawn(&another,"),
        ("&request.settings.cwd,", "&request.launch.cwd,"),
        ("[\"app-server\"]", "[\"exec\"]"),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, STARTED);
    }
    let twice = "LineProcess::spawn(&request.launch, &request.settings.cwd, [\"app-server\"]);";
    let mutant = prepended("open", &open, twice);
    flips(&check, &scan, &mutant, twice, STARTED);

    let temp = Path::new("t");
    let turn = per_turn("claude".into(), Path::new("f"), Some(temp));
    assert!(turn.args.is_empty());
    assert_eq!(turn.program, Path::new("claude"));
    assert_eq!(turn.env, temp_variables(temp));
}

#[tokio::test]
async fn nothing_is_added_when_the_path_stays() {
    let none = (Vec::new(), None);
    assert_eq!(shell_path_for(None, Path::new("codex.exe")), none);
    if !cfg!(windows) {
        assert_eq!(own_codex_path(), None);
        assert_eq!(codex_shell_path(Path::new("codex")).await, none);
    }
}

// ---------------------------------------------------- Codex's own sandbox mode

#[test]
fn only_an_unelevated_mode_counts_in_codexs_order() {
    let none = || json!(null);
    let older = json!({ "experimental_windows_sandbox": true });
    let oldest = json!({ "enable_experimental_windows_sandbox": true });
    let elevated = json!({ "elevated_windows_sandbox": true });
    let all = json!({
        "elevated_windows_sandbox": true,
        "experimental_windows_sandbox": true,
        "enable_experimental_windows_sandbox": true,
    });
    let off = json!({
        "elevated_windows_sandbox": false,
        "experimental_windows_sandbox": false,
        "enable_experimental_windows_sandbox": "true",
    });
    let not_elevated = json!({
        "elevated_windows_sandbox": false,
        "experimental_windows_sandbox": true,
    });
    let mode = |name: &str| json!({ "sandbox": name, "sandbox_private_desktop": null });
    for (windows, features, wanted) in [
        (mode("unelevated"), none(), true),
        (mode("unelevated"), elevated.clone(), true),
        (none(), older.clone(), true),
        (none(), oldest, true),
        (mode(""), not_elevated, true),
        (mode("elevated"), none(), false),
        (mode("elevated"), older.clone(), false),
        (mode("mxc"), none(), false),
        (mode("one of tomorrow"), none(), false),
        (none(), elevated, false),
        (none(), all, false),
        (json!({ "sandbox": null }), off, false),
        (json!({ "sandbox": null }), older.clone(), true),
        (json!({ "sandbox": false }), older.clone(), false),
        (json!({ "sandbox": 1 }), older.clone(), false),
        (json!({ "sandbox": ["unelevated"] }), older.clone(), false),
        (
            json!({ "sandbox": { "mode": "unelevated" } }),
            older.clone(),
            false,
        ),
    ] {
        let case = format!("{windows} {features}");
        let config = json!({ "model": "m", "windows": windows, "features": features });
        let result = json!({ "config": config });
        assert_eq!(is_unelevated(&result), wanted, "{case}");
    }
    for (profile, windows, features, wanted) in [
        (json!("work"), mode("unelevated"), none(), false),
        (json!("work"), none(), older, false),
        (none(), mode("unelevated"), none(), true),
    ] {
        let case = format!("{profile} {windows} {features}");
        let config = json!({ "profile": profile, "windows": windows, "features": features });
        let result = json!({ "config": config });
        assert_eq!(is_unelevated(&result), wanted, "{case}");
    }
}

#[test]
fn a_user_without_a_mode_gets_no_sandbox_from_us() {
    for config in [
        json!({ "model": "m" }),
        json!({ "windows": null, "features": null }),
        json!({ "windows": {}, "features": {} }),
        json!({ "windows": { "sandbox": "" }, "features": { "hooks": true } }),
    ] {
        assert!(!is_unelevated(&json!({ "config": config })), "{config}");
    }
}

#[test]
fn a_result_without_settings_gets_no_sandbox_from_us() {
    for result in [
        json!(null),
        json!({}),
        json!({ "config": null }),
        json!("x"),
    ] {
        assert!(!is_unelevated(&result), "{result}");
    }
}

/// Tells this test binary, run again, how to play Codex's app-server: one word for the whole of
/// it, or the mode it names for the folder and the one without, as in `unelevated/none`.
const PLAYS: &str = "GD_TEST_CODEX_SETTINGS";
const FOLDER: &str = "GD_TEST_CODEX_SETTINGS_FOLDER";
const SNIPPET: &str = "GD_TEST_CODEX_SETTINGS_SNIPPET";
/// Written first of all.
const PLAYED: &str = "played";
/// Written once the input has ended, so by a process that got to its own end. Holds how many
/// `config/read` questions it heard.
const ENDED: &str = "ended";

/// A check that fails here ends the process, which the asking test reads as no answer.
#[test]
#[ignore = "run by the tests below"]
fn plays_codexs_settings() {
    use std::io::{BufRead, Write};
    use std::sync::mpsc::RecvTimeoutError;
    let Ok(plays) = std::env::var(PLAYS) else {
        return;
    };
    let folder = std::env::var(FOLDER).unwrap();
    std::fs::write(Path::new(&folder).join(PLAYED), "").unwrap();
    let args: Vec<String> = std::env::args().collect();
    assert_eq!(args.last().map(String::as_str), Some("app-server"));
    let (heard, input) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
            heard.send(message).unwrap();
        }
    });
    let say = |line: Value| {
        let mut out = std::io::stdout();
        writeln!(out, "{line}").unwrap();
        out.flush().unwrap();
    };
    println!();
    if plays == "silent" {
        // Only a process that is in its job already is written to.
        input.recv().unwrap();
        let snippet = std::env::var(SNIPPET).unwrap();
        #[cfg(windows)]
        let mut shell = {
            use std::os::windows::process::CommandExt;
            let mut shell = std::process::Command::new("cmd.exe");
            shell.raw_arg(format!("/d /s /c \"{snippet}\""));
            shell
        };
        #[cfg(unix)]
        let mut shell = {
            let mut shell = std::process::Command::new("sh");
            shell.arg("-c").arg(snippet);
            shell
        };
        assert!(shell.status().unwrap().success());
        // Longer than any test waits, and an end all the same.
        std::thread::sleep(10 * HANG_GUARD);
        return;
    }

    let hello = input.recv().unwrap();
    assert_eq!(
        (&hello["id"], &hello["method"]),
        (&json!(1), &json!("initialize"))
    );
    assert_eq!(hello["params"]["clientInfo"]["name"], "gitdesktop");
    let named = |mode: Value| json!({ "config": { "windows": { "sandbox": mode } } });
    // Its result says yes, so only the error can make it a no.
    let refusal = |id: u64| {
        let error = json!({ "code": 1, "message": "no" });
        json!({ "id": id, "error": error, "result": named(json!("unelevated")) })
    };
    let mut reads = 0;
    match plays.as_str() {
        "refuses hello" => say(refusal(1)),
        "ends" => return,
        _ => say(json!({ "id": 1, "result": { "userAgent": "x" } })),
    }
    if let Ok(ready) = input.recv() {
        assert_eq!(ready, json!({ "method": "initialized" }));
        let params = [
            json!({ "cwd": folder, "includeLayers": false }),
            json!({ "includeLayers": false }),
        ];
        for ((id, params), mode) in (2..).zip(params).zip(plays.split('/')) {
            let Ok(read) = input.recv() else {
                break;
            };
            let wanted = json!({ "id": id, "method": "config/read", "params": params });
            assert_eq!(read, wanted);
            reads += 1;
            // Codex drops a question whose input ends before the reply.
            let more = input.recv_timeout(Duration::from_millis(200));
            assert_eq!(more, Err(RecvTimeoutError::Timeout));
            let wrong = named(json!("elevated"));
            println!("not a message");
            say(json!([id]));
            say(json!({ "method": "configWarning", "params": {} }));
            say(json!({ "id": id, "method": "asks/something", "result": wrong }));
            say(json!({ "id": id + 7, "result": wrong }));
            say(json!({ "id": id.to_string(), "result": wrong }));
            say(match mode {
                "refused" => refusal(id),
                "nothing" => json!({ "id": id, "result": {} }),
                "none" => json!({ "id": id, "result": named(json!(null)) }),
                mode => json!({ "id": id, "result": named(json!(mode)) }),
            });
        }
        assert!(input.recv().is_err(), "nothing else is asked");
    }
    // Long enough that a kill right after the answer comes first.
    std::thread::sleep(Duration::from_millis(200));
    // More than a pipe holds, so this only gets further while somebody still reads.
    println!("{}", "x".repeat(1024 * 1024));
    std::fs::write(Path::new(&folder).join(ENDED), reads.to_string()).unwrap();
}

fn stand_in(folder: &Path, plays: &str, snippet: String) -> Launch {
    let args = [
        "--exact",
        "live::launch::tests::plays_codexs_settings",
        "--ignored",
        "--nocapture",
        "--test-threads=1",
    ];
    let folder_text = folder.to_str().unwrap().to_string();
    Launch {
        args: args.map(str::to_string).into(),
        env: vec![
            (PLAYS.into(), plays.into()),
            (FOLDER.into(), folder_text),
            (SNIPPET.into(), snippet),
        ],
        ..plain(std::env::current_exe().unwrap(), folder)
    }
}

/// The look on a computer whose first `pwsh` is the Store's.
async fn to_change() -> Option<CodexPath> {
    let (short, full) = ("S".into(), "P".into());
    Some(CodexPath { short, full })
}

fn stage() -> tempfile::TempDir {
    let mut named = tempfile::Builder::new();
    named.prefix("gd-codex-asked-").tempdir().unwrap()
}

/// Waits until the stand-in of `folder` has come to its own end, and returns how many
/// `config/read` questions it heard.
async fn ended(folder: &Path, case: &str) -> usize {
    let deadline = Instant::now() + HANG_GUARD;
    loop {
        // Between its creation and the write the file is empty, which is no number.
        let written = std::fs::read_to_string(folder.join(ENDED));
        if let Some(reads) = written.ok().and_then(|text| text.parse().ok()) {
            return reads;
        }
        assert!(Instant::now() < deadline, "{case}: killed, or never let go");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// What a review passes after a stand-in that plays `plays`, hears `reads` `config/read`
/// questions and comes to its own end. `None` = it ends without a word about them.
async fn setting_after(plays: &str, reads: Option<usize>) -> Option<&'static str> {
    use crate::proc_tree::test_support::remove_when_free;
    let folder = stage();
    let launch = stand_in(folder.path(), plays, String::new());
    let began = Instant::now();
    let setting = sandbox_setting(to_change(), &launch, HANG_GUARD, HANG_GUARD).await;
    assert!(
        began.elapsed() < HANG_GUARD,
        "{plays}: known before the limit"
    );
    assert!(folder.path().join(PLAYED).exists(), "{plays}");
    if let Some(reads) = reads {
        assert_eq!(ended(folder.path(), plays).await, reads, "{plays}: asked");
    }
    remove_when_free(folder);
    setting
}

/// The right answer only comes back if every other line was passed over.
#[tokio::test]
async fn codex_is_asked_for_the_users_mode_and_may_end_by_itself() {
    let setting = setting_after("unelevated/unelevated", Some(2)).await;
    assert_eq!(setting, Some("windows.sandbox=\"unelevated\""));
}

#[tokio::test]
async fn a_mode_only_the_repository_names_isnt_the_users() {
    for plays in ["unelevated/none", "unelevated/elevated"] {
        assert_eq!(setting_after(plays, Some(2)).await, None, "{plays}");
    }
}

#[tokio::test]
async fn a_repositorys_other_mode_stays() {
    for plays in ["elevated/unelevated", "none/unelevated"] {
        assert_eq!(setting_after(plays, Some(2)).await, None, "{plays}");
    }
}

#[tokio::test]
async fn codex_isnt_asked_when_the_path_stays() {
    let folder = Folder::new("ask-not");
    let launch = stand_in(&folder.0, "unelevated/unelevated", String::new());
    let stays = std::future::ready(None);
    let setting = sandbox_setting(stays, &launch, HANG_GUARD, HANG_GUARD).await;
    assert_eq!(setting, None);
    assert!(!folder.0.join(PLAYED).exists());
}

/// As with a folder of `PATH` on a drive that is gone.
#[tokio::test]
async fn a_look_at_the_path_that_never_ends_counts_into_the_limit() {
    let folder = Folder::new("ask-late");
    let launch = stand_in(&folder.0, "unelevated/unelevated", String::new());
    let limit = Duration::from_millis(200);
    let asked = sandbox_setting(std::future::pending(), &launch, limit, HANG_GUARD);
    let setting = tokio::time::timeout(HANG_GUARD, asked).await;
    assert_eq!(setting.expect("it returns at its limit"), None);
    assert!(!folder.0.join(PLAYED).exists());
}

#[tokio::test]
async fn a_question_that_fails_changes_nothing() {
    for (plays, reads) in [
        ("refuses hello", Some(0)),
        ("refused/unelevated", Some(1)),
        ("unelevated/refused", Some(2)),
        ("nothing/unelevated", Some(2)),
        ("unelevated/nothing", Some(2)),
        ("ends", None),
    ] {
        assert_eq!(setting_after(plays, reads).await, None, "{plays}");
    }
    let folder = Folder::new("ask-none");
    let missing = plain(folder.0.join("no-codex"), &folder.0);
    let setting = sandbox_setting(to_change(), &missing, HANG_GUARD, HANG_GUARD).await;
    assert_eq!(setting, None);
}

/// The tests above bring limits of their own.
#[test]
fn a_review_asks_with_its_own_path_and_limits() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const ASKED: &str = "one question, with the look at PATH to come, the limit, then the grace";
    const LOOK: &str = "the look handed over before it has begun";
    const STARTED: &str = "the program itself, in the Windows folder";
    const ALONE: &str = "handed the program and no folder";
    let check = |scan: &Scan| {
        let asked = scan.calls("sandbox_setting");
        let given = ["look", "&launch", "SANDBOX_LIMIT", "SANDBOX_EXIT_GRACE"];
        let look = "let look = look_up_codex_path();";
        let windows = r#"let windows = std::env::var_os("SystemRoot")
            .filter(|folder| !folder.is_empty())?;"#;
        let launch = "let launch = plain(program.to_path_buf(), Path::new(&windows));";
        let has = |code: &str| scan.stmts().iter().any(|stmt| stmt.is(code));
        let handed = scan.ast().items.iter().map(|item| match item {
            syn::Item::Fn(own) => own.sig.inputs.len(),
            _ => 0,
        });
        first_failing(&[
            (
                asked.len() == 1 && asked.expect_one().args_are(&given),
                ASKED,
            ),
            (has(look), LOOK),
            (has(windows) && has(launch), STARTED),
            (handed.eq([1]), ALONE),
        ])
    };
    let source = include_str!("../launch.rs");
    let scan = Scan::of_fn("launch.rs", source, "codex_sandbox_setting");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to, clause) in [
        (
            "SANDBOX_LIMIT, SANDBOX_EXIT_GRACE",
            "SANDBOX_EXIT_GRACE, SANDBOX_LIMIT",
            ASKED,
        ),
        (
            "look_up_codex_path()",
            "std::future::ready(look_up_codex_path().await)",
            LOOK,
        ),
        ("look_up_codex_path()", "std::future::ready(None)", LOOK),
        (
            "Path::new(&windows)",
            "&std::env::current_dir().ok()?",
            STARTED,
        ),
        (
            ".filter(|folder| !folder.is_empty())?",
            ".unwrap_or_default()",
            STARTED,
        ),
        ("(program: &Path)", "(program: &Path, cwd: &Path)", ALONE),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, clause);
    }
}

/// A look that never ends can't tell one limit over both from one for each.
#[test]
fn the_look_and_the_question_share_one_limit() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const INSIDE: &str = "the look inside what is limited, ahead of the question";
    const ONE: &str = "one limit, over both";
    let check = |scan: &Scan| {
        let asked = "let asked = async { look.await?; codex_settings(launch, grace).await };";
        let limits = scan.calls("timeout");
        first_failing(&[
            (scan.stmts().iter().any(|stmt| stmt.is(asked)), INSIDE),
            (
                limits.len() == 1 && limits.expect_one().args_are(&["limit", "asked"]),
                ONE,
            ),
        ])
    };
    let scan = Scan::of_fn("launch.rs", include_str!("../launch.rs"), "sandbox_setting");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    let own = "let look = async { tokio::time::timeout(limit, look).await.ok()? }; let asked";
    for (from, to, clause) in [
        ("let asked", own, ONE),
        (
            "look.await?;",
            "tokio::time::timeout(limit, look).await.ok()??;",
            INSIDE,
        ),
        ("(limit, asked)", "(grace, asked)", ONE),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, clause);
    }
}

/// What the two answer depends on the computer, so no other test sees one that always says no.
#[test]
fn codexs_path_is_looked_up_on_this_computer() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const WHOLE: &str = "nothing else in the body";
    const HANDED: &str = "this computer's answer handed on for this program";
    const ASIDE: &str = "off the async thread, a failure read as nothing to change";
    const LIMITED: &str = "given up at its own limit";
    const WINDOWS: &str = "no task off Windows";
    const ONLY: &str = "looked up in that helper alone";
    const READ: &str = "its PATH, on Windows alone";
    const LOOKED: &str = "a look that doesn't follow the Store's link";
    let source = include_str!("../launch.rs");

    let handed = "shell_path_for(look_up_codex_path().await, program)";
    let check = |scan: &Scan| {
        let stmts = scan.stmts();
        first_failing(&[
            (stmts.len() == 1, WHOLE),
            (stmts.expect_first().is(handed), HANDED),
        ])
    };
    let scan = Scan::of_fn("launch.rs", source, "codex_shell_path");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to, clause) in [
        (handed, "(Vec::new(), None)", HANDED),
        ("look_up_codex_path().await", "None", HANDED),
        (
            "shell_path_for",
            "return (Vec::new(), None); shell_path_for",
            WHOLE,
        ),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, clause);
    }

    let check = |scan: &Scan| {
        let stmts = scan.stmts();
        let look = "let look = tokio::task::spawn_blocking(own_codex_path);";
        let limited = "let looked = tokio::time::timeout(PATH_LOOK_LIMIT, look).await;";
        let answer = "looked.ok()?.ok()?";
        let elsewhere = "if !cfg!(windows) { return None; }";
        let asked = stmts.iter().nth(1);
        first_failing(&[
            (stmts.expect_first().is(elsewhere), WINDOWS),
            (stmts.len() == 4, WHOLE),
            (
                asked.is_some_and(|stmt| stmt.is(look))
                    && stmts.last().is_some_and(|stmt| stmt.is(answer)),
                ASIDE,
            ),
            (stmts.filter(|stmt| stmt.is(limited)).len() == 1, LIMITED),
        ])
    };
    let scan = Scan::of_fn("launch.rs", source, "look_up_codex_path");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to, clause) in [
        (
            "tokio::task::spawn_blocking(own_codex_path)",
            "std::future::ready(Ok::<_, ()>(own_codex_path()))",
            ASIDE,
        ),
        ("looked.ok()?.ok()?", "looked.ok()?.unwrap()", ASIDE),
        (
            "tokio::time::timeout(PATH_LOOK_LIMIT, look).await",
            "Ok::<_, ()>(look.await)",
            LIMITED,
        ),
        ("PATH_LOOK_LIMIT", "SANDBOX_EXIT_GRACE", LIMITED),
        ("let look", "return own_codex_path(); let look", WHOLE),
        (
            "if !cfg!(windows) {\n        return None;\n    }",
            "",
            WINDOWS,
        ),
        ("!cfg!(windows)", "cfg!(windows)", WINDOWS),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, clause);
    }

    // The fn itself and the helper's mention of it.
    let check = |text: &str| {
        let named = Scan::file("launch.rs", text).idents("own_codex_path").len();
        first_failing(&[(named == 2, ONLY)])
    };
    assert_eq!(check(source), Ok(()));
    let elsewhere = source.replacen(
        "cwd, look_up_codex_path().await",
        "cwd, own_codex_path()",
        1,
    );
    assert_ne!(elsewhere, source);
    assert_eq!(check(&elsewhere), Err(ONLY.to_string()));

    let looked = "codex_path(&path, &|file| file.symlink_metadata().is_ok())";
    let check = |scan: &Scan| {
        let stmts = scan.stmts();
        let read = r#"let path = std::env::var("PATH").ok().filter(|_| cfg!(windows))?;"#;
        first_failing(&[
            (stmts.len() == 2, WHOLE),
            (stmts.expect_first().is(read), READ),
            (stmts.last().is_some_and(|stmt| stmt.is(looked)), LOOKED),
        ])
    };
    let scan = Scan::of_fn("launch.rs", source, "own_codex_path");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (from, to, clause) in [
        ("let path", "return None; let path", WHOLE),
        ("\"PATH\"", "\"PATHEXT\"", READ),
        (".filter(|_| cfg!(windows))", "", READ),
        ("cfg!(windows)", "!cfg!(windows)", READ),
        ("symlink_metadata", "metadata", LOOKED),
        (looked, "None", LOOKED),
    ] {
        flips(&check, &scan, &open.replacen(from, to, 1), to, clause);
    }
}

#[tokio::test]
async fn a_codex_that_never_answers_is_given_up_with_all_it_started() {
    use crate::proc_tree::test_support::{remove_when_free, Holder, HostShell, Keeps};
    #[cfg(windows)]
    let shell = HostShell::Cmd;
    #[cfg(unix)]
    let shell = HostShell::Sh;
    // On a busy computer the first limit can pass before the stand-in has started anything.
    for seconds in [3, 12, 40] {
        let dir = tempfile::Builder::new()
            .prefix("gd-codex-silent-")
            .tempdir()
            .unwrap();
        let holder = Holder::new(dir.path());
        let snippet = holder.launch_snippet(shell, Keeps::Neither);
        let launch = stand_in(dir.path(), "silent", snippet);
        let limit = Duration::from_secs(seconds);
        let asked = sandbox_setting(to_change(), &launch, limit, HANG_GUARD);
        let setting = tokio::time::timeout(limit + Duration::from_secs(20), asked).await;
        assert_eq!(setting.expect("it returns at its limit"), None);
        let started = holder.started();
        // The task that ends the process runs on this thread, so nothing here may block it.
        let deadline = Instant::now() + HANG_GUARD;
        while started && holder.alive() {
            assert!(Instant::now() < deadline, "what it started lives on");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let cleaned = tokio::task::spawn_blocking(move || {
            drop(holder);
            remove_when_free(dir);
        });
        cleaned.await.unwrap();
        if started {
            return;
        }
    }
    panic!("the stand-in never started");
}

#[test]
fn codex_gets_a_temporary_folder_of_the_conversations_own() {
    let root = Folder::new("temp");
    assert_eq!(codex_temp(false, &root.0, ID).unwrap(), None);
    let one = codex_temp(true, &root.0, ID).unwrap().unwrap();
    let two = codex_temp(true, &root.0, "another").unwrap().unwrap();
    assert!(one.is_dir() && two.is_dir());
    assert!(!one.starts_with(&two) && !two.starts_with(&one));
    assert!(codex_temp(true, &root.0, "../up").is_err());
    let small = one.to_string_lossy().into_owned();
    let pair = [
        ("TEMP".to_string(), small.clone()),
        ("TMP".to_string(), small),
    ];
    let live = for_codex("codex".into(), Path::new("f"), None, Some(&one));
    assert_eq!(live.env, pair);
    let turn = per_turn("codex".into(), Path::new("f"), Some(&one));
    assert_eq!(turn.env, pair);
    let blocked = root.0.join("file");
    std::fs::write(&blocked, "x").unwrap();
    let error = message(codex_temp(true, &blocked, ID).unwrap_err());
    assert!(
        error.contains("temporary folder for Codex") && !error.contains("file"),
        "{error}"
    );
}

/// `launch` asks for the folder for Codex alone, before either driver's launch is built.
#[test]
fn only_codex_asks_for_that_folder() {
    let scan = crate::source_scan::Scan::of_fn("launch.rs", include_str!("../launch.rs"), "launch");
    let text = scan.text().split_whitespace().collect::<Vec<_>>().join(" ");
    let asked = "let temp = match kind { AgentKind::Codex => codex_temp(cfg!(windows), &local_data(app)?, id)?, _ => None, };";
    assert!(text.contains(asked), "{text}");
    assert!(text.find(asked) < text.find("per_turn("));
}

// ----------------------------------------------------------------- Antigravity

#[test]
fn antigravity_reads_from_an_empty_folder_and_edits_in_the_sessions() {
    let root = Folder::new("agy");
    let cwd = root.0.join("repo");
    let git = vec![PathBuf::from("their.gitconfig")];
    let prepare = |access, discarded| {
        let probe = crate::agy::no_git_entry;
        Antigravity::prepare(&root.0, ID, access, &cwd, git.clone(), probe, discarded)
    };
    let home = root.0.join("agy-session").join(ID).join("home");
    let rules = home.join(".gemini/antigravity-cli/settings.json");
    let deny = crate::agy::agy_settings_json(crate::agy::AgyAccess::RepoRead);
    for access in [Access::Research, Access::Plan] {
        let launch = prepare(access, false).unwrap().launch("agy".into());
        assert_eq!(std::fs::read_to_string(&rules).unwrap(), deny);
        let names: Vec<&str> = launch.env.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, ["HOME", "USERPROFILE"]);
        assert!(launch.env.iter().all(|(_, value)| Path::new(value) == home));
        assert!(launch.args.is_empty() && !launch.cwd.starts_with(&cwd));
        assert_eq!(std::fs::read_dir(&launch.cwd).unwrap().count(), 0, "empty");
    }
    std::fs::write(&rules, r#"{"permissions":{"allow":["command(*)"]}}"#).unwrap();
    let launch = prepare(Access::Edit, false).unwrap().launch("agy".into());
    assert!(!rules.exists(), "no rule of an earlier session is left");
    assert_eq!(launch.cwd, cwd);
    let config = (
        "GIT_CONFIG_GLOBAL".to_string(),
        "their.gitconfig".to_string(),
    );
    assert_eq!(launch.env[2], config);
    let error = message(prepare(Access::Edit, true).err().unwrap());
    assert_eq!(error, "This session was discarded.");
}

#[test]
fn antigravity_never_reads_from_inside_a_repository() {
    let root = Folder::new("agy-git");
    std::fs::create_dir(root.0.join(".git")).unwrap();
    let probe = crate::agy::git_entry_on_disk;
    let place = Antigravity::prepare(
        &root.0,
        ID,
        Access::Plan,
        Path::new("r"),
        vec![],
        probe,
        false,
    );
    assert!(message(place.err().unwrap()).starts_with("GitDesktop couldn't prepare"));
}

// ------------------------------------------------------------------- versions

struct Clock(Instant);

impl Clock {
    fn at(&self, seconds: u64) -> impl Fn() -> Instant + '_ {
        move || self.0 + Duration::from_secs(seconds)
    }
}

#[tokio::test]
async fn a_version_is_kept_for_a_minute_and_its_file() {
    let folder = Folder::new("version");
    let program = folder.0.join("codex");
    std::fs::write(&program, "1").unwrap();
    let (versions, asked, clock) = (Versions::new(), AtomicUsize::new(0), Clock(Instant::now()));
    let ask = || async {
        let nth = asked.fetch_add(1, Ordering::SeqCst);
        Ok(format!("codex-cli {nth}"))
    };
    assert_eq!(versions.known(AgentKind::Codex), None);
    let read = |at: u64| versions.read(AgentKind::Codex, &program, clock.at(at), ask);
    assert_eq!(read(0).await.unwrap(), "codex-cli 0");
    assert_eq!(read(59).await.unwrap(), "codex-cli 0");
    assert_eq!(read(60).await.unwrap(), "codex-cli 1");
    std::fs::write(&program, "longer").unwrap();
    assert_eq!(
        versions.known(AgentKind::Codex),
        None,
        "another file stands there"
    );
    assert_eq!(read(61).await.unwrap(), "codex-cli 2");
    assert_eq!(
        versions.known(AgentKind::Codex).as_deref(),
        Some("codex-cli 2")
    );
    assert_eq!(versions.known(AgentKind::Claude), None);
    // A turn that would run another program goes by no version of this one.
    let other = folder.0.join("other");
    std::fs::write(&other, "longer").unwrap();
    for (program, version) in [
        (program.as_path(), Some("codex-cli 2")),
        (other.as_path(), None),
        (Path::new(""), None),
    ] {
        let known = versions.known_of(AgentKind::Codex, Some(program));
        assert_eq!(known.as_deref(), version, "{program:?}");
    }
    assert_eq!(asked.load(Ordering::SeqCst), 3, "knowing starts nothing");
}

#[tokio::test]
async fn ten_callers_start_one_version_check() {
    let folder = Folder::new("ten");
    let program = folder.0.join("codex");
    std::fs::write(&program, "1").unwrap();
    let versions = Arc::new(Versions::new());
    let asked = Arc::new(AtomicUsize::new(0));
    let callers: Vec<_> = (0..10)
        .map(|_| {
            let (versions, asked, program) = (versions.clone(), asked.clone(), program.clone());
            tokio::spawn(async move {
                let ask = || async {
                    asked.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    Ok("codex-cli 9".to_string())
                };
                versions
                    .read(AgentKind::Codex, &program, Instant::now, ask)
                    .await
            })
        })
        .collect();
    for caller in callers {
        assert_eq!(caller.await.unwrap().unwrap(), "codex-cli 9");
    }
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_failed_version_check_is_an_error_and_not_kept() {
    let folder = Folder::new("failed");
    let program = folder.0.join("codex");
    std::fs::write(&program, "1").unwrap();
    let versions = Versions::new();
    let failing = || async { Err(version_unread(AgentKind::Codex)) };
    let error = versions
        .read(AgentKind::Codex, &program, Instant::now, failing)
        .await;
    assert_eq!(
        message(error.unwrap_err()),
        "Couldn't read Codex's version. Try again."
    );
    assert_eq!(versions.known(AgentKind::Codex), None);
    let working = || async { Ok("codex-cli 1".to_string()) };
    let next = versions
        .read(AgentKind::Codex, &program, Instant::now, working)
        .await;
    assert_eq!(next.unwrap(), "codex-cli 1");

    let printed = |code, stdout: &str| printed_version(exited(code, stdout));
    assert_eq!(
        printed(0, " 2.1.311 (Claude Code)\r\n").as_deref(),
        Some("2.1.311 (Claude Code)")
    );
    assert_eq!(printed(1, "2.1.311"), None);
    assert_eq!(printed(0, " \n"), None);
    assert_eq!(printed_version(Ok(Captured::TimedOut)), None);
}

// ------------------------------------------------------- what an agent could do

const LIVE: [(Agent, &str, &str); 3] = [
    (
        Agent::Claude,
        "2.1.311 (Claude Code)",
        "1.0.0 (Claude Code)",
    ),
    (Agent::Codex, "codex-cli 0.177.4", "codex-cli 0.100.0"),
    (
        Agent::Copilot,
        "GitHub Copilot CLI 1.0.105.",
        "GitHub Copilot CLI 0.9.0.",
    ),
];

#[test]
fn preview_and_the_one_shot_connection_say_the_same() {
    for (agent, _, old) in LIVE {
        let access = Access::Edit;
        let driver = driver_for(agent, Isolation::Host, access, false).unwrap();
        let module = module_preview(driver, agent, Some(old), access, Asker::Page).unwrap();
        assert!(!module.live, "{agent:?}");
        let preview = abilities(driver, agent, false, access, Some(old), Asker::Page);
        let opened = one_shot_abilities_from(agent, false, access, Some(old));
        assert_eq!(preview, opened, "{agent:?}");
        let live = &preview.notes[0];
        assert_eq!(live.feature, "live");
        assert_eq!(Some(&live.text), why_not_live(module).as_ref(), "{agent:?}");
    }
}

/// The form and the open session both hand the version on.
#[test]
fn an_opencode_that_only_reads_is_told_apart_by_its_version() {
    for (version, says) in [("1.19.6", true), ("opencode v2.6.5", false)] {
        let agent = Agent::Opencode;
        let driver = driver_for(agent, Isolation::Host, Access::Plan, false).unwrap();
        let form = abilities(
            driver,
            agent,
            false,
            Access::Plan,
            Some(version),
            Asker::Page,
        );
        let opened = one_shot_abilities_from(agent, false, Access::Plan, Some(version));
        for can in [form, opened] {
            assert!(!can.live, "{version}");
            let has_note = can.notes.iter().any(|note| note.feature == "plan");
            assert_eq!(has_note, says, "{version}");
        }
    }
}

#[test]
fn a_cli_new_enough_that_didnt_start_live_says_so() {
    for (agent, new, _) in LIVE {
        for version in [Some(new), None] {
            let opened = one_shot_abilities_from(agent, false, Access::Edit, version);
            let why = format!(
                "{} didn't start a live session, so it runs one turn at a time.",
                one_shot::name_of(agent)
            );
            assert_eq!(opened.notes[0].text, why);
        }
        let driver = driver_for(agent, Isolation::Host, Access::Edit, false).unwrap();
        assert!(
            abilities(driver, agent, false, Access::Edit, Some(new), Asker::Page).live,
            "{agent:?}"
        );
        let inside = one_shot_abilities_from(agent, true, Access::Edit, Some(new));
        assert!(inside.notes[0].text.ends_with("in a container."));
    }
    let inside = one_shot_abilities_from(Agent::Copilot, true, Access::Plan, None);
    let preview = abilities(
        DriverKind::OneShot,
        Agent::Copilot,
        true,
        Access::Plan,
        None,
        Asker::Page,
    );
    assert_eq!(inside, preview);
}

#[tokio::test]
async fn known_answers_only_from_what_was_read() {
    let folder = Folder::new("known");
    let program = folder.0.join("claude");
    std::fs::write(&program, "1").unwrap();
    let versions = Versions::new();
    let known = |agent, isolation, access| known_from(&versions, agent, isolation, access);
    assert!(known(Agent::Claude, Isolation::Host, Access::Edit).is_none());
    let inside = known(Agent::Claude, Isolation::Container, Access::Edit).unwrap();
    assert_eq!(inside.interrupt, Interrupt::Kill);
    assert!(known(Agent::Copilot, Isolation::Host, Access::Plan).is_none());
    assert!(known(Agent::Antigravity, Isolation::Container, Access::Plan).is_none());
    let version = "2.8.1 (Claude Code)";
    let ask = || async { Ok(version.to_string()) };
    versions
        .read(AgentKind::Claude, &program, Instant::now, ask)
        .await
        .unwrap();
    for reads in [Access::Research, Access::Plan] {
        assert!(known(Agent::Claude, Isolation::Host, reads).unwrap().live);
    }
    let editing = || known(Agent::Claude, Isolation::Host, Access::Edit);
    assert!(editing().is_none(), "nobody asked about its models");
    claude::auto_unread(version);
    let can = editing().expect("a failure is remembered");
    assert!(can.live && can.permissions.contains(&Permission::Auto));
}

/// The page offers what is known, and the engine refuses only what is known: its gates run for
/// sessions already at Auto.
#[tokio::test]
async fn auto_is_offered_as_the_look_at_claudes_models_allows() {
    let folder = Folder::new("look");
    let told = |version: &str| {
        [Asker::Page, Asker::Engine].map(|asker| {
            let (driver, access) = (DriverKind::Claude, Access::Edit);
            let can = abilities(driver, Agent::Claude, false, access, Some(version), asker);
            let note = can.notes.into_iter().find(|note| note.feature == "auto");
            let offers = can.permissions.contains(&Permission::Auto);
            (
                offers,
                can.auto_models,
                can.auto_pending,
                note.map(|n| n.text),
            )
        })
    };
    let look = |kind: &str, root: PathBuf, version: &'static str, wait| {
        let launch = look_launch(kind, &folder.0);
        ask_about_auto(launch, Some(root), version, wait)
    };
    let hasnt = Some("GitDesktop doesn't know yet whether Claude can run at Auto here.");
    let passes = (true, None, false, hasnt.map(String::from));
    let page = |pending: bool, words: &str| (false, None, pending, Some(words.to_string()));

    let root = folder.0.join("claude-ask");
    look("slow", root.clone(), "2.8.2", Duration::ZERO).await;
    let still = "GitDesktop is still checking whether Claude can run at Auto here.";
    assert_eq!(told("2.8.2"), [page(true, still), passes.clone()]);
    let second = folder.0.join("second");
    look("slow", second.clone(), "2.8.2", Duration::ZERO).await;
    assert!(!second.exists(), "it only waits for the look that runs");
    std::fs::write(folder.0.join("go"), "").unwrap();
    look("slow", root.clone(), "2.8.2", HANG_GUARD).await;
    let answered = (true, Some(vec!["default".to_string()]), false, None);
    assert_eq!(told("2.8.2"), [answered.clone(), answered]);
    let gone = async {
        while std::fs::read_dir(&root).unwrap().next().is_some() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let gone = tokio::time::timeout(HANG_GUARD, gone).await;
    gone.expect("the folder goes with the process");

    look("flag", root, "2.8.3", HANG_GUARD).await;
    // A folder that can't be made is a failed look.
    look("cli", folder.0.join("go"), "2.8.4", HANG_GUARD).await;
    let couldnt = "GitDesktop couldn't check whether Claude can run at Auto here.";
    for failed in ["2.8.3", "2.8.4"] {
        assert_eq!(
            told(failed),
            [page(false, couldnt), passes.clone()],
            "{failed}"
        );
    }
}

/// A look that starts clears up what killed ones left, and no other window's.
#[tokio::test]
async fn a_new_look_takes_old_empty_folders_away() {
    let folder = Folder::new("sweep");
    let root = folder.0.join("claude-ask");
    let old = SystemTime::now() - Duration::from_secs(660);
    let make = |name: &str, holds: bool, is_old: bool| {
        let made = root.join(name);
        std::fs::create_dir_all(&made).unwrap();
        if holds {
            std::fs::write(made.join("kept"), "").unwrap();
        }
        if is_old {
            backdate(&made, old);
        }
        made
    };
    let left = make("ask-left", false, true);
    let kept = [
        make("ask-new", false, false),
        make("ask-full", true, true),
        make("other", false, true),
    ];
    let launch = look_launch("cli", &folder.0);
    ask_about_auto(launch, Some(root), "2.8.6", HANG_GUARD).await;
    assert!(!left.exists());
    for one in kept {
        assert!(one.exists(), "{}", one.display());
    }
}

fn backdate(folder: &Path, to: SystemTime) {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_WRITE_ATTRIBUTES, and FILE_FLAG_BACKUP_SEMANTICS, which opening a directory
        // needs.
        options.access_mode(0x100).custom_flags(0x0200_0000);
    }
    #[cfg(unix)]
    options.read(true);
    options.open(folder).unwrap().set_modified(to).unwrap();
}

#[test]
fn only_a_claude_that_edits_on_the_host_is_asked_about_its_models() {
    for (agent, isolation, access, version, asks) in [
        (Agent::Claude, Isolation::Host, Access::Edit, "2.8.5", true),
        (
            Agent::Claude,
            Isolation::Host,
            Access::Research,
            "2.8.5",
            false,
        ),
        (Agent::Claude, Isolation::Host, Access::Plan, "2.8.5", false),
        (
            Agent::Claude,
            Isolation::Container,
            Access::Edit,
            "2.8.5",
            false,
        ),
        (
            Agent::Claude,
            Isolation::Host,
            Access::Edit,
            "2.1.295",
            false,
        ),
        (Agent::Codex, Isolation::Host, Access::Edit, "2.8.5", false),
    ] {
        let driver = driver_for(agent, isolation, access, false).unwrap();
        let case = format!("{agent:?} {isolation:?} {access:?} {version}");
        assert_eq!(needs_look(driver, version, access), asks, "{case}");
    }
    claude::auto_unread("2.8.5");
    let driver = DriverKind::Claude;
    assert!(!needs_look(driver, "2.8.5", Access::Edit), "it is known");
}

/// Every function of that name, labeled by its line. Exactly one of them is free, so a rename
/// leaves no row that checks only a method, or nothing.
fn fns_named(file: &str, source: &str, name: &str) -> Vec<crate::source_scan::Scan> {
    let indexed = crate::source_scan::index(file, source);
    let items = indexed.fns().iter().filter(|item| item.name == name);
    let items: Vec<_> = items.collect();
    let free = items.iter().filter(|item| item.top_level).count();
    assert_eq!(free, 1, "{file}: free functions named {name}");
    let lexed = indexed.lexed();
    let scan = |item: &&crate::source_scan::FnItem| {
        let line = lexed.line_starts().partition_point(|at| *at <= item.fn_at);
        crate::source_scan::Scan::of_item(&format!("{file}:{line}: {name}"), &indexed, item)
    };
    items.iter().map(scan).collect()
}

/// The one function of that name.
fn fn_named(file: &str, source: &str, name: &str) -> crate::source_scan::Scan {
    let mut scans = fns_named(file, source, name);
    assert_eq!(scans.len(), 1, "{file}: functions named {name}");
    scans.remove(0)
}

/// What answers at once starts no process: nothing in it asks.
#[test]
fn only_preview_starts_a_version_check() {
    use crate::source_scan::{
        appended, first_failing, flips, open_text, respell_first_callee, Scan,
    };
    const VERSION: &str = "its version checks";
    const READ: &str = "its reads of a version that may start one";
    const MODELS: &str = "its looks at the models";
    let asks = |scan: &Scan, times: usize| {
        first_failing(&[
            (scan.calls("ask_version").len() == times, VERSION),
            (scan.methods("read").len() == times, READ),
            (scan.calls("ask_about_auto").len() == times, MODELS),
        ])
    };
    let one_more = [
        ("ask_version(kind, &program)", VERSION),
        ("VERSIONS.read(kind, &program, now, ask)", READ),
        ("ask_about_auto(launch, None, version, LOOK_WAIT)", MODELS),
    ];
    let source = include_str!("../launch.rs");
    let holds_at = |scan: &Scan, times: usize| {
        let check = |scan: &Scan| asks(scan, times);
        assert_eq!(check(scan), Ok(()), "{}", scan.label());
        let open = open_text(scan);
        for (call, clause) in one_more {
            let mutant = appended(scan.label(), &open, call);
            flips(&check, scan, &mutant, call, clause);
        }
    };
    for name in ["known", "known_from", "one_shot_abilities", "abilities"] {
        for scan in fns_named("launch.rs", source, name) {
            holds_at(&scan, 0);
        }
    }

    let scan = fn_named("launch.rs", source, "preview_for");
    holds_at(&scan, 1);
    let check = |scan: &Scan| asks(scan, 1);
    let open = open_text(&scan);
    let without = |name: &str| respell_first_callee(scan.label(), &open, name, "other");
    for (mutant, what, clause) in [
        (without("ask_version"), "no version check", VERSION),
        (open.replacen(".read(", ".known(", 1), "no read", READ),
        (without("ask_about_auto"), "no look at the models", MODELS),
    ] {
        flips(&check, &scan, &mutant, what, clause);
    }
}

/// The engine's answer offers Auto before anybody knows, which the page must not.
#[test]
fn the_pages_command_asks_as_the_page() {
    use crate::source_scan::{
        appended, first_failing, flips, open_text, respell_first_callee, Scan,
    };
    const PAGE: &str = "one question as the page";
    const ENGINE: &str = "none as the engine";
    const ONCE: &str = "one question";
    const ASKER: &str = "who asks";
    let command = "agent_sessions_capabilities";
    let check = |scan: &Scan| {
        first_failing(&[
            (scan.calls("preview_for_page").len() == 1, PAGE),
            (scan.calls("preview").is_empty(), ENGINE),
        ])
    };
    let scan = fn_named("commands.rs", include_str!("../commands.rs"), command);
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    for (mutant, what, clause) in [
        (
            respell_first_callee(command, &open, "preview_for_page", "preview"),
            "the engine's in its place",
            PAGE,
        ),
        (
            appended(command, &open, "preview_for_page(agent, isolation, access)"),
            "the page's twice",
            PAGE,
        ),
        (
            appended(
                command,
                &open,
                "super::launch::preview(agent, isolation, access)",
            ),
            "the engine's beside it",
            ENGINE,
        ),
    ] {
        flips(&check, &scan, &mutant, what, clause);
    }

    let (page, engine) = ("Asker::Page", "Asker::Engine");
    for (name, asker, other) in [
        ("preview_for_page", page, engine),
        ("preview", engine, page),
    ] {
        let check = |scan: &Scan| {
            let calls = scan.calls("preview_for");
            let first = calls.first().and_then(|call| call.arg(0));
            first_failing(&[
                (calls.len() == 1, ONCE),
                (first.is_some_and(|first| first.is(asker)), ASKER),
            ])
        };
        let scan = fn_named("launch.rs", include_str!("../launch.rs"), name);
        assert_eq!(check(&scan), Ok(()), "{name}");
        let open = open_text(&scan);
        let again = format!("preview_for({asker}, agent, isolation, access)");
        for (mutant, what, clause) in [
            (appended(name, &open, &again), "a second question", ONCE),
            (
                respell_first_callee(name, &open, "preview_for", "known"),
                "no question",
                ONCE,
            ),
            (open.replacen(asker, other, 1), "the other asker", ASKER),
        ] {
            flips(&check, &scan, &mutant, what, clause);
        }
    }
}

// ------------------------------------------------------------------ cold start

#[cfg(debug_assertions)]
#[test]
fn a_cold_start_window_has_files_of_its_own() {
    let id = || Some("b2".to_string());
    assert_eq!(prefix(id(), false).as_deref(), Some("coldstart-b2-"));
    assert_eq!(prefix(id(), true).as_deref(), Some("coldstart-b2-"));
    assert_eq!(prefix(None, true).as_deref(), Some("coldstart-"));
    assert_eq!(prefix(None, false), None);
}

/// The engine awaits these inside a spawned task.
#[test]
fn what_the_engine_awaits_can_be_spawned() {
    fn sendable<T: Send>(_: T) {}
    fn check(app: &AppHandle, record: &SessionRecord, of: &Conversation, with: &TurnSettings) {
        sendable(launch(app, record, of, with, false));
        sendable(forget_conversation(app, &of.id));
        sendable(preview(record.agent, record.isolation, with.access));
        sendable(preview_for_page(
            record.agent,
            record.isolation,
            with.access,
        ));
    }
    let _ = check;
}

// ------------------------------------------------ one question for many callers

/// Three callers behind a program that hangs wait for it once.
#[tokio::test]
async fn those_who_waited_share_a_failure() {
    let gate = Arc::new(Gate::default());
    let (asked, reads) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let over = Arc::new(tokio::sync::Notify::new());
    let start = Instant::now();
    let ask = || {
        let (gate, asked) = (gate.clone(), asked.clone());
        let (reads, over) = (reads.clone(), over.clone());
        // Each look at the clock is a second later than the last.
        tokio::spawn(async move {
            let now = || start + Duration::from_secs(reads.fetch_add(1, Ordering::SeqCst) as u64);
            let hangs = || async {
                asked.fetch_add(1, Ordering::SeqCst);
                over.notified().await;
                Err::<String, _>(AppError::Command("It hangs.".into()))
            };
            gate.ask(&now, || None, hangs).await
        })
    };
    let callers = [ask(), ask(), ask()];
    while reads.load(Ordering::SeqCst) < 3 {
        tokio::task::yield_now().await;
    }
    over.notify_one();
    for caller in callers {
        let answer = tokio::time::timeout(Duration::from_secs(20), caller).await;
        let error = answer
            .expect("one wait for all three")
            .unwrap()
            .unwrap_err();
        assert_eq!(message(error), "It hangs.");
    }
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    // Whoever comes later asks anew.
    over.notify_one();
    assert!(ask().await.unwrap().is_err());
    assert_eq!(asked.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn copilots_list_is_kept_for_a_minute_by_folder_and_program() {
    let folder = Folder::new("lists");
    let program = folder.0.join("copilot");
    std::fs::write(&program, "1").unwrap();
    let (lists, asked) = (Lists(Mutex::default()), AtomicUsize::new(0));
    let files = [folder.0.join("mcp-config.json")];
    let clock = Clock(Instant::now());
    let ask = || async {
        let nth = asked.fetch_add(1, Ordering::SeqCst);
        Ok(vec![format!("server-{nth}")])
    };
    let (a, b) = (Path::new("a"), Path::new("b"));
    for (place, at, wanted) in [
        (Some(a), 0, "server-0"),
        (Some(a), 59, "server-0"),
        (Some(b), 59, "server-1"),
        (None, 59, "server-2"),
        (Some(a), 60, "server-3"),
        (None, 118, "server-2"),
    ] {
        let read = lists
            .read((place, &program, &files), clock.at(at), ask)
            .await;
        assert_eq!(read.unwrap(), [wanted], "{place:?} {at}");
    }
    std::fs::write(&program, "longer").unwrap();
    let read = lists
        .read((None, &program, &files), clock.at(118), ask)
        .await;
    assert_eq!(read.unwrap(), ["server-4"], "another program stands there");
    let failing = || async { Err(AppError::Command(LIST_UNREAD.into())) };
    let read = lists
        .read((None, &program, &files), clock.at(300), failing)
        .await;
    assert_eq!(message(read.unwrap_err()), LIST_UNREAD);
    let read = lists
        .read((None, &program, &files), clock.at(300), ask)
        .await;
    assert_eq!(read.unwrap(), ["server-5"], "a failure isn't kept");
    assert_eq!(lists.0.lock().unwrap().len(), 1, "old ones are dropped");
}

/// A server the user or a branch brought in since the last answer has to be switched off too.
#[tokio::test]
async fn a_changed_settings_file_makes_copilot_answer_anew() {
    let root = Folder::new("changed");
    let repo = root.0.join("repo");
    let below = repo.join("below");
    std::fs::create_dir_all(&below).unwrap();
    std::fs::create_dir(repo.join(".git")).unwrap();
    let program = root.0.join("copilot");
    std::fs::write(&program, "1").unwrap();
    let (lists, places) = (Lists(Mutex::default()), places(&root.0));
    let asked = AtomicUsize::new(0);
    let read = async |edits: bool| {
        let list = |_: PathBuf| async {
            asked.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        };
        let read = servers_in(&lists, &places, &below, edits, &program, list).await;
        read.unwrap();
        asked.load(Ordering::SeqCst)
    };
    assert_eq!((read(true).await, read(false).await), (1, 2));
    assert_eq!((read(true).await, read(false).await), (2, 2), "both kept");
    // Copilot looks for the repository's from its folder up to the root.
    std::fs::write(repo.join(".mcp.json"), "{}").unwrap();
    assert_eq!(
        (read(false).await, read(true).await),
        (2, 3),
        "only at Edit"
    );
    std::fs::write(repo.join(".mcp.json"), "{ }").unwrap();
    assert_eq!((read(true).await, read(true).await), (4, 4));
    let users = places.copilots_settings();
    assert_eq!(users.len(), 3, "{users:?}");
    std::fs::create_dir_all(users[0].parent().unwrap()).unwrap();
    std::fs::write(&users[0], "{}").unwrap();
    assert_eq!((read(true).await, read(false).await), (5, 6));
}

/// An answer from an empty folder would let a trusted repository's own servers start at Edit.
#[tokio::test]
async fn copilot_is_asked_for_its_servers_where_the_session_starts() {
    let root = Folder::new("asked");
    let repo = root.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let program = root.0.join("copilot");
    std::fs::write(&program, "1").unwrap();
    let (lists, places) = (Lists(Mutex::default()), places(&root.0));
    let asked = Mutex::new(Vec::new());
    let list = |folder: PathBuf| {
        let empty = std::fs::read_dir(&folder).unwrap().next().is_none();
        asked.lock().unwrap().push((folder.clone(), empty));
        async move { Ok(vec![folder.display().to_string()]) }
    };
    for access in [Access::Edit, Access::Plan, Access::Research, Access::Edit] {
        let edits = access == Access::Edit;
        let read = servers_in(&lists, &places, &repo, edits, &program, list).await;
        let from_repo = read.unwrap() == [repo.display().to_string()];
        assert_eq!(from_repo, access == Access::Edit, "{access:?}");
    }
    let asked = asked.into_inner().unwrap();
    assert_eq!(asked.len(), 2, "one answer serves all that read");
    assert_eq!(asked[0].0, repo);
    let (away, empty) = &asked[1];
    assert!(*empty && away.starts_with(root.0.join("data")));
    assert!(!away.exists(), "gone with the question");
}

// ------------------------------------------------------- which line is the version

#[test]
fn a_version_is_read_past_a_wrappers_lines_or_not_at_all() {
    let driver = |agent| driver_for(agent, Isolation::Host, Access::Edit, false).unwrap();
    for (agent, new, old) in LIVE {
        let kind = kind_of(agent).unwrap();
        for text in [
            new.to_string(),
            format!("Now using node v22.3.1\n{new}\n"),
            format!("{new}\nUpdate available: 99.0.0"),
            format!("Welcome!\n  {new}"),
        ] {
            let line = version_line(kind, &text).unwrap_or_else(|| panic!("{text:?}"));
            let live = module_preview(driver(agent), agent, Some(&line), Access::Edit, Asker::Page);
            assert!(live.unwrap().live, "{agent:?} {text:?} -> {line:?}");
        }
        let line = version_line(kind, old).unwrap();
        let live = module_preview(driver(agent), agent, Some(&line), Access::Edit, Asker::Page);
        assert!(!live.unwrap().live, "too old stays too old");
        for text in ["", "Welcome!", "version two", "1.2", "a 1.2.3\nb 4.5.6"] {
            assert_eq!(version_line(kind, text), None, "{agent:?} {text:?}");
        }
    }
    let bare = version_line(AgentKind::Claude, "claude v2.1.400").unwrap();
    assert_eq!(bare, "2.1.400");
}

/// What can't be read is an error for every agent, and never kept as a version.
#[test]
fn every_version_goes_through_that_reading() {
    use crate::source_scan::{first_failing, flips, open_text, Scan};
    const READ: &str = "the line that names it, else no answer";
    let check = |scan: &Scan| {
        let read = scan.calls("version_line");
        first_failing(&[(
            read.len() == 1 && read.expect_one().args_are(&["kind", "&text"]),
            READ,
        )])
    };
    let scan = Scan::of_fn("launch.rs", include_str!("../launch.rs"), "ask_version");
    assert_eq!(check(&scan), Ok(()));
    let open = open_text(&scan);
    let mutant = open.replacen("version_line(kind, &text)", "Some(text)", 1);
    assert_ne!(mutant, open);
    flips(&check, &scan, &mutant, "any text", READ);
}
