//! Reads a plan or a report out of a turn's final text.

use std::borrow::Cow;
use std::collections::HashSet;
use std::ops::Range;
use std::path::{Path, PathBuf};

use super::contract::{Access, Item, PlanState};

// ----------------------------------------------------------------- text helpers

/// What JavaScript's `trim` and `\s` take as space, so both sides cut the same text.
fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// The longest start of `text` within `max` UTF-16 units, never cut through a character.
pub(super) fn cut_utf16(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &text[..at];
        }
    }
    text
}

// ----------------------------------------------------------------- the final text

/// The plan or report in a finished turn's last text; `None` at any other access and for a
/// blank one. Any answer reads as a plan here: whether it is one, `has_plan_shape` says. `repo` =
/// the session's repository, which a session with a worktree of its own doesn't work in.
pub(crate) async fn from_final_text(
    access: Access,
    final_text: &str,
    cwd: &Path,
    repo: &Path,
    item_id: &str,
) -> Option<Item> {
    let id = item_id.to_owned();
    match access {
        Access::Plan => {
            let (title, markdown) = parse_plan(final_text)?;
            let plan = Item::Plan {
                id,
                title,
                markdown,
                state: PlanState::Ready,
                missing_paths: Vec::new(),
            };
            Some(check_plan_paths(plan, cwd, repo).await)
        }
        Access::Research => {
            let (title, markdown) = parse_report(final_text)?;
            Some(Item::Report {
                id,
                title,
                markdown,
            })
        }
        Access::Edit | Access::Unknown => None,
    }
}

/// Whether an answer is a whole plan rather than a reply: a title, and under it a `##` section
/// or two numbered steps, outside any code block.
pub(crate) fn has_plan_shape(final_text: &str) -> bool {
    plan_in(unfenced(final_text)).is_some()
}

struct PlanPart {
    /// Where its title's line begins.
    start: usize,
    title: String,
    body: String,
}

/// The first title in `text` that a plan stands under. A `Title:` line goes ahead of a heading, and
/// of a bold line of its own.
fn plan_in(text: &str) -> Option<PlanPart> {
    let at = |part: &str| part.as_ptr() as usize - text.as_ptr() as usize;
    // In a code block it is a plan's only when the plan stands in that block as a whole.
    let mut labelled = titles(text).filter(|(title, next)| {
        let end = block_end(text, at(title));
        end.is_none_or(|end| has_steps(&text[(text.len() - next.len()).min(end)..end], true))
    });
    let labelled = labelled.next().map(|(title, next)| {
        let line = text[..at(title)].rfind('\n').map_or(0, |end| end + 1);
        (line, title.to_owned(), next, true)
    });
    let prose = outside_fences(text).into_iter();
    let lines = prose.flat_map(|part| part.split_inclusive('\n'));
    let own = lines.filter_map(|line| {
        let (title, has_sections) = own_title(line)?;
        let next = &text[at(line) + line.len()..];
        Some((at(line), title, next, has_sections))
    });
    let mut titles = labelled.into_iter().chain(own);
    titles.find_map(|(start, title, next, has_sections)| {
        let body = without_words_before(text, next);
        has_steps(&body, has_sections).then_some(PlanPart { start, title, body })
    })
}

/// A heading, or a line that is bold as a whole, and whether a `##` heading would be a section
/// under it rather than the next one beside it.
fn own_title(line: &str) -> Option<(String, bool)> {
    let line = trim(line);
    let (words, has_sections) = if is_heading(line) {
        let words = line.trim_start_matches('#');
        (without_bold(words), line.len() - words.len() == 1)
    } else {
        let bold = line.strip_prefix("**")?;
        let words = match title_line(&bold.replacen("**", "", 1)) {
            // `**Title:** words`
            Some(_) => bold,
            None => bold.trim_end_matches(':').strip_suffix("**")?,
        };
        if words.matches("**").count() > usize::from(words.len() == bold.len()) {
            return None;
        }
        (words.to_owned(), true)
    };
    let words = words.trim_matches(is_mark);
    let title = title_line(words).map_or(words, |title| title.trim_matches(is_mark));
    let title = title.trim_end_matches(':');
    (!title.is_empty()).then(|| (title.to_owned(), has_sections))
}

/// Without the marks around its bold parts.
fn without_bold(text: &str) -> String {
    without_mark(text, "**")
}

/// Without each pair of `mark` around some words. Those of a path such as `a/**/b` stay, and
/// those of a name such as `a_b_c`.
fn without_mark(text: &str, mark: &str) -> String {
    let mut plain = String::new();
    let mut rest = text;
    while let Some(at) = rest.find(mark) {
        let (before, from) = (&rest[..at], &rest[at + mark.len()..]);
        let last = before.chars().next_back().or(plain.chars().next_back());
        let is_apart = |c: char| !c.is_alphanumeric() && c != '/' && !mark.starts_with(c);
        let opens = last.is_none_or(is_apart);
        let end = from.find(mark).filter(|end| {
            let next = from[end + mark.len()..].chars().next();
            let closes = next.is_none_or(is_apart);
            let inner = &from[..*end];
            closes && !inner.is_empty() && trim(inner) == inner
        });
        plain.push_str(before);
        match end.filter(|_| opens) {
            Some(end) => {
                plain.push_str(&from[..end]);
                rest = &from[end + mark.len()..];
            }
            None => {
                plain.push_str(mark);
                rest = from;
            }
        }
    }
    plain + rest
}

fn is_mark(c: char) -> bool {
    c == '*' || is_space(c)
}

fn is_section(line: &str) -> bool {
    let section = line.strip_prefix("##").unwrap_or_default();
    section.starts_with(is_space) && !trim(section).is_empty()
}

fn has_steps(body: &str, has_sections: bool) -> bool {
    // A step may be a heading or bold itself.
    let is_step = |line: &str| {
        let line = line.trim_start_matches(|c| c == '#' || is_mark(c));
        let rest = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let rest = rest
            .strip_prefix(['.', ')'])
            .filter(|_| rest.len() < line.len());
        rest.is_some_and(|rest| rest.starts_with(is_mark) && !trim(rest).is_empty())
    };
    let prose = outside_fences(body);
    let lines = || prose.iter().flat_map(|part| part.lines());
    (has_sections && lines().any(is_section)) || lines().filter(|line| is_step(line)).count() > 1
}

/// What an answer says ahead of the plan or report that was made of it. `None` when the item
/// doesn't stand in the answer.
pub(crate) fn words_before(item: &Item, final_text: &str) -> Option<String> {
    let words = match item {
        Item::Plan { markdown, .. } => {
            let text = unfenced(final_text);
            let made = plan_in(text).filter(|plan| plan.body == *markdown);
            let start = made.map(|plan| plan.start);
            // One the agent handed over may stand in its answer too.
            let whole = || text.strip_suffix(trim(markdown)).map(str::len);
            words_ahead(text, start.or_else(whole)?)
        }
        Item::Report { markdown, .. } => {
            let answer = Answer::of(unwrapped(final_text));
            let start = answer.report_start();
            let is_it = answer.report_from(start) == *markdown;
            is_it.then(|| answer.words_up_to(start))?
        }
        _ => return None,
    };
    Some(trim(&words).to_owned())
}

/// `text` up to `place`, without the fence of the block that `place` stands in. The block's own
/// words stay: `without_words_before` takes them off the other side, and the block's end with them.
fn words_ahead(text: &str, place: usize) -> String {
    let mut at = 0;
    while at < place {
        let line_at = at;
        at += text[at..].split_inclusive('\n').next().map_or(0, str::len);
        // `place` can stand inside a line, ahead of the block that the line opens.
        if at > place {
            break;
        }
        let Some(fence) = fence_line(&text[line_at..at]) else {
            continue;
        };
        match closing_fence(&text[at..], fence) {
            Some(close) if place >= at + close.start => at += close.end,
            _ => return format!("{}{}", &text[..line_at], &text[at..place]),
        }
    }
    text[..place].to_owned()
}

/// A line that is a code fence: its character, its length and the words after it.
fn fence_line(line: &str) -> Option<(char, usize, &str)> {
    let line = trim(line);
    let mark = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let info = line.trim_start_matches(mark);
    let length = line.len() - info.len();
    (length >= 3 && !info.contains('`')).then_some((mark, length, info))
}

/// Whether the words after a fence say that its block holds Markdown.
fn is_markdown(info: &str) -> bool {
    info.split_whitespace().next().is_some_and(|word| {
        word.eq_ignore_ascii_case("md") || word.eq_ignore_ascii_case("markdown")
    })
}

/// Where the line stands that closes a fence opened right before `text`. A fence with words
/// after it opens a block inside, which takes the next bare one: deeper than Markdown reads
/// it, but models wrap an answer in a fence no longer than those of its own blocks.
fn closing_fence(text: &str, (mark, length, info): (char, usize, &str)) -> Option<Range<usize>> {
    if is_markdown(info) {
        if let Some(close) = balanced_last_line(text, mark, length) {
            return Some(close);
        }
    }
    let mut open = vec![length];
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let start = at;
        at += line.len();
        match fence_line(line) {
            // A shorter one can't close this block, so it is text in it.
            Some((kind, size, info)) if kind == mark && size >= length => {
                if !info.is_empty() {
                    open.push(size);
                } else if open.last().is_some_and(|least| size >= *least) {
                    open.pop();
                }
            }
            _ => {}
        }
        if open.is_empty() {
            return Some(start..at);
        }
    }
    None
}

/// The last line of `text` when it can close a Markdown wrapper opened right before it: a bare
/// fence long enough, with every block above it closed. Only here may a bare fence open a
/// block, since by depth alone the first one in the wrapper would end it.
fn balanced_last_line(text: &str, mark: char, length: usize) -> Option<Range<usize>> {
    let kept = text.trim_end_matches(is_space);
    let start = kept.rfind('\n').map_or(0, |at| at + 1);
    let (kind, size, info) = fence_line(&kept[start..])?;
    if kind != mark || size < length || !info.is_empty() {
        return None;
    }
    let mut open: Vec<(char, usize)> = Vec::new();
    for (kind, size, info) in kept[..start].split('\n').filter_map(fence_line) {
        match open.last() {
            Some((opened, least)) if info.is_empty() => {
                if kind == *opened && size >= *least {
                    open.pop();
                }
            }
            _ => open.push((kind, size)),
        }
    }
    open.is_empty().then_some(start..text.len())
}

/// Without the code fence some models put around the whole answer: the one on the first line
/// goes only when the fence that closes it is the last line.
fn unfenced(text: &str) -> &str {
    let text = trim(text);
    let (first, rest) = text.split_once('\n').unwrap_or((text, ""));
    let Some(fence) = fence_line(first) else {
        return text;
    };
    match closing_fence(rest, fence) {
        Some(close) if close.end == rest.len() => trim(&rest[..close.start]),
        None if rest.is_empty() => "",
        _ => text,
    }
}

/// `kept`, the end of `text`, once the words before it are dropped. A fence they opened goes
/// with them, so the one that closes it goes too, wherever it stands.
fn without_words_before(text: &str, kept: &str) -> String {
    let from = text.len() - kept.len();
    let mut at = 0;
    while at < from {
        let line = text[at..].split_inclusive('\n').next().unwrap_or_default();
        at += line.len();
        let Some(fence) = fence_line(line) else {
            continue;
        };
        let Some(close) = closing_fence(&text[at..], fence) else {
            break;
        };
        let (start, end) = (at + close.start, at + close.end);
        if start >= from {
            return trim(&format!("{}{}", &text[from..start], &text[end..])).to_owned();
        }
        at = end;
    }
    trim(kept).to_owned()
}

/// The stretches of `text` outside fenced code blocks, as Markdown reads them: a block ends at
/// a bare fence of its own kind, at least as long, and one that never closes hides the rest.
fn outside_fences(text: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut open: Option<(char, usize)> = None;
    let (mut start, mut at) = (0, 0);
    for line in text.split_inclusive('\n') {
        let next = at + line.len();
        if let Some((mark, length, info)) = fence_line(line) {
            match open {
                Some((opened, least)) => {
                    if mark == opened && length >= least && info.is_empty() {
                        open = None;
                        start = next;
                    }
                }
                None => {
                    parts.push(&text[start..at]);
                    open = Some((mark, length));
                }
            }
        }
        at = next;
    }
    if open.is_none() {
        parts.push(&text[start..]);
    }
    parts
}

// ----------------------------------------------------------------- what v0.18.1 stored

/// `words_before`, for a plan or report that v0.18.1 stored, which read answers another way: as one
/// text with all that the agent had said before in the turn, `earlier`, an empty line after each
/// piece. Nothing stays of `final_text` when what was stored begins ahead of it.
pub(crate) fn words_before_stored(item: &Item, earlier: &str, final_text: &str) -> Option<String> {
    let text = trim(final_text);
    let (Item::Plan { markdown, .. } | Item::Report { markdown, .. }) = item else {
        return None;
    };
    let start = stored_start(&format!("{earlier}{text}"), trim(markdown))?;
    let Some(start) = start.checked_sub(earlier.len()) else {
        return Some(String::new());
    };
    let words = if matches!(item, Item::Plan { .. }) {
        // Its title stood on the line ahead of it.
        let ahead = text[..start].trim_end_matches(is_space);
        let line = ahead.rfind('\n').map_or(0, |end| end + 1);
        let title = title_line(&ahead[line..]).map(|_| line);
        words_ahead(text, title.unwrap_or(start))
    } else {
        // It can begin in a code block.
        Answer::of(text).words_up_to(start)
    };
    Some(trim(&words).to_owned())
}

/// Where the end of `text` begins that was stored as `stored`. v0.18.1 took off the fence that an
/// answer ended in, also one that closed a block of code. It knew no fence of `~`.
fn stored_start(text: &str, stored: &str) -> Option<usize> {
    let cut = text
        .strip_suffix("```")
        .map(|text| text.trim_end_matches(is_space));
    let as_it_was = |text: &str| {
        let start = text.strip_suffix(stored)?.len();
        let ahead = text[..start].trim_end_matches([' ', '\t']);
        // It took only letters for the language of a block that an answer began with.
        let language = trim(ahead).strip_prefix("```");
        let is_opener = language.is_some_and(|name| name.chars().all(|c| c.is_ascii_alphabetic()));
        (ahead.is_empty() || ahead.ends_with(is_break) || is_opener).then_some(start)
    };
    as_it_was(text)
        .or_else(|| as_it_was(cut?))
        .or_else(|| unlinked_start(text, stored))
        .or_else(|| unlinked_start(cut?, stored))
}

/// `stored_start`, for a text whose links to local files v0.18.1 turned into words. It kept every
/// line but those that define such a link. Empty lines don't count.
fn unlinked_start(text: &str, stored: &str) -> Option<usize> {
    let words_of = |text| -> Vec<&str> {
        str::lines(text)
            .map(trim)
            .filter(|line| !line.is_empty())
            .collect()
    };
    let kept = words_of(stored);
    // In code they stay.
    let own: HashSet<_> = kept.iter().collect();
    let defined: Vec<_> = words_of(text)
        .into_iter()
        .filter_map(defined_link)
        .collect();
    let mut lines = words_of(text);
    lines.retain(|line| own.contains(line) || defined_link(line).is_none());
    let lines = &lines[lines.len().checked_sub(kept.len())?..];
    let start = lines.first()?.as_ptr() as usize - text.as_ptr() as usize;
    may_become(&lines.join("\n"), &kept.join("\n"), &defined).then_some(start)
}

