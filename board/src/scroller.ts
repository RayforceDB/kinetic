/** What scrolls: the page, or the conversation by itself where something stands beside it (style.css, .room.has-rail). */
export const root = (): Element => document.querySelector(".room.has-rail > .room-main") ?? document.scrollingElement ?? document.documentElement;
