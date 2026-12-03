// AIFINP-223 — environment & protocol-version resolver. Static-shape tests,
// no network calls. Every address the resolver returns was read from chain by
// the v1.4 deploy scripts / verify-registry.mjs in evm-contract; here we only
// assert the SELECTION logic (which version, which environment, which errors).
import { describe, expect, it } from "vitest";
import {
  resolveDeployment,
  isV14Available,
  UnsupportedDevNetworkError,
  VersionUnavailableError,
  DeploymentDisabledError,
  NoDeploymentError,
  DeploymentResolverError,
} from "../src/index.js";
import { V14_DEPLOYMENTS } from "../src/generated/v14Deployments.generated.js";

// Removes a network's v1.4 record to exercise the no-deployment paths.
function withoutV14<T>(network: string, run: () => T): T {
  const saved = V14_DEPLOYMENTS[network];
  delete V14_DEPLOYMENTS[network];
  try {
    return run();
  } finally {
    V14_DEPLOYMENTS[network] = saved;
  }
}

describe("resolveDeployment — environment switch", () => {
  it("dev supports amoy", () => {
    const r = resolveDeployment({ environment: "dev", network: "amoy" });
    expect(r.environment).toBe("dev");
    expect(r.chainId).toBe(80002);
  });

  it("dev rejects a non-amoy network with a typed error", () => {
    expect(() => resolveDeployment({ environment: "dev", network: "polygon" })).toThrow(UnsupportedDevNetworkError);
    expect(() => resolveDeployment({ environment: "dev", network: "base" })).toThrow(UnsupportedDevNetworkError);
  });

  it("rejects an unknown environment", () => {
    expect(() =>
      // @ts-expect-error deliberately invalid
      resolveDeployment({ environment: "staging", network: "polygon" })
    ).toThrow(DeploymentResolverError);
  });

  it("does not leak the dev-only amoy deployment into prod", () => {
    // amoy is a dev deployment; asking for it under prod must not resolve it.
    expect(() =>
      resolveDeployment({
        environment: "prod",
        network: "amoy",
        version: "v1.4",
      })
    ).toThrow(VersionUnavailableError);
  });
});

describe("resolveDeployment — explicit version selection", () => {
  it("explicit v1.4 returns v1.4 on all prod networks (all enabled)", () => {
    const prodNetworks = [
      "optimism",
      "bnb",
      "unichain",
      "polygon",
      "robinhood",
      "base",
      "arbitrum",
      "avalanche",
      "xrplevm",
      "botchain",
    ];
    for (const network of prodNetworks) {
      const r = resolveDeployment({ environment: "prod", network, version: "v1.4" });
      expect(r.version).toBe("v1.4");
      if (r.version === "v1.4") {
        expect(r.deployment.splitterVersion).toBe("1.4");
        expect(r.deployment.settlementEnabled).toBe(true);
        expect(r.deployment.status).toBe("enabled");
      }
    }
  });

  it("rejects an explicit v1.2 request — pre-v1.4 splitters are not supported", () => {
    expect(() =>
      resolveDeployment({ environment: "prod", network: "polygon", version: "v1.2" as unknown as "v1.4" })
    ).toThrow(DeploymentResolverError);
  });

  it("explicit v1.4 returns v1.4 on dev network (amoy)", () => {
    const r = resolveDeployment({ environment: "dev", network: "amoy", version: "v1.4" });
    expect(r.version).toBe("v1.4");
    if (r.version === "v1.4") {
      expect(r.deployment.splitterVersion).toBe("1.4");
    }
  });

  it("explicit v1.4 returns BOT Chain's v1.4 deployment", () => {
    const r = resolveDeployment({ environment: "prod", network: "botchain", version: "v1.4" });
    expect(r.version).toBe("v1.4");
  });

  it("explicit v1.4 does NOT silently downgrade — it throws when unavailable", () => {
    // A network with no v1.4 deployment.
    withoutV14("botchain", () =>
      expect(() =>
        resolveDeployment({
          environment: "prod",
          network: "botchain",
          version: "v1.4",
        })
      ).toThrow(VersionUnavailableError)
    );
  });
});

describe("resolveDeployment — automatic version selection", () => {
  it("auto uses v1.4 on all prod networks (all enabled)", () => {
    const prodNetworks = [
      "optimism",
      "bnb",
      "unichain",
      "polygon",
      "robinhood",
      "base",
      "arbitrum",
      "avalanche",
      "xrplevm",
      "botchain",
    ];
    for (const network of prodNetworks) {
      const r = resolveDeployment({ environment: "prod", network });
      expect(r.version).toBe("v1.4");
      if (r.version === "v1.4") {
        expect(r.deployment.settlementEnabled).toBe(true);
      }
    }
  });

  it("auto has no fallback when v1.4 is unavailable", () => {
    withoutV14("botchain", () =>
      expect(() => resolveDeployment({ environment: "prod", network: "botchain" })).toThrow(NoDeploymentError)
    );
  });

  it("auto uses v1.4 on the dev network (amoy)", () => {
    const r = resolveDeployment({ environment: "dev", network: "amoy" });
    expect(r.version).toBe("v1.4");
  });

  it("auto is the default when no version is given", () => {
    const withAuto = resolveDeployment({
      environment: "prod",
      network: "botchain",
      version: "auto",
    });
    const noVersion = resolveDeployment({ environment: "prod", network: "botchain" });
    expect(noVersion.version).toBe("v1.4");
    expect(noVersion.version).toBe(withAuto.version);
  });

  it("auto throws when no v1.4 deployment exists for the network", () => {
    expect(() => resolveDeployment({ environment: "prod", network: "does-not-exist" })).toThrow(NoDeploymentError);
  });
});

describe("isV14Available", () => {
  it("means settlement-enabled, not merely present in the registry", () => {
    for (const network of [
      "arbitrum",
      "avalanche",
      "base",
      "bnb",
      "unichain",
      "xrplevm",
      "robinhood",
      "polygon",
      "optimism",
      "botchain",
    ]) {
      expect(isV14Available("prod", network)).toBe(true); // all prod networks are enabled
    }
    expect(isV14Available("dev", "amoy")).toBe(true); // dev is enabled
    expect(withoutV14("botchain", () => isV14Available("prod", "botchain"))).toBe(false); // no v1.4 deployment
    expect(isV14Available("prod", "amoy")).toBe(false); // amoy is dev-only
    expect(isV14Available("dev", "polygon")).toBe(false);
  });
});

describe("resolveDeployment — input handling", () => {
  it("is case-insensitive on the network name", () => {
    const r = resolveDeployment({
      environment: "prod",
      network: "PoLyGoN",
      version: "v1.4",
    });
    expect(r.chainId).toBe(137);
    expect(r.network).toBe("polygon");
  });

  it("returns the v1.4 deployment record", () => {
    const r = resolveDeployment({ environment: "prod", network: "base", version: "v1.4" });
    expect(r.version).toBe("v1.4");
    expect(r.deployment.splitterVersion).toBe("1.4");
    expect(r.deployment).toBe(V14_DEPLOYMENTS.base);
  });
});
