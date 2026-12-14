import {createPrivateKey,createPublicKey,type KeyObject} from 'node:crypto';
import {NodeError} from './node-error';
let cached:{account:string,publicKey:string,key:KeyObject}|undefined;
// The device signing key, read from the keychain once per process. Setup and reset call forgetKey.
export async function deviceKey(vault:Pick<typeof Bun.secrets,'get'>,account:string,publicKey:string){
 if(cached&&cached.account===account&&cached.publicKey===publicKey)return cached.key;
 const secret=await vault.get({service:'com.rayforcedb.kinetic',name:account}).catch(()=>null);
 if(!secret)throw new NodeError('keychain','Keychain unavailable');
 let key:KeyObject;
 try{key=createPrivateKey(secret)}catch{throw new NodeError('keychain','Keychain key is unreadable')}
 if(createPublicKey(key).export({format:'der',type:'spki'}).toString('base64')!==publicKey)throw new NodeError('keychain','Keychain key does not match this device');
 cached={account,publicKey,key};return key;
}
export function forgetKey(){cached=undefined}
