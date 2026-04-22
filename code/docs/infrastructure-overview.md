# Infrastructure Overview

This document describes every infrastructure component provisioned by the CDK stack (`cdk/stack.ts`), its purpose, dependencies, and key configuration.

## Component Groups

### Identity & Authentication

- **Cognito User Pool** (`cdk/stack.ts`, line 51–68)
  - What: Amazon Cognito User Pool with email sign-in and self-signup enabled.
  - Purpose: Provides OAuth 2.0 identity for both machine-to-machine (Runtime ↔ Gateway) and browser-based (SPA ↔ Runtime) authentication.
  - Key config: Auto-confirm Lambda trigger skips email verification for dev/demo. Sign-in is case-insensitive.
  - Dependencies: None (root resource).

- **Cognito Resource Server** (`cdk/stack.ts`, line 71–78)
  - What: OAuth 2.0 resource server with `agentcore/gateway` scope.
  - Purpose: Defines the OAuth scope that the Gateway uses to authorize tool invocations.
  - Dependencies: User Pool.

- **Cognito App Client (Client Credentials)** (`cdk/stack.ts`, line 84–93)
  - What: OAuth app client with `client_credentials` flow and a generated secret.
  - Purpose: Machine-to-machine auth — the Runtime uses this client to obtain tokens for Gateway communication.
  - Dependencies: User Pool, Resource Server.

- **Cognito PKCE Client** (`cdk/stack.ts`, line 96–101)
  - What: OAuth app client with no secret, SRP auth flow, and authorization code grant.
  - Purpose: Browser-based auth — the React SPA uses this client for user sign-in via PKCE.
  - Key config: Callback URLs are set dynamically to the CloudFront domain via L1 escape hatch (line 540–546).
  - Dependencies: User Pool, CloudFront Distribution (for callback URLs).

- **Cognito Domain** (`cdk/stack.ts`, line 104–109)
  - What: Cognito-hosted domain prefix for the OAuth2 token endpoint.
  - Purpose: Provides the `/oauth2/token` endpoint URL used by the Runtime and test scripts.
  - Dependencies: User Pool.

- **Cognito Groups** (`cdk/stack.ts`, line 549–561)
  - What: Six Cognito user groups representing SDLC roles (requirements-analyst, system-architect, software-developer, qa-engineer, devops-engineer, maintenance-specialist).
  - Purpose: Role-based access control for the frontend. Users select a role at sign-up.
  - Dependencies: User Pool.

- **Secrets Manager Secret** (`cdk/stack.ts`, line 112–116)
  - What: A Secrets Manager secret storing the Cognito app client secret.
  - Purpose: The Runtime reads this secret at startup to authenticate with the Gateway via OAuth.
  - Dependencies: Cognito App Client.

### Storage

- **S3 Files Bucket** (`cdk/stack.ts`, line 122–128)
  - What: An S3 bucket with block-all-public-access and configurable removal policy.
  - Purpose: Serves three roles: (1) file storage for Gateway Lambda tools, (2) system prompt storage for the Runtime, (3) SPA static hosting under the `/web` prefix.
  - Key config: Bucket name = `{bucketNamePrefix}-{account}-{region}`. CORS enabled for presigned URL access from the browser. Removal policy is `DESTROY` in dev, `RETAIN` in prod.
  - Dependencies: None.

- **S3 Bedrock Log Bucket** (`cdk/stack.ts`, line 870–876)
  - What: An S3 bucket for Bedrock model invocation log overflow.
  - Purpose: Stores large model invocation data that exceeds CloudWatch Logs limits.
  - Key config: `RETAIN` removal policy (survives stack deletion). Bucket policy allows `bedrock.amazonaws.com` to write.
  - Dependencies: None.

### Compute

- **Lambda Function (File Operations)** (`cdk/stack.ts`, line 133–145)
  - What: Python 3.12 Lambda function at `code/agentcore-gateway/lambda-tools/handler.py`.
  - Purpose: Implements seven file operation tools dispatched by the Gateway: `create_folder`, `read_file`, `write_file`, `list_files`, `get_presigned_url`, `delete_folder`, `demo_context`.
  - Structure: Modular layout with `shared.py` (S3 client, env vars, response helpers) and a `tools/` package (one file per tool function).
  - Key config: 256 MB memory, 30s timeout, `BUCKET_NAME` env var (required), `ARTIFACTS_BUCKET` and `REQUIREMENTS_FOLDER` env vars (optional, for `demo_context`). Has read/write/delete grants on the Files Bucket.
  - Dependencies: S3 Files Bucket.

