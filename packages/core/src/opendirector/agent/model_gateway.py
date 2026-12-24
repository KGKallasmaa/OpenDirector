import asyncio
import base64
import binascii
import codecs
from contextlib import suppress
import hashlib
import json
import logging
import os
import re
import secrets
from pathlib import Path
from time import monotonic, time

import httpx

from opendirector.agent.attachments import attach_openai_images
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers import bailian
from opendirector.integrations.chat_completions import (
    ERROR_BODY_LIMIT,
    classify_reasoning_effort_rejection_scope,
    gateway_chat_payload,
    reasoning_effort_fallback_allowed,
    reasoning_effort_rejection_remembered,
    remember_reasoning_effort_rejection_scope,
)
from opendirector.integrations.generation_errors import REASONING_EFFORT_REJECTED_CODE
from opendirector.integrations.http_settings import (
    MODEL_HTTP_HOOKS,
    MODEL_JOB_CONTEXT,
    auth_headers,
    trust_environment,
)

logger = logging.getLogger(__name__)
GATEWAY_REQUEST_LIMIT_BYTES = 48 * 1024 * 1024
COMPACTION_MAX_TOKENS = 4096
MAX_JSON_USAGE_BYTES = 2 * 1024 * 1024


_DATA_URI = re.compile(r"data:([A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+|);base64,([A-Za-z0-9+/]+={0,2})", re.IGNORECASE | re.ASCII)


def _media_summary(match: re.Match[str]) -> str:
    mime, encoded = match.group(1) or "application/octet-stream", match.group(2)
    try:
        raw = base64.b64decode(encoded + "=" * (-len(encoded) % 4))
    except (binascii.Error, ValueError):
        raw = encoded.encode("ascii")
    return f"[omitted inline media: mime={mime} bytes={len(raw)} sha256={hashlib.sha256(raw).hexdigest()}]"


def trace_safe_payload(value: object) -> object:
    if isinstance(value, str):
        return _DATA_URI.sub(_media_summary, value)
    if isinstance(value, list):
        return [trace_safe_payload(item) for item in value]
    if isinstance(value, dict):
        return {key: trace_safe_payload(item) for key, item in value.items()}
    return value


def _token_count(value: object) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return value
    return None


def normalize_usage(raw: object) -> dict[str, int] | None:
    if not isinstance(raw, dict):
        return None
    prompt = _token_count(raw.get("prompt_tokens"))
    if prompt is None:
        prompt = _token_count(raw.get("input_tokens"))
    completion = _token_count(raw.get("completion_tokens"))
    if completion is None:
        completion = _token_count(raw.get("output_tokens"))
    total = _token_count(raw.get("total_tokens"))
    if total is None and prompt is not None and completion is not None:
        total = prompt + completion

    prompt_details = raw.get("prompt_tokens_details")
    if not isinstance(prompt_details, dict):
        prompt_details = raw.get("input_tokens_details")
    if not isinstance(prompt_details, dict):
        prompt_details = {}
    completion_details = raw.get("completion_tokens_details")
    if not isinstance(completion_details, dict):
        completion_details = raw.get("output_tokens_details")
    if not isinstance(completion_details, dict):
        completion_details = {}

    cached = _token_count(prompt_details.get("cached_tokens"))
    if cached is None:
        cached = _token_count(raw.get("prompt_cache_hit_tokens"))
    if cached is None:
        cached = _token_count(raw.get("cache_read_input_tokens"))
    cache_write = _token_count(raw.get("cache_creation_input_tokens"))
    cache_miss = _token_count(raw.get("prompt_cache_miss_tokens"))
    if cache_miss is None and prompt is not None and cached is not None:
        cache_miss = max(0, prompt - cached)
    reasoning = _token_count(completion_details.get("reasoning_tokens"))
    if reasoning is None:
        reasoning = _token_count(raw.get("reasoning_tokens"))

    if (
        prompt is None
        and completion is None
        and total is None
        and cached is None
        and cache_write is None
    ):
        return None

    usage: dict[str, int] = {}
    if prompt is not None:
        usage["promptTokens"] = prompt
    if completion is not None:
        usage["completionTokens"] = completion
    if total is not None:
        usage["totalTokens"] = total
    if cached is not None:
        usage["cachedPromptTokens"] = cached
    if cache_write is not None:
        usage["cacheWritePromptTokens"] = cache_write
    if cache_miss is not None:
        usage["cacheMissPromptTokens"] = cache_miss
    if reasoning is not None:
        usage["reasoningTokens"] = reasoning
    return usage


COMPACTION_SYSTEM_PREFIX = (
    "You are a context summarization assistant. Your task is to read a conversation"
)


