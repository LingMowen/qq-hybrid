#Requires -Version 5.1
<#
.SYNOPSIS
    把 qq-hybrid 注册成 Windows 计划任务，开机 / 登录后自动常驻。

.DESCRIPTION
    用系统自带的计划任务，不依赖 nssm 之类的外部工具。

    任务名默认 QQHybrid，包含两个触发器（开机 + 登录）和一个动作：
        node --experimental-strip-types --no-warnings src/main.ts
    动作的工作目录固定为项目根，因为 src/main.ts 里的路径是按项目根解析的。

    幂等：重复运行不会报错，内部先反注册同名任务再注册。

.PARAMETER TaskName
    计划任务名，默认 QQHybrid。

.PARAMETER ProjectRoot
    项目根目录。默认取本脚本所在目录的上一级。

.PARAMETER NodeExe
    node.exe 的完整路径。默认从 PATH 里找。

.PARAMETER DryRun
    只打印将要执行的命令和参数，不做任何改动。

.PARAMETER StartNow
    注册完成后立刻启动一次任务。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts/install-service.ps1 -DryRun

.EXAMPLE
    npm run service:install
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'QQHybrid',
    [string]$ProjectRoot = '',
    [string]$NodeExe = '',
    [switch]$DryRun,
    [switch]$StartNow
)

$ErrorActionPreference = 'Stop'

# -DryRun 与 PowerShell 自带的 -WhatIf 走同一条路：都只打印、不动手。
# 先把 -WhatIf 的意图收进 $preview，再把 $WhatIfPreference 复位，
# 否则后面调用的 cmdlet 会各自再演练一遍，输出会散成一堆碎片。
$preview = $DryRun -or $WhatIfPreference
$WhatIfPreference = $false

function Write-Step {
    param([string]$Text)
    Write-Host ''
    Write-Host "── $Text" -ForegroundColor Cyan
}

# 演练时把「本来要执行什么」原样打出来，方便对照排查。
function Show-Plan {
    param([string]$Text)
    if ($preview) { Write-Host "   〔演练〕将执行：$Text" -ForegroundColor Yellow }
}

function Write-Ok {
    param([string]$Text)
    Write-Host "   $Text" -ForegroundColor Green
}

function Write-Warn {
    param([string]$Text)
    Write-Host "   $Text" -ForegroundColor Yellow
}

# ── 0. 前置检查 ────────────────────────────────────────────────
Write-Step '检查运行环境'

if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $ProjectRoot = Split-Path -Parent $PSScriptRoot
}
$ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
Write-Host "   项目根：$ProjectRoot"

$entry = Join-Path $ProjectRoot 'src\main.ts'
if (-not (Test-Path -LiteralPath $entry)) {
    throw "找不到入口文件 $entry。请用 -ProjectRoot 指定正确的项目根。"
}
Write-Host "   入口文件：$entry"

if ([string]::IsNullOrWhiteSpace($NodeExe)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw 'PATH 里找不到 node。请先安装 Node.js 22 或更高版本，或用 -NodeExe 指定完整路径。'
    }
    $NodeExe = $cmd.Source
}
if (-not (Test-Path -LiteralPath $NodeExe)) {
    throw "node 路径不存在：$NodeExe"
}

# --experimental-strip-types 需要 Node 22.6 以上，低于这个版本任务会一起跑不起来，
# 所以在注册前就拦下，别等开机后才发现。
$nodeVersionText = (& $NodeExe -v).Trim()
$m = [regex]::Match($nodeVersionText, '^v(\d+)\.(\d+)\.(\d+)')
if (-not $m.Success) {
    throw "读不出 node 版本（输出：$nodeVersionText）"
}
$verMajor = [int]$m.Groups[1].Value
$verMinor = [int]$m.Groups[2].Value
Write-Host "   node：$NodeExe（$nodeVersionText）"
# PATH 里第一个 node 有可能不是正式安装（例如某些宿主会把自带的 node 塞进 PATH）。
# 那种路径会随宿主升级而消失，计划任务到时候就起不来了，所以给一句提醒。
if ($NodeExe -notmatch 'nodejs|nvm|node\node.exe') {
    Write-Warn "这个 node 不像标准安装路径。若它是某个应用自带的副本，升级后计划任务会失效；建议用 -NodeExe 指定正式的 Node 路径。"
}
if ($verMajor -lt 22 -or ($verMajor -eq 22 -and $verMinor -lt 6)) {
    throw "node 版本过低（$nodeVersionText）。--experimental-strip-types 需要 22.6 或更高。"
}

# 计划任务以当前用户身份运行：动作要读写项目目录、要能访问用户级配置。
$userId = "$env:USERDOMAIN\$env:USERNAME"
Write-Host "   运行身份：$userId"

# ── 1. 组装任务 ────────────────────────────────────────────────
Write-Step '组装计划任务定义'

$nodeArgs = '--experimental-strip-types --no-warnings src/main.ts'
Write-Host "   动作命令：cmd.exe /c `"`"$NodeExe`" $nodeArgs`""
Write-Host "   工作目录：$ProjectRoot"
Write-Host '   触发器：开机（AtStartup）+ 登录（AtLogOn）'

