//! Every git call that writes a working tree stands behind a look for junctions, or in one of the
//! two lists below. An argv is an array or `vec!` of words, in a fn or a const, that opens with a
//! verb of [`does`], global options aside. A look stands ahead of it when it begins earlier in the
//! same fn, not on another arm of an `if` or `match`, and its answer is used. A verb the table
//! doesn't know, handed to a git runner, fails too.
//!
//! Out of its sight:
//! - Words made at run time or pushed one by one, and the words that a fn takes as its argument:
//!   the fn that makes them counts.
//! - A flag pushed onto an argv: a verb that a flag tells apart counts as writing without it.
//! - An argv that a macro other than `vec!` makes, and an unknown verb for a runner whose name
//!   [`is_runner`] doesn't have.
//! - Whether a look names the right commit, paths and checkout, whether it stands behind a
//!   condition that git's call doesn't, and what becomes of its answer once that has a name.
//! - An argv that is bound to a name and run twice counts where it runs last.
//! - A fn of [`CALLED`] that is imported under another name.
//! - Every gh and glab call but `gh pr checkout`.

use std::ops::Range;
use std::path::Path;

use syn::spanned::Spanned;

use crate::git::container_worktree::subcommand_index;
use crate::git::junctions::scan::{read_all, sources, test_code};
use crate::source_scan::{index, Kind, Node, Scan};

const GUARD: &str = "git/junction_guard.rs";

/// The fns that look. Each one calls one above it, or the platform's half of the guard, and uses
/// the answer.
const LOOKS: [(&str, &str); 17] = [
    (GUARD, "refuse"),
    (GUARD, "refuse_elsewhere"),
    (GUARD, "refuse_with"),
    (GUARD, "take_out"),
    (GUARD, "take_out_with"),
    (GUARD, "refuse_stashing"),
    (GUARD, "refuse_stashing_elsewhere"),
    (GUARD, "refuse_bare_pull"),
    (GUARD, "refuse_stashed_rebase"),
    (GUARD, "refuse_switch"),
    (GUARD, "refuse_paused"),
    ("git/branches/create_checkout.rs", "run_minting_checkout"),
    ("git/pr_checkout.rs", "refuse_gh_worktree_over_links"),
    ("git/pull_guard.rs", "refuse_over_links"),
    ("git/submodule/update.rs", "refuse_set"),
    ("git/submodule/update.rs", "look_into"),
    ("git/submodule/update.rs", "refuse_update_over_links"),
];

/// These run git, or make its words, for a fn that has looked: everything that calls one of them
/// looks first or is in this list as well. With the verbs that it may hold itself.
const CALLED: [(&str, &str, &[&str]); 20] = [
    ("git/autostash.rs", "autostash_push", &["stash"]),
    ("git/autostash.rs", "put_back", &["stash"]),
    ("git/autostash.rs", "put_back_after_failure", &[]),
    ("git/autostash.rs", "settle", &[]),
    ("git/autostash.rs", "show_hidden", &["checkout-index"]),
    ("git/autostash.rs", "stashed_compound", &[]),
    (
        "git/branches/create_checkout.rs",
        "build_create_branch_args",
        &["switch"],
    ),
    ("git/ops.rs", "REBASE_CONTINUE_ARGS", &["rebase"]),
    ("git/ops.rs", "REBASE_START_ARGS", &["rebase"]),
    // Its verb is the operation it is given, which the scan can't read.
    ("git/ops.rs", "abort_once", &["?"]),
    ("git/ops.rs", "merge_step_record_args", &["commit"]),
    ("git/ops.rs", "rebase_continue_args", &[]),
    ("git/ops.rs", "rebase_start_args", &[]),
    ("git/ops.rs", "recover_empty_folds", &["commit"]),
    ("git/ops.rs", "skip_empty_pick", &["cherry-pick"]),
    ("git/ops.rs", "start_planned_rebase", &[]),
    ("git/pull_guard.rs", "decided_autostash_run", &[]),
    ("git/pull_guard.rs", "plain_merge_argv", &["merge"]),
    ("git/pull_guard.rs", "rebase_argv", &["rebase"]),
    ("github/pr.rs", "worktree_checkout_args", &["pr"]),
];

const HIDDEN: &str = "Works in a checkout of the app's own, which git made for this one merge.";

/// Verbs, and how often a fn runs each.
type Calls = &'static [(&'static str, usize)];

/// Writing calls that need no look, by the verbs they run and how often, and why.
const EXEMPT: [(&str, &str, Calls, &str); 13] = [
    (
        "git/branches/config_repair.rs",
        "finish_tracking_setup",
        &[("switch", 1)],
        "Moves HEAD alone: the switch before it has written the files already.",
    ),
    (
        "git/branches/update.rs",
        "verify_pin_and_merge",
        &[("merge", 2)],
        HIDDEN,
    ),
    (
        "git/compare.rs",
        "reuse_persistent_review_worktree",
        &[("checkout", 1)],
        "The app's own review checkout, not used again over a junction that leads out of it.",
    ),
    (
        "git/ops.rs",
        "commit_resolved_merge",
        &[("commit", 1)],
        HIDDEN,
    ),
    (
        "git/ops.rs",
        "finish_local_pr_merge",
        &[("cherry-pick", 1)],
        HIDDEN,
    ),
    (
        "git/ops.rs",
        "finish_remote_pr_resolve",
        &[("commit", 3)],
        HIDDEN,
    ),
    (
        "git/ops.rs",
        "merge_local_pr",
        &[("cherry-pick", 1), ("commit", 1), ("merge", 2)],
        HIDDEN,
    ),
    ("git/ops.rs", "merge_remote_pr", &[("merge", 1)], HIDDEN),
    (
        "git/ops.rs",
        "update_local_pr_head",
        &[("merge", 1)],
        HIDDEN,
    ),
    (
        "git/repo.rs",
        "first_commit",
        &[("commit", 1)],
        "The first commit of a new repository: no merge has stopped in it.",
    ),
    (
        "git/submodule/detach_stage.rs",
        "detach_run",
        &[("checkout", 1)],
        "`--no-overwrite-ignore`: git refuses over a junction in every shape (measured, 2.51.1 \
         and 2.56.0).",
    ),
    (
        "git/worktree.rs",
        "worktree_squash",
        &[("commit", 1)],
        "The soft reset before it puts a stash that a merge made into the list (measured, 2.51.1).",
    ),
    (
        "live/rest.rs",
        "restore",
        &[("checkout-index", 1)],
        "Writes into a new temporary folder, by `--prefix`.",
    ),
];

