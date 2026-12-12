"""The Help page: the README shown as a web page (a small converter for the Markdown the README uses:
headings, paragraphs, nested lists, tables, code blocks, `code`, **bold**, *italic* and links)."""
from __future__ import annotations

import html
import re

from .config import ROOT, VERSION

YOUTUBE = "https://www.youtube.com/@strix.systems"


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9 -]", "", text.lower()).strip().replace(" ", "-")


def _inline(text: str) -> str:
    codes: list[str] = []

    def keep(m: re.Match) -> str:
        codes.append(f"<code>{html.escape(m.group(1))}</code>")
        return f"\x00{len(codes) - 1}\x00"

    t = re.sub(r"`([^`]+)`", keep, text)
    t = html.escape(t, quote=False)

    def link(m: re.Match) -> str:
        label, url = m.group(1), m.group(2)
        ext = url.startswith("http")
        attrs = ' target="_blank" rel="noopener"' if ext else ""
        return f'<a href="{html.escape(url)}"{attrs}>{label}</a>'

    t = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", link, t)
    t = re.sub(r"\*\*([^*]+)\*\*", r"<b>\1</b>", t)
    t = re.sub(r"(?<![*\w])\*([^*\s][^*]*)\*(?!\*)", r"<i>\1</i>", t)
    t = re.sub(r"(?<![\"'>=/])\b(https?://[^\s<)*]+[^\s<).,*])", r'<a href="\1" target="_blank" rel="noopener">\1</a>', t)
    return re.sub(r"\x00(\d+)\x00", lambda m: codes[int(m.group(1))], t)


def markdown(md: str) -> str:
    out: list[str] = []
    lines = md.splitlines()
    para: list[str] = []
    stack: list[tuple[int, str]] = []   # open lists: (indent, "ul" | "ol")
    item: list[str] | None = None       # text of the list item being read

    def flush_para():
        if para:
            out.append(f"<p>{_inline(' '.join(para))}</p>")
            para.clear()

    def flush_item():
        nonlocal item
        if item is not None:
            out.append(_inline(" ".join(item)))
            item = None

    def close_lists(to_indent: int = -1):
        flush_item()
        while stack and stack[-1][0] > to_indent:
            out.append(f"</li></{stack.pop()[1]}>")

    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("```"):
            flush_para(); close_lists()
            j = i + 1
            code = []
            while j < len(lines) and not lines[j].startswith("```"):
                code.append(lines[j])
                j += 1
            out.append(f"<pre><code>{html.escape(chr(10).join(code))}</code></pre>")
            i = j + 1
            continue
        if re.match(r"^<img\s[^>]*>\s*$", line.strip()):
            # (the README's own picture: the owl, served by the app)
            flush_para(); close_lists()
            out.append(line.strip().replace('src="frontend/public/', 'src="./').replace('align="right"', 'style="float:right;margin:8px 0 8px 16px;border-radius:50%"'))
            i += 1
            continue
        h = re.match(r"^(#{1,4})\s+(.*)$", line)
        if h:
            flush_para(); close_lists()
            n, text = len(h.group(1)), h.group(2).strip()
            out.append(f'<h{n} id="{_slug(text)}">{_inline(text)}</h{n}>')
            i += 1
            continue
        if line.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[\s:|-]+\|$", lines[i + 1].strip()):
            flush_para(); close_lists()
            cells = lambda l: [c.strip() for c in l.strip().strip("|").split("|")]
            rows = [f"<tr>{''.join(f'<th>{_inline(c)}</th>' for c in cells(line))}</tr>"]
            j = i + 2
            while j < len(lines) and lines[j].startswith("|"):
                rows.append(f"<tr>{''.join(f'<td>{_inline(c)}</td>' for c in cells(lines[j]))}</tr>")
                j += 1
            out.append(f"<table>{''.join(rows)}</table>")
            i = j
            continue
        li = re.match(r"^(\s*)([-*]|\d+\.)\s+(.*)$", line)
        if li:
            flush_para()
            indent, kind, text = len(li.group(1)), ("ol" if li.group(2)[0].isdigit() else "ul"), li.group(3)
            flush_item()
            while stack and stack[-1][0] > indent:
                out.append(f"</li></{stack.pop()[1]}>")
            if stack and stack[-1][0] == indent:
                out.append("</li><li>")
            else:
                out.append(f"<{kind}><li>")
                stack.append((indent, kind))
            item = [text]
            i += 1
            continue
        if not line.strip():
            flush_para()
            if stack and not (i + 1 < len(lines) and re.match(r"^\s*([-*]|\d+\.)\s+", lines[i + 1])):
                close_lists()
            i += 1
            continue
        if item is not None and line.startswith(" "):
            item.append(line.strip())   # the list item goes on
            i += 1
            continue
        close_lists()
        para.append(line.strip())
        i += 1
    flush_para(); close_lists()
    return "\n".join(out)


def page() -> str:
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    body = markdown(readme)
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="./strix-mark.svg"><title>StrixCharts help</title>
<style>
:root {{ color-scheme: dark; }}
body {{ margin: 0; background: #0b0e13; color: #c9d1d9; font: 15px/1.6 Inter, "Segoe UI", system-ui, sans-serif; }}
header {{ display: flex; align-items: center; gap: 10px; padding: 12px 24px; background: #11151c; border-bottom: 1px solid #222a35; }}
header img {{ width: 28px; height: 28px; }} header b {{ font-size: 17px; color: #e6edf3; }}
header .sp {{ flex: 1; }} header a {{ color: #ffd314; text-decoration: none; font-weight: 600; }}
main {{ max-width: 920px; margin: 0 auto; padding: 8px 24px 60px; }}
h1, h2, h3 {{ color: #e6edf3; line-height: 1.25; }} h1 {{ font-size: 30px; }}
h2 {{ margin-top: 36px; padding-bottom: 6px; border-bottom: 1px solid #222a35; }}
a {{ color: #ffd314; }} b {{ color: #e6edf3; }}
code {{ background: #161b23; border: 1px solid #222a35; border-radius: 4px; padding: 0 4px; font-size: 13px; }}
pre {{ background: #161b23; border: 1px solid #222a35; border-radius: 8px; padding: 12px 14px; overflow: auto; }}
pre code {{ border: none; padding: 0; }}
table {{ border-collapse: collapse; margin: 12px 0; }} th, td {{ border: 1px solid #222a35; padding: 6px 10px; text-align: left; vertical-align: top; }}
th {{ background: #161b23; color: #e6edf3; }} li {{ margin: 3px 0; }}
</style></head><body>
<header><img src="./strix-mark.svg" alt=""><b>StrixCharts</b><span>{html.escape(VERSION)} · help</span><span class="sp"></span>
<a href="{YOUTUBE}" target="_blank" rel="noopener">&#9654;&#xFE0E; YouTube: @strix.systems</a></header>
<main>{body}</main></body></html>"""
