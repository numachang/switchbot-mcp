import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type AuthMetadataOptions, oauthMetadataResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { consentPage, errorPage, loginPage } from "./html";

/*
 * OAuth 2.1 の認可サーバー (AI が /mcp につなぐため。docs/design.md の「認証」)。
 * line-mcp-worker の src/oauth.ts を、使う人が 1 人 (ADMIN_PASSWORD) で、読むだけの許可に縮めたもの。
 *
 * - メタデータ: RFC 9728 (/.well-known/oauth-protected-resource/mcp) と RFC 8414
 * - クライアント: 動的登録 (RFC 7591) の公開クライアントだけ。一度も許可されない登録は 1 日で消え、100 まで
 * - 認可: PKCE は S256 だけ。戻る先は登録したものと完全一致 (手元の http はポートを問わない)
 * - トークン: アクセス 1 時間、リフレッシュ 30 日で使うたびに作り直す。DB には SHA-256 だけ。
 *   作り直した古いリフレッシュトークンや、使った認可コードがもう一度来たら、漏れたとみなして許可ごと消す
 */

export const OAUTH_TABLES = `
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT,
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  approved_at INTEGER,
  reported TEXT
);
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX oauth_codes_grant ON oauth_codes (grant_id);
CREATE TABLE oauth_tokens (
  hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
`;

const SCOPE = "read";
const ACCESS_PREFIX = "sbmcpa_";
const REFRESH_PREFIX = "sbmcpr_";
const CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_CLIENTS = 100;
const MAX_URI_LENGTH = 2048;
const MAX_REDIRECT_URIS = 20;
const MAX_CLIENT_NAME_LENGTH = 200;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const CORS = { "access-control-allow-origin": "*" };
const NO_STORE = { ...CORS, "cache-control": "no-store", pragma: "no-cache" };

/** origin は外から見たこのサーバー。Workers に届くホストはこの Worker に向けたものだけなので、偽られない */
export type OAuthContext = { sql: SqlStorage; origin: string; now: number };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function random(): string {
  return randomBytes(32).toString("base64url");
}

function first<T extends Record<string, SqlStorageValue>>(
  sql: SqlStorage,
  query: string,
  ...params: SqlStorageValue[]
): T | undefined {
  return sql.exec<T>(query, ...params).toArray()[0];
}

/** トークンの宛先 (RFC 8707 の resource) */
function mcpResource(origin: string): string {
  return `${origin}/mcp`;
}

/** /mcp の 401。メタデータの場所を付けるので、クライアントは認可を始められる (RFC 9728 の 5.1) */
export function unauthorized(origin: string, description?: string): Response {
  const params = [
    ...(description === undefined
      ? []
      : ['error="invalid_token"', `error_description="${description}"`]),
    `scope="${SCOPE}"`,
    `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
  ];
  return Response.json(
    { error: "invalid_token", error_description: description ?? "a bearer token is required" },
    { status: 401, headers: { "www-authenticate": `Bearer ${params.join(", ")}` } },
  );
}

function metadataOptions(origin: string): AuthMetadataOptions {
  return {
    oauthMetadata: {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      scopes_supported: [SCOPE],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    },
    resourceServerUrl: new URL(mcpResource(origin)),
    scopesSupported: [SCOPE],
    resourceName: "SwitchBot",
    dangerouslyAllowInsecureIssuerUrl: origin.startsWith("http:"),
  };
}

// --- クライアントと戻る先 ---

function isAllowedRedirectUri(value: string): boolean {
  if (value.length > MAX_URI_LENGTH || value.includes("#")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  );
}

const LOOPBACK_AUTHORITY = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?=[/?]|$)/;

/** 手元のクライアントは空いているポートをその場で選ぶので、ポートを外して比べる (RFC 8252 の 7.3) */
function withoutLoopbackPort(uri: string): string | undefined {
  const match = LOOPBACK_AUTHORITY.exec(uri);
  return match ? `http://${match[1]}${uri.slice(match[0].length)}` : undefined;
}

function matchesRedirectUri(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  const loopback = withoutLoopbackPort(requested);
  return loopback !== undefined && registered.some((uri) => withoutLoopbackPort(uri) === loopback);
}

type Client = { id: string; name: string | null; redirectUris: string[] };

function findClient(sql: SqlStorage, id: string): Client | undefined {
  const row = first<{ id: string; name: string | null; redirect_uris: string }>(
    sql,
    "SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?",
    id,
  );
  return row && { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) };
}

// --- 認可のリクエスト ---

