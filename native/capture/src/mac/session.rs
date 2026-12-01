//! One recording on macOS: an `SCStream` started at `prepare` hands its frames and sound to the shared core
//! (core.rs), which decides what is encoded and when the recording ends. Preparing first is what lets main count down
//! without capturing (plan 040) while the permission prompt, the display and both encoders are already checked.
//!
//! ScreenCaptureKit delivers a frame only when the screen changes, and hands audio over a few tens of milliseconds
//! late; capture is asked for four times the frame rate and `Pacer` keeps one frame per slot (see pacing.rs).

use std::fs::OpenOptions;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_core_audio_types::{kAudioFormatFlagIsFloat, kAudioFormatFlagIsNonInterleaved};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_media::{CMAudioFormatDescriptionGetStreamBasicDescription, CMSampleBuffer, CMTime, CMTimeFlags};
use objc2_core_video::CVImageBuffer;
use objc2_foundation::{NSError, NSObject, NSObjectProtocol};
use objc2_screen_capture_kit::{
    SCContentFilter, SCFrameStatus, SCStream, SCStreamConfiguration, SCStreamDelegate, SCStreamFrameInfoStatus, SCStreamOutput, SCStreamOutputType,
};

use super::audio::AacEncoder;
use super::camera::CameraCapture;
use super::camera_track::{self, CameraTrack};
use super::compositor::Compositor;
use super::content::{self, describe};
use super::microphone::MicrophoneCapture;
use super::video::VideoEncoder;
use super::window_fit::WindowFit;
use super::window_watch::{WindowWatch, window_on_screen};
use super::{CaptureError, Unsent, host_ns, now_ns};
use crate::camera_layout::{PREVIEW_ENCODER_FPS, PreviewView};
use crate::core::preview::{PreviewControl, PreviewStep, next_due};
use crate::core::{self, AudioEncode, CHANNELS, Core, Platform, SAMPLE_RATE, Source, SystemAudio, VideoEncode};
use crate::editable::{Description, Sound};
use crate::pacing::{INTERVAL_ENV, Pacer};

pub use crate::core::{Events, Finished, Finishing, PrepareRequest, Prepared, Stopped};

const START_TIMEOUT: Duration = Duration::from_secs(10);
/// The preview stream's average bit rate: enough for 960 pixels at 10 fps (plan 095, D3), 640's 1 Mbps scaled by
/// its area.
const PREVIEW_BITRATE: u32 = 2_250_000;
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(3);
/// SCStreamErrorNoCaptureSource: what the stream captured is gone.
const NO_CAPTURE_SOURCE: isize = -3815;
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, what VideoToolbox encodes without converting.
const PIXEL_FORMAT_420V: u32 = u32::from_be_bytes(*b"420v");

/// The source's size in pixels, for choosing the output size before `prepare`.
pub fn probe(display_id: u32, _display_point: Option<(i32, i32)>, source: &Source) -> Result<(u32, u32), CaptureError> {
    let content = content::shareable_content()?;
    // Kept for the `prepare` that follows.
    content::remember(&content);
    let display = content::find_display(&content, display_id)?;
    content::source_size(&content, &display, source)
}

#[derive(Clone)]
pub struct Frame {
    image: CFRetained<CVImageBuffer>,
}
unsafe impl Send for Frame {}

pub struct Mac;

impl Platform for Mac {
    type Frame = Frame;
    type Video = Video;
    type Audio = AacEncoder;
    // ScreenCaptureKit delivers every refresh, an unchanged one as idle.
    const DELIVERS_EVERY_REFRESH: bool = true;

    fn now_ns() -> u64 {
        now_ns()
    }
}

/// The H.264 encoder, with the camera composed into each frame it encodes when one is on (plan 075): at encoding
/// time, so a frame encoded again on a still screen holds the camera's newest picture.
pub struct Video {
    encoder: VideoEncoder,
    compositor: Option<Arc<Compositor>>,
    composition: Composition,
    /// The session's stage figures (plan 083): composing is timed apart from the submission that includes it.
    diagnostics: Option<Arc<core::Diagnostics>>,
}

impl VideoEncode<Frame> for Video {
    fn encode(&self, frame: &Frame, pts_ns: u64, key_frame: bool) -> Result<(), String> {
        // Hidden (D13): the screen's own frame, exactly as with the camera off.
        match self.compositor.as_ref().filter(|compositor| !compositor.hidden()) {
            Some(compositor) => match self.composition.picture(timed(self.diagnostics.as_deref(), |d| &d.compose, || compositor.compose(&frame.image, pts_ns)))
            {
                Some(composed) => self.encoder.encode(&composed, pts_ns, key_frame),
                None => self.encoder.encode(&frame.image, pts_ns, key_frame),
            },
            None => self.encoder.encode(&frame.image, pts_ns, key_frame),
        }
    }

    fn flush(&self) {
        self.encoder.flush()
    }
}

/// Runs `work`, timed into `stage` of `diagnostics` when the session keeps figures (plan 083).
fn timed<T>(diagnostics: Option<&core::Diagnostics>, stage: impl Fn(&core::Diagnostics) -> &core::diagnostics::Histogram, work: impl FnOnce() -> T) -> T {
    let Some(diagnostics) = diagnostics else { return work() };
    let began = Instant::now();
    let result = work();
    stage(diagnostics).record_ns(began.elapsed().as_nanos() as u64);
    result
}

