//! The server process a session talks to: how it is started, its password, its address, and
//! the HTTP client. Nothing from here may show the password, a URL or the server's own words.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tauri_plugin_http::reqwest::{
    self, redirect, Client, ClientBuilder, Method, RequestBuilder, Response, Url,
};

use super::super::contract::Access;
use super::super::driver::{Launch, ResolvedMcp};
use crate::agent::instructions::{self, Major};
use crate::error::{AppError, AppResult};
use crate::opencode2::{
    classify_version, parse_model_catalog, pick_variant, project_disable_env, settings_text, Cli,
    ModelCatalog, Version, VersionRefusal, CONTENT_ENV,
};

/// The only 2.x whose `serve` was measured; the one-shot runner takes the older ones.
const OLDEST_LIVE: Version = Version::new(2, 6, 6);

/// The address is the default already. Naming it keeps a later default from opening the port
/// to the network.
pub(super) const ARGS: [&str; 6] = ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"];

pub(super) const CALL_LIMIT: Duration = Duration::from_secs(10);
const REPLY_BYTES: usize = 32 * 1024 * 1024;

/// Where opencode runs commands on Windows, at every level: in PowerShell more commands can write
/// a file without asking. `None` on other systems, and on Windows when there is no Git Bash to use.
pub(super) fn git_bash() -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    usable_shell(&crate::pty::find_git_bash()?)
}

/// The shell opencode is told to use: Git Bash, or else Windows PowerShell 5.1 by its whole
/// name. Left to itself opencode takes the Store's PowerShell, which starts programs outside
/// our process tree, where they outlive the session.
pub(super) fn shell() -> Option<String> {
    git_bash().or_else(windows_powershell)
}

pub(super) fn windows_powershell() -> Option<String> {
    let windows = std::env::var_os("SystemRoot").filter(|_| cfg!(windows))?;
    let path = Path::new(&windows).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    usable_shell(&path).filter(|_| path.is_file())
}

/// opencode expands `{env:…}` in the text this goes into, so a brace can't be sent.
fn usable_shell(path: &Path) -> Option<String> {
    let path = path.to_str()?.replace('\\', "/");
    (!path.contains(['{', '}'])).then_some(path)
}

/// Whether the opencode that printed `version` can run live.
pub(super) fn is_live_version(version: Option<&str>) -> bool {
    version.is_some_and(
        |text| matches!(classify_version(text), Ok(Cli::V2(version)) if version >= OLDEST_LIVE),
    )
}

/// Whether opencode said which version it is. One that can't be read says nothing about age.
pub(super) fn is_readable_version(version: Option<&str>) -> bool {
    version.is_some_and(|text| {
        !matches!(
            classify_version(text),
            Err(VersionRefusal::Unparseable { .. })
        )
    })
}

/// Whether the variable GitDesktop needs already holds settings of the user's, which its own
/// would replace.
pub(super) fn has_inherited_content(launch: &Launch, own: Option<String>) -> bool {
    let launched = launch
        .env
        .iter()
        .rev()
        .find(|(name, _)| name == CONTENT_ENV)
        .map(|(_, value)| value.clone());
    launched.or(own).is_some_and(|value| !value.is_empty())
}

/// 244 random bits from the operating system. No `Debug`, `Display` or `Serialize`: only the
/// start-up environment and the `Authorization` header read it.
pub(super) struct Password(String);

impl Password {
    pub(super) fn new() -> Self {
        let half = || uuid::Uuid::new_v4().simple().to_string();
        Self(half() + &half())
    }
}

/// What the names of a connection's picked servers begin with. The random part is there because
/// a repository can name a server of its own, and one with a name we allow would start unasked.
pub(super) fn server_mark() -> String {
    let random = uuid::Uuid::new_v4().simple().to_string();
    format!("gd-{}-", &random[..8])
}

/// What follows a mark of `server_mark` in `name`, whichever connection made it.
pub(super) fn past_mark(name: &str) -> Option<&str> {
    let (random, rest) = name.strip_prefix("gd-")?.split_once('-')?;
    let is_mark = random.len() == 8 && random.bytes().all(|b| b.is_ascii_hexdigit());
    (is_mark && !rest.is_empty()).then_some(rest)
}

