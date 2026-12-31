# Agent HQ: ship your changes in one go.
#
#   npm run ship                         test, deploy, restart the bots whose code changed
#   npm run ship -- "What changed"       ...and then commit and push with that message
#   npm run ship -- -All                 deploy and restart every bot, changed or not
#   npm run ship -- -NoDeploy            skip the deploy (only Python bots changed, say)
#
# "Changed" means changed since your last ship (logs\last-ship.txt), committed or not.
# It stops at the first failure: nothing is deployed if a test fails.
#
# Your other projects, from this folder too:
#   npm run ship -- -Project goodpicks "What changed"    (or scanner, or plot)
# runs that project's tests, restarts its bot if its code changed (-All: anyway), then lists the
# changed files and asks which to commit before it commits and pushes. Runtime files (GoodPicks's
# data\ folder) are never committed.

param([string]$Message = "", [switch]$All, [switch]$NoDeploy, [string]$Project = "")

$hq = Split-Path $PSScriptRoot -Parent
Set-Location $hq

function Step($text) { Write-Host ""; Write-Host "== $text" -ForegroundColor Cyan }
function Fail($text) { Report error "Stopped: $text"; Write-Host ""; Write-Host "Stopped: $text" -ForegroundColor Red; exit 1 }

# Each ship leaves a desk in Agent HQ's Dev sessions room ("goodpicks ships"): what shipped last, or
# where it stopped. Uses the same HQ_URL and HQ_TOKEN as the bots; never stops a ship.
$shipDesk = $null
function Report($status, $text, $detail = "") {
    if (-not $shipDesk -or -not $env:HQ_URL -or -not $env:HQ_TOKEN) { return }
    $a = @((Join-Path $hq "scripts\checkin.py"), "--name", $shipDesk, "--group", "Dev sessions", "--system", "Git",
           "--status", $status, "--message", $text)
    if ($detail) { $a += @("--detail", $detail) }  # PowerShell drops empty arguments, so only when there is one
    try { & python @a 2>&1 | Out-Null } catch { }
}
$projects = [ordered]@{
    goodpicks = @{ Dir = "$HOME\goodpicks"; Test = @("python", "-m", "pytest")
                   Bots = @("AgentHQ - GoodPicks scheduler"); Skip = @("data/") }
    scanner   = @{ Dir = "$HOME\my-scanner"; Test = @("python", "-m", "unittest", "discover", "tests")
                   Bots = @("AgentHQ - Price scanner"); Skip = @() }
    plot      = @{ Dir = "$HOME\Documents\my-channel"; Test = @("python", "-m", "pytest", "-q")
                   Bots = @(); Skip = @() }
}

function Restart-Bot($name) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if (-not $task) { Write-Host "  $name isn't set up on this PC, skipped."; return }
    if ($task.State -eq "Disabled") { Write-Host "  $name is turned off in Task Scheduler, skipped."; return }
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 20; $i++) {
        if ((Get-ScheduledTask -TaskName $name).State -ne "Running") { break }
        Start-Sleep -Milliseconds 500
    }
    Start-ScheduledTask -TaskName $name
    Write-Host "  Restarted $name"
}

# Which bot restarts when a file changes. Shared files restart every bot that uses them.
$botsFor = @{
    "scripts/job_deadlines.py" = @("AgentHQ - Job deadlines", "AgentHQ - Boards")  # boards.py reads the tracker with it
    "scripts/inbox_bot.py"     = @("AgentHQ - Inbox")
    "scripts/money.py"         = @("AgentHQ - Money", "AgentHQ - PowerShell helper")  # the helper logs bets with money.py's code
    "scripts/boards.py"        = @("AgentHQ - Boards")
    "scripts/log_watch.py"     = @("AgentHQ - Log watch")
    "scripts/hq_shell.py"      = @("AgentHQ - PowerShell helper", "AgentHQ - Log watch")  # log_watch.py takes its desk's name and the secret masking from it
    "scripts/codex_hook.py"    = @("AgentHQ - PowerShell helper")
    "scripts/agent_hq.py"      = @("AgentHQ - Job deadlines", "AgentHQ - Inbox", "AgentHQ - Money", "AgentHQ - Boards", "AgentHQ - Log watch")
    "scripts/run_hidden.py"    = @("AgentHQ - Job deadlines", "AgentHQ - Inbox", "AgentHQ - Money", "AgentHQ - Boards", "AgentHQ - Log watch", "AgentHQ - PowerShell helper")
}
$everyBot = @($botsFor.Values | ForEach-Object { $_ } | Sort-Object -Unique)

