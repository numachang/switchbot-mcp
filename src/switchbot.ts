import { createHmac, randomUUID } from "node:crypto";

/*
 * SwitchBot の API (v1.1)。https://github.com/OpenWonderLabs/SwitchBotAPI
 * 1 日 10,000 回まで。
 */

const API = "https://api.switch-bot.com/v1.1";
const TIMEOUT_MS = 10_000;

export type Credentials = { token: string; secret: string };

export type Device = {
  id: string;
  name: string;
  /** SwitchBot のアプリで決めた部屋の名前。なければ null */
  room: string | null;
  /** 部屋の名前を変えても変わらない番号。部屋がなければ空 */
  roomId: string;
  type: string;
  /** SwitchBot のアプリのクラウドサービス。無効だと値が届かない */
  cloud: boolean;
};

export type Reading = {
  temperature?: number;
  humidity?: number;
  co2?: number;
  battery?: number;
};

/** 温度などを測る機器の deviceType (機器の一覧での値) */
const SENSOR_TYPES = new Set([
  "Meter",
  "MeterPlus",
  "MeterPro",
  "MeterPro(CO2)",
  "WoIOSensor",
  "Hub 2",
  "Hub 3",
]);

export function isSensor(device: Pick<Device, "type">): boolean {
  return SENSOR_TYPES.has(device.type);
}

export class SwitchBotError extends Error {}

/**
 * これを付けたときだけ、機器の一覧に部屋 (roomName) が入る。API の文書にはなく、公式の CLI
 * (@switchbot/openapi-cli) のヘルプに書かれている。効かなくなっても、部屋がなくなるだけで動く
 */
const ROOM_HEADERS = { src: "OpenClaw" };

export function signedHeaders(
  { token, secret }: Credentials,
  now: number,
  nonce: string,
): Record<string, string> {
  const sign = createHmac("sha256", secret).update(`${token}${now}${nonce}`).digest("base64");
  return { authorization: token, sign, t: String(now), nonce };
}

/** payload があれば POST */
async function call(
  credentials: Credentials,
  path: string,
  payload?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const response = await fetch(`${API}${path}`, {
    ...(payload && { method: "POST", body: JSON.stringify(payload) }),
    headers: {
      ...extraHeaders,
      ...signedHeaders(credentials, Date.now(), randomUUID()),
      ...(payload && { "content-type": "application/json" }),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401) {
    throw new SwitchBotError(
      "SwitchBot に断られた (401)。トークンとシークレットを確かめる。1 日の上限 (10,000 回) を超えたときも同じ応答になる",
    );
  }
  if (!response.ok) throw new SwitchBotError(`SwitchBot が ${response.status} を返した`);
  const data = (await response.json()) as {
    statusCode?: unknown;
    body?: unknown;
    message?: unknown;
  };
  // HTTP は 200 でも、失敗は statusCode に入る (成功は 100)
  if (data.statusCode !== 100 || typeof data.body !== "object" || data.body === null) {
    throw new SwitchBotError(
      `SwitchBot が statusCode ${String(data.statusCode)} を返した (${String(data.message ?? "").slice(0, 200)})`,
    );
  }
  return data.body as Record<string, unknown>;
}

function roomOf({ roomName, roomID }: Record<string, unknown>): Pick<Device, "room" | "roomId"> {
  const room = typeof roomName === "string" ? roomName.trim() : "";
  if (room === "") return { room: null, roomId: "" };
  // 番号がなければ、名前を番号の代わりにする
  return { room, roomId: String(roomID ?? "") || room };
}

export async function listDevices(credentials: Credentials): Promise<Device[]> {
  const { deviceList } = await call(credentials, "/devices", undefined, ROOM_HEADERS);
  if (!Array.isArray(deviceList)) throw new SwitchBotError("SwitchBot の応答に機器の一覧がない");
  return (deviceList as Record<string, unknown>[]).map((d) => ({
    ...roomOf(d),
    id: String(d.deviceId),
    name: String(d.deviceName ?? ""),
    type: String(d.deviceType ?? ""),
    cloud: d.enableCloudService === true,
  }));
}

export async function readSensor(credentials: Credentials, id: string): Promise<Reading> {
  const body = await call(credentials, `/devices/${encodeURIComponent(id)}/status`);
  const reading: Reading = {};
  const put = (key: keyof Reading, value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value)) reading[key] = value;
  };
  put("temperature", body.temperature);
  put("humidity", body.humidity);
  put("co2", body.CO2);
  put("battery", body.battery);
  return reading;
}

/** 登録されている Webhook の URL */
export async function webhookUrls(credentials: Credentials): Promise<string[]> {
  const { urls } = await call(credentials, "/webhook/queryWebhook", { action: "queryUrl" });
  return Array.isArray(urls) ? urls.map(String) : [];
}

export async function setupWebhook(credentials: Credentials, url: string): Promise<void> {
  await call(credentials, "/webhook/setupWebhook", {
    action: "setupWebhook",
    url,
    deviceList: "ALL",
  });
}

export async function deleteWebhook(credentials: Credentials, url: string): Promise<void> {
  await call(credentials, "/webhook/deleteWebhook", { action: "deleteWebhook", url });
}
