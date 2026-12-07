//! The rendered export's pictures and sound on Windows (plan 087's editable recordings, edit/render.rs), as on macOS
//! with Windows's parts: the screen and the camera are decoded on the GPU where the H.264 decoder can (decode.rs), the
//! recording's Direct3D 11 compositor (compositor.rs) composes onto each screen picture the camera picture decoded
//! for that picture's time (kept with the screen sample while the screen's decoder holds it) where the edit placed its
//! bubble, and the recording's H.264 encoder (video.rs) encodes the result: the GPU's
//! hardware encoder when encoder_choice.rs allows it and its self-test passes, Microsoft's software encoder otherwise.
//! A camera left out, throughout or over a stretch the edit hides it in, skips the compositor: the screen's own
//! picture is encoded. Pictures in flight in the encoder are bounded, so decoding never runs far ahead of it.
//!
//! Best practice for a GPU's decoder and encoder (Cap, OBS, Chromium): never trusted without a way back. A failure
//! partway through an export that ran on the GPU makes `software_fallback` answer, and edit/render.rs runs the whole
//! export again on WARP, Windows's software renderer, with software decoding and Microsoft's software encoder; a
//! hardware encoder that failed is also remembered (encoder_choice.rs), so later recordings and exports on that adapter
//! use the software encoder. Every choice goes to the log:
//! the export worker's stderr reaches main's `recordstuff.log`, which Troubleshooting's Show log opens.
//!
//! Sound uses 085's AAC decoder and the recording's AAC encoder (edit.rs, aac.rs).
//!
//! Checked by CI only (its Windows runner has no GPU, so there the software decoder and encoder run on WARP); no
//! maintainer machine runs Windows.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use super::aac::AacEncoder;
use super::capture::{Frame, Gpu};
use super::compositor::{CameraFrame, Compositor, Feed};
use super::decode::Decoder;
use super::video::H264Encoder;
use super::{Mta, com};
use crate::camera_layout::{CameraImage, Layout};
use crate::core::{AudioEncode, Events, VideoEncode, VideoSink};
use crate::edit::control::Control;
use crate::edit::remux::{AudioFormat, VideoFormat};
use crate::edit::render::{Renderer, VideoRender};
use crate::writer::{Media, WriteFailure};

/// Pictures handed to the encoder and not yet back, at most: enough to keep it busy, bounded so memory is.
const IN_FLIGHT: usize = 8;
/// The same while a recording runs and the export is told to be careful (plan 100 step 4): one, or two for a hardware
/// encoder, some of which hold a picture back until the next comes (asynchronous depth) and would otherwise stall.
const IN_FLIGHT_CAREFUL: usize = 1;
const IN_FLIGHT_CAREFUL_HARDWARE: usize = 2;
/// How long the encoder may hold one picture before the export is told it stalled.
const ENCODER_STALL: Duration = Duration::from_secs(10);

/// Renders on this PC; `control` says how many pictures the encoder may hold (`Control::careful`).
pub struct WinRenderer {
    control: Arc<Control>,
    /// Set once an export on the GPU failed: why the next runs in software.
    software: Option<String>,
    /// Whether the last export ran on the GPU (its device, and so its compositor, decoders or encoder).
    used_gpu: bool,
}

impl WinRenderer {
    pub fn new(control: Arc<Control>) -> Self {
        Self { control, software: None, used_gpu: false }
    }
}

