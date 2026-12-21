use super::geometry::HudLayout;

pub trait OverlayBackend: Send {
    fn show(&mut self, layout: &HudLayout) -> Result<(), String>;
    fn hide(&mut self) -> Result<(), String>;
    fn pump(&mut self) {}
}

#[cfg(windows)]
mod platform {
    #![allow(non_snake_case)]

    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::sync::{Mutex, OnceLock};

    use super::{HudLayout, OverlayBackend};

    type Bool = i32;
    type Colorref = u32;
    type Hbrush = *mut c_void;
    type Hdc = *mut c_void;
    type Hfont = *mut c_void;
    type Hgdiobj = *mut c_void;
    type Hinstance = *mut c_void;
    type Hmenu = *mut c_void;
    type Hwnd = *mut c_void;
    type Lparam = isize;
    type Lresult = isize;
    type Uint = u32;
    type Wparam = usize;

    const WS_POPUP: u32 = 0x8000_0000;
    const WS_EX_LAYERED: u32 = 0x0008_0000;
    const WS_EX_TRANSPARENT: u32 = 0x0000_0020;
    const WS_EX_TOPMOST: u32 = 0x0000_0008;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;
    const LWA_COLORKEY: u32 = 1;
    const COLOR_KEY: Colorref = 0x00FF_00FF;
    const SW_HIDE: i32 = 0;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;
    const HWND_TOPMOST: Hwnd = -1isize as Hwnd;
    const WM_PAINT: Uint = 0x000F;
    const WM_ERASEBKGND: Uint = 0x0014;
    const PM_REMOVE: Uint = 1;
    const DT_CENTER: Uint = 0x0001;
    const DT_VCENTER: Uint = 0x0004;
    const DT_SINGLELINE: Uint = 0x0020;
    const TRANSPARENT: i32 = 1;
    const PS_SOLID: i32 = 0;
    const NULL_BRUSH: i32 = 5;
    const COLOR_HIGHLIGHT: Colorref = 0x0000_FFFF;
    const COLOR_ARROW: Colorref = 0x0000_00FF;
    const COLOR_LABEL_BG: Colorref = 0x0000_0000;
    const COLOR_LABEL_TEXT: Colorref = 0x00FF_FFFF;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct WinRect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct WinPoint {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct PaintStruct {
        hdc: Hdc,
        fErase: Bool,
        rcPaint: WinRect,
        fRestore: Bool,
        fIncUpdate: Bool,
        rgbReserved: [u8; 32],
    }

    #[repr(C)]
    struct Msg {
        hwnd: Hwnd,
        message: Uint,
        wParam: Wparam,
        lParam: Lparam,
        time: u32,
        pt: WinPoint,
        lPrivate: u32,
    }

    type WndProc = Option<unsafe extern "system" fn(Hwnd, Uint, Wparam, Lparam) -> Lresult>;

    #[repr(C)]
    struct WndClassW {
        style: Uint,
        lpfnWndProc: WndProc,
        cbClsExtra: i32,
        cbWndExtra: i32,
        hInstance: Hinstance,
        hIcon: *mut c_void,
        hCursor: *mut c_void,
        hbrBackground: Hbrush,
        lpszMenuName: *const u16,
        lpszClassName: *const u16,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassW(class: *const WndClassW) -> u16;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: Hwnd,
            menu: Hmenu,
            instance: Hinstance,
            param: *mut c_void,
        ) -> Hwnd;
        fn DefWindowProcW(hwnd: Hwnd, msg: Uint, wparam: Wparam, lparam: Lparam) -> Lresult;
        fn ShowWindow(hwnd: Hwnd, command: i32) -> Bool;
        fn SetLayeredWindowAttributes(hwnd: Hwnd, key: Colorref, alpha: u8, flags: u32) -> Bool;
        fn SetWindowPos(
            hwnd: Hwnd,
            after: Hwnd,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            flags: u32,
        ) -> Bool;
        fn InvalidateRect(hwnd: Hwnd, rect: *const WinRect, erase: Bool) -> Bool;
        fn UpdateWindow(hwnd: Hwnd) -> Bool;
        fn BeginPaint(hwnd: Hwnd, paint: *mut PaintStruct) -> Hdc;
        fn EndPaint(hwnd: Hwnd, paint: *const PaintStruct) -> Bool;
        fn FillRect(hdc: Hdc, rect: *const WinRect, brush: Hbrush) -> i32;
        fn DrawTextW(
            hdc: Hdc,
            text: *const u16,
            length: i32,
            rect: *mut WinRect,
            format: Uint,
        ) -> i32;
        fn GetClientRect(hwnd: Hwnd, rect: *mut WinRect) -> Bool;
        fn PeekMessageW(msg: *mut Msg, hwnd: Hwnd, min: Uint, max: Uint, remove: Uint) -> Bool;
        fn TranslateMessage(msg: *const Msg) -> Bool;
        fn DispatchMessageW(msg: *const Msg) -> Lresult;
        fn DestroyWindow(hwnd: Hwnd) -> Bool;
        fn MoveToEx(hdc: Hdc, x: i32, y: i32, previous: *mut WinPoint) -> Bool;
        fn LineTo(hdc: Hdc, x: i32, y: i32) -> Bool;
        fn Polygon(hdc: Hdc, points: *const WinPoint, count: i32) -> Bool;
        fn SetBkMode(hdc: Hdc, mode: i32) -> i32;
        fn SetTextColor(hdc: Hdc, color: Colorref) -> Colorref;
        fn Rectangle(hdc: Hdc, left: i32, top: i32, right: i32, bottom: i32) -> Bool;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn CreateSolidBrush(color: Colorref) -> Hbrush;
        fn CreatePen(style: i32, width: i32, color: Colorref) -> Hgdiobj;
        fn CreateFontW(
            height: i32,
            width: i32,
            escapement: i32,
            orientation: i32,
            weight: i32,
            italic: u32,
            underline: u32,
            strike_out: u32,
            charset: u32,
            out_precision: u32,
            clip_precision: u32,
            quality: u32,
            pitch_and_family: u32,
            face: *const u16,
        ) -> Hfont;
        fn SelectObject(hdc: Hdc, object: Hgdiobj) -> Hgdiobj;
        fn DeleteObject(object: Hgdiobj) -> Bool;
        fn GetStockObject(index: i32) -> Hgdiobj;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetModuleHandleW(name: *const u16) -> Hinstance;
    }

