# scripts/deploy.ps1 - 客户端部署脚本（替代 hook 内 ssh 调用）
#
# 背景（详见 .claude/skills/deploy/SKILL.md Gotcha #12）：
# post-receive hook 在 git push 派生的 PowerShell 子进程里执行，调 ssh 时会
# 静默失败（exit 0 + stdout 无错，但远端 PM2 实际没真重启）。
# 已稳定复现 3 次（阶段 1 P1A-C / 阶段 2 P2H / P2I）。
#
# 解决方案：把 ssh 调用搬出 hook、改在主 PowerShell 跑（已验证主 PowerShell 完全工作）。
# hook 现在只做 fetch+reset 同步代码，部署的 ssh + build + pm2 restart 由本脚本完成。
#
# 用法：
#   1. git push origin main 和 git push server main（双 push 仍要做）
#   2. 在主 PowerShell（不是 git push 派生的）跑：
#      pwsh scripts/deploy.ps1
#      或 powershell -File scripts/deploy.ps1
#   3. 脚本完成后会显示新 PID + uptime=0s 确认真重启
#
# 也可以传 -SkipBuild 跳过 build（仅 server/ 改动时不需要重新 build 前端）

param(
    [switch]$SkipBuild,
    [switch]$Force  # 跳过"前置 push 检查"（测试用）
)

$ErrorActionPreference = 'Stop'

$SshTarget = 'administrator@172.16.0.138'
$ServerProjectDir = 'E:\business-flow'
$PM2AppName = 'business-flow'

Write-Host "=============================================" -ForegroundColor Cyan
Write-Host "  Business Flow - Deploy (client-side script)" -ForegroundColor Cyan
Write-Host "=============================================" -ForegroundColor Cyan
Write-Host ""

# 1. 前置检查：本地 HEAD 必须 == server/main HEAD（精确比对，不能字符串包含）
# 用 git ls-remote 直接读 server 端 refs/heads/main 的 hash，比 git branch -r --contains 精确：
# - --contains 是子集检查，如果 server 有更新的 commit（比 local 更前），也会"包含"local，
#   但实际部署应该用 server HEAD 不是 local HEAD
# - ls-remote 直接拿到 server 当前指向的 hash，可以严格 ==
if (-not $Force) {
    Write-Host "[1/5] 检查本地 HEAD 与 server HEAD 一致..." -ForegroundColor Yellow
    $localHead = (& git rev-parse HEAD).Trim()
    Write-Host "  本地 HEAD: $localHead"

    $serverRef = & git ls-remote server refs/heads/main 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $serverRef) {
        Write-Host "  ✗ git ls-remote server 失败；请先确认 server remote 配置：" -ForegroundColor Red
        Write-Host "    git remote -v  (应能看到 server -> \\172.16.0.138\C\$\GitRepos\business-flow.git)" -ForegroundColor Red
        exit 1
    }
    $serverHead = ($serverRef -split '\s+')[0].Trim()
    Write-Host "  Server HEAD: $serverHead"

    if ($localHead -ne $serverHead) {
        Write-Host "  ✗ HEAD 不一致，请先跑：" -ForegroundColor Red
        Write-Host "    git push origin main" -ForegroundColor Red
        Write-Host "    git push server main" -ForegroundColor Red
        Write-Host "    然后再跑本脚本" -ForegroundColor Red
        exit 1
    }
    Write-Host "  ✓ HEAD 一致" -ForegroundColor Green
}

# 2. ssh 到 server 跑 npm install + build + pm2 restart
$sshExe = 'C:\Windows\System32\OpenSSH\ssh.exe'
if (-not (Test-Path $sshExe)) {
    Write-Host "✗ 找不到 OpenSSH: $sshExe" -ForegroundColor Red
    Write-Host "  Windows 10/11 安装：Settings → Apps → Optional Features → 'OpenSSH Client'" -ForegroundColor Red
    exit 1
}

# 构造远端命令（一次性走完 install + build + restart）
$buildPart = if ($SkipBuild) { '' } else { ' && npm run build' }
$remoteCmd = "cd /d $ServerProjectDir && npm install --omit=dev --no-audit --no-fund && npm install --include=dev --no-audit --no-fund$buildPart && pm2 restart $PM2AppName --update-env"

Write-Host ""
Write-Host "[2/5] Server 端 install + build + restart..." -ForegroundColor Yellow
Write-Host "  远端命令: $remoteCmd" -ForegroundColor Gray
Write-Host ""

# 关键：在主 PowerShell 跑这段（不是 hook 派生的子进程）—— 已验证可靠
& $sshExe $SshTarget $remoteCmd
$sshExit = $LASTEXITCODE
if ($sshExit -ne 0) {
    Write-Host ""
    Write-Host "✗ ssh 远端命令失败 (exit $sshExit)" -ForegroundColor Red
    exit 1
}

# 3. 等 PM2 启动一会儿（避免 health 探活过早）
Write-Host ""
Write-Host "[3/5] 等 PM2 启动 3 秒..." -ForegroundColor Yellow
Start-Sleep -Seconds 3

