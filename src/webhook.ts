import { createHmac } from "node:crypto";
import type { Reading } from "./switchbot";

/*
 * SwitchBot の Webhook。署名がないので、推測できないパスで受ける (docs/design.md の「Webhook」)。
 */

const PREFIX = "/webhook/switchbot/";

/** SWITCHBOT_SECRET から作るので、別に保存しなくてよい */
export function webhookPath(switchbotSecret: string): string {
  return PREFIX + createHmac("sha256", switchbotSecret).update("webhook-path").digest("base64url");
}

export function isWebhookPath(pathname: string): boolean {
  return pathname.startsWith(PREFIX);
}

export type SensorEvent = { mac: string; reading: Reading };

/** 値の入った出来事なら、機器の MAC と値。ほかの出来事や、形の違うものは undefined */
export function parseEvent(body: string): SensorEvent | undefined {
  let context: Record<string, unknown> | undefined;
  try {
    context = (JSON.parse(body) as { context?: Record<string, unknown> } | null)?.context;
  } catch {
    return undefined;
  }
  if (typeof context !== "object" || context === null || typeof context.deviceMac !== "string") {
    return undefined;
  }
  const reading: Reading = {};
  const { temperature, humidity, CO2: co2, scale } = context;
  if (typeof temperature === "number") {
    reading.temperature =
      scale === "FAHRENHEIT" ? Math.round((temperature - 32) * (50 / 9)) / 10 : temperature;
  }
  if (typeof humidity === "number") reading.humidity = humidity;
  if (typeof co2 === "number") reading.co2 = co2;
  return { mac: context.deviceMac, reading };
}
