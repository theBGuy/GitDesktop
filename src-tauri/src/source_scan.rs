//! A Rust lexer for the source-scan tests: it classifies every byte of a source text as
//! code, comment or literal, so a scan reads code through a mask instead of stripping
//! text by line rules.

/// What one byte of Rust source belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Lex {
    Code,
    Comment,
    Literal,
}

/// `text` with the lexical class of each of its bytes.
pub(crate) struct Lexed<'a> {
    pub(crate) text: &'a str,
    class: Vec<Lex>,
    starts: Vec<usize>,
}

// Alignment invariant: comment and literal token boundaries follow rustc_lexer. They agree
// with `lexRust` (scripts/check-rust-invariants.mjs) except where rustc reads otherwise: a
// raw identifier, a literal's suffix and an escaped unicode char past 16 units are read
// whole, a non-ASCII char continues an identifier unless it is Pattern_White_Space, an
// unclosed `b'` or `'\` is an error, and a lifetime or label tick is Code (the JS blanks
// it). A newline takes its construct's class (a line comment's is Code). Input is LF text.
/// Classifies every byte of `text`. Err names the construct ("block comment", "string",
/// "raw string", "char literal", "byte literal") and the 1-based line it opened on when
/// it runs off the end or never closes.
pub(crate) fn lex_rust(text: &str) -> Result<Lexed<'_>, String> {
    let bytes = text.as_bytes();
    let mut class = vec![Lex::Code; bytes.len()];
    let mut i = 0;
    while i < bytes.len() {
        let rest = &bytes[i..];
        let token = if rest.starts_with(b"//") {
            let end = text[i..].find('\n').map_or(bytes.len(), |n| i + n);
            Some((end, Lex::Comment))
        } else if rest.starts_with(b"/*") {
            let end = block_comment_end(bytes, i)
                .ok_or_else(|| unterminated(text, "block comment", i))?;
            Some((end, Lex::Comment))
        } else if bytes[i] == b'"' {
            let end = quoted_end(text, i).ok_or_else(|| unterminated(text, "string", i))?;
            Some((end, Lex::Literal))
        } else if bytes[i] == b'\'' {
            // No lifetime starts with a backslash, so `'\` always opens a char literal.
            match char_end(text, i) {
                None if bytes.get(i + 1) == Some(&b'\\') => {
                    return Err(unterminated(text, "char literal", i));
                }
                end => end.map(|end| (end, Lex::Literal)),
            }
        } else if text[i..].starts_with(is_ident) {
            prefixed_literal(text, i)?.map(|end| (end, Lex::Literal))
        } else {
            None
        };
        i = match token {
            Some((end, lex)) => {
                // A literal's suffix is an identifier glued to its end, and part of its token.
                let end = match lex {
                    Lex::Literal if text[end..].starts_with(is_ident_start) => ident_end(text, end),
                    _ => end,
                };
                class[i..end].fill(lex);
                end
            }
            // An identifier, raw ones included, is consumed whole, so a literal prefix is
            // only read at its start.
            None if text[i..].starts_with("r#") && text[i + 2..].starts_with(is_ident_start) => {
                ident_end(text, i + 2)
            }
            None if text[i..].starts_with(is_ident) => ident_end(text, i),
            None => i + text[i..].chars().next().map_or(1, char::len_utf8),
        };
    }
    let mut starts = vec![0];
    starts.extend(
        text.match_indices('\n')
            .map(|(at, _)| at + 1)
            .filter(|&start| start < text.len()),
    );
    Ok(Lexed {
        text,
        class,
        starts,
    })
}

