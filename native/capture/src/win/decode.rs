//! The rendered export's H.264 decoder on Windows (plan 087's editable recordings): Microsoft's H.264 decoder
//! transform, given the render's Direct3D device so it decodes on the GPU (DXVA) into its own textures, from which each
//! picture is copied into one of the render's; where the decoder will not decode on that device (WARP, a GPU without
//! H.264 decoding, a driver that refuses), it decodes in software to memory and the picture is uploaded. Either way a
//! picture comes out as an NV12 texture of exactly its size, like capture's frames, which the compositor reads and
//! either encoder takes.
//!
//! Recordings never reorder pictures and the decoder runs in low-latency mode, so a picture normally comes out for
//! each sample as it goes in; a screen picture that comes out later is still matched to its sample by order (the
//! caller's queue), while a camera decoder holding one back fails the export (win/render.rs), as the camera would be
//! shown a picture late.
//! A decoder that fails partway returns the error, and the export is run again in software (edit/render.rs).

use std::sync::{Arc, Mutex};

use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::core::Interface;

use super::capture::{Captured, Frame, Gpu, Pool};
use super::mft::{bytes, pack, sample, set_codec, set_codec_flag};
use super::{Mta, com, media_foundation};
use crate::avc;
use crate::edit::remux::VideoFormat;

/// A sample's duration given to the decoder, in 100 ns units: its times only order the samples.
const SAMPLE_DURATION: i64 = 333_333;

fn failing(what: &'static str) -> impl Fn(windows::core::Error) -> String {
    move |error| format!("{what}: {error}")
}

pub struct Decoder {
    gpu: Arc<Mta<Gpu>>,
    transform: IMFTransform,
    /// The device manager the transform decodes on, when it decodes on the GPU; kept for the transform's life.
    _manager: Option<IMFDXGIDeviceManager>,
    avcc: Vec<u8>,
    width: u32,
    height: u32,
    /// Whether pictures are decoded on the GPU, and how, for the log.
    pub on_gpu: bool,
    pub description: String,
    /// Samples given so far: the first carries the parameter sets.
    given: i64,
    pool: Pool,
    /// The staging texture a software-decoded picture is uploaded through.
    upload: Option<ID3D11Texture2D>,
}

// Every COM object here lives in the multithreaded apartment (win/mod.rs `Mta`).
unsafe impl Send for Decoder {}

impl Decoder {
    /// A decoder for `format`'s pictures on `gpu`: on the GPU when `allow_gpu` and the decoder takes the device, in
    /// software otherwise. `what` names the track in the log ("screen", "camera").
    pub fn new(gpu: &Arc<Mta<Gpu>>, format: &VideoFormat, allow_gpu: bool, what: &str) -> Result<Self, String> {
        com();
        media_foundation().map_err(|e| e.detail)?;
        let (width, height) = (u32::from(format.width), u32::from(format.height));
        let software_why = if !allow_gpu {
            "the export runs in software".to_string()
        } else if gpu.0.software {
            "no GPU (WARP)".to_string()
        } else {
            match open(&gpu.0, width, height, true) {
                Ok((transform, manager)) => {
                    eprintln!("export: the {what}'s H.264 decoder runs on the GPU (DXVA)");
                    return Ok(Self::made(gpu, format, transform, manager, format!("H.264 decoding of the {what}: on the GPU (DXVA)")));
                }
                Err(why) => {
                    eprintln!("export: the {what}'s H.264 decoder could not decode on the GPU ({why}); trying software");
                    format!("the GPU decoder could not be opened: {why}")
                }
            }
        };
        let (transform, manager) = open(&gpu.0, width, height, false).map_err(|e| {
            eprintln!("export: the {what}'s H.264 decoder could not be opened in software either ({e})");
            format!("{e} (software, after: {software_why})")
        })?;
        eprintln!("export: the {what}'s H.264 decoder runs in software ({software_why})");
        Ok(Self::made(gpu, format, transform, manager, format!("H.264 decoding of the {what}: in software ({software_why})")))
    }

    fn made(gpu: &Arc<Mta<Gpu>>, format: &VideoFormat, transform: IMFTransform, manager: Option<IMFDXGIDeviceManager>, description: String) -> Self {
        Self {
            gpu: gpu.clone(),
            on_gpu: manager.is_some(),
            transform,
            _manager: manager,
            avcc: format.avcc.clone(),
            width: u32::from(format.width),
            height: u32::from(format.height),
            description,
            given: 0,
            pool: Arc::new(Mutex::new(Vec::new())),
            upload: None,
        }
    }

    /// Decodes one sample: the pictures that came out of the decoder meanwhile, in order (normally this sample's).
    pub fn decode(&mut self, data: &[u8]) -> Result<Vec<Frame>, String> {
        let stream = avc::annex_b(&self.avcc, data, self.given == 0).ok_or("a sample could not be read back")?;
        let input = sample(&stream, self.given * SAMPLE_DURATION, SAMPLE_DURATION).map_err(failing("a decoder sample"))?;
        self.given += 1;
        unsafe { self.transform.ProcessInput(0, &input, 0) }.map_err(failing("decoding"))?;
        self.pictures()
    }

