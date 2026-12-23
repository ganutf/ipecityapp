// Bundles the Vercel function: server/vercel.ts -> dist/server/vercel.mjs plus lazily loaded chunks.
import { rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");

export async function buildApi(outdir = path.join(root, "dist/server")) {
  await rm(outdir, { recursive: true, force: true });

  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: ["server/vercel.ts"],
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    metafile: true,
    logLevel: "warning",
    alias: { "@shared": path.join(root, "shared") },
    // Modules read these at import time, and chunks are evaluated before the entry point's
    // own code, so every output file sets them. Vercel normally provides both, but VERCEL is
    // absent when "Automatically expose System Environment Variables" is off, and Winston
    // would then try to write log files to the read-only filesystem.
    banner: { js: 'process.env.VERCEL ||= "1"; process.env.NODE_ENV ||= "production";' },
    // npm packages stay in node_modules, where Vercel traces them. Inlining them
    // would break jsdom and others that read their own files at runtime.
    packages: "external",
    // Required for that tracing, not just for lazy loading. Without splitting, esbuild
    // moves easService.ts's top-level createRequire() into a function, Vercel no longer
    // sees which package it loads, and the EAS SDK is missing from the deployment.
    splitting: true,
  });

  const imports = Object.values(metafile.outputs).flatMap((output) => output.imports);
  const external = [...new Set(imports.filter((i) => i.external).map((i) => i.path))].sort();
  const unresolved = external.filter((p) => /^(@shared|@|\.{1,2})\//.test(p));
  if (unresolved.length > 0) {
    throw new Error(`Local imports left unresolved in the API bundle: ${unresolved.join(", ")}`);
  }

  return { entry: path.join(outdir, "vercel.mjs"), external, inputs: Object.keys(metafile.inputs) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { entry, external } = await buildApi();
  console.log(`Built ${path.relative(root, entry)} (${external.length} external packages)`);
}
