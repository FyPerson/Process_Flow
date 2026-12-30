# CLAUDE.md — 业务全景图项目级约定

> 本文件仅给 Claude/Codex 看。新人友好向看 [README.md](README.md)。

## 项目语境（不可绕过）

- **内网部署 / 172.16.0.138 / 单实例**
- **最多 5 人并发 / < 100 用户总量**
- **不在范围**：OT/CRDT/Redis/Postgres/i18n/SSO/移动端 — 都不要按公网 SaaS 高并发场景给建议
- 详见 auto memory `project_business_flow_scope.md`（F:/AI协作/项目记忆/业务全景图/）

## 协作模式（codex 三件套，每个阶段都要走）

1. **先审取舍**（spec-critique）— 方案/取舍点交 codex，拦掉会推翻草案的判断
2. **翻译报告**（不下结论） — codex 报告原样呈现给用户，分 severity 排列；不替用户做"采纳/不采纳"
3. **独立推荐** — 用户对每条意见拍板后再落地

详见 auto memory `feedback_ai_collaboration.md`。

**调 codex 前必报预估耗时**：advice-only 短任务 30-90s / 中等 90-180s / 长任务 180-600s / ≥5 分钟用后台模式 + ScheduleWakeup。

**何时跳过 codex 跑自审**（4 条全满足）：纯展示组件 + 无 mutation 副作用 + 依赖底层已审 + 边界 ≤ 10 可穷举。

## 工程红线

- **发版前必跑端到端 Playwright**：改 React Flow 派生 / 跨组件通信 / hook 联动时，单测 + tsc + codex 全过 ≠ 真功能可用。详见 `feedback_e2e_before_release.md`。
- **React Flow useNodesState/useEdgesState 锁外部 props**：派生注入节点 data 的字段必须走 useStore 订阅或 React Context，否则被锁。详见 `feedback_react_flow_state_lock.md`。
- **半组复制不支持绝对坐标**（P3B 决策）：FlowCanvas.copyNodes 只 copy 选中节点，剪贴板没源父位置；半组孤儿按"无父孤儿"+OFFSET 降级。如需支持，扩 copyNodes 写源父 position 入剪贴板元信息。

## 关键命令速查

```bash
# 开发
npm run dev              # api + vite 双进程并发，端口 5173

# 验证（npm test 已串好 lint:ids → typecheck:test → 单测）
npm test                 # 全量测试 + lint:ids + check:invariants + check:conflict-guards + 测试 type-check
npx tsc --noEmit -p tsconfig.client.json   # 前端类型检查（必须显式 -p）
npx tsc --noEmit -p tsconfig.server.json   # 服务端类型检查
npx tsc --noEmit -p tsconfig.test.json     # 测试类型检查

# 端到端
python tmp-test/test-p3b-nanoid-ids.py     # P3B 端到端示例

# 部署（v2 双 push + 客户端 deploy.ps1）
git push origin main && git push server main
powershell -File scripts/deploy.ps1        # 主 PowerShell 跑（不能在 hook 派生进程）
# 仅 server/ 改动可加 -SkipBuild
```

## 部署模式（v2，2026-04-30 起）

- 远端 `server` = `\\172.16.0.138\C$\GitRepos\business-flow.git`（bare repo）
- push 触发 hook **只做 fetch+reset 同步代码**，**不再调 ssh**（v1 hook 派生 PowerShell 子进程 ssh 静默失败 3 次）
- 客户端 `scripts/deploy.ps1` 在主 PowerShell 跑：ssh + npm install + build + pm2 restart + 验证 PM2 真重启 + /api/health 探活
- PM2 进程名 `business-flow`，由 [ecosystem.config.cjs](ecosystem.config.cjs) 管（DATA_DIR=E:/business-flow-data / PORT=3001）
- **仅 docs/.claude/README.md 改动不需要跑 deploy.ps1**

详见 [.claude/skills/deploy/SKILL.md](.claude/skills/deploy/SKILL.md)。

## 工程基建踩坑（auto memory 已固化）

- **Windows + PowerShell git hook**：UNC bare repo 必须清 GIT_DIR + 禁用全局 Stop ErrorAction，否则 fetch 假报错
- **tsc references 须显式 -p**：本项目 4 个 tsconfig（root + client + server + test）references 模式，`npx tsc --noEmit` 默认不编译子项目
- **加新 tsconfig 子项目**：建 + 加 references + 加 typecheck:xxx npm script + 排除/包含规则要让 IDE TS 服务能认领（避免红波浪线）

## 文档地图

