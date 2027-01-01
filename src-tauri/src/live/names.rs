//! Names that Windows gives to no file. Other programs make such files all the same, as Git Bash
//! does for `2>nul`. Git for Windows lists them and can't open them, so a single one makes a
//! whole `git add` fail.

/// How many of them a sentence names.
const SHOWN: usize = 5;

/// A device's name, in any case and whatever comes after a dot: `nul`, `Con.txt`, `lpt1 .a.b`.
fn is_device(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or_default();
    let stem = stem.trim_end_matches(' ').to_lowercase();
    if ["con", "prn", "aux", "nul", "conin$", "conout$"].contains(&stem.as_str()) {
        return true;
    }
    let is_number = |c: char| "123456789\u{b9}\u{b2}\u{b3}".contains(c);
    let (port, numbers_from_zero) = match (stem.strip_prefix("com"), stem.strip_prefix("lpt")) {
        (Some(port), _) => (port, false),
        // Git refuses `lpt0` too, and takes `com0`.
        (_, Some(port)) => (port, true),
        _ => return false,
    };
    let mut number = port.chars();
    let is_port = |c: char| is_number(c) || numbers_from_zero && c == '0';
    number.next().is_some_and(is_port) && number.next().is_none()
}

/// Of a path as git spells it, any part counts.
fn is_odd(name: &str) -> bool {
    name.split('/')
        .any(|part| is_device(part) || part.ends_with(['.', ' ']))
}

/// Whether git can't take a file of this name in.
pub(crate) fn cant_be_saved(name: &str) -> bool {
    cfg!(windows) && is_odd(name)
}

/// Whether git can't keep a branch of this name in files, of those `git check-ref-format` takes: it has
/// one per branch, and a part before a `/` is a folder (measured, git 2.51.1). `com¹` and its like
/// count on every Windows, though from Windows 11 on git can make them (measured, git 2.56.1): a
/// Windows 10 that shares the repository can't.
pub(crate) fn cant_be_a_branch(name: &str) -> bool {
    cfg!(windows) && (is_odd(name) || name.contains(['"', '<', '>', '|']))
}

/// Whoever wrote to a file called `nul` meant to keep nothing of it.
pub(crate) fn is_thrown_away(name: &str) -> bool {
    let own = name.rsplit('/').next().unwrap_or_default();
    cfg!(windows) && own.eq_ignore_ascii_case("nul")
}

/// A name somebody else chose, so that it can't break a sentence, turn it around or end its
/// quotes.
pub(crate) fn plain(name: &str) -> String {
    plain_unquoted(name).replace('"', "?")
}

/// [`plain`] for a sentence without quotes around the name. A quote in it stays: with a `?` it
/// can be another file's name.
pub(crate) fn plain_unquoted(name: &str) -> String {
    let plain = |c: char| match c {
        '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => {
            '?'
        }
        c if c.is_control() => '?',
        c => c,
    };
    name.chars().map(plain).collect()
}

/// [`plain`] for a path between double quotes in a command that somebody pastes into a terminal:
/// `$` and the backtick can start another command there, and a curly quote ends the path in
/// PowerShell. The sentence tells the place itself elsewhere, without this change.
pub(crate) fn in_command(name: &str) -> String {
    plain(name).replace(['$', '`', '\u{201c}', '\u{201d}', '\u{201e}'], "?")
}

/// Why git can't save `names`, without the full stop.
pub(crate) fn why_unsaved(names: &[String]) -> String {
    let is_kept = |name: &String| name.split('/').any(is_device);
    match (names.iter().all(is_kept), names) {
        (true, [name]) => format!(
            "Windows keeps the name {} for itself, so git can't save this file",
            plain(name)
        ),
        (true, _) => format!(
            "Windows keeps the names {} for itself, so git can't save these files",
            listed(names)
        ),
        (false, [name]) => format!(
            "Windows can't open a file with the name \"{}\", so git can't save it",
            plain(name)
        ),
        (false, _) => format!(
            "Windows can't open files with the names {}, so git can't save them",
            listed(names)
        ),
    }
}

