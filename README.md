# API Gateway を介した Amazon Bedrock AgentCore Runtime の安全な公開

**免責事項**: これはサンプルコードであり、本番環境での利用を想定していません。デプロイ前に、組織のセキュリティ・規制・コンプライアンス要件を満たすため、セキュリティおよび法務チームと連携してください。

[Amazon Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock/latest/userguide/agentcore.html) を、パブリックな [Amazon API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/welcome.html) 経由で公開するための AWS CDK アーキテクチャの例です。単一の AWS CDK スタックとしてデプロイされます。このサンプルでは、本番エージェントデプロイのための 5 つのセキュリティベストプラクティス（セッション検証やレート制限を含む）を示します。

## アーキテクチャ

![アーキテクチャ図](img/archi.jpg)

## リクエストフロー

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant G as API Gateway
    participant A as Lambda Authorizer
    participant K as Cognito (JWKS)
    participant D as DynamoDB<br/>(Throttle)
    participant P as Proxy Lambda
    participant R as AgentCore Runtime

    C->>K: InitiateAuth (user + password)
    K-->>C: JWT id_token
    C->>G: POST /v1/invoke<br/>Authorization: Bearer JWT<br/>X-Session-Id: uuid-v4
    G->>A: Invoke authorizer (REQUEST)

    A->>K: GET /.well-known/jwks.json<br/>(cached 10 min)
    A->>A: Verify signature, issuer, expiry
    A->>A: Validate UUID v4 format
    A->>A: compositeSessionId =<br/>sha256(uuid:jwtSub)

    alt New session
        A->>D: UpdateItem USER#sub<br/>condition: sessionCount < MAX
        D-->>A: OK / ConditionalCheckFailed
        A->>D: PutItem INVOCATIONS#hash<br/>counter = 1
    else Existing session
        A->>D: UpdateItem INVOCATIONS#hash<br/>condition: invocationCount < MAX
        D-->>A: OK / ConditionalCheckFailed
    end

    alt Auth/session check fails
        A-->>G: Deny (fail-secure)
        G-->>C: 401 / 403
    else All checks pass
        A-->>G: Allow<br/>context { userId, compositeSessionId }
        G->>P: Invoke proxy<br/>(with authorizer context)
        P->>D: GetItem DAILY_TOKENS#sub#jstDay<br/>GetItem WEEKLY_TOKENS#sub#jstWeek
        D-->>P: costMicroUsd (or none)
        alt Over daily or weekly budget
            P-->>C: 429 { code, scope, usedUsd,<br/>limitUsd, resetsAt } + Retry-After
        else Within budget
            P->>R: InvokeAgentRuntime<br/>runtimeSessionId = compositeSessionId
            R-->>P: Agent response (stream + _tokenUsage)
            P-->>G: 200 + body
            G-->>C: 200 + agent response
            P->>D: UpdateItem DAILY_TOKENS#sub#jstDay<br/>UpdateItem WEEKLY_TOKENS#sub#jstWeek<br/>ADD tokens + costMicroUsd
        end
    end