/// The name a picked server runs under.
pub(super) fn server_name(mark: &str, server: &ResolvedMcp) -> String {
    format!("{mark}{}", server.0.name)
}

/// `server` with its program as a whole path, or `None` when there is no such program. Given a
/// bare name, opencode looks in the repository before it looks on `PATH`. `path` is opencode's
/// own `PATH`, whose order decides which of two versions runs.
pub(super) async fn with_whole_command(
    server: &ResolvedMcp,
    path: Option<&str>,
) -> Option<ResolvedMcp> {
    let command = server.0.command.trim();
    if server.0.transport != "stdio" || command.contains(['/', '\\', ':']) {
        return Some(server.clone());
    }
    let own_path = server.0.env.iter().find(|pair| match cfg!(windows) {
        true => pair.key.eq_ignore_ascii_case("PATH"),
        false => pair.key == "PATH",
    });
    let paths = own_path
        .map(|pair| pair.value.as_str())
        .into_iter()
        .chain(path);
    let mut found = paths.filter_map(|path| crate::agent::find_on_path(command, path));
    let found = match found.next() {
        Some(found) => Some(found),
        None => crate::agent::resolve_named(&[command], None).await,
    };
    let found = found.filter(|found| found.is_absolute())?;
    let mut server = server.clone();
    server.0.command = found.to_str()?.to_string();
    Some(server)
}

/// `launch` with what the driver adds for a session in `repo`. The agent's commands can read the
/// settings text, so it holds no secret.
pub(super) fn prepared(
    launch: &Launch,
    repo: &Path,
    password: &Password,
    shell: Option<&str>,
    access: Access,
    server_names: &[String],
) -> Launch {
    let policy = |action: &str, resource: &str, effect: &str| json!({ "action": action, "resource": resource, "effect": effect });
    let mut policies = vec![
        policy("experimental.permission.save", "*", "deny"),
        policy("mcp.use", "*", "deny"),
    ];
    let names = server_names.iter();
    policies.extend(names.map(|name| policy("mcp.use", name, "allow")));
    let mut content = json!({
        "update": "disable",
        "share": "disabled",
        "automations": false,
        "experimental": { "todo": true },
        "policies": policies,
    });
    if let Some(shell) = shell {
        content["shell"] = json!(shell);
    }
    if access == Access::Research {
        // Without a provider the first search opens a form nobody can fill in.
        content["websearch"] = json!({ "provider": "exa" });
    }
    let reads = access != Access::Edit;
    let instructions = instructions::on_this_computer(reads, Major::Two, None, repo, &launch.cwd);
    if !instructions.is_empty() {
        content["instructions"] = json!(instructions);
    }
    let mut launch = launch.clone();
    let mut add = |name: &str, value: String| launch.env.push((name.into(), value));
    add("OPENCODE_PASSWORD", password.0.clone());
    // A build that reads only the older name must not run without a password.
    add("OPENCODE_SERVER_PASSWORD", password.0.clone());
    add(CONTENT_ENV, settings_text(&content));
    add("OPENCODE_DISABLE_MODELS_FETCH", "1".into());
    if reads {
        for (name, value) in project_disable_env() {
            add(name, value);
        }
    }
    // Last, so no pair of the launch can undo it.
    let pairs = launch.env.iter();
    let pairs: Vec<(&str, String)> = pairs
        .map(|(name, value)| (name.as_str(), value.clone()))
        .collect();
    if let Some((name, types)) = crate::repo_programs::opencode_pathext(repo, &pairs) {
        launch.env.push((name.into(), types));
    }
    launch
}

