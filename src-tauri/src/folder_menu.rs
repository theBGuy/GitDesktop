//! "Open in GitDesktop" in the system's folder menus, for this user only.
//!
//! The entries themselves say whether it is on: no other app writes them, and a record beside
//! them could disagree with the menu that the user sees.
//!
//! Each system's half is a `platform` module that answers the three commands and the refresh.

#[cfg(not(target_os = "macos"))]
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
#[cfg(windows)]
use std::time::Duration;

use serde::Serialize;
use tauri::AppHandle;

use crate::error::{AppError, AppResult};
#[cfg(windows)]
use crate::github_links::at_most;
#[cfg(not(target_os = "macos"))]
use crate::github_links::{change_failed, is_gone, refused, unanswered, without_hidden};
#[cfg(not(target_os = "macos"))]
use crate::terminal_command::same_place;

/// Names a place of its own for the entries, in every build, a released one too.
#[cfg(not(target_os = "macos"))]
const DIR_ENV: &str = "GD_FOLDER_MENU_DIR";

/// How long an uninstaller, or a cancelled setup, waits for the entries to go at most. The links
/// have a time of their own.
#[cfg(windows)]
const TAKES_OUT_WITHIN: Duration = Duration::from_secs(5);

#[cfg(not(target_os = "macos"))]
const DEVELOPMENT_BUILD: &str =
    "This is a development build, so it can't change your folder menus.";
#[cfg(not(target_os = "macos"))]
const NOT_WHOLE: &str = "The menu entry has changed. Turn this off and on again to restore it.";
#[cfg(not(target_os = "macos"))]
const CANT_RESTORE: &str =
    "The menu entry has changed, and this copy of GitDesktop can't restore it.";

/// One change or question at a time, so a status never shows a half-made change.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FolderMenuState {
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Off,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    On,
    /// This build can't have the entries; `warning` says why.
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderMenuStatus {
    state: FolderMenuState,
    warning: Option<String>,
}

impl FolderMenuStatus {
    fn unavailable(reason: &str) -> Self {
        Self {
            state: FolderMenuState::Unavailable,
            warning: Some(reason.to_owned()),
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn off() -> Self {
        Self {
            state: FolderMenuState::Off,
            warning: None,
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn on(caveat: Option<String>) -> Self {
        Self {
            state: FolderMenuState::On,
            warning: caveat,
        }
    }
}

/// What is in the menus of ours.
#[cfg(not(target_os = "macos"))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum Found {
    Nothing,
    /// Every part, all starting `program`.
    Whole {
        program: PathBuf,
    },
    /// Dolphin's entry has its mode, but nothing may start from this home folder. Comes ahead of
    /// whatever is changed or missing.
    #[cfg(target_os = "linux")]
    Barred,
    Partial,
}

/// `refusal` is why this copy, `here`, can't be in an entry. No advice to turn this off and on
/// again then: the entry would go, and nothing would come back.
#[cfg(not(target_os = "macos"))]
fn status_of(found: Found, refusal: Option<&str>, here: &Path) -> FolderMenuStatus {
    match (found, refusal) {
        (Found::Nothing, Some(reason)) => FolderMenuStatus::unavailable(reason),
        (Found::Nothing, None) => FolderMenuStatus::off(),
        #[cfg(target_os = "linux")]
        (Found::Barred, _) => FolderMenuStatus::on(Some(platform::HOME_RUNS_NOTHING.to_owned())),
        (Found::Partial, Some(_)) => FolderMenuStatus::on(Some(CANT_RESTORE.to_owned())),
        (Found::Partial, None) => FolderMenuStatus::on(Some(NOT_WHOLE.to_owned())),
        (Found::Whole { program }, _) if same_place(&program, here) => FolderMenuStatus::on(None),
        (Found::Whole { program }, refusal) => {
            let advice = match refusal {
                Some(_) => "",
                None => " Turn this off and on again to use this one.",
            };
            let which = if matches!(program.try_exists(), Ok(false)) {
                "It names a copy of GitDesktop that isn't there now"
            } else {
                "It opens another copy of GitDesktop"
            };
            FolderMenuStatus::on(Some(format!(
                "{which}, at {}.{advice}",
                without_hidden(&program.to_string_lossy())
            )))
        }
    }
}

#[tauri::command]
pub(crate) async fn folder_menu_status(app: AppHandle) -> AppResult<FolderMenuStatus> {
    in_background(app, platform::status).await
}

#[tauri::command]
pub(crate) async fn folder_menu_turn_on(app: AppHandle) -> AppResult<FolderMenuStatus> {
    in_background(app, platform::turn_on).await
}

#[tauri::command]
pub(crate) async fn folder_menu_turn_off(app: AppHandle) -> AppResult<FolderMenuStatus> {
    in_background(app, platform::turn_off).await
}

/// Points our own entries at this program when `is_gone` says so of the one they name, as after
/// most moves. Errors wait for the next start.
pub(crate) fn refresh_if_on(app: &AppHandle) {
    let _held = held();
    platform::refresh(app);
}

/// For the uninstallers, which delete this program next, and for a setup that is cancelled after
/// it removed the old version, which starts the copy it carries. Nobody is there to read an
/// error, so a failure is silent.
#[cfg(windows)]
pub fn take_out_of_folder_menus() {
    at_most(TAKES_OUT_WITHIN, || {
        if let Ok(Some(setup)) = platform::Setup::of_this_program() {
            setup.take_out();
        }
    });
}

/// For the installer, where no app runs; false when it failed.
#[cfg(windows)]
pub fn add_to_folder_menus() -> bool {
    matches!(platform::Setup::of_this_program(), Ok(Some(setup)) if setup.turn_on().is_ok())
}

fn held() -> MutexGuard<'static, ()> {
    ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runs `work` off the UI thread, because the system may answer late.
async fn in_background(
    app: AppHandle,
    work: fn(&AppHandle) -> AppResult<FolderMenuStatus>,
) -> AppResult<FolderMenuStatus> {
    tauri::async_runtime::spawn_blocking(move || {
        let _held = held();
        work(&app)
    })
    .await
    .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
}

/// Explorer reads the entries each time a menu opens, so nobody has to be told of a change
/// (measured on Windows 10 19041, as is every reason below).
#[cfg(windows)]
mod platform {
    use super::*;
    use crate::launch_args::FROM_FOLDER_MENU;
    use std::ffi::OsString;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_SZ};
    use winreg::types::FromRegValue;
    use winreg::RegKey;

    /// The entry on a folder. Our installer reads the commands of all three by these names.
    pub(super) const ON_A_FOLDER: &str = r"Directory\shell\GitDesktop.FolderMenu";
    /// The entry on a drive. On a drive in Explorer's tree, the empty space's entry shows too,
    /// and a click there gives Explorer's own error: this one of the same name replaces it.
    pub(super) const ON_A_DRIVE: &str = r"Drive\shell\GitDesktop.FolderMenu";
    /// The entry on the empty space inside a folder.
    pub(super) const INSIDE_A_FOLDER: &str = r"Directory\Background\shell\GitDesktop.FolderMenu";
    /// In the order a press writes them, and a removal takes them out the other way round: one cut
    /// off halfway keeps the drive's beside the one it has to replace.
    pub(super) const TREES: [&str; 3] = [ON_A_FOLDER, ON_A_DRIVE, INSIDE_A_FOLDER];

    /// The `&` marks the access key: no entry of Windows' own uses K in any of these menus.
    const TEXT: &str = "Open in GitDes&ktop";
    const MULTI_SELECT: &str = "MultiSelectModel";

    pub(super) const CANT_HOLD: &str =
        "GitDesktop's folder has characters in its name that a menu entry can't hold.";
    pub(super) const HAS_PERCENT: &str =
        "GitDesktop's folder has a % in its name, which Windows can't use in a menu entry.";
    pub(super) const NOT_KEPT: &str = "Windows didn't keep the change.";

    /// Everything a change works on, passed in so tests use keys of their own.
    pub(super) struct Setup {
        /// The key below `HKEY_CURRENT_USER` that all of ours sits in.
        pub(super) root: String,
        /// What our entries start.
        pub(super) program: PathBuf,
        #[cfg(test)]
        pub(super) watch: super::windows_tests::Watch,
    }

    /// Everything this module writes. Keys sit below the root.
    #[derive(Debug, Clone, Copy)]
    pub(super) enum Change<'a> {
        /// An empty `name` is the key's default value.
        Set {
            key: &'a str,
            name: &'a str,
            text: &'a str,
        },
        Remove {
            tree: &'a str,
        },
    }

    /// One text value of our entries.
    pub(super) struct Entry {
        pub(super) key: String,
        pub(super) name: &'static str,
        pub(super) text: String,
    }

    pub(super) fn status(_app: &AppHandle) -> AppResult<FolderMenuStatus> {
        match Setup::of_this_program()? {
            Some(setup) => setup.status(),
            None => Ok(FolderMenuStatus::unavailable(DEVELOPMENT_BUILD)),
        }
    }

    pub(super) fn turn_on(_app: &AppHandle) -> AppResult<FolderMenuStatus> {
        usable()?.turn_on()
    }

    pub(super) fn turn_off(_app: &AppHandle) -> AppResult<FolderMenuStatus> {
        usable()?.turn_off()
    }

    pub(super) fn refresh(_app: &AppHandle) {
        if let Ok(Some(setup)) = Setup::of_this_program() {
            setup.refresh();
        }
    }

    fn usable() -> AppResult<Setup> {
        Setup::of_this_program()?.ok_or_else(|| refused(DEVELOPMENT_BUILD))
    }

    /// A development build shares the user's account with the installed app, so without a place
    /// `named` for it, it has none.
    pub(super) fn root(named: Option<OsString>, development: bool) -> Option<&'static str> {
        if named.is_some_and(|dir| !dir.is_empty()) {
            Some(r"Software\GitDesktopTest\FolderMenu")
        } else if development {
            None
        } else {
            Some(r"Software\Classes")
        }
    }

    impl Setup {
        /// `None` where this build has no place for the entries.
        pub(super) fn of_this_program() -> AppResult<Option<Self>> {
            let Some(root) = root(std::env::var_os(DIR_ENV), cfg!(debug_assertions)) else {
                return Ok(None);
            };
            Ok(Some(Self {
                root: root.to_owned(),
                program: dunce::simplified(&std::env::current_exe()?).to_owned(),
                #[cfg(test)]
                watch: Default::default(),
            }))
        }

        pub(super) fn status(&self) -> AppResult<FolderMenuStatus> {
            Ok(self.status_with(self.found()?))
        }

        fn status_with(&self, found: Found) -> FolderMenuStatus {
            status_of(found, spelled(&self.program).err(), &self.program)
        }

        /// Writes all of it over nothing, so nothing stale stays in our keys, and reads it back.
        pub(super) fn turn_on(&self) -> AppResult<FolderMenuStatus> {
            let entries = entries(&self.program).map_err(refused)?;
            let whole = Found::Whole {
                program: self.program.clone(),
            };
            let written = self
                .remove()
                .and_then(|()| self.write(&entries))
                .and_then(|()| self.found());
            let turned_on = match written {
                Ok(found) if found == whole => Ok(self.status_with(found)),
                Ok(_) => Err(refused(NOT_KEPT)),
                Err(e) => Err(e),
            };
            if turned_on.is_err() {
                let _ = self.remove();
            }
            turned_on
        }

        pub(super) fn turn_off(&self) -> AppResult<FolderMenuStatus> {
            self.remove()?;
            Ok(self.status_with(Found::Nothing))
        }

        /// Another copy's entry stays while that copy may still exist. This writes over what is
        /// there: with a removal first, a failed write would turn the entries off, and no later
        /// start could tell. An entry that can't be read stops this, since it may be another
        /// copy's. One whose command isn't of our shape changes only when another one's
        /// program is gone.
        pub(super) fn refresh(&self) {
            let mut old = Vec::new();
            for tree in TREES {
                match self.starts(tree) {
                    Ok(Some(program)) if !self.is_ours_or_gone(&program) => return,
                    Ok(Some(program)) if !same_place(&program, &self.program) => old.push(tree),
                    Ok(_) => {}
                    Err(_) => return,
                }
            }
            if old.is_empty() {
                return;
            }
            if let Ok(mut entries) = entries(&self.program) {
                // Those that name an old program go last, or a repair cut off halfway would leave
                // nothing for the next start to see. The sort keeps the order otherwise.
                entries.sort_by_key(|entry| old.iter().any(|tree| entry.key.starts_with(tree)));
                let _ = self.write(&entries);
            }
        }

        /// Another copy's entry stays while that copy may still exist, and so does one that can't
        /// be read. One whose command isn't of our shape goes along with one that does go: its
        /// key has our name, and the program that made them is about to go, or is gone already.
        pub(super) fn take_out(&self) {
            let trees = TREES.map(|tree| (tree, self.starts(tree)));
            let goes = |program: &PathBuf| self.is_ours_or_gone(program);
            let any_goes = trees
                .iter()
                .any(|(_, named)| matches!(named, Ok(Some(program)) if goes(program)));
            let goes_too = |named: &Option<PathBuf>| named.as_ref().is_none_or(goes);
            let _ = self.remove_those(|tree| {
                let mut named = trees.iter().filter(|(of, _)| *of == tree);
                any_goes && named.any(|(_, named)| named.as_ref().is_ok_and(goes_too))
            });
        }

        fn is_ours_or_gone(&self, program: &Path) -> bool {
            same_place(program, &self.program) || is_gone(program)
        }

        fn write(&self, entries: &[Entry]) -> AppResult<()> {
            entries.iter().try_for_each(|Entry { key, name, text }| {
                self.change(Change::Set { key, name, text })
            })
        }

        fn remove(&self) -> AppResult<()> {
            self.remove_those(|_| true)
        }

        /// Reports the first failure. The drive's isn't tried after a failure at the empty
        /// space's, whose error it hides. The keys above ours stay, also when empty: other apps'
        /// entries live there.
        fn remove_those(&self, goes: impl Fn(&str) -> bool) -> AppResult<()> {
            let remove = |tree| match goes(tree) {
                true => self.change(Change::Remove { tree }),
                false => Ok(()),
            };
            let on_drives = remove(INSIDE_A_FOLDER).and_then(|()| remove(ON_A_DRIVE));
            let on_a_folder = remove(ON_A_FOLDER);
            on_drives.and(on_a_folder)
        }

        fn found(&self) -> AppResult<Found> {
            let there = TREES.iter().map(|tree| self.read(tree, |_| Ok(())));
            let there = there.collect::<AppResult<Vec<_>>>()?;
            if there.iter().all(Option::is_none) {
                return Ok(Found::Nothing);
            }
            let Some(program) = self.starts(ON_A_FOLDER)? else {
                return Ok(Found::Partial);
            };
            let Ok(entries) = entries(&program) else {
                return Ok(Found::Partial);
            };
            for Entry { key, name, text } in &entries {
                if self.text(key, name)?.as_ref() != Some(text) {
                    return Ok(Found::Partial);
                }
            }
            // Many another value or key would hide the entry or start something else, so a key
            // with more in it than ours isn't whole, whatever it is.
            for tree in TREES {
                for (key, keys) in [(tree.to_owned(), 1), (command_key(tree), 0)] {
                    let values = entries.iter().filter(|entry| entry.key == key).count();
                    if self.counts(&key)? != Some((values, keys)) {
                        return Ok(Found::Partial);
                    }
                }
            }
            Ok(Found::Whole { program })
        }

        /// How many values a key holds, and how many keys right below it.
        fn counts(&self, key: &str) -> AppResult<Option<(usize, usize)>> {
            let info = self.read(key, |key| key.query_info())?;
            Ok(info.map(|info| (info.values as usize, info.sub_keys as usize)))
        }

        /// The program that the entry in `tree` starts; `None` without a command of our shape.
        fn starts(&self, tree: &str) -> AppResult<Option<PathBuf>> {
            let command = self.text(&command_key(tree), "")?;
            Ok(command.as_deref().and_then(own_program))
        }

        /// A plain text value; `None` for one of another type too.
        fn text(&self, key: &str, name: &str) -> AppResult<Option<String>> {
            Ok(self
                .read(key, |key| key.get_raw_value(name))?
                .filter(|value| value.vtype == REG_SZ)
                .and_then(|value| String::from_reg_value(&value).ok()))
        }

        /// The one way to a read. Only "not there" is `None`.
        fn read<T>(
            &self,
            key: &str,
            ask: impl FnOnce(&RegKey) -> std::io::Result<T>,
        ) -> AppResult<Option<T>> {
            let answer = RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(self.at(key), KEY_QUERY_VALUE)
                .and_then(|key| ask(&key));
            #[cfg(test)]
            let answer = self.watch.read().and(answer);
            match answer {
                Ok(answer) => Ok(Some(answer)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(unanswered(e.kind() == std::io::ErrorKind::PermissionDenied)),
            }
        }

        fn at(&self, key: &str) -> String {
            format!(r"{}\{key}", self.root)
        }

        /// The one door to a write. Removing what is missing is fine.
        fn change(&self, change: Change) -> AppResult<()> {
            #[cfg(test)]
            super::windows_tests::assert_may_write(&self.root);
            #[cfg(test)]
            if let Some(answer) = self.watch.before(&change) {
                return answer;
            }
            let user = RegKey::predef(HKEY_CURRENT_USER);
            let changed = match change {
                Change::Set { key, name, text } => user
                    .create_subkey_with_flags(self.at(key), KEY_SET_VALUE)
                    .and_then(|(key, _)| key.set_value(name, &text)),
                Change::Remove { tree } => match user.delete_subkey_all(self.at(tree)) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    removed => removed,
                },
            };
            changed.map_err(|e| change_failed(&e))
        }
    }

