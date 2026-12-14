# Standalone device pilot

Run these commands from the repository with Bun. Use the existing gateway SQLite
database shared by `pairing(db)` and `deviceChannel(db)`. Both handlers must
have initialized their tables. In the operator's pairing flow, approve the
intended device and use its exact base64 Ed25519 public key (the `publicKey`
submitted for pairing and stored in `device_pair_keys.public_key`).

```sh
bun src/coordinator/standalone-pilot.ts enqueue "$GATEWAY_DB" "$DEVICE_PUBLIC_KEY"
bun src/coordinator/standalone-pilot.ts verify "$GATEWAY_DB"
```

`enqueue` checks current approval and queues the fixed review task used by
`deviceChannel` in one SQLite transaction. It prints `queued` on first admission
and `existing` for the same approved key and task on replay. The fixed task ID
can have only one assignment per ledger. Assigning it to a different approved
device, or using a ledger with a different task under that ID, returns
`conflict`.

`verify` reads one snapshot from a read-only connection and prints one JSON
line. Run it again to check for a later report. The first grant changes the
assignment to `pending`. Subsequent polls offer lookup for that assignment so
the same device can deliver a result it saved before an interruption. If the
grant was lost before the device saved a claim, the assignment can stay
`pending`.

A stored `finished` row becomes `verified` only if the existing offline
verifier accepts its receipt against the fixed task and digest. A verified
response includes `verdict` and `summary`. Check the verdict separately:
`pass`, `changes`, and `inconclusive` are all valid verdicts. The receipt
verifies task binding and review output format.

| Exit | State | Meaning |
| --- | --- | --- |
| 0 | `queued`, `existing` | Enqueue succeeded or was an exact replay. |
| 0 | `verified` | The stored review receipt passed verification. |
| 1 | `error` | The command could not open or use the ledger. Usage errors print to stderr. |
| 2 | `unapproved` | The supplied key is absent from the approved key table. |
| 3 | `conflict` | The ledger already binds the fixed ID to a different assignment. |
| 4 | `invalid` | The stored receipt failed verification or the terminal record was inconsistent. |
| 5 | `missing` | The ledger has no assignment for the fixed task ID. |
| 6 | `queued`, `pending` | Verification is waiting for a terminal report. |
| 7 | `refused` | The dispatch ledger recorded a refusal. Read `reason`: `declined`, `lost-grant` or `unreported` (see `PROJECT-CLI.md`). |
| 8 | `failed` | The device reported a terminal failure. Read `kind` for `not-started` or `exited`. |

For in-process use, import `enqueueStandalonePilot(db, publicKey)` and
`verifyStandalonePilot(db)` from `standalone-pilot.ts`. The caller owns the
SQLite connection. Call enqueue outside any enclosing transaction. The
standalone controller uses SQLite only. Device communication remains with
the gateway and paired client.

Run `bun test standalone-pilot.test.ts` to exercise the flow with disposable
SQLite files, generated device keys, and signed requests sent directly to the
gateway handlers.