def is_compaction_request(messages: object) -> bool:
    if not isinstance(messages, list):
        return False
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in ("system", "developer"):
            continue
        content = message.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            text = "\n".join(
                block["text"]
                for block in content
                if isinstance(block, dict)
                and block.get("type") == "text"
                and isinstance(block.get("text"), str)
            )
        else:
            continue
        if text.lstrip().startswith(COMPACTION_SYSTEM_PREFIX):
            return True
    return False


def _merge_usage(previous: dict[str, int] | None, observed: dict[str, int] | None) -> dict[str, int] | None:
    if observed is None:
        return previous
    if previous is None:
        return dict(observed)
    merged = {**previous, **observed}
    prompt = merged.get("promptTokens")
    completion = merged.get("completionTokens")
    if prompt is not None and completion is not None and "totalTokens" not in observed:
        merged["totalTokens"] = max(merged.get("totalTokens", 0), prompt + completion)
    cached = merged.get("cachedPromptTokens")
    if prompt is not None and cached is not None and "cacheMissPromptTokens" not in observed:
        merged["cacheMissPromptTokens"] = max(0, prompt - cached)
    return merged


async def _read_error_prefix(response: httpx.Response, limit: int = ERROR_BODY_LIMIT):
    iterator = response.aiter_bytes()
    chunks: list[bytes] = []
    preview = bytearray()
    while len(preview) < limit:
        try:
            chunk = await anext(iterator)
        except StopAsyncIteration:
            break
        if not chunk:
            continue
        chunks.append(chunk)
        remaining = limit - len(preview)
        preview.extend(chunk[:remaining])
        if len(chunk) > remaining:
            break
    return bytes(preview), chunks, iterator


