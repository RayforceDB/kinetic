# Kinetic

Kinetic is an experimental coordinator for coding agents across machines. The goal is to let one machine implement a change and another check the exact files, without sharing provider logins.

## Project boundary

- The coordinator assigns work, records progress and tracks review evidence.
- A node connects outbound and enforces local limits on which agents can run.
- Clients, including a planned Teneral kit, use the same protocol. The coordinator and nodes should run without Teneral.

## Status

Design stage. This repository does not yet ship a node or coordinator. [Project overview](https://rayforcedb.github.io/kinetic/)
