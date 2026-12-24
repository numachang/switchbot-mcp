import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/*
 * 設定の画面のログイン。人はパスワード 1 つで入る (docs/design.md の「認証」)。
 * クッキーは期限と、パスワードから作った鍵の署名だけ。パスワードを変えると、前のクッキーは使えなくなる。
 */

/** __Host- は、https で、このホストだけに、Path=/ で置いたものしか受けない */
const COOKIE = "__Host-switchbot_mcp";
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sameText(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function sign(password: string, expiresAt: string): string {
  return createHmac("sha256", password).update(`session:${expiresAt}`).digest("base64url");
}

export function passwordMatches(password: string, input: string): boolean {
  return sameText(password, input);
}

export function sessionCookie(password: string, now: number): string {
  const expiresAt = String(now + TTL_MS);
  const value = `${expiresAt}.${sign(password, expiresAt)}`;
  return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${TTL_MS / 1000}`;
}

export const CLEAR_COOKIE = `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

export function hasSession(password: string, cookieHeader: string | null, now: number): boolean {
  const value = (cookieHeader ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  const [expiresAt, signature] = (value ?? "").split(".");
  if (expiresAt === undefined || signature === undefined) return false;
  return sameText(signature, sign(password, expiresAt)) && Number(expiresAt) > now;
}
