# Kinetic

Kinetic is an experimental coordinator for coding agents across machines. The goal is to let one machine implement a change and another check the exact files, without sharing provider logins.

## Project boundary

- The coordinator assigns work, records progress and tracks review evidence.
- A node connects outbound and enforces local limits on which agents can run.
- Clients, including a planned Teneral kit, use the same protocol. The coordinator and nodes should run without Teneral.

## Run the standalone demo

With Bun (tested on 1.4.4), run from this directory. No dependency installation, model credentials or Teneral runtime required.

```sh
bun test
bun demo.ts
```

The demo starts a coordinator and two local processes. The author generates a TypeScript table of set-bit counts and a test. The reviewer checks the test bytes and recomputes all 256 entries using a different algorithm. The coordinator independently checks the files and matches the review digest to the stored output. A second SQLite connection reads the verdict after both nodes exit. Look for `state: verified` in the JSON output.

This is a fixed example, not a remote service. It uses loopback HTTP with temporary per-role grants and removes the temporary database on exit. No returned code is executed. Do not expose it to a network.

### Machine interface

`bun cli.ts demo-v1 0123456789abcdef0123456789abcdef` writes one JSON result with `version`, `request`, `job`, `nodes`, `state` and `digest`. Check the exit status, version and echoed request before using the result. The request is a correlation ID (32 lowercase hex digits), not a retry key. Each call starts a new disposable demo. There are no path, command or network destination options.

### Pause between author and review

Use the same working directory and job ID across invocations:

```sh
job=0123456789abcdef0123456789abcdef
bun local.ts start "$job"   # author only
bun local.ts status "$job"  # awaiting-review
bun local.ts resume "$job"  # reviewer only
bun local.ts status "$job"  # verified
```

This runs the same fixed exercise but retains results in `.kinetic/jobs.db`. `status` is read-only. Repeating a completed step returns `nodes: []`. Concurrent calls using the same ledger reserve each role before launching it. If a role is reserved but has no recorded result, the CLI returns `unconfirmed` and the role name. The worker may still be running. No timeout or retry automatically starts a replacement. Keep the database intact and do not mix CLI versions on the same ledger.

### Run independent jobs together

```sh
bun batch.ts 2 0123456789abcdef0123456789abcdef fedcba9876543210fedcba9876543210
```

The first argument limits concurrent jobs in this invocation (1–8). Supply 1–64 distinct job IDs. Each job runs the same fixed exercise through author and review, skipping completed steps in the local ledger. Output is a JSON array in input order. The command exits nonzero if any job is not verified. A job marked `unconfirmed` may still be running; other jobs can finish without waiting for it. This per-invocation limit also respects the shared ledger limit below.

### Share a local capacity limit

`bun capacity.ts 2` sets a shared limit of two outstanding roles for `local.ts` and `batch.ts` processes using the same `.kinetic/jobs.db`. Run `bun capacity.ts` to see `limit` and `used`. The default is 8. Set 0 to pause new admissions without cancelling work; the maximum is 64.

A result frees its slot when recorded. A claim without a result still uses a slot after a crash. `busy` means this role was not admitted; retry when capacity returns. `unconfirmed` means this role already has a claim. This counts outstanding assignments, not OS processes. Separate directories and disposable demos do not share the limit.

### Replace a stopped local attempt

Only after independently confirming the previous worker stopped, read its `attempt` from `bun local.ts status "$job"` and run `bun local.ts replace-stopped "$job" "$attempt"`. This is an operator assertion, not automatic process detection. A timeout is not evidence of termination. An older claim with no attempt ID cannot be replaced this way.

The new attempt inherits the outstanding slot. A paused or over-limit ledger refuses replacement. Once the new attempt is committed, the old ID can neither submit results nor launch another replacement. After an interrupted command check status again; never assume a new attempt stopped just because a reply was lost.

