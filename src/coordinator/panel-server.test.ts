import {randomBytes,createHash} from "node:crypto";
import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {servePanel} from './panel-server';
import {initDispatch,enqueue} from './node-dispatch';
import {makeTask} from '../shared/role-packet';

test('dashboard reads committed queue state without exposing controller data',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'panel-'));
  const path=join(dir,'controller.db');
  const db=new Database(path,{create:true});
  initDispatch(db);
  const secret=randomBytes(32).toString("hex");
  const verifier=createHash("sha256").update(secret).digest("hex");
  expect(()=>servePanel(path,"")).toThrow();
  const panel=servePanel(path,verifier);
  const authorization="Basic "+btoa("kinetic:"+secret);
  const get=(route:string,opts?:RequestInit)=>fetch(new URL(route,panel.url),{...opts,headers:{authorization,...opts?.headers}});
  try {
    expect(panel.url.hostname).toBe('127.0.0.1');
    const status='/api/status';
    for(const route of ["/","/index.html","/app.js","/style.css",status]) {
      const denied=await fetch(new URL(route,panel.url));
      expect(denied.status).toBe(401);
      expect(await denied.text()).toBe("");
      expect(denied.headers.get("www-authenticate")).toContain("Basic");
    }
    expect(((await (await get(status)).json()) as any).jobs).toEqual([]);
    const pin='c'.repeat(64), id='b'.repeat(32);
    enqueue(db,pin,makeTask(id,'a'.repeat(40),'code','private instruction','private source'));
    const res=await get(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const text=await res.text();
    for(const hidden of [pin,id,'private']) expect(text).not.toContain(hidden);
    expect(JSON.parse(text).jobs[0]).toMatchObject({role:'code',state:'queued'});
    expect((await get(status,{method:'POST'})).status).toBe(405);
    expect((await get(status,{headers:{origin:'https://example.org'}})).status).toBe(403);
    expect((await get('/controller.db')).status).toBe(404);
    for(const url of ['/','/app.js','/style.css']) {
      const page=await get(url);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect((await page.text()).length).toBeGreaterThan(100);
    }
  } finally {await panel.close();db.close();rmSync(dir,{recursive:true,force:true})}
});