- **Auto-Confirm Lambda** (`cdk/stack.ts`, line 48–58)
  - What: Inline Node.js 20.x Lambda function.
  - Purpose: Cognito pre-signup trigger that auto-confirms users and auto-verifies email. Simplifies dev/demo onboarding.
  - Dependencies: None.

### AI/ML — AgentCore

- **AgentCore Memory** (`cdk/stack.ts`, line 168–177)
  - What: Bedrock AgentCore Memory resource with summarization and semantic strategies.
  - Purpose: Provides short-term (STM) and long-term (LTM) memory for agent conversation context. Strategies are configurable via `config.memory.strategies`.
  - Key config: 90-day expiration, strategies = `["summarization", "semantic"]`.
  - Dependencies: None (created before Gateway to avoid rollback conflicts).

- **AgentCore Gateway** (`cdk/stack.ts`, line 183–205)
  - What: Bedrock AgentCore Gateway with MCP protocol and Cognito authorization.
  - Purpose: Routes tool invocations from the agent to Lambda targets using the MCP protocol. Supports semantic search for tool discovery.
  - Key config: MCP protocol version `2025-03-26`, semantic search enabled, Cognito authorizer.
  - Dependencies: Memory (explicit dependency to avoid rollback issues), User Pool, App Client.

- **Gateway Lambda Target** (`cdk/stack.ts`, line 212–290)
  - What: Lambda target registration on the Gateway with a seven-tool schema.
  - Purpose: Registers the file operations Lambda as a Gateway target so the agent can discover and invoke file tools via MCP.
  - Key config: Target name = `file-operations`, IAM role credential provider.
  - Dependencies: Gateway, Lambda Function.

- **AgentCore Runtime** (`cdk/stack.ts`, line 410–447)
  - What: Bedrock AgentCore Runtime hosting a Docker container built from `code/agentcore-runtime/icode-agent/`.
  - Purpose: Runs the Strands multi-agent system. Accepts WebSocket connections, executes the SDLC graph, invokes Bedrock models, calls Gateway tools, and persists state.
  - Key config: Public network (configurable to VPC), Cognito auth with both App Client and PKCE Client, 10 environment variables injected.
  - Dependencies: Gateway, Memory, Cognito (User Pool + both clients), Secrets Manager, S3 Files Bucket.

### Networking & CDN

- **CloudFront Distribution** (`cdk/stack.ts`, line 510–530)
  - What: CloudFront distribution with S3 Origin Access Control.
  - Purpose: Serves the React SPA from the `/web` prefix in the Files Bucket. Handles SPA routing by returning `index.html` for 403/404 errors.
  - Key config: HTTPS redirect, OAC for S3 access, error responses mapped to `index.html`.
  - Dependencies: S3 Files Bucket.

- **SPA Deployment** (`cdk/stack.ts`, line 585–600)
  - What: `BucketDeployment` construct that uploads the built SPA + a generated `config.json` to S3.
  - Purpose: Deploys the frontend and injects runtime configuration (Cognito IDs, Runtime ARN, etc.) as a JSON file the SPA loads at startup.
  - Key config: Destination prefix = `web`, CloudFront invalidation on deploy.
  - Dependencies: CloudFront Distribution, S3 Files Bucket, all Cognito resources, Runtime.

### Configuration

- **SSM Parameter Store** (`cdk/stack.ts`, lines 296–350, 480, 570–580)
  - What: Nine SSM StringParameters under the `/agentcore/` prefix.
  - Purpose: Centralized configuration store. Scripts (`get-params.sh`, `test-invoke.sh`) and the Runtime read these values.
  - Parameters stored:
    - `bedrock/model-id` — Bedrock model identifier
    - `cognito/user-pool-id` — Cognito User Pool ID
    - `cognito/client-id` — Cognito app client ID
    - `cognito/token-endpoint` — OAuth2 token endpoint URL
    - `cognito/pkce-client-id` — PKCE client ID for browser auth
    - `memory/id` — AgentCore Memory resource ID
    - `gateway/endpoint` — Gateway MCP endpoint URL
    - `gateway/scope` — OAuth scope (`agentcore/gateway`)
    - `runtime/arn` — AgentCore Runtime ARN
    - `cloudfront/domain` — CloudFront distribution domain
  - Dependencies: All resources whose IDs/ARNs are stored.

