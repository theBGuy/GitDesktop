//! The way from an agent's helper (`mcp_server::agents`) into the app: a port on the loopback
//! address that takes one call per connection from whoever shows the key of a session.
//!
//! The key says which session calls, and nothing of what the user allowed. It lies in the CLI's
//! MCP file and in the helper's environment, where every program of this user can read it, so
//! whoever answers a call checks that first. Port and keys are this process's own: two
//! GitDesktops that run at once turn each other's helpers away.

use std::collections::{HashMap, VecDeque};
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore};
use tokio::task::{AbortHandle, JoinSet};

use super::asks_text;
use super::contract::AGENTS_ID;
use super::driver::ResolvedMcp;
use super::redact::filled_in;
use crate::error::{AppError, AppResult};
use crate::mcp::{KeyValue, McpServerSpec};

/// What the agents see before the names of the two tools.
pub(super) const SERVER_NAME: &str = "other-agents";

/// The program's argument that makes it the helper, and where that finds its way back here.
pub(crate) const HELPER_ARG: &str = "agents";
pub(crate) const PORT_ENV: &str = "GD_AGENTS_PORT";
pub(crate) const KEY_ENV: &str = "GD_AGENTS_KEY";

pub(crate) const PROTOCOL: u32 = 1;

/// A call, with the end of its line.
const LINE_BYTES: u64 = 16 * 1024;
/// How long a caller has for it.
const PATIENCE: Duration = Duration::from_secs(5);

/// Connections that haven't shown a key yet. One more ends the oldest of them, so another
/// account of this computer can't keep the calls out by holding them all.
const STRANGERS: usize = 8;
/// Calls of one session that wait for an answer.
const CALLS_OF_ONE: usize = 8;

/// One line of JSON. No `Debug`: it holds the key.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Line {
    pub v: u32,
    pub key: String,
    pub tool: String,
    pub input: Value,
}

/// The line that comes back: what the agent reads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Answer {
    pub text: String,
    pub failed: bool,
}

impl Answer {
    pub fn said(text: String) -> Self {
        Self {
            text,
            failed: false,
        }
    }

    pub fn refused(why: impl Into<String>) -> Self {
        Self {
            text: why.into(),
            failed: true,
        }
    }
}

#[derive(Debug, PartialEq)]
pub(super) struct Call {
    pub tool: String,
    pub input: Value,
}

/// A call for whoever answers. The caller may be gone by then, which `reply` says when it is
/// used.
pub(super) struct Asked {
    pub session_id: String,
    pub call: Call,
    pub reply: oneshot::Sender<Answer>,
}

/// 244 random bits from the operating system. No `Debug`, `Display` or `Serialize`.
struct Key(String);

impl Key {
    fn new() -> Self {
        let half = || uuid::Uuid::new_v4().simple().to_string();
        Self(half() + &half())
    }
}

type Hash = [u8; 32];

/// Keys are compared by this, so the time it takes says nothing of them.
fn hash_of(key: &str) -> Hash {
    Sha256::digest(key.as_bytes()).into()
}

struct Caller {
    key: Key,
    hash: Hash,
    places: Arc<Semaphore>,
}

/// Ends the listener, and every connection it took, when it is dropped.
struct Listening {
    port: u16,
    task: AbortHandle,
}

impl Drop for Listening {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
struct State {
    /// By session id.
    callers: HashMap<String, Caller>,
    /// There while the door is open.
    calls: Option<mpsc::UnboundedSender<Asked>>,
    listening: Option<Listening>,
}

/// Shut until `open`, and without a port until a session needs one.
#[derive(Clone)]
pub(crate) struct Door {
    state: Arc<Mutex<State>>,
    patience: Duration,
}

impl Default for Door {
    fn default() -> Self {
        Self {
            state: Arc::default(),
            patience: PATIENCE,
        }
    }
}

impl Door {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The calls from now on, until `close`. `None` = it is open, and somebody has them.
    pub(super) fn open(&self) -> Option<mpsc::UnboundedReceiver<Asked>> {
        let mut state = self.state();
        if state.calls.is_some() {
            return None;
        }
        let (sender, calls) = mpsc::unbounded_channel();
        state.calls = Some(sender);
        Some(calls)
    }

    /// Ends every connection. The keys stay, for when it opens again.
    pub(super) fn close(&self) {
        let mut state = self.state();
        state.calls = None;
        state.listening = None;
    }

