//! Keeps the session's secrets out of what a CLI says: errors, notes, MCP results and the end
//! of its stderr. Every driver uses it before a text leaves the driver. It is a courtesy for
//! errors and logs on the user's own computer, so it knows the usual spellings and no more.

use std::path::Path;

use serde_json::Value;

use super::driver::{Launch, ResolvedMcp};

const HIDDEN: &str = "[hidden]";

/// A shorter value, such as "main" or "true", would blank ordinary words of an error.
const SHORTEST: usize = 8;

/// A stderr tail shorter than this is whole: `process` keeps the last 4 KiB.
const CUT_TAIL: usize = 1024;

/// A shorter part of an address is a word or a number more often than a secret.
const SHORTEST_RANDOM: usize = 20;

/// With one of these anywhere in it, a name says that its value is secret, however ordinary
/// that value looks.
const SECRET_PARTS: [&str; 6] = [
    "password",
    "passwd",
    "secret",
    "token",
    "apikey",
    "credential",
];

/// Part of ordinary words too ("monkey", "compass", "author"), so only a whole word counts.
const SECRET_WORDS: [&str; 5] = ["key", "pass", "auth", "authorization", "bearer"];

/// Everything a session's texts may not show, in each form a CLI may print it.
#[derive(Clone, Default)]
pub(super) struct Secrets(Vec<String>);

/// Which part of a text is wanted.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Part {
    Whole,
    /// Its first characters. They are counted after hiding, so no cut leaves half a secret.
    First(usize),
    /// `text` is the end of a longer one and may start inside a secret.
    Tail,
}

/// `text` without the session's secrets.
pub(super) fn redact(secrets: &Secrets, text: &str, part: Part) -> String {
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for secret in &secrets.0 {
        let mut from = 0;
        while let Some(at) = text[from..].find(secret.as_str()) {
            let start = from + at;
            spans.push((start, start + secret.len()));
            // On by one character: a secret can overlap its own next copy.
            from = start + text[start..].chars().next().map_or(1, char::len_utf8);
        }
    }
    if part == Part::Tail && text.len() >= CUT_TAIL {
        // A character that the cut went through arrives as this one.
        let start = text.len() - text.trim_start_matches(char::REPLACEMENT_CHARACTER).len();
        let left = secrets.0.iter().filter_map(|secret| {
            let mut ends = secret.char_indices().map(|(at, _)| &secret[at..]);
            let end = ends.find(|end| text[start..].starts_with(end))?;
            Some(start + end.len())
        });
        spans.extend(left.max().map(|end| (0, end)));
    }
    spans.sort_unstable();

    let mut shown = String::with_capacity(text.len());
    let mut done = 0;
    for (start, end) in spans {
        // One that overlaps the last is the same gap in the text.
        if start >= done {
            shown.push_str(&text[done..start]);
            shown.push_str(HIDDEN);
        }
        done = done.max(end);
    }
    shown.push_str(&text[done..]);
    match part {
        Part::First(characters) => match shown.char_indices().nth(characters) {
            Some((end, _)) => format!("{}…", &shown[..end]),
            None => shown,
        },
        _ => shown,
    }
}

/// The names in `secret_keys` of a server whose secrets are filled in. No variable can have
/// such a name, so nobody looks the secret up again, and `Secrets` still knows which it was.
pub(super) fn filled_in(name: &str) -> String {
    format!("{name}=")
}

impl Secrets {
    /// What the app gave the CLI and its servers and must not come back in a text: the values
    /// that settings mark as secret or that a name says are, and what an address carries.
    pub fn of(launch: Option<&Launch>, servers: &[ResolvedMcp]) -> Self {
        let mut secrets = Self::default();
        if let Some(launch) = launch {
            for (name, value) in &launch.env {
                secrets.value(name, value);
            }
            secrets.arguments(&launch.args);
        }
        for ResolvedMcp(server) in servers {
            for pair in server.env.iter().chain(&server.headers) {
                if server.secret_keys.contains(&filled_in(&pair.key)) {
                    secrets.hide(&pair.value);
                }
                secrets.value(&pair.key, &pair.value);
            }
            secrets.arguments(&server.args);
            secrets.address(&server.url);
        }
        secrets.0.sort_unstable();
        secrets.0.dedup();
        secrets
    }

