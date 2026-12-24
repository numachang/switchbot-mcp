import { exports } from "cloudflare:workers";
import { vi } from "vitest";

export const URL_BASE = "https://switchbot-mcp.example.com";
export const PASSWORD = "test-password-0123456789";

let nextIp = 1;
export const newIp = () => `192.0.2.${nextIp++}`;

export function call(path: string, init: RequestInit = {}) {
  return exports.default.fetch(new Request(`${URL_BASE}${path}`, { redirect: "manual", ...init }));
}

export function login(password: string, options: { ip?: string; origin?: string } = {}) {
  const body = new URLSearchParams({ password }).toString();
  return call("/login", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(body.length),
      "cf-connecting-ip": options.ip ?? newIp(),
      origin: options.origin ?? URL_BASE,
    },
  });
}

export async function sessionOf(response: Response): Promise<string> {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

export const DEVICES = [
  {
    deviceId: "CO2A",
    deviceName: "寝室<b>",
    roomID: "R1",
    roomName: "2 階<i>",
    deviceType: "MeterPro(CO2)",
    enableCloudService: true,
  },
  { deviceId: "MTR1", deviceName: "居間", deviceType: "Meter", enableCloudService: false },
  { deviceId: "HUB1", deviceName: "ハブ", deviceType: "Hub Mini", enableCloudService: true },
];

export function stubSwitchBot(responses: Record<string, unknown>) {
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    const body = responses[new URL(String(input)).pathname];
    return body === undefined ? new Response(null, { status: 500 }) : Response.json(body);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}
