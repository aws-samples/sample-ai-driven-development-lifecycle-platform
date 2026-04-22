# Atlassian Integration

This document covers how the Atlassian integration was added to the iCode AI-SDLC project — what it does, how it's configured, how it deploys, and how it's tested.

---

## Overview

The Atlassian integration automatically pushes SDLC artifacts to Confluence and Jira as the AI-SDLC workflow progresses. After each major stage completes (Requirements, User Stories, Workflow Planning, Application Design, Units, Functional Design, Code Generation, Build & Test), a dedicated Atlassian integration agent runs and syncs the output to the configured Confluence space and Jira project.

The integration is:
- **Config-driven** — enabled/disabled per project via a JSON file in S3, no code changes needed
- **Zero-overhead when disabled** — if the config file is absent or `enabled: false`, no integration nodes run and no external calls are made
- **Credential-safe** — the runtime never handles Atlassian tokens directly; credentials are stored in Secrets Manager and injected by the proxy Lambda

---

## Architecture

```
AgentCore Runtime (icode-agent)
    └── Atlassian Integration Agents (8 agents, one per SDLC stage)
            └── tools/integrations.py (@tool wrappers)
                    └── AgentCore Gateway (MCP protocol)
                            └── atlassian-mcp-proxy Lambda
                                    └── Atlassian REST API (Confluence + Jira)
                                            └── Secrets Manager (API token)
```

The key design decision was to use a **proxy Lambda** rather than connecting directly to `mcp.atlassian.com`. The official Atlassian Remote MCP server blocks AWS Lambda IPs via Cloudflare, so the proxy Lambda calls the Atlassian REST API directly using an API token from Secrets Manager.

---

## Components

### 1. Atlassian MCP Proxy Lambda (`cdk/custom-resources/atlassian_mcp_proxy.py`)

A Python Lambda that:
- Receives MCP JSON-RPC requests from the AgentCore Gateway
- Fetches Atlassian credentials from Secrets Manager (cached in-process)
- Translates MCP tool calls into Atlassian REST API calls
- Auto-discovers the Atlassian `cloud_id` if not stored in the secret
- Auto-creates Confluence spaces and Jira projects if they don't exist

Supported tools:

| Tool | Description |
|---|---|
| `confluence_create_page` | Create a page in a Confluence space |
| `confluence_update_page` | Update an existing page (stub) |
| `confluence_get_page` | Get a page by ID (stub) |
| `confluence_search` | Search Confluence content (stub) |
| `jira_create_issue` | Create an Epic, Story, Task, or sub-task |
| `jira_update_issue` | Update an issue (stub) |
| `jira_transition_issue` | Move an issue to a new status |
| `jira_get_issue` | Get an issue by key (stub) |
| `jira_create_sprint` | Create a sprint on a board |
| `jira_get_board` | Get the board for a project |
| `ensure_jira_project` | Idempotent project creation |
| `ensure_confluence_space` | Idempotent space creation |

The Lambda handles both MCP JSON-RPC format (`{"method": "tools/call", ...}`) and direct tool invocation from the Gateway, inferring the tool name from argument signatures when needed.

### 2. Integration Agents (`agents/integrations/atlassian/`)

Eight Strands agents, one per SDLC stage:

| Agent module | Stage it follows | What it pushes |
|---|---|---|
| `requirements.py` | Requirements Analysis | `requirements.md` → Confluence page |
| `user_stories.py` | User Stories | Stories → Jira Epics + Stories |
| `workflow_planning.py` | Workflow Planning | Plan → Confluence page |
| `application_design.py` | Application Design | Design → Confluence page |
| `units.py` | Units Generation | Units → Confluence page |
| `functional_design.py` | Functional Design | Spec → Confluence page |
| `code_generation.py` | Code Generation | Summary → Confluence page |
| `build_and_test.py` | Build & Test | Results → Confluence page |

Each agent follows the same pattern:
1. Ensure the Confluence space and Jira project exist (idempotent)
2. Read the S3 artifact produced by the preceding SDLC stage
3. Push to Confluence/Jira automatically (no user approval gate)
4. Log the action to the integration action log and audit trail
5. Mark its stage as `completed` and stop

### 3. Integration Tools (`tools/integrations.py`)

`@tool`-decorated wrappers that agents call directly. Each wrapper:
- Extracts `_mcp_client` from SharedState
- Calls the corresponding Gateway tool (prefixed `atlassian___`)
- Handles errors and logs at INFO/ERROR level

Key functions:

