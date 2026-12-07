# 模型响应速度监控（DSH 插件）

在 DeepSeek Harness 左侧导航固定一个「模型监控」面板：**后台持续探测**各渠道模型的响应速度，打开面板即可看到上次采样结果，无需手动采样。

> 这是给 [DSH（DeepSeek Harness）](https://www.deepseek.com) 用的插件。它读取本机 Jet Hub 网关（`127.0.0.1:8326`）的模型列表，并为每个模型发一次真实请求来测量延迟。

**仓库**：<https://github.com/Yannis931123/dsh-model-monitor>

```bash
git clone https://github.com/Yannis931123/dsh-model-monitor.git
cd dsh-model-monitor && pnpm install --ignore-scripts
```

详细安装步骤见 [docs/INSTALL.md](docs/INSTALL.md)。

## 只测有积分的渠道

默认**只采样有额度的渠道**，不是把网关里所有模型都打一遍。

判定依据来自 Jet Hub 自己的状态：

1. `~/.dsh/jet-hub/cache/balance-readings.json` 里该渠道积分 > 0；
2. `~/.dsh/jet-hub/state.json` 里该渠道至少有一个启用账号（余额缓存可能滞后）。

任一条满足即纳入。实测效果：**217 个可对话模型 → 141 个**（跳过 76 个必然失败的请求）。

想改回全量，把 `onlyWithCredits` 设为 `false`。

## 特性

| 能力 | 说明 |
|---|---|
| **后台采样** | Host 侧按周期自动跑，关掉面板、关掉浏览器都不影响 |
| **打开即见** | 结果落盘，重开面板直接展示上次结果，不用重测 |
| **渠道聚合** | 按渠道分组、组内按延迟排序，一眼看出哪家能用 |
| **推荐标记** | 推荐 / 可用 / 慢 / 不稳 / 不可用，附带判定依据 |
| **三次测量** | 平均响应、最差一次、抖动（不用 P50/P95 这类术语） |

## 三个指标怎么读

| 指标 | 含义 | 用途 |
|---|---|---|
| **平均响应** | 首字节延迟，去掉最慢一次后的均值 | 日常能不能用 |
| **最差一次** | 最近若干次里最慢的那次 | 会不会突然卡住 |
| **抖动** | 最差 ÷ 平均 | 稳不稳定，单次表现可不可信 |

## 推荐标记规则

| 标记 | 条件 | 建议 |
|---|---|---|
| **推荐** | 平均 < 1s 且抖动 < 2× | 可以直接设为默认 |
| **可用** | 平均 < 5s 且抖动 < 6× | 常规需求够用 |
| **慢** | 平均 ≥ 5s | 能避开就避开 |
| **不稳** | 抖动 ≥ 6× | 单次表现不可信 |
| **不可用** | 全部失败或限流 | 需要处理账号/额度 |

渠道级标记取该渠道**最好模型**的等级。

## 安装

### 方式一：从本仓库目录安装（推荐）

```bash
git clone https://github.com/Yannis931123/dsh-model-monitor.git dsh-model-monitor
cd dsh-model-monitor
```

然后在 DSH 里：**插件（Plugins）→ 添加插件（Add plugin）→ 选择本地目录**，指向这份克隆下来的目录。

或者命令行：

```bash
dsh plugin --profile <你的profile> add link:<克隆路径>
```

### 方式二：作为 workspace 链接

如果你已经在用 DSH 开发环境，把目录放进 workspace，用 `link:` 方式加入即可。

## 配置

在 profile 的 `cordis.patch.yml` 里改：

```yaml
- id: model-monitor
  name: 'dsh-model-monitor'
  config:
    port: 8792              # 本机服务端口
    gateway: 'http://127.0.0.1:8326'   # 网关地址
    intervalMinutes: 10     # 后台采样周期，0 = 关闭自动采样
    timeoutSeconds: 120     # 单模型超时
    concurrency: 4          # 并发数
```

## 它怎么工作

```
┌─────────────────────────────────────────────┐
│ DSH Host（Node）                            │
│                                             │
│  ┌──────────────────┐    ┌───────────────┐  │
│  │ 后台采样器        │───▶│ samples.json  │  │
│  │ 每 N 分钟一轮     │    │ （落盘持久化） │  │
│  └────────┬─────────┘    └───────┬───────┘  │
│           │ 带密钥请求           │ 读        │
│           ▼                      ▼           │
│  ┌──────────────────┐    ┌───────────────┐  │
│  │ 本机 HTTP 服务    │    │ /samples      │  │
│  │ 127.0.0.1:8792   │    │ /run /health  │  │
│  └────────┬─────────┘    └───────┬───────┘  │
└───────────┼──────────────────────┼──────────┘
            │                      │
            ▼                      ▼
   Jet Hub 网关            浏览器面板（React）
   127.0.0.1:8326          打开即读，不用重测
```

**为什么采样在 Host**：早期版本放在浏览器里，结果只存 `localStorage`。DSH 的 GUI 端口每次启动可能不同，`localStorage` 按 origin 隔离，端口一变历史就没了；而且每次打开都是空白，必须手动点一次。

**为什么密钥由 Host 持有**：网关需要 `Authorization: Bearer`，密钥在 `~/.dsh/openai-gateway/api-key`，浏览器读不到本地文件。Host 侧代理代填，浏览器只连 `127.0.0.1:8792`。

## 数据存放

```
<DSH_PROFILE_DIR>/model-monitor/samples.json
```

每个模型保留最近 30 个样本，原子写入（先写 `.tmp` 再 rename）。

## 安全说明（重要）

这个插件会：

1. **读取本机文件** `~/.dsh/openai-gateway/api-key`（你的网关密钥），仅用于给代理请求签名；
2. **启动本机 HTTP 服务** `127.0.0.1:8792`，只监听回环地址，不对外暴露；
3. **向你的 Jet Hub 网关发真实请求**，每轮每个模型一次 —— **会消耗真实额度**。

它**不会**：上传任何数据到外部服务器、把密钥发给浏览器、转发任意 URL、访问网关以外的地址。

如果这些行为你不能接受，请不要安装。

## 额度的提醒

一轮采样 = 每个可对话模型发一次请求（上百次）。默认 10 分钟一轮，一天约 144 轮。如果你只想要偶发检查，把 `intervalMinutes` 设为 `0` 关闭自动采样，改用面板上的「重新采样」按钮手动触发。

## 已知限制

- **只测可对话模型**：自动跳过图像/视频/向量模型（名称含 `seedance`、`vision`、`embedding` 等）。
- **并发会影响结果**：并发数越高，同渠道模型越容易互相抢账号池，测出的延迟偏高。默认 4 是折中值。
- **网关必须在跑**：`127.0.0.1:8326` 不在时全部标记为不可用。
- **带思考的模型**：首字节快不代表出字快，请同时看「总耗时」。

## 开发

```bash
# 语法检查
node --check lib/index.js
node --check lib/client.js
```

目录结构：

```
lib/index.js      Host 半：后台采样器 + HTTP 服务
lib/client.js     客户端：React 面板（slot 注册）
locale/*.json     插件市场显示用的标题与描述
cordis.patch.yml  插件行声明
docs/DETAIL.md    详情页文档
icon.svg          插件图标
```

## License

MIT
