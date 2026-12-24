import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bucketFor } from "../src/mcp";
import { expireOAuth } from "../src/oauth";
import {
  CO2_LIMIT_AND_ROOM_BACKFILL,
  RECORD_TABLES,
  Records,
  ROOM_TABLES,
  type Source,
} from "../src/records";
import { call, login, newIp, PASSWORD, sessionOf, stubSwitchBot, URL_BASE } from "./helpers";

const REDIRECT = "https://agent.example.com/oauth/callback";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 日本時間の 2026-12-24 12:00 */
const NOW = Date.UTC(2026, 11, 24, 3, 0, 0);

afterEach(async () => {
  await reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const inHome = <T>(run: (sql: SqlStorage) => T) =>
  runInDurableObject(env.HOME.getByName("home"), (_, state) => run(state.storage.sql));

function post(path: string, body: string, headers: Record<string, string> = {}) {
  return call(path, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(new TextEncoder().encode(body).length),
      ...headers,
    },
  });
}

function register(redirectUris: string[] = [REDIRECT]) {
  const body = JSON.stringify({ client_name: "Test <Agent>", redirect_uris: redirectUris });
  return post("/oauth/register", body, { "content-type": "application/json" });
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function setup() {
  const { client_id: clientId } = (await (await register()).json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    resource: `${URL_BASE}/mcp`,
  }).toString();
  const cookie = await sessionOf(await login(PASSWORD));
  const decide = async (decision = "approve", headers: Record<string, string> = {}) =>
    post("/oauth/authorize", new URLSearchParams({ query, decision }).toString(), {
      cookie,
      origin: URL_BASE,
      ...headers,
    });
  const token = async (params: Record<string, string>) => {
    const body = new URLSearchParams({ client_id: clientId, ...params }).toString();
    const response = await post("/oauth/token", body);
    return { status: response.status, body: (await response.json()) as Record<string, string> };
  };
  const exchange = (location: string, codeVerifier = verifier) =>
    token({
      grant_type: "authorization_code",
      code: new URL(location).searchParams.get("code") as string,
      redirect_uri: REDIRECT,
      code_verifier: codeVerifier,
    });
  const approve = async () => (await decide()).headers.get("location") as string;
  return { clientId, query, cookie, decide, token, exchange, approve };
}