class ModelGateway:
    """Loopback-only OpenAI transport for the bundled runtime's configured model."""

    def __init__(self, config: dict, thinking: str, token: str, project_id: str,
                 turn_id: str, transport: httpx.AsyncBaseTransport | None = None,
                 *, trace_path: Path | None = None, attachments=()):
        self.config, self.thinking, self.token = config, thinking, token
        self.attachments = tuple(attachments or ())
        self.project_id, self.turn_id, self.transport = project_id, turn_id, transport
        self.trace_path = trace_path
        self.active: set[asyncio.Task] = set()
        self.closed = False
        self._summary_written = False
        self.request_count = 0
        self.completed_requests = 0
        self.usage_reported_requests = 0
        self._cache_reported = False
        self._totals = {
            "promptTokens": 0,
            "completionTokens": 0,
            "totalTokens": 0,
            "cachedPromptTokens": 0,
            "cacheWritePromptTokens": 0,
            "reasoningTokens": 0,
        }

    def usage_summary(self) -> dict[str, int | float | None]:
        prompt = self._totals["promptTokens"]
        cached = self._totals["cachedPromptTokens"]
        hit_rate = round(min(cached, prompt) / prompt, 4) if self._cache_reported and prompt > 0 else None
        return {
            "requestCount": self.request_count,
            "completedRequests": self.completed_requests,
            "usageReportedRequests": self.usage_reported_requests,
            **self._totals,
            "cacheHitRate": hit_rate,
        }

    def close(self) -> dict[str, int | float | None]:
        self.closed = True
        summary = self.usage_summary()
        if not self._summary_written and self.request_count > 0:
            self._summary_written = True
            self.trace("turn.usage", "summary", **summary)
        return summary

    def _record_completion(self, status_code: int, usage: dict[str, int] | None) -> None:
        if 200 <= status_code < 300:
            self.completed_requests += 1
        if usage is None:
            return
        self.usage_reported_requests += 1
        if "cachedPromptTokens" in usage:
            self._cache_reported = True
        for key in self._totals:
            self._totals[key] += usage.get(key, 0)

    def _traced_payload(self, payload: object) -> object:
        try:
            return trace_safe_payload(payload)
        except Exception:
            logger.exception("Cannot summarise model request for turn %s", self.turn_id)
            return {"omitted": "request body could not be summarised for the trace"}

    def trace(self, event: str, request_id: str, **details: object) -> None:
        if self.trace_path is None:
            return
        record = {
            "event": event,
            "turnId": self.turn_id,
            "requestId": request_id,
            "timestamp": time(),
            **details,
        }
        try:
            fd = os.open(self.trace_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as output:
                output.write(json.dumps(record, ensure_ascii=False) + "\n")
        except OSError:
            logger.exception("Cannot write model trace for turn %s", self.turn_id)

    def trace_reasoning(self, request_id: str, data: str) -> dict[str, int] | None:
        try:
            event = json.loads(data)
        except json.JSONDecodeError:
            return None
        if not isinstance(event, dict):
            return None
        choices = event.get("choices")
        if isinstance(choices, list):
            for choice in choices:
                if not isinstance(choice, dict) or not isinstance(choice.get("delta"), dict):
                    continue
                text = choice["delta"].get("reasoning_content")
                if isinstance(text, str) and text:
                    self.trace("model.reasoning", request_id, choiceIndex=choice.get("index", 0), text=text)
        return normalize_usage(event.get("usage"))

    def connect(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        task = asyncio.create_task(self.request(reader, writer))
        self.active.add(task)
        task.add_done_callback(self.active.discard)

    async def request(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        status_sent = False
        request_id = None
        started = monotonic()
        forwarded_bytes = 0
        context = MODEL_JOB_CONTEXT.set((self.project_id, self.turn_id))
        try:
            async with asyncio.timeout(180):
                request = await reader.readuntil(b"\r\n\r\n")
                lines = request.decode("ascii").split("\r\n")
                headers = {
                    key.lower(): value
                    for key, value in (
                        line.split(":", 1) for line in lines[1:] if ":" in line
                    )
                }
                method, path, _ = lines[0].split(" ")
                authorized = secrets.compare_digest(
                    headers.get("authorization", "").strip(), f"Bearer {self.token}"
                )
                length = int(headers.get("content-length", "0"))
                if (
                    method != "POST"
                    or path != "/chat/completions"
                    or not authorized
                    or self.closed
                    or not 0 < length <= GATEWAY_REQUEST_LIMIT_BYTES
                ):
                    writer.write(
                        b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    await writer.drain()
                    return
                payload = json.loads(await reader.readexactly(length))
                requested_limit = payload.get("max_completion_tokens") or payload.get("max_tokens")
                compaction = is_compaction_request(payload.get("messages"))
                payload.pop("max_tokens", None)
                payload.pop("max_completion_tokens", None)
                thinking = "off" if compaction else self.thinking
                messages = payload["messages"]
                if self.attachments and not compaction:
                    messages = attach_openai_images(messages, self.attachments)
                updated = gateway_chat_payload(self.config, messages, thinking)
                if compaction:
                    requested = (
                        requested_limit
                        if isinstance(requested_limit, int)
                        and not isinstance(requested_limit, bool)
                        and requested_limit > 0
                        else COMPACTION_MAX_TOKENS
                    )
                    field = "max_completion_tokens" if "max_completion_tokens" in updated else "max_tokens"
                    updated[field] = min(
                        int(updated[field]), COMPACTION_MAX_TOKENS, requested
                    )
                payload.update(updated)
                payload["model"] = self.config["modelId"]
                url = bailian.compatible_api_base(self.config["url"]).rstrip("/") + "/chat/completions"
                fallback_allowed = reasoning_effort_fallback_allowed(self.config)
                if reasoning_effort_rejection_remembered(self.config, payload.get("reasoning_effort")):
                    payload.pop("reasoning_effort", None)
                async with httpx.AsyncClient(
                    transport=self.transport,
                    event_hooks=MODEL_HTTP_HOOKS,
                    trust_env=trust_environment(url, config=self.config),
                    timeout=httpx.Timeout(120, connect=15),
                ) as client:
                    for attempt in range(2):
                        sent_effort = payload.get("reasoning_effort")
                        request_id = secrets.token_hex(8)
                        self.request_count += 1
                        if self.trace_path is not None:
                            self.trace("model.request", request_id, payload=self._traced_payload(payload))
                        usage: dict[str, int] | None = None
                        response_status = 0
                        async with client.stream(
                            "POST",
                            url,
                            headers=auth_headers(self.config),
                            json=payload,
                        ) as response:
                            response_status = response.status_code
                            self.trace(
                                "model.response", request_id,
                                status=response_status,
                                elapsedMs=round((monotonic() - started) * 1000),
                            )
                            replay_chunks = None
                            remaining = None
                            synthetic_body = None
                            content_type = response.headers.get(
                                "content-type", "application/json"
                            )
                            if (response_status == 400 and fallback_allowed
                                    and ("reasoning_effort" in payload or attempt == 1)):
                                preview, replay_chunks, remaining = await _read_error_prefix(response)
                                rejected, rejected_value, scope = classify_reasoning_effort_rejection_scope(
                                    response_status, preview)
                                if rejected:
                                    remember_value = rejected_value
                                    if remember_value is None and scope != "blanket":
                                        remember_value = sent_effort
                                    remember_reasoning_effort_rejection_scope(self.config, scope, remember_value)
                                    if attempt == 0:
                                        payload = {
                                            key: item for key, item in payload.items()
                                            if key != "reasoning_effort"
                                        }
                                        continue
                                    synthetic_body = json.dumps({
                                        "error": {
                                            "code": REASONING_EFFORT_REJECTED_CODE,
                                            "type": "invalid_request_error",
                                            "message": (
                                                f"{REASONING_EFFORT_REJECTED_CODE}: "
                                                "The model gateway rejected the reasoning effort parameter (reasoning_effort)."
                                            ),
                                        }
                                    }, ensure_ascii=False).encode("utf-8")
                                    content_type = "application/json"
                            writer.write(
                                f"HTTP/1.1 {response_status} Response\r\nContent-Type: {content_type}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".encode()
                            )
                            status_sent = True
                            await writer.drain()
                            is_sse = "text/event-stream" in content_type
                            collect_json = (
                                not is_sse
                                and 200 <= response_status < 300
                                and "json" in content_type.lower()
                            )
                            json_body = bytearray() if collect_json else None
                            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                            buffer = ""
                            event_lines = []

                            async def chunks():
                                if synthetic_body is not None:
                                    yield synthetic_body
                                elif remaining is not None:
                                    for chunk in replay_chunks:
                                        yield chunk
                                    async for chunk in remaining:
                                        yield chunk
                                else:
                                    async for chunk in response.aiter_bytes():
                                        yield chunk

                            async for chunk in chunks():
                                if not chunk:
                                    continue
                                writer.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                                await writer.drain()
                                forwarded_bytes += len(chunk)
                                if json_body is not None:
                                    if len(json_body) + len(chunk) <= MAX_JSON_USAGE_BYTES:
                                        json_body.extend(chunk)
                                    else:
                                        json_body = None
                                    continue
                                if not is_sse:
                                    continue
                                buffer += decoder.decode(chunk)
                                while "\n" in buffer:
                                    line, _, buffer = buffer.partition("\n")
                                    line = line.rstrip("\r")
                                    if line.startswith("data:"):
                                        event_lines.append(line[5:].lstrip(" "))
                                    elif not line and event_lines:
                                        data = "\n".join(event_lines)
                                        event_lines.clear()
                                        if data != "[DONE]":
                                            observed = self.trace_reasoning(request_id, data)
                                            usage = _merge_usage(usage, observed)
                            if is_sse:
                                buffer += decoder.decode(b"", final=True)
                                for line in buffer.splitlines():
                                    line = line.rstrip("\r")
                                    if line.startswith("data:"):
                                        event_lines.append(line[5:].lstrip(" "))
                                if event_lines:
                                    data = "\n".join(event_lines)
                                    event_lines.clear()
                                    if data != "[DONE]":
                                        observed = self.trace_reasoning(request_id, data)
                                        usage = _merge_usage(usage, observed)
                            elif json_body:
                                with suppress(UnicodeDecodeError, json.JSONDecodeError):
                                    parsed = json.loads(json_body.decode("utf-8"))
                                    if isinstance(parsed, dict):
                                        usage = normalize_usage(parsed.get("usage"))
                        break
                # Only successful exhaustion and cleanup may terminate this response.
                # Sending this in finally would disguise a truncated body as complete.
                writer.write(b"0\r\n\r\n")
                await writer.drain()
                self._record_completion(response_status, usage)
                self.trace("model.completed", request_id, forwardedBytes=forwarded_bytes,
                           elapsedMs=round((monotonic() - started) * 1000),
                           **({"usage": usage} if usage is not None else {}))
        except asyncio.CancelledError:
            if request_id is not None:
                self.trace("model.cancelled", request_id, forwardedBytes=forwarded_bytes)
            raise
        except (
            ProjectError,
            TypeError,
            httpx.HTTPError,
            OSError,
            ValueError,
            KeyError,
            asyncio.IncompleteReadError,
            asyncio.LimitOverrunError,
            TimeoutError,
        ) as failure:
            if request_id is not None:
                self.trace("model.error", request_id, error=type(failure).__name__,
                           forwardedBytes=forwarded_bytes)
            logger.error(
                f"agent.model.error turn_id={self.turn_id} failure={type(failure).__name__}"
            )
            if not status_sent:
                status = failure.status if isinstance(failure, ProjectError) else 502
                # Do not expose provider credentials or local exception messages.
                with suppress(OSError):
                    writer.write(
                        f"HTTP/1.1 {status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode()
                    )
                    await writer.drain()
        finally:
            MODEL_JOB_CONTEXT.reset(context)
            writer.close()
            # A broken downstream connection must not replace the original failure
            # or cancellation with a cleanup error.
            with suppress(OSError, TimeoutError):
                await asyncio.wait_for(writer.wait_closed(), 5)
