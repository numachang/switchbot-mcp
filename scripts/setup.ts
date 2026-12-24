/**
 * 入れる手順をまとめてする (README の「入れる」)。何度動かしてもよい。
 *
 *   npm run setup
 *
 * 1. Cloudflare にログインする (まだなら)
 * 2. SwitchBot のトークンとシークレットを聞き、機器の一覧を読めるかを確かめる
 * 3. 設定の画面のパスワードを決める (空のままなら作る)
 * 4. シークレットと一緒にデプロイし、動いているかを確かめる
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { isSensor, listDevices } from "../src/switchbot.ts";

const ROOT = path.join(import.meta.dirname, "..");
const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const MIN_PASSWORD_LENGTH = 16;

/** 外から見た URL を wrangler deploy の出力から読む。独自のドメインがあれば、そちら */
export function deployedUrl(deployOutput: string): string | undefined {
  const custom = /^\s*([a-z0-9.-]+) \(custom domain\)/m.exec(deployOutput)?.[1];
  if (custom !== undefined) return `https://${custom}`;
  return /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(deployOutput)?.[0];
}

/** デプロイした版の id。/healthz が返すものと比べる */
export function deployedVersion(deployOutput: string): string | undefined {
  return /Current Version ID: ([0-9a-f-]{36})/.exec(deployOutput)?.[1];
}

function step(title: string) {
  console.log(`\n== ${title}`);
}

/** wrangler deploy。サブドメインを決めるなどの問いに答えられるよう入力はつなぎ、出力は見せながら取っておく */
function deploy(args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRANGLER, "deploy", ...args], {
      cwd: ROOT,
      stdio: ["inherit", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      process.stdout.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ ok: code === 0, out }));
  });
}

/** デプロイ済みの Worker にあるシークレットの名前。まだデプロイしていなければ空 */
function secretNames(): Set<string> {
  const result = spawnSync(process.execPath, [WRANGLER, "secret", "list", "--format", "json"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) return new Set();
  try {
    return new Set((JSON.parse(result.stdout) as { name: string }[]).map((s) => s.name));
  } catch {
    return new Set();
  }
}

type Prompt = {
  ask(question: string): Promise<string>;
  /** 入れた文字を画面に出さずに聞く */
  askHidden(question: string): Promise<string>;
  close(): void;
};

/**
 * 端末で聞く。隠すときは、問いを出したあとの出力を捨てる
 * (readline は入れた文字を output に書き戻すので、それが画面に出ない)
 */
export function openPrompt(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  terminal = process.stdin.isTTY === true,
): Prompt {
  let hidden = false;
  const screen = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) output.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input, output: screen, terminal });
  // Ctrl+C などで閉じたら、答えを待ったまま終わらせず、やめたことを伝える
  const closed = new Promise<never>((_, reject) => {
    rl.once("close", () => reject(new Error("やめた")));
  });
  closed.catch(() => {});
  const ask = async (question: string) =>
    (await Promise.race([rl.question(question), closed])).trim();
  return {
    ask,
    async askHidden(question) {
      output.write(question);
      hidden = true;
      try {
        return await ask("");
      } finally {
        hidden = false;
        output.write("\n");
      }
    },
    close: () => rl.close(),
  };
}

/** SwitchBot のトークンとシークレット。空なら今のまま (undefined) */
async function askSwitchBot(prompt: Prompt, canKeep: boolean) {
  const keep = canKeep ? " (空のままなら今のまま)" : "";
  for (;;) {
    const token = await prompt.askHidden(`トークン${keep}: `);
    if (token === "" && canKeep) return undefined;
    const secret = await prompt.askHidden("クライアントシークレット: ");
    if (token === "" || secret === "") continue;
    try {
      const devices = await listDevices({ token, secret });
      const sensors = devices.filter(isSensor);
      console.log(`機器 ${devices.length} 台、うち温度などを測るもの ${sensors.length} 台`);
      for (const device of sensors) {
        const note = device.cloud ? "" : " ← アプリでクラウドサービスを有効にする";
        console.log(`  ${device.name} (${device.type})${note}`);
      }
      return { token, secret };
    } catch (error) {
      console.log(`${error instanceof Error ? error.message : error}\nもう一度入れてください。`);
    }
  }
}

