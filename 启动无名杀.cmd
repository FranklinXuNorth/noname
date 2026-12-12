@echo off
chcp 65001 >nul
title 无名杀 · 开发服务器
cd /d "%~dp0"
echo 正在启动无名杀开发服务器……
echo 客户端地址：http://127.0.0.1:8081
echo.
echo 提示：当前局面会自动保存到 data\save.json，刷新或重启后自动续上；
echo       背景音乐会从上次播放的曲目和位置继续；
echo       对局中点右上角「重启续局」可强制保存并刷新续局。
echo       按 Ctrl+C 停止服务器。
echo.
call pnpm dev
pause
