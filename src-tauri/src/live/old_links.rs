//! What v0.18.1 made of a plan or report before it stored it: links to local files became words.
//!
//! A port of that version's `src/lib/ai/local-file-links.ts`, kept as it was with its oddities: an
//! import finds a stored text in its answer by doing the same to that answer again. So nothing here
//! is to be improved, and a text read otherwise than there is only not found.

use std::collections::HashMap;

use super::artifacts::{is_space, trim};

/// Where a `file:` link points: its raw URL, and where its source ends.
struct Target<'a> {
    url: &'a str,
    end: usize,
}

type Definitions<'a> = HashMap<String, &'a str>;

/// The nesting cmark allows in a link destination.
const MAX_PAREN_DEPTH: usize = 32;

/// `text` without its links to local files, as v0.18.1 stored it.
pub(super) fn without_local_file_links(text: &str) -> String {
    let has_any = text
        .as_bytes()
        .windows(5)
        .any(|part| part.eq_ignore_ascii_case(b"file:"));
    if !has_any {
        return text.to_owned();
    }
    let Some((open, info, close)) = whole_fence(text) else {
        return clean_blocks(text);
    };
    let is = |name: &&str| trim(info).eq_ignore_ascii_case(name);
    if !["", "md", "markdown", "text"].iter().any(is) {
        return text.to_owned();
    }
    let inner = clean_blocks(&text[open..close]);
    format!("{}{inner}{}", &text[..open], &text[close..])
}

/// `line` without its first characters that are spaces or quote marks.
fn after_quotes(line: &str) -> &str {
    line.trim_start_matches(|c| is_space(c) || c == '>')
}

fn is_space_in_line(c: char) -> bool {
    is_space(c) && c != '\n'
}

/// `text` after the mark of a list item and the space below it, if it begins with one.
fn after_list_mark(text: &str) -> Option<&str> {
    let digits = text.len() - text.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let rest = match digits {
        0 => text.strip_prefix(['-', '*', '+'])?,
        1..=9 => text[digits..].strip_prefix(['.', ')'])?,
        _ => return None,
    };
    let after = rest.trim_start_matches(is_space);
    (after.len() < rest.len()).then_some(after)
}

/// The marks of the fence that a line is, and the words after them.
fn fence(line: &str) -> Option<(&str, &str)> {
    let mut rest = after_quotes(line);
    while let Some(after) = after_list_mark(rest) {
        rest = after;
    }
    let mark = rest.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let after = rest.trim_start_matches(mark);
    let marks = &rest[..rest.len() - after.len()];
    let info = after.trim_start_matches(|c| is_space_in_line(c) && c != '\r');
    let info = info.split(['\r', '\n']).next().unwrap_or_default();
    (marks.len() >= 3).then_some((marks, info))
}

/// Whether a trimmed line closes a fence opened with `marks`.
fn is_close(line: &str, marks: &str) -> bool {
    line.starts_with(marks) && line.trim_start_matches(&marks[..1]).is_empty()
}

/// In text that is one backtick fence from its first line to its last: where its content begins,
/// the words after its first fence, and where its last line begins.
fn whole_fence(text: &str) -> Option<(usize, &str, usize)> {
    let fenced = text.trim_start_matches(is_space);
    let after = fenced.trim_start_matches('`');
    let marks = &fenced[..fenced.len() - after.len()];
    let info = &after[..after.find(['\n', '`'])?];
    let open = text.len() - after.len() + info.len() + 1;
    let info = info.strip_suffix('\r').unwrap_or(info);
    if marks.len() < 3 || !text[..open].ends_with('\n') || info.contains('\r') {
        return None;
    }
    let close = text.trim_end_matches(is_space).rfind('\n')? + 1;
    if close < open || !is_close(trim(&text[close..]), marks) {
        return None;
    }
    for line in text[open..close].split('\n') {
        match fence(line) {
            Some((own, info)) if own.starts_with(marks) && !info.contains('`') => {
                // One without words closes the first, so the text holds separate blocks.
                if info.is_empty() {
                    return None;
                }
                break;
            }
            _ => {}
        }
    }
    Some((open, info, close))
}

/// The name and the address of a line that defines a link to a local file.
fn definition(line: &str) -> Option<(&str, &str)> {
    let rest = after_quotes(line).strip_prefix('[')?;
    let (name, rest) = rest.split_once(']')?;
    let is_name = !name.starts_with('^') && !name.contains('[');
    if !is_name || name.is_empty() || is_longer(name, 999) {
        return None;
    }
    let to = rest.strip_prefix(':')?.trim_start_matches(is_space_in_line);
    let (url, rest) = match to.strip_prefix('<') {
        Some(to) => {
            let url = &to[..to.find(['<', '>', '\n'])?];
            (url, to[url.len()..].strip_prefix('>')?)
        }
        None => to.split_at(
            to.find(|c| is_space(c) || matches!(c, '<' | '>'))
                .unwrap_or(to.len()),
        ),
    };
    if !starts_as_file(url) || url.len() == 5 {
        return None;
    }
    let title = rest.trim_start_matches(is_space_in_line);
    let is_apart = title.len() < rest.len();
    let after = match title.chars().next() {
        Some(quote @ ('"' | '\'')) if is_apart => title[1..].split_once(quote),
        Some('(') if is_apart => title[1..].split_once(')').filter(|(t, _)| !t.contains('(')),
        _ => Some(("", rest)),
    };
    let (words, after) = after?;
    (!words.contains('\n') && trim(after).is_empty()).then_some((name, url))
}

