# Cost Estimation

This document provides approximate monthly cost estimates for the AWS services used by the AgentCore Strands deployment. All estimates assume a low-usage scenario of **100 agent invocations per day** (~3,000/month) in the **us-west-2** region.

> **Note:** Prices are approximate and may vary by region. Always check the linked pricing pages for current rates. Many services include a Free Tier that may reduce or eliminate costs for the first 12 months.

## Services and Pricing Summary

| Service | Pricing Model | Est. Monthly Cost | Pricing Page |
|---------|--------------|-------------------|--------------|
| Bedrock AgentCore Runtime | Per-session + per-minute active time | $5 – $30 | [Bedrock Pricing](https://aws.amazon.com/bedrock/pricing/) |
| Bedrock AgentCore Gateway | Per-request | $1 – $5 | [Bedrock Pricing](https://aws.amazon.com/bedrock/pricing/) |
| Bedrock AgentCore Memory | Per-read/write operation | $1 – $5 | [Bedrock Pricing](https://aws.amazon.com/bedrock/pricing/) |
| Bedrock Model Invocations | Per-token (input + output) | $10 – $50 | [Bedrock Pricing](https://aws.amazon.com/bedrock/pricing/) |
| Amazon Cognito | Per-MAU (monthly active user) | $0 – $1 | [Cognito Pricing](https://aws.amazon.com/cognito/pricing/) |
| AWS Lambda | Per-request + per-GB-second | < $1 | [Lambda Pricing](https://aws.amazon.com/lambda/pricing/) |
| Amazon S3 | Per-GB stored + per-request | < $1 | [S3 Pricing](https://aws.amazon.com/s3/pricing/) |
| AWS Secrets Manager | Per-secret + per-API call | < $1 | [Secrets Manager Pricing](https://aws.amazon.com/secrets-manager/pricing/) |
| SSM Parameter Store | Free (standard parameters) | $0 | [SSM Pricing](https://aws.amazon.com/systems-manager/pricing/) |
| Amazon CloudWatch | Per-GB ingested + metrics + traces | $2 – $10 | [CloudWatch Pricing](https://aws.amazon.com/cloudwatch/pricing/) |

**Estimated total: $20 – $100/month** for 100 invocations/day, depending on conversation length and model choice.

## Per-Service Breakdown

### Bedrock AgentCore Runtime

The Runtime hosts the containerized Strands agent. Pricing is based on session time.

- **Assumptions:** 100 sessions/day, average 2 minutes active per session
- **Estimate:** ~6,000 active minutes/month
- Costs depend on the instance type and active session duration. Check the Bedrock pricing page for current per-minute rates.

### Bedrock AgentCore Gateway

The Gateway routes MCP tool requests to Lambda targets.

- **Assumptions:** 100 invocations/day, ~1–2 tool calls per invocation → ~3,000–6,000 requests/month
- **Estimate:** $1 – $5/month based on per-request pricing

### Bedrock AgentCore Memory

Memory provides short-term and long-term context for the agent.

- **Assumptions:** 100 sessions/day, ~2 memory reads + 1 write per session → ~9,000 operations/month
- **Estimate:** $1 – $5/month based on per-operation pricing

### Bedrock Model Invocations (Claude Sonnet)

The default model is `us.anthropic.claude-sonnet-4-6` (cross-region inference profile). Pricing is per input/output token.

- **Assumptions:** 100 invocations/day, ~2,000 input tokens + ~1,000 output tokens per invocation
- **Monthly tokens:** ~6M input + ~3M output
- **Estimate:** $10 – $50/month depending on actual conversation length
- Longer conversations or multi-turn sessions increase token usage significantly. Switching to a smaller model (e.g., Claude Haiku) reduces costs substantially.

### Amazon Cognito

Cognito provides OAuth 2.0 authentication for the Runtime and Gateway.

- **Assumptions:** Machine-to-machine client credentials flow, minimal MAUs
- **Estimate:** $0 – $1/month (first 50,000 MAUs are free)

### AWS Lambda

The Lambda function handles six file operation tools (create_folder, read_file, write_file, list_files, get_presigned_url, delete_folder).

- **Assumptions:** 3,000–12,000 invocations/month, 256 MB memory, < 1s average duration
- **Estimate:** < $1/month (well within Free Tier of 1M requests/month)

### Amazon S3

S3 stores files for the Gateway Lambda target and system prompts.

- **Assumptions:** < 1 GB stored, ~6,000 PUT/GET requests/month
- **Estimate:** < $1/month

### AWS Secrets Manager

Stores the Cognito client secret.

- **Assumptions:** 1 secret, ~3,000 API calls/month (one per agent session)
- **Estimate:** ~$0.40/month ($0.40/secret + $0.05 per 10,000 API calls)

### SSM Parameter Store

Stores configuration values (model ID, Runtime ARN, Cognito IDs, etc.).

- **Assumptions:** Standard parameters (free tier), ~10 parameters
- **Estimate:** $0/month (standard parameters are free)

### Amazon CloudWatch

CloudWatch collects logs, metrics, and traces via OpenTelemetry.

- **Assumptions:** ~1 GB logs/month, basic metrics, Transaction Search enabled
- **Estimate:** $2 – $10/month depending on log volume and trace sampling rate
- The `observability.samplingPercentage` config controls trace sampling — reducing it lowers costs.

## Cost Optimization Tips

- **Reduce trace sampling:** Set `observability.samplingPercentage` to a lower value (e.g., 10) in `cdk/config.ts` to reduce CloudWatch costs.
- **Use a smaller model:** Switch `runtime.bedrockModelId` to a less expensive model like Claude Haiku for development and testing.
- **Shorten sessions:** Lower `runtime.idleSessionTimeoutSeconds` to reduce active session time.
- **Clean up unused resources:** Use `scripts/destroy.sh` to tear down stacks that are no longer needed.
- **Monitor usage:** Set up CloudWatch billing alarms to get notified when costs exceed a threshold.

## Pricing Page Links

| Service | Pricing Page |
|---------|-------------|
| Amazon Bedrock (Runtime, Gateway, Memory, Models) | https://aws.amazon.com/bedrock/pricing/ |
| Amazon Cognito | https://aws.amazon.com/cognito/pricing/ |
| AWS Lambda | https://aws.amazon.com/lambda/pricing/ |
| Amazon S3 | https://aws.amazon.com/s3/pricing/ |
| AWS Secrets Manager | https://aws.amazon.com/secrets-manager/pricing/ |
| AWS Systems Manager Parameter Store | https://aws.amazon.com/systems-manager/pricing/ |
| Amazon CloudWatch | https://aws.amazon.com/cloudwatch/pricing/ |
