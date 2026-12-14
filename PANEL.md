# Operations panel


Upgrade the controller before workers. It accepts both the old boolean poll
(slot counts unknown) and the new Claude slot report. Old controllers reject
new reports. The panel reads the controller ledger, not a worker database.
After the controller initializes it, run in the same private environment:

```sh
bun src/coordinator/panel-server.ts /path/to/controller.db 8080 < /path/to/panel-verifier
```

Use a password manager to generate a random 64-character lowercase hex password
(32 random bytes). Keep it in the manager. Provision only its lowercase SHA-256
hex digest of the ASCII password without a newline as the verifier on stdin.
Do not use a human-selected password. To revoke access replace the verifier
and restart the server. Missing configuration prevents startup.

The operator login is `kinetic` using HTTP Basic on all routes, including assets
and the status API. Bind only to trusted loopback. Require HTTPS at a reverse
proxy for browser access; preserve Authorization without logging it. Disable
shared caches. Close the private browser session after use.
Forward to `127.0.0.1:8080` with that upstream Host, not the public hostname.
Keep the node mTLS listener separate. Do not expose the database or use a
static file server on the project directory.

The browser refreshes every five seconds. Counts are reports, not reservations:
a node silent for over 30 seconds stops contributing available slots. A grant
is not proof of execution. A job may remain granted after a lost reply. The
panel cannot retry or cancel it. Job and node labels are abbreviated hashes,
not dispatch identifiers. No source, instructions or generated output are sent.

### Task workspace

`describeTask` links a display summary to dispatches. `addHistory` adds explicitly
labelled supervised runs, not controller receipts. Titles, descriptions, outcomes,
agent labels and reasons are visible to the operator. Write safe summaries only;
never paste raw transcripts or private inputs. No example history is bundled.
A completed run does not close its task. A grant without start evidence stays
awaiting confirmation. The timeline spans runs with known start and end times;
missing times are not estimated. Only explicit predecessor links count as restarts.

The server uses the checked-in `panel/` assets. To rebuild with Bun 1.4.4:

```sh
(cd web && bun install --frozen-lockfile --ignore-scripts && bun run typecheck && bun run build)
git diff --exit-code -- panel/
```

Manrope is bundled locally under the license in `web/Manrope-LICENSE`.
