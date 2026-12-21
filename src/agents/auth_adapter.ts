/**
 * Backend-managed credential cipher/digest utilities and plugin-style auth
 * adapters for provider-neutral agent integrations (Issue #3).
 *
 * Designed so Cloudflare Access, opaque backend-managed app tokens, dev
 * tokens, and future Issue #8 email/password session issuers share one contract
 * without duplicating human login or Access verification logic.
 */

import type { AgentAuthMethod, AgentPermissions, RevocationReason } from "../../shared/agents";
import { mintDevToken, verifyDevToken } from "../auth/dev_token";
import { decryptCredential, encryptCredential } from "../lib/credential_cipher";
import { badRequest } from "../lib/errors";
import type { Principal } from "../router";

const PURPOSE_ACCESS = "agent_credential";
const PURPOSE_REFRESH = "agent_refresh";

const DEFAULT_APP_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Account state provided by the active identity/account system (e.g., Issue #8). */
export interface AccountLifecycleState {
  active: boolean;
  suspended?: boolean;
  deleted?: boolean;
  humanEmail?: string | null;
  humanCeiling?: AgentPermissions;
}

/**
 * Seam for querying whether a publisher account is still active and what its
 * maximum human permission ceiling is. Default assumes active until Issue #8
 * wires a persistent user-account store.
 */
export type AccountStatusProvider = (humanId: string) => Promise<AccountLifecycleState | null>;

/** Default account provider used before Issue #8 adds persistent user rows. */
export const DEFAULT_ACCOUNT_STATUS_PROVIDER: AccountStatusProvider = async () => ({
  active: true,
});

/** Issued backend-managed credential bundle (ciphertext/hash stored at rest). */
export interface IssuedAgentCredentials {
  /** Secret handed to the MCP/CLI client config when connecting (not stored in plaintext). */
  presentedSecret: string | null;
  /** AES-GCM encrypted access token or secret for server-side renewal/inspection. */
  credentialCiphertext: string | null;
  /** SHA-256 hex digest of `presentedSecret` for fast lookup + constant-shape check. */
  credentialHash: string | null;
  /** AES-GCM encrypted refresh credential if this adapter supports renewal. */
  refreshCiphertext: string | null;
  /** Epoch milliseconds when `presentedSecret` expires, or null if non-expiring. */
  credentialExpiresAt: number | null;
}

/** Input passed to an adapter when creating or rotating a connection's credential. */
export interface AgentAuthIssueContext {
  connectionId: string;
  humanId: string;
  humanEmail: string | null;
  agentId: string;
  now: number;
  ttlMs?: number;
  /** Optional externally issued tokens (e.g., from guided Cloudflare Access OAuth). */
  externalAccessToken?: string;
  externalRefreshToken?: string;
  externalExpiresAt?: number | null;
}

/** Input passed to verify an incoming agent secret against a stored connection. */
export interface AgentAuthVerifyContext {
  presentedSecret: string;
  storedCredentialHash: string | null;
  storedCredentialCiphertext: string | null;
  now: number;
}

/** Verification outcome returned by an auth adapter. */
export type VerifiedAgentSecretResult =
  | { valid: true; principal?: Principal }
  | { valid: false; reason: "invalid_secret" | "reauth_required" };

/** Input passed when the lifecycle manager attempts automatic renewal. */
export interface AgentAuthRenewContext {
  connectionId: string;
  humanId: string;
  humanEmail: string | null;
  agentId: string;
  storedCredentialHash: string | null;
  storedCredentialCiphertext: string | null;
  storedRefreshCiphertext: string | null;
  now: number;
  ttlMs?: number;
}

/** Input passed on connection revocation so upstream tokens can be cleaned up. */
export interface AgentAuthRevokeContext {
  connectionId: string;
  humanId: string;
  agentId: string;
  reason: RevocationReason;
  storedRefreshCiphertext: string | null;
}

/** Plugin interface implemented by every supported agent authentication strategy. */
export interface AgentAuthAdapter {
  readonly method: AgentAuthMethod;
  readonly supportsAutoRenewal: boolean;
  readonly defaultRenewalWindowMs: number;
  issue(context: AgentAuthIssueContext): Promise<IssuedAgentCredentials>;
  verifyPresentedSecret(context: AgentAuthVerifyContext): Promise<VerifiedAgentSecretResult>;
  renew?(context: AgentAuthRenewContext): Promise<IssuedAgentCredentials | null>;
  revoke?(context: AgentAuthRevokeContext): Promise<void>;
}

/** SHA-256 hex digest helper for indexing and comparing opaque secrets without plaintext storage. */
export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function generateOpaqueToken(prefix: string): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${prefix}${encoded}`;
}

function wrapCredentialError(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("EMAIL_CREDENTIAL_KEY")) {
    throw badRequest(
      "Agent credentials require EMAIL_CREDENTIAL_KEY (a base64-encoded 32-byte key) to be configured.",
    );
  }
  throw err;
}

/** Encrypts, decrypts, and digests backend-managed agent credentials using Worker secrets. */
export class AgentCredentialManager {
  constructor(private readonly credentialSecret: string | undefined) {}

  get secret(): string | undefined {
    return this.credentialSecret;
  }

  async wrapIssuedTokens(options: {
    presentedSecret: string | null;
    refreshSecret?: string | null;
    expiresAt: number | null;
  }): Promise<IssuedAgentCredentials> {
    try {
      const credentialCiphertext = options.presentedSecret
        ? await encryptCredential(this.credentialSecret, PURPOSE_ACCESS, options.presentedSecret)
        : null;
      const credentialHash = options.presentedSecret
        ? await sha256Hex(options.presentedSecret)
        : null;
      const refreshCiphertext = options.refreshSecret
        ? await encryptCredential(this.credentialSecret, PURPOSE_REFRESH, options.refreshSecret)
        : null;

      return {
        presentedSecret: options.presentedSecret,
        credentialCiphertext,
        credentialHash,
        refreshCiphertext,
        credentialExpiresAt: options.expiresAt,
      };
    } catch (err) {
      wrapCredentialError(err);
    }
  }

  async unwrapAccessToken(ciphertext: string): Promise<string> {
    return decryptCredential(this.credentialSecret, PURPOSE_ACCESS, ciphertext);
  }

  async unwrapRefreshToken(ciphertext: string): Promise<string> {
    return decryptCredential(this.credentialSecret, PURPOSE_REFRESH, ciphertext);
  }
}

/**
 * Backend-managed opaque application token adapter (`app_token`).
 * Works consistently across Access-backed logins and future Issue #8 email/password logins,
 * supports automatic server-managed renewal via an encrypted refresh token, and survives
 * dashboard web logouts independently.
 */
export class AppTokenAuthAdapter implements AgentAuthAdapter {
  readonly method: AgentAuthMethod = "app_token";
  readonly supportsAutoRenewal = true;
  readonly defaultRenewalWindowMs = DEFAULT_RENEWAL_WINDOW_MS;

  constructor(
    private readonly credentials: AgentCredentialManager,
    private readonly defaultTtlMs = DEFAULT_APP_TOKEN_TTL_MS,
  ) {}

  async issue(context: AgentAuthIssueContext): Promise<IssuedAgentCredentials> {
    const accessToken = generateOpaqueToken("lta_");
    const refreshToken = generateOpaqueToken("ltr_");
    const ttlMs = context.ttlMs ?? this.defaultTtlMs;
    return this.credentials.wrapIssuedTokens({
      presentedSecret: accessToken,
      refreshSecret: refreshToken,
      expiresAt: context.now + ttlMs,
    });
  }

  async verifyPresentedSecret(context: AgentAuthVerifyContext): Promise<VerifiedAgentSecretResult> {
    if (!context.storedCredentialHash) {
      return { valid: false, reason: "invalid_secret" };
    }
    const presentedHash = await sha256Hex(context.presentedSecret);
    if (!constantTimeEqual(presentedHash, context.storedCredentialHash)) {
      return { valid: false, reason: "invalid_secret" };
    }
    return { valid: true };
  }

  async renew(context: AgentAuthRenewContext): Promise<IssuedAgentCredentials | null> {
    if (!context.storedRefreshCiphertext) {
      return null;
    }
    try {
      await this.credentials.unwrapRefreshToken(context.storedRefreshCiphertext);
    } catch {
      return null;
    }
    const nextRefreshToken = generateOpaqueToken("ltr_");
    const refreshCiphertext = await encryptCredential(
      this.credentials.secret,
      PURPOSE_REFRESH,
      nextRefreshToken,
    );
    const ttlMs = context.ttlMs ?? this.defaultTtlMs;
    return {
      presentedSecret: null,
      credentialCiphertext: context.storedCredentialCiphertext,
      credentialHash: context.storedCredentialHash,
      refreshCiphertext,
      credentialExpiresAt: context.now + ttlMs,
    };
  }
}

/** Optional external OAuth hooks injected when Cloudflare Access OAuth flows exist. */
export interface CloudflareAccessHooks {
  verifyToken?: (token: string) => Promise<Principal | null>;
  refreshToken?: (refreshToken: string) => Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresAt: number | null;
  } | null>;
  revokeToken?: (refreshToken: string) => Promise<void>;
}

/**
 * Adapter for `cloudflare_access_oauth` connections.
 * Stores backend-managed OAuth tokens encrypted at rest when issued via a guided flow,
 * and marks expired tokens without refresh hooks as `reauth_required`.
 */
export class CloudflareAccessAuthAdapter implements AgentAuthAdapter {
  readonly method: AgentAuthMethod = "cloudflare_access_oauth";
  readonly defaultRenewalWindowMs = DEFAULT_RENEWAL_WINDOW_MS;

  get supportsAutoRenewal(): boolean {
    return Boolean(this.hooks.refreshToken);
  }

  constructor(
    private readonly credentials: AgentCredentialManager,
    private readonly hooks: CloudflareAccessHooks = {},
  ) {}

  async issue(context: AgentAuthIssueContext): Promise<IssuedAgentCredentials> {
    const accessToken = context.externalAccessToken ?? null;
    const refreshToken = context.externalRefreshToken ?? null;
    return this.credentials.wrapIssuedTokens({
      presentedSecret: accessToken,
      refreshSecret: refreshToken,
      expiresAt: context.externalExpiresAt ?? null,
    });
  }

  async verifyPresentedSecret(context: AgentAuthVerifyContext): Promise<VerifiedAgentSecretResult> {
    if (this.hooks.verifyToken) {
      const principal = await this.hooks.verifyToken(context.presentedSecret);
      if (!principal) {
        return { valid: false, reason: "reauth_required" };
      }
      if (context.storedCredentialHash) {
        const presentedHash = await sha256Hex(context.presentedSecret);
        if (!constantTimeEqual(presentedHash, context.storedCredentialHash)) {
          return { valid: false, reason: "invalid_secret" };
        }
      }
      return { valid: true, principal };
    }

    if (!context.storedCredentialHash) {
      return { valid: false, reason: "reauth_required" };
    }
    const presentedHash = await sha256Hex(context.presentedSecret);
    return constantTimeEqual(presentedHash, context.storedCredentialHash)
      ? { valid: true }
      : { valid: false, reason: "invalid_secret" };
  }

  async renew(context: AgentAuthRenewContext): Promise<IssuedAgentCredentials | null> {
    if (!this.hooks.refreshToken || !context.storedRefreshCiphertext) {
      return null;
    }
    try {
      const refreshSecret = await this.credentials.unwrapRefreshToken(
        context.storedRefreshCiphertext,
      );
      const renewed = await this.hooks.refreshToken(refreshSecret);
      if (!renewed) {
        return null;
      }
      return this.credentials.wrapIssuedTokens({
        presentedSecret: renewed.accessToken,
        refreshSecret: renewed.refreshToken ?? refreshSecret,
        expiresAt: renewed.expiresAt,
      });
    } catch {
      return null;
    }
  }

  async revoke(context: AgentAuthRevokeContext): Promise<void> {
    if (!this.hooks.revokeToken || !context.storedRefreshCiphertext) {
      return;
    }
    try {
      const refreshSecret = await this.credentials.unwrapRefreshToken(
        context.storedRefreshCiphertext,
      );
      await this.hooks.revokeToken(refreshSecret);
    } catch {
      // Upstream revocation is best-effort; local DB revocation remains authoritative.
    }
  }
}

/**
 * Local-development JWT adapter (`dev_token`) built directly atop `src/auth/dev_token.ts`.
 * Preserves existing local dev & Vitest authentication semantics while binding tokens to a connection row.
 */
export class DevTokenAuthAdapter implements AgentAuthAdapter {
  readonly method: AgentAuthMethod = "dev_token";
  // Stateless HTTP callers cannot receive a silent server-rotated JWT without losing
  // subsequent auth; expired dev tokens must be rotated or re-issued explicitly.
  readonly supportsAutoRenewal = false;
  readonly defaultRenewalWindowMs = 60 * 60 * 1000;

  constructor(
    private readonly credentials: AgentCredentialManager,
    private readonly devAuthSecret: string | undefined,
  ) {}

  async issue(context: AgentAuthIssueContext): Promise<IssuedAgentCredentials> {
    if (!this.devAuthSecret) {
      throw badRequest("dev_token auth adapter requires DEV_AUTH_SECRET");
    }
    const ttlMs = context.ttlMs ?? 12 * 60 * 60 * 1000;
    const ttlSeconds = Math.max(1, Math.floor(ttlMs / 1000));
    const token = await mintDevToken(
      this.devAuthSecret,
      {
        ...(context.humanEmail ? { email: context.humanEmail } : {}),
        agentConnectionId: context.connectionId,
        agentId: context.agentId,
      },
      `${ttlSeconds}s`,
    );
    const refreshSecret = generateOpaqueToken("ltdr_");
    return this.credentials.wrapIssuedTokens({
      presentedSecret: token,
      refreshSecret,
      expiresAt: context.now + ttlMs,
    });
  }

  async verifyPresentedSecret(context: AgentAuthVerifyContext): Promise<VerifiedAgentSecretResult> {
    if (!this.devAuthSecret || !context.storedCredentialHash) {
      return { valid: false, reason: "invalid_secret" };
    }
    const presentedHash = await sha256Hex(context.presentedSecret);
    if (!constantTimeEqual(presentedHash, context.storedCredentialHash)) {
      return { valid: false, reason: "invalid_secret" };
    }
    const principal = await verifyDevToken(context.presentedSecret, this.devAuthSecret, {
      allowAgentBound: true,
    });
    if (!principal) {
      return { valid: false, reason: "reauth_required" };
    }
    return { valid: true, principal };
  }

  async renew(context: AgentAuthRenewContext): Promise<IssuedAgentCredentials | null> {
    if (!this.devAuthSecret || !context.storedRefreshCiphertext) {
      return null;
    }
    try {
      await this.credentials.unwrapRefreshToken(context.storedRefreshCiphertext);
    } catch {
      return null;
    }
    return this.issue({
      connectionId: context.connectionId,
      humanId: context.humanId,
      humanEmail: context.humanEmail,
      agentId: context.agentId,
      now: context.now,
      ttlMs: context.ttlMs,
    });
  }
}

/** Plugin registry mapping `AgentAuthMethod` identifiers to active adapter implementations. */
export class AuthAdapterRegistry {
  private readonly adapters = new Map<AgentAuthMethod, AgentAuthAdapter>();

  constructor(initialAdapters: readonly AgentAuthAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  register(adapter: AgentAuthAdapter): this {
    this.adapters.set(adapter.method, adapter);
    return this;
  }

  get(method: AgentAuthMethod): AgentAuthAdapter {
    const adapter = this.adapters.get(method);
    if (!adapter) {
      throw badRequest(`Unsupported agent auth method: ${method}`);
    }
    return adapter;
  }

  has(method: AgentAuthMethod): boolean {
    return this.adapters.has(method);
  }
}

/** Construct the standard agent auth adapter registry from Worker environment secrets. */
export function createDefaultAuthRegistry(options: {
  credentialSecret: string | undefined;
  devAuthSecret?: string | undefined;
  cloudflareHooks?: CloudflareAccessHooks;
}): AuthAdapterRegistry {
  const credentials = new AgentCredentialManager(options.credentialSecret);
  const registry = new AuthAdapterRegistry([
    new AppTokenAuthAdapter(credentials),
    new CloudflareAccessAuthAdapter(credentials, options.cloudflareHooks),
  ]);
  if (options.devAuthSecret) {
    registry.register(new DevTokenAuthAdapter(credentials, options.devAuthSecret));
  }
  return registry;
}
