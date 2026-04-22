# ISV Integration Contributor Guide

This guide explains how to add a new ISV integration (e.g. Dynatrace, LaunchDarkly, ControlMonkey, Snyk) to the iCode AI-SDLC platform. It covers the architecture, the exact files you need to touch, testing approach, and how to submit your work.

---

## Architecture Overview

The platform uses an **Integration Hub** pattern. Instead of hardcoding ISV agents as graph nodes in the orchestrator, a central registry discovers and runs all enabled integrations dynamically at each SDLC stage.

```
SDLC Stage (e.g. application_design)
        │
        ▼
hub_post_application_design   ← MultiAgentBase node in the Strands graph
        │
        ▼
registry.get_agents_for_stage()
        │
        ├── reads state["integrations"]["config"]["integrations"][id]["enabled"]
        ├── checks id.default_stages (from isv-agents.json)
        └── calls factory(model) → Agent
                │
                ▼
        ISV Agent runs (with HITL tools injected)
        │
        ▼
hub marks stage_progress["hub_post_application_design"] = "completed"
```

### Key components

| File | Role |
|------|------|
| `assetsSrc/isv-agents.json` | Manifest — declares every ISV, its credential fields, and which SDLC stages it participates in |
| `agents/integrations/registry.py` | Loads the manifest at startup, holds `INTEGRATIONS` dict, exposes `get_agents_for_stage` |
| `agents/integrations/hub.py` | `create_integration_hub_node(stage_name)` — the generic hub node factory |
| `agents/integrations/{isv}/` | One Python file per stage, each exporting a `create_{isv}_{stage}_agent(model)` factory |
| `cdk/custom-resources/atlassian_mcp_proxy.py` | Lambda that proxies MCP tool calls to the ISV REST API (one per ISV) |
| `orchestrator.py` | Wires 5 inception-phase hub nodes into the Strands graph (no changes needed for new ISVs) |

### Stage hook points

There are 8 named insertion points where integrations can participate:

```
post_requirements_analysis   post_user_stories        post_workflow_planning
post_application_design      post_units_generation    post_functional_design
post_code_generation         post_build_and_test
```

Phase 1 (current) wires hub nodes for the 5 inception stages. Construction-phase stages (`post_functional_design`, `post_code_generation`, `post_build_and_test`) are wired in Phase 2.

### Enable/disable flow

The project-level config stored in S3 at `{project_uuid}/integrations/config.json` controls which integrations run:

```json
{
  "integrations": {
    "dynatrace": { "enabled": true },
    "atlassian":  { "enabled": false }
  }
}
```

The hub reads this at graph execution time. If `enabled` is not `true`, the integration is skipped — no code changes needed.

---

## Adding a New ISV Integration

### Step 1 — Update `assetsSrc/isv-agents.json`

Add your ISV entry. Set `"allowed": false` until the implementation is complete and reviewed.

```json
{
  "id": "dynatrace",
  "name": "Dynatrace",
  "description": "Instrument your application with observability, SLOs, and dashboards.",
  "allowed": false,
  "credentialFields": [
    { "key": "api_token",       "label": "API Token",       "type": "password" },
    { "key": "environment_url", "label": "Environment URL", "type": "text" }
  ],
  "stages": [
    "post_application_design",
    "post_infrastructure_design",
    "post_code_generation",
    "post_build_and_test"
  ]
}
```

Rules:
- `id` must be lowercase, no spaces
- `stages` must only contain values from the 8 valid stage hook points
- `credentialFields` drives the UI credential form — use `"type": "password"` for secrets
- Keep `"allowed": false` until your PR is merged and tested

### Step 2 — Create the agent directory

```
agents/integrations/{isv}/
    __init__.py
    application_design.py     ← one file per stage you declared in isv-agents.json
    code_generation.py
    build_and_test.py
```

Each file follows the same pattern as the Atlassian agents. Here's the template:

