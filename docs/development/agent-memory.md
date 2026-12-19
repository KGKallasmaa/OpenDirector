# 项目记忆 Sidecar（P1 影子）

本文记录 RFC #579 P1 纯文本记忆的实现契约：存储布局、schema、确定性抽取、注入接缝、管理 API 与性能边界。当前默认关闭注入（`OPENDIRECTOR_MEMORY=off`），`shadow` 只写 sidecar 与诊断事件，`auto` 才把 `<memory>` 信封注入本轮上下文。

## 开关

| 取值 | 行为 |
| --- | --- |
| `off`（默认） | 不读取、不写入、不注入、不调度抽取；GET memory 返回 `mode:'off'` 的空响应，DELETE/suppress 与会话删除为幂等 no-op，不构造 `MemoryStore` 也不创建/读取/修改 `memory/` 及其 `.lock`。 |
| `shadow` | 回合结束且回复保存后异步抽取，写 records/journal/state/events；上下文组装时渲染 would-be 信封并把字节数、小节、丢弃数放进后台事件任务写入 `events.jsonl` 的 `shadow_envelope`，回复路径不等待 `memory/.lock`，本轮上下文与 `off` 逐字节相同。 |
| `auto` | 与 `shadow` 一样抽取，并在上下文预算裁剪之后把信封注入最后一条 user message 前缀；信封加 `\n\n` 分隔符按 JSON 序列化后的 UTF-8 字节增量作为 `reserve` 传给 `fit_context`（与 `fit_context` 的 `json.dumps` 口径一致，渲染硬上限相应留出 2 字节分隔符），`contextBudget.reserve` 写入 timing。其他取值按 `off` 处理。 |

`memory/` 目录只在 shadow/auto 的抽取初始化/写入、后台信封事件或管理写端点时创建；抽取在等待写锁前会先初始化空目录与锁文件，但超时不会写入 records/journal/state；读取路径和管理 GET 不创建目录，也不加写锁。若 `memory/` 或其子路径是符号链接等路径异常，上下文准备、抽取与会话删除的 sidecar 清理按无记忆降级并记录日志，不中断本轮回复或会话删除、不写入外部路径；管理写端点（DELETE/suppress）遇到该路径异常返回 409 且不触碰外部路径。

## Sidecar 布局

位于工程根目录下的 `memory/`：

```text
memory/
  records.jsonl          # append-only 记录版本；按 id 折叠，取每个 id 的最大 seq
  context-index.json     # 派生上下文快照；可删除重建，不是事实源
  journal/<conversationId>.jsonl
  state.json             # 小状态：seq、version、计数、会话游标、configFingerprint
  events.jsonl           # 抽取、信封、降级与压缩事件（有上限）
  .lock                  # FileLock，所有写操作在锁内完成
```