/// What a git call does to the files of a checkout.
#[derive(Clone, Copy, PartialEq)]
enum Does {
    Write,
    /// Nothing through a link, or git makes the folder.
    Nothing,
    Unknown,
}

/// The table: what git does with `words`, and the verb that says so. "" is a word that can't be
/// read. With a flag that decides missing or unread, the call counts as writing.
fn does(words: &[&str]) -> (String, Does) {
    use Does::{Nothing, Unknown};
    let Some(at) = subcommand_index(words) else {
        return (String::new(), Nothing);
    };
    // The paths of an argv that is put together.
    if words[..at].contains(&"--") {
        return (String::new(), Nothing);
    }
    let known = |word: &str| judged(word, &[]) != Unknown;
    // Behind a global option that can't be read.
    let at = match words[at] {
        "" => (at..words.len()).find(|at| known(words[*at])).unwrap_or(at),
        _ => at,
    };
    (words[at].to_string(), judged(words[at], &words[at + 1..]))
}

fn judged(verb: &str, rest: &[&str]) -> Does {
    use Does::{Nothing, Unknown, Write};
    let options = rest.iter().take_while(|word| **word != "--");
    let options: Vec<_> = options.copied().collect();
    let has = |long: &str| options.contains(&long);
    let has_short = |short: char| {
        let is_cluster = |word: &&&str| word.starts_with('-') && !word.starts_with("--");
        options
            .iter()
            .filter(is_cluster)
            .any(|word| word.contains(short))
    };
    let writes = |is_so: bool| if is_so { Write } else { Nothing };
    let sub = options.iter().find(|word| !word.starts_with('-')).copied();
    match verb {
        "switch" | "checkout" | "checkout-index" | "pull" | "am" | "bisect" | "mv" => Write,
        // It ends a stopped merge, and git then brings the stash back that the merge made.
        "commit" => Write,
        "merge" | "rebase" | "cherry-pick" | "revert" => writes(!has("--quit")),
        "reset" => {
            let moves = ["--hard", "--merge", "--keep"].into_iter().any(has);
            let is_index = has("--soft") || has("--mixed") || rest.contains(&"--");
            writes(moves || !is_index)
        }
        "restore" => {
            let is_index = has("--staged") || has_short('S');
            writes(!is_index || has("--worktree") || has_short('W'))
        }
        "read-tree" => {
            let is_dry = has("--dry-run") || has_short('n');
            // One word alone never writes: `-u` needs a tree and the word that tells how (measured,
            // 2.51.1 and 2.56.0).
            let can_update = has_short('u') || has("") && rest.len() > 1;
            writes(can_update && !is_dry)
        }
        // With any other word right behind it, it is a push.
        "stash" => match rest.first().copied() {
            Some("list" | "show" | "drop" | "clear" | "create" | "store") => Nothing,
            _ => Write,
        },
        "submodule" | "submodule--helper" => match sub {
            Some("update") => Write,
            // Git makes the folder.
            Some("add") => Nothing,
            Some("absorbgitdirs" | "deinit") => Nothing,
            Some("init" | "set-branch" | "set-url" | "status" | "sync") => Nothing,
            _ => Unknown,
        },
        "sparse-checkout" => writes(!matches!(sub, Some("check-rules" | "list"))),
        // Of GitHub's own tool, which runs git itself.
        "pr" => writes(sub == Some("checkout")),
        // Never empties what a link leads to (measured, 2.51.1 and 2.56.0).
        "apply" => Nothing,
        // They delete, and the scan in `junctions.rs` has them.
        "clean" | "rm" | "worktree" => Nothing,
        // Git makes the folder.
        "clone" | "init" => Nothing,
        // The index, git's own data, or no write at all.
        "add" | "blame" | "branch" | "cat-file" | "check-attr" | "check-ignore"
        | "check-ref-format" | "commit-tree" | "config" | "credential" | "diff" | "diff-files"
        | "diff-index" | "diff-tree" | "fetch" | "fmt-merge-msg" | "for-each-ref" | "fsck"
        | "grep" | "hash-object" | "interpret-trailers" | "log" | "ls-files" | "ls-remote"
        | "ls-tree" | "merge-base" | "merge-tree" | "push" | "reflog" | "remote" | "rev-list"
        | "rev-parse" | "show" | "show-ref" | "status" | "symbolic-ref" | "tag"
        | "update-index" | "update-ref" | "var" | "version" | "write-tree" => Nothing,
        _ => Unknown,
    }
}

/// The folders that hold git's argvs, and hardly any other list that opens with a verb.
fn is_ours(file: &str) -> bool {
    file.starts_with("git/") || file.starts_with("live/")
}

/// A fn of `file` that runs the words it is given as git's.
fn is_runner(file: &str, name: &str) -> bool {
    name.starts_with("run_git")
        || is_ours(file) && (name.starts_with("run_") || name.ends_with("_git"))
        || file.starts_with("git/") && matches!(name, "run" | "fenced_write")
}

