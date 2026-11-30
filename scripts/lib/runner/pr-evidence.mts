/**
 * What every pull request's description must say (plans/RULES.md, "Planning and delivery"; the maintainer's decision,
 * 2026-12-01): each stage's skill used or skipped with a reason, the checks run on the final revision, the risk that
 * decides who merges, whether desktop
 * or live rounds ran after the last review fix, and what was not verified. .github/pull_request_template.md is the
 * shape; the PR evidence workflow runs this on every pull request, for any agent or person who filed it.
 */

/** One line per stage of the plan rules' table; an implementation-and-review skill of either direction counts. */
export const STAGES = [
  "in-your-own-words",
  "architect",
  "statechart",
  "implement-review",
  "interrogate",
  "file-pr",
  "babysit-pr",
  "native-acceptance",
] as const;

const SECTIONS = ["Skills", "Checks", "Risk", "Order", "Not verified"] as const;

/** The section's text under `## <name>`, up to the next `## `, without HTML comments; undefined when absent. */
function section(body: string, name: string): string | undefined {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().toLowerCase() === `## ${name.toLowerCase()}`);
  if (start < 0) return undefined;
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line.trim()));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

const meaningful = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);

/** A dash, an em dash or a colon before the reason: `skipped — no data shape changes`. */
const REASON = /^\s*(?:—|–|-|:)\s*(\S.*)$/;

/** The problems with `body`, each said so the author can fix it; empty when it carries the evidence. */
export function evidenceProblems(rawBody: string | null | undefined): string[] {
  const body = (rawBody ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const problems: string[] = [];
  for (const name of SECTIONS) {
    if (section(body, name) === undefined) problems.push(`missing the "## ${name}" section (.github/pull_request_template.md)`);
  }
  const skills = section(body, "Skills");
  if (skills !== undefined) {
    for (const stage of STAGES) {
      const line = meaningful(skills).find((text) => text.replace(/^[-*]\s*/, "").toLowerCase().startsWith(`${stage}:`));
      if (!line) { problems.push(`Skills: no line for ${stage} (write "- ${stage}: used" or "- ${stage}: skipped — <why>")`); continue; }
      const answer = line.replace(/^[-*]\s*/, "").slice(stage.length + 1).trim();
      if (/^used\b/i.test(answer)) continue;
      if (/^skipped\b/i.test(answer)) {
        if (!REASON.test(answer.slice("skipped".length))) problems.push(`Skills: ${stage} is skipped without a reason (write "skipped — <why>")`);
        continue;
      }
      problems.push(`Skills: ${stage} says neither "used" nor "skipped — <why>"`);
    }
  }
  const checks = section(body, "Checks");
  if (checks !== undefined && meaningful(checks).length === 0) problems.push("Checks: list each check run on the final revision and its result");
  // Who merges follows from it (AGENTS.md, 2026-12-01): the agent for low or medium, the maintainer's approval for high.
  const risk = section(body, "Risk");
  if (risk !== undefined) {
    // Trimmed first, as the Skills lines are, so an indented bullet reads the same (review pass 1, F2).
    const line = meaningful(risk).find((text) => /^[-*]?\s*risk:/i.test(text)) ?? "";
    const answer = line.replace(/^[-*]?\s*risk:\s*/i, "").trim();
    const level = /^(low|medium|high)\b/i.exec(answer)?.[1];
    if (!level || !REASON.test(answer.slice(level.length))) problems.push('Risk: answer "Risk:" with low, medium or high and why (for example "Risk: medium — touches the capture protocol, no user path yet")');
  }
  const order = section(body, "Order");
  if (order !== undefined) {
    const answer = /after the last review fix:\s*(.*)$/im.exec(order)?.[1]?.trim() ?? "";
    if (!/^(yes|n\/a)\b/i.test(answer) && !(/^no\b/i.test(answer) && REASON.test(answer.slice(2))))
      problems.push('Order: answer "Desktop or live rounds ran after the last review fix:" with yes, n/a, or "no — <why>"');
  }
  const unverified = section(body, "Not verified");
  if (unverified !== undefined && meaningful(unverified).length === 0) problems.push('Not verified: list what the testing policy asks for that did not run, and why, or write "none"');
  return problems;
}
