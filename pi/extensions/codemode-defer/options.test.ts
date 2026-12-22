import assert from "node:assert/strict";
import test from "node:test";
import { scriptLabel, takeDeferOption, withGlobals } from "./options.ts";

test("globals go before the first code, after an options line, without moving lines", () => {
	assert.equal(withGlobals("return 1;", ["a();", "b();"]), "a();b();return 1;");
	assert.equal(withGlobals('// @options: {"timeout_ms":5}\nreturn 1;', ["a();"]), '// @options: {"timeout_ms":5}\na();return 1;');
	assert.equal(withGlobals("//\nreturn 1;", []), "//\nreturn 1;");
	assert.equal(withGlobals("// only a comment", ["a();"]), "// only a comment");
});

test("defer leaves the options line, keeping the other options and the line count", () => {
	assert.deepEqual(takeDeferOption('// @options: {"defer": true}\nreturn 1;'), { code: "//\nreturn 1;", defer: true });
	assert.deepEqual(takeDeferOption('  // @options: {"timeout_ms": 5, "defer": true}\r\nreturn 1;'), {
		code: '// @options: {"timeout_ms":5}\nreturn 1;',
		defer: true,
	});
	assert.deepEqual(takeDeferOption('// @options: {"defer": false}\nreturn 1;'), { code: "//\nreturn 1;", defer: false });
});

test("scripts without defer reach codemode unchanged, broken options included", () => {
	for (const code of ["return 1;", '// @options: {"timeout_ms": 5}\nreturn 1;', "// @options: {oops\nreturn 1;", '// @options: [1]\nx']) {
		assert.deepEqual(takeDeferOption(code), { code, defer: false });
	}
});

test("a defer that is not a boolean fails loudly", () => {
	assert.throws(() => takeDeferOption('// @options: {"defer": "yes"}\nreturn 1;'), /`defer` must be true or false/);
});

test("the label is the first line of code, after the options line and blank lines", () => {
	assert.equal(scriptLabel('// @options: {"defer": true}\n\n  await tools.bash({ command: "make" });\n'), 'await tools.bash({ command: "make" });');
	assert.equal(scriptLabel(`//\n${"x".repeat(100)}`, 10), "xxxxxxxxx…");
	assert.equal(scriptLabel("//\n"), "(empty script)");
});
