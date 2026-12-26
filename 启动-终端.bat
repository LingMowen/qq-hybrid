@echo off
title QQ Hybrid
cd /d "E:\编程\zibiapp\qq-hybrid"
powershell -NoProfile -ExecutionPolicy Bypass -File "C:\dsh-bin\clean-main.ps1"
start "Blacklist API" cmd.exe /c "C:\dsh-bin\blacklist.bat"
"D:\ProgramData\node\node.exe" --experimental-strip-types --no-warnings src\main.ts
echo.
echo [x] hybrid 已退出，按任意键关闭。
pause >nul
