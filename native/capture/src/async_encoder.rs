//! Driving an asynchronous H.264 encoder (plan 078 step 4): a GPU's hardware encoder on Windows, a Media Foundation
//! transform that asks for input (`NeedInput`) and announces output (`HaveOutput`) through events instead of answering
//! each call. The driver is the platform-independent half, so it is tested with a fake encoder that stalls, fails and
//! changes its format; win/hardware.rs is the transform itself.
//!
//! None of the practice it follows trusts a hardware encoder without a way back (Cap at revision `83237e9`, read for
//! design only, OBS and Chromium): an encoder that takes input and gives nothing back, refuses input again and again,
//! is silent for 5 s or reports an error ends here. Before its first sample reached the muxer, the frames it still
//! holds go back to the caller, which records them with the software encoder instead; after that, the recording ends
//! with what was written, as a capture failure.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use crate::avc;
use crate::core::VideoSink;
use crate::timing::NANOS_PER_SECOND;
use crate::writer::Media;

/// What the encoder announces.
#[derive(Debug)]
pub enum EncoderEvent {
    NeedInput,
    HaveOutput,
    DrainComplete,
    Error(String),
}

/// What one call for output gave.
#[derive(Debug)]
pub enum Output {
    /// Annex B H.264 and its time in 100 ns units.
    Sample { data: Vec<u8>, time: i64 },
    /// The encoder settled another output format and goes on.
    StreamChanged,
    /// Nothing after all.
    Nothing,
}

/// The transform the driver feeds; its events come into the driver's channel as `Message::Event`.
pub trait AsyncTransform {
    type Frame;
    /// Queues `frame` at `time` (100 ns units from the first frame), lasting `duration`, a key frame when asked.
    fn input(&mut self, frame: &Self::Frame, time: i64, duration: i64, key_frame: bool) -> Result<(), String>;
    /// Takes the output a `HaveOutput` announced.
    fn output(&mut self) -> Result<Output, String>;
    /// Asks for everything queued; `DrainComplete` follows.
    fn drain(&mut self) -> Result<(), String>;
    /// Starts a new stream after a drain: an asynchronous transform asks for no input after `DrainComplete` until it
    /// is told the stream starts again (Microsoft's "Asynchronous MFTs", Draining), its pending requests end with the
    /// old stream, and the first sample after a drain is marked a discontinuity (MFT_MESSAGE_COMMAND_DRAIN). Called
    /// only when a frame follows a drain, so an encoder primed with one frame and drained (the camera track's parameter
    /// sets) goes on taking frames, and a final drain never restarts anything.
    fn restart(&mut self) -> Result<(), String> {
        Ok(())
    }
}

pub enum Message<F> {
    Frame {
        frame: F,
        pts_ns: u64,
        key_frame: bool,
    },
    /// Answered once every queued frame's sample has reached the sink.
    Flush(Sender<()>),
    Event(EncoderEvent),
    /// The encoder is no longer wanted. Its event callback keeps a sender, so the channel itself never closes.
    Close,
}

/// When the encoder is given up on.
#[derive(Clone, Copy, Debug)]
pub struct Watchdog {
    /// Frames taken without a sample coming back.
    pub inputs_without_output: u32,
    /// Input refused this many times in a row.
    pub input_failures: u32,
    /// No sample for this long while frames are waiting for one, or no `DrainComplete` this long after a drain.
    pub silence: Duration,
}

impl Default for Watchdog {
    fn default() -> Self {
        Self { inputs_without_output: 60, input_failures: 3, silence: Duration::from_secs(5) }
    }
}

/// How the driver ended.
pub enum Ended<F> {
    /// `Close` came, or the channel closed: the encoder is no longer wanted.
    Closed,
    /// The encoder failed. `fallback` holds what the caller can record another way when no sample had reached the
    /// sink yet: every frame not yet encoded, in order, and a flush still to answer; `None` once one had, and then
    /// `unanswered` holds a flush still waiting, to let go only once the failure is reported, so whoever waits on it
    /// finds the failure (an export's `drained`).
    Failed { detail: String, fallback: Option<Fallback<F>>, unanswered: Option<Sender<()>> },
}

pub struct Fallback<F> {
    pub frames: Vec<(F, u64, bool)>,
    pub flush: Option<Sender<()>>,
}