    /// The server that lets the session's agent ask. It is the same every turn while the door
    /// stays open: with a new key or port each turn would need a new connection.
    pub(super) fn server_for(&self, session_id: &str) -> AppResult<ResolvedMcp> {
        let program = std::env::current_exe().map_err(shut)?;
        let mut state = self.state();
        if state.calls.is_none() {
            return Err(shut("GitDesktop is closing"));
        }
        let port = match &state.listening {
            Some(listening) => listening.port,
            None => {
                let listening = self.listen().map_err(shut)?;
                state.listening.insert(listening).port
            }
        };
        let caller = state.callers.entry(session_id.to_owned());
        let caller = caller.or_insert_with(|| {
            let key = Key::new();
            Caller {
                hash: hash_of(&key.0),
                key,
                places: Arc::new(Semaphore::new(CALLS_OF_ONE)),
            }
        });
        let pair = |key: &str, value: String| KeyValue {
            key: key.into(),
            value,
        };
        Ok(ResolvedMcp(McpServerSpec {
            id: AGENTS_ID.into(),
            name: SERVER_NAME.into(),
            transport: "stdio".into(),
            command: program.to_string_lossy().into_owned(),
            args: vec![HELPER_ARG.into()],
            env: vec![
                pair(PORT_ENV, port.to_string()),
                pair(KEY_ENV, caller.key.0.clone()),
            ],
            url: String::new(),
            headers: Vec::new(),
            secret_keys: vec![filled_in(KEY_ENV)],
        }))
    }

    /// The session is gone, and its key with it.
    pub(super) fn forget(&self, session_id: &str) {
        self.state().callers.remove(session_id);
    }

    fn listen(&self) -> std::io::Result<Listening> {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let listener = TcpListener::from_std(listener)?;
        let task = tokio::spawn(take_calls(listener, self.clone())).abort_handle();
        Ok(Listening { port, task })
    }

