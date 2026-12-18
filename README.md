# AI IDE 云端多账号自动签到 · Cloudflare Worker

将 **Trae + WorkBuddy（国内版 / AI 国际版 + 成长中心全套）+ Qoder（国内版 / 国际版）** 的每日签到与积分任务搬到 Cloudflare Workers 云端运行：**零依赖、不用开电脑、支持多账号、专为 Cloudflare 免费版 50 次子请求限制优化**。

本项目融合了以下两个开源项目的核心能力：
- 云端扫码托管、令牌自动续期、AES-256-GCM 加密 KV、Web 控制台与 Trae / Qoder 支持（基于 `workbuddy-trae-checkin`）
- WorkBuddy 成长中心全套 11 步自动化、真实余额查询、AI 国际版、Qoder 国际版、429 回查与 Server酱推送（基于 `workbuddy-auto-signin`）

---

## 核心特性

| 平台 | 支持版本 | 登录方式 | 自动化能力 |
|---|---|---|---|
| **WorkBuddy** | 国内版 (`copilot.tencent.com`) + AI 国际版 (`www.workbuddy.ai`) | 微信扫码 / 手动导入 Token 或 JSON | 每日签到（含 429 自动回查）+ **成长中心全套**（旅行收礼/桌面+小程序多端任务/等级任务/新手礼包与补偿/官方横幅活动/断登自动补登/连登三档兑换/盲盒抽奖/能量开 Buddy/派出旅行）+ **真实积分余额** |
| **Trae** | 国内版 (`api.trae.cn`) | 抖音扫码（粘贴 `127.0.0.1` 回调链接） | ECDSA P-256 设备证明自动续期 + 每日积分领取 + 限流冷却 + 余额查询 |
| **Qoder** | 国内版 (`openapi.qoder.com.cn`) + 国际版 (`openapi.qoder.sh`) | 官方设备授权 / 手动导入（支持绑定本机 UMID 三件套） | 按北京时间 10:00 窗口自动领取每日 100 Credits + 活动诊断 |

### 专为 Cloudflare Workers 免费版多账号设计的防超限机制

Cloudflare 免费版单次请求/Cron 最多发出 **50 次外部 `fetch`**，本项目通过三层机制保证多账号永不超限：
1. **全局子请求预算追踪器（`SubrequestBudget`）**：默认软上限 `42`（可通过 `CF_SUBREQUEST_LIMIT` 调整，付费版可设 `800`），预留 `4` 次给最终通知，到达预算边界时安全收尾、已领奖励落盘，剩余账号标记为 `deferred` 留给下一轮 Cron。
2. **公平轮转队列**：优先跑最久未运行的账号；每日主签到先快速扫完三平台基础签到（每账号 3–4 次请求），成长中心按 2 小时轮询分批推进。
3. **控制台逐账号队列执行**：点击页面「全部签到」或「全部成长中心」时，由浏览器按账号逐个请求单账号 API，每个账号独享一次独立的 50 次 `fetch` 配额，实时展示进度。

### 三渠道结果通知（支持空跑静默防刷屏）

- **Server酱**：同时支持 Server酱 Turbo（`SCT...`）与 Server酱³（`sctp<uid>t...`）
- **Telegram Bot**
- **QQ 官方机器人**（内置 `/qq/openid-helper.mjs` 一键抓取 OpenID）
- 默认开启 **轮询空跑静默**：每 2 小时轮询若所有账号均无新签、无成长收益且无异常，自动跳过发送，不刷屏。

---

## 快速部署（方式一：Cloudflare 网页控制台粘贴，零工具）

1. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create**，创建一个 Worker（例如 `ai-checkin-worker`）。
2. 点 **Edit code**，将仓库中打包好的单文件 [dist/worker.js](dist/worker.js) **全文复制粘贴**进去 → 点击 **Deploy**。
3. 进入 **Storage & Databases → KV** 新建一个命名空间，再回到 Worker 的 **Settings → Bindings** 添加绑定：

| 类型 | 名称（严格区分大小写） | 说明 |
|---|---|---|
| KV Namespace | `KV` | 刚才新建的 KV 命名空间 |
| Secret | `MASTER_KEY` | 32 字节随机 base64（用于 AES-256-GCM 加密令牌） |
| Secret | `ADMIN_TOKEN` | 控制台登录密码（自行设置） |
| Secret（可选） | `CRON_SECRET` | 外部调用 `/cron` 的独立口令（不设则回退 `ADMIN_TOKEN`） |

> 生成 `MASTER_KEY`（浏览器按 F12 → Console 运行，结果必为 44 字符且以 `=` 结尾，请妥善备份）：
> ```js
> btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
> ```