type AuthorizationRequest = {
  client: Client;
  redirectUri: string;
  state: string | undefined;
  codeChallenge: string;
};

type ParsedAuthorization =
  | { ok: true; request: AuthorizationRequest }
  /** redirectTo がなければ、クライアントへ戻さずに画面に出す (戻る先を確かめる前の誤り) */
  | { ok: false; message: string; redirectTo?: string };

function responseUrl(
  origin: string,
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.append(name, value);
  }
  query.append("iss", origin);
  const separator = !redirectUri.includes("?") ? "?" : /[?&]$/.test(redirectUri) ? "" : "&";
  return `${redirectUri}${separator}${query.toString()}`;
}

/** resource が、この MCP サーバーを指すか (大文字・小文字、既定のポート、末尾の / の違いは許す) */
function isMcpResource(origin: string, value: string): boolean {
  if (value.includes("#") || value.includes("?")) return false;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname.replace(/\/$/, "")}` === mcpResource(origin);
  } catch {
    return false;
  }
}

function parseAuthorization({ sql, origin }: OAuthContext, query: string): ParsedAuthorization {
  const params = new URLSearchParams(query);
  const clientIds = params.getAll("client_id");
  const client = clientIds.length === 1 ? findClient(sql, clientIds[0] as string) : undefined;
  if (client === undefined) return { ok: false, message: "client_id が登録されていない" };
  const redirectUris = params.getAll("redirect_uri");
  const redirectUri = redirectUris[0];
  if (
    redirectUris.length !== 1 ||
    redirectUri === undefined ||
    !matchesRedirectUri(client.redirectUris, redirectUri) ||
    !isAllowedRedirectUri(redirectUri)
  ) {
    return { ok: false, message: "redirect_uri がこのクライアントに登録されていない" };
  }

  const state = params.get("state") ?? undefined;
  const fail = (error: string, message: string): ParsedAuthorization => ({
    ok: false,
    message,
    redirectTo: responseUrl(origin, redirectUri, { error, error_description: message, state }),
  });
  for (const name of new Set(params.keys())) {
    if (params.getAll(name).length > 1) return fail("invalid_request", `${name} is repeated`);
  }
  if (params.get("response_type") !== "code") {
    return fail("unsupported_response_type", "response_type must be code");
  }
  if (params.get("code_challenge_method") !== "S256") {
    return fail("invalid_request", "code_challenge_method must be S256");
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return fail("invalid_request", "code_challenge must be an S256 challenge");
  }
  const resource = params.get("resource");
  if (resource !== null && !isMcpResource(origin, resource)) {
    return fail("invalid_target", "resource must be this MCP server");
  }
  return { ok: true, request: { client, redirectUri, state, codeChallenge } };
}

function redirect(location: string, status: 302 | 303): Response {
  return new Response(null, { status, headers: { location, "cache-control": "no-store" } });
}

const AUTHORIZE_PATH = "/oauth/authorize";

/** ログインのあとに戻ってよい先。許可の画面だけ */
export function isAuthorizePath(next: string): boolean {
  return next.startsWith(`${AUTHORIZE_PATH}?`);
}

function showAuthorize(context: OAuthContext, query: string, loggedIn: boolean): Response {
  const parsed = parseAuthorization(context, query);
  if (!parsed.ok) {
    return parsed.redirectTo ? redirect(parsed.redirectTo, 302) : errorPage(parsed.message);
  }
  if (!loggedIn) return loginPage({ next: `${AUTHORIZE_PATH}?${query}` });
  const { client, redirectUri } = parsed.request;
  return consentPage({
    client: client.name ?? "(名前なし)",
    host: new URL(redirectUri).host,
    loopback: withoutLoopbackPort(redirectUri) !== undefined,
    query,
  });
}

/** 許可のフォーム。ほかのサイトからでないこと (Origin) は、呼ぶ側で確かめておく */
function decideAuthorize(context: OAuthContext, body: string, loggedIn: boolean): Response {
  if (!loggedIn) return errorPage("ログインが切れた。最初からやり直してください。", 401);
  const { sql, origin, now } = context;
  const form = new URLSearchParams(body);
  const parsed = parseAuthorization(context, form.get("query") ?? "");
  if (!parsed.ok) {
    return parsed.redirectTo ? redirect(parsed.redirectTo, 303) : errorPage(parsed.message);
  }
  const { client, redirectUri, state, codeChallenge } = parsed.request;
  if (form.get("decision") !== "approve") {
    const error = { error: "access_denied", error_description: "the user denied the request" };
    return redirect(responseUrl(origin, redirectUri, { ...error, state }), 303);
  }
  const grantId = randomUUID();
  const code = random();
  sql.exec(
    "INSERT INTO oauth_grants (id, client_id, resource, created_at) VALUES (?, ?, ?, ?)",
    grantId,
    client.id,
    mcpResource(origin),
    now,
  );
  sql.exec(
    "INSERT INTO oauth_codes (hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)",
    sha256(code),
    grantId,
    redirectUri,
    codeChallenge,
    now + CODE_TTL_MS,
  );
  return redirect(responseUrl(origin, redirectUri, { code, state }), 303);
}

// --- トークン ---

class TokenError extends Error {
  constructor(
    readonly code:
      | "invalid_request"
      | "invalid_grant"
      | "unsupported_grant_type"
      | "invalid_target",
    message: string,
  ) {
    super(message);
  }
}

function issueTokens({ sql, now }: OAuthContext, grantId: string) {
  const accessToken = ACCESS_PREFIX + random();
  const refreshToken = REFRESH_PREFIX + random();
  const insert = (token: string, kind: string, ttl: number) =>
    sql.exec(
      "INSERT INTO oauth_tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)",
      sha256(token),
      grantId,
      kind,
      now + ttl,
    );
  insert(accessToken, "access", ACCESS_TTL_MS);
  insert(refreshToken, "refresh", REFRESH_TTL_MS);
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refreshToken,
    scope: SCOPE,
  };
}

export function revokeGrant(sql: SqlStorage, id: string) {
  sql.exec("DELETE FROM oauth_grants WHERE id = ?", id);
}

type GrantRow = { id: string; client_id: string; resource: string };

function checkGrant(
  { origin }: OAuthContext,
  grant: GrantRow,
  clientId: string,
  params: URLSearchParams,
) {
  if (grant.client_id !== clientId) {
    throw new TokenError("invalid_grant", "issued to another client");
  }
  if (grant.resource !== mcpResource(origin)) {
    throw new TokenError("invalid_grant", "issued for another resource");
  }
  const resource = params.get("resource");
  if (resource !== null && !isMcpResource(origin, resource)) {
    throw new TokenError("invalid_target", "resource does not match the authorization");
  }
}

function required(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (!value) throw new TokenError("invalid_request", `${name} is required`);
  return value;
}

function exchangeCode(context: OAuthContext, params: URLSearchParams, clientId: string) {
  const { sql, now } = context;
  const hash = sha256(required(params, "code"));
  const redirectUri = required(params, "redirect_uri");
  const verifier = required(params, "code_verifier");
  const row = first<
    GrantRow & {
      redirect_uri: string;
      code_challenge: string;
      expires_at: number;
      used_at: number | null;
    }
  >(
    sql,
    `SELECT g.id, g.client_id, g.resource, c.redirect_uri, c.code_challenge, c.expires_at, c.used_at
     FROM oauth_codes c JOIN oauth_grants g ON g.id = c.grant_id WHERE c.hash = ?`,
    hash,
  );
  if (row === undefined) throw new TokenError("invalid_grant", "invalid authorization code");
  if (row.used_at !== null) {
    revokeGrant(sql, row.id);
    throw new TokenError("invalid_grant", "authorization code was already used");
  }
  // ここまで待つ所 (await) がないので、同時に 2 つ来ても片方だけが通る
  sql.exec("UPDATE oauth_codes SET used_at = ? WHERE hash = ?", now, hash);
  if (row.expires_at <= now) {
    throw new TokenError("invalid_grant", "authorization code has expired");
  }
  checkGrant(context, row, clientId, params);
  if (row.redirect_uri !== redirectUri) {
    throw new TokenError("invalid_grant", "redirect_uri does not match");
  }
  if (
    !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) ||
    createHash("sha256").update(verifier).digest("base64url") !== row.code_challenge
  ) {
    throw new TokenError("invalid_grant", "code_verifier does not match the code_challenge");
  }
  sql.exec(
    "UPDATE oauth_clients SET approved_at = coalesce(approved_at, ?) WHERE id = ?",
    now,
    row.client_id,
  );
  return issueTokens(context, row.id);
}

function refresh(context: OAuthContext, params: URLSearchParams, clientId: string) {
  const { sql, now } = context;
  const hash = sha256(required(params, "refresh_token"));
  const row = first<GrantRow & { expires_at: number; rotated_at: number | null }>(
    sql,
    `SELECT g.id, g.client_id, g.resource, t.expires_at, t.rotated_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
     WHERE t.hash = ? AND t.kind = 'refresh'`,
    hash,
  );
  if (row === undefined) throw new TokenError("invalid_grant", "invalid refresh token");
  if (row.expires_at <= now) throw new TokenError("invalid_grant", "refresh token has expired");
  checkGrant(context, row, clientId, params);
  if (row.rotated_at !== null) {
    revokeGrant(sql, row.id);
    throw new TokenError("invalid_grant", "refresh token was already used");
  }
  sql.exec("UPDATE oauth_tokens SET rotated_at = ? WHERE hash = ?", now, hash);
  return issueTokens(context, row.id);
}

export type Access = { clientId: string; scopes: string[]; expiresAt: number; resource: URL };

/** /mcp に来たアクセストークンを確かめる。使えなければ undefined */
export function authenticate(context: OAuthContext, token: string): Access | undefined {
  const { sql, origin, now } = context;
  const row = first<GrantRow & { expires_at: number }>(
    sql,
    `SELECT g.id, g.client_id, g.resource, t.expires_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
     WHERE t.hash = ? AND t.kind = 'access'`,
    sha256(token),
  );
  if (row === undefined || row.expires_at <= now || row.resource !== mcpResource(origin)) {
    return undefined;
  }
  sql.exec("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", now, row.id);
  return {
    clientId: row.client_id,
    scopes: [SCOPE],
    expiresAt: Math.floor(row.expires_at / 1000),
    resource: new URL(row.resource),
  };
}

// --- 片付けと一覧 ---

export function expireOAuth(sql: SqlStorage, now: number) {
  sql.exec("DELETE FROM oauth_codes WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM oauth_tokens WHERE expires_at <= ?", now);
  sql.exec(
    `DELETE FROM oauth_grants WHERE created_at <= ?
       AND id NOT IN (SELECT grant_id FROM oauth_codes)
       AND id NOT IN (SELECT grant_id FROM oauth_tokens)`,
    now - CODE_TTL_MS,
  );
  sql.exec(
    "DELETE FROM oauth_clients WHERE approved_at IS NULL AND created_at <= ?",
    now - PENDING_CLIENT_TTL_MS,
  );
}

export type Grant = {
  id: string;
  name: string | null;
  reported: string | null;
  created_at: number;
  last_used_at: number | null;
};

export function listGrants(sql: SqlStorage): Grant[] {
  // 許可したあと、トークンに換えなかったもの (approved_at がない) は出さない
  return sql
    .exec<Grant>(
      `SELECT g.id, c.name, c.reported, g.created_at, g.last_used_at
       FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
       WHERE c.approved_at IS NOT NULL ORDER BY g.created_at`,
    )
    .toArray();
}

const META = "io.modelcontextprotocol/";
const MAX_REPORTED_LENGTH = 4000;

/**
 * クライアントが名乗った名前、プロトコルの版、対応する機能を残す (設定の画面で見る)。
 * 2025 年の版は initialize で、2026-07-28 版はリクエストごとの _meta で名乗る。
 */
export function noteClient(sql: SqlStorage, clientId: string, body: string) {
  let params: Record<string, unknown> | undefined;
  try {
    const message = JSON.parse(body) as { method?: unknown; params?: Record<string, unknown> };
    const meta = message.params?._meta as Record<string, unknown> | undefined;
    if (message.method === "initialize") params = message.params;
    else if (meta?.[`${META}clientCapabilities`] !== undefined) {
      params = {
        protocolVersion: meta[`${META}protocolVersion`],
        clientInfo: meta[`${META}clientInfo`],
        capabilities: meta[`${META}clientCapabilities`],
      };
    }
  } catch {
    return;
  }
  if (params === undefined) return;
  const { protocolVersion, clientInfo, capabilities } = params;
  const reported = JSON.stringify({ protocolVersion, clientInfo, capabilities });
  sql.exec(
    "UPDATE oauth_clients SET reported = ?1 WHERE id = ?2 AND reported IS NOT ?1",
    reported.slice(0, MAX_REPORTED_LENGTH),
    clientId,
  );
}

// --- HTTP ---

function oauthError(status: 400 | 429, error: string, description: string): Response {
  return Response.json({ error, error_description: description }, { status, headers: NO_STORE });
}

function preflight(request: Request): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers":
        request.headers.get("access-control-request-headers") ?? "content-type",
      "access-control-max-age": "86400",
    },
  });
}

/** 秘密のない Authorization: Basic で client_id を送ってくるクライアントもある */
function basicClientId(header: string | null): string | undefined {
  const encoded = /^Basic\s+(\S+)\s*$/i.exec(header ?? "")?.[1];
  if (encoded === undefined) return undefined;
  try {
    const decoded = Buffer.from(encoded, "base64").toString("latin1");
    const end = decoded.indexOf(":");
    return decodeURIComponent(end < 0 ? decoded : decoded.slice(0, end));
  } catch {
    return undefined;
  }
}

function token(context: OAuthContext, request: Request, body: string): Response {
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers.get("content-type") ?? "")) {
    return oauthError(400, "invalid_request", "use application/x-www-form-urlencoded");
  }
  const params = new URLSearchParams(body);
  for (const name of new Set(params.keys())) {
    if (params.getAll(name).length > 1) {
      return oauthError(400, "invalid_request", `${name} is repeated`);
    }
  }
  const bodyId = params.get("client_id") ?? undefined;
  const headerId = basicClientId(request.headers.get("authorization"));
  if (bodyId !== undefined && headerId !== undefined && bodyId !== headerId) {
    return oauthError(400, "invalid_request", "client_id does not match the authorization header");
  }
  const clientId = bodyId ?? headerId;
  try {
    if (!clientId) throw new TokenError("invalid_request", "client_id is required");
    switch (params.get("grant_type")) {
      case "authorization_code":
        return Response.json(exchangeCode(context, params, clientId), { headers: NO_STORE });
      case "refresh_token":
        return Response.json(refresh(context, params, clientId), { headers: NO_STORE });
      default:
        throw new TokenError(
          "unsupported_grant_type",
          "grant_type must be authorization_code or refresh_token",
        );
    }
  } catch (error) {
    if (error instanceof TokenError) return oauthError(400, error.code, error.message);
    throw error;
  }
}

const RegistrationSchema = z.looseObject({
  redirect_uris: z.array(z.string()).min(1).max(MAX_REDIRECT_URIS),
  client_name: z.string().optional(),
});

function register({ sql, now }: OAuthContext, body: string): Response {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return oauthError(400, "invalid_client_metadata", "request body must be JSON");
  }
  const parsed = RegistrationSchema.safeParse(json);
  if (!parsed.success) {
    const message = `redirect_uris must be 1-${MAX_REDIRECT_URIS} strings`;
    return oauthError(400, "invalid_client_metadata", message);
  }
  const redirectUris = parsed.data.redirect_uris;
  if (!redirectUris.every(isAllowedRedirectUri)) {
    const message = "redirect_uris must be https or http on localhost";
    return oauthError(400, "invalid_redirect_uri", message);
  }
  expireOAuth(sql, now);
  const pending = first<{ n: number }>(
    sql,
    "SELECT count(*) AS n FROM oauth_clients WHERE approved_at IS NULL",
  );
  if ((pending?.n ?? 0) >= MAX_PENDING_CLIENTS) {
    const message = "too many pending client registrations; try again later";
    return oauthError(429, "temporarily_unavailable", message);
  }
  const id = randomUUID();
  const name = parsed.data.client_name?.trim().slice(0, MAX_CLIENT_NAME_LENGTH) || null;
  sql.exec(
    "INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
    id,
    name,
    JSON.stringify(redirectUris),
    now,
  );
  return Response.json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      ...(name !== null && { client_name: name }),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    { status: 201, headers: NO_STORE },
  );
}

export function isOAuthPath(pathname: string): boolean {
  return pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/oauth-");
}

/** OAuth の入口。body は読んであるもの (大きさは Worker で確かめてある) */
export function handleOAuth(
  context: OAuthContext,
  request: Request,
  body: string,
  loggedIn: boolean,
): Response {
  const { pathname, search } = new URL(request.url);
  const notFound = () => new Response(null, { status: 404 });
  if (pathname.startsWith("/.well-known/")) {
    return oauthMetadataResponse(request, metadataOptions(context.origin)) ?? notFound();
  }
  switch (`${request.method} ${pathname}`) {
    case `GET ${AUTHORIZE_PATH}`:
      return showAuthorize(context, search.slice(1), loggedIn);
    case `POST ${AUTHORIZE_PATH}`:
      return request.headers.get("origin") === context.origin
        ? decideAuthorize(context, body, loggedIn)
        : errorPage("このページからは許可できない。", 403);
    case "OPTIONS /oauth/token":
    case "OPTIONS /oauth/register":
      return preflight(request);
    case "POST /oauth/token":
      return token(context, request, body);
    case "POST /oauth/register":
      return register(context, body);
    default:
      return notFound();
  }
}
