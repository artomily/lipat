// Build the static live site. The browser runs the same src/core, plugins,
// demo and attacks code as the local server; only node:crypto is shimmed.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "site");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [path.join(root, "src/live/entry.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  outfile: path.join(out, "live-engine.js"),
  alias: { "node:crypto": path.join(root, "src/live/crypto-shim.ts") },
  legalComments: "none",
});

cpSync(path.join(root, "public/app.js"), path.join(out, "app.js"));
cpSync(path.join(root, "public/styles.css"), path.join(out, "styles.css"));

let html = readFileSync(path.join(root, "public/index.html"), "utf8");
html = html.replace(
  '<meta name="color-scheme" content="light">',
  '<meta name="color-scheme" content="light">\n  <link rel="icon" href="data:,">',
);
html = html.replace(
  '<p class="hero-mode">Runs on fixed rules. No API key.</p>',
  '<p class="hero-mode">Runs on fixed rules. No API key. Live demo runs entirely in your browser.</p>',
);
html = html.replace(
  '<p>Local demo · each visitor gets a fresh session · nothing is sent to a model.</p>',
  '<p>Live demo runs in your browser with the same engine code as local · each visitor gets a fresh session · nothing is sent to a model.</p>',
);
html = html.replace(
  '<script src="/app.js" defer></script>',
  '<script src="/live-engine.js"></script>\n  <script src="/app.js" defer></script>',
);
writeFileSync(path.join(out, "index.html"), html);
console.log(`Built static live site in ${out}`);