/// Whether composing the camera into the frames works (plan 075, D12: the camera is the recording's optional part). A
/// failure, such as a GPU reset around sleep and wake, loses the camera, not the recording: the frame is the screen
/// alone, told as a camera dropout once, and composing is tried again with each frame. Its recovery tells the camera's
/// return while the Feed still delivers (plan 090: the Recording Studio would otherwise say the camera is out for the
/// rest of the recording); a Feed that is lost tells its own return when it delivers again.
struct Composition {
    failing: AtomicBool,
    events: Arc<dyn Events>,
    feed: Option<Arc<super::camera::Feed>>,
}

impl Composition {
    fn new(events: Arc<dyn Events>, feed: Option<Arc<super::camera::Feed>>) -> Self {
        Self { failing: AtomicBool::new(false), events, feed }
    }

    /// The composed picture, or None for the screen alone.
    fn picture<P>(&self, composed: Result<P, String>) -> Option<P> {
        match composed {
            Ok(picture) => {
                if self.failing.swap(false, Ordering::AcqRel) {
                    eprintln!("camera: composing works again");
                    if let Some(feed) = self.feed.as_ref() {
                        feed.composed_again(&*self.events);
                    }
                }
                Some(picture)
            }
            Err(detail) => {
                if !self.failing.swap(true, Ordering::AcqRel) {
                    eprintln!("camera: composing failed ({detail}); recording the screen alone until it works again");
                    self.events.camera_lost(format!("composing the camera failed: {detail}"));
                }
                None
            }
        }
    }
}

/// The preview (D17's second option): the composed picture at preview size, at the Recording Studio's rate (plan 092),
/// encoded as a small H.264 stream and told to the session's events, from `prepare` until capture ends, while someone
/// watches (Settings shows it, plan 075 step 7); unwatched it composes and encodes nothing and its thread sleeps, and
/// it starts again at a key frame.
struct Preview {
    control: Arc<PreviewControl>,
    thread: Option<JoinHandle<()>>,
}

impl Preview {
    fn start(shared: Arc<Shared>, compositor: Arc<Compositor>, watching: bool) -> Result<Self, CaptureError> {
        let control = Arc::new(PreviewControl::new(watching));
        let controls = control.clone();
        let (width, height) = compositor.preview_size();
        let diagnostics = shared.diagnostics();
        let sink = Arc::new(core::PreviewSink::new(shared.events()).timed(diagnostics.clone(), now_ns));
        let encoder = VideoEncoder::for_preview(width, height, PREVIEW_ENCODER_FPS, PREVIEW_BITRATE, sink)?;
        let thread = std::thread::Builder::new()
            .name("recordstuff-preview".into())
            .spawn(move || {
                let mut due = Instant::now();
                while let PreviewStep::Frame { key, view, interval } = controls.wait(due) {
                    if shared.halted() {
                        break;
                    }
                    if let Some(frame) = shared.newest() {
                        // A preview is a convenience: one that fails ends, the recording does not.
                        let Ok(picture) = timed(diagnostics.as_deref(), |d| &d.preview_compose, || compositor.preview(&frame.image, view)) else { return };
                        if encoder.encode(&picture, now_ns(), key).is_err() {
                            return;
                        }
                    } else if key {
                        // No picture yet: the first one made is still the key frame a new watcher needs.
                        controls.owe_key();
                    }
                    // A frame made early, for a change, starts the schedule again from itself.
                    let made = Instant::now();
                    due = next_due(due.min(made), made, interval);
                }
                encoder.flush();
            })
            .map_err(|e| CaptureError::new("capture_start_failed", format!("preview thread: {e}")))?;
        Ok(Self { control, thread: Some(thread) })
    }

