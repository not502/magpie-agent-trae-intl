# magpie-agent-trae-intl — 架构设计

> 状态：0.2.0 实现对应的设计基线。实现者只允许在**不改变本文与 `interfaces.md` 契约**的前提下填充模块体。
>
> 目标环境：Windows 10/11 x64、Trae 国际版 **3.6.20（dual-dll 凭据布局）/ 3.6.38、3.6.46（harness-only 凭据布局）**、Magpie **0.1.4596**、Node ≥ 20（Bun 宿主）。
>
> 依据：开发期间对本机已安装客户端与宿主的只读核对——CN 参考插件 v0.3.4 的逐文件拆解、国际版 3.6.20 / 3.6.38 / 3.6.46 客户端/模型管理协议、Magpie Agent 插件的宿主契约。调研过程文档属内部材料，不随本仓库发布；本文保留核对结论，不保留指向它们的引用。
>
> 本文不新增任何运行时验证；本文的"已核实"只指开发期间核对过的证据。实际执行过的检查见 §13；尚未做端到端验证的边界见 §13.2 与 §13.4。

---

## 1. 目标与非目标

### 1.1 目标

| # | 目标 | 验收表现 |
| --- | --- | --- |
| G1 | 让 Trae 国际版的模型菜单出现 Magpie 模型 | 同步成功后 Trae 的自定义模型列表出现 `"<name> · Magpie"` 条目，`base_url` 指向本机桥 |
| G2 | 聊天流量不携带 Magpie 密钥进入 Trae 云端 | Trae 只持有回环标记的原生封套；`gatewayKey` 只存在于 `connection.json`，只被桥发往本机 Magpie |
| G3 | 目录同步可恢复 | 云端响应丢失后，下一次 tick 能凭 `managed-models.json` 的 pending 精确收敛，不重复建、不误删 |
| G4 | 断开/移除时只撤回自己写的东西 | 自建且未手改 → 删除；接管且未手改 → 还原原配置；用户手改 → 保留并告警 |
| G5 | 失败可诊断且不泄密 | 所有错误码可白名单化；`/health`、`sync-status.json`、日志不含 token/uid/device id/gatewayKey/ak |
| G6 | 构建不明时失败关闭 | 版本/哈希不在允许表 → 不打补丁、不派生密钥、不猜测算法 |

### 1.2 非目标

- 不修改 Trae 的 SQLite（`state.vscdb`、`ModularData/ai-agent/database.db`）；账户服务是唯一事实源（CN 参考插件同策略）。
- 不做登录、token 刷新、账号切换；只读 `storage.json`。
- 不移植 CN 的取消竞态补丁（只有 3.4.18 的锚点证据，参考实现未在其他构建复现）。
- 不支持 macOS/Linux；本设计沿用 Windows 路径、`x-device-type: windows`、`windowsHide` 假设。
- 不实现 Magpie 宿主侧、不写 `connection.json`（宿主写，插件只读）。
- 不承诺 `out/main.js` 热补丁在真实客户端里的运行行为（3.6.20 在热刷新允许表内但只做了临时副本的 `node --check`；3.6.46 / 3.6.38 不在热刷新允许表内）。

---

## 2. 固定决策

| # | 决策 | 值 | 理由 |
| --- | --- | --- | --- |
| D1 | 包身份 | `magpie-agent-trae-intl@0.2.0`，ESM，`main: ./index.mjs`，MITNC-1.0（SPDX `LicenseRef-MITNC-1.0`），`engines.node >= 20` | 与 Magpie Agent 插件宿主契约一致；零 npm 依赖 |
| D2 | Agent 身份 | id `trae-intl`，显示名 `Trae (International)` | 小写语义 id，避开内置 id 冲突 |
| D3 | 配置目录 / 端口 | `~/.config/magpie-trae-intl`、`127.0.0.1:3499` | 与 CN 版并存不抢端口/目录；`magpie.options.port` 只是编辑框初值 |
| D4 | 回环标记 | `magpie-trae-intl-local-bridge-v1` | 公开常量，不是上游密钥；桥的准入边界不依赖它保密 |
| D5 | 复用范围 | 桥、恢复日志状态机、指纹、锁、revision 复用 CN 设计；只替换“适配器常量” | 沿用 CN 参考实现的适配层/协议层/状态层三层切分 |
| D6 | 目录读取 | 默认 `batch_get_detail_param`（POST）；`model_list` 仅在显式策略下使用 | `model_list` 是 GET 且带请求体（国际版生成客户端静态定义），`fetch` 禁止 GET 带 body；3.6.46 / 3.6.38 实测返回 400 / 业务码 4001，见 §5.3.2 |
| D7 | 客户端热刷新 | 默认**关闭**，仅 `options.clientRefresh` 或 `MAGPIE_TRAE_INTL_CLIENT_REFRESH=1` 开启 | 热刷新允许表当前仅 3.6.20（只做过临时副本语法检查，未在安装目录运行）；3.6.46 / 3.6.38 不在表内，拒绝安装 |
| D8 | `/health` | 无鉴权但默认脱敏：不返回模型 id/名称；CLI `models` 改用带标记的 `/v1/models` | CN 参考实现的 `/health` 暴露模型名，是已知风险 |
| D9 | 凭据模式 | 默认 `native`（AES-256-GCM 封套）；`plaintext` 仅显式 opt-in | CN 参考实现的因果链证明明文 AK 会在聊天时失败；国际版未验证，故保留开关但默认关闭 |
| D10 | 模型 id | 默认按**数字**发送 `id`/`custom_model_id`；`idType:'string'` 仅作探针回退 | 2026-11-21 实测：update 拒绝字符串 id（400），数字 id 200；3.6.46 / 3.6.38 目录回读 `custom_model_id` 同为 number；CN 同为 `Number` |
| D11 | 构建门控 | 双通道凭据：通道 1 为精确哈希白名单 `VERIFIED_BUILDS`（3.6.20 `dual-dll`；3.6.46 / 3.6.38 `harness-only`；`mainJs`/`mainJsSize` 仅测量元数据），命中后哈希/AAD 不符只抛 `_build_unsupported`、绝不回退；通道 2 为未列白 `3.6.x` 的 evergreen 结构唯一性 + **写云前目录 `ak` 的 AES-GCM 认证证明**，公开指纹写入 `verified-builds.json`；`MAGPIE_TRAE_INTL_STRICT_BUILD_GUARD=1` 在读缓存前拒绝未列白版本（profile 层默认读 env，bridge 无参调用同样生效）。热刷新允许表 `MAIN_SHA256_TABLE` 独立维护，当前仅含 3.6.20，evergreen/严格模式不授予热刷新权限 | 哈希在本机只读测量；evergreen 只放宽到结构唯一 + 账户目录证明，不猜密钥；3.6.46 / 3.6.38 热刷新运行时未验证（`out/main.js` 无 notifier 要求的字面 `vscode-file://vscode-app/` 前缀） |
| D12 | 取消补丁 | 不实现 | 只有 3.4.18 锚点证据 |

---

## 3. 系统上下文与模块图

```
┌──────────────────────────── Magpie 宿主（Bun / moejs）────────────────────────────┐
│  moejs: trae.agent.js  ── 纯描述符 + connect() ──▶ 写 connection.json               │
│  Bun:   index.mjs      ── 单例守护 ──▶ startHost + startModelSync (+ 可选热刷新)     │
└───────────────┬───────────────────────────────┬──────────────────────────────────┘
                │ read-only                     │ read-only
                ▼                               ▼
   ~/.config/magpie-trae-intl/            Trae 安装目录 + 用户数据
     connection.json  (宿主写)              resources/app/product.json
     managed-models.json                    modules/ai-agent/harness.dll
     local-credential.json                  modules/ai-agent/ai_agent.dll（仅 3.6.20）
     sync-status.json                       %APPDATA%/Trae/User/globalStorage/storage.json
     verified-builds.json                   （全部只读；客户端补丁是唯一例外，默认关）
     model-sync.lock
                │
                │ 读 connection + credential
                ▼
        ┌───────────────┐    HTTPS    ┌──────────────────────────────┐
        │  sync.mjs     │────────────▶│ Trae 账户/模型 API            │
        │  (api.mjs)    │◀────────────│ /api/ide/v1/{model_list,     │
        └───────┬───────┘             │ batch_get_detail_param,     │
                │ 状态                 │ add/update_custom_model}     │
                ▼                     └──────────────────────────────┘
        sync-status.json
                │ revision
                ▼
   Trae 主进程 notifier（可选补丁）──▶ vscode:main::sandbox-icubeModelManagementChange

   Trae 原生 LLM 客户端 ── HTTP ──▶ 127.0.0.1:3499/v1/chat/completions
                                       │ 换 Authorization 为 gatewayKey
                                       ▼
                             Magpie 本机网关 /v1/chat/completions
```

