// Runs one flow in a thread of its own, so a script that hangs cannot freeze pi. It can only reach
// the steps, and nothing that changes between runs, because after a restart it is run again.
import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";

const { code, args, task } = workerData;
const waiting = new Map();
const read = new Set();
let calls = 0;

const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const step = (name, input, agent) =>
	new Promise((resolve) => {
		waiting.set(calls, resolve);
		parentPort.postMessage({ id: calls++, name, input: plain(input), agent: plain(agent), read: [...read] });
	});
parentPort.on("message", ({ id, value }) => {
	waiting.get(id)(value);
	waiting.delete(id);
});

const VERBS = ["brief", "spec", "respec", "build", "judge", "ask"];
const agent = (role, options = {}) => {
	const self = { role, ...options };
	const named = options.as ?? role;
	for (const verb of VERBS) Object.defineProperty(self, verb, { value: (input) => step(`${named}.${verb}`, input, self) });
	return self;
};

const refuse = (what) => () => {
	throw new Error(`${what} is not available in a flow: it would give another result when the flow runs again after a restart`);
};
class FixedDate extends Date {
	constructor(...given) {
		if (given.length === 0) refuse("the current time")();
		super(...given);
	}
	static now = refuse("the current time");
}
Math.random = refuse("Math.random()");

const watched = new Proxy(args, { get: (target, key) => (typeof key === "string" && read.add(key), target[key]) });

const globals = {
	agent,
	verify: (options) => step("verify", options),
	land: (verdict, options) => step("land", { verdict, ...options }),
	stop: (why) => step("stop", why),
	args: watched,
	task,
	Date: FixedDate,
	process: undefined,
	fetch: undefined,
	setTimeout: undefined,
};

const where = (error) => {
	const line = /flow\.js:(\d+)/.exec(error?.stack ?? "")?.[1];
	return `${line ? `line ${line}: ` : ""}${error?.message ?? error}`;
};
try {
	const run = vm.compileFunction(`return (async () => {\n${code}\n})()`, Object.keys(globals), { filename: "flow.js", lineOffset: -1 });
	await run(...Object.values(globals));
	parentPort.postMessage({ done: true, read: [...read] });
} catch (error) {
	parentPort.postMessage({ done: true, error: where(error), read: [...read] });
}
