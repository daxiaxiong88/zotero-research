"""Zotero Local API adapter.

This module deliberately has no SQLite fallback. If Zotero's official Local API is
unavailable, callers receive an explicit failure instead of bypassing Zotero.
"""

from __future__ import annotations

import os
import re
import stat
import sys
from collections.abc import Mapping
from contextvars import ContextVar
from pathlib import Path
from threading import Lock
from typing import Any
from urllib.parse import unquote, urlparse

import httpx

from . import __version__
from .models import (
    ITEM_KEY_FULLMATCH,
    AttachmentSummary,
    ItemContext,
    ItemSummary,
    NoteSummary,
    RequestValidationError,
    SearchResults,
    ZoteroStatus,
)
from .net import is_loopback_hostname

DEFAULT_LOCAL_API_URL = "http://127.0.0.1:23119/api/"
_INSTANCE_ERROR = "Zotero instance mismatch or missing server ID; reconnect to the correct library"
_VERSION_ERROR = "Only Zotero Local API v3 is supported."


class ZoteroInstanceMismatch(ValueError):
    """The response came from a different or unidentified Zotero instance."""


class AttachmentLocationError(ValueError):
    """The attachment location cannot be used for local PDF processing."""


class ZoteroLocalClient:
    """Small, typed client for supported Zotero Local API operations."""

    def __init__(
        self,
        base_url: str = DEFAULT_LOCAL_API_URL,
        *,
        transport: httpx.BaseTransport | None = None,
        timeout: float = 5.0,
    ) -> None:
        normalized_url = f"{base_url.rstrip('/')}/"
        _validate_local_api_base_url(normalized_url)
        self._client = httpx.Client(
            base_url=normalized_url,
            headers={
                "Zotero-API-Version": "3",
                "User-Agent": f"zotero-research-mcp/{__version__}",
            },
            timeout=timeout,
            transport=transport,
            trust_env=False,
        )
        # MCP tool calls can run in different contexts. Share the first verified
        # binding for this client, keeping explicit caller pins context-local.
        self._binding: ZoteroStatus | None = None
        self._binding_lock = Lock()
        self._explicit_instance: ContextVar[ZoteroStatus | None] = ContextVar(
            "zotero_research_instance", default=None
        )

    def close(self) -> None:
        self._client.close()

    def pin_instance(self, expected_server_id: str) -> None:
        """Verify an explicit pin for callers managing independent contexts."""
        with self._binding_lock:
            status = self._probe(self._binding)
        if (
            not status.read_supported
            or not status.server_id
            or status.server_id != expected_server_id
        ):
            raise ZoteroInstanceMismatch(_INSTANCE_ERROR)
        self._explicit_instance.set(status)

    def health(self) -> ZoteroStatus:
        try:
            return self._instance(refresh=True).model_copy()
        except httpx.HTTPError as exc:
            return ZoteroStatus(reachable=False, detail=str(exc))
        except ZoteroInstanceMismatch:
            return ZoteroStatus(reachable=True, detail=_INSTANCE_ERROR)

    def _probe(self, expected: ZoteroStatus | None = None) -> ZoteroStatus:
        response = self._client.get("")
        if response.status_code == 412:
            raise ZoteroInstanceMismatch(_INSTANCE_ERROR)
        response.raise_for_status()
        version = response.headers.get("X-Zotero-Version")
        api_version = _parse_int_header(response.headers, "Zotero-API-Version")
        server_id = response.headers.get("Zotero-Server-ID")
        # Zotero 10 introduced the database ID. Earlier v3 clients can only
        # advertise compatibility, never a verifiable database identity.
        legacy = server_id is None and re.match(r"^[789]\.\d", version or "") is not None
        valid_id = bool(
            server_id
            and server_id.isascii()
            and server_id.isprintable()
            and " " not in server_id
            and "," not in server_id
        )
        readable = api_version == 3 and (legacy or valid_id)
        detail = None
        if api_version != 3:
            detail = _VERSION_ERROR
        elif expected is not None and not _matches_instance(expected, response.headers):
            readable = False
            detail = _INSTANCE_ERROR
        elif legacy:
            detail = "Zotero before 10 has no server ID. Library changes may go undetected."
        elif not readable:
            detail = _INSTANCE_ERROR
        return ZoteroStatus(
            reachable=True,
            version=version,
            api_version=api_version,
            schema_version=_parse_int_header(response.headers, "Zotero-Schema-Version"),
            server_id=server_id,
            read_supported=readable,
            detail=detail,
        )

    def _instance(self, *, refresh: bool = False) -> ZoteroStatus:
        explicit = self._explicit_instance.get()
        if explicit is not None:
            return self._probe() if refresh else explicit
        with self._binding_lock:
            if self._binding is not None and not refresh:
                return self._binding
            status = self._probe(self._binding)
            if self._binding is None and status.read_supported:
                self._binding = status
            return status

    def _read(
        self,
        path: str,
        *,
        params: dict[str, str | int] | None = None,
        accept: str = "application/json",
    ) -> httpx.Response:
        instance = self._instance()
        if instance.api_version != 3:
            raise ValueError(_VERSION_ERROR)
        if not instance.read_supported:
            raise ZoteroInstanceMismatch(_INSTANCE_ERROR)
        headers = {"Accept": accept}
        if instance.server_id:
            headers["Zotero-Server-ID"] = instance.server_id
        response = self._client.get(path, headers=headers, params=params)
        if response.status_code == 412 or not _matches_instance(instance, response.headers):
            raise ZoteroInstanceMismatch(_INSTANCE_ERROR)
        response.raise_for_status()
        return response

    def search_items(self, query: str, *, limit: int = 20) -> SearchResults:
        if not 1 <= limit <= 100:
            raise RequestValidationError("limit must be between 1 and 100")

        response = self._read(
            "users/0/items/top",
            params={"q": query, "limit": limit, "format": "json"},
        )
        payload = _require_json_list(response)
        items = [_parse_item_summary(raw) for raw in payload]
        total = _parse_int_header(response.headers, "Total-Results")
        return SearchResults(total=total if total is not None else len(items), items=items)

    def get_item_context(self, item_key: str) -> ItemContext:
        _validate_item_key(item_key)
        raw_item = _require_json_object(self._read(f"users/0/items/{item_key}"))
        raw_children = _require_json_list(self._read(f"users/0/items/{item_key}/children"))

        attachments: list[AttachmentSummary] = []
        notes: list[NoteSummary] = []
        for raw_child in raw_children:
            data = _item_data(raw_child)
            item_type = str(data.get("itemType", ""))
            if item_type == "attachment":
                attachments.append(
                    AttachmentSummary(
                        key=_item_key(raw_child, data),
                        version=_item_version(raw_child, data),
                        title=str(data.get("title", "")),
                        content_type=str(data.get("contentType", "")),
                        filename=str(data.get("filename", "")),
                        link_mode=str(data.get("linkMode", "")),
                        parent_item=str(data.get("parentItem", item_key)),
                    )
                )
            elif item_type == "note":
                notes.append(
                    NoteSummary(
                        key=_item_key(raw_child, data),
                        version=_item_version(raw_child, data),
                        html=str(data.get("note", "")),
                        parent_item=str(data.get("parentItem", item_key)),
                    )
                )

        return ItemContext(
            item=_parse_item_summary(raw_item),
            attachments=attachments,
            notes=notes,
        )

    def get_attachment_path(self, attachment_key: str) -> Path:
        """Resolve an attachment through Zotero without scanning its data directory."""

        _validate_item_key(attachment_key)
        response = self._read(
            f"users/0/items/{attachment_key}/file/view/url", accept="text/plain"
        )
        try:
            return self._local_pdf_path(response.text.strip())
        except (OSError, RuntimeError, ValueError) as exc:
            raise AttachmentLocationError("Invalid local PDF attachment location") from exc

    @staticmethod
    def _local_pdf_path(location: str) -> Path:
        # A drive letter in a native Windows path is not a URI scheme.
        if location[:5].casefold() == "file:":
            parsed = urlparse(location)
            if parsed.netloc.casefold() not in ("", "localhost"):
                raise ValueError("Network-share attachments are not allowed")
            # Decode exactly once so a literal %20 in a file name stays intact.
            location = unquote(parsed.path, errors="strict")
            if os.name == "nt" and re.match(r"^/[A-Za-z]:[/\\]", location):
                location = location[1:]
        if not location or "\x00" in location:
            raise ValueError("Zotero returned an invalid attachment location")
        path = _attachment_path(location)
        _validate_local_pdf(path)
        _check_windows_links(path)
        resolved = path.resolve()
        _validate_local_pdf(resolved)
        return resolved


