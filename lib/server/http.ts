import { randomBytes } from "node:crypto";
import { ZodError, z } from "zod";
import { getIdentity } from "../../cursor/identity";
import { ZapkitError } from "../../src/errors";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Caller = { owner: string; name: string; isPerson: boolean; setCookie?: string };

const PRIVATE = { "Cache-Control": "private, no-store" };
const STATUS_BY_CODE: Record<string, number> = {
  BUDGET_EXCEEDED: 403,
  PAYMENT_FAILED: 402,
  PAYMENT_UNKNOWN: 504,
  WALLET_ERROR: 502,
};
const VISITOR_COOKIE = "zapkit_visitor";
const VISITOR_ID = /^[0-9a-f]{32}$/;

async function identify(request: Request): Promise<Caller | Response> {
  const identity = await getIdentity(request);
  if (identity.verified) {
    // Outside Grok Bot there is no sign-in, and every visitor would be the same local user with access to the wallets.
    if (identity.simulated && process.env.NODE_ENV === "production") {
      throw new HttpError(403, "This server has no sign-in set up. See Known limits in the README.");
    }
    // An API key acts for the person who made it. Team keys have no single owner, so they own no agents.
    const userId = identity.kind === "person" ? identity.userId : identity.ownerUserId;
    if (userId === undefined) throw new HttpError(403, "This API key does not belong to a person");
    const prefix = identity.stage === "preview" ? "preview:" : "";
    return { owner: `${prefix}u${userId}`, name: identity.name, isPerson: identity.kind === "person" };
  }
  // Local development signs in as the test user from cursor/identity.dev.ts.
  if (identity.reason !== "missing_header") {
    return Response.json({ error: "unauthorized", reason: identity.reason }, { status: 401, headers: PRIVATE });
  }
  // Outside Grok Bot there is no sign-in, and every visitor would be the same local user with access to the wallets.
  if (process.env.NODE_ENV === "production" && !process.env.CURSOR_APP_ID) {
    throw new HttpError(403, "This server has no sign-in set up. See Known limits in the README.");
  }
  // A published public app gets no identity header. Give each browser its own visitor session.
  if (process.env.CURSOR_APP_ID) {
    const existing = readCookie(request, VISITOR_COOKIE);
    const id = existing && VISITOR_ID.test(existing) ? existing : randomBytes(16).toString("hex");
    return {
      owner: `v${id}`,
      name: "Visitor",
      isPerson: true,
      setCookie: existing === id ? undefined : visitorCookie(id, request),
    };
  }
  return Response.json({ error: "unauthorized", reason: identity.reason }, { status: 401, headers: PRIVATE });
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function visitorCookie(id: string, request: Request): string {
  const secure = new URL(request.url).protocol === "https:" || Boolean(process.env.CURSOR_APP_ID);
  return `${VISITOR_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? "; Secure" : ""}`;
}

export function toErrorResponse(error: unknown): Response {
  const reply = (status: number, message: string, code?: string) =>
    Response.json({ error: message, code }, { status, headers: PRIVATE });
  if (error instanceof HttpError) return reply(error.status, error.message);
  if (error instanceof ZapkitError) return reply(STATUS_BY_CODE[error.code] ?? 400, error.message, error.code);
  if (error instanceof ZodError) return reply(400, error.issues[0]?.message ?? "Invalid request");
  console.error("Unexpected error:", error instanceof Error ? error.stack : error);
  return reply(500, "Something went wrong on the server");
}

/**
 * Wraps a route: identifies the caller, blocks requests forged by other sites
 * and turns errors into JSON. `manage` routes hold wallet connections and
 * limits, so an API key, which may be driven by an AI agent, cannot use them.
 */
export function route<Params extends Record<string, string>>(
  handler: (context: { caller: Caller; params: Params; body: unknown; request: Request }) => Promise<unknown>,
  options: { manage?: boolean } = {},
) {
  return async (request: Request, context: { params: Promise<Params> }): Promise<Response> => {
    let caller: Caller | undefined;
    try {
      const identified = await identify(request);
      if (identified instanceof Response) return identified;
      caller = identified;
      let body: unknown;
      if (request.method !== "GET") {
        const site = request.headers.get("sec-fetch-site");
        if (site && site !== "same-origin" && site !== "none") throw new HttpError(403, "Cross-site request refused");
        if (!request.headers.get("content-type")?.startsWith("application/json")) {
          throw new HttpError(415, "Send JSON");
        }
        const text = await request.text();
        if (text.length > 60_000) throw new HttpError(413, "Request too large");
        try {
          body = JSON.parse(text);
        } catch {
          throw new HttpError(400, "Invalid JSON");
        }
      }
      if (options.manage && !caller.isPerson) {
        throw new HttpError(403, "Only a signed-in person can change agents, wallets, limits and services");
      }
      const result = await handler({ caller, params: await context.params, body, request });
      return withSession(Response.json(result ?? { ok: true }, { headers: PRIVATE }), caller);
    } catch (error) {
      return withSession(toErrorResponse(error), caller);
    }
  };
}

function withSession(response: Response, caller?: Caller): Response {
  if (caller?.setCookie) response.headers.append("Set-Cookie", caller.setCookie);
  return response;
}

export const sats = (label: string) =>
  z
    .number({ error: `${label} must be a number of sats` })
    .int(`${label} must be a whole number of sats`)
    .positive(`${label} must be more than zero`)
    .max(1_000_000_000, `${label} is too large`);

export const text = (label: string, max: number) =>
  z
    .string({ error: `${label} is required` })
    .trim()
    .min(1, `${label} is required`)
    .max(max, `${label} is too long`)
    .refine((value) => !value.includes("\0"), `${label} has an invalid character`);