| 位置 | 受众 | 职责 |
|---|---|---|
| [README.md](README.md) | 团队新人 | 5 分钟速览（是什么 / 怎么跑 / 怎么部署） |
| [_00待办清单/业务全景图待办清单.html](_00待办清单/业务全景图待办清单.html) | 用户 | **待办视图**（2026-12-18 用户定，手工维护，样式沿用数仓待办清单）：左侧按主题导航，右侧「进行中 / 待办 / 已完成」+ 有方案的主题放「工期与阶段」表与当前阶段的「下次开场」。**长任务每段收尾、阶段推进、待办新增或完成时同步改它**，改页头「更新于」；维护细则见页内注释 |
| **CLAUDE.md（本文件）** | Claude / Codex | 项目约定 + 红线 + 命令速查 |
| [docs/规划/多人协作-方案.md](docs/规划/多人协作-方案.md) | 阶段决策 | 多人协作主方案（阶段 0-6 实施计划） |
| [docs/规划/游客草稿能力/方案.md](docs/规划/游客草稿能力/方案.md) | 阶段决策 | 游客草稿能力方案 v0.1（已立项 / 待排期，嵌套式归档首例） |
| [泳道与系统现状标注](docs/规划/泳道与系统现状标注/方案_20261218_v0.4.md) | 阶段决策 | v0.4 加 12-21 导入字段保留约定（已随 v1.21.0 上线）。见[任务记录](docs/规划/泳道与系统现状标注/任务_泳道与系统现状标注_20261218.md)和[审查档案](docs/规划/泳道与系统现状标注/codex审查/)。 |
| [整页 UI 重构](docs/规划/整页UI重构/方案_20261222_v0.3.md) | 阶段决策 | 方案 v0.3（已合并原详情面板视觉重构，随 v1.21.0 上线；v1.21.2 补齐登录页/`/admin`/`/draft` 全站亮洁统一）。见[任务记录](docs/规划/整页UI重构/任务_整页UI重构_20261222.md)和[审查档案](docs/规划/整页UI重构/codex审查/)。 |
| [业务盘点与画图效率增强](docs/规划/业务盘点与画图效率增强/01-外审与R1-R10收口-20261228.md) | 阶段审查 | v1.22.0（`73b0866`）3A–3D 外审与 R1–R10 收口记录及复验摘要 |
| [画图与盘点增强](docs/规划/画图与盘点增强/方案_20261229_v0.2.md) | 阶段决策 | v1.23.0（12-29）防交叉高亮、偏移微调、结构化生成、JSON Diff、泳道盘点汇总与路由懒加载。见[任务记录](docs/规划/画图与盘点增强/任务_画图与盘点增强_20261229.md)与[Codex 审查档案](docs/规划/画图与盘点增强/codex审查/)。 |
| [触控手绘白板](docs/规划/触控手绘白板/方案_20261229_v0.6.md) | 阶段决策 | v1.24.0（12-30）`/sketch` 会议室大屏触控手绘白板 MVP（多笔拼环识别、局部橡皮擦、载入已有流程图锁定讨论底图、泳道吸顶/快跳/改动清单与鼠标滚轮/空格平移）。见[审查档案](docs/规划/触控手绘白板/codex审查/)。 |
| [docs/规划/详情面板视觉重构/方案_20260521_v0.2.md](docs/规划/详情面板视觉重构/方案_20260521_v0.2.md) | 历史依据 | 2026-12-22 按 D3 合并进「整页 UI 重构」主线，旧目录保留作历史依据 |
| ~~[docs/规划/招标推送/](docs/规划/招标推送/)~~ | 已终止 | 🛑 招标推送任务 2026-05-21 终止，归档保留（实施计划 md+docx+pdf+onepager；大字体不入仓） |
| [docs/规划/技术债务登记.md](docs/规划/技术债务登记.md) | 债务台账 | 主动归档 / 已偿还 / 未结项 |
| [docs/规划/codex审查记录/阶段X/PXX/](docs/规划/codex审查记录/) | 历史归档 | 每阶段 codex 审查链 + 99-收尾（2026-05-13 起新功能改用嵌套式归档，详见该目录 README） |
| [.agents/skills/deploy/SKILL.md](.agents/skills/deploy/SKILL.md) | 跨 AI | 跨 AI `/deploy` 流程定义（2026-12-22 适配版，原 `.claude/skills/deploy/SKILL.md` 留档溯源） |
| [.claude/skills/deploy/SKILL.md](.claude/skills/deploy/SKILL.md) | Claude | /deploy 流程定义 |
| [.claude/skills/neat-freak/SKILL.md](.claude/skills/neat-freak/SKILL.md) | Claude | /neat 文档同步 + 阶段发版 |
| [.claude/skills/codex-cli-bridge/SKILL.md](C:\Users\FY\.claude\skills\codex-cli-bridge\SKILL.md) | Claude | codex 调用桥（user 级） |
| auto memory MEMORY.md | Claude | 跨会话记忆（F:/AI协作/项目记忆/业务全景图/） |
| [内部凭据.md](内部凭据.md) | 本机持久化 | gitignore 不入仓库 |

