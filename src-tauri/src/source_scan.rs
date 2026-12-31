//! Byte classes for the source-scan tests: every byte of a source text is code, comment or
//! literal, read from proc-macro2's tokens, so a scan reads code through a mask instead of
//! stripping text by line rules. The fn items with a body come from syn's parse of the same
//! tokens, and a fn's text (`fn_text`) is carved from its `fn` keyword to its body's close.
//! `Scan` reads a text as syn nodes for code-shape queries, macro input included.

use std::borrow::Cow;
use std::cell::RefCell;
use std::cmp::Reverse;
use std::collections::HashMap;
use std::fmt;
use std::ops::Range;
use std::rc::Rc;
use std::str::FromStr;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use proc_macro2::{Delimiter, Group, Spacing, TokenStream, TokenTree};
use syn::ext::IdentExt;
use syn::parse::Parser;
use syn::punctuated::Punctuated;
use syn::spanned::Spanned;
use syn::visit::Visit;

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
    class: Cow<'a, [Lex]>,
    starts: Cow<'a, [usize]>,
    lits: Cow<'a, [StrLit]>,
}

/// One string-literal token, plain or raw: its byte range, its decoded value and its
/// suffix ("" when it has none).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StrLit {
    pub(crate) at: Range<usize>,
    pub(crate) value: String,
    pub(crate) suffix: String,
}

// Alignment: the classes follow proc-macro2's tokens, which read as rustc_lexer does but in
// two places, neither of which occurs in rustfmt-clean code: after a lifetime tick it reads
// a literal first, so `'r"x"` is a tick and a raw string where rustc reads a lifetime and a
// string, and the text `(/*ERROR*/)` is one Literal. A newline takes its construct's class
// (a line comment's is Code). Input is LF text.
/// Classifies every byte of `text`: a doc comment is Comment (proc-macro2 hands it over as
/// a literal), any other literal but a number is Literal, suffix included, and a plain
/// comment is Comment. Err names the construct proc-macro2 could not read and its 1-based
/// line: an unterminated "block comment", "string", "raw string", "char literal" or "byte
/// literal" by the line it opened on, an unclosed delimiter by its opener, an unmatched one
/// by itself, and any other unreadable text by its line.
pub(crate) fn lex_rust(text: &str) -> Result<Lexed<'_>, String> {
    let (_, class, lits) = tokenize(text)?;
    Ok(Lexed {
        text,
        class: Cow::Owned(class),
        starts: Cow::Owned(line_starts(text)),
        lits: Cow::Owned(lits),
    })
}

/// `text`'s tokens with the class of each of its bytes and its string literals.
fn tokenize(text: &str) -> Result<(TokenStream, Vec<Lex>, Vec<StrLit>), String> {
    let tokens = TokenStream::from_str(text)
        .map_err(|error| lex_refusal(text, error.span().byte_range().start))?;
    let mut class = vec![Lex::Code; text.len()];
    let mut covered = vec![false; text.len()];
    let mut lits = Vec::new();
    classify_tokens(tokens.clone(), text, &mut class, &mut covered, &mut lits);
    lits.sort_by_key(|lit| lit.at.start);
    mark_comments(text, &covered, &mut class);
    Ok((tokens, class, lits))
}

/// A fn item with a body: its name (a raw prefix removed), the offsets of its `fn` keyword
/// and of its body's `{` and `}`, and whether it is a direct item of the file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FnItem {
    pub(crate) name: String,
    pub(crate) fn_at: usize,
    pub(crate) open: usize,
    pub(crate) close: usize,
    pub(crate) top_level: bool,
}

/// One source text, LF-normalized, with its byte classes, string literals and fn items in
/// `fn_at` order. Plain data only: proc-macro2 and syn values hold spans that belong to the
/// thread that lexed them, so the process-wide memo shares this instead.
pub(crate) struct Indexed {
    text: Arc<str>,
    class: Vec<Lex>,
    starts: Vec<usize>,
    lits: Vec<StrLit>,
    fns: Vec<FnItem>,
}

impl Indexed {
    /// The indexed text with its classes, borrowed.
    pub(crate) fn lexed(&self) -> Lexed<'_> {
        Lexed {
            text: &self.text,
            class: Cow::Borrowed(&self.class),
            starts: Cow::Borrowed(&self.starts),
            lits: Cow::Borrowed(&self.lits),
        }
    }

    /// Every fn item with a body, the fns of impls, traits (a default body), inline modules
    /// and fn bodies included; never a body-less declaration or anything inside macro input.
    pub(crate) fn fns(&self) -> &[FnItem] {
        &self.fns
    }
}

/// `source`'s index, CRLF read as LF. Each distinct text is lexed and parsed once per test
/// process, a refusal included (libtest runs each test on its own thread, and the crate's
/// largest files are near 1 MB). Panics `{file}: {refusal}`: the lex refusal, a parse error
/// as `line N: ..`, or, for text that stops short, `at end of text (line N): ..` with its
/// last line.
pub(crate) fn index(file: &str, source: &str) -> Arc<Indexed> {
    index_of(&as_lf(source)).unwrap_or_else(|e| panic!("{file}: {e}"))
}

/// `text` with CRLF read as LF, copied only when it holds a `\r`.
fn as_lf(text: &str) -> Cow<'_, str> {
    if text.contains('\r') {
        Cow::Owned(text.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

type Slot = Arc<OnceLock<Result<Arc<Indexed>, String>>>;
type Memo = Mutex<HashMap<Arc<str>, Slot>>;

fn index_of(text: &str) -> Result<Arc<Indexed>, String> {
    index_with(text, build_index)
}

/// `text`'s memoized index, `build` run inside its slot's cell so racing callers share one
/// build, a refusal included.
fn index_with(
    text: &str,
    build: impl FnOnce(Arc<str>) -> Result<Indexed, String>,
) -> Result<Arc<Indexed>, String> {
    let (text, slot) = slot_of(text);
    slot.get_or_init(|| build(text).map(Arc::new)).clone()
}

/// `text`'s one memo slot, taken under the lock and filled outside it, so a second caller
/// waits for the first build instead of building again. The code under the lock cannot
/// panic, so taking a poisoned lock as is costs nothing.
fn slot_of(text: &str) -> (Arc<str>, Slot) {
    static MEMO: OnceLock<Memo> = OnceLock::new();
    let mut memo = MEMO
        .get_or_init(Memo::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some((key, slot)) = memo.get_key_value(text) {
        return (key.clone(), slot.clone());
    }
    let key: Arc<str> = Arc::from(text);
    let slot = Slot::default();
    memo.insert(key.clone(), slot.clone());
    (key, slot)
}

fn build_index(text: Arc<str>) -> Result<Indexed, String> {
    let (tokens, class, lits) = tokenize(&text)?;
    let file = syn::parse2::<syn::File>(without_trailing_attributes(tokens))
        .map_err(|error| parse_refusal(&text, &error))?;
    let mut items = FnItems::default();
    items.visit_file(&file);
    let mut fns = items.0;
    for item in &file.items {
        if let syn::Item::Fn(top) = item {
            let fn_at = top.sig.fn_token.span.byte_range().start;
            for entry in fns.iter_mut().filter(|entry| entry.fn_at == fn_at) {
                entry.top_level = true;
            }
        }
    }
    fns.sort_by_key(|entry| entry.fn_at);
    Ok(Indexed {
        starts: line_starts(&text),
        text,
        class,
        lits,
        fns,
    })
}

/// `tokens` without the trailing outer attributes no item follows: a production cut
/// (`source.split("\nmod tests {")`) ends in its test module's `#[cfg(test)]`, and
/// `syn::File` refuses an attribute with no item.
fn without_trailing_attributes(tokens: TokenStream) -> TokenStream {
    let mut trees: Vec<TokenTree> = tokens.into_iter().collect();
    while let [.., TokenTree::Punct(hash), TokenTree::Group(attribute)] = trees.as_slice() {
        if hash.as_char() != '#' || attribute.delimiter() != Delimiter::Bracket {
            break;
        }
        trees.truncate(trees.len() - 2);
    }
    trees.into_iter().collect()
}

/// syn's error by its 1-based line; an end-of-input error carries an empty span at 0, so it
/// is named by the text's last line instead.
fn parse_refusal(text: &str, error: &syn::Error) -> String {
    let span = error.span();
    if span.byte_range() == (0..0) {
        let last = text.trim_end_matches('\n').matches('\n').count() + 1;
        format!("at end of text (line {last}): {error}")
    } else {
        format!("line {}: {error}", span.start().line)
    }
}

#[derive(Default)]
struct FnItems(Vec<FnItem>);

impl FnItems {
    fn push(&mut self, sig: &syn::Signature, block: &syn::Block) {
        let braces = &block.brace_token.span;
        self.0.push(FnItem {
            name: sig.ident.unraw().to_string(),
            fn_at: sig.fn_token.span.byte_range().start,
            open: braces.open().byte_range().start,
            close: braces.close().byte_range().start,
            top_level: false,
        });
    }
}

impl<'ast> Visit<'ast> for FnItems {
    fn visit_item_fn(&mut self, item: &'ast syn::ItemFn) {
        self.push(&item.sig, &item.block);
        syn::visit::visit_item_fn(self, item);
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        self.push(&item.sig, &item.block);
        syn::visit::visit_impl_item_fn(self, item);
    }

    fn visit_trait_item_fn(&mut self, item: &'ast syn::TraitItemFn) {
        if let Some(block) = &item.default {
            self.push(&item.sig, block);
        }
        syn::visit::visit_trait_item_fn(self, item);
    }
}

/// The text of the first fn item named `name` (the one whose `fn` comes first), comment
/// text removed: a line left with only white space is dropped, one that kept code loses
/// its trailing white space, and a comment both of whose neighbours are code becomes one
/// space. A line that starts inside a literal and is led by `//` is
/// dropped too when the literal goes on past it; when the literal closes on it, the bytes
/// before its closing quote turn to spaces, so the text still parses. It runs from the
/// `fn` keyword to just before the body's `}` (before that close's line when only white
/// space leads it). Panics, led by `file`, with `index`'s refusals, when no fn item has
/// that name, and when code follows the close on its line (a second fn there).
pub(crate) fn fn_text(file: &str, source: &str, name: &str) -> String {
    carve(file, source, name).unwrap_or_else(|e| panic!("{e}"))
}

fn carve(file: &str, source: &str, name: &str) -> Result<String, String> {
    let indexed = index_of(&as_lf(source)).map_err(|e| format!("{file}: {e}"))?;
    let item = fn_named(file, &indexed, name)?;
    let lexed = indexed.lexed();
    let text = lexed.text;
    let (start, close) = (item.fn_at, item.close);
    let line_start = text[..close].rfind('\n').map_or(0, |n| n + 1);
    let end = if line_start > start && lexed.code_in(line_start..close).trim().is_empty() {
        line_start - 1
    } else {
        let from = line_start.min(start);
        from + lexed.code_in(from..close).trim_end().len()
    };
    let mut at = start;
    let mut lines = Vec::new();
    for line in text[start..end].lines() {
        let range = at..at + line.len();
        at += line.len() + 1;
        // Marker searches read this text, so a quoted `//`-led line must not supply one: a
        // line inside a literal that goes on is dropped, and one where the literal closes
        // keeps its closing quote and what follows, its quoted bytes blanked.
        let blanked;
        let line = if lexed.class(range.start) == Lex::Literal
            && line.trim_start().starts_with("//")
        {
            let Some(code) = (range.start..=range.end).find(|&k| lexed.class(k) != Lex::Literal)
            else {
                continue;
            };
            let Some(quote) = text[range.start..code.min(range.end)].rfind('"') else {
                continue;
            };
            blanked = " ".repeat(quote) + &line[quote..];
            blanked.as_str()
        } else {
            line
        };
        if range.clone().all(|k| lexed.class(k) != Lex::Comment) {
            lines.push(line.to_string());
            continue;
        }
        // A dropped comment between two tokens that touch it leaves one space, so
        // `return/* c */Err(e)` never reads as `returnErr(e)`; a spaced comment adds none.
        let mut kept = String::with_capacity(line.len());
        let mut dropped = false;
        for (k, c) in line.char_indices() {
            if lexed.class(range.start + k) == Lex::Comment {
                dropped = true;
                continue;
            }
            if dropped
                && !c.is_whitespace()
                && kept.chars().next_back().is_some_and(|p| !p.is_whitespace())
            {
                kept.push(' ');
            }
            dropped = false;
            kept.push(c);
        }
        if !kept.trim().is_empty() {
            lines.push(kept.trim_end().to_string());
        }
    }
    Ok(lines.join("\n"))
}

/// The first fn item named `name`, refused when none has that name or when code follows
/// its close on that line (a second fn there).
fn fn_named<'i>(file: &str, indexed: &'i Indexed, name: &str) -> Result<&'i FnItem, String> {
    let lexed = indexed.lexed();
    let text = lexed.text;
    let Some(item) = indexed.fns.iter().find(|item| item.name == name) else {
        return Err(format!("{file}: no `fn {name}(` with a body in code"));
    };
    let close = item.close;
    let line_end = text[close..].find('\n').map_or(text.len(), |n| close + n);
    if !lexed.code_in(close + 1..line_end).trim().is_empty() {
        let number = text[..close].matches('\n').count() + 1;
        return Err(format!(
            "{file}: `fn {name}(`: code follows its close on line {number}"
        ));
    }
    Ok(item)
}

/// Classes the bytes of every token in `tokens`, groups entered, and marks them covered.
/// Offsets come from `byte_range`: a fallback span counts chars.
fn classify_tokens(
    tokens: TokenStream,
    text: &str,
    class: &mut [Lex],
    covered: &mut [bool],
    lits: &mut Vec<StrLit>,
) {
    for token in tokens {
        let at = match token {
            TokenTree::Group(group) => {
                for at in [
                    group.span_open().byte_range(),
                    group.span_close().byte_range(),
                ] {
                    covered[at].fill(true);
                }
                classify_tokens(group.stream(), text, class, covered, lits);
                continue;
            }
            TokenTree::Literal(literal) => {
                let at = literal.span().byte_range();
                let src = &text[at.clone()];
                let lex = if src.starts_with(|c: char| c.is_ascii_digit()) {
                    Lex::Code
                } else if src.starts_with('/') {
                    Lex::Comment
                } else {
                    Lex::Literal
                };
                class[at.clone()].fill(lex);
                if lex == Lex::Literal {
                    if let syn::Lit::Str(lit) = syn::Lit::new(literal) {
                        lits.push(StrLit {
                            at: at.clone(),
                            value: lit.value(),
                            suffix: lit.suffix().to_string(),
                        });
                    }
                }
                at
            }
            TokenTree::Ident(ident) => ident.span().byte_range(),
            TokenTree::Punct(punct) => punct.span().byte_range(),
        };
        covered[at].fill(true);
    }
}

/// Marks the plain comments: they sit in the complement of the union of the token spans (a
/// doc comment's tokens all share its one span), where a `//` runs to its line's end and a
/// `/*` to its nested close.
fn mark_comments(text: &str, covered: &[bool], class: &mut [Lex]) {
    let bytes = text.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        let end = if covered[at] {
            None
        } else if bytes[at..].starts_with(b"//") {
            Some(text[at..].find('\n').map_or(bytes.len(), |n| at + n))
        } else if bytes[at..].starts_with(b"/*") {
            Some(nested_comment_end(bytes, at))
        } else {
            None
        };
        match end {
            Some(end) => {
                class[at..end].fill(Lex::Comment);
                at = end;
            }
            None => at += 1,
        }
    }
}

/// Past the `*/` matching the `/*` at `open`, counting nested pairs.
fn nested_comment_end(bytes: &[u8], open: usize) -> usize {
    let mut depth = 0usize;
    let mut at = open;
    while at < bytes.len() {
        if bytes[at..].starts_with(b"/*") {
            depth += 1;
            at += 2;
        } else if bytes[at..].starts_with(b"*/") {
            depth -= 1;
            at += 2;
            if depth == 0 {
                break;
            }
        } else {
            at += 1;
        }
    }
    at
}

/// The refusal for a proc-macro2 lex error at byte `at`, read from the bytes there:
/// proc-macro2 takes neither a comment opener's `/` as a punct nor a literal prefix as an
/// identifier, so an unterminated construct errs at its first byte; an open group at the
/// end errs at its opener, a stray or mismatched close at itself.
fn lex_refusal(text: &str, at: usize) -> String {
    let line = text[..at].matches('\n').count() + 1;
    let rest = &text[at..];
    let unprefixed = rest.strip_prefix(['b', 'c']).unwrap_or(rest);
    let construct = if rest.starts_with("/*") {
        "block comment"
    } else if unprefixed.starts_with('"') {
        "string"
    } else if unprefixed
        .strip_prefix('r')
        .is_some_and(|raw| raw.trim_start_matches('#').starts_with('"'))
    {
        "raw string"
    } else if rest.starts_with("b'") {
        "byte literal"
    } else if rest.starts_with('\'') {
        "char literal"
    } else {
        return match rest.chars().next() {
            Some(open @ ('(' | '[' | '{')) => format!("unclosed `{open}` opened on line {line}"),
            Some(close @ (')' | ']' | '}')) => format!("unmatched `{close}` on line {line}"),
            _ => format!("unreadable text on line {line}"),
        };
    };
    format!("unterminated {construct} opened on line {line}")
}

/// The offset of every line start: 0, and each byte after a `\n` short of the end.
fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    starts.extend(
        text.match_indices('\n')
            .map(|(at, _)| at + 1)
            .filter(|&start| start < text.len()),
    );
    starts
}

impl Lexed<'_> {
    /// Every string-literal token (plain or raw, macro input included) in source order;
    /// byte strings, C strings, chars and a doc comment's text are not in it.
    pub(crate) fn str_lits(&self) -> &[StrLit] {
        &self.lits
    }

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
        self.blanked(0..self.text.len(), |lex| lex == Lex::Comment)
    }

    /// `code_view` with every Literal byte but `\n` turned into a space too.
    pub(crate) fn masked_view(&self) -> String {
        self.blanked(0..self.text.len(), |lex| lex != Lex::Code)
    }

    /// `code_view` over `range` alone.
    fn code_in(&self, range: Range<usize>) -> String {
        self.blanked(range, |lex| lex == Lex::Comment)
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

    fn blanked(&self, range: Range<usize>, blank: impl Fn(Lex) -> bool) -> String {
        let bytes = self.text.as_bytes()[range.clone()]
            .iter()
            .zip(&self.class[range])
            .map(|(&byte, &lex)| {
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

/// What a node is: one variant per `syn::Expr` variant, plus `Fn` (a fn item with a body),
/// `Stmt`, `Local` (a `let`, itself a statement), `Arm` and `Tokens` (a macro-input argument
/// read by token shape that parses as no expression). `Block` is every `{ .. }` block.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Array,
    Assign,
    Async,
    Await,
    Binary,
    Block,
    Break,
    Call,
    Cast,
    Closure,
    Const,
    Continue,
    Field,
    ForLoop,
    Group,
    If,
    Index,
    Infer,
    Let,
    Lit,
    Loop,
    Macro,
    Match,
    MethodCall,
    Paren,
    Path,
    Range,
    RawAddr,
    Reference,
    Repeat,
    Return,
    Struct,
    Try,
    TryBlock,
    Tuple,
    Unary,
    Unsafe,
    Verbatim,
    While,
    Yield,
    Fn,
    Stmt,
    Local,
    Arm,
    Tokens,
}

/// Where a node was read: in code, in macro input that parses as comma-separated
/// expressions (tier 1), or in other macro input, by token shape (tier 2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Seen {
    Code,
    MacroExprs,
    MacroTokens,
}

/// How a macro node's input was read; `stringify!` input never is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Input {
    Exprs,
    Tokens,
    Unread,
}

/// `string` marks every string-like literal (`".."`, `b".."`, `c".."`, raw forms included)
/// and `is_str` the `".."` and `r".."` ones, the only spellings a format string takes.
struct LitData {
    string: bool,
    is_str: bool,
    value: Option<String>,
    suffix: String,
}

/// One node. `structured` is false for a node read by token shape outside any parsed
/// argument or block: its structure queries panic. `list` holds a call's or macro's arguments, a
/// tuple's or array's elements, a struct literal's field values or a block's statements.
struct Data {
    kind: Kind,
    at: Range<usize>,
    parent: Option<usize>,
    seen: Seen,
    structured: bool,
    in_macro: Option<Rc<str>>,
    path: String,
    callee: bool,
    lit: Option<Box<LitData>>,
    input: Option<Input>,
    list: Vec<usize>,
    field_names: Vec<String>,
    receiver: Option<usize>,
    lhs: Option<usize>,
    rhs: Option<usize>,
    expr: Option<usize>,
    cond: Option<usize>,
    guard: Option<usize>,
    body: Option<usize>,
    else_body: Option<usize>,
    pat: Option<Range<usize>>,
    semi: bool,
    item: bool,
}

/// A source text read as syn nodes: every expression, statement, match arm and fn item with
/// a body, macro input included (`Seen`), with offsets into `text()`. Built per call and
/// never shared: syn and proc-macro2 values hold spans of the thread that lexed them.
pub(crate) struct Scan {
    label: String,
    text: String,
    /// `text`'s line starts, so a message names a node's line without a scan of the text.
    starts: Vec<usize>,
    file: syn::File,
    nodes: Vec<Data>,
    order: Rc<[usize]>,
    tokens: Vec<Tok>,
    body: Option<usize>,
    /// `tokens(code)` by `code`, so `is()` over many nodes reads each `code` once.
    canonical: RefCell<HashMap<String, String>>,
}

impl Scan {
    /// Items: a whole file, a production cut or a fixture. CRLF reads as LF, and trailing
    /// attributes no item follows are dropped. Panics `{label}: {refusal}`, the refusal
    /// naming a 1-based line (`at end of text` with its last line for text that stops short).
    pub(crate) fn file(label: &str, text: &str) -> Scan {
        Scan::build(label, text.replace("\r\n", "\n"), false)
    }

    /// One fn from its `fn` keyword to just before its closing brace (a `fn_text` output or
    /// a text edit of one); the close is appended as a newline and `}`. Panics as `file`.
    pub(crate) fn body(label: &str, text: &str) -> Scan {
        let mut text = text.replace("\r\n", "\n");
        text.push_str("\n}");
        Scan::build(label, text, true)
    }

    /// `Scan::of_item` over the first fn item named `name` in `source` (CRLF read as LF),
    /// labeled `{file}: {name}`. Panics `{file}: ..` with `index`'s refusals, when no fn item
    /// has that name, and when code follows its close on that line.
    pub(crate) fn of_fn(file: &str, source: &str, name: &str) -> Scan {
        let indexed = index(file, source);
        let item = fn_named(file, &indexed, name).unwrap_or_else(|e| panic!("{e}"));
        Scan::of_item(&format!("{file}: {name}"), &indexed, item)
    }

    /// The raw text of `item`, an entry of `indexed`, from its `fn` keyword through its
    /// body's `}` with comments kept, read as one fn (`stmts()` answers). Panics as `file`,
    /// a refusal's line counted from the `fn` line.
    pub(crate) fn of_item(label: &str, indexed: &Indexed, item: &FnItem) -> Scan {
        Scan::build(
            label,
            indexed.text[item.fn_at..=item.close].to_string(),
            true,
        )
    }

    fn build(label: &str, text: String, body: bool) -> Scan {
        let stream = TokenStream::from_str(&text).unwrap_or_else(|error| {
            refuse(label, lex_refusal(&text, error.span().byte_range().start))
        });
        let file = syn::parse2::<syn::File>(without_trailing_attributes(stream.clone()))
            .unwrap_or_else(|error| refuse(label, parse_refusal(&text, &error)));
        let mut tokens = Vec::new();
        flatten(stream, &text, &mut tokens);
        let mut walk = Walk {
            label,
            text: &text,
            tokens: &tokens,
            nodes: Vec::new(),
            seen: Seen::Code,
            structured: true,
            in_macro: None,
        };
        let fns: Vec<Option<usize>> = file
            .items
            .iter()
            .map(|item| walk.item(item, None))
            .collect();
        let body = body.then(|| match fns.as_slice() {
            [Some(fn_node)] => walk.nodes[*fn_node]
                .body
                .expect("a fn node holds its block"),
            _ => refuse(label, format!("line 1: not one fn but {} items", fns.len())),
        });
        let nodes = walk.nodes;
        let mut order: Vec<usize> = (0..nodes.len()).collect();
        order.sort_by_key(|&id| (nodes[id].at.start, Reverse(nodes[id].at.end), id));
        Scan {
            label: label.to_string(),
            starts: line_starts(&text),
            text,
            file,
            nodes,
            order: order.into(),
            tokens,
            body,
            canonical: RefCell::default(),
        }
    }

    /// The label every panic leads with.
    pub(crate) fn label(&self) -> &str {
        &self.label
    }

    /// The text every offset indexes: the LF-normalized input, plus the appended close for
    /// `Scan::body`.
    pub(crate) fn text(&self) -> &str {
        &self.text
    }

    /// syn's tree, for a one-off shape; for `Scan::body` a file holding the one fn.
    pub(crate) fn ast(&self) -> &syn::File {
        &self.file
    }

    /// The byte range in `text()` of a piece of `ast()`.
    pub(crate) fn range_of(&self, piece: &impl Spanned) -> Range<usize> {
        span_of(piece)
    }

    /// Every node, in source order (an enclosing node before the nodes it starts with).
    pub(crate) fn nodes(&self) -> Nodes<'_> {
        Nodes {
            scan: self,
            ids: self.order.clone(),
            what: "node".into(),
        }
    }

    /// Path calls `f(..)`, tuple-struct constructors included, by the name rule.
    pub(crate) fn calls(&self, name: &str) -> Nodes<'_> {
        self.select(Kind::Call, name, format!("call of `{name}`"))
    }

    /// Method calls `.name(..)`.
    pub(crate) fn methods(&self, name: &str) -> Nodes<'_> {
        self.select(Kind::MethodCall, name, format!("method call `.{name}(..)`"))
    }

    /// Calls and method calls whose `name()` ends with `name` as raw text, so `f(..)`,
    /// `a::f(..)`, `xf(..)` and `.f(..)` all count for `f`, and `""` selects every call and
    /// method call. Macros and paths never match.
    pub(crate) fn reach(&self, name: &str) -> Nodes<'_> {
        let what = format!("call or method call whose name ends in `{name}`");
        self.nodes().keep(what, |node| {
            matches!(node.kind(), Kind::Call | Kind::MethodCall) && node.name().ends_with(name)
        })
    }

    /// Macro invocations `name!(..)`.
    pub(crate) fn macros(&self, name: &str) -> Nodes<'_> {
        self.select(Kind::Macro, name, format!("macro `{name}!`"))
    }

    /// Every mention of a path as an expression, a call's callee included (`is_callee`).
    pub(crate) fn paths(&self, name: &str) -> Nodes<'_> {
        self.select(Kind::Path, name, format!("path `{name}`"))
    }

    /// Every string-like literal: `".."`, `b".."` and `c".."`, raw and suffixed forms
    /// included, in expressions, patterns and the expression parts of types (an array length,
    /// a const generic argument); never a doc comment's text. `value()` reads byte and C strings as lossy
    /// UTF-8, a C string without its NUL.
    pub(crate) fn lits(&self) -> Nodes<'_> {
        self.nodes().keep("string literal".into(), |node| {
            node.data().lit.as_ref().is_some_and(|lit| lit.string)
        })
    }

    /// A one-fn scan only (`body`, `of_fn`, `of_item`): the fn body's own statements, in order.
    #[track_caller]
    pub(crate) fn stmts(&self) -> Nodes<'_> {
        let Some(body) = self.body else {
            panic!("{}: stmts() reads a Scan::body", self.label)
        };
        self.node(body).stmts()
    }

    /// Whether every selection is non-empty and their first nodes' starts strictly increase.
    /// Panics on a selection of another scan, checked for every selection before any answer.
    #[track_caller]
    pub(crate) fn ordered(&self, selections: &[&Nodes]) -> bool {
        for selection in selections {
            same_scan(self, selection.scan, "ordered");
        }
        let mut last = None;
        for selection in selections {
            let Some(first) = selection.first() else {
                return false;
            };
            let start = first.at().start;
            if last.is_some_and(|last| start <= last) {
                return false;
            }
            last = Some(start);
        }
        true
    }

    /// Every maximal identifier path in code (identifiers joined by `::`, a raw prefix
    /// removed, generic arguments not part of it, a use tree's trailing `::` before its `*`
    /// or `{..}` part of it) whose spelling contains `text`, and every
    /// format capture whose name does, in source order: expressions, patterns, types,
    /// attributes and both macro tiers alike, never a literal's or a comment's text.
    pub(crate) fn idents(&self, text: &str) -> Vec<Range<usize>> {
        let toks = &self.tokens;
        let spelled = |k: usize| toks.get(k).map(|token| &self.text[token.at.clone()]);
        let ident = |k: usize| toks.get(k).is_some_and(|token| token.shape == Shape::Ident);
        let unraw = |k: usize| {
            let token = spelled(k).unwrap_or_default();
            token.strip_prefix("r#").unwrap_or(token)
        };
        let colons = |k: usize| {
            spelled(k) == Some(":") && toks[k].shape == Shape::Joint && spelled(k + 1) == Some(":")
        };
        let mut taken = vec![false; toks.len()];
        let mut found = Vec::new();
        for (start, token) in toks.iter().enumerate() {
            if token.shape != Shape::Ident || taken[start] {
                continue;
            }
            let mut path = unraw(start).to_string();
            let mut end = token.at.end;
            let mut next = start + 1;
            while colons(next) {
                let mut segment = next + 2;
                if spelled(segment) == Some("<") {
                    segment = past_angles(&self.text, toks, segment);
                    if !colons(segment) {
                        break;
                    }
                    segment += 2;
                }
                if !ident(segment) {
                    // A use tree's glob or group keeps the path's `::`, as `use X::*` spells
                    // `X::` and its text search counts it.
                    if matches!(spelled(segment), Some("*" | "{")) {
                        path.push_str("::");
                        end = toks[next + 1].at.end;
                    }
                    break;
                }
                taken[segment] = true;
                path.push_str("::");
                path.push_str(unraw(segment));
                end = toks[segment].at.end;
                next = segment + 1;
            }
            if path.contains(text) {
                found.push(token.at.start..end);
            }
        }
        let paths = self.nodes().kind(Kind::Path);
        found.extend(
            paths
                .iter()
                .filter(|path| path.is_capture() && path.path().contains(text))
                .map(|path| path.at()),
        );
        found.sort_by_key(|at| at.start);
        found
    }

    fn node(&self, id: usize) -> Node<'_> {
        Node { scan: self, id }
    }

    fn select(&self, kind: Kind, name: &str, what: String) -> Nodes<'_> {
        self.nodes()
            .keep(what, |node| node.kind() == kind && node.is_named(name))
    }

    /// The canonical token text of the tokens overlapping `at`, each cut to `at`: a range
    /// ending inside a token (a tuple field split out of the float `1.2`) reads that part.
    fn token_text(&self, at: Range<usize>) -> String {
        let from = self
            .tokens
            .partition_point(|token| token.at.end <= at.start);
        let inside: Vec<Tok> = self.tokens[from..]
            .iter()
            .take_while(|token| token.at.start < at.end)
            .map(|token| Tok {
                at: token.at.start.max(at.start)..token.at.end.min(at.end),
                shape: token.shape,
            })
            .collect();
        canonical(&self.text, &inside)
    }

    /// Whether `text` is `tokens(code)`, each `code` read once per scan. Panics
    /// `{label}: is({code:?}): {refusal}` when `code` does not lex.
    #[track_caller]
    fn reads_as(&self, text: &str, code: &str) -> bool {
        if let Some(read) = self.canonical.borrow().get(code) {
            return read == text;
        }
        let read = match try_tokens(code) {
            Ok(read) => read,
            Err(e) => panic!("{}: is({code:?}): {e}", self.label),
        };
        let same = read == text;
        self.canonical.borrow_mut().insert(code.to_string(), read);
        same
    }
}