- `records.jsonl`、journal 与 `events.jsonl` 的 JSONL 行解析只按 `\n` 切分，不把 `U+2028`/`U+2029`/`U+0085` 等合法 JSON 字符当作行分隔符；含这些字符的记录、journal 与事件写后重开保持完整。
- `records.jsonl` 追加完整 JSON 行并 `fsync`；若已有文件末尾是缺少换行符的完整 JSON 行，追加前先补齐 `\n` 边界，避免新条目与上一行粘连；写路径拒绝符号链接和非常规文件，新建文件在 POSIX 上使用 `0600`（仅属主可读写）。
- `context-index.json` 是派生上下文快照，不是事实源：`records.jsonl` 仍是唯一事实源，删除该文件只会让下一次上下文准备回退到 records 重建。快照包含 `v=1`、当前 `records.jsonl` 的 `lstat` 签名（`st_dev`/`st_ino`/`st_size`/`st_mtime_ns`/`st_ctime_ns`）、`seq`、`version`、活跃记录总数 `active`，以及 `rules`/`observations`/`decisions` 各节的 `total` 和足以覆盖 4096 字节信封预算的排序行前缀；整体带 canonical JSON `checksum`。`record_turn` 与 `transition_record` 写入 state 后尽力刷新快照；没有新增记录/版本的普通回合与幂等早返回在发现快照缺失时也会刷新。写入使用同目录临时文件（`0600`）后 `os.replace` 原子替换并清理临时文件；内部写入失败返回 `False`，抛出的异常在刷新封装中记日志，两者都不改变记忆写入结果。
- `prepare_memory_context` 在 `shadow`/`auto` 下优先读取 `context-index.json`：仅接受常规文件（打开后用 `fstat` 复核路径身份，拒绝符号链接、目录等非常规路径、超过 256 KiB、签名与当前 `records.jsonl` 不一致、顶层字段集合/十六进制 version/校验和或结构非法的快照），验证通过后直接渲染快照，不解析或物化全量 `MemoryRecord`；快照缺失、陈旧、损坏或前缀不足以完成本次渲染时回退既有 `read_versions()+fold()+render_envelope`，输出与回退路径一致。读取路径绝不创建或修改快照；管理 GET 不读取也不改动快照，仍按 records 基线返回。
- 压缩阈值：records 文件超过 4 MiB，或版本数超过当前记录数的 8 倍；压缩保留每个 id 的最新版本以及所有 `tombstone`/`suppressed` 版本，经临时文件、`fsync`、原子替换发布。
- 每个会话 journal 最多 200 条或 512 KiB，超出时在锁内原子重建尾部（始终保留最新一条）；若 journal 尾部已有损坏片段，追加新条目前会原子重写为已解析条目加新条目，避免新记录落在坏片段之后。journal 不每轮注入。journal 序号取持久化 journal 最大 `seq` 与会话游标 `journalEvents` 的较大值加一：若 journal 追加后超时或中断导致 state 游标落后，下一回合会从 journal 恢复序号并把 state 游标推进到新序号，不复用旧序号。
- `events.jsonl` 超过 1 MiB 时裁剪到最新且不超过 500 条。
- 删除会话时（仅 `shadow`/`auto`）在 `memory/.lock` 内删除对应 journal 并从 `state.json` 移除该会话游标；项目级 records 保留，`off` 保持 sidecar 原样；若 `memory/` 或其子路径是符号链接等异常，跳过 sidecar 清理、不阻断会话删除。删除工程不留下跨工程数据；所有读写按工程目录隔离，删除/抑制端点校验工程记录归属。
- 读取容忍 `records.jsonl`/journal 最后一行未写完（并发读可能看到半行）；中间行损坏或未知 `v` 视为 `MemoryCorrupt`，GET 返回空且不写入。records 文本按严格 UTF-8 解码，任何非法 UTF-8 字节（含尾行）都会拒绝读取（fail-closed），不会把坏尾行当作可容忍损坏。`state.json` 缺失、损坏或未知 schema 时按只读降级，计数与 version 从 records 重新计算。

## Schema 与确定性身份

每行 record 是版本快照，符合 `domain.memory.MemoryRecord`（`v=1`，`extra=forbid`）：

- `id`、`projectId`、`kind`（`constraint|preference|decision|fact|observation|correction`）、`status`（`candidate|active|superseded|suppressed|tombstone`）、`scope`（当前为 project）、`subject`、`text`、`summary`、`evidence`、`confidence`、`source`、`supersedes`、`createdAt`、`updatedAt`、`tombstonedAt`。
- `evidence` 至少一项：`turnId`、`conversationId`、可选 `assetRef`（`assetId`、`revision`、`fingerprint`、`kind`）、`assetName`、`assetRole`、`configFingerprint`、`source`。
- 媒体只存 `AssetRef` 指针，不存字节或 base64。
- 记录 `id = uuid5(projectId, kind, subject, contentHash(normalized text))`；journal 行 `id = uuid5(turnId, rule, kind, index, contentHash(...))`。归一化文本为折叠空白并 casefold，重放/重建不产生重复记录。
- 状态变化追加同 `id`、更大 `seq` 的新版本，不原地改写。去重键为 `(kind, subject, normalized text, scope)`；重复候选/事实信号合并 evidence 并提高 confidence，重复 active preference 不追加新版本，不产生重复 active。

