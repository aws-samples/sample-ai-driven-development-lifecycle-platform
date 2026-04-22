# Integration Hub Architecture Design

## Overview

This document describes the **Integration Hub Pattern** — a scalable, configuration-driven architecture for enabling multiple ISV agents (Atlassian, LaunchDarkly, Dynatrace, ControlMonkey) to participate in the AI-SDLC workflow at specific stages.

**Key Design Goals**:
1. **Scalable**: Adding a new integration requires NO changes to orchestrator code
2. **Configurable**: Each project can enable/disable integrations and customize which stages they participate in
3. **Fail-soft**: One integration failure doesn't block the entire workflow
4. **Auditable**: All integration actions are logged and traceable

---

## Problem Statement

### Current State (Atlassian-only, Hardcoded)

```
requirements_analysis
  → atlassian_requirements
    → user_stories
      → atlassian_user_stories
        → workflow_planning
          → atlassian_workflow_planning
            → ...
```

**Issues**:
- ❌ Atlassian nodes hardcoded in graph (orchestrator.py lines 788-828)
- ❌ No enable/disable mechanism (agents always run)
- ❌ Adding LaunchDarkly requires 8+ code changes to orchestrator
- ❌ N integrations × M stages = O(N×M) graph complexity

### Desired State (Multi-Integration, Dynamic)

```
requirements_analysis
  → integration_hub_post_requirements
      ├─ atlassian_requirements_agent (if enabled)
      ├─ launchdarkly_design_agent (if enabled)
      └─ dynatrace_design_agent (if enabled)
    → user_stories
      → integration_hub_post_user_stories
          ├─ atlassian_user_stories_agent (if enabled)
          └─ ...
```

**Benefits**:
- ✅ Hub nodes are generic (8 hubs for any N integrations)
- ✅ Config-driven (enabled flag + stage subscriptions)
- ✅ Adding integration = register + deploy agent only
- ✅ O(M) graph complexity (M = number of stages)

---

## Architecture Overview

### Component Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                        SDLC Orchestrator                        │
│  (orchestrator.py)                                              │
│                                                                 │
│  ┌─────────┐      ┌───────────┐      ┌─────────┐              │
│  │ Req     │──────▶│ Hub Post  │──────▶│ User    │              │
│  │ Analysis│      │ Req       │      │ Stories │              │
│  └─────────┘      └─────┬─────┘      └─────────┘              │
│                          │                                      │
└──────────────────────────┼──────────────────────────────────────┘
                           │
                           ▼
           ┌───────────────────────────────┐
           │   Integration Hub Node        │
           │   (hub.py)                    │
           │                               │
           │  1. Read config               │
           │  2. Query registry            │
           │  3. Run enabled agents        │
           └───────────┬───────────────────┘
                       │
         ┌─────────────┼─────────────┐
         │             │             │
         ▼             ▼             ▼
    ┌────────┐   ┌──────────┐   ┌─────────┐
    │Atlassian│   │LaunchDark│   │Dynatrace│
    │ Agent  │   │ly Agent  │   │ Agent   │
    └────┬───┘   └────┬─────┘   └────┬────┘
         │            │              │
         ▼            ▼              ▼
    ┌────────────────────────────────────┐
    │      Integration Registry          │
    │      (registry.py)                 │
    │                                    │
    │  • Atlassian → 8 stages            │
    │  • LaunchDarkly → 2 stages         │
    │  • Dynatrace → 4 stages            │
    │  • ControlMonkey → 3 stages        │
    └────────────────────────────────────┘
```

---

## Stage Mapping for Each Integration

### Stage Hook Points

The SDLC defines **8 strategic insertion points** where integrations can participate:

```
Inception Phase:
├─ post_requirements_analysis
├─ post_user_stories
├─ post_workflow_planning
├─ post_application_design
└─ post_units_generation

Construction Phase (per-unit loop):
├─ post_functional_design
├─ post_code_generation
└─ post_build_and_test
```

### Integration Participation Matrix

| Integration | Stages | Purpose |
|-------------|--------|---------|
| **Atlassian** | All 8 stages | Documentation + work tracking at every step |
| **LaunchDarkly** | `post_application_design`, `post_code_generation` | Feature flag planning + creation |
| **Dynatrace** | `post_application_design`, `post_infrastructure_design`, `post_code_generation`, `post_build_and_test` | Observability planning + instrumentation |
| **ControlMonkey** | `post_infrastructure_design`, `post_code_generation`, `post_build_and_test` | IaC validation + compliance |

### Detailed Stage Breakdown

#### Atlassian (Confluence + Jira)

```mermaid
graph LR
    A[requirements_analysis] --> B[Hub]
    B --> C[atlassian_requirements]
    C --> D[Actions]
    D --> E1[Create Confluence<br/>Requirements page]
    D --> E2[Add pending-review label]
    D --> E3[Wait for approval]
    
    F[user_stories] --> G[Hub]
    G --> H[atlassian_user_stories]
    H --> I[Actions]
    I --> I1[Create Jira epics]
    I --> I2[Create Jira stories]
    I --> I3[Link stories to epics]
    
    J[workflow_planning] --> K[Hub]
    K --> L[atlassian_workflow]
    L --> M[Actions]
    M --> M1[Create sprints]
    M --> M2[Assign stories<br/>to sprints]
    
    N[code_generation] --> O[Hub]
    O --> P[atlassian_code_gen]
    P --> Q[Actions]
    Q --> Q1[Link code to<br/>Jira issues]
    Q --> Q2[Update issue status]
