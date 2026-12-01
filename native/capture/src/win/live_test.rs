//! A real recording on this machine: the primary display and system audio for three seconds through a whole session,
//! then the file read back. Ignored by default, since it needs a desktop session; CI's Windows job runs it with
//! `cargo test -- --ignored` (plan 076, D8). When the runner's session cannot capture at all (no desktop to compose,
//! no audio engine), that is a finding, not a failure: the test says so, records it in the job summary, and passes,
//! so the recording is listed as untested. Any other error fails.
//!
//! System audio alone and the display alone come first, each its own test that CI runs in its own process, so a
//! crash in one part names that part. Step 4's sources follow: a window the test opens, an area of the display, one
//! process's sound and the microphone, which a runner usually lacks (then untested, as above).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::audio::{Sound, SoundCapture};
use super::capture::{self, DisplayCapture, Gpu};
use super::com;
use super::session::{Session, Win};
use crate::core::{AudioRequest, CaptureError, Core, Events, PrepareRequest, Prepared, Source, Stopped, SystemAudio};
use crate::mux::parse::parse;
use crate::pacing::Pacer;
use crate::writer::WriteFailure;

#[derive(Default)]
struct Heard(Mutex<Vec<String>>);

impl Events for Heard {
    fn progress(&self, _bytes: u64) {}
    fn write_failed(&self, failure: WriteFailure) {
        self.0.lock().unwrap().push(format!("write {}: {}", failure.code, failure.detail));
    }
    fn capture_failed(&self, code: &'static str, detail: String) {
        self.0.lock().unwrap().push(format!("capture {code}: {detail}"));
    }
    fn microphone_lost(&self, detail: String) {
        self.0.lock().unwrap().push(format!("microphone lost: {detail}"));
    }
    fn microphone_resumed(&self, detail: String) {
        self.0.lock().unwrap().push(format!("microphone resumed: {detail}"));
    }
}

/// Failures that mean this session has nothing to capture, rather than that the engine is wrong.
const UNAVAILABLE: [&str; 9] = [
    "no display contains",
    "Windows.Graphics.Capture is not available",
    "the display could not be captured",
    "the window could not be captured",
    "delivered no frame",
    "system audio capture is not available",
    "system audio capture was refused",
    "system audio capture did not open",
    "microphone: ",
];

fn summary(line: &str) {
    println!("{line}");
    if let Ok(path) = std::env::var("GITHUB_STEP_SUMMARY") {
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().append(true).open(path) {
            let _ = writeln!(file, "{line}");
        }
    }
}

/// True, after saying so in the job summary, when `error` means this session cannot capture and nothing else failed.
fn untested(what: &str, error: &CaptureError, heard: &Heard) -> bool {
    if heard.0.lock().unwrap().is_empty() && UNAVAILABLE.iter().any(|reason| error.detail.contains(reason)) {
        summary(&format!("Windows live {what} UNTESTED: this runner's session cannot capture ({}: {})", error.code, error.detail));
        return true;
    }
    false
}

/// A core that is never recorded: parts started on its `shared()` deliver to it, and it counts frames.
fn idle_core(heard: Arc<Heard>) -> (Core<Win>, std::path::PathBuf) {
    let path = std::env::temp_dir().join(format!("recordstuff-live-part-{}.mp4", std::process::id()));
    let file = std::fs::File::create(&path).unwrap();
    (Core::<Win>::new(heard, 30, 192_000, 1, file), path)
}

#[test]
#[ignore = "captures system audio; CI's Windows job runs it"]
fn live_sound_alone_opens_reads_and_stops() {
    com();
    let heard = Arc::new(Heard::default());
    let (core, path) = idle_core(heard.clone());
    eprintln!("sound: starting process loopback");
    let mut sound = match SoundCapture::start(&Sound::AllExcept(std::process::id()), 0, core.shared()) {
        Ok(sound) => sound,
        Err(error) if untested("system audio", &error, &heard) => return,
        Err(error) => panic!("sound failed to start: {}: {}", error.code, error.detail),
    };
    eprintln!("sound: started; reading for 1 s");
    std::thread::sleep(Duration::from_secs(1));
    sound.stop();
    drop(sound);
    eprintln!("sound: stopped");
    assert!(heard.0.lock().unwrap().is_empty(), "{:?}", heard.0.lock().unwrap());
    drop(core);
    let _ = std::fs::remove_file(&path);
    summary("Windows live system audio alone: opened, read for 1 s and stopped");
}

