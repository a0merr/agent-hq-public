# Changes only the viewer password (the one the HQ page asks for).
# HQ_TOKEN is not touched, so your bots and Claude Code keep reporting.
# Every browser that was logged in gets logged out; sign in again with the new password.
#
# Run from anywhere:
#   powershell -ExecutionPolicy Bypass -File .\scripts\set-view-password.ps1
#
# Press Enter at the prompt for a random password that's easy to type on a phone,
# or type your own (at least 12 characters, and not one you use anywhere else).

$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)   # the agent-hq folder, where wrangler.jsonc is

function New-PhonePassword {
    # 16 lowercase letters and digits in groups of 4, without look-alikes (0/o, 1/l/i): about 79 bits
    $chars = "abcdefghjkmnpqrstuvwxyz23456789".ToCharArray()
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $byte = New-Object byte[] 1
    $groups = foreach ($g in 1..4) {
        $s = ""
        while ($s.Length -lt 4) {
            $rng.GetBytes($byte)
            if ($byte[0] -lt 248) { $s += $chars[$byte[0] % $chars.Length] }   # 248 = 8 x 31, keeps every character equally likely
        }
        $s
    }
    $groups -join "-"
}

function Read-Hidden($prompt) {
    $secure = Read-Host -Prompt $prompt -AsSecureString
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

$view = Read-Hidden "New viewer password (press Enter to make a random one)"
$generated = [string]::IsNullOrEmpty($view)
if ($generated) {
    $view = New-PhonePassword
} else {
    if ($view.Length -lt 12) { throw "Use at least 12 characters. Nothing was changed." }
    if ((Read-Hidden "Type it again") -ne $view) { throw "The two entries didn't match. Nothing was changed." }
}

$file = Join-Path $env:TEMP ("hq-view-" + [guid]::NewGuid() + ".json")
try {
    [IO.File]::WriteAllText($file, (@{ VIEW_PASSWORD = $view } | ConvertTo-Json))   # UTF-8, no BOM
    npx wrangler secret bulk $file
    if ($LASTEXITCODE -ne 0) { throw "Uploading the password failed. Your old password still works." }
}
finally {
    Remove-Item $file -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "Done. Your bots keep working; every browser has to log in again."
if ($generated) {
    $view | Set-Clipboard
    Write-Host ""
    Write-Host "  New viewer password:  $view"
    Write-Host ""
    Write-Host "It's also on your clipboard. Save it in your password manager, and don't paste it into a chat."
} else {
    Write-Host "Log in with the password you just typed."
}
Write-Host "Site: https://agent-hq.YOUR-SUBDOMAIN.workers.dev"
