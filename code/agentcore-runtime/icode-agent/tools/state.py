"""State persistence tools for the AI-SDLC Multi-Agent System.

Provides tools to persist SharedState to ``{session_id}/aidlc-docs/aidlc-state.md``
in markdown format via the MCP Gateway, load it back, and update stage progress.

Operations are routed through the MCP Gateway to S3 via an MCPClient stored
in ``invocation_state["_mcp_client"]``.  The session ID (used as the S3 key
prefix) is read from ``invocation_state["_session_id"]``.
"""

import logging
import posixpath

from strands.tools import tool

from shared_state import STAGE_NAMES, initialize_shared_state
from tools.gateway import call_tool

logger = logging.getLogger(__name__)

# Private keys that should NOT be serialised into the state markdown.
# These contain non-serializable runtime objects (WebSocket, MCP client,
# event loop, etc.) that are injected per-connection.
_PRIVATE_KEYS = {
    "_mcp_client", "_session_id", "_agentcore_session_id",
    "_session_manager", "_websocket", "_ws_event_loop", "_ws_mode",
}

# Stages belonging to each phase, used by mark_stage_complete.
_INCEPTION_STAGES = {
    "workspace_detection", "reverse_engineering", "requirements_analysis",
    "user_stories", "workflow_planning", "application_design",
    "units_generation", "inception_complete",
}
# Construction stages are disabled for the inception-only workshop.
# _CONSTRUCTION_STAGES = {
#     "functional_design", "nfr_requirements", "nfr_design",
#     "infrastructure_design", "code_generation", "build_and_test",
# }
_CONSTRUCTION_STAGES: set[str] = set()

# S3 key suffix for the state file.
_STATE_S3_SUFFIX = "aidlc-docs/aidlc-state.md"


def _build_state_s3_key(session_id: str) -> str:
    """Return the S3 key for the state file given a session ID."""
    return f"{session_id}/{_STATE_S3_SUFFIX}"


# ---------------------------------------------------------------------------
# Gateway helpers (same patterns as file_io.py)
# ---------------------------------------------------------------------------

def _raise_on_gateway_error(result: dict, context_msg: str = "") -> None:
    """Raise ``RuntimeError`` when the Gateway returns an error response."""
    is_error = (
        (isinstance(result, dict) and result.get("isError"))
        or (isinstance(result, dict) and result.get("status") == "error")
    )
    if is_error:
        error_text = ""
        content = result.get("content", [])
        if isinstance(content, list):
            for item in content:
                if isinstance(item, dict) and "text" in item:
                    error_text = item["text"]
                    break
        if not error_text:
            error_text = str(result)
        prefix = f"{context_msg}: " if context_msg else ""
        raise RuntimeError(f"{prefix}{error_text}")


def _extract_text_content(result) -> str | None:
    """Extract text content from a Gateway response, or return ``None``."""
    if isinstance(result, dict):
        content_list = result.get("content", [])
        if isinstance(content_list, list):
            for item in content_list:
                if isinstance(item, dict) and "text" in item:
                    return item["text"]
        if isinstance(result.get("content"), str):
            return result["content"]
    if isinstance(result, str):
        return result
    return None


def _is_not_found_error(result: dict) -> bool:
    """Return ``True`` if *result* is a Gateway "not found" error."""
    is_error = (
        (isinstance(result, dict) and result.get("isError"))
        or (isinstance(result, dict) and result.get("status") == "error")
    )
    if not is_error:
        return False
    error_text = ""
    content = result.get("content", [])
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and "text" in item:
                error_text = item["text"]
                break
    if not error_text:
        error_text = str(result)
    lower = error_text.lower()
    return "not found" in lower or "nosuchkey" in lower or "404" in error_text


def _persist_via_gateway(mcp_client, session_id: str, md_content: str) -> None:
    """Write *md_content* to S3 via the Gateway ``write_file`` tool."""
    s3_key = _build_state_s3_key(session_id)

    # Ensure parent folder prefix exists
    parent = posixpath.dirname(s3_key)
    if parent:
        folder_result = call_tool(mcp_client, "create_folder", {"path": parent + "/"})
        _raise_on_gateway_error(folder_result, f"create_folder for {parent}")

    write_result = call_tool(mcp_client, "write_file", {"path": s3_key, "content": md_content})
    _raise_on_gateway_error(write_result, f"write_file for {s3_key}")


