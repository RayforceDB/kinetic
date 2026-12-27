- **`capacity` says why a draft review waits (#413).** Before, `capacity`
  had no note for a review of a draft that waited while no node was online.
  Now a review of a draft's current revision that no free node may take gets
  one `queue.notes` line, both for an interrupted review and for one never
  handed out: no node online may take it, only nodes of the writers' account
  or without an account are online, or a node of another account is busy.
  A review of an older revision gets none. The note only reports: who gets
  the review, approvals and publication are unchanged, and the hub still
  keeps a review off the writer's node, not off the writer's account.
  HUB.md's runbook for an interrupted draft review now lists the manual steps
  in order where a reviewer from another account is required. Hold the draft
  (`draft_hold`) before any node comes back, unless it is already held. Hold
  the writers' nodes with `node_hold`. Confirm in `task_get` which node and
  revision the review was actually given, since a free slot does not reserve
  it. Release only the holds you set, and release the draft only after
  `draft_status` and `task_get` show an approve from a login that is not a
  writer's. Keep the hold if the reviewer's login is missing, cannot be
  verified or is a writer's.