    /// Every picture the decoder still holds.
    pub fn drain(&mut self) -> Result<Vec<Frame>, String> {
        unsafe { self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0) }.map_err(failing("draining the decoder"))?;
        self.pictures()
    }

    fn pictures(&mut self) -> Result<Vec<Frame>, String> {
        let mut pictures = Vec::new();
        for decoded in ready(&self.transform, self.width, self.height)? {
            pictures.push(if self.on_gpu { self.copied(&decoded)? } else { self.uploaded(&decoded)? });
        }
        Ok(pictures)
    }

    /// A texture of the render's pool, or a new one: NV12 of the picture's size, as capture's frames are.
    fn texture(&self) -> Result<ID3D11Texture2D, String> {
        if let Some(texture) = Captured::reuse(&self.pool) {
            return Ok(texture);
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: self.width,
            Height: self.height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut made = None;
        unsafe { self.gpu.0.device.CreateTexture2D(&desc, None, Some(&mut made)) }.map_err(failing("a decoded picture's texture"))?;
        made.ok_or_else(|| "no decoded picture's texture".into())
    }

    /// A picture the decoder left in a texture of its own (often a slice of a texture array, its height rounded up to
    /// whole macroblocks): its visible part copied into one of the render's, so the decoder's is free again at once.
    fn copied(&self, decoded: &IMFSample) -> Result<Frame, String> {
        let buffer = unsafe { decoded.GetBufferByIndex(0) }.map_err(failing("a decoded picture's buffer"))?;
        let surface: IMFDXGIBuffer = buffer.cast().map_err(failing("a decoded picture is not on the GPU"))?;
        let mut raw = std::ptr::null_mut();
        unsafe { surface.GetResource(&ID3D11Texture2D::IID, &mut raw) }.map_err(failing("a decoded picture's texture"))?;
        // SAFETY: GetResource returned an owned reference to an ID3D11Texture2D, the interface asked for.
        let source = unsafe { ID3D11Texture2D::from_raw(raw) };
        let index = unsafe { surface.GetSubresourceIndex() }.map_err(failing("a decoded picture's slice"))?;
        let texture = self.texture()?;
        let visible = D3D11_BOX { left: 0, top: 0, front: 0, right: self.width, bottom: self.height, back: 1 };
        unsafe { self.gpu.0.context.lock().unwrap().CopySubresourceRegion(&texture, 0, 0, 0, 0, &source, index, Some(&visible)) };
        Ok(Arc::new(Mta(Captured::pooled(texture, self.pool.clone()))))
    }

    /// A picture decoded to memory: packed to its size and uploaded.
    fn uploaded(&mut self, decoded: &IMFSample) -> Result<Frame, String> {
        let (data, _) = bytes(decoded).map_err(failing("reading a picture"))?;
        let picture = super::edit::packed(&self.transform, &data, self.width as usize, self.height as usize)?;
        let texture = self.texture()?;
        if self.upload.is_none() {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: self.width,
                Height: self.height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_WRITE.0 as u32,
                MiscFlags: 0,
            };
            let mut made = None;
            unsafe { self.gpu.0.device.CreateTexture2D(&desc, None, Some(&mut made)) }.map_err(failing("the picture's upload"))?;
            self.upload = made;
        }
        let staging = self.upload.as_ref().ok_or("no upload texture")?;
        let context = self.gpu.0.context.lock().unwrap();
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe { context.Map(staging, 0, D3D11_MAP_WRITE, 0, Some(&mut mapped)) }.map_err(failing("uploading a picture"))?;
        let (pitch, width) = (mapped.RowPitch as usize, self.width as usize);
        // The chroma plane follows the luma plane's `height` rows of `pitch` bytes, as Readback reads it.
        for row in 0..(self.height as usize) * 3 / 2 {
            // SAFETY: `picture` holds height × 3/2 rows of `width` bytes; the mapped texture as many rows of `pitch`.
            unsafe { std::ptr::copy_nonoverlapping(picture.as_ptr().add(row * width), mapped.pData.cast::<u8>().add(row * pitch), width) };
        }
        unsafe {
            context.Unmap(staging, 0);
            context.CopyResource(&texture, staging);
        }
        Ok(Arc::new(Mta(Captured::pooled(texture, self.pool.clone()))))
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        unsafe {
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            // The transform lets go of the device before the manager is released.
            if self._manager.is_some() {
                let _ = self.transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
            }
        }
    }
}

