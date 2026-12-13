import {isIPv4} from 'node:net';

// Trusted local bootstrap only. A network address does not replace TLS identity.
export type Endpoint={address:string,port:number};
export function endpoint(value:Endpoint,listener=false){
 const {address,port}=value??{};
 if(typeof address!=='string'||!isIPv4(address)||
    !(address==='127.0.0.1'||/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address))||
    !Number.isInteger(port)||port<(listener?0:1)||port>65535)throw Error('Invalid local endpoint');
 return {address,port};
}
