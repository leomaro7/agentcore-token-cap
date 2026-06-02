# test-security-controls.ps1 — Validate the security best practices (Windows / PowerShell).
#
# PowerShell port of scripts/test-security-controls.sh.
# Reads seed UUIDs from scripts/seed-output.json (written by seed-data.ts).
#
# Usage:
#   $env:API_URL             = "<from CDK output>"
#   $env:USER_POOL_ID        = "<from CDK output>"
#   $env:USER_POOL_CLIENT_ID = "<from CDK output>"
#   $env:AWS_REGION          = "<from CDK output>"
#   $env:VPC_ID              = "<from CDK output>"
#   pwsh ./scripts/test-security-controls.ps1
#
# Works on Windows PowerShell 5.1 and PowerShell 7+. The AWS CLI must be on PATH.

$ErrorActionPreference = 'Stop'

$ScriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$SeedOutput = Join-Path $ScriptDir 'seed-output.json'

Write-Host "============================================="
Write-Host " AgentCore Security Controls - Validation"
Write-Host "============================================="
Write-Host ""

# Required environment variables (mirror the `: \${VAR:?}` guards in the bash script)
foreach ($var in 'API_URL', 'USER_POOL_ID', 'USER_POOL_CLIENT_ID', 'AWS_REGION') {
  if (-not (Get-Item "env:$var" -ErrorAction SilentlyContinue).Value) {
    Write-Error "ERROR: $var is not set."
    exit 1
  }
}

$ApiUrl           = $env:API_URL
$UserPoolClientId = $env:USER_POOL_CLIENT_ID
$AwsRegion        = $env:AWS_REGION

if (-not (Test-Path $SeedOutput)) {
  Write-Host "ERROR: $SeedOutput not found."
  Write-Host "Run 'npx ts-node scripts/seed-data.ts' first."
  exit 1
}

$seed = Get-Content $SeedOutput -Raw | ConvertFrom-Json
$SessionUser1  = $seed.user1SessionId
$SessionUser2  = $seed.user2SessionId
$PasswordUser1 = $seed.user1Password
$PasswordUser2 = $seed.user2Password

Write-Host "  Using session UUIDs from $SeedOutput"
Write-Host "    user1 session UUID: $SessionUser1"
Write-Host "    user2 session UUID: $SessionUser2"
Write-Host ""

$script:Pass = 0
$script:Fail = 0
$script:Results = [System.Collections.Generic.List[string]]::new()

function Get-Jwt {
  param([string]$Username, [string]$Password)
  aws cognito-idp initiate-auth `
    --region $AwsRegion `
    --client-id $UserPoolClientId `
    --auth-flow USER_PASSWORD_AUTH `
    --auth-parameters "USERNAME=$Username,PASSWORD=$Password" `
    --query 'AuthenticationResult.IdToken' `
    --output text
}

# Returns the numeric HTTP status code. A 2xx comes back via the try path; 4xx/5xx
# make Invoke-WebRequest throw, and we read the code off the response in the catch.
# This try/catch shape works on both Windows PowerShell 5.1 and PowerShell 7+ without
# the 7-only -SkipHttpErrorCheck switch.
function Get-HttpStatus {
  param(
    [string]$Method,
    [string]$Uri,
    [hashtable]$Headers,
    [string]$Body
  )
  try {
    $resp = Invoke-WebRequest -Method $Method -Uri $Uri -Headers $Headers `
      -Body $Body -ContentType 'application/json' -TimeoutSec 30 `
      -UseBasicParsing -ErrorAction Stop
    return [int]$resp.StatusCode
  } catch {
    if ($_.Exception.Response) {
      return [int]$_.Exception.Response.StatusCode
    }
    return 0
  }
}

function Record-Result {
  param([string]$TestName, [string]$Expected, [string]$Actual)
  if ($Expected -eq $Actual) {
    $script:Results.Add("PASS | $TestName")
    $script:Pass++
  } else {
    $script:Results.Add("FAIL | $TestName (expected $Expected, got $Actual)")
    $script:Fail++
  }
}

# =========================================================================
# TEST 1: INBOUND SECURITY — API Gateway + Lambda Authorizer
# Valid JWT + any UUID v4 should pass through the authorizer
# =========================================================================
Write-Host "TEST 1: Inbound Security (API Gateway + Lambda Authorizer)"
Write-Host "  Authenticating user1@test.com..."
$JwtUser1 = Get-Jwt 'user1@test.com' $PasswordUser1

Write-Host "  Calling POST /invoke with valid JWT + UUID..."
$status = Get-HttpStatus -Method 'POST' -Uri "${ApiUrl}invoke" `
  -Headers @{ Authorization = "Bearer $JwtUser1"; 'X-Session-Id' = $SessionUser1 } `
  -Body '{"prompt": "Hello"}'

Write-Host "  Response: $status"
# 200 = full success. 504/404/500 still mean the authorizer ALLOWED the request
# and the error came from the backend.
if ($status -in 200, 504, 404, 500) {
  $script:Results.Add("PASS | Inbound Security (authorizer allowed valid request, status: $status)")
  $script:Pass++
} else {
  $script:Results.Add("FAIL | Inbound Security (expected 200/504/404/500, got $status)")
  $script:Fail++
}
Write-Host ""

