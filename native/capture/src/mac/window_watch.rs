//! Whether the window being recorded still exists (plan 103). ScreenCaptureKit tells nothing when a window filter's
//! window closes: the stream stays alive and only stops sending frames, exactly as while the window is minimized
//! (step 0, 2026-11-30; Cap watches the same way). The window server still has a minimized, hidden or off-Space
//! window, and drops a closed one or one whose app quit, so it is asked once a second and two misses in a row are a
//! closed window.

use std::ffi::c_void;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::Duration;

const INTERVAL: Duration = Duration::from_secs(1);
/// Misses in a row before the window counts as closed: one could be a list asked mid-change.
const MISSES: u32 = 2;

/// Whether the window server still has window `id`, on screen or not. `CGWindowListCreateDescriptionFromArray` keeps a
/// minimized window, which `kCGWindowListOptionIncludingWindow` leaves out (2026-11-30, macOS 26.6), and drops a
/// window once its app has destroyed it. A window an app only orders out when closed stays: its recording goes on with
/// the last picture until it is stopped.
pub fn window_exists(id: u32) -> bool {
    type CFArrayRef = *const c_void;
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGWindowListCreateDescriptionFromArray(windows: CFArrayRef) -> CFArrayRef;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayCreate(allocator: *const c_void, values: *const *const c_void, count: isize, callbacks: *const c_void) -> CFArrayRef;
        fn CFArrayGetCount(array: CFArrayRef) -> isize;
        fn CFRelease(cf: *const c_void);
    }
    // An array of window numbers as the values themselves, which no callbacks retain.
    let values = [id as usize as *const c_void];
    let ids = unsafe { CFArrayCreate(std::ptr::null(), values.as_ptr(), 1, std::ptr::null()) };
    if ids.is_null() {
        return true;
    }
    let found = unsafe { CGWindowListCreateDescriptionFromArray(ids) };
    unsafe { CFRelease(ids) };
    if found.is_null() {
        return false;
    }
    let count = unsafe { CFArrayGetCount(found) };
    unsafe { CFRelease(found) };
    count > 0
}

/// Whether window `id` is on screen now: listed with `kCGWindowListOptionIncludingWindow`, which leaves out a minimized
/// window, one whose app is hidden and one that is gone (step 0). Asked as a recording starts (plan 103 step 6,
/// interrogate): the window watch needs two misses a second apart, and ScreenCaptureKit sends a minimized window one
/// frame without a picture and nothing after, so neither tells in time that the window went during the countdown.
pub fn window_on_screen(id: u32) -> bool {
    type CFArrayRef = *const c_void;
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(array: CFArrayRef) -> isize;
        fn CFRelease(cf: *const c_void);
    }
    /// kCGWindowListOptionIncludingWindow alone: with OnScreenOnly the window named would be ignored and every window on
    /// screen listed.
    const INCLUDING_WINDOW: u32 = 8;
    let found = unsafe { CGWindowListCopyWindowInfo(INCLUDING_WINDOW, id) };
    if found.is_null() {
        return false;
    }
    let count = unsafe { CFArrayGetCount(found) };
    unsafe { CFRelease(found) };
    count > 0
}

/// Asks `exists` every `interval` until stopped, and calls `closed` once after `MISSES` misses in a row.
pub struct WindowWatch {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl WindowWatch {
    pub fn start(id: u32, closed: impl FnOnce() + Send + 'static) -> Self {
        Self::with(INTERVAL, move || window_exists(id), closed)
    }

    fn with(interval: Duration, exists: impl Fn() -> bool + Send + 'static, closed: impl FnOnce() + Send + 'static) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::Builder::new()
            .name("window-watch".into())
            .spawn(move || {
                let mut misses = 0;
                while !stopping.load(Ordering::Acquire) {
                    std::thread::park_timeout(interval);
                    if stopping.load(Ordering::Acquire) {
                        return;
                    }
                    misses = if exists() { 0 } else { misses + 1 };
                    if misses >= MISSES {
                        closed();
                        return;
                    }
                }
            })
            .ok();
        Self { stop, thread }
    }

    /// Ends the watch and waits for it, at most one ask long.
    pub fn stop(mut self) {
        self.end();
    }

    fn end(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            let _ = thread.join();
        }
    }
}

impl Drop for WindowWatch {
    fn drop(&mut self) {
        self.end();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::AtomicU32;

    use super::*;

    const FAST: Duration = Duration::from_millis(5);

    fn told(answers: Vec<bool>) -> (WindowWatch, Arc<AtomicU32>, Arc<AtomicU32>) {
        let asked = Arc::new(AtomicU32::new(0));
        let closed = Arc::new(AtomicU32::new(0));
        let answers = Mutex::new(answers.into_iter());
        let (asks, closes) = (asked.clone(), closed.clone());
        let watch = WindowWatch::with(
            FAST,
            move || {
                asks.fetch_add(1, Ordering::SeqCst);
                answers.lock().unwrap().next().unwrap_or(true)
            },
            move || {
                closes.fetch_add(1, Ordering::SeqCst);
            },
        );
        (watch, asked, closed)
    }

    #[test]
    fn two_misses_in_a_row_are_a_closed_window_told_once() {
        let (watch, asked, closed) = told(vec![true, false, false, false]);
        std::thread::sleep(FAST * 40);
        assert_eq!(closed.load(Ordering::SeqCst), 1);
        assert_eq!(asked.load(Ordering::SeqCst), 3, "the watch ends once it tells");
        watch.stop();
    }

    #[test]
    fn a_single_miss_is_not_a_closed_window() {
        let (watch, _, closed) = told(vec![false, true, false, true, false, true]);
        std::thread::sleep(FAST * 40);
        assert_eq!(closed.load(Ordering::SeqCst), 0);
        watch.stop();
    }

    #[test]
    fn a_stopped_watch_tells_nothing() {
        let (watch, _, closed) = told(vec![false, false]);
        watch.stop();
        std::thread::sleep(FAST * 10);
        assert_eq!(closed.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn this_process_has_no_window_and_a_made_up_one_does_not_exist() {
        assert!(!window_exists(u32::MAX - 1));
    }
}

#[cfg(test)]
mod live {
    /// `RECORDSTUFF_LIVE_WINDOW=<id> cargo test --lib -- --ignored --nocapture window_watch::live`
    #[test]
    #[ignore = "asks the window server about a window named by the environment"]
    fn the_window_named_exists() {
        let id: u32 = std::env::var("RECORDSTUFF_LIVE_WINDOW").unwrap().parse().unwrap();
        println!("window {id} exists: {}", super::window_exists(id));
        for second in 0..std::env::var("RECORDSTUFF_LIVE_SECONDS").ok().and_then(|s| s.parse().ok()).unwrap_or(0) {
            std::thread::sleep(std::time::Duration::from_secs(1));
            println!("after {} s: {}", second + 1, super::window_exists(id));
        }
    }
}

/// `window_on_screen` against this Mac's windows: `cargo test --lib -- --ignored --nocapture window_on_screen`. Ignored by
/// default, since it reads the window server; it takes no control.
#[cfg(test)]
mod on_screen_tests {
    #[test]
    #[ignore = "reads this Mac's window server"]
    fn window_on_screen_knows_a_listed_window_and_not_a_missing_one() {
        let listed = super::super::window_list::list();
        println!("{} listed windows", listed.len());
        if let Some(window) = listed.first() {
            assert!(super::window_on_screen(window.id as u32), "a window listed on screen is on screen");
        }
        assert!(!super::window_on_screen(u32::MAX - 7), "no such window");
    }
}
