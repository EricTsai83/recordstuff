//! A window's thumbnail on Windows (plan 103, step 4): `PrintWindow` with `PW_RENDERFULLCONTENT` draws the window's
//! composed content into a 32-bit DIB whether or not other windows cover it, including windows whose content the GPU
//! draws (Chromium, UWP). GDI leaves the DIB's fourth byte unset, so the picture is taken as opaque; core::thumbnail
//! scales it down. A window that draws nothing for it (rare: some games and protected content) gives a black picture.

use std::ffi::c_void;

use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, GetDC, HGDIOBJ, ReleaseDC,
    SelectObject,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsWindow, PW_RENDERFULLCONTENT};

use super::CaptureError;
use crate::core::WINDOW_UNAVAILABLE;
use crate::core::thumbnail::{self, Layout, Thumbnail};

/// Larger than any display: a window claiming more is not pictured whole.
const MAX_SIDE: i32 = 16_384;

pub fn capture(window_id: u64, max_width: u32, max_height: u32) -> Result<Thumbnail, CaptureError> {
    // Physical pixels whatever this process's DPI awareness (review pass 1), as capture.rs `monitor` does: an unaware
    // thread's GetWindowRect is scaled, and a bitmap of that size would cut or shrink what PrintWindow draws.
    let previous = unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let picture = picture(window_id);
    // Only a null answer means the call failed: `is_invalid` also refuses -1, which is DPI_AWARENESS_CONTEXT_UNAWARE, a
    // context to restore (review pass 2).
    if !previous.0.is_null() {
        unsafe { SetThreadDpiAwarenessContext(previous) };
    }
    Ok(thumbnail::shrink(picture?, max_width, max_height))
}

fn picture(window_id: u64) -> Result<Thumbnail, CaptureError> {
    let hwnd = HWND(window_id as usize as *mut c_void);
    let gone = || CaptureError::new(WINDOW_UNAVAILABLE, format!("window {window_id} is not available (closed?)"));
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(gone());
    }
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.map_err(|_| gone())?;
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    if !(1..=MAX_SIDE).contains(&width) || !(1..=MAX_SIDE).contains(&height) {
        return Err(gone());
    }
    print(hwnd, width, height).ok_or_else(|| CaptureError::new("capture_start_failed", format!("window {window_id} could not be pictured")))
}

/// The window drawn into a top-down 32-bit DIB of `width`×`height`, every GDI object released whatever happens.
fn print(hwnd: HWND, width: i32, height: i32) -> Option<Thumbnail> {
    let screen = unsafe { GetDC(None) };
    if screen.is_invalid() {
        return None;
    }
    let dc = unsafe { CreateCompatibleDC(Some(screen)) };
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            // Negative: the first row is the top one.
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits: *mut c_void = std::ptr::null_mut();
    let picture =
        (!dc.is_invalid()).then(|| unsafe { CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) }.ok()).flatten().and_then(|bitmap| {
            let previous = unsafe { SelectObject(dc, HGDIOBJ(bitmap.0)) };
            let printed = unsafe { PrintWindow(hwnd, dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)) }.as_bool();
            let row = width as usize * 4;
            // GDI may still be batching the drawing: flushed before the bits are read (review pass 1).
            let flushed = printed && unsafe { GdiFlush() }.as_bool();
            let picture = (flushed && !bits.is_null()).then(|| {
                let pixels = unsafe { std::slice::from_raw_parts(bits as *const u8, row * height as usize) };
                thumbnail::pack(pixels, width as u32, height as u32, row, Layout::BGRX)
            });
            unsafe {
                SelectObject(dc, previous);
                let _ = DeleteObject(HGDIOBJ(bitmap.0));
            }
            picture.flatten()
        });
    unsafe {
        if !dc.is_invalid() {
            let _ = DeleteDC(dc);
        }
        ReleaseDC(None, screen);
    }
    picture
}
