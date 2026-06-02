"""
Strands Agents agent for the AgentCore Runtime Security Sample.

This agent is deployed to Amazon Bedrock AgentCore Runtime and serves as
the backend for the security reference architecture. It demonstrates that
the full auth chain works end-to-end — from Cognito JWT through Lambda
Authorizer session binding to actual agent invocation.

The handler uses async streaming so AgentCore can progressively send
response chunks back to the proxy Lambda and API Gateway.
"""

import os
import logging

from bedrock_agentcore.runtime import BedrockAgentCoreApp

logger = logging.getLogger(__name__)
app = BedrockAgentCoreApp()

# The model in use. Emitted in the `_tokenUsage` sentinel so the proxy Lambda
# can look up the correct per-token price and convert usage into a cost.
MODEL_ID = os.environ.get("MODEL_ID", "global.amazon.nova-2-lite-v1:0")

_agent = None


def _get_agent():
    global _agent
    if _agent is None:
        logger.info("Initializing strands agent...")
        from strands import Agent
        from strands.models.bedrock import BedrockModel

        guardrail_config = {}
        guardrail_id = os.environ.get("GUARDRAIL_ID")
        guardrail_version = os.environ.get("GUARDRAIL_VERSION")
        if guardrail_id and guardrail_version:
            guardrail_config = {
                "guardrail_id": guardrail_id,
                "guardrail_version": guardrail_version,
                "guardrail_trace": "enabled",
            }
            logger.info("Guardrail enabled: %s v%s", guardrail_id, guardrail_version)

        model = BedrockModel(
            model_id=MODEL_ID,
            region_name=os.environ.get("AWS_REGION", "us-west-2"),
            max_tokens=4096,
            **guardrail_config,
        )
        _agent = Agent(
            model=model,
            system_prompt=(
                "You are a helpful assistant deployed on Amazon Bedrock AgentCore Runtime. "
                "You are part of a security reference architecture that demonstrates "
                "defense-in-depth security controls including session binding, "
                "VPC isolation, and access control. "
                "Answer questions concisely and helpfully."
            ),
            callback_handler=None,
        )
        logger.info("Agent initialized successfully")
    return _agent


def _extract_usage(event):
    """Return {'inputTokens': N, 'outputTokens': N} from a Strands stream event,
    or None when the event does not carry Bedrock Converse usage metadata.

    Strands surfaces Bedrock Converse Stream events under either the top-level
    `metadata` key or nested under `event.metadata`, depending on framework
    version. We probe both shapes.
    """
    if not isinstance(event, dict):
        return None
    candidates = []
    if isinstance(event.get("metadata"), dict):
        candidates.append(event["metadata"])
    inner = event.get("event")
    if isinstance(inner, dict) and isinstance(inner.get("metadata"), dict):
        candidates.append(inner["metadata"])
    for meta in candidates:
        usage = meta.get("usage")
        if isinstance(usage, dict):
            return {
                "inputTokens": int(usage.get("inputTokens", 0) or 0),
                "outputTokens": int(usage.get("outputTokens", 0) or 0),
            }
    return None


@app.entrypoint
async def handler(event, context):
    """AgentCore Runtime entry point with streaming support.

    After the agent finishes, emits a final `_tokenUsage` sentinel event (with the
    model id, so cost can be computed downstream) so the proxy Lambda can record
    per-user cost in DynamoDB. The Authorizer reads that accumulation on the next
    request to enforce the per-user daily and weekly cost budgets.
    """
    logger.info("Handler invoked with event: %s", event)
    input_tokens_total = 0
    output_tokens_total = 0
    try:
        prompt = event.get("prompt", "Hello!")
        agent = _get_agent()
        agent_stream = agent.stream_async(prompt)

        async for ev in agent_stream:
            usage = _extract_usage(ev)
            if usage:
                input_tokens_total += usage["inputTokens"]
                output_tokens_total += usage["outputTokens"]
            yield ev
    except Exception as e:
        logger.exception("Handler failed: %s", e)
        yield {"error": str(e)}
    finally:
        total_tokens = input_tokens_total + output_tokens_total
        logger.info(
            "Token usage — input=%s output=%s total=%s",
            input_tokens_total, output_tokens_total, total_tokens,
        )
        yield {
            "_tokenUsage": {
                "inputTokens": input_tokens_total,
                "outputTokens": output_tokens_total,
                "totalTokens": total_tokens,
                "model": MODEL_ID,
            }
        }


if __name__ == "__main__":
    app.run()
