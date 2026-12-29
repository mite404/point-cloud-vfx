import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

const checker = join(import.meta.dir, "check-plan.mjs");
const rule =
	"Tests alone are not sufficient verification. A PR is verified only when its unit, live, and perf boxes are all checked.";
const validPlan = `# Demo

## How to read this
One box is one unit of work and names the evidence. Check a box only when its evidence exists. See playbooks/.
${rule}

## Program checklist
### Arm the program
### Spawn owners
### PR mechanics
### Verdict and merge
### Boot recipe
\`git show origin/main:\` /goal 30-minute status message

## PR 1
**Depends on.** None.
**Files.**
- [ ] Do the thing.
**Build.**
- [ ] Do the thing.
**You see.**
- [ ] Do the thing.
**Verify, unit.** ${rule}
- [ ] Check the thing.
**Verify, live.** ${rule} Ten lanes on \`sonnet/high\` at the PR head
${Array.from({ length: 10 }, (_, i) => `- [ ] Lane ${i + 1}. Save \`lane-${i + 1}.png\`. Pass when evidence exists.`).join("\n")}
**Verify, perf.** ${rule}
- [ ] Metric. Recorded.
- [ ] Probe. Recorded.
- [ ] Baseline. Recorded.
- [ ] Rule. Recorded.
**Review gate.** None.
**Merge.**
- [ ] Merge when approved.

## Close the program
Close.

## Appendix Prototype evidence
Recorded.
`;

function runPlan(plan: string) {
	const directory = mkdtempSync(join(tmpdir(), "check-plan-test-"));
	const file = join(directory, "plan.md");
	writeFileSync(file, plan);
	try {
		return spawnSync("node", [checker, file], { encoding: "utf8" });
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("ignores headings and prose inside matching Markdown fences", () => {
	for (const example of [
		"```markdown\n## Example only\n```\n",
		"   ```markdown\n## Example only\n   ````\n",
		"````markdown\n```markdown\n## Example only\n```\n````\n",
		"~~~markdown `info`\n## Example only\n ~~~\n",
		"````markdown\n~~~\n## Example only\n```\n``` info\n````\n",
		"```\nA colon: inside code\n```\n",
	]) {
		const result = runPlan(validPlan + example);
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
	}
});

test("still rejects headings and prose outside matching fences", () => {
	for (const example of [
		"```markdown\n## Example only\n```  \n## Example only\n",
		"~~~\n## Example only\n~~~\t\n## Example only\n",
		"```markdown `invalid`\n## Example only\n```\n",
	]) {
		const result = runPlan(validPlan + example);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('"## Example only" after Close the program');
	}
	const result = runPlan(validPlan + "```\nA colon: inside code\n```\nA colon: outside code\n");
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("mid-sentence colon");
});

test("accepts the wrapped plan skeleton shipped with the playbook", () => {
	const playbook = readFileSync(join(import.meta.dir, "../playbooks/multi-phase-plan.md"), "utf8");
	const skeleton = playbook.match(/^(`{3,})markdown\n([\s\S]*?)\n\1$/m)?.[2];
	expect(skeleton).toBeDefined();
	const result = runPlan(skeleton ?? "");
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
});
