/** First-seen merchant pins, in memory or on disk. */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Aifp1Error } from "./errors.js";

// ── Merchant pins ─────────────────────────────────────────────────────────
//
// The gateway resolves slug → merchant on every request, so a slug that
// changes hands makes the 402 name the new merchant — and a client that quotes
// whatever the 402 names pays them. The gateway keeps a slug with the site
// that published it; the pin is the client's own line, in depth. The merchant
// a site was first paid as is remembered, and a 402 naming another one is
// refused before anything is quoted.

/** Where the merchant each gateway site was first paid as is remembered. */
export interface Aifp1MerchantPinStore {
  /** The merchant `site` is pinned to, or undefined if it never was. */
  get(site: string): Promise<string | undefined>;
  /** Pin `site` to `merchantId`, replacing any earlier pin. Durable once it resolves. */
  set(site: string, merchantId: string): Promise<void>;
}

/** Pins that last as long as the process. */
export class MemoryMerchantPinStore implements Aifp1MerchantPinStore {
  private readonly pins = new Map<string, string>();
  async get(site: string): Promise<string | undefined> {
    return this.pins.get(site);
  }
  async set(site: string, merchantId: string): Promise<void> {
    this.pins.set(site, merchantId);
  }
}

/**
 * One owner-only JSON file per site under `directory`, named by the SHA-256 of
 * the site. A file per site makes every pin one atomic rename: no lock, and
 * two processes pinning different sites cannot lose each other's write.
 */
export class FileMerchantPinStore implements Aifp1MerchantPinStore {
  constructor(readonly directory: string) {}

  /** `merchant-pins` beside the spend ledger: AIFINPAY_STATE_DIR, or ~/.aifinpay. */
  static default(): FileMerchantPinStore {
    const base = process.env.AIFINPAY_STATE_DIR || join(homedir(), ".aifinpay");
    return new FileMerchantPinStore(join(base, "merchant-pins"));
  }

  private path(site: string): string {
    return join(this.directory, `${createHash("sha256").update(site).digest("hex")}.json`);
  }

  async get(site: string): Promise<string | undefined> {
    const path = this.path(site);
    let pin: { site?: unknown; merchant_id?: unknown } | null = null;
    try {
      pin = JSON.parse(await readFile(path, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    }
    // Unreadable is not "never paid": treating it so would pin whoever answers next.
    if (!pin || pin.site !== site || typeof pin.merchant_id !== "string" || !pin.merchant_id) {
      throw new Aifp1Error(
        `merchant pin ${path} for ${site} is unreadable — refusing to pay. ` +
          "Pass allowMerchantChange: true or expectedMerchantId to pin the merchant the site names now."
      );
    }
    return pin.merchant_id;
  }

  async set(site: string, merchantId: string): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = this.path(site);
    const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ site, merchant_id: merchantId }), "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, path);
    } finally {
      await unlink(temporary).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    }
    const directory = await open(this.directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}
