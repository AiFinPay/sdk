import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-version-bump.mjs", import.meta.url));

test("every package on the list lives in this repository", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const dirs = [...readFileSync(script, "utf8").matchAll(/^ {4}dir: "([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(dirs.length > 0);
  for (const dir of dirs)
    assert.ok(["package.json", "pyproject.toml"].some((f) => existsSync(join(root, dir, f))), dir);
});

for (const dir of ["gate", "python-gate", "mcp"]) {
  test(`${dir}: reject unchanged and regressive versions, accept next patch`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "version-gate-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=QA", "-c", "user.email=test@example.invalid", ...args], { cwd });
    git("init", "-q");
    const python = dir === "python-gate";
    const source = join(cwd, dir, python ? "aifinpay_gate" : "src");
    mkdirSync(source, { recursive: true });
    const setVersion = (version) => {
      if (python) writeFileSync(join(cwd, dir, "pyproject.toml"), `version = "${version}"\n`);
      else writeFileSync(join(cwd, dir, "package.json"), JSON.stringify({ version }));
      git("add", ".");
      git("commit", "-qm", "fixture");
    };
    setVersion("0.17.2");
    const base = git("rev-parse", "HEAD").toString().trim();
    writeFileSync(join(source, python ? "module.py" : "module.ts"), "x = 1");
    for (const [version, expected] of [
      ["0.17.2", 1],
      [python ? "0.17.2rc2" : "0.17.2-rc.2", 1],
      ["0.16.99", 1],
      ["0.17.3", 0],
    ]) {
      setVersion(version);
      const run = spawnSync(process.execPath, [script, base], { cwd, encoding: "utf8" });
      assert.equal(run.status, expected, run.stderr);
      assert.match(run.stdout + run.stderr, new RegExp(python ? "aifinpay-gate" : dir));
    }
  });
}
