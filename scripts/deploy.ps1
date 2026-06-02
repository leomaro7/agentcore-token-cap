# deploy.ps1 — Deploy the AgentCore Runtime Security Sample stack (Windows / PowerShell).
#
# PowerShell port of scripts/deploy.sh.
#
# Usage:
#   pwsh ./scripts/deploy.ps1
#   # or, from Windows PowerShell:
#   powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1
#
# Prerequisites:
#   - AWS credentials configured (aws configure / env vars / SSO)
#   - Node.js 20+ installed
#   - AWS CDK CLI installed (npm install -g aws-cdk)
#   - uv installed (https://docs.astral.sh/uv/) for the agent build

$ErrorActionPreference = 'Stop'

Write-Host "============================================="
Write-Host " AgentCore Runtime Security Sample - Deploy"
Write-Host "============================================="
Write-Host ""

# Step 1: Install dependencies
Write-Host "1. Installing dependencies..."
npm install
if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
Write-Host ""

# Step 2: Build agent artifact with Linux ARM64 dependencies (AgentCore's platform)
# Follows: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-direct-deploy.html
Write-Host "2. Building agent artifact (linux/aarch64 via uv)..."
if (Test-Path .build/agent) { Remove-Item -Recurse -Force .build/agent }
New-Item -ItemType Directory -Force -Path .build/agent | Out-Null

# Install dependencies for Linux ARM64 + Python 3.12 (matching PYTHON_3_12 runtime)
uv pip install `
  --python-platform aarch64-manylinux2014 `
  --python-version 3.12 `
  --target .build/agent `
  --only-binary=:all: `
  -r agent/requirements.txt
if ($LASTEXITCODE -ne 0) { throw "uv pip install failed." }

# Copy agent source into the package root
Copy-Item agent/handler.py .build/agent/

# Remove Python cache files — AgentCore rejects artifacts containing them
Get-ChildItem -Path .build/agent -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem -Path .build/agent -Recurse -File -Filter '*.pyc' -ErrorAction SilentlyContinue |
  Remove-Item -Force -ErrorAction SilentlyContinue

# POSIX permissions (755 dirs / 644 files / 755 *.so) required by AgentCore Runtime
# are set by deploy.sh via chmod. NTFS does not carry POSIX mode bits, so this is a
# no-op on native Windows; CDK uploads the asset with default permissions. If you hit
# an AgentCore "invalid permissions" error, build on WSL/Linux/macOS or run deploy.sh.
if (Get-Command chmod -ErrorAction SilentlyContinue) {
  & chmod -R u+rwX .build/agent 2>$null
}

Write-Host "   Done."
Write-Host ""

# Step 3: Bootstrap CDK (idempotent — safe to run if already bootstrapped)
Write-Host "3. Bootstrapping CDK (if needed)..."
npx cdk bootstrap 2>$null
if ($LASTEXITCODE -ne 0) { Write-Host "   CDK already bootstrapped or bootstrap skipped." }
Write-Host ""

# Step 4: Deploy the stack
Write-Host "4. Deploying AgentCoreSecurityStack..."
$env:CDK_DEFAULT_ACCOUNT = (aws sts get-caller-identity --query Account --output text)
if (-not $env:AWS_REGION -and -not $env:AWS_DEFAULT_REGION) {
  $env:CDK_DEFAULT_REGION = 'us-east-1'
} elseif ($env:AWS_REGION) {
  $env:CDK_DEFAULT_REGION = $env:AWS_REGION
} else {
  $env:CDK_DEFAULT_REGION = $env:AWS_DEFAULT_REGION
}
npx cdk deploy --require-approval never --outputs-file cdk-outputs.json
if ($LASTEXITCODE -ne 0) { throw "cdk deploy failed." }
Write-Host ""

# Step 5: Print stack outputs
Write-Host "============================================="
Write-Host " Stack Outputs"
Write-Host "============================================="

if (Test-Path cdk-outputs.json) {
  $outputs = Get-Content cdk-outputs.json -Raw | ConvertFrom-Json
  $stackName = ($outputs.PSObject.Properties | Select-Object -First 1).Name
  $stack = $outputs.$stackName

  function Get-OutputValue($obj, $key) {
    $prop = $obj.PSObject.Properties[$key]
    if ($prop -and $prop.Value) { return $prop.Value } else { return 'N/A' }
  }

  $apiUrl            = Get-OutputValue $stack 'ApiUrl'
  $userPoolId        = Get-OutputValue $stack 'UserPoolId'
  $userPoolClientId  = Get-OutputValue $stack 'UserPoolClientId'
  $throttleTableName = Get-OutputValue $stack 'ThrottleTableName'
  $region            = Get-OutputValue $stack 'Region'
  $vpcId             = Get-OutputValue $stack 'VpcId'

  Write-Host "  API_URL:              $apiUrl"
  Write-Host "  USER_POOL_ID:         $userPoolId"
  Write-Host "  USER_POOL_CLIENT_ID:  $userPoolClientId"
  Write-Host "  THROTTLE_TABLE_NAME:  $throttleTableName"
  Write-Host "  REGION:               $region"
  Write-Host "  VPC_ID:               $vpcId"
  Write-Host ""
  Write-Host "Set these for use with seed-data and test scripts (PowerShell):"
  Write-Host ""
  Write-Host "  `$env:API_URL = `"$apiUrl`""
  Write-Host "  `$env:USER_POOL_ID = `"$userPoolId`""
  Write-Host "  `$env:USER_POOL_CLIENT_ID = `"$userPoolClientId`""
  Write-Host "  `$env:THROTTLE_TABLE_NAME = `"$throttleTableName`""
  Write-Host "  `$env:AWS_REGION = `"$region`""
  Write-Host "  `$env:VPC_ID = `"$vpcId`""
} else {
  Write-Host "  (cdk-outputs.json not found — check CDK deploy output above)"
}

Write-Host ""
Write-Host "Deploy complete."