/// Whether v0.18.1 can have made `kept` of `text`: each link to a local file as it was, which it is
/// in code, or as its words, and everything else the same.
fn may_become(text: &str, kept: &str, defined: &[(String, &str)]) -> bool {
    // Where what was read so far can end in `kept`.
    let (mut ends, mut at) = (vec![0], 0);
    while at < text.len() && !ends.is_empty() {
        let rest = &text[at..];
        let link = link_at(rest, defined);
        // Up to where the next one can begin.
        let plain = rest
            .char_indices()
            .skip(1)
            .find(|(_, c)| matches!(c, '[' | '!' | '<' | 'f' | 'F'));
        let length = link
            .as_ref()
            .map_or(plain.map_or(rest.len(), |(at, _)| at), |link| link.length);
        let mut forms = link.map_or_else(Vec::new, |link| link.words());
        forms.push(rest[..length].to_owned());
        let next = ends.iter().flat_map(|end| {
            let after = &kept[*end..];
            let fits = forms.iter().filter(|form| after.starts_with(form.as_str()));
            fits.map(move |form| end + form.len())
        });
        let mut next: Vec<usize> = next.collect();
        next.sort_unstable();
        next.dedup();
        (ends, at) = (next, at + length);
    }
    ends.contains(&kept.len())
}

/// Whether an address is one of a local file. With a space after it, `file:` is a word.
fn is_file_url(url: &str) -> bool {
    let scheme = url
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:"));
    scheme && url[5..].starts_with(|c| !is_space(c))
}

/// The name and the address in `[name]: file:///…`, with a title or nothing after it. `[^1]:` is a
/// footnote.
fn defined_link(line: &str) -> Option<(String, &str)> {
    let (name, to) = line.split_once("]:")?;
    let name = name.trim_start_matches(['>', ' ']).strip_prefix('[')?;
    let to = trim(to);
    let (to, title) = match to.strip_prefix('<') {
        Some(to) => to.split_once('>')?,
        None => to.split_once(is_space).unwrap_or((to, "")),
    };
    let is_title = trim(title).is_empty() || trim(title).starts_with(['"', '\'', '(']);
    let is_link = !name.starts_with('^') && is_file_url(to) && is_title;
    is_link.then(|| (link_name(name), to))
}

/// The name of a link as Markdown compares it.
fn link_name(name: &str) -> String {
    let words: Vec<_> = name.split_whitespace().collect();
    words.join(" ").to_lowercase()
}

/// A link to a local file that a text begins with.
struct FileLink<'a> {
    length: usize,
    label: &'a str,
    url: &'a str,
}

fn link_at<'a>(text: &'a str, defined: &[(String, &'a str)]) -> Option<FileLink<'a>> {
    let opened = text.strip_prefix('!').unwrap_or(text).strip_prefix('[');
    let Some(rest) = opened else {
        // An address on its own, `<file:///…>` or bare.
        let url = text.strip_prefix('<').unwrap_or(text);
        if !is_file_url(url) {
            return None;
        }
        let marks = 2 * usize::from(text.starts_with('<'));
        let is_end = |c: char| match marks {
            0 => is_space(c) || matches!(c, '<' | '>' | '"' | '`' | '|'),
            _ => matches!(c, '<' | '>' | '\n'),
        };
        let url = cut_utf16(url, 1_000);
        let url = &url[..url.find(is_end).unwrap_or(url.len())];
        // A parenthesis around a bare one and the marks of its sentence aren't its own.
        let url = if marks == 0 {
            let end = closing(url, '(', ')').unwrap_or(url.len());
            url[..end].trim_end_matches(['.', ',', ';', ':', '!', '?', '*', '_', '~'])
        } else {
            url
        };
        let length = url.len() + marks;
        let is_whole = marks == 0 || text[1 + url.len()..].starts_with('>');
        return is_whole.then_some(FileLink {
            length,
            label: "",
            url,
        });
    };
    let label = &rest[..closing(rest, '[', ']')?];
    let (ahead, after) = (
        text.len() - rest.len() + label.len() + 1,
        &rest[label.len() + 1..],
    );
    if let Some(inner) = after.strip_prefix('(') {
        let to = &inner[..closing(inner, '(', ')')?];
        let length = ahead + to.len() + 2;
        let to = trim(to);
        let url = match to.strip_prefix('<') {
            Some(to) => to.split_once('>')?.0,
            // A title in quotes can stand after it.
            None => to.split_once(" \"").map_or(to, |(url, _)| url),
        };
        return is_file_url(url).then_some(FileLink { length, label, url });
    }
    // `[words][name]`, `[name][]` or `[name]`.
    let name = after
        .strip_prefix('[')
        .and_then(|name| name.split_once(']'))
        .map(|(name, _)| name);
    let length = ahead + name.map_or(0, |name| name.len() + 2);
    let name = link_name(name.filter(|name| !name.is_empty()).unwrap_or(label));
    let (_, url) = defined.iter().find(|(own, _)| *own == name)?;
    Some(FileLink { length, label, url })
}

/// Where the mark stands that closes one opened right before `text`. It looks no further than
/// 1,000 characters, which keeps the time in bounds.
fn closing(text: &str, open: char, close: char) -> Option<usize> {
    let mut depth = 0;
    let found = text.char_indices().take(1_000).find(|(_, c)| {
        depth += i32::from(*c == open) - i32::from(*c == close);
        depth < 0
    });
    found.map(|(at, _)| at)
}

impl FileLink<'_> {
    /// What v0.18.1 can have left of it: its label, without the folders of one that is a path, or
    /// the file's name for none, and the lines that the address names after it.
    fn words(&self) -> Vec<String> {
        let (path, anchor) = self.url.split_once('#').unwrap_or((self.url, ""));
        let path = path.split('?').next().unwrap_or_default();
        // The name of a home folder is the account's, and became `~`.
        let file_name = |path: &str| {
            let mut parts = path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']);
            let name = parts.next().unwrap_or_default();
            let is = |part: &str, name: &str| part.eq_ignore_ascii_case(name);
            let in_homes = parts
                .next()
                .is_some_and(|part| is(part, "users") || is(part, "home"));
            let at_root = parts
                .next()
                .is_some_and(|part| part.is_empty() || part.ends_with(':'));
            let name = if in_homes && at_root { "~" } else { name };
            name.to_owned()
        };
        let label = trim(self.label);
        let mut words = vec![self.label.to_owned()];
        if label.is_empty() {
            words = vec![file_name(&decoded(path))];
        }
        let is_mark = |c: char| matches!(c, '*' | '_' | '`' | '~');
        let inner = label.trim_start_matches(is_mark);
        let (marks, inner) = (
            &label[..label.len() - inner.len()],
            inner.trim_end_matches(is_mark),
        );
        let is_drive = inner.as_bytes().get(1) == Some(&b':');
        if inner.starts_with(['/', '\\']) || is_drive || is_file_url(inner) {
            let after = &label[marks.len() + inner.len()..];
            words.push(format!("{marks}{}{after}", file_name(inner)));
        }
        // `#L5` and `#L5-L8`, with columns or not.
        let line = |part: &str| -> Option<String> {
            let digits = part.trim_start_matches(['L', 'l']);
            let digits = &digits[..digits
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(digits.len())];
            (!digits.is_empty()).then(|| digits.to_owned())
        };
        let lines: Vec<_> = anchor.split('-').filter_map(line).collect();
        if anchor.starts_with(['L', 'l']) && !lines.is_empty() {
            let named: Vec<_> = words
                .iter()
                .map(|word| format!("{word}:{}", lines.join("-")))
                .collect();
            words.extend(named);
        }
        words
    }
}

/// `path` with its `%20` and the like as what they stand for, or as it is when one stands for nothing.
fn decoded(path: &str) -> String {
    let (mut bytes, mut rest) = (Vec::new(), path.as_bytes());
    while let Some((first, after)) = rest.split_first() {
        if *first != b'%' {
            bytes.push(*first);
            rest = after;
            continue;
        }
        let digits = after
            .get(..2)
            .filter(|digits| digits.iter().all(u8::is_ascii_hexdigit));
        let digits = digits.and_then(|digits| std::str::from_utf8(digits).ok());
        let Some(byte) = digits.and_then(|digits| u8::from_str_radix(digits, 16).ok()) else {
            return path.to_owned();
        };
        bytes.push(byte);
        rest = &after[2..];
    }
    String::from_utf8(bytes).unwrap_or_else(|_| path.to_owned())
}

// ----------------------------------------------------------------- the blocks of a report

// Plans keep the readers above. In a report a fence may also stand on a list item's line and end
// at each break that a heading may end at, and it can stand in a block inside another.

/// Without the marks of the list items that begin on this line (`- `, `2. `).
fn after_list_marks(line: &str) -> &str {
    let mut line = line;
    loop {
        let number = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let rest = if number.len() < line.len() {
            number.strip_prefix(['.', ')'])
        } else {
            line.strip_prefix(['-', '*', '+'])
        };
        match rest.filter(|rest| rest.starts_with(is_space)) {
            Some(rest) => line = rest.trim_start_matches(is_space),
            None => return line,
        }
    }
}

/// What ends a line in JavaScript, which read these answers in v0.18.1.
fn is_break(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// Where each line of `text` stands, with the break that ends it.
fn lines_of(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    let mut at = 0;
    std::iter::from_fn(move || {
        let (start, rest) = (at, &text[at..]);
        let line = rest.split(is_break).next().unwrap_or_default();
        let after = &rest[line.len()..];
        let is_pair = after.starts_with("\r\n");
        at += line.len() + after.chars().next().map_or(0, char::len_utf8) + usize::from(is_pair);
        (at > start).then_some(start..at)
    })
}

/// A fence in an answer that holds a report.
struct Fence<'a> {
    line: Range<usize>,
    mark: char,
    length: usize,
    /// The words after it.
    info: &'a str,
    is_markdown: bool,
    /// It stands on a list item's own line, where it opens a block and closes none.
    is_listed: bool,
}

impl Fence<'_> {
    /// A shorter one, or one of the other mark, is text in the block of `opener`.
    fn counts_in(&self, opener: &Fence) -> bool {
        self.mark == opener.mark && self.length >= opener.length
    }

    fn closes(&self, opener: &Fence) -> bool {
        self.counts_in(opener) && self.info.is_empty() && !self.is_listed
    }

    /// Whether the words after it name no language of code.
    fn may_wrap(&self) -> bool {
        let is = |name: &&str| self.info.eq_ignore_ascii_case(name);
        self.is_markdown || ["", "text", "txt", "plaintext"].iter().any(is)
    }
}

fn fence_on(text: &str, line: Range<usize>) -> Option<Fence<'_>> {
    let words = trim(&text[line.clone()]);
    let fence = after_list_marks(words);
    let mark = fence.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let info = fence.trim_start_matches(mark);
    let length = fence.len() - info.len();
    // Backticks with another one after them are code within a line.
    let is_fence = length >= 3 && (mark == '~' || !info.contains('`'));
    is_fence.then_some(Fence {
        line,
        mark,
        length,
        info: trim(info),
        is_markdown: is_markdown(info),
        is_listed: fence.len() < words.len(),
    })
}

/// A block of code, or a wrapper: one that some models put around a report. Its fences are places
/// in the answer's list.
struct Block {
    open: usize,
    close: Option<usize>,
    /// Without `close`, the fence that ends the block around it, or the number of fences.
    end: usize,
    is_code: bool,
}

/// How the fences of an answer are paired.
#[derive(Clone, Copy, PartialEq)]
enum Pairs {
    /// As Markdown does.
    Plain,
    /// With blocks in code: one that quotes a whole block shifts each pair after it.
    Nested,
    /// With bare blocks in a wrapper, too: a bare fence there ends it only when it is the last one,
    /// stands right below the end of a block, or looks like an end.
    Wide,
}

/// An answer that holds a report, with its blocks in the order they open. A fence in code opens none.
struct Answer<'a> {
    text: &'a str,
    fences: Vec<Fence<'a>>,
    blocks: Vec<Block>,
    /// The fences that close a block, also one in code.
    closes: Vec<usize>,
}

impl<'a> Answer<'a> {
    /// How far a search for another fence or block goes. No real answer needs as much, and without
    /// an end the time would grow with the square of their number.
    const MOST: usize = 100;

    fn of(text: &'a str) -> Self {
        Self::read(text, false)
    }

    /// By the pairs that fit the empty lines around the fences best. Of equals the ones that make
    /// sense come first, then the ones with fewer `hollow` blocks, then the ones that show a
    /// heading, and the earlier one.
    /// `is_wrapped`: the first fence is a wrapper's.
    fn read(text: &'a str, is_wrapped: bool) -> Self {
        let read = |pairs| {
            let (answer, makes_sense) = Self::paired(text, is_wrapped, pairs);
            let start = answer.heading();
            // Only its own lines make a wrapper of a block that doesn't say Markdown.
            let is_guess = |block: &Block| !answer.fences[block.open].is_markdown;
            let in_guess = start.is_some_and(|start| answer.around(start).any(is_guess));
            let is_odd = !makes_sense || in_guess;
            let (fit, hollow) = (answer.fit(), answer.hollow());
            ((-fit, is_odd, hollow, start.is_none(), start), answer)
        };
        let mut best = read(Pairs::Wide);
        for pairs in [Pairs::Plain, Pairs::Nested] {
            let other = read(pairs);
            if other.0 < best.0 {
                best = other;
            }
        }
        best.1
    }

    /// The answer with its blocks by `pairs`, and whether those make sense.
    fn paired(text: &'a str, is_wrapped: bool, pairs: Pairs) -> (Self, bool) {
        let fences = lines_of(text).filter_map(|line| fence_on(text, line));
        let mut answer = Self {
            text,
            fences: fences.collect(),
            blocks: Vec::new(),
            closes: Vec::new(),
        };
        let makes_sense = answer.pair(is_wrapped, pairs);
        (answer, makes_sense)
    }

    /// How many of the fences that close a block look like it, less those that look like one that
    /// opens a block.
    fn fit(&self) -> i32 {
        self.closes.iter().map(|at| self.fit_of(*at)).sum()
    }

    /// What the lines around a fence say of it: 1 for one that closes a block, which has no words
    /// right below, -1 for one that opens it, with an empty line above, and 0 for both or neither.
    fn fit_of(&self, at: usize) -> i32 {
        let is_empty = |text: &str, line: Range<usize>| trim(&text[line]).is_empty();
        let above = at.checked_sub(1).map_or("", |above| self.below(above));
        let below = self.below(at);
        let has_empty_above = lines_of(above)
            .last()
            .is_some_and(|line| is_empty(above, line));
        let has_words_below = lines_of(below)
            .next()
            .is_some_and(|line| !is_empty(below, line));
        i32::from(!has_words_below) - i32::from(has_empty_above)
    }

    /// How many blocks are empty or begin with an empty line, as code rarely does.
    fn hollow(&self) -> usize {
        let is_hollow = |block: &&Block| {
            let Some(close) = block.close else {
                return false;
            };
            let inside = &self.text[self.fences[block.open].line.end..self.start_of(close)];
            let first = lines_of(inside).next();
            first.is_none_or(|line| trim(&inside[line]).is_empty())
        };
        self.blocks.iter().filter(is_hollow).count()
    }

