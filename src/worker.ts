import type { Env } from "./config";
import { unauthorized } from "./oauth";
import { isWebhookPath, webhookPath } from "./webhook";

export { Home } from "./home";

/*
 * Cloudflare Workers の入口。受けるものだけを Durable Object に渡し、ほかはここで断る
 * (処理は Durable Object でする。docs/design.md の「CPU 時間」)。
 */

const ROUTES = new Set([
  "GET /",
  "GET /healthz",
  "GET /alerts",
  "POST /login",
  "POST /logout",
  "POST /recording/start",
  "POST /recording/stop",
  "POST /webhook/register",
  "POST /co2-limits",
  "POST /alerts/token",
  "POST /alerts/token/delete",
  "POST /notify",
  "POST /notify/test",
  "POST /notify/delete",
  "POST /clients/revoke",
]);
const OAUTH_PATHS = new Set([
  "/oauth/authorize",
  "/oauth/token",
  "/oauth/register",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource/mcp",
]);
const MAX_BODY_BYTES = 20_000;
const MAX_MCP_BODY_BYTES = 200_000;

function isWebhook(request: Request, pathname: string, env: Env): boolean {
  return (
    request.method === "POST" &&
    isWebhookPath(pathname) &&
    env.SWITCHBOT_SECRET !== undefined &&
    pathname === webhookPath(env.SWITCHBOT_SECRET.trim())
  );
}

export default {
  fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const isMcp = pathname === "/mcp";
    const webhook = isWebhook(request, pathname, env);
    if (
      !isMcp &&
      !webhook &&
      !OAUTH_PATHS.has(pathname) &&
      !ROUTES.has(`${request.method} ${pathname}`)
    ) {
      return new Response(null, { status: 404 });
    }
    if (isMcp && !request.headers.has("authorization")) return unauthorized(origin);
    if (pathname === "/alerts" && !request.headers.has("authorization")) {
      return new Response(null, { status: 401 });
    }
    if (request.method === "POST") {
      const length = request.headers.get("content-length");
      const max = isMcp ? MAX_MCP_BODY_BYTES : MAX_BODY_BYTES;
      // Webhook (秘密のパス) と MCP (トークンが要る) は、長さを付けずに送られても受ける
      if (length === null ? !webhook && !isMcp : !(Number(length) <= max)) {
        return new Response(null, { status: 413 });
      }
    }
    return env.HOME.getByName("home").fetch(request);
  },
} satisfies ExportedHandler<Env>;
