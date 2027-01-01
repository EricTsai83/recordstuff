/**
 * The PR evidence check (.github/workflows/pr-evidence.yml): reads the pull request's description from `PR_BODY` and
 * names each gap in what scripts/lib/runner/pr-evidence.mts asks for. It fails for an author who can push here
 * (`AUTHOR_ASSOCIATION`) and only advises an outside contributor. Locally:
 * `PR_BODY="$(gh pr view <n> --json body -q .body)" node scripts/pr-evidence.mts`.
 */
import fs from "node:fs";
import { evidenceProblems, evidenceRequired } from "./lib/runner/pr-evidence.mts";

const problems = evidenceProblems(process.env["PR_BODY"]);
const required = evidenceRequired(process.env["AUTHOR_ASSOCIATION"]);
const report = problems.length === 0
  ? "The description carries the evidence AGENTS.md asks for."
  : !required
  ? ["Thank you for contributing. Nothing here blocks your pull request. If your description does not say these yet, they would help the review (CONTRIBUTING.md, \"Submit a pull request\"):", "",
    "- what problem it solves, and what changes", "- which checks you ran, with their results", "- what you could not test"].join("\n")
  : ["The description is missing evidence AGENTS.md asks for (\"Issues, skills and delivery\"; .github/pull_request_template.md):", "",
    ...problems.map((problem) => `- ${problem}`), "", "Edit the description; this check runs again on its own."].join("\n");
console.log(report);
const summary = process.env["GITHUB_STEP_SUMMARY"];
if (summary) fs.appendFileSync(summary, `${report}\n`);
process.exitCode = problems.length === 0 || !required ? 0 : 1;
