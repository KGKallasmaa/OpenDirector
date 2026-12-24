"""Chat Completions streaming, including provider-specific thinking parameters."""

from base64 import b64encode
import json
import logging
import re
from urllib.parse import urlsplit, urlunsplit

import httpx

from opendirector.integrations.http_settings import MODEL_HTTP_HOOKS, trust_environment

from opendirector.domain.projects import ProjectError
from opendirector.domain.providers import bailian
from opendirector.integrations.generation_errors import (
    checked,
    provider_failure,
    reasoning_effort_failure,
    transport_failure,
)


logger = logging.getLogger(__name__)

CHAT_MAX_TOKENS = 8192
DEEPSEEK_THINKING_HEADROOM = {
    "low": 16384,
    "high": 24576,
    "max": 49152,
}
DEEPSEEK_THINKING_MAX_TOKENS_CAP = 65536
DEEPSEEK_THINKING_MAX_EFFORT_CAP = 131072
MAX_TOOL_CALLS_PER_STEP = 16
ERROR_BODY_LIMIT = 64 * 1024
_REASONING_EFFORT_FALLBACK_EXCLUDED_HOSTS = frozenset({
    "api.deepseek.com",
    "open.bigmodel.cn",
    "api.atlascloud.ai",
})
_REASONING_EFFORT_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])reasoning_effort(?![A-Za-z0-9_])", re.IGNORECASE
)
_REASONING_EFFORT_NOUN = (
    r"(?:inputs?|parameters?|params?|fields?|arguments?|options?|properties?|"
    r"settings?|keys?|values?)"
)
_REASONING_EFFORT_VALUE = (
    r"(?:['\"`][^'\"`]*['\"`]|"
    r"(?:minimal|low|medium|high|xhigh|none|auto|-?\d+(?:\.\d+)?))"
)
_REASONING_EFFORT_BARE_VALUE = (
    r"(?:minimal|low|medium|high|xhigh|max|none|auto|off|disabled|-?\d+(?:\.\d+)?)"
)
_REASONING_EFFORT_VALUE_TOKEN = (
    r"(?:['\"`]([^'\"`]+)['\"`]|"
    rf"(?<![A-Za-z0-9_])({_REASONING_EFFORT_BARE_VALUE})(?![A-Za-z0-9_]))"
)
_REASONING_EFFORT_ASSIGNED_VALUE_RE = re.compile(
    rf"(?<![A-Za-z0-9_])reasoning_effort(?![A-Za-z0-9_])\s*[:=]\s*{_REASONING_EFFORT_VALUE_TOKEN}",
    re.IGNORECASE,
)
_LEADING_QUOTED_REASONING_EFFORT_VALUE_RE = re.compile(
    rf"(?<=[A-Za-z0-9_])(['\"`]{_REASONING_EFFORT_BARE_VALUE}['\"`])",
    re.IGNORECASE,
)
_TRAILING_QUOTED_REASONING_EFFORT_VALUE_RE = re.compile(
    rf"(['\"`]{_REASONING_EFFORT_BARE_VALUE}['\"`])(?=[A-Za-z0-9_])",
    re.IGNORECASE,
)
_REASONING_EFFORT_FIELD_VALUE_RE = re.compile(
    rf"(?<![A-Za-z0-9_])reasoning_effort(?![A-Za-z0-9_])"
    rf"(?:\s+(?:inputs?|parameters?|params?|fields?|arguments?|options?|properties?|settings?|keys?|values?)){{0,2}}"
    rf"\s+{_REASONING_EFFORT_VALUE_TOKEN}",
    re.IGNORECASE,
)
_REASONING_EFFORT_VALUE_WORD_RE = re.compile(
    rf"(?<![A-Za-z0-9_])(?:value|option|setting)\s*(?:[:=]\s*)?{_REASONING_EFFORT_VALUE_TOKEN}",
    re.IGNORECASE,
)
_REASONING_EFFORT_VALUE_FOR_FIELD_RE = re.compile(
    rf"(?<![A-Za-z0-9_]){_REASONING_EFFORT_VALUE_TOKEN}\s+"
    r"(?:(?:is|are|was|were)\s+)?"
    r"(?:(?:not\s+)?(?:a\s+)?(?:supported|valid|allowed|permitted|accepted|recognized|known)|"
    r"unsupported|invalid|forbidden|disallowed|rejected)"
    r"\s+(?:for|of)\s+(?:the\s+)?(?:(?:parameter|param|field|argument|option|property|setting|key)\s+)?"
    r"reasoning_effort(?![A-Za-z0-9_])",
    re.IGNORECASE,
)
_REASONING_EFFORT_FIELD_NOUN = (
    r"(?:parameters?|params?|fields?|arguments?|options?|properties?|settings?|keys?|inputs?)"
)
_REASONING_EFFORT_VALUE_SIGNAL_RE = re.compile(
    r"(?<![A-Za-z0-9_])values?(?![A-Za-z0-9_])", re.IGNORECASE
)
_REASONING_EFFORT_BLANKET_RE = re.compile(
    r"(?:"
    r"(?<![A-Za-z0-9_])(?:unsupported|invalid|unknown|unrecognized|unexpected|unused|forbidden|disallowed|extra|rejected|no\s+such)"
    rf"\s+(?:(?:the\s+)?(?:request\s+)?)?{_REASONING_EFFORT_FIELD_NOUN}(?![A-Za-z0-9_])"
    r"|"
    rf"(?<![A-Za-z0-9_]){_REASONING_EFFORT_FIELD_NOUN}(?![A-Za-z0-9_])"
    r"\s+(?:(?:is|are|was|were)\s+)?(?:not\s+)?(?:supported|allowed|permitted|accepted|recognized|known|valid|unsupported|invalid|forbidden|disallowed|rejected)"
    r"|"
    r"(?<![A-Za-z0-9_])(?:does(?:n't|\s+not)\s+(?:support|accept|recognize|recognise|allow|permit)|"
    r"not\s+(?:support(?:ed)?|accept(?:ed)?|allowed|permitted|recognized|known)|"
    r"unsupported|"
    r"(?:cannot|can't|unable\s+to)\s+(?:be\s+)?(?:use[d]?|accept(?:ed)?|set|include[d]?|pass(?:ed)?|provide[d]?|sent?)|"
    r"must\s+not\s+be\s+(?:provided|sent|used|set|included)|"
    r"extra\s+inputs?\s+(?:are|is)\s+not\s+permitted)"
    r")",
    re.IGNORECASE,
)
_REASONING_EFFORT_REJECTION_WORD = (
    r"(?:unsupported|invalid|unknown|unrecognized|unexpected|unused|forbidden|"
    r"disallowed|extra|rejected)"
)
_REASONING_EFFORT_REJECTION_PHRASE = (
    r"(?<![A-Za-z0-9_])(?:"
    rf"{_REASONING_EFFORT_REJECTION_WORD}|"
    r"not\s+(?:a\s+)?(?:supported|valid|allowed|permitted|recognized|known|accepted)|"
    r"does(?:n't|\s+not)\s+(?:support|accept|recognize|recognise|allow|permit)|"
    r"not\s+(?:support(?:ed)?|accept(?:ed)?)|"
    r"(?:cannot|can't|unable\s+to)\s+(?:be\s+)?(?:use[d]?|accept(?:ed)?|set|"
    r"include[d]?|pass(?:ed)?|provide[d]?|sent?)|"
    r"no\s+such|omit(?:ted)?|remove(?:d)?|"
    r"must\s+not\s+be\s+(?:provided|sent|used|set|included)"
    r")(?![A-Za-z0-9_])"
)
_REASONING_EFFORT_PRE_WORD_RE = re.compile(
    rf"(?<![A-Za-z0-9_]){_REASONING_EFFORT_REJECTION_WORD}\b"
    rf"(?:\s+(?:request\s+)?{_REASONING_EFFORT_NOUN})?"
    rf"(?:\s+(?:the\s+)?{_REASONING_EFFORT_NOUN})?"
    rf"(?:\s+{_REASONING_EFFORT_VALUE})?"
    r"(?:\s+(?:supplied|provided|given|present))?"
    r"(?:\s+(?:for|of))?"
    rf"(?:\s+(?:the\s+)?(?:request\s+)?{_REASONING_EFFORT_NOUN})?"
    r"\s*[:=]?\s*(?:\[\s*)?['\"`]?\s*$",
    re.IGNORECASE,
)
_REASONING_EFFORT_PRE_PREDICATE_RE = re.compile(
    r"(?:does(?:n't|\s+not)\s+(?:support|accept|recognize|recognise|allow|permit)|"
    r"not\s+(?:support(?:ed)?|accept(?:ed)?|allowed|permitted)|unsupported|no\s+such|"
    r"(?:cannot|can't|unable\s+to)\s+(?:be\s+)?(?:use[d]?|accept(?:ed)?|set|"
    r"include[d]?|pass(?:ed)?|provide[d]?|sent?)|"
    r"extra\s+inputs?\s+are\s+not\s+permitted|"
    r"reject(?:s|ed)?|forbid(?:s|den)?)(?![A-Za-z0-9_])"
    rf"(?:\s+(?:the\s+)?(?:request\s+)?{_REASONING_EFFORT_NOUN})?"
    r"\s*[:=]?\s*(?:\[\s*)?(?:the\s+)?(?:request\s+)?['\"`]?\s*$",
    re.IGNORECASE,
)
_REASONING_EFFORT_PRE_VALUE_RE = re.compile(
    r"(?:(?:the\s+)?(?:value|requirement|setting|option|field|parameter)\s+)?"
    rf"(?:{_REASONING_EFFORT_VALUE}\s+)?"
    r"(?:(?:is|are|was|were)\s+)?"
    + _REASONING_EFFORT_REJECTION_PHRASE
    + r"\s+(?:for|of)\s+(?:(?:the\s+)?(?:parameter|param|field|argument|option|"
    r"property|setting|key)\s+)?$",
    re.IGNORECASE,
)
_REASONING_EFFORT_POST_REJECTION_RE = re.compile(
    r"^\s*"
    rf"(?:(?:{_REASONING_EFFORT_NOUN})\b\s*){{0,2}}"
    r"(?:[:=]\s*)?"
    rf"(?:{_REASONING_EFFORT_VALUE}\s*)?"
    r"(?:(?:is|are|was|were|has|have|contains?|will\s+be|should\s+be|must\s+be|"
    r"may\s+be|can\s+be)\s+(?:an?\s+|also\s+|no\s+longer\s+)?)?"
    + _REASONING_EFFORT_REJECTION_PHRASE,
    re.IGNORECASE,
)
_REASONING_EFFORT_REQUIRED_RE = re.compile(r"\b(?:required|missing)\b", re.IGNORECASE)
_NEWLINE_CONTINUATION_RE = re.compile(r"([:=\[])[ \t]*[\r\n]+[ \t]*")
_TEXT_SUBCLAUSE_SPLIT_RE = re.compile(r"[,;()\n\r]+|(?<=[.!?])[ \t]+")
_REASONING_EFFORT_LIST_NOUN = (
    r"(?:parameters?|params?|fields?|arguments?|options?|properties?|settings?|keys?|inputs?)"
)
_REJECTION_LIST_HEADER_RE = re.compile(
    r"(?<![A-Za-z0-9_])(?:"
    r"unsupported|invalid|unknown|unrecognized|unexpected|extra|forbidden|"
    r"disallowed|rejected|"
    r"not\s+(?:allowed|permitted|support(?:ed)?|accept(?:ed)?)|"
    r"does(?:n't|\s+not)\s+(?:support|accept|recognize|recognise|allow|permit)|"
    r"no\s+such|cannot\s+(?:use|accept|set|include|pass)|"
    r"can't\s+(?:use|accept|set|include|pass)|"
    r"unable\s+to\s+(?:use|accept|set|include|pass)"
    r")(?![A-Za-z0-9_])"
    rf"\s+(?:the\s+)?(?:request\s+)?{_REASONING_EFFORT_LIST_NOUN}\s*",
    re.IGNORECASE,
)
_FIELD_LIST_SPLIT_RE = re.compile(r"\s*(?:,|\band\b)\s*", re.IGNORECASE)
_FIELD_ITEM_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.\-/]*$")
_PLURAL_MARKER_RE = re.compile(
    r"\b(parameter|param|field|argument|option|property|setting|key|input)\(s\)",
    re.IGNORECASE,
)
_REASONING_EFFORT_QUOTED_TOKEN_RE = re.compile(
    r"""(?<![A-Za-z0-9_])(['"`])reasoning_effort\1(?![A-Za-z0-9_])""",
    re.IGNORECASE,
)
_EMBEDDED_OBJECT_RE = re.compile(r"\{[^{}]*\}")
_JSON_FIELD_ECHO_RE = re.compile(
    r'"[^"]*reasoning_effort[^"]*"\s*:\s*"(?:[^"\\]|\\.)*"', re.IGNORECASE
)
_REQUEST_ECHO_ASSIGNMENT_RE = re.compile(
    r"\b(?:request(?:\s+body)?|payload|body|input)\s*(?:[:=]|includ(?:es?|ed)|"
    r"contain(?:s|ed)?)\s*reasoning_effort\s*[:=]\s*[^\s,;)]+",
    re.IGNORECASE,
)
_REASONING_EFFORT_REJECTED_KEYS: set[tuple[str, str]] = set()
_REASONING_EFFORT_REJECTED_VALUE_KEYS: set[tuple[str, str, str]] = set()