/// A fn, or a const that holds an argv, with what the scan is after.
struct Body {
    file: String,
    name: String,
    looks: bool,
    writes: Vec<Found>,
    /// Mentions of what [`CALLED`] lists, by its name.
    calls: Vec<Found>,
    unknown: Vec<String>,
}

struct Found {
    what: String,
    is_behind_a_look: bool,
}

/// What a file brings into scope: each path of its `use` trees, a glob as `*`.
fn imports(items: &[syn::Item]) -> Vec<String> {
    fn walk(tree: &syn::UseTree, ahead: &str, out: &mut Vec<String>) {
        match tree {
            syn::UseTree::Path(path) => walk(&path.tree, &format!("{ahead}{}::", path.ident), out),
            syn::UseTree::Name(name) => out.push(format!("{ahead}{}", name.ident)),
            syn::UseTree::Glob(_) => out.push(format!("{ahead}*")),
            syn::UseTree::Group(group) => {
                group.items.iter().for_each(|tree| walk(tree, ahead, out))
            }
            // Under another name it is no name of the lists.
            syn::UseTree::Rename(_) => {}
        }
    }
    let mut out = Vec::new();
    for item in items {
        if let syn::Item::Use(item) = item {
            walk(&item.tree, "", &mut out);
        }
    }
    out
}

/// Whether `path` in `file` names the fn `of`: in its own file, or through a module on its way.
fn names(file: &str, imports: &[String], path: &str, of: (&str, &str)) -> bool {
    let (home, name) = of;
    let is_it = |path: &str| {
        let mut parts = path.rsplit("::");
        let mut home = home.trim_end_matches(".rs").split('/');
        parts.next() == Some(name) && parts.next().is_some_and(|by| home.any(|part| part == by))
    };
    match file == home {
        true => path == name || path == format!("Self::{name}"),
        false if path == name => imports.iter().any(|path| is_it(path)),
        false => is_it(path),
    }
}

/// The bodies of one file. No file under test code is given.
fn read(file: &str, text: &str) -> Vec<Body> {
    let words = LOOKS.iter().copied().chain(called()).map(|row| row.1);
    let words: Vec<_> = words.chain(["\"", "_git"]).collect();
    // Most of a file is its tests, and reading them as nodes takes long.
    let mut text = text.to_string();
    for tests in test_code(file, &text).into_iter().rev() {
        text.replace_range(tests, "");
    }
    let text = text.as_str();
    let parsed = syn::parse_file(text).unwrap_or_else(|e| panic!("{file}: {e}"));
    let imports = imports(&parsed.items);
    let modules = modules(&parsed.items);
    let full_name = |name: &str, at: usize| {
        let around = modules.iter().filter(|(_, inner)| inner.contains(&at));
        around
            .map(|(module, _)| format!("{module}::"))
            .collect::<String>()
            + name
    };
    let mut out = Vec::new();
    for (name, at) in consts(&parsed.items) {
        let name = full_name(&name, at.start);
        let scan = Scan::file(&name, &text[at]);
        out.extend(body(file, &imports, &name, &scan));
    }
    let indexed = index(file, text);
    for item in indexed.fns() {
        let slice = &text[item.fn_at..=item.close];
        if words.iter().any(|word| slice.contains(word)) {
            let scan = Scan::of_item(&item.name, &indexed, item);
            let name = full_name(&item.name, item.fn_at);
            out.extend(body(file, &imports, &name, &scan));
        }
    }
    out
}

/// The inline modules, from the outside in.
fn modules(items: &[syn::Item]) -> Vec<(String, Range<usize>)> {
    let mut out = Vec::new();
    for item in items {
        if let syn::Item::Mod(module) = item {
            if let Some((_, inner)) = &module.content {
                out.push((module.ident.to_string(), item.span().byte_range()));
                out.extend(modules(inner));
            }
        }
    }
    out
}

/// The consts and statics outside of fns.
fn consts(items: &[syn::Item]) -> Vec<(String, Range<usize>)> {
    let mut out = Vec::new();
    for item in items {
        match item {
            syn::Item::Const(one) => out.push((one.ident.to_string(), one.span().byte_range())),
            syn::Item::Static(one) => out.push((one.ident.to_string(), one.span().byte_range())),
            syn::Item::Impl(one) => out.extend(one.items.iter().filter_map(|item| match item {
                syn::ImplItem::Const(one) => Some((one.ident.to_string(), one.span().byte_range())),
                _ => None,
            })),
            syn::Item::Mod(one) => {
                out.extend(one.content.iter().flat_map(|(_, inner)| consts(inner)));
            }
            _ => {}
        }
    }
    out
}

