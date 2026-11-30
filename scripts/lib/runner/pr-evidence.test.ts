import { describe, expect, it } from "vitest";
import { STAGES, evidenceProblems } from "./pr-evidence.mts";

const skills = (overrides: Record<string, string> = {}) =>
  STAGES.map((stage) => `- ${stage}: ${overrides[stage] ?? "skipped — not this kind of change"}`).join("\n");
const body = (parts: { skills?: string; checks?: string; risk?: string; order?: string; unverified?: string } = {}) => [
  "Recording one window needs settings to name a window. Now they do.",
  "", "## Skills", parts.skills ?? skills({ architect: "used", "implement-review": "used (claude-implement-with-gpt6-1-sol-review)" }),
  "", "## Checks", parts.checks ?? "- `pnpm check`: passed",
  "", "## Risk", parts.risk ?? "- Risk: medium — the capture protocol changes; no user path reaches it yet",
  "", "## Order", parts.order ?? "- Desktop or live rounds ran after the last review fix: n/a",
  "", "## Not verified", parts.unverified ?? "- the recording smoke round, deferred to step 8",
].join("\n");

describe("evidenceProblems", () => {
  it("accepts a description with every stage answered, its checks, the order and what was not verified", () => {
    expect(evidenceProblems(body())).toEqual([]);
    expect(evidenceProblems(body({ order: "- Desktop or live rounds ran after the last review fix: yes" }))).toEqual([]);
    expect(evidenceProblems(body({ unverified: "none" }))).toEqual([]);
  });

  it("names each missing section, and treats an empty or absent description as missing all of them", () => {
    expect(evidenceProblems(undefined)).toHaveLength(5);
    expect(evidenceProblems("")).toEqual(expect.arrayContaining([expect.stringContaining('"## Skills"'), expect.stringContaining('"## Not verified"')]));
  });

  it("needs a line per stage, and a reason for each skip", () => {
    const missing = skills().split("\n").filter((line) => !line.includes("babysit-pr")).join("\n");
    expect(evidenceProblems(body({ skills: missing }))).toEqual([expect.stringContaining("no line for babysit-pr")]);
    expect(evidenceProblems(body({ skills: skills({ interrogate: "skipped" }) }))).toEqual([expect.stringContaining("interrogate is skipped without a reason")]);
    expect(evidenceProblems(body({ skills: skills({ statechart: "maybe" }) }))).toEqual([expect.stringContaining("statechart says neither")]);
    expect(evidenceProblems(body({ skills: skills({ statechart: "skipped: no racing events" }) }))).toEqual([]);
  });

  it("ignores the template's comments, so an unfilled template fails", () => {
    const template = ["## Skills", "<!-- - architect: used -->", ...STAGES.map((stage) => `- ${stage}: `), "## Checks", "<!-- each check -->",
      "## Risk", "- Risk: ", "## Order", "- Desktop or live rounds ran after the last review fix: ", "## Not verified", "<!-- what did not run -->"].join("\n");
    const problems = evidenceProblems(template);
    expect(problems).toHaveLength(STAGES.length + 4);
  });

  it("needs the order answered, and a reason when the rounds ran before the last fix", () => {
    expect(evidenceProblems(body({ order: "- Desktop or live rounds ran after the last review fix: no" }))).toEqual([expect.stringContaining("Order:")]);
    expect(evidenceProblems(body({ order: "- Desktop or live rounds ran after the last review fix: no — the fix touched only an unwired module" }))).toEqual([]);
  });

  it("needs the risk that decides who merges, with why (2026-12-01)", () => {
    for (const risk of ["- Risk: low — documentation only", "- Risk: HIGH: migrates the settings file", "Risk: medium - a tested refactor", "  - Risk: low — indented"])
      expect(evidenceProblems(body({ risk })), risk).toEqual([]);
    for (const risk of ["- Risk: medium", "- Risk: fine — trust me", "- Risk: "])
      expect(evidenceProblems(body({ risk })), risk).toEqual([expect.stringContaining("Risk:")]);
  });
});