/// The canonical token text that `Node::text` and `Node::is` compare: every token, groups
/// entered and doc comments skipped, joined by one space, a literal in its source spelling,
/// and a run of joint punctuation that spells one of Rust's multi-char operators (`&&`,
/// `::`, `..=`) one token.
pub(crate) fn tokens(code: &str) -> String {
    try_tokens(code)
        .unwrap_or_else(|refusal| panic!("tokens({:?}): {refusal}", code.replace("\r\n", "\n")))
}

/// `tokens(code)`, or the lex refusal when `code` does not lex.
fn try_tokens(code: &str) -> Result<String, String> {
    let code = code.replace("\r\n", "\n");
    let stream = TokenStream::from_str(&code)
        .map_err(|error| lex_refusal(&code, error.span().byte_range().start))?;
    let mut flat = Vec::new();
    flatten(stream, &code, &mut flat);
    Ok(canonical(&code, &flat))
}

/// One token of a flattened stream; a group's delimiters are tokens of their own.
struct Tok {
    at: Range<usize>,
    shape: Shape,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Shape {
    Ident,
    /// Punctuation with more punctuation right after it.
    Joint,
    Alone,
    Lit,
    Delim,
}

/// Rust's multi-char operators, each one token in canonical text.
const OPERATORS: &[&str] = &[
    "::", "->", "=>", "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "+=", "-=", "*=", "/=", "%=",
    "^=", "&=", "|=", "<<=", ">>=", "..", "...", "..=", "<-",
];

/// `toks` joined by one space, each run of joint punctuation read as its longest operator.
fn canonical(text: &str, toks: &[Tok]) -> String {
    let mut out = String::new();
    let mut k = 0;
    while k < toks.len() {
        let mut end = k + 1;
        if toks[k].shape == Shape::Joint {
            let mut spelled = text[toks[k].at.clone()].to_string();
            let mut j = k;
            while j < k + 2
                && toks[j].shape == Shape::Joint
                && toks
                    .get(j + 1)
                    .is_some_and(|next| matches!(next.shape, Shape::Joint | Shape::Alone))
            {
                j += 1;
                spelled.push_str(&text[toks[j].at.clone()]);
                if OPERATORS.contains(&spelled.as_str()) {
                    end = j + 1;
                }
            }
        }
        if !out.is_empty() {
            out.push(' ');
        }
        for token in &toks[k..end] {
            out.push_str(&text[token.at.clone()]);
        }
        k = end;
    }
    out
}

fn refuse(label: &str, refusal: String) -> ! {
    panic!("{label}: {refusal}")
}

/// Refuses `query` mixing two scans: their offsets index different texts, so a compare
/// across them answers by coincidence.
#[track_caller]
fn same_scan(scan: &Scan, other: &Scan, query: &str) {
    if !std::ptr::eq(scan, other) {
        panic!(
            "{}: `{query}()` was handed a node or selection of another scan, `{}`",
            scan.label, other.label
        );
    }
}

fn span_of(piece: &impl Spanned) -> Range<usize> {
    piece.span().byte_range()
}

/// The tokens of `stream` in order, a group's delimiters as tokens of their own. A doc
/// comment yields none: all of its tokens share the comment's span.
fn flatten(stream: TokenStream, text: &str, out: &mut Vec<Tok>) {
    for tree in stream {
        let at = tree.span().byte_range();
        if is_doc(text, &at) {
            continue;
        }
        let shape = match &tree {
            TokenTree::Group(group) => {
                let delimited = group.delimiter() != Delimiter::None;
                if delimited {
                    let at = group.span_open().byte_range();
                    out.push(Tok {
                        at,
                        shape: Shape::Delim,
                    });
                }
                flatten(group.stream(), text, out);
                if delimited {
                    let at = group.span_close().byte_range();
                    out.push(Tok {
                        at,
                        shape: Shape::Delim,
                    });
                }
                continue;
            }
            TokenTree::Ident(_) => Shape::Ident,
            TokenTree::Punct(punct) if punct.spacing() == Spacing::Joint => Shape::Joint,
            TokenTree::Punct(_) => Shape::Alone,
            TokenTree::Literal(_) => Shape::Lit,
        };
        out.push(Tok { at, shape });
    }
}

fn is_doc(text: &str, at: &Range<usize>) -> bool {
    let spelled = &text[at.clone()];
    spelled.starts_with("//") || spelled.starts_with("/*")
}

/// The index of the token closing the group whose opening delimiter is token `open`.
fn group_close(text: &str, toks: &[Tok], open: usize) -> usize {
    let mut depth = 0usize;
    for (k, token) in toks.iter().enumerate().skip(open) {
        if token.shape != Shape::Delim {
            continue;
        }
        if matches!(&text[token.at.clone()], "(" | "[" | "{") {
            depth += 1;
        } else {
            depth -= 1;
            if depth == 0 {
                return k;
            }
        }
    }
    toks.len()
}

/// Past the `<..>` whose `<` is token `open`; the `>` of a `->` closes nothing, and a
/// delimited group inside (a const argument's `{ 1 << 2 }`) is skipped whole.
fn past_angles(text: &str, toks: &[Tok], open: usize) -> usize {
    let mut depth = 0usize;
    let mut k = open;
    while k < toks.len() {
        let token = &toks[k];
        match &text[token.at.clone()] {
            "(" | "[" | "{" if token.shape == Shape::Delim => k = group_close(text, toks, k),
            "<" => depth += 1,
            ">" if !(toks[k - 1].shape == Shape::Joint && &text[toks[k - 1].at.clone()] == "-") => {
                depth -= 1;
                if depth == 0 {
                    return k + 1;
                }
            }
            _ => {}
        }
        k += 1;
    }
    toks.len()
}

/// The name rule: `path` is `name` or ends in `::` + `name`, aligned on whole segments.
/// `name` is read as paths are spelled: `r#` removed per segment, a leading `::` removed.
fn is_named(path: &str, name: &str) -> bool {
    let name = query_name(name);
    path == name.as_ref()
        || path
            .strip_suffix(name.as_ref())
            .is_some_and(|head| head.ends_with("::"))
}

fn query_name(name: &str) -> Cow<'_, str> {
    let name = name.strip_prefix("::").unwrap_or(name);
    if !name.contains("r#") {
        return Cow::Borrowed(name);
    }
    let segments: Vec<&str> = name
        .split("::")
        .map(|segment| segment.strip_prefix("r#").unwrap_or(segment))
        .collect();
    Cow::Owned(segments.join("::"))
}

/// The format-family macros and the argument holding each one's format string, whose inline
/// captures are uses; a literal elsewhere (an `assert_eq!` comparand) is no format string.
const FORMAT_MACROS: &[(&str, usize)] = &[
    ("format", 0),
    ("format_args", 0),
    ("print", 0),
    ("println", 0),
    ("eprint", 0),
    ("eprintln", 0),
    ("panic", 0),
    ("unreachable", 0),
    ("todo", 0),
    ("unimplemented", 0),
    ("write", 1),
    ("writeln", 1),
    ("assert", 1),
    ("debug_assert", 1),
    ("assert_eq", 2),
    ("assert_ne", 2),
    ("debug_assert_eq", 2),
    ("debug_assert_ne", 2),
];

/// A tier-2 brace group that parses as a block, by `macro_exprs`' rule.
fn block_of(group: &Group) -> Option<syn::Block> {
    let block = syn::parse2::<syn::Block>(TokenTree::Group(group.clone()).into()).ok()?;
    let mut holes = Holes(false);
    holes.visit_block(&block);
    (!holes.0).then_some(block)
}

fn path_text(path: &syn::Path) -> String {
    let segments: Vec<String> = path
        .segments
        .iter()
        .map(|segment| segment.ident.unraw().to_string())
        .collect();
    segments.join("::")
}

fn member_text(member: &syn::Member) -> String {
    match member {
        syn::Member::Named(ident) => ident.unraw().to_string(),
        syn::Member::Unnamed(index) => index.index.to_string(),
    }
}

fn kind_of(expr: &syn::Expr) -> Kind {
    use syn::Expr as E;
    match expr {
        E::Array(_) => Kind::Array,
        E::Assign(_) => Kind::Assign,
        E::Async(_) => Kind::Async,
        E::Await(_) => Kind::Await,
        E::Binary(_) => Kind::Binary,
        E::Block(_) => Kind::Block,
        E::Break(_) => Kind::Break,
        E::Call(_) => Kind::Call,
        E::Cast(_) => Kind::Cast,
        E::Closure(_) => Kind::Closure,
        E::Const(_) => Kind::Const,
        E::Continue(_) => Kind::Continue,
        E::Field(_) => Kind::Field,
        E::ForLoop(_) => Kind::ForLoop,
        E::Group(_) => Kind::Group,
        E::If(_) => Kind::If,
        E::Index(_) => Kind::Index,
        E::Infer(_) => Kind::Infer,
        E::Let(_) => Kind::Let,
        E::Lit(_) => Kind::Lit,
        E::Loop(_) => Kind::Loop,
        E::Macro(_) => Kind::Macro,
        E::Match(_) => Kind::Match,
        E::MethodCall(_) => Kind::MethodCall,
        E::Paren(_) => Kind::Paren,
        E::Path(_) => Kind::Path,
        E::Range(_) => Kind::Range,
        E::RawAddr(_) => Kind::RawAddr,
        E::Reference(_) => Kind::Reference,
        E::Repeat(_) => Kind::Repeat,
        E::Return(_) => Kind::Return,
        E::Struct(_) => Kind::Struct,
        E::Try(_) => Kind::Try,
        E::TryBlock(_) => Kind::TryBlock,
        E::Tuple(_) => Kind::Tuple,
        E::Unary(_) => Kind::Unary,
        E::Unsafe(_) => Kind::Unsafe,
        E::While(_) => Kind::While,
        E::Yield(_) => Kind::Yield,
        _ => Kind::Verbatim,
    }
}

/// Words a token-shape path never takes as a segment; `self`, `Self`, `super` and `crate`
/// are path segments and stay out.
const KEYWORDS: &[&str] = &[
    "abstract", "as", "async", "await", "become", "box", "break", "const", "continue", "do", "dyn",
    "else", "enum", "extern", "false", "final", "fn", "for", "if", "impl", "in", "let", "loop",
    "macro", "match", "mod", "move", "mut", "override", "priv", "pub", "ref", "return", "static",
    "struct", "trait", "true", "try", "type", "typeof", "unsafe", "unsized", "use", "virtual",
    "where", "while", "yield", "_",
];

fn is_keyword(ident: &proc_macro2::Ident) -> bool {
    KEYWORDS.contains(&ident.to_string().as_str())
}

fn is_punct(tree: Option<&TokenTree>, c: char) -> bool {
    matches!(tree, Some(TokenTree::Punct(punct)) if punct.as_char() == c)
}

/// Past a `::<..>` at `at` (generic arguments are not part of a path), else `at`.
fn past_turbofish(trees: &[TokenTree], at: usize) -> usize {
    if !(is_punct(trees.get(at), ':')
        && is_punct(trees.get(at + 1), ':')
        && is_punct(trees.get(at + 2), '<'))
    {
        return at;
    }
    // An unclosed `::<` runs to the end, where `turbofish_parts`' parse refuses it.
    past_tree_angles(trees, at + 2).unwrap_or(trees.len())
}

/// Past the `<..>` whose `<` is at `at`, or None when it never closes; a `>` of `->`
/// closes nothing.
fn past_tree_angles(trees: &[TokenTree], at: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (k, tree) in trees.iter().enumerate().skip(at) {
        match tree {
            TokenTree::Punct(punct) if punct.as_char() == '<' => depth += 1,
            TokenTree::Punct(punct)
                if punct.as_char() == '>' && !is_punct(trees.get(k - 1), '-') =>
            {
                depth -= 1;
                if depth == 0 {
                    return Some(k + 1);
                }
            }
            _ => {}
        }
    }
    None
}

/// Macro input that parses as comma-separated expressions, none of them `_` or syn's
/// verbatim fallback: a pattern such as `Some(_)` parses as a call holding `_`.
fn macro_exprs(input: TokenStream) -> Option<Vec<syn::Expr>> {
    let exprs = Punctuated::<syn::Expr, syn::Token![,]>::parse_terminated
        .parse2(input)
        .ok()?;
    let mut holes = Holes(false);
    for expr in &exprs {
        holes.visit_expr(expr);
    }
    (!holes.0).then(|| exprs.into_iter().collect())
}

/// Token-shape input that parses as one expression by `macro_exprs`' rule.
fn one_expr(input: TokenStream) -> Option<syn::Expr> {
    let expr = syn::parse2::<syn::Expr>(input).ok()?;
    let mut holes = Holes(false);
    holes.visit_expr(&expr);
    (!holes.0).then_some(expr)
}

struct Holes(bool);

impl<'ast> Visit<'ast> for Holes {
    fn visit_expr(&mut self, expr: &'ast syn::Expr) {
        if matches!(expr, syn::Expr::Infer(_) | syn::Expr::Verbatim(_)) {
            self.0 = true;
        } else {
            syn::visit::visit_expr(self, expr);
        }
    }
}

/// The nodes of a pattern, a type or another part the walk reads no expression of: its
/// literals and its macros, whose input is read as any macro's. A type holds them in its
/// expression parts (an array length, a const generic argument); attributes and guards
/// hold none.
#[derive(Default)]
struct PatParts {
    lits: Vec<syn::Lit>,
    macros: Vec<syn::Macro>,
}

impl<'ast> Visit<'ast> for PatParts {
    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        self.macros.push(mac.clone());
    }

    fn visit_lit(&mut self, lit: &'ast syn::Lit) {
        self.lits.push(lit.clone());
    }

    fn visit_attribute(&mut self, _: &'ast syn::Attribute) {}

    fn visit_pat_guard(&mut self, guard: &'ast syn::PatGuard) {
        self.visit_pat(&guard.pat);
    }
}

/// A `".."` or `r".."` literal's cooked value, with the source range of the character or
/// escape each value byte came from (`starts[k]..ends[k]` for byte `k`).
struct Cooked {
    value: String,
    starts: Vec<usize>,
    ends: Vec<usize>,
}

impl Cooked {
    /// Cooks `src`, a literal spelled at `base`, by Rust's string escapes: a `\`-newline
    /// skips the newline and the ASCII white space after it and yields nothing.
    fn of(src: &str, base: usize) -> Cooked {
        let raw = src.starts_with('r');
        let open = src.find('"').map_or(0, |n| n + 1);
        let close = src.rfind('"').map_or(src.len(), |n| n.max(open));
        let body = &src[open..close];
        let base = base + open;
        let mut cooked = Cooked {
            value: String::new(),
            starts: Vec::new(),
            ends: Vec::new(),
        };
        let mut k = 0;
        while let Some(c) = body[k..].chars().next() {
            let start = k;
            k += c.len_utf8();
            let c = if c != '\\' || raw {
                c
            } else {
                let escape = body[k..].chars().next().unwrap_or('\\');
                k += escape.len_utf8();
                match escape {
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    '0' => '\0',
                    'x' => {
                        let hex = body.get(k..k + 2).unwrap_or_default();
                        k += hex.len();
                        u8::from_str_radix(hex, 16).map_or(char::REPLACEMENT_CHARACTER, char::from)
                    }
                    'u' => {
                        let close = body[k..].find('}').map_or(body.len(), |n| k + n + 1);
                        let digits: String = body[k..close]
                            .chars()
                            .filter(char::is_ascii_hexdigit)
                            .collect();
                        k = close;
                        u32::from_str_radix(&digits, 16)
                            .ok()
                            .and_then(char::from_u32)
                            .unwrap_or(char::REPLACEMENT_CHARACTER)
                    }
                    '\n' => {
                        let rest = &body[k..];
                        k += rest.len() - rest.trim_start_matches([' ', '\t', '\n', '\r']).len();
                        continue;
                    }
                    other => other,
                }
            };
            cooked.value.push(c);
            for _ in 0..c.len_utf8() {
                cooked.starts.push(base + start);
                cooked.ends.push(base + k);
            }
        }
        cooked
    }
}

/// Whether `c` starts (`first`) or continues a format argument name by Rust's identifier
/// rules: `_` or XID_Start, then XID_Continue. A non-ASCII char is put to syn's identifier
/// parser, the one reader of those tables the crate has.
fn name_char(c: char, first: bool) -> bool {
    if c.is_ascii() {
        return c == '_' || c.is_ascii_alphabetic() || (!first && c.is_ascii_digit());
    }
    let probe = if first {
        c.to_string()
    } else {
        format!("_{c}")
    };
    syn::parse_str::<syn::Ident>(&probe).is_ok()
}

