import { DurableObject } from "cloudflare:workers";
import {
  isAlertToken,
  issueAlertToken,
  OPTIONAL_KINDS,
  sendNotification,
  updateAlerts,
} from "./alerts";
import { type Config, type Env, readConfig } from "./config";
import {
  alertTokenPage,
  type DeviceRow,
  errorPage,
  homePage,
  loginPage,
  messagePage,
  problemsPage,
  type WebhookState,
} from "./html";
import { handleMcp } from "./mcp";
import {
  authenticate,
  expireOAuth,
  handleOAuth,
  isAuthorizePath,
  isOAuthPath,
  listGrants,
  noteClient,
  OAUTH_TABLES,
  revokeGrant,
  unauthorized,
} from "./oauth";
import {
  ALERT_BELOW_COLUMN,
  ALERT_COLUMNS,
  CO2_LIMIT_AND_ROOM_BACKFILL,
  CO2_LIMIT_RANGE,
  RECORD_TABLES,
  Records,
  ROOM_ALERTS_TABLE,
  ROOM_TABLES,
} from "./records";
import { CLEAR_COOKIE, hasSession, passwordMatches, sessionCookie } from "./session";
import {
  type Credentials,
  type Device,
  deleteWebhook,
  isSensor,
  listDevices,
  readSensor,
  SwitchBotError,
  setupWebhook,
  webhookUrls,
} from "./switchbot";
import { isWebhookPath, parseEvent, webhookPath } from "./webhook";

/*
 * 1 つの世帯のすべてを持つ Durable Object (docs/design.md の「すべてを 1 つの Durable Object に置く」)。
 */

/** 表の版。後ろに足すだけにし、出したものは書き換えない */
const MIGRATIONS = [
  `CREATE TABLE login_failures (ip TEXT NOT NULL, at INTEGER NOT NULL);
   CREATE INDEX login_failures_ip ON login_failures (ip, at);`,
  RECORD_TABLES,
  OAUTH_TABLES,
  ROOM_TABLES,
  CO2_LIMIT_AND_ROOM_BACKFILL,
  ALERT_COLUMNS,
  ROOM_ALERTS_TABLE,
  ALERT_BELOW_COLUMN,
];

const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
/** 1 回の表示で今の値を読む機器の数。無料プランでは、1 回のリクエストから外へ 50 回まで */
const MAX_READINGS = 20;

const POLL_INTERVAL_MS = 10 * 60 * 1000;
/** これより新しい記録があれば、取りにいかない (alarm の少しのずれで 1 回飛ばさないよう、間隔より短くする) */
const FRESH_MS = POLL_INTERVAL_MS - 90 * 1000;
const DAILY_MS = 24 * 60 * 60 * 1000;
const MAX_WEBHOOK_CHARS = 10_000;

