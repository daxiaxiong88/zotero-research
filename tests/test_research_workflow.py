from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import pymupdf
import pytest
from mcp.server.fastmcp.exceptions import ToolError

from zotero_research_mcp.mineru import MinerUParserError
from zotero_research_mcp.models import PdfPage
from zotero_research_mcp.pdf import PdfExtractionError, PdfExtractor
from zotero_research_mcp.server import create_mcp_server
from zotero_research_mcp.service import NoReadablePdf, ResearchService
from zotero_research_mcp.zotero import (
    AttachmentLocationError,
    ZoteroInstanceMismatch,
    ZoteroLocalClient,
)

_HEADERS = {
    'X-Zotero-Version': '10.0.1',
    'Zotero-API-Version': '3',
    'Zotero-Server-ID': 'synthetic-instance',
}


def _synthetic_zotero(
    files: dict[str, tuple[str, Path | httpx.Response]], reads: list[str]
) -> ZoteroLocalClient:
    def respond(request: httpx.Request) -> httpx.Response:
        if request.url.path == '/api/':
            return httpx.Response(200, headers=_HEADERS)
        if request.url.path.endswith('/file/view/url'):
            key = request.url.path.split('/')[-4]
            reads.append(key)
            source = files[key][1]
            if isinstance(source, httpx.Response):
                return source
            return httpx.Response(200, text=source.as_uri(), headers=_HEADERS)
        if request.url.path.endswith('/children'):
            return httpx.Response(
                200,
                headers=_HEADERS,
                json=[
                    {
                        'key': key,
                        'version': 1,
                        'data': {
                            'itemType': 'attachment',
                            'contentType': 'application/pdf',
                            'linkMode': mode,
                            'parentItem': 'PARENT23',
                        },
                    }
                    for key, (mode, _) in files.items()
                ],
            )
        if request.url.path.endswith('/PARENT23'):
            return httpx.Response(
                200,
                headers=_HEADERS,
                json={
                    'key': 'PARENT23',
                    'version': 1,
                    'data': {'itemType': 'journalArticle', 'title': 'Synthetic research'},
                },
            )
        raise AssertionError('Unexpected synthetic Zotero request')

    return ZoteroLocalClient(transport=httpx.MockTransport(respond))


def test_native_rpc_routes_forced_local_parsing_and_exact_quote_location(tmp_path: Path) -> None:
    pdf_path = tmp_path / 'synthetic.pdf'
    with pymupdf.open() as document:
        document.new_page().insert_text((72, 100), 'Measured improvement.')
        document.save(pdf_path)

    class LocalParser:
        name = 'synthetic-heavy'
        is_local = True
        calls = 0

        def extract_pages(self, path: Path) -> list[PdfPage]:
            assert path == pdf_path
            self.calls += 1
            return [
                PdfPage(
                    number=1,
                    text='Results: Measured improvement. Method: synthetic experiment.',
                )
            ]

    parser = LocalParser()
    service = ResearchService(
        zotero=_synthetic_zotero({'PDFKEY23': ('', pdf_path)}, []),
        pdf_extractor=PdfExtractor(heavy_parser=parser),
    )
    result = service.analyze_paper(
        'PARENT23', allow_heavy_fallback=True, force_heavy=True
    )
    assert result.processing_location == 'none'
    assert parser.calls == 1
    assert result.evidence[0].source.startswith('zotero://open-pdf/library/items/')
    location = service.locate_quote('PDFKEY23', page=1, quote='Measured improvement.')
    assert location.status == 'exact'
    assert len(location.rects) == 1
    assert parser.calls == 1
    service.close()


def _make_pdf(path: Path, text: str = 'Results. A synthetic experiment.') -> Path:
    with pymupdf.open() as document:
        page = document.new_page()
        if text:
            page.insert_text((72, 100), text)
        document.save(path)
    return path


@pytest.mark.parametrize('action', ['generate_reading_card', 'analyze_paper'])
def test_auto_pdf_skips_web_links_unavailable_and_textless_files(
    tmp_path: Path, action: str
) -> None:
    broken = tmp_path / 'broken.pdf'
    broken.write_bytes(b'not a pdf')
    good = _make_pdf(tmp_path / 'good.pdf')
    reads: list[str] = []
    client = _synthetic_zotero(
        {
            'ATTACH22': ('linked_url', httpx.Response(400, headers=_HEADERS)),
            'ATTACH23': ('linked_file', good),
            'ATTACH24': ('imported_file', tmp_path / 'absent.pdf'),
            'ATTACH25': ('imported_file', broken),
            'ATTACH26': ('imported_file', _make_pdf(tmp_path / 'blank.pdf', '')),
            'ATTACH27': ('imported_url', good),
        },
        reads,
    )
    service = ResearchService(zotero=client)
    result = getattr(service, action)('PARENT23')
    assert result.attachment_key == 'ATTACH27'
    assert result.evidence[0].evidence_id == 'ATTACH27:p1:c1'
    assert reads == ['ATTACH24', 'ATTACH25', 'ATTACH26', 'ATTACH27']