`configFingerprint` 为 `sha256:` 覆盖排序后的 `{runtime, engineVersion, modelConfigId, modelId, providerId, protocol, inputModalities, skillsDigest, toolsDigest}`；`thinking` 是逐轮选择，不进入指纹。`skillsDigest` 为选中技能名与技能文件指纹的摘要；`toolsDigest` 为工具 schema 版本常量。

`memoryVersion` 为 `sha256:` 覆盖排序后的活跃记录 `{id, seq, kind, subject, text, evidenceFingerprints}`（`evidenceFingerprints` 为每个活跃记录 evidence 的去重 `(configFingerprint, assetFingerprint)` 对按序排序后转成的列表，`assetFingerprint` 无资产时为 `null`）与渲染器版本 `opendirector:memory-render:v1`；相同输入稳定，候选/墓碑/抑制记录不影响 version。

后续媒体观察的描述缓存键为 `(asset fingerprint, observer model, configFingerprint, index version)`。

## 确定性抽取

抽取只接受 `status=complete` 的助手回复与已完成回合；`streaming`/`cancelled`/`interrupted` 不生成记录，只写一条 `status=interrupted` 等 journal 事件。输入仅来自服务端确定性信号，不调用 LLM，不接受助手自由文本直接写 active：

| 信号 | kind / subject | 初始状态 |
| --- | --- | --- |
| 本轮模型偏好 `preferences` | `preference` / `model.<kind>` | `active`；同 subject 旧 active 置 `superseded` |
| 本轮发布的 `agent_written` 资产（存在于当前 snapshot） | `fact` / `asset.<assetId>` | `active`，带 `AssetRef` 指针 |
| `DecisionStore` 中属于该回合的已答复决策 | `decision` / `decision.<requestId>` | `active`，只保存 decisionId 与问答摘要，引用 `agent-runs/decisions.json` |
| 带 `revisionOf` 的用户修订 | `correction` / `revision` | `candidate`；至少两个不同回合的相同修订才提升为 active |
| 用户文本以 `记住`/`remember`（可带冒号）开头 | `fact` / `remember` | `candidate`，只进候选，不注入；从结构化 `content` 的 `text` 分段取文本，无文本分段时回退 `text` 字段 |
| 工具回执/失败/普通对话 | — | 只写 journal |

- 配置变化时，**下一次完整回合抽取**把 evidence 指纹与当前 `configFingerprint` 不同的 active 记录降级为 `candidate`；只读 GET 只计算 `configMismatch`，不写。
- 素材对账在完整回合抽取时进行：evidence 引用的 `assetId` 不在当前 snapshot 中则追加 `tombstone`；fingerprint 不匹配只在 GET 计算 `validity=stale`，不写；GET 不追加状态。
- `tombstone`/`suppressed` 记录不会被后续抽取复活；`suppress` 后可转为 `tombstone`，已是 `tombstone` 的状态保持幂等。
- `DecisionStore.decisions_for_turn` 只读读取 `decisions.json`，跳过未答复与已失效决策，不触发 invalidate 或写回；`decisions.json` 仍是唯一事实源。

抽取调度：`produce_one` 保存回复成功后，在 `finally` 中创建后台任务，通过 `Conversations.record_memory` 写入。任务受 `EXTRACTION_TIMEOUT_SECONDS=8` 的取消事件与单调时钟截止时间约束：worker 在进入写入前、等待 `memory/.lock` 的轮询过程中（50ms 粒度）、进入工程事务后以及 records/压缩/journal/state 每个写入阶段前都会检查截止时间；内存锁在工程目录事务之前获取，避免等待记忆锁时阻塞会话写入/派发，拿到锁后再在同一 `local.transaction()` 内重新解析工程目录并校验路径未变，避免工程发布重命名期间写错目录。管理写端点（DELETE/suppress）先在短事务内解析工程目录并校验租约（`off` 时到此返回），随后获取 `memory/.lock`：等待期间每次非阻塞 `store.lock.acquire(timeout=0)` 尝试都在短事务 guard 内执行（guard 校验工程目录），该 guard 事务在尝试失败后、重试 sleep 之前退出，因此等待锁时不持有工程事务；拿到锁后再进入 `local.transaction()` 复核工程目录与租约并执行状态变更。会话删除（shadow/auto）在进入会话目录作用域前按需获取 `memory/.lock`（等待期间同样通过 guard 短事务校验工程目录后非阻塞重试），在锁内完成租约读取、会话保存与 sidecar journal 清理。两者都不会在等待记忆锁时持有工程事务，也不会在已删除或改名的工程路径下重建 `memory/` 或锁文件。超时后 `asyncio.wait_for` 设置取消事件，worker 在截止时间后不再写入 records/journal/state；超时或异常只记录 `extract_error` 事件和日志，不改变已保存回复；解析失败（工程已删除/回收）按 no-op 处理。

