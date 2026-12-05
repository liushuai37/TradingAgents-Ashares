"""Extract bounded, attributable context from the persisted CLI report format."""


def _part_lines(parts):
    for part in parts:
        if not isinstance(part, dict):
            continue
        kind = part.get("kind")
        if kind in ("paragraph", "heading"):
            yield "".join(run["text"] for run in part.get("runs", [])
                          if isinstance(run, dict) and isinstance(run.get("text"), str))
        elif kind == "code" and isinstance(part.get("text"), str):
            yield part["text"]
        elif kind == "quote":
            yield from _part_lines(part.get("parts", []))
        elif kind == "list":
            for item in part.get("items", []):
                yield from _part_lines(item)
        elif kind == "table":
            for row in [part.get("header", []), *part.get("rows", [])]:
                if isinstance(row, list):
                    yield " | ".join(cell for cell in row if isinstance(cell, str))


def report_excerpt(report, limit=2000):
    if not isinstance(report, dict):
        return ""
    lines = []
    remaining = limit
    for text in _part_lines(report.get("parts") or []):
        text = text.strip()
        if text:
            lines.append(text[:remaining])
            remaining -= len(lines[-1]) + 1
            if remaining <= 0:
                break
    return "\n".join(lines)
