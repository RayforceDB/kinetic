# Running a coordinator

The coordinator pairs nodes and hands them work over the signed `/node/v1`
channel. One process serves pairing, the node channel and a health check from
a single SQLite database.

## Operator password

Generate a random 64-character hex password and keep it in a password manager.
The server only receives its SHA-256 verifier:

```sh
openssl rand -hex 32                      # the password; store it
printf %s "$PASSWORD" | sha256sum | cut -d' ' -f1 > verifier
```

The operator signs in to `/pair` as `kinetic` with that password (HTTP Basic).
Do not use a human-chosen password; the verifier is not a password hash.

## Start

Behind a reverse proxy that terminates TLS (recommended):

```sh
bun src/coordinator/server.ts --db=/var/lib/kinetic/coordinator.db \
  --origin=https://kinetic.example.org --listen=127.0.0.1:8080 --trust-proxy < verifier
```

`--origin` is the public HTTPS origin nodes and browsers use. The server builds
request URLs from it, never from the `Host` header. Pass `--trust-proxy` only
when the proxy is the sole route to the listener. The server then rate limits
by the last `X-Forwarded-For` entry, the address the proxy appends.

Caddy example:

```
kinetic.example.org {
	reverse_proxy 127.0.0.1:8080
}
```

To terminate TLS in Bun instead, add `--tls-cert=FILE --tls-key=FILE` and
listen on a public address. Drop `--trust-proxy` in that case.

Nodes use `https://kinetic.rayforcedb.com` unless built otherwise
(`src/node/setup-node.ts`).

## Routes

| Route | Who | Purpose |
| --- | --- | --- |
| `GET/POST /pair` | operator | Enter a device's code, review its name and key fingerprint, approve |
| `POST /pair/request`, `/pair/status` | nodes | Request a pairing code and poll for approval |
| `POST /node/v1` | paired nodes | Signed polls, heartbeats and results |
| `GET /healthz` | monitoring | Liveness |

Errors on `/node/v1`: `401 unknown-device` (not approved or revoked),
`403 clock` (node clock more than 60 s off; the reply carries the coordinator's
time), `403 denied`, `413` (body over 424 KiB), `429` with `Retry-After`, and
`503 unavailable` (storage error; retry).

## Limits and logs

- Request bodies: 512 KiB.
- Requests per client address per minute: 5 code requests, 60 status checks,
  60 operator requests, 240 node requests, 60 for anything else.
- Pairing: one live request per device key, at most 1000 pending overall.
- One JSON line per request on stdout: time, client address, method, path,
  status, duration. Bodies, keys, codes and credentials are never logged.
  Internal errors add a line with `level: error`.

## Queueing work

Use the operator CLIs against the same database:
[PROJECT-CLI.md](PROJECT-CLI.md) for public pull request work,
[STANDALONE-PILOT.md](STANDALONE-PILOT.md) for the fixed review task, and
[PANEL.md](PANEL.md) for the read-only panel.
