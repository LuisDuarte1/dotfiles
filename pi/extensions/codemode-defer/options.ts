const PREFIX = "// @options:";

// Codemode rejects unknown @options keys, so `defer` leaves the line before the script reaches it.
// A line left without options becomes a bare `//`, which keeps the script's line numbers.
export function takeDeferOption(code: string): { code: string; defer: boolean } {
	const newline = code.indexOf("\n");
	const first = (newline === -1 ? code : code.slice(0, newline)).replace(/\r$/, "");
	const trimmed = first.trimStart();
	if (!trimmed.startsWith(PREFIX)) return { code, defer: false };
	let options: unknown;
	try {
		options = JSON.parse(trimmed.slice(PREFIX.length).trim());
	} catch {
		return { code, defer: false }; // codemode reports the broken line itself
	}
	if (!options || typeof options !== "object" || Array.isArray(options) || !("defer" in options)) return { code, defer: false };
	const { defer, ...rest } = options as Record<string, unknown>;
	if (typeof defer !== "boolean") throw new Error(`@options field \`defer\` must be true or false, got ${JSON.stringify(defer)}`);
	const line = Object.keys(rest).length > 0 ? `${PREFIX} ${JSON.stringify(rest)}` : "//";
	const body = newline === -1 ? "" : code.slice(newline + 1);
	return { code: `${line}\n${body}`, defer };
}

// The globals go in front of the first line of code, after an options line, which has to stay first;
// adding no line of their own keeps the line numbers in a script's errors right.
export function withGlobals(code: string, globals: Iterable<string>): string {
	const prelude = [...globals].join("");
	if (!prelude) return code;
	const newline = code.indexOf("\n");
	const first = newline === -1 ? code : code.slice(0, newline);
	if (!first.trimStart().startsWith("//")) return prelude + code;
	return newline === -1 ? code : `${first}\n${prelude}${code.slice(newline + 1)}`;
}

export function scriptLabel(code: string, max = 80): string {
	const line = code.split("\n").find((l) => l.trim() !== "" && !/^\s*\/\/\s*(@options:.*)?$/.test(l))?.trim() ?? "(empty script)";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