## 当前阶段

**v1.24.0 已合入并同步三端 `main`（2026-12-30）：会议室大屏触控手绘白板 `/sketch` MVP。** 纯前端独立懒加载路由，零后端与零数据库变更，不解冻旧多人协作白板分支 `feat/whiteboard-collaboration`。

- **会议室触控手绘白板（v1.24.0，12-30）**（[方案 v0.6](docs/规划/触控手绘白板/方案_20261229_v0.6.md)）：
  - **手绘识别与多笔拼环**：单笔识别矩形/菱形（含多顶点降阶防抖）/椭圆与框间有向连线、框内手写文字保护、500ms 对角画叉删节点与连线；支持 2–4 笔带角部空隙吸合拼环及 4 秒纠错气泡一键改类型或还原墨迹。
  - **局部橡皮擦与触控手势**：支持对长线条与框内墨迹局部切分擦除与实时红淡预览，提供小/中/大预设与按需弹出细调滑块（落笔自动收起）；统一 6 态指针手势机防手掌误触、支持双指捏合、鼠标滚轮以光标为中心缩放、`−`/`+`/居中按钮、空格+左键或中键免切工具平移。
  - **载入已有流程图讨论底图**：支持从系统画布或本地 JSON 载入只读锁定底图（支持页签与泳道筛选、100%/45%/0% 透明度切换、泳道吸顶表头、泳道快跳、按泳道分组的改动清单及底图+手绘合成高清 PNG 导出）。
  - **会话安全与转正**：`localStorage` 单页签归属暂存与 30 分钟空闲/切账号防串场、归属感知清场、`useBlocker` 离页守门、一键「转为正式画布」复用既有 `importCanvas` 接口与服务端双 Schema 校验。
  - **验证与外审**：1009/1009 单测、三端 `tsc` 0 错、P0–P3 共 11 轮独立外审（Codex + CDND Claude Opus 5.6 跨模型终审）0C/0H 收口。
- **v1.23.1 ~ v1.23.2 视觉与操控微调（`6d6c5d6` / `4f394aa`，12-29）**：泳道专属极浅角色色板与自定义取色器、开始绿/结束红与同泳道角色色边框共存、右下角系统现状图例与缩略图就地收起还原（记忆本地偏好）。
- **画图与盘点增强（v1.23.0，12-29）**（[方案 v0.2](docs/规划/画图与盘点增强/方案_20261229_v0.2.md)）：
  - **S1 防交叉与画图手改善**：收口 `computeDraggableEdgePath` 共用路径函数与 `edgeCrossings.ts` 二维线段求交（共线合并、同端点分叉豁免、极短重合边检测）；`DraggableEdge` 改 `EdgeActionsContext` 事务化拖拽（单 rAF 预览、实时只读中断、零位移零脏态、面板微调）与独立 `.edge-crossing-overlay` SVG 层（`.bf-exporting-png` 下隐藏）；窄泳道两行折行防截断 + 节点一键「自适应内容高度」。
  - **S2 结构化流程生成与两版 JSON 节点级 Diff**：2MB 拦截 + 严格 Zod 契约 + 同泳道行碰撞顺延 + 80ms 增量降交叉预算 + 150ms 防抖 + 20 页签防越界；两版 JSON 只读叠加对比（0 dirty、`opSeq` 异步防竞态、单一派生真值、切页清空、导出隐藏）。
  - **S3 泳道级系统现状盘点汇总**：图例与左下控制栏双入口，独立统计全量未废弃业务节点（含折叠子节点）、空泳道 `—` 占位、点击整页联动筛选与 Markdown 一键复制。
  - **S4 路由级懒加载**：`AdminPage` 与 `DraftSandbox` 改为 `React.lazy` 独立拆包（`/draft` 保持在 `AuthProvider` 之外）。
  - **验证与外审**：937/937 单测、三端 `tsc` 0 错、隔离 Playwright 7/7 全绿、本机订阅 Codex 三轮独立静态外审（S0 首审/复审 + S5 末审 0C/0H，R1–R8 全修）。
