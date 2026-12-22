import { readFile, writeFile } from "node:fs/promises";
import { renderToString } from "react-dom/server";
import { VariantStudio } from "./src/proto/variants/VariantStudio.tsx";

// Ship the same initial screen React hydrates. Usage figures always come from the live API.
const path = "dist/index.html";
const template = await readFile(path, "utf8");
const root = '<div id="root"></div>';
if (!template.includes(root)) throw new Error("Missing dashboard mount point in the Vite build.");
const dashboard = renderToString(<VariantStudio live request={{ status: "loading" }} />);

// Inline the stylesheet: as a separate file it holds back the first paint for another round trip.
const link = /<link rel="stylesheet"[^>]*href="(\/assets\/[^"]+\.css)"[^>]*>/;
const href = template.match(link)?.[1];
if (!href) throw new Error("Missing dashboard stylesheet in the Vite build.");
const css = await readFile(`dist${href}`, "utf8");
await writeFile(path, template
  .replace(link, () => `<style>${css}</style>`)
  .replace(root, () => `<div id="root">${dashboard}</div>`));
