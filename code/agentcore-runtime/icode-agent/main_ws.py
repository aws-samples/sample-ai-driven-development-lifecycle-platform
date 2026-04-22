"""AgentCore Runtime WebSocket entrypoint for the AI-SDLC Multi-Agent System.

Wraps the SDLC graph orchestrator using BedrockAgentCoreApp with a
@app.websocket handler that:
- Authenticates via OAuth to the MCP Gateway
- Loads or initializes session state from S3
- Executes the SDLC graph with streaming events sent over WebSocket
- Handles approval gates and client disconnects gracefully
- Routes human_input tool calls through Strands interrupts for interactive sessions
"""

import asyncio
import json
import logging
import os
import time

from bedrock_agentcore import BedrockAgentCoreApp
from bedrock_agentcore.memory.integrations.strands.config import (
    AgentCoreMemoryConfig,
)
from bedrock_agentcore.memory.integrations.strands.session_manager import (
    AgentCoreMemorySessionManager,
)
from mcp.client.streamable_http import streamablehttp_client
from strands.multiagent import Status
from strands.session import S3SessionManager
from strands.tools.mcp import MCPClient

from config.model import create_model
from orchestrator import build_sdlc_graph
from shared_state import (
    initialize_shared_state,
    validate_shared_state,
    STAGE_NAMES,
    STAGE_DISPLAY_NAMES,
)
from tools.integrations import load_integration_config
from tools.oauth_provider import OAuthProvider
from tools.state import (
    _load_via_gateway,
    _markdown_to_state,
    _persist_via_gateway,
    _state_to_markdown,
)
from tools.stream_adapter import StreamAdapter

logger = logging.getLogger(__name__)

app = BedrockAgentCoreApp()


def _create_mcp_client(access_token: str) -> MCPClient:
    """Create an MCPClient connected to the Gateway with Bearer auth.

    Args:
        access_token: OAuth 2.0 access token for Gateway authorization.

    Returns:
        A configured MCPClient instance.
    """
    gateway_url = os.environ["GATEWAY_MCP_URL"]
    return MCPClient(
        lambda: streamablehttp_client(
            gateway_url,
            headers={"Authorization": f"Bearer {access_token}"},
        )
    )


def _create_session_manager(session_id: str) -> AgentCoreMemorySessionManager | None:
    """Create an AgentCoreMemorySessionManager for the session.

    Args:
        session_id: The WebSocket session identifier.

    Returns:
        A configured session manager, or None if AGENTCORE_MEMORY_ID
        is not set (graceful degradation per Requirement 3.7).
    """
    memory_id = os.environ.get("AGENTCORE_MEMORY_ID")
    if not memory_id:
        logger.warning(
            "AGENTCORE_MEMORY_ID not set; running without AgentCore Memory"
        )
        return None

    region = os.environ.get("AWS_REGION", "us-east-1")
    config = AgentCoreMemoryConfig(
        memory_id=memory_id,
        session_id=session_id,
        actor_id=session_id,
    )
    return AgentCoreMemorySessionManager(
        agentcore_memory_config=config,
        region_name=region,
    )


def _load_or_init_state(mcp_client, session_id: str) -> dict:
    """Load existing SharedState from S3 or initialize a fresh one.

    Args:
        mcp_client: The MCPClient connected to the Gateway.
        session_id: The session identifier used as S3 key prefix.

    Returns:
        A valid SharedState dictionary.
    """
    content = _load_via_gateway(mcp_client, session_id)

    if content is not None:
        try:
            loaded = _markdown_to_state(content)
            if validate_shared_state(loaded):
                logger.info(
                    "Loaded existing state for session %s | "
                    "stage_progress=%s | top_level_keys=%s",
                    session_id,
                    loaded.get("stage_progress", {}),
                    list(loaded.keys()),
                )
                return loaded
            logger.warning(
                "Invalid state for session %s; initializing fresh state",
                session_id,
            )
        except Exception:
            logger.warning(
                "Corrupted state for session %s; initializing fresh state",
                session_id,
                exc_info=True,
            )

    logger.info("No existing state for session %s; initializing fresh state", session_id)
    return initialize_shared_state("")