#[test]
#[ignore = "captures the display; CI's Windows job runs it"]
fn live_display_alone_delivers_frames() {
    com();
    let heard = Arc::new(Heard::default());
    let (core, path) = idle_core(heard.clone());
    let started = (|| -> Result<_, CaptureError> {
        let item = capture::item(capture::monitor(None)?)?;
        let size = item.Size().map_err(super::failing("the display's size"))?;
        let gpu = Gpu::new()?;
        eprintln!("display: {}x{}, software device {}; starting capture", size.Width, size.Height, gpu.0.software);
        let (width, height) = ((size.Width as u32).min(1280) & !1, (size.Height as u32).min(720) & !1);
        DisplayCapture::start(gpu, &item, None, width, height, Pacer::capture_interval_ns(30), false, core.shared())
    })();
    let (display, borderless, cpu) = match started {
        Ok(started) => started,
        Err(error) if untested("display", &error, &heard) => return,
        Err(error) => panic!("display capture failed to start: {}: {}", error.code, error.detail),
    };
    eprintln!("display: started (borderless {borderless}, CPU conversion {cpu:?}); capturing for 1 s");
    std::thread::sleep(Duration::from_secs(1));
    display.stop();
    let frames = core.frames_seen();
    eprintln!("display: stopped after {frames} frames");
    assert!(heard.0.lock().unwrap().is_empty(), "{:?}", heard.0.lock().unwrap());
    drop(display);
    drop(core);
    let _ = std::fs::remove_file(&path);
    summary(&format!("Windows live display alone: {frames} frames in 1 s; CPU conversion: {cpu:?}"));
    assert!(frames > 0, "no frame arrived");
}

#[test]
#[ignore = "captures one process's sound and the microphone; CI's Windows job runs it"]
fn live_one_process_sound_and_the_microphone_open_read_and_stop() {
    com();
    match super::audio::microphones() {
        Ok(found) => summary(&format!("Windows audio inputs: {:?}", found.iter().map(|m| (&m.name, m.default)).collect::<Vec<_>>())),
        Err(error) => summary(&format!("Windows audio inputs could not be listed: {}", error.detail)),
    }
    for (what, sound) in [("one process's sound", Sound::Only(std::process::id())), ("the microphone", Sound::Microphone(None))] {
        let heard = Arc::new(Heard::default());
        let (core, path) = idle_core(heard.clone());
        eprintln!("{what}: starting");
        let mut capture = match SoundCapture::start(&sound, 0, core.shared()) {
            Ok(capture) => capture,
            Err(error) if untested(what, &error, &heard) => continue,
            Err(error) => panic!("{what} failed to start: {}: {}", error.code, error.detail),
        };
        std::thread::sleep(Duration::from_secs(1));
        capture.stop();
        drop(capture);
        assert!(heard.0.lock().unwrap().is_empty(), "{what}: {:?}", heard.0.lock().unwrap());
        drop(core);
        let _ = std::fs::remove_file(&path);
        summary(&format!("Windows live {what}: opened, read for 1 s and stopped"));
    }
}

