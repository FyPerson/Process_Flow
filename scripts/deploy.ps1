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

# 十三审 Codex R6 + Claude R1/R4：调用仓库内零引号脚本 scripts/pm2-state.cjs 解析 pm2 jlist，
# 既规避 Windows PowerShell 5.1 向原生 ssh.exe 传参时剥离内嵌双引号，也严格区分"探测失败(ok=false)"与"应用确实不存在(ok=true, found=false)"
function Get-RemotePm2AppState {
    param([string]$Target, [string]$AppName, [string]$ProjectDir, [string]$SshBin)
    $remoteProbe = "pm2 jlist | node $ProjectDir\scripts\pm2-state.cjs $AppName"
    $lastErr = ''
    for ($try = 1; $try -le 3; $try++) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $out = & $SshBin $Target $remoteProbe 2>&1
            $probeExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($probeExit -eq 0) {
            $jsonLine = ($out | ForEach-Object { "$_" } | Where-Object { $_ -match '^\s*\{.*\}\s*$' } | Select-Object -Last 1)
            if ($jsonLine) {
                try {
                    $parsed = ($jsonLine | ConvertFrom-Json)
                    if ($parsed -and $parsed.ok -eq $true) {
                        return $parsed
                    }
                } catch {
                    $lastErr = "$_"
                }
            } else {
                $lastErr = 'empty or non-JSON probe output'
            }
        } else {
            $errSummary = (($out | ForEach-Object { "$_" } | Where-Object { $_.Trim() -ne '' } | Select-Object -Last 2) -join ' | ')
            $lastErr = if ($errSummary) { "ssh/node exit $probeExit ($errSummary)" } else { "ssh/node exit $probeExit" }
        }
        if ($try -lt 3) {
            Start-Sleep -Seconds 1
        }
    }
    return [pscustomobject]@{ ok = $false; found = $false; error = $lastErr }
}

Write-Host ""
Write-Host "[1.5/5] 记录重启前 PM2 进程基线..." -ForegroundColor Yellow
$beforePm2 = Get-RemotePm2AppState -Target $SshTarget -AppName $PM2AppName -ProjectDir $ServerProjectDir -SshBin $sshExe
if (-not $beforePm2 -or $beforePm2.ok -ne $true) {
    Write-Host "  ✗ 无法读取重启前 PM2 进程基线（$($beforePm2.error)），为防假绿字中止部署" -ForegroundColor Red
    exit 1
}
if ($beforePm2.found) {
    Write-Host "  重启前: pid=$($beforePm2.pid) status=$($beforePm2.status) restart_time=$($beforePm2.restart_time) pm_uptime=$($beforePm2.pm_uptime)" -ForegroundColor Gray
} else {
    Write-Host "  重启前: 确认尚未注册 $PM2AppName（首次启动分支）" -ForegroundColor Gray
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

# 4. 验 PM2 真重启了（精确匹配应用名 + 校验 online/pid + 对比重启前后 pm_uptime/restart_time + uptime < 60s）
# 关键（codex 兜底审 #1 + 十二审 Codex R7 + Claude R7）：所有验证失败必须 exit 1，杜绝假绿字
Write-Host ""
Write-Host "[4/5] 验证 PM2 进程已重启..." -ForegroundColor Yellow
$afterPm2 = Get-RemotePm2AppState -Target $SshTarget -AppName $PM2AppName -ProjectDir $ServerProjectDir -SshBin $sshExe
if (-not $afterPm2 -or $afterPm2.ok -ne $true -or -not $afterPm2.found) {
    Write-Host "  ✗ pm2 jlist 读取失败或找不到精确匹配的 $PM2AppName 进程（$($afterPm2.error)）" -ForegroundColor Red
    Write-Host "    PM2 应用可能未注册或读取失败；尝试：ssh ... pm2 list" -ForegroundColor Red
    exit 1
}
$rawUptimeMs = [int64]$afterPm2.now - [int64]$afterPm2.pm_uptime
if ($rawUptimeMs -lt 0) {
    Write-Host "  ✗ 检测到异常的未来启动时间（pm_uptime=$($afterPm2.pm_uptime) > now=$($afterPm2.now)）" -ForegroundColor Red
    exit 1
}
$uptimeSec = [Math]::Floor($rawUptimeMs / 1000)
Write-Host "  重启后: pid=$($afterPm2.pid) status=$($afterPm2.status) restart_time=$($afterPm2.restart_time) uptime=${uptimeSec}s" -ForegroundColor Gray
if ($afterPm2.status -cne 'online' -or [int]$afterPm2.pid -le 0) {
    Write-Host "  ✗ 进程未处于 online 状态或 PID 无效（status=$($afterPm2.status), pid=$($afterPm2.pid)）" -ForegroundColor Red
    exit 1
}
$stateAdvanced = $true
if ($beforePm2 -and $beforePm2.found) {
    $stateAdvanced = ([int64]$afterPm2.pm_uptime -gt [int64]$beforePm2.pm_uptime) -or ([int]$afterPm2.restart_time -gt [int]$beforePm2.restart_time)
}
if (-not $stateAdvanced) {
    Write-Host "  ✗ 进程重启前后 pm_uptime 与 restart_time 均未推进，restart 未实际生效" -ForegroundColor Red
    Write-Host "    手动强制重启：ssh administrator@172.16.0.138 'pm2 restart $PM2AppName'" -ForegroundColor Red
    exit 1
}
if ($uptimeSec -ge 60) {
    Write-Host "  ✗ 进程 uptime=${uptimeSec}s >= 60s，不符合刚刚重启预期" -ForegroundColor Red
    Write-Host "    手动强制重启：ssh administrator@172.16.0.138 'pm2 restart $PM2AppName'" -ForegroundColor Red
    exit 1
}
Write-Host "  ✓ 进程真重启（online, pid=$($afterPm2.pid), uptime=${uptimeSec}s, restart_time=$($afterPm2.restart_time)）" -ForegroundColor Green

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
