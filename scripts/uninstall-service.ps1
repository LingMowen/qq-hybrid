#Requires -Version 5.1
<#
.SYNOPSIS
    反注册 qq-hybrid 的计划任务。

.DESCRIPTION
    先停任务，再删任务。任务本来就不存在时也算成功（幂等），
    这样重复执行不会因为「找不到任务」而报错中断。

.PARAMETER TaskName
    计划任务名，默认 QQHybrid，要和 install-service.ps1 用的一致。

.PARAMETER StopProcess
    删完任务后再杀一遍实际在跑的 node 进程。
    只会杀命令行里同时含 src/main.ts 和当前项目根的那些进程，不碰别的 node。

.PARAMETER DryRun
    只打印将要执行的命令，不做任何改动。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts/uninstall-service.ps1 -DryRun

.EXAMPLE
    npm run service:uninstall
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'QQHybrid',
    [switch]$StopProcess,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$preview = $DryRun -or $WhatIfPreference
$WhatIfPreference = $false

$ProjectRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).Path

function Write-Step {
    param([string]$Text)
    Write-Host ''
    Write-Host "── $Text" -ForegroundColor Cyan
}

function Show-Plan {
    param([string]$Text)
    if ($preview) { Write-Host "   〔演练〕将执行：$Text" -ForegroundColor Yellow }
}

# ── 1. 停任务 ──────────────────────────────────────────────────
Write-Step "停止计划任务「$TaskName」"

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
    if ($task.State -eq 'Running') {
        Show-Plan "Stop-ScheduledTask -TaskName `"$TaskName`""
        if (-not $preview) {
            Stop-ScheduledTask -TaskName $TaskName
            Start-Sleep -Milliseconds 500
            Write-Host '   已停止'
        }
    }
    else {
        Write-Host "   当前状态 $($task.State)，不需要停"
    }
}
else {
    Write-Host '   任务不存在，跳过'
}

# ── 2. 删任务 ──────────────────────────────────────────────────
Write-Step "反注册计划任务「$TaskName」"

if ($task) {
    Show-Plan "Unregister-ScheduledTask -TaskName `"$TaskName`" -Confirm:`$false"
    if (-not $preview) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host '   已删除' -ForegroundColor Green
    }
}
else {
    Write-Host '   任务不存在，跳过'
}

# ── 3. 可选：清掉还在跑的进程 ──────────────────────────────────
if ($StopProcess) {
    Write-Step '清理残留的 node 进程'

    # 匹配条件必须同时含入口文件和当前项目根：
    # 只按 src/main.ts 匹配，会把别的项目里同名入口一起杀掉。
    $targets = @()
    try {
        $targets = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop |
            Where-Object {
                $_.CommandLine -and
                $_.CommandLine -like '*src/main.ts*' -and
                $_.CommandLine -like "*$ProjectRoot*"
            }
    }
    catch {
        Write-Host "   查询进程失败：$($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host '   这一步依赖 WMI，权限不足时会失败；任务本身已经删掉了。'
    }

    if ($targets.Count -eq 0) {
        Write-Host '   没有匹配的 node 进程'
    }
    else {
        foreach ($p in $targets) {
            Show-Plan "Stop-Process -Id $($p.ProcessId) -Force"
            if (-not $preview) {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
                Write-Host "   已结束 PID $($p.ProcessId)" -ForegroundColor Green
            }
        }
    }
}
else {
    Write-Host ''
    Write-Host '（node 进程没有动。要一起清掉加 -StopProcess）' -ForegroundColor DarkGray
}

Write-Step '结果'

if ($preview) {
    Write-Host '   演练模式：以上命令都没有真执行。' -ForegroundColor Yellow
    return
}

$still = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($still) {
    Write-Host "   任务仍然存在（状态 $($still.State)），可能需要管理员权限。" -ForegroundColor Yellow
}
else {
    Write-Host '   任务已不存在，反注册完成。' -ForegroundColor Green
}