    /// Finds the blocks. The pairs make sense when each block has its end and, where code holds no
    /// blocks, none without a language holds a line that would open one with a language.
    ///
    /// In a wrapper a fence with words opens a block, which takes the next bare one: models wrap a
    /// report in a fence no longer than those of its own blocks.
    fn pair(&mut self, is_wrapped: bool, pairs: Pairs) -> bool {
        let (mut blocks, mut closes): (Vec<Block>, Vec<usize>) = (Vec::new(), Vec::new());
        // The open blocks, and the fences that opened one in the last of them, if that is code.
        let (mut open, mut inner): (Vec<usize>, Vec<usize>) = (Vec::new(), Vec::new());
        let mut makes_sense = true;
        for (at, fence) in self.fences.iter().enumerate() {
            let code = open.last().filter(|top| blocks[**top].is_code);
            if let Some(code) = code.copied() {
                let opener = &self.fences[*inner.last().unwrap_or(&blocks[code].open)];
                if fence.closes(opener) {
                    closes.push(at);
                    if inner.pop().is_none() {
                        blocks[code].close = Some(at);
                        open.pop();
                    }
                    continue;
                }
                if fence.mark == opener.mark {
                    if fence.counts_in(opener) && !fence.info.is_empty() {
                        // On a list item's line it opens nothing in code.
                        if pairs == Pairs::Nested && !fence.is_listed {
                            inner.push(at);
                        } else {
                            makes_sense &= !opener.info.is_empty();
                        }
                    }
                    continue;
                }
            }
            let is_below_end = closes
                .last()
                .is_some_and(|last| last + 1 == at && self.below(*last).is_empty());
            let is_last = at + 1 == self.fences.len();
            let may_end = pairs != Pairs::Wide || is_last || is_below_end || self.fit_of(at) > 0;
            let may_close = |block: &usize| {
                let opener = &self.fences[blocks[*block].open];
                may_end && fence.closes(opener)
            };
            let inside = open.iter().rev().take(Self::MOST).position(may_close);
            if let Some(inside) = inside {
                let depth = open.len() - 1 - inside;
                closes.push(at);
                // What is open in the wrapper ends with it.
                blocks[open[depth]].close = Some(at);
                for block in open.drain(depth..).skip(1) {
                    blocks[block].end = at;
                    makes_sense &= !blocks[block].is_code;
                }
                inner.clear();
            } else if code.is_none() {
                open.push(blocks.len());
                let wraps = at == 0 && is_wrapped;
                blocks.push(Block {
                    open: at,
                    close: None,
                    end: self.fences.len(),
                    is_code: !wraps && !self.holds_report(at),
                });
            }
        }
        makes_sense &= open.is_empty();
        (self.blocks, self.closes) = (blocks, closes);
        makes_sense
    }

    /// Where the line of the fence `at` begins, or the text ends.
    fn start_of(&self, at: usize) -> usize {
        let fence = self.fences.get(at);
        fence.map_or(self.text.len(), |fence| fence.line.start)
    }

    /// The lines between the fence `at` and the next one.
    fn below(&self, at: usize) -> &'a str {
        &self.text[self.fences[at].line.end..self.start_of(at + 1)]
    }

    /// Where Markdown ends the block of the fence `at`.
    fn first_bare(&self, at: usize) -> Option<usize> {
        let mut next = (at + 1..self.fences.len()).take(Self::MOST);
        next.find(|next| self.fences[*next].closes(&self.fences[at]))
    }

    /// Whether the block of the fence `at` holds a report rather than code: it says Markdown, or it
    /// names no language and its own lines make one, a heading first and then a section. One heading
    /// alone can be a comment. What stands in a block inside counts for neither.
    fn holds_report(&self, at: usize) -> bool {
        let opener = &self.fences[at];
        if opener.is_markdown || !opener.may_wrap() {
            return opener.is_markdown;
        }
        let (mut has_heading, mut last) = (false, at);
        for _ in 0..Self::MOST {
            let part = self.below(last);
            let lines = lines_of(part).map(|line| &part[line]);
            for line in lines.filter(|line| !trim(line).is_empty()) {
                if has_heading && is_section(line) {
                    return true;
                }
                if !has_heading && !is_heading(line) {
                    return false;
                }
                has_heading = true;
            }
            // A block inside it takes the next bare fence. One of the other mark can't take its end.
            let Some(inside) = self
                .fences
                .get(last + 1)
                .filter(|next| !next.closes(opener))
            else {
                return false;
            };
            let Some(close) = self.first_bare(last + 1) else {
                return false;
            };
            let mut between = self.fences[last + 1..close].iter();
            if inside.mark != opener.mark && between.any(|fence| fence.closes(opener)) {
                return false;
            }
            last = close;
        }
        false
    }

    /// The lines outside code.
    fn prose(&self) -> impl Iterator<Item = Range<usize>> + '_ {
        let mut code = self.blocks.iter().filter(|block| block.is_code).peekable();
        lines_of(self.text).filter(move |line| {
            while code
                .next_if(|block| self.close_of(block).end <= line.start)
                .is_some()
            {}
            code.peek()
                .is_none_or(|block| line.start < self.start_of(block.open))
        })
    }

    /// The line of the fence that closes `block`, or the place where it ends without one.
    fn close_of(&self, block: &Block) -> Range<usize> {
        let end = self.start_of(block.end);
        block
            .close
            .map_or(end..end, |close| self.fences[close].line.clone())
    }

    /// Where the first heading stands. A comment in a code block (`# install`) is none.
    fn heading(&self) -> Option<usize> {
        let mut starts = self.prose().map(|line| line.start);
        starts.find(|at| is_heading(&self.text[*at..]))
    }

    fn report_start(&self) -> usize {
        self.heading().unwrap_or(0)
    }

    /// The blocks that `place` stands in, the outermost first.
    fn around(&self, place: usize) -> impl DoubleEndedIterator<Item = &Block> {
        let holds = move |block: &&Block| {
            self.start_of(block.open) < place && place < self.close_of(block).start
        };
        self.blocks.iter().filter(holds)
    }

    /// The fence that closes a wrapper the report begins in, when that is the last one ahead of
    /// `end`: the one that closed it then opens a block without a language, and each block after
    /// it has its end. Only in a wrapper that says Markdown, with no words after it. A mistake
    /// here can turn blocks and prose of the report around, but hides no heading.
    fn last_close(&self, wrapper: &Block, end: usize) -> Option<usize> {
        let (opener, close) = (&self.fences[wrapper.open], wrapper.close?);
        let last = end.checked_sub(1).filter(|last| *last > close)?;
        let ends_with = |at: usize| trim(self.below(at)).is_empty();
        if !opener.is_markdown || !self.fences[last].closes(opener) || !ends_with(last) {
            return None;
        }
        // Code mostly begins right below its fence. Above an empty line `close` opens a block only
        // when that one and the wrapper end together.
        let (below, first_end) = (self.below(close), self.first_bare(close)?);
        let first_line = lines_of(below).next();
        let begins_empty = first_line.is_some_and(|line| trim(&below[line]).is_empty());
        if begins_empty && !(first_end + 1 == last && ends_with(first_end)) {
            return None;
        }
        let mut next = close;
        while next < last {
            next = self.first_bare(next)? + 1;
        }
        (next == last).then_some(last)
    }

    /// The text from `place` on, without the fences that close the blocks around it.
    fn report_from(&self, place: usize) -> String {
        let mut end = self.fences.len();
        let closes = self.around(place).filter_map(|block| {
            let close = self.last_close(block, end).or(block.close)?;
            end = close;
            Some(close)
        });
        let closes: Vec<_> = closes.collect();
        let (mut text, mut at) = (String::new(), place);
        for close in closes.into_iter().rev() {
            let line = &self.fences[close].line;
            text.push_str(&self.text[at..line.start]);
            at = line.end;
        }
        trim(&(text + &self.text[at..])).to_owned()
    }

    /// The text up to `place`, without the fences that open the blocks around it. Their words stay.
    fn words_up_to(&self, place: usize) -> String {
        let (mut text, mut at) = (String::new(), 0);
        for block in self.around(place) {
            let open = &self.fences[block.open].line;
            text.push_str(&self.text[at..open.start]);
            at = open.end.min(place);
        }
        text + &self.text[at..place]
    }
}

/// `unfenced`, for a report: an answer that is one block of a named language is code. In one that
/// names none, whatever it holds, a model far sooner put its own words than a lone script.
fn unwrapped(text: &str) -> &str {
    let text = trim(text);
    let answer = Answer::read(text, true);
    let first = answer.fences.first();
    let Some(first) = first.filter(|first| first.line.start == 0 && !first.is_listed) else {
        return text;
    };
    if !first.may_wrap() {
        return text;
    }
    let block = &answer.blocks[0];
    // As code it can have an end, which a list item in it took for its own.
    let is_cut_off = || {
        let (as_code, _) = Answer::paired(text, false, Pairs::Nested);
        as_code.blocks[0].close.is_none()
    };
    match block.close.map(|close| &answer.fences[close].line) {
        Some(close) if close.end == text.len() => trim(&text[first.line.end..close.start]),
        None if is_cut_off() => trim(&text[first.line.end..]),
        _ => text,
    }
}

// ----------------------------------------------------------------- titles and bodies

/// The words of a title as a reader sees them, without Markdown's marks and the quotes around
/// all of it, at most 250 UTF-16 units.
pub(super) fn title_of(text: &str) -> String {
    let title = without_marks(unquoted(trim(text)));
    cut_utf16(trim(unquoted(trim(&title))), 250).to_owned()
}

/// Without a pair of quotes around the whole. One that stands at one end only, or belongs to a
/// part of the text, stays.
fn unquoted(text: &str) -> &str {
    let mut text = text;
    for quote in ['"', '\'', '`'].into_iter().cycle().take(6) {
        let inner = text.strip_prefix(quote).and_then(|t| t.strip_suffix(quote));
        text = inner.filter(|inner| !inner.contains(quote)).unwrap_or(text);
    }
    text
}

/// Stands for a piece of code while the marks around it are read. No text has a use for it.
const CODE: char = '\u{F8F0}';

/// Without the marks of code, bold, italics, struck-out text and links. What stands in a piece
/// of code is left as it is.
fn without_marks(text: &str) -> String {
    if text.contains(CODE) {
        return text.to_owned();
    }
    let (plain, code) = without_code(text);
    let mut plain = without_links(&plain);
    for mark in ["**", "__", "~~", "*", "_"] {
        plain = without_mark(&plain, mark);
    }
    let mut code = code.into_iter();
    let mut whole = String::new();
    for c in plain.chars() {
        match c {
            CODE => whole.push_str(code.next().unwrap_or_default()),
            c => whole.push(c),
        }
    }
    whole
}

/// `text` with `CODE` in place of each piece of code, and those pieces.
fn without_code(text: &str) -> (String, Vec<&str>) {
    let (mut plain, mut code) = (String::new(), Vec::new());
    let mut rest = text;
    while let Some(at) = rest.find('`') {
        let from = rest[at..].trim_start_matches('`');
        let marks = &rest[at..rest.len() - from.len()];
        plain.push_str(&rest[..at]);
        // It ends at a run just as long.
        let end = from.match_indices(marks).map(|(end, _)| end).find(|end| {
            !from[..*end].ends_with('`') && !from[end + marks.len()..].starts_with('`')
        });
        rest = match end {
            Some(end) => {
                plain.push(CODE);
                code.push(trim(&from[..end]));
                &from[end + marks.len()..]
            }
            None => {
                plain.push_str(marks);
                from
            }
        };
    }
    (plain + rest, code)
}

/// The words of each `[words](address)` in its place, and of each picture.
fn without_links(text: &str) -> String {
    let mut plain = String::new();
    let mut rest = text;
    while let Some(at) = rest.find('[') {
        let (before, from) = (&rest[..at], &rest[at + 1..]);
        // `list[0](x)` is no link.
        let is_apart = !before.ends_with(char::is_alphanumeric);
        // To the next mark alone, since no further one can belong to this link.
        let words = from.split(['[', ']']).next().unwrap_or_default();
        let link = from[words.len()..].strip_prefix("](").and_then(|after| {
            let (_, after) = after.split_at(after.find(['(', ')'])?);
            Some((words, after.strip_prefix(')').filter(|_| is_apart)?))
        });
        rest = match link {
            Some((words, after)) => {
                plain.push_str(before.strip_suffix('!').unwrap_or(before));
                plain.push_str(words);
                after
            }
            None => {
                plain.push_str(&rest[..=at]);
                from
            }
        };
    }
    plain + rest
}

fn parse_plan(text: &str) -> Option<(String, String)> {
    let text = unfenced(text);
    if let Some(PlanPart { title, body, .. }) = plan_in(text) {
        return Some((title_of(&title), body));
    }
    let (title, body) = split_title(text).map_or_else(
        || ("", text.to_owned()),
        |(title, body)| (title, without_words_before(text, body)),
    );
    (!body.is_empty()).then(|| (title_of(title), body))
}

/// What follows the first `Title:` or `Title -`, and the lines after it.
fn split_title(text: &str) -> Option<(&str, &str)> {
    titles(text).next()
}

fn titles(text: &str) -> impl Iterator<Item = (&str, &str)> {
    let mut rest = text;
    std::iter::from_fn(move || {
        while !rest.is_empty() {
            let (line, next) = rest.split_once('\n').unwrap_or((rest, ""));
            rest = next;
            if let Some(title) = title_line(line) {
                return Some((title, next));
            }
        }
        None
    })
}

/// Where the code block ends that holds `place`, the innermost one. `None` outside any.
fn block_end(text: &str, place: usize) -> Option<usize> {
    let mut found = None;
    let (mut at, mut end) = (0, text.len());
    while at <= place {
        let Some(line) = text[at..end].split_inclusive('\n').next() else {
            break;
        };
        at += line.len();
        let Some(fence) = fence_line(line) else {
            continue;
        };
        match closing_fence(&text[at..end], fence) {
            Some(close) if place >= at + close.start => at += close.end,
            // One that nothing closes goes on to the end.
            close => {
                end = close.map_or(end, |close| at + close.start);
                found = Some(end);
            }
        }
    }
    found
}

fn title_line(line: &str) -> Option<&str> {
    let line = line.trim_start_matches(is_space);
    let word = line.get(..5)?;
    if !word.eq_ignore_ascii_case("title") {
        return None;
    }
    let title = line[5..].trim_start_matches(is_space);
    let title = title.strip_prefix([':', '-'])?;
    Some(title.trim_start_matches(is_space))
}

/// The report starts at its first heading: what comes before is the agent thinking aloud.
fn parse_report(text: &str) -> Option<(String, String)> {
    let answer = Answer::of(unwrapped(text));
    let start = answer.report_start();
    let report = answer.report_from(start);
    if report.is_empty() {
        return None;
    }
    let mut own = answer.prose().map(|line| &answer.text[line]);
    let heading = own.find(|line| is_heading(line));
    let has_words = |line: &Range<usize>| {
        !trim(&report[line.clone()]).is_empty() && fence_on(&report, line.clone()).is_none()
    };
    let words = || lines_of(&report).find(has_words).map(|line| &report[line]);
    let line = heading.or_else(words).unwrap_or_default();
    let title = title_of(line.trim_start_matches('#').trim_start_matches(is_space));
    let title = if title.is_empty() {
        "Research".to_owned()
    } else {
        title
    };
    Some((title, report))
}