/// Whether a line starts its own block, so no inline span reaches it from above.
fn starts_block(line: &str) -> bool {
    let line = after_quotes(line);
    let heading = line.trim_start_matches('#');
    let is_heading = (1..=6).contains(&(line.len() - heading.len()));
    (is_heading && heading.starts_with(is_space))
        || line.starts_with('|')
        || after_list_mark(line).is_some()
}

/// Cleans Markdown block by block, leaving its fenced code alone.
fn clean_blocks(text: &str) -> String {
    // Each with whether it is code.
    let mut blocks: Vec<(bool, &str)> = Vec::new();
    let mut definitions = Definitions::new();
    let mut open: Option<(&str, bool)> = None;
    // Where the prose that isn't in `blocks` yet begins, and where this line does.
    let (mut from, mut at) = (0, 0);
    for line in text.split_inclusive('\n') {
        let (start, end) = (at, at + line.len());
        at = end;
        let is_quoted = line.trim_start_matches(is_space).starts_with('>');
        // Leaving a quote closes the fence it holds.
        open = open.filter(|(_, in_quote)| is_quoted || !in_quote);
        if let Some((marks, _)) = open {
            blocks.push((true, line));
            from = end;
            if is_close(after_quotes(line).trim_end_matches(is_space), marks) {
                open = None;
            }
            continue;
        }
        let opened =
            fence(line).filter(|(marks, info)| marks.starts_with('~') || !info.contains('`'));
        if let Some((marks, _)) = opened {
            blocks.push((false, &text[from..start]));
            blocks.push((true, line));
            open = Some((marks, is_quoted));
            from = end;
        } else if let Some((name, url)) = definition(line) {
            blocks.push((false, &text[from..start]));
            definitions.entry(reference_key(name)).or_insert(url);
            from = end;
        } else if after_quotes(line).is_empty() || starts_block(line) {
            blocks.push((false, &text[from..start]));
            from = start;
        }
    }
    blocks.push((false, &text[from..]));
    let cleaned = blocks.into_iter().map(|(is_code, block)| {
        if is_code {
            block.to_owned()
        } else {
            clean_inline(block, &definitions)
        }
    });
    cleaned.collect()
}

/// The next place from `from` on that may begin or end something, and its length.
fn next_token(text: &str, from: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    (from..bytes.len()).find_map(|at| {
        let length = match (bytes[at], bytes.get(at + 1)) {
            (b'\\', Some(next)) if next.is_ascii_punctuation() => 2,
            (b'`', _) => bytes[at..].iter().take_while(|byte| **byte == b'`').count(),
            (b'!', Some(b'[')) => 2,
            (b'[' | b']', _) => 1,
            (b'<', _) if is_file_at(bytes, at + 1) => 6,
            (b'f' | b'F', _) if is_file_at(bytes, at) => 5,
            _ => return None,
        };
        Some((at, length))
    })
}

fn is_file_at(text: &[u8], at: usize) -> bool {
    text.get(at..at + 5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case(b"file:"))
}

fn starts_as_file(text: &str) -> bool {
    is_file_at(text.as_bytes(), 0)
}