### 3.1 模块职责与所有权

| 文件 | 所有者 | 职责 | 允许依赖 |
| --- | --- | --- | --- |
| `src/constants.mjs` | 架构（冻结） | 唯一常量源：身份、端口、主机表、枚举、按版本构建允许表/凭据布局、AAD 指令模式、上限 | 无（纯数据） |
| `src/paths.mjs` | A | 目录/安装发现、`product.json` 归一化 | `constants` |
| `src/session.mjs` | B | 登录态读取、请求头构造 | `constants`、`vendor/codec`、`paths`(类型) |
| `src/credential.mjs` | B | 双通道 profile 派生（精确白名单 + evergreen 结构/候选优先级/严格模式）、目录证明、公开指纹缓存、GCM 编解码、本地 AK 缓存 | `constants`、`paths`(类型) |
| `src/api.mjs` | B | Trae 云端目录 + CRUD、origin 选择 | `constants`、`session`(类型) |
| `src/state.mjs` | A | 原子读写、锁、路径别名 | `constants`、`paths` |
| `src/sync.mjs` | B | 恢复日志状态机、期望/释放循环、revision | `api`、`credential`、`state`、`session` |
| `src/bridge.mjs` | A | 回环 HTTP 桥、准入、转发、健康信息 | `constants`、`paths` |
| `src/client-refresh.mjs` | A | 客户端入口补丁、备份、还原 | `constants`、`paths` |
| `src/refresh-notifier.cjs` | A | 主进程内广播（CJS，被复制进 Trae） | `node:fs`、`node:os`、`node:path`、Electron |
| `src/vendor/trae-client-codec.mjs` | B | 登录态解码（MIT，见 `THIRD_PARTY.md`） | `node:crypto` |
| `trae.agent.js` | A | moejs 描述符 + `connect()`（零 import） | 无 |
| `index.mjs` | A | Bun 伴生入口（只导出 default） | 桥/同步/补丁 |
| `cli.mjs` | A | 诊断命令 | 全部 |
| `restore.mjs` | B | 退出补偿 worker | `sync`、`state` |

> “所有者”只用于并行分工，不限制阅读。`constants.mjs` 是唯一共享写点，已冻结；任何新常量先改契约文档再改该文件。

---

## 4. 运行形态与生命周期

1. **宿主安装/启用**：Magpie 读取 `package.json` 的 `magpie.agent`，在 moejs 里加载 `trae.agent.js`，拿到 `agent` 描述符。包内的 `*.agent.js` **不会**被隐式发现。
2. **用户选择模型**：宿主调用 `connect({gateway, models})`，把返回值写到 `connection.json`。该文件是宿主资产，插件永不写。
3. **伴生进程启动**：宿主加载 `index.mjs` 的 default 函数。单例键 `Symbol.for('magpie.trae-intl.bridge.v1')`；重复调用直接返回 `{}`。启动顺序：可选客户端补丁 → 桥 → 同步器。
4. **常驻**：桥监听 `127.0.0.1:3499`（失败每 2 s 重试，`EADDRINUSE` 不打印）；同步器每 5 s 检查 `connection.json`，内容未变且距上次检查 < 60 s 则跳过。
5. **退出**：`process.once('exit')` 时 detached 启动 `restore.mjs <port>`，`windowsHide`、`stdio: ignore`、`unref()`。它只在“桥已断开 + 恢复日志存在”时补做一次释放。
6. **失败隔离**：补丁失败不影响桥/同步；同步失败不阻断启动；桥失败持续退避。

---

## 5. 数据流

### 5.1 接入（connect）

```
Magpie ──connect({gateway:{v1,key}, models})──▶ trae.agent.js
                                                   │ 纯映射，同步返回
                                                   ▼
                          { version:2, baseURL:gateway.v1, gatewayKey:gateway.key,
                            models:[{id,name,context,output,images,efforts}] }
                                                   │ 宿主写
                                                   ▼
                                     ~/.config/magpie-trae-intl/connection.json
```

- `gateway.v1`/`gateway.key` 缺失 → 抛可读错误（→ `trae_gateway_required`），宿主“什么都不写”。
- `connect` 不返回 `model`/`effort`：模型选择权留在 Trae（CN 参考实现同策略）。
- `connect` 不做 I/O、不读文件、不 `fetch`、不设定时器；moejs 里这些都不可用。

### 5.2 聊天请求

```
Trae 原生 LLM 客户端
  │ POST http://127.0.0.1:3499/v1/chat/completions
  │ 鉴权头 = 公开标记（由 Trae 解密模型 ak 后得到）
  ▼
bridge.mjs
  1 Origin 头存在            → 403（挡浏览器）
  2 socket peer 非回环        → 403
  3 Host 非 127.0.0.1/localhost/[::1] + 端口 → 403（挡 DNS rebinding）
  4 GET /health              → 200（脱敏）
  5 鉴权头 ≠ Bearer <LOCAL_TOKEN> → 401 local_auth_invalid
  6 路由不在 /v1/models、/v1/chat/completions → 404
  7 方法不匹配                → 405
  8 connection.json 不可读/不合契约 → 503
  9 body 非法 / 模型不在白名单 / 超限 → 400 / 404 / 413
  ▼
重建请求：同一 body 重新序列化，不转发任何入站头；
  鉴权头 → `Bearer <gatewayKey>`；UA → magpie-agent-trae-intl/0.2.0
  ▼
Magpie 本机网关 → 上游模型
  ▼
响应：只复制 content-type / content-encoding / retry-after，
  加 cache-control: no-store、x-accel-buffering: no；
  body 原字节 pipeline（不解析 SSE，保住工具参数分片、图片、usage）
```

- 上游状态码原样透传（含 429 + `retry-after`）。
- 连接/头超时 10 s、请求 30 s、上游**空闲**超时 600 s；客户端断开 → 销毁上游请求。
- 入站 `baseURL` 约束：`http(s)`、host ∈ 回环集合、无 userinfo/query/hash、pathname 去尾斜杠后为 `/v1`、端口 ≠ 桥端口。
- 桥不转发、不记录任何 Trae 云端头（cookie、acl-token、转发链）。

### 5.3 目录同步

```
startModelSync (5s tick)
  │ connection.json 内容变化 或 距上次 > 60s
  ▼
syncModels
  0 withLock(model-sync.lock)                     ← 拿不到即 sync_busy（静默）
  1 read connection.json                          ← 只读；不存在/坏 → 视为未连接
  2 read managed-models.json                      ← ENOENT 允许；其它错误 sync_file_unreadable
  3 未连接且无日志 → 返回 {state:'disconnected', models:0, warnings:[], revision:'', updatedAt}，不写 status、无 trust
  4 credentialMode() 只读一次；apiFactory({encodeEmptySecret})；账号哈希必须等于日志 account
  5 api.list()                                    ← 权威目录
  6 若 connected && native && 非自定义 credentialFactory：
     目录验证（verified/cached 直接通过；evergreen 必须有一条目录 ak 解密证明或显式 dual-dll provisional）
     ← 失败时尚未创建/改写 state、未进入 pending、零云写入；成功用升级 profile
  7 日志版本 1→2 原地升级（无 pending 时）
  8 恢复 pending（add → update → delete，最多一个）；断开时 pending update 仅 !applied 重放且省略空 sk
  9 期望循环：接管 / 创建 / 更新 / 跳过 / 告警（provisional 首个自产 add 回读要求解出 LOCAL_TOKEN 后升级）
 10 释放循环：删除自建 / 还原接管（省略未知 sk）/ 丢弃失联日志；不解析 profile
 11 revision = sha256(sorted [id, fingerprint])
 12 写 sync-status.json（成功可带白名单 trust）
  ▼
notifier（可选）读 status → 向匹配窗口广播 → 客户端自行重拉目录
```

