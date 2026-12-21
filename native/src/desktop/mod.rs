pub mod capture;
#[cfg(windows)]
pub mod windows;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Rect {
    pub fn new(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    pub fn right(&self) -> i32 {
        self.x.saturating_add(self.width)
    }

    pub fn bottom(&self) -> i32 {
        self.y.saturating_add(self.height)
    }

    pub fn is_empty(&self) -> bool {
        self.width <= 0 || self.height <= 0
    }

    pub fn contains(&self, x: i32, y: i32) -> bool {
        !self.is_empty() && x >= self.x && y >= self.y && x < self.right() && y < self.bottom()
    }

    pub fn intersects(&self, other: &Rect) -> bool {
        !self.is_empty()
            && !other.is_empty()
            && self.x < other.right()
            && other.x < self.right()
            && self.y < other.bottom()
            && other.y < self.bottom()
    }

    pub fn intersection(&self, other: &Rect) -> Option<Rect> {
        if !self.intersects(other) {
            return None;
        }
        let left = self.x.max(other.x);
        let top = self.y.max(other.y);
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        Some(Rect::new(left, top, right - left, bottom - top))
    }

    pub fn inflate(&self, amount: i32) -> Rect {
        Rect::new(
            self.x.saturating_sub(amount),
            self.y.saturating_sub(amount),
            self.width.saturating_add(amount.saturating_mul(2)),
            self.height.saturating_add(amount.saturating_mul(2)),
        )
    }

    pub fn translate(&self, dx: i32, dy: i32) -> Rect {
        Rect::new(
            self.x.saturating_add(dx),
            self.y.saturating_add(dy),
            self.width,
            self.height,
        )
    }

    pub fn union(&self, other: &Rect) -> Rect {
        if self.is_empty() {
            return *other;
        }
        if other.is_empty() {
            return *self;
        }
        let left = self.x.min(other.x);
        let top = self.y.min(other.y);
        let right = self.right().max(other.right());
        let bottom = self.bottom().max(other.bottom());
        Rect::new(left, top, right - left, bottom - top)
    }

    /// Moves the rectangle inside `bounds` without changing its size when it fits.
    pub fn fit_inside(&self, bounds: &Rect) -> Rect {
        if bounds.is_empty() {
            return *self;
        }
        let width = self.width.min(bounds.width);
        let height = self.height.min(bounds.height);
        let max_x = bounds.right().saturating_sub(width);
        let max_y = bounds.bottom().saturating_sub(height);
        let x = self.x.clamp(bounds.x, max_x.max(bounds.x));
        let y = self.y.clamp(bounds.y, max_y.max(bounds.y));
        Rect::new(x, y, width, height)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowInfo {
    pub target_id: String,
    pub hwnd: i64,
    pub pid: u32,
    pub title: String,
    pub bounds: Rect,
    pub dpi: u32,
    pub visible: bool,
    pub minimized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayInfo {
    pub id: String,
    pub bounds: Rect,
    pub work_area: Rect,
    pub dpi: u32,
    pub scale_percent: u32,
}

pub fn scale_factor_from_dpi(dpi: u32) -> f64 {
    if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 }
}

pub fn scale_percent_from_dpi(dpi: u32) -> u32 {
    (scale_factor_from_dpi(dpi) * 100.0).round() as u32
}

#[allow(dead_code)]
pub fn physical_to_logical(rect: Rect, dpi: u32) -> Rect {
    physical_to_logical_in(rect, Rect::new(0, 0, 0, 0), dpi)
}

/// Converts physical pixels to logical pixels relative to the monitor origin.
/// A global `x` or `y` must be offset by the containing monitor origin, not by `(0, 0)`.
pub fn physical_to_logical_in(rect: Rect, monitor_bounds: Rect, dpi: u32) -> Rect {
    let scale = scale_factor_from_dpi(dpi);
    Rect::new(
        monitor_bounds.x + ((f64::from(rect.x - monitor_bounds.x) / scale).round() as i32),
        monitor_bounds.y + ((f64::from(rect.y - monitor_bounds.y) / scale).round() as i32),
        (f64::from(rect.width) / scale).round() as i32,
        (f64::from(rect.height) / scale).round() as i32,
    )
}

pub fn logical_bounds_for_window(window: &WindowInfo) -> Rect {
    let monitor = monitor_bounds_for_window(window.hwnd).unwrap_or(Rect::new(0, 0, 0, 0));
    physical_to_logical_in(window.bounds, monitor, window.dpi)
}

#[allow(dead_code)]
pub fn logical_to_physical(rect: Rect, dpi: u32) -> Rect {
    let scale = scale_factor_from_dpi(dpi);
    Rect::new(
        (f64::from(rect.x) * scale).round() as i32,
        (f64::from(rect.y) * scale).round() as i32,
        (f64::from(rect.width) * scale).round() as i32,
        (f64::from(rect.height) * scale).round() as i32,
    )
}

#[allow(dead_code)]
pub fn display_for_point(displays: &[DisplayInfo], x: i32, y: i32) -> Option<&DisplayInfo> {
    displays
        .iter()
        .find(|display| display.bounds.contains(x, y))
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn target_id_for_hwnd(hwnd: i64) -> String {
    format!("window:{hwnd}")
}

pub fn hwnd_from_target_id(target_id: &str) -> Option<i64> {
    target_id
        .strip_prefix("window:")
        .and_then(|value| value.parse::<i64>().ok())
}

#[cfg(windows)]
pub use windows::{
    capture_window, get_window, init_process_dpi_awareness, is_window, list_displays, list_windows,
    monitor_bounds_for_window, virtual_screen_bounds, window_bounds, work_area_for_window,
};

#[cfg(not(windows))]
pub fn list_windows() -> Result<Vec<WindowInfo>, String> {
    Err("desktop window enumeration requires Windows".to_string())
}

#[cfg(not(windows))]
pub fn get_window(_hwnd: i64) -> Result<WindowInfo, String> {
    Err("desktop window observation requires Windows".to_string())
}

#[cfg(not(windows))]
pub fn capture_window(_hwnd: i64) -> Result<capture::CapturedImage, String> {
    Err("desktop window capture requires Windows".to_string())
}

#[cfg(not(windows))]
pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    Err("desktop display enumeration requires Windows".to_string())
}

#[cfg(not(windows))]
pub fn window_bounds(_hwnd: i64) -> Option<Rect> {
    None
}

#[cfg(not(windows))]
pub fn work_area_for_window(_hwnd: i64) -> Rect {
    virtual_screen_bounds()
}

#[cfg(not(windows))]
pub fn virtual_screen_bounds() -> Rect {
    Rect::new(0, 0, 1920, 1080)
}

#[cfg(not(windows))]
pub fn is_window(_hwnd: i64) -> bool {
    false
}

#[cfg(not(windows))]
pub fn init_process_dpi_awareness() {}

#[cfg(not(windows))]
pub fn monitor_bounds_for_window(_hwnd: i64) -> Option<Rect> {
    None
}

#[cfg(test)]
mod tests {
    use super::{
        DisplayInfo, Rect, display_for_point, hwnd_from_target_id, logical_to_physical,
        physical_to_logical, physical_to_logical_in, scale_factor_from_dpi, scale_percent_from_dpi,
        target_id_for_hwnd,
    };

    #[test]
    fn rect_intersection_and_fit_inside() {
        let a = Rect::new(0, 0, 100, 50);
        let b = Rect::new(50, 25, 100, 50);
        assert_eq!(a.intersection(&b), Some(Rect::new(50, 25, 50, 25)));
        assert_eq!(a.intersection(&Rect::new(200, 0, 10, 10)), None);
        let fitted = Rect::new(-20, 400, 80, 40).fit_inside(&Rect::new(0, 0, 300, 300));
        assert_eq!(fitted, Rect::new(0, 260, 80, 40));
        assert!(a.contains(99, 49));
        assert!(!a.contains(100, 49));
    }

    #[test]
    fn dpi_conversions_round_trip_common_scales() {
        assert_eq!(scale_factor_from_dpi(96), 1.0);
        assert_eq!(scale_factor_from_dpi(144), 1.5);
        assert_eq!(scale_percent_from_dpi(120), 125);
        let physical = Rect::new(150, 300, 450, 150);
        let logical = physical_to_logical(physical, 144);
        assert_eq!(logical, Rect::new(100, 200, 300, 100));
        assert_eq!(logical_to_physical(logical, 144), physical);
        let monitor = Rect::new(1920, -360, 1920, 1080);
        let on_second = Rect::new(2560, 0, 300, 150);
        assert_eq!(
            physical_to_logical_in(on_second, monitor, 144),
            Rect::new(1920 + 427, -120, 200, 100)
        );
    }

    #[test]
    fn picks_the_display_containing_a_point() {
        let displays = vec![
            DisplayInfo {
                id: "display:0".to_string(),
                bounds: Rect::new(0, 0, 1920, 1080),
                work_area: Rect::new(0, 0, 1920, 1040),
                dpi: 96,
                scale_percent: 100,
            },
            DisplayInfo {
                id: "display:1".to_string(),
                bounds: Rect::new(-1280, 0, 1280, 1024),
                work_area: Rect::new(-1280, 0, 1280, 984),
                dpi: 120,
                scale_percent: 125,
            },
        ];
        assert_eq!(
            display_for_point(&displays, -10, 10).map(|display| display.id.as_str()),
            Some("display:1")
        );
        assert!(display_for_point(&displays, 5000, 0).is_none());
    }

    #[test]
    fn target_ids_round_trip_hwnds() {
        let target_id = target_id_for_hwnd(12345);
        assert_eq!(target_id, "window:12345");
        assert_eq!(hwnd_from_target_id(&target_id), Some(12345));
        assert_eq!(hwnd_from_target_id("window:not-a-number"), None);
        assert_eq!(hwnd_from_target_id("other"), None);
    }
}