```

**Atlassian Agent Actions by Stage**:

| Stage | Agent | Actions |
|-------|-------|---------|
| `post_requirements_analysis` | `atlassian_requirements` | • Create Confluence "Requirements" page<br/>• Add "pending-review" label<br/>• Wait for user to add "approved" label |
| `post_user_stories` | `atlassian_user_stories` | • Parse stories.md<br/>• Create Jira epics and stories<br/>• Store issue keys in state |
| `post_workflow_planning` | `atlassian_workflow_planning` | • Get Jira board<br/>• Create sprint<br/>• List backlog<br/>• Assign stories to sprint |
| `post_application_design` | `atlassian_application_design` | • Create Confluence "Architecture" page<br/>• Add design diagrams<br/>• Approval gate |
| `post_units_generation` | `atlassian_units` | • Link units to existing stories<br/>• Create sub-tasks for units |
| `post_functional_design` | `atlassian_functional_design` | • Create Confluence page per unit<br/>• Add functional spec |
| `post_code_generation` | `atlassian_code_generation` | • Comment on Jira issues with code links<br/>• Transition issues to "In Progress" |
| `post_build_and_test` | `atlassian_build_and_test` | • Create Confluence test report<br/>• Update Jira with test results<br/>• Transition to "Ready for Review" |

---

#### LaunchDarkly (Feature Flags)

```mermaid
graph LR
    A[application_design] --> B[Hub]
    B --> C[launchdarkly_design]
    C --> D[Actions]
    D --> D1[Read design artifacts]
    D --> D2[Identify features<br/>needing flags]
    D --> D3[Plan flagging strategy]
    
    E[code_generation] --> F[Hub]
    F --> G[launchdarkly_code_gen]
    G --> H[Actions]
    H --> H1[Scan code for<br/>feature toggles]
    H --> H2[Create flags in<br/>LaunchDarkly]
    H --> H3[Inject flag keys<br/>into code]
    H --> H4[Generate dashboard link]
```

**LaunchDarkly Agent Actions**:

| Stage | Agent | Actions |
|-------|-------|---------|
| `post_application_design` | `launchdarkly_design` | • Read application-design.md<br/>• Identify features that need progressive rollout<br/>• Document flagging strategy |
| `post_code_generation` | `launchdarkly_code_generation` | • Scan generated code for conditionals<br/>• Create feature flags in LaunchDarkly<br/>• Inject flag SDK and flag keys<br/>• Store flag keys in state for dashboard |

**Example Use Case**:
- Design stage identifies: "OAuth login should be behind a flag for gradual rollout"
- Code gen stage:
  - Detects OAuth code
  - Creates flag `enable-oauth-login` in LaunchDarkly
  - Injects: `if (launchDarkly.variation('enable-oauth-login', false)) { ... }`

---

#### Dynatrace (APM/Observability)

```mermaid
graph LR
    A[application_design] --> B[Hub]
    B --> C[dynatrace_design]
    C --> D[Actions]
    D --> D1[Define SLOs/SLIs]
    D --> D2[Plan instrumentation<br/>strategy]
    
    E[infrastructure_design] --> F[Hub]
    F --> G[dynatrace_infrastructure]
    G --> H[Actions]
    H --> H1[Configure infra<br/>monitoring]
    H --> H2[Set up alerts]
    
    I[code_generation] --> J[Hub]
    J --> K[dynatrace_code_gen]
    K --> L[Actions]
    L --> L1[Inject OneAgent<br/>into code]
    L --> L2[Add custom metrics]
    L --> L3[Configure tracing]
    
    M[build_and_test] --> N[Hub]
    N --> O[dynatrace_build_test]
    O --> P[Actions]
    P --> P1[Create dashboards]
    P --> P2[Validate instrumentation]
    P --> P3[Set up synthetics]