失败语义：`syncModels` 抛机器码且不写 status；后台 `startModelSync` 写 `{state:'pending', code}`；前台 `cli.mjs sync` 只打印 `{error: code}` 并 exit 1，不改 status。

#### 5.3.1 恢复日志写入顺序（不可交换）

每条写操作固定为：**写 pending → 调云端 → 回读确认 → 清 pending 并落账**。这是 G3 的全部依据，沿用 CN 参考实现的成熟做法。

| pending | 写入时机 | 恢复动作 |
| --- | --- | --- |
| `add` | 创建前 | 用**精确三元组**（model + provider + baseURL）**且** name === display_name 查目录：0 条 → 清 pending 后重试创建；1 条 → 记为自建；>1 → `ambiguous_managed_model` |
| `update` | 更新/格式修复/还原前 | 按 id 找条目：缺失 → `trae_pending_model_missing`；未生效且指纹已变 → `trae_pending_model_edited`；已连接时 `!applied || credentialFormat===2` 重放 `expected`（空 SK 由 API encoder 编码）；断开时仅 `!applied` 重放，且 `expected.sk === ''` 时删除 `sk` 字段（非空 `sk` 保留），跳过纯格式修复；回读；`release` 为真时删除日志项 |
| `delete` | 删除前 | 条目仍在：指纹变了 → `trae_pending_model_edited`；否则再删；条目已不在 → 直接清日志 |

**断开/释放不解析 profile**：断开 pass 的 pending add/delete、remove、disconnect 释放、release-restore pending update 不调用 `encodeEmptySecret` 或 `profileFactory`；release-restore 的 `updateBody(..., {omitUnknownSecret:true})` 省略空/未知 `sk`，非空原始 `sk` 原样发送（非空不会触发 `TraeAPI.call` 的空 SK 编码）。这保证未列白/严格模式/缺 DLL 时仍能完成撤回。

#### 5.3.2 目录读取策略（国际版的关键差异）

| 策略 | 传输 | 适用 | 风险 |
| --- | --- | --- | --- |
| `batch`（默认） | `POST /api/ide/v1/batch_get_detail_param`，body 取 `BATCH_DEFAULTS`，**默认不带 `Request` 封套**（仅 `envelope:true` 探针时附加） | 与 3.6.20 / 3.6.46 / 3.6.38 原生模型目录同一路径；3.6.46 / 3.6.38 默认体实测仍返回 200 | 响应层级 `function_configs` 可能是对象而非 CN 的数组；`custom_config` 在 3.6.46 / 3.6.38 为 object、旧构建可能是 JSON 字符串；3.6.46 / 3.6.38 `custom_model_id` 为 number 且不回显 `sk` |
| `model_list`（备选） | `GET /api/ide/v1/model_list?type=`，**body 含 `Request`** | 条目是扁平结构；仅作探针/旧构建回退 | WHATWG `fetch` **禁止 GET 带 body**，必须用 `node:http` 专用传输；**3.6.46 / 3.6.38 实测返回 HTTP 400 / 业务码 4001（`trae_api_4001`）**；服务端是否容忍空 body 未验证 |
| `auto` | 先 batch，仅在 `trae_catalog_unknown` 时回退 model_list | 诊断/兼容 | 回退会多一次请求；不得在认证/网络错误时回退；3.6.46 / 3.6.38 上回退会失败 |

归一化目标见 `interfaces.md` 的 `CatalogEntry`：两种响应都必须还原出 `id / model / provider / name / ak / sk / baseURL / status / config / detail`。3.6.46 / 3.6.38 回读携带 `detail.model_hyper_params.max_tokens` / `prompt_max_tokens`、`custom_model_id` 为 number、`custom_config` 为 object 且不含 `sk`（归一为 `""`）。

#### 5.3.3 期望/释放判定

| 云端状态 | 日志状态 | 动作 |
| --- | --- | --- |
| `(model, provider, baseURL)` 匹配 0 条 | 无日志 | 创建（走 pending add） |
| 匹配 1 条 | 无日志 | 接管：先写 `{created:false, before, last}`，再改 |
| 匹配 >1 条 | 无日志 | `ambiguous_model_configuration`，零写入 |
| id 找不到 | 有日志 | 警告 `managed_model_removed_in_trae`，**保留日志** |
| 指纹 ≠ `last` | 有日志 | 警告 `model_edited_in_trae`，**跳过** |
| 元数据不匹配或 `credentialFormat` 缺失 | 有日志 | 更新（含一次格式修复），回读 |
| 期望集合不含该 model | 有日志且未手改 | 自建 → 删除；接管 → 按 `before` 还原（含原 `status`） |
| 账号哈希不同 | 有日志 | `trae_account_changed`，**任何写入前失败** |

指纹（v2，修复 CN 指纹的盲区）：

```
fingerprint(entry) = JSON.stringify({
  configuration: { model, name, baseURL, status, provider,
                   authType, configSource, customModelType, detail, config },
  credential: sha256(`${ak || ''}\u0000${sk ?? ''}`)
})
```

`config` 是解析后的 `custom_config` 对象（3.6.46 / 3.6.38 为 object，旧构建可能是 JSON 字符串）；指纹显式覆盖 `model/name/baseURL/status/provider/authType/configSource/customModelType/detail/config`，其中 `config` 在取哈希前剥离 `ak`/`sk`。`credential` 把 `ak` 与 `sk` 用 `\u0000` 分隔后拼接取哈希，**连 SK 一起覆盖**：目录返回 SK 时，用户对 SK 的手改也能被检测（3.6.46 / 3.6.38 不回显 SK，归一为空串；实现见 `src/sync.mjs` 的 `fingerprint()`）。`id` 不进指纹（id 是身份，不是内容）。

期望比对（`desiredMatches`）在精确三元组 `(model, provider, baseURL)`、`ak`、显示名、`status`、`multimodal`、`max_turn` 之外，比较目录回显的 `model_hyper_params`：

- 3.6.20 回显 `thinking_enable` / `reasoning_param`，不回显 `max_tokens` / `prompt_max_tokens`；
- 3.6.46 / 3.6.38 还会回显 `max_tokens` / `prompt_max_tokens`，因此这些请求字段只要出现在回读中就会被比较，不一致会触发 update；
- 未回显的请求字段跳过（无法验证，也避免与服务端保留值形成更新死循环）；`thinking_enable` 请求为 `0` 时允许回显为缺失或 `0`，请求为 `1` 时必须回显 `1`；`reasoning_param` 必须与请求一致。

### 5.4 热刷新（可选）

```
syncModels 写 sync-status.json {state:'synced'|'disconnected', revision:64hex}
        │
notifier（Trae 主进程内，1s tick）
        │ 过滤：未销毁 && URL 前缀匹配 && 未在加载主框架
        │ 去重：window.id → revision
        ▼
window.send('vscode:main::sandbox-icubeModelManagementChange',
            { detail: { type:'update', model:{}, openSource:'magpie',
                        source:'magpie', revision } })
```

国际版的自身调用只发 `{detail:{type,model,openSource}}`，消费方只把事件当“需要刷新”的信号、不读 payload。本插件发送**超集**，同时保留 `source/revision` 便于诊断。

热刷新通道与载荷在 3.6.20 上实测；3.6.46 / 3.6.38 的 `out/main.js` 仍以单一 `//# sourceMappingURL` 锚点结尾，但其中没有通知器要求的字面窗口前缀 `vscode-file://vscode-app/`（只有无斜杠的 origin 字符串与 authority=`vscode-app` 的 URI 构造），运行时窗口匹配未验证。因此热刷新允许表只含 3.6.20，3.6.46 / 3.6.38 在第一次写之前即被拒绝；3.6.20 的真实客户端加载时序、通道接收与运行行为也**尚未端到端验证**（仅临时副本语法检查），默认关闭策略不变。

### 5.5 凭据派生（双通道）