```python
# agents/integrations/dynatrace/application_design.py

from strands import Agent
from strands.models import BedrockModel
from agents.factory import create_stage_agent
from tools.integrations import read_s3_artifact, log_integration_action, log_audit_entry

SYSTEM_PROMPT = """\
You are the Dynatrace Application Design Integration Agent.

You read the application design artifacts from S3 and create a Dynatrace
monitoring configuration (SLOs, dashboards, synthetic monitors) for the project.

━━━ STEP 0: Read project context ━━━
Project name: {project_name} (passed in your task).
Workspace root: {workspace_root} (passed in your task).

━━━ STEP 1: Read the S3 artifact ━━━
Call read_s3_artifact with path:
  "{workspace_root}/aidlc-docs/inception/application-design/application-design.md"

━━━ STEP 2: Create Dynatrace configuration ━━━
[... your ISV-specific steps ...]

━━━ STEP 3: Log and mark complete ━━━
Call log_integration_action with outcome="approved" and action_type="dynatrace_config_created".
Call log_audit_entry to record the action.
Set stage_progress["dynatrace_application_design"] = "completed".
STOP immediately.
"""

TOOLS = [
    read_s3_artifact,
    log_integration_action,
    log_audit_entry,
    # add your ISV-specific MCP tools here
]


def create_dynatrace_application_design_agent(model: BedrockModel, session_manager=None) -> Agent:
    return create_stage_agent(
        stage_name="dynatrace_application_design",
        system_prompt=SYSTEM_PROMPT,
        tools=TOOLS,
        model=model,
        session_manager=session_manager,
    )
```

Key rules for the system prompt:
- Always read `project_name` and `workspace_root` from the task string (the hub passes these explicitly)
- Always call `log_integration_action` and `log_audit_entry` before stopping
- Always set `stage_progress["{isv}_{stage}"] = "completed"` and STOP — do not continue to the next stage
- If your integration needs user approval, use `present_approval_gate` + `human_input` (these are injected by the hub automatically in WebSocket mode)

### Step 3 — Register factories in `registry.py`

Add your imports and factory dict, then wire them in `_register_all_integrations`:

```python
# At the bottom of registry.py, after the Atlassian section:

# ---------------------------------------------------------------------------
# Dynatrace factory imports
# ---------------------------------------------------------------------------

from agents.integrations.dynatrace.application_design import create_dynatrace_application_design_agent
from agents.integrations.dynatrace.code_generation import create_dynatrace_code_generation_agent
from agents.integrations.dynatrace.build_and_test import create_dynatrace_build_and_test_agent

_DYNATRACE_FACTORIES: Dict[str, Callable] = {
    "post_application_design": create_dynatrace_application_design_agent,
    "post_code_generation":    create_dynatrace_code_generation_agent,
    "post_build_and_test":     create_dynatrace_build_and_test_agent,
}
```

Then update `_register_all_integrations` to wire the factories:

```python
def _register_all_integrations() -> None:
    entries = _load_manifest()
    for entry in entries:
        if not entry.get("allowed", False):
            continue
        integration_id = entry["id"]
        ...
        if integration_id == "atlassian":
            factories = _ATLASSIAN_FACTORIES
        elif integration_id == "dynatrace":          # ← add this block
            factories = _DYNATRACE_FACTORIES
        else:
            factories = {}
        ...
```

### Step 4 — Create the MCP proxy Lambda (if needed)

If your ISV has a REST API that needs to be called from the agent, create a Lambda proxy following the same pattern as `cdk/custom-resources/atlassian_mcp_proxy.py`.

Key points:
- The Lambda receives direct tool invocations from the AgentCore Gateway
- Extract `project_id` from the event for credential routing — use `_extract_project_id`
- Store credentials in Secrets Manager at `aidlc/projects/{project_uuid}/{isv}`
- Register the Lambda as a Gateway tool target in the CDK stack

If your ISV has an official MCP server (e.g. via `uvx`), you can configure it in `.kiro/settings/mcp.json` instead of writing a Lambda proxy.

### Step 5 — Add credential fields to the UI

The `credentialFields` array in `isv-agents.json` drives the UI credential form automatically. No frontend changes are needed — the platform reads the manifest and renders the form.

### Step 6 — Set `"allowed": true` when ready

Once your implementation is complete and all tests pass, flip `"allowed": true` in `isv-agents.json`. This is the single gate that controls whether the integration is registered at startup.

---

## Testing Approach

### Unit tests

Add tests in `code/tests/python/agent/` following the existing pattern.

