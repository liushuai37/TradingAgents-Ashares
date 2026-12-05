"""Stock codes and their exchange calendars in the shared market service."""
import re

SYMBOL = r"^(?:[0-9]{6}\.(?:SH|SZ|BJ)|T[0-9]{6}\.SH)$"
EXCHANGES = {"SH": "SSE", "SZ": "SZSE", "BJ": "BSE"}


def exchange_for(symbol):
    if not isinstance(symbol, str) or not re.fullmatch(SYMBOL, symbol):
        raise ValueError("invalid A-share symbol")
    return EXCHANGES[symbol[-2:]]