/// The names a format macro's explicit named arguments (`x = 0`) bind: a capture of one of
/// them reads that argument, never a variable. `get_ident` takes no path with a leading
/// colon, which syn gives a qualified `<T>::x`, so that is a positional argument.
fn named_args(args: &[syn::Expr]) -> Vec<String> {
    args.iter()
        .filter_map(|arg| match arg {
            syn::Expr::Assign(assign) => match &*assign.left {
                syn::Expr::Path(left) => left.path.get_ident().map(|name| name.unraw().to_string()),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

/// The byte ranges in `value`, a cooked format string, of the names it captures by the
/// std::fmt grammar: an identifier argument (`{name}`, `{name:spec}`) and a width or
/// precision `name$`. Never an index, `{}`, `{{`, `}}` or `{:0$}` (the positional width 0);
/// white space after the argument, before the `:` or the closing brace, is allowed. A field's
/// names count once its `}` closes it; `Err` holds the first field that does not parse
/// (`{r#x}`, an unclosed `{x`, a lone `_` as the argument, width or precision name) or a lone
/// `}`, each one rustc rejects.
fn format_captures(value: &str) -> Result<Vec<Range<usize>>, Range<usize>> {
    let at = |k: usize| value[k..].chars().next();
    let digits = |k: usize| {
        k + value[k..].len()
            - value[k..]
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .len()
    };
    let word = |k: usize| {
        if !at(k).is_some_and(|c| name_char(c, true)) {
            return k..k;
        }
        k..value[k..]
            .find(|c: char| !name_char(c, false))
            .map_or(value.len(), |n| k + n)
    };
    // A count: an integer, an integer `$`, or a name `$`; a name without `$` is no count, and
    // `_$` is none (`None`): rustc refuses `_` as a name.
    let count = |k: usize, found: &mut Vec<Range<usize>>| {
        let past = digits(k);
        if past > k {
            return Some(past + usize::from(at(past) == Some('$')));
        }
        let name = word(k);
        if !name.is_empty() && at(name.end) == Some('$') {
            if &value[name.clone()] == "_" {
                return None;
            }
            found.push(name.clone());
            return Some(name.end + 1);
        }
        Some(k)
    };
    let field_at = |open: usize| {
        open..value[open..]
            .find('}')
            .map_or(value.len(), |n| open + n + 1)
    };
    let space = |mut k: usize| {
        while let Some(c) = at(k).filter(|c| c.is_whitespace()) {
            k += c.len_utf8();
        }
        k
    };
    let mut found = Vec::new();
    let mut k = 0;
    while let Some(c) = at(k) {
        k += c.len_utf8();
        if c == '}' {
            // A `}` outside a field is an escape only when doubled; rustc rejects a lone one.
            if at(k) != Some('}') {
                return Err(k - 1..k);
            }
            k += 1;
            continue;
        }
        if c != '{' {
            continue;
        }
        if at(k) == Some('{') {
            k += 1;
            continue;
        }
        let open = k - 1;
        let mut field = Vec::new();
        let name = word(k);
        if &value[name.clone()] == "_" {
            return Err(field_at(open));
        }
        if !name.is_empty() {
            field.push(name.clone());
        }
        k = space(if name.is_empty() { digits(k) } else { name.end });
        if at(k) == Some(':') {
            k += 1;
            let mut ahead = value[k..].chars();
            match (ahead.next(), ahead.next()) {
                (Some(fill), Some('<' | '^' | '>')) => k += fill.len_utf8() + 1,
                (Some('<' | '^' | '>'), _) => k += 1,
                _ => {}
            }
            if matches!(at(k), Some('+' | '-')) {
                k += 1;
            }
            if at(k) == Some('#') {
                k += 1;
            }
            let mut width = true;
            if at(k) == Some('0') {
                k += 1;
                if at(k) == Some('$') {
                    k += 1;
                    width = false;
                }
            }
            if width {
                k = count(k, &mut field).ok_or_else(|| field_at(open))?;
            }
            if at(k) == Some('.') {
                k += 1;
                k = if at(k) == Some('*') {
                    k + 1
                } else {
                    count(k, &mut field).ok_or_else(|| field_at(open))?
                };
            }
            k = match at(k) {
                Some('x' | 'X') if value[k + 1..].starts_with('?') => k + 2,
                Some('?') => k + 1,
                _ => word(k).end,
            };
        }
        k = space(k);
        if at(k) != Some('}') {
            return Err(field_at(open));
        }
        k += 1;
        found.append(&mut field);
    }
    Ok(found)
}

/// The node builder: one walk over syn's tree, macro input read by its tier.
struct Walk<'t> {
    label: &'t str,
    text: &'t str,
    tokens: &'t [Tok],
    nodes: Vec<Data>,
    seen: Seen,
    structured: bool,
    in_macro: Option<Rc<str>>,
}

impl Walk<'_> {
    /// A node over `at`, its start moved past its outer attributes. Panics on a range that
    /// is empty or reversed: a call-site span reads as `0..0` and would place the node at
    /// the start of the text.
    fn add(&mut self, kind: Kind, at: Range<usize>, parent: Option<usize>) -> usize {
        let at = self.past_attributes(at.start)..at.end;
        if at.start >= at.end {
            refuse(
                self.label,
                format!("a {kind:?} node over bytes {at:?}, no source range"),
            );
        }
        self.nodes.push(Data {
            kind,
            at,
            parent,
            seen: self.seen,
            structured: self.structured,
            in_macro: self.in_macro.clone(),
            path: String::new(),
            callee: false,
            lit: None,
            input: None,
            list: Vec::new(),
            field_names: Vec::new(),
            receiver: None,
            lhs: None,
            rhs: None,
            expr: None,
            cond: None,
            guard: None,
            body: None,
            else_body: None,
            pat: None,
            semi: false,
            item: false,
        });
        self.nodes.len() - 1
    }

    /// `start` moved past the outer attributes (`#[..]`, doc comments) that open there; a
    /// start inside a token (a format capture) stays.
    fn past_attributes(&self, start: usize) -> usize {
        let toks = self.tokens;
        let mut k = toks.partition_point(|token| token.at.start < start);
        if k > 0 && toks[k - 1].at.end > start {
            return start;
        }
        let spelled = |k: usize| toks.get(k).map(|token| &self.text[token.at.clone()]);
        while spelled(k) == Some("#") && spelled(k + 1) == Some("[") {
            k = group_close(self.text, toks, k + 1) + 1;
        }
        toks.get(k).map_or(start, |token| token.at.start)
    }

    /// The nodes of an item; the Fn node when it is a fn.
    fn item(&mut self, item: &syn::Item, parent: Option<usize>) -> Option<usize> {
        match item {
            syn::Item::Fn(item) => return Some(self.fn_item(&item.sig, &item.block, parent)),
            syn::Item::Impl(item) => {
                self.parts(parent, |found| {
                    found.visit_generics(&item.generics);
                    if let Some((path, _)) = &item.trait_ {
                        found.visit_path(path);
                    }
                    found.visit_type(&item.self_ty);
                });
                for member in &item.items {
                    match member {
                        syn::ImplItem::Fn(member) => {
                            self.fn_item(&member.sig, &member.block, parent);
                        }
                        syn::ImplItem::Const(member) => {
                            self.parts(parent, |found| found.visit_type(&member.ty));
                            self.expr(&member.expr, parent);
                        }
                        syn::ImplItem::Macro(member) => {
                            self.mac(&member.mac, parent);
                        }
                        member => self.parts(parent, |found| found.visit_impl_item(member)),
                    }
                }
            }
            syn::Item::Trait(item) => {
                self.parts(parent, |found| {
                    found.visit_generics(&item.generics);
                    for bound in &item.supertraits {
                        found.visit_type_param_bound(bound);
                    }
                });
                for member in &item.items {
                    match member {
                        syn::TraitItem::Fn(member) => match &member.default {
                            Some(block) => {
                                self.fn_item(&member.sig, block, parent);
                            }
                            None => self.parts(parent, |found| found.visit_signature(&member.sig)),
                        },
                        syn::TraitItem::Const(member) => {
                            self.parts(parent, |found| found.visit_type(&member.ty));
                            if let Some((_, expr)) = &member.default {
                                self.expr(expr, parent);
                            }
                        }
                        syn::TraitItem::Macro(member) => {
                            self.mac(&member.mac, parent);
                        }
                        member => self.parts(parent, |found| found.visit_trait_item(member)),
                    }
                }
            }
            syn::Item::Mod(item) => {
                for inner in item.content.iter().flat_map(|(_, items)| items) {
                    self.item(inner, parent);
                }
            }
            syn::Item::Const(item) => {
                self.parts(parent, |found| found.visit_type(&item.ty));
                self.expr(&item.expr, parent);
            }
            syn::Item::Static(item) => {
                self.parts(parent, |found| found.visit_type(&item.ty));
                self.expr(&item.expr, parent);
            }
            syn::Item::Enum(item) => {
                self.parts(parent, |found| found.visit_generics(&item.generics));
                for variant in &item.variants {
                    self.parts(parent, |found| found.visit_fields(&variant.fields));
                    if let Some((_, expr)) = &variant.discriminant {
                        self.expr(expr, parent);
                    }
                }
            }
            syn::Item::Macro(item) => {
                self.mac(&item.mac, parent);
            }
            item => self.parts(parent, |found| found.visit_item(item)),
        }
        None
    }

    /// A Fn node from its `fn` keyword to its body's close; its signature's `PatParts`
    /// (parameter patterns, the expression parts of its types) sit under it, as a closure's
    /// do.
    fn fn_item(
        &mut self,
        sig: &syn::Signature,
        block: &syn::Block,
        parent: Option<usize>,
    ) -> usize {
        let start = sig.fn_token.span.byte_range().start;
        let end = block.brace_token.span.close().byte_range().end;
        let id = self.add(Kind::Fn, start..end, parent);
        self.nodes[id].path = sig.ident.unraw().to_string();
        self.parts(Some(id), |found| found.visit_signature(sig));
        self.nodes[id].body = Some(self.block(block, Some(id)));
        id
    }

    fn block(&mut self, block: &syn::Block, parent: Option<usize>) -> usize {
        let braces = &block.brace_token.span;
        let at = braces.open().byte_range().start..braces.close().byte_range().end;
        self.block_at(block, at, parent)
    }

    fn block_at(&mut self, block: &syn::Block, at: Range<usize>, parent: Option<usize>) -> usize {
        let id = self.add(Kind::Block, at, parent);
        self.nodes[id].list = block.stmts.iter().map(|stmt| self.stmt(stmt, id)).collect();
        id
    }

    fn stmt(&mut self, stmt: &syn::Stmt, block: usize) -> usize {
        match stmt {
            syn::Stmt::Local(local) => {
                let id = self.add(Kind::Local, span_of(local), Some(block));
                let pat = match &local.pat {
                    syn::Pat::Type(typed) => &*typed.pat,
                    pat => pat,
                };
                self.nodes[id].semi = true;
                self.nodes[id].pat = Some(span_of(pat));
                self.pat_nodes(&local.pat, id);
                if let Some(init) = &local.init {
                    self.nodes[id].expr = Some(self.expr(&init.expr, Some(id)));
                    self.nodes[id].else_body = init
                        .diverge
                        .as_ref()
                        .map(|(_, block)| self.expr(block, Some(id)));
                }
                id
            }
            // A lone `;` parses as an empty verbatim expression, whose span is the call site:
            // its statement sits on the semicolon and holds no expression.
            syn::Stmt::Expr(syn::Expr::Verbatim(empty), Some(semi)) if empty.is_empty() => {
                let id = self.add(Kind::Stmt, span_of(semi), Some(block));
                self.nodes[id].semi = true;
                id
            }
            syn::Stmt::Expr(expr, semi) => {
                let mut at = span_of(expr);
                if let Some(semi) = semi {
                    at.end = span_of(semi).end;
                }
                let id = self.add(Kind::Stmt, at, Some(block));
                self.nodes[id].semi = semi.is_some();
                self.nodes[id].expr = Some(self.expr(expr, Some(id)));
                id
            }
            syn::Stmt::Macro(stmt) => {
                let id = self.add(Kind::Stmt, span_of(stmt), Some(block));
                self.nodes[id].semi = stmt.semi_token.is_some();
                self.nodes[id].expr = Some(self.mac(&stmt.mac, Some(id)));
                id
            }
            syn::Stmt::Item(item) => {
                let at = span_of(item);
                let id = self.add(Kind::Stmt, at.clone(), Some(block));
                self.nodes[id].semi = self.text[at].ends_with(';');
                self.nodes[id].item = true;
                self.item(item, Some(id));
                id
            }
        }
    }

    fn exprs<'e>(
        &mut self,
        exprs: impl IntoIterator<Item = &'e syn::Expr>,
        parent: Option<usize>,
    ) -> Vec<usize> {
        exprs
            .into_iter()
            .map(|expr| self.expr(expr, parent))
            .collect()
    }

    fn opt_expr(&mut self, expr: Option<&syn::Expr>, parent: Option<usize>) -> Option<usize> {
        expr.map(|expr| self.expr(expr, parent))
    }

    fn expr(&mut self, expr: &syn::Expr, parent: Option<usize>) -> usize {
        use syn::Expr as E;
        let at = span_of(expr);
        if let E::Block(block) = expr {
            return self.block_at(&block.block, at, parent);
        }
        let id = self.add(kind_of(expr), at, parent);
        let me = Some(id);
        match expr {
            E::Array(x) => self.nodes[id].list = self.exprs(&x.elems, me),
            E::Assign(x) => {
                let (lhs, rhs) = (self.expr(&x.left, me), self.expr(&x.right, me));
                let data = &mut self.nodes[id];
                (data.lhs, data.rhs, data.expr) = (Some(lhs), Some(rhs), Some(rhs));
            }
            E::Async(x) => self.nodes[id].body = Some(self.block(&x.block, me)),
            E::Await(x) => self.nodes[id].expr = Some(self.expr(&x.base, me)),
            E::Binary(x) => {
                let (lhs, rhs) = (self.expr(&x.left, me), self.expr(&x.right, me));
                (self.nodes[id].lhs, self.nodes[id].rhs) = (Some(lhs), Some(rhs));
            }
            E::Break(x) => self.nodes[id].expr = self.opt_expr(x.expr.as_deref(), me),
            E::Call(x) => {
                let callee = self.expr(&x.func, me);
                if let E::Path(func) = &*x.func {
                    self.nodes[callee].callee = true;
                    self.nodes[id].path = path_text(&func.path);
                }
                self.nodes[id].list = self.exprs(&x.args, me);
            }
            E::Cast(x) => {
                self.nodes[id].expr = Some(self.expr(&x.expr, me));
                self.parts(me, |found| found.visit_type(&x.ty));
            }
            E::Closure(x) => {
                for input in &x.inputs {
                    self.pat_nodes(input, id);
                }
                self.parts(me, |found| found.visit_return_type(&x.output));
                self.nodes[id].body = Some(self.expr(&x.body, me));
            }
            E::Const(x) => self.nodes[id].body = Some(self.block(&x.block, me)),
            E::Field(x) => {
                self.nodes[id].expr = Some(self.expr(&x.base, me));
                self.nodes[id].path = member_text(&x.member);
            }
            E::ForLoop(x) => {
                self.nodes[id].pat = Some(span_of(&*x.pat));
                self.pat_nodes(&x.pat, id);
                self.nodes[id].expr = Some(self.expr(&x.expr, me));
                self.nodes[id].body = Some(self.block(&x.body, me));
            }
            E::Group(x) => self.nodes[id].expr = Some(self.expr(&x.expr, me)),
            E::If(x) => {
                self.nodes[id].cond = Some(self.expr(&x.cond, me));
                self.nodes[id].body = Some(self.block(&x.then_branch, me));
                self.nodes[id].else_body = x
                    .else_branch
                    .as_ref()
                    .map(|(_, branch)| self.expr(branch, me));
            }
            E::Index(x) => {
                let (lhs, rhs) = (self.expr(&x.expr, me), self.expr(&x.index, me));
                let data = &mut self.nodes[id];
                (data.lhs, data.rhs, data.expr) = (Some(lhs), Some(rhs), Some(lhs));
            }
            E::Let(x) => {
                self.nodes[id].pat = Some(span_of(&*x.pat));
                self.pat_nodes(&x.pat, id);
                self.nodes[id].expr = Some(self.expr(&x.expr, me));
            }
            E::Lit(x) => self.set_lit(id, &x.lit),
            E::Loop(x) => self.nodes[id].body = Some(self.block(&x.body, me)),
            E::Macro(x) => self.mac_input(id, path_text(&x.mac.path), x.mac.tokens.clone()),
            E::Match(x) => {
                self.nodes[id].expr = Some(self.expr(&x.expr, me));
                for arm in &x.arms {
                    self.arm(arm, id);
                }
            }
            E::MethodCall(x) => {
                self.nodes[id].receiver = Some(self.expr(&x.receiver, me));
                self.nodes[id].path = x.method.unraw().to_string();
                if let Some(generics) = &x.turbofish {
                    self.parts(me, |found| {
                        found.visit_angle_bracketed_generic_arguments(generics);
                    });
                }
                self.nodes[id].list = self.exprs(&x.args, me);
            }
            E::Paren(x) => self.nodes[id].expr = Some(self.expr(&x.expr, me)),
            E::Path(x) => {
                self.nodes[id].path = path_text(&x.path);
                self.parts(me, |found| found.visit_expr_path(x));
            }
            E::Range(x) => {
                self.opt_expr(x.start.as_deref(), me);
                self.opt_expr(x.end.as_deref(), me);
            }
            E::RawAddr(x) => self.nodes[id].expr = Some(self.expr(&x.expr, me)),
            E::Reference(x) => self.nodes[id].expr = Some(self.expr(&x.expr, me)),
            E::Repeat(x) => {
                self.expr(&x.expr, me);
                self.expr(&x.len, me);
            }
            E::Return(x) => self.nodes[id].expr = self.opt_expr(x.expr.as_deref(), me),
            E::Struct(x) => {
                self.nodes[id].path = path_text(&x.path);
                self.parts(me, |found| {
                    if let Some(qself) = &x.qself {
                        found.visit_qself(qself);
                    }
                    found.visit_path(&x.path);
                });
                for field in &x.fields {
                    let value = self.expr(&field.expr, me);
                    self.nodes[id].list.push(value);
                    self.nodes[id].field_names.push(member_text(&field.member));
                }
                self.opt_expr(x.rest.as_deref(), me);
            }
            E::Try(x) => self.nodes[id].expr = Some(self.expr(&x.expr, me)),
            E::TryBlock(x) => self.nodes[id].body = Some(self.block(&x.block, me)),
            E::Tuple(x) => self.nodes[id].list = self.exprs(&x.elems, me),
            E::Unary(x) => self.nodes[id].expr = Some(self.expr(&x.expr, me)),
            E::Unsafe(x) => self.nodes[id].body = Some(self.block(&x.block, me)),
            E::While(x) => {
                self.nodes[id].cond = Some(self.expr(&x.cond, me));
                self.nodes[id].body = Some(self.block(&x.body, me));
            }
            E::Yield(x) => self.nodes[id].expr = self.opt_expr(x.expr.as_deref(), me),
            _ => {}
        }
        id
    }

    /// An Arm node; syn 3 holds a guard inside the pattern, so `pat` is the guarded pattern
    /// and the guard is the Arm's `guard`.
    fn arm(&mut self, arm: &syn::Arm, parent: usize) {
        let id = self.add(Kind::Arm, span_of(arm), Some(parent));
        let (pat, guard) = match &arm.pat {
            syn::Pat::Guard(guarded) => (&*guarded.pat, Some(&*guarded.guard)),
            pat => (pat, None),
        };
        self.nodes[id].pat = Some(span_of(pat));
        self.pat_nodes(pat, id);
        self.nodes[id].guard = self.opt_expr(guard, Some(id));
        self.nodes[id].body = Some(self.expr(&arm.body, Some(id)));
    }

    fn pat_nodes(&mut self, pat: &syn::Pat, parent: usize) {
        self.parts(Some(parent), |found| found.visit_pat(pat));
    }

    /// The `PatParts` that `visit` finds, as nodes under `parent`.
    fn parts(&mut self, parent: Option<usize>, visit: impl FnOnce(&mut PatParts)) {
        let mut found = PatParts::default();
        visit(&mut found);
        for lit in found.lits {
            let id = self.add(Kind::Lit, span_of(&lit), parent);
            self.set_lit(id, &lit);
        }
        for mac in found.macros {
            self.mac(&mac, parent);
        }
    }

    fn set_lit(&mut self, id: usize, lit: &syn::Lit) {
        let suffix = lit.suffix().to_string();
        let cooked = suffix.is_empty();
        let (string, is_str, value) = match lit {
            syn::Lit::Str(text) => (true, true, cooked.then(|| text.value())),
            syn::Lit::ByteStr(bytes) => (
                true,
                false,
                cooked.then(|| String::from_utf8_lossy(&bytes.value()).into_owned()),
            ),
            syn::Lit::CStr(c) => (
                true,
                false,
                cooked.then(|| String::from_utf8_lossy(c.value().to_bytes()).into_owned()),
            ),
            _ => (false, false, None),
        };
        self.nodes[id].lit = Some(Box::new(LitData {
            string,
            is_str,
            value,
            suffix,
        }));
    }

    /// A Macro node, a `macro_rules!` definition's included.
    fn mac(&mut self, mac: &syn::Macro, parent: Option<usize>) -> usize {
        let id = self.add(Kind::Macro, span_of(mac), parent);
        self.mac_input(id, path_text(&mac.path), mac.tokens.clone());
        id
    }

    /// Reads a macro's input by its tier, `stringify!`'s never. A format-family macro read
    /// as expressions yields the inline captures of its format string: the argument at its
    /// format position, when that is a string literal (never a 2015-style `panic!(x)`).
    /// A `macro_rules!` definition's rules are always read by token shape, so the calls,
    /// method calls, fields, jumps and `?`s its transcribers spell are nodes under it, as a
    /// text search over the definition would find them; metavariables read as paths.
    fn mac_input(&mut self, id: usize, path: String, input: TokenStream) {
        let name: Rc<str> = path.rsplit("::").next().unwrap_or_default().into();
        self.nodes[id].path = path;
        if &*name == "stringify" {
            self.nodes[id].input = Some(Input::Unread);
            return;
        }
        let position = FORMAT_MACROS
            .iter()
            .find(|(format, _)| *format == &*name)
            .map(|&(_, at)| at);
        let rules = &*name == "macro_rules";
        let outer = (self.seen, self.structured, self.in_macro.replace(name));
        match macro_exprs(input.clone()).filter(|_| !rules) {
            Some(exprs) => {
                (self.seen, self.structured) = (Seen::MacroExprs, true);
                self.nodes[id].input = Some(Input::Exprs);
                self.nodes[id].list = self.exprs(&exprs, Some(id));
                let nodes = &self.nodes;
                let format = position.and_then(|at| {
                    let arg = nodes[id].list.get(at).copied()?;
                    let is_str = nodes[arg].lit.as_ref().is_some_and(|lit| lit.is_str);
                    is_str.then(|| (arg, named_args(&exprs[at + 1..])))
                });
                if let Some((format, named)) = format {
                    self.captures(format, &named);
                }
            }
            None => {
                (self.seen, self.structured) = (Seen::MacroTokens, false);
                self.nodes[id].input = Some(Input::Tokens);
                let trees: Vec<TokenTree> = input.into_iter().collect();
                self.shapes(&trees, id);
            }
        }
        (self.seen, self.structured, self.in_macro) = outer;
    }

    /// The inline captures of the format string `lit` as Path nodes under it, read from its
    /// cooked value by `format_captures`, each over the source bytes its name was spelled
    /// with, escapes included; a name in `named` is an explicit argument and no capture.
    /// Panics when the cooking here disagrees with syn's value, on a field that does not
    /// parse, and on an argument name or named argument spelled outside ASCII: rustc matches
    /// the two NFC-normalized, which the scan cannot do without a normalizer.
    fn captures(&mut self, lit: usize, named: &[String]) {
        let at = self.nodes[lit].at.clone();
        if let Some(arg) = named.iter().find(|arg| !arg.is_ascii()) {
            refuse(
                self.label,
                format!(
                    "the format string on bytes {at:?} has the named argument `{arg}` \
                     spelled outside ASCII"
                ),
            );
        }
        let Some(value) = self.nodes[lit]
            .lit
            .as_ref()
            .and_then(|lit| lit.value.clone())
        else {
            return;
        };
        let cooked = Cooked::of(&self.text[at.clone()], at.start);
        if cooked.value != value {
            refuse(
                self.label,
                format!(
                    "the format string on bytes {at:?} cooks as {:?}, syn reads {value:?}",
                    cooked.value
                ),
            );
        }
        let names = format_captures(&value).unwrap_or_else(|field| {
            // Every field starts at its `{`, so a lone `}` is the only fault spelled `}`.
            let fault = match &value[field] {
                "}" => "a lone `}`, which rustc rejects".to_string(),
                field => format!("the field `{field}`, which does not parse"),
            };
            refuse(
                self.label,
                format!("the format string on bytes {at:?} holds {fault}"),
            )
        });
        for name in names {
            if !value[name.clone()].is_ascii() {
                refuse(
                    self.label,
                    format!(
                        "the format string on bytes {at:?} captures `{}` spelled outside ASCII",
                        &value[name]
                    ),
                );
            }
            if named.iter().any(|arg| *arg == value[name.clone()]) {
                continue;
            }
            let source = cooked.starts[name.start]..cooked.ends[name.end - 1];
            let id = self.add(Kind::Path, source, Some(lit));
            self.nodes[id].path = value[name].to_string();
        }
    }

    /// Reads tier-2 input by token shape under `parent`. `operand` is the start of the last
    /// operand, where a postfix `.name(..)`, `.await` or `?` starts; a group that continues
    /// it (an index, a call on an expression, a struct literal's braces after its path)
    /// keeps it. A brace group that parses as a block is walked as one, structured.
    fn shapes(&mut self, trees: &[TokenTree], parent: usize) {
        let mut operand = None;
        let mut after_path = false;
        let mut k = 0;
        while k < trees.len() {
            let at = trees[k].span().byte_range();
            k += 1;
            let was_path = std::mem::take(&mut after_path);
            if is_doc(self.text, &at) {
                operand = None;
                continue;
            }
            match &trees[k - 1] {
                TokenTree::Group(group) => {
                    let brace = group.delimiter() == Delimiter::Brace;
                    match if brace { block_of(group) } else { None } {
                        Some(block) => {
                            let outer = std::mem::replace(&mut self.structured, true);
                            self.block(&block, Some(parent));
                            self.structured = outer;
                        }
                        None => {
                            let inner: Vec<TokenTree> = group.stream().into_iter().collect();
                            self.shapes(&inner, parent);
                        }
                    }
                    let continues = if brace { was_path } else { operand.is_some() };
                    if !continues {
                        operand = Some(at.start);
                    }
                }
                TokenTree::Literal(literal) => {
                    let lit = syn::Lit::new(literal.clone());
                    if let syn::Lit::Str(_) | syn::Lit::ByteStr(_) | syn::Lit::CStr(_) = lit {
                        let id = self.add(Kind::Lit, at.clone(), Some(parent));
                        self.set_lit(id, &lit);
                    }
                    operand = Some(at.start);
                }
                TokenTree::Punct(punct) => match punct.as_char() {
                    '?' => {
                        let start = operand.unwrap_or(at.start);
                        self.add(Kind::Try, start..at.end, Some(parent));
                        operand = Some(start);
                    }
                    '.' => k = self.shape_dot(trees, k, at, &mut operand, parent),
                    '\'' => {
                        if matches!(trees.get(k), Some(TokenTree::Ident(_))) {
                            k += 1;
                        }
                        operand = None;
                    }
                    '#' => {
                        if is_punct(trees.get(k), '!') {
                            k += 1;
                        }
                        if matches!(trees.get(k), Some(TokenTree::Group(group)) if group.delimiter() == Delimiter::Bracket)
                        {
                            k += 1;
                        }
                        operand = None;
                    }
                    _ => operand = None,
                },
                // A jump keyword is kept as an unstructured node, so counts and absence
                // checks see it while a read of its operand panics.
                TokenTree::Ident(ident) if is_keyword(ident) => {
                    let jump = match ident.to_string().as_str() {
                        "return" => Some(Kind::Return),
                        "break" => Some(Kind::Break),
                        "continue" => Some(Kind::Continue),
                        "yield" => Some(Kind::Yield),
                        _ => None,
                    };
                    if let Some(kind) = jump {
                        self.add(kind, at, Some(parent));
                    }
                    operand = None;
                }
                TokenTree::Ident(_) => {
                    (k, after_path) = self.shape_path(trees, k - 1, parent);
                    operand = Some(at.start);
                }
            }
        }
    }

    /// A `.` at `dot`, `k` past it: `.await`, `.name(..)`, a field or a tuple index (an
    /// unstructured Field node per member; the chain goes on), or a range's `..` (it ends).
    fn shape_dot(
        &mut self,
        trees: &[TokenTree],
        k: usize,
        dot: Range<usize>,
        operand: &mut Option<usize>,
        parent: usize,
    ) -> usize {
        let start = operand.unwrap_or(dot.start);
        match trees.get(k) {
            Some(TokenTree::Ident(word)) if word == "await" => {
                self.add(
                    Kind::Await,
                    start..word.span().byte_range().end,
                    Some(parent),
                );
                *operand = Some(start);
                k + 1
            }
            Some(TokenTree::Ident(method)) => {
                let after = past_turbofish(trees, k + 1);
                match trees.get(after) {
                    Some(TokenTree::Group(args)) if args.delimiter() == Delimiter::Parenthesis => {
                        let at = start..args.span().byte_range().end;
                        let id = self.add(Kind::MethodCall, at, Some(parent));
                        self.nodes[id].path = method.unraw().to_string();
                        self.turbofish_parts(trees, &[k + 1], id);
                        self.shape_args(args, id);
                        *operand = Some(start);
                        after + 1
                    }
                    _ => {
                        let end = method.span().byte_range().end;
                        let id = self.add(Kind::Field, start..end, Some(parent));
                        self.nodes[id].path = method.unraw().to_string();
                        *operand = Some(start);
                        k + 1
                    }
                }
            }
            // A tuple index; `x.0.1` lexes its members as the one float literal `0.1`. Any
            // other literal after the dot is left to the walk, which reads it as a literal.
            Some(TokenTree::Literal(index))
                if matches!(
                    syn::Lit::new(index.clone()),
                    syn::Lit::Int(_) | syn::Lit::Float(_)
                ) =>
            {
                let (text, at) = (self.text, index.span().byte_range());
                let mut end = at.start;
                for member in text[at].split('.') {
                    end += member.len();
                    let id = self.add(Kind::Field, start..end, Some(parent));
                    self.nodes[id].path = member.to_string();
                    end += 1;
                }
                *operand = Some(start);
                k + 1
            }
            Some(TokenTree::Punct(punct)) if punct.as_char() == '.' => {
                *operand = None;
                k + 1
            }
            _ => {
                *operand = None;
                k
            }
        }
    }

    /// A path starting at `trees[k]`: a Macro when `!` and a group follow (`macro_rules!`
    /// names its definition between them), the callee of a Call when `(..)` does, else a
    /// Path. Returns the index past it and whether it is a plain Path.
    fn shape_path(&mut self, trees: &[TokenTree], k: usize, parent: usize) -> (usize, bool) {
        let TokenTree::Ident(first) = &trees[k] else {
            unreachable!("a path starts at an identifier")
        };
        let start = first.span().byte_range().start;
        let mut end = first.span().byte_range().end;
        let mut segments = vec![first.unraw().to_string()];
        let mut fish = Vec::new();
        let mut past = |at: usize| {
            fish.push(at);
            past_turbofish(trees, at)
        };
        let mut next = past(k + 1);
        while is_punct(trees.get(next), ':') && is_punct(trees.get(next + 1), ':') {
            match trees.get(next + 2) {
                Some(TokenTree::Ident(segment)) if !is_keyword(segment) => {
                    segments.push(segment.unraw().to_string());
                    end = segment.span().byte_range().end;
                    next = past(next + 3);
                }
                _ => break,
            }
        }
        let path = segments.join("::");
        // A turbofish after the last segment is part of the path's range, as syn spans it.
        if fish.last().is_some_and(|&last| next > last) {
            end = trees[next - 1].span().byte_range().end;
        }
        if is_punct(trees.get(next), '!') {
            let group = next + 1 + usize::from(path == "macro_rules");
            if let Some(TokenTree::Group(input)) = trees.get(group) {
                let at = start..input.span().byte_range().end;
                let id = self.add(Kind::Macro, at, Some(parent));
                // A refusal in the generics names this path, which mac_input would set only after.
                self.nodes[id].path = path.clone();
                self.turbofish_parts(trees, &fish, id);
                self.mac_input(id, path, input.stream());
                return (group + 1, false);
            }
        }
        if let Some(TokenTree::Group(args)) = trees.get(next) {
            if args.delimiter() == Delimiter::Parenthesis {
                let at = start..args.span().byte_range().end;
                let id = self.add(Kind::Call, at, Some(parent));
                self.nodes[id].path = path.clone();
                let callee = self.add(Kind::Path, start..end, Some(id));
                self.nodes[callee].path = path;
                self.nodes[callee].callee = true;
                self.turbofish_parts(trees, &fish, callee);
                self.shape_args(args, id);
                return (next + 1, false);
            }
        }
        let id = self.add(Kind::Path, start..end, Some(parent));
        self.nodes[id].path = path;
        self.turbofish_parts(trees, &fish, id);
        (next, true)
    }

    /// The generic arguments of the `::<..>` at each index in `fish` (an index holding none
    /// is skipped), walked for their parts under `parent` as the structured walk reads a
    /// turbofish. Generics that do not parse refuse the scan, so no literal in them goes
    /// unread.
    fn turbofish_parts(&mut self, trees: &[TokenTree], fish: &[usize], parent: usize) {
        for &at in fish {
            let end = past_turbofish(trees, at);
            if end == at {
                continue;
            }
            let tokens: TokenStream = trees[at..end].iter().cloned().collect();
            let Ok(generics) = syn::parse2::<syn::AngleBracketedGenericArguments>(tokens) else {
                let line = self.text[..trees[at].span().byte_range().start]
                    .matches('\n')
                    .count()
                    + 1;
                refuse(
                    self.label,
                    format!(
                        "line {line}: the generic arguments of `{}` in `{}!` input do not parse",
                        self.nodes[parent].path,
                        self.in_macro.as_deref().unwrap_or_default()
                    ),
                );
            };
            self.parts(Some(parent), |found| {
                found.visit_angle_bracketed_generic_arguments(&generics);
            });
        }
    }

    /// A token-shape call's arguments, read as comma-separated expressions when the whole
    /// group parses so (generics, closures and nested groups intact). Otherwise the group
    /// is split at its top-level commas (`arg_slots`): an argument that parses as one
    /// expression is walked as one, any other is a Tokens node whose tokens are read by
    /// shape under it, so a call inside it still counts. One trailing comma is allowed; any
    /// other empty argument refuses the scan, since dropping it would shift every later
    /// position.
    fn shape_args(&mut self, args: &Group, call: usize) {
        if let Some(exprs) = macro_exprs(args.stream()) {
            let outer = std::mem::replace(&mut self.structured, true);
            self.nodes[call].list = self.exprs(&exprs, Some(call));
            self.structured = outer;
            return;
        }
        let trees: Vec<TokenTree> = args.stream().into_iter().collect();
        let mut slots = self.arg_slots(&trees, args, call);
        if slots.last().is_some_and(|slot| slot.is_empty()) {
            slots.pop();
        }
        if slots.iter().any(|slot| slot.is_empty()) {
            self.refuse_args(args, call, "holds an empty argument");
        }
        let mut ids = Vec::new();
        for arg in slots {
            let id = match one_expr(arg.iter().cloned().collect()) {
                Some(expr) => {
                    let outer = std::mem::replace(&mut self.structured, true);
                    let id = self.expr(&expr, Some(call));
                    self.structured = outer;
                    id
                }
                None => {
                    let at = arg[0].span().byte_range().start
                        ..arg[arg.len() - 1].span().byte_range().end;
                    let id = self.add(Kind::Tokens, at, Some(call));
                    self.shapes(arg, id);
                    id
                }
            };
            ids.push(id);
        }
        self.nodes[call].list = ids;
    }

    /// A token-shape call's argument tokens split at their top-level commas. A comma inside
    /// a `::<..>`, a slot-leading `<..>` or the `|..|` of a closure that leads its slot,
    /// follows an operator or leads another closure's body splits nothing;
    /// a comma while another `<` of the slot is unclosed refuses the scan, since that `<`
    /// may be a comparison or a type's generics (`x as M<A, B>`) and a wrong guess would
    /// shift every later position. A slot-leading `<` that never closes refuses it too.
    fn arg_slots<'t>(
        &self,
        trees: &'t [TokenTree],
        args: &Group,
        call: usize,
    ) -> Vec<&'t [TokenTree]> {
        // A closure's head: borrows (`&`, `&mut`), then `async` and `move`, each optional.
        let closure_head = |head: &[TokenTree]| {
            let word =
                |k: usize, w: &str| matches!(head.get(k), Some(TokenTree::Ident(i)) if i == w);
            let mut k = 0;
            while is_punct(head.get(k), '&') {
                k += 1 + usize::from(word(k + 1, "mut"));
            }
            k += usize::from(word(k, "async"));
            k += usize::from(word(k, "move"));
            k == head.len()
        };
        let mut slots = Vec::new();
        // `lead`: where a closure head may start, the slot's start or a closure body's start.
        let (mut start, mut lead, mut k, mut open) = (0, 0, 0, 0usize);
        while k < trees.len() {
            k = match &trees[k] {
                TokenTree::Punct(p) if p.as_char() == ',' => {
                    if open > 0 {
                        self.refuse_args(
                            args,
                            call,
                            "holds a comma after a `<` that may open generics",
                        );
                    }
                    slots.push(&trees[start..k]);
                    start = k + 1;
                    lead = start;
                    k + 1
                }
                TokenTree::Punct(p) if p.as_char() == '<' && k == start => {
                    past_tree_angles(trees, k).unwrap_or_else(|| {
                        self.refuse_args(args, call, "holds a `<` that never closes")
                    })
                }
                TokenTree::Punct(p) if p.as_char() == '<' && !is_punct(trees.get(k + 1), '=') => {
                    open += 1;
                    k + 1
                }
                TokenTree::Punct(p)
                    if p.as_char() == '>'
                        && open > 0
                        && !is_punct(trees.get(k - 1), '-')
                        && !is_punct(trees.get(k - 1), '=') =>
                {
                    open -= 1;
                    k + 1
                }
                // A joint `||` after a closure head is an empty parameter list, and the body
                // after it may open another closure (`|| |a, b| a + b`).
                TokenTree::Punct(p)
                    if p.as_char() == '|'
                        && p.spacing() == Spacing::Joint
                        && is_punct(trees.get(k + 1), '|')
                        && closure_head(&trees[lead..k]) =>
                {
                    lead = k + 2;
                    lead
                }
                // A `|` joint with pattern punctuation (`|&a, &b|`) opens parameters too; any
                // other joint `||` is a logical or, with no parameters to skip.
                TokenTree::Punct(p)
                    if p.as_char() == '|'
                        && !(p.spacing() == Spacing::Joint && is_punct(trees.get(k + 1), '|'))
                        && closure_head(&trees[lead..k]) =>
                {
                    lead = trees[k + 1..]
                        .iter()
                        .position(|tree| is_punct(Some(tree), '|'))
                        .map_or(trees.len(), |n| k + n + 2);
                    lead
                }
                // An operand is due after an operator (`=`, `=>`, a binary `&`, `|` or `||`,
                // the arithmetic and `!` ones), so a closure head may start there.
                TokenTree::Punct(p)
                    if "=+-*/%^!".contains(p.as_char())
                        || (p.as_char() == '>' && is_punct(trees.get(k.wrapping_sub(1)), '='))
                        || (matches!(p.as_char(), '&' | '|') && !closure_head(&trees[lead..k])) =>
                {
                    let or = p.as_char() == '|'
                        && p.spacing() == Spacing::Joint
                        && is_punct(trees.get(k + 1), '|');
                    lead = k + 1 + usize::from(or);
                    lead
                }
                _ => past_turbofish(trees, k).max(k + 1),
            };
        }
        slots.push(&trees[start..]);
        slots
    }

    /// Refuses the scan over the token-shape call `call` whose arguments are `args`.
    fn refuse_args(&self, args: &Group, call: usize, what: &str) -> ! {
        let line = self.text[..args.span().byte_range().start]
            .matches('\n')
            .count()
            + 1;
        refuse(
            self.label,
            format!(
                "line {line}: the call `{}(..)` in `{}!` input {what}",
                self.nodes[call].path,
                self.in_macro.as_deref().unwrap_or_default()
            ),
        );
    }
}

