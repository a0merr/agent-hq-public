# Makes the key pair the HQ uses to send phone alerts (VAPID_PUBLIC and VAPID_PRIVATE)
# and uploads it to Cloudflare. Nothing secret is printed or saved on this PC.
# Run it once. Running it again makes new keys, so each phone has to turn alerts on again.
#
#   powershell -ExecutionPolicy Bypass -File .\scripts\new-push-keys.ps1

$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)   # the agent-hq folder, where wrangler.jsonc is

$file = Join-Path $env:TEMP ("hq-push-" + [guid]::NewGuid() + ".json")
try {
    node scripts\new-push-keys.mjs $file
    if ($LASTEXITCODE -ne 0) { throw "Making the keys failed." }
    npx wrangler secret bulk $file
    if ($LASTEXITCODE -ne 0) { throw "Uploading the keys failed. Nothing was changed." }
}
finally {
    Remove-Item $file -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. Phone alerts are ready on the server."
Write-Host "On your phone: open the HQ, go to Check-up, and press Turn on phone alerts."
