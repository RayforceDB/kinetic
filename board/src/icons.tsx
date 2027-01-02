// The board's one icon set: Phosphor, two tones, drawn in icon-set.tsx (written by ../icons.ts). Brand marks of the
// agent CLIs stay as they are (ui.tsx, AgentMark). Views take their icons from here, so one meaning has one icon everywhere.
import {
  Activity, ArrowRightLeft, Bot, Bug, CircleCheck, CircleDot, CircleSlash, CircleX, Coins, Columns3, Compass, FileText, FolderGit2, GitPullRequest, Hand, Hash, Hourglass,
  LayoutGrid, Lightbulb, ListChecks, Lock, MessageSquare, MessagesSquare, NotebookPen, ScrollText, Server, Tag, Users, Wrench,
  type Icon,
} from "./icon-set";

export const NavIcon = {
  everything: LayoutGrid,
  tasks: Columns3,
  waiting: Hand,
  lead: Compass,
  control: MessagesSquare,
  projects: FolderGit2,
  rooms: MessageSquare,
  roles: ScrollText,
  people: Users,
  nodes: Server,
  findings: Bug,
  recommendations: Lightbulb,
  memory: NotebookPen,
  goals: ListChecks,
} satisfies Record<string, Icon>;

/** Each task state's icon (and the board's column icons). */
export const StateIcon: Record<string, Icon> = {
  open: Hourglass,
  assigned: CircleDot,
  waiting: Hand,
  done: CircleCheck,
  abandoned: CircleX,
  cancelled: CircleSlash,
  superseded: CircleSlash,
};
export const ColumnIcon: Record<string, Icon> = { todo: Hourglass, doing: CircleDot, waiting: Hand, done: CircleCheck, closed: CircleSlash };

/** What a thing is, wherever it shows. */
export const KindIcon = {
  issue: CircleDot,
  pr: GitPullRequest,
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
} satisfies Record<string, Icon>;