impl Lexed<'_> {
    /// Byte `at`'s class; `at == text.len()` reads as Code.
    pub(crate) fn class(&self, at: usize) -> Lex {
        if at == self.text.len() {
            Lex::Code
        } else {
            self.class[at]
        }
    }

    /// The offset of every line start: 0, and each byte after a `\n` short of the end.
    pub(crate) fn line_starts(&self) -> &[usize] {
        &self.starts
    }

    /// Whether the line starting at `start` is a code line. Its first byte is not white
    /// space, and either that byte is no Literal and its code view holds more than white
    /// space, or the line closes a literal into code holding a `{` or `}`: a line that
    /// only ends a multi-line string (`";`) stays out.
    pub(crate) fn starts_code(&self, start: usize) -> bool {
        let bytes = self.text.as_bytes();
        let Some(&first) = bytes.get(start) else {
            return false;
        };
        let end = self.text[start..]
            .find('\n')
            .map_or(bytes.len(), |n| start + n);
        if first.is_ascii_whitespace() {
            return false;
        }
        if self.class[start] == Lex::Literal {
            return (start..end)
                .any(|at| self.class[at] == Lex::Code && matches!(bytes[at], b'{' | b'}'));
        }
        (start..end).any(|at| self.class[at] != Lex::Comment && !bytes[at].is_ascii_whitespace())
    }

    /// `text` with every Comment byte but `\n` turned into a space.
    pub(crate) fn code_view(&self) -> String {
        self.blanked(|lex| lex == Lex::Comment)
    }

    /// `code_view` with every Literal byte but `\n` turned into a space too.
    pub(crate) fn masked_view(&self) -> String {
        self.blanked(|lex| lex != Lex::Code)
    }

    /// Start of the first line after byte `from` whose first byte is an in-code `}`.
    pub(crate) fn column0_close_after(&self, from: usize) -> Option<usize> {
        let later = self.starts.partition_point(|&start| start <= from);
        self.starts[later..].iter().copied().find(|&start| {
            self.text.as_bytes().get(start) == Some(&b'}') && self.class(start) == Lex::Code
        })
    }

    /// The in-code `}` matching the in-code `{` at `open`, counting only in-code braces,
    /// or None when it never closes.
    pub(crate) fn matching_close(&self, open: usize) -> Option<usize> {
        let mut depth = 0usize;
        for (at, &b) in self.text.as_bytes().iter().enumerate().skip(open) {
            if self.class[at] != Lex::Code {
                continue;
            }
            match b {
                b'{' => depth += 1,
                b'}' => {
                    depth = depth.checked_sub(1)?;
                    if depth == 0 {
                        return Some(at);
                    }
                }
                _ => {}
            }
        }
        None
    }

    fn blanked(&self, blank: impl Fn(Lex) -> bool) -> String {
        let bytes = self
            .text
            .bytes()
            .zip(&self.class)
            .map(|(byte, &lex)| {
                if byte != b'\n' && blank(lex) {
                    b' '
                } else {
                    byte
                }
            })
            .collect();
        String::from_utf8(bytes).expect("every byte of a char shares its class")
    }
}

/// Whether `c` continues an identifier. rustc rejects any non-ASCII char in code that is
/// neither an identifier char nor Pattern_White_Space, so on valid Rust every other
/// non-ASCII char continues one.
pub(crate) fn is_ident(c: char) -> bool {
    c.is_ascii_alphanumeric()
        || c == '_'
        || (!c.is_ascii() && !matches!(u32::from(c), 0x85 | 0x200E | 0x200F | 0x2028 | 0x2029))
}

fn is_ident_start(c: char) -> bool {
    is_ident(c) && !c.is_ascii_digit()
}

/// Past the identifier chars from `at`.
fn ident_end(text: &str, at: usize) -> usize {
    text[at..]
        .find(|c: char| !is_ident(c))
        .map_or(text.len(), |n| at + n)
}

fn unterminated(text: &str, construct: &str, open: usize) -> String {
    let line = text[..open].matches('\n').count() + 1;
    format!("unterminated {construct} opened on line {line}")
}