```
product.json.appVersion
├─ 命中 builds/VERIFIED_BUILDS（通道 1：精确哈希白名单）
│  按 layout：dual-dll（3.6.20）或 harness-only（3.6.46 / 3.6.38）
│  harness.dll：标记 "key too shortrandom too short" 前 84 hex → h
│  dual：ai_agent.dll 标记 ...crypto.rs 前 94 hex → a；a[0:64]===h[0:64] && a[74:94]===h[64:84]；AAD=a[64:74]
│  harness-only：仅 harness.dll；唯一 AAD 指令模式（48 B8 <8 digits> 48 89 44 24 20 66 C7 44 24 28 <2 digits>）
│  整文件 SHA-256 与 aadSha256 必须命中允许表；任何不符只抛 _build_unsupported，绝不回退
└─ 未命中（通道 2：evergreen，仅未列白 3.6.x 且 strict 关闭）
   1 strict 或版本不匹配 ^3\.6\.\d+$ → 在读取 verified-builds.json 前抛 _version_unsupported
   2 stat harness.dll 必须存在；ai_agent.dll 可选
   3 候选 H：harness.dll 唯一 84-hex 前缀 + 唯一 AAD 立即数；失败只使候选 H 无效
   4 候选 D：ai_agent.dll 存在时唯一 94-hex 前缀 + 交叉不变量；失败只使候选 D 无效
   5 选择：仅 H→harness-only；仅 D→dual-dll；两者有效且 AAD 相同→优先 harness-only；
        两者有效 AAD 不同或均无效→_profile_unknown
   6 往返自检 LOCAL_TOKEN/空串 → 失败 _self_check_failed
   7 计算 harnessSha256/aiAgentSha256(仅 dual)/aadSha256=sha256(aad)（两种布局恒计算）
   8 全字段匹配 verified-builds.json → trust=cached；否则 trust=evergreen；verified 对应 true/false

key = hex(h[0:64])（32B）；salt = hex(h[64:84])（10B）；key[0..8) ^= salt[0..8)；擦除 salt
```

- **白名单通道**：每个允许表项必须声明 `layout`：`dual-dll`（3.6.20，含 `harness`/`aiAgent`/`mainJs`/`mainJsSize`）或 `harness-only`（3.6.46 / 3.6.38，含 `harness`/`aadSha256`/`mainJs`/`mainJsSize`，无 `aiAgent`）。`mainJs`/`mainJsSize` 仅测量元数据，不授予热刷新权限（热刷新只读取独立维护的 `MAIN_SHA256_TABLE`）。layout 未知或缺少必需字段 → `trae_credential_build_unsupported`；整文件 SHA-256/AAD 摘要不符 → `trae_credential_build_unsupported`，**不回退 evergreen 或缓存**。harness-only 的 AAD 缺失/重复/非数字 → `trae_credential_profile_unknown`；缺失必需 DLL → `trae_installation_unavailable`。
- **evergreen 通道（安全权衡）**：只接受未列白 `3.6.x` 且严格模式关闭的构建。整文件哈希不再内置，改为结构唯一性（唯一 marker/前缀、双库交叉不变量、唯一 AAD 立即数、往返自检）+ **写云前目录 `ak` 的 AES-GCM 认证证明**（`verifyCredentialProfileAgainstCatalog`）。构造恶意 DLL 理论上仍可能满足结构，但必须让账户目录中至少一条真实 `ak` 用派生 key/AAD 解密成功才能写云；空目录/全不可解默认拒绝。账户证明允许任意明文；冷启动自产条目用 `requirePlaintext:LOCAL_TOKEN` 防止非自产明文误升级。
- **候选优先级**：harness 存在唯一内联 AAD 时优先标为 harness-only，残留且与 harness 交叉匹配的 `ai_agent.dll` 不会把 harness-only 变成 dual-dll，也不会获得 dual-dll 的 provisional 资格；双候选 AAD 冲突或零候选直接 `trae_credential_profile_unknown`。
- **严格模式**：`MAGPIE_TRAE_INTL_STRICT_BUILD_GUARD=1` 默认在 profile 层读取（注入 env 亦可，显式布尔选项覆盖）；对未列白 3.6.x 在查询任何缓存前即抛 `trae_credential_version_unsupported`；bridge 无参 `readNativeCredentialProfile()`、sync、doctor 统一生效。
- **公开指纹缓存**：`verified-builds.json`（`BUILD_CACHE_VERSION=1`）键 `win32:<arch>:<version>:<layout>`，条目固定 `{version,platform,arch,layout,harness,aiAgent,aadSha256,verifiedAt}`；dual-dll 同时比对 harness 与 aiAgent，harness-only `aiAgent` 恒 `null` 且只跟踪 harness；每次启动仍重扫重算哈希，缓存只跳过目录 ak 证明；不存 key/salt/AAD 明文/token；原子写 0700/0600，写失败不阻断已完成的证明。同一进程 verify 升级后返回/缓存 `cryptographically_verified`；只有新进程/新模块实例读取磁盘缓存才得到 `trust='cached'`。
- **模块缓存键**包含 `version`、`layout`、跟踪文件路径/size/mtime、`strict`、`cacheFile`、`builds` 身份（WeakMap 编号）；`identity` 字符串格式保持 `${version}|file:size:mtimeMs...`。harness-only 的 identity 只跟踪 `harness.dll`。profile `id` 仍为 `trae-intl-<version>:<harnessSha256>`；`aadSha256` 两种布局恒计算；返回对象冻结，附加 `trust`/`verified`/`layout`/`platform:'win32'`/`arch:process.arch`。
- `localCredential` 复用以当前 profile 能把缓存的 `ak` 解密回 `LOCAL_TOKEN` 为准，不比较 profile id：3.6.20 与 3.6.46 / 3.6.38 派生出的 key/AAD 一致，升级后直接复用旧封套，避免无谓轮换 AK 触发对所有既有模型的更新。
- 扫描用 1 MiB 分块 + 跨块窗口，内存有界；**不使用固定偏移**（偏移是构建相关的）。仓库与文档绝不保存真实 AAD 明文，只保存通用指令模式字节与 `aadSha256` 摘要。
- AEAD 与封套参数不变：AES-256-GCM，key 32B、AAD 10B、nonce 12B、tag 16B；空 SK 与 AK 使用同一封套布局 `base64(nonce[12] || ct || tag[16])`，空串 → 40 个 base64 字符。国际版只验证了 AK，因此 `sk` 的编码封装默认开启但在诊断里标记为未验证。
- **目录验证**：sync 在 `api.list` 后、创建/升级日志及任何写云前调用 `verifyCredentialProfileAgainstCatalog(profile, remote, {allowEmpty, cacheFile})`。verified/cached 直接通过；evergreen 需至少一条非空 `ak` 解密成功（否则 `trae_credential_key_unverified`，零写云、不创建/改写 state）；空目录默认 `trae_credential_empty_catalog_unverified`，仅显式 `allowEmpty` 且 `layout==='dual-dll'` 返回 `empty_catalog_provisional`（不写缓存）。`allowUnverifiedEmptyCatalog` 选项默认读取 `ENV.allowUnverifiedEmptyCatalog === '1'`；harness-only（含残留 `ai_agent.dll` 被判 harness-only）永不 provisional。成功返回新的冻结升级 profile（`cryptographically_verified`）、写公开缓存。

---

## 6. 状态文件与磁盘布局

`~/.config/magpie-trae-intl/`（目录 `0700`，文件 `0600`）：

| 文件 | 写入者 | 读取者 | 内容 | 是否含凭据 |
| --- | --- | --- | --- | --- |
| `connection.json` | **Magpie 宿主** | 桥、同步器 | `{version:2, baseURL, gatewayKey, models[]}` | **含 gatewayKey**；插件只读、不复制 |
| `managed-models.json` | `syncModels` | `syncModels`、`restore` | 日志 + `pending`（`interfaces.md` §15.2） | `before` 含服务器返回的 ak 封套（密文） |
| `sync-status.json` | `syncModels`/`startModelSync` | 桥、notifier、CLI | 成功：`{state,models,warnings,revision,updatedAt,origin,trust?}`；失败：`{state:'pending',code,updatedAt}` | 否 |
| `verified-builds.json` | `verifyCredentialProfileAgainstCatalog`/`recordVerifiedBuild` | `readNativeCredentialProfile`、`doctor` | `{version:1, builds:{'win32:<arch>:<version>:<layout>': {version,platform,arch,layout,harness,aiAgent,aadSha256,verifiedAt}}}` | 否（仅公开构建指纹；不含 key/salt/AAD 明文/token） |
| `client-refresh-status.json` | notifier | 诊断 | `{revision,windows,notifiedAt}` | 否 |
| `local-credential.json` | `localCredential` | `localCredential` | `{version:1, mode, profile, ak}` | 是（本机可解的标记封套） |
| `model-sync.lock` | `withLock` | `withLock` | `{pid,key}` | 否 |
| `client-backups/<version>/main.original.js` | `installClientRefresh` | `restoreClient` | 客户端入口原文 | 否 |
| `client-backups/<version>/manifest.json` | `installClientRefresh` | 诊断 | `{state,version,changed,backup,updatedAt}` | 否 |

