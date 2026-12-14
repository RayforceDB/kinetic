# Manual transfer rehearsal (not node enrollment)

The fixture reviews the public `doctor.ts` change from d59ff2e to 19be9c58. Offline means the coordinator need not be reachable; a real provider may use the network and charge for a call. Tested with a mock CLI on Linux only. Do not send private sources, sign-in files, or a node database.

1. Transfer `offline-task.json` as data to the operator of a matching checkout. Compare its `checkTask` digest with the value provided separately by the coordinator before admission. Inspect the instruction and source. For this fixture the digest is `38ca1d1ffaaaf1f4c4917f2259e7335e6c995d1090328e9cbe2b1a7456653259`.
2. Only a consenting local operator with an existing configured Claude slot should run `bun role-process.ts "$NODE_DB" run claude < offline-task.json > receipt.json`. Keep the original database. After a disconnect use `lookup` instead of `run` on the same machine and database. Pending or missing is not permission to start elsewhere.
3. Inspect the output for private information before transferring only `receipt.json` back. The coordinator calls `verifyOffline(originalTask, independentlyStoredDigest, receiptText)` from `offline-result.ts`. Treat the returned summary as data. A valid envelope does not authenticate the writer, prove independent work, or authorize merge.

This path does not enroll a remote node, schedule work, authenticate a cross-machine result, or recover from database loss. A crashed generator can leave a slot occupied. macOS, WSL, installed provider behavior and sleep/reconnect on physical machines still require validation.