impl Renderer for WinRenderer {
    fn video(&mut self, screen: &VideoFormat, camera: Option<(&VideoFormat, Layout)>, bitrate: u32) -> Result<Box<dyn VideoRender>, String> {
        com();
        let (width, height) = (u32::from(screen.width), u32::from(screen.height));
        // The second attempt never touches the GPU: WARP composes, and the codecs run in software.
        let gpu = if self.software.is_some() { Gpu::warp() } else { Gpu::new() }.map_err(|e| format!("the Direct3D device: {}", e.detail))?;
        // Set before anything else can fail, so a failure setting up on the GPU is run again in software too.
        self.used_gpu = !gpu.0.software;
        let adapter = super::hardware::adapter(&gpu.0).map_or_else(|| "an unknown adapter".to_string(), |(adapter, _)| adapter.name);
        // Said before setting up, so a failure below is logged with the device it happened on.
        eprintln!(
            "export: setting up {width}x{height} at {} fps on {adapter}{}{}",
            screen.frame_rate,
            if gpu.0.software { " (WARP)" } else { "" },
            self.software.as_ref().map_or_else(String::new, |why| format!(", in software ({why})")),
        );
        let allow_gpu = self.software.is_none();
        let screen_decoder = Decoder::new(&gpu, screen, allow_gpu, "screen").map_err(|e| format!("the screen's decoder: {e}"))?;
        let composed = match camera {
            Some((format, layout)) => {
                let feed = Arc::new(Feed::default());
                let compositor = Compositor::new(gpu.clone(), width, height, layout, feed.clone()).map_err(|e| format!("the compositor: {e}"))?;
                let decoder = Decoder::new(&gpu, format, allow_gpu, "camera").map_err(|e| format!("the camera's decoder: {e}"))?;
                let image = CameraImage { width: u32::from(format.width), height: u32::from(format.height), bt601: false };
                Some(Composed { compositor, decoder, feed, image, latest: None, given: 0, out: 0 })
            }
            None => None,
        };
        let encoded = Arc::new(Encoded::default());
        let encoder = H264Encoder::for_export(
            gpu.clone(),
            (width, height, screen.frame_rate, bitrate),
            screen.avcc.get(3).copied(),
            encoded.clone(),
            self.software.clone(),
            {
                let control = self.control.clone();
                Arc::new(move || control.paused())
            },
        )
        .map_err(|e| format!("the H.264 encoder: {}", e.detail))?;
        eprintln!(
            "export: {width}x{height} at {} fps on {adapter}{}; {}; {}; {}",
            screen.frame_rate,
            if gpu.0.software { " (WARP)" } else { "" },
            screen_decoder.description,
            composed.as_ref().map_or_else(|| "no camera composed".to_string(), |c| c.decoder.description.clone()),
            encoder.description,
        );
        Ok(Box::new(WinVideo {
            screen: screen_decoder,
            composed,
            gpu,
            encoder,
            encoded,
            pending: VecDeque::new(),
            encoded_in: 0,
            first: true,
            control: self.control.clone(),
        }))
    }

    fn decode_audio(&mut self, format: &AudioFormat, packets: &[Vec<u8>]) -> Result<Vec<f32>, String> {
        super::edit::decode_aac(format, packets)
    }

    fn audio_encoder(&mut self, format: &AudioFormat, bitrate: u32) -> Result<Box<dyn AudioEncode>, String> {
        com();
        Ok(Box::new(AacEncoder::new(format.sample_rate, u32::from(format.channels), bitrate).map_err(|e| e.detail)?))
    }

    fn software_fallback(&mut self) -> Option<String> {
        if self.software.is_some() || !self.used_gpu {
            return None;
        }
        let why = "an export on the GPU failed".to_string();
        self.software = Some(why.clone());
        Some(why)
    }
}

/// A decoded camera picture, ready to compose.
type Camera = Arc<Mta<CameraFrame>>;

/// The camera's decoder and the compositor it feeds.
struct Composed {
    compositor: Compositor,
    decoder: Decoder,
    feed: Arc<Feed>,
    image: CameraImage,
    /// The camera picture decoded last, for the screen sample given next.
    latest: Option<Camera>,
    /// Camera samples given to the decoder and pictures it gave back: a screen picture placed while the decoder
    /// holds one back would show the camera a picture late.
    given: u64,
    out: u64,
}

/// The encoder's output, and how many pictures it still holds.
#[derive(Default)]
struct Encoded {
    state: Mutex<EncodedState>,
    changed: Condvar,
}

#[derive(Default)]
struct EncodedState {
    media: Vec<Media>,
    in_flight: usize,
    failure: Option<String>,
}

impl VideoSink for Encoded {
    fn media(&self, media: Media) {
        let mut state = self.state.lock().unwrap();
        if matches!(media, Media::Video { .. }) {
            state.in_flight = state.in_flight.saturating_sub(1);
        }
        state.media.push(media);
        self.changed.notify_all();
    }

    fn failed(&self, detail: String) {
        let mut state = self.state.lock().unwrap();
        state.failure.get_or_insert(detail);
        self.changed.notify_all();
    }

