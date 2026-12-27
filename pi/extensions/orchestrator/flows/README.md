# Flows

A flow is the script that takes a task from goal to push: who does what, in which order. It is the body of an async
function, so `await` works and nothing is imported. Two ship, and either is a good start for your own:

- `default.js`: a scout reads the code and briefs the reasoner, who looks up small things itself (`read`, `grep`, `find`,
  `ls`) and asks the scout for the rest. A task runs this one unless `flow` or the repo's config says otherwise.
- `direct.js`: the reasoner reads the code itself. For a cheap one, or a small change.

## Where they live

The first file called `<name>.js` wins, in this order:

1. `flows/` of the session, next to its notes. Try things here.
2. `~/.pi/agent/orchestrator.d/flows/`, for every session. Move a flow here once it has proved itself.
3. This folder.

This also holds for the flows that ship: a `default.js` of your own replaces the loop for everything that follows. A repo picks
its default with `flow` in its config, and what that flow gets with `args`.

Each task runs its own copy, `<session>/<task>/flow.js`. To change a task that has started, stop it or let it wait, edit that
copy, and continue it with `delegate({ name })`. `delegate({ name, flow })` gives it another flow instead. Steps before the
first difference stay done, all later ones run again. A new model or tool list counts for the steps that are still to come.

## Steps

`agent(role, options)` names an agent: `role` is a file in `~/.pi/agent/agents/`. Options, all optional:

| Option | |
|---|---|
| `model` | `provider/model-id`, instead of the role's own |
| `tools` | The only tools it gets, instead of those in its file. It cannot call any other |
| `asks` | An agent that answers its questions. It then has the tool `ask_scout`, and no other one unless `tools` says so |
| `as` | Another name, when one role is used twice; if this role has no model of its own, it uses the model that the role named here would get |
| `from` | Name of a finished subagent of the same role to start from as a copy; `task.from` is what `delegate` got (`scout` in `default` when no flow is named, `reasoner` in `direct`) |
| `minutes` | Time limit in minutes per prompt before you are woken to look: a number for all its prompts, or an object per kind (`brief`, `answers`, `spec`, `judge`, `build`, `conflict`, `repair`, `ask`) |
| `<transport>` | Any parameter registered on `subagent:transports` (e.g. a container); unknown options are refused in rehearsal |

| Step | Does | Returns |
|---|---|---|
| `scout.brief()` | Reads the code and hands over a brief, in which code has put every quote | `{ text }` |
| `reasoner.spec({ brief })` | Asks for a spec, from a brief if there is one. Waits for you on a question or a review | the spec |
| `reasoner.respec(problem)` | Asks for a corrected spec, at most 3 times before it waits for you | the spec |
| `implementer.build(spec)` | Edits until the check passes, at most 3 repairs. A spec of your own is `{ text, commit }` | `{ problem }` if it did not work out |
| `verify({ repair, measure })` | Commits, rebases, checks, tests, measures. `repair` is the agent that solves conflicts; `measure: false` skips the measurement | `{ results, passed, diff }` or `{ problem }` |
| `reasoner.judge(work)` | Judges what `verify` returned. `notes` in it is shown to the reasoner as well | `{ is, why, spec }`; `is` is `land`, `stop`, `revise` or `next` |
| `anyone.ask(text)` | One prompt, one answer. It knows only what the text says | `{ text }` |
| `land(verdict, { repair })` | Pushes and ends the task. Goes on only after a conflict that `repair` has solved | `{ problem }` if any; verify and judge again |
| `stop(why)` | Ends the task without pushing | |

Also there: `task` (`name`, `goal`, `context`, `worktree`, `from`) and `args`.

A second opinion before the verdict:

```js
const { text } = await agent("review", { model: args.review }).ask(`Look for bugs in this change to ${task.worktree}:\n${work.diff}`);
const verdict = await reasoner.judge({ ...work, notes: text });
```

## Running an agent elsewhere

Passing a registered transport's option to `agent()` works for every role and every flow
(`agent("implementer", { container: {} })`, where the key is whatever the transport registers). Changing a transport
option in a running task's flow does not repeat finished steps, just like `model` and `tools`. If a transport disappears
after a `/reload` while a task runs, the step ends with an error naming the missing option instead of falling back to
local, and the task can be continued.

Every agent of a flow — local or elsewhere — runs with the task's worktree as its working directory (`cwd`). Before
each run through a transport, the orchestrator calls the transport's optional `forTask(value, { worktree, files, edits })`
with the worktree, existing files outside the worktree that the prompt mentions, and whether this agent may change
files (`tools` includes `edit` or `write`, or `tools` is unset). Only files that the task itself wrote (logs of the last
results, a saved `change.diff`, the spec) are passed in `files`; a file that only the goal or the context names is not
copied by itself because it may be private — a flow that needs it elsewhere names it in the transport's own option. A
transport without `forTask` receives the flow's value unchanged.

When `edits` is true, the transport brings edits back into the local worktree at the end of the run (`RpcChannel.finish`),
before `check` runs; if that fails, the task stops at that step with the reason and can be continued. During conflict
repair, the local worktree is mid-rebase with conflict markers; the transport mirrors those conflicted files and brings
the resolved edits back without disturbing the in-progress rebase. When `edits` is false (for example a scout or
reasoner whose shell commands leave files behind), nothing comes back and the transport discards whatever the run changed
elsewhere, at the latest before the next run, so leftover files never block later runs.

`child.ts` and `brief.ts` form a standalone pi extension (default export, no `PI_SUBAGENT_CHILD` needed, depends only on
pi and typebox) so another pi running elsewhere can load `ask_scout` and `hand_over` on its own and hand results back
identically.

**Project trust**: subagents run in RPC mode, which cannot show an interactive project-trust prompt. If a task's worktree
has protected project resources (`.pi/settings.json`, `.pi/extensions`, `.pi/mcp.json`, `.pi/skills`, `.agents/skills`,
etc.) and no saved decision in `~/.pi/agent/trust.json` covers the worktree or an ancestor, pi skips those resources when
`defaultProjectTrust` is `"ask"` or `"never"` (while still loading `AGENTS.md` / `CLAUDE.md`). Save a decision for the
worktree or an ancestor directory with `/trust` when local flow agents need project-local `.pi/` resources.

**Limits**: a transport used in a flow must implement `resolve` (so named agents can continue), and one used with `from`
must set `supportsFromFile: true` (refused in rehearsal otherwise).

## Rules

- There is no clock, no randomness, no network and no file system, because a flow runs again from the top after a restart and
  must take the same way. Finished steps then return what they returned before.
- Steps run one after the other, also when they are started together.
- An agent with `asks` may ask 6 times per step. The answers come from the same scout session every time, so it can still be
  asked while the reasoner judges, and it may run a test or a measurement when asked for one.
- `delegate` rehearses a flow with made-up results before it starts, once straight to landing and once with a revision. It
  refuses one that breaks there, or that names an unknown agent, model or argument. Other branches are not tried.
- What a flow cannot change: `land` pushes only a commit that `verify` has checked and tested, and one that failed only if a
  reasoner approved it; scripts make all commits, on the task's own branch; after 60 runs of its agents a task waits for you.
- Each prompt has a time limit (defaults in minutes: `brief` 10, `answers` 6, `spec` 25, `judge` 15, `build` 30, `conflict` 10, `repair` 10, `ask` 15). When a prompt runs past its limit, you get a message with what the agent is doing and its last steps, and again after the same time if it is still running. The agent is not told and nothing is stopped; you decide whether to let it go on, steer it, stop it, or change its flow.
