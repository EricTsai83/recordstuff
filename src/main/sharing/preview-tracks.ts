/**
 * An editable recording's preview tracks: its camera and second sound (with its inputs mixed, both inputs' own sounds),
 * copied by the worker into files of their own in userData (`edits/preview`) for the page to play beside the recording.
 * Each file is a scoped resource of the view it was made for, so it goes as the view closes, one still being copied
 * included; any a crash left go at the next launch.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Effect, type Scope } from "effect";
import type { EditableDescription } from "../../shared/editable";
import { PREVIEW_TRACKS, type ExtractTrack, type PreviewTrack } from "../../shared/editing";
import { fileResponse } from "../lib/file-response";
import type { ExportFailure } from "./export-host";
import type { OpenView } from "./open-view";
import type { FileFailure } from "./owned-copy";

/** The tracks' URLs: `recordstuff-media://preview/<the view's number>/<track>`, served by `response`. */
const PREVIEW_HOST = "preview";

/**
 * The track the worker copies for each preview track of a recording `description` describes, or none: the camera; the
 * second input's own sound, the file's first disabled one; and with a mix each input's own, both disabled.
 */
function extractTrack(track: PreviewTrack, description: EditableDescription): ExtractTrack | undefined {
  switch (track) {
    case "camera": return description.camera ? "camera" : undefined;
    case "firstSound": return description.mix ? "sound1" : undefined;
    case "secondSound": return description.sounds.length < 2 ? undefined : description.mix ? "sound2" : "sound1";
  }
}

export interface PreviewTracksDeps {
  /** In userData, holding nothing but these files. */
  dir: string;
  /** Asks the worker for one track; a request it has is answered before a close goes on. */
  extract(request: { source: string; track: ExtractTrack; output: string }): Effect.Effect<number, ExportFailure | FileFailure>;
  /** A track is ready, or the view has no camera after all. */
  changed(): void;
  log(message: string): void;
}

export class PreviewTracks {
  constructor(private readonly deps: PreviewTracksDeps) {}

  /** Copies `view`'s tracks one after another, each told when it is ready, and holds them until the view closes. */
  hold(view: OpenView): Effect.Effect<void, never, Scope.Scope> {
    const { deps } = this;
    return Effect.gen({ self: this }, function* () {
      const { editable } = view;
      if (!editable) return;
      const tracks = PREVIEW_TRACKS.flatMap((track) => {
        const extract = extractTrack(track, editable.description);
        return extract ? [{ track, extract }] : [];
      });
      if (!tracks.length) return;
      const folder = yield* Effect.promise(() => fs.promises.mkdir(deps.dir, { recursive: true }).then(() => true, (cause: unknown) => {
        deps.log(`editing: no preview folder: ${String(cause)}`);
        return false;
      }));
      if (!folder) return;
      // A track is there whether or not the view could be drawn again with it.
      const changed = Effect.sync(() => deps.changed()).pipe(
        Effect.catchDefect((defect) => Effect.sync(() => deps.log(`editing: the edit view of ${view.path} could not be drawn: ${String(defect)}`))),
      );
      const stem = createHash("sha256").update(view.path).digest("hex").slice(0, 16);
      for (const { track, extract } of tracks) {
        const file = path.join(deps.dir, `${stem}-${view.number}-${track}.mp4`);
        const failed = (cause: ExportFailure | FileFailure, missing: boolean): Effect.Effect<false> => Effect.gen(function* () {
          deps.log(`editing: the preview's ${track} of ${view.path} could not be made: ${String(cause)}`);
          // A recording that ended before its camera wrote anything has none to place (the engine's reader leaves the
          // empty track out): the view offers no bubble rather than waiting for one.
          if (track === "camera" && missing) {
            editable.description = { ...editable.description, camera: null };
            yield* changed;
          }
          return false as const;
        });
        yield* this.remove(file);
        const ready = yield* this.copied(view, extract, file).pipe(
          Effect.as(true),
          Effect.catchTags({
            ExportFailure: (failure) => failed(failure, failure.code === "unsupported"),
            FileFailure: (failure) => failed(failure, false),
          }),
        );
        if (!ready) continue;
        editable.preview[track] = file;
        deps.log(`editing: the preview's ${track} of ${view.path} is ready (the file's ${extract})`);
        yield* changed;
      }
      yield* Effect.never;
    });
  }

  /** `file`, written by the worker and removed as the view closes, or at once when it could not be written. */
  private copied(view: OpenView, track: ExtractTrack, file: string): Effect.Effect<void, ExportFailure | FileFailure, Scope.Scope> {
    return Effect.acquireRelease(
      this.deps.extract({ source: view.path, track, output: file }).pipe(
        Effect.tapError(() => this.remove(file)),
        Effect.asVoid,
      ),
      () => this.remove(file),
    );
  }

  private remove(file: string): Effect.Effect<void> {
    return Effect.promise(() => fs.promises.rm(file, { force: true }).catch((cause: unknown) => this.deps.log(`editing: could not remove ${file}: ${String(cause)}`)));
  }

  /** Where the page finds the tracks of `view` copied so far. */
  urls(view: OpenView): Partial<Record<PreviewTrack, string>> {
    const urls: Partial<Record<PreviewTrack, string>> = {};
    for (const track of PREVIEW_TRACKS) if (view.editable?.preview[track]) urls[track] = `recordstuff-media://${PREVIEW_HOST}/${view.number}/${track}`;
    return urls;
  }

  /**
   * The preview track a page asks for, as a media response; undefined for any other address, which the recordings
   * library answers. Only the tracks of `open`, the view open now, by its number, are served.
   */
  response(request: Request, open: OpenView | undefined): Promise<Response> | undefined {
    const url = new URL(request.url);
    if (url.host !== PREVIEW_HOST) return undefined;
    const [number, track] = url.pathname.replace(/^\//, "").split("/");
    const file = open?.editable?.preview[track as PreviewTrack];
    if (request.method !== "GET" || number !== String(open?.number) || !file) return Promise.resolve(new Response(null, { status: 404 }));
    return fileResponse(file, track === "camera" ? "video/mp4" : "audio/mp4", request);
  }

  /** At launch: tracks a crash left, removed with their folder. */
  async clear(): Promise<void> {
    await fs.promises.rm(this.deps.dir, { recursive: true, force: true }).catch((cause: unknown) => this.deps.log(`editing: preview tracks not removed: ${String(cause)}`));
  }
}
