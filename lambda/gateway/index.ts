/**
 * Thin proxy Lambda — streams authorized requests from AgentCore Runtime
 * back to the client via API Gateway response streaming.
 *
 * Uses awslambda.streamifyResponse so API Gateway can progressively send
 * response bytes as they arrive from AgentCore, reducing time-to-first-byte.
 *
 * After the stream completes, the proxy inspects the buffered payload for a
 * `_tokenUsage` sentinel emitted by the agent handler and writes the token
 * accumulation to DynamoDB in both a JST daily and a JST weekly bucket. The
 * Authorizer reads these accumulations on the next request to enforce the
 * per-user daily and weekly token caps.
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
    return { inputTokens, outputTokens, totalTokens };
  } catch {
    return null;
  }
}

// Atomically adds the token usage onto one bucket row (daily or weekly).
// The row's pk encodes the bucket; `ttlDays` sets how long it survives after
// creation so stale buckets are reaped automatically.
async function addTokenBucket(
  pk: string,
  userId: string,
  usage: TokenUsage,
  ttlDays: number,
): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + ttlDays * 86400;
  await ddbClient.send(new UpdateCommand({
    TableName: THROTTLE_TABLE_NAME,
    Key: { pk },
    UpdateExpression:
      'ADD inputTokens :in_, outputTokens :out_, totalTokens :tot ' +
      'SET userId = if_not_exists(userId, :uid), expiresAt = if_not_exists(expiresAt, :ttl)',
    ExpressionAttributeValues: {
      ':in_': usage.inputTokens,
      ':out_': usage.outputTokens,
      ':tot': usage.totalTokens,
      ':uid': userId,
      ':ttl': ttl,
    },
  }));
}

// Records token usage into both the JST daily and JST weekly buckets. The
// Authorizer reads these on the next request to enforce the daily and weekly
// per-user caps.
async function recordTokenUsage(userId: string, usage: TokenUsage): Promise<void> {
  if (!THROTTLE_TABLE_NAME) return;
  if (usage.totalTokens <= 0) return;

  const dailyKey = `DAILY_TOKENS#${userId}#${jstDateString()}`;
  const weeklyKey = `WEEKLY_TOKENS#${userId}#${jstWeekStartString()}`;

  try {
    await Promise.all([
      addTokenBucket(dailyKey, userId, usage, DAILY_TOKEN_TTL_DAYS),
      addTokenBucket(weeklyKey, userId, usage, WEEKLY_TOKEN_TTL_DAYS),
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
