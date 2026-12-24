import { OPTIONAL_KINDS, type OptionalKind, type QuietHours } from "./alerts";
import type { Grant } from "./oauth";
import { CO2_LIMIT_RANGE, type SampleRow, type StoredDevice } from "./records";
import type { Device, Reading } from "./switchbot";

/* 画面の HTML。値は escapeHtml を通してから埋める */

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}

const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `${CSP}; form-action 'self'`,
  "x-content-type-options": "nosniff",
  // no-referrer にすると、ブラウザーがフォームの Origin を null にする
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - switchbot-mcp</title>
<style>
:root { color-scheme: light dark; }
body { font-family: system-ui, sans-serif; max-width: 44rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td:first-child { white-space: nowrap; }
th, td { text-align: left; padding: 0.4rem 0.75rem 0.4rem 0; border-bottom: 1px solid #8886; }
.warn { color: light-dark(#a40, #fa6); }
input, button { font: inherit; padding: 0.5rem 0.75rem; }
pre { overflow-x: auto; }
.box { border: 1px solid #8886; border-radius: 8px; padding: 0.75rem 1rem; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
${body}
</body>
</html>`;
  return new Response(html, { status, headers: HEADERS });
}

export function problemsPage(problems: string[]): Response {
  const items = problems.map((p) => `<li>${escapeHtml(p)}</li>`).join("");
  return page(
    "設定が足りない",
    `<ul class="warn">${items}</ul>
<p>npm run setup をもう一度動かすか、Cloudflare のダッシュボードの Worker の「設定」→「変数とシークレット」で直してください。</p>`,
    503,
  );
}

export function errorPage(message: string, status = 400): Response {
  return page("続けられない", `<p>${escapeHtml(message)}</p>`, status);
}

/** next は、ログインのあとに戻る先 (許可の画面) */
export function loginPage({
  error,
  next,
  status = 200,
}: {
  error?: string;
  next?: string;
  status?: number;
} = {}): Response {
  return page(
    "ログイン",
    `${error === undefined ? "" : `<p class="warn">${escapeHtml(error)}</p>`}
<form method="post" action="/login">
${next === undefined ? "" : `<input type="hidden" name="next" value="${escapeHtml(next)}">`}
<p><label for="password">パスワード (ADMIN_PASSWORD)</label></p>
<p><input id="password" type="password" name="password" autocomplete="current-password" required autofocus>
<button>ログイン</button></p>
</form>`,
    status,
  );
}

export function consentPage(input: {
  client: string;
  host: string;
  loopback: boolean;
  query: string;
}): Response {
  const response = page(
    "アクセスの許可",
    `<p><strong>${escapeHtml(input.client)}</strong> が、SwitchBot のセンサーの記録を読もうとしています。</p>
<div class="box">
<div>名前はクライアントが名乗ったもので、確かめていません。戻る先: <strong>${escapeHtml(input.host)}</strong></div>
${input.loopback ? '<div class="warn">戻る先はこの PC の中です。自分で始めたものでなければ拒否してください。</div>' : ""}
</div>
<p>許すこと: 機器と部屋の名前と、温度、湿度、CO2 の記録を読む。CO2 の動きからは、在宅や就寝の時間が分かることがある。</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="query" value="${escapeHtml(input.query)}">
<button name="decision" value="approve">許可</button>
<button name="decision" value="deny">拒否</button>
</form>`,
  );
  // form-action はフォームのあとの転送先にも効き、クライアントの先の転送先は分からないので、この画面では付けない
  response.headers.set("content-security-policy", CSP);
  return response;
}

export type DeviceRow = { device: Device; reading?: Reading; error?: string };

function readingText({ reading, error }: DeviceRow): string {
  if (error !== undefined) return `<span class="warn">${escapeHtml(error)}</span>`;
  if (reading === undefined) return "";
  const parts = [
    reading.temperature === undefined ? "" : `${reading.temperature} ℃`,
    reading.humidity === undefined ? "" : `${reading.humidity} %`,
    reading.co2 === undefined ? "" : `CO2 ${reading.co2} ppm`,
    reading.battery === undefined ? "" : `電池 ${reading.battery} %`,
  ];
  return parts.filter((part) => part !== "").join(" / ");
}

/** Webhook の様子。note は、登録しなかったり失敗したりした理由 */
export type WebhookState = { registered: boolean; note?: string };
export type RecordingState = {
  on: boolean;
  webhook: WebhookState;
  devices: { device: StoredDevice; latest: SampleRow | undefined }[];
  /** 全体の CO2 の目安 */
  co2Limit: number;
  /** 知らせない時間 */
  quiet: QuietHours;
  /** 最初の知らせのほかに、使う段階 */
  alertKinds: readonly OptionalKind[];
  /** 窓を閉めてよい CO2 の値。決めていなければ undefined */
  closeLevel: number | undefined;
  /** 知らせの送り先のホスト。URL には秘密が入るので、画面には出さない */
  notifyHost: string | undefined;
  hasAlertToken: boolean;
  now: number;
};

function ago(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "1 分以内";
  return minutes < 120 ? `${minutes} 分前` : `${Math.floor(minutes / 60)} 時間前`;
}

function button(action: string, label: string): string {
  return `<form method="post" action="${action}"><p><button>${label}</button></p></form>`;
}

function recordingSection({ on, webhook, devices, now }: RecordingState): string {
  const note = webhook.note === undefined ? "" : `<p class="warn">${escapeHtml(webhook.note)}</p>`;
  if (!on) {
    return `<h2>記録</h2>
${note}
<p>止まっている。始めると、10 分ごとに値を取りにいき、SwitchBot に Webhook も登録する。</p>
${button("/recording/start", "記録を始める")}`;
  }
  const rows = devices.map(({ device, latest }) => {
    const last =
      latest === undefined
        ? "まだない"
        : `${ago(latest.at, now)} (${latest.source === "webhook" ? "Webhook" : "取りにいった"})`;
    const received =
      device.webhook_at === null
        ? "0 件"
        : `${device.webhook_count} 件、最後は${ago(device.webhook_at, now)}`;
    return `<tr><td>${escapeHtml(device.room ?? "")}</td><td>${escapeHtml(device.name)}</td><td>${last}</td><td>${received}</td></tr>`;
  });
  const bodies = devices.flatMap(({ device }) =>
    device.webhook_body === null
      ? []
      : [`<p>${escapeHtml(device.name)}</p><pre>${escapeHtml(device.webhook_body)}</pre>`],
  );
  return `<h2>記録</h2>
<p>動いている。Webhook は${webhook.registered ? "登録済み" : "まだ登録していない (10 分ごとの記録は続く)"}。</p>
${note}
${
  webhook.registered
    ? ""
    : `<p>ほかのサービスで SwitchBot の Webhook を使っていなければ、登録してよい。使っていると、そちらに届かなくなることがある。</p>
${button("/webhook/register", "Webhook を登録する")}`
}
<div class="scroll"><table>
<thead><tr><th>部屋</th><th>名前</th><th>最後の記録</th><th>届いた Webhook</th></tr></thead>
<tbody>${rows.join("")}</tbody>
</table></div>
${bodies.length === 0 ? "" : `<details><summary>最後に届いた Webhook の中身</summary>${bodies.join("")}</details>`}
${button("/recording/stop", "記録を止める")}`;
}

/** 知らせの受け取り方。どれも使わなくてよい */
function notifySection({ notifyHost, hasAlertToken }: RecordingState): string {
  const destination =
    notifyHost === undefined
      ? "<p>送り先は決めていない。</p>"
      : `<p>送り先: <strong>${escapeHtml(notifyHost)}</strong></p>
${button("/notify/test", "試しに送る")}
${button("/notify/delete", "送り先を消す")}`;
  return `<h3>知らせを受け取る (使わなくてもよい)</h3>
<p>目安を 10 分続けて超えたら、決めた送り先に送る。同じ内容は、目安より 100 ppm 下がるまで繰り返さない。</p>
${destination}
<form method="post" action="/notify">
<p><input type="url" name="url" required placeholder="https://" aria-label="送り先の URL" autocomplete="off">
<button>${notifyHost === undefined ? "送り先を決める" : "送り先を変える"}</button></p>
</form>
<p>Discord、Slack、Google Chat の Webhook の URL か、ntfy の https://ntfy.sh/トピック名 を入れる。ntfy.sh のトピックは名前を知る人なら誰でも読めるので、推測されにくい名前にする。</p>
<details><summary>家のスピーカーなどに話させる</summary>
<p>家の中で動く仕組み (Home Assistant など) を持っている人向け。そこから聞きにくるための鍵を作る。鍵で読めるのは、部屋の名前、CO2 と目安、知らせの文だけ。${
    hasAlertToken ? "鍵は作ってある。作り直すと、前の鍵は使えなくなる。" : ""
  }</p>
${button("/alerts/token", hasAlertToken ? "鍵を作り直す" : "鍵を作る")}
${hasAlertToken ? button("/alerts/token/delete", "鍵を消す") : ""}
</details>`;
}

const KIND_LABELS: Record<OptionalKind, string> = {
  very_high: "目安を 1,000 ppm 上回ったら、かなり高いと知らせる",
  still_high: "知らせて 30 分たっても下がっていなければ、もう 1 度知らせる",
  cleared: "下がるか、下げ止まったら、窓を閉めてよいと知らせる",
};

/** CO2 を測っている部屋の目安と知らせ。まだ CO2 の記録がなければ出さない */
function co2LimitSection(recording: RecordingState): string {
  const { devices, co2Limit, quiet, alertKinds, closeLevel } = recording;
  const measured = devices.filter(({ latest }) => latest !== undefined && latest.co2 !== null);
  if (measured.length === 0) return "";
  const rooms = new Map(
    measured.flatMap(({ device }) => (device.room === null ? [] : [[device.room_id, device]])),
  );
  const row = (label: string, name: string, value: number | null, extra: string, notify: string) =>
    `<tr><td><label for="${escapeHtml(name)}">${escapeHtml(label)}</label></td>
<td><input id="${escapeHtml(name)}" name="${escapeHtml(name)}" type="number" min="${CO2_LIMIT_RANGE.min}" max="${CO2_LIMIT_RANGE.max}" value="${value ?? ""}" ${extra}> ppm</td><td>${notify}</td></tr>`;
  const notifyBox = (id: string, on: boolean) =>
    `<label><input type="checkbox" name="${escapeHtml(`notify:${id}`)}" ${on ? "checked" : ""}> 知らせる</label>`;
  return `<h2>CO2 の目安と知らせ</h2>
<p>これを超えたら高いとみなす。AI の答えと、下の知らせ (使うときだけ) に使う。部屋の欄を空にすると、全体の目安に従う。</p>
<form method="post" action="/co2-limits">
<div class="scroll"><table><tbody>
${row("全体", "all", co2Limit, "required", "")}
${[...rooms].map(([id, device]) => row(device.room ?? "", `room:${id}`, device.co2_limit, `placeholder="${co2Limit}"`, notifyBox(id, device.notify !== 0))).join("\n")}
</tbody></table></div>
<p>知らせない時間:
<input type="time" name="quiet_from" value="${quiet?.from ?? ""}" aria-label="知らせない時間の始まり"> から
<input type="time" name="quiet_to" value="${quiet?.to ?? ""}" aria-label="知らせない時間の終わり"> まで (両方を空にすると、いつでも知らせる)</p>
<p>目安を超えたときの知らせのほかに:</p>
<ul>
${OPTIONAL_KINDS.map((kind) => `<li><label><input type="checkbox" name="kind:${kind}" ${alertKinds.includes(kind) ? "checked" : ""}> ${KIND_LABELS[kind]}</label></li>`).join("\n")}
</ul>
<p><label>窓を閉めてよい値: <input name="close" type="number" min="${CO2_LIMIT_RANGE.min}" max="${CO2_LIMIT_RANGE.max}" value="${closeLevel ?? ""}"> ppm</label> (空にすると、目安の 3 分の 2。目安に近いと、閉めてすぐにまた超える)</p>
<p><button>目安と知らせを保存する</button></p>
</form>
${notifySection(recording)}`;
}

function reportedText(reported: string | null): string {
  if (reported === null) return "まだつないでいない";
  try {
    const { protocolVersion, clientInfo, capabilities } = JSON.parse(reported) as {
      protocolVersion?: unknown;
      clientInfo?: { name?: unknown; version?: unknown };
      capabilities?: unknown;
    };
    const name = `${String(clientInfo?.name ?? "?")} ${String(clientInfo?.version ?? "")}`;
    return `${name} / MCP ${String(protocolVersion ?? "?")} / ${JSON.stringify(capabilities ?? {})}`;
  } catch {
    return reported;
  }
}

export type ClientsState = { mcpUrl: string; grants: Grant[] };

function clientsSection({ mcpUrl, grants }: ClientsState, now: number): string {
  const rows = grants.map(
    (grant) => `<tr><td>${escapeHtml(grant.name ?? "(名前なし)")}</td>
<td>${grant.last_used_at === null ? "まだ" : ago(grant.last_used_at, now)}</td>
<td>${escapeHtml(reportedText(grant.reported))}</td>
<td><form method="post" action="/clients/revoke"><input type="hidden" name="id" value="${escapeHtml(grant.id)}"><button>取り消す</button></form></td></tr>`,
  );
  return `<h2>AI からつなぐ</h2>
<p>Muse などに、この URL を MCP サーバーとして渡す。</p>
<pre>${escapeHtml(mcpUrl)}</pre>
${
  rows.length === 0
    ? ""
    : `<div class="scroll"><table>
<thead><tr><th>許可したもの</th><th>最後に使った</th><th>名乗った内容</th><th></th></tr></thead>
<tbody>${rows.join("")}</tbody>
</table></div>`
}`;
}

export function messagePage(title: string, message: string): Response {
  return page(title, `<p>${escapeHtml(message)}</p><p><a href="/">戻る</a></p>`);
}

export function alertTokenPage(url: string, token: string): Response {
  return page(
    "知らせの鍵",
    `<p>この画面を閉じると、鍵はもう見られない。なくしたら作り直す。</p>
<p>URL</p><pre>${escapeHtml(url)}</pre>
<p>鍵</p><pre>${escapeHtml(token)}</pre>
<p><a href="/">戻る</a></p>`,
  );
}

export function homePage(
  input: { rows: DeviceRow[] } | { error: string },
  recording: RecordingState,
  clients: ClientsState,
): Response {
  const body =
    "error" in input
      ? `<p class="warn">${escapeHtml(input.error)}</p>`
      : `<div class="scroll"><table>
<thead><tr><th>部屋</th><th>名前</th><th>種類</th><th>今の値</th></tr></thead>
<tbody>${input.rows
          .map(
            (row) =>
              `<tr><td>${escapeHtml(row.device.room ?? "")}</td><td>${escapeHtml(row.device.name)}</td><td>${escapeHtml(row.device.type)}${
                row.device.cloud ? "" : ' <span class="warn">クラウドサービスが無効</span>'
              }</td><td>${readingText(row)}</td></tr>`,
          )
          .join("")}</tbody>
</table></div>`;
  return page(
    "機器",
    `${body}
${recordingSection(recording)}
${co2LimitSection(recording)}
${clientsSection(clients, recording.now)}
<hr>
${button("/logout", "ログアウト")}`,
  );
}
