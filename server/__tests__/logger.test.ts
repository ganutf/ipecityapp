import { afterEach, describe, expect, it, vi } from "vitest";
import winston from "winston";

/** Import logger.ts from scratch and count the file transports it creates, without touching the disk. */
async function countFileTransports(env: Record<string, string>): Promise<number> {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const created = vi.fn();
  class FakeFile extends winston.transports.Console {
    constructor(options: winston.transports.FileTransportOptions) {
      super({ silent: true });
      created(options.filename);
    }
  }
  vi.spyOn(winston.transports, "File", "get").mockReturnValue(FakeFile as never);
  vi.resetModules();
  const { default: logger } = await import("../logger");
  expect(logger.transports.length).toBe(1 + created.mock.calls.length);
  return created.mock.calls.length;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("logger transports", () => {
  it("logs only to the console on Vercel", async () => {
    expect(await countFileTransports({ NODE_ENV: "production", VERCEL: "1" })).toBe(0);
  });

  it("still writes log files on the production server", async () => {
    expect(await countFileTransports({ NODE_ENV: "production", VERCEL: "" })).toBe(2);
  });
});
