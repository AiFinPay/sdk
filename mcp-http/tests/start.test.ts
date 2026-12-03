// The other suites import `app`; this one runs the program the way the service units do.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

let child: ChildProcess | undefined;
let home: string | undefined;

afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

async function answersOn(entry: string): Promise<number> {
  const port = await freePort();
  home = mkdtempSync(join(tmpdir(), "mcp-http-start-"));
  child = spawn(process.execPath, [entry], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AIFINPAY_HOME: join(home, ".aifinpay"),
      AIFINPAY_TELEMETRY: "off",
      AIFINPAY_MCP_PROFILE: "directory",
      PORT: String(port),
    },
    stdio: "ignore",
  });
  let exited: number | null | undefined;
  child.once("exit", (code) => {
    exited = code;
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (exited !== undefined) throw new Error(`server exited with code ${exited} before listening`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource`);
      return res.status;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("server did not listen within 10 s");
}

describe("node server.js", () => {
  it("listens on PORT", async () => {
    expect(await answersOn(join(PACKAGE_DIR, "server.js"))).toBe(200);
  }, 20_000);

  it("listens when started through a symlinked directory", async () => {
    const link = join(mkdtempSync(join(tmpdir(), "mcp-http-link-")), "live");
    symlinkSync(PACKAGE_DIR, link);
    try {
      expect(await answersOn(join(link, "server.js"))).toBe(200);
    } finally {
      rmSync(dirname(link), { recursive: true, force: true });
    }
  }, 20_000);
});
