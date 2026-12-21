/**
 * Backend-managed agent connection lifecycle service (Issue #3):
 * - Separates human identity, agent identity, and connection identity
 * - Enforces one active connection per `(humanId, agentId)`
 * - Manages backend credential creation, verification, auto-renewal, and rotation
 * - Applies immediate credential revocation on disconnect and account lifecycle events
 * - Keeps dashboard web logout independent from connected coding agents
 */

import {
  type AccountLifecycleEvent,
  type AgentAuthMethod,
  type AgentConnectionView,
  type AgentPermissions,
  type AgentRole,
  agentDisplayName,
  findKnownAgent,
  isValidAgentId,
} from "../../shared/agents";
import {
  type AgentConnectionRow,
  buildAgentConnectionView,
  findActiveAgentConnectionByPair,
  findAgentConnectionByCredentialHash,
  findAgentConnectionById,
  insertAgentConnection,
  listAgentConnections,
  markAgentConnectionStatus,
  readAgentOverride,
  readGlobalAgentPermissions,
  revokeAgentConnection,
  revokeAllHumanAgentConnections,
  touchAgentConnectionUsage,
  updateAgentConnectionCredentials,
} from "../db/agents";
import { badRequest, conflict, notFound } from "../lib/errors";
import { log } from "../lib/log";
import {
  type AccountStatusProvider,
  type AuthAdapterRegistry,
  DEFAULT_ACCOUNT_STATUS_PROVIDER,
  sha256Hex,
} from "./auth_adapter";
import { normalizeHumanId } from "./runtime";

/** Separated identity triple resolved when an authenticated agent makes a request. */
export interface AuthenticatedAgentIdentity {
  humanId: string;
  humanEmail: string | null;
  agentId: string;
  displayName: string;
  role: AgentRole;
  connectionId: string;
  authMethod: AgentAuthMethod;
}

/** Input to create (or rotate) a backend-managed agent connection. */
export interface ConnectAgentInput {
  humanId: string;
  humanEmail: string | null;
  agentId: string;
  authMethod: AgentAuthMethod;
  displayName?: string;
  /** If true and an active connection already exists for `(humanId, agentId)`, rotate credentials. */
  rotateIfExists?: boolean;
  ttlMs?: number;
  externalAccessToken?: string;
  externalRefreshToken?: string;
  externalExpiresAt?: number | null;
  now?: number;
}

/** Result of establishing an agent connection. */
export interface ConnectAgentResult {
  connection: AgentConnectionView;
  /** Initial client secret to inject during guided/manual setup; never returned again on list/read. */
  presentedSecret: string | null;
  rotated: boolean;
}

/** Outcome of authenticating an incoming agent request. */
export type AuthenticateAgentResult =
  | {
      ok: true;
      identity: AuthenticatedAgentIdentity;
      connection: AgentConnectionView;
      humanCeiling: AgentPermissions | undefined;
      renewed: boolean;
      /** Populated if auto-renewal rotated the bearer secret and clients may adopt it. */
      rotatedSecret: string | null;
    }
  | {
      ok: false;
      reason: "invalid_credential" | "revoked" | "expired" | "reauth_required" | "account_inactive";
    };

/** Service orchestrating provider-neutral agent connection lifecycles. */
export class AgentLifecycleService {
  private readonly accountStatus: AccountStatusProvider;

  constructor(
    private readonly db: D1Database,
    private readonly authRegistry: AuthAdapterRegistry,
    options?: {
      accountStatusProvider?: AccountStatusProvider;
    },
  ) {
    this.accountStatus = options?.accountStatusProvider ?? DEFAULT_ACCOUNT_STATUS_PROVIDER;
  }

