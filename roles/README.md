# Kinetic's roles

The roles every hub has. Each is a way of working, not a task: what a task
needs on top (which function, which finding, which comparison) comes in the
task's instructions, which complete the role and never replace it. The hub
installs these on start and updates them with each release; a project's own
lasting needs (its build, its conventions) go in a project role defined by its
maintainers.

Front matter: `name`, `kind` (`reads`: reports only; `writes`: produces a
change), and optionally `requires`, `model`, `effort` (HUB.md, Roles).

| Role | Kind | Use it to |
| --- | --- | --- |
| [triage](triage.md) | reads | understand an issue before anyone writes code |
| [design](design.md) | reads | settle a contract or approach before code |
| [fix](fix.md) | writes | take an issue (code or documentation) to a ready draft, or continue a draft with findings |
| [review](review.md) | reads | review a draft revision or pull request completely |
| [verify](verify.md) | reads | check one specific claim with an executable probe or a measurement |
| [audit](audit.md) | reads | go through the code for one kind of problem; the hub opens it where the project has `audit` on and agents are free |
| [retro](retro.md) | reads | look back at a draft that ended and recommend changes; the hub opens it when `KINETIC_HUB_RETRO=on` |

Lines the hub reads in a final message: `triage` ends with `PATHS:` and
`ACCEPT:` lines, `retro` with `RECOMMEND:` lines and a verdict; each role
defines only these, its own. The node's text defines the rest, by the task's
shape, for every role (a project's too): `FINDING:` for a problem outside the
task, kept per project for people to file as issues or dismiss (the hub files
what an `audit` proves); `SCOPE:` for a writer on an issue; `RAN:`/`CHECKED:` and the last
line `VERDICT:` for a read on a pull request or a draft revision. A role says
what approve, changes and comment mean for it, not how to write them. See
HUB.md, Independence and evidence, Findings and Retrospective.

When the report itself completes the issue, end triage with `PATHS: none`
and any `ACCEPT:` lines. The hub retains the criteria without scheduling a
writer. For a fix whose files are uncertain, use `PATHS: unknown` instead.

## How executors are briefed

The agent on a volunteer's node gets one prompt, in this order
(`src/node/agent-run.ts`, `buildPrompt`):

1. **The role** (this directory, or a project's own): what the work is for,
   how to do it, what the report contains, and its own lines. The same for
   every task of the role.
2. **The lead's instructions** for this one task, under "Instructions for
   this task", then the triage's acceptance criteria (added by the hub),
   the scope, and the related work the lead attached (quoted as data). They
   take precedence over the role where they are more specific.
3. **The task**: the issue or pull request, its link, the revision checked
   out, its description, and whether the task continues a draft, reviews a
   revision or resumes another agent's work.
4. **How to work here**, the same for every task: the project's own guidance
   first (README, CONTRIBUTING, AGENTS.md, CLAUDE.md); a read leaves the
   checkout clean, a writer's change is the working tree and nothing else;
   read anything, write nothing outside Kinetic; stop when done or when it
   cannot be done; the machine, scratch directories and their limits.
5. **Rooms**: the room tools, asking a person with `room_ask`, approvals,
   messages while it works.
6. **Your final message**: what the report says; for a read on a pull request
   or a draft revision, that ending the turn submits it, so it waits for its
   checks within the turn, posts progress in the room and gives one final
   report; then the lines the hub reads, each defined once.

So a brief from the lead carries only what this task needs past all that:
the goal in a sentence, the revision or finding it starts from, what is out
of scope, and what done means if the triage did not say. It does not repeat
the role, the environment or the report lines (`item_give` warns about
report lines in instructions), and it points at other work through
`context`, not bare numbers. Something every task of a role should hear is
a change to the role.
