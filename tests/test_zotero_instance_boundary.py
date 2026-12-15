from __future__ import annotations

from contextvars import Context, copy_context

import httpx
import pytest

from zotero_research_mcp.service import ResearchService
from zotero_research_mcp.zotero import ZoteroInstanceMismatch, ZoteroLocalClient

INSTANCE_A = "instance-a"
INSTANCE_B = "instance-b"


def _health_response(server_id: str | None) -> httpx.Response:
    headers = {
        "X-Zotero-Version": "10.0.1",
        "Zotero-API-Version": "3",
    }
    if server_id is not None:
        headers["Zotero-Server-ID"] = server_id
    return httpx.Response(200, headers=headers)


def _item_response(server_id: str | None, *, body: object | None = None) -> httpx.Response:
    headers = {"Zotero-Server-ID": server_id} if server_id is not None else {}
    return httpx.Response(
        200,
        headers=headers,
        json=body
        if body is not None
        else {
            "key": "PARENT23",
            "data": {"itemType": "journalArticle", "title": "Paper"},
        },
    )


def _children_response(server_id: str | None, *, body: object | None = None) -> httpx.Response:
    headers = {"Zotero-Server-ID": server_id} if server_id is not None else {}
    return httpx.Response(200, headers=headers, json=[] if body is None else body)


def test_explicit_loopback_api_port_is_allowed() -> None:
    client = ZoteroLocalClient(base_url="http://127.0.0.1:23120/api/")
    client.close()


def test_remote_api_host_is_rejected_even_on_explicit_port() -> None:
    with pytest.raises(ValueError, match="loopback"):
        ZoteroLocalClient(base_url="http://example.test:23120/api/")


def test_pinned_item_response_missing_id_is_rejected_before_body() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        if request.url.path == "/api/":
            return _health_response(INSTANCE_A)
        if request.url.path == "/api/users/0/items/PARENT23":
            return httpx.Response(200, text="SECRET item body")
        raise AssertionError(f"unexpected request: {request.url}")

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    client.pin_instance(INSTANCE_A)

    with pytest.raises(ValueError, match="instance") as exc_info:
        client.get_item_context("PARENT23")

    assert "SECRET" not in str(exc_info.value)
    assert calls == ["/api/", "/api/users/0/items/PARENT23"]