```

**Dynatrace Agent Actions**:

| Stage | Agent | Actions |
|-------|-------|---------|
| `post_application_design` | `dynatrace_design` | • Read architecture docs<br/>• Define key transactions (SLIs)<br/>• Define SLOs (latency < 200ms, etc.) |
| `post_infrastructure_design` | `dynatrace_infrastructure` | • Configure host monitoring<br/>• Set up cloud integration (AWS/Azure)<br/>• Create alert policies |
| `post_code_generation` | `dynatrace_code_generation` | • Inject Dynatrace SDK/agent<br/>• Add custom metrics for key transactions<br/>• Configure distributed tracing |
| `post_build_and_test` | `dynatrace_build_test` | • Create dashboards for application<br/>• Set up synthetic monitors for endpoints<br/>• Validate instrumentation is working |

**Example Use Case**:
- Design stage: "Track API response time, error rate, DB query performance"
- Infra stage: Configures Dynatrace to monitor EC2 instances
- Code gen stage: Injects `dynatrace-oneagent` and custom metrics
- Build stage: Creates dashboard showing response time graphs

---

#### ControlMonkey (IaC Governance)

```mermaid
graph LR
    A[infrastructure_design] --> B[Hub]
    B --> C[controlmonkey_infra]
    C --> D[Actions]
    D --> D1[Read Terraform plan]
    D --> D2[Validate against<br/>policies]
    D --> D3[Check security<br/>misconfigs]
    
    E[code_generation] --> F[Hub]
    F --> G[controlmonkey_code_gen]
    G --> H[Actions]
    H --> H1[Scan IaC code]
    H --> H2[Check IAM policies]
    H --> H3[Enforce cost limits]
    
    I[build_and_test] --> J[Hub]
    J --> K[controlmonkey_build_test]
    K --> L[Actions]
    L --> L1[Pre-deployment<br/>validation]
    L --> L2[Compliance report]
    L --> L3[Approval workflow]
```

**ControlMonkey Agent Actions**:

| Stage | Agent | Actions |
|-------|-------|---------|
| `post_infrastructure_design` | `controlmonkey_infra` | • Read infra design artifacts<br/>• Validate Terraform/CDK against org policies<br/>• Flag security issues (open SGs, etc.) |
| `post_code_generation` | `controlmonkey_code_generation` | • Scan generated IaC code<br/>• Check IAM policies for over-permissions<br/>• Enforce cost guardrails |
| `post_build_and_test` | `controlmonkey_build_test` | • Final compliance check<br/>• Generate audit report<br/>• Create approval workflow if risky changes detected |

**Example Use Case**:
- Infra design stage: AI generates Terraform with overly permissive security group
- ControlMonkey detects: "Security group allows 0.0.0.0/0 on port 22"
- Blocks workflow, suggests fix
- User approves exception or AI regenerates with tighter rules

---

## Configuration Schema

### File: `{projectId}/integrations/config.json`

```json
{
  "integrations": {
    "config": {
      "atlassian": {
        "enabled": true,
        "stages": [
          "post_requirements_analysis",
          "post_user_stories",
          "post_workflow_planning",
          "post_application_design",
          "post_units_generation",
          "post_functional_design",
          "post_code_generation",
          "post_build_and_test"
        ]
      },
      "launchdarkly": {
        "enabled": true,
        "stages": [
          "post_application_design",
          "post_code_generation"
        ]
      },
      "dynatrace": {
        "enabled": true,
        "stages": [
          "post_application_design",
          "post_infrastructure_design",
          "post_code_generation",
          "post_build_and_test"
        ]
      },
      "controlmonkey": {
        "enabled": false,
        "stages": [
          "post_infrastructure_design",
          "post_code_generation",
          "post_build_and_test"
        ]
      }
    }
  }
}
```

**Field Definitions**:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `enabled` | boolean | Yes | Master switch for the integration |
| `stages` | string[] | No | Array of stage hook points. If omitted, uses defaults from registry |

**Behavior**:
- If `enabled: false`, integration is completely skipped (even if `stages` is defined)
- If `enabled: true` and `stages` is omitted, uses default stages from registry
- If `enabled: true` and `stages` is provided, overrides defaults

---

### Credentials (Secrets Manager)

Each integration has its own secret:

```
aidlc/projects/{projectId}/atlassian
aidlc/projects/{projectId}/launchdarkly
aidlc/projects/{projectId}/dynatrace
aidlc/projects/{projectId}/controlmonkey
```

**Secret Format** (example for LaunchDarkly):

```json
{
  "api_token": "api-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "project_key": "my-project",
  "environment": "production"
}
```

---

## Implementation

### 1. Integration Registry

**File**: `code/agentcore-runtime/icode-agent/agents/integrations/registry.py`

```python
"""Central registry of all integrations and their stage subscriptions."""

from typing import List, Callable, Dict
from dataclasses import dataclass
import logging

logger = logging.getLogger(__name__)

@dataclass
class IntegrationDefinition:
    """Defines an integration and its stage subscriptions."""
    id: str
    name: str
    description: str
    default_stages: List[str]
    agent_factories: Dict[str, Callable]  # stage_name -> factory function


