# Guide to Creating New Tools and Registering Them

This guide walks through adding a new tool to the agent system end-to-end: defining the Lambda handler, registering it with the Gateway via CDK, and optionally making it available as a direct agent tool.

The project has two tool surfaces:

1. **Gateway tools** — Lambda functions invoked via the AgentCore Gateway MCP protocol. The agent discovers these automatically via semantic search. Used for external operations (S3, databases, APIs).
2. **Agent-local tools** — Python functions decorated with `@tool` that run inside the agent container. Used for internal operations (state management, file I/O abstraction, approval gates).

## Adding a Gateway Tool (Lambda-backed)

This is the primary pattern. The existing file operations tools (`create_folder`, `read_file`, `write_file`, `list_files`, `get_presigned_url`, `delete_folder`, `demo_context`) follow this pattern.

### Step 1: Create the Lambda Handler

The existing `lambda-tools` uses a modular structure with shared utilities and a `tools/` package:

```
code/agentcore-gateway/
└── lambda-tools/
    ├── handler.py          # Entry point + dispatch
    ├── shared.py           # S3 client, env vars, response helpers
    └── tools/              # One file per tool function
        ├── __init__.py
        ├── create_folder.py
        ├── read_file.py
        ├── write_file.py
        ├── list_files.py
        ├── delete_folder.py
        ├── get_presigned_url.py
        └── demo_context.py
```

For a new tool set, create a similar structure under `code/agentcore-gateway/`:

```
code/agentcore-gateway/
└── lambda-my-tools/
    ├── handler.py
    ├── shared.py
    └── tools/
        ├── __init__.py
        └── my_tool.py
```

The `shared.py` module holds AWS clients, environment variables, and response helpers:

```python
"""Shared utilities and clients for Lambda tool functions."""

import os
import boto3

BUCKET_NAME = os.environ.get("BUCKET_NAME")
if not BUCKET_NAME:
    raise RuntimeError("BUCKET_NAME environment variable is required")

s3_client = boto3.client("s3")


def success(text):
    """Return a success response in MCP content format."""
    return {"content": [{"type": "text", "text": text}]}


def error(text):
    """Return an error response in MCP content format."""
    return {"content": [{"type": "text", "text": text}], "isError": True}
```

Each tool file imports from `shared` and exports a single function:

```python
"""My custom tool."""

from botocore.exceptions import ClientError
from shared import BUCKET_NAME, s3_client, success, error


def my_tool(tool_input):
    """Implement your tool logic here."""
    param1 = tool_input.get("param1")
    if not param1:
        return error("Missing required field: param1")

    # Your logic here
    result = f"Processed: {param1}"
    return success(result)
```

The `tools/__init__.py` re-exports all tool functions:

```python
from tools.my_tool import my_tool

__all__ = ["my_tool"]
```

The `handler.py` imports from `shared` and the `tools` package, and dispatches:

The `handler.py` imports from `shared` and the `tools` package, and dispatches:

```python
"""Lambda handler for my custom tools."""

from shared import error
from tools import my_tool

_DELIMITER = "___"

_TOOL_DISPATCH = {
    "my_tool": my_tool,
}


def handler(event, context):
    """Lambda handler for AgentCore Gateway tool invocations."""
    tool_name = None
    tool_input = event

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
        return error("Missing required field: toolName")

    tool_fn = _TOOL_DISPATCH.get(tool_name)
    if not tool_fn:
        return error(f"Unknown tool: {tool_name}")

    return tool_fn(tool_input)
```

Key conventions (from `code/agentcore-gateway/lambda-tools/`):
- Shared utilities live in `shared.py` (S3 client, env vars, `success()`/`error()` helpers)
- Each tool is a separate file in the `tools/` package, importing from `shared`
- `tools/__init__.py` re-exports all tool functions
- `handler.py` imports from `shared` and `tools`, builds the dispatch table
- Success: `{"content": [{"type": "text", "text": "..."}]}`
- Error: `{"content": [{"type": "text", "text": "..."}], "isError": True}`
- Tool name extraction handles both Gateway format (from `context.client_context.custom`) and legacy format (from `event.toolName`)
- Use `_DELIMITER = "___"` to strip the target prefix from the tool name

