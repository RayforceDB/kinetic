- **How to resume an interrupted draft review (#413).** HUB.md now describes
  how a draft review continues after every node is lost or the hub restarts.
  While no node is online, the review waits and the draft stays not ready.
  The next paired node gets the same task with its journal, latest checkpoint
  and revision, and only one attempt can complete it. `capacity` now says why
  a review of a draft's current revision waits, in one `queue.notes` line,
  both for an interrupted review and for one never handed out: no node
  online may take it, only nodes of the writers' account or without an
  account are online, or a node of another account is busy. Before, it had no
  note while no node was online. A review of an older revision gets none.
  The note only reports: who gets the review, approvals and publication are
  unchanged. The hub keeps a review off the writer's node,
  not off the writer's account. Where a reviewer from another account is
  required, the runbook lists the manual steps in order. Hold the draft
  (`draft_hold`) before any node comes back, unless it is already held. Hold
  the writers' nodes with `node_hold`. Confirm in `task_get` which node and
  revision the review was actually given, since a free slot does not reserve
  it. Release only the holds you set, and release the draft only after
  `draft_status` and `task_get` show an approve from a login that is not a
  writer's. Keep the hold if the reviewer's login is missing, cannot be
  verified or is a writer's. Known limits: an approve from the writer's
  account on another machine still counts. A review superseded by a newer
  revision ends, and a fresh review of the new revision starts without its
  journal or verdict. Its journal stays on the old task (`task_get`).