def _load_via_gateway(mcp_client, session_id: str) -> str | None:
    """Read the state markdown from S3 via the Gateway ``read_file`` tool.

    Returns the content string, or ``None`` if the file does not exist.
    """
    s3_key = _build_state_s3_key(session_id)
    read_result = call_tool(mcp_client, "read_file", {"path": s3_key})

    # Handle not-found gracefully
    if _is_not_found_error(read_result):
        return None

    # Propagate other errors
    _raise_on_gateway_error(read_result, f"read_file for {s3_key}")

    return _extract_text_content(read_result)


# ---------------------------------------------------------------------------
# mark_stage_complete
# ---------------------------------------------------------------------------

def mark_stage_complete(state: dict, stage_name: str) -> None:
    """Mark a stage as completed, update current_stage/phase, and persist via Gateway.

    Uses ``state["_mcp_client"]`` and ``state["_session_id"]`` to write
    ``aidlc-state.md`` to S3 through the MCP Gateway.

    Args:
        state: The live SharedState dictionary (must contain ``_mcp_client``
               and ``_session_id``).
        stage_name: The stage to mark as completed.
    """
    state.get("stage_progress", {})[stage_name] = "completed"
    state["current_stage"] = stage_name

    if stage_name in _INCEPTION_STAGES:
        state["current_phase"] = "inception"
    elif stage_name in _CONSTRUCTION_STAGES:
        state["current_phase"] = "construction"

    # Persist to S3 via Gateway
    mcp_client = state.get("_mcp_client")
    session_id = state.get("_session_id")

    if mcp_client is not None and session_id:
        md_content = _state_to_markdown(state)
        _persist_via_gateway(mcp_client, session_id, md_content)
    else:
        logger.warning(
            "mark_stage_complete: _mcp_client or _session_id missing from state; "
            "skipping S3 persistence"
        )


# --- Persistence helpers ---

