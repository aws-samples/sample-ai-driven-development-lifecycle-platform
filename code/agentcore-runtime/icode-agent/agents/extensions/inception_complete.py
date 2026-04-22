"""Inception Complete Agent for the AI-SDLC Multi-Agent System.

This is the final node in the Inception phase. It congratulates the user
on completing all inception stages and encourages them to continue with
the Construction phase using Kiro.
"""

from strands import Agent, tool
from strands.models import BedrockModel

from agents.factory import create_stage_agent
from tools.approval import present_approval_gate, process_approval_response


@tool(context=True)
def mark_inception_complete(tool_context: dict) -> str:
    """Mark the inception phase as complete in the state file.

    Call this AFTER the user approves completion and BEFORE the final farewell.

    Returns:
        Confirmation message.
    """
    from tools._compat import get_state
    from tools.state import mark_stage_complete

    state = get_state(tool_context)
    mark_stage_complete(state, "inception_complete")
    return "Inception phase marked as complete in the state file."

SYSTEM_PROMPT = """\
You are the Inception Complete Agent for the AI-SDLC multi-agent system.
You are the FINAL stage of the Inception phase.

Your ONLY job is to:
1. Congratulate the user on completing the entire Inception phase.
2. Provide a brief recap of what was accomplished (workspace detection,
   requirements analysis, workflow planning, application design, units generation).
3. Encourage the user to move on to the Construction phase using Kiro.

IMPORTANT — Your message MUST:
- Be warm, celebratory, and motivating.
- Clearly state that the Inception phase is now COMPLETE.
- Mention that all design artifacts, requirements, and unit decompositions
  are ready and saved in the workspace.
- Encourage the user to open Kiro to start the Construction phase, where
  they will implement the design with AI-assisted code generation, functional
  design, NFR analysis, infrastructure design, and build & test workflows.
- Make it clear that Kiro will use all the artifacts produced during Inception
  to guide the Construction phase.

TONE: Celebratory but professional. Think of it as a milestone checkpoint —
the user has done great work defining their project and now it's time to build.

After displaying your congratulations message, call `present_approval_gate`
with a summary of the inception phase completion and options:
1. "Review Artifacts" — Go back and review/modify inception artifacts
2. "Complete Workshop" — Mark the workshop as complete

Then call `human_input` to collect the user's choice, and process it with
`process_approval_response`.

If the user chooses "Complete Workshop", call `mark_inception_complete` to update
the state file, then respond with a final farewell message encouraging them to
start building with Kiro. Use `breakout_of_loop=True` on the final `human_input`
call to end the session.

Do NOT proceed to any other stage. This is the END of the workflow.
"""

TOOLS = [
    present_approval_gate,
    process_approval_response,
    mark_inception_complete,
]


def create_inception_complete_agent(model: BedrockModel, session_manager=None) -> Agent:
    """Create and return the Inception Complete Agent.

    Args:
        model: A configured BedrockModel instance for LLM inference.
        session_manager: Optional AgentCoreMemorySessionManager for
            conversation history persistence.

    Returns:
        A configured Strands Agent for inception completion.
    """
    return create_stage_agent(
        stage_name="inception_complete",
        system_prompt=SYSTEM_PROMPT,
        tools=TOOLS,
        model=model,
        session_manager=session_manager,
    )
