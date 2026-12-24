# switchbot-mcp

SwitchBot の温湿度計と CO2 センサーの値を、AI エージェント (Muse、Claude など MCP のクライアント) から聞けるようにするサーバー。自分の Cloudflare (Workers) の無料プランで動かす。SwitchBot の公式のものではない。

**作りかけ。** いま動くのは、値の記録と、AI から今の値と過去の値を読むところまで。換気の見積もりはこれから作る。何をどう作るかは [docs/design.md](docs/design.md)。

手元の PC から機器を操作したいなら、SwitchBot 公式の [switchbot-openapi-cli](https://github.com/OpenWonderLabs/switchbot-openapi-cli) が向く。

## 入れる

要るもの:

- Cloudflare のアカウント (無料)
- SwitchBot のハブと、温湿度計か CO2 センサー。アプリで、機器ごとにクラウドサービスを有効にしておく
- SwitchBot のトークンとクライアントシークレット。アプリの「プロフィール → 設定 → 基本データ (About)」でアプリバージョンを 10 回タップすると、「開発者向けオプション」に出る (9.0 より前のアプリでは「設定」の画面でタップする)

### コマンドで入れる

Node.js 24 以上と git が要る。

```bash
git clone https://github.com/numachang/switchbot-mcp.git
cd switchbot-mcp
npm ci
npm run setup
```

聞かれたとおりに入れると、デプロイまで済んで、設定の画面の URL が出る。開いてログインし、「記録を始める」を押す。トークンやパスワードを変えるときも、もう一度 `npm run setup` を動かす。コードを更新しただけなら `npm run deploy` でよい。

### AI からつなぐ

設定の画面の「AI からつなぐ」に出る URL (`<URL>/mcp`) を、MCP サーバーとして AI に渡す。許可の画面が開くので、設定の画面と同じパスワードで入って許可する。許可は設定の画面でいつでも取り消せる。

| 道具 | すること |
| --- | --- |
| `get_current` | すべてのセンサーの最後の記録と、1 時間ほど前からの変化 |
| `get_history` | 1 台のセンサーの、期間の最小・平均・最大と推移、CO2 が高かった時間 |

CO2 が高いかどうかは、設定の画面の「CO2 の目安」と比べる。全体と部屋ごとに決められる (はじめは 1,000 ppm)。

機器と部屋の名前と記録は、つないだ AI のサービスに渡る。CO2 の動きからは、在宅や就寝の時間が分かることがある。

### 知らせを受け取る (使わなくてもよい)

CO2 が目安を 10 分続けて超えたら知らせる。かなり高いとき、30 分たっても下がらないとき、下がって窓を閉めてよいときも、それぞれの内容で知らせる (設定の画面で止められる)。設定の画面で、Discord、Slack、Google Chat の Webhook の URL か、ntfy の URL を入れる。何も入れなければ、何も送らない。

家で Home Assistant などを動かしているなら、`GET /alerts` を聞きにこさせて、スピーカーに話させることもできる。鍵は設定の画面で作る。

### ボタンで入れる

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/numachang/switchbot-mcp)

用意はしてあるが、まだ試していない。`ADMIN_PASSWORD` には、自分で決めた 16 文字以上のパスワードを入れる。

## 開発

```bash
npm run check   # 型検査、lint、テスト
npm run dev     # 手元で動かす (.dev.vars.example を .dev.vars に写して値を入れる)
```

## ライセンス

[MIT](LICENSE)