/// Opens with 1 to 6 `#`, then space, then something. The space may hold line breaks.
fn is_heading(text: &str) -> bool {
    let rest = text.trim_start_matches('#');
    let marks = text.len() - rest.len();
    (1..=6).contains(&marks)
        && rest.starts_with(is_space)
        && !rest.trim_start_matches(is_space).is_empty()
}

// ----------------------------------------------------------------- the paths of a plan

/// Fills `missing_paths` of a plan with the paths it names that `cwd` doesn't track. Any
/// other item comes back as it is, and a list that can't be read claims nothing.
pub(crate) async fn check_plan_paths(item: Item, cwd: &Path, repo: &Path) -> Item {
    let Item::Plan { markdown, .. } = &item else {
        return item;
    };
    let markdown = markdown.clone();
    let places = [cwd.to_path_buf(), repo.to_path_buf()];
    let tracked = crate::git::ops::git_list_tracked(cwd.to_string_lossy().into_owned()).await;
    with_missing_paths(item, move || {
        tracked.map_or_else(
            |_| Vec::new(),
            |rows| {
                let paths = rows.iter().filter(|row| !row.undecodable);
                let tracked: Vec<&str> = paths.map(|row| &*row.path).collect();
                missing_paths(&markdown, &tracked, &roots_of(&places))
            },
        )
    })
    .await
}

/// Off the async threads: a long answer takes seconds to compare. A comparison that panics
/// leaves the item as it was.
async fn with_missing_paths(
    mut item: Item,
    compare: impl FnOnce() -> Vec<String> + Send + 'static,
) -> Item {
    let found = tokio::task::spawn_blocking(compare).await;
    if let (Item::Plan { missing_paths, .. }, Ok(found)) = (&mut item, found) {
        *missing_paths = found;
    }
    item
}

/// Extensions that mark a bare `name.ext` as a likely file.
const PLAN_FILE_EXT: &[&str] = &[
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "rs", "go", "py", "rb", "java", "kt",
    "swift", "c", "h", "cc", "cpp", "cs", "css", "scss", "sass", "less", "html", "htm", "xml",
    "vue", "svelte", "astro", "md", "mdx", "txt", "toml", "yaml", "yml", "ini", "cfg", "conf",
    "env", "lock", "sh", "bash", "zsh", "sql", "graphql", "proto", "gradle", "bat", "ps1", "lua",
    "dart", "ex", "exs",
];

/// The folders as the session names them and as the disk does: an agent asks its shell.
fn roots_of(places: &[PathBuf]) -> Vec<String> {
    let spellings = places
        .iter()
        .flat_map(|place| [Some(place.clone()), dunce::canonicalize(place).ok()]);
    let roots = spellings.flatten();
    roots
        .map(|root| root.to_string_lossy().into_owned())
        .collect()
}

/// A warning for the reader, so it is lenient: a path that could be real isn't named. `roots` =
/// the folders whose files `tracked` names, for a path that is spelled whole.
fn missing_paths(body: &str, tracked: &[&str], roots: &[String]) -> Vec<String> {
    let files: HashSet<&str> = tracked.iter().copied().collect();
    let folders: HashSet<&str> = tracked
        .iter()
        .flat_map(|file| file.match_indices('/').map(|(at, _)| &file[..at]))
        .collect();
    let prose = outside_fences(body);
    let proposed: HashSet<Cow<str>> = prose
        .iter()
        .flat_map(|part| part.split('\n'))
        .filter(|line| proposes_a_file(line))
        .flat_map(code_spans)
        .map(|span| plan_path(span, roots))
        .collect();
    let is_real = |path: &str| {
        files.contains(path)
            || folders.contains(path)
            || proposed.contains(path)
            || tracked.iter().any(|file| {
                file.strip_suffix(path)
                    .is_some_and(|above| above.ends_with('/'))
            })
    };
    let mut seen = HashSet::new();
    prose
        .into_iter()
        .flat_map(code_spans)
        .filter(|span| !span.contains("://") && !trim(span).contains('\n'))
        .map(|span| plan_path(span, roots))
        .filter(|path| names_a_file(path, &folders) && seen.insert(path.clone()) && !is_real(path))
        .map(Cow::into_owned)
        .collect()
}

/// The texts between single backticks, in order. Of several backticks in a row only the last
/// opens one.
fn code_spans(text: &str) -> Vec<&str> {
    let mut spans = Vec::new();
    let mut rest = text;
    while let Some(open) = rest.find('`') {
        rest = &rest[open + 1..];
        match rest.find('`') {
            Some(0) => {}
            Some(close) => {
                spans.push(&rest[..close]);
                rest = &rest[close + 1..];
            }
            None => break,
        }
    }
    spans
}

/// A line that speaks of creating something: the paths on it can't exist yet.
fn proposes_a_file(line: &str) -> bool {
    line.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .map(str::to_ascii_lowercase)
        .any(|word| {
            word == "new"
                || ["creat", "introduc", "scaffold", "generat"]
                    .iter()
                    .any(|start| word.starts_with(start))
        })
}

/// A span as a path: without quotes and brackets around it, a `:line` or `#L1` after it, and
/// a leading `./`. A whole path is what is left of it below one of `roots`, and "" anywhere
/// else, where nothing says which files there are.
fn plan_path<'a>(span: &'a str, roots: &[String]) -> Cow<'a, str> {
    let path = trim(span)
        .trim_start_matches(['`', '\'', '"', '('])
        .trim_end_matches(['`', '\'', '"', ')']);
    let without_line = |path: &'a str| {
        let path = path.split([':', '#']).next().unwrap_or_default();
        path.trim_end_matches('/')
    };
    if has_drive(path) || path.starts_with(['/', '\\']) {
        let below = roots.iter().find_map(|root| below(root, path));
        return match below {
            Some((below, true)) => without_line(below).replace('\\', "/").into(),
            Some((below, false)) => without_line(below).into(),
            None => "".into(),
        };
    }
    let path = without_line(path);
    let slashed = path.strip_prefix('.').filter(|rest| rest.starts_with('/'));
    slashed
        .map_or(path, |rest| rest.trim_start_matches('/'))
        .into()
}

/// `C:/` or `C:\`.
fn has_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
}

/// What is left of `path` below `root`, and whether they are Windows' paths, by the root's own
/// spelling. There and on macOS two names that differ only in letter case are the same.
fn below<'a>(root: &str, path: &'a str) -> Option<(&'a str, bool)> {
    let is_windows = has_drive(root) || root.starts_with("\\\\");
    let ignores_case = is_windows || cfg!(target_os = "macos");
    let is_separator = |c: char| c == '/' || is_windows && c == '\\';
    let mut rest = path.chars();
    for of_root in root.trim_end_matches(is_separator).chars() {
        let c = rest.next()?;
        let is_same = of_root == c
            || is_separator(of_root) && is_separator(c)
            || ignores_case && of_root.to_lowercase().eq(c.to_lowercase());
        if !is_same {
            return None;
        }
    }
    let rest = rest.as_str();
    let below = rest.trim_start_matches(is_separator);
    (below.len() < rest.len()).then_some((below, is_windows))
}

