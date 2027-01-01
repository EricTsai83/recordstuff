/**
 * What the next recording is made with: the person's settings, or, in a development-only unattended run (autorecord.ts),
 * that run's own configuration, so its recordings stay comparable whatever is stored. The one place that chooses between
 * the two, read as each session starts.
 */
import { DEFAULT_AUDIO_VOLUME, type AudioVolume } from "../../shared/audio-volume";
import { DEFAULT_CAMERA_LAYOUT } from "../../shared/camera-layout";
import type { CountdownSeconds } from "../../shared/countdown";
import { effectiveQuality, type QualitySettings } from "../../shared/quality";
import type { DeviceLists } from "../app/device-lists";
import type { AutoRecordConfig } from "../recording/autorecord";
import type { CameraAccess, MicrophoneAccess } from "../permission/permission";
import type { RecorderDeps } from "../recording/recorder-contract";
import { accessRefused } from "./input-access";
import { noCameraListed } from "./model/inputs";
import type { SettingsStore } from "./settings";

export interface NextRecordingDeps {
  platform: NodeJS.Platform;
  settings: Pick<SettingsStore, "quality" | "outputDir" | "countdown" | "countdownSound" | "systemAudio" | "microphone" | "microphoneDevice" |
    "camera" | "cameraDevice" | "cameraLayout" | "audioVolume">;
  /** The unattended run's configuration; absent in every ordinary run. */
  unattended: AutoRecordConfig | undefined;
  /** The inputs as last listed. */
  devices: () => Pick<DeviceLists, "microphones" | "cameras">;
  cameraAvailable: () => boolean;
  microphoneAccess: () => MicrophoneAccess | undefined;
  cameraAccess: () => CameraAccess | undefined;
  log: (message: string) => void;
}

export class NextRecording {
  constructor(private readonly deps: NextRecordingDeps) {}

  /** A stored 60 fps on a platform where it is not yet verified records at 30. */
  get quality(): QualitySettings {
    return effectiveQuality(this.deps.unattended?.quality ?? this.deps.settings.quality, this.deps.platform);
  }

  /** An unattended run's folder, like its quality, lives in memory only. */
  get outputDir(): string {
    return this.deps.unattended?.outputDir ?? this.deps.settings.outputDir;
  }

  /** An unattended run counts down only when its configuration names a countdown. */
  get countdown(): CountdownSeconds {
    return (this.deps.unattended ?? this.deps.settings).countdown;
  }

  /** An unattended run never ticks, so the matrix and audio-quality recordings cannot hear it (plan 046). */
  get countdownSound(): boolean {
    return (this.deps.unattended ?? this.deps.settings).countdownSound;
  }

  /** An unattended run always records the system's sound, whatever is stored, so the matrix's recordings stay comparable (plan 101). */
  get systemAudio(): boolean {
    return this.deps.unattended ? true : this.deps.settings.systemAudio;
  }

  /** The volumes (D21): an unattended run's are 0 dB, its sound as the inputs give it. */
  get audioVolume(): AudioVolume {
    return this.deps.unattended ? { ...DEFAULT_AUDIO_VOLUME } : this.deps.settings.audioVolume;
  }

  /** An unattended run's microphone is the system default, mixed in only when its configuration says so (plan 074); the user's is the one Settings chose. */
  microphone(): ReturnType<NonNullable<RecorderDeps["microphone"]>> {
    const { unattended, settings } = this.deps;
    const { microphones } = this.deps.devices();
    const device = unattended ? undefined : settings.microphoneDevice;
    const named = device ? microphones?.find((candidate) => candidate.id === device.id)?.name ?? device.label
      : microphones?.find((candidate) => candidate.default)?.name;
    // Refused by macOS (its switch is turned off at the next launch or press): left out, so the recording still starts.
    const enabled = unattended ? unattended.microphone : settings.microphone && !accessRefused(this.deps.microphoneAccess());
    return { enabled, ...(device ? { deviceId: device.id } : {}), ...(named ? { label: named } : {}) };
  }

  /**
   * The camera (plan 075): the user's switch, shown and so honoured only where the camera is available. On macOS only an
   * allowed camera (review pass 2): the engine opens no other, and one never asked, left on by a guide finished
   * mid-recording or a reset grant, would refuse the whole recording as camera_unavailable.
   */
  camera(): ReturnType<NonNullable<RecorderDeps["camera"]>> {
    const { unattended, settings, cameraAvailable, cameraAccess, log } = this.deps;
    // An unattended run records the camera only when its configuration asks (plan 100 step 4's gate): the default one, at the default layout.
    if (unattended) {
      if (!unattended.camera) return undefined;
      if (cameraAvailable() && cameraAccess() === "granted") return { layout: DEFAULT_CAMERA_LAYOUT };
      log(`autorecord: the camera was asked for but is ${cameraAvailable() ? `not allowed (${cameraAccess()})` : "unavailable"}`);
      return undefined;
    }
    if (!settings.camera || !cameraAvailable() || (this.deps.platform === "darwin" ? cameraAccess() !== "granted" : accessRefused(cameraAccess()))) return undefined;
    // No camera connected, as last listed: the recording starts without it, the countdown saying so (inputs.ts).
    if (noCameraListed(this.deps.devices().cameras)) { log("camera: none connected when last listed; recording without it"); return undefined; }
    const device = settings.cameraDevice;
    return { ...(device ? { deviceId: device.id } : {}), layout: settings.cameraLayout };
  }
}
