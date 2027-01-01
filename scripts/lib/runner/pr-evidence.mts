/**
 * What every pull request's description must say (AGENTS.md, "Issues, skills and delivery"; the maintainer's decisions
 * of 2026-12-01, kept short for a single maintainer): the skills used, with a reason for any skipped, the checks run on
 * the final revision, the risk that decides who merges, and what was not verified. .github/pull_request_template.md is
 * the shape; the PR evidence workflow runs this on every pull request. It fails one filed by the maintainer, a
 * collaborator or their agents; an outside contributor is only told what would help (2027-01-01).
 */

const SECTIONS = ["Skills", "Checks", "Risk", "Not verified"] as const;

/**
 * Whether the evidence is required of a pull request's author, by GitHub's `author_association`: those who can push
 * here. Unknown (a local run) counts as required.
 */
export function evidenceRequired(association: string | undefined): boolean {
  return !association || ["OWNER", "MEMBER", "COLLABORATOR"].includes(association);
}

/** The section's text under `## <name>`, up to the next `## `; undefined when absent. */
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
  const empty = (name: string, hint: string): void => {
    const text = section(body, name);
    if (text === undefined) problems.push(`missing the "## ${name}" section (.github/pull_request_template.md)`);
    else if (meaningful(text).length === 0) problems.push(`${name}: ${hint}`);
  };
  empty("Skills", "list the skills used, and give a reason for any stage skill skipped");
  empty("Checks", "list each check run on the final revision and its result");
  empty("Risk", 'answer "Risk:" with low, medium or high and why');
  empty("Not verified", 'list what the testing policy asks for that did not run, and why, or write "none"');
  for (const line of meaningful(section(body, "Skills") ?? "")) {
    const skip = /\bskipped\b(.*)$/i.exec(line);
    if (skip && !REASON.test(skip[1] ?? "")) problems.push(`Skills: "${line.replace(/^[-*]\s*/, "")}" is skipped without a reason (write "skipped — <why>")`);
  }
  // Who merges follows from it (AGENTS.md, 2026-12-01): the agent for low or medium, the maintainer's approval for high.
  const risk = section(body, "Risk");
  if (risk !== undefined && meaningful(risk).length > 0) {
    // Trimmed first, so an indented bullet reads the same.
    const line = meaningful(risk).find((text) => /^[-*]?\s*risk:/i.test(text)) ?? "";
    const answer = line.replace(/^[-*]?\s*risk:\s*/i, "").trim();
    const level = /^(low|medium|high)\b/i.exec(answer)?.[1];
    if (!level || !REASON.test(answer.slice(level.length))) problems.push('Risk: answer "Risk:" with low, medium or high and why (for example "Risk: medium — touches the capture protocol, no user path yet")');
  }
  return problems;
}

export { SECTIONS };