    /// The same for a patch, where each line has a sign ahead of it and only some lines of a
    /// secret may stand.
    pub fn in_a_patch(&self) -> Self {
        let mut all = self.0.clone();
        for secret in &self.0 {
            let secret = secret.replace("\r\n", "\n");
            if !secret.contains('\n') {
                continue;
            }
            let signs = [" ", "+", "-"].into_iter();
            all.extend(signs.map(|sign| secret.replace('\n', &format!("\n{sign}"))));
            let lines = secret.lines().map(str::trim);
            let lines = lines.filter(|line| line.chars().count() >= SHORTEST);
            all.extend(lines.map(str::to_string));
        }
        Self(all)
    }

    fn arguments(&mut self, arguments: &[String]) {
        for (at, argument) in arguments.iter().enumerate() {
            if argument.starts_with('-') && !argument.contains('=') && is_secret_name(argument) {
                if let Some(value) = arguments.get(at + 1) {
                    self.value(argument, value);
                }
            } else {
                self.inside(argument);
            }
        }
    }

    /// Takes the value of `name`: whole when the name says that it is secret, else only what
    /// is secret inside it.
    fn value(&mut self, name: &str, value: &str) {
        if is_secret_name(name) && !is_path(value.trim()) {
            self.hide(value);
        }
        self.inside(value);
    }

    /// Reads `text` as JSON, as an address, or as a name with its value.
    fn inside(&mut self, text: &str) {
        let text = text.trim();
        if text.starts_with(['{', '[']) {
            if let Ok(json) = serde_json::from_str(text) {
                return self.json("", &json);
            }
        }
        // `--name=value`, `NAME=value`, and a header in one piece. An address has a name of
        // this kind ahead of its colon too, and none that says "secret".
        let is_name = |name: &str| {
            let mut characters = name.chars();
            !name.is_empty() && characters.all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
        };
        for mark in ['=', ':'] {
            if let Some((name, value)) = text.split_once(mark).filter(|(name, _)| is_name(name)) {
                if mark == '=' || is_secret_name(name) {
                    return self.value(name, value);
                }
            }
        }
        self.address(text);
    }

    fn json(&mut self, name: &str, json: &Value) {
        match json {
            Value::String(text) => self.value(name, text),
            Value::Array(items) => items.iter().for_each(|item| self.json(name, item)),
            Value::Object(fields) => fields.iter().for_each(|(name, item)| self.json(name, item)),
            _ => {}
        }
    }

    /// Takes the password of an address, and each part of its path and query that is there to
    /// be secret.
    fn address(&mut self, address: &str) {
        let Some((_, rest)) = address
            .split_once("://")
            .filter(|(scheme, _)| *scheme != "file")
        else {
            return;
        };
        let rest = rest.split(['#', ' ']).next().unwrap_or_default();
        let (place, query) = rest.split_once('?').unwrap_or((rest, ""));
        let (host, path) = place.split_once('/').unwrap_or((place, ""));
        if let Some((user, _)) = host.rsplit_once('@') {
            match user.split_once(':') {
                Some((_, password)) => self.hide(password),
                // Alone, it may be a token. A user's name is none.
                None => self.random(user),
            }
        }
        path.split('/').for_each(|part| self.random(part));
        for pair in query.split('&') {
            let (name, value) = pair.split_once('=').unwrap_or(("", pair));
            if is_secret_name(name) {
                self.hide(value);
            }
            self.random(value);
        }
    }

    fn random(&mut self, part: &str) {
        if looks_random(&decoded(part)) {
            self.hide(part);
        }
    }

    /// Adds `value` in every form a CLI may print it in.
    fn hide(&mut self, value: &str) {
        let value = value.trim();
        // A server may name the token without the word ahead of it.
        if let Some((scheme, token)) = value.split_once(' ') {
            let schemes = ["bearer", "basic", "token"];
            if schemes.iter().any(|s| scheme.eq_ignore_ascii_case(s)) {
                self.hide(token);
            }
        }
        let plain = decoded(value);
        let forms = [value.to_string(), encoded(value), encoded(&plain), plain];
        let forms = forms.iter().filter(|f| f.chars().count() >= SHORTEST);
        self.0.extend(forms.flat_map(|form| printed_forms(form)));
    }
}

