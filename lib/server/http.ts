import { ZodError, z } from "zod";
import { requireIdentity } from "../../cursor/identity";
import { ZapkitError } from "../../src/errors";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Caller = { owner: string; name: string; isPerson: boolean };

const PRIVATE = { "Cache-Control": "private, no-store" };
const STATUS_BY_CODE: Record<string, number> = {
  BUDGET_EXCEEDED: 403,
  PAYMENT_FAILED: 402,
  PAYMENT_UNKNOWN: 504,
  WALLET_ERROR: 502,
};

async function identify(request: Request): Promise<Caller | Response> {
  const identity = await requireIdentity(request);
  if (identity instanceof Response) return identity;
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
  handler: (context: { caller: Caller; params: Params; body: unknown }) => Promise<unknown>,
  options: { manage?: boolean } = {},
) {
  return async (request: Request, context: { params: Promise<Params> }): Promise<Response> => {
    try {
      const caller = await identify(request);
      if (caller instanceof Response) return caller;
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
      const result = await handler({ caller, params: await context.params, body });
      return Response.json(result ?? { ok: true }, { headers: PRIVATE });
    } catch (error) {
      return toErrorResponse(error);
    }
  };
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
