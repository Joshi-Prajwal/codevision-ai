"""A report as a PDF, in pure Python (reportlab): no browser, no external program.

Text is drawn from the stored report only. Everything goes through `clean`: secrets are masked again, control characters are
dropped, and a character the font has no glyph for becomes `?` rather than a missing-glyph box (so any source-code character
is safe to pass in). The body font is Bitstream Vera, which ships inside reportlab (Latin-1 and Latin Extended-A, common
punctuation); code and paths use the built-in Courier (Windows-1252). Proof-of-concept text is never included."""

import io
import re
from datetime import datetime
from pathlib import Path
from xml.sax.saxutils import escape

import reportlab
from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from app import clone

_FONTS = Path(reportlab.__file__).resolve().parent / "fonts"
for _name, _file in (("CVSans", "Vera.ttf"), ("CVSans-Bold", "VeraBd.ttf"), ("CVSans-Italic", "VeraIt.ttf"), ("CVSans-BoldItalic", "VeraBI.ttf")):
    if _name not in pdfmetrics.getRegisteredFontNames():
        pdfmetrics.registerFont(TTFont(_name, str(_FONTS / _file)))
pdfmetrics.registerFontFamily("CVSans", normal="CVSans", bold="CVSans-Bold", italic="CVSans-Italic", boldItalic="CVSans-BoldItalic")
_GLYPHS = set(pdfmetrics.getFont("CVSans").face.charToGlyph)
SIMPLE = {"→": "->", "←": "<-", "⇒": "=>", "✓": "ok", "✔": "ok", "✗": "x", "✘": "x", "•": "*", "−": "-", "…": "...", " ": " ", "​": "", "﻿": ""}
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

INK, MUTED, RULE, ACCENT = colors.HexColor("#1b1f24"), colors.HexColor("#5b6470"), colors.HexColor("#d5d9de"), colors.HexColor("#2f6fed")
SEVERITY_COLOR = {"critical": "#b42318", "high": "#d4570f", "medium": "#a8780a", "low": "#2f6fed", "info": "#5b6470"}
SEVERITY_LABEL = {"critical": "Critical", "high": "High", "medium": "Medium", "low": "Low", "info": "Info"}
TIER_LABEL = {"deterministic": "Deterministic", "ai_suggestion": "AI suggestion", "validated": "Validated"}
ENGINE_LABEL = {"review": "Code review", "security": "Security engine"}
FIX_LABEL = {"suggested": "Suggested", "prOpened": "PR opened", "merged": "Merged", "reverted": "Reverted", "closed": "Closed", "discarded": "Discarded"}
STATUS_LABEL = {"suggested": "Suggested", "approved": "Approved", "pr_opened": "PR opened", "merged": "Merged", "closed": "Closed", "reverted": "Reverted", "discarded": "Discarded"}


def clean(value, mono: bool = False) -> str:
    """Text safe to draw: masked, no control characters, only characters the font can show."""
    text = clone.mask_secrets("" if value is None else str(value))
    text = _CONTROL.sub("", text)
    out = []
    for ch in text:
        ch = SIMPLE.get(ch, ch)
        for c in ch:
            if c in "\n\t" or (not mono and (ord(c) in _GLYPHS)):
                out.append(c)
            elif mono:
                try:
                    c.encode("cp1252")
                    out.append(c)
                except UnicodeEncodeError:
                    out.append("?")
            else:
                out.append("?")
    return "".join(out)


def p(value, style: ParagraphStyle, mono: bool = False) -> Paragraph:
    return Paragraph(escape(clean(value, mono)).replace("\n", "<br/>"), style)


def when(iso: str | None) -> str:
    if not iso:
        return "unknown"
    try:
        return datetime.fromisoformat(iso).strftime("%Y-%m-%d %H:%M UTC")
    except ValueError:
        return clean(iso)


def duration(sec) -> str:
    if sec is None:
        return "unknown"
    return f"{sec // 60}m {sec % 60}s" if sec >= 60 else f"{sec}s"


