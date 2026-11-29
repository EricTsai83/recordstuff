//! A real recording of one window through its life (plan 103): the window minimized and restored, resized, then
//! closed, while the engine records it. A small AppKit window (fixtures/window_target.swift, built with swiftc) is the
//! window, so the test needs no other app; it needs a desktop, the screen recording grant and the Command Line Tools:
//! `cargo test --lib -- --ignored --nocapture mac::window_life_test`. Without a grant or swiftc the test says so and
//! passes, so the behaviour is reported untested rather than failed. ffmpeg, when present, checks the bars.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::session::{Session, probe};
use crate::core::{AudioRequest, CaptureError, Events, PrepareRequest, Source, SystemAudio};
use crate::mux::parse::parse;
use crate::writer::WriteFailure;

#[derive(Default)]
struct Heard {
    closed: Mutex<Vec<String>>,
    other: Mutex<Vec<String>>,
}

impl Events for Heard {
    fn progress(&self, _bytes: u64) {}
    fn write_failed(&self, failure: WriteFailure) {
        self.other.lock().unwrap().push(format!("write {}: {}", failure.code, failure.detail));
    }
    fn capture_failed(&self, code: &'static str, detail: String) {
        self.other.lock().unwrap().push(format!("capture {code}: {detail}"));
    }
    fn microphone_lost(&self, _detail: String) {}
    fn microphone_resumed(&self, _detail: String) {}
    fn source_closed(&self, detail: String) {
        println!("macOS live window life: told closed ({detail})");
        self.closed.lock().unwrap().push(detail);
    }
}

struct Target {
    child: Child,
    /// The window's output, kept open: with it closed, the window's next line kills it (SIGPIPE).
    _output: BufReader<std::process::ChildStdout>,
    fifo: PathBuf,
    window: u64,
}

impl Target {
    /// Builds and opens the window; `None`, after saying why, when it cannot.
    fn open(dir: &Path) -> Option<Self> {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/mac/fixtures/window_target.swift");
        let binary = dir.join("window-target");
        let built = Command::new("swiftc").args(["-O", "-o"]).arg(&binary).arg(&source).status();
        if !built.as_ref().is_ok_and(|status| status.success()) {
            println!("macOS live window life UNTESTED: swiftc could not build the window ({built:?})");
            return None;
        }
        let fifo = dir.join("commands");
        assert!(Command::new("mkfifo").arg(&fifo).status().unwrap().success());
        let mut child = Command::new(&binary).arg(&fifo).stdout(Stdio::piped()).spawn().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut first = String::new();
        output.read_line(&mut first).unwrap();
        let window = first.split_whitespace().nth(1).and_then(|id| id.parse().ok()).expect("the window's id");
        std::thread::sleep(Duration::from_millis(500));
        Some(Self { child, _output: output, fifo, window })
    }

    fn send(&mut self, command: &str) {
        println!("macOS live window life: {command}");
        // Opening the FIFO waits for its reader, which an exited window never is.
        assert!(self.child.try_wait().unwrap().is_none(), "the window exited before `{command}`");
        let mut fifo = std::fs::OpenOptions::new().write(true).open(&self.fifo).unwrap();
        writeln!(fifo, "{command}").unwrap();
    }
}

