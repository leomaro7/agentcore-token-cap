/**
 * Tests for the throttle + token-cap DynamoDB architecture:
 * - Authorizer validates JWTs, derives composite session IDs, applies session
 *   throttling, and rejects requests that would exceed the daily token cap.
 * - Gateway Lambda is a thin proxy that additionally writes per-user token
 *   accumulation to DynamoDB after each AgentCore call (write-only; never
 *   performs session lookups).
 * - DynamoDB table holds per-user / per-session counters plus DAILY_TOKENS
 *   accumulation rows.
 */

// The Lambda runtime injects `awslambda` as a global at execution time; the
// gateway module evaluates `awslambda.streamifyResponse(...)` at import time,
// so the stub must be installed before any code that transitively requires
// the gateway module.
(globalThis as { awslambda?: unknown }).awslambda = {
  streamifyResponse: (fn: unknown) => fn,
};

import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as fs from 'fs';
import * as path from 'path';
import { AgentCoreSecurityStack } from '../lib/agentcore-security-stack';

describe('Gateway Lambda must remain a thin proxy (no session checks)', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new AgentCoreSecurityStack(app, 'TestStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
  });

  test('Proxy Lambda must NOT carry the legacy SESSIONS_TABLE_NAME env var', () => {
    const lambdas = template.findResources('AWS::Lambda::Function');
    const proxyKeys = Object.keys(lambdas).filter((key) =>
      key.toLowerCase().includes('proxyfn'),
    );
    expect(proxyKeys.length).toBeGreaterThan(0);

    for (const key of proxyKeys) {
      const envVars = lambdas[key]?.Properties?.Environment?.Variables ?? {};
      expect(envVars).not.toHaveProperty('SESSIONS_TABLE_NAME');
      // THROTTLE_TABLE_NAME is allowed — Proxy writes daily token usage.
      expect(envVars).toHaveProperty('THROTTLE_TABLE_NAME');
    }
  });

  test('Gateway Lambda source must NOT read session/user rows', () => {
    // Reading the cost buckets (DAILY_TOKENS/WEEKLY_TOKENS) via GetCommand is
    // allowed — that is the cost-budget gate. Reading session-ownership rows
    // (USER# / INVOCATIONS#), or scanning/querying, would be session logic and
    // is forbidden in the thin proxy.
    const gatewayFile = path.join(__dirname, '..', 'lambda', 'gateway', 'index.ts');
    const content = fs.readFileSync(gatewayFile, 'utf-8');
    expect(content).not.toMatch(/USER#/);
    expect(content).not.toMatch(/INVOCATIONS#/);
    expect(content).not.toMatch(/QueryCommand/);
    expect(content).not.toMatch(/ScanCommand/);
  });

  test('Gateway Lambda source must NOT have session validation logic', () => {
    const gatewayFile = path.join(__dirname, '..', 'lambda', 'gateway', 'index.ts');
    const content = fs.readFileSync(gatewayFile, 'utf-8');
    expect(content).not.toMatch(/SESSION_NOT_FOUND/);
    expect(content).not.toMatch(/SESSION_INACTIVE/);
    expect(content).not.toMatch(/getSession/);
  });

  test('Authorizer source should NOT perform DynamoDB session binding lookup', () => {
    const authFile = path.join(__dirname, '..', 'lambda', 'authorizer', 'index.ts');
    const content = fs.readFileSync(authFile, 'utf-8');
    // These legacy code paths belonged to the session-binding check that has
    // been superseded by the composite hash.
    expect(content).not.toMatch(/SessionRecord/);
    expect(content).not.toMatch(/verifySessionBinding/);
    expect(content).not.toMatch(/SESSION_BINDING_MISMATCH/);
    expect(content).not.toMatch(/session\.ownerId/);
  });

  test('Shared types should NOT export SessionRecord', () => {
    const typesFile = path.join(__dirname, '..', 'lambda', 'shared', 'types.ts');
    const content = fs.readFileSync(typesFile, 'utf-8');
    expect(content).not.toMatch(/export\s+interface\s+SessionRecord/);
    expect(content).not.toMatch(/export\s+interface\s+InvokeRequest/);
    expect(content).not.toMatch(/export\s+interface\s+InvokeResponse/);
  });
});

