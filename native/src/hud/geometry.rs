use crate::desktop::Rect;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HudSpec {
    pub target_id: String,
    pub observation_id: String,
    pub element_id: String,
    pub element_bounds: Rect,
    pub window_bounds: Rect,
    pub label: String,
    pub hwnd: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HudLayout {
    pub bounds: Rect,
    pub box_rect: Rect,
    pub arrow_from: Point,
    pub arrow_to: Point,
    pub label_rect: Rect,
    pub label: String,
}

const BOX_PADDING: i32 = 4;
const ARROW_GAP: i32 = 28;
const ARROW_WIDTH: i32 = 8;

pub fn label_size_for(text: &str) -> (i32, i32) {
    let characters = text.chars().count() as i32;
    let width = (characters * 16 + 28).clamp(96, 420);
    (width, 32)
}

pub fn compute_layout(
    element: Rect,
    window: Rect,
    work_area: Rect,
    label: &str,
    label_size: (i32, i32),
) -> HudLayout {
    let visible_window = window.intersection(&work_area).unwrap_or(window);
    let padded = element.inflate(BOX_PADDING);
    let box_rect = padded
        .intersection(&visible_window)
        .filter(|rect| !rect.is_empty())
        .unwrap_or_else(|| element.fit_inside(&visible_window));
    let center_x = box_rect.x + box_rect.width / 2;
    let label_width = label_size.0.max(1);
    let label_height = label_size.1.max(1);

    let space_above = box_rect.y - work_area.y;
    let space_below = work_area.bottom() - box_rect.bottom();
    let place_above = space_above >= ARROW_GAP + label_height + 2 || space_above >= space_below;

    let (arrow_to, arrow_from, mut label_rect) = if place_above {
        let tip = Point {
            x: center_x,
            y: box_rect.y,
        };
        let from = Point {
            x: center_x,
            y: box_rect.y - ARROW_GAP,
        };
        (
            tip,
            from,
            Rect::new(
                center_x - label_width / 2,
                from.y - label_height - 2,
                label_width,
                label_height,
            ),
        )
    } else {
        let tip = Point {
            x: center_x,
            y: box_rect.bottom(),
        };
        let from = Point {
            x: center_x,
            y: box_rect.bottom() + ARROW_GAP,
        };
        (
            tip,
            from,
            Rect::new(
                center_x - label_width / 2,
                from.y + 2,
                label_width,
                label_height,
            ),
        )
    };
    label_rect = label_rect.fit_inside(&work_area);
    let arrow_bounds = Rect::new(
        arrow_from.x.min(arrow_to.x) - ARROW_WIDTH,
        arrow_from.y.min(arrow_to.y) - ARROW_WIDTH,
        (arrow_from.x - arrow_to.x).abs() + ARROW_WIDTH * 2,
        (arrow_from.y - arrow_to.y).abs() + ARROW_WIDTH * 2,
    );
    let bounds = box_rect
        .union(&label_rect)
        .union(&arrow_bounds)
        .inflate(2)
        .fit_inside(&work_area);
    HudLayout {
        bounds,
        box_rect,
        arrow_from,
        arrow_to,
        label_rect,
        label: label.to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HudHideReason {
    TargetLost,
    WindowResized,
    Cleared,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HudUpdate {
    Unchanged,
    Redraw(HudLayout),
    Hidden(HudHideReason),
}

pub struct HudModel {
    spec: HudSpec,
    relative_element: Rect,
    label_size: (i32, i32),
    visible: bool,
    last_layout: Option<HudLayout>,
    last_window_size: Option<(i32, i32)>,
}

impl HudModel {
    pub fn new(spec: HudSpec, label_size: (i32, i32)) -> Self {
        let relative_element = spec
            .element_bounds
            .translate(-spec.window_bounds.x, -spec.window_bounds.y);
        Self {
            spec,
            relative_element,
            label_size,
            visible: false,
            last_layout: None,
            last_window_size: None,
        }
    }

    pub fn spec(&self) -> &HudSpec {
        &self.spec
    }

    pub fn is_visible(&self) -> bool {
        self.visible
    }

    pub fn tick(&mut self, window_bounds: Option<Rect>, work_area: Rect) -> HudUpdate {
        let Some(window) = window_bounds else {
            let was_visible = self.visible;
            self.visible = false;
            self.last_layout = None;
            self.last_window_size = None;
            return if was_visible {
                HudUpdate::Hidden(HudHideReason::TargetLost)
            } else {
                HudUpdate::Unchanged
            };
        };
        let size = (window.width, window.height);
        if self
            .last_window_size
            .is_some_and(|previous| previous != size)
        {
            self.visible = false;
            self.last_layout = None;
            self.last_window_size = None;
            return HudUpdate::Hidden(HudHideReason::WindowResized);
        }
        self.last_window_size = Some(size);
        let element = Rect::new(
            window.x + self.relative_element.x,
            window.y + self.relative_element.y,
            self.relative_element.width,
            self.relative_element.height,
        );
        let layout = compute_layout(
            element,
            window,
            work_area,
            &self.spec.label,
            self.label_size,
        );
        self.visible = true;
        if self.last_layout.as_ref() == Some(&layout) {
            return HudUpdate::Unchanged;
        }
        self.last_layout = Some(layout.clone());
        HudUpdate::Redraw(layout)
    }

    pub fn clear(&mut self) -> HudUpdate {
        let was_visible = self.visible;
        self.visible = false;
        self.last_layout = None;
        self.last_window_size = None;
        if was_visible {
            HudUpdate::Hidden(HudHideReason::Cleared)
        } else {
            HudUpdate::Unchanged
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{HudHideReason, HudModel, HudSpec, HudUpdate, compute_layout, label_size_for};
    use crate::desktop::Rect;

    fn spec() -> HudSpec {
        HudSpec {
            target_id: "window:10".to_string(),
            observation_id: "obs-1".to_string(),
            element_id: "el-1".to_string(),
            element_bounds: Rect::new(210, 260, 80, 30),
            window_bounds: Rect::new(100, 100, 600, 400),
            label: "保存ボタンはここです".to_string(),
            hwnd: 10,
        }
    }

    #[test]
    fn places_the_label_and_arrow_above_the_element() {
        let work_area = Rect::new(0, 0, 1920, 1040);
        let layout = compute_layout(
            Rect::new(210, 260, 80, 30),
            Rect::new(100, 100, 600, 400),
            work_area,
            "保存",
            (120, 32),
        );
        assert_eq!(layout.arrow_to.y, layout.box_rect.y);
        assert_eq!(layout.arrow_from.x, layout.arrow_to.x);
        assert!(layout.arrow_from.y < layout.arrow_to.y);
        assert!(layout.label_rect.bottom() <= layout.arrow_from.y);
        assert_eq!(layout.label_rect.fit_inside(&work_area), layout.label_rect);
        assert!(layout.bounds.contains(layout.box_rect.x, layout.box_rect.y));
    }

    #[test]
    fn falls_back_below_when_there_is_no_room_above() {
        let work_area = Rect::new(0, 0, 1920, 1040);
        let layout = compute_layout(
            Rect::new(110, 10, 80, 30),
            Rect::new(100, 0, 600, 400),
            work_area,
            "保存",
            (120, 32),
        );
        assert!(layout.arrow_from.y > layout.arrow_to.y);
        assert!(layout.label_rect.y >= layout.arrow_from.y);
    }

    #[test]
    fn uses_work_area_space_for_label_placement() {
        let work_area = Rect::new(0, 0, 1920, 1040);
        let layout = compute_layout(
            Rect::new(210, 110, 80, 30),
            Rect::new(100, 100, 600, 400),
            work_area,
            "保存",
            (120, 32),
        );
        assert!(layout.arrow_from.y < layout.arrow_to.y);
        assert!(layout.label_rect.bottom() <= layout.arrow_from.y);
    }

    #[test]
    fn invalidates_the_hud_when_the_window_resizes() {
        let mut model = HudModel::new(spec(), label_size_for(&spec().label));
        let work_area = Rect::new(0, 0, 1920, 1040);
        assert!(matches!(
            model.tick(Some(Rect::new(100, 100, 600, 400)), work_area),
            HudUpdate::Redraw(_)
        ));
        let resized = model.tick(Some(Rect::new(100, 100, 800, 400)), work_area);
        assert_eq!(resized, HudUpdate::Hidden(HudHideReason::WindowResized));
        assert!(!model.is_visible());
    }

    #[test]
    fn follows_window_moves_and_hides_when_the_target_disappears() {
        let mut model = HudModel::new(spec(), label_size_for(&spec().label));
        let work_area = Rect::new(0, 0, 1920, 1040);
        let first = model.tick(Some(Rect::new(100, 100, 600, 400)), work_area);
        assert!(matches!(first, HudUpdate::Redraw(_)));
        let stable = model.tick(Some(Rect::new(100, 100, 600, 400)), work_area);
        assert_eq!(stable, HudUpdate::Unchanged);
        let moved = model.tick(Some(Rect::new(150, 120, 600, 400)), work_area);
        let HudUpdate::Redraw(layout) = moved else {
            panic!("expected redraw after move");
        };
        // The box is the element bounds inflated by the 4px padding.
        assert_eq!(layout.box_rect.x, 256);
        assert_eq!(layout.box_rect.y, 276);
        assert_eq!(layout.box_rect.width, 88);
        assert_eq!(layout.box_rect.height, 38);
        let lost = model.tick(None, work_area);
        assert_eq!(lost, HudUpdate::Hidden(HudHideReason::TargetLost));
        assert!(!model.is_visible());
    }

    #[test]
    fn clears_a_visible_hud() {
        let mut model = HudModel::new(spec(), label_size_for(&spec().label));
        let work_area = Rect::new(0, 0, 1920, 1040);
        let _ = model.tick(Some(Rect::new(100, 100, 600, 400)), work_area);
        assert_eq!(model.clear(), HudUpdate::Hidden(HudHideReason::Cleared));
        assert_eq!(model.clear(), HudUpdate::Unchanged);
    }

    #[test]
    fn supports_negative_origin_monitors() {
        let work_area = Rect::new(-1280, 0, 1280, 984);
        let layout = compute_layout(
            Rect::new(-1100, 300, 100, 40),
            Rect::new(-1200, 100, 600, 400),
            work_area,
            "Left button",
            (140, 32),
        );
        assert!(layout.bounds.x >= -1280);
        assert!(layout.bounds.right() <= 0);
        assert!(layout.label_rect.x >= -1280);
    }
}
