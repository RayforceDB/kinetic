// The hub's public origin: a bare https URL with no path, query or trailing slash.
export function checkOrigin(origin:string){
 let url:URL;
 try{url=new URL(origin)}catch{throw Error('origin')}
 if(url.protocol!=='https:'||url.origin!==origin.replace(/\/$/,''))throw Error('origin');
 return url.origin;
}