/// Whether `name` says "secret": `PGPASSWORD`, `apiKey`, `API_KEY`, `x-api-key`.
fn is_secret_name(name: &str) -> bool {
    let joined = name.to_lowercase();
    if SECRET_PARTS.iter().any(|part| joined.contains(part)) {
        return true;
    }
    let mut words = vec![String::new()];
    let mut before = ' ';
    let mut characters = name.chars().peekable();
    while let Some(c) = characters.next() {
        // The last capital of several belongs to the word it starts, as in "APIKey".
        let ends = characters.peek().is_some_and(|next| next.is_lowercase());
        let starts = c.is_uppercase() && (before.is_lowercase() || ends);
        if !c.is_alphanumeric() || starts {
            words.push(String::new());
        }
        if c.is_alphanumeric() {
            words
                .last_mut()
                .expect("never empty")
                .extend(c.to_lowercase());
        }
        before = c;
    }
    words
        .iter()
        .any(|word| SECRET_WORDS.contains(&word.as_str()))
}

/// Whether `value` is spelled as a path. A random value can start with a slash too, so there
/// the path has to exist.
fn is_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    let drive = bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    let drive = drive && matches!(bytes[2], b'\\' | b'/');
    let leads = [r"\\", "~/", "./", "../", r".\", r"..\", "file://"];
    drive
        || leads.iter().any(|lead| value.starts_with(lead))
        || (value.starts_with('/') && Path::new(value).exists())
}

/// Whether most of `part` is no word and no plain number, as in an id or a token.
fn looks_random(part: &str) -> bool {
    if part.chars().count() < SHORTEST_RANDOM {
        return false;
    }
    let pieces = part.split(|c: char| !c.is_ascii_alphanumeric());
    let odd = pieces.filter(|piece| !is_wordy(piece)).map(str::len);
    odd.sum::<usize>() * 2 >= part.len()
}

/// Words, `camelCase` too, with one number at most: "v2", "getUserById", "2026".
fn is_wordy(piece: &str) -> bool {
    let bytes = piece.as_bytes();
    let starts = |test: fn(&u8) -> bool| {
        let first = |at: usize| test(&bytes[at]) && (at == 0 || !test(&bytes[at - 1]));
        (0..bytes.len()).filter(|&at| first(at)).count()
    };
    let digits = bytes.iter().filter(|b| b.is_ascii_digit()).count();
    let letters = bytes.len() - digits;
    // A run of capitals is one word, and so is a capital with what follows it.
    let words = starts(u8::is_ascii_uppercase).max(starts(u8::is_ascii_alphabetic));
    starts(u8::is_ascii_digit) <= 1 && digits <= 8 && (letters <= 2 || letters >= words * 3)
}

/// `text` with its `%XX` read, or as it is when they are no text.
fn decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut plain = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let code = (bytes[at] == b'%')
            .then(|| text.get(at + 1..at + 3))
            .flatten();
        match code.and_then(|code| u8::from_str_radix(code, 16).ok()) {
            Some(byte) => {
                plain.push(byte);
                at += 3;
            }
            None => {
                plain.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8(plain).unwrap_or_else(|_| text.to_string())
}

fn encoded(text: &str) -> String {
    let one = |byte: u8| match byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
        true => char::from(byte).to_string(),
        false => format!("%{byte:02X}"),
    };
    text.bytes().map(one).collect()
}