Minimum coverage required:
- `create_{isv}_{stage}_agent(mock_model)` returns an `Agent` instance
- Agent has a non-empty `system_prompt`
- Agent's `tools` list contains the expected tools
- `registry.INTEGRATIONS` contains your ISV after import (with `allowed: true`)
- `get_agents_for_stage` returns your agent when enabled and skips it when disabled

Run tests from `code/agentcore-runtime/icode-agent/`:
```bash
python -m pytest ../../tests/python/agent/ -v --tb=short
```

### Integration smoke test

Before raising a PR, run a full workflow end-to-end with your integration enabled:

1. Set `"allowed": true` in `isv-agents.json` locally
2. Deploy to a dev environment: `./deploy.sh`
3. Start a workflow and verify:
   - Hub log shows `get_agents_for_stage returned 1 agents for post_{stage}`
   - Your agent runs and completes without errors
   - Expected ISV artifacts are created (dashboards, flags, etc.)
   - `stage_progress["hub_post_{stage}"] = "completed"` in the state file

Check CloudWatch logs at:
```
/aws/bedrock-agentcore/runtimes/strands_agent-{id}-DEFAULT
/aws/lambda/{isv}-mcp-proxy  (if you added a Lambda proxy)
```

Filter for `INTEGRATION_HUB` to see hub execution, and `PROXY` for Lambda proxy calls.

### Property-based tests (optional but encouraged)

Use `hypothesis` to verify filter correctness. See the existing optional tasks in `.kiro/specs/integration-hub-phase1/tasks.md` (tasks 2.5, 2.6, 4.2, 4.3) for examples.

---

## Branching Strategy

```
new-agentic-system          ← main branch, always deployable
    └── integration/{isv}   ← your feature branch
```

Branch naming: `integration/{isv-id}` — e.g. `integration/dynatrace`, `integration/launchdarkly`.

Branch from `new-agentic-system`:
```bash
git checkout new-agentic-system
git pull
git checkout -b integration/dynatrace
```

Keep your branch up to date:
```bash
git fetch origin
git rebase origin/new-agentic-system
```

Commit conventions:
```
feat(integration): add Dynatrace application design agent
feat(integration): register Dynatrace in registry
feat(proxy): add Dynatrace MCP proxy Lambda
test(integration): add Dynatrace agent unit tests
chore(manifest): set dynatrace allowed=true
```

---

## Checklist Before Raising an MR

- [ ] `isv-agents.json` entry added with correct `stages` and `credentialFields`
- [ ] Agent files created under `agents/integrations/{isv}/` — one per stage
- [ ] Factories registered in `registry.py` under `_register_all_integrations`
- [ ] MCP proxy Lambda created (if needed) and registered in CDK
- [ ] Unit tests added and passing (`python -m pytest ../../tests/python/agent/ -v`)
- [ ] End-to-end smoke test completed in a dev environment
- [ ] `"allowed": true` set in `isv-agents.json`
- [ ] `isv-agents.json` copied to `code/agentcore-runtime/icode-agent/isv-agents.json` (the deploy script does this automatically via `deploy.sh`)
- [ ] No changes to `orchestrator.py` — hub nodes are added automatically for all stages

---

## Raising the MR

Target branch: `new-agentic-system`

MR title format: `feat: add {ISV name} integration`

MR description should include:
- Which stages the integration participates in
- What artifacts it creates (e.g. "creates Dynatrace SLO dashboard after application design")
- Screenshot or log snippet showing the integration running end-to-end
- Link to the CloudWatch log showing `[INTEGRATION_HUB] Completed: {isv}` for at least one stage

Reviewers: tag the platform team. They will verify the `isv-agents.json` manifest, the agent system prompts, and the proxy Lambda before approving.

---

## Reference: Atlassian Implementation

The Atlassian integration is the reference implementation. Study these files:

| File | What to learn |
|------|--------------|
| `agents/integrations/atlassian/requirements.py` | System prompt structure, tool list, factory pattern |
| `agents/integrations/atlassian/user_stories.py` | How to create Jira issues from S3 artifacts |
| `agents/integrations/atlassian/workflow_planning.py` | How to handle HITL approval gates |
| `cdk/custom-resources/atlassian_mcp_proxy.py` | Lambda proxy pattern, credential routing, tool dispatch |
| `agents/integrations/registry.py` | How factories are registered and wired |
| `agents/integrations/hub.py` | How the hub invokes agents and injects HITL tools |