def test_auto_pdf_can_fall_back_to_linked_file_after_missing_and_nonlocal_paths(
    tmp_path: Path,
) -> None:
    reads: list[str] = []
    client = _synthetic_zotero(
        {
            'ATTACH22': ('imported_url', httpx.Response(404, headers=_HEADERS)),
            'ATTACH23': (
                'imported_file', httpx.Response(200, headers=_HEADERS, text='https://example.org/')
            ),
            'ATTACH24': ('linked_file', _make_pdf(tmp_path / 'good.pdf')),
        },
        reads,
    )
    card = ResearchService(zotero=client).generate_reading_card('PARENT23')
    assert card.attachment_key == 'ATTACH24'
    assert reads == ['ATTACH22', 'ATTACH23', 'ATTACH24']


def test_explicit_pdf_never_substitutes_another_attachment(tmp_path: Path) -> None:
    reads: list[str] = []
    client = _synthetic_zotero(
        {
            'ATTACH22': ('imported_file', _make_pdf(tmp_path / 'good.pdf')),
            'ATTACH23': ('linked_file', tmp_path / 'missing.pdf'),
            'ATTACH25': ('linked_url', httpx.Response(400, headers=_HEADERS)),
        },
        reads,
    )
    service = ResearchService(zotero=client)
    with pytest.raises(PdfExtractionError, match='does not exist'):
        service.generate_reading_card('PARENT23', attachment_key='ATTACH23')
    with pytest.raises(ValueError, match='matching'):
        service.analyze_paper('PARENT23', attachment_key='ATTACH24')
    with pytest.raises(AttachmentLocationError, match='web link'):
        service.analyze_paper('PARENT23', attachment_key='ATTACH25')
    assert reads == ['ATTACH23']


@pytest.mark.parametrize('action', ['generate_reading_card', 'analyze_paper'])
def test_explicit_textless_pdf_is_reported_and_never_substituted(
    tmp_path: Path, action: str
) -> None:
    reads: list[str] = []
    client = _synthetic_zotero(
        {
            'ATTACH22': ('imported_file', _make_pdf(tmp_path / 'scan.pdf', '')),
            'ATTACH23': ('imported_file', _make_pdf(tmp_path / 'good.pdf')),
        },
        reads,
    )
    service = ResearchService(zotero=client)
    with pytest.raises(NoReadablePdf, match=r'ATTACH22.*no extracted text'):
        getattr(service, action)('PARENT23', attachment_key='ATTACH22')
    assert reads == ['ATTACH22']


@pytest.mark.parametrize('configured', [False, True])
def test_auto_pdf_can_recover_from_unavailable_or_failed_heavy_fallback(
    tmp_path: Path, configured: bool
) -> None:
    class FailingParser:
        name = 'failing'
        is_local = True

        def extract_pages(self, path: Path) -> list[PdfPage]:
            raise MinerUParserError(f'SECRET {path}')

    good = tmp_path / 'good.pdf'
    with pymupdf.open() as document:
        page = document.new_page()
        page.insert_textbox(page.rect, 'Results from the experiment. ' * 12)
        document.save(good)
    scan = _make_pdf(tmp_path / 'scan.pdf', '')
    reads: list[str] = []
    files = {'ATTACH22': ('imported_file', scan), 'ATTACH23': ('imported_file', good)}
    extractor = PdfExtractor(heavy_parser=FailingParser() if configured else None)
    service = ResearchService(zotero=_synthetic_zotero(files, reads), pdf_extractor=extractor)
    result = service.analyze_paper('PARENT23', allow_heavy_fallback=True)
    assert result.attachment_key == 'ATTACH23'
    assert reads == ['ATTACH22', 'ATTACH23']
    files.pop('ATTACH23')
    with pytest.raises(NoReadablePdf, match='ATTACH22') as caught:
        service.generate_reading_card('PARENT23', allow_heavy_fallback=True)
    assert 'SECRET' not in str(caught.value) and str(tmp_path) not in str(caught.value)