- **泳道与系统现状标注**（[方案 v0.4](docs/规划/泳道与系统现状标注/方案_20261218_v0.4.md)）：竖向泳道只从标题拖动，归属按绝对中心实时计算；原图附加字段只保留不在面板中编辑；系统现状支持「系统里有 / 系统没有 / 只有痕迹」三态（缺键即未标注），清除恢复原色（`v1.21.0` 默认图例不进 PNG，`v1.22.0` 新增可选导出底部独立白条图例）。本机回归用 `python -B -X utf8 tmp-test/lanes-20261221/run.py`。
- **整页 UI 重构**（[方案 v0.3](docs/规划/整页UI重构/方案_20261222_v0.3.md)，已按 D3 合并原详情面板视觉重构）：全站亮洁 Design Tokens（Teal `#0f7f8d` 唯一强调色）、单层 52px 顶栏（`HeaderSlotContext` + click 触发示例页搜索）、全宽 38px 底部 Sheet 栏含统计、悬浮左侧 Dock（只读全隐）、`minZoom=0.2` 与泳道高清 PNG 解耦、右下堆叠 MiniMap + 系统现状图例、`Ctrl+F` 节点快速搜索（含面板居中补偿）、右侧 360px 卡片化详情面板（5 类选中态，按 D1=A 只迁真实持久化字段）、5 个工作台弹窗浅色统一与焦点栈。本机回归用 `python -B -X utf8 tmp-test/ui-redesign-e2e/run.py`（812/812 单测、三端 `tsc` 0 错、Playwright T1–T8 全绿）。
- **上线后收尾与连续优化（2026-12-27 ~ 12-28）**：
  - **v1.21.0 手册同步（`7aee80a`，12-27）**：回写项目状态与待办清单，[docs/使用手册.md](docs/使用手册.md) 升至 v1.5 并重拍 14 张新版亮洁 UI 截图部署至生产 `/manual.html`。
  - **v1.21.1 体验止痛包（`a48a6aa`，12-27）**：偿还 `#44`（草稿服务端双表 CAS 迁移 `0007_draft_write_watermarks.sql` + 前端七态恢复状态机）、`#40/#41`（`/draft` 无障碍与 `createBrowserRouter` + `useBlocker` 离页落盘）、`scripts/deploy.ps1` + `scripts/pm2-state.cjs` 探活与 PM2 校验加固；16 轮双外审 0C/0H 闭环上线。
  - **v1.21.2 全站视觉统一收口（`7fce2b7`，12-28）**：将登录页、`/admin` 管理后台（含 5 弹窗 Portal + `useModalFocusTrap`）与 `/draft` 游客草稿（严守反向隔离守门与导出屏蔽选中光晕）全面接入亮洁 Design Tokens，更新手册首图 `public/manual-imgs/01-login.png`；CDND Claude 外审 0C/0H R1–R8 全修上线。
  - **v1.21.3 仓库历史文档归档与 `#26` 首批 lint 定点修复（`a8fe064`，12-28）**：归档 12-18 前历史未提交文档（含 `.gitignore`、文本框 `99-收尾.md`、详情面板旧方案、已终止招标推送文档，排除大字体），清零 9 条非 `set-state-in-effect` 的 React Hooks / 行为级 lint error 并收窄关键 `exhaustive-deps`。
  - **v1.21.4 详情面板卡片裁切修复（`b69b8ac`，12-28）**：为 `.ui-card` 补齐 `flex-shrink: 0`，修复详情面板中废弃管理卡片被压扁裁切的问题。
  - **v1.22.0 业务盘点与画图效率增强（`73b0866`，12-28）**：落地 3A 多选批量现状标注、3B 图例筛选高亮（`SystemStatusFilterContext` 视图态，不污染受控节点）、3C 导出 PNG 可选附带底部独立白条图例（导出期临时移除压暗态）、3D 文本框浅底/细边框/对齐及合并白名单与 `SafeHexColorSchema` 校验；CDND Claude 外审 0C/0H R1–R10 全收口，909/909 单测与隔离 Playwright 全绿（详见[外审与 R1–R10 收口记录](docs/规划/业务盘点与画图效率增强/01-外审与R1-R10收口-20261228.md)）。

### 过往版本记录

