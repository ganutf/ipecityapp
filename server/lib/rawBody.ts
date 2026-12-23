import type { NextFunction, Request, Response } from "express";
import logger from "../logger";

export type RawBodyRequest = Request & { rawBody?: Buffer | string; _body?: boolean };

function hasBody(req: Request): boolean {
  return req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"]) > 0;
}

function recoverRawBody(req: RawBodyRequest): Buffer | undefined {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (typeof req.rawBody === "string") return Buffer.from(req.rawBody, "utf8");

  // Vercel's Node.js request helpers drain the socket, then replay the exact
  // bytes through a req.read() defined on the request instance itself.
  if (Object.prototype.hasOwnProperty.call(req, "read")) {
    const chunks: Buffer[] = [];
    for (let chunk = req.read(); chunk !== null; chunk = req.read()) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length > 0) return Buffer.concat(chunks);
  }

  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return Buffer.from(req.body, "utf8");
  return undefined;
}

/**
 * express.json() reads the request stream itself and its `verify` hook stores
 * req.rawBody. If the host already consumed that stream, express.json() fails
 * with "stream is not readable", so recover the original bytes here and mark
 * the body as parsed.
 *
 * When only a parsed object is left, rawBody stays undefined on purpose: the
 * Stripe signature covers the exact bytes sent, and re-serialized JSON must not
 * be accepted in their place. The webhook then rejects the request.
 */
export function restoreConsumedBody(req: Request, _res: Response, next: NextFunction) {
  if (req.readable || !hasBody(req)) return next();

  const request = req as RawBodyRequest;
  try {
    const raw = recoverRawBody(request);
    if (raw) {
      request.rawBody = raw;
      if (req.is("json")) request.body = JSON.parse(raw.toString("utf8"));
      request.body ??= {};
    } else {
      logger.warn("Request body was consumed before Express and its raw bytes are unavailable", { path: req.path });
    }
    request._body = true; // body-parser's own "already parsed" flag
    return next();
  } catch {
    return next(Object.assign(new Error("Invalid request body"), { status: 400 }));
  }
}