### Step 2: Define the Tool Schema in CDK

Add the Lambda function and Gateway target registration in `cdk/stack.ts`. Place it after the existing Gateway Lambda Target section (after line 290).

```typescript
// -------------------------------------------------------
// My Custom Tools Lambda + Gateway Target
// -------------------------------------------------------
const myToolsLambda = new lambda_.Function(this, "MyToolsLambda", {
  functionName: "agentcore-my-tools",
  runtime: lambda_.Runtime.PYTHON_3_12,
  memorySize: 256,
  timeout: cdk.Duration.seconds(30),
  code: lambda_.Code.fromAsset(
    path.join(__dirname, "..", "code", "agentcore-gateway", "lambda-my-tools")
  ),
  handler: "handler.handler",
  environment: {
    // Add environment variables your Lambda needs
  },
});

const myToolSchema = agentcore.ToolSchema.fromInline([
  {
    name: "my_tool",
    description: "Clear, specific description of what this tool does (used for semantic search)",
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
  gatewayTargetName: "my-tools",
  description: "Lambda target for my custom tools",
  lambdaFunction: myToolsLambda,
  toolSchema: myToolSchema,
  credentialProviderConfigurations: [
    agentcore.GatewayCredentialProvider.fromIamRole(),
  ],
});
```

Supported schema types via `agentcore.SchemaDefinitionType`: `STRING`, `NUMBER`, `INTEGER`, `BOOLEAN`, `ARRAY`, `OBJECT`.

### Step 3: Grant AWS Permissions (if needed)

If your Lambda accesses other AWS services, grant permissions in the stack:

```typescript
// Example: DynamoDB access
myTable.grantReadWriteData(myToolsLambda);

// Example: custom IAM policy
myToolsLambda.addToRolePolicy(
  new iam.PolicyStatement({
    actions: ["ses:SendEmail"],
    resources: ["*"],
  })
);
```

### Step 4: Deploy

```bash
bash scripts/deploy.sh
```

The agent automatically discovers the new tool through the Gateway's MCP semantic search on the next invocation. No changes to agent code are needed.

### Step 5: Test

```bash
bash scripts/test-invoke.sh --message "Use my_tool with param1 set to hello"
```

Or test the Lambda in isolation:

```python
# test_my_tool.py
from code.agentcore_gateway.lambda_my_tools.handler import handler

class MockContext:
    client_context = None

event = {"toolName": "my_tool", "toolInput": {"param1": "hello"}}
result = handler(event, MockContext())
print(result)
```

## Adding an Agent-Local Tool (Python @tool)

Agent-local tools run inside the container and have direct access to SharedState. Use this pattern for internal operations that don't need Lambda isolation.

### Step 1: Create the Tool Module

Create a new file in `code/agentcore-runtime/icode-agent/tools/`:

```python
"""My custom tool for the AI-SDLC Multi-Agent System."""

from strands.tools import tool
from tools._compat import get_state


@tool(context=True)
def my_local_tool(tool_context: dict, param1: str) -> str:
    """Description of what this tool does.

    Args:
        tool_context: Strands tool context with invocation_state.
        param1: Description of param1.

    Returns:
        Result description.
    """
    state = get_state(tool_context)

    # Access SharedState
    project = state.get("project", {})

    # Your logic here
    result = f"Processed {param1} for project {project.get('selected_project', '')}"

    return result
```

Key conventions (from existing tools like `tools/approval.py`, `tools/file_io.py`):
- Use `@tool(context=True)` decorator to receive the Strands tool context
- Use `get_state(tool_context)` from `tools/_compat.py` to extract SharedState (handles both real ToolContext and test mocks)
- For S3 operations, use `tools/file_ops.py` functions (`read_file`, `write_file`, `file_exists`, `list_files`) which route through the Gateway
- For Gateway tool calls, use `tools/gateway.call_tool(mcp_client, tool_name, args)`