  /** Establish a connection for `(humanId, agentId)` or rotate credentials if allowed. */
  async connect(input: ConnectAgentInput): Promise<ConnectAgentResult> {
    const humanId = normalizeHumanId(input.humanId);
    if (!isValidAgentId(input.agentId)) {
      throw badRequest(`Invalid or reserved agent identifier: ${input.agentId}`);
    }

    const now = input.now ?? Date.now();
    const known = findKnownAgent(input.agentId);
    const role: AgentRole = known?.role ?? "coding_agent";
    const displayName = input.displayName ?? agentDisplayName(input.agentId);
    const adapter = this.authRegistry.get(input.authMethod);

    const existing = await findActiveAgentConnectionByPair(this.db, humanId, input.agentId);

    if (existing) {
      if (!input.rotateIfExists) {
        throw conflict(
          `Agent "${input.agentId}" already has an active connection for this account`,
        );
      }

      const issued = await adapter.issue({
        connectionId: existing.id,
        humanId,
        humanEmail: input.humanEmail,
        agentId: input.agentId,
        now,
        ttlMs: input.ttlMs,
        externalAccessToken: input.externalAccessToken,
        externalRefreshToken: input.externalRefreshToken,
        externalExpiresAt: input.externalExpiresAt,
      });

      await updateAgentConnectionCredentials(this.db, {
        connectionId: existing.id,
        status: "active",
        credentialCiphertext: issued.credentialCiphertext,
        credentialHash: issued.credentialHash,
        refreshCiphertext: issued.refreshCiphertext,
        credentialExpiresAt: issued.credentialExpiresAt,
        now,
      });

      const refreshed = await findAgentConnectionById(this.db, existing.id);
      if (!refreshed) {
        throw notFound("Agent connection disappeared during credential rotation");
      }

      const view = await this.toView(refreshed);
      log.info("agent.connected", {
        human_id: humanId,
        agent_id: input.agentId,
        connection_id: existing.id,
        auth_method: input.authMethod,
        rotated: true,
      });

      return {
        connection: view,
        presentedSecret: issued.presentedSecret,
        rotated: true,
      };
    }

    const connectionId = crypto.randomUUID();
    const issued = await adapter.issue({
      connectionId,
      humanId,
      humanEmail: input.humanEmail,
      agentId: input.agentId,
      now,
      ttlMs: input.ttlMs,
      externalAccessToken: input.externalAccessToken,
      externalRefreshToken: input.externalRefreshToken,
      externalExpiresAt: input.externalExpiresAt,
    });

    const row = await insertAgentConnection(this.db, {
      id: connectionId,
      humanId,
      humanEmail: input.humanEmail,
      agentId: input.agentId,
      displayName,
      role,
      authMethod: input.authMethod,
      status: "active",
      credentialCiphertext: issued.credentialCiphertext,
      credentialHash: issued.credentialHash,
      refreshCiphertext: issued.refreshCiphertext,
      credentialExpiresAt: issued.credentialExpiresAt,
      now,
    });

    const view = await this.toView(row);
    log.info("agent.connected", {
      human_id: humanId,
      agent_id: input.agentId,
      connection_id: connectionId,
      auth_method: input.authMethod,
      rotated: false,
    });

    return {
      connection: view,
      presentedSecret: issued.presentedSecret,
      rotated: false,
    };
  }

