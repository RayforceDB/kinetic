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
  (mode 600) and the Claude login. It cannot reach the rest of the
  contributor's files. The container runs as the contributor's uid with every
  Linux capability dropped and `no-new-privileges`. A hub can send tasks and
  roles; it cannot choose what is mounted or run anything outside the
  container. Contributors who want more isolation can add Docker options with
  `KINETIC_DOCKER_ARGS` (for example `--memory`, `--cpus`, or a separate
  network).
- **What an agent could still do.** Because the agent holds the Claude login
  and the pairing key inside the container, a task that hijacks it could use
  the contributor's Claude quota or speak to the hub as their node until the
  pairing is reset (`kinetic reset --yes`). Hubs bound what a node may send,
  and every result is attributed to the account that produced it. The
  attempt's MCP token reaches only the hub's room and task tools for that
  attempt and expires with it.
- **Hubs.** Node requests are signed with Ed25519, are bound to a
  60-second window and cannot be replayed. Pairing and the node channel are
  rate limited and size limited.
- **Projects.** Tasks carry public pull request diffs only. Model output is
  treated as untrusted data.

A contributor's agent usage counts against their own provider plan or API
key. The local limits (`kinetic pause`, task limits, project choice) are
theirs to set.
