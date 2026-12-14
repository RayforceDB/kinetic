import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {servePanel} from './panel-server';
import {initDispatch,enqueue} from './node-dispatch';
import {makeTask} from './role-packet';

test('dashboard reads committed queue state without exposing controller data',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'panel-'));
  const path=join(dir,'controller.db');
  const db=new Database(path,{create:true});
  initDispatch(db);
  const panel=servePanel(path);
  const get=(route:string,opts?:RequestInit)=>fetch(new URL(route,panel.url),opts);
  try {
    expect(panel.url.hostname).toBe('127.0.0.1');
    const status='/api/status';
    expect((await (await get(status)).json()).jobs).toEqual([]);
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
