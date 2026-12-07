//! The camera's own track on Windows (plan 087's editable recording, as mac/camera_track.rs): instead of being composed
//! into the screen's frames, the camera's newest frame is scaled on the GPU to the track's size (compositor.rs's
//! `CameraScaler`, the compositor's own kernels) and encoded at its capture time by an H.264 encoder of its own into the
//! file's last track, so the edit can place it later. The encoder is chosen as the screen's is (the GPU's hardware
//! encoder when encoder_choice.rs allows it and its self-test passes at this size, Microsoft's software encoder
//! otherwise; which one goes to the log). It is made at `prepare` and given one black frame there, whose sample is
//! dropped: the file's header, written with the screen's first frame, needs the track's parameter sets however late the
//! camera's first frame comes.
//!
//! A thread polls the camera's feed twice per frame interval while recording; the track's first frame is at the
//! recording's start (`Shared::camera_pts`), so the track starts with the screen's. While the camera delivers nothing
//! the last frame lasts on; while the user hides the camera (075's D13) the track is black, on the clock whether the
//! camera delivers or not, and once shown again only a frame captured after the moment it was shown enters it, so
//! nothing the camera saw while hidden enters the file. The moment is taken when it is set (`Visibility`), not when
//! the thread next looks, and the thread takes the newest frame before it reads it: a frame captured after a hide that
//! the thread has not seen yet is left out, and none captured after a show is. A camera of another size is scaled into the track,
//! one of another shape stretched to 16:9, as on macOS. A failure of the track's encoder loses the camera, told once,
//! not the recording (core's `CameraTrackSink`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use super::capture::{Frame, Gpu};
use super::compositor::{CameraScaler, Feed};
use super::session::Win;
use super::video::H264Encoder;
use super::{Mta, com, now_ns};
use crate::core::{CaptureError, Shared, VideoEncode, VideoSink};
use crate::writer::{Media, VideoSpec};

/// The camera track's size and bit rate, as macOS's (editable.rs).
pub use crate::editable::{CAMERA_HEIGHT as HEIGHT, CAMERA_WIDTH as WIDTH, camera_bitrate as bitrate};

/// Passes the encoder's samples on once primed, keeping its configuration.
struct Output {
    inner: Arc<dyn VideoSink>,
    format: Mutex<Option<VideoSpec>>,
    primed: AtomicBool,
}

impl VideoSink for Output {
    fn media(&self, media: Media) {
        match media {
            Media::VideoFormat { avcc, width, height } => *self.format.lock().unwrap() = Some(VideoSpec { avcc, width, height }),
            // The black frame's sample: never the recording's.
            media if !self.primed.load(Ordering::Acquire) => drop(media),
            media => self.inner.media(media),
        }
    }

    fn failed(&self, detail: String) {
        self.inner.failed(detail);
    }
}

/// The camera track's encoder and scaler, made and primed at `prepare`.
pub struct CameraTrack {
    encoder: Arc<H264Encoder>,
    scaler: Arc<CameraScaler>,
    pub spec: VideoSpec,
    /// Which encoder records the track, and why, for the log.
    pub description: String,
}

impl CameraTrack {
    pub fn new(gpu: Arc<Mta<Gpu>>, shared: &Arc<Shared<Win>>, frame_rate: u32, bitrate: u32) -> Result<Self, CaptureError> {
        Self::primed(gpu, shared.camera_track_sink(), frame_rate, bitrate)
    }

