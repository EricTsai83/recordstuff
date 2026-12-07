// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { click } from "../../testing/test-interactions";
import type { SettingsGroup, SettingsView } from "../../../shared/settings-panel";

function view(on: boolean): SettingsView {
  const groups: SettingsGroup[] = [
    { id: "openAtLogin", label: "Open at login", tab: "general", control: "switch", enabled: true,
      choices: [{ id: "on", label: "On", enabled: true, checked: on }, { id: "off", label: "Off", enabled: true, checked: !on }] },
  ];
  return {
    language: "en", title: "RecordStuff", hint: "", failure: "Could not apply this setting.",
    tabs: [{ id: "recording", label: "Recording" }, { id: "general", label: "General" }],
    groups,
  };
}

/** Open at login (2026-12-07): allowed in System Settings after the switch was refused, the row's failure goes. */
it("drops a failure once the value its choice asked for comes about", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  document.body.innerHTML = '<div id="root"></div>';
  let current = view(false);
  const failure = "RecordStuff needs approval to open at login. Allow it in System Settings → General → Login Items.";
  const choose = vi.fn(async () => ({ view: current, applied: false, failure }));
  let push!: (next: SettingsView) => void;
  window.settings = { read: async () => current, capture: async () => current, choose, ready: async () => {}, onChanged: cb => { push = cb; return () => {}; } };
  await import("../settings");
  await vi.waitFor(() => expect(document.getElementById("tab-general")).toBeTruthy());
  document.getElementById("tab-general")!.click();
  const toggle = await vi.waitFor(() => document.getElementById("setting-openAtLogin")!);
  click(toggle);
  await vi.waitFor(() => expect(choose).toHaveBeenCalledWith("openAtLogin", "on"));
  const error = () => document.querySelector<HTMLElement>(".save-error")!;
  await vi.waitFor(() => expect(error().hidden).toBe(false));
  expect(error().textContent).toContain(failure);
  // Another push that leaves it off keeps the failure.
  push(view(false));
  expect(error().hidden).toBe(false);
  current = view(true); push(current);
  await vi.waitFor(() => expect(error().hidden).toBe(true));
});