# =========================================================================
# TEST 2: OUTBOUND SECURITY — VPC with no internet egress
# =========================================================================
Write-Host "TEST 2: Outbound Security (VPC network isolation)"
$VpcId = $env:VPC_ID

if ($VpcId) {
  $igwCount = aws ec2 describe-internet-gateways `
    --region $AwsRegion `
    --filters "Name=attachment.vpc-id,Values=$VpcId" `
    --query 'InternetGateways | length(@)' `
    --output text 2>$null
  if ($LASTEXITCODE -ne 0) { $igwCount = 'error' }

  $natCount = aws ec2 describe-nat-gateways `
    --region $AwsRegion `
    --filter "Name=vpc-id,Values=$VpcId" "Name=state,Values=available" `
    --query 'NatGateways | length(@)' `
    --output text 2>$null
  if ($LASTEXITCODE -ne 0) { $natCount = 'error' }

  Write-Host "  Internet Gateways: $igwCount, NAT Gateways: $natCount"

  if ($igwCount -eq '0' -and $natCount -eq '0') {
    $script:Results.Add("PASS | Outbound Security (no IGW, no NAT)")
    $script:Pass++
  } else {
    $script:Results.Add("FAIL | Outbound Security (IGW: $igwCount, NAT: $natCount)")
    $script:Fail++
  }
} else {
  Write-Host "  VPC_ID not set — skipping"
  $script:Results.Add("SKIP | Outbound Security (VPC_ID not set)")
}
Write-Host ""

# =========================================================================
# TEST 3: RUNTIME DIRECT ACCESS PREVENTION
# Request without Authorization header should be rejected at API Gateway
# =========================================================================
Write-Host "TEST 3: Runtime Direct Access Prevention"
$status = Get-HttpStatus -Method 'POST' -Uri "${ApiUrl}invoke" `
  -Headers @{ 'X-Session-Id' = $SessionUser1 } `
  -Body '{"prompt": "bypass attempt"}'

Write-Host "  Response: $status"
Record-Result "Runtime Direct Access (no auth -> blocked at API Gateway)" '401' "$status"
Write-Host ""

# =========================================================================
# TEST 4: INVALID SESSION FORMAT REJECTION
# Authorizer rejects non-UUID session IDs before any downstream work
# =========================================================================
Write-Host "TEST 4: Invalid Session Format Rejection"
$status = Get-HttpStatus -Method 'POST' -Uri "${ApiUrl}invoke" `
  -Headers @{ Authorization = "Bearer $JwtUser1"; 'X-Session-Id' = 'not-a-uuid' } `
  -Body '{"prompt": "malformed session id"}'

Write-Host "  Response: $status"
Record-Result "Invalid session format -> 403 Deny" '403' "$status"
Write-Host ""

# =========================================================================
# TEST 5: SESSION ISOLATION — composite hashing makes UUID reuse harmless
# User2 reusing User1's client UUID lands on a different AgentCore session
# because compositeSessionId = sha256(uuid:jwtSub) differs per user.
# The authorizer ALLOWS both (no 403): isolation is cryptographic, not a deny.
# =========================================================================
Write-Host "TEST 5: Session Isolation (composite hashing)"
Write-Host "  Authenticating user2@test.com..."
$JwtUser2 = Get-Jwt 'user2@test.com' $PasswordUser2

Write-Host "  user2 reusing user1's UUID — should be ALLOWED (different composite hash)..."
$status = Get-HttpStatus -Method 'POST' -Uri "${ApiUrl}invoke" `
  -Headers @{ Authorization = "Bearer $JwtUser2"; 'X-Session-Id' = $SessionUser1 } `
  -Body '{"prompt": "isolated session"}'

Write-Host "  Response: $status"
if ($status -in 200, 504, 404, 500) {
  $script:Results.Add("PASS | Session Isolation (user2 allowed - lands on distinct composite session, status: $status)")
  $script:Pass++
} else {
  $script:Results.Add("FAIL | Session Isolation (expected 200/504/404/500, got $status)")
  $script:Fail++
}
Write-Host ""

# =========================================================================
# SUMMARY
# =========================================================================
Write-Host "============================================="
Write-Host " Results Summary"
Write-Host "============================================="
"{0,-6} | {1}" -f 'Status', 'Test' | Write-Host
Write-Host "-------+----------------------------------------------"
foreach ($result in $script:Results) {
  Write-Host $result
}
Write-Host "-------+----------------------------------------------"
Write-Host ("Total: {0} | Passed: {1} | Failed: {2}" -f ($script:Pass + $script:Fail), $script:Pass, $script:Fail)
Write-Host "============================================="

if ($script:Fail -gt 0) {
  Write-Host ""
  Write-Host "Some tests FAILED."
  exit 1
}

Write-Host ""
Write-Host "All tests PASSED."