/// Cleans one run of prose: no fenced code, and no block boundary an inline span could not cross.
fn clean_inline(text: &str, definitions: &Definitions) -> String {
    let mut out: Vec<String> = Vec::new();
    // The `[` that are open: their place in `out`, and where their label begins.
    let mut opens: Vec<(usize, usize)> = Vec::new();
    // Where the runs of backticks begin, by their length.
    let mut runs: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut at = 0;
    while let Some(start) = text[at..].find('`').map(|found| at + found) {
        let length = text[start..].len() - text[start..].trim_start_matches('`').len();
        runs.entry(length).or_default().push(start);
        at = start + length;
    }
    let mut pos = 0;
    while let Some((start, length)) = next_token(text, pos) {
        let (token, after) = (&text[start..start + length], start + length);
        out.push(text[pos..start].to_owned());
        pos = after;
        match token {
            "[" | "![" => {
                opens.push((out.len(), after));
                out.push(token.to_owned());
            }
            "]" => {
                let open = opens.pop();
                let target = open.and_then(|(_, label)| {
                    if text[after..].starts_with('(') {
                        inline_target(text, after)
                    } else {
                        reference_target(text, label, start, definitions)
                    }
                });
                if let (Some((open, _)), Some(target)) = (open, target) {
                    let label: String = out.drain(open..).skip(1).collect();
                    out.push(label_for(&label, target.url));
                    pos = target.end;
                    continue;
                }
                out.push(token.to_owned());
                // Another scheme's destination is never read for a bare file URL.
                if open.is_some() && link_open(text, after).is_none() {
                    if let Some(rest) = text[after..].strip_prefix('(') {
                        let is_end = |c| is_space(c) || matches!(c, '(' | ')');
                        pos = after + 1 + rest.find(is_end).unwrap_or(rest.len());
                        out.push(text[after..pos].to_owned());
                    }
                }
            }
            _ if token.starts_with('`') => {
                let same = runs.get(&length).map_or(&[][..], |same| same);
                let close = same.get(same.partition_point(|run| *run < after));
                pos = close.map_or(after, |close| close + length);
                out.push(text[start..pos].to_owned());
            }
            _ if token.starts_with('\\') => out.push(token.to_owned()),
            _ => match bare_target(text, start) {
                Some(target) => {
                    out.push(file_name(target.url) + &line_suffix(target.url, ""));
                    pos = target.end;
                }
                // Not an autolink: the URL after the `<` is read as a bare one.
                None if token.starts_with('<') => {
                    out.push("<".to_owned());
                    pos = start + 1;
                }
                None => out.push(token.to_owned()),
            },
        }
    }
    out.push(text[pos..].to_owned());
    out.concat()
}

/// For a `(file:` or `(<file:` at `at`: where its URL begins, and whether it has the `<`.
fn link_open(text: &str, at: usize) -> Option<(usize, bool)> {
    let inside = text[at..].strip_prefix('(')?.trim_start_matches(is_space);
    let url = inside.strip_prefix('<').unwrap_or(inside);
    let is_url = starts_as_file(url) && !url[5..].starts_with(is_space);
    is_url.then_some((text.len() - url.len(), url.len() < inside.len()))
}

/// Where a link ends whose destination ended at `at`: an optional title, then the closing paren.
fn link_end(text: &str, at: usize) -> Option<usize> {
    let rest = text[at..].trim_start_matches(is_space);
    let title = match rest.chars().next()? {
        quote @ ('"' | '\'') => {
            let mut is_escaped = false;
            let mut units = 0;
            let end = rest[1..].char_indices().find(|(_, c)| {
                let is_end = !is_escaped && *c == quote;
                is_escaped = !is_escaped && *c == '\\';
                units += if is_end || is_escaped {
                    0
                } else {
                    c.len_utf16()
                };
                is_end
            });
            end.filter(|_| units < 1_000)?.0 + 2
        }
        '(' => {
            let end = rest[1..].find(['(', ')'])?;
            let is_end = rest[1 + end..].starts_with(')') && !is_longer(&rest[1..=end], 999);
            is_end.then_some(end + 2)?
        }
        _ => 0,
    };
    let rest = rest[title..].trim_start_matches(is_space);
    rest.starts_with(')').then(|| text.len() - rest.len() + 1)
}

/// The `(file:…)` destination at `at`. A path with raw spaces still counts on one line, and one cut
/// off by the end of the text ends there.
fn inline_target(text: &str, at: usize) -> Option<Target<'_>> {
    let (start, is_angle) = link_open(text, at)?;
    let to = |end: usize, after: usize| {
        Some(Target {
            url: &text[start..end],
            end: after,
        })
    };
    let (mut depth, mut is_spaced, mut is_nested, mut is_linked) = (0, false, false, false);
    let mut chars = text[start..].char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        let i = start + i;
        if is_angle {
            match c {
                '\n' | '<' => return None,
                '>' => return link_end(text, i + 1).and_then(|after| to(i, after)),
                _ => continue,
            }
        }
        match c {
            '\\' => {
                chars.next_if(|(_, next)| matches!(next, '(' | ')'));
            }
            '(' => {
                if depth == MAX_PAREN_DEPTH {
                    return None;
                }
                is_nested |= depth > 0;
                is_linked |= text[..i].ends_with(']');
                // An unbalanced destination has run into another link, not into a folder.
                if is_nested && is_linked {
                    return None;
                }
                depth += 1;
            }
            ')' if depth == 0 => return to(i, i + 1),
            ')' => depth -= 1,
            _ if is_space(c) => {
                if !is_spaced && depth == 0 {
                    if let Some(after) = link_end(text, i) {
                        return to(i, after);
                    }
                }
                is_spaced = true;
                if c == '\n' {
                    return None;
                }
            }
            _ => {}
        }
    }
    // Nested groups after a space can be prose, which must not go with the link.
    if is_nested && is_spaced {
        return None;
    }
    to(text.len(), text.len())
}

fn reference_key(name: &str) -> String {
    let words: Vec<_> = name
        .split(is_space)
        .filter(|word| !word.is_empty())
        .collect();
    words.join(" ").to_lowercase()
}

