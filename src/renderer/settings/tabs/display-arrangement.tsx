/**
 * The Screen row as the desktop's arrangement (2026-10-08): every screen drawn where it stands, as macOS's Displays pane
 * draws them, and picked by a click. Following the primary display is a switch on the row's title line (FollowPrimary;
 * 2026-10-28, the maintainer's request, formerly the picture's bottom-right corner, a line of its own under a narrow
 * one), since it names whichever screen holds the menu bar rather than one of them: turning it off keeps today's primary
 * screen chosen, no longer following. Each screen's name and size are written beside it, as macOS writes them, so a
 * small screen cuts neither. Positions are percentages of the arrangement's box: the picture scales with CSS alone, with
 * no measuring or observers.
 */
import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { Check } from "lucide-react";
import type { SettingsChoice, SettingsGroup } from "../../../shared/settings-panel";
import { Switch } from "../../components/ui/switch";
import * as model from "../settings-controller";

const percent = (value: number): string => `${(value * 100).toFixed(3)}%`;

/** A screen in the desk's own units: 0–1 of its width and of its height. */
interface Box { x: number; y: number; w: number; h: number }
/** About how much of the desk's height a two-line label takes, for telling whether another screen is in its way. */
const LABEL_BAND = 0.34;
/** How far past the desk's edge a label at either end may reach, in desk widths. */
const EDGE_ROOM = 0.1;
export type LabelPlace = "below" | "above" | "inside";
/**
 * Where each screen's name and size go, from the arrangement alone (no measuring): under the screen as macOS writes
 * them, above it when another screen stands right below, inside it when it is boxed in. A label may be wider than its
 * screen, up to halfway to the next label on its line, so a narrow portrait screen still names itself in full.
 */
export function placeLabels(boxes: Box[]): Array<{ place: LabelPlace; maxWidth: number | undefined }> {
  const overlapsX = (a: Box, b: Box): boolean => a.x < b.x + b.w - 1e-6 && b.x < a.x + a.w - 1e-6;
  const free = (box: Box, from: number, to: number): boolean =>
    boxes.every((other) => other === box || !overlapsX(box, other) || other.y >= to - 1e-6 || other.y + other.h <= from + 1e-6);
  const places = boxes.map((box): LabelPlace => {
    const bottom = box.y + box.h;
    if (free(box, bottom, bottom + LABEL_BAND)) return "below";
    if (free(box, box.y - LABEL_BAND, box.y)) return "above";
    return "inside";
  });
  const line = (index: number): number => places[index] === "below" ? boxes[index]!.y + boxes[index]!.h
    : places[index] === "above" ? boxes[index]!.y - LABEL_BAND : boxes[index]!.y + boxes[index]!.h / 2;
  return boxes.map((box, index) => {
    if (places[index] === "inside") return { place: "inside", maxWidth: undefined };
    const centre = box.x + box.w / 2;
    let leftRoom = centre + EDGE_ROOM, rightRoom = 1 - centre + EDGE_ROOM;
    boxes.forEach((other, at) => {
      if (at === index || places[at] === "inside" || Math.abs(line(at) - line(index)) >= LABEL_BAND) return;
      const gap = (other.x + other.w / 2 - centre) / 2;
      if (gap > 0) rightRoom = Math.min(rightRoom, gap);
      else leftRoom = Math.min(leftRoom, -gap);
    });
    // A share of the label's room, in its own screen's widths: CSS sizes it against the screen it belongs to.
    return { place: places[index]!, maxWidth: (2 * Math.min(leftRoom, rightRoom) - 0.02) / box.w };
  });
}

/**
 * Chooses a screen, or following the primary, for the row. While another screen is being saved, choosing the committed
 * one again is a newer intent that replaces it. A checked screen that offers more (`promote`: chosen for one recording,
 * made the default when chosen again, issue #53) takes an explicit choice, a click, Return or Space; an arrow key moving
 * onto it (`explicit` false) never sends it.
 */
