// The board, built from web/src/board into board/. Imported as files so a
// compiled kinetic-hub binary embeds them and serves them from its own image.
import indexHtml from '../../board/index.html' with {type:'file'};
// @ts-expect-error A plain asset: TypeScript sees only a JavaScript module without types.
import appJs from '../../board/app.js' with {type:'file'};
// @ts-expect-error A plain asset without type declarations.
import styleCss from '../../board/style.css' with {type:'file'};
// The board as an app: its service worker (Web Push), manifest and icons.
// @ts-expect-error A plain asset without type declarations.
import swJs from '../../board/sw.js' with {type:'file'};
import buildJson from '../../board/build.json' with {type:'file'};
// @ts-expect-error A plain asset without type declarations.
import manifest from '../../board/manifest.webmanifest' with {type:'file'};
import icon180 from '../../board/icon-180.png' with {type:'file'};
import icon192 from '../../board/icon-192.png' with {type:'file'};
import icon512 from '../../board/icon-512.png' with {type:'file'};
// The illustrations of empty states; board-files.test.ts checks every built file is listed.
import icon_badge_240 from '../../board/img/icon-badge-240.webp' with {type:'file'};
import icon_badge_480 from '../../board/img/icon-badge-480.webp' with {type:'file'};
import icon_chat_240 from '../../board/img/icon-chat-240.webp' with {type:'file'};
import icon_chat_480 from '../../board/img/icon-chat-480.webp' with {type:'file'};
import icon_container_240 from '../../board/img/icon-container-240.webp' with {type:'file'};
import icon_container_480 from '../../board/img/icon-container-480.webp' with {type:'file'};
import icon_dial_240 from '../../board/img/icon-dial-240.webp' with {type:'file'};
import icon_dial_480 from '../../board/img/icon-dial-480.webp' with {type:'file'};
import icon_hand_240 from '../../board/img/icon-hand-240.webp' with {type:'file'};
import icon_hand_480 from '../../board/img/icon-hand-480.webp' with {type:'file'};
import icon_journal_240 from '../../board/img/icon-journal-240.webp' with {type:'file'};
import icon_journal_480 from '../../board/img/icon-journal-480.webp' with {type:'file'};
import rooms_600 from '../../board/img/rooms-600.webp' with {type:'file'};

const html='text/html; charset=utf-8';
export const boardFiles:Record<string,[string,string]>={
 '/index.html':[indexHtml as unknown as string,html],
 '/build.json':[buildJson as unknown as string,'application/json'],
 '/app.js':[appJs as string,'text/javascript; charset=utf-8'],
 '/sw.js':[swJs as string,'text/javascript; charset=utf-8'],'/manifest.webmanifest':[manifest as string,'application/manifest+json'],
 '/icon-180.png':[icon180 as unknown as string,'image/png'],'/icon-192.png':[icon192 as unknown as string,'image/png'],'/icon-512.png':[icon512 as unknown as string,'image/png'],'/style.css':[styleCss as string,'text/css; charset=utf-8'],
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
 '/img/rooms-600.webp':[rooms_600 as unknown as string,'image/webp'],
};
export const boardIndex=indexHtml as unknown as string;
// Client routes of the board: each serves index.html, which routes in the browser.
export const isBoardRoute=(path:string)=>path==='/'||/^\/(everything|tasks|projects|rooms|people|waiting|needs|lead|roles|nodes|findings|recommendations|memory)\/?$/.test(path)||/^\/nodes\/[0-9a-f]{64}$/.test(path)
 ||/^\/(p|r|u)\/[A-Za-z0-9._\/-]{1,160}$/.test(path)||/^\/t\/\d{1,15}$/.test(path)||/^\/roles\/[a-z][a-z0-9-]{0,31}(\/in\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})?$/.test(path);
