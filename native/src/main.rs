mod audio;
mod desktop;
mod hud;
mod input;
mod ipc;
mod uia;

const PACKAGE_NAME: &str = "pi-skydive-native";

fn main() {
    let _ = PACKAGE_NAME;
    desktop::init_process_dpi_awareness();
    if let Err(error) = ipc::run_stdio() {
        eprintln!("pi-skydive-native ipc error: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::PACKAGE_NAME;

    #[test]
    fn package_name_is_expected() {
        assert_eq!(PACKAGE_NAME, "pi-skydive-native");
    }
}