/// What `scan`, one fn or const, holds. None = nothing that counts.
fn body(file: &str, imports: &[String], name: &str, scan: &Scan) -> Option<Body> {
    // A fn inside this one is a body of its own.
    let is_own = |node: &Node| {
        let ups = std::iter::successors(node.parent(), |up| up.parent());
        ups.filter(|up| up.kind() == Kind::Fn).count() < 2
    };
    let place = LOOKS.iter().position(|look| *look == (file, name));
    let above = &LOOKS[..place.unwrap_or(LOOKS.len())];
    let calls = scan.nodes().filter(is_own);
    let looks = calls.filter(|call| {
        let is_look = match call.kind() {
            Kind::Call => {
                let is_half = matches!(call.path(), "platform::refuse" | "platform::take_out");
                file == GUARD && is_half
                    || above
                        .iter()
                        .any(|look| names(file, imports, call.path(), *look))
            }
            Kind::MethodCall => above.contains(&(file, call.name())),
            _ => false,
        };
        is_look && is_used(call)
    });
    let lets = scan.nodes().kind(Kind::Local);
    // Behind a `let` of its name, in that block, no fn is called by it.
    let is_variable = |path: &Node| {
        lets.iter().any(|local| {
            let pat = local.pat().unwrap_or_default();
            let block = local.parent().expect("a statement sits in a block").at();
            let is_after = local.at().end <= path.at().start && path.at().end <= block.end;
            // In a struct's pattern the name can be a field's, which binds nothing.
            is_after && !pat.contains('{') && pat.split(' ').any(|word| word == path.path())
        })
    };
    let is_behind_a_look = |node: Node| {
        let runs = *ends(scan, node).last().expect("a place it ends at");
        looks.iter().any(|look| is_ahead(look, runs))
    };
    let mut out = Body {
        file: file.to_string(),
        name: name.to_string(),
        looks: !looks.is_empty(),
        writes: Vec::new(),
        calls: Vec::new(),
        unknown: Vec::new(),
    };
    for node in scan.nodes().filter(is_own).iter() {
        if node.kind() == Kind::Path && node.name() != name {
            // A glob import could bring it in.
            let has_glob = imports.iter().any(|path| path.ends_with("::*"));
            let is_it = |row: &(&str, &str)| {
                names(file, imports, node.path(), *row) || has_glob && node.path() == row.1
            };
            let listed = called().find(is_it).filter(|_| !is_variable(&node));
            if let Some((_, called)) = listed {
                let at = node.parent().filter(|_| node.is_callee()).unwrap_or(node);
                out.calls.push(Found {
                    what: called.to_string(),
                    is_behind_a_look: is_behind_a_look(at),
                });
            }
        }
        let Some(words) = argv(&node) else {
            continue;
        };
        let (verb, does) = does(&words);
        // Elsewhere a list of words is an argv only when git gets it.
        let is_argv = is_ours(file) || verb == "pr" || is_run(file, scan, node);
        if does == Does::Write && is_argv {
            out.writes.push(Found {
                what: verb,
                is_behind_a_look: is_behind_a_look(node),
            });
        } else if does == Does::Unknown && is_run(file, scan, node) {
            match verb.as_str() {
                "" => out.writes.push(Found {
                    what: "?".to_string(),
                    is_behind_a_look: is_behind_a_look(node),
                }),
                _ => out.unknown.push(verb),
            }
        }
    }
    let holds = !out.writes.is_empty() || !out.calls.is_empty() || !out.unknown.is_empty();
    (holds || place.is_some()).then_some(out)
}

/// The words of an array or `vec!` that holds one, "" for each that can't be read. An array of
/// arrays holds none, and each of those is read alone.
fn argv<'s>(node: &Node<'s>) -> Option<Vec<&'s str>> {
    let words = match node.kind() {
        Kind::Array => node.elems(),
        Kind::Macro if node.is_named("vec") && node.src().contains('"') => node.args(),
        _ => return None,
    };
    let said = |word: &Node<'s>| match word.kind() {
        Kind::MethodCall => word.receiver()?.value(),
        Kind::Call if word.is_named("String::from") => word.arg(0)?.value(),
        _ => word.value(),
    };
    let words: Vec<_> = words.iter().map(|word| said(&word)).collect();
    words.iter().any(Option::is_some).then(|| {
        let words = words.into_iter();
        words.map(Option::unwrap_or_default).collect()
    })
}

/// The `let` that binds what `node` becomes, unless a call takes it or it is awaited first.
fn bound<'s>(node: Node<'s>) -> Option<Node<'s>> {
    let mut at = node;
    loop {
        let up = at.parent()?;
        match up.kind() {
            Kind::Local => return Some(up),
            Kind::Await | Kind::Call | Kind::Closure | Kind::Fn => return None,
            Kind::MethodCall if up.args().iter().any(|arg| arg == at) => return None,
            Kind::Stmt if up.has_semi() => return None,
            _ => at = up,
        }
    }
}

/// Where `node` is handed on in the end, in order: followed through each name it is bound to.
fn ends<'s>(scan: &'s Scan, node: Node<'s>) -> Vec<Node<'s>> {
    let Some(local) = bound(node) else {
        return vec![node];
    };
    let name = local.pat().unwrap_or_default();
    let name = name.trim_start_matches("mut ");
    let block = local.parent().expect("a statement sits in a block");
    // The next one of that name in this block takes it over, once it has read this one.
    let next = std::iter::successors(local.next(), |later| later.next());
    let is_again = |later: &Node| {
        let pat = later.pat().filter(|_| later.kind() == Kind::Local);
        pat.is_some_and(|pat| pat.trim_start_matches("mut ") == name)
    };
    let until = next.into_iter().find(is_again).map(|later| later.at().end);
    let uses = scan.nodes().kind(Kind::Path).after(&local).within(&block);
    let uses = uses
        .filter(|path| path.path() == name && until.is_none_or(|until| path.at().start < until));
    let is_changed = |path: &Node| {
        let up = path.parent().filter(|up| up.kind() == Kind::MethodCall);
        up.is_some_and(|up| matches!(up.name(), "extend" | "extend_from_slice" | "push"))
    };
    let uses: Vec<_> = uses.iter().filter(|path| !is_changed(path)).collect();
    let mut ends: Vec<_> = uses.iter().flat_map(|path| ends(scan, *path)).collect();
    if ends.is_empty() {
        ends.push(node);
    }
    ends
}

