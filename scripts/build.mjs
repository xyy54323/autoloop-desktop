import { build } from "esbuild";
import { mkdir, copyFile } from "node:fs/promises";
await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["src/app.js"],
  bundle: true,
  outfile: "dist/app.js",
  format: "esm",
  target: "chrome140",
  sourcemap: false,
});
await Promise.all(
  ["index.html", "style.css"].map((file) =>
    copyFile(`src/${file}`, `dist/${file}`),
  ),
);
console.log("Built dist/");
