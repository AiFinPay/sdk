// What catalogs say about this server must be something the server does.
//
// server.json (the MCP registry entry) and smithery.yaml (shipped in the npm
// tarball) are read by people deciding whether to give this server a wallet.
// Both drifted while the code was hardened: they promised payment on Solana and
// "8 EVM chains", described AIFINPAY_MAX_USD as a cap for the retired
// agent_call tool with a 0.10 default the code does not have, and listed tools
// that are no longer registered while omitting the one that pays. PR #16 had
// removed the same claims on its branch; they never reached main.
//
// The checks run one way only — metadata against code — so code may grow
// (a new tool, a new variable) before the metadata catches up, but the metadata
// can never promise what the code does not do.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const serverJson = JSON.parse(read("../server.json")) as {
  name: string;
  version: string;
  description: string;
  packages: { version: string; environmentVariables?: { name: string; description: string }[] }[];
};
const manifest = JSON.parse(read("../package.json")) as {
  version: string;
  mcpName: string;
  dependencies: Record<string, string>;
};
const smithery = read("../smithery.yaml");

// Just enough YAML for this file's two lists, without adding a dependency.
function smitheryBlock(start: RegExp, end: RegExp): string {
  const [, after = ""] = smithery.split(start);
  return after.split(end)[0];
}
const smitheryTools = [...smitheryBlock(/^tools:\s*$/m, /^\S/m).matchAll(/^\s*-\s*name:\s*([a-z_]+)\s*$/gm)].map(
  (m) => m[1]
);
const configBlock = smitheryBlock(/^ {2}properties:\s*$/m, /^ {2}\S/m);
const smitheryEnv = [...configBlock.matchAll(/^ {4}([A-Z][A-Z0-9_]*):\s*$/gm)].map((m) => m[1]);
function smitheryProperty(name: string): string {
  const [, after = ""] = configBlock.split(new RegExp(`^ {4}${name}:\\s*$`, "m"));
  return after.split(/^ {4}\S/m)[0];
}
const smitheryDescription = smithery.match(/^description:\s*(.+)$/m)?.[1] ?? "";
const serverJsonEnv = serverJson.packages.flatMap((p) => p.environmentVariables ?? []);