def _styles() -> dict[str, ParagraphStyle]:
    base = ParagraphStyle("base", fontName="CVSans", fontSize=9, leading=12.5, textColor=INK, alignment=TA_LEFT)
    return {
        "body": base,
        "small": ParagraphStyle("small", parent=base, fontSize=8, leading=10.5, textColor=MUTED),
        "title": ParagraphStyle("title", parent=base, fontName="CVSans-Bold", fontSize=20, leading=24, spaceAfter=2),
        "repo": ParagraphStyle("repo", parent=base, fontName="Courier-Bold", fontSize=12, leading=15),
        "h2": ParagraphStyle("h2", parent=base, fontName="CVSans-Bold", fontSize=11.5, leading=15, spaceBefore=12, spaceAfter=4),
        "cell": ParagraphStyle("cell", parent=base, fontSize=8.5, leading=11),
        "cellb": ParagraphStyle("cellb", parent=base, fontName="CVSans-Bold", fontSize=8.5, leading=11),
        "mono": ParagraphStyle("mono", parent=base, fontName="Courier", fontSize=8, leading=10.5),
        "score": ParagraphStyle("score", parent=base, fontName="CVSans-Bold", fontSize=34, leading=38),
    }


def _table(rows: list[list], widths: list[float], header: bool = True, zebra: bool = True) -> Table:
    t = Table(rows, colWidths=widths, repeatRows=1 if header else 0, hAlign="LEFT")
    style = [
        ("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 4), ("RIGHTPADDING", (0, 0), (-1, -1), 4),
        ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3), ("LINEBELOW", (0, 0), (-1, -1), 0.25, RULE),
    ]
    if header:
        style += [("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#eef1f5")), ("LINEBELOW", (0, 0), (-1, 0), 0.6, MUTED)]
    if zebra:
        style += [("ROWBACKGROUNDS", (0, 1 if header else 0), (-1, -1), [colors.white, colors.HexColor("#f8f9fb")])]
    t.setStyle(TableStyle(style))
    return t


