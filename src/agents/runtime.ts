/**
 * Centralized runtime identity, Issue #8 account-status seam, credential key validation,
 * and lifecycle factory shared across auth middleware, HTTP routes, router gates, and MCP.
 */

import { type AgentPermissions, FULL_HUMAN_PERMISSIONS } from "../../shared/agents";
import type { AppEnv, Config } from "../env";
import { badRequest } from "../lib/errors";
import type { Principal } from "../router";
import {
  type AccountStatusProvider,
  createDefaultAuthRegistry,
  DEFAULT_ACCOUNT_STATUS_PROVIDER,
} from "./auth_adapter";
import { AgentLifecycleService, type AuthenticatedAgentIdentity } from "./lifecycle";

// Runtime hook allowing Issue #8 (email/password account store) to register one
// central AccountStatusProvider without updating middleware, MCP, and route call sites.
let registeredAccountStatusProvider: AccountStatusProvider | null = null;

/** Register or reset the application's active `AccountStatusProvider` (Issue #8 integration seam). */
export function setAccountStatusProvider(provider: AccountStatusProvider | null): void {
  registeredAccountStatusProvider = provider;
}

/** Resolve the active `AccountStatusProvider` cleanly with deterministic default fallback. */
export function getAccountStatusProvider(): AccountStatusProvider {
  return registeredAccountStatusProvider ?? DEFAULT_ACCOUNT_STATUS_PROVIDER;
}

/** Normalize human account identifiers consistently (case-folds emails to avoid split state). */
export function normalizeHumanId(id: string): string {
  const trimmed = id.trim();
  return trimmed.includes("@") ? trimmed.toLowerCase() : trimmed;
}

/** Canonical human identifier associated with an authenticated request or principal. */
export function humanIdOf(
  principal: Principal,
  agentConnection?: AuthenticatedAgentIdentity,
): string {
  if (agentConnection) {
    return normalizeHumanId(agentConnection.humanId);
  }
  if (principal.kind === "human") {
    return principal.email ? normalizeHumanId(principal.email) : "human";
  }
  return principal.tokenId ?? "service";
}

/** Ensure `EMAIL_CREDENTIAL_KEY` is configured cleanly before issuing or renewing encrypted secrets. */
export function assertAgentCredentialKeyConfigured(env: AppEnv): void {
  const raw = env.EMAIL_CREDENTIAL_KEY;
  if (!raw) {
    throw badRequest(
      "Agent credentials require EMAIL_CREDENTIAL_KEY (base64-encoded 32-byte key) to be configured on this instance.",
    );
  }
}

/** Resolve the human permission ceiling from the centralized `AccountStatusProvider`. */
export async function resolveHumanCeiling(humanId: string): Promise<AgentPermissions> {
  const state = await getAccountStatusProvider()(normalizeHumanId(humanId));
  return state?.humanCeiling ?? { ...FULL_HUMAN_PERMISSIONS };
}

/** Build a consistently wired `AgentLifecycleService` using the central Issue #8 hooks. */
export function createAgentLifecycleService(
  env: AppEnv,
  config: Config,
  options?: { accountStatusProvider?: AccountStatusProvider },
): AgentLifecycleService {
  const registry = createDefaultAuthRegistry({
    credentialSecret: env.EMAIL_CREDENTIAL_KEY,
    devAuthSecret: config.devAuthSecret,
  });
  return new AgentLifecycleService(env.DB, registry, {
    accountStatusProvider: options?.accountStatusProvider ?? getAccountStatusProvider(),
  });
}