/// An ordered selection of a scan's nodes, source order unless built from a node's list.
#[derive(Clone)]
pub(crate) struct Nodes<'s> {
    scan: &'s Scan,
    ids: Rc<[usize]>,
    what: Rc<str>,
}

impl<'s> Nodes<'s> {
    fn keep(&self, what: String, mut keep: impl FnMut(Node<'s>) -> bool) -> Nodes<'s> {
        let scan = self.scan;
        let ids: Rc<[usize]> = self
            .ids
            .iter()
            .copied()
            .filter(|&id| keep(scan.node(id)))
            .collect();
        Nodes {
            scan,
            ids,
            what: what.into(),
        }
    }

    pub(crate) fn kind(&self, kind: Kind) -> Nodes<'s> {
        self.keep(format!("{} of kind {kind:?}", self.what), |node| {
            node.kind() == kind
        })
    }

    pub(crate) fn named(&self, name: &str) -> Nodes<'s> {
        self.keep(format!("{} named `{name}`", self.what), |node| {
            node.is_named(name)
        })
    }

    pub(crate) fn filter(&self, mut keep: impl FnMut(&Node<'s>) -> bool) -> Nodes<'s> {
        self.keep(format!("{} passing the filter", self.what), |node| {
            keep(&node)
        })
    }

    /// The strict descendants of `outer` by the parent chain: neither `outer` nor an
    /// ancestor sharing its range (the statement of a tail expression). Panics, as `after`
    /// and `before` do, on a node of another scan.
    #[track_caller]
    pub(crate) fn within(&self, outer: &Node) -> Nodes<'s> {
        same_scan(self.scan, outer.scan, "within");
        let id = outer.id;
        self.keep(format!("{} within {}", self.what, outer.place()), |node| {
            let mut up = node.data().parent;
            while let Some(at) = up {
                if at == id {
                    return true;
                }
                up = node.scan.nodes[at].parent;
            }
            false
        })
    }

    /// Nodes that start at or past `node`'s end.
    #[track_caller]
    pub(crate) fn after(&self, node: &Node) -> Nodes<'s> {
        same_scan(self.scan, node.scan, "after");
        let end = node.at().end;
        self.keep(format!("{} after {}", self.what, node.place()), |n| {
            n.at().start >= end
        })
    }

    /// Nodes that end at or before `node`'s start.
    #[track_caller]
    pub(crate) fn before(&self, node: &Node) -> Nodes<'s> {
        same_scan(self.scan, node.scan, "before");
        let start = node.at().start;
        self.keep(format!("{} before {}", self.what, node.place()), |n| {
            n.at().end <= start
        })
    }

    /// Nodes whose whole range lies inside `range`.
    pub(crate) fn in_range(&self, range: Range<usize>) -> Nodes<'s> {
        self.keep(format!("{} in bytes {range:?}", self.what), |node| {
            range.start <= node.at().start && node.at().end <= range.end
        })
    }

    /// The Try nodes whose `?` operator lies inside `range`, the one way to count a window's
    /// `?`s: a Try starts at its operand, so a `?` applied to a block written before the
    /// window's start still counts when the `?` itself sits inside it.
    #[track_caller]
    pub(crate) fn tries_in(&self, range: Range<usize>) -> Nodes<'s> {
        let what = format!("{} of kind Try with its `?` in bytes {range:?}", self.what);
        self.keep(what, |node| {
            node.kind() == Kind::Try && range.contains(&node.question())
        })
    }

    pub(crate) fn len(&self) -> usize {
        self.ids.len()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }

    pub(crate) fn first(&self) -> Option<Node<'s>> {
        self.ids.first().map(|&id| self.scan.node(id))
    }

    pub(crate) fn last(&self) -> Option<Node<'s>> {
        self.ids.last().map(|&id| self.scan.node(id))
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = Node<'s>> + '_ {
        self.ids.iter().map(|&id| self.scan.node(id))
    }

    #[track_caller]
    pub(crate) fn expect_one(&self) -> Node<'s> {
        match *self.ids {
            [id] => self.scan.node(id),
            _ => panic!(
                "{}: expected one {}, found {}",
                self.scan.label,
                self.what,
                self.len()
            ),
        }
    }

    #[track_caller]
    pub(crate) fn expect_first(&self) -> Node<'s> {
        match self.first() {
            Some(node) => node,
            None => panic!("{}: no {}", self.scan.label, self.what),
        }
    }
}

/// One node of a scan.
#[derive(Clone, Copy)]
pub(crate) struct Node<'s> {
    scan: &'s Scan,
    id: usize,
}

impl PartialEq for Node<'_> {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self.scan, other.scan) && self.id == other.id
    }
}

impl fmt::Debug for Node<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?} `{}`", self.kind(), self.src())
    }
}

impl<'s> Node<'s> {
    fn data(&self) -> &'s Data {
        &self.scan.nodes[self.id]
    }

    fn get(&self, id: Option<usize>) -> Option<Node<'s>> {
        id.map(|id| self.scan.node(id))
    }

    fn list(&self, what: &str) -> Nodes<'s> {
        Nodes {
            scan: self.scan,
            ids: self.data().list.as_slice().into(),
            what: format!("{what} of {}", self.place()).into(),
        }
    }

    fn none(&self, what: &str) -> Nodes<'s> {
        Nodes {
            scan: self.scan,
            ids: Rc::new([]),
            what: format!("{what} of {}", self.place()).into(),
        }
    }

    /// `Try on line 3`, for messages.
    fn place(&self) -> String {
        let start = self.at().start;
        let line = self.scan.starts.partition_point(|&at| at <= start);
        format!("the {:?} on line {line}", self.kind())
    }

    /// The node's data, after refusing a structure query on a token-shape node.
    #[track_caller]
    fn structure(&self, query: &str) -> &'s Data {
        let data = self.data();
        if !data.structured {
            panic!(
                "{}: `{query}()` on {}, read by token shape from `{}!` input",
                self.scan.label,
                self.place(),
                data.in_macro.as_deref().unwrap_or_default()
            );
        }
        data
    }

    /// The block holding this statement, after refusing any other node.
    #[track_caller]
    fn statement(&self, query: &str) -> Node<'s> {
        let data = self.structure(query);
        if !matches!(data.kind, Kind::Stmt | Kind::Local) {
            panic!(
                "{}: `{query}()` on {}, no statement",
                self.scan.label,
                self.place()
            );
        }
        self.get(data.parent).expect("a statement sits in a block")
    }

    pub(crate) fn kind(&self) -> Kind {
        self.data().kind
    }

    pub(crate) fn seen(&self) -> Seen {
        self.data().seen
    }

    /// The name of the innermost macro whose input holds this node.
    pub(crate) fn in_macro(&self) -> Option<&'s str> {
        self.data().in_macro.as_deref()
    }

    /// The last segment of `path()`.
    pub(crate) fn name(&self) -> &'s str {
        self.path().rsplit("::").next().unwrap_or_default()
    }

    /// By kind, raw prefixes removed: a Call's callee path ("" when the callee is no path),
    /// a MethodCall's method, a Macro's, Path's or Struct's path, a Field's member, a Fn's
    /// name; "" for every other kind.
    pub(crate) fn path(&self) -> &'s str {
        &self.data().path
    }

    pub(crate) fn is_named(&self, name: &str) -> bool {
        is_named(self.path(), name)
    }

    /// Whether this Path node is the callee of a call.
    pub(crate) fn is_callee(&self) -> bool {
        self.data().callee
    }

    /// The byte range in `scan.text()`; a statement's takes in its `;`, and an Arm's its
    /// trailing `,`.
    pub(crate) fn at(&self) -> Range<usize> {
        self.data().at.clone()
    }

    pub(crate) fn src(&self) -> &'s str {
        &self.scan.text[self.at()]
    }

    /// The canonical token text of `src()` (see `tokens`); a format capture's is its name,
    /// cooked.
    pub(crate) fn text(&self) -> String {
        if self.is_capture() {
            return self.path().to_string();
        }
        self.scan.token_text(self.at())
    }

    /// Whether `text()` is `tokens(code)`.
    #[track_caller]
    pub(crate) fn is(&self, code: &str) -> bool {
        self.scan.reads_as(&self.text(), code)
    }

    /// A Try's `?` operator, the last byte of its range whether read structured or by token
    /// shape; panics when that byte is no `?`.
    #[track_caller]
    fn question(&self) -> usize {
        let at = self.at().end - 1;
        if self.scan.text.as_bytes()[at] != b'?' {
            panic!(
                "{}: {} does not end in its `?`",
                self.scan.label,
                self.place()
            );
        }
        at
    }

    /// Whether this is a Path node read from a format string, its parent that literal.
    fn is_capture(&self) -> bool {
        self.kind() == Kind::Path && self.parent().is_some_and(|lit| lit.kind() == Kind::Lit)
    }

    /// The decoded value of an unsuffixed string literal.
    pub(crate) fn value(&self) -> Option<&'s str> {
        self.data().lit.as_ref()?.value.as_deref()
    }

    /// A literal's suffix, "" otherwise.
    pub(crate) fn suffix(&self) -> &'s str {
        self.data()
            .lit
            .as_ref()
            .map_or("", |lit| lit.suffix.as_str())
    }

    pub(crate) fn parent(&self) -> Option<Node<'s>> {
        self.get(self.data().parent)
    }

    /// A call's, method call's or tier-1 macro's arguments; empty on any other node, and a
    /// panic on a macro whose input was not read as expressions.
    #[track_caller]
    pub(crate) fn args(&self) -> Nodes<'s> {
        let data = self.data();
        match data.input {
            Some(Input::Tokens) => panic!(
                "{}: `args()` of {}, whose input is read by token shape",
                self.scan.label,
                self.place()
            ),
            Some(Input::Unread) => panic!(
                "{}: `args()` of {}, whose input is never read",
                self.scan.label,
                self.place()
            ),
            _ => {}
        }
        match data.kind {
            Kind::Call | Kind::MethodCall | Kind::Macro => self.list("argument"),
            _ => self.none("argument"),
        }
    }

    #[track_caller]
    pub(crate) fn arg(&self, index: usize) -> Option<Node<'s>> {
        self.args().iter().nth(index)
    }

    #[track_caller]
    pub(crate) fn last_arg(&self) -> Option<Node<'s>> {
        self.args().last()
    }

    /// The same argument count, each argument `is()` the code at its position.
    #[track_caller]
    pub(crate) fn args_are(&self, code: &[&str]) -> bool {
        let args = self.args();
        if args.len() != code.len() {
            return false;
        }
        for (arg, code) in args.iter().zip(code) {
            if !arg.is(code) {
                return false;
            }
        }
        true
    }

    /// A method call's receiver, parentheses around it seen through.
    #[track_caller]
    pub(crate) fn receiver(&self) -> Option<Node<'s>> {
        let mut receiver = self.get(self.structure("receiver").receiver)?;
        while receiver.kind() == Kind::Paren {
            receiver = receiver.get(receiver.data().expr)?;
        }
        Some(receiver)
    }

    /// A Tuple's or Array's elements; panics naming any other kind.
    #[track_caller]
    pub(crate) fn elems(&self) -> Nodes<'s> {
        match self.structure("elems").kind {
            Kind::Tuple | Kind::Array => self.list("element"),
            _ => self.wrong_kind("elems", "no Tuple or Array"),
        }
    }

    #[track_caller]
    pub(crate) fn elem(&self, index: usize) -> Option<Node<'s>> {
        self.elems().iter().nth(index)
    }

    /// A struct literal's field values in order (a `..base` rest is no field); panics naming
    /// any other kind.
    #[track_caller]
    pub(crate) fn fields(&self) -> Nodes<'s> {
        match self.structure("fields").kind {
            Kind::Struct => self.list("field value"),
            _ => self.wrong_kind("fields", "no Struct"),
        }
    }

    /// The value of the named field (`S { x }` gives the path `x`); panics naming any kind
    /// but Struct.
    #[track_caller]
    pub(crate) fn field(&self, name: &str) -> Option<Node<'s>> {
        let data = self.structure("field");
        if data.kind != Kind::Struct {
            self.wrong_kind("field", "no Struct");
        }
        let at = data.field_names.iter().position(|field| field == name)?;
        self.get(data.list.get(at).copied())
    }

    /// The panic for a query on a node of a kind it does not read.
    #[track_caller]
    fn wrong_kind(&self, query: &str, which: &str) -> ! {
        panic!(
            "{}: `{query}()` on {}, which is {which}",
            self.scan.label,
            self.place()
        )
    }

    /// The left operand of a Binary or an Assign, the indexed expression of an Index.
    #[track_caller]
    pub(crate) fn lhs(&self) -> Option<Node<'s>> {
        self.get(self.structure("lhs").lhs)
    }

    /// The right operand of a Binary or an Assign, the index of an Index.
    #[track_caller]
    pub(crate) fn rhs(&self) -> Option<Node<'s>> {
        self.get(self.structure("rhs").rhs)
    }

    /// The one operand: a statement's expression, a `let` initializer, the scrutinee of a
    /// Let or a Match, an assignment's value, a `for` loop's iterable, a field access's
    /// base, an Index's indexed expression, the operand of `return`, `break`, `.await`,
    /// `?`, `&`, `as`, a unary or parenthesized expression.
    #[track_caller]
    pub(crate) fn expr(&self) -> Option<Node<'s>> {
        self.get(self.structure("expr").expr)
    }

    /// The postfix chain applied to this node, innermost first, parentheses transparent.
    #[track_caller]
    pub(crate) fn chain(&self) -> Vec<Node<'s>> {
        self.structure("chain");
        let mut chain = Vec::new();
        let mut at = *self;
        while let Some(up) = at.parent() {
            let data = up.data();
            let applied = match data.kind {
                Kind::Paren | Kind::Await | Kind::Try | Kind::Field => data.expr == Some(at.id),
                Kind::MethodCall => data.receiver == Some(at.id),
                _ => false,
            };
            if !applied {
                break;
            }
            if data.kind != Kind::Paren {
                chain.push(up);
            }
            at = up;
        }
        chain
    }

    /// `chain()` by name: "await" for an Await, "?" for a Try, ".field" for a field access
    /// and a method's name, which keeps its `r#` when it is a keyword (`r#await`), so only
    /// an Await link reads "await" and only a Try link reads "?".
    #[track_caller]
    pub(crate) fn chain_names(&self) -> Vec<String> {
        self.chain()
            .iter()
            .map(|link| match link.kind() {
                Kind::Await => "await".to_string(),
                Kind::Try => "?".to_string(),
                Kind::Field => format!(".{}", link.name()),
                _ if KEYWORDS.contains(&link.name()) => format!("r#{}", link.name()),
                _ => link.name().to_string(),
            })
            .collect()
    }

    /// The token text of the pattern of a Local, a Let, an Arm (its guard left out) or a
    /// ForLoop.
    #[track_caller]
    pub(crate) fn pat(&self) -> Option<String> {
        let at = self.structure("pat").pat.clone()?;
        Some(self.scan.token_text(at))
    }

    /// An If's or While's condition.
    #[track_caller]
    pub(crate) fn cond(&self) -> Option<Node<'s>> {
        self.get(self.structure("cond").cond)
    }

    /// An Arm's guard expression, None for an unguarded arm; panics naming any other kind.
    #[track_caller]
    pub(crate) fn guard(&self) -> Option<Node<'s>> {
        let data = self.structure("guard");
        if data.kind != Kind::Arm {
            self.wrong_kind("guard", "no Arm");
        }
        self.get(data.guard)
    }

    /// The Block of an If (its then branch), a loop, an Async, Unsafe, Const or try block or
    /// a Fn; the body expression of an Arm or a Closure.
    #[track_caller]
    pub(crate) fn body(&self) -> Option<Node<'s>> {
        self.get(self.structure("body").body)
    }

    /// An `else` branch (a Block or the nested If), or a let-else Block.
    #[track_caller]
    pub(crate) fn else_body(&self) -> Option<Node<'s>> {
        self.get(self.structure("else_body").else_body)
    }

    /// A Block's statements in order; on a node whose body is a Block, that Block's.
    #[track_caller]
    pub(crate) fn stmts(&self) -> Nodes<'s> {
        let data = self.structure("stmts");
        if data.kind == Kind::Block {
            return self.list("statement");
        }
        match self.get(data.body) {
            Some(block) if block.kind() == Kind::Block => block.list("statement"),
            _ => panic!(
                "{}: `stmts()` on {}, which holds no block",
                self.scan.label,
                self.place()
            ),
        }
    }

    /// The innermost enclosing statement, itself when it is one.
    #[track_caller]
    pub(crate) fn stmt(&self) -> Option<Node<'s>> {
        self.structure("stmt");
        let mut at = Some(*self);
        while let Some(node) = at {
            if matches!(node.kind(), Kind::Stmt | Kind::Local) {
                return Some(node);
            }
            at = node.parent();
        }
        None
    }

    /// The statement before this one in its block; panics on a node that is no Stmt or Local.
    #[track_caller]
    pub(crate) fn prev(&self) -> Option<Node<'s>> {
        let list = &self.statement("prev").data().list;
        let at = list.iter().position(|&id| id == self.id)?;
        self.get(at.checked_sub(1).map(|before| list[before]))
    }

    /// The statement after this one in its block; panics on a node that is no Stmt or Local.
    #[track_caller]
    pub(crate) fn next(&self) -> Option<Node<'s>> {
        let list = &self.statement("next").data().list;
        let at = list.iter().position(|&id| id == self.id)?;
        self.get(list.get(at + 1).copied())
    }

    /// True for every `let` and a statement written with `;`; false for a tail expression;
    /// panics on a node that is no Stmt or Local.
    #[track_caller]
    pub(crate) fn has_semi(&self) -> bool {
        self.statement("has_semi");
        self.data().semi
    }
}

// Mutation builders and control checks the source-shape pins share: one copy, so a fix to
// one reaches every pin that builds its controls with it.

/// `body` with `stmt` as one more last statement; a tail expression takes a `;` first, an
/// item (`fn g() {}`) none. `label` names the fn, so a body that does not parse panics naming
/// it. The result is built from the text the scan read, so a CRLF body yields its LF form's
/// edit. Panics when the result's statements are not the body's followed by `stmt`'s own.
pub(crate) fn appended(label: &str, body: &str, stmt: &str) -> String {
    let scan = Scan::body(label, body);
    let body = open_text(&scan);
    let out = match scan.stmts().last() {
        Some(last) if takes_semi(&last) => {
            let end = last.at().end;
            format!("{};{}\n{stmt};", &body[..end], &body[end..])
        }
        _ => format!("{body}\n{stmt};"),
    };
    appended_landed(label, &scan, stmt, &out);
    out
}

/// `body` with `stmt` as its first statement: written verbatim (the caller writes its
/// terminator) ahead of the first token after the body's `{` and its inner attributes, so
/// `#![..]` still leads the block and the first statement keeps its outer attributes, and
/// followed by a newline, so a line comment in `stmt` ends there.
/// `label` names the fn in a parse refusal; the result is built from the text the scan read,
/// so a CRLF body yields its LF form's edit. Panics when `stmt`'s statements do not lead the
/// result, right after the `{`, followed by the body's.
pub(crate) fn prepended(label: &str, body: &str, stmt: &str) -> String {
    let scan = Scan::body(label, body);
    let body = open_text(&scan);
    let (lead, first) = inner_attributes(&scan);
    let out = match first {
        Some(at) if !scan.stmts().is_empty() => {
            let line = &body[body[..at].rfind('\n').map_or(0, |k| k + 1)..at];
            let indent = &line[..line.len() - line.trim_start().len()];
            spliced(&body, at..at, &format!("{stmt}\n{indent}"))
        }
        _ => spliced(&body, lead.end..lead.end, stmt),
    };
    prepended_landed(label, &scan, stmt, &out);
    out
}

/// A tail expression, which `appended` closes with a `;`: no `;` and no item.
fn takes_semi(stmt: &Node) -> bool {
    !stmt.has_semi() && !stmt.data().item
}

/// The range from a one-fn scan's `{` to the end of the block's inner attributes (`#![..]`,
/// which must lead the block), and the start of the first token after them.
fn inner_attributes(scan: &Scan) -> (Range<usize>, Option<usize>) {
    let open = scan.node(scan.body.expect("a one-fn scan")).at().start + 1;
    let toks: Vec<&Tok> = scan.tokens.iter().filter(|t| t.at.start >= open).collect();
    let text = |k: usize| toks.get(k).map(|t| &scan.text()[t.at.clone()]);
    let (mut k, mut end) = (0, open);
    while text(k) == Some("#") && text(k + 1) == Some("!") && text(k + 2) == Some("[") {
        let mut depth = 0;
        let close = (k + 2..toks.len()).find(|&j| {
            match text(j) {
                Some("[") => depth += 1,
                Some("]") => depth -= 1,
                _ => {}
            }
            depth == 0
        });
        let Some(j) = close else { break };
        (k, end) = (j + 1, toks[j].at.end);
    }
    (open..end, toks.get(k).map(|t| t.at.start))
}

/// Panics unless `out` reads as `before`'s statements, a final tail with the `;` `appended`
/// gives it, followed by `stmt`'s own.
#[track_caller]
fn appended_landed(label: &str, before: &Scan, stmt: &str, out: &str) {
    let mut want: Vec<String> = before
        .stmts()
        .iter()
        .map(|s| {
            if !takes_semi(&s) || s.next().is_some() {
                s.text()
            } else {
                tokens(&format!("{};", s.src()))
            }
        })
        .collect();
    want.extend(
        alone(label, &format!("{stmt};"))
            .stmts()
            .iter()
            .map(|s| s.text()),
    );
    same_statements(label, "appended", stmt, &want, &Scan::body(label, out));
}

/// Panics unless `out` reads as `stmt`'s statements followed by `before`'s, with no token
/// between the body's `{` and `stmt` that `stmt` does not carry itself.
#[track_caller]
fn prepended_landed(label: &str, before: &Scan, stmt: &str, out: &str) {
    let own = alone(label, stmt);
    let mut want: Vec<String> = own.stmts().iter().map(|s| s.text()).collect();
    want.extend(before.stmts().iter().map(|s| s.text()));
    let after = Scan::body(label, out);
    same_statements(label, "prepended", stmt, &want, &after);
    let lead = ahead_of_first(&after);
    let (inner, _) = inner_attributes(before);
    let inner = &before.text()[inner];
    if lead != tokens(&format!("{inner} {}", ahead_of_first(&own))) {
        panic!("{label}: prepended {stmt:?} did not land: `{lead}` sits between the `{{` and it");
    }
}

/// `stmts` read as the body of a fn of their own.
fn alone(label: &str, stmts: &str) -> Scan {
    Scan::body(label, &format!("fn f() {{\n{stmts}"))
}

/// The canonical tokens between a one-fn scan's `{` and its first statement's range, which
/// starts after that statement's outer attributes.
fn ahead_of_first(scan: &Scan) -> String {
    let open = scan.node(scan.body.expect("a one-fn scan")).at().start + 1;
    let first = scan.stmts().first().map_or(open, |s| s.at().start);
    tokens(&scan.text()[open..first])
}

/// Panics `{label}: {builder} {stmt:?} did not land: ..` naming the first statement of `out`
/// that is not `want`'s.
#[track_caller]
fn same_statements(label: &str, builder: &str, stmt: &str, want: &[String], out: &Scan) {
    let have: Vec<String> = out.stmts().iter().map(|s| s.text()).collect();
    let read = |s: Option<&String>| s.map_or("nothing".to_string(), |s| format!("`{s}`"));
    if let Some(k) = (0..have.len().max(want.len())).find(|&k| have.get(k) != want.get(k)) {
        panic!(
            "{label}: {builder} {stmt:?} did not land: statement {} reads {} where {} belongs",
            k + 1,
            read(have.get(k)),
            read(want.get(k))
        );
    }
}

/// `body` with the bytes at `at` replaced by `with`: a mutation builder.
pub(crate) fn spliced(body: &str, at: std::ops::Range<usize>, with: &str) -> String {
    format!("{}{with}{}", &body[..at.start], &body[at.end..])
}

/// `text` (one fn, as `Scan::body` reads it) with the final segment identifier of its first
/// `name` callee respelled `to`, found by node so a quoted or commented spelling never takes
/// it, and a qualifier or turbofish stays as written; `label` names the fn in a parse refusal.
/// The result is built from the text the scan read, so a CRLF text yields its LF form's edit.
/// Panics when no `to` callee starts where the `name` callee did.
pub(crate) fn respell_first_callee(label: &str, text: &str, name: &str, to: &str) -> String {
    let scan = Scan::body(label, text);
    let callee = scan
        .paths(name)
        .filter(|p| p.is_callee())
        .first()
        .unwrap_or_else(|| panic!("{label}: no `{name}` call"));
    let span = callee.at();
    // The last identifier outside generic arguments and outside any `{}`, `()` or `[]` group
    // in them; a `->` inside them closes no `<`.
    let mut depth = 0usize;
    let mut groups = 0usize;
    let mut arrow = false;
    let mut last = None;
    for token in scan
        .tokens
        .iter()
        .filter(|t| span.start <= t.at.start && t.at.end <= span.end)
    {
        let spelled = &scan.text[token.at.clone()];
        match spelled {
            "{" | "(" | "[" if token.shape == Shape::Delim => groups += 1,
            "}" | ")" | "]" if token.shape == Shape::Delim => groups = groups.saturating_sub(1),
            _ if groups > 0 => {}
            "<" => depth += 1,
            ">" if !arrow => depth = depth.saturating_sub(1),
            _ if depth == 0 && token.shape == Shape::Ident => last = Some(token.at.clone()),
            _ => {}
        }
        arrow = spelled == "-" && token.shape == Shape::Joint;
    }
    let segment = callee.name();
    let ident = last
        .filter(|at| {
            let spelled = &scan.text[at.clone()];
            spelled.strip_prefix("r#").unwrap_or(spelled) == segment
        })
        .unwrap_or_else(|| {
            panic!(
                "{label}: no `{segment}` identifier ends the path `{}`",
                callee.src()
            )
        });
    let out = spliced(&open_text(&scan), ident, to);
    respelled_landed(label, span.start, name, to, &out);
    out
}

