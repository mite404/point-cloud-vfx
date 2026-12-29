# pstack model configuration (Amp)

One line per role. Delete a line to fall back to the skill's inline default. `/setup-pstack`
rewrites the **Roles** block and keeps every other section as written.

## Notation

A role value is `<alias>/<effort>`, such as `opus/medium`. It maps one to one onto native
`create_thread`: the alias is `agent_mode` and the effort is `effort`. A full model ID with an
effort, such as `openai/gpt-6.1-sol/medium`, also works. Bump a model version in this table, not in
the role lines.

| Alias    | `agent_mode`                 | Family | Bills to (personal Model Routing) |
| -------- | ---------------------------- | ------ | --------------------------------- |
| `opus`   | `anthropic/claude-opus-5-5`  | claude | Claude subscription               |
| `sonnet` | `anthropic/claude-sonnet-5-5`| claude | Claude subscription               |
| `haiku`  | `anthropic/claude-haiku-5-5` | claude | Claude subscription               |
| `fable`  | `anthropic/claude-fable-5-2` | claude | Claude subscription               |
| `sol`    | `openai/gpt-6.1-sol`         | gpt    | ChatGPT subscription              |
| `astra`  | `openai/gpt-6-astra`         | gpt    | ChatGPT subscription              |
| `astra-6.2` | `openai/gpt-6.2-astra`    | gpt    | ChatGPT subscription              |
| `luna`   | `openai/gpt-6-luna`          | gpt    | ChatGPT subscription              |

Two more values are not models:

- `inherit-parent` / `auto`: run on the parent thread's own model and effort.
- `adversary`: the first `adversary pool` entry whose family differs from the parent thread's
  family. The parent's model is named in `create_thread`'s `agent_mode` description ("This thread's
  model"). A Claude parent gets `astra/high`; a GPT parent gets `fable/high`. A parent from
  any other family gets the first pool entry.

**No seat runs above `high`.** No role line, inline default, or escalation may pass `xhigh` or
`max` to any model; a seat that needs more depth gets a stronger model, not more effort. Keep every
seat on the `claude` and `gpt` families so it bills to a subscription, not Amp credits.

## Tiers

| Tier            | For                                                                          |
| --------------- | ---------------------------------------------------------------------------- |
| `opus/high`     | judgment, prose, vague intent, planning, complex or long scoped work         |
| `opus/medium`   | **the default balance.** Most tasks, whether orchestration or code generation |
| `sonnet/medium` | the plan exists and is specific enough for a junior eng to follow            |
| `haiku`         | no reasoning: read a file, verify a line, hand line numbers back             |
| `sol/medium`    | the GPT seat in a panel or race                                              |
| `astra/high`, `fable/high` | the `adversary`: opposite-family code review                      |

Escalate to `opus/high` only when the problem is genuinely complex, the PR is long, or the scope is
difficult. Drop to `sonnet/medium` the moment a plan is written and its design choices and code
snippets are concrete. Drop to `haiku` when no reasoning is needed at all. `opus/medium` is where a
task lands when none of those apply.

## Roles

```
lookup, verification, line numbers, single-file reads: haiku
recall: haiku
feature, refactoring: sonnet/medium
how explorer: sonnet/medium
why investigators: sonnet/medium
swarm workers: sonnet/medium
default, most tasks (orchestration or code generation): opus/medium
coordinator, orchestration, delegation: opus/medium
planning: opus/high
bug-fix: opus/high
perf-issue: opus/high
hillclimb: opus/high
reflect tooling: opus/high
complex problems, long PRs, difficult scoped work: opus/high
judgment and prose: opus/high
hardest tasks: opus/high
how explainer: opus/high
why synthesizer: opus/high
reflect judgment, divergent, synthesizer: opus/high
adversary pool: astra/high, fable/high
code verifier (independent verdict on code another agent wrote): adversary
how critics: opus/medium, sol/medium, adversary
arena runners: fable/medium, astra-6.2/medium, opus/medium
architect runners: opus/medium, sol/medium, adversary
interrogate reviewers: opus/medium, sol/medium, adversary
external reviewer, prose: moonshotai/kimi-k2.6
external reviewer, code: moonshotai/kimi-k2.7-code
external reviewer, escalated: moonshotai/kimi-k3
```

Panel lines (`how critics`, `arena runners`, `architect runners`, `interrogate reviewers`) seat one
thread per entry. The `adversary pool` line seats one.

## Seats: every role runs as a visible child thread

Every pstack seat (delegate, explorer, investigator, critic, runner, judge, reviewer, verifier,
worker) is a child thread that **the thread running the skill** creates with native
`create_thread`. Never use `Task` for a seat: it cannot pick a model and runs on the parent's. Never
start a seat through a plugin, the CLI (`amp threads new`, `amp -x`), or a terminal process, and
never create a middle thread whose only job is to create the seats.

Create every seat of a fan-out in one message:

- `agent_mode`: the resolved model ID from the alias table. `effort`: the resolved effort; omit it
  for `haiku` and `inherit-parent`.
- `executor`: `orb`. Omit `project`, so the seat lands in this thread's project and shows nested
  under this thread.
- `archive_when_done`: `false`. The creating thread archives throwaway seats itself, per
  **Cleanup**, because a seat may still be resumed while its result is judged or grafted.
- `title`: `<skill> <role> <n>: <alias>/<effort>`, such as `arena runner 3: astra/high`.
- `intent`: `independent-review` for critics, judges, reviewers, and verifiers; `parallel-work`
  for runners and workers; `delegation` for a single delegate.
- `prompt`: self-contained. Open with "Read the `poteto-mode` skill's `SKILL.md` in full before any
  work, including its Principles index." Then the task, the grounding, the write scope (read-only
  seats: "Do not edit files"), the verification contract, this thread's URL, and "Do the work
  yourself in this thread. Do not create other threads."

