# Agent Replacement Guide

This guide explains how to replace the AI-SDLC multi-agent system with your own production agent. The infrastructure is designed so you can swap agent logic without modifying CDK stack code.

## Architecture Overview

The current agent system is a 13-stage SDLC workflow built with the Strands Agent SDK. The key files are:

| File | Purpose |
|------|---------|
| `code/agentcore-runtime/icode-agent/main_ws.py` | WebSocket entrypoint — handles connections, auth, session management |
| `code/agentcore-runtime/icode-agent/orchestrator.py` | Builds the 13-node Strands graph with conditional edges |
| `code/agentcore-runtime/icode-agent/agents/` | 13 stage agent definitions (system prompts + tools) |
| `code/agentcore-runtime/icode-agent/tools/` | Shared tools (gateway, file I/O, state, approval, etc.) |
| `code/agentcore-runtime/icode-agent/config/model.py` | Bedrock model configuration |
| `code/agentcore-runtime/icode-agent/shared_state.py` | SharedState schema and validation |
| `code/agentcore-runtime/icode-agent/pyproject.toml` | Python dependencies |
| `code/agentcore-runtime/icode-agent/Dockerfile` | Container image definition |
| `code/agentcore-runtime/icode-agent/.bedrock_agentcore.yaml` | AgentCore Starter Toolkit config |

## Replacement Approaches

### Approach A: Replace the Entire Agent (Simple Single-Agent)

If you want a simple single-agent setup instead of the 13-stage SDLC workflow, replace `main_ws.py` with a simpler WebSocket handler.

The entrypoint must use `BedrockAgentCoreApp` with a `@app.websocket` handler:

```python
"""Simple single-agent WebSocket entrypoint."""

import os
from bedrock_agentcore import BedrockAgentCoreApp
from strands import Agent
from strands.models import BedrockModel

app = BedrockAgentCoreApp()


def create_agent(session_id: str | None = None) -> Agent:
    """Create a Strands Agent for each WebSocket session."""
    model = BedrockModel(
        model_id=os.environ.get("BEDROCK_MODEL_ID", "us.anthropic.claude-sonnet-4-6"),
        region_name=os.environ.get("AWS_REGION", "us-west-2"),
        streaming=True,
    )
    return Agent(
        model=model,
        system_prompt="You are a helpful AI assistant.",
    )


@app.websocket
async def handle_message(websocket, context):
    await websocket.accept()
    session_id = context.session_id
    agent = create_agent(session_id)

    async for message in websocket.iter_text():
        result = agent(message)
        await websocket.send_text(str(result))


if __name__ == "__main__":
    app.run()
```

Save this as `code/agentcore-runtime/icode-agent/main_ws.py`, replacing the existing file. Update `.bedrock_agentcore.yaml` if you change the filename:

```yaml
name: my_agent
entrypoint: main_ws.py
```

### Approach B: Modify the Existing Multi-Agent System

If you want to keep the SDLC workflow structure but change agent behavior:

1. **Edit system prompts** — Each agent's `SYSTEM_PROMPT` constant is in its module file under `agents/inception/` or `agents/construction/`. Edit the prompt text to change what the agent says and does.

2. **Add or remove stages** — Edit `orchestrator.py` to add/remove nodes and edges in the graph. Update `shared_state.py` to add/remove stage names.

3. **Change tools** — Edit tool functions in `tools/` or add new ones. Register them in the agent's `TOOLS` list.

See `docs/ai-agent-architecture.md` for the full agent architecture reference.

### Approach C: Replace with a Completely Different Framework

If you want to use a different agent framework (LangChain, AutoGen, etc.):

1. Replace the contents of `code/agentcore-runtime/icode-agent/` with your agent code
2. Keep the `Dockerfile` structure (or write your own) — it must expose port 8080
3. Keep `.bedrock_agentcore.yaml` pointing to your entrypoint
4. Update `pyproject.toml` with your dependencies
5. Your entrypoint must use `BedrockAgentCoreApp` with a `@app.websocket` handler (this is required by AgentCore Runtime)

## Updating Dependencies

Dependencies are defined in `code/agentcore-runtime/icode-agent/pyproject.toml`:

```toml
[project]
requires-python = ">=3.13"
dependencies = [
    "strands-agents",
    "strands-agents-builder",
    "bedrock-agentcore",
    "boto3",
    "mcp",
    "aws-opentelemetry-distro>=0.16.0",
]
```

To add your own dependencies, add them to the `dependencies` list. The Docker build runs `pip install .` which installs everything from `pyproject.toml`.

For reproducible builds, you can add a `requirements.txt` with pinned versions and update the Dockerfile to use it instead.

## Adding MCP Tools

The agent connects to tools via the AgentCore Gateway using the MCP protocol. To add new tools, register additional Lambda targets on the Gateway.

### 1. Create a new Lambda function

Add your Lambda handler in a new directory under `code/agentcore-gateway/`:

```
code/agentcore-gateway/
├── lambda-tools/          # existing file operations
│   └── handler.py
└── lambda-my-tools/       # your new tools
    └── handler.py
```

