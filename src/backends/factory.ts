import type { BackendKind, WalletBackend } from "../types";
import { LndBackend, lndFromEnv } from "./lnd";
import { LnbitsBackend, lnbitsFromEnv } from "./lnbits";
import { MockLightningNetwork, MockWalletBackend, getSharedMockNetwork } from "./mock";
import { NwcBackend, nwcFromEnv } from "./nwc";

export interface CreateBackendOptions {
  kind?: BackendKind;
  env?: NodeJS.ProcessEnv;
  mock?: {
    network?: MockLightningNetwork;
    walletId?: string;
    balanceSats?: number;
  };
}

export function createBackendFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: CreateBackendOptions = {},
): WalletBackend {
  const kind = (options.kind ?? env.ZAPKIT_BACKEND ?? "mock").toLowerCase() as BackendKind;
  switch (kind) {
    case "mock": {
      const network = options.mock?.network ?? getSharedMockNetwork();
      const walletId = options.mock?.walletId ?? env.ZAPKIT_AGENT_ID ?? "mcp-agent";
      try {
        return network.getWallet(walletId);
      } catch {
        return network.createWallet({
          id: walletId,
          balanceSats: options.mock?.balanceSats ?? 100_000,
        });
      }
    }
    case "nwc":
      return options.env ? nwcFromEnv(options.env) : nwcFromEnv(env);
    case "lnbits":
      return options.env ? lnbitsFromEnv(options.env) : lnbitsFromEnv(env);
    case "lnd":
      return options.env ? lndFromEnv(options.env) : lndFromEnv(env);
    default:
      throw new Error(`Unknown ZAPKIT_BACKEND: ${kind}`);
  }
}

export { LndBackend, LnbitsBackend, MockLightningNetwork, MockWalletBackend, NwcBackend };