fn listed(names: &[String]) -> String {
    let mut shown: Vec<String> = names.iter().take(SHOWN).map(|name| plain(name)).collect();
    let last = match names.len().saturating_sub(SHOWN) {
        0 => shown.pop().unwrap_or_default(),
        more => format!("{more} more"),
    };
    format!("{} and {last}", shown.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_names_windows_gives_to_no_file() {
        for odd in [
            "nul",
            "NUL",
            "d/Con.txt",
            "aux.a.b",
            "aux .txt",
            "com1.log",
            "LPT9",
            "lpt0",
            "Lpt0.txt",
            "com\u{b2}",
            "conin$",
            "aux/a.txt",
            "foo.",
            "foo ",
            "sp /a.txt",
        ] {
            assert!(is_odd(odd), "{odd}");
            assert_eq!(cant_be_saved(odd), cfg!(windows));
        }
        for fine in [
            "null",
            "a/console.txt",
            "com0",
            "com10",
            "com",
            "lpt",
            "lpt00",
            "auxiliary",
            ".gitignore",
            "a.nul",
            ".aux",
            "a b.txt",
            "nested/",
        ] {
            assert!(!is_odd(fine), "{fine}");
        }
        for (name, is_thrown) in [
            ("nul", true),
            ("d/NUL", true),
            ("nul.txt", false),
            ("nul/a.txt", false),
        ] {
            assert_eq!(is_thrown_away(name), is_thrown && cfg!(windows), "{name}");
        }
    }

    #[test]
    fn a_branch_needs_a_name_that_a_file_can_have() {
        for odd in [
            "feat/nul", "con.x/a", "feat./x", "a\"b", "a<b", "a>b/c", "a|b",
        ] {
            assert_eq!(cant_be_a_branch(odd), cfg!(windows), "{odd}");
        }
        for fine in ["feat/null", "x.nul", "com0", "a'b", "a&b"] {
            assert!(!cant_be_a_branch(fine), "{fine}");
        }
    }

    #[test]
    fn only_a_name_without_quotes_around_it_keeps_its_own() {
        let name = "a\"b\n\u{202e}\u{61c}\u{2066}\u{7f}?.txt";
        assert_eq!(plain(name), "a?b??????.txt");
        assert_eq!(plain_unquoted(name), "a\"b??????.txt");
    }

    #[test]
    fn a_command_has_nothing_of_a_name_that_a_shell_acts_on() {
        for path in [r"C:\Users\a b\wt.1\(x) & 'y'", "/home/a b/wt.1/(x) & 'y'"] {
            assert_eq!(in_command(path), path);
        }
        for odd in [
            '"', '$', '`', '\u{201c}', '\u{201d}', '\u{201e}', '\n', '\u{1b}',
        ] {
            assert_eq!(in_command(&format!("a{odd}b")), "a?b", "{odd:?}");
        }
    }

    #[test]
    fn a_sentence_names_five_of_them() {
        let names = |all: &[&str]| all.iter().map(|one| one.to_string()).collect::<Vec<_>>();
        let of = |all: &[&str]| why_unsaved(&names(all));
        assert_eq!(
            of(&["aux.txt"]),
            "Windows keeps the name aux.txt for itself, so git can't save this file"
        );
        assert_eq!(
            of(&["aux.txt", "con"]),
            "Windows keeps the names aux.txt and con for itself, so git can't save these files"
        );
        assert_eq!(
            of(&["a.", "aux", "b.", "c.", "d.", "e.", "f."]),
            "Windows can't open files with the names a., aux, b., c., d. and 2 more, so git can't save them"
        );
        assert_eq!(
            of(&["\u{202e}x "]),
            "Windows can't open a file with the name \"?x \", so git can't save it"
        );
    }
}