/// The defined file URL that a `[label][id]`, `[label][]` or `[label]` points to, whose label ends
/// at `close`.
fn reference_target<'a>(
    text: &str,
    label: usize,
    close: usize,
    definitions: &Definitions<'a>,
) -> Option<Target<'a>> {
    if definitions.is_empty() {
        return None;
    }
    let (mut id, mut end) = (&text[label..close], close + 1);
    if let Some(rest) = text[end..].strip_prefix('[') {
        let (own, _) = rest.split_once(']')?;
        if !own.is_empty() {
            id = own;
        }
        end += own.len() + 2;
    }
    if is_longer(id, 999) {
        return None;
    }
    let url = definitions.get(&reference_key(id))?;
    Some(Target { url, end })
}

/// The bare or `<…>` file URL at `at`, or `None` when it stays as it is.
fn bare_target(text: &str, at: usize) -> Option<Target<'_>> {
    let is_angle = text[at..].starts_with('<');
    let start = at + usize::from(is_angle);
    let before = text[..at].chars().next_back();
    if before.is_some_and(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let from = start + user_folder(&text[start..])?;
    if is_angle {
        let end = from + text[from..].find(['<', '>', '\n'])?;
        let is_whole = text[end..].starts_with('>');
        return is_whole.then(|| Target {
            url: &text[start..end],
            end: end + 1,
        });
    }
    let (mut rounds, mut squares) = (0, 0);
    let end = text[from..].find(|c| {
        match c {
            '(' => rounds += 1,
            '[' => squares += 1,
            ')' => rounds -= 1,
            ']' => squares -= 1,
            _ => {}
        }
        is_space(c)
            || matches!(c, '<' | '>' | '"' | '`' | '|')
            || (c == '\'' && before == Some('\''))
            || rounds < 0
            || squares < 0
    });
    let url = &text[start..end.map_or(text.len(), |end| from + end)];
    let url = url.trim_end_matches(['.', ',', ';', ':', '!', '?', '*', '_', '~']);
    Some(Target {
        url,
        end: start + url.len(),
    })
}

/// How far the start of a file URL goes that names a drive letter's folder or a home folder.
fn user_folder(url: &str) -> Option<usize> {
    let path = url.get(5..)?;
    let is_host = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
    let host = path.strip_prefix("//").map_or(0, |rest| {
        2 + rest.len() - rest.trim_start_matches(is_host).len()
    });
    // The host can be empty, or a part of what looks like one.
    let starts = (2..=host).rev().chain([0]);
    starts.into_iter().find_map(|start| {
        let folder = path[start..].trim_start_matches('/');
        let slashes = path.len() - start - folder.len();
        let drive = folder.strip_prefix(|c: char| c.is_ascii_alphabetic());
        let after_colon = drive.and_then(|rest| {
            let is_coded = rest
                .get(..3)
                .is_some_and(|colon| colon.eq_ignore_ascii_case("%3a"));
            rest.strip_prefix(':')
                .or(rest.get(3..).filter(|_| is_coded))
        });
        let in_drive = after_colon.and_then(|rest| rest.strip_prefix(['/', '\\']));
        let in_homes = ["users/", "home/", "root/"].iter().find_map(|home| {
            let is_home = folder
                .get(..home.len())
                .is_some_and(|own| own.eq_ignore_ascii_case(home));
            (slashes > 0 && is_home).then(|| &folder[home.len()..])
        });
        in_drive.or(in_homes).map(|rest| url.len() - rest.len())
    })
}

/// A file URL's path with its percent-encoding decoded.
fn path_of(url: &str) -> String {
    let path = &url[..url.find(['?', '#']).unwrap_or(url.len())];
    let mut chars = path.chars().peekable();
    let mut plain = String::new();
    while let Some(c) = chars.next() {
        let is_escape = |next: &char| matches!(next, '_' | '*' | '(' | ')' | '[' | ']' | '~');
        if c != '\\' || !chars.peek().is_some_and(is_escape) {
            plain.push(c);
        }
    }
    // A stray `%` is not an escape: the path is used as written.
    decoded(&plain).unwrap_or(plain)
}

fn decoded(path: &str) -> Option<String> {
    let (mut bytes, mut rest) = (Vec::new(), path.as_bytes());
    while let Some((first, after)) = rest.split_first() {
        rest = after;
        if *first == b'%' {
            let digits = after
                .get(..2)
                .filter(|digits| digits.iter().all(u8::is_ascii_hexdigit))?;
            bytes.push(u8::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()?);
            rest = &after[2..];
        } else {
            bytes.push(*first);
        }
    }
    String::from_utf8(bytes).ok()
}

fn is_drive(path: &str) -> bool {
    path.starts_with(|c: char| c.is_ascii_alphabetic()) && path[1..].starts_with(':')
}