/// Records `source` with `audio` for three seconds through a whole session and reads the file back; `None` when the
/// session cannot capture (said in the job summary).
fn record(name: &str, source: Source, audio: AudioRequest, (width, height): (u32, u32)) -> Option<(Prepared, Stopped, crate::mux::parse::Mp4)> {
    let path = std::env::temp_dir().join(format!("recordstuff-live-{name}-{}.mp4", std::process::id()));
    std::fs::File::create(&path).unwrap();
    let heard = Arc::new(Heard::default());
    let request = PrepareRequest {
        display_id: 0,
        display_point: None,
        width,
        height,
        frame_rate: 30,
        video_bitrate: 6_000_000,
        audio_bitrate: 256_000,
        own_pids: vec![std::process::id() as i32],
        system_ui: Default::default(),
        path: path.clone(),
        source,
        audio,
        camera: None,
        editable: false,
    };
    eprintln!("{name}: preparing {width}x{height}");
    let (mut session, prepared) = match Session::prepare(request, heard.clone()) {
        Ok(prepared) => prepared,
        // Only when nothing else failed: a frame that arrived but could not be converted fails the test.
        Err(error) if untested(name, &error, &heard) => {
            let _ = std::fs::remove_file(&path);
            return None;
        }
        Err(error) => panic!("{name}: prepare failed: {}: {}", error.code, error.detail),
    };
    summary(&format!(
        "Windows live {name} prepared {}x{}, AAC priming {} frames, timings: {}; warnings: {:?}",
        prepared.width, prepared.height, prepared.priming_frames, prepared.timings, prepared.warnings
    ));
    session.record().unwrap();
    eprintln!("{name}: recording for 3 s");
    std::thread::sleep(Duration::from_secs(3));
    let frames_seen = session.frames_seen();
    eprintln!("{name}: stopping after {frames_seen} frames");
    let (stopped, finishing) = session.stop();
    let finished = finishing.wait().unwrap_or_else(|failure| panic!("{name}: finishing the file failed: {}: {}", failure.code, failure.detail));
    assert!(heard.0.lock().unwrap().is_empty(), "{name}: {:?}", heard.0.lock().unwrap());
    assert_eq!(finished.fragmented, None);

    let file = parse(&std::fs::read(&path).unwrap()).unwrap();
    let _ = std::fs::remove_file(&path);
    assert_eq!(file.top, ["ftyp", "mdat", "moov"]);
    let (video, audio) = (&file.tracks[0], &file.tracks[1]);
    // Compare playback ranges: an encoded frame can extend a few milliseconds past the stop, which the edit
    // list trims, just as it trims AAC's final packet padding.
    // The muxer uses the first edited track's timescale for the movie (normally audio, or video when clipped).
    let movie_timescale = if video.edit.is_some() { video.timescale } else { audio.timescale };
    let video_ms = video.track_duration as f64 * 1000.0 / f64::from(movie_timescale);
    let audio_ms = audio.edit.map_or(0.0, |(presented, _)| presented as f64 * 1000.0 / f64::from(movie_timescale));
    summary(&format!(
        "Windows live {name} recorded {} frames seen, {} video samples ({} key) over {video_ms:.0} ms, {} audio packets presenting {audio_ms:.0} ms; drain {:.0} ms, {} frames of silence filled in, late audio frames {:?}",
        frames_seen,
        video.samples.len(),
        video.samples.iter().filter(|s| s.sync).count(),
        audio.samples.len(),
        stopped.drain_ms,
        stopped.drain_padded_frames,
        stopped.late_audio_frames,
    ));
    assert!(video.samples[0].sync);
    assert!((2_800.0..3_400.0).contains(&video_ms), "{name}: video lasts {video_ms} ms");
    // A still runner desktop gives one frame a second at least; a changing one up to 30.
    assert!(video.samples.len() >= 3, "{name}: {} video samples", video.samples.len());
    // The mixer keeps the track going whether or not anything played.
    assert!((video_ms - audio_ms).abs() < 1.0, "{name}: video {video_ms} ms, audio {audio_ms} ms");
    Some((prepared, stopped, file))
}

#[test]
#[ignore = "records the display and system audio; CI's Windows job runs it"]
fn live_capture_records_the_primary_display_and_system_audio() {
    let (width, height) = super::session::probe(0, None, &Source::Display).map(|(w, h)| (w.min(1920) & !1, h.min(1080) & !1)).unwrap_or((1280, 720));
    record("capture", Source::Display, AudioRequest::default(), (width, height));
}

#[test]
#[ignore = "records an area of the display; CI's Windows job runs it"]
fn live_area_records_its_size() {
    let source = Source::Area { x: 16, y: 8, width: 640, height: 360 };
    let size = match super::session::probe(0, None, &source) {
        Ok(size) => size,
        Err(error) if untested("area", &error, &Heard::default()) => return,
        Err(error) => panic!("probe failed: {}: {}", error.code, error.detail),
    };
    assert_eq!(size, (640, 360));
    let off = AudioRequest { system: SystemAudio::Off, microphone: None };
    if let Some((prepared, _, _)) = record("area", source, off, size) {
        assert_eq!((prepared.width, prepared.height), (640, 360));
    }
}

