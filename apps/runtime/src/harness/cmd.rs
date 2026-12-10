//! cmd harness: a plain Windows shell tile. No model, no token file.

pub struct CmdAdapter;

impl super::HarnessAdapter for CmdAdapter {
    fn id(&self) -> &'static str {
        "cmd"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        ("cmd.exe".to_string(), vec![])
    }
}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use super::*;

    #[test]
    fn cmd_resolves_to_cmd_exe_no_model() {
        let (exe, args) = CmdAdapter.resolve_program();
        assert_eq!(exe, "cmd.exe");
        assert!(args.is_empty());
        assert!(CmdAdapter.model_args("opus").is_empty());
    }
}
