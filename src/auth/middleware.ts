/**
 * Auth middleware for the admin/authoring surface.
 *
 * One contract: verify a signed token → `Principal`. In deployed environments the
 * Cloudflare Access JWT (forwarded by the edge) is the credential; in local dev,
 * where there is no Access edge, a dev-signed token stands in via the same shape
 * (`dev_token.ts`), enabled only when `config.devAuthSecret` is set. On success it
 * sets `c.principal`; otherwise it returns 401 and the route handler never runs. A person's
 * principal also carries the client the request came through, as it named itself in the
 * `Lettre-Client` header; a malformed name is a 400 naming the header, checked after the
 * credential, as the API meets a request's faults in that order (SPEC §11, Who acted).
 * Before Access is set up on a deployment, no request can authenticate at all, and the
 * 401 says so (`reason: "access_not_configured"`) so the editor can tell that apart
 * from a session that ended; so does one whose Access login names neither a person nor
 * a service token (`reason: "access_unidentified"`), which signing in the same way again
 * can't fix either (SPEC §11).
 */
import type { AgentPermissions } from "../../shared/agents";
import type { UnauthorizedBody, UnauthorizedReason } from "../../shared/errors";
import { CLIENT_HEADER, EDITOR_CLIENT, isClientName } from "../../shared/who_acted";
import type { AccountStatusProvider } from "../agents/auth_adapter";
import type { AuthenticatedAgentIdentity } from "../agents/lifecycle";
import { createAgentLifecycleService, humanIdOf } from "../agents/runtime";
import type { AppEnv, Config } from "../env";
import { fieldError } from "../lib/body";
import { forbidden, json } from "../lib/errors";
import type { Middleware, Principal } from "../router";
import { ACCESS_JWT_HEADER, verifyAccessJwt } from "./access";
import { hasAgentBoundDevClaim, verifyDevToken } from "./dev_token";

export { humanIdOf };

interface AuthResolution {
  principal: Principal;
  agentConnection?: AuthenticatedAgentIdentity;
  humanCeiling?: AgentPermissions;
}

type BearerLookupResult =
  | { kind: "resolved"; value: AuthResolution }
  | { kind: "fail_closed" }
  | { kind: "none" };

async function resolveBearerAgentConnection(
  token: string,
  env: AppEnv,
  config: Config,
  accountStatusProvider?: AccountStatusProvider,
): Promise<BearerLookupResult> {
  if (!env.DB) {
    return { kind: "none" };
  }
  const service = createAgentLifecycleService(env, config, {
    accountStatusProvider,
  });
  const result = await service.authenticateBySecret(token);
  if (!result.ok) {
    return result.reason === "invalid_credential" ? { kind: "none" } : { kind: "fail_closed" };
  }
  return {
    kind: "resolved",
    value: {
      principal: {
        kind: "human",
        email: result.identity.humanEmail ?? result.identity.humanId,
        client: result.identity.agentId,
        via: config.devShaped ? "dev" : "access",
      },
      agentConnection: result.identity,
      humanCeiling: result.humanCeiling,
    },
  };
}

export async function authenticateWithDetails(
  req: Request,
  env: AppEnv,
  config: Config,
  options?: { accountStatusProvider?: AccountStatusProvider },
): Promise<AuthResolution | "access_unidentified" | null> {
  const auth = req.headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice("Bearer ".length).trim();
    if (token) {
      const boundAgent = await resolveBearerAgentConnection(
        token,
        env,
        config,
        options?.accountStatusProvider,
      );
      if (boundAgent.kind === "resolved") {
        return boundAgent.value;
      }
      // Fail closed for revoked/expired/inactive DB matches and any recognized agent credential
      // envelope (`lta_...` or agent-bound dev JWT) so it can never fall back to Cloudflare
      // Access or un-scoped human dev auth.
      if (
        boundAgent.kind === "fail_closed" ||
        token.startsWith("lta_") ||
        hasAgentBoundDevClaim(token)
      ) {
        return null;
      }
    }
  }

  const jwt = req.headers.get(ACCESS_JWT_HEADER);
  if (jwt) {
    const p = await verifyAccessJwt(jwt, config);
    if (p === "access_unidentified") {
      return p;
    }
    if (p) {
      return { principal: p };
    }
  }

  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice("Bearer ".length).trim();
    // Local dev only: a dev-signed token carried as a bearer. `devAuthSecret` is
    // resolved only in a dev-shaped env AND is never committed (it lives in the
    // gitignored `.dev.vars`), so a deployed Worker has no secret and this path is
    // inert — Access is then the only door.
    if (token && config.devAuthSecret) {
      const devPrincipal = await verifyDevToken(token, config.devAuthSecret);
      if (devPrincipal) {
        return { principal: devPrincipal };
      }
    }
  }
  return null;
}