def render(report: dict) -> bytes:
    """The PDF bytes of a stored report."""
    st = _styles()
    h = report["header"]
    width = A4[0] - 36 * mm
    story: list = [p("CodeVision.ai review report", st["title"]), p(f"{h['repo']}", st["repo"]), Spacer(1, 3)]

    # Header facts
    ran = ", ".join(ENGINE_LABEL[e] for e in h["engines"]["ran"]) or ("none (rules only)" if h.get("analysis") == "Rules only" else "none")
    outcomes = "; ".join(f"{ENGINE_LABEL[n]}: {o['status']}" for n, o in h["engines"]["outcomes"].items())
    facts = [
        ["Branch / commit", f"{h['branch']} @ {h['commit'] or 'unknown'}"], ["Scanned", when(h["scannedAt"])], ["Scan status", h["status"]],
        ["Engines that ran", ran], ["Engine outcomes", outcomes or "n/a"], ["Started by", h["trigger"]],
    ]
    if h.get("mode"):
        facts.append(["Scan mode", h["mode"]])

    facts.append(["Report generated", when(report["generatedAt"])])
    story.append(_table([[p(k, st["cellb"]), p(v, st["cell"])] for k, v in facts], [34 * mm, width - 34 * mm], header=False, zebra=False))

    # Health
    story.append(p("Health score", st["h2"]))
    health = report["health"]
    if health:
        band = f"{health['label']} ({health['score']} / 100)"
        basis = health.get("basis") or "Computed from the open findings of this scan (formula in the technical documentation)."
        story.append(_table([[p(str(health["score"]), st["score"]), [p(band, st["cellb"]), p(basis, st["small"])]]], [32 * mm, width - 32 * mm], header=False, zebra=False))
    else:
        story.append(p(report["healthNote"] or "No health score for this scan.", st["body"]))

    # Counts
    counts = report["counts"]
    story.append(p("Open findings", st["h2"]))
    if counts["severity"] is None:
        story.append(p("No engine produced results in this scan, so there are no counts. This is not a clean result.", st["body"]))
    else:
        sev = counts["severity"]
        story.append(_table([[p(SEVERITY_LABEL[s], st["cellb"]) for s in sev] + [p("Total", st["cellb"])], [p(str(sev[s]), st["cell"]) for s in sev] + [p(str(counts["open"]), st["cellb"])]], [width / 6] * 6))
        story.append(Spacer(1, 4))
        eng = counts["engine"]
        tier = counts["tier"]
        story.append(_table(
            [[p("By engine", st["cellb"]), p("", st["cell"]), p("By evidence tier", st["cellb"]), p("", st["cell"])]]
            + [[p(ENGINE_LABEL.get(e, e), st["cell"]), p(str(n), st["cell"]), p(TIER_LABEL[t], st["cell"]), p(str(tier[t]), st["cell"])] for (e, n), t in zip(list(eng.items()) + [("", "")] * 3, list(tier))],
            [width * 0.3, width * 0.2, width * 0.3, width * 0.2],
        ))
    if report.get("baseline"):
        b = report["baseline"]
        sev = b["severity"]
        story.append(Spacer(1, 4))
        story.append(p(f"New since the baseline (set {when(b.get('setAt'))}, commit {b.get('commit') or 'unknown'}, {b['count']} known findings): {b['newSinceBaseline']} open — " + ", ".join(f"{sev[s]} {SEVERITY_LABEL[s].lower()}" for s in SEVERITY_LABEL if sev[s]) if b["newSinceBaseline"] else f"New since the baseline (set {when(b.get('setAt'))}): none. Every open finding was already known.", st["body"]))
    other = report["other"]
    story.append(Spacer(1, 4))
    story.append(p(f"Resolved (confirmed by a re-check): {other['resolved']}. Dismissed: {other['dismissed']}. Marked fixed: {other['fixed']}. Reopened (Resolved earlier, reported again): {other['reopened']}. None of these count in the open findings above.", st["small"]))
    if report.get("ignored"):
        story.append(p("Ignored findings and why", st["h2"]))
        rows = [[p("Finding", st["cellb"]), p("Where", st["cellb"]), p("Reason", st["cellb"])]]
        for f in report["ignored"]:
            why = (f["reason"] or "ignore").replace("_", " ").capitalize() + (f": {f['note']}" if f.get("note") else "")
            rows.append([p(f"{SEVERITY_LABEL[f['severity']]} · {f['title']}", st["cell"]), p(f"{f['file']}:{f['line']}", st["mono"], mono=True), p(why, st["cell"])])
        story.append(_table(rows, [width * 0.4, width * 0.25, width * 0.35]))

    # Top files
    if report["topFiles"]:
        story.append(p("Files with the most findings", st["h2"]))
        rows = [[p("File", st["cellb"]), p("Findings", st["cellb"]), p("Critical / High / Medium / Low / Info", st["cellb"]), p("Risk", st["cellb"])]]
        for f in report["topFiles"]:
            c = f["counts"]
            rows.append([p(f["path"], st["mono"], mono=True), p(str(f["total"]), st["cell"]), p(" / ".join(str(c[s]) for s in SEVERITY_LABEL), st["cell"]), p(f"{f['risk']}", st["cell"])])
        story.append(_table(rows, [width * 0.5, width * 0.12, width * 0.28, width * 0.1]))

    # Fix activity
    fx = report["fixes"]
    story.append(p("Fix activity", st["h2"]))
    story.append(_table([[p(label, st["cellb"]) for label in FIX_LABEL.values()], [p(str(fx[k]), st["cell"]) for k in FIX_LABEL]], [width / 6] * 6))
    if fx.get("revertOpen"):
        story.append(p(f"{fx['revertOpen']} merged fix{'es have' if fx['revertOpen'] != 1 else ' has'} an open revert pull request: not reverted until GitHub confirms it was merged.", st["small"]))
    if fx["items"]:
        rows = [[p("Finding", st["cellb"]), p("File", st["cellb"]), p("Status", st["cellb"]), p("Pull request", st["cellb"])]]
        for x in fx["items"][:30]:
            pr = f"#{x['prNumber']}" if x.get("prNumber") else "none"
            if x.get("revertPrNumber"):
                pr += f" (revert #{x['revertPrNumber']})"
            rows.append([p(x["title"], st["cell"]), p(x["file"], st["mono"], mono=True), p(STATUS_LABEL.get(x["status"], x["status"]), st["cell"]), p(pr, st["cell"])])
        story.append(_table(rows, [width * 0.4, width * 0.28, width * 0.16, width * 0.16]))

    # Timings
    t = report["timings"]
    story.append(p("Timings", st["h2"]))
    parts = [f"total {duration(t['totalSec'])}", f"waited in the queue {duration(t['waitedSec'])}"] + [f"{ENGINE_LABEL[n]} {duration(int(sec))}" for n, sec in t["stages"].items()]
    story.append(p(" · ".join(parts), st["body"]))

    # Not reviewed
    nr = report["notReviewed"]
    story.append(p("Not reviewed", st["h2"]))
    if nr["complete"]:
        story.append(p("Every stage finished and every selected file was reviewed.", st["body"]))
    for item in nr["items"]:
        names = ", ".join(item["files"][:12]) + (f" and {len(item['files']) - 12} more" if len(item["files"]) > 12 else "")
        story.append(KeepTogether([p(f"{item['label']}: {item['count']}", st["cellb"]), p(names, st["mono"], mono=True) if names else Spacer(1, 1)]))
    for stage in nr["stages"]:
        story.append(p(f"{stage['label']}: {stage['status']}" + (f" — {stage['message']}" if stage.get("message") else ""), st["body"]))
    if r := report.get("rules"):
        story.append(p(f"Deterministic rules ran over {r['files']} files and added {r['findings']} findings{f", and confirmed {r['corroborated']} found by an engine (counted once)" if r.get('corroborated') else ""}. They cover only {r['rules']} common patterns, so no hit is not a clean result.", st["body"]))

    # Findings
    story.append(p("Open findings in detail", st["h2"]))
    if report["findings"]:
        rows = [[p("Severity", st["cellb"]), p("Engine", st["cellb"]), p("Evidence", st["cellb"]), p("Location", st["cellb"]), p("Finding", st["cellb"])]]
        for f in report["findings"]:
            rows.append([
                Paragraph(f'<font color="{SEVERITY_COLOR[f["severity"]]}"><b>{SEVERITY_LABEL[f["severity"]]}</b></font>', st["cell"]), p(ENGINE_LABEL.get(f["engine"], f["engine"]), st["cell"]),
                p(TIER_LABEL[f["tier"]], st["cell"]), p(f"{f['file']}:{f['line']}", st["mono"], mono=True),
                p(f["title"] + ("  · Also matched by rule " + ", ".join(f["corroboratedBy"]) if f.get("corroboratedBy") else ""), st["cell"]),
            ])
        story.append(_table(rows, [width * 0.1, width * 0.12, width * 0.14, width * 0.33, width * 0.31]))
        total = counts["open"] or 0
        if total > report["findingsShown"]:
            story.append(p(f"Showing the {report['findingsShown']} most severe of {total} open findings; the full list is in the export.", st["small"]))
    else:
        story.append(p("No open findings." if counts["open"] is not None else "No findings to list: no engine produced results.", st["body"]))
    story.append(Spacer(1, 6))
    story.append(p("Secrets are masked in this report and proof-of-concept text is not reproduced. Findings marked AI suggestion are the analysis engine's opinion: verify them. Only Validated findings were proven in the sandbox.", st["small"]))

    out = io.BytesIO()

    def footer(canvas, doc):
        canvas.saveState()
        canvas.setFont("CVSans", 7.5)
        canvas.setFillColor(MUTED)
        canvas.drawString(18 * mm, 10 * mm, clean(f"CodeVision.ai · {h['repo']} · {h['commit'] or 'scan'}"))
        canvas.drawRightString(A4[0] - 18 * mm, 10 * mm, f"Page {doc.page}")
        canvas.restoreState()

    doc = SimpleDocTemplate(out, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=16 * mm, bottomMargin=18 * mm, title=clean(f"CodeVision.ai report: {h['repo']}"), author="CodeVision.ai", pageCompression=0)
    doc.build(story, onFirstPage=footer, onLaterPages=footer)
    return out.getvalue()
