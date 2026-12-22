from __future__ import annotations

"""LLM service: multi-key failover via manual retry loop using litellm.acompletion."""

import asyncio
import logging
import re
from typing import Any, Dict, List, Optional, Tuple, Union

import httpx
import litellm
from litellm.exceptions import (
    APIConnectionError,
    AuthenticationError,
    BadRequestError,
    InternalServerError,
    NotFoundError,
    PermissionDeniedError,
    RateLimitError,
    ServiceUnavailableError,
    Timeout,
)

from app.config import settings

logger = logging.getLogger(__name__)

RETRYABLE_STATUS_CODES = {401, 403, 408, 429, 500, 502, 503, 504}

# Human-readable error categories exposed in structured errors (never includes keys)
ERROR_CATEGORY_INVALID_KEY = "invalid_api_key"
ERROR_CATEGORY_QUOTA = "quota_exceeded"
ERROR_CATEGORY_MODEL_NOT_FOUND = "model_not_found"
ERROR_CATEGORY_TIMEOUT = "timeout"
ERROR_CATEGORY_PROVIDER_UNAVAILABLE = "provider_unavailable"
ERROR_CATEGORY_BAD_REQUEST = "bad_request"
ERROR_CATEGORY_ALL_EXHAUSTED = "all_providers_exhausted"


class AllProvidersFailedError(Exception):
    """Raised when every configured API key has failed or no keys are configured."""

    def __init__(self, message: str = "all providers unavailable", category: str = ERROR_CATEGORY_ALL_EXHAUSTED) -> None:
        super().__init__(message)
        self.message = message
        self.category = category


class ProviderClientError(Exception):
    """Raised for non-retryable provider errors (4xx client/content-policy errors)."""

    def __init__(self, message: str, status_code: int = 400, category: str = ERROR_CATEGORY_BAD_REQUEST) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.category = category


class StreamInterruptedError(Exception):
    """Raised when an active stream fails after tokens were already emitted."""

    def __init__(self, message: str = "Stream interrupted mid-response. Please try again.") -> None:
        super().__init__(message)
        self.message = message


# ---------------------------------------------------------------------------
# Key scrubbing helper
# ---------------------------------------------------------------------------


def scrub_secrets(text: str, extra_keys: Optional[List[str]] = None) -> str:
    """Scrub known API keys and sensitive tokens from error messages and logs."""
    if not text:
        return ""
    scrubbed = str(text)

    # Check known configured keys
    all_keys = [settings.GEMINI_API_KEY_1, settings.GEMINI_API_KEY_2]
    if extra_keys:
        all_keys.extend(extra_keys)

    for k in all_keys:
        if k and len(k.strip()) > 3:
            scrubbed = scrubbed.replace(k.strip(), "[REDACTED_KEY]")

    # Scrub query parameters and headers containing keys
    scrubbed = re.sub(r'(?i)(?:key|api_key|token)=([A-Za-z0-9_.\-]{8,})', r'key=[REDACTED]', scrubbed)
    # Scrub Google API key patterns (AIza... and AQ....)
    scrubbed = re.sub(r'AIza[0-9A-Za-z\-_]{30,}', '[REDACTED_KEY]', scrubbed)
    scrubbed = re.sub(r'AQ\.[0-9A-Za-z_\-]{20,}', '[REDACTED_KEY]', scrubbed)

    return scrubbed


def _get_configured_keys() -> List[Dict[str, str]]:
    configured_keys: List[Dict[str, str]] = []
    if settings.GEMINI_API_KEY_1 and settings.GEMINI_API_KEY_1.strip():
        configured_keys.append({"key_id": "key_1", "api_key": settings.GEMINI_API_KEY_1.strip()})
    if settings.GEMINI_API_KEY_2 and settings.GEMINI_API_KEY_2.strip():
        configured_keys.append({"key_id": "key_2", "api_key": settings.GEMINI_API_KEY_2.strip()})
    return configured_keys


def _classify_retryable_error(exc: Exception) -> str:
    if isinstance(exc, (AuthenticationError, PermissionDeniedError)):
        return ERROR_CATEGORY_INVALID_KEY
    if isinstance(exc, RateLimitError):
        return ERROR_CATEGORY_QUOTA
    if isinstance(exc, (Timeout, asyncio.TimeoutError, httpx.TimeoutException)):
        return ERROR_CATEGORY_TIMEOUT
    return ERROR_CATEGORY_PROVIDER_UNAVAILABLE