    /// Whose call `line` is, with one of the session's places. `None` = nobody's.
    fn admit(&self, line: &[u8]) -> Option<Admitted> {
        let Line {
            v,
            key,
            tool,
            input,
        } = serde_json::from_slice(line).ok()?;
        if v != PROTOCOL {
            return None;
        }
        let hash = hash_of(&key);
        let state = self.state();
        let mut callers = state.callers.iter();
        let (session_id, caller) = callers.find(|(_, caller)| caller.hash == hash)?;
        let Ok(place) = Arc::clone(&caller.places).try_acquire_owned() else {
            return Some(Admitted::NoPlace);
        };
        let (reply, answer) = oneshot::channel();
        let asked = Asked {
            session_id: session_id.clone(),
            call: Call { tool, input },
            reply,
        };
        state.calls.as_ref()?.send(asked).ok()?;
        Some(Admitted::Waits(answer, place))
    }
}

/// A good key with too many calls that wait, or a call that somebody answers.
enum Admitted {
    NoPlace,
    Waits(oneshot::Receiver<Answer>, OwnedSemaphorePermit),
}

fn shut(why: impl std::fmt::Display) -> AppError {
    AppError::Command(format!(
        "This session's agent can't ask other agents right now, so this turn didn't start. Try again, or leave out \"Other agents\" under Tools. ({why})"
    ))
}

async fn take_calls(listener: TcpListener, door: Door) {
    let mut connections = JoinSet::new();
    let mut strangers: VecDeque<oneshot::Sender<()>> = VecDeque::new();
    loop {
        let stream = tokio::select! {
            taken = listener.accept() => match taken {
                Ok((stream, _)) => stream,
                Err(_) => {
                    // Too many open files, for one. It would come back at once without an end.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            Some(_) = connections.join_next() => continue,
        };
        strangers.retain(|stranger| !stranger.is_closed());
        if strangers.len() == STRANGERS {
            strangers.pop_front();
        }
        let (stranger, is_out) = oneshot::channel();
        strangers.push_back(stranger);
        connections.spawn(serve(stream, door.clone(), is_out));
    }
}

/// One connection. Whoever isn't let in gets no word: it needn't learn what this is.
async fn serve(mut stream: TcpStream, door: Door, is_out: oneshot::Receiver<()>) {
    let line = tokio::select! {
        biased;
        line = tokio::time::timeout(door.patience, first_line(&mut stream)) => line,
        _ = is_out => return,
    };
    let Ok(Some(line)) = line else {
        return;
    };
    let answer = match door.admit(&line) {
        None => return,
        Some(Admitted::NoPlace) => Answer::refused(asks_text::TOO_MANY_CALLS),
        Some(Admitted::Waits(answer, _place)) => tokio::select! {
            biased;
            answer = answer => match answer {
                Ok(answer) => answer,
                Err(_) => return,
            },
            // A caller has nothing more to say, so whatever comes is its end.
            _ = stream.read_u8() => return,
        },
    };
    if let Ok(mut line) = serde_json::to_vec(&answer) {
        line.push(b'\n');
        let _ = stream.write_all(&line).await;
        let _ = stream.shutdown().await;
    }
}

/// `None` = it is too long, has no end, or more follows.
async fn first_line(stream: &mut TcpStream) -> Option<Vec<u8>> {
    let mut reader = BufReader::new(stream.take(LINE_BYTES));
    let mut line = Vec::new();
    reader.read_until(b'\n', &mut line).await.ok()?;
    let is_all = line.ends_with(b"\n") && reader.buffer().is_empty();
    is_all.then_some(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::redact::{redact, Part, Secrets};
    use serde_json::json;
    use tokio::sync::mpsc::UnboundedReceiver;

    /// Only a test that hangs gets here.
    const HANG_GUARD: Duration = Duration::from_secs(60);

    async fn guarded<T>(what: &str, work: impl std::future::Future<Output = T>) -> T {
        match tokio::time::timeout(HANG_GUARD, work).await {
            Ok(done) => done,
            Err(_) => panic!("{what} never came"),
        }
    }

    fn way(server: &ResolvedMcp) -> (u16, String) {
        let env = &server.0.env;
        assert_eq!([&*env[0].key, &*env[1].key], [PORT_ENV, KEY_ENV]);
        (env[0].value.parse().unwrap(), env[1].value.clone())
    }

    fn line(v: u32, key: &str, task: &str) -> Vec<u8> {
        let line = json!({ "v": v, "key": key, "tool": "ask_agent", "input": { "task": task } });
        (line.to_string() + "\n").into_bytes()
    }

    async fn connected(port: u16) -> TcpStream {
        let made = TcpStream::connect((Ipv4Addr::LOCALHOST, port));
        guarded("a connection", made).await.unwrap()
    }

    /// All that comes back until the end. A connection that is torn off had nothing to say.
    async fn heard(mut stream: TcpStream) -> String {
        let mut text = String::new();
        let _ = guarded("the end", stream.read_to_string(&mut text)).await;
        text
    }

    async fn sent(port: u16, bytes: &[u8]) -> TcpStream {
        let mut stream = connected(port).await;
        // The door may be done with it before all of it is there.
        let _ = stream.write_all(bytes).await;
        stream
    }

    async fn next(calls: &mut UnboundedReceiver<Asked>) -> Asked {
        guarded("a call", calls.recv()).await.expect("it is open")
    }

    fn fine(text: &str) -> Answer {
        Answer {
            text: text.into(),
            failed: false,
        }
    }

    #[tokio::test]
    async fn a_key_reaches_its_own_session_and_gets_the_answer() {
        let door = Door::default();
        let mut calls = door.open().unwrap();
        let (port, one) = way(&door.server_for("one").unwrap());
        let (same, two) = way(&door.server_for("two").unwrap());
        assert_eq!(port, same, "one listener for all");
        assert!(one != two && one.len() == 64);
        for (key, session_id) in [(&two, "two"), (&one, "one")] {
            let stream = sent(port, &line(1, key, "look\nhere")).await;
            let asked = next(&mut calls).await;
            assert_eq!(asked.session_id, session_id);
            let call = Call {
                tool: "ask_agent".into(),
                input: json!({ "task": "look\nhere" }),
            };
            assert_eq!(asked.call, call);
            asked.reply.send(fine("a\nb")).unwrap();
            let answer = heard(stream).await;
            assert_eq!(answer, "{\"text\":\"a\\nb\",\"failed\":false}\n");
        }
    }

    #[tokio::test]
    async fn whoever_shows_no_key_is_sent_away_without_a_word() {
        let door = Door::default();
        let mut calls = door.open().unwrap();
        let (port, key) = way(&door.server_for("one").unwrap());
        // As from another GitDesktop that runs beside this one.
        let other = Door::default();
        let _open = other.open().unwrap();
        let (elsewhere, foreign) = way(&other.server_for("one").unwrap());
        assert_ne!(port, elsewhere);

        let good = line(1, &key, "x");
        let extra = json!({ "v": 1, "key": key, "tool": "t", "input": 1, "more": 1 }).to_string();
        let long = line(1, &key, &"x".repeat(17 * 1024));
        let http = [b"POST / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", &*good].concat();
        for (what, bytes) in [
            ("another GitDesktop's key", line(1, &foreign, "x")),
            ("no key", line(1, "", "x")),
            ("a part of the key", line(1, &key[..63], "x")),
            ("another version", line(2, &key, "x")),
            ("a field too many", (extra + "\n").into_bytes()),
            ("a web page", http),
            ("a line that is too long", long),
            ("two lines", [&*good, &*good].concat()),
            ("nothing", b"\n".to_vec()),
            ("no text", vec![0xff, b'\n']),
        ] {
            assert_eq!(heard(sent(port, &bytes).await).await, "", "{what}");
            assert!(calls.try_recv().is_err(), "{what} called");
        }
        let stream = sent(port, &good).await;
        next(&mut calls).await.reply.send(fine("ok")).unwrap();
        assert!(heard(stream).await.contains("ok"));
    }

    #[tokio::test]
    async fn a_line_without_an_end_is_not_waited_for() {
        let door = Door {
            patience: Duration::from_millis(50),
            ..Door::default()
        };
        let mut calls = door.open().unwrap();
        let (port, key) = way(&door.server_for("one").unwrap());
        let mut good = line(1, &key, "x");
        good.pop();
        assert_eq!(heard(sent(port, &good).await).await, "");
        assert_eq!(heard(connected(port).await).await, "");
        assert!(calls.try_recv().is_err());
    }

    #[tokio::test]
    async fn silent_connections_keep_no_call_out() {
        let door = Door {
            patience: HANG_GUARD * 2,
            ..Door::default()
        };
        let mut calls = door.open().unwrap();
        let (port, key) = way(&door.server_for("one").unwrap());
        let mut silent = Vec::new();
        for _ in 0..40 {
            silent.push(connected(port).await);
        }
        let stream = sent(port, &line(1, &key, "x")).await;
        next(&mut calls).await.reply.send(fine("ok")).unwrap();
        assert!(heard(stream).await.contains("ok"));
        // The oldest went, and the last ones may still speak.
        assert_eq!(heard(silent.remove(0)).await, "");
        let mut last = silent.pop().unwrap();
        last.write_all(&line(1, &key, "y")).await.unwrap();
        next(&mut calls).await.reply.send(fine("late")).unwrap();
        assert!(heard(last).await.contains("late"));
    }

    #[tokio::test]
    async fn a_session_has_so_many_calls_and_takes_none_of_anothers() {
        let door = Door::default();
        let mut calls = door.open().unwrap();
        let (port, one) = way(&door.server_for("one").unwrap());
        let (_, two) = way(&door.server_for("two").unwrap());
        let mut waiting = Vec::new();
        for _ in 0..CALLS_OF_ONE {
            let stream = sent(port, &line(1, &one, "x")).await;
            waiting.push((stream, next(&mut calls).await));
        }
        let refused = heard(sent(port, &line(1, &one, "x")).await).await;
        let refused: Answer = serde_json::from_str(&refused).unwrap();
        assert_eq!(refused, Answer::refused(asks_text::TOO_MANY_CALLS));
        assert!(calls.try_recv().is_err());

        let _other = sent(port, &line(1, &two, "x")).await;
        assert_eq!(next(&mut calls).await.session_id, "two");

        // One that hangs up gives its place back, and nobody has to answer it.
        let (stream, mut asked) = waiting.pop().unwrap();
        drop(stream);
        guarded("its end", asked.reply.closed()).await;
        let _again = sent(port, &line(1, &one, "again")).await;
        let again = next(&mut calls).await;
        assert_eq!(again.call.input, json!({ "task": "again" }));
    }

    #[tokio::test]
    async fn a_session_keeps_its_server_until_it_is_gone() {
        let door = Door::default();
        let mut calls = door.open().unwrap();
        let first = door.server_for("one").unwrap();
        assert_eq!(first, door.server_for("one").unwrap());
        let spec = &first.0;
        assert_eq!(
            (&*spec.id, &*spec.name, &*spec.transport, &spec.args[..]),
            (AGENTS_ID, "other-agents", "stdio", &["agents".into()][..])
        );
        let program = std::env::current_exe().unwrap();
        assert_eq!(spec.command, program.to_string_lossy());
        // Marked as secret, not only named like one.
        assert_eq!(spec.secret_keys, [filled_in(KEY_ENV)]);
        // Reads no keychain: the secret is filled in.
        crate::mcp::validate_specs(std::slice::from_ref(spec)).unwrap();

        let (port, key) = way(&first);
        door.forget("one");
        assert_eq!(heard(sent(port, &line(1, &key, "x")).await).await, "");
        assert!(calls.try_recv().is_err());
        assert_ne!(way(&door.server_for("one").unwrap()).1, key);
    }

    #[tokio::test]
    async fn it_is_shut_before_open_and_after_close() {
        let door = Door::default();
        let before = door.server_for("one").unwrap_err().to_string();
        assert!(before.contains("(GitDesktop is closing)"), "{before}");
        assert!(door.state().listening.is_none(), "it has no port");

        let mut calls = door.open().unwrap();
        assert!(door.open().is_none(), "somebody has the calls");
        assert!(door.state().listening.is_none(), "nobody needs it yet");
        let (port, key) = way(&door.server_for("one").unwrap());
        let waiting = sent(port, &line(1, &key, "x")).await;
        let asked = next(&mut calls).await;
        door.close();
        assert_eq!(heard(waiting).await, "");
        assert!(asked.reply.send(fine("late")).is_err());
        assert!(guarded("the end", calls.recv()).await.is_none());
        assert!(door.server_for("one").is_err());

        let mut calls = door.open().unwrap();
        let (port, same) = way(&door.server_for("one").unwrap());
        assert_eq!(key, same);
        let stream = sent(port, &line(1, &key, "x")).await;
        next(&mut calls).await.reply.send(fine("ok")).unwrap();
        assert!(heard(stream).await.contains("ok"));
    }

    #[tokio::test]
    async fn no_print_shows_the_key() {
        let door = Door::default();
        let _calls = door.open().unwrap();
        let server = door.server_for("one").unwrap();
        let (port, key) = way(&server);
        let secrets = Secrets::of(None, std::slice::from_ref(&server));
        let printed = format!("{KEY_ENV}={key} {PORT_ENV}={port}");
        let shown = redact(&secrets, &printed, Part::Whole);
        assert_eq!(shown, format!("{KEY_ENV}=[hidden] {PORT_ENV}={port}"));
        door.close();
        let error = door.server_for("one").unwrap_err();
        for text in [
            format!("{server:?}"),
            format!("{error:?}"),
            error.to_string(),
        ] {
            assert!(!text.contains(&key), "{text}");
        }
    }

    /// Whether each struct of a source can be printed. Code can't ask that of a type.
    fn printed(source: &str) -> Vec<(String, bool)> {
        let file = syn::parse_file(source).unwrap();
        let by_hand = file.items.iter().filter_map(|item| match item {
            syn::Item::Impl(item) => {
                let print = &item.trait_.as_ref()?.0.segments.last()?.ident;
                let is_print = print == "Debug" || print == "Display";
                match &*item.self_ty {
                    syn::Type::Path(of) if is_print => Some(&of.path.segments.last()?.ident),
                    _ => None,
                }
            }
            _ => None,
        });
        let by_hand: Vec<_> = by_hand.collect();
        let structs = file.items.iter().filter_map(|item| match item {
            syn::Item::Struct(item) => Some(item),
            _ => None,
        });
        structs
            .map(|item| {
                let mut is_printed = by_hand.contains(&&item.ident);
                for attr in &item.attrs {
                    if attr.path().is_ident("derive") {
                        attr.parse_nested_meta(|meta| {
                            is_printed |= meta.path.is_ident("Debug");
                            Ok(())
                        })
                        .unwrap();
                    }
                }
                (item.ident.to_string(), is_printed)
            })
            .collect()
    }

    #[test]
    fn what_holds_a_key_can_not_be_printed() {
        let door = include_str!("door.rs");
        let helper = include_str!("../mcp_server/agents.rs");
        for (source, name) in [
            (door, "Line"),
            (door, "Key"),
            (door, "Caller"),
            (door, "State"),
            (door, "Door"),
            (helper, "Way"),
            (helper, "OtherAgents"),
        ] {
            let is = |source: &str, printed: bool| {
                self::printed(source).contains(&(name.to_owned(), printed))
            };
            assert!(is(source, false), "{name}");
            // Both ways to add one are seen.
            let by_hand = format!("{source}\nimpl std::fmt::Debug for {name} {{}}");
            assert!(is(&by_hand, true), "{name}");
            let derived = source.replacen(
                &format!("struct {name}"),
                &format!("#[derive(Debug)] struct {name}"),
                1,
            );
            let derived =
                derived.replace("pub(crate) #[derive(Debug)]", "#[derive(Debug)] pub(crate)");
            assert!(is(&derived, true), "{name}");
        }
    }
}
