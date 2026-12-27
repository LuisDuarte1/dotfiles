// The scout reads and holds the context, the reasoner only decides: it gets a brief, asks for what is
// missing, writes the spec and judges the result. For an expensive reasoner, whose bill is mostly reading.
const scout = agent("scout", { model: args.scout, from: task.from });
const reasoner = agent("reasoner", { model: args.reasoner, asks: scout });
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
