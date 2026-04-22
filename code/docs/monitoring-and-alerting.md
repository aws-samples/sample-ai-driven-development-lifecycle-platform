# Monitoring and Alerting Guide

This document describes the observability infrastructure, how to use it operationally, and how to set up alerts.

## Observability Infrastructure

The CDK stack provisions the following observability components (`cdk/stack.ts`, observability section starting at line 620):

### CloudWatch Log Groups

| Log Group | Source | Retention | Content |
|-----------|--------|-----------|---------|
| `/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent` | Runtime container | 30 days | Agent stdout/stderr, tool calls, errors |
| `/aws/vendedlogs/bedrock-agentcore/runtime/USAGE_LOGS/strands_agent` | Runtime metrics | 30 days | Session counts, active time, resource usage |
| `/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/agentcore-gateway` | Gateway | 30 days | Tool invocation requests/responses |
| `/aws/vendedlogs/bedrock-agentcore/memory/APPLICATION_LOGS/agent_memory` | Memory | 30 days | Memory read/write operations |
| `/aws/lambda/agentcore-file-tools` | Lambda | Default | File operation tool execution |
| `bedrock_model_invocation_loggrp` | Bedrock | 30 days | Model invocation input/output |

Log group names use the resource names from `cdk/config.ts`. If you change `runtime.name`, `gateway.name`, or `memory.name`, the log group names change accordingly.

### Transaction Search (X-Ray)

Enabled by the `TxnSearchSetup` custom resource and `scripts/enable-transaction-search.sh`:

- CloudWatch Logs resource policy grants X-Ray write access to `aws/spans` and `/aws/application-signals/data` log groups
- Trace segment destination set to CloudWatch Logs
- Sampling percentage configurable via `config.observability.samplingPercentage` (default: 100%)

### Bedrock Model Invocation Logging

Configured by the `BedrockLoggingSetup` custom resource:

- CloudWatch log group: `bedrock_model_invocation_loggrp`
- S3 overflow bucket: `bedrock-model-invocation-loggrp-overflow-{account}-{region}`
- Logs text, image, embedding, and video data delivery
- IAM role allows Bedrock to write to CloudWatch

### OpenTelemetry Auto-Instrumentation

The agent container runs with OpenTelemetry instrumentation (`Dockerfile` CMD):

```dockerfile
CMD ["opentelemetry-instrument", "python", "-m", "main_ws"]
```

This automatically instruments HTTP requests, boto3 calls, and other supported libraries, sending traces to X-Ray via the `aws-opentelemetry-distro` package.

## Searching Logs

### Runtime Logs

```bash
# Recent errors
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent" \
  --start-time $(date -v-1H +%s000) \
  --filter-pattern "ERROR"

# Tail in real time
aws logs tail "/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent" --follow

# Search for a specific session
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/runtime/APPLICATION_LOGS/strands_agent" \
  --filter-pattern "session_id_here"
```

### Gateway Logs

```bash
# Tool invocation errors
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/agentcore-gateway" \
  --filter-pattern "error"

# Specific tool calls
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/agentcore-gateway" \
  --filter-pattern "write_file"
```

### Lambda Logs

```bash
# File operation errors
aws logs filter-log-events \
  --log-group-name "/aws/lambda/agentcore-file-tools" \
  --filter-pattern "ERROR"

# S3 access denied
aws logs filter-log-events \
  --log-group-name "/aws/lambda/agentcore-file-tools" \
  --filter-pattern "AccessDenied"
```

### Memory Logs

```bash
aws logs filter-log-events \
  --log-group-name "/aws/vendedlogs/bedrock-agentcore/memory/APPLICATION_LOGS/agent_memory" \
  --filter-pattern "error"
```

## Transaction Search (End-to-End Tracing)

Transaction Search traces requests across Runtime → Gateway → Lambda → S3.

### Using the Console

