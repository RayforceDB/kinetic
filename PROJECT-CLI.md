# Public project packet CLI

`project-cli.ts` is an operator CLI for public RayforceDB pull request tasks. It
calls existing functions only: `publicPacket` (`project-source.ts`),
`enqueuePublic` and `verifyProject` (`standalone-pilot.ts`). It does not
launch providers, start a node or contact a device. Each command makes at most
one attempt. Nothing retries, times out into a re-grant, or re-queues.

Every command takes the same selection:

```sh
SEL="--repo=RayforceDB/NAME --pr=N --base=BASE_SHA --head=HEAD_SHA --role=review --round=1"
```

`--role` is `review`, `code` or `test`. `--base` and `--head` are full 40-hex
commit SHAs. They must match the open, non-draft, public PR exactly. `--round`
is part of the task ID. To dispatch the same PR again deliberately, use a new
round.

## 1. Inspect

```sh
bun src/coordinator/project-cli.ts inspect $SEL
```

This makes anonymous GitHub reads only. It confirms the PR, fetches the patch
and confirms the PR again. It prints `id`, `digest`, `patchHash`, the file
count and the byte count. It does not open a ledger and does not dispatch. Review
the PR at that head. Record the `digest` you approve.

## 2. Enqueue to one approved device

```sh
bun src/coordinator/project-cli.ts devices --db="$GATEWAY_DB"  # choose the intended nodePin before enqueue
bun src/coordinator/project-cli.ts enqueue --db="$GATEWAY_DB" --pin="$DEVICE_PIN" --digest="$DIGEST" $SEL
```

- `--pin` is the 64-hex device pin, `sha256` of the approved key bytes. This is
  the `nodePin` reported by `standalone-pilot.ts` and this CLI. Public keys are
  never accepted on the command line. Any key-like value or `--key` flag is a
  usage error, and the value is not echoed. The CLI matches the pin against
  `device_pair_keys`. It uses the key only if exactly one approved key matches.
  Otherwise it returns `unapproved` or `ambiguous` and does not fetch.
- `--digest` is required. `enqueuePublic` fetches the selection again and
  refuses (`changed`) if the digest differs from your value. It then rechecks
  approval and queues the packet in one immediate SQLite transaction.
- `queued` means first admission. `existing` means an exact replay. `conflict`
  means this task ID is already bound to another device or packet.
- The ledger must already exist. Enqueue opens it with `create: false`.

## 3. Verify without launching

```sh
bun src/coordinator/project-cli.ts verify --db="$GATEWAY_DB" --pin="$DEVICE_PIN" --digest="$DIGEST" $SEL
```

Verify fetches the selection again. It returns `changed` if the fresh digest no
longer equals `--digest` and includes `fresh`. It opens the ledger read-only
and calls `verifyProject` with the fresh task, your digest and your pin. An
assignment on another pin is `conflict`. A `review` receipt that passes is
`verified` with `verdict` and `summary`. A `code` or `test` receipt is
`proposal` with `output`. This is unreviewed text bound to the task. Review it
yourself.

Verify needs the PR still open at the same head. If the PR has been merged,
closed or pushed to, the fresh read fails and verify returns `error`. That
receipt cannot be re-verified against a fresh selection.

## Unresolved grants

`pending` (exit 6) means the gateway issued the run grant, but the ledger has
no terminal report. The same device's later polls receive a `lookup` so it can
deliver a result saved before an interruption. If the grant was lost before the
device saved its claim, that lookup ends the task as `refused` with reason
`lost-grant` (see below). The row stays `pending` while the device does not
poll again, or if it runs older software. The CLI never re-grants or re-queues it. Once you decide the grant is abandoned, inspect and
enqueue a new `--round`. This creates a new task ID. The old row remains as
recorded.

## Refusals and device opt-in (O)

`refused` (exit 7) is final for that task ID. Nothing ran and nothing is
retried. The JSON line carries `reason`, as reported by the device:

