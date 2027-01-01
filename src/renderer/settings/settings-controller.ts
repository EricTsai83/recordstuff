/**
 * Settings interaction state. Main owns committed values; React owns the projection. One surface for the page,
 * kept by concern in controller/: the projection and its requests (core), the shortcut editor, the Failures rows,
 * the Recordings tab, the embedded player, its and the edit view's full screen, the edit view (plan 085), the explanation popovers and the toast.
 */
export * from "./controller/core";
export * from "./controller/shortcut";
export * from "./controller/results";
export * from "./controller/library";
export * from "./controller/player";
export * from "./controller/full-screen";
export * from "./controller/editor";
export * from "./controller/info";
export * from "./controller/toast";
