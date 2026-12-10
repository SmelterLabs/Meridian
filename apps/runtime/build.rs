//! Forward the build identity the release build supplies (MERIDIAN_BUILD_SHA,
//! MERIDIAN_BUILD_DATE, MERIDIAN_BUILD_DIRTY) into the binary for /health.
//! Nothing is derived here: a build without them reports itself unstamped.
//! The script also reruns when the checkout's HEAD moves, so a new commit
//! re-reads the stamp variables instead of keeping a cached build's.

use std::path::{Path, PathBuf};

const STAMP_VARS: [&str; 3] = ["MERIDIAN_BUILD_SHA", "MERIDIAN_BUILD_DATE", "MERIDIAN_BUILD_DIRTY"];

fn main() {
    for key in STAMP_VARS {
        println!("cargo:rerun-if-env-changed={key}");
        if let Ok(value) = std::env::var(key) {
            let value = value.trim();
            if !value.is_empty() {
                println!("cargo:rustc-env={key}={value}");
            }
        }
    }
    let manifest_dir = std::env::var_os("CARGO_MANIFEST_DIR").map(PathBuf::from);
    for path in manifest_dir.map(|dir| head_watch_paths(&dir)).unwrap_or_default() {
        println!("cargo:rerun-if-changed={}", path.display());
    }
}

/// Files whose change means HEAD moved: HEAD itself, the branch ref it names
/// (or that ref's directory while the ref is only packed), and packed-refs.
/// Only existing paths are returned — cargo treats a missing one as always
/// changed — and any missing or unreadable git metadata yields nothing.
fn head_watch_paths(start: &Path) -> Vec<PathBuf> {
    let Some(git_dir) = find_git_dir(start) else {
        return Vec::new();
    };
    // A linked worktree keeps HEAD in its own gitdir and refs in the common dir.
    let common_dir = std::fs::read_to_string(git_dir.join("commondir"))
        .ok()
        .map(|rel| git_dir.join(rel.trim()))
        .unwrap_or_else(|| git_dir.clone());
    let mut paths = vec![git_dir.join("HEAD")];
    if let Some(reference) = std::fs::read_to_string(git_dir.join("HEAD"))
        .ok()
        .and_then(|head| head.trim().strip_prefix("ref:").map(|r| r.trim().to_string()))
    {
        let mut found = false;
        for dir in [&git_dir, &common_dir] {
            let loose = dir.join(&reference);
            if loose.is_file() {
                paths.push(loose);
                found = true;
            }
        }
        if !found {
            if let Some(parent) = common_dir.join(&reference).parent() {
                paths.push(parent.to_path_buf());
            }
        }
    }
    paths.push(common_dir.join("packed-refs"));
    paths.retain(|path| path.exists());
    paths.dedup();
    paths
}

/// The repository's git directory for `start`: the nearest `.git` directory,
/// or the `gitdir:` a `.git` file (linked worktree) points to.
fn find_git_dir(start: &Path) -> Option<PathBuf> {
    for dir in start.ancestors() {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return Some(dot_git);
        }
        if dot_git.is_file() {
            let target = std::fs::read_to_string(&dot_git).ok()?;
            let target = PathBuf::from(target.trim().strip_prefix("gitdir:")?.trim());
            let resolved = if target.is_absolute() { target } else { dir.join(target) };
            return resolved.is_dir().then_some(resolved);
        }
    }
    None
}

// Run with: rustc --edition 2021 --test apps/runtime/build.rs -o <dir>/build-rs-tests.exe
#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("meridian-build-rs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn write(path: PathBuf, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn plain_repo_watches_head_and_its_loose_ref() {
        let root = fixture("plain");
        write(root.join(".git/HEAD"), "ref: refs/heads/main\n");
        write(root.join(".git/refs/heads/main"), "abc\n");
        let paths = head_watch_paths(&root.join("apps/runtime"));
        assert_eq!(paths, vec![root.join(".git/HEAD"), root.join(".git/refs/heads/main")]);
    }

    #[test]
    fn packed_only_ref_watches_its_directory_and_packed_refs() {
        let root = fixture("packed");
        write(root.join(".git/HEAD"), "ref: refs/heads/slot/w5\n");
        std::fs::create_dir_all(root.join(".git/refs/heads/slot")).unwrap();
        write(root.join(".git/packed-refs"), "abc refs/heads/slot/w5\n");
        let paths = head_watch_paths(&root);
        assert_eq!(
            paths,
            vec![
                root.join(".git/HEAD"),
                root.join(".git/refs/heads/slot"),
                root.join(".git/packed-refs"),
            ]
        );
    }

    #[test]
    fn linked_worktree_reads_head_from_its_gitdir_and_refs_from_the_common_dir() {
        let root = fixture("worktree");
        let main_git = root.join("main/.git");
        let gitdir = main_git.join("worktrees/w5");
        write(gitdir.join("HEAD"), "ref: refs/heads/slot/w5\n");
        write(gitdir.join("commondir"), "../..\n");
        write(main_git.join("refs/heads/slot/w5"), "abc\n");
        write(root.join("w5/.git"), &format!("gitdir: {}\n", gitdir.display()));
        let paths = head_watch_paths(&root.join("w5/apps/runtime"));
        assert_eq!(paths.len(), 2, "{paths:?}");
        assert_eq!(paths[0], gitdir.join("HEAD"));
        assert_eq!(
            std::fs::canonicalize(&paths[1]).unwrap(),
            std::fs::canonicalize(main_git.join("refs/heads/slot/w5")).unwrap()
        );
    }

    #[test]
    fn detached_head_watches_head_only() {
        let root = fixture("detached");
        write(root.join(".git/HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
        assert_eq!(head_watch_paths(&root), vec![root.join(".git/HEAD")]);
    }

    #[test]
    fn missing_or_broken_git_metadata_watches_nothing() {
        let none = fixture("none");
        assert!(head_watch_paths(&none.join("deep/dir")).is_empty() || none.ancestors().any(|d| d.join(".git").exists()));
        let broken = fixture("broken");
        write(broken.join(".git"), "not a gitdir line\n");
        assert!(head_watch_paths(&broken).is_empty());
        let dangling = fixture("dangling");
        write(dangling.join(".git"), "gitdir: C:/definitely/not/here\n");
        assert!(head_watch_paths(&dangling).is_empty());
    }
}