# 4. 验 PM2 真重启了（uptime 必须 < 1m）
# 不用 pm2 jlist —— 输出含重复 key（username vs USERNAME 等环境变量大小写冲突）
# ConvertFrom-Json 会报 "duplicated keys"。改用 pm2 list 文本 + 正则
# 关键（codex 兜底审 #1）：所有验证失败必须 exit 1，不能只 WARN 还说部署完成 —— 否则复刻了
# 旧 hook"假绿字"问题，只是位置从 hook 搬到了 deploy 脚本
Write-Host ""
Write-Host "[4/5] 验证 PM2 进程已重启..." -ForegroundColor Yellow
$pm2Output = & $sshExe $SshTarget "pm2 list" 2>&1
$pm2Exit = $LASTEXITCODE
if ($pm2Exit -ne 0) {
    Write-Host "  ✗ pm2 list 失败 (exit $pm2Exit)" -ForegroundColor Red
    Write-Host "    server 端 PM2 异常，请手动 ssh 检查" -ForegroundColor Red
    exit 1
}
# pm2 list 表格行：│ 3 │ business-flow │ ... │ 0s │ ... │
# 按表格列精确匹配应用名（避免子串误命中如 business-flow-staging），并验证秒级 uptime 严格小于 60s
$escapedApp = [regex]::Escape($PM2AppName)
$targetLine = $pm2Output | Where-Object { $_ -match "[│|]\s*\d+\s*[│|]\s*$escapedApp\s*[│|]" } | Select-Object -First 1
if (-not $targetLine) {
    Write-Host "  ✗ pm2 list 输出里找不到精确匹配的 $PM2AppName 行" -ForegroundColor Red
    Write-Host "    PM2 应用可能未注册；尝试：ssh ... pm2 start ecosystem.config.cjs" -ForegroundColor Red
    exit 1
}
Write-Host "  原始行: $targetLine" -ForegroundColor Gray
$cols = @($targetLine -split '[│|]' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
$uptimeCell = $null
# pm2 list 标准列序：id(0) name(1) namespace(2) version(3) mode(4) pid(5) uptime(6) ...
if ($cols.Count -ge 7 -and $cols[6] -match '^(\d+)([smhd])$') {
    $uptimeCell = $cols[6]
} elseif ($targetLine -match '[│|]\s*(\d+)([smhd])\s*[│|]') {
    $uptimeCell = "$($matches[1])$($matches[2])"
}
if (-not $uptimeCell -or -not ($uptimeCell -match '^(\d+)([smhd])$')) {
    Write-Host "  ✗ 找不到合法的 uptime 列（行里没有独立 \d+[smhd] 单元格）" -ForegroundColor Red
    exit 1
}
$uptimeNum = [int]$matches[1]
$uptimeUnit = $matches[2]
Write-Host "  uptime: $uptimeNum$uptimeUnit"
$reallyRestarted = ($uptimeUnit -eq 's' -and $uptimeNum -lt 60) -or ($uptimeUnit -eq 'm' -and $uptimeNum -eq 0)
if (-not $reallyRestarted) {
    Write-Host "  ✗ 进程未真重启（uptime=$uptimeNum$uptimeUnit >= 1m）" -ForegroundColor Red
    Write-Host "    PM2 restart 失败但 ssh 命令返回 0；这是新位置的'假绿字'风险" -ForegroundColor Red
    Write-Host "    手动强制重启：ssh administrator@172.16.0.138 'pm2 restart $PM2AppName'" -ForegroundColor Red
    exit 1
}
Write-Host "  ✓ 进程真重启（uptime $uptimeNum$uptimeUnit < 1m）" -ForegroundColor Green

# 5. health 探活（mode 必须 == 'production'，dbWritable 必须 == true）
# PM2 重启后端口刚绑定时偶发瞬时连接重置，增加最多 3 次短重试（间隔 2 秒）
Write-Host ""
Write-Host "[5/5] /api/health 探活..." -ForegroundColor Yellow
$health = $null
$healthLastErr = $null
$maxHealthAttempts = 3
$attemptsTried = 0
for ($attempt = 1; $attempt -le $maxHealthAttempts; $attempt++) {
    $attemptsTried = $attempt
    try {
        $resp = Invoke-RestMethod -Uri 'http://172.16.0.138:3001/api/health' -TimeoutSec 10
        if (-not $resp) {
            throw '健康检查响应体为空'
        }
        $health = $resp
        $healthLastErr = $null
        break
    } catch {
        $healthLastErr = $_
        if ($attempt -lt $maxHealthAttempts) {
            Write-Host "  ⚠ 第 $attempt/$maxHealthAttempts 次探活暂未就绪，2 秒后重试: $_" -ForegroundColor Yellow
            Start-Sleep -Seconds 2
        }
    }
}
if ($healthLastErr -or -not $health) {
    $reason = if ($healthLastErr) { "$healthLastErr" } else { '响应体为空' }
    Write-Host "  ✗ health 探活失败（已尝试 $attemptsTried/$maxHealthAttempts 次）: $reason" -ForegroundColor Red
    exit 1
}
if ($health.ok -isnot [bool] -or $health.ok -ne $true) {
    Write-Host "  ✗ health.ok != true（实际类型/值：$($health.ok)）" -ForegroundColor Red
    exit 1
}
if ($health.mode -isnot [string] -or $health.mode -cne 'production') {
    Write-Host "  ✗ health.mode='$($health.mode)' 不是严格字符串 production（PM2 ecosystem.config.cjs 没生效？）" -ForegroundColor Red
    exit 1
}
if ($health.dbWritable -isnot [bool] -or $health.dbWritable -ne $true) {
    Write-Host "  ✗ health.dbWritable != true（数据库异常，实际类型/值：$($health.dbWritable)）" -ForegroundColor Red
    exit 1
}
Write-Host "  ✓ health OK: mode=$($health.mode) version=$($health.version) dbWritable=$($health.dbWritable)" -ForegroundColor Green

Write-Host ""
Write-Host "=============================================" -ForegroundColor Green
Write-Host "  部署完成（PM2 真重启 + health 探活全过）" -ForegroundColor Green
Write-Host "=============================================" -ForegroundColor Green