## 信封渲染与注入

- 只渲染 `status=active` 记录；顺序为 `[rules]`（constraint/preference）→ `[references]`（本轮引用素材指针）→ `[observations]`（fact/correction 等）→ `[decisions]`。`candidate`/`tombstone`/`suppressed`/`superseded` 不进入信封。
- 排序按 kind 优先级、`updatedAt`、`id` 稳定；不含运行时时间戳，相同输入产生相同文本。
- 预算：软目标 2 KiB，硬上限 4 KiB；超软目标时从低优先级末尾丢弃条目并记录 `dropped`；单条记录在硬上限内保留，超过硬上限则返回空信封。
- 注入在本轮 `fit_context` 之后进行：`context[-1]['content'] = "<memory ...>…</memory>\n\n" + 原始内容`；`auto` 的 `reserve` 是 `prefix + "\n\n"` 经 `json.dumps(..., ensure_ascii=False)` 序列化后的 UTF-8 字节增量（扣除字符串两端引号 2 字节），计入换行、引号与反斜杠转义，与 `fit_context` 的序列化口径一致；信封渲染硬上限为 4094 字节。用户原话保持连续并位于最后一条 user message，已有模型偏好说明继续追加在其后。
- 信封只存在于本轮 `RunContext`，不写回会话存储（`agent-runs/conversations/index.json` 与 `agent-runs/conversations/<conversationId>.json`）；L2 会话仍是用户原话的唯一负责人。`prepare_memory_context` 只读并返回诊断事件负载，不获取写锁也不写 `events.jsonl`；回复路径通过 `schedule_memory_event` 把事件调度成后台任务，`asyncio.to_thread` 调用 `conversations.record_memory_event`，再经 `_write_memory_event` 在 `memory_lock` 与 `local.transaction()` 内调用 `agent_memory.record_event` 写入 `events.jsonl`，因此即使抽取正持有 `memory/.lock`，`shadow`/`auto` 的回复也不等待锁；`shadow` 的 `shadow_envelope` 事件携带 `bytes`、`sections`、`dropped`、`records`、`version`、`injected:false`；`auto` 的 `auto_envelope` 只在 `fit_context` 成功并注入前缀后调度（`injected:true`），预算失败或没有可注入前缀时不调度该事件。
- 原生会话续聊路径 `native.py` 取 `context[-1:]` 与当前请求，天然保留前缀；`context.py`/`native.py` 无需为新开关增加分支。

## 管理 API

路由前缀 `/api/creation/projects/{project_id}/memory`，在 `create_app` 注册：

- `GET ''?status=&kind=&conversationId=&limit=`：只读，不持写锁、不进入 `local.transaction()` 或恢复流程；常规路径使用 `_navigation_basis`，存在待恢复 publication journal 时只读解析 intent 并匹配候选目录清单，要求清单 id/head 匹配且唯一（多于一个匹配返回 409 `storage_unavailable`，与发布恢复的唯一定位规则一致；不获取 publication lock、不调用 `_recover()`），blocked 工程返回 409 `storage_unavailable`，发布期间目录移动会清空导航索引并重试一次。返回 `{version, mode, records, stats}`；每条 record 附带 `validity`（`current|stale|missing`）与 `configMismatch`。`stats` 含 `counts`、`seq`、`configFingerprint`。`off` 或无 sidecar 时返回 `{version:null, mode, records:[], stats:{}}`，其中 `mode` 为当前取值（`off`/`shadow`/`auto`）。未知工程保持既有 404。
- `DELETE /{record_id}`：追加 `tombstone`，幂等；要求 `x-opendirector-session` 与工程租约。先在短事务内解析工程目录并校验租约，`off` 时到此直接返回 `{id, status, idempotent:true, version:null, record:null}` 且不触碰 `memory/`；`shadow`/`auto` 下无 sidecar 返回 404 `missing_object`，存在 sidecar 时获取 `memory/.lock`（等待期间用短事务 guard 校验工程目录后非阻塞重试，不持有事务等待），拿到锁后再进入 `local.transaction()` 复核工程目录与租约并追加状态，返回 `{id, status, idempotent, version, record}`。
- `POST /{record_id}/suppress`：追加 `suppressed`，幂等；租约、`off` 行为与响应同上。
- 本批不新增前端或 i18n 文案，也不返回 journal 原文。

