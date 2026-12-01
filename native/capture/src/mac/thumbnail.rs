//! A window's thumbnail on macOS (plan 103, step 4): ScreenCaptureKit's screenshot of that one window from macOS 14,
//! covered or not (step 0: about 0.3 s a window, no faster in parallel, so main asks one at a time); on macOS 13, which
//! has no screenshot manager, the window server's picture of the window (`CGWindowListCreateImage`, deprecated from 14
//! and so used only there). Either way the CGImage's pixels are read as they are and core::thumbnail fits them.

use std::ffi::c_void;
use std::sync::mpsc::channel;
use std::time::Duration;

use block2::RcBlock;
use objc2::AnyThread;
use objc2::runtime::AnyClass;
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::CGImage;
use objc2_foundation::NSError;
use objc2_screen_capture_kit::{SCContentFilter, SCScreenshotManager, SCStreamConfiguration};

use super::CaptureError;
use super::content;
use crate::core::thumbnail::{self, Layout, Thumbnail};

const SCREENSHOT_TIMEOUT: Duration = Duration::from_secs(5);
/// kCVPixelFormatType_32BGRA.
const BGRA: u32 = u32::from_be_bytes(*b"BGRA");

pub fn capture(window_id: u64, max_width: u32, max_height: u32) -> Result<Thumbnail, CaptureError> {
    content::window_server();
    let picture =
        if AnyClass::get(c"SCScreenshotManager").is_some() { screenshot(window_id, max_width, max_height)? } else { window_server_picture(window_id)? };
    Ok(thumbnail::shrink(picture, max_width, max_height))
}

fn failed(detail: impl Into<String>) -> CaptureError {
    CaptureError::new("capture_start_failed", detail)
}

/// macOS 14 and later: the window alone, at the thumbnail's size, without the cursor or its shadow.
fn screenshot(window_id: u64, max_width: u32, max_height: u32) -> Result<Thumbnail, CaptureError> {
    let shareable = content::shareable_content()?;
    let window = content::find_window(&shareable, window_id)?;
    let filter = unsafe { SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), &window) };
    let rect = unsafe { filter.contentRect() };
    let scale = f64::from(unsafe { filter.pointPixelScale() });
    let (width, height) = thumbnail::fit(rect.size.width * scale, rect.size.height * scale, max_width, max_height);
    let config = unsafe { SCStreamConfiguration::new() };
    unsafe {
        config.setWidth(width as usize);
        config.setHeight(height as usize);
        config.setPixelFormat(BGRA);
        config.setShowsCursor(false);
        config.setIgnoreShadowsSingleWindow(true);
    }
    let (sender, receiver) = channel::<Result<Thumbnail, CaptureError>>();
    // Read on ScreenCaptureKit's queue, while the image is alive; only the pixels cross threads.
    let block = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
        let result = match unsafe { image.as_ref() } {
            Some(image) => read(image as *const CGImage as *const c_void),
            None => Err(match unsafe { error.as_ref() } {
                Some(error) => failed(format!("screenshot of window {window_id}: {}", error.localizedDescription())),
                None => failed(format!("screenshot of window {window_id}: no picture and no error")),
            }),
        };
        let _ = sender.send(result);
    });
    unsafe { SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(&filter, &config, Some(&block)) };
    receiver.recv_timeout(SCREENSHOT_TIMEOUT).unwrap_or_else(|_| Err(failed(format!("the screenshot of window {window_id} did not arrive within 5 s"))))
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGWindowListCreateImage(bounds: CGRect, option: u32, window: u32, image_option: u32) -> *const c_void;
    fn CGImageGetWidth(image: *const c_void) -> usize;
    fn CGImageGetHeight(image: *const c_void) -> usize;
    fn CGImageGetBitsPerPixel(image: *const c_void) -> usize;
    fn CGImageGetBytesPerRow(image: *const c_void) -> usize;
    fn CGImageGetBitmapInfo(image: *const c_void) -> u32;
    fn CGImageGetDataProvider(image: *const c_void) -> *const c_void;
    fn CGDataProviderCopyData(provider: *const c_void) -> *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFDataGetBytePtr(data: *const c_void) -> *const u8;
    fn CFDataGetLength(data: *const c_void) -> isize;
    fn CFRelease(object: *const c_void);
}

/// macOS 13: the window server's picture of the window at its nominal resolution, its frame left out. The window must
/// be on screen; a covered window shows what covers it, which only 13 has to accept.
fn window_server_picture(window_id: u64) -> Result<Thumbnail, CaptureError> {
    /// kCGWindowListOptionIncludingWindow; kCGWindowImageBoundsIgnoreFraming | kCGWindowImageNominalResolution.
    const INCLUDING_WINDOW: u32 = 8;
    const IGNORE_FRAMING_NOMINAL: u32 = 1 | 16;
    // CGRectNull: the window's own bounds.
    let null = CGRect { origin: CGPoint { x: f64::INFINITY, y: f64::INFINITY }, size: CGSize { width: 0.0, height: 0.0 } };
    let id = u32::try_from(window_id).map_err(|_| CaptureError::new(crate::core::WINDOW_UNAVAILABLE, format!("window {window_id} is not a window id")))?;
    let image = unsafe { CGWindowListCreateImage(null, INCLUDING_WINDOW, id, IGNORE_FRAMING_NOMINAL) };
    if image.is_null() {
        return Err(CaptureError::new(crate::core::WINDOW_UNAVAILABLE, format!("window {window_id} gave no picture (closed?)")));
    }
    let result = read(image);
    unsafe { CFRelease(image) };
    result
}