struct Queued<F> {
    frame: F,
    pts_ns: u64,
    key_frame: bool,
}

/// Feeds `transform` the frames that arrive on `messages` as it asks for them and sends its samples to `sink`: the
/// format once, from the first sample's parameter sets, then each sample at the capture time of the frame it encodes.
/// A key frame comes at least every second of presentation time, as on macOS. Returns when the channel closes or the
/// encoder fails; the sink hears nothing of a failure, which is the caller's to report or recover from.
pub fn drive<T: AsyncTransform>(
    transform: &mut T,
    messages: &Receiver<Message<T::Frame>>,
    sink: &Arc<dyn VideoSink>,
    shape: (u32, u32, u32),
    watchdog: Watchdog,
) -> Ended<T::Frame> {
    drive_held(transform, messages, sink, shape, watchdog, &|| false)
}

/// `drive`, with the watchdog's clock stopped while `held` says the frames' source holds them back on purpose (an
/// export paused while a recording runs): an encoder that keeps a picture until the next one comes is not silent then.
pub fn drive_held<T: AsyncTransform>(
    transform: &mut T,
    messages: &Receiver<Message<T::Frame>>,
    sink: &Arc<dyn VideoSink>,
    (width, height, frame_rate): (u32, u32, u32),
    watchdog: Watchdog,
    held: &dyn Fn() -> bool,
) -> Ended<T::Frame> {
    let frame_duration = 10_000_000 / i64::from(frame_rate.max(1));
    // Frames waiting for the encoder to ask, and frames it took, by encoder time, until their sample comes back.
    let mut waiting: VecDeque<Queued<T::Frame>> = VecDeque::new();
    let mut taken: VecDeque<(i64, Queued<T::Frame>)> = VecDeque::new();
    let mut asked = 0u32;
    let mut origin: Option<u64> = None;
    let mut last_key: Option<u64> = None;
    let mut format_sent = false;
    let mut since_output = 0u32;
    let mut refused = 0u32;
    // Every frame refused and left out, for the log.
    let mut refusals = 0u64;
    // Since when frames have waited for a sample, or a drain for its end.
    let mut silent_since: Option<Instant> = None;
    let mut flush: Option<Sender<()>> = None;
    let mut draining = false;
    // Drained, and to be restarted before the next frame goes in.
    let mut restart_due = false;

    let failed =
        |detail: String, format_sent: bool, taken: VecDeque<(i64, Queued<T::Frame>)>, waiting: VecDeque<Queued<T::Frame>>, flush: Option<Sender<()>>| {
            if format_sent {
                return Ended::Failed { detail, fallback: None, unanswered: flush };
            }
            let frames = taken.into_iter().map(|(_, q)| q).chain(waiting).map(|q| (q.frame, q.pts_ns, q.key_frame)).collect();
            Ended::Failed { detail, fallback: Some(Fallback { frames, flush }), unanswered: None }
        };

    loop {
        if restart_due && !waiting.is_empty() && !draining {
            restart_due = false;
            if let Err(detail) = transform.restart() {
                return failed(format!("restarting the encoder after a drain failed: {detail}"), format_sent, taken, waiting, flush);
            }
        }
        // Feed what the encoder asked for.
        while asked > 0 && !draining {
            let Some(next) = waiting.pop_front() else { break };
            let origin = *origin.get_or_insert(next.pts_ns);
            let due = last_key.is_none_or(|last| next.pts_ns.saturating_sub(last) >= NANOS_PER_SECOND);
            let key_frame = next.key_frame || due;
            let time = (next.pts_ns.saturating_sub(origin) / 100) as i64;
            match transform.input(&next.frame, time, frame_duration, key_frame) {
                Ok(()) => {
                    asked -= 1;
                    refused = 0;
                    since_output += 1;
                    if key_frame {
                        last_key = Some(next.pts_ns);
                    }
                    silent_since.get_or_insert_with(Instant::now);
                    taken.push_back((time, next));
                    if since_output > watchdog.inputs_without_output {
                        let detail = format!("the encoder took {since_output} frames without giving one back");
                        return failed(detail, format_sent, taken, waiting, flush);
                    }
                }
                Err(detail) => {
                    refused += 1;
                    // Before a sample reached the muxer nothing is lost by giving up at once: the software encoder
                    // takes every frame, this one included (review of plan 078).
                    if !format_sent || refused >= watchdog.input_failures {
                        waiting.push_front(next);
                        return failed(format!("the encoder refused {refused} frames in a row: {detail}"), format_sent, taken, waiting, flush);
                    }
                    // This frame is left out, told to the sink (a recording counts it, an export fails on it); the next
                    // one is tried at the next request. The encoder's own error goes to the log, which the sink's
                    // count cannot carry: the first few, then one in a hundred, so an encoder refusing now and then
                    // does not flood it.
                    refusals += 1;
                    if refusals <= 3 || refusals.is_multiple_of(100) {
                        eprintln!("H.264 encoder: a frame was refused and left out ({refusals} so far): {detail}");
                    }
                    asked -= 1;
                    sink.dropped();
                }
            }
        }
        // Frames waiting for the encoder to ask are outstanding work too: an encoder that never asks, or stops asking,
        // is given up by the watchdog instead of holding them, and a flush behind them, forever.
        if !waiting.is_empty() && silent_since.is_none() {
            silent_since = Some(Instant::now());
        }
        // Every queued frame is in: a flush can drain.
        // Nothing went in since the last drain (the camera track's encoder, primed and stopped before the camera gave a
        // frame): already drained, so answered at once rather than drained again without a new stream.
        if flush.is_some() && !draining && waiting.is_empty() && taken.is_empty() && restart_due {
            if let Some(done) = flush.take() {
                let _ = done.send(());
            }
            silent_since = None;
        }
        if flush.is_some() && !draining && waiting.is_empty() {
            if let Err(detail) = transform.drain() {
                return failed(format!("draining the encoder failed: {detail}"), format_sent, taken, waiting, flush);
            }
            draining = true;
            silent_since = Some(Instant::now());
        }

        let message = match messages.recv_timeout(Duration::from_millis(250)) {
            Ok(message) => Some(message),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return Ended::Closed,
        };
        match message {
            None => {}
            Some(Message::Close) => return Ended::Closed,
            Some(Message::Frame { frame, pts_ns, key_frame }) => waiting.push_back(Queued { frame, pts_ns, key_frame }),
            Some(Message::Flush(done)) => match flush {
                // One flush at a time; a second is answered with the first.
                Some(_) => drop(done),
                None => flush = Some(done),
            },
            Some(Message::Event(EncoderEvent::NeedInput)) => asked += 1,
            // A format change leaves the announced output where it was: it is asked for again at once (a few times).
            Some(Message::Event(EncoderEvent::HaveOutput)) => {
                match (0..4).map(|_| transform.output()).find(|output| !matches!(output, Ok(Output::StreamChanged))).unwrap_or(Ok(Output::Nothing)) {
                    Ok(Output::Sample { data, time }) => {
                        // Checked before any frame is let go, so a fallback still has them all.
                        let format = if format_sent {
                            None
                        } else {
                            let Some((sps, pps)) = avc::parameter_sets(&data) else {
                                return failed("the first H.264 sample has no parameter sets".into(), format_sent, taken, waiting, flush);
                            };
                            Some(avc::decoder_config(sps, pps))
                        };
                        // Frames before this sample's that gave none were dropped by the encoder.
                        while taken.front().is_some_and(|(queued, _)| *queued < time) {
                            taken.pop_front();
                            sink.dropped();
                        }
                        let pts_ns = match taken.front() {
                            Some((queued, _)) if *queued == time => taken.pop_front().map(|(_, q)| q.pts_ns).unwrap_or_default(),
                            _ => origin.unwrap_or(0) + time.max(0) as u64 * 100,
                        };
                        if let Some(avcc) = format {
                            sink.media(Media::VideoFormat { avcc, width: width as u16, height: height as u16 });
                            format_sent = true;
                        }
                        let (data, sync) = avc::sample(&data);
                        sink.media(Media::Video { data, pts_ns, sync });
                        since_output = 0;
                        silent_since = (!taken.is_empty() || !waiting.is_empty() || draining).then(Instant::now);
                    }
                    Ok(Output::StreamChanged | Output::Nothing) => {}
                    Err(detail) => return failed(format!("reading the encoder's output failed: {detail}"), format_sent, taken, waiting, flush),
                }
            }
            Some(Message::Event(EncoderEvent::DrainComplete)) => {
                draining = false;
                // Frames still without a sample once drained were dropped by the encoder: told before the flush is
                // answered, so whoever waits on it hears of them first.
                for _ in taken.drain(..) {
                    sink.dropped();
                }
                if let Some(done) = flush.take() {
                    let _ = done.send(());
                }
                silent_since = None;
                // The old stream's requests end with it; a frame that follows restarts the encoder first.
                asked = 0;
                restart_due = true;
            }
            Some(Message::Event(EncoderEvent::Error(detail))) => {
                return failed(format!("the encoder reported an error: {detail}"), format_sent, taken, waiting, flush);
            }
        }
        // Held on purpose: the silence counts from when the hold ends. Never once a flush came: it comes after the last
        // picture was given, so an encoder that does not take the rest or finish the drain is stuck, paused or not.
        if flush.is_none() && !draining && held() && silent_since.is_some() {
            silent_since = Some(Instant::now());
        }
        if silent_since.is_some_and(|since| since.elapsed() >= watchdog.silence) {
            let what = if draining { "finish draining" } else { "give a frame back" };
            return failed(format!("the encoder did not {what} within {} s", watchdog.silence.as_secs()), format_sent, taken, waiting, flush);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::sync::mpsc::channel;

    /// An Annex B key frame with its parameter sets, and a delta frame.
    const KEY: &[u8] = &[0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, 0, 0, 0, 1, 0x65, 0x88];
    const DELTA: &[u8] = &[0, 0, 0, 1, 0x41, 0x9a];

    #[derive(Default)]
    struct Collect(Mutex<Vec<Media>>, std::sync::atomic::AtomicU32);
    impl VideoSink for Collect {
        fn media(&self, media: Media) {
            self.0.lock().unwrap().push(media);
        }
        fn failed(&self, detail: String) {
            panic!("the driver reports nothing itself: {detail}");
        }
        fn dropped(&self) {
            self.1.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Behaviour {
        /// Asks again at once and gives each frame back.
        Healthy,
        /// Takes frames and gives nothing back, asking again each time.
        Hoards,
        /// Refuses every frame.
        Refuses,
        /// Gives the first two frames back, then reports an error.
        FailsAfterTwo,
        /// Announces a format change before each output.
        ChangesFormat,
        /// Never asks for input.
        Silent,
    }

    struct Fake {
        events: Sender<Message<u32>>,
        behaviour: Behaviour,
        /// Times of frames taken and not yet given back.
        pending: VecDeque<i64>,
        outputs: u32,
        changed: bool,
        keys: Vec<bool>,
        /// Drained and not yet told the stream starts again: as Media Foundation's, it asks for and takes nothing.
        drained: bool,
        /// The input, counted from 0, whose sample the encoder loses.
        lose: Option<u32>,
        /// Refuses to start a stream again after a drain.
        restart_fails: bool,
        restarts: u32,
        drains: u32,
        inputs: u32,
        /// Never finishes a drain.
        stuck_drain: bool,
    }

    impl Fake {
        fn new(events: Sender<Message<u32>>, behaviour: Behaviour) -> Self {
            if behaviour != Behaviour::Silent {
                events.send(Message::Event(EncoderEvent::NeedInput)).unwrap();
            }
            Self {
                events,
                behaviour,
                pending: VecDeque::new(),
                outputs: 0,
                changed: false,
                keys: Vec::new(),
                drained: false,
                lose: None,
                restart_fails: false,
                restarts: 0,
                drains: 0,
                inputs: 0,
                stuck_drain: false,
            }
        }
        fn event(&self, event: EncoderEvent) {
            let _ = self.events.send(Message::Event(event));
        }
    }

    impl AsyncTransform for Fake {
        type Frame = u32;
        fn input(&mut self, _frame: &u32, time: i64, _duration: i64, key_frame: bool) -> Result<(), String> {
            if self.drained {
                return Err("MF_E_NOTACCEPTING".into());
            }
            if self.behaviour == Behaviour::Refuses {
                self.event(EncoderEvent::NeedInput);
                return Err("E_FAIL".into());
            }
            self.keys.push(key_frame);
            self.inputs += 1;
            if self.lose == Some(self.inputs - 1) {
                self.event(EncoderEvent::NeedInput);
                return Ok(());
            }
            self.pending.push_back(time);
            if self.behaviour == Behaviour::Silent {
                return Ok(());
            }
            if self.behaviour != Behaviour::Hoards {
                self.event(EncoderEvent::HaveOutput);
            }
            self.event(EncoderEvent::NeedInput);
            Ok(())
        }
        fn output(&mut self) -> Result<Output, String> {
            // As Media Foundation does: the announced output stays pending, with no new event for it.
            if self.behaviour == Behaviour::ChangesFormat && !self.changed {
                self.changed = true;
                return Ok(Output::StreamChanged);
            }
            self.changed = false;
            let Some(time) = self.pending.pop_front() else { return Ok(Output::Nothing) };
            self.outputs += 1;
            if self.behaviour == Behaviour::FailsAfterTwo && self.outputs == 2 {
                self.event(EncoderEvent::Error("MF_E_HW_MFT_FAILED_START_STREAMING".into()));
            }
            Ok(Output::Sample { data: if self.outputs == 1 { KEY.to_vec() } else { DELTA.to_vec() }, time })
        }
        fn drain(&mut self) -> Result<(), String> {
            self.drains += 1;
            if self.stuck_drain {
                return Ok(());
            }
            for _ in 0..self.pending.len() {
                self.event(EncoderEvent::HaveOutput);
            }
            self.event(EncoderEvent::DrainComplete);
            self.drained = true;
            Ok(())
        }
        fn restart(&mut self) -> Result<(), String> {
            self.restarts += 1;
            if self.restart_fails {
                return Err("MF_E_INVALIDREQUEST".into());
            }
            self.drained = false;
            if self.behaviour != Behaviour::Silent {
                self.event(EncoderEvent::NeedInput);
            }
            Ok(())
        }
    }

    const FAST: Watchdog = Watchdog { inputs_without_output: 10, input_failures: 3, silence: Duration::from_millis(400) };

    /// Runs `frames` frames 33 ms apart through a fake that behaves so, then a flush, and returns what the sink got,
    /// how the driver ended and whether the flush was answered.
    fn run(behaviour: Behaviour, frames: u32) -> (Vec<Media>, Ended<u32>, bool, Vec<bool>) {
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), behaviour);
        let start = 1_000 * NANOS_PER_SECOND;
        for n in 0..frames {
            sender.send(Message::Frame { frame: n, pts_ns: start + u64::from(n) * 33_333_333, key_frame: n == 0 }).unwrap();
        }
        let (done, flushed) = channel();
        sender.send(Message::Flush(done)).unwrap();
        // After the drain's events, which the fake sends as the flush is handled.
        let closer = sender.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            let _ = closer.send(Message::Close);
        });
        drop(sender);
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        let ended = drive(&mut fake, &messages, &as_sink, (640, 360, 30), FAST);
        let media = std::mem::take(&mut *sink.0.lock().unwrap());
        (media, ended, flushed.try_recv().is_ok(), fake.keys)
    }

    #[test]
    fn an_encoder_primed_with_one_frame_and_drained_goes_on_taking_frames() {
        // The camera track's priming: one frame and a flush waited for, then the recording's frames and its last flush.
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Healthy);
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        let driver = std::thread::spawn(move || matches!(drive(&mut fake, &messages, &as_sink, (640, 360, 30), FAST), Ended::Closed));
        let start = 1_000 * NANOS_PER_SECOND;
        let wait = Duration::from_secs(2);
        sender.send(Message::Frame { frame: 0, pts_ns: start, key_frame: true }).unwrap();
        let (primed, primed_answer) = channel();
        sender.send(Message::Flush(primed)).unwrap();
        assert!(primed_answer.recv_timeout(wait).is_ok(), "the priming flush is answered");
        for n in 1..6u32 {
            sender.send(Message::Frame { frame: n, pts_ns: start + u64::from(n) * 33_333_333, key_frame: false }).unwrap();
        }
        let (done, flushed) = channel();
        sender.send(Message::Flush(done)).unwrap();
        assert!(flushed.recv_timeout(wait).is_ok(), "the last flush is answered");
        sender.send(Message::Close).unwrap();
        assert!(driver.join().unwrap());
        assert_eq!(samples(&sink.0.lock().unwrap()).len(), 6, "every frame after the drain is encoded");
        assert_eq!(sink.1.load(std::sync::atomic::Ordering::Relaxed), 0, "none dropped");
    }

    #[test]
    fn a_flush_with_nothing_given_since_a_drain_is_answered_without_draining_again() {
        // The camera track primed at prepare and stopped before the camera gave a frame.
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Healthy);
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        let driver = std::thread::spawn(move || {
            let closed = matches!(drive(&mut fake, &messages, &as_sink, (640, 360, 30), FAST), Ended::Closed);
            (closed, fake.drains, fake.restarts)
        });
        let wait = Duration::from_secs(2);
        sender.send(Message::Frame { frame: 0, pts_ns: 1_000 * NANOS_PER_SECOND, key_frame: true }).unwrap();
        for _ in 0..2 {
            let (done, answered) = channel();
            sender.send(Message::Flush(done)).unwrap();
            assert!(answered.recv_timeout(wait).is_ok());
        }
        sender.send(Message::Close).unwrap();
        assert_eq!(driver.join().unwrap(), (true, 1, 0));
    }

    #[test]
    fn an_encoder_holding_a_picture_while_its_export_is_paused_is_not_given_up() {
        // Hoards keeps every picture until drained, as an encoder with an asynchronous depth keeps its last one while
        // no next picture comes; the export is paused (held) for longer than the watchdog's silence.
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Hoards);
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        let started = Instant::now();
        let driver = std::thread::spawn(move || {
            let held = move || started.elapsed() < Duration::from_millis(1_500);
            let watchdog = Watchdog { silence: Duration::from_secs(1), ..FAST };
            matches!(drive_held(&mut fake, &messages, &as_sink, (640, 360, 30), watchdog, &held), Ended::Closed)
        });
        sender.send(Message::Frame { frame: 0, pts_ns: 1_000 * NANOS_PER_SECOND, key_frame: true }).unwrap();
        // Past the silence (1 s) while held; the driver wakes every 250 ms, so at most 0.35 s of it counts by 1.6 s.
        std::thread::sleep(Duration::from_millis(1_600));
        let (done, answered) = channel();
        sender.send(Message::Flush(done)).unwrap();
        assert!(answered.recv_timeout(Duration::from_secs(2)).is_ok(), "drained after the pause, not given up during it");
        sender.send(Message::Close).unwrap();
        assert!(driver.join().unwrap());
        assert_eq!(samples(&sink.0.lock().unwrap()).len(), 1);
    }

    #[test]
    fn a_drain_that_never_finishes_is_given_up_even_while_the_export_is_paused() {
        // The final drain only starts once every picture was given: an encoder that does not finish it is stuck, and a
        // pause must not keep the export waiting on it for ever.
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Hoards);
        fake.stuck_drain = true;
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        sender.send(Message::Frame { frame: 0, pts_ns: 1_000 * NANOS_PER_SECOND, key_frame: true }).unwrap();
        let (done, _answered) = channel();
        sender.send(Message::Flush(done)).unwrap();
        let (told, result) = channel();
        let driver = std::thread::spawn(move || {
            let watchdog = Watchdog { silence: Duration::from_secs(1), ..FAST };
            let started = Instant::now();
            let ended = drive_held(&mut fake, &messages, &as_sink, (640, 360, 30), watchdog, &|| true);
            let _ = told.send((matches!(ended, Ended::Failed { .. }), started.elapsed()));
        });
        // Bounded: a watchdog held off by the pause would otherwise wait for ever; Close ends the driver either way.
        let outcome = result.recv_timeout(Duration::from_secs(5));
        let _ = sender.send(Message::Close);
        driver.join().unwrap();
        let (failed, took) = outcome.expect("the driver gave up within 5 s");
        assert!(failed, "given up on the stuck drain");
        assert!(took < Duration::from_secs(3), "within the silence, not held off by the pause: {took:?}");
    }

    #[test]
    fn an_encoder_that_stops_asking_before_a_flush_is_given_up_even_while_the_export_is_paused() {
        // The last picture waits for a request that never comes, so the flush cannot start its drain.
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Silent);
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        sender.send(Message::Frame { frame: 0, pts_ns: 1_000 * NANOS_PER_SECOND, key_frame: true }).unwrap();
        let (done, _answered) = channel();
        sender.send(Message::Flush(done)).unwrap();
        let (told, result) = channel();
        let driver = std::thread::spawn(move || {
            let watchdog = Watchdog { silence: Duration::from_secs(1), ..FAST };
            let started = Instant::now();
            let ended = drive_held(&mut fake, &messages, &as_sink, (640, 360, 30), watchdog, &|| true);
            let _ = told.send((matches!(ended, Ended::Failed { .. }), started.elapsed()));
        });
        // Bounded: a watchdog held off by the pause would otherwise wait for ever; Close ends the driver either way.
        let outcome = result.recv_timeout(Duration::from_secs(5));
        let _ = sender.send(Message::Close);
        driver.join().unwrap();
        let (failed, took) = outcome.expect("the driver gave up within 5 s");
        assert!(failed, "given up on the encoder that stopped asking");
        assert!(took < Duration::from_secs(3), "within the silence, not held off by the pause: {took:?}");
    }

    #[test]
    fn a_final_drain_never_restarts_the_encoder() {
        // An encoder that would refuse a new stream: the recording's or export's last flush ends without trying one.
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Healthy);
        fake.restart_fails = true;
        let start = 1_000 * NANOS_PER_SECOND;
        for n in 0..3u32 {
            sender.send(Message::Frame { frame: n, pts_ns: start + u64::from(n) * 33_333_333, key_frame: n == 0 }).unwrap();
        }
        let (done, flushed) = channel();
        sender.send(Message::Flush(done)).unwrap();
        let closer = sender.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            let _ = closer.send(Message::Close);
        });
        drop(sender);
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        let ended = drive(&mut fake, &messages, &as_sink, (640, 360, 30), FAST);
        assert!(matches!(ended, Ended::Closed));
        assert!(flushed.try_recv().is_ok());
        assert_eq!((samples(&sink.0.lock().unwrap()).len(), fake.restarts), (3, 0));
    }

    #[test]
    fn a_frame_the_encoder_gives_nothing_for_is_told_dropped() {
        // Hoards gives everything back only when drained; one taken and lost is a frame the sink must hear of.
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Healthy);
        let start = 1_000 * NANOS_PER_SECOND;
        for n in 0..3u32 {
            sender.send(Message::Frame { frame: n, pts_ns: start + u64::from(n) * 33_333_333, key_frame: n == 0 }).unwrap();
        }
        let closer = sender.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            let _ = closer.send(Message::Close);
        });
        drop(sender);
        // The second frame's output is lost: taken out of the fake before the driver reads it.
        fake.lose = Some(1);
        let sink = Arc::new(Collect::default());
        let as_sink: Arc<dyn VideoSink> = sink.clone();
        let ended = drive(&mut fake, &messages, &as_sink, (640, 360, 30), FAST);
        assert!(matches!(ended, Ended::Closed));
        assert_eq!(samples(&sink.0.lock().unwrap()).len(), 2);
        assert_eq!(sink.1.load(std::sync::atomic::Ordering::Relaxed), 1, "the lost frame is told dropped");
    }

    fn samples(media: &[Media]) -> Vec<u64> {
        media.iter().filter_map(|m| if let Media::Video { pts_ns, .. } = m { Some(*pts_ns) } else { None }).collect()
    }

    #[test]
    fn a_healthy_encoder_gives_the_format_then_each_frame_at_its_capture_time() {
        let (media, ended, flushed, keys) = run(Behaviour::Healthy, 40);
        assert!(matches!(media.first(), Some(Media::VideoFormat { width: 640, height: 360, .. })));
        let times = samples(&media);
        assert_eq!(times.len(), 40);
        assert_eq!(times[1] - times[0], 33_333_333);
        assert!(flushed, "the flush is answered once drained");
        assert!(matches!(ended, Ended::Closed));
        // A key frame at the start and then once a second has passed (frame 31, 1.03 s in).
        assert!(keys[0] && keys[31] && keys.iter().filter(|&&k| k).count() == 2, "{keys:?}");
    }

    #[test]
    fn a_format_change_is_taken_in_stride() {
        let (media, ended, flushed, _) = run(Behaviour::ChangesFormat, 5);
        assert_eq!(samples(&media).len(), 5);
        assert!(flushed && matches!(ended, Ended::Closed));
    }

    #[test]
    fn an_encoder_that_gives_nothing_back_is_given_up_with_every_frame_for_the_software_encoder() {
        let (media, ended, _, _) = run(Behaviour::Hoards, 20);
        assert!(media.is_empty());
        let Ended::Failed { detail, fallback: Some(fallback), .. } = ended else { panic!("expected a failure with a fallback") };
        assert!(detail.contains("without giving one back"), "{detail}");
        assert_eq!(fallback.frames.iter().map(|f| f.0).collect::<Vec<_>>(), (0..20).collect::<Vec<_>>(), "every frame, in order");
        assert!(fallback.flush.is_some(), "the flush is the fallback's to answer");
    }

    #[test]
    fn an_encoder_that_refuses_its_first_frame_hands_every_frame_to_the_software_encoder() {
        let (_, ended, _, _) = run(Behaviour::Refuses, 5);
        let Ended::Failed { detail, fallback: Some(fallback), .. } = ended else { panic!("expected a failure with a fallback") };
        assert!(detail.contains("refused 1 frames"), "{detail}");
        // The refused frame itself; the frames after it are still on the channel, which the fallback reads next.
        assert_eq!(fallback.frames.iter().map(|f| f.0).collect::<Vec<_>>(), [0], "nothing lost");
    }

    #[test]
    fn an_encoder_that_never_asks_for_input_is_given_up_with_its_frames_and_the_flush() {
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Silent);
        for n in 0..3 {
            sender.send(Message::Frame { frame: n, pts_ns: u64::from(n) * 33_333_333, key_frame: n == 0 }).unwrap();
        }
        let (done, _flushed) = channel();
        sender.send(Message::Flush(done)).unwrap();
        let sink: Arc<dyn VideoSink> = Arc::new(Collect::default());
        let began = Instant::now();
        let ended = drive(&mut fake, &messages, &sink, (640, 360, 30), Watchdog { silence: Duration::from_millis(300), ..FAST });
        assert!(began.elapsed() < Duration::from_secs(2), "the watchdog, not a hang");
        let Ended::Failed { detail, fallback: Some(fallback), .. } = ended else { panic!("expected a failure with a fallback") };
        assert!(detail.contains("within"), "{detail}");
        assert_eq!(fallback.frames.len(), 3);
        assert!(fallback.flush.is_some());
        drop(sender);
    }

    #[test]
    fn an_error_after_the_first_sample_ends_the_recording_without_a_fallback() {
        let (media, ended, _, _) = run(Behaviour::FailsAfterTwo, 10);
        assert_eq!(samples(&media).len(), 2);
        let Ended::Failed { detail, fallback, .. } = ended else { panic!("expected a failure") };
        assert!(detail.contains("MF_E_HW_MFT_FAILED_START_STREAMING"), "{detail}");
        assert!(fallback.is_none(), "samples reached the muxer: the recording ends instead");
    }

    #[test]
    fn a_silent_encoder_with_a_frame_waiting_ends_by_the_watchdog_not_at_once() {
        let (sender, messages) = channel();
        let mut fake = Fake::new(sender.clone(), Behaviour::Silent);
        // It never asks: the frame waits, and with nothing taken the watchdog has nothing to time yet.
        sender.send(Message::Frame { frame: 7, pts_ns: 1, key_frame: true }).unwrap();
        sender.send(Message::Event(EncoderEvent::NeedInput)).unwrap();
        let sink: Arc<dyn VideoSink> = Arc::new(Collect::default());
        let began = Instant::now();
        // Asked once, then silent: the taken frame is never given back.
        let ended = drive(&mut fake, &messages, &sink, (640, 360, 30), Watchdog { silence: Duration::from_millis(300), ..FAST });
        assert!(began.elapsed() >= Duration::from_millis(300));
        let Ended::Failed { detail, fallback: Some(fallback), .. } = ended else { panic!("expected a failure with a fallback") };
        assert!(detail.contains("did not give a frame back within"), "{detail}");
        assert_eq!(fallback.frames.len(), 1);
        drop(sender);
    }
}
