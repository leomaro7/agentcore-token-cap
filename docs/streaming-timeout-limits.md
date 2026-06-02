# ストリーミングのタイムアウトについて

## まず結論（3行）

- いまの **120秒は AWS の限界ではなく、私たちがコードに書いた値**。
- ストリーミングなら **合計で最長15分**まで伸ばせる（コードの2か所を直すだけ）。
- ただし別ルールで **「30秒なにも返さないと切られる」**（無音で切断）。普通のチャットでは当たらない。

> 検証日: 2026-06-02 / リージョン: ap-northeast-1 / REST API ID: w9kfecbpy9

---

## 図でイメージ

```mermaid
flowchart LR
    C[クライアント] --> GW[API Gateway] --> L[Proxy Lambda] --> R[エージェント]
```

この経路に、性質のちがう **3つのタイムアウト**がある。混同しやすいので分けて考える。

| タイムアウト | ひとことで言うと | いまの値 | 上限 |
|---|---|---|---|
| ① 合計時間 | 始まりから終わりまでの全体の制限時間 | 120秒 | **15分** |
| ② 無音切断（アイドル） | 「◯秒だんまり」で切られる | **30秒** | （固定。緩和は後述）|
| ③ Lambda の実行時間 | 裏方の Lambda が動ける時間 | 120秒 | **15分（900秒）** |

---

## ① 合計時間：120秒 →（最大）15分

- いま：`lib/agentcore-security-stack.ts` の2か所で **120秒**に設定している
  - `:283` … Lambda 側　`:342` … API Gateway 側
- AWS の上限：**15分**
- 伸ばしたい → この2か所を `900秒 / 900000` に直して再デプロイするだけ

※ 昔は「API Gateway = 最大29秒」という壁があったが、**ストリーミングを使うとこの壁は外れる**。
（実際このアカウントの29秒設定はそのままだが、120秒で動いている）

---

## ② 無音切断（アイドル）：30秒

ここが一番まちがえやすいポイント。

- これは「合計時間」ではなく、**「何も送らずに黙っている時間」** を測っている。
- **1バイトでも送るたびにリセット**される。だからトークンが流れ続けるチャット応答では当たらない。
- いまのこの API は **EDGE タイプ**なので無音の許容は **30秒**。

```mermaid
flowchart TD
    W["何か送る（トークンなど）"] --> R["タイマーを0に戻す"]
    R --> Q{"次に送るまで<br/>30秒空いた?"}
    Q -->|空いてない| OK["接続キープ（合計15分まで）"]
    Q -->|30秒だんまり| CUT["接続を切断"]
```

| こういうとき | どうなる |
|---|---|
| トークンが次々流れる普通の応答 | ✅ 切れない |
| 最初の返事までに30秒以上かかる | ❌ 切れる |
| 裏でツールが30秒以上、無言で動く | ❌ 切れる |

緩めたいときの選択肢：
- API を **EDGE → Regional** にする → 無音の許容が **5分**に伸びる
- または、20秒おきに「処理中…」のような無害なデータを送り続ける（キープアライブ）

なお、**接続が切れても Lambda は実行を続けることがある**（公式の表現は "might continue to execute"）。
その場合は最後まで走り切り、トークン記録の DynamoDB 書き込みも実行される。切れるのは「画面への応答」だけ。

---

## ③ Lambda の実行時間：120秒 →（最大）900秒

- いま：`lib/agentcore-security-stack.ts:283` で **120秒**
- AWS の上限：**15分（900秒）**
- ①の合計時間を伸ばすなら、この Lambda 側もセットで伸ばす必要がある

---

## 変えたいとき（やることだけ）

| やりたいこと | 直す場所 |
|---|---|
| 合計を15分まで伸ばす | `:283`（Lambda）と `:342`（API GW）を `900秒 / 900000` に |
| 30秒の無音切断を5分に緩める | API を EDGE → Regional に変更 |

どちらも不要なら、いまの120秒のままで問題ない。

---

## 参考：AWS 公式の原文

すべて [API Gateway 開発者ガイド](https://docs.aws.amazon.com/apigateway/latest/developerguide/response-transfer-mode.html) と
[AWS Compute Blog（2025-11-19）](https://aws.amazon.com/blogs/compute/building-responsive-apis-with-amazon-api-gateway-response-streaming/) より。

- 合計15分：「You can stream your response for **up to 15 minutes**.」
- 無音切断：「idle timeouts. For Regional or private endpoints, **5 minutes**. For edge-optimized endpoints, **30 seconds**.」
- 29秒の壁を超える：「Exceed API Gateway's 29 second timeout limit **without requesting an integration timeout limit increase**.」
- 切れても Lambda は動く：「the connection ... is closed due to timeout, **the Lambda function might continue to execute**.」

### おまけ：そもそもストリーミングに必要な3点

「`STREAM` にすれば Lambda がストリーム対応になる」わけではない。次の3つが揃って初めて動く。

番号は上流（API Gateway）→下流（Lambda）の流れの順。

```mermaid
flowchart LR
    subgraph S1["① API Gateway 側のスイッチ"]
        GW["API Gateway"]
        M1["ResponseTransferMode = 'STREAM'<br/>= バッファせず流せ"]
    end

    subgraph S3["③ Lambda 側の対応"]
        L["Proxy Lambda"]
        M3["awslambda.streamifyResponse(...)<br/>= 流せる関数にする"]
    end

    GW -->|"② response-streaming-invocations<br/>= InvokeWithResponseStream で呼ぶ"| L
```

| # | 必要なこと | ひとことで | 実装の場所 |
|---|---|---|---|
| ① | API Gateway を STREAM に | 「流せ」と言うスイッチ | `lib/agentcore-security-stack.ts:341` |
| ② | ストリーム用の呼び出し方 | API GW が `InvokeWithResponseStream` で呼ぶ | `lib/agentcore-security-stack.ts:338-339` |
| ③ | Lambda がストリーム対応 | 流せる関数にする（本体） | `lambda/gateway/index.ts:122` |

ありがちな誤解：**① の `STREAM` だけでは動かない**。それは API Gateway 側のスイッチにすぎず、
Lambda を実際に「流せる関数」にするのは **③ の `streamifyResponse`**。両者を **② の呼び出し方**でつなぐ。