| `reason` | Meaning | What to do |
| --- | --- | --- |
| `lost-grant` | The run grant never reached the device's admission step, for example because the poll reply was lost or the device restarted first. On its next poll the device got a `lookup`, found no local claim, and durably fenced the task ID so a late copy of the grant cannot start. This is not an opt-in or capacity decision, and nobody's settings caused it. | Enqueue a new `--round` if you still want the work. |
| `declined` | The device received the run grant and declined it at admission: the role was off, the agent was paused, or no slot was free. | If the role should run there, ask the device operator to enable it (below), then enqueue a new `--round`. |
| `unreported` | The device gave no reason (older device software, or a ledger last opened before reasons were stored). Either case above is possible, and the ledger cannot tell them apart. | Check the device if you expect the role to be on, then enqueue a new `--round`. |

The fence is deliberate. Once a device has answered a lookup with a refusal,
neither it nor the gateway will run that task ID, even if the original grant
arrives late. A fresh round is the only way to dispatch again.

Public project roles are off on every device until that device's operator
enables them. On the device dashboard, select the **Review**, **Code** or
**Test** row and press **O**. The device rechecks opt-in at admission, so a
role that was off, or turned off before admission, is `declined`.

`bun src/coordinator/project-cli.ts help` prints the guidance above.

## States and exit codes

| Exit | State | Meaning |
| --- | --- | --- |
| 0 | `inspected`, `queued`, `existing`, `verified` | Inspect or enqueue succeeded, or a review receipt verified. |
| 1 | `error` | Usage error (stderr only), or a ledger or GitHub read failed. Nothing was retried. |
| 2 | `unapproved`, `ambiguous` | No approved key, or more than one, has this pin. |
| 3 | `conflict` | The task ID is bound to another device or packet. |
| 4 | `invalid` | The stored receipt or terminal record failed verification. |
| 5 | `missing` | No assignment for this task ID. |
| 6 | `queued`, `pending` (verify) | Waiting for a terminal report. |
| 7 | `refused` | The device refused. Read `reason`: `lost-grant`, `declined` or `unreported`. |
| 8 | `failed` | The device reported a terminal failure. Read `kind`. |
| 9 | `changed` | The fresh selection does not match the supplied digest. |
| 10 | `proposal` | A `code` or `test` output is bound to the task. Review it. |

Stdout is one JSON line. Hints go to stderr.

## Tests

```sh
bun test project-cli.test.ts
```

The tests replace `globalThis.fetch` with a GitHub fixture and use disposable
SQLite ledgers. Simulated device steps call `node-dispatch` directly. No
network, provider or device is used.

## Large public reviews

Use `bun src/coordinator/parts-cli.ts inspect SELECTION` with the same six selection flags as
`project-cli.ts`, including `--role=review`. This is a read-only plan. It binds
both commit IDs, the review round and the exact ordered patch to a manifest.
Only supported public text patches over 65,536 bytes and up to 2 MiB qualify.
Each of 2–64 parts contains whole files only, at most 64,000 bytes per part.
Oversized files, quoted paths, unsupported diffs and incomplete file inventories
are rejected, not truncated. Public GitHub API limits apply on every operation.

Use a controller and node with multipart support and enable Reviews locally.
Older clients skip these jobs. Use `project-cli.ts devices` for the approved pin.
After checking the plan, substitute the same selection in both commands:

```text
bun src/coordinator/parts-cli.ts admit SELECTION --db=PATH --pin=PIN --manifest=HASH
bun src/coordinator/parts-cli.ts collect SELECTION --db=PATH --pin=PIN --manifest=HASH
```

Admission queues the complete set atomically. An exact replay returns `existing`;
a partial or conflicting set must be reconciled, not restarted under a new round.
Collection is read-only and requires fresh public refs and the inspected manifest.
Inspect and successful admission exit 0. Errors exit 1; conflicts, incomplete
coverage or non-passing findings exit 2. A complete all-pass set exits **10**
(`integration-required`): have an independent reviewer check cross-file effects
on the exact combined revision and run its integration tests. No part or set of
parts constitutes PR approval. Neither command posts to GitHub or merges.