/// Whether a path tries to name a file here at all. Without a known extension its first
/// folder must be real, which keeps branch names and `and/or` out.
fn names_a_file(path: &str, folders: &HashSet<&str>) -> bool {
    let is_path_char = |b: u8| b.is_ascii_alphanumeric() || b"_.-/@".contains(&b);
    if path.is_empty() || path.len() > 200 || !path.bytes().all(is_path_char) || path.contains("..")
    {
        return false;
    }
    let has_extension = path.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty()
            && PLAN_FILE_EXT
                .iter()
                .any(|known| ext.eq_ignore_ascii_case(known))
    });
    has_extension
        || path
            .split_once('/')
            .is_some_and(|(first, _)| folders.contains(first))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};

    fn plan(text: &str) -> Option<(String, String)> {
        parse_plan(text)
    }

    fn pair(title: &str, body: &str) -> Option<(String, String)> {
        Some((title.into(), body.into()))
    }

    #[test]
    fn a_plan_is_its_title_line_and_what_follows() {
        for (text, title, body) in [
            (
                "Title: fix(diff): keep the caret\n\n## Problem\nx",
                "fix(diff): keep the caret",
                "## Problem\nx",
            ),
            (
                "I looked around.\n\nTitle: Add a thing.\n## Problem\ny\n",
                "Add a thing.",
                "## Problem\ny",
            ),
            (
                "```markdown\nTitle: `Quoted title`\n\nbody\n```\n",
                "Quoted title",
                "body",
            ),
            ("  TITLE - 'dash form'\n\nbody", "dash form", "body"),
            ("Title:\n\nbody", "", "body"),
            (
                "**Title:** bold form\n\nbody",
                "",
                "**Title:** bold form\n\nbody",
            ),
            (
                "Title: windows\r\n\r\n## Problem\r\nz",
                "windows",
                "## Problem\r\nz",
            ),
            (
                "Title: first\nTitle: second\nbody",
                "first",
                "Title: second\nbody",
            ),
            (
                "Titl\u{e9}: x\n\u{e9}\u{e9}\u{e9}",
                "",
                "Titl\u{e9}: x\n\u{e9}\u{e9}\u{e9}",
            ),
        ] {
            assert_eq!(plan(text), pair(title, body), "{text:?}");
        }
        for blank in [
            "Title: alone",
            "Title: alone\n \n",
            "   \n ",
            "",
            "Here:\n```\nTitle: alone\n```",
        ] {
            assert_eq!(plan(blank), None, "{blank:?}");
        }
        for fence in ["```\n```", "```", "```md\n", "~~~~\n\n~~~~"] {
            assert_eq!(plan(fence), None, "{fence:?}");
            assert_eq!(parse_report(fence), None, "{fence:?}");
        }
    }

    #[test]
    fn a_long_title_is_never_cut_through_a_character() {
        let start = "a".repeat(249);
        let text = format!("Title: {start}\u{1F600}tail\nbody");
        assert_eq!(plan(&text), pair(&start, "body"));
        let text = format!("Title: {start}btail\nbody");
        assert_eq!(plan(&text), pair(&format!("{start}b"), "body"));
    }

    /// Unlike the TypeScript parser, which takes the last fence off every plan.
    #[test]
    fn a_plan_that_ends_in_code_keeps_its_closing_fence() {
        let code = "```rust\nfn a() {}\n```";
        assert_eq!(plan(&format!("Title: t\n\n{code}")), pair("t", code));
        let wrapped = format!("```md\nTitle: t\n\n{code}\n```");
        assert_eq!(plan(&wrapped), pair("t", code));
        let report = format!("# r\n{code}");
        assert_eq!(parse_report(&report), pair("r", &report));
    }

    #[test]
    fn a_wrapping_fence_goes_only_with_its_partner() {
        let code = "```rust\nfn a() {}\n```";
        for (text, body) in [
            ("Here it is:\n\n```md\nTitle: t\n\nx\n```\n".to_owned(), "x"),
            (format!("Here:\n```md\nTitle: t\n{code}\n```"), code),
            (
                format!("```md\nTitle: t\n{code}\nEnd.\n```"),
                &*format!("{code}\nEnd."),
            ),
            (format!("I ran:\n```\nls\n```\nTitle: t\n{code}"), code),
            ("```sh\nls\n```\nTitle: t\n\nx".to_owned(), "x"),
        ] {
            assert_eq!(plan(&text), pair("t", body), "{text:?}");
        }
        for text in [
            "Look:\n```rust\nfn a() {}\n```",
            "```sh\nls\n```\nThat is all.",
        ] {
            assert_eq!(plan(text), pair("", text));
        }
        let report = parse_report("Here:\n```md\n# r\nx\n```");
        assert_eq!(report, pair("r", "# r\nx"));
        let report = parse_report(&format!("Here:\n```md\n# r\n{code}\n```\nBye."));
        assert_eq!(report, pair("r", &format!("# r\n{code}\nBye.")));
    }

    #[test]
    fn a_fence_that_wraps_only_a_part_stays() {
        let text = "```sh\nls\n```\nTitle: t\n\n```rust\nfn a() {}\n```";
        assert_eq!(plan(text), pair("t", "```rust\nfn a() {}\n```"));
        let text = "```rust\nfn a() {}\n```\nText.\n```sh\npnpm test\n```";
        assert_eq!(plan(text), pair("", text));
        assert_eq!(parse_report(text).unwrap().1, text);
    }

    #[test]
    fn a_wrapper_goes_by_its_own_length() {
        for (open, close) in [("````md", "````"), ("````", "`````"), ("~~~", "~~~")] {
            for block in ["```\nls\n```", "```sh\nls\n```", "`````sh\n````\n`````"] {
                for before in ["", "Here:\n"] {
                    let text = format!("{before}{open}\nTitle: t\n\nx\n{block}\n{close}");
                    assert_eq!(plan(&text), pair("t", &format!("x\n{block}")), "{text:?}");
                }
            }
        }
    }

    /// Every input whose plan isn't the expected one, so that no failure hides another.
    fn wrong_plans<'a>(cases: &[(&'a str, &str, &str)]) -> Vec<&'a str> {
        let wrong = cases
            .iter()
            .filter(|(text, title, body)| plan(text) != pair(title, body));
        wrong.map(|(text, ..)| *text).collect()
    }

    #[test]
    fn a_markdown_wrapper_may_hold_blocks_without_a_language() {
        let block = "x\n```\nls\n```";
        let wrong = wrong_plans(&[
            ("```md\nTitle: t\nx\n```\nls\n```\n```", "t", block),
            ("Here:\n```md\nTitle: t\nx\n```\nls\n```\n```", "t", block),
            ("```Markdown\nTitle: t\nx\n```\nls\n```\n``` \n", "t", block),
            (
                "```md\nTitle: t\n```sh\na\n```\n```\nb\n```\n~~~\n```\n~~~\n````",
                "t",
                "```sh\na\n```\n```\nb\n```\n~~~\n```\n~~~",
            ),
        ]);
        assert_eq!(wrong, [""; 0]);
    }

    #[test]
    fn a_last_fence_that_closes_another_block_is_not_the_wrappers() {
        let text = "```md\nTitle: t\n\n## A\n```\nThen run:\n```sh\npnpm test\n```";
        let body = "## A\nThen run:\n```sh\npnpm test\n```";
        assert_eq!(plan(text), pair("t", body));
    }

    #[test]
    fn only_a_markdown_fence_reaches_for_the_last_line() {
        let two = "```rust\nfn a() {}\n```\nText.\n```\npnpm test\n```";
        let wrong = wrong_plans(&[
            (
                "```\nTitle: t\nx\n```\nls\n```\n```",
                "t",
                "x\nls\n```\n```",
            ),
            (two, "", two),
        ]);
        assert_eq!(wrong, [""; 0]);
        assert_eq!(parse_report(two).unwrap().1, two);
    }

    #[test]
    fn a_code_block_hides_no_path_after_it() {
        for block in [
            "```ts\nconst a = `in.ts`;\n```",
            "  ```\n  one `in.ts\n  ```",
            "````md\n```\n`in.ts`\n```\n````",
            "~~~\n`in.ts`\n```\n~~~~",
        ] {
            let body = format!("`before.ts`\n{block}\nthen `after.ts` and `last.ts`");
            let missing = missing_paths(&body, &TRACKED, &[]);
            assert_eq!(missing, ["before.ts", "after.ts", "last.ts"], "{body:?}");
        }
        let body = "`a.ts` ```not a `fence```\n`b.ts`\n```\n`never.closed.ts`";
        assert_eq!(missing_paths(body, &TRACKED, &[])[0], "a.ts");
        assert!(!missing_paths(body, &TRACKED, &[]).contains(&"never.closed.ts".to_owned()));
    }

    #[test]
    fn a_report_starts_at_its_first_heading() {
        for (text, title, report) in [
            (
                "Let me look.\n\nMore.\n## Second level first\nbody\n# Later",
                "Second level first",
                "## Second level first\nbody\n# Later",
            ),
            (
                "just prose\nsecond line",
                "just prose",
                "just prose\nsecond line",
            ),
            (
                "#hashtag is no heading\n\nbody",
                "hashtag is no heading",
                "#hashtag is no heading\n\nbody",
            ),
            (
                "# \"Quoted\" `name`\nx",
                "\"Quoted\" name",
                "# \"Quoted\" `name`\nx",
            ),
            ("#\n\nbody", "Research", "#\n\nbody"),
            ("####### seven\n###### six", "six", "###### six"),
        ] {
            assert_eq!(parse_report(text), pair(title, report), "{text:?}");
        }
        assert_eq!(parse_report(""), None);
        assert_eq!(parse_report(" \n"), None);
    }

    #[test]
    fn a_title_keeps_its_own_quotes_and_loses_markdowns_marks() {
        for (text, title) in [
            ("\"Add a thing\"", "Add a thing"),
            ("'`Add a thing`'", "Add a thing"),
            (
                "chore: add fourth.txt containing \"four\"",
                "chore: add fourth.txt containing \"four\"",
            ),
            ("\"four\" and \"five\"", "\"four\" and \"five\""),
            ("\"four\" goes first", "\"four\" goes first"),
            ("Users' settings", "Users' settings"),
            ("\"", "\""),
            ("`greet` in `src/text.ts`", "greet in src/text.ts"),
            ("How ``a`b`` reads", "How a`b reads"),
            ("An open ` stays", "An open ` stays"),
            ("**Use `a_b_c` now**", "Use a_b_c now"),
            ("`**/*.rs` and `__init__`", "**/*.rs and __init__"),
            (
                "What *this* and _that_ ~~did~~ do",
                "What this and that did do",
            ),
            (
                "snake_case_name, a/**/b, 2 * 3 * 4",
                "snake_case_name, a/**/b, 2 * 3 * 4",
            ),
            (
                "See [the guide](https://a.example/b_c_d) ![x](y.png)",
                "See the guide x",
            ),
            ("list[0](x) and [x] (y)", "list[0](x) and [x] (y)"),
            ("Of [a](b(c) d) and [e", "Of [a](b(c) d) and [e"),
            ("", ""),
        ] {
            assert_eq!(title_of(text), title, "{text:?}");
        }
    }

    /// Answers of real agents at plan access.
    #[test]
    fn a_question_gets_an_answer_and_a_request_a_plan() {
        let short = "**Plan**\n\n1. **Edit `src/math.ts`:** add `multiply` below `add`.\n2. **Verify:** run `npm test`.\n\n**Note on `src/missing.ts`:** this file does not exist.";
        let whole = "Title: feat(math): add subtract function\n\n## Problem\n`src/math.ts` has no subtraction.\n\n## Context\n- `npm test`";
        for (text, title) in [
            ("`src/text.ts` exports two functions: `greet` and `shout`.", None),
            ("DAILY", None),
            ("Submission is blocked when **Name** and **Email** are empty. One comment came along.", None),
            (short, Some("Plan")),
            (whole, Some("feat(math): add subtract function")),
        ] {
            assert_eq!(has_plan_shape(text), title.is_some(), "{text:?}");
            if let Some(title) = title {
                assert_eq!(parse_plan(text).unwrap().0, title);
            }
        }
        let (_, body) = parse_plan(short).unwrap();
        assert!(body.starts_with("1. **Edit") && body.ends_with("does not exist."));
    }

    #[test]
    fn a_title_may_be_a_heading_or_a_bold_line() {
        let steps = "1. a\n2. b";
        for (title, found) in [
            ("# Add a thing", "Add a thing"),
            ("## Plan: add a thing", "Plan: add a thing"),
            ("# **Bold** heading", "Bold heading"),
            ("# **Plan:** add **x** and y", "Plan: add x and y"),
            ("Title: **Add** a thing", "Add a thing"),
            ("# Move src/**/a to lib/**/a", "Move src/**/a to lib/**/a"),
            ("# 2 ** 3 is 8", "2 ** 3 is 8"),
            ("# **Half bold", "Half bold"),
            ("# Title: labelled", "labelled"),
            ("**Add a thing**", "Add a thing"),
            ("**Add a thing:**", "Add a thing"),
            ("**Add a thing**:", "Add a thing"),
            ("**Title:** add a thing", "add a thing"),
            ("**Title: add a thing**", "add a thing"),
        ] {
            let text = format!("I looked.\n\n{title}\n\n{steps}\n");
            assert_eq!(plan(&text), pair(found, steps), "{title:?}");
            assert!(has_plan_shape(&text), "{title:?}");
        }
        for text in [
            "It does two things:\n1. a\n2. b",
            "**Two** things and **more**\n1. a\n2. b",
            "# One step\n1. a",
            "# Numbers\n1.5 a\n2.5 b\n3rd",
            "# In code\n```\n1. a\n2. b\n## c\n```",
            // A title that belongs to the code around it.
            "A post has this shape:\n```ts\ntitle: string;\n```\nIt is read in two steps:\n1. a\n2. b",
            "```yaml\ntitle: x\n```\n## How it is read\nx",
            "```md\nWords\n~~~\ntitle: x\n~~~\n1. a\n2. b\n```\nMore",
            "```\ntitle: never closed",
            // Two headings side by side are how an answer is laid out.
            "## What it does\nx\n\n## Where it is\ny",
            "1. a\n2. b\n\n# Title last",
        ] {
            assert!(!has_plan_shape(text), "{text:?}");
        }
        for text in [
            "# t\n## a section",
            "**t**\n\n## a section",
            "# t\n### 1. a\nx\n### 2. b",
            "# t\n1) a\n2) b",
            "# t\n- x\n  1. a\n  2. b",
            "Here:\n```md\nTitle: t\n1. a\n2. b\n```\nTell me.",
            "Here:\n```md\nTitle: t\n```ts\nx\n```\n1. a\n2. b\n```",
            "```ts\ntitle: string;\n```\nTitle: t\n1. a\n2. b",
            "```\nTitle: t\n1. a\n2. b",
        ] {
            assert!(has_plan_shape(text), "{text:?}");
        }
    }

    #[test]
    fn a_comment_in_a_code_block_is_no_heading_of_a_report() {
        let sh = "```sh\n# install\nnpm install\n```";
        for (text, title) in [
            (
                format!("Run these.\n\n{sh}\n\nThen start it."),
                "Run these.",
            ),
            (
                format!("Run these.\n\n{}", sh.replace("sh\n", "\n")),
                "Run these.",
            ),
            (
                format!("Run these.\n\n{}", sh.replace("```", "~~~")),
                "Run these.",
            ),
            (
                "It says:\n\n```md\nUse it.\n```\n\nSo run:\n\n```\n# all\nls\n```\n\nDone."
                    .to_owned(),
                "It says:",
            ),
            (
                "This is it:\n\n```diff\n ```sh\n-a\n ```\n```\n\nThen run:\n\n```\n# all\nls\n```"
                    .to_owned(),
                "This is it:",
            ),
            (
                "It says:\n\n```md\nFirst:\n\n```\n# all\nls\n```\n```\n\nDone.".to_owned(),
                "It says:",
            ),
            (
                "Look.\n```json\nx\n# c\n```\n```py\ns = '''\n```py\n'''\n```\n```\nls\n# d\n```\nDone."
                    .to_owned(),
                "Look.",
            ),
            (
                "It says:\n```md\nRun it:\n```\n# all\nls\n\n```\n```\nDone.".to_owned(),
                "It says:",
            ),
            // By the empty lines, the heading is the first line of a block in the quote.
            (
                "Here:\n```md\nUse it.\n\n```\n# r\n```\nls\n```".to_owned(),
                "Here:",
            ),
            // Nothing closes it, so it goes on to the end.
            (
                "Run these.\n```sh\n# install\nls".to_owned(),
                "Run these.",
            ),
            (format!("{sh}\n\nThen start it."), "install"),
            (sh.replace("\n#", "\nls\n#"), "ls"),
        ] {
            assert_eq!(parse_report(&text), pair(title, &text), "{text:?}");
        }
        for block in [
            sh,
            "1. ```sh\n   # install\n   ```",
            "- ```sh\n# install\n  ```",
            "- a\n* 2) ~~~\n  # install\n  ~~~\n+ ```\n  # b\n  ```",
            // A list's mark opens a block, and closes none.
            "```diff\n-   ```\n+   ~~~\n```",
            "-```sh",
            "```a`b",
            "``",
            "````\n```\n# a\n````",
            "```diff\n- ```\n```\nOr:\n```\nls\n```",
            "```md\n- ```sh\n  ls\n  ```\n```",
            "~~~sh title=`a`\n# install\n~~~",
            "~~~md\n~~~text\nls\n- ~~~sh\n~~~\n~~~",
            // A block inside code, whole and half.
            "```py\n```sh\n# a\n```\n# b\n```",
            "```py\n```sh\n# a\n```",
            // Two headings of a script, and a block that only ends like a report.
            "```sh\n# a\n## b\n```",
            "```\nls\n# a\n## b\n```",
            "```\n## a\n```",
            "```\n# a\n### b\n~~~\n## c\n~~~\n```",
            "```text\n# a\n- ~~~\n## b\n  ~~~\n```",
            "```text\n# a\n~~~\n- ~~~\n## b\n~~~\n```",
        ] {
            let text = format!("I ran:\n{block}\n# r\nx");
            assert_eq!(parse_report(&text), pair("r", "# r\nx"), "{text:?}");
            let before = format!("I ran:\n{block}");
            assert_eq!(said_and_reported(&text).0, before, "{text:?}");
        }
        // The first real heading ahead of a block, and in one around the report.
        let parts = "# r\nx\n## s";
        for (text, before, report) in [
            (
                format!("Look.\n# r\n{sh}\n## s"),
                "Look.".to_owned(),
                &*format!("# r\n{sh}\n## s"),
            ),
            (
                format!("Here:\n```md\n{sh}\n# r\nx\n```"),
                format!("Here:\n{sh}"),
                "# r\nx",
            ),
            (
                format!("Here:\n```Markdown\na\n# r\n{sh}\n```"),
                "Here:\na".to_owned(),
                &*format!("# r\n{sh}"),
            ),
            (
                format!("```md\nx\n```\n{sh}\n# r"),
                format!("```md\nx\n```\n{sh}"),
                "# r",
            ),
            // The unclosed block inside ends with the one around it.
            (
                "```md\n~~~\n```\n# r".to_owned(),
                "```md\n~~~\n```".to_owned(),
                "# r",
            ),
            (
                "a\n# r\rx".to_owned(),
                "a".to_owned(),
                "# r\rx",
            ),
            // Each break that ends a heading's line ends a fence's too.
            (
                "Here:\r```md\ra\r# r\r```".to_owned(),
                "Here:\ra".to_owned(),
                "# r",
            ),
            (
                "Here:\r\n```md\r\n# r\r\n```\r\nBye.".to_owned(),
                "Here:".to_owned(),
                "# r\r\nBye.",
            ),
            (
                "Here:\r\n~~~sh\r\n# a\r\n~~~\r\n# r".to_owned(),
                "Here:\r\n~~~sh\r\n# a\r\n~~~".to_owned(),
                "# r",
            ),
            (
                "~~~sh\u{2028}# a\u{2028}~~~\u{2029}# r".to_owned(),
                "~~~sh\u{2028}# a\u{2028}~~~".to_owned(),
                "# r",
            ),
            (
                format!("Here:\n```TXT\n{parts}\n```"),
                "Here:".to_owned(),
                parts,
            ),
            // A whole answer in a fence, its report not at its start, or without a section.
            (
                "```\nLook.\n# r\nx\n```".to_owned(),
                "Look.".to_owned(),
                "# r\nx",
            ),
            (
                "Here:\n``` text\n# r\r## s\n```".to_owned(),
                "Here:".to_owned(),
                "# r\r## s",
            ),
            (
                "Here:\n~~~\n# r\n- ```\n  a\n  ```\n## s\n~~~".to_owned(),
                "Here:".to_owned(),
                "# r\n- ```\n  a\n  ```\n## s",
            ),
            (
                "Here:\n```md\n# r\n- ```sh\n  ls\n  ```\nEnd\n```".to_owned(),
                "Here:".to_owned(),
                "# r\n- ```sh\n  ls\n  ```\nEnd",
            ),
            (
                "Here:\n~~~\n\n# r\n## s\n```\nls\n```\nx\n~~~".to_owned(),
                "Here:".to_owned(),
                "# r\n## s\n```\nls\n```\nx",
            ),
            // A quote of Markdown ahead of a report whose last line ends a block.
            (
                "The README says:\n\n```md\nUse it.\n```\n\n# r\n\n## s\n\n```\nls\n```".to_owned(),
                "The README says:\n\n```md\nUse it.\n```".to_owned(),
                "# r\n\n## s\n\n```\nls\n```",
            ),
            (
                "The README says:\n\n```md\nUse it.\n```\n\nIt prints:\n\n```\nok\n```\n\n# r\n\n```\nls\n```".to_owned(),
                "The README says:\n\n```md\nUse it.\n```\n\nIt prints:\n\n```\nok\n```".to_owned(),
                "# r\n\n```\nls\n```",
            ),
            (
                "Here:\n~~~md\nUse it.\n~~~\n \t\n# r\n~~~\nls\n~~~".to_owned(),
                "Here:\n~~~md\nUse it.\n~~~".to_owned(),
                "# r\n~~~\nls\n~~~",
            ),
            // And with a block that holds nothing at the end.
            (
                "Here:\n~~~md\nUse it.\n~~~\n\n# r\n~~~\n# b\nls\n~~~\n~~~\n~~~".to_owned(),
                "Here:\n~~~md\nUse it.\n~~~".to_owned(),
                "# r\n~~~\n# b\nls\n~~~\n~~~\n~~~",
            ),
            (
                "Here:\n~~~md\nUse it.\n~~~\n\n# r\nx\n~~~\n~~~".to_owned(),
                "Here:\n~~~md\nUse it.\n~~~".to_owned(),
                "# r\nx\n~~~\n~~~",
            ),
            // Code that begins with an empty line, and ends where its wrapper does.
            (
                "Here:\n~~~md\n# r\n~~~\n\nls\n~~~\n~~~".to_owned(),
                "Here:".to_owned(),
                "# r\n~~~\n\nls\n~~~",
            ),
            // Only as its last line does a fence close a wrapper that holds bare blocks.
            (
                "Here:\n```md\n# r\n```\nls\n```\n```".to_owned(),
                "Here:".to_owned(),
                "# r\n```\nls\n```",
            ),
            (
                "Here:\n```md\n# r\n```\nA\n```sh\nls\n```".to_owned(),
                "Here:".to_owned(),
                "# r\nA\n```sh\nls\n```",
            ),
            (
                "Here:\n```md\n# r\n```\nx\n```".to_owned(),
                "Here:".to_owned(),
                "# r\n```\nx\n```",
            ),
            (
                "Here:\n```md\n# r\n```\n```\nls\n```\nBye.".to_owned(),
                "Here:".to_owned(),
                "# r\n```\nls\n```\nBye.",
            ),
            (
                "Here:\n```md\n# r\n```\nx\n```\n~~~".to_owned(),
                "Here:".to_owned(),
                "# r\n```\nx\n```\n~~~",
            ),
            (
                "Here:\n```md\n# r\n~~~".to_owned(),
                "Here:".to_owned(),
                "# r\n~~~",
            ),
            (
                "```\n# r\n## s\n```\n```\nls\n```".to_owned(),
                "".to_owned(),
                "# r\n## s\n```\nls\n```",
            ),
            (
                "Here:\n```md\n# r\n```sh\n- ```sh\n```\n```".to_owned(),
                "Here:".to_owned(),
                "# r\n```sh\n- ```sh\n```",
            ),
            (
                "Here:\n````md\n# r\n```\nls\n```\n````\nBye.".to_owned(),
                "Here:".to_owned(),
                "# r\n```\nls\n```\nBye.",
            ),
            // Nothing closes the wrapper, and the code in it is code.
            (
                "Here:\n```md\n~~~sh\n# a\n~~~\n# r\nx".to_owned(),
                "Here:\n~~~sh\n# a\n~~~".to_owned(),
                "# r\nx",
            ),
            (
                "Here:\n```md\n# r\n```sh\nls\n```\nx".to_owned(),
                "Here:".to_owned(),
                "# r\n```sh\nls\n```\nx",
            ),
            (
                "Here:\n```\n# r\n~~~\nls\n~~~\n## s\nx".to_owned(),
                "Here:".to_owned(),
                "# r\n~~~\nls\n~~~\n## s\nx",
            ),
            // Code has no list items, without a language as well.
            (
                "I ran:\n```\n- ```sh\n+ ```bash\n```\n# r\n```\nls\n```".to_owned(),
                "I ran:\n```\n- ```sh\n+ ```bash\n```".to_owned(),
                "# r\n```\nls\n```",
            ),
            (
                "```\n- ```sh\n+ ```bash\n```\n# r".to_owned(),
                "```\n- ```sh\n+ ```bash\n```".to_owned(),
                "# r",
            ),
            // More open than can close: the code ends at the first bare fence.
            (
                "I ran:\n~~~sh\n~~~sh\n~~~sh\n~~~sh\n~~~\n# r\n~~~\n# s".to_owned(),
                "I ran:\n~~~sh\n~~~sh\n~~~sh\n~~~sh\n~~~".to_owned(),
                "# r\n~~~\n# s",
            ),
            // Half a block in code, and a whole one, in answers that were cut off as well.
            (
                "I ran:\n```py\n```sh\n```\n\n# r\n```\nls\n```".to_owned(),
                "I ran:\n```py\n```sh\n```".to_owned(),
                "# r\n```\nls\n```",
            ),
            (
                "I ran:\n```py\n```sh\n```\n\n# r\n```\n\nls\n```".to_owned(),
                "I ran:\n```py\n```sh\n```".to_owned(),
                "# r\n```\n\nls\n```",
            ),
            (
                "I ran:\n```py\n```sh\n# a\n```\n```\n```\nls\n```\n\n# r\n## s".to_owned(),
                "I ran:\n```py\n```sh\n# a\n```\n```\n```\nls\n```".to_owned(),
                "# r\n## s",
            ),
            (
                "I ran:\n```py\n```sh\n# a\n```\n```\n# r\n```sh\nls\n```".to_owned(),
                "I ran:\n```py\n```sh\n# a\n```\n```".to_owned(),
                "# r\n```sh\nls\n```",
            ),
            (
                "I ran:\n```py\n```sh\n```\n\n# r\n```sh\n\nls\n```\n```\nok\n```".to_owned(),
                "I ran:\n```py\n```sh\n```".to_owned(),
                "# r\n```sh\n\nls\n```\n```\nok\n```",
            ),
            (
                "I ran:\n```py\n```sh\n# a\n```\n```\n\n# r\n```\nls".to_owned(),
                "I ran:\n```py\n```sh\n# a\n```\n```".to_owned(),
                "# r\n```\nls",
            ),
            (
                "I ran:\n```py\n```sh\nx\n```\n```\n\n# r\n```sh\nls\n```\nx\n```\nls".to_owned(),
                "I ran:\n```py\n```sh\nx\n```\n```".to_owned(),
                "# r\n```sh\nls\n```\nx\n```\nls",
            ),
            (
                "I ran:\n```py\n```sh\nx\n```\n```\n\n# r\n## s\n```sh\nls\n```\n```py\n```sh\nx\n```\n```\nx".to_owned(),
                "I ran:\n```py\n```sh\nx\n```\n```".to_owned(),
                "# r\n## s\n```sh\nls\n```\n```py\n```sh\nx\n```\n```\nx",
            ),
            // Words and a bare block in a wrapper, ahead of the heading.
            (
                "Here:\n```md\nI ran:\n```\nls\n```\n# r\nx\n```".to_owned(),
                "Here:\nI ran:\n```\nls\n```".to_owned(),
                "# r\nx",
            ),
            (
                "Here:\n```md\nI ran:\n\n```\n# a\nls\n```\n\n# r\n```\nx\n```\n```\nBye.".to_owned(),
                "Here:\nI ran:\n\n```\n# a\nls\n```".to_owned(),
                "# r\n```\nx\n```\nBye.",
            ),
            (
                "Here:\n```md\nI ran:\n\n```\nls\n```\n\n# r\nx".to_owned(),
                "Here:\nI ran:\n\n```\nls\n```".to_owned(),
                "# r\nx",
            ),
            // The fence that closes a quote or a wrapper can look like one that opens a block.
            (
                "Here:\n```md\nUse it.\n```\n# r\n```\n# c\nls\n```".to_owned(),
                "Here:\n```md\nUse it.\n```".to_owned(),
                "# r\n```\n# c\nls\n```",
            ),
            (
                "Here:\n```md\nUse it.\n\n```\n\n# r\n```\n# c\nls\n```".to_owned(),
                "Here:\n```md\nUse it.\n\n```".to_owned(),
                "# r\n```\n# c\nls\n```",
            ),
            (
                "Here:\n```md\n# r\nx\n```\n\nBye.\n```\nls\n```".to_owned(),
                "Here:".to_owned(),
                "# r\nx\n\nBye.\n```\nls\n```",
            ),
            (
                "Here:\n```md\n# r\n```\n\ny\n```\n```\n\n```\nls\n```".to_owned(),
                "Here:".to_owned(),
                "# r\n\ny\n```\n```\n\n```\nls\n```",
            ),
            (
                "Here:\n~~~~md\nIntro.\n```md\n# r\n```\nls\n```\nx\n```\n~~~~\nBye.".to_owned(),
                "Here:\nIntro.".to_owned(),
                "# r\n```\nls\n```\nx\nBye.",
            ),
            (
                "Here:\n```text\n# r\n````sh\n```\nls\n````\n## s\n```".to_owned(),
                "Here:".to_owned(),
                "# r\n````sh\n```\nls\n````\n## s",
            ),
            (
                "Here:\n```md\nI ran:\n\n```\n# c\nls\n```\n# r\nx\n```".to_owned(),
                "Here:\nI ran:\n\n```\n# c\nls\n```".to_owned(),
                "# r\nx",
            ),
            (
                "I ran:\n```py\n```sh\n```\n# b\n```\n# r\n- ```sh\n  ls\n  ```".to_owned(),
                "I ran:\n```py\n```sh\n```\n# b\n```".to_owned(),
                "# r\n- ```sh\n  ls\n  ```",
            ),
            (
                "Here:\n```md\nI ran:\n```\n# c\nls\n```\n# r\n```\nx\n```\n```".to_owned(),
                "Here:\nI ran:\n```\n# c\nls\n```".to_owned(),
                "# r\n```\nx\n```",
            ),
            (
                "Here:\n\n```md\nI ran:\n\n```\n# c\nls\n```\n\n# r\n\nx\n```\n\nCheck it:\n\n```\nls\n```".to_owned(),
                "Here:\n\nI ran:\n\n```\n# c\nls\n```".to_owned(),
                "# r\n\nx\n\nCheck it:\n\n```\nls\n```",
            ),
            (
                "It says:\n\n```md\nFirst:\n\n```\n# c\nls\n```\n```\n\n# r\n\n```\n# d\nls\n```".to_owned(),
                "It says:\n\n```md\nFirst:\n\n```\n# c\nls\n```\n```".to_owned(),
                "# r\n\n```\n# d\nls\n```",
            ),
            // One fence that looks wrong doesn't outweigh the others.
            (
                "Here:\n\n```md\nUse it.\n\n```\nNo more.\n\n# r\n\nx\n\n```\n# c\nls\n```\n\ny".to_owned(),
                "Here:\n\n```md\nUse it.\n\n```\nNo more.".to_owned(),
                "# r\n\nx\n\n```\n# c\nls\n```\n\ny",
            ),
            (
                "I ran:\n\n```diff\n ```sh\n-a\n ```\n```\n\n# r\n\n- ```sh\n  ls\n  ```\n\n## s".to_owned(),
                "I ran:\n\n```diff\n ```sh\n-a\n ```\n```".to_owned(),
                "# r\n\n- ```sh\n  ls\n  ```\n\n## s",
            ),
            // A later heading, or a comment ahead of it, that only the wrong pairs show.
            (
                "I ran:\n```py\n```sh\n# a\n```\n```\n# r\n```sh\nls\n```\n## t".to_owned(),
                "I ran:\n```py\n```sh\n# a\n```\n```".to_owned(),
                "# r\n```sh\nls\n```\n## t",
            ),
            (
                "I ran:\n```py\n```sh\n```\n```\n# c\nls\n```\n\n# r\nx".to_owned(),
                "I ran:\n```py\n```sh\n```\n```\n# c\nls\n```".to_owned(),
                "# r\nx",
            ),
            (
                "I ran:\n````\n```sh\nx\n````\n# r\ny\n````\n# t".to_owned(),
                "I ran:\n````\n```sh\nx\n````".to_owned(),
                "# r\ny\n````\n# t",
            ),
            (
                "Here:\n```md\n~~~py\n~~~sh\nx\n~~~\n# a\n~~~\n# r\n```".to_owned(),
                "Here:\n~~~py\n~~~sh\nx\n~~~\n# a\n~~~".to_owned(),
                "# r",
            ),
            (
                "I ran:\n```py\n```sh\n```\n# b\n```\n# r\n```sh\nls\n```".to_owned(),
                "I ran:\n```py\n```sh\n```\n# b\n```".to_owned(),
                "# r\n```sh\nls\n```",
            ),
            (
                "Here:\n```md\n~~~py\n~~~sh\n```\n```py\n```sh\nx\n```\n```\n# r\n```sh\nls".to_owned(),
                "Here:\n```md\n~~~py\n~~~sh\n```\n```py\n```sh\nx\n```\n```".to_owned(),
                "# r\n```sh\nls",
            ),
            // A quote that begins the answer, and a block that ends it, are no wrapper.
            (
                "~~~md\nUse it.\n~~~\n# r\n~~~\nls\n~~~".to_owned(),
                "~~~md\nUse it.\n~~~".to_owned(),
                "# r\n~~~\nls\n~~~",
            ),
            (
                "~~~md\nI ran:\n~~~\nls\n~~~\n# r\n~~~".to_owned(),
                "I ran:\n~~~\nls\n~~~".to_owned(),
                "# r",
            ),
            // What follows a block changes nothing in it.
            (
                "I ran:\n```\n# a\n~~~sh\nls\n```\nx\n~~~\n## b\n~~~\n# r".to_owned(),
                "I ran:\n```\n# a\n~~~sh\nls\n```\nx\n~~~\n## b\n~~~".to_owned(),
                "# r",
            ),
            (
                "Here:\n```text\n# r\n~~~sh\n~~~py\n~~~\n## s\n```\n# t\n~~~\nls\n~~~".to_owned(),
                "Here:".to_owned(),
                "# r\n~~~sh\n~~~py\n~~~\n## s\n# t\n~~~\nls\n~~~",
            ),
            (
                "Here:\n```md\n~~~py\n~~~sh\n~~~\n# r\n~~~~sh\n~~~\n```\n# b\n~~~~\nx\n~~~~"
                    .to_owned(),
                "Here:\n~~~py\n~~~sh\n~~~".to_owned(),
                "# r\n~~~~sh\n~~~\n# b\n~~~~\nx\n~~~~",
            ),
            // A block that began inside another ends with it.
            (
                "Here:\n~~~md\n```md\n# r\n~~~\n```\nx".to_owned(),
                "Here:".to_owned(),
                "# r\n```\nx",
            ),
            // Two wrappers, each with its two fences.
            (
                "Here:\n~~~~md\nIntro.\n```md\n# r\nx\n```\n~~~~\nBye.".to_owned(),
                "Here:\nIntro.".to_owned(),
                "# r\nx\nBye.",
            ),
            (
                format!("Here:\n```text\n{parts}\n```\nBye."),
                "Here:".to_owned(),
                &*format!("{parts}\nBye."),
            ),
            // Two wrappers and a fence after both.
            (
                "Here:\n```md\n```md\n# r\n```\n```\n```".to_owned(),
                "Here:".to_owned(),
                "# r\n```",
            ),
            // The last fence opens a block.
            (
                "Here:\n```md\n# r\n```\n```\n```sh".to_owned(),
                "Here:".to_owned(),
                "# r\n```\n```sh",
            ),
            // The end of a wrapper right below one in it.
            (
                "Here:\n```md\n```sh\nls\n```\n```\n# r\nx\n```".to_owned(),
                "Here:\n```md\n```sh\nls\n```\n```".to_owned(),
                "# r\nx\n```",
            ),
            // A bare block in a wrapper without its end.
            (
                "Here:\n```md\n# r\nx\n```\n# c\nls\n```\n## s".to_owned(),
                "Here:".to_owned(),
                "# r\nx\n```\n# c\nls\n```\n## s",
            ),
            // Half a block in code after a wrapper, and two whole ones in code.
            (
                "Here:\n```md\n# r\nx\n```\ny\n```py\ns = '''\n```sh\n'''\n```\nz".to_owned(),
                "Here:".to_owned(),
                "# r\nx\ny\n```py\ns = '''\n```sh\n'''\n```\nz",
            ),
            (
                "Here:\n```sh\ncat <<EOF\n```py\n# c\n```\nEOF\n```\n# r\n## s\nx\n## t\n```sh\ncat <<EOF\n```py\nls\n```\nEOF\n```"
                    .to_owned(),
                "Here:\n```sh\ncat <<EOF\n```py\n# c\n```\nEOF\n```".to_owned(),
                "# r\n## s\nx\n## t\n```sh\ncat <<EOF\n```py\nls\n```\nEOF\n```",
            ),
            // A wrapper that ends empty, and a block right below its sentence.
            (
                "Here:\n\n```md\n# r\n\nx\n\n## s\n\ny\n\n```\n\nTo check:\n```\nls\n```"
                    .to_owned(),
                "Here:".to_owned(),
                "# r\n\nx\n\n## s\n\ny\n\n\nTo check:\n```\nls\n```",
            ),
            (
                "Here:\n\n```\n# r\n\nx\n\n## s\n\ny\n\n```\n\nTo check:\n```sh\nls\n```\nBye."
                    .to_owned(),
                "Here:".to_owned(),
                "# r\n\nx\n\n## s\n\ny\n\n\nTo check:\n```sh\nls\n```\nBye.",
            ),
            // Cut off right below a fence.
            (
                "Here:\n```md\n# r\nx\n```\nls\n# c\n```\n## s\ny\n```sh".to_owned(),
                "Here:".to_owned(),
                "# r\nx\n```\nls\n# c\n```\n## s\ny\n```sh",
            ),
        ] {
            assert_eq!(parse_report(&text), pair("r", report), "{text:?}");
            assert_eq!(said_and_reported(&text).0, before, "{text:?}");
        }
    }

    /// What stays of an answer ahead of its report, and the report.
    fn said_and_reported(text: &str) -> (String, String) {
        let (title, markdown) = parse_report(text).unwrap();
        let id = "r".into();
        let item = Item::Report {
            id,
            title,
            markdown: markdown.clone(),
        };
        (words_before(&item, text).unwrap(), markdown)
    }

    #[test]
    fn no_words_of_an_answer_are_lost_or_told_twice_by_its_report() {
        let fences = ["```", "```sh", "```md", "- ```", "~~~"];
        let lines = [&["# r", "## s", "a"], &fences[..]].concat();
        let told = |text: &str| -> Vec<String> {
            let words = text.lines().filter(|line| !fences.contains(line));
            words.map(str::to_owned).collect()
        };
        for picks in 0..lines.len().pow(5) {
            let picked = (0..5).map(|at| lines[picks / lines.len().pow(at) % lines.len()]);
            let text = picked.collect::<Vec<_>>().join("\n");
            if parse_report(&text).is_none() {
                assert!(told(&text).is_empty(), "{text:?}");
                continue;
            }
            let (said, report) = said_and_reported(&text);
            assert_eq!(
                [told(&said), told(&report)].concat(),
                told(&text),
                "{text:?}"
            );
        }
    }

    /// The time grows with the answer's length, whatever its fences are.
    #[test]
    fn an_answer_of_many_blocks_is_read_in_time() {
        let start = std::time::Instant::now();
        for (open, close) in [
            ("```md\nx\n```\n", ""),
            ("```sh\nx\n```\n", ""),
            ("```md\n", ""),
            ("```md\n~~~\n", ""),
            ("```text\n# a\n## b\n", "```\n"),
            ("```text\n# a\n```sh\nx\n```\n", ""),
            ("```\n~~~sh\n", ""),
        ] {
            let text = format!("Look.\n{}{}", open.repeat(10_000), close.repeat(10_000));
            assert!(parse_report(&text).is_some());
        }
        let code = "```sh\n# a\n```\n".repeat(10_000);
        assert_eq!(parse_report(&format!("{code}# r")), pair("r", "# r"));
        assert!(parse_report(&format!("# {}", "[".repeat(1_000_000))).is_some());
        // Blocks in blocks, and a long line between them.
        let (open, half) = ("```md\n".repeat(10_000), "~~~text\n# a\n".repeat(10_000));
        let close = "```\nx\n".repeat(10_000);
        let text = format!("{open}{half}~~~\n{}\n{close}# r", "x".repeat(1_000_000));
        assert_eq!(parse_report(&text).unwrap().0, "r");
        assert!(start.elapsed().as_secs() < 15);
    }

    #[test]
    fn a_stored_text_of_many_marks_is_looked_for_in_time() {
        let start = std::time::Instant::now();
        for part in [
            "[",
            "[a](",
            "f",
            "file:///a",
            "file:///a)",
            "[a](file:///a) ",
        ] {
            let text = part.repeat(20_000);
            let item = made_plan("", &format!("{text}b"));
            let words = words_before_stored(&item, "", &format!("{text}c"));
            assert_eq!(words, None);
        }
        assert!(start.elapsed().as_secs() < 15);
    }

    #[test]
    fn a_report_that_opens_with_a_code_block_is_named_by_its_first_words() {
        let whole = "a\n```\nls\n```";
        assert_eq!(
            parse_report(&format!("```md\n{whole}\n```")),
            pair("a", whole)
        );
        // Cut off, and the same with a block inside.
        for report in ["a\nb", "a\n- ~~~sh\n  b\n  ~~~\nc"] {
            assert_eq!(parse_report(&format!("~~~md\n{report}")), pair("a", report));
        }
        for report in [
            "a\nb",
            "# a\n```sh\nb\n```\nc",
            "# a\n## s\n- ```sh\n  b\n  ```\nc",
        ] {
            assert_eq!(parse_report(&format!("```\n{report}")), pair("a", report));
        }
        for (text, title) in [
            (
                "```\nfix: retry the upload\n\nBody.\n```\n\nWhy.",
                "fix: retry the upload",
            ),
            ("~~~ts\n\nconst a = 1;\n~~~\nWhy.", "const a = 1;"),
            ("```\n```\nWhy.", "Why."),
            ("1. ```\n   a\n   ```", "a"),
            ("```\n```\n\n```sh\n```", "Research"),
        ] {
            assert_eq!(parse_report(text), pair(title, text), "{text:?}");
        }
    }

    #[test]
    fn what_was_said_before_a_plan_or_report_stays() {
        let fence = "```";
        let part = "Title: t\n\n## P\nx";
        for (text, before) in [
            (part.to_owned(), ""),
            (
                format!("I looked.\n\nTwice.\n\n{part}\n"),
                "I looked.\n\nTwice.",
            ),
            (format!("Here:\n{fence}md\n{part}\n{fence}\n"), "Here:"),
            (format!("{fence}md\n{part}\n{fence}"), ""),
            (
                format!("I ran:\n{fence}\nls\n{fence}\n{part}"),
                "I ran:\n```\nls\n```",
            ),
        ] {
            let (title, markdown) = parse_plan(&text).unwrap();
            let item = made_plan(&title, &markdown);
            assert_eq!(
                words_before(&item, &text).as_deref(),
                Some(before),
                "{text:?}"
            );
            let text = text.replace("Title: t", "# t");
            let (title, markdown) = parse_report(&text).unwrap();
            let id = "r".into();
            let item = Item::Report {
                id,
                title,
                markdown,
            };
            assert_eq!(
                words_before(&item, &text).as_deref(),
                Some(before),
                "{text:?}"
            );
        }
        // One the agent handed over: said again in its answer, and not.
        let item = made_plan("t", "# t\n1. a\n");
        for (text, before) in [
            ("Done.\n\n# t\n1. a", Some("Done.")),
            ("I wrote a plan.", None),
            ("Look.\n```\n# t\n1. a\n```", None),
            // A list item's own line opens a block for a report alone.
            ("- ```sh\n# t\n1. a", Some("- ```sh")),
        ] {
            assert_eq!(words_before(&item, text).as_deref(), before, "{text:?}");
        }
    }

    /// What v0.18.1 stored: from the first heading, in code or not, and without the fence at the
    /// answer's end.
    #[test]
    fn a_report_of_an_older_version_is_found_in_its_answer() {
        for (text, markdown, before) in [
            (
                "Run these.\n\n```sh\n# install\nls\n```",
                "# install\nls",
                Some("Run these."),
            ),
            (
                "Run these.\n```\n# install\n```\nBye.",
                "# install\n```\nBye.",
                Some("Run these."),
            ),
            ("Look.\n# r\n```\nls\n```\n", "# r\n```\nls", Some("Look.")),
            ("~~~md\n# r\nx\n~~~", "# r\nx\n~~~", Some("")),
            // Code keeps its lines, one that looks like a fence as well.
            (
                "Look.\n```diff\n- ```a b\n# c\n```",
                "# c",
                Some("Look.\n- ```a b"),
            ),
            (
                "Look.\n```sh\n~~~md\n# c\nls",
                "# c\nls",
                Some("Look.\n~~~md"),
            ),
            // It took only letters for a language.
            ("```c++\nint x;\n```", "++\nint x;", Some("")),
            (
                "Look.\n```md\nA\n```sh\n# c\nls\n```\n```",
                "# c\nls\n```",
                Some("Look.\nA"),
            ),
            // No report of its own, but any end of an answer may be asked for: one that begins
            // inside the line of a fence, which opens a block or closes it.
            ("Look.\n  ```\nls\n```", "```\nls", Some("Look.")),
            ("~~~\nls\n  ~~~\nx", "~~~\nx", Some("~~~\nls")),
            ("Look.\n# r\nx", "# other", None),
        ] {
            let item = Item::Report {
                id: "r".into(),
                title: "r".into(),
                markdown: markdown.into(),
            };
            assert_eq!(
                words_before_stored(&item, "", text).as_deref(),
                before,
                "{text:?}"
            );
        }
    }

    /// v0.18.1 stored a plan without the fence that closed its last block, and took the links to
    /// local files out of plans and reports. Each pair comes from its code.
    #[test]
    fn a_plan_or_report_that_an_older_version_changed_is_found_in_its_answer() {
        let code = ("## S\n```sh\nls\n```", "## S\n```sh\nls");
        for (text, stored) in [
            code,
            (
                "## S\nSee [a.md](file:///C:/a.md#L5) b",
                "## S\nSee a.md:5 b",
            ),
            ("## S\n- <file:///C:/a.md>\n- c", "## S\n- a.md\n- c"),
            (
                "## S\n[a b](file:///C:/a.md)\n```\nls\n```",
                "## S\na b\n```\nls",
            ),
            ("## S\n![a](file:///C:/a.md) b (c)", "## S\na b (c)"),
            (
                "## S\nSee [the\nlong name](file:///C:/a.md) b",
                "## S\nSee the\nlong name b",
            ),
            ("## S\nSee file:///C:/%C3%BC.md. b", "## S\nSee ü.md. b"),
            (
                "## S\n[a](file:///C:/a.md \"t\") and [b](https://c.d/e)",
                "## S\na and [b](https://c.d/e)",
            ),
            ("## S\n[a (b)](file:///C:/a(1).md), b", "## S\na (b), b"),
            ("## S\n[a](file:///C:/a.md \"t\") b", "## S\na b"),
            ("## S\n[a](FILE:///C:/a.md) b", "## S\na b"),
            ("## S\nSee [1]: file:///C:/a.md", "## S\nSee [1]: a.md"),
            (
                "## S\na[^1]\n\n[^1]: file:///C:/a.md#L5",
                "## S\na[^1]\n\n[^1]: a.md:5",
            ),
            (
                "## S\n[a][1] b\n\n[1]: <file:///C:/a b.md> (t)",
                "## S\na b\n\n",
            ),
            // The line that defines a link went as a whole, its line number to the words.
            (
                "## S\nSee [a][1] b\n\n[1]: file:///C:/a.md#L5 \"t\"",
                "## S\nSee a:5 b\n\n",
            ),
            ("## S\n[1]: file:///C:/a.md and b", "## S\n[1]: a.md and b"),
            (
                "## S\n[a][1]\n\n[1]: file:///C:/a.md\n\nb",
                "## S\na\n\n\nb",
            ),
            ("## S\n[a][1]\n\n[1]: file:///C:/a.md", "## S\na\n\n"),
            ("## S\n[a][] [A] b\n[a]: file:///C:/a.md", "## S\na A b\n"),
            ("## S\n[](file:///C:/a%20b.md#L5-L8)", "## S\na b.md:5-8"),
            ("## S\n[](file:///C:/a.md \"t\")", "## S\na.md"),
            ("## S\n[](file:///C:/a.md?x=1#l5)", "## S\na.md:5"),
            ("## S\n<file:///C:/a b/c.md>", "## S\nc.md"),
            ("## S\n<file:///C:/c_>", "## S\nc_"),
            ("## S\nfile:///C:/a%+5.md", "## S\na%+5.md"),
            ("## S\nfile:///C:/100%a%20b.md", "## S\n100%a%20b.md"),
            (
                "## S\nfile:///C:/Users/me, [/home/me](file:///home/me) file:///C:/a/Users/me",
                "## S\n~, ~ me",
            ),
            ("## S\nSee FILE:///C:/a.md b", "## S\nSee a.md b"),
            ("## S\nSee file:///C:/a.md#L5.", "## S\nSee a.md:5."),
            ("## S\n(file:///C:/a.md#L5), c", "## S\n(a.md:5), c"),
            ("## S\n<file:///C:/a).md>", "## S\na).md"),
            ("## S\nSee <file:///C:/a.md b", "## S\nSee <a.md b"),
            (
                "## S\n<file:///C:/b.md>\n~~~\n[1]: file:///C:/a.md\n~~~\nb",
                "## S\nb.md\n~~~\n[1]: file:///C:/a.md\n~~~\nb",
            ),
            (
                "## S\n[`C:\\x\\a.md`](file:///C:/x/a.md) (file:///C:/b.md)",
                "## S\n`a.md` (b.md)",
            ),
            (
                "## S\n[file:///C:/a.md](file:///C:/a.md), `[a](file:///C:/a.md)`",
                "## S\na.md, `[a](file:///C:/a.md)`",
            ),
        ] {
            for is_wrapped in [false, true] {
                let (open, close) = if is_wrapped {
                    ("```md\n", "\n```")
                } else {
                    ("", "")
                };
                // In a block, that block's fence is the one that went.
                let has_code = is_wrapped && text.ends_with("```");
                let stored = format!("{stored}{}", if has_code { "\n```" } else { "" });
                let plan = format!("Look.\n\n{open}Title: t\n\n{text}{close}");
                let before = words_before_stored(&made_plan("t", &stored), "", &plan);
                assert_eq!(before.as_deref(), Some("Look."), "{plan:?}");
                let report = plan.replace("Title:", "#");
                let item = Item::Report {
                    id: "r".into(),
                    title: "t".into(),
                    markdown: format!("# t\n\n{stored}"),
                };
                let before = words_before_stored(&item, "", &report);
                assert_eq!(before.as_deref(), Some("Look."), "{report:?}");
            }
        }
        // No plan by its shape, and the end of one.
        for (text, stored, before) in [
            (
                "Look.\nTitle: t\n\nSee [a](file:///C:/a) b",
                "See a b",
                "Look.",
            ),
            ("Title: t\n## P\nx\n## Q\ny", "## Q\ny", "Title: t\n## P\nx"),
            ("Look.\nTitle: t\nfile:///C:/a.md", "a.md", "Look."),
            ("Look.\nTitle: t\u{2028}  1. a\n2. b", "1. a\n2. b", "Look."),
            ("Title: t\n## P\n```\nx\n```", "```\nx", "Title: t\n## P"),
        ] {
            let words = words_before_stored(&made_plan("t", stored), "", text);
            assert_eq!(words.as_deref(), Some(before), "{text:?}");
        }
        // In a block whose fence v0.18.1 didn't know, or with words after it.
        let part = "Title: t\n\n## S\nx";
        for (text, stored) in [
            (format!("````md\n{part}\n````"), "## S\nx\n`"),
            (format!("~~~md\n{part}\n~~~"), "## S\nx\n~~~"),
            (
                format!("```md\n{part}\n```\n\nBye."),
                "## S\nx\n```\n\nBye.",
            ),
        ] {
            for ahead in ["", "Here:"] {
                let text = format!("{ahead}\n{text}");
                let words = words_before_stored(&made_plan("t", stored), "", &text);
                assert_eq!(words.as_deref(), Some(ahead), "{text:?}");
            }
        }
        // One that begins ahead of the answer's last piece, which goes as a whole then.
        for (earlier, text, stored, before) in [
            (
                "# a\nI look.\n\n",
                "# r\n\nx",
                "# a\nI look.\n\n# r\n\nx",
                Some(""),
            ),
            (
                "I look.\n\n",
                "No heading.\n```\nls\n```",
                "I look.\n\nNo heading.\n```\nls",
                Some(""),
            ),
            (
                "I.\n\n# a\nb\n\n",
                "# r\n[a](file:///C:/a.md)\nx",
                "# a\nb\n\n# r\na\nx",
                Some(""),
            ),
            (
                "# a\n[b](file:///C:/b.md)\n\n",
                "# r",
                "# a\nb\n\n# r",
                Some(""),
            ),
            ("I look.\n\n", "So:\n# r\nx", "# r\nx", Some("So:")),
            // The last words of another text, and of one that it doesn't go on from.
            ("", "safe.", "# a\nunsafe.", None),
            ("", "safe.", "# a\n\nsafe.", None),
            ("I look.\n\n", "x", "# a\n\nx", None),
        ] {
            let item = Item::Report {
                id: "r".into(),
                title: "t".into(),
                markdown: stored.into(),
            };
            for item in [item, made_plan("", stored)] {
                let words = words_before_stored(&item, earlier, text);
                assert_eq!(words.as_deref(), before, "{text:?}");
            }
        }
        // Another text, with a link or something like one in the answer.
        for (text, stored) in [
            ("# t\nSee [a](file:///C:/a.md), but not me", "# t\nSee a"),
            ("# t\nSee file:///C:/a.md, but not me", "# t\nSee a.md"),
            (
                "# t\n[a](file:///C:/a.md)\n\n[b]: https://c.d",
                "# t\na\n\n",
            ),
            ("# t\nSee [a](file:///C:/a.md) b\nc", "# t\nSee a b\nc d"),
            ("# t\nSee [a](file:///C:/a.md) b, not c", "# t\nSee a b"),
            ("# t\nDon't [a](file:///C:/a.md) b", "# t\na b"),
            ("# t\n[a](file:///C:/a.md)\nx", "# t\nz\nx"),
            ("# t\nSee [a](https://a.b) b", "# t\nSee a b"),
            ("In this file:\n# t\n1. [a] Add it", "# t\n1. a Add it"),
            (
                "# t\n[a](file:///C:/a.md)\n- [ ] Add it, but ask",
                "# t\na\n- [ ] Add it",
            ),
            ("```\n# t\nunsafe.", "safe."),
            ("# t\n[a](file: b)", "# t\na"),
            // What isn't a link stays as it is to the letter, and a link has few other forms.
            (
                "# t\nSee file:///C:/a.md\n- [x] Do",
                "# t\nSee a.md\n- [ ] Do",
            ),
            ("# t\n[a](file:///C:/a.md) [1] b", "# t\na [2] b"),
            (
                "# t\n[a](file:///C:/a.md) 5 [b](file:///C:/b.md)",
                "# t\na 6 b",
            ),
            (
                "# t\n[a](file:///C:/a.md) no [b](file:///C:/b.md)",
                "# t\na b",
            ),
            ("# t\n[a b](file:///C:/a.md)", "# t\na"),
            ("# t\n[and/or](file:///C:/a.md)", "# t\nor"),
            ("# t\n[a](file:///C:/a.md#L5)", "# t\na:6"),
            ("# t\n[](file:///C:/a.md)", "# t\nC:/a.md"),
        ] {
            let item = Item::Report {
                id: "r".into(),
                title: "t".into(),
                markdown: stored.into(),
            };
            assert_eq!(words_before_stored(&item, "", text), None, "{text:?}");
        }
        // A plan of this version is found as it is, or not at all.
        let text = "Title: t\n## S\nSee [a](file:///C:/a.md) b\n```\nls\n```";
        for stored in [
            "## S\nSee a b\n```\nls\n```",
            "## S\nSee [a](file:///C:/a.md) b\n```\nls",
        ] {
            assert!(words_before_stored(&made_plan("t", stored), "", text).is_some());
            assert_eq!(words_before(&made_plan("t", stored), text), None);
        }
    }

    fn made_plan(title: &str, markdown: &str) -> Item {
        Item::Plan {
            id: "p".into(),
            title: title.into(),
            markdown: markdown.into(),
            state: PlanState::Ready,
            missing_paths: Vec::new(),
        }
    }

    #[test]
    fn a_plan_has_a_title_line_and_a_section() {
        for (text, is_plan) in [
            ("Title: t\n\n## Problem\nx", true),
            ("Done.\n\nTitle: t\r\n## Problem\r\nx", true),
            ("```md\nTitle: t\n## Problem\nx\n```", true),
            ("Yes, that path is right.", false),
            ("Title: t\n\nNo section here.", false),
            ("Title: t\n### Deeper\n##\n##tag", false),
            ("## Problem\nx", false),
            ("## Before\nTitle: t\nx", false),
            ("Title: t\n```sh\n## a comment\n```", false),
            ("Title: t\n```sh\n## a comment\n```\n## Problem", true),
            ("Title: t\n```diff\n-   ```\n+   ~~~\n```\n## Problem", true),
            ("# t\n1. Edit it.\n2. ```sh\n   npm t\n   ```", true),
            ("Here:\n```md\nTitle: t\n```\n## Problem", false),
            ("", false),
        ] {
            assert_eq!(has_plan_shape(text), is_plan, "{text:?}");
        }
    }

    #[test]
    fn space_is_what_javascript_trims() {
        assert_eq!(trim("\u{FEFF} \u{A0}\u{2028}a\u{3000}\t"), "a");
        assert_eq!(trim("\u{85}a"), "\u{85}a");
    }

    // ---------------------------------------------------------------- paths

    const TRACKED: [&str; 5] = [
        "src/main.ts",
        "src/features/plan/store.ts",
        "docs/guide.md",
        "Cargo.toml",
        ".github/workflows/ci.yml",
    ];

    #[test]
    fn only_paths_that_name_no_file_are_missing() {
        for (body, missing) in [
            (
                "`src/main.ts` `main.ts` `plan/store.ts` `src/nope.ts` `docs` `docs/missing` \
                 `feat/contact-form` `and/or` `.env` `.ts` `foo.ts`",
                &["src/nope.ts", "docs/missing", "foo.ts"][..],
            ),
            (
                "`src/main.ts:12` `src/main.ts#L5` `./src/main.ts` `/src/main.ts` \
                 `src/gone.rs:3:4` `src/features/`",
                &["src/gone.rs"],
            ),
            (
                "- `src/new.ts` (create)\n- `src/also-missing.ts` (edit)\nUse `src/new.ts` later",
                &["src/also-missing.ts"],
            ),
            (
                "A renewed look at `src/renewed.ts`\nThis is NEW: `src/upper.ts`",
                &["src/renewed.ts"],
            ),
            (
                "`https://example.com/a.ts` `git show HEAD:src/x.ts` `../up/x.ts` `src/**/*.ts` \
                 `(src/paren.ts)` `src/a b.ts`",
                &["src/paren.ts"],
            ),
            (
                "`x/y.ts` `x/y.ts` `z.py` `Z.PY`",
                &["x/y.ts", "z.py", "Z.PY"],
            ),
            (
                "`node.js` `v1.2.3` `package.json` `Cargo.lock` `a.b`",
                &["node.js", "package.json", "Cargo.lock"],
            ),
            (
                "`src/\nbroken.ts` then `src/ok-missing.ts`",
                &["src/ok-missing.ts"],
            ),
            ("`n.ts` `src/MAIN.ts`", &["n.ts", "src/MAIN.ts"]),
        ] {
            assert_eq!(missing_paths(body, &TRACKED, &[]), missing, "{body:?}");
        }
        let long = |stem: usize| format!("`{}.ts`", "a".repeat(stem));
        assert_eq!(missing_paths(&long(197), &TRACKED, &[]).len(), 1);
        assert_eq!(missing_paths(&long(198), &TRACKED, &[]).len(), 0);

        // A worktree, then its repository.
        let unix = ["/home/me/trees/w#1", "/home/me/shop"];
        let windows = ["C:\\trees\\w 1", "C:/Users/Me/shop"];
        let unc = ["\\\\nas\\me\\shop"];
        let on_mac = cfg!(target_os = "macos");
        for (roots, body, missing) in [
            (
                &unix[..],
                "`/home/me/shop/src/main.ts` `/home/me/trees/w#1/src/main.ts:12` `/home/me/shop` \
                 `/home/me/shop/src/gone.ts:3` `/home/me/trees/w#1/docs/no.md#L5` \
                 `/home/me/shop/src/features/`",
                &["src/gone.ts", "docs/no.md"][..],
            ),
            // Nobody can say what is there.
            (
                &unix,
                "`/etc/hosts.conf` `/home/me/shopping/src/gone.ts` `/src/gone.ts` `/gone.ts` \
                 `/home/me/shop/../a.ts` `C:/Users/Me/shop/src/gone.ts` `C:\\gone.ts`",
                &[],
            ),
            (
                &unix,
                "`/home/me/shop/src/later.ts` (new)\nThen `src/later.ts`",
                &[],
            ),
            (
                &windows,
                "`C:/Users/Me/shop/src/main.ts` `c:\\users\\me\\SHOP\\src\\main.ts` \
                 `C:\\trees\\w 1\\src\\main.ts:12` `C:\\Users\\Me\\shop\\src\\gone.ts:3` \
                 `c:/trees/w 1/docs/no.md`",
                &["src/gone.ts", "docs/no.md"],
            ),
            (
                &windows,
                "`D:/Users/Me/shop/src/gone.ts` `C:\\Users\\Me\\gone.ts` `/c/Users/Me/shop/gone.ts`",
                &[],
            ),
            (
                &unc,
                "`\\\\NAS\\me\\shop\\src\\gone.ts` `\\\\nas\\me\\gone.ts`",
                &["src/gone.ts"],
            ),
        ] {
            let roots: Vec<String> = roots.iter().map(|root| root.to_string()).collect();
            assert_eq!(missing_paths(body, &TRACKED, &roots), missing, "{body:?}");
        }
        let roots = unix.map(String::from);
        let other_case = missing_paths("`/Home/me/Shop/src/gone.ts`", &TRACKED, &roots);
        assert_eq!(!other_case.is_empty(), on_mac);
    }

    fn missing_of(item: Option<Item>) -> Vec<String> {
        match item {
            Some(Item::Plan { missing_paths, .. }) => missing_paths,
            other => panic!("no plan: {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_plans_paths_are_checked_against_the_repository() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        let git = |args: &'static [&'static str]| async move {
            run_git(repo.to_str(), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        };
        git(&["init", "-q", "-b", "main"]).await;
        std::fs::create_dir(repo.join("src")).unwrap();
        std::fs::write(repo.join("src/main.ts"), "").unwrap();
        std::fs::write(repo.join("untracked.ts"), "").unwrap();
        git(&["add", "src/main.ts"]).await;

        let text = "Title: t\n\nSee `src/main.ts`, `untracked.ts` and `src/gone.ts`.";
        let item = from_final_text(Access::Plan, text, repo, repo, "turn/plan").await;
        assert_eq!(
            item,
            Some(Item::Plan {
                id: "turn/plan".into(),
                title: "t".into(),
                markdown: "See `src/main.ts`, `untracked.ts` and `src/gone.ts`.".into(),
                state: PlanState::Ready,
                missing_paths: vec!["untracked.ts".into(), "src/gone.ts".into()],
            })
        );

        let sent = Item::Plan {
            id: "p".into(),
            title: "Plan".into(),
            markdown: "`src/gone.ts`".into(),
            state: PlanState::Draft,
            missing_paths: vec!["stale".into()],
        };
        let Item::Plan {
            id,
            title,
            state,
            missing_paths,
            ..
        } = check_plan_paths(sent, repo, repo).await
        else {
            panic!("still a plan")
        };
        assert_eq!((&*id, &*title, state), ("p", "Plan", PlanState::Draft));
        assert_eq!(missing_paths, ["src/gone.ts"]);

        // By their whole paths, below its folder as it is or as the disk names it, and below the
        // repository its folder is a worktree of.
        let main = tempfile::tempdir().unwrap();
        let real = dunce::canonicalize(repo).unwrap();
        let mut text = "Title: t\n\nSee".to_string();
        for root in [repo, &real, main.path()] {
            for name in ["src/main.ts", "src/gone.ts"] {
                text += &format!(" `{}`", root.join(name).display());
            }
        }
        let item = from_final_text(Access::Plan, &text, repo, main.path(), "i").await;
        assert_eq!(missing_of(item), ["src/gone.ts"]);

        let text = "```yaml\ntitle: x\n```\nTitle: Real\n\n## P\nSee `src/gone.ts`";
        let item = from_final_text(Access::Plan, text, repo, repo, "i").await;
        let Some(Item::Plan {
            title, markdown, ..
        }) = &item
        else {
            panic!("no plan: {item:?}")
        };
        assert_eq!(title, "Real");
        assert_eq!(markdown, "## P\nSee `src/gone.ts`");
        assert_eq!(missing_of(item), ["src/gone.ts"]);
    }

    #[tokio::test]
    async fn paths_are_compared_off_the_async_threads_and_a_panic_changes_nothing() {
        let sent = Item::Plan {
            id: "p".into(),
            title: "Plan".into(),
            markdown: "x".into(),
            state: PlanState::Draft,
            missing_paths: vec!["earlier".into()],
        };
        let here = std::thread::current().id();
        let checked = with_missing_paths(sent.clone(), move || {
            assert_ne!(std::thread::current().id(), here);
            vec!["found".into()]
        });
        assert_eq!(missing_of(Some(checked.await)), ["found"]);
        let checked = with_missing_paths(sent.clone(), || panic!("a comparison that fails"));
        assert_eq!(checked.await, sent);
    }

    #[tokio::test]
    async fn a_folder_without_a_repository_claims_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let text = "Title: t\n\nSee `src/gone.ts`.";
        let item = from_final_text(Access::Plan, text, dir.path(), dir.path(), "i").await;
        assert_eq!(missing_of(item), [""; 0]);
    }

    #[tokio::test]
    async fn only_plan_and_research_turns_have_an_artifact() {
        let dir = tempfile::tempdir().unwrap();
        let text = "# Title\n\nbody";
        for access in [Access::Edit, Access::Unknown] {
            assert_eq!(
                from_final_text(access, text, dir.path(), dir.path(), "i").await,
                None
            );
        }
        let report = Item::Report {
            id: "i".into(),
            title: "Title".into(),
            markdown: text.into(),
        };
        let found = from_final_text(Access::Research, text, dir.path(), dir.path(), "i").await;
        assert_eq!(found, Some(report.clone()));
        assert_eq!(
            check_plan_paths(report.clone(), dir.path(), dir.path()).await,
            report
        );
    }
}
