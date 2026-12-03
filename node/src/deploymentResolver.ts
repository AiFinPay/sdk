/**
 * AIFINP-223 — SDK Environment & Protocol Version resolver (EVM).
 *
 * A single place that answers "which deployment does the SDK use?" so no other
 * module has to reason about environment, protocol version or fallback. Given
 * an environment, a network and a requested version, it returns the concrete
 * deployment to settle against, or throws a typed error explaining why it
 * cannot.
 *
 * Two axes:
 *   environment — "dev" | "prod". Development supports Amoy only and uses the
 *     v1.4 artifacts sourced from evm-contract's dev branch. Production uses the
 *     configured production networks.
 *   version     — "v1.4" | "auto". Both resolve the v1.4 deployment for the
 *     exact environment+network. Pre-v1.4 splitters are not supported and
 *     there is no fallback.
 *
 * Addresses live in v14Deployments.generated.ts, never inline here — this
 * module is selection logic only, so a payout address can never be changed by
 * editing control flow.
 */
import { V14_DEPLOYMENTS, V14_DEV_NETWORKS, type V14Deployment } from "./generated/v14Deployments.generated.js";
import { DeploymentResolverError } from "./deploymentErrors.js";
export { DeploymentResolverError } from "./deploymentErrors.js";

export type SdkEnvironment = "dev" | "prod";

/** The only supported protocol version. */
export type ProtocolVersion = "v1.4";

/** What a caller may ask for. "auto" (the default) is the same as "v1.4". */
export type RequestedVersion = ProtocolVersion | "auto";

export interface ResolveDeploymentOptions {
  environment: SdkEnvironment;
  /** Network name, e.g. "polygon" or "amoy". Case-insensitive. */
  network: string;
  /** Defaults to "auto". */
  version?: RequestedVersion;
}

/** The resolved v1.4 deployment. */
export interface ResolvedDeployment {
  version: "v1.4";
  environment: SdkEnvironment;
  network: string;
  chainId: number;
  deployment: V14Deployment;
}

// ── Errors ──────────────────────────────────────────────────────────────────

/** The development environment was asked for a network other than the ones it
 *  supports (Amoy only). */
export class UnsupportedDevNetworkError extends DeploymentResolverError {
  readonly network: string;
  constructor(network: string) {
    super(
      `Development environment supports ${V14_DEV_NETWORKS.join(", ")} only; ` +
        `"${network}" is not a supported development network. Use environment ` +
        `"prod" for production networks.`
    );
    this.name = "UnsupportedDevNetworkError";
    this.network = network;
  }
}

/** An explicit version was requested but no deployment of it exists for this
 *  environment+network. Thrown rather than downgrading, so an explicit choice
 *  is never silently changed. */
export class VersionUnavailableError extends DeploymentResolverError {
  readonly requested: ProtocolVersion;
  constructor(requested: ProtocolVersion, environment: SdkEnvironment, network: string) {
    super(
      `${requested} is not deployed for ${environment}/${network}. It was ` +
        `requested explicitly, so the SDK will not substitute another version.`
    );
    this.name = "VersionUnavailableError";
    this.requested = requested;
  }
}

/** A deployment record exists, but is quarantined and must not receive money. */
export class DeploymentDisabledError extends DeploymentResolverError {
  readonly environment: SdkEnvironment;
  readonly network: string;
  readonly reason: string;

  constructor(environment: SdkEnvironment, network: string, reason: string) {
    super(`v1.4 settlement is disabled for ${environment}/${network}: ${reason}`);
    this.name = "DeploymentDisabledError";
    this.environment = environment;
    this.network = network;
    this.reason = reason;
  }
}

/** No v1.4 deployment exists here. */
export class NoDeploymentError extends DeploymentResolverError {
  constructor(environment: SdkEnvironment, network: string) {
    super(`No v1.4 deployment is known for ${environment}/${network}.`);
    this.name = "NoDeploymentError";
  }
}

// ── Lookups ──────────────────────────────────────────────────────────────────

function normalize(network: string): string {
  return network.trim().toLowerCase();
}

/** The v1.4 deployment for this environment+network, or undefined. A v1.4
 *  record is only valid for the environment it was deployed under: the Amoy
 *  deployment is dev-only and must never resolve under "prod". */
function findV14(environment: SdkEnvironment, network: string): V14Deployment | undefined {
  const entry = V14_DEPLOYMENTS[network];
  if (!entry) return undefined;
  return entry.environment === environment ? entry : undefined;
}

/** Is a v1.4 deployment available for this environment+network? */
export function isV14Available(environment: SdkEnvironment, network: string): boolean {
  return findV14(environment, normalize(network))?.settlementEnabled === true;
}

// ── The resolver ─────────────────────────────────────────────────────────────

/**
 * Resolve the deployment the SDK should use. The single source of truth for
 * environment + protocol-version selection.
 *
 * @throws UnsupportedDevNetworkError  dev asked for a non-Amoy network
 * @throws VersionUnavailableError     an explicit version is not deployed here
 * @throws DeploymentDisabledError     the v1.4 deployment is quarantined
 * @throws NoDeploymentError           no v1.4 deployment is known here
 */
export function resolveDeployment(options: ResolveDeploymentOptions): ResolvedDeployment {
  const { environment } = options;
  if (environment !== "dev" && environment !== "prod") {
    throw new DeploymentResolverError(`Unknown environment "${String(environment)}"; use "dev" or "prod".`);
  }

  const network = normalize(options.network);
  const requested: RequestedVersion = options.version ?? "auto";

  // Development is restricted to Amoy, whatever version is asked for. Reject
  // any other development network with a clear error rather than silently
  // resolving a production deployment.
  if (environment === "dev" && !V14_DEV_NETWORKS.includes(network as never)) {
    throw new UnsupportedDevNetworkError(options.network);
  }

  const v14 = findV14(environment, network);
  if (requested !== "v1.4" && requested !== "auto") {
    throw new DeploymentResolverError(`Unknown version "${String(requested)}"; use "v1.4" or "auto".`);
  }
  if (!v14) {
    if (requested === "v1.4") throw new VersionUnavailableError("v1.4", environment, options.network);
    throw new NoDeploymentError(environment, options.network);
  }
  if (!v14.settlementEnabled) {
    throw new DeploymentDisabledError(
      environment,
      network,
      v14.disabledReason ?? "deployment has not passed the settlement gate"
    );
  }
  return { version: "v1.4", environment, network, chainId: v14.chainId, deployment: v14 };
}
