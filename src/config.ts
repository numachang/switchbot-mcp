/*
 * 設定。秘密はシークレットで受ける (wrangler.jsonc と .dev.vars.example)。
 */
import type { Home } from "./home";

export type Env = {
  HOME: DurableObjectNamespace<Home>;
  /** デプロイした版。/healthz で返す */
  VERSION?: WorkerVersionMetadata;
  SWITCHBOT_TOKEN?: string;
  SWITCHBOT_SECRET?: string;
  ADMIN_PASSWORD?: string;
};

export type Config = {
  switchbotToken: string;
  switchbotSecret: string;
  adminPassword: string;
};

const NAMES = ["SWITCHBOT_TOKEN", "SWITCHBOT_SECRET", "ADMIN_PASSWORD"] as const;

/** 総当たりをパスワードの長さで防ぐ (重いハッシュは無料プランの CPU 時間に合わない。docs/design.md の「認証」) */
export const MIN_PASSWORD_LENGTH = 16;

/** 設定か、直すことの一覧。値そのものは一覧に入れない */
export function readConfig(env: Partial<Env>): Config | { problems: string[] } {
  const values = NAMES.map((name) => (env[name] ?? "").trim());
  const [switchbotToken = "", switchbotSecret = "", adminPassword = ""] = values;
  const problems = NAMES.flatMap((name, i) => {
    const value = values[i] as string;
    if (value === "") return [`${name} がない`];
    if (value.startsWith("<")) return [`${name} が例のまま`];
    return [];
  });
  if (problems.length === 0 && adminPassword.length < MIN_PASSWORD_LENGTH) {
    problems.push(`ADMIN_PASSWORD が短い (${MIN_PASSWORD_LENGTH} 文字以上にする)`);
  }
  return problems.length > 0 ? { problems } : { switchbotToken, switchbotSecret, adminPassword };
}
