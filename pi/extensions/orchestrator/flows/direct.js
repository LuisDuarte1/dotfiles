// The reasoner reads the code itself, writes the spec and judges the result. For a reasoner that is
// cheap to let read, and for tasks so small that a brief would cost more than it saves.
const reasoner = agent("reasoner", { model: args.reasoner, tools: ["read", "bash", "grep", "find", "ls"], from: task.from });
const implementer = agent("implementer", { model: args.implementer });

let spec = await reasoner.spec();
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