  /**
   * Authenticate a presented agent credential, enforce account status, handle
   * automatic credential renewal where supported, and resolve live permissions.
   */
  async authenticateBySecret(
    presentedSecret: string,
    options?: { expectedAgentId?: string; now?: number },
  ): Promise<AuthenticateAgentResult> {
    const now = options?.now ?? Date.now();
    const hash = await sha256Hex(presentedSecret);
    const row = await findAgentConnectionByCredentialHash(this.db, hash);
    if (!row) {
      return { ok: false, reason: "invalid_credential" };
    }

    if (options?.expectedAgentId && row.agent_id !== options.expectedAgentId) {
      return { ok: false, reason: "invalid_credential" };
    }

    if (row.status === "revoked") {
      return { ok: false, reason: "revoked" };
    }

    // Check human account lifecycle status (suspension / deletion hooks from Issue #8).
    const account = await this.accountStatus(row.human_id);
    if (!account?.active || account.suspended || account.deleted) {
      const reason = account?.deleted ? "account_deleted" : "account_suspended";
      await this.handleAccountLifecycleEvent({
        humanId: row.human_id,
        event: reason,
        now,
      });
      return { ok: false, reason: "account_inactive" };
    }

    const adapter = this.authRegistry.get(row.auth_method);
    const verified = await adapter.verifyPresentedSecret({
      presentedSecret,
      storedCredentialHash: row.credential_hash,
      storedCredentialCiphertext: row.credential_ciphertext,
      now,
    });

    if (!verified.valid) {
      if (verified.reason === "reauth_required") {
        return this.tryAutoRenewOrFail(row, adapter, account.humanCeiling, now);
      }
      return { ok: false, reason: "invalid_credential" };
    }

    const isExpired = row.credential_expires_at !== null && now >= row.credential_expires_at;
    const withinRenewalWindow =
      !isExpired &&
      row.credential_expires_at !== null &&
      row.credential_expires_at - now <= adapter.defaultRenewalWindowMs;

    let activeRow = row;
    let renewed = false;
    let rotatedSecret: string | null = null;

    if (isExpired) {
      // Only OAuth adapters backed by an external IdP refresh grant can exchange an
      // expired access token; opaque app tokens and local dev tokens expire cleanly.
      if (
        row.auth_method === "cloudflare_access_oauth" &&
        adapter.supportsAutoRenewal &&
        adapter.renew
      ) {
        return this.tryAutoRenewOrFail(row, adapter, account.humanCeiling, now);
      }
      const nextStatus =
        row.auth_method === "cloudflare_access_oauth" ? "reauth_required" : "expired";
      await markAgentConnectionStatus(this.db, {
        connectionId: row.id,
        status: nextStatus,
        now,
      });
      return { ok: false, reason: nextStatus };
    }

    if (withinRenewalWindow && adapter.supportsAutoRenewal && adapter.renew) {
      const nextCreds = await adapter.renew({
        connectionId: row.id,
        humanId: row.human_id,
        humanEmail: row.human_email,
        agentId: row.agent_id,
        storedCredentialHash: row.credential_hash,
        storedCredentialCiphertext: row.credential_ciphertext,
        storedRefreshCiphertext: row.refresh_ciphertext,
        now,
      });
      if (nextCreds) {
        await updateAgentConnectionCredentials(this.db, {
          connectionId: row.id,
          status: "active",
          credentialCiphertext: nextCreds.credentialCiphertext,
          credentialHash: nextCreds.credentialHash,
          refreshCiphertext: nextCreds.refreshCiphertext,
          credentialExpiresAt: nextCreds.credentialExpiresAt,
          now,
        });
        const updated = await findAgentConnectionById(this.db, row.id);
        if (updated) {
          activeRow = updated;
        }
        renewed = true;
        rotatedSecret = nextCreds.presentedSecret;
        log.info("agent.renewed", {
          human_id: row.human_id,
          agent_id: row.agent_id,
          connection_id: row.id,
          auth_method: row.auth_method,
        });
      }
    }

    if (activeRow.status === "reauth_required") {
      return { ok: false, reason: "reauth_required" };
    }
    if (activeRow.status === "expired") {
      return { ok: false, reason: "expired" };
    }

    await touchAgentConnectionUsage(this.db, activeRow.id, now);
    const updatedRow: AgentConnectionRow = {
      ...activeRow,
      last_used_at: now,
      updated_at: now,
    };
    const connection = await this.toView(updatedRow, account.humanCeiling);

    return {
      ok: true,
      identity: {
        humanId: updatedRow.human_id,
        humanEmail: updatedRow.human_email,
        agentId: updatedRow.agent_id,
        displayName: updatedRow.display_name,
        role: updatedRow.role,
        connectionId: updatedRow.id,
        authMethod: updatedRow.auth_method,
      },
      connection,
      humanCeiling: account.humanCeiling,
      renewed,
      rotatedSecret,
    };
  }

  private async tryAutoRenewOrFail(
    row: AgentConnectionRow,
    adapter: ReturnType<AuthAdapterRegistry["get"]>,
    humanCeiling: AgentPermissions | undefined,
    now: number,
  ): Promise<AuthenticateAgentResult> {
    if (adapter.supportsAutoRenewal && adapter.renew) {
      const nextCreds = await adapter.renew({
        connectionId: row.id,
        humanId: row.human_id,
        humanEmail: row.human_email,
        agentId: row.agent_id,
        storedCredentialHash: row.credential_hash,
        storedCredentialCiphertext: row.credential_ciphertext,
        storedRefreshCiphertext: row.refresh_ciphertext,
        now,
      });
      if (nextCreds) {
        await updateAgentConnectionCredentials(this.db, {
          connectionId: row.id,
          status: "active",
          credentialCiphertext: nextCreds.credentialCiphertext,
          credentialHash: nextCreds.credentialHash,
          refreshCiphertext: nextCreds.refreshCiphertext,
          credentialExpiresAt: nextCreds.credentialExpiresAt,
          now,
        });
        const refreshed = await findAgentConnectionById(this.db, row.id);
        if (refreshed) {
          log.info("agent.renewed", {
            human_id: row.human_id,
            agent_id: row.agent_id,
            connection_id: row.id,
            auth_method: row.auth_method,
          });
          const view = await this.toView(refreshed, humanCeiling);
          return {
            ok: true,
            identity: {
              humanId: refreshed.human_id,
              humanEmail: refreshed.human_email,
              agentId: refreshed.agent_id,
              displayName: refreshed.display_name,
              role: refreshed.role,
              connectionId: refreshed.id,
              authMethod: refreshed.auth_method,
            },
            connection: view,
            humanCeiling,
            renewed: true,
            rotatedSecret: nextCreds.presentedSecret,
          };
        }
      }
    }

    await markAgentConnectionStatus(this.db, {
      connectionId: row.id,
      status: "reauth_required",
      now,
    });
    return { ok: false, reason: "reauth_required" };
  }