/// `value` as it is, inside JSON, inside JSON that is itself quoted, and inside a debug line.
fn printed_forms(value: &str) -> [String; 4] {
    let inside = |quoted: String| quoted[1..quoted.len() - 1].to_string();
    let json = |value: &str| inside(Value::from(value).to_string());
    let once = json(value);
    let twice = json(&once);
    [value.to_string(), once, twice, inside(format!("{value:?}"))]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn of(env: &[(&str, &str)], args: &[&str]) -> Secrets {
        let env = env.iter();
        let launch = Launch {
            program: "cli".into(),
            args: args.iter().map(|arg| arg.to_string()).collect(),
            env: env.map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            cwd: "work".into(),
            container: None,
        };
        Secrets::of(Some(&launch), &[])
    }

    fn whole(secrets: &Secrets, text: &str) -> String {
        redact(secrets, text, Part::Whole)
    }

    #[test]
    fn a_value_of_eight_characters_goes_and_one_of_seven_stays() {
        let secrets = of(&[("A_TOKEN", "seven-7"), ("B_TOKEN", "eight--8")], &[]);
        assert_eq!(whole(&secrets, "seven-7 eight--8"), "seven-7 [hidden]");
        // Characters, not bytes.
        let secrets = of(&[("A_TOKEN", "sévén-7"), ("B_TOKEN", "éight--8")], &[]);
        assert_eq!(whole(&secrets, "sévén-7 éight--8"), "sévén-7 [hidden]");
    }

    #[test]
    fn a_secret_of_several_lines_goes_from_a_patch() {
        for end in ["\n", "\r\n"] {
            let key = ["-----BEGIN KEY-----", "MIIEvQIBADAN", "Bgkqhkiq==", "x9=="].join(end);
            let secrets = of(&[("A_KEY", &key)], &[]).in_a_patch();
            for (patch, shown) in [
                (
                    "+a\n+-----BEGIN KEY-----\n+MIIEvQIBADAN\n+Bgkqhkiq==\n+x9==\n+b",
                    "+a\n+[hidden]\n+b",
                ),
                // Only some of it changes.
                (
                    " -----BEGIN KEY-----\n-MIIEvQIBADAN\n+other\n Bgkqhkiq==",
                    " [hidden]\n-[hidden]\n+other\n [hidden]",
                ),
            ] {
                assert_eq!(whole(&secrets, patch), shown, "{end:?}");
            }
        }
    }

    /// Hides nothing of `text`.
    fn stays(secrets: &Secrets, text: &str) {
        for word in text.split(' ') {
            assert_eq!(whole(secrets, word), word);
        }
    }

    #[test]
    fn what_no_name_calls_secret_stays_readable() {
        let secrets = of(
            &[
                ("GIT_BRANCH", "main"),
                ("NODE_ENV", "production"),
                ("AWS_REGION", "us-east-1"),
                ("LANG", "en_US.UTF-8"),
                ("GIT_AUTHOR_NAME", "Margaret"),
                ("MONKEY_NAME", "hanuman-1"),
                ("MONKEY_COUNT", "12345678"),
                ("COMPASS_DIR", "north-east"),
                ("USERPROFILE", r"C:\Users\someone"),
                ("GITHUB_TOKEN_FILE", r"C:\keys\mine.txt"),
                ("SSH_KEY", "~/keys/mine.txt"),
                ("GD_BUILD", "a8f5f167f44f4964e6c998dee827110c"),
                ("CACHE", "file:///tmp/f3Kq9ZbX2mLw7TyRc5Vn/x"),
            ],
            &[
                "--root=src/components",
                "--model",
                "gpt-5-codex",
                "--repo=C:/work/my-app",
                "--client=web-client",
                "https://docs.example.com/v2/reference/getUserInformationById?lang=en-us&page=2026-12-22-notes-and-more",
                "postgresql://postgres:p-w-1234@localhost:5432/app",
            ],
        );
        stays(
            &secrets,
            r"main production us-east-1 en_US.UTF-8 Margaret hanuman-1 12345678 north-east C:\Users\someone C:\keys\mine.txt ~/keys/mine.txt a8f5f167f44f4964e6c998dee827110c f3Kq9ZbX2mLw7TyRc5Vn",
        );
        stays(
            &secrets,
            "src/components gpt-5-codex C:/work/my-app web-client https://docs.example.com/v2/reference/getUserInformationById 2026-12-22-notes-and-more postgres localhost:5432 postgres_logs",
        );
        assert_eq!(whole(&secrets, "postgres:p-w-1234@"), "postgres:[hidden]@");
    }

    #[test]
    fn a_name_that_says_secret_in_any_spelling() {
        for name in [
            "API_KEY",
            "apiKey",
            "x-api-key",
            "APIKey",
            "GH_TOKEN",
            "DB_PASSWORD",
            "db.pass",
            "Authorization",
            "CLIENT_SECRET",
            "AWS_CREDENTIAL",
            "npm_config__auth",
            "bearer",
            "PGPASSWORD",
            "APIKEY",
            "NPM_TOKENS",
            "htpasswd",
        ] {
            // Even a word, and what starts like a path that isn't there.
            for value in ["swordfish", "/aB3+x9/Zz=="] {
                let secrets = of(&[(name, value)], &[]);
                assert_eq!(whole(&secrets, value), "[hidden]", "{name}");
            }
        }
    }

    #[test]
    fn which_arguments_hold_a_secret() {
        let secrets = of(
            &[],
            &[
                "--api-key=value-one",
                "LINEAR_TOKEN=value-two",
                "--access-token",
                "value-three",
                "--header",
                "Authorization: Bearer value-four",
                "--port",
                "value-five",
                "https://x.example/mcp?key=value-six&v=1",
                "--url=https://x.example/mcp?token=value-7a",
                "--header=X-Api-Key: value-eight",
            ],
        );
        assert_eq!(
            whole(
                &secrets,
                "value-one value-two value-three value-four value-five value-six value-7a value-eight x.example"
            ),
            "[hidden] [hidden] [hidden] [hidden] value-five [hidden] [hidden] [hidden] x.example"
        );
    }

    #[test]
    fn json_is_judged_by_its_own_keys() {
        let headers = r#"{"Authorization":"Bearer ntn_1234","Notion-Version":"2026-06-28"}"#;
        let config = r#"{"servers":[{"apiKey":"sk-12345","name":"linear-app"}],"tokens":3}"#;
        let secrets = of(
            &[("OPENAPI_MCP_HEADERS", headers)],
            &[
                "--config",
                config,
                "--config={\"password\":[\"in-a-list\"]}",
            ],
        );
        assert_eq!(
            whole(
                &secrets,
                "401 ntn_1234 2026-06-28 sk-12345 linear-app in-a-list"
            ),
            "401 [hidden] 2026-06-28 [hidden] linear-app [hidden]"
        );
    }

    #[test]
    fn what_an_address_carries() {
        const RANDOM: &str = "f3Kq9ZbX2mLw7TyRc5Vn";
        const ID: &str = "123e4567-e89b-12d3-a456-426614174000";
        let local = format!("https://a.example/s/{RANDOM}/mcp");
        let web = json!({ "id": "b", "name": "b", "transport": "http",
            "url": format!("https://user:p%40ss-word@b.example/{ID}/mcp?session={RANDOM}x") });
        let web = ResolvedMcp(serde_json::from_value(web).unwrap());
        let launch = of(
            &[],
            &[
                "mcp-remote",
                &local,
                "https://ghp1aB2cD3eF4gH5iJ6k@c.example",
            ],
        );
        assert_eq!(
            whole(&launch, &format!("GET {local}: 404, ghp1aB2cD3eF4gH5iJ6k")),
            "GET https://a.example/s/[hidden]/mcp: 404, [hidden]"
        );
        let secrets = Secrets::of(None, &[web]);
        assert_eq!(
            whole(
                &secrets,
                &format!("/{ID}/mcp {RANDOM}x p%40ss-word p@ss-word user b.example")
            ),
            "/[hidden]/mcp [hidden] [hidden] [hidden] user b.example"
        );
    }

    #[test]
    fn a_plain_password_that_is_printed_encoded() {
        let secrets = of(&[("DB_PASSWORD", "p@ss word/1é")], &[]);
        assert_eq!(whole(&secrets, "p%40ss%20word%2F1%C3%A9"), "[hidden]");
        // No text once it is read, so it stays what it was.
        let secrets = of(&[("DB_PASSWORD", "100%ff%zz%4")], &[]);
        assert_eq!(whole(&secrets, "100%ff%zz%4"), "[hidden]");
    }

    #[test]
    fn a_value_that_the_settings_mark_as_secret() {
        let server = |marked: &[&str]| {
            let marked: Vec<String> = marked.iter().map(|name| filled_in(name)).collect();
            let spec = json!({ "id": "a", "name": "a", "transport": "stdio", "command": "node",
                "env": [{ "key": "WORKSPACE", "value": "my-place" }, { "key": "DIR", "value": "./a/place" }],
                "headers": [{ "key": "Cookie", "value": "from-header" }], "secretKeys": marked });
            Secrets::of(None, &[ResolvedMcp(serde_json::from_value(spec).unwrap())])
        };
        let text = "my-place ./a/place from-header";
        assert_eq!(whole(&server(&[]), text), text);
        assert_eq!(
            whole(&server(&["WORKSPACE", "DIR", "Cookie"]), text),
            "[hidden] [hidden] [hidden]"
        );
        assert_eq!(
            whole(&server(&["DIR"]), text),
            "my-place [hidden] from-header"
        );
    }

    #[test]
    fn a_value_is_found_in_every_form_it_is_printed() {
        let secrets = of(
            &[
                ("DSN_KEY", r"file=C:\data\my.db;pw=1"),
                ("A_TOKEN", "it\"s \\ me"),
                ("BELL_KEY", "it\u{7}rings\n"),
            ],
            &[],
        );
        for (text, shown) in [
            (r"at file=C:\data\my.db;pw=1", "at [hidden]"),
            (
                r#"{"dsn":"file=C:\\data\\my.db;pw=1"}"#,
                r#"{"dsn":"[hidden]"}"#,
            ),
            (
                r#""{\"t\":\"it\\\"s \\\\ me\"}""#,
                r#""{\"t\":\"[hidden]\"}""#,
            ),
            (r#"bad it"s \ me"#, "bad [hidden]"),
            (r#"{"t":"it\"s \\ me"}"#, r#"{"t":"[hidden]"}"#),
            ("Env(\"it\\u{7}rings\\n\")", "Env(\"[hidden]\\n\")"),
            ("\"it\\u0007rings\\n\"", "\"[hidden]\\n\""),
        ] {
            assert_eq!(whole(&secrets, text), shown, "{text}");
        }
    }

    #[test]
    fn secrets_that_hold_or_overlap_each_other() {
        let secrets = of(
            &[
                ("A_KEY", "abcdefgh12"),
                ("B_KEY", "gh12xyz789"),
                ("C_KEY", "abcdefgh"),
            ],
            &[],
        );
        assert_eq!(whole(&secrets, "<abcdefgh12xyz789>"), "<[hidden]>");
        assert_eq!(whole(&secrets, "abcdefgh12 abcdefgh"), "[hidden] [hidden]");
        let secrets = of(&[("A_KEY", "aaaaaaaa")], &[]);
        assert_eq!(whole(&secrets, "<aaaaaaaaaaaa>"), "<[hidden]>");
    }

    #[test]
    fn a_text_is_cut_after_its_secrets_are_gone() {
        let secrets = of(&[("A_KEY", "hush-hush-hush")], &[]);
        let first = |text: &str, count| redact(&secrets, text, Part::First(count));
        assert_eq!(first("bad hush-hush-hush here", 12), "bad [hidden]…");
        assert_eq!(first("bad hush-hush-hush", 12), "bad [hidden]");
        assert_eq!(first("ééé", 2), "éé…");
    }

    #[test]
    fn a_tail_that_starts_inside_a_secret_loses_that_piece() {
        let secrets = of(&[("A_KEY", "sésame\"open")], &[]);
        let rest = format!(" and {} sésame\"open", "x".repeat(CUT_TAIL));
        let hidden = rest.replace("sésame\"open", HIDDEN);
        let tail = |text: &str| redact(&secrets, text, Part::Tail);
        let cut_character = format!("{}same\"open", char::REPLACEMENT_CHARACTER);
        for start in [
            "ésame\"open",
            "\\\"open",
            "n",
            "sésame\"open",
            &cut_character,
        ] {
            let text = format!("{start}{rest}");
            assert_eq!(tail(&text), format!("[hidden]{hidden}"), "{start}");
        }
        assert_eq!(tail(&format!("a line{rest}")), format!("a line{hidden}"));
        // A short one is whole, so its first letters are nobody's secret.
        assert_eq!(tail("no such file"), "no such file");
        assert_eq!(whole(&secrets, &format!("n{rest}")), format!("n{hidden}"));
    }

    #[test]
    fn nothing_to_hide_changes_nothing() {
        for part in [Part::Whole, Part::Tail, Part::First(3)] {
            assert_eq!(redact(&Secrets::default(), "abc", part), "abc");
            assert_eq!(redact(&Secrets::default(), "", part), "");
        }
    }
}