/// Past the `*/` matching the `/*` at `open`, counting nested pairs.
fn block_comment_end(bytes: &[u8], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut j = open;
    while j < bytes.len() {
        if bytes[j..].starts_with(b"/*") {
            depth += 1;
            j += 2;
        } else if bytes[j..].starts_with(b"*/") {
            depth -= 1;
            j += 2;
            if depth == 0 {
                return Some(j);
            }
        } else {
            j += 1;
        }
    }
    None
}

/// Past the closing quote of the escape-aware string whose `"` is at `open`; a backslash
/// consumes the char after it, a newline included.
fn quoted_end(text: &str, open: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut j = open + 1;
    while j < bytes.len() {
        match bytes[j] {
            b'\\' => j += 1 + text[j + 1..].chars().next().map_or(0, char::len_utf8),
            b'"' => return Some(j + 1),
            _ => j += 1,
        }
    }
    None
}

/// Past a char literal whose tick is at `open`, or None when the tick opens a lifetime or
/// a label (`'a`, `'_`, `'static`, `'outer:`).
fn char_end(text: &str, open: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let at = |k: usize| bytes.get(k).copied();
    let is_tick = |k: usize| at(k) == Some(b'\'');
    if at(open + 1) == Some(b'\\') {
        let body = open + 2;
        if at(body) == Some(b'u') && at(body + 1) == Some(b'{') {
            let digits = bytes[body + 2..]
                .iter()
                .take_while(|b| b.is_ascii_hexdigit() || **b == b'_')
                .count();
            let close = body + 2 + digits;
            if at(close) == Some(b'}') && is_tick(close + 1) {
                return Some(close + 2);
            }
        }
        let hex = |k: usize| at(k).is_some_and(|b| b.is_ascii_hexdigit());
        if at(body) == Some(b'x') && hex(body + 1) && hex(body + 2) && is_tick(body + 3) {
            return Some(body + 4);
        }
        if let Some(c) = text[body..].chars().next() {
            if is_tick(body + c.len_utf8()) {
                return Some(body + c.len_utf8() + 1);
            }
        }
    }
    let c = text[open + 1..].chars().next()?;
    let end = open + 1 + c.len_utf8();
    (c != '\'' && is_tick(end)).then_some(end + 1)
}

