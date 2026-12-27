export type Verdict = "spec" | "revise" | "next" | "land" | "stop" | "ask";

export const SPEC_SECTIONS = [
	"Goal",
	"Today",
	"Change",
	"Edge cases",
	"Tests",
	"Leave alone",
	"Check and measure",
	"Done when",
	"Commit",
	"Review",
] as const;

const REQUIRED: Record<Verdict, readonly string[]> = {
	spec: SPEC_SECTIONS,
	revise: SPEC_SECTIONS,
	next: SPEC_SECTIONS,
	land: ["Why"],
	stop: ["Why"],
	ask: ["Question"],
};

export interface Spec {
	text: string;
	commit: string;
	review: boolean;
	reviewWhy: string;
}

export interface Reply {
	verdict: Verdict;
	sections: Map<string, string>;
	followUps?: string;
	spec?: Spec;
	commit?: string;
}

const key = (heading: string) => heading.toLowerCase().replace(/[^a-z]+/g, " ").trim();

// Specs quote code, so a "## " line inside a fence is not a heading, and a shell comment in an
// example must not end the section it is in.
export function parseSections(text: string): Map<string, string> {
	const sections = new Map<string, string>();
	let current: string | undefined;
	let lines: string[] = [];
	let fence: string | undefined;
	const close = () => {
		if (current !== undefined) sections.set(current, lines.join("\n").trim());
		lines = [];
	};
	for (const line of text.split("\n")) {
		const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		if (marker) {
			if (!fence) fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
		}
		const heading = fence || marker ? undefined : /^##\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
		if (heading) {
			close();
			current = key(heading);
		} else lines.push(line);
	}
	close();
	return sections;
}

function lastLine(text: string, label: string): { value: string; rest: string } | undefined {
	const pattern = new RegExp(`^[\\s>*_#\`-]*${label}:[\\s*_\`]*([a-z]+)[^\\n]*$`, "gim");
	const match = [...text.matchAll(pattern)].at(-1);
	if (!match) return undefined;
	return { value: match[1].toLowerCase(), rest: text.slice(match.index + match[0].length) };
}

// Reasoners used to list several messages here, and all of them ended up in one commit. A task gets
// more commits through `next`, which also checks and judges each one alone.
function severalCommits(commit: string): boolean {
	const fences = commit.match(/^\s*(`{3,}|~{3,})/gm)?.length ?? 0;
	return fences > 2 || (commit.match(/^[\s*_#>-]*commit \d+\b/gim)?.length ?? 0) > 1;
}

function unfence(text: string): string {
	return text.replace(/^\s*(`{3,}|~{3,})[^\n]*\n([^]*?)\n\s*\1\s*$/, "$2").trim();
}

// The errors are sent to the reasoner as they are, so they tell it what to send again. That is much
// cheaper than giving up on a long analysis because of a missing heading.
export function parseReply(text: string, allowed: readonly Verdict[]): Reply {
	const found = lastLine(text, "VERDICT");
	const options = allowed.map((verdict) => `\`VERDICT: ${verdict}\``).join(", ");
	if (!found) throw new Error(`Your reply has no verdict line. End it with one of ${options}, followed by its sections.`);
	const verdict = found.value as Verdict;
	if (!allowed.includes(verdict)) throw new Error(`\`VERDICT: ${found.value}\` is not possible here. Use one of ${options}.`);
	const sections = parseSections(found.rest);
	const missing = REQUIRED[verdict].filter((name) => !sections.get(key(name)));
	if (missing.length > 0) {
		const names = missing.map((name) => `\`## ${name}\``).join(", ");
		throw new Error(`Your \`VERDICT: ${verdict}\` misses these sections, or they are empty: ${names}. Send the whole reply again, with all of them.`);
	}
	const reply: Reply = { verdict, sections, followUps: sections.get(key("Follow-ups")) };
	if (verdict === "stop" || verdict === "ask") return reply;
	if (verdict === "land") {
		// The spec's message was written before anything was measured, so the approval may bring a better one.
		const commit = sections.get("commit");
		if (commit && severalCommits(commit)) throw new Error("`## Commit` after `VERDICT: land` holds one message, for the last commit. Send the whole reply again.");
		return commit ? { ...reply, commit: unfence(commit) } : reply;
	}
	if (severalCommits(sections.get("commit") ?? "")) {
		throw new Error("`## Commit` holds one message, because one spec is one commit. Send the whole reply again with the spec of the first commit only. Once that is built and judged, `VERDICT: next` takes the spec of the following one.");
	}
	const review = sections.get("review") ?? "";
	const answer = /^[\s*_`]*(yes|no)\b[\s*_`:,.;–—-]*/i.exec(review);
	if (!answer) throw new Error("`## Review` must start with yes or no. Send the whole reply again.");
	reply.spec = {
		text: SPEC_SECTIONS.map((name) => `## ${name}\n\n${sections.get(key(name))}`).join("\n\n"),
		commit: unfence(sections.get("commit") ?? ""),
		review: answer[1].toLowerCase() === "yes",
		reviewWhy: review.slice(answer[0].length).trim(),
	};
	return reply;
}

export interface Build {
	status: "done" | "mismatch";
	report: string;
}

// An implementer that forgot the line has still ended its turn, and the check that follows finds out
// whether it was really done, so only an explicit mismatch is treated as one.
export function parseBuild(text: string): Build {
	const found = lastLine(text, "STATUS");
	if (!found) return { status: "done", report: text.trim() };
	const report = found.rest.trim() || text.slice(0, text.length - found.rest.length).trim();
	return { status: found.value === "mismatch" ? "mismatch" : "done", report };
}