1. Open [CloudWatch console](https://console.aws.amazon.com/cloudwatch/)
2. Navigate to **X-Ray traces** → **Transaction Search**
3. Filter by time range and service name
4. Click a trace to see the full request flow with latency breakdown

### Verifying Transaction Search Setup

```bash
# Check resource policy
aws logs describe-resource-policies \
  --query "resourcePolicies[?policyName=='AgentCoreTransactionSearchXRayAccess']"

# Check trace destination
aws xray get-trace-segment-destination

# Check sampling rule
aws xray get-indexing-rules
```

If Transaction Search shows no data, re-run the setup:

```bash
bash scripts/enable-transaction-search.sh
```

## Key Metrics to Monitor

### Lambda Metrics (AWS/Lambda namespace)

| Metric | Description | Alert Threshold |
|--------|-------------|-----------------|
| `Invocations` | Number of tool invocations | Baseline monitoring |
| `Errors` | Lambda execution errors | > 5 in 5 minutes |
| `Duration` | Execution time (ms) | > 10,000 ms (approaching 30s timeout) |
| `Throttles` | Throttled invocations | > 0 |
| `ConcurrentExecutions` | Simultaneous executions | Approaching account limit |

### Bedrock Metrics (AWS/Bedrock namespace)

| Metric | Description | Alert Threshold |
|--------|-------------|-----------------|
| `InvocationCount` | Model invocations | Baseline monitoring |
| `InvocationLatency` | Response time (ms) | > 30,000 ms |
| `ThrottlingCount` | Throttled requests | > 0 |
| `InputTokenCount` | Input tokens consumed | Cost monitoring |
| `OutputTokenCount` | Output tokens generated | Cost monitoring |

### S3 Metrics (AWS/S3 namespace)

| Metric | Description | Alert Threshold |
|--------|-------------|-----------------|
| `NumberOfObjects` | Objects in bucket | Growth monitoring |
| `BucketSizeBytes` | Total storage | Cost monitoring |
| `4xxErrors` | Client errors | > 10 in 5 minutes |
| `5xxErrors` | Server errors | > 0 |

### Cognito Metrics

| Metric | Description | Alert Threshold |
|--------|-------------|-----------------|
| `SignInSuccesses` | Successful sign-ins | Baseline monitoring |
| `TokenRefreshSuccesses` | Token refreshes | Baseline monitoring |

## Setting Up Alarms

### Lambda Error Alarm

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "AgentCore-Lambda-Errors" \
  --metric-name Errors \
  --namespace AWS/Lambda \
  --dimensions Name=FunctionName,Value=agentcore-file-tools \
  --statistic Sum \
  --period 300 \
  --threshold 5 \
  --comparison-operator GreaterThanThreshold \
  --evaluation-periods 1 \
  --alarm-actions "arn:aws:sns:REGION:ACCOUNT:your-topic"
```

### Lambda Duration Alarm (Approaching Timeout)

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "AgentCore-Lambda-SlowExecution" \
  --metric-name Duration \
  --namespace AWS/Lambda \
  --dimensions Name=FunctionName,Value=agentcore-file-tools \
  --statistic p99 \
  --period 300 \
  --threshold 25000 \
  --comparison-operator GreaterThanThreshold \
  --evaluation-periods 2 \
  --alarm-actions "arn:aws:sns:REGION:ACCOUNT:your-topic"
```

### Bedrock Throttling Alarm

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "AgentCore-Bedrock-Throttling" \
  --metric-name ThrottlingCount \
  --namespace AWS/Bedrock \
  --statistic Sum \
  --period 300 \
  --threshold 1 \
  --comparison-operator GreaterThanOrEqualToThreshold \
  --evaluation-periods 1 \
  --alarm-actions "arn:aws:sns:REGION:ACCOUNT:your-topic"
```

### Billing Alarm

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name "AgentCore-Monthly-Cost" \
  --metric-name EstimatedCharges \
  --namespace AWS/Billing \
  --dimensions Name=Currency,Value=USD \
  --statistic Maximum \
  --period 86400 \
  --threshold 100 \
  --comparison-operator GreaterThanThreshold \
  --evaluation-periods 1 \
  --alarm-actions "arn:aws:sns:us-east-1:ACCOUNT:your-topic"
```

Note: Billing alarms must be created in `us-east-1`.

## Dashboard Recommendations

Create a CloudWatch dashboard with these widgets:

1. **Lambda Health** — Invocations, Errors, Duration (p50, p99), Throttles
2. **Bedrock Usage** — InvocationCount, InvocationLatency, ThrottlingCount, TokenCounts
3. **S3 Activity** — GetRequests, PutRequests, 4xxErrors, 5xxErrors
4. **Log Insights Query** — Recent errors across all log groups
5. **Transaction Search** — Embedded trace search for the last hour

### Sample Log Insights Query

```
# Top errors in the last hour across Runtime logs
fields @timestamp, @message
| filter @message like /ERROR/
| sort @timestamp desc
| limit 20
```

## Cost Implications

Observability costs scale with usage:

| Component | Cost Driver | Optimization |
|-----------|------------|--------------|
| CloudWatch Logs | GB ingested/month | Reduce log verbosity, shorten retention |
| X-Ray traces | Traces recorded/month | Reduce `observability.samplingPercentage` in `cdk/config.ts` |
| Bedrock invocation logs | GB ingested + S3 storage | Disable if not needed for compliance |
| CloudWatch metrics | Custom metrics count | Use default metrics only |

To reduce trace sampling (e.g., to 10%):

```typescript
// cdk/config.ts
observability: {
  samplingPercentage: 10,
},
```

Redeploy with `bash scripts/deploy.sh` to apply.
