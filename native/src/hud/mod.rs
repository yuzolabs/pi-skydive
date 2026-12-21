pub mod geometry;
pub mod overlay;

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use geometry::{HudHideReason, HudModel, HudSpec, HudUpdate, label_size_for};
use overlay::{OverlayBackend, WindowsOverlay};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveHud {
    pub target_id: String,
    pub observation_id: String,
    pub element_id: String,
}

enum HudCommand {
    Show {
        spec: HudSpec,
        reply: SyncSender<Result<(), String>>,
    },
    Clear {
        reply: SyncSender<Result<(), String>>,
    },
    Shutdown,
}

pub struct HudService {
    sender: Option<Sender<HudCommand>>,
    handle: Option<JoinHandle<()>>,
    active: Arc<Mutex<Option<ActiveHud>>>,
}

impl Default for HudService {
    fn default() -> Self {
        Self::new()
    }
}

impl HudService {
    pub fn new() -> Self {
        Self {
            sender: None,
            handle: None,
            active: Arc::new(Mutex::new(None)),
        }
    }

    pub fn active(&self) -> Option<ActiveHud> {
        self.active.lock().ok().and_then(|guard| guard.clone())
    }

    fn set_active(&self, active: Option<ActiveHud>) {
        if let Ok(mut guard) = self.active.lock() {
            *guard = active;
        }
    }

    fn ensure_worker(&mut self) {
        if self.sender.is_some() {
            return;
        }
        let (sender, receiver) = mpsc::channel();
        let active = Arc::clone(&self.active);
        let handle = thread::spawn(move || worker_loop(receiver, active));
        self.sender = Some(sender);
        self.handle = Some(handle);
    }

