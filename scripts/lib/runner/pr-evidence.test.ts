import { describe, expect, it } from "vitest";
import { SECTIONS, evidenceProblems } from "./pr-evidence.mts";

const body = (parts: { skills?: string; checks?: string; risk?: string; unverified?: string } = {}) => [
  "Recording one window needs settings to name a window. Now they do.",
  "", "## Skills", parts.skills ?? "- architect, claude-implement-with-gpt6-1-sol-review, file-pr\n- statechart: skipped — no racing events",
  "", "## Checks", parts.checks ?? "- `pnpm check`: passed",
  "", "## Risk", parts.risk ?? "- Risk: medium — the capture protocol changes; no user path reaches it yet",
  "", "## Not verified", parts.unverified ?? "- the recording smoke round, deferred to step 8",
].join("\n");

describe("evidenceProblems", () => {
  it("accepts the skills used, the checks, the risk and what was not verified", () => {
    expect(evidenceProblems(body())).toEqual([]);
    expect(evidenceProblems(body({ unverified: "none" }))).toEqual([]);
  });

  it("names each missing section, and treats an empty or absent description as missing all of them", () => {
    expect(evidenceProblems(undefined)).toHaveLength(SECTIONS.length);
    expect(evidenceProblems("")).toEqual(expect.arrayContaining([expect.stringContaining('"## Skills"'), expect.stringContaining('"## Not verified"')]));
  });

  it("needs a reason for each skipped skill, in any spelling of the dash", () => {
    expect(evidenceProblems(body({ skills: "- file-pr\n- interrogate: skipped" }))).toEqual([expect.stringContaining("interrogate: skipped\" is skipped without a reason")]);
    expect(evidenceProblems(body({ skills: "- interrogate: skipped: plan runs it in step 6" }))).toEqual([]);
    expect(evidenceProblems(body({ skills: "- native-acceptance: skipped - nothing in the app changes" }))).toEqual([]);
  });

  it("ignores the template's comments, so an unfilled template fails every section", () => {
    const template = ["## Skills", "<!-- the skills used -->", "## Checks", "<!-- each check -->", "## Risk", "- Risk:", "## Not verified", "<!-- what did not run -->"].join("\n");
    expect(evidenceProblems(template)).toHaveLength(SECTIONS.length);
  });

  it("needs the risk that decides who merges, with why (2026-12-01)", () => {
    for (const risk of ["- Risk: low — documentation only", "- Risk: HIGH: migrates the settings file", "Risk: medium - a tested refactor", "  - Risk: low — indented"])
      expect(evidenceProblems(body({ risk })), risk).toEqual([]);
    for (const risk of ["- Risk: medium", "- Risk: fine — trust me"])
      expect(evidenceProblems(body({ risk })), risk).toEqual([expect.stringContaining("Risk:")]);
  });
});