/// Whether a git runner gets `node`.
fn is_run(file: &str, scan: &Scan, node: Node) -> bool {
    ends(scan, node).iter().any(|end| {
        let ups = std::iter::successors(end.parent(), |up| up.parent());
        let calls = |up: &Node| matches!(up.kind(), Kind::Call | Kind::MethodCall);
        let mut ups = ups.take_while(|up| !matches!(up.kind(), Kind::Block | Kind::Closure));
        ups.any(|up| calls(&up) && is_runner(file, up.name()))
    })
}

fn is_ahead(look: Node, call: Node) -> bool {
    let ups =
        |node| -> Vec<_> { std::iter::successors(Some(node), |up: &Node| up.parent()).collect() };
    let (ours, theirs) = (ups(look), ups(call));
    // From the outside in, as far as both are in the same node.
    let both = ours.iter().rev().zip(theirs.iter().rev());
    let shared = both.take_while(|(one, other)| one == other).count();
    let below = |ups: &[Node]| ups.len().checked_sub(shared + 1).map(|at| ups[at].kind());
    let is_other_arm = match ours[ours.len() - shared].kind() {
        Kind::Match => below(&ours) == Some(Kind::Arm) && below(&theirs) == Some(Kind::Arm),
        Kind::If => {
            let fork = ours[ours.len() - shared];
            let arms = [fork.body(), fork.else_body()];
            let is_arm = |ups: &[Node]| {
                let arm = ups.len().checked_sub(shared + 1).map(|at| ups[at]);
                arm.is_some() && arms.contains(&arm)
            };
            is_arm(&ours) && is_arm(&theirs)
        }
        _ => false,
    };
    look.at().start < call.at().start && !is_other_arm
}

/// Whether the look's refusal can stop anything.
fn is_used(look: &Node) -> bool {
    const LOST: [&str; 5] = [
        "is_ok",
        "ok",
        "unwrap_or",
        "unwrap_or_default",
        "unwrap_or_else",
    ];
    let chain = look.chain_names();
    if chain.iter().any(|link| LOST.contains(&link.as_str())) {
        return false;
    }
    let whole = look.chain().last().copied().unwrap_or(*look);
    chain.iter().any(|link| link == "?")
        || match whole.parent() {
            Some(up) if up.kind() == Kind::Stmt => !up.has_semi(),
            Some(up) if up.kind() == Kind::Call => up.name() != "drop",
            Some(up) if up.kind() == Kind::Local => {
                up.pat().is_some_and(|pat| !pat.starts_with('_'))
            }
            _ => true,
        }
}

/// The fns of [`CALLED`].
fn called() -> impl Iterator<Item = (&'static str, &'static str)> {
    CALLED.iter().map(|row| (row.0, row.1))
}

/// What is wrong with `bodies`, by the lists above.
fn judge(bodies: &[Body]) -> Vec<String> {
    let mut wrong = Vec::new();
    for body in bodies {
        let site = (body.file.as_str(), body.name.as_str());
        let here = format!("{} {}", site.0, site.1);
        let exempt = EXEMPT.iter().find(|row| (row.0, row.1) == site);
        let held = CALLED.iter().find(|row| (row.0, row.1) == site);
        let is_called = held.is_some();
        for write in &body.writes {
            let verb = write.what.as_str();
            if held.is_some_and(|row| !row.2.contains(&verb)) {
                wrong.push(format!(
                    "{here}: \"{verb}\" is no verb that it is listed for"
                ));
            }
        }
        for verb in &body.unknown {
            wrong.push(format!("{here}: \"{verb}\" is a verb that the table lacks"));
        }
        if body.looks && (is_called || exempt.is_some()) {
            wrong.push(format!("{here}: listed, and looks itself"));
        }
        if !body.looks && LOOKS.contains(&site) {
            wrong.push(format!("{here}: a look that calls none"));
        }
        for write in body.writes.iter().filter(|write| !write.is_behind_a_look) {
            let is_it = |(verb, _): &(&str, usize)| *verb == write.what;
            let is_listed = exempt.is_some_and(|row| row.2.iter().any(is_it));
            if !is_called && !is_listed {
                let verb = &write.what;
                wrong.push(format!("{here}: \"{verb}\" without a look ahead of it"));
            }
        }
        for call in body.calls.iter().filter(|call| !call.is_behind_a_look) {
            if !is_called {
                let name = &call.what;
                wrong.push(format!("{here}: calls {name} without a look ahead of it"));
            }
        }
    }
    let of = |site: (&str, &str)| -> Vec<&Body> {
        let is_it = |body: &&Body| (body.file.as_str(), body.name.as_str()) == site;
        bodies.iter().filter(is_it).collect()
    };
    let listed = LOOKS.iter().copied().chain(called());
    for site in listed.chain(EXEMPT.iter().map(|row| (row.0, row.1))) {
        let found = of(site).len();
        if found != 1 {
            wrong.push(format!("{} {}: listed, found {found}x", site.0, site.1));
        }
    }
    for site in called() {
        let mut calls = bodies.iter().flat_map(|body| &body.calls);
        if !of(site).is_empty() && !calls.any(|call| call.what == site.1) {
            wrong.push(format!(
                "{} {}: listed, and nothing calls it",
                site.0, site.1
            ));
        }
    }
    for (file, name, verbs, _) in &EXEMPT {
        for body in of((file, name)) {
            for (verb, times) in *verbs {
                let holds = body.writes.iter().filter(|write| write.what == *verb);
                let holds = holds.count();
                if holds != *times {
                    wrong.push(format!(
                        "{file} {name}: listed for {times}x \"{verb}\", and holds {holds}x"
                    ));
                }
            }
        }
    }
    wrong
}

