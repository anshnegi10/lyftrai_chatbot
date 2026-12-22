from __future__ import annotations

"""FastAPI route definitions."""

import asyncio
import json
import logging
import re
import time
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from app.config import settings
from app.database import get_db
from app.schemas import (
    ChatRequest,
    ChatResponse,
    MessageMetadata,
    MessageOut,
    MessageOutMetadata,
    SessionHistory,
)
from app.services import conversation_service as conv_svc
from app.services.llm_service import (
    AllProvidersFailedError,
    ProviderClientError,
    StreamInterruptedError,
    _friendly_message_for_category,
    call_with_failover,
    parse_simulate_header,
    stream_with_failover,
)

logger = logging.getLogger(__name__)

router = APIRouter()

SESSION_ID_PATTERN = re.compile(r"^[a-zA-Z0-9_-]+$")


# ---------------------------------------------------------------------------
# Helper: build messages list from history + current turn
# ---------------------------------------------------------------------------


def _build_messages(
    system_prompt: Optional[str],
    history: list,
    user_message: str,
) -> List[Dict[str, Any]]:
    messages: List[Dict[str, Any]] = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    for record in history:
        if record.role in ("user", "assistant"):
            messages.append({"role": record.role, "content": record.content})
    messages.append({"role": "user", "content": user_message})
    return messages


# ---------------------------------------------------------------------------
# POST /chat
# ---------------------------------------------------------------------------


@router.post("/chat", response_model=ChatResponse)
async def chat(
    request: ChatRequest,
    raw_request: Request,
    x_simulate_failure: Optional[str] = Header(default=None, alias="X-Simulate-Failure"),
    db: Session = Depends(get_db),
):
    start_time = time.monotonic()

    # Parse failure simulation header
    simulate_failures: Optional[Dict[str, Any]] = None
    is_simulation = (
        settings.ENABLE_FAILURE_SIMULATION
        and x_simulate_failure is not None
    )
    if is_simulation:
        simulate_failures = parse_simulate_header(x_simulate_failure)

    # Load bounded conversation history for context window safety
    history = conv_svc.get_session_history(
        request.session_id, db, limit=settings.MAX_HISTORY_MESSAGES
    )

    # Build messages
    messages = _build_messages(request.system_prompt, history, request.message)

    # Bypass cache for simulated requests by injecting a unique nonce
    if is_simulation:
        nonce_msg = {
            "role": "system",
            "content": f"__simulation_nonce__={uuid.uuid4().hex}",
        }
        messages = messages + [nonce_msg]

    # Call LLM with failover
    try:
        response, key_id_used, fallback_attempts = await call_with_failover(
            messages=messages,
            simulate_failures=simulate_failures,
        )
    except AllProvidersFailedError:
        raise HTTPException(status_code=503, detail="all providers unavailable")
    except ProviderClientError as client_err:
        raise HTTPException(status_code=client_err.status_code, detail=client_err.message)

    elapsed_ms = int((time.monotonic() - start_time) * 1000)

    # Determine cache hit
    cache_hit = False
    try:
        cache_hit = bool(response._hidden_params.get("cache_hit", False))
    except Exception:
        pass

    # Extract reply text safely
    reply_text = ""
    try:
        reply_text = response.choices[0].message.content or ""
    except Exception as exc:
        logger.error("Failed to extract content from provider response: %s", exc)
        raise HTTPException(status_code=502, detail="Invalid provider response format")

    # Extract token usage safely
    input_tokens: int = 0
    output_tokens: int = 0
    try:
        input_tokens = response.usage.prompt_tokens or 0
        output_tokens = response.usage.completion_tokens or 0
    except Exception:
        pass

    # Build metadata
    if cache_hit:
        resolution_source = "LLM_CACHE"
        response_key_id = None
        response_fallback = 0
    else:
        resolution_source = "LIVE_INFERENCE"
        response_key_id = key_id_used
        response_fallback = fallback_attempts

    metadata = MessageMetadata(
        resolution_source=resolution_source,
        model=settings.GEMINI_MODEL,
        latency_ms=elapsed_ms,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        key_id=response_key_id,
        fallback_attempts=response_fallback,
    )

    # Persist turn atomically in a single transaction
    conv_svc.save_conversation_turn(
        session_id=request.session_id,
        user_content=request.message,
        assistant_content=reply_text,
        assistant_metadata={
            "resolution_source": resolution_source,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
        },
        db=db,
    )

    return ChatResponse(
        session_id=request.session_id,
        reply=reply_text,
        metadata=metadata,
    )


# ---------------------------------------------------------------------------
# POST /chat/stream — Live token streaming via Server-Sent Events (SSE)
# ---------------------------------------------------------------------------


