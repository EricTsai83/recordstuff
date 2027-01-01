import { describe, expect, it } from "vitest";
import { DEFAULT_AUDIO_VOLUME } from "../../shared/audio-volume";
import { DEFAULT_CAMERA_LAYOUT } from "../../shared/camera-layout";
import { DEFAULT_QUALITY } from "../../shared/quality";
import type { AutoRecordConfig } from "../recording/autorecord";
import { NextRecording, type NextRecordingDeps } from "./next-recording";

const stored = {
  quality: { ...DEFAULT_QUALITY, frameRate: 30 }, outputDir: "/Movies", countdown: 3, countdownSound: true, systemAudio: false,
  microphone: true, microphoneDevice: { id: "usb", label: "Stored name" }, camera: true, cameraDevice: { id: "webcam", label: "Webcam" },
  cameraLayout: { ...DEFAULT_CAMERA_LAYOUT }, audioVolume: { ...DEFAULT_AUDIO_VOLUME },
} as unknown as NextRecordingDeps["settings"];
const run: AutoRecordConfig = { seconds: 5, quality: { ...DEFAULT_QUALITY, frameRate: 60 }, countdown: 0, countdownSound: false, microphone: false };

function setup(over: Partial<NextRecordingDeps> = {}) {
  const lines: string[] = [];
  const next = new NextRecording({ platform: "darwin", settings: stored, unattended: undefined, devices: () => ({ microphones: undefined, cameras: undefined }),
    cameraAvailable: () => true, microphoneAccess: () => "granted", cameraAccess: () => "granted", log: (line) => lines.push(line), ...over });
  return { next, lines };
}

it("takes the person's settings in an ordinary run", () => {
  const { next } = setup();
  expect([next.outputDir, next.countdown, next.countdownSound, next.systemAudio, next.quality.frameRate]).toEqual(["/Movies", 3, true, false, 30]);
  expect(next.microphone()).toEqual({ enabled: true, deviceId: "usb", label: "Stored name" });
  expect(next.camera()).toEqual({ deviceId: "webcam", layout: stored.cameraLayout });
});

it("takes nothing stored in an unattended run but the folder it does not name", () => {
  const { next } = setup({ unattended: run });
  expect([next.outputDir, next.countdown, next.countdownSound, next.systemAudio]).toEqual(["/Movies", 0, false, true]);
  expect([next.quality.frameRate, setup({ unattended: run, platform: "win32" }).next.quality.frameRate]).toEqual([60, 30]);
  expect([next.microphone(), next.camera()]).toEqual([{ enabled: false }, undefined]);
  expect(setup({ unattended: { ...run, outputDir: "/Volumes/Test" } }).next.outputDir).toBe("/Volumes/Test");
});

describe("an input that cannot be used", () => {
  it("leaves out a refused microphone, except in an unattended run, whose recording should say so", () => {
    expect(setup({ microphoneAccess: () => "denied" }).next.microphone().enabled).toBe(false);
    expect(setup({ microphoneAccess: () => "denied", unattended: { ...run, microphone: true } }).next.microphone().enabled).toBe(true);
  });

  it("names the microphone as it is listed now, the system default when none is chosen", () => {
    const devices = () => ({ microphones: [{ id: "usb", name: "Renamed", default: false }, { id: "built-in", name: "Built-in", default: true }], cameras: undefined }) as ReturnType<NextRecordingDeps["devices"]>;
    expect(setup({ devices }).next.microphone().label).toBe("Renamed");
    expect(setup({ devices, unattended: run }).next.microphone().label).toBe("Built-in");
  });

  it("records without a camera macOS has not allowed; elsewhere only a refused one is left out", () => {
    expect(setup({ cameraAccess: () => "not-determined" }).next.camera()).toBeUndefined();
    expect(setup({ cameraAccess: () => "not-determined", platform: "win32" }).next.camera()).toBeDefined();
    expect(setup({ cameraAccess: () => "denied", platform: "win32" }).next.camera()).toBeUndefined();
  });

  it("records without a camera when the last listing found none, but not when nothing was listed yet", () => {
    const { next, lines } = setup({ devices: () => ({ microphones: undefined, cameras: [] }) });
    expect(next.camera()).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(setup().next.camera()).toBeDefined();
  });

  it("says why an unattended run's camera is missing", () => {
    const { next, lines } = setup({ unattended: { ...run, camera: true }, cameraAccess: () => "denied" });
    expect(next.camera()).toBeUndefined();
    expect(lines[0]).toContain("not allowed (denied)");
  });
});
