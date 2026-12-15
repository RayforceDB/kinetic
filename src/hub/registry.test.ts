import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {GitHubError,type GitHubApp} from './github-app';
import {listProjects,syncProjects} from './registry';

type Repo={id:number,full_name:string,private:boolean,archived?:boolean};
const repo=(id:number,full_name:string,extra:Partial<Repo>={}):Repo=>({id,full_name,private:false,archived:false,...extra});

// A fake app: installations and their repositories, paged the way GitHub pages them.
function fakeApp(state:{installations:{id:number,suspended_at?:string|null}[],repos:Record<number,Repo[]>}){
 const calls:string[]=[];
 const page=(path:string)=>Number(/[?&]page=(\d+)/.exec(path)![1]);
 const slice=<T>(all:T[],path:string)=>all.slice((page(path)-1)*100,page(path)*100);
 const app:GitHubApp={
  appId:1,jwt:()=>'jwt',installationToken:async()=>'token',
  request:()=>async()=>{throw Error('unused')},
  async appJson(path){
   calls.push(path);
   if(!path.startsWith('/app/installations?'))throw new GitHubError(404,path);
   return slice(state.installations,path);
  },
  async installationPost(){throw Error("unused")},
  async installationCall(){throw Error("unused")},
  async installationJson(id,path){
   calls.push(`${id} ${path}`);
   if(!path.startsWith('/installation/repositories?'))throw new GitHubError(404,path);
   const all=state.repos[id]??[];
   return {total_count:all.length,repositories:slice(all,path)};
  },
 };
 return {app,calls,state};
}

const rows=(db:Database)=>db.query('SELECT repo_id,full_name,installation_id,active,synced_at FROM projects ORDER BY repo_id').all();

test('sync registers public, unarchived repositories of every installation as active',async()=>{
 using db=new Database(':memory:');
 const many=Array.from({length:150},(_,i)=>repo(1000+i,`big/r${i}`));
 const {app,calls}=fakeApp({installations:[{id:1},{id:2},{id:3,suspended_at:'2026-01-01T00:00:00Z'}],repos:{
  1:[repo(10,'octo/public'),repo(11,'octo/secret',{private:true}),repo(12,'octo/old',{archived:true})],
  2:many,
  3:[repo(30,'gone/suspended')],
 }});
 expect(await syncProjects(db,app,100)).toMatchObject({installations:3,repositories:153,active:151,deactivated:0});
 // Paged by 100; a suspended installation is not asked for a token.
 expect(calls).toEqual(['/app/installations?per_page=100&page=1','1 /installation/repositories?per_page=100&page=1',
  '2 /installation/repositories?per_page=100&page=1','2 /installation/repositories?per_page=100&page=2']);
 expect(rows(db).slice(0,3)).toEqual([
  {repo_id:10,full_name:'octo/public',installation_id:1,active:1,synced_at:100},
  {repo_id:11,full_name:'octo/secret',installation_id:1,active:0,synced_at:100},
  {repo_id:12,full_name:'octo/old',installation_id:1,active:0,synced_at:100},
 ]);
 const listed=listProjects(db);
 expect(listed).toHaveLength(151);
 expect(listed.find(p=>p.repoId===10)).toEqual({repoId:10,fullName:'octo/public',installationId:1});
 expect(listed.some(p=>p.repoId===11||p.repoId===12||p.repoId===30)).toBe(false);
});

test('renames update in place, and unreachable repositories become inactive but stay',async()=>{
 using db=new Database(':memory:');
 const fake=fakeApp({installations:[{id:1},{id:2}],repos:{1:[repo(10,'octo/a'),repo(11,'octo/b')],2:[repo(20,'other/c')]}});
 await syncProjects(db,fake.app,100);
 expect(listProjects(db).map(p=>p.fullName)).toEqual(['octo/a','octo/b','other/c']);
 // octo/a is renamed and moved to another installation, octo/b is removed from
 // the installation, and installation 2 is uninstalled.
 fake.state.installations=[{id:1},{id:4}];
 fake.state.repos={1:[],4:[repo(10,'newowner/a')]};
 expect(await syncProjects(db,fake.app,200)).toMatchObject({installations:2,repositories:1,active:1,deactivated:2,added:["newowner/a"],removed:["octo/a","octo/b","other/c"]});
 expect(rows(db)).toEqual([
  {repo_id:10,full_name:'newowner/a',installation_id:4,active:1,synced_at:200},
  {repo_id:11,full_name:'octo/b',installation_id:1,active:0,synced_at:100},
  {repo_id:20,full_name:'other/c',installation_id:2,active:0,synced_at:100},
 ]);
 // Made private: inactive. Re-added and public again: active.
 fake.state.repos={4:[repo(10,'newowner/a',{private:true}),repo(11,'octo/b')]};
 await syncProjects(db,fake.app,300);
 expect(listProjects(db)).toEqual([{repoId:11,fullName:'octo/b',installationId:4}]);
});

test('a failed or malformed listing changes nothing',async()=>{
 using db=new Database(':memory:');
 const fake=fakeApp({installations:[{id:1}],repos:{1:[repo(10,'octo/a')]}});
 await syncProjects(db,fake.app,100);
 const before=rows(db);
 const failing={...fake.app,installationJson:async(_id:number,path:string)=>{throw new GitHubError(502,path)}};
 await expect(syncProjects(db,failing,200)).rejects.toThrow('GitHub response 502');
 for(const bad of [[{id:10,full_name:'octo/a'}],[{id:10,full_name:'../etc',private:false}],[{id:'10',full_name:'octo/a',private:false}]]){
  fake.state.repos={1:bad as Repo[]};
  await expect(syncProjects(db,fake.app,300)).rejects.toThrow('Invalid repository');
 }
 const odd={...fake.app,appJson:async()=>({installations:[]})};
 await expect(syncProjects(db,odd,400)).rejects.toThrow('Invalid installations response');
 expect(rows(db)).toEqual(before);
});