def reset_reasoning_effort_rejections() -> None:
    _REASONING_EFFORT_REJECTED_KEYS.clear()
    _REASONING_EFFORT_REJECTED_VALUE_KEYS.clear()


def reasoning_effort_fallback_allowed(config: dict) -> bool:
    hostname = (urlsplit(str(config.get("url") or "")).hostname or "").lower()
    return hostname not in _REASONING_EFFORT_FALLBACK_EXCLUDED_HOSTS


def _normalized_reasoning_effort_url(raw_url: str) -> str:
    parts = urlsplit(raw_url)
    if not parts.scheme and not parts.netloc:
        return raw_url.rstrip("/")
    netloc = parts.netloc
    if "@" in netloc:
        userinfo, host_port = netloc.rsplit("@", 1)
        netloc_prefix = userinfo + "@"
    else:
        host_port = netloc
        netloc_prefix = ""
    if host_port.startswith("["):
        closing = host_port.find("]")
        if closing >= 0:
            host_port = host_port[:closing + 1].lower() + host_port[closing + 1:]
        else:
            host_port = host_port.lower()
    else:
        host, separator, port = host_port.partition(":")
        host_port = host.lower() + (separator + port if separator else "")
    return urlunsplit((
        parts.scheme.lower(),
        netloc_prefix + host_port,
        parts.path.rstrip("/"),
        parts.query,
        parts.fragment,
    ))


