use crate::desktop::Rect;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UiElement {
    pub element_id: String,
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub bounds: Rect,
    pub enabled: bool,
    pub actionable: bool,
    pub automation_id: Option<String>,
    pub class_name: Option<String>,
}

impl UiElement {
    pub fn display_label(&self) -> String {
        if !self.name.trim().is_empty() {
            return self.name.trim().to_string();
        }
        if let Some(value) = &self.value
            && !value.trim().is_empty()
        {
            return value.trim().to_string();
        }
        if let Some(automation_id) = &self.automation_id
            && !automation_id.trim().is_empty()
        {
            return automation_id.trim().to_string();
        }
        self.role.clone()
    }

    pub fn matches_query(&self, query: &str) -> bool {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return true;
        }
        self.name.to_lowercase().contains(&needle)
            || self.role.to_lowercase().contains(&needle)
            || self
                .value
                .as_deref()
                .is_some_and(|value| value.to_lowercase().contains(&needle))
            || self
                .automation_id
                .as_deref()
                .is_some_and(|value| value.to_lowercase().contains(&needle))
    }
}

#[cfg(test)]
mod tests {
    use super::UiElement;
    use crate::desktop::Rect;

    fn element(name: &str, role: &str, value: Option<&str>) -> UiElement {
        UiElement {
            element_id: "el-1".to_string(),
            role: role.to_string(),
            name: name.to_string(),
            value: value.map(ToString::to_string),
            bounds: Rect::new(0, 0, 10, 10),
            enabled: true,
            actionable: true,
            automation_id: None,
            class_name: None,
        }
    }

    #[test]
    fn matches_case_insensitive_names_values_and_roles() {
        let save = element("Save changes", "Button", None);
        assert!(save.matches_query("save"));
        assert!(save.matches_query("BUTTON"));
        assert!(!save.matches_query("cancel"));
        let field = element("", "Edit", Some("example.txt"));
        assert!(field.matches_query("example"));
        assert_eq!(field.display_label(), "example.txt");
    }
}