阶段 5 合并算法 4 天 MVP —— **Day 1 + Day 2 + Day 3 + Day 4 完工 / 4/4 全闭环**（截至 2026-05-08）：
- **Day 1**（v1.12.0，2026-05-06）：类型/框架/saveCanvas 入口三分支改造 + schema parentId 真校验 + 旧数据审计脚本。codex 7 轮审 final 0 high + 0 medium，单测 282→293
- **Day 2**（v1.13.0，2026-05-07）：合并算法主体 — detector + applyDelta + tryMerge + saveCanvas 接合并完整闭环
  - 阶段 A：saveCanvas 快速路径迁移 Delta + 3 helper / 阶段 B 五切片 detector+applyDelta+tryMerge / 阶段 C saveCanvas 接合并 7 case 端到端 / 阶段 D 末尾审 0 issue
  - codex 修订 #2 #3：用 canvas_versions.saved_by 不用 canvases.updated_by（PATCH/publish 会改脏主表）
  - high 风险吸收：saveCanvas 独立持有 deltaB 给 helper 用；tryMerge 内部 deltaB 不外传
  - 单测 293 → 389 / 4 test_gap 挂账 #33/#34
- **Day 3**（v1.14.0，2026-05-07）：客户端接合并响应 + conflict_logs 写入 + Delta 序列化 + 类型契约守门
  - **前置 P-1/P-2/P-3**：开 includeDebugDelta=true / ApiError 扩 conflicts / base_version_expired 补查 currentVersionAuthor
  - **D-1 D-2 D-3**：serialize.ts（7 Map → entries + 64KB 截断）/ conflict_logs.ts（3 种 resolution 同事务 INSERT）/ 客户端类型镜像 + 契约测试
  - **D-4**：useMultiCanvas.save() 处理 merged=true / base_version_expired / conflict 携 conflicts
  - **codex 4 轮审查**：取舍审 → 首轮末尾审戳穿 2 high → 复审戳穿 A 方案破坏不变量 → 三审 PASS B 方案；canEnterBump: true
  - **B 方案核心不变量**：serverVersionRef ≡ projectRef 服务端基线；merged=true + changeSeq 不等时 server-side state 全不动；下次 save 用旧 baseVersion 让服务端再合并
  - **D-3 high #1 修法**：契约测试改 `Assert<T extends true>` + `IsEqual<X,Y>` 真 compile-fail pattern；旧 `type X = ... ? true : never` 沉默通过；反向验证 2 次都让 tsc 真报错
  - 单测 **389 → 406** 全过 / tsc 三端 0 错 / lint:ids 0 违规

- **Day 4**（v1.15.0，2026-05-08）：真冲突 UI + Playwright e2e + BFV bug 修法
  - **codex 7 次审查链**：01 取舍审 → 02 拍板（22 切片）→ 03 切片设计审 → 04 F16-fh 范围判读审 → 05 F16b 小范围审 → 06 F14b 设计取舍审 → 07 末尾审 canEnterBump=true
  - **切片 1+2**（commit `d301fb2`）：类型层 + B 方案不变量三层守门（类型 mergeSavePlan + 单测 g1/g2 + grep check:invariants）
  - **切片 3+4**（commit `7ee4ad5`）：Toast 基建 + ConflictResolutionDialog + BaseVersionExpired 弹窗 + BFV 接入 + check:conflict-guards
  - **F-16a 服务端 5 case**（#34 (a)-(e) 偿还）：annotations 级联 / sheet_removed_modified / deprecated 路径 / E7 warnings / connector E1+E3
  - **F-16b 抽 saveErrorDispatcher 纯函数**（#34 (f)/(h) 偿还）：04 范围判读审拍板"不引入 RTL/jsdom"+ 类型层 `shouldDeleteDraft: false` 字面常量守门 (h) + L2 switch never 穷尽检查 + R5 currentVersion 类型非法测试
  - **F-15 PUT route supertest**（#33 偿还）：6 it 覆盖 DataIntegrityError 500 / conflict 409 + conflicts JSON 序列化 / base_version_expired / 权限优先级 403 / merged 200
  - **F-14a smoke 12/12 + F-14b conflict-flow 32/32**：双 ctx 隔离基建验证 + 3 路径 e2e（直接保存 / 真合并自动通过 / 真冲突弹窗）；06 设计审拍板"单浏览器 + API 模拟对方"模式
  - **F-14b 揪出 BFV 真 bug + C 修法**：BFV [887] 错误兜底页判 `serverError || !project` 让 conflict 路径 setServerError 触发兜底页吞 ConflictResolutionDialog；修法把 setServerError 挪到 rethrow 分支
  - **F-17 末尾审**：canEnterBump=true / 0 critical+high / M1 修法（planSaveError 入参 unknown + 形状守卫防非 ApiError 二次异常）/ L1+L2 挂账 #35 #36
  - 单测 416 → **447**（+31：dispatcher 19 / merge.test +6 / put.test 6）/ tsc 三端 0 错 / lint + check:invariants + check:conflict-guards + typecheck:test 全过

