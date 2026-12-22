import {test,expect} from 'bun:test';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chooseNetwork,chosenNetwork,describeNetwork,network} from './network';
import {render} from './terminal-view';

test('the network chosen for the next start, and the one this container got from the wrapper',()=>{
 const st=mkdtempSync(join(tmpdir(),'kinetic-net-'));
 try{
  expect(chosenNetwork(st)).toBe('default');
  expect(network(st,{})).toEqual({mode:'default',chosen:'default',pending:false});
  chooseNetwork(st,'host');
  expect(readFileSync(join(st,'network'),'utf8')).toBe('host\n');
  // The wrapper started this container on the default network: host applies from the next start.
  const n=network(st,{KINETIC_NETWORK:'default'});
  expect(n).toEqual({mode:'default',chosen:'host',pending:true});
  expect(describeNetwork(n)).toBe("Network: default (the container's own, with internet) · host from the next start (kinetic down, then kinetic up)");
  expect(describeNetwork(network(st,{KINETIC_NETWORK:'host'}))).toBe("Network: host (this computer's network, its localhost included)");
 }finally{rmSync(st,{recursive:true,force:true})}
});

test('the dashboard header names the network',()=>{
 const v={node:'atlas',connection:'online',agents:[{name:'claude',state:'Ready',limit:2,held:0,on:true}],jobs:[],selected:0,message:'',hub:'hub.example',network:'host'};
 expect(render(v,120,30).replace(/\x1b\[[0-9;]*m/g,'')).toContain('network host');
});