function chooser(group: SettingsGroup, value: string, disabled: boolean) {
  const saving = model.savingOf(group.id);
  const pending = saving !== undefined && saving.choice !== value;
  const choose = (choice: SettingsChoice, control = `setting-${group.id}-${choice.id}`, explicit = true) => {
    // An arrow onto the checked screen never makes it the default, even while another save runs (council round 2).
    if (choice.id === value && choice.promote && !explicit) return;
    if (!disabled && choice.enabled && (choice.id !== value || pending || (explicit && choice.promote))) void model.choose(group.id, choice.id, control);
  };
  // The switch shows the newest intent, so a click while another screen saves turns following on rather than off.
  return { choose, intended: pending ? saving.choice : value };
}

/** Follow the primary display, on the Screen row's title line beside its name; nothing when the row cannot follow. */
export function FollowPrimary({ group, value, disabled, confirmedOnly = false }: {
  group: SettingsGroup; value: string; disabled: boolean;
  /** The Recording source control (source-picker.tsx) shows only what main confirmed, not a choice still saving. */
  confirmedOnly?: boolean;
}) {
  const id = `setting-${group.id}`;
  const follow = group.choices.find((choice) => choice.id === "primary");
  const primaryScreen = group.choices.find((choice) => choice.display?.primary);
  if (!follow) return null;
  const { choose, intended } = chooser(group, value, disabled);
  // The saved default, whatever the next recording records: a window chosen once leaves it following (council round 1).
  const followIntended = (confirmedOnly ? value : intended) === "primary"
    || (group.following === true && (confirmedOnly || intended === value));
  return (
    <div className="arrangement-option arrangement-follow">
      <Switch
        id={`${id}-primary`}
        size="sm"
        checked={followIntended}
        disabled={disabled || (followIntended ? !primaryScreen?.enabled : !follow.enabled)}
        onCheckedChange={(checked) => {
          const next = checked ? follow : primaryScreen;
          if (!next) return;
          // Turning off a saved default that follows the primary display saves that display, even while it is the
          // screen checked for the next recording, which the chooser would take as already chosen (council round 2).
          if (!checked && group.following && !disabled && next.enabled) void model.choose(group.id, next.id, `${id}-primary`);
          else choose(next, `${id}-primary`);
        }}
      />
      {/* Written at every width (2026-10-26: a narrow stage had dropped it, leaving a switch nobody could name). */}
      <label htmlFor={`${id}-primary`} className="arrangement-follow-text">{model.text("Follow the primary display")}</label>
    </div>
  );
}