def _friendly_message_for_category(category: str) -> str:
    if category == ERROR_CATEGORY_QUOTA:
        return "Gemini quota temporarily exceeded. Please wait a moment and try again."
    if category == ERROR_CATEGORY_TIMEOUT:
        return "Request timed out while waiting for Gemini. Please try again."
    if category == ERROR_CATEGORY_INVALID_KEY:
        return "AI provider authentication failed. Please check the configured API keys."
    if category == ERROR_CATEGORY_MODEL_NOT_FOUND:
        return (
            f"The configured model '{settings.GEMINI_MODEL}' was not found or has been retired. "
            "Update GEMINI_MODEL to a currently supported model."
        )
    return "All AI providers are currently unavailable. Please try again later."


# ---------------------------------------------------------------------------
# Failure simulation helpers
# ---------------------------------------------------------------------------


def parse_simulate_header(header_value: str) -> Dict[str, Union[int, str]]:
    """
    Parse X-Simulate-Failure header.

    Examples:
        "key_1=429"             -> {"key_1": 429}
        "key_1=500,key_2=503"   -> {"key_1": 500, "key_2": 503}
        "*=429"                 -> {"*": 429}
        "key_1=timeout"         -> {"key_1": "timeout"}
    """
    result: Dict[str, Union[int, str]] = {}
    if not header_value:
        return result
    for part in header_value.split(","):
        part = part.strip()
        if "=" in part:
            k, _, v = part.partition("=")
            key_name = k.strip()
            val_str = v.strip().lower()
            try:
                result[key_name] = int(val_str)
            except ValueError:
                result[key_name] = val_str
    return result


def _make_simulated_exception(code_or_reason: Union[int, str], key_id: str) -> Exception:
    message = f"Simulated {code_or_reason} failure for {key_id}"
    model = settings.GEMINI_MODEL
    provider = "google"

    if code_or_reason == 429:
        return RateLimitError(message=message, model=model, llm_provider=provider)
    if code_or_reason in (500, 502):
        return InternalServerError(message=message, model=model, llm_provider=provider)
    if code_or_reason == 503:
        return ServiceUnavailableError(message=message, model=model, llm_provider=provider)
    if code_or_reason in (401, 403):
        return AuthenticationError(message=message, model=model, llm_provider=provider)
    if code_or_reason == 400:
        return BadRequestError(message=message, model=model, llm_provider=provider)
    if code_or_reason in ("timeout", 408, 504):
        return Timeout(message=message, model=model, llm_provider=provider)
    return ServiceUnavailableError(message=message, model=model, llm_provider=provider)


def _should_simulate(key_id: str, simulate_map: Dict[str, Union[int, str]]) -> Optional[Union[int, str]]:
    """Return the status code or reason to simulate for key_id, or None."""
    if "*" in simulate_map:
        return simulate_map["*"]
    return simulate_map.get(key_id)


def is_retryable_error(exc: Exception) -> bool:
    """Return True if the error should trigger failover to the next candidate key."""
    # Never retry BadRequest / client / content-policy errors
    if isinstance(exc, BadRequestError):
        return False

    # Server errors, rate limits, timeouts, connection issues
    if isinstance(
        exc,
        (
            RateLimitError,
            ServiceUnavailableError,
            InternalServerError,
            Timeout,
            APIConnectionError,
            AuthenticationError,
            PermissionDeniedError,
            httpx.TimeoutException,
            httpx.ConnectError,
            asyncio.TimeoutError,
        ),
    ):
        return True

    status_code = getattr(exc, "status_code", None)
    if status_code is not None and status_code in RETRYABLE_STATUS_CODES:
        return True

    # Check for keywords in message
    msg = str(exc).lower()
    retryable_keywords = (
        "rate limit",
        "quota",
        "too many requests",
        "service unavailable",
        "gateway timeout",
        "timeout",
        "connection",
        "unauthorized",
        "authentication",
        "permission",
        "malformed provider response",
        "empty stream response",
        "401",
        "403",
        "429",
        "500",
        "502",
        "503",
        "504",
    )
    return any(k in msg for k in retryable_keywords)


# ---------------------------------------------------------------------------
# Main failover function (non-streaming)
# ---------------------------------------------------------------------------


