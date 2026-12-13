@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 Hermes 任务监控看板...
node bin\ensure-server.js --open
if errorlevel 1 (
  echo 启动失败，请检查是否安装了 Node.js 22.5 及以上版本
  pause
)