def reasoning_effort_state_key(config: dict) -> tuple[str, str]:
    return (_normalized_reasoning_effort_url(str(config.get("url") or "")),
            str(config.get("modelId") or ""))


def reasoning_effort_rejection_remembered(config: dict, value: str | None = None) -> bool:
    key = reasoning_effort_state_key(config)
    if key in _REASONING_EFFORT_REJECTED_KEYS:
        return True
    if value is None:
        return False
    return key + (str(value).strip().lower(),) in _REASONING_EFFORT_REJECTED_VALUE_KEYS


def remember_reasoning_effort_rejection_scope(config: dict, scope: str, value: str | None = None) -> None:
    key = reasoning_effort_state_key(config)
    if scope == "blanket":
        _REASONING_EFFORT_REJECTED_KEYS.add(key)
    elif value:
        _REASONING_EFFORT_REJECTED_VALUE_KEYS.add(key + (str(value).strip().lower(),))


def remember_reasoning_effort_rejection(config: dict, value: str | None = None) -> None:
    remember_reasoning_effort_rejection_scope(config, "blanket" if value is None else "value_specific", value)


def _strip_request_echoes(text: str) -> str:
    def drop_echo_object(match: re.Match) -> str:
        chunk = match.group(0)
        if re.search(r'["\']reasoning_effort["\']\s*:', chunk, re.IGNORECASE):
            return " "
        return chunk

    stripped = _EMBEDDED_OBJECT_RE.sub(drop_echo_object, text)
    stripped = _JSON_FIELD_ECHO_RE.sub(" ", stripped)
    return _REQUEST_ECHO_ASSIGNMENT_RE.sub(" ", stripped)


def _field_list_rejects_reasoning_effort(text: str) -> bool:
    for header in _REJECTION_LIST_HEADER_RE.finditer(text):
        rest = text[header.end():]
        has_separator = rest[:1] in {":", "="}
        if has_separator:
            rest = rest[1:].lstrip()
        content = None
        if rest[:1] in {"(", "["}:
            close = ")" if rest[0] == "(" else "]"
            end = rest.find(close)
            if end > 0:
                inner = rest[1:end]
                if not any(char in inner for char in "()[]"):
                    content = inner
        elif has_separator:
            content = re.split(r"[;.\n\r]", rest, maxsplit=1)[0]
        if content is None:
            continue
        items = [item.strip().strip("'\"`") for item in _FIELD_LIST_SPLIT_RE.split(content.strip())]
        if not items or any(not _FIELD_ITEM_RE.match(item) for item in items):
            continue
        if any(_REASONING_EFFORT_TOKEN_RE.fullmatch(item) for item in items):
            return True
    return False


def _clean_reasoning_effort_text(text: str) -> str:
    cleaned = _strip_request_echoes(text)
    cleaned = _REASONING_EFFORT_QUOTED_TOKEN_RE.sub("reasoning_effort", cleaned)
    cleaned = _LEADING_QUOTED_REASONING_EFFORT_VALUE_RE.sub(r" \1", cleaned)
    cleaned = _TRAILING_QUOTED_REASONING_EFFORT_VALUE_RE.sub(r"\1 ", cleaned)
    cleaned = _PLURAL_MARKER_RE.sub(r"\1s", cleaned)
    cleaned = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = _NEWLINE_CONTINUATION_RE.sub(r"\1 ", cleaned)
    return re.sub(r"[ \t]+", " ", cleaned)


def _clause_rejects_reasoning_effort(clause: str) -> bool:
    if not _REASONING_EFFORT_TOKEN_RE.search(clause):
        return False
    if _REASONING_EFFORT_REQUIRED_RE.search(clause):
        return False
    for match in _REASONING_EFFORT_TOKEN_RE.finditer(clause):
        before = clause[:match.start()]
        after = clause[match.end():]
        if _REASONING_EFFORT_PRE_WORD_RE.search(before):
            return True
        if _REASONING_EFFORT_PRE_PREDICATE_RE.search(before):
            return True
        if _REASONING_EFFORT_PRE_VALUE_RE.search(before):
            return True
        if _REASONING_EFFORT_POST_REJECTION_RE.match(after):
            return True
    return False


def _clause_rejected_value(clause: str) -> str | None:
    for pattern in (
        _REASONING_EFFORT_ASSIGNED_VALUE_RE,
        _REASONING_EFFORT_FIELD_VALUE_RE,
        _REASONING_EFFORT_VALUE_WORD_RE,
        _REASONING_EFFORT_VALUE_FOR_FIELD_RE,
    ):
        match = pattern.search(clause)
        if not match:
            continue
        value = (match.group(1) or match.group(2) or "").strip().lower()
        if value and value != "reasoning_effort":
            return value
    return None


def _text_rejected_reasoning_effort(text: str) -> tuple[bool, str | None]:
    if not isinstance(text, str) or not text:
        return False, None
    cleaned = _clean_reasoning_effort_text(text)
    if not cleaned.strip():
        return False, None
    if _field_list_rejects_reasoning_effort(cleaned):
        return True, None
    rejected = False
    value = None
    for clause in _TEXT_SUBCLAUSE_SPLIT_RE.split(cleaned):
        if not _clause_rejects_reasoning_effort(clause):
            continue
        rejected = True
        if value is None:
            value = _clause_rejected_value(clause)
        if value is not None:
            break
    return rejected, value


def _mentions_rejected_reasoning_effort(text: str) -> bool:
    return _text_rejected_reasoning_effort(text)[0]