async def call_with_failover(
    messages: List[Dict[str, Any]],
    simulate_failures: Optional[Dict[str, Union[int, str]]] = None,
) -> Tuple[Any, str, int]:
    """
    Execute LLM call across configured keys in sequence.
    Unconfigured/empty keys are skipped without counting as attempts.
    Bad key 1 fails over to key 2.
    BadRequestError and NotFoundError fail immediately without failover.
    Raises AllProvidersFailedError if all configured keys fail or no keys are configured.

    Returns:
        (litellm_response, key_id_used, fallback_attempts)
    """
    configured_keys = _get_configured_keys()
    if not configured_keys:
        logger.warning("No Gemini API keys configured.")
        raise AllProvidersFailedError("all providers unavailable")

    fallback_attempts = 0
    last_error: Optional[Exception] = None
    last_category = ERROR_CATEGORY_ALL_EXHAUSTED
    timeout_s = float(settings.LLM_TIMEOUT_SECONDS)

    for idx, key_info in enumerate(configured_keys):
        key_id = key_info["key_id"]
        api_key = key_info["api_key"]

        if idx > 0:
            fallback_attempts += 1

        # ---- Failure simulation ----
        if simulate_failures:
            sim_code = _should_simulate(key_id, simulate_failures)
            if sim_code is not None:
                logger.info("Simulating %s failure for %s", sim_code, key_id)
                sim_exc = _make_simulated_exception(sim_code, key_id)
                if isinstance(sim_exc, BadRequestError):
                    raise ProviderClientError(
                        message=f"Simulated bad request for {key_id}", status_code=400
                    )
                last_error = sim_exc
                last_category = _classify_retryable_error(sim_exc)
                continue

        # ---- Real API call ----
        try:
            response = await asyncio.wait_for(
                litellm.acompletion(
                    model=settings.GEMINI_MODEL,
                    messages=messages,
                    api_key=api_key,
                    timeout=timeout_s,
                    num_retries=0,
                    caching=True,
                ),
                timeout=timeout_s + 2.0,
            )

            # Guard choices
            if not getattr(response, "choices", None) or len(response.choices) == 0:
                logger.warning("Key %s returned empty choices list", key_id)
                last_error = ValueError("Malformed provider response: empty choices list")
                last_category = ERROR_CATEGORY_PROVIDER_UNAVAILABLE
                continue
            if not getattr(response.choices[0], "message", None):
                logger.warning("Key %s returned missing message in choice", key_id)
                last_error = ValueError("Malformed provider response: missing message in choice")
                last_category = ERROR_CATEGORY_PROVIDER_UNAVAILABLE
                continue

            return response, key_id, fallback_attempts
        except ProviderClientError:
            raise
        except Exception as exc:
            scrubbed = scrub_secrets(str(exc))
            if isinstance(exc, NotFoundError):
                logger.warning(
                    "Key %s returned NotFoundError (model retired or not available): %s",
                    key_id, scrubbed,
                )
                raise ProviderClientError(
                    message=_friendly_message_for_category(ERROR_CATEGORY_MODEL_NOT_FOUND),
                    status_code=404,
                    category=ERROR_CATEGORY_MODEL_NOT_FOUND,
                )
            if isinstance(exc, BadRequestError):
                logger.warning("Key %s returned non-retryable BadRequest: %s", key_id, scrubbed)
                raise ProviderClientError(
                    message=scrubbed,
                    status_code=getattr(exc, "status_code", 400),
                    category=ERROR_CATEGORY_BAD_REQUEST,
                )

            if is_retryable_error(exc):
                cat = _classify_retryable_error(exc)
                logger.warning(
                    "Key %s failed [%s] with retryable error: %s", key_id, cat, scrubbed
                )
                last_error = exc
                last_category = cat
                continue

            # Non-retryable unexpected error
            logger.error("Key %s failed with non-retryable error: %s", key_id, scrubbed)
            raise

    safe_error_msg = scrub_secrets(str(last_error)) if last_error else "all providers unavailable"
    logger.error("All providers exhausted [%s]. Last error: %s", last_category, safe_error_msg)
    raise AllProvidersFailedError("all providers unavailable", category=last_category) from last_error


# ---------------------------------------------------------------------------
# Streaming failover function
# ---------------------------------------------------------------------------


