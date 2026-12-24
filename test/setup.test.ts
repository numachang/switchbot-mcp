import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { deployedUrl, deployedVersion, openPrompt } from "../scripts/setup";

const read = (name: string) => readFileSync(path.join(import.meta.dirname, "..", name), "utf8");

describe("setup", () => {
  it("外から見た URL は、独自のドメイン、workers.dev の順に見る", () => {
    const out = "Deployed switchbot-mcp triggers\n  https://switchbot-mcp.foo.workers.dev\n";
    expect(deployedUrl(out)).toBe("https://switchbot-mcp.foo.workers.dev");
    expect(deployedUrl(`${out}  home.example.com (custom domain)\n`)).toBe(
      "https://home.example.com",
    );
    expect(deployedUrl("")).toBeUndefined();
  });

  it("デプロイした版を読む", () => {
    const id = "e9ea305d-7475-44e3-8dc0-af6348557796";
    expect(deployedVersion(`Current Version ID: ${id}\n`)).toBe(id);
    expect(deployedVersion("")).toBeUndefined();
  });
});

describe("Deploy to Cloudflare のボタン", () => {
  it("聞くシークレットと、その説明がそろっていて、vars がない", () => {
    const asked = [...read(".dev.vars.example").matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]);
    const described = Object.keys(JSON.parse(read("package.json")).cloudflare.bindings);
    expect(asked).toEqual(["SWITCHBOT_TOKEN", "SWITCHBOT_SECRET", "ADMIN_PASSWORD"]);
    expect(described).toEqual(asked);
    expect(read("wrangler.jsonc")).not.toMatch(/^\s*"vars"/m);
  });
});

describe("端末で聞く", () => {
  function terminal() {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = "";
    output.on("data", (chunk: Buffer) => {
      shown += chunk.toString("utf8");
    });
    return { input, prompt: openPrompt(input, output, true), shown: () => shown };
  }

  it("隠して聞いたものは、消して入れ直しても画面に出ない。続けて聞いても隠す", async () => {
    const { input, prompt, shown } = terminal();
    const first = prompt.askHidden("トークン: ");
    input.write("secret-onX\x7fe\r");
    expect(await first).toBe("secret-one");
    const second = prompt.askHidden("シークレット: ");
    input.write("secret-two\r");
    expect(await second).toBe("secret-two");
    expect(shown()).toContain("トークン: ");
    expect(shown()).toContain("シークレット: ");
    expect(shown()).not.toMatch(/secret|on|two/);
    const open = prompt.ask("名前: ");
    input.write("visible\r");
    expect(await open).toBe("visible");
    expect(shown()).toContain("visible");
    prompt.close();
  });

  it("途中で閉じたら、待ったままにしない", async () => {
    const { input, prompt } = terminal();
    const answer = prompt.askHidden("トークン: ");
    input.write("\x03");
    await expect(answer).rejects.toThrow("やめた");
  });
});