/// The address in a line the server printed: `None` for any other line, an error for an
/// address that isn't this computer's own.
pub(super) fn address(line: &str) -> Option<Result<Url, ()>> {
    let line: Value = serde_json::from_str(line).ok()?;
    let url = Url::parse(line.get("url")?.as_str()?);
    Some(url.map_err(|_| ()).and_then(|url| {
        let host = url.host_str().unwrap_or_default();
        // Never a name: what `localhost` means is up to the computer's settings.
        let loopback = match host.trim_matches(['[', ']']).parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => ip.is_loopback(),
            Ok(IpAddr::V6(ip)) => ip == Ipv6Addr::LOCALHOST,
            Err(_) => false,
        };
        let usable = loopback && url.scheme() == "http" && url.port().is_some_and(|port| port != 0);
        usable.then_some(url).ok_or(())
    }))
}

/// Why a request came to nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum CallError {
    TimedOut,
    Lost,
    Unreadable,
    Refused { status: u16, tag: String },
}

impl CallError {
    /// The error's own text holds the URL, and with it the user's folder, so only its kind
    /// is kept.
    fn from_transport(error: reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::TimedOut
        } else {
            Self::Lost
        }
    }
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TimedOut => f.write_str("opencode didn't answer in time."),
            Self::Lost => f.write_str("opencode's connection was lost."),
            Self::Unreadable => f.write_str("opencode sent something GitDesktop can't read."),
            Self::Refused { status, .. } => write!(f, "opencode refused a request ({status})."),
        }
    }
}

impl From<CallError> for AppError {
    fn from(error: CallError) -> Self {
        AppError::Command(error.to_string())
    }
}

/// One request. `Url` and `serde_json` put every part in, so no text is joined by hand.
pub(super) struct Call<'a> {
    method: Method,
    path: &'a [&'a str],
    query: Vec<(&'a str, &'a str)>,
    body: Option<Value>,
    limit: Duration,
}

impl<'a> Call<'a> {
    fn new(method: Method, path: &'a [&'a str], body: Option<Value>) -> Self {
        Self {
            method,
            path,
            query: Vec::new(),
            body,
            limit: CALL_LIMIT,
        }
    }

    pub(super) fn get(path: &'a [&'a str]) -> Self {
        Self::new(Method::GET, path, None)
    }

    pub(super) fn post(path: &'a [&'a str], body: Value) -> Self {
        Self::new(Method::POST, path, Some(body))
    }

    pub(super) fn put(path: &'a [&'a str], body: Value) -> Self {
        Self::new(Method::PUT, path, Some(body))
    }

    pub(super) fn patch(path: &'a [&'a str], body: Value) -> Self {
        Self::new(Method::PATCH, path, Some(body))
    }

    pub(super) fn delete(path: &'a [&'a str]) -> Self {
        Self::new(Method::DELETE, path, None)
    }

    pub(super) fn query(mut self, name: &'a str, value: &'a str) -> Self {
        self.query.push((name, value));
        self
    }

    pub(super) fn within(mut self, limit: Duration) -> Self {
        self.limit = limit;
        self
    }
}

/// Talks to one server on this computer.
pub(super) struct Http {
    client: Client,
    base: Url,
    password: Password,
}

impl Http {
    pub(super) fn new(base: Url, password: Password) -> AppResult<Self> {
        Self::build(Client::builder(), base, password)
    }

    fn build(client: ClientBuilder, base: Url, password: Password) -> AppResult<Self> {
        let client = client
            // The user's proxy, or a redirect, would be handed the password.
            .no_proxy()
            .redirect(redirect::Policy::none())
            .build()
            .map_err(|_| AppError::Command("GitDesktop couldn't connect to opencode.".into()))?;
        Ok(Self {
            client,
            base,
            password,
        })
    }

