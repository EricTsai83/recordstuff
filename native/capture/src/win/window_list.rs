//! The windows on screen a person can pick to record (plan 103, step 3), front to back. `EnumWindows` lists top-level
//! windows in z-order; a window counts when it is visible, not minimized, not cloaked (a suspended UWP app or one on
//! another virtual desktop), owned by no other window, not a tool window, titled, not the shell's desktop or taskbar,
//! and on some display. An always-on-top window is not at the normal level, and a layered window drawn fully
//! transparent is invisible, as on macOS (review pass 1). Its frame is DWM's extended frame bounds in physical pixels, which main converts to Electron's coordinates.
//! core::window_list then applies the size rule shared with macOS.

use std::path::Path;

use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::{MONITOR_DEFAULTTONULL, MonitorFromRect};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, GW_OWNER, GWL_EXSTYLE, GetClassNameW, GetLayeredWindowAttributes, GetWindow, GetWindowLongW, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, LAYERED_WINDOW_ATTRIBUTES_FLAGS, LWA_ALPHA, WS_EX_LAYERED, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST,
};
use windows::core::{BOOL, PCWSTR, PWSTR, w};

use crate::core::window_list::{Candidate, Frame, ListedWindow, pick};

/// The shell's own top-level windows: the desktop and the taskbars.
const SHELL_CLASSES: [&str; 4] = ["Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd"];

/// Whether window `id` is still open, minimized or not: the source a person chose is followed while it is (2026-12-03,
/// the maintainer's decision). Some apps only hide a window when it is closed and keep it to show again (2026-12-05,
/// issue #53, as TextEdit orders one out on macOS): a hidden window is closed, while a minimized one stays visible to
/// `IsWindowVisible` and one on another virtual desktop is only cloaked, so both stay open. With `pid`, it must still
/// belong to that process, as the window list named it (`window_pid`): Windows reuses a closed window's handle for a
/// later window, possibly another app's.
pub fn exists(id: u64, pid: Option<i32>) -> bool {
    let hwnd = HWND(id as usize as *mut std::ffi::c_void);
    unsafe { IsWindow(Some(hwnd)) }.as_bool() && unsafe { IsWindowVisible(hwnd) }.as_bool() && pid.is_none_or(|pid| window_pid(hwnd) == Some(pid as u32))
}

/// The process a window's content belongs to, as listings name it: its owner's, or for a UWP app's frame, which
/// ApplicationFrameHost.exe owns, its CoreWindow's (issue #61, review S1). None for a frame whose app is not found yet.
fn window_pid(hwnd: HWND) -> Option<u32> {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    let mut class = [0u16; 64];
    let length = unsafe { GetClassNameW(hwnd, &mut class) } as usize;
    if String::from_utf16_lossy(&class[..length]) != "ApplicationFrameWindow" {
        return (pid != 0).then_some(pid);
    }
    let content = unsafe { FindWindowExW(Some(hwnd), None, w!("Windows.UI.Core.CoreWindow"), PCWSTR::null()) }.ok()?;
    if content.is_invalid() {
        return None;
    }
    let mut app_pid = 0u32;
    unsafe { GetWindowThreadProcessId(content, Some(&mut app_pid)) };
    (app_pid != 0).then_some(app_pid)
}

pub fn list() -> Vec<ListedWindow> {
    let mut found: Vec<HWND> = Vec::new();
    unsafe extern "system" fn each(hwnd: HWND, found: LPARAM) -> BOOL {
        unsafe { &mut *(found.0 as *mut Vec<HWND>) }.push(hwnd);
        BOOL(1)
    }
    let _ = unsafe { EnumWindows(Some(each), LPARAM(&mut found as *mut Vec<HWND> as isize)) };
    pick(found.into_iter().filter_map(candidate).collect(), app)
}

