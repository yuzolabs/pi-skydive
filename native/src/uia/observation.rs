use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::desktop::{Rect, WindowInfo, logical_bounds_for_window, scale_percent_from_dpi};
use crate::ipc::json::{JsonObject, JsonValue};
use crate::uia::cua;
use crate::uia::element::UiElement;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedImageInfo {
    pub width: u32,
    pub height: u32,
    pub format: &'static str,
    pub byte_length: usize,
    pub data_base64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observation {
    pub observation_id: String,
    pub target_id: String,
    pub target_version: i64,
    pub captured_at_ms: u64,
    pub window: WindowInfo,
    pub elements: Vec<UiElement>,
    pub uia_source: String,
    pub uia_error: Option<String>,
    pub image: Option<CapturedImageInfo>,
}

impl Observation {
    pub fn find_element_by_id(&self, element_id: &str) -> Option<&UiElement> {
        self.elements
            .iter()
            .find(|element| element.element_id == element_id)
    }

    pub fn find_element(&self, selector: &str) -> Option<&UiElement> {
        self.find_element_by_id(selector).or_else(|| {
            let needle = selector.trim().to_lowercase();
            if needle.is_empty() {
                return None;
            }
            self.elements
                .iter()
                .find(|element| element.matches_query(&needle))
        })
    }

    pub fn to_json(&self) -> JsonValue {
        let mut object = JsonObject::new();
        object.insert(
            "observation_id".to_string(),
            JsonValue::String(self.observation_id.clone()),
        );
        object.insert(
            "target_id".to_string(),
            JsonValue::String(self.target_id.clone()),
        );
        object.insert(
            "target_version".to_string(),
            JsonValue::Integer(self.target_version),
        );
        object.insert(
            "captured_at_ms".to_string(),
            JsonValue::Integer(self.captured_at_ms as i64),
        );
        object.insert(
            "uia_source".to_string(),
            JsonValue::String(self.uia_source.clone()),
        );
        if let Some(error) = &self.uia_error {
            object.insert("uia_error".to_string(), JsonValue::String(error.clone()));
        }
        object.insert("window".to_string(), window_to_json(&self.window));
        object.insert(
            "elements".to_string(),
            JsonValue::Array(self.elements.iter().map(element_to_json).collect()),
        );
        if let Some(image) = &self.image {
            object.insert("image".to_string(), image_to_json(image));
        }
        JsonValue::Object(object)
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub fn rect_to_json(rect: &Rect) -> JsonValue {
    JsonValue::Object(JsonObject::from([
        ("x".to_string(), JsonValue::Integer(i64::from(rect.x))),
        ("y".to_string(), JsonValue::Integer(i64::from(rect.y))),
        (
            "width".to_string(),
            JsonValue::Integer(i64::from(rect.width)),
        ),
        (
            "height".to_string(),
            JsonValue::Integer(i64::from(rect.height)),
        ),
    ]))
}

pub fn window_to_json(window: &WindowInfo) -> JsonValue {
    JsonValue::Object(JsonObject::from([
        (
            "target_id".to_string(),
            JsonValue::String(window.target_id.clone()),
        ),
        ("hwnd".to_string(), JsonValue::Integer(window.hwnd)),
        ("pid".to_string(), JsonValue::Integer(i64::from(window.pid))),
        ("title".to_string(), JsonValue::String(window.title.clone())),
        ("bounds".to_string(), rect_to_json(&window.bounds)),
        (
            "logical_bounds".to_string(),
            rect_to_json(&logical_bounds_for_window(window)),
        ),
        ("dpi".to_string(), JsonValue::Integer(i64::from(window.dpi))),
        (
            "scale_percent".to_string(),
            JsonValue::Integer(i64::from(scale_percent_from_dpi(window.dpi))),
        ),
        ("visible".to_string(), JsonValue::Bool(window.visible)),
        ("minimized".to_string(), JsonValue::Bool(window.minimized)),
    ]))
}

fn element_to_json(element: &UiElement) -> JsonValue {
    let mut object = JsonObject::from([
        (
            "element_id".to_string(),
            JsonValue::String(element.element_id.clone()),
        ),
        ("role".to_string(), JsonValue::String(element.role.clone())),
        ("name".to_string(), JsonValue::String(element.name.clone())),
        ("bounds".to_string(), rect_to_json(&element.bounds)),
        ("enabled".to_string(), JsonValue::Bool(element.enabled)),
        (
            "actionable".to_string(),
            JsonValue::Bool(element.actionable),
        ),
    ]);
    if let Some(value) = &element.value {
        object.insert("value".to_string(), JsonValue::String(value.clone()));
    }
    if let Some(automation_id) = &element.automation_id {
        object.insert(
            "automation_id".to_string(),
            JsonValue::String(automation_id.clone()),
        );
    }
    if let Some(class_name) = &element.class_name {
        object.insert(
            "class_name".to_string(),
            JsonValue::String(class_name.clone()),
        );
    }
    JsonValue::Object(object)
}

fn image_to_json(image: &CapturedImageInfo) -> JsonValue {
    let mut object = JsonObject::from([
        (
            "width".to_string(),
            JsonValue::Integer(i64::from(image.width)),
        ),
        (
            "height".to_string(),
            JsonValue::Integer(i64::from(image.height)),
        ),
        (
            "format".to_string(),
            JsonValue::String(image.format.to_string()),
        ),
        (
            "byte_length".to_string(),
            JsonValue::Integer(image.byte_length as i64),
        ),
    ]);
    if let Some(data) = &image.data_base64 {
        object.insert("data_base64".to_string(), JsonValue::String(data.clone()));
    }
    JsonValue::Object(object)
}

pub fn observe(
    target_id: &str,
    target_version: i64,
    observation_id: &str,
    hwnd: i64,
    include_image: bool,
    query: Option<&str>,
) -> Result<Observation, String> {
    let window = crate::desktop::get_window(hwnd)?;
    let captured = if include_image {
        crate::desktop::capture_window(hwnd).ok()
    } else {
        None
    };
    let (elements, uia_source, uia_error) =
        match cua::with_driver(|driver| driver.window_elements(window.pid, hwnd, 300)) {
            Ok(elements) => (elements, "cua-driver".to_string(), None),
            Err(message) => (
                Vec::new(),
                "cua-driver-unavailable".to_string(),
                Some(message),
            ),
        };
    let elements: Vec<UiElement> = match query {
        Some(value) if !value.trim().is_empty() => elements
            .into_iter()
            .filter(|element| element.matches_query(value))
            .collect(),
        _ => elements,
    };
    let image = captured.map(|captured| {
        let byte_length = captured.pixels.len();
        let data_base64 = Some(captured.base64_bmp());
        CapturedImageInfo {
            width: captured.width,
            height: captured.height,
            format: "bmp",
            byte_length,
            data_base64,
        }
    });
    Ok(Observation {
        observation_id: observation_id.to_string(),
        target_id: target_id.to_string(),
        target_version,
        captured_at_ms: now_ms(),
        window,
        elements,
        uia_source,
        uia_error,
        image,
    })
}

#[derive(Default)]
pub struct ObservationStore {
    current: HashMap<String, Observation>,
}

impl ObservationStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, observation: Observation) -> Option<Observation> {
        self.current
            .insert(observation.target_id.clone(), observation)
    }

    pub fn current(&self, target_id: &str) -> Option<&Observation> {
        self.current.get(target_id)
    }

    pub fn by_id(&self, observation_id: &str) -> Option<&Observation> {
        self.current
            .values()
            .find(|observation| observation.observation_id == observation_id)
    }
}

#[cfg(test)]
mod tests {
    use super::{Observation, ObservationStore};
    use crate::desktop::{Rect, WindowInfo};
    use crate::uia::element::UiElement;

    fn observation(target_id: &str, observation_id: &str, version: i64) -> Observation {
        Observation {
            observation_id: observation_id.to_string(),
            target_id: target_id.to_string(),
            target_version: version,
            captured_at_ms: 1,
            window: WindowInfo {
                target_id: target_id.to_string(),
                hwnd: 10,
                pid: 20,
                title: "Test".to_string(),
                bounds: Rect::new(0, 0, 400, 300),
                dpi: 96,
                visible: true,
                minimized: false,
            },
            elements: vec![UiElement {
                element_id: "el-1".to_string(),
                role: "button".to_string(),
                name: "保存".to_string(),
                value: None,
                bounds: Rect::new(10, 10, 80, 30),
                enabled: true,
                actionable: true,
                automation_id: None,
                class_name: None,
            }],
            uia_source: "cua-driver".to_string(),
            uia_error: None,
            image: None,
        }
    }

    #[test]
    fn replaces_the_current_observation_for_a_target() {
        let mut store = ObservationStore::new();
        assert!(store.insert(observation("t1", "o1", 1)).is_none());
        let previous = store.insert(observation("t1", "o2", 2));
        assert_eq!(
            previous.as_ref().map(|entry| entry.observation_id.as_str()),
            Some("o1")
        );
        assert_eq!(
            store
                .current("t1")
                .map(|entry| entry.observation_id.as_str()),
            Some("o2")
        );
        assert!(store.by_id("o1").is_none());
        assert!(store.by_id("o2").is_some());
    }

    #[test]
    fn finds_elements_by_id_or_query() {
        let entry = observation("t1", "o1", 1);
        assert_eq!(
            entry
                .find_element("el-1")
                .map(|element| element.element_id.as_str()),
            Some("el-1")
        );
        assert_eq!(
            entry
                .find_element("保存")
                .map(|element| element.element_id.as_str()),
            Some("el-1")
        );
        assert!(entry.find_element("missing").is_none());
    }
}