/// Whether `file` is a module that only tests have, by the `mod` line of its parent.
fn is_for_tests(files: &[(String, String)], file: &str) -> bool {
    let stem = file.trim_end_matches(".rs").trim_end_matches("/mod");
    let (folder, name) = stem.rsplit_once('/').unwrap_or(("", stem));
    let parents = match folder {
        "" => vec!["lib.rs".to_string()],
        _ => vec![format!("{folder}.rs"), format!("{folder}/mod.rs")],
    };
    let line = format!("mod {name};");
    files.iter().any(|(parent, text)| {
        let is_parent = parents.contains(parent) && parent != file;
        is_parent
            && (text.contains(&line)
                && test_code(parent, text)
                    .iter()
                    .any(|at| text[at.clone()].ends_with(&line))
                || is_for_tests(files, parent))
    })
}

/// The app's own files that could hold an argv or a call of the lists.
fn app_files() -> Vec<(String, String)> {
    let mut files = sources();
    let is_app = |(file, text): &(String, String)| {
        let runs = ["run_git", "run_gh"].iter().any(|run| text.contains(run));
        (is_ours(file) || runs) && !is_for_tests(&files, file)
    };
    let keep: Vec<_> = files.iter().map(is_app).collect();
    let mut keep = keep.into_iter();
    files.retain(|_| keep.next() == Some(true));
    files
}

#[test]
fn every_write_of_a_working_tree_looks_for_junctions_first() {
    let files = app_files();
    let bodies = files.iter().flat_map(|(file, text)| read(file, text));
    assert_eq!(judge(&bodies.collect::<Vec<_>>()), Vec::<String>::new());
}

/// What the change of `file` from `old` to `new` makes wrong. Rows of files that aren't read
/// here miss their fns before and after.
fn added(file: &str, old: &str, new: &str) -> Vec<String> {
    let (before, mut now) = (judge(&read(file, old)), judge(&read(file, new)));
    now.retain(|line| !before.contains(line));
    now
}

/// [`added`] by `to` in place of the one `from` in `file`.
fn with(file: &str, from: &str, to: &str) -> Vec<String> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src").join(file);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path:?}: {e}"));
    let text = text.replace("\r\n", "\n");
    assert_eq!(text.matches(from).count(), 1, "{file}: {from}");
    added(file, &text, &text.replace(from, to))
}

/// [`added`] by a new file that imports the guard and holds `code`.
fn beside(code: &str) -> Vec<String> {
    added(
        "git/new.rs",
        "",
        &format!("use crate::git::junction_guard;\n{code}\n"),
    )
}

#[test]
fn a_route_without_its_look_is_named() {
    let look = "junction_guard::refuse(&repo_path, \"Resolve\", &[side]).await?;";
    assert_eq!(
        with("git/conflict.rs", look, ""),
        ["git/conflict.rs git_checkout_conflict_side_core: \"checkout\" without a look ahead of it"]
    );
    // In a fn that runs git for a route, the route is.
    let look =
        "junction_guard::refuse(&repo_path, \"Pull\", &[Writes::STASH_PUSH, rebase]).await?;";
    assert_eq!(
        with("git/pull_guard.rs", look, ""),
        ["git/pull_guard.rs git_pull_rebase_decided_autostash_core: calls decided_autostash_run \
          without a look ahead of it"]
    );
    // GitHub's tool runs its own git.
    let look = "crate::git::pr_checkout::refuse_gh_worktree_over_links(";
    assert_eq!(
        with("github/pr.rs", look, "look("),
        ["github/pr.rs gh_pr_checkout_worktree: calls worktree_checkout_args without a look ahead \
          of it"]
    );
    // A helper counts only while it looks itself.
    let look = "refuse_with(self, self.child.folder(), OP, &writes).await";
    assert_eq!(
        with("git/submodule/update.rs", look, "Ok(())"),
        ["git/submodule/update.rs refuse_set: a look that calls none"]
    );
}

#[test]
fn a_look_that_cant_stop_git_is_none() {
    let bare = ["git/new.rs f: \"switch\" without a look ahead of it"];
    let git = "run_git(Some(d), &[\"switch\", n], T).await?;";
    let look = "junction_guard::refuse(d, \"Switch\", &[w]).await";
    let f = |code: &str| {
        beside(&format!(
            "async fn f() -> AppResult<()> {{ {code} Ok(()) }}"
        ))
    };
    for code in [
        // Too late.
        format!("{git} {look}?;"),
        format!("let args = [\"switch\", n]; run_git(Some(d), &args, T).await?; {look}?;"),
        // On another arm.
        format!("if a {{ {look}?; }} else {{ {git} }}"),
        format!("match a {{ 1 => {look}?, _ => {{ {git} }} }}"),
        // Its answer is lost.
        format!("{look}; {git}"),
        format!("let _ = {look}; {git}"),
        format!("{look}.ok(); {git}"),
        format!("{look}.unwrap_or_default(); {git}"),
        format!("drop({look}); {git}"),
        format!("std::mem::drop({look}); {git}"),
        // Another fn of that name.
        format!("refuse(d, \"Switch\", &[w]).await?; {git}"),
        format!("other::refuse(d, \"Switch\", &[w]).await?; {git}"),
        // In a fn of its own, which nothing calls.
        format!("async fn g() -> AppResult<()> {{ {look} }} {git}"),
    ] {
        assert_eq!(f(&code), bare, "{code}");
    }
    for code in [
        format!("{look}?; {git}"),
        format!("let mut args = vec![\"switch\"]; {look}?; args.push(n); run_git(&args).await?;"),
        format!("if a {{ {look}?; }} {git}"),
        format!("match a {{ 1 => {{ {look}?; {git} }} _ => {{}} }}"),
        format!("if let Err(e) = {look} {{ return Err(e); }} {git}"),
        format!("let looked = {look}; looked?; {git}"),
        format!("drop({look}?); {git}"),
        format!("crate::git::{look}?; {git}"),
    ] {
        assert_eq!(f(&code), Vec::<String>::new(), "{code}");
    }
}