/// The last segment of a path or file URL; a home folder itself is `~`, since its name is the
/// account's.
fn file_name(location: &str) -> String {
    let mut path = location.to_owned();
    if starts_as_file(location) {
        let whole = path_of(location);
        let own = &whole[5..];
        let after_host = own.strip_prefix("//").and_then(|rest| {
            let is_host = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-');
            let after = rest.trim_start_matches(is_host);
            after.starts_with('/').then_some(after)
        });
        let own = after_host.unwrap_or(own);
        let bare = own.trim_start_matches('/');
        // One slash stays, but for a drive.
        let slash = usize::from(bare.len() < own.len() && !is_drive(bare));
        path = own[own.len() - bare.len() - slash..].to_owned();
    }
    let path = path.replace('\\', "/");
    let path = path.trim_end_matches('/');
    let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
    let folder = if is_drive(folder) {
        &folder[2..]
    } else {
        folder
    };
    let homes = folder.trim_start_matches('/');
    let is_home = homes.len() < folder.len()
        && ["users", "home"]
            .iter()
            .any(|home| homes.eq_ignore_ascii_case(home));
    if is_home { "~" } else { name }.to_owned()
}

/// `text` after the digits it begins with, and those.
fn digits(text: &str) -> Option<(&str, &str)> {
    let rest = text.trim_start_matches(|c: char| c.is_ascii_digit());
    (rest.len() < text.len()).then(|| text.split_at(text.len() - rest.len()))
}

/// `text` after a column (`C7`) or, where `colon` says so, one behind a colon (`:7`).
fn after_column(text: &str, colon: bool) -> &str {
    let rest = text
        .strip_prefix(['C', 'c'])
        .or_else(|| text.strip_prefix(':').filter(|_| colon));
    rest.and_then(digits).map_or(text, |(_, rest)| rest)
}

/// A URL's `#L5` or `#L5-L8` anchor as `:5` / `:5-8`, unless `label` already ends by naming the
/// start line.
fn line_suffix(url: &str, label: &str) -> String {
    let lines = || {
        let (_, anchor) = url.rsplit_once('#')?;
        let (first, rest) = digits(anchor.strip_prefix(['L', 'l'])?)?;
        let rest = after_column(rest, false);
        let Some(rest) = rest.strip_prefix('-') else {
            return rest.is_empty().then_some((first, None));
        };
        let (last, rest) = digits(rest.strip_prefix(['L', 'l']).unwrap_or(rest))?;
        after_column(rest, false)
            .is_empty()
            .then_some((first, Some(last)))
    };
    match lines() {
        Some((first, _)) if named_line(label) == Some(first) => String::new(),
        Some((first, Some(last))) => format!(":{first}-{last}"),
        Some((first, None)) => format!(":{first}"),
        None => String::new(),
    }
}

/// The line that the end of a label names explicitly (":5", "#L5-L8", "line 5"), or a label that is
/// only the number. A number in a file or folder name is none.
fn named_line(label: &str) -> Option<&str> {
    // Only the label's end is read, so nested labels stay cheap.
    let mut units = 0;
    let end = label.char_indices().rev().take_while(|(_, c)| {
        let is_near = units < 200;
        units += c.len_utf16();
        is_near
    });
    let label = &label[end.last().map_or(label.len(), |(at, _)| at)..];
    let is_mark = |c: char| matches!(c, '*' | '_' | '~' | '`');
    let number_at = |rest: &'_ str| -> Option<usize> {
        let rest = rest.trim_start_matches(is_mark);
        let (_, after) = digits(rest)?;
        ends_lines(after).then_some(rest.len())
    };
    let strip = |text: &'_ str, word: &str| -> Option<usize> {
        let own = text.get(..word.len())?;
        own.eq_ignore_ascii_case(word)
            .then_some(text.len() - word.len())
    };
    for (at, _) in label.char_indices() {
        let rest = &label[at..];
        let mut after: Vec<&str> = Vec::new();
        if at == 0 {
            after.push(rest.trim_start_matches(|c| is_space(c) || is_mark(c) || c == '('));
        }
        let tail = |left: usize| &label[label.len() - left..];
        after.extend(strip(rest, ":").map(tail));
        let before = label[..at].chars().next_back();
        let is_in_name =
            |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '\\' | '-');
        if !before.is_some_and(is_in_name) {
            after.extend(strip(rest, "l").map(tail));
            for word in ["lines", "line"] {
                after.extend(strip(rest, word).map(|left| tail(left).trim_start_matches(is_space)));
            }
        }
        if let Some(left) = after.into_iter().find_map(number_at) {
            return digits(tail(left)).map(|(number, _)| number);
        }
    }
    None
}

/// Whether `text` goes on after a line's number only with more of them, marks and punctuation.
fn ends_lines(text: &str) -> bool {
    let mut rest = after_column(text, true);
    let next = |text: &'_ str| -> Option<usize> {
        let text = text.trim_start_matches(is_space);
        let is_word = |word: &&str| {
            text.get(..word.len())
                .is_some_and(|own| own.eq_ignore_ascii_case(word))
        };
        let word = ["to", "and"].into_iter().find(is_word).map(str::len);
        let text = match word {
            Some(length) => &text[length..],
            None => text.strip_prefix(['-', '–', '—', ',', '&'])?,
        };
        let text = text.trim_start_matches(is_space);
        let (_, after) = digits(text.strip_prefix(['L', 'l']).unwrap_or(text))?;
        Some(after_column(after, true).len())
    };
    while let Some(left) = next(rest) {
        rest = &rest[rest.len() - left..];
    }
    rest.chars()
        .all(|c| is_space(c) || "*_~`)]}\"'.,;:!?".contains(c))
}

