use super::*;
use crate::live::places::test_support::Folder as Links;

fn text(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

#[tokio::test]
async fn only_what_was_listed_is_deleted() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("s");
    let at = |name: &str| folder.join(name);
    std::fs::create_dir_all(at("d/deep")).unwrap();
    for name in [".git", "a.txt", "d/b.txt", "d/deep/c.txt"] {
        std::fs::write(at(name), "x").unwrap();
    }
    let path = folder.to_string_lossy().into_owned();
    // A new one.
    let contents = Contents::of(&path).await.unwrap();
    std::fs::write(at("d/new.txt"), "new").unwrap();
    assert!(contents.delete().await.is_err());
    assert_eq!(text(&at("d/new.txt")), "new");
    // One that changed: nothing after it goes, and the link would be last.
    std::fs::write(at("a.txt"), "x").unwrap();
    std::fs::write(at(".git"), "x").unwrap();
    let contents = Contents::of(&path).await.unwrap();
    std::fs::write(at("a.txt"), "longer").unwrap();
    assert!(contents.delete().await.is_err());
    assert_eq!(text(&at("a.txt")), "longer");
    assert!(at(".git").exists());

    let contents = Contents::of(&path).await.unwrap();
    contents.delete().await.unwrap();
    assert!(!folder.exists());
    // Nothing there is fine too.
    let contents = Contents::of(&path).await.unwrap();
    contents.delete().await.unwrap();
}

#[tokio::test]
async fn a_link_goes_and_what_it_leads_to_stays() {
    let links = Links::new();
    links.link("app/away", "other");
    let app = links.app();
    let mut options = std::fs::metadata(Path::new(&app).join("note.txt"))
        .unwrap()
        .permissions();
    options.set_readonly(true);
    std::fs::set_permissions(Path::new(&app).join("note.txt"), options).unwrap();
    let contents = Contents::of(&app).await.unwrap();
    contents.delete().await.unwrap();
    assert!(!Path::new(&app).exists());
    assert_eq!(text(&links.0.path().join("other/o.txt")), "x");
}

#[test]
fn nothing_is_put_behind_a_link() {
    let links = Links::new();
    links.link("app/away", "other");
    let app = PathBuf::from(links.app());
    assert_eq!(way_to(&app, "away/new.txt").unwrap(), None);
    assert_eq!(way_to(&app, "away").unwrap(), None);
    assert_eq!(way_to(&app, "note.txt/x").unwrap(), None);
    let to = way_to(&app, "new/deep/x.txt").unwrap().unwrap();
    assert!(to.parent().unwrap().is_dir() && !to.exists());
}

#[test]
fn a_file_is_never_put_over_another() {
    let root = tempfile::tempdir().unwrap();
    let [from, folder] = ["from", "folder"].map(|name| root.path().join(name));
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(&from, "committed").unwrap();
    std::fs::write(folder.join("a"), "mine").unwrap();
    put_in(&from, &folder, "a").unwrap();
    assert_eq!(text(&folder.join("a")), "mine");
    put_in(&from, &folder, "b").unwrap();
    assert_eq!(text(&folder.join("b")), "committed");
}

#[test]
fn what_is_in_the_way_of_a_folder() {
    let links = Links::new();
    let at = |name: &str| links.0.path().join(name).to_string_lossy().into_owned();
    assert!(holds_something(&at("app")).unwrap());
    assert!(!holds_something(&at("app/shared")).unwrap());
    assert!(!holds_something(&at("nothing")).unwrap());
    assert!(holds_something(&at("other/o.txt")).is_err());
    links.link("to-nothing", "gone");
    assert!(holds_something(&at("to-nothing")).is_err());
}

/// Whether this user can read a folder nobody may, as root can. Then there is nothing to test.
#[cfg(unix)]
pub(in crate::live) fn reads_all(shut: &Path) -> bool {
    let reads = std::fs::read_dir(shut).is_ok();
    if reads {
        println!("skipped: this user may read every folder");
    }
    reads
}

#[cfg(unix)]
#[tokio::test]
async fn a_folder_nobody_may_read_may_hold_files() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("s");
    let shut = folder.join("shut");
    std::fs::create_dir_all(&shut).unwrap();
    let may = |folder: &Path, mode| {
        std::fs::set_permissions(folder, PermissionsExt::from_mode(mode)).unwrap()
    };
    may(&shut, 0o000);
    if reads_all(&shut) {
        return;
    }
    let path = |folder: &Path| folder.to_string_lossy().into_owned();
    assert!(has_files(&path(&shut)));
    let why = holds_something(&path(&shut)).unwrap_err().to_string();
    assert!(
        why.ends_with("Give yourself access to it, then try again."),
        "{why}"
    );
    let listed = Contents::of(&path(&folder)).await.map(|_| ()).unwrap_err();
    let words = "GitDesktop isn't allowed to delete what is in shut. Give yourself access to it, then try again.";
    assert_eq!(listed.to_string(), words);
    may(&shut, 0o755);
    assert!(!has_files(&path(&shut)));

    // It can be read, and nothing can be taken out of it.
    std::fs::write(shut.join("a.txt"), "x").unwrap();
    may(&shut, 0o555);
    let contents = Contents::of(&path(&folder)).await.unwrap();
    contents.delete().await.unwrap();
    assert!(!folder.exists());

    // The same of the folder it is in, which isn't the session's to open.
    std::fs::create_dir(&folder).unwrap();
    may(root.path(), 0o555);
    let contents = Contents::of(&path(&folder)).await.unwrap();
    let refused = contents.delete().await.unwrap_err().to_string();
    let says = format!("{} couldn't be deleted: Permission denied", path(&folder));
    assert!(refused.starts_with(&says), "{refused}");
    assert!(!refused.contains("program"), "{refused}");
    let above = std::fs::metadata(root.path()).unwrap().permissions();
    assert_eq!(above.mode() & 0o777, 0o555);
    may(root.path(), 0o755);
}

/// Nothing ever writes into it, so whoever reads it waits for good.
#[cfg(unix)]
#[test]
fn a_pipe_in_the_place_of_the_link_is_not_read() {
    let root = tempfile::tempdir().unwrap();
    let pipe = root.path().join(".git");
    let made = std::process::Command::new("mkfifo").arg(&pipe).status();
    assert!(made.unwrap().success());
    let folder = root.path().to_path_buf();
    let (tell, told) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tell.send(matches!(link_in(&folder), Ok(Link::Missing)));
        let _ = tell.send(resolve_git_admin_dir(&folder).is_none());
    });
    for _ in 0..2 {
        let guard = std::time::Duration::from_secs(20);
        assert_eq!(told.recv_timeout(guard), Ok(true));
    }
}
