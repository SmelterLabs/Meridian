use std::path::PathBuf;

/// Claude Code's project-dir encoding: lowercase the drive letter, then replace
/// every non-alphanumeric char with '-'. Verified: C:\Projects\Meridian -> c--Projects-Meridian.
pub fn encode_project_dir(cwd: &str) -> String {
    let mut chars: Vec<char> = cwd.chars().collect();
    if chars.len() >= 2 && chars[0].is_ascii_alphabetic() && chars[1] == ':' {
        chars[0] = chars[0].to_ascii_lowercase();
    }
    chars
        .into_iter()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// `%USERPROFILE%\.claude\projects\<encoded-cwd>` — where Claude Code stores sessions.
pub fn sessions_dir(cwd: &str) -> Option<PathBuf> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(
        PathBuf::from(home)
            .join(".claude")
            .join("projects")
            .join(encode_project_dir(cwd)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_project_dir_like_claude_code() {
        assert_eq!(
            encode_project_dir("C:\\Projects\\Meridian"),
            "c--Projects-Meridian"
        );
        assert_eq!(
            encode_project_dir("C:/Projects/Meridian"),
            "c--Projects-Meridian"
        );
        assert_eq!(
            encode_project_dir("C:\\Users\\dev\\CloudDrive\\AI\\ClaudeCode\\Home Base"),
            "c--Users-dev-CloudDrive-AI-ClaudeCode-Home-Base"
        );
    }

}
