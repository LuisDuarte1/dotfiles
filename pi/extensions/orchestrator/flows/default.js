// The scout reads and briefs; the reasoner gets the brief, looks up small things itself, and asks the
// scout for the rest. Cheaper than a reasoner that reads everything itself, with fewer round trips.
const scout = agent("scout", { model: args.scout, from: task.from });
const reasoner = agent("reasoner", { model: args.reasoner, asks: scout, tools: ["read", "grep", "find", "ls", "ask_scout"] });
const implementer = agent("implementer", { model: args.implementer });

let spec = await reasoner.spec({ brief: await scout.brief() });
let work = await implementer.build(spec);
for (;;) {
	if (!work.problem) work = await verify({ repair: implementer });
	if (work.problem) {
		spec = await reasoner.respec(work.problem);
	} else {
		const verdict = await reasoner.judge(work);
		if (verdict.is === "stop") await stop(`The reasoner advises against landing it: ${verdict.why}`);
		if (verdict.is === "land") {
			work = await land(verdict, { repair: implementer }); // goes on only after a conflict, with changed code
			continue;
		}
		spec = verdict.spec; // a revision, or the next commit
	}
	work = await implementer.build(spec);
}