/// Microsoft's H.264 decoder for `width` × `height`, putting out NV12: on `gpu` when `on_gpu`, failing when it will
/// not decode there, in memory otherwise.
fn open(gpu: &Gpu, width: u32, height: u32, on_gpu: bool) -> Result<(IMFTransform, Option<IMFDXGIDeviceManager>), String> {
    let transform: IMFTransform = unsafe { CoCreateInstance(&CLSID_MSH264DecoderMFT, None, CLSCTX_INPROC_SERVER) }.map_err(failing("the H.264 decoder"))?;
    // Each picture out as its sample goes in: recordings never reorder. Set as Chromium sets it on this decoder, as an
    // attribute (UINT32), then through ICodecAPI as each type the decoder may want; a decoder that takes none is said in
    // the log, as its pictures may then come out a sample late.
    let attribute = unsafe { transform.GetAttributes() }.is_ok_and(|attributes| unsafe { attributes.SetUINT32(&CODECAPI_AVLowLatencyMode, 1) }.is_ok());
    let codec = transform
        .cast::<ICodecAPI>()
        .is_ok_and(|codec| set_codec(&codec, &CODECAPI_AVLowLatencyMode, 1) || set_codec_flag(&codec, &CODECAPI_AVLowLatencyMode, true));
    if !attribute && !codec {
        eprintln!(
            "export: the H.264 decoder took no low-latency mode; pictures may come out a sample late (the screen's keep their order; a camera that does fails the export)"
        );
    }
    let manager = if on_gpu {
        let attributes = unsafe { transform.GetAttributes() }.map_err(failing("the decoder's attributes"))?;
        if unsafe { attributes.GetUINT32(&MF_SA_D3D11_AWARE) }.unwrap_or(0) == 0 {
            return Err("the decoder does not decode on Direct3D 11".into());
        }
        let mut token = 0u32;
        let mut manager = None;
        unsafe { MFCreateDXGIDeviceManager(&mut token, &mut manager) }.map_err(failing("the DXGI device manager"))?;
        let manager = manager.ok_or("no DXGI device manager")?;
        unsafe { manager.ResetDevice(&gpu.device, token) }.map_err(failing("giving the manager the device"))?;
        // Before the media types, which the decoder then checks against the GPU's decoding profiles.
        unsafe { transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize) }.map_err(failing("decoding on the GPU was refused"))?;
        Some(manager)
    } else {
        None
    };
    unsafe {
        let input = MFCreateMediaType().map_err(failing("a media type"))?;
        input.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(failing("the decoder's input"))?;
        input.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).map_err(failing("the decoder's input"))?;
        input.SetUINT64(&MF_MT_FRAME_SIZE, pack(width, height)).map_err(failing("the decoder's input"))?;
        transform.SetInputType(0, &input, 0).map_err(failing("the decoder refused the recording's H.264"))?;
        nv12_output(&transform)?;
        transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0).map_err(failing("starting the decoder"))?;
        transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0).map_err(failing("starting the decoder"))?;
    }
    Ok((transform, manager))
}

fn nv12_output(transform: &IMFTransform) -> Result<(), String> {
    let mut index = 0;
    loop {
        let offered = unsafe { transform.GetOutputAvailableType(0, index) }.map_err(failing("the decoder offers no NV12"))?;
        if unsafe { offered.GetGUID(&MF_MT_SUBTYPE) }.ok() == Some(MFVideoFormat_NV12) {
            return unsafe { transform.SetOutputType(0, &offered, 0) }.map_err(failing("the decoder's output"));
        }
        index += 1;
    }
}

/// Every picture the decoder has ready, in order. A stream change (the decoder settling its output) takes NV12 again.
fn ready(transform: &IMFTransform, width: u32, height: u32) -> Result<Vec<IMFSample>, String> {
    let fallback_size = width * height.div_ceil(16) * 16 * 3 / 2;
    let mut ready = Vec::new();
    loop {
        let info = unsafe { transform.GetOutputStreamInfo(0) }.map_err(failing("the decoder's output"))?;
        let provides = info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0) as u32 != 0;
        let own = if provides {
            None
        } else {
            let size = if info.cbSize > 0 { info.cbSize } else { fallback_size };
            unsafe {
                let buffer = MFCreateMemoryBuffer(size).map_err(failing("a picture's buffer"))?;
                let sample = MFCreateSample().map_err(failing("a picture's sample"))?;
                sample.AddBuffer(&buffer).map_err(failing("a picture's sample"))?;
                Some(sample)
            }
        };
        let mut output =
            [MFT_OUTPUT_DATA_BUFFER { dwStreamID: 0, pSample: std::mem::ManuallyDrop::new(own), dwStatus: 0, pEvents: std::mem::ManuallyDrop::new(None) }];
        let mut status = 0u32;
        let result = unsafe { transform.ProcessOutput(0, &mut output, &mut status) };
        let [mut output] = output;
        let produced = unsafe { std::mem::ManuallyDrop::take(&mut output.pSample) };
        drop(unsafe { std::mem::ManuallyDrop::take(&mut output.pEvents) });
        match result {
            Ok(()) => ready.extend(produced),
            Err(error) if error.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(ready),
            Err(error) if error.code() == MF_E_TRANSFORM_STREAM_CHANGE => nv12_output(transform)?,
            Err(error) => return Err(format!("decoding: {error}")),
        }
    }
}