#[test]
#[ignore = "pictures a window it opens; CI's Windows job runs it"]
fn live_window_thumbnail_pictures_a_window_of_its_own() {
    let window = TestWindow::open();
    std::thread::sleep(Duration::from_millis(500));
    let began = std::time::Instant::now();
    let picture = super::thumbnail::capture(window.hwnd, 320, 200).expect("the test's own window can be pictured");
    summary(&format!("Windows live window thumbnail: {}x{} in {:?}", picture.width, picture.height, began.elapsed()));
    // 800×600 (scaled by the display's DPI) fits 320×200 by its height.
    assert!(picture.width <= 320 && picture.height == 200 && picture.width >= 200, "{}x{}", picture.width, picture.height);
    assert_eq!(picture.bgra.len(), (picture.width * picture.height * 4) as usize);
    // The title bar and the window's face are drawn: the picture is neither all black nor transparent.
    assert!(picture.bgra.as_chunks::<4>().0.iter().any(|pixel| pixel[..3] != [0, 0, 0]), "the picture is all black");
    assert!(picture.bgra.as_chunks::<4>().0.iter().all(|pixel| pixel[3] == 255));
    drop(window);
    // A window that is gone is told apart from a failure.
    let gone = super::thumbnail::capture(window_gone(), 320, 200).expect_err("a destroyed window cannot be pictured");
    assert_eq!(gone.code, crate::core::WINDOW_UNAVAILABLE);
}

/// The handle of a window that existed and is destroyed.
fn window_gone() -> u64 {
    let window = TestWindow::open();
    let hwnd = window.hwnd;
    drop(window);
    hwnd
}

#[test]
#[ignore = "raises a window it opens; CI's Windows job runs it"]
fn live_window_raise_restores_a_minimized_window() {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, SW_MINIMIZE, ShowWindow};
    let window = TestWindow::open();
    std::thread::sleep(Duration::from_millis(300));
    let hwnd = HWND(window.hwnd as usize as *mut std::ffi::c_void);
    let _ = unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
    std::thread::sleep(Duration::from_millis(300));
    assert!(unsafe { IsIconic(hwnd) }.as_bool(), "the test's window minimized");
    let foreground = super::raise::raise(window.hwnd).expect("the test's own window can be raised");
    std::thread::sleep(Duration::from_millis(300));
    summary(&format!("Windows live window raise: restored, foreground {foreground}"));
    assert!(!unsafe { IsIconic(hwnd) }.as_bool(), "the window is restored");
    drop(window);
    let gone = super::raise::raise(window_gone()).expect_err("a destroyed window cannot be raised");
    assert_eq!(gone.code, crate::core::WINDOW_UNAVAILABLE);
}

/// A plain window this test owns, shown and pumped on its own thread until dropped.
struct TestWindow {
    hwnd: u64,
    done: Arc<std::sync::atomic::AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl TestWindow {
    fn open() -> Self {
        use std::sync::atomic::{AtomicBool, Ordering};
        use windows::Win32::UI::WindowsAndMessaging::*;
        use windows::core::w;
        let done = Arc::new(AtomicBool::new(false));
        let (sender, receiver) = std::sync::mpsc::channel();
        let pumping = done.clone();
        let thread = std::thread::spawn(move || {
            let hwnd = unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("STATIC"),
                    w!("RecordStuff live window test"),
                    WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                    100,
                    100,
                    800,
                    600,
                    None,
                    None,
                    None,
                    None,
                )
            };
            let _ = sender.send(hwnd.as_ref().map(|hwnd| hwnd.0 as usize as u64).map_err(|e| e.to_string()));
            let Ok(hwnd) = hwnd else { return };
            let mut message = MSG::default();
            while !pumping.load(Ordering::Acquire) {
                while unsafe { PeekMessageW(&mut message, None, 0, 0, PM_REMOVE) }.as_bool() {
                    unsafe {
                        let _ = TranslateMessage(&message);
                        DispatchMessageW(&message);
                    }
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            let _ = unsafe { DestroyWindow(hwnd) };
        });
        let hwnd = receiver.recv().unwrap().expect("a window could be created");
        Self { hwnd, done, thread: Some(thread) }
    }
}

impl Drop for TestWindow {
    fn drop(&mut self) {
        self.done.store(true, std::sync::atomic::Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[test]
#[ignore = "records a window it opens; CI's Windows job runs it"]
fn live_window_records_a_window_of_its_own() {
    com();
    let window = TestWindow::open();
    // Shown and composed before capture asks for it.
    std::thread::sleep(Duration::from_millis(500));
    let source = Source::Window(window.hwnd);
    let (width, height) = match super::session::probe(0, None, &source) {
        Ok(size) => size,
        Err(error) if untested("window", &error, &Heard::default()) => return,
        Err(error) => panic!("probe failed: {}: {}", error.code, error.detail),
    };
    summary(&format!("Windows live window: the test's window is {width}x{height} pixels"));
    assert!(width >= 200 && height >= 100, "{width}x{height}");
    record("window", source, AudioRequest::default(), (width & !1, height & !1));
    drop(window);
}
