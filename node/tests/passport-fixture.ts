// The backend's Agent Passport contract fixture and the test keys derived from its public labels.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AgentPassportHolderKeypair } from "../src/agent/passport.js";

const DIR = new URL("../../contract-fixtures/passport/", import.meta.url);
export const read = (name: string) => readFileSync(new URL(name, DIR), "utf8");
export const V = JSON.parse(read("vectors.json"));
export const NOW: number = V.now;
export const ISS = "https://api.aifinpay.io";
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const seed = (label: string) => createHash("sha256").update(label).digest();

// The fixture's test keys come from public labels, as in the backend generator.
export function labelled(label: string): AgentPassportHolderKeypair {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed(label)]), format: "der", type: "pkcs8" });
  return {
    private_key_b64: key.export({ format: "der", type: "pkcs8" }).toString("base64"),
    public_key_b64: createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64"),
  };
}

export const HOLDER = labelled(V.holder.label);
export const NEXT_HOLDER = labelled(V.next_holder.label);
export const ISSUER = labelled(V.issuer.label);
export const KID: string = V.issuer.public_jwk.kid;

export const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
export const fixtureClaims = () =>
  JSON.parse(Buffer.from(V.passport_token.token.split(".")[1], "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;

/** A token signed like the backend's, with any header or claim replaced. */
export function mint(
  header: Record<string, unknown> = {},
  claims: Record<string, unknown> = {},
  privateKeyB64 = ISSUER.private_key_b64
): string {
  const h = Object.fromEntries(
    Object.entries({ alg: "EdDSA", typ: "aifp-passport+jwt", kid: KID, ...header }).filter(([, v]) => v !== undefined)
  );
  const c = Object.fromEntries(Object.entries({ ...fixtureClaims(), ...claims }).filter(([, v]) => v !== undefined));
  const input = `${b64url(h)}.${b64url(c)}`;
  const key = createPrivateKey({ key: Buffer.from(privateKeyB64, "base64"), format: "der", type: "pkcs8" });
  return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
}
