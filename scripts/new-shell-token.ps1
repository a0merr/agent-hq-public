# Makes a new random SHELL_TOKEN: the key scripts\hq_shell.py uses to connect your PC to the HQ
# so the HQ's PowerShell panel can reach it. Uploads it to Cloudflare and saves it on this PC.
# Nothing is printed. Run it again any time to replace the key (then restart hq_shell.py).
#
#   powershell -ExecutionPolicy Bypass -File .\scripts\new-shell-token.ps1

$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)   # the agent-hq folder, where wrangler.jsonc is

$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
$file  = Join-Path $env:TEMP ("hq-shell-" + [guid]::NewGuid() + ".json")

try {
    @{ SHELL_TOKEN = $token } | ConvertTo-Json | Set-Content -Path $file -Encoding ASCII
    npx wrangler secret bulk $file
    if ($LASTEXITCODE -ne 0) { throw "Uploading SHELL_TOKEN failed. Nothing was changed on this PC." }
}
finally {
    Remove-Item $file -ErrorAction SilentlyContinue
}

setx SHELL_TOKEN $token | Out-Null

Write-Host ""
Write-Host "Done. SHELL_TOKEN is saved in Cloudflare and on this PC."
Write-Host "Open a NEW terminal, then start the helper:  python scripts\hq_shell.py"
