"""Application service for read-only Zotero reading operations."""

from __future__ import annotations

import httpx

from . import __version__
from .analysis import AnalysisTask, PaperAnalysis, PaperAnalysisBuilder
from .models import (
    ITEM_KEY_FULLMATCH,
    EvidenceResults,
    HealthReport,
    ItemContext,
    PdfExtraction,
    ReadingCard,
    SearchResults,
)
from .pdf import PdfExtractionError, PdfExtractor, PdfFileError
from .pdf_geometry import PdfQuoteLocator, QuoteLocation
from .reading import ReadingCardBuilder
from .retrieval import EvidenceRetriever
from .zotero import AttachmentLocationError, ZoteroLocalClient

_PDF_PRIORITY = {'imported_file': 0, 'imported_url': 0, 'linked_file': 1}


class NoMatchingPdf(ValueError):
    """The item has no PDF matching the requested attachment."""


class NoReadablePdf(PdfExtractionError):
    """All candidates failed. Only validated keys and safe reasons are included."""

    def __init__(self, failures: list[str]) -> None:
        self.details = ', '.join(failures)
        super().__init__(f'No readable local PDF attachment. {self.details}')


class ResearchService:
    """Coordinate Zotero Local API and PDF evidence extraction."""

    def __init__(
        self,
        *,
        zotero: ZoteroLocalClient,
        pdf_extractor: PdfExtractor | None = None,
        evidence_retriever: EvidenceRetriever | None = None,
    ) -> None:
        self._zotero = zotero
        self._pdf_extractor = pdf_extractor or PdfExtractor()
        self._evidence_retriever = evidence_retriever or EvidenceRetriever()

    def close(self) -> None:
        self._zotero.close()

    def parser_status(self) -> dict[str, str | None]:
        return {'fast': 'pymupdf', 'heavy': self._pdf_extractor.heavy_parser_name}

    def health_check(self) -> HealthReport:
        zotero_status = self._zotero.health()
        healthy = zotero_status.reachable and zotero_status.read_supported
        return HealthReport(
            status='ok' if healthy else 'degraded',
            service_version=__version__,
            zotero=zotero_status,
        )

    def search_items(self, query: str, *, limit: int = 20) -> SearchResults:
        return self._zotero.search_items(query, limit=limit)

    def get_item_context(self, item_key: str) -> ItemContext:
        return self._zotero.get_item_context(item_key)

    def extract_pdf(
        self,
        attachment_key: str,
        *,
        allow_heavy_fallback: bool = False,
        force_heavy: bool = False,
    ) -> PdfExtraction:
        path = self._zotero.get_attachment_path(attachment_key)
        return self._pdf_extractor.extract(
            path,
            attachment_key=attachment_key,
            allow_heavy_fallback=allow_heavy_fallback,
            force_heavy=force_heavy,
        )

    def retrieve_evidence(
        self,
        attachment_key: str,
        query: str,
        *,
        top_k: int = 5,
        allow_heavy_fallback: bool = False,
        force_heavy: bool = False,
    ) -> EvidenceResults:
        extraction = self.extract_pdf(
            attachment_key,
            allow_heavy_fallback=allow_heavy_fallback,
            force_heavy=force_heavy,
        )
        return self._evidence_retriever.retrieve(extraction, query, top_k=top_k)

    def _extract_item_pdf(
        self,
        context: ItemContext,
        attachment_key: str | None,
        *,
        allow_heavy_fallback: bool,
        force_heavy: bool,
    ) -> PdfExtraction:
        candidates = [
            entry
            for entry in context.attachments
            if entry.content_type.casefold() == 'application/pdf'
            and (attachment_key is None or entry.key == attachment_key)
        ]
        if not candidates:
            raise NoMatchingPdf('This item has no matching local PDF attachment')
        if attachment_key is not None:
            if candidates[0].link_mode.casefold() == 'linked_url':
                raise AttachmentLocationError('The selected PDF is a web link without a local file')
            extraction = self.extract_pdf(
                attachment_key,
                allow_heavy_fallback=allow_heavy_fallback,
                force_heavy=force_heavy,
            )
            if not extraction.quality.text_characters:
                raise NoReadablePdf([f'{attachment_key} (no extracted text)'])
            return extraction

        # Stored files include imported URLs. Unknown modes still go through
        # Zotero's local path validation, after the known local candidates.
        candidates.sort(key=lambda entry: _PDF_PRIORITY.get(entry.link_mode.casefold(), 2))
        failures: list[str] = []
        for candidate in candidates:
            key = candidate.key
            if not ITEM_KEY_FULLMATCH.fullmatch(key):
                failures.append('invalid attachment key')
                continue
            if candidate.link_mode.casefold() == 'linked_url':
                failures.append(f'{key} (linked_url)')
                continue
            try:
                extraction = self.extract_pdf(
                    key,
                    allow_heavy_fallback=allow_heavy_fallback,
                    force_heavy=force_heavy,
                )
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                if status not in (400, 404, 410):
                    raise
                failures.append(f'{key} (HTTP {status})')
            except AttachmentLocationError:
                failures.append(f'{key} (invalid local path)')
            except PdfFileError as exc:
                failures.append(f'{key} ({exc})')
            except PdfExtractionError:
                # Optional OCR can fail on a scan while another PDF is readable
                # without it. Never expose parser output or retry a forced parser.
                if force_heavy:
                    raise
                failures.append(f'{key} (PDF extraction failed, check local parser)')
            else:
                if extraction.quality.text_characters:
                    return extraction
                failures.append(f'{key} (no extracted text)')
        raise NoReadablePdf(failures)

    def generate_reading_card(
        self,
        item_key: str,
        *,
        attachment_key: str | None = None,
        allow_heavy_fallback: bool = False,
        force_heavy: bool = False,
    ) -> ReadingCard:
        context = self.get_item_context(item_key)
        extraction = self._extract_item_pdf(
            context,
            attachment_key,
            allow_heavy_fallback=allow_heavy_fallback,
            force_heavy=force_heavy,
        )
        return ReadingCardBuilder(
            retriever=self._evidence_retriever,
            model=None,
        ).build(item=context.item, extraction=extraction)

    def analyze_paper(
        self,
        item_key: str,
        *,
        attachment_key: str | None = None,
        mode: AnalysisTask = 'reading',
        question: str = '',
        selected_text: str = '',
        selection_page: int | None = None,
        allow_heavy_fallback: bool = False,
        force_heavy: bool = False,
    ) -> PaperAnalysis:
        context = self.get_item_context(item_key)
        extraction = self._extract_item_pdf(
            context,
            attachment_key,
            allow_heavy_fallback=allow_heavy_fallback,
            force_heavy=force_heavy,
        )
        return PaperAnalysisBuilder(
            retriever=self._evidence_retriever,
            model=None,
        ).build(
            item=context.item,
            extraction=extraction,
            task=mode,
            question=question,
            selected_text=selected_text,
            selection_page=selection_page,
        )

    def locate_quote(self, attachment_key: str, *, page: int, quote: str) -> QuoteLocation:
        path = self._zotero.get_attachment_path(attachment_key)
        return PdfQuoteLocator().locate(path, page=page, quote=quote)
