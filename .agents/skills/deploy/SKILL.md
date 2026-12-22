---
name: deploy
description: 提交代码并部署业务全景图到内网生产服务器（172.16.0.138:3001）。仅在用户明确输入 /deploy 或要求提交并部署上线时触发；询问流程、核查或维护本技能时不触发实际推送或部署。
---

# 部署到生产服务器（业务全景图 · 跨 AI 适配版）

本技能是原 Claude Code 技能 [`.claude/skills/deploy/SKILL.md`](../../../.claude/skills/deploy/SKILL.md) 的跨 AI 适配版，供 Antigravity / Codex 等支持 `.agents/skills/` 的宿主发现使用。历史踩坑全文（Gotcha #1–#12）仍保留在原文件供溯源；独立审查流程请使用 `claude-code-review-bridge` 与 `F:/AI协作/技能与工作流/独立审查.md`，不混入部署技能。

## 项目部署架构（v2 两段式，2026-04-30 起）

本项目采用**双 push 同步代码 + 客户端脚本执行远端构建与重启**的两段式部署：

1. **双远端同步**
   - `origin`：`https://github.com/FyPerson/Process_Flow.git`（备份仓库，无部署副作用）
   - `server`：`\\172.16.0.138\C$\GitRepos\business-flow.git`（内网 bare repo）
   - 推送到 `server` 会触发 [scripts/server-hooks/post-receive.ps1](../../../scripts/server-hooks/post-receive.ps1)，**仅做 `fetch + reset + clean`** 将代码同步到 `\\172.16.0.138\E$\business-flow`，不再在 hook 内调 SSH（避免派生子进程静默失败）。
2. **客户端构建、重启与强校验**
   - 在主 PowerShell 执行 [`scripts/deploy.ps1`](../../../scripts/deploy.ps1)（仅 `server/` 改动可加 `-SkipBuild`）。
   - 脚本内置 5 步强校验（任一步失败即 `exit 1`，绝不假绿字）：
     1. 严格比对本地 `HEAD == git ls-remote server refs/heads/main`
     2. SSH 到 `administrator@172.16.0.138` 在 `E:\business-flow` 执行 `npm install` + `npm run build` + `pm2 restart business-flow --update-env`
     3. 等待 PM2 启动 3 秒
     4. 解析 `pm2 list` 验证 `business-flow` 的 `uptime < 1m`（确认真重启）
     5. 探活 `http://172.16.0.138:3001/api/health`，确认 `ok === true`、`mode === 'production'`、`dbWritable === true`

### 生产环境关键参数

- 地址与端口：`http://172.16.0.138:3001/`
- SSH 目标：`administrator@172.16.0.138`（小写用户名，使用 `C:\Windows\System32\OpenSSH\ssh.exe`）
- PM2 进程名：`business-flow`，配置见 [ecosystem.config.cjs](../../../ecosystem.config.cjs)（`NODE_ENV=production` / `PORT=3001`）
- 部署工作目录：`E:\business-flow`；生产数据目录：`E:\business-flow-data`（必须保持在仓库工作区外）
- 停机窗口：每次 PM2 重启用户侧感知约 5–10 秒短暂空白

### 三条铁律

1. **双 push 铁律**：进入 `main` 的每次提交，无论代码还是纯文档改动，都必须同时推 `origin` 与 `server`，保持三端 HEAD 一致。
2. **免重启边界**：仅改动非运行时文件（`docs/`、`.claude/`、`.agents/`、`README.md`）时，双 push 后**不需要**跑 `scripts/deploy.ps1`。
3. **显式暂存铁律**：严禁 `git add -A` 或 `git add .`，每次提交只显式列出本次变更文件，不得碰工作区历史未提交资产。

## Windows PowerShell 5.1 与沙箱边界

- **Shell 语法**：本机为 Windows PowerShell 5.1，不使用 `&&` 连写命令；拆成独立命令或在单步内用 `;` 后检查 `$LASTEXITCODE`。
- **沙箱最小提权**：只读检查（`git status` / `git log` / `git diff`）及本地校验（`npm test`、`tsc --noEmit`）在沙箱内执行；仅单条需要写 `.git/`（`git add` / `commit` / `merge` / `branch`）、网络/UNC 推送（`git push origin/server`）或 SSH/探活（`scripts/deploy.ps1`）的命令单独在沙箱外执行，不把前置步骤与推送/部署拼在同一条提权命令中。
- **残留 `nul` 清理**：若仓库根目录误生 Windows 保留文件名 `nul`，不要用 `rm -f ./nul`，改用：
  ```powershell
  cmd /c "if exist \\?\%CD%\nul del \\?\%CD%\nul"
  ```

## 执行步骤（按顺序执行，不可跳步）

### 1. 核对现场与分支

在仓库根目录执行只读核查：
- `git status --short`：区分本次新增/改动与历史保留的未提交文件。
- `git branch -vv` 与 `git log --oneline --decorate -n 10`：确认当前分支、`main`、`origin/main`、`server/main` 位置及祖先关系。
- 如存在残留 `nul` 文件，先按上方 Windows 扩展路径清理。
- 若工作区无新改动、仅重推/重部署当前 `main`，直接跳至步骤 3 输出预览确认。

### 2. 核对版本号与发版前门禁

1. 读取 `package.json` 与 `package-lock.json` 顶部 `version` 字段；若用户已指定目标版本（例如合并多个分支统一发 `v1.21.0`），以用户指定为准；否则按语义化版本规则计算：

   | 提交前缀 | 版本变化 | 示例 |
   |---|---|---|
   | `feat:` | minor +1 | `1.20.0 → 1.21.0` |
   | `fix:` / `style:` / `refactor:` / `perf:` | patch +1 | `1.20.0 → 1.20.1` |
   | `docs:` / `chore:` / `test:` | 不变 | `1.21.0 → 1.21.0` |
   | `BREAKING:` | major +1 | `1.21.0 → 2.0.0` |

