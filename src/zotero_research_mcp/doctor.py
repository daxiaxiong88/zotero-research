"""Read-only command-line health probe."""

from __future__ import annotations

import json
import sys

from .config import build_service


def main() -> None:
    """Print a machine-readable health report without modifying Zotero."""

    service = build_service()
    try:
        report = service.health_check()
        # JSON escapes preserve diagnostics even when stdout uses a legacy code page.
        print(json.dumps(report.model_dump(mode="json"), indent=2, ensure_ascii=True))
    finally:
        service.close()
    if report.status != "ok":
        sys.exit(1)
