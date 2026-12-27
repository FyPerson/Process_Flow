// 十五审 Codex R4 + Claude R1/R5：供 scripts/deploy.ps1 经 ssh 调用的零引号 PM2 状态解析脚本
// 从 stdin 读取 `pm2 jlist` 输出（容忍前置提示行，按 JSON 数组提取），
// 先校验清单内全部条目均具备可识别的进程对象结构与有效非空应用名（拒绝 [{}] / [null] 伪装 found=false），
// 再按应用名精确查找并对 pid / status / pm_uptime / restart_time 做严格类型与范围校验，缺失或异常一律非零退出。
'use strict';

const fs = require('fs');

const appName = process.argv[2];
if (!appName) {
  console.error('usage: pm2 jlist | node scripts/pm2-state.cjs <appName>');
  process.exit(2);
}

function parsePm2List(raw) {
  try {
    const direct = JSON.parse(raw);
    if (Array.isArray(direct)) return direct;
  } catch {
    // fallback: PM2 可能在 stdout 前输出守护进程提示行，逐行寻找 JSON 数组
  }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(line);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // continue
    }
  }
  throw new Error('pm2 jlist output does not contain a valid JSON array');
}

try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  const list = parsePm2List(raw);

  // 十五审 Codex R4：判定 found=false 前严格校验数组内每条记录均为合法进程对象且含有效非空 name
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`invalid pm2 process entry at index ${i}`);
    }
    if (typeof entry.name !== 'string' || entry.name.trim().length === 0) {
      throw new Error(`missing or invalid process name at index ${i}`);
    }
  }

  const app = list.find((p) => p.name === appName);
  if (!app) {
    console.log(JSON.stringify({ ok: true, found: false }));
    process.exit(0);
  }
  const env = app.pm2_env;
  if (!env || typeof env !== 'object') {
    throw new Error(`missing pm2_env for app ${appName}`);
  }
  const pid = app.pid;
  const status = env.status;
  const pmUptime = env.pm_uptime;
  const restartTime = env.restart_time;
  const now = Date.now();

  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 0) {
    throw new Error(`invalid pid: ${String(pid)}`);
  }
  if (typeof status !== 'string' || status.length === 0) {
    throw new Error(`invalid status: ${String(status)}`);
  }
  if (typeof pmUptime !== 'number' || !Number.isFinite(pmUptime) || pmUptime <= 0) {
    throw new Error(`invalid pm_uptime: ${String(pmUptime)}`);
  }
  if (typeof restartTime !== 'number' || !Number.isInteger(restartTime) || restartTime < 0) {
    throw new Error(`invalid restart_time: ${String(restartTime)}`);
  }
  if (pmUptime > now) {
    throw new Error(`future pm_uptime (${pmUptime} > now ${now})`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      found: true,
      pid,
      status,
      pm_uptime: pmUptime,
      restart_time: restartTime,
      now,
    }),
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
