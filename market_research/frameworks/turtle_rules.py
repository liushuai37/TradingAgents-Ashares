"""Long-only end-of-day Turtle research variants. Unit counts are hypothetical strategy state."""
from collections import deque
from decimal import localcontext
from functools import lru_cache
import hashlib
import json

RULE = "turtle-long-close/1"
PRESETS = {"20-10": (20, 10), "55-20": (55, 20)}
KINDS = ("turtleEntry", "turtleAdd", "turtleExit")


def parameters(variant):
    entry, exit_ = PRESETS[variant]
    return {"entryPeriod":entry, "exitPeriod":exit_, "atrPeriod":20, "addStepN":0.5, "stopN":2,
            "maxUnits":4, "direction":"long", "priceBasis":"hfq:raw*adj_factor", "confirmation":"close",
            "unitBasis":"hypothetical", "entryFilter":"allBreakouts", "pyramidPrice":"atr-ladder"}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",",":")).encode()).hexdigest()


def number(value):
    return float(value) if value is not None else None


class Position:
    def __init__(self, units=0):
        self.units = units
        self.entry = self.last = self.n = None

    def advance(self, close, prior_n, upper, lower):
        if self.units is None:
            # After an unknown quote, every possible long path converges to flat on a proven channel exit.
            if lower is not None and close < lower:
                self.units = 0
            return None
        before = self.units
        if self.units:
            protective = close <= self.last - 2 * self.n
            if protective or (lower is not None and close < lower):
                self.__init__()
                return KINDS[2], "protective_stop" if protective else "channel_exit", before
            step = self.n / 2
            while self.units < 4 and close >= self.last + step:
                self.last += step
                self.units += 1
            if self.units > before:
                return KINDS[1], "half_atr_add", before
        elif prior_n is not None and prior_n > 0 and upper is not None and close > upper:
            self.units, self.entry, self.last, self.n = 1, close, close, prior_n
            return KINDS[0], "channel_breakout", before
        return None


@lru_cache(maxsize=12)
def timeline(inputs, variant):
    p = parameters(variant)
    prior_highs = deque(maxlen=p["entryPeriod"])
    prior_lows = deque(maxlen=p["exitPeriod"])
    seed = deque(maxlen=p["atrPeriod"])
    atr = last_close = None
    last_quote_day = None
    position = Position()
    count = 0
    prefix = (RULE,inputs.meta["source"],inputs.meta["symbol"],inputs.meta["requested_start"],variant)
    by_day = {}
    with localcontext() as ctx:
        ctx.prec = 40
        for day in inputs.days:
            bar = inputs.bars.get(day)
            observations = []
            upper = max(prior_highs) if len(prior_highs) == prior_highs.maxlen else None
            lower = min(prior_lows) if len(prior_lows) == prior_lows.maxlen else None
            previous_n = atr
            if day in inputs.suspended:
                status = "suspended"
            elif bar is None or day in inputs.conflicts:
                status = "gap"
                bar = None
                atr = previous_n = last_close = upper = lower = None
                prior_highs.clear()
                prior_lows.clear()
                seed.clear()
                position = Position(None)
            else:
                count += 1
                transition = position.advance(bar.close, previous_n, upper, lower)
                if transition:
                    kind, reason, before = transition
                    observations.append({"id":digest((*prefix,day,kind)), "kind":kind, "status":"confirmed",
                                         "date":day, "price":number(bar.close), "reason":reason,
                                         "unitsBefore":before, "unitsAfter":position.units})
                true_range = bar.high - bar.low
                if last_close is not None:
                    true_range = max(true_range,abs(bar.high-last_close),abs(bar.low-last_close))
                if atr is None:
                    seed.append(true_range)
                    if len(seed) == seed.maxlen:
                        atr = sum(seed)/len(seed)
                else:
                    atr = (19*atr + true_range)/20
                last_close = bar.close
                last_quote_day = day
                prior_highs.append(bar.high)
                prior_lows.append(bar.low)
                status = "observed" if upper is not None and previous_n is not None else "warmup"
            units = position.units
            by_day[day] = {"date":day, "tradeDate":day, "status":status, "priceBasis":p["priceBasis"],
                           "counts":{"bars":count}, "lastQuoteDate":last_quote_day, "rawClose":number(bar.raw_close) if bar else None,
                           "adjustedClose":number(bar.close) if bar else None, "atr":number(atr), "priorAtr":number(previous_n),
                           "entryHigh":number(upper), "exitLow":number(lower), "units":units,
                           "entryPrice":number(position.entry), "entryAtr":number(position.n), "lastUnitPrice":number(position.last),
                           "nextAddPrice":number(position.last + position.n/2) if units and units < 4 else None,
                           "stopPrice":number(position.last - 2*position.n) if units else None, "events":observations}
    return by_day