/// Panics unless a `to` callee starts in `out` at `start`, where the `name` callee was.
#[track_caller]
fn respelled_landed(label: &str, start: usize, name: &str, to: &str, out: &str) {
    let after = Scan::body(label, out);
    if after
        .paths(to)
        .filter(|p| p.is_callee() && p.at().start == start)
        .is_empty()
    {
        panic!("{label}: respelling `{name}` to `{to}` did not land: no `{to}` callee starts where the `{name}` callee did");
    }
}

/// The body of the first fn whose header starts at `head`, as the wiring pins read
/// it: CRLF normalised, whole comment lines dropped, all whitespace stripped, and a
/// comma directly before `)` dropped (rustfmt adds one when it breaks a call across
/// lines).
pub(crate) fn stripped_fn_body(src: &str, head: &str) -> Option<String> {
    let src = src.replace("\r\n", "\n");
    let start = src.find(head)?;
    let open = start + src[start..].find("{\n")? + 2;
    let close = open + src[open..].find("\n}\n")?;
    Some(stripped_code(&src[open..close]))
}

/// `stripped_fn_body`'s normalization of fn code: whole `//` lines dropped, whitespace
/// removed, and a comma directly before `)` dropped.
pub(crate) fn stripped_code(code: &str) -> String {
    let code: String = code
        .lines()
        .filter(|l| !l.trim_start().starts_with("//"))
        .collect();
    let stripped: String = code.split_whitespace().collect();
    stripped.replace(",)", ")")
}

/// The open text with the `then` and `else` blocks of the `if` on `cond` swapped.
pub(crate) fn then_else_swapped(scan: &Scan, open: &str, cond: &str) -> String {
    let arm = scan
        .nodes()
        .kind(Kind::If)
        .iter()
        .find(|i| i.cond().is_some_and(|c| c.is(cond)) && i.else_body().is_some())
        .expect("the arm");
    let then = arm.body().expect("a then block").at();
    let other = arm.else_body().expect("an else block").at();
    format!(
        "{}{}{}{}{}",
        &open[..then.start],
        &open[other.clone()],
        &open[then.end..other.start],
        &open[then],
        &open[other.end..]
    )
}

/// The open text of a one-fn scan: for `Scan::body`, its text without the `\n}` it appended;
/// for a text that does not end so (a one-line fn, an indented method's close read by
/// `Scan::of_fn` or `of_item`), without its final `}` and the whitespace before it.
pub(crate) fn open_text(scan: &Scan) -> String {
    let text = scan.text();
    text.strip_suffix("\n}")
        .or_else(|| text.strip_suffix('}').map(str::trim_end))
        .unwrap_or_else(|| panic!("{}: no closing brace", scan.label()))
        .to_string()
}

/// `check` holds on the open text of `scan` edited to `mutant` no longer, and names `clause`.
pub(crate) fn flips(
    check: &dyn Fn(&Scan) -> Result<(), String>,
    scan: &Scan,
    mutant: &str,
    what: &str,
    clause: &str,
) {
    let label = scan.label();
    assert_ne!(mutant, open_text(scan), "{label}: {what}");
    let got = check(&Scan::body(label, mutant)).expect_err(&format!("{label}: {what} must flip"));
    assert_eq!(got, clause, "{label}: {what}");
}

/// The first clause whose condition does not hold, by its name; `Ok` when every one holds.
pub(crate) fn first_failing(clauses: &[(bool, &str)]) -> Result<(), String> {
    match clauses.iter().find(|(held, _)| !held) {
        Some((_, clause)) => Err(clause.to_string()),
        None => Ok(()),
    }
}