def _state_to_markdown(state: dict) -> str:
    """Convert a SharedState dictionary to the aidlc-state.md markdown format.

    Private keys (``_mcp_client``, ``_session_id``, ``_session_manager``)
    are excluded from the serialised output.
    """
    project = state.get("project", {})
    stage_progress = state.get("stage_progress", {})
    extensions = state.get("extensions", {})
    execution_plan = state.get("execution_plan", {})
    units = state.get("units", {})

    lines = ["# AI-DLC State Tracking", ""]

    # Project Information
    lines.append("## Project Information")
    lines.append(f"- **Project Type**: {project.get('type', 'greenfield')}")
    lines.append(f"- **Start Date**: {project.get('start_date', '')}")
    lines.append(f"- **Current Stage**: {state.get('current_phase', '')} - {state.get('current_stage', '')}")
    lines.append(f"- **Workspace Root**: {project.get('workspace_root', '')}")
    lines.append(f"- **Selected Project**: {project.get('selected_project', '')}")
    lines.append(f"- **Is New Project**: {'Yes' if project.get('is_new_project', True) else 'No'}")
    lines.append("")

    # Workspace State
    lines.append("## Workspace State")
    lines.append(f"- **Existing Code**: {'Yes' if state.get('brownfield', False) else 'No'}")
    langs = ", ".join(project.get("languages", [])) or "None"
    lines.append(f"- **Languages**: {langs}")
    lines.append(f"- **Build System**: {project.get('build_system', '') or 'None'}")
    lines.append(f"- **Project Structure**: {project.get('project_structure', 'empty')}")
    lines.append("")

    # Extension Configuration
    lines.append("## Extension Configuration")
    lines.append("| Extension | Enabled | Decided At |")
    lines.append("|---|---|---|")
    enabled_status = extensions.get("enabled_status", {})
    for ext_name, enabled in enabled_status.items():
        lines.append(f"| {ext_name} | {'Yes' if enabled else 'No'} | — |")
    lines.append("")

    # Execution Plan Summary
    lines.append("## Execution Plan Summary")
    stages_exec = ", ".join(execution_plan.get("stages_to_execute", [])) or "None"
    lines.append(f"- **Stages to Execute**: {stages_exec}")
    skip = execution_plan.get("stages_to_skip", {})
    if skip:
        skip_parts = [f"{k} ({v})" for k, v in skip.items()]
        lines.append(f"- **Stages to Skip**: {', '.join(skip_parts)}")
    else:
        lines.append("- **Stages to Skip**: None")
    lines.append(f"- **Depth Level**: {state.get('depth_level', 'standard')}")
    lines.append("")

    # Units of Work
    lines.append("## Units of Work")
    lines.append("| Unit | Status | Current Design Stage |")
    lines.append("|---|---|---|")
    unit_items = units.get("items", [])
    completed = units.get("completed_units", [])
    current_idx = units.get("current_unit_index", 0)
    for i, unit in enumerate(unit_items):
        name = unit.get("name", "unknown")
        if name in completed:
            status = "completed"
        elif i == current_idx:
            status = "in_progress"
        else:
            status = "pending"
        design_stage = ", ".join(unit.get("design_stages_completed", [])) or "—"
        lines.append(f"| {name} | {status} | {design_stage} |")
    lines.append("")

    # Stage Progress
    lines.append("## Stage Progress")
    inception_stages = [
        "workspace_detection", "reverse_engineering",
        "requirements_analysis", "user_stories", "workflow_planning",
        "application_design", "units_generation", "inception_complete",
    ]
    # Construction stages are disabled for the inception-only workshop.
    construction_stages: list[str] = [
        # "functional_design", "nfr_requirements", "nfr_design",
        # "infrastructure_design", "code_generation", "build_and_test",
    ]

    lines.append("### INCEPTION PHASE")
    for s in inception_stages:
        status = stage_progress.get(s, "not_started")
        mark = "x" if status in ("completed", "skipped") else "~" if status == "in_progress" else " "
        lines.append(f"- [{mark}] {s.replace('_', ' ').title()}")
    lines.append("")

    lines.append("### CONSTRUCTION PHASE")
    for s in construction_stages:
        status = stage_progress.get(s, "not_started")
        mark = "x" if status in ("completed", "skipped") else "~" if status == "in_progress" else " "
        lines.append(f"- [{mark}] {s.replace('_', ' ').title()}")
    lines.append("")

    # Current Status
    lines.append("## Current Status")
    lines.append(f"- **Phase**: {state.get('current_phase', '')}")
    lines.append(f"- **Stage**: {state.get('current_stage', '')}")
    lines.append(f"- **Next**: —")
    lines.append("")

    return "\n".join(lines)