**绝不落盘**：JWT、refreshToken、userId、deviceId、gatewayKey、DLL 派生 key/salt/AAD、模型明文 SK。

---

## 7. 状态机与关键不变量

```
pending = null
  ├─ 需要新增 ─▶ pending=add ──成功──▶ entries[model]={id,created:true,last,credentialFormat:2}
  │                          └─异常/丢响应──▶ 下次 tick 按精确三元组 + name 查目录
  ├─ 需要更新 ─▶ pending=update ──成功──▶ last=fingerprint(entry)
  │                          └─异常/丢响应──▶ 下 tick 校验指纹后重放（幂等）
  └─ 需要删除 ─▶ pending=delete ──成功──▶ 删除 entries[model]
                             └─异常/丢响应──▶ 条目在→校验后重删；不在→清日志
```

| # | 不变量 | 违反时的后果 |
| --- | --- | --- |
| I1 | 任何云端写之前，pending 已落盘 | 丢响应会重复创建/误删 |
| I2 | pending 最多一个 | 恢复顺序不确定 |
| I3 | 只释放日志里存在的条目 | 会删用户的模型 |
| I4 | 账号哈希不匹配 → 零写入 | 跨账号误改 |
| I5 | 指纹每次成功写入后更新 | 下一次 tick 把正常条目当手改或反之 |
| I6 | 手改条目只告警、不动 | 覆盖用户编辑 |
| I7 | 回读最多 6 次 × 200 ms，失败即保留 pending | 提前落账导致不一致 |
| I8 | `withLock` 覆盖整个 `syncModels` | 并发重复写 |
| I9 | 写文件一律 tmp + wx + rename | 半截 JSON |
| I10 | `connection.json` 只读 | 覆盖宿主的密钥 |
| I11 | revision 只由目录内容决定，不含原始凭据 | 每次 tick 都触发刷新 |
| I12 | 桥只转发 `connection.models` 白名单中的模型 | 任意模型名被代理 |

---

## 8. 失败模式

错误约定：`Error.message` 就是机器码（匹配 `^[a-z][a-z0-9_]*$`），同时挂 `err.code`；对外日志/状态只允许白名单化后的码。完整表见 `interfaces.md` §16。

| 阶段 | 情况 | 行为 |
| --- | --- | --- |
| 启动 | 补丁安装失败 | 捕获，打印白名单码（否则 `trae_client_refresh_install_failed`），继续启动 |
| 启动 | 端口被占 | 每 2 s 重试；非 `EADDRINUSE` 只打印一次通用提示 |
| 启动 | 同步器失败 | 后台 `startModelSync` 写 `sync-status.json = pending`，入口仍返回 `{}`；前台 `cli.mjs sync` 失败只打印 `{error:code}` 并 exit 1，**不改 status** |
| 会话 | 未登录 / token 过期 / 设备键不唯一 | `trae_not_signed_in` / `trae_sign_in_expired` / `trae_device_unavailable`；零写入 |
| 凭据 | 白名单命中但哈希/AAD 不符 | `trae_credential_build_unsupported`；绝不回退 evergreen/缓存 |
| 凭据 | 未列白 3.6.x 且 strict 开启或版本非 3.6.x | `trae_credential_version_unsupported`（在读缓存前）；零写入 |
| 凭据 | evergreen 结构/候选不符 | `trae_credential_profile_unknown` / `trae_credential_self_check_failed`；零写入，绝不猜测 key |
| 凭据 | evergreen 目录证明：无 ak 可解或空目录未允许 | `trae_credential_key_unverified` / `trae_credential_empty_catalog_unverified`；在创建/改写 state 与任何云写入前失败 |
| 断开 | 未列白/严格模式/缺 DLL 时的撤回 | pending update 省略空 `sk`、跳过纯格式修复、release 省略未知 SK；不解析 profile，照常完成删除/还原 |
| 目录 | 响应形状未知 | `trae_catalog_unknown`；auto 策略可回退一次 model_list（3.6.46 / 3.6.38 上会得到 `trae_api_4001`） |
| 目录 | 分组 `error_code` | `trae_catalog_<code>`；零写入 |
| CRUD | HTTP 非 2xx / `code !== 0` | `trae_api_<code|status>`；pending 保留 |
| CRUD | 回读不确认 | `trae_model_{create,update,delete,restore}_unverified`；pending 保留 |
| 恢复 | 条目被手改 | `trae_pending_model_edited`；保留用户改动并保留 pending（下次仍会尝试，直到用户/插件状态稳定） |
| 桥 | connection 缺失/坏/断开 | 503 + 统一文案；零上游请求 |
| 桥 | 上游连接失败 | 未发头 → 502；已发头 → 销毁响应 |
| 桥 | 客户端取消 | 销毁上游请求，不记录成功 |
| 退出 | 补偿 worker 失败 | 全部吞掉；下次启动重试 pending |

---

## 9. 与 CN 版的差异

| 维度 | CN v0.3.4 | INTL 0.2.0 | 依据 |
| --- | --- | --- | --- |
| 安装发现 | 固定 `%LOCALAPPDATA%/Programs/Trae CN/...` | 注册表 + 三个回退目录 + 校验 `applicationName=trae`（存在时）、`providerCode=i18n`、`packageType=TRAE_I18N`；`readProduct` 同样拒绝存在且非 `trae` 的 `applicationName` | CN 源码常量；国际版在本机实测注册表与目录 |
| 用户数据目录 | `%APPDATA%/Trae CN`、`~/.trae-cn` | `%APPDATA%/Trae`、`~/.trae` | `product.json` 的 `dataFolderName=.trae` |
| 模型 API origin | `https://trae-api-cn.mchost.guru` | `https://<region host>`，SG=`coresg-normal.trae.ai`、normal=`core-normal.trae.ai`、US=`coreva-normal.trae.ai`、USTTP=`core-normal.traeapi.us` | 国际版 `product.json` bootConfig |
| origin 选择依据 | 源码常量 | `userRegion.region` → `bootConfig.agent`，缺失回退 `normal`；**不是** `auth.host` | 国际版生成客户端定义 + 完成日志实测 |
| 目录接口 | `batch_get_detail_param`，CN 的 5 个 `functions` | 默认 batch，`functions` 可配置（生成客户端示例 `['chat','builder']`）；备选 `model_list` 仅作探针/旧构建回退（3.6.46 / 3.6.38 实测 HTTP 400 / 业务码 4001） | CN 源码；国际版生成客户端定义与 2026-11-21 实测；3.6.46 / 3.6.38 只读实测 |
| 响应层级 | `function_configs` 为数组，元素含 `config_info_list` | `function_configs` 可能是**对象**（按 function 名）；`custom_config` 在 3.6.46 / 3.6.38 为 object（含 `is_custom_base_url` / `is_custom_model_id`），旧构建可能是 JSON 字符串；`custom_model_id` 在 3.6.46 / 3.6.38 为 number；3.6.46 / 3.6.38 回读 `detail` 含 `max_tokens` / `prompt_max_tokens` / `max_turn` 且不回显 `sk` | 国际版 2026-11-21（3.6.20）与 3.6.46 / 3.6.38 只读实测响应 |
| 请求封套 | 无 | 目录调用**默认不带** `Request`（`envelope` 默认关，仅探针开）；CRUD 生成客户端不带 | 已实测（2026-11-21）：带 `Request` 400、无 `Request` 200（§13.2）；3.6.46 / 3.6.38 再次确认默认体 200、带封套仍被拒 |
| 模型 id | `Number(entry.id)` | 默认数字 id；`idType:'string'` 仅作探针回退；3.6.46 / 3.6.38 回读 `custom_model_id` 为 number | 国际版实测（§14.1）与 3.6.46 / 3.6.38 只读回读 |
| `custom_model_type` | `''` | `''`（UI 的 `other`，选择 other 时省略/空） | 国际版 UI 定义 |
| 思考参数 | `reasoning_effort` | 同；按 provider 有默认映射表 | 国际版 UI 默认映射 |
| 凭据版本门控 | 3.4.18 / 3.4.20 白名单 + 通用 3.4.x 结构通道（行为级参考，未复制代码/常量） | 精确白名单 3.6.20（`dual-dll`）/ 3.6.46 / 3.6.38（`harness-only`）；未列白 `3.6.x` 在严格模式关闭时走 evergreen 结构通道 + 写云前目录 `ak` 证明 + `verified-builds.json` 公开指纹缓存；严格模式在缓存前拒绝未列白版本；不照搬 CN 主机/路径/协议/常量 | 两侧各自客户端只读测量；国际版独立实现，许可边界见 §10 |
| 白名单回退 | 白名单失败即失败 | 命中 `VERIFIED_BUILDS` 后哈希/AAD 不符只抛 `_build_unsupported`，绝不回退 evergreen/缓存；缓存全字段匹配（harness + aiAgent + aadSha256 + layout/arch/version/platform） | 防止缓存/结构通道绕过精确哈希 |
| `main.js` 哈希 | 3.4.18 / 3.4.20 | 3.6.20（`3381118 B`，在热刷新允许表内）；3.6.46（`4437842 B`）与 3.6.38（`4068418 B`）仅测量元数据，不在热刷新允许表内 | 本机只读测量（见 `src/constants.mjs`） |
| 热刷新安装 | 默认开启 | **默认关闭**（D7），可显式开启/还原；热刷新允许表当前仅 3.6.20，3.6.46 / 3.6.38 拒绝安装 | 3.6.20 仅临时副本语法检查；3.6.46 / 3.6.38 无 notifier 要求的字面窗口前缀，运行时未验证 |
| 刷新载荷 | `{detail:{source,revision}}` | 超集 `{type,model,openSource,source,revision}` | 国际版完成日志实测 |
| 刷新通道 | 同名 | 同名（3.6.20 实测；3.6.46 / 3.6.38 仅静态确认 `out/main.js` 仍有单一 `sourceMappingURL` 锚点，窗口前缀未核对，不在热刷新允许表） | 国际版 3.6.20 实测与 3.6.46 / 3.6.38 静态核对 |
| `/health` | 返回模型 id/名称 | 默认脱敏；模型目录走带标记的 `/v1/models` | CN 的公开 `/health` 是已知风险 |
| 账号/设备头 | 带 `x-uid`、`x-cloudide-token` | 不发 `x-uid`、不发 `x-cloudide-token`；只发 JWT + 设备/版本/区域头；3.6.46 / 3.6.38 会话头字段兼容（`x-app-version` / `x-ide-version=3.6.46` 或 `3.6.38`、`x-ide-version-code=20260212`） | 最小化凭据面，见 `interfaces.md` §3.2；3.6.46 / 3.6.38 只读核对 |
| 取消补丁 | 有（3.4.18） | 无 | D12 |