/// `check` holds on the open text of `scan` edited to `mutant` too.
pub(crate) fn holds(
    check: &dyn Fn(&Scan) -> Result<(), String>,
    scan: &Scan,
    mutant: &str,
    what: &str,
) {
    let label = scan.label();
    assert_ne!(mutant, open_text(scan), "{label}: {what}");
    assert_eq!(check(&Scan::body(label, mutant)), Ok(()), "{label}: {what}");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tail followed by a line comment takes its `;` at the tail's own end.
    #[test]
    fn appended_closes_a_commented_tail() {
        let out = appended("t", "fn f() -> u8 {\n    a();\n    g() // tail", "b()");
        let last = Scan::body("t", &out)
            .stmts()
            .last()
            .map(|l| l.src().to_string());
        assert_eq!(last.as_deref(), Some("b();"), "{out}");
    }

    /// The first callee spelling of the name is respelled, never a quoted or commented one,
    /// and a body without the call panics naming the fn.
    #[test]
    fn respell_first_callee_takes_the_first_call() {
        let text = "fn f() {\n    // x::m(\n    let _ = \"m(\";\n    x::m(1);\n    m(2);";
        let out = respell_first_callee("f", text, "m", "n");
        assert_eq!(out, text.replacen("x::m(1)", "x::n(1)", 1));
        let missing = std::panic::catch_unwind(|| respell_first_callee("f", "fn f() {", "m", "n"))
            .expect_err("no call must panic");
        let why = missing.downcast_ref::<String>().map(String::as_str);
        assert_eq!(why, Some("f: no `m` call"));
    }

    /// A CRLF body yields the same edit as its LF form: offsets and text both come from the
    /// scan's reading.
    #[test]
    fn appended_and_respell_read_crlf_as_lf() {
        let lf = "fn f() -> u8 {\n    // m(\n    let _ = 1;\n    x::m(2)";
        let crlf = lf.replace('\n', "\r\n");
        assert_eq!(appended("t", &crlf, "b()"), appended("t", lf, "b()"));
        assert_eq!(
            appended("t", lf, "b()"),
            "fn f() -> u8 {\n    // m(\n    let _ = 1;\n    x::m(2);\nb();"
        );
        assert_eq!(
            respell_first_callee("t", &crlf, "m", "n"),
            respell_first_callee("t", lf, "m", "n")
        );
        assert_eq!(
            respell_first_callee("t", lf, "m", "n"),
            lf.replacen("x::m(2)", "x::n(2)", 1)
        );
    }

    /// The callee's final identifier is respelled, its qualifier and turbofish kept, a `->`
    /// inside the generic arguments included.
    #[test]
    fn respell_first_callee_keeps_qualifier_and_generics() {
        for (call, want) in [
            ("m(1)", "n(1)"),
            ("a::b::m(1)", "a::b::n(1)"),
            ("x::m::<u8>()", "x::n::<u8>()"),
            ("m::<fn() -> u8>(g)", "n::<fn() -> u8>(g)"),
            ("<T as Tr>::m(1)", "<T as Tr>::n(1)"),
            ("m::<{ A > B }>()", "n::<{ A > B }>()"),
            ("m::<{ A > m }>()", "n::<{ A > m }>()"),
            ("a::<{ A < B }>::m()", "a::<{ A < B }>::n()"),
            (
                "m::<[u8; { 1 > 0 } as usize]>()",
                "n::<[u8; { 1 > 0 } as usize]>()",
            ),
        ] {
            let text = format!("fn f() {{\n    {call};");
            let out = respell_first_callee("f", &text, "m", "n");
            assert_eq!(out, text.replacen(call, want, 1), "{call}");
        }
    }

    /// A raw callee is found under either spelling of its name, and both select one edit.
    #[test]
    fn respell_first_callee_reads_a_raw_name() {
        for (call, names, want) in [
            ("r#type()", ["r#type", "type"], "n()"),
            ("x::r#m()", ["x::r#m", "x::m"], "x::n()"),
        ] {
            let text = format!("fn f() {{\n    {call};");
            for name in names {
                let out = respell_first_callee("f", &text, name, "n");
                assert_eq!(out, text.replacen(call, want, 1), "{call} as {name}");
            }
        }
    }

    /// Each builder panics when its edit did not land as meant: the outputs below are the
    /// ones the builders gave before they anchored by token, ended `stmt`'s line, skipped
    /// groups in generic arguments, and kept a tail.
    #[test]
    fn builders_refuse_an_edit_that_did_not_land() {
        let attributed = "fn f() {\n    #[cfg(any())]\n    let x = g();\n    h(x);";
        let ahead = "fn f() {\n    #[cfg(any())]\n    s();\n    let x = g();\n    h(x);";
        let why = panic_text(|| prepended_landed("t", &Scan::body("t", attributed), "s();", ahead));
        assert_eq!(
            why,
            "t: prepended \"s();\" did not land: `# [ cfg ( any ( ) ) ]` sits between the `{` and it"
        );
        let swallowed = "fn f() { s(); // c a();";
        let why = panic_text(|| {
            prepended_landed(
                "t",
                &Scan::body("t", "fn f() { a();"),
                "s(); // c",
                swallowed,
            )
        });
        assert_eq!(
            why,
            "t: prepended \"s(); // c\" did not land: statement 2 reads nothing where `a ( ) ;` belongs"
        );
        let argument = "fn f() {\n    m::<{ A > n }>();";
        let why = panic_text(|| respelled_landed("t", 13, "m", "n", argument));
        assert_eq!(
            why,
            "t: respelling `m` to `n` did not land: no `n` callee starts where the `m` callee did"
        );
        let tail = "fn f() -> u8 {\n    a();\n    g()";
        let dropped = "fn f() -> u8 {\n    a();\nb();";
        let why = panic_text(|| appended_landed("t", &Scan::body("t", tail), "b()", dropped));
        assert_eq!(
            why,
            "t: appended \"b()\" did not land: statement 2 reads `b ( ) ;` where `g ( ) ;` belongs"
        );
    }

    /// A text without the `\n}` that `Scan::body` appends loses its final `}` and the
    /// whitespace before it; a `Scan::body` text round-trips exactly.
    #[test]
    fn open_text_drops_any_final_close() {
        let one_line = Scan::of_fn("t", "fn f() -> u8 { g() }\n", "f");
        assert_eq!(open_text(&one_line), "fn f() -> u8 { g()");
        let method = "impl S {\n    fn m(&self) {\n        g();\n    }\n}\n";
        let indented = Scan::of_fn("t", method, "m");
        assert_eq!(open_text(&indented), "fn m(&self) {\n        g();");
        for text in ["fn f() {\n    a();\n", "fn f() {\n    a();", "fn f() {"] {
            assert_eq!(open_text(&Scan::body("t", text)), text);
        }
    }

    /// The statement lands first by node: before a first statement on the `{` line, after a
    /// signature that spans lines, ahead of the first statement's attributes, just inside an
    /// empty body, and a CRLF body as its LF form.
    #[test]
    fn prepended_takes_the_first_statement_place() {
        let cases = [
            ("fn f() { g();\n    h();", "fn f() { s();\ng();\n    h();"),
            (
                "fn f() {\n    #[cfg(any())]\n    let x = g();\n    h(x);",
                "fn f() {\n    s();\n    #[cfg(any())]\n    let x = g();\n    h(x);",
            ),
            (
                "fn f(\n    a: u8,\n) -> u8 {\n    g();\n    a",
                "fn f(\n    a: u8,\n) -> u8 {\n    s();\n    g();\n    a",
            ),
            (
                "fn f() {\n    // {\n    g();",
                "fn f() {\n    // {\n    s();\n    g();",
            ),
            ("fn f() {\n", "fn f() {s();\n"),
        ];
        for (body, want) in cases {
            assert_eq!(prepended("t", body, "s();"), want, "{body:?}");
            let crlf = body.replace('\n', "\r\n");
            assert_eq!(prepended("t", &crlf, "s();"), want, "{crlf:?}");
            let first = Scan::body("t", want)
                .stmts()
                .first()
                .map(|n| n.src().to_string());
            assert_eq!(first.as_deref(), Some("s();"), "{want:?}");
        }
        let commented = prepended("t", "fn f() { a();", "s(); // c");
        assert_eq!(commented, "fn f() { s(); // c\na();");
    }

    #[test]
    fn prepended_keeps_inner_attributes_first() {
        let cases = [
            (
                "fn f() {\n    #![allow(x)]\n    g();",
                "fn f() {\n    #![allow(x)]\n    s();\n    g();",
            ),
            (
                "fn f() {\n    #![allow(x)]\n    #![cfg_attr(a, b(c))]\n    #[cfg(any())]\n    g();",
                "fn f() {\n    #![allow(x)]\n    #![cfg_attr(a, b(c))]\n    s();\n    #[cfg(any())]\n    g();",
            ),
            ("fn f() { #![allow(x)]", "fn f() { #![allow(x)]s();"),
        ];
        for (body, want) in cases {
            assert_eq!(prepended("t", body, "s();"), want, "{body:?}");
        }
    }

    #[test]
    fn appended_gives_an_item_tail_no_semicolon() {
        let out = appended("t", "fn f() {\n    fn inner() {}", "b()");
        assert_eq!(out, "fn f() {\n    fn inner() {}\nb();");
        let tail = appended("t", "fn f() {\n    g()", "b()");
        assert_eq!(tail, "fn f() {\n    g();\nb();");
    }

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

    /// A lifetime or label is Code whole, but after a tick proc-macro2 reads a literal
    /// first: a `(b|c)?r"` there opens a raw string where rustc reads a lifetime, so the
    /// quote that closed rustc's string opens one that never closes.
    #[test]
    fn lifetimes_are_code_whole() {
        assert_eq!(
            lex_rust(r#"stringify!('r"\"")"#).err().as_deref(),
            Some("unterminated string opened on line 1")
        );
        assert_eq!(
            lex_rust(&[r#"x('r"\""#, "fn planted() {}", r#"");"#].join("\n"))
                .err()
                .as_deref(),
            Some("unterminated string opened on line 3")
        );
        check(&[r#"x('br"x")"#], &["ccclllllc"]);
        check(&[r#"x('cr"x")"#], &["ccclllllc"]);
        check(&[r#"x('r#a"x")"#], &["cccccclllc"]);
        check(&[r#"x('r#r"\"")"#], &["ccccccllllc"]);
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
    fn matching_close_counts_only_code_braces() {
        let text = "fn f() { let s = \"}\"; /* } */ let c = '}'; { g(); } }";
        let lexed = lex_rust(text).unwrap();
        let open = text.find('{').unwrap();
        assert_eq!(lexed.matching_close(open), Some(text.len() - 1));
        assert_eq!(lexed.matching_close(text.len() - 1), None);
    }

    /// Each row is a header: its fn is indexed with the body's `{` at its trailing `{}`
    /// (a brace in the signature and a type macro before the body included), a declaration
    /// indexes only the fn after it, and a header with no body is a parse refusal.
    #[test]
    fn index_reads_each_header_syn_reads() {
        let mut wrong = Vec::new();
        for (text, want) in [
            ("fn f() -> ! {}", Ok(true)),
            (
                "fn f<T: Iterator<Item = u8>>(t: T) -> Vec<u8>\nwhere\n    T: Send,\n{}",
                Ok(true),
            ),
            ("fn f(_: [u8; 1 << 2]) {}", Ok(true)),
            ("fn f() -> impl Fn(u8) -> u8 {}", Ok(true)),
            ("fn f(s: &str /* { */, t: [u8; b\"{\".len()]) {}", Ok(true)),
            ("fn f(x: [u8; 2]);\nfn g() {}", Ok(false)),
            ("fn f<'a>(x: &'a u8) -> Foo<'a>;\nfn g() {}", Ok(false)),
            ("fn f(_: [u8; { 1 }]) {}", Ok(true)),
            ("fn f() -> Foo<{ 1 }> {}", Ok(true)),
            ("fn f() -> ty! {\n    u8\n}\n{}", Ok(true)),
            ("fn f() -> m!{u8} {}", Ok(true)),
            ("fn f() -> ty ! {\n    u8\n}\n{}", Ok(true)),
            ("fn f() -> ty /* c */ ! {\n    u8\n}\n{}", Ok(true)),
            ("fn f() -> ty\n! {\n    u8\n}\n{}", Ok(true)),
            ("fn f() -> ty // c\n    ! {\n    u8\n}\n{}", Ok(true)),
            ("fn f() -> m::ret ! { () }\n{}", Ok(true)),
            ("fn f() -> r#ret ! { () }\n{}", Ok(true)),
            ("fn f() -> r#mut ! { () }\n{}", Ok(true)),
            ("fn f() ->! {}", Ok(true)),
            ("fn f() -> &'static ! {}", Ok(true)),
            ("fn f() -> &'static !{}", Ok(true)),
            ("fn f<'a>() -> &'a ! {}", Ok(true)),
            ("fn f<'a>() -> &'a mut ! {}", Ok(true)),
            ("fn f() -> &mut ! {}", Ok(true)),
            ("fn f() -> *const ! {}", Ok(true)),
            ("fn f() -> *mut ! {}", Ok(true)),
            ("fn f<'r#a>() -> &'r#a ! {}", Ok(true)),
            ("fn f<'r#a>() -> &'r#a !{}", Ok(true)),
            ("fn f() -> &! {}", Ok(true)),
            ("fn f() -> ! /* c */ {}", Ok(true)),
            ("fn f<T>() -> ! where T: Send {}", Ok(true)),
            (
                "fn f()",
                Err(
                    "x.rs: at end of text (line 1): unexpected end of input, expected curly braces",
                ),
            ),
        ] {
            let got = index_of(text)
                .map(|indexed| {
                    let fns = indexed.fns().iter();
                    fns.map(|item| (item.name.clone(), item.open))
                        .collect::<Vec<_>>()
                })
                .map_err(|e| format!("x.rs: {e}"));
            let want = want
                .map(|body| vec![(if body { "f" } else { "g" }.to_string(), text.len() - 2)])
                .map_err(str::to_string);
            if got != want {
                wrong.push(format!("{text:?}: {got:?}"));
            }
        }
        assert_eq!(wrong, Vec::<String>::new());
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
            ("fn f() {\n    g(x", "unclosed `(` opened on line 2"),
            ("a\n)", "unmatched `)` on line 2"),
            ("f(]", "unmatched `]` on line 1"),
            ("a\nx \\ y", "unreadable text on line 2"),
        ] {
            let got = lex_rust(text).err();
            if got.as_deref() != Some(want) {
                wrong.push(format!("{text:?}: {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Each decoy is read differently by a lexer that mishandles the construct its comment
    /// names, so its target line's start class pins that construct's reading.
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

    /// String tokens decode whole wherever they sit, macro input included; byte strings,
    /// chars and a doc comment's text hold none.
    #[test]
    fn str_lits_hold_every_string_token_decoded() {
        let text = r##"fn f() { m!("x""push"); let r = r#"a"b"#; let s = "pu\x73h"x; let b = b"no"; let c = 'n'; }"##;
        let lexed = lex_rust(text).unwrap();
        let got: Vec<(&str, &str, &str)> = lexed
            .str_lits()
            .iter()
            .map(|lit| {
                (
                    &text[lit.at.clone()],
                    lit.value.as_str(),
                    lit.suffix.as_str(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("\"x\"", "x", ""),
                ("\"push\"", "push", ""),
                ("r#\"a\"b\"#", "a\"b", ""),
                ("\"pu\\x73h\"x", "push", "x"),
            ]
        );
        for doc in ["///push\nfn f() {}", "/**push*/\nfn f() {}"] {
            let lexed = lex_rust(doc).unwrap();
            assert!(
                lexed.str_lits().is_empty(),
                "{doc:?}: {:?}",
                lexed.str_lits()
            );
            assert_eq!(lexed.class(3), Lex::Comment, "{doc:?}");
        }
    }

    fn panic_text<T>(run: impl FnOnce() -> T) -> String {
        let Err(payload) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)) else {
            panic!("expected a panic")
        };
        payload
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| payload.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_default()
    }

    /// The literal-marker control: `answer` reads the same when a plain and a raw multi-line
    /// string literal spelling `marker` sit ahead of `body`, while `search`, the text search
    /// the answer stands for, changes on them (the decoy is live).
    #[track_caller]
    fn decoy<A: PartialEq + std::fmt::Debug, S: PartialEq + std::fmt::Debug>(
        body: &str,
        marker: &str,
        answer: impl Fn(&Scan) -> A,
        search: impl Fn(&str) -> S,
    ) {
        let quoted = marker.replace('\\', "\\\\").replace('"', "\\\"");
        let dirty =
            format!("    let _ = \"\n{quoted}\n\";\n    let _ = r#\"\n{marker}\n\"#;\n{body}");
        decoy_in(body, &dirty, answer, search);
    }

    /// `decoy` over a hand-placed `dirty` twin of `clean`, so the literals can sit between
    /// the nodes the answer reads.
    #[track_caller]
    fn decoy_in<A: PartialEq + std::fmt::Debug, S: PartialEq + std::fmt::Debug>(
        clean: &str,
        dirty: &str,
        answer: impl Fn(&Scan) -> A,
        search: impl Fn(&str) -> S,
    ) {
        let (clean, dirty) = (
            format!("fn t() {{\n{clean}\n}}\n"),
            format!("fn t() {{\n{dirty}\n}}\n"),
        );
        assert_eq!(
            answer(&Scan::file("decoyed", &dirty)),
            answer(&Scan::file("clean", &clean)),
            "the literals moved the answer:\n{dirty}"
        );
        assert_ne!(
            search(&dirty),
            search(&clean),
            "the decoy is not live:\n{dirty}"
        );
    }

    #[test]
    fn literal_decoys_move_no_answer() {
        // calls
        decoy(
            "    evict(x);",
            "evict(y); evict(z);",
            |s| s.calls("evict").len(),
            |t| t.matches("evict(").count(),
        );
        // methods
        decoy(
            "    x.send(a);",
            "y.send(b);",
            |s| s.methods("send").len(),
            |t| t.matches(".send(").count(),
        );
        // macros
        decoy(
            "    m!(x);",
            "m!(y);",
            |s| s.macros("m").len(),
            |t| t.matches("m!(").count(),
        );
        // paths: callee and value uses, is_callee
        decoy(
            "    f(x);\n    g.map(f);",
            "f(y); h.map(f);",
            |s| {
                let f = s.paths("f");
                (f.len(), f.filter(|p| p.is_callee()).len())
            },
            |t| t.matches("map(f)").count(),
        );
        // lits
        decoy(
            "    send(\"push\");",
            "\"push\"",
            |s| s.lits().filter(|l| l.value() == Some("push")).len(),
            |t| t.matches("\"push\"").count(),
        );
        // kind counts: Try, Await
        decoy(
            "    f().await?;",
            "g().await?;",
            |s| {
                let nodes = s.nodes();
                (nodes.kind(Kind::Try).len(), nodes.kind(Kind::Await).len())
            },
            |t| (t.matches('?').count(), t.matches(".await").count()),
        );
        // ordered
        decoy(
            "    b();\n    a();",
            "a(); b();",
            |s| s.ordered(&[&s.calls("a"), &s.calls("b")]),
            |t| t.find("a(") < t.find("b("),
        );
        // after / before / within / in_range, the literals between f and h
        decoy_in(
            "    let r = f();\n    g(r);\n    h();",
            "    let r = f();\n    let _ = \"g(); g();\";\n    let _ = r#\"g(); g();\"#;\n    g(r);\n    h();",
            |s| {
                let (f, h) = (s.calls("f").expect_one(), s.calls("h").expect_one());
                let t = s.nodes().kind(Kind::Fn).expect_one();
                let g = s.calls("g");
                (
                    g.after(&f).before(&h).len(),
                    g.within(&t).len(),
                    g.in_range(f.at().end..h.at().start).len(),
                )
            },
            |t| {
                t[t.find("f(").unwrap()..t.find("h(").unwrap()]
                    .matches("g(")
                    .count()
            },
        );
        // args / arg / last_arg / is / args_are
        decoy(
            "    f(a, &b);",
            "f(&c, d);",
            |s| {
                let f = s.calls("f").expect_one();
                (
                    f.args().len(),
                    f.arg(1).is_some_and(|a| a.is("&b")),
                    f.last_arg().is_some_and(|a| a.is("d")),
                    f.args_are(&["&c", "d"]),
                )
            },
            |t| t.contains("f(&c, d)"),
        );
        // elems / elem
        decoy(
            "    let t = (false, x);\n    let a = [p, q];",
            "(true, y)",
            |s| {
                let t = s.nodes().kind(Kind::Tuple).expect_one();
                let a = s.nodes().kind(Kind::Array).expect_one();
                (
                    t.elems().len(),
                    t.elem(0).is_some_and(|e| e.is("true")),
                    a.elem(1).is_some_and(|e| e.is("q")),
                )
            },
            |t| t.contains("(true"),
        );
        // fields / field
        decoy(
            "    let s = S { squash: m, x };",
            "S { squash: squash_message }",
            |s| {
                let st = s.nodes().kind(Kind::Struct).expect_one();
                (
                    st.fields().len(),
                    st.field("squash").is_some_and(|v| v.is("squash_message")),
                    st.field("x").is_some_and(|v| v.is("x")),
                )
            },
            |t| t.contains("squash: squash_message"),
        );
        // lhs / rhs
        decoy(
            "    let c = a && b;",
            "x && y",
            |s| {
                let b = s.nodes().kind(Kind::Binary).expect_one();
                (
                    b.lhs().is_some_and(|l| l.is("x")),
                    b.rhs().is_some_and(|r| r.is("b")),
                )
            },
            |t| t.contains("x &&"),
        );
        // value / suffix
        decoy(
            "    a(\"push\");\n    b(\"y\"x);",
            "\"push\" \"y\"x",
            |s| {
                let lits = s.lits();
                (
                    lits.filter(|l| l.value() == Some("push")).len(),
                    lits.filter(|l| l.suffix() == "x").len(),
                )
            },
            |t| t.matches("\"y\"x").count(),
        );
        // chain, the literal inside the chained call
        decoy_in(
            "    f(x).await.map_err(g)?;",
            "    f(\".await.map_err(h)?\").await.map_err(g)?;",
            |s| {
                let f = s.calls("f").expect_one();
                let mapped = f.chain()[1].arg(0).map(|g| g.text());
                (f.chain_names(), mapped)
            },
            |t| t.matches(".map_err(").count(),
        );
        // stmt / prev / next / stmts
        decoy(
            "    attempt().await;\n    evict();",
            "evict();\nattempt().await;",
            |s| {
                let evict = s.calls("evict").expect_one().stmt().unwrap();
                let body = s.nodes().kind(Kind::Fn).expect_one().stmts();
                (
                    evict.prev().map(|p| p.text()),
                    evict.next().is_none(),
                    body.filter(|n| n.kind() == Kind::Stmt).len(),
                )
            },
            |t| t.find("attempt().await;") < t.find("evict();"),
        );
        // pat / cond / body / expr
        decoy(
            "    if let Some(r) = load() {\n        use_it(r);\n    }",
            "if let Some(q) = other() {",
            |s| {
                let i = s.nodes().kind(Kind::If).expect_one();
                let c = i.cond().unwrap();
                (
                    c.pat(),
                    c.expr().map(|e| e.text()),
                    i.body().map(|b| b.stmts().len()),
                )
            },
            |t| t.contains("if let Some(q)"),
        );
        // is_named
        decoy(
            "    crate::forge::timed_out_write(e);",
            "rewrite(e); xforge::timed_out_write(e);",
            |s| {
                s.nodes()
                    .filter(|n| n.is_named("forge::timed_out_write"))
                    .len()
            },
            |t| t.matches("forge::timed_out_write").count(),
        );
        // tier-1 descent
        decoy(
            "    let m = format!(\"{}\", f(x));",
            "format!(\"{}\", f(y))",
            |s| {
                let f = s.calls("f").expect_one();
                let args = s.macros("format").expect_one().args().len();
                (f.seen(), f.in_macro().map(str::to_string), args)
            },
            |t| t.matches("f(").count(),
        );
        // idents
        decoy(
            "    evict(x);",
            "evict(y); evict(z);",
            |s| s.idents("evict").len(),
            |t| t.matches("evict").count(),
        );
        // of_item over the index entry
        decoy(
            "    evict(x);",
            "evict(y);",
            |s| {
                let indexed = index("t", s.text());
                let scan = Scan::of_item("t", &indexed, &indexed.fns()[0]);
                scan.calls("evict").len()
            },
            |t| t.matches("evict(").count(),
        );
        // format captures
        decoy(
            "    let m = format!(\"{name}\");",
            "{name}",
            |s| {
                let name = s.paths("name").expect_one();
                (name.seen(), name.text())
            },
            |t| t.matches("{name}").count(),
        );
        // tier-2 blocks
        decoy(
            "    tokio::select! { r = rx => { handle(r); } }",
            "{ handle(q); }",
            |s| {
                let handle = s.calls("handle").expect_one();
                (handle.seen(), handle.stmt().map(|st| st.text()))
            },
            |t| t.matches("handle(").count(),
        );
        // tier-2 descent
        decoy(
            "    let j = json!({\"k\": f(x).await?});",
            "json!({\"k\": f(y).await?})",
            |s| {
                let f = s.calls("f").expect_one();
                let k = s.lits().filter(|l| l.value() == Some("k")).len();
                (f.seen(), s.nodes().kind(Kind::Try).len(), k)
            },
            |t| t.matches(".await?").count(),
        );
    }

    /// `value()` resolves escapes, `\`-newline continuations and raw forms; a suffixed
    /// literal has its suffix and no value.
    #[test]
    fn values_decode_every_spelling() {
        let bs = '\\';
        let text = format!(
            "fn t() {{\n    a(\"pu{bs}x73h\");\n    b(\"{bs}u{{70}}ush\");\n    c(\"pu{bs}\n        sh\");\n    d(r#\"push\"#);\n    e(\"push\"x);\n    f(1u8);\n}}\n"
        );
        let scan = Scan::file("t", &text);
        let got: Vec<_> = scan
            .lits()
            .iter()
            .map(|l| (l.value(), l.suffix()))
            .collect();
        assert_eq!(
            got,
            [
                (Some("push"), ""),
                (Some("push"), ""),
                (Some("push"), ""),
                (Some("push"), ""),
                (None, "x"),
            ]
        );
        let number = scan.nodes().kind(Kind::Lit).last().unwrap();
        assert_eq!((number.value(), number.suffix()), (None, "u8"));
    }

    /// `of_fn` reads a fn's raw text, comments kept, where `Scan::body` reads a carve with
    /// its appended close; a text edit of the carve is a new scan.
    #[test]
    fn body_scans_read_a_carve_and_its_edits() {
        let source = include_str!("source_scan.rs");
        let carved =
            crate::github::repo_meta::tests::wiring_body_in("source_scan.rs", source, "carve");
        let scan = Scan::of_fn("source_scan.rs", source, "carve");
        assert_eq!(scan.label(), "source_scan.rs: carve");
        assert!(scan.text().starts_with("fn carve(") && scan.text().ends_with("\n}"));
        assert!(scan.text().contains("// Marker searches read this text"));
        assert!(!carved.contains("// Marker searches"));
        assert_eq!(scan.calls("index_of").len(), 1);
        let last = scan.stmts().last().unwrap();
        assert_eq!(last.src(), "Ok(lines.join(\"\\n\"))");
        assert!(!last.has_semi());
        assert_eq!(&scan.text()[last.at().end..], "\n}");
        let body = Scan::body("carve", &carved);
        assert_eq!(body.text(), format!("{carved}\n}}"));
        assert_eq!(body.stmts().len(), scan.stmts().len());
        let edited = Scan::body("edited", &carved.replace("index_of(", "index("));
        assert!(edited.calls("index_of").is_empty());
        assert_eq!(edited.calls("index").len(), 1);
    }
    #[test]
    fn body_scans_read_await_in_a_carve_that_lost_its_async() {
        let carved = fn_text(
            "x.rs",
            "pub(crate) async fn f() {\n    g().await?;\n}\n",
            "f",
        );
        assert_eq!(carved, "fn f() {\n    g().await?;");
        let scan = Scan::body("f", &carved);
        assert_eq!(scan.calls("g").expect_one().chain_names(), ["await", "?"]);
    }

    #[test]
    fn range_of_spans_a_multi_token_expression_exactly() {
        let scan = Scan::file("t", "fn t() {\n    let v = a.b(c,\n        d)?;\n}\n");
        let syn::Item::Fn(item) = &scan.ast().items[0] else {
            panic!("no fn")
        };
        let syn::Stmt::Local(local) = &item.block.stmts[0] else {
            panic!("no let")
        };
        let range = scan.range_of(&local.init.as_ref().unwrap().expr);
        assert_eq!(&scan.text()[range.clone()], "a.b(c,\n        d)?");
        let back = scan.nodes().in_range(range).kind(Kind::Try).expect_one();
        assert_eq!(back.text(), tokens("a.b(c, d)?"));
    }

    #[test]
    fn token_shape_nodes_refuse_structure_naming_their_macro() {
        let scan = Scan::file("t", "fn t() {\n    json!({\"k\": f(x).await?});\n}\n");
        let f = scan.calls("f").expect_one();
        assert_eq!(f.seen(), Seen::MacroTokens);
        assert_eq!(f.in_macro(), Some("json"));
        for query in [
            panic_text(|| f.chain()),
            panic_text(|| f.stmt()),
            panic_text(|| f.receiver()),
            panic_text(|| f.stmts()),
        ] {
            assert!(
                query.starts_with("t: ") && query.contains("`json!`"),
                "{query}"
            );
        }
        let json = scan.macros("json").expect_one();
        let msg = panic_text(|| json.args());
        assert!(msg.contains("token shape"), "{msg}");
        // an argument that parses is walked as an expression and answers
        let x = f.arg(0).unwrap();
        assert!(x.is("x"));
        assert_eq!(x.parent(), Some(f));
        assert_eq!(x.stmt().map(|s| s.kind()), Some(Kind::Stmt));
        // the postfix nodes start where the call starts
        for postfix in [Kind::Await, Kind::Try] {
            let node = scan.nodes().kind(postfix).expect_one();
            assert_eq!(node.at().start, f.at().start, "{node:?}");
        }
        let stringify = Scan::file("t", "fn t() {\n    stringify!(f(x));\n}\n");
        assert!(stringify.calls("f").is_empty());
        let msg = panic_text(|| stringify.macros("stringify").expect_one().args());
        assert!(msg.contains("never read"), "{msg}");
        // a token-shape argument that parses as no expression is one Tokens node, its
        // tokens read by shape under it
        let tokens = Scan::file("t", "fn t() {\n    json!({\"k\": f(a => g(x))});\n}\n");
        let arg = tokens.calls("f").expect_one().args().expect_one();
        assert_eq!((arg.kind(), arg.src()), (Kind::Tokens, "a => g(x)"));
        let g = tokens.calls("g").expect_one();
        assert_eq!((g.parent(), g.seen()), (Some(arg), Seen::MacroTokens));
        assert_eq!(tokens.calls("g").within(&arg).len(), 1);
        let msg = panic_text(|| g.chain());
        assert!(msg.starts_with("t: ") && msg.contains("`json!`"), "{msg}");
    }

    #[test]
    fn names_match_whole_trailing_segments() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    rewrite(a);\n    mr_checkout_source(b);\n    xforge::f(c);\n    crate::forge::timed_out_write(d);\n    Vec::<u8>::with_capacity(1);\n}\n",
        );
        assert!(scan.calls("write").is_empty());
        assert!(scan.calls("checkout_source").is_empty());
        assert!(scan.calls("forge::f").is_empty());
        for name in [
            "timed_out_write",
            "forge::timed_out_write",
            "crate::forge::timed_out_write",
        ] {
            assert_eq!(scan.calls(name).len(), 1, "{name}");
        }
        assert_eq!(scan.calls("Vec::with_capacity").len(), 1);
        let write = scan.calls("timed_out_write").expect_one();
        assert!(write.is_named("forge::timed_out_write") && !write.is_named("out_write"));
        assert_eq!(scan.nodes().named("f").len(), 2);
        let prefixed = scan.nodes().filter(|n| n.name().starts_with("timed_"));
        assert_eq!(prefixed.len(), 2);
    }

    #[test]
    fn reach_selects_calls_and_method_calls_by_raw_suffix() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    f(1);\n    a::f(2);\n    xf(3);\n    y.f(4);\n    f!(5);\n    let g = f;\n    h(f);\n}\n",
        );
        let srcs: Vec<&str> = scan.reach("f").iter().map(|n| n.src()).collect();
        assert_eq!(srcs, ["f(1)", "a::f(2)", "xf(3)", "y.f(4)"]);
        assert_eq!(scan.reach("").len(), 5);
        // the control: admitting macros as well must change both counts
        let with_macros = |name: &str| {
            scan.nodes()
                .filter(|n| {
                    matches!(n.kind(), Kind::Call | Kind::MethodCall | Kind::Macro)
                        && n.name().ends_with(name)
                })
                .len()
        };
        assert_ne!(with_macros("f"), scan.reach("f").len());
        assert_ne!(with_macros(""), scan.reach("").len());
    }

    /// A production cut's dangling attributes are dropped (a doc comment ahead of the last
    /// included), the index marks the file's own fns, and a file scan holds one Fn node per
    /// fn item with its name.
    #[test]
    fn file_scans_drop_a_dangling_attribute_and_hold_each_fn() {
        let source = "fn a() {}\nfn r#b() {\n    fn inner() {}\n}\n#[cfg(test)]";
        let fns: Vec<(String, bool)> = index("x.rs", source)
            .fns()
            .iter()
            .map(|f| (f.name.clone(), f.top_level))
            .collect();
        assert_eq!(
            fns,
            [
                ("a".to_string(), true),
                ("b".to_string(), true),
                ("inner".to_string(), false)
            ]
        );
        let doc = "fn a() {}\n/// doc\n#[cfg(test)]";
        assert_eq!(index("x.rs", doc).fns().len(), 1);
        assert_eq!(Scan::file("x.rs", doc).nodes().kind(Kind::Fn).len(), 1);
        let scan = Scan::file("x.rs", source);
        let fns = scan.nodes().kind(Kind::Fn);
        assert_eq!(
            fns.iter().map(|f| f.name()).collect::<Vec<_>>(),
            ["a", "b", "inner"]
        );
        assert_eq!(fns.filter(|f| f.parent().is_none()).len(), 2);
        let inner = fns.named("inner").expect_one();
        assert_eq!(inner.stmt().map(|s| s.expr()), Some(None));
    }

    #[test]
    fn paths_join_segments_while_text_spaces_every_token() {
        let scan = Scan::file("t", "fn t() {\n    a::b(r#x);\n}\n");
        let path = scan.paths("b").expect_one();
        assert_eq!(
            (path.path(), path.name(), path.text()),
            ("a::b", "b", "a :: b".to_string())
        );
        let call = scan.calls("a::b").expect_one();
        assert_eq!(call.text(), "a :: b ( r#x )");
        let x = scan.paths("x").expect_one();
        assert_eq!((x.path(), x.src()), ("x", "r#x"));
    }

    /// Canonical text spaces every token, and a run of joint punctuation spelling one of
    /// Rust's multi-char operators is one token, never split across a node's edge.
    #[test]
    fn is_compares_tokens_whatever_the_layout() {
        assert_eq!(tokens("x?.y"), "x ? . y");
        assert_eq!(tokens("x?.y"), tokens("x ? . y"));
        assert_eq!(tokens("a::b"), tokens("a :: b"));
        assert_eq!(tokens("/// doc\nf(\"a  b\")"), "f ( \"a  b\" )");
        for (code, want) in [
            ("a && b", "a && b"),
            ("a & &b", "a & & b"),
            ("a::b", "a :: b"),
            ("x..=y", "x ..= y"),
            ("a||b", "a || b"),
            ("|x| x", "| x | x"),
            ("x >>= 1", "x >>= 1"),
            ("f(x)?;", "f ( x ) ? ;"),
            ("&&&x", "&& & x"),
        ] {
            assert_eq!(tokens(code), want, "{code}");
        }
        assert_ne!(tokens("a && b"), tokens("a & & b"));
        let scan = Scan::file(
            "t",
            "fn t() {\n    let v = x?.y;\n    let w = a :: b;\n    let r = &&z;\n}\n",
        );
        assert!(scan.nodes().kind(Kind::Field).expect_one().is("x ? . y"));
        let ab = scan.paths("a::b").expect_one();
        assert!(ab.is("a::b") && !ab.is("a::c"));
        let refs: Vec<String> = scan
            .nodes()
            .kind(Kind::Reference)
            .iter()
            .map(|r| r.text())
            .collect();
        assert_eq!(refs, ["&& z", "& z"]);
    }
    #[test]
    fn postfix_nodes_start_at_their_receiver_and_tie_with_it() {
        let scan = Scan::file("t", "fn t() {\n    a();\n    x.f().await?;\n    b();\n}\n");
        let x = scan.paths("x").expect_one();
        let call = scan.methods("f").expect_one();
        let wait = scan.nodes().kind(Kind::Await).expect_one();
        let tried = scan.nodes().kind(Kind::Try).expect_one();
        for postfix in [call, wait, tried] {
            assert_eq!(postfix.at().start, x.at().start, "{postfix:?}");
        }
        assert_eq!(call.receiver(), Some(x));
        assert!(scan.nodes().kind(Kind::Await).after(&call).is_empty());
        assert!(scan.nodes().kind(Kind::Await).within(&call).is_empty());
        assert_eq!(
            scan.nodes()
                .kind(Kind::MethodCall)
                .within(&wait)
                .expect_one(),
            call
        );
        assert!(!scan.ordered(&[&scan.paths("x"), &scan.methods("f")]));
        let (a, b) = (scan.calls("a").expect_one(), scan.calls("b").expect_one());
        assert_eq!(scan.calls("b").after(&a).len(), 1);
        assert!(scan.calls("a").after(&b).is_empty());
        assert_eq!(scan.calls("a").before(&b).len(), 1);
        assert!(scan.calls("b").before(&a).is_empty());
        assert!(scan.calls("a").within(&a).is_empty());
        assert_eq!(scan.calls("a").in_range(a.at()).expect_one(), a);
        assert!(scan
            .calls("a")
            .in_range(a.at().start + 1..a.at().end)
            .is_empty());
        assert!(scan.ordered(&[&scan.calls("a"), &scan.methods("f"), &scan.calls("b")]));
        assert!(!scan.ordered(&[&scan.calls("b"), &scan.calls("a")]));
        assert!(!scan.ordered(&[&scan.calls("a"), &scan.calls("missing")]));
    }

    #[test]
    fn statements_take_their_semicolons() {
        let scan = Scan::body(
            "t",
            "fn t() {\n    let a = f();\n    let b;\n    g(a);\n    m!(a);\n    h(a)",
        );
        let stmts = scan.stmts();
        let got: Vec<_> = stmts
            .iter()
            .map(|n| (n.kind(), n.src(), n.has_semi()))
            .collect();
        assert_eq!(
            got,
            [
                (Kind::Local, "let a = f();", true),
                (Kind::Local, "let b;", true),
                (Kind::Stmt, "g(a);", true),
                (Kind::Stmt, "m!(a);", true),
                (Kind::Stmt, "h(a)", false),
            ]
        );
        let first = stmts.first().unwrap();
        assert_eq!(first.expr().map(|e| e.src()), Some("f()"));
        assert_eq!(first.pat().as_deref(), Some("a"));
        assert!(first.prev().is_none());
        assert_eq!(first.next(), stmts.iter().nth(1));
        assert_eq!(
            stmts.iter().nth(2).unwrap().expr().map(|e| e.src()),
            Some("g(a)")
        );
        let mac = stmts.iter().nth(3).unwrap().expr().unwrap();
        assert_eq!(mac.kind(), Kind::Macro);
        assert!(stmts.last().unwrap().next().is_none());
        let msg = panic_text(|| scan.calls("g").expect_one().has_semi());
        assert!(
            msg.contains("Call") && msg.contains("no statement"),
            "{msg}"
        );
    }

    #[test]
    fn parents_follow_ownership() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    if c {\n        let v = [p, q];\n        format!(\"{}\", r);\n    } else {\n    }\n}\n",
        );
        let f = scan.nodes().kind(Kind::Fn).expect_one();
        let body = f.body().unwrap();
        assert_eq!((body.kind(), body.parent()), (Kind::Block, Some(f)));
        let stmt = body.stmts().expect_one();
        assert_eq!(stmt.parent(), Some(body));
        let branch = stmt.expr().unwrap();
        assert_eq!(branch.kind(), Kind::If);
        assert!(branch.cond().unwrap().is("c"));
        let then = branch.body().unwrap();
        assert_eq!(then.parent(), Some(branch));
        assert_eq!(then.stmts().first().unwrap().parent(), Some(then));
        let otherwise = branch.else_body().unwrap();
        assert_eq!(
            (otherwise.kind(), otherwise.parent()),
            (Kind::Block, Some(branch))
        );
        let array = scan.nodes().kind(Kind::Array).expect_one();
        let p = scan.paths("p").expect_one();
        assert_eq!((p.parent(), array.elem(0)), (Some(array), Some(p)));
        let format = scan.macros("format").expect_one();
        let r = scan.paths("r").expect_one();
        assert_eq!((r.parent(), format.last_arg()), (Some(format), Some(r)));
        assert_eq!((r.seen(), format.seen()), (Seen::MacroExprs, Seen::Code));
        assert_eq!(r.stmt(), then.stmts().last());
    }

    #[test]
    fn receivers_see_through_parentheses() {
        let scan = Scan::file("t", "fn t() {\n    (a.b()).c();\n    ((x)).y();\n}\n");
        let b = scan.methods("b").expect_one();
        assert_eq!(scan.methods("c").expect_one().receiver(), Some(b));
        let x = scan.paths("x").expect_one();
        assert_eq!(scan.methods("y").expect_one().receiver(), Some(x));
        assert_eq!(b.chain_names(), ["c"]);
    }

    #[test]
    fn paths_count_callees_and_values_alike() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    f(x);\n    let g = y.map(f);\n    w(LandedWrite::Posted);\n    w(LandedWrite::Posted(1));\n}\n",
        );
        let f = scan.paths("f");
        assert_eq!(f.len(), 2);
        assert_eq!(f.filter(|p| p.is_callee()).len(), 1);
        let value = f.filter(|p| !p.is_callee()).expect_one();
        assert_eq!(value.parent().map(|n| n.kind()), Some(Kind::MethodCall));
        assert_eq!(scan.paths("LandedWrite::Posted").len(), 2);
        assert_eq!(scan.calls("Posted").len(), 1);
    }

    /// `if let` / `while let` conditions are Let nodes carrying their pattern; a pattern's
    /// only nodes are its literals, and an arm's guard is walked as an expression.
    #[test]
    fn patterns_read_as_token_text() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    if let Some(a) = f() {}\n    while let Ok(b) = g() {}\n    match h() {\n        \"GitLab\" => {}\n        Some(c) if c > 1 => {}\n        _ => {}\n    }\n    for p in q {}\n    let Some(z) = w else {\n        return;\n    };\n}\n",
        );
        let lets = scan.nodes().kind(Kind::Let);
        let pats: Vec<_> = lets.iter().map(|l| l.pat()).collect();
        assert_eq!(pats, [Some(tokens("Some(a)")), Some(tokens("Ok(b)"))]);
        assert!(lets.first().unwrap().expr().unwrap().is("f()"));
        let w = scan.nodes().kind(Kind::While).expect_one();
        assert_eq!(w.cond().map(|c| c.kind()), Some(Kind::Let));
        let arms = scan.nodes().kind(Kind::Arm);
        let gitlab = arms.filter(|a| a.pat() == Some(tokens("\"GitLab\"")));
        assert_eq!(
            gitlab.expect_one().body().map(|b| b.kind()),
            Some(Kind::Block)
        );
        assert_eq!(arms.iter().nth(1).unwrap().pat(), Some(tokens("Some(c)")));
        assert!(scan.nodes().kind(Kind::Binary).expect_one().is("c > 1"));
        assert_eq!(scan.lits().expect_one().value(), Some("GitLab"));
        assert!(scan.calls("Some").is_empty());
        let for_loop = scan.nodes().kind(Kind::ForLoop).expect_one();
        assert_eq!(for_loop.pat().as_deref(), Some("p"));
        assert!(for_loop.expr().unwrap().is("q"));
        let local = scan.nodes().kind(Kind::Local).expect_one();
        assert_eq!(local.else_body().map(|b| b.kind()), Some(Kind::Block));
        let matched = scan.nodes().kind(Kind::Match).expect_one();
        assert!(matched.expr().unwrap().is("h()"));
    }

    #[test]
    fn struct_literals_in_token_shape_input_are_paths() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    tokio::select! {\n        r = rx.recv() => S { a: 1 },\n    }\n}\n",
        );
        let s = scan.paths("S").expect_one();
        assert_eq!(
            (s.seen(), s.in_macro()),
            (Seen::MacroTokens, Some("select"))
        );
        assert!(scan.nodes().kind(Kind::Struct).is_empty());
        assert_eq!(scan.macros("tokio::select").expect_one().name(), "select");
        assert_eq!(scan.methods("recv").expect_one().seen(), Seen::MacroTokens);
    }

    #[test]
    fn patterns_in_macro_input_fall_to_token_shape() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    let a = matches!(e, Some(_));\n    let b = matches!(e, Some(x) if x > 1);\n    let c = cfg!(windows);\n}\n",
        );
        let some: Vec<_> = scan.calls("Some").iter().map(|c| c.seen()).collect();
        assert_eq!(some, [Seen::MacroTokens, Seen::MacroTokens]);
        assert_eq!(scan.paths("windows").expect_one().seen(), Seen::MacroExprs);
    }

    #[test]
    fn lits_never_hold_doc_comment_text() {
        let scan = Scan::file(
            "t",
            "/// push\nfn t() {\n    /** push */\n    let a = 1;\n    json!({\n        /// push\n        \"k\": 1,\n        /** push */\n        \"j\": 2\n    });\n}\n",
        );
        let lits: Vec<_> = scan.lits().iter().map(|l| (l.value(), l.seen())).collect();
        assert_eq!(
            lits,
            [
                (Some("k"), Seen::MacroTokens),
                (Some("j"), Seen::MacroTokens)
            ]
        );
    }

    #[test]
    fn token_shape_reads_no_call_after_a_keyword() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    m! { return (x); if (a) {} for p in (xs) {} }\n}\n",
        );
        assert!(scan.nodes().kind(Kind::Call).is_empty());
        let paths: Vec<_> = scan
            .nodes()
            .kind(Kind::Path)
            .iter()
            .map(|p| (p.path(), p.seen()))
            .collect();
        let tier2 = Seen::MacroTokens;
        assert_eq!(
            paths,
            [("x", tier2), ("a", tier2), ("p", tier2), ("xs", tier2)]
        );
    }

    #[test]
    fn crlf_input_reads_as_its_lf_form() {
        let scan = Scan::file("t", "fn t() {\r\n    f(x);\r\n}\r\n");
        assert_eq!(scan.text(), "fn t() {\n    f(x);\n}\n");
        assert_eq!(scan.calls("f").expect_one().at(), 13..17);
        let body = Scan::body("b", "fn t() {\r\n    f(x);");
        assert_eq!(body.text(), "fn t() {\n    f(x);\n}");
        assert_eq!(body.calls("f").expect_one().at(), 13..17);
    }

    #[test]
    fn stmts_refuse_a_node_without_a_block() {
        let scan = Scan::file("t", "fn t() {\n    f(x);\n}\n");
        let msg = panic_text(|| scan.calls("f").expect_one().stmts());
        assert_eq!(
            msg,
            "t: `stmts()` on the Call on line 2, which holds no block"
        );
        let msg = panic_text(|| scan.stmts());
        assert_eq!(msg, "t: stmts() reads a Scan::body");
        let f = scan.nodes().kind(Kind::Fn).expect_one();
        assert_eq!(f.stmts().len(), 1);
    }

    #[test]
    fn expectations_name_the_label_and_the_selection() {
        let scan = Scan::file("t", "fn t() {\n    f();\n    f();\n}\n");
        let msg = panic_text(|| scan.calls("f").expect_one());
        assert_eq!(msg, "t: expected one call of `f`, found 2");
        let msg = panic_text(|| scan.calls("g").expect_first());
        assert_eq!(msg, "t: no call of `g`");
        let msg = panic_text(|| scan.nodes().kind(Kind::Try).expect_one());
        assert_eq!(msg, "t: expected one node of kind Try, found 0");
        let first = scan.calls("f").expect_first();
        assert_eq!(Some(first), scan.calls("f").first());
    }

    #[test]
    fn scans_refuse_text_that_does_not_parse() {
        let msg = panic_text(|| Scan::file("x.rs", "fn f()"));
        assert_eq!(
            msg,
            "x.rs: at end of text (line 1): unexpected end of input, expected curly braces"
        );
        let msg = panic_text(|| Scan::file("x.rs", "fn f() {\n    g(\n}\n"));
        assert_eq!(msg, "x.rs: unmatched `}` on line 3");
        // `fn_text` keeps the close of a quoted `//`-led line, its quoted bytes blanked, so
        // the carve still parses; a `//`-led line inside a literal that goes on is dropped
        let source = "fn f() {\n    let s = \"a\n// b\";\n    g(s);\n}\n";
        assert_eq!(Scan::of_fn("x.rs", source, "f").calls("g").len(), 1);
        let carved = fn_text("x.rs", source, "f");
        assert_eq!(carved, "fn f() {\n    let s = \"a\n    \";\n    g(s);");
        assert_eq!(Scan::body("x.rs: f", &carved).calls("g").len(), 1);
        let raw = "fn f() {\n    let s = r#\"a\n// b\n  // c\"# ; // d\n    g(s);\n}\n";
        let carved = fn_text("x.rs", raw, "f");
        assert_eq!(
            carved,
            "fn f() {\n    let s = r#\"a\n      \"# ;\n    g(s);"
        );
        assert_eq!(Scan::body("x.rs: f", &carved).calls("g").len(), 1);
        let msg = panic_text(|| Scan::body("b", "struct S;\nfn f() {"));
        assert_eq!(msg, "b: line 1: not one fn but 2 items");
    }

    /// A block comment flush against code on both sides carves to one space, so the
    /// tokens around it stay apart; a spaced comment and a quoted `/*` carve as before.
    #[test]
    fn carves_keep_tokens_apart_across_a_dropped_comment() {
        let source = "fn f() -> Result<(), i32> {\n    return/* c */Err(1);\n}\n";
        let carved = fn_text("x.rs", source, "f");
        assert_eq!(carved, "fn f() -> Result<(), i32> {\n    return Err(1);");
        let scan = Scan::body("x.rs: f", &carved);
        assert_eq!(scan.nodes().kind(Kind::Return).len(), 1);
        assert_eq!(scan.calls("Err").len(), 1);

        let source =
            "fn f(flag: bool) -> i32 {\n    match/* note */flag { true => 1, false => 0 }\n}\n";
        let carved = fn_text("x.rs", source, "f");
        assert!(carved.contains("match flag {"), "{carved}");
        let scan = Scan::body("x.rs: f", &carved);
        assert_eq!(scan.nodes().kind(Kind::Match).len(), 1);

        let carved = fn_text("x.rs", "fn f() {\n    m!(a/**/b);\n}\n", "f");
        assert_eq!(carved, "fn f() {\n    m!(a b);");

        let carved = fn_text("x.rs", "fn f() {\n    g( /* c */ 1);\n}\n", "f");
        assert_eq!(carved, "fn f() {\n    g(  1);");
        let carved = fn_text("x.rs", "fn f() {\n    /* lead */g(1); // tail\n}\n", "f");
        assert_eq!(carved, "fn f() {\n    g(1);");

        let carved = fn_text("x.rs", "fn f() {\n    g(\"a/*b*/c\");\n}\n", "f");
        assert_eq!(carved, "fn f() {\n    g(\"a/*b*/c\");");
    }

    /// `of_fn` scans the fn's raw text from the index, comments kept, so every literal's
    /// value is exact; its refusals keep `fn_text`'s wording.
    #[test]
    fn fn_scans_read_the_raw_fn_text() {
        let source = "fn a() {}\r\n// lead\r\npub(crate) fn f() {\r\n    // note: h(x)\r\n    let s = \"a\r\n// b\";\r\n    g(s); /* h(s) */\r\n}\r\n";
        let lf = source.replace("\r\n", "\n");
        let scan = Scan::of_fn("x.rs", source, "f");
        assert_eq!(scan.label(), "x.rs: f");
        let start = lf.find("fn f").unwrap();
        assert_eq!(scan.text(), &lf[start..lf.len() - 1]);
        assert!(scan.text().contains("// note: h(x)"));
        assert_eq!(scan.lits().expect_one().value(), Some("a\n// b"));
        assert_eq!(scan.calls("g").expect_one().src(), "g(s)");
        assert!(scan.calls("h").is_empty());
        assert_eq!(scan.stmts().len(), 2);
        let msg = panic_text(|| Scan::of_fn("x.rs", source, "missing"));
        assert_eq!(msg, "x.rs: no `fn missing(` with a body in code");
        let msg = panic_text(|| Scan::of_fn("x.rs", "fn a() {} fn b() {}\n", "a"));
        assert_eq!(msg, "x.rs: `fn a(`: code follows its close on line 1");
    }

    /// `of_item` scans an index entry the caller holds as `of_fn` does, under the caller's
    /// label, and a refusal counts its lines from the `fn` line.
    #[test]
    fn item_scans_read_an_index_entry() {
        let source = "fn a() {\n    x();\n}\n\nfn b() {\n    y(1);\n}\n";
        let indexed = index("x.rs", source);
        let scan = Scan::of_item("label", &indexed, &indexed.fns()[1]);
        let by_name = Scan::of_fn("x.rs", source, "b");
        assert_eq!((scan.label(), scan.text()), ("label", by_name.text()));
        assert_eq!(
            scan.calls("y").expect_one().at(),
            by_name.calls("y").expect_one().at()
        );
        assert!(scan.calls("x").is_empty());
        let text = "struct S;\nfn f() {\n    let = 1;\n}\n".to_string();
        let item = FnItem {
            name: "f".to_string(),
            fn_at: text.find("fn").unwrap(),
            open: text.find('{').unwrap(),
            close: text.rfind('}').unwrap(),
            top_level: true,
        };
        let broken = Indexed {
            text: text.into(),
            class: Vec::new(),
            starts: Vec::new(),
            lits: Vec::new(),
            fns: Vec::new(),
        };
        let msg = panic_text(|| Scan::of_item("x.rs: f", &broken, &item));
        assert!(msg.starts_with("x.rs: f: line 2: "), "{msg}");
    }

    /// `idents` finds every identifier path in code whose spelling holds the needle:
    /// attributes, types, patterns, expressions, both macro tiers and format captures; none
    /// in a literal or a comment, and generic arguments are not part of a path.
    #[test]
    fn idents_reach_every_identifier_path_in_code() {
        let text = "#[cfg(push_on)]\nfn t(p: push::Kind) {\n    // push_comment\n    let push_a = \"push_lit\";\n    if let Some(push_b) = r#push_c::<u8>::push_d() {}\n    format!(\"{push_e} {{push_f}}\", push_g);\n    json!({\"k\": push_h});\n}\n";
        let scan = Scan::file("t", text);
        let found = |needle: &str| -> Vec<&str> {
            scan.idents(needle)
                .iter()
                .map(|at| &text[at.clone()])
                .collect()
        };
        assert_eq!(
            found("push"),
            [
                "push_on",
                "push::Kind",
                "push_a",
                "push_b",
                "r#push_c::<u8>::push_d",
                "push_e",
                "push_g",
                "push_h"
            ]
        );
        assert_eq!(found("c::push_d"), ["r#push_c::<u8>::push_d"]);
        assert!(found("<u8>").is_empty() && found("r#").is_empty());
        assert_eq!(found("u8"), ["u8"]);
        let uses = "use w::X::*;\nuse X::{A, B};\nfn t() {\n    let _ = X::A;\n    f::<X>();\n}\n";
        let scan = Scan::file("t", uses);
        let found = |needle: &str| -> Vec<&str> {
            scan.idents(needle)
                .iter()
                .map(|at| &uses[at.clone()])
                .collect()
        };
        assert_eq!(found("X::"), ["w::X::", "X::", "X::A"]);
        assert_eq!(found("X::A"), ["X::A"]);
        assert!(found("f::").is_empty());
        // a const argument's group is skipped whole: its `<` and `>` open and close nothing
        let consts = "fn t() {\n    Factory::<{ 1 << 2 }>::open();\n    Foo::<{ N > 1 }>::open();\n    Vec::<Vec<u8>>::new();\n}\n";
        let scan = Scan::file("t", consts);
        let found = |needle: &str| -> Vec<&str> {
            scan.idents(needle)
                .iter()
                .map(|at| &consts[at.clone()])
                .collect()
        };
        assert_eq!(found("Factory::open"), ["Factory::<{ 1 << 2 }>::open"]);
        assert_eq!(found("Foo::open"), ["Foo::<{ N > 1 }>::open"]);
        assert_eq!(found("Vec::new"), ["Vec::<Vec<u8>>::new"]);
        assert_eq!(found("N"), ["N"]);
    }

    /// A token-shape path or method call reads its turbofish's generic arguments for their
    /// parts, as the structured walk does; generics that do not parse refuse the scan.
    #[test]
    fn token_shape_turbofish_arguments_are_read() {
        let values = |code: &str| -> Vec<String> {
            let scan = Scan::file("t", &format!("fn t() {{\n    {code}\n}}\n"));
            scan.lits()
                .iter()
                .filter_map(|l| l.value().map(str::to_string))
                .collect()
        };
        for code in [
            "f::<{ b\"push\".len() }>();",
            "m!(@ f::<{ b\"push\".len() }>());",
            "m!(@ a::<{ b\"push\".len() }>::f());",
            "m!(@ a::f::<{ b\"push\".len() }>());",
            "m!(@ x.f::<{ b\"push\".len() }>());",
            "m!(@ f::<{ b\"push\".len() }>);",
        ] {
            assert_eq!(values(code), ["push"], "{code}");
        }
        // A token-shape path's range takes in its own generics, as a structured one's does.
        for (code, path, kind) in [
            ("f::<{ b\"push\".len() }>();", "f", Kind::Call),
            ("m!(@ f::<{ b\"push\".len() }>());", "f", Kind::Call),
            ("m!(@ a::f::<{ b\"push\".len() }>());", "a::f", Kind::Call),
            ("m!(@ f::<{ b\"push\".len() }>);", "f", Kind::Path),
        ] {
            let scan = Scan::file("t", &format!("fn t() {{\n    {code}\n}}\n"));
            let p = scan
                .nodes()
                .kind(Kind::Path)
                .filter(|p| p.path() == path && p.is_callee() == (kind == Kind::Call))
                .expect_one();
            assert_eq!(
                (
                    scan.lits().within(&p).len(),
                    scan.lits().in_range(p.at()).len()
                ),
                (1, 1),
                "{code}"
            );
            assert!(p.src().ends_with("}>"), "{code}: {}", p.src());
        }
        for (code, path) in [
            ("m!(@ f::<a b>());", "f"),
            ("m!(@ a::f::<a b>!());", "a::f"),
            ("m!(@ f::<a, b);", "f"),
        ] {
            let refused = std::panic::catch_unwind(|| {
                Scan::file("t", &format!("fn t() {{\n    {code}\n}}\n"));
            });
            assert_eq!(
                refused
                    .err()
                    .and_then(|payload| payload.downcast_ref::<String>().cloned()),
                Some(format!(
                    "t: line 2: the generic arguments of `{path}` in `m!` input do not parse"
                )),
                "unparsed generic arguments must refuse: {code}"
            );
        }
    }

    /// `within` keeps the strict descendants by the parent chain: a tail expression's
    /// statement shares its range and is none of them, while `in_range` keeps both.
    #[test]
    fn within_reads_descendants_by_the_parent_chain() {
        let scan = Scan::body("t", "fn t() {\n    let a = f();\n    if a { g() }");
        let tail = scan.stmts().last().unwrap();
        let branch = tail.expr().unwrap();
        assert_eq!(
            (tail.kind(), branch.kind(), tail.at()),
            (Kind::Stmt, Kind::If, branch.at())
        );
        let within = scan.nodes().within(&branch);
        assert!(within.iter().all(|n| n != tail && n != branch));
        assert_eq!(within.kind(Kind::Call).expect_one().name(), "g");
        let ranged = scan.nodes().in_range(branch.at());
        assert!(ranged.iter().any(|n| n == tail) && ranged.iter().any(|n| n == branch));
        assert_eq!(
            scan.nodes().within(&tail).kind(Kind::If).expect_one(),
            branch
        );
        let f = scan.calls("f").expect_one();
        assert_eq!(scan.nodes().within(&f).expect_one().kind(), Kind::Path);
    }

    /// The format string of a format-family macro (the literal at its format position) holds
    /// its inline captures as Path nodes over the names' bytes; any other literal stays one
    /// node, a comparand ahead of an `assert_eq!` message included.
    #[test]
    fn format_captures_are_paths_inside_their_literal() {
        let text = "fn t() {\n    format!(\"{a} {b:?} {0} {} {{c}} {:_<3}\", x);\n    write!(w, \"{d:>4}\");\n    assert_eq!(e, 1, \"{f}\");\n    let s = \"{g}\";\n    m!(\"{h}\");\n    println!(\"{}\", \"{i}\");\n    std::println!(r#\"{j}\"#);\n}\n";
        let scan = Scan::file("t", text);
        let captured: Vec<&str> = scan
            .nodes()
            .kind(Kind::Path)
            .filter(|p| p.parent().is_some_and(|lit| lit.kind() == Kind::Lit))
            .iter()
            .map(|p| p.path())
            .collect();
        assert_eq!(captured, ["a", "b", "d", "f", "j"]);
        let a = scan.paths("a").expect_one();
        assert_eq!(
            (a.seen(), a.in_macro(), a.src(), a.text()),
            (Seen::MacroExprs, Some("format"), "a", "a".to_string())
        );
        assert!(a.is("a") && !a.is_callee());
        assert_eq!(
            a.parent().and_then(|lit| lit.value()),
            Some("{a} {b:?} {0} {} {{c}} {:_<3}")
        );
        assert_eq!(a.stmt().map(|s| s.kind()), Some(Kind::Stmt));
        assert_eq!(&text[scan.paths("d").expect_one().at()], "d");
        assert_eq!(scan.lits().len(), 8);
        for (code, want) in [
            ("assert_eq!(x, \"{y}\")", 0),
            ("assert_eq!(a, b, \"{y}\")", 1),
            ("write!(f, \"{y}\")", 1),
            ("assert!(c, \"{y}\")", 1),
            ("panic!(x)", 0),
        ] {
            let scan = Scan::file(code, &format!("fn t() {{\n    {code};\n}}\n"));
            let y = scan.paths("y").filter(|p| p.is_capture());
            assert_eq!(y.len(), want, "{code}");
        }
    }

    #[test]
    fn let_patterns_leave_out_their_type() {
        let scan = Scan::body(
            "t",
            "fn t() {\n    let result: Result<u8, E> = f();\n    let mut x: u8 = 0;\n    let ref y = z;\n    let (a, b): (u8, u8) = p;",
        );
        let pats: Vec<_> = scan.stmts().iter().map(|s| s.pat()).collect();
        assert_eq!(
            pats,
            [
                Some(tokens("result")),
                Some(tokens("mut x")),
                Some(tokens("ref y")),
                Some(tokens("(a, b)"))
            ]
        );
    }

    #[test]
    fn element_and_field_reads_refuse_other_kinds() {
        let scan = Scan::file("t", "fn t() {\n    f(x);\n}\n");
        let call = scan.calls("f").expect_one();
        let elems = "t: `elems()` on the Call on line 2, which is no Tuple or Array";
        assert_eq!(panic_text(|| call.elems()), elems);
        assert_eq!(panic_text(|| call.elem(0)), elems);
        assert_eq!(
            panic_text(|| call.fields()),
            "t: `fields()` on the Call on line 2, which is no Struct"
        );
        assert_eq!(
            panic_text(|| call.field("x")),
            "t: `field()` on the Call on line 2, which is no Struct"
        );
        assert!(call.receiver().is_none());
        assert!(scan.paths("x").expect_one().args().is_empty());
    }

    #[test]
    fn node_ranges_start_after_their_outer_attributes() {
        let scan = Scan::body(
            "t",
            "fn t() {\n    #[cfg(windows)] f();\n    #[allow(unused)]\n    let x = 1;\n    /// doc\n    let y = 2;\n    match z {\n        #[cfg(test)] Some(a) => g(a),\n        _ => {}\n    }",
        );
        let stmts: Vec<&str> = scan.stmts().iter().take(3).map(|s| s.src()).collect();
        assert_eq!(stmts, ["f();", "let x = 1;", "let y = 2;"]);
        assert_eq!(scan.calls("f").expect_one().src(), "f()");
        let arm = scan.nodes().kind(Kind::Arm).expect_first();
        assert!(arm.src().starts_with("Some(a) => g(a)"), "{arm:?}");
    }

    #[test]
    fn query_names_drop_raw_prefixes_and_a_leading_root() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    r#type(a);\n    ::std::f(b);\n    m::r#loop::g(c);\n}\n",
        );
        for name in [
            "r#type",
            "type",
            "::std::f",
            "std::f",
            "r#loop::g",
            "::m::r#loop::g",
            "m::loop::g",
        ] {
            assert_eq!(scan.calls(name).len(), 1, "{name}");
        }
        assert_eq!(scan.nodes().filter(|n| n.is_named("r#std::f")).len(), 2);
    }

    /// In tier-2 input a postfix after a group (an index, a call on a call, a struct
    /// literal's braces) starts where its receiver starts.
    #[test]
    fn token_shape_postfixes_continue_their_receiver_past_a_group() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    json!({\"a\": v[0].f()?, \"b\": g(a)(b).h(), \"c\": S { k: 1 }.m()});\n}\n",
        );
        let first = |node: Node| scan.text()[node.at()].chars().next();
        assert_eq!(first(scan.methods("f").expect_one()), Some('v'));
        assert_eq!(first(scan.nodes().kind(Kind::Try).expect_one()), Some('v'));
        assert_eq!(first(scan.methods("h").expect_one()), Some('g'));
        assert_eq!(first(scan.methods("m").expect_one()), Some('S'));
        assert!(!scan.ordered(&[&scan.paths("v"), &scan.methods("f")]));
        assert_eq!(scan.methods("f").expect_one().seen(), Seen::MacroTokens);
    }

    /// A tier-2 brace group that parses as a block is walked structured: its statements
    /// answer structure queries, while the input around it stays token shape.
    #[test]
    fn token_shape_blocks_are_walked_structured() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    tokio::select! {\n        r = rx.recv() => {\n            let v = load(r);\n            handle(v)?;\n        }\n        _ = stop() => {}\n    }\n}\n",
        );
        let handle = scan.calls("handle").expect_one();
        assert_eq!(handle.seen(), Seen::MacroTokens);
        assert_eq!(handle.chain_names(), ["?"]);
        let stmt = handle.stmt().unwrap();
        assert_eq!(stmt.prev().and_then(|p| p.pat()), Some(tokens("v")));
        let block = stmt.parent().unwrap();
        assert_eq!((block.kind(), block.stmts().len()), (Kind::Block, 2));
        assert_eq!(block.parent().map(|m| m.kind()), Some(Kind::Macro));
        let msg = panic_text(|| scan.methods("recv").expect_one().chain());
        assert!(msg.contains("`select!`"), "{msg}");
    }

    /// A tier-2 call's arguments parse as one comma-separated list first, so generics,
    /// closures and nested groups stay whole; a `json!` object body stays token shape.
    #[test]
    fn token_shape_arguments_parse_as_one_list_first() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    json!({\"a\": f(HashMap::<K, V>::new(), |a, b| a + b, [x, y]), \"b\": x == 1});\n}\n",
        );
        let f = scan.calls("f").expect_one();
        let kinds: Vec<Kind> = f.args().iter().map(|a| a.kind()).collect();
        assert_eq!(kinds, [Kind::Call, Kind::Closure, Kind::Array]);
        assert!(f.arg(1).and_then(|c| c.body()).unwrap().is("a + b"));
        assert!(scan.nodes().kind(Kind::Tokens).is_empty());
        assert_eq!(scan.nodes().kind(Kind::Binary).len(), 1);
        let x = scan
            .paths("x")
            .filter(|p| p.parent() == scan.macros("json").first());
        assert_eq!(x.expect_one().seen(), Seen::MacroTokens);
    }

    /// In code a struct literal's path is on its Struct node, which `named` and `idents`
    /// reach and `paths` does not.
    #[test]
    fn struct_literal_paths_sit_on_struct_nodes() {
        let text = "fn t() {\n    let s = S { a: 1 };\n}\n";
        let scan = Scan::file("t", text);
        assert!(scan.paths("S").is_empty());
        assert_eq!(scan.nodes().named("S").expect_one().kind(), Kind::Struct);
        let found: Vec<&str> = scan
            .idents("S")
            .iter()
            .map(|at| &text[at.clone()])
            .collect();
        assert_eq!(found, ["S"]);
    }

    thread_local! {
        static PANIC_AT: RefCell<Option<Option<(String, u32)>>> = const { RefCell::new(None) };
    }

    /// The file and line a panic in `run` reports, read by a process-wide hook that hands
    /// every other panic to the hook it replaced.
    fn panic_at<T>(run: impl FnOnce() -> T) -> (String, u32) {
        static HOOK: OnceLock<()> = OnceLock::new();
        HOOK.get_or_init(|| {
            let before = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |info| {
                let at = info.location().map(|at| (at.file().to_string(), at.line()));
                let mine = PANIC_AT.with(|slot| match slot.borrow_mut().as_mut() {
                    Some(seen) => {
                        *seen = at;
                        true
                    }
                    None => false,
                });
                if !mine {
                    before(info);
                }
            }));
        });
        PANIC_AT.with(|slot| *slot.borrow_mut() = Some(None));
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(run));
        let at = PANIC_AT.with(|slot| slot.borrow_mut().take()).flatten();
        assert!(ran.is_err(), "expected a panic");
        at.expect("the hook saw the panic")
    }

    /// The selection, statement and `is` panics report the calling line, not one in here.
    #[test]
    fn query_panics_point_at_their_caller() {
        let scan = Scan::file("t", "fn t() {\n    f(x);\n}\n");
        let f = scan.calls("f").expect_one();
        let here = |line: u32| (file!().to_string(), line);
        let line = line!() + 1;
        assert_eq!(panic_at(|| scan.calls("g").expect_first()), here(line));
        let line = line!() + 1;
        assert_eq!(panic_at(|| scan.calls("g").expect_one()), here(line));
        let line = line!() + 1;
        assert_eq!(panic_at(|| scan.stmts()), here(line));
        let line = line!() + 1;
        assert_eq!(panic_at(|| f.is("f(")), here(line));
        let line = line!() + 1;
        assert_eq!(panic_at(|| f.args_are(&["("])), here(line));
    }

    /// An unlexable `is` or `args_are` code panics led by the scan's label.
    #[test]
    fn is_refusals_lead_with_the_label() {
        let scan = Scan::file("t", "fn t() {\n    f(x);\n}\n");
        let f = scan.calls("f").expect_one();
        for text in [panic_text(|| f.is("f(")), panic_text(|| f.args_are(&["("]))] {
            assert!(text.starts_with("t: is("), "{text}");
            assert!(!text.contains("tokens("), "{text}");
        }
        assert!(panic_text(|| tokens("f(")).starts_with("tokens(\"f(\"): "));
    }

    /// `reach` names what it selects in an `expect_one` refusal, and a node's place names
    /// its line on the first line and later ones alike.
    #[test]
    fn selections_describe_reach_and_lines() {
        let scan = Scan::file("t", "fn t() {\n    a;\n    f(b);\n}\n");
        assert_eq!(
            panic_text(|| scan.reach("zz").expect_one()),
            "t: expected one call or method call whose name ends in `zz`, found 0"
        );
        let f = scan.calls("f").expect_one();
        let below = panic_text(|| scan.nodes().within(&f).named("zz").expect_first());
        assert!(below.contains("within the Call on line 3 named"), "{below}");
        let top = scan.nodes().expect_first();
        let first = panic_text(|| scan.nodes().after(&top).named("zz").expect_first());
        assert!(
            first.contains(&format!("after the {:?} on line 1", top.kind())),
            "{first}"
        );
    }

    /// A spec's `name$` width or precision is a capture; a digit-led `1$`, a positional
    /// `0$` and a fill char are not.
    #[test]
    fn format_spec_names_are_captures() {
        let captured = |code: &str| {
            let scan = Scan::file("t", &format!("fn t() {{\n    {code};\n}}\n"));
            let names: Vec<String> = scan
                .nodes()
                .kind(Kind::Path)
                .filter(|p| p.is_capture())
                .iter()
                .map(|p| p.src().to_string())
                .collect();
            names
        };
        assert_eq!(captured("format!(\"{x:>w$} {:.p$}\", y)"), ["x", "w", "p"]);
        assert!(captured("format!(\"{:1$} {:.0$} {:w>5}\", a, b, c)").is_empty());
        assert_eq!(captured("format!(\"{0:q$}\", a)"), ["q"]);
        let scan = Scan::file("t", "fn t() {\n    format!(\"{:.p$}\", y);\n}\n");
        let p = scan.idents("p");
        assert_eq!(p.len(), 1);
        assert_eq!(&scan.text()[p[0].clone()], "p");
    }

    /// Threads racing `index_with` on one text run its builder once, inside the slot's cell,
    /// and share the result, which `index` then serves; a refusal is kept the same way and
    /// served later without a build.
    #[test]
    fn a_text_is_built_once_across_racing_threads() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let threads = 8;
        let race = |text: &str| {
            let builds = AtomicUsize::new(0);
            let barrier = std::sync::Barrier::new(threads);
            let got: Vec<_> = std::thread::scope(|scope| {
                let runs: Vec<_> = (0..threads)
                    .map(|_| {
                        scope.spawn(|| {
                            barrier.wait();
                            index_with(text, |key| {
                                builds.fetch_add(1, SeqCst);
                                std::thread::sleep(std::time::Duration::from_millis(50));
                                build_index(key)
                            })
                        })
                    })
                    .collect();
                runs.into_iter().map(|run| run.join().unwrap()).collect()
            });
            (builds.load(SeqCst), got)
        };
        let text = "fn built_once_across_racing_threads() {}\n";
        let (builds, got) = race(text);
        assert_eq!(builds, 1);
        let first = got[0].as_ref().unwrap();
        assert!(got
            .iter()
            .all(|one| Arc::ptr_eq(one.as_ref().unwrap(), first)));
        assert!(Arc::ptr_eq(&index("t", text), first));
        let refused = "fn refused_once_across_racing_threads(";
        let (builds, got) = race(refused);
        assert_eq!(builds, 1);
        let kept = got[0].as_ref().err().unwrap();
        assert!(got.iter().all(|one| one.as_ref().err() == Some(kept)));
        let served = index_with(refused, |_| panic!("the kept refusal was built again"));
        assert_eq!(served.err().as_ref(), Some(kept));
    }

    /// In token-shape input a jump keyword is an unstructured node over the keyword, and a
    /// field or tuple index an unstructured Field node per member that its chain goes on
    /// past; a structure read on either panics.
    #[test]
    fn token_shape_keeps_jump_keywords_and_members() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    m! { return x; break 'a; continue; yield y; if c {} }\n    m! { a.b; c.0; d.1.2; e.f.g(); h.i? }\n}\n",
        );
        let tier2 = Seen::MacroTokens;
        let jumps: Vec<_> = scan
            .nodes()
            .filter(|n| {
                matches!(
                    n.kind(),
                    Kind::Return | Kind::Break | Kind::Continue | Kind::Yield
                )
            })
            .iter()
            .map(|n| (n.kind(), n.src(), n.seen()))
            .collect();
        assert_eq!(
            jumps,
            [
                (Kind::Return, "return", tier2),
                (Kind::Break, "break", tier2),
                (Kind::Continue, "continue", tier2),
                (Kind::Yield, "yield", tier2),
            ]
        );
        assert!(scan.nodes().kind(Kind::If).is_empty());
        let fields: Vec<_> = scan
            .nodes()
            .kind(Kind::Field)
            .iter()
            .map(|n| (n.path(), n.src(), n.seen()))
            .collect();
        assert_eq!(
            fields,
            [
                ("b", "a.b", tier2),
                ("0", "c.0", tier2),
                ("2", "d.1.2", tier2),
                ("1", "d.1", tier2),
                ("f", "e.f", tier2),
                ("i", "h.i", tier2),
            ]
        );
        assert_eq!(scan.methods("g").expect_one().src(), "e.f.g()");
        assert_eq!(scan.nodes().kind(Kind::Try).expect_one().src(), "h.i?");
        let ret = scan.nodes().kind(Kind::Return).expect_one();
        let field = scan.nodes().kind(Kind::Field).expect_first();
        for msg in [panic_text(|| ret.expr()), panic_text(|| field.expr())] {
            assert!(
                msg.starts_with("t: `expr()` on the ") && msg.contains("token shape from `m!`"),
                "{msg}"
            );
        }
    }

    /// An Arm's guard is its own node under the Arm, apart from the pattern.
    #[test]
    fn arm_guards_are_read_apart_from_their_pattern() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    match x {\n        A(v) if v > 1 => f(v),\n        _ => g(),\n    }\n}\n",
        );
        let arms = scan.nodes().kind(Kind::Arm);
        let (guarded, plain) = (arms.expect_first(), arms.last().unwrap());
        assert_eq!(guarded.pat(), Some(tokens("A(v)")));
        let guard = guarded.guard().unwrap();
        assert_eq!((guard.kind(), guard.src()), (Kind::Binary, "v > 1"));
        assert_eq!(guard.parent(), Some(guarded));
        assert!(plain.guard().is_none());
        assert_eq!(
            panic_text(|| scan.calls("f").expect_one().guard()),
            "t: `guard()` on the Call on line 3, which is no Arm"
        );
    }

    /// `lits()` holds every string-like literal, patterns and both macro tiers included,
    /// each cooked; only a `".."` or `r".."` literal is read as a format string.
    #[test]
    fn lits_select_every_string_like_literal() {
        let bs = '\\';
        let text = format!(
            "fn t() {{\n    a(\"s\", r\"r\", b\"b{bs}xff\", br\"br\", c\"c\", cr\"cr\", 'q', b'z', 1, \"x\"sfx);\n    if let b\"pat\" = y {{}}\n    m! {{ k => b\"tb\"; c\"tc\" }}\n}}\n"
        );
        let scan = Scan::file("t", &text);
        let got: Vec<_> = scan
            .lits()
            .iter()
            .map(|l| (l.value().map(str::to_string), l.suffix(), l.seen()))
            .collect();
        let (code, tier2) = (Seen::Code, Seen::MacroTokens);
        let some = |s: &str| Some(s.to_string());
        let lossy = format!("b{}", char::REPLACEMENT_CHARACTER);
        assert_eq!(
            got,
            [
                (some("s"), "", code),
                (some("r"), "", code),
                (some(&lossy), "", code),
                (some("br"), "", code),
                (some("c"), "", code),
                (some("cr"), "", code),
                (None, "sfx", code),
                (some("pat"), "", code),
                (some("tb"), "", tier2),
                (some("tc"), "", tier2),
            ]
        );
        let typed = Scan::file(
            "t",
            concat!(
                "fn f(_: [u8; b\"p\".len()]) -> [u8; b\"r\".len()] {\n",
                "    let _: [u8; b\"l\".len()] = g::<{ b\"t\".len() }>();\n",
                "    let _ = |_: [u8; b\"c\".len()]| x as [u8; b\"a\".len()];\n",
                "}\n",
                "struct S { f: [u8; b\"s\".len()], g: [u8; n!()] }\n",
                "const K: [u8; b\"k\".len()] = [0; 1];\n",
                "static T: [u8; b\"u\".len()] = [0; 1];\n",
                "impl Tr<{ b\"h\".len() }> for S {\n",
                "    type A = [u8; b\"w\".len()];\n",
                "    const C: [u8; b\"i\".len()] = [];\n",
                "}\n",
                "trait Q: Tr<{ b\"e\".len() }> {\n",
                "    fn f(_: [u8; b\"y\".len()]);\n",
                "    const D: [u8; b\"j\".len()];\n",
                "    type B: Tr<{ b\"b\".len() }>;\n",
                "}\n",
                "enum E { V([u8; b\"v\".len()]) }\n",
                "fn g() {\n",
                "    let _ = || -> [u8; b\"o\".len()] { x };\n",
                "    x.m::<{ b\"m\".len() }>();\n",
                "    let _ = S::<{ b\"q\".len() }> {};\n",
                "}\n",
            ),
        );
        let values: Vec<_> = typed.lits().iter().filter_map(|l| l.value()).collect();
        assert_eq!(
            values,
            [
                "p", "r", "l", "t", "c", "a", "s", "k", "u", "h", "w", "i", "e", "y", "j", "b",
                "v", "o", "m", "q"
            ]
        );
        typed.macros("n").expect_one();
        let bytes = Scan::file("t", "fn t() {\n    format!(b\"{x}\", c\"{y}\");\n}\n");
        assert_eq!(bytes.lits().len(), 2);
        assert!(bytes.nodes().kind(Kind::Path).is_empty());
    }

    /// A lone `;` is a statement over its semicolon with no expression, whatever precedes
    /// the fn; no node's range is empty or reversed.
    #[test]
    fn a_lone_semicolon_is_a_statement_on_itself() {
        for (label, text) in [
            ("t", "fn t() {\n    a();\n    ;\n}\n"),
            ("ws", "\n\n    fn t() { a(); ; }\n"),
            ("doc", "//! inner\nfn t() { a(); ; }\n"),
        ] {
            let scan = Scan::file(label, text);
            let stmts = scan.nodes().kind(Kind::Fn).expect_one().stmts();
            let got: Vec<_> = stmts
                .iter()
                .map(|s| (s.kind(), s.src(), s.has_semi()))
                .collect();
            assert_eq!(
                got,
                [(Kind::Stmt, "a();", true), (Kind::Stmt, ";", true)],
                "{label}"
            );
            let empty = stmts.last().unwrap();
            assert!(empty.expr().is_none(), "{label}");
            assert_eq!(scan.nodes().in_range(empty.at()).len(), 1, "{label}");
            assert_eq!(
                scan.calls("a").expect_one().stmt(),
                stmts.first(),
                "{label}"
            );
            assert!(
                scan.nodes().iter().all(|n| n.at().start < n.at().end),
                "{label}"
            );
        }
        let mut walk = Walk {
            label: "w",
            text: "x",
            tokens: &[],
            nodes: Vec::new(),
            seen: Seen::Code,
            structured: true,
            in_macro: None,
        };
        assert_eq!(
            panic_text(|| walk.add(Kind::Path, 0..0, None)),
            "w: a Path node over bytes 0..0, no source range"
        );
        let (start, end) = (1, 0);
        let reversed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            walk.add(Kind::Path, start..end, None)
        }));
        assert_eq!(
            reversed
                .err()
                .and_then(|payload| payload.downcast_ref::<String>().cloned()),
            Some("w: a Path node over bytes 1..0, no source range".to_string()),
            "a reversed range must refuse"
        );
    }

    /// Captures read the cooked value by the std::fmt grammar, each spanning the source
    /// spelling of its name, escapes included. A name follows Rust's identifier rules (a
    /// no-break space after it is format white space), and an explicit named argument
    /// is no capture.
    #[test]
    fn format_captures_follow_the_fmt_grammar_over_the_cooked_value() {
        let bs = '\\';
        let nbsp = char::from_u32(0xa0).unwrap();
        let captured = |format: &str| {
            let scan = Scan::file("t", &format!("fn t() {{\n    format!({format});\n}}\n"));
            let names: Vec<(String, String)> = scan
                .nodes()
                .kind(Kind::Path)
                .filter(|p| p.is_capture())
                .iter()
                .map(|p| (p.path().to_string(), p.src().to_string()))
                .collect();
            names
        };
        let plain = |names: &[&str]| -> Vec<(String, String)> {
            names
                .iter()
                .map(|n| (n.to_string(), n.to_string()))
                .collect()
        };
        for (format, want) in [
            (format!("\"[{bs}x7btoken}}]\""), plain(&["token"])),
            (format!("\"[{{token{bs}x3a>w$}}]\""), plain(&["token", "w"])),
            ("\"[{token }]\"".to_string(), plain(&["token"])),
            ("\"[{token:0w$}]\"".to_string(), plain(&["token", "w"])),
            ("\"{x:w$ }\"".to_string(), plain(&["x", "w"])),
            ("\"{v:+0w$}\"".to_string(), plain(&["v", "w"])),
            ("\"{v:#0w$x}\"".to_string(), plain(&["v", "w"])),
            ("\"{v:*>0w$}\"".to_string(), plain(&["v", "w"])),
            ("\"{x:.p$}\"".to_string(), plain(&["x", "p"])),
            (
                format!("\"{bs}x7bGH_NETWORK_TIMEOUT:?}}\""),
                plain(&["GH_NETWORK_TIMEOUT"]),
            ),
            (
                "\"{:0$} {:1$} {0:.0$} {:w>5} {{x}} {:_<3} { :?} {} {:x} {:.*}\", a, b".to_string(),
                plain(&[]),
            ),
            ("\"{x :?}\"".to_string(), plain(&["x"])),
            ("\"{x  :w$}\"".to_string(), plain(&["x", "w"])),
            (
                format!("\"{{{bs}x74oken}} {{{bs}u{{77}}}}\""),
                vec![
                    ("token".to_string(), format!("{bs}x74oken")),
                    ("w".to_string(), format!("{bs}u{{77}}")),
                ],
            ),
            (format!("\"{{a}}{bs}\n        {{b}}\""), plain(&["a", "b"])),
            (format!("\"{{token{bs}u{{a0}}}}\""), plain(&["token"])),
            (format!("\"{{token{nbsp}}}\""), plain(&["token"])),
            (
                "\"{x} {y} {:w$} {v:.p$}\", 1, x = 0, w = 3, p = 2".to_string(),
                plain(&["y", "v"]),
            ),
            ("\"{x}\", <T>::x = 0".to_string(), plain(&["x"])),
        ] {
            assert_eq!(captured(&format), want, "{format}");
        }
        let scan = Scan::file(
            "t",
            &format!("fn t() {{\n    format!(\"{{{bs}x74oken}}\");\n}}\n"),
        );
        let token = scan.paths("token").expect_one();
        assert_eq!(
            (token.text(), token.is("token")),
            ("token".to_string(), true)
        );
        let idents = scan.idents("token");
        assert_eq!(idents, [token.at()]);
    }

    /// `within`, `after`, `before` and `ordered` refuse a node or selection of another scan,
    /// pointing at their caller.
    #[test]
    fn selections_refuse_a_node_of_another_scan() {
        let a = Scan::file("a", "fn t() {\n    f(x);\n}\n");
        let b = Scan::file("b", "fn t() {\n    f(x);\n}\n");
        let f = b.calls("f").expect_one();
        for (query, msg) in [
            ("within", panic_text(|| a.nodes().within(&f))),
            ("after", panic_text(|| a.nodes().after(&f))),
            ("before", panic_text(|| a.nodes().before(&f))),
            ("ordered", panic_text(|| a.ordered(&[&b.calls("f")]))),
        ] {
            assert_eq!(
                msg,
                format!("a: `{query}()` was handed a node or selection of another scan, `b`")
            );
        }
        let line = line!() + 1;
        let at = panic_at(|| a.nodes().within(&f));
        assert_eq!(at, (file!().to_string(), line));
        let own = a.calls("f").expect_one();
        assert_eq!(a.nodes().within(&own).len(), 2);
        assert!(a.ordered(&[&a.calls("f"), &a.paths("x")]));
        for msg in [
            panic_text(|| a.ordered(&[&a.calls("missing"), &b.calls("f")])),
            panic_text(|| a.ordered(&[&a.paths("x"), &a.calls("f"), &b.calls("f")])),
        ] {
            assert_eq!(
                msg,
                "a: `ordered()` was handed a node or selection of another scan, `b`"
            );
        }
        assert!(!a.ordered(&[&a.calls("missing"), &a.calls("f")]));
        assert!(!a.ordered(&[&a.paths("x"), &a.calls("f")]));
    }

    /// `tries_in` places a Try at its `?`: a `?` applied to a block counts in a window that
    /// opens inside the block, which the Try's own start lies before; only Trys of the
    /// selection count, read structured and by token shape alike.
    #[test]
    fn tries_are_placed_at_their_question_mark() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    { push().await?; Err::<(), E>(e) }?;\n    c()?;\n    m! { @ { d() }? f(x?) }\n}\n",
        );
        let push = scan.calls("push").expect_one();
        let c = scan.calls("c").expect_one();
        let window = push.at().end..c.at().start;
        let got: Vec<_> = scan
            .nodes()
            .tries_in(window.clone())
            .iter()
            .map(|t| t.src())
            .collect();
        assert_eq!(
            got,
            ["{ push().await?; Err::<(), E>(e) }?", "push().await?"]
        );
        assert!(scan.nodes().kind(Kind::Try).in_range(window).is_empty());
        let rest: Vec<_> = scan
            .nodes()
            .tries_in(c.at().end..scan.text().len())
            .iter()
            .map(|t| (t.src(), t.seen()))
            .collect();
        let tier2 = Seen::MacroTokens;
        assert_eq!(
            rest,
            [("c()?", Seen::Code), ("{ d() }?", tier2), ("x?", tier2)]
        );
        assert!(scan.nodes().tries_in(c.at()).is_empty());
        assert!(scan.calls("c").tries_in(0..scan.text().len()).is_empty());
        let all = scan.nodes().tries_in(0..scan.text().len());
        assert_eq!(all.len(), scan.nodes().kind(Kind::Try).len());
        let mut bent = Scan::file("b", "fn t() {\n    a()?;\n}\n");
        let try_id = (0..bent.nodes.len())
            .find(|&id| bent.nodes[id].kind == Kind::Try)
            .unwrap();
        bent.nodes[try_id].at.end -= 1;
        assert_eq!(
            panic_text(|| bent.nodes().tries_in(0..bent.text().len())),
            "b: the Try on line 2 does not end in its `?`"
        );
    }

    /// A method named by a raw keyword keeps its `r#` in `chain_names()`, so it never reads
    /// as an Await; a raw method name that is no keyword reads plain, and the name queries
    /// still read every method without its `r#`.
    #[test]
    fn chain_names_tell_raw_keyword_methods_from_awaits() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    a().r#await()?;\n    b().await?;\n    c().r#match().r#map_err(e);\n}\n",
        );
        let names = |f: &str| scan.calls(f).expect_one().chain_names();
        assert_eq!(names("a"), ["r#await", "?"]);
        assert_eq!(names("b"), ["await", "?"]);
        assert_eq!(names("c"), ["r#match", "map_err"]);
        assert_eq!(scan.methods("await").expect_one().src(), "a().r#await()");
    }

    /// A macro in pattern position is a Macro node under the pattern's owner whose input is
    /// read as any macro's, so its literals, calls and paths count.
    #[test]
    fn pattern_macros_read_their_input() {
        let scan = Scan::file(
            "t",
            "fn t() {\n    if let argv_pat!(&[\"push\", ..]) = extra { run(extra); }\n    match x { p!(@ \"tk\" g(y)) => {} Some(q!(h(z))) => {} _ => {} }\n    let r!(\"lt\") = w;\n}\n",
        );
        let lits: Vec<_> = scan
            .lits()
            .iter()
            .map(|l| (l.value(), l.seen(), l.in_macro()))
            .collect();
        assert_eq!(
            lits,
            [
                (Some("push"), Seen::MacroExprs, Some("argv_pat")),
                (Some("tk"), Seen::MacroTokens, Some("p")),
                (Some("lt"), Seen::MacroExprs, Some("r")),
            ]
        );
        assert_eq!(scan.calls("g").expect_one().seen(), Seen::MacroTokens);
        assert_eq!(scan.calls("h").expect_one().seen(), Seen::MacroExprs);
        assert_eq!((scan.paths("y").len(), scan.paths("z").len()), (1, 1));
        let arm = scan.nodes().kind(Kind::Arm).expect_first();
        assert_eq!(scan.macros("p").expect_one().parent(), Some(arm));
        let local = scan.nodes().kind(Kind::Local).expect_one();
        assert_eq!(scan.macros("r").expect_one().parent(), Some(local));
    }

    /// A node whose range ends inside a flat token reads that token's part in `text()`: a
    /// tuple field split out of the float `1.2` is what its source spells.
    #[test]
    fn split_tokens_read_as_their_spelled_part() {
        let scan = Scan::file("t", "fn t() {\n    m! { @ d.1.2 }\n}\n");
        let field = |member: &str| {
            let fields = scan.nodes().kind(Kind::Field);
            fields.filter(|f| f.path() == member).expect_one()
        };
        let inner = field("1");
        assert_eq!((inner.src(), inner.text()), ("d.1", tokens("d.1")));
        assert!(inner.is("d.1"));
        assert!(!inner.is("d."));
        let outer = field("2");
        assert_eq!(outer.src(), "d.1.2");
        assert!(outer.is("d.1.2"));
    }

    /// A token-shape call with an empty argument other than one trailing slot refuses the
    /// scan, naming the call and its macro.
    #[test]
    fn token_shape_calls_refuse_an_empty_argument() {
        for call in ["f(x,,y)", "f(,@ x)", "f(@ x,,)", "f(,)"] {
            let text = format!("fn t() {{\n    m!(@ {call});\n}}\n");
            assert_eq!(
                panic_text(|| Scan::file("t", &text)),
                "t: line 2: the call `f(..)` in `m!` input holds an empty argument",
                "{call}"
            );
        }
        let scan = Scan::file("t", "fn t() {\n    m!(@ f(@ x, y,) g());\n}\n");
        let f = scan.calls("f").expect_one();
        let args: Vec<_> = f.args().iter().map(|a| (a.kind(), a.src())).collect();
        assert_eq!(args, [(Kind::Tokens, "@ x"), (Kind::Path, "y")]);
        assert!(scan.calls("g").expect_one().args().is_empty());
    }

    /// A token-shape call splits its arguments at top-level commas only: never inside a
    /// turbofish, a leading qualified path or a closure's parameters. A comma while
    /// another `<` of its slot is open refuses the scan, naming the call and its macro.
    #[test]
    fn token_shape_calls_split_at_top_level_commas() {
        let slots = |call: &str| {
            let text = format!("fn t() {{\n    m!(@ {call});\n}}\n");
            let scan = Scan::file("t", &text);
            let f = scan.calls("f").expect_one();
            let args: Vec<_> = f
                .args()
                .iter()
                .map(|a| (a.kind(), a.src().to_string()))
                .collect();
            args
        };
        let two = |kind: Kind, first: &str| {
            vec![(kind, first.to_string()), (Kind::Tokens, "@v".to_string())]
        };
        for (call, want) in [
            ("f(pair::<A, B>(), @v)", two(Kind::Call, "pair::<A, B>()")),
            ("f(pair::<A, B>(), @v,)", two(Kind::Call, "pair::<A, B>()")),
            (
                "f(<M<A, B> as Tr>::new(), @v)",
                two(Kind::Call, "<M<A, B> as Tr>::new()"),
            ),
            ("f(|a, b| a + b, @v)", two(Kind::Closure, "|a, b| a + b")),
            (
                "f(|&a, &b| a + b, @v)",
                two(Kind::Closure, "|&a, &b| a + b"),
            ),
            ("f(|| a, @v)", two(Kind::Closure, "|| a")),
            (
                "f(|| |a, b| a + b, @v)",
                two(Kind::Closure, "|| |a, b| a + b"),
            ),
            (
                "f(move || |a, b| a, @v)",
                two(Kind::Closure, "move || |a, b| a"),
            ),
            (
                "f(|x| |a, b| a + x, @v)",
                two(Kind::Closure, "|x| |a, b| a + x"),
            ),
            ("f(move |a, b| a, @v)", two(Kind::Closure, "move |a, b| a")),
            (
                "f(async move |a, b| a, @v)",
                two(Kind::Closure, "async move |a, b| a"),
            ),
            (
                "f(&|a: i32, b: i32| a + b, @v)",
                two(Kind::Reference, "&|a: i32, b: i32| a + b"),
            ),
            (
                "f(&mut |a, b| a + b, @v)",
                two(Kind::Reference, "&mut |a, b| a + b"),
            ),
            ("f(&&|a, b| a, @v)", two(Kind::Reference, "&&|a, b| a")),
            ("f(x as Vec<u8>, @v)", two(Kind::Cast, "x as Vec<u8>")),
            ("f(a <= b, @v)", two(Kind::Binary, "a <= b")),
            ("f(a > b, @v)", two(Kind::Binary, "a > b")),
            ("f(a || b, @v)", two(Kind::Binary, "a || b")),
            ("f(a | b, @v)", two(Kind::Binary, "a | b")),
            (
                "f(handler = |a, b| a + b, @v)",
                two(Kind::Assign, "handler = |a, b| a + b"),
            ),
            ("f(x || |a, b| a, @v)", two(Kind::Binary, "x || |a, b| a")),
            ("f(x | |a, b| a, @v)", two(Kind::Binary, "x | |a, b| a")),
            ("f(x && |a, b| a, @v)", two(Kind::Binary, "x && |a, b| a")),
            ("f(x & |a, b| a, @v)", two(Kind::Binary, "x & |a, b| a")),
            ("f(x + |a, b| a, @v)", two(Kind::Binary, "x + |a, b| a")),
            ("f(x != |a, b| a, @v)", two(Kind::Binary, "x != |a, b| a")),
            ("f(!|a, b| a, @v)", two(Kind::Unary, "!|a, b| a")),
            ("f(k => |a, b| a, @v)", two(Kind::Tokens, "k => |a, b| a")),
        ] {
            assert_eq!(slots(call), want, "{call}");
        }
        for call in ["f(x as M<A, B>, @v)", "f(a < b, c > d, @v)"] {
            let text = format!("fn t() {{\n    m!(@ {call});\n}}\n");
            assert_eq!(
                panic_text(|| Scan::file("t", &text)),
                "t: line 2: the call `f(..)` in `m!` input holds a comma after a `<` that may open generics",
                "{call}"
            );
        }
        for call in ["f(<T, @v)", "f(@v, <T)"] {
            let text = format!("fn t() {{\n    m!(@ {call});\n}}\n");
            assert_eq!(
                panic_text(|| Scan::file("t", &text)),
                "t: line 2: the call `f(..)` in `m!` input holds a `<` that never closes",
                "{call}"
            );
        }
    }

    /// A token-shape literal after a dot other than a tuple index is a literal, never a
    /// field, so `lits()` reads it; a tuple index still splits into its members.
    #[test]
    fn token_shape_literals_after_a_dot_are_literals() {
        for (code, value) in [
            ("m!(@ key . \"push\");", "push"),
            ("m!(@ key . b\"push\");", "push"),
        ] {
            let scan = Scan::file("t", &format!("fn t() {{\n    {code}\n}}\n"));
            let lits: Vec<_> = scan.lits().iter().map(|l| l.value()).collect();
            assert_eq!(lits, [Some(value)], "{code}");
            assert!(scan.nodes().kind(Kind::Field).is_empty(), "{code}");
        }
        let scan = Scan::file("t", "fn t() {\n    m! { @ d.1.2 }\n}\n");
        let mut fields: Vec<_> = scan
            .nodes()
            .kind(Kind::Field)
            .iter()
            .map(|f| f.path().to_string())
            .collect();
        fields.sort();
        assert_eq!(fields, ["1", "2"]);
    }

    /// A format field that does not parse by the std::fmt grammar, or a lone `}`, refuses the
    /// scan, naming it: no name counts as a capture, the ones read before the fault included.
    #[test]
    fn malformed_format_fields_refuse() {
        let bs = '\\';
        let nbsp = char::from_u32(0xa0).unwrap();
        for (value, field) in [
            ("{token", 0..6),
            ("{r#type}", 0..8),
            ("{x:w$ q}", 0..8),
            ("{x} { y}", 4..8),
            ("{x} }", 4..5),
            ("}", 0..1),
            ("{_}", 0..3),
            ("{x:_$}", 0..6),
            ("{x:._$}", 0..7),
        ] {
            assert_eq!(format_captures(value), Err(field), "{value}");
        }
        for spaced in ["{x :?}", "{x  :w$}"] {
            let first = format_captures(spaced).map(|names| names.first().cloned());
            assert_eq!(first, Ok(Some(1..2)), "{spaced}");
        }
        let x = 1..2;
        assert_eq!(format_captures("{x} }}"), Ok(vec![x]));
        let escaped = Scan::file("t", "fn t() {\n    format!(\"{x} }}\");\n}\n");
        assert_eq!(escaped.idents("x").len(), 1);
        for (lit, field) in [
            ("\"{r#type}\"".to_string(), "{r#type}".to_string()),
            ("\"{token\"".to_string(), "{token".to_string()),
            ("\"{x:w$ q}\"".to_string(), "{x:w$ q}".to_string()),
            ("\"{_}\"".to_string(), "{_}".to_string()),
            (format!("\"{{{nbsp}x}}\""), format!("{{{nbsp}x}}")),
            (format!("\"{{{bs}u{{301}}y}}\""), "{\u{301}y}".to_string()),
        ] {
            let text = format!("fn t() {{\n    format!({lit}, x = 1, y = 2);\n}}\n");
            assert_eq!(
                panic_text(|| Scan::file("t", &text)),
                format!(
                    "t: the format string on bytes 21..{} holds the field `{field}`, which does not parse",
                    21 + lit.len()
                ),
                "{lit}"
            );
        }
        for lit in ["\"{x} }\"", "\"}\""] {
            let text = format!("fn t() {{\n    format!({lit}, x = 1);\n}}\n");
            assert_eq!(
                panic_text(|| Scan::file("t", &text)),
                format!(
                    "t: the format string on bytes 21..{} holds a lone `}}`, which rustc rejects",
                    21 + lit.len()
                ),
                "{lit}"
            );
        }
    }

    /// A format argument name or explicit named argument spelled outside ASCII refuses the
    /// scan: rustc matches the two NFC-normalized, so a spelling compare can pair them wrong.
    #[test]
    fn format_names_outside_ascii_refuse() {
        let bs = '\\';
        let acute = char::from_u32(0xe1).unwrap();
        let mark = char::from_u32(0x301).unwrap();
        for (args, refusal) in [
            (
                format!("\"{{{acute}}}\", a{mark} = 0"),
                format!("has the named argument `a{mark}` spelled outside ASCII"),
            ),
            (
                "\"{x}\", x = 0, y = 1".replace('y', &acute.to_string()),
                format!("has the named argument `{acute}` spelled outside ASCII"),
            ),
            (
                format!("\"{{caf{acute}}}\""),
                format!("captures `caf{acute}` spelled outside ASCII"),
            ),
            (
                format!("\"{{a{bs}u{{301}}}}\""),
                format!("captures `a{mark}` spelled outside ASCII"),
            ),
        ] {
            let text = format!("fn t() {{\n    format!({args});\n}}\n");
            let panic = panic_text(|| Scan::file("t", &text));
            assert!(
                panic.starts_with("t: the format string on bytes ") && panic.ends_with(&refusal),
                "{args}: {panic}"
            );
        }
    }

    /// A macro in a fn or method parameter's pattern is a Macro node under the fn whose
    /// input is read as any macro's.
    #[test]
    fn parameter_pattern_macros_read_their_input() {
        let scan = Scan::file(
            "t",
            "fn f(bind!(x): u8) {}\nimpl S {\n    fn g(&self, m!(@ h(y)): u8, z: u8) {}\n}\n",
        );
        let fns = scan.nodes().kind(Kind::Fn);
        let named = |name: &str| fns.filter(|f| f.path() == name).expect_one();
        assert_eq!(scan.macros("bind").expect_one().parent(), Some(named("f")));
        assert_eq!(scan.macros("m").expect_one().parent(), Some(named("g")));
        let x = scan.paths("x").expect_one();
        assert_eq!((x.seen(), x.in_macro()), (Seen::MacroExprs, Some("bind")));
        assert_eq!(scan.calls("h").expect_one().seen(), Seen::MacroTokens);
    }

    /// A `macro_rules!` definition, at module level or in a fn, is a Macro node whose rules
    /// are read by token shape: a call, a method call, a `return` and a `?` in a transcriber
    /// are each a node under it, and a transcriber that parses as a block is walked as one.
    #[test]
    fn macro_rules_bodies_are_read_by_token_shape() {
        let text = "macro_rules! top {\n    ($x:expr) => { top_call($x) };\n}\n\
                    fn f() {\n    macro_rules! local {\n        ($c:expr) => {\n            \
                    $c.reset(io());\n            return Err($c.fail()?);\n        };\n        \
                    () => { g()? };\n    }\n    local!(cmd);\n}\n";
        let scan = Scan::file("rules", text);
        let f = scan.nodes().kind(Kind::Fn).expect_one();
        let rules = scan.macros("macro_rules");
        assert_eq!(rules.len(), 2);
        let local = rules.within(&f).expect_one();
        let top = scan.calls("top_call").expect_one();
        assert_eq!(
            (top.seen(), top.in_macro()),
            (Seen::MacroTokens, Some("macro_rules"))
        );
        assert!(top.at().end < f.at().start);
        for node in [
            scan.calls("io").expect_one(),
            scan.methods("reset").expect_one(),
            scan.methods("fail").expect_one(),
            scan.nodes().kind(Kind::Return).expect_one(),
        ] {
            assert_eq!(node.seen(), Seen::MacroTokens, "{}", node.src());
            assert!(local.at().start <= node.at().start && node.at().end <= local.at().end);
        }
        let tries = scan.nodes().kind(Kind::Try).within(&local);
        assert_eq!(tries.len(), 2);
        let block = scan.calls("g").expect_one();
        assert_eq!(block.seen(), Seen::MacroTokens);
        assert!(block.is("g()"), "{}", block.src());
        // The block's `?` is structured: its operand reads (a token-shape one's would panic).
        let tried = tries.filter(|t| t.is("g()?")).expect_one();
        assert_eq!(tried.expr(), Some(block));
        assert!(scan.macros("local").expect_one().data().input == Some(Input::Exprs));
    }

    /// Every macro invocation in the crate's sources by name and tier (D10's bound); no file
    /// refuses, the crate's own `gl_only!` / `bb_only!` read their input as expressions, and
    /// every `macro_rules!` definition its rules by token shape.
    #[test]
    fn macro_census_reads_every_file() {
        let mut sources = Vec::new();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        crate::github::repo_meta::tests::rust_sources(&root, &mut sources);
        assert!(sources.len() >= 166, "{} files", sources.len());
        type Tally = std::collections::BTreeMap<(String, &'static str), usize>;
        // A Scan stays on the thread that built it, so each thread scans every n-th file.
        let threads = std::thread::available_parallelism().map_or(1, usize::from);
        let tally_of = |sources: &[(String, String)]| -> Tally {
            std::thread::scope(|scope| {
                let parts: Vec<_> = (0..threads)
                    .map(|first| {
                        let sources = &sources;
                        scope.spawn(move || {
                            let mut part = Tally::new();
                            for (path, text) in sources.iter().skip(first).step_by(threads) {
                                let scan = Scan::file(path, text);
                                for mac in scan.nodes().kind(Kind::Macro).iter() {
                                    let tier = match mac.data().input {
                                        Some(Input::Exprs) => "tier 1",
                                        Some(Input::Tokens) => "tier 2",
                                        _ => "unread",
                                    };
                                    *part.entry((mac.name().to_string(), tier)).or_default() += 1;
                                }
                            }
                            part
                        })
                    })
                    .collect();
                let mut tally = Tally::new();
                for part in parts {
                    let part = part
                        .join()
                        .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
                    for (key, count) in part {
                        *tally.entry(key).or_default() += count;
                    }
                }
                tally
            })
        };
        // A crate macro is invoked (an entry's count is at least 1), in one tier, tier 1.
        let gated = |tally: &Tally, name: &str| -> Result<(), String> {
            let tiers: Vec<(&str, usize)> = tally
                .iter()
                .filter(|((n, _), _)| n == name)
                .map(|((_, tier), count)| (*tier, *count))
                .collect();
            if tiers.is_empty() {
                return Err(format!("{name}: no invocation"));
            }
            if tiers.len() != 1 {
                return Err(format!("{name}: read in {} tiers, want one", tiers.len()));
            }
            if tiers[0].0 != "tier 1" {
                return Err(format!("{name}: read as {}, want tier 1", tiers[0].0));
            }
            Ok(())
        };
        let tally = tally_of(&sources[..]);
        for name in ["gl_only", "bb_only"] {
            assert_eq!(gated(&tally, name), Ok(()), "{name}");
        }
        // The four production definitions at least (forge/mod.rs, md_to_adf.rs, tracking.rs).
        let rules: Vec<(&str, usize)> = tally
            .iter()
            .filter(|((n, _), _)| n == "macro_rules")
            .map(|((_, tier), count)| (*tier, *count))
            .collect();
        assert!(matches!(rules[..], [("tier 2", n)] if n >= 4), "{rules:?}");
        // Each clause fails first on the macros' own file, edited.
        let forge = include_str!("forge/mod.rs");
        let one = |text: String| tally_of(&[("forge/mod.rs".to_string(), text)]);
        assert_eq!(gated(&one(forge.to_string()), "gl_only"), Ok(()));
        let gone = forge.replace("gl_only!", "gl_onlx!");
        assert_eq!(
            gated(&one(gone.clone()), "gl_only"),
            Err("gl_only: no invocation".to_string())
        );
        let tokens = "\nfn tokens() {\n    gl_only!(@ x);\n}\n";
        assert_eq!(
            gated(&one(format!("{forge}{tokens}")), "gl_only"),
            Err("gl_only: read in 2 tiers, want one".to_string())
        );
        assert_eq!(
            gated(&one(format!("{gone}{tokens}")), "gl_only"),
            Err("gl_only: read as tier 2, want tier 1".to_string())
        );
    }
}
