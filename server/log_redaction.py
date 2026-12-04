"""Redaction at the persistence boundary for human-readable application logs."""
from functools import lru_cache
import os
import re
from urllib.parse import unquote, urlsplit


MASK = "[REDACTED]"
SECRET_NAME = re.compile(r"(?:api[_-]?key|token|secret|password|passwd|database[_-]url|authorization|cookie)$", re.I)
DOTENV = re.compile(
    r'''^\s*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\r\n#]*))''', re.M)
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
URL = re.compile(r"\b([a-z][a-z0-9+.-]{0,31}://)([^\s'\"<>]+)", re.I)
PATH_QUERY = re.compile(r"(?<![^\s'\"(=])(/[^\s?'\"<>#]*)\?[^\s'\"<>#]*")
HEADERS = re.compile(r'''(\b(?:authorization|proxy-authorization|cookie|set-cookie)["']?\s*:\s*)[^\r\n]+''', re.I)
ASSIGNMENT = re.compile(
    r'''((?:api[_-]?key|token|secret|password|passwd|authorization|cookie|database[_-]url)["']?\s*[:=]\s*)'''
    r'''(?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|[^\s,;&}\]]+)''', re.I)
BEARER = re.compile(r"(\b(?:Bearer|Basic)\s+)[\w=+./~-]+", re.I)
KEY = re.compile(r"\b(?:sk-|tsr_|gh[pousr]_)[a-zA-Z0-9_-]{8,}")
MAX_INPUT = 256 * 1024  # Omit oversized inputs entirely, so no partial secret crosses the cut.


def _credentials(name, value):
    if not value or not SECRET_NAME.search(name):
        return ()
    if name.upper().endswith("DATABASE_URL"):
        try:
            password = urlsplit(value).password
        except ValueError:
            password = None
        if password:
            return value, password, unquote(password)
    return (value,)


@lru_cache(maxsize=8)
def _file_credentials(path, mtime_ns, size):
    # Metadata keys refresh the cache when Bun reads a changed .env for its next task.
    content = path.read_text(encoding="utf-8-sig")
    if path.name == "database-url":
        return _credentials("DATABASE_URL", content.strip())
    secrets = []
    for name, double, single, unquoted in DOTENV.findall(content):
        secrets.extend(_credentials(name, double or single or unquoted.strip()))
    return tuple(secrets)


def configured_secrets(repository):
    values = {value for key, data in os.environ.items() for value in _credentials(key, data)}
    for path in (repository / ".env", repository / ".research" / "database-url"):
        try:
            stat = path.stat()
            values.update(_file_credentials(path, stat.st_mtime_ns, stat.st_size))
        except (FileNotFoundError, PermissionError):
            # This process can only use secrets from accessible configuration and its environment.
            continue
    return sorted(values, key=len, reverse=True)


def _safe_url(match):
    address = match[2].split("?", 1)[0].split("#", 1)[0]
    authority, slash, path = address.partition("/")
    if "@" in authority:
        authority = MASK + "@" + authority.rsplit("@", 1)[1]
    suffix = "?" + MASK if address != match[2] else ""
    return match[1] + authority + slash + path + suffix


def redact(text, secrets, limit):
    if len(text) > MAX_INPUT:
        return "[日志内容过长，已省略]"
    text = CONTROL.sub("", ANSI.sub("", text.replace("\r\n", "\n").replace("\r", "\n")))
    for secret in secrets:
        text = text.replace(secret, MASK)
    lower = text.lower()
    if "authorization" in lower or "cookie" in lower:
        text = HEADERS.sub(lambda match: match[1] + MASK, text)
    if "://" in text:
        text = URL.sub(_safe_url, text)
    if "?" in text and "/" in text:
        text = PATH_QUERY.sub(lambda match: match[1] + "?" + MASK, text)
    if (":" in text or "=" in text) and any(word in lower for word in
            ("key", "token", "secret", "passw", "authorization", "cookie", "database")):
        text = ASSIGNMENT.sub(lambda match: match[1] + MASK, text)
    if "bearer" in lower or "basic" in lower:
        text = BEARER.sub(lambda match: match[1] + MASK, text)
    if "sk-" in text or "tsr_" in text or "gh" in text:
        text = KEY.sub(MASK, text)
    return text[:limit].encode("utf-8", "replace").decode("utf-8")
