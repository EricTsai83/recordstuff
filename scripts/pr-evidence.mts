/**
 * The PR evidence check (.github/workflows/pr-evidence.yml): reads the pull request's description from `PR_BODY` and
 * fails, naming each gap, when it lacks what scripts/lib/runner/pr-evidence.mts asks for. Locally:
 * `PR_BODY="$(gh pr view <n> --json body -q .body)" node scripts/pr-evidence.mts`.
 */
import fs from "node:fs";
import { evidenceProblems } from "./lib/runner/pr-evidence.mts";

const problems = evidenceProblems(process.env["PR_BODY"]);
const report = problems.length === 0
  ? "The description carries the evidence AGENTS.md asks for."
  : ["The description is missing evidence AGENTS.md asks for (\"Issues, skills and delivery\"; .github/pull_request_template.md):", "",
    ...problems.map((problem) => `- ${problem}`), "", "Edit the description; this check runs again on its own."].join("\n");
console.log(report);
const summary = process.env["GITHUB_STEP_SUMMARY"];
if (summary) fs.appendFileSync(summary, `${report}\n`);
process.exitCode = problems.length === 0 ? 0 : 1;
