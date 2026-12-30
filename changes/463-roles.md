- **No two roles for the same work (#463).** `docs` and `benchmark` left the
  role catalog: `fix` writes documentation, `verify` measures. The hub removes
  them at its start unless a live task, a project role or a rule still uses
  them (`kinetic-hub check` lists what stays); giving one names the role that
  does its work. `review` now also names special cases for known data, assumptions about the
  machine, names of third parties and silent limits.