**刻意保持不变**（复用 CN 的成熟部分）：桥的准入顺序、原始流管道、状态码透传、pending FSM、created/adopted 二分、账号绑定、锁、revision、退出补偿。

---

## 10. 安全与隐私

### 10.1 数据分级

| 级别 | 例子 | 规则 |
| --- | --- | --- |
| 公开 | 包名、版本、端口、回环标记、主机名、构建哈希与 `aadSha256` 摘要、通道名 | 可进文档/测试/日志 |
| 本机敏感 | 安装路径、模型 id/名称、`connection.json`（含 gatewayKey）、`managed-models.json`、`local-credential.json` | 可落盘（`0600`），**不进** `/health` 默认输出、不进错误消息、不进 issue 模板 |
| 永不落盘/输出 | JWT、refreshToken、userId、deviceId、DLL key/salt/AAD 明文、明文 AK/SK、gatewayKey 副本 | 只存在于内存；调试打印前必须白名单化 |

### 10.2 边界

1. **回环标记不是密钥**：它只在本机回环有效；真正的边界是回环监听 + 无 Origin + Host 校验 + 模型白名单 + 只向本机 Magpie 发送 `gatewayKey`。
2. **`gatewayKey`**：只从 `connection.json` 读进内存，只写入上游请求头；桥的错误、日志、`/health`、`sync-status.json` 一律不含它。
3. **`/health` 脱敏**：默认不返回模型 id/名称；`?models=1` 也不返回（只有 `/v1/models` 在带标记时返回）。CN 参考实现的公开 `/health` 是已知风险，本设计主动收窄。
4. **`local-credential.json`**：内容是用本机 DLL 派生密钥加密的回环标记；离开本机不可解。仍按凭据文件权限处理（`0700`/`0600`）；仅当当前 profile 无法把缓存封套解密回 `LOCAL_TOKEN` 时才重新编码（兼容构建升级不轮换 AK）。
5. **恢复日志的 `before`** 含服务器返回的 ak 封套（密文）。它用于还原接管条目；不还原就无法把用户原来的模型配置放回去。该文件必须按凭据处理。
6. **错误消息**：只允许机器码；上游响应体不进入错误消息（可能含账户信息）。桥对客户端只回通用文案。
7. **测试夹具**：只用合成封套与明显假值（如 `test-only-placeholder`）；不得使用真实 `storage.json`、真实 DLL 派生结果或真实 gatewayKey。
8. **不做遥测**、不访问除 Trae 账户 API 与 Magpie 本机网关以外的地址。
9. **evergreen 放宽边界**：只放宽未列白 3.6.x 的整文件哈希门控，改为结构唯一性（唯一 marker/前缀、双库交叉不变量、唯一 AAD 立即数、往返自检）+ 写云前目录 `ak` 的 AES-GCM 认证证明；恶意 DLL 理论上仍可能满足结构，但必须让账户目录至少一条真实 `ak` 解密成功才能写云；空目录/全不可解默认拒绝，未验证 profile 无法写云，也不会被 `localCredential` 以外路径写盘。
10. **候选优先级防降级绕过**：harness 存在唯一内联 AAD 时优先 harness-only，残留且交叉匹配的 `ai_agent.dll` 不会让 harness-only 获得 dual-dll 的 provisional 资格；双候选 AAD 冲突失败关闭。
11. **缓存完整性**：`verified-builds.json` 仅存公开指纹；dual-dll 条目同时匹配 `harness`、`aiAgent`、`aadSha256`，harness-only `aiAgent=null` 且只跟踪 harness；缓存键含 `layout`/`arch`/`version`；每次启动重扫重算，缓存只免目录证明；严格模式先于缓存拒绝；篡改任一 DLL 或缓存字段即退回 evergreen 重新证明；原子写 0700/0600。
12. **断开释放安全**：断开/释放路径不要求可读 profile；pending update 仅在 disconnected 时省略空 `sk`、跳过纯格式修复；不会把未知 `sk` 覆盖为空明文，也不会因未列白/严格模式/缺 DLL 阻塞撤回；生产 TraeAPI 接线测试锁定 `encodeEmptySecret` 调用边界。
13. **目录证明不落盘**：只把账户既有 `ak` 密文读入内存尝试解密，不记录/不打印/不落盘；匹配允许任意明文（账户证明），冷启动自产条目用 `requirePlaintext=LOCAL_TOKEN` 防止非自产明文误升级。
14. **产品身份强化**：`readProduct` 拒绝存在且非 `trae` 的 `applicationName`；CN 目录继续 `trae_product_not_international`。区域主机、请求头、batch 目录、数字 id、空 SK 编码、AK 解密复用、恢复接管省略未知 SK、plaintext opt-in 均保留。
15. **许可边界**：CN 参考为 MITNC-1.0（其 package.json/README 元数据仍写 MIT，存在不一致）；本项目同样采用 MITNC-1.0 且许可文本沿用自该仓库，仍只做行为级独立重写、不复制源码/主机/路径/协议常量/文档，并在 README 致谢参考实现；evergreen 思路参考公开行为但不照搬 CN 代码。

### 10.3 威胁模型（摘要）

