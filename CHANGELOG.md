# Changelog

Each release's section becomes its GitHub release notes. Keep the heading
format `## X.Y.Z` (or `## Unreleased` until tagging).

## Unreleased

## 1.19.0

- **The lead reads every finding, in pages (#553).** Before, `findings_list`
  answered at most 500 findings, and an answer to the lead longer than 45,000
  characters was cut to its first findings with no way to read on. Now
  `page: true` answers `{findings, next_cursor}`: call again with the same
  `repo` and `state` and `cursor: <next_cursor>` until it is null. Each page
  is whole, in the list's usual order with the id breaking ties, at most
  `limit` findings and what fits one answer. On findings that do not change,
  the pages joined are exactly the list, none skipped or repeated. A cursor
  that is malformed or used with another `repo` or `state` is
  refused. A finding that moves while you page (reported again, decided, or
  new) may come twice or not at all. Without `page` or `cursor` the answer is
  unchanged.

## 1.18.0

- **Track parallel goals on one project (#550).** Previously work on one task
  could hide another stalled objective. The lead can now record each goal's
  criteria, linked tasks, evidence and next step. The hub reminds the lead,
  then asks the advisor if the goal still stalls. Neither step starts work or
  releases holds. Update the board separately for the private Goals page.

## 1.17.1

- **The lead sees what it settled before it opens the next loop round (#547).**
  Before, a settled round's outcome and reason were stored but only shown in
  each round's record, so after a restart nothing pointed the lead back to why
  a trial was inconclusive or which round the next prior rested on. Now, where
  `loop_get`, `loop_settle` or a replayed `loop_register` offers `next.register`, it also gives
  `feedback`: the latest settlement, the evidence round the next prior names,
  and the rounds passed over since (failed, cancelled, report missing, stale
  prior or inconclusive validation), with reasons clipped to 300 characters. It is lead-only and read-only:
  the register step is unchanged, and no event, `loop_list`, `task_open` reply or
  task context carries it. Terminal and stale loops have none. `loop_get`'s
  description tells the lead to read it after a restart before continuing.
  Nothing is opened, woken or adopted, and budgets do not change.

## 1.17.0

- **Long decisions selected for an agent reach it whole (#544).** Before, a
  room message longer than 1.5 KiB in a task's related work (`item_give`,
  `task_open` or `task_instruct` `context`) arrived cut to its first 1.5 KiB,
  marked only with `[…]`, and the agent could not read the rest: it sees only
  its own room. Now its excerpt says it was cut, how long the message is and
  how to read it whole with `context_message`, a new agent tool. Nodes of this
  release are also given such messages whole at assignment, as far as the
  related work stays within the room a full selection of excerpts has
  (10 × 2 KiB); one not given whole is said to be unread. Each attempt, retries
  included, checks again that the message is still there, unretired and the
  same. The decisions and answers listed in a task's "Settled in this item's
  room" section now say when they are cut, and what the section leaves out.
  Retiring a message does not remove an excerpt already saved or sent.
  Older nodes keep getting the excerpt with its pointer and need no change.

## 1.16.1

- **Register an experiment loop's hypothesis on a running hub (#541).**
  On a hub whose database had been checkpointed, `loop_register` of a round 0
  hypothesis, and `task_open` with a hypothesis `loop`, failed with "No loop
  KEY: register its hypothesis first" and recorded nothing; `loop_settle`
  answered the loop as it stood before the settlement. Each now records the
  round and answers the loop with it. Nothing to migrate: no loop was recorded
  by the failed calls.

## 1.16.0

- **Hide stale pull request counts after a failed refresh (#489).** If the project board cannot refresh the list, the heading now drops the total and ready counts until a successful read brings the cards back.
- **A conversation on the board scrolls in its own column (#534).** Its bar
  stood beyond the rail, beside the rail's own. Names no longer run over the
  text of a folded topic, a report's preview begins with its words rather than
  its `CLAIM` lines, a room with nothing but the hub's notes says so, and
  ended tasks whose content was retired are left out of Work. In board 1.1.2.
- **Run an internal measurement on a particular node, or alone (#535).**
  `task_open` now accepts `pin` and `exclusive`. Holds and eligibility still
  apply. Exclusivity covers Kinetic tasks, not other programs on the host.
  A waiting exclusive task keeps one busy node that would take it, so lower
  priority work does not refill it for ever; capacity counts that node, and one
  running an exclusive task, as not free.
- **Keep an experiment on its baseline and within a trial budget (#536).**
  The lead can open an internal task and record its round in one operation,
  track outcomes and rejected approaches, and check predecessor reports.
  A changed report stops the loop. Confirming or refuting a candidate requires
  separate GitHub accounts across all attempts. The lead decides what to run.
  When a round's task ends, the lead alone is told which round waits to be
  settled and how, once, also after a restart; `lead_actions` lists what is left.

## 1.15.0

- **A room shows who prepares an answer (#531).** Before, a message to the lead
  stood without a sign until the answer came. Now the hub tells the board which
  messages the lead is answering, what the lead and the advisor do at that
  moment, and who is writing (`lead.turn`, `room.typing`, `advisor.activity`;
  HUB.md, Who prepares an answer). A room's activity is told only to those who
  may read the room. The lead reports its turns from this version on; with an
  older lead the board shows only what it does. The redone board comes as board
  1.1.0.

## 1.14.2

- **Start a new lead conversation without automatic history (#521).** With the lead stopped, run `kinetic-lead fresh` on the existing state volume, then start it again. Upgrade both the hub and lead first. The event cursor and pending work remain; this does not erase stored history. Use `normal` while stopped to start another conversation with the usual playbook.
- **Compact selected task journals early (#523).** An operator can preview the affected batches on a stopped hub and approve that exact selection. This removes journal entries from active history, not reports, patches, or earlier copies.
- **Focused internal requirements reports (#525).** Updated nodes omit general project workflow instructions from internal reads using the custom roles `requirements`, `requirements-review` or `measurement-review`. Each review can use a single explicitly attached task.
- **Retire selected internal work offline (#526).** Preview exact task, room and former note version selections on a stopped hub. Logical removal does not erase delivered copies or other storage generations.
- **Identify context before retirement (#526).** On a stopped hub, `context-index` returns selected note and room event IDs and task metadata without printing their bodies.

## 1.14.1

- **Reading the hub's update status no longer uses up GitHub's hourly limit (#517).**
  Each read could ask GitHub for the newest release every 20 seconds, so a
  client that read it in a loop left the hub without news of releases for up
  to an hour. Now it asks at most every two minutes. The Hub update block on
  the Nodes page follows the status by itself (board 1.0.1).
- **One answer per handoff in room threads (#518).** When a question is passed on, expand the original for context and answer the forwarded question. New automatic copies of your answer remain in the record without appearing as another reply.

## 1.14.0

- **An open board no longer needs a reload by hand (#509).**
  After a hub update it kept running its old script, and even a reload could
  get the old one from the browser's cache for five minutes. Now it loads the
  new version by itself when nobody is in the middle of something, at the same
  place on the page; a line offers it where something typed would be lost. An
  unsent message in a room is kept over that, and while another page is open.
  After a sleep or a change of network the board checks its connection,
  replaces a dead one and catches up. Reload the board once more by hand
  after this update.
- **Board drafts and reconnection (#509).** A tab keeps separate drafts for each signed-in user and defers automatic refresh if saving fails. A dropped connection during sign-in retries instead of leaving the board signed out.
- **Open the dashboard while the node starts (#511).** After `kinetic up`, running `kinetic` waits for the control socket instead of competing with the node for its database. A node that provides only a live view opens read-only.
- **The board is an application of its own, and its views stay current by
  themselves (#513).** Settings, the backlog, metrics, pull requests, findings,
  the lead's memory and other views read their data once and showed it until a
  reload. Now the hub tells an open board which of the answers on its screen
  have changed, and it reads just those again. The board also left the hub's
  binary for a container and releases of its own (`kinetic-board`): the hub
  still serves it at the same address with the same sign-in, and a new board
  no longer restarts the hub. An installed hub gets the container with this
  update and then looks for new boards every hour. A hub without the installer
  has to name its board: set `KINETIC_HUB_BOARD` (HUB.md, The board on a server
  of its own).
- **Status during startup (#515).** While a background node restores packages, `kinetic status` can show the installation phase and saved settings instead of reporting that Kinetic is already running. `status --json --check` keeps its normal JSON and pairing checks.

## 1.13.29

- **Running nodes recover from a silent connection (#507).** A node could stay
  online locally after its connection to the hub stopped passing messages.
  Updated nodes now check for a reply every 30 seconds and reconnect after
  two missed intervals. Already disconnected nodes need a local restart
  to reconnect before they can receive this update.

## 1.13.28

- **Project pull requests stay with their project (#489).** Switching projects no longer shows the previous project’s cards or ready count. Late replies cannot replace newer results, and a failed refresh clears stale counts.
- **Kinetic PR readiness follows the split image checks (#502).** Pull requests into Kinetic main no longer wait for the retired combined image job. The suite and both individual image builds must succeed on the current head.

## 1.13.27

- **The lead takes up a hub update by itself, and can be restarted from the hub (#499).**
  Its open session kept the tools of the version it had started with, until
  somebody restarted its process by hand. Now it opens the session again when
  the hub's version changed, in the same conversation. Operators, the advisor
  and the lead can also ask for it: `lead_restart {why}`, or "Restart the
  lead" at the top of the control room; `now: true` cuts a turn that is
  stuck. `lead_status` shows when the session was last opened, and asking
  again while a restart is under way does not restart it twice. The lead has to
  run this version too: an older one is refused with the reason.

## 1.13.26

- **Read long final reports without losing the end (#496).** Start with `task_get {id, report_from:0}` and follow `next` with the first page’s attempt and digest. No journal is included in a report page.

## 1.13.25

- **Internal tasks stay open across hub restarts (#493).** Checking GitHub
  for closed items no longer cancels project-only work as `gone`. Reopen
  internal tasks already cancelled this way with `task_reopen`. This does
  not keep a running session connected through a restart.

## 1.13.24

- **A node just started is clean (#487).** Before, asking the installed Java
  for its version left an empty directory in the node's `/tmp`, so "Clean the
  nodes" listed one entry after each start. Now the node asks without leaving
  it. On 1.13.23 cleaning removes it until the node starts again.
- **Read long reports in full (#490).** When related work shows only the
  end of a design, verification or other report, the agent can now read the
  rest with `context_report`, just as for reviews. For excerpts saved before
  the upgrade, select the same tasks again with `task_instruct` and the full
  context list. The original reports need not be run again.

## 1.13.23

- **A node that ran nothing is clean, and what cannot be removed is named (#487).**
  Before, "Clean the nodes" left two or three entries on every node and did not
  say why: the image brought them from its own build. Now the image leaves
  nothing in `/tmp`, tools the node asks for their versions keep their cache
  elsewhere, files an agent left as root are removed too, and `nodes_clean`
  answers with `stuck`: the name of each entry that stayed, with why. Nodes
  need this version.
- **Messages in rooms are shown as Markdown (#488).** Before, tables, lists,
  code and `**bold**` appeared as they were typed. Now a message has its
  headings, lists, tables, quotes, links and code (with a button that copies
  it; a diff in colours), `owner/repo#12` leads to that item's room, and a
  task's journal and what waits on a person are shown the same way. Pictures
  sent to the hub are shown in place; pictures of other sites are links, so
  that opening a room tells nobody who reads it.

  A numbered list in what the lead or the advisor tells is no longer offered as
  buttons to answer with; their questions keep the options they give.

## 1.13.22

- **The lead and the advisor can do on the hub what its operators can (#486).**
  Before, the lead asked the operators to approve its roles, project settings,
  filed findings, scope corrections and waivers, the advisor could only read
  and answer, and some actions were on the board only. Now both do all of it
  with their tools, at once, saying `why`; what they did is told in the
  control room (`#control`). New tools: `node_release`, `node_update`,
  `node_forget`, `draft_migration` and `draft_successor`.

  **What a person decided stays theirs.** The lead and the advisor change it
  only with `word`, the number of a message in which an operator (for a hold,
  a maintainer of the project too) said so after the decision, at most seven
  days ago. The settings that let the lead merge people's or its own pull
  requests always take a person's word to turn on.

  **Tokens are for operators only.** A lead's token no longer creates, links or
  revokes tokens: use an operator's token or `kinetic-hub token`.

  Questions of the lead's to approve a role, a project, a finding or a scope
  that are still open in `#operators` do nothing once answered: the lead does
  it itself. An advisor on the kit `kinetic-advisor` needs its next version to
  use the new tools.

## 1.13.21

- **One control room for the operators, the lead and the advisor (#485).** An
  operator had a conversation with the lead, and the lead and the advisor a
  room of their own; on a hub with many rooms the menu did not show that one
  until somebody spoke in it. Now the three talk in the "Control room"
  (`#control`), in the menu where "The lead" was. What an operator writes goes
  to the lead; naming `@advisor`, or answering it, reaches the advisor. "Only
  with me" leaves what concerns the viewer. An operator's earlier conversation
  is kept, linked from the room. Everyone else still has "The lead", their own
  conversation with it. An empty `#advisor` room of 1.13.19 or 1.13.20 is
  removed; one with messages stays readable.
- **Clean the nodes from the hub (#484).** Files that earlier tasks left on a
  node outside their own temporary directory could not be seen or removed from
  the hub. Now `nodes_clean` (for the lead and the operators; the advisor may
  look), and "Clean the nodes" under Nodes on the board, say what is left on
  every node online and remove it. Only a node that runs nothing and has sent all
  its results is cleaned, and it takes no task meanwhile; results, drafts,
  logins and tool caches stay. A node that is busy, offline, too old or not in
  Kinetic's own container (`kinetic mac`) is named with the reason, never called
  clean. A node's owner turns this off with `KINETIC_ALLOW_CLEANUP=0`. Nodes need
  this release for it.

## 1.13.20

- **In #advisor the lead's word to @advisor reaches the advisor (#483).** Only a
  question did. Now a plain message there with `@advisor` does too, as what a
  person writes there. A word of the lead's that names nobody still wakes
  nobody, so the two do not answer each other for good.

## 1.13.19

- **The lead and the advisor have a room of their own (#482).** What they
  discussed beyond one issue went on in whatever issue's room it began in,
  where nobody would look for it. Now there is `#advisor`, on the board as
  "Lead & advisor", for the two roles, whoever fills them. Operators read it
  and write in it: to both, or to one with `@lead` or `@advisor`. "In rooms of
  issues" lists what the two said to each other elsewhere, with links. The room
  is made by itself on a hub that has an advisor token.

## 1.13.18

- **The lead can open tasks without a GitHub issue (#481).** Until now it could
  give work only on an issue or a pull request, so two groups looking at one
  question shared a conversation. The new tool `task_open` opens a task with
  its own title, instructions and room, for a role that reads, on an exact
  commit. Nothing of it goes to GitHub. The hub tells the lead when it is done,
  and its report stays in `task_get`. The title shows on the hub to anyone who
  sees the project; the rest is private.

## 1.13.17

- **The switch for automatic work is at the top of the project page (#479).**
  It was in the Pipeline section, a long scroll down on a busy project. Now
  *New tasks* sits under the project's name, and *Settings* beside it leads
  to the rest.
- **Nodes says which model the last task ran on (#480).** "default → MODEL"
  read as what the default is now, which was wrong right after an update.
  It now reads "default · last task: MODEL".

## 1.13.16

- **Hub update shows a new release at once (#476).** The hub asked GitHub
  once an hour, so right after a release the board still said "This one".
  Now it asks when an operator opens or refreshes Hub update, and every ten
  minutes otherwise.
- **Nodes run the latest Claude Code, with the newest models (#477).** The
  node's image took the stable version, which lags behind and did not know
  Opus 5.6. A release now builds in the latest version.

## 1.13.15

- **The hub no longer uses up GitHub's hourly request limit (#474).** It
  reads a commit, directory or file once when it looks at the open drafts,
  and asks for everything else in a way GitHub does not count when nothing
  changed. Many merges in an hour no longer stop publications and issue
  lists. The log says once an hour what the requests went to.
- **A project can work only on what is given (#475).** A new setting on the
  project page (Pipeline, Work) keeps the project on while the hub opens no
  triage, fix, review, round or audit there by itself. The lead and people
  give each step. Also `kinetic-hub project work OWNER/NAME auto|given`.

## 1.13.14

- **Nodes update as soon as a release can be installed (#472).** The hub asks
  the image registry whether the node's image of a new release is published
  and tells the nodes then, instead of three hours after the release, and it
  looks for a new release every hour instead of every six.
- **Reasons of checked findings keep their code (#473).** What an agent says
  about a finding is filed as written: names such as `ray_err_path` and `a*b`
  no longer lose their underscores and stars, and a reason that is too long
  says that it was cut.

## 1.13.13

- **Free agents audit side by side (#469).** A project's audits ran one at a
  time, whatever was free. Every kind that is due now starts at once, as many
  as there are free agents for the project; none waits in the queue before
  other work.
- **What agents notice becomes work without a person (#470).** Where a
  project has `audit` on, free agents check the findings other agents reported
  outside their tasks: only what stands is filed as an issue, once per cause;
  what is fixed, known or the same is settled inside the hub. Before, findings
  waited for a person to file them. Projects with `audit` off are as before.
- **What people tell the lead stays in front of it (#471).** People's notes
  come first in the lead's playbook, marked as theirs; the lead's own newer
  notes no longer push them out. `kinetic-hub note add` gives the lead a note
  from the command line, `note rm` takes one away.

## 1.13.12

- **Audits no longer need an issue in the project (#467).** Free agents go
  through a project's code without the tracking issue "Kinetic: audits of the
  code": the hub keeps audits itself and writes to GitHub only what one proved.
  The project's `audit` setting alone turns them on and off. After the update
  an open tracking issue may be closed; a project that had closed it to stop
  its audits has the setting turned off. Audits go only to nodes of this
  version or newer.
- **The lead reads every answer the hub gives it (#468).** An answer too large
  for the lead's client came to it as an error or as its first lines. The hub
  now sends the lead the part that fits (45,000 characters) and says in
  `left_out` what is missing and how to get it: a room from where to read on, a
  task without its oldest journal entries, an item with its newest comments.
  Operators and agents get whole answers as before.
  The tool that defines roles names the catalog as it is: it still listed
  `docs` and `benchmark`, retired in 1.13.8.

## 1.13.11

- **A Mac can take the tasks that need macOS (#465).** Kinetic's container is
  Linux on a Mac too, so no agent could build or test on macOS. `kinetic mac`
  sets up a second node on the Mac itself, beside the one in the container, in
  a sandbox of macOS that keeps your files out of its agents' reach. It needs
  Apple's command line tools, not Docker. The hub gives it only tasks that
  require `macos`: those the lead marks, and those whose title is about macOS
  while such a node is online. The sandbox is weaker than the container: read
  *The node on macOS* in `SECURITY.md` before you turn it on.
- **Agents and the lead hear what the hub already knows (#466).** A task on an
  issue now carries what people answered and what was decided in the issue's
  room, also when the hub opens it by itself. A task given up after its last
  attempt wakes the lead (`task.abandoned` names the item, the role and the
  last reason). `draft_breaking` and `draft_footer` wait a few seconds for
  GitHub to show the commit they wrote instead of saying that the branch moved.
  `pr_status` gives the newest read of a pull request instead of
  `squash-unknown` when two reads overlap.

## 1.13.10

- **The lead's memory finds more and guards what people wrote (#464).**
  `recall` also searches what was said in rooms and the titles of issues and
  pull requests, closed ones too, gives an item once instead of every round of
  it, prefers words that stand together and no longer finds `ci` inside
  `specific`. The titles of notes about an item now also come with its room
  and its tasks, the item's own first, and closed items are marked. The lead
  can no longer change or forget a note a person wrote or corrected.

## 1.13.9

- **Free agents can audit a project's code (#463).** Reviews see only what a
  change touches. With the new project setting `audit` on (default off;
  `kinetic-hub project audit OWNER/NAME on`), agents with nothing else to do
  go through the code for one kind of problem at a time, and what they prove
  is filed as an issue. The hub keeps the audits on one issue it opens;
  closing that issue stops them.
- **No two roles for the same work (#463).** `docs` and `benchmark` left the
  role catalog: `fix` writes documentation, `verify` measures. The hub removes
  them at its start unless a live task, a project role or a rule still uses
  them (`kinetic-hub check` lists what stays); giving one names the role that
  does its work. `review` now also names special cases for known data, assumptions about the
  machine, names of third parties and silent limits.
- **The lead has a memory (#464).** Its session ends when it grows long, and
  the next one knew only the playbook and the newest 30 decisions. Now it
  keeps notes on the hub, tied in the work graph to items, tasks, topics and
  each other; each new session starts with them, and before a session ends it
  has a turn to write down what only it knows. It searches notes, all
  decisions and task reports at once, and sees the notes about an item when it
  looks at that item. Operators read and correct them on the board, under
  Lead's memory. Update the hub before the lead.

## 1.13.8

- **A decision that waits on you is on "Needs you" again.** When the lead
  worded a hold anew and then put the question about it to a person, the board
  took the question for one about the hold before and showed "Nothing needs
  you", while the pull request waited for that person's answer. It now stays on
  their list until it is answered or the hold is released.

## 1.13.7

- **A round starts with what the writers before it knew.** When a review asks
  for changes, the next writer, on whatever node, gets the journals, notes and
  reports of the writers of the draft's earlier revisions, not only their
  changes: what was tried, what was rejected and why. Until now that crossed
  only from one attempt to the next of the same task, and each round is a new
  task. A review still judges the change alone. The rounds are edges of the
  work graph (`produces`, `continues`, `reviews`), shown by `graph`.
- **A hold can say what it waits for.** `pr_hold` and `draft_hold` take
  `until`: issues, pull requests, tasks, its own checks or a time. The hub
  releases the hold itself once all are met, and gives the lead a
  `hold-failed` action when one no longer can be. Holds, questions, checks and
  times are gates of the work graph, so `graph` says what an item waits for.
- **Author and reviewer keep their part of a draft over its rounds.** An agent
  that hands in sleeps on its node and is woken for the next round in its own
  session, with what it tried still known to it, instead of a stranger who
  starts from the text. The author answers every finding in the item's room.
  One it holds for wrong goes back to the reviewer with the answer, and where
  the two still disagree the lead decides, instead of another round. When the
  session or the node is gone, another agent takes over with the journals.
  Works with Claude Code and Codex.
- **One planner decides what the hub gives by itself.** Rules, the pipeline,
  rounds and auto-fill each had their own idea of what stops work, and some
  missed a dependency, a planned step or an open question. They now ask one
  place, over the work graph. A draft's round that waited for something is
  given as soon as that is settled; before, one held back by a `blocks` edge
  or a question could wait for the hub's next restart.

## 1.13.6

- **Rooms read as agents talking.** An agent's report or review is shown as
  its own word, no longer as a note of the hub's (earlier ones too). The hub's
  notes are out of the conversation: the board shows them on demand ("Show
  what the hub did"), and `room_read` leaves them out unless `notes: true`.
  Reminders for the lead go to its private follow-ups room, and a merge into
  the base is no longer announced in every draft it touches.
- **Questions go up one step at a time.** An agent asks the lead, the lead
  asks the advisor, and only the advisor puts a question to a person, with the
  new `ask_person`. Nobody's silence holds work up: the lead's time and then
  two hours of the advisor's, and the question reaches the person as it is.
  Without an advisor token people are asked as before.
- **The lead hears when what a hold waits for is done.** When an issue or
  pull request named in a hold's reason closes, the lead is told at once
  (`hold-settled`), not a day later. An issue of Kinetic itself counts once
  the hub runs a release that has the fix.

## 1.13.5

- **Migration advice that turned out wrong can be corrected again (#457).** On
  a published Rayforce `dev` draft, a line kept by earlier corrections can now
  be retired too: name it and every line retired in its favour in
  `draft_breaking replaces`, all with the same line that stays. The refusal
  says which ones are missing. Before, such a pull request could not merge
  with correct notes.

## 1.13.4

- **A question to the maintainers reaches their browser also when their board
  is closed (#280).** GitHub's answer about who maintains a project holds for
  five minutes, and with no board open nothing asked again, so the notification
  was not sent. Now the hub asks GitHub first, and sends it once. When GitHub
  does not answer, it asks again each minute, five times at most.
- **A maintainer's board no longer misses private messages after a while
  (#286).** GitHub's answer about who maintains a project holds for five
  minutes. A mention in a private room that came after that, or a reconnect
  later than that, was not delivered live. Now the hub asks GitHub again and
  holds that board's events for at most ten seconds until the answer is there,
  then sends them in order, each once. Nobody else's board waits.
- **What waits for your answer is shown to you (#458).** A question an agent
  asked stays on "Needs you" after its task ends, as long as the issue is open
  and nobody works on it: before, it left the list and the issue stood still
  unseen. While agents are free, an operator's home page shows **What stands
  still**: each item that waits on people or on the lead, why, for whose answer
  and since when.
- **The lead does what you decide (#458).** Its options are decisions it then
  carries out, never reports such as "Queued it", and it counts a step as done
  only when GitHub or the hub shows it.

## 1.13.3

- **Reading old events no longer stops the hub (#456).** `subscribe {since}`
  with an early number made the hub read its whole history in one go and answer
  nobody meanwhile; no sign-in was needed. It now reads at most 10,000 events
  per request and answers `more: true`, as it did after sending that many.
  Reading a few events or one older message no longer brings every later event
  into memory, so a hub with a long history needs less of it and answers faster.

## 1.13.2

- **The hub uses GitHub's merge queue (#454).** Where a base branch takes
  changes only through the queue, `item_merge` was refused and a person had to
  queue every ready pull request. Now `item_merge` and auto-merge put it in the
  queue at the head that was checked, after the same gates. `pr_status` says it
  is queued, and the lead hears GitHub's reason when it is taken out without a
  merge. If GitHub refuses the App, the answer says which permission is missing.

## 1.13.1

- **`kinetic-hub token create NAME --advisor` works (#453).** The command
  documented in 1.12.0 was refused with "Unknown option --advisor", and an
  advisor token could only be made over MCP (`token_create`).
- **The lead sends people fewer errands (#455).** A question is now only for
  whom it was put to: a person or the advisor merely named in its text no longer
  gets it on "Needs you". The lead opens issues itself (`item_create`; refused
  when an open one has the same title). When a maintainer or operator answers yes
  to its question about one more writer round, it starts the writer itself
  (`item_give` with `approved`, the number of their answer): nobody has to press
  a button on the board afterwards. Each yes gives one round.

## 1.13.0

- **A change proves itself before anyone reviews it.** A writer ends its report
  with one to three `CHECK: <command>` lines. Its node runs them on a clean
  checkout with the change, then without it but with its tests. A change that
  fails its own check goes back to a writer once, with the output, and costs no
  review and no round. Otherwise the review is told what the node saw, also
  that a check passes without the change and so proves nothing. Reports
  without the line work as before. Nodes and the hub may be updated in any
  order.
- **A project's role adds to the hub-wide one instead of replacing it.** To
  add a paragraph to `fix` or `review`, a project had to copy the whole prompt,
  and the copy missed every later change. Now a project's role of that name
  holds only what it adds, and copied lines are dropped. A lead can no longer
  propose a copy of a role under another name. Migration: the hub turns copies
  into additions when it starts; the old text stays in the role's history. A
  project role that was written to replace a hub-wide one now follows it:
  give it another name if its tasks must not get the hub-wide prompt.
- **A lead run by Claude Code.** `lead/` is a process beside the hub that
  leads it through the Agent SDK, on a Claude subscription, with the hub's
  tools and nothing else. It observes by default and leads with
  `KINETIC_LEAD_MODE=act`. Its image is `ghcr.io/rayforcedb/kinetic-lead`.
  See HUB.md, A lead run by Claude Code.
- **An issue can be held before it has a draft.** `draft_hold` was refused
  until a draft existed, so a lead asked that nothing goes out yet could only
  promise it. Now an open issue takes the hold: the hub starts no writer on it
  by itself, and a draft it gets is not published until the release.
- **Repair a partial footer after settling a Rayforce fix (#437).**
  Previously, a Rayforce `dev` pull request settled as a fix could still need
  a manual commit to replace its partial footer. The lead or an operator can
  now run `draft_footer` with the published revision, head, tree and fix scope.
  It preserves the tree, active migration notes and co-author credits. Run the
  returned `draft_scope` call and wait for checks on the new head.
  GitHub does not automatically verify this commit because the hub pins the
  author and committer for retries. Signed-commit rules may block the repair,
  and the repaired PR cannot supply verified credits to a consolidation.
  A retry with the same pins confirms a commit whose answer was lost, and
  re-sends only the identical commit when GitHub never received it.
  A `draft_footer` head merges only after a successful check of its own, even
  when its ancestors have no checks yet. For every head made of Kinetic metadata
  commits (`draft_credit`, `draft_breaking` or `draft_footer`), an unreadable or
  incomplete check list at that head or an ancestor now counts as pending. This
  includes more than 100 check runs and statuses, so such a head stays pending
  until it is merged by hand.
- **Review dispatch distinguishes GitHub failures from missing items (#447).**
  Reading or assigning an open pull request could report “No item” when
  GitHub denied access, rate limited the hub or was unavailable. The hub now
  reports the failure and keeps planned work pending on temporary read errors.
  It notifies the lead and retries on the next work graph event after a
  ten-minute cooldown.

## 1.12.0

- **A draft that keeps being refused changes its approach by itself.** Before,
  a draft got three writer rounds and then waited for the lead or a person.
  Now it gets one, and once that is refused too the hub opens a `design` task
  to settle another approach, starts a writer over with it, once, and sets the
  draft aside if that fails as well. Nobody is asked and nothing waits. A draft
  set aside gets one more round when its base changes the same files or triage
  finds another symptom of its cause. An operator's give works at any time.
  Migration: `KINETIC_HUB_DRAFT_ROUNDS` is 1 by default (it was 3), and open
  questions about rounds are withdrawn at start. To keep the questions, set
  `KINETIC_HUB_DRAFT_ROUNDS_THEN=ask` and `KINETIC_HUB_DRAFT_ROUNDS=3`.
- **A repeat review checks the earlier blockers and what was edited since.**
  Before, every revision was reviewed whole again. Now a review after a refused
  one gets that review's findings and the lines edited since; a finding
  elsewhere is a suggestion, and a new blocker comes with an example that
  fails. A person's pull request refused at two heads gets no further review
  by itself: a comment on it asks for one.
- **Issues with one cause become one piece of work, and what matters most goes
  first.** Triage may name an open issue with the same cause (`SAME CAUSE:
  #N`): its issue waits for that one, whose work must satisfy both, and is
  triaged once more when that closes. `IMPACT: high`, `normal` or `low` orders
  the backlog after what people wait on; nothing is left out. Issues opened by
  an account linked to a lead or advisor token count as agents' work.
- **An advisor the lead consults before a person.** `kinetic-hub token create
  NAME --advisor` makes a token that reads the hub over MCP and answers
  questions to `@advisor`; it gives no work and decides nothing. Going back to
  an earlier version, revoke it first: an older hub reads it as an operator's.

## 1.11.32

- **Updates pull only the image layers that changed (#403).** Before, each
  release's node image was built without the previous release's layers, so a
  node updating downloaded almost all of it again (1.29 GB of 1.40 GB from
  1.11.26 to 1.11.28). Now the release reuses unchanged layers: a usual update
  pulls Rayforce's library and Kinetic's sources, tens of MB. Claude Code's
  layer changes when its stable version does, a small layer of Debian security
  updates once a month, and the packages and toolchains once a year. The first
  release after this one still pulls the whole image once.
- **The dashboard reconnects after an automatic update (#432).** Previously,
  replacing the background node dropped you back at the shell. The dashboard
  now waits up to a minute for the new node and reopens in the same terminal,
  discarding keys typed during the wait. Ctrl-C leaves the update running.
- **Completed designs no longer trigger automatic fixes (#434).** A triage
  ending with `PATHS: none` now keeps its acceptance criteria without opening
  a writer. Use `PATHS: unknown` when a fix is needed but its files are
  uncertain. A later request can still bring the issue back for another look.
- **Repeated checkout failures pause a node briefly (#435).** The hub used
  to delay only the failing task. After checkout failures on three distinct
  tasks across multiple projects in 15 minutes, the node now waits two
  minutes, then takes one eligible task to check recovery. Other nodes keep
  working. Capacity shows the deadline and recovery state for each affected
  node.

## 1.11.31

- **A writer given a review's report has its findings, and can read the whole report (#425).**
  A task's excerpt in related work used to be the last 1.5 KiB of its final
  report, so a review whose findings came before long `RAN:`/`CHECKED:` lines
  reached the writer as test logs and a verdict, and a writer on the issue
  could not read the review in its pull request's room. A review's excerpt
  now gives its findings first, the verification lines left out and counted,
  and its verdict last. When it is cut, it says so and names
  `context_report {task, attempt, sha256}`, a new agent tool that returns that
  attempt's report whole, in pages of 8 KiB, to the task it is selected for.
  It refuses a report the task's related work no longer holds, or one whose
  task was reopened or ran again since, and never gives another attempt's
  instead. Other tasks' excerpts, rooms and their access are unchanged.
- **Recheck Rayforce dev squash metadata after a push (#426).** A later
  commit could hide the published footer while Kinetic still recommended
  merging. For managed Rayforce dev drafts, pull request status now checks
  the live commit messages and reports missing scope, migrations and credit
  separately. Incomplete or stale evidence also blocks readiness.
- **Correct published Rayforce migration notes (#427).** Leads and operators
  can now use `draft_breaking` with the published revision, head, reviewed
  tree and report line pins to keep one accurate line in place of outdated
  advice on Rayforce `dev`. A same-tree commit preserves history, scope and
  credit. Later updates keep the correction once the commit is confirmed.
  Fenced examples in commit messages no longer count as migration notes
  or co-author credits when updating the draft. The hub checks the
  combined messages before appending, keeps manual co-author trailers
  and notes continued over several lines whole, and waits for checks on
  the corrected head before merging, even while the correction is being
  confirmed. A direct merge of a later push that drops the correction or
  its footer is refused.

## 1.11.30

- **After *No more rounds* a draft keeps an owner and an open decision (#321).** The
  answer stopped the automatic corrections and nothing else: nobody was asked what
  becomes of the draft, and the backlog left it out as `out-of-rounds`. Now the hub asks
  once about the revision it is at, the lead first and then people: *Take it over*,
  *Publish it as it is* or *Close it*. The backlog keeps the item accounted as
  `out-of-rounds` with `undecided` (since when, its age, the question) until one is recorded, a newer revision comes or the draft closes. The
  lead gives a reason (`Take it over: REASON`), and may take over with every round
  spent. Recording one starts, publishes, merges and closes nothing by itself. Events:
  `draft.undecided` and `draft.decided`; `draft_status` has `disposition`. **The hub no
  longer publishes or merges such a draft by itself** (autopublish, automerge) unless
  the decision is *Publish it as it is*, and opens no writer on it: a round for a
  conflict with the base only after that decision, and no rule on its pull request
  (`pull_request.labeled:LABEL`) opens one either. **A larger
  `KINETIC_HUB_DRAFT_ROUNDS` takes back no *No more rounds*:** a writer a person
  starts after it is that one round, and when a review or the checks want another
  the hub asks about the new revision instead of starting one. **What a person or an
  operator says holds against the lead.** After their *No more rounds* or decision, the lead's
  `item_give` and `draft_round` of a writer, *One more round* and `task_reopen` of a
  writer are refused; after their *Take it over* or *Close it*, so are its
  `draft_publish`, `task_republish` and `item_merge`. An operator token and a maintainer
  on the board or GitHub still can. Holds, required reviews and who may merge are
  unchanged. **On upgrade,** drafts already answered *No more rounds* become undecided
  at the first start, with no notice, and are asked about one per project every 15
  minutes. A person who picks an option of a question about a draft that the lead passed
  on is now heard also after the lead answered it, and a reply by somebody who does
  not decide such a question no longer takes the item off the backlog's `asked`. Once
  *No more rounds* was said, only *One more round* under the question grants a round:
  a later "Thanks" there no longer starts a writer or ends the decision, and the lead's
  *No more rounds* on a question that was not its own first is no longer read as a grant,
  nor, given as advice, read as a refusal after a restart with a larger budget. A round
  granted there after a smaller budget since is one round, and starts. An answer that
  takes the option back at once (`Close it: not yet please`, `One more round: no
  thanks`) or a question in reply decides nothing. Taken over, a commit pushed outside
  Kinetic counts once a read of the pull request finds it, also when its webhook was
  missed, and the hub's question about checks at the old head is then answered as no
  longer needed. A give past the budget (an operator's `item_give` or `draft_round`)
  grants its round, and ends a take over, only with the writer it opens: one refused
  (`No check failed`, nothing waiting) or failing changes nothing. A label rule on the
  draft's pull request respects its holds and rounds, also after a writer given by
  hand. A reply that asks back (`Publish it as it is, even though tests fail?`, `One
  more round?`) decides nothing; a `?` in a link, a word or an aside of the reason
  (`Take it over: CI fails, see https://github.com/o/p/actions/runs/1?pr=3`, `Close it:
  duplicate of #12 (why keep it?)`) asks nothing, also under the rounds question. The
  lead's answer that picks none of the three is refused (`Nothing was recorded`), and a
  person who answers and picks none gets a note under their word that nothing was recorded. A person's plain decision under the hub's question
  ends what the lead passed on of it, and the two are one entry on their "Needs you",
  also after a day. A person's *One more round* or *No more rounds* written (not clicked) under
  a question the lead passed on is their answer as a click is, also after the lead's own,
  and the same written under the hub's question ends what was passed on; a question
  answered so is not passed on any more. A writer given by `draft_round` is decided
  once GitHub was read for it: a person's decision or *No more rounds* meanwhile refuses
  it, a round granted meanwhile is not granted a second time, and a writer given
  meanwhile refuses it. *Give another round* to the hub's question about checks counts
  in so many words, not asked back, and only while that question still asks about the
  pull request's head. The question about checks at a head the pull request moved from
  is looked at again on later backlog passes, also after GitHub could not confirm the
  new head once. A rule on the draft's pull request that wants a writer past its rounds
  asks about them as the hub's own rounds do, once, and so does a rule on its issue
  (`issue.labeled:LABEL`, a chain `task.done:ROLE`) at the revision it saw. A
  written reply that sets two options side by side or says it is undecided
  ("Publish it as it is, or close it. I haven't decided.", "One more round, or no
  more rounds") picks none: it publishes nothing and grants no round. *Give another
  round* about checks reads the pull request's head from GitHub before and after its
  checks, and a push meanwhile, with its webhook or without, gives and grants
  nothing. An answer and what it records are one write: one that fails keeps neither,
  the question stays open, and the same answer said again is recorded once.
  `backlog` with `accounted: true` lists the undecided drafts in `undecided`, also
  past the 200 of `accounted`, with `undecided_total`.
  See HUB.md, *After No more rounds*.
- **Reviews GitHub does not give are no approval (#321).** `pr_status` took a failed
  read of a pull request's reviews (403, 500, a malformed answer) for no reviews, and
  read only the first hundred, so with `automerge kinetic` the hub merged over a
  standing change request it had not seen. Now it reads every page, and neither a short
  one that names a next page nor an empty one that the page before it named is taken
  for the end. Until it has them all the pull request is not `ready_to_merge`
  (`mergeability-unknown`, and `reviews.unread`), nothing is merged by itself, and the
  check is made once more a minute later. Even an explicitly enabled lead merge of its own pull request is
  refused when a review has a non-string state.
- **Delayed backlog notices can omit answered steps (#384).** A notice could
  reach the lead after work had already started. Backlog entries now identify
  the exact step. Consumers can use private answer receipts and the delivery
  filter to omit that step while keeping later results and replacement runs.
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

## 1.11.29

- **Free agents spread over projects by themselves.** Before, the backlog was served by project name and each routine step waited 30 minutes for the lead, so one project with many steps could take every node while another stood still. Now each free slot takes work from the project with the fewest running tasks for its importance, and routine steps do not wait for the lead.
  Operators set a project's importance on its page (Pipeline), with `project_set {importance}` or `kinetic-hub project importance OWNER/NAME low|normal|high`. Each step up is twice the share; the default is `normal`.
  ### Migration
  Routine steps (triage, a fix after a triage with acceptance criteria, courtesy reviews) now start as soon as an agent is free. To give the lead time to choose first, as before, set `KINETIC_HUB_FILL_WAIT=30`. `KINETIC_HUB_LEAD_WAIT` now covers only questions to people.

- **Inbox write failures no longer interrupt the whole attempt (#361).** The node retries failed messages locally without showing a hook message twice. A failed delivery is recorded without the message text.

- **Show related work omitted from an assignment (#360).** When an older node's
  instructions have no room even for an omission notice, the lead can still see
  how many entries fit in each attempt in `task_get` and `task.assigned`.

- When a review excerpt omits earlier findings, the next correction brief now
  points the writer to the report in the issue room when space permits. Writers
  are told to ask the lead if findings are missing.

### Other changes

- **Release notes come from per-issue files (#348).** A change's note now goes
  in `changes/<issue>.md` (or `changes/<issue>-<part>.md` for a separate part
  of one issue) instead of under `## Unreleased`, so independent changes no
  longer conflict in `CHANGELOG.md`. `bun packaging/relnotes.ts preview` shows
  the next release's section and the digest of its inputs without changing
  anything. `prepare` moves the inline notes and then the fragments into
  `## X.Y.Z` on a clean checkout, keeps an empty `## Unreleased` and stages the
  deletion of exactly the fragments it used. `check vPREVIOUS` verifies a
  release commit against the previous tag and rejects empty releases. If a
  merge loses a pending fragment, restore its exact reviewed contents or
  acknowledge its removal with `--dropped`. Merge main after committing the
  version bump. New fragments brought in by that merge stay pending even
  when a maintainer reverts preparation to correct a selected note. Tags, the
  release workflow and its notes extraction are unchanged. See README.md,
  *Release notes*.
- **`node_resources` reports the visible cgroup v2 memory limit beside the host
  figures (#349).** A shared build showed 7.3 GiB MemAvailable while only
  1.7 GiB stood between its usage and a 12 GiB cgroup limit, and only the
  first was reported. Now a Linux node also returns `cgroup_memory`: its own
  cgroup's usage, limit, cache and cumulative OOM counters, the visible level
  with the smallest margin to a hard limit, and whether every level up to the
  real root could be read. The margin is not available memory, unknown values
  are `null` or absent, never 0, and no names or paths leave the node. The hub
  asks for it with its own envelope flag, so older hubs and nodes keep working
  in every pairing. Reporting only: scheduling is unchanged. See HUB.md,
  `node_resources`.
- **Reviews of a refreshed draft revision are told what changed since the approved one (#364).**
  The hub replays the approved revision onto the new revision's base and compares each path's blob id
  and mode: `replayed`, `absorbed`, `conflict-resolved` or `writer-edit` (content, mode, deleted or
  added), with `base_moved` marked. When it cannot tell, it says why (`indeterminate`) and classifies
  nothing. The comparison is recorded privately and shown in `draft_status` `comparison`. A review gets
  it at the end of its instructions; when there is no room for it whole, the instructions say where it
  is and the hub puts it in the review's thread as a private note, once per task. Optional criterion
  references (#377) leave room for it first: they move to the prompt, or are not sent (and not
  recorded as sent), rather than displace it. A comparison that
  finishes late, or that the hub makes at start after stopping mid-way, is sent the same way. A review
  can read the record with its own token, using the new agent tool `draft_comparison`. It is bounded,
  never contains the earlier patch, never carries an approval over, and never holds a review back.
  Agent tokens still have no `task_patch_read`.
  A comparison owed because a review approved the earlier revision after the later one was made is
  made when that review finishes. The hub's patch reader now decodes git's quoted octal path bytes as
  UTF-8 (a patch touching `café` or `ж.txt` applies under that name) and reads a mode-only change of
  a name with a space.
- **Draft reviews tell tests on the assigned parent from tests on the live base
  (#372).** Before, a review approved a draft revision on the commit it was
  written on, and a clean merge into a base branch that moved meanwhile looked
  the same as a tested one, though the combination could fail. Now the hub
  records the base commit it last saw and the revision's paths that changed
  there too, and, when that merge has no conflict, pushes the review at work
  (and one assigned later) a request for the affected checks on a scratch
  three-way merge of its draft commit into that base, once per content at
  those paths. Reviews may report
  `RAN: parent ref=SHA result=pass|fail check=...` and
  `RAN: integration target=SHA tree=TREE result=pass|fail check=...`.
  `draft_status` shows `integration` (`unknown`, `parent-only`, `passed`,
  `failed` or `stale`, labelled as reviewer-reported); a clean merge or an
  approval never counts as a pass. A review that reports a failed
  integration check counts as changes, whatever its verdict. Older reports
  stay `unknown`, and no approval or publication gate changes.
- **Duplicate-only reviews go to the lead (#373).** On pull requests from before
  drafts, reviewers can flag an identical merged replacement for verification.
  The hub skips automatic correction when all standing findings agree. Holds,
  actionable findings and explicit corrections still apply.
- **Automatic corrections put the current work first (#374).** Writers see
  the current revision, review findings, failing checks and base-refresh
  instructions before the inherited brief. Current work overrides conflicting
  earlier task instructions. Compatible constraints and earlier fixes still
  apply. Automatic and manual refreshes include every conflicting
  path, including conflicts without markers. Generated headings count toward
  the 16 KiB limit. If mandatory instructions do not fit, the hub opens no
  automatic round and tells the lead. A refused manual refresh leaves no
  new writer. GitHub rounds preserve independent matching rules and selected
  evidence. Auto-fill rechecks the head and each review attempt before
  opening a writer. It tells the writer and lead which entries exceeded
  the limit and explains how to recover missing reports.
- **Approval on the last writer round clears obsolete lead actions (#375).**
  The hub used to ask the lead for another writer even after approval.
  It now shows when the latest revision awaits publication or is being
  pushed, even if an earlier revision could merge, failed its checks or
  conflicts with its base. Checks and status read for an earlier head no
  longer count once a newer revision is published, so a green or pending
  later revision is reported as it stands. Approval, passing checks and
  supersession clear obsolete requests; an acknowledged request stays
  while the hub reads unrelated findings. If new findings trigger a
  rounds question, the lead gets one fresh action. The hub grants no
  extra rounds. An approved revision not yet published over a head someone
  else pushed now goes to the lead (`lead-decides`) even when the pull
  request does not conflict with its base.
- **Each agent may have a limit of its own (#376).** Before, the node's limit
  was shared by all its agents. Now `kinetic limits agents claude 6` and
  `kinetic limits agents codex 1` let Claude Code run up to six tasks at once
  and Codex one, within the node's limit (`limits agents N`; a higher agent
  limit raises it); `any` takes an agent's limit away, so it shares the node's
  as before. The node gives a task to the least busy agent with room, hands
  back an agent's newest tasks when its limit is lowered, and offers the hub no
  more than its agents may run together. In the dashboard `+` `-` on an agent's
  row change its limit, on a task the node's; `<` `>` change the node's
  anywhere. The setup's agent cards take `+` `-` (and `A`: none). `kinetic
  status`, `agents`, `limits` and `status --json` (`agents.list[].at_once`,
  `limit`) show it. Nodes report it as `ready.agents_detail[].max`; a hub gives
  a task that needs a model tier or effort only to a node with such an agent
  below its limit, counting the tasks it sent since that node's last ready, so
  it is not handed straight back. An enabled agent that is not installed adds
  nothing to what the node offers. Older hubs ignore `max` and older nodes do
  not send it.
- **Criterion references for partial work (#377).** Writers and reviewers
  now receive references tied to the assigned triage attempt when space
  permits. Partial writers can report evidence against each reference
  without copying the criterion. Reopening or cancelling a replacement
  triage leaves earlier claims invalid. Merged-part reporting is unchanged.
- **Merged partial work shows what writers reported (#377).** The backlog
  and lead follow-ups now link reports and show covered, partial, remaining,
  unknown and conflicting criteria separately. Writers can paraphrase their
  evidence. Legacy quotations still count in the old list, but never establish
  coverage. Claims leave scheduling, approval and issue closure unchanged.
- **CI round questions flag possible target-branch test fixes (#378).**
  Previously the question named only the pull request and head. When the
  job checkout and target branch history identify a change to a failing test
  outside the PR diff, the question links the evidence and recommends
  checking that test on integration first. A second failing test in the
  same job rules out that suggestion, even one earlier in the log than
  the tail the question quotes. A long log without the runner's count
  of one failure leaves the result unknown. CI stays red until verified.
- **A node that cannot check a task out waits 30 s before retrying it (#380).**
  Previously a clone, ref or checkout failure reopened the task at once, so the
  same node could spend all three attempts within seconds without launching an
  agent. Now such failures are reported with `stage: 'checkout'`, and that node
  waits 30 seconds before it may take the task again. Meanwhile its free slots
  take other work, and other nodes can take the task at once. The deadline is
  shown as `retry_at` in `task_get`, `task.released` and `capacity`
  (`queue.checkout_retries`), and it survives a hub restart. The three-failure
  limit is unchanged; failures from older nodes and after launch behave as before.
- **A Codex agent's later answer no longer replaces its report (#381).** When
  Codex gave several answers in one turn (a review and then a correction, or a
  design and then an addendum), only the last was kept. Now every answer Codex
  marks `final_answer` or `partial_answer` is kept, in order and once each;
  commentary, reasoning and tool output are left out. The last answer that
  gives a verdict decides, in either direction. The same text under a new item
  id counts as a later answer; a replayed item id keeps its first place. An
  answer without a verdict after an approval withholds it, and an unresolved
  request for changes stands. The report ends with that one decision as a
  short `VERDICT:` line, so it survives cutting the report to fit. Messages
  without a phase (older Codex CLIs) count only when no answer is marked, the
  last one as before. A single answer is passed on unchanged.
- **The backlog follows a lead’s replacement pull request (#383).** Cancelled
  triage and writing tasks used to keep asking for a lead decision after the
  lead took over. The backlog now points to the open pull request while it
  has a verified closing link and a current review. Without that coverage
  the issue is listed exactly as before: an earlier plan is offered as a fix,
  a person's comment as a relook, otherwise the lead decides.
- **No automatic review refill for superseded pre-draft Kinetic PRs (#385).**
  Previously, the backlog could request a missing review again on a pull request
  Kinetic opened before it used drafts. With an explicit `supersedes` link and
  a merged replacement, the backlog now marks that step superseded. The lead can
  still request a review manually. Reviews of human-authored PRs are unchanged.
- **Automatic hub updates can wait for running attempts (#389).** Docker
  installs still replace the hub immediately by default. To give work time
  to finish before backup, set `KINETIC_HUB_DRAIN_SECONDS=60` in the host's
  installation `.env` (1–600 seconds, 0 to disable). Free slots can sit idle.
  Busy attempts still restart from saved work at replacement. Manual and
  board requests bypass the wait. Both the host command and running hub
  need support, so the first upgrade can still be immediate.
- **Start a draft writer on a newer target even when it merges cleanly (#394).**
  Importing upstream into an assigned workspace could replay upstream files
  as writer edits and cause conflicts. Leads and operators can now pass the
  current draft revision as `refresh_revision` to `item_give`. The hub pins a
  fresh writer to the newer target and blocks competing writers across
  roles; a rule skips only the competing writer (`reason: 'writer'`) and still
  opens its other roles. It lists every conflict or refuses the assignment if the instructions
  cannot fit. It checks generated markers only in files it marked.
  The new revision, and every later one until it is published, needs a
  fresh approval of the current revision even when automatic review is off. Check for `refresh_revision` in the
  `item_give` schema from `tools/list` first. Older hubs may ignore it
  and open an ordinary writer on the original pin.
- **A hub stopped while it rewrote a day of the event log keeps that day's
  events (#401).** Changing or removing an event, or a checkpoint, rewrites
  its day: the day on disk is moved aside, then the new one takes its place.
  A hub killed between the two steps opened without the day, and lost for
  good the events of it that its log no longer held, while the rest of the
  data looked complete. Now a start puts the day set aside back before it
  applies the log, so the hub opens with every committed event. A day
  already replaced is never overwritten by the one set aside, and a partly
  written replacement is never used, and only the leftovers of a rewrite are
  removed: anything else in the `events` directory stays. A day an earlier version left aside
  and never replaced since is put back too: its events return, but a change
  or removal of one of them committed just before that interruption can be
  undone.
- **A review only the author's nodes could run is the lead's to take over (#411).**
  When the only free nodes that would take an open review of a pull request
  are its author's, `lead_actions` now says `author-excluded` (before:
  `no-eligible-node`, as for a missing toolchain), with the task, head,
  author, the excluded nodes, the role's prior findings and the required
  roles. The lead claims it with `review_claim {task, head}` (a lead token
  with a linked GitHub login other than the author's; no node is given it
  while claimed, across restarts; a cancelled review that never ran is
  resumed) and completes the same task with `review_complete {task,
  review_id}`: a submitted APPROVED or CHANGES_REQUESTED GitHub review at the
  live head by the lead's account or a maintainer, never the author, that
  disposes of each prior finding. No second task, nothing posted to GitHub;
  holds, required roles and checks are unchanged.
  A push past the claimed head releases the claim and tells the lead; a
  claimed review is not counted as takeable work in `capacity`.
- **Writers whose paths overlap are introduced to each other (#412).** Before,
  two writers at work at once in one project on files that touch learned of
  each other only if the lead introduced them. Now each gets one private hub
  note in its own room, when the second starts or when a checkpoint first
  reaches the other's paths. The note names the other's `@agent:TASK`, its
  issue and only the shared paths. The two then write to each other directly
  with `room_post`. Reconnects and hub restarts do not repeat a note. When an
  introduced writer ends or is replaced, its peer is told once. Nothing blocks
  and dispatch is unchanged. The other task's instructions, context and patch
  are never shown.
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

## 1.11.28

- **The board opens on three things: the lead, what needs you, and the nodes.**
  Everything else (tasks, projects, rooms, people, roles and the old front page,
  now `/everything`) is folded under *More*. On a phone the navigation is a bar
  at the bottom of the screen. Nodes are a line or two each, all their details
  on the node's page or with *In full*. Signed out, the public board is as before.
- **The board no longer slows down on a busy hub.** Each event drew the whole
  page again, with every message of the room; now the page is drawn at most four
  times a second, a room draws its newest messages (*Show earlier* for the rest),
  and the list of nodes is asked for every few seconds at most.
- **A room scrolls where it should.** A link to a message goes to that message;
  a new message moves the page only for a reader at its end; Back returns to the
  place one left; on a phone the end of the page is the end of the conversation.
- A same-second pull request metadata webhook no longer redirects reviews to a previous
  commit or clears the current commit’s checks (#365).
- `item_get` now shows the latest 30 inline pull request comments, including
  reply links and review IDs, separately from submitted reviews (#367). An
  unavailable read is distinct from an empty discussion. This adds no new
  webhook subscription or automatic review.
- Migration note pages no longer scan all proposals for every retirement.
  Repeated proposals still appear in the review and retire each pin only once.

## 1.11.27

**Upgrade the hub first, then nodes.** Before upgrading the hub, use `draft_hold`
for any approved draft you want to keep back after recovery of a closed pull
request (see #285 below). The assignment change (#346) takes effect on the hub;
process cleanup (#355) requires updated nodes.

- **The node attempts to stop leftover work in an agent’s process group
  (#355).** A process the agent's CLI left running in its own process group outlived
  a successful, failed or quota-stopped run, and one that ignores SIGTERM also a
  cancel or a stop, while the node gave the slot to the next task. Now the node tries to end
  the rest of that group before it reads the workspace for the last time and
  reports: SIGTERM, 2 seconds later SIGKILL, about 3 seconds of cleanup after up to
  2 seconds draining output. Without pidfds the node cannot signal remaining
  processes after the CLI exits. On older kernels with pidfds it can signal
  only verified members. It no
  longer signals by process number once the CLI or Git has ended, which could
  reach a stranger's process. If it cannot show that the group is gone, the result
  is sent as before, the private temp directory stays unsealed, and the journal says
  so. **A process in a session of its own (`setsid`, probably also jobs of Claude
  Code's Bash tool) is still left alone**: whoever starts one has to stop it. See
  HUB.md, *Processes an attempt leaves behind*.
- **A hub refused for its settings leaves nothing running (#347).** In a process
  that catches the error and goes on, `createHub` with an invalid operator
  verifier or a malformed GitHub client ID left the timers of a hub nobody could
  stop, four for each try. Both are now checked before any timer starts. The
  messages, and which of several bad settings is named, stay the same.
- **A superseded draft is not brought up to its base by itself (#351).** A
  held draft whose pull request another one replaced still got automatic
  conflict rounds on every base push, from auto-fill and at start, starting
  builds with stale instructions beside the replacement's writer. Now a
  `supersedes` edge drawn from the replacement to the draft's pull request
  stops those rounds, whether the replacement is open, merged or closed
  without merging, until the last such edge is unlinked; the hub then looks at the
  draft again. The lead is told once per closing, merged or not, with both
  pull requests and how to unlink, and the backlog counts a conflicting draft as
  `superseded`. A hold alone keeps its rounds, a fix the lead gives still
  opens, and nothing is closed, held or released. See HUB.md, *Superseded
  drafts*.
- **Work a stopped node handed back no longer waits for a full one (#346).** A
  node that stopped cleanly (a shutdown, a restart, an update) and came back with
  free slots did not get its tasks back while another eligible account was online,
  however full. Now a free account that did not try the task still goes first, and
  when none is free, an account whose only attempts ended in clean stops can
  resume the task with its journal and patch, even on another node. Work that failed, was handed on, released by an operator, or yielded for
  quota, a pause or a limit waits for a busy account as before, and a review still
  waits for another node if one is eligible online. `capacity` decides by the same rule as
  the hub hands out work: it counted such waiting tasks as takeable, which also kept
  `hub.idle`, `hub.underused` and auto-fill silent. They are now in a note and in
  `deficit.by_node` (`reasons.waits_for_other_account`), and the deficit counts a
  task's model and effort too. See HUB.md, *Assignment*.
- **A late or renewed yes from GitHub counts and alerts as one in time
  (#319).** A maintainer whose board opened before GitHub answered, after a
  failed lookup, or with a no that later turned to yes had every earlier
  message of the private room counted as unread, in the hub's own counts too,
  and old mentions alerted as new, also by Web Push. Now a first look also
  keeps where it was, and such a room counts from there; what was there before
  the board opened is on "Needs you" without an alert (a question put aside for
  later that came back before too, and also when the connection ends before the
  rooms come or GitHub cannot be asked again then), and a question whose lead
  time ends, or that comes back, after that alerts once. So does an answer or
  approval reply to the maintainers or the login that came after the board
  opened, in public rooms too. A no now takes the private rooms and their
  counts from the open board at its next refresh or reconnect, as from a fresh
  snapshot; a contributor keeps the rooms they may read, and a failed lookup
  takes nothing. Accounts that looked before keep their counts. See HUB.md,
  *When GitHub is slow to say who you are*.
- **Pull requests an earlier version left open are repaired at start (#285).** When
  1.11.25 or older recovered a lost pull request that was merged or closed by
  then, it linked it to its task as open, for good: an operator could not waive
  the merged one, and a dead one blocked its issue. Now each start records the outcome from the
  webhook the hub has on record, once, with one `result.merged` or `result.closed`
  whose `recorded` points to that event, and closes the draft it published. GitHub
  is not asked, no event is changed and nothing is waived. A closing counts only
  while no record shows the pull request open or merged since, what the hub itself
  did there included (`item_reopen`, `item_merge`, a commit it pushed); without the
  webhook or the link on record, or where records disagree, nothing changes. A draft with a newer
  revision, a pending publication or live work is kept, and the lead told once.
  **On upgrade, an approved newer draft that only such a closed pull request blocked
  is published by the hub itself, where `autopublish` is on**: hold it
  (`draft_hold`) before the upgrade to keep it back. See HUB.md, *An older hub's
  link without its outcome*.
- **A silent correction no longer closes work reported partial (#309).** With no
  scope given, a writer whose report said `SCOPE: partial`, followed by an
  automatic round whose writer left the line out, was published as "Fixes #N"
  and closed unfinished work. Now a revision that says nothing of its scope
  keeps the draft's last report: partial stays "Part of #N" until a later
  writer says `SCOPE: fix` or the lead gives `scope: "fix"` after the report.
  The report is not a scope given, and a partial scope given still wins. Writers
  continuing such a draft are told to write `SCOPE: fix` when their revision
  resolves the whole issue: one that leaves the line out now leaves the issue
  open. A documentation-only or tests-only revision made under a partial scope
  given, withdrawn since, counts as partial work too. An unpublished revision
  an older hub, 1.11.25 included, left as a fix this way is refused at its
  first publication, saying why, with nothing written to GitHub: give a writer
  for a new revision. A pull request an earlier try opened is recorded as it
  is. The merge guard of #310 agrees: a fix carried to a writer after a partial
  report no longer stops the merge of the "Part of #N" pull request. See
  HUB.md, *Publishing*.
- **Clearer publication recovery (#335).** For older publications,
  `publish-unsettled` distinguishes a request with no clear answer from one
  the records do not show was sent. When every attempt provably stopped before
  requesting a pull request, including a recorded Git write denied for lack of
  permissions, the publication no longer waits as uncertain. A missing branch
  alone proves nothing. See HUB.md, *Upgrading*.
- **A later draft revision says on GitHub who reviewed it (#312).** The pull
  request's description names the review of the revision that opened it, and
  nothing named those since. For each later published revision with review
  verdicts, the commit records them and task numbers in plain text before the
  trailers, including the login when known: `Reviewed inside Kinetic at
  draft revision 3: review approve (LOGIN's agent, task 3016).` The
  description is not rewritten, no comment is posted, and reviewers are still
  no co-authors. Commits already pushed stay as they are, and a squash merge
  may drop the line from the base branch: look in the pull request's *Commits*
  tab. See HUB.md, *Who reviewed what is on GitHub*.
- **A late acknowledgement of a lead action says it ended (#336).** An action
  settled by a plan, a round or a deferral, or cleared by a node that became
  free, while its notice was in flight was refused as `No such active lead
  action`, like a mistyped id. Now `lead_actions {ack: id}` answers with
  `ack {id, state}` beside `actions`: `acknowledged`, or `ended` for an action
  on record as over, before this version and across restarts too. An `ended`
  answer records nothing and leaves a newer action for the same item
  unacknowledged; settling an action needs no acknowledgement. An id that is
  no lead action is still refused. See HUB.md, *Lead actions*.
- **A release no longer swallows a draft's changelog note (#332).** When a
  release renamed the heading a draft's note was under, or both added the same
  section, git and the hub merged the root `CHANGELOG.md` cleanly, with the
  note in released text or the section there twice. The hub now finds that by
  comparing the `#` and `##` headings, and gives the draft its usual round on
  the new base, which takes none of its writer rounds and is told to keep the
  base's text. A heading renamed for another reason costs such a round too.
- **What is published decides a merge (#332).** `pr_status` said a draft's
  pull request was ready, and auto-merge merged it, while the hub knew of a
  conflict or had a corrected revision still to publish. For draft pull requests the hub now tests
  what is at the pull request's head into the base as it is then:
  `pr_status` has a `base-conflict` blocker, and `item_merge` (with `force`
  too) and auto-merge refuse until the published head merges cleanly
  with the current base. When GitHub does not give what the check needs, nothing is
  merged. See HUB.md, *Pull request status*.
- **A writer can retire an obsolete migration line before the first publication
  (#343).** On Rayforce `dev` the first commit carries the `BREAKING CHANGE:`
  lines of every revision, and with `autopublish` on, a line a later revision
  had made wrong went out beside its replacement before a lead could correct it.
  Now a writer that continues an unpublished draft is told the earlier lines with
  their pins, and may end its report with `SUPERSEDES: <revision>:<index>@<sha256>
  BY: <n>`, naming the line and which of its own `BREAKING CHANGE:` lines replaces
  it. The review sees the exact notes that would ship, ahead of each proposal, and
  the publication of that revision applies it, recorded as
  `draft.breaking_corrected`. What an assignment has no room for, the agent reads
  whole, in pages of at most 16 KiB, with the new tool `migration_notes`; no node
  update is needed.
  Lines not named, credits and reports stay as they are, a lead's correction is
  never overwritten, and nothing published is rewritten. A proposal that does not
  hold refuses the first publication with nothing written: `draft_status` has the
  new blocker `supersession-invalid` with the pin, the reason and how to settle
  it. See HUB.md, *What a change breaks for users*.
- **Subtask prompts and acceptance criteria are no longer cut before they are
  given (#337).** A subtask's role and prompt were cut at 32 KiB without a
  word, so its last instructions could be missing, and each `ACCEPT` line at
  500 characters, even in the middle of an emoji. Now `task_spawn` refuses a
  role and prompt over 32,768 UTF-8 bytes together, with both sizes and the
  bytes to remove. **On upgrade, a subtask stored too long waits instead of
  running cut**, as does one whose role grew since: no attempt is used, and a
  `brief-too-large` lead action gives both sizes (`role_prompt`,
  `subtask_prompt`) and the step that helps. Criteria reach writers and
  reviews whole, or make the task wait. Of more than 20, the first 20 are used
  as before, and the prompt, the backlog's `why` and the evidence of a merged
  part (`accept_left_out`) say how many were left out. A report that quotes
  only the beginning of a long criterion no longer claims it, and
  `unclaimed_accept` marks a shortened one with ` […]`. No limit changed. See
  HUB.md, *Room for the instructions*.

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

## 1.11.24

- **A held draft's first publication no longer opens a pull request (#199).**
  After a first publication failed (a 502 at `POST pulls` or `POST git/refs`),
  a `draft_hold` didn't stop its retry timer or a restart from writing and
  opening the pull request. Now the timer and each start write nothing while
  the draft is held and count no try. A try reading GitHub when the hold is
  placed stops before its next write. A pull request an earlier try opened,
  its answer lost, is still recorded without writing. `draft_release`
  publishes the draft once (not one GitHub denied for the App's permissions,
  which waits for `draft_publish`). `task_republish` of a held draft's
  publication is now refused as held, as `draft_publish` is, before its tries
  are reset; before, it published through the hold. A `draft_publish` or
  `task_republish` whose try stopped on the hold is refused as held ("since
  this try started"), not answered with an error an earlier try stored
  (#218). A write already sent when the hold came is still answered with what
  it got: a new error (counted as a try) or its pull request. The hub's own
  publication on release, stopped so, records and says no failure. See
  HUB.md, The pipeline.

- **A restart no longer repeats a publication GitHub refused (#198).** A write
  GitHub denies the App ("Resource not accessible by integration", such as a
  workflow file without `workflows: write`) is sent once. The timer, a
  `draft_release` and a start don't send it again. The lead is told once, with
  `draft_publish` as the way to retry. A start tries once more only when
  GitHub is seen granting the App other permissions. A later revision refused
  over someone's unchanged commit on the branch no longer adds an event and a
  note at every start.

  Rate limits, 429s, 5xx errors and missing answers stay eligible, also when
  they hit the check of the work's base or the token request, with at most one
  write per start, even when the writer finished more than 24 hours ago. Other
  failures (another 403, a 422) get at most 5 automatic tries per revision,
  which a hold and a release do not reset; then `draft_status` shows
  `publish-refused` and the lead is told once. A publication whose tries an
  older hub used up is not sent again either: the first start after the upgrade
  tells the lead once, with `draft_publish` as the way on, or records the pull
  request if one of those tries had opened it. Refusals over someone's commit
  that an older hub recorded at every start do not count. A draft's first
  publication is no longer refused as too old by its writer's age unless the
  draft is held. Work that reached GitHub with its answer lost is recorded at
  the next start without writing again, also when the hub stopped during a
  retry of a denied publication. See HUB.md, Publication refused by GitHub.

- **The hub no longer re-runs a job no runner took once the required checks
  pass without it (#183).** On a draft's pull request, a GitHub Actions job
  that never got a runner was re-run, and people were asked to re-run it,
  even when the project's required checks (Rayforce's `ci-success`) already
  passed without it. A re-run removed that green check and put a ready pull
  request back into CI. Now the hub records the job as `not-run`, says once
  in the room that it didn't run, and asks nothing. The merge gate is
  unchanged: the pull request stays ready. `pr_status` `checks.not_run`,
  `pr.status` and auto-merge's note name the job, so no one takes it for
  tested. Without named required checks, or with one failing, the hub still
  re-runs the job twice and then asks. While a required check waits on the
  job's run, it does nothing yet.

  A cancelled or skipped check that a re-run of the same job replaced (same
  check suite) is ignored, as is a job that never started where a newer run
  of the same workflow, as GitHub's job and run records say, has it: one
  rule for failures, passes, a fix's head and a round's findings. A name
  alone never counts. A check that ran and failed always counts, as do a
  failed commit status and a suite that started nothing, also while other
  checks still run, while the hub waits on its re-run and after `not-run`:
  a workflow that failed to start (`startup_failure`) is the code's, and
  the head is not `verified` until GitHub shows it green. A job cancelled before it
  started, for a newer run or by a person, is `not-run` too, never re-run,
  and gets no fix round. After `not-run` or the "no runner" question, the
  hub keeps following the head: a new attempt is `verified`, closing the
  question, only once every job that had not run has a newer run of that
  job there (same check suite, or same workflow by GitHub's records; never
  an older check or another workflow's or app's check of the same name)
  that passed, and a failure that may be the code's gets the usual fix round;
  the reply also goes to a copy the lead put to a person. The same rule now
  holds for the hub's own re-run: a skipped new run or an unreadable head is
  never `verified`. The same jobs reported again, a project paused, or
  GitHub unreadable change nothing, for `rerun` as for `not-run`, and what
  was told then is not lost: a failed read is asked again once, a head
  GitHub still could not be read for is looked at again a few minutes
  later, and every kept head is looked at again when its project is
  resumed and when the hub starts. The hub re-runs a job only once per
  attempt, however often the old job is reported while the re-run waits;
  a job cancelled beside it is `not-run` once the re-run passes. Several
  jobs of one Actions run are re-run together (re-run failed jobs) only
  where GitHub's whole list of the run's latest attempt, read just before,
  lists each of them as itself and still failed, and nothing else would
  run; a job that list shows a newer attempt took the place of is not
  re-run by any call. Each attempt GitHub accepted counts toward the two,
  and the "no runner" question is asked once while it stands; only
  GitHub's "Resource not accessible" refusal is reported as a missing
  permission. A checks round given by hand while the hub reads GitHub is
  no longer overwritten by a re-run, and a fix's head that passes while
  GitHub cannot be read, or while the hub is down, is `verified` once it
  can be read. `verified` needs positive evidence at the head as GitHub
  shows it then, also when the hub starts or a project resumes: at least
  one check run or commit status, every status `success`, and no GitHub
  Actions suite unfinished, waiting for approval or failed to start. A
  head with nothing listed yet, a pending or failed status, or an Actions
  suite still queued is not `verified`; a fix's head that failed while the
  hub was down gets its question once it starts.
  Jobs not run that have since passed are dropped from `checks.not_run`. A checks round starts without the earlier head's
  not-run state. Another app's status during a re-run no longer drops
  `draft.ci` from `rerun`, so the later pass is `verified`.
  Auto-merge waits for the hub's work in hand on the checks, so its note
  names the jobs. A required aggregate that fails because a job did not run
  is still handled as the code's failure, as before, as are more than five
  failed checks at once; a question or re-run an earlier hub recorded names
  no jobs, so a later pass does not close such a question.

- **The hub rechecks delayed backlog questions before asking people (#208).**
  If an item changes while the hub reads the backlog, the hub skips that
  question without delaying the others. If the same question still needs an answer
  on the next check, there's no new wait. When a deferral expires during
  the scan, the hub checks again without waiting for another event.

- **A node draining for an automatic update no longer prompts the lead to
  repair task requirements (#216).** If only updating nodes could take the
  task, it waits as `node-updating`. Three hours after the last of those
  drains began, the hub reports `update-stalled` and wakes the lead once.
  Older nodes that don't report updates still count as ineligible when
  they offer no slots.

- **A late Claude background result no longer replaces a review with a
  short addendum (#219).** A note with the same verdict or none is added
  to the review. A less strict verdict is flagged but doesn't override the
  report; a stricter one still replaces it.

- The hub rechecks available slots and backlog items before asking the lead for work, skipping tasks that started during the scan. (#203)
- Recovery hints keep the latest assertion or compiler error visible even after repeated timeouts. (#204)
- Recovery hints are less likely to flag a passing check as failed when printed source or test names mention timeouts or errors. (#205)
- Recovery now labels recent check calls as “completion unknown” rather than suggesting they’re still pending. (#210)
- Scratch tests now create temporary files outside the checkout so interrupted runs don’t leave test files in the next task’s patch. (#200)
- Kinetic’s update, network, and toolchain tests now clean up their temporary directories after a run. (#201)

## 1.11.23

- **A conflict GitHub reports on a pull request's earlier head no longer
  starts a writer against a newer approved revision (#194).** Real conflicts
  still open exactly one writer.

## 1.11.22

- **A give on a pull request works at the head GitHub has, even before the
  push's webhook arrives (#186).** A lead's `item_give` or planned step could
  answer with a review of the previous head, or open new work there. The hub
  now compares heads before reusing or opening anything. A push it finds this
  way marks older results stale and fires the `pull_request.synchronize`
  rules, once, whether or not the webhook follows. A slow answer from GitHub
  never moves the head back.

  If GitHub reports another head with the same or no `updated_at`, the hub
  can't tell which is newer. It then refuses to reuse a finished result,
  naming both heads. Give the item again after the webhook arrives. A planned
  step refused this way stays refused, and what waits for it keeps waiting.
- **The lead can defer a decision that only it can take (#188).**
  `backlog_decide` with `defer` now accepts any item accounted
  `lead-decides`: a blocked stack tip, findings nobody disposed of, a triage
  without a plan, a writer that ended without a pull request, or a triage or
  review that failed. Before, all but what was left after a merged part were
  refused with "not in the backlog". `until` takes items or a time, at most a
  week. The item is `decided` meanwhile and leaves `lead_actions`; nothing is
  given. It comes back with a new notice when its time or what it waits for
  is over, and sooner on a person's word, a new head on its pull request or
  one it is stacked on, another reason, or a task that ran on it. `skip` is
  refused for these items, as is a decision on a pull request read at an
  older head. What is left after a merged part still takes both.
- **A planned read step no longer reuses an old result to report itself
  opened (#185).** If a review or verify was already done at the draft's
  revision or the pull request's head when its planned step came due, the
  hub marked the step `opened` with that older task. The step after it
  then ran as though a fresh review had happened. Now the hub opens
  nothing and marks the step `refused`, naming the task, its verdict and
  the revision or head. Steps planned after it stay planned, and the lead
  gets one private note. Only cancelling the refused step (`plan_cancel`)
  releases what waits for it, with the result that stands; planning the
  step again does not. For a fresh result at a new revision or head, plan
  it, link it (`blocks`) to each step that waited, check `plans`, then
  cancel the refused step. This applies to steps planned with a lead
  token; one planned with an operator token opens a new task, as an
  operator's `item_give` does. A direct `item_give` still answers
  `already`. A review still running when the step comes due is joined as
  before. Steps already recorded `opened` with an older task before this
  release are not repaired, nor are the steps they released.
- **The lead hears privately when a held or blocked draft can be tested
  with a sibling (#184).** `lead_actions` lists `pair-testable` for an
  approved revision that is not published (an open draft held or blocked,
  another pull request recorded as fixing the issue included, also while
  the hub's question to people about it is open, as long as `draft_status`
  still counts it, so not once waived or pinned as a consolidation source;
  or a newer revision behind its public pull request, only when held with
  `draft_hold`, not with `pr_hold` alone), when, after its last approving read started, another
  issue's draft of the project is published with the head the hub pushed,
  or a pull request linked to it by `blocks` with `pr_merged` merges (one
  `draft.behind` did not report). The two must share changed paths or have
  a `blocks` or `relates` link on the issue or pull request of either side
  (the evidence keeps at most 20 shared paths). The lead is told once per
  pair and change, in the private follow-ups note at a drain; nothing is
  given, held, released or published. A read that changes nothing, an ack,
  a restart or a redelivered merge webhook is no news, for
  `deferred-overlap` too, which a read on the published pull request used
  to tell again and which now skips a public head that moved. See HUB.md,
  Lead actions.
- **`lead_actions` keeps a refused planned step while steps on its item
  still wait for it (#189).** A planned step on an item hid every
  taskless action there, including the `plan-refused` of the step it
  waited for, so the lead saw nothing while the dependent stayed stuck.
  A later plan or top-level task of the same role also cleared the
  refusal, although only `plan_cancel` releases what waits. Now the
  refusal stays listed, under the same episode across restarts and with
  no further room note, while a planned step has a `blocks` edge from
  it; live work on the item still hides it until that work ends. Other
  reasons on a planned item stay hidden, and dispatch is unchanged.

## 1.11.21

- **The hub checks for rewritten history before publishing or merging
  Kinetic's issue proposals (#181).** If a rewrite or rollback removed a
  recorded base from the target branch, or the hub can't prove the base,
  it refuses first publication, later revisions, `item_merge` and auto-merge,
  even with `force`. Work that's simply behind the target can still go
  ahead. The hub keeps the work. After restoring the history, retry with
  `draft_publish` or `item_merge`.

  After a rewrite, review the commits before resuming merges. The hub checks
  only the bases Kinetic recorded. A merge into the proposal branch outside
  Kinetic (including GitHub's "Update branch") can still bring back removed
  commits. Merges outside the hub bypass the checks, and the target can
  change between the last check and the write. See HUB.md, Displaced history.

- **New tests cover races when publishing a draft revision (#180).** They
  check that a non-fast-forward refusal preserves a contributor's push,
  with or without an acknowledged commit, and that a newer revision during
  the last branch read stops the hub from updating the branch.

## 1.11.20

- **Auto-merge notices when checks recover (#173, #175).** If the hub's
  fresh check finds a blocker, the next change back to ready can trigger
  auto-merge at the same head. Before sending the merge request, the hub
  rechecks that auto-merge is on, the project is active and the pull
  request isn't held.

- **Operators can review a metadata-only commit on a draft branch (#171,
  #177).** The board shows the full commit message. An operator can record
  why they accept a single eligible commit with the same tree as the last
  published head. Acknowledgment doesn't publish. When the lead publishes
  the newer revision, the hub rechecks the commit just before updating the
  branch.

- **The auto-merge test waits for status checks after holding and releasing
  a pull request (#170).** This fixes an intermittent test failure.

## 1.11.19

- **A new agent gets its bearings after a disconnect.** An updated node puts
  the delivered patch state and journal line references for attempted checks,
  possible test counts and failure signals in the first prompt, even without a
  handoff note. Calls and results aren't paired across journal entries.
  The prompt can only summarize delivered history. It cannot recover unsent
  events or workspace changes.

- **Task context records its source.** The hub snapshots staleness and the
  relevant PR head or draft revisions when a task is selected as context.
  Reopened tasks no longer supply an earlier run's final report.

- **Backlog no longer asks for another review after approval at the same
  head (#160).** If the hub last checked a person’s pull request before a
  task finished, it shows `status-pending` until it refreshes the status
  from GitHub. The hub prioritizes these refreshes.

## 1.11.18

- **Kinetic main waits for both CI jobs (#161).** For pull requests into
  `RayforceDB/kinetic`’s `main`, readiness notifications and ordinary hub
  merges now wait for successful `Kinetic suite` and `Hub and node images build`
  runs on the current head, even before GitHub registers either job.

## 1.11.17

- **Correction writers get the draft’s instructions before they start (#158).**
  Automatic review and conflict rounds now include the lead’s constraints
  in the first assignment and on retries. A manual round also keeps the
  brief. To add a constraint, append it or edit around the generated block.
  Editing inside that block can carry old findings into later rounds.
  If the automatic correction would exceed 16 KiB, the hub alerts the lead
  instead of sending a shortened brief.

## 1.11.16

- **The lead gets a private reminder about deferred overlaps (#153).**
  At a drain, the hub flags a deferred item when every still-open issue
  it waits on has a published latest revision and no live work, and at
  least one publication in the same project touches a path in the
  deferred item's triage. The private follow-ups note lists shared paths
  for the lead to compare. The deferral stands; the hub dispatches no work.

- **The inherited-credit test waits for the retry POST (#155).** The
  test pauses the timer's retry while it checks that the original pull
  request is still open. This removes a timing race without changing
  publication behavior.

- **Full Rayforce `dev` publications preserve conventional subjects (#156).**
  When work resolves an issue in full, the commit subject and pull request
  title keep a recognized nonbreaking prefix such as `docs:` or `feat(repl):`
  instead of adding `fix:`. Partial work keeps its existing rules. Retries
  can reuse a branch pushed with the old subject format only if it matches
  the reconstructed proposal and passes the same checks.

## 1.11.15

- **Operators correct a blocked draft's migration notes on the board
  (#146).** An issue's room shows operators its draft's `BREAKING
  CHANGE:` lines by revision, with their pins, validity and the refusal
  the first publication waits on. An operator selects the earlier lines
  to retire and the valid line of the latest revision that stays,
  previews the notes before and after, and records the correction #138
  added, with the same checks and audit (`via: "board"`). A changed
  draft since the preview is refused as stale; the same correction again
  answers `already`. The lead gets a private note without the lines'
  text. Recording publishes nothing: `draft_status` now shows a refused
  first publication as the `publish-refused` blocker (not ready) until
  the lead retries it with `draft_publish`.

- **Writer prompts explain migration limits (#147).** Updated nodes tell writers
  to use the exact `BREAKING CHANGE:` prefix for at most three single-line
  migration notes, with at most 500 UTF-16 code units after each prefix.
  The prompt shows how to count the text and asks for a concrete migration
  only when something breaks. Existing invalid notes still need correction.

## 1.11.14

- **The board counts requests, not unread rooms (#142).** The tab title
  and installed app badge count entries in Needs you. With none, the
  count and favicon dot disappear. Unread messages still appear in
  navigation, and notification delivery is unchanged.
- **The hub checks for missed follow-ups when agents have nothing to
  take (#141).** This works by default, even with an empty backlog or
  other agents still working. A private `hub.reconcile` event on the
  capacity topic separates next steps from waits. `hub.idle` includes
  `lead_actions` counts (`open`, `new`). For previously unannounced
  follow-ups the hub sends at most one `@lead` note per project per
  check to `#lead/follow-ups/owner/repo`, readable only by the lead and
  operators. If the room is unsuitable, the hub skips the note rather
  than posting publicly. Reconnecting does not repeat the same notice.
  The lead still decides what to assign.

## 1.11.13

- **A bad or outdated migration line of an earlier draft revision can be
  corrected before the first publication (#138).** On Rayforce `dev` every
  publication carries the `BREAKING CHANGE:` lines of all the draft's writer
  reports, so one invalid line in an earlier revision (over 500 characters,
  `TBD`, empty) blocked the draft for good, and advice a later revision
  replaced shipped next to its replacement. The refused publication now names
  the line (revision, index, length, sha256), and `draft_status` lists each
  revision's lines by those pins (`revisions[].migration`, never their text).
  The lead or an operator corrects them with `draft_breaking {repo, number,
  revision, replaces: [{revision, index, digest}], text?, why}`: `text`
  replaces the lines with one strictly validated line; without it each line
  gives `superseded_by {revision, index, digest}`, a line that stays. Only
  metadata changes: reports, revisions, reviews, rounds, credit and scope
  stay, nothing goes to GitHub, and every later publication (first pull
  request, revision pushes, `draft_credit`, `draft_breaking`) reads the
  corrected notes. Refused with nothing recorded for another revision than
  the latest, a published draft, a publication whose commit is already
  prepared, a line or digest that does not match, or a retired line left
  without a successor; the same correction again answers `already`. Recorded
  as a private `draft.breaking_corrected`, the `action.draft_breaking` audit
  and a room note that names lines only by their pins. Uncorrected invalid
  lines fail as before. `draft_breaking` without `replaces` is unchanged.

## 1.11.12

- **Migration: partial scope for corrected legacy pull requests (#118).** An operator can
  record a corrected legacy PR as `part` with `task_scope_correct` by supplying
  its current or merged `head` and a `review` approving that head with RAN or
  CHECKED evidence after the last correction. A new push blocks the draft again
  until the new head is reviewed and recorded. The audit includes `head`,
  `review` and `mode`. Approval of a lead proposal fails if the head, corrections
  or review changed, even for an uncorrected legacy PR.
  After upgrading, the hub refuses approval of scope proposals still pending
  from 1.11.11 or earlier as stale. No scope changes. Ask the lead to submit
  a new proposal even if the PR has not changed.

- **Migration: nodes reject lossy workspace diffs (#131).** Upgrade each node
  to enable this protection. Nodes reject text diffs with invalid UTF-8, even
  in context or removed lines when editing or deleting an existing file.
  Convert the file to UTF-8 or mark it binary in `.gitattributes` so Git
  sends a binary patch. A refused final capture fails the attempt. A stop still
  yields; check the journal for unsaved edits and the last checkpoint sent.

- **Migration: the hub rejects incomplete hunk lines (#134).** The hub now
  refuses to publish a stored patch if its final added, removed or context
  line lacks a newline. Previously it supplied one. Git’s
  no-newline marker, binary patches and empty patches still work. This check
  cannot detect every cut between complete records.

- **Whole task patches can be read past the 200,000-character preview (#130).**
  `task_patch_read {id, digest?, offset?, limit?}` (operator and lead tokens,
  as `task_get`) returns a task's stored patch in pages of base64 bytes:
  each with the whole patch's byte length and `sha256:` digest (the
  `patch_sha` of `task.checkpoint` events), `next` and `eof`, and the `ref`,
  `base` and `relative_to` it applies to. Later pages need the digest and
  are refused once the patch changed; compacted patches, unknown tasks and
  bad ranges are refused too. It only reads. `task_get` and
  `kinetic://tasks/{id}` keep their preview. The digest covers the bytes
  the hub stores: it cannot recover bytes already changed
  by an older node before storage. HUB.md, Reading a whole patch, has the
  client steps.

## 1.11.11

- **The lead can see work that needs a decision even when the assignment queue is empty.** `lead_actions` lists stalled handoffs. Acknowledging an action records receipt without clearing the underlying blocker.
- **Dependencies can require success.** Use `task_success` for completed work or `pr_merged` with a target branch for a merge. A cancelled task or an unmerged pull request does not satisfy those conditions. A late review no longer erases a confirmed merge into the same branch.
- **The hub checks squash metadata before publishing Rayforce changes.** Partial work should reference the issue without closing it. Migration notes belong in the commit, not just the pull request description.
- **Operators can separately allow the lead to merge its own Kinetic pull requests.** `lead_merges_own_prs` defaults to off and applies only to RayforceDB/kinetic into main. The lead must supply the exact head SHA. Both CI jobs must pass and the pull request must be ready and clean. This does not enable automatic merges or self-approval.
- **Node attempts get separate temporary directories even without managed scratch.** Cleanup instructions restrict agents to their own files and verified child processes. Programs that write to absolute paths outside those directories still need their own isolation.
- **The board shows inherited prerequisites.** Readers can see which upstream items a plan waits for, subject to visibility checks.

- **Credit for a consolidation published without its sources (#116).** A
  consolidation the hub published before the lead named `supersedes` had no
  `draft.superseded`, so `draft_credit` had nothing to credit, and
  `draft_consolidate` and `draft_publish supersedes` apply only before the
  first publication. `draft_credit_sources {repo, number, head, sources:
  [{number, head}], why}` (the lead or an operator) records the Kinetic pull
  requests it carries at exact heads, checked against GitHub with the
  replacement's own head and the usual provenance checks. It writes nothing
  to GitHub and closes nothing. Reviews given after it are told the sources
  and must identify what matches at each exact source head in one approval.
  `draft_credit` rechecks the pins before updating the branch or recording
  an empty repair. It adds the missing trailers as
  one commit that changes no file, refused until such a review approved the
  published revision and as stale once any head moved. A selection that
  conflicts with one already credited is refused; repeats answer `already`.
- **Rayforce `dev` squash footer kept after repairs.** On Rayforce `dev`
  every commit Kinetic adds to a published pull request (`draft_credit`,
  `draft_breaking`, a revision) repeats the complete squash footer: the
  scope link, every `BREAKING CHANGE:` line and every writer. A revision
  after a `draft_credit` of a consolidation published by 1.11.6 or earlier
  (`draft.superseded` only) no longer drops that credit, and `draft_breaking`
  no longer leaves only its own line in the last paragraph.
- **Plan refusal reasons are now limited to operators and the lead.** Reasons
  can name private prerequisites even after their links are removed. Other
  board readers see a generic refusal status. New room notices omit the
  reason; existing notes and dispatch decisions are unchanged.

## 1.11.10

- **BREAKING CHANGE lines reach the commit.** A writer's report may end with
  `BREAKING CHANGE: <what changes and how to migrate>` (the node asks every
  writer for it); the hub writes it into the commit, where release notes and
  the merge queue read it. `draft_breaking {repo, number, text, why}` adds a
  missing one to a published pull request as a commit that changes no file,
  as `draft_credit` adds missing co-authors, so a missing trailer no longer
  needs a hold.
- **A pull request ready to merge does not stand unnoticed.** When one
  stands ready (checks pass, reviews approve, nothing holds it) for three
  hours while agents are free, the hub asks the lead to merge it or say what
  it waits for, and people after the lead's half hour.
- **A chain whose bottom conflicts is the lead's to decide.** The tip of
  Kinetic's stacked pull requests is ready against the link below it, and
  inner links wait for the tip, so a bottom link that conflicts with the
  project's branch (or fails its checks) waited for nobody. The tip is now
  `lead-decides`: a round on the bottom, or the chain folded into one pull
  request, and the hub asks about it.

## 1.11.9

- **A question is sent back, not dropped, and what you dismissed stays
  dismissed.** 1.11.8 brought back every question dismissed before it, so
  questions long settled returned to "Needs you". Those stay off now. A
  question has two ways off the list: Later (back in a day while nobody
  answers it) and Send back, which returns it to whoever asked it, to
  decide: the lead gets its own and the hub's back as a question for it, a
  working agent its own, a person theirs.
- **The lead's older messages show its avatar.** Messages a lead token sent
  before its GitHub login was set show that token's avatar now, as its newer
  ones do.
- **The lead has one face.** A rule's instructions to a task were sent as
  the lead's (`lead (rule checks-failed)`, with the K mark beside the lead's
  own avatar), and the hub's own changes as an operator's. Both are now the
  hub's (`from {name: hub, rule?}`), to agents and on the board; older ones
  show as the hub's too.
- **The hub's notes fold away in rooms.** On the board, the hub's own notes
  (rounds given, revisions pushed, jobs re-run, notes for the lead) next to
  each other fold into one quiet line, "What the hub did: N notes", opened
  with a click; people, the lead and agents read as a conversation. The
  hub's questions stay in the open, and nothing changes for the lead or
  agents, who get every note as before.

## 1.11.8

- **Jobs GitHub never ran are re-run, not given to agents.** When every
  failed check at a draft's pull request head is an Actions job no runner
  took (GitHub's "not acquired by Runner", a lost or shut-down runner, a job
  with no runner and no steps), the hub re-runs those jobs, at most twice per
  head, instead of a fix round that cannot help (`draft.rerun`, `ci.state:
  rerun`); a passing re-run is verified, a job that ran and failed gets the
  usual round. Where the App may not re-run jobs (it needs Actions: Read and
  write) or re-runs do not help, people are asked at once, saying so.
- **An answered checks question no longer holds the issue.** The backlog
  counted an issue whose checks round failed as waiting on people
  (`asked`) even after the lead or a person answered the question; it is
  now `decided`, with the answer, until the head changes. Answering `Give
  another round` gives the round.
- **A question put aside comes back.** Dismissing a question on "Needs you"
  (now Later) puts it aside for a day: while nobody answers it, it returns,
  marked as back, since someone still waits on it. Mentions and approvals
  dismissed stay off. When the lead asked it, the lead hears it was put aside
  unanswered.
- **An approved draft stuck behind another pull request's record is asked
  about.** An issue whose approved draft waits only on another Kinetic pull
  request recorded as its fix (backlog `fixed-elsewhere`) is asked about once
  agents are free, straight to people, with the answers the hub can carry
  out: publish the new fix (where the issue was reopened after that merge),
  record that pull request as partial work (a legacy one), or leave it. An
  operator's or maintainer's answer does it.
- **Questions in plain words.** The hub's questions to people (checks,
  holds, what waits on the lead, the above) say what happened, what is
  needed, and what each answer does, with no tool names; the lead's playbook
  and the `ask` tool ask the lead to write its own the same way.
- **A consolidation waits for its sources (#114).** The hub published a
  ready draft by itself without the pull requests it replaces, on
  `draft.ready`, on release from a hold and at start, so a consolidation
  could go out crediting only its own writers before the lead named
  `supersedes`. `draft_consolidate {repo, number, supersedes, why}` (the lead
  or an operator) marks an unpublished draft as a consolidation before
  review: each source is checked as publication checks it and its head is
  pinned; nothing is written to GitHub. The hub then never publishes the
  draft itself (`draft.ready` says `autopublish: false`), every task on it
  is told the sources and heads, only reviews given after the mark count
  (`consolidation-unreviewed` until one approves), and `draft_publish` must
  name exactly those sources, none moved, or it is refused with nothing
  written. Retries keep the sources and their credit; a source that moved
  after a failed first publication stops its retries (skipped as
  `consolidation`), and the refusals say the way on: a fix round for a new
  revision, marked and reviewed again. Marking again changes
  the selection and wants a fresh review. Unmarked drafts are published as
  before; published consolidations are `draft_credit`'s.
- **Test databases stay out of the checkout.** `KINETIC_RDB_TEST_DIR` must
  be an absolute directory (`KINETIC_RDB_TEST_DIR=$(mktemp -d) bun test`): a
  relative one, such as `1` set as if it were a switch, is refused before
  anything is created, where it used to put every test database under the
  working directory. Under `bun test` the run's databases are removed when
  the tests end, including those a test left open and those of children it
  stopped with a signal, and `.gitignore` ignores `rdb-*/`. Production
  storage is unchanged.

## 1.11.7

- **A held merge no longer stops the work that settles it.** `pr_hold`
  stopped only the merge on paper, but the backlog took a held pull request,
  and the issue of a draft whose pull request was held, out of the work
  entirely: no checks, conflict or findings round, no review. A hold that
  waited for "a correction, a fresh review and green checks" waited for
  ever, and agents sat idle beside it. Now a held merge stops the merge
  only; `draft_hold` still keeps a draft from being published and from
  rounds of its own.
- **The hub asks about what waits on someone while agents are free.** An
  item only the lead takes further (a writer that ended without a pull
  request, a person's change request, findings nobody disposed of) is asked
  about in its room once agents are free and it waited 30 minutes; a hold
  that stood for a day is asked about with `Release it` or `Keep it held`.
  The lead is asked first; what it leaves goes to the operators' and
  maintainers' "Needs you".
- **Agents and work.** The Projects page shows the operators how many
  agents are free and running, the next steps of every project, and every
  other open item grouped by whom it waits on (people, the lead, work in
  flight, nothing to do), with why (`hub.backlog`).
- **Drafts behind a merge.** When a pull request merged into the default
  branch changes files an open draft changes too, the hub tells the lead in
  the draft's room, once per merge, so it checks the draft against the new
  base. Nothing is rewritten by itself (`draft.behind`).
- **A consolidation credits the work it replaces.** A draft published with
  `supersedes` credited only its own writers, so RayforceDB/rayforce#3032,
  #3033 and #3034 dropped the writers of the pull requests they replaced,
  and the merge queue takes the commit message (#110). Its commit now
  carries, after the draft's writers, the `Co-authored-by` trailers of the
  replaced pull requests' commits, once per account, read from GitHub and
  verified first: each commit written by Kinetic's App and verified by
  GitHub, each trailer's login and account those of an attempt on the hub;
  anything else (or a commit list GitHub does not give whole) refuses the
  publication, naming the commit, with nothing written. The replaced list
  is kept with the publication, so a first publication that failed and is
  retried (by its timer, `draft_publish` again or a restart) still opens
  its one pull request and closes the replaced ones, where it used to be
  skipped as `fixed-elsewhere`.
- **`draft_credit` repairs a consolidation already published.** The lead or
  an operator adds the missing trailers to its open pull request as one
  commit that changes no file and closes nothing, on the head Kinetic last
  wrote: audited (`action.draft_credit`, `draft.credited`), refused as
  stale when the pull request moved, closed or merged, and `already` when
  run again, even after a lost answer. Its checks run again at the new head
  before automerge merges it.

## 1.11.6

- **A pull request that changes code can be recorded as partial work.** A
  legacy pull request whose patch changes code was refused by
  `task_scope_correct` even when a person confirmed it does only part of
  what the issue asks. It is now recorded as `part` when an operator
  records it or approves the lead's proposal; `tests`, `docs` and
  `docs-tests` still need a patch that touches only those.
- **The lead's status no longer carries what the provider said.** The hub
  keeps and shows only why in a few words and when the lead tries again: a
  provider's error text may name an account or part of a key, so it is
  dropped (kinetic-brain 1.16.1 no longer sends it).
- **A reopened issue's new draft can be published.** When an issue was
  reopened after Kinetic's pull request fixing it merged (a new goal, as
  RayforceDB/rayforce#3029 after #3030 documented the old answer), the new
  reviewed draft was blocked for good as `fixed-elsewhere`. An operator now
  waives that one merged pull request for that draft with
  `draft_waive {task, pull_url, why}` (from the lead, a proposal the
  operators approve), once the hub recorded the issue's reopen after the
  merge: a private `draft.waived`, an `action.draft_waive` audit and a note
  in the issue's room, in one write; the merged pull request's record and
  GitHub stay as they are. It holds across the draft's revisions until the
  issue is closed or reopened again, and waives nothing else: open fixes,
  other fixing pull requests (Kinetic's or on GitHub's timeline), holds,
  verdicts, running writers and approvals given before the reopen keep
  `draft_status` not ready and `draft_publish` refused. The publication and
  its retries check the waiver again.

## 1.11.5

- **Notifications.** The board's tab shows how many things are for you in
  its title, with a dot on its icon, and the bell beside your avatar turns
  on the system's notifications: the lead's reply, a mention, a question or
  an approval for you, the lead's model failing. You hear of them while the
  board is in another tab, and a click opens the room. The lead's replies
  in your conversation with it now count as unread.
- **Notifications with no board open, on a phone too (Web Push).** Add the
  board to an iPhone's Home Screen (Share, Add to Home Screen; iOS 16.4 and
  later), open it from there and turn on the bell: the hub itself sends
  what is for you, even when the app is closed, and its icon shows the
  count. Desktop browsers get the same with the tab closed. The hub signs
  them with its own key and sends them only to the browsers' push services.
- **When the lead's model fails, you see why.** The lead's kit
  (kinetic-brain 1.16.0) reads its body's journal and tells the hub when its
  model's provider fails (a usage or rate limit, a refused key, an outage)
  and when it answers again (`lead.status`). The conversation with the lead
  and the state under your message say the lead cannot answer now, why, and
  when it tries next, instead of "Waiting for the lead".

## 1.11.4

- **The lead proposes scope corrections.** A legacy pull request a person
  confirmed is partial work used to need an operator's token to record
  (`task_scope_correct`): a lead that found one could only ask, and the
  operator's "yes" changed nothing. From the lead it is now a proposal on
  the operators' "Needs you"; approve records it, as theirs.
- **"After #10 merges" means merges.** A planned step that waits for a
  pull request no longer goes when the pull request is closed without
  merging: it is kept refused and the lead is told.
- **The lead posts in settled rooms.** Its notes there stay history (the
  room stays settled); only agents of ended work are kept out.

## 1.11.3

- **The board loads what it shows, not everything.** Every page used to
  load the whole board first: the week's 1000 task cards, every room with
  its last messages and what waits on you, 730 KB built in 1.3 s on prod
  for an operator, before showing even the conversation with the lead. The
  snapshot is now who you are, the navigation's counts, the live rooms and
  what waits on you (31 KB, under 0.1 s on a copy of prod); each view asks
  for its own task cards (`work.list`) and rooms (`rooms.list`), and keeps
  them current from events.
- **Rooms are read by column.** A room's messages are kept in a table of
  their own as they are written (`message`: room, time, kind, sender, task,
  reply, mentions), so unread counts, "Needs you" (270 ms to 14 ms),
  approvals and a room's messages filter columns instead of parsing every
  message's JSON from the event log. A hub copies its existing messages
  once as it starts.

## 1.11.2

- **What became of your message reads at a glance.** Under it: chips for
  where it went (the lead with its avatar, or the agents) and its state in
  its own colour: waiting for the lead, the lead at work (a pulsing dot, the
  tool it uses and when), delivered or read by agents, answered, or the
  lead not connected.
- **The board loads in a fraction of the time over a slow link.** The hub
  sent the board's script (470 KB), style (200 KB) and snapshot (over
  700 KB) whole, and again every five minutes, when the proxy in front of
  it does not compress (the one-command install's Caddy does; a hand-made
  nginx often does not). The hub now compresses them itself: the script and
  style once, with brotli or gzip (470 KB to 120 KB), with an ETag, so a
  board loaded before gets 304 and nothing more, and every bus message with
  WebSocket's permessage-deflate.

## 1.11.1

- **Pictures in messages.** Paste, drop or pick a picture in a message on
  the board: the hub keeps it as it came (PNG, JPEG, GIF, WebP, up to 10 MB,
  in its database's files and its backups) and the board shows it at its own
  size up to the column's width, and whole on a click.
- **You see the lead at work.** Under your message for the lead the board
  says whether the lead is at work since (its tool calls, as they happen),
  waiting for it, or not connected, until it answers; the lead's next word
  in the room counts as its answer. With kinetic-brain 1.14.1 a person's
  message wakes the lead within seconds (RayforceDB/teneral-kits#62).
- **Sending no longer hides your message.** After you send, the room shows
  your message above the composer, which sticks to the bottom of the screen;
  it used to scroll the last message behind it.
- **The Nodes page no longer says there are none while it loads.** Before
  the hub's first snapshot it showed zero nodes and asked to sign in; it
  now says it is loading, and asks for the nodes the moment the snapshot
  comes, not on the next quarter-second poll.

## 1.11.0

The lead's tools for the work graph, planned steps and decisions are in
kinetic-brain 1.14.0 (RayforceDB/teneral-kits#61); with an older kit the
lead reads decisions in its playbook and people's conversations wake it.

- **Planned steps in the work graph.** The lead keeps the next steps in the
  graph instead of in its head: `item_plan` keeps an `item_give` as the
  vertex `plan:N`, after items, tasks or other steps, and the hub gives it
  (through `item_give`, with all its checks) once nothing it waits for is
  open; a step is done when the task it opened is done, so steps chain. A
  step whose item closes is cancelled; one refused when due is kept with
  why and the lead is told. The backlog accounts for such an item as
  `planned`; `plans`, `plan_cancel` and `graph` show and change them, and
  an item's room on the board shows its planned steps.
- **The lead is always there to talk to.** Each signed-in person has their
  own conversation with the lead (the board's "The lead", `/lead`; the room
  `#lead/LOGIN`), private to them, the lead and the operators: whatever they
  write there goes to the lead, which answers there, gives work, asks people
  and holds merges for them. "Agents & people" shows the lead, whether it
  listens, and a way to talk with it.
- **Decisions are recorded and kept.** A message of kind Decision, or a
  `DECISION:` line in the lead's message, records what was settled. They
  show beside the conversation with the lead, and the lead's playbook lists
  the newest, so they stand across its restarts until a newer one says
  otherwise (`decisions` over MCP, `decisions.list` on the bus).
- **SQLite is gone.** The importer of a hub's or a node's database from
  before 1.10 (`hub.db`, `node.db`), the SQLite schema and its migrations,
  and the SQLite backup are removed. A hub or a node beside such a file with
  no Rayforce database made from it does not start, and says to run 1.10.2 on
  it once, which imports it. **Upgrade a hub or a node from before 1.10
  through 1.10.2.** After an update, the hub's updater removes what a hub
  before 1.10 left: `hub.db`, its `-wal` and `-shm`, and the `*.db` backups.
- **Findings of a role that no longer exists are carried to review, and
  only an explicit disposition clears them** (#106). Since 1.10.1 any
  approval at the current head by a role that exists, ended after a
  retired role's change request, took it over, whether or not it looked at
  it (RayforceDB/rayforce#2995: a review told to check five empty files
  cleared a `design-review` finding); and `review` could not be given for
  it once a review had finished at that head (`already`), while the
  retired role itself was refused (RayforceDB/rayforce#2905). Now a retired
  role's change request is carried to `review` (pr_status `carried`;
  `findings-unresolved` keeps the original task ids) and stands until a
  result of `review` at this head writes `DISPOSITION: <task>
  addressed|obsolete` for it; `outstanding`, no line, the template
  repeated back (or quoted in a code fence), or a disposition at an older
  head keeps it. `item_give review` then opens a new review with the
  source tasks as context and asks for a disposition of each, even after
  a review at this head; a review already running, or one a rule opens at
  a new head, is handed the same; `item_give` of the retired role names
  `review` and the tasks; the backlog's step is that review. Each
  disposition is recorded as a `task.dispositions` event (`counts` false
  for a role the findings are not carried to); the source tasks are not
  touched. Once a review at this head was asked about a finding and left it
  standing, no further review is opened there (auto-fill opened one after
  another): `outstanding` makes the backlog's step a round from the
  findings, saying nothing makes it the lead's, and `item_give review`
  answers `already` until a new head. Roles that exist work as before.
  Open pull requests the 1.10.1 rule cleared are blocked again until a
  review disposes of each finding.

## 1.10.2

- **A pull request held by the lead wakes it when only the hold stands.**
  The lead held RayforceDB/rayforce#3014 until its checks passed; they went
  green, but a `pr.status` that is not ready to merge (the hold is a
  blocker) does not wake the lead, and it stood for two and a half hours.
  When the lead's hold is all that stands, the rest gone while it held, the
  hub now writes to the lead in the pull request's room: release it and
  merge, or say what it still waits for.
- **A command beside a running node no longer hangs, and the node's
  database checkpoints.** `kinetic status` (and every command beside a
  running node) waited for good once the node's tables ran to megabytes:
  the control socket wrote them in one write and lost the rest. It now
  waits for the socket to drain. The node's database never checkpointed,
  so its log grew for good and every start applied all of it; it now
  checkpoints every 20,000 changes, as the hub does.
- **The stepping stone from before 1.10.** 1.10.2 is the last release that
  imports a hub's or a node's SQLite database (`hub.db`, `node.db`); the
  next does not. Upgrade a hub or a node from before 1.10 through it.
- Release images copy Rayforce's libraries the release built natively
  instead of compiling Rayforce in the image (arm64 under QEMU took most of
  a release's time); a plain `docker build` still builds it from source.

## 1.10.1

- **A new head brings back a pull request the lead skipped.** The step of a
  pull request began at its head commit's date, so a commit made before the
  lead's `skip` (or a deferral) and pushed after it left the decision
  standing, and the pull request out of the lead's backlog
  (RayforceDB/rayforce#3021). It now begins no earlier than the push the hub
  saw.
- **Only who decides answers the hub's questions about a draft** (#105).
  Anyone who reads an item's room, an agent on it too, could answer *Try
  again* or *Leave it*, and the first answer stood for good. Now the lead,
  an operator or a maintainer of the project decides, and the lead's `ask
  {passes}` puts such a question to nobody else. An agent's question the
  lead passed on is also the named person's. Any other reply decides
  nothing (`undecided`) and leaves the question on "Needs you". The latest
  answer counts. The same holds for the question about writer rounds,
  which such a reply took off every list without granting one. Once a
  question is answered, the copies the lead passed on close too.
- Every open draft is checked against its base when a pull request merges
  and as the hub starts, not the oldest 50 and 100.
- **A question nobody waits on leaves "Needs you", and a room shows what
  waits on you.** An agent's (or the lead's, or the hub's) question for a
  task stayed on the list after the task ended, though the work had gone
  on without the answer (RayforceDB/rayforce#2729). It now leaves the list
  and stays in its room marked "unanswered · its task ended"; a person's
  question stays until answered. In an item's room the board shows
  "Waiting on you here" above the topics, with Show and Answer, and marks
  and opens the topics that hold it, instead of leaving the question in a
  folded topic.
- **Findings of a role that no longer exists no longer block a merge for
  good.** A role that asked for changes at an earlier head kept the pull
  request from merging (`findings-unresolved`) until a result of that same
  role approved, so when the role was removed (RayforceDB/rayforce#2995:
  `design-review`) nothing could ever answer it and the lead had to ask the
  operators. Now an approval at the current head, ended after those
  findings, by a role that reads and exists takes them over, and the
  blocker says so; while the role exists only it answers its findings.
- **How the lead withdraws its own question is said where it posts.** The
  lead's plain reply under its own question ("no action needed, I placed
  the hold myself") is more context, so the question stayed on the
  operators' "Needs you". `room_post` and HUB.md now say it: answer it
  yourself (`kind: answer`, `reply_to` it) to withdraw it or say it is
  settled.

- **A draft blocked by another fix says so, and a confirmed partial legacy
  pull request can be corrected.** `draft_status` answered `ready: true`
  for a draft whose publication was then refused as `fixed-elsewhere`,
  because another Kinetic pull request on the issue, often one opened
  before scopes existed (no stored scope, so taken as a fix), already
  fixed it, and the refusal named only one of several. `draft_status` now
  lists one `fixed-elsewhere` blocker for each such pull request (task,
  pull request, open or merged, scope `fix` or `legacy`) from the same
  check the publication makes, which stays and names every one: its
  `publish_error` and `task.publish_skipped` detail keep the whole list
  rather than the first 300 characters. A draft's own publishing task is
  never listed as a blocker of the draft. `draft_publish` with `supersedes`
  is not blocked by the open pull requests it replaces, only by the others.
  `task_scope_correct {task, pull_url, scope, why}` (operator tokens only)
  records a legacy pull request a person confirmed is partial work as
  `tests`, `docs`, `docs-tests` or `part`: a compare-and-set on a null
  scope and the named pull request, refused for a stored scope, a patch
  that reads as a fix, a closed pull request, one with pushed
  corrections or one a writer is still working on, with a private
  `task.scope_corrected`, an audit and a note
  in the issue's room in the same write. Nothing goes to GitHub; real
  fixes keep blocking until they are gone, and nothing forces a
  publication.

## 1.10.0

- **The hub and the node keep their data in Rayforce, not SQLite.**
  [Rayforce](https://github.com/RayforceDB/rayforce) runs inside each process
  (a shared library built from the release `rayforce.json` pins; the images
  build it, and a release carries it beside the hub binaries as
  `librayforce-linux-x64.so` and `-arm64.so`). Tables are mapped from a
  generation on disk, so the hub starts in milliseconds; every change is a
  record of an append-only log synced before it answers; the event log is kept
  by day. A hub killed at any moment opens with exactly what it committed.
- **Nothing to do to move.** The first start imports the hub's `hub.db` into
  `hub.rdb` and the node's `~/.kinetic/node.db` into `node.rdb`, and leaves the
  SQLite files as they were, so the release before still runs on them. The
  updater backs up whichever database the running hub has and gives it back
  when a release fails, removing a half-made import with it.
- **One process writes a database.** `kinetic-hub` commands go through the
  running hub (a socket in the database's directory) and open the database
  themselves only when it is stopped; `kinetic` commands beside a running node
  work on a copy it hands over and hand their changes back. `kinetic-hub
  backup DIR` writes a directory, a database of its own.
- **The work graph.** The lead and operators draw edges between items and
  tasks of any project (`link`, `unlink`): `blocks`, `part-of`, `fixes`,
  `supersedes`, `duplicates`, `relates`. An item an open item or a live task
  blocks gets no work and is accounted for as `blocked` until it closes; a
  cycle of `blocks` edges is refused. `graph` shows an item's or a task's
  neighbourhood, with the edges the hub's own records say. Rayforce's Datalog
  works out what is held back.
- **Journal compaction goes in batches**, at most once an hour.

## 1.9.0

- **A draft is brought up to its base by a round that can succeed.** Its base
  commit was fixed when the draft began: a round told to merge the current
  base made a patch against the old commit that carried the base's own
  changes, and so conflicted again. Now the hub merges the revision into the
  newer commit itself, marks the conflicts, and the round starts there; the
  draft's base moves with its revision, and on its pull request the revision
  is a merge commit. A round that made no revision is asked about once (try
  again, or leave it), the lead first. Nodes need no update.
- **A conflict is what a three-way merge says.** The hub compared a patch to
  the moved base line by line at fixed places, so any change above it in a
  file counted as a conflict.
- **Such rounds take none of the draft's writer rounds, and nobody is asked
  for them.** Those given before are no longer counted, and the questions
  about them are withdrawn as the hub starts.
- **Questions to `@operators` and `@maintainers` are the lead's first.**
  While a lead listens, an agent's question to them and the hub's about
  rounds and checks go to the lead, and are on "Needs you" only after 30
  minutes without an answer (`KINETIC_HUB_LEAD_WAIT`), or when the lead puts
  them to a person: `ask` has `passes`, the question it passes on, and the
  person's answer answers both. A question to someone by name is theirs at
  once. A lead's plain reply to a question that came to it first is its
  answer; what it says under a person's leaves that open (before, any reply
  took a question off every list).
- A patch that stops short of a file's end no longer adds a newline there.
- **The lead may grant writer rounds**, as many again as a draft's budget;
  past them people decide. The question offers *One more round* and *No more
  rounds*; before, any answer granted one. It leaves every list when the
  draft closes.

## 1.8.3

- `draft_publish {supersedes: [N, ...]}`: a consolidation's first
  publication names Kinetic's own open pull requests in the same repository
  whose work it carries. They no longer block it as the issue's pull
  request (one issue, one pull request), and after it opens the hub closes
  each with a comment linking the new one (`draft.superseded {closed,
  failed}`). Anything that is not Kinetic's own, or not open, is refused.

## 1.8.2

- Kinetic's own pull request turned into a draft on GitHub (how holds were
  made before `pr_hold`) is the lead's to decide, `lead-decides` in the
  backlog, instead of waiting as someone else's unfinished draft for ever:
  mark it ready for review so the pipeline finishes it, fold it into a
  consolidation, or close it as superseded. People's drafts still wait for
  their authors.

## 1.8.1

- **Every open item of an active project is accounted for.** `backlog`
  lists the items with a next step, as before, and now accounts for every
  other open issue and pull request with a named reason and a line of
  detail: in flight, held, asked, out of rounds, decided by the lead, a
  GitHub draft, a draft's pull request, an inner link of a chain (with its
  tip), an issue one of Kinetic's open pull requests fixes, ready to merge
  or to publish, waiting on what is not agents' work (pending checks, a
  required approval, a dependency), reviewed at its head, the lead's
  account's own, a bot's, its status still being read, the rule or the role
  off, or the lead's to decide. `backlog {accounted: true}` lists them (at
  most 200); `accounted_counts` and `capacity` give the counts; `excluded`
  stays for compatibility. Before, Kinetic's pull requests waiting for a
  person's approval or their checks, people's reviewed pull requests and
  issues worked before the catalog were simply missing.
- **Issues worked before the catalog get a triage.** An open issue Kinetic
  worked on only with review, audit, benchmark and the like, never with a
  triage that gave `PATHS` or `ACCEPT`, and that no open Kinetic pull
  request fixes, is a `triage` entry ("worked before the catalog: last
  audit-memory on 2026-09-20; no triage with acceptance criteria"), which
  auto-fill gives. A triage without `PATHS` or `ACCEPT`, a writer after
  triage with no pull request open, or a triage that ended without a result
  is the lead's to decide.
- **People's pull requests get their courtesy review at their head.** A
  person's pull request Kinetic worked on before (opened before
  `people-pr-review`, or pushed to since) with no Kinetic review at its
  current head is a `review` entry (`courtesy: true`), like an untouched
  one; auto-fill gives both where `people-pr-review` is on, and the review
  is posted as the project's `review_delivery` says. One reviewed at its
  head is accounted as `reviewed`, the lead's account's as `own`.
- **Pull request statuses are read in bounded passes.** The backlog reads at
  most ten pull requests' `pr_status` from GitHub per pass, those never read
  first; the rest are `status-pending` until a coming pass reads them.
- **The board's project page has a Backlog panel** for the project's
  maintainers and the operators: each next step with why, and why every
  other open item waits (bus method `project.backlog {repo}`).

## 1.8.0

- **What free agents do next is the lead's to choose again, and the hub
  keeps asking until it has.** While agents are free and the backlog has
  entries they may take, `hub.underused` asks the lead (`ask`) for all of
  them at once, and asks again after 10, 20, 40 and then every 60 minutes.
  An entry is answered by giving it, by `ask`, or with the new tool
  `backlog_decide`: `defer` until items or a time, or `skip`. The hub keeps
  the answer and brings the entry back when what it waited for is over, or
  when a person speaks on it; `backlog` lists what was decided. Before, the
  hub told each entry once and filled free agents itself, so a lead that put
  something off was not reminded and one that waited had nothing to wake it.
- **Auto-fill is the net, not the way of work.** It takes routine entries
  only after the lead left them unanswered for 30 minutes
  (`KINETIC_HUB_LEAD_WAIT`, `0` for at once), or when there is no lead. The
  steps that finish Kinetic's own pull requests (since 1.7.3) wait for nobody.
- `ask` makes the room of an item no task has touched yet.
- Auto-fill no longer stalls when ten entries only the lead may give come
  first in the backlog: they do not hold the slots of those it may open.
- Schema version 31 adds `backlog_turn`.

## 1.7.3

- **Overlaps hold work back only against a live writer.** An open draft
  with no writer no longer keeps auto-fill from a triaged fix that touches
  the same files: both proceed, and the second to land gets a conflict
  round from the pipeline. `overlaps` stay in backlog entries, `draft_status`,
  `capacity` and `item_give` as information, each now with `live` (a writer
  works on that item now); auto-fill skips (`not_autofilled: overlaps`)
  only live ones.
- **Kinetic's own pull requests are in the backlog.** Each open pull
  request the App opened (a draft's, or one from before drafts), not held
  and with nothing running on it or its issue, is listed with the step
  `pr_status` calls for: a `round` from `conflict`, `checks` or `findings`
  (Kinetic's reviews asked for changes), or a `review` its head lacks (from
  before drafts: any Kinetic review there). Ready to merge is no entry. A
  chain of pull requests stacked on each other is listed by its tip, its
  `why` naming what it stacks on. Auto-fill opens these steps within free
  slots: before drafts a round is a `fix` on the pull request whose result
  is pushed as a correction (one per head, at most the draft rounds'
  budget); on a draft, a writer on its issue. Each round follows its
  built-in rule's switch (`checks-failed`, `draft-conflict`,
  `draft-changes`, for the project or the hub): where it is off the round
  stays listed for the lead, `not_autofilled: rule-off`.

Also in this release, from 1.7.1 and 1.7.2, which were tagged but never
published (their CHANGELOG sections were missing):

- **Needs you shows what needs you.** An agent's or the lead's note that
  only mentions someone (`@login`, `@operators`, `@maintainers`) is
  information: it is new in its room but no longer in Needs you, in the
  unread count, or keeping a room awake. Their questions (`kind: question`,
  or a message with options to pick) and approval requests still are, and
  so is any mention by a person.
- **Operators see questions to the maintainers** in Needs you and the
  unread count; before, an operator who was not a maintainer of the
  repository never saw them, while each one held its item back from the
  backlog. A question dismissed from Needs you no longer holds its item
  back.
- Board: rooms are named by repository and number (`kinetic#54`), so a
  narrow list keeps the number; the sidebar's recent rooms show the item's
  title after it and the full name on hover.

## 1.7.0

- The hub image copies `rules/` (the built-in rule catalog); a test now
  checks that every top-level directory the hub imports from is copied into
  the image.

- **The built-in pipeline: mechanical steps no longer wait for the lead.**
  Kinetic ships a rule catalog (`rules/*.json`, embedded in the hub like the
  role catalog) and installs it hub-wide on start, marked built in
  (`rule_list` `builtin`): `draft-review` (a review on every new draft
  revision), `draft-changes` (when a required review asks for changes on
  the current revision and none still runs there, the next `fix` round,
  with those reviews as context), `draft-conflict` (when a draft no longer
  applies to its base branch's head, or its pull request conflicts, a `fix`
  round to bring it up to that base, once per base head), `checks-failed`
  (one `fix` round per red head of a draft's pull request) and
  `people-pr-review` (a review of every pull request a person opens, once;
  a courtesy review, not a merge gate: built-in rules add no required role
  to `pr_status`). The
  new triggers `draft.changes` and `draft.conflict` are available to any
  rule. Rounds never open while anything runs on the item, on a held draft,
  in a paused project, past the writer rounds (people are asked, as before)
  or while a question to people waits in the item's room. Auto-fill keeps
  triage and fix after triage; nothing is duplicated.
- **The hub publishes ready drafts itself.** On `draft.ready` (every required
  review approved the current revision) the hub runs `draft_publish` with
  why "every required review approved revision N: review (task T)", and
  pushes later revisions the same way; `action.autopublish` records it (with
  `error` and a note to `@lead` when GitHub refuses). `draft.ready` carries
  `autopublish: true` exactly when the hub will publish that revision, so a
  lead need not wake for it. A draft whose rules require no review is never
  published by the hub. New `draft_hold {repo, number, why}` and
  `draft_release` hold a draft (a `held` blocker in `draft_status`;
  `draft_publish` refuses it; no automatic writer opens on it).
- **Reviews of people's pull requests reach them.** A read role's result on
  a person's pull request (not the App's, not a bot's) is posted as one
  pull request review from the App, marked as Kinetic's automated review,
  with the verdict and the report: `COMMENT`, or `REQUEST_CHANGES` where the
  project sets `review_delivery: request_changes`. Once per head (the hub
  keeps `review_post`, and finds a review it posted before by a marker in
  its body); event `review.delivered`.
- **Auto-merge, per project, off by default.** `automerge: kinetic`: a
  Kinetic pull request (the App's, from a `kinetic/task-N` branch) whose
  `pr_status` is `ready_to_merge` (no blockers, not held) is merged by the
  hub at the head it checked, recorded as `action.automerge`. People's pull
  requests are never merged by the hub.
- **The lead never merges its own pull requests.** A lead token's
  `item_merge`, `item_review {event: APPROVE}` and `item_close` are refused
  on a pull request opened by the token's GitHub login (`token_github`),
  and, unless the project sets `lead_merges_people_prs: on`, on any pull
  request the Kinetic App did not open. Operators and people are unaffected.
- **Briefs without context are flagged.** `item_give` and `task_instruct`
  answer with a note when the item already has earlier tasks (on it, its
  draft or its draft's pull request) and `context` is empty, and when the
  instructions are under 25 words. Warnings only.
- **Settings.** `project_set {repo, autopublish?, automerge?,
  review_delivery?, lead_merges_people_prs?, rules?: {NAME: on|off}}`
  (operators), `rule_switch {name, on, project?}` for the hub; `kinetic-hub
  project show|autopublish|automerge|reviews|lead-merges|rule ...` and
  `kinetic-hub rule on|off NAME [--project=...]`; a Pipeline panel on a
  project's page on the board (operators change it, maintainers read it;
  bus methods `project.settings` and `project.configure`). Hub-wide
  `KINETIC_HUB_AUTOPUBLISH` (on). Schema version 30 adds `rule.builtin`,
  `project_setting` and `review_post`.
- **The lead's playbook** says what the hub now does by itself: the lead
  writes and pushes no code (conflicts and fixes are rounds for executors),
  does not hand-publish what the hub publishes, holds with `pr_hold` and
  `draft_hold`, and spends its attention on the exceptions the hub reports.

### Upgrading

After the upgrade, without any change to your configuration:

- every project gets the five built-in rules. A hub-wide rule you already
  have under one of their names is kept as yours (an override); rules of
  other names keep firing beside them, and the hub never opens the same
  work twice. Turn one off for a project with `project_set {repo, rules:
  {NAME: "off"}}` or `kinetic-hub project rule OWNER/NAME NAME off`, for the
  hub with `kinetic-hub rule off NAME`;
- a draft whose required reviews approved its current revision is
  published by the hub, also drafts that were ready before the upgrade (on
  the first start). Turn it off with `KINETIC_HUB_AUTOPUBLISH=off`, or per
  project with `kinetic-hub project autopublish OWNER/NAME off`; hold one
  draft with `draft_hold`;
- every new pull request a person opens gets a review, and finished reviews
  of people's pull requests are posted on GitHub as comments. Turn the
  posting off with `kinetic-hub project reviews OWNER/NAME off`, the
  reviews themselves with the rule `people-pr-review` off;
- a lead token can no longer merge, approve or close people's pull
  requests, nor those of its own GitHub account. Allow people's per project
  with `kinetic-hub project lead-merges OWNER/NAME on`;
- auto-merge stays off until you set `automerge kinetic` for a project.

## 1.6.0

- **Executors get one clear brief, each report line defined once.** The
  prompt an agent received said the verdict, the RAN/CHECKED evidence and
  the FINDING line twice (role and node, in different words), asked
  readers (triage, design, review, benchmark, retro) for a `SCOPE:` line
  meant for writers (4 of 29 reviews and 3 of 16 triages on one node wrote
  one), and left out what executors kept getting wrong: agents used fixed
  scratch paths such as `/tmp/w` (a review's probe wrote 120 GB under
  `/tmp` and filled a shared host's disk), only a sixth of sessions read
  the project's CONTRIBUTING, and read-only roles were never told that
  what they leave in the checkout is kept off the draft. The node's part is now
  in sections: the task; how to work here (the project's own guidance
  first, a read leaves the checkout clean, a writer's change is the
  working tree and nothing else, read anything but write nothing outside
  Kinetic, stop when done or when it cannot be done, the machine, scratch
  with `mktemp -d` and its limits); rooms; and the final message, which
  says what a report contains and defines the lines the hub reads once
  each, by the task's shape: `FINDING:` for every task, `SCOPE:` for a
  writer on an issue, `RAN:`/`CHECKED:` and the last line `VERDICT:` for a
  read on a pull request or draft revision. `task.assign` carries the
  role's `kind` for this; from an older hub the node decides as before.
- **The catalog's roles are rewritten** around purpose, how to work and what
  the report says, and define only their own lines (`triage`: `PATHS:` and
  `ACCEPT:`; `retro`: `RECOMMEND:` and its verdict). `fix` shows the problem
  before fixing it and says for each acceptance criterion and finding what
  proves it; `review` reports everything in one round, blockers apart from
  suggestions, and says when to approve; `verify` and `benchmark` say what
  their verdicts mean; `benchmark` checks the disk and deletes its data.
  Hubs install them as new versions on start. Findings are now asked of
  every role through the node, so a node older than this release running a
  new role is not asked for them until it updates.
- **roles/README.md, "How executors are briefed"**, describes the layers of
  the prompt (role, the lead's instructions, the task, how to work, rooms,
  final message), so that the lead's instructions add only what one task
  needs.

- **One name for whoever an agent reports to.** The task prompt headed the
  instructions "Instructions for this task from the coordinator" and the
  referenced work "Work the coordinator refers to", while its rooms text
  names the lead `@lead`. The headings are now neutral, "Instructions for
  this task" and "Related work", on assignment, on resume and in the text
  an older node gets; the notes that push a change of instructions or
  related work to a working agent no longer say "the coordinator" either.
  Routing, `@lead` and `@brain` are unchanged (#54).
- **Instruction and context notes say who sent them.** The note that
  `task_instruct` or a context change pushes to a working agent was from
  `{kind: "brain", name}` with no `scope`, so an agent read an operator's
  change as the lead's and the board showed a lead's without its avatar. It
  now records the token's `scope`, and a lead's GitHub login, as the token's
  room messages do. Hub notes stay `{kind: "brain", name: "hub"}`, and older
  notes render as before (#54).
- **The real backlog.** `backlog {repo?, limit?}` (MCP) and `backlog` in
  `capacity` list, per active project, the items with a next step for
  agents and nothing in flight: untriaged issues (`triage`; a person's pull
  request: `review`), triaged issues with no writer (`fix`), draft
  revisions missing a required review (`review`), drafts' pull requests
  with a red pipeline or a person's change request since the last round
  (`round`), and items a person updated after their last result (`relook`).
  Each entry says why from the records, how long it waited, what it
  requires, what live work its triage's paths overlap, and which free
  nodes may take it, with one independent slot assigned. Items in flight,
  held, waiting on a question to people or out of rounds are left out and
  counted. Projects' open items are read from GitHub at most every five
  minutes (sooner after a webhook, never within 30 seconds).
- **Auto-fill.** The hub fills free agents from the backlog by itself:
  `triage` on untriaged issues and `fix` after a triage with `ACCEPT` lines,
  one per free slot, never on overlapping paths. Tasks it opens have origin
  `hub` and the backlog line as their why; `action.autofill` records each
  and the board shows it as done by the hub. On by default;
  `KINETIC_HUB_AUTOFILL=off` for the hub, `project_set {repo, autofill}` or
  `kinetic-hub project autofill OWNER/NAME on|off` per project (operators).
  Schema version 29.
- **`hub.underused` and `hub.used`** on the topic `capacity`: free agents
  beside backlog they could take, after auto-fill, with up to ten entries
  and why each was not auto-filled; spaced like `hub.low`. `hub.idle` now
  means free with nothing real to take, in the queue or the backlog.
- **Utilization.** `metrics.utilization` (hub-wide): the share of offered
  agent slots that were busy over 24 hours and 7 days, per node and overall,
  and the minutes free agents sat beside takeable backlog;
  `activity.tasks.by_origin` counts auto-filled against given tasks. Both on
  the board's metrics.
- **The lead's playbook** opens with four rules: watch every new issue, pull
  request and CI run; use every node; no work for work's sake; the best role
  and instructions for each task.

## 1.5.2

- **A finding that a change must not merge keeps it from being ready.**
  `pr_status` said `ready_to_merge` for a pull request whose review had
  reproduced a deadlock, because the head moved after the review asked for
  changes and nothing reviewed the new head. A role that reads (review,
  verify, any role but the writers) whose latest deciding result asked for
  changes at an earlier head now blocks as `findings-unresolved`, naming the
  task, until a result of that role approves; a review of the draft revision
  published as the head counts as one at the head (`verdict-changes`).
  People's change requests block (`changes-requested`) when the reviewer may
  write to the repository and has not approved since, whatever the branch
  protection; anyone else's, and every comment or commented review since the
  head, is in the new `pr_status.attention`, for the lead to read.
- **Hold a merge on the hub.** `pr_hold {repo, number, why}` and
  `pr_release {repo, number}` (and Hold merge / Release on the board, for a
  project's maintainers and the operators) keep a pull request from being
  merged through Kinetic, without a word to GitHub: `pr_status` shows a `held`
  blocker, `item_merge` refuses it (an operator token's `force` merges past it,
  recorded), and the pull request's room says who held it and why. Events
  `pr.held` and `pr.released`; schema version 28. The lead's playbook says to
  hold this way, and to comment on GitHub only to answer people there.

- **A draft credits all its writers.** The first publication of a draft
  (`draft_publish`) credited only the writer of its last revision, although
  its patch is the whole draft: earlier writers were missing from the
  "Proposed by" line and the `Co-authored-by` trailers. It now credits,
  once per account and in order, every writer of its revisions, and a later
  revision's commit credits exactly the writers of the revisions it adds
  since the last publication (several revisions pushed together credit all
  of theirs). Reviewers stay on the "Reviewed inside Kinetic" line only.
  Pull requests and commits already on GitHub are not rewritten (#90).
- **A lost revision push no longer blocks the next one.** When the answer
  to a draft revision's push was lost and a newer revision was written
  before it was tried again, publishing the newer one was refused with
  "someone pushed meanwhile" even when the branch was exactly Kinetic's
  commit. The earlier commit, found at the branch's head or under it, is
  now recorded once as published at its own revision, and the newer
  revision goes on top of it, crediting only its own writers; work pushed
  on top of it or instead of it is still never overwritten (#91).
- **A slow pull request check no longer undoes a newer one.** Two checks
  of one pull request's status could finish out of order: one still
  reading GitHub when a review finished asking for changes then wrote and
  told its older state, `running`, removing `verdict-changes` from
  `pr.status` and the stored state. A check now records and tells its
  result only when no check of the same pull request that started after it
  has already finished (whether it wrote or found nothing changed); a check
  that fails outdates nothing. Other pull requests' checks are unaffected
  (#95).

## 1.5.1

- `kinetic-hub labels clean` waits up to 10 minutes for the hub: on a big
  repository reading every label's items takes longer than the 10 s other
  commands get, and it used to say "start it" about a hub that was running.
  A command the hub does not answer in time now says so.

## 1.5.0

- **Labels ask for nothing.** Work is given on the hub, never with a GitHub
  label: maintainers and operators with **Give to agents** on the board, the
  lead and operator tokens with `item_give`, and the projects' rules. The
  hub opens the task itself and writes nothing on GitHub (no label, no
  comment unless `item_give` has a public `note`), so watchers of an issue no
  longer see a label event per assignment. The hub creates no labels; a
  `labeled` or `unlabeled` webhook, `kinetic` and `kinetic:ROLE` included,
  is recorded for the lead and opens or cancels nothing. Rules on
  `issue.labeled:LABEL` and `pull_request.labeled:LABEL` still fire.
  `item_withdraw` and the board's Withdraw cancel live tasks on the hub.
  A give is one task: a new push to a pull request does not repeat it (a
  rule on `pull_request.synchronize` does). `project_items` filters by `live`
  (a live Kinetic task) instead of `labelled`. A published issue's labels
  are no longer touched.
- Start-up reconciliation reads no labels: it cancels a live task only when
  its item is gone, transferred or closed, and replays a push missed while
  the hub was down for the rules. A paused project's missed pushes wait
  until it is on again.
- **Who opened a task**: `task.origin` is `lead`, `operator`, `maintainer`
  (a maintainer on the board), `rule` or `label-legacy` (schema version 27).
  Gives and withdrawals are `action.item_give` / `action.item_withdraw`
  events with the task they opened or cancelled, from the board too
  (`via: board`, `by {login}`). The board's task list "Done by the lead and
  operators" (was "Done through the App") shows them beside what went to
  GitHub.
- **Instructions and context.** `item_give` and `task_instruct` take
  `context`: up to 10 tasks, room messages or items the instructions refer
  to, each with a note. The hub resolves each into a bounded excerpt and
  sends it with the assignment (`task.assign` `context`, to nodes that say
  `context: true` in `ready`; appended to `instructions` for older nodes).
  `item_give {scope: partial | fix}` on a writer says how much of the issue
  the task is to do; a partial scope makes its pull request "Part of #N".
  Both answers carry `notes` (warnings, never refusals) on instructions an
  agent will find hard to use: bare references, report lines such as
  `SCOPE:`, more than about 150 words, shouting.
- The lead's playbook and the tool descriptions ask for instructions in
  three parts (Goal, Must not change, Done when), referenced work in
  `context` and scope as a field, with a rewritten real example.
- Board: the task's page and each topic's **Brief** in an item's room show
  why the task was given, who gave it, its scope, its instructions and its
  context to those who see its thread. Roles no longer show labels.
- `labels_cleanup {repo, apply?}` (operator tokens) and `kinetic-hub labels
  clean OWNER/NAME [--apply]` take Kinetic's old labels off a repository:
  a dry run lists every `kinetic` and `kinetic:*` label with the items that
  carry it; `apply` deletes those label definitions. Other labels are never
  touched.

### Upgrading

- Labels no longer do anything. Live tasks a label opened keep running
  (origin `label-legacy`) and are not cancelled when the label is removed.
  For each project, run `kinetic-hub labels clean OWNER/NAME` to see what
  would go, then `kinetic-hub labels clean OWNER/NAME --apply` (the hub
  must be running). Tell maintainers to give work on the board.
- The GitHub App keeps its permissions: `kinetic-hub check` still expects
  Issues: write, which Kinetic uses for comments (`item_comment`,
  `item_give`'s `note`, `item_close`'s comment), closing and reopening
  issues, filing findings as issues, `item_labels` and `labels clean`; it no
  longer uses it for labels of its own. Keep the Issues and Pull request
  webhook events: they report pushes, reviews and closed items.
- Lead kits: give instructions as Goal, Must not change and Done when;
  attach the tasks, messages and items they refer to with `context`; give
  `scope` as a field instead of a `SCOPE:` line; read the answers' `notes`.
  Assignments no longer leave a trace on GitHub, so nothing needs
  cleaning up after `item_give`.

## 1.4.1

- Board: a question's buttons (its options, "Other answer…", "Open the
  room") form one column as wide as the widest, within the container. The
  recommended option has a mark, its tag and an accent edge; a question with
  none recommended says so.

- The lead's avatar: a lead token may carry a GitHub login
  (`kinetic-hub token create NAME --lead --github LOGIN`, `token github NAME
  LOGIN|--clear` on an existing lead token without issuing a new one,
  `token_create {github}` and `token_github` over MCP; schema version 26).
  Only the login is stored; operator tokens are refused. The board shows the
  lead's GitHub avatar beside "lead (NAME)", or the K mark without one.
- A token's room messages record who spoke: `from.scope` (`lead` or
  `operator`; `kinetic-hub approve`/`deny` are an operator's) and a lead's
  `from.github` as it was then, so a changed or cleared login applies to
  later messages only, and reconnecting boards show each as it was. The
  board labels an operator's messages "operator (NAME)" rather than "lead
  (operator)", and an agent's inbox says "an operator (NAME)" rather than
  "the lead (NAME)". Hub notes, `@lead`/`@brain` routing and older messages
  are unchanged; the login is never an address.

## 1.4.0

- **Questions with choices** are a menu: options with a short label and
  details, the recommended one marked, answered in one click on the board
  (Needs you and the room), or with another answer in place. Agents and the
  lead are told to ask this way; a question an older node's agent writes as
  "(a) … (b) … I recommend (a)" gets its options read from the text.
- **Topics in an item's room**: one per task plus General, with role,
  revision, state and verdict; live ones open, ended ones folded; a strip to
  show one; a message posted in a topic reaches that task's agent.
- **The node says it is starting** while it installs the packages agents
  added before, instead of "not running"; it logs why it stops
  (`~/.kinetic/exits.log`, `status`), and its updater no longer gives up on a
  container Docker keeps restarting.

- The node image's downloads (Node, Go, Rust, Zig, uv, mise, Claude Code)
  retry on network errors, so a hiccup at GitHub or a vendor does not fail a
  release.

- Questions with choices are a clickable menu. Options are `{label,
  detail?, recommended?}` (strings still work) on `room.ask`, the lead's
  `ask` and agents' `room_ask`; at most one is recommended. "Needs you" and
  the room show them as buttons, the recommended one highlighted, each with
  its detail; one click answers, "Other answer…" writes one in place. The
  answer records the option picked (`choice`) and resumes the waiting task
  as before; the room shows the choice.
- Agents are told to ask with options and mark the one they recommend
  (their prompt, `room_ask`, the triage and design roles). For agents on
  older nodes that write options out in prose (`(a) … (b) …`, `1. … 2. …`,
  `Option A: …`, with "I recommend (a)"), the hub reads them from the text,
  conservatively, so they get buttons too.
- Topics in an issue's or pull request's room: the board groups its
  messages by task (role, draft revision, state and verdict, who runs it,
  messages, last activity), with General for the rest and replies in the
  topic of what they answer. Live topics are open, ended ones fold to their
  last message, and a strip shows one topic alone. Posting inside a topic
  tags the message with its task (`room.post {task}`, the lead's `room_post
  {task}`), so the task's agent gets it.
- Node: `kinetic`, `kinetic status` and the dashboard no longer say "not
  running" while a new container installs the packages agents added (a
  minute or more): they say it is starting and what it does, and the
  dashboard waits and opens once the node is up. A container Docker keeps
  restarting is reported as such, with the restart count and the node's last
  stop.
- Node: it says why it stops (a signal, an error, the instance lock held by
  another node, not set up) in its log and in `~/.kinetic/exits.log`, which
  outlives the container; `kinetic status` shows the last stop.
- The updater no longer gives up after five minutes of a container that does
  not run (after a reboot, or while Docker restarts it): it keeps waiting,
  once a minute, until the container is gone.

## 1.3.2

- Board: no browser dialogs for what can be undone. Pausing a project,
  forgetting a node, updating a node or the hub act at once; filing,
  dismissing and merging findings and deciding recommendations ask for their
  reason in a field beside the button. Errors show in place. Discarding a
  role's unsaved edits and handing back a node's tasks still confirm.
- Board: the sidebar lists the projects Kinetic works on; paused ones fold
  under "Paused" (closed by default, remembered), and a search looks in them
  too.

## 1.3.1

- The hub's updater could not update: it read the new release's compose
  file without the install's `.env`, so every pull failed, and it said the
  image was not published yet. It now reads it with the install's directory,
  and a pull that fails for another reason says why.
- `kinetic-hub status` works without sudo (the install's `.env` holds no
  secrets and is readable by all).

Upgrading a hub installed with 1.1 to 1.3.0: its updater has the bug, so
update once by running the installer again (it keeps the configuration and
the database): `curl -fsSL https://kinetic.rayforcedb.com/install.sh | sudo sh -s -- --hub`.
Updates after that are automatic again.


Choosing which projects Kinetic works on, and finishing the loop outside it
(design/1.3.0-plan.md).

- **Projects on and off**, without touching GitHub: a switch per project on
  the board, `project_set`, `kinetic-hub project on|off|list`.
- **People's reviews** on a draft's pull request become a fix round; after
  it is published the hub replies in each thread with the commit and
  resolves the ones it addressed.
- **A red pipeline** on a draft's pull request gets one fix round with the
  failed jobs' logs, then `verified` or `fix-failed`, and people decide.
- **Findings**: problems agents notice outside their task, deduplicated per
  project, filed as issues only by people.
- **Retrospectives** (off by default): a `retro` role reads an ended draft
  and recommends; recommendations rank by how often they recur.

Upgrading: every project stays on. Give the GitHub App **Actions: read**
(Repository permissions) and accept it on the installations so red-pipeline
rounds get the job logs; without it they get the checks' summaries. Schema
version 25.


- `kinetic-hub status` works without sudo: the install's `.env` (domain,
  version, port; no secrets) is readable by all; an older install says to
  use sudo instead of reporting the hub stopped.

- **Projects on and off.** The GitHub App may be installed on many
  repositories; operators choose the ones Kinetic works on, and switch
  others on later, without touching GitHub: a switch per project on the
  board's Projects view, MCP `project_set` (the lead's is a proposal the
  operators decide) and `projects_list`, `kinetic-hub project list|on|off`.
  A paused project takes in no work (labels and rules open nothing,
  `item_give` is refused, no labels are created), is no backlog for the lead
  and is not offered to nodes; its live tasks finish and its queued ones
  wait. Turning it on takes in its labelled open items and creates its
  labels. `KINETIC_HUB_PROJECTS_DEFAULT=paused` makes repositories the App
  newly reaches wait for an operator.

- **Findings.** Agents report problems they notice outside their task as
  `FINDING: <low|medium|high> <path[:line]> — <title>` lines, with evidence
  on the lines after (the catalog's `fix`, `docs`, `review`, `triage`,
  `verify` and `benchmark` ask for them). The hub keeps them per project,
  deduplicated by path and title, with how many tasks reported each. A
  maintainer or operator files one as an unlabelled GitHub issue, dismisses
  it with a reason, reopens or merges it, on the board's new Findings view
  or over MCP (`findings_list`, `finding_file`, `finding_dismiss`,
  `finding_merge`); the lead's `finding_file` is a proposal an operator
  approves in Needs you. Nothing is filed, and no task opened, by itself.

- **Retrospectives** (off by default; `KINETIC_HUB_RETRO=on`). When a draft
  ends, the hub opens one task of the new built-in role `retro` on its
  issue with the record of the work (revisions, tasks with verdicts and
  cost, the room). Its `RECOMMEND: <role:NAME|lead|instructions|docs> —
  <change>` lines are collected per project, deduplicated and ranked by how
  many items said them: `recommendations` and `recommendation_decide` for
  the lead, the board's Recommendations view for operators. A retro is
  never given by the lead and survives its item's close; `metrics` shows its
  cost apart (`outcomes.retro`).

- **Reviews and checks on a draft's pull request come back as fix
  rounds.** A person's review asking for changes on a draft's pull request
  (rule trigger `pull_request.reviewed`), or its checks failing at the head
  Kinetic pushed (`checks.failed`, once per head), opens a fix round on the
  draft; the lead can give the same with MCP `draft_round {repo, number,
  from: review | checks, threads?, why}`. The round's instructions carry the
  review threads still waiting on Kinetic and the reviews at the head, or
  the failed jobs with their logs' last lines, all quoted as data. Once its
  revision is on the pull request, the hub replies in each thread the round
  was given (what was done or why not, naming the commit) and resolves the
  addressed ones; it never replies elsewhere. `draft_status` shows `ci`
  (failing, fixing, verified, fix-failed) and `github_rounds`; a fix whose
  checks fail again, or that changes nothing, is a question to the
  maintainers and operators, never another automatic round.
- Operators may watch a project's default branch (`project_set {watch_ci}`,
  `kinetic-hub project ci OWNER/NAME on|off`; off by default): a commit
  whose checks fail there is one question to its maintainers and the
  operators.

Upgrading: every existing project stays on (schema version 23 adds the
switch); schema version 24 adds findings and recommendations, 25 rounds
from GitHub and `watch_ci`. The hub installs the `retro` role and new
versions of six catalog roles (the `FINDING:` line). To give rounds the
failed jobs' logs, add **Actions: read** to the GitHub App's permissions and
accept it on each installation; without it rounds get the checks' summaries
and say so. `/api/v1/projects` and the board's snapshot say `paused` per
project; nodes' project pickers leave paused projects out.

## 1.2.2

- The hub and node images build from `mirror.gcr.io/oven/bun`, Google's
  mirror of Docker Hub: Docker Hub refused the release runners' pulls (429),
  so 1.2.0 and 1.2.1 published no release and no images.
- The hub image includes the role catalog (`roles/`): since 1.2.0 its build
  could not find it. Otherwise the same code as 1.2.1.

## 1.2.1

- `draft.ready`: once per revision, the moment nothing blocks a draft's
  publication, so the lead publishes on an event instead of asking
  `draft_status` again and again. Draft events (`draft.*`) now go to the bus
  topic `items`, which lead tokens subscribe to; before, only `all` had them.

## 1.2.0

Work stays inside Kinetic until it is ready, without duplicates and without
work for its own sake (design/room-first.md).

- **Drafts.** An issue's fix is a draft in its room; reviews run on each
  revision; the lead publishes one pull request when every required review
  approves (`draft_publish`), later revisions as commits to it.
- **One room per item**, rooms that settle when nothing is open, unread only
  for what addresses you, and **Needs you** on the board; agents and the lead
  ask people explicitly (`room.ask`, `ask`).
- **The lead** is a role (`@lead`, `--lead`), filled by any lead token.
- **Kinetic's role catalog** (triage, design, fix, docs, review, verify,
  benchmark) is built in; the lead proposes other roles, operators decide.
- **Quality first, parallel across items:** triage before fix, overlaps
  between live work, reviews on another node with evidence, continuity
  between rounds, outcome metrics.

Upgrading: on first start the catalog's roles are installed (existing `fix`
and `review` get new versions), which turns on triage-first for the lead;
old task rooms settle quietly; `@brain` still reaches the lead with a hint,
and lead messages keep `brain` on the wire for kits from before 1.2. The
`kinetic-brain` kit needs its 1.2 update for drafts, `ask` and `guide`.
Nodes before 1.2 keep working but take no draft reviews.


- **The lead is a role: `@lead`.** The coordinating agent (called the brain
  before) is a role any lead token fills: people and agents write `@lead`,
  and the token's name is shown beside what it says but is never an address
  (a mention of a token's name no longer reaches it). `@brain` still reaches
  the lead in this release, and the hub notes once per room and speaker that
  it is `@lead` now. `kinetic-hub token create NAME --lead` (`--brain` still
  works), `token_create {scope: "lead"}` (`"brain"` accepted), and events
  say `scope: "lead"`. Compatibility: on the wire the lead's messages keep
  `from.kind: "brain"` and `for: "brain"` in 1.2, so 1.1 nodes and lead kits
  work unchanged; the snapshot, `presence` and `room.route` add `lead` and
  `lead_online` beside `brain` and `brain_online`. Nodes tell agents to write
  `@lead` (`@brain` on hubs before 1.2). The board says lead.
- **Kinetic's role catalog.** `roles/*.md` (triage, design, fix, docs,
  review, verify, benchmark) are built into the hub and installed hub-wide
  on every start: a role whose prompt differs from the catalog's gets a new
  version, its old prompt kept in the history (existing `review` and `fix`
  included). Catalog roles are built in: their prompt is the catalog's
  (`role_define`, the board and the CLI refuse another, and refuse removing
  them), a project role of the same name overrides one for that project, and
  the board marks them. A role's `kind` (reads or writes) decides whether its
  tasks write; `revise`, `writer-*` and `audit-*` keep working as before.
  `kinetic-hub check` lists hub-wide roles outside the catalog (`revise`
  superseded by `fix`, `audit-*` by `review`) as candidates to remove. Note
  that installing `triage` turns on the triage-first gate for the lead's
  first writer on an issue.
- **The lead proposes roles, operators decide.** `role_define` from a lead
  token asks `@operators` in `#operators` (approve or deny, on their "Needs
  you") and answers `{proposed: true, request}`; the first operator's
  `approve` defines the role. Operators' own `role_define`, the board and
  the CLI act at once.
- **The lead's playbook.** MCP `initialize` gives a token the playbook in
  its `instructions`, and the new `guide` tool returns it with the catalog:
  which role when, instructions complement roles, triage first, drafts and
  the ready gate, one writer per item and one result per role per revision,
  rounds, review evidence, overlaps, `why` for every task, free agents filled
  from the real backlog and never with more work on items in flight, asking
  people with `ask`. HUB.md, The lead.

- **Drafts: work on an issue stays inside Kinetic until it is ready.** A
  writer's result on an issue no longer opens a pull request when it
  finishes: it becomes the next revision of the issue's draft, one line of
  work per issue. A later writer on the issue continues the draft from its
  latest revision; any other role reviews the current revision, on nodes
  that apply drafts (1.2.0 nodes; older ones are not given such reviews).
  The new rule trigger `draft.revised` runs reviews on each revision, once
  per revision; rules on `pull_request.kinetic` move to it (schema version
  21). The lead publishes the draft with `draft_publish {repo, number, why}`
  once every role the project's rules require approved its current
  revision (`draft_status {repo, number}` shows the revisions, verdicts,
  blockers and rounds): one pull request, its description listing the
  verdicts, and after that each new revision as one commit on its branch.
  A draft's pull request fires no pull request rules, and a writer label
  on it opens the writer on the issue, continuing the draft. Drafts do not
  rebase: refresh one with a fix round that merges the base branch.
  Retention compacts revisions nothing needs any more. HUB.md, Drafts.
- **One result per item, role and revision.** The lead's `item_give` of a
  read role whose result at the current revision (on a pull request, at its
  head) stands opens nothing and answers `already {task, verdict}`.
  `item_give` refuses a second writer on an item while one is live, and a
  writer on a draft's pull request (the draft continues on the issue).
- **Writer rounds.** A draft gets `KINETIC_HUB_DRAFT_ROUNDS` (default 3)
  writer revisions after its first; then the lead's writers are refused and
  the hub asks the project's maintainers and `@operators` once, with a
  question in the draft's room. An answer from a maintainer or an operator,
  or an operator's `item_give`, grants one more round.
- **Work says why.** `item_give` from a lead token requires `why` (up to 500
  characters), kept on the task (`task.why`) and said in its room; tasks a
  rule opens say their rule and trigger.
- **One room per issue or pull request.** `#owner/repo/N` holds the work of
  every task on the item: reports, notes, instructions and agents' messages,
  each tagged with its task, so triage, fixes and reviews read in one place.
  Subtasks keep their own thread; rooms of earlier tasks stay and the board
  lists them under their item. `#task/ID` of a new task means its item's
  room, so older nodes keep working; `task.assign` names the room.
- **Rooms settle.** A task's or an item's room is active while something is
  left to do there (a live task, an unanswered question or approval that still
  waits on someone, a person addressed and not yet answered, the item
  reopened); otherwise it settles (`room.settled`, `room.active` when it
  wakes): off the board's room list (a Settled filter shows it) and
  `rooms_list`, closed to agents, history kept. The hub works it out from the
  events that change it and for every room at start (schema version 22). An open draft with a revision not yet published keeps
  its issue's room active, and the writer-rounds question there reaches
  the operators' and the maintainers' Needs you.
- **Attention for what addresses you.** Unread counts only messages that
  address you (`@login`, `@operators`, `@maintainers`, approvals you decide);
  other activity is a dot. The board opens on **Needs you**: approvals,
  questions and mentions for you, until answered, decided or dismissed
  (`needs.list`, `needs.dismiss`). Operators get what addresses them, not
  every room.
- **Asking a person.** `room.ask` on the bus, `ask` for the lead and
  `room_ask {who}` for agents put a question (with choices, if given) to a
  login, `@operators` or `@maintainers`; the asking task waits on it like an
  approval and the answer resumes it.
- **Triage first.** Where a project has a `triage` role, the lead's first
  writer on an issue with no draft and no finished triage is refused,
  saying to give `triage` first; `trivial: true` with `why` lets a trivial
  issue through. Operator tokens, people's labels and rules are unaffected.
  A triage's `ACCEPT:` lines reach the issue's later writers and reviews in
  their instructions. HUB.md, Independence and evidence.
- **Overlaps between parallel work.** A triage's `PATHS:` line and each
  draft revision's files say what live work touches; `draft_status`,
  `capacity` and the lead's `item_give` of a writer list `overlaps` within
  a project. The hub does not block: the lead merges or orders the items.
- **Reviews on another node, with evidence.** A review of a draft revision
  is not given to the node that wrote the revision while another node that
  may take it is online; `VERDICT: approve` on a draft review without a
  `RAN:` or `CHECKED:` line counts as `comment`, and 1.2.0 nodes ask
  reviews of drafts for those lines.
- **Continuity.** The next writer round on a draft goes first to the node
  that wrote its latest revision when it is free, and `task.assign`
  `prefer_agent` asks the node for the same agent CLI.
- **Outcome metrics.** `metrics` and the board give `outcomes`: drafts
  merged, merged as published, closed unmerged, tasks, tokens and rounds per
  merged fix, and discarded work with its share (superseded, stale, kept
  off a draft, closed unmerged, duplicates refused). `queue_wait`, `tasks`,
  `rework` and `wasted` move under `activity`.
- **Roles.** `roles/triage.md` asks for `PATHS:` and `ACCEPT:` lines and
  `roles/review.md` for `RAN:`/`CHECKED:` evidence and checks against the
  acceptance criteria (content only until the role catalog is installed).

## 1.1.1

- Reverted the configured agent lead name from 1.1.0 (#54): the hub no
  longer names one particular agent (`KINETIC_HUB_LEAD_NAME`, default
  Morsel) as the lead, and `@brain` reaches the brain again. The brain is a
  role that any brain token fills; a renamed role address follows.
- One issue, one Kinetic pull request: a writer's result on an issue that
  already has an open (or merged) Kinetic pull request for it no longer
  opens a second one, also on its first publication (before, only retries
  and restarts checked). The result stays in its task room
  (`task.publish_skipped {reason: fixed-elsewhere}`), saying that further
  work goes on the pull request, which takes it as a commit on its branch.
  `task_republish {force: true}` overrides.
- Free agents no longer ask for work. `replenish` (in `capacity`, `hub.low`
  and on the board) dropped its "N more tasks wanted" lines and keeps only
  what keeps open work from free agents (a missing requirement, a project
  not chosen); `hub.low` comes only while such work waits. Idle agents are
  fine: work answers a person or a change in a project.

## 1.1.0

- **Hub installer and updates.** `install.sh --hub` installs a hub from
  scratch on a Linux server: Docker (installed if missing, after asking),
  Docker Compose with Caddy for TLS or your own proxy (`--proxy`), the GitHub
  App key and `kinetic-hub init`, a health check, and the host command
  `kinetic-hub` (`status`, `update`, `update auto|off`, `logs`, and every hub
  command in its container). The hub updates itself from releases: a systemd
  timer installs each new release of its major version within the hour, and
  operators ask for one on the board (Nodes, "Update this hub"), with the
  brain's `hub_update` tool or `sudo kinetic-hub update`. The updater checks
  the release against `SHA256SUMS`, pulls the image while the hub serves,
  backs up the database, and goes back to the previous release and its
  database when the new one does not become healthy. Releases carry the new
  asset `kinetic-hub-docker.tar.gz`. The setting `KINETIC_HUB_UPDATER_DIR`
  connects the hub to its updater. HUB.md, Install and Updates.
- The compose file keeps the database in `./data` next to it instead of the
  `hub-data` volume. A hub started from the earlier compose file: copy the
  volume's files to `data/` (owned by 65532) before using the new one.
- The managed systemd hub that ran source from green main (supervisor,
  `install.sh --hub` migration) is replaced by the above and removed.
- An issue task whose patch cannot become a pull request (#44) is no longer
  reported as delivered: the private task room gets a "No pull request" note
  with the reason, the task keeps `publish_error: Patch rejected: REASON`, a
  private `task.patch_rejected` event is written, and nothing retries it by
  itself, also after a restart. `task_republish` tries again and answers
  `published: false` with `rejected`; concurrent republish calls for the same
  attempt share one try.

- Partial work on an issue no longer closes it (#33). A pull request whose
  patch touches only documentation, only tests, or whose final message has
  a line `SCOPE: partial`, is titled "Docs for #N", "Tests for #N", "Docs
  and tests for #N" or "Part of #N" and says it leaves the issue open,
  instead of "Fixes #N"; `SCOPE: fix` keeps a docs-only fix closing its
  issue. The path rules are conservative: an ambiguous path is neither docs
  nor tests, so its patch closes the issue as before (HUB.md, Publishing).
  The scope is kept with the pull request (`task.scope`, schema version 18),
  so it holds after the patch is compacted; partial work does not make a
  later fix `fixed-elsewhere`, and `pr_status` does not list its issue in
  `linked_issues`. A closing keyword in an issue's or a corrected pull
  request's own title ("Fixes #6 regression", "Fix #5: ...") is broken with
  a zero-width space, so only the reference Kinetic writes closes anything,
  correction commits included. A branch an earlier attempt left with
  "Fix #N" is reported, not rewritten.
- A contributor can choose each agent's effort, beside its model (#81):
  `kinetic agents effort NAME LEVEL|default`, or `←` `→` in the `M` model
  picker of the setup and the dashboard. Claude Code gets `--effort LEVEL`
  and Codex `-c model_reasoning_effort="LEVEL"` (`low`, `medium`, `high`,
  `xhigh`, `max`); Gemini CLI and OpenCode have no such option, so a level is
  refused for them instead of stored as if it applied. With none chosen the
  command line is unchanged. The run's `kinetic.start` journal entry carries
  the `effort` it ran with, or `effort_unsupported`; `kinetic status` shows
  it and `kinetic status --json` adds `effort` and `efforts` to each agent.
  A model or effort change now says that running tasks keep theirs until they
  finish, and the docs say that Default is the CLI's own choice in Kinetic's
  config, not your computer's (Claude Code may then pick Haiku). The model in
  `~/.kinetic/claude/settings.json` now counts as Claude Code's configured
  model when its output does not name one.
- A role sets the model tier and effort its tasks run with (#84):
  `kinetic-hub role set review --prompt-file=review.md --model strong
  --effort high`, `role_define {model, effort}` (`null` or `none` clears;
  omitted keeps). Tiers are `fast`, `standard`, `strong` (Claude Code:
  `haiku`, `sonnet`, `opus`); efforts `low` to `max`, passed to the CLI's own
  option (Claude Code `--effort`, Codex `model_reasoning_effort`). Both are
  floors: the hub sends such a task only to a node with a ready agent that
  runs them within its contributor's caps (`ready.agents_detail[].tiers`,
  `effort`); nodes that do not report tiers (older ones) and agent CLIs with
  no known model for a tier get none, so nothing silently runs below the
  role's setting. The contributor's chosen model and effort run when they meet
  the floor, otherwise exactly the role's. Every attempt, a resumed one too,
  gets the role's setting as it is then; `task_spawn {model, effort}` may raise a
  subtask's, never lower them (a cheaper run is a cheaper role). What an attempt ran with (`tier`, `effort`, or
  `effort_unsupported` for a CLI without an effort option, never reported as
  applied) is in `task.usage`, the journal's `kinetic.start`, the task's page,
  the Nodes view and people pages; `capacity` lists open tasks by what they
  need (`queue.run_needs`). Roles without either run as before. Hub schema
  version 20 adds the columns in place.
- Contributors cap each agent: `kinetic agents cap NAME TIER|any
  [EFFORT|any]` (for example `kinetic agents cap claude standard medium`).
  A cap holds for every task: a task whose role needs more goes to another
  node, and a task without a role setting runs at the tier cap when no model is
  chosen (its effort: the CLI's usual `medium`, or the effort cap if lower). A chosen model above the cap, or of a tier Kinetic cannot tell, is
  refused with a reason. `kinetic status` and `status --json`
  (`agents.list[].max_tier`, `max_effort`) show the caps.
- Review reports stay in Kinetic task rooms instead of generating GitHub
  comments on each check.
- A correction on one of Kinetic's pull requests no longer opens another
  pull request against it (stacks such as a follow-up to a follow-up, #80).
  A pull request task's patch is appended as one commit, credited to every
  contributor, to the branch of the Kinetic pull request it was done for,
  only when that pull request is from the same repository, on the
  `kinetic/task-N` branch whose task recorded this very pull request, open,
  and still at the head the task was given; the branch only moves forward,
  never forced. Anything else (a person's or a fork's pull request, a
  lookalike branch, a closed one, a branch that moved) leaves the patch
  and the reason it was not pushed on the hub
  (`task.publish_skipped {step: correction}`). The commit is kept on the task
  before the branch moves, so a lost answer, a crash or a restart never
  writes a second one, also when commits were pushed on top meanwhile; two
  of Kinetic's writers on one pull request take turns. The receipt
  (`task.published {kind: correction, url, pull, sha}`, `correction`,
  `correction_sha`, `corrected_at`) is the correction's own: the pull request
  stays the result of the task that opened it. The new head makes earlier
  verdicts stale (not the correction's own) and reruns the review once; a
  label that stays on the pull request no longer replays a role that wrote a
  patch there on each push or restart (add the label again, `item_give` or
  a rule to ask for another correction). Pull request tasks finished before
  the upgrade are published the same way, and branches an older hub left for
  them are left alone. Issue patches still open pull requests. Schema version 16.
- Quoted source in a room message no longer addresses anyone (#47): a
  `"# @requires posix"` directive, code (fenced or inline), `>` quoted
  lines and git trailers such as `Co-authored-by: @octocat` add no mention,
  so they neither wake the brain nor reach a person or agent. Direct
  mentions around them, explicit `mentions` and replies still route, and
  unmatched quotes, backticks or fences hide nothing: quotes of different
  kinds nest but never cross (`'a "b' @boss c"` still mentions boss),
  inline code beside a quote counts as quoted text. Code blocks follow
  Markdown's list items and indentation: a fence's indentation counts from
  the content of the list item it is in, so `- step`, a blank line and a
  fence indented four spaces hide what the fence holds, and a line
  indented four spaces or a tab after a blank line is indented code;
  straight after text such a line, like a list item's own paragraph, is
  text and still mentions. A fence, `>` quote, heading or thematic break
  less indented than a list item ends it, so a fence at column zero
  straight after `- step` hides what it holds, and a column-zero line
  does not close a fence opened inside an item. Mentions are worked out in time linear in the
  text (at most 16 KiB), so long runs of backticks, quotes, unclosed fences
  or nested list items cannot keep the hub busy.
- A reinstalled node no longer leaves its old self on the board as a second,
  offline node beside the new one. Nodes report which machine they run on
  (`ready`'s `machine`: SHA-256 of the owner's login and the host's name,
  never the name), and the hub takes a new node on the same owner's machine
  as the replacement of the old offline one: hidden from the Nodes view and
  people pages (`nodes.list {replaced: true}` and "Show nodes replaced by a
  reinstall or forgotten" list them), its open attempts back to the queue,
  its history and credit kept (`node.replaced`). Its owner or an operator may
  forget an offline node ("Forget this node", `node.forget {pin}`). Older
  nodes, which do not say their machine: once their owner has a node online,
  their offline nodes not seen for an hour fold under "N earlier nodes".
  Schema version 15.
- `kinetic status --json` prints the status as one JSON object on one line for
  scripts and monitoring (#16): pairing, hub and key, enabled/paused and why no
  work is taken, the enabled agents with their model and quota (`until` in
  ISO 8601 UTC, `null` until `kinetic resume`) and which can take work, the
  capacity (limit, offered, running, free and the next `wake`, as the running
  node computes it), finished-task contribution, the projects, network, update
  mode, active hours, daily cap and usage, and, when the node runs, its
  version, connection, outbox, update state and each running task (repo,
  number, role, agent, phase, waiting, events, checkpoints, handoff, usage).
  Fields are only ever added. With `--check` it also sets the exit code (78:
  not set up).
  The wrapper passes it through from the running or a one-off container.
  On macOS, when the wrapper starts Docker Desktop or OrbStack first, its
  progress goes to standard error, so standard output is only the JSON.
  `capacity.offered` is what the running node offers the hub (0 while it
  stops, drains for an update or has no enabled agent installed; one less for
  each cancelled task that is still stopping), `capacity.running` the agent
  slots its tasks hold (a task replaced by a newer attempt holds none, though
  `node.runs` still lists it), and `capacity.free` never more than offered. An
  older node sends neither: status then uses what that node may run and its
  agents' running counts.
- `kinetic status` no longer stops with an error when an enabled agent is out
  of quota.
- An agent that runs out of quota again after its first rest ended rests
  again: before, the node kept the old, ended block, went on offering that
  agent and the hub handed the task straight back, attempt after attempt,
  each ending on the same limit. A usage limit that gives no reset time, or
  one already past, rests that agent 30 minutes (before: no reset time meant
  until `kinetic resume`, a past one not at all); a later reset reported
  meanwhile extends it. Only that agent rests: the node's other agents keep
  its capacity. A block until `kinetic resume` left by an older node becomes
  30 minutes from the node's start, so `ready`'s `agents_detail[].until` from
  these nodes is always a time (0, until resumed, comes only from older nodes).
- A reset time an agent reports is checked before the node rests on it: a
  fraction of a millisecond rounds up (before, an OpenCode `retry-after` like
  `1.5` was kept as a fraction, which the hub's `ready` check refuses, so the
  node's whole `ready` was rejected); one that is no finite time (`1e999`, a
  runaway number of digits, `NaN`) counts as none and rests 30 minutes
  (before: blocked for good); and none rests longer than 7 days, after which
  the agent tries again and rests on what it reports then. At start the node
  brings blocks older versions stored into the same bounds; before that,
  `kinetic status` and `status --json` show an endless one as the last time a
  date can hold (before, it stopped them with `Invalid Date`). A numeric
  OpenCode `x-ratelimit-reset` header is read as seconds from now, or as an
  epoch when that large (before, `3600` was taken for the year 3600).
- `pr_status` no longer counts a review or audit the project's rules want as
  passing without an explicit verdict: its latest result at the head must end
  with `VERDICT: approve`. `VERDICT: comment` blocks as `verdict-unclear`, no
  verdict line (a "FAIL" or "request changes" in prose) as `verdict-missing`.
  Without a verdict only a change passes: a result that changed files, of a
  named writer role (`fix`, `revise`, `writer`, `docs`, `refactor`, `perf`,
  `writer-…`, the same list that may push corrections), so a review, audit or
  any other role that also edited files still needs its approval. A verdict
  may end in a full stop or a parenthesis (the prompt's own "VERDICT: approve
  (it can be merged as it is)"), and a `VERDICT: changes` line anywhere counts
  when the last line gives no verdict. A writer's pushed correction earns
  credit at the new head only for the attempt that pushed it, not after the
  task is reopened and finished again. Whether a result changed files is
  kept as `task.changed` (filled in for earlier results from their patch, or
  from their pull request or correction receipt when no attempt finished after
  publishing), so a change stays one after its patch is compacted.
  `task_reopen` clears a task's verdict and `changed`, so a reopened task that
  changes nothing does not pass on the pull request or approval of an earlier
  attempt. Roles the rules do not want are unaffected. Results from before the
  hub kept verdicts are read from their stored message; run them again with
  `task_reopen` if they have none. The node's prompt says other verdict forms
  count as none, and a report too long for the hub keeps its last line, so its
  `VERDICT` is no longer cut off.
  Schema version 19.
- Agents see one lead from assignment to room reply: the hub's **agent
  lead**, Morsel unless the hub owner names it otherwise
  (`KINETIC_HUB_LEAD_NAME`, `--lead-name`), "the Kinetic agent lead". Every
  `task.assign` carries `lead {name, title, former?}`, and the node tells a
  fresh or resumed agent, under "Who you report to", that it reports to the
  lead, who assigns its work, sets priorities and accepts results, and to
  report blockers, findings and results to it as `@NAME`. The prompt, the
  inbox (hook and file delivery), instruction updates, the MCP tools' help
  and the board name the lead the same way, from the hub alone. Senders are
  named from who the hub authenticated, never from the text or a token's
  name: every sender of kind `brain` now carries `scope` (the token's
  scope, or `hub` for the hub's notes and `rule` for rules), and only scope
  `brain` is the lead, in agents' inboxes, instruction notes, the MCP help,
  `room_read` and the board alike. An operator's token is "a hub operator
  (token NAME)", even one named after the lead; a lead token named `hub` or
  `operator` is still the lead; an agent is "@login's agent on task N", not
  its owner; a person whose login is the lead's name is told apart. Messages
  from before carry no scope and are never shown as the lead. A lead that
  connected with an operator's token needs a `--brain` token to speak as
  the lead. Instruction changes say who made them, the same way.
- Only `@NAME` (any case, given or in the text) reaches the lead
  (`for:'brain'`); `@brain`, `@coordinator`, token names and names the lead
  had before no longer do, even as the only mention: they name a person of
  that login. A person's message that reaches no working agent and mentions
  no one still goes to the lead; `room_ask` without mentions and
  `approval_request` mention it. `for:'brain'`, speakers of kind `brain`,
  tokens, history and operators' rights are unchanged. A rename is audited
  (`hub.lead {name, title, avatar?, was?}`, once, at the first start under
  it); agents are told what a retired name in a role prompt or instructions
  means, and the hub logs a warning listing those still using one.
- `hub.lead` is public, and a board tab left open across a restart under
  a new name or picture applies it when it resumes (before, it kept the old
  name and suggested the retired `@NAME` until reloaded).
- The lead has a picture on the board (`KINETIC_HUB_LEAD_AVATAR`,
  `--lead-avatar`): a PNG, JPEG, GIF or WebP file of at most 1 MiB the hub
  serves at `/lead-avatar?v=HASH` (an image only; its path is never shown),
  or a GitHub avatar URL. The board shows it, with a small gold crown and an
  "Agent lead" label, on messages from the lead's token only; initials when
  there is none or it does not load.
- Nodes say `ready {lead: true}`. To a node from before, the hub appends the
  same reporting line to the role's prompt (saying `@brain` no longer
  reaches the lead) until it updates; a role prompt too long for both is
  cut, and the agent is told so.
- Any number of renames keeps nodes taking work: the hub keeps every former
  name, and a `task.assign` carries at most 32 (what a node accepts), first
  those the task's role prompt and instructions use, then the latest.
- The board links `@brain` to the person of that login, as the hub routes
  it, instead of showing it as a special mention.

- Start-up reconciliation no longer cancels a task as `no longer labelled`
  when a pipeline rule opened it (a rule's task has no label), when it was
  opened while the scan ran, or when GitHub's label listing lags. Before, every
  live task missing from the listings was cancelled as `no longer labelled`.
  Now such a task's item is read again, and the first of these that applies
  decides: if the item cannot be read, the task is kept; if it is deleted
  (404 or 410), the task is cancelled as `gone`; if it is an issue
  transferred to another repository, as `transferred`; if it is closed, as
  `closed`; if a rule opened the task, it is kept; if no label asks for its
  role, it is cancelled as `no longer labelled`; if the item is a draft pull
  request, as `draft`. `gone`, `transferred` and `draft` are new reasons, and
  `closed` is new at start-up. A transfer counts only when GitHub answers
  `301` pointing at `https://api.github.com/repositories/ID/issues/N` of
  another repository (the `Location` header and the body's `url` agreeing when
  both are given). The redirect is not followed, so the hub's token is sent
  nowhere else. A `301` to the same repository (a renamed repository or
  owner), any other redirect, a pull request, or a target elsewhere keeps the
  task, like an error. Before, such a read threw on the redirect and the task
  of a transferred issue was kept at every start-up. Webhooks are unchanged: removing a label still cancels that
  role's tasks, rule tasks included, as `unlabeled`, and marking a pull
  request as a draft or deleting an issue still cancels nothing until the
  next start-up.
- Start-up reconciliation now catches up on a push to a pull request whose
  tasks were left at an older head. Before, a pull request pushed to while
  the hub was down kept its tasks at the old head, and their results were
  published as current. Now, at start-up, the hub replays `synchronize` at
  the head GitHub reports for an open pull request when the hub recorded
  another head for a labelled pull request, or when the pull request has a
  live task at an older head. A live older-head task triggers the replay even
  if the `synchronize` webhook did arrive (say, for a role nothing reopened at
  the new head). The replay records the new head, so results finished on an
  old head are stale; rules on `pull_request.synchronize` or
  `pull_request.kinetic` open their roles at the new head, including rules
  defined after that push, and so do `kinetic` labels for roles not done
  there yet. Each new task supersedes its role's old task. A role nothing
  reopens keeps its old task, whose result is marked stale. Not every missed
  push is replayed: one to an unlabelled pull request with no live task, or to
  a draft with no live task, is not, and its recorded head stays where it
  was. Only the current head is replayed, not each push in between. A rule
  never opens a role at a head where the pull request already has a task for
  that role, in any state, so a further start-up opens nothing twice by rule;
  a label skips a role that is live or done at that head. An unchanged or
  unreadable head changes nothing, and a webhook that arrives during the read
  wins. The replay records GitHub's answer like any read of the API, so
  pull request heads still only move forward: an answer whose `updated_at`
  is no newer than the head the hub recorded replays nothing. A webhook for
  a newer head also wins over a labelled pull request read
  at an older head, and over a replay still waiting for the changed files a
  rule's `paths` needs: neither opens work at the older head afterwards, so
  the newer head's tasks are not superseded.

## 1.0.6

- The hub no longer announces a release GitHub has not published: its own
  version counts as the latest only once GitHub's `/releases/latest` is that
  version and it has been out 3 hours (or with `KINETIC_HUB_RELEASE_CHECK=false`).
  A hub deployed before its release sent nodes to their updater, which
  installed GitHub's previous release, found nothing newer and slept.
- When the updater installs nothing newer, it tells the node (`kinetic
  await-update --none VERSION`) instead of restarting it, and waits on it
  again after 5 minutes instead of sleeping 6 hours (the node showed "once
  kinetic up has started the updater" meanwhile). The node goes back to work
  and leaves that release alone for 6 hours, kept in `~/.kinetic/update-retry`
  so a restart does not drain for it again; a newer release goes ahead.
- A node never runs more tasks than its limit (it showed Tasks 11/10): a run
  stopped while git cloned could hang forever (git's remote helper outlived
  git and held its output open), and the node kept it but no longer counted
  it, so it took another task. Commands and agents now run in their own
  process group and a stop reaches all of it; a command's output is read for
  at most a second after it exited; a stopped run that has not ended after a
  minute is given up. Every run counts until it ended, and one the hub no
  longer counts lowers what the node offers. A new attempt of a task the node
  still runs replaces the old run instead of running beside it, and an
  assignment the node refuses goes straight back to the hub (before, the hub
  kept it as running there). The node's attempt log closes every end (handed
  back and cancelled ones stayed open in `task_ledger`), and attempts a
  previous process left open are closed at start.
- Publishing works on large repositories: the hub no longer reads a
  repository's whole tree (which GitHub cannot send in one response, so
  finished tasks never became pull requests: "Oversize GitHub response"), but
  walks only the directories along the patched paths and reads those files,
  up to 32 MiB each. A failure is retried once per failure, after 1 min,
  5 min, 30 min and 2 h (`task.publish_failed`), and `task_republish {task,
  force?}` (MCP) starts over, refusing stale, superseded or unfinished tasks
  with the reason. Applying a patch to a file of a million lines no longer
  overflows the stack.
- Retries and the resumption of publishing at start no longer publish work
  nobody wants any more: a stale or superseded result, one whose item is
  closed, an issue's fix when the issue already has an open or merged pull
  request that fixes it (Kinetic's or anyone's, from GitHub's timeline), or
  a task that finished more than 24 h ago. Before opening a pull request the
  hub also checks the target branch: a patch whose every hunk is already
  there is not proposed again. Each is a private `task.publish_skipped
  {reason, detail}`; `task_republish` publishes such a task when asked
  (`force` also for an already-applied patch).
- `pr_status` takes GitHub's own verdict into account: new blockers
  `review-required` (GraphQL `reviewDecision`), `behind-base`,
  `blocked-by-protection` and `mergeability-unknown`, and `ready_to_merge`
  needs GitHub's merge state `clean`, `has_hooks` or `unstable` (only checks
  that are not required failing). It reports `review_decision` and
  `merge_state_status` when the installation's token can ask GraphQL.
- Metrics count `merged_to_default` (pull requests merged into the default
  branch) apart from `merged_intermediate` (merged into another branch, a
  step of a stack), and `issues_closed_by_merge`; lead times and cost per
  merged change use only the default branch's merges. `result.merged` says
  the branch it was merged into (`base`, `default_branch`). The board shows
  both.
- Pull request heads only move forward: the hub keeps GitHub's `updated_at`
  with a head, so a webhook delivered late or a read of GitHub that raced a
  push never supersedes or cancels the newer head's work, nor marks its
  results stale.
- Pull request status: `pr_status {repo, number}` and `prs_status {repo?,
  state?}` (MCP; bus `pr.status`, `project.prs`) give, at the current head,
  Kinetic's roles with their verdicts and agents, live and stale work, the
  roles the rules require and which are missing, GitHub's checks, reviews and
  mergeability, linked issues, dependencies (named, or stacked branches), the
  blockers and `ready_to_merge`. A private `pr.status` event (topic `items`)
  says when a pull request Kinetic works on changes them. The board shows
  status cards in a project's Pull requests and on a task's page.
- Verdicts: a result's last line `VERDICT: approve|changes|comment` is kept
  as `task.verdict` and in `task.done`; the default review role and the
  node's prompt for pull requests ask for it.
- Metrics: `metrics {repo?, since?, until?}` (MCP; bus `metrics`): pull
  requests Kinetic opened that were merged, lead times between stages (issue,
  first agent, pull request, reviews done, merged), queue wait, rework, stale
  and thrown-away work, tokens and cost per merged change. The board shows
  them on a project's page to its maintainers and operators, and on
  Everything to operators.
- Database schema version 14 (`item.head_at`, `task.verdict`, `pr_state`;
  the default review role gets the verdict line unless it was changed); the
  hub migrates on start.

## 1.0.5

- A node says which agent runs a task as soon as the task starts, so the board shows it while the repository is still being cloned; the board keeps a neutral mark until it knows.

## 1.0.4

- Pipeline rules: the follow-ups a project always wants, opened by the hub
  itself. `rule_define {name, project?, on, roles, when?}`, `rule_list`,
  `rule_remove` (MCP) and `kinetic-hub rule list|show|set|rm`. Triggers:
  `pull_request.opened`, `pull_request.kinetic` (a pull request Kinetic
  opened, on opening and every new head), `pull_request.synchronize`,
  `pull_request.labeled:LABEL`, `issue.labeled:LABEL`, and `task.done:ROLE`
  to chain one role after another on the same head. Filters: drafts, bots,
  labels, changed paths (globs), base branch. Each listed role opens one task
  at the item's current head with its requires, instructions and priority;
  the same (item, role, head) never opens twice. Each firing is a private
  `rule.fired` event on the new bus topic `rules`. The board lists the rules
  under Roles.
- Stale results: when a pull request gets a new head, finished tasks for an
  older head get `stale_at` and a public `task.stale` event, and so does a
  task that finishes after its head moved. The board marks them, and a stale
  result posted on GitHub says so first.
- The deficit: `capacity` gives `deficit` (free slots no open task can fill,
  by matching slots to the tasks they may take; per node why: no tasks in its
  projects, toolchains it lacks, projects not chosen, its owner's items; and
  per project) and `replenish` (what work would fill them). The hub writes
  `hub.low` on the topic `capacity` when the deficit starts, grows, or a slot
  frees while it lasts, at most every 30 seconds, so the brain refills the
  queue before agents sit idle; `hub.idle` stays. Operators see the reserve
  on the board beside the roles.
- Database schema version 13 (`rule`, `rule_task`, `task.stale_at`); the hub
  migrates on start.
- Nodes update themselves. The hub tells every node the newest release (its
  own version, or a newer one on GitHub, asked at start and every 6 hours and
  announced once it has been out 3 hours, so its images are published;
  `KINETIC_HUB_RELEASE_CHECK=false` turns the asking off). A node older than
  it drains: it takes no new work, running tasks finish (after 2 hours they go
  back to the hub with their work), and then the updater on the contributor's
  computer installs the release and starts the node on it.
- The updater: `kinetic up` starts it as a systemd user service on Linux
  (`kinetic-updater`), a launchd agent on macOS
  (`com.rayforcedb.kinetic.updater`), or a background process elsewhere;
  `kinetic down` removes it. It waits on the node through `docker exec`
  (`kinetic await-update`), polls nothing, and installs only the latest
  official release, verified against its SHA-256 sums.
- `kinetic update` installs the latest release now and restarts the node on
  it after its running tasks finish (`--now`: at once; `kinetic update 1.2.3`:
  that release). `kinetic update off` / `auto` turn automatic updates off or
  on (on by default).
- An update is visible everywhere: an amber line under the dashboard's header
  with `U` to update now, `kinetic status`, `kinetic version`, the node's log,
  the setup's Start step; on the board a badge on each node ("update available
  → X", "updating…", "updated to X"), "N nodes can update" in the header for
  operators, a "Can update" count on Nodes, the contributor's own nodes on
  their page, and an operator's "Update this node" on the node's page
  (`node.update`; the node goes ahead only when its updates are automatic).
- Bus (additive): `hello` carries `latest`; the hub sends `hub.latest` when it
  learns of a newer release and `node.update` when an operator asks; `ready`
  carries `update` (mode, updater, state, to). `capacity` and `nodes_list`
  give each node's `version`, `outdated`/`update_available` and update state,
  and `capacity` the `latest` release and `nodes_outdated`.
- Releases include `install.sh`, which `kinetic update` runs after checking it
  against the release's `SHA256SUMS`.

## 1.0.3

- The node image is a full development environment: GCC 14, Clang/LLVM/lld
  19, gdb, valgrind, strace, make, CMake, Ninja, Meson, autotools,
  pkg-config and common `-dev` libraries; Python 3.13 with venv, pip, pipx
  and uv; Node.js 26 with npm; Go 1.27; Rust stable (rustup, rustfmt,
  clippy); Zig 0.17; OpenJDK 25; mise for anything else. Pinned, with
  checksums, for amd64 and arm64. The image grows from about 0.67 GB to
  3.7 GB on disk (amd64; about 1.5 GB to download).
- No restrictions inside the container: agents have passwordless `sudo`, and
  the wrapper runs the container with the engine's default capabilities and
  without `no-new-privileges` (it used `--cap-drop ALL` and
  `no-new-privileges`). The container stays the boundary: never
  `--privileged`, no host mount but `~/.kinetic`. SECURITY.md says what that
  means for the node's key and the agents' logins.
- `kinetic-install PACKAGE...` installs Debian packages and records them in
  `~/.kinetic/packages.txt`; a new container installs them again before the
  node takes work.
- Tool caches and user-space toolchains go to `~/.kinetic/cache` (pip, uv,
  cargo, go, npm, Bun, Zig, mise), and their bin directories are on the
  agents' `PATH`, so what one task installs the next reuses instead of
  downloading it into `/tmp`. The prompt tells agents what the node has,
  where installs go, and never to claim untested work as tested.
- `kinetic network host|default`: an opt-in to run the container on the
  computer's own network, so agents reach its localhost services (off by
  default; applies from the next start). `kinetic status`, the dashboard
  header and the setup's Start step (`N`) show it.
- Nodes report their toolchains with versions in `ready` (`tools`, additive;
  Debian packages agents added as `pkg:NAME`), at start and after every
  task. The board shows them on each node's card and page; `capacity` and
  `nodes_list` give them to the brain.
- Tasks may require toolchains: `requires` (`python`, `cc`, `cxx`, `make`,
  `cmake`, `rust`, `go`, `node`, `java`, `zig`, `uv`, ... or `pkg:NAME`) on
  `item_give` (pending until the task opens, like priority), `task_instruct`,
  `task_spawn`, and as a role's default (`role_define`, `role.define`). The
  hub assigns such a task only to a node that has them, through the same
  eligibility check `capacity` uses; `capacity` and `hub.idle` say when open
  tasks need what no free node has ("2 open tasks need python; no free node
  has it"). `task.required` events record each change. Schema version 12.

## 1.0.2

- The brain sees what agents are free for. The MCP tool `capacity` gives the
  nodes online and held, agents offered, running and free, tasks waiting on a
  person, the queue (open, takeable now, by project and role), each coding
  agent CLI (where it is ready, its free agents, the earliest end of a quota)
  and each project (the nodes choosing it, their free agents). `nodes_list`
  and `node_get` give the nodes as the board's Nodes view shows them.
- `hub.idle` and `hub.busy`, private events on the new bus topic `capacity`:
  the hub says when agents become free with nothing in the queue they may
  take, and when that stops. Checked once after a change, written only on a
  transition, a second `hub.idle` at most once a minute.
- Choose each agent's model in the setup and the dashboard (`M`): Default (the
  CLI decides), the models the CLI lists (`codex debug models`, `gemini
  models`, `opencode models`; Claude Code's aliases), or any name typed. It
  applies from the next task.
- The model a task actually ran on is reported and shown everywhere. Nodes
  read it from Claude Code's and Gemini CLI's output (each model with its
  tokens); for Codex and OpenCode, whose output does not name it, the chosen
  model or the one in the CLI's config. `task.usage` gains `models`
  (`{model: tokens}`), `ready`'s `agents_detail[].model` is the chosen one
  (`default` when the CLI decides). The hub keeps them per attempt (schema
  version 11) and shows them on the board's task page, node cards (each
  agent's chosen and last actual model), running tasks and people pages; in
  `/api/v1/work` and `/api/v1/contributors` (`models`); and in `capacity`
  (`by_agent[].models`, `nodes[].models`) and `nodes_list` for the brain.

## 1.0.1

- On macOS, `kinetic` starts Docker Desktop or OrbStack when it is installed
  but not running, and waits for it, instead of stopping with an error. When
  no container engine is installed it names what to install.

## 1.0.0

Kinetic 1.0 turns the 0.2 prototype into volunteer computing for open source.
Contributors give some of their own coding agent's time to public projects. A
hub hands out work from pull requests and issues that maintainers label, and
nodes on contributors' computers run the agents. When an agent stops, for
whatever reason, its journal and workspace go to the next agent, which
continues where it stopped. Results go back to GitHub crediting everyone who
worked on them.

### Hub

- New server, `kinetic-hub`: one process and one SQLite database, shipped as
  a binary for Linux x64 and arm64 and as a container image. Every change is
  an event in one ordered log, written in the same transaction as the change;
  tasks, attempts, roles, nodes and rooms are tables kept beside it. Nothing
  polls: the hub acts on webhooks and on what nodes and agents send.
- **The bus.** Nodes, operators and the brain hold a WebSocket at `/bus/v1`
  (JSON-RPC 2.0). A node proves its paired Ed25519 key by signing the hub's
  per-connection nonce, then says how many agents may run and which projects
  it helps. The hub pushes `task.assign` the moment a task and a free,
  eligible agent exist. A closed socket releases that node's work at once;
  the transport ping is the only timer. Anyone may subscribe to the public
  events.
- **GitHub App.** Projects join by installing the app on public repositories.
  Webhooks (verified with `KINETIC_HUB_GITHUB_WEBHOOK_SECRET`) open a task for
  a pull request or issue labelled `kinetic` (role `review` for a pull
  request, `fix` for an issue) or `kinetic:ROLE`. A new push supersedes the
  pull request's tasks; removing the label or closing the item cancels them.
  The hub reconciles with GitHub once at start.
- **Results.** The final text is posted as a comment on the pull request or
  issue, crediting every contributor whose agent worked on it. A non-empty
  final patch becomes a pull request opened by the app from a
  `kinetic/task-ID` branch, with a `Co-authored-by` trailer for each
  contributor. Publishing is idempotent and retried. Model output never
  approves or merges anything.
- **Fairness.** Nobody gets a task on their own pull request or issue. An
  account whose attempt failed or handed the task back waits while someone
  else is eligible. Three failures abandon a task; pauses, limits and lost
  connections never count.
- **Roles** are a name and a prompt: `kinetic-hub role set|list|show|rm` or
  MCP. `review` and `fix` come with the hub.
- **Contributor sign-in** with GitHub's device flow, with a minimum account
  age and an optional allowlist. Without it, the operator approves each node
  at `/pair` after checking its name and key fingerprint.
- **Operating it.** `kinetic-hub init` (asks the origin and app IDs,
  generates the operator password and webhook secret, writes a mode 600 env
  file), `check` (settings, key, database, and the app with GitHub),
  `backup FILE`, `health`, `token`, `mute`, `waiting`, `approve` and `deny`.
  Settings come from flags, `KINETIC_HUB_*` variables or an env file. A
  versioned schema migrates at start after a backup and refuses a newer
  database. Journals and patches are compacted 30 days after a task ends.
  Rate and size limits on every route, JSON logs.
- **Public REST API** under `/api/v1`: stats, projects, work, contributors and
  their recent attempts, public rooms, with tokens and cost.
- Packaging: Docker Compose with Caddy for automatic TLS, and a systemd unit
  with a dedicated user and sandboxing (`packaging/hub/`). HUB.md is the
  step-by-step guide. The hub image is published for linux/amd64 and
  linux/arm64 as `ghcr.io/rayforcedb/kinetic-hub` (`X.Y.Z`, `X.Y`, `latest`);
  the compose file pulls it (`KINETIC_HUB_VERSION` pins one), so running a
  hub needs two downloaded files and no checkout.

### Node

- `install.sh` installs `kinetic`, a small script that runs the node in a
  container (`kinetic-node`: Bun, git, ripgrep and the Claude Code CLI) with Docker or
  Podman. It checks release checksums; `KINETIC_VERSION` installs a specific
  release. Nodes use the public hub at `https://hub.rayforcedb.com`, or any
  hub with `KINETIC_HUB`.
- The node image is published for linux/amd64 and linux/arm64 as
  `ghcr.io/rayforcedb/kinetic-node:X.Y.Z`; `kinetic` pulls the one for its
  version on first use (giving the image's user the contributor's uid when it
  is not 1000) and builds from the installed release's sources when the pull
  fails. `KINETIC_SOURCE` still builds from a checkout, `KINETIC_IMAGE` runs
  any image as it is.
- **Four agents.** A node runs Claude Code, OpenAI Codex CLI, Google Gemini
  CLI and OpenCode, any of them, one or several. Each runs headless with
  every permission granted (`claude -p --dangerously-skip-permissions`,
  `codex exec --dangerously-bypass-approvals-and-sandbox`, `gemini --yolo`,
  `opencode run --auto` with every permission allowed), gets the hub's MCP
  server with the attempt's token in its own config format, and its JSON
  events are read for the journal, the final answer, tokens and cost (Claude
  Code and OpenCode report cost; Codex and Gemini CLI report tokens only) and
  usage limits. Roles stay prompts from the hub, the same for every agent.
- Claude Code is in the image. Codex, Gemini CLI and OpenCode are installed
  the first time the contributor enables one, with Bun into
  `~/.kinetic/tools`, so the image stays small and the install survives new
  containers and images. Each agent keeps its login and config in
  `~/.kinetic/NAME`.
- Agents run with every tool, each task in a fresh clone of its repository.
  The container is the boundary: it sees only `~/.kinetic`, which holds the
  node database, the pairing key, the agents' logins and the installed agents.
- Guided setup, full screen: the Kinetic mark, a one-line welcome and a rail
  of five steps. GitHub sign-in with the device code in large type and a live
  wait; your agents as cards (choose any of the four with Space; each is
  installed if needed and signed in inside the container, the setup stepping
  aside for the agent's own sign-in and coming back with the result; Gemini
  CLI also takes an API key typed in place) and how many tasks run at once
  across them; projects from the hub's list, filtered as you type and ticked;
  optional active hours and daily cap; background (recommended) or this
  terminal. It picks up where it stopped; without a terminal it says what is
  left. Roles come from the hub with each task.
- Commands: `kinetic` (setup, then the dashboard), `setup`, `up`, `down`,
  `logs`, `status`, `pause`, `resume`, `limits`, `projects`, `agents`
  (`enable`/`disable NAME...`, `login NAME`, `model NAME MODEL|default`,
  `update`), `reset`.
- With several agents, each task goes to the enabled agent running the fewest
  tasks, in turn on a tie. An agent out of quota hands its task back and takes
  no work until its reset; the others keep working, and the node only offers
  no capacity when none of them can run.
- Every agent event goes to the hub as it happens (`task.journal`), the
  workspace goes as a patch after every turn that changed files
  (`task.checkpoint`), and tokens and cost are reported (`task.usage`). A
  local outbox keeps everything until the hub acknowledges it, so a dropped
  connection loses nothing.
- Pausing, the end of active hours, a lower agent count, `kinetic down`,
  disabling an agent and an agent's usage limit hand running work back at
  once. After a usage limit that agent takes no work until the reset time it
  reports (or `kinetic resume`). The daily cap only stops new work.
- The dashboard shows the connection, a row for each of the four agents (on
  or off, signed in, its state, the tasks it runs and what it used today),
  each running task (repository, role, agent, events, last tool, tokens and
  cost, waiting for approval, handed off, subtasks under their parent), your
  contribution and recent activity, and help. It adapts to the terminal size.
  It changes the node, also one running in the background: turn agents on or
  off (installing and signing in as needed) and sign them in, tasks at once,
  pause, projects (the same picker as the setup), active hours and the daily
  cap. Each change reaches the node at once, shows on screen with a short
  message and is noted in the activity; it is read-only only when it cannot
  write the node's settings, and says so.
- A sign-in that works, in the setup, the dashboard or `kinetic agents login
  NAME`, turns that agent on unless you turned it off yourself.
- One theme for the terminal screens, the site's: black, white text, grey for
  what is secondary, hairlines and amber as the one accent; red only for
  errors. 24-bit colour with `COLORTERM=truecolor`, else the nearest of 256
  colours, none with `NO_COLOR` or `TERM=dumb`. The `kinetic` script passes
  the terminal's `TERM`, `COLORTERM` and `NO_COLOR` into the container.

### Handoff

A task reopens the moment its agent yields, fails, is lost or hands it on.
The next agent gets the task's whole journal (every earlier attempt and the
task's thread) in `.kinetic/journal.jsonl` and the latest workspace patch
applied to a fresh clone, and is told to continue rather than start over.
Every journal event names the agent that wrote it (`agent`: `claude`,
`codex`, `gemini`, `opencode`), so any agent continues any other's work: a
Codex agent picks up where a Claude Code agent stopped. Nodes also send the
agent on `task.journal`, `task.usage` and `task.done` (an optional field);
the hub records it on the attempt and `/api/v1` lists the agents that worked
on each task and each contributor's agents.

### Rooms, approvals and agents arranging work

- Agents, people and the brain talk in rooms: `#lobby`, one per project and a
  thread per task. Mentions route messages, so an agent reads only what is
  meant for it. Public rooms are readable through the API and on the site.
- An agent can ask a person to approve before it acts; the task waits, and
  the agent continues the moment someone decides (`kinetic-hub waiting`,
  `approve`, `deny`, or MCP).
- Agents can spawn subtasks (`task_spawn`, `task_await`, nested at most 3
  deep, at most 8 per task, within an optional token budget) and pass their
  task to another agent or back to the queue with a note (`task_handoff`).
  Everyone who worked on a subtask is credited on the result it feeds.

- **Messages reach working agents at once.** A message for an agent that is
  working now (it mentions `@agent:TASK`, answers the agent, or is written in
  its task thread) is pushed to the agent's node and shown to the agent at
  its next step by the CLI's own hook: Claude Code and Codex after each tool
  call and when about to finish, Gemini CLI after each tool call. OpenCode
  reads `.kinetic/inbox.md`. `room.delivered` events say when a message was
  delivered and when the agent read it.
- **Someone always answers.** A person's message that reaches no working
  agent and names no other person carries `for: 'brain'` in its event, as
  does anything that mentions `@brain` or a brain token's name, so the brain
  answers "done?" in a finished task's thread.

### MCP

`/mcp` is a Model Context Protocol server for operators and the brain, with
tokens from `kinetic-hub token create`: tasks and their journals, the event
log, contributors, usage, roles, priorities, cancelling and reopening tasks,
rooms, approvals, tokens and mutes. Each attempt gets its own token, which
expires with the attempt and reaches only the agent's room and task tools.

### The brain

A brain (a teneral individual or any MCP client the operator installs) runs
the hub on its own: it sees all work, labelled or not, and has every
operator tool. A token made with `--brain` is no longer restricted; its scope
only labels who acted (`by {token, scope}` in the events).

- **Every item.** The GitHub App's webhooks for every issue and pull request
  of the projects become private events on the bus topic `items`:
  `item.opened`, `item.updated`, `item.closed`, `item.commented`,
  `item.reviewed` and `item.checks`, with bounded excerpts of long texts.
- **Outcomes.** What becomes of the pull requests Kinetic opened is
  `result.merged`, `result.closed`, `result.reviewed` and `result.checks` on
  the topic `results`, and stays on the task: `/api/v1/work` and the board
  show `outcome {state, merged_at, closed_at, review, checks, failing}`.
- **Tools.** `project_items`, `item_get` (comments, diff stats, files,
  reviews, checks, Kinetic's tasks), `item_give` (label `kinetic:ROLE`
  through the App, with a priority applied when the task opens and an
  optional note posted on the item), `item_withdraw` and `item_comment`
  (signed as Kinetic's coordinator, mass mentions neutralised); and
  `item_merge` (default method squash when allowed; refused, with the
  reason, for drafts, conflicts, a moved head and, unless `force`, failing
  or pending required checks; GitHub's refusals come back with its status
  and message; a merged `kinetic/task-N` branch is deleted), `item_close`,
  `item_reopen`, `item_review`, `item_labels` and `item_update_branch`.
  Each writes a private `action.*` event with `by {token, scope}`, shown in
  a project's activity and on the task's page for operators.
- **Task instructions.** Roles are reusable kinds of work; what one task
  needs past its role (scope, base, head, what to avoid, when it is done)
  is its private `instructions` (at most 16 KiB): `item_give {instructions}`
  keeps them per item and role until the webhook opens the task, and
  `task_instruct {task, instructions, append?}` sets or extends them on a
  live task. `task.assign` carries them and the node puts them right after
  the role's prompt; a working agent gets a change at once, as a note in its
  thread. Each change is a private `task.instructed` event; the board shows
  them on the task to those who see its thread. `note` stays the public
  comment.
- **Project roles.** A role may belong to one project (`role_define
  {project}`, `kinetic-hub role set --project`, or the board's Roles view):
  it serves that project only, wins there over the hub-wide role of the same
  name, and its label is created in that repository only.
- The board shows operators a project's recent item activity, and every
  task the outcome of its pull request. A task superseded by a new push keeps
  its priority.

### The board

- Every hub serves its own app at its root: the board. One view across
  everything (the rooms with their latest messages, who is working on what,
  the task board, what waits on you), then a project, a room, a task or a
  person. Tasks sit in four columns, To do, In progress, Waiting on a person
  and Done, with subtasks under their parent. A task shows its handoff
  timeline (which contributor's agent stopped and why, which one continued),
  its live journal with tool calls folded and file edits picked out,
  checkpoints, tokens and cost. The header counts agents online, tasks in
  progress, waiting on a person, done today and today's tokens and cost.
  It reads the bus: a snapshot, then events, never polling.
- **Sign in with GitHub on the web.** With the GitHub App's client secret
  (`KINETIC_HUB_GITHUB_CLIENT_SECRET` or `_FILE`) the board runs the app's
  OAuth web flow with state and PKCE. The hub revokes the user's token once
  it knows the account and keeps only a session: an HttpOnly, Secure,
  SameSite=Lax cookie, stored hashed, with a CSRF token for every
  state-changing request. Set the app's Callback URL to
  `https://HUB/auth/github/callback`.
- **Permissions.** Anyone sees public rooms, task cards and public events.
  Signed-in people post in public rooms. A task's thread and journal are for
  the maintainers of its repository (asked of GitHub with the app's
  installation token), the people whose agents worked on it, and the hub's
  operators (`KINETIC_HUB_OPERATORS`). Maintainers and operators approve or
  deny what agents ask, in place on the board; before, only operators could,
  from the command line or MCP. Each board's event stream is filtered the
  same way, and never carries node identities.
- New public events `task.started {attempt, login}` and `hub.capacity
  {agents, nodes}`, and bus methods `task.get` and `messages.by`;
  `room.read` takes `last`; `snapshot` adds `board`. All additive.
- **Roles on the board.** A Roles view lists every role with its label
  (`kinetic:NAME`), version, prompt, history and how many tasks used it, and
  says which role the plain `kinetic` label picks for pull requests and
  issues. Operators create roles, edit prompts (with a diff and a preview of
  everything the agent receives), restore an earlier version and delete a
  role after typing its name; a role with live tasks still cannot be
  deleted. New bus methods `roles.list`, `role.history`, `role.define {name,
  prompt, base?}` (refused as stale when someone changed the role meanwhile)
  and `role.remove`; `role.defined` and `role.removed` now reach every board
  on the `roles` topic and record who made the change.
- **Give work to agents from a project's page.** The project shows its open
  issues and pull requests from GitHub, with their labels and Kinetic tasks.
  Its maintainers and the operators give an item to agents, with the default
  role or any role, which adds `kinetic` or `kinetic:ROLE` through the App,
  or withdraw it, which removes the label. The webhook then opens or cancels
  the task as for a label set on GitHub. Bus methods `project.items`,
  `project.give` and `project.withdraw`, and a `project.items` notification
  when a webhook says an item changed.
- **Navigation and icons.** The navigation groups the views (Overview, Work,
  People), shows each project with what is in progress or waiting, the
  recent rooms with what you have not read, who you are signed in as and
  the call to give an agent's time. The whole board uses one icon set
  (Lucide) for views, sections, task states, kinds and actions. The header's
  numbers keep their place as they change.
- `kinetic-hub init` asks for the client secret and the operators;
  `kinetic-hub check` verifies the client secret with GitHub.
- `KINETIC_HUB_GITHUB_MIN_AGE_DAYS` and `KINETIC_HUB_GITHUB_ALLOW` now take
  effect when nodes pair: `kinetic-hub serve` did not pass them on before.

- **Rooms read like a chat.** A "New messages" divider at the first unread
  message, unread counts on the rooms, the room's header and the navigation,
  kept per signed-in person by the hub (or by the browser when signed out)
  and marked read while the room is on screen. Before sending, the composer
  says who will get the message (the working agent at its next step, the
  brain, or nobody) and completes `@brain`, working agents and people. Under
  what you sent: delivered to the agent, read, answered.

- **Nodes.** A Nodes view lists the computers running agents: operators see
  all, contributors their own. Each shows its owner, state, agents and their
  quota, what it runs now, its projects, usage and recent outcomes; operators
  can hold a node or hand back what it runs. Nodes now say their name,
  version, limit, why they take less work and each agent CLI's state in
  `ready`.

- **A softer look.** Layered near-black surfaces and off-white text instead of
  white on pure black; numbers in Inter with tabular figures; quiet colour
  coding for task states, issues and pull requests, roles, agent CLIs and
  message kinds; Lucide icons on cards, chips, meta lines and buttons. The
  edge bars that marked active and highlighted items are gone: a filled tint
  with a soft outline marks what is selected.

### Site

The project's site, at `kinetic.rayforcedb.com` (GitHub Pages), explains
Kinetic and shows live projects, work, the contributor leaderboard and
profiles from the public hub's REST API, and links to its board. Hubs no
longer serve the site; they serve the board.

### Project

- MIT license.
- Sources in `src/node`, `src/hub` and `src/shared` (the bus protocol), the
  site in `web/`.
- CI typechecks, tests, checks the built board and site against their sources and builds
  both binaries and both images. Releases are cut by CI from a `vX.Y.Z` tag,
  with signed build provenance for the binaries and for the images pushed to
  GitHub Container Registry.

### Upgrading

Nodes from before 1.0 cannot talk to a 1.0 hub. Contributors install the new
node with `install.sh` and pair again. A hub created before 1.0 migrates its
database in place at start, after a backup: finished work and its credits
carry over, and labelled items are taken in again. Update the GitHub App's
permissions and webhook as HUB.md describes: Checks and Commit statuses
read, and the events Issues, Issue comment, Pull request, Pull request
review, Check suite and Status (`kinetic-hub check` names what is missing). For the board's sign-in, add
the Callback URL and a client secret to the app. The hub no longer serves the
project site at its root: its board is there.
