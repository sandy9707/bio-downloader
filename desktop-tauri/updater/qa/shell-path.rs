#[path = "../../src-tauri/src/shell_path.rs"]
mod shell_path;

#[test]
fn file_directory_missing_and_relative_paths() {
    let root = std::env::temp_dir().join(format!("lite-shell-path-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    // Shell metacharacters are literal filenames; the helper never executes a shell.
    let file = root.join("sample ; $(echo injected) ' 数据.fastq.gz");
    std::fs::write(&file, b"fixture").unwrap();
    assert_eq!(shell_path::folder_for_location(&root).unwrap(), root);
    assert_eq!(shell_path::folder_for_location(&file).unwrap(), root);
    assert!(shell_path::folder_for_location(&root.join("missing")).unwrap_err().contains("不存在"));
    assert!(shell_path::folder_for_location(std::path::Path::new("relative/file")).unwrap_err().contains("绝对路径"));
    assert!(shell_path::folder_for_location(std::path::Path::new("")).is_err());
    assert_eq!(std::fs::read(&file).unwrap(), b"fixture");
    // Only remove the exact files created above, never a recursive computed path.
    assert_eq!(file.parent(), Some(root.as_path()));
    std::fs::remove_file(&file).unwrap();
    assert_eq!(root.parent(), Some(std::env::temp_dir().as_path()));
    std::fs::remove_dir(&root).unwrap();
}

#[cfg(unix)]
#[test]
fn non_file_objects_and_dangling_symlinks_are_rejected() {
    use std::os::unix::{net::UnixListener, fs::symlink};
    let root = std::env::temp_dir().join(format!("lite-shell-special-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let socket = root.join("socket");
    let listener = UnixListener::bind(&socket).unwrap();
    assert!(shell_path::folder_for_location(&socket).is_err());
    let link = root.join("dangling");
    symlink(root.join("absent"), &link).unwrap();
    assert!(shell_path::folder_for_location(&link).is_err());
    drop(listener);
    assert_eq!(socket.parent(), Some(root.as_path()));
    assert_eq!(link.parent(), Some(root.as_path()));
    std::fs::remove_file(socket).unwrap();
    std::fs::remove_file(link).unwrap();
    assert_eq!(root.parent(), Some(std::env::temp_dir().as_path()));
    std::fs::remove_dir(root).unwrap();
}
