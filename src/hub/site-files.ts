// The public site, built from web/ into site/. Imported as files so a
// compiled kinetic-hub binary embeds them and serves them from its own image.
import indexHtml from '../../site/index.html' with {type:'file'};
// @ts-expect-error A plain asset: TypeScript sees only a JavaScript module without types.
import appJs from '../../site/app.js' with {type:'file'};
// @ts-expect-error A plain asset without type declarations.
import styleCss from '../../site/style.css' with {type:'file'};
// The illustrations; site-files.test.ts checks every built file is listed.
import container_1200 from '../../site/img/container-1200.webp' with {type:'file'};
import container_600 from '../../site/img/container-600.webp' with {type:'file'};
import divide_1200 from '../../site/img/divide-1200.webp' with {type:'file'};
import divide_600 from '../../site/img/divide-600.webp' with {type:'file'};
import handoff_1200 from '../../site/img/handoff-1200.webp' with {type:'file'};
import handoff_600 from '../../site/img/handoff-600.webp' with {type:'file'};
import hero_1536 from '../../site/img/hero-1536.webp' with {type:'file'};
import hero_768 from '../../site/img/hero-768.webp' with {type:'file'};
import icon_badge_240 from '../../site/img/icon-badge-240.webp' with {type:'file'};
import icon_badge_480 from '../../site/img/icon-badge-480.webp' with {type:'file'};
import icon_chat_240 from '../../site/img/icon-chat-240.webp' with {type:'file'};
import icon_chat_480 from '../../site/img/icon-chat-480.webp' with {type:'file'};
import icon_container_240 from '../../site/img/icon-container-240.webp' with {type:'file'};
import icon_container_480 from '../../site/img/icon-container-480.webp' with {type:'file'};
import icon_dial_240 from '../../site/img/icon-dial-240.webp' with {type:'file'};
import icon_dial_480 from '../../site/img/icon-dial-480.webp' with {type:'file'};
import icon_hand_240 from '../../site/img/icon-hand-240.webp' with {type:'file'};
import icon_hand_480 from '../../site/img/icon-hand-480.webp' with {type:'file'};
import icon_journal_240 from '../../site/img/icon-journal-240.webp' with {type:'file'};
import icon_journal_480 from '../../site/img/icon-journal-480.webp' with {type:'file'};
import icon_key_240 from '../../site/img/icon-key-240.webp' with {type:'file'};
import icon_key_480 from '../../site/img/icon-key-480.webp' with {type:'file'};
import ledger_1200 from '../../site/img/ledger-1200.webp' with {type:'file'};
import ledger_600 from '../../site/img/ledger-600.webp' with {type:'file'};
import oss_1200 from '../../site/img/oss-1200.webp' with {type:'file'};
import oss_600 from '../../site/img/oss-600.webp' with {type:'file'};
import rooms_1200 from '../../site/img/rooms-1200.webp' with {type:'file'};
import rooms_600 from '../../site/img/rooms-600.webp' with {type:'file'};

const html='text/html; charset=utf-8';
export const siteFiles:Record<string,[string,string]>={
 '/':[indexHtml as unknown as string,html],'/index.html':[indexHtml as unknown as string,html],
 '/app.js':[appJs as string,'text/javascript; charset=utf-8'],'/style.css':[styleCss as string,'text/css; charset=utf-8'],
 '/img/container-1200.webp':[container_1200 as unknown as string,'image/webp'],
 '/img/container-600.webp':[container_600 as unknown as string,'image/webp'],
 '/img/divide-1200.webp':[divide_1200 as unknown as string,'image/webp'],
 '/img/divide-600.webp':[divide_600 as unknown as string,'image/webp'],
 '/img/handoff-1200.webp':[handoff_1200 as unknown as string,'image/webp'],
 '/img/handoff-600.webp':[handoff_600 as unknown as string,'image/webp'],
 '/img/hero-1536.webp':[hero_1536 as unknown as string,'image/webp'],
 '/img/hero-768.webp':[hero_768 as unknown as string,'image/webp'],
 '/img/icon-badge-240.webp':[icon_badge_240 as unknown as string,'image/webp'],
 '/img/icon-badge-480.webp':[icon_badge_480 as unknown as string,'image/webp'],
 '/img/icon-chat-240.webp':[icon_chat_240 as unknown as string,'image/webp'],
 '/img/icon-chat-480.webp':[icon_chat_480 as unknown as string,'image/webp'],
 '/img/icon-container-240.webp':[icon_container_240 as unknown as string,'image/webp'],
 '/img/icon-container-480.webp':[icon_container_480 as unknown as string,'image/webp'],
 '/img/icon-dial-240.webp':[icon_dial_240 as unknown as string,'image/webp'],
 '/img/icon-dial-480.webp':[icon_dial_480 as unknown as string,'image/webp'],
 '/img/icon-hand-240.webp':[icon_hand_240 as unknown as string,'image/webp'],
 '/img/icon-hand-480.webp':[icon_hand_480 as unknown as string,'image/webp'],
 '/img/icon-journal-240.webp':[icon_journal_240 as unknown as string,'image/webp'],
 '/img/icon-journal-480.webp':[icon_journal_480 as unknown as string,'image/webp'],
 '/img/icon-key-240.webp':[icon_key_240 as unknown as string,'image/webp'],
 '/img/icon-key-480.webp':[icon_key_480 as unknown as string,'image/webp'],
 '/img/ledger-1200.webp':[ledger_1200 as unknown as string,'image/webp'],
 '/img/ledger-600.webp':[ledger_600 as unknown as string,'image/webp'],
 '/img/oss-1200.webp':[oss_1200 as unknown as string,'image/webp'],
 '/img/oss-600.webp':[oss_600 as unknown as string,'image/webp'],
 '/img/rooms-1200.webp':[rooms_1200 as unknown as string,'image/webp'],
 '/img/rooms-600.webp':[rooms_600 as unknown as string,'image/webp'],
};