### Observability

- **Transaction Search Setup** (`cdk/stack.ts`, lines 620–700)
  - What: Custom resource (Lambda-backed) that enables CloudWatch Transaction Search.
  - Purpose: Configures X-Ray trace segment destination to CloudWatch Logs and sets the sampling percentage. Idempotent — safe for repeated deploys.
  - Dependencies: None (account-level configuration).

- **Runtime Log Groups + Delivery** (`cdk/stack.ts`, lines 805–830)
  - What: Two CloudWatch Log Groups (`APPLICATION_LOGS` and `USAGE_LOGS`) with vended-log delivery pipelines.
  - Purpose: Captures Runtime application logs and usage metrics.
  - Key config: 1-month retention, `DESTROY` removal policy.
  - Dependencies: Runtime.

- **Gateway Log Group + Delivery** (`cdk/stack.ts`, lines 835–850)
  - What: CloudWatch Log Group for Gateway `APPLICATION_LOGS`.
  - Purpose: Captures Gateway request/response logs for debugging tool invocations.
  - Dependencies: Gateway.

- **Memory Log Group + Delivery** (`cdk/stack.ts`, lines 855–865)
  - What: CloudWatch Log Group for Memory `APPLICATION_LOGS`.
  - Purpose: Captures Memory read/write operation logs.
  - Dependencies: Memory.

- **Bedrock Model Invocation Logging** (`cdk/stack.ts`, lines 870–990)
  - What: Custom resource that configures Bedrock model invocation logging to CloudWatch + S3.
  - Purpose: Logs all Bedrock model invocations (text, image, embedding, video) for auditing and debugging.
  - Key config: IAM role for Bedrock → CloudWatch, S3 bucket for large data overflow.
  - Dependencies: S3 Bedrock Log Bucket, IAM Role.

- **Log Delivery Pipeline** (`cdk/stack.ts`, lines 1000–1120)
  - What: Reusable Lambda-backed custom resource that creates vended-log delivery (PutDeliverySource → PutDeliveryDestination → CreateDelivery).
  - Purpose: Connects AgentCore resources to CloudWatch Log Groups. Handles full lifecycle (create/update/delete) idempotently.
  - Dependencies: Target resource (Runtime/Gateway/Memory), target Log Group.

## Dependency Summary (Provisioning Order)

```
1. S3 Files Bucket, S3 Bedrock Log Bucket, Auto-Confirm Lambda
2. Cognito User Pool (depends on Auto-Confirm Lambda)
3. Cognito Resource Server, Domain, Groups (depend on User Pool)
4. Cognito App Client, PKCE Client (depend on User Pool + Resource Server)
5. Secrets Manager Secret (depends on App Client)
6. Lambda File Operations (depends on S3 Files Bucket)
7. AgentCore Memory (no dependencies, created early)
8. AgentCore Gateway (depends on Memory, User Pool, App Client)
9. Gateway Lambda Target (depends on Gateway, Lambda)
10. SSM Parameters (depend on all resources whose values they store)
11. AgentCore Runtime (depends on Gateway, Memory, Cognito, Secrets Manager, S3)
12. CloudFront Distribution (depends on S3 Files Bucket)
13. PKCE Client OAuth config update (depends on CloudFront domain)
14. SPA Deployment (depends on CloudFront, S3, all Cognito, Runtime)
15. Observability (Log Groups, Delivery Pipelines, Transaction Search, Bedrock Logging)
```

## CI/CD

No CI/CD pipeline is currently defined. Deployment is manual via `scripts/deploy.sh`. The README notes a CI/CD template will be provided in a future release. The test suite (`cdk/stack.test.ts`, `tests/python/`, `tests/typescript/`) can be run locally before deployment to validate changes.
