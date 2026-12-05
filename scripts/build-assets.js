import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fontPackages = ["@fontsource/instrument-sans", "@fontsource/dm-serif-text"];
await mkdir(path.join(root, "public", "fonts"), { recursive: true });
for (const packageName of fontPackages) {
  const source = path.join(root, "node_modules", packageName, "files");
  await cp(source, path.join(root, "public", "fonts", packageName.split("/")[1]), { recursive: true });
}
console.log("Copied local font assets to public/fonts.");
