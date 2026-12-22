import assert from "node:assert/strict";
import test from "node:test";
import { Inbox, type Message, type SendOptions } from "./inbox.ts";

function inbox(state: { idle: boolean; compacting?: boolean }) {
	const sent: [unknown, boolean][] = [];
	const box = new Inbox({
		send: (message: Message, options: SendOptions) => void sent.push([message.content, options.triggerTurn]),
		idle: () => state.idle,
		blocked: () => state.compacting === true,
	});
	return { box, sent, offer: (content: string) => box.offer({ customType: "r", content, display: true }) };
}

test("a result is delivered at once while nothing runs", () => {
	const { sent, offer } = inbox({ idle: true });
	offer("a");
	assert.deepEqual(sent, [["a", true]]);
});

test("results that arrive during a turn come together, and only the last continues it", () => {
	const { box, sent, offer } = inbox({ idle: false });
	for (const content of ["a", "b", "c"]) offer(content);
	assert.deepEqual(sent, []);
	box.flush();
	assert.deepEqual(sent, [["a", false], ["b", false], ["c", true]]);
	box.flush();
	assert.equal(sent.length, 3, "nothing is sent twice");
});

test("nothing is sent while compacting, and it is not lost", async () => {
	const state = { idle: false, compacting: true };
	const { box, sent, offer } = inbox(state);
	offer("a");
	box.flush();
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.deepEqual(sent, []);
	Object.assign(state, { idle: true, compacting: false });
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.deepEqual(sent, [["a", true]]);
});
