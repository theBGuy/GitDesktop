//! Junction creation for Windows tests (a junction needs no privilege, unlike a symlink).

use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

use windows_sys::Win32::Storage::FileSystem::GetLongPathNameW;

use crate::git::junctions::test_support::make_link;

/// Makes `link`, where nothing stands yet, a junction to the folder `target`. In process, since a
/// program started for each one takes about a second.
pub(crate) fn make_junction(link: &Path, target: &Path) {
    let target = long_path(&std::path::absolute(target).unwrap());
    make_link(link, target.to_str().unwrap())
        .unwrap_or_else(|e| panic!("{} -> {}: {e}", link.display(), target.display()));
}

/// `path` without 8.3 names, which the temp folder can have: what a junction says of its target is
/// compared with the long form. Links in it stay. Panics when nothing is there.
fn long_path(path: &Path) -> PathBuf {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut long = vec![0; 1024];
    // SAFETY: `wide` ends in a zero, and `long` is given with its own length.
    let length = unsafe { GetLongPathNameW(wide.as_ptr(), long.as_mut_ptr(), long.len() as u32) };
    let error = std::io::Error::last_os_error();
    let length = length as usize;
    assert!((1..long.len()).contains(&length), "{path:?}: {error}");
    std::ffi::OsString::from_wide(&long[..length]).into()
}

#[cfg(test)]
mod tests {
    use super::{long_path, make_junction};

    /// To Windows and to std it is the junction that `mklink /J` makes.
    #[test]
    fn make_junction_makes_what_mklink_makes() {
        let root = tempfile::tempdir().unwrap();
        let root = long_path(root.path());
        let target = root.join("the target");
        std::fs::create_dir(&target).unwrap();
        let (ours, theirs) = (root.join("ours"), root.join("theirs"));
        make_junction(&ours, &target);
        // By their bare names: cmd expands a `%VAR%` in the path of the temp folder.
        let made = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J", "theirs", "the target"])
            .current_dir(&root)
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
        let read = |link| std::fs::read_link(link).unwrap();
        assert_eq!(read(&ours), read(&theirs));
        let data = crate::git::junctions::test_support::link_data;
        assert_eq!(data(&ours), data(&theirs));
        assert_eq!(ours.canonicalize().unwrap(), target.canonicalize().unwrap());
    }

    /// Paths holding cmd's metacharacters, a defined `%VAR%`, straight and curly quotes and
    /// wildcard brackets stay literal: each junction resolves to its own target.
    #[test]
    fn make_junction_takes_paths_with_shell_metacharacters() {
        let root = tempfile::tempdir().unwrap();
        for (name, content) in [
            ("a&b", "amp"),
            ("p%PATH%q", "percent"),
            ("it's", "quote"),
            ("it\u{2019}s", "curly"),
            ("b[1]", "brackets"),
        ] {
            let target = root.path().join(format!("{name}-target"));
            std::fs::create_dir(&target).unwrap();
            std::fs::write(target.join("inside.txt"), content).unwrap();
            let link = root.path().join(format!("{name}-link"));
            make_junction(&link, &target);
            assert!(
                std::fs::symlink_metadata(&link)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "{name}"
            );
            assert_eq!(
                std::fs::read_to_string(link.join("inside.txt")).unwrap(),
                content,
                "{name}"
            );
        }
    }
}
