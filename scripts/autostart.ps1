# Agent HQ: start your bots in the background every time you log in.
# Also starts the PowerShell helper (scripts\hq_shell.py) so the HQ's PowerShell panel works.
#
#   Set up:  powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1
#   Status:  powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Status
#   Remove:  powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Remove
#   One bot: add -Only "PowerShell helper" (any part of its name) to set up, check or remove just that one;
#            the others keep running untouched.
#
# Each bot gets a Task Scheduler entry named "AgentHQ - ...". It runs with pythonw (no window),
# restarts up to 3 times if it crashes, and writes its output to agent-hq\logs\.

param([switch]$Remove, [switch]$Status, [string]$Only = "")
$ErrorActionPreference = "Stop"

$hq = Split-Path $PSScriptRoot -Parent
$logs = Join-Path $hq "logs"
$runner = Join-Path $PSScriptRoot "run_hidden.py"

$bots = @(
    @{ Name = "AgentHQ - Price scanner"
       Script = "$HOME\my-scanner\src\server.py"
       Log = "scanner.log"; Port = 8765 },
    @{ Name = "AgentHQ - GoodPicks scheduler"
       Script = "$HOME\goodpicks\scheduler.py"
       Log = "goodpicks-scheduler.log"; Port = 0 },
    # the Applications desk in the Career room: drafted applications and their deadlines
    @{ Name = "AgentHQ - Job deadlines"
       Script = "$hq\scripts\job_deadlines.py"
       Log = "job-deadlines.log"; Port = 0 },
    # the Inbox and Calendar desks in the Acme Media room (read-only Gmail and Calendar; see docs/MANUAL.md)
    @{ Name = "AgentHQ - Inbox"
       Script = "$hq\scripts\inbox_bot.py"
       Log = "inbox-bot.log"; Port = 0 },
    # the Money desk and tab: your P&L ledger, Kalshi bets settled from Kalshi's results (see docs/MANUAL.md)
    @{ Name = "AgentHQ - Money"
       Script = "$hq\scripts\money.py"
       Log = "money.log"; Port = 0 },
    # the boards on the Career, Trading and Acme Media walls (reads those projects' files; see scripts\boards.py)
    @{ Name = "AgentHQ - Boards"
       Script = "$hq\scripts\boards.py"
       Log = "boards.log"; Port = 0 },
    # goes amber when a bot keeps logging the same error while its own desk says idle (see scripts\log_watch.py)
    @{ Name = "AgentHQ - Log watch"
       Script = "$hq\scripts\log_watch.py"
       Log = "log-watch.log"; Port = 0 },
    # lets the HQ's PowerShell panel reach this PC (needs SHELL_TOKEN and pywinpty)
    @{ Name = "AgentHQ - PowerShell helper"
       Script = "$hq\scripts\hq_shell.py"
       Log = "shell-helper.log"; Port = 0 }
)
if ($Only) {
    $bots = @($bots | Where-Object { $_.Name -like "*$Only*" })
    if (-not $bots) { throw "No bot in this script matches '$Only'." }
}

if ($Remove) {
    foreach ($b in $bots) {
        Stop-ScheduledTask -TaskName $b.Name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $b.Name -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "Removed: $($b.Name)"
    }
    return
}

if ($Status) {
    $tasks = Get-ScheduledTask -TaskName "AgentHQ - *" -ErrorAction SilentlyContinue | Where-Object { -not $Only -or $_.TaskName -like "*$Only*" }
    if (-not $tasks) { Write-Host "No Agent HQ tasks are set up."; return }
    foreach ($t in $tasks) {
        $i = $t | Get-ScheduledTaskInfo
        Write-Host ("{0}: {1}, last started {2}, last result {3}" -f $t.TaskName, $t.State, $i.LastRunTime, $i.LastTaskResult)
    }
    Write-Host "Logs: $logs"
    return
}

# pythonw.exe sits next to the python.exe you normally use
$py = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $py) { throw "Python isn't on your PATH, so the bots can't be started." }
$pyw = Join-Path (Split-Path $py) "pythonw.exe"
if (-not (Test-Path $pyw)) { throw "Couldn't find pythonw.exe next to $py." }

if (-not $env:HQ_URL -or -not $env:HQ_TOKEN) {
    Write-Warning "HQ_URL or HQ_TOKEN isn't set in this window. The bots will run but won't report to Agent HQ until both are set with setx and you log in again."
}

New-Item -ItemType Directory -Force $logs | Out-Null

$user = "$env:USERDOMAIN\$env:USERNAME"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

foreach ($b in $bots) {
    if (-not (Test-Path $b.Script)) { Write-Warning "Skipped $($b.Name): $($b.Script) wasn't found."; continue }
    $log = Join-Path $logs $b.Log
    $arguments = '"{0}" "{1}" "{2}"' -f $runner, $log, $b.Script
    $action = New-ScheduledTaskAction -Execute $pyw -Argument $arguments -WorkingDirectory (Split-Path $b.Script)
    try {
        Register-ScheduledTask -TaskName $b.Name -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
            -Description "Started at log on by Agent HQ autostart.ps1" -Force | Out-Null
    } catch {
        Write-Warning "Windows refused to create '$($b.Name)': $($_.Exception.Message)"
        Write-Warning "Open PowerShell with right-click > Run as administrator and run this script again."
        continue
    }

    $busy = $b.Port -and (Get-NetTCPConnection -LocalPort $b.Port -State Listen -ErrorAction SilentlyContinue)
    if ($busy) {
        Write-Warning "$($b.Name) is set up, but port $($b.Port) is already in use, probably by the copy in another PowerShell window."
        Write-Warning "Close that window (Ctrl + C), then run: Start-ScheduledTask -TaskName '$($b.Name)'"
    } else {
        Start-ScheduledTask -TaskName $b.Name
        Write-Host "Started: $($b.Name)   (log: $log)"
    }
}

Write-Host ""
Write-Host "Done. These bots now start by themselves every time you log in."
Write-Host "Check on them: powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Status"
