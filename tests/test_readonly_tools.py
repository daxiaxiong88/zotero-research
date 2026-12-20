from __future__ import annotations

import io
import json
import os
import stat
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from zotero_research_mcp import doctor
from zotero_research_mcp.service import ResearchService
from zotero_research_mcp.zotero import ZoteroLocalClient

_HEADERS = {"Zotero-API-Version": "3", "Zotero-Server-ID": "test-library"}


def test_local_api_client_rejects_non_loopback_or_invalid_port() -> None:
    with pytest.raises(ValueError, match="loopback"):
        ZoteroLocalClient(base_url="https://example.test/api/")
    with pytest.raises(ValueError, match="explicit valid local port"):
        ZoteroLocalClient(base_url="http://127.0.0.1:0/api/")


@pytest.mark.parametrize("userinfo", ["@", ":@"])
def test_local_api_rejects_even_empty_credentials(userinfo: str) -> None:
    with pytest.raises(ValueError, match="credentials"):
        ZoteroLocalClient(base_url=f"http://{userinfo}127.0.0.1:23119/api/")


def test_null_creators_are_treated_as_absent() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return httpx.Response(200, headers=_HEADERS)
        return httpx.Response(200, headers=_HEADERS, json=[{"key": "PARENT23", "creators": None}])

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    assert client.search_items("paper").items[0].creators == []