/// A CGImage's pixels, which must be 32 bits each, in BGRA.
fn read(image: *const c_void) -> Result<Thumbnail, CaptureError> {
    let (width, height) = unsafe { (CGImageGetWidth(image), CGImageGetHeight(image)) };
    let bits = unsafe { CGImageGetBitsPerPixel(image) };
    let layout = layout(unsafe { CGImageGetBitmapInfo(image) }).filter(|_| bits == 32);
    let Some(layout) = layout else {
        return Err(failed(format!("a window picture of {bits} bits a pixel, bitmap info {:#x}", unsafe { CGImageGetBitmapInfo(image) })));
    };
    let data = unsafe { CGDataProviderCopyData(CGImageGetDataProvider(image)) };
    if data.is_null() {
        return Err(failed("a window picture with no pixels"));
    }
    let bytes = unsafe { std::slice::from_raw_parts(CFDataGetBytePtr(data), CFDataGetLength(data).max(0) as usize) };
    let packed = thumbnail::pack(bytes, width as u32, height as u32, unsafe { CGImageGetBytesPerRow(image) }, layout);
    unsafe { CFRelease(data) };
    packed.ok_or_else(|| failed(format!("a window picture of {width}×{height} with fewer bytes than its rows")))
}

/// Where each channel sits in memory for a 32-bit CGImage's bitmap info: the alpha's place (first or last, or none)
/// and the byte order (little-endian 32-bit reverses the four bytes).
fn layout(info: u32) -> Option<Layout> {
    const ALPHA_MASK: u32 = 0x1f;
    const ORDER_MASK: u32 = 0x7000;
    const ORDER_32_LITTLE: u32 = 2 << 12;
    const ORDER_32_BIG: u32 = 4 << 12;
    // CGImageAlphaInfo: 1 premultiplied last, 2 premultiplied first, 3 last, 4 first, 5 none skip last, 6 none skip first.
    let alpha = info & ALPHA_MASK;
    let (first, opaque) = match alpha {
        1 | 3 => (false, false),
        2 | 4 => (true, false),
        5 => (false, true),
        6 => (true, true),
        _ => return None,
    };
    // In the image's own order: A R G B when the alpha is first, R G B A when last.
    let (a, r, g, b) = if first { (0, 1, 2, 3) } else { (3, 0, 1, 2) };
    let flip = |index: usize| 3 - index;
    let (a, r, g, b) = match info & ORDER_MASK {
        ORDER_32_LITTLE => (flip(a), flip(r), flip(g), flip(b)),
        0 | ORDER_32_BIG => (a, r, g, b),
        _ => return None,
    };
    Some(Layout { b, g, r, a: (!opaque).then_some(a) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_channel_order_from_the_bitmap_info() {
        // Premultiplied first, 32-bit little-endian: B G R A in memory, the screenshot's usual layout.
        assert_eq!(layout(2 | (2 << 12)), Some(Layout::BGRA));
        // Premultiplied last in the default (big-endian) order: R G B A.
        assert_eq!(layout(1), Some(Layout { r: 0, g: 1, b: 2, a: Some(3) }));
        // None skip first, little-endian: B G R and an unused byte.
        assert_eq!(layout(6 | (2 << 12)), Some(Layout::BGRX));
        // No alpha byte at all (24-bit), or a 16-bit order: not read.
        assert_eq!(layout(0), None);
        assert_eq!(layout(2 | (1 << 12)), None);
    }

    /// A thumbnail of the frontmost window: `cargo test --lib -- --ignored --nocapture mac::thumbnail`. Ignored by
    /// default, since it needs a desktop session and the screen recording permission; takes no control.
    #[test]
    #[ignore = "pictures this Mac's frontmost window; needs a desktop session and screen recording"]
    fn takes_a_thumbnail_of_the_frontmost_window() {
        let window = super::super::window_list::list().into_iter().next().expect("a desktop session shows a window");
        let began = std::time::Instant::now();
        let picture = capture(window.id, 320, 200).expect("the frontmost window can be pictured");
        println!("{} — {:?}: {}×{} in {:?}", window.app_name, window.title, picture.width, picture.height, began.elapsed());
        assert!(picture.width <= 320 && picture.height <= 200 && picture.width.max(picture.height) >= 100);
        assert_eq!(picture.bgra.len(), (picture.width * picture.height * 4) as usize);
        assert!(picture.bgra.as_chunks::<4>().0.iter().any(|pixel| pixel[..3] != [0, 0, 0]), "the picture is not all black");
    }
}