    pub fn show(&mut self, spec: HudSpec) -> Result<(), String> {
        self.ensure_worker();
        let sender = self
            .sender
            .as_ref()
            .ok_or_else(|| "HUD worker is not available".to_string())?;
        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);
        sender
            .send(HudCommand::Show {
                spec: spec.clone(),
                reply: reply_sender,
            })
            .map_err(|_| "HUD worker has stopped".to_string())?;
        let result = reply_receiver
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "HUD update timed out".to_string())?;
        match &result {
            Ok(()) => {
                self.set_active(Some(ActiveHud {
                    target_id: spec.target_id,
                    observation_id: spec.observation_id,
                    element_id: spec.element_id,
                }));
            }
            Err(_) => {
                self.set_active(None);
            }
        }
        result
    }

    pub fn clear(&mut self) -> Result<(), String> {
        self.set_active(None);
        let Some(sender) = self.sender.as_ref() else {
            return Ok(());
        };
        let (reply_sender, reply_receiver) = mpsc::sync_channel(1);
        if sender
            .send(HudCommand::Clear {
                reply: reply_sender,
            })
            .is_err()
        {
            return Ok(());
        }
        reply_receiver
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "HUD clear timed out".to_string())?
    }

    pub fn shutdown(&mut self) {
        self.set_active(None);
        if let Some(sender) = self.sender.take() {
            let _ = sender.send(HudCommand::Shutdown);
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for HudService {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn clear_active(active: &Arc<Mutex<Option<ActiveHud>>>) {
    if let Ok(mut guard) = active.lock() {
        *guard = None;
    }
}

fn worker_loop(receiver: Receiver<HudCommand>, active: Arc<Mutex<Option<ActiveHud>>>) {
    let mut backend: Option<Box<dyn OverlayBackend>> = None;
    let mut model: Option<HudModel> = None;
    loop {
        let polling = model.as_ref().is_some_and(HudModel::is_visible);
        let timeout = if polling {
            Duration::from_millis(33)
        } else {
            Duration::from_secs(3600)
        };
        match receiver.recv_timeout(timeout) {
            Ok(HudCommand::Show { spec, reply }) => {
                if backend.is_none() {
                    match WindowsOverlay::new() {
                        Ok(overlay) => backend = Some(Box::new(overlay)),
                        Err(error) => {
                            let _ = reply.send(Err(error));
                            continue;
                        }
                    }
                }
                let label_size = label_size_for(&spec.label);
                let mut next_model = HudModel::new(spec, label_size);
                let hwnd = next_model.spec().hwnd;
                let window_bounds = crate::desktop::window_bounds(hwnd);
                let work_area = crate::desktop::work_area_for_window(hwnd);
                match next_model.tick(window_bounds, work_area) {
                    HudUpdate::Redraw(layout) => {
                        let shown = match backend.as_mut() {
                            Some(overlay) => overlay.show(&layout),
                            None => Err("HUD overlay is not available".to_string()),
                        };
                        match shown {
                            Ok(()) => {
                                model = Some(next_model);
                                let _ = reply.send(Ok(()));
                            }
                            Err(error) => {
                                let _ = reply.send(Err(error));
                            }
                        }
                    }
                    HudUpdate::Hidden(_) | HudUpdate::Unchanged => {
                        let _ = reply.send(Err("target window is not available".to_string()));
                    }
                }
            }
            Ok(HudCommand::Clear { reply }) => {
                if let Some(current) = model.as_mut() {
                    let _ = current.clear();
                }
                model = None;
                clear_active(&active);
                let result = match backend.as_mut() {
                    Some(overlay) => overlay.hide(),
                    None => Ok(()),
                };
                let _ = reply.send(result);
            }
            Ok(HudCommand::Shutdown) => {
                clear_active(&active);
                if let Some(overlay) = backend.as_mut() {
                    let _ = overlay.hide();
                }
                break;
            }
            Err(RecvTimeoutError::Timeout) => {
                let Some(current) = model.as_mut() else {
                    continue;
                };
                let hwnd = current.spec().hwnd;
                let window_bounds = crate::desktop::window_bounds(hwnd);
                let work_area = crate::desktop::work_area_for_window(hwnd);
                match current.tick(window_bounds, work_area) {
                    HudUpdate::Redraw(layout) => {
                        if let Some(overlay) = backend.as_mut() {
                            let _ = overlay.show(&layout);
                        }
                    }
                    HudUpdate::Hidden(reason) => {
                        if let Some(overlay) = backend.as_mut() {
                            let _ = overlay.hide();
                        }
                        if matches!(
                            reason,
                            HudHideReason::TargetLost | HudHideReason::WindowResized
                        ) {
                            model = None;
                            clear_active(&active);
                        }
                    }
                    HudUpdate::Unchanged => {}
                }
                if let Some(overlay) = backend.as_mut() {
                    overlay.pump();
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{ActiveHud, HudService};
    use crate::desktop::Rect;
    use crate::hud::geometry::HudSpec;

    fn spec() -> HudSpec {
        HudSpec {
            target_id: "window:1".to_string(),
            observation_id: "obs-1".to_string(),
            element_id: "el-1".to_string(),
            element_bounds: Rect::new(10, 10, 20, 20),
            window_bounds: Rect::new(0, 0, 200, 200),
            label: "Button".to_string(),
            hwnd: 1,
        }
    }

    #[test]
    fn clear_is_safe_without_an_active_worker() {
        let mut service = HudService::new();
        assert_eq!(service.active(), None);
        assert!(service.clear().is_ok());
        assert!(service.active().is_none());
    }

    #[test]
    fn show_reports_a_missing_target() {
        let mut service = HudService::new();
        let result = service.show(spec());
        assert!(result.is_err());
        assert!(service.active().is_none());
        service.shutdown();
    }

    #[test]
    fn active_hud_records_the_observation() {
        let active = ActiveHud {
            target_id: "window:1".to_string(),
            observation_id: "obs-1".to_string(),
            element_id: "el-1".to_string(),
        };
        assert_eq!(active.observation_id, "obs-1");
    }
}