@router.post("/chat/stream")
async def chat_stream(
    request: ChatRequest,
    raw_request: Request,
    x_simulate_failure: Optional[str] = Header(default=None, alias="X-Simulate-Failure"),
    db: Session = Depends(get_db),
):
    start_time = time.monotonic()

    # Parse failure simulation header
    simulate_failures: Optional[Dict[str, Any]] = None
    is_simulation = (
        settings.ENABLE_FAILURE_SIMULATION
        and x_simulate_failure is not None
    )
    if is_simulation:
        simulate_failures = parse_simulate_header(x_simulate_failure)

    # Load bounded conversation history BEFORE entering the streaming response
    # and capture the engine bind so persistence uses a fresh session after streaming completes.
    history = conv_svc.get_session_history(
        request.session_id, db, limit=settings.MAX_HISTORY_MESSAGES
    )
    db_bind = db.get_bind()

    # Build messages
    messages = _build_messages(request.system_prompt, history, request.message)

    # Bypass cache for simulated requests by injecting a unique nonce
    if is_simulation:
        nonce_msg = {
            "role": "system",
            "content": f"__simulation_nonce__={uuid.uuid4().hex}",
        }
        messages = messages + [nonce_msg]

    async def sse_event_generator():
        try:
            async for event in stream_with_failover(
                messages=messages,
                simulate_failures=simulate_failures,
            ):
                if await raw_request.is_disconnected():
                    logger.info(
                        "Client disconnected during stream for session %s", request.session_id
                    )
                    return

                if event["type"] == "token":
                    payload = json.dumps({"token": event["token"]})
                    yield f"data: {payload}\n\n"

                elif event["type"] == "done":
                    full_reply = event["full_text"]
                    elapsed_ms = int((time.monotonic() - start_time) * 1000)

                    # Persist turn atomically ONLY on full, non-empty stream completion
                    # using a fresh SQLAlchemy session bound to the same engine.
                    if full_reply.strip():
                        try:
                            with Session(bind=db_bind) as save_db:
                                conv_svc.save_conversation_turn(
                                    session_id=request.session_id,
                                    user_content=request.message,
                                    assistant_content=full_reply,
                                    assistant_metadata={
                                        "resolution_source": "LIVE_INFERENCE",
                                        "input_tokens": event["input_tokens"],
                                        "output_tokens": event["output_tokens"],
                                    },
                                    db=save_db,
                                )
                        except Exception as persist_err:
                            logger.error("Failed to persist streaming turn: %s", persist_err)

                    meta = {
                        "resolution_source": "LIVE_INFERENCE",
                        "model": settings.GEMINI_MODEL,
                        "latency_ms": elapsed_ms,
                        "input_tokens": event["input_tokens"],
                        "output_tokens": event["output_tokens"],
                        "key_id": event["key_id"],
                        "fallback_attempts": event["fallback_attempts"],
                    }
                    yield f"data: {json.dumps({'metadata': meta})}\n\n"
                    yield "data: [DONE]\n\n"
                    return

        except asyncio.CancelledError:
            logger.info("Stream cancelled by client for session %s", request.session_id)
            return
        except StreamInterruptedError as sie:
            err_payload = json.dumps({"error": sie.message, "fallback_eligible": False})
            yield f"data: {err_payload}\n\n"
        except AllProvidersFailedError as afe:
            err_payload = json.dumps({
                "error": _friendly_message_for_category(afe.category),
                "fallback_eligible": False,
            })
            yield f"data: {err_payload}\n\n"
        except ProviderClientError as pce:
            err_payload = json.dumps({"error": pce.message, "fallback_eligible": False})
            yield f"data: {err_payload}\n\n"
        except Exception as exc:
            logger.error("Streaming error: %s", exc)
            err_payload = json.dumps({
                "error": "Connection interrupted. Please try again.",
                "fallback_eligible": False,
            })
            yield f"data: {err_payload}\n\n"

    return StreamingResponse(
        sse_event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# GET /sessions/{session_id}/messages
# ---------------------------------------------------------------------------


@router.get("/sessions/{session_id}/messages", response_model=SessionHistory)
def get_session_messages(session_id: str, db: Session = Depends(get_db)):
    if not SESSION_ID_PATTERN.match(session_id):
        raise HTTPException(status_code=400, detail="Invalid session_id format")

    if not conv_svc.session_exists(session_id, db):
        raise HTTPException(status_code=404, detail=f"Session '{session_id}' not found")

    history = conv_svc.get_session_history(session_id, db)

    out_messages: List[MessageOut] = []
    for record in history:
        # Skip system prompt rows if any were present
        if record.role == "system":
            continue
        msg_meta: Optional[MessageOutMetadata] = None
        if record.meta_json:
            try:
                raw = json.loads(record.meta_json)
                msg_meta = MessageOutMetadata(
                    resolution_source=raw.get("resolution_source"),
                    input_tokens=raw.get("input_tokens"),
                    output_tokens=raw.get("output_tokens"),
                )
            except Exception:
                pass
        out_messages.append(
            MessageOut(role=record.role, content=record.content, metadata=msg_meta)
        )

    return SessionHistory(session_id=session_id, messages=out_messages)