| 威胁 | 缓解 | 残余风险 |
| --- | --- | --- |
| 本机任意进程调用桥 | 回环 + Host/Origin + 标记 + 模型白名单 | 标记是公开常量；同用户进程仍可调用（与 CN 相同） |
| 浏览器页面打本机端口 | `Origin` 头存在即 403 + Host 校验 | 无 |
| 恶意插件读配置目录 | 文件 `0600` | 同用户进程可读（平台限制） |
| 恶意模型把桥当开放代理 | 只允许 `connection.models`；只转发到 `connection.baseURL` | 无 |
| 日志泄漏 | 白名单码、无响应体、`/health` 脱敏 | 用户自行上传 `connection.json` 的风险需文档提示 |
| 未验证客户端被补丁 | 凭据/热刷新两张允许表分离；热刷新按版本 + `main.js` 哈希门控；默认关闭；evergreen 不授予热刷新权限 | 热刷新允许表仅 3.6.20（运行时未验证）；3.6.46 / 3.6.38 拒绝安装 |
| 未列白 3.6.x 客户端派生密钥 | 默认严格模式可拒绝；非严格时结构唯一性 + 往返自检 + 写云前目录 `ak` 认证证明；空目录默认拒绝，仅 dual-dll 可显式 provisional | 构造满足结构的恶意 DLL 仍需账户目录 ak 可解；provisional 写入后回读 `requirePlaintext=LOCAL_TOKEN` 才算升级 |
| 缓存篡改/缓存绕过严格模式 | 严格检查先于缓存；白名单失败不回退缓存；缓存全字段匹配（harness/aiAgent/aadSha256/version/platform/arch/layout）；仅公开字段 | 同用户进程可写缓存文件，但写错字段只会退回 evergreen，不会获得额外权限 |
| 断开撤回被 profile/严格模式阻塞 | 断开/释放不解析 profile，省略空 sk、跳过纯格式修复，release 省略未知 sk | 需保持生产 TraeAPI 接线测试覆盖 |

---

## 11. 与 Magpie 宿主契约的对齐

| 契约点 | 本设计 |
| --- | --- |
| `magpie.agent` 声明 | `package.json` 指向 `./trae.agent.js` |
| moejs 无 Node API | 描述符零 import、`connect` 纯函数 |
| `connect` 预算 ~0.7 s | 只做数组 map 与字符串拼接 |
| 每个导出函数都会被调用 | `index.mjs` 只导出 default；`trae.agent.js` 只导出 `agent`/`connect` |
| `library.mcp` 必须带 `mcpFormat` | 一次写全四项，`mcpFormat: 'claude'` |
| `~`/`$VAR` 展开、未定义变量为空串 | 描述符用 `$APPDATA`/`~`；运行时路径由 `paths.mjs` 解析，不依赖展开 |
| `magpie.options` 只是建议值 | 入口自己 `options.port ?? 3499` |
| 包内 `*.agent.js` 不被发现 | 不依赖隐式扫描 |

> 上表各契约行为均在开发期对 Magpie 0.1.4596 宿主逐一核对，并与官方插件文档（<https://usemagpie.ai/docs/zh/plugins>）对齐。

---

## 12. 并行实现分工

两个实现者按文件所有权并行，唯一共享写点是已冻结的 `src/constants.mjs`。

| 实现者 A（运行时/桥） | 实现者 B（协议/同步） |
| --- | --- |
| `src/paths.mjs`、`src/state.mjs` | `src/session.mjs`、`src/vendor/trae-client-codec.mjs` |
| `src/bridge.mjs` | `src/credential.mjs` |
| `src/client-refresh.mjs`、`src/refresh-notifier.cjs` | `src/api.mjs` |
| `index.mjs`、`cli.mjs`、`trae.agent.js` | `src/sync.mjs`、`restore.mjs` |

测试文件也按所有者拆分，避免同文件冲突：

- A：`test/bridge.test.mjs`、`test/client-refresh.test.mjs`、`test/cli.test.mjs`
- B：`test/session.test.mjs`、`test/credential.test.mjs`、`test/codec.test.mjs`、`test/api.test.mjs`、`test/sync.test.mjs`
- 共享：`test/skeleton.test.mjs`（只断言契约，不随实现变化）

集成顺序：

1. A：`paths` + `state`（B 的同步器需要落盘）
2. B：`session` + `credential`（可先用注入的 codec/profile 单测）
3. B：`api`（用假 transport 单测两种目录形状）
4. B：`sync`（用假 api/credential 覆盖 pending 全表）
5. A：`bridge`（独立于 Trae，可先用假 `connection.json` 端到端）
6. A：`index` + `cli` + `restore`（串联）
7. A：`client-refresh` + notifier（默认关，单独测）
8. 合并：跑 `npm test && npm run check && npm run privacy && npm run pack:check`

接口变更规则：先改 `docs/design/interfaces.md`，再改 stub 签名，最后改实现；`constants.mjs` 的键名一旦发布不得复用为别的含义。

---

## 13. 验证边界

### 13.1 已核实（开发期只读核对）

| 事实 | 证据 |
| --- | --- |
| 本机 Trae 国际版 3.6.20（`providerCode=i18n`、`packageType=TRAE_I18N`）与 3.6.46 / 3.6.38 的安装元数据 | 本机安装目录的 `product.json` |
| 3.6.20 的 `harness.dll` / `ai_agent.dll` / `out/main.js` 与 3.6.46 / 3.6.38 的 `harness.dll` / `out/main.js` 大小与 SHA-256；3.6.46 / 3.6.38 `aadSha256` AAD 摘要 | 本机只读测量（值见 `src/constants.mjs`） |
| 3.6.46 / 3.6.38 安装布局：`modules/ai-agent` 只有 `harness.dll`，无 `ai_agent.dll`；`out/main.js` 末尾仍有唯一 `sourceMappingURL` | 本机安装目录只读核对 |
| `storage.json` 的 codec 可解码，字段与区域值取值；3.6.46 / 3.6.38 会话头兼容（`Cloud-IDE-JWT`、`x-app-version` / `x-ide-version=3.6.46` 或 `3.6.38`、`x-ide-version-code=20260212`、`x-user-region=SG`） | 本机 `storage.json` 实际解码与 3.6.46 / 3.6.38 只读核对 |
| 凭据布局：3.6.20 双 DLL / 94 位前缀 / AAD=`prefix[64:74]`；3.6.46 / 3.6.38 harness-only / 84 位前缀 / 唯一 AAD 指令模式 + `aadSha256`；AES-256-GCM 封套参数一致 | 本机只读测量与 DLL 凭据派生/封套往返核对（合成夹具见 `test/credential.test.mjs`） |
| 3.6.46 / 3.6.38 模型目录：默认 `batch_get_detail_param` 请求体返回 200；`GET model_list?type=` 返回 HTTP 400 / 业务码 4001；回读 `custom_model_id` 为 number、`custom_config` 为 object、含 `max_tokens`/`prompt_max_tokens`、无 `sk` | 3.6.46 / 3.6.38 只读实测响应；3.6.46 另通过阻断写请求的同步检查（`synced`、0 次写入） |
| 模型管理端点/字段名（生成客户端静态字符串） | 国际版生成客户端定义 |
| 原生模型服务方法表与 `model_mgr.rs` 使用 batch | 国际版客户端静态字符串 |
| 热刷新通道名与转发路径 | 国际版 3.6.20 完成日志实测；3.6.46 / 3.6.38 仅静态确认插桩锚点，且其 `out/main.js` 没有通知器要求的字面窗口前缀 `vscode-file://vscode-app/` |
| `out/main.js` 追加 `import()` 通过 `node --check` | 3.6.20 / 3.6.46 / 3.6.38 临时副本实际运行 |
| 安装发现顺序与 PowerShell 脚本结果 | 本机 PowerShell 实测 |
| Magpie 对 agent/connect/library/options 的契约 | Magpie 0.1.4596 宿主行为核对与官方插件文档 |

### 13.2 未核实（设计如何兜底）

