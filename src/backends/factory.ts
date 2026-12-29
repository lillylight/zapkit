import { WalletError } from "../errors";
import type { WalletBackend } from "../types";
import { lnbitsFromEnv } from "./lnbits";
import { lndFromEnv } from "./lnd";
import { nwcFromEnv } from "./nwc";

/** Picks the wallet from ZAPKIT_BACKEND, or from whichever wallet variables are set. */
export function createBackendFromEnv(env: NodeJS.ProcessEnv = process.env): WalletBackend {
  const configured = env.NWC_URL ? "nwc" : env.LNBITS_URL ? "lnbits" : env.LND_REST_URL ? "lnd" : undefined;
  const kind = env.ZAPKIT_BACKEND?.toLowerCase() || configured;
  switch (kind) {
    case "nwc":
      return nwcFromEnv(env);
    case "lnbits":
      return lnbitsFromEnv(env);
    case "lnd":
      return lndFromEnv(env);
    case undefined:
      throw new WalletError("No wallet is configured. Set NWC_URL, or the LNbits or LND variables in .env.example.");
    default:
      throw new WalletError(`Unknown ZAPKIT_BACKEND "${kind}". Use nwc, lnbits or lnd.`);
  }
}
