//! Which models of an installed Claude Code run in auto mode, asked before a session is open.
//! That look only says what to offer: each open decides for its own model. An open connection
//! reads its repository's own settings too, which can shorten its list or name another
//! provider's models, and that says nothing of any other repository. So its names are offered
//! beside the look's, and alone only where no look runs and none has answered.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::Notify;

use super::super::contract::{Access, Permission};
use super::super::driver::{DriverSink, Launch, TurnSettings};
use super::mapper::Mapper;
use super::process::Wire;
use super::protocol::{auto_models, is_listed, question_args, supports_live, version_of};
use super::{setup, INITIALIZE_LIMIT};

#[cfg(test)]
mod tests;

/// How long a look that failed is remembered, so a broken CLI holds the page once and not at
/// every visit.
const FAILURE_KEPT: Duration = Duration::from_secs(60);

type Numbers = (u32, u32, u32);

#[derive(Debug, Clone, PartialEq)]
enum Look {
    Running,
    Answered(Vec<String>),
    Failed(Instant),
}

/// By version, since an update can bring auto mode to more models.
static LOOKS: Mutex<BTreeMap<Numbers, Look>> = Mutex::new(BTreeMap::new());
/// The names that open connections gave, by version too. None is taken away while the app runs.
static NAMED: Mutex<BTreeMap<Numbers, Vec<String>>> = Mutex::new(BTreeMap::new());
/// The models that Claude said yes to at Auto, although its list doesn't name them. Each open
/// asks again for its own model, so these only say what to offer.
static CONFIRMED: Mutex<BTreeMap<Numbers, Vec<String>>> = Mutex::new(BTreeMap::new());
/// Tells whoever waits that a look is over.
static NEWS: Notify = Notify::const_new();

fn looks() -> MutexGuard<'static, BTreeMap<Numbers, Look>> {
    LOOKS.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Look {
    fn counts(&self, now: Instant) -> bool {
        match self {
            Self::Failed(at) => now.saturating_duration_since(*at) < FAILURE_KEPT,
            Self::Running | Self::Answered(_) => true,
        }
    }
}

/// `None` = to be asked, a failure that is no longer remembered included.
fn look_at(numbers: Numbers, now: Instant) -> Option<Look> {
    let look = looks().get(&numbers).cloned();
    look.filter(|look| look.counts(now))
}

// ------------------------------------------------------------ what is known

/// Who wants to know. They differ only in what no answer comes to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asker {
    /// Its gates run for sessions already at Auto, and when one without a connection picks it.
    /// Refusing would claim something nobody has read, and the open still refuses. For such a
    /// session this is also the answer the page shows.
    Engine,
    Page,
}

/// What a connection's abilities say about Auto.
#[derive(Debug, Clone, PartialEq)]
pub enum Auto {
    /// The model names that have it.
    For(Vec<String>),
    /// No answer yet, for the engine.
    Unasked,
    /// No answer yet, for the page.
    Asking,
    Unread,
    /// Nobody asks for a session that only reads.
    Moot,
}

impl Auto {
    /// From the `models` list of an `initialize` reply.
    pub fn of(models: &Value) -> Self {
        match models.is_array() {
            true => Self::For(auto_models(models)),
            false => Self::Unread,
        }
    }

    /// While a look runs the page goes on asking, whatever a connection has named: the look can
    /// bring more. With no look and no answer those names are enough for the page to offer, and
    /// not enough for the engine to refuse by.
    pub fn known_to(asker: Asker, version: &str) -> Self {
        let numbers = version_of(version);
        let look = numbers.and_then(|numbers| look_at(numbers, Instant::now()));
        let named = numbers.map(|numbers| {
            let confirmed = names_in(&CONFIRMED, numbers);
            joined(names_in(&NAMED, numbers), confirmed)
        });
        let named = named.unwrap_or_default();
        match (look, asker) {
            (Some(Look::Answered(models)), _) => Self::For(joined(models, named)),
            (_, Asker::Engine) => Self::Unasked,
            (Some(Look::Running), Asker::Page) => Self::Asking,
            (_, Asker::Page) if !named.is_empty() => Self::For(named),
            (_, Asker::Page) => Self::Unread,
        }
    }
}

/// Whether a session like this needs an answer.
pub fn asks_about_auto(version: &str, access: Access) -> bool {
    access == Access::Edit && supports_live(version)
}

/// Whether a look would bring nothing new: there was one, or a failure just now.
pub fn knows_auto(version: &str) -> bool {
    let look = version_of(version).and_then(|numbers| look_at(numbers, Instant::now()));
    matches!(look, Some(Look::Answered(_) | Look::Failed(_)))
}

/// Adds what an open connection was told. A look is still to be taken after it, and whoever
/// waits for one goes on waiting.
pub fn add_auto(version: &str, models: &Value) {
    let (Some(numbers), Auto::For(models)) = (version_of(version), Auto::of(models)) else {
        return;
    };
    add_names(&NAMED, numbers, models);
}

