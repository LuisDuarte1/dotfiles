// Results of deferred work, held while a turn runs and handed over together when it ends. pi itself
// delivers one queued message per turn, so five waiting results used to cost five turns.

export interface Message {
	customType: string;
	content: unknown;
	display: boolean;
	details?: unknown;
}

export interface SendOptions {
	triggerTurn: boolean;
	deliverAs?: "steer";
}

export interface InboxDeps {
	send(message: Message, options: SendOptions): void;
	idle(): boolean;
	// Compaction aborts a running turn and is broken by one that starts, and during a /reload nobody
	// can send, so messages wait until this is false again.
	blocked(): boolean;
}

const RETRY_MS = 200;

export class Inbox {
	private held: Message[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly deps: InboxDeps;

	constructor(deps: InboxDeps) {
		this.deps = deps;
	}

	get size(): number {
		return this.held.length;
	}

	offer(message: Message): void {
		this.held.push(message);
		if (this.deps.blocked()) this.later();
		else if (this.deps.idle()) this.flush();
	}

	// Each result stays a message of its own, with its own heading, renderer and details; only the last
	// one starts or continues a turn, and by then the others are already in the context.
	flush(): void {
		if (this.held.length === 0) return;
		if (this.deps.blocked()) return this.later();
		const messages = this.held.splice(0);
		const last = messages.pop() as Message;
		for (const message of messages) this.deps.send(message, { triggerTurn: false });
		this.deps.send(last, { triggerTurn: true, deliverAs: "steer" });
	}

	private later(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.held.length > 0 && (this.deps.blocked() || this.deps.idle())) this.flush();
		}, RETRY_MS);
		this.timer.unref?.();
	}
}
