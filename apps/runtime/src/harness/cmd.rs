//! Plain terminal programs. Only fixed executable names with no arguments are allowed.
use std::path::PathBuf;

#[derive(Clone, Copy)]
pub struct ShellAdapter(&'static str, &'static str);

const SHELLS: &[ShellAdapter] = &[
    ShellAdapter("cmd", "cmd.exe"),
    ShellAdapter("powershell", "powershell.exe"),
    ShellAdapter("pwsh", "pwsh.exe"),
    ShellAdapter("bash", "bash.exe"),
    ShellAdapter("wsl", "wsl.exe"),
];

pub fn shell_for(id: &str) -> Option<ShellAdapter> {
    SHELLS.iter().copied().find(|shell| shell.0 == id)
}

impl super::HarnessAdapter for ShellAdapter {
    fn id(&self) -> &'static str {
        self.0
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        (self.1.to_owned(), vec![])
    }
}

impl ShellAdapter {
    // Resolve before merging request env. Never search the task folder, use a
    // caller-provided PATH, or let PATHEXT substitute a script for the executable.
    pub fn installed_program(self) -> Result<PathBuf, String> {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut dirs = std::env::split_paths(&path).collect::<Vec<_>>();
        if self.0 == "bash" {
            // Windows' legacy bash.exe is a WSL launcher. Prefer a standalone
            // Bash, including Git for Windows when only Git/cmd is on PATH.
            if let Some(root) = std::env::var_os("ProgramFiles") {
                dirs.push(PathBuf::from(root).join("Git").join("bin"));
            }
            dirs.sort_by_key(|dir| {
                dir.file_name().is_some_and(|name| {
                    name.eq_ignore_ascii_case("System32") || name.eq_ignore_ascii_case("WindowsApps")
                })
            });
        }
        self.find_in(dirs.into_iter())
    }

    fn find_in(self, dirs: impl Iterator<Item = PathBuf>) -> Result<PathBuf, String> {
        dirs.filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(self.1))
            .find(|file| file.is_file())
            .ok_or_else(|| format!(
                "{} was not found on the Runtime PATH. Install it or choose another terminal shell in Settings > Projects > Workspace.",
                self.1
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_shell_names_the_executable_and_offers_recovery() {
        for shell in SHELLS {
            let error = shell.find_in([PathBuf::from(".")].into_iter()).unwrap_err();
            assert!(error.contains(shell.1) && error.contains("Settings"), "{error}");
        }
    }
}
