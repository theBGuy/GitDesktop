//! Concrete paths handed to git as pathspecs.
//!
//! Every command here takes paths the USER picked from a list, never a pattern
//! they typed, so each one must match itself and nothing else.
//!
//! Deliberately NOT routed through this, because a caller may legitimately pass
//! a glob: `git_untrack` and `git_force_add` (the "untrack all `*.log`" menu
//! form), plus the `git_stage_core` / `git_unstage_core` / `git_stash_paths_core`
//! cores — the stash one literalizes only its internal re-feed
//! (`git_stash_paths_core`'s `unselected_staged`), never the caller's `paths`.
//! Their callers literalize instead: untrack the `ChangesContextMenu` untrack
//! items, `ChangesPanel`'s `untrackSelected` and `RepositoryFilesDialog`'s
//! `runUntrack`; force-add `RepositoryFilesDialog`'s `runForceAdd`; stage
//! `ChangesPanel`'s `stageGuarded` and the `useMarkConflictResolved` hook;
//! unstage `ChangesPanel`'s `unstagePaths` helper; stash its `confirmStash`.
//!
//! The MCP write tools do NOT belong on that list: they literalize at the tool
//! boundary in `mcp_server::write_git::literal_pathspecs`, with `literal: false`
//! as the deliberate-glob escape hatch. See that helper for the tools it covers
//! and why `discard_changes` is the exception.
//!
//! Keep this list true — it reads as the authoritative "stays raw" set.

use std::collections::HashSet;

/// Turns globbing off for the one pathspec that it leads.
pub(super) const LITERAL: &str = ":(literal)";

/// A concrete path as a pathspec that matches only itself.
///
/// Pathspecs glob, and git tries a literal match FIRST, so a raw path is not
/// safe merely because it names a real file: with a sibling `src/app/s/page.tsx`
/// present, `git restore -- src/app/[slug]/page.tsx` discards BOTH files'
/// uncommitted changes (measured, git 2.51.1). `:(literal)` turns globbing off
/// for the term. Escaping the metacharacters instead does not work here — the
/// escaped form of a directory matches nothing at all.
///
/// An empty path stays empty: a bare `:(literal)` matches EVERYTHING, and the
/// callers' `!is_empty()` guards would wave it through.
pub(crate) fn literal(path: &str) -> String {
    if path.is_empty() {
        return String::new();
    }
    format!("{LITERAL}{path}")
}

/// Whether `path` is a [`literal`] one that is spelled the way git lists names. Git resolves an
/// absolute path, and an empty, `.` or `..` segment, so what it lists has another spelling there.
pub(super) fn spelled_as_listed(path: &str) -> bool {
    path.strip_prefix(LITERAL).is_some_and(|name| {
        // One slash at the end is how git lists a repository inside.
        let name = name.strip_suffix('/').unwrap_or(name);
        // Git on Windows takes a backslash as a separator too.
        let mut segments = name.split(['/', '\\']);
        let on_a_drive = segments.clone().next().is_some_and(|it| it.ends_with(':'));
        !on_a_drive && !segments.any(|segment| matches!(segment, "" | "." | ".."))
    })
}