  /** Disconnect a single agent connection and immediately revoke its stored credentials. */
  async disconnect(options: {
    humanId: string;
    connectionId: string;
    now?: number;
  }): Promise<boolean> {
    const humanId = normalizeHumanId(options.humanId);
    const row = await findAgentConnectionById(this.db, options.connectionId);
    if (!row || row.human_id !== humanId) {
      return false;
    }
    const revoked = await revokeAgentConnection(this.db, {
      connectionId: row.id,
      reason: "user_disconnected",
      now: options.now,
    });
    if (!revoked) {
      return false;
    }

    const adapter = this.authRegistry.get(row.auth_method);
    if (adapter.revoke) {
      await adapter.revoke({
        connectionId: row.id,
        humanId: row.human_id,
        agentId: row.agent_id,
        reason: "user_disconnected",
        storedRefreshCiphertext: row.refresh_ciphertext,
      });
    }

    log.info("agent.disconnected", {
      human_id: row.human_id,
      agent_id: row.agent_id,
      connection_id: row.id,
      reason: "user_disconnected",
    });
    return true;
  }

  /**
   * Explicitly records that a human dashboard web logout does NOT revoke active
   * backend-managed agent connections.
   */
  async handleDashboardLogout(humanId: string): Promise<{
    disconnectedCount: 0;
    preservedConnections: AgentConnectionView[];
  }> {
    const normalized = normalizeHumanId(humanId);
    const preservedConnections = await listAgentConnections(this.db, normalized, {
      includeRevoked: false,
    });
    return {
      disconnectedCount: 0,
      preservedConnections,
    };
  }

  /**
   * Cascade-revoke every active agent connection owned by `humanId` upon account
   * suspension, explicit security revocation, or account deletion.
   */
  async handleAccountLifecycleEvent(options: {
    humanId: string;
    event: AccountLifecycleEvent;
    now?: number;
  }): Promise<{ revokedCount: number }> {
    const humanId = normalizeHumanId(options.humanId);
    const active = await listAgentConnections(this.db, humanId, {
      includeRevoked: false,
    });
    const rowsBeforeRevoke = await Promise.all(
      active.map((item) => findAgentConnectionById(this.db, item.id)),
    );

    const revokedCount = await revokeAllHumanAgentConnections(this.db, {
      humanId,
      reason: options.event,
      now: options.now,
    });

    for (const row of rowsBeforeRevoke) {
      if (!row) {
        continue;
      }
      const adapter = this.authRegistry.get(row.auth_method);
      if (adapter.revoke) {
        await adapter.revoke({
          connectionId: row.id,
          humanId: row.human_id,
          agentId: row.agent_id,
          reason: options.event,
          storedRefreshCiphertext: row.refresh_ciphertext,
        });
      }
    }

    if (revokedCount > 0) {
      log.warn("agent.revoked", {
        human_id: humanId,
        reason: options.event,
        revoked_count: revokedCount,
      });
    }

    return { revokedCount };
  }

  private async toView(
    row: AgentConnectionRow,
    humanCeiling?: AgentPermissions,
  ): Promise<AgentConnectionView> {
    const [globalDefaults, override] = await Promise.all([
      readGlobalAgentPermissions(this.db, row.human_id),
      readAgentOverride(this.db, row.id),
    ]);
    return buildAgentConnectionView({
      row,
      globalDefaults,
      override,
      humanCeiling,
    });
  }
}