    pub(super) fn command_key(tree: &str) -> String {
        format!(r"{tree}\command")
    }

    /// `program` as an entry spells it, or why it can't be in one: Explorer fills in a `%`
    /// anywhere in a command.
    fn spelled(program: &Path) -> Result<&str, &'static str> {
        let path = program
            .to_str()
            .filter(|path| !path.contains(|c: char| c == '"' || c.is_control()))
            .ok_or(CANT_HOLD)?;
        if path.contains('%') {
            return Err(HAS_PERCENT);
        }
        Ok(path)
    }

    /// What follows the program in a command. `%V` is the one placeholder that Explorer fills in
    /// on a folder, on a drive and on the empty space. It stays last: a drive's `C:\` ends in a
    /// backslash, which swallows the closing quote.
    fn rest_of_command() -> String {
        format!(r#"" {FROM_FOLDER_MENU} "%V""#)
    }

    /// All entries in the order they are written, or why `program` can't be in one.
    pub(super) fn entries(program: &Path) -> Result<Vec<Entry>, &'static str> {
        let program = spelled(program)?;
        let all = TREES.into_iter().flat_map(|tree| {
            let entry = |name, text: &str| Entry {
                key: tree.to_owned(),
                name,
                text: text.to_owned(),
            };
            let mut entries = vec![
                entry("", TEXT),
                // Without the number, a path with a comma in it shows a blank icon.
                entry("Icon", &format!("{program},0")),
                // Without this value Explorer starts the program in the folder above the one
                // clicked, or from the empty space in the folder itself, and one whose path has
                // more than 260 characters starts nothing at all.
                entry("NoWorkingDirectory", ""),
            ];
            if tree != INSIDE_A_FOLDER {
                // Hides the entry while several folders or drives are selected. On the empty
                // space, where nothing is selected, the entry would never show.
                entries.push(entry(MULTI_SELECT, "Single"));
            }
            entries.push(Entry {
                key: command_key(tree),
                name: "",
                text: format!("\"{program}{}", rest_of_command()),
            });
            entries
        });
        Ok(all.collect())
    }

    /// The program in a command of exactly the shape [`entries`] writes.
    pub(super) fn own_program(command: &str) -> Option<PathBuf> {
        let path = command
            .strip_prefix('"')?
            .strip_suffix(&rest_of_command())?;
        let program = Path::new(path);
        (!path.contains('"') && program.is_absolute()).then(|| program.to_owned())
    }
}

