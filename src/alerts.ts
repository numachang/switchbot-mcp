import { createHash, randomBytes } from "node:crypto";
import type { Records, StoredDevice } from "./records";

/*
 * 目安を超えたときの知らせ (docs/design.md の「スピーカーに話させる」)。
 * 受け取り方は 2 つあり、どちらもなくてよい。
 * - 送り先の URL (Discord など) を決めておけば、ここから送る
 * - 家の中で動くもの (スピーカーに話させる仕組みなど) が、いま知らせることがあるかを聞きにくる
 * 話す内容は状態で変える。どちらの受け取り方でも、1 つの段階は 1 度だけ使う。
 */

const MINUTE_MS = 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * MINUTE_MS;
/** 目安を超えた状態が、これだけ続いたら知らせる */
const SUSTAIN_MS = 10 * MINUTE_MS;
/** 目安の前後で何度も鳴らないよう、知らせたあとは、目安よりこれだけ下がるまで終わりにしない */
const MARGIN_PPM = 100;
/** 記録がこれより古ければ、今のことは分からないので知らせない */
const STALE_MS = 30 * MINUTE_MS;
/** 目安をこれだけ上回ったら「かなり高い」 */
const VERY_HIGH_PPM = 1000;
/** 前の知らせからこれだけたっても下がっていなければ「まだ高い」 */
const STILL_HIGH_MS = 30 * MINUTE_MS;
/** この時間でこれだけ下がっていれば、下がっている途中とみなす */
const FALLING = { ms: 15 * MINUTE_MS, ppm: 50 } as const;
/** 目安を下回ったあと、いちばん低い値からこれだけ上がったら、もう窓を閉めたとみなす */
const RISING_PPM = 50;
/** 窓を閉めてよいという知らせは、これより遅れたら使わない */
const CLOSE_MS = 15 * MINUTE_MS;

/** 窓を閉めてよい値を決めていないとき。目安のすぐ下では、閉めるとすぐに目安を超えるので、離しておく */
function defaultCloseLevel(limit: number): number {
  return Math.round((limit * 2) / 30) * 10;
}

/** 知らせの段階。high のほかは、設定で止められる */
export const OPTIONAL_KINDS = ["very_high", "still_high", "cleared"] as const;
export type OptionalKind = (typeof OPTIONAL_KINDS)[number];
/** settled は、閉めてよい値まで下がらずに止まったとき。cleared と一緒に止める */
export type AlertKind = "high" | OptionalKind | "settled";

export type AlertState = {
  kind: AlertKind;
  at: number;
  /** 超えてから下がるまでに使った段階 */
  said: AlertKind[];
  sent: boolean;
  /** 目安を下回り、窓を閉めてよくなるのを待ち始めた時刻。待っていなければ null */
  belowSince: number | null;
};

function messageOf(kind: AlertKind, room: string, co2: number): string {
  switch (kind) {
    case "high":
      return `${room}の二酸化炭素が ${co2} ppm です。換気してください。`;
    case "very_high":
      return `${room}の二酸化炭素が ${co2} ppm で、かなり高いです。すぐに換気してください。`;
    case "still_high":
      return `${room}の二酸化炭素は、まだ ${co2} ppm です。窓をもう少し開けてください。`;
    case "cleared":
      return `${room}の二酸化炭素が ${co2} ppm まで下がりました。窓を閉めても大丈夫です。`;
    case "settled":
      return `${room}の二酸化炭素が ${co2} ppm で下げ止まりました。窓を閉めるなら今です。`;
  }
}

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
  /** 目安を超えていて、知らせる状態か */
  alert: boolean;
  /** いま知らせること。段階が変わるたびに id が変わるので、聞く側は新しい id を 1 度だけ使う */
  event: { id: string; kind: AlertKind; message: string; sent: boolean } | null;
};

type Measured = { device: StoredDevice; at: number; co2: number };

/** 目安を超えている部屋の、次の段階。変わらなければ undefined。active は、超えたままの段階 */
function nextKind(
  active: AlertState | undefined,
  { over, falling, now }: { over: number; falling: boolean; now: number },
  kinds: readonly OptionalKind[],
): AlertKind | undefined {
  const can = (kind: OptionalKind) => kinds.includes(kind) && !active?.said.includes(kind);
  if (over > VERY_HIGH_PPM && can("very_high")) return "very_high";
  if (active === undefined) return "high";
  if (now - active.at >= STILL_HIGH_MS && !falling && can("still_high")) return "still_high";
  return undefined;
}

