// The board's one icon set: Lucide, drawn at one stroke width (style.css sets
// svg.lucide to 1.75) on three sizes (12, 14, 16 px, set by the surrounding
// class). Brand marks of the agent CLIs stay as they are (ui.tsx, AgentMark).
// Views take their icons from here, so one meaning has one icon everywhere.
import {
  Activity, ArrowRightLeft, Ban, Bot, BrainCircuit, Bug, Lightbulb, NotebookPen, CircleCheck, CircleDashed, CircleDot, CircleSlash, CircleX, Columns3, Coins, FileText, FolderGit2,
  GitPullRequest, GitPullRequestDraft, Hand, Server, Hash, Inbox, LayoutGrid, Lock, MessagesSquare, ScrollText, Tag, Users, Wrench, CircleDotDashed,
  type LucideIcon,
} from "lucide-react";

export const NavIcon = {
  everything: LayoutGrid,
  tasks: Columns3,
  waiting: Inbox,
  lead: BrainCircuit,
  control: MessagesSquare,
  projects: FolderGit2,
  rooms: MessagesSquare,
  roles: ScrollText,
  people: Users,
  nodes: Server,
  findings: Bug,
  recommendations: Lightbulb,
  memory: NotebookPen,
} satisfies Record<string, LucideIcon>;

/** Each task state's icon (and the board's column icons). */
export const StateIcon: Record<string, LucideIcon> = {
  open: CircleDashed,
  assigned: CircleDot,
  waiting: Hand,
  done: CircleCheck,
  abandoned: CircleX,
  cancelled: CircleSlash,
  superseded: Ban,
};
export const ColumnIcon: Record<string, LucideIcon> = { todo: CircleDashed, doing: CircleDot, waiting: Hand, done: CircleCheck, closed: CircleSlash };

/** What a thing is, wherever it shows. */
export const KindIcon = {
  issue: CircleDotDashed,
  pr: GitPullRequest,
  draft: GitPullRequestDraft,
  room: Hash,
  privateRoom: Lock,
  role: ScrollText,
  label: Tag,
  agent: Bot,
  person: Users,
  handoff: ArrowRightLeft,
  journal: FileText,
  usage: Coins,
  live: Activity,
  tool: Wrench,
} satisfies Record<string, LucideIcon>;
