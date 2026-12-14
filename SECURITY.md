# Security policy

Report vulnerabilities privately through GitHub: open the repository's
**Security** tab and choose **Report a vulnerability**. Please do not open a
public issue for a security problem.

Include the affected version (`kinetic --version`, or the commit for a
coordinator), how to reproduce it, and the impact you expect. We aim to
acknowledge reports within three working days.

## Supported versions

Only the latest release receives fixes.

## What Kinetic protects

- **Contributors.** A node runs tasks only through the contributor's own agent
  CLI, with every tool, MCP server, setting, hook and plugin turned off. It
  works in an empty temporary directory and receives the prompt on stdin. A
  coordinator cannot make a node run commands, read local files or open any
  page other than GitHub's device sign-in page. The node's key stays in the
  system keychain.
- **Coordinators.** Node requests are signed with Ed25519, are bound to a
  60-second window and cannot be replayed. Pairing and the node channel are
  rate limited and size limited.
- **Projects.** Tasks carry public pull request diffs only. Model output is
  treated as untrusted data.

A contributor's agent usage counts against their own provider plan or API
key. The local limits (`kinetic pause`, task limits, project choice) are
theirs to set.