Your handler receives the tool input as the event itself. The tool name comes from `context.client_context.custom["bedrockAgentCoreToolName"]`, prefixed with the target name:

```python
"""Lambda handler for custom tools."""

_DELIMITER = "___"


def _success(text):
    return {"content": [{"type": "text", "text": text}]}


def _error(text):
    return {"content": [{"type": "text", "text": text}], "isError": True}


def _my_tool(tool_input):
    param1 = tool_input.get("param1")
    if not param1:
        return _error("Missing required field: param1")
    return _success(f"Result: {param1}")


_TOOL_DISPATCH = {
    "my_tool": _my_tool,
}


def handler(event, context):
    tool_name = None
    tool_input = event

    # Extract tool name from Gateway metadata
    try:
        custom = context.client_context.custom
        if custom and "bedrockAgentCoreToolName" in custom:
            full_name = custom["bedrockAgentCoreToolName"]
            if _DELIMITER in full_name:
                tool_name = full_name[full_name.index(_DELIMITER) + len(_DELIMITER):]
            else:
                tool_name = full_name
    except (AttributeError, TypeError, KeyError):
        pass

    if not tool_name:
        tool_name = event.get("toolName")
        tool_input = event.get("toolInput", {})

    if not tool_name:
        return _error("Missing tool name")

    tool_fn = _TOOL_DISPATCH.get(tool_name)
    if not tool_fn:
        return _error(f"Unknown tool: {tool_name}")

    return tool_fn(tool_input)
```

### 2. Register the target in the CDK stack

Add a new Lambda function and gateway target in `cdk/stack.ts`:

```typescript
const myToolsLambda = new lambda_.Function(this, "MyToolsLambda", {
  functionName: "my-custom-tools",
  runtime: lambda_.Runtime.PYTHON_3_12,
  memorySize: 256,
  timeout: cdk.Duration.seconds(30),
  code: lambda_.Code.fromAsset(
    path.join(__dirname, "..", "code", "agentcore-gateway", "lambda-my-tools")
  ),
  handler: "handler.handler",
});

const myToolSchema = agentcore.ToolSchema.fromInline([
  {
    name: "my_tool",
    description: "Description of what this tool does",
    inputSchema: {
      type: agentcore.SchemaDefinitionType.OBJECT,
      properties: {
        param1: {
          type: agentcore.SchemaDefinitionType.STRING,
          description: "Description of param1",
        },
      },
      required: ["param1"],
    },
  },
]);

this.gateway.addLambdaTarget("MyToolsTarget", {
  gatewayTargetName: "my-custom-tools",
  description: "My custom tools",
  lambdaFunction: myToolsLambda,
  toolSchema: myToolSchema,
  credentialProviderConfigurations: [
    agentcore.GatewayCredentialProvider.fromIamRole(),
  ],
});
```

The agent automatically discovers new tools through the Gateway's MCP semantic search — no changes to agent code are needed.

## Updating the System Prompt

The deploy script uploads a default system prompt to S3 at:

```
s3://{SYSTEM_PROMPT_BUCKET}/{SYSTEM_PROMPT_PREFIX}/system-prompt.txt
```

By default this resolves to `s3://agentcore-files-{account}-{region}/runtime-strands_agent-systemprompts/system-prompt.txt`.

### Upload a new prompt

```bash
# Get the bucket name
BUCKET=$(aws cloudformation describe-stacks --stack-name AgentCoreStrandsStack \
  --query "Stacks[0].Outputs[?OutputKey=='S3BucketName'].OutputValue" --output text)

# Upload your prompt
aws s3 cp my-prompt.txt "s3://$BUCKET/runtime-strands_agent-systemprompts/system-prompt.txt"
```

To update the prompt, overwrite the file in S3 and restart the Runtime session — no redeployment needed.

### Change the prompt prefix

Update `cdk/config.ts`:

```typescript
systemPrompt: {
  bucketNamePrefix: "runtime",
  agentName: "my-agent",  // changes prefix to runtime-my-agent-systemprompts
},
```

Then redeploy with `bash scripts/deploy.sh`.

## Configuring Bedrock Models

### Change the default model

Edit `cdk/config.ts`:

```typescript
runtime: {
  bedrockModelId: "us.anthropic.claude-sonnet-4-6",  // change this
  bedrockModelRegion: "us-west-2",                     // model region
},
```

The model ID is passed to the Runtime as the `BEDROCK_MODEL_ID` environment variable and used by `BedrockModel` in `config/model.py`.

The default uses a cross-region inference profile (prefixed with `us.`). The CDK stack automatically detects inference profile IDs (prefixed with `us.`, `eu.`, or `ap.`) and constructs the correct IAM policy — granting access to both the inference profile ARN and the underlying foundation model.

Common model IDs:

| Model | ID (inference profile) | ID (foundation model) |
|-------|------------------------|-----------------------|
| Claude Sonnet 4 | `us.anthropic.claude-sonnet-4-6` | `anthropic.claude-sonnet-4-20250514-v1:0` |
| Claude Haiku 3.5 | `us.anthropic.claude-3-5-haiku-20241022-v1:0` | `anthropic.claude-3-5-haiku-20241022-v1:0` |
| Claude Opus 4 | `us.anthropic.claude-opus-4-20250514-v1:0` | `anthropic.claude-opus-4-20250514-v1:0` |

Use inference profile IDs (with `us.`/`eu.`/`ap.` prefix) for cross-region inference, or foundation model IDs for on-demand throughput in a specific region.

After changing the model, redeploy:

```bash
bash scripts/deploy.sh
```

### Cross-region model access

To use a model hosted in a different region than your deployment, set `bedrockModelRegion`:

```typescript
runtime: {
  bedrockModelId: "anthropic.claude-sonnet-4-20250514-v1:0",
  bedrockModelRegion: "us-east-1",  // model in us-east-1, stack in us-west-2
},
```

### Using multiple models in agent code

If your agent needs multiple models, create additional `BedrockModel` instances in your agent code:

```python
from strands.models import BedrockModel

# Primary model (from env var)
primary_model = BedrockModel(
    model_id=os.environ["BEDROCK_MODEL_ID"],
    region_name=os.environ.get("AWS_REGION", "us-west-2"),
)

# Secondary model (hardcoded or from a custom env var)
fast_model = BedrockModel(
    model_id="anthropic.claude-3-5-haiku-20241022-v1:0",
    region_name=os.environ.get("AWS_REGION", "us-west-2"),
)
```

Grant invoke permissions for additional models in `cdk/stack.ts`:

```typescript
const additionalModelArn = `arn:aws:bedrock:${config.runtime.bedrockModelRegion}::foundation-model/anthropic.claude-3-5-haiku-20241022-v1:0`;
this.runtime.addToRolePolicy(
  new iam.PolicyStatement({
    actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
    resources: [additionalModelArn],
  })
);
```

## Adding Custom Environment Variables

The Runtime receives environment variables defined in the `environmentVariables` block of the Runtime construct in `cdk/stack.ts`. To pass custom configuration to your agent:

### 1. Add the variable to the Runtime construct

In `cdk/stack.ts`, add your variable to the `environmentVariables` object:

```typescript
this.runtime = new agentcore.Runtime(this, "Runtime", {
  // ... existing config ...
  environmentVariables: {
    // Existing variables (do not remove these)
    GATEWAY_MCP_URL: this.gateway.gatewayUrl!,
    GATEWAY_CLIENT_ID: this.userPoolClient.userPoolClientId,
    GATEWAY_CLIENT_SECRET_ARN: this.clientSecret.secretArn,
    GATEWAY_TOKEN_ENDPOINT: cognitoTokenEndpoint,
    GATEWAY_SCOPE: "agentcore/gateway",
    AGENTCORE_MEMORY_ID: this.memory.memoryId,
    BEDROCK_MODEL_ID: config.runtime.bedrockModelId,
    SYSTEM_PROMPT_BUCKET: this.filesBucket.bucketName,
    SYSTEM_PROMPT_PREFIX: this.systemPromptPrefix,
    AWS_REGION: config.awsRegion,

    // Your custom variables
    MY_API_KEY_ARN: mySecret.secretArn,
    FEATURE_FLAG_X: "true",
    MAX_RETRIES: "3",
  },
});
```

### 2. Read the variable in agent code

```python
import os

my_api_key_arn = os.environ.get("MY_API_KEY_ARN", "")
feature_x = os.environ.get("FEATURE_FLAG_X", "false") == "true"
max_retries = int(os.environ.get("MAX_RETRIES", "3"))
```

### 3. For sensitive values, use Secrets Manager

Store secrets in Secrets Manager and pass the ARN as an environment variable:

```typescript
const mySecret = new secretsmanager.Secret(this, "MyApiSecret", {
  secretName: `${config.parameterStorePrefix}secrets/my-api-key`,
});

// Grant the Runtime read access
mySecret.grantRead(this.runtime);
```

Then retrieve the secret at runtime:

```python
import boto3

def _get_secret(secret_arn: str, region: str) -> str:
    client = boto3.client("secretsmanager", region_name=region)
    response = client.get_secret_value(SecretId=secret_arn)
    return response["SecretString"]
```

### 4. Redeploy

```bash
bash scripts/deploy.sh
```

## Quick Checklist

- [ ] Choose your replacement approach (A: simple single-agent, B: modify existing, C: different framework)
- [ ] Replace or modify agent code in `code/agentcore-runtime/icode-agent/`
- [ ] Update `pyproject.toml` with your dependencies
- [ ] Update `.bedrock_agentcore.yaml` if you changed the entrypoint filename
- [ ] Upload your system prompt to S3
- [ ] Add any new gateway targets for additional tools
- [ ] Add custom environment variables to the Runtime construct if needed
- [ ] Grant IAM permissions for any additional AWS services your agent uses
- [ ] Redeploy with `bash scripts/deploy.sh`
- [ ] Test with `bash scripts/test-invoke.sh`