# ============================================================================
# Global Registry
# ============================================================================

INTEGRATIONS: Dict[str, IntegrationDefinition] = {}


def register_integration(definition: IntegrationDefinition):
    """Register an integration in the global registry."""
    INTEGRATIONS[definition.id] = definition
    logger.info(f"[REGISTRY] Registered integration: {definition.id} ({len(definition.agent_factories)} agents)")


def get_agents_for_stage(stage_name: str, state: dict, model) -> List[tuple[str, object]]:
    """Get all enabled integration agents for a given stage.
    
    Args:
        stage_name: The stage hook point (e.g., "post_requirements_analysis")
        state: The SharedState dictionary
        model: The Bedrock model instance
    
    Returns:
        List of (integration_id, agent_instance) tuples
    """
    integrations_config = state.get("integrations", {}).get("config", {})
    agents = []
    
    for integration_id, integration_def in INTEGRATIONS.items():
        integration_config = integrations_config.get(integration_id, {})
        
        # Check if enabled
        if not integration_config.get("enabled", False):
            logger.debug(f"[REGISTRY] {integration_id} is disabled, skipping")
            continue
        
        # Get stages for this integration (from config or defaults)
        configured_stages = integration_config.get("stages")
        stages = configured_stages if configured_stages else integration_def.default_stages
        
        # Check if this integration subscribes to this stage
        if stage_name not in stages:
            logger.debug(f"[REGISTRY] {integration_id} does not subscribe to {stage_name}")
            continue
        
        # Get the agent factory for this stage
        factory = integration_def.agent_factories.get(stage_name)
        if factory is None:
            logger.warning(
                f"[REGISTRY] {integration_id} subscribes to {stage_name} but no agent factory found"
            )
            continue
        
        # Create the agent instance
        logger.info(f"[REGISTRY] Creating agent: {integration_id} for {stage_name}")
        agent = factory(model)
        agents.append((integration_id, agent))
    
    logger.info(f"[REGISTRY] Found {len(agents)} agents for {stage_name}")
    return agents


# ============================================================================
# Registration (imported at module load time)
# ============================================================================

def _register_all_integrations():
    """Import and register all integrations."""
    
    # Atlassian
    from agents.integrations.atlassian.requirements import create_atlassian_requirements_agent
    from agents.integrations.atlassian.user_stories import create_atlassian_user_stories_agent
    from agents.integrations.atlassian.workflow_planning import create_atlassian_workflow_planning_agent
    from agents.integrations.atlassian.application_design import create_atlassian_application_design_agent
    from agents.integrations.atlassian.units import create_atlassian_units_agent
    from agents.integrations.atlassian.functional_design import create_atlassian_functional_design_agent
    from agents.integrations.atlassian.code_generation import create_atlassian_code_generation_agent
    from agents.integrations.atlassian.build_and_test import create_atlassian_build_and_test_agent
    
    register_integration(IntegrationDefinition(
        id="atlassian",
        name="Atlassian (Jira + Confluence)",
        description="Sync SDLC artifacts to Atlassian Cloud for documentation and work tracking",
        default_stages=[
            "post_requirements_analysis",
            "post_user_stories",
            "post_workflow_planning",
            "post_application_design",
            "post_units_generation",
            "post_functional_design",
            "post_code_generation",
            "post_build_and_test"
        ],
        agent_factories={
            "post_requirements_analysis": create_atlassian_requirements_agent,
            "post_user_stories": create_atlassian_user_stories_agent,
            "post_workflow_planning": create_atlassian_workflow_planning_agent,
            "post_application_design": create_atlassian_application_design_agent,
            "post_units_generation": create_atlassian_units_agent,
            "post_functional_design": create_atlassian_functional_design_agent,
            "post_code_generation": create_atlassian_code_generation_agent,
            "post_build_and_test": create_atlassian_build_and_test_agent,
        }
    ))
    
    # LaunchDarkly
    # from agents.integrations.launchdarkly.design import create_launchdarkly_design_agent
    # from agents.integrations.launchdarkly.code_generation import create_launchdarkly_code_generation_agent
    # 
    # register_integration(IntegrationDefinition(
    #     id="launchdarkly",
    #     name="LaunchDarkly",
    #     description="Feature flag management for progressive delivery",
    #     default_stages=["post_application_design", "post_code_generation"],
    #     agent_factories={
    #         "post_application_design": create_launchdarkly_design_agent,
    #         "post_code_generation": create_launchdarkly_code_generation_agent,
    #     }
    # ))
    
    # Dynatrace
    # (similar pattern)
    
    # ControlMonkey
    # (similar pattern)


# Auto-register on module import
_register_all_integrations()
```

---

### 2. Integration Hub Node

**File**: `code/agentcore-runtime/icode-agent/agents/integrations/hub.py`

```python
"""Integration hub that dynamically runs enabled integrations for a stage."""