```

## セキュリティコントロール

### 1. インバウンドセキュリティ

すべてのリクエストは、REQUEST タイプの Lambda Authorizer を備えた REST API Gateway を通過します。Authorizer は、リクエストを通過させる前に、Cognito が発行した JWT（署名・有効期限・発行者）と `X-Session-Id` ヘッダーの UUID v4 形式を検証します。すべてのチェックを通過しない限り、いかなるリクエストもエージェントには到達しません。

### 2. アウトバウンドセキュリティ

Proxy Lambda は、プライベートサブネットのみで構成された VPC 内で実行され、インターネットゲートウェイも NAT ゲートウェイも持ちません。到達可能なサービスは、VPC エンドポイントが構成されているもの（DynamoDB、CloudWatch、Bedrock AgentCore、Lambda）のみです。VPC 内のどの Lambda 関数もインターネットには到達できません。

### 3. Runtime への直接アクセスの防止

API Gateway を迂回して Runtime に直接到達することを防ぐため、2 つの独立したゲートが存在します。

1. **VPC エンドポイントポリシー** — Bedrock AgentCore の VPC エンドポイントには、Proxy Lambda の実行ロールのみが Runtime を呼び出すことを許可する IAM ポリシーが設定されています。明示的な Deny ステートメントが、他のすべてのプリンシパルをブロックします。これは「_誰がエンドポイントを利用できるか_」を制御します。
2. **Runtime のリソースベースポリシー** — CDK の `AwsCustomResource` を介して Runtime とその `DEFAULT` エンドポイントの両方に適用されます。`aws:SourceVpce` がこのスタックのエンドポイントと一致しない呼び出しをすべて拒否します。これは、ネットワーク経路とは独立して「_Runtime 自体が何を受け入れるか_」を制御します。たとえアカウント内の別のプリンシパルが `bedrock-agentcore:InvokeAgentRuntime` 権限と別のネットワーク経路を得たとしても、Runtime は依然としてその呼び出しを拒否します。

これら 2 つにより、二重の層が得られます。一方が侵害されても Runtime は露出しません。VPC 外からの直接呼び出し（例: 開発者のラップトップからの `scripts/test-agent-direct.ts`）は `AccessDeniedException` で拒否されます。唯一の有効な経路は **API Gateway → Authorizer → Proxy Lambda → VPC エンドポイント → Runtime** です。

### 4. レート制限とスロットリング

Lambda Authorizer は、DynamoDB のアトミックカウンターを使用して、ユーザーごとのセッション数の制限とセッションごとの呼び出し数の制限を強制します。これにより、リソースの枯渇とコストの濫用を防ぎます。

- **ユーザーごとの最大セッション数**（デフォルト: 5）。単一ユーザーが無制限にエージェントセッションを作成することを防ぎます
- **セッションごとの最大呼び出し数**（デフォルト: 100）。セッション内での無制限な呼び出しを防ぎます
- **セッション TTL**（デフォルト: 24 時間）。スロットルレコードは DynamoDB TTL によって自動的に期限切れになります

制限は環境変数（`MAX_SESSIONS_PER_USER`、`MAX_INVOCATIONS_PER_SESSION`、`SESSION_TTL_HOURS`）で設定可能です。専用のスロットルテーブルは、単一の `pk` 文字列パーティションキーと、プレフィックス付きの合成キー（`USER#<sub>`、`INVOCATIONS#<compositeSessionId>`、`DAILY_TOKENS#<sub>#<YYYY-MM-DD>`、`WEEKLY_TOKENS#<sub>#<YYYY-MM-DD>`）を使用します。

### 5. ユーザーごとのコスト予算（日次＋週次、token-cap 拡張）

リクエスト数のスロットリングだけでは、コストスパイクを防ぐことはできません。単一ユーザーが 1 回の巨大なプロンプトで予算を使い果たす可能性があります。このサンプルは、アップストリームの `aws-samples/sample-expose-agentcore-via-api-gateway` リファレンスを、**ユーザーごとの日次・週次のコスト予算（USD）** で拡張しています。トークン数ではなく**金額**で制限するのは、モデルや入力／出力で単価が異なり、トークン数 ≠ コストだからです。予算の集計境界はすべて **JST（日本標準時、UTC+9）** で、日次は JST 0:00、週次は JST の月曜 0:00 にリセットされます。

- Strands エージェント（`agent/handler.py`）は、ストリーミング中に Bedrock Converse のメタデータイベントを検査して入力／出力トークンを累積し、ストリーム終了時に `_tokenUsage` センチネル（**モデル id を含む**）を発行します。
- Proxy Lambda（`lambda/gateway/index.ts`）は、AgentCore のレスポンスストリームをクライアントへ分岐（tee）しつつバッファリングします。ストリーム終了後、センチネルをパースし、**モデル別の単価表（`MODEL_PRICING`）でトークンをコストに換算**し、トークン（監査用）とコスト（micro-USD）を `DAILY_TOKENS#<sub>#<JST日付>` と `WEEKLY_TOKENS#<sub>#<JST週の月曜>` の両行に `ADD`（アトミックなインクリメント）で書き込みます。
- 予算の判定は **Proxy Lambda（`lambda/gateway/index.ts`）が AgentCore 呼び出しの前に**行います。日次・週次の**累積コスト**を読み取り、日次が `MAX_DAILY_COST_USD`（デフォルト: 5 USD／ユーザー／日）または週次が `MAX_WEEKLY_COST_USD`（デフォルト: 25 USD／ユーザー／週）を超えていれば、AgentCore を呼ばずに **HTTP 429** と構造化ボディ（`code` / `scope`（daily|weekly）/ `usedUsd` / `limitUsd` / `resetsAt`）＋ `Retry-After` ヘッダーを返します。行は `DAILY_TOKEN_TTL_DAYS`（デフォルト: 7）／ `WEEKLY_TOKEN_TTL_DAYS`（デフォルト: 14）後に DynamoDB TTL で期限切れになります。

判定を Authorizer ではなく Proxy で行うのは、REQUEST 型 Authorizer が汎用の Allow/Deny しか返せず「どの予算をいくら超過し、いつ復活するか」をクライアントに伝えられないためです。呼び出し元は認証済みなので、自分の予算状況を返すのは安全で UX も良好です（一般的なレート制限と同じ 429 + `Retry-After`）。なお Proxy 起動分のわずかなコストは生じますが、超過時は **AgentCore を呼ばない**ため高額な課金は発生しません。予算読み取りが失敗した場合はフェイルオープン（`BUDGET_READ_FAILED` を警告ログに記録して通過）とし、可用性を優先します。この設計の経緯は [`docs/cost-budget-enforcement-in-proxy.md`](docs/cost-budget-enforcement-in-proxy.md) を参照してください。