    fn request(&self, call: &Call<'_>) -> RequestBuilder {
        let mut url = self.base.clone();
        if let Ok(mut path) = url.path_segments_mut() {
            path.clear().push("api").extend(call.path);
        }
        if !call.query.is_empty() {
            url.query_pairs_mut().extend_pairs(&call.query);
        }
        let request = self
            .client
            .request(call.method.clone(), url)
            .basic_auth("opencode", Some(&self.password.0));
        match &call.body {
            Some(body) => request
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body.to_string()),
            None => request,
        }
    }

    /// The reply's JSON without the `data` envelope most routes have.
    pub(super) async fn call(&self, call: Call<'_>) -> Result<Value, CallError> {
        let mut reply = self.whole(call).await?;
        Ok(match reply.get_mut("data") {
            Some(data) => data.take(),
            None => reply,
        })
    }

    /// The reply's JSON as it came; `Null` for an empty one.
    pub(super) async fn whole(&self, call: Call<'_>) -> Result<Value, CallError> {
        let request = self.request(&call).timeout(call.limit);
        let response = request.send().await.map_err(CallError::from_transport)?;
        let status = response.status();
        let body = read(response).await?;
        if !status.is_success() {
            let body: Value = serde_json::from_slice(&body).unwrap_or_default();
            return Err(CallError::Refused {
                status: status.as_u16(),
                tag: body["_tag"].as_str().unwrap_or_default().to_string(),
            });
        }
        if body.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&body).map_err(|_| CallError::Unreadable)
    }

    /// Opens the event stream. `limit` is for its headers: the stream itself has no end.
    pub(super) async fn events(&self, limit: Duration) -> Result<Response, CallError> {
        let request = self.request(&Call::get(&["event"])).send();
        let response = tokio::time::timeout(limit, request)
            .await
            .map_err(|_| CallError::TimedOut)?
            .map_err(CallError::from_transport)?;
        if !response.status().is_success() {
            return Err(CallError::Refused {
                status: response.status().as_u16(),
                tag: String::new(),
            });
        }
        Ok(response)
    }
}

