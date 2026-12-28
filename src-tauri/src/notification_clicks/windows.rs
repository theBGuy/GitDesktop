//! Windows toasts sent under the app's own id, and the COM activator that reports their
//! clicks. With the app running, one click arrives through the activator AND the toast's
//! in-process `Activated`; from Action Center after a restart, or with the app closed, only
//! through the activator. Both lead to [`super::clicked`], which counts it once.

use std::ffi::{c_void, OsString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use sha1::{Digest, Sha1};
use tauri::{AppHandle, Manager};
use uuid::Uuid;
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::Win32::Foundation::CLASS_E_NOAGGREGATION;
use windows::Win32::System::Com::{
    CoInitializeEx, CoRegisterClassObject, CoUninitialize, IClassFactory, IClassFactory_Impl,
    CLSCTX_LOCAL_SERVER, COINIT_MULTITHREADED, REGCLS_MULTIPLEUSE,
};
use windows::Win32::UI::Notifications::{
    INotificationActivationCallback, INotificationActivationCallback_Impl,
    NOTIFICATION_USER_INPUT_DATA,
};
use windows::UI::Notifications::{
    ToastActivatedEventArgs, ToastNotification, ToastNotificationManager,
};
use windows_core::{h, implement, IInspectable, IUnknown, Interface, Ref, BOOL, GUID, HSTRING};
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

use super::{NotificationClicks, MAX_LAUNCH_BYTES};
use crate::error::{AppError, AppResult};

/// How many sent toasts stay alive to report their clicks in-process.
const MAX_SENT: usize = 20;

/// The argument Windows starts the closed app with, before its own `-Embedding`.
const START_ARG: &str = "--from-notification";

/// Hashed with the app identifier into the activator's class id.
const ACTIVATOR_PREFIX: &str = "gitdesktop notification activator:";

type OnClick = Arc<dyn Fn(&str) + Send + Sync>;

/// What cargo leaves beside a build. Cargo 1.100 makes no `.fingerprint` there; the lock
/// was present with 1.91, 1.99 and 1.100.
const CARGO_MARKERS: [&str; 2] = [".cargo-lock", ".fingerprint"];

/// Whether an exe at this path sends its own toasts and registers for their clicks. A cargo
/// build's entries would replace the installed app's, and the MCP copy's would have Windows
/// start a program the updater can't close.
fn sends_own(exe: &Path, debug_build: bool) -> bool {
    let named = |path: &Path, name: &str| {
        path.file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case(name))
    };
    let in_cargo_output = exe.parent().is_some_and(|folder| {
        (named(folder, "debug") || named(folder, "release"))
            && folder.ancestors().skip(1).any(|a| named(a, "target"))
    });
    let mcp_copy = named(exe, crate::mcp_launcher::LAUNCHER_FILE);
    !debug_build && !in_cargo_output && !mcp_copy
}

/// [`sends_own`], and not in a cargo output folder of another name (`CARGO_TARGET_DIR`).
fn is_installed(exe: &Path, debug_build: bool) -> bool {
    sends_own(exe, debug_build)
        && !CARGO_MARKERS
            .iter()
            .any(|marker| exe.with_file_name(marker).exists())
}

/// The running exe, when it [`is_installed`]. A test build never counts, since a release
/// one has no debug assertions and its folder doesn't give it away.
fn own_exe() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .filter(|exe| is_installed(exe, cfg!(any(debug_assertions, test))))
}

/// The activator's class id. Derived from the identifier so a build with another one can't
/// take over the installed app's; it lives in users' registries, so it must never change.
fn activator_id(identifier: &str) -> Uuid {
    let digest = Sha1::new()
        .chain_update(ACTIVATOR_PREFIX)
        .chain_update(identifier)
        .finalize();
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    uuid::Builder::from_custom_bytes(bytes).into_uuid()
}

/// A value under HKEY_CURRENT_USER; an empty `name` is the key's default value.
#[derive(Debug, PartialEq)]
struct RegistryEntry {
    subkey: String,
    name: &'static str,
    text: String,
}

