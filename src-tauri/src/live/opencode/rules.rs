//! The permission rules a session runs under: the stricter of GitDesktop's and the user's own,
//! for every action.

use std::collections::{BTreeSet, HashSet};

use serde_json::{json, Value};

use super::super::contract::{Access, Permission};
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::opencode2::{wildcard_match, Effect, MatchCase, Rule};

use Effect::{Allow, Ask, Deny};

/// What a session may do, with the combinations opencode can't hold to left out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Level {
    Research,
    Plan,
    AskAll,
    EditFreely,
    Full,
}

/// An `ask` here is answered by the user; `None` leaves the action to the base rule.
const CELLS: [(&[&str], [Option<Effect>; 4]); 6] = [
    (
        &["read", "glob", "grep", "question", "subagent", "skill"],
        [Some(Allow), Some(Allow), Some(Allow), Some(Allow)],
    ),
    (
        &["webfetch", "websearch"],
        [Some(Allow), None, Some(Ask), Some(Ask)],
    ),
    (&["todowrite"], [None, None, Some(Allow), Some(Allow)]),
    (&["edit"], [None, None, Some(Ask), Some(Allow)]),
    (
        &["shell", "external_directory"],
        [None, None, Some(Ask), Some(Ask)],
    ),
    (&["execute"], [None, None, Some(Deny), Some(Deny)]),
];

impl Level {
    pub(super) fn of(access: Access, permission: Permission) -> AppResult<Self> {
        Ok(match (access, permission) {
            // No access level makes up for a permission nobody knows. Auto is refused at Edit
            // only: elsewhere it changes nothing, and the page shows no permission to change.
            (Access::Unknown, _) | (_, Permission::Unknown) | (Access::Edit, Permission::Auto) => {
                return Err(AppError::AgentSession {
                    code: AgentSessionRefusal::PermissionNotOffered,
                    message: "opencode can't run with this permission. Pick another one.".into(),
                })
            }
            (Access::Research, _) => Self::Research,
            (Access::Plan, _) => Self::Plan,
            (Access::Edit, Permission::AskAll) => Self::AskAll,
            (Access::Edit, Permission::EditFreely) => Self::EditFreely,
            (Access::Edit, Permission::Full) => Self::Full,
        })
    }

    pub(super) fn reads_only(self) -> bool {
        matches!(self, Self::Research | Self::Plan)
    }

    fn base(self) -> Effect {
        match self {
            Self::Research | Self::Plan => Deny,
            Self::AskAll | Self::EditFreely => Ask,
            Self::Full => Allow,
        }
    }

    /// The actions that have a rule of their own at this level.
    fn cells(self) -> Vec<(&'static str, Effect)> {
        let column = match self {
            Self::Research => 0,
            Self::Plan => 1,
            Self::AskAll => 2,
            Self::EditFreely => 3,
            Self::Full => return Vec::new(),
        };
        CELLS
            .iter()
            .filter_map(|(actions, effects)| effects[column].map(|effect| (*actions, effect)))
            .flat_map(|(actions, effect)| actions.iter().map(move |action| (*action, effect)))
            .collect()
    }

    /// Whether the user may be asked about `action` at this level at all.
    pub(super) fn offers(self, action: &str, is_server: bool) -> bool {
        !self.reads_only() || is_server || self.cells().iter().any(|(cell, _)| *cell == action)
    }
}

fn case() -> MatchCase {
    if cfg!(windows) {
        MatchCase::Insensitive
    } else {
        MatchCase::Sensitive
    }
}

fn stricter(a: Effect, b: Effect) -> Effect {
    match (a, b) {
        (Deny, _) | (_, Deny) => Deny,
        (Ask, _) | (_, Ask) => Ask,
        (Allow, Allow) => Allow,
    }
}

fn rule(action: &str, resource: &str, effect: Effect) -> Rule {
    Rule {
        action: action.into(),
        resource: resource.into(),
        effect,
    }
}

