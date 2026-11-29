use std::path::{Path, PathBuf};

/// Resolve a local location to a folder, never to the file's default application.
/// Files intentionally open their parent folder on every platform.
pub fn folder_for_location(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("请提供文件或目录的绝对路径".into());
    }
    let metadata = std::fs::metadata(path).map_err(|_| "文件或目录不存在，或无法访问".to_owned())?;
    if metadata.is_dir() {
        return Ok(path.to_path_buf());
    }
    if metadata.is_file() {
        let parent = path.parent().filter(|p| p.is_dir())
            .ok_or_else(|| "文件所在目录不存在，或无法访问".to_owned())?;
        return Ok(parent.to_path_buf());
    }
    Err("只支持普通文件或目录".into())
}