import logging
from typing import Callable

logger = logging.getLogger(__name__)


def create_integration_hub_node(stage_name: str) -> Callable:
    """Create a hub function node for a specific stage.
    
    The hub node:
    1. Reads config to find enabled integrations
    2. Queries registry for agents that subscribe to this stage
    3. Runs each agent sequentially
    4. Fails soft (logs errors, continues to next agent)
    5. Persists state after all agents complete
    
    Args:
        stage_name: The stage hook point (e.g., "post_requirements_analysis")
    
    Returns:
        A function that can be added as a graph node via builder.add_node()
    """
    
    def run_integration_hub(state: dict):
        """Execute all enabled integration agents for this stage."""
        from agents.integrations.registry import get_agents_for_stage
        from config.model import create_model
        from tools.state import _state_to_markdown, _persist_via_gateway
        
        hub_stage_name = f"hub_{stage_name}"
        logger.info(f"[INTEGRATION_HUB] Entering: {stage_name}")
        
        # Get model
        model = create_model()
        
        # Get agents to run for this stage
        agents_to_run = get_agents_for_stage(stage_name, state, model)
        
        if not agents_to_run:
            logger.info(f"[INTEGRATION_HUB] No integrations enabled for {stage_name}")
            state["stage_progress"][hub_stage_name] = "skipped"
            return state
        
        logger.info(f"[INTEGRATION_HUB] Running {len(agents_to_run)} integrations for {stage_name}")
        
        # Run each integration agent sequentially
        for integration_id, agent in agents_to_run:
            logger.info(f"[INTEGRATION_HUB] Starting: {integration_id}")
            
            try:
                # Run the agent with current state
                # Agent modifies state in-place and returns it
                result = agent.run(state)
                
                if result is not None and isinstance(result, dict):
                    state = result
                
                logger.info(f"[INTEGRATION_HUB] Completed: {integration_id}")
                
            except Exception as e:
                logger.error(
                    f"[INTEGRATION_HUB] {integration_id} FAILED: {e}",
                    exc_info=True
                )
                
                # Fail-soft: log error but continue to next integration
                errors = state.setdefault("integrations", {}).setdefault("errors", [])
                errors.append({
                    "stage": stage_name,
                    "integration": integration_id,
                    "error": str(e),
                    "error_type": type(e).__name__
                })
                
                # Log to audit
                try:
                    from tools.audit import log_audit_entry
                    log_audit_entry(
                        tool_context={"invocation_state": state},
                        stage=stage_name,
                        entry_type="integration_error",
                        content=f"Integration {integration_id} failed: {e}"
                    )
                except Exception:
                    pass  # Best effort
        
        # Mark hub as complete
        state["stage_progress"][hub_stage_name] = "completed"
        logger.info(f"[INTEGRATION_HUB] Completed hub: {stage_name}")
        
        # Persist state after all integrations
        mcp_client = state.get("_mcp_client")
        session_id = state.get("_session_id")
        if mcp_client and session_id:
            try:
                md_content = _state_to_markdown(state)
                _persist_via_gateway(mcp_client, session_id, md_content)
                logger.info(f"[INTEGRATION_HUB] State persisted after {stage_name}")
            except Exception as e:
                logger.error(f"[INTEGRATION_HUB] Failed to persist state: {e}")
        
        return state
    
    # Set a readable name for debugging
    run_integration_hub.__name__ = f"integration_hub_{stage_name}"
    
    return run_integration_hub
```

---

### 3. Orchestrator Changes

**File**: `code/agentcore-runtime/icode-agent/orchestrator.py`

```python
# At the top, add import
from agents.integrations.hub import create_integration_hub_node