## 性能门槛与验证

- 首次加载（≤10k 记录）p95 ≤10ms（#579 原验收目标保持不变）；本 PR 仅定位为快照命中优化，验证有效派生快照命中路径，快照缺失/损坏/陈旧的升级首次加载回退单独测量（10k 无快照实测 p95 403.820ms），不满足原目标，保留为未达标开放项；是否将其排除出原验收范围需由 #579 负责人记录；信封渲染热 p95 ≤30ms、冷 ≤100ms、硬超时 150ms；抽取 8s 超时；影子上下文 delta <5ms。
- 保持语义的性能实现：`records.jsonl` 文本解析与既有损坏容忍/UTF-8 策略保持不变（未替换 parser）；`memoryVersion` 改为等价的快速 canonical JSON 拼接；`MemoryIndex` 缓存按节分区排序结果；`memory_store` 惰性创建 `FileLock` 并对内部固定路径跳过重复 `abspath`；`prepare_memory_context` 使用派生上下文快照跳过全量物化；快照路径与回退路径共用同一信封预算遍历、行构造和 `MEMORY_SECTION_NAMES` 常量。
- 本地 WSL2 实测（2026-12-19，Python 3.12.3，16 核，`loadavg 3.48/2.96/2.21`，WSL2 临时目录；测量代码提交 `17a2b31c2690facf65c52d532754962c20666183`，完整逐样本 receipt 见 [`agent-memory-benchmark-17a2b31c.json`](agent-memory-benchmark-17a2b31c.json)；`scripts/bench_agent_memory.py --runs 7 --compare-source <PR #914 基线提交 7d5daaa0b 的 git archive 源码>`，其中 `7d5daaa0b` 的记忆相关文件树与已合并提交 `717edb351` 一致；GC 默认开启、每次计时前仅 `gc.collect()`，7 个交替顺序的新 worker 进程；每个操作输出均与完整渲染校验，两侧各校验 63 次、错误数 0；worker/merge 为每个已验证操作生成稳定输出摘要，两侧交叉比较 9 项输出摘要，0 项不匹配）：
  - 10k fixture：`records.jsonl` 9,653,909 字节、`context-index.json` 12,626 字节。有效快照命中的 `prepare_memory_context(auto)`（每次新建 `MemoryStore`，35 次）中位数 0.602ms / p95 1.275ms / 0.484–1.389ms（目标 p95 ≤10ms；PR #914 基线 344.551ms / p95 443.136ms / 308.006–454.980ms）；`shadow` p95 1.601ms；`shadow - off` 成对 delta 中位数 0.325ms / p95 1.339ms / -0.304–3.934ms（目标 <5ms）。复用已准备 `MemoryIndex` 的热渲染（63 次）中位数 0.099ms / p95 0.123ms（目标 ≤30ms；基线 p95 104.985ms）；不传 index、每次从 records 重建的冷渲染（21 次）中位数 38.637ms / p95 43.225ms / 32.852–60.330ms（目标 ≤100ms；基线 p95 123.510ms）。快照缺失/损坏/陈旧时仍走原全量回退，不满足原 10k 首载目标，保留为未达标开放项。
  - 10k 无快照 fixture（`context-index.json` 不存在，其余同上，35 次）：`prepare_memory_context(auto)` 中位数 337.715ms / p95 403.820ms / 308.609–410.116ms（PR #914 基线 377.961ms / p95 559.525ms / 327.039–645.256ms）；回退路径同时验证未创建快照。该升级首次加载不满足也不宣称 ≤10ms，保留为未达标开放项；本 PR 不改变 #579 验收口径，后续真实记忆写入或幂等转换会补建缺失快照。
  - 典型 100 条 fixture：`records.jsonl` 95,751 字节、快照 11,008 字节。`prepare_memory_context(auto)`（147 次）中位数 0.634ms / p95 0.922ms / 0.454–3.004ms（中位数亚毫秒；基线 p95 4.697ms）；热渲染 p95 0.122ms；冷渲染 p95 0.609ms。