阶段 5 整体进度 **3.5/4 → 4/4**（Day 1 + 2 + 3 + 4 完工，合并算法 4 天 MVP 全闭环）。
- 整阶段时间线：[阶段5/P5-合并算法/README.md](docs/规划/codex审查记录/阶段5/P5-合并算法/README.md)
- Day 1 收尾：[Day1-基建/99-收尾.md](docs/规划/codex审查记录/阶段5/P5-合并算法/Day1-基建/99-收尾.md)
- Day 2 收尾：[Day2-合并算法/99-收尾.md](docs/规划/codex审查记录/阶段5/P5-合并算法/Day2-合并算法/99-收尾.md)
- Day 3 收尾：[Day3-客户端/99-收尾.md](docs/规划/codex审查记录/阶段5/P5-合并算法/Day3-客户端/99-收尾.md)
- **Day 4 收尾**：[Day4-真冲突UI/99-收尾.md](docs/规划/codex审查记录/阶段5/P5-合并算法/Day4-真冲突UI/99-收尾.md)

**阶段 5 后 fix 链**（v1.15.1 → v1.18.0，2026-05-08 → 2026-05-09）：阶段 5 完工后产品交付期连续 fix 部署，**不属于阶段编号**：
- **v1.15.1**：业务用户使用手册 v1.0（580 行 / 13 配图）+ NodeDetailPanel PanelTab 颜色优化 + 技术债登记同步（5 项偿还 + #9 重归类）
- **v1.16.0**：顶栏「📖 使用手册」入口 + Markdown 编译为 HTML（scripts/build-manual.mjs + vite dev middleware）
- **v1.16.1**：DELETE /api/canvases 公共画布 admin-only 收紧（写手册时暴露的安全漏洞，+9 supertest）
- **v1.16.2**：handleDelete 改 canEditNodeData（实际未修真路径——被用户实测发现，触发 v1.16.3）
- **v1.16.3**：handleDelete 真路径用 canDeleteNodeData（含联动 edge 拦截）+ saveErrorDispatcher 加 forbidden_modify_others_node 友好化（autosave 加载即推 baseline 短期对策；#35 仍挂账）
- **v1.17.0**（2026-05-08）：昵称功能 + CanvasSwitcher 公共/个人/创建者前缀
- **v1.18.0**（2026-05-09）：**公共画布编辑警告 + 复制为我的私人画布**——普通用户载入公共画布时弹拦截窗（3 选项：复制副本 / 只查看 / 继续编辑+确认勾选）；顶栏挂主动复制按钮；autosave 锁防试探编辑被 PUT 公共画布。codex 取舍审 9 条 + 末尾审 5 条全采纳（H1+H2+M1-M5+L1-L3）。新增 `usePublicEditAck` hook + `PublicEditWarningDialog` 组件。**Playwright e2e 8/8 全过**（含 H1 autosave 锁验证：复制后 8 秒公共画布 nodes 数未变）
- 单测 447 → **535**（+88）；canDeleteNodeData 16 + dispatcher 6 + canvases.delete 9 + isPublicCanvasReady 10 + ackKey 3 + ...
- **关键经验沉淀**：feedback_real_path_before_done.md 升级 MEMORY.md（同日 4 次反复触发——动手前 reality check 反幻觉原则）