    fn stop(mut self) {
        self.control.stop();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl AudioEncode for AacEncoder {
    fn frames_in(&self) -> u64 {
        self.frames_in
    }
    fn priming(&self) -> u32 {
        self.priming
    }
    fn audio_specific_config(&self) -> Vec<u8> {
        AacEncoder::audio_specific_config(self)
    }
    fn push(&mut self, interleaved: &[f32]) {
        AacEncoder::push(self, interleaved)
    }
    fn push_silence(&mut self, frames: usize) {
        AacEncoder::push_silence(self, frames)
    }
    fn drain(&mut self, out: &mut dyn FnMut(Vec<u8>)) -> Result<(), String> {
        AacEncoder::drain(self, out)
    }
    fn finish(&mut self, out: &mut dyn FnMut(Vec<u8>)) -> Result<(), String> {
        AacEncoder::finish(self, out)
    }
}

pub(super) type Shared = core::Shared<Mac>;

/// A stream's sample: `video` says whether its frames are the recording's, `sound` which input its sound is, if any.
fn deliver(shared: &Shared, sample: &CMSampleBuffer, kind: SCStreamOutputType, video: bool, sound_input: Option<usize>, fit: Option<&WindowFit>) {
    if kind == SCStreamOutputType::Screen && video {
        let status = unsafe { frame_status(sample) };
        if status == Some(SCFrameStatus::Idle.0) {
            // The screen did not change at this refresh: its newest picture stands.
            shared.frame_unchanged(host_ns(unsafe { sample.presentation_time_stamp() }));
            return;
        }
        if status != Some(SCFrameStatus::Complete.0) {
            let pts = host_ns(unsafe { sample.presentation_time_stamp() });
            // A window's stream suspends when it is minimized, hidden or closed (step 0): told at once.
            if fit.is_some() && status == Some(SCFrameStatus::Suspended.0) {
                shared.window_suspended(pts);
            } else {
                shared.frame_without_picture(pts);
            }
            return;
        }
        let Some(image) = (unsafe { sample.image_buffer() }) else { return };
        if let Some(fit) = fit {
            fit.frame(sample);
        }
        shared.frame(Frame { image }, host_ns(unsafe { sample.presentation_time_stamp() }));
    } else if kind == SCStreamOutputType::Audio && shared.reads_sound() {
        let Some(input) = sound_input else { return };
        if let Err(detail) = sound(shared, input, sample, host_ns(unsafe { sample.presentation_time_stamp() })) {
            shared.fail(detail);
        }
    }
}

/// Hands a sample buffer of 32-bit float sound at 48 kHz, captured at `pts` host time, to the core as `input`.
pub(super) fn sound(shared: &Shared, input: usize, sample: &CMSampleBuffer, pts: u64) -> Result<(), String> {
    let format = unsafe { sample.format_description() }.ok_or("audio without a format")?;
    let asbd = unsafe { CMAudioFormatDescriptionGetStreamBasicDescription(&format).as_ref() }.ok_or("audio without a stream description")?;
    if asbd.mFormatFlags & kAudioFormatFlagIsFloat == 0 || asbd.mBitsPerChannel != 32 {
        return Err(format!("unexpected audio sample format (flags {:#x}, {} bits)", asbd.mFormatFlags, asbd.mBitsPerChannel));
    }
    if asbd.mSampleRate as u32 != SAMPLE_RATE {
        return Err(format!("audio arrived at {} Hz instead of {SAMPLE_RATE}", asbd.mSampleRate));
    }
    let channels = asbd.mChannelsPerFrame.max(1) as usize;
    let planar = asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0;
    let frames = unsafe { sample.num_samples() }.max(0) as usize;
    if frames == 0 {
        return Ok(());
    }

    // Copied out of the block buffer, as OBS does: planar data holds each channel's frames in turn.
    // (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer refused ScreenCaptureKit's buffers with -12737.)
    let block = unsafe { sample.data_buffer() }.ok_or("audio without data")?;
    let bytes = unsafe { block.data_length() };
    if bytes != frames * channels * 4 {
        return Err(format!("audio holds {bytes} bytes for {frames} frames of {channels} channel(s)"));
    }
    let mut samples = vec![0f32; frames * channels];
    let status = unsafe { block.copy_data_bytes(0, bytes, std::ptr::NonNull::new_unchecked(samples.as_mut_ptr().cast())) };
    if status != 0 {
        return Err(format!("audio could not be read: {status}"));
    }
    let second = usize::from(channels > 1);
    shared.sound(input, pts, frames, |frame, which| {
        let which = if which == 0 { 0 } else { second };
        if planar { samples[which * frames + frame] } else { samples[frame * channels + which] }
    })
}

/// SCStreamFrameInfoStatus of a screen sample, when it says.
unsafe fn frame_status(sample: &CMSampleBuffer) -> Option<isize> {
    let attachments = unsafe { sample.sample_attachments_array(false) }?;
    let first = unsafe { attachments.cast_unchecked::<CFType>() }.get(0)?;
    let dictionary = first.downcast::<CFDictionary>().ok()?;
    let dictionary = unsafe { dictionary.cast_unchecked::<CFString, CFType>() };
    // SCStreamFrameInfo keys are NSStrings, toll-free bridged to CFString.
    let key: &CFString = unsafe { &*(SCStreamFrameInfoStatus as *const _ as *const CFString) };
    let value = dictionary.get(key)?.downcast::<CFNumber>().ok()?;
    value.as_i64().map(|v| v as isize)
}

pub struct DelegateIvars {
    shared: Arc<Shared>,
    /// Whether this stream's frames are the recording's picture (an audio-only stream's are not).
    video: bool,
    /// The core input this stream's sound is, if it carries any.
    sound: Option<usize>,
    /// A window's picture, kept fitted as it is resized (plan 103); only a window's picture stream has one.
    fit: Option<Arc<WindowFit>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = DelegateIvars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl SCStreamOutput for Delegate {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn stream_did_output(&self, _stream: &SCStream, sample: &CMSampleBuffer, kind: SCStreamOutputType) {
            let ivars = self.ivars();
            deliver(&ivars.shared, sample, kind, ivars.video, ivars.sound, ivars.fit.as_deref());
        }
    }

    unsafe impl SCStreamDelegate for Delegate {
        #[unsafe(method(stream:didStopWithError:))]
        fn stream_did_stop(&self, _stream: &SCStream, error: &NSError) {
            let ivars = self.ivars();
            // A window whose app quit ends its stream with "no capture source" (plan 103, 2026-11-30): the window is
            // gone, which stops the recording as a close does (D12).
            if ivars.fit.is_some() && error.code() == NO_CAPTURE_SOURCE {
                ivars.shared.source_closed(format!("the window went away with its app: {}", describe(error)));
                return;
            }
            ivars.shared.fail(format!("capture stopped: {}", describe(error)));
        }
    }
);

impl Delegate {
    fn new(shared: Arc<Shared>, video: bool, sound: Option<usize>, fit: Option<Arc<WindowFit>>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(DelegateIvars { shared, video, sound, fit });
        unsafe { msg_send![super(this), init] }
    }
}

/// One `SCStream` with its outputs.
struct Stream {
    stream: Unsent<SCStream>,
    _delegate: Unsent<Delegate>,
    _queues: (dispatch2::DispatchRetained<DispatchQueue>, dispatch2::DispatchRetained<DispatchQueue>),
}

impl Stream {
    /// A stream of `filter` with `config`, its frames the picture when `video`, its sound `sound`'s input if any.
    fn new(
        filter: &SCContentFilter,
        config: &SCStreamConfiguration,
        shared: Arc<Shared>,
        video: bool,
        sound: Option<usize>,
        fit: Option<Arc<WindowFit>>,
        name: &str,
    ) -> Result<Self, CaptureError> {
        let delegate = Delegate::new(shared, video, sound, fit);
        let stream = unsafe { SCStream::initWithFilter_configuration_delegate(SCStream::alloc(), filter, config, Some(ProtocolObject::from_ref(&*delegate))) };
        let screen_queue = DispatchQueue::new(&format!("com.ericts.record.capture.{name}.screen"), None);
        let audio_queue = DispatchQueue::new(&format!("com.ericts.record.capture.{name}.audio"), None);
        let output: &ProtocolObject<dyn SCStreamOutput> = ProtocolObject::from_ref(&*delegate);
        unsafe {
            // A screen output even on an audio-only stream, whose frames are ignored: without one ScreenCaptureKit
            // logs every frame it drops.
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(output, SCStreamOutputType::Screen, Some(&screen_queue))
                .map_err(|e| CaptureError::new("capture_start_failed", format!("{name} screen output: {}", describe(&e))))?;
            if sound.is_some() {
                stream
                    .addStreamOutput_type_sampleHandlerQueue_error(output, SCStreamOutputType::Audio, Some(&audio_queue))
                    .map_err(|e| CaptureError::new("capture_start_failed", format!("{name} audio output: {}", describe(&e))))?;
            }
        }
        Ok(Self { stream: Unsent(stream), _delegate: Unsent(delegate), _queues: (screen_queue, audio_queue) })
    }

    fn start(&self, what: &str) -> Result<(), CaptureError> {
        wait_for(START_TIMEOUT, what, |block| unsafe { self.stream.0.startCaptureWithCompletionHandler(Some(block)) }).map_err(|detail| {
            let code = if detail.contains("-3801") { "permission_denied" } else { "capture_start_failed" };
            CaptureError::new(code, format!("{what}: {detail}"))
        })
    }

    fn stop(&self) {
        let _ = wait_for(STOP_TIMEOUT, "stopping capture", |block| unsafe { self.stream.0.stopCaptureWithCompletionHandler(Some(block)) });
    }
}

/// The audio-only stream's configuration: sound as the picture's stream takes it, and the smallest, rarest frames.
fn audio_only_config() -> Retained<SCStreamConfiguration> {
    let config = unsafe { SCStreamConfiguration::new() };
    unsafe {
        config.setWidth(2);
        config.setHeight(2);
        config.setMinimumFrameInterval(CMTime { value: 1, timescale: 1, flags: CMTimeFlags::Valid, epoch: 0 });
        config.setQueueDepth(3);
        config.setCapturesAudio(true);
        config.setSampleRate(SAMPLE_RATE as isize);
        config.setChannelCount(CHANNELS as isize);
        config.setExcludesCurrentProcessAudio(true);
    }
    config
}

pub struct Session {
    /// The picture's stream first, then the sound's when it has its own.
    streams: Vec<Stream>,
    microphone: Option<MicrophoneCapture>,
    /// The camera composed into the frames (plan 075), which the core closes, its compositor and its preview.
    camera: Option<Arc<CameraCapture>>,
    compositor: Option<Arc<Compositor>>,
    preview: Option<Preview>,
    /// The camera's own track of an editable recording (plan 087), made at `prepare`, and while recording.
    camera_track: Option<CameraTrack>,
    camera_recording: Option<camera_track::Running>,
    /// Whether the user hides the camera (D13): the editable recording's camera track is black meanwhile.
    camera_hidden: Arc<AtomicBool>,
    editable: bool,
    frame_rate: u32,
    /// Whether the window being recorded still exists (plan 103), for a window source.
    window_watch: Option<WindowWatch>,
    /// The window recorded, checked on screen as the recording starts (plan 103, D20).
    window_id: Option<u32>,
    /// A window's picture fitted as it is resized (plan 103), which holds the picture's stream until the halt.
    window_fit: Option<Arc<WindowFit>>,
    core: Core<Mac>,
}

unsafe impl Send for Session {}

/// Runs a completion-handler API and waits for its error, if any.
fn wait_for(timeout: Duration, what: &str, start: impl FnOnce(&block2::DynBlock<dyn Fn(*mut NSError)>)) -> Result<(), String> {
    let (sender, receiver) = channel::<Option<String>>();
    let block = RcBlock::new(move |error: *mut NSError| {
        let _ = sender.send(unsafe { error.as_ref() }.map(describe));
    });
    start(&block);
    match receiver.recv_timeout(timeout) {
        Ok(None) => Ok(()),
        Ok(Some(error)) => Err(error),
        Err(_) => Err(format!("{what} did not complete within {} s", timeout.as_secs())),
    }
}

impl Session {
    pub fn prepare(request: PrepareRequest, events: Arc<dyn Events>) -> Result<(Session, Prepared), CaptureError> {
        let began = Instant::now();
        let mut lap = began;
        let mut timings = Vec::new();
        let mut mark = |what: &str| {
            timings.push(format!("{what} {} ms", lap.elapsed().as_millis()));
            lap = Instant::now();
        };
        let content = content::recent_or_fetch()?;
        mark("content");
        let display = content::find_display(&content, request.display_id)?;
        let filter = content::video_filter(&content, &display, &request.source, &request.own_pids, request.system_ui)?;
        let audio_filter = content::audio_filter(&content, &display, &request.source, &request.audio.system, &request.own_pids)?;
        let source_rect = match request.source {
            Source::Area { x, y, width, height } => {
                Some(content::area_rect(&display, content::point_pixel_scale(&filter.filter).max(1.0), (x, y, width, height))?)
            }
            _ => None,
        };
        mark("filter");

        // The core's sound inputs: the system's (or chosen apps'), then the microphone.
        let system_input = (request.audio.system != SystemAudio::Off).then_some(0);
        let microphone_input = request.audio.microphone.as_ref().map(|_| usize::from(system_input.is_some()));
        let inputs = usize::from(system_input.is_some()) + usize::from(microphone_input.is_some());

        let file = OpenOptions::new()
            .write(true)
            .open(&request.path)
            .map_err(|e| CaptureError::new("capture_start_failed", format!("recording file could not be opened: {e}")))?;
        let core = Core::<Mac>::new(events, request.frame_rate, request.audio_bitrate, inputs, file);
        core.separate_sound(request.editable);
        let frame_log = core.log_frames(&request.path);
        if let Some(input) = microphone_input {
            core.watch_microphone(input);
        }
        // The camera (plan 075): only main's request, which comes only while the Camera switch is on, so a recording
        // without it never opens the camera. Opened before the screen, so a camera that cannot open refuses the start
        // (camera_unavailable, D11) before anything else runs.
        let camera_request = request.camera.clone();
        let mut camera = None;
        let mut compositor = None;
        let mut camera_note = None;
        if let Some(wanted) = camera_request.as_ref() {
            let shared = core.shared();
            let opened = CameraCapture::start(wanted.device.as_deref(), shared.events(), move || shared.recording())?;
            let made = Compositor::new(request.width, request.height, wanted.layout, opened.feed.clone())
                .map_err(|detail| CaptureError::new("capture_start_failed", format!("camera compositor: {detail}")))?;
            camera_note = Some(format!("camera: {}, {:?}, preview {}", opened.name, wanted.layout, wanted.preview));
            compositor = Some(Arc::new(made));
            core.watch_camera(opened.clone());
            camera = Some(opened);
            // An editable recording's screen is the screen alone, at today's pace for a still screen; the camera has
            // its own track.
            if !request.editable {
                core.encode_every_slot(true);
            }
            mark("camera start");
        }
        let camera_track = match camera.as_ref().filter(|_| request.editable) {
            Some(_) => {
                let bitrate = camera_track::bitrate(request.width, request.height, request.video_bitrate);
                let track = CameraTrack::new(&core.shared(), request.frame_rate, bitrate)?;
                core.camera_track(track.spec.clone());
                mark("camera track");
                Some(track)
            }
            None => None,
        };
        if request.editable {
            // What each input's own sound track holds, in the file's order (core's `routes`), whether their mix comes
            // first (plan 098), and the camera's first place.
            let sounds = match (system_input, microphone_input) {
                (Some(_), Some(_)) => vec![Sound::System, Sound::Microphone],
                (Some(_), None) => vec![Sound::System],
                (None, Some(_)) => vec![Sound::Microphone],
                (None, None) => vec![Sound::Silent],
            };
            let camera = camera_track.as_ref().and(camera_request.as_ref()).map(|wanted| wanted.layout);
            core.metadata(Description { sounds, mix: core.mixed_sound(), camera }.to_bytes());
        }
        // The encoders are made while the stream starts, so preparing takes the longer of the two instead of their sum.
        let (width, height, frame_rate, video_bitrate, audio_bitrate) =
            (request.width, request.height, request.frame_rate, request.video_bitrate, request.audio_bitrate);
        let encoding_compositor = compositor.clone().filter(|_| !request.editable);
        let composition = Composition::new(core.shared().events(), camera.as_ref().map(|camera| camera.feed.clone()));
        let diagnostics = core.shared().diagnostics();
        let encoders = core.make_encoders(move |sink, tracks| {
            let encoder = VideoEncoder::new(width, height, frame_rate, video_bitrate, sink)?;
            let audio = (0..tracks).map(|_| AacEncoder::new(SAMPLE_RATE, CHANNELS, audio_bitrate)).collect::<Result<Vec<_>, _>>()?;
            Ok((Video { encoder, compositor: encoding_compositor, composition, diagnostics }, audio))
        })?;

        // The picture's stream carries the sound too when its filter is the sound's.
        let picture_sound = if audio_filter.is_none() { system_input } else { None };
        let config = unsafe { SCStreamConfiguration::new() };
        unsafe {
            config.setWidth(request.width as usize);
            config.setHeight(request.height as usize);
            let interval = Pacer::requested_interval_ns(request.frame_rate, std::env::var(INTERVAL_ENV).ok().as_deref()) as i64;
            config.setMinimumFrameInterval(CMTime { value: interval, timescale: 1_000_000_000, flags: CMTimeFlags::Valid, epoch: 0 });
            config.setPixelFormat(PIXEL_FORMAT_420V);
            config.setShowsCursor(true);
            config.setQueueDepth(6);
            if let Some(rect) = source_rect {
                config.setSourceRect(rect);
            }
            config.setCapturesAudio(picture_sound.is_some());
            if picture_sound.is_some() {
                config.setSampleRate(SAMPLE_RATE as isize);
                config.setChannelCount(CHANNELS as isize);
                config.setExcludesCurrentProcessAudio(true);
            }
        }
        let window_fit = matches!(request.source, Source::Window(_)).then(|| Arc::new(WindowFit::new(&config, request.width, request.height)));
        let mut streams = vec![Stream::new(&filter.filter, &config, core.shared(), true, picture_sound, window_fit.clone(), "picture")?];
        if let (Some(audio_filter), Some(input)) = (audio_filter.as_ref(), system_input) {
            streams.push(Stream::new(audio_filter, &audio_only_config(), core.shared(), false, Some(input), None, "sound")?);
        }
        // Once nothing before the session can fail: the fit and the picture's stream hold each other until `halt`.
        if let Some(fit) = window_fit.as_ref() {
            fit.attach(&streams[0].stream.0);
        }
        let mut session = Session {
            streams,
            microphone: None,
            camera,
            compositor: compositor.clone(),
            preview: None,
            camera_track,
            camera_recording: None,
            camera_hidden: Arc::new(AtomicBool::new(false)),
            editable: request.editable,
            frame_rate: request.frame_rate,
            window_watch: None,
            window_id: None,
            window_fit,
            core,
        };
        for (index, stream) in session.streams.iter().enumerate() {
            let what = if index == 0 { "starting capture" } else { "starting the sound's capture" };
            if let Err(error) = stream.start(what) {
                session.halt();
                return Err(error);
            }
        }
        mark("stream start");
        if let Source::Window(id) = request.source {
            // A window closed before the recording starts fails the start as `window_unavailable`; after, it stops it.
            let shared = session.core.shared();
            session.window_watch = Some(WindowWatch::start(id as u32, move || shared.source_closed("the window was closed".into())));
            session.window_id = Some(id as u32);
        }
        if let (Some(device), Some(input)) = (request.audio.microphone.as_ref(), microphone_input) {
            match MicrophoneCapture::start(device.as_deref(), session.core.shared(), input) {
                Ok(microphone) => session.microphone = Some(microphone),
                Err(error) => {
                    session.halt();
                    return Err(error);
                }
            }
            mark("microphone start");
        }
        if let Err(error) = Core::<Mac>::encoders_made(encoders) {
            session.halt();
            return Err(error);
        }
        mark("encoders (made alongside)");
        if let Err(error) = session.core.first_frame(FIRST_FRAME_TIMEOUT, core::missing_frame_code(&request.source)) {
            session.halt();
            return Err(error);
        }
        mark("first frame");
        if let Some(camera) = session.camera.as_ref() {
            eprintln!("camera: after preparing {}", camera.state());
        }
        // Every session has its preview (plan 075, D19/D20: the Recording Studio shows the screen with or without the
        // camera), watched only when asked: the stream starts in the time Settings takes to show it. Without a camera
        // it renders the screen alone through a compositor of its own, hidden, which the recording's frames never use.
        let preview_compositor = compositor.or_else(|| {
            let made = Compositor::new(request.width, request.height, crate::camera_layout::Layout::default(), Arc::new(super::camera::Feed::default()));
            match made {
                Ok(made) => {
                    made.set_hidden(true);
                    Some(Arc::new(made))
                }
                Err(detail) => {
                    eprintln!("preview: no compositor ({detail})");
                    None
                }
            }
        });
        if let Some(compositor) = preview_compositor {
            // A preview is a convenience: without one Settings shows no picture, and the recording goes on.
            match Preview::start(session.core.shared(), compositor, camera_request.as_ref().is_some_and(|wanted| wanted.preview)) {
                Ok(preview) => session.preview = Some(preview),
                Err(error) => eprintln!("camera: no preview ({}: {})", error.code, error.detail),
            }
        }
        let prepared = Prepared {
            width: request.width,
            height: request.height,
            sample_rate: SAMPLE_RATE,
            channels: CHANNELS,
            priming_frames: session.core.priming(),
            excluded_apps: filter.excluded_apps,
            hidden_windows: filter.hidden_windows,
            warnings: filter
                .warnings
                .into_iter()
                .chain(session.microphone.as_ref().and_then(|microphone| microphone.note.clone()))
                .chain(camera_note)
                .chain(request.editable.then(|| {
                    format!(
                        "editable recording: {} sound track(s){}",
                        session.core.sound_tracks(),
                        if session.camera_track.is_some() { ", the camera on its own track" } else { "" }
                    )
                }))
                .chain(frame_log.map(|path| format!("per-frame log: {}", path.display())))
                .collect(),
            timings: format!("{}; total {} ms", timings.join(", "), began.elapsed().as_millis()),
            microphone: session.microphone.as_ref().map(|microphone| microphone.name.clone()),
        };
        Ok((session, prepared))
    }

    /// The camera's bubble and whether it is shown, from the next frame on (plan 075, D7 and D13); while it is hidden
    /// the screen alone is encoded, at today's pace for a still screen. Answers false without a camera.
    pub fn set_camera(&self, layout: crate::camera_layout::Layout, hidden: bool) -> bool {
        let Some(compositor) = self.compositor.as_ref() else { return false };
        compositor.set_layout(layout);
        compositor.set_hidden(hidden);
        // An editable recording's screen never holds the camera: its own track goes black while it is hidden.
        if self.editable {
            self.camera_hidden.store(hidden, Ordering::Release);
        } else {
            self.core.encode_every_slot(!hidden);
        }
        eprintln!("camera: layout {:?}, {}", compositor.layout(), if hidden { "hidden" } else { "shown" });
        true
    }

    /// Whether the preview is watched (plan 075 step 7): Settings shows it, or no longer does. Answers false without a
    /// camera, whose session makes no preview.
    pub fn set_preview(&self, watching: bool) -> bool {
        let Some(preview) = self.preview.as_ref() else { return false };
        // A new watcher has a new decoder, which can start only at a key frame.
        preview.control.watch(watching);
        eprintln!("camera: preview {}", if watching { "watched" } else { "not watched" });
        true
    }

    /// The preview's frames a second (plan 092, D1): one of the Studio's rates, from a frame made at once; false
    /// without a preview or for another rate.
    pub fn set_preview_rate(&self, fps: u32) -> bool {
        self.preview.as_ref().is_some_and(|preview| preview.control.set_rate(fps))
    }

    /// What the preview shows (plan 092, D3), from a key frame made at once; the recording is unchanged. False without
    /// a preview.
    pub fn set_preview_view(&self, view: PreviewView) -> bool {
        let Some(preview) = self.preview.as_ref() else { return false };
        preview.control.set_view(view);
        true
    }

    /// A key frame at the preview's next frame time (plan 084): the Studio's page caught up after chunks were dropped.
    /// False without a preview, or while it is not watched.
    pub fn request_preview_key(&self) -> bool {
        self.preview.as_ref().is_some_and(|preview| preview.control.request_key())
    }

    /// Whether the inputs' levels are told (plan 075, D19).
    pub fn watch_levels(&self, watching: bool) -> bool {
        self.core.watch_levels(watching);
        true
    }

    /// Mutes system audio and the microphone, or not, from their next sound on (D19).
    pub fn set_muted(&self, system: bool, microphone: bool) -> bool {
        self.core.set_muted(system, microphone);
        eprintln!("audio: system {}, microphone {}", if system { "muted" } else { "on" }, if microphone { "muted" } else { "on" });
        true
    }

    /// The inputs' volumes in dB from their next sound on (plan 075, D21).
    pub fn set_gains(&self, system_db: f64, microphone_db: f64) -> bool {
        self.core.set_gains(system_db, microphone_db);
        true
    }

    /// Records `device` from now on (plan 079, D3; `None` the system's default input); the outcome is told as an event.
    /// Answers false when the session records no microphone.
    pub fn switch_microphone(&self, device: Option<String>) -> bool {
        let Some(microphone) = self.microphone.as_ref() else { return false };
        microphone.switch(device);
        true
    }

    /// Starts the file at this moment: the newest frame is its first, a key frame at time zero.
    pub fn record(&mut self) -> Result<(), CaptureError> {
        // Minimized, hidden or closed during the countdown: the start does not happen (D20), rather than starting the
        // file with the picture from before (plan 103 step 6, interrogate).
        if let Some(id) = self.window_id
            && !window_on_screen(id)
        {
            return Err(CaptureError::new(crate::core::WINDOW_UNAVAILABLE, "the window was minimized, hidden or closed before the recording began"));
        }
        self.core.record()?;
        if let (Some(track), Some(camera)) = (self.camera_track.as_ref(), self.camera.as_ref()) {
            self.camera_recording = Some(track.start(self.core.shared(), camera.feed.clone(), self.frame_rate, self.camera_hidden.clone())?);
        }
        Ok(())
    }

    /// Stops capture and the encoders; the file is finished in the background (`Finishing::wait`).
    pub fn stop(mut self) -> (Stopped, Finishing) {
        let stop_ns = now_ns();
        let drained = self.core.drain(stop_ns);
        self.halt();
        self.core.end(stop_ns, drained)
    }

    /// Ends capture and frame refreshes; frames and sound arriving afterwards are ignored.
    fn halt(&mut self) {
        if let Some(watch) = self.window_watch.take() {
            watch.stop();
        }
        if let Some(fit) = self.window_fit.take() {
            fit.detach();
        }
        self.core.halt();
        for stream in &self.streams {
            stream.stop();
        }
        if let Some(microphone) = self.microphone.take() {
            microphone.stop();
        }
        if let Some(preview) = self.preview.take() {
            preview.stop();
        }
        // Before the core ends the file: every camera sample reaches the writer first.
        if let Some(recording) = self.camera_recording.take() {
            recording.stop();
        }
        self.camera_track = None;
        if let Some(camera) = self.camera.take() {
            // The capture host's stderr reaches main's log; the core closes the camera in `halted`, below.
            eprintln!("camera: at the stop {}", camera.state());
        }
        self.core.halted();
        // Once `halted` has joined the threads that compose, so every frame is counted.
        if let Some(ages) = self.compositor.as_ref().and_then(|compositor| compositor.camera_ages()) {
            eprintln!("camera: {ages}");
        }
    }

    /// Releases a prepared session that never recorded: the file stays empty and main removes it.
    pub fn cancel(mut self) {
        self.halt();
        self.core.release();
    }

    pub fn frames_seen(&self) -> u64 {
        self.core.frames_seen()
    }

    /// The session's stage figures, when the development switch asks for them (plan 083).
    pub fn diagnostics(&self) -> Option<Arc<core::Diagnostics>> {
        self.core.shared().diagnostics()
    }

    /// The recording's health, read once a second while it runs (plan 100 step 4).
    pub fn health(&self) -> Arc<core::health::Health> {
        self.core.shared().health()
    }
}

impl Drop for Session {
    /// A session dropped without `stop` or `cancel` (its owner went away) still ends capture.
    fn drop(&mut self) {
        if !self.core.stopping() {
            self.halt();
        }
    }
}

#[cfg(test)]
mod preview_test {
    use std::sync::Mutex;

    use super::*;
    use crate::writer::WriteFailure;

    #[derive(Default)]
    struct Chunks(Mutex<Vec<core::PreviewChunk>>);

    impl Events for Chunks {
        fn progress(&self, _bytes: u64) {}
        fn write_failed(&self, _failure: WriteFailure) {}
        fn capture_failed(&self, _code: &'static str, _detail: String) {}
        fn microphone_lost(&self, _detail: String) {}
        fn microphone_resumed(&self, _detail: String) {}
        fn preview(&self, chunk: core::PreviewChunk) {
            self.0.lock().unwrap().push(chunk);
        }
    }

    #[derive(Default)]
    struct Told(Mutex<Vec<String>>);

    impl Events for Told {
        fn progress(&self, _bytes: u64) {}
        fn write_failed(&self, _failure: WriteFailure) {}
        fn capture_failed(&self, _code: &'static str, _detail: String) {}
        fn microphone_lost(&self, _detail: String) {}
        fn microphone_resumed(&self, _detail: String) {}
        fn camera_lost(&self, detail: String) {
            self.0.lock().unwrap().push(format!("lost: {detail}"));
        }
        fn camera_resumed(&self, detail: String) {
            self.0.lock().unwrap().push(format!("resumed: {detail}"));
        }
    }

    #[test]
    fn a_composition_failure_loses_the_camera_once_and_not_the_frame() {
        let told = Arc::new(Told::default());
        let feed = Arc::new(super::super::camera::Feed::default());
        let composition = Composition::new(told.clone(), Some(feed.clone()));
        assert_eq!(composition.picture(Ok(1)), Some(1));
        assert_eq!(composition.picture::<u32>(Err("command buffer failed".into())), None);
        assert_eq!(composition.picture::<u32>(Err("command buffer failed".into())), None);
        // Its recovery before the camera's first frame is not its return (plan 090): the camera tells that frame itself.
        // Recovery while the camera delivers is told by the Feed (`CameraFeed::composed_again`, the core's tests).
        assert_eq!(composition.picture(Ok(2)), Some(2));
        // Lost again after recovering: a second dropout is told; with the camera itself lost meanwhile, the recovery is
        // not told either, as the camera tells its own return when it delivers.
        assert_eq!(composition.picture::<u32>(Err("texture".into())), None);
        feed.lose("the camera was disconnected".into(), true, &*told);
        assert_eq!(composition.picture(Ok(3)), Some(3));
        assert_eq!(
            *told.0.lock().unwrap(),
            ["lost: composing the camera failed: command buffer failed", "lost: composing the camera failed: texture", "lost: the camera was disconnected"]
        );
    }

    #[test]
    fn the_preview_is_an_h264_stream_whose_key_frames_carry_the_avcc_record() {
        let camera = Arc::new(super::super::camera::Feed::default());
        let compositor = Compositor::new(1280, 720, crate::camera_layout::Layout::default(), camera).unwrap();
        let chunks = Arc::new(Chunks::default());
        let sink = Arc::new(core::PreviewSink::new(chunks.clone()));
        let (width, height) = compositor.preview_size();
        let encoder = VideoEncoder::for_preview(width, height, PREVIEW_ENCODER_FPS, PREVIEW_BITRATE, sink).unwrap();
        let screen = super::super::compositor::test_frame(1280, 720);
        for n in 0..5u64 {
            let picture = compositor.preview(&screen, PreviewView::Composed).unwrap();
            encoder.encode(&picture, 1_000_000_000 + n * 66_666_667, n == 0).unwrap();
        }
        encoder.flush();
        let chunks = chunks.0.lock().unwrap();
        assert_eq!(chunks.len(), 5, "{chunks:?}");
        let first = &chunks[0];
        assert!(first.key && (first.width, first.height) == (960, 540));
        // An avcC record starts with version 1, then the profile the codec string is made of.
        assert_eq!(first.description.as_ref().map(|d| d[0]), Some(1));
        // Constrained Baseline (profile 66, constraint flag 1), which decoders show without holding frames back.
        assert_eq!(first.description.as_ref().map(|d| (d[1], d[2] & 0x40)), Some((66, 0x40)));
        assert!(chunks[1..].iter().all(|chunk| !chunk.key && chunk.description.is_none()));
        assert_eq!(chunks[1].timestamp_us - first.timestamp_us, 66_666);
        // AVCC: the first NAL unit's 4-byte length fits in the chunk.
        let length = u32::from_be_bytes(first.data[..4].try_into().unwrap()) as usize;
        assert!(length + 4 <= first.data.len());
    }
}

#[cfg(test)]
#[path = "editable_bench.rs"]
mod editable_bench;
