import * as L from "lucide-react";
import { KindIcon, NavIcon } from "../icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, GitCompare, Pencil, Plus, Tag, Trash, Undo2 } from "lucide-react";
import { call, callWhenLive, HubError, onEvent, signInUrl, useHub } from "../hub";
import { ago, count } from "../format";
import { go, rolePath } from "../route";
import type { Reserve, Role, Rule, RolesList, RoleVersion } from "../types";
import { Avatar, Empty, Link, Section, useTick } from "../ui";

// Roles (HUB.md, Roles on the board): a name and a prompt. Anyone reads them;
// the hub's operators create, edit, restore and delete them. Every change is a
// role.defined or role.removed event, so the history comes from the log and
// every open board updates live.

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_PROMPT = 32 * 1024;
const KIND = { pr: "pull requests", issue: "issues" } as const;
const bytes = (s: string) => new TextEncoder().encode(s).length;
const kib = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`);
const errorText = (e: unknown) => (e instanceof HubError ? e.message : "Could not reach the hub");

/** The hub's roles, kept current by role events and task changes. */
function useRoles() {
  const [list, setList] = useState<RolesList | null>(null);
  const [error, setError] = useState("");
  const { status } = useHub();
  useEffect(() => {
    let off = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => callWhenLive<RolesList>("roles.list").then((l) => { if (!off) { setList(l); setError(""); } }, (e) => !off && setError(errorText(e)));
    load();
    const stop = onEvent((e) => {
      // Role changes at once; task counts a moment later, in one go.
      if (e.type.startsWith("role.") || e.type.startsWith("rule.")) load();
      else if (e.type === "task.opened" || e.type === "task.done" || e.type === "task.cancelled" || e.type === "task.abandoned" || e.type === "task.superseded") {
        clearTimeout(timer);
        timer = setTimeout(load, 800);
      }
    });
    return () => { off = true; stop(); clearTimeout(timer); };
  }, [status === "live"]);
  return { list, error, reload: () => callWhenLive<RolesList>("roles.list").then(setList) };
}

function LabelChip({ name }: { name: string }) {
  return <code className="label-chip"><Tag aria-hidden="true" />{name}</code>;
}

/** How maintainers ask for a role, and which role each kind gets by default. */
function HowLabels({ defaults }: { defaults: { pr: string; issue: string } }) {
  return (
    <div className="how">
      <div className="how-row">
        <LabelChip name="kinetic" />
        <span className="how-arrow" aria-hidden="true">→</span>
        <span>on a pull request: <Link to={rolePath(defaults.pr)}><strong className="mono-name">{defaults.pr}</strong></Link></span>
      </div>
      <div className="how-row">
        <LabelChip name="kinetic" />
        <span className="how-arrow" aria-hidden="true">→</span>
        <span>on an issue: <Link to={rolePath(defaults.issue)}><strong className="mono-name">{defaults.issue}</strong></Link></span>
      </div>
      <div className="how-row">
        <LabelChip name="kinetic:NAME" />
        <span className="how-arrow" aria-hidden="true">→</span>
        <span>the role <strong className="mono-name">NAME</strong>, on either</span>
      </div>
      <p className="how-note">Maintainers add the label on GitHub; the next free agent takes the task with that role's prompt. The hub creates the label <code>kinetic:NAME</code> in every project when a role is defined (only in its project, for a project's own role), so there is nothing to set up. Removing the label, or closing the item, stops the work.</p>
      <p className="how-note">A role may belong to one project: it serves only that project, and there it wins over a hub-wide role of the same name.</p>
    </div>
  );
}

/** Where a role applies: one project, or the whole hub. */
function Scope({ project }: { project: string | null }) {
  return project ? <span className="tag scope" title={`Only for tasks in ${project}`}><L.FolderGit2 aria-hidden="true" />{project}</span> : <span className="tag scope muted-tag"><L.Globe aria-hidden="true" />hub-wide</span>;
}

function RoleTags({ r }: { r: Role }) {
  return (
    <>
      <Scope project={r.project} />
      {r.default_for.map((k) => <span key={k} className="tag hand">default for {KIND[k]}</span>)}
      {r.builtin && <span className="tag">built in</span>}
    </>
  );
}

function Uses({ r }: { r: Role }) {
  return (
    <span>
      {r.tasks.total ? count(r.tasks.total, "task") : "no tasks yet"}
      {r.tasks.live > 0 && <span className="accent"> · {r.tasks.live} live</span>}
    </span>
  );
}

export function Roles() {
  useTick();
  const s = useHub();
  const { list, error } = useRoles();
  const [creating, setCreating] = useState(false);
  const canEdit = !!list?.can_edit;
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Roles</p>
          <h1>Roles on this hub</h1>
          <p className="lede">A role is a name and a prompt, nothing more. Every task has one: the agent that takes the task starts from the role's prompt, followed by what the node adds about the task. Prompts are public, like everything agents publish.</p>
        </div>
        {canEdit ? (
          !creating && (
            <button type="button" className="btn primary" onClick={() => setCreating(true)}>
              <Plus aria-hidden="true" /> New role
            </button>
          )
        ) : (
          <p className="head-note">
            {s.session.user
              ? "Only the hub's operators (KINETIC_HUB_OPERATORS) create and change roles. You can read every role and its history."
              : s.session.signIn
                ? <>The hub's operators create and change roles here. <a href={signInUrl()}>Sign in</a> if you are one.</>
                : "Operators change roles with kinetic-hub role set, or the MCP tool role_define."}
          </p>
        )}
      </div>
      {creating && list && (
        <Section title="New role" id="r-new" icon={L.Plus}>
          <Editor
            existing={list.roles.map((r) => key(r.name, r.project))}
            projects={list.projects ?? []}
            onCancel={() => setCreating(false)}
            onSaved={(name, project) => { setCreating(false); go(rolePath(name, project)); }}
          />
        </Section>
      )}
      <div className="roles-layout">
        <div>
          {error && !list && <p className="error" role="alert">{error}</p>}
          {list && list.roles.length === 0 ? (
            <Empty pic="badge" title="No roles.">
              <p>Without roles, labels open no tasks. {canEdit ? "Create one above." : "An operator creates them."}</p>
            </Empty>
          ) : (
            <ul className="role-cards" aria-busy={!list}>
              {(list?.roles ?? []).map((r) => (
                <li key={key(r.name, r.project)} className={`rcard ${r.default_for.length ? "is-default" : ""}`}>
                  <div className="rcard-top">
                    <h2 className="rcard-name"><Link to={rolePath(r.name, r.project)}>{r.name}</Link></h2>
                    <span className="mono muted">v{r.version}</span>
                  </div>
                  <div className="rcard-tags"><LabelChip name={r.label} /><RoleTags r={r} /></div>
                  <p className="rcard-prompt">{r.prompt}</p>
                  <p className="rcard-foot">
                    <Uses r={r} />
                    <span title={new Date(r.updated_at).toLocaleString()}>changed {ago(r.updated_at)}</span>
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
        <aside className="roles-side">
          <Section title="How maintainers ask for a role" id="r-how" icon={KindIcon.label}>
            <HowLabels defaults={list?.defaults ?? { pr: "review", issue: "fix" }} />
          </Section>
          {list?.reserve && (
            <Section title="Reserve" id="r-reserve" icon={L.Gauge}>
              <ReserveView r={list.reserve} />
            </Section>
          )}
        </aside>
      </div>
      <Section title={`Pipeline rules${list?.rules?.length ? ` · ${list.rules.length}` : ""}`} id="r-rules" icon={L.Workflow}>
        <RulesView rules={list?.rules ?? []} />
      </Section>
    </div>
  );
}

/** The follow-ups the hub opens by itself: on which triggers, for which items, which roles. */
function RulesView({ rules }: { rules: Rule[] }) {
  if (!rules.length)
    return <p className="how-note">No rules yet. A rule opens routine follow-ups without anyone assigning them, for example a review and audits on every head of a pull request Kinetic opened. Operators define them with the MCP tool rule_define or kinetic-hub rule set.</p>;
  const filters = (w: Rule["when"]) => [
    w.draft ? "drafts too" : null, w.bots === false ? "not by bots" : null,
    w.labels?.length ? `labels ${w.labels.join(", ")}` : null, w.not_labels?.length ? `not ${w.not_labels.join(", ")}` : null,
    w.paths?.length ? `paths ${w.paths.join(", ")}` : null, w.base?.length ? `base ${w.base.join(", ")}` : null,
  ].filter(Boolean).join(" · ");
  return (
    <ul className="rule-list">
      {rules.map((r) => (
        <li key={key(r.name, r.project)} className="rule">
          <div className="rule-top">
            <strong className="mono-name">{r.name}</strong>
            <Scope project={r.project} />
            <span className="mono muted">v{r.version}</span>
          </div>
          <p className="rule-line">
            <span className="muted">on</span> {r.on.map((t) => <code key={t} className="label-chip">{t}</code>)}
            <span className="how-arrow" aria-hidden="true">→</span>
            {r.roles.map((x) => (
              <span key={x.role} title={[x.requires?.length ? `needs ${x.requires.join(", ")}` : "", x.priority ? `priority ${x.priority}` : "", x.instructions ? "with instructions" : ""].filter(Boolean).join(" · ") || undefined}>
                <Link to={rolePath(x.role, r.project)} className="tag">{x.role}</Link>
              </span>
            ))}
          </p>
          {filters(r.when) && <p className="rule-when muted">{filters(r.when)}</p>}
          <p className="rcard-foot">
            <span>{r.fired ? `${count(r.fired, "task")} opened` : "nothing opened yet"}{r.last_fired_at ? `, last ${ago(r.last_fired_at)}` : ""}</span>
            <span title={new Date(r.updated_at).toLocaleString()}>changed {ago(r.updated_at)}</span>
          </p>
        </li>
      ))}
    </ul>
  );
}

/** Free slots no open task can fill, and what would fill them. */
function ReserveView({ r }: { r: Reserve }) {
  return (
    <div className="reserve">
      <p><strong className={r.deficit ? "warn" : ""}>{r.deficit ? `${r.deficit} of ${count(r.free, "free slot")} without work` : r.free ? `${count(r.free, "free slot")}, all with work` : "No free slots"}</strong> <span className="muted">· {r.running} running, {r.open} open</span></p>
      {r.replenish.length > 0 && <ul className="plain-list">{r.replenish.map((x) => <li key={x}>{x}</li>)}</ul>}
    </div>
  );
}

const key = (name: string, project: string | null | undefined) => `${name} ${(project ?? "").toLowerCase()}`;

export function RoleView({ name, project }: { name: string; project?: string }) {
  useTick();
  const { list, error } = useRoles();
  const [history, setHistory] = useState<RoleVersion[] | null>(null);
  const [editing, setEditing] = useState<{ prompt: string; from?: number } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [diffWith, setDiffWith] = useState<number | null>(null);
  const role = list?.roles.find((r) => key(r.name, r.project) === key(name, project));
  const canEdit = !!list?.can_edit;
  useEffect(() => {
    let off = false;
    const load = () => callWhenLive<{ versions: RoleVersion[] }>("role.history", project ? { name, project } : { name }).then((h) => !off && setHistory(h.versions), () => !off && setHistory([]));
    load();
    const stop = onEvent((e) => { if (e.type.startsWith("role.") && e.subject === name) load(); });
    return () => { off = true; stop(); };
  }, [name, project]);

  if (!list) return <div className="page"><p className="quiet">{error || "Loading the role..."}</p></div>;
  const removed = history?.[0]?.type === "role.removed" ? history[0] : null;
  const versions = (history ?? []).filter((v) => v.type === "role.defined");
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent"><Link to="/roles">Roles</Link> <span className="muted">/</span> {role ? `version ${role.version}` : "not defined"}</p>
          <h1 className="repo-title">{name}</h1>
          <div className="rcard-tags head-tags">
            <LabelChip name={`kinetic:${name}`} />
            {role ? <RoleTags r={role} /> : <Scope project={project ?? null} />}
          </div>
        </div>
        {canEdit && role && !editing && !deleting && (
          <div className="head-actions">
            <button type="button" className="btn primary" onClick={() => setEditing({ prompt: role.prompt })}><Pencil aria-hidden="true" /> Edit prompt</button>
            <button type="button" className="btn danger" onClick={() => setDeleting(true)}><Trash aria-hidden="true" /> Delete</button>
          </div>
        )}
      </div>
      {!role ? (
        <Empty pic="badge" title={removed ? "This role was deleted." : "There is no such role."}>
          <p>
            {removed ? <>Deleted {ago(removed.ts)}{removed.by ? <> by @{removed.by}</> : null}. Labels <code>kinetic:{name}</code> open no tasks now. </> : null}
            {canEdit && versions.length ? "Restore one of its versions below to define it again. " : null}
            <Link to="/roles">See every role</Link>.
          </p>
        </Empty>
      ) : (
        <div className="role-page">
          <div>
            {deleting && <DeleteRole role={role} onCancel={() => setDeleting(false)} />}
            {editing ? (
              <Section title={editing.from !== undefined ? `Edit prompt, starting from version ${editing.from}` : "Edit prompt"} id="r-edit" icon={L.Pencil}>
                <Editor role={role} initial={editing.prompt} projects={list.projects ?? []} onCancel={() => setEditing(null)} onSaved={() => setEditing(null)} />
              </Section>
            ) : (
              <Section title="Prompt" id="r-prompt" icon={KindIcon.role} action={<span className="mono muted">{kib(bytes(role.prompt))}</span>}>
                <pre className="prompt-view">{role.prompt}</pre>
              </Section>
            )}
            <Section title={`History · ${versions.length}`} id="r-history" icon={L.Clock}>
              {!history ? <p className="quiet">Loading...</p> : (
                <ol className="versions">
                  {history.map((v) => (
                    <li key={v.seq} className={`ver ${v.type === "role.removed" ? "ver-removed" : ""} ${role && v.version === role.version && v === versions[0] ? "ver-current" : ""}`}>
                      <div className="ver-head">
                        <span className="ver-n">{v.type === "role.removed" ? "deleted" : `v${v.version}`}</span>
                        {v === versions[0] && v.type === "role.defined" && <span className="tag hand">current</span>}
                        <span className="muted small" title={new Date(v.ts).toLocaleString()}>{ago(v.ts)}</span>
                        {v.by ? <span className="ver-by small"><Avatar login={v.by} size={18} />@{v.by}</span> : <span className="muted small">{v.type === "role.defined" && v.version === 1 && !v.by ? "by the hub or an operator token" : "by an operator token"}</span>}
                        {v.type === "role.defined" && v !== versions[0] && (
                          <span className="ver-actions">
                            <button type="button" className="btn small" aria-expanded={diffWith === v.seq} onClick={() => setDiffWith(diffWith === v.seq ? null : v.seq)}>
                              <GitCompare aria-hidden="true" /> {diffWith === v.seq ? "Hide changes" : "Compare with current"}
                            </button>
                            {canEdit && (
                              <button type="button" className="btn small" onClick={() => { setDeleting(false); setEditing({ prompt: v.prompt ?? "", from: v.version ?? undefined }); scrollTo({ top: 0, behavior: "smooth" }); }}>
                                <Undo2 aria-hidden="true" /> Restore
                              </button>
                            )}
                          </span>
                        )}
                      </div>
                      {diffWith === v.seq && <Diff before={v.prompt ?? ""} after={role.prompt} beforeLabel={`v${v.version}`} afterLabel={`v${role.version} (current)`} />}
                    </li>
                  ))}
                </ol>
              )}
            </Section>
          </div>
          <aside className="task-side">
            <dl className="facts">
              <div><dt>Version</dt><dd>{role.version}</dd></div>
              <div><dt>Changed</dt><dd title={new Date(role.updated_at).toLocaleString()}>{ago(role.updated_at)}</dd></div>
              <div><dt>Label</dt><dd><code>{role.label}</code></dd></div>
              <div><dt>Applies to</dt><dd>{role.project ? <>tasks in <Link to={`/p/${role.project}`}>{role.project}</Link> only</> : "every project (unless one has its own role of this name)"}</dd></div>
              <div><dt>Tasks</dt><dd><Uses r={role} /></dd></div>
              <div><dt>Default for</dt><dd>{role.default_for.length ? role.default_for.map((k) => `${KIND[k]} labelled kinetic`).join(", ") : <span className="muted">none</span>}</dd></div>
            </dl>
            <Section title="How maintainers ask for it" id="r-how" icon={KindIcon.label}>
              <p className="side-note small">Add the label <code>{role.label}</code> to a pull request or an issue{role.default_for.length ? <>, or plain <code>kinetic</code> to {role.default_for.map((k) => k === "pr" ? "a pull request" : "an issue").join(" or ")}</> : null}. A change to the prompt applies to tasks assigned from then on; work already running keeps the prompt it started with.</p>
            </Section>
            <AddedByNode />
          </aside>
        </div>
      )}
    </div>
  );
}

/** Delete, with what it means: live tasks refuse it, built-in roles leave the plain kinetic label with nothing to open. */
function DeleteRole({ role, onCancel }: { role: Role; onCancel: () => void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const live = role.tasks.live;
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await call("role.remove", role.project ? { name: role.name, project: role.project } : { name: role.name });
      go("/roles");
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <div className="danger-box" role="region" aria-labelledby="r-del">
      <h2 id="r-del" className="label"><AlertTriangle aria-hidden="true" /> Delete the role {role.name}</h2>
      {live > 0 ? (
        <p>It has {count(live, "live task")}: the hub refuses to delete a role while tasks use it. Cancel them, or wait until they end.</p>
      ) : (
        <>
          <ul className="danger-list">
            <li>Labels <code>{role.label}</code> stay on GitHub but open no tasks{role.project ? <> in {role.project}, unless the hub has a role named {role.name}</> : null}.</li>
            {role.default_for.map((k) => (
              <li key={k}><strong>The plain <code>kinetic</code> label on {KIND[k]} opens nothing</strong> until a role named {role.name} exists again.</li>
            ))}
            {role.builtin && <li>{role.name} is built in; the hub does not bring it back on its own. Its history stays, and you can restore it from there.</li>}
            <li>Finished tasks keep it in their record.</li>
          </ul>
          <label className="field">
            <span className="field-label">Type <strong className="mono-name">{role.name}</strong> to confirm</span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} autoFocus />
          </label>
        </>
      )}
      <div className="row-actions">
        {live === 0 && <button type="button" className="btn danger solid" disabled={busy || typed !== role.name} onClick={remove}>{busy ? "Deleting..." : "Delete role"}</button>}
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** What the node puts after the role's prompt (src/node/agent-run.ts, buildPrompt). */
function AddedByNode() {
  return (
    <Section title="What the node adds after it" id="r-added" icon={L.Layers}>
      <ul className="added">
        <li><strong>The task's instructions</strong>, when the lead or an operator gave some: what this one task needs past the role (scope, base, head, what to avoid, when it is done). Private, unlike the role's prompt.</li>
        <li><strong>Who the agent reports to</strong>: the hub's lead, by name, who assigns its work, sets priorities and accepts results, and how to reach it (@ its name). The same for a fresh agent and one that continues.</li>
        <li><strong>The task</strong>: pull request or issue, its number, repository and title, and its GitHub link.</li>
        <li><strong>The checkout</strong>: the repository is cloned in the agent's working directory at the task's commit (and the base branch, for a pull request).</li>
        <li><strong>The description</strong> of the pull request or issue, when it has one.</li>
        <li><strong>A continuation note</strong> when another agent stopped part-way: where its journal is, that its changes are already applied, and to carry on rather than start over.</li>
        <li><strong>The Kinetic tools</strong>, when the hub offers MCP: rooms to ask in, task notes, approval before risky steps, subtasks and handoffs.</li>
        <li><strong>The ground rules</strong>: work in this directory, do not push or open pull requests; the working tree becomes the pull request and the final message is posted on GitHub.</li>
      </ul>
    </Section>
  );
}

const GUIDE = [
  ["Who the agent is and for whom", "\"You are reviewing a pull request for its maintainers.\""],
  ["What done looks like", "the one thing it must deliver, and what its final message should say"],
  ["How to check its work", "build, run the tests, reproduce the bug first"],
  ["Limits", "what not to touch, when to stop and explain instead of changing code"],
  ["The answer's shape", "a verdict first, then a list; Markdown, since it is posted on GitHub"],
];

/** Create a role or change its prompt. */
function Editor({ role, initial, existing = [], projects = [], onCancel, onSaved }: { role?: Role; initial?: string; existing?: string[]; projects?: string[]; onCancel: () => void; onSaved: (name: string, project: string | null) => void }) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState("");
  const project = role ? role.project : scope || null;
  const [prompt, setPrompt] = useState(initial ?? role?.prompt ?? "");
  const [tab, setTab] = useState<"write" | "changes" | "agent">("write");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const finalName = role?.name ?? name;
  const size = bytes(prompt);
  const nameProblem = role ? "" : !name ? "Give it a name." : !NAME.test(name) ? "Lowercase letters, digits and dashes, starting with a letter, at most 32." : existing.includes(key(name, project)) ? `A role named ${name} already exists${project ? ` in ${project}` : ""}.` : "";
  const promptProblem = !prompt.trim() ? "Write the prompt." : size > MAX_PROMPT ? `At most 32 KiB; this is ${kib(size)}.` : "";
  const unchanged = !!role && prompt === role.prompt;
  const dirty = role ? prompt !== role.prompt : !!(name || prompt);
  useEffect(() => { area.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [dirty]);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await call("role.define", { name: finalName, prompt, base: role?.version ?? 0, ...(project ? { project } : {}) });
      onSaved(finalName, project);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => { if (!dirty || confirm("Discard your changes?")) onCancel(); };
  return (
    <form className="editor" onSubmit={(e) => { e.preventDefault(); if (!nameProblem && !promptProblem && !unchanged) void save(); }}>
      <div className="editor-main">
        {!role && (
          <label className="field">
            <span className="field-label">Name</span>
            <span className="name-row">
              <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="triage" maxLength={32} autoComplete="off" spellCheck={false}
                aria-invalid={!!name && !!nameProblem} aria-describedby="role-name-help" />
              <span className="muted small" id="role-name-help">Maintainers will ask for it with <code>kinetic:{name || "NAME"}</code>.</span>
            </span>
            {name && nameProblem && <span className="error">{nameProblem}</span>}
          </label>
        )}
        {!role && (
          <label className="field">
            <span className="field-label">Applies to</span>
            <span className="name-row">
              <select value={scope} onChange={(e) => setScope(e.target.value)} aria-describedby="role-scope-help">
                <option value="">Every project (hub-wide)</option>
                {projects.map((p) => <option key={p} value={p}>Only {p}</option>)}
              </select>
              <span className="muted small" id="role-scope-help">{scope ? <>Its label is created in {scope} only, and there it wins over a hub-wide role of the same name.</> : "Its label is created in every project."}</span>
            </span>
          </label>
        )}
        <div className="editor-tabs">
          <div className="seg" role="tablist" aria-label="Prompt">
            <button type="button" role="tab" aria-selected={tab === "write"} className={tab === "write" ? "on" : undefined} onClick={() => setTab("write")}>Prompt</button>
            {role && <button type="button" role="tab" aria-selected={tab === "changes"} className={tab === "changes" ? "on" : undefined} onClick={() => setTab("changes")}>Changes</button>}
            <button type="button" role="tab" aria-selected={tab === "agent"} className={tab === "agent" ? "on" : undefined} onClick={() => setTab("agent")}>What the agent gets</button>
          </div>
          <span className={`mono small ${size > MAX_PROMPT ? "accent" : "muted"}`}>{kib(size)} of 32 KiB</span>
        </div>
        {tab === "write" && (
          <textarea ref={area} className="prompt-edit" value={prompt} onChange={(e) => setPrompt(e.target.value)} spellCheck={false} aria-label="The role's prompt"
            placeholder={"You are triaging a GitHub issue for its maintainers. ...\n\n- What to look at first\n- How to check your work\n- What not to do\n\nYour final answer is posted on the issue: ..."} />
        )}
        {tab === "changes" && role && <Diff before={role.prompt} after={prompt} beforeLabel={`v${role.version} (current)`} afterLabel="your edit" />}
        {tab === "agent" && <AgentPreview name={finalName || "NAME"} prompt={prompt} />}
        <div className="row-actions">
          <button type="submit" className="btn primary" disabled={busy || !!nameProblem || !!promptProblem || unchanged}>
            {busy ? "Saving..." : role ? `Save as version ${role.version + 1}` : "Create role"}
          </button>
          <button type="button" className="btn" onClick={cancel}>Cancel</button>
          {promptProblem && prompt && <span className="error inline">{promptProblem}</span>}
          {unchanged && <span className="muted small">No changes yet.</span>}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </div>
      <aside className="editor-guide">
        <p className="label">A good role prompt says</p>
        <ul className="guide">
          {GUIDE.map(([k, v]) => <li key={k}><strong>{k}</strong>: {v}</li>)}
        </ul>
        <p className="label">Leave out</p>
        <p className="small muted">The repository, the item, its text and how to deliver: the node adds those after your prompt for every task (see "What the agent gets"). Anything about one item only (its scope, branch, head): that goes in the task's instructions, so the role stays reusable. Secrets: prompts are public.</p>
      </aside>
    </form>
  );
}

/** The whole prompt an agent starts from, with the parts the node fills in shown as placeholders. */
function AgentPreview({ name, prompt }: { name: string; prompt: string }) {
  const { lead } = useHub();
  const slot = (t: string) => <span className="slot">{t}</span>;
  const l = lead.name || "the lead";
  return (
    <div className="agent-preview" aria-label={`What an agent with the role ${name} receives`}>
      <pre className="prompt-view own">{prompt.trim() || "(your prompt)"}</pre>
      <pre className="prompt-view added-part">
        {"## Instructions for this task\n\n"}{slot("when the lead or an operator gave some: scope, base, head, what to avoid, when it is done")}{"\n\n"}
        {`## Who you report to\n\nYou report to ${l}, the ${lead.title}, who assigns your work, sets its priorities and accepts your results. Report blockers, findings and results to ${l}`}{slot(`: mention @${l} in a room, with the hub's MCP`)}{"\n\n"}
        {"---\nTask: "}{slot("pull request|issue")}{" #"}{slot("number")}{" in "}{slot("owner/repo")}{": "}{slot("title")}
        {"\nLink: https://github.com/"}{slot("owner/repo")}{"/"}{slot("pull|issues")}{"/"}{slot("number")}
        {"\nThe repository is checked out in the current directory at "}{slot("commit")}{" (base "}{slot("branch")}{")."}
        {"\n\nThe "}{slot("pull request|issue")}{"'s description:\n"}{slot("its body, when it has one")}
        {"\n\n"}{slot("if another agent stopped part-way: where its journal is, that its changes are applied, continue rather than start over")}
        {"\n\n"}{slot("with the hub's MCP: rooms, task notes, approval_request before risky steps, task_spawn, task_handoff")}
        {"\n\nWork in this directory. Do not push and do not open pull requests yourself: the changes you leave in the working tree are collected and proposed as a pull request, and your final message is posted on the "}{slot("pull request|issue")}{". End with that final message."}
      </pre>
    </div>
  );
}