4. 进入 **Settings → Triggers → Cron Triggers**，推荐配置 **2 条 Cron**（注意：Cloudflare Cron 使用 **UTC 时间**，北京时间 = UTC + 8）：

| Cron 表达式（UTC） | 对应北京时间 | 作用 |
|---|---|---|
| `10 0 * * *` | 每天 08:10 | 三平台每日主签到（剩余预算顺带跑成长中心） |
| `15 */2 * * *` | 每 2 小时 15 分 | 多账号分批补签 + WorkBuddy 成长中心轮询（收 Buddy 礼物 / 任务 / 补登 / 抽奖） |

---

## 快速部署（方式二：Wrangler CLI 本地开发与部署）

```bash
# 1. 克隆项目
git clone <你的仓库地址>
cd ai-checkin-worker

# 2. 修改源码后打包并运行全部 19 项单元测试（需要 Node 18+，零第三方依赖）
npm run check

# 3. 填写 wrangler.toml 中的 KV Namespace ID，设置 Secrets 后部署
npx wrangler secret put MASTER_KEY
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

> **平滑迁移提示**：本项目的 KV 键前缀（`trae:` / `wb:` / `qoder:` / `notify:`）与 HKDF 派生 info 字符串完全兼容原 `workbuddy-trae-checkin`。若复用同一 KV 与 `MASTER_KEY`，原有加密账号可直接识别。

---

## 外部定时器调用 `/cron`

如需用外部 crontab / 面板定时触发：

```bash
# 自动模式（签到 + 成长中心）
curl -X POST "https://你的域名/cron?mode=auto" -H "X-Cron-Secret: 你的CRON_SECRET"

# 仅跑每日签到
curl -X POST "https://你的域名/cron?mode=signin" -H "X-Cron-Secret: 你的CRON_SECRET"

# 仅跑 WorkBuddy 成长中心轮询
curl -X POST "https://你的域名/cron?mode=growth&platform=wb" -H "X-Cron-Secret: 你的CRON_SECRET"
```

---

## 可选环境变量

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `CF_SUBREQUEST_LIMIT` | `42` | 单次执行子请求软上限（免费版建议 42，付费版可设为 800） |
| `WB_GROWTH_INTERVAL_HOURS` | `3` | WorkBuddy 同账号成长中心最小轮询间隔（小时） |
| `WORKBUDDY_CAMPAIGN_CODES` | 空 | 逗号分隔的额外 WorkBuddy 活动码列表 |
| `SERVERCHAN_SENDKEY` | 空 | Server酱默认 SendKey（也可在控制台弹窗中配置） |
| `TG_BOT_TOKEN` / `TG_CHAT_ID` | 空 | Telegram 默认配置（也可在控制台配置） |
| `QQ_APP_ID` / `QQ_APP_SECRET` / `QQ_OPENID` | 空 | QQ 官方机器人默认配置（也可在控制台配置） |

---

## 目录结构

```text
├── src/
│   ├── index.js                # Worker 入口与免费版多账号分批调度
│   ├── core/
│   │   ├── budget.js           # 子请求预算追踪器 + 公平轮转
│   │   ├── crypto.js           # AES-256-GCM + HKDF 加密与 JWT 工具
│   │   ├── http.js             # 受控 fetch / 鉴权 / 响应封装
│   │   └── kv.js               # 命名空间隔离 KV 存储
│   ├── platforms/
│   │   ├── trae.js             # Trae 扫码 / ECDSA 续期 / 签到
│   │   ├── workbuddy.js        # WorkBuddy 国内&AI版 / 签到 / 成长中心全套
│   │   └── qoder.js            # Qoder 国内&国际版 / 设备授权 / UMID
│   ├── notify/
│   │   ├── index.js            # Server酱 + Telegram + QQ 三渠道推送
│   │   └── qq-helper.js        # QQ OpenID 获取脚本
│   └── ui/
│       └── page.js             # 自包含响应式 Web 控制台
├── scripts/build.mjs           # 零依赖单文件打包脚本
├── dist/worker.js              # 单文件部署产物（直接粘进 Cloudflare 控制台）
├── test/                       # Node 原生单元测试套件（19 tests）
└── wrangler.toml               # Cloudflare Wrangler 部署配置
```

---

## 安全与免责声明

- 所有账号令牌与通知密钥均经 **AES-256-GCM + 每条记录独立随机 salt/IV + HKDF-SHA256** 加密后写入你自己的 KV，前端接口永不回传账号令牌。
- 本项目为非官方个人自动化工具，与腾讯 WorkBuddy、字节 Trae、阿里 Qoder 无任何隶属关系，请遵守各平台服务条款并仅用于个人账号，使用风险自负。