    /// The track's encoder and scaler, primed with one black frame whose sample `sink` never sees.
    fn primed(gpu: Arc<Mta<Gpu>>, sink: Arc<dyn VideoSink>, frame_rate: u32, bitrate: u32) -> Result<Self, CaptureError> {
        let failed = |detail: String| CaptureError::new("capture_start_failed", format!("camera track: {detail}"));
        let output = Arc::new(Output { inner: sink, format: Mutex::new(None), primed: AtomicBool::new(false) });
        let scaler = CameraScaler::new(gpu.clone(), WIDTH, HEIGHT).map_err(failed)?;
        let encoder = H264Encoder::new(gpu, WIDTH, HEIGHT, frame_rate, bitrate, output.clone())?;
        let black = scaler.frame(None).map_err(failed)?;
        encoder.encode(&black, 0, true).map_err(failed)?;
        // Its parameter sets count only once the priming drained: an encoder that failed meanwhile records no track.
        encoder.drained().map_err(failed)?;
        let spec = output.format.lock().unwrap().clone().ok_or_else(|| failed("no parameter sets".into()))?;
        output.primed.store(true, Ordering::Release);
        let description = format!("camera track: {}x{} at {} kbps, {}", WIDTH, HEIGHT, bitrate / 1000, encoder.description);
        Ok(Self { encoder: Arc::new(encoder), scaler: Arc::new(scaler), spec, description })
    }

    /// Starts encoding the feed's frames into the track, black ones while `visibility` says hidden; called once the
    /// recording is started.
    pub fn start(&self, shared: Arc<Shared<Win>>, feed: Arc<Feed>, frame_rate: u32, visibility: Arc<Visibility>) -> Result<Running, CaptureError> {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let encoder = self.encoder.clone();
        let scaler = self.scaler.clone();
        let interval = Duration::from_nanos(crate::timing::NANOS_PER_SECOND / u64::from(frame_rate.max(1)) / 2);
        let thread = std::thread::Builder::new()
            .name("recordstuff-camera-track".into())
            .spawn(move || {
                com();
                let fail = |detail: String| {
                    eprintln!("camera track: {detail}");
                    shared.camera_track_sink().failed(detail);
                };
                let encode = |frame: Result<Frame, String>, pts: u64, key: bool| frame.and_then(|frame| encoder.encode(&frame, pts, key));
                let mut last = None;
                let mut sizes_told = None;
                // When black was last encoded while hidden; None while shown.
                let mut black_at: Option<u64> = None;
                // The picture last encoded (None: black, while hidden), and when: encoded again once a second while
                // the camera gives nothing new (stalled, reconnecting, or nothing captured since it was shown again),
                // as a still screen is, so an encoder that holds its last picture until the next one is never left
                // waiting on a camera that stopped. Kept when the camera is shown again: black goes on until the
                // camera's first new frame.
                let mut held: Option<(Option<Arc<Mta<super::compositor::CameraFrame>>>, u64)> = None;
                while !stopping.load(Ordering::Acquire) {
                    std::thread::sleep(interval);
                    // The frame first, then whether the camera is shown and since when: a frame captured before the
                    // moment it was last shown, the start aside, was captured while hidden.
                    let newest = feed.latest();
                    let (hidden, since) = visibility.get();
                    if hidden {
                        // On the clock, not the camera's frames: a camera that stalled or was lost before it was hidden
                        // delivers none, and its last picture must not last through the hidden time. Black at once,
                        // then once a second, as a still screen is refreshed.
                        let now = now_ns();
                        if black_at.is_some_and(|at| now < at + crate::timing::NANOS_PER_SECOND) {
                            continue;
                        }
                        let Some((pts, first)) = shared.camera_pts(now, last) else { continue };
                        if let Err(detail) = encode(scaler.frame(None), pts, first) {
                            return fail(detail);
                        }
                        last = Some(now.max(pts));
                        black_at = Some(now);
                        held = Some((None, now));
                        continue;
                    }
                    black_at = None;
                    let fresh = newest.filter(|(_, captured)| *captured >= since);
                    if fresh.as_ref().is_none_or(|(_, captured)| last.is_some_and(|last| *captured <= last))
                        && let Some((frame, at)) = held.as_ref()
                    {
                        let now = now_ns();
                        if now >= at + crate::timing::NANOS_PER_SECOND
                            && let Some((pts, first)) = shared.camera_pts(now, last)
                        {
                            if let Err(detail) = encode(scaler.frame(frame.as_ref().map(|f| &f.0)), pts, first) {
                                return fail(detail);
                            }
                            last = Some(now.max(pts));
                            held = Some((frame.clone(), now));
                        }
                        continue;
                    }
                    if let Some((frame, captured)) = fresh
                        && let Some((pts, first)) = shared.camera_pts(captured, last)
                    {
                        let size = (frame.0.image.width, frame.0.image.height);
                        if size != (WIDTH, HEIGHT) && sizes_told != Some(size) {
                            // Scaled into the track on the GPU; said once a size for the log.
                            sizes_told = Some(size);
                            eprintln!("camera track: the camera delivers {}x{} frames, scaled to {WIDTH}x{HEIGHT}", size.0, size.1);
                        }
                        if let Err(detail) = encode(scaler.frame(Some(&frame.0)), pts, first) {
                            return fail(detail);
                        }
                        // The capture time, not the track's: a first frame stamped at the start is followed by the
                        // camera's next one.
                        last = Some(captured.max(pts));
                        held = Some((Some(frame), now_ns()));
                    }
                }
            })
            .map_err(|e| CaptureError::new("capture_start_failed", format!("camera track thread: {e}")))?;
        Ok(Running { stop, thread: Some(thread), encoder: self.encoder.clone() })
    }
}

