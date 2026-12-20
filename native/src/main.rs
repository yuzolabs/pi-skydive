mod audio;
const PACKAGE_NAME: &str = "pi-skydive-native";

fn main() {
    let _ = PACKAGE_NAME;
}

#[cfg(test)]
mod tests {
    use super::PACKAGE_NAME;

    #[test]
    fn package_name_is_expected() {
        assert_eq!(PACKAGE_NAME, "pi-skydive-native");
    }
}
