- **How to resume an interrupted draft review (#413).** HUB.md now describes
  how a draft review continues after every node is lost or the hub restarts.
  No hub behaviour changes. While no node is online, the review waits and the
  draft stays not ready. The next paired node gets the same task with its
  journal, latest checkpoint and revision, and only one attempt can complete
  it. To keep the review off the writer's machine, hold that node with
  `node_hold` before it reconnects. Known limits: the hub checks independence
  by machine, not by GitHub account. An approve from the writer's account on
  another machine still counts, and `capacity` has no note while no node is
  online. A review superseded by a newer revision ends, and a fresh review of
  the new revision starts without its journal or verdict. Its journal stays on
  the old task (`task_get`). Before publishing, a maintainer who needs a
  reviewer from another account holds the draft (`draft_hold`) so that it does
  not publish by itself, then compares the logins in `draft_status` and
  `task_get`.