/** 部屋ごとの知らせを、いまの値に合わせて進める。値が届いたとき、alarm、聞きにこられたときに呼ぶ */
export function updateAlerts(records: Records, now: number): RoomAlert[] {
  if (records.setting("recording") !== "on") {
    records.keepAlertStates([]);
    return [];
  }
  const quiet = isQuiet(records.quietHours(), now);
  const kinds = records.alertKinds();
  const rooms = new Map<string, Measured[]>();
  for (const device of records.devices()) {
    if (device.cloud !== 1) continue;
    const latest = records.latest(device.id);
    if (latest === undefined || latest.co2 === null) continue;
    const key = device.room_id || device.id;
    rooms.set(key, [...(rooms.get(key) ?? []), { device, at: latest.at, co2: latest.co2 }]);
  }
  // なくなった部屋の段階は忘れる
  records.keepAlertStates([...rooms.keys()]);

  return [...rooms].map(([key, measured]) => {
    // 1 つの部屋に何台もあれば、超えているもの、値の高いものを選ぶ
    const highest = (list: Measured[]) =>
      list.reduce<Measured | undefined>((a, b) => (a && a.co2 >= b.co2 ? a : b), undefined);
    const isOver = ({ device: { co2_over_since: since } }: Measured) =>
      since !== null && now - since >= SUSTAIN_MS;
    const fresh = measured.filter(({ at }) => now - at <= STALE_MS);
    const over = highest(fresh.filter(isOver));
    const shown = (over ?? highest(fresh) ?? highest(measured)) as Measured;
    const { device, co2 } = shown;
    const limit = device.co2_limit ?? records.co2Limit();
    const room = device.room ?? device.name;
    const result = { key, room, co2, limit, alert: false, event: null };

    if (quiet || device.notify === 0) {
      // 明けたときにまだ高ければ、はじめから知らせる
      records.deleteAlertState(key);
      return result;
    }
    let state = records.alertState(key);
    const enter = (kind: AlertKind, said: AlertKind[]) => {
      state = { kind, at: now, said, sent: false, belowSince: null };
      records.saveAlertState(key, state);
    };
    const forget = () => {
      records.deleteAlertState(key);
      state = undefined;
    };
    /** 15 分前からどれだけ下がったか。分からなければ null */
    const drop = () => {
      const before = records.latest(device.id, now - FALLING.ms)?.co2 ?? null;
      return before === null ? null : before - co2;
    };
    const closing = state?.kind === "cleared" || state?.kind === "settled";
    if (over !== undefined) {
      // いったん下回っていれば、はじめから
      const active = closing || state?.belowSince != null ? undefined : state;
      const falling = (drop() ?? 0) >= FALLING.ppm;
      const kind = nextKind(active, { over: co2 - limit, falling, now }, kinds);
      if (kind !== undefined) enter(kind, [...(active?.said ?? []), kind]);
    } else if (fresh.length === 0 || measured.some(isOver)) {
      // 超えていた機器の記録が途切れている。下がったかは分からないので、段階を変えずに待つ
      return result;
    } else if (state !== undefined && closing) {
      if (now - state.at > CLOSE_MS) forget();
    } else if (state !== undefined && !kinds.includes("cleared")) {
      forget();
    } else if (state !== undefined) {
      // 目安は下回った。閉めてもしばらくもつ値になるか、下げ止まるのを待つ
      const since = state.belowSince ?? now;
      const lowest = records.lowestCo2(device.id, since) ?? co2;
      const dropped = drop();
      if (co2 <= Math.min(records.closeLevel() ?? defaultCloseLevel(limit), limit - MARGIN_PPM)) {
        enter("cleared", []);
      } else if (co2 - lowest >= RISING_PPM) {
        forget();
      } else if (
        now - since >= FALLING.ms &&
        dropped !== null &&
        dropped >= 0 &&
        dropped < FALLING.ppm
      ) {
        enter("settled", []);
      } else {
        if (state.belowSince === null) {
          records.saveAlertState(key, { ...state, belowSince: since });
        }
        return result;
      }
    }
    if (state === undefined) return result;
    const { kind, at, sent } = state;
    const message = messageOf(kind, room, co2);
    return {
      ...result,
      alert: over !== undefined,
      event: { id: `${kind}-${at}`, kind, message, sent },
    };
  });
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