if (-not (Get-Command python -ErrorAction SilentlyContinue)) { Fail "Python was not found, so its tests cannot run. Nothing was deployed or committed." }

# ---- another project: test, restart its bot, pick what to commit ----
if ($Project) {
    $p = $projects[$Project.ToLower()]
    if (-not $p) { Fail ("there's no project called '$Project'. Use one of: " + ($projects.Keys -join ", ") + ".") }
    $shipDesk = "$($Project.ToLower()) ships"
    if (-not (Test-Path $p.Dir)) { Fail "$($p.Dir) isn't there." }
    $root = (& git -C $p.Dir rev-parse --show-toplevel).Trim()
    $prefix = (& git -C $p.Dir rev-parse --show-prefix).Trim()
    $spec = if ($prefix) { $prefix } else { "." }
    $files = @()
    foreach ($line in @(& git -C $root -c core.quotepath=false -c core.safecrlf=false status --porcelain=v1 -uall -- $spec)) {
        if ($line.Length -lt 4) { continue }
        $path = $line.Substring(3)
        if ($path -match ' -> ') { $path = ($path -split ' -> ')[-1] }
        $path = $path.Trim('"')
        $rel = if ($prefix -and $path.StartsWith($prefix)) { $path.Substring($prefix.Length) } else { $path }
        if ($p.Skip | Where-Object { $rel.StartsWith($_) }) { continue }
        $files += $path
    }
    $code = @($files | Where-Object { $_ -match '\.py$' })
    if ($files) { Write-Host ("Changed in ${Project}: " + (($files | ForEach-Object { if ($prefix) { $_.Substring($prefix.Length) } else { $_ } }) -join ", ")) }
    else { Write-Host "Nothing changed in $Project since its last commit." }

    Step "Testing $Project"
    Push-Location $p.Dir
    & $p.Test[0] $p.Test[1..($p.Test.Count - 1)]
    $ok = $LASTEXITCODE -eq 0
    Pop-Location
    if (-not $ok) { Fail "$Project's tests failed, so nothing was restarted or committed." }
    $did = @("Tests passed.")

    if ($p.Bots -and ($All -or $code)) {
        Step "Restarting $Project's bot"
        foreach ($name in $p.Bots) { Restart-Bot $name }
        $did += "Restarted " + ($p.Bots -join ", ") + "."
    } elseif ($p.Bots) {
        Write-Host ""
        Write-Host "No Python files changed, so its bot wasn't restarted (add -All to restart it anyway)."
    }

    if ($Message -and $files) {
        Step "Committing"
        for ($i = 0; $i -lt $files.Count; $i++) { Write-Host ("  {0}. {1}" -f ($i + 1), $files[$i]) }
        $answer = Read-Host "Commit all of these? Press Enter for yes, n for none, or type the numbers to leave out (like: 2 3)"
        if ($null -eq $answer) { $answer = "" }
        $pick = $files
        if ($answer -match '^\s*n') { $pick = @() }
        elseif ($answer.Trim()) {
            $out = @($answer -split '[ ,]+' | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ - 1 })
            $pick = @(for ($i = 0; $i -lt $files.Count; $i++) { if ($out -notcontains $i) { $files[$i] } })
        }
        if (-not $pick) { Write-Host "Nothing committed." }
        else {
            & git -C $root -c core.safecrlf=false add -A -- $pick
            & git -C $root -c core.safecrlf=false commit -m $Message -- $pick
            if ($LASTEXITCODE -ne 0) { Fail "the commit didn't go through." }
            & git -C $root push
            if ($LASTEXITCODE -ne 0) { Fail "the push didn't go through. Your commit is saved; run git push again in $($p.Dir)." }
            $sha = (& git -C $root rev-parse --short HEAD).Trim()
            $did += "Committed and pushed: " + ($pick -join ", ") + "."
        }
    } elseif ($files) {
        Write-Host ""
        Write-Host ('Not committed. Add a message to commit: npm run ship -- -Project ' + $Project + ' "What changed"')
    }
    if ($sha) { Report answered "Shipped ${sha}: $Message" ($did -join " ") }
    else { Report answered "Tests passed; nothing committed" ($did -join " ") }
    Write-Host ""
    Write-Host "Shipped $Project." -ForegroundColor Green
    exit 0
}

