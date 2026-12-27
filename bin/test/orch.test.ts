import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

interface Out {
	code: number | null;
	out: string;
}

// A bare origin, a clone of it with a worktree on a branch of its own, and a repo config, with every
// path the scripts use inside one temp directory.
function repo(config: Record<string, unknown> = {}) {
	const root = mkdtempSync(path.join(tmpdir(), "orch-test-"));
	scratch.push(root);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
		XDG_CACHE_HOME: path.join(root, "cache"),
		PI_CODING_AGENT_DIR: path.join(root, "agent"),
	};
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf-8", stdio: "pipe" }).trim();
	const [origin, main, work] = ["origin.git", "main", "work"].map((name) => path.join(root, name));
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
	execFileSync("git", ["clone", "-q", origin, main], { env, stdio: "pipe" });
	git(main, "checkout", "-q", "-b", "main");
	writeFileSync(path.join(main, "app.txt"), "one\ntwo\nthree\n");
	git(main, "add", "-A");
	git(main, "commit", "-q", "-m", "start");
	git(main, "push", "-q", "origin", "main");
	git(main, "worktree", "add", "-q", "-b", "fix", work, "origin/main");
	const run = (script: string, args: string[] = [], cwd = work): Promise<Out> =>
		new Promise((resolve) => {
			const proc = spawn(path.join(bin, script), args, { cwd, env });
			let out = "";
			proc.stdout.on("data", (d) => (out += d));
			proc.stderr.on("data", (d) => (out += d));
			proc.on("close", (code) => resolve({ code, out: out.replace(/\x1b\[[0-9;]*m/g, "") }));
		});
	const configure = async (values: Record<string, unknown>) => {
		const id = (await run("orch-check", ["--repo-id"])).out.trim();
		mkdirSync(path.join(root, "agent", "orchestrator.d"), { recursive: true });
		writeFileSync(path.join(root, "agent", "orchestrator.d", `${id}.json`), JSON.stringify(values));
	};
	const message = path.join(root, "msg.txt");
	writeFileSync(message, "app: change it\n\nBecause of the test.\n");
	return { root, main, work, git, run, message, ready: configure({ check: "true", base: "origin/main", ...config }), configure };
}

const write = (dir: string, file: string, text: string) => writeFileSync(path.join(dir, file), text);

test("the repo id is the origin URL, the same for every way to write it", async () => {
	const { work, git, run } = repo();
	for (const url of ["git@example.com:own/App.git", "https://example.com/own/App", "ssh://git@example.com/own/App.git"]) {
		git(work, "remote", "set-url", "origin", url);
		assert.equal((await run("orch-check", ["--repo-id"])).out.trim(), "example.com-own-App");
	}
	git(work, "remote", "remove", "origin");
	assert.equal((await run("orch-check", ["--repo-id"])).out.trim(), "main", "without an origin it is the main checkout");
});

test("a repo without a config is an error that names the file, and so is a directory without a repo", async () => {
	const { run, configure, ready } = repo();
	await ready;
	await configure({ check: "true" });
	assert.match((await run("orch-check")).out, /\.json has no base/);
	const { root, run: bare, ready: written } = repo();
	await written;
	rmSync(path.join(root, "agent"), { recursive: true, force: true });
	const { code, out } = await bare("orch-check");
	assert.equal(code, 2);
	assert.match(out, /no config for this repo: \S+orchestrator\.d\/\S+\.json/);
	assert.match((await bare("orch-check", ["--dir", "/"])).out, /not a git worktree/);
});

test("changed files are formatted in place and never reported, and only those the glob matches", async () => {
	const { work, run, ready } = repo({ format: { "*.txt": "sed -i s/BAD/good/ {files}" } });
	await ready;
	write(work, "app.txt", "BAD\n");
	write(work, "it's new.txt", "BAD\n");
	write(work, "app.md", "BAD\n");
	const { code, out } = await run("orch-check");
	assert.equal(code, 0);
	assert.match(out, /^check passed \(check ran \d+s, waited \d+s\)\n$/);
	assert.equal(readFileSync(path.join(work, "app.txt"), "utf-8"), "good\n");
	assert.equal(readFileSync(path.join(work, "it's new.txt"), "utf-8"), "good\n");
	assert.equal(readFileSync(path.join(work, "app.md"), "utf-8"), "BAD\n");
});

