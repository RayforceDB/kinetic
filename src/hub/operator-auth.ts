import {timingSafeEqual, createHash} from 'node:crypto';

// The operator's HTTP Basic credentials, for approving a node's pairing at /pair.
// Use only a randomly generated 256-bit password: this is not a password hashing
// scheme for human-selected passwords.
export function operatorAccess(verifier:string) {
  if(typeof verifier !== 'string' || !/^[a-f0-9]{64}$/.test(verifier)) throw Error('Operator verifier required');
  const expected=Buffer.from(verifier,'hex');
  return (req:Request):boolean=>{
    const value=req.headers.get('authorization');
    if (!value || !/^Basic [A-Za-z0-9+/]{96}$/i.test(value)) return false;
    const decoded=Buffer.from(value.slice(6),'base64').toString('utf8');
    if (!/^kinetic:[a-f0-9]{64}$/.test(decoded)) return false;
    return timingSafeEqual(createHash('sha256').update(decoded.slice(8)).digest(),expected);
  };
}
