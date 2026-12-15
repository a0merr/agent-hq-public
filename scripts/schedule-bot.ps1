# Agent HQ: run a Claude Code bot on a schedule with Task Scheduler.
#
#   Set up:   powershell -ExecutionPolicy Bypass -File .\scripts\schedule-bot.ps1 -Bot job-hunter
#             (weekdays at 8:12 AM; change with -At 07:40 -Days Monday,Wednesday,Friday)
#   Run now:  add -RunNow
#   Remove:   powershell -ExecutionPolicy Bypass -File .\scripts\schedule-bot.ps1 -Bot job-hunter -Remove
#   Status:   powershell -ExecutionPolicy Bypass -File .\scripts\autostart.ps1 -Status
#
# The task runs scripts\bot.py with pythonw (no window), only while you're logged in, at most one
# hour per run. It wakes the PC from sleep for its run, and if the PC was off (or the run was missed
# another way), it runs 3 minutes after you next log on. bot.py skips a run that already happened,
# so it never runs twice for the same time. The HQ shows the next run on the bot's card, and
# Check-up flags a missed one. Output goes to agent-hq\logs\bot-<name>.log; bot.py saves each report.

param(
    [Parameter(Mandatory = $true)][string]$Bot,
    [string]$At = "08:12",
    [string[]]$Days = @("Monday", "Tuesday", "Wednesday", "Thursday", "Friday"),
    [switch]$Remove,
    [switch]$RunNow
)
$ErrorActionPreference = "Stop"
if ($At -notmatch '^\d{1,2}:\d{2}$') { throw "Use -At like 08:12 (24-hour clock)." }

$hq = Split-Path $PSScriptRoot -Parent
$file = Join-Path $hq "bots\$Bot.json"
if (-not (Test-Path $file)) { throw "No bot file $file" }
$name = (Get-Content $file -Raw | ConvertFrom-Json).name
$task = "AgentHQ - $name"

if ($Remove) {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Removed: $task"
    return
}

$py = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $py) { throw "Python isn't on your PATH." }
$pyw = Join-Path (Split-Path $py) "pythonw.exe"
if (-not (Test-Path $pyw)) { throw "Couldn't find pythonw.exe next to $py." }
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Write-Warning "The 'claude' command isn't on your PATH in this window. The bot needs Claude Code installed and signed in."
}
if (-not $env:HQ_URL -or -not $env:HQ_TOKEN) {
    Write-Warning "HQ_URL or HQ_TOKEN isn't set in this window, so the bot won't report to Agent HQ."
}

$logs = Join-Path $hq "logs"
New-Item -ItemType Directory -Force $logs | Out-Null
$log = Join-Path $logs ("bot-{0}.log" -f $Bot)
$runner = Join-Path $PSScriptRoot "run_hidden.py"
$script = Join-Path $PSScriptRoot "bot.py"

$user = "$env:USERDOMAIN\$env:USERNAME"
$weekly = New-ScheduledTaskTrigger -Weekly -DaysOfWeek $Days -At $At
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$logon.Delay = "PT3M"   # catch-up check after log-on, once the PC has settled
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -WakeToRun -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$plain = '"{0}" "{1}" "{2}" {3}' -f $runner, $log, $script, $Bot
$arguments = '{0} --at {1} --days {2}' -f $plain, $At, ($Days -join ",")
$action = New-ScheduledTaskAction -Execute $pyw -Argument $arguments -WorkingDirectory $PSScriptRoot

try {
    Register-ScheduledTask -TaskName $task -Action $action -Trigger @($weekly, $logon) -Settings $settings -Principal $principal `
        -Description "Agent HQ bot from bots\$Bot.json (schedule-bot.ps1)" -Force | Out-Null
} catch {
    Write-Warning "Windows refused to create '$task': $($_.Exception.Message)"
    Write-Warning "Open PowerShell with right-click > Run as administrator and run this again."
    return
}
Write-Host ("Scheduled: {0}, {1} at {2}, plus a catch-up check 3 minutes after log-on. Log: {3}" -f $task, ($Days -join ", "), $At, $log)
if ($RunNow) {
    # straight to bot.py, without the schedule check, so it runs even if today's run already happened
    Start-Process -FilePath $pyw -ArgumentList $plain -WorkingDirectory $PSScriptRoot
    Write-Host "Started it now; watch its desk in Agent HQ."
}
