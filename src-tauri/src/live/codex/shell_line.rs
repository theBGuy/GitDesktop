//! Takes the shell off a command line that Codex wrapped in one, for the row and the notes.

/// How the shells of one family are told what to run.
struct Family {
    names: &'static [&'static str],
    /// Flags that run nothing and take no value of their own. Another one may, so a line with it
    /// stays whole.
    flags: &'static [&'static str],
    script: &'static [&'static str],
    any_case: bool,
}

const FAMILIES: [Family; 3] = [
    Family {
        names: &["powershell", "pwsh"],
        flags: &["-noprofile", "-nologo", "-noninteractive", "-login"],
        script: &["-command", "-c"],
        any_case: true,
    },
    Family {
        names: &["cmd"],
        flags: &["/d", "/s", "/q"],
        script: &["/c"],
        any_case: true,
    },
    // Their flags mean something else in capitals: fish runs what follows its `-C` as well.
    Family {
        names: &["bash", "sh", "zsh", "dash", "fish"],
        flags: &["-l", "-i", "--login", "--noprofile", "--norc"],
        script: &["-c", "-lc"],
        any_case: false,
    },
];

/// The script of a `line` that only hands one to a shell. Any other line comes back as it is: a
/// note may be long, and never leaves out something that runs.
pub(super) fn without_shell(line: &str) -> String {
    script(line).unwrap_or_else(|| line.to_string())
}

fn script(line: &str) -> Option<String> {
    let mut words = words(line)?;
    let script = words.pop()?;
    let (program, flags) = words.split_first()?;
    let (takes_script, flags) = flags.split_last()?;
    let name = program.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    let family = FAMILIES
        .iter()
        .find(|family| family.names.contains(&name))?;
    let is_one = |flag: &str, known: &[&str]| match family.any_case {
        true => known.iter().any(|known| flag.eq_ignore_ascii_case(known)),
        false => known.contains(&flag),
    };
    let is_plain =
        is_one(takes_script, family.script) && flags.iter().all(|flag| is_one(flag, family.flags));
    // A lone `-` reads the script from elsewhere, and another flag isn't one.
    let is_script = !script.trim().is_empty() && !script.starts_with('-');
    (is_plain && is_script).then_some(script)
}

/// The words of a POSIX-quoted line. `None` where an open quote or a bare sign of the shell's
/// makes it anything but a list of words.
fn words(line: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut characters = line.chars();
    while let Some(c) = characters.next() {
        if c.is_ascii_whitespace() {
            words.extend(word.take());
            continue;
        }
        let word = word.get_or_insert_default();
        match c {
            '\'' => loop {
                match characters.next()? {
                    '\'' => break,
                    c => word.push(c),
                }
            },
            '"' => loop {
                match characters.next()? {
                    '"' => break,
                    '\\' => match characters.next()? {
                        c @ ('"' | '\\' | '$' | '`') => word.push(c),
                        c => word.extend(['\\', c]),
                    },
                    c => word.push(c),
                }
            },
            '\\' => word.push(characters.next()?),
            c if c.is_ascii_alphanumeric() || "+-_./:=@,%^]".contains(c) => word.push(c),
            _ => return None,
        }
    }
    words.extend(word);
    Some(words)
}