### Step 2: Register the Tool with an Agent

Add the tool to the agent's `TOOLS` list in its module file. For example, to add it to the Code Generation agent (`code/agentcore-runtime/icode-agent/agents/construction/code_generation.py`):

```python
from tools.my_tool import my_local_tool

TOOLS = [
    create_code_plan,
    read_code_plan,
    generate_code,
    # ... existing tools ...
    my_local_tool,  # Add here
]
```

To make a tool available to ALL agents, add it in the orchestrator (`code/agentcore-runtime/icode-agent/orchestrator.py`) where audit and human_input tools are injected (around line 490):

```python
from tools.my_tool import my_local_tool

# In build_sdlc_graph():
for node_name, agent in agents.items():
    agent.tool_registry.process_tools([log_audit_entry, my_local_tool])
```

### Step 3: Update the Gateway Translation Layer (if calling Gateway tools)

If your tool calls Gateway tools with custom names, add the mapping to `tools/gateway.py`:

```python
_TOOL_MAP = {
    # ... existing mappings ...
    "my_tool": (
        f"{_TARGET_PREFIX}my_tool",
        {"internal_key": "gateway_key"},  # parameter name remapping
    ),
    "demo_context": (
        f"{_TARGET_PREFIX}demo_context",
        {},  # no param remapping needed
    ),
}
```

### Step 4: Deploy

Since agent-local tools run inside the container, you need to redeploy the Runtime:

```bash
bash scripts/deploy.sh
```

## Naming Conventions

| Item | Convention | Example |
|------|-----------|---------|
| Lambda directory | `lambda-{name}` | `lambda-weather` |
| Lambda function name | `agentcore-{name}` | `agentcore-weather-tool` |
| Gateway target name | `{name}` (kebab-case) | `weather-tools` |
| Tool name (schema) | `snake_case` | `get_weather` |
| Tool module file | `snake_case.py` | `weather.py` |
| Python tool function | `snake_case` with `@tool` | `def get_weather(...)` |

## Validation and Security

- Validate all required input fields at the top of each tool function. Return `_error(...)` for missing fields.
- Never trust input from the agent — validate types and ranges.
- Use environment variables for configuration, Secrets Manager for sensitive values.
- Grant least-privilege IAM permissions to Lambda functions.
- For tools that modify state, consider idempotency (the agent may retry failed calls).

## Configuration Changes Checklist

When adding a new Gateway tool:

1. [ ] Create tool function in `code/agentcore-gateway/lambda-{name}/tools/{tool_name}.py` (importing from `shared`)
2. [ ] Export it from `tools/__init__.py`
3. [ ] Import and add to `_TOOL_DISPATCH` in `handler.py`
4. [ ] Add any new environment variables to `shared.py`
5. [ ] Add Lambda function construct in `cdk/stack.ts`
6. [ ] Define tool schema with `agentcore.ToolSchema.fromInline([...])`
7. [ ] Register Gateway target with `this.gateway.addLambdaTarget(...)`
8. [ ] Grant IAM permissions for any AWS services the Lambda accesses
9. [ ] Add environment variables to the Lambda if needed
10. [ ] Deploy with `bash scripts/deploy.sh`
11. [ ] Test with `bash scripts/test-invoke.sh`

When adding a new agent-local tool:

1. [ ] Create tool module in `code/agentcore-runtime/icode-agent/tools/{name}.py`
2. [ ] Add `@tool(context=True)` decorated function
3. [ ] Import and add to the target agent's `TOOLS` list (or inject via orchestrator for all agents)
4. [ ] If calling Gateway tools, add mapping to `tools/gateway.py`
5. [ ] Deploy with `bash scripts/deploy.sh`
6. [ ] Test via WebSocket or `bash scripts/test-invoke.sh`