async function connect(accessToken: string) {
  const client = new Client({ name: "test-client", version: "1.2.3" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${URL_BASE}/mcp`), {
      fetch: (input, init) => call(new URL(String(input)).pathname, init),
      requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    }),
  );
  return client;
}

describe("OAuth", () => {
  it("トークンがなければ 401 で、メタデータの場所を教える", async () => {
    const response = await post("/mcp", "{}");
    expect(response.status).toBe(401);
    const url = `${URL_BASE}/.well-known/oauth-protected-resource/mcp`;
    expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${url}"`);
    expect(await (await call("/.well-known/oauth-protected-resource/mcp")).json()).toMatchObject({
      resource: `${URL_BASE}/mcp`,
      authorization_servers: [URL_BASE],
    });
    expect(await (await call("/.well-known/oauth-authorization-server")).json()).toMatchObject({
      issuer: URL_BASE,
      registration_endpoint: `${URL_BASE}/oauth/register`,
    });
    expect((await post("/mcp", "{}", { authorization: "Bearer x" })).status).toBe(401);
  });

  it("ログインしていなければ、ログインのあとに許可の画面へ戻す。ほかの所へは戻さない", async () => {
    const { query } = await setup();
    const html = await (await call(`/oauth/authorize?${query}`)).text();
    expect(html).toContain('name="next"');
    const signIn = (next: string) =>
      post("/login", new URLSearchParams({ password: PASSWORD, next }).toString(), {
        origin: URL_BASE,
        "cf-connecting-ip": newIp(),
      });
    const next = `/oauth/authorize?${query}`;
    expect((await signIn(next)).headers.get("location")).toBe(next);
    expect((await signIn("https://evil.example")).headers.get("location")).toBe("/");
    expect((await signIn("//evil.example")).headers.get("location")).toBe("/");
  });

  it("許可してトークンを受け取り、作り直す。古いものがもう一度来たら許可ごと消す", async () => {
    const { query, cookie, approve, exchange, token } = await setup();
    const page = await call(`/oauth/authorize?${query}`, { headers: { cookie } });
    expect(await page.text()).toContain("Test &lt;Agent&gt;");
    // 許可のあとの転送を、ブラウザーに止めさせない
    expect(page.headers.get("content-security-policy")).not.toContain("form-action");

    const location = await approve();
    expect(location.startsWith(`${REDIRECT}?`)).toBe(true);
    expect(new URL(location).searchParams.get("state")).toBe("st");
    expect(new URL(location).searchParams.get("iss")).toBe(URL_BASE);
    const issued = await exchange(location);
    expect(issued.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read" });

    const old = { grant_type: "refresh_token", refresh_token: issued.body.refresh_token as string };
    const refreshed = await token(old);
    expect(refreshed.status).toBe(200);
    await (await connect(refreshed.body.access_token as string)).listTools();
    expect((await token(old)).body.error).toBe("invalid_grant");
    await expect(connect(refreshed.body.access_token as string)).rejects.toThrow();
  });

  it("認可コードは 1 度だけで、2 度目は許可ごと消す。code_verifier が違えば断る", async () => {
    const { approve, exchange } = await setup();
    const location = await approve();
    const issued = await exchange(location);
    expect((await exchange(location)).body.error).toBe("invalid_grant");
    await expect(connect(issued.body.access_token as string)).rejects.toThrow();
    expect((await exchange(await approve(), pkce().verifier)).body.error).toBe("invalid_grant");
  });

  it("拒否、ログインなし、ほかのサイトからの許可では、コードを出さない", async () => {
    const { decide } = await setup();
    const denied = new URL((await decide("deny")).headers.get("location") as string);
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect((await decide("approve", { cookie: "" })).status).toBe(401);
    expect((await decide("approve", { origin: "https://evil.example" })).status).toBe(403);
    expect(await inHome((sql) => sql.exec("SELECT 1 FROM oauth_grants").toArray())).toEqual([]);
  });

  it("登録していない戻る先には戻さず、https でない戻る先は登録しない", async () => {
    const { query } = await setup();
    const other = new URLSearchParams(query);
    other.set("redirect_uri", "https://evil.example/cb");
    const response = await call(`/oauth/authorize?${other}`);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect((await register(["http://evil.example/cb"])).status).toBe(400);
    expect((await register(["http://127.0.0.1:5000/cb"])).status).toBe(201);
  });

  it("期限の切れたものと、許可されないままの登録を片付ける", async () => {
    const { approve, exchange } = await setup();
    await exchange(await approve());
    await register();
    const count = (table: string) =>
      inHome((sql) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n);
    await inHome((sql) => expireOAuth(sql, Date.now() + 31 * 24 * HOUR));
    expect(await count("oauth_tokens")).toBe(0);
    expect(await count("oauth_grants")).toBe(0);
    // 許可したことのあるクライアントは残す
    expect(await count("oauth_clients")).toBe(1);
  });
});