JST 週は月曜 0:00 起算（月曜〜日曜）です。日次予算が単一日のバーストを抑え、週次予算が「平日しか使わない」企業利用での現実的な上限として機能します。設定は環境変数（`MAX_DAILY_COST_USD`、`MAX_WEEKLY_COST_USD`、`MODEL_PRICING`、`DAILY_TOKEN_TTL_DAYS`、`WEEKLY_TOKEN_TTL_DAYS`、いずれも Proxy Lambda）で変更できます。

**留意すべきトレードオフ:**

- このキャップは **事後的（post-hoc）** に強制されます。コストはエージェントの処理完了後にしかわからないため、ユーザーは 1 回の呼び出し分だけしきい値を超過できてしまいます。厳密な保証が必要な場合は、モデルの `max_tokens` も制約し、巨大なプロンプトをプロキシで拒否してください。
- **単価表（`MODEL_PRICING`）は手動で最新化する必要があります。** 既定値は `global.amazon.nova-2-lite-v1:0` のクロスリージョン（`global.`）オンデマンド単価を ap-northeast-1 で AWS Price List API により確認した値（入力 $0.36 / 出力 $3.01 per 1M トークン、2026-05 時点）です。モデルやリージョン、料金改定があれば [Amazon Bedrock 料金](https://aws.amazon.com/bedrock/pricing/) で再確認してください。単価表に無いモデルはコスト 0 として記録され（`PRICING_NOT_FOUND` を警告ログ）、予算には計上されません。
- 日次・週次の区切りは **JST（UTC+9）** です。JST は夏時間がないため固定オフセットで正確です。別のタイムゾーンや週の起点が必要な場合は `lambda/shared/period.ts` の `jstDateString()` / `jstWeekStartString()` を調整してください。
- トークンの集計は、Strands のストリームイベントが Bedrock の `metadata.usage` を表面化することに依存しています。フレームワークやモデルを差し替える場合は、`agent/handler.py` の `_extract_usage`（読み取り）と `MODEL_PRICING`（単価）を再検証してください。

## プロジェクト構成

```
agentcore-token-cap/
├── bin/app.ts                          # CDK アプリのエントリポイント
├── lib/agentcore-security-stack.ts     # 単一の CDK スタック（全リソース）
├── lambda/
│   ├── authorizer/index.ts             # JWT 検証 + 合成ハッシュ + スロットリング
│   ├── gateway/index.ts                # プロキシ + コスト計上 + 予算判定（429）
│   └── shared/
│       ├── types.ts                    # 共有 TypeScript インターフェース
│       └── period.ts                   # JST の日付 / 週 / リセット時刻ヘルパー
├── agent/
│   ├── handler.py                      # Strands Agent（Python、Runtime にデプロイ）
│   └── requirements.txt
├── scripts/
│   ├── deploy.sh / deploy.ps1          # フルデプロイ（uv build + CDK）— bash / PowerShell
│   ├── seed-data.ts                    # Cognito テストユーザーのシード
│   ├── test-agent-direct.ts            # AgentCore Runtime への直接呼び出しテスト
│   ├── test-security-controls.sh / .ps1 # エンドツーエンドのセキュリティ検証 — bash / PowerShell
│   └── cleanup.sh / cleanup.ps1        # スタックの破棄 — bash / PowerShell
├── docs/
│   ├── streaming-timeout-limits.md     # ストリーミングのタイムアウト解説
│   └── cost-budget-enforcement-in-proxy.md # 予算判定を Proxy にした経緯
├── test/
│   └── remove-gateway-lambda.test.ts   # CDK アサーションテスト
├── package.json
├── tsconfig.json
├── cdk.json
├── jest.config.js
├── README.md
├── LICENSE                             # MIT-0
├── CONTRIBUTING.md
└── CODE_OF_CONDUCT.md
```

## 前提条件

- VPC、Lambda、API Gateway、Cognito、DynamoDB、CloudWatch、Bedrock AgentCore の各リソースを作成する権限を持つ AWS アカウント
- Node.js 20 以上
- AWS CDK CLI: `npm install -g aws-cdk`
- 設定済みの AWS 認証情報（`aws configure`、環境変数、または SSO 経由）

## クイックスタート

### 1. 依存関係のインストール

macOS / Linux:

```bash
cd agentcore-token-cap
npm install
```

Windows（PowerShell）:

```powershell
cd agentcore-token-cap
npm install
```

### 2. スタックのデプロイ

macOS / Linux:

```bash
chmod +x scripts/deploy.sh
./scripts/deploy.sh
```

Windows（PowerShell）:

```powershell
./scripts/deploy.ps1
# Windows PowerShell 5.1 の場合:
# powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1
```

デプロイスクリプトは以下を実行します。

- 依存関係のインストール
- CDK のブートストラップ（必要な場合のみ実行。すでにブートストラップ済みならスキップ）
- `AgentCoreSecurityStack` のデプロイ
- すべてのスタック出力の表示

### 3. スタック出力のエクスポート

デプロイ後、デプロイスクリプトが表示した出力をエクスポートします。

macOS / Linux:

```bash
export API_URL="<ApiUrl from output>"
export USER_POOL_ID="<UserPoolId from output>"
export USER_POOL_CLIENT_ID="<UserPoolClientId from output>"
export THROTTLE_TABLE_NAME="<ThrottleTableName from output>"
export AWS_REGION="<Region from output>"
export VPC_ID="<VpcId from output>"
```

Windows（PowerShell）:

```powershell
$env:API_URL = "<ApiUrl from output>"
$env:USER_POOL_ID = "<UserPoolId from output>"
$env:USER_POOL_CLIENT_ID = "<UserPoolClientId from output>"
$env:THROTTLE_TABLE_NAME = "<ThrottleTableName from output>"
$env:AWS_REGION = "<Region from output>"
$env:VPC_ID = "<VpcId from output>"
```

### 4. テストデータのシード

2 つの Cognito テストユーザーを作成し、テストスクリプトが再利用するための UUID のペアを書き込みます。
DynamoDB への書き込みはありません。Authorizer はサーバーサイドのセッションバインディングテーブルを必要としません。

macOS / Linux:

```bash
npx ts-node scripts/seed-data.ts
```

Windows（PowerShell）:

```powershell
npx ts-node scripts/seed-data.ts
```

これにより以下が作成されます。

生成されたパスワードと UUID は `scripts/seed-output.json`（gitignore 対象）に書き込まれ、
テストスクリプトや手動の curl コマンドで使用されます。

#### 代替手段: AWS コンソールで手動でテストユーザーを作成する

1. **Amazon Cognito** コンソール → **ユーザープール** を開き、スタックが作成したプールを選択します。
2. **ユーザーを作成** をクリックします。
3. メールアドレス（例: `user1@test.com`）を入力し、**メールアドレスを検証済みとしてマーク** にチェックを入れ、仮パスワードを設定します。
4. ユーザー作成後、対象ユーザーを選択 → **アクション** → **パスワードを設定** → 恒久的なパスワードを入力し、**恒久的に設定** にチェックを入れます。
5. 2 人目のユーザー（例: `user2@test.com`）でも繰り返します。
6. テストスクリプトと curl コマンド用に、`scripts/seed-output.json` ファイルを手動で作成します。

```json
{
  "user1Sub": "<sub from Cognito console>",
  "user2Sub": "<sub from Cognito console>",
  "user1SessionId": "<any UUID v4>",
  "user2SessionId": "<any UUID v4>",
  "user1Password": "<password you set>",
  "user2Password": "<password you set>"
}
```

UUID は次のコマンドで生成できます。

macOS / Linux:

```bash
python3 -c "import uuid; print(uuid.uuid4())"
```

Windows（PowerShell）:

```powershell
[guid]::NewGuid().ToString()
```

### 5. セキュリティテストの実行

macOS / Linux:

```bash
chmod +x scripts/test-security-controls.sh
./scripts/test-security-controls.sh
```

Windows（PowerShell）:

```powershell
./scripts/test-security-controls.ps1
```

## テスト

### エンドツーエンドのセキュリティテスト

`scripts/test-security-controls.sh`（PowerShell では `scripts/test-security-controls.ps1`）スクリプトは、デプロイ済みのスタックに対してセキュリティコントロールを検証します。

| テスト                 | 内容                                       | 期待される結果                          |
| ---------------------- | ------------------------------------------ | --------------------------------------- |
| アウトバウンドセキュリティ | VPC に IGW と NAT がないことを確認          | ゲートウェイ 0 個                       |
| Runtime 直接アクセス   | Authorization ヘッダーなしでリクエスト送信 | 401（API Gateway でブロック）           |
| 無効なセッション形式   | UUID でない `X-Session-Id` を送信          | 403（Authorizer が拒否）                |
| セッション分離         | User1 の UUID で User2 の JWT を送信        | 200（許可 — 合成ハッシュが分離）        |

必要な環境変数:

```
API_URL, USER_POOL_ID, USER_POOL_CLIENT_ID, AWS_REGION, VPC_ID
```

### ユニットテスト（CDK アサーション）

CDK アサーションテストをローカルで実行します（デプロイ不要）。

macOS / Linux:

```bash
npm test
```

Windows（PowerShell）:

```powershell
npm test
```

これらのテストは以下を検証します。

- Proxy Lambda に legacy の `SESSIONS_TABLE_NAME` 環境変数がないこと（セッションバインディングテーブルは不要。スロットル／コスト記録用に `THROTTLE_TABLE_NAME` は保持）
- Proxy Lambda がセッション／ユーザー行（`USER#` / `INVOCATIONS#`）を読まないこと（セッション検証ロジックを持たない）
- コスト予算の判定が Proxy 側にあり、超過時に構造化 429 を返すこと。Authorizer 側にはコスト判定がないこと
- Authorizer のソースに `SessionRecord` / バインディングのルックアップがないこと
- Lambda Authorizer が正しいランタイムと環境変数で存在すること
- REQUEST タイプの Authorizer が API にアタッチされていること
- VPC に IGW も NAT もないこと
- VPC エンドポイントが存在すること（DynamoDB、CloudWatch、Lambda、Bedrock AgentCore）
- CloudWatch の `INVALID_JWT` メトリクスフィルターとアラームが存在すること
- Cognito、DynamoDB スロットルテーブル、すべてのスタック出力が存在すること

### curl による手動テスト

#### セッション UUID の読み込み

シードスクリプトが生成した UUID を読み込みます（任意の UUID v4 が利用可能です。これらは利便性のためだけのものです）。

macOS / Linux:

```bash
SESSION_USER1=$(jq -r '.user1SessionId' scripts/seed-output.json)
SESSION_USER2=$(jq -r '.user2SessionId' scripts/seed-output.json)
```

Windows（PowerShell）:

```powershell
$env:SESSION_USER1 = (Get-Content scripts/seed-output.json | ConvertFrom-Json).user1SessionId
$env:SESSION_USER2 = (Get-Content scripts/seed-output.json | ConvertFrom-Json).user2SessionId
```

#### パスワードの読み込み

生成されたパスワード（シードスクリプトで作成）を読み込みます。

macOS / Linux:

```bash
PASSWORD_USER1=$(jq -r '.user1Password' scripts/seed-output.json)
PASSWORD_USER2=$(jq -r '.user2Password' scripts/seed-output.json)
```

Windows（PowerShell）:

```powershell
$env:PASSWORD_USER1 = (Get-Content scripts/seed-output.json | ConvertFrom-Json).user1Password
$env:PASSWORD_USER2 = (Get-Content scripts/seed-output.json | ConvertFrom-Json).user2Password
```

#### 認証してエージェントを呼び出す

macOS / Linux:

```bash
# JWT を取得
JWT=$(aws cognito-idp initiate-auth \
  --region $AWS_REGION \
  --client-id $USER_POOL_CLIENT_ID \
  --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=user1@test.com,PASSWORD=${PASSWORD_USER1}" \
  --query 'AuthenticationResult.IdToken' \
  --output text)

# エージェントを呼び出す（任意の有効な UUID v4 が利用可能）
curl -X POST "${API_URL}invoke" \
  -H "Authorization: Bearer $JWT" \
  -H "X-Session-Id: $SESSION_USER1" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Hello, what can you do?"}'
```

Windows（PowerShell）:

```powershell
# JWT を取得
$JWT = aws cognito-idp initiate-auth `
  --region $env:AWS_REGION `
  --client-id $env:USER_POOL_CLIENT_ID `
  --auth-flow USER_PASSWORD_AUTH `
  --auth-parameters "USERNAME=user1@test.com,PASSWORD=$env:PASSWORD_USER1" `
  --query 'AuthenticationResult.IdToken' `
  --output text

# エージェントを呼び出す（PowerShell の curl は別名のため curl.exe を使う）
curl.exe -X POST "$($env:API_URL)invoke" `
  -H "Authorization: Bearer $JWT" `
  -H "X-Session-Id: $env:SESSION_USER1" `
  -H "Content-Type: application/json" `
  -d '{\"prompt\": \"こんにちは\"}'
```

> **JWT が `None` になる場合**: コマンドは成功しているのに `AuthenticationResult.IdToken` が空（`None`）のときは、認証チャレンジ（多くは `NEW_PASSWORD_REQUIRED`）が返っています。仮パスワードが恒久化されていないのが原因です。`npx ts-node scripts/seed-data.ts` を実行し直すか、Cognito コンソールで対象ユーザーのパスワードを「恒久的に設定」してから再実行してください。`--query` を外して `aws cognito-idp initiate-auth ...` を実行すると、`ChallengeName` が返っているかを確認できます。

#### コスト予算超過時のレスポンス

日次または週次のコスト予算を超えると、Proxy は AgentCore を呼ばずに **HTTP 429** と次のような本文を返します（`Retry-After` ヘッダーにリセットまでの秒数が入ります）。

```json
{
  "success": false,
  "error": {
    "code": "COST_LIMIT_EXCEEDED",
    "scope": "daily",
    "usedUsd": 5.0012,
    "limitUsd": 5.0,
    "resetsAt": "2026-06-04T00:00:00+09:00"
  }
}
```

`scope` は `daily` または `weekly`、`resetsAt` は日次なら翌 JST 0:00、週次なら翌週月曜 JST 0:00 です。

#### セッション分離のテスト

セッション分離のテスト（同じ UUID を使う異なるユーザーが、異なる AgentCore セッションに割り当てられる）。`$JWT_USER2`（PowerShell では `$env:JWT_USER2`）には、上記と同じ手順で `user2@test.com` / `$PASSWORD_USER2` から取得した JWT をセットしてください。

macOS / Linux:

```bash
# UUID X を使う User1 → AgentCore セッション sha256(X:user1-sub)
# UUID X を再利用する User2 → AgentCore セッション sha256(X:user2-sub)
# 両方の呼び出しが成功し、状態を共有することはない。
curl -X POST "${API_URL}invoke" \
  -H "Authorization: Bearer $JWT_USER2" \
  -H "X-Session-Id: $SESSION_USER1" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Different user, different session"}'
```

Windows（PowerShell）:

```powershell
# UUID X を使う User1 → AgentCore セッション sha256(X:user1-sub)
# UUID X を再利用する User2 → AgentCore セッション sha256(X:user2-sub)
# 両方の呼び出しが成功し、状態を共有することはない。
curl.exe -X POST "$($env:API_URL)invoke" `
  -H "Authorization: Bearer $env:JWT_USER2" `
  -H "X-Session-Id: $env:SESSION_USER1" `
  -H "Content-Type: application/json" `
  -d '{\"prompt\": \"Different user, different session\"}'
```

## デプロイされるリソース

| リソース                                                       | 目的                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| VPC（プライベートサブネットのみ）                              | ネットワーク分離、インターネット egress なし                                       |
| VPC エンドポイント（DynamoDB、CloudWatch、Lambda、Bedrock AgentCore） | AWS サービスへのプライベート接続                                                   |
| Cognito ユーザープール + クライアント                          | JWT ベースの認証                                                                   |
| DynamoDB スロットルテーブル                                    | セッション／呼び出しカウンター + 日次・週次のトークン／コスト計上（セッションバインディングなし） |
| Lambda Authorizer                                              | JWT 検証 + 合成セッションハッシュ + スロットリング                                 |
| Proxy Lambda（VPC 内）                                         | AgentCore Runtime へのパススルー + コスト計上 + 予算判定（429）                     |
| REST API Gateway                                               | カスタム Authorizer を備えた単一のエントリポイント                                 |
| AgentCore Runtime + Strands Agent                              | Bedrock AgentCore 上でホストされる AI エージェント                                 |
| CloudWatch ロググループ                                        | 構造化された監査ログ                                                               |
| CloudWatch メトリクスフィルター                                | INVALID_JWT の検出                                                                 |
| CloudWatch アラーム                                            | 無効な JWT の高頻度発生時のアラート                                                |

## クリーンアップ

macOS / Linux:

```bash
chmod +x scripts/cleanup.sh
./scripts/cleanup.sh
```

Windows（PowerShell）:

```powershell
./scripts/cleanup.ps1
```

これは `cdk destroy --force` を実行し、プロビジョニングされたすべてのリソースを削除します。

## カスタマイズ

- **VPC CIDR**: スタックの props または CDK コンテキストで `vpcCidr` を渡します（`-c vpcCidr=10.1.0.0/16`）
- **エージェントコード**: `agent/handler.py` を独自の Strands Agents エージェントに置き換えます（差し替え時は `_tokenUsage` センチネルを同じ形式で出力すること）
- **スロットル制限**: Authorizer Lambda の `MAX_SESSIONS_PER_USER`、`MAX_INVOCATIONS_PER_SESSION`、`SESSION_TTL_HOURS` 環境変数を調整します
- **コスト予算と単価**: Proxy Lambda の `MAX_DAILY_COST_USD`、`MAX_WEEKLY_COST_USD`、`MODEL_PRICING` 環境変数を調整します
- **モニタリング**: 通知のために CloudWatch アラームに SNS トピックを追加します
- **Authorizer キャッシュ**: 本番ワークロード向けに API Gateway の Authorizer 結果キャッシュ（TTL）を有効にします

## 主要な設計上の決定

- **直接の API Gateway → AgentCore 統合ではなく Proxy Lambda を採用**: API Gateway REST API は、Bedrock Agent Runtime との直接的な AWS サービス統合をサポートしていません（サポート対象サービスのリストに含まれておらず、AgentCore はストリーミングレスポンスを使用します）。Proxy Lambda は AgentCore Runtime を呼び出すパススルーであることに加え、**トークン／コストの計上と日次・週次のコスト予算の判定（超過時は構造化 429）** を担います。セッション検証は行わず、認証とセッション／呼び出し制限は Lambda Authorizer が担当します。

- **コスト予算の判定を Authorizer ではなく Proxy に配置**: REQUEST 型 Lambda Authorizer は汎用の Allow/Deny（拒否時は固定の 403）しか返せず、「どの予算をいくら超過し、いつ復活するか」をクライアントへ返せません。本文・ヘッダー・ステータスを自由に組み立てられる Proxy（バックエンド統合）で判定することで、`429` + 構造化ボディ + `Retry-After` を返せます。認証・セッション系の拒否は意図的に汎用 403 のままにしています（内部状態を晒さないため）。詳細は [`docs/cost-budget-enforcement-in-proxy.md`](docs/cost-budget-enforcement-in-proxy.md)。

- **Lambda Authorizer は VPC 外で実行**: Authorizer は JWT 署名を検証するために Cognito の JWKS エンドポイントに到達する必要があります。VPC 外で実行することで、Cognito の VPC エンドポイントが不要になります。DynamoDB へのアクセスはパブリックエンドポイント経由で機能します。

- **Proxy Lambda は VPC 内で実行**: Proxy Lambda はインターネット egress のないプライベートサブネットで実行され、VPC エンドポイントを介してのみ AgentCore Runtime に到達できることを保証します。VPC エンドポイントポリシーは、アクセスを Proxy Lambda の実行ロールのみに制限します。Proxy は DynamoDB（コスト計上・予算判定）にゲートウェイ型 VPC エンドポイント経由で到達します。

## 推奨事項

このスタックに付属するコントロールは、JWT で認証されたユーザーが権限を持たない経路で AgentCore に到達するのを阻止し、アカウント内の他のプリンシパルが VPC エンドポイント経由で Runtime を呼び出すのを防ぎます。本番デプロイでは、さらに 2 つの層を追加する価値があります。

### 1. API Gateway の前段への AWS WAF

REST API ステージに AWS WAF Web ACL を関連付け、リクエストが Lambda Authorizer に到達する _前に_ 検査します。推奨ルールセット:

- **AWSManagedRulesCommonRuleSet** — 一般的な OWASP 保護（XSS、LFI、RFI、悪質なボット）。
- **AWSManagedRulesSQLiRuleSet** — ボディ、クエリ文字列、ヘッダーに対する SQL インジェクションのシグネチャ。エージェントのプロンプトボディは信頼できない自由形式テキストであるため、「インジェクションペイロードを運ぶユーザープロンプト」という脅威モデルに直接対処するルールセットです。
- **AWSManagedRulesKnownBadInputsRuleSet** — ヘッダー／ボディ内の既知のエクスプロイトパターンをブロックします。
- **レートベースルール** — DynamoDB のスロットルカウンターの手前の第一のブレーキとして、送信元 IP ごとの制限（例: 2,000 リクエスト / 5 分）。
- **カスタムルール** — リクエストボディのサイズ制約、および UUID v4 の形状に合致しない `X-Session-Id` 値に対する文字列一致のブロックリスト（Authorizer に到達するより安価）。

CDK のスケッチ:

```typescript
const webAcl = new wafv2.CfnWebACL(this, "ApiWebAcl", {
  scope: "REGIONAL",
  defaultAction: { allow: {} },
  visibilityConfig: {
    cloudWatchMetricsEnabled: true,
    metricName: "ApiWebAcl",
    sampledRequestsEnabled: true,
  },
  rules: [
    {
      name: "AWS-Common",
      priority: 0,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: {
          vendorName: "AWS",
          name: "AWSManagedRulesCommonRuleSet",
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: "AWS-Common",
        sampledRequestsEnabled: true,
      },
    },
    {
      name: "AWS-SQLi",
      priority: 1,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: {
          vendorName: "AWS",
          name: "AWSManagedRulesSQLiRuleSet",
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: "AWS-SQLi",
        sampledRequestsEnabled: true,
      },
    },
    {
      name: "AWS-KnownBadInputs",
      priority: 2,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: {
          vendorName: "AWS",
          name: "AWSManagedRulesKnownBadInputsRuleSet",
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: "AWS-KnownBadInputs",
        sampledRequestsEnabled: true,
      },
    },
  ],
});

new wafv2.CfnWebACLAssociation(this, "ApiWebAclAssoc", {
  resourceArn: `arn:aws:apigateway:${this.region}::/restapis/${api.restApiId}/stages/${api.deploymentStage.stageName}`,
  webAclArn: webAcl.attrArn,
});
```

### 2. AgentCore Runtime へのリソースベースポリシー

リソースベースポリシーがない場合、AgentCore Runtime の唯一の境界は VPC エンドポイントポリシーだけになります。もしアカウント内の別のプリンシパルが何らかの形で `bedrock-agentcore:InvokeAgentRuntime` 権限と別のネットワーク経路を得た場合、Runtime に到達できてしまいます。リソースベースポリシーを Runtime に直接アタッチすることで、その穴を塞ぎます。Runtime 自体が、この VPC エンドポイントを経由しなかったリクエストをすべて拒否します。

このスタックは、CDK の `AwsCustomResource` を介して**ポリシーを自動的に適用**します（アルファ版の `Runtime` コンストラクトは、まだリソースポリシーのプロパティを公開していません）。デプロイ時に、カスタムリソースは Runtime ARN とその `DEFAULT` エンドポイント ARN の両方に対して `bedrock-agentcore-control:PutResourcePolicy` を呼び出します。スタック削除時には `DeleteResourcePolicy` を呼び出します。`lib/agentcore-security-stack.ts`（`RuntimeResourcePolicy` で検索）を参照してください。

ポリシー（deny のみのガードレール。同一アカウントの呼び出し元はすでにアイデンティティポリシーで許可されているため、VPC エンドポイントを経由しなかったトラフィックを拒否するだけでよい）:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyUnlessViaVpce",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "bedrock-agentcore:*",
      "Resource": "arn:aws:bedrock-agentcore:<region>:<account-id>:runtime/<AGENT_RUNTIME_ID>",
      "Condition": {
        "StringNotEquals": { "aws:SourceVpce": "<bedrock-agentcore-vpce-id>" },
        "Bool": { "aws:ViaAWSService": "false" }
      }
    }
  ]
}
```

注意点:

- 同一アカウントのプリンシパルには明示的な Allow は不要です。Proxy Lambda ロールのアイデンティティポリシーがすでに `bedrock-agentcore:InvokeAgentRuntime` を許可しています。リソースポリシーの Allow が必要になるのはクロスアカウントアクセスの場合のみです。上記の Deny は純粋に境界を強制するものです。「呼び出し元のアイデンティティに関わらず、この VPCE を経由しないものはすべて拒否する」というものです。
- AgentCore Runtime の認可は Runtime とエンドポイントの両方で評価されるため、同じポリシーが Runtime **と**その `DEFAULT` エンドポイント（`arn:…:runtime/<ID>/runtime-endpoint/DEFAULT`）の両方にアタッチされます。両方がないと、リクエストは拒否されます。
- `Resource` フィールドは、ポリシーがアタッチされているリソースの ARN と一致しなければなりません。ワイルドカードはサービスによって拒否されます。
- `aws:SourceVpce` は、呼び出しをこのスタックが作成した特定のインターフェースエンドポイント経由のトラフィックに限定する条件キーです。既存のエンドポイント _ポリシー_（誰がエンドポイントを利用できるかをゲートする）と組み合わせることで、「誰がエンドポイントに到達できるか」と「Runtime が何を受け入れるか」という 2 つの独立したゲートが得られます。
- `aws:ViaAWSService: false` は、AWS 内部のサービス間呼び出しのための通常の例外（エスケープハッチ）を保持します。

> **注意 — このポリシーが適用されると `scripts/test-agent-direct.ts` は失敗します。** そのスクリプトは、ローカルの AWS 認証情報を使ってパブリックインターネット経由で AgentCore Runtime を直接呼び出します。リソースポリシーがアタッチされていると、その呼び出しは VPC エンドポイントを経由しないため、Runtime は `AccessDeniedException` で拒否します。**これは期待される動作です** — まさにこのポリシーが提供しようとしている特性そのものです。Runtime への唯一の有効な経路は、いまや次のとおりです: **API Gateway → Lambda Authorizer → Proxy Lambda（VPC 内）→ Bedrock AgentCore VPC エンドポイント → AgentCore Runtime。**

両方の層を追加すると、完全な多層防御チェーンは次のようになります: **WAF → API Gateway → Lambda Authorizer（JWT + 合成ハッシュ + スロットリング）→ Proxy Lambda → VPC エンドポイントポリシー → Runtime リソースポリシー（source-VPCE）→ AgentCore Runtime**。

## コントリビューター

Meriem Smache, Christian Kamwangala, Lior Perez, Charline Boulie

## ライセンス

このライブラリは MIT-0 ライセンスの下でライセンスされています。[LICENSE](LICENSE) ファイルを参照してください。