As soon as creation returns, post each seat's thread link with its alias and effort. Join with
`wait_for_threads`, then read each seat's final message with `read_thread` (context `current`). Do
not also ask seats to reply. For long runs, ask for milestone messages only (approach set, approach
changed, blocked) with `send_thread_message`. Idle, awaiting approval, or error is not success: read
the result. A timeout does not stop a writer, so resume or stop it explicitly before retrying.

**Inputs.** An orb starts from the project's remote default branch, not this checkout. When a seat
needs unpushed changes, transfer them with `upload_thread_file` before its work prompt, or put the
diff in a read-only seat's brief. Give each writer its own orb; never put two writers in one
checkout. Fetch results with `download_thread_changes` or `download_thread_file` into a separate
local directory per seat. Messages and commit IDs do not move files.

**Drops.** If `create_thread` rejects a model or effort, the seat drops: run the others and name the
dropped seat in one report line. Never swap in another model, effort, or paid provider.

**Cleanup.** Archive only throwaway seats: arena candidates, the arena reviewer, read-only seats
(explorers, critics, investigators, reviewers, verifiers, judges), probes, and tests. Archive them,
dropouts included, with `update_thread` (`archived: true`) once their result reaches this thread
(arena: graft verified and synthesis note posted; panels: findings folded into the reply). Archived
threads stay readable with `read_thread`, and the delivered report keeps their links.

Never archive a thread that delivers work: one that opened a PR, pushed commits, or holds the arena
graft. The user keeps those visible with their PR or ship state and archives them themselves. A
swarm worker or delegate is throwaway only when it shipped nothing. Never archive the thread the
user is talking in, or a seat that is still working or awaiting approval: stop or finish it first.

## Auto-routed panels

`poteto-mode` routes nontrivial changes, architecture decisions, and "are we sure?" into `how`,
`architect`, or `interrogate` on its own. A route the user did not ask for seats only the
`adversary` entry of that panel, and the report says the full panel is available on request. Seat
the whole panel when the user named the skill, asked for a panel or a second opinion, or said the
work is hard. `arena` and `swarm` only run when the user invokes them.

## Metered third vendor: Kimi via OpenRouter, `interrogate` only

The panels were four vendors on purpose: different families fail differently, and their disagreement
is the signal. The **Seats** rule above seats `claude` + `gpt` on subscriptions. Kimi is a third
family on metered credit, so it stays gated.

the `interrogate` skill's `scripts/external-review` posts a prompt to OpenRouter and prints the
reply. It reads `POTETO_OPENROUTER_KEY` first and falls back to `OPENROUTER_API_KEY`; `--estimate`
prints which one it used.

**Spending rule.** OpenRouter is billed per token against prepaid credits. Only `interrogate` spends
this seat, and only when the user invoked `/interrogate` by name or asked for a second opinion or an
outside model. `/poteto-mode` auto-routes to `interrogate` on "contested design before shipping", so
`interrogate` firing is not by itself that ask. `how` critics, `architect` runners, `arena` runners,
and the `arena` reviewer never buy it. No key set means no seat: say so in the report.

### Which Kimi

| Model                       | Blended $/M (1:3) | Context | Seat                                            |
| --------------------------- | ----------------- | ------- | ----------------------------------------------- |
| `moonshotai/kimi-k2.7-code` | 2.72              | 262k    | any code review, basic or hard                  |
| `moonshotai/kimi-k2.6`      | 3.24              | 262k    | prose, and comparisons that are not about code  |
| `moonshotai/kimi-k3`        | 12.00             | 1M      | second opinion on a high-stakes `opus/high` verdict |

`k2.7-code` costs **less** than `k2.6` and is code-tuned, so there is no cost reason to start at
k2.6 for a diff and escalate; start at k2.7-code and stay there. The real escalation is to `k3`, at
roughly 4x k2.7-code, and it is worth spending only where an `opus/high` verdict on high-stakes work
is about to be trusted without a second family disagreeing with it. Its 1M context is the other
reason to reach for
it: a diff or corpus that will not fit in 262k leaves no cheaper option.

Reaching for `k3` on a routine review is the waste this table exists to prevent. Reaching for `k2.6`
on a diff is the wrong instrument at a higher price.

## Lenses for single-family seats

Seats that share a family (a panel with drops, or two Claude tiers in one panel) replace vendor
diversity with **lens diversity**: give each a distinct brief (correctness, security, performance,
does-it-actually-reproduce) rather than the same prompt at a different tier. Effort separates depth;
only the prompt separates perspective. A panel of identical prompts is one opinion sampled four
times, and reporting it as four is the failure this note exists to prevent.
