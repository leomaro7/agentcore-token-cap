# コスト予算の判定を Proxy へ移した経緯

「予算オーバーで拒否したとき、**どの予算（日次/週次）をいくら超え、いつ復活するか**をユーザーに
返したい」。これを実現するために、コスト予算の判定を **Authorizer から Proxy Lambda へ移した**。
その経緯を、なるべく順を追って説明する。

> 検証日: 2026-06-03 / リージョン: ap-northeast-1 / REST API ID: w9kfecbpy9

---

## まず結論（3行）

- Authorizer で拒否すると、**理由が何であれ同じ「固定の 403」**になり、クライアントは何で弾かれたか分からない。
- これは **API Gateway の仕様**（Authorizer は Allow/Deny しか返せない）で、Gateway Response やコード変更でも回避できない。
- そこで予算判定を **Proxy（バックエンド）へ移し**、`429` ＋ 中身のあるエラー（どの予算・使用額・復活時刻）＋ `Retry-After` を返すようにした。

---

## 何に困っていたか

最初はコスト予算の判定を Authorizer に置いていた。でも超過を拒否すると、クライアントには
**理由のない 403** しか返らない。しかも困ったことに、**別々の理由が全部同じ応答に潰れる**。

```mermaid
flowchart LR
    D1[日次コスト超過] --> X[Authorizer<br/>Deny]
    D2[週次コスト超過] --> X
    D3[セッション数超過] --> X
    D4[不正な JWT] --> X
    X --> Y["403<br/>User is not authorized..."]
```

実際、日次超過テストも週次超過テストも、返ってきた本文は**一字一句同じ**だった。

> `User is not authorized to access this resource with an explicit deny in an identity-based policy`

「日次なのか週次なのか」「あといくらで復活するのか」は、**CloudWatch のログにしか出ない**。
ユーザーの画面からは何も分からない——これが出発点の困りごと。

---

## なぜ Authorizer では理由を返せないのか

ポイントは「Authorizer が DynamoDB を読めるか」ではない（読める）。問題は「**読んだ値をクライアントに返せるか**」。

たとえると、Authorizer は **改札**のようなもの。やれるのは「通す／通さない」だけで、
**「なぜダメか」を書いた紙を渡す窓口ではない**。

```mermaid
flowchart LR
    A[Authorizer<br/>＝改札] -->|"Allow / Deny だけ"| GW[API Gateway]
    A -. "context（理由など）" .-> P[Proxy＝バックエンド]
    GW -->|"Deny は固定の 403"| C[クライアント]
```

- Authorizer が返せるのは **Allow/Deny のポリシー（＋ context）** だけ。
- `context`（理由や使用額を入れられる箱）は **Proxy（バックエンド）へは渡る**が、**クライアントには戻らない**。
- そもそも Deny のときは、API Gateway が**自前で固定の 403** を生成する。

だから Authorizer が使用額を知っていても、それを**ユーザーに見せる経路がない**。

---

## じゃあ別の手では？（試した代替案）

「Proxy に移さなくても、API Gateway 側の機能でなんとかならないか」を順に潰した。

### 案A：Gateway Response（403のカスタマイズ）でメッセージを足す

API Gateway には拒否時の応答（Gateway Response）をカスタマイズする機能がある。が、

- **計算ができない**（単純な変数置換だけ）→ `Retry-After` の秒数を出せない
- **Deny 時に Authorizer の計算値が流れてこない** → 使用額・復活時刻を載せられない
- **全 Deny が同じ `ACCESS_DENIED` 1 種類** → 日次/週次/認証失敗を出し分けられない

→ 静的な文言を足す程度はできるが、**動的な予算情報には届かない**。

### 案B：ヘッダーで返す

本文がダメなら短いヘッダーで…とも考えたが、ヘッダーの値も**出どころは案Aと同じ**
（静的 / `$context` / `$stageVariables` のみ）。本文かヘッダーかは関係なく、同じ壁に当たる。

### 案C：403 ではなく 429 など別コードにする

`ACCESS_DENIED` の既定 403 は**別コードに変更可能**。だが、

- 変更は**全 Deny に一律適用**（コスト超過も認証失敗もまとめて 429 になる＝認証失敗の 403 が壊れる）
- そもそも Authorizer は**リクエストごとに任意のコードを選べない**（Allow/Deny/throwで 401/500 など粗い固定）

→ コードは変えられても、**出し分けと動的情報**で行き詰まる。

**3案とも同じ理由で詰む**：Authorizer 拒否の応答は「静的・一律・本文を持てない」。

---

## 採用した形：Proxy で判定して構造化 429

