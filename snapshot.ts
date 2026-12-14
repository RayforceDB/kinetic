import {createHash} from 'node:crypto';

// Inspect committed Git objects only. Never check out or execute a submission.
function git(cwd:string,...args:string[]) {
  const p=Bun.spawnSync(['git','--no-replace-objects',...args],{cwd,env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1'},timeout:5000});
  if(p.exitCode!==0)throw Error('Missing Git evidence');
  return p.stdout.toString().trimEnd();
}
function commit(cwd:string,id:string){
  if(!/^[a-f0-9]{40}$/.test(id)||git(cwd,'cat-file','-t',id)!=='commit')throw Error('Expected full commit ID');
  return git(cwd,'rev-parse',id+'^{tree}');
}
function hash(value:unknown){return createHash('sha256').update(JSON.stringify(value)).digest('hex')}

export function snapshot(cwd:string,base:string,paths:string[]){
  const tree=commit(cwd,base);
  if(!paths.length||paths.length>2||paths.some((p,i)=>!/^[-a-z0-9][a-z0-9.-]*\.ts$/.test(p)||p.startsWith('-')||(i>0&&p<=paths[i-1])))throw Error('Expected one or two sorted root TypeScript paths');
  const assignment={base,tree,paths:[...paths]};
  return {...assignment,binding:hash(assignment)};
}

export function inspect(cwd:string,base:string,paths:string[],binding:string,head:string,expected?:string){
  const assignment=snapshot(cwd,base,paths);
  if(assignment.binding!==binding)throw Error('Assignment mismatch');
  const tree=commit(cwd,head);
  if(parents(cwd,head)!==base)throw Error('Wrong parent');
  const files=scope(cwd,assignment.tree,tree,paths);
  const proposal={binding,head,tree,files};
  const digest=hash(proposal);
  if(expected!==undefined&&expected!==digest)throw Error('Proposal changed');
  return {...proposal,digest};
}

function scope(cwd:string,baseTree:string,tree:string,paths:string[]){
  const changed=git(cwd,'diff-tree','--no-commit-id','--no-renames','--ignore-submodules=none','-r','--name-only','-z',baseTree,tree).split('\0').slice(0,-1);
  if(!changed.length||changed.some(p=>!paths.includes(p)))throw Error('Outside assignment');
  const files=changed.map(path=>{
    const entry=git(cwd,'ls-tree',tree,'--',path);
    const blob=/^100644 blob ([0-9a-f]{40})\t/.exec(entry)?.[1];
    if(!blob||Number(git(cwd,'cat-file','-s',blob))>32768)throw Error('Expected bounded regular file');
    return {path,blob};
  });
  return files;
}

// Collapse only a single unchanged snapshot. Keep the submitted commit in the
// message so distinct submissions cannot silently reuse the same review.
export function normalize(cwd:string,base:string,paths:string[],binding:string,submitted:string){
  const assignment=snapshot(cwd,base,paths);
  if(assignment.binding!==binding)throw Error('Assignment mismatch');
  const tree=commit(cwd,submitted);
  const parent=parents(cwd,submitted);
  if(commit(cwd,parent)!==assignment.tree || parents(cwd,parent)!==base)
    throw Error('Not a direct unchanged snapshot');
  scope(cwd,assignment.tree,tree,paths);
  const date=git(cwd,'show','-s','--format=%ct',submitted)+' +0000';
  const identity={GIT_AUTHOR_NAME:'Kinetic',GIT_AUTHOR_EMAIL:'kinetic@example.invalid',GIT_AUTHOR_DATE:date,
    GIT_COMMITTER_NAME:'Kinetic',GIT_COMMITTER_EMAIL:'kinetic@example.invalid',GIT_COMMITTER_DATE:date};
  const p=Bun.spawnSync(['git','--no-replace-objects','commit-tree',tree,'-p',base,'-m','Normalize worker submission '+submitted],
    {cwd,env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',...identity},timeout:5000});
  if(p.exitCode!==0)throw Error('Cannot normalize submission');
  const result=inspect(cwd,base,paths,binding,p.stdout.toString().trim());
  if(result.tree!==tree)throw Error('Submitted tree changed');
  return {...result,submitted,parent};
}

if(import.meta.main){
  const [op,base,...args]=Bun.argv.slice(2);
  const cwd=process.cwd();
  if(op==='pin')console.log(JSON.stringify(snapshot(cwd,base,args)));
  else if(op==='normalize')console.log(JSON.stringify(normalize(cwd,base,args.slice(2),args[0],args[1])));
  else if(op==='inspect'||op==='recheck'){
    const binding=args.shift()!,head=args.shift()!;
    const expected=op==='recheck'?args.shift():undefined;
    if(op==='recheck'&&!expected)throw Error('Missing digest');
    console.log(JSON.stringify(inspect(cwd,base,args,binding,head,expected)));
  }else throw Error('Expected pin, normalize, inspect or recheck');
}

// Read stored ancestry, not the revision walk's local view of history.
function parents(cwd:string,id:string){
  const headers=git(cwd,'cat-file','commit',id).split('\n\n',1)[0];
  return headers.split('\n').filter(line=>line.startsWith('parent ')).map(line=>line.slice(7)).join(' ');
}
