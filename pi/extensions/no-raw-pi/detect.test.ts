import assert from "node:assert/strict";
import test from "node:test";
import { check, type Verdict } from "./detect.ts";

const cases: [Verdict, string][] = [
	["block", 'pi -p "x"'],
	["block", "nohup pi --print x &"],
	["block", 'cd repo && pi --mode json "x" > out'],
	["block", "timeout 600 pi -p x"],
	["block", "env FOO=1 pi -p x"],
	["block", "pi --mode rpc --no-session 2>err.txt"],
	["block", "make; pi -p x"],
	["block", "false || pi -p x"],
	["block", "cat task.md | pi -p"],
	["block", "(cd repo && pi -p x)"],
	["block", 'out=$(pi -p "x")'],
	["block", 'echo "$(pi -p x)"'],
	["block", "echo `pi -p x`"],
	["block", "cd repo\npi -p x"],
	["block", "setsid nohup nice -n 19 ionice -c3 pi --print x > log &"],
	["block", "exec pi -p x"],
	["block", "HOME=/root timeout -k 5 120 pi -p x 2>&1 | tail -5"],
	["block", 'timeout 120 command pi -p --model "$m" ping'],
	["block", '/usr/bin/time -f "%es" pi --no-session -p x'],
	["block", "~/.nix-profile/bin/pi -p x"],
	["block", 'pi --model m --session-dir "$d" --print "x"'],
	["block", "pi \\\n  --approve \\\n  -p x"],
	["block", "for m in a b; do pi -p --model $m x; done"],
	["block", "bash -c 'cd repo && pi -p x'"],
	["block", 'bash -lc "cd $d && pi -p x"'],
	["block", "bash <<'EOF'\npi -p x\nEOF"],
	["block", "cat <<EOF\n$(pi -p x)\nEOF"],

	["allow", "rg 'pi -p' ."],
	["allow", 'echo "pi -p"'],
	["allow", "pip -p x"],
	["allow", "api -p"],
	["allow", "ls ~/.pi/agent"],
	["allow", "cat ~/.pi/agent/settings.json | jq -r .defaultModel"],
	["allow", "./bin/solve-mr-comments"],
	["allow", "pi --help"],
	["allow", "pi --version"],
	["allow", "pi -p --help"],
	["allow", 'pi --help 2>&1 | grep -E "(-p|--print|--mode)"'],
	["allow", "pi install npm:pkg -l"],
	["allow", "pi"],
	["allow", 'pi "a bare prompt"'],
	["allow", "pi --mode text x"],
	["allow", "pi $FLAGS x"],
	["allow", "command -v pi"],
	["allow", 'pgrep -af "pi -p --model" | wc -l'],
	["allow", "git commit -m 'run pi -p in CI'"],
	["allow", "ls # then pi -p x"],
	["allow", "cat > run.sh <<'EOF'\npi -p x\nEOF\nchmod +x run.sh"],
	["allow", "python3 - <<'EOF'\nsubprocess.run(['pi', '-p', 'x'])\nEOF"],
	["allow", "node kbr.mjs exec box 'pi -p x'"],

	["hatch", "pi -p x # guard:allow-pi testing print mode itself"],
	["block", "pi -p x # guard:allow-pi"],
	["block", "pi -p x # guard:allow-pi\nls"],
	["block", "pi -p x # guard:allow-pin why not"],
	["allow", "ls # guard:allow-pi no launch here"],
];

test("blocks one-shot pi launches at command position and nothing else", () => {
	for (const [want, text] of cases) {
		assert.equal(check(text), want, JSON.stringify(text));
	}
});