export function DisplayArrangement({
  group,
  value,
  disabled,
  describedBy,
  inMenu = false,
}: {
  group: SettingsGroup;
  value: string;
  disabled: boolean;
  describedBy: string | undefined;
  /** In the Studio's Source menu (issue #53): the picker's button holds the group's id, and no title line names it. */
  inMenu?: boolean;
}) {
  const id = `setting-${group.id}`;
  const named = inMenu ? { "aria-label": group.label } : { "aria-labelledby": `${id}-label` };
  const placed = group.choices.filter((choice): choice is SettingsChoice & { display: NonNullable<SettingsChoice["display"]> } => Boolean(choice.display));
  // A screen that cannot be placed (an unavailable one still chosen) is listed under the picture.
  const others = group.choices.filter((choice) => !choice.display && choice.id !== "primary");
  const primaryScreen = placed.find((choice) => choice.display.primary);
  const left = Math.min(...placed.map((choice) => choice.display.x)),
    top = Math.min(...placed.map((choice) => choice.display.y)),
    width = Math.max(...placed.map((choice) => choice.display.x + choice.display.width)) - left,
    height = Math.max(...placed.map((choice) => choice.display.y + choice.display.height)) - top;
  const boxes = placed.map(({ display: frame }) => ({ x: (frame.x - left) / width, y: (frame.y - top) / height, w: frame.width / width, h: frame.height / height }));
  const labels = placeLabels(boxes);
  // Room under (or over) the desk for the labels of the screens along its foot (or head).
  const roomBelow = labels.some((label, index) => label.place === "below" && boxes[index]!.y + boxes[index]!.h > 1 - LABEL_BAND),
    roomAbove = labels.some((label, index) => label.place === "above" && boxes[index]!.y < LABEL_BAND);
  const following = value === "primary";
  const { choose } = chooser(group, value, disabled);
  const screens = [...placed, ...others];
  // One stop in the Tab order; the arrows move between the screens, choosing as they go.
  const focusable = (screens.find((choice) => choice.id === value && choice.enabled) ??
    (following && primaryScreen?.enabled ? primaryScreen : screens.find((choice) => choice.enabled)))?.id;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]:not(:disabled)")];
    const at = radios.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    const next = radios[(at + step + radios.length) % radios.length]!;
    next.focus();
    const choice = group.choices.find((item) => `${id}-${item.id}` === next.id);
    if (choice) choose(choice, undefined, false);
  };
  const desk = useRef<HTMLDivElement>(null);
  // The room past the desk is what its labels take (2026-10-28, the maintainer's request), measured once they are laid
  // out, again as the desk resizes and once the fonts are in: the reserve for two lines (ui.css) holds only until then.
  useLayoutEffect(() => {
    const element = desk.current;
    if (!element) return;
    const fit = (): void => {
      const box = element.getBoundingClientRect();
      let below = 0, above = 0;
      for (const label of element.querySelectorAll(".display-label")) {
        const rect = label.getBoundingClientRect();
        below = Math.max(below, rect.bottom - box.bottom);
        above = Math.max(above, box.top - rect.top);
      }
      element.style.setProperty("--label-room-below", `${Math.ceil(below)}px`);
      element.style.setProperty("--label-room-above", `${Math.ceil(above)}px`);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    void document.fonts?.ready.then(fit);
    return () => observer.disconnect();
  });
  return (
    <div id={inMenu ? undefined : id} role="group" className="arrangement" {...named} aria-describedby={describedBy}>
      <div className="arrangement-stage">
        <div role="radiogroup" className="arrangement-screens" {...named} onKeyDown={onKeyDown}>
        <div
          ref={desk}
          className="arrangement-desk"
          data-room-below={roomBelow || undefined}
          data-room-above={roomAbove || undefined}
          style={{ aspectRatio: `${width} / ${height}`, ["--desk-ratio" as string]: width / height }}
        >
          {placed.map((choice, index) => {
            const frame = choice.display,
              box = boxes[index]!,
              label = labels[index]!,
              checked = choice.id === value;
            return (
              <button
                key={choice.id}
                id={`${id}-${choice.id}`}
                type="button"
                role="radio"
                className="display-tile"
                aria-checked={checked || (following && frame.primary)}
                aria-label={choice.label}
                aria-description={choice.description}
                data-primary={frame.primary || undefined}
                data-stand={label.place === "below" || undefined}
                data-following={(following && frame.primary) || undefined}
                tabIndex={choice.id === focusable ? 0 : -1}
                disabled={disabled || !choice.enabled}
                style={{ left: percent(box.x), top: percent(box.y), width: percent(box.w), height: percent(box.h) }}
                onClick={() => choose(choice)}
              >
                <span className="display-screen">
                  {(checked || (following && frame.primary)) && <Check className="display-check" aria-hidden="true" />}
                </span>
                {/* Part of the button, so a click on the name chooses the screen; the button's label already reads it. */}
                <span
                  className="display-label"
                  data-place={label.place}
                  style={label.maxWidth === undefined ? undefined : { maxWidth: `min(calc(180px * var(--arrangement-scale, 1)), ${percent(label.maxWidth)})` }}
                >
                  <span className="display-name">{frame.name}</span>
                  {/* The default screen, which recordings go back to (issue #53); its name in `aria-label` says it too. */}
                  {frame.isDefault && <span className="display-default">{model.text("Default")}</span>}
                  <span className="display-pixels">{frame.pixels}</span>
                  {frame.caption && <span className="display-caption">{frame.caption}</span>}
                </span>
              </button>
            );
          })}
        </div>
        {others.length > 0 && (
        <div className="arrangement-options">
        {others.map((choice) => (
          <button
            key={choice.id}
            id={`${id}-${choice.id}`}
            type="button"
            role="radio"
            className="arrangement-option"
            aria-checked={choice.id === value}
            tabIndex={choice.id === focusable ? 0 : -1}
            disabled={disabled || !choice.enabled}
            onClick={() => choose(choice)}
          >
            <span className="arrangement-radio" aria-hidden="true" />
            {choice.label}
          </button>
        ))}
        </div>
        )}
        </div>
      </div>
    </div>
  );
}
