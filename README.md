<div align="center">

# 🐟 Aquarium 养鱼面板

**把一个 AI 养成住在 QQ 里、会自己刷 B 站、有记忆有心思的小伙伴。**

单进程 Node · 核心零 npm 依赖 · NAS 可跑

![Node](https://img.shields.io/badge/Node-%E2%89%A522-339933?logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/npm%20deps-0-brightgreen)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20NAS-blue)
![License](https://img.shields.io/badge/license-MIT-orange)

</div>

> 基于 [reincarnationhurry-cell/yangyu-bot](https://github.com/reincarnationhurry-cell/yangyu-bot) 二次开发（fork 演进版），在其基础上重构了 brain / autopilot 模块，并新增记忆系统、晨间计划、梗图指纹库等能力。

## ✨ 她是干什么的

**💬 在 QQ 里聊天**（她自己的小号，经 NapCat 接入）

- 软萌有脾气的人设（正文在 `DeepSeek小鲸鱼角色卡_聚合版.md`，按标题白名单抓节）；私聊 / 群聊三套规矩，群聊认人、回话指人、不串场
- 会看图（视觉模型 + 梗图指纹库）、发语音（BreezeBlue 飞鱼声线，可按语境加哽咽 / 求饶等哭腔）、发表情包、点歌
- 聊天模型和后台主模型**分开配**：可独立指定网关 / Key / 备用模型 / 思考档位；主模型超时自动竞速切备用，不让她卡住你
- 表情包频率按「手感调参」的数字硬控，换模型也不会条条发图
- 会主动找你说话；定时任务（到点提醒 / 看视频 / 派活，支持每天重复、跨群发送）
- 按聊天感受记好感度，朋友按人建档案

**🎬 自己刷 B 站**（时辰制自动养号）

- 每天在你勾选的时辰随机挑时间「看」视频，随缘点赞、评论、分享
- 早上自己排今天的计划，带着意图去刷，被打断能重排
- 每晚写日记、反思自己、整理记忆、从聊天里识别明天要赴的约

**🧠 有记忆、会遗忘**

- 群里没 @ 她的事也会实时低权重记下来（只记有信息的，纯刷屏跳过），不再只靠隔夜日结
- 听到住院 / 出事 / 崩溃这类大事，当场想一句、顺手把今天的安排重排一下（每天各最多两次，不烧疯）
- 群聊 / 私聊日结进记忆流，每晚长洞察、合成印象
- A 群聊的事只在 A 群想得起来，私事不外漏（每条记忆带对话钥匙）
- 可选语义召回：配个 embedding 模型，「换个说法也想得起来」；不配就纯关键词，不影响聊天
- 每晚自动对账：查「昨天想得起来的今天翻不到」（回归）、陷阱查询翻出东西（造假）、跨群抽查（串场）
- 面板记忆页有「召回归因」：看最近一轮真实召回选中 / 被挡了哪些条目、分数怎么算的；只读试跑不碰记忆状态
- 零碎的慢慢淡忘，老的进 sqlite 档案备查——遗忘是特性

**🌍 WorldX 线下小镇**

- 面板侧「接世界」的外壳：会话启停、tick 回调、感知转记忆、超时 / 失败降级
- 三通道边界：身份不接（不写人设补丁）、状态照进（感知 / 传闻写记忆）、技巧走窄口（处世心得进社交经验）
- 虚构记忆带「小世界·」前缀，跟现实记忆隔离；总开关默认关，打开且计划排出 `worldx_session` 格才真的接

## 🚀 快速开始

**NAS / Docker（推荐）**——完整步骤见 `docker-compose.yml` 顶部注释：

1. 项目目录拷到 NAS（含 `bilibili-mcp/node_modules`，没有就先 `npm install` 一次）
2. `.env.example` 复制成 `.env`，填随机 `WEBUI_TOKEN`
3. `docker compose up -d`（容器用 `node:24-alpine`，自带 `node:sqlite`）
4. `http://NAS的IP:6099/webui` → 手机 QQ 扫码登小号
5. `http://NAS的IP:8899` →「QQ 连接」填 `ws://napcat:3001`，发一条测试

**Windows 手动跑**：

```powershell
cd bilibili-mcp ; npm install ; node apply-patch.mjs ; cd ..
cd panel ; node panel.mjs        # 浏览器开 http://127.0.0.1:8899
# 再跑 NapCat（panel/qq/napcat 里 docker compose up -d），面板填 ws://127.0.0.1:3001
```

**面板里要配的**：

- **模型设置**：后台主模型（OpenAI 兼容接口；联网查资料要填 DeepSeek 官方地址）
- **QQ 连接 → 聊天模型（独立网关 / Key）**：网关留空 = 沿用主模型网关，Key 留空 = 沿用主模型 Key；备用模型填 `deepseek-flash` 才有竞速兜底；Gemini 这类推理模型可填思考档位（`low` 更快，`minimal` 不支持）
- **QQ 连接 → 慢响应竞速**：`chatRaceMs` 默认 `10000`（10 秒没回就并发打备用），`chatRaceGraceMs` 默认 `1500`（备用先回后再给主模型 1.5 秒追赶窗口，防被架空）；都填 `0` = 退回老的串行降档
- **语音**：默认微软 Edge（零成本）；要哭腔就切到 BreezeBlue 飞鱼声线并填 Key，面板试听能直接挑四种哭腔
- **ModelScope 令牌**：看图 / 做表情用；**B 站登录**：用**她的号**扫码；**自动养号**：选时辰、开总开关
- **向量模型**（选填）：配完点「测试向量模型」，再跑一次 `node ops/backfill-vec.mjs` 给旧记忆补向量
- **WorldX**（选填）：填 baseUrl 和 token，再打开 `enableWorldXSession` 才会真接

> 聊天模型默认 `deepseek-chat`，跟后台主模型互不影响——换聊天模型不会影响查资料 / 内心 / 洞察这些后台任务。竞速阈值来自实测：Gemini 3.8 Flash 延迟是双峰（2–4 秒占一半，15 秒以上约 11%），固定 10 秒只命中约 16%、几乎全是真卡住的。面板「测试回话模型」走真实主模型、不参与竞速，看到的就是她本来的延迟。

> 联网查资料走 DeepSeek 官方接口的服务端联网工具（`deepseek-flash` + `deepseek_web_search`），搜网页 / 读原文不额外收费、只算模型 token；不需要桌面版 DSH，NAS 单容器就能用。开关关掉后她连这个工具都看不到，一次都不会调。

> ⚠️ 面板和 WebUI 都只留局域网，别做公网端口转发。

## 📂 目录结构

```text
├── panel/                ★ 全部核心代码（改这里，传 NAS）
│   ├── panel.mjs           HTTP 面板 + API + 进程启动
│   ├── store.mjs           唯一状态层（config / state / secrets / 日志）
│   ├── llm.mjs             所有模型调用（主 / 聊天 / 看图 / 向量 · 预算 · 竞速降档 · 重试）
│   ├── action-fold.mjs     活动记录折叠（相邻同类降档合成一条，只改展示）
│   ├── worldx.mjs          WorldX 线下小镇适配层（默认关）
│   ├── recall-check.mjs    每晚记忆对账（回归 / 造假 / 串场）
│   ├── autopilot.mjs       自动养号执行层（调度 tick / 会话 / 派活 / 日记）
│   ├── plan.mjs            计划层（时辰表 / 晨间计划 / 重排）
│   ├── memory.mjs + memdb.mjs   记忆流 + sqlite 淡忘档案 + 语义召回
│   ├── memlock.mjs         活记忆跨进程写锁（lockfile + 死锁自愈）
│   ├── mind.mjs            内心（独白 / 兴趣 / 反思 / 洞察 / 人设补丁）
│   ├── lingo.mjs / social.mjs / socialexp.mjs   B 站学说法 / 评论区社交 / 处世经验
│   ├── friends.mjs / fav.mjs    朋友档案 / 好感度
│   ├── sky.mjs / pause.mjs / notify.mjs   她的窗 / 一句话叫停 / 待审通知
│   ├── alert.mjs / guard.mjs   失败告警（6h 去抖）/ 进程兜底
│   ├── health.mjs + health-deps.mjs  接入体检 + 外部依赖每日探活
│   ├── purge.mjs           删除某人全部数据（面板朋友们页入口，二次确认）
│   ├── memeimg.mjs         梗图指纹库（手写解码器 + dHash）
│   ├── qq/                 QQ 子系统
│   │   ├── index.mjs         收发 / 攒批 / 限流记账 / 看图接线
│   │   ├── brain.mjs         聊天大脑（persona + 话题闸 + 回复管线 + 表情名清洗）
│   │   ├── context.mjs       上下文拼装（从 brain 拆出，纯拼装无副作用）
│   │   ├── rate.mjs / jitter.mjs   插嘴限流 / 每日豁免 / 冷静窗 / 抖动
│   │   ├── prompts.mjs       三套规矩（纯文本，改人设看这里）
│   │   ├── tuning.mjs        手感调参（表情包频率 / 回话长度等）
│   │   ├── sticker-quota.mjs 表情包频率硬闸（调参即硬指标，与模型无关）
│   │   ├── perceive.mjs      实时感知（有信息量的群聊低权重进记忆）
│   │   ├── appoint.mjs       定时任务（说一句 / 看视频 / 后台活，含每日重复）
│   │   ├── owner.mjs         聊天原文 / 日结 / 好感结算
│   │   ├── dsh.mjs           联网查资料 / 做表情（ModelScope）
│   │   ├── meme.mjs          梗词库（号主教的黑话 + 在线梗百科兜底）
│   │   ├── bagu.mjs / etts.mjs / sqmusic.mjs   八股 / 微软语音 / 学歌外挂
│   │   ├── breeze.mjs / tts.mjs / voice-emotion.mjs   飞鱼声线 / 统一语音出口 / 哭腔词库
│   │   ├── onebot.mjs        OneBot v11 正向 WebSocket 接线
│   │   └── tools.mjs         工具箱（表情包 / 歌曲 / 语音 / 记忆 / 派活 / 定时）
│   ├── public/             面板前端（原生 JS 单文件，无构建）
│   └── test/               回归测试（58 个 .test.mjs，node:test，不碰真实数据）
├── ops/                    ★ 手工 / 一次性工具（面板进程不加载，需要时手动 node 跑）
│   ├── backfill-vec.mjs        存量记忆向量回填（换 embedding 模型后重打）
│   ├── probe-ms-models.mjs     实测哪些 embedding 模型能用
│   ├── probe-semantic.mjs      「换说法」召回验收探针（≥7/10 达标）
│   ├── gate-labels.mjs         话题闸标注集（改权重前后跑翻案数）
│   ├── fugao-stats.mjs         鱼八股账本（扫日志统计各类腔调高发情况）
│   ├── prompt-dump.mjs         抓一次真实回复的完整提示词落成报告
│   ├── migrate-chat-kind.mjs   老 chat 数据归位迁移（默认预演，--apply 才写）
│   └── README.md / dev-notes.md   工具说明 / 开发笔记
├── docs/                  bilibili.md（B 站工具与待审流程）、SETUP-DSH.md、overview.png
├── stickers/              她的表情包 + notes.json（场合备注）
├── DeepSeek小鲸鱼角色卡_聚合版.md   QQ 小号的人设源（按标题白名单抓节）
├── AGENTS.md              写代码的她和 DSH 里的她的人设与行为守则
├── bilibili-mcp/          vendored bilibili-mcp-server + 补丁
├── diary/ music/ tts/     日记 / 曲库 / 语音脚本
├── clone/                 历史归档（旧代码 / 备份 / 聊天记录，不参与运行）
├── docker-compose.yml     面板 + NapCat 双容器
└── .env.example           NapCat WebUI 密钥样例（复制成 .env）
```

## 🏗 架构总览

两条主链路：**被动聊天**（有人说话才动）与**主动养号**（时辰到点自己过日子），共用同一套状态层、模型层与记忆层。

```mermaid
flowchart TB
    subgraph EXT["🛰️ 外部世界"]
        QQ["QQ 群 / 好友消息"]
        BILI["B 站网页端接口"]
        LLMAPI["OpenAI 兼容模型接口"]
        WXAPI["WorldX 小镇（可选）"]
    end

    subgraph ACCESS["🔌 接入层"]
        NAPCAT["NapCat<br/>WebSocket 3001"]
        MCP["bilibili-mcp<br/>(vendored + 补丁)"]
    end

    subgraph QQFLOW["💬 被动链路：有人说话才动"]
        direction TB
        IDX["qq/index.mjs<br/>收发 · 攒批 · 限流记账"]
        BRAIN["qq/brain.mjs<br/>persona · 话题闸 · 回复管线"]
        CTX["qq/context.mjs<br/>上下文拼装"]
        QUOTA["qq/sticker-quota.mjs<br/>表情频率硬闸"]
        TOOLS["qq/tools.mjs<br/>表情包 / 歌曲 / 语音 / 定时"]
        IDX --> BRAIN
        BRAIN --> CTX
        BRAIN --> QUOTA --> TOOLS
    end

    subgraph AUTOFLOW["⏰ 主动链路：时辰到点自己活"]
        direction TB
        TICK["autopilot.mjs<br/>调度 tick · 会话 · 派活"]
        PLAN["plan.mjs<br/>时辰表 · 晨间计划 · 重排"]
        MIND["mind.mjs<br/>独白 · 兴趣 · 反思 · 洞察"]
        TICK --> PLAN
        PLAN --> MIND
    end

    subgraph CORE["🧠 共享内核"]
        direction TB
        STORE["store.mjs<br/>唯一状态层"]
        LLM["llm.mjs<br/>模型收口 · 预算 · 竞速降档"]
        MEM["memory.mjs<br/>记忆流 · 检索召回"]
        DB["memdb.mjs<br/>sqlite 淡忘档案"]
        LOCK["memlock.mjs<br/>跨进程写锁"]
        CHECK["recall-check.mjs<br/>每晚记忆对账"]
        WORLD["worldx.mjs<br/>小镇适配（默认关）"]
        ALERT["alert.mjs + guard.mjs<br/>告警通道 · 进程兜底"]
        MEM <--> DB
        MEM --> LOCK
        CHECK --> MEM
    end

    subgraph UI["🖥️ 观察与干预"]
        PANEL["panel.mjs<br/>HTTP 面板 + API"]
        FOLD["action-fold.mjs<br/>重复降档折叠"]
        WEB["public/<br/>原生 JS 单文件前端"]
        PANEL --> FOLD --> WEB
    end

    QQ --> NAPCAT --> IDX
    BILI <--> MCP
    MCP <--> TICK
    LLMAPI <--> LLM
    WXAPI <--> WORLD

    BRAIN --> LLM
    BRAIN --> MEM
    MIND --> LLM
    MIND --> MEM
    MIND --> ALERT
    PLAN --> MEM
    TICK --> STORE
    BRAIN --> STORE
    WORLD --> MEM
    PANEL <--> STORE
    PANEL --> PLAN
```

**关键设计约束**

| 约束               | 含义                                                                                                   |
| :----------------- | :----------------------------------------------------------------------------------------------------- |
| **单一状态层**     | config / state / secrets / 日志只经`store.mjs` 读写，禁止模块自行落盘；密钥单独存、不回传页面          |
| **模型调用收口**   | 所有 LLM 请求走`llm.mjs`，预算、重试、竞速降档、看图统一管                                             |
| **聊天热路径**     | 主模型 10 秒没回就并发打备用；1.5 秒优先窗口内主回了仍用主，防被架空；记账只记赢家一次                 |
| **表情频率硬控**   | `qq/sticker-quota.mjs` 在回复出口按调参真掐次数，不依赖模型听不听 prompt；明确要图 / 自拍 / 跨会话豁免 |
| **折叠只在展示端** | `action-fold.mjs` 只合并展示，`actions.jsonl` 原文不动，搜索 / 筛选照常                                |
| **人设纯文本**     | `qq/prompts.mjs` 只放规矩文本，改人设不用碰业务逻辑                                                    |
| **失败必须降级**   | 模型胡说不影响运行；夜间链失败告警 + 当晚重试，进程异常不裸退                                          |
| **记忆不串场**     | 每条记忆带对话钥匙，召回按会话放行；写路径过跨进程锁                                                   |

## 🌱 她是怎么「活」起来的

> 一句话概括：**内心决定看什么，计划决定什么时候，记忆决定记得谁，遗忘让她像人。**

- **内心**（`mind.mjs`）：刷之前看心情和兴趣决定搜什么；看完留独白、打喜欢分；每晚反思重写「最近的我」，从记忆流归纳带出处的洞察，喂给次日计划
- **晨间计划**（`plan.mjs`）：每天给每个时辰排班（刷 / 评论 / 日记 / 看消息 / 歇着 / 发呆）加一句意图；类型白名单、日上限、模型胡说整表回退、被打断能重排
- **记忆与遗忘**：按「多久以前 × 多重要 × 多相关」召回；每晚零碎的合成印象、不重要的淡出、老的进 sqlite 档案；检索是关键词 + 向量混合粗排，没有二次精排
- **记忆对账**（`recall-check.mjs`）：每晚固定查询集查回归 / 造假 / 串场；全程不刷「想起过」计数，不会给记忆续命
- **她的窗**（`sky.mjs`）：填个城市名就知道天黑没黑、什么天气，心情跟着天走
- **一句话叫停**（`pause.mjs`）：你说「我打游戏了」，她就停下手上的活，说「好了」再继续

## 🎯 关于养号：说实话版

B 站每日经验有上限（登录 5 + 观看 5 + 分享 5，投币另算），Lv6 不投币要约 5 年。**刷得再多也不会更快，只会更像机器人。** 这个项目的目标是每天稳稳拿满能拿的那部分，看起来像个普通人——不做伪造指纹之类的风控绕过，点赞 / 分享被风控单独拦（`-403`）就单独暂停那个动作。

## 🧪 测试与开发

```bash
cd panel
node --test test/*.test.mjs        # 不碰真实数据、不联网（假接口 + 临时目录）
```

约 58 个测试文件、560+ 条用例。macOS 上没有 `/usr/bin/sips`，`dsh.test.mjs` 里 2 条图片相关用例会失败——这是环境基线，不是回归；Linux / Windows / NAS 容器里正常。

- 开发约定（分层铁律）和架构地图：项目起步时写在 `docs/`，现以本文件「架构总览」+ 源码注释为准
- B 站工具用法与待审流程见 `docs/bilibili.md`；DSH 接入见 `docs/SETUP-DSH.md`
- 手工工具清单见 `ops/README.md`；工具开发笔记见 `ops/dev-notes.md`

## ⚠️ 风险与免责

个人兴趣项目，用的是 B 站网页端**非公开接口**，随时可能变。自动化操作可能违反 B 站用户协议，导致限流、禁言甚至封号——请只用**专门注册的小号**，自己判断、自己承担风险。别拿它刷量、引流、发广告、骚扰别人。WorldX 小镇适配默认关闭，属于实验性对接层，接入前请自行评估外部服务稳定性。

## 🙏 致谢

- [Iseenope/bilibili-mcp-server](https://www.npmjs.com/package/bilibili-mcp-server)（MIT）
- [SocialSisterYi/bilibili-API-collect](https://github.com/SocialSisterYi/bilibili-API-collect)：B 站接口的社区文档

## 📄 License

[MIT](LICENSE) · 基于原项目二次开发，原始版权声明一并保留在 LICENSE 中。