def _attachment_path(location: str) -> Path:
    if sys.platform == "win32":
        # Extended paths bypass Win32 normalization. Check the original spelling
        # before pathlib drops "." or normpath removes a link followed by "..".
        raw = location.replace("/", "\\")
        if raw.startswith("\\\\?\\") and {".", ".."}.intersection(raw.split("\\")):
            raise ValueError("Extended attachment paths cannot contain dot segments")
    return Path(location)


def _validate_local_pdf(path: Path) -> None:
    if not path.is_absolute():
        raise ValueError("Zotero returned a non-absolute attachment path")
    if path.suffix.casefold() != ".pdf":
        raise ValueError("Only PDF attachments can be read by research tools")
    if sys.platform == "win32":
        import ctypes

        # Permit extended local drive paths, but not UNC or device namespaces.
        drive = path.drive.removeprefix("\\\\?\\")
        if not re.fullmatch(r"[a-zA-Z]:", drive):
            raise ValueError("Only local drive paths are allowed")
        # A drive letter can map to a share. Check the root before lstat or
        # resolve, including each link target. Allow removable, fixed, CD and RAM.
        if ctypes.windll.kernel32.GetDriveTypeW(drive + "\\") not in (2, 3, 5, 6):
            raise ValueError("Only local drive paths are allowed")
    elif str(path).startswith("//"):
        raise ValueError("Network-share attachments are not allowed")