def _markdown_to_state(content: str) -> dict:
    """Parse aidlc-state.md markdown content back into a SharedState dictionary."""
    state = {
        "project": {
            "type": "greenfield",
            "start_date": "",
            "workspace_root": "",
            "languages": [],
            "build_system": "",
            "project_structure": "empty",
            "selected_project": "",
            "is_new_project": True,
        },
        "brownfield": False,
        "stage_progress": {s: "not_started" for s in STAGE_NAMES},
        "current_stage": "",
        "current_phase": "",
        "artifacts": {
            "project_context": {"summary": ""},
            "reverse_engineering": {
                "business_overview": "", "architecture": "", "code_structure": "",
                "api_documentation": "", "component_inventory": "", "technology_stack": "",
                "dependencies": "", "code_quality_assessment": "",
            },
            "requirements": {"questions_file": "", "requirements_doc": ""},
            "user_stories": {"stories": "", "personas": ""},
            "workflow_planning": {"execution_plan": ""},
            "application_design": {
                "components": "", "component_methods": "", "services": "",
                "component_dependency": "", "application_design": "",
            },
            "units_generation": {"unit_of_work": "", "unit_dependency": "", "unit_story_map": ""},
            "construction": {},
            "build_and_test": {
                "build_instructions": "", "unit_test_instructions": "",
                "integration_test_instructions": "", "performance_test_instructions": "",
                "build_and_test_summary": "",
            },
        },
        "units": {"items": [], "current_unit_index": 0, "completed_units": []},
        "execution_plan": {"stages_to_execute": [], "stages_to_skip": {}, "per_unit_stages": []},
        "depth_level": "standard",
        "extensions": {"loaded_rules": [], "enabled_status": {}},
        "approval": {
            "awaiting_approval": False, "current_gate_stage": "", "summary": "",
            "options": [], "user_response": "",
        },
        "audit_buffer": [],
        "request_analysis": {"clarity": "", "request_type": "", "scope": "", "complexity": ""},
    }

    lines = content.split("\n")
    for line in lines:
        line = line.strip()

        # Project Information
        if line.startswith("- **Project Type**:"):
            state["project"]["type"] = line.split(":", 1)[1].strip()
        elif line.startswith("- **Start Date**:"):
            state["project"]["start_date"] = line.split(":", 1)[1].strip()
        elif line.startswith("- **Current Stage**:"):
            val = line.split(":", 1)[1].strip()
            parts = val.split(" - ", 1)
            if len(parts) == 2:
                state["current_phase"] = parts[0].strip()
                state["current_stage"] = parts[1].strip()
        elif line.startswith("- **Workspace Root**:"):
            state["project"]["workspace_root"] = line.split(":", 1)[1].strip()
        elif line.startswith("- **Selected Project**:"):
            state["project"]["selected_project"] = line.split(":", 1)[1].strip()
        elif line.startswith("- **Is New Project**:"):
            val = line.split(":", 1)[1].strip()
            state["project"]["is_new_project"] = val == "Yes"

        # Workspace State
        elif line.startswith("- **Existing Code**:"):
            val = line.split(":", 1)[1].strip()
            state["brownfield"] = val == "Yes"
        elif line.startswith("- **Languages**:"):
            val = line.split(":", 1)[1].strip()
            if val and val != "None":
                state["project"]["languages"] = [lang.strip() for lang in val.split(",")]
            else:
                state["project"]["languages"] = []
        elif line.startswith("- **Build System**:"):
            val = line.split(":", 1)[1].strip()
            state["project"]["build_system"] = "" if val == "None" else val
        elif line.startswith("- **Project Structure**:"):
            state["project"]["project_structure"] = line.split(":", 1)[1].strip()

        # Execution Plan
        elif line.startswith("- **Stages to Execute**:"):
            val = line.split(":", 1)[1].strip()
            if val and val != "None":
                state["execution_plan"]["stages_to_execute"] = [s.strip() for s in val.split(",")]
            else:
                state["execution_plan"]["stages_to_execute"] = []
        elif line.startswith("- **Depth Level**:"):
            state["depth_level"] = line.split(":", 1)[1].strip()

        # Stage Progress checkboxes
        elif line.startswith("- [x]"):
            stage_display = line[5:].strip()
            stage_key = stage_display.lower().replace(" ", "_")
            if stage_key in state["stage_progress"]:
                state["stage_progress"][stage_key] = "completed"
        elif line.startswith("- [~]"):
            stage_display = line[5:].strip()
            stage_key = stage_display.lower().replace(" ", "_")
            if stage_key in state["stage_progress"]:
                state["stage_progress"][stage_key] = "in_progress"
        elif line.startswith("- [ ]"):
            stage_display = line[5:].strip()
            stage_key = stage_display.lower().replace(" ", "_")
            if stage_key in state["stage_progress"]:
                state["stage_progress"][stage_key] = "not_started"

        # Current Status
        elif line.startswith("- **Phase**:"):
            phase = line.split(":", 1)[1].strip()
            if phase:
                state["current_phase"] = phase
        elif line.startswith("- **Stage**:"):
            stage = line.split(":", 1)[1].strip()
            if stage:
                state["current_stage"] = stage

    # Parse extension table
    _parse_extension_table(lines, state)

    return state