/// What a session may do: for each action and resource the strictest of its level and of every
/// list in `sources`. A session's rules come last in opencode and win, so the level's alone
/// would lift each deny of its agent. `servers` are the names the picked MCP servers run under.
pub(super) fn rules(level: Level, sources: &[&[Rule]], servers: &[String]) -> Vec<Rule> {
    let mut list = combined(level, own(level, &[]), sources);
    if level != Level::Full {
        // After the user's own: they never wrote about a server GitDesktop adds.
        list.extend(servers.iter().map(asks_for_server));
    }
    list
}

/// The same for a subagent. What its agent denies stays denied, a picked server's tools too.
pub(super) fn child_rules(level: Level, sources: &[&[Rule]], servers: &[String]) -> Vec<Rule> {
    combined(level, own(level, servers), sources)
}

/// For an agent nobody knows the rules of.
pub(super) fn nothing() -> Vec<Rule> {
    vec![rule("*", "*", Deny)]
}

/// The list as opencode gets it. opencode knows a file only by the name the agent gave it, and
/// a link or another spelling can lead anywhere, so it asks about every edit and the driver
/// answers for the user where the session allows it.
pub(super) fn as_sent(level: Level, mut list: Vec<Rule>) -> Vec<Rule> {
    for rule in &mut list {
        if level == Level::EditFreely && rule.effect == Allow && rule.action == "edit" {
            rule.effect = Ask;
        }
    }
    list
}

fn asks_for_server(server: &String) -> Rule {
    rule(&format!("{server}_*"), "*", Ask)
}

/// What the level itself says.
fn own(level: Level, servers: &[String]) -> Vec<Rule> {
    let mut list = vec![rule("*", "*", level.base())];
    let cells = level.cells().into_iter();
    list.extend(cells.map(|(action, effect)| rule(action, "*", effect)));
    if level != Level::Full {
        list.extend(servers.iter().map(asks_for_server));
    }
    list
}

fn combined(level: Level, own: Vec<Rule>, sources: &[&[Rule]]) -> Vec<Rule> {
    sources.iter().fold(own, |list, source| {
        let mut theirs = source.to_vec();
        for rule in &mut theirs {
            // Full access asks nothing.
            if level == Level::Full && rule.effect == Ask {
                rule.effect = Allow;
            }
        }
        strictest(&list, &theirs)
    })
}

/// One list that answers as the stricter of `ours` and `theirs` would. The last match decides,
/// so each pair of rules gives one for what both match, in the order of both lists.
fn strictest(ours: &[Rule], theirs: &[Rule]) -> Vec<Rule> {
    // What a list says nothing about, it doesn't forbid.
    let silent = rule("*", "*", Allow);
    let mut list = Vec::new();
    for our in ours {
        for their in std::iter::once(&silent).chain(theirs) {
            let effect = stricter(our.effect, their.effect);
            let actions = overlap(&our.action, &their.action);
            let resources = overlap(&our.resource, &their.resource);
            let (Some(actions), Some(resources)) = (actions, resources) else {
                // Too many forms to write down, so all of ours is denied: never less strict.
                list.push(rule(&our.action, &our.resource, Deny));
                continue;
            };
            for action in &actions {
                list.extend(resources.iter().map(|r| rule(action, r, effect)));
            }
        }
    }
    without_idle(list)
}

/// `list` without the rules that decide nothing. It keeps an all-denying rule the last one for
/// its action, which is how opencode knows not to offer the tool at all.
fn without_idle(list: Vec<Rule>) -> Vec<Rule> {
    let mut later = HashSet::new();
    let newest_first = list.into_iter().rev();
    let mut last: Vec<Rule> = newest_first
        .filter(|rule| later.insert((rule.action.clone(), rule.resource.clone())))
        .collect();
    last.reverse();
    let mut kept: Vec<Rule> = Vec::new();
    for rule in last {
        let same_action = |other: &Rule| other.action == "*" || other.action == rule.action;
        let covers = |other: &Rule| same_action(other) && other.resource == "*";
        let apart = |other: &Rule| overlap(&other.action, &rule.action) == Some(Vec::new());
        let mut before = kept.iter().rev();
        let decides = before
            .find(|other| covers(other) || (other.effect != rule.effect && !apart(other)))
            .map(|other| other.effect);
        if decides != Some(rule.effect) {
            kept.push(rule);
        }
    }
    kept
}