async fn read(mut response: Response) -> Result<Vec<u8>, CallError> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(CallError::from_transport)? {
        if body.len() + chunk.len() > REPLY_BYTES {
            return Err(CallError::Unreadable);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// What opencode is told about a picked server. Its values go nowhere else. Without
/// `codemode: false` its tools hide behind one that can't be asked about.
pub(super) fn server_config(ResolvedMcp(server): &ResolvedMcp) -> Value {
    let pairs = |list: &[crate::mcp::KeyValue]| {
        let pairs = list
            .iter()
            .map(|pair| (pair.key.clone(), json!(pair.value)));
        Value::Object(pairs.collect())
    };
    if server.transport == "stdio" {
        let command: Vec<&String> = std::iter::once(&server.command)
            .chain(&server.args)
            .collect();
        json!({
            "type": "local",
            "command": command,
            "environment": pairs(&server.env),
            "codemode": false,
        })
    } else {
        json!({
            "type": "remote",
            "url": server.url,
            "headers": pairs(&server.headers),
            "codemode": false,
        })
    }
}

const OTHER_KIND: &str = "opencode takes text files up to 256 KB and pictures up to 3.75 MB (PNG, JPEG, GIF or WebP). Send your message again without the other attachment.";
const LARGE_IMAGE: &str = "An attached picture is too large: opencode takes pictures up to 3.75 MB (PNG, JPEG, GIF or WebP). Send your message again without it.";
const LARGE_TEXT: &str = "An attached text file is too large: opencode takes text files up to 256 KB. Send your message again without it.";
/// The texts above and the page's own name these two.
const IMAGE_BYTES: u64 = 3_932_160;
const TEXT_BYTES: u64 = 256 * 1024;

/// The files of a prompt: an image inside the request, a text by its path. Attachments are
/// stored without an extension, so the first bytes say what each one is.
pub(super) async fn files(attachments: &[PathBuf]) -> AppResult<Vec<Value>> {
    use base64::Engine as _;
    use tokio::io::AsyncReadExt as _;
    let refused = |why: &str| AppError::Command(why.into());
    let unreadable = |_| AppError::Command("An attached file couldn't be read.".into());
    let mut files = Vec::new();
    for path in attachments {
        let size = tokio::fs::metadata(path).await.map_err(unreadable)?.len();
        // Of a larger file only what says its kind, for the reason.
        let most = if size > IMAGE_BYTES {
            8 * 1024
        } else {
            u64::MAX
        };
        let mut bytes = Vec::new();
        let opened = tokio::fs::File::open(path).await.map_err(unreadable)?;
        let mut part = opened.take(most);
        part.read_to_end(&mut bytes).await.map_err(unreadable)?;
        let image = image_type(&bytes);
        if size > IMAGE_BYTES && image.is_some() {
            return Err(refused(LARGE_IMAGE));
        }
        if let Some(mime) = image {
            let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
            files.push(json!({ "uri": format!("data:{mime};base64,{data}") }));
            continue;
        }
        // Only a part of a file can end inside a character.
        let is_text = !bytes.contains(&0)
            && std::str::from_utf8(&bytes)
                .map_or_else(|e| size > IMAGE_BYTES && e.error_len().is_none(), |_| true);
        if is_text && size > TEXT_BYTES {
            return Err(refused(LARGE_TEXT));
        }
        let uri = Url::from_file_path(path).ok().filter(|_| is_text);
        let uri = uri.ok_or_else(|| refused(OTHER_KIND))?;
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        files.push(json!({ "uri": uri.as_str(), "name": name }));
    }
    Ok(files)
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF8") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// The models a server offers, read from `GET /api/model`.
#[derive(Default)]
pub(super) struct Models {
    catalog: ModelCatalog,
    /// By `provider/model`: its context window, when it names one.
    pub(super) windows: HashMap<String, Option<u64>>,
}

/// A model and effort as opencode is told them.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Choice {
    provider: String,
    id: String,
    pub(super) variant: Option<String>,
    /// The model has nothing for the effort that was picked.
    pub(super) effort_ignored: bool,
}

impl Choice {
    pub(super) fn to_wire(&self) -> Value {
        let mut model = json!({ "providerID": self.provider, "id": self.id });
        if let Some(variant) = &self.variant {
            model["variant"] = json!(variant);
        }
        model
    }

    /// Whether `model`, as a session holds it, is this one.
    pub(super) fn is(&self, model: &Value) -> bool {
        model["providerID"] == self.provider.as_str()
            && model["id"] == self.id.as_str()
            && model["variant"].as_str() == self.variant.as_deref()
    }

    pub(super) fn name(&self) -> String {
        format!("{}/{}", self.provider, self.id)
    }
}

impl Models {
    pub(super) fn read(reply: &Value) -> Self {
        let entries = reply.as_array().into_iter().flatten();
        let windows = entries.filter_map(|model| {
            let window = model["limit"]["context"].as_u64().filter(|&size| size > 0);
            Some((model_name(model)?, window))
        });
        Self {
            windows: windows.collect(),
            catalog: parse_model_catalog(&reply.to_string()).unwrap_or_default(),
        }
    }

    /// `None` when opencode doesn't offer `model`, which is `provider/model` and may name its
    /// own variant after a `#`.
    pub(super) fn choose(&self, model: &str, effort: &str) -> Option<Choice> {
        let (name, own) = match model.split_once('#') {
            Some((name, variant)) => (name, Some(variant)),
            None => (model, None),
        };
        self.windows.get(name)?;
        let (provider, id) = name.split_once('/')?;
        let declared = self.catalog.variants(name);
        let variant = match own {
            Some(own) => Some(declared.iter().find(|variant| *variant == own)?.as_str()),
            None => pick_variant(effort, declared),
        };
        Some(Choice {
            provider: provider.into(),
            id: id.into(),
            variant: variant.map(str::to_string),
            effort_ignored: own.is_none() && variant.is_none() && !effort.trim().is_empty(),
        })
    }
}

/// `provider/model`, from any object that names both.
pub(super) fn model_name(model: &Value) -> Option<String> {
    Some(format!(
        "{}/{}",
        model["providerID"].as_str()?,
        model["id"].as_str()?
    ))
}

#[cfg(test)]
impl Http {
    /// A client that was given a proxy, as one from the environment would be.
    pub(super) fn behind_proxy(base: Url, password: Password, proxy: &str) -> Self {
        let proxy = reqwest::Proxy::all(proxy).unwrap();
        Self::build(Client::builder().proxy(proxy), base, password).unwrap()
    }
}

#[cfg(test)]
impl Password {
    pub(super) fn reveal(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
pub(super) fn usable_shell_for_tests(path: &str) -> Option<String> {
    usable_shell(Path::new(path))
}