def _check_windows_links(path: Path) -> None:
    """Inspect symlinks and junctions before resolve() can open a remote target."""
    if sys.platform != "win32":
        return
    for _ in range(40):
        path = Path(os.path.normpath(path))
        current = Path(path.anchor)
        for index, part in enumerate(path.parts[1:], start=1):
            current /= part
            try:
                tag = current.lstat().st_reparse_tag
            except FileNotFoundError:
                return  # The extractor reports missing files separately.
            if tag in (stat.IO_REPARSE_TAG_SYMLINK, stat.IO_REPARSE_TAG_MOUNT_POINT):
                path = _attachment_path(
                    os.path.join(current.parent, os.readlink(current), *path.parts[index + 1 :])
                )
                _validate_local_pdf(path)
                break
        else:
            return
    raise ValueError("Too many links in PDF attachment path")


def _matches_instance(expected: ZoteroStatus, headers: httpx.Headers) -> bool:
    server_id: str | None = headers.get("Zotero-Server-ID")
    if expected.server_id is not None:
        return server_id == expected.server_id
    return (
        server_id is None
        and headers.get("X-Zotero-Version") == expected.version
        and _parse_int_header(headers, "Zotero-API-Version") == 3
    )


def _parse_item_summary(raw: Mapping[str, Any]) -> ItemSummary:
    data = _item_data(raw)
    creators = [_creator_name(creator) for creator in (data.get("creators") or [])]
    return ItemSummary(
        key=_item_key(raw, data),
        version=_item_version(raw, data),
        item_type=str(data.get("itemType", "")),
        title=str(data.get("title", "")),
        date=str(data.get("date", "")),
        creators=[name for name in creators if name],
        url=str(data.get("url", "")),
    )


def _creator_name(creator: object) -> str:
    if not isinstance(creator, Mapping):
        return ""
    single_name = str(creator.get("name", "")).strip()
    if single_name:
        return single_name
    return " ".join(
        part
        for part in (
            str(creator.get("firstName", "")).strip(),
            str(creator.get("lastName", "")).strip(),
        )
        if part
    )


def _item_data(raw: Mapping[str, Any]) -> Mapping[str, Any]:
    data = raw.get("data", raw)
    if not isinstance(data, Mapping):
        raise ValueError("Zotero item data must be a JSON object")
    return data


def _item_key(raw: Mapping[str, Any], data: Mapping[str, Any]) -> str:
    key = str(raw.get("key") or data.get("key") or "")
    if not key:
        raise ValueError("Zotero item is missing a key")
    return key


def _item_version(raw: Mapping[str, Any], data: Mapping[str, Any]) -> int:
    version = raw.get("version", data.get("version", 0))
    return int(version) if version is not None else 0


def _require_json_object(response: httpx.Response) -> Mapping[str, Any]:
    payload = response.json()
    if not isinstance(payload, Mapping):
        raise ValueError("Expected a JSON object from Zotero")
    return payload


def _require_json_list(response: httpx.Response) -> list[Mapping[str, Any]]:
    payload = response.json()
    if not isinstance(payload, list) or any(not isinstance(item, Mapping) for item in payload):
        raise ValueError("Expected a JSON array of objects from Zotero")
    return payload


def _parse_int_header(headers: httpx.Headers, name: str) -> int | None:
    value = headers.get(name)
    if value is None:
        return None
    try:
        return int(value)
    except ValueError:
        return None


def _validate_item_key(item_key: str) -> None:
    if not ITEM_KEY_FULLMATCH.fullmatch(item_key):
        raise RequestValidationError("item_key must be an 8-character Zotero key")


def _validate_local_api_base_url(base_url: str) -> None:
    parsed = urlparse(base_url)
    hostname = parsed.hostname
    if parsed.username is not None or parsed.query or parsed.fragment:
        raise ValueError("Zotero Local API URL cannot contain credentials, query or fragment")
    is_loopback = is_loopback_hostname(hostname)
    if parsed.scheme.casefold() != "http" or not is_loopback:
        raise ValueError("Zotero Local API URL must use HTTP on a loopback address")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Zotero Local API URL must use an explicit valid local port") from exc
    if port is None or not 1 <= port <= 65535:
        raise ValueError("Zotero Local API URL must use an explicit valid local port")
    if parsed.path.rstrip("/") != "/api":
        raise ValueError("Zotero Local API URL must end with /api/")