# ---- what changed since the last ship ----
$shipDesk = "agent-hq ships"
$mark = Join-Path $hq "logs\last-ship.txt"
$since = ""
if (-not $All -and (Test-Path $mark)) {
    $since = (Get-Content $mark -Raw).Trim()
    & git cat-file -e "$since^{commit}" 2>$null
    if ($LASTEXITCODE -ne 0) { $since = "" }
}
if ($since) {
    $changed = @(& git -c core.safecrlf=false diff --name-only $since) + @(& git ls-files --others --exclude-standard)
    $changed = @($changed | Where-Object { $_ } | Sort-Object -Unique)
} else {
    $changed = @()
    $All = $true
}

$restart = @()
if ($All) { $restart = $everyBot }
else { foreach ($f in $changed) { if ($botsFor.ContainsKey($f)) { $restart += $botsFor[$f] } } }
$restart = @($restart | Sort-Object -Unique)
# the PowerShell helper carries the HQ's PowerShell panel, so it restarts last, after the commit
$helper = "AgentHQ - PowerShell helper"
$helperToo = $restart -contains $helper
$restart = @($restart | Where-Object { $_ -ne $helper })

$web = $changed | Where-Object { $_ -match '^(src|public)/' -or $_ -match '^(wrangler\.jsonc?|wrangler\.toml|package\.json)$' }
$deploy = (-not $NoDeploy) -and ($All -or $web)

if ($All) { Write-Host "Shipping everything (first ship, or -All)." }
elseif (-not $changed) { Write-Host "Nothing changed since your last ship." }
else { Write-Host ("Changed since your last ship: " + ($changed -join ", ")) }

# ---- 1. tests ----
Step "Testing"
& npm test
if ($LASTEXITCODE -ne 0) { Fail "a Worker test failed, so nothing was deployed." }
# the Python tests print their pretend sign-ins and such; show only their last line unless one fails
foreach ($t in Get-ChildItem (Join-Path $hq "test") -Filter *.py | Sort-Object Name) {
    $out = @(& python $t.FullName 2>&1 | ForEach-Object { "$_" })
    if ($LASTEXITCODE -ne 0) {
        $out | ForEach-Object { Write-Host $_ }
        Fail "test\$($t.Name) failed, so nothing was deployed."
    }
    if ($out.Count) { Write-Host $out[-1] }
}

# ---- 2. deploy ----
if ($deploy) {
    Step "Deploying"
    & npm run deploy
    if ($LASTEXITCODE -ne 0) { Fail "the deploy didn't go through. Nothing was restarted or committed." }
} else {
    Write-Host ""
    Write-Host "No web changes, so no deploy."
}

# ---- 3. restart bots ----
if ($restart) {
    Step "Restarting bots"
    if ($deploy) {
        Write-Host "Waiting 20 seconds for the new version to be live everywhere..."
        Start-Sleep -Seconds 20
    }
    foreach ($name in $restart) { Restart-Bot $name }
} elseif (-not $helperToo) {
    Write-Host ""
    Write-Host "No bot code changed, so no restarts."
}

# ---- 4. commit and push ----
if ($Message) {
    Step "Committing"
    & git -c core.safecrlf=false add -A
    & git -c core.safecrlf=false commit -m $Message
    if ($LASTEXITCODE -ne 0) { Write-Host "Nothing new to commit." }
    else {
        & git push
        if ($LASTEXITCODE -ne 0) { Fail "the push didn't go through. Your commit is saved; run git push again." }
        $sha = (& git rev-parse --short HEAD).Trim()
    }
}

New-Item -ItemType Directory -Force (Split-Path $mark) | Out-Null
Set-Content -Path $mark -Value (& git rev-parse HEAD) -Encoding ASCII

if ($helperToo) {
    if ($env:AGENT_HQ_SHELL) {
        Write-Host ""
        Write-Host "The PowerShell helper changed. You're in the HQ's PowerShell panel, which it runs, so restart it"
        Write-Host "from a normal PowerShell window: Stop-ScheduledTask '$helper'; Start-ScheduledTask '$helper'"
    } else {
        Step "Restarting the PowerShell helper"
        Restart-Bot $helper
    }
}

$did = @("Tests passed.")
if ($deploy) { $did += "Deployed the Worker." }
if ($restart) { $did += "Restarted " + ($restart -join ", ") + "." }
if ($sha) { Report answered "Shipped ${sha}: $Message" ($did -join " ") }
else { Report answered "Tests passed; nothing committed" ($did -join " ") }

Write-Host ""
Write-Host "Shipped." -ForegroundColor Green
if (-not $Message) { Write-Host 'Not committed. Next time add a message to commit and push: npm run ship -- "What changed"' }
