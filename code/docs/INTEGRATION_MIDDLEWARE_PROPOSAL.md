# Integration Middleware Architecture Proposal

## Problem Statement

The platform will support multiple ISV integrations (Atlassian, LaunchDarkly, Dynatrace, ControlMonkey, etc.) that need to:
- Hook into various SDLC stages
- Be enabled/disabled per project via config
- Scale to N integrations without graph explosion
- Work without redeploying code when adding new integrations

Current approach (hardcoded Atlassian agents in graph) doesn't scale.

---

## Proposed Architecture: Integration Middleware Layer

### Concept

Replace individual integration graph nodes with **generic integration hub nodes** that dynamically run enabled integrations.

### Graph Structure

**Before (current - doesn't scale)**:
```
requirements_analysis 
  → atlassian_requirements 
    → launchdarkly_requirements 
      → dynatrace_requirements 
        → user_stories
```
*Problem*: N integrations = N nodes, N edges, N conditional checks

**After (proposed - scales to any N)**:
```
requirements_analysis 
  → integration_hub(stage="post_requirements") 
    → user_stories
```

The `integration_hub` node:
1. Reads config to find enabled integrations
2. Looks up which integration agents subscribe to `post_requirements`
3. Runs each enabled subscriber sequentially
4. Passes control to next SDLC stage

---

## Implementation Components

### 1. Integration Registry

**File**: `agents/integrations/registry.py`

```python
"""Central registry of all available integration agents."""

from typing import Callable, Dict, List
from dataclasses import dataclass

@dataclass
class IntegrationAgent:
    id: str  # e.g., "atlassian", "launchdarkly"
    name: str
    description: str
    factory: Callable  # Function that creates the agent
    subscribes_to: List[str]  # Stage hook points

# Global registry
_REGISTRY: Dict[str, IntegrationAgent] = {}

def register_integration(agent: IntegrationAgent):
    """Register an integration agent."""
    _REGISTRY[agent.id] = agent

def get_enabled_integrations(config: dict) -> List[str]:
    """Return list of enabled integration IDs from config."""
    integrations_config = config.get("integrations", {}).get("config", {})
    return [
        integration_id
        for integration_id, settings in integrations_config.items()
        if settings.get("enabled", False)
    ]

def get_agents_for_stage(stage: str, config: dict) -> List[tuple[str, Callable]]:
    """Return [(id, factory)] for all enabled integrations that subscribe to this stage."""
    enabled = get_enabled_integrations(config)
    return [
        (agent.id, agent.factory)
        for integration_id, agent in _REGISTRY.items()
        if integration_id in enabled and stage in agent.subscribes_to
    ]

# Register all integrations at module load
def _register_all():
    from agents.integrations.atlassian.requirements import create_atlassian_requirements_agent
    from agents.integrations.atlassian.user_stories import create_atlassian_user_stories_agent
    # ... (import all integration agent factories)
    
    # Atlassian agents
    register_integration(IntegrationAgent(
        id="atlassian",
        name="Atlassian (Confluence + Jira)",
        description="Sync SDLC artifacts to Atlassian Cloud",
        factory=create_atlassian_requirements_agent,
        subscribes_to=["post_requirements"]
    ))
    register_integration(IntegrationAgent(
        id="atlassian",
        name="Atlassian",
        factory=create_atlassian_user_stories_agent,
        subscribes_to=["post_user_stories"]
    ))
    
    # Future: LaunchDarkly
    # register_integration(IntegrationAgent(
    #     id="launchdarkly",
    #     name="LaunchDarkly",
    #     factory=create_launchdarkly_code_generation_agent,
    #     subscribes_to=["post_code_generation"]
    # ))

_register_all()
```

### 2. Integration Hub Agent

**File**: `agents/integrations/hub.py`

```python
"""Generic integration hub that runs enabled integration agents for a stage."""

from strands import Agent
from strands.models import BedrockModel
from agents.factory import create_stage_agent
from agents.integrations.registry import get_agents_for_stage

def create_integration_hub_agent(stage: str, model: BedrockModel) -> Agent:
    """Create a hub agent that runs all enabled integrations for a given stage.
    
    Args:
        stage: The hook point (e.g., "post_requirements", "post_code_generation")
        model: The Bedrock model to use for sub-agents
    
    Returns:
        A Strands Agent that orchestrates integration agents for this stage.
    """
    
    SYSTEM_PROMPT = f"""\
You are the Integration Hub for stage "{stage}".

Your job is to run all enabled integration agents for this stage hook point.

STEPS:
1. Check SharedState for the list of integration agents to run:
   state["_integration_agents_for_{stage}"]
   
2. If the list is empty:
   - Output: "No integrations enabled for {stage}. Passing control to next stage."
   - Set stage_progress["integration_hub_{stage}"] = "completed"
   - STOP
   
3. For each agent in the list:
   - Output: "Running {{integration_name}} integration..."
   - Execute the agent
   - If agent fails, log error but continue to next agent (fail-soft)
   
4. After all agents complete:
   - Set stage_progress["integration_hub_{stage}"] = "completed"
   - STOP

IMPORTANT: You are a coordinator, not an integration agent. You do not directly
interact with external services — you delegate to integration-specific agents.
"""
    
    return create_stage_agent(
        stage_name=f"integration_hub_{stage}",
        system_prompt=SYSTEM_PROMPT,
        tools=[],  # Hub doesn't need tools; sub-agents have them
        model=model,
    )
```

**Alternative (if Strands doesn't support dynamic sub-agent execution)**:

Make the hub a **Python function node**, not an LLM agent:

```python
def create_integration_hub_node(stage: str, model: BedrockModel):
    """Create a function node that runs integration agents programmatically."""
    
    def run_integration_hub(state: dict):
        """Execute all enabled integration agents for this stage."""
        import logging
        logger = logging.getLogger(__name__)
        
        # Get enabled agents for this stage
        agents_to_run = get_agents_for_stage(stage, state)
        
        if not agents_to_run:
            logger.info(f"[INTEGRATION_HUB] No integrations enabled for {stage}")
            state["stage_progress"][f"integration_hub_{stage}"] = "completed"
            return state
        
        logger.info(f"[INTEGRATION_HUB] Running {len(agents_to_run)} integrations for {stage}")
        
        # Run each enabled integration agent
        for integration_id, agent_factory in agents_to_run:
            logger.info(f"[INTEGRATION_HUB] Starting {integration_id} for {stage}")
            try:
                agent = agent_factory(model)
                result = agent.run(state)  # Synchronous execution
                logger.info(f"[INTEGRATION_HUB] {integration_id} completed successfully")
            except Exception as e:
                logger.error(f"[INTEGRATION_HUB] {integration_id} failed: {e}", exc_info=True)
                # Fail-soft: continue to next integration
        
        state["stage_progress"][f"integration_hub_{stage}"] = "completed"
        return state
    
    return run_integration_hub
```

### 3. Orchestrator Changes

**File**: `orchestrator.py`

**Before (current)**:
```python
builder.add_edge("requirements_analysis", "atlassian_requirements")
builder.add_edge("atlassian_requirements", "user_stories", condition=...)
builder.add_edge("atlassian_requirements", "workflow_planning", condition=...)
# ... repeat for every integration × every stage
```

**After (proposed)**:
```python
from agents.integrations.hub import create_integration_hub_node

# Add hub nodes
hub_post_requirements = create_integration_hub_node("post_requirements", model)
hub_post_user_stories = create_integration_hub_node("post_user_stories", model)
hub_post_workflow_planning = create_integration_hub_node("post_workflow_planning", model)
# ... one hub per insertion point

builder.add_node(hub_post_requirements, "integration_hub_post_requirements")
builder.add_node(hub_post_user_stories, "integration_hub_post_user_stories")
# ...

# Wire hubs into graph
builder.add_edge("requirements_analysis", "integration_hub_post_requirements")
builder.add_edge("integration_hub_post_requirements", "user_stories", condition=...)
builder.add_edge("integration_hub_post_requirements", "workflow_planning", condition=...)

builder.add_edge("user_stories", "integration_hub_post_user_stories")
builder.add_edge("integration_hub_post_user_stories", "workflow_planning")
# ...
```

**Graph becomes**:
```
requirements_analysis → hub_post_requirements → user_stories → hub_post_user_stories → ...
```

**Key benefit**: Adding LaunchDarkly requires:
1. Write LaunchDarkly agent(s)
2. Register them in `registry.py`
3. **Zero changes to orchestrator.py**

---

## Configuration Format

### S3: `{projectId}/integrations/config.json`

```json
{
  "integrations": {
    "config": {
      "atlassian": {
        "enabled": true
      },
      "launchdarkly": {
        "enabled": true
      },
      "dynatrace": {
        "enabled": false
      },
      "controlmonkey": {
        "enabled": true
      }
    }
  }
}
```

### Secrets Manager: Per-Integration

Each integration gets its own secret:
- `aidlc/projects/{projectId}/atlassian`
- `aidlc/projects/{projectId}/launchdarkly`
- `aidlc/projects/{projectId}/dynatrace`
- `aidlc/projects/{projectId}/controlmonkey`

---

## Stage Hook Points (Registry)

Define standard insertion points where integrations can subscribe:

| Hook Point | When | Typical Use Cases |
|------------|------|-------------------|
| `post_requirements` | After requirements analysis completes | Sync requirements doc (Atlassian) |
| `post_user_stories` | After user stories completes | Create Jira epics/stories (Atlassian) |
| `post_workflow_planning` | After workflow planning completes | Create sprints (Atlassian) |
| `post_application_design` | After application design completes | Sync architecture docs (Atlassian) |
| `post_units_generation` | After units generation completes | Link units to stories (Atlassian) |
| `post_functional_design` | After functional design per unit | Update unit specs (Atlassian) |
| `post_code_generation` | After code generation per unit | Create feature flags (LaunchDarkly), link commits (Atlassian) |
| `post_build_and_test` | After build & test completes | Setup monitoring (Dynatrace), validate IaC (ControlMonkey) |

**Each integration declares which hooks it subscribes to** in its registry entry.

---

## Adding a New Integration (Example: LaunchDarkly)

### Step 1: Create Agent(s)

**File**: `agents/integrations/launchdarkly/code_generation.py`

```python
"""LaunchDarkly Code Generation Integration Agent."""

from strands import Agent
from strands.models import BedrockModel
from agents.factory import create_stage_agent

SYSTEM_PROMPT = """\
You are the LaunchDarkly Code Generation Integration Agent.

STEP 1: Read the generated code artifacts from S3
STEP 2: Identify feature toggles in the code
STEP 3: Create corresponding feature flags in LaunchDarkly via API
STEP 4: Log action and mark complete
"""

def create_launchdarkly_code_generation_agent(model: BedrockModel) -> Agent:
    return create_stage_agent(
        stage_name="launchdarkly_code_generation",
        system_prompt=SYSTEM_PROMPT,
        tools=[...],  # LaunchDarkly API tools
        model=model,
    )
```

### Step 2: Register in Registry

**File**: `agents/integrations/registry.py`

```python
from agents.integrations.launchdarkly.code_generation import create_launchdarkly_code_generation_agent

register_integration(IntegrationAgent(
    id="launchdarkly",
    name="LaunchDarkly",
    description="Feature flag management",
    factory=create_launchdarkly_code_generation_agent,
    subscribes_to=["post_code_generation"]  # Only runs after code gen
))
```

### Step 3: Add to UI

**File**: `ui-frontend/public/isv-agents.json`

```json
{
  "id": "launchdarkly",
  "name": "LaunchDarkly",
  "description": "Manage feature flags for generated code",
  "allowed": true,
  "credentialFields": [
    { "key": "api_token", "label": "API Token", "type": "password" },
    { "key": "project_key", "label": "Project Key", "type": "text" }
  ]
}
```

### Step 4: Done!

No changes to:
- ❌ Orchestrator graph
- ❌ Other integration agents
- ❌ Config API

User enables LaunchDarkly via UI → hub automatically runs it at the `post_code_generation` hook.

---

## Execution Flow Example

**Scenario**: Project has Atlassian and LaunchDarkly enabled.

### Graph Execution

```
1. requirements_analysis (SDLC agent)
     ↓
2. integration_hub_post_requirements
     - Checks config: atlassian=enabled, launchdarkly=enabled
     - Looks up registry: who subscribes to "post_requirements"?
     - Finds: atlassian_requirements
     - Runs: atlassian_requirements_agent
     - LaunchDarkly has no agent for this stage, skips
     - Marks hub as complete
     ↓
3. user_stories (SDLC agent)
     ↓
4. integration_hub_post_user_stories
     - Runs: atlassian_user_stories_agent
     ↓
... (continues through stages) ...
     ↓
N. code_generation (SDLC agent)
     ↓
N+1. integration_hub_post_code_generation
     - Checks config: both enabled
     - Looks up registry: who subscribes to "post_code_generation"?
     - Finds: atlassian_code_generation, launchdarkly_code_generation
     - Runs: atlassian_code_generation_agent
     - Runs: launchdarkly_code_generation_agent
     - Marks hub as complete
```

---

## Benefits

| Requirement | How This Scales |
|-------------|-----------------|
| **N integrations** | ✅ One registry entry per integration |
| **M hook points** | ✅ M hub nodes (fixed, regardless of N) |
| **Dynamic config** | ✅ Hub reads config at runtime |
| **No redeployment** | ✅ New integration = register + deploy new agent only |
| **Fail-soft** | ✅ Hub catches exceptions, continues to next integration |
| **Audit trail** | ✅ Hub logs which integrations ran |

---

## Comparison to Current Approach

| Aspect | Current (Atlassian-only) | Proposed (Middleware) |
|--------|-------------------------|----------------------|
| **Graph nodes for 3 integrations** | 24 nodes (8 per integration) | 8 hub nodes (reused by all) |
| **Edges for 3 integrations** | ~48 edges (2 per node × 24) | ~16 edges (2 per hub) |
| **Add 4th integration** | +8 nodes, +16 edges, redeploy orchestrator | +0 nodes, +0 edges, just register |
| **Config check** | None (agents always run) | Hub checks config before running |
| **Maintenance** | O(N×M) complexity | O(M) complexity |

---

## Alternative: Event-Driven (Future Evolution)

If the hub pattern works well, we could evolve to full event-driven architecture:

```python
# SDLC agents emit events
emit_event("requirements_completed", state)

# Integration agents subscribe
@subscribe("requirements_completed", integration="atlassian")
def on_requirements_completed(state):
    # sync to Confluence
    ...
```

This is more flexible but requires deeper framework changes. The hub pattern is the stepping stone.

---

## Decision Needed

1. **Hub as LLM agent** (delegates to sub-agents via prompt) or **Python function** (programmatic execution)?
2. **Fail-fast** (one integration fails → stop) or **fail-soft** (log error, continue)?
3. **Parallel** (run integrations concurrently) or **sequential** (one at a time)?
4. **Order** (if sequential): alphabetical, config order, or priority field in registry?