describe("MCP の道具", () => {
  type Sample = [minutesAgo: number, temperature: number, co2: number];

  async function withSamples(samples: Sample[]) {
    const s = await setup();
    const { body } = await s.exchange(await s.approve());
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    await inHome((sql) => {
      // 許可は本物の時刻で作ったので、NOW で切れないようにする
      sql.exec("UPDATE oauth_tokens SET expires_at = ?", NOW + HOUR);
      const records = new Records(sql);
      records.setSetting("recording", "on");
      records.saveDevices([
        {
          id: "CO2A",
          name: "CO2 計",
          room: "寝室",
          roomId: "R1",
          type: "MeterPro(CO2)",
          cloud: true,
        },
        { id: "HUB1", name: "ハブ", room: null, roomId: "", type: "Hub Mini", cloud: true },
      ]);
      const source: Source = "webhook";
      for (const [minutesAgo, temperature, co2] of samples) {
        const reading = { temperature, humidity: 40, co2 };
        records.addSample("CO2A", reading, NOW - minutesAgo * MINUTE, source);
      }
    });
    const client = await connect(body.access_token as string);
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { data: r.structuredContent as Record<string, unknown>, isError: r.isError === true };
    };
    return { ...s, tool };
  }

  it("get_current: 最後の記録と、1 時間前からの変化を、センサーだけ返す", async () => {
    const { tool } = await withSamples([
      [70, 20, 600],
      [5, 21.5, 900],
    ]);
    expect((await tool("get_current")).data).toEqual({
      now: "2026-12-24 12:00",
      devices: [
        {
          deviceId: "CO2A",
          name: "CO2 計",
          room: "寝室",
          type: "MeterPro(CO2)",
          recordedAt: "2026-12-24 11:55",
          minutesAgo: 5,
          temperature: 21.5,
          humidity: 40,
          co2: 900,
          co2Limit: 1000,
          changeSince: "2026-12-24 10:50",
          changes: { temperature: 1.5, humidity: 0, co2: 300 },
        },
      ],
    });
  });

  it("get_history: 期間の要約と推移、CO2 が超えていた時間", async () => {
    const { tool } = await withSamples([
      [25 * 60, 10, 5000],
      [120, 20, 800],
      [40, 21, 1200],
      [30, 22, 1400],
      [20, 20, 900],
    ]);
    const { data } = await tool("get_history", {
      deviceId: "CO2A",
      since: new Date(NOW - 3 * HOUR).toISOString(),
    });
    expect(data).toMatchObject({
      name: "CO2 計",
      room: "寝室",
      from: "2026-12-24 09:00",
      to: "2026-12-24 12:00",
      bucketMinutes: 10,
      summary: { co2: { min: 800, average: 1075, max: 1400 }, temperature: { min: 20, max: 22 } },
      columns: ["from", "temperature", "humidity", "co2"],
      co2Above: { ppm: 1000, minutes: 20 },
    });
    expect(data.rows).toEqual([
      ["2026-12-24 10:00", 20, 40, 800],
      ["2026-12-24 11:20", 21, 40, 1200],
      ["2026-12-24 11:30", 22, 40, 1400],
      ["2026-12-24 11:40", 20, 40, 900],
    ]);
  });

  it("get_history: 48 時間を超えたら 1 時間ごとのまとめから読み、日本時間で区切る", async () => {
    const { tool } = await withSamples([
      [6 * 24 * 60, 10, 500],
      [6 * 24 * 60 - 1, 20, 700],
      [10, 21, 1000],
    ]);
    const { data } = await tool("get_history", {
      deviceId: "CO2A",
      since: new Date(NOW - 7 * 24 * HOUR).toISOString(),
    });
    expect(data).toMatchObject({ bucketMinutes: 360, summary: { co2: { min: 500, max: 1000 } } });
    expect(data).not.toHaveProperty("co2Above");
    expect(data.rows).toEqual([
      ["2026-12-18 12:00", 15, 40, 600],
      ["2026-12-24 06:00", 21, 40, 1000],
    ]);
  });

  it("記録した時点の部屋を残す。部屋の名前を変えれば前の記録も新しい名前になり、移せば前の部屋のまま", async () => {
    const { tool } = await withSamples([[180, 20, 600]]);
    const put = (room: string, roomId: string, minutesAgo: number, co2: number) =>
      inHome((sql) => {
        const records = new Records(sql);
        records.saveDevices([
          { id: "CO2A", name: "CO2 計", room, roomId, type: "MeterPro(CO2)", cloud: true },
        ]);
        records.addSample("CO2A", { co2 }, NOW - minutesAgo * MINUTE, "webhook");
      });
    await put("主寝室", "R1", 70, 800);
    await put("書斎", "R2", 65, 2000);
    await put("書斎", "R2", 1, 2100);

    const rooms = [
      { since: "2026-12-24 09:00", room: "主寝室" },
      { since: "2026-12-24 10:55", room: "書斎" },
    ];
    const history = async (args: Record<string, unknown> = {}) =>
      (await tool("get_history", { deviceId: "CO2A", ...args })).data;
    expect(await history()).toMatchObject({ rooms, summary: { co2: { min: 600, max: 2100 } } });
    expect(await history({ room: "主寝室" })).toMatchObject({
      onlyRoom: "主寝室",
      summary: { co2: { min: 600, max: 800 } },
      co2Above: { minutes: 0 },
    });
    // 1 時間ごとのまとめも部屋で分かれる。移した 1 時間でも、前の部屋が先に来る
    const since = new Date(NOW - 7 * 24 * HOUR).toISOString();
    expect(await history({ since, room: "書斎" })).toMatchObject({
      rooms: [rooms[0], { since: "2026-12-24 10:00", room: "書斎" }],
      summary: { co2: { min: 2000, max: 2100 } },
    });
    expect((await tool("get_history", { deviceId: "CO2A", room: "ない部屋" })).isError).toBe(true);
  });

  it("get_current: 部屋を移してすぐは、前の部屋との差を変化として返さない", async () => {
    const { tool } = await withSamples([[70, 20, 600]]);
    await inHome((sql) => {
      const records = new Records(sql);
      records.saveDevices([
        {
          id: "CO2A",
          name: "CO2 計",
          room: "書斎",
          roomId: "R2",
          type: "MeterPro(CO2)",
          cloud: true,
        },
      ]);
      records.addSample("CO2A", { co2: 2000 }, NOW, "webhook");
    });
    const { devices } = (await tool("get_current")).data as { devices: unknown[] };
    expect(devices[0]).toMatchObject({ room: "書斎", co2: 2000 });
    expect(devices[0]).not.toHaveProperty("changes");
  });

  it("CO2 の目安は、部屋で決めたもの、全体のものの順に使う", async () => {
    const { tool } = await withSamples([
      [40, 20, 1200],
      [30, 20, 1600],
      [20, 20, 900],
    ]);
    const used = async () => {
      const { devices } = (await tool("get_current")).data as { devices: { co2Limit: number }[] };
      const { co2Above } = (await tool("get_history", { deviceId: "CO2A" })).data;
      return [devices[0]?.co2Limit, co2Above];
    };
    const set = (all: number, room: number | null) =>
      inHome((sql) =>
        new Records(sql).setCo2Limits(all, new Map([["R1", { limit: room, notify: true }]])),
      );
    await set(1100, null);
    expect(await used()).toEqual([1100, { ppm: 1100, minutes: 20 }]);
    await set(1100, 1500);
    expect(await used()).toEqual([1500, { ppm: 1500, minutes: 10 }]);
  });

  it("前の版の記録を引き継ぎ、部屋が分かったあとの版で、今の部屋のものにする", async () => {
    await inHome((sql) => {
      for (const table of ["hourly", "samples", "devices", "rooms"])
        sql.exec(`DROP TABLE ${table}`);
      sql.exec("DROP TABLE settings");
      sql.exec(RECORD_TABLES);
      sql.exec(
        "INSERT INTO devices (id, name, type, cloud) VALUES ('CO2A', 'x', 'MeterPro(CO2)', 1)",
      );
      sql.exec("INSERT INTO samples VALUES ('CO2A', ?, 20, 40, 700, 'poll')", NOW - HOUR);
      sql.exec("INSERT INTO hourly VALUES ('CO2A', 'co2', ?, 700, 900, 1600, 2)", NOW - HOUR);
      sql.exec(ROOM_TABLES);
      // 部屋が分かったあとの、同じ 1 時間の記録
      sql.exec("INSERT INTO rooms VALUES ('R1', '寝室')");
      sql.exec("UPDATE devices SET room_id = 'R1'");
      sql.exec("INSERT INTO hourly VALUES ('CO2A', 'co2', ?, 'R1', 600, 600, 600, 1)", NOW - HOUR);
      sql.exec(CO2_LIMIT_AND_ROOM_BACKFILL);
      expect(sql.exec("SELECT room_id, min, max, sum, count FROM hourly").toArray()).toEqual([
        { room_id: "R1", min: 600, max: 900, sum: 2200, count: 3 },
      ]);
      const records = new Records(sql);
      const range = { from: NOW - 2 * HOUR, to: NOW, bucketMs: HOUR };
      expect(records.history("CO2A", { ...range, raw: true }).summary.co2?.max).toBe(700);
      expect(records.stays("CO2A", { ...range, raw: true })).toEqual([
        { since: NOW - HOUR, room: "寝室" },
      ]);
    });
  });

  it("get_history: 知らない機器と、おかしな期間は断る", async () => {
    const { tool } = await withSamples([]);
    expect((await tool("get_history", { deviceId: "HUB1" })).isError).toBe(true);
    const since = new Date(NOW + HOUR).toISOString();
    expect((await tool("get_history", { deviceId: "CO2A", since })).isError).toBe(true);
  });

  it("つないだものと、名乗った内容が画面に出て、取り消すと使えなくなる", async () => {
    const { cookie, tool } = await withSamples([[1, 20, 500]]);
    stubSwitchBot({ "/v1.1/devices": { statusCode: 100, body: { deviceList: [] } } });
    const fresh = await sessionOf(await login(PASSWORD));
    const html = await (await call("/", { headers: { cookie: fresh } })).text();
    expect(cookie).not.toBe("");
    expect(html).toContain("Test &lt;Agent&gt;");
    expect(html).toContain("test-client 1.2.3");
    const id = /name="id" value="([^"]+)"/.exec(html)?.[1] as string;
    await post("/clients/revoke", new URLSearchParams({ id }).toString(), {
      cookie: fresh,
      origin: URL_BASE,
    });
    await expect(tool("get_current")).rejects.toThrow();
  });

  it("ほかのサイトのブラウザーからは 403", async () => {
    const headers = { origin: "https://evil.example", authorization: "Bearer x" };
    expect((await post("/mcp", "{}", headers)).status).toBe(403);
  });

  it("推移は、どの長さの期間でも 48 点までに収まる", () => {
    for (const hours of [1, 24, 48, 7 * 24, 90 * 24, 400 * 24]) {
      const bucket = bucketFor(hours * HOUR, hours > 48 ? 60 : 10);
      expect(Math.ceil((hours * HOUR) / bucket) + 1).toBeLessThanOrEqual(48);
    }
  });
});