    fn dropped(&self) {
        // A dropped picture would leave a gap the export cannot show: a failure, not a shorter file.
        self.failed("the H.264 encoder dropped a picture".into());
    }
}

impl Encoded {
    /// Waits until fewer than `limit` pictures are in the encoder.
    fn wait_below(&self, limit: usize) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        while state.in_flight >= limit && state.failure.is_none() {
            let (next, timeout) = self.changed.wait_timeout(state, ENCODER_STALL).unwrap();
            state = next;
            if timeout.timed_out() && state.in_flight >= limit {
                return Err(format!("the H.264 encoder held a picture for {} s", ENCODER_STALL.as_secs()));
            }
        }
        state.failure.clone().map_or(Ok(()), Err)
    }

    fn take(&self) -> Result<Vec<Media>, String> {
        let mut state = self.state.lock().unwrap();
        if let Some(failure) = state.failure.clone() {
            return Err(failure);
        }
        Ok(std::mem::take(&mut state.media))
    }
}

/// A camera's events offline: no one is told anything.
struct Quiet;

impl Events for Quiet {
    fn progress(&self, _bytes: u64) {}
    fn write_failed(&self, _failure: WriteFailure) {}
    fn capture_failed(&self, _code: &'static str, _detail: String) {}
    fn microphone_lost(&self, _detail: String) {}
    fn microphone_resumed(&self, _detail: String) {}
}

struct WinVideo {
    screen: Decoder,
    composed: Option<Composed>,
    gpu: Arc<Mta<Gpu>>,
    encoder: H264Encoder,
    encoded: Arc<Encoded>,
    /// For each screen sample given to the decoder and not yet come out as a picture, in order: when to encode it and
    /// the camera picture of its time to compose (None without the camera), or None for a picture decoded only as a
    /// reference. The camera's picture goes with the sample, so a screen decoder that holds a picture back still
    /// composes it with its own time's camera.
    pending: VecDeque<Option<(u64, Option<Camera>)>>,
    /// Pictures given to the encoder, and samples that came back, for the check at the end.
    encoded_in: usize,
    /// The next picture encoded is the export's first, a key frame.
    first: bool,
    control: Arc<Control>,
}

impl WinVideo {
    /// Encodes a screen picture that came out of the decoder, as its sample asked.
    fn place(&mut self, picture: Frame) -> Result<(), String> {
        let wanted = self.pending.pop_front().ok_or("the decoder returned a picture for no sample")?;
        let Some((at, camera)) = wanted else { return Ok(()) };
        let limit = match (self.control.careful(), self.encoder.hardware_chosen) {
            (false, _) => IN_FLIGHT,
            (true, false) => IN_FLIGHT_CAREFUL,
            (true, true) => IN_FLIGHT_CAREFUL_HARDWARE,
        };
        self.encoded.wait_below(limit)?;
        self.encoded.state.lock().unwrap().in_flight += 1;
        self.encoded_in += 1;
        let key = std::mem::replace(&mut self.first, false);
        let picture = match (self.composed.as_ref(), camera) {
            (Some(composed), Some(camera)) => {
                composed.feed.deliver(camera, 0, 0, &Quiet);
                composed.compositor.compose(&picture, at)?
            }
            _ => picture,
        };
        self.encoder.encode(&picture, at, key)
    }
}

impl VideoRender for WinVideo {
    fn camera(&mut self, data: &[u8]) -> Result<(), String> {
        let Some(composed) = self.composed.as_mut() else { return Ok(()) };
        let pictures = composed.decoder.decode(data)?;
        composed.given += 1;
        composed.out += pictures.len() as u64;
        for picture in pictures {
            let frame = CameraFrame::from_texture(&self.gpu.0, composed.image, &picture.0.texture)?;
            composed.latest = Some(Arc::new(Mta(frame)));
        }
        Ok(())
    }

    fn screen(&mut self, data: &[u8], out_ns: Option<u64>, with_camera: bool) -> Result<(), String> {
        if let Some(composed) = self.composed.as_ref().filter(|composed| with_camera && composed.given > composed.out) {
            // In low-latency mode the decoder gives each picture back at once. One that holds a picture back is not
            // drained mid-stream (the sample after a drain must be a discontinuity, which a decoder may answer by
            // waiting for a key frame), and a camera shown a picture late is a wrong file: the export fails, and runs
            // again in software.
            return Err(format!(
                "the camera's decoder ({}) held a picture back ({} samples given, {} pictures out)",
                composed.decoder.description, composed.given, composed.out
            ));
        }
        let camera = self.composed.as_ref().filter(|_| with_camera).and_then(|composed| composed.latest.clone());
        self.pending.push_back(out_ns.map(|at| (at, camera)));
        for picture in self.screen.decode(data)? {
            self.place(picture)?;
        }
        Ok(())
    }

