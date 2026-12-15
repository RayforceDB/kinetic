// The public site, built from web/ into site/. Imported as files so a
// compiled kinetic-hub binary embeds them and serves them from its own image.
import indexHtml from '../../site/index.html' with {type:'file'};
// @ts-expect-error A plain asset: TypeScript sees only a JavaScript module without types.
import appJs from '../../site/app.js' with {type:'file'};
// @ts-expect-error A plain asset without type declarations.
import styleCss from '../../site/style.css' with {type:'file'};
// The illustrations; site-files.test.ts checks this list matches site/img.
import hero_1280 from '../../site/img/hero-1280.webp' with {type:'file'};
import hero_768 from '../../site/img/hero-768.webp' with {type:'file'};
import hub_1280 from '../../site/img/hub-1280.webp' with {type:'file'};
import hub_768 from '../../site/img/hub-768.webp' with {type:'file'};
import lease_1280 from '../../site/img/lease-1280.webp' with {type:'file'};
import lease_768 from '../../site/img/lease-768.webp' with {type:'file'};
import merge_1024 from '../../site/img/merge-1024.webp' with {type:'file'};
import merge_640 from '../../site/img/merge-640.webp' with {type:'file'};
import relay_1280 from '../../site/img/relay-1280.webp' with {type:'file'};
import relay_768 from '../../site/img/relay-768.webp' with {type:'file'};
import steps_1280 from '../../site/img/steps-1280.webp' with {type:'file'};
import steps_768 from '../../site/img/steps-768.webp' with {type:'file'};

const html='text/html; charset=utf-8';
export const siteFiles:Record<string,[string,string]>={
 '/':[indexHtml as unknown as string,html],'/index.html':[indexHtml as unknown as string,html],
 '/app.js':[appJs as string,'text/javascript; charset=utf-8'],'/style.css':[styleCss as string,'text/css; charset=utf-8'],
 '/img/hero-1280.webp':[hero_1280 as unknown as string,'image/webp'],
 '/img/hero-768.webp':[hero_768 as unknown as string,'image/webp'],
 '/img/hub-1280.webp':[hub_1280 as unknown as string,'image/webp'],
 '/img/hub-768.webp':[hub_768 as unknown as string,'image/webp'],
 '/img/lease-1280.webp':[lease_1280 as unknown as string,'image/webp'],
 '/img/lease-768.webp':[lease_768 as unknown as string,'image/webp'],
 '/img/merge-1024.webp':[merge_1024 as unknown as string,'image/webp'],
 '/img/merge-640.webp':[merge_640 as unknown as string,'image/webp'],
 '/img/relay-1280.webp':[relay_1280 as unknown as string,'image/webp'],
 '/img/relay-768.webp':[relay_768 as unknown as string,'image/webp'],
 '/img/steps-1280.webp':[steps_1280 as unknown as string,'image/webp'],
 '/img/steps-768.webp':[steps_768 as unknown as string,'image/webp'],
};