- 单元测试：`tests/python/agent/test_memory_store.py`、`test_memory_extraction.py`、`test_memory_render.py`、`test_memory_api.py`、`tests/python/core/test_local_json.py`；集成测试在 `tests/python/agent/test_assistant_conversations.py` 覆盖 off 不创建、shadow 与 off 上下文逐字节一致、auto 注入位置与不落盘、配置降级、素材删除对账、会话删除清理、超时/异常隔离、未完成回合跳过、持锁时回复不等待记忆锁、超时 worker 无迟到写入、锁内到期不写入、journal 追加后超时导致 state 游标落后的恢复（下一回合不复用序号）、管理删除与会话删除等待记忆锁时不持有工程事务、guard 退出异常时释放记忆锁、符号链接 `memory/` 降级且不中断回复、`shadow`/`auto` 下 `memory/` 或 `memory/journal` 为符号链接时会话删除仍成功且不触碰外部目标、`off` 不计算 `configFingerprint`、`auto` reserve 使用与 `fit_context` 一致的 JSON 序列化字节增量、`auto` 预算失败或前缀为空时不调度 `auto_envelope` 注入事件、工程回收后后台事件任务/管理写端点/会话删除不重建目录、锁内逐条追加检查截止时间；存储测试覆盖 Unicode 行分隔符往返、损坏 journal 尾部重写与缺少尾部换行符的 journal/records 追加；管理 API 测试覆盖符号链接 `memory/` 的写端点返回 409 且不触碰目标、管理写端点与会话删除不重建已回收工程目录、publication journal 两个匹配候选目录时返回 409 `storage_unavailable`；抽取测试覆盖真实 UI 结构化 `content` 文本分段的 `remember` 与 `revisionOf`；`test_local_json.py` 覆盖缺少尾部换行符时 `append_jsonl` 补齐行边界；渲染测试覆盖 `correction` 归入 `[observations]` 小节、快照与完整渲染在转义/Unicode/多 evidence/素材引用与多预算下的差分一致性、独立参考预算遍历差分、快照缺失/校验和篡改/records 直接追加过期/坏 JSON/符号链接/目录路径的回退与非创建只读语义、快照 `0600` 权限/额外顶层字段/非法 version/签名/超长/非法 UTF-8 拒绝、快速 `memoryVersion` canonical payload 与 `json.dumps` 哈希一致；存储测试覆盖非法 UTF-8 尾行 fail-closed 拒绝与文本 parser 差分；抽取测试还覆盖 `record_turn` 与 `transition_record` 刷新快照、无新记录回合补建缺失快照、幂等转换补建缺失快照、快照写入失败隔离；管理 GET 断言不创建快照；渲染测试加载 benchmark 脚本验证“两侧本地校验均通过但输出摘要不同”时交叉比较失败，以及同侧 worker 摘要不一致失败。
- CI 分片：上述新测试列入 `scripts/ci/python_shards.json` 的 `agent-cli`。

## 已知边界

- 本批不做默认注入、媒体观察/Card、能力协商、`#580` 存储拆分、`#581` 选择器、`#582` 压缩；`memory/` 可整体删除，默认 `off` 即停止读写（含管理写端点与会话删除）。
- 用户级作用域、显式“记住”确认提升与记忆管理 UI 属于后续阶段；当前显式记住只进 candidate，不注入。
- 旧工程遗留执行目录不自动删除；清理旧 `agent-runs/<turn>/work` 另行处理。
