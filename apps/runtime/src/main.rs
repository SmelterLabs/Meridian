fn main() {
    if let Err(error) = meridian_runtime::termhost::run_blocking() {
        eprintln!("[meridian-runtime] {error}");
        std::process::exit(1);
    }
}