| Function | Purpose |
|---|---|
| `load_integration_config` | Reads and validates `{project_id}/integrations/config.json` from S3 at session start |
| `validate_integration_config` | Schema validation — requires `confluence_space_key` and `jira_project_key` when `enabled: true` |
| `log_integration_action` | Appends timestamped entries to `state["integrations"]["action_log"]` |
| `disable_integration_for_session` | Sets a session override to skip all integration nodes for the rest of the session |
| `read_s3_artifact` | Thin wrapper to read any S3 file via the Gateway |
| `atlassian_confluence_create_page` | Create a Confluence page |
| `atlassian_jira_create_issue` | Create a Jira issue |
| `atlassian_jira_transition_issue` | Transition a Jira issue status |
| `atlassian_jira_get_board` | Get a project's board |
| `atlassian_jira_create_sprint` | Create a sprint |
| `atlassian_ensure_jira_project` | Idempotent project creation |
| `atlassian_ensure_confluence_space` | Idempotent space creation |

### 4. Orchestrator Wiring (`orchestrator.py`)

All 8 Atlassian agents are instantiated unconditionally in `build_sdlc_graph()` alongside the core SDLC agents. They are always present in the graph — the config-driven enable/disable logic lives inside each agent's system prompt and the `load_integration_config` call at session start.

```python
agents = {
    # ... core SDLC agents ...
    "atlassian_requirements": _create_atlassian_requirements(model),
    "atlassian_user_stories": _create_atlassian_user_stories(model),
    "atlassian_workflow_planning": _create_atlassian_workflow_planning(model),
    "atlassian_application_design": _create_atlassian_application_design(model),
    "atlassian_units": _create_atlassian_units(model),
    "atlassian_functional_design": _create_atlassian_functional_design(model),
    "atlassian_code_generation": _create_atlassian_code_generation(model),
    "atlassian_build_and_test": _create_atlassian_build_and_test(model),
}
```

### 5. Session Startup (`main_ws.py`)

At the start of every WebSocket session, after loading SharedState from S3, the integration config is loaded and merged into SharedState:

```python
integration_config = load_integration_config(mcp_client, storage_id)
integrations = shared_state.setdefault("integrations", {})
integrations["config"] = integration_config
integrations.setdefault("session_overrides", {})
integrations.setdefault("action_log", [])
```

If no config file exists, `integration_config` is `{}` and all integrations are effectively disabled.

---

## Configuration

### Atlassian API Token Secret

The proxy Lambda reads credentials from a Secrets Manager secret. The secret must be a JSON object with the following fields:

```json
{
  "authorization": "Basic <base64(email:api_token)>",
  "cloud_id": "<your-atlassian-cloud-id>"
}
```

- `authorization`: Standard HTTP Basic auth header value. Encode `email:api_token` in base64.
- `cloud_id`: Your Atlassian Cloud ID (found in your Atlassian admin URL or auto-discovered by the proxy if omitted).

The secret ARN is configured in `cdk/lib/config.ts`:

```typescript
integrations: {
  atlassian: {
    enabled: true,
    mcpServerUrl: "https://mcp.atlassian.com/v1/mcp",
    atlassianOAuthProviderArn: "arn:aws:bedrock-agentcore:...",
    atlassianOAuthSecretArn: "arn:aws:secretsmanager:...:secret:/agentcore/atlassian/api-token-...",
  },
},
```

### Per-Project Integration Config

Each project controls its own integration settings via a JSON file uploaded to S3:

**S3 path:** `{project_id}/integrations/config.json`

**Minimal config (Atlassian enabled):**
```json
{
  "atlassian": {
    "enabled": true,
    "confluence_space_key": "PROJ",
    "jira_project_key": "PROJ"
  }
}
```

**Full config with optional fields:**
```json
{
  "atlassian": {
    "enabled": true,
    "confluence_space_key": "MYSPACE",
    "confluence_parent_page_id": "123456",
    "jira_project_key": "MYPROJ"
  }
}
```

| Field | Required | Description |
|---|---|---|
| `enabled` | yes | Activates the integration for this project |
| `confluence_space_key` | yes (when enabled) | Confluence space where pages are created |
| `confluence_parent_page_id` | no | Parent page ID; pages go to space root if omitted |
| `jira_project_key` | yes (when enabled) | Jira project where issues are created |

If the config file is absent, all integrations are disabled and the workflow runs normally with zero overhead.

**Validation rules:**
- Config must be a valid JSON object
- When `atlassian.enabled` is `true`, both `confluence_space_key` and `jira_project_key` must be present and non-empty strings
- An invalid config (schema violation or malformed JSON) is treated the same as a missing config — integrations are disabled and an error is logged

---

## Deployment

### CDK Stack (`cdk/lib/aidlc-platform-agents.ts`)

The Atlassian integration is deployed as part of the `AIDLCPlatformAgents` construct. When `config.integrations.atlassian.enabled` is `true`, the CDK stack:

