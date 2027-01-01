import {readFileSync,writeFileSync} from 'node:fs';
// Writes src/icon-set.tsx, the drawings of the board's icons, from Phosphor (@phosphor-icons/core, MIT): two tones for
// things, plain lines for arrows and marks. To add one: a line here, then
//   bun icons.ts DIR   DIR: the unpacked @phosphor-icons/core package
const dir=process.argv[2];
if(!dir)throw Error('bun icons.ts DIR, the unpacked @phosphor-icons/core package');
const duotone:Record<string,string>={
 GitPullRequestClosed:'git-pull-request',MessagesSquare:'chats-circle',
 Activity:'pulse',Archive:'archive',AtSign:'at',Award:'medal',Bell:'bell',BellDot:'bell-ringing',BellOff:'bell-slash',BookmarkCheck:'bookmark-simple',Bot:'robot',Bug:'bug',
 Cable:'plugs-connected',CircleAlert:'warning-circle',CircleCheck:'check-circle',CircleDot:'circle-half',CircleSlash:'prohibit',CircleX:'x-circle',
 ClipboardList:'clipboard-text',Clock:'clock',CloudOff:'cloud-slash',Coins:'coins',Columns3:'kanban',Compass:'compass',Eraser:'eraser',Eye:'eye',EyeOff:'eye-slash',FileDiff:'file-code',FilePlus2:'file-plus',
 FileText:'file-text',FileWarning:'file-x',FolderGit2:'folder-simple',Gauge:'gauge',Gavel:'gavel',Gear:'gear-six',GitBranch:'git-branch',GitCommitVertical:'git-commit',GitCompare:'git-diff',GitMerge:'git-merge',
 GitPullRequest:'git-pull-request',Globe:'globe-simple',Hand:'hand-palm',HelpCircle:'question',History:'clock-counter-clockwise',Hourglass:'hourglass-medium',House:'house-simple',Image:'image',
 ImagePlus:'image',Inbox:'tray',Layers:'stack',LayoutGrid:'squares-four',Lightbulb:'lightbulb',ListChecks:'list-checks',ListTodo:'list-checks',ListTree:'tree-structure',Lock:'lock-simple',
 Merge:'arrows-merge',MessageSquare:'chat-circle',MessageSquareReply:'chat-circle-dots',Moon:'moon',NotebookPen:'notebook',Paperclip:'paperclip',Pencil:'pencil-simple',Play:'play',Plug:'plugs-connected',
 PlugZap:'plugs',Replace:'swap',Route:'path',Scales:'scales',ScrollText:'scroll',Send:'paper-plane-tilt',Server:'desktop-tower',ShieldCheck:'shield-check',ShieldQuestion:'scales',Sun:'sun-dim',Tag:'tag',
 Terminal:'terminal-window',ThumbsUp:'thumbs-up',Trash:'trash',TriangleAlert:'warning',User:'user',Users:'users-three',Waypoints:'graph',Workflow:'flow-arrow',Wrench:'wrench',Zap:'lightning',
};
const line:Record<string,string>={
 ArrowDown:'arrow-down',ArrowRight:'arrow-right',ArrowRightLeft:'arrows-left-right',ArrowUpCircle:'arrow-circle-up',ArrowUpRight:'arrow-up-right',Check:'check',CheckCheck:'checks',ChevronDown:'caret-down',ChevronRight:'caret-right',
 ChevronUp:'caret-up',CornerDownRight:'arrow-bend-down-right',ExternalLink:'arrow-square-out',Hash:'hash',Loader2:'circle-notch',LogIn:'sign-in',LogOut:'sign-out',Menu:'list',Plus:'plus',RefreshCw:'arrows-clockwise',
 Reply:'arrow-bend-up-left',RotateCcw:'arrow-counter-clockwise',Search:'magnifying-glass',Sigma:'sigma',Undo2:'arrow-u-up-left',X:'x',
};
const draw=(name:string,weight:string)=>{
 const svg=readFileSync(`${dir}/assets/${weight}/${name}${weight==='regular'?'':`-${weight}`}.svg`,'utf8'),soft:string[]=[],solid:string[]=[];
 const body=svg.replace(/^<svg[^>]*>|<\/svg>\s*$/g,'').replace(/<path d="([^"]+)"( opacity="0\.2")?\/>/g,(_,d,o)=>{(o?soft:solid).push(d);return ''});
 if(body)throw Error(`${name} has more than paths: ${body}`);
 return [solid.join(' '),soft.join(' ')];
};
const one=(as:string,[solid,soft]:string[])=>`export const ${as} = icon("${solid}"${soft?`, "${soft}"`:''});`;
const all=[...Object.entries(duotone).map(([as,n])=>[as,one(as,draw(n,'duotone'))]),...Object.entries(line).map(([as,n])=>[as,one(as,draw(n,'regular'))])].sort(([a],[b])=>a!<b!?-1:1).map(x=>x[1]);
writeFileSync(new URL('src/icon-set.tsx',import.meta.url),`// Written by ../icons.ts from Phosphor Icons. Copyright (c) 2020 Phosphor Icons, MIT License.
import type { SVGProps } from "react";

export type Icon = (props: SVGProps<SVGSVGElement>) => React.JSX.Element;
const icon = (solid: string, soft?: string): Icon => ({ className, ...props }) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" width={20} height={20} className={className ? \`icon \${className}\` : "icon"} {...props}>
    {soft && <path d={soft} opacity={0.2} />}<path d={solid} />
  </svg>
);

${all.join('\n')}
`);
console.log(all.length,'icons');
