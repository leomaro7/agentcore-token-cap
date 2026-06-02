/**
 * Thin proxy Lambda — streams authorized requests from AgentCore Runtime
 * back to the client via API Gateway response streaming.
 *
 * Uses awslambda.streamifyResponse so API Gateway can progressively send
 * response bytes as they arrive from AgentCore, reducing time-to-first-byte.
 *
 * After the stream completes, the proxy inspects the buffered payload for a
 * `_tokenUsage` sentinel emitted by the agent handler, converts the tokens into
 * a cost using a per-model price table, and writes both the tokens (for audit)
 * and the cost (micro-USD) to DynamoDB in a JST daily and a JST weekly bucket.
 * The Authorizer reads these on the next request to enforce the per-user daily
 * and weekly cost budgets.
 */

import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { jstDateString, jstWeekStartString } from '../shared/period';

const AGENT_RUNTIME_ARN = process.env.AGENT_RUNTIME_ARN ?? '';
const THROTTLE_TABLE_NAME = process.env.THROTTLE_TABLE_NAME ?? '';
const DAILY_TOKEN_TTL_DAYS = parseInt(process.env.DAILY_TOKEN_TTL_DAYS ?? '7', 10);
const WEEKLY_TOKEN_TTL_DAYS = parseInt(process.env.WEEKLY_TOKEN_TTL_DAYS ?? '14', 10);

const agentCoreClient = new BedrockAgentCoreClient({});
const ddbClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const NULL_DELIMITER = '\x00'.repeat(8);

declare const awslambda: {
  streamifyResponse: (
    handler: (event: any, responseStream: any, context: any) => Promise<void>,
  ) => any;
};

interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Model id emitted by the agent; used to look up the per-token price. */
  model?: string;
}

// Per-model on-demand price in USD per 1,000,000 tokens.
// NOTE: these are seed defaults — verify against current Amazon Bedrock pricing
// and override via the MODEL_PRICING env var (JSON) without changing code.
interface ModelPrice {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
}

// Amazon Bedrock on-demand pricing for the `global.` (cross-region) inference
// profile, ap-northeast-1, verified via the AWS Price List API (2026-05 rates):
// input $0.00036/1K = $0.36/1M, output $0.00301/1K = $3.01/1M.
const DEFAULT_MODEL_PRICING: Record<string, ModelPrice> = {
  'global.amazon.nova-2-lite-v1:0': { inputPerMTokUsd: 0.36, outputPerMTokUsd: 3.01 },
};

function loadPricing(): Record<string, ModelPrice> {
  const raw = process.env.MODEL_PRICING;
  if (!raw) return DEFAULT_MODEL_PRICING;
  try {
    return JSON.parse(raw) as Record<string, ModelPrice>;
  } catch {
    console.log(JSON.stringify({
      level: 'error',
      reason: 'MODEL_PRICING_PARSE_FAILED',
      timestamp: new Date().toISOString(),
    }));
    return DEFAULT_MODEL_PRICING;
  }
}

const MODEL_PRICING = loadPricing();

// Converts token usage into integer micro-USD (1e-6 USD) for its model.
// Since price is USD per 1,000,000 tokens, cost_microUsd = tokens * pricePerMTok.
// Returns null when the model has no price entry (caller logs a warning).
function costMicroUsd(usage: TokenUsage): number | null {
  const price = usage.model ? MODEL_PRICING[usage.model] : undefined;
  if (!price) return null;
  return Math.round(
    usage.inputTokens * price.inputPerMTokUsd +
    usage.outputTokens * price.outputPerMTokUsd,
  );
}

// Extracts the last `_tokenUsage` JSON object emitted by the agent handler.
// The agent yields a sentinel event `{"_tokenUsage": {...}}` at end-of-stream.
// bedrock_agentcore.runtime may wrap yielded events in SSE (`data: {json}\n\n`)
// or concatenate them; the regex below handles both since it locates the
// embedded JSON literal directly.
export function extractTokenUsage(buffer: string): TokenUsage | null {
  const pattern = /"_tokenUsage"\s*:\s*\{[^{}]*\}/g;
  const matches = buffer.match(pattern);
  if (!matches || matches.length === 0) return null;
  const last = matches[matches.length - 1];
  const objStart = last.indexOf('{');
  const objJson = last.slice(objStart);
  try {
    const parsed = JSON.parse(objJson) as Partial<TokenUsage>;
    const inputTokens = Number(parsed.inputTokens ?? 0);
    const outputTokens = Number(parsed.outputTokens ?? 0);
    const totalTokens = Number(parsed.totalTokens ?? inputTokens + outputTokens);
    if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens)) return null;
    const model = typeof parsed.model === 'string' ? parsed.model : undefined;
    return { inputTokens, outputTokens, totalTokens, model };
  } catch {
    return null;
  }
}