async def stream_with_failover(
    messages: List[Dict[str, Any]],
    simulate_failures: Optional[Dict[str, Union[int, str]]] = None,
):
    """
    Stream LLM response tokens across configured keys with automatic failover.
    Failover only happens BEFORE any tokens are emitted, preventing spliced responses.
    Yields events:
      {"type": "token", "token": str}
      {"type": "done", "full_text": str, "key_id": str, "fallback_attempts": int, "input_tokens": int, "output_tokens": int}
    """
    configured_keys = _get_configured_keys()
    if not configured_keys:
        logger.warning("No Gemini API keys configured.")
        raise AllProvidersFailedError("all providers unavailable")

    fallback_attempts = 0
    last_error: Optional[Exception] = None
    last_category = ERROR_CATEGORY_ALL_EXHAUSTED
    timeout_s = float(settings.LLM_TIMEOUT_SECONDS)

    for idx, key_info in enumerate(configured_keys):
        key_id = key_info["key_id"]
        api_key = key_info["api_key"]

        if idx > 0:
            fallback_attempts += 1

        # Failure simulation check
        if simulate_failures:
            sim_code = _should_simulate(key_id, simulate_failures)
            if sim_code is not None:
                logger.info("Simulating %s failure for %s in stream", sim_code, key_id)
                sim_exc = _make_simulated_exception(sim_code, key_id)
                if isinstance(sim_exc, BadRequestError):
                    raise ProviderClientError(
                        message=f"Simulated bad request for {key_id}", status_code=400
                    )
                last_error = sim_exc
                last_category = _classify_retryable_error(sim_exc)
                continue

        full_reply_parts: List[str] = []
        try:
            # Enforce hard asyncio timeout so hung providers cannot bypass httpx timeout
            response = await asyncio.wait_for(
                litellm.acompletion(
                    model=settings.GEMINI_MODEL,
                    messages=messages,
                    api_key=api_key,
                    stream=True,
                    timeout=timeout_s,
                    num_retries=0,
                ),
                timeout=timeout_s + 2.0,
            )

            input_tokens_est = max(1, sum(len(str(m.get("content", ""))) for m in messages) // 4)
            output_tokens_est = 0
            real_input_tokens: Optional[int] = None
            real_output_tokens: Optional[int] = None

            # Iterate over the async stream generator with per-chunk idle timeout
            stream_iter = response.__aiter__()
            while True:
                try:
                    chunk = await asyncio.wait_for(stream_iter.__anext__(), timeout=timeout_s)
                except StopAsyncIteration:
                    break

                usage = getattr(chunk, "usage", None)
                if usage is not None:
                    if getattr(usage, "prompt_tokens", None) is not None:
                        real_input_tokens = int(usage.prompt_tokens)
                    if getattr(usage, "completion_tokens", None) is not None:
                        real_output_tokens = int(usage.completion_tokens)

                if not hasattr(chunk, "choices") or not chunk.choices:
                    continue
                delta = getattr(chunk.choices[0], "delta", None)
                if not delta:
                    continue
                content = getattr(delta, "content", "") or ""
                if content:
                    full_reply_parts.append(content)
                    output_tokens_est += max(1, len(content) // 4)
                    yield {"type": "token", "token": content}

            full_text = "".join(full_reply_parts)
            if not full_text.strip():
                logger.warning("Key %s returned empty stream response", key_id)
                last_error = ValueError("Empty stream response from provider")
                last_category = ERROR_CATEGORY_PROVIDER_UNAVAILABLE
                continue

            yield {
                "type": "done",
                "full_text": full_text,
                "key_id": key_id,
                "fallback_attempts": fallback_attempts,
                "input_tokens": real_input_tokens if real_input_tokens is not None else input_tokens_est,
                "output_tokens": (
                    real_output_tokens
                    if real_output_tokens is not None
                    else max(output_tokens_est, len(full_text) // 4)
                ),
            }
            return
        except (ProviderClientError, StreamInterruptedError):
            raise
        except Exception as exc:
            scrubbed = scrub_secrets(str(exc))

            # Never fail over AFTER emitting tokens — that would splice two responses together
            if full_reply_parts:
                logger.warning(
                    "Key %s stream interrupted after %d chunk(s): %s",
                    key_id, len(full_reply_parts), scrubbed,
                )
                raise StreamInterruptedError(
                    "Connection was interrupted while generating the response. Please try again."
                ) from exc

            if isinstance(exc, NotFoundError):
                logger.warning("Key %s returned NotFoundError: %s", key_id, scrubbed)
                raise ProviderClientError(
                    message=_friendly_message_for_category(ERROR_CATEGORY_MODEL_NOT_FOUND),
                    status_code=404,
                    category=ERROR_CATEGORY_MODEL_NOT_FOUND,
                )
            if isinstance(exc, BadRequestError):
                logger.warning("Key %s returned non-retryable BadRequest: %s", key_id, scrubbed)
                raise ProviderClientError(
                    message=scrubbed,
                    status_code=getattr(exc, "status_code", 400),
                    category=ERROR_CATEGORY_BAD_REQUEST,
                )

            if is_retryable_error(exc):
                cat = _classify_retryable_error(exc)
                logger.warning(
                    "Key %s stream failed [%s] with retryable error: %s", key_id, cat, scrubbed
                )
                last_error = exc
                last_category = cat
                continue

            logger.error("Key %s stream failed with non-retryable error: %s", key_id, scrubbed)
            raise

    safe_error_msg = scrub_secrets(str(last_error)) if last_error else "all providers unavailable"
    logger.error("All providers exhausted during streaming [%s]. Last error: %s", last_category, safe_error_msg)
    raise AllProvidersFailedError("all providers unavailable", category=last_category) from last_error