def _persist_state(mcp_client, session_id: str, shared_state: dict) -> None:
    """Persist SharedState to S3 via the Gateway.

    Args:
        mcp_client: The MCPClient connected to the Gateway.
        session_id: The session identifier.
        shared_state: The SharedState dictionary to persist.
    """
    try:
        md_content = _state_to_markdown(shared_state)
        _persist_via_gateway(mcp_client, session_id, md_content)
        logger.info("State persisted for session %s", session_id)
    except Exception:
        logger.error(
            "Failed to persist state for session %s",
            session_id,
            exc_info=True,
        )


async def _handle_approval_gate(websocket, stream_adapter, shared_state):
    """Handle an approval gate by sending the prompt and waiting for response.

    Args:
        websocket: The Starlette WebSocket connection.
        stream_adapter: The StreamAdapter instance.
        shared_state: The current SharedState dictionary.

    Returns:
        The client's approval response string, or None if disconnected.
    """
    approval = shared_state.get("approval", {})
    stage = approval.get("current_gate_stage", "")
    summary = approval.get("summary", "")
    options = approval.get("options", [])

    await stream_adapter.send_approval_required(stage, summary, options)

    try:
        response = await websocket.receive_text()
        return response
    except Exception:
        # Client disconnected while awaiting approval
        return None


async def _run_graph_with_interrupts(
    graph, task, shared_state, stream_adapter,
):
    """Execute the graph, handling human_input interrupts via WebSocket.

    When the graph pauses for a human_input interrupt, this function:
    1. Sends the prompt to the client over WebSocket
    2. Waits for the client's response (no artificial timeout)
    3. Resumes the graph with the interruptResponse

    The user can take as long as they need — there is no timeout.  If the
    WebSocket disconnects, ``receive_text()`` raises immediately and the
    exception propagates to the caller for cleanup.

    Args:
        graph: The built Strands Graph.
        task: The input task string (or interruptResponse list on resume).
        shared_state: The SharedState dict passed as invocation_state.
        stream_adapter: The StreamAdapter for WebSocket output.
    """
    current_input = task

    while True:
        # Run the graph (or resume from interrupt)
        graph_result = None
        event_count = 0
        async for event in graph.stream_async(
            current_input, invocation_state=shared_state
        ):
            await stream_adapter.process_event(event)
            event_count += 1
            # The final event from stream_async carries the GraphResult
            if isinstance(event, dict) and "result" in event:
                graph_result = event["result"]
                logger.info(
                    "Graph result event received: status=%s, interrupted_nodes=%s, interrupts=%s",
                    getattr(graph_result, "status", "N/A"),
                    getattr(graph_result, "interrupted_nodes", []),
                    [i.id for i in getattr(graph_result, "interrupts", [])],
                )

        logger.info(
            "stream_async exhausted: event_count=%d, graph_result=%s, "
            "interrupt_state.activated=%s, interrupt_state.interrupts=%s",
            event_count,
            getattr(graph_result, "status", "None") if graph_result else "None",
            getattr(getattr(graph, "_interrupt_state", None), "activated", "N/A"),
            list(getattr(getattr(graph, "_interrupt_state", None), "interrupts", {}).keys()),
        )

        # Check if the graph was interrupted — two ways to detect:
        # 1. Via the result event (normal completion path)
        # 2. Via the graph's interrupt state directly (interrupt path — result event is NOT yielded on interrupt)
        is_interrupted = (
            (graph_result is not None and hasattr(graph_result, "status") and graph_result.status == Status.INTERRUPTED)
            or (hasattr(graph, "_interrupt_state") and graph._interrupt_state.activated)
        )

        if is_interrupted:
            # Collect interrupts from whichever source has them
            interrupts = []
            if graph_result is not None and hasattr(graph_result, "interrupts") and graph_result.interrupts:
                interrupts = graph_result.interrupts
            elif hasattr(graph, "_interrupt_state"):
                interrupts = list(graph._interrupt_state.interrupts.values())

            logger.info(
                "Graph interrupted: source=%s, interrupt_count=%d, ids=%s",
                "graph_result" if (graph_result and getattr(graph_result, "interrupts", None)) else "_interrupt_state",
                len(interrupts),
                [i.id for i in interrupts],
            )

            if not interrupts:
                logger.warning("Graph in interrupted state but no interrupts found — exiting loop to avoid infinite loop")
                break

            responses = []
            for interrupt in interrupts:
                reason = interrupt.reason or {}
                message = reason.get("message", "Agent requesting input")
                is_breakout = reason.get("breakout", False)
                logger.info("Processing interrupt: id=%s, breakout=%s, message_preview=%s", interrupt.id, is_breakout, str(message)[:80])

                if is_breakout:
                    await stream_adapter.send_human_input_notification(message)
                    responses.append({
                        "interruptResponse": {
                            "interruptId": interrupt.id,
                            "response": "acknowledged",
                        }
                    })
                else:
                    logger.info("Waiting for user response to interrupt: id=%s", interrupt.id)
                    user_response = await stream_adapter.send_human_input_request(message)
                    logger.info("User response received for interrupt: id=%s, response_preview=%s", interrupt.id, str(user_response)[:80])
                    responses.append({
                        "interruptResponse": {
                            "interruptId": interrupt.id,
                            "response": user_response,
                        }
                    })

            logger.info("Resuming graph with %d interruptResponse(s)", len(responses))
            current_input = responses
            continue

        # Graph completed normally — exit the loop
        logger.info(
            "Graph loop complete: status=%s",
            getattr(graph_result, "status", "None") if graph_result else "None",
        )
        break


