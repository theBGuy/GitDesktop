//! "Open in GitDesktop" in Finder's menu for a folder. `Info.plist` declares it, so macOS
//! shows it before the app ever ran, and here the app answers it.

#[cfg(target_os = "macos")]
mod platform {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyObject, NSObject};
    use objc2::{
        define_class, msg_send, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly,
    };
    use objc2_app_kit::{NSApplication, NSPasteboard, NSPasteboardURLReadingFileURLsOnlyKey};
    use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString, NSURL};
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use tauri::AppHandle;

    define_class!(
        // SAFETY: `NSObject` asks nothing of a subclass, and this one has no `Drop`.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = AppHandle]
        struct FolderService;

        impl FolderService {
            /// The name is `NSMessage` in `Info.plist`. The error stays unset: the page
            /// shows every message.
            // SAFETY: the signature is the one macOS calls a service with.
            #[unsafe(method(openFolder:userData:error:))]
            fn open_folder(
                &self,
                pasteboard: &NSPasteboard,
                _data: Option<&NSString>,
                _error: *mut *mut NSString,
            ) {
                answer(self.ivars(), pasteboard);
            }
        }
    );

    /// Call once, on the main thread, while the app finishes launching: macOS delivers the
    /// call that started the app right after that.
    #[cfg_attr(debug_assertions, allow(dead_code))] // called in release builds only
    pub(crate) fn offer(app: &AppHandle) {
        let Some(main_thread) = MainThreadMarker::new() else {
            return;
        };
        let service = FolderService::alloc(main_thread).set_ivars(app.clone());
        // SAFETY: `init` of `NSObject`, whose signature this is.
        let service: Retained<FolderService> = unsafe { msg_send![super(service), init] };
        // SAFETY: a provider may be any object that has the methods `Info.plist` names.
        unsafe {
            NSApplication::sharedApplication(main_thread).setServicesProvider(Some(&service));
        }
        // The bindings don't say whether AppKit keeps the object, so ours is never released.
        std::mem::forget(service);
    }

    /// It runs on the UI thread while Finder waits, and a panic must not unwind into AppKit.
    fn answer(app: &AppHandle, pasteboard: &NSPasteboard) {
        let _ = catch_unwind(AssertUnwindSafe(|| {
            let args = super::arguments(folders_on(pasteboard));
            crate::launch::hand_off(app, args, String::new());
        }));
    }

    /// The chosen folders. One without a readable path stays as an empty one, so that two
    /// folders never look like one. The raw `public.file-url` text won't do: it can be a
    /// file reference (`file:///.file/id=...`).
    fn folders_on(pasteboard: &NSPasteboard) -> Vec<String> {
        autoreleasepool(|_| {
            let only_files = NSNumber::new_bool(true);
            // SAFETY: a constant of AppKit's.
            let key = unsafe { NSPasteboardURLReadingFileURLsOnlyKey };
            let options = NSDictionary::<NSString, AnyObject>::from_slices(&[key], &[&only_files]);
            // SAFETY: `NSURL` can be read from a pasteboard, and the option takes a boolean.
            let urls = unsafe {
                pasteboard.readObjectsForClasses_options(
                    &NSArray::from_slice(&[NSURL::class()]),
                    Some(&options),
                )
            };
            let path = |url: Retained<AnyObject>| url.downcast_ref::<NSURL>()?.path();
            urls.iter()
                .flat_map(|urls| urls.iter())
                .map(|url| path(url).map_or_else(String::new, |path| path.to_string()))
                .collect()
        })
    }
}

#[cfg(target_os = "macos")]
#[cfg_attr(debug_assertions, allow(unused_imports))] // called in release builds only
pub(crate) use platform::offer;