def build_sdlc_graph(shared_state, model=None, interactive=False, session_manager=None):
    """Construct the SDLC workflow graph with integration hubs."""
    
    # ... existing code for creating SDLC agents ...
    
    # ========================================================================
    # Create Integration Hub Nodes
    # ========================================================================
    
    hub_nodes = {
        "post_requirements_analysis": create_integration_hub_node("post_requirements_analysis"),
        "post_user_stories": create_integration_hub_node("post_user_stories"),
        "post_workflow_planning": create_integration_hub_node("post_workflow_planning"),
        "post_application_design": create_integration_hub_node("post_application_design"),
        "post_units_generation": create_integration_hub_node("post_units_generation"),
        "post_functional_design": create_integration_hub_node("post_functional_design"),
        "post_code_generation": create_integration_hub_node("post_code_generation"),
        "post_build_and_test": create_integration_hub_node("post_build_and_test"),
    }
    
    # Add hub nodes to graph
    for hub_name, hub_fn in hub_nodes.items():
        builder.add_node(hub_fn, f"hub_{hub_name}")
    
    # ========================================================================
    # Wire Integration Hubs into Graph
    # ========================================================================
    
    # Requirements Analysis → Hub → User Stories / Workflow Planning
    builder.add_edge("requirements_analysis", "hub_post_requirements_analysis")
    builder.add_edge(
        "hub_post_requirements_analysis",
        "user_stories",
        condition=_make_user_stories_condition(shared_state),
    )
    builder.add_edge(
        "hub_post_requirements_analysis",
        "workflow_planning",
        condition=_make_skip_user_stories_condition(shared_state),
    )
    
    # User Stories → Hub → Workflow Planning
    builder.add_edge("user_stories", "hub_post_user_stories")
    builder.add_edge("hub_post_user_stories", "workflow_planning")
    
    # Workflow Planning → Hub → Application Design / Units / Inception Complete
    builder.add_edge("workflow_planning", "hub_post_workflow_planning")
    builder.add_edge(
        "hub_post_workflow_planning",
        "application_design",
        condition=_make_stage_in_plan_condition(shared_state, "application_design"),
    )
    builder.add_edge(
        "hub_post_workflow_planning",
        "units_generation",
        condition=_make_first_design_stage_condition(
            shared_state, "units_generation", ["application_design"]
        ),
    )
    builder.add_edge(
        "hub_post_workflow_planning",
        "inception_complete",
        condition=_make_no_design_stages_condition(
            shared_state, ["application_design", "units_generation"]
        ),
    )
    
    # Application Design → Hub → Units / Inception Complete
    builder.add_edge("application_design", "hub_post_application_design")
    builder.add_edge(
        "hub_post_application_design",
        "units_generation",
        condition=_make_stage_in_plan_condition(shared_state, "units_generation"),
    )
    builder.add_edge(
        "hub_post_application_design",
        "inception_complete",
        condition=_make_stage_not_in_plan_condition(shared_state, "units_generation"),
    )
    
    # Units Generation → Hub → Inception Complete
    builder.add_edge("units_generation", "hub_post_units_generation")
    builder.add_edge("hub_post_units_generation", "inception_complete")
    
    # Note: Construction phase hubs (functional_design, code_generation, build_and_test)
    # would be wired similarly when those stages are re-enabled
    
    # ... rest of existing graph wiring ...
    
    graph = builder.build()
    return graph
```

---

## Execution Flow Example

### Scenario: Project with All 4 Integrations Enabled

**Config**:
```json
{
  "atlassian": {"enabled": true},
  "launchdarkly": {"enabled": true},
  "dynatrace": {"enabled": true},
  "controlmonkey": {"enabled": true}
}
```

**Execution Trace**:

```
1. workspace_detection
   ↓
2. requirements_analysis
   ↓
3. hub_post_requirements_analysis
   ├─ Query registry: who subscribes to "post_requirements_analysis"?
   ├─ Found: atlassian (enabled), dynatrace (enabled)
   ├─ Run atlassian_requirements_agent
   │    → Creates Confluence page
   │    → Waits for approval
   ├─ Run dynatrace_design_agent
   │    → Reads requirements
   │    → Defines SLOs
   └─ Mark hub complete
   ↓
4. user_stories
   ↓
5. hub_post_user_stories
   ├─ Query registry: who subscribes to "post_user_stories"?
   ├─ Found: atlassian (enabled)
   ├─ Run atlassian_user_stories_agent
   │    → Creates Jira epics/stories
   └─ Mark hub complete
   ↓
6. workflow_planning
   ↓
7. hub_post_workflow_planning
   ├─ Query registry: who subscribes to "post_workflow_planning"?
   ├─ Found: atlassian (enabled)
   ├─ Run atlassian_workflow_planning_agent
   │    → Creates sprints
   │    → Assigns stories
   └─ Mark hub complete
   ↓
8. application_design
   ↓
9. hub_post_application_design
   ├─ Query registry: who subscribes to "post_application_design"?
   ├─ Found: atlassian, launchdarkly, dynatrace (all enabled)
   ├─ Run atlassian_application_design_agent
   │    → Creates Confluence architecture page
   ├─ Run launchdarkly_design_agent
   │    → Plans feature flagging strategy
   ├─ Run dynatrace_design_agent
   │    → Plans instrumentation strategy
   └─ Mark hub complete
   ↓
10. code_generation (unit 1)
    ↓
11. hub_post_code_generation
    ├─ Query registry: who subscribes to "post_code_generation"?
    ├─ Found: atlassian, launchdarkly, dynatrace, controlmonkey (all enabled)
    ├─ Run atlassian_code_generation_agent
    │    → Links code to Jira issues
    ├─ Run launchdarkly_code_generation_agent
    │    → Scans code
    │    → Creates feature flags
    │    → Injects flag SDK
    ├─ Run dynatrace_code_generation_agent
    │    → Injects Dynatrace SDK
    │    → Adds custom metrics
    ├─ Run controlmonkey_code_generation_agent
    │    → Scans IaC code
    │    → Validates security
    └─ Mark hub complete
