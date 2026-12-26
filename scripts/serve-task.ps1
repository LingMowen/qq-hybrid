# 计划任务的真实入口：先把遗留的机器人主进程清掉，再前台跑主程序。
#
# 背景：任务动作原先直接是 cmd /c node src/main.ts。Stop-ScheduledTask 只结束
# cmd.exe 那一层，node 变成孤儿继续连着 OneBot 3000 和官方网关 —— 于是每次
# 重启都多一个实例，同一条群消息被处理三次、日志写三份。自己拉起的旧实例要
# 自己收干净，这个脚本就是把这件事做在启动之前，而不是靠人记得手动 taskkill。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$stale = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*src/main.ts*' -and $_.ProcessId -ne $PID }
foreach ($p in $stale) {
  Write-Output "清理遗留实例 PID $($p.ProcessId)"
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
if ($stale) { Start-Sleep -Seconds 2 }

$node = 'D:\ProgramData\node\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node).Source }

& $node --experimental-strip-types --no-warnings src/main.ts