test("a failed check prints from its first error, at most 40 lines, and names the full log", async () => {
	const { run, ready } = repo({ check: "echo building; echo '0 errors so far'; echo -e '\\033[31merror: first\\033[0m'; seq 1 100; exit 7" });
	await ready;
	const { code, out } = await run("orch-check");
	assert.equal(code, 7);
	const lines = out.split("\n");
	assert.equal(lines[0], "error: first");
	assert.equal(lines[39], "39");
	assert.match(lines[40], /^Error: check failed with status 7 .* Full output: \S+check\.log$/);
});

test("commands see the changed files and the base", async () => {
	const { work, run, ready } = repo({ check: 'test "$ORCH_FILES" = "$(printf "a.txt\\nb.txt")" && test "$ORCH_BASE" = origin/main && test "{files}" = "a.txt b.txt "' });
	await ready;
	write(work, "a.txt", "a");
	write(work, "b.txt", "b");
	assert.equal((await run("orch-check")).code, 0);
});

test("commands beyond the slots wait their turn and say so", async () => {
	const { root, run, ready } = repo({ slots: 1, check: `echo start >> ${"$"}{XDG_CACHE_HOME}/order; sleep 1; echo end >> ${"$"}{XDG_CACHE_HOME}/order` });
	await ready;
	const results = await Promise.all([run("orch-check"), run("orch-check"), run("orch-check")]);
	assert.deepEqual(results.map((r) => r.code), [0, 0, 0]);
	assert.equal(readFileSync(path.join(root, "cache", "order"), "utf-8"), "start\nend\n".repeat(3), "never two at once");
	assert.equal(results.filter((r) => /waiting for a free slot/.test(r.out)).length, 2);
});

test("a server the check leaves behind does not keep the slot", async () => {
	const { run, ready } = repo({ slots: 1, check: "setsid sleep 20 >/dev/null 2>&1 & true" });
	await ready;
	const started = Date.now();
	assert.equal((await run("orch-check")).code, 0);
	assert.equal((await run("orch-check")).code, 0);
	assert.ok(Date.now() - started < 10_000);
});

test("a step that passed is skipped for the same code, and only for that", async () => {
	const { root, work, git, run, configure, ready } = repo({ check: 'echo ran >> "$XDG_CACHE_HOME/count"; echo details' });
	await ready;
	const count = () => readFileSync(path.join(root, "cache", "count"), "utf-8").split("\n").length - 1;
	write(work, "app.txt", "changed\n");
	write(work, "new.txt", "new\n");
	assert.equal((await run("orch-check")).code, 0);

	const log = path.join(root, "again.log");
	const skipped = await run("orch-check", ["--log", log]);
	assert.match(skipped.out, /^check passed \(check ran 0s, waited 0s\), already on this exact code 0 min ago\n$/);
	assert.equal(readFileSync(log, "utf-8"), "details\n", "the output is there for whoever judges it");
	git(work, "add", "-A");
	git(work, "commit", "-q", "-m", "the same code, committed");
	await run("orch-check");
	assert.equal(count(), 1, "a commit does not change the code");

	await run("orch-check", ["--again"]);
	assert.equal(count(), 2);
	write(work, "new.txt", "newer\n");
	await run("orch-check");
	assert.equal(count(), 3, "an edit runs it again");
	await configure({ base: "origin/main", check: 'echo ran >> "$XDG_CACHE_HOME/count"; echo other' });
	await run("orch-check");
	assert.equal(count(), 4, "and so does another command");
});

test("failures and measurements are never skipped, nor is code that changed while the step ran", async () => {
	const { root, work, run, ready } = repo({
		check: 'echo ran >> "$XDG_CACHE_HOME/count"; false',
		measure: 'echo ran >> "$XDG_CACHE_HOME/count"',
		test: 'echo ran >> "$XDG_CACHE_HOME/count"; echo edited >> app.txt',
	});
	await ready;
	for (const step of ["check", "check", "measure", "measure", "test"]) await run("orch-check", ["--step", step]);
	write(work, "app.txt", "one\ntwo\nthree\n");
	await run("orch-check", ["--step", "test"]);
	assert.equal(readFileSync(path.join(root, "cache", "count"), "utf-8"), "ran\n".repeat(6));
});