type Line = { op: " " | "-" | "+"; text: string };
/** A line diff (longest common subsequence); prompts are at most 32 KiB. */
export function diffLines(a: string, b: string): Line[] {
  const x = a.split("\n"), y = b.split("\n");
  const n = x.length, m = y.length;
  if (n * m > 4_000_000) return [...x.map((t) => ({ op: "-" as const, text: t })), ...y.map((t) => ({ op: "+" as const, text: t }))];
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = x[i] === y[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: Line[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ op: " ", text: x[i]! }); i++; j++; }
    else if (L[i + 1]![j]! >= L[i]![j + 1]!) out.push({ op: "-", text: x[i++]! });
    else out.push({ op: "+", text: y[j++]! });
  }
  while (i < n) out.push({ op: "-", text: x[i++]! });
  while (j < m) out.push({ op: "+", text: y[j++]! });
  return out;
}

function Diff({ before, after, beforeLabel, afterLabel }: { before: string; after: string; beforeLabel: string; afterLabel: string }) {
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  const added = lines.filter((l) => l.op === "+").length, removed = lines.filter((l) => l.op === "-").length;
  return (
    <div className="diff">
      <p className="diff-head mono">
        <span className="del">− {beforeLabel}</span> <span className="ins">+ {afterLabel}</span>
        <span className="muted">{added || removed ? `${count(added, "line")} added, ${count(removed, "line")} removed` : "identical"}</span>
      </p>
      <pre className="diff-body">
        {lines.map((l, k) => (
          <span key={k} className={l.op === "+" ? "ins" : l.op === "-" ? "del" : undefined}>{l.op} {l.text}{"\n"}</span>
        ))}
      </pre>
    </div>
  );
}