/// Whether a label spells the linked file's absolute path. A `/`-led label counts only when the URL
/// holds it, since it can also be a route ("/api/users").
fn is_own_path(label: &str, url: &str) -> bool {
    if let Some(rest) = label.strip_prefix('/') {
        let folder = rest.find(|c| c == '/' || is_space(c));
        let is_path = folder.is_some_and(|end| end > 0 && rest[end..].starts_with('/'));
        let named = label.rsplit_once(':').filter(|(_, lines)| {
            let after = digits(lines).map(|(_, rest)| rest);
            after.is_some_and(|rest| {
                let last = rest.strip_prefix('-').and_then(digits);
                rest.is_empty() || last.is_some_and(|(_, rest)| rest.is_empty())
            })
        });
        let path = named.map_or(label, |(path, _)| path);
        return is_path && path_of(url).contains(path);
    }
    starts_as_file(label)
        || label.starts_with("\\\\")
        || (is_drive(label) && label[2..].starts_with(['/', '\\']))
}

/// Whether `inner` holds one of its wrapper's own delimiters, so the label is several spans. An
/// underscore inside a word is part of a name.
fn splits_wrapper(inner: &str, wrapper: &str) -> bool {
    let mut rest = wrapper;
    while let Some(mark) = rest.chars().next() {
        let after = match rest.strip_prefix("~~") {
            Some(after) => after,
            None => rest.trim_start_matches(mark),
        };
        let run = &rest[..rest.len() - after.len()];
        rest = after;
        let splits = match mark {
            '_' => inner.match_indices('_').any(|(at, _)| {
                inner[..at].ends_with(is_space) || inner[at + 1..].starts_with(is_space)
            }),
            '*' => inner.contains('*'),
            _ => inner.contains(run),
        };
        if splits {
            return true;
        }
    }
    false
}

/// The text a link leaves behind.
fn label_for(label: &str, url: &str) -> String {
    let trimmed = trim(label);
    if trimmed.is_empty() {
        let shown = file_name(url);
        return format!("{shown}{}", line_suffix(url, &shown));
    }
    // Emphasis and code delimiters, closed by the same run mirrored.
    let mut inner = trimmed;
    for _ in 0..8 {
        let after = inner
            .strip_prefix(['*', '_', '`'])
            .or_else(|| inner.strip_prefix("~~"));
        inner = after.unwrap_or(inner);
    }
    let open = &trimmed[..trimmed.len() - inner.len()];
    let close: String = open.chars().rev().collect();
    // Text after the wrapper ("**a.ts** (line 5)") stays as it is.
    let end = trimmed.rfind(&close).filter(|end| *end >= open.len());
    let shown = end.and_then(|end| {
        let inner = &trimmed[open.len()..end];
        let is_path = !splits_wrapper(inner, open) && is_own_path(trim(inner), url);
        is_path.then(|| format!("{open}{}{}", file_name(trim(inner)), &trimmed[end..]))
    });
    let shown = shown.unwrap_or_else(|| label.to_owned());
    let suffix = line_suffix(url, &shown);
    shown + &suffix
}