/// What tells Windows which class receives our clicks, and which program holds that class.
/// Empty for an exe path that isn't Unicode.
fn registry_entries(identifier: &str, exe: &Path) -> Vec<RegistryEntry> {
    let Some(exe) = exe.to_str() else {
        return Vec::new();
    };
    let id = format!("{{{:X}}}", activator_id(identifier));
    vec![
        RegistryEntry {
            subkey: format!(r"Software\Classes\CLSID\{id}\LocalServer32"),
            name: "",
            text: format!(r#""{exe}" {START_ARG}"#),
        },
        RegistryEntry {
            subkey: format!(r"Software\Classes\AppUserModelId\{identifier}"),
            name: "CustomActivator",
            text: id,
        },
    ]
}

fn write_entries(entries: &[RegistryEntry]) {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    for entry in entries {
        let written = user
            .create_subkey(&entry.subkey)
            .and_then(|(key, _)| key.set_value(entry.name, &entry.text));
        if let Err(e) = written {
            eprintln!(
                "gitdesktop: registering for notification clicks failed at {}: {e}",
                entry.subkey
            );
        }
    }
}

/// Hands a click on. A panic must not unwind into COM, which would end the app.
fn deliver(on_click: &OnClick, launch: &str) {
    let _ = catch_unwind(AssertUnwindSafe(|| on_click(launch)));
}

#[implement(INotificationActivationCallback)]
struct ClickCallback {
    on_click: OnClick,
}

impl INotificationActivationCallback_Impl for ClickCallback_Impl {
    fn Activate(
        &self,
        _app_id: &windows_core::PCWSTR,
        launch: &windows_core::PCWSTR,
        _inputs: *const NOTIFICATION_USER_INPUT_DATA,
        _input_count: u32,
    ) -> windows_core::Result<()> {
        let launch = if launch.is_null() {
            String::new()
        } else {
            // SAFETY: not null, and COM passes a NUL-terminated string valid for this call.
            unsafe { launch.to_string() }.unwrap_or_default()
        };
        deliver(&self.on_click, &launch);
        Ok(())
    }
}

#[implement(IClassFactory)]
struct ClickFactory {
    on_click: OnClick,
}

impl IClassFactory_Impl for ClickFactory_Impl {
    fn CreateInstance(
        &self,
        outer: Ref<IUnknown>,
        iid: *const GUID,
        object: *mut *mut c_void,
    ) -> windows_core::Result<()> {
        if !outer.is_null() {
            if !object.is_null() {
                // SAFETY: not null, and COM passes a writable out-pointer.
                unsafe { *object = std::ptr::null_mut() };
            }
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let callback: IUnknown = ClickCallback {
            on_click: self.on_click.clone(),
        }
        .into();
        // SAFETY: `query` checks both pointers for null, and COM passes valid ones.
        unsafe { callback.query(iid, object) }.ok()
    }

    fn LockServer(&self, _lock: BOOL) -> windows_core::Result<()> {
        Ok(())
    }
}

/// Joins this thread to the multithreaded apartment and runs `step` in it. The thread stays
/// joined when `step` succeeds and leaves the apartment when it fails. `step` owns the COM
/// objects it makes, so they are released before that.
fn in_multithreaded_apartment(
    step: impl FnOnce() -> windows_core::Result<()>,
) -> windows_core::Result<()> {
    // SAFETY: a plain COM call; a failed one joins nothing and returns here.
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok()?;
    let done = step();
    if done.is_err() {
        // SAFETY: balances the successful call above, on the same thread.
        unsafe { CoUninitialize() };
    }
    done
}

/// Offers the activator in the multithreaded apartment, so a busy window thread can't hold
/// a click up.
fn register_activator(id: Uuid, on_click: OnClick) -> windows_core::Result<()> {
    in_multithreaded_apartment(move || {
        let factory: IClassFactory = ClickFactory { on_click }.into();
        // SAFETY: a plain COM call inside the apartment, which this thread keeps once it
        // succeeds; COM holds its own reference to the factory, and the registration ends
        // with the process.
        unsafe {
            CoRegisterClassObject(
                &GUID::from_u128(id.as_u128()),
                &factory,
                CLSCTX_LOCAL_SERVER,
                REGCLS_MULTIPLEUSE,
            )
        }?;
        Ok(())
    })
}

/// Whether `args`, without the program's name, are those Windows starts the closed app with
/// for a click. Only the first counts: a link's sender can add words behind it.
fn started_by_a_click(args: impl IntoIterator<Item = OsString>) -> bool {
    args.into_iter().next().is_some_and(|arg| arg == START_ARG)
}

pub(super) fn start(app: &AppHandle) {
    let Some(exe) = own_exe() else {
        return;
    };
    // Ahead of the thread: once that registers, the click can arrive.
    if started_by_a_click(std::env::args_os().skip(1)) {
        app.state::<NotificationClicks>()
            .started_by_a_click(app.state::<crate::launch::LaunchSlot>().started_at());
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("notification-clicks".into())
        .spawn(move || {
            let identifier = app.config().identifier.clone();
            let on_click: OnClick = Arc::new(move |launch| super::clicked(&app, launch));
            let registered = register_activator(activator_id(&identifier), on_click);
            // At every start, equal or not: COM can keep answering "class not registered"
            // over correct entries until they are written again.
            write_entries(&registry_entries(&identifier, &exe));
            match registered {
                // The apartment, and the calls into it, end with this thread.
                Ok(()) => loop {
                    std::thread::park();
                },
                Err(e) => {
                    eprintln!("gitdesktop: notification clicks can't reach this process: {e}")
                }
            }
        });
    if let Err(e) = spawned {
        eprintln!("gitdesktop: the notification click thread didn't start: {e}");
    }
}

/// The toast document tauri-plugin-notification builds for a title and a body, so both
/// senders look and sound alike, plus `launch`. The empty second text is the plugin's too.
fn toast_xml(title: &str, body: Option<&str>, launch: &str) -> windows_core::Result<XmlDocument> {
    let doc = XmlDocument::new()?;
    let toast = doc.CreateElement(h!("toast"))?;
    toast.SetAttribute(h!("duration"), h!("short"))?;
    toast.SetAttribute(h!("launch"), &HSTRING::from(launch))?;
    let binding = doc.CreateElement(h!("binding"))?;
    binding.SetAttribute(h!("template"), h!("ToastGeneric"))?;
    for (id, content) in [
        (h!("1"), title),
        (h!("2"), ""),
        (h!("3"), body.unwrap_or_default()),
    ] {
        let text = doc.CreateElement(h!("text"))?;
        text.SetAttribute(h!("id"), id)?;
        text.SetInnerText(&HSTRING::from(content))?;
        binding.AppendChild(&text)?;
    }
    let visual = doc.CreateElement(h!("visual"))?;
    visual.AppendChild(&binding)?;
    toast.AppendChild(&visual)?;
    let audio = doc.CreateElement(h!("audio"))?;
    audio.SetAttribute(h!("silent"), h!("true"))?;
    toast.AppendChild(&audio)?;
    doc.AppendChild(&toast)?;
    Ok(doc)
}

/// The `launch` text of an in-process activation; empty when there is none.
fn activated_launch(args: Ref<IInspectable>) -> String {
    args.as_ref()
        .and_then(|args| args.cast::<ToastActivatedEventArgs>().ok())
        .and_then(|args| args.Arguments().ok())
        .map(|launch| launch.to_string_lossy())
        .unwrap_or_default()
}

fn send(
    app_id: &str,
    doc: &XmlDocument,
    on_click: OnClick,
) -> windows_core::Result<ToastNotification> {
    let toast = ToastNotification::CreateToastNotification(doc)?;
    toast.Activated(&TypedEventHandler::new(
        move |_, args: Ref<IInspectable>| {
            deliver(&on_click, &activated_launch(args));
            Ok(())
        },
    ))?;
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?.Show(&toast)?;
    Ok(toast)
}

/// Shows a toast under the app's own id. Blocks on Windows' notification service.
pub(super) fn show(
    app: &AppHandle,
    title: &str,
    body: Option<&str>,
    click: Option<Value>,
) -> AppResult<bool> {
    if own_exe().is_none() {
        return Ok(false);
    }
    let launch = super::launch_text(Uuid::new_v4(), click);
    // A click on it could not be read back.
    if launch.len() > MAX_LAUNCH_BYTES {
        return Err(AppError::Command(
            "the notification's click data is too long".into(),
        ));
    }
    let handle = app.clone();
    let on_click: OnClick = Arc::new(move |launch| super::clicked(&handle, launch));
    let toast = toast_xml(title, body, &launch)
        .and_then(|doc| send(&app.config().identifier, &doc, on_click))
        .map_err(|e| AppError::Command(format!("Windows refused the notification: {e}")))?;
    let clicks = app.state::<NotificationClicks>();
    super::push_capped(&mut super::lock(&clicks.sent), toast, MAX_SENT);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use std::os::windows::ffi::OsStringExt;
    use std::sync::Mutex;

    use windows::Win32::Foundation::{E_FAIL, E_NOINTERFACE, E_POINTER, RPC_E_CHANGED_MODE};
    use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;
    use windows_core::PCWSTR;

    use super::*;
    use crate::source_scan::{first_failing, flips, fn_text, open_text, spliced, Scan};

    const IDENTIFIER: &str = "com.thebguy.gitdesktop";

    /// Collects the texts it is called with.
    fn recorder() -> (OnClick, Arc<Mutex<Vec<String>>>) {
        let texts = Arc::new(Mutex::new(Vec::new()));
        let sink = texts.clone();
        let on_click: OnClick = Arc::new(move |t| sink.lock().unwrap().push(t.to_string()));
        (on_click, texts)
    }

    #[test]
    fn only_an_installed_release_build_sends_its_own() {
        let mcp_copy = crate::mcp_launcher::LAUNCHER_FILE.to_uppercase();
        let mcp_copy = format!(r"C:\Data\bin\{mcp_copy}");
        for (exe, debug_build, expected) in [
            (r"C:\Program Files\GitDesktop\gitdesktop.exe", false, true),
            (r"C:\Program Files\GitDesktop\gitdesktop.exe", true, false),
            (r"C:\src\app\target\debug\gitdesktop.exe", false, false),
            (r"C:\src\app\target\release\gitdesktop.exe", false, false),
            (r"C:\src\app\TARGET\Release\gitdesktop.exe", false, false),
            (
                r"C:\src\app\target\x86_64-pc-windows-msvc\release\gitdesktop.exe",
                false,
                false,
            ),
            (r"C:\on target\release notes\gitdesktop.exe", false, true),
            (r"C:\my-target\release\gitdesktop.exe", false, true),
            (r"C:\target\GitDesktop\gitdesktop.exe", false, true),
            (r"C:\release\gitdesktop.exe", false, true),
            (r"C:\Data\bin\GitDesktop-MCP.exe", false, false),
            (&mcp_copy, false, false),
        ] {
            assert_eq!(
                sends_own(Path::new(exe), debug_build),
                expected,
                "{exe}, debug build: {debug_build}"
            );
        }
    }

    #[test]
    fn a_cargo_output_folder_of_any_name_is_no_install() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("gitdesktop.exe");
        assert!(is_installed(&exe, false));
        assert!(!is_installed(&exe, true));

        let fingerprint = dir.path().join(".fingerprint");
        std::fs::create_dir(&fingerprint).unwrap();
        assert!(!is_installed(&exe, false));
        std::fs::remove_dir(&fingerprint).unwrap();
        assert!(is_installed(&exe, false));

        std::fs::write(dir.path().join(".cargo-lock"), "").unwrap();
        assert!(!is_installed(&exe, false));
    }

    #[test]
    fn the_test_binary_never_sends_or_registers() {
        assert_eq!(own_exe(), None);
    }

    #[test]
    fn the_activator_id_never_changes() {
        let id = activator_id(IDENTIFIER);
        assert_eq!(id.to_string(), "6b38f401-f235-8fa5-a650-f55ed79c8cb9");
        assert_eq!(id.get_version(), Some(uuid::Version::Custom));
        assert_eq!(id.get_variant(), uuid::Variant::RFC4122);
        assert_ne!(id, activator_id("com.thebguy.gitdesktop.test"));
    }

    #[test]
    fn the_registry_entries_name_the_class_and_the_quoted_exe() {
        let exe = Path::new(r"C:\Program Files\GitDesktop\gitdesktop.exe");
        assert_eq!(
            registry_entries(IDENTIFIER, exe),
            [
                RegistryEntry {
                    subkey: r"Software\Classes\CLSID\{6B38F401-F235-8FA5-A650-F55ED79C8CB9}\LocalServer32"
                        .into(),
                    name: "",
                    text: r#""C:\Program Files\GitDesktop\gitdesktop.exe" --from-notification"#
                        .into(),
                },
                RegistryEntry {
                    subkey: r"Software\Classes\AppUserModelId\com.thebguy.gitdesktop".into(),
                    name: "CustomActivator",
                    text: "{6B38F401-F235-8FA5-A650-F55ED79C8CB9}".into(),
                },
            ]
        );
    }

    #[test]
    fn an_exe_path_that_is_not_unicode_registers_nothing() {
        let exe = PathBuf::from(std::ffi::OsString::from_wide(&[0x43, 0x3a, 0x5c, 0xd800]));
        assert_eq!(registry_entries(IDENTIFIER, &exe), []);
    }

    #[test]
    fn the_toast_is_the_plugins_plus_launch() {
        let title = r#"<b>"Fix" & 'ship'</b>"#;
        let launch = r#"{"click":{"repoPath":"C:\\Users\\é & <x>"}}"#;
        // What tauri-winrt-notification 0.8.1 builds for notify-rust 4.19.0's title, empty
        // subtitle, body, short duration and no sound.
        let expected = |body: &str| {
            format!(
                "<toast duration=\"short\" launch=\"{}\"><visual><binding template=\"ToastGeneric\">\
                 <text id=\"1\">&lt;b&gt;\"Fix\" &amp; 'ship'&lt;/b&gt;</text>\
                 <text id=\"2\"></text>\
                 <text id=\"3\">{body}</text>\
                 </binding></visual><audio silent=\"true\"/></toast>",
                "{&quot;click&quot;:{&quot;repoPath&quot;:&quot;C:\\\\Users\\\\é &amp; &lt;x&gt;&quot;}}",
            )
        };
        for (body, inner) in [(Some("a < b && c"), "a &lt; b &amp;&amp; c"), (None, "")] {
            let xml = toast_xml(title, body, launch).unwrap().GetXml().unwrap();
            assert_eq!(xml.to_string_lossy(), expected(inner));
        }
    }

    #[test]
    fn activate_hands_its_text_on() {
        let (on_click, texts) = recorder();
        let callback: INotificationActivationCallback = ClickCallback { on_click }.into();
        let launch = HSTRING::from("{\"p\":\"C:\\\\é & <b>\"}");
        let app_id = HSTRING::from(IDENTIFIER);
        // SAFETY: live, NUL-terminated strings, and the null the callback has to accept.
        unsafe {
            callback.Activate(&app_id, &launch, &[]).unwrap();
            callback.Activate(&app_id, h!(""), &[]).unwrap();
            callback
                .Activate(PCWSTR::null(), PCWSTR::null(), &[])
                .unwrap();
        }
        assert_eq!(
            *texts.lock().unwrap(),
            [launch.to_string_lossy(), String::new(), String::new()]
        );
    }

    /// Runs `body` on a thread of its own, since an apartment belongs to its thread.
    fn on_a_thread(body: impl FnOnce() + Send + 'static) {
        std::thread::spawn(body).join().unwrap();
    }

    #[test]
    fn a_failed_registration_leaves_the_apartment() {
        on_a_thread(|| {
            let failed = in_multithreaded_apartment(|| Err(E_FAIL.into()));
            assert_eq!(failed.unwrap_err().code(), E_FAIL);
            // SAFETY: plain COM calls, balanced on this thread.
            unsafe {
                let joined = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                assert!(joined.is_ok(), "still in the other apartment: {joined:?}");
                CoUninitialize();
            }
        });
    }

    #[test]
    fn an_apartment_that_cannot_be_joined_is_not_left() {
        on_a_thread(|| {
            // SAFETY: a plain COM call; its balance is the last one below.
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.unwrap();
            let mut ran = false;
            let refused = in_multithreaded_apartment(|| {
                ran = true;
                Ok(())
            });
            assert_eq!(refused.unwrap_err().code(), RPC_E_CHANGED_MODE);
            assert!(!ran, "registered outside the apartment");
            // SAFETY: plain COM calls on this thread; the first one is refused, so only the
            // one at the top is balanced.
            unsafe {
                let still = CoInitializeEx(None, COINIT_MULTITHREADED);
                assert_eq!(still, RPC_E_CHANGED_MODE, "still single-threaded");
                CoUninitialize();
            }
        });
    }

    #[test]
    fn only_the_argument_windows_adds_means_a_click_started_the_app() {
        let started = |words: &[&str]| started_by_a_click(words.iter().map(OsString::from));
        assert!(started(&["--from-notification", "-Embedding"]));
        let in_a_link = [crate::launch_args::LINK_MARKER, "x", "--from-notification"];
        for words in [&[][..], &["-Embedding"], &["open", "x"], &in_a_link] {
            assert!(!started(words), "{words:?}");
        }
    }

    /// It needs an installed build, so no test can run it.
    #[test]
    fn the_starts_moment_is_handed_over_before_a_click_can_arrive() {
        let source = include_str!("windows.rs");
        let scan = Scan::body("start", &fn_text("windows.rs", source, "start"));
        let moment = "app.state::<crate::launch::LaunchSlot>().started_at()";
        let check = |scan: &Scan| {
            let hand_over = scan.methods("started_by_a_click");
            let handed = hand_over.first().and_then(|call| call.arg(0));
            first_failing(&[
                (
                    hand_over.len() == 1 && handed.is_some_and(|arg| arg.is(moment)),
                    "hands the start's moment over",
                ),
                (
                    scan.ordered(&[&scan.calls("own_exe"), &hand_over, &scan.methods("spawn")]),
                    "in an installed build, before the thread",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let handed = scan.methods("started_by_a_click").expect_one();
        flips(
            &check,
            &scan,
            &spliced(
                &body,
                handed.arg(0).unwrap().at(),
                "crate::launch_args::now()",
            ),
            "with a moment of its own",
            "hands the start's moment over",
        );
        let stmts: Vec<_> = scan.stmts().iter().collect();
        let holds = |at: usize| {
            stmts
                .iter()
                .find(|stmt| stmt.at().contains(&at))
                .expect("a statement holds the call")
        };
        let hand_over = holds(handed.at().start).at();
        let spawn = holds(scan.methods("spawn").expect_one().at().start).at();
        let behind = format!(
            "{}\n{}",
            &body[hand_over.end..spawn.end],
            &body[hand_over.clone()]
        );
        flips(
            &check,
            &scan,
            &spliced(&body, hand_over.start..spawn.end, &behind),
            "behind the spawn",
            "in an installed build, before the thread",
        );
    }

    #[test]
    fn a_panic_while_handling_a_click_stays_inside_activate() {
        let on_click: OnClick = Arc::new(|_| panic!("inside the click handler"));
        let callback: INotificationActivationCallback = ClickCallback { on_click }.into();
        // SAFETY: static, NUL-terminated strings.
        unsafe { callback.Activate(h!("id"), h!("text"), &[]) }.unwrap();
    }

    #[test]
    fn the_factory_makes_callbacks_and_refuses_the_rest() {
        let (on_click, texts) = recorder();
        let factory: IClassFactory = ClickFactory { on_click }.into();
        // SAFETY: in-process objects and live pointers throughout, apart from the null
        // out-pointer the factory has to refuse.
        unsafe {
            let callback: INotificationActivationCallback = factory.CreateInstance(None).unwrap();
            callback.Activate(h!("id"), h!("text"), &[]).unwrap();
            assert_eq!(*texts.lock().unwrap(), ["text"]);

            let outer: IUnknown = factory.cast().unwrap();
            let aggregated = factory.CreateInstance::<_, INotificationActivationCallback>(&outer);
            assert_eq!(aggregated.unwrap_err().code(), CLASS_E_NOAGGREGATION);

            let unknown = factory.CreateInstance::<_, IClassFactory>(None);
            assert_eq!(unknown.unwrap_err().code(), E_NOINTERFACE);

            let create = factory.vtable().CreateInstance;
            let no_out = create(
                factory.as_raw(),
                std::ptr::null_mut(),
                &INotificationActivationCallback::IID,
                std::ptr::null_mut(),
            );
            assert_eq!(no_out, E_POINTER);

            factory.LockServer(true).unwrap();
            factory.LockServer(false).unwrap();
        }
    }
}