/// Whether the camera is hidden, and since when it is hidden or shown (`now_ns`; 0 until it first changes).
#[derive(Default)]
pub struct Visibility(Mutex<(bool, u64)>);

impl Visibility {
    /// Hides or shows the camera from now on; the moment moves only when it changes.
    pub fn set(&self, hidden: bool) {
        let mut state = self.0.lock().unwrap();
        if state.0 != hidden {
            *state = (hidden, now_ns());
        }
    }

    fn get(&self) -> (bool, u64) {
        *self.0.lock().unwrap()
    }
}

/// The camera track while recording.
pub struct Running {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    encoder: Arc<H264Encoder>,
}

impl Running {
    /// Ends the track: no frame after this is encoded, and every encoded one has reached the writer.
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        self.encoder.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Collect(Mutex<Vec<u64>>, AtomicBool);

    impl VideoSink for Collect {
        fn media(&self, media: Media) {
            if let Media::Video { pts_ns, .. } = media {
                self.0.lock().unwrap().push(pts_ns);
            }
        }
        fn failed(&self, detail: String) {
            panic!("the camera track failed: {detail}");
        }
        fn dropped(&self) {
            self.1.store(true, Ordering::Release);
        }
    }

    /// As a recording uses it: primed at prepare (its black sample kept out), then every frame encoded after the
    /// priming drain comes back, in order, at its time. On CI's runner this is WARP and the software encoder; the
    /// hardware encoder's restart after the drain is covered by async_encoder.rs's fake.
    #[test]
    fn a_primed_camera_track_encodes_every_frame_after_its_priming() {
        com();
        let gpu = Gpu::new().unwrap();
        let sink = Arc::new(Collect::default());
        let track = CameraTrack::primed(gpu, sink.clone(), 30, bitrate(WIDTH, HEIGHT, 4_000_000)).unwrap();
        assert!(sink.0.lock().unwrap().is_empty(), "the priming sample is kept out");
        assert_eq!((track.spec.width, track.spec.height), (WIDTH as u16, HEIGHT as u16));
        let start = 5_000_000_000u64;
        for n in 0..10u64 {
            let frame = track.scaler.frame(None).unwrap();
            track.encoder.encode(&frame, start + n * 33_333_333, n == 0).unwrap();
        }
        track.encoder.flush();
        let times = sink.0.lock().unwrap().clone();
        assert_eq!(times.len(), 10, "{times:?}");
        assert!(times.windows(2).all(|pair| pair[0] < pair[1]) && times[0] == start, "{times:?}");
        assert!(!sink.1.load(Ordering::Acquire), "nothing dropped");
    }
}