| 缺口 | 兜底 |
| --- | --- |
| ~~模型 API 的线上报文~~ 已实测（2026-11-21，3.6.20；后于 3.6.46 / 3.6.38 只读复测）：`coresg-normal.trae.ai` + 现有请求头对 CN 形态请求体返回 200；2xx 响应无 `code` 字段（原 CN 判定会误报 `trae_api_200`，已修复）；3.6.20 回读只含 `model_name/provider/base_url/ak/status/thinking_enable/reasoning_param/max_turn/multimodal/display_name`，不含 `max_tokens/prompt_max_tokens/sk/config_detail`，故同步比对只校验回读字段。3.6.46 / 3.6.38 回读携带 `max_tokens`/`prompt_max_tokens`、`custom_model_id` 为 number、`custom_config` 为 object、无 `sk`；同步比对会覆盖所有回显字段（未回显的跳过） |
| ~~`Request` 封套是否必需~~ 已实测（2026-11-21，3.6.20；3.6.46 / 3.6.38 复测确认）：`batch_get_detail_param` 对带 `Request` 的生成客户端变体返回 400，CN 形态无 `Request` 返回 200；`envelope` 默认已改为关，仅保留给探针 |
| `FunctionConfig` 其余 4 个字段 | 解析只依赖已确认的 `config_info_list`；未知字段忽略 |
| `custom_config` 的层级 | 解析器同时接受“条目顶层”和“`model_detail_list[]` 内”两种位置；3.6.46 / 3.6.38 为 object，旧构建 JSON 字符串仍兼容 |
| 非空 SK 的封套 | 不主动写非空 SK；还原时原样回传服务器给的值 |
| `model_list` 的 GET body | 默认不走该策略；3.6.46 / 3.6.38 实测返回 HTTP 400 / 业务码 4001，不作为可用路径；需要探针时仍用 `node:http` 专用传输，空 body 是否可行未验证 |
| 3.6.46 / 3.6.38 写请求与端到端聊天 | 3.6.46 / 3.6.38 只做过只读核对（会话头/目录读取与回读形状/DLL 凭据派生与封套往返）；`add_custom_model` / `update_custom_model` 写请求、真实账号目录同步收敛、在 Trae 3.6.46 / 3.6.38 中选中模型聊天均**尚未端到端验证**；写请求契约目前沿用 3.6.20 实测形状 |
| 3.6.46 / 3.6.38 真实客户端热刷新 | `out/main.js` 哈希/大小仅作为测量元数据记录，**不在热刷新允许表 `MAIN_SHA256` 中**：其 `out/main.js` 没有通知器要求的字面窗口前缀 `vscode-file://vscode-app/`（只有无斜杠 origin 字符串与 authority=`vscode-app` 的 URI 构造），窗口匹配运行时未验证；`installClientRefresh` 对 3.6.46 / 3.6.38 直接抛 `trae_client_refresh_build_unsupported`，`restoreClient` 返回 `absent`，`doctor` 报 `unsupported`；待核对后再单独纳入允许表 |
| `out/main.js` 运行时补丁 | 仅 3.6.20 在热刷新允许表内且默认关闭、只在哈希命中时安装；3.6.46 / 3.6.38 不在表中、拒绝安装；`restore-client` 永远可用 |
| notifier 能否 `require('electron')` | 注入 `options.electron`；失败只影响刷新，不影响桥/同步 |
| 非 Windows | 明确不支持 |
| `/health` 的实际风险等级 | 默认脱敏（比 CN 更严） |
| 与 CN 插件并存 | 目录/端口/agent id 全部不同；不共享任何文件 |
| 未列白 `3.6.x` 真实构建的 evergreen 派生与目录证明 | 仅离线合成 DLL 测试覆盖（结构唯一性、候选优先级、严格模式、缓存匹配/篡改/损坏、verify 语义、生产 TraeAPI 断开/释放接线）；**未对真实未列白构建做实测**；非严格模式默认仍要求目录 `ak` 可解，否则零写入 |
| 本机安装/回滚与真实未列白 DLL 干跑 | 0.2.0 实现会话只运行离线门禁与合成夹具测试；未执行 `magpie plugin add/rm`、真实配置目录迁移、真实未列白 3.6.x 构建的 `verified-builds.json` 新进程 `cached` 干跑或回滚；这些属于后续人工安装验证步骤（见 USAGE §7.4） |

### 13.3 0.2.0 实现会话实际运行的检查

| 命令 | 结果 |
| --- | --- |
| `npm test`（`node --test "test/**/*.test.mjs"`） | `tests 155 / pass 155 / fail 0` |
| `npm run check`（`node scripts/check-syntax.mjs`） | `check-syntax: ok (33 file(s), node --check)` |
| `npm run privacy` | `privacy: ok (45 file(s), 15 rule(s))`（允许 7 处 test/fake/example/placeholder 匹配） |
| `npm run pack:check` | `pack-check: npm pack --dry-run --json --ignore-scripts lists 23 file(s)` / `ok (runtime files only; no docs, tests, scripts, backups or local state)` |

上表是 **0.2.0 实现会话**实际运行的离线检查（含新增 `test/paths.test.mjs` 与扩充的 credential/sync/bridge/cli/client-refresh/skeleton 测试）。本会话只运行离线测试与门禁，没有发起云端请求、没有在网络或真实 Trae 安装上执行新代码、没有在安装目录安装补丁、没有做端到端聊天或真实客户端热刷新，也没有对真实未列白构建执行 `verified-builds.json` 新进程 `cached` 干跑或安装/回滚验证。此前的 3.6.20 / 3.6.38 / 3.6.46 只读实测与真实账号验收记录（§13.1/§13.4）仍成立，但不覆盖 0.2.0 新增的 evergreen/严格模式/缓存路径。

### 13.4 真实账号目录验收（3.6.20，2026-11-21）

| 步骤 | 结果 |
| --- | --- |
| 只读目录探测（诊断矩阵） | CN 形态请求体在 `coresg-normal.trae.ai` 返回 200；生成客户端变体 400（定位首次接入 `trae_api_400` 的根因） |
| `syncModels` 新增 | `state:'synced'`，服务端创建 `custom_model_id`，回读 `display_name/base_url/ak/client_connect/thinking_enable/max_turn/multimodal` 与请求一致；AK 原样回显（封套通过服务端存储往返） |
| 幂等复跑 | 第二次 `syncModels` 无新增、revision 不变、无重复条目 |
| 桥冒烟 | 原生编码标记 → 200（经桥转发至桩上游）；错误标记/坏标记 → 401 |
| 释放删除 | 移除 connection 后 `syncModels` 删除模型并回读确认不存在（数字 id 删除一次成功；字符串 id 400，已修复为数字） |
| 账户安全 | 前后快照比对：除测试模型外零增删改；测试模型已清理 |

上述验收针对 3.6.20。3.6.46 / 3.6.38 的只读核对范围见 §13.1 / §13.2；3.6.46 / 3.6.38 尚未做真实账号写入与同步收敛验收、端到端聊天与真实客户端热刷新验证。

---

## 14. 开放问题

1. ~~国际版 `custom_model_id` 是否接受字符串~~ 已实测（2026-11-21）：`update_custom_model` 拒绝字符串 id（400），数字 id 返回 200；插件已默认发数字 id。
2. 空 SK 是否需要原生封套——国际版缓存里 `sk` 全为空字符串，但聊天时是否校验未知。
3. ~~`functions` 的默认集合~~ 已实测（2026-11-21）：CN 的 5 个 function（`chat_v3`/`solo_work_lite`/`solo_agent`/`solo_agent_lite`/`solo_coder`）返回 200，`['chat','builder']` 返回 400；`BATCH_DEFAULTS` 已按实测修正。
4. `model_list` 的 GET body 能否省略——3.6.46 / 3.6.38 上该端点已返回 400 / 业务码 4001，不再是可用路径；旧构建行为仍需抓包确认。
5. 区域变化（SG↔US）时是否需要重建模型条目——`base_url` 不变，理论上不需要；未验证。
6. 客户端补丁在真实 3.6.20 的加载时序与 CSP——只做了临时副本语法检查。3.6.38 与 3.6.46 不在热刷新允许表中（`out/main.js` 无 notifier 要求的字面窗口前缀，运行时未核对），需先补静态/运行时确认再决定是否单独纳入。
7. 3.6.46 / 3.6.38 的 `add_custom_model` / `update_custom_model` 写请求与真实账号同步收敛——目前只做了只读协议核对，尚未端到端验证。
8. 未列白 `3.6.x` 的 evergreen 结构通道与 `verified-builds.json` 缓存——0.2.0 只以合成 DLL 做离线回归（候选优先级、严格模式先于缓存、全字段缓存匹配/篡改失效、新模块实例 `cached`、目录证明与 provisional 升级、断开/释放不解析 profile）；尚未在真实未列白客户端上执行，也未在真实安装上验证安装/回滚流程。
9. `verified-builds.json` 对真实 3.6.46/3.6.38（精确白名单）不会写入；保留该文件只对未列白构建生效。若用户升级/降级 Trae，旧缓存条目因版本/布局/摘要不同自动失效。