impl Drop for Target {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn main_display() -> u32 {
    unsafe extern "C" {
        fn CGMainDisplayID() -> u32;
    }
    unsafe { CGMainDisplayID() }
}

fn untested(error: &CaptureError) -> bool {
    let denied = error.code == "permission_denied" || error.detail.contains("not allowed");
    if denied {
        println!("macOS live window life UNTESTED: {}: {}", error.code, error.detail);
    }
    denied
}

/// The frame at `seconds` as RGB, when ffmpeg is installed.
fn frame_at(path: &Path, seconds: f64, width: u32, height: u32) -> Option<Vec<u8>> {
    let output = Command::new("ffmpeg")
        .args(["-v", "error", "-ss", &format!("{seconds:.2}"), "-i"])
        .arg(path)
        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
        .output()
        .ok()?;
    (output.status.success() && output.stdout.len() == (width * height * 3) as usize).then_some(output.stdout)
}

fn is_black(frame: &[u8], width: u32, x: u32, y: u32) -> bool {
    let at = ((y * width + x) * 3) as usize;
    frame[at..at + 3].iter().all(|&value| value < 24)
}

fn sleep(seconds: f64) {
    std::thread::sleep(Duration::from_secs_f64(seconds));
}

#[test]
#[ignore = "records a window it opens and drives; needs a desktop, the screen recording grant and swiftc"]
fn live_window_minimized_resized_and_closed() {
    let dir = std::env::temp_dir().join(format!("recordstuff-window-life-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let Some(mut target) = Target::open(&dir) else { return };
    let source = Source::Window(target.window);
    let (width, height) = match probe(main_display(), None, &source) {
        Ok(size) => size,
        Err(error) if untested(&error) => return,
        Err(error) => panic!("probe failed: {}: {}", error.code, error.detail),
    };
    let (width, height) = (width & !1, height & !1);
    let path = dir.join("window.mp4");
    std::fs::File::create(&path).unwrap();
    let heard = Arc::new(Heard::default());
    let request = PrepareRequest {
        display_id: main_display(),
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
        audio: AudioRequest { system: SystemAudio::Off, microphone: None },
        camera: None,
        editable: false,
    };
    let (mut session, prepared) = match Session::prepare(request, heard.clone()) {
        Ok(prepared) => prepared,
        Err(error) if untested(&error) => return,
        Err(error) => panic!("prepare failed: {}: {}", error.code, error.detail),
    };
    println!("macOS live window life: {width}x{height}, prepared {}x{}", prepared.width, prepared.height);
    let health = session.health();
    session.record().unwrap();
    let began = Instant::now();
    sleep(1.5);
    health.take();
    target.send("minimize");
    // The animations into and out of the Dock deliver at the display's rate, which the pacer may count as refreshes
    // skipped; the seconds in the Dock deliver nothing, and those are what must not count as lost.
    sleep(1.0);
    let animation = health.take();
    sleep(2.0);
    let minimized = health.take();
    target.send("restore");
    sleep(1.5);
    println!("macOS live window life: health while minimized {minimized:?}; the minimize animation {animation:?}, the restore {:?}", health.take());
    target.send("resize 960 400");
    sleep(2.0);
    let resized_at = began.elapsed().as_secs_f64() - 0.5;
    target.send("close");
    let closed = Instant::now();
    while heard.closed.lock().unwrap().is_empty() && closed.elapsed() < Duration::from_secs(5) {
        sleep(0.05);
    }
    let told_after = closed.elapsed();
    let (_, finishing) = session.stop();
    finishing.wait().unwrap_or_else(|failure| panic!("finishing failed: {}: {}", failure.code, failure.detail));

    assert!(heard.other.lock().unwrap().is_empty(), "{:?}", heard.other.lock().unwrap());
    assert_eq!(heard.closed.lock().unwrap().len(), 1, "the closed window is told once");
    println!("macOS live window life: the close was told after {} ms", told_after.as_millis());
    assert!(told_after < Duration::from_secs(4), "told {} ms after the close", told_after.as_millis());
    assert_eq!(minimized.lost, 0, "the minimized seconds count as lost pictures: {minimized:?}");

    let file = parse(&std::fs::read(&path).unwrap()).unwrap();
    let video = &file.tracks[0];
    let seconds = video.duration as f64 / f64::from(video.timescale);
    println!("macOS live window life: {} video samples over {seconds:.1} s", video.samples.len());
    assert!(seconds > 8.0, "the recording runs through the minimized seconds: {seconds:.1} s");
    match (frame_at(&path, 1.0, width, height), frame_at(&path, resized_at, width, height)) {
        (Some(start), Some(resized)) => {
            let (middle, top) = (width / 2, 4);
            assert!(!is_black(&start, width, middle, top), "the window fills the frame at the start");
            assert!(is_black(&resized, width, middle, top), "a bar above the wider window");
            assert!(is_black(&resized, width, middle, height - 1 - top), "a bar below it");
            assert!(!is_black(&resized, width, middle, height / 2), "the window in the middle");
            println!("macOS live window life: bars checked at {resized_at:.1} s");
        }
        _ => println!("macOS live window life: bars UNCHECKED (no ffmpeg, or the frame could not be read)"),
    }
    if std::env::var_os("RECORDSTUFF_KEEP_LIVE").is_some() {
        println!("macOS live window life: kept {}", dir.display());
    } else {
        let _ = std::fs::remove_dir_all(&dir);
    }
}
