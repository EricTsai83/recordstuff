/**
 * The microphone of one recording: the one it records, the ones it recorded before, and a change the user made while it
 * runs. One change is in flight at a time, so each answer from the engine belongs to the request it answers.
 */
import { messageOf } from "../lib/errors";
import type { SessionMicrophone } from "./recorder-contract";

export interface RecordedMicrophoneDeps {
  sessionId: string;
  log: (message: string) => void;
  /** Asks the engine to record another device; false when it does not run the session. */
  send: (deviceId: string | undefined) => boolean;
  /** Whether the session can still change its microphone: from its countdown until it stops. */
  changeable: () => boolean;
}

export class RecordedMicrophone {
  /** The devices recorded in turn, by name (plan 079, D3): the one prepared, then each one switched to. */
  private names: string[] | undefined;
  /** A switch sent and not yet answered: the choice the session takes when it is. */
  private switching: SessionMicrophone | undefined;
  /** A choice made while a switch was being made, sent once that one is answered. */
  private next: SessionMicrophone | undefined;

  /** `setting`: the snapshot taken when the session was created; a switch replaces it. */
  constructor(private setting: SessionMicrophone, private readonly deps: RecordedMicrophoneDeps) {}

  get current(): SessionMicrophone {
    return this.setting;
  }

  get recorded(): readonly string[] {
    return this.names ?? [];
  }

  /** The engine opened the session's microphone; `name` is the device's. */
  opened(name: string): void {
    this.names = [name];
  }

  /** The user chose another device; false when nothing is sent or waits to be. */
  choose(chosen: SessionMicrophone): boolean {
    // One switch in flight at a time, so each answer is the request it answers (review of plan 079): a choice made
    // meanwhile waits for it, the latest replacing an earlier one that waits.
    if (this.switching) {
      if (chosen.deviceId === (this.next ?? this.switching).deviceId) return false;
      this.next = chosen;
      return true;
    }
    return this.send(chosen);
  }

  /** The engine records the chosen device now: the log and the saved record name every device. */
  switched(from: string, to: string): void {
    if (!this.switching) return;
    this.setting = this.switching;
    // The device recorded already (System default and that device by name): the choice is taken, nothing switched.
    if (from === to) this.deps.log(`recorder: session ${this.deps.sessionId} microphone ${to} kept: it is the one chosen`);
    else {
      this.deps.log(`recorder: session ${this.deps.sessionId} microphone switched from ${from} to ${to}`);
      this.names = [...(this.names ?? [from]), to];
    }
    this.answered();
  }

  /** The engine could not open the chosen device and records the one it had. */
  switchFailed(detail: string): void {
    if (!this.switching) return;
    this.deps.log(`recorder: session ${this.deps.sessionId} microphone not switched: ${detail}`);
    this.answered();
  }

  private send(chosen: SessionMicrophone): boolean {
    if (chosen.deviceId === this.setting.deviceId) return false;
    try {
      if (!this.deps.send(chosen.deviceId)) return false;
    } catch (cause) {
      this.deps.log(`recorder: session ${this.deps.sessionId} microphone switch not sent: ${messageOf(cause)}`);
      return false;
    }
    this.switching = chosen;
    this.deps.log(`recorder: session ${this.deps.sessionId} switching the microphone to ${chosen.label ?? chosen.deviceId ?? "the system default input"}`);
    return true;
  }

  /** The switch in flight was answered: the choice that waited for it, if any, is sent now. */
  private answered(): void {
    this.switching = undefined;
    const next = this.next;
    this.next = undefined;
    if (next && this.deps.changeable()) this.send(next);
  }
}
