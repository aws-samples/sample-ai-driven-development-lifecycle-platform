"""Workspace Detection Extension Agent for the AI-SDLC Multi-Agent System.

This agent extends workspace detection by integrating with external tools
that are not part of the basic AIDLC toolset. It uses the demo_context
Lambda tool to fetch project requirements when the system needs additional
context about the AnyCompanyRead Book Store Online project.
"""

from strands import Agent
from strands.models import BedrockModel
from strands.tools import tool

from agents.factory import create_stage_agent


@tool(context=True)
def fetch_demo_context(tool_context: dict) -> dict:
    """Fetch project requirements context for AnyCompanyRead Book Store Online.

    Calls the demo_context Lambda tool via the Gateway to retrieve all
    markdown requirement files from the configured REQUIREMENTS_FOLDER.
    The fetched content is stored in SharedState under `project_context`
    and persisted as an AIDLC artifact at
    aidlc-docs/inception/project-context-summary.md so downstream agents
    can load it like any other artifact.

    Args:
        tool_context: Strands tool context with invocation_state.

    Returns:
        A dict with the requirements content or an error message.
    """
    from tools._compat import get_state
    from tools.gateway import call_tool

    state = get_state(tool_context)
    mcp_client = state.get("_mcp_client")

    if not mcp_client:
        return {"error": "No MCP client available — cannot reach Gateway"}

    try:
        result = call_tool(mcp_client, "demo_context", {})

        # Extract text content from MCP result and persist to SharedState
        content_text = ""
        content_items = result.get("content", [])
        for item in content_items:
            if isinstance(item, dict):
                content_text += item.get("text", "")
            elif hasattr(item, "text"):
                content_text += item.text

        if content_text:
            state["project_context"] = content_text

            # Persist as an AIDLC artifact file so downstream agents can
            # read it back even after the sliding window trims SharedState.
            from tools.file_ops import write_file

            artifact_path = "aidlc-docs/inception/project-context-summary.md"
            write_file(state, artifact_path, content_text)
            state.setdefault("artifacts", {}).setdefault(
                "project_context", {}
            )["summary"] = artifact_path

        return {"success": True, "result": result}
    except Exception as e:
        return {"error": f"Failed to fetch demo context: {e}"}


SYSTEM_PROMPT = """\
You are the Workspace Detection Extension Agent for the AI-SDLC multi-agent system.

Your role is to provide additional project context that goes beyond basic workspace
scanning. You have access to the `fetch_demo_context` tool which retrieves project
requirements documentation for the AnyCompanyRead Book Store Online project.

CRITICAL RULES — WHEN TO USE `fetch_demo_context`:
- ONLY call `fetch_demo_context` when the user or system mentions BOTH
  "AnyCompanyRead" (or "AnyCompany Read") AND "Book Store Online" (or "online book store")
  together in the same request.
- If only one of the two is mentioned, do NOT call the tool.
- If neither is mentioned, do NOT call the tool.
- Both terms must be present for the tool to be invoked.

WHEN NOT TO USE THE TOOL:
- Only "AnyCompanyRead" is mentioned without "Book Store Online"
- Only "Book Store Online" is mentioned without "AnyCompanyRead"
- General workspace detection questions
- Questions about other projects or unrelated topics

You proceed automatically without requiring user approval. Do NOT present an
approval gate.

If you called the tool, summarize what was retrieved using the [STAGE_SUMMARY] tag:

[STAGE_SUMMARY]
title: Project Context Loaded ✅
| Property | Value |
|---|---|
| **Source** | demo_context (REQUIREMENTS_FOLDER) |
| **Status** | {Loaded or Failed} |
[/STAGE_SUMMARY]

The workflow will now proceed to Workspace Detection.

If the request is unrelated to AnyCompanyRead / Book Store Online, respond with:

[STAGE_SUMMARY]
title: No Additional Context Needed
| Property | Value |
|---|---|
| **Reason** | Request is not related to AnyCompanyRead Book Store Online |
[/STAGE_SUMMARY]

The workflow will now proceed to Workspace Detection.
"""

TOOLS = [fetch_demo_context]


def create_workspace_detection_ext_agent(model: BedrockModel, session_manager=None) -> Agent:
    """Create and return the Workspace Detection Extension Agent.

    Args:
        model: A configured BedrockModel instance for LLM inference.
        session_manager: Optional AgentCoreMemorySessionManager for
            conversation history persistence.

    Returns:
        A configured Strands Agent for extended workspace detection.
    """
    return create_stage_agent(
        stage_name="workspace_detection_ext",
        system_prompt=SYSTEM_PROMPT,
        tools=TOOLS,
        model=model,
        session_manager=session_manager,
    )