export async function authenticate(
  req: Request,
  env: AppEnv,
  config: Config,
): Promise<Principal | "access_unidentified" | null> {
  const resolved = await authenticateWithDetails(req, env, config);
  if (!resolved || resolved === "access_unidentified") {
    return resolved;
  }
  return resolved.principal;
}

/**
 * Why no request can authenticate, when the configuration alone decides it: no Access
 * outside a dev-shaped env leaves no door at all. Null when a door exists and this
 * request simply failed it, which is all a 401 under Access says unless its login named
 * no one.
 */
function lockedReason(config: Config): Extract<UnauthorizedReason, "access_not_configured"> | null {
  // `getConfig` holds the Access pair to both or neither, so one stands for both.
  return !config.accessTeamDomain && !config.accessAud && !config.devShaped
    ? "access_not_configured"
    : null;
}

const SIGN_IN_MESSAGE =
  "Sign in: this request carries no credential, or one this deployment can't verify.";

// What a 401 that signing in again can't fix says, in the words the editor's wall uses.
const UNAUTHORIZED_MESSAGE: Record<UnauthorizedReason, string> = {
  access_not_configured:
    "No Cloudflare Access is set up in front of this deployment, so no request can sign in until it is. The guide Lock the dashboard with Access sets it up.",
  access_unidentified:
    "Cloudflare Access let this sign-in through but sent neither an email address nor a service token, so Lettre can't tell who is asking. Signing in the same way again gets the same answer: Lettre takes an Allow policy on people's emails or a Service Auth policy on a service token, as the guide Lock the dashboard with Access says.",
};

/** Route middleware: require a valid principal or 401, enforcing agent binding & anti-impersonation. */
export const requireAuth: Middleware = async (c) => {
  const resolved = await authenticateWithDetails(c.req, c.env, c.config);
  if (!resolved || resolved === "access_unidentified") {
    const reason = resolved ?? lockedReason(c.config);
    const body: UnauthorizedBody = reason
      ? { error: "unauthorized", message: UNAUTHORIZED_MESSAGE[reason], reason }
      : { error: "unauthorized", message: SIGN_IN_MESSAGE };
    return json(body, 401, { "WWW-Authenticate": 'Bearer realm="lettre"' });
  }
  const client = c.req.headers.get(CLIENT_HEADER);
  if (client !== null && !isClientName(client)) {
    throw fieldError(
      CLIENT_HEADER,
      `${CLIENT_HEADER} must be one short lowercase word, its parts joined by hyphens (editor, claude-code).`,
    );
  }
  if (resolved.agentConnection) {
    if (client === EDITOR_CLIENT) {
      throw forbidden("Agent credentials cannot impersonate the editor.");
    }
    if (client !== null && client !== resolved.agentConnection.agentId) {
      throw forbidden(
        `Credential is bound to agent "${resolved.agentConnection.agentId}" and cannot act as "${client}".`,
      );
    }
    c.agentConnection = resolved.agentConnection;
    c.agentHumanCeiling = resolved.humanCeiling;
    c.principal = {
      ...resolved.principal,
      client: resolved.agentConnection.agentId,
    };
    return undefined;
  }
  // A service token already names the program, so a client's name on it changes nothing.
  c.principal =
    resolved.principal.kind === "human" && client !== null
      ? { ...resolved.principal, client }
      : resolved.principal;
  return undefined;
};