#[test]
fn every_writing_verb_needs_a_look() {
    for (verb, words) in [
        ("switch", r#""switch", n"#),
        (
            "switch",
            r#""-C", d, "-c", "a=b", "--no-pager", "switch", n"#,
        ),
        ("switch", r#"pin, "switch", n"#),
        ("checkout", r#""checkout", n"#),
        ("checkout", r#""checkout", "--ours", "--", n"#),
        ("checkout-index", r#""checkout-index", "-a""#),
        ("reset", r#""reset", "--hard", n"#),
        ("reset", r#""reset", "--merge""#),
        ("reset", r#""reset", "--keep", n"#),
        ("reset", r#""reset", mode, n"#),
        ("restore", r#""restore", "--", n"#),
        ("restore", r#""restore", "--staged", "--worktree", "--", n"#),
        ("restore", r#""restore", "-SW", n"#),
        ("restore", r#""restore", "--", "--staged""#),
        ("read-tree", r#""read-tree", "-m", "-u", n"#),
        ("read-tree", r#""read-tree", "-mu", n"#),
        ("read-tree", r#""read-tree", "-m", flag, n"#),
        ("read-tree", r#""read-tree", flags, n"#),
        ("merge", r#""merge", n"#),
        ("merge", r#""merge", "--abort""#),
        ("rebase", r#""rebase", "--continue""#),
        ("rebase", r#""rebase", "--skip""#),
        ("cherry-pick", r#""cherry-pick", n"#),
        ("revert", r#""revert", n"#),
        ("stash", r#""stash""#),
        ("stash", r#""stash", "-u""#),
        ("stash", r#""stash", "push""#),
        ("stash", r#""stash", "save""#),
        ("stash", r#""stash", "pop""#),
        ("stash", r#""stash", "apply", n"#),
        ("stash", r#""stash", "branch", n"#),
        ("stash", r#""stash", sub, n"#),
        ("stash", r#""stash", "--", "list""#),
        ("stash", r#""stash", "-m", "list""#),
        ("pull", r#""pull", flag"#),
        ("submodule", r#""submodule", "update""#),
        ("submodule--helper", r#""submodule--helper", "update""#),
        ("am", r#""am", n"#),
        ("bisect", r#""bisect", "start""#),
        ("sparse-checkout", r#""sparse-checkout", "set", n"#),
        ("sparse-checkout", r#""sparse-checkout", "--", "list""#),
        ("mv", r#""mv", a, b"#),
        ("commit", r#""commit", "-m", n"#),
        ("pr", r#""pr", "checkout", n"#),
        ("switch", r#""switch", &n[1..]"#),
        ("switch", r#"String::from("switch"), n"#),
        // What it runs can't be read.
        ("?", r#"op, "--abort""#),
    ] {
        let named = [format!(
            "git/new.rs f: \"{verb}\" without a look ahead of it"
        )];
        for argv in [format!("&[{words}]"), format!("&vec![{words}]")] {
            let code = format!("async fn f() {{ run_git_raw(Some(d), {argv}, T).await; }}");
            assert_eq!(beside(&code), named, "{argv}");
        }
    }
    // Owned words, words that are put together, and a const.
    let named = |name: &str| {
        [format!(
            "git/new.rs {name}: \"switch\" without a look ahead of it"
        )]
    };
    for code in [
        r#"fn f() -> Vec<String> { vec!["switch".to_string(), n.to_string()] }"#,
        r#"async fn f() { run_git(&[&NO_HOOKS[..], &["switch", n]].concat()).await; }"#,
        r#"async fn f() { let out = match a { 1 => ["switch", n], _ => b }; }"#,
    ] {
        assert_eq!(beside(code), named("f"), "{code}");
    }
    let code = r#"const F: [&str; 3] = ["-c", "a=b", "switch"];"#;
    assert_eq!(beside(code), named("F"));
    let code = r#"impl A { const F: [&str; 1] = ["switch"]; }"#;
    assert_eq!(beside(code), named("F"));
}

#[test]
fn what_writes_no_file_needs_none() {
    for words in [
        r#""reset", "--soft", n"#,
        r#""reset", "-q", "--", n"#,
        r#""restore", "--staged", "--", n"#,
        r#""read-tree", n"#,
        r#""read-tree", "-n", "-m", "-u", n"#,
        r#""read-tree", "-m", "HEAD""#,
        r#""read-tree", "-m", "--", n"#,
        r#""rebase", "--quit""#,
        r#""stash", "list""#,
        r#""submodule", "--quiet", "status""#,
        r#""log", "--", "switch""#,
        r#""config", "merge", n"#,
    ] {
        let code = format!("async fn f() {{ run_git_raw(Some(d), &[{words}], T).await; }}");
        assert_eq!(beside(&code), Vec::<String>::new(), "{words}");
    }
    for code in [
        r#"#[cfg(test)] async fn f() { run_git(&["switch", n]).await; }"#,
        r#"#[cfg(all(test, windows))] mod m { async fn f() { run_git(&["switch"]).await; } }"#,
    ] {
        assert_eq!(beside(code), Vec::<String>::new(), "{code}");
    }
}

#[test]
fn a_verb_the_table_lacks_is_named() {
    for code in [
        r#"async fn f() { run_git_raw(Some(d), &["replay", n], T).await; }"#,
        r#"async fn f() { let args = ["replay", n]; run_git(Some(d), &args, T).await; }"#,
        r#"async fn f() { let mut a = vec!["replay"]; a.push(n); child.run(&a, T).await; }"#,
        r#"async fn f() { checked_git(d, &[lead, &["replay", n]].concat()).await; }"#,
    ] {
        let named = ["git/new.rs f: \"replay\" is a verb that the table lacks"];
        assert_eq!(beside(code), named, "{code}");
    }
    let foreach = r#"async fn f() { run_git(d, &["submodule", "foreach", n], T).await; }"#;
    let named = ["git/new.rs f: \"submodule\" is a verb that the table lacks"];
    assert_eq!(beside(foreach), named);
}

#[test]
fn a_row_that_no_longer_fits_is_named() {
    let back = "async fn put_back(";
    let renamed = with("git/autostash.rs", back, "async fn popped(");
    assert_eq!(
        renamed,
        [
            "git/autostash.rs popped: \"stash\" without a look ahead of it",
            "git/autostash.rs popped: calls show_hidden without a look ahead of it",
            "git/autostash.rs put_back: listed, found 0x",
        ]
    );
    // Another verb in a fn that is listed for one.
    let checkout = r#"&["checkout", "--detach", "--force", sha]"#;
    assert_eq!(
        with(
            "git/compare.rs",
            checkout,
            r#"&["switch", "--detach", sha]"#
        ),
        [
            "git/compare.rs reuse_persistent_review_worktree: \"switch\" without a look ahead of \
             it",
            "git/compare.rs reuse_persistent_review_worktree: listed for 1x \"checkout\", and \
             holds 0x",
        ]
    );
    // A new caller, in another file.
    let caller = "async fn f() { crate::git::autostash::autostash_push(d).await; }";
    let named = ["git/new.rs f: calls autostash_push without a look ahead of it"];
    assert_eq!(beside(caller), named);
    for import in [
        "use super::autostash::*;",
        "use super::autostash::{autostash_push, settle};",
    ] {
        let caller = format!("{import} async fn f() {{ autostash_push(d).await; }}");
        assert_eq!(beside(&caller), named, "{import}");
    }
    // One that looks itself by now.
    let back = "async fn put_back(repo: &str, entry: StashEntry) -> AutostashOutcome {";
    let looks = format!("{back} junction_guard::refuse(repo, \"Stash\", &[]).await?;");
    let named = ["git/autostash.rs put_back: listed, and looks itself"];
    assert_eq!(with("git/autostash.rs", back, &looks), named);
}

#[test]
fn a_variable_with_the_name_of_a_listed_fn_is_no_call() {
    let named = ["git/new.rs f: calls put_back without a look ahead of it"];
    let f = |code: &str| {
        beside(&format!(
            "use super::autostash::*; async fn f() {{ {code} }}"
        ))
    };
    for code in [
        "let put_back = a; g(&put_back);",
        "let put_back = async |b: bool| g(b); if c { put_back(true).await; }",
        "let (d, put_back) = a; g(put_back.err());",
    ] {
        assert_eq!(f(code), Vec::<String>::new(), "{code}");
    }
    for code in [
        "put_back(d, e).await; let put_back = a;",
        "let put_back = put_back(d, e).await;",
        "if c { let put_back = a; } put_back(d, e).await;",
        "let A { put_back: a } = b; put_back(d, e).await;",
        "let put_back = a; super::autostash::put_back(d, e).await;",
    ] {
        assert_eq!(f(code), named, "{code}");
    }
}

/// A row lets nothing pass but the calls that it was written for.
#[test]
fn a_call_more_in_a_listed_fn_is_named() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/git/ops.rs");
    let text = std::fs::read_to_string(path).unwrap();
    let text = text.replace("\r\n", "\n");
    let at = text.find("async fn merge_local_pr(").unwrap();
    let at = at + text[at..].find("{\n").unwrap() + 2;
    let merges = "run_git(Some(d), &[\"merge\", n], T).await?;\n";
    let twice = [&text[..at], merges, &text[at..]].concat();
    assert_eq!(
        added("git/ops.rs", &text, &twice),
        ["git/ops.rs merge_local_pr: listed for 2x \"merge\", and holds 3x"]
    );
    let first = "    // Nothing was stashed, so there is nothing to unwind: behave like the plain";
    let resets = "run_git(Some(repo), &[\"reset\", \"--hard\"], T).await?;\n";
    assert_eq!(
        with("git/autostash.rs", first, &[resets, first].concat()),
        ["git/autostash.rs settle: \"reset\" is no verb that it is listed for"]
    );
}

/// No files are no clean answer.
#[test]
fn what_isnt_read_is_named() {
    let listed = LOOKS.iter().copied().chain(called());
    let listed = listed.chain(EXEMPT.iter().map(|row| (row.0, row.1)));
    let missing: Vec<_> = listed
        .map(|(file, name)| format!("{file} {name}: listed, found 0x"))
        .collect();
    assert_eq!(judge(&[]), missing);
}

/// The files of modules that only tests have are left out, and nothing else is.
#[test]
fn only_the_apps_own_files_are_read() {
    let files = app_files();
    let has = |file: &str| files.iter().any(|(name, _)| name == file);
    assert!(!has("git/junction_guard/route_scan.rs") && !has("git/junction_guard/look_tests.rs"));
    assert!(has(GUARD) && has("git/ops.rs") && has("git/submodule/mod.rs"));
    // It runs GitHub's tool, and no git itself.
    assert!(has("github/release.rs"));
    let mut all = Vec::new();
    let git = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/git");
    read_all(&git, &git, &mut all);
    let mut left_out: Vec<_> = all
        .iter()
        .map(|(file, _)| format!("git/{file}"))
        .filter(|file| !has(file))
        .collect();
    left_out.sort();
    assert_eq!(
        left_out,
        [
            "git/junction_guard/look_tests.rs",
            "git/junction_guard/route_scan.rs",
            "git/remote/stderr_canaries.rs",
        ]
    );
}
