import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Express, Request, Response as ExpressResponse } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENV = {
  VERCEL: "1",
  VERCEL_URL: "ipe-preview.vercel.app",
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://user:password@127.0.0.1:1/unused",
  PRIVY_APP_ID: "privy-app",
  PRIVY_APP_SECRET: "privy-secret",
  SESSION_SECRET: "session-secret",
  NEYNAR_API_KEY: "neynar-key",
  FARCASTER_DEVELOPER_MNEMONIC: "unused",
  EAS_ATTESTATION_MNEMONIC: "unused",
  ENS_ADMIN_MNEMONIC: "unused",
  STRIPE_WEBHOOK_SECRET: "whsec_test",
};

let app: Express;
let servers: Server[];

/** Fresh module graph per test, like a cold start. */
async function coldStart() {
  vi.resetModules();
  ({ default: app } = await import("../vercel"));
  const { storage } = await import("../storage");
  vi.spyOn(storage, "getAllMembers").mockResolvedValue([]);
}

async function serve(listener: RequestListener = app): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  servers = [];
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  await coldStart();
}, 60_000);

afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Vercel entry point", () => {
  it("exports the Express app itself, so Vercel does not add its req/res helpers", () => {
    expect(typeof app).toBe("function");
    expect(typeof app.listen).toBe("function");
  });

  it("serves /health with security headers", async () => {
    const res = await fetch(`${await serve()}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "healthy", database: "connected" });
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("answers unknown API paths with a JSON 404", async () => {
    const res = await fetch(`${await serve()}/api/does-not-exist`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "API endpoint not found" });
  });

  it("allows the deployment's own vercel.app origin and still blocks others", async () => {
    const url = await serve();
    const own = await fetch(`${url}/health`, { headers: { Origin: "https://ipe-preview.vercel.app" } });
    expect(own.headers.get("access-control-allow-origin")).toBe("https://ipe-preview.vercel.app");
    const other = await fetch(`${url}/health`, { headers: { Origin: "https://someone-else.vercel.app" } });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    expect(other.status).toBe(500);
  });

  it("initializes the database once, even for concurrent first requests", async () => {
    const { pool: before } = await import("../db");
    expect(before).toBeUndefined();

    const url = await serve();
    await Promise.all([1, 2, 3].map(() => fetch(`${url}/health`)));
    const { pool: first } = await import("../db");
    expect(first).toBeDefined();

    await fetch(`${url}/health`);
    expect((await import("../db")).pool).toBe(first);
  });

  it("returns 503 without leaking details when a cold start fails, then recovers", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await coldStart();
    const url = await serve();

    const failed = await fetch(`${url}/health`);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("5");
    expect(await failed.text()).not.toContain("DATABASE_URL");

    vi.stubEnv("DATABASE_URL", ENV.DATABASE_URL);
    expect((await fetch(`${url}/health`)).status).toBe(200);
  });

  it("does not require optional variables such as RESEND_API_KEY", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const { validateEnvironment } = await import("../lib/validateEnv");
    expect(() => validateEnvironment()).not.toThrow();
  });
});

describe("POST /api/stripe-webhook raw body", () => {
  // Pretty-printed with non-ASCII text: parsing and re-serializing would change the bytes
  const payload = JSON.stringify({ id: "evt_1", type: "customer.created", data: { object: { name: "Ipê  Ünïcode" } } }, null, 2);
  const sign = (body: string, secret = ENV.STRIPE_WEBHOOK_SECRET) => {
    const timestamp = Math.floor(Date.now() / 1000);
    return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
  };
  const send = async (url: string, body = payload, signature = sign(payload)) => {
    const res = await fetch(`${url}/api/stripe-webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", "Stripe-Signature": signature },
      body,
    });
    return { status: res.status, body: await res.json() };
  };
  const accepted = { status: 200, body: { received: true, ignored: "customer.created" } };
  const rejected = { status: 400, body: { error: "Invalid Stripe signature." } };

  /** Reads the request before Express does, as a hosting layer might. */
  const consumedBy = (prepare: (req: Request, raw: Buffer) => void): RequestListener => async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    prepare(req as Request, Buffer.concat(chunks));
    app(req as Request, res as ExpressResponse);
  };

  it("accepts a valid signature and rejects a tampered body or wrong secret", async () => {
    const url = await serve();
    expect(await send(url)).toEqual(accepted);
    expect(await send(url, payload.replace("evt_1", "evt_2"))).toEqual(rejected);
    expect(await send(url, payload, sign(payload, "whsec_other"))).toEqual(rejected);
  });

  it("recovers the bytes replayed by Vercel's Node.js request helpers", async () => {
    // Mirrors restoreBody() and the lazy body getter in @vercel/node
    const url = await serve(consumedBy((req, raw) => {
      const replay = new PassThrough();
      replay.end(raw);
      req.read = replay.read.bind(replay);
      Object.defineProperty(req, "body", {
        configurable: true,
        get: () => JSON.parse(raw.toString()),
        set: (value) => Object.defineProperty(req, "body", { configurable: true, writable: true, value }),
      });
    }));
    expect(await send(url)).toEqual(accepted);
    expect(await send(url, payload.replace("evt_1", "evt_2"))).toEqual(rejected);
  });

  it.each<[string, (req: Request, raw: Buffer) => void]>([
    ["a rawBody buffer", (req, raw) => Object.assign(req, { rawBody: raw, body: JSON.parse(raw.toString()) })],
    ["a rawBody string", (req, raw) => Object.assign(req, { rawBody: raw.toString() })],
    ["a body buffer", (req, raw) => Object.assign(req, { body: raw })],
  ])("uses %s left by the host", async (_name, prepare) => {
    expect(await send(await serve(consumedBy(prepare)))).toEqual(accepted);
  });

  it("rejects the event when only parsed JSON is left", async () => {
    const url = await serve(consumedBy((req, raw) => Object.assign(req, { body: JSON.parse(raw.toString()) })));
    expect(await send(url)).toEqual(rejected);
  });

  it("returns 400 for malformed JSON", async () => {
    expect((await send(await serve(), "{bad", sign("{bad"))).status).toBe(400);
  });
});

describe("vercel.json", () => {
  const config = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../vercel.json"), "utf8"));

  it("gives static pages the same security headers as the Express server", async () => {
    const { securityHeaders } = await import("../middleware/validation");
    const expected: Record<string, string> = {};
    securityHeaders({} as Request, { setHeader: (key: string, value: string) => { expected[key] = value; } } as never, () => {});

    const headers = config.headers[0].headers as Array<{ key: string; value: string }>;
    expect(Object.fromEntries(headers.map(({ key, value }) => [key, value]))).toEqual(expected);
  });
});