# 直接用 node.exe 当动作会被计划任务以 0x80070005（拒绝访问）拒掉：
# 实测 2026-12-13，同一身份下 `cmd /c node -v` 能跑、`node -v` 直接被拒，
# 而 node.exe 的 ACL 对 Users/Authenticated Users 都是 ReadAndExecute。
# 包一层 cmd.exe 就稳定能起，所以这里不把 node 直接交给任务调度器。
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"`"$NodeExe`" $nodeArgs`"" -WorkingDirectory $ProjectRoot

$triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -AtLogOn -User $userId)
)

# ExecutionTimeLimit 归零 = 不限时。默认 3 天会把常驻服务强杀，必须改。
# MultipleInstances IgnoreNew = 已经在跑就不再起第二个，避免两条连接同时在线。
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited

# ── 2. 先反注册同名任务（幂等） ────────────────────────────────
Write-Step "反注册可能存在的旧任务「$TaskName」"

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "   已存在同名任务（当前状态 $($existing.State)），先删掉再重建"
    Show-Plan "Unregister-ScheduledTask -TaskName `"$TaskName`" -Confirm:`$false"
    if (-not $preview) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Ok '旧任务已删除'
    }
}
else {
    Write-Host '   没有同名任务，跳过'
}

# ── 3. 注册 ────────────────────────────────────────────────────
Write-Step "注册计划任务「$TaskName」"

Show-Plan "Register-ScheduledTask -TaskName `"$TaskName`" -Action <node ... src/main.ts> -Trigger AtStartup,AtLogOn -Settings <不限时/忽略重复> -Principal $userId"
if (-not $preview) {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $triggers `
        -Settings $settings `
        -Principal $principal `
        -Description 'qq-hybrid：OneBot 收 / 官方机器人发的双路桥接，开机常驻' `
        -Force | Out-Null
    Write-Ok '注册完成'
}

# ── 3.5 启动前清掉孤儿进程 ────────────────────────────────────
# 计划任务的 /End 只结束 cmd 包装，真正的 node 子进程会留下来变成孤儿。
# 多实例的后果不是「多占内存」，而是群里每条消息被处理两遍、同一张卡片发两道，
# 日志里还会看到同一条消息重复三行——排查时很容易被当成业务 bug。
Write-Step '清理旧实例'

$stale = @(
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'main\.ts' }
)
Show-Plan ("Stop-Process -Id " + (($stale | ForEach-Object { $_.ProcessId }) -join ',') + ' -Force')
if (-not $preview) {
    foreach ($p in $stale) {
        try {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
        }
        catch {
            Write-Warn "结束进程 $($p.ProcessId) 失败：$_"
        }
    }
    if ($stale.Count -gt 0) {
        Start-Sleep -Seconds 2
        Write-Ok "已结束 $($stale.Count) 个旧实例"
    }
    else {
        Write-Ok '没有旧实例'
    }
}

# ── 4. 立刻启动（可选） ────────────────────────────────────────
if ($StartNow) {
    Write-Step '立刻启动任务'
    Show-Plan "Start-ScheduledTask -TaskName `"$TaskName`""
    if (-not $preview) {
        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Seconds 2
        $t = Get-ScheduledTask -TaskName $TaskName
        Write-Ok "已启动，当前状态 $($t.State)"
    }
}

# ── 5. 结果与后续操作 ──────────────────────────────────────────
Write-Step '结果'

if ($preview) {
    Write-Warn '演练模式：以上命令都没有真执行。去掉 -DryRun / -WhatIf 再跑一次才会生效。'
    return
}

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
    throw "注册后查不到任务「$TaskName」，请检查是否有权限创建计划任务。"
}

Write-Host "   任务名：$($task.TaskName)"
Write-Host "   状态：$($task.State)"
Write-Host "   动作：$($task.Actions[0].Execute) $($task.Actions[0].Arguments)"
Write-Host "   工作目录：$($task.Actions[0].WorkingDirectory)"

Write-Host ''
Write-Host '常用命令：' -ForegroundColor Cyan
Write-Host "   查看状态   Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName,State"
Write-Host "   手动启动   Start-ScheduledTask -TaskName $TaskName"
Write-Host "   停止       Stop-ScheduledTask  -TaskName $TaskName"
Write-Host "   立即运行   schtasks /Run /TN $TaskName"
Write-Host "   反注册     npm run service:uninstall"

Write-Host ''
Write-Host '注意事项：' -ForegroundColor Cyan
Write-Host '   · 触发器里有「开机」，但任务身份是当前登录用户（Interactive），'
Write-Host '     所以实际生效时机是「该用户登录之后」。要真正在无人登录时启动，'
Write-Host '     得用 SYSTEM 身份或改 LogonType，那需要管理员权限并且会丢掉用户环境。'
Write-Host '   · 计划任务不重定向 stdout，前台日志不会落到 logs/hybrid.log。'
Write-Host '     要留日志文件就用 npm start 或 node scripts/start-detached.mjs 起，'
Write-Host '     或者给进程加自己的日志落盘（见 docs/project/ops-manual.md）。'