def test_mcp_explains_validation_errors_for_pdf_requests(tmp_path: Path) -> None:
    path = _make_pdf(tmp_path / 'paper.pdf')
    service = ResearchService(zotero=_synthetic_zotero({'ATTACH22': ('imported_file', path)}, []))
    server = create_mcp_server(service=service)
    args = {'attachment_key': 'ATTACH22'}
    with pytest.raises(ToolError, match='allow_heavy_fallback'):
        asyncio.run(server.call_tool('extract_pdf', {**args, 'force_heavy': True}))
    with pytest.raises(ToolError, match='top_k'):
        params = {**args, 'query': 'text', 'top_k': 0}
        asyncio.run(server.call_tool('retrieve_evidence', params))
    with pytest.raises(ToolError, match='选文'):
        params = {'item_key': 'PARENT23', 'selected_text': 'other', 'selection_page': 1}
        asyncio.run(server.call_tool('analyze_paper', params))


def test_all_pdf_failures_are_distinct_from_no_pdf_and_redact_paths(tmp_path: Path) -> None:
    reads: list[str] = []
    client = _synthetic_zotero(
        {
            'ATTACH22': ('linked_url', httpx.Response(400, headers=_HEADERS)),
            'ATTACH23': ('linked_file', tmp_path / 'SECRET.pdf'),
            'ATTACH24': ('imported_file', httpx.Response(404, headers=_HEADERS, text='SECRET')),
        },
        reads,
    )
    with pytest.raises(PdfExtractionError) as exc:
        ResearchService(zotero=client).analyze_paper('PARENT23')
    message = str(exc.value)
    assert all(key in message for key in ('ATTACH22', 'ATTACH23', 'ATTACH24'))
    assert 'linked_url' in message and '404' in message
    assert 'SECRET' not in message and str(tmp_path) not in message
    assert reads == ['ATTACH24', 'ATTACH23']
    with pytest.raises(ValueError, match='PDF'):
        ResearchService(zotero=_synthetic_zotero({}, [])).analyze_paper('PARENT23')


@pytest.mark.parametrize(
    ('status', 'error'),
    [(412, ZoteroInstanceMismatch), (200, ZoteroInstanceMismatch), (503, httpx.HTTPStatusError)],
)
def test_auto_pdf_does_not_mask_instance_or_service_errors(
    tmp_path: Path, status: int, error: type[Exception]
) -> None:
    reads: list[str] = []
    headers = {'Zotero-Server-ID': 'changed'} if status == 200 else _HEADERS
    client = _synthetic_zotero(
        {
            'ATTACH22': ('imported_file', httpx.Response(status, headers=headers, text='SECRET')),
            'ATTACH23': ('imported_file', _make_pdf(tmp_path / 'good.pdf')),
        },
        reads,
    )
    with pytest.raises(error) as exc:
        ResearchService(zotero=client).generate_reading_card('PARENT23')
    assert 'SECRET' not in str(exc.value)
    assert reads == ['ATTACH22']


def test_mcp_distinguishes_pdf_and_instance_errors_without_disclosing_locations(
    tmp_path: Path,
) -> None:
    client = _synthetic_zotero(
        {'ATTACH22': ('imported_file', tmp_path / 'SECRET.pdf')}, []
    )
    server = create_mcp_server(service=ResearchService(zotero=client))
    args = {'item_key': 'PARENT23'}
    for key, expected in [(None, '没有可读'), ('ATTACH22', '本地 PDF'), ('ATTACH23', '没有匹配')]:
        with pytest.raises(ToolError, match=expected) as exc:
            asyncio.run(server.call_tool('generate_reading_card', {**args, 'attachment_key': key}))
        assert 'SECRET' not in str(exc.value)
        assert str(tmp_path) not in str(exc.value)

    wrong_library = httpx.Response(200, headers={'Zotero-Server-ID': 'different'}, text='SECRET')
    client = _synthetic_zotero({'ATTACH22': ('imported_file', wrong_library)}, [])
    server = create_mcp_server(service=ResearchService(zotero=client))
    with pytest.raises(ToolError, match='Zotero 实例') as exc:
        asyncio.run(server.call_tool('analyze_paper', args))
    assert 'SECRET' not in str(exc.value)


def test_invalid_parser_request_is_not_retried_on_another_pdf(tmp_path: Path) -> None:
    path = _make_pdf(tmp_path / 'good.pdf')
    reads: list[str] = []
    client = _synthetic_zotero(
        {'ATTACH22': ('imported_file', path), 'ATTACH23': ('linked_file', path)}, reads
    )
    service = ResearchService(zotero=client)
    with pytest.raises(ValueError, match='allow_heavy_fallback'):
        service.analyze_paper('PARENT23', force_heavy=True)
    assert 'ATTACH23' not in reads