**v1.19.0 — 游客草稿能力 D-1~D-8 完整闭环 + #37/#38 修复**（2026-05-14，10 commits / 三端 HEAD `431b65a`）：
- **#37**（🟡 偿还）起止节点（terminator）背景色调色不生效 — 删 `useFlowHandlers.ts:431-449` 19 行强写默认色分支
- **#38**（🟡 偿还）登录用户 PNG 导出能力 — 新增 `src/utils/export-image.ts` + ExportDropdown 二级菜单（PNG + JSON）+ FlowCanvas `onFitViewReady` prop + BFV `handleExportImage` + 性能优化（skipFonts/cacheBust/pixelRatio 1.5：4 节点 5s→<1s）
- **游客草稿能力**（2026-05-13 立项 / 2026-05-14 全闭环 / [docs/规划/游客草稿能力/](docs/规划/游客草稿能力/)）：
  - `/draft` 独立路由（绕过 AuthProvider）+ LoginPage 入口
  - 裸 React Flow + 4 节点类型（开始/步骤/决策/结束 / SVG `<polygon>` 真菱形 / clip-path 会裁 border 已踩坑）
  - 4 Handle `connectionMode="loose"` + edge label SVG inline 样式（html-to-image 不继承 CSS 变量已踩坑）
  - 撤销/重做（Ctrl+Z/Y 栈深 20）+ 容量提示 + 双击改名 + 双击边加"是/否"label
  - localStorage 持久化（debounce 500ms / version=1 / SaveResult 失败 UI 黄字降级）
  - PNG 导出（复用 `exportCanvasAsPng` < 1s）
  - 反向断言守门（9 case + self-test）：禁导入入口 / 禁服务端通信（fetch /api / axios / ApiError）/ 禁实时通道（WebSocket / EventSource / socket.io）/ 禁 AuthProvider / 禁主应用画布组件
  - Playwright e2e 11/12 PASS（拖拽连线 1 WARN 跳过，由单测兜底）
- **codex 协作三件套两轮跑通**（[01-取舍审-D8](docs/规划/游客草稿能力/codex审查/01-取舍审-D8-末尾审.md) + [02-复审-D8](docs/规划/游客草稿能力/codex审查/02-复审-D8-修法验证.md) + [99-收尾](docs/规划/游客草稿能力/codex审查/99-收尾.md)）：
  - 一轮取舍审 13 条（3 high + 5 medium + 5 low）→ 全采纳 / 挂账 → 单测 547/547 + e2e 11/12 表面闭环
  - **二轮复审 7 条戳穿前轮修法不完整**：R-H1 H1 修法 dangling edge 漏洞（删节点后边没同步过滤）+ R-M3 推翻 H3 仅挂账决策（5 分钟最小修法成本，不应仅挂账）+ R-M2 漏 replace change 类型
  - 关键修法：H1 用 setNodes updater 内 `applyNodeChanges` + 同步过滤悬空 edge + setEdges 一并推快照；H2+M5 删 window CustomEvent 改 React Context `DraftNodeRenameContext` 注入 callback；H3 删 `isUndoRedoRef` + setTimeout(100) 时间窗
