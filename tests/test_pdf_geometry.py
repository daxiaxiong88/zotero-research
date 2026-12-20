from __future__ import annotations

from pathlib import Path

import pymupdf as fitz
import pytest

from zotero_research_mcp.pdf_geometry import PdfQuoteLocator, _sort_index


def _save_two_line_pdf(path: Path, *, crop: bool = False, rotation: int = 0) -> None:
    document = fitz.open()
    page = document.new_page(width=600, height=800)
    page.insert_text((72, 100), "First line for exact geometry.", fontsize=11)
    page.insert_text((72, 120), "Second line contains a unique quote.", fontsize=11)
    if crop:
        page.set_cropbox(fitz.Rect(50, 30, 550, 700))
    if rotation:
        page.set_rotation(rotation)
    document.save(path)
    document.close()


def test_locator_returns_unique_multiline_native_pdf_rects(tmp_path: Path) -> None:
    pdf_path = tmp_path / "two-lines.pdf"
    _save_two_line_pdf(pdf_path)

    location = PdfQuoteLocator().locate(
        pdf_path,
        page=1,
        quote="First line for exact geometry. Second line contains a unique quote.",
    )

    assert location.status == "exact"
    assert location.page == 1
    assert location.page_label == "1"
    assert len(location.rects) == 2
    assert location.rects[0][0] == pytest.approx(72.0)
    assert location.rects[0][1] > 650.0
    assert location.rects[0][1] > location.rects[1][1]
    assert location.rects[0][3] > location.rects[0][1]
    assert location.sort_index == "00000|000000|00088"


@pytest.mark.parametrize(
    ("page", "quote", "reason"),
    [(True, "First line", "page"), (1, " \x00 ", "quote")],
)
def test_invalid_quote_requests_are_rejected_before_reading_the_file(
    tmp_path: Path, page: int, quote: str, reason: str
) -> None:
    result = PdfQuoteLocator().locate(tmp_path / "missing.pdf", page=page, quote=quote)
    assert result.status == "unsupported"
    assert result.reason.startswith(reason)


@pytest.mark.parametrize(
    ("page_index", "offset", "top"),
    [(100000, 0, 0), (0, 1000000, 0), (0, 0, 100000)],
)
def test_sort_index_refuses_positions_that_cannot_fit_zotero_fields(
    page_index: int, offset: int, top: int
) -> None:
    assert _sort_index(
        page_index=page_index, offset=offset, rects=[[0, 0, 1, 1]], page_top=top + 1
    ) is None


def test_locator_uses_asymmetric_crop_box_for_native_coordinates(tmp_path: Path) -> None:
    pdf_path = tmp_path / "asymmetric-crop.pdf"
    _save_two_line_pdf(pdf_path, crop=True)

    location = PdfQuoteLocator().locate(
        pdf_path,
        page=1,
        quote="First line for exact geometry.",
    )

    assert location.status == "exact"
    assert location.rects[0][0] == pytest.approx(72.0)
    assert location.rects[0][1] == pytest.approx(696.711, abs=0.02)
    assert location.rects[0][3] == pytest.approx(711.825, abs=0.02)


def test_empty_normalized_words_do_not_shift_quote_geometry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pdf = tmp_path / "words.pdf"
    _save_two_line_pdf(pdf)
    words = [
        (10, 100, 20, 110, "prefix", 0, 0, 0),
        (25, 100, 35, 110, "\x00", 0, 0, 1),
        (40, 100, 70, 110, "next", 0, 0, 2),
        (75, 100, 80, 110, " \x00 ", 0, 0, 3),
        (85, 100, 110, 110, "word", 0, 0, 4),
    ]
    monkeypatch.setattr(fitz.Page, "get_text", lambda *args, **kwargs: words)
    result = PdfQuoteLocator().locate(pdf, page=1, quote="next word")
    assert result.status == "exact"
    assert result.rects == [[40, 690, 110, 700]]
    assert result.sort_index == "00000|000007|00100"