/// More than any two real patterns need.
const MOST_STEPS: usize = 20_000;

/// Patterns that together match exactly what `a` and `b` both match; `None` when that takes too
/// many.
fn overlap(a: &str, b: &str) -> Option<Vec<String>> {
    if a == b || b == "*" {
        return Some(vec![a.to_string()]);
    }
    if a == "*" {
        return Some(vec![b.to_string()]);
    }
    let (mut found, mut steps) = (BTreeSet::new(), 0);
    for a in spelled_out(a) {
        for b in spelled_out(b) {
            meet(&a, &b, &mut String::new(), &mut found, &mut steps);
        }
    }
    (steps <= MOST_STEPS).then(|| found.into_iter().collect())
}

/// A pattern that ends in a space and `*` also matches what stands before that space.
fn spelled_out(pattern: &str) -> Vec<Vec<char>> {
    let forms = match pattern.strip_suffix(" *") {
        Some(head) => vec![head.into(), format!("{head} "), format!("{head} ?*")],
        None => vec![pattern.to_string()],
    };
    forms.iter().map(|form| form.chars().collect()).collect()
}

/// Reads both patterns side by side and keeps every form a text can have that matches both.
fn meet(
    a: &[char],
    b: &[char],
    form: &mut String,
    found: &mut BTreeSet<String>,
    steps: &mut usize,
) {
    *steps += 1;
    if *steps > MOST_STEPS {
        return;
    }
    let before = form.len();
    match (a, b) {
        ([], []) => {
            found.insert(form.clone());
        }
        (['*', after_a @ ..], ['*', after_b @ ..]) => {
            if !form.ends_with('*') {
                form.push('*');
            }
            meet(after_a, b, form, found, steps);
            meet(a, after_b, form, found, steps);
        }
        (star @ ['*', after @ ..], other) | (other, star @ ['*', after @ ..]) => {
            meet(after, other, form, found, steps);
            if let [next, rest @ ..] = other {
                form.push(*next);
                meet(star, rest, form, found, steps);
            }
        }
        ([x, after_a @ ..], [y, after_b @ ..]) if *x == '?' || *y == '?' || same(*x, *y) => {
            form.push(if *x == '?' { *y } else { *x });
            meet(after_a, after_b, form, found, steps);
        }
        _ => {}
    }
    form.truncate(before);
}

fn same(a: char, b: char) -> bool {
    let plain = |c: char| if c == '\\' { '/' } else { c };
    let (a, b) = (plain(a), plain(b));
    let folded = case() == MatchCase::Insensitive && a.to_lowercase().eq(b.to_lowercase());
    a == b || folded
}

/// opencode's answer for one action and resource: the last rule that matches both.
pub(super) fn effect(list: &[Rule], action: &str, resource: &str) -> Effect {
    list.iter()
        .rev()
        .find(|rule| {
            wildcard_match(action, &rule.action, case())
                && wildcard_match(resource, &rule.resource, case())
        })
        .map_or(Ask, |rule| rule.effect)
}

pub(super) fn to_wire(list: &[Rule]) -> Value {
    let rule = |rule: &Rule| json!({ "action": rule.action, "resource": rule.resource, "effect": rule.effect.as_str() });
    list.iter().map(rule).collect()
}

/// Whether the `permissions` of a session are exactly `list`, in order. One missing or
/// unreadable rule is a difference.
pub(super) fn in_force(session: &Value, list: &[Rule]) -> bool {
    crate::opencode2::agent_rules(session).is_some_and(|found| found == list)
}
