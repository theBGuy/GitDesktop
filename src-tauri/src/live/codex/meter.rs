//! Tokens and rate limits, from Codex's running totals and sparse updates.

use std::collections::BTreeMap;

use serde_json::Value;

use super::super::contract::{Context, RateLimit, Usage};

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Tokens {
    /// Cached tokens included, as Codex counts it.
    input: u64,
    cached: u64,
    cache_write: u64,
    output: u64,
}

impl Tokens {
    fn read(value: &Value) -> Self {
        let count = |key: &str| value[key].as_u64().unwrap_or(0);
        Self {
            input: count("inputTokens"),
            cached: count("cachedInputTokens"),
            cache_write: count("cacheWriteInputTokens"),
            output: count("outputTokens"),
        }
    }

    fn since(self, earlier: Self) -> Self {
        Self {
            input: self.input.saturating_sub(earlier.input),
            cached: self.cached.saturating_sub(earlier.cached),
            cache_write: self.cache_write.saturating_sub(earlier.cache_write),
            output: self.output.saturating_sub(earlier.output),
        }
    }

    fn usage(self) -> Usage {
        Usage {
            input: self
                .input
                .saturating_sub(self.cached)
                .saturating_sub(self.cache_write),
            output: self.output,
            cache_read: self.cached,
            cache_write: self.cache_write,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Window {
    used_percent: f64,
    minutes: Option<u64>,
    /// In seconds, as Codex sends it.
    resets_at: Option<i64>,
}

#[derive(Debug, Clone, Default)]
struct Limit {
    name: Option<String>,
    primary: Option<Window>,
    secondary: Option<Window>,
}

/// The conversation's own limit; any other limit is shown with its name.
const MAIN_LIMIT: &str = "codex";

#[derive(Default)]
pub(super) struct Meter {
    total: Option<Tokens>,
    /// `total` as the running turn began.
    before: Option<Tokens>,
    /// Whether the running turn has reported any tokens.
    counted: bool,
    limits: BTreeMap<String, Limit>,
    sent: Vec<RateLimit>,
}

impl Meter {
    pub fn turn_started(&mut self) {
        self.before = self.total;
        self.counted = false;
    }

    /// Going back shortens the conversation, and its total with it.
    pub fn forget_total(&mut self) {
        self.total = None;
    }

    /// `running` = it is about the running turn. A turn's usage is a difference of totals,
    /// never the sum of `last`: an interrupted turn repeats the `last` before it.
    pub fn tokens(&mut self, usage: &Value, running: bool) -> Option<Context> {
        let total = Tokens::read(&usage["total"]);
        self.total = Some(total);
        if running {
            let shrank = self.before.is_some_and(|before| before.input > total.input);
            if self.before.is_none() || shrank {
                self.before = Some(total.since(Tokens::read(&usage["last"])));
            }
            self.counted = true;
        } else {
            self.before = Some(total);
        }
        Some(Context {
            used: usage["last"]["totalTokens"].as_u64()?,
            window: usage["modelContextWindow"].as_u64()?,
        })
    }

    pub fn turn_usage(&self) -> Option<Usage> {
        self.counted.then_some(())?;
        Some(self.total?.since(self.before?).usage())
    }

    /// Merges one snapshot into what is known, since an absent field means "unchanged".
    /// Returns every limit when that changed something.
    pub fn limits<'a>(
        &mut self,
        snapshots: impl IntoIterator<Item = &'a Value>,
    ) -> Option<Vec<RateLimit>> {
        for snapshot in snapshots {
            if !snapshot.is_object() {
                continue;
            }
            let id = snapshot["limitId"].as_str().unwrap_or(MAIN_LIMIT);
            let limit = self.limits.entry(id.to_string()).or_default();
            if let Some(name) = snapshot["limitName"].as_str() {
                limit.name = Some(name.to_string());
            }
            merge(&mut limit.primary, &snapshot["primary"]);
            merge(&mut limit.secondary, &snapshot["secondary"]);
        }
        let known = self.shown();
        (known != self.sent).then(|| {
            self.sent.clone_from(&known);
            known
        })
    }

    fn shown(&self) -> Vec<RateLimit> {
        let main = self.limits.get_key_value(MAIN_LIMIT);
        let others = self.limits.iter().filter(|(id, _)| *id != MAIN_LIMIT);
        main.into_iter()
            .chain(others)
            .flat_map(|(id, limit)| {
                let prefix = match id.as_str() {
                    MAIN_LIMIT => String::new(),
                    id => format!("{} ", limit.name.as_deref().unwrap_or(id)),
                };
                [&limit.primary, &limit.secondary]
                    .into_iter()
                    .flatten()
                    .map(move |window| RateLimit {
                        label: format!("{prefix}{}", window_label(window.minutes)),
                        used_percent: window.used_percent,
                        resets_at: window.resets_at.map(|seconds| seconds.saturating_mul(1000)),
                    })
            })
            .collect()
    }
}

fn merge(known: &mut Option<Window>, update: &Value) {
    let Some(used_percent) = update["usedPercent"]
        .as_f64()
        .or(known.as_ref().map(|window| window.used_percent))
    else {
        return;
    };
    *known = Some(Window {
        used_percent,
        minutes: update["windowDurationMins"]
            .as_u64()
            .or(known.as_ref().and_then(|window| window.minutes)),
        resets_at: update["resetsAt"]
            .as_i64()
            .or(known.as_ref().and_then(|window| window.resets_at)),
    });
}

fn window_label(minutes: Option<u64>) -> String {
    const HOUR: u64 = 60;
    const DAY: u64 = 24 * HOUR;
    match minutes {
        None | Some(0) => "Limit".into(),
        Some(n) if n == 7 * DAY => "Weekly".into(),
        Some(n) if n % DAY == 0 => format!("{}-day", n / DAY),
        Some(n) if n % HOUR == 0 => format!("{}-hour", n / HOUR),
        Some(n) => format!("{n}-minute"),
    }
}