async function askPassword(prompt: Prompt, canKeep: boolean) {
  const hint = canKeep ? "空のままなら今のまま" : "空のままなら作る";
  for (;;) {
    const input = await prompt.askHidden(`パスワード (${MIN_PASSWORD_LENGTH} 文字以上。${hint}): `);
    if (input === "") {
      return canKeep
        ? undefined
        : { password: randomBytes(18).toString("base64url"), generated: true };
    }
    if (input.length >= MIN_PASSWORD_LENGTH) return { password: input, generated: false };
    console.log("短い");
  }
}

/**
 * 新しい版が動き出すのを待つ。出したばかりの workers.dev はつながるまで少しかかり、
 * Durable Object はデプロイのあとも 1、2 分ほど前の版で動いていることがある。
 */
async function isReady(url: string, version = ""): Promise<boolean> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(`${url}/healthz`).catch(() => undefined);
    if (response?.ok && (await response.text()).includes(version)) return true;
    if (attempt === 0) console.log("新しい版が動き出すのを待っている (長くて数分)");
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return false;
}

async function main() {
  step("Cloudflare にログインする");
  const whoami = spawnSync(process.execPath, [WRANGLER, "whoami", "--json"], { stdio: "ignore" });
  if (whoami.status === 0) console.log("ログイン済み");
  else if (
    spawnSync(process.execPath, [WRANGLER, "login"], { cwd: ROOT, stdio: "inherit" }).status !== 0
  ) {
    throw new Error("ログインできなかった");
  }
  const existing = secretNames();

  step("SwitchBot (アプリの「開発者向けオプション」に出る。出し方は README)");
  // wrangler deploy も端末から聞くことがあるので、聞き終えたら閉じて入力を明け渡す
  const prompt = openPrompt();
  let switchbot: Awaited<ReturnType<typeof askSwitchBot>>;
  let admin: Awaited<ReturnType<typeof askPassword>>;
  try {
    switchbot = await askSwitchBot(
      prompt,
      existing.has("SWITCHBOT_TOKEN") && existing.has("SWITCHBOT_SECRET"),
    );

    step("設定の画面のパスワード");
    admin = await askPassword(prompt, existing.has("ADMIN_PASSWORD"));
  } finally {
    prompt.close();
  }

  step("デプロイする");
  const secrets = {
    ...(switchbot && { SWITCHBOT_TOKEN: switchbot.token, SWITCHBOT_SECRET: switchbot.secret }),
    ...(admin && { ADMIN_PASSWORD: admin.password }),
  };
  const dir = mkdtempSync(path.join(tmpdir(), "switchbot-mcp-"));
  let deployed: { ok: boolean; out: string };
  try {
    const file = path.join(dir, "secrets.json");
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
    deployed = await deploy(Object.keys(secrets).length === 0 ? [] : ["--secrets-file", file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!deployed.ok) throw new Error("デプロイできなかった");
  // このあとで失敗しても分からなくならないよう、先に出す
  if (admin?.generated) {
    console.log(
      `\n設定の画面のパスワード: ${admin.password}\n(ここでしか出ない。パスワード管理に入れておく)`,
    );
  }
  const url = deployedUrl(deployed.out);
  if (url === undefined)
    throw new Error("デプロイはしたが、URL が分からない。Cloudflare のダッシュボードで見る");
  const healthy = await isReady(url, deployedVersion(deployed.out));

  step(
    healthy ? "できた" : "デプロイはしたが、新しい版がまだ動いていない。少し待ってから開いてみる",
  );
  console.log(`設定の画面: ${url}`);
  if (!healthy) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
