"""Single request on stdin from the local research worker, one JSON response on stdout."""
from datetime import date
import json
import sys

from .projection import method_result
from .snapshot import daily_snapshot


def main():
    request = json.load(sys.stdin)
    result = method_result(daily_snapshot(request["series"], date.fromisoformat(request["asOf"])))
    json.dump(result, sys.stdout, allow_nan=False, separators=(",", ":"))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError) as exc:
        print(f"缠论行情核对失败：{exc}", file=sys.stderr)
        sys.exit(2)
