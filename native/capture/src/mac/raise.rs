//! Raising the recorded window itself on macOS (2026-12-02, the maintainer's choice after plan 103), while **Bring the
//! recorded window to the front** is on and RecordStuff may use Accessibility. Main still activates the window's app
//! through Launch Services, which needs no permission but leaves the app's own last-used window in front; this finds the
//! window among its app's Accessibility windows by its window number and makes it the app's main window, raised above
//! the app's others, as Cap's Focus mode does.
//!
//! A window's number is matched by `_AXUIElementGetWindow`, which Apple does not document but which window managers and
//! recorders (Cap, Rectangle, AltTab, yabai) have used for years; without it, or when the window is not among the
//! app's, nothing is raised and the app stays activated as before. Accessibility asks the window's app over IPC, so
//! each call waits at most `TIMEOUT_SECONDS`, set on the app and on each of its windows, and the caller runs this off
//! the session's JavaScript thread: an app that hangs must never hang the session's process.

use std::ffi::c_void;
use std::ptr::NonNull;

use objc2_core_foundation::{CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};

use super::CaptureError;
use crate::core::WINDOW_UNAVAILABLE;

/// RecordStuff is not in System Settings → Privacy & Security → Accessibility, or is there but turned off.
pub const ACCESSIBILITY_NOT_ALLOWED: &str = "accessibility_not_allowed";

/// How long one Accessibility call waits for the window's app.
const TIMEOUT_SECONDS: f32 = 0.5;

/// kCGWindowListOptionIncludingWindow: only the window named.
const ONE_WINDOW: u32 = 8;

type AxError = i32;
const AX_SUCCESS: AxError = 0;

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> u8;
    fn AXUIElementCreateApplication(pid: i32) -> *mut CFType;
    fn AXUIElementSetMessagingTimeout(element: &CFType, seconds: f32) -> AxError;
    fn AXUIElementCopyAttributeValue(element: &CFType, attribute: &CFString, value: *mut *mut CFType) -> AxError;
    fn AXUIElementSetAttributeValue(element: &CFType, attribute: &CFString, value: &CFType) -> AxError;
    fn AXUIElementPerformAction(element: &CFType, action: &CFString) -> AxError;
    fn _AXUIElementGetWindow(element: &CFType, window: *mut u32) -> AxError;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> *const c_void;
}

/// Whether this process may use Accessibility; asks nothing.
pub fn allowed() -> bool {
    unsafe { AXIsProcessTrusted() != 0 }
}

/// Raises the window above its app's others and makes it the app's main window, its app frontmost; true when the
/// window was found among its app's and raised. Rejects with `accessibility_not_allowed` without the permission and
/// with `window_unavailable` when the window is gone.
pub fn raise(window_id: u64) -> Result<bool, CaptureError> {
    if !allowed() {
        return Err(CaptureError::new(ACCESSIBILITY_NOT_ALLOWED, "RecordStuff may not use Accessibility".to_string()));
    }
    let gone = || CaptureError::new(WINDOW_UNAVAILABLE, format!("window {window_id} is not available (closed?)"));
    let number = u32::try_from(window_id).map_err(|_| gone())?;
    let pid = owner(number).ok_or_else(gone)?;
    let Some(app) = NonNull::new(unsafe { AXUIElementCreateApplication(pid) }).map(|raw| unsafe { CFRetained::from_raw(raw) }) else {
        return Ok(false);
    };
    unsafe { AXUIElementSetMessagingTimeout(&app, TIMEOUT_SECONDS) };
    let Some(windows) = copy(&app, "AXWindows").and_then(|value| value.downcast::<CFArray>().ok()) else {
        return Ok(false);
    };
    let windows = unsafe { windows.cast_unchecked::<CFType>() };
    let Some(window) = windows.iter().find(|window| {
        // A timeout set on an element covers that element only (review pass 1): each window gets its own before it is
        // asked anything, so an app that stops answering after listing them holds this no longer than the app did.
        unsafe { AXUIElementSetMessagingTimeout(window, TIMEOUT_SECONDS) };
        let mut found = 0u32;
        let status = unsafe { _AXUIElementGetWindow(window, &mut found) };
        status == AX_SUCCESS && found == number
    }) else {
        return Ok(false);
    };
    let yes: &CFType = CFBoolean::new(true);
    unsafe {
        AXUIElementSetAttributeValue(&app, &CFString::from_static_str("AXFrontmost"), yes);
        AXUIElementSetAttributeValue(&window, &CFString::from_static_str("AXMain"), yes);
        Ok(AXUIElementPerformAction(&window, &CFString::from_static_str("AXRaise")) == AX_SUCCESS)
    }
}

/// The process that owns the window, from the window server.
fn owner(window: u32) -> Option<i32> {
    let list = NonNull::new(unsafe { CGWindowListCopyWindowInfo(ONE_WINDOW, window) } as *mut CFArray)?;
    let list: CFRetained<CFArray> = unsafe { CFRetained::from_raw(list) };
    let list = unsafe { list.cast_unchecked::<CFType>() };
    let entry = list.iter().next()?.downcast::<CFDictionary>().ok()?;
    let entry = unsafe { entry.cast_unchecked::<CFString, CFType>() };
    let pid = entry.get(&CFString::from_static_str("kCGWindowOwnerPID"))?.downcast::<CFNumber>().ok()?.as_i32()?;
    Some(pid)
}

/// One attribute's value, or none when the app does not answer in time or has none.
fn copy(element: &CFType, attribute: &'static str) -> Option<CFRetained<CFType>> {
    let mut value: *mut CFType = std::ptr::null_mut();
    let status = unsafe { AXUIElementCopyAttributeValue(element, &CFString::from_static_str(attribute), &mut value) };
    let value = NonNull::new(value).map(|raw| unsafe { CFRetained::from_raw(raw) });
    if status == AX_SUCCESS { value } else { None }
}

/// The front window on this Mac raised again: `cargo test --lib -- --ignored --nocapture mac::raise`. Ignored by
/// default, since it needs a desktop session and Accessibility for the test binary's terminal; it raises the window
/// already in front, so nothing on screen moves.
#[cfg(test)]
mod live_tests {
    #[test]
    #[ignore = "needs a desktop session and Accessibility"]
    fn raises_the_front_window() {
        let front = super::super::window_list::list().into_iter().next().expect("a window on screen");
        if !super::allowed() {
            assert_eq!(super::raise(front.id).unwrap_err().code, super::ACCESSIBILITY_NOT_ALLOWED);
            println!("not allowed: refused as expected");
            return;
        }
        println!("raised {} {:?}: {:?}", front.app_name, front.title, super::raise(front.id));
    }
}