test("measurements run one at a time unless the config allows more", async () => {
	for (const [measureSlots, together] of [[undefined, false], [2, true]] as const) {
		const { root, run, ready } = repo({ measure: 'echo start >> "$XDG_CACHE_HOME/order"; sleep 1; echo end >> "$XDG_CACHE_HOME/order"', measureSlots });
		await ready;
		await Promise.all([run("orch-check", ["--step", "measure"]), run("orch-check", ["--step", "measure"])]);
		assert.equal(readFileSync(path.join(root, "cache", "order"), "utf-8").startsWith("start\nstart"), together);
	}
});

test("an amend never rewrites somebody else's commit", async () => {
	const { main, work, git, run, message, ready } = repo();
	await ready;
	write(work, "app.txt", "ours\n");
	const onBase = await run("orch-land", ["--amend", "--message-file", message]);
	assert.equal(onBase.code, 0, onBase.out);
	assert.match(onBase.out, /becomes a new one/);
	assert.equal(git(work, "rev-parse", "HEAD~1"), git(main, "rev-parse", "HEAD"), "the base's commit is untouched");

	git(work, "commit", "-q", "--allow-empty", "--author", "Bo <bo@example.com>", "-m", "bo: theirs");
	write(work, "app.txt", "ours again\n");
	const onTheirs = await run("orch-land", ["--amend", "--message-file", message]);
	assert.equal(onTheirs.code, 0, onTheirs.out);
	assert.deepEqual(git(work, "log", "-3", "--format=%an %s").split("\n"), ["Test app: change it", "Bo bo: theirs", "Test app: change it"]);
	write(work, "app.txt", "and again\n");
	git(work, "commit", "-q", "--allow-empty", "--author", "Bo <bo@example.com>", "-m", "bo: more");
	assert.match((await run("orch-land", ["--amend"])).out, /pass --message-file/);
});

test("prepare commits, rebases onto the moved base and runs every step; push publishes the branch", async () => {
	const { main, work, git, run, message, ready } = repo({ test: "test -f other.txt", measure: "echo 42 ms", commitFlags: "-s" });
	await ready;
	write(main, "other.txt", "x");
	git(main, "add", "-A");
	git(main, "commit", "-q", "-m", "other");
	git(main, "push", "-q", "origin", "main");
	write(work, "app.txt", "one\nTWO\nthree\n");

	const prepared = await run("orch-land", ["--message-file", message]);
	assert.equal(prepared.code, 0, prepared.out);
	assert.match(prepared.out, /check passed[^]*test passed[^]*measure passed[^]*fix is ready at/);
	assert.match(git(work, "log", "-1", "--format=%B"), /^app: change it\n\nBecause of the test\.\n\nSigned-off-by: Test/);
	assert.equal(git(work, "rev-list", "--count", "origin/main..HEAD"), "1");

	write(work, "app.txt", "one\nTWO!\nthree\n");
	assert.equal((await run("orch-land", ["--amend"])).code, 0);
	assert.equal(git(work, "rev-list", "--count", "origin/main..HEAD"), "1", "an amend adds no commit");

	const pushed = await run("orch-land", ["--push"]);
	assert.equal(pushed.code, 0, pushed.out);
	assert.equal(git(work, "ls-remote", "origin", "refs/heads/fix").split("\t")[0], git(work, "rev-parse", "HEAD"));
});

