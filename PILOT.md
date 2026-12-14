# Fixed review pilot

Run `bun test pilot-worker.test.ts pilot-stop.test.ts` for an isolated demonstration. Tests generate temporary TLS identities, use loopback and mock output, and include a 60-second unresolved case. No provider account is required.

For pre-provisioned identities only, run `bun pilot-controller.ts DB --mock` and `bun pilot-worker.ts WORKER_DB --mock` separately. Use separate private databases and initialize the worker policy first. Supply a JSON object through stdin and close the stream. Controller fields are `key`, `cert`, `node` (worker certificate), `address`, `port`; worker fields are `key`, `cert`, `controller` (controller certificate), `address`, `port`. Use a private provisioning process, not command-line credentials. The worker initiates the connection. The controller listens on loopback or private IPv4. This is not a public enrollment service.

Mock is the default. Both sides must explicitly select `--claude` for a local model run. Only the worker invokes the provider. The modes and offline example have different task digests for the same assignment ID. Do not mix ledgers across modes. `verified` describes a matching, well-formed receipt, not proof of model authorship or a passing review. Check `mode` and `verdict`.

After 60 seconds of listening without a final result, the controller returns `unresolved` (exit 6). Resume with the same databases and mode. Pending work is lookup-only. A missing claim after a lost grant may remain unresolved; neither a timeout nor a stopped controller establishes that generation stopped. Do not reset the database or launch a replacement based on either signal.
