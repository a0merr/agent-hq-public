# Makes a new random HQ_TOKEN and VIEW_PASSWORD, uploads both to Cloudflare,
# saves HQ_TOKEN for Claude Code and your bots, and puts the viewer password on your clipboard.
# Nothing is printed to the screen.
#
# Run from anywhere:
#   powershell -ExecutionPolicy Bypass -File .\scripts\new-secrets.ps1

$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)   # the agent-hq folder, where wrangler.jsonc is

function New-Secret {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

$token = New-Secret
$view  = New-Secret
$file  = Join-Path $env:TEMP ("hq-secrets-" + [guid]::NewGuid() + ".json")

try {
    @{ HQ_TOKEN = $token; VIEW_PASSWORD = $view } | ConvertTo-Json | Set-Content -Path $file -Encoding ASCII
    npx wrangler secret bulk $file
    if ($LASTEXITCODE -ne 0) { throw "Uploading the secrets failed. Nothing was changed on this PC." }
}
finally {
    Remove-Item $file -ErrorAction SilentlyContinue
}

setx HQ_TOKEN $token | Out-Null
$view | Set-Clipboard

Write-Host ""
Write-Host "Done."
Write-Host " - HQ_TOKEN is saved on this PC. Open a new terminal before starting Claude Code or a bot."
Write-Host "   To see it later, run:  echo `$env:HQ_TOKEN"
Write-Host " - Your new viewer password is on the clipboard. Paste it into your password manager now,"
Write-Host "   then log in at https://agent-hq.YOUR-SUBDOMAIN.workers.dev"
