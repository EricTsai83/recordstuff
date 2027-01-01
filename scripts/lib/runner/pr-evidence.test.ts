import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SECTIONS, evidenceProblems, evidenceRequired } from "./pr-evidence.mts";

const body = (parts: { skills?: string; checks?: string; risk?: string; unverified?: string } = {}) => [
  "Recording one window needs settings to name a window. Now they do.",
  "", "## Skills", parts.skills ?? "- sol-loop, file-pr\n- statechart: skipped — no racing events",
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

describe("who the evidence is required of", () => {
  it("is the authors who can push here, and anyone unknown", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR", "", undefined]) expect(evidenceRequired(association), association).toBe(true);
    for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE"]) expect(evidenceRequired(association), association).toBe(false);
  });

  it("fails the maintainer's incomplete description, and only advises an outside contributor's", () => {
    const run = (association: string) => spawnSync(process.execPath, [path.resolve("scripts/pr-evidence.mts")],
      { encoding: "utf8", env: { ...process.env, PR_BODY: "Fixes a blurry icon. `pnpm test` passes.", AUTHOR_ASSOCIATION: association, GITHUB_STEP_SUMMARY: "" } });
    const owner = run("OWNER"), outside = run("FIRST_TIME_CONTRIBUTOR");
    expect(owner.status).toBe(1);
    expect(owner.stdout).toContain('missing the "## Skills" section');
    expect(outside.status).toBe(0);
    expect(outside.stdout).toContain("Nothing here blocks your pull request");
    expect(outside.stdout).not.toContain("Skills");
  });
});