def _flatten_error_strings(value) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        result: list[str] = []
        for child in value.values():
            result.extend(_flatten_error_strings(child))
        return result
    if isinstance(value, (list, tuple, set)):
        result = []
        for child in value:
            result.extend(_flatten_error_strings(child))
        return result
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return [str(value)]
    return []


def _error_item_rejects_reasoning_effort(item) -> bool:
    if isinstance(item, str):
        return _mentions_rejected_reasoning_effort(item)
    if isinstance(item, (list, tuple)):
        return any(_error_item_rejects_reasoning_effort(child) for child in item)
    if not isinstance(item, dict):
        return False
    field_parts: list[str] = []
    for key in ("param", "parameter", "field", "argument", "property", "loc", "path", "location"):
        if key in item:
            field_parts.extend(_flatten_error_strings(item[key]))
    field_text = " ".join(field_parts)
    message_parts: list[str] = []
    for key in ("message", "msg", "detail", "description", "reason", "type", "code"):
        if key in item:
            message_parts.extend(_flatten_error_strings(item[key]))
    if field_parts:
        if not _REASONING_EFFORT_TOKEN_RE.search(field_text):
            return False
        if any(_REASONING_EFFORT_REQUIRED_RE.search(part) for part in message_parts):
            return False
        return True
    if any(_mentions_rejected_reasoning_effort(part) for part in message_parts):
        return True
    for key in ("error", "errors", "detail", "details"):
        child = item.get(key)
        if isinstance(child, (dict, list)) and _error_item_rejects_reasoning_effort(child):
            return True
    return False


def _structured_rejection(value) -> bool:
    if isinstance(value, str):
        return _mentions_rejected_reasoning_effort(value)
    if isinstance(value, list):
        return any(_error_item_rejects_reasoning_effort(item) for item in value)
    if not isinstance(value, dict):
        return False
    for key in ("error", "errors", "detail", "details", "message", "msg"):
        if key not in value:
            continue
        child = value[key]
        if isinstance(child, str):
            if _mentions_rejected_reasoning_effort(child):
                return True
        elif isinstance(child, (dict, list)) and _error_item_rejects_reasoning_effort(child):
            return True
    if any(key in value for key in ("param", "parameter", "field", "argument", "property",
                                    "loc", "path", "location", "code", "type")):
        if _error_item_rejects_reasoning_effort(value):
            return True
    if any(key in value for key in ("error", "errors", "detail", "details", "message", "msg",
                                    "request", "payload", "body", "input")):
        return False
    return any(isinstance(child, str) and _mentions_rejected_reasoning_effort(child)
               for child in value.values())


def _structured_rejection_value(value, allow_fallback: bool = False) -> str | None:
    if isinstance(value, str):
        _, found = _text_rejected_reasoning_effort(value)
        if found:
            return found
        if allow_fallback:
            cleaned = _clean_reasoning_effort_text(value)
            for clause in _TEXT_SUBCLAUSE_SPLIT_RE.split(cleaned):
                found = _clause_rejected_value(clause)
                if found:
                    return found
        return None
    if isinstance(value, list):
        for item in value:
            found = _structured_rejection_value(item, allow_fallback)
            if found:
                return found
        return None
    if not isinstance(value, dict):
        return None
    field_present = any(key in value for key in (
        "param", "parameter", "field", "argument", "property", "loc", "path", "location",
    ))
    for key in ("message", "msg", "detail", "details", "description", "reason", "error", "errors"):
        if key not in value:
            continue
        found = _structured_rejection_value(value[key], allow_fallback or field_present)
        if found:
            return found
    for key in ("value", "rejected_value", "rejectedValue"):
        candidate = value.get(key)
        if isinstance(candidate, (str, int, float)) and not isinstance(candidate, bool):
            found = str(candidate).strip().lower()
            if found and found != "reasoning_effort":
                return found
    return None


def reasoning_effort_rejected(status_code: int, body: bytes) -> bool:
    if status_code != 400:
        return False
    try:
        value = json.loads(body)
    except (ValueError, UnicodeError):
        text = body.decode("utf-8", errors="replace")
        if text.lstrip().startswith(("{", "[")):
            return False
        return _mentions_rejected_reasoning_effort(text)
    return _structured_rejection(value)


def _text_rejection_scope(text: str) -> str:
    cleaned = _clean_reasoning_effort_text(text)
    if _REASONING_EFFORT_VALUE_SIGNAL_RE.search(cleaned):
        return "ambiguous"
    if _field_list_rejects_reasoning_effort(cleaned) or _REASONING_EFFORT_BLANKET_RE.search(cleaned):
        return "blanket"
    return "ambiguous"


def _structured_rejection_scope(value, allow_fallback: bool = False) -> str | None:
    if isinstance(value, str):
        if not (allow_fallback or _mentions_rejected_reasoning_effort(value)):
            return None
        return _text_rejection_scope(value)
    if isinstance(value, (list, tuple)):
        scopes = []
        for item in value:
            scope = _structured_rejection_scope(item, allow_fallback)
            if scope is not None:
                scopes.append(scope)
        if "ambiguous" in scopes:
            return "ambiguous"
        if "blanket" in scopes:
            return "blanket"
        return None
    if not isinstance(value, dict):
        return None
    field_parts: list[str] = []
    for key in ("param", "parameter", "field", "argument", "property", "loc", "path", "location"):
        if key in value:
            field_parts.extend(_flatten_error_strings(value[key]))
    field_reasoning = bool(_REASONING_EFFORT_TOKEN_RE.search(" ".join(field_parts)))
    scopes = []
    for key in ("message", "msg", "detail", "details", "description", "reason", "error", "errors"):
        if key not in value:
            continue
        child = value[key]
        if isinstance(child, str):
            if not (field_reasoning or _mentions_rejected_reasoning_effort(child)):
                continue
            scopes.append(_text_rejection_scope(child))
        elif isinstance(child, (dict, list, tuple)):
            scope = _structured_rejection_scope(child, allow_fallback or field_reasoning)
            if scope is not None:
                scopes.append(scope)
    if "ambiguous" in scopes:
        return "ambiguous"
    if "blanket" in scopes:
        return "blanket"
    return None


def classify_reasoning_effort_rejection(status_code: int, body: bytes) -> tuple[bool, str | None]:
    if not reasoning_effort_rejected(status_code, body):
        return False, None
    try:
        value = json.loads(body)
    except (ValueError, UnicodeError):
        text = body.decode("utf-8", errors="replace")
        return _text_rejected_reasoning_effort(text)
    return True, _structured_rejection_value(value)


def classify_reasoning_effort_rejection_scope(
    status_code: int, body: bytes
) -> tuple[bool, str | None, str | None]:
    rejected, rejected_value = classify_reasoning_effort_rejection(status_code, body)
    if not rejected:
        return False, None, None
    if rejected_value is not None:
        return True, rejected_value, "value_specific"
    try:
        value = json.loads(body)
    except (ValueError, UnicodeError):
        text = body.decode("utf-8", errors="replace")
        return True, None, _text_rejection_scope(text)
    return True, None, _structured_rejection_scope(value) or "ambiguous"