/// Whether `text` is longer than `max` of the units that JavaScript counts in.
fn is_longer(text: &str, max: usize) -> bool {
    text.encode_utf16().nth(max).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What v0.18.1's own code makes of each text.
    #[test]
    fn a_text_is_cleaned_as_the_older_version_cleaned_it() {
        for (text, cleaned) in [
            (
                "See [b.rs](file:///C:/b.rs#L5), ![p](file:///C:/a.md).",
                "See b.rs:5, p.",
            ),
            ("\\[b](file:///C:/a.md)", "\\[b](a.md)"),
            (
                "[a](https://c.d/file:///C:/e) [b](mailto:c)",
                "[a](https://c.d/file:///C:/e) [b](mailto:c)",
            ),
            (
                "```md\n[a](file:///C:/a.md)\n```sh\n[b](file:///C:/a.md)\n```\n```",
                "```md\na\n```sh\n[b](file:///C:/a.md)\n```\n```",
            ),
            (
                "```\r\r\n[a](file:///C:/a.md)\n```",
                "```\r\r\n[a](file:///C:/a.md)\n```",
            ),
            ("```md\r\n[a](file:///C:/a.md)\n```", "```md\r\na\n```"),
            ("```text\n[a](file:///C:/a.md)\n```", "```text\na\n```"),
            (
                "```sh\n[a](file:///C:/a.md)\n```",
                "```sh\n[a](file:///C:/a.md)\n```",
            ),
            (
                "```\n[a](file:///C:/a.md)\n```\n[b](file:///C:/a.md)\n```",
                "```\n[a](file:///C:/a.md)\n```\nb\n```",
            ),
            (
                "12. ```\n[a](file:///C:/a.md)",
                "12. ```\n[a](file:///C:/a.md)",
            ),
            ("``\n[a](file:///C:/a.md)", "``\na"),
            ("> ```\n[a](file:///C:/a.md)", "> ```\na"),
            ("``` a`b\n[c](file:///C:/a.md)", "``` a`b\nc"),
            ("`a\n\n[b](file:///C:/a.md) `", "`a\n\nb `"),
            ("`a\n- [b](file:///C:/a.md) `", "`a\n- b `"),
            ("`a\n## [b](file:///C:/a.md) `", "`a\n## b `"),
            ("`a\n| [b](file:///C:/a.md) `", "`a\n| b `"),
            (
                "``[a](file:///C:/a.md)` [b](file:///C:/a.md)`` [c](file:///C:/a.md) ` d",
                "``[a](file:///C:/a.md)` [b](file:///C:/a.md)`` c ` d",
            ),
            ("\\`[a](file:///C:/a.md)`", "\\`a`"),
            ("a[^1]\n\n[^1]: file:///C:/a.md", "a[^1]\n\n[^1]: a.md"),
            (
                "[a][1] [b][2]\n[1]: file:///C:/a.md 't'\n[2]: <file:///C:/a b.md> (t)",
                "a b\n",
            ),
            (
                "[c][3] [d][4]\n[3]: file:///C:/a.md (t (u)\n[4]: file:///C:/a.md t",
                "[c][3] [d][4]\n[3]: a.md (t (u)\n[4]: a.md t",
            ),
            (
                "[a][1]\n[1]: file:///C:/a.md#L5\n[1]: file:///C:/b.md#L6",
                "a:5\n",
            ),
            (
                "[A  b] [a][a b] [a][] [c][]\n[a B]: file:///C:/a.md",
                "A  b a [a][] [c][]\n",
            ),
            (
                "# r\n[ref]: file:///C:/a.md (draft) Do not deploy",
                "# r\n[ref]: a.md (draft) Do not deploy",
            ),
            ("(file: a.md) [a](file: b)", "(file: a.md) [a](file: b)"),
            (
                "[](file:///C:/a.md \"b\\\" c\") [a](file:///C:/a.md 'b') [a](file:///C:/a.md (b))",
                "a.md a a",
            ),
            ("[a](file:///C:/(b[c](file:///C:/d.md)", "[a](d.md)"),
            ("[](file:///C:/a b (c)) d", "a b (c) d"),
            ("[a](file:///C:/a\nb) c", "[a](a\nb) c"),
            ("[a](file:///C:/a (b (c", "[a](a (b (c"),
            ("[](file:///C:/a\\)b) [](file:///C:/a\\_b.md)", "a)b a_b.md"),
            (
                "xfile:///C:/a.md 'file:///C:/b.md#L5's",
                "xfile:///C:/a.md 'b.md:5's",
            ),
            (
                "(file:///C:/a.md#L6) [file:///C:/a.md#L7] file:///C:/a.md#L8.",
                "(a.md:6) [a.md:7] a.md:8.",
            ),
            (
                "file:///C:/a(1).md. file://srvC:/b.md file://srv/C:/c.md",
                "a(1).md. b.md c.md",
            ),
            (
                "file:///c%3A/d.md file:home/me/a.md file:/home/me/b.md",
                "d.md file:home/me/a.md b.md",
            ),
            ("file:///root/c.md file:///x/d.md", "c.md file:///x/d.md"),
            ("<file:///C:/a b.md> <file:///C:/c.md", "a b.md <c.md"),
            (
                "file:///C:/a.md?x=1#L5 [](file:///C:/a.md?x=1)",
                "a.md:5 a.md",
            ),
            (
                "file:///C:/a%20b%C3%BC.md file:///C:/100%.md",
                "a bü.md 100%.md",
            ),
            (
                "[](file://srv/home/me) [](file:///home/me) [](file:///C:/Users/me/)",
                "~ ~ ~",
            ),
            ("[](file:/x) [](file:///home/me/a)", "x a"),
            (
                "[a:5:2](file:///C:/a.md#L5) [a:L5](file:///C:/a.md#L5) [a#L5](file:///C:/a.md#L5)",
                "a:5:2 a:L5 a#L5",
            ),
            (
                "[a.L5](file:///C:/a.md#L5) [a:6](file:///C:/a.md#l5) [a 5](file:///C:/a.md#L5)",
                "a.L5:5 a:6:5 a 5:5",
            ),
            (
                "[line 5](file:///C:/a.md#L5) [lines 5-8](file:///C:/a.md#L5-L8)",
                "line 5 lines 5-8",
            ),
            (
                "[a:5, 7 and 9](file:///C:/a.md#L5) [(5)](file:///C:/a.md#L5)",
                "a:5, 7 and 9 (5)",
            ),
            (
                "[a](file:///C:/a.md#L5C1-L8C2) [a](file:///C:/a.md#L5x)",
                "a:5-8 a",
            ),
            (
                "[/api/users/](file:///C:/a.md) [/home/me/a.ts:5](file:///home/me/a.ts#L5)",
                "/api/users/ a.ts:5",
            ),
            (
                "[\\\\srv\\x.ts](file:////srv/x.ts) [C:\\x\\a.ts](file:///C:/x/a.ts)",
                "x.ts a.ts",
            ),
            ("[`C:/x/a.ts`](file:///C:/x/a.ts)", "`a.ts`"),
            (
                "[**/home/me/a.ts** (line 5)](file:///home/me/a.ts#L5)",
                "**a.ts** (line 5)",
            ),
            (
                "[*C:/x* *b*](file:///C:/x) [_C:/a_ b_](file:///C:/a)",
                "*C:/x* *b* _C:/a_ b_",
            ),
            ("[`C:/a` `C:/b`](file:///C:/a)", "`C:/a` `C:/b`"),
        ] {
            assert_eq!(without_local_file_links(text), cleaned, "{text:?}");
        }
    }

    /// Each part of a link goes up to a length, in the units that JavaScript counts in.
    #[test]
    fn a_part_of_a_link_is_read_up_to_its_length() {
        let a = "file:///C:/a.md";
        let apart = |n: usize| format!("a{}b", " ".repeat(n - 2));
        let title =
            |quote: &str, part: &str, n: usize| format!("[]({a} {quote}{}{quote})", part.repeat(n));
        // A text with a part of a length, its most, and what the link leaves then.
        type Made<'a> = &'a dyn Fn(usize) -> String;
        let limits: [(Made, usize, Made); 8] = [
            (&|n| title("\"", "a", n), 999, &|_| "a.md".into()),
            (&|n| title("\"", "\u{1F600}", n), 499, &|_| "a.md".into()),
            (&|n| title("'", "\\a", n), 999, &|_| "a.md".into()),
            (&|n| format!("[]({a} ({}))", "a".repeat(n)), 999, &|_| {
                "a.md".into()
            }),
            (&|n| format!("[a b]\n[{}]: {a}", apart(n)), 999, &|_| {
                "a b\n".into()
            }),
            (&|n| format!("[x][{}]\n[a b]: {a}", apart(n)), 999, &|_| {
                "x\n".into()
            }),
            (&|n| format!("[{}]\n[a b]: {a}", apart(n)), 999, &|n| {
                apart(n) + "\n"
            }),
            (
                &|n| format!("[x](file:///C:/{}{})", "(".repeat(n), ")".repeat(n)),
                32,
                &|_| "x".into(),
            ),
        ];
        for (text, most, left) in limits {
            assert_eq!(without_local_file_links(&text(most)), left(most));
            assert_ne!(without_local_file_links(&text(most + 1)), left(most + 1));
        }
        // The line that the end of a label names.
        for (label, n, is_named) in [
            ("a:5", 199, true),
            ("a:5", 200, false),
            ("ab5", 199, true),
            ("\u{1F600}5", 198, false),
        ] {
            let label = label.to_owned() + &")".repeat(n);
            let cleaned = without_local_file_links(&format!("[{label}]({a}#L5)"));
            assert_eq!(cleaned == label, is_named, "{label}");
        }
        // The number of a list item.
        for (number, is_item) in [("123456789", true), ("1234567890", false)] {
            let text = format!("{number}. ~~~\n{a}");
            assert_eq!(without_local_file_links(&text) == text, is_item);
        }
    }

    #[test]
    fn a_text_of_many_marks_is_cleaned_in_time() {
        let start = std::time::Instant::now();
        for part in [
            "[",
            "[a](",
            "file:",
            "<file:",
            "file:///C:/a)",
            "[a](file:///C:/a) ",
            "[a](file:///C:/a(",
            "[a](file:///C:/a \"t",
            "\n[a]: file:///C:/a",
            "file://a.a-",
            "`a``",
        ] {
            let text = format!("file:x\n{}", part.repeat(20_000));
            assert!(!without_local_file_links(&text).is_empty());
        }
        let text = format!(
            "{}{}\n[a]: file:///a",
            "[".repeat(50_000),
            "]".repeat(50_000)
        );
        assert!(!without_local_file_links(&text).is_empty());
        let text = "[a".repeat(20_000) + &"](file:///C:/a)".repeat(20_000);
        assert_eq!(without_local_file_links(&text), "a".repeat(20_000));
        let many = |part: fn(usize) -> String| (0..10_000).map(part).collect::<String>();
        let links = many(|n| format!("[a{n}][r{n}]"));
        let text = links + &many(|n| format!("\n[r{n}]: file:///C:/a{n}.md"));
        let words = many(|n| format!("a{n}"));
        assert_eq!(without_local_file_links(&text), words + "\n");
        assert!(start.elapsed().as_secs() < 15);
    }
}
