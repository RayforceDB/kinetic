import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The board: static files that talk to a hub on their own origin (README.md here). The hub hands the page out and adds its
// content security policy, which allows the board's own files only: nothing inline, nothing remote.

const { version } = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")) as { version: string };

/** What the board may name of the outside: links, avatars, and what its libraries say in their messages. */
const hosts = ["https://avatars.githubusercontent.com/", "https://github.com/", "https://kinetic.rayforcedb.com", "https://teneral.ai", "https://raw.githubusercontent.com/RayforceDB/kinetic/", "https://react.dev/", "http://www.w3.org/", "https://www.w3.org/"];

/** Names the build: in the page, and in build.json, which an open page compares with its own (src/fresh.ts). */
function build(): Plugin {
  return {
    name: "kinetic-build",
    apply: "build",
    enforce: "post",
    generateBundle(_, files) {
      const page = files["index.html"];
      if (page?.type !== "asset") throw Error("no index.html in the build");
      const html = String(page.source);
      const strays = Object.entries(files).flatMap(([name, f]) => {
        const text = f.type === "chunk" ? f.code : name.endsWith(".css") ? String(f.source) : "";
        const urls = (text.match(/https?:\/\/[^\s"'`\\)<>]*/gi) ?? []).filter((u) => !hosts.some((h) => u.startsWith(h)));
        return [...urls.map((u) => `${name}: ${u}`), ...(/\beval\(|new Function\(/.test(text) ? [`${name}: code made at run time`] : [])];
      });
      if (strays.length) throw Error(`The hub's policy and ours refuse:\n${[...new Set(strays)].join("\n")}`);
      // The page names its script and style by their content, and those the rest: what differs anywhere differs here.
      const id = createHash("sha256").update(html).digest("hex").slice(0, 16);
      for (const [what, bad] of [["an inline script", /<script(?![^>]*\bsrc=)[^>]*>/i], ["inline style", /<style\b|\sstyle=/i], ["a remote address", /(?:src|href)="https?:/i]] as const)
        if (bad.test(html)) throw Error(`index.html has ${what}, which the hub's policy refuses`);
      page.source = html.replace("</head>", `  <meta name="kinetic-build" content="${id}" />\n  </head>`);
      this.emitFile({ type: "asset", fileName: "build.json", source: `${JSON.stringify({ build: id, version })}\n` });
    },
  };
}

// Against a running hub: KINETIC_HUB=http://127.0.0.1:8080 bun run dev
const hub = process.env.KINETIC_HUB ?? "https://hub.rayforcedb.com";

export default defineConfig({
  plugins: [react(), build()],
  // What it shares with the site (web/src/site: logo, marks) is drawn by this React.
  resolve: { dedupe: ["react", "react-dom"] },
  define: { KINETIC_API: JSON.stringify("/api/v1") },
  build: {
    target: "es2022",
    // A file of its own each: the policy allows no data: script, and a font is fetched once.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: { index: "index.html", sw: "src/sw.ts" },
      output: { entryFileNames: (c) => (c.name === "sw" ? "sw.js" : "assets/[name]-[hash].js") },
    },
  },
  server: {
    proxy: {
      ...Object.fromEntries(["/api", "/auth", "/f", "/files"].map((p) => [p, { target: hub, changeOrigin: true }])),
      "/bus": { target: hub, changeOrigin: true, ws: true },
    },
  },
});