async def read_bounded_error_body(response) -> bytes:
    body = bytearray()
    async for chunk in response.aiter_bytes():
        body.extend(chunk[:max(0, ERROR_BODY_LIMIT - len(body))])
        if len(body) >= ERROR_BODY_LIMIT:
            break
    return bytes(body)


def _error_value(body: bytes):
    try:
        return json.loads(body)
    except (ValueError, UnicodeError):
        return None


def model_studio(config: dict) -> bool:
    host = urlsplit(config["url"]).hostname or ""
    return host.endswith((".aliyuncs.com", ".alibabacloud.com")) and (
        host.startswith("dashscope") or ".maas." in host
    )


def chat_audio_input(config: dict, data: bytes, audio_format: str) -> dict:
    encoded = b64encode(data).decode("ascii")
    if model_studio(config):
        mime = "audio/mpeg" if audio_format == "mp3" else "audio/wav"
        encoded = f"data:{mime};base64,{encoded}"
    return {"type": "input_audio", "input_audio": {"data": encoded, "format": audio_format}}


_OPENAI_HIGH_CAP_PREFIXES = ("gpt-5", "gpt-6", "o1", "o3", "o4")
_DEEPSEEK_HIGH_CAP_TAGS = ("flash", "reasoner", "v4")


def _is_openai_high_cap_model(model_id: str) -> bool:
    return model_id.rsplit("/", 1)[-1].lower().startswith(_OPENAI_HIGH_CAP_PREFIXES)


def _is_deepseek_high_cap_model(model_id: str) -> bool:
    low = model_id.lower()
    return any(tag in low for tag in _DEEPSEEK_HIGH_CAP_TAGS)


def _uses_max_completion_tokens(hostname: str | None, model_id: str) -> bool:
    if hostname == "api.openai.com":
        return True
    return _is_openai_high_cap_model(model_id)


def _uses_openai_responses_for_tools(config: dict) -> bool:
    hostname = (urlsplit(str(config.get("url") or "")).hostname or "").lower()
    name = str(config.get("modelId") or "").rsplit("/", 1)[-1].lower()
    return hostname == "api.openai.com" and name.startswith(("gpt-5", "gpt-6", "o1", "o3", "o4"))


def _build_responses_payload(config: dict, payload: dict) -> dict:
    instructions_parts: list[str] = []
    input_items: list[dict] = []

    for msg in payload.get("messages") or []:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "")
        content = msg.get("content")
        if role in {"system", "developer"}:
            if isinstance(content, str) and content.strip():
                instructions_parts.append(content.strip())
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") in {"text", "input_text"} and part.get("text"):
                        instructions_parts.append(str(part["text"]))
            continue

        if role == "user":
            if isinstance(content, str):
                input_items.append({"role": "user", "content": content})
            elif isinstance(content, list):
                converted: list[dict] = []
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    if ptype in {"text", "input_text"} and isinstance(part.get("text"), str):
                        converted.append({"type": "input_text", "text": part["text"]})
                    elif ptype == "image_url":
                        img = part.get("image_url")
                        img_url = img.get("url") if isinstance(img, dict) else (img if isinstance(img, str) else None)
                        if isinstance(img_url, str) and img_url:
                            converted.append({"type": "input_image", "image_url": img_url})
                    elif ptype == "input_image" and isinstance(part.get("image_url"), str):
                        converted.append({"type": "input_image", "image_url": part["image_url"]})
                if converted:
                    input_items.append({"role": "user", "content": converted})
            continue

        if role == "assistant":
            if isinstance(content, str) and content:
                input_items.append({"role": "assistant", "content": content})
            for tc in msg.get("tool_calls") or []:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                call_id = str(tc.get("id") or "")
                fn_name = str(fn.get("name") or "")
                raw_args = fn.get("arguments")
                args_str = raw_args if isinstance(raw_args, str) else json.dumps(raw_args or {}, ensure_ascii=False)
                if call_id and fn_name:
                    input_items.append({
                        "type": "function_call",
                        "call_id": call_id,
                        "name": fn_name,
                        "arguments": args_str,
                    })
            continue

        if role == "tool":
            call_id = str(msg.get("tool_call_id") or "")
            if call_id:
                output_str = content if isinstance(content, str) else json.dumps(content or "", ensure_ascii=False)
                input_items.append({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": output_str,
                })

    responses_tools: list[dict] = []
    for tool in payload.get("tools") or []:
        if not isinstance(tool, dict):
            continue
        if tool.get("type") == "function" and isinstance(tool.get("function"), dict):
            fn = tool["function"]
            responses_tools.append({
                "type": "function",
                "name": str(fn.get("name") or ""),
                "description": str(fn.get("description") or ""),
                "parameters": fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {"type": "object", "properties": {}},
            })
        elif tool.get("type") == "function" and tool.get("name"):
            responses_tools.append(tool)

    max_out = payload.get("max_completion_tokens") or payload.get("max_tokens") or CHAT_MAX_TOKENS
    req: dict = {
        "model": payload.get("model") or config["modelId"],
        "input": input_items,
        "stream": True,
        "store": False,
        "max_output_tokens": max_out,
    }
    if instructions_parts:
        req["instructions"] = "\n\n".join(instructions_parts)
    if responses_tools:
        req["tools"] = responses_tools
        if payload.get("tool_choice") is not None:
            req["tool_choice"] = payload["tool_choice"]

    effort = payload.get("reasoning_effort")
    if isinstance(effort, str) and effort in {"low", "medium", "high"}:
        req["reasoning"] = {"effort": effort}
    return req


def token_limit_field(config: dict) -> str:
    return "max_completion_tokens" if _uses_max_completion_tokens(urlsplit(config["url"]).hostname, str(config["modelId"])) else "max_tokens"


STRUCTURED_OUTPUT_HOSTS = frozenset({
    "api.deepseek.com",
    "api.openai.com",
    "api.anthropic.com",
    "open.bigmodel.cn",
    "dashscope.aliyuncs.com",
    "api.moonshot.cn",
    "api.kimi.com",
    "ark.cn-beijing.volces.com",
    "api.atlascloud.ai",
})

def structured_output_max_tokens(config: dict, thinking: str | None = None) -> int:
    hostname = (urlsplit(str(config.get("url") or "")).hostname or "").lower()
    model_id = str(config.get("modelId") or "").lower()
    thinking_level = (thinking or "auto").strip().lower()
    thinking_off = thinking_level in {"off", "none", "disabled"}
    if token_limit_field(config) == "max_completion_tokens":
        return 65536 if thinking_level == "high" else 32768
    if hostname == "api.deepseek.com" or "deepseek" in model_id:
        high_cap_model = _is_deepseek_high_cap_model(model_id)
        if thinking_off:
            return 32768 if high_cap_model else 16384
        if high_cap_model and thinking_level == "high":
            return 131072
        return 65536 if high_cap_model else 32768
    if hostname in STRUCTURED_OUTPUT_HOSTS:
        return 16384
    return CHAT_MAX_TOKENS