fn candidate(hwnd: HWND) -> Option<Candidate> {
    if !unsafe { IsWindowVisible(hwnd) }.as_bool() || unsafe { IsIconic(hwnd) }.as_bool() {
        return None;
    }
    if unsafe { GetWindow(hwnd, GW_OWNER) }.is_ok_and(|owner| !owner.is_invalid()) {
        return None;
    }
    let style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    if style & WS_EX_TOOLWINDOW.0 != 0 {
        return None;
    }
    let mut cloaked = 0u32;
    let asked = unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, size_of::<u32>() as u32) };
    if asked.is_ok() && cloaked != 0 {
        return None;
    }
    let mut class = [0u16; 64];
    let length = unsafe { GetClassNameW(hwnd, &mut class) } as usize;
    let class = String::from_utf16_lossy(&class[..length]);
    if SHELL_CLASSES.contains(&class.as_str()) {
        return None;
    }
    let title = title(hwnd);
    if title.is_empty() {
        return None;
    }
    let mut rect = RECT::default();
    unsafe { DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut rect as *mut RECT as *mut _, size_of::<RECT>() as u32) }.ok()?;
    // A window wholly off every display is not on screen; one covered or partly off still is.
    let on_screen = !unsafe { MonitorFromRect(&rect, MONITOR_DEFAULTTONULL) }.is_invalid();
    // A UWP app's frame belongs to ApplicationFrameHost.exe, its content and sound to the app's own process, the
    // frame's CoreWindow (issue #61, review S1: a window records its app's sound alone, which process loopback takes by
    // that process). The frame stays the window recorded and raised.
    // A frame whose app is not found yet is left out until it is (review round 2): listed under the host, its recording
    // would take the host's silence, and its process would change under a window already chosen.
    let pid = window_pid(hwnd)?;
    Some(Candidate {
        id: hwnd.0 as usize as u64,
        pid: pid as i32,
        // The topmost band is above the normal level, as macOS's floating windows are.
        layer: if style & WS_EX_TOPMOST.0 != 0 { 3 } else { 0 },
        alpha: alpha(hwnd, style),
        on_screen,
        title,
        frame: Frame { x: f64::from(rect.left), y: f64::from(rect.top), width: f64::from(rect.right - rect.left), height: f64::from(rect.bottom - rect.top) },
    })
}

/// A layered window's own opacity, 0 to 1; any other window draws opaque.
fn alpha(hwnd: HWND, style: u32) -> f64 {
    if style & WS_EX_LAYERED.0 == 0 {
        return 1.0;
    }
    let mut alpha = 255u8;
    let mut flags = LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
    let read = unsafe { GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)) };
    if read.is_ok() && flags.0 & LWA_ALPHA.0 != 0 { f64::from(alpha) / 255.0 } else { 1.0 }
}

fn title(hwnd: HWND) -> String {
    let length = unsafe { GetWindowTextLengthW(hwnd) };
    if length <= 0 {
        return String::new();
    }
    let mut text = vec![0u16; length as usize + 1];
    let copied = unsafe { GetWindowTextW(hwnd, &mut text) } as usize;
    String::from_utf16_lossy(&text[..copied])
}

/// The owner's executable path (its id and location) and its name: the file description, else the file name.
fn app(pid: i32) -> Option<(String, String, String)> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid as u32) }.ok()?;
    let mut path = vec![0u16; 32_768];
    let mut length = path.len() as u32;
    let read = unsafe { QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut length) };
    let _ = unsafe { CloseHandle(process) };
    read.ok()?;
    let path = String::from_utf16_lossy(&path[..length as usize]);
    let name = description(&path).unwrap_or_else(|| Path::new(&path).file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default());
    Some((path.clone(), name, path))
}

/// The executable's FileDescription in its first language, as Explorer and Task Manager name the app.
fn description(path: &str) -> Option<String> {
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(wide.as_ptr()), None) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    unsafe { GetFileVersionInfoW(PCWSTR(wide.as_ptr()), None, size, data.as_mut_ptr() as *mut _) }.ok()?;
    let mut translations: *mut core::ffi::c_void = std::ptr::null_mut();
    let mut bytes = 0u32;
    if !unsafe { VerQueryValueW(data.as_ptr() as *const _, w!("\\VarFileInfo\\Translation"), &mut translations, &mut bytes) }.as_bool() || bytes < 4 {
        return None;
    }
    let [language, codepage] = unsafe { *(translations as *const [u16; 2]) };
    let key: Vec<u16> = format!("\\StringFileInfo\\{language:04x}{codepage:04x}\\FileDescription").encode_utf16().chain(std::iter::once(0)).collect();
    let mut value: *mut core::ffi::c_void = std::ptr::null_mut();
    let mut chars = 0u32;
    if !unsafe { VerQueryValueW(data.as_ptr() as *const _, PCWSTR(key.as_ptr()), &mut value, &mut chars) }.as_bool() || chars == 0 {
        return None;
    }
    let text = unsafe { std::slice::from_raw_parts(value as *const u16, chars as usize) };
    let text = String::from_utf16_lossy(text).trim_end_matches('\0').trim().to_string();
    (!text.is_empty()).then_some(text)
}
