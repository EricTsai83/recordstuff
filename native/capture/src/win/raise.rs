//! Bringing a recorded window to the front on Windows (plan 103, D6 and D10): restored when minimized, then put at the
//! top of the z-order and, where Windows lets this process, made the foreground window. Windows refuses the foreground
//! to a process the person did not just use, so the window may only come to the top of the others; the recording
//! itself does not depend on it, since a window's capture is never covered. Every call is asynchronous towards the
//! window's own thread (review pass 1 of step 5a): an app that hangs must never hang the session's process.

use std::ffi::c_void;

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    HWND_TOP, IsIconic, IsWindow, SW_RESTORE, SWP_ASYNCWINDOWPOS, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SetForegroundWindow, SetWindowPos, ShowWindowAsync,
};

use super::CaptureError;
use crate::core::WINDOW_UNAVAILABLE;

/// Raises the window; true when it also became the foreground window.
pub fn raise(window_id: u64) -> Result<bool, CaptureError> {
    let hwnd = HWND(window_id as usize as *mut c_void);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(CaptureError::new(WINDOW_UNAVAILABLE, format!("window {window_id} is not available (closed?)")));
    }
    if unsafe { IsIconic(hwnd) }.as_bool() {
        let _ = unsafe { ShowWindowAsync(hwnd, SW_RESTORE) };
    }
    let _ = unsafe { SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS) };
    Ok(unsafe { SetForegroundWindow(hwnd) }.as_bool())
}
