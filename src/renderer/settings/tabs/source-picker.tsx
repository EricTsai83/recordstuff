/**
 * The Recording source control (issue #53, the maintainer's decision of 2026-12-03): one control for what is recorded,
 * the same in Recording settings and in the Studio's Source picker. The screens keep the desktop's arrangement
 * (display-arrangement.tsx), the windows on screen are a grid of thumbnails under them, and a line under both says what
 * the next recording records. Only one source is chosen at a time: main checks no screen while a window is chosen.
 */
import { useState } from "react";
import { AppWindow } from "lucide-react";
import type { SettingsGroup } from "../../../shared/settings-panel";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import * as model from "../settings-controller";
import { DisplayArrangement, FollowPrimary } from "./display-arrangement";

/**
 * The control draws only what main has confirmed (sol-loop S1, simplified): main keeps one source at a time, so a screen
 * and a window are never marked together, whatever order two choices are saved in. Main answers in milliseconds.
 */
export function SourcePicker({ screen, windows, describedBy, inMenu = false }: {
  screen: SettingsGroup;
  windows: SettingsGroup | undefined;
  describedBy?: string | undefined;
  /** In the Studio's Source menu: Follow the primary display sits over the screens, as the menu has no title line. */
  inMenu?: boolean;
}) {
  const id = `setting-${screen.id}`;
  const value = model.confirmed(screen);
  const search = windows?.actions?.find((action) => action.id === "search");
  const failure = !inMenu && windows ? model.failureOf(windows.id) : undefined;
  return (
    <div className="source-picker" data-in-menu={inMenu || undefined}>
      {screen.control === "arrangement" ? (<>
        {inMenu && <FollowPrimary group={screen} value={value} disabled={!screen.enabled} confirmedOnly />}
        <DisplayArrangement group={screen} value={value} disabled={!screen.enabled} describedBy={describedBy} inMenu={inMenu} />
      </>) : (
        <div role="radiogroup" aria-label={screen.label} className="grid gap-px" data-disabled={!screen.enabled || undefined}>
          {screen.choices.map((choice) => {
            const checked = value === choice.id;
            return (
              <button key={choice.id} type="button" role="radio" aria-checked={checked} id={`${id}-${choice.id}`}
                className="studio-picker-choice" disabled={!screen.enabled || !choice.enabled}
                onClick={() => { if (!checked) void model.choose(screen.id, choice.id, `${id}-${choice.id}`); }}>
                <span className="choice-radio" aria-hidden="true" />
                <span>{choice.label}</span>
              </button>
            );
          })}
        </div>
      )}
      {windows && (
        <div className="source-windows" role="group" aria-labelledby={`setting-${windows.id}-label`}>
          <div className="source-windows-head">
            <h3 id={`setting-${windows.id}-label`} className="source-windows-label">{windows.label}</h3>
            {search && (
              <Button id={`setting-${windows.id}-search`} variant="ghost" size="sm" className="studio-picker-action"
                disabled={!search.enabled || search.busy} onClick={() => void model.choose(windows.id, search.id, `setting-${windows.id}-search`)}>
                {search.label}
              </Button>
            )}
          </div>
          <WindowGrid group={windows} />
          {/* Recording settings draw no row of their own for the windows, so their failure is said here (sol-loop S4). */}
          {failure && <p className="source-failure" role="alert">{failure.text}</p>}
        </div>
      )}
      {screen.source && <p id={`${id}-next`} className="source-next" role="status">{screen.source.next}</p>}
    </div>
  );
}

/**
 * The windows on screen (plan 103, D4) as cards of a thumbnail, the title and the app, front to back, with a search over
 * title and app the page runs as it is typed. A card without a thumbnail yet keeps its room, so the grid does not move
 * as the thumbnails fill in. Choosing one makes it the source.
 */
function WindowGrid({ group }: { group: SettingsGroup }) {
  const id = `setting-${group.id}`;
  const [query, setQuery] = useState("");
  const words = query.trim().toLocaleLowerCase();
  const shown = words ? group.choices.filter((choice) => `${choice.label} ${choice.detail ?? ""}`.toLocaleLowerCase().includes(words)) : group.choices;
  const empty = group.choices.length === 0 ? "No windows on screen. Open the window to record, then search again." : shown.length === 0 ? "No windows match." : undefined;
  return (
    <div className="studio-window-pane gap-2">
      <Input id={`${id}-filter`} type="search" value={query} onChange={(event) => setQuery(event.target.value)}
        placeholder={model.text("Search windows")} aria-label={model.text("Search windows")} disabled={!group.enabled} />
      {empty ? <p className="studio-note" role="status">{model.text(empty)}</p> : (
        <div role="radiogroup" aria-label={group.label} className="studio-window-grid" data-disabled={!group.enabled || undefined}>
          {shown.map((choice) => {
            const checked = model.confirmed(group) === choice.id;
            return (
              <button key={choice.id} type="button" role="radio" aria-checked={checked} id={`${id}-${choice.id}`}
                className="studio-window-choice" disabled={!group.enabled || !choice.enabled}
                aria-label={choice.detail ? `${choice.label} — ${choice.detail}` : choice.label}
                onClick={() => { if (!checked) void model.choose(group.id, choice.id, `${id}-${choice.id}`); }}>
                <span className="studio-window-thumb" aria-hidden="true">
                  {choice.thumbnail ? <img src={choice.thumbnail} alt="" draggable={false} /> : <AppWindow />}
                </span>
                <span className="studio-window-title" aria-hidden="true">{choice.label}</span>
                {choice.detail && <span className="studio-window-app" aria-hidden="true">{choice.detail}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