本文・ヘッダー・ステータスを**自由に組み立てられるのは、バックエンド統合（Proxy）**。
そこで予算判定を Proxy に移した。Proxy は AgentCore を呼ぶ**前に**コストを読み、超過なら呼ばずに返す。

```mermaid
flowchart TD
    P[Proxy] --> Q{日次/週次<br/>予算内?}
    Q -->|超過| E["429<br/>code / scope / usedUsd /<br/>limitUsd / resetsAt + Retry-After"]
    Q -->|OK| AC[AgentCore 呼び出し<br/>→ 応答 → コスト記録]
```

実機で返ってくるもの:

```
HTTP/2 429
retry-after: 45593
{"success":false,"error":{"code":"COST_LIMIT_EXCEEDED","scope":"daily",
 "usedUsd":0.000182,"limitUsd":0.0001,"resetsAt":"2026-06-04T00:00:00+09:00"}}
```

これで「日次を $0.0001 中 $0.000182 使った。翌 JST 0 時に復活」と**本人に伝わる**。

### 設計上のいくつかの判断

- **認証失敗は汎用 403 のまま**。理由を出すのは「**認証済み本人の予算**」だけにする（攻撃者に内部状態を渡さない）。一般的なレート制限が `429 + Retry-After` で残量を返すのと同じ発想。
- **課金前に止まる**。超過時は AgentCore を呼ばないので高額課金は発生しない（429 時にコストが増えないことも確認済み）。Proxy 起動分のわずかなコストのみ。
- **読み取り失敗はフェイルオープン**。予算読み取りがエラーなら `BUDGET_READ_FAILED` を警告ログに残して通過。DynamoDB の一時障害で全リクエストを止めない（事後記録があるため最悪でも軽微な超過）。

### どこに実装したか

| 役割 | 場所 |
|---|---|
| 予算読み取り＋判定 | `lambda/gateway/index.ts` の `checkCostBudget()` |
| 429 レスポンス（理由＋Retry-After）| 同ファイル handler 内 |
| リセット時刻（resetsAt）| `lambda/shared/period.ts` の `jstNextDailyResetIso` / `jstNextWeeklyResetIso` |
| Authorizer | コスト判定は**削除**。認証・セッション/呼び出し制限のみ（従来どおり汎用 Deny）|
| 予算 env | `MAX_DAILY_COST_USD` / `MAX_WEEKLY_COST_USD` を Authorizer → **Proxy** へ移動 |

---

## まとめ（ひとことで）

> Authorizer は「通す/弾く」の改札であって、理由を書いた紙を渡す窓口ではない（API Gateway の仕様）。
> Gateway Response でも別コードでも、応答は静的・一律で動的な理由を載せられない。
> だから、本文を自由に返せる **Proxy** で判定し、`429 + 理由 + Retry-After` を返す——これが素直な形。

---

## 根拠：AWS 公式ドキュメントの原文

本文で「API Gateway の仕様」と述べた箇所の出典。

**① Authorizer の戻り値は principalId + policyDocument(+context) に限られる**

> A Lambda authorizer function's output ... **must include the principal identifier
> (`principalId`) and a policy document (`policyDocument`)** ... can also include a
> `context` map.
> — [Output from an API Gateway Lambda authorizer](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-lambda-authorizer-output.html)

**② context の宛先はバックエンド（クライアントではない）**

> For the Lambda proxy integration, **API Gateway passes the `context` object ...
> directly to the backend Lambda function** ... you **cannot set a JSON object or
> array** as a valid value.
> — 同上

**③ Deny は API Gateway が固定の 403 を生成（Gateway Response はカスタマイズ可だが静的）**

> `deny` ... produce ... **403 Forbidden**
> — [Call an API with an API Gateway Lambda authorizer](https://docs.aws.amazon.com/apigateway/latest/developerguide/call-api-with-api-gateway-lambda-authorization.html)

> the customization is rendered in a **non-VTL mapping template supporting only
> simple variable substitutions** ... can access `$context` variable values and
> `$stageVariables` ... For invalid requests, **API Gateway bypasses the
> integration altogether**.
> — [Gateway responses for REST APIs](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-gatewayResponse-definition.html)

**④ 拒否コードは変更可能だが、Authorizer の結果は粗い固定（allow/deny/unauthorized/fail → 200/403/401/500）**

> change the default status code (e.g., **from 403 to 404**)
> — [Set up a gateway response（console）](https://docs.aws.amazon.com/apigateway/latest/developerguide/set-up-gateway-response-using-the-console.html)

> `allow` / `deny` / `unauthorized` / `fail` ... produce **200 / 403 / 401 / 500**
> — [Call an API with an API Gateway Lambda authorizer](https://docs.aws.amazon.com/apigateway/latest/developerguide/call-api-with-api-gateway-lambda-authorization.html)
