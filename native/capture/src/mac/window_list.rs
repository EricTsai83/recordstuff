//! The windows on screen a person can pick to record (plan 103, step 3), front to back. The window server's list
//! (`CGWindowListCopyWindowInfo`, about 40 ms for some 350 windows; step 0) gives the order, level, opacity, owner and
//! frame in points with a top-left origin on the main display, which are Electron's screen coordinates; AppKit gives
//! each owner's bundle ID, name and location. core::window_list keeps the real windows.

use std::ffi::c_void;
use std::ptr::NonNull;

use objc2_app_kit::NSRunningApplication;
use objc2_core_foundation::{CFArray, CFDictionary, CFNumber, CFRetained, CFString, CFType};

use crate::core::window_list::{Candidate, Frame, ListedWindow, pick};

/// kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements: a minimized or hidden window is not listed.
const ON_SCREEN_WITHOUT_DESKTOP: u32 = 1 | 16;

pub fn list() -> Vec<ListedWindow> {
    super::content::window_server();
    pick(candidates(), app)
}

/// Whether window `id` is still open: the source a person chose is followed while it is (2026-12-03, the maintainer's
/// decision on issue #53). A window on screen or on another Space is; a minimized one or one whose app is hidden is, as
/// long as the window server keeps it. Some apps only order a window out when it is closed and keep it a while (TextEdit,
/// 2026-12-03): one neither on screen nor among its app's Accessibility windows is closed, which only RecordStuff
/// allowed to use Accessibility can tell; without it, such a window counts as open until its app lets it go.
///
/// With `pid`, the window must still belong to that process (issue #53): a window number another window took after the
/// chosen one closed is not the chosen window. The window server numbers windows afresh, so this rarely bites on macOS,
/// but it costs one query of the description already asked for.
pub fn exists(id: u64, pid: Option<i32>) -> bool {
    let Ok(id) = u32::try_from(id) else { return false };
    if let Some(pid) = pid
        && super::raise::kept_owner(id) != Some(pid)
    {
        return false;
    }
    super::window_watch::window_exists(id) && (super::window_watch::window_on_screen(id) || super::raise::among_app_windows(id) != Some(false))
}

fn candidates() -> Vec<Candidate> {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> *const c_void;
    }
    let Some(raw) = NonNull::new(unsafe { CGWindowListCopyWindowInfo(ON_SCREEN_WITHOUT_DESKTOP, 0) } as *mut CFArray) else {
        return Vec::new();
    };
    let windows: CFRetained<CFArray> = unsafe { CFRetained::from_raw(raw) };
    let windows = unsafe { windows.cast_unchecked::<CFType>() };
    windows
        .iter()
        .filter_map(|entry| {
            let entry = entry.downcast::<CFDictionary>().ok()?;
            let entry = unsafe { entry.cast_unchecked::<CFString, CFType>() };
            let get = |key: &'static str| entry.get(&CFString::from_static_str(key));
            let number = |key: &'static str| get(key)?.downcast::<CFNumber>().ok()?.as_f64();
            let text = |key: &'static str| get(key).and_then(|value| value.downcast::<CFString>().ok()).map(|value| value.to_string()).unwrap_or_default();
            let bounds = get("kCGWindowBounds")?.downcast::<CFDictionary>().ok()?;
            let bounds = unsafe { bounds.cast_unchecked::<CFString, CFType>() };
            let side = |key: &'static str| bounds.get(&CFString::from_static_str(key))?.downcast::<CFNumber>().ok()?.as_f64();
            Some(Candidate {
                id: number("kCGWindowNumber")? as u64,
                pid: number("kCGWindowOwnerPID")? as i32,
                layer: number("kCGWindowLayer")? as i64,
                alpha: number("kCGWindowAlpha").unwrap_or(1.0),
                // Asked for windows on screen only; the key is absent for those that are not.
                on_screen: get("kCGWindowIsOnscreen")
                    .and_then(|value| value.downcast::<objc2_core_foundation::CFBoolean>().ok())
                    .is_none_or(|value| value.as_bool()),
                title: text("kCGWindowName"),
                frame: Frame { x: side("X")?, y: side("Y")?, width: side("Width")?, height: side("Height")? },
            })
        })
        .collect()
}

/// The owner's bundle ID (its executable's path when it has none), name and location.
fn app(pid: i32) -> Option<(String, String, String)> {
    let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?;
    let location = app.bundleURL().or_else(|| app.executableURL()).and_then(|url| url.path()).map(|path| path.to_string()).unwrap_or_default();
    let id = app.bundleIdentifier().map(|id| id.to_string()).filter(|id| !id.is_empty()).unwrap_or_else(|| location.clone());
    if id.is_empty() {
        return None;
    }
    let name = app.localizedName().map(|name| name.to_string()).unwrap_or_default();
    Some((id, name, location))
}

/// The windows on this Mac now (plan 103, step 3): `cargo test --lib -- --ignored --nocapture mac::window_list`. Ignored
/// by default, since it needs a desktop session; only reads the window server's list, so it takes no control.
#[cfg(test)]
mod live_tests {
    #[test]
    #[ignore = "reads this Mac's windows; needs a desktop session"]
    fn lists_the_windows_on_screen_front_to_back() {
        let began = std::time::Instant::now();
        let windows = super::list();
        println!("{} windows in {:?}", windows.len(), began.elapsed());
        for window in &windows {
            println!("  {:>2} {:>6} {} — {:?} {:?}", window.order, window.id, window.app_name, window.title, window.frame);
        }
        assert!(!windows.is_empty(), "a desktop session shows at least one app window");
        assert!(windows.iter().enumerate().all(|(index, window)| window.order as usize == index));
        assert!(windows.iter().all(|window| !window.app_id.is_empty() && window.frame.width >= 100.0 && window.frame.height >= 60.0));
    }
}
