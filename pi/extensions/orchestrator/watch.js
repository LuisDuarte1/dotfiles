// Starter for the orchestrator's watcher: it ends, and so wakes the session, when something looks stuck.
// The limits are seconds and arguments; copy the file only if you need to watch something else.
async (limits = {}) => {
	const max = {
		run: 1800, // one run of an agent, since it was last started or continued
		silent: 720, // an agent's command or a task's script without new output
		waiting: 600, // a task that waits for your answer
		job: 3600, // a background script
		again: 900, // before the same thing is reported again
		atLeast: 0, // tasks that should be running
		idle: 300, // how long fewer than that may run
		skip: [], // names of agents, tasks and scripts that are fine
		...limits,
	};
	// Kept in the store, because the watcher is restarted after every report, and one that forgot what
	// it has just reported would wake the session with the same thing at once.
	const seen = load("orchestrator-watch") ?? {};
	const minutes = (seconds) => `${Math.round(seconds / 60)} min`;
	const line = (text, length) => String(text ?? "").replace(/\s+/g, " ").slice(0, length);
	let short;
	let errors = 0;
	for (;;) {
		const now = Date.now() / 1000;
		const report = [];
		const due = (key) => (seen[key] && now - seen[key] < max.again ? false : ((seen[key] = now), true));
		try {
			for (const a of await agent.list()) {
				const name = a.name ?? `#${a.id}`;
				if (a.status !== "running" || max.skip.includes(name)) continue;
				if (a.seconds > max.run && due(`run ${name}`)) {
					const { recent } = await agent.get(a.name ?? a.id).look({ steps: 8 });
					const steps = recent.map((step) => `  ${minutes(step.secondsAgo)} ago: ${line(step.step, 160)}`);
					report.push(`${name} has been running for ${minutes(a.seconds)}, now: ${line(a.doing, 160)}`, ...steps);
				} else if (a.silentSeconds > max.silent && due(`silent ${name}`)) {
					report.push(`${name} has been silent for ${minutes(a.silentSeconds)}, in: ${line(a.doing, 200)}`);
				}
			}
			const { tasks } = await tools.tasks({});
			for (const t of tasks) {
				if (max.skip.includes(t.name)) continue;
				if (t.status === "running" && t.log && t.silentSeconds > max.silent && due(`task ${t.name}`)) {
					report.push(`task ${t.name}: its ${t.step} script has been silent for ${minutes(t.silentSeconds)}, log: ${t.log}`);
				}
				if (t.status === "waiting" && t.stepSeconds > max.waiting && due(`waiting ${t.name}`)) {
					report.push(`task ${t.name} has been waiting ${minutes(t.stepSeconds)} for you (${t.waitingFor})`);
				}
				if (t.status === "interrupted" && due(`interrupted ${t.name}`)) report.push(`task ${t.name} was interrupted at its ${t.step} step; continue it or drop it`);
			}
			const running = tasks.filter((t) => t.status === "running").length;
			short = running < max.atLeast ? (short ?? now) : undefined;
			if (short && now - short >= max.idle && due("idle")) {
				report.push(`only ${running} of ${max.atLeast} tasks have been running for ${minutes(now - short)}; start the next, or work on better metrics`);
			}
			for (const job of (await tools.jobs({})).jobs) {
				if (job.label.includes("watch.js") || max.skip.includes(job.id)) continue;
				if (job.seconds > max.job && due(`job ${job.id}`)) report.push(`script ${job.id} has been running for ${minutes(job.seconds)}: ${line(job.lastCall ?? job.label, 160)}`);
			}
			errors = 0;
		} catch (error) {
			// A reload makes a call or two fail; only a watcher that cannot see anything any more reports it.
			// It ends then, because a silent one would look like nothing is stuck.
			if (++errors >= 5) report.push(`the watcher itself fails: ${error}`);
		}
		if (report.length > 0) {
			store("orchestrator-watch", seen);
			return `${report.join("\n")}\n\nThe watcher has ended; start it again, with better limits if this was a false alarm.`;
		}
		await tools.bash({ command: "sleep 15", timeout: 60 });
	}
};