/** Every environment variable name the server's own code reads. */
function envNamesReadByCode(): Set<string> {
  const names = new Set<string>();
  const walk = (dir: URL) => {
    for (const entry of readdirSync(dir)) {
      const file = new URL(entry, dir);
      if (statSync(file).isDirectory()) walk(new URL(`${entry}/`, dir));
      else if (/\.(ts|js|mjs)$/.test(entry)) {
        const src = readFileSync(file, "utf8");
        for (const m of src.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[["']([A-Z][A-Z0-9_]*)["']\]/g))
          names.add(m[1] ?? m[2]);
      }
    }
  };
  walk(new URL("../src/", import.meta.url));
  walk(new URL("../bin/", import.meta.url));
  return names;
}

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Tool names a fully configured, payment-enabled server registers. */
async function registeredTools(): Promise<string[]> {
  const home = mkdtempSync(join(tmpdir(), "aifp-metadata-"));
  homes.push(home);
  const active = await createServer({
    seedHash: "44".repeat(32),
    walletHome: home,
    paymentsEnabled: true,
    maxAmountUsd: 0.5,
    dailyAmountUsd: 2,
    maxGasPol: "0.3",
    gatewayOrigins: ["https://merchant.example"],
    logFn: () => {},
  });
  const client = new Client({ name: "registry-metadata-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await active.server.connect(right);
  await client.connect(left);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
    await active.server.close();
  }
}

describe("smithery.yaml and server.json describe this server", () => {
  it("pins each @aifinpay dependency to one published version and does not ship the skill package", () => {
    const own = Object.entries(manifest.dependencies).filter(([name]) => name.startsWith("@aifinpay/"));
    expect(own.map(([name]) => name)).toContain("@aifinpay/agent");
    expect(own.map(([name]) => name)).not.toContain("@aifinpay/skill");
    for (const [name, version] of own) expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("server.json names this package version, so the registry entry cannot fall behind a release", () => {
    expect(serverJson.version).toBe(manifest.version);
    for (const pkg of serverJson.packages) expect(pkg.version).toBe(manifest.version);
    expect(serverJson.name).toBe(manifest.mcpName);
  });

  it("advertise only tools a configured server registers, including the one that pays", async () => {
    const registered = await registeredTools();
    expect(smitheryTools.length).toBeGreaterThan(0);
    for (const name of smitheryTools) expect(registered, `smithery.yaml lists ${name}`).toContain(name);
    expect(smitheryTools).toContain("payable_fetch");
  });

  it("name only environment variables the server reads", () => {
    const read = envNamesReadByCode();
    expect(smitheryEnv.length).toBeGreaterThan(0);
    for (const name of smitheryEnv) expect(read, `smithery.yaml configSchema.${name}`).toContain(name);
    for (const { name } of serverJsonEnv) expect(read, `server.json environmentVariables ${name}`).toContain(name);
  });

  it("document every payment variable an owner may set", () => {
    for (const name of [
      "AIFINPAY_PAYMENTS_ENABLED",
      "AIFINPAY_MAX_USD",
      "AIFINPAY_DAILY_USD",
      "AIFINPAY_GATEWAY_ORIGINS",
      "AIFINPAY_MAX_GAS_POL",
      // 2.5: the chain and its native gas cap, which Base needs.
      "AIFINPAY_PAY_CHAIN",
      "AIFINPAY_MAX_GAS",
    ]) {
      expect(smitheryEnv, `smithery.yaml configSchema`).toContain(name);
      expect(
        serverJsonEnv.map((v) => v.name),
        `server.json environmentVariables`
      ).toContain(name);
    }
  });

  it("describe AIFINPAY_MAX_USD and AIFINPAY_DAILY_USD as lowering the built-in ceiling", () => {
    // 2.12.1: the server has a built-in $5 / $20 ceiling and the env can only
    // lower it. A catalog that still said "required" would send owners to set
    // variables nobody needs; one that offered a higher default would be refused.
    expect(smitheryProperty("AIFINPAY_MAX_USD")).toMatch(/built-in \$5/);
    expect(smitheryProperty("AIFINPAY_DAILY_USD")).toMatch(/built-in \$20/);
    for (const name of [
      "AIFINPAY_MAX_USD",
      "AIFINPAY_DAILY_USD",
      "AIFINPAY_GATEWAY_ORIGINS",
      "AIFINPAY_PAYMENTS_ENABLED",
    ]) {
      expect(smitheryProperty(name), `smithery.yaml ${name}`).not.toMatch(/required/i);
      const entry = serverJsonEnv.find((v) => v.name === name);
      expect(entry?.description, `server.json ${name}`).not.toMatch(/required/i);
    }
    expect(serverJsonEnv.find((v) => v.name === "AIFINPAY_MAX_USD")?.description).toMatch(/\$5/);
    expect(serverJsonEnv.find((v) => v.name === "AIFINPAY_MAX_USD")?.description).not.toMatch(/agent_call/);
    // Any default a catalog prints must be one the server accepts: never above the ceiling.
    for (const [name, ceiling] of [
      ["AIFINPAY_MAX_USD", 5],
      ["AIFINPAY_DAILY_USD", 20],
    ] as const) {
      const value = smitheryProperty(name).match(/^\s*default:\s*"?([0-9.]+)"?\s*$/m)?.[1];
      if (value !== undefined) expect(Number(value)).toBeLessThanOrEqual(ceiling);
    }
  });

  it("do not promise settlement this server cannot perform", () => {
    // payable_fetch settles AIFP-1 v1.4 on EVM. There is no Solana payment
    // path in this server, and it never settled on "8 EVM chains".
    for (const [where, text] of [
      ["server.json description", serverJson.description],
      ["smithery.yaml description", smitheryDescription],
    ] as const) {
      expect(text, where).not.toMatch(/solana/i);
      expect(text, where).not.toMatch(/\b\d+\s+EVM chains\b/i);
      expect(text, where).not.toMatch(/stripe/i);
    }
  });
});
