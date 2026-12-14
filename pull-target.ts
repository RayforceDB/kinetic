import {isIP} from 'node:net';
import type {Endpoint} from './endpoint';

// Operator-supplied outbound destination only. Listener policy is separate.
export function pullTarget({address,port}:Endpoint){
  if(typeof address!=='string'||!Number.isInteger(port)||port<1||port>65535)
    throw Error('Invalid pull destination');
  const family=isIP(address);
  if(family){
    if(address==='0.0.0.0'||address.includes('%')||
       (family===6 && new URL(`https://[${address}]/`).hostname==='[::]'))
      throw Error('Invalid pull destination');
    // Existing IP configurations pin a dedicated controller with localhost SAN.
    return {host:address,port,servername:'localhost'};
  }
  const labels=address.split('.');
  if(address.length>253||labels.length<2||!/[a-z]/i.test(labels.at(-1)!)||
     labels.some(l=>!l||l.length>63||/[^a-z0-9-]/i.test(l)||l.startsWith('-')||l.endsWith('-')))
    throw Error('Invalid pull destination');
  return {host:address,port,servername:address};
}
