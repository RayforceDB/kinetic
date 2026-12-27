- **A temporary node can take exactly one interrupted draft review (#413).**
  Before, a node brought up after every node was lost had no way to reserve
  the interrupted review. A free slot took higher-priority work first, and the
  hub could not tell that the reviewer was a different account from the
  writers. Now `kinetic recover TASK ROLE BASE REVISION DIGEST`, set on a node
  paired with GitHub before it starts, binds its key to that review for good.
  The hub gives it that review on the normal path, with the earlier attempts'
  journal and checkpoint and the same revision. It never gives the node other
  work, also after the review ends.
  The hub gives the review only while the task is that interrupted review and
  the binding matches its role, its base, the draft's current revision and the
  digest of that revision's patch. The node's GitHub account must also be none
  of the draft writers' accounts. A node without a GitHub account is refused.
  So is any node when a writer has no account. A refused node waits, and
  `capacity` says why. If the bound node hands the review back or fails it,
  the task returns to normal recovery, and no other node of its account can
  bind to it. An approve that a bound node sends from a writer's account, or
  from an unknown one, counts as comment, with a note in the item's room.
  Forgetting a bound node (offline) removes its binding.
  `draft_status` now shows each revision's `digest`. Other nodes, holds,
  publication checks, journal audience and pull request reviews are
  unchanged. To use the computer for ordinary work again, pair it again with
  `kinetic reset --yes`.
  The ordinary path still checks review independence by machine, not by
  account.
