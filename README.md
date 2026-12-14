# Kinetic

Kinetic is an experimental coordinator for coding agents across machines. The goal is to let one machine implement a change and another check the exact files, without sharing provider logins.

## Project boundary

- The coordinator assigns work, records progress and tracks review evidence.
- A node connects outbound and enforces local limits on which agents can run.
- Clients, including a planned Teneral kit, use the same protocol. The coordinator and nodes should run without Teneral.

## Documentation

- [COORDINATOR.md](COORDINATOR.md): run a coordinator
- [CHANGELOG.md](CHANGELOG.md) and [SECURITY.md](SECURITY.md)
- [STANDALONE-PILOT.md](STANDALONE-PILOT.md): queue and verify the fixed review task on a paired device
- [PROJECT-CLI.md](PROJECT-CLI.md): dispatch public pull request work to paired devices
- [PANEL.md](PANEL.md): read-only operations panel
- [packaging/README.md](packaging/README.md): build and install the `kinetic` node binary