    fn take(&mut self) -> Result<Vec<Media>, String> {
        self.encoded.take()
    }

    fn finish(&mut self) -> Result<Vec<Media>, String> {
        for picture in self.screen.drain()? {
            self.place(picture)?;
        }
        if self.pending.iter().any(Option::is_some) {
            return Err(format!("{} kept pictures did not decode", self.pending.iter().filter(|p| p.is_some()).count()));
        }
        // A drain that failed, or an encoder that stopped, is a failure here even when every picture came back.
        if let Err(detail) = self.encoder.drained() {
            // The encoder's own words when it said them, for the log.
            return Err(self.encoded.take().err().unwrap_or(detail));
        }
        let media = self.encoded.take()?;
        // Every picture given to the encoder came back as a sample: one missing would hold the picture before it over
        // the gap, so the export fails (and runs again in software) instead.
        let back = self.encoded.state.lock().unwrap().in_flight;
        if back != 0 {
            return Err(format!("{back} of {} pictures did not come back from the H.264 encoder", self.encoded_in));
        }
        Ok(media)
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::edit::render::{self, RenderOptions};
    use crate::editable::{Description, Sound};
    use crate::mux::mp4::{Codec, HybridMp4, Sample, TrackConfig};
    use crate::win::capture::Readback;

    const W: u32 = 640;
    const H: u32 = 360;
    const FPS: u32 = 30;
    const DARK: u8 = 40;
    const BRIGHT: u8 = 210;

    fn flat(width: u32, height: u32, luma: u8) -> Vec<u8> {
        let mut data = vec![luma; (width * height) as usize];
        data.resize((width * height * 3 / 2) as usize, 128);
        data
    }

    /// An editable recording as a Windows session writes one: a dark 640×360 screen, a bright camera on its own 720p
    /// track, the system's and the microphone's sound each on a track of its own, and the description.
    fn editable_recording(path: &Path, seconds: u32) -> u32 {
        com();
        let frames = seconds * FPS;
        let encode = |width: u32, height: u32, luma: u8| {
            let pictures = (0..frames).map(move |n| Ok((flat(width, height, luma), u64::from(n) * 1_000_000_000 / u64::from(FPS))));
            super::super::video::encode_pictures(width, height, FPS, 2_000_000, None, pictures).unwrap()
        };
        let (screen_avcc, screen) = encode(W, H, DARK);
        let (camera_avcc, camera) = encode(1280, 720, BRIGHT);
        let mut encoder = AacEncoder::new(48_000, 2, 128_000).unwrap();
        let tone: Vec<f32> =
            (0..48_000 * seconds as usize).flat_map(|n| [((std::f64::consts::TAU * 440.0 * n as f64 / 48_000.0).sin() * 0.3) as f32; 2]).collect();
        encoder.push(&tone);
        let mut packets = Vec::new();
        encoder.finish(&mut |p| packets.push(p)).unwrap();
        let video = |avcc: Vec<u8>, width: u16, height: u16| TrackConfig { codec: Codec::H264 { avcc, width, height }, timescale: 90_000, skip: 0 };
        let audio = TrackConfig {
            codec: Codec::Aac { config: encoder.audio_specific_config(), sample_rate: 48_000, channels: 2, average_bitrate: 128_000, max_bitrate: 128_000 },
            timescale: 48_000,
            skip: encoder.priming(),
        };
        let description = Description { sounds: vec![Sound::System, Sound::Microphone], mix: false, camera: Some(Layout::default()) };
        let tracks = vec![video(screen_avcc, W as u16, H as u16), audio.clone(), audio, video(camera_avcc, 1280, 720)];
        let file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(true).open(path).unwrap();
        let mut mp4 = HybridMp4::create_with_metadata(file, tracks, Some(description.to_bytes())).unwrap();
        for (track, samples) in [(0, &screen), (3, &camera)] {
            let samples: Vec<Sample> = samples.iter().map(|(data, sync)| Sample { data, duration: 3000, sync: *sync }).collect();
            mp4.write_fragment(track, &samples).unwrap();
        }
        let sound: Vec<Sample> = packets.iter().map(|data| Sample { data, duration: 1024, sync: true }).collect();
        for track in [1, 2] {
            mp4.write_fragment(track, &sound).unwrap();
            mp4.set_presented(track, u64::from(seconds) * 48_000);
        }
        mp4.finish().unwrap();
        frames
    }

    /// The luma of every picture of the export's video track, decoded in software and read back.
    fn decoded_luma(path: &Path) -> Vec<Vec<u8>> {
        let bytes = std::fs::read(path).unwrap();
        let index = crate::edit::source::read(&bytes).unwrap();
        let parsed = crate::mux::parse::parse(&bytes).unwrap();
        let gpu = Gpu::new().unwrap();
        let format = VideoFormat { avcc: index.video.avcc.clone(), width: W as u16, height: H as u16, timescale: 90_000, frame_rate: FPS };
        let mut decoder = Decoder::new(&gpu, &format, false, "export").unwrap();
        let mut pictures = Vec::new();
        for sample in &parsed.tracks[0].samples {
            pictures.extend(decoder.decode(&sample.data).unwrap());
        }
        pictures.extend(decoder.drain().unwrap());
        let mut readback = Readback::new(W, H);
        pictures
            .iter()
            .map(|picture| {
                let mut out = Vec::new();
                readback.read(&gpu.0, &picture.0, &mut out).unwrap();
                out.truncate((W * H) as usize);
                out
            })
            .collect()
    }

    #[test]
    fn a_rendered_export_composes_the_camera_where_the_edit_puts_it_and_leaves_it_out_where_hidden() {
        let dir = std::env::temp_dir().join(format!("recordstuff-win-render-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (source, output) = (dir.join("source.mp4"), dir.join("export.mp4"));
        let _ = std::fs::remove_file(&output);
        let frames = editable_recording(&source, 2);
        let before = std::fs::read(&source).unwrap();
        let corner = Layout { x: 0.0, y: 1.0, ..Layout::default() };
        // The camera hidden over the last half second (90 kHz ticks).
        let options = RenderOptions {
            camera: Some(corner),
            camera_hidden: vec![(135_000, 180_000)],
            gain_stretches: Vec::new(),
            gains: vec![1.0, 0.5],
            sound_tracks: None,
        };
        let control = Arc::new(Control::new(false));
        let mut renderer = WinRenderer::new(control.clone());
        let report = render::export_with_fallback(&source, &output, &[], &options, &mut renderer, &mut |_| {}, &control).unwrap();
        assert_eq!(std::fs::read(&source).unwrap(), before, "the source is never written");
        assert_eq!(report.frames, u64::from(frames));
        let parsed = crate::mux::parse::parse(&std::fs::read(&output).unwrap()).unwrap();
        assert_eq!(parsed.tracks.len(), 2, "one picture, one sound");
        let luma = decoded_luma(&output);
        assert_eq!(luma.len(), frames as usize);
        let bubble = corner.bubble(W, H);
        let at = |picture: &[u8], x: f64, y: f64| picture[y as usize * W as usize + x as usize];
        let (cx, cy) = (bubble.x + bubble.width / 2.0, bubble.y + bubble.height / 2.0);
        let first = &luma[0];
        assert!(at(first, cx, cy) > 170, "the camera in its bubble: {}", at(first, cx, cy));
        assert!(at(first, 600.0, 20.0) < 70, "the screen elsewhere: {}", at(first, 600.0, 20.0));
        let last = luma.last().unwrap();
        assert!(at(last, cx, cy) < 70, "hidden at the end: the screen alone {}", at(last, cx, cy));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_renderer_that_used_no_gpu_offers_no_software_fallback_and_one_that_did_offers_it_once() {
        let mut renderer = WinRenderer::new(Arc::new(Control::new(false)));
        assert_eq!(renderer.software_fallback(), None);
        renderer.used_gpu = true;
        assert!(renderer.software_fallback().is_some());
        assert_eq!(renderer.software_fallback(), None, "already in software");
    }
}