function redirectHome(cookie?: string, location = "/"): Response {
  const headers = new Headers({ location });
  if (cookie !== undefined) headers.set("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

function bearerToken(request: Request): string | undefined {
  return /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "")?.[1];
}

function credentialsOf(config: Config): Credentials {
  return { token: config.switchbotToken, secret: config.switchbotSecret };
}

function describe(error: unknown): string {
  if (error instanceof SwitchBotError) return error.message;
  console.error("SwitchBot を読めなかった", error);
  return "SwitchBot につながらない";
}

export class Home extends DurableObject<Env> {
  readonly #sql: SqlStorage;
  readonly #records: Records;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    this.#records = new Records(this.#sql);
    ctx.blockConcurrencyWhile(async () => this.#migrate());
  }

  #migrate() {
    this.#sql.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    const row = this.#sql.exec<{ version: number }>("SELECT version FROM schema_version").toArray();
    const current = row[0]?.version ?? 0;
    if (current >= MIGRATIONS.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const migration of MIGRATIONS.slice(current)) this.#sql.exec(migration);
      this.#sql.exec("DELETE FROM schema_version");
      this.#sql.exec("INSERT INTO schema_version (version) VALUES (?)", MIGRATIONS.length);
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname, origin } = new URL(request.url);
    if (pathname === "/healthz") {
      this.#sql.exec("SELECT 1");
      return new Response(`ok ${this.env.VERSION?.id ?? ""}`.trim());
    }
    const config = readConfig(this.env);
    if ("problems" in config) return problemsPage(config.problems);

    if (isWebhookPath(pathname)) return this.#webhook(await request.text());
    if (pathname === "/mcp") return this.#mcp(request, origin);
    if (pathname === "/alerts") {
      if (!isAlertToken(this.#records, bearerToken(request))) {
        return new Response(null, { status: 401 });
      }
      return Response.json(
        {
          rooms: updateAlerts(this.#records, Date.now()).map(
            ({ room, co2, limit, alert, event }) => ({
              room,
              co2,
              limit,
              alert,
              event: event?.id ?? "",
              message: event?.message ?? "",
            }),
          ),
        },
        { headers: { "cache-control": "no-store" } },
      );
    }

    const now = Date.now();
    const loggedIn = hasSession(config.adminPassword, request.headers.get("cookie"), now);
    if (isOAuthPath(pathname)) {
      const body = request.method === "POST" ? await request.text() : "";
      return handleOAuth({ sql: this.#sql, origin, now }, request, body, loggedIn);
    }

    if (request.method === "POST") {
      // ほかのサイトのフォームから送らせない
      if (request.headers.get("origin") !== origin) return new Response(null, { status: 403 });
      if (pathname === "/login") return this.#login(request, config);
      if (pathname === "/logout") return redirectHome(CLEAR_COOKIE);
    }
    if (!loggedIn) return loginPage();
    const credentials = credentialsOf(config);
    const webhookUrl = origin + webhookPath(config.switchbotSecret);
    switch (pathname) {
      case "/recording/start":
        await this.#startRecording(credentials, webhookUrl);
        return redirectHome();
      case "/recording/stop":
        await this.#stopRecording(credentials);
        return redirectHome();
      case "/webhook/register":
        await this.#registerWebhook(credentials, webhookUrl);
        return redirectHome();
      case "/co2-limits":
        return this.#saveCo2Limits(new URLSearchParams(await request.text()));
      case "/alerts/token/delete":
        this.#records.deleteSetting("alert_token");
        return redirectHome();
      case "/notify":
        return this.#saveNotifyUrl(new URLSearchParams(await request.text()).get("url") ?? "");
      case "/notify/test":
        return this.#testNotify();
      case "/notify/delete":
        this.#records.deleteSetting("notify_url");
        return redirectHome();
      case "/alerts/token":
        return alertTokenPage(`${origin}/alerts`, issueAlertToken(this.#records));
      case "/clients/revoke":
        revokeGrant(this.#sql, new URLSearchParams(await request.text()).get("id") ?? "");
        return redirectHome();
      default:
        return this.#home(credentials, origin);
    }
  }

  async #mcp(request: Request, origin: string): Promise<Response> {
    // ブラウザーから来たものは、このサーバー自身のオリジンからだけ受ける。Origin のないもの (エージェント) は通す
    const from = request.headers.get("origin");
    if (from !== null && from !== origin) return new Response(null, { status: 403 });
    const token = bearerToken(request);
    const auth =
      token === undefined
        ? undefined
        : authenticate({ sql: this.#sql, origin, now: Date.now() }, token);
    if (token === undefined || auth === undefined) {
      return unauthorized(origin, "the token is not valid for this MCP server");
    }
    if (request.method === "POST") {
      const body = await request.clone().text();
      noteClient(this.#sql, auth.clientId, body);
    }
    return handleMcp(this.#records, request, { ...auth, token });
  }

  /** 記録の仕事。機器の一覧を引き直し、値が届いていない機器を取りにいく。日に 1 度は古い値を消す */
  override async alarm(): Promise<void> {
    if (this.#records.setting("recording") !== "on") return;
    // 途中で失敗しても止まらないよう、先に次を決める
    await this.ctx.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);
    const config = readConfig(this.env);
    if ("problems" in config) return;
    await this.#poll(credentialsOf(config));
    await this.#notify();
  }

  /** 知らせの段階を進め、まだ送っていないものを、決めた送り先に送る。送り先がなければ送らない */
  async #notify() {
    const alerts = updateAlerts(this.#records, Date.now());
    const url = this.#records.setting("notify_url");
    if (url === undefined) return;
    await Promise.all(
      alerts.map(async ({ key, event }) => {
        if (event === null || event.sent) return;
        // 送っているあいだに次の値が届いても重ならないよう、先に印を付ける
        this.#records.markSent(key, event.kind, true);
        try {
          await sendNotification(url, event.message);
        } catch (error) {
          this.#records.markSent(key, event.kind, false);
          console.error("知らせを送れなかった", error);
        }
      }),
    );
  }

  #saveNotifyUrl(value: string): Response {
    const url = URL.parse(value.trim());
    if (url === null || url.protocol !== "https:") {
      return errorPage("送り先は https:// で始まる URL にしてください。");
    }
    this.#records.setSetting("notify_url", url.href);
    return redirectHome();
  }

  async #testNotify(): Promise<Response> {
    const url = this.#records.setting("notify_url");
    if (url === undefined) return redirectHome();
    try {
      await sendNotification(url, "switchbot-mcp からの試しの知らせです。");
    } catch (error) {
      console.error("試しの知らせを送れなかった", error);
      return errorPage("送れなかった。送り先の URL を確かめてください。", 502);
    }
    return messagePage("送った", "送り先に届いているか確かめてください。");
  }

  async #poll(credentials: Credentials) {
    const now = Date.now();
    try {
      this.#records.saveDevices(await listDevices(credentials));
    } catch (error) {
      // 前に引いた一覧のまま続ける
      console.error("機器の一覧を引けなかった", describe(error));
    }
    if (now - Number(this.#records.setting("daily_at") ?? 0) >= DAILY_MS) {
      this.#records.prune(now);
      expireOAuth(this.#sql, now);
      this.#records.setSetting("daily_at", String(now));
    }
    const stale = this.#sensors()
      .filter(({ latest }) => latest === undefined || now - latest.at >= FRESH_MS)
      .sort((a, b) => (a.latest?.at ?? 0) - (b.latest?.at ?? 0))
      .slice(0, MAX_READINGS);
    await Promise.all(
      stale.map(async ({ device }) => {
        try {
          const reading = await readSensor(credentials, device.id);
          this.#records.addSample(device.id, reading, Date.now(), "poll");
        } catch (error) {
          console.error("値を取れなかった", describe(error));
        }
      }),
    );
  }

  /** 記録する機器 (クラウドサービスが有効なセンサー) と、最後の記録 */
  #sensors() {
    return this.#records
      .devices()
      .filter((device) => device.cloud === 1 && isSensor(device))
      .map((device) => ({ device, latest: this.#records.latest(device.id) }));
  }

  #webhook(body: string): Response {
    if (body.length > MAX_WEBHOOK_CHARS) return new Response(null, { status: 413 });
    const event = parseEvent(body);
    if (event === undefined) return new Response(null, { status: 400 });
    // 止めているときと知らない機器は、受けたことにして残さない
    if (this.#records.setting("recording") !== "on") return new Response("ok");
    const device = this.#records.findDevice(event.mac);
    if (device === undefined) return new Response("ok");
    const now = Date.now();
    this.#records.noteWebhook(device.id, body, now);
    if (isSensor(device) && this.#records.addSample(device.id, event.reading, now, "webhook")) {
      this.ctx.waitUntil(this.#notify());
    }
    return new Response("ok");
  }

  async #startRecording(credentials: Credentials, webhookUrl: string) {
    this.#records.setSetting("recording", "on");
    this.#records.setSetting("daily_at", "0");
    await this.ctx.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);
    await this.#poll(credentials);
    // ほかで使っている Webhook を壊さないよう、今の登録を確かめられて、空のときだけ自動で登録する
    try {
      const urls = await webhookUrls(credentials);
      if (urls.includes(webhookUrl)) this.#setWebhook({ registered: true }, webhookUrl);
      else if (urls.length === 0) await this.#registerWebhook(credentials, webhookUrl);
      else {
        this.#setWebhook({
          registered: false,
          note: `ほかの Webhook が登録されている: ${urls.map((url) => new URL(url).host).join("、")}`,
        });
      }
    } catch (error) {
      this.#setWebhook({
        registered: false,
        note: `今の Webhook の登録を確かめられなかった: ${describe(error)}`,
      });
    }
  }

  async #registerWebhook(credentials: Credentials, url: string) {
    try {
      await setupWebhook(credentials, url);
      this.#setWebhook({ registered: true }, url);
    } catch (error) {
      this.#setWebhook({
        registered: false,
        note: `Webhook を登録できなかった: ${describe(error)}`,
      });
    }
  }

  async #stopRecording(credentials: Credentials) {
    this.#records.setSetting("recording", "off");
    await this.ctx.storage.deleteAlarm();
    // 登録したときの URL を消す (独自のドメインに変えたあとでも、前のものを消せる)
    const url = this.#records.setting("webhook_url") ?? "";
    if (url !== "") {
      try {
        await deleteWebhook(credentials, url);
      } catch (error) {
        const note = `Webhook の登録を消せなかった (届いても残さない): ${describe(error)}`;
        this.#setWebhook({ registered: false, note }, url);
        return;
      }
    }
    this.#setWebhook({ registered: false });
  }

  #setWebhook(state: WebhookState, url = "") {
    this.#records.setSetting("webhook", JSON.stringify(state));
    this.#records.setSetting("webhook_url", url);
  }

  /** 部屋の欄が空なら、全体の目安に従う */
  #saveCo2Limits(form: URLSearchParams): Response {
    const { min, max } = CO2_LIMIT_RANGE;
    const valid = (value: string) =>
      /^\d{1,5}$/.test(value) && Number(value) >= min && Number(value) <= max;
    const all = form.get("all") ?? "";
    const rooms = [...form].flatMap(([key, value]) =>
      key.startsWith("room:") ? [[key.slice("room:".length), value] as const] : [],
    );
    const close = form.get("close") ?? "";
    if (!valid(all) || ![...rooms.map(([, v]) => v), close].every((v) => v === "" || valid(v))) {
      return errorPage(`CO2 の目安は ${min} から ${max} までの数にしてください。`);
    }
    const [from = "", to = ""] = [form.get("quiet_from"), form.get("quiet_to")].map((v) => v ?? "");
    const time = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (!(from === "" && to === "") && !(time.test(from) && time.test(to))) {
      return errorPage(
        "知らせない時間は、始まりと終わりの両方を入れるか、両方を空にしてください。",
      );
    }
    this.#records.setCo2Limits(
      Number(all),
      new Map(
        rooms.map(([id, value]) => [
          id,
          { limit: value === "" ? null : Number(value), notify: form.has(`notify:${id}`) },
        ]),
      ),
    );
    this.#records.setQuietHours(from === "" ? null : { from, to });
    this.#records.setCloseLevel(close === "" ? null : Number(close));
    this.#records.setAlertKinds(OPTIONAL_KINDS.filter((kind) => form.has(`kind:${kind}`)));
    return redirectHome();
  }

  #recordingState() {
    const webhook = this.#records.setting("webhook");
    return {
      on: this.#records.setting("recording") === "on",
      webhook:
        webhook === undefined ? { registered: false } : (JSON.parse(webhook) as WebhookState),
      devices: this.#sensors(),
      co2Limit: this.#records.co2Limit(),
      quiet: this.#records.quietHours(),
      alertKinds: this.#records.alertKinds(),
      closeLevel: this.#records.closeLevel(),
      notifyHost: URL.parse(this.#records.setting("notify_url") ?? "")?.host,
      hasAlertToken: this.#records.setting("alert_token") !== undefined,
      now: Date.now(),
    };
  }

  async #login(request: Request, config: Config): Promise<Response> {
    const now = Date.now();
    const ip = request.headers.get("cf-connecting-ip") ?? "";
    const { count } = this.#sql
      .exec<{ count: number }>(
        "SELECT count(*) AS count FROM login_failures WHERE ip = ? AND at > ?",
        ip,
        now - FAILURE_WINDOW_MS,
      )
      .one();
    const form = new URLSearchParams(await request.text());
    const requested = form.get("next") ?? "";
    const next = isAuthorizePath(requested) ? { next: requested } : {};
    if (count >= MAX_FAILURES) {
      const error = "失敗が続いたので止めている。15 分ほどおいてからやり直してください。";
      return loginPage({ error, status: 429, ...next });
    }
    if (passwordMatches(config.adminPassword, (form.get("password") ?? "").trim())) {
      return redirectHome(sessionCookie(config.adminPassword, now), next.next);
    }
    this.#sql.exec("DELETE FROM login_failures WHERE at <= ?", now - FAILURE_WINDOW_MS);
    this.#sql.exec("INSERT INTO login_failures (ip, at) VALUES (?, ?)", ip, now);
    return loginPage({ error: "パスワードが違う。", status: 401, ...next });
  }

  async #home(credentials: Credentials, origin: string): Promise<Response> {
    const clients = { mcpUrl: `${origin}/mcp`, grants: listGrants(this.#sql) };
    let devices: Device[];
    try {
      devices = await listDevices(credentials);
    } catch (error) {
      return homePage({ error: describe(error) }, this.#recordingState(), clients);
    }
    // アプリで変えた名前や部屋を、次の alarm を待たずに AI にも見せる
    if (this.#records.setting("recording") === "on") this.#records.saveDevices(devices);
    const targets = new Set(devices.filter((d) => isSensor(d) && d.cloud).slice(0, MAX_READINGS));
    const rows = await Promise.all(
      devices.map(async (device): Promise<DeviceRow> => {
        if (!targets.has(device)) return { device };
        try {
          return { device, reading: await readSensor(credentials, device.id) };
        } catch (error) {
          return { device, error: describe(error) };
        }
      }),
    );
    return homePage({ rows }, this.#recordingState(), clients);
  }
}