@pytest.mark.parametrize("server_id", [None, INSTANCE_B])
def test_pinned_children_response_missing_or_different_id_is_rejected_before_body(
    server_id: str | None,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return _health_response(INSTANCE_A)
        if request.url.path == "/api/users/0/items/PARENT23":
            return _item_response(INSTANCE_A)
        if request.url.path.endswith("/children"):
            headers = {"Zotero-Server-ID": server_id} if server_id is not None else {}
            return httpx.Response(200, headers=headers, text="SECRET children body")
        raise AssertionError(f"unexpected request: {request.url}")

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    client.pin_instance(INSTANCE_A)

    with pytest.raises(ValueError, match="instance") as exc_info:
        client.get_item_context("PARENT23")

    assert "SECRET" not in str(exc_info.value)


@pytest.mark.parametrize("server_id", [None, INSTANCE_B])
def test_pinned_search_response_missing_or_different_id_is_rejected_before_body(
    server_id: str | None,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return _health_response(INSTANCE_A)
        if request.url.path.endswith("/items/top"):
            headers = {"Zotero-Server-ID": server_id} if server_id is not None else {}
            return httpx.Response(200, headers=headers, text="SECRET search body")
        raise AssertionError(f"unexpected request: {request.url}")

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    client.pin_instance(INSTANCE_A)

    with pytest.raises(ValueError, match="instance") as exc_info:
        client.search_items("query")

    assert "SECRET" not in str(exc_info.value)


@pytest.mark.parametrize("server_id", [None, INSTANCE_B])
def test_pinned_attachment_response_missing_or_different_id_is_rejected_before_body(
    server_id: str | None,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return _health_response(INSTANCE_A)
        if request.url.path.endswith("/file/view/url"):
            headers = {"Zotero-Server-ID": server_id} if server_id is not None else {}
            return httpx.Response(200, headers=headers, text="SECRET attachment body")
        raise AssertionError(f"unexpected request: {request.url}")

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    client.pin_instance(INSTANCE_A)

    with pytest.raises(ValueError, match="instance") as exc_info:
        client.get_attachment_path("ATTACH23")

    assert "SECRET" not in str(exc_info.value)


def test_read_http_412_is_instance_mismatch_without_body_echo() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return _health_response(INSTANCE_A)
        if request.url.path.endswith("/items/top"):
            return httpx.Response(
                412,
                headers={"Zotero-Server-ID": INSTANCE_A},
                text="SECRET precondition body",
            )
        raise AssertionError(f"unexpected request: {request.url}")

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    with pytest.raises(ValueError, match="instance") as exc_info:
        client.search_items("query")

    assert "SECRET" not in str(exc_info.value)


def test_health_ignores_stale_pin_and_repin_can_follow_current_instance() -> None:
    health_ids = iter([INSTANCE_A, INSTANCE_B, INSTANCE_B])
    seen_headers: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path != "/api/":
            raise AssertionError(f"unexpected request: {request.url}")
        seen_headers.append(request.headers.get("Zotero-Server-ID"))
        return _health_response(next(health_ids))

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    client.pin_instance(INSTANCE_A)
    assert client.health().server_id == INSTANCE_B
    client.pin_instance(INSTANCE_B)

    assert seen_headers == [None, None, None]


def test_pinned_contexts_are_isolated_for_read_headers() -> None:
    health_ids = iter([INSTANCE_A, INSTANCE_B])
    seen_search_ids: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return _health_response(next(health_ids))
        if request.url.path.endswith("/items/top"):
            server_id = request.url.params["q"]
            seen_search_ids.append(request.headers.get("Zotero-Server-ID"))
            return httpx.Response(
                200,
                headers={"Zotero-Server-ID": server_id},
                json=[],
            )
        raise AssertionError(f"unexpected request: {request.url}")

    client = ZoteroLocalClient(transport=httpx.MockTransport(handler))
    context_a = copy_context()
    context_b = copy_context()
    context_a.run(lambda: client.pin_instance(INSTANCE_A))
    context_b.run(lambda: client.pin_instance(INSTANCE_B))

    result_a = context_a.run(lambda: client.search_items(INSTANCE_A))
    result_b = context_b.run(lambda: client.search_items(INSTANCE_B))

    assert result_a.items == []
    assert result_b.items == []
    assert seen_search_ids == [INSTANCE_A, INSTANCE_B]


@pytest.mark.parametrize("check_health_first", [False, True])
def test_service_binds_once_across_independent_tool_contexts(check_health_first: bool) -> None:
    requests: list[tuple[str, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append((request.url.path, request.headers.get("Zotero-Server-ID")))
        if request.url.path == "/api/":
            return _health_response(INSTANCE_A)
        if request.url.path.endswith("/items/top"):
            return _children_response(INSTANCE_A)
        if request.url.path.endswith("/PARENT23"):
            return _item_response(INSTANCE_A)
        if request.url.path.endswith("/children"):
            return _children_response(INSTANCE_B, body={"SECRET": "wrong library"})
        raise AssertionError(request.url)

    service = ResearchService(zotero=ZoteroLocalClient(transport=httpx.MockTransport(handler)))
    if check_health_first:
        assert Context().run(service.health_check).status == "ok"
    assert Context().run(service.search_items, "paper").items == []
    with pytest.raises(ZoteroInstanceMismatch) as exc:
        Context().run(service.get_item_context, "PARENT23")
    assert "SECRET" not in str(exc.value)
    assert requests == [
        ("/api/", None),
        ("/api/users/0/items/top", INSTANCE_A),
        ("/api/users/0/items/PARENT23", INSTANCE_A),
        ("/api/users/0/items/PARENT23/children", INSTANCE_A),
    ]


@pytest.mark.parametrize("changed_id", [INSTANCE_B, None])
def test_service_health_never_silently_rebinds_or_downgrades(changed_id: str | None) -> None:
    ids = iter([INSTANCE_A, changed_id])
    read_headers: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return _health_response(next(ids))
        read_headers.append(request.headers.get("Zotero-Server-ID"))
        return _children_response(changed_id)

    service = ResearchService(zotero=ZoteroLocalClient(transport=httpx.MockTransport(handler)))
    assert service.health_check().status == "ok"
    changed = service.health_check()
    assert changed.status == "degraded"
    assert changed.zotero.read_supported is False
    with pytest.raises(ZoteroInstanceMismatch):
        service.search_items("paper")
    assert read_headers == [INSTANCE_A]


@pytest.mark.parametrize("server_id", [None, "", "   ", "first, second"])
def test_unidentified_zotero_10_cannot_supply_data_but_valid_retry_can_bind(
    server_id: str | None,
) -> None:
    ids = iter([server_id, INSTANCE_A])
    reads: list[str | None] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return _health_response(next(ids))
        reads.append(request.headers.get("Zotero-Server-ID"))
        return _children_response(INSTANCE_A)

    service = ResearchService(zotero=ZoteroLocalClient(transport=httpx.MockTransport(handler)))
    with pytest.raises(ZoteroInstanceMismatch):
        service.search_items("private query")
    assert reads == []
    assert service.search_items("paper").total == 0
    assert reads == [INSTANCE_A]


def test_legacy_v3_reads_require_consistent_zotero_headers_without_inventing_an_id() -> None:
    legacy = {"Zotero-API-Version": "3", "X-Zotero-Version": "9.0.6"}
    responses = iter([legacy, {}, {**legacy, "X-Zotero-Version": "10.0.1"}])

    def handler(request: httpx.Request) -> httpx.Response:
        assert "Zotero-Server-ID" not in request.headers
        if request.url.path == "/api/":
            return httpx.Response(200, headers=legacy)
        return httpx.Response(200, headers=next(responses), json=[])

    service = ResearchService(zotero=ZoteroLocalClient(transport=httpx.MockTransport(handler)))
    report = service.health_check()
    assert report.status == "ok"
    assert report.zotero.server_id is None
    assert report.zotero.detail
    assert service.search_items("paper").items == []
    with pytest.raises(ZoteroInstanceMismatch):
        service.search_items("paper")
    with pytest.raises(ZoteroInstanceMismatch):
        service.search_items("paper")


def test_service_does_not_bind_to_arbitrary_http_200_or_failed_probes() -> None:
    responses = iter(
        [httpx.Response(200, text="SECRET"), httpx.Response(503), _health_response(INSTANCE_A)]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/":
            return next(responses)
        assert request.headers["Zotero-Server-ID"] == INSTANCE_A
        return _children_response(INSTANCE_A)

    service = ResearchService(zotero=ZoteroLocalClient(transport=httpx.MockTransport(handler)))
    report = service.health_check()
    assert report.status == "degraded"
    assert "SECRET" not in report.model_dump_json()
    assert service.health_check().zotero.reachable is False
    assert service.search_items("paper").items == []