describe('Preservation: Resources that must survive the refactor', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new AgentCoreSecurityStack(app, 'PreservationTestStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
  });

  test('Lambda Authorizer exists with NODEJS_20_X runtime and env vars', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Environment: {
        Variables: Match.objectLike({
          THROTTLE_TABLE_NAME: Match.anyValue(),
          COGNITO_ISSUER: Match.anyValue(),
          MAX_SESSIONS_PER_USER: Match.anyValue(),
          MAX_INVOCATIONS_PER_SESSION: Match.anyValue(),
          SESSION_TTL_HOURS: Match.anyValue(),
        }),
      },
    });
  });

  test('REQUEST-type Lambda Authorizer is attached to the API', () => {
    template.hasResourceProperties('AWS::ApiGateway::Authorizer', {
      Type: 'REQUEST',
    });
  });

  test('VPC exists with no IGW and no NAT', () => {
    template.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: '10.0.0.0/16' });
    expect(Object.keys(template.findResources('AWS::EC2::NatGateway'))).toHaveLength(0);
    expect(Object.keys(template.findResources('AWS::EC2::InternetGateway'))).toHaveLength(0);
  });

  test('VPC endpoints exist: DynamoDB, CloudWatch, Lambda, Bedrock AgentCore', () => {
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      ServiceName: Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([Match.stringLikeRegexp('dynamodb')])]) }),
      VpcEndpointType: 'Gateway',
    });
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', { ServiceName: Match.stringLikeRegexp('logs'), VpcEndpointType: 'Interface' });
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', { ServiceName: Match.stringLikeRegexp('lambda'), VpcEndpointType: 'Interface' });
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', { ServiceName: Match.stringLikeRegexp('bedrock-agentcore'), VpcEndpointType: 'Interface' });
  });

  test('CloudWatch INVALID_JWT metric filter and alarm exist', () => {
    template.hasResourceProperties('AWS::Logs::MetricFilter', { FilterPattern: 'INVALID_JWT' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { Threshold: 5 });
  });

  test('Cognito UserPool and UserPoolClient exist', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', { UserPoolName: 'agentcore-security-users' });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', { ClientName: 'agentcore-security-client' });
  });

  test('DynamoDB throttle table exists with `pk` partition key and TTL', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: Match.arrayWith([Match.objectLike({ AttributeName: 'pk', KeyType: 'HASH' })]),
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    });
  });

  test('CfnOutputs exist', () => {
    const outputKeys = Object.keys(template.findOutputs('*'));
    expect(outputKeys).toEqual(expect.arrayContaining([
      expect.stringContaining('ApiUrl'),
      expect.stringContaining('UserPoolId'),
      expect.stringContaining('UserPoolClientId'),
      expect.stringContaining('ThrottleTableName'),
      expect.stringContaining('Region'),
      expect.stringContaining('VpcId'),
      expect.stringContaining('AgentRuntimeArn'),
    ]));
  });

  test('Shared types preserved', () => {
    const typesFile = path.join(__dirname, '..', 'lambda', 'shared', 'types.ts');
    const content = fs.readFileSync(typesFile, 'utf-8');
    expect(content).toMatch(/export\s+interface\s+JWTClaims/);
    expect(content).toMatch(/export\s+interface\s+AuthorizerEvent/);
    expect(content).toMatch(/export\s+interface\s+AuthorizerResponse/);
    expect(content).toMatch(/export\s+interface\s+ThrottleRecord/);
  });
});