```

**Key Observations**:
- ✅ Each hub dynamically determines which integrations to run
- ✅ Different integrations participate at different stages
- ✅ All 4 integrations run at `post_code_generation` (most complex stage)
- ✅ If one integration fails, others still run (fail-soft)

---

## Benefits and Metrics

### Scalability Comparison

| Metric | Current (Hardcoded) | With Hub Pattern | Improvement |
|--------|---------------------|------------------|-------------|
| **Graph nodes for 4 integrations** | 32 nodes (8 × 4) | 8 hub nodes | 75% reduction |
| **Graph edges for 4 integrations** | ~64 edges | ~16 edges | 75% reduction |
| **Code changes to add 5th integration** | 10+ files touched | 1 file (registry.py) | 90% reduction |
| **Config-driven stage participation** | ❌ No | ✅ Yes | New capability |
| **Fail-soft error handling** | ❌ No | ✅ Yes | New capability |
| **Graph complexity** | O(N × M) | O(M) | Linear scaling |

Where:
- N = number of integrations
- M = number of stage hook points

---

### Adding a New Integration

**Steps**:

1. **Write integration agents** (e.g., for "NewTool"):
   ```python
   # agents/integrations/newtool/code_generation.py
   def create_newtool_code_generation_agent(model):
       return create_stage_agent(...)
   ```

2. **Register in registry.py**:
   ```python
   register_integration(IntegrationDefinition(
       id="newtool",
       name="NewTool",
       description="Does something useful",
       default_stages=["post_code_generation"],
       agent_factories={
           "post_code_generation": create_newtool_code_generation_agent,
       }
   ))
   ```

3. **Add to UI** (`ui-frontend/public/isv-agents.json`):
   ```json
   {
     "id": "newtool",
     "name": "NewTool",
     "allowed": true,
     "credentialFields": [...]
   }
   ```

4. **Done!** No changes to:
   - ❌ Orchestrator graph
   - ❌ Hub implementation
   - ❌ Other integration agents
   - ❌ Config API

**Deployment**: Deploy new agent code, restart runtime. Existing projects are unaffected until they enable "NewTool" via UI.

---

## Error Handling and Observability

### Fail-Soft Behavior

When an integration agent fails:

1. **Exception caught** by hub
2. **Error logged** to CloudWatch
3. **Error recorded** in state at `state["integrations"]["errors"]`
4. **Audit entry created** with error details
5. **Next integration continues** (fail-soft)
6. **Hub marks itself complete** even if some integrations failed

**User Impact**: Workflow continues. User sees error notification in UI but other integrations still run.

### Logging

Each hub logs:
- Entry: "Entering hub_post_requirements_analysis"
- Discovery: "Found 3 agents: atlassian, launchdarkly, dynatrace"
- Execution: "Starting atlassian" → "Completed atlassian"
- Errors: "launchdarkly FAILED: API token invalid"
- Exit: "Completed hub_post_requirements_analysis"

**CloudWatch Log Group**: `/aws/lambda/icode-agent-runtime`

**Log Insights Query** (integrations per stage):
```sql
fields @timestamp, stage, integration, status
| filter message like /INTEGRATION_HUB/
| stats count() by stage, integration, status
```

### State Tracking

**State Structure**:
```python
state["integrations"] = {
    "config": {...},  # Loaded from S3
    "action_log": [   # Per-integration actions
        {
            "timestamp": "2026-04-03T10:23:45Z",
            "integration": "atlassian",
            "stage": "post_requirements_analysis",
            "action": "confluence_create_page",
            "outcome": "approved"
        }
    ],
    "errors": [       # Integration failures
        {
            "stage": "post_code_generation",
            "integration": "launchdarkly",
            "error": "API token expired",
            "error_type": "AuthenticationError"
        }
    ]
}
```

---

## Migration Plan

### Phase 1: Hub Infrastructure (Week 1)

**Goal**: Get hub pattern working with Atlassian only (prove the pattern)

**Tasks**:
1. Create `agents/integrations/registry.py`
2. Create `agents/integrations/hub.py`
3. Register existing Atlassian agents in registry
4. Update orchestrator to use hub nodes for Atlassian stages
5. Test: Atlassian flows work through hubs (no behavior change)

**Success Criteria**:
- ✅ Atlassian agents run via hubs
- ✅ Config `enabled: false` skips Atlassian
- ✅ Config `stages: [...]` overrides defaults
- ✅ Logs show hub routing

---

### Phase 2: LaunchDarkly Integration (Week 2)

**Goal**: Demonstrate 2 integrations working simultaneously

**Tasks**:
1. Create `agents/integrations/launchdarkly/design.py`
2. Create `agents/integrations/launchdarkly/code_generation.py`
3. Create `tools/launchdarkly.py` (API wrappers)
4. Register LaunchDarkly in registry
5. Add LaunchDarkly to UI (`isv-agents.json`)
6. Test: Project with both Atlassian + LaunchDarkly

**Success Criteria**:
- ✅ Can enable both integrations independently
- ✅ Both run at `post_code_generation` stage
- ✅ LaunchDarkly creates feature flags
- ✅ Flags are linked in UI

---

### Phase 3: Dynatrace + ControlMonkey (Week 3-4)

**Goal**: Show 4 integrations working, prove scalability

**Tasks**: (Similar to Phase 2, for each integration)

**Success Criteria**:
- ✅ All 4 integrations can be enabled simultaneously
- ✅ Each participates at appropriate stages
- ✅ Demo video showing multi-integration workflow
- ✅ Documentation complete

---

## Open Questions / Decisions Needed

1. **Hub Execution Mode**:
   - ✅ **Sequential** (current design): One integration at a time, easier debugging
   - ❌ Parallel: All integrations concurrently, faster but complex

2. **Failure Policy**:
   - ✅ **Fail-soft** (current design): Log error, continue to next integration
   - ❌ Fail-fast: One integration fails → stop entire workflow

3. **Stage Hook Naming**:
   - ✅ **`post_<stage>`** (current design): Runs after SDLC stage completes
   - ❌ `pre_<stage>`: Runs before SDLC stage starts (future consideration)

4. **Integration Order** (when multiple run at same stage):
   - Option A: Alphabetical by integration ID
   - Option B: Config-defined order
   - Option C: Priority field in registry
   - **Recommendation**: Start with alphabetical (simplest), add priority later if needed

5. **Credential Storage**:
   - ✅ **Per-project secrets** in Secrets Manager (current)
   - ❌ Global secrets shared across projects

---

## Appendix: Complete Stage Flow Diagram

```mermaid
graph TB
    START([Start Workflow]) --> WD[workspace_detection]
    WD --> RE[reverse_engineering]
    RE --> RA[requirements_analysis]
    
    RA --> HUB1[hub_post_requirements]
    HUB1 -.->|if enabled| ATL1[atlassian_requirements]
    HUB1 -.->|if enabled| DYN1[dynatrace_design]
    
    HUB1 --> US[user_stories]
    US --> HUB2[hub_post_user_stories]
    HUB2 -.->|if enabled| ATL2[atlassian_user_stories]
    
    HUB2 --> WP[workflow_planning]
    WP --> HUB3[hub_post_workflow_planning]
    HUB3 -.->|if enabled| ATL3[atlassian_workflow]
    
    HUB3 --> AD[application_design]
    AD --> HUB4[hub_post_application_design]
    HUB4 -.->|if enabled| ATL4[atlassian_design]
    HUB4 -.->|if enabled| LD1[launchdarkly_design]
    HUB4 -.->|if enabled| DYN2[dynatrace_design]
    
    HUB4 --> UG[units_generation]
    UG --> HUB5[hub_post_units_generation]
    HUB5 -.->|if enabled| ATL5[atlassian_units]
    
    HUB5 --> IC[inception_complete]
    IC --> END([End Workflow])
    
    style HUB1 fill:#e1f5fe
    style HUB2 fill:#e1f5fe
    style HUB3 fill:#e1f5fe
    style HUB4 fill:#e1f5fe
    style HUB5 fill:#e1f5fe
    
    style ATL1 fill:#fff9c4
    style ATL2 fill:#fff9c4
    style ATL3 fill:#fff9c4
    style ATL4 fill:#fff9c4
    style ATL5 fill:#fff9c4
    
    style LD1 fill:#f3e5f5
    style DYN1 fill:#e8f5e9
    style DYN2 fill:#e8f5e9
```

**Legend**:
- Blue nodes: Integration hubs (generic)
- Yellow nodes: Atlassian agents
- Purple nodes: LaunchDarkly agents
- Green nodes: Dynatrace agents
- Dotted arrows: Conditional execution (only if integration enabled)

---

## Summary

This architecture provides a **scalable, configuration-driven framework** for integrating multiple ISV agents into the AI-SDLC workflow:

✅ **Hub Pattern**: Generic middleware nodes replace hardcoded integration agents  
✅ **Registry**: Centralized declaration of integrations and stage subscriptions  
✅ **Config-Driven**: Users enable/disable integrations and customize stage participation  
✅ **Fail-Soft**: One integration failure doesn't block the workflow  
✅ **Scalable**: Adding integrations requires no orchestrator changes  
✅ **Observable**: Comprehensive logging and error tracking  

**Next Steps**: Implement Phase 1 (hub infrastructure + Atlassian migration) to validate the pattern.