/// `paths` without those that lie under another one of the list, for a command that changes the
/// index: a file and a folder of one name can't both be in it, so once git puts one there, a path
/// that names the other can match nothing and fail the whole call.
///
/// For `stash push` the upper path does the whole job. `git add` or `restore --staged` of it
/// alone can leave a conflict below it, without an error, so Stage and Unstage send the whole
/// list first and this one only after git refused, with every conflict kept in it.
///
/// Only [`literal`] paths count, in either role. Names compare byte for byte, since `Gone` and
/// `gone/new.txt` are two entries, and a path that isn't [`spelled_as_listed`] stays.
pub(crate) fn outermost(paths: &[String]) -> Vec<&str> {
    let named: HashSet<&str> = paths
        .iter()
        .filter_map(|path| path.strip_prefix(LITERAL))
        .collect();
    let covered = |name: &str| {
        name.match_indices('/').any(|(at, _)| {
            let folder = &name[..=at];
            named.contains(&name[..at]) || (folder != name && named.contains(folder))
        })
    };
    paths
        .iter()
        .map(String::as_str)
        .filter(|path| {
            !(spelled_as_listed(path) && path.strip_prefix(LITERAL).is_some_and(covered))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_stays_empty_and_metacharacters_are_disarmed() {
        // A bare `:(literal)` would match the whole repo past an is_empty guard.
        assert_eq!(literal(""), "");
        assert_eq!(literal("a[b]"), ":(literal)a[b]");
    }

    #[test]
    fn only_a_literal_path_without_anything_to_resolve_is_spelled_as_listed() {
        let listed = ["gone", "gone/", "gone/new.txt", "a:b/c", "..a/b", ".a/b."];
        let others = [
            "",
            "/",
            "/gone",
            "C:/gone",
            "C:\\gone",
            "./gone",
            "gone/.",
            "p/../gone",
            "p\\..\\gone",
            "..",
            "a//b",
            "a\\\\b",
            "gone//",
        ];
        for name in listed {
            assert!(spelled_as_listed(&literal(name)), "{name}");
            assert!(!spelled_as_listed(name), "raw {name}");
        }
        for name in others {
            assert!(!spelled_as_listed(&literal(name)), "{name}");
        }
    }

    #[test]
    fn outermost_leaves_out_only_a_literal_path_under_another_one() {
        // `~` marks a literal path. Each row is a list and what is kept of it.
        let table: &[(&[&str], &[&str])] = &[
            (&[], &[]),
            // At any depth, and in any order.
            (&["~gone", "~gone/a/b/c.txt"], &["~gone"]),
            (&["~gone/a/b/c.txt", "~gone/a", "~gone"], &["~gone"]),
            (
                &["~z", "~d/e/f.txt", "~a", "~d/e", "~d/g.txt"],
                &["~z", "~a", "~d/e", "~d/g.txt"],
            ),
            (&["~b", "~a", "~b"], &["~b", "~a", "~b"]),
            // A shared start is no folder.
            (
                &["~gone", "~gone-b/x", "~gone.txt", "~gon"],
                &["~gone", "~gone-b/x", "~gone.txt", "~gon"],
            ),
            // A raw path can be a pattern, so it neither covers nor is covered.
            (&["~gone", "gone/new.txt"], &["~gone", "gone/new.txt"]),
            (&["gone", "~gone/new.txt"], &["gone", "~gone/new.txt"]),
            (&["gone", "gone/new.txt"], &["gone", "gone/new.txt"]),
            (
                &["~src", "~src/../other.txt"],
                &["~src", "~src/../other.txt"],
            ),
            (
                &["~src", "~src/a\\..\\..\\other.txt"],
                &["~src", "~src/a\\..\\..\\other.txt"],
            ),
            (&["~src", "~src/..a/b"], &["~src"]),
            (&["~dir", "~dir/./x.txt"], &["~dir", "~dir/./x.txt"]),
            (&["~dir", "~dir//x.txt"], &["~dir", "~dir//x.txt"]),
            (&["~dir", "~dir/x.txt/"], &["~dir"]),
            // With a slash at the end: under the bare name, and above what is in the folder.
            (&["~gone/", "~gone"], &["~gone"]),
            (&["~dir/x.txt", "~dir/"], &["~dir/"]),
            (&["~gone/", "~gone/"], &["~gone/", "~gone/"]),
            (&["~Gone", "~gone/new.txt"], &["~Gone", "~gone/new.txt"]),
        ];
        let spelled = |paths: &[&str]| -> Vec<String> {
            let spell = |path: &&str| match path.strip_prefix('~') {
                Some(name) => literal(name),
                None => path.to_string(),
            };
            paths.iter().map(spell).collect()
        };
        for (list, kept) in table {
            assert_eq!(outermost(&spelled(list)), spelled(kept), "{list:?}");
        }
    }
}