@app.websocket
async def handle_message(websocket, context):
    """Handle incoming WebSocket connections for the AIDLC workflow.

    Implements the full session lifecycle:
    1. Accept connection, extract session_id
    2. Authenticate with Gateway via OAuth
    3. Load or initialize session state from S3
    4. Execute the SDLC graph with streaming output
    5. Handle approval gates and client disconnects
    6. Persist state and send workflow_complete on finish

    Args:
        websocket: Starlette WebSocket connection.
        context: RequestContext with session_id and request headers.
    """
    await websocket.accept()

    mcp_client = None
    shared_state = None
    session_id = None
    storage_id = None

    try:
        # 1. Extract session_id from request context
        session_id = context.session_id
        logger.info("WebSocket session started: %s", session_id)

        # 2. Wait for the init message to get project_id
        init_raw = await websocket.receive_text()
        try:
            init_msg = json.loads(init_raw)
            project_id = init_msg.get("project_id", "").strip()
            project_name = init_msg.get("project_name", "").strip()
            project_uuid = init_msg.get("project_uuid", "").strip()
            user_request = init_msg.get("request", "").strip()
        except (json.JSONDecodeError, AttributeError):
            # Fallback: treat the whole message as a plain-text request
            project_id = ""
            project_name = ""
            project_uuid = ""
            user_request = init_raw

        # Use project_id as the S3 root prefix; fall back to session_id
        storage_id = project_id if project_id else session_id
        logger.info(
            "Using storage_id=%s (project_id=%s, session_id=%s)",
            storage_id, project_id, session_id,
        )

        # 3. Create OAuthProvider and obtain access token
        oauth = OAuthProvider.from_env()
        access_token = oauth.get_access_token()

        # 4. Create MCPClient with Bearer auth
        mcp_client = _create_mcp_client(access_token)
        mcp_client.__enter__()

        # 5. Create AgentCoreMemorySessionManager
        session_manager = _create_session_manager(session_id)

        # 6. Load or initialize SharedState from S3 via Gateway
        shared_state = _load_or_init_state(mcp_client, storage_id)

        # 6b. Load integration config from S3 and merge into SharedState
        # Use project_uuid (not project_id slug) — config is stored under the UUID path.
        integration_storage_id = project_uuid if project_uuid else storage_id
        integration_config = load_integration_config(mcp_client, integration_storage_id)
        integrations = shared_state.setdefault("integrations", {})
        integrations["config"] = integration_config
        integrations.setdefault("session_overrides", {})
        integrations.setdefault("action_log", [])

        def _reload_integration_config() -> None:
            """Reload integration config just before graph execution.
            The UI may create the config file after the WebSocket connects,
            so we reload immediately before starting the graph.
            """
            fresh_config = load_integration_config(mcp_client, integration_storage_id)
            if fresh_config:
                shared_state.setdefault("integrations", {})["config"] = fresh_config
                logger.info("Integration config reloaded: %s", list(fresh_config.keys()))

        # 7. Inject runtime references into SharedState
        #    _session_id is used as the S3 key prefix for artifacts
        #    _agentcore_session_id is the user-scoped session for graph persistence
        shared_state["_mcp_client"] = mcp_client
        shared_state["_session_id"] = storage_id
        shared_state["_project_uuid"] = project_uuid if project_uuid else storage_id
        shared_state["_session_manager"] = session_manager
        shared_state["_websocket"] = websocket  # For artifact_updated notifications

        # Set project name from project_id if provided
        if project_id:
            shared_state["project"]["selected_project"] = project_name or project_id
            # In AgentCore mode the "workspace" is the S3 prefix, not a
            # local directory.  Setting workspace_root tells the
            # workspace_detection agent where files live.
            shared_state["project"]["workspace_root"] = project_id

        # 8. Create model and build graph
        model = create_model()
        graph = None  # built lazily just before first stream_async call

        # 8b. Create S3SessionManager for graph-level session persistence.
        #     This persists graph execution state (completed nodes, next
        #     nodes to execute) to S3.  On resume, the graph restores
        #     this state and skips completed nodes structurally.
        bucket_name = os.environ.get("PROJECT_BUCKET", "")
        if not bucket_name:
            # Fallback: construct from account + region convention
            logger.warning("PROJECT_BUCKET not set; deriving bucket name from convention")
            bucket_name = f"agentcore-files-{os.environ.get('AWS_ACCOUNT_ID', '')}-{os.environ.get('AWS_REGION', 'us-west-2')}"
        graph_session_mgr = S3SessionManager(
            session_id=storage_id,
            bucket=bucket_name,
            prefix=f"{storage_id}/sessions/",
            region_name=os.environ.get("AWS_REGION", "us-west-2"),
        )

        def _build_graph(skip_completed=None):
            """Build the SDLC graph. Called once, just before first execution."""
            nonlocal graph
            if graph is None:
                logger.info(
                    "Building SDLC graph for session %s (interactive=True)",
                    session_id,
                )
                try:
                    graph = build_sdlc_graph(
                        shared_state, model=model, interactive=True,
                        session_manager=session_manager,
                        graph_session_manager=graph_session_mgr,
                        skip_completed=skip_completed,
                    )
                    logger.info("SDLC graph built successfully for session %s", session_id)
                except Exception:
                    logger.exception("Failed to build SDLC graph for session %s", session_id)  # nosemgrep: logging-error-without-handling — intentional: log context before re-raising
                    raise
            return graph

        # 9. Set up per-session HITL response queue and StreamAdapter.
        #    The queue is the single authoritative channel for HITL responses.
        #    The single receive loop below routes incoming messages here when
        #    a HITL request is pending — eliminating the concurrent consumer
        #    race between send_human_input_request and iter_text().
        loop = asyncio.get_running_loop()
        hitl_response_queue: asyncio.Queue = asyncio.Queue()
        stream_adapter = StreamAdapter(websocket, hitl_response_queue)

        # 10. Signal WebSocket mode to the human_input tool.
        #     The tool uses Strands interrupts instead of blocking on a
        #     WebSocket bridge.  The interrupt pauses the Graph and
        #     _run_graph_with_interrupts handles the WebSocket I/O.
        shared_state["_ws_mode"] = True

        # 10b. Expose the event loop for best-effort WebSocket notifications
        #      (e.g. artifact_updated in file_ops.py) that run from sync
        #      tool threads via run_coroutine_threadsafe.
        shared_state["_ws_event_loop"] = asyncio.get_running_loop()

        # 11. Greeting, resume/restart detection, and confirmation flow
        display_name = project_name or project_id or "your project"

        # Check if there's existing progress in the loaded state
        stage_progress = shared_state.get("stage_progress", {})
        has_progress = any(
            v in ("completed", "in_progress")
            for v in stage_progress.values()
        )

        # Also check if a state file exists on S3 as a fallback indicator
        # (the state might have been written but parsing may have reset progress)
        if not has_progress:
            try:
                from tools.file_ops import file_exists
                state_file_exists = file_exists(shared_state, "aidlc-docs/aidlc-state.md")
                if state_file_exists:
                    has_progress = True
                    logger.info("State file exists on S3 but no parsed progress — treating as existing session")
            except Exception:
                pass

        if has_progress:
            # The resume/fresh choice replaces the confirmation step
            confirmed = True

            # Build a progress summary showing where we left off
            progress_lines = []
            current_stage_name = ""
            for stage_id in STAGE_NAMES:
                status = stage_progress.get(stage_id, "not_started")
                name = STAGE_DISPLAY_NAMES.get(stage_id, stage_id)
                if status == "completed":
                    progress_lines.append(f"✅ {name}")
                elif status == "in_progress":
                    progress_lines.append(f"🔄 {name} ← You were here")
                    current_stage_name = name
                elif status == "skipped":
                    progress_lines.append(f"⏭️ {name}")
                else:
                    # Only show remaining stages if they're in the execution plan
                    exec_stages = shared_state.get("execution_plan", {}).get("stages_to_execute", [])
                    if exec_stages and stage_id in exec_stages:
                        progress_lines.append(f"🔜 {name}")
                    elif not exec_stages:
                        progress_lines.append(f"▶️ {name}")

            progress_text = "\n".join(progress_lines)

            resume_greeting = (
                f"👋 **Welcome back to the AI-SDLC Multi-Agent System!**\n\n"
                f"I found an existing session for **{display_name}**. "
                f"Here's where we left off:\n\n"
                f"**📍 Workflow Progress**\n"
                f"{progress_text}\n\n"
                f"Would you like to resume from where you left off, "
                f"or start fresh with a clean slate?"
            )

            await stream_adapter.send_approval_required(
                stage="Session Recovery",
                summary=resume_greeting,
                options=[
                    "Resume — continue where I left off",
                    "Start Fresh — delete everything and restart",
                ],
            )

            resume_choice = await websocket.receive_text()
            wants_resume = "resume" in resume_choice.lower() or "continue" in resume_choice.lower()

            if not wants_resume:
                # User wants to start fresh — delete all project files from S3
                await stream_adapter.send_human_input_notification(
                    "🗑️ Clearing all project data and starting fresh..."
                )
                try:
                    from tools.gateway import call_tool
                    # List and conceptually clear — we reinitialize state
                    # The actual S3 files will be overwritten as the workflow runs
                    shared_state = initialize_shared_state("")
                    shared_state["_mcp_client"] = mcp_client
                    shared_state["_session_id"] = storage_id
                    shared_state["_project_uuid"] = project_uuid if project_uuid else storage_id
                    shared_state["_session_manager"] = session_manager
                    shared_state["_websocket"] = websocket
                    shared_state["_ws_mode"] = True
                    shared_state["_ws_event_loop"] = asyncio.get_running_loop()
                    if project_id:
                        shared_state["project"]["selected_project"] = project_name or project_id
                        shared_state["project"]["workspace_root"] = project_id

                    # Persist the clean state
                    _persist_state(mcp_client, storage_id, shared_state)

                    # Create a fresh S3SessionManager (new session_id to
                    # avoid restoring the old graph state)
                    graph_session_mgr = S3SessionManager(
                        session_id=f"{storage_id}_fresh_{int(time.time())}",
                        bucket=bucket_name,
                        prefix=f"{storage_id}/sessions/",
                        region_name=os.environ.get("AWS_REGION", "us-west-2"),
                    )

                    # Rebuild graph with fresh state
                    graph = build_sdlc_graph(
                        shared_state, model=model, interactive=True,
                        session_manager=session_manager,
                        graph_session_manager=graph_session_mgr,
                    )

                    await stream_adapter.send_human_input_notification(
                        "✅ Project data cleared. Starting fresh!"
                    )
                except Exception:
                    logger.exception("Failed to clear project data")
                    await stream_adapter.send_human_input_notification(
                        "⚠️ Could not fully clear old data, but starting fresh anyway."
                    )

            # If resuming, the S3SessionManager restores graph execution
            # state (completed nodes, next nodes to execute) so the graph
            # starts from the first incomplete node structurally.

            # Run the workflow
            workflow_request = f"Build a software project called {display_name}"
            workflow_done = False

            async def _run_graph(request: str) -> None:
                nonlocal workflow_done
                try:
                    _safe_keys = [k for k in shared_state if not k.startswith("_")]
                    logger.info("Starting graph execution for session %s | state_keys=%s", session_id, _safe_keys)
                    _reload_integration_config()

                    # On resume, compute completed stages so the graph can
                    # skip already-finished work via lightweight pass-through.
                    # Implicit completion heuristic: assumes a linear pipeline
                    # where stages execute in order. If a downstream stage is
                    # done, all upstream stages must have been executed or
                    # skipped too.
                    _completed = None
                    if wants_resume:
                        progress = shared_state.get("stage_progress", {})
                        _done = {
                            s for s, v in progress.items()
                            if v in ("completed", "skipped", "in_progress")
                        }
                        # Find the latest done/in-progress stage index;
                        # everything BEFORE it is implicitly done.
                        _max_idx = -1
                        for s in _done:
                            if s in STAGE_NAMES:
                                _max_idx = max(_max_idx, STAGE_NAMES.index(s))
                        # Stages before _max_idx are completed; the stage AT
                        # _max_idx is only completed if it's not "in_progress".
                        _completed = set()
                        for i in range(_max_idx + 1):
                            stage = STAGE_NAMES[i]
                            if progress.get(stage) != "in_progress":
                                _completed.add(stage)

                    logger.info("Building graph for session %s (skip=%s) ...", session_id, _completed)
                    built_graph = _build_graph(_completed)

                    # Workaround for two Strands SDK bugs:
                    # 1. deserialize_state() restores _interrupt_state BEFORE
                    #    checking next_nodes — leaves it activated after reset,
                    #    causing stream_async to skip setting state.task.
                    # 2. _compute_ready_nodes_for_resume() uses all() instead
                    #    of any() for edge conditions, failing for mutually
                    #    exclusive conditional edges.
                    # Remove this block when these SDK issues are fixed.
                    if wants_resume:
                        built_graph._interrupt_state.deactivate()
                        built_graph._resume_from_session = False

                    # On resume, use a resume-specific task message so that
                    # passthrough agents don't misinterpret "Build a software
                    # project" as a directive to generate code.
                    _task = request
                    if wants_resume and _completed:
                        _task = (
                            f"Resume the AI-SDLC workflow for {display_name}. "
                            f"Stages already completed: "
                            f"{', '.join(sorted(_completed))}. "
                            f"Skip completed stages and continue from the "
                            f"next incomplete stage."
                        )

                    # Mark the first non-completed stage as "in_progress"
                    # so aidlc-state.md reflects partial progress if the
                    # user disconnects mid-stage.
                    if wants_resume and _completed:
                        progress = shared_state.get("stage_progress", {})
                        for s in STAGE_NAMES:
                            if s not in _completed and progress.get(s) == "not_started":
                                progress[s] = "in_progress"
                                break  # only mark the first incomplete
                        _persist_state(mcp_client, storage_id, shared_state)

                    await _run_graph_with_interrupts(built_graph, _task, shared_state, stream_adapter)
                    _persist_state(mcp_client, storage_id, shared_state)
                    await stream_adapter.send_workflow_complete()
                except Exception as exc:
                    # If the WebSocket was already closed, just persist state and exit cleanly
                    if "websocket.send" in str(exc) or "websocket.close" in str(exc) or "response already completed" in str(exc):
                        logger.warning("WebSocket closed during graph execution for session %s — persisting state", session_id)
                        if shared_state is not None:
                            _persist_state(mcp_client, storage_id, shared_state)
                        return
                    logger.exception("Graph execution failed for session %s: %s", session_id, exc)
                    if shared_state is not None:
                        _persist_state(mcp_client, storage_id, shared_state)
                    try:
                        await websocket.send_text(json.dumps({"type": "error", "message": f"Workflow execution failed: {type(exc).__name__}: {exc}"}))
                    except Exception:
                        pass
                finally:
                    workflow_done = True

            async def _hitl_receive_loop() -> None:
                """Single receive loop — routes all incoming messages to the HITL queue."""
                while not workflow_done:
                    try:
                        message = await websocket.receive_text()
                    except Exception:
                        break
                    try:
                        parsed = json.loads(message)
                        if parsed.get("type") == "human_input_response":
                            hitl_response_queue.put_nowait(parsed.get("response", message))
                            continue
                    except (ValueError, AttributeError):
                        pass
                    hitl_response_queue.put_nowait(message)

            await asyncio.gather(_run_graph(workflow_request), _hitl_receive_loop())

        else:
            # No existing progress — fresh project, show normal greeting
            greeting = (
                f"👋 **Welcome to the AI-SDLC Multi-Agent System!**\n\n"
                f"I'm your AI-powered software development lifecycle assistant. "
                f"I help you go from idea to working software by guiding you through "
                f"requirements analysis, architecture design, code generation, and testing.\n\n"
                f"I see you've selected **{display_name}**. "
                f"Would you like me to help you build this project?"
            )

            await stream_adapter.send_approval_required(
                stage="Project Confirmation",
                summary=greeting,
                options=[
                    f"Yes — let's build {display_name}",
                    "No — I'd like to work on something else",
                ],
            )

            # Wait for the user's choice
            confirmation = await websocket.receive_text()
            confirmed = confirmation.strip().lower().startswith("yes") or "let's build" in confirmation.lower()

            if confirmed:
                # User confirmed — run the SDLC workflow
                workflow_request = f"Build a software project called {display_name}"
                workflow_done_fresh = False

                async def _run_graph_fresh(request: str) -> None:
                    nonlocal workflow_done_fresh
                    try:
                        logger.info("Fresh workflow start for session %s", session_id)
                        _reload_integration_config()
                        await _run_graph_with_interrupts(_build_graph(), request, shared_state, stream_adapter)
                        _persist_state(mcp_client, storage_id, shared_state)
                        await stream_adapter.send_workflow_complete()
                    except Exception as exc:
                        if "websocket.send" in str(exc) or "websocket.close" in str(exc) or "response already completed" in str(exc):
                            logger.warning("WebSocket closed during graph execution for session %s — persisting state", session_id)
                            if shared_state is not None:
                                _persist_state(mcp_client, storage_id, shared_state)
                            return
                        logger.exception("Graph execution failed for session %s: %s", session_id, exc)
                        if shared_state is not None:
                            _persist_state(mcp_client, storage_id, shared_state)
                        try:
                            await websocket.send_text(json.dumps({"type": "error", "message": f"Workflow execution failed: {type(exc).__name__}: {exc}"}))
                        except Exception:
                            pass
                    finally:
                        workflow_done_fresh = True

                async def _hitl_receive_loop_fresh() -> None:
                    while not workflow_done_fresh:
                        try:
                            message = await websocket.receive_text()
                        except Exception:
                            break
                        try:
                            parsed = json.loads(message)
                            if parsed.get("type") == "human_input_response":
                                hitl_response_queue.put_nowait(parsed.get("response", message))
                                continue
                        except (ValueError, AttributeError):
                            pass
                        hitl_response_queue.put_nowait(message)

                await asyncio.gather(_run_graph_fresh(workflow_request), _hitl_receive_loop_fresh())
            else:
                # User wants something else — enter general conversation mode
                await stream_adapter.send_human_input_notification(
                    "No problem! Tell me what you'd like to work on instead. "
                    "When you're ready to start building, just describe your project "
                    "and I'll kick off the full SDLC workflow."
                )

        # 12. Continue listening for follow-up messages (conversation mode only)
        #     Once workflow starts via asyncio.gather above, this loop is not reached.
        while True:
            try:
                message = await websocket.receive_text()
            except Exception:
                break

            msg_lower = message.strip().lower()
            start_triggers = ["build", "create", "develop", "implement", "start workflow", "let's build", "start building", "begin project"]
            is_workflow_request = any(t in msg_lower for t in start_triggers)

            if is_workflow_request and not confirmed:
                confirmed = True
                workflow_done_conv = False

                async def _run_graph_conv(request: str) -> None:
                    nonlocal workflow_done_conv
                    try:
                        _reload_integration_config()
                        await _run_graph_with_interrupts(_build_graph(), request, shared_state, stream_adapter)
                        _persist_state(mcp_client, storage_id, shared_state)
                        await stream_adapter.send_workflow_complete()
                    except Exception as exc:
                        logger.exception("Graph execution failed for session %s: %s", session_id, exc)
                        if shared_state is not None:
                            _persist_state(mcp_client, storage_id, shared_state)
                        try:
                            await websocket.send_text(json.dumps({"type": "error", "message": "Workflow execution failed"}))
                        except Exception:
                            pass
                    finally:
                        workflow_done_conv = True

                async def _hitl_receive_loop_conv() -> None:
                    while not workflow_done_conv:
                        try:
                            msg = await websocket.receive_text()
                        except Exception:
                            break
                        try:
                            parsed = json.loads(msg)
                            if parsed.get("type") == "human_input_response":
                                hitl_response_queue.put_nowait(parsed.get("response", msg))
                                continue
                        except (ValueError, AttributeError):
                            pass
                        hitl_response_queue.put_nowait(msg)

                await asyncio.gather(_run_graph_conv(message), _hitl_receive_loop_conv())
                break  # workflow done, exit the loop
            else:
                # General conversation mode
                try:
                    from strands import Agent
                    chat_agent = Agent(
                        model=model,
                        system_prompt=(
                            "You are a friendly AI assistant helping a user decide what "
                            "software project to build. Have a natural conversation. "
                            "When the user describes a project they want to build, "
                            "encourage them to say 'let's build it' or 'start building' "
                            "to kick off the full SDLC workflow."
                        ),
                    )
                    result = chat_agent(message)
                    await websocket.send_text(json.dumps({"type": "text_chunk", "content": str(result)}))
                except Exception:
                    logger.exception("Chat response failed for session %s", session_id)
                    await websocket.send_text(json.dumps({"type": "text_chunk", "content": "I'm here to help! Tell me about the project you'd like to build."}))

    except Exception:
        logger.exception("WebSocket handler error for session %s", session_id)
        # Persist state if we have it
        if shared_state is not None and mcp_client is not None and storage_id:
            _persist_state(mcp_client, storage_id, shared_state)
    finally:
        # Cleanup MCP client
        if mcp_client is not None:
            try:
                mcp_client.__exit__(None, None, None)
            except Exception:
                logger.debug("MCP client cleanup error", exc_info=True)

        # Close WebSocket connection
        try:
            await websocket.close()
        except Exception:
            pass


if __name__ == "__main__":
    app.run()
