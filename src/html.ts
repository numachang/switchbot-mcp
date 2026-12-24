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

/** CO2 を測っている部屋の目安。まだ CO2 の記録がなければ出さない */
function co2LimitSection({ devices, co2Limit }: RecordingState): string {
  const measured = devices.filter(({ latest }) => latest !== undefined && latest.co2 !== null);
  if (measured.length === 0) return "";
  const rooms = new Map(
    measured.flatMap(({ device }) => (device.room === null ? [] : [[device.room_id, device]])),
  );
  const row = (label: string, name: string, value: number | null, extra: string) =>
    `<tr><td><label for="${escapeHtml(name)}">${escapeHtml(label)}</label></td>
<td><input id="${escapeHtml(name)}" name="${escapeHtml(name)}" type="number" min="${CO2_LIMIT_RANGE.min}" max="${CO2_LIMIT_RANGE.max}" value="${value ?? ""}" ${extra}> ppm</td></tr>`;
  return `<h2>CO2 の目安</h2>
<p>これを超えたら高いとみなす。AI の答えに使う。部屋の欄を空にすると、全体の目安に従う。</p>
<form method="post" action="/co2-limits">
<div class="scroll"><table><tbody>
${row("全体", "all", co2Limit, "required")}
${[...rooms].map(([id, device]) => row(device.room ?? "", `room:${id}`, device.co2_limit, `placeholder="${co2Limit}"`)).join("\n")}
</tbody></table></div>
<p><button>目安を保存する</button></p>
</form>`;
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
