# Changelog

Each release's section becomes its GitHub release notes. Keep the heading
format `## X.Y.Z` (or `## Unreleased` until tagging).

## 1.11.26

### Upgrade and recovery

**Upgrade the hub first, then the nodes (#225).** An older hub ignores a
new node's warning that a checkpoint left out a nested Git repository and
can accept an incomplete result. A run that leaves an untracked Git repository in
its checkout now fails, where one with a commit used to finish: keep scratch
clones under `$TMPDIR`, outside the checkout, or remove them, move them out or
ignore them before the run finishes.

- **Original attempt still running:** do not cancel it. Ask the agent to
  move the clone outside the checkout before finishing. The next complete
  checkpoint or result replaces the partial one. `omitted` alone does not
  mean the original workspace is gone.
- **Original workspace gone:** a later attempt cannot restore the omitted
  files. Inspect `task_patch_read` and `task_get` (`omitted`). Preserve useful
  changes, cancel the task (`task_cancel`) if still live, even if it is open
  between attempts. Then use `item_give`
  with recovery instructions. Reopening does not clear the omission.

- **Temporary directories (#279).** The private temp directory of each new
  attempt (`$TMPDIR`) has a hidden name; checkouts keep their visible ones.
  This reduces accidental matches by shell wildcards, not access: `find` and
  explicit paths can still reach sibling workspaces. Use your own `$TMPDIR`.
  Existing directories stay in place. Older nodes may leave hidden managed
  records on disk until upgraded again.
- **Resumed attempts (#255).** Updated nodes record `kinetic.launch` after
  spawning the CLI. Its `recovery` field is null without a continuation
  section. Otherwise it reports how many earlier events the node put in
  `.kinetic/journal.jsonl` and whether saved work was applied. This does not
  prove the CLI read the prompt or the model used it. No receipt means unknown.
- **Inbox delivery (#294, #298).** Follow the exact message pointer when a
  preview ends early. Updated nodes deliver smaller batches and leave messages
  for the main agent when they recognize a child hook. A hook receipt means
  handoff to the CLI. Naming a path or showing only part of a message does
  not count as a full file read.

### Changes for contributors and leads

- **The hub answers while it works out the backlog.** A pass over the backlog, which
  `lead_actions`, `capacity`, `backlog` and auto-fill all make, asked the database
  about each open item by itself, and each question went over the whole event log on
  the hub's one thread: with a hundred open items everyone waited, a click under
  *Waiting on you* too, and longer with every event the hub kept. Now what a pass
  needs of all items is read once and kept until it changes, and of the log only the
  events since. The hub also re-read its lead actions 1.5 seconds after every
  event, started over whenever something happened meanwhile, and with events coming
  steadily never finished. It now reads them again at most every 15 seconds, and
  `lead_actions` always answers: when things change during three reads in a row the
  third counts, and nothing begins or ends for an item that changed during it.
- **Blocked merges (#233, #235, #236, #241, #243).** An unexplained GitHub
  block no longer implies a missing review. The hub rechecks readiness and
  reads the whole dependency list, including the last entry
  after a serial comma. It checks at most five named dependencies besides
  the base. If you name more, automatic merging waits for a shorter list.
  If it cannot check a base branch, automatic merging
  waits. Retarget work based on a merged or missing `kinetic/task-N` branch.
- **Delayed events (#240, #247, #259, #260, #283).** A later metadata update
  no longer hides a merge. An opening review can still run when the new head
  arrived first, respecting applicable skips and deferrals. Publication checks
  the reviewed revision again before writing. A recovered merge can support
  a waiver; this does not repair earlier records automatically.
- **Holds and notifications (#273, #275, #277, #278, #301, #304, #315).**
  Closing an item silences reminders without releasing the hold. Pending
  decisions about a hold that stands remain discoverable beyond 30 days. The board captures counts
  and the event cursor together and refreshes after a slow permission lookup.
  A lead-first question can trigger push when it reaches people. If the board
  already alerted you at the deadline, a later handoff does not alert you again.
- **Briefs and evidence (#291, #292, #293, #302, #317).** Automatic corrections
  retain selected references within the context limit. Replacement writers
  keep their evidence and partial scope. A selected source supplying carried
  findings counts once. Long briefs leave space for acceptance criteria.
  Shorten a live update if its formatted message exceeds the limit.
- **Other changes.** Hub queries reuse engine names (#269). Updated Claude
  reviewer instructions ask for checks to finish before the final report;
  this is guidance, not an enforcement mechanism (#270).

### Publication, review and checkpoint details

- **A lost pull request found merged or closed is recorded so, for an open draft
  too (#284).** When the reply to the request that opened a draft's pull request
  was lost, and it was merged or closed before the hub found it, the hub recorded
  it as open: an operator could not waive the merged one after the issue was closed
  and reopened, a dead one blocked the issue, and a consolidation closed unmerged
  could close the pull requests it was to replace. Now the retry timer, a start and
  `draft_publish`, of the same revision or a newer one, record the outcome with the
  pull request and close its draft in one write, as the webhook does, whenever that
  webhook comes. The next writer on an open issue starts a new draft; a newer
  revision of the old one is refused as `closed (merged)`, where it said the pull
  request `is merged`. A merge the hub was told of holds against GitHub's list,
  also when another revision has a pull request: neither is taken before a person
  decides, and once one was taken, a merge told later of the other stops every
  further write to it. When it is not known what became of one, as when two
  webhooks of one second disagree, nothing is recorded, opened, closed or waived. One whose head or base is in another repository is refused.
  Pull requests an earlier version recorded wrongly are not corrected. See HUB.md,
  *What became of it*.
- **A scope that changes after the pull request opened stops its merge (#310).**
  A draft opened as a fix and then given `partial` still said `Fixes #N` and
  closed unfinished work; the reverse left a finished issue open. Now `pr_status`
  has a `scope-mismatch` blocker and `draft_status` a `scope_mismatch`, each with
  the way on, and neither `item_merge` (with `force` too) nor auto-merge sends
  the merge, also after a restart and for a mismatch from before the upgrade. A
  scope that agrees again clears it only once a revision made under it is on
  GitHub. A writer reopened (`task_reopen`) with the other scope stops the merge
  again. Otherwise edit the title and description on GitHub, which the hub never
  does, and settle it with the new `draft_scope` (the lead or an operator): it
  holds for that head, base branch and revision. Partial work whose commits still
  close the issue is merged only as a squash that closes nothing, with every
  co-author and migration note. A merge made on GitHub itself is not stopped. See
  HUB.md, *A scope that changed*.
- **A review at work hears of a retired role's findings (#296).** When `review`
  was given while one was running, the hub stored the carried findings and the
  request for a `DISPOSITION`, but never sent them: the review finished without
  knowing and still counted as asked. Now both go to the agent once saved, once
  per source task, from `item_give` and the board. Repeating an `item_give`,
  also with `instructions` or `context`, says nothing more to the agent, and no
  longer takes from a writer the section of its conflict round; a changed one
  does not send the findings again. Instructions with no room for the request no
  longer fail the give, or keep a rule's review from opening: the related work
  asks instead, after the lead's own note on a source task. A note too long
  names the source tasks it leaves out, each with the `room_read` that returns
  its report, or `@lead` when the review may not read it (a draft and its pull
  request have separate rooms). A task with no room for either refuses the give,
  saying what to shorten. See HUB.md, *Pull request status*.
- **A newer mention stays unread when an earlier reading reaches the hub late
  (#290).** You read a message, left the room, and another came before the hub
  had heard of the reading: every open board then dropped the new one from its
  unread count, until a reload or the next look at Rooms. Now the hub tells the
  boards what the room still has after the message read (`room.seen` also
  carries `last`, `unread` and `new`), and each keeps that. A reading never raises
  a count or notifies, and says nothing of a room the person may not read. An
  open page from before the upgrade works as it did until it is reloaded.
- **No second pull request for an open draft an older hub had moved on (#272).**
  Up to 1.11.25, and in the first builds after it, a newer revision took over a
  draft while an earlier one's request, accepted with its answer lost, was still
  open: the draft then got a second pull request, from `draft_publish`,
  `task_republish`, a start or the hub's own publication. Now the hub settles
  what every revision of the draft had sent before it records or writes anything,
  one publication of a draft at a time. The one pull request it finds is recorded
  at its own revision and the latest revision goes on it. While any attempt is not
  known nothing is written, also when another attempt's pull request is found;
  that one is kept as evidence (`draft.pull_seen`). A hold released while a start
  or a retry reads GitHub does not get around this. Two pull requests of two
  revisions are both named to the lead, once, and neither is taken nor closed.
  A pull request is taken only when Kinetic's App opened it, into the target
  branch, and, like a leftover branch, only at the commit the hub recorded or,
  from an older hub, with exactly the reviewed patch on its base, file modes too.
  Someone else's, or a head someone replaced, is refused and left alone, and
  closes nothing. When GitHub cannot be read for ten minutes the lead is told,
  once. An empty list no longer lets the same revision open another when the hub or
  GitHub knows of an earlier one, such as one merged since. After an upgrade this can hold back a draft until a person
  settles an old request; no time that passes does. Closing and reopening the
  issue is not a safe way around it. See HUB.md, *Left to a person*.
- **A closed issue or a hold stops a publication under way (#261).** Closing the
  issue while its draft was being published still let the rest go out, up to the
  pull request, and `draft_hold` did not stop a later revision's push. Now the
  hub checks both right before each write, once its token is there: nothing more
  is sent, no try is counted, no failure is said, and `draft_publish` or
  `task_republish` is refused naming the hold or the closure. A release publishes
  the revision once; a closed draft stays closed, also when the issue is
  reopened. What GitHub had accepted, also with its answer lost, is recorded on
  the closed draft by reading only, and the issue given again gets no second pull
  request. See HUB.md, *The pipeline*.
- **No second pull request after an upgrade or a long wait (#268).** An issue
  closed and given again could still get one when the first draft's request had
  no clear answer: after an upgrade, as an older hub did not record the request;
  when a newer revision had been refused since; and with any request ten minutes
  old. Now the new draft is refused, with nothing written, until the first
  one's pull request is found (recorded by reading only), or its branch is gone,
  also when read again last, and GitHub has none of the branch or its commit.
  When no record and no branch tells the commit an older hub sent, the new draft
  goes out ten minutes after this hub's start at the earliest, with the branch
  gone before and after an empty list; that is no proof of a refusal.
  While the branch is there, only one that this hub's own App opened, with
  Kinetic's line in its description, is taken for it: not one opened by hand or by
  another App, also when it quotes that line or has it. Of several with the line
  the App's goes first. Once the branch is gone, an operator can put the line on
  another, but not while one the App opened is there without it: the refusal names
  that one. What an older hub refused itself, and a 4xx this hub recorded, still
  let the new draft out at once. When an old request may still open one, the lead
  is told once how an operator settles it. The hub never deletes the branch, and
  cannot see one put back after its last look: leave it deleted, as GitHub could
  then still open a second pull request. After an upgrade this can hold back an
  issue whose first publication failed under the older hub and left its branch.
  See HUB.md, *Left to a person*.
- **A newer revision no longer opens a second pull request (#264).** It did when
  the draft's first one was accepted with its answer lost, or was still in
  flight. Now the hub settles that first: the pull request it finds is recorded
  at its own revision and the newer revision goes on it as a commit, also after
  a restart, for a consolidation and on Rayforce `dev`. When GitHub cannot
  tell, the newer revision is refused for now with nothing written. So it is
  while a request that got no clear answer (none, or a 5xx) shows no pull
  request, as GitHub may still accept it: the hub looks again, and after ten
  minutes tells the lead how an operator settles it. After an upgrade this holds
  for a publication an older hub started too, unless its records show that each
  try ended before that request (a rejected patch, an invalid migration line, a
  base not proved). A second pull request an older hub opened is still to be
  closed by hand. See HUB.md, *The pipeline*.
- **A consolidation no longer closes a pull request that has work it lacks
  (#264).** The hub reads each one it replaces again right before closing it.
  One that moved since the publication started, also while it was in flight, or
  that cannot be read stays open without a comment; so do all of them when the
  consolidation is closed unmerged itself, or when an older hub started its
  publication (their heads then are not known). `draft_publish` lists them in
  `not_closed`, and the lead is told. A push between that read and the close can
  still be missed.
- **A skipped review of a person's pull request comes back after a push
  (#249).** The lead's skip was kept against the time the entry began waiting,
  which for a pull request without tasks is when it opened, and for one with a
  stale review could be a commit date older than the skip: a new head stayed
  hidden from the backlog and from free agents. Now a skip keeps the head it
  was made at (the one the backlog showed, also when only a read of GitHub
  said it and the push's webhook is late or lost) and ends at any other head,
  with `was`, for good (a push back or a late older head does not hide it
  again); it stands through labels, redeliveries and late webhooks at that
  head, and a new skip at the new head stands. An `opened` delivered late or
  again no longer counts as a person's word and ends no skip or deferral; a
  person's comment, edit, review or reopening still does. A skip made before
  the hub knew a head takes the first head it learns, unless that head came
  with a push GitHub timed after the skip. On a person's pull request a push
  alone no longer starts the lead's waiting time again, nor ends a deferral,
  whatever Kinetic did on it before: the entry's `since` is when its last
  finished review ended, or when the pull request opened. `pr_status` also
  gives GitHub's `updated_at`. See HUB.md, *The lead's turn*.
- **Auto-fill no longer reviews a pull request that was just turned into a
  draft (#251).** The backlog took the draft flag from its cached list, so a
  pull request converted within the last minutes, or while the hub was looking
  for work, still got a review. Now what GitHub dated last decides: the list, a
  webhook, or the read right before the review opens. One marked ready again
  gets its review without the ten-minute wait of a step that failed. Operators
  and the lead can still give work on a draft. See HUB.md, *Auto-fill*.
- **An untracked Git repository in the workspace no longer blocks checkpoints
  (#225).** One without a commit made `git add` fail, so no edit beside it was
  saved; one with a commit went into the patch as a gitlink nobody can fetch.
  Now every other edit is saved, and the checkpoint, the journal and the next
  attempt name what was left out, also when the repository took the place of
  tracked files. A directory whose `.git` names no repository, such as a copied
  submodule checkout, is saved like any other. A result that lacks one is
  refused, also after a reassignment or a restart, or from an older node.
  Removing the repository, or only its `.git`, in the same workspace makes its
  next capture complete; otherwise give the item again. Tracked submodules and
  ignored paths are captured as before, but a Git setting
  (`diff.ignoreSubmodules`, a submodule's `ignore`) no longer hides a
  submodule's change from the patch, so the hub refuses to publish it instead
  of publishing the rest without it. See HUB.md, *Nested repositories*.
- **A submodule change is no longer lost when another attempt continues the
  work (#230).** The node unstaged the whole delivered patch, and a
  submodule's commit, held only in the index, went with it: a bump vanished
  from the result, a new submodule kept only its `.gitmodules` entry, and a
  submodule replaced by a directory of ordinary files lost both its removal
  and the files, so the hub published the rest instead of refusing the patch.
  Now submodule commits and removals stay staged, and the journal and the
  prompt name each path with both commits; the rest of the patch is unstaged
  as before, and nothing is fetched. A submodule change made from another
  commit than the ref has, or one that cannot be restored, fails the attempt
  before the agent starts. An attempt that fails or is stopped while its
  workspace is prepared, on a conflicting patch say, no longer sends a
  checkpoint of that half-made workspace over the last good one.
- **An ignored file the work adds on purpose is no longer lost when another
  attempt continues it (#232).** The node unstaged the whole delivered patch,
  and a file added with `git add -f`, renamed to an ignored name or matched by
  a rule of the same patch or the node's global ignore file was then one
  ignored file among others: it vanished from the next checkpoint and the
  result without a word. Now exactly the files the patch adds stay staged if
  Git ignores them, with their content and mode, and the journal and the
  prompt name them; other ignored files and `.kinetic/` stay out. Editing or
  removing one works as in the first attempt. If one cannot be restored, the
  attempt fails before the agent starts, and the hub keeps the last good
  checkpoint. An attempt that undoes everything the patch did and then yields
  now sends that empty checkpoint, so the next one does not get the removed
  files back.
- **Late pull request webhooks no longer undo newer ones or open work the pull
  request excludes (#242).** A webhook, comment or read of the API older than
  what the hub knows leaves the title, labels and draft it has, and rules judge
  a trigger by the pull request as it is now, again after reading its changed
  files: the label must still be on it, nothing opens on a closed or merged
  one, and work opens at the known head and base. When the state or base cannot
  be established, nothing opens. A `task.done` chain follows a retargeted pull
  request to its new base. `item.*` events carry up to 100 labels (was 30). See
  HUB.md, *Rules*.
- **Partial work stays partial through a draft's corrections (#306).** A writer
  given `scope: "partial"` and followed by an automatic round (requested
  changes, a conflict, failed checks, a person's review), or by a writer given
  no scope, could be published as "Fixes #N" and close unfinished work. Now the
  scope last given goes to every later writer of the draft until another is
  given; one given to a writer withdrawn since does not count, also where a
  round carried it. A reopened writer that only carried its scope is assigned
  the one that counts then. To let such a draft close its issue, give `scope: "fix"`
  before it is first published. Revisions and pull requests made before keep
  the scope they have. On a pull request opened as a fix, a carried `partial`
  keeps the `scope-mismatch` (#310) also when the writer's report says
  `SCOPE: fix`: give `scope: "fix"` and publish that revision, or settle it with
  `draft_scope`. A carried scope never clears one. See HUB.md, *Instructions and
  context* and *A scope that changed*.

## 1.11.25

- **A node that reconnects sends what its outbox holds before it says it is
  ready (#224).** Before, `ready` went first, so the hub could hand a lost
  task straight back to the same node without the journal and checkpoint the
  lost attempt had queued: the next attempt's prompt counted fewer delivered
  events and started from the older patch, and the queued checkpoint never
  reached the task. Now the hub stores them before it assigns the next
  attempt. The node does not wait for answers: a row the hub refuses for now
  is sent again later and holds no work back, here or on other nodes. A
  result the lost attempt queued is taken while nobody else has the task;
  what arrives after the next attempt was assigned is kept in the history
  only, as before.

- **The hub rejects the whole patch if it changes a gitlink (#227).** A
  gitlink is a submodule pointer (mode `160000`). If a patch adds, deletes,
  updates or changes the type of one, the hub names the path and keeps the
  patch for recovery without publishing any part of it. This applies to
  drafts, corrections and forced retries too. If the branch moves, the hub
  no longer mistakes a gitlink deletion for a change already applied.