test("a push with a message rewords the last commit, but never somebody else's", async () => {
	const { main, work, git, run, message, ready } = repo({ commitFlags: "-s" });
	await ready;
	write(work, "app.txt", "one\nTWO\nthree\n");
	assert.equal((await run("orch-land", ["--message-file", message])).code, 0);
	const tree = git(work, "rev-parse", "HEAD^{tree}");
	writeFileSync(message, "app: change it\n\n12% faster.\n");
	const pushed = await run("orch-land", ["--push", "--message-file", message]);
	assert.equal(pushed.code, 0, pushed.out);
	assert.match(git(work, "log", "-1", "--format=%B"), /^app: change it\n\n12% faster\.\n\nSigned-off-by: Test <test@example\.com>$/);
	assert.equal(git(work, "rev-parse", "HEAD^{tree}"), tree);
	assert.equal(git(work, "rev-list", "--count", "origin/main..HEAD"), "1");
	assert.equal(git(main, "ls-remote", "origin", "refs/heads/fix").split("\t")[0], git(work, "rev-parse", "HEAD"));

	git(work, "commit", "-q", "--allow-empty", "--author", "Other <other@example.com>", "-m", "theirs");
	const kept = await run("orch-land", ["--push", "--message-file", message]);
	assert.equal(kept.code, 0, kept.out);
	assert.match(kept.out, /not a commit of ours, so its message stays/);
	assert.equal(git(work, "log", "-1", "--format=%s"), "theirs");
});

test("prepare can leave out the measurement", async () => {
	const { work, run, message, ready } = repo({ measure: "echo measured; false" });
	await ready;
	write(work, "app.txt", "one\nTWO\nthree\n");
	const { code, out } = await run("orch-land", ["--message-file", message, "--no-measure"]);
	assert.equal(code, 0, out);
	assert.match(out, /check passed/);
	assert.doesNotMatch(out, /measure/);
});

test("each failing step has its own exit status", async () => {
	for (const [step, code] of [["check", 12], ["test", 13], ["measure", 14]] as const) {
		const { work, run, message, ready } = repo({ [step]: "echo 'error: no'; false" });
		await ready;
		write(work, "app.txt", "changed\n");
		const result = await run("orch-land", ["--message-file", message]);
		assert.equal(result.code, code, step);
		assert.match(result.out, /error: no/);
	}
});

test("a conflict lists its files, refuses leftover markers, and the same command continues after the fix", async () => {
	const { main, work, git, run, message, ready } = repo();
	await ready;
	write(main, "app.txt", "one\ntheirs\nthree\n");
	git(main, "commit", "-q", "-am", "theirs");
	git(main, "push", "-q", "origin", "main");
	write(work, "app.txt", "one\nours\nthree\n");

	const first = await run("orch-land", ["--message-file", message]);
	assert.equal(first.code, 11);
	assert.match(first.out, /conflict while rebasing fix onto origin\/main, in:\napp\.txt\n/);
	assert.equal((await run("orch-land", ["--message-file", message])).code, 11, "markers are still there");

	write(work, "app.txt", "one\ntheirs and ours\nthree\n");
	const fixed = await run("orch-land", ["--message-file", message]);
	assert.equal(fixed.code, 0, fixed.out);
	assert.equal(git(work, "log", "-1", "--format=%s"), "app: change it");
	assert.equal(git(work, "status", "--porcelain"), "");
	assert.equal(existsSync(path.join(work, ".git", "rebase-merge")), false);
});

test("a push that has to rebase first checks again", async () => {
	const { main, work, git, run, message, configure, ready } = repo();
	await ready;
	write(work, "app.txt", "one\nTWO\nthree\n");
	assert.equal((await run("orch-land", ["--message-file", message])).code, 0);
	write(main, "other.txt", "x");
	git(main, "add", "-A");
	git(main, "commit", "-q", "-m", "other");
	git(main, "push", "-q", "origin", "main");
	await configure({ base: "origin/main", check: "echo 'error: broken together'; false" });
	const { code, out } = await run("orch-land", ["--push"]);
	assert.equal(code, 12);
	assert.match(out, /broken together/);
	assert.equal(git(work, "ls-remote", "origin", "refs/heads/fix"), "", "nothing was pushed");
});

test("it never works on the base branch itself, nor pushes uncommitted edits", async () => {
	const { main, work, run, message, ready } = repo();
	await ready;
	assert.match((await run("orch-land", ["--message-file", message], main)).out, /refusing to work on main itself/);
	write(work, "app.txt", "changed\n");
	assert.match((await run("orch-land", ["--push"])).out, /has uncommitted changes/);
	assert.match((await run("orch-land")).out, /pass --message-file/);
});
