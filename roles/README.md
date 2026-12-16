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
| [fix](fix.md) | writes | take an issue to a ready draft, or continue a draft with findings |
| [docs](docs.md) | writes | write or correct documentation and examples |
| [review](review.md) | reads | review a draft revision or pull request completely |
| [verify](verify.md) | reads | check one specific claim with an executable probe |
| [benchmark](benchmark.md) | reads | measure performance, baseline against candidate |
| [retro](retro.md) | reads | look back at a draft that ended and recommend changes; the hub opens it when `KINETIC_HUB_RETRO=on` |

Lines the hub reads in a final message: `fix`, `docs`, `review`, `triage`,
`verify` and `benchmark` report a problem they see outside their task as
`FINDING: <low|medium|high> <path[:line]> — <title>`, its evidence on the
lines right after it; the hub keeps them per project for people to file as
issues or dismiss, and never turns one into work by itself. `retro` gives
`RECOMMEND: <role:NAME|lead|instructions|docs> — <change>` lines, collected
across items and ranked by how many said them. See HUB.md, Findings and
Retrospective.