- **嵌套式归档约定首例完整实施**：`docs/规划/<功能名>/{方案.md, codex审查/{01-取舍审, 02-复审, 99-收尾}.md}` 走通（与阶段 2-5 旧风格 `阶段X/PXX/NN-审查-主题.md` 并行）
- **neat-freak 模式 B 阶段发版三件套**：bump 1.18.4→1.19.0（package.json + lock）+ 偿还 #37/#38 + 部分偿还 #39（游客版偿还 / 主应用 useFlowHistory L173 + #28 同款仍挂）+ 新挂账 #40（aria-label）+ #41（卸载前 flush debounce）+ 写 99-收尾.md 嵌套式归档
- 单测 535 → **576**（+41 但 [今日实际 +98 含 #38 11 / persistence 10 / useDraftHistory 9 / guards 11 / 其他]）/ tsc 三端 0 错 / 三端 HEAD 同步 `431b65a` / 生产 PM2 真重启 pid=14464 / dbWritable=True

**v1.20.0 — 文本框节点 MVP**（2026-05-18，[docs/规划/文本框节点/](docs/规划/文本框节点/)）：
- **业务诉求**：导出 PNG 后图片上能显示流程说明文字（例如"XXXX流程"）
- **范围**：第 7 种节点类型 `'text'` / 纯展示无 Handle / 三可调（字体 5 选 1 / 字号 5 档 / 颜色 10 色板 + 自定义）/ 默认透明背景 + 黑字 + 24px + 黑体（方案 §6 决策 A 最普适）
- **非范围（先不做）**：背景色 / 边框 / 描边 / 富文本 / 对齐 / 预设模板 / 行内编辑 — 等业务实测反馈再加
- **改造面**：新增 [TextNode](src/components/TextNode/index.tsx)（80 行）+ [TextNodePropertiesPanel](src/components/NodeDetailPanel/TextNodePropertiesPanel.tsx)（170 行）+ NodeType enum 加 `'text'`（client + server schema 同步）+ FlowCanvas nodeTypes 注册 + useFlowOperations onAddNode 加 'text' 独立分支 + NodeDetailPanel 加 `isTextNode` 分支隐废弃 + 隐批注 tab
- **自审 4 条门禁通过 → 跳 codex**：纯展示组件 + 无 mutation 副作用 + 依赖底层已审 + 边界 ≤ 10（节点类型/schema/nodeTypes 注册/onAddNode/详情面板/权限/PNG 导出/拷贝粘贴/撤销重做/自动布局）
- **neat-freak 模式 B 阶段发版三件套**：bump 1.19.0→1.20.0（package.json + lock）+ 无新挂账 + 写 [99-收尾.md](docs/规划/文本框节点/codex审查/99-收尾.md) 嵌套式归档
- 单测 576 → **583**（+7，schema 文本框节点 7 case：type=text / 3 字段 / 非法 key / size 边界 / parent 校验）/ tsc 三端 0 错 / 跳过本地 Playwright 直接生产实测（用户决策 C / 内网回滚成本低）
- **R1 已知风险**：html-to-image 字体可能不嵌入 PNG（5/14 D-4 同款）— 待用户生产实测 5 种字体；如丢失改 SVG `<text>` 直出

**下次 next**（v1.20.0 后下个阶段方向待用户拍板）：
- 选项 A：游客草稿 + 文本框真实使用反馈观察 1-2 周
- 选项 B：阶段 6 多人协作 v2 / 演示 / 培训
- 选项 C：代码质量子阶段（清 lint 74 项 + 偿还 #22-#27 安全债 + 偿还 #35/#36 Day 4 挂账 + #39 主应用版 + #40/#41 "游客草稿打磨"）
- 选项 D：其他新功能（含文本框迭代方向 — 方案 §12：背景色/边框/预设模板/对齐/行内编辑/工具栏快捷按钮）
- 选项 E：招标推送功能调研后排期（5/18 业务一句话需求 / 当前画布 16 是功能描述层 v0.1）

**Day 4 已沉淀的关键约束**（写入 02-拍板记录 + 99-收尾）：
- B 方案不变量已升级为**类型不变量**：`mergeSavePlan` 纯函数 `DeferMergedPlan` 不携带"推进 ref/替换 project"字段；`saveErrorDispatcher` 的 `shouldDeleteDraft: false` 字面常量守门 (h)
- 三层守门齐全：类型层 + 单测 g1/g2 + grep `check:invariants` / `check:conflict-guards`
- 三个 modal 弹窗（Conflict / BaseVersionExpired / DraftRecovery）都用 React Portal 挂 document.body
- ESC 不隐式关闭弹窗 + aria-modal=true + pending action 中 disable 全按钮
- **catch 块决策走 saveErrorDispatcher 纯函数 plan**（switch + never 穷尽检查 + 入参 unknown 形状守卫）；setServerError 仅在 rethrow 路径写（C 修法防 BFV 错误兜底页吞弹窗）

**codex 调用 Windows sandbox 1326 + ARG_MAX 32KB 双坑根治**：大 prompt 必须用 stdin 注入 + 前置代码内容（避开 PowerShell 子进程 1326 / Windows 命令行长度限制）。详见 [P5-合并算法/README.md § codex 协作模式](docs/规划/codex审查记录/阶段5/P5-合并算法/README.md)。

## 给未来 Claude 的话

- 看到 `Date.now()` 拼节点 ID 立刻警觉（已被 lint:ids 拦），用 `src/utils/ids.ts` 的 `newNodeId/newGroupId/newEdgeId`
- 改 `useFlowClipboard.ts` 或 `useMultiCanvas.ts` 复制粘贴路径必读 `src/hooks/useFlowClipboard.test.ts` 单测
- codex 报告里若给"加 rate limit/CDN/SLO 监控"这类建议，先用项目语境过滤
- 修法描述 ≠ 修法实现：codex 揪出"我以为修了实际没改对"已 ≥4 次（P3D-2 step 3 helper 写没用 / P3B 二/三审复制粘贴 idMap 死代码 / P4 useDraftAutosave interval 被 effect deps 重置 / P5 Day 1 五审 M5 元组假断言 TS 不拒编译）。**Read 完整文件不够**——必须用反向测试证明断言/防漏机制生效（如临时删字段跑 tsc 验证报错）
- **动手前 reality check 反幻觉原则**（2026-05-08 v1.16.2→v1.16.3 同日 4 次反复触发升级到 MEMORY.md）：写文档/改 bug/写脚本前必须先核对真实路径——不要凭训练数据 / 直觉 / "我以为"动手；**npm test 全过 ≠ 修对真路径**（v1.16.2 改了 6 文件全是错路径上的，单测 478/478 全过但用户实测 bug 没修）。详见 auto memory `feedback_real_path_before_done.md`（4 落地步骤 + 反幻觉 checklist）