2. 涉及 `src/` 或 `server/` 改动时，确认已通过项目工程红线：
   - `npm test`（含 `lint:ids`、`check:invariants`、`check:conflict-guards`、`typecheck:test`、全量单测）
   - 三端类型检查（必须显式 `-p`）：
     - `npx tsc --noEmit -p tsconfig.client.json`
     - `npx tsc --noEmit -p tsconfig.server.json`
     - `npx tsc --noEmit -p tsconfig.test.json`
   - 改动 React Flow 派生、跨组件通信或 hook 联动时，已通过隔离 Playwright e2e 回归。
3. 若本次同时改动前后端持久化字段或画布结构（如新节点类型/新字段），在下一步预览中明确提醒：**上线前先通知团队保存并关闭旧页面，部署完成后再重新打开**，防止旧客户端保存覆盖新字段。

### 3. 显示部署预览并等待用户确认（硬停点）

在执行推送或生产脚本前，**必须**呈现以下预览，等用户明确同意后再继续：

```markdown
## 部署预览

- 分支与合入：<当前分支 → main（fast-forward / merge）>
- 待提交/待发布范围：<显式文件列表或合入提交范围>
- 保留未动：<历史未提交文件清单，确认不入本次提交>
- 提交信息：<commit message>
- 版本号：<旧版本 → 新版本（package.json / package-lock.json 同步）或 保持 vX.Y.Z>
- 推送目标：origin/main（GitHub 备份）+ server/main（生产同步）
- 远端部署脚本：执行 scripts/deploy.ps1（全量构建 / -SkipBuild / 非运行时改动免跑）
- 上线提醒：<如需团队先保存关页，写明原因>

是否继续执行推送与生产部署？
```

### 4. 版本同步、本地提交与合入 `main`

- 如需改版，同步更新 `package.json` 与 `package-lock.json` 顶部两处 `"version"`。
- 按显式路径 `git add <files>` 后执行 `git commit`。
- 若开发在功能分支且 `main` 为其严格祖先，将本地 `main` fast-forward 到目标提交并切到 `main`（注意：若工作区有保留未提交修改且与旧 `main` 有文件差异，可先在当前分支完成提交并用 `git branch -f main HEAD` 更新本地 `main` 后再 `git checkout main`，避免覆盖或丢弃保留改动）。

### 5. 双 push（逐条执行）

1. 先推备份仓库（无生产副作用）：
   ```powershell
   git push origin main
   ```
2. 再推内网生产 bare repo（触发 `post-receive.ps1` 同步代码）：
   ```powershell
   git push server main
   ```
   确认输出包含 `Code synced` 且退出码为 `0`；若 hook 失败，查看 `%TEMP%\business-flow-hook.log`。

### 6. 执行客户端部署脚本（运行时有改动时）

- 前后端或依赖有改动：
  ```powershell
  powershell -File scripts/deploy.ps1
  ```
- 仅 `server/` 改动可跳过前端构建：
  ```powershell
  powershell -File scripts/deploy.ps1 -SkipBuild
  ```
- 仅非运行时文件改动（`docs/`、`.claude/`、`.agents/`、`README.md`）则跳过本步。

### 7. 状态文档核对（按需）

- 本项目已无旧版 `开发记录.md`，不再新建。
- 实际权威状态文档为 [CLAUDE.md](../../../CLAUDE.md)「当前阶段」、[_00待办清单/业务全景图待办清单.html](../../../_00待办清单/业务全景图待办清单.html)（由 `.git/info/exclude` 忽略，本地手工维护），阶段发版时同步 [docs/规划/技术债务登记.md](../../../docs/规划/技术债务登记.md) 与专题 `99-收尾.md`。
- 如需同步入仓状态文档，尽量在双 push 前完成提交，避免发版后留下额外未推送提交。

### 8. 输出部署结果

简明汇报：
- 部署状态（成功 / 失败及具体步骤）
- 版本号（`vX.Y.Z`）
- 三端 HEAD 短 hash（本地 `main`、`origin/main`、`server/main`）
- `deploy.ps1` 探活结果（PM2 uptime、`version`、`mode`、`dbWritable`）
- 访问地址：`http://172.16.0.138:3001/`
- 不自动写 worklog 或共享记忆；涉及新功能或重大重构时，仅在末尾提示用户可按需执行沉淀。

## 常见故障速查

- **步骤 1 报 HEAD 不一致**：未执行或未成功完成 `git push server main`，先补推再跑 `deploy.ps1`。
- **PM2 `uptime >= 1m` 或端口孤儿进程**：SSH 到 `administrator@172.16.0.138` 对比 `netstat -ano | findstr ":3001"` 与 `pm2 list` 中 `business-flow` 的 PID；若不一致，执行 `pm2 stop business-flow` → `taskkill /F /PID <孤儿PID>` → `pm2 start ecosystem.config.cjs` 后重测。
- **远端 `npm install` 下载 native prebuild（如 `better-sqlite3`）超时**：本机拉取对应 release 包，`scp` 至服务器 `C:/Users/Administrator/AppData/Local/npm-cache/_prebuilds/` 命中缓存后重试。
- **修改过 `scripts/server-hooks/post-receive.ps1`**：必须同步复制到 `\\172.16.0.138\C$\GitRepos\business-flow.git\hooks\post-receive.ps1` 并逐字节比对一致，防止双份漂移。