def gateway_max_tokens(config: dict, thinking: str | None = None) -> int:
    hostname = (urlsplit(str(config.get("url") or "")).hostname or "").lower()
    model_id = str(config.get("modelId") or "").lower()
    thinking_level = (thinking or "auto").strip().lower()
    if hostname == "api.openai.com" and _is_openai_high_cap_model(model_id):
        return 65536 if thinking_level == "high" else 32768
    if hostname == "api.deepseek.com":
        return structured_output_max_tokens(config, thinking_level)
    return CHAT_MAX_TOKENS


def gateway_chat_payload(config: dict, messages: list[dict], thinking: str = "auto") -> dict:
    return chat_payload(
        config,
        messages,
        thinking,
        max_tokens=gateway_max_tokens(config, thinking),
        reserve_reasoning=True,
    )


def gateway_output_limit(config: dict, thinking: str = "auto") -> tuple[str, int]:
    field = token_limit_field(config)
    payload = gateway_chat_payload(config, [], thinking)
    return field, int(payload[field])


def chat_payload(
    config: dict,
    messages: list[dict],
    thinking: str,
    *,
    max_tokens: int | None = None,
    reserve_reasoning: bool | None = None,
) -> dict:
    hostname = urlsplit(config["url"]).hostname
    model_id_lower = str(config.get("modelId") or "").lower()
    token_field = token_limit_field(config)
    requested_tokens = CHAT_MAX_TOKENS if max_tokens is None else max_tokens
    value = {"model": config["modelId"], "messages": messages, "stream": True, token_field: requested_tokens}
    thinking_map = {"auto": "high", "low": "low", "medium": "high", "high": "max"}
    thinking_disabled = thinking in {"off", "none", "disabled"}
    if model_studio(config) and "omni" in config["modelId"].casefold():
        value["modalities"] = ["text"]
    if hostname == "api.deepseek.com":
        if thinking_disabled:
            value["thinking"] = {"type": "disabled"}
        else:
            effort = thinking_map.get(thinking, thinking_map["auto"])
            value.update(thinking={"type": "enabled"}, reasoning_effort=effort)
            if reserve_reasoning:
                headroom = DEEPSEEK_THINKING_HEADROOM.get(effort, 24576)
                cap = (
                    DEEPSEEK_THINKING_MAX_EFFORT_CAP
                    if effort == "max" and _is_deepseek_high_cap_model(model_id_lower)
                    else DEEPSEEK_THINKING_MAX_TOKENS_CAP
                )
                value[token_field] = min(
                    cap,
                    max(requested_tokens, requested_tokens + headroom),
                )
    elif hostname == "open.bigmodel.cn":
        # GLM reasoning_effort accepts only low, high and max. Omit the parameter for
        # auto so the provider default applies, and fall back to high for unknown levels.
        if not thinking_disabled and thinking != "auto":
            value["reasoning_effort"] = thinking_map.get(thinking, thinking_map["auto"])
    elif hostname == "api.atlascloud.ai":
        # The gateway fronts many model families and some (Qwen) reject low and medium
        # with a 400. Only high is accepted everywhere, so other levels use the model default.
        if thinking == "high":
            value["reasoning_effort"] = "high"
    else:
        if thinking_disabled and "deepseek" in model_id_lower:
            value["thinking"] = {"type": "disabled"}
        elif not thinking_disabled and thinking != "auto":
            value["reasoning_effort"] = thinking
    if len(json.dumps(value, ensure_ascii=False).encode()) > 48 * 1024 * 1024:
        raise ProjectError("对话及参考图片过大，请在新项目中继续或减少参考图片。", 413)
    return value


