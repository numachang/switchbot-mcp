import { createHash, randomBytes } from "node:crypto";
import type { Records } from "./records";

/*
 * 目安を超えたときの知らせ (docs/design.md の「スピーカーに話させる」)。
 * 受け取り方は 2 つあり、どちらもなくてよい。
 * - 送り先の URL (Discord など) を決めておけば、ここから 1 度だけ送る
 * - 家の中で動くもの (スピーカーに話させる仕組みなど) が、いま知らせることがあるかを聞きにくる
 */

const MINUTE_MS = 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * MINUTE_MS;
/** 目安を超えた状態が、これだけ続いたら知らせる */
const SUSTAIN_MS = 10 * MINUTE_MS;
/** 目安の前後で何度も鳴らないよう、知らせたあとは、目安よりこれだけ下がるまで終わりにしない */
const MARGIN_PPM = 100;
/** 記録がこれより古ければ、今のことは分からないので知らせない */
const STALE_MS = 30 * MINUTE_MS;

/** 値が 1 つ届いたあとの、目安を超え始めた時刻 (超えていなければ null) */
export function nextOverSince(
  since: number | null,
  { at, co2, limit }: { at: number; co2: number; limit: number },
): number | null {
  if (co2 > limit) return since ?? at;
  const alerting = since !== null && at - since >= SUSTAIN_MS;
  return alerting && co2 > limit - MARGIN_PPM ? since : null;
}

/** 知らせない時間 (日本時間の HH:MM)。null なら、いつでも知らせる */
export type QuietHours = { from: string; to: string } | null;

export function isQuiet(quiet: QuietHours, now: number): boolean {
  if (quiet === null) return false;
  const time = new Date(now + JST_OFFSET_MS).toISOString().slice(11, 16);
  return quiet.from <= quiet.to
    ? quiet.from <= time && time < quiet.to
    : quiet.from <= time || time < quiet.to;
}

export type RoomAlert = {
  /** 部屋の番号。部屋を決めていなければ機器の番号 */
  key: string;
  room: string;
  co2: number;
  limit: number;
  /** いま知らせるべきか。続いているあいだは true のままなので、false から変わったときに 1 度だけ使う */
  alert: boolean;
  /** ここから送り終えたか (部屋のどれか 1 台の分を送っていれば true) */
  sent: boolean;
  message: string;
};

export function roomAlerts(records: Records, now: number): RoomAlert[] {
  if (records.setting("recording") !== "on") return [];
  const quiet = isQuiet(records.quietHours(), now);
  const rooms = new Map<string, RoomAlert>();
  for (const device of records.devices()) {
    if (device.cloud !== 1) continue;
    const latest = records.latest(device.id);
    if (latest === undefined || latest.co2 === null) continue;
    const room = device.room ?? device.name;
    const since = device.co2_over_since;
    const alert =
      device.notify !== 0 &&
      !quiet &&
      now - latest.at <= STALE_MS &&
      since !== null &&
      now - since >= SUSTAIN_MS;
    // 1 つの部屋に何台もあれば、知らせるもの、値の高いものを選ぶ
    const key = device.room_id || device.id;
    const other = rooms.get(key);
    const sent = (since !== null && device.co2_notified_since === since) || (other?.sent ?? false);
    if (other && (other.alert === alert ? other.co2 >= latest.co2 : other.alert)) {
      other.sent = sent;
      continue;
    }
    rooms.set(key, {
      key,
      room,
      co2: latest.co2,
      limit: device.co2_limit ?? records.co2Limit(),
      alert,
      sent,
      message: `${room}の二酸化炭素が ${latest.co2} ppm です。換気してください。`,
    });
  }
  return [...rooms.values()];
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** 新しい鍵を作る。残すのはハッシュだけで、前の鍵は使えなくなる */
export function issueAlertToken(records: Records): string {
  const token = `sbalert_${randomBytes(32).toString("base64url")}`;
  records.setSetting("alert_token", hash(token));
  return token;
}

export function isAlertToken(records: Records, token: string | undefined): boolean {
  return token !== undefined && records.setting("alert_token") === hash(token);
}

/** 送り先の URL から、送り方を見分ける。ntfy は本文そのまま、ほかは JSON の { text } */
export function notifyRequest(url: string, message: string): RequestInit {
  const { hostname } = new URL(url);
  if (hostname === "ntfy.sh") return { method: "POST", body: message };
  const isDiscord = hostname === "discord.com" || hostname === "discordapp.com";
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(isDiscord ? { content: message } : { text: message }),
  };
}

/** 失敗したら投げる。URL は秘密なので、エラーに入れない */
export async function sendNotification(url: string, message: string): Promise<void> {
  const response = await fetch(url, {
    ...notifyRequest(url, message),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`送り先が ${response.status} を返した`);
}
