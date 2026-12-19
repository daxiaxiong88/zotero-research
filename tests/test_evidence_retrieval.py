from __future__ import annotations

from pathlib import Path

import httpx
import pymupdf
import pytest

from zotero_research_mcp.models import ItemSummary, PdfExtraction, PdfPage, ReadingCard
from zotero_research_mcp.pdf import assess_pdf_quality
from zotero_research_mcp.reading import ReadingCardBuilder
from zotero_research_mcp.retrieval import EvidenceRetriever
from zotero_research_mcp.service import ResearchService
from zotero_research_mcp.zotero import ZoteroLocalClient


def _save_evidence_pdf(path: Path) -> None:
    page_texts = [
        (
            "Introduction and objective. Protein homeostasis is important for cellular health. "
            "The research question asks whether treatment improves protein folding stability. "
            "Background observations motivate a controlled experiment. " * 5
        ),
        (
            "Methods. We conducted a double-blind randomized controlled trial with 240 "
            "participants. Participants were randomly assigned to treatment or placebo and "
            "followed for twelve weeks. "
            "The primary endpoint was measured by an assessor blinded to allocation. " * 5
        ),
        (
            "Results and limitations. Treatment improved the primary endpoint by twelve percent. "
            "The confidence interval was narrow, but the single-center design limits "
            "generalizability. "
            "Long-term adverse events remain uncertain and require additional follow-up. " * 5
        ),
    ]
    document = pymupdf.open()
    for text in page_texts:
        page = document.new_page()
        page.insert_textbox(pymupdf.Rect(72, 72, 520, 740), text, fontsize=10)
    document.save(path)
    document.close()


def test_retrieve_evidence_ranks_relevant_page_and_returns_stable_citations(
    tmp_path: Path,
) -> None:
    pdf_path = tmp_path / "evidence.pdf"
    _save_evidence_pdf(pdf_path)

    def handler(request: httpx.Request) -> httpx.Response:
        headers = {"Zotero-API-Version": "3", "Zotero-Server-ID": "evidence-library"}
        if request.url.path == "/api/":
            return httpx.Response(200, headers=headers)
        assert request.url.path == "/api/users/0/items/PDFKEY23/file/view/url"
        return httpx.Response(200, headers=headers, text=pdf_path.resolve().as_uri())

    service = ResearchService(
        zotero=ZoteroLocalClient(transport=httpx.MockTransport(handler))
    )

    result = service.retrieve_evidence(
        "PDFKEY23",
        "double blind randomized controlled trial",
        top_k=2,
    )

    assert result.query == "double blind randomized controlled trial"
    assert result.attachment_key == "PDFKEY23"
    assert len(result.evidence) == 2
    assert result.evidence[0].page == 2
    assert result.evidence[0].evidence_id == "PDFKEY23:p2:c1"
    assert result.evidence[0].source == "zotero://open-pdf/library/items/PDFKEY23?page=2"
    assert "randomized controlled trial" in result.evidence[0].text.lower()
    assert result.evidence[0].score > result.evidence[1].score


def _extraction(*texts: str) -> PdfExtraction:
    pages = [PdfPage(number=i, text=text) for i, text in enumerate(texts, start=1)]
    return PdfExtraction(
        attachment_key="PDFKEY23",
        file_name="paper.pdf",
        parser="pymupdf",
        route="fast",
        page_count=len(pages),
        pages=pages,
        quality=assess_pdf_quality(pages),
        fallback_used=False,
    )


@pytest.mark.parametrize(
    ("query", "match", "unrelated"),
    [
        ("β", "测得Β值", "测得α值"),
        ("café", "Café", "caf"),
        ("cafe\u0301", "Café", "cafe"),
        ("office", "\uff4f\ufb03\x00ce", "official"),
    ],
)
def test_unicode_terms_are_searchable_without_truncated_matches(
    query: str, match: str, unrelated: str
) -> None:
    result = EvidenceRetriever().retrieve(_extraction(unrelated, match), query)
    assert [span.page for span in result.evidence] == [2]
    assert result.evidence[0].text == match.replace("\x00", "")


def test_whole_keywords_ignore_punctuation_and_match_longest_phrase_first() -> None:
    extraction = _extraction("结局待定", "研究生", "研究", "生物")
    result = EvidenceRetriever().retrieve(extraction, "结论，研究 研究生。", whole_keywords=True)
    assert {span.page for span in result.evidence} == {2, 3}


def test_punctuation_only_query_does_not_return_arbitrary_evidence() -> None:
    result = EvidenceRetriever().retrieve(_extraction("Methods..."), "？！")
    assert result.evidence == []
    assert any("searchable" in warning for warning in result.warnings)


def _reading_card(*texts: str) -> ReadingCard:
    return ReadingCardBuilder(retriever=EvidenceRetriever(), model=None).build(
        item=ItemSummary(key="PARENT23", item_type="journalArticle", title="中文论文"),
        extraction=_extraction(*texts),
    )


def test_chinese_reading_card_matches_each_section_to_its_page() -> None:
    texts = [
        "研究问题与假设。目标是探讨降雨与气温的关系。",
        "实验方法。采集样本并测量各地降雨量。",
        "主要结果与结论。南方降雨量增加。",
        "局限与不足。存在抽样偏倚。",
    ]
    card = _reading_card(*texts)
    assert [section.summary for section in card.sections] == texts
    assert [section.evidence_ids[0] for section in card.sections] == [
        f"PDFKEY23:p{page}:c1" for page in range(1, 5)
    ]
    assert not any("概览" in warning for warning in card.warnings)


def test_missing_section_uses_labelled_overview_with_real_chunk_and_physical_page() -> None:
    card = _reading_card("", "摘要。溪水汇入江河。", "实验方法。采集样本。")
    question, methods, findings, limitations = card.sections
    assert methods.summary == "实验方法。采集样本。"
    assert methods.evidence_ids[0] == "PDFKEY23:p3:c1"
    for section in (question, findings, limitations):
        assert "概览" in section.summary
        assert "溪水汇入江河" in section.summary
        assert section.evidence_ids == ["PDFKEY23:p2:c1"]
    assert any("概览" in warning for warning in card.warnings)
    assert [span.evidence_id for span in card.evidence] == ["PDFKEY23:p2:c1", "PDFKEY23:p3:c1"]
    assert card.evidence[0].source == "zotero://open-pdf/library/items/PDFKEY23?page=2"


def test_zero_keyword_hits_still_cite_text_but_empty_pages_create_no_evidence() -> None:
    card = _reading_card("  ", "溪水汇入江河。")
    assert len(card.evidence) == 1
    assert card.evidence[0].text == "溪水汇入江河。"
    assert all(section.evidence_ids == ["PDFKEY23:p2:c1"] for section in card.sections)
    assert all("概览" in section.summary for section in card.sections)

    empty = _reading_card(" ", "")
    assert not empty.evidence
    assert all(not section.evidence_ids for section in empty.sections)
    assert not any("概览" in warning for warning in empty.warnings)


def test_chinese_section_keywords_require_more_than_incidental_characters() -> None:
    # 的 in 目的 and 性 in 不确定性 must not turn this abstract into a direct hit.
    card = _reading_card("封面", "摘要。溪水的季节性变化。")
    assert all("概览" in section.summary for section in card.sections)
    assert all(section.evidence_ids == ["PDFKEY23:p2:c1"] for section in card.sections)
