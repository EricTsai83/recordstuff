//! A window resized while it is recorded, fitted into the recording's fixed size (plan 103, D13). ScreenCaptureKit
//! scales a window filter's picture in proportion but puts it at the frame's top-left (step 0, 2026-11-30), so the
//! window's size is read from each frame (its content rectangle over its content scale) and, when it changes, the
//! stream's destination rectangle is moved to the centered fit (`letterbox`).

use std::ffi::c_void;
use std::sync::Mutex;

use block2::RcBlock;
use objc2::Message;
use objc2_core_foundation::{CFDictionary, CFNumber, CFString, CFType, CGPoint, CGRect, CGSize};
use objc2_core_media::CMSampleBuffer;
use objc2_foundation::NSError;
use objc2_screen_capture_kit::{SCStream, SCStreamConfiguration, SCStreamFrameInfoContentRect, SCStreamFrameInfoContentScale};

use super::Unsent;
use super::content::describe;
use crate::core::letterbox::{Placement, letterbox};

pub struct WindowFit {
    config: Unsent<SCStreamConfiguration>,
    stream: Mutex<Option<Unsent<SCStream>>>,
    width: u32,
    height: u32,
    placed: Mutex<Placement>,
}

impl WindowFit {
    /// For a stream made with `config` at `width` by `height`, which the window fills at the start.
    pub fn new(config: &SCStreamConfiguration, width: u32, height: u32) -> Self {
        Self { config: Unsent(config.retain()), stream: Mutex::new(None), width, height, placed: Mutex::new(Placement { x: 0, y: 0, width, height }) }
    }

    /// The stream to move the picture in, once made.
    pub fn attach(&self, stream: &SCStream) {
        *self.stream.lock().unwrap() = Some(Unsent(stream.retain()));
    }

    /// Lets go of the stream, which holds this fit through its output: before the stream stops.
    pub fn detach(&self) {
        self.stream.lock().unwrap().take();
    }

    /// A complete frame: when the window's size no longer fits where the picture is placed, the placement moves.
    pub fn frame(&self, sample: &CMSampleBuffer) {
        let Some(size) = (unsafe { window_size(sample) }) else { return };
        let placed = letterbox(size, self.width, self.height);
        {
            let mut current = self.placed.lock().unwrap();
            if *current == placed {
                return;
            }
            *current = placed;
        }
        let guard = self.stream.lock().unwrap();
        let Some(stream) = guard.as_ref() else { return };
        let rect = CGRect::new(CGPoint::new(f64::from(placed.x), f64::from(placed.y)), CGSize::new(f64::from(placed.width), f64::from(placed.height)));
        unsafe { self.config.0.setDestinationRect(rect) };
        let block = RcBlock::new(|error: *mut NSError| {
            if let Some(error) = unsafe { error.as_ref() } {
                eprintln!("capture: the window's new size could not be fitted: {}", describe(error));
            }
        });
        unsafe { stream.0.updateConfiguration_completionHandler(&self.config.0, Some(&block)) };
        eprintln!("capture: the window is now {:.0}x{:.0}, placed at {},{} {}x{}", size.0, size.1, placed.x, placed.y, placed.width, placed.height);
    }
}

/// The window's size in points, from a frame's content rectangle (where its picture lies, scaled) and content scale.
unsafe fn window_size(sample: &CMSampleBuffer) -> Option<(f64, f64)> {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGRectMakeWithDictionaryRepresentation(dict: *const c_void, rect: *mut CGRect) -> bool;
    }
    let attachments = unsafe { sample.sample_attachments_array(false) }?;
    let first = unsafe { attachments.cast_unchecked::<CFType>() }.get(0)?;
    let dictionary = first.downcast::<CFDictionary>().ok()?;
    let dictionary = unsafe { dictionary.cast_unchecked::<CFString, CFType>() };
    // SCStreamFrameInfo keys are NSStrings, toll-free bridged to CFString.
    let key = |info: &objc2_screen_capture_kit::SCStreamFrameInfo| -> &CFString { unsafe { &*(info as *const _ as *const CFString) } };
    let scale = dictionary.get(key(unsafe { SCStreamFrameInfoContentScale }))?.downcast::<CFNumber>().ok()?.as_f64()?;
    let rect_value = dictionary.get(key(unsafe { SCStreamFrameInfoContentRect }))?;
    let mut rect = CGRect::default();
    if !unsafe { CGRectMakeWithDictionaryRepresentation((&*rect_value as *const CFType).cast(), &mut rect) } || scale <= 0.0 {
        return None;
    }
    Some((rect.size.width / scale, rect.size.height / scale))
}
