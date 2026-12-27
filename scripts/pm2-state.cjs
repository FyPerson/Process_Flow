// 十三审 Claude R1 + Codex R6：供 scripts/deploy.ps1 经 ssh 调用的零引号 PM2 状态解析脚本
// 从 stdin 读取 `pm2 jlist` 输出，按应用名精确查找并输出纯 ASCII 单行 JSON，
// 既规避 PowerShell 5.1 原生命令双引号剥离，也规避 ConvertFrom-Json 对重名环境变量键报错。
'use strict';

const fs = require('fs');

const appName = process.argv[2];
if (!appName) {
  console.error('usage: pm2 jlist | node scripts/pm2-state.cjs <appName>');
  process.exit(2);
}

try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) {
    throw new Error('pm2 jlist output is not an array');
  }
  const app = list.find((p) => p && p.name === appName);
  if (!app) {
    console.log(JSON.stringify({ ok: true, found: false }));
    process.exit(0);
  }
  const env = app.pm2_env || {};
  console.log(
    JSON.stringify({
      ok: true,
      found: true,
      pid: Number(app.pid || 0),
      status: String(env.status || ''),
      pm_uptime: Number(env.pm_uptime || 0),
      restart_time: Number(env.restart_time || 0),
      now: Date.now(),
    }),
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
