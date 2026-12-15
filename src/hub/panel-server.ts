import {panelAccess} from './panel-auth';
import { Database } from 'bun:sqlite';
import { snapshot } from './panel-data';

// Operator-only backend. The reverse proxy must provide HTTPS.
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; font-src data:; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const assets = new Map([
  ['/', 'index.html'], ['/index.html','index.html'], ['/app.js','app.js'], ['/style.css','style.css'],
]);
export function servePanel(path:string, verifier:string, port=0) {
  const authorized = panelAccess(verifier);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid port');
  const db = new Database(path, {readonly:true, create:false});
  try {
    db.run('PRAGMA query_only=ON');
    const server = Bun.serve({
      hostname:'127.0.0.1', port, development:false,
      fetch(req, self) {
        const u = new URL(req.url);
        const host = `127.0.0.1:${self.port}`;
        if (req.headers.get('host') !== host || u.host !== host ||
            (req.headers.has('origin') && req.headers.get('origin') !== `http://${host}`) ||
            !['none','same-origin',null].includes(req.headers.get('sec-fetch-site')))
          return new Response(null,{status:403,headers});
        if (!authorized(req)) return new Response(null,{status:401,headers:{...headers,'WWW-Authenticate':'Basic realm="Kinetic"'}});
        if (req.method !== 'GET') return new Response(null,{status:405,headers});
        if (u.pathname === '/api/status') {
          try { return Response.json(snapshot(db, Date.now(), true), {headers}); }
          catch { return new Response(null,{status:503,headers}); }
        }
        const file = assets.get(u.pathname);
        if (!file) return new Response(null,{status:404,headers});
        return new Response(Bun.file(`${import.meta.dir}/../../panel/${file}`), {headers});
      },
      error() { return new Response(null,{status:500,headers}); },
    });
    return {url:server.url, async close(){ await server.stop(true); db.close(); }};
  } catch (e) { db.close(); throw e; }
}
if (import.meta.main) {
  if (process.argv.length !== 4) throw Error('Usage: bun panel-server.ts controller.db port');
  const panel = servePanel(process.argv[2], (await Bun.stdin.text()).trim(), Number(process.argv[3]));
  console.log(panel.url.href);
  process.once('SIGINT',()=>panel.close());
  process.once('SIGTERM',()=>panel.close());
}