Review attempts pin the exact stored author bytes. Status and replacement reject broken attempt chains or changed review input. This assumes trusted local storage, not tamper-proof history. Use a fresh working directory when upgrading from a build that recorded attempt IDs without the corresponding history heads. Keep the original version and database together for those jobs.

The local ledger records the producing attempt when it saves the author result and pins that identity again when reserving review. Equal file contents from another attempt cannot stand in for the reviewed job. Older ledgers without these bindings cannot establish this link; use a fresh directory rather than inferring it from stored bytes.

### Vary the coding task

`bun local.ts start "$job" 0f` generates a TypeScript table counting only set bits in the low nibble. The optional mask is exactly two lowercase hex digits; omitting it means `ff` (all bits). `resume` and `status` use the stored input. Repeat `start` with the same mask or use a new job ID. A different mask is rejected before dispatch. The demo and plain batch commands still use `ff`.

New author claims store a separate copy of the mask at admission. A missing or changed input row blocks dispatch, replacement and recording. Earlier fixed jobs still use `ff`. Variable masks recorded before admission pins existed cannot be verified by this version; keep the original ledger and build together for those jobs.

For mixed batches, append `:mask` to individual IDs, for example:

```sh
bun batch.ts 2 0123456789abcdef0123456789abcdef:01 fedcba9876543210fedcba9876543210:80 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

The last job uses `ff`. IDs must be unique even across different masks. Before launching any worker, Kinetic binds all inputs in one transaction. If a later ID conflicts with its existing mask, the entire batch is rejected without reserving the earlier IDs. Repeat the same inputs after a restart, even for jobs that had not reached a free slot.

`bun local.ts status "$job" 01` also checks the requested mask before returning an admitted job's status, even before review. A mask conflict during this check or batch preflight exits 2 with JSON `state: input-conflict`, the conflicting `job`, `requested` mask and an empty `nodes` array. No worker was launched by that invocation. A missing reply does not provide this guarantee.

### Reuse two local nodes

```sh
bun session.ts 0123456789abcdef0123456789abcdef:01 fedcba9876543210fedcba9876543210:80
```

This bounded session processes jobs sequentially. One outbound author process and one outbound reviewer process poll a single loopback coordinator. Each assignment has its own ledger claim. In a fresh directory, both result rows show the same pair of process IDs. Once the nodes exit, use `local.ts status` or rerun the session to read verified results without spawning workers. This is a scripted exercise, not a network service or model integration.

### Optional model exercise

`bun model.ts prompt "$job"` prints a bounded test-design task for the public mask parser. Give that JSON to your chosen model and pipe its JSON response to `bun model.ts check "$job"`. The checker accepts data only, checks the task ID and input hash, and verifies each proposed expectation independently. It never evaluates model output or logs in to a provider. The input hash correlates results; it does not prove which model produced them.

After validating every expectation, `check` runs cases against the bundled parser. Exit 4 indicates an incorrect expectation; exit 3 indicates the parser disagreed with a validated case.

For durable model tasks, use a fresh 32-character lowercase hex job ID:

```sh
bun model-job.ts reserve "$job"
# Only created:true returns a task. Forward it once to your chosen model.
bun model-job.ts submit "$job" < response.json
bun model-job.ts status "$job"
```

The `parser_jobs` table in `.kinetic/jobs.db` stores the prompt before returning it, separately from scripted table jobs. If the reservation reply is lost, `unconfirmed` does not authorize another launch. If submission is interrupted, inspect status or resend the exact response bytes. Status rechecks the saved report offline against the current assignment and parser. Keep the trusted local database and matching checkout; this is not provider authentication or disk-loss recovery.

### Check a coding assignment before review

From the repository root, use full SHA-1 commit IDs. Save the returned binding before assigning work and the proposal digest before requesting review.

```sh
bun snapshot.ts pin "$base" capacity.ts
bun snapshot.ts inspect "$base" "$binding" "$head" capacity.ts
bun snapshot.ts recheck "$base" "$binding" "$head" "$digest" capacity.ts
```

List one or two sorted root TypeScript filenames. Only a direct child of the pinned commit is eligible. Changed paths must be permitted regular files (mode 100644, up to 32 KiB each). The check reads committed objects only, not working files. It does not execute, approve or merge the submission.

If a worker starts from a snapshot commit, use `bun snapshot.ts normalize "$base" "$binding" "$submitted" capacity.ts` explicitly. The snapshot must be a single direct child of the base with the identical tree. This writes a new commit object using the submitted tree, without moving refs or modifying working files. Save its returned head and digest for review and recheck. Keep the original submission and snapshot reachable for provenance; normalization is not approval.

### Durable local review records

From the Git root, choose a fresh 32-digit lowercase hex ID. Record the assigned author and scope, submit the direct child commit, then give that exact commit to a separate reviewer. Use the digest returned by submit.

```sh
bun coding.ts assign "$job" author "$base" capacity.test.ts
bun coding.ts submit "$job" "$head"
bun coding.ts review "$job" reviewer "$head" "$digest" PASS "$report"
bun coding.ts status "$job"
```

Status reads `.kinetic/jobs.db` and rechecks Git objects without moving refs. Keep the base and review commit reachable. A lost reply can be recovered by repeating the same arguments; conflicting retries fail. `FAIL` is also terminal. Use a new ID for a revision. The trusted local operator supplies the report and participant names. Different labels are required but are not proof of identity or independent reasoning. Neither verdict runs code or merges anything.

### Continue a stopped author's draft

Before submission, the operator can transfer the job once after independently confirming the author stopped. A timeout is not confirmation. Keep the draft reachable in Git. It must be a direct child of the original base; the successor commits directly on top of it. Both changes must stay within the original paths.

```sh
bun coding.ts handoff-stopped "$job" author successor "$draft"
bun coding.ts submit "$job" "$head" successor
bun coding.ts status "$job"
```

Review the complete change from the original base through both commits. Use the normal `review` command with the final proposal digest and a reviewer distinct from both authors. The handoff records the operator's decision; it does not stop or launch a worker.

### Outbound TLS experiment

`bun test tls-node.test.ts` uses OpenSSL to create temporary identities and runs
separate author and reviewer processes on loopback. Each accepts one fixed job
from a mutually authenticated connection. The test coordinator checks the peer
certificate against the assigned role before sending any job data. On restart,
the author can return its stored packet after a lost response. The coordinator
still validates the files and the review digest. This is a separate experiment,
not the transport used by `session.ts`. It trusts local storage and bootstrap;
separate directories on one host do not isolate users. No provider is called.

In this fixture the controller reserves a durable attempt before dispatch. A
fresh controller can look up an existing packet by that attempt without starting
work. A missing packet leaves execution unconfirmed. Only after the predecessor
has exited does the test explicitly replace it. A late reply from the old attempt
is then rejected even if the computed files are identical.

The controller stores the selected node's certificate fingerprint in the same
transaction as the attempt. Another trusted node with the same role cannot
retrieve that assignment. Explicit stopped replacement can select a new node.
A reviewer, including a replacement, must present a different certificate from
the node that produced the accepted files. This distinguishes certificates,
not people or machines: the test runs both processes on one host.
The pin includes the SHA-256 digest of the certificate's public key (SPKI).
Renewing a certificate with the same key does not qualify its holder to review
its own work. Recovery requires the original certificate and key pin; older
experimental records with only a fingerprint cannot be recovered this way.

`coordinate` in `tls-coordinator.ts` opens a one-shot loopback listener and
returns `{port, done}`. The caller supplies the ledger, job, role, ephemeral
server credentials and either a run selection or a lookup. It does not launch a
worker. The coordinator checks the certificate on the accepted TLS socket before
sending the offer and records only that socket's reply for the offered attempt.

In the outbound worker's local directory, `bun /path/to/node-limit.ts` displays
slots and active computations in `results.db`. Supply a limit from 0 to 64 to
set it (default 1). Workers sharing that database reserve before computation.
Zero pauses new work but allows completed results to be retrieved. A worker
killed before committing its result leaves its slot occupied. A capacity
refusal is saved before delivery and remains available by lookup even after the
limit rises. It does not replace the attempt. Never infer a refusal
from a disconnect.

After independently confirming that a worker has terminated, inspect the active
attempt IDs with `bun /path/to/node-limit.ts` in its pool directory. Use
`bun /path/to/node-limit.ts release-stopped "$attempt"` there to free its slot
and permanently reject that attempt in this pool. A timeout is not confirmation.
This local action neither cancels a process nor replaces the coordinator claim.

The controller stores a capacity refusal on the authenticated connection. After
restart, `outstanding` distinguishes `refused` from `unconfirmed` for a pending
TLS attempt. Only the matching refusal allows `coordinate` with mode
`replace-refused`, the old attempt ID and the selected certificate. It reuses
the outstanding slot once. A repeated request does not dispatch another worker.

`discover(host, certificate, role)` uses a separate outbound TLS connection to
read the initialized pool's slot limit, active count and free slots. Initialize
it locally with `node-limit.ts` first. Discovery uses no controller ledger and
reserves nothing. The snapshot can become stale; the worker checks capacity
again when it receives work.

By default the listener uses `127.0.0.1` and an ephemeral port. For an isolated
private network, supply `bind: {address: '10.77.1.1', port: 8011}` on the
controller credentials and `address: '10.77.1.1', port: 8011` in the worker's
trusted local bootstrap. Only loopback (127.0.0.1) or literal RFC 1918 IPv4
addresses are accepted. Port zero is listener-only. The TLS service name remains
`localhost` for this experiment; keep the dedicated certificate trust settings.
Do not expose this prototype to an untrusted network.

`report-provider.ts` is a local adapter for the fixed parser exercise. Its
caller supplies a trusted asynchronous callback. Requests contain only `op`
(`run` or `lookup`), `id` and `input`. The adapter reconstructs the prompt
locally, verifies the returned JSON (up to 4096 bytes) and stores it for replay.
A deadline signals cancellation, not proof of termination. A failed or uncertain
call keeps its slot and does not authorize another call. Tests use a simulated
callback. The ordinary TLS worker has no provider callback.
After independently confirming termination, the local operator can use
`node-limit.ts release-stopped parser:<id>` in the pool directory to free the
slot. The original job remains unconfirmed and cannot launch again.

`tls-report.ts` is an opt-in alternative. `requestReport` selects a worker
certificate and sends only the operation, job ID and input hash. `reportNode`
requires a locally selected controller certificate, job ID, dedicated local
pool database and callback. Keep the same worker database and identities for
recovery. After a lost reply use `lookup` with the original worker, not a new
execution on another worker. Both ends validate the report. The callback in
the loopback tests is simulated; this is not remote provider enrollment.

Use `collectReport(db, host, certificate, id, 'run')` from `report-controller.ts`
for durable coordination. The first call reserves the job before listening;
even a failed connection consumes the run grant. Reopen the same controller
ledger and use `'lookup'` to collect an existing result without launching work.
`reportStatus(db, id, workerCertificate, controllerCertificate)` rechecks the
stored report offline against the original assignment and both identities.
Missing worker evidence leaves the job unconfirmed, not eligible for rerun.

For slower providers pass `'defer'` instead of a callback to `reportNode`.
The worker commits the pending assignment and closes the connection without a
result. The controller remains unconfirmed. `pending(db,id)` reconstructs the
local task, not permission to start a model. The local scheduler must issue
its own one-time launch grant for this ID. After checking the completion,
call `finishPending(db,id,text)` locally. Reconnect using `lookup` to deliver
the stored report. A disconnect alone never authorizes another launch.
