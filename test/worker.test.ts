import { reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isQuiet, notifyRequest, type OptionalKind, updateAlerts } from "../src/alerts";
import { readConfig } from "../src/config";
import { Records } from "../src/records";
import { signedHeaders } from "../src/switchbot";
import { parseEvent, webhookPath } from "../src/webhook";
import {
  call,
  DEVICES,
  login,
  newIp,
  PASSWORD,
  sessionOf,
  stubSwitchBot,
  URL_BASE,
} from "./helpers";

afterEach(async () => {
  await reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("入口", () => {
  it("/healthz は ok、知らないパスとメソッドは 404", async () => {
    expect(await (await call("/healthz")).text()).toMatch(/^ok/);
    expect((await call("/nothing")).status).toBe(404);
    expect((await call("/login")).status).toBe(404);
  });

  it("大きな本文は断る", async () => {
    const body = "x".repeat(20_001);
    const response = await call("/login", {
      method: "POST",
      body,
      headers: { "content-length": String(body.length), origin: URL_BASE },
    });
    expect(response.status).toBe(413);
  });
});

describe("ログイン", () => {
  it("ログインしていなければ、機器を読まずにログインの画面を出す", async () => {
    const mock = stubSwitchBot({});
    expect(await (await call("/")).text()).toContain('action="/login"');
    expect(mock).not.toHaveBeenCalled();
  });

  it("ほかのサイトから送られたものは断る", async () => {
    expect((await login(PASSWORD, { origin: "https://evil.example" })).status).toBe(403);
  });

  it("違うパスワードが 10 回続いたら、正しくても止める。ほかの送り元は止めない", async () => {
    const ip = newIp();
    for (let i = 0; i < 10; i++) expect((await login("wrong", { ip })).status).toBe(401);
    expect((await login(PASSWORD, { ip })).status).toBe(429);
    expect((await login(PASSWORD)).status).toBe(303);
  });

  it("書き換えたクッキーと、期限の切れたクッキーは通さない", async () => {
    stubSwitchBot({ "/v1.1/devices": { statusCode: 100, body: { deviceList: [] } } });
    const cookie = await sessionOf(await login(PASSWORD));
    const [name, value] = cookie.split("=") as [string, string];
    const [expiresAt, signature] = value.split(".") as [string, string];
    const forged = `${name}=${Number(expiresAt) + 1}.${signature}`;
    const showsLogin = async (c: string) =>
      (await (await call("/", { headers: { cookie: c } })).text()).includes('action="/login"');
    expect(await showsLogin(cookie)).toBe(false);
    expect(await showsLogin(forged)).toBe(true);
    vi.useFakeTimers({ now: Number(expiresAt) + 1, toFake: ["Date"] });
    expect(await showsLogin(cookie)).toBe(true);
  });
});

describe("機器の一覧", () => {
  it("クラウドサービスが有効なセンサーだけ今の値を読み、名前はエスケープする", async () => {
    const mock = stubSwitchBot({
      "/v1.1/devices": { statusCode: 100, body: { deviceList: DEVICES } },
      "/v1.1/devices/CO2A/status": {
        statusCode: 100,
        body: { temperature: 22.5, humidity: 41, CO2: 1203, battery: 100 },
      },
    });
    const cookie = await sessionOf(await login(PASSWORD));
    const html = await (await call("/", { headers: { cookie } })).text();
    expect(html).toContain("22.5 ℃ / 41 % / CO2 1203 ppm / 電池 100 %");
    expect(html).toContain("寝室&lt;b&gt;");
    expect(html).toContain("クラウドサービスが無効");
    expect(html).toContain("2 階&lt;i&gt;");
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("SwitchBot の失敗は、画面で伝える", async () => {
    const cookie = await sessionOf(await login(PASSWORD));
    stubSwitchBot({ "/v1.1/devices": { statusCode: 190, body: {} } });
    expect(await (await call("/", { headers: { cookie } })).text()).toContain("statusCode 190");
  });
});

describe("設定と署名", () => {
  it("足りないもの、例のままのもの、短いパスワードを挙げ、値は出さない", () => {
    expect(readConfig(env)).toMatchObject({ adminPassword: PASSWORD });
    expect(readConfig({ SWITCHBOT_TOKEN: "<トークン>", ADMIN_PASSWORD: "x" })).toEqual({
      problems: ["SWITCHBOT_TOKEN が例のまま", "SWITCHBOT_SECRET がない"],
    });
    const short = readConfig({ SWITCHBOT_TOKEN: "t", SWITCHBOT_SECRET: "s", ADMIN_PASSWORD: "hi" });
    expect(JSON.stringify(short)).toContain("短い");
    expect(JSON.stringify(short)).not.toContain("hi");
  });

  it("署名は token + t + nonce の HMAC-SHA256 (base64)", () => {
    expect(signedHeaders({ token: "T", secret: "S" }, 1661927531000, "N")).toEqual({
      authorization: "T",
      t: "1661927531000",
      nonce: "N",
      sign: createHmac("sha256", "S").update("T1661927531000N").digest("base64"),
    });
  });
});

describe("記録", () => {
  const HOOK = webhookPath("test-secret");
  const MINUTE = 60_000;
  // 時の変わり目をまたがないよう、時刻を決めておく。alarm は本物の時計で動くので、過ぎない日にする
  const T0 = Date.UTC(2099, 11, 24, 3, 0, 0);
  const OK = { statusCode: 100, body: {} };
  const status = (co2: number) => ({
    statusCode: 100,
    body: { temperature: 20, humidity: 40, CO2: co2 },
  });

  function stubHome(options: { urls?: unknown; co2?: number } = {}) {
    return stubSwitchBot({
      "/v1.1/devices": { statusCode: 100, body: { deviceList: DEVICES } },
      "/v1.1/devices/CO2A/status": status(options.co2 ?? 800),
      "/v1.1/webhook/queryWebhook": options.urls ?? { statusCode: 100, body: { urls: [] } },
      "/v1.1/webhook/setupWebhook": OK,
      "/v1.1/webhook/deleteWebhook": OK,
    });
  }

  const at = (now: number) => vi.useFakeTimers({ now, toFake: ["Date"] });
  const paths = (mock: ReturnType<typeof stubSwitchBot>) =>
    mock.mock.calls.map(([input]) => new URL(String(input)).pathname);

  async function press(path: string, cookie: string) {
    const response = await call(path, {
      method: "POST",
      headers: { cookie, origin: URL_BASE, "content-length": "0" },
    });
    expect(response.status).toBe(303);
  }

  function send(context: Record<string, unknown>, path = HOOK) {
    return call(path, {
      method: "POST",
      body: JSON.stringify({ eventType: "changeReport", eventVersion: "1", context }),
    });
  }

  const home = () => env.HOME.getByName("home");
  const rows = (sql: string) =>
    runInDurableObject(home(), (_, state) => state.storage.sql.exec(sql).toArray());

  const ROOMS =
    "SELECT devices.id, rooms.name AS room, cloud FROM devices LEFT JOIN rooms ON rooms.id = room_id ORDER BY 1";

  it("ログインしていなければ始められない", async () => {
    const mock = stubHome();
    await call("/recording/start", {
      method: "POST",
      headers: { origin: URL_BASE, "content-length": "0" },
    });
    expect(mock).not.toHaveBeenCalled();
    expect(await runDurableObjectAlarm(home())).toBe(false);
  });

  it("始めると値を残して Webhook を登録し、届いた値を 1 分に 1 件残して 1 時間ごとにまとめる", async () => {
    at(T0);
    const mock = stubHome();
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    const setup = mock.mock.calls.findIndex(([url]) => String(url).endsWith("/setupWebhook"));
    const init = (mock.mock.calls[setup] as unknown[])[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      action: "setupWebhook",
      url: URL_BASE + HOOK,
      deviceList: "ALL",
    });

    at(T0 + 2 * MINUTE);
    // MAC は区切りや大文字小文字が違っても引ける
    expect(
      (await send({ deviceMac: "co:2a", temperature: 22, humidity: 50, CO2: 1000 })).status,
    ).toBe(200);
    at(T0 + 2 * MINUTE + 30_000);
    await send({ deviceMac: "CO2A", temperature: 99, humidity: 99, CO2: 5000 });
    at(T0 + 3 * MINUTE);
    await send({ deviceMac: "CO2A", temperature: 500, humidity: 50, CO2: 0 });
    await send({ deviceMac: "UNKNOWN", temperature: 1, humidity: 1 });

    expect(await rows("SELECT at, temperature, humidity, co2, source FROM samples")).toEqual([
      { at: T0, temperature: 20, humidity: 40, co2: 800, source: "poll" },
      { at: T0 + 2 * MINUTE, temperature: 22, humidity: 50, co2: 1000, source: "webhook" },
      { at: T0 + 3 * MINUTE, temperature: null, humidity: 50, co2: null, source: "webhook" },
    ]);
    expect(
      await rows("SELECT metric, hour, min, max, sum, count FROM hourly ORDER BY metric"),
    ).toEqual([
      { metric: "co2", hour: T0, min: 800, max: 1000, sum: 1800, count: 2 },
      { metric: "humidity", hour: T0, min: 40, max: 50, sum: 140, count: 3 },
      { metric: "temperature", hour: T0, min: 20, max: 22, sum: 42, count: 2 },
    ]);
    const html = await (await call("/", { headers: { cookie } })).text();
    expect(html).toContain("登録済み");
    expect(html).toContain("3 件、最後は1 分以内");
  });

  it("部屋を一覧から取り、画面を開けば変えた部屋も残す。部屋がなければ null", async () => {
    const mock = stubHome();
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    const list = mock.mock.calls.findIndex(([url]) => String(url).endsWith("/devices"));
    const init = (mock.mock.calls[list] as unknown[])[1] as RequestInit;
    expect(new Headers(init.headers).get("src")).toBe("OpenClaw");
    const stored = () => rows(ROOMS);
    expect(await stored()).toEqual([
      { id: "CO2A", room: "2 階<i>", cloud: 1 },
      { id: "HUB1", room: null, cloud: 1 },
      { id: "MTR1", room: null, cloud: 0 },
    ]);
    stubSwitchBot({
      "/v1.1/devices": {
        statusCode: 100,
        body: { deviceList: [{ ...DEVICES[0], roomName: "書斎" }] },
      },
    });
    await call("/", { headers: { cookie } });
    expect((await stored())[0]).toEqual({ id: "CO2A", room: "書斎", cloud: 1 });
  });

  it("alarm のたびに、部屋の変更、足した機器、消した機器に追従する。一覧が引けなければ前のまま", async () => {
    at(T0);
    stubHome();
    await press("/recording/start", await sessionOf(await login(PASSWORD)));
    const stored = () => rows(ROOMS);
    const alarmWith = async (minutes: number, list: unknown) => {
      at(T0 + minutes * MINUTE);
      stubSwitchBot({
        "/v1.1/devices": list,
        "/v1.1/devices/CO2A/status": status(700),
        "/v1.1/devices/NEW1/status": status(500),
      });
      expect(await runDurableObjectAlarm(home())).toBe(true);
    };
    const added = { ...DEVICES[0], deviceId: "NEW1", roomID: "R2", roomName: "子供部屋" };
    const list = (deviceList: unknown[]) => ({ statusCode: 100, body: { deviceList } });

    await alarmWith(10, list([{ ...DEVICES[0], roomName: "書斎" }, added]));
    const changed = [
      { id: "CO2A", room: "書斎", cloud: 1 },
      { id: "HUB1", room: null, cloud: 0 },
      { id: "MTR1", room: null, cloud: 0 },
      { id: "NEW1", room: "子供部屋", cloud: 1 },
    ];
    expect(await stored()).toEqual(changed);
    expect(await rows("SELECT co2 FROM samples WHERE device_id = 'NEW1'")).toEqual([{ co2: 500 }]);

    await alarmWith(20, { statusCode: 190, body: {} });
    expect(await stored()).toEqual(changed);

    await alarmWith(30, list([added]));
    expect((await stored())[0]).toEqual({ id: "CO2A", room: "書斎", cloud: 0 });
    // 消した機器はもう取りにいかず、前の記録は残る
    expect(await rows("SELECT count(*) AS n FROM samples WHERE device_id = 'CO2A'")).toEqual([
      { n: 3 },
    ]);
  });

  it("CO2 の目安を部屋ごとに決められ、空にすると全体に従う。範囲の外は断る", async () => {
    stubHome();
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    const save = (values: Record<string, string>) => {
      const body = new URLSearchParams(values).toString();
      return call("/co2-limits", {
        method: "POST",
        body,
        headers: { cookie, origin: URL_BASE, "content-length": String(body.length) },
      });
    };
    const limits = () =>
      runInDurableObject(home(), (_, state) => {
        const records = new Records(state.storage.sql);
        const device = records.devices().find(({ id }) => id === "CO2A");
        return [records.co2Limit(), device?.co2_limit];
      });
    expect(await limits()).toEqual([1000, null]);
    expect((await save({ all: "1200", "room:R1": "1500" })).status).toBe(303);
    expect(await limits()).toEqual([1200, 1500]);
    const html = await (await call("/", { headers: { cookie } })).text();
    expect(html).toContain('name="room:R1" type="number" min="500" max="5000" value="1500"');
    for (const bad of [{ all: "" }, { all: "499" }, { all: "1200", "room:R1": "9e9" }]) {
      expect((await save(bad)).status).toBe(400);
    }
    expect(await limits()).toEqual([1200, 1500]);
    await save({ all: "1300", "room:R1": "" });
    expect(await limits()).toEqual([1300, null]);
  });

  it("目安を 10 分続けて超えたら知らせ、100 ppm 下がるまで続け、知らせない時間と切った部屋では知らせない", async () => {
    at(T0);
    stubHome();
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    const page = await (
      await call("/alerts/token", {
        method: "POST",
        headers: { cookie, origin: URL_BASE, "content-length": "0" },
      })
    ).text();
    const token = /sbalert_[\w-]+/.exec(page)?.[0] ?? "";
    const read = (key = token) => call("/alerts", { headers: { authorization: `Bearer ${key}` } });
    const alerting = async () => {
      const { rooms } = (await (await read()).json()) as { rooms: { alert: boolean }[] };
      return rooms.map(({ alert }) => alert);
    };
    const co2At = async (minutes: number, co2: number) => {
      at(T0 + minutes * MINUTE);
      await send({ deviceMac: "CO2A", CO2: co2 });
    };
    const save = async (values: Record<string, string>) => {
      const body = new URLSearchParams({ all: "1000", "room:R1": "", ...values }).toString();
      return call("/co2-limits", {
        method: "POST",
        body,
        headers: { cookie, origin: URL_BASE, "content-length": String(body.length) },
      });
    };

    expect((await call("/alerts")).status).toBe(401);
    expect((await read("sbalert_x")).status).toBe(401);

    await co2At(1, 1100);
    expect(await alerting()).toEqual([false]);
    await co2At(5, 990);
    await co2At(6, 1200);
    await co2At(15, 1200);
    expect(await alerting()).toEqual([false]);
    at(T0 + 16 * MINUTE);
    expect(await (await read()).json()).toEqual({
      rooms: [
        {
          room: "2 階<i>",
          co2: 1200,
          limit: 1000,
          alert: true,
          event: `high-${T0 + 16 * MINUTE}`,
          message: "2 階<i>の二酸化炭素が 1200 ppm です。換気してください。",
        },
      ],
    });
    await co2At(17, 950);
    expect(await alerting()).toEqual([true]);

    // T0 は日本時間の 12:00
    const on = { "notify:R1": "on" };
    expect((await save({ ...on, quiet_from: "12:00", quiet_to: "13:00" })).status).toBe(303);
    await co2At(18, 1200);
    at(T0 + 30 * MINUTE);
    expect(await alerting()).toEqual([false]);
    await save({ ...on, quiet_from: "", quiet_to: "" });
    expect(await alerting()).toEqual([true]);
    await save({ quiet_from: "", quiet_to: "" });
    expect(await alerting()).toEqual([false]);
    expect((await save({ ...on, quiet_from: "12:00", quiet_to: "" })).status).toBe(400);

    // 目安を上げれば止まる。記録が途切れても止まる
    await save({ ...on, quiet_from: "", quiet_to: "", "room:R1": "1500" });
    expect(await alerting()).toEqual([false]);
    await save({ ...on, quiet_from: "", quiet_to: "" });
    at(T0 + 45 * MINUTE);
    expect(await alerting()).toEqual([true]);
    at(T0 + 49 * MINUTE);
    expect(await alerting()).toEqual([false]);
  });

  it("送り先がなければ送らず、決めれば 1 度だけ送り、失敗したら次に送り直す。URL は画面に出さない", async () => {
    at(T0);
    const mock = stubHome();
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    const url = "https://discord.com/api/webhooks/1/secret-part";
    const setUrl = (value: string) => {
      const body = new URLSearchParams({ url: value }).toString();
      return call("/notify", {
        method: "POST",
        body,
        headers: { cookie, origin: URL_BASE, "content-length": String(body.length) },
      });
    };
    const co2At = async (minutes: number, co2: number) => {
      at(T0 + minutes * MINUTE);
      await send({ deviceMac: "CO2A", CO2: co2 });
    };
    let status = 204;
    const sent: string[] = [];
    const passThrough = mock.getMockImplementation() as (input: string) => Promise<Response>;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input !== url) return passThrough(input);
      sent.push(String(init?.body));
      return new Response(null, { status });
    });

    await co2At(1, 1200);
    await co2At(12, 1210);
    expect(sent).toEqual([]);

    expect((await setUrl("http://example.com/x")).status).toBe(400);
    expect((await setUrl(url)).status).toBe(303);
    const html = await (await call("/", { headers: { cookie } })).text();
    expect(html).toContain("discord.com");
    expect(html).not.toContain("secret-part");

    status = 500;
    await co2At(13, 1220);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    status = 204;
    await co2At(14, 1230);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(JSON.parse(sent[1] as string)).toEqual({
      content: "2 階<i>の二酸化炭素が 1230 ppm です。換気してください。",
    });
    await co2At(15, 1300);
    await runDurableObjectAlarm(home());
    expect(sent).toHaveLength(2);

    // 下がったら送り、もう一度超えれば、また送る
    await co2At(20, 660);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toContain("660 ppm まで下がりました");
    await co2At(21, 1100);
    await co2At(32, 1100);
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    expect(sent[3]).toContain("1100 ppm です。換気してください");
  });

  it("部屋を決めていない機器も知らせ、同じ部屋に何台もあれば 1 度だけにする", async () => {
    const result = await runInDurableObject(home(), (_, state) => {
      const records = new Records(state.storage.sql);
      records.setSetting("recording", "on");
      const device = { type: "MeterPro(CO2)", cloud: true };
      records.saveDevices([
        { ...device, id: "A", name: "机の上", room: null, roomId: "" },
        { ...device, id: "B", name: "棚", room: "居間", roomId: "R9" },
        { ...device, id: "C", name: "窓", room: "居間", roomId: "R9" },
      ]);
      const put = (minutes: number, values: Record<string, number>) => {
        for (const [id, co2] of Object.entries(values)) {
          records.addSample(id, { co2 }, T0 + minutes * MINUTE, "webhook");
        }
      };
      const pending = (minutes: number) =>
        updateAlerts(records, T0 + minutes * MINUTE)
          .filter(({ event }) => event?.sent === false)
          .map(({ key, room, co2 }) => ({ key, room, co2 }));
      put(0, { A: 1100, B: 1200, C: 900 });
      put(5, { C: 1500 });
      put(12, { A: 1100, B: 1200 });
      const first = pending(12);
      for (const { key } of first) records.markSent(key, "high", true);
      // あとから同じ部屋の別の 1 台も超えたが、もう知らせてある
      put(20, { A: 1150, B: 1250, C: 1600 });
      return { first, second: pending(20) };
    });
    expect(result).toEqual({
      first: [
        { key: "A", room: "机の上", co2: 1100 },
        { key: "R9", room: "居間", co2: 1200 },
      ],
      second: [],
    });
  });

  /** 1 台の値を順に入れ、その時刻に新しく出た知らせを [分, 段階] で返す。null は値が届かないとき */
  const play = (
    steps: [number, number | null][],
    kinds?: OptionalKind[],
    { limit = 1000, close = null }: { limit?: number; close?: number | null } = {},
  ) =>
    runInDurableObject(home(), (_, state) => {
      const records = new Records(state.storage.sql);
      records.setSetting("recording", "on");
      if (kinds !== undefined) records.setAlertKinds(kinds);
      records.setSetting("co2_limit", String(limit));
      records.setCloseLevel(close);
      records.saveDevices([
        { id: "A", name: "机", room: "居間", roomId: "R9", type: "MeterPro(CO2)", cloud: true },
      ]);
      const seen = new Set<string>();
      const events: [number, string][] = [];
      for (const [minutes, co2] of steps) {
        const now = T0 + minutes * MINUTE;
        if (co2 !== null) records.addSample("A", { co2 }, now, "webhook");
        const event = updateAlerts(records, now)[0]?.event;
        if (event == null || seen.has(event.id)) continue;
        seen.add(event.id);
        events.push([minutes, event.kind]);
      }
      return events;
    });

  it("状態で内容を変え、同じ段階は、下がるまで繰り返さない", async () => {
    const steps: [number, number][] = [
      [0, 1500],
      [10, 1600],
      [20, 2100],
      [25, 1700],
      [30, 2200],
      [45, 2190],
      [50, 2180],
      [70, 2300],
      [90, 2300],
      [95, 660],
      [100, 1500],
      [105, 1500],
      [111, 1500],
    ];
    expect(await play(steps)).toEqual([
      [10, "high"],
      [20, "very_high"],
      [50, "still_high"],
      [95, "cleared"],
      [111, "high"],
    ]);
    await reset();
    expect(await play(steps, [])).toEqual([
      [10, "high"],
      [111, "high"],
    ]);
  });

  it("はじめからかなり高ければ、そう知らせ、少し下がっても「高い」を重ねない", async () => {
    expect(
      await play([
        [0, 2500],
        [10, 2500],
        [15, 1500],
        [20, 2500],
      ]),
    ).toEqual([[10, "very_high"]]);
  });

  it("下がっている途中なら「まだ高い」は知らせず、止まったら知らせる", async () => {
    expect(
      await play([
        [0, 1900],
        [10, 1900],
        [25, 1800],
        [40, 1600],
        [50, 1550],
        [60, 1540],
        [70, 1535],
      ]),
    ).toEqual([
      [10, "high"],
      [70, "still_high"],
    ]);
  });

  it("目安を下回っただけでは「閉めてよい」とせず、閉めてもしばらくもつ値まで待つ。値は決められる", async () => {
    const steps: [number, number][] = [
      [0, 1800],
      [10, 1800],
      [20, 1500],
      [30, 1390],
      [40, 1200],
      [50, 1050],
      [60, 1000],
    ];
    const at1500 = (close: number | null) => play(steps, undefined, { limit: 1500, close });
    expect(await at1500(null)).toEqual([
      [10, "high"],
      [60, "cleared"],
    ]);
    await reset();
    expect(await at1500(1200)).toEqual([
      [10, "high"],
      [40, "cleared"],
    ]);
    await reset();
    // 目安より高い値を決めても、目安を下回るまでは言わない
    expect(await at1500(3000)).toEqual([
      [10, "high"],
      [30, "cleared"],
    ]);
  });

  it("閉めてよい値まで下がらずに止まったら、1 度だけそう知らせる", async () => {
    expect(
      await play(
        [
          [0, 1800],
          [10, 1800],
          [20, 1390],
          [30, 1250],
          [40, 1160],
          [50, 1150],
          [60, 1145],
          [70, 1145],
          [80, 1140],
          [90, 990],
        ],
        undefined,
        { limit: 1500 },
      ),
    ).toEqual([
      [10, "high"],
      [60, "settled"],
    ]);
  });

  it("下回ったあとに上がり始めたら、もう閉めたとみなし、また超えたらはじめから知らせる", async () => {
    expect(
      await play(
        [
          [0, 1800],
          [10, 1800],
          [20, 1390],
          [30, 1300],
          [40, 1360],
          [60, 1360],
          [70, 1550],
          [81, 1600],
        ],
        undefined,
        { limit: 1500 },
      ),
    ).toEqual([
      [10, "high"],
      [81, "high"],
    ]);
  });

  it("記録が途切れても「下がった」とはせず、古くなった「下がった」は使わない", async () => {
    expect(
      await play([
        [0, 1500],
        [10, 1500],
        [45, null],
        [50, 1100],
        [55, 660],
      ]),
    ).toEqual([
      [10, "high"],
      [55, "cleared"],
    ]);
    const after = await runInDurableObject(home(), (_, state) => {
      const records = new Records(state.storage.sql);
      return [70, 71].map((m) => updateAlerts(records, T0 + m * MINUTE)[0]?.event?.kind ?? null);
    });
    expect(after).toEqual(["cleared", null]);
  });

  it("目安を上げて超えなくなっても、知らせない時間に下がっても、「下がった」とは知らせない", async () => {
    const result = await runInDurableObject(home(), (_, state) => {
      const records = new Records(state.storage.sql);
      records.setSetting("recording", "on");
      records.saveDevices([
        { id: "A", name: "机", room: "居間", roomId: "R9", type: "MeterPro(CO2)", cloud: true },
      ]);
      const kindAt = (minutes: number, co2?: number) => {
        const now = T0 + minutes * MINUTE;
        if (co2 !== undefined) records.addSample("A", { co2 }, now, "webhook");
        return updateAlerts(records, now)[0]?.event?.kind ?? null;
      };
      const kinds = [kindAt(0, 1500), kindAt(10, 1500)];
      records.setCo2Limits(1600, new Map());
      kinds.push(kindAt(11));
      records.setCo2Limits(1000, new Map());
      kinds.push(kindAt(21, 1500));
      records.setQuietHours({ from: "12:00", to: "13:00" });
      kinds.push(kindAt(22), kindAt(30, 800));
      records.setQuietHours(null);
      kinds.push(kindAt(31));
      return kinds;
    });
    expect(result).toEqual([null, "high", null, "high", null, null, null]);
  });

  it("使う段階を、設定の画面で決められる。はじめはすべて使う", async () => {
    at(T0);
    stubHome();
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    const checked = async () => {
      const html = await (await call("/", { headers: { cookie } })).text();
      return [...html.matchAll(/name="kind:(\w+)" checked/g)].map(([, kind]) => kind);
    };
    expect(await checked()).toEqual(["very_high", "still_high", "cleared"]);
    const save = async (values: Record<string, string>) => {
      const body = new URLSearchParams({ all: "1000", ...values }).toString();
      const headers = { cookie, origin: URL_BASE, "content-length": String(body.length) };
      return (await call("/co2-limits", { method: "POST", body, headers })).status;
    };
    expect(await save({ "kind:cleared": "on", close: "800" })).toBe(303);
    expect(await checked()).toEqual(["cleared"]);
    const closeLevel = () =>
      runInDurableObject(home(), (_, state) => new Records(state.storage.sql).closeLevel());
    expect(await closeLevel()).toBe(800);
    expect(await save({ close: "10" })).toBe(400);
    expect(await save({ close: "" })).toBe(303);
    expect(await closeLevel()).toBeUndefined();
  });

  it("送り方は、送り先の URL から見分ける", () => {
    expect(notifyRequest("https://ntfy.sh/topic", "本文").body).toBe("本文");
    expect(notifyRequest("https://hooks.slack.com/services/x", "本文").body).toBe(
      '{"text":"本文"}',
    );
  });

  it("知らせない時間は、日をまたいでも数えられる", () => {
    const jst = (time: string) => Date.parse(`2026-12-24T${time}:00+09:00`);
    const night = { from: "22:00", to: "07:00" };
    expect(
      ["21:59", "22:00", "03:00", "06:59", "07:00"].map((t) => isQuiet(night, jst(t))),
    ).toEqual([false, true, true, true, false]);
    expect(isQuiet(null, jst("03:00"))).toBe(false);
  });

  it("Webhook のパスが違えば 404、形が違えば 400", async () => {
    expect((await send({ deviceMac: "CO2A" }, `${HOOK}x`)).status).toBe(404);
    expect((await call(HOOK, { method: "POST", body: "{" })).status).toBe(400);
    expect((await call(HOOK, { method: "POST", body: "null" })).status).toBe(400);
  });

  it("alarm は、新しい記録のない機器だけを取りにいき、次の alarm を決める", async () => {
    at(T0);
    const mock = stubHome();
    await press("/recording/start", await sessionOf(await login(PASSWORD)));
    at(T0 + 9 * MINUTE);
    await send({ deviceMac: "CO2A", temperature: 21, humidity: 41, CO2: 900 });
    mock.mockClear();
    at(T0 + 10 * MINUTE);
    expect(await runDurableObjectAlarm(home())).toBe(true);
    expect(paths(mock)).toEqual(["/v1.1/devices"]);
    mock.mockClear();
    at(T0 + 20 * MINUTE);
    expect(await runDurableObjectAlarm(home())).toBe(true);
    expect(paths(mock)).toEqual(["/v1.1/devices", "/v1.1/devices/CO2A/status"]);
    expect(await rows("SELECT count(*) AS n FROM samples")).toEqual([{ n: 3 }]);
  });

  it("日に 1 度、90 日より古い値を消す。まとめは残す", async () => {
    at(T0);
    stubHome();
    await press("/recording/start", await sessionOf(await login(PASSWORD)));
    at(T0 + 91 * 24 * 60 * MINUTE);
    await runDurableObjectAlarm(home());
    expect(await rows(`SELECT count(*) AS n FROM samples WHERE at = ${T0}`)).toEqual([{ n: 0 }]);
    expect(await rows("SELECT count(*) AS n FROM hourly WHERE metric = 'co2'")).toEqual([{ n: 2 }]);
  });

  it.each([
    [
      "ほかの URL がある",
      { statusCode: 100, body: { urls: ["https://other.example/hook"] } },
      "other.example",
    ],
    ["確かめられない", { statusCode: 190, body: {}, message: "odd" }, "odd"],
  ])("Webhook の登録: %s なら上書きせず、記録は始める。押せば登録する", async (_, urls, note) => {
    const mock = stubHome({ urls });
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    expect(paths(mock)).not.toContain("/v1.1/webhook/setupWebhook");
    expect(await rows("SELECT count(*) AS n FROM samples")).toEqual([{ n: 1 }]);
    expect(await (await call("/", { headers: { cookie } })).text()).toContain(note);
    await press("/webhook/register", cookie);
    expect(paths(mock)).toContain("/v1.1/webhook/setupWebhook");
    expect(await (await call("/", { headers: { cookie } })).text()).toContain("登録済み");
  });

  it("止めると、Webhook を消し、届いても残さず、alarm も止まる", async () => {
    const mock = stubHome();
    const cookie = await sessionOf(await login(PASSWORD));
    await press("/recording/start", cookie);
    await press("/recording/stop", cookie);
    expect(paths(mock)).toContain("/v1.1/webhook/deleteWebhook");
    expect(await runDurableObjectAlarm(home())).toBe(false);
    await send({ deviceMac: "CO2A", temperature: 21, humidity: 41, CO2: 900 });
    expect(await rows("SELECT webhook_count FROM devices WHERE id = 'CO2A'")).toEqual([
      { webhook_count: 0 },
    ]);
  });

  it("華氏は摂氏に直す", () => {
    const body = JSON.stringify({
      context: { deviceMac: "A", temperature: 72.5, scale: "FAHRENHEIT" },
    });
    expect(parseEvent(body)?.reading.temperature).toBe(22.5);
  });
});