// Atomically adds usage (tokens + cost) onto one bucket row (daily or weekly).
// The row's pk encodes the bucket; `ttlDays` sets how long it survives after
// creation so stale buckets are reaped automatically. Cost is stored as integer
// micro-USD (1e-6 USD), which keeps DynamoDB's ADD exact.
async function addUsageBucket(
  pk: string,
  userId: string,
  usage: TokenUsage,
  cost: number,
  ttlDays: number,
): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + ttlDays * 86400;
  await ddbClient.send(new UpdateCommand({
    TableName: THROTTLE_TABLE_NAME,
    Key: { pk },
    UpdateExpression:
      'ADD inputTokens :in_, outputTokens :out_, totalTokens :tot, costMicroUsd :cost ' +
      'SET userId = if_not_exists(userId, :uid), expiresAt = if_not_exists(expiresAt, :ttl)',
    ExpressionAttributeValues: {
      ':in_': usage.inputTokens,
      ':out_': usage.outputTokens,
      ':tot': usage.totalTokens,
      ':cost': cost,
      ':uid': userId,
      ':ttl': ttl,
    },
  }));
}

// Records usage into both the JST daily and JST weekly buckets. Tokens are kept
// for audit; the cost (micro-USD) is what the Authorizer enforces the budget on.
async function recordTokenUsage(userId: string, usage: TokenUsage): Promise<void> {
  if (!THROTTLE_TABLE_NAME) return;
  if (usage.totalTokens <= 0) return;

  const cost = costMicroUsd(usage);
  if (cost === null) {
    // Unknown model → record tokens with cost 0 so it stays visible, but it
    // cannot count against the cost budget. Add a price entry to fix this.
    console.log(JSON.stringify({
      level: 'warn',
      reason: 'PRICING_NOT_FOUND',
      userId,
      model: usage.model ?? null,
      timestamp: new Date().toISOString(),
    }));
  }
  const costToRecord = cost ?? 0;

  const dailyKey = `DAILY_TOKENS#${userId}#${jstDateString()}`;
  const weeklyKey = `WEEKLY_TOKENS#${userId}#${jstWeekStartString()}`;

  try {
    await Promise.all([
      addUsageBucket(dailyKey, userId, usage, costToRecord, DAILY_TOKEN_TTL_DAYS),
      addUsageBucket(weeklyKey, userId, usage, costToRecord, WEEKLY_TOKEN_TTL_DAYS),
    ]);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown DDB error';
    console.log(JSON.stringify({
      level: 'error',
      reason: 'TOKEN_WRITE_FAILED',
      userId,
      error: message,
      timestamp: new Date().toISOString(),
    }));
  }
}

export const handler = awslambda.streamifyResponse(
  async (event: any, responseStream: any): Promise<void> => {
    try {
      const body = event.body ? JSON.parse(event.body) : {};
      const prompt: string | undefined = body.prompt;

      if (!prompt) {
        responseStream.write('{"statusCode": 400}');
        responseStream.write(NULL_DELIMITER);
        responseStream.write(JSON.stringify({ success: false, error: { code: 'BAD_REQUEST', message: 'Missing prompt' } }));
        responseStream.end();
        return;
      }

      const authorizerContext = event.requestContext?.authorizer ?? {};
      const compositeSessionId: string = authorizerContext.compositeSessionId ?? '';
      const userId: string = authorizerContext.userId ?? '';
      if (!compositeSessionId) {
        responseStream.write('{"statusCode": 400}');
        responseStream.write(NULL_DELIMITER);
        responseStream.write(JSON.stringify({ success: false, error: { code: 'BAD_REQUEST', message: 'Missing composite session ID from authorizer' } }));
        responseStream.end();
        return;
      }

      const response = await agentCoreClient.send(new InvokeAgentRuntimeCommand({
        agentRuntimeArn: AGENT_RUNTIME_ARN,
        contentType: 'application/json',
        accept: 'application/json',
        runtimeSessionId: compositeSessionId,
        payload: new TextEncoder().encode(JSON.stringify({ prompt })),
      }));

      responseStream.write(JSON.stringify({ statusCode: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }));
      responseStream.write(NULL_DELIMITER);

      let buffer = '';

      if (response.response) {
        const sdkStream = response.response as any;
        await new Promise<void>((resolve, reject) => {
          sdkStream.on('data', (chunk: Buffer | Uint8Array) => {
            responseStream.write(chunk);
            buffer += Buffer.isBuffer(chunk)
              ? chunk.toString('utf-8')
              : Buffer.from(chunk).toString('utf-8');
          });
          sdkStream.on('end', () => {
            responseStream.end();
            resolve();
          });
          sdkStream.on('error', (err: Error) => {
            responseStream.end();
            reject(err);
          });
        });
      } else {
        responseStream.end();
      }

      const usage = extractTokenUsage(buffer);
      if (usage && userId) {
        await recordTokenUsage(userId, usage);
      } else if (!usage) {
        console.log(JSON.stringify({
          level: 'warn',
          reason: 'TOKEN_USAGE_NOT_FOUND',
          userId,
          timestamp: new Date().toISOString(),
        }));
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.log(JSON.stringify({ error: message, timestamp: new Date().toISOString() }));
      responseStream.write('{"statusCode": 500}');
      responseStream.write(NULL_DELIMITER);
      responseStream.write(JSON.stringify({ success: false, error: { code: 'AGENT_ERROR', message } }));
      responseStream.end();
    }
  },
);