/// Past a literal opened by the identifier start at `at` (`b"`, `c"`, a raw `r`/`br`/`cr`
/// string, `b'`), or None when the identifier opens no literal.
fn prefixed_literal(text: &str, at: usize) -> Result<Option<usize>, String> {
    let bytes = text.as_bytes();
    let mut r = at;
    if matches!(bytes[r], b'b' | b'c') {
        r += 1;
    }
    if bytes.get(r) == Some(&b'r') {
        let hashes = bytes[r + 1..].iter().take_while(|&&b| b == b'#').count();
        let open = r + 1 + hashes;
        if bytes.get(open) == Some(&b'"') {
            let close = format!("\"{}", "#".repeat(hashes));
            return text[open + 1..]
                .find(&close)
                .map(|n| Some(open + 1 + n + close.len()))
                .ok_or_else(|| unterminated(text, "raw string", at));
        }
    }
    let next = bytes.get(at + 1).copied();
    if matches!(bytes[at], b'b' | b'c') && next == Some(b'"') {
        return quoted_end(text, at + 1)
            .map(Some)
            .ok_or_else(|| unterminated(text, "string", at));
    }
    if bytes[at] == b'b' && next == Some(b'\'') {
        return char_end(text, at + 1)
            .map(Some)
            .ok_or_else(|| unterminated(text, "byte literal", at));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn letter(lex: Lex) -> char {
        match lex {
            Lex::Code => 'c',
            Lex::Comment => 'm',
            Lex::Literal => 'l',
        }
    }

    /// One letter per char of the text, after asserting each char's bytes share a class.
    fn letters(lexed: &Lexed) -> String {
        lexed
            .text
            .char_indices()
            .map(|(at, c)| {
                let lex = lexed.class(at);
                for k in at..at + c.len_utf8() {
                    assert_eq!(lexed.class(k), lex, "{:?} splits {c:?}", lexed.text);
                }
                letter(lex)
            })
            .collect()
    }

    /// Lexes `lines` joined by `\n` and checks each char's class, each line start's class
    /// and both views. `want` holds a letter per char of its line (`c` code, `m` comment,
    /// `l` literal) plus, on every line but the last, one for the `\n` after it.
    fn check(lines: &[&str], want: &[&str]) {
        assert_eq!(lines.len(), want.len(), "{lines:?}");
        for (k, (line, w)) in lines.iter().zip(want).enumerate() {
            let newline = usize::from(k + 1 < lines.len());
            assert_eq!(
                w.chars().count(),
                line.chars().count() + newline,
                "{line:?} vs {w:?}"
            );
        }
        let text = lines.join("\n");
        assert!(!text.is_empty());
        let lexed = lex_rust(&text).unwrap_or_else(|e| panic!("{text:?}: {e}"));
        assert_eq!(lexed.text, text);
        let all = want.concat();
        assert_eq!(letters(&lexed), all, "classes of {text:?}");

        let want_starts: String = want
            .iter()
            .enumerate()
            .filter(|(k, w)| k + 1 < want.len() || !w.is_empty())
            .filter_map(|(_, w)| w.chars().next())
            .collect();
        let starts: String = lexed
            .line_starts()
            .iter()
            .map(|&start| letter(lexed.class(start)))
            .collect();
        assert_eq!(starts, want_starts, "line starts of {text:?}");

        let view = |blank: &[char]| -> String {
            text.chars()
                .zip(all.chars())
                .map(|(c, l)| {
                    if c != '\n' && blank.contains(&l) {
                        " ".repeat(c.len_utf8())
                    } else {
                        c.to_string()
                    }
                })
                .collect()
        };
        assert_eq!(lexed.code_view(), view(&['m']), "code view of {text:?}");
        assert_eq!(
            lexed.masked_view(),
            view(&['m', 'l']),
            "masked view of {text:?}"
        );
    }

    fn code_only(text: &str) {
        check(&[text], &["c".repeat(text.chars().count()).as_str()]);
    }

    #[test]
    fn comments_nest_and_end_at_their_close() {
        check(&["/* a /* b */ c */ x"], &["mmmmmmmmmmmmmmmmmcc"]);
        check(&["/// d", "//! e", "x"], &["mmmmmc", "mmmmmc", "c"]);
        check(&["/** f */ x", "/*! g */"], &["mmmmmmmmccc", "mmmmmmmm"]);
        check(&["/* // */ x"], &["mmmmmmmmcc"]);
        check(&["// \"", "x"], &["mmmmc", "c"]);
        check(&["/* a", "b */ x"], &["mmmmm", "mmmmcc"]);
        code_only("a */ b");
    }

    #[test]
    fn strings_take_escapes_and_run_across_lines() {
        check(&[r#"let s = "/*"; x"#], &["ccccccccllllccc"]);
        check(&[r#""a\"b" x"#], &["llllllcc"]);
        check(&[r#""a\"#, r#"b" x"#], &["llll", "llcc"]);
        check(&[r#""a"#, r#"b""#], &["lll", "ll"]);
        check(&[r#"b"\"" c"x""#], &["lllllcllll"]);
        check(&[r#"bar"x""#], &["ccclll"]);
    }

    #[test]
    fn raw_strings_close_at_their_own_hashes_and_take_no_escapes() {
        check(&[r#"r"a\" x"#], &["lllllcc"]);
        check(&[r##"r#"a " b"# x"##], &["llllllllllcc"]);
        check(&[r###"br##"x"#y"##"###], &["llllllllllll"]);
        check(&[r##"cr#"z"#"##], &["lllllll"]);
        code_only("let r#match = 1;");
    }

    #[test]
    fn ticks_open_chars_or_stay_code() {
        check(
            &[r#"'a' '\'' '\\' '\x7f' b'x' '"'"#],
            &["lllcllllcllllcllllllcllllclll"],
        );
        let escape = char::from(92u8);
        let unicode = format!("'{escape}u{{1F600}}' x");
        check(&[unicode.as_str()], &["lllllllllllcc"]);
        let wide = ['\'', char::from_u32(0xE9).unwrap(), '\'', ' ', '\''];
        let wide: String = wide
            .into_iter()
            .chain([char::from_u32(0x1F600).unwrap(), '\''])
            .collect();
        check(&[wide.as_str()], &["lllclll"]);
        code_only("fn f<'a>(s: &'a str) -> &'static str {}");
        code_only("'outer: loop { break 'outer; }");
        code_only("fn g(x: &'_ u8) {}");
        code_only("let t = 'a");
    }

    #[test]
    fn raw_identifiers_are_code_whole() {
        check(&[r#"stringify!(r#r"\"")"#], &["ccccccccccccccllllc"]);
        code_only("let r#r = r#_x;");
    }

    #[test]
    fn non_ascii_chars_continue_identifiers_unless_they_are_white_space() {
        let accent = char::from_u32(0x301).unwrap();
        let joined = format!(r#"r#e{accent}r"\"" x"#);
        check(&[joined.as_str()], &["cccccllllcc"]);
        let separator = char::from_u32(0x2028).unwrap();
        let spaced = format!(r#"x{separator}r"a""#);
        check(&[spaced.as_str()], &["ccllll"]);
    }

    #[test]
    fn literal_suffixes_belong_to_the_literal() {
        check(
            &[r#"stringify!("x"include!())"#],
            &["cccccccccccllllllllllcccc"],
        );
        check(&[r#"'a'suf r"x"s b"x"y 1u8"#], &["llllllclllllclllllcccc"]);
        check(&[r#""x"1"#], &["lllc"]);
    }

    #[test]
    fn line_starts_and_views_keep_every_offset() {
        let empty = lex_rust("").unwrap();
        assert_eq!(empty.line_starts(), [0]);
        assert_eq!(empty.class(0), Lex::Code);
        assert_eq!(empty.code_view(), "");
        assert_eq!(empty.masked_view(), "");
        assert_eq!(empty.column0_close_after(0), None);
        assert_eq!(lex_rust("x\ny").unwrap().line_starts(), [0, 2]);
        assert_eq!(lex_rust("x\ny\n").unwrap().line_starts(), [0, 2]);
        assert_eq!(lex_rust("x\n\ny").unwrap().line_starts(), [0, 2, 3]);
        let quoted = lex_rust("\"x\"").unwrap();
        assert_eq!(quoted.class(0), Lex::Literal);
        assert_eq!(quoted.class(3), Lex::Code);

        let lexed = lex_rust("let s = \"a\"; // c\n/* d */ x").unwrap();
        let five = " ".repeat(5);
        let eight = " ".repeat(8);
        assert_eq!(lexed.code_view(), format!("let s = \"a\";{five}\n{eight}x"));
        assert_eq!(lexed.masked_view(), format!("let s =    ;{five}\n{eight}x"));
    }

    #[test]
    fn column0_close_skips_comments_literals_and_indented_braces() {
        let text = "mod m {\n    let s = \"\n}\n\";\n    /*\n}\n*/\n    }\n}\nfn after() {}\n}\n";
        let lexed = lex_rust(text).unwrap();
        let close = text.find("\n}\nfn after").unwrap() + 1;
        let last = text.rfind("\n}\n").unwrap() + 1;
        assert_eq!(lexed.column0_close_after(0), Some(close));
        assert_eq!(lexed.column0_close_after(close - 1), Some(close));
        assert_eq!(lexed.column0_close_after(close), Some(last));
        assert_eq!(lexed.column0_close_after(last), None);
    }

    #[test]
    fn matching_close_counts_only_code_braces() {
        let text = "fn f() { let s = \"}\"; /* } */ let c = '}'; { g(); } }\n}";
        let lexed = lex_rust(text).unwrap();
        let open = text.find('{').unwrap();
        assert_eq!(lexed.matching_close(open), Some(text.len() - 3));
        assert_eq!(lexed.matching_close(text.len() - 1), None);
        assert_eq!(lex_rust("{ \"}\"").unwrap().matching_close(0), None);
    }

    #[test]
    fn runaway_constructs_name_themselves_and_their_line() {
        let mut wrong = Vec::new();
        for (text, want) in [
            ("/* x", "unterminated block comment opened on line 1"),
            ("/* /* */", "unterminated block comment opened on line 1"),
            ("a\n/* x", "unterminated block comment opened on line 2"),
            ("\"x", "unterminated string opened on line 1"),
            ("let s = \"a\nb", "unterminated string opened on line 1"),
            ("x\nb\"x", "unterminated string opened on line 2"),
            ("c\"x", "unterminated string opened on line 1"),
            ("r#\"x\"", "unterminated raw string opened on line 1"),
            ("br\"x", "unterminated raw string opened on line 1"),
            ("\n\ncr##\"x\"#", "unterminated raw string opened on line 3"),
            ("let b = b'x;", "unterminated byte literal opened on line 1"),
            ("a\nb'\\x7f", "unterminated byte literal opened on line 2"),
            ("'\\", "unterminated char literal opened on line 1"),
            (
                "a\nlet c = '\\x7f;",
                "unterminated char literal opened on line 2",
            ),
            (
                "let c = '\\u{1F600};",
                "unterminated char literal opened on line 1",
            ),
        ] {
            let got = lex_rust(text).err();
            if got.as_deref() != Some(want) {
                wrong.push(format!("{text:?}: {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Each decoy is well-formed under the lexer and under the deletion of the arm it
    /// names, and its target line's start class differs between the two.
    #[test]
    fn decoys_behind_each_arm_read_their_target_line_right() {
        let rows = [
            // nesting: a depth that never passes 1 ends the comment on line 1
            (
                r###"/* /* */
fn planted() {}
 */"###,
                "fn planted",
                Lex::Comment,
            ),
            // hash count: closing at the first quote ends the string on line 1
            (
                r###"r##"a"#
fn planted() {}
"#"##"###,
                "fn planted",
                Lex::Literal,
            ),
            // escape: without the backslash skip the string ends on line 1
            (
                r###""a\"
fn planted() {}
\"""###,
                "fn planted",
                Lex::Literal,
            ),
            // raw strings take no escapes: a skip there runs it to line 3
            (
                r###"r"a\";
fn found() {}
// ""###,
                "fn found",
                Lex::Code,
            ),
            // char quote: a tick read as code opens a string at the quote
            (
                r###"let q = '"';
fn found() {}
let r = '"';"###,
                "fn found",
                Lex::Code,
            ),
            // lifetime: a tick read as a char runs to the next tick
            (
                r###"fn f<'a>() {}
fn found() {}
fn g<'b>() {}"###,
                "fn found",
                Lex::Code,
            ),
            // line state: a line start read as code would ignore the open string
            (
                r###""a\
fn planted() {}
""###,
                "fn planted",
                Lex::Literal,
            ),
        ];
        let mut wrong = Vec::new();
        for (text, target, want) in rows {
            let lexed = lex_rust(text).unwrap_or_else(|e| panic!("{text:?}: {e}"));
            let start = lexed
                .line_starts()
                .iter()
                .copied()
                .find(|&start| text[start..].starts_with(target))
                .unwrap_or_else(|| panic!("{text:?} has no {target:?} line"));
            let got = lexed.class(start);
            if got != want {
                wrong.push(format!(
                    "{text:?}: {target:?} starts in {got:?}, not {want:?}"
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }
}
