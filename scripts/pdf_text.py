#!/usr/bin/env python3
"""Print the text of a PDF, page by page (for reading a report or an estimate without opening it).

    python pdf_text.py file.pdf [--max-pages 40] [--last-pages N]

--last-pages reads only the end of the PDF (a long estimate has its total on the last page).
"""
import argparse
import sys

import pdfplumber


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--max-pages", type=int, default=40)
    ap.add_argument("--last-pages", type=int, default=0)
    a = ap.parse_args()
    with pdfplumber.open(a.pdf) as pdf:
        first = max(0, len(pdf.pages) - a.last_pages) if a.last_pages else 0
        pages = pdf.pages[first:] if a.last_pages else pdf.pages[: a.max_pages]
        for i, page in enumerate(pages, first + 1):
            text = (page.extract_text() or "").strip()
            print(f"--- page {i} of {len(pdf.pages)} ---")
            print(text if text else "(no text on this page: it's a drawing or a scan)")
        if not a.last_pages and len(pdf.pages) > len(pages):
            print(f"(stopped after {len(pages)} pages)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
