import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApi } from "../../scripts/build-api.mjs";

const root = path.resolve(import.meta.dirname, "../..");
// Inside the repository, so that the bundle's external packages resolve
const outdir = path.join(root, "node_modules/.cache/vercel-bundle-test");

let bundle: Awaited<ReturnType<typeof buildApi>>;

beforeAll(async () => {
  bundle = await buildApi(outdir);
}, 60_000);

afterAll(() => rm(outdir, { recursive: true, force: true }));

describe("Vercel API bundle", () => {
  it("inlines local code, including @shared/*, and leaves dev-only packages out", () => {
    expect(bundle.inputs).toContain("shared/schema.ts");
    expect(bundle.inputs).toContain("server/lib/easService.ts");
    expect(bundle.inputs).not.toContain("server/vite.ts");
    expect(bundle.external).not.toContain("vite");
  });

  it("is what api/index.ts re-exports", () => {
    expect(path.basename(bundle.entry)).toBe("vercel.mjs");
    expect(readFileSync(path.join(root, "api/index.ts"), "utf8")).toContain('"../dist/server/vercel.mjs"');
  });

  it("loads every chunk and serves requests under Vercel's module rules, without tsx or path aliases", async () => {
    const script = `
      import { readdirSync } from "node:fs";
      import { createServer } from "node:http";
      const dir = ${JSON.stringify(pathToFileURL(outdir).href)};
      for (const file of readdirSync(new URL(dir))) await import(dir + "/" + file);
      const { default: app } = await import(${JSON.stringify(pathToFileURL(bundle.entry).href)});
      const server = createServer(app).listen(0, "127.0.0.1", async () => {
        const res = await fetch("http://127.0.0.1:" + server.address().port + "/health");
        console.log("RESULT " + JSON.stringify({ status: res.status, body: await res.json() }));
        process.exit(0);
      });
    `;
    // Nothing configured, not even VERCEL: the app has to load, then report that it is unavailable
    const { PATH, SystemRoot } = process.env;
    // Vercel's launcher rejects require() of ES modules, which plain Node.js allows
    const args = ["--no-experimental-require-module", "--input-type=module", "-e", script];
    const { stdout } = await promisify(execFile)(process.execPath, args, {
      cwd: outdir,
      env: { PATH, SystemRoot, NODE_ENV: "production" } as NodeJS.ProcessEnv,
    });
    expect(JSON.parse(stdout.split("RESULT ")[1])).toMatchObject({
      status: 503,
      body: { error: "Service temporarily unavailable" },
    });
    // The bundle marks itself as running on Vercel before the logger chunk is evaluated
    expect(existsSync(path.join(outdir, "logs"))).toBe(false);
  }, 60_000);
});
