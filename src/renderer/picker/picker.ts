import { mountRoot } from "../lib/mount-root";
import { PickerApp } from "./picker-app";

// A transparent window over the screen: one that cannot draw shows nothing rather than words over the user's work.
if (typeof window !== "undefined" && window.picker) mountRoot(PickerApp, { fallback: "none" });
