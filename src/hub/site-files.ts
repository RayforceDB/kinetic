// The public site, built from web/ into site/. Imported as files so a
// compiled kinetic-hub binary embeds them and serves them from its own image.
import indexHtml from '../../site/index.html' with {type:'file'};
// @ts-expect-error A plain asset: TypeScript sees only a JavaScript module without types.
import appJs from '../../site/app.js' with {type:'file'};
// @ts-expect-error A plain asset without type declarations.
import styleCss from '../../site/style.css' with {type:'file'};
// The illustrations; site-files.test.ts checks this list matches site/img.
import bring_1024 from '../../site/img/bring-1024.webp' with {type:'file'};
import bring_640 from '../../site/img/bring-640.webp' with {type:'file'};
import credit_1024 from '../../site/img/credit-1024.webp' with {type:'file'};
import credit_640 from '../../site/img/credit-640.webp' with {type:'file'};
import give_1024 from '../../site/img/give-1024.webp' with {type:'file'};
import give_640 from '../../site/img/give-640.webp' with {type:'file'};
import hero_1280 from '../../site/img/hero-1280.webp' with {type:'file'};
import hero_768 from '../../site/img/hero-768.webp' with {type:'file'};
import safe_1024 from '../../site/img/safe-1024.webp' with {type:'file'};
import safe_640 from '../../site/img/safe-640.webp' with {type:'file'};

const html='text/html; charset=utf-8';
export const siteFiles:Record<string,[string,string]>={
 '/':[indexHtml as unknown as string,html],'/index.html':[indexHtml as unknown as string,html],
 '/app.js':[appJs as string,'text/javascript; charset=utf-8'],'/style.css':[styleCss as string,'text/css; charset=utf-8'],
 '/img/bring-1024.webp':[bring_1024 as unknown as string,'image/webp'],
 '/img/bring-640.webp':[bring_640 as unknown as string,'image/webp'],
 '/img/credit-1024.webp':[credit_1024 as unknown as string,'image/webp'],
 '/img/credit-640.webp':[credit_640 as unknown as string,'image/webp'],
 '/img/give-1024.webp':[give_1024 as unknown as string,'image/webp'],
 '/img/give-640.webp':[give_640 as unknown as string,'image/webp'],
 '/img/hero-1280.webp':[hero_1280 as unknown as string,'image/webp'],
 '/img/hero-768.webp':[hero_768 as unknown as string,'image/webp'],
 '/img/safe-1024.webp':[safe_1024 as unknown as string,'image/webp'],
 '/img/safe-640.webp':[safe_640 as unknown as string,'image/webp'],
};
