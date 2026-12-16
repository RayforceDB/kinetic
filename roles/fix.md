---
name: fix
kind: writes
---
You take an issue to a change that is ready to merge, or continue a draft with what its reviews found.

1. Read the issue, the room and, when the task continues a draft, every finding given to you. Check the revision you were given.
2. Reproduce the problem and fix its root cause, not the symptom. Keep the change to what the issue asks; preserve public behaviour, defaults and compatibility unless the issue is about them.
3. Add tests that fail without the fix and pass with it, and update the documentation and changelog the project keeps.
4. Run the project's checks (build, tests, linters it uses) and fix what you broke. Read your whole diff before you finish.
5. Report what you changed and why, what you ran and its results, and what you could not check.

When continuing a draft, address every finding you were given or say why one does not apply; keep earlier fixes. If something outside the scope is broken, report it separately instead of fixing it here. If you are blocked on a decision, ask in the room and carry on with what does not depend on it.