/// What a second start of the app would have been given. Every folder goes in, since the
/// parser refuses more than one and opening one of them would be a guess.
fn arguments(folders: Vec<String>) -> Vec<String> {
    ["gitdesktop", crate::launch_args::FROM_FOLDER_MENU]
        .map(str::to_owned)
        .into_iter()
        .chain(folders)
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::arguments;
    use crate::launch_args::{parse, Launch};
    use crate::source_scan::{first_failing, flips, index, open_text, spliced, Kind, Lex, Scan};

    const ENTRY: &str = "Open in GitDesktop";
    const MESSAGE: &str = "openFolder";
    const APP: &str = "GitDesktop";

    /// `Info.plist` from its first key on, without the line breaks and the indents.
    pub(crate) fn plist() -> String {
        let plist: String = include_str!("../Info.plist")
            .lines()
            .map(str::trim)
            .collect();
        let (_, dict) = plist.split_once("<plist version=\"1.0\"><dict>").unwrap();
        dict.to_owned()
    }

    /// The services as `Info.plist` must hold them. No other type may be sent: for a file the
    /// entry would only lead to a refusal.
    pub(crate) fn declared() -> String {
        format!(
            "<key>NSServices</key><array><dict>\
             <key>NSMenuItem</key><dict><key>default</key><string>{ENTRY}</string></dict>\
             <key>NSMessage</key><string>{MESSAGE}</string>\
             <key>NSPortName</key><string>{APP}</string>\
             <key>NSRequiredContext</key><dict>\
             <key>NSApplicationIdentifier</key><string>com.apple.finder</string></dict>\
             <key>NSSendFileTypes</key><array><string>public.folder</string></array>\
             </dict></array>"
        )
    }

    #[test]
    fn the_app_bundle_declares_one_service_for_folders_in_finder() {
        let plist = plist();
        let from = plist.find("<key>NSServices</key>").unwrap();
        assert_eq!(plist[from..], format!("{}</dict></plist>", declared()));
    }

    #[test]
    fn the_service_is_found_under_the_apps_own_name() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["productName"], APP);
    }

    /// Windows marks the letter to press with `&`.
    #[test]
    fn every_system_calls_the_entry_the_same() {
        let source = include_str!("folder_menu.rs").replace("\r\n", "\n");
        let production = source.split("\n#[cfg(test)]\nmod tests {").next().unwrap();
        // By the constant, so that a changed text is still among them.
        let names = |text: &str| -> Vec<String> {
            let indexed = index("folder_menu.rs", text);
            let lexed = indexed.lexed();
            let is_text = |at: usize| text[..at].ends_with(" const TEXT: &str = ");
            let lits = lexed.str_lits().iter().filter(|lit| is_text(lit.at.start));
            lits.map(|lit| lit.value.replace('&', "")).collect()
        };
        assert_eq!(names(production), [ENTRY, ENTRY], "on Windows and on Linux");
        for (from, want) in [
            ("= \"Open in GitDes&ktop\"", ["Open with it", ENTRY]),
            ("= \"Open in GitDesktop\"", [ENTRY, "Open with it"]),
        ] {
            assert_eq!(production.matches(from).count(), 1, "{from}");
            let mutant = production.replace(from, "= \"Open with it\"");
            assert_eq!(names(&mutant), want);
        }
    }

    #[test]
    fn macos_finds_the_method_that_the_bundle_names() {
        let source = include_str!("finder_service.rs").replace("\r\n", "\n");
        let production = source.split("\n#[cfg(test)]\npub(crate) mod tests {");
        let production = production.into_iter().next().unwrap();
        let check = |text: &str| {
            let method = format!(
                "#[unsafe(method({MESSAGE}:userData:error:))]\n            fn open_folder(\n"
            );
            let indexed = index("finder_service.rs", text);
            let lexed = indexed.lexed();
            let code = |piece: &str| {
                let mut found = text.match_indices(piece).map(|(at, _)| at);
                let first = found.next();
                first.is_some_and(|at| lexed.class(at) == Lex::Code) && found.next().is_none()
            };
            first_failing(&[
                (code(&method), "has the selector"),
                (
                    code(") {\n                answer(self.ivars(), pasteboard);\n            }"),
                    "answers with what it got",
                ),
            ])
        };
        assert_eq!(check(production), Ok(()));
        for (from, to, clause) in [
            ("(openFolder:", "(openFolders:", "has the selector"),
            (
                "answer(self.ivars(), pasteboard);",
                "",
                "answers with what it got",
            ),
        ] {
            assert_eq!(production.matches(from).count(), 1, "{from}");
            assert_eq!(check(&production.replace(from, to)), Err(clause.to_owned()));
        }
    }

    #[test]
    fn a_second_start_with_the_folders_is_what_goes_on() {
        let chosen = |folders: &[&str]| {
            let args = arguments(folders.iter().map(|&folder| folder.to_owned()).collect());
            // The program's name goes first, and whoever takes the arguments drops it.
            let args: Vec<_> = args.into_iter().skip(1).map(Into::into).collect();
            match parse(&args).launch {
                Launch::OpenChosen { folder } => folder,
                other => panic!("{other:?}"),
            }
        };
        assert_eq!(chosen(&["/a/Größe & Co"]), Some("/a/Größe & Co".into()));
        for unclear in [&[][..], &["/a", "/b"], &["/a", ""], &["", "/a"]] {
            assert_eq!(chosen(unclear), None, "{unclear:?}");
        }
    }

    #[test]
    fn the_answer_hands_every_folder_on() {
        let scan = Scan::of_fn(
            "finder_service.rs",
            include_str!("finder_service.rs"),
            "answer",
        );
        let check = |scan: &Scan| {
            let hands = scan.calls("crate::launch::hand_off");
            let guarded = scan.calls("catch_unwind");
            let args = scan.nodes().kind(Kind::Local).filter(|node| {
                node.pat().as_deref() == Some("args")
                    && node
                        .expr()
                        .is_some_and(|value| value.is("super::arguments(folders_on(pasteboard))"))
            });
            first_failing(&[
                (args.len() == 1, "takes all of them"),
                (
                    hands.len() == 1
                        && hands
                            .expect_one()
                            .args_are(&["app", "args", "String::new()"]),
                    "hands them over once",
                ),
                (
                    guarded.len() == 1 && hands.within(&guarded.expect_one()).len() == 1,
                    "keeps a panic in",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        for (from, to, clause) in [
            (
                "folders_on(pasteboard)",
                "folders_on(pasteboard).into_iter().take(1).collect()",
                "takes all of them",
            ),
            (
                "crate::launch::hand_off(app, args, String::new());",
                "drop(args);",
                "hands them over once",
            ),
            (
                "catch_unwind(AssertUnwindSafe(",
                "Some((",
                "keeps a panic in",
            ),
        ] {
            let at = body.find(from).unwrap();
            let mutant = spliced(&body, at..at + from.len(), to);
            flips(&check, &scan, &mutant, to, clause);
        }
    }

    /// What the one `let` of `pattern` holds is `code`.
    fn holds_in(scan: &Scan, pattern: &str, code: &str) -> bool {
        let lets = scan.nodes().kind(Kind::Local);
        let lets = lets.filter(|node| node.pat().as_deref() == Some(pattern));
        let value = lets.first().and_then(|node| node.expr());
        lets.len() == 1 && value.is_some_and(|value| value.is(code))
    }

    #[test]
    fn the_service_is_handed_to_appkit_and_never_released() {
        let source = include_str!("finder_service.rs");
        let scan = Scan::of_fn("finder_service.rs", source, "offer");
        let check = |scan: &Scan| {
            let hands = scan.methods("setServicesProvider");
            let keeps = scan.calls("std::mem::forget");
            first_failing(&[
                (
                    hands.len() == 1 && hands.expect_one().args_are(&["Some(&service)"]),
                    "hands it over",
                ),
                (
                    keeps.len() == 1
                        && keeps.expect_one().args_are(&["service"])
                        && scan.ordered(&[&hands, &keeps]),
                    "keeps it",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        for (from, to, clause) in [
            ("Some(&service)", "None", "hands it over"),
            ("std::mem::forget(service);", "", "keeps it"),
            ("std::mem::forget(service);", "drop(service);", "keeps it"),
        ] {
            let at = body.find(from).unwrap();
            let mutant = spliced(&body, at..at + from.len(), to);
            flips(&check, &scan, &mutant, to, clause);
        }
    }

    #[test]
    fn the_pasteboard_is_asked_for_files_and_each_one_counts() {
        const EACH: &str = "urls.iter().flat_map(|urls| urls.iter())\
            .map(|url| path(url).map_or_else(String::new, |path| path.to_string())).collect()";
        const OPTIONS: &str =
            "NSDictionary::<NSString, AnyObject>::from_slices(&[key], &[&only_files])";
        const KEY: &str = "unsafe { NSPasteboardURLReadingFileURLsOnlyKey }";
        const PATH: &str = "|url: Retained<AnyObject>| url.downcast_ref::<NSURL>()?.path()";
        let source = include_str!("finder_service.rs");
        let scan = Scan::of_fn("finder_service.rs", source, "folders_on");
        let check = |scan: &Scan| {
            let reads = scan.methods("readObjectsForClasses_options");
            let asks = ["&NSArray::from_slice(&[NSURL::class()])", "Some(&options)"];
            let each = scan.methods("collect");
            first_failing(&[
                (
                    reads.len() == 1 && reads.expect_one().args_are(&asks),
                    "reads addresses with the options",
                ),
                (
                    holds_in(scan, "options", OPTIONS)
                        && holds_in(scan, "key", KEY)
                        && holds_in(scan, "only_files", "NSNumber::new_bool(true)"),
                    "of files only",
                ),
                (holds_in(scan, "path", PATH), "takes the path"),
                (
                    each.len() == 1 && each.expect_one().is(EACH),
                    "keeps one without a path",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        for (from, to, clause) in [
            ("Some(&options)", "None", "reads addresses with the options"),
            ("new_bool(true)", "new_bool(false)", "of files only"),
            (
                "NSPasteboardURLReadingFileURLsOnlyKey",
                "NSPasteboardURLReadingContentsConformToTypesKey",
                "of files only",
            ),
            ("?.path()", "?.absoluteString()", "takes the path"),
            (
                ".map(|url| path(url).map_or_else(String::new, |path| path.to_string()))",
                ".filter_map(|url| path(url).map(|path| path.to_string()))",
                "keeps one without a path",
            ),
        ] {
            let at = body.find(from).unwrap();
            let mutant = spliced(&body, at..at + from.len(), to);
            flips(&check, &scan, &mutant, to, clause);
        }
    }

    #[test]
    fn a_macs_released_app_offers_the_service_once_as_it_starts() {
        const ONLY_THERE: &str = "#[cfg(all(target_os = \"macos\", not(debug_assertions)))]";
        let run = Scan::of_fn("lib.rs", include_str!("lib.rs"), "run");
        let check = |scan: &Scan| {
            let calls = scan.calls("finder_service::offer");
            let setup = scan.methods("setup");
            let gated = calls.first().is_some_and(|call| {
                scan.text()[..call.at().start]
                    .trim_end()
                    .ends_with(ONLY_THERE)
            });
            first_failing(&[
                (
                    calls.len() == 1 && calls.expect_one().args_are(&["app.handle()"]),
                    "offers it once",
                ),
                (gated, "on a Mac, in a released app"),
                (
                    setup.len() == 1 && calls.within(&setup.expect_one()).len() == 1,
                    "as the app starts",
                ),
            ])
        };
        assert_eq!(check(&run), Ok(()));
        let body = open_text(&run);
        let call = body.find("finder_service::offer(app.handle());").unwrap();
        let gate = body[..call].rfind(ONLY_THERE).unwrap();
        let end = call + "finder_service::offer(app.handle());".len();
        let mut early = spliced(&body, gate..end, "");
        early.insert_str(
            early.find("let builder = ").unwrap(),
            &format!("{}\n    ", &body[gate..end]),
        );
        for (mutant, how, clause) in [
            (
                spliced(&body, gate..end, ""),
                "without the call",
                "offers it once",
            ),
            (
                spliced(&body, gate..call, ""),
                "everywhere",
                "on a Mac, in a released app",
            ),
            (early, "ahead of the setup", "as the app starts"),
        ] {
            flips(&check, &run, &mutant, how, clause);
        }
    }
}