def test_locator_uses_unrotated_transform_for_asymmetric_crop_and_rotation(
    tmp_path: Path,
) -> None:
    pdf_path = tmp_path / "cropped-rotated.pdf"
    _save_two_line_pdf(pdf_path, crop=True, rotation=90)

    location = PdfQuoteLocator().locate(
        pdf_path,
        page=1,
        quote="First line for exact geometry.",
    )

    assert location.status == "exact"
    assert location.rects[0][0] == pytest.approx(72.0)
    # The y coordinate is in bottom-left PDF user space, not PyMuPDF's
    # top-left extraction space.  Both crop margins are asymmetric, and the
    # page rotation does not swap the unrotated PDF coordinates.
    assert location.rects[0][1] == pytest.approx(696.711, abs=0.02)
    assert location.rects[0][3] == pytest.approx(711.825, abs=0.02)


def test_locator_supports_nonzero_media_box_origin(tmp_path: Path) -> None:
    pdf_path = tmp_path / "nonzero-media-box.pdf"
    document = fitz.open()
    page = document.new_page(width=600, height=800)
    page.set_mediabox(fitz.Rect(100, 200, 700, 1000))
    page.insert_text((72, 100), "Nonzero media box coordinate.", fontsize=11)
    document.save(pdf_path)
    document.close()

    location = PdfQuoteLocator().locate(
        pdf_path,
        page=1,
        quote="Nonzero media box coordinate.",
    )

    assert location.status == "exact"
    assert location.rects[0][0] == pytest.approx(172.0)
    assert location.rects[0][1] == pytest.approx(896.711, abs=0.02)
    assert location.rects[0][3] == pytest.approx(911.825, abs=0.02)


def test_locator_refuses_duplicate_exact_matches(tmp_path: Path) -> None:
    pdf_path = tmp_path / "duplicate.pdf"
    document = fitz.open()
    page = document.new_page()
    page.insert_text((72, 100), "Repeated phrase appears here.", fontsize=11)
    page.insert_text((72, 140), "Repeated phrase appears here.", fontsize=11)
    document.save(pdf_path)
    document.close()

    location = PdfQuoteLocator().locate(pdf_path, page=1, quote="Repeated phrase appears here.")

    assert location.status == "ambiguous"
    assert location.rects == []
    assert "2 exact matches" in location.reason


def test_locator_distinguishes_not_found_from_unsupported_page(tmp_path: Path) -> None:
    pdf_path = tmp_path / "blank.pdf"
    document = fitz.open()
    document.new_page()
    document.save(pdf_path)
    document.close()

    not_found_pdf = tmp_path / "text.pdf"
    _save_two_line_pdf(not_found_pdf)
    not_found = PdfQuoteLocator().locate(not_found_pdf, page=1, quote="not present")
    unsupported = PdfQuoteLocator().locate(pdf_path, page=1, quote="not present")

    assert not_found.status == "not_found"
    assert unsupported.status == "unsupported"
    assert unsupported.rects == []


def test_locator_read_failure_does_not_disclose_path_or_exception_body(tmp_path: Path) -> None:
    pdf_path = tmp_path / "private-fixture.pdf"
    pdf_path.write_bytes(b"synthetic corrupt document")
    result = PdfQuoteLocator().locate(pdf_path, page=1, quote="Known quote")
    assert result.status == "unsupported"
    assert str(tmp_path) not in result.model_dump_json()
    assert tmp_path.name not in result.reason
    assert "private-fixture.pdf" not in result.reason


def test_locator_path_failure_does_not_disclose_exception_body(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unavailable(_path: Path) -> Path:
        raise OSError(r"SECRET C:\private\unpublished.pdf")

    with monkeypatch.context() as context:
        context.setattr(Path, "resolve", unavailable)
        result = PdfQuoteLocator().locate(tmp_path / "paper.pdf", page=1, quote="Known quote")
    assert result.status == "unsupported"
    assert "SECRET" not in result.model_dump_json()
    assert "private" not in result.model_dump_json()