def test_doctor_writes_valid_json_even_on_a_legacy_console(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unavailable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("unavailable \U0001f4da")

    service = ResearchService(zotero=ZoteroLocalClient(transport=httpx.MockTransport(unavailable)))
    monkeypatch.setattr(doctor, "build_service", lambda: service)
    stream = io.BytesIO()
    output = io.TextIOWrapper(stream, encoding="gbk", write_through=True)
    monkeypatch.setattr(sys, "stdout", output)
    with pytest.raises(SystemExit) as exc:
        doctor.main()
    assert exc.value.code == 1
    report = json.loads(stream.getvalue().decode("gbk"))
    assert report["zotero"]["detail"] == "unavailable \U0001f4da"


def test_attachment_path_decodes_file_urls_exactly_once(tmp_path: Path) -> None:
    path = tmp_path / "figure%20 1#.pdf"
    path.touch()
    for uri in (path.as_uri(), path.as_uri().replace("file://", "file://localhost")):
        assert ZoteroLocalClient._local_pdf_path(uri) == path.resolve()


def test_attachment_path_rejects_decoded_nul(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        ZoteroLocalClient._local_pdf_path(tmp_path.as_uri() + "/bad%00.pdf")


@pytest.mark.skipif(os.name != "nt", reason="Windows drive paths")
@pytest.mark.parametrize("prefix", ["", "\\\\?\\"])
def test_local_windows_attachment_paths(tmp_path: Path, prefix: str) -> None:
    path = tmp_path / "paper.pdf"
    path.touch()
    result = ZoteroLocalClient._local_pdf_path(prefix + str(path))
    assert result.samefile(path)


@pytest.mark.skipif(os.name != "nt", reason="Windows extended drive paths")
@pytest.mark.parametrize("relative", [r"linked\..", ".", "linked/.."])
def test_extended_windows_paths_reject_dot_segments_before_access(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, relative: str
) -> None:
    location = f"\\\\?\\{tmp_path}\\{relative}\\paper.pdf"

    def unexpected_access(path: Path) -> None:
        raise AssertionError("must not substitute a lexically normalized attachment")

    with monkeypatch.context() as patch, pytest.raises(ValueError):
        patch.setattr(Path, "lstat", unexpected_access)
        patch.setattr(Path, "resolve", unexpected_access)
        ZoteroLocalClient._local_pdf_path(location)


@pytest.mark.skipif(os.name != "nt", reason="Windows drive types")
@pytest.mark.parametrize("location", [r"Z:\paper.pdf", r"\\?\Z:\paper.pdf", "file:///Z:/paper.pdf"])
@pytest.mark.parametrize("drive_type", [4, 0, 1], ids=["remote", "unknown", "missing"])
def test_nonlocal_windows_drives_are_rejected_before_file_access(
    location: str, drive_type: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    import ctypes

    def get_drive_type(root: str) -> int:
        assert root == "Z:\\"
        return drive_type

    def unexpected_access(path: Path) -> None:
        raise AssertionError("must check drive type before accessing the path")

    with monkeypatch.context() as patch, pytest.raises(ValueError):
        patch.setattr(ctypes.windll.kernel32, "GetDriveTypeW", get_drive_type)
        patch.setattr(Path, "lstat", unexpected_access)
        patch.setattr(Path, "resolve", unexpected_access)
        ZoteroLocalClient._local_pdf_path(location)


@pytest.mark.parametrize(
    "location",
    [
        "file://remote.example/share/name.pdf",
        "file:////remote.example/share/name.pdf",
        r"\\remote.example\share\name.pdf",
        r"\\?\UNC\remote.example\share\name.pdf",
        r"\\.\C:\name.pdf",
        "https://remote.example/paper.pdf",
        "relative.pdf",
    ],
)
def test_nonlocal_attachments_are_rejected_before_resolution(
    location: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unexpected_resolution(path: Path) -> Path:
        raise AssertionError("must not resolve a nonlocal path")

    with monkeypatch.context() as patch, pytest.raises(ValueError):
        patch.setattr(Path, "resolve", unexpected_resolution)
        ZoteroLocalClient._local_pdf_path(location)


def test_resolved_network_attachment_is_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    alias = (tmp_path / "link.pdf").as_uri()
    with monkeypatch.context() as patch, pytest.raises(ValueError):
        patch.setattr(Path, "resolve", lambda path: Path("//remote.example/share/paper.pdf"))
        ZoteroLocalClient._local_pdf_path(alias)


@pytest.mark.skipif(os.name != "nt", reason="Windows reparse points")
@pytest.mark.parametrize(
    "target",
    [r"\\?\UNC\remote.example\share", r"\\?\Z:\share", r"\\?\C:\linked\..", r"\\?\C:\."],
)
def test_unsafe_directory_link_is_rejected_before_windows_follows_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    import ctypes

    link = tmp_path / "linked"
    location = (link / "paper.pdf").as_uri()
    original = Path.lstat

    def inspect(path: Path) -> object:
        if path == link:
            return SimpleNamespace(st_reparse_tag=stat.IO_REPARSE_TAG_SYMLINK)
        assert link not in path.parents and not path.drive.startswith("\\\\")
        return original(path)

    def unexpected_resolution(path: Path) -> Path:
        raise AssertionError("must inspect the link before following it")

    with monkeypatch.context() as patch, pytest.raises(ValueError):
        patch.setattr(
            ctypes.windll.kernel32, "GetDriveTypeW", lambda root: 4 if root == "Z:\\" else 3
        )
        patch.setattr(Path, "lstat", inspect)
        patch.setattr(os, "readlink", lambda path: target)
        patch.setattr(Path, "resolve", unexpected_resolution)
        ZoteroLocalClient._local_pdf_path(location)


def test_health_check_reports_zotero_9_connection() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        assert request.url.path == "/api/"
        return httpx.Response(
            200,
            headers={
                "X-Zotero-Version": "9.0.6",
                "Zotero-API-Version": "3",
                "Zotero-Schema-Version": "42",
            },
            text="Nothing to see here.",
        )

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    report = ResearchService(zotero=client).health_check()

    assert report.status == "ok"
    assert report.zotero.reachable is True
    assert report.zotero.version == "9.0.6"
    assert report.zotero.api_version == 3
    assert report.zotero.read_supported is True


def test_health_check_requires_local_api_v3() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/"
        return httpx.Response(
            200,
            headers={
                "X-Zotero-Version": "10.0.1",
                "Zotero-API-Version": "2",
                "Zotero-Server-ID": "server-abc",
            },
        )

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    report = ResearchService(zotero=client).health_check()

    assert report.zotero.read_supported is False


def test_search_items_returns_normalized_top_level_results() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        if request.url.path == "/api/":
            return httpx.Response(200, headers=_HEADERS)
        assert request.url.path == "/api/users/0/items/top"
        assert request.url.params["q"] == "protein folding"
        assert request.url.params["limit"] == "5"
        return httpx.Response(
            200,
            headers={**_HEADERS, "Total-Results": "1"},
            json=[
                {
                    "key": "ABCD2345",
                    "version": 17,
                    "data": {
                        "key": "ABCD2345",
                        "version": 17,
                        "itemType": "journalArticle",
                        "title": "A useful paper",
                        "date": "2025",
                        "url": "https://example.test/paper",
                        "creators": [
                            {
                                "creatorType": "author",
                                "firstName": "Ada",
                                "lastName": "Lovelace",
                            },
                            {"creatorType": "author", "name": "Research Consortium"},
                        ],
                    },
                }
            ],
        )

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    result = ResearchService(zotero=client).search_items("protein folding", limit=5)

    assert result.total == 1
    assert len(result.items) == 1
    item = result.items[0]
    assert item.key == "ABCD2345"
    assert item.item_type == "journalArticle"
    assert item.title == "A useful paper"
    assert item.creators == ["Ada Lovelace", "Research Consortium"]


def test_get_item_context_separates_attachments_and_notes() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return httpx.Response(200, headers=_HEADERS)
        if request.url.path == "/api/users/0/items/PARENT23":
            return httpx.Response(
                200,
                headers=_HEADERS,
                json={
                    "key": "PARENT23",
                    "version": 3,
                    "data": {
                        "key": "PARENT23",
                        "version": 3,
                        "itemType": "journalArticle",
                        "title": "Parent paper",
                        "creators": [],
                    },
                },
            )
        if request.url.path == "/api/users/0/items/PARENT23/children":
            return httpx.Response(
                200,
                headers=_HEADERS,
                json=[
                    {
                        "key": "PDFKEY01",
                        "version": 4,
                        "data": {
                            "key": "PDFKEY01",
                            "version": 4,
                            "itemType": "attachment",
                            "title": "Full Text PDF",
                            "contentType": "application/pdf",
                            "filename": "paper.pdf",
                            "linkMode": "imported_file",
                            "parentItem": "PARENT23",
                        },
                    },
                    {
                        "key": "NTEKEY23",
                        "version": 5,
                        "data": {
                            "key": "NTEKEY23",
                            "version": 5,
                            "itemType": "note",
                            "note": "<p>Existing note</p>",
                            "parentItem": "PARENT23",
                        },
                    },
                ],
            )
        raise AssertionError(f"Unexpected request: {request.url}")

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    context = ResearchService(zotero=client).get_item_context("PARENT23")

    assert context.item.title == "Parent paper"
    assert [attachment.key for attachment in context.attachments] == ["PDFKEY01"]
    assert context.attachments[0].content_type == "application/pdf"
    assert [note.key for note in context.notes] == ["NTEKEY23"]
    assert context.notes[0].html == "<p>Existing note</p>"
