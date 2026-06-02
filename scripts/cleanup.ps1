# cleanup.ps1 — Tear down the AgentCore Runtime Security Sample stack (Windows / PowerShell).
#
# PowerShell port of scripts/cleanup.sh.
#
# Usage:
#   pwsh ./scripts/cleanup.ps1
#   # or, from Windows PowerShell:
#   powershell -ExecutionPolicy Bypass -File scripts/cleanup.ps1

$ErrorActionPreference = 'Stop'

Write-Host "============================================="
Write-Host " AgentCore Runtime Security Sample - Cleanup"
Write-Host "============================================="
Write-Host ""

Write-Host "Destroying AgentCoreSecurityStack..."
npx cdk destroy --force
if ($LASTEXITCODE -ne 0) { throw "cdk destroy failed." }

Write-Host ""
Write-Host "Stack destroyed. All resources have been removed."