class ChatCompletions:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None):
        self.transport = transport

    async def _stream_responses(self, config: dict, payload: dict):
        url = bailian.compatible_api_base(config["url"]).rstrip("/") + "/responses"
        req_payload = _build_responses_payload(config, payload)
        tool_mode = bool(req_payload.get("tools"))
        try:
            async with httpx.AsyncClient(
                event_hooks=MODEL_HTTP_HOOKS,
                transport=self.transport,
                trust_env=trust_environment(config["url"], config=config),
                timeout=httpx.Timeout(120, connect=15),
                follow_redirects=False,
            ) as client:
                async with client.stream(
                    "POST",
                    url,
                    headers=({"Authorization": f"Bearer {config['apiKey']}"} if config.get("apiKey") and config.get("authMode") != "none" else {}),
                    json=req_payload,
                ) as response:
                    if response.status_code != 200:
                        await checked(response, stage="submit", secrets=(config.get("apiKey", ""),))
                    finished = False
                    thinking_sent = False
                    answer = ""
                    content_chars = 0
                    call_order: list[str] = []
                    calls_by_item: dict[str, dict] = {}
                    reported_chars: dict[str, int] = {}

                    async for line in response.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if not data or data == "[DONE]" or not data.startswith("{"):
                            continue
                        value = json.loads(data)
                        if not isinstance(value, dict):
                            continue
                        etype = value.get("type")

                        if etype in {"error", "response.failed"}:
                            err_obj = value.get("error") or (value.get("response") or {}).get("error") or value
                            raise provider_failure(
                                {"error": err_obj} if isinstance(err_obj, dict) else value,
                                stage="submit",
                                headers=response.headers,
                                http_status=response.status_code,
                                secrets=(config.get("apiKey", ""),),
                            )

                        if etype in {"response.reasoning_summary_text.delta", "response.reasoning_text.delta"}:
                            if not thinking_sent:
                                thinking_sent = True
                                yield {"type": "thinking"}
                            continue

                        if etype == "response.output_item.added":
                            item = value.get("item") if isinstance(value.get("item"), dict) else {}
                            itype = item.get("type")
                            if itype == "reasoning":
                                if not thinking_sent:
                                    thinking_sent = True
                                    yield {"type": "thinking"}
                            elif itype == "function_call" and tool_mode:
                                item_id = str(item.get("id") or item.get("call_id") or f"fc-{len(call_order)}")
                                call_id = str(item.get("call_id") or item_id)
                                fn_name = str(item.get("name") or "")
                                init_args = str(item.get("arguments") or "")
                                if len(call_id) > 200 or len(fn_name) > 100 or len(init_args) > 1024 * 1024:
                                    raise ProjectError("工具调用参数超过上限。", 502)
                                if item_id not in calls_by_item:
                                    if len(call_order) >= MAX_TOOL_CALLS_PER_STEP:
                                        raise ProjectError("模型返回的工具调用无效或过多。", 502)
                                    call_order.append(item_id)
                                    calls_by_item[item_id] = {
                                        "id": call_id,
                                        "type": "function",
                                        "function": {"name": fn_name, "arguments": init_args},
                                    }
                                    reported_chars[item_id] = len(init_args)
                                if fn_name:
                                    yield {
                                        "type": "tool_call_delta",
                                        "id": call_id,
                                        "name": fn_name,
                                        "chars": len(init_args),
                                    }
                            continue

                        if etype == "response.function_call_arguments.delta" and tool_mode:
                            item_id = str(value.get("item_id") or (call_order[-1] if call_order else ""))
                            delta_str = value.get("delta")
                            if item_id in calls_by_item and isinstance(delta_str, str) and delta_str:
                                call = calls_by_item[item_id]
                                call["function"]["arguments"] += delta_str
                                cur_len = len(call["function"]["arguments"])
                                if cur_len > 1024 * 1024:
                                    raise ProjectError("工具调用参数超过上限。", 502)
                                if cur_len - reported_chars.get(item_id, 0) >= 800:
                                    reported_chars[item_id] = cur_len
                                    yield {
                                        "type": "tool_call_delta",
                                        "id": call["id"],
                                        "name": call["function"]["name"],
                                        "chars": cur_len,
                                    }
                            continue

                        if etype == "response.function_call_arguments.done" and tool_mode:
                            item_id = str(value.get("item_id") or (call_order[-1] if call_order else ""))
                            done_args = value.get("arguments")
                            if item_id in calls_by_item and isinstance(done_args, str):
                                if len(done_args) > 1024 * 1024:
                                    raise ProjectError("工具调用参数超过上限。", 502)
                                calls_by_item[item_id]["function"]["arguments"] = done_args
                            continue

                        if etype == "response.output_item.done" and tool_mode:
                            item = value.get("item") if isinstance(value.get("item"), dict) else {}
                            if item.get("type") == "function_call":
                                item_id = str(item.get("id") or item.get("call_id") or "")
                                call_id = str(item.get("call_id") or item_id)
                                fn_name = str(item.get("name") or "")
                                fn_args = str(item.get("arguments") or "")
                                if len(call_id) > 200 or len(fn_name) > 100 or len(fn_args) > 1024 * 1024:
                                    raise ProjectError("工具调用参数超过上限。", 502)
                                if item_id not in calls_by_item:
                                    if len(call_order) >= MAX_TOOL_CALLS_PER_STEP:
                                        raise ProjectError("模型返回的工具调用无效或过多。", 502)
                                    call_order.append(item_id)
                                    calls_by_item[item_id] = {
                                        "id": call_id,
                                        "type": "function",
                                        "function": {"name": fn_name, "arguments": fn_args},
                                    }
                                else:
                                    if call_id:
                                        calls_by_item[item_id]["id"] = call_id
                                    if fn_name:
                                        calls_by_item[item_id]["function"]["name"] = fn_name
                                    if fn_args:
                                        calls_by_item[item_id]["function"]["arguments"] = fn_args
                            continue

                        if etype == "response.output_text.delta":
                            text = value.get("delta")
                            if isinstance(text, str) and text:
                                content_chars += len(text)
                                if tool_mode:
                                    answer += text
                                yield {"type": "delta", "text": text}
                            continue

                        if etype in {"response.completed", "response.incomplete"}:
                            resp_obj = value.get("response") if isinstance(value.get("response"), dict) else {}
                            status = resp_obj.get("status")
                            if etype == "response.incomplete" or status == "incomplete":
                                inc = resp_obj.get("incomplete_details") if isinstance(resp_obj.get("incomplete_details"), dict) else {}
                                reason = inc.get("reason")
                                if reason == "content_filter":
                                    raise ProjectError(
                                        "模型回复被内容安全规则拦截，请调整描述后重试。",
                                        502,
                                        code="chat_content_filtered",
                                    )
                                if thinking_sent and content_chars == 0 and not call_order:
                                    raise ProjectError(
                                        "模型思考内容达到最大输出长度上限，未能输出正文，请增大最大输出长度或调低思考强度后重试。",
                                        502,
                                        code="chat_thinking_length_limit",
                                    )
                                raise ProjectError(
                                    "模型回复达到最大输出长度限制而提前截断，已生成内容已保留，请增大最大输出长度后重试。",
                                    502,
                                    code="chat_output_length_limit",
                                )
                            if tool_mode and not call_order:
                                for item in resp_obj.get("output") or []:
                                    if isinstance(item, dict) and item.get("type") == "function_call":
                                        if len(call_order) >= MAX_TOOL_CALLS_PER_STEP:
                                            raise ProjectError("模型返回的工具调用无效或过多。", 502)
                                        item_id = str(item.get("id") or item.get("call_id") or f"fc-{len(call_order)}")
                                        call_id = str(item.get("call_id") or item_id)
                                        call_name = str(item.get("name") or "")
                                        call_args = str(item.get("arguments") or "{}")
                                        if len(call_id) > 200 or len(call_name) > 100 or len(call_args) > 1024 * 1024:
                                            raise ProjectError("工具调用参数超过上限。", 502)
                                        call_order.append(item_id)
                                        calls_by_item[item_id] = {
                                            "id": call_id,
                                            "type": "function",
                                            "function": {
                                                "name": call_name,
                                                "arguments": call_args,
                                            },
                                        }
                            finished = True
                            break

                    if not finished:
                        raise ProjectError("模型连接意外结束，已生成内容已保留。", 502)
                    if tool_mode:
                        message: dict = {"role": "assistant", "content": answer or None}
                        if call_order:
                            message["tool_calls"] = [calls_by_item[item_id] for item_id in call_order]
                            if any(not call["id"] or not call["function"]["name"] for call in message["tool_calls"]):
                                raise ProjectError("模型工具调用不完整，未执行。", 502)
                        yield {"type": "assistant_message", "message": message}
        except httpx.TimeoutException:
            raise transport_failure("submit", timeout=True) from None
        except httpx.HTTPError:
            raise transport_failure("submit", status=502) from None
        except (ValueError, TypeError, KeyError, AttributeError):
            raise ProjectError("模型返回了无法识别的流式数据，请检查 Responses API 兼容性。", 502) from None

    async def _chat_events(self, config: dict, payload: dict, response, hostname: str):
        finished = False
        thinking_sent = False
        tool_mode = bool(payload.get("tools"))
        answer, reasoning, calls = "", "", {}
        announced_calls: set[int] = set()
        reported_call_chars: dict[int, int] = {}
        reasoning_chars = 0
        content_chars = 0
        async for line in response.aiter_lines():
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                if not finished:
                    raise ProjectError("模型流在完成标记前结束，请重试。", 502)
                break
            if not data or not data.startswith("{"):
                continue
            value = json.loads(data)
            if value.get("error"):
                raise provider_failure(value, stage='submit', headers=response.headers,
                    http_status=response.status_code, secrets=(config.get('apiKey', ''),))
            choices = value.get("choices", [])
            if not choices:
                continue
            choice = choices[0]
            delta = choice.get("delta", {})
            reasoning_piece = delta.get("reasoning_content")
            if isinstance(reasoning_piece, str) and reasoning_piece:
                reasoning_chars += len(reasoning_piece)
                if not thinking_sent:
                    thinking_sent = True
                    yield {"type": "thinking"}
                if tool_mode:
                    reasoning += reasoning_piece
                    if len(reasoning) > 1_000_000:
                        raise ProjectError("模型思考内容超过本次执行上限。", 502)
            for part in delta.get("tool_calls") or []:
                index = part["index"]
                if not tool_mode or not isinstance(index, int) or not 0 <= index < MAX_TOOL_CALLS_PER_STEP:
                    raise ProjectError("模型返回的工具调用无效或过多。", 502)
                call = calls.setdefault(index, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
                call["id"] += part.get("id") or ""
                function = part.get("function") or {}
                call["function"]["name"] += function.get("name") or ""
                call["function"]["arguments"] += function.get("arguments") or ""
                arg_len = len(call["function"]["arguments"])
                if len(call["id"]) > 200 or len(call["function"]["name"]) > 100 or arg_len > 1024 * 1024:
                    raise ProjectError("工具调用参数超过上限。", 502)
                if call["id"] and call["function"]["name"]:
                    if index not in announced_calls:
                        announced_calls.add(index)
                        reported_call_chars[index] = arg_len
                        yield {
                            "type": "tool_call_delta",
                            "id": call["id"],
                            "name": call["function"]["name"],
                            "chars": arg_len,
                        }
                    elif arg_len - reported_call_chars.get(index, 0) >= 800:
                        reported_call_chars[index] = arg_len
                        yield {
                            "type": "tool_call_delta",
                            "id": call["id"],
                            "name": call["function"]["name"],
                            "chars": arg_len,
                        }
            text = delta.get("content")
            if isinstance(text, str) and text:
                content_chars += len(text)
                if tool_mode:
                    answer += text
                yield {"type": "delta", "text": text}
            reason = choice.get("finish_reason")
            if reason:
                if reason != "stop" and not (tool_mode and reason == "tool_calls" and calls):
                    logger.warning(
                        "chat_completions.incomplete model=%s finish_reason=%r max_tokens=%s thinking_sent=%s reasoning_chars=%d content_chars=%d",
                        payload.get("model"),
                        reason,
                        payload.get("max_tokens") or payload.get("max_completion_tokens"),
                        thinking_sent,
                        reasoning_chars,
                        content_chars,
                    )
                    if reason == "length":
                        if thinking_sent and content_chars == 0 and not calls:
                            raise ProjectError(
                                "模型思考内容达到最大输出长度上限，未能输出正文，请增大最大输出长度或调低思考强度后重试。",
                                502,
                                code="chat_thinking_length_limit",
                            )
                        raise ProjectError(
                            "模型回复达到最大输出长度限制而提前截断，已生成内容已保留，请增大最大输出长度后重试。",
                            502,
                            code="chat_output_length_limit",
                        )
                    if reason == "content_filter":
                        raise ProjectError(
                            "模型回复被内容安全规则拦截，请调整描述后重试。",
                            502,
                            code="chat_content_filtered",
                        )
                    raise ProjectError(
                        "模型回复未正常完成（可能达到长度限制或被内容规则拦截），已生成内容已保留。",
                        502,
                        code="chat_incomplete_response",
                    )
                finished = True
        if not finished:
            raise ProjectError("模型连接意外结束，已生成内容已保留。", 502)
        if tool_mode:
            message: dict = {"role": "assistant", "content": answer or None}
            if reasoning or hostname == "api.deepseek.com":
                message["reasoning_content"] = reasoning
            if calls:
                message["tool_calls"] = [calls[index] for index in sorted(calls)]
                if any(not call["id"] or not call["function"]["name"] for call in message["tool_calls"]):
                    raise ProjectError("模型工具调用不完整，未执行。", 502)
            yield {"type": "assistant_message", "message": message}

    async def stream(self, config: dict, payload: dict):
        if payload.get("tools") and _uses_openai_responses_for_tools(config):
            async for event in self._stream_responses(config, payload):
                yield event
            return

        url = bailian.compatible_api_base(config["url"]).rstrip("/") + "/chat/completions"
        hostname = (urlsplit(str(config.get("url") or "")).hostname or "").lower()
        fallback_allowed = reasoning_effort_fallback_allowed(config)
        send_payload = dict(payload)
        if reasoning_effort_rejection_remembered(config, send_payload.get("reasoning_effort")):
            send_payload.pop("reasoning_effort", None)
        headers = ({"Authorization": f"Bearer {config['apiKey']}"} if config.get("apiKey") and config.get("authMode") != "none" else {})
        # No automatic retry: retrying a paid request after a timeout can duplicate it.
        try:
            async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=self.transport, trust_env=trust_environment(config['url'], config=config), timeout=httpx.Timeout(120, connect=15), follow_redirects=False) as client:
                for attempt in range(2):
                    sent_effort = send_payload.get("reasoning_effort")
                    async with client.stream("POST", url, headers=headers, json=send_payload) as response:
                        if response.status_code != 200:
                            if (response.status_code == 400 and fallback_allowed
                                    and ("reasoning_effort" in send_payload or attempt == 1)):
                                body = await read_bounded_error_body(response)
                                value = _error_value(body)
                                secrets = (config.get('apiKey', ''),)
                                rejected, rejected_value, scope = classify_reasoning_effort_rejection_scope(
                                    response.status_code, body)
                                if rejected:
                                    remember_value = rejected_value
                                    if remember_value is None and scope != "blanket":
                                        remember_value = sent_effort
                                    remember_reasoning_effort_rejection_scope(config, scope, remember_value)
                                    if attempt == 0:
                                        send_payload = {
                                            key: item for key, item in send_payload.items()
                                            if key != "reasoning_effort"
                                        }
                                        continue
                                    raise reasoning_effort_failure(
                                        value, headers=response.headers,
                                        http_status=response.status_code, secrets=secrets)
                                raise provider_failure(
                                    value, stage='submit', headers=response.headers,
                                    http_status=response.status_code, secrets=secrets)
                            await checked(response, stage='submit', secrets=(config.get('apiKey', ''),))
                        async for event in self._chat_events(config, send_payload, response, hostname):
                            yield event
                        break
        except httpx.TimeoutException:
            raise transport_failure('submit', timeout=True) from None
        except httpx.HTTPError:
            raise transport_failure('submit', status=502) from None
        except (ValueError, TypeError, KeyError, AttributeError):
            raise ProjectError("模型返回了无法识别的流式数据，请检查 Chat Completions 兼容性。", 502) from None