1. Creates the proxy Lambda function from the inline source in `cdk/custom-resources/atlassian_mcp_proxy.py`
2. Grants the Lambda `secretsmanager:GetSecretValue` on the configured secret ARN
3. Registers the Lambda as a Gateway target named `"atlassian"` with the full tool schema
4. Writes the target name to SSM Parameter Store at `{parameterStorePrefix}integrations/atlassian/target-name`

```typescript
if (config.integrations?.atlassian?.enabled) {
  const atlassianProxyFn = new lambda_.Function(this, "AtlassianMcpProxyLambda", {
    functionName: `${config.projectName}-atlassian-mcp-proxy`,
    runtime: lambda_.Runtime.PYTHON_3_12,
    handler: "index.handler",
    timeout: cdk.Duration.seconds(30),
    memorySize: 256,
    code: lambda_.Code.fromInline(/* atlassian_mcp_proxy.py */),
    environment: {
      ATLASSIAN_SECRET_ARN: atlassianSecretArn,
    },
  });

  atlassianProxyFn.addToRolePolicy(new iam.PolicyStatement({
    actions: ["secretsmanager:GetSecretValue"],
    resources: [atlassianSecretArn],
  }));

  this.gateway.addLambdaTarget("AtlassianProxyTarget", {
    gatewayTargetName: "atlassian",
    lambdaFunction: atlassianProxyFn,
    toolSchema: atlassianToolSchema,
    credentialProviderConfigurations: [
      agentcore.GatewayCredentialProvider.fromIamRole(),
    ],
  });
}
```

### Lambda Configuration

| Setting | Value |
|---|---|
| Runtime | Python 3.12 |
| Memory | 256 MB |
| Timeout | 30 seconds |
| Handler | `index.handler` |
| Environment | `ATLASSIAN_SECRET_ARN` |

### Container Image

The integration agents run inside the `icode-agent` container. No additional dependencies are needed — the Atlassian tools use only the standard library (`urllib`, `json`, `boto3`) in the proxy Lambda, and the agent-side tools use the existing `strands-agents` and `bedrock-agentcore` packages already in `pyproject.toml`.

### Deploying

```bash
cd cdk
npm install
npx cdk deploy
```

To enable the integration for a specific project after deployment, upload the config file:

```bash
aws s3 cp config.json s3://<bucket>/<project_id>/integrations/config.json
```

---

## Testing

Tests live in `code/tests/python/agent/`.

### Agent Factory Tests (`test_atlassian_agents.py`)

Covers all 8 integration agent factory functions:

- `test_factory_returns_agent_instance` — each factory returns a `strands.Agent`
- `test_factory_sets_agent_id_to_stage_name` — `agent.agent_id` matches the stage name (e.g. `"atlassian_requirements"`)
- `test_factory_accepts_none_session_manager` — factories don't require a session manager
- `test_tools_list_contains_*` — each agent's `TOOLS` list includes the required core tools: `read_s3_artifact`, `present_approval_gate`, `log_integration_action`, `disable_integration_for_session`
- `test_system_prompt_is_non_empty_string` — each agent has a non-empty system prompt

### Integration Config Tests (`test_integrations.py`)

Covers `validate_integration_config`, `log_integration_action`, and `load_integration_config`:

**validate_integration_config:**
- Empty config is valid
- `atlassian.enabled: false` is valid
- Enabled with both required fields is valid
- Enabled with missing or empty `confluence_space_key` / `jira_project_key` is invalid
- Non-dict config is invalid

**log_integration_action:**
- Appends entries to `state["integrations"]["action_log"]`
- Each entry has `timestamp`, `agent_name`, `integration`, `action_type`, `outcome`, `detail`
- Supports `approved`, `skipped`, `failed` outcomes
- Multiple calls accumulate entries
- Default `detail` is empty string

**load_integration_config (via mock MCPClient):**
- Returns `{}` when file not found (404 / NoSuchKey)
- Returns `{}` on malformed JSON
- Returns `{}` when schema validation fails (e.g. enabled but missing keys)
- Returns parsed config when valid
- Returns `{}` on Gateway errors

### Running Tests

```bash
cd code/agentcore-runtime/icode-agent
pip install -e ".[dev]"
pytest ../../tests/python/agent/test_atlassian_agents.py ../../tests/python/agent/test_integrations.py -v
```

---

## Disabling the Integration at Runtime

Any integration agent can call `disable_integration_for_session` to skip all subsequent Atlassian nodes for the current session:

```python
disable_integration_for_session(integration="atlassian")
# Sets state["integrations"]["session_overrides"]["atlassian"] = False
```

This is useful when the user explicitly opts out mid-session without needing to delete or modify the S3 config file.