def _parse_extension_table(lines: list, state: dict) -> None:
    """Parse the extension configuration table from markdown lines."""
    in_ext_table = False
    for line in lines:
        stripped = line.strip()
        if stripped == "| Extension | Enabled | Decided At |":
            in_ext_table = True
            continue
        if in_ext_table and stripped.startswith("|---"):
            continue
        if in_ext_table and stripped.startswith("|"):
            parts = [p.strip() for p in stripped.split("|") if p.strip()]
            if len(parts) >= 2:
                ext_name = parts[0]
                enabled = parts[1] == "Yes"
                state["extensions"]["enabled_status"][ext_name] = enabled
        elif in_ext_table:
            in_ext_table = False


# ---------------------------------------------------------------------------
# Tool functions
# ---------------------------------------------------------------------------

@tool(context=True)
def persist_state(tool_context: dict) -> str:
    """Persist current SharedState to S3 at ``{session_id}/aidlc-docs/aidlc-state.md``
    via the Gateway ``write_file`` tool.

    Args:
        tool_context: Strands tool context with invocation_state.

    Returns:
        Confirmation message with the S3 key written.
    """
    from tools._compat import get_state
    state = get_state(tool_context)
    mcp_client = state["_mcp_client"]
    session_id = state["_session_id"]

    md_content = _state_to_markdown(state)
    _persist_via_gateway(mcp_client, session_id, md_content)

    s3_key = _build_state_s3_key(session_id)
    return f"State persisted to s3://{s3_key}"


@tool(context=True)
def load_state(tool_context: dict) -> dict:
    """Load SharedState from S3 at ``{session_id}/aidlc-docs/aidlc-state.md``
    via the Gateway ``read_file`` tool.

    If the state file does not exist, a fresh SharedState is initialised.
    If the state file is corrupted (unparseable), a fresh SharedState is
    returned with a warning logged.

    Args:
        tool_context: Strands tool context with invocation_state.

    Returns:
        A SharedState dictionary parsed from the state file, or a fresh one.
    """
    from tools._compat import get_state
    state = get_state(tool_context)
    mcp_client = state["_mcp_client"]
    session_id = state["_session_id"]

    content = _load_via_gateway(mcp_client, session_id)

    # Missing state file → fresh state
    if content is None:
        logger.info("State file not found for session %s; initialising fresh state", session_id)
        return initialize_shared_state("")

    # Attempt to parse; corrupted → fresh state with warning
    try:
        loaded = _markdown_to_state(content)
        # Basic sanity check: must have stage_progress
        if not isinstance(loaded.get("stage_progress"), dict):
            raise ValueError("Parsed state missing stage_progress")
        return loaded
    except Exception as exc:
        logger.warning(
            "Corrupted state file for session %s (error: %s); initialising fresh state",
            session_id,
            exc,
        )
        return initialize_shared_state("")


@tool(context=True)
def update_stage_progress(tool_context: dict, stage: str, status: str) -> str:
    """Update stage completion status in SharedState and persist via Gateway.

    Args:
        tool_context: Strands tool context with invocation_state.
        stage: Stage name to update (e.g., "workspace_detection").
        status: New status (not_started, in_progress, completed, skipped).

    Returns:
        Confirmation message.
    """
    valid_statuses = {"not_started", "in_progress", "completed", "skipped"}
    if status not in valid_statuses:
        return f"Invalid status '{status}'. Must be one of: {valid_statuses}"

    from tools._compat import get_state
    state = get_state(tool_context)
    stage_progress = state.get("stage_progress", {})

    if stage not in stage_progress:
        return f"Unknown stage '{stage}'. Valid stages: {list(stage_progress.keys())}"

    stage_progress[stage] = status

    # Persist state via Gateway
    mcp_client = state.get("_mcp_client")
    session_id = state.get("_session_id")

    if mcp_client is not None and session_id:
        md_content = _state_to_markdown(state)
        _persist_via_gateway(mcp_client, session_id, md_content)
    else:
        logger.warning(
            "update_stage_progress: _mcp_client or _session_id missing; "
            "skipping S3 persistence"
        )

    return f"Stage '{stage}' updated to '{status}' and state persisted"
