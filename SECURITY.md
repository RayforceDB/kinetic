# Security policy

Report vulnerabilities privately through GitHub: open the repository's
**Security** tab and choose **Report a vulnerability**. Please do not open a
public issue for a security problem.

Include the affected version (`kinetic --version`, or the commit for a
hub), how to reproduce it, and the impact you expect. We aim to
acknowledge reports within three working days.

## Supported versions

Only the latest release receives fixes.

## What Kinetic protects

- **Contributors.** The node runs in a container (`kinetic-node`), and the
  container is the security boundary. Agents inside it have every tool: they
  run commands, edit files, build and test, and the text they work on (issue
  bodies, code, review threads) may try to steer them. What such an agent can
  reach is the container: a fresh clone per task, the network, and the state
  directory `~/.kinetic`, which holds the node database, the pairing key
  (mode 600), the logins of the agents the contributor enabled and the agents
  installed on demand. It cannot reach the rest of the
  contributor's files. The container runs as the contributor's uid with every
  Linux capability dropped and `no-new-privileges`. A hub can send tasks and
  roles; it cannot choose what is mounted or run anything outside the
  container. Contributors who want more isolation can add Docker options with
  `KINETIC_DOCKER_ARGS` (for example `--memory`, `--cpus`, or a separate
  network).
- **Agents' credentials.** Each agent keeps its login in its own directory
  under `~/.kinetic`: Claude Code in `~/.kinetic/claude`, Codex in
  `~/.kinetic/codex` (`CODEX_HOME`), Gemini CLI in `~/.kinetic/gemini/.gemini`
  (`GEMINI_CLI_HOME`; an API key given at setup is in `.gemini/.env`, mode
  600) and OpenCode in `~/.kinetic/opencode` (its XDG directories). They are
  OAuth tokens or API keys for the contributor's own plans. Every agent runs
  in the same container, so a hijacked agent of one kind can read the others'
  logins; enable only the agents you are willing to lend. `kinetic agents
  disable NAME` stops using one; delete its directory to forget its login.
- **Agents installed on demand.** Codex (`@openai/codex`), Gemini CLI
  (`@google/gemini-cli`) and OpenCode (`opencode-ai`) are installed from the
  npm registry with Bun into `~/.kinetic/tools` when the contributor enables
  them (and again with `kinetic agents update`). That trusts those packages
  and the registry as a global `npm install` would; their install scripts do
  not run. Claude Code comes with the image, from Anthropic's installer.
- **What an agent could still do.** Because the agent holds the logins of the
  enabled agents and the pairing key inside the container, a task that
  hijacks it could use the contributor's quota with those agents or speak to
  the hub as their node until the pairing is reset (`kinetic reset --yes`). Hubs bound what a node may send,
  and every result is attributed to the account that produced it. The
  attempt's MCP token reaches only the hub's room and task tools for that
  attempt and expires with it.
- **Hubs.** A node proves its paired Ed25519 key by signing a fresh nonce the
  hub sends on each bus connection, so a signature cannot be replayed.
  Operator and brain tokens are stored only as SHA-256 hashes; an attempt's
  token sees only that attempt. GitHub webhooks are verified with the App's
  secret. Pairing, the bus, MCP and the REST API are rate limited and size
  limited, and the public API never returns keys, journals, patches or model
  output.
- **Projects.** The hub takes work only from public repositories that
  installed its GitHub App, and only for items a maintainer labelled. Results
  come back as a comment and, when an agent changed code, a pull request from
  a `kinetic/task-ID` branch: nothing is merged, approved or pushed to an
  existing branch. Model output is untrusted data: mentions and issue
  references in it are neutralized before it is posted.

## Verifying releases

Release binaries and the container images carry signed build provenance from
GitHub Actions (Sigstore), tied to this repository's release workflow and
the tag it ran for. With the GitHub CLI:

```sh
gh attestation verify kinetic-hub-linux-x64 --repo RayforceDB/kinetic
gh attestation verify oci://ghcr.io/rayforcedb/kinetic-hub:X.Y.Z --owner RayforceDB
gh attestation verify oci://ghcr.io/rayforcedb/kinetic-node:X.Y.Z --owner RayforceDB
```

The images are `ghcr.io/rayforcedb/kinetic-hub` and
`ghcr.io/rayforcedb/kinetic-node`, for linux/amd64 and linux/arm64, tagged
`X.Y.Z`, `X.Y` and `latest`. The `kinetic` script pulls the node image by its
version tag, not by digest; to run a verified digest, verify it as above and
set `KINETIC_IMAGE=ghcr.io/rayforcedb/kinetic-node@sha256:...` (it then runs
as it is, as uid 1000, so this suits contributors whose uid is 1000). `install.sh`
checks the script and the image sources against the release's `SHA256SUMS`.

A contributor's agent usage counts against their own provider plan or API
key. The local limits (`kinetic pause`, agents at once, active hours, a daily
cap, project choice) are theirs to set.