    static PAINT_LAYOUTS: OnceLock<Mutex<HashMap<isize, HudLayout>>> = OnceLock::new();

    fn paint_layouts() -> &'static Mutex<HashMap<isize, HudLayout>> {
        PAINT_LAYOUTS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn hwnd_key(hwnd: Hwnd) -> isize {
        hwnd as usize as isize
    }

    fn wide_string(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn rect_from_points(left: i32, top: i32, right: i32, bottom: i32) -> WinRect {
        WinRect {
            left,
            top,
            right,
            bottom,
        }
    }

    fn paint(hwnd: Hwnd, hdc: Hdc) {
        let mut client = WinRect::default();
        // SAFETY: `hwnd` is a valid window and `client` is writable for the call.
        unsafe {
            GetClientRect(hwnd, &raw mut client);
        }
        // SAFETY: a solid brush is created and released inside this block.
        unsafe {
            let key_brush = CreateSolidBrush(COLOR_KEY);
            if !key_brush.is_null() {
                FillRect(hdc, &raw const client, key_brush);
                DeleteObject(key_brush);
            }
        }
        let layout = paint_layouts()
            .lock()
            .ok()
            .and_then(|guard| guard.get(&hwnd_key(hwnd)).cloned());
        let Some(layout) = layout else {
            return;
        };
        let origin_x = layout.bounds.x;
        let origin_y = layout.bounds.y;

        let box_rect = rect_from_points(
            layout.box_rect.x - origin_x,
            layout.box_rect.y - origin_y,
            layout.box_rect.right() - origin_x,
            layout.box_rect.bottom() - origin_y,
        );
        // SAFETY: GDI object creation and selection are paired with cleanup below.
        unsafe {
            let pen = CreatePen(PS_SOLID, 3, COLOR_HIGHLIGHT);
            let old_pen = SelectObject(hdc, pen);
            let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
            Rectangle(
                hdc,
                box_rect.left,
                box_rect.top,
                box_rect.right,
                box_rect.bottom,
            );
            SelectObject(hdc, old_brush);
            SelectObject(hdc, old_pen);
            DeleteObject(pen);
        }

        let from = WinPoint {
            x: layout.arrow_from.x - origin_x,
            y: layout.arrow_from.y - origin_y,
        };
        let to = WinPoint {
            x: layout.arrow_to.x - origin_x,
            y: layout.arrow_to.y - origin_y,
        };
        // SAFETY: GDI drawing calls use the valid paint DC and local point data.
        unsafe {
            let pen = CreatePen(PS_SOLID, 3, COLOR_ARROW);
            let old_pen = SelectObject(hdc, pen);
            MoveToEx(hdc, from.x, from.y, null_mut());
            LineTo(hdc, to.x, to.y);
            SelectObject(hdc, old_pen);
            DeleteObject(pen);

            let dx = f64::from(to.x - from.x);
            let dy = f64::from(to.y - from.y);
            let length = (dx * dx + dy * dy).sqrt().max(1.0);
            let ux = dx / length;
            let uy = dy / length;
            let base_x = f64::from(to.x) - ux * 14.0;
            let base_y = f64::from(to.y) - uy * 14.0;
            let px = -uy * 7.0;
            let py = ux * 7.0;
            let points = [
                to,
                WinPoint {
                    x: (base_x + px).round() as i32,
                    y: (base_y + py).round() as i32,
                },
                WinPoint {
                    x: (base_x - px).round() as i32,
                    y: (base_y - py).round() as i32,
                },
            ];
            let brush = CreateSolidBrush(COLOR_ARROW);
            let old_brush = SelectObject(hdc, brush);
            Polygon(hdc, points.as_ptr(), points.len() as i32);
            SelectObject(hdc, old_brush);
            DeleteObject(brush);
        }

        let label_rect = rect_from_points(
            layout.label_rect.x - origin_x,
            layout.label_rect.y - origin_y,
            layout.label_rect.right() - origin_x,
            layout.label_rect.bottom() - origin_y,
        );
        // SAFETY: the label brush, font, and text buffer are valid for the GDI calls.
        unsafe {
            let background = CreateSolidBrush(COLOR_LABEL_BG);
            FillRect(hdc, &raw const label_rect, background);
            DeleteObject(background);

            SetBkMode(hdc, TRANSPARENT);
            SetTextColor(hdc, COLOR_LABEL_TEXT);
            let face = wide_string("Yu Gothic UI");
            let font = CreateFontW(-18, 0, 0, 0, 700, 0, 0, 0, 1, 0, 0, 5, 0, face.as_ptr());
            let old_font = SelectObject(hdc, font);
            let mut text: Vec<u16> = layout.label.encode_utf16().collect();
            let mut text_rect = label_rect;
            DrawTextW(
                hdc,
                text.as_mut_ptr(),
                text.len() as i32,
                &raw mut text_rect,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE,
            );
            SelectObject(hdc, old_font);
            DeleteObject(font);
        }
    }

    unsafe extern "system" fn overlay_window_proc(
        hwnd: Hwnd,
        msg: Uint,
        wparam: Wparam,
        lparam: Lparam,
    ) -> Lresult {
        match msg {
            WM_PAINT => {
                // SAFETY: a zeroed PaintStruct is valid output storage for BeginPaint.
                let mut paint_struct: PaintStruct = unsafe { std::mem::zeroed() };
                // SAFETY: BeginPaint/EndPaint bracket the drawing on a valid window.
                unsafe {
                    let hdc = BeginPaint(hwnd, &raw mut paint_struct);
                    if !hdc.is_null() {
                        paint(hwnd, hdc);
                        EndPaint(hwnd, &raw const paint_struct);
                    }
                }
                0
            }
            WM_ERASEBKGND => 1,
            _ => {
                // SAFETY: default handling is safe for unhandled window messages.
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
        }
    }

    pub struct WindowsOverlay {
        hwnd: isize,
    }

    impl WindowsOverlay {
        pub fn new() -> Result<Self, String> {
            let class_name = wide_string("PiSkydiveHudOverlay");
            // SAFETY: GetModuleHandleW with a null name returns the current module handle.
            let instance = unsafe { GetModuleHandleW(null()) };
            let window_class = WndClassW {
                style: 0,
                lpfnWndProc: Some(overlay_window_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: instance,
                hIcon: null_mut(),
                hCursor: null_mut(),
                hbrBackground: null_mut(),
                lpszMenuName: null(),
                lpszClassName: class_name.as_ptr(),
            };
            // SAFETY: `window_class` and `class_name` stay alive for the registration call.
            unsafe {
                RegisterClassW(&raw const window_class);
            }
            let ex_style = WS_EX_LAYERED
                | WS_EX_TRANSPARENT
                | WS_EX_TOPMOST
                | WS_EX_TOOLWINDOW
                | WS_EX_NOACTIVATE;
            // SAFETY: the class is registered and all pointers passed are valid or null.
            let hwnd = unsafe {
                CreateWindowExW(
                    ex_style,
                    class_name.as_ptr(),
                    null(),
                    WS_POPUP,
                    0,
                    0,
                    1,
                    1,
                    null_mut(),
                    null_mut(),
                    instance,
                    null_mut(),
                )
            };
            if hwnd.is_null() {
                return Err("cannot create the HUD overlay window".to_string());
            }
            // SAFETY: `hwnd` is a valid layered window created above.
            unsafe {
                SetLayeredWindowAttributes(hwnd, COLOR_KEY, 0, LWA_COLORKEY);
                ShowWindow(hwnd, SW_HIDE);
            }
            Ok(Self {
                hwnd: hwnd as usize as isize,
            })
        }

        fn pump_messages(&mut self) {
            let hwnd = self.hwnd as usize as Hwnd;
            let mut msg = Msg {
                hwnd: null_mut(),
                message: 0,
                wParam: 0,
                lParam: 0,
                time: 0,
                pt: WinPoint::default(),
                lPrivate: 0,
            };
            // SAFETY: PeekMessageW writes only into the local Msg and returns 0 when empty.
            unsafe {
                while PeekMessageW(&raw mut msg, hwnd, 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&raw const msg);
                    DispatchMessageW(&raw const msg);
                }
            }
        }
    }

    impl OverlayBackend for WindowsOverlay {
        fn show(&mut self, layout: &HudLayout) -> Result<(), String> {
            let hwnd = self.hwnd as usize as Hwnd;
            if let Ok(mut guard) = paint_layouts().lock() {
                guard.insert(hwnd_key(hwnd), layout.clone());
            }
            // SAFETY: `hwnd` is a valid overlay window and layout bounds are usable geometry.
            let ok = unsafe {
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    layout.bounds.x,
                    layout.bounds.y,
                    layout.bounds.width,
                    layout.bounds.height,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                )
            };
            if ok == 0 {
                return Err("cannot position the HUD overlay".to_string());
            }
            // SAFETY: repaint requests target the valid overlay window.
            unsafe {
                InvalidateRect(hwnd, null(), 0);
                UpdateWindow(hwnd);
            }
            Ok(())
        }

        fn hide(&mut self) -> Result<(), String> {
            let hwnd = self.hwnd as usize as Hwnd;
            if let Ok(mut guard) = paint_layouts().lock() {
                guard.remove(&hwnd_key(hwnd));
            }
            // SAFETY: `hwnd` is a valid overlay window.
            unsafe {
                ShowWindow(hwnd, SW_HIDE);
            }
            Ok(())
        }

        fn pump(&mut self) {
            self.pump_messages();
        }
    }

    impl Drop for WindowsOverlay {
        fn drop(&mut self) {
            let hwnd = self.hwnd as usize as Hwnd;
            if let Ok(mut guard) = paint_layouts().lock() {
                guard.remove(&hwnd_key(hwnd));
            }
            // SAFETY: `hwnd` is a valid overlay window created by this value.
            unsafe {
                DestroyWindow(hwnd);
            }
        }
    }
}

#[cfg(windows)]
pub use platform::WindowsOverlay;

#[cfg(not(windows))]
pub struct WindowsOverlay;

#[cfg(not(windows))]
impl WindowsOverlay {
    pub fn new() -> Result<Self, String> {
        Err("HUD overlay requires Windows".to_string())
    }
}

#[cfg(not(windows))]
impl OverlayBackend for WindowsOverlay {
    fn show(&mut self, _layout: &HudLayout) -> Result<(), String> {
        Err("HUD overlay requires Windows".to_string())
    }

    fn hide(&mut self) -> Result<(), String> {
        Ok(())
    }
}