/// Claude said yes to this name, which its list lacks: it knows no such model without Auto. A
/// misspelt name gets that yes too.
pub fn confirm_auto(version: &str, model: &str) {
    if let Some(numbers) = version_of(version) {
        add_names(&CONFIRMED, numbers, vec![model.to_string()]);
    }
}

/// The `models` list of a connection, and the confirmed ones that it doesn't name.
pub fn with_confirmed(version: &str, mut models: Value) -> Value {
    let confirmed = version_of(version).map(|numbers| names_in(&CONFIRMED, numbers));
    for model in confirmed.into_iter().flatten() {
        list_with_auto(&mut models, &model);
    }
    models
}

/// Adds a model to such a list, unless it is there already. What isn't a list stays as it is.
pub fn list_with_auto(models: &mut Value, model: &str) {
    if is_listed(models, model) {
        return;
    }
    if let Some(entries) = models.as_array_mut() {
        entries.push(json!({ "value": model, "supportsAutoMode": true }));
    }
}

type Names = Mutex<BTreeMap<Numbers, Vec<String>>>;

fn add_names(all: &Names, numbers: Numbers, more: Vec<String>) {
    let mut all = all.lock().unwrap_or_else(PoisonError::into_inner);
    let known = all.entry(numbers).or_default();
    *known = joined(std::mem::take(known), more);
}

fn names_in(all: &Names, numbers: Numbers) -> Vec<String> {
    let all = all.lock().unwrap_or_else(PoisonError::into_inner);
    all.get(&numbers).cloned().unwrap_or_default()
}

/// New names go behind the known ones.
fn joined(mut known: Vec<String>, more: Vec<String>) -> Vec<String> {
    for name in more {
        if !known.contains(&name) {
            known.push(name);
        }
    }
    known
}

/// For a look that couldn't even start.
pub fn auto_unread(version: &str) {
    drop(version_of(version).and_then(|numbers| Running::begin(numbers, Instant::now())));
}

// ------------------------------------------------------------------ the look

/// The one look of a version. However it ends, those who wait hear of it.
struct Running(Numbers);

impl Running {
    /// `None` when there is an answer or a failure just now, or another look runs.
    fn begin(numbers: Numbers, now: Instant) -> Option<Self> {
        let mut looks = looks();
        if looks.get(&numbers).is_some_and(|look| look.counts(now)) {
            return None;
        }
        looks.insert(numbers, Look::Running);
        Some(Self(numbers))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        // Otherwise it has its answer.
        if let Some(look @ Look::Running) = looks().get_mut(&self.0) {
            *look = Look::Failed(Instant::now());
        }
        NEWS.notify_waiters();
    }
}

/// Asks this Claude Code once per version which of its models run in auto mode, and returns
/// with the answer or after `wait`, whichever comes first. The look goes on by itself and
/// drops `keep` once its process is gone. It starts in `launch.cwd`.
pub async fn learn_auto<K: Send + 'static>(launch: Launch, version: &str, wait: Duration, keep: K) {
    if let Some(numbers) = version_of(version) {
        learn(launch, numbers, wait, INITIALIZE_LIMIT, keep).await;
    }
}

async fn learn<K: Send + 'static>(
    launch: Launch,
    numbers: Numbers,
    wait: Duration,
    limit: Duration,
    keep: K,
) {
    if let Some(running) = Running::begin(numbers, Instant::now()) {
        tokio::spawn(async move {
            look(&launch, running, limit).await;
            drop(keep);
        });
    }
    until_over(numbers, wait).await;
}

/// Waits for the look of this version that runs, if one does, and answers whether it did.
pub async fn await_auto(version: &str, wait: Duration) -> bool {
    let running = version_of(version)
        .filter(|numbers| look_at(*numbers, Instant::now()) == Some(Look::Running));
    if let Some(numbers) = running {
        until_over(numbers, wait).await;
    }
    running.is_some()
}

async fn until_over(numbers: Numbers, wait: Duration) {
    let over = async {
        loop {
            // Listening before looking, so an end in between isn't missed.
            let news = NEWS.notified();
            if look_at(numbers, Instant::now()) != Some(Look::Running) {
                return;
            }
            news.await;
        }
    };
    let _ = tokio::time::timeout(wait, over).await;
}

/// Returns once the process is gone. Whoever waits has the answer before that.
async fn look(launch: &Launch, running: Running, limit: Duration) {
    let settings = TurnSettings {
        model: String::new(),
        effort: String::new(),
        access: Access::Plan,
        permission: Permission::AskAll,
        cwd: launch.cwd.clone(),
        mcp: Vec::new(),
        kept: Default::default(),
    };
    let Ok(args) = question_args(&settings) else {
        return;
    };
    let mapper = Mapper::new(setup(launch, &settings, "", None));
    let started = Wire::start(launch, args, mapper, DriverSink::channel().0).await;
    let Ok(wire) = started else {
        return;
    };
    let request = json!({ "subtype": "initialize" });
    let reply = wire.control(request, limit).await.unwrap_or_default();
    if let Auto::For(models) = Auto::of(&reply["models"]) {
        looks().insert(running.0, Look::Answered(models));
    }
    drop(running);
    wire.close().await;
}
