import { decodeMockInvoice, encodeMockInvoice, isMockInvoice } from "../bolt11";
import { randomBytesHex, sha256Hex } from "../crypto";
import { InvoiceError, PaymentError } from "../errors";
import type {
  Balance,
  CreateInvoiceParams,
  DecodedInvoice,
  Invoice,
  PaymentResult,
  WalletBackend,
} from "../types";

interface StoredInvoice extends Invoice {
  payeeId: string;
  preimage: string;
}

interface MockAccount {
  id: string;
  balanceSats: number;
}

/**
 * In-process Lightning stand-in. Wallets on the same network can invoice and
 * pay each other. No keys, no channels, no real funds.
 */
export class MockLightningNetwork {
  private readonly accounts = new Map<string, MockAccount>();
  private readonly invoices = new Map<string, StoredInvoice>();
  private readonly invoicesByBolt11 = new Map<string, string>();

  createWallet(options: { id: string; balanceSats?: number }): MockWalletBackend {
    if (this.accounts.has(options.id)) {
      throw new Error(`Mock wallet already exists: ${options.id}`);
    }
    this.accounts.set(options.id, {
      id: options.id,
      balanceSats: options.balanceSats ?? 0,
    });
    return new MockWalletBackend(this, options.id);
  }

  getWallet(id: string): MockWalletBackend {
    if (!this.accounts.has(id)) {
      throw new Error(`Unknown mock wallet: ${id}`);
    }
    return new MockWalletBackend(this, id);
  }

  /** @internal */
  account(id: string): MockAccount {
    const account = this.accounts.get(id);
    if (!account) throw new Error(`Unknown mock wallet: ${id}`);
    return account;
  }

  /** @internal */
  storeInvoice(invoice: StoredInvoice): void {
    this.invoices.set(invoice.paymentHash, invoice);
    this.invoicesByBolt11.set(invoice.bolt11, invoice.paymentHash);
  }

  /** @internal */
  getInvoiceByHash(paymentHash: string): StoredInvoice | undefined {
    return this.invoices.get(paymentHash.toLowerCase());
  }

  /** @internal */
  getInvoiceByBolt11(bolt11: string): StoredInvoice | undefined {
    const hash = this.invoicesByBolt11.get(bolt11.trim());
    return hash ? this.invoices.get(hash) : undefined;
  }
}

export class MockWalletBackend implements WalletBackend {
  readonly kind = "mock" as const;
  readonly simulated = true;

  constructor(
    private readonly network: MockLightningNetwork,
    readonly walletId: string,
  ) {}

  async getBalance(): Promise<Balance> {
    return { balanceSats: this.network.account(this.walletId).balanceSats };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    if (!Number.isInteger(params.amountSats) || params.amountSats <= 0) {
      throw new InvoiceError("amountSats must be a positive integer");
    }
    const preimage = randomBytesHex(32);
    const paymentHash = sha256Hex(Buffer.from(preimage, "hex"));
    const createdAt = Math.floor(Date.now() / 1000);
    const expirySeconds = params.expirySeconds ?? 3600;
    const expiresAt = createdAt + expirySeconds;
    const bolt11 = encodeMockInvoice({
      amountSats: params.amountSats,
      paymentHash,
      expiresAt,
      nonce: randomBytesHex(4),
    });
    const invoice: StoredInvoice = {
      bolt11,
      paymentHash,
      amountSats: params.amountSats,
      memo: params.memo,
      status: "open",
      createdAt,
      expiresAt,
      payeeId: this.walletId,
      preimage,
    };
    this.network.storeInvoice(invoice);
    return publicInvoice(invoice);
  }

  async payInvoice(bolt11: string): Promise<PaymentResult> {
    if (!isMockInvoice(bolt11)) {
      throw new PaymentError("Mock backend can only pay ZapKit simulated invoices");
    }
    const stored = this.network.getInvoiceByBolt11(bolt11);
    if (!stored) {
      throw new PaymentError("Invoice not found on this simulated network");
    }
    const now = Math.floor(Date.now() / 1000);
    if (stored.status === "paid") {
      throw new PaymentError("Invoice is already paid");
    }
    if (stored.status !== "open" || stored.expiresAt <= now) {
      stored.status = "expired";
      throw new PaymentError("Invoice has expired");
    }

    const payer = this.network.account(this.walletId);
    if (payer.balanceSats < stored.amountSats) {
      throw new PaymentError("Insufficient simulated balance");
    }

    payer.balanceSats -= stored.amountSats;
    this.network.account(stored.payeeId).balanceSats += stored.amountSats;
    stored.status = "paid";

    return {
      paymentHash: stored.paymentHash,
      preimage: stored.preimage,
      amountSats: stored.amountSats,
      feeSats: 0,
      status: "succeeded",
      bolt11: stored.bolt11,
    };
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    const stored = this.network.getInvoiceByHash(paymentHash);
    if (!stored) {
      throw new InvoiceError("Invoice not found");
    }
    const now = Math.floor(Date.now() / 1000);
    if (stored.status === "open" && stored.expiresAt <= now) {
      stored.status = "expired";
    }
    const invoice = publicInvoice(stored);
    if (stored.status === "paid" && stored.payeeId === this.walletId) {
      invoice.preimage = stored.preimage;
    }
    return invoice;
  }

  async decodeInvoice(bolt11: string): Promise<DecodedInvoice> {
    return decodeMockInvoice(bolt11);
  }
}

function publicInvoice(stored: StoredInvoice): Invoice {
  return {
    bolt11: stored.bolt11,
    paymentHash: stored.paymentHash,
    amountSats: stored.amountSats,
    memo: stored.memo,
    status: stored.status,
    createdAt: stored.createdAt,
    expiresAt: stored.expiresAt,
  };
}

/** Process-wide mock network used by the MCP server and examples. */
let sharedNetwork: MockLightningNetwork | undefined;

export function getSharedMockNetwork(): MockLightningNetwork {
  if (!sharedNetwork) sharedNetwork = new MockLightningNetwork();
  return sharedNetwork;
}

export function resetSharedMockNetwork(): void {
  sharedNetwork = new MockLightningNetwork();
}
