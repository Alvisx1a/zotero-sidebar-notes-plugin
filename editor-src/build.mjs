import { build } from "esbuild";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outdir = path.resolve(here, "..", "content");
await build({
  entryPoints: [path.join(here, "src", "main.jsx")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["firefox115", "es2020"],
  jsx: "automatic",
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".woff2": "file", ".woff": "file", ".ttf": "file", ".svg": "file" },
  assetNames: "editor-assets/[name]-[hash]",
  outdir,
  entryNames: "editor-bundle",
  logLevel: "info"
});
const cssPath = path.join(outdir, "editor-bundle.css");
const css = fs.readFileSync(cssPath, "utf8");
fs.writeFileSync(path.join(outdir, "editor-css.js"),
  "var __s=document.createElement('style');__s.setAttribute('data-cq-bn','1');__s.textContent=" + JSON.stringify(css) + ";document.head.appendChild(__s);\n", "utf8");
console.log("BlockNote editor bundle built into", outdir);