describe('Cost budget (daily + weekly)', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new AgentCoreSecurityStack(app, 'TokenCapTestStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
  });

  test('Proxy Lambda exposes cost budget, TTL and MODEL_PRICING env vars', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          AGENT_RUNTIME_ARN: Match.anyValue(),
          THROTTLE_TABLE_NAME: Match.anyValue(),
          DAILY_TOKEN_TTL_DAYS: Match.anyValue(),
          WEEKLY_TOKEN_TTL_DAYS: Match.anyValue(),
          MODEL_PRICING: Match.anyValue(),
          MAX_DAILY_COST_USD: Match.anyValue(),
          MAX_WEEKLY_COST_USD: Match.anyValue(),
        }),
      },
    });
  });

  test('Authorizer no longer enforces the cost budget (moved to the proxy)', () => {
    const authFile = path.join(__dirname, '..', 'lambda', 'authorizer', 'index.ts');
    const content = fs.readFileSync(authFile, 'utf-8');
    expect(content).not.toMatch(/COST_LIMIT_EXCEEDED/);
    expect(content).not.toMatch(/MAX_DAILY_COST/);
  });

  test('Proxy enforces the cost budget and returns a structured 429', () => {
    const gatewayFile = path.join(__dirname, '..', 'lambda', 'gateway', 'index.ts');
    const content = fs.readFileSync(gatewayFile, 'utf-8');
    expect(content).toMatch(/DAILY_TOKENS#/);
    expect(content).toMatch(/WEEKLY_TOKENS#/);
    expect(content).toMatch(/COST_LIMIT_EXCEEDED/);
    expect(content).toMatch(/statusCode: 429/);
    expect(content).toMatch(/resetsAt/);
    expect(content).toMatch(/Retry-After/);
  });

  test('Proxy source records tokens and cost via UpdateCommand ADD', () => {
    const gatewayFile = path.join(__dirname, '..', 'lambda', 'gateway', 'index.ts');
    const content = fs.readFileSync(gatewayFile, 'utf-8');
    expect(content).toMatch(/DAILY_TOKENS#/);
    expect(content).toMatch(/WEEKLY_TOKENS#/);
    expect(content).toMatch(/costMicroUsd/);
    expect(content).toMatch(/UpdateCommand/);
    expect(content).toMatch(/extractTokenUsage/);
  });

  test('Agent handler emits _tokenUsage sentinel including the model id', () => {
    const handlerFile = path.join(__dirname, '..', 'agent', 'handler.py');
    const content = fs.readFileSync(handlerFile, 'utf-8');
    expect(content).toMatch(/_tokenUsage/);
    expect(content).toMatch(/inputTokens/);
    expect(content).toMatch(/outputTokens/);
    expect(content).toMatch(/"model": MODEL_ID/);
  });
});

describe('extractTokenUsage parser', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { extractTokenUsage } = require('../lambda/gateway');

  test('extracts the last _tokenUsage object from an SSE-style buffer', () => {
    const buffer = [
      'data: {"event": {"messageStart": {"role": "assistant"}}}',
      'data: {"event": {"contentBlockDelta": {"delta": {"text": "Hi"}}}}',
      'data: {"_tokenUsage": {"inputTokens": 42, "outputTokens": 17, "totalTokens": 59}}',
    ].join('\n\n');
    expect(extractTokenUsage(buffer)).toEqual({
      inputTokens: 42,
      outputTokens: 17,
      totalTokens: 59,
    });
  });

  test('extracts the model id when present in the sentinel', () => {
    const buffer = 'data: {"_tokenUsage": {"inputTokens": 42, "outputTokens": 17, "totalTokens": 59, "model": "global.amazon.nova-2-lite-v1:0"}}';
    expect(extractTokenUsage(buffer)).toEqual({
      inputTokens: 42,
      outputTokens: 17,
      totalTokens: 59,
      model: 'global.amazon.nova-2-lite-v1:0',
    });
  });

  test('returns null when sentinel is absent', () => {
    expect(extractTokenUsage('data: {"event": {}}')).toBeNull();
  });

  test('falls back to inputTokens + outputTokens when totalTokens is missing', () => {
    const buffer = 'data: {"_tokenUsage": {"inputTokens": 10, "outputTokens": 5}}';
    expect(extractTokenUsage(buffer)).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });
});

describe('JST period helpers', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { jstDateString, jstWeekStartString, jstNextDailyResetIso, jstNextWeeklyResetIso } = require('../lambda/shared/period');

  const at = (iso: string) => new Date(iso).getTime();

  test('jstDateString rolls the day over at JST 00:00 (UTC 15:00)', () => {
    // 2026-06-02T14:59:59Z is still 2026-06-02 23:59 JST.
    expect(jstDateString(at('2026-06-02T14:59:59Z'))).toBe('2026-06-02');
    // 2026-06-02T15:00:00Z is 2026-06-03 00:00 JST — next day.
    expect(jstDateString(at('2026-06-02T15:00:00Z'))).toBe('2026-06-03');
  });

  test('jstWeekStartString returns the Monday of the current JST week', () => {
    // 2026-06-02 is a Tuesday (JST) → week start Monday 2026-06-01.
    expect(jstWeekStartString(at('2026-06-02T03:00:00Z'))).toBe('2026-06-01');
    // 2026-06-07 is a Sunday (JST) → same week, still Monday 2026-06-01.
    expect(jstWeekStartString(at('2026-06-07T03:00:00Z'))).toBe('2026-06-01');
    // 2026-06-08 is the next Monday (JST) → new week start 2026-06-08.
    expect(jstWeekStartString(at('2026-06-08T03:00:00Z'))).toBe('2026-06-08');
  });

  test('jstWeekStartString respects the JST Monday 00:00 boundary', () => {
    // 2026-06-07T14:59:59Z is Sunday 23:59 JST → previous week (Mon 2026-06-01).
    expect(jstWeekStartString(at('2026-06-07T14:59:59Z'))).toBe('2026-06-01');
    // 2026-06-07T15:00:00Z is Monday 00:00 JST → new week (Mon 2026-06-08).
    expect(jstWeekStartString(at('2026-06-07T15:00:00Z'))).toBe('2026-06-08');
  });

  test('jstNextDailyResetIso is tomorrow JST 00:00 (+09:00)', () => {
    // 2026-06-02 23:00 JST → next reset 2026-06-03 00:00 JST.
    expect(jstNextDailyResetIso(at('2026-06-02T14:00:00Z'))).toBe('2026-06-03T00:00:00+09:00');
    // Just after JST midnight (2026-06-03 00:30 JST) → next reset 2026-06-04.
    expect(jstNextDailyResetIso(at('2026-06-02T15:30:00Z'))).toBe('2026-06-04T00:00:00+09:00');
  });

  test('jstNextWeeklyResetIso is next Monday JST 00:00 (+09:00)', () => {
    // Tuesday 2026-06-02 (JST) → next Monday 2026-06-08.
    expect(jstNextWeeklyResetIso(at('2026-06-02T03:00:00Z'))).toBe('2026-06-08T00:00:00+09:00');
    // Sunday 2026-06-07 23:00 JST → next Monday 2026-06-08.
    expect(jstNextWeeklyResetIso(at('2026-06-07T14:00:00Z'))).toBe('2026-06-08T00:00:00+09:00');
    // Monday 2026-06-08 00:30 JST → next Monday 2026-06-15.
    expect(jstNextWeeklyResetIso(at('2026-06-07T15:30:00Z'))).toBe('2026-06-15T00:00:00+09:00');
  });
});