/// A file for each of the two file managers. Both see a new or a removed one at once, also in a
/// folder that wasn't there when they started (measured on Ubuntu 24.04 and 26.04, as is every
/// reason below).
#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use crate::agent::executable_by_us;
    use crate::launch::{app_program, AppImage};
    use crate::launch_args::FROM_FOLDER_MENU;
    use std::ffi::OsString;
    use std::io::{ErrorKind, Read};
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    /// A release that changes these bytes has to renew the files of everybody who has this on:
    /// theirs would read as not whole.
    const ICON: &[u8] = include_bytes!("../icons/64x64.png");
    /// As with the icon, this and the rest of both entries.
    const TEXT: &str = "Open in GitDesktop";
    const TRY_EXEC: &str = "TryExec=";
    /// The longest file that is read. Every file of ours is far smaller. A longer one reads as
    /// empty, since its first part could name a program that the whole of it doesn't.
    const READS_AT_MOST: u64 = 1 << 20;

    pub(super) const CANT_HOLD: &str =
        "GitDesktop's folder has characters in its name that a menu entry can't hold.";
    pub(super) const HAS_CODE: &str =
        "GitDesktop's folder has a % or = in its name, which a menu entry can't use.";
    pub(super) const NO_IMAGE_FILE: &str =
        "Start GitDesktop from its AppImage file, then turn this on.";
    pub(super) const NOT_KEPT: &str = "The files for the menus changed again right away.";
    pub(super) const HOME_RUNS_NOTHING: &str =
        "Dolphin can't use this entry, because your home folder doesn't allow programs to run.";

    /// Everything a change works on, passed in so tests use folders of their own.
    pub(super) struct Setup {
        /// The user's own folder for data, which all of ours sits below.
        pub(super) data: PathBuf,
        /// The app's identifier, which our files are named after.
        pub(super) id: String,
        /// What our entries start.
        pub(super) program: PathBuf,
        /// Why `program` won't be there later.
        pub(super) short_lived: Option<&'static str>,
        /// Whether this user may start a file.
        pub(super) can_start: fn(&Path) -> bool,
        #[cfg(test)]
        pub(super) watch: crate::github_links::unix_tests::Watch,
    }

    /// Everything this module writes.
    #[derive(Clone, Copy)]
    pub(super) enum Change<'a> {
        Save { path: &'a Path, bytes: &'a [u8] },
        MakeExecutable { path: &'a Path },
        Remove { path: &'a Path },
    }

    /// One file of ours.
    pub(super) struct File {
        pub(super) path: PathBuf,
        pub(super) bytes: Vec<u8>,
        pub(super) executable: bool,
    }

    pub(super) fn status(app: &AppHandle) -> AppResult<FolderMenuStatus> {
        match Setup::here(app)? {
            Some(setup) => setup.status(),
            None => Ok(FolderMenuStatus::unavailable(DEVELOPMENT_BUILD)),
        }
    }

    pub(super) fn turn_on(app: &AppHandle) -> AppResult<FolderMenuStatus> {
        usable(app)?.turn_on()
    }

    pub(super) fn turn_off(app: &AppHandle) -> AppResult<FolderMenuStatus> {
        usable(app)?.turn_off()
    }

    pub(super) fn refresh(app: &AppHandle) {
        if let Ok(Some(setup)) = Setup::here(app) {
            setup.refresh();
        }
    }

    fn usable(app: &AppHandle) -> AppResult<Setup> {
        Setup::here(app)?.ok_or_else(|| refused(DEVELOPMENT_BUILD))
    }

    /// A development build shares the user's account with the installed app, so without a folder
    /// `named` for it, it has none. `users` is the user's own.
    pub(super) fn data_in(
        named: Option<OsString>,
        development: bool,
        users: Option<PathBuf>,
    ) -> AppResult<Option<PathBuf>> {
        match named.filter(|dir| !dir.is_empty()) {
            Some(dir) => Ok(Some(std::path::absolute(dir)?.join("data"))),
            None if development => Ok(None),
            None => users.map(Some).ok_or_else(|| unanswered(false)),
        }
    }

    impl Setup {
        /// `None` where this build has no place for the entries.
        pub(super) fn here(app: &AppHandle) -> AppResult<Option<Self>> {
            let named = std::env::var_os(DIR_ENV);
            let Some(data) = data_in(named, cfg!(debug_assertions), dirs::data_dir())? else {
                return Ok(None);
            };
            let image = AppImage::current();
            Ok(Some(Self {
                data,
                id: app.config().identifier.clone(),
                program: app_program(image.as_ref(), &std::env::current_exe()?),
                short_lived: image
                    .is_some_and(|image| image.file.is_none())
                    .then_some(NO_IMAGE_FILE),
                can_start: executable_by_us,
                #[cfg(test)]
                watch: Default::default(),
            }))
        }

        /// In the order a press writes them: the icon stands before the entries that show it.
        pub(super) fn paths(&self) -> [PathBuf; 3] {
            let entry = format!("{}.folder-menu.desktop", self.id);
            [
                self.data.join(&self.id).join("folder-menu.png"),
                self.data.join("kio/servicemenus").join(&entry),
                self.data.join("Thunar/sendto").join(&entry),
            ]
        }

        /// All of ours in the order they are written, or why `program` can't be in an entry.
        pub(super) fn files(&self, program: &Path) -> Result<[File; 3], &'static str> {
            let [icon, dolphin, thunar] = self.paths();
            let shown = value_escaped(text_of(&icon)?);
            let entries = [
                dolphin_entry(program, &shown)?,
                thunar_entry(program, &shown)?,
            ];
            let [for_dolphin, for_thunar] = entries.map(String::into_bytes);
            let file = |path, bytes, executable| File {
                path,
                bytes,
                executable,
            };
            Ok([
                file(icon, ICON.to_vec(), false),
                // Without the executable bit Dolphin shows the entry, and a click does nothing.
                file(dolphin, for_dolphin, true),
                file(thunar, for_thunar, false),
            ])
        }

        /// Ours for this program, or why this copy can't have the entries.
        fn own_files(&self) -> Result<[File; 3], &'static str> {
            self.short_lived
                .map_or_else(|| self.files(&self.program), Err)
        }

        pub(super) fn status(&self) -> AppResult<FolderMenuStatus> {
            Ok(self.status_with(self.found()?))
        }

        fn status_with(&self, found: Found) -> FolderMenuStatus {
            status_of(found, self.own_files().err(), &self.program)
        }

        /// Writes all of it over what is there, and reads it back.
        pub(super) fn turn_on(&self) -> AppResult<FolderMenuStatus> {
            let files = self.own_files().map_err(refused)?;
            let whole = Found::Whole {
                program: self.program.clone(),
            };
            let turned_on = match self.write(&files).and_then(|()| self.found()) {
                Ok(found) if found == whole => Ok(self.status_with(found)),
                Ok(Found::Barred) => Err(refused(HOME_RUNS_NOTHING)),
                Ok(_) => Err(refused(NOT_KEPT)),
                Err(e) => Err(e),
            };
            if turned_on.is_err() {
                let _ = self.remove();
            }
            turned_on
        }

        pub(super) fn turn_off(&self) -> AppResult<FolderMenuStatus> {
            self.remove()?;
            Ok(self.status_with(Found::Nothing))
        }

        /// Another copy's entry stays while that copy may still exist, so one that can't be read
        /// stops this. One that names no program changes only when the other one's is gone.
        pub(super) fn refresh(&self) {
            let [_, dolphins, thunars] = self.paths();
            let (Ok(dolphin), Ok(thunar)) = (read(&dolphins), read(&thunars)) else {
                return;
            };
            let named = [&dolphin, &thunar].map(|entry| own_program(entry.as_deref()?));
            let is_ours = |program: &PathBuf| same_place(program, &self.program);
            let is_old = |named: &Option<PathBuf>| named.as_ref().is_some_and(|it| !is_ours(it));
            let [dolphin_is_old, thunar_is_old] = named.each_ref().map(is_old);
            if !dolphin_is_old && !thunar_is_old {
                // A repair cut off right before the mode leaves exactly our bytes. With any others
                // the user edited the file, and may have taken the mode away on purpose. Never
                // through a link, whose file is somebody else's.
                let lacks_its_mode = std::fs::symlink_metadata(&dolphins)
                    .is_ok_and(|meta| meta.is_file() && !has_its_mode(&meta));
                let is_as_written = || {
                    self.own_files()
                        .is_ok_and(|[_, ours, _]| dolphin.as_ref() == Some(&ours.bytes))
                };
                if lacks_its_mode && is_as_written() {
                    let _ = self.apply(Change::MakeExecutable { path: &dolphins });
                }
                return;
            }
            let mut programs = named.iter().flatten();
            if !programs.all(|program| is_ours(program) || is_gone(program)) {
                return;
            }
            if let Ok(files) = self.own_files() {
                let is_old = |file: &File| {
                    dolphin_is_old && file.path == dolphins || thunar_is_old && file.path == thunars
                };
                let (old, others): (Vec<_>, Vec<_>) = files.into_iter().partition(is_old);
                // Only an entry that names an old program brings the next start back here. So those
                // wait until all else is written, and each goes by itself, whatever becomes of the
                // other.
                if self.write(&others).is_ok() {
                    for file in &old {
                        let _ = self.write(std::slice::from_ref(file));
                    }
                }
            }
        }

        /// Stops at the first failure. That a home folder starts nothing is none: `found` tells.
        pub(super) fn write(&self, files: &[File]) -> AppResult<()> {
            files.iter().try_for_each(|file| {
                let (path, bytes) = (&file.path, &file.bytes);
                self.apply(Change::Save { path, bytes })?;
                if file.executable {
                    self.apply(Change::MakeExecutable { path })?;
                }
                Ok(())
            })
        }

        /// Tries all of them, whatever becomes of the others. The folders stay: other apps' files
        /// live there.
        fn remove(&self) -> AppResult<()> {
            let removed = self
                .paths()
                .map(|path| self.apply(Change::Remove { path: &path }));
            removed.into_iter().collect()
        }

        fn found(&self) -> AppResult<Found> {
            let paths = self.paths();
            let [icon, dolphin, thunar] = paths.each_ref().map(|path| read(path));
            let there = [icon?, dolphin?, thunar?];
            let [_, dolphin, thunar] = &there;
            if dolphin.is_none() && thunar.is_none() {
                return Ok(Found::Nothing);
            }
            let [_, dolphins, _] = &paths;
            let has_its_mode = std::fs::metadata(dolphins).is_ok_and(|it| has_its_mode(&it));
            // A home folder mounted `noexec` keeps the bit and says no all the same. Before
            // anything else that is wrong: turning this off and on again would fail here, and
            // Thunar's entry, which may well work, would be lost.
            if has_its_mode && !(self.can_start)(dolphins) {
                return Ok(Found::Barred);
            }
            let Some(program) = dolphin.as_deref().and_then(own_program) else {
                return Ok(Found::Partial);
            };
            let Ok(files) = self.files(&program) else {
                return Ok(Found::Partial);
            };
            let mut parts = files.iter().zip(&there);
            let is_as_written = parts.all(|(file, there)| there.as_ref() == Some(&file.bytes));
            Ok(if has_its_mode && is_as_written {
                Found::Whole { program }
            } else {
                Found::Partial
            })
        }

        /// The one door to a write. Removing what is missing is fine. A save puts a new file in
        /// the place of a link, and leaves what the link leads to alone.
        fn apply(&self, change: Change) -> AppResult<()> {
            #[cfg(test)]
            super::linux_tests::assert_may_write(&self.data);
            #[cfg(test)]
            if let Some(answer) = self.watch.before(&change.text(&self.data)) {
                return answer;
            }
            let changed = match change {
                Change::Save { path, bytes } => match crate::fsops::atomic_write(path, bytes) {
                    Err(AppError::Io(e)) => Err(e),
                    saved => saved.map_err(|_| ErrorKind::Other.into()),
                },
                Change::MakeExecutable { path } => {
                    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
                }
                Change::Remove { path } => match std::fs::remove_file(path) {
                    Err(e) if is_missing(&e) => Ok(()),
                    removed => removed,
                },
            };
            changed.map_err(|e| change_failed(&e))
        }
    }

    #[cfg(test)]
    impl Change<'_> {
        fn text(&self, data: &Path) -> String {
            let (what, path) = match self {
                Self::Save { path, .. } => ("save", path),
                Self::MakeExecutable { path } => ("make executable", path),
                Self::Remove { path } => ("remove", path),
            };
            format!("{what} {}", path.strip_prefix(data).unwrap().display())
        }
    }

    /// Whether a file's owner may start it, as far as the file itself goes.
    fn has_its_mode(meta: &std::fs::Metadata) -> bool {
        meta.permissions().mode() & 0o100 != 0
    }

    /// Nothing can be below a plain file that stands where one of our folders should.
    fn is_missing(e: &std::io::Error) -> bool {
        matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
    }

    /// Only "not there" is `None`. Without `O_NONBLOCK` a pipe in the file's place would wait for a
    /// writer; with it, one that has none reads as empty.
    pub(super) fn read(path: &Path) -> AppResult<Option<Vec<u8>>> {
        let mut bytes = Vec::new();
        let read = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .and_then(|file| file.take(READS_AT_MOST + 1).read_to_end(&mut bytes));
        match read {
            Ok(length) if length as u64 > READS_AT_MOST => Ok(Some(Vec::new())),
            Ok(_) => Ok(Some(bytes)),
            Err(e) if is_missing(&e) => Ok(None),
            Err(e) => Err(unanswered(e.kind() == ErrorKind::PermissionDenied)),
        }
    }

    /// `path` as text that fits on one line of an entry.
    fn text_of(path: &Path) -> Result<&str, &'static str> {
        path.to_str()
            .filter(|path| !path.is_empty() && !path.contains(char::is_control))
            .ok_or(CANT_HOLD)
    }

    /// As [`text_of`], for a program: Dolphin starts none with a `=` in its path, and no way to
    /// write a `%` works in both file managers. `TryExec` takes no quotes, so a reader that trims
    /// the line would look for a path without its last space.
    fn spelled(program: &Path) -> Result<&str, &'static str> {
        let path = text_of(program)?;
        if path.ends_with(char::is_whitespace) {
            return Err(CANT_HOLD);
        }
        if path.contains(['%', '=']) {
            return Err(HAS_CODE);
        }
        Ok(path)
    }

    /// `text` as the value of any key.
    fn value_escaped(text: &str) -> String {
        text.replace('\\', r"\\")
    }

    /// The start of a command: `path` in quotes, where these four need a backslash, and then
    /// escaped as any value.
    fn exec_escaped(path: &str) -> String {
        let mut quoted = String::new();
        for c in path.chars() {
            if matches!(c, '"' | '`' | '$' | '\\') {
                quoted.push('\\');
            }
            quoted.push(c);
        }
        format!("\"{}\"", value_escaped(&quoted))
    }

    /// Without `TopLevel` the entry can land in a submenu, and the number hides it while several
    /// folders are selected. `TryExec` hides it once the program is gone, but not in Plasma 6,
    /// where a click says that this file isn't valid.
    fn dolphin_entry(program: &Path, icon: &str) -> Result<String, &'static str> {
        let program = spelled(program)?;
        let (try_exec, exec) = (value_escaped(program), exec_escaped(program));
        Ok(format!(
            "[Desktop Entry]\n\
             Type=Service\n\
             MimeType=inode/directory;\n\
             Actions=openInGitDesktop;\n\
             X-KDE-Priority=TopLevel\n\
             X-KDE-RequiredNumberOfUrls=1\n\
             {TRY_EXEC}{try_exec}\n\
             \n\
             [Desktop Action openInGitDesktop]\n\
             Name={TEXT}\n\
             Icon={icon}\n\
             Exec={exec} {FROM_FOLDER_MENU} %f\n"
        ))
    }

    /// Nothing hides this entry while several folders are selected. `%F` hands all of them to one
    /// start, which then says to choose one; `%f` would start the app once for each.
    fn thunar_entry(program: &Path, icon: &str) -> Result<String, &'static str> {
        let program = spelled(program)?;
        let (try_exec, exec) = (value_escaped(program), exec_escaped(program));
        Ok(format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Name={TEXT}\n\
             Icon={icon}\n\
             MimeType=inode/directory;\n\
             NoDisplay=true\n\
             Terminal=false\n\
             {TRY_EXEC}{try_exec}\n\
             Exec={exec} {FROM_FOLDER_MENU} %F\n"
        ))
    }

    /// The program that an entry of ours names.
    pub(super) fn own_program(entry: &[u8]) -> Option<PathBuf> {
        let entry = std::str::from_utf8(entry).ok()?;
        let value = entry.lines().find_map(|line| line.strip_prefix(TRY_EXEC))?;
        let program = PathBuf::from(value.replace(r"\\", r"\"));
        program.is_absolute().then_some(program)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    const NOT_HERE: &str = "Only Windows and Linux have this setting.";

    pub(super) fn status(_app: &AppHandle) -> AppResult<FolderMenuStatus> {
        Ok(FolderMenuStatus::unavailable(NOT_HERE))
    }

    pub(super) fn turn_on(app: &AppHandle) -> AppResult<FolderMenuStatus> {
        status(app)
    }

    pub(super) fn turn_off(app: &AppHandle) -> AppResult<FolderMenuStatus> {
        status(app)
    }

    pub(super) fn refresh(_app: &AppHandle) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{first_failing, flips, index, open_text, spliced, Kind, Scan};

    #[test]
    fn a_status_has_two_keys_and_one_of_three_states() {
        for (state, name) in [
            (FolderMenuState::Off, "off"),
            (FolderMenuState::On, "on"),
            (FolderMenuState::Unavailable, "unavailable"),
        ] {
            let status = FolderMenuStatus {
                state,
                warning: None,
            };
            assert_eq!(
                serde_json::to_value(status).unwrap(),
                serde_json::json!({ "state": name, "warning": null })
            );
        }
        assert_eq!(
            serde_json::to_value(FolderMenuStatus::unavailable("Why.")).unwrap(),
            serde_json::json!({ "state": "unavailable", "warning": "Why." })
        );
    }

    #[test]
    fn a_command_and_the_refresh_wait_for_each_other() {
        let source = include_str!("folder_menu.rs");
        for (name, work) in [
            ("in_background", "work"),
            ("refresh_if_on", "platform::refresh"),
        ] {
            let scan = Scan::of_fn("folder_menu.rs", source, name);
            let check = |scan: &Scan| {
                let locks = scan.nodes().kind(Kind::Local).filter(|node| {
                    node.pat().as_deref() == Some("_held")
                        && node.expr().is_some_and(|value| value.is("held()"))
                });
                first_failing(&[(
                    locks.len() == 1 && scan.ordered(&[&locks, &scan.calls(work)]),
                    "holds the lock",
                )])
            };
            assert_eq!(check(&scan), Ok(()), "{name}");
            let body = open_text(&scan);
            let at = body.find("let _held").unwrap();
            // A bare underscore lets go at once.
            let mutant = spliced(&body, at..at + "let _held".len(), "let _");
            flips(&check, &scan, &mutant, name, "holds the lock");
        }
    }

    /// The setup's two starts work in the real place, so no test runs them.
    #[test]
    fn the_setups_starts_are_answered_before_anything_shows() {
        let main = Scan::of_fn("main.rs", include_str!("main.rs"), "main");
        let starts = [
            (
                "gitdesktop_lib::launch_args::is_give_back(&args)",
                "gitdesktop_lib::take_out_of_folder_menus",
                &[
                    "gitdesktop_lib::take_out_of_folder_menus();",
                    "gitdesktop_lib::give_links_back();",
                    "return;",
                ][..],
            ),
            (
                "gitdesktop_lib::launch_args::is_add_folder_menu(&args)",
                "gitdesktop_lib::add_to_folder_menus",
                &["std::process::exit(i32::from(!gitdesktop_lib::add_to_folder_menus()));"],
            ),
        ];
        for (gate, call, does) in starts {
            let check = |scan: &Scan| {
                let gated = scan.nodes().kind(Kind::If).filter(|branch| {
                    branch.cond().is_some_and(|cond| cond.is(gate))
                        && branch.body().is_some_and(|body| {
                            let stmts = body.stmts();
                            stmts.len() == does.len()
                                && stmts.iter().zip(does).all(|(stmt, code)| stmt.is(code))
                        })
                });
                let calls = scan.calls(call);
                first_failing(&[
                    (
                        gated.len() == 1 && calls.len() == 1,
                        "that start alone, which ends there",
                    ),
                    (
                        scan.ordered(&[
                            &calls,
                            &scan.calls("gitdesktop_lib::answer_terminal"),
                            &scan.calls("gitdesktop_lib::run"),
                        ]),
                        "before the terminal and the app",
                    ),
                    (
                        scan.text()
                            .contains(&format!("#[cfg(windows)]\n    if {gate}")),
                        "only on Windows",
                    ),
                ])
            };
            assert_eq!(check(&main), Ok(()), "{gate}");
            let body = open_text(&main);
            let gated = body.find(&format!("if {gate}")).unwrap();
            let end = gated + body[gated..].find("\n    }\n").unwrap() + "\n    }\n".len();
            let from = body[..gated].rfind("#[cfg(windows)]").unwrap();
            let mut late = body.clone();
            let last = body.rfind("gitdesktop_lib::run()").unwrap();
            late.insert_str(last, &body[from..end]);
            late.replace_range(from..end, "");
            let at = gated + "if ".len();
            for (mutant, how, clause) in [
                (
                    spliced(&body, at..at + gate.len(), "true"),
                    "for every start",
                    "that start alone, which ends there",
                ),
                (
                    late,
                    "after the terminal",
                    "before the terminal and the app",
                ),
                (
                    spliced(&body, from..gated, ""),
                    "everywhere",
                    "only on Windows",
                ),
            ] {
                flips(&check, &main, &mutant, how, clause);
            }
        }
    }

    /// They too work in the real place.
    #[test]
    fn what_the_setup_and_the_commands_call_does_what_it_says() {
        let source = include_str!("folder_menu.rs");
        let holds = |scan: &Scan, code: &str, mutants: &[(&str, &str)]| {
            let check = |scan: &Scan| {
                let stmts = scan.stmts();
                let is_all = stmts.len() == 1 && stmts.first().is_some_and(|stmt| stmt.is(code));
                first_failing(&[(is_all, "does this alone")])
            };
            assert_eq!(check(scan), Ok(()), "{code}");
            let body = open_text(scan);
            for (from, to) in mutants {
                let at = body.find(from).unwrap();
                let mutant = spliced(&body, at..at + from.len(), to);
                flips(&check, scan, &mutant, to, "does this alone");
            }
        };
        let of_fn = |name: &str| Scan::of_fn("folder_menu.rs", source, name);
        holds(
            &of_fn("take_out_of_folder_menus"),
            "at_most(TAKES_OUT_WITHIN, || {
                if let Ok(Some(setup)) = platform::Setup::of_this_program() {
                    setup.take_out();
                }
            });",
            &[
                ("at_most(TAKES_OUT_WITHIN, ||", "std::convert::identity("),
                ("TAKES_OUT_WITHIN", "Duration::MAX"),
                ("setup.take_out()", "let _ = setup.turn_off()"),
            ],
        );
        holds(
            &of_fn("add_to_folder_menus"),
            "matches!(platform::Setup::of_this_program(), Ok(Some(setup)) if setup.turn_on().is_ok())",
            &[
                (" if setup.turn_on().is_ok()", ""),
                ("is_ok()", "is_err()"),
                ("setup.turn_on()", "setup.turn_off()"),
            ],
        );

        let production = source.split("\n#[cfg(test)]\nmod tests {").next().unwrap();
        let indexed = index("folder_menu.rs", production);
        for (does, other) in [("turn_on", "turn_off"), ("turn_off", "turn_on")] {
            let (call, wrong) = (format!("platform::{does}"), format!("platform::{other}"));
            holds(
                &of_fn(&format!("folder_menu_{does}")),
                &format!("in_background(app, {call}).await"),
                &[(&call, &wrong)],
            );
            // One on each system; the methods of the same name take no app.
            let each: Vec<Scan> = indexed
                .fns()
                .iter()
                .filter(|item| item.name == does)
                .map(|item| Scan::of_item(does, &indexed, item))
                .filter(|scan| scan.text().contains("&AppHandle"))
                .collect();
            let [windows, linux, macos] = &each[..] else {
                panic!("{} for {does}", each.len());
            };
            let (call, wrong) = (format!("?.{does}()"), format!("?.{other}()"));
            for (scan, setup) in [(windows, "usable()"), (linux, "usable(app)")] {
                holds(scan, &format!("{setup}{call}"), &[(&call, &wrong)]);
            }
            holds(macos, "status(app)", &[]);
        }

        let each: Vec<Scan> = indexed
            .fns()
            .iter()
            .filter(|item| item.name == "refresh")
            .map(|item| Scan::of_item("refresh", &indexed, item))
            .filter(|scan| scan.text().contains("&AppHandle"))
            .collect();
        let [windows, linux, macos] = &each[..] else {
            panic!("{} for refresh", each.len());
        };
        for (scan, setup) in [
            (windows, "Setup::of_this_program()"),
            (linux, "Setup::here(app)"),
        ] {
            holds(
                scan,
                &format!("if let Ok(Some(setup)) = {setup} {{ setup.refresh(); }}"),
                &[
                    ("setup.refresh();", ""),
                    ("setup.refresh()", "let _ = setup.turn_on()"),
                ],
            );
        }
        assert!(macos.stmts().is_empty());
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::platform::{
        command_key, entries, own_program, root, Change, Setup, CANT_HOLD, HAS_PERCENT,
        INSIDE_A_FOLDER, NOT_KEPT, ON_A_DRIVE, ON_A_FOLDER, TREES,
    };
    use super::*;
    use crate::source_scan::{first_failing, flips, open_text, prepended, Scan};
    use std::cell::{Cell, RefCell};
    use std::ffi::OsString;
    use std::io::ErrorKind;
    use winreg::enums::{RegType, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ};
    use winreg::types::{FromRegValue, ToRegValue};
    use winreg::{RegKey, RegValue};

    const SCRATCH: &str = r"Software\GitDesktopTest\";
    const REFUSED: &str = "Windows refused the change.";
    const BROKEN: &str = "Windows couldn't make the change.";

    fn may_write(root: &str) -> bool {
        root.strip_prefix(SCRATCH)
            .is_some_and(|rest| !rest.is_empty())
    }

    /// Every write of a test build passes here first.
    pub(super) fn assert_may_write(root: &str) {
        assert!(
            may_write(root),
            "a test must not write to the user's own registry"
        );
    }

    /// Asks the guard alone: no test makes a `Setup` for the real place.
    #[test]
    fn a_test_may_write_only_in_the_scratch_key() {
        assert!(may_write(r"Software\GitDesktopTest\x"));
        assert!(may_write(root(Some("x".into()), false).unwrap()));
        let real = root(None, false).unwrap();
        for wrong in [
            real,
            "",
            "Software",
            r"Software\GitDesktopTest",
            r"Software\GitDesktopTest\",
            r"Software\Other\Software\GitDesktopTest\x",
        ] {
            assert!(!may_write(wrong), "{wrong}");
        }
        assert!(std::panic::catch_unwind(|| assert_may_write(real)).is_err());
    }

    /// Without this the guard would protect only the writes that remember it.
    #[test]
    fn the_one_door_to_a_write_asks_the_guard_first() {
        let source = include_str!("folder_menu.rs");
        let door = Scan::of_fn("folder_menu.rs", source, "change");
        let guard = "super::windows_tests::assert_may_write(&self.root);";
        let check = |scan: &Scan| {
            first_failing(&[(
                scan.stmts().first().is_some_and(|first| first.is(guard)),
                "asks first",
            )])
        };
        assert_eq!(check(&door), Ok(()));
        let late = prepended("change", &open_text(&door), "let early = self.root.len();");
        flips(&check, &door, &late, "asked later", "asks first");

        let production = source.split("\n#[cfg(test)]\nmod tests {").next().unwrap();
        let production = Scan::file("folder_menu.rs", production);
        for (name, times) in [
            ("create_subkey", 0),
            ("create_subkey_with_flags", 1),
            ("create_subkey_with_options_flags", 0),
            ("create_subkey_transacted", 0),
            ("set_value", 1),
            ("set_raw_value", 0),
            ("delete_value", 0),
            ("delete_subkey", 0),
            ("delete_subkey_with_flags", 0),
            ("delete_subkey_all", 1),
            ("rename_subkey", 0),
            ("copy_tree", 0),
            ("encode", 0),
        ] {
            assert_eq!(door.reach(name).len(), times, "{name}");
            assert_eq!(production.reach(name).len(), times, "{name}");
        }
        assert!(production.paths("HKEY_LOCAL_MACHINE").is_empty());
    }

    #[test]
    fn only_an_installed_build_works_in_the_real_place() {
        assert_eq!(root(None, false), Some(r"Software\Classes"));
        assert_eq!(root(Some("".into()), false), Some(r"Software\Classes"));
        assert_eq!(root(None, true), None);
        assert_eq!(root(Some("".into()), true), None);
        for development in [true, false] {
            for named in ["x", r"C:\x", " ", "0", r"Software\Classes"] {
                assert_eq!(
                    root(Some(named.into()), development),
                    Some(r"Software\GitDesktopTest\FolderMenu"),
                    "{named}"
                );
            }
        }
        // The one fn that reads the machine, which no test may run.
        assert_eq!(DIR_ENV, "GD_FOLDER_MENU_DIR");
        let source = include_str!("folder_menu.rs");
        let scan = Scan::of_fn("folder_menu.rs", source, "of_this_program");
        let asks = scan.calls("root").expect_one();
        assert!(asks.args_are(&["std::env::var_os(DIR_ENV)", "cfg!(debug_assertions)"]));
    }

    #[test]
    fn the_setup_program_uses_this_name_and_this_word() {
        let entry = format!(
            r"{}\{}",
            root(None, false).unwrap(),
            command_key(ON_A_FOLDER)
        );
        assert_eq!(
            entry,
            r"Software\Classes\Directory\shell\GitDesktop.FolderMenu\command"
        );
        let hook = include_str!("../windows/hooks.nsh");
        let check = |text: &str| {
            let word = crate::launch_args::ADD_FOLDER_MENU;
            let start = format!(r#"ExecWait '"$INSTDIR\${{MAINBINARYNAME}}.exe" {word}' $0"#);
            let classes = root(None, false).unwrap();
            let read = |into: &str, tree: &str| {
                let command = command_key(tree);
                format!(r#"ReadRegStr {into} HKCU "{classes}\{command}" """#)
            };
            let holds = |function: &str, code: &str| {
                let head = format!("Function {function}");
                let lines = text.lines().map(str::trim);
                lines
                    .skip_while(|line| *line != head)
                    .take_while(|line| *line != "FunctionEnd")
                    .any(|line| line == code)
            };
            first_failing(&[
                (
                    holds("GdShowFolderMenuBox", &read("$0", ON_A_FOLDER)),
                    "no box once the entry is there",
                ),
                (
                    holds("GdLeaveFolderMenuBox", &start),
                    "a ticked box starts the app for it",
                ),
                (
                    holds(".onGUIEnd", &read("$1", ON_A_FOLDER)),
                    "a setup without an app looks for the folder's",
                ),
                (
                    holds(".onGUIEnd", &read("$2", ON_A_DRIVE)),
                    "a setup without an app looks for the drive's",
                ),
                (
                    holds(".onGUIEnd", &read("$3", INSIDE_A_FOLDER)),
                    "a setup without an app looks for the empty space's",
                ),
            ])
        };
        assert_eq!(check(hook), Ok(()));
        let named = |into: &str, tree: &str| format!(r#"{into} HKCU "Software\Classes\{tree}"#);
        let other = INSIDE_A_FOLDER;
        for (from, to, clause) in [
            (
                named("$0", ON_A_FOLDER),
                named("$0", other),
                "no box once the entry is there",
            ),
            (
                " --add-folder-menu'".to_owned(),
                " --add-folder-menus'".to_owned(),
                "a ticked box starts the app for it",
            ),
            (
                "Function GdLeaveFolderMenuBox".to_owned(),
                "Function GdOther".to_owned(),
                "a ticked box starts the app for it",
            ),
            (
                named("$1", ON_A_FOLDER),
                named("$1", other),
                "a setup without an app looks for the folder's",
            ),
            (
                named("$2", ON_A_DRIVE),
                named("$2", other),
                "a setup without an app looks for the drive's",
            ),
            (
                named("$3", INSIDE_A_FOLDER),
                named("$3", ON_A_DRIVE),
                "a setup without an app looks for the empty space's",
            ),
        ] {
            assert_eq!(hook.matches(&from).count(), 1, "{from}");
            assert_eq!(
                check(&hook.replace(&from, &to)),
                Err(clause.to_owned()),
                "{to}"
            );
        }
    }

    /// What becomes of a write.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Fate {
        Refused,
        Broken,
        /// Reported as done, but nothing is written.
        Lost,
    }

    /// Lists every write in order, and lets those that a test names go wrong.
    #[derive(Default)]
    pub(super) struct Watch {
        seen: RefCell<Vec<String>>,
        /// The writes at these places in the list go wrong.
        writes: RefCell<Vec<(usize, Fate)>>,
        reads: Cell<usize>,
        /// The read at this place goes wrong.
        read: Cell<Option<(usize, ErrorKind)>>,
    }

    impl Watch {
        /// The answer in place of the write, if it doesn't happen.
        pub(super) fn before(&self, change: &Change) -> Option<AppResult<()>> {
            let mut seen = self.seen.borrow_mut();
            let at = seen.len();
            seen.push(match change {
                Change::Set { key, name, .. } => format!("set {key} [{name}]"),
                Change::Remove { tree } => format!("remove {tree}"),
            });
            let writes = self.writes.borrow();
            let (_, fate) = writes.iter().find(|(wrong, _)| *wrong == at)?;
            let failed = |kind: ErrorKind| Err(change_failed(&kind.into()));
            Some(match fate {
                Fate::Refused => failed(ErrorKind::PermissionDenied),
                Fate::Broken => failed(ErrorKind::Other),
                Fate::Lost => Ok(()),
            })
        }

        pub(super) fn read(&self) -> std::io::Result<()> {
            let at = self.reads.replace(self.reads.get() + 1);
            match self.read.get() {
                Some((wrong, kind)) if wrong == at => Err(kind.into()),
                _ => Ok(()),
            }
        }

        fn clear(&self) {
            self.seen.borrow_mut().clear();
            self.reads.set(0);
            self.writes.borrow_mut().clear();
            self.read.set(None);
        }
    }

    /// An app in a folder with a hostile name, and a scratch key of its own that goes on drop.
    struct Place {
        folder: tempfile::TempDir,
        setup: Setup,
    }

    impl Drop for Place {
        fn drop(&mut self) {
            assert_may_write(&self.setup.root);
            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&self.setup.root);
        }
    }

    const NEIGHBOURS: [&str; 3] = [
        r"Directory\shell\Other",
        r"Drive\shell\Other",
        r"Directory\Background\shell\Other",
    ];

    /// Another app's entries are there already.
    fn place() -> Place {
        let folder = tempfile::Builder::new()
            .prefix("gd-folder-menu-")
            .tempdir()
            .unwrap();
        let program = folder.path().join("a,1 & (D\u{e9}sk) 'x'");
        std::fs::create_dir(&program).unwrap();
        let program = program.join("gitdesktop.exe");
        std::fs::write(&program, "app").unwrap();
        let place = Place {
            folder,
            setup: Setup {
                root: format!("{SCRATCH}FolderMenu-{}", uuid::Uuid::new_v4().simple()),
                program,
                watch: Watch::default(),
            },
        };
        for key in NEIGHBOURS {
            place.put_text(key, "", "Other app");
            place.put_text(&command_key(key), "", r#""C:\Other\other.exe" "%V""#);
        }
        place
    }

    /// A key, a value's name, its type and its text. The key itself has no type.
    type Value = (String, String, Option<RegType>, String);

    impl Place {
        fn turned_on(self) -> Self {
            self.setup.turn_on().unwrap();
            self.setup.watch.clear();
            self
        }

        fn key(&self, key: &str) -> RegKey {
            assert_may_write(&self.setup.root);
            RegKey::predef(HKEY_CURRENT_USER)
                .create_subkey_with_flags(
                    format!(r"{}\{key}", self.setup.root),
                    KEY_READ | KEY_WRITE,
                )
                .unwrap()
                .0
        }

        fn remove_key(&self, key: &str) {
            assert_may_write(&self.setup.root);
            RegKey::predef(HKEY_CURRENT_USER)
                .delete_subkey_all(format!(r"{}\{key}", self.setup.root))
                .unwrap();
        }

        fn put_text(&self, key: &str, name: &str, text: &str) {
            self.key(key).set_value(name, &text).unwrap();
        }

        fn put_type(&self, key: &str, name: &str, vtype: RegType, text: &str) {
            let bytes = text.to_reg_value().bytes;
            let value = RegValue { bytes, vtype };
            self.key(key).set_raw_value(name, &value).unwrap();
        }

        /// Makes all entries start `program`.
        fn starts(&self, program: &Path) {
            for tree in TREES {
                self.starts_from(tree, program);
            }
        }

        /// Makes the one entry in `tree` start `program`.
        fn starts_from(&self, tree: &str, program: &Path) {
            for entry in entries(program).unwrap() {
                if entry.key.starts_with(tree) {
                    self.put_text(&entry.key, entry.name, &entry.text);
                }
            }
        }

        /// Everything below the root, so a key in an unexpected place shows too.
        fn dump(&self) -> Vec<Value> {
            fn walk(key: &RegKey, at: &str, into: &mut Vec<Value>) {
                into.push((at.to_owned(), String::new(), None, String::new()));
                for value in key.enum_values() {
                    let (name, value) = value.unwrap();
                    let text = String::from_reg_value(&value).unwrap();
                    into.push((at.to_owned(), name, Some(value.vtype), text));
                }
                for name in key.enum_keys().map(Result::unwrap) {
                    let below = format!(r"{at}\{name}");
                    walk(&key.open_subkey(&name).unwrap(), &below, into);
                }
            }
            let mut values = Vec::new();
            let root = RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey(&self.setup.root)
                .unwrap();
            for name in root.enum_keys().map(Result::unwrap) {
                walk(&root.open_subkey(&name).unwrap(), &name, &mut values);
            }
            values.sort_by_key(|value| (value.0.clone(), value.2.is_some(), value.1.clone()));
            values
        }

        fn ours(&self) -> Vec<Value> {
            let mut values = self.dump();
            values.retain(|value| value.0.contains("GitDesktop"));
            values
        }

        fn others(&self) -> Vec<Value> {
            let mut values = self.dump();
            values.retain(|value| !value.0.contains("GitDesktop"));
            values
        }

        fn seen(&self) -> Vec<String> {
            self.setup.watch.seen.borrow().clone()
        }

        fn another_copy(&self) -> PathBuf {
            let copy = self.folder.path().join("copy.exe");
            std::fs::write(&copy, "app").unwrap();
            copy
        }

        fn gone(&self) -> PathBuf {
            self.folder.path().join("old").join("gitdesktop.exe")
        }
    }

    /// On a drive that isn't there, which may come back.
    fn away() -> PathBuf {
        ('D'..='Z')
            .map(|drive| PathBuf::from(format!(r"{drive}:\")))
            .find(|drive| !drive.exists())
            .expect("a free drive letter")
            .join("gitdesktop.exe")
    }

    fn message<T: std::fmt::Debug>(answer: AppResult<T>) -> String {
        match answer.unwrap_err() {
            AppError::Command(message) => message,
            other => panic!("{other:?}"),
        }
    }

    fn not_whole() -> FolderMenuStatus {
        FolderMenuStatus::on(Some(
            "The menu entry has changed. Turn this off and on again to restore it.".into(),
        ))
    }

    /// A state that a press can find: its name, and what makes it.
    type Before = (&'static str, fn(&Place));

    const BEFORES: [Before; 7] = [
        ("nothing", |_| {}),
        ("ours", |place| place.starts(&place.setup.program)),
        ("another copy's", |place| {
            place.starts(&place.another_copy());
        }),
        ("one whose program is gone", |place| {
            place.starts(&place.gone());
        }),
        ("half an entry", |place| {
            place.put_text(INSIDE_A_FOLDER, "Icon", "old");
        }),
        ("all but the drive's", |place| {
            place.starts(&place.setup.program);
            place.remove_key(ON_A_DRIVE);
        }),
        ("stale values and keys", |place| {
            place.starts(&place.setup.program);
            place.put_text(INSIDE_A_FOLDER, "MultiSelectModel", "Single");
            for tree in TREES {
                place.put_text(&command_key(tree), "DelegateExecute", "{x}");
                place.put_text(&format!(r"{tree}\shell\more"), "", "old");
            }
        }),
    ];

    #[test]
    fn turning_on_writes_exactly_these_values_over_whatever_is_there() {
        for (before, prepare) in BEFORES {
            let place = place();
            let others = place.others();
            prepare(&place);
            assert_eq!(
                place.setup.turn_on().unwrap(),
                FolderMenuStatus::on(None),
                "{before}"
            );
            let program = place.setup.program.to_str().unwrap();
            let command = format!(r#""{program}" --from-folder-menu "%V""#);
            let icon = format!("{program},0");
            let folder = r"Directory\shell\GitDesktop.FolderMenu";
            let drive = r"Drive\shell\GitDesktop.FolderMenu";
            let empty_space = r"Directory\Background\shell\GitDesktop.FolderMenu";
            let selectable = [
                ("", "Open in GitDes&ktop"),
                ("Icon", &icon),
                ("MultiSelectModel", "Single"),
                ("NoWorkingDirectory", ""),
            ];
            let mut want = Vec::new();
            for (key, values) in [
                (
                    empty_space.to_owned(),
                    &[
                        ("", "Open in GitDes&ktop"),
                        ("Icon", &icon),
                        ("NoWorkingDirectory", ""),
                    ][..],
                ),
                (format!(r"{empty_space}\command"), &[("", &command)]),
                (folder.to_owned(), &selectable),
                (format!(r"{folder}\command"), &[("", &command)]),
                (drive.to_owned(), &selectable),
                (format!(r"{drive}\command"), &[("", &command)]),
            ] {
                want.push((key.clone(), String::new(), None, String::new()));
                for (name, text) in values {
                    let (name, text) = (name.to_string(), text.to_string());
                    want.push((key.clone(), name, Some(REG_SZ), text));
                }
            }
            let texts = want.iter().filter(|value| value.2.is_some());
            assert_eq!(texts.count(), 14);
            assert_eq!(place.ours(), want, "{before}");
            assert_eq!(place.others(), others, "{before}");
            assert_eq!(place.setup.status().unwrap(), FolderMenuStatus::on(None));
        }
    }

    #[test]
    fn turning_off_leaves_nothing_of_ours_and_keeps_the_neighbours() {
        let off = FolderMenuStatus::off();
        for (before, prepare) in BEFORES {
            let place = place();
            let others = place.others();
            prepare(&place);
            assert_eq!(place.setup.turn_off().unwrap(), off, "{before}");
            assert!(place.ours().is_empty(), "{before}");
            assert_eq!(place.others(), others, "{before}");
            assert_eq!(place.setup.status().unwrap(), off, "{before}");
        }

        // The keys above ours stay, also when nothing else is in them.
        let place = place().turned_on();
        for key in NEIGHBOURS {
            place.remove_key(key);
        }
        place.setup.turn_off().unwrap();
        let keys: Vec<String> = place.dump().into_iter().map(|value| value.0).collect();
        assert_eq!(
            keys,
            [
                "Directory",
                r"Directory\Background",
                r"Directory\Background\shell",
                r"Directory\shell",
                "Drive",
                r"Drive\shell",
            ]
        );
    }

    #[test]
    fn an_entry_with_any_value_missing_or_changed_is_not_whole() {
        let place = place().turned_on();
        let whole = entries(&place.setup.program).unwrap();
        assert_eq!(whole.len(), 14);
        let status = || place.setup.status().unwrap();
        for entry in &whole {
            let (key, name, text) = (entry.key.as_str(), entry.name, entry.text.as_str());
            let what = format!("{key} [{name}]");
            place.key(key).delete_value(name).unwrap();
            assert_eq!(status(), not_whole(), "{what} missing");
            place.put_text(key, name, &format!("{text}x"));
            assert_eq!(status(), not_whole(), "{what} changed");
            place.put_type(key, name, REG_EXPAND_SZ, text);
            assert_eq!(status(), not_whole(), "{what} of another type");
            place.put_text(key, name, text);
            assert_eq!(status(), FolderMenuStatus::on(None), "{what} back");
        }
        for tree in TREES {
            for key in [command_key(tree), tree.to_owned()] {
                place.remove_key(&key);
                assert_eq!(status(), not_whole(), "{key}");
                place.starts(&place.setup.program);
                assert_eq!(status(), FolderMenuStatus::on(None));
            }
        }
        for tree in TREES {
            place.starts_from(tree, &place.another_copy());
            assert_eq!(status(), not_whole(), "{tree} starts another program");
            place.starts_from(tree, &place.setup.program);
            assert_eq!(status(), FolderMenuStatus::on(None));
        }

        // A key with nothing in it is ours all the same.
        for tree in TREES {
            let place = self::place();
            place.key(tree);
            assert_eq!(place.setup.status().unwrap(), not_whole(), "{tree}");
        }

        // For Windows both are one name.
        place.key(ON_A_DRIVE).delete_value("Icon").unwrap();
        let icon = whole.iter().find(|entry| entry.name == "Icon").unwrap();
        place.put_text(ON_A_DRIVE, "ICON", &icon.text);
        assert_eq!(status(), FolderMenuStatus::on(None));
    }

    /// The first ones hide the entry or start something else; the last one of each does nothing.
    #[test]
    fn an_entry_with_anything_more_in_it_is_not_whole() {
        let place = place().turned_on();
        let status = || place.setup.status().unwrap();
        let mut more = 0;
        for tree in TREES {
            for key in [tree.to_owned(), command_key(tree)] {
                for name in [
                    "ProgrammaticAccessOnly",
                    "LegacyDisable",
                    "Extended",
                    "AppliesTo",
                    "SubCommands",
                    "MultiSelectModel",
                    "DelegateExecute",
                    "note",
                ] {
                    let ours = entries(&place.setup.program).unwrap();
                    if ours
                        .iter()
                        .any(|entry| entry.key == key && entry.name == name)
                    {
                        continue;
                    }
                    place.put_text(&key, name, "");
                    assert_eq!(status(), not_whole(), "{key} [{name}]");
                    place.key(&key).delete_value(name).unwrap();
                    assert_eq!(status(), FolderMenuStatus::on(None));
                    more += 1;
                }
                for name in ["DropTarget", "ddeexec", "shell", "note"] {
                    let below = format!(r"{key}\{name}");
                    place.key(&below);
                    assert_eq!(status(), not_whole(), "{below}");
                    place.remove_key(&below);
                    assert_eq!(status(), FolderMenuStatus::on(None));
                    more += 1;
                }
            }
        }
        // Two of ours have the one name themselves.
        assert_eq!(more, 6 * (8 + 4) - 2);
    }

    #[test]
    fn an_entry_that_starts_another_copy_says_which() {
        let place = place();
        let isnt_there = "It names a copy of GitDesktop that isn't there now";
        for (program, what) in [
            (place.another_copy(), "It opens another copy of GitDesktop"),
            (away(), isnt_there),
            (place.gone(), isnt_there),
        ] {
            place.starts(&program);
            assert_eq!(
                place.setup.status().unwrap(),
                FolderMenuStatus::on(Some(format!(
                    "{what}, at {}. Turn this off and on again to use this one.",
                    program.display()
                )))
            );
        }
        let capitals = place.setup.program.to_str().unwrap().to_ascii_uppercase();
        place.starts(Path::new(&capitals));
        assert_eq!(
            place.setup.status().unwrap(),
            FolderMenuStatus::on(None),
            "this one, spelled otherwise"
        );
        place.starts(&place.folder.path().join("a\u{202e}b.exe"));
        let warning = place.setup.status().unwrap().warning.unwrap();
        assert!(warning.contains(r"\ab.exe. Turn"), "{warning:?}");
    }

    #[test]
    fn a_failed_read_is_an_error_and_never_off() {
        for is_on in [true, false] {
            let place = if is_on { place().turned_on() } else { place() };
            place.setup.status().unwrap();
            let reads = place.setup.watch.reads.get();
            assert!(reads >= TREES.len());
            for at in 0..reads {
                for (kind, says) in [
                    (ErrorKind::PermissionDenied, "Windows refused the request."),
                    (ErrorKind::Other, "Windows couldn't answer."),
                ] {
                    place.setup.watch.clear();
                    place.setup.watch.read.set(Some((at, kind)));
                    assert_eq!(message(place.setup.status()), says, "read {at}");
                }
            }
        }

        // One that Windows itself refuses: no key has a name this long.
        let mut place = place();
        let long = format!(r"{}\{}", place.setup.root, "x".repeat(300));
        let root = std::mem::replace(&mut place.setup.root, long);
        let answer = place.setup.status();
        place.setup.root = root;
        assert_eq!(message(answer), "Windows couldn't answer.");
    }

    #[test]
    fn a_press_that_fails_anywhere_leaves_nothing_of_ours_behind() {
        let writes = {
            let place = place();
            place.setup.turn_on().unwrap();
            place.seen()
        };
        assert_eq!(writes.len(), 17, "{writes:?}");
        // Cut off at any point, no drive in the tree shows an entry that gives an error.
        let first = |tree: &str| {
            let of_tree = |write: &String| write.starts_with(&format!("set {tree} "));
            writes.iter().position(of_tree).unwrap()
        };
        let last_of_drive = format!("set {} []", command_key(ON_A_DRIVE));
        let whole_drive = writes.iter().position(|write| *write == last_of_drive);
        assert!(whole_drive.unwrap() < first(INSIDE_A_FOLDER));
        for (before, prepare) in BEFORES {
            for (at, write) in writes.iter().enumerate() {
                for (fate, says) in [
                    (Fate::Refused, REFUSED),
                    (Fate::Broken, BROKEN),
                    (Fate::Lost, NOT_KEPT),
                ] {
                    // What a removal leaves behind is written over, so losing one can go unseen.
                    if fate == Fate::Lost && write.starts_with("remove") {
                        continue;
                    }
                    let place = place();
                    let others = place.others();
                    prepare(&place);
                    place.setup.watch.writes.replace(vec![(at, fate)]);
                    let what = format!("{before}, {write}, {fate:?}");
                    assert_eq!(message(place.setup.turn_on()), says, "{what}");
                    assert!(place.ours().is_empty(), "{what}");
                    assert_eq!(place.others(), others, "{what}");
                }
            }
        }

        let place = place();
        place.setup.watch.read.set(Some((0, ErrorKind::Other)));
        assert_eq!(message(place.setup.turn_on()), "Windows couldn't answer.");
        assert!(place.ours().is_empty());
    }

    /// Each way to take the entries out, and whether it reports a failure.
    const WAYS_OUT: [(WayOut, bool); 2] = [
        (|place| place.setup.turn_off().map(drop), true),
        (
            |place| {
                place.setup.take_out();
                Ok(())
            },
            false,
        ),
    ];
    type WayOut = fn(&Place) -> AppResult<()>;

    /// Which of the three entries are there, in the order a removal takes them out.
    fn there(place: &Place) -> Vec<&'static str> {
        let ours = place.ours();
        let is_there = |tree: &&str| ours.iter().any(|value| value.0.starts_with(tree));
        REMOVALS.into_iter().filter(is_there).collect()
    }

    /// A drive in Explorer's tree shows an entry that gives an error otherwise.
    fn assert_no_error_shows(there: &[&str], what: &str) {
        let shows = there.contains(&INSIDE_A_FOLDER) && !there.contains(&ON_A_DRIVE);
        assert!(!shows, "{what}: {there:?}");
    }

    #[test]
    fn a_removal_that_fails_leaves_no_error_on_drives_and_reports_the_first_failure() {
        const FATES: [Option<Fate>; 3] = [None, Some(Fate::Refused), Some(Fate::Broken)];
        for (way_out, reports) in WAYS_OUT {
            for all in 0..27 {
                let fates = [FATES[all % 3], FATES[all / 3 % 3], FATES[all / 9]];
                let what = format!("{fates:?}");
                let keeps_the_drives = fates[0].is_some();
                let mut tried: Vec<_> = REMOVALS.into_iter().zip(fates).collect();
                if keeps_the_drives {
                    tried.remove(1);
                }
                let place = place().turned_on();
                let wrong = tried.iter().enumerate();
                let wrong = wrong.filter_map(|(at, (_, fate))| Some((at, (*fate)?)));
                place.setup.watch.writes.replace(wrong.collect());
                let answer = way_out(&place);

                let seen: Vec<_> = tried.iter().map(|it| format!("remove {}", it.0)).collect();
                assert_eq!(place.seen(), seen, "{what}");
                let stays = |tree: &&str| {
                    let failed = |it: &(&str, Option<Fate>)| it.0 == *tree && it.1.is_some();
                    tried.iter().any(failed) || (*tree == ON_A_DRIVE && keeps_the_drives)
                };
                let stay: Vec<_> = REMOVALS.into_iter().filter(stays).collect();
                assert_eq!(there(&place), stay, "{what}");
                assert_no_error_shows(&stay, &what);
                match tried.iter().find_map(|it| it.1).filter(|_| reports) {
                    Some(Fate::Refused) => assert_eq!(message(answer), REFUSED, "{what}"),
                    Some(_) => assert_eq!(message(answer), BROKEN, "{what}"),
                    None => answer.unwrap(),
                }
            }
        }
    }

    #[test]
    fn a_removal_cut_off_anywhere_leaves_no_error_on_drives() {
        for (way_out, _) in WAYS_OUT {
            for at in 0..=REMOVALS.len() {
                let place = place().turned_on();
                // Nothing from here on happens.
                let lost = (at..REMOVALS.len()).map(|at| (at, Fate::Lost)).collect();
                place.setup.watch.writes.replace(lost);
                way_out(&place).unwrap();
                assert_eq!(place.seen(), REMOVALS.map(|tree| format!("remove {tree}")));
                assert_eq!(there(&place), REMOVALS[at..]);
                assert_no_error_shows(&there(&place), &format!("cut off at {at}"));
            }
        }
    }

    #[test]
    fn a_start_repairs_only_an_entry_whose_program_is_gone() {
        let place = place().turned_on();
        let whole = place.dump();
        place.starts(&place.gone());
        let on_a_folder = place.key(ON_A_FOLDER);
        on_a_folder.delete_value("NoWorkingDirectory").unwrap();
        place.setup.refresh();
        assert_eq!(place.dump(), whole, "the whole entry anew");

        for kept in [place.setup.program.clone(), place.another_copy(), away()] {
            place.starts(&kept);
            place.setup.watch.clear();
            place.setup.refresh();
            assert!(place.seen().is_empty(), "{kept:?}");
        }

        // One of them may be another copy's.
        for tree in TREES {
            for (one, others) in [
                (place.another_copy(), place.gone()),
                (place.gone(), place.another_copy()),
            ] {
                place.starts(&others);
                place.starts_from(tree, &one);
                place.setup.refresh();
                assert!(place.seen().is_empty(), "{tree}, {one:?}");
            }
            // One that is gone beside ours is repaired.
            place.starts(&place.setup.program);
            place.starts_from(tree, &place.gone());
            place.setup.refresh();
            assert_eq!(place.dump(), whole, "{tree}");
            place.setup.watch.clear();
        }

        let place = self::place();
        place.setup.refresh();
        assert!(place.seen().is_empty(), "never added by itself");
    }

    /// Such an entry names nobody, so only another one can say that a program is gone.
    #[test]
    fn a_start_replaces_a_command_of_another_shape_only_beside_one_that_is_gone() {
        let place = place().turned_on();
        let whole = place.dump();
        for tree in TREES {
            for (program, writes) in [(place.setup.program.clone(), 0), (place.gone(), 14)] {
                place.starts(&program);
                let command = format!(r#""{}" "%V""#, place.gone().display());
                place.put_text(&command_key(tree), "", &command);
                place.setup.watch.clear();
                place.setup.refresh();
                assert_eq!(place.seen().len(), writes, "{tree}, {program:?}");
            }
            assert_eq!(place.dump(), whole, "{tree}");
        }
    }

    #[test]
    fn a_start_changes_nothing_while_an_entry_cant_be_read() {
        for (at, tree) in TREES.into_iter().enumerate() {
            let place = place();
            place.starts(&place.gone());
            place.starts_from(tree, &place.another_copy());
            let before = place.dump();
            for kind in [ErrorKind::PermissionDenied, ErrorKind::Other] {
                place.setup.watch.clear();
                place.setup.watch.read.set(Some((at, kind)));
                place.setup.refresh();
                assert!(place.seen().is_empty(), "{tree}, {kind:?}");
                assert_eq!(place.dump(), before, "{tree}, {kind:?}");
            }
        }
    }

    #[test]
    fn a_repair_that_fails_leaves_the_entry_for_the_next_start() {
        for at in 0..14 {
            let place = place();
            place.starts(&place.gone());
            let parts = place.ours().len();
            place.setup.watch.writes.replace(vec![(at, Fate::Refused)]);
            place.setup.refresh();
            assert_eq!(place.seen().len(), at + 1);
            assert_eq!(place.ours().len(), parts, "write {at}");
            place.setup.watch.clear();
            place.setup.refresh();
            assert_eq!(place.setup.status().unwrap(), FolderMenuStatus::on(None));
        }
    }

    /// Each entry is missing, this program's or an old one's, and every write fails once.
    #[test]
    fn a_repair_cut_off_anywhere_is_finished_by_the_next_start() {
        let mut repairs = 0;
        for all in 0..27 {
            let states = [all % 3, all / 3 % 3, all / 9];
            if !states.contains(&2) {
                continue;
            }
            for at in 0..=14 {
                let place = place();
                for (tree, state) in TREES.into_iter().zip(states) {
                    match state {
                        0 => {}
                        1 => place.starts_from(tree, &place.setup.program),
                        _ => place.starts_from(tree, &place.gone()),
                    }
                }
                place.setup.watch.writes.replace(vec![(at, Fate::Refused)]);
                place.setup.refresh();
                let what = format!("{states:?}, write {at}");
                let seen = place.seen();
                assert_eq!(seen.len(), 14.min(at + 1), "{what}");
                // Without one, a drive in the tree would show an entry that gives an error.
                let inside = format!("set {INSIDE_A_FOLDER} ");
                let inside = seen.iter().position(|write| write.starts_with(&inside));
                if let Some(inside) = inside.filter(|_| states[1] == 0) {
                    let drives = format!("set {} []", command_key(ON_A_DRIVE));
                    assert!(seen[..inside].contains(&drives), "{what}: {seen:?}");
                }
                place.setup.watch.clear();
                place.setup.refresh();
                assert_eq!(
                    place.setup.status().unwrap(),
                    FolderMenuStatus::on(None),
                    "{what}"
                );
                repairs += 1;
            }
        }
        assert_eq!(repairs, 19 * 15);
    }

    #[test]
    fn an_uninstall_takes_out_an_entry_of_this_program_or_one_that_is_gone() {
        let place = place();
        let others = place.others();
        let capitals = place.setup.program.to_str().unwrap().to_ascii_uppercase();
        for program in [place.setup.program.clone(), capitals.into(), place.gone()] {
            place.starts(&program);
            place.setup.take_out();
            assert!(place.ours().is_empty(), "{program:?}");
            assert_eq!(place.others(), others, "{program:?}");
        }
        for program in [place.another_copy(), away()] {
            place.starts(&program);
            place.setup.watch.clear();
            place.setup.take_out();
            assert!(place.seen().is_empty(), "{program:?}");
        }

        for tree in TREES {
            // One of them is another copy's, and only that one stays.
            place.starts(&place.setup.program);
            place.starts_from(tree, &place.another_copy());
            place.setup.watch.clear();
            place.setup.take_out();
            assert_eq!(place.seen(), removals_but(tree));

            // Only one is ours, and only that one goes.
            place.starts(&place.another_copy());
            place.starts_from(tree, &place.setup.program);
            place.setup.watch.clear();
            place.setup.take_out();
            assert_eq!(place.seen(), [format!("remove {tree}")]);

            // Half an entry goes with ours.
            place.starts(&place.setup.program);
            place.remove_key(&command_key(tree));
            place.setup.take_out();
            assert!(place.ours().is_empty(), "{tree}");

            // Nothing there says whose this is.
            place.put_text(tree, "Icon", "old");
            place.setup.watch.clear();
            place.setup.take_out();
            assert!(place.seen().is_empty(), "{tree}");

            // A command of another shape goes with one of ours, and stays beside another copy's.
            for (program, goes) in [
                (place.setup.program.clone(), TREES.len()),
                (place.another_copy(), 0),
            ] {
                place.starts(&program);
                let command = format!(r#""{}" "%V""#, program.display());
                place.put_text(&command_key(tree), "", &command);
                place.setup.watch.clear();
                place.setup.take_out();
                assert_eq!(place.seen().len(), goes, "{tree}, {program:?}");
            }
        }
    }

    /// In the order a removal takes them out.
    const REMOVALS: [&str; 3] = [INSIDE_A_FOLDER, ON_A_DRIVE, ON_A_FOLDER];

    /// The removal of every tree but `kept`, as [`Watch`] lists them.
    fn removals_but(kept: &str) -> Vec<String> {
        let others = REMOVALS.into_iter().filter(|tree| *tree != kept);
        others.map(|tree| format!("remove {tree}")).collect()
    }

    #[test]
    fn an_uninstall_leaves_an_entry_it_cant_read_and_judges_the_others_by_themselves() {
        for (at, tree) in TREES.into_iter().enumerate() {
            for kind in [ErrorKind::PermissionDenied, ErrorKind::Other] {
                let place = place();
                let take_out = || {
                    place.setup.watch.clear();
                    place.setup.watch.read.set(Some((at, kind)));
                    place.setup.take_out();
                    place.seen()
                };
                for program in [place.setup.program.clone(), place.gone()] {
                    place.starts(&program);
                    assert_eq!(take_out(), removals_but(tree), "{program:?}");
                    let ours = place.ours();
                    assert!(!ours.is_empty());
                    assert!(ours.iter().all(|value| value.0.starts_with(tree)));
                }
                place.starts(&place.another_copy());
                assert!(take_out().is_empty(), "{tree}");
                // The one that can't be read says nothing about these.
                place.starts(&place.setup.program);
                for other in TREES.into_iter().filter(|other| *other != tree) {
                    place.put_text(&command_key(other), "", "old");
                }
                assert!(take_out().is_empty(), "{tree}");
            }
        }
    }

    /// What a copy that can't be in an entry says of another copy's.
    fn opens_another(copy: &Path) -> FolderMenuStatus {
        let copy = copy.display();
        FolderMenuStatus::on(Some(format!(
            "It opens another copy of GitDesktop, at {copy}."
        )))
    }

    /// What it says of one that isn't whole.
    fn cant_restore() -> FolderMenuStatus {
        FolderMenuStatus::on(Some(
            "The menu entry has changed, and this copy of GitDesktop can't restore it.".into(),
        ))
    }

    #[test]
    fn a_program_that_no_entry_can_hold_is_refused() {
        use std::os::windows::ffi::OsStringExt;
        let percent =
            "GitDesktop's folder has a % in its name, which Windows can't use in a menu entry.";
        let other = "GitDesktop's folder has characters in its name that a menu entry can't hold.";
        assert_eq!((HAS_PERCENT, CANT_HOLD), (percent, other));
        for (name, says) in [
            ("100%".into(), percent),
            ("%TEMP%".into(), percent),
            ("a\"b".into(), other),
            ("a\nb".into(), other),
            ("a\u{85}b".into(), other),
            (OsString::from_wide(&[0xd800]), other),
        ] {
            let mut place = place();
            place.setup.program = Path::new(r"C:\Apps").join(&name).join("gitdesktop.exe");
            assert_eq!(
                place.setup.status().unwrap(),
                FolderMenuStatus::unavailable(says),
                "{name:?}"
            );
            assert_eq!(message(place.setup.turn_on()), says, "{name:?}");
            assert!(place.seen().is_empty(), "{name:?}");
            // Another copy's entry shows all the same, without the advice that this copy can't
            // follow, and can still be turned off.
            place.starts(&place.another_copy());
            assert_eq!(
                place.setup.status().unwrap(),
                opens_another(&place.another_copy())
            );
            for program in [place.gone(), away()] {
                place.starts(&program);
                let isnt_there = format!(
                    "It names a copy of GitDesktop that isn't there now, at {}.",
                    program.display()
                );
                assert_eq!(
                    place.setup.status().unwrap(),
                    FolderMenuStatus::on(Some(isnt_there))
                );
            }
            place.remove_key(ON_A_DRIVE);
            assert_eq!(place.setup.status().unwrap(), cant_restore());
            assert_eq!(
                place.setup.turn_off().unwrap(),
                FolderMenuStatus::unavailable(says)
            );
            assert!(place.ours().is_empty(), "{name:?}");
        }
    }

    #[test]
    fn only_a_command_of_our_own_shape_names_a_program() {
        let command = r#""C:\a b\gitdesktop.exe" --from-folder-menu "%V""#;
        assert_eq!(own_program(command), Some(r"C:\a b\gitdesktop.exe".into()));
        for other in [
            "",
            r#""C:\a\gitdesktop.exe" "%V""#,
            r#""C:\a\gitdesktop.exe" --from-folder-menu "%1""#,
            r#""C:\a\gitdesktop.exe" --from-folder-menu "%V" --more"#,
            r#""C:\a" "b.exe" --from-folder-menu "%V""#,
            r#""gitdesktop.exe" --from-folder-menu "%V""#,
            r#"C:\a\gitdesktop.exe --from-folder-menu "%V""#,
        ] {
            assert_eq!(own_program(other), None, "{other}");
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use super::platform::{
        data_in, own_program, read, Setup, CANT_HOLD, HAS_CODE, HOME_RUNS_NOTHING, NOT_KEPT,
        NO_IMAGE_FILE,
    };
    use super::*;
    use crate::agent::executable_by_us;
    use crate::github_links::unix_tests::{each_absence, may_write, message, Fate, Watch};
    use crate::source_scan::{first_failing, flips, open_text, prepended, spliced, Kind, Scan};
    use std::collections::BTreeMap;
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::{symlink, PermissionsExt};

    const ID: &str = "com.example.app";
    const ICON: &str = "com.example.app/folder-menu.png";
    const DOLPHIN: &str = "kio/servicemenus/com.example.app.folder-menu.desktop";
    const THUNAR: &str = "Thunar/sendto/com.example.app.folder-menu.desktop";
    const OURS: [&str; 3] = [ICON, DOLPHIN, THUNAR];
    const REFUSED: &str = "Your desktop refused the change.";
    const BROKEN: &str = "Your desktop couldn't make the change.";
    const NO_ANSWER: &str = "Your desktop couldn't answer.";

    /// Every write of a test build passes here first.
    pub(super) fn assert_may_write(data: &Path) {
        assert!(
            may_write(&std::env::temp_dir(), data),
            "a test must not write to the user's own folders"
        );
    }

    /// Asks the guard alone: no test makes a `Setup` for the real place.
    #[test]
    fn a_test_may_write_only_below_the_temp_folder() {
        assert_may_write(&std::env::temp_dir().join("x"));
        for wrong in ["/home/me/.local/share", "/", ""] {
            let asks = || assert_may_write(Path::new(wrong));
            assert!(std::panic::catch_unwind(asks).is_err(), "{wrong}");
        }
    }

    /// Without this the guard would protect only the writes that remember it.
    #[test]
    fn the_one_door_to_a_write_asks_the_guard_first() {
        let source = include_str!("folder_menu.rs");
        let door = Scan::of_fn("folder_menu.rs", source, "apply");
        let guard = "super::linux_tests::assert_may_write(&self.data);";
        let check = |scan: &Scan| {
            first_failing(&[(
                scan.stmts().first().is_some_and(|first| first.is(guard)),
                "asks first",
            )])
        };
        assert_eq!(check(&door), Ok(()));
        let late = prepended("apply", &open_text(&door), "let early = self.id.len();");
        flips(&check, &door, &late, "asked later", "asks first");

        let production = source.split("\n#[cfg(test)]\nmod tests {").next().unwrap();
        let production = Scan::file("folder_menu.rs", production);
        for (name, times) in [
            ("atomic_write", 1),
            ("set_permissions", 1),
            ("remove_file", 1),
            ("write_all", 0),
            ("rename", 0),
            ("copy", 0),
            ("create", 0),
            ("create_new", 0),
            ("create_dir", 0),
            ("create_dir_all", 0),
            ("hard_link", 0),
            ("symlink", 0),
            ("set_len", 0),
            ("remove_dir", 0),
            ("remove_dir_all", 0),
            ("Command::new", 0),
        ] {
            assert_eq!(door.reach(name).len(), times, "{name}");
            assert_eq!(production.reach(name).len(), times, "{name}");
        }
        // In these three spellings; under a name of its own (`use … as`) it would get past this.
        let writes_past_the_door = |scan: &Scan| scan.paths("write").len();
        assert_eq!(writes_past_the_door(&production), 0);
        for spelled in ["std::fs::write", "fs::write", "write"] {
            let mutant = format!("{}\nfn past() {{ {spelled}(a, b); }}\n", production.text());
            let mutant = Scan::file("folder_menu.rs", &mutant);
            assert_eq!(writes_past_the_door(&mutant), 1, "{spelled}");
        }
    }

    #[test]
    fn only_an_installed_build_works_in_the_real_place() {
        let users = || Some(PathBuf::from("/home/me/.local/share"));
        for unnamed in [None, Some(OsString::new())] {
            assert_eq!(data_in(unnamed.clone(), false, users()).unwrap(), users());
            assert_eq!(data_in(unnamed.clone(), true, users()).unwrap(), None);
            assert_eq!(
                message(data_in(unnamed, false, None).unwrap_err()),
                NO_ANSWER
            );
        }
        for development in [true, false] {
            assert_eq!(
                data_in(Some("/x/y".into()), development, users()).unwrap(),
                Some("/x/y/data".into())
            );
            assert_eq!(
                data_in(Some("y".into()), development, None).unwrap(),
                Some(std::env::current_dir().unwrap().join("y/data"))
            );
        }
        // The one fn that reads the machine, which no test may run.
        assert_eq!(DIR_ENV, "GD_FOLDER_MENU_DIR");
        let scan = Scan::of_fn("folder_menu.rs", include_str!("folder_menu.rs"), "here");
        let asks = scan.calls("data_in").expect_one();
        assert!(asks.args_are(&["named", "cfg!(debug_assertions)", "dirs::data_dir()"]));
        assert_eq!(scan.calls("std::env::var_os").len(), 1);
        let program = scan.calls("app_program").expect_one();
        assert!(program.args_are(&["image.as_ref()", "&std::env::current_exe()?"]));

        for (field, code, from, to) in [
            (
                "short_lived",
                "image.is_some_and(|image| image.file.is_none()).then_some(NO_IMAGE_FILE)",
                "is_none()",
                "is_some()",
            ),
            (
                "id",
                "app.config().identifier.clone()",
                "app.config().identifier",
                "DIR_ENV",
            ),
            (
                "can_start",
                "executable_by_us",
                "executable_by_us",
                "Path::exists",
            ),
        ] {
            let check = |scan: &Scan| {
                let made = scan.nodes().kind(Kind::Struct).named("Self").expect_one();
                let is_that = made.field(field).is_some_and(|value| value.is(code));
                first_failing(&[(is_that, "is made with it")])
            };
            assert_eq!(check(&scan), Ok(()), "{field}");
            let body = open_text(&scan);
            let field_at = body.find(&format!(" {field}: ")).unwrap();
            let at = field_at + body[field_at..].find(from).unwrap();
            let mutant = spliced(&body, at..at + from.len(), to);
            flips(&check, &scan, &mutant, field, "is made with it");
        }
    }

    /// An app in a folder with a hostile name, and a data folder with other apps' files.
    struct Place {
        folder: tempfile::TempDir,
        setup: Setup,
    }

    /// What stands at one place in the data folder: a file's bytes and mode, or where a link
    /// leads.
    #[derive(Debug, Clone, PartialEq)]
    enum There {
        File(Vec<u8>, u32),
        Folder,
        Link(PathBuf),
    }

    /// Nothing at all is in the user's folder yet.
    fn fresh_place() -> Place {
        let folder = tempfile::Builder::new()
            .prefix("gd-folder-menu-")
            .tempdir()
            .unwrap();
        let program = folder.path().join("a b & (D\u{e9}sk) 'x' $y");
        std::fs::create_dir(&program).unwrap();
        let program = program.join("gitdesktop");
        std::fs::write(&program, "app").unwrap();
        let setup = Setup {
            data: folder.path().join("my data"),
            id: ID.into(),
            program,
            short_lived: None,
            can_start: executable_by_us,
            watch: Watch::default(),
        };
        Place { folder, setup }
    }

    fn place() -> Place {
        let place = fresh_place();
        for other in [
            "com.example.app/settings.json",
            "kio/servicemenus/com.example.app.desktop",
            "kio/servicemenus/other.desktop",
            "Thunar/sendto/com.example.app.desktop",
            "Thunar/sendto/other.desktop",
        ] {
            place.put(other, "theirs");
        }
        place
    }

    impl Place {
        fn turned_on(self) -> Self {
            self.setup.turn_on().unwrap();
            self.setup.watch.seen();
            self
        }

        fn at(&self, name: &str) -> PathBuf {
            assert_may_write(&self.setup.data);
            self.setup.data.join(name)
        }

        fn put(&self, name: &str, text: impl AsRef<[u8]>) {
            let path = self.at(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn text(&self, name: &str) -> String {
            std::fs::read_to_string(self.at(name)).unwrap()
        }

        fn link(&self, name: &str, to: &Path) {
            let path = self.at(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            symlink(to, path).unwrap();
        }

        fn remove(&self, name: &str) {
            std::fs::remove_file(self.at(name)).unwrap();
        }

        /// Makes both entries start `program`.
        fn starts(&self, program: &Path) {
            self.setup
                .write(&self.setup.files(program).unwrap())
                .unwrap();
            self.setup.watch.seen();
        }

        fn take_the_mode_away(&self) {
            let plain = std::fs::Permissions::from_mode(0o644);
            std::fs::set_permissions(self.at(DOLPHIN), plain).unwrap();
        }

        fn status(&self) -> FolderMenuStatus {
            self.setup.status().unwrap()
        }

        fn dump(&self) -> BTreeMap<String, There> {
            fn walk(folder: &Path, data: &Path, into: &mut BTreeMap<String, There>) {
                for entry in std::fs::read_dir(folder).unwrap().map(Result::unwrap) {
                    let path = entry.path();
                    let meta = path.symlink_metadata().unwrap();
                    let there = if meta.is_symlink() {
                        There::Link(path.read_link().unwrap())
                    } else if meta.is_dir() {
                        walk(&path, data, into);
                        There::Folder
                    } else {
                        let mode = meta.permissions().mode() & 0o777;
                        There::File(std::fs::read(&path).unwrap(), mode)
                    };
                    let name = path.strip_prefix(data).unwrap().to_str().unwrap();
                    into.insert(name.to_owned(), there);
                }
            }
            let mut all = BTreeMap::new();
            if self.setup.data.exists() {
                walk(&self.setup.data, &self.setup.data, &mut all);
            }
            all
        }

        fn ours(&self) -> BTreeMap<String, There> {
            let mut all = self.dump();
            all.retain(|name, _| OURS.contains(&name.as_str()));
            all
        }

        /// Any leftover of a write is among them.
        fn others(&self) -> BTreeMap<String, There> {
            let mut all = self.dump();
            all.retain(|name, _| !OURS.contains(&name.as_str()));
            all
        }

        fn another_copy(&self) -> PathBuf {
            let copy = self.folder.path().join("copy");
            std::fs::write(&copy, "app").unwrap();
            copy
        }

        /// Something else is still in its folder, or its disk could be away.
        fn gone(&self) -> PathBuf {
            let old = self.folder.path().join("old");
            std::fs::create_dir_all(&old).unwrap();
            std::fs::write(old.join("other"), "").unwrap();
            old.join("gitdesktop")
        }
    }

    fn not_whole() -> FolderMenuStatus {
        FolderMenuStatus::on(Some(
            "The menu entry has changed. Turn this off and on again to restore it.".into(),
        ))
    }

    const PROGRAM: &str = "/opt/my apps/gitdesktop";

    const DOLPHINS: &str = r#"[Desktop Entry]
Type=Service
MimeType=inode/directory;
Actions=openInGitDesktop;
X-KDE-Priority=TopLevel
X-KDE-RequiredNumberOfUrls=1
TryExec=/opt/my apps/gitdesktop

[Desktop Action openInGitDesktop]
Name=Open in GitDesktop
Icon=/home/tester/.local/share/com.thebguy.gitdesktop/folder-menu.png
Exec="/opt/my apps/gitdesktop" --from-folder-menu %f
"#;

    const THUNARS: &str = r#"[Desktop Entry]
Type=Application
Name=Open in GitDesktop
Icon=/home/tester/.local/share/com.thebguy.gitdesktop/folder-menu.png
MimeType=inode/directory;
NoDisplay=true
Terminal=false
TryExec=/opt/my apps/gitdesktop
Exec="/opt/my apps/gitdesktop" --from-folder-menu %F
"#;

    #[test]
    fn the_three_files_hold_exactly_these_bytes() {
        let data = Path::new("/home/tester/.local/share");
        let setup = Setup {
            data: data.into(),
            id: "com.thebguy.gitdesktop".into(),
            program: PROGRAM.into(),
            short_lived: None,
            can_start: executable_by_us,
            watch: Watch::default(),
        };
        let icon = &include_bytes!("../icons/64x64.png")[..];
        let files = setup.files(Path::new(PROGRAM)).unwrap();
        let files = files.each_ref().map(|file| {
            let name = file.path.strip_prefix(data).unwrap().to_str().unwrap();
            (name, &file.bytes[..], file.executable)
        });
        assert_eq!(
            files,
            [
                ("com.thebguy.gitdesktop/folder-menu.png", icon, false),
                (
                    "kio/servicemenus/com.thebguy.gitdesktop.folder-menu.desktop",
                    DOLPHINS.as_bytes(),
                    true
                ),
                (
                    "Thunar/sendto/com.thebguy.gitdesktop.folder-menu.desktop",
                    THUNARS.as_bytes(),
                    false
                ),
            ]
        );
    }

    #[test]
    fn a_path_is_escaped_for_each_key_and_read_back() {
        let place = fresh_place();
        let app = |name: &str| format!("/opt/{name}/app");
        for (name, value, exec) in [
            ("plain", "plain", "plain"),
            ("my apps", "my apps", "my apps"),
            ("$HOME", "$HOME", r"\\$HOME"),
            ("`id`", "`id`", r"\\`id\\`"),
            (r#"a"b"#, r#"a"b"#, r#"a\\"b"#),
            (r"back\slash", r"back\\slash", r"back\\\\slash"),
            (r"two\\n\", r"two\\\\n\\", r"two\\\\\\\\n\\\\"),
            (
                "Gr\u{f6}\u{df}e \u{65e5}\u{672c}",
                "Gr\u{f6}\u{df}e \u{65e5}\u{672c}",
                "Gr\u{f6}\u{df}e \u{65e5}\u{672c}",
            ),
            (
                "all $`\"\\\u{e9} 'x' &;#",
                "all $`\"\\\\\u{e9} 'x' &;#",
                "all \\\\$\\\\`\\\\\"\\\\\\\\\u{e9} 'x' &;#",
            ),
        ] {
            let program = PathBuf::from(app(name));
            let [_, dolphin, thunar] = place.setup.files(&program).unwrap();
            for (file, code) in [(dolphin, "%f"), (thunar, "%F")] {
                let text = String::from_utf8(file.bytes.clone()).unwrap();
                let has = |line: String| text.lines().filter(|has| *has == line).count() == 1;
                assert!(has(format!("TryExec={}", app(value))), "{text}");
                let exec = format!("Exec=\"{}\" --from-folder-menu {code}", app(exec));
                assert!(has(exec), "{text}");
                assert_eq!(own_program(&file.bytes), Some(program.clone()), "{name}");
            }

            // The same from the disk, with the name in the data folder's path too.
            let mut place = fresh_place();
            place.setup.data = place.folder.path().join(name);
            place.setup.program = program;
            assert_eq!(place.setup.turn_on().unwrap(), FolderMenuStatus::on(None));
            assert_eq!(place.status(), FolderMenuStatus::on(None), "{name}");
            let folder = place.folder.path().display();
            let icon = format!("Icon={folder}/{value}/{ICON}\n");
            for file in [DOLPHIN, THUNAR] {
                assert!(place.text(file).contains(&icon), "{}", place.text(file));
            }
        }
        for other in [
            "",
            "TryExec=",
            "TryExec=app\n",
            " TryExec=/a\n",
            "Exec=/a\n",
        ] {
            assert_eq!(own_program(other.as_bytes()), None, "{other}");
        }
        assert_eq!(own_program(b"TryExec=/a\xff\n"), None);
    }

    /// A state that a press can find: its name, and what makes it.
    type Before = (&'static str, fn(&Place));

    const BEFORES: [Before; 9] = [
        ("nothing", |_| {}),
        ("ours", |place| place.starts(&place.setup.program)),
        ("another copy's", |place| {
            place.starts(&place.another_copy());
        }),
        ("one whose program is gone", |place| {
            place.starts(&place.gone());
        }),
        ("one entry alone", |place| place.put(THUNAR, "old")),
        ("the icon alone", |place| place.put(ICON, "old")),
        ("one that can't be started", |place| {
            place.starts(&place.setup.program);
            place.take_the_mode_away();
        }),
        ("links to somewhere else", |place| {
            for name in OURS {
                place.link(name, &place.another_copy());
            }
        }),
        ("links to nowhere", |place| {
            for name in OURS {
                place.link(name, &place.gone());
            }
        }),
    ];

    #[test]
    fn turning_on_writes_the_three_files_over_whatever_is_there() {
        for (before, prepare) in BEFORES {
            let place = place();
            let others = place.others();
            prepare(&place);
            place.setup.watch.seen();
            let on = FolderMenuStatus::on(None);
            assert_eq!(place.setup.turn_on().unwrap(), on, "{before}");
            assert_eq!(
                place.setup.watch.seen(),
                [
                    format!("save {ICON}"),
                    format!("save {DOLPHIN}"),
                    format!("make executable {DOLPHIN}"),
                    format!("save {THUNAR}"),
                ]
            );
            let ours = place.ours();
            for file in place.setup.files(&place.setup.program).unwrap() {
                let name = file.path.strip_prefix(&place.setup.data).unwrap();
                let there = &ours[name.to_str().unwrap()];
                let There::File(bytes, mode) = there else {
                    panic!("{before}: {there:?}");
                };
                assert_eq!(*bytes, file.bytes, "{before}");
                if file.executable {
                    assert_eq!(*mode, 0o755, "{before}: {mode:o}");
                }
            }
            assert_eq!(place.others(), others, "{before}");
            assert_eq!(place.status(), on, "{before}");
            let copy = std::fs::read(place.another_copy()).unwrap();
            assert_eq!(copy, b"app", "{before}");
        }

        let place = fresh_place().turned_on();
        assert_eq!(place.ours().len(), 3, "the folders weren't there");
    }

    /// The link's target would be written through by a plain write.
    #[test]
    fn a_link_is_replaced_or_removed_and_never_followed() {
        for turns_on in [true, false] {
            let place = place();
            let target = place.another_copy();
            for name in OURS {
                place.link(name, &target);
            }
            let mode = |path: &Path| path.metadata().unwrap().permissions().mode();
            let before = mode(&target);
            if turns_on {
                place.setup.turn_on().unwrap();
            } else {
                place.setup.turn_off().unwrap();
                assert!(place.ours().is_empty());
            }
            assert_eq!(std::fs::read(&target).unwrap(), b"app");
            assert_eq!(mode(&target), before);
        }

        // One that leads to a whole entry works for the file managers, so it does here.
        let place = place().turned_on();
        let kept = place.folder.path().join("kept");
        std::fs::rename(place.at(DOLPHIN), &kept).unwrap();
        place.link(DOLPHIN, &kept);
        assert_eq!(place.status(), FolderMenuStatus::on(None));
    }

    #[test]
    fn turning_off_leaves_nothing_of_ours_and_keeps_the_neighbours() {
        let off = FolderMenuStatus::off();
        for (before, prepare) in BEFORES {
            let place = place();
            let others = place.others();
            prepare(&place);
            assert_eq!(place.setup.turn_off().unwrap(), off, "{before}");
            assert!(place.ours().is_empty(), "{before}");
            assert_eq!(place.others(), others, "{before}");
            assert_eq!(place.status(), off, "{before}");
        }

        // The folders stay, also when nothing else is in them.
        let place = fresh_place().turned_on();
        place.setup.turn_off().unwrap();
        let left: Vec<String> = place.dump().into_keys().collect();
        assert_eq!(
            left,
            ["Thunar", "Thunar/sendto", ID, "kio", "kio/servicemenus"]
        );

        // Never on, so not even a folder is made.
        let place = fresh_place();
        assert_eq!(place.setup.turn_off().unwrap(), off);
        assert!(!place.setup.data.exists());
    }

    #[test]
    fn an_entry_with_any_line_missing_or_changed_is_not_whole() {
        let place = place().turned_on();
        let on = FolderMenuStatus::on(None);
        let mut changes = 0;
        for name in [DOLPHIN, THUNAR] {
            // Written in place, so the mode stays.
            let whole = place.text(name);
            let lines: Vec<&str> = whole.split_inclusive('\n').collect();
            for at in 0..lines.len() {
                let with = |line: &str| {
                    let mut lines = lines.clone();
                    lines[at] = line;
                    lines.concat()
                };
                let longer = format!("{}x\n", lines[at].trim_end());
                for (what, text) in [
                    ("missing", with("")),
                    ("changed", with(&longer)),
                    ("twice", with(&lines[at].repeat(2))),
                    (
                        "with a carriage return",
                        with(&lines[at].replace('\n', "\r\n")),
                    ),
                ] {
                    place.put(name, text);
                    assert_eq!(place.status(), not_whole(), "{name}: {} {what}", lines[at]);
                    changes += 1;
                }
            }
            for text in ["", "\u{feff}", &whole[..whole.len() - 1]] {
                place.put(name, text);
                assert_eq!(place.status(), not_whole(), "{name}: {text:?}");
            }
            place.put(name, b"\xff");
            assert_eq!(place.status(), not_whole(), "{name} isn't text");
            place.put(name, &whole);
            assert_eq!(place.status(), on, "{name} back");
        }
        assert_eq!(changes, 4 * (12 + 9));

        place.put(ICON, "another picture");
        assert_eq!(place.status(), not_whole());
        for name in OURS {
            place.starts(&place.setup.program);
            assert_eq!(place.status(), on);
            place.remove(name);
            assert_eq!(place.status(), not_whole(), "{name} missing");
        }
        place.starts(&place.setup.program);
        place.take_the_mode_away();
        assert_eq!(place.status(), not_whole(), "a click would do nothing");

        // Each is whole, but they start two programs.
        place.starts(&place.setup.program);
        let theirs = place.setup.files(&place.another_copy()).unwrap();
        place.put(THUNAR, &theirs[2].bytes);
        assert_eq!(place.status(), not_whole());

        // The icon shows nowhere by itself.
        let place = self::place();
        place.put(ICON, "old");
        assert_eq!(place.status(), FolderMenuStatus::off());
    }

    #[test]
    fn an_entry_that_starts_another_copy_says_which() {
        let place = place();
        let isnt_there = "It names a copy of GitDesktop that isn't there now";
        for (program, what) in [
            (place.another_copy(), "It opens another copy of GitDesktop"),
            (place.gone(), isnt_there),
            (place.folder.path().join("away").join("app"), isnt_there),
        ] {
            place.starts(&program);
            assert_eq!(
                place.status(),
                FolderMenuStatus::on(Some(format!(
                    "{what}, at {}. Turn this off and on again to use this one.",
                    program.display()
                )))
            );
        }
        let link = place.folder.path().join("link");
        symlink(&place.setup.program, &link).unwrap();
        place.starts(&link);
        assert_eq!(place.status(), FolderMenuStatus::on(None), "this one");
        place.starts(&place.folder.path().join("a\u{202e}b"));
        let warning = place.status().warning.unwrap();
        assert!(warning.contains("/ab. Turn"), "{warning:?}");
    }

    /// A folder in a file's place can't be read as one, whoever asks.
    #[test]
    fn a_failed_read_is_an_error_and_never_off() {
        for is_on in [true, false] {
            for name in OURS {
                let place = if is_on { place().turned_on() } else { place() };
                if is_on {
                    place.remove(name);
                }
                std::fs::create_dir_all(place.at(name)).unwrap();
                let answer = place.setup.status();
                assert_eq!(message(answer.unwrap_err()), NO_ANSWER, "{name}");

                // A press says so too, and leaves that folder alone.
                assert_eq!(message(place.setup.turn_on().unwrap_err()), BROKEN);
                let ours = place.ours();
                assert_eq!(ours.len(), 1, "{name}: {ours:?}");
                assert_eq!(ours[name], There::Folder);
                assert_eq!(message(place.setup.turn_off().unwrap_err()), BROKEN);
                assert_eq!(place.ours(), ours);
            }
        }
    }

    #[test]
    fn a_press_that_fails_anywhere_leaves_nothing_of_ours_behind() {
        for (before, prepare) in BEFORES {
            for at in 0..4 {
                for (fate, says) in [(Fate::Refused, REFUSED), (Fate::Broken, BROKEN)] {
                    let mut place = place();
                    let others = place.others();
                    prepare(&place);
                    let decide = move |now, _: &str| if now == at { fate } else { Fate::Done };
                    place.setup.watch.decide(decide);
                    let failed = place.setup.turn_on().unwrap_err();
                    assert_eq!(message(failed), says, "{before}, {at}");
                    assert!(place.ours().is_empty(), "{before}, {at}");
                    assert_eq!(place.others(), others, "{before}, {at}");
                }
            }
        }

        // The disk's own refusal.
        for name in ["", "kio/servicemenus", "Thunar/sendto"] {
            let place = place();
            let others = place.others();
            let folder = place.at(name);
            let mut held = folder.metadata().unwrap().permissions();
            held.set_readonly(true);
            // The one folder of ours that isn't there yet.
            if name.is_empty() {
                std::fs::remove_dir_all(place.at(ID)).unwrap();
            }
            let before = std::fs::metadata(&folder).unwrap().permissions();
            std::fs::set_permissions(&folder, held).unwrap();
            // Root writes into every folder, whatever its mode.
            let probe = folder.join("probe");
            if std::fs::write(&probe, "").is_ok() {
                std::fs::remove_file(probe).unwrap();
                std::fs::set_permissions(&folder, before).unwrap();
                continue;
            }
            let answer = place.setup.turn_on();
            std::fs::set_permissions(&folder, before).unwrap();
            assert_eq!(message(answer.unwrap_err()), REFUSED, "{name}");
            assert!(place.ours().is_empty(), "{name}");
            if !name.is_empty() {
                assert_eq!(place.others(), others, "{name}");
            }
        }
    }

    #[test]
    fn a_home_folder_that_starts_nothing_is_named_as_the_reason() {
        for (before, prepare) in BEFORES {
            let mut place = place();
            let others = place.others();
            prepare(&place);
            place.setup.watch.seen();
            place.setup.can_start = |_| false;
            assert_eq!(
                message(place.setup.turn_on().unwrap_err()),
                "Dolphin can't use this entry, because your home folder doesn't allow programs to run.",
                "{before}"
            );
            // Asked once all is written, and then all of it goes again.
            let seen = place.setup.watch.seen();
            assert_eq!(seen[3], format!("save {THUNAR}"), "{before}");
            assert_eq!(seen.len(), 4 + 3, "{seen:?}");
            assert!(place.ours().is_empty(), "{before}");
            assert_eq!(place.others(), others, "{before}");
        }
        // The disk's own failure keeps its own words.
        for wrong in 0..4 {
            let mut place = place();
            place.setup.can_start = |_| false;
            place.setup.watch.decide(move |at, _| {
                if at == wrong {
                    Fate::Broken
                } else {
                    Fate::Done
                }
            });
            let failed = message(place.setup.turn_on().unwrap_err());
            assert_eq!(failed, BROKEN, "write {wrong}");
            assert_ne!(failed, HOME_RUNS_NOTHING);
            assert!(place.ours().is_empty(), "write {wrong}");
        }
    }

    #[test]
    fn a_repair_in_a_home_folder_that_starts_nothing_is_done_by_one_start() {
        for missing in [None, Some(DOLPHIN), Some(THUNAR)] {
            let mut place = place();
            place.starts(&place.gone());
            if let Some(name) = missing {
                place.remove(name);
            }
            place.setup.watch.seen();
            place.setup.can_start = |_| false;
            place.setup.refresh();
            assert_eq!(place.setup.watch.seen().len(), 4, "without {missing:?}");
            for file in place.setup.files(&place.setup.program).unwrap() {
                let there = std::fs::read(&file.path).unwrap();
                assert!(there == file.bytes, "{:?}, without {missing:?}", file.path);
            }
            let barred = FolderMenuStatus::on(Some(HOME_RUNS_NOTHING.into()));
            assert_eq!(place.status(), barred, "without {missing:?}");
            place.setup.refresh();
            assert!(place.setup.watch.seen().is_empty(), "without {missing:?}");
        }
    }

    /// Runs `work` on a thread of its own, which is left behind when a read there never ends.
    fn in_time(work: impl FnOnce() + Send + 'static) {
        use std::sync::mpsc::{channel, RecvTimeoutError};
        let (done, wait) = channel();
        let thread = std::thread::spawn(move || {
            work();
            let _ = done.send(());
        });
        let limit = std::time::Duration::from_secs(20);
        if wait.recv_timeout(limit) == Err(RecvTimeoutError::Timeout) {
            panic!("it still waits");
        }
        if let Err(failed) = thread.join() {
            std::panic::resume_unwind(failed);
        }
    }

    fn make_pipe(path: &Path) {
        assert_may_write(path);
        let made = std::process::Command::new("mkfifo").arg(path).status();
        assert!(made.is_ok_and(|status| status.success()), "mkfifo");
    }

    /// Something odd in a file's place: its name, and what puts it there.
    type Odd = (&'static str, fn(&Place, &str));

    const ODDS: [Odd; 4] = [
        ("a pipe", |place, name| make_pipe(&place.at(name))),
        ("a link to a pipe", |place, name| {
            let pipe = place.folder.path().join("pipe");
            if !pipe.exists() {
                make_pipe(&pipe);
            }
            place.link(name, &pipe);
        }),
        ("a link to /dev/null", |place, name| {
            place.link(name, Path::new("/dev/null"));
        }),
        ("ours with more behind it", |place, name| {
            place.starts(&place.setup.program);
            let mut bytes = std::fs::read(place.at(name)).unwrap();
            bytes.resize((1 << 20) + 1, b' ');
            // Written in place, so the mode stays.
            place.put(name, bytes);
        }),
    ];

    #[test]
    fn a_file_longer_than_the_limit_reads_as_empty() {
        let place = fresh_place();
        for (size, reads) in [(0, 0), (1 << 20, 1 << 20), ((1 << 20) + 1, 0)] {
            place.put(ICON, vec![b'x'; size]);
            let bytes = read(&place.at(ICON)).unwrap().unwrap();
            assert_eq!(bytes.len(), reads, "of {size}");
        }
    }

    #[test]
    fn an_entry_longer_than_the_limit_names_no_program() {
        for (name, at, other) in [(DOLPHIN, 1, THUNAR), (THUNAR, 2, DOLPHIN)] {
            let place = place().turned_on();
            let shorter = place.gone();
            let named = shorter.with_file_name("gitdesktop2");
            std::fs::write(&named, "app").unwrap();
            assert!(is_gone(&shorter) && !is_gone(&named));

            // A comment ahead of it moves the limit to the end of the shorter path.
            let entry = place.setup.files(&named).unwrap()[at].bytes.clone();
            let entry = String::from_utf8(entry).unwrap();
            let shorter_ends = entry.find("gitdesktop2\n").unwrap() + "gitdesktop".len();
            let comment = "x".repeat((1 << 20) - shorter_ends - "#\n".len());
            let entry = format!("#{comment}\n{entry}");
            let cut_off = &entry.as_bytes()[..1 << 20];
            assert_eq!(own_program(entry.as_bytes()), Some(named), "{name}");
            assert_eq!(own_program(cut_off), Some(shorter), "{name}");

            place.put(name, &entry);
            for with_the_other in [true, false] {
                if !with_the_other {
                    place.remove(other);
                }
                let before = place.dump();
                place.setup.refresh();
                assert!(place.setup.watch.seen().is_empty(), "{name}");
                assert!(place.dump() == before, "{name}");
            }
            let read = read(&place.at(name)).unwrap().unwrap();
            assert_eq!(own_program(&read), None, "{name}");
        }
    }

    #[test]
    fn whatever_stands_in_a_files_place_reads_as_changed_and_never_holds_the_menus_up() {
        in_time(|| {
            for (what, put) in ODDS {
                for name in OURS {
                    let place = place().turned_on();
                    place.remove(name);
                    put(&place, name);
                    assert_eq!(place.status(), not_whole(), "{what}, {name}");
                    place.setup.refresh();
                    assert!(place.setup.watch.seen().is_empty(), "{what}, {name}");
                    let on = FolderMenuStatus::on(None);
                    assert_eq!(place.setup.turn_on().unwrap(), on, "{what}, {name}");

                    place.remove(name);
                    put(&place, name);
                    let off = FolderMenuStatus::off();
                    assert_eq!(place.setup.turn_off().unwrap(), off, "{what}, {name}");
                    assert!(place.ours().is_empty(), "{what}, {name}");
                }
            }
        });
    }

    #[test]
    fn a_file_where_a_folder_should_be_holds_nothing_of_ours() {
        let off = FolderMenuStatus::off();
        for name in ["Thunar", "Thunar/sendto", "kio", "kio/servicemenus", ID] {
            let place = fresh_place();
            place.put(name, "theirs");
            let before = place.dump();
            assert_eq!(place.status(), off, "{name}");
            assert_eq!(place.setup.turn_off().unwrap(), off, "{name}");
            assert_eq!(place.dump(), before, "{name}");

            let failed = message(place.setup.turn_on().unwrap_err());
            assert_eq!(failed, BROKEN, "{name}");
            assert!(place.ours().is_empty(), "{name}");
            assert_eq!(place.text(name), "theirs");
            assert_eq!(place.status(), off, "{name}");
        }
    }

    /// Another program gets in between the write and the read back.
    #[test]
    fn a_press_whose_files_dont_stay_fails_and_cleans_up() {
        type Meddle = fn(&Path);
        let meddles: [(Meddle, &str, usize); 2] = [
            (|icon| std::fs::remove_file(icon).unwrap(), NOT_KEPT, 0),
            (
                |icon| {
                    std::fs::remove_file(icon).unwrap();
                    std::fs::create_dir(icon).unwrap();
                },
                NO_ANSWER,
                1,
            ),
        ];
        assert_eq!(
            NOT_KEPT,
            "The files for the menus changed again right away."
        );
        for (meddle, says, left) in meddles {
            let mut place = place();
            let others = place.others();
            let icon = place.at(ICON);
            place.setup.watch.decide(move |at, _| {
                if at == 3 {
                    meddle(&icon);
                }
                Fate::Done
            });
            assert_eq!(message(place.setup.turn_on().unwrap_err()), says);
            assert_eq!(place.ours().len(), left);
            assert_eq!(place.others(), others);
        }
    }

    #[test]
    fn a_press_to_turn_off_tries_all_three_and_says_what_failed_first() {
        for (wrong, stays) in OURS.iter().enumerate() {
            let mut place = place().turned_on();
            place.setup.watch.decide(move |at, _| match at {
                at if at == wrong => Fate::Refused,
                // Said first, the other failure would hide the one before it.
                2 if wrong < 2 => Fate::Broken,
                _ => Fate::Done,
            });
            assert_eq!(message(place.setup.turn_off().unwrap_err()), REFUSED);
            assert_eq!(place.setup.watch.seen().len(), 3);
            let ours = place.ours();
            assert!(ours.contains_key(*stays));
            assert_eq!(ours.len(), if wrong < 2 { 2 } else { 1 });
        }
    }

    #[test]
    fn a_start_repairs_only_an_entry_whose_program_is_gone() {
        let mut place = place().turned_on();
        let whole = place.dump();
        let [gone, copy] = [place.gone(), place.another_copy()];
        let refreshed = |place: &Place| {
            place.setup.watch.seen();
            place.setup.refresh();
            place.setup.watch.seen().len()
        };
        place.starts(&gone);
        place.take_the_mode_away();
        place.remove(ICON);
        assert_eq!(refreshed(&place), 4);
        assert_eq!(place.dump(), whole, "all of it anew");

        // Either one alone is enough.
        for name in [DOLPHIN, THUNAR] {
            place.starts(&gone);
            place.remove(name);
            assert_eq!(refreshed(&place), 4, "without {name}");
            assert_eq!(place.dump(), whole, "without {name}");
            place.starts(&gone);
            place.put(name, "old");
            assert_eq!(refreshed(&place), 4, "{name} names nothing");
            assert_eq!(place.dump(), whole, "{name} names nothing");
        }

        for kept in [place.setup.program.clone(), copy.clone()] {
            place.starts(&kept);
            assert_eq!(refreshed(&place), 0, "{kept:?}");
        }
        // One whose repair was cut off right before the mode.
        place.starts(&place.setup.program);
        place.take_the_mode_away();
        assert_eq!(refreshed(&place), 1);
        assert_eq!(place.dump(), whole);
        // What the user made of the others stays.
        place.take_the_mode_away();
        place.put(THUNAR, "mine");
        place.remove(ICON);
        assert_eq!(refreshed(&place), 1);
        assert_eq!(place.text(THUNAR), "mine");
        assert_eq!(place.ours().len(), 2);
        // Not whole, but nothing says that its program is gone.
        place.remove(THUNAR);
        assert_eq!(refreshed(&place), 0);
        for name in [ICON, DOLPHIN] {
            place.put(name, "old");
        }
        assert_eq!(refreshed(&place), 0);

        // One of the two may be another copy's, or can't be read.
        for (name, at) in [(DOLPHIN, 1), (THUNAR, 2)] {
            place.starts(&gone);
            place.put(name, &place.setup.files(&copy).unwrap()[at].bytes);
            assert_eq!(refreshed(&place), 0, "{name}");
            place.remove(name);
            std::fs::create_dir(place.at(name)).unwrap();
            assert_eq!(refreshed(&place), 0, "{name}");
            std::fs::remove_dir(place.at(name)).unwrap();
        }

        // This copy has nothing to put in their place.
        place.starts(&gone);
        place.setup.short_lived = Some(NO_IMAGE_FILE);
        assert_eq!(refreshed(&place), 0);
        place.setup.short_lived = None;
        place.setup.program = "/opt/100%/gitdesktop".into();
        assert_eq!(refreshed(&place), 0);

        let place = self::place();
        assert_eq!(refreshed(&place), 0, "never added by itself");
        place.put(ICON, "old");
        assert_eq!(refreshed(&place), 0, "nor for the icon alone");
    }

    #[test]
    fn a_start_takes_over_only_from_a_program_whose_disk_is_there() {
        let place = place();
        each_absence(|how, program, gone| {
            place.starts(program);
            let before = place.dump();
            place.setup.refresh();
            if gone {
                assert_eq!(place.status(), FolderMenuStatus::on(None), "{how}");
            } else {
                assert!(place.setup.watch.seen().is_empty(), "{how}");
                assert_eq!(place.dump(), before, "{how}");
            }
        });
    }

    #[test]
    fn a_repair_that_fails_leaves_the_entry_for_the_next_start() {
        for wrong in 0..4 {
            let mut place = place();
            place.starts(&place.gone());
            place.setup.watch.decide(move |at, _| {
                if at == wrong {
                    Fate::Refused
                } else {
                    Fate::Done
                }
            });
            place.setup.refresh();
            // A failure at the icon stops all of it. One at Dolphin's entry leaves out its mode, and
            // Thunar's has its turn all the same.
            let tried = [1, 3, 4, 4][wrong];
            assert_eq!(place.setup.watch.seen().len(), tried, "write {wrong}");
            assert_eq!(place.ours().len(), 3, "write {wrong}");
            place.setup.watch.decide(|_, _| Fate::Done);
            place.setup.refresh();
            assert_eq!(place.status(), FolderMenuStatus::on(None), "write {wrong}");
        }
    }

    #[test]
    fn a_refusal_at_one_old_entry_doesnt_keep_the_other_from_being_repaired() {
        for (refused, other) in [(DOLPHIN, THUNAR), (THUNAR, DOLPHIN)] {
            let mut place = place();
            place.starts(&place.gone());
            place.take_the_mode_away();
            let save = format!("save {refused}");
            let is_it = save.clone();
            place.setup.watch.decide(move |_, text| {
                if text == is_it {
                    Fate::Refused
                } else {
                    Fate::Done
                }
            });
            for start in 0..2 {
                place.setup.refresh();
                assert!(place.setup.watch.seen().contains(&save), "{save}, {start}");
                let names = |name| own_program(place.text(name).as_bytes());
                assert_eq!(names(refused), Some(place.gone()), "{save}, {start}");
                assert_eq!(names(other), Some(place.setup.program.clone()), "{save}");
                let can_start = executable_by_us(&place.at(DOLPHIN));
                assert_eq!(can_start, other == DOLPHIN, "{save}, {start}");
            }
            place.setup.watch.decide(|_, _| Fate::Done);
            place.setup.refresh();
            assert_eq!(place.status(), FolderMenuStatus::on(None), "{save}");
        }
    }

    /// Each entry is missing, this program's or an old one's, the icon there or not, and every
    /// write fails once, alone or with all that follow, as when the start is cut off there.
    #[test]
    fn a_repair_cut_off_anywhere_is_finished_by_the_next_start() {
        let mut repairs = 0;
        for all in 0..18 {
            let (states, has_icon) = ([all % 3, all / 3 % 3], all >= 9);
            if !states.contains(&2) {
                continue;
            }
            for (wrong, is_cut_off) in (0..=4).flat_map(|at| [(at, false), (at, true)]) {
                let mut place = place();
                let ours = place.setup.files(&place.setup.program).unwrap();
                let old = place.setup.files(&place.gone()).unwrap();
                for (at, state) in [1, 2].into_iter().zip(states) {
                    match state {
                        0 => {}
                        1 => place.setup.write(&ours[at..=at]).unwrap(),
                        _ => place.setup.write(&old[at..=at]).unwrap(),
                    }
                }
                if has_icon {
                    place.setup.write(&ours[..1]).unwrap();
                }
                place.setup.watch.decide(move |at, _| {
                    if at == wrong || is_cut_off && at > wrong {
                        Fate::Refused
                    } else {
                        Fate::Done
                    }
                });
                place.setup.refresh();
                let what = format!("{states:?}, icon {has_icon}, write {wrong}, {is_cut_off}");
                let tried = place.setup.watch.seen().len();
                assert!((4.min(wrong + 1)..=4).contains(&tried), "{what}: {tried}");
                place.setup.watch.decide(|_, _| Fate::Done);
                place.setup.refresh();
                assert_eq!(place.status(), FolderMenuStatus::on(None), "{what}");
                repairs += 1;
            }
        }
        assert_eq!(repairs, 5 * 2 * 5 * 2);
    }

    /// Turning it off and on again would only lose Thunar's entry, which works there.
    #[test]
    fn an_entry_in_a_home_folder_that_starts_nothing_by_now_says_so_and_stays() {
        let mut place = place().turned_on();
        let barred = FolderMenuStatus::on(Some(
            "Dolphin can't use this entry, because your home folder doesn't allow programs to run."
                .into(),
        ));
        type Edit = fn(&Place);
        let states: [(&str, Edit); 6] = [
            ("as written", |_| {}),
            ("no icon", |place| place.remove(ICON)),
            ("no Thunar", |place| place.remove(THUNAR)),
            ("other bytes for Thunar", |place| place.put(THUNAR, "old")),
            ("other bytes for Dolphin", |place| {
                place.put(DOLPHIN, place.text(DOLPHIN) + "X-Mine=1\n")
            }),
            ("Dolphin's names nothing", |place| place.put(DOLPHIN, "old")),
        ];
        for program in [place.setup.program.clone(), place.another_copy()] {
            for (state, change) in states {
                place.starts(&program);
                change(&place);
                place.setup.can_start = |_| false;
                assert_eq!(place.status(), barred, "{state}, {program:?}");
                // It keeps the mode, so no start tries in vain.
                place.setup.watch.seen();
                place.setup.refresh();
                assert!(place.setup.watch.seen().is_empty(), "{state}");
                place.setup.can_start = executable_by_us;
                assert_ne!(place.status(), barred, "{state}, {program:?}");
                if state != "as written" {
                    assert_eq!(place.status(), not_whole(), "{state}, {program:?}");
                }
            }
        }

        // Without the mode, nothing tells what the home folder allows.
        place.setup.can_start = |_| false;
        place.starts(&place.setup.program);
        place.take_the_mode_away();
        assert_eq!(place.status(), not_whole(), "no mode");
        place.remove(DOLPHIN);
        assert_eq!(place.status(), not_whole(), "no file");
    }

    #[test]
    fn a_start_leaves_the_mode_alone_in_an_entry_that_isnt_as_we_write_it() {
        let mut place = place().turned_on();
        let untouched = |place: &Place, what: &str| {
            place.take_the_mode_away();
            let before = place.dump();
            place.setup.watch.seen();
            place.setup.refresh();
            assert!(place.setup.watch.seen().is_empty(), "{what}");
            assert_eq!(place.dump(), before, "{what}");
        };
        let ours = place.text(DOLPHIN);
        let lines: Vec<&str> = ours.lines().collect();
        // Another program in `TryExec` is a repair's business.
        let others = (0..lines.len()).filter(|at| !lines[*at].starts_with("TryExec="));
        for at in others {
            let mut edited = lines.clone();
            let changed = format!("{}x", lines[at]);
            edited[at] = &changed;
            place.put(DOLPHIN, edited.join("\n") + "\n");
            untouched(&place, &changed);
        }
        place.put(DOLPHIN, format!("{ours}X-Mine=1\n"));
        untouched(&place, "one line more");

        // This copy writes no entry, so none is as it writes it.
        place.put(DOLPHIN, &ours);
        place.setup.short_lived = Some(NO_IMAGE_FILE);
        untouched(&place, "short-lived");
        place.setup.short_lived = None;
        place.remove(THUNAR);
        place.setup.program = "/opt/100%/gitdesktop".into();
        place.put(DOLPHIN, DOLPHINS.replace("my apps", "100%"));
        untouched(&place, "a program that no entry can hold");
    }

    #[test]
    fn a_start_never_sets_a_mode_through_a_link() {
        let place = place().turned_on();
        let kept = place.folder.path().join("kept");
        std::fs::copy(place.at(DOLPHIN), &kept).unwrap();
        let plain = || std::fs::Permissions::from_mode(0o644);
        std::fs::set_permissions(&kept, plain()).unwrap();
        place.remove(DOLPHIN);
        place.link(DOLPHIN, &kept);
        place.setup.refresh();
        assert!(place.setup.watch.seen().is_empty());
        let mode = kept.metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o644);
    }

    #[test]
    fn a_copy_that_no_entry_can_start_is_refused() {
        let other = "GitDesktop's folder has characters in its name that a menu entry can't hold.";
        let code = "GitDesktop's folder has a % or = in its name, which a menu entry can't use.";
        let image = "Start GitDesktop from its AppImage file, then turn this on.";
        assert_eq!((CANT_HOLD, HAS_CODE, NO_IMAGE_FILE), (other, code, image));
        let refused = |place: &Place, says: &str| {
            let unavailable = FolderMenuStatus::unavailable(says);
            assert_eq!(place.status(), unavailable);
            assert_eq!(message(place.setup.turn_on().unwrap_err()), says);
            assert!(place.setup.watch.seen().is_empty(), "{says}");
        };
        for (name, says) in [
            ("100%".into(), code),
            ("%f".into(), code),
            ("a=b".into(), code),
            ("a\nb".into(), other),
            ("a\tb".into(), other),
            ("a\u{85}b".into(), other),
            (OsString::from_vec(vec![b'a', 0xff]), other),
        ] {
            let mut place = place();
            place.setup.program = Path::new("/opt").join(&name).join("gitdesktop");
            refused(&place, says);
            // Another copy's entry shows all the same, without the advice that this copy can't
            // follow, and can still be turned off.
            let copy = place.another_copy();
            place.starts(&copy);
            let opens_another = format!(
                "It opens another copy of GitDesktop, at {}.",
                copy.display()
            );
            assert_eq!(place.status(), FolderMenuStatus::on(Some(opens_another)));
            place.starts(&place.gone());
            let isnt_there = format!(
                "It names a copy of GitDesktop that isn't there now, at {}.",
                place.gone().display()
            );
            assert_eq!(place.status(), FolderMenuStatus::on(Some(isnt_there)));
            place.remove(THUNAR);
            assert_eq!(
                place.status().warning.as_deref(),
                Some("The menu entry has changed, and this copy of GitDesktop can't restore it.")
            );
            assert_eq!(place.status().state, FolderMenuState::On);
            assert_eq!(
                place.setup.turn_off().unwrap(),
                FolderMenuStatus::unavailable(says)
            );
            assert!(place.ours().is_empty(), "{name:?}");

            // The icon's path stands in the entries too, where these two are plain text.
            let mut place = self::place();
            place.setup.data = place.folder.path().join(&name);
            if says == code {
                assert_eq!(place.setup.turn_on().unwrap(), FolderMenuStatus::on(None));
                assert_eq!(place.status(), FolderMenuStatus::on(None));
            } else {
                refused(&place, says);
            }
        }

        for end in [" ", "\u{a0}"] {
            let mut place = place();
            place.setup.program = format!("/opt/my apps/gitdesktop{end}").into();
            refused(&place, other);
            place.setup.program = format!("/opt/my apps{end}/gitdesktop").into();
            assert_eq!(place.setup.turn_on().unwrap(), FolderMenuStatus::on(None));
        }

        let mut place = place();
        place.setup.short_lived = Some(NO_IMAGE_FILE);
        refused(&place, image);
    }
}
