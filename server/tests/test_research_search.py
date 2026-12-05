"""One archive query contract, exercised on SQLite and an isolated PostgreSQL 17 cluster."""
from contextlib import contextmanager
from datetime import date, datetime
from hashlib import sha256
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import URL, insert, update

from server import automatic_research as automatic, framework_instances as fw, research_cycles as cycles, research_materials as materials
from server.research_search import SearchInput, SourceRead, agent_read, agent_search, search_history
from server.session_portfolio_archive import read_trades
from server.portfolio import Fill, record_fill
from server.portfolio_sessions import trade_links
from server.store import Store, events, extension_evidence, research_sessions, run_checkpoints, session_runs, tasks, task_states


@contextmanager
def private_pg(directory):
    tools = Path(os.environ["RESEARCH_TEST_PG_BIN"])
    base = Path(directory)
    secret = secrets.token_hex(24)
    key = base / "password"
    key.write_text(secret, encoding="ascii")
    cluster = base / "db"
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    def run(command, *args):
        suffix = ".exe" if os.name == "nt" else ""
        result = subprocess.run([tools/(command+suffix), *args], timeout=90, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if result.returncode:
            log = base/"server.log"
            raise RuntimeError(f"{command} {result.returncode}: " + (log.read_text(errors="replace") if log.exists() else ""))
    run("initdb", "-D", cluster, "-U", "research_test", "-A", "scram-sha-256", "--pwfile", key,
        "--no-locale", "--encoding=UTF8", "--no-sync")
    run("pg_ctl","-D",cluster,"-l",base/"server.log","-o",f"-h 127.0.0.1 -p {port}","-w","start")
    try:
        yield URL.create("postgresql+psycopg", username="research_test", password=secret,
                         host="127.0.0.1", port=port, database="postgres")
    finally:
        run("pg_ctl","-D",cluster,"-m","fast","-w","stop")


class ResearchSearchTest(unittest.TestCase):
    def test_sqlite(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.check_archive("sqlite:///"+(Path(directory)/"search.sqlite").as_posix())

    @unittest.skipUnless(os.environ.get("RESEARCH_TEST_PG_BIN"), "set RESEARCH_TEST_PG_BIN for a private PostgreSQL")
    def test_postgres(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.check_archive(self.enterContext(private_pg(directory)))

    def check_archive(self, url):
        store = Store(url)
        self.addCleanup(store.db.dispose)
        request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))
        day, stock = "2024-05-31", "601398.SH"
        stamp = "2024-06-01T00:00:00.000000+00:00"
        anchor_at = "2024-06-02T07:00:00.000001+00:00"
        after = "2024-06-02T15:00:00.000002+08:00"
        lease = str(uuid4())
        def session(conn, symbol=stock, mode="offline"):
            sid = str(uuid4())
            conn.execute(insert(research_sessions).values(id=sid, symbol=symbol, mode=mode, source="MANUAL", created_at=stamp))
            return sid
        def run(conn, sid, created, *, mode="offline", symbol=stock, number=1, root=None, running=False):
            rid = str(uuid4())
            conn.execute(insert(tasks).values(id=rid, created_at=created,root_id=root or rid,retry_of=root,
                status="running" if running else "succeeded", lease=lease if running else None, expires=9999999999,
                input={"mode":mode,"date":day,"symbol":symbol,"question":"库存历史"},report={"text":"冻结报告正文"}))
            conn.execute(insert(session_runs).values(task=rid,session_id=sid,number=number))
            return rid
        def review(conn, sid, rid, path, moment, realized=None, pct=None):
            ident = str(uuid4())
            data = {"id":ident,"decision":{"runId":rid},"asOf":day,"recordedAt":moment,"path":path,
                    "metrics":{"tradeIds":["executed-fill"] if path=="traded" else [],
                               "totals":{"quantity":0,"buyAmount":400 if path=="traded" else 0,"realized":realized,"returnPct":pct}}}
            conn.execute(insert(cycles.entries).values(id=ident,session_id=sid,kind="review",request_key=ident,
                                                       fingerprint="0"*64,payload=data))
            return ident
        def method(conn, rid, seq, at, ref, kind, *, available=stamp):
            # Method as-of is the actual cutoff on the bar series, before the task was submitted.
            asof = day+"T23:59:59.999999+08:00"
            point = {"kind":kind,"status":"confirmed","available_at":available,"rule_version":"A06-v1"}
            data = {"evidence":ref,"tool":"analyze_chan","summary":"来源 "+ref,
                    "payload":{"method":"chan-theory","version":"2.0.0","asOf":day,"symbol":stock,
                               "details":{"snapshot":{"rule_version":"library-v1","signals":[point],"as_of":asof}}}}
            conn.execute(insert(events).values(task=rid,seq=seq,envelope={"ts":at,"event":{
                "type":"tool.completed","tool":"analyze_chan","evidence":ref}}))
            conn.execute(insert(extension_evidence).values(task=rid,seq=seq,snapshot=data))
        material = "skill.chan-theory"
        version = sha256(b"frozen source").hexdigest()
        with store._write() as conn:
            sid = session(conn)
            historical = run(conn,sid,stamp)
            second = run(conn,sid,stamp,number=2)
            abstained = run(conn,session(conn),stamp)
            hidden = run(conn,session(conn),None)
            other = run(conn,session(conn,mode="tushare"),stamp,mode="tushare")
            other_stock = run(conn,session(conn,symbol="000001.SZ"),stamp,symbol="000001.SZ")
            anchor_sid = session(conn)
            original = run(conn,anchor_sid,anchor_at)
            retry = run(conn,anchor_sid,after,number=2,root=original,running=True)
            late = run(conn,session(conn),after)
            for rid,moment in ((historical,stamp),(second,after)):
                conn.execute(insert(run_checkpoints).values(task=rid,created_at=moment,status="ready",format_version=1))
            conn.execute(update(tasks).where(tasks.c.id == historical).values(report={
                "parts":[{"kind":"paragraph", "runs":[{"text":"冻结报告正文"}]}], "sources":[]}))
            review_id = review(conn,sid,historical,"traded",stamp,10,2.5)
            review(conn,sid,historical,"traded",after,-1,-0.25)
            review(conn,sid,second,"abstained",stamp,0,0)
            with_other_sid = conn.scalar(session_runs.select().with_only_columns(session_runs.c.session_id)
                                         .where(session_runs.c.task == abstained))
            review(conn,with_other_sid,abstained,"abstained",stamp,0,0)
            method(conn,historical,0,stamp,"e1","B2",available=day+"T15:00:00+08:00")
            method(conn,historical,1,after,"e2","S2",available=day+"T15:00:00+08:00")
            method(conn,historical,2,stamp,"e3","B3",available=after)
            conn.execute(insert(events).values(task=historical,seq=3,envelope={"ts":stamp,"event":{
                "type":"tool.completed","evidence":"e4"}}))
            conn.execute(insert(extension_evidence).values(task=historical,seq=3,snapshot={
                "evidence":"e4","tool":"audit_price_series","payload":{"methodId":"price-evidence-review",
                "methodVersion":"1.0.0","cutoff":day,"symbol":stock}}))
            e = {"date":day,"kind":"turtleEntry","status":"confirmed","id":"confirmed-id"}
            header = {"symbol":stock,"frameworkId":"turtle","ruleVersion":"turtle-v1","dataVersion":"archive-v1",
                      "asOf":day,"sourceRetrievedAt":stamp,"summary":{"events":[e]}}
            for i, data in enumerate((header,{**header,"ruleVersion":"future","sourceRetrievedAt":after})):
                ident, obs = str(i+1)*64, str(i+3)*64
                conn.execute(insert(fw.instances).values(id=ident,symbol=stock,definition={},enabled=True))
                conn.execute(insert(fw.observations).values(id=obs,payload=b"unused"))
                conn.execute(insert(fw.bindings).values(task=historical,instance=ident,observation=obs,ordinal=i,header=data))
            conn.execute(insert(materials.captures).values(task=historical))
            for i, (name, published) in enumerate(((material,stamp),("tool.late",after))):
                conn.execute(insert(materials.texts).values(material=name,version=version,kind="skill",owner="demo",
                                                           label="demo",content="frozen source"))
                conn.execute(insert(materials.bindings).values(task=historical,material=name,version=version,
                                                              updated=published,ordinal=i))
        def operator(**args):
            with store.db.connect() as conn:
                return search_history(conn,SearchInput.model_validate({"knownAt":anchor_at,**args}))
        def search(**args):
            return agent_search(anchor_sid,retry,SearchInput.model_validate(args),request,lease)["items"]
        def ids(rows):
            return {r["runId"] for r in rows}
        self.assertEqual(ids(search()), {historical, second, abstained})
        self.assertTrue({other,other_stock,original}.issubset(ids(operator()["items"])))
        self.assertFalse({hidden,retry,late}.intersection(ids(operator()["items"])))
        matched, = search(symbol=stock,frameworkId="chan-theory",ruleVersion="A06-v1",signalKind="B2",
                          materialId=material,materialVersion=version,minReturnPct=2,maxReturnPct=3,outcome="profit")
        self.assertEqual((matched["runId"],matched["outcome"]["reviewId"]), (historical,review_id))
        self.assertEqual(matched["materials"],[{"id":material,"version":version}])
        self.assertEqual(len(matched["frameworks"]),1)
        self.assertTrue(matched["reportAvailable"])
        self.assertEqual(len(search(frameworkId="turtle",ruleVersion="turtle-v1",signalKind="turtleEntry")),1)
        self.assertEqual(len(search(frameworkId="price-evidence-review",ruleVersion="1.0.0")),1)
        for filt in ({"ruleVersion":"turtle-v1","signalKind":"B2"}, {"materialId":"tool.late"},
                     {"ruleVersion":"future"},{"signalKind":"S2"},{"signalKind":"B3"},{"outcome":"loss"}):
            self.assertEqual(search(**filt),[])
        self.assertEqual(ids(search(outcome="abstained")), {second,abstained})
        self.assertEqual(search(outcome="abstained",minReturnPct=0),[])
        self.assertFalse(search(runId=second)[0]["reportAvailable"])
        self.assertEqual(ids(operator(knownAt=after, outcome="loss")["items"]), {historical})
        pages = [operator(limit=2, offset=i)["items"] for i in (0,2,4,6)]
        self.assertEqual([r["runId"] for page in pages for r in page], [r["runId"] for r in operator()["items"]])
        with self.assertRaises(HTTPException):
            agent_search(anchor_sid,retry,SearchInput(),request,"stale")
        for args in ({"mode":"tushare"},{"symbol":"000001.SZ"},{"knownAt":after},{"to":"2024-06-01"}):
            with self.assertRaises(HTTPException):
                search(**args)
        for rid in (retry,original,other,late,hidden):
            with self.assertRaises(HTTPException):
                agent_read(anchor_sid,retry,SourceRead(runId=rid),request,lease)
        sources = []
        offset = 0
        while offset is not None:
            page = agent_read(anchor_sid,retry,SourceRead(runId=historical,offset=offset,limit=1),request,lease)
            self.assertEqual(page["reportExcerpt"],"冻结报告正文")
            sources.extend(page["sources"])
            offset = page["nextOffset"]
        self.assertTrue(any(s["kind"] == "material" and s["excerpt"] == "frozen source" for s in sources))
        self.assertNotIn("e2",{s["ref"] for s in sources})
        # V1: the report may predate run checkpoints or explicit task/session creation timestamps.
        with store._write() as conn:
            legacy_sid = session(conn)
            conn.execute(update(research_sessions).where(research_sessions.c.id == legacy_sid).values(created_at=None))
            terminal = run(conn,legacy_sid,None)
            transition = run(conn,legacy_sid,None,number=2)
            baseline = run(conn,legacy_sid,None,number=3)
            for rid in (terminal,transition):
                conn.execute(insert(events).values(task=rid,seq=0,envelope={"ts":stamp,"event":{"type":"turn.completed","answer":"留存"}}))
            for rid, origin in ((transition,"transition"),(baseline,"baseline")):
                conn.execute(insert(task_states).values(task=rid,status="succeeded",recorded_at=after,origin=origin))
        old = {item["runId"]:item for item in operator(sessionId=legacy_sid)["items"]}
        self.assertEqual(set(old), {terminal,transition})
        self.assertEqual((old[terminal]["createdAt"],old[terminal]["reportTimeBasis"],old[terminal]["reportKnownAt"]),
                         (None,"terminal",stamp))
        self.assertIsNotNone(old[terminal]["reportHref"])
        self.assertFalse(old[transition]["reportAvailable"])
        old = {item["runId"]:item for item in operator(knownAt=after,sessionId=legacy_sid)["items"]}
        self.assertEqual(old[transition]["reportTimeBasis"],"transition")
        self.assertEqual(old[baseline]["reportTimeBasis"],"baseline")
        self.assertEqual(ids(search(sessionId=legacy_sid)),{terminal,transition})
        self.assertEqual(old[terminal]["firstKnownAt"],stamp)
        with store.db.connect() as conn:
            now = search_history(conn,SearchInput(runId=hidden))
            self.assertEqual(now["items"],[])
            self.assertEqual(search_history(conn,SearchInput(runId=hidden,knownAt=now["knownAt"])),now)
        self.assertEqual(operator(runId=hidden)["items"],[])
        # A later dispatch time or retry may not widen an automatic trigger's knowledge boundary.
        with store._write() as conn:
            trigger, rule = "9"*64, str(uuid4())
            conn.execute(insert(automatic.rules).values(id=rule,symbol=stock,mode="offline",strategy="海龟",
                config={},enabled=True,revision=rule,since=stamp,checked=stamp))
            conn.execute(insert(automatic.signals).values(id=trigger,rule=rule,revision=rule,day=day,
                known=day+"T15:01:00+08:00",detected=stamp,status="queued",run=original,
                context={"signal":{"symbol":stock,"kind":"turtleExit","operation":"confirmed","eventId":"source-event",
                         "sourceRef":{"frameworkId":"turtle","ruleVersion":"auto-rule"}}}))
            original_input = {"symbol":stock,"mode":"offline","date":day,"question":"自动研究","automaticEventId":trigger}
            conn.execute(update(tasks).where(tasks.c.id.in_((original,retry))).values(input=original_input))
        self.assertEqual(search(), [])
        booked = record_fill(store, "booked-between-trigger-and-dispatch", Fill(mode="offline", symbol=stock,
            strategy="海龟", sessionId=anchor_sid, date=date.fromisoformat(day), time="14:30",
            side="buy", quantity=100, price="6", fees="1"))
        with store._write() as conn:
            conn.execute(update(trade_links).where(trade_links.c.trade == booked["id"])
                         .values(recorded_at=day + "T15:01:00.000001+08:00"))
        for anchor in (original, retry):
            page = read_trades(request, anchor_sid, anchor, date.fromisoformat(day), offset=0, limit=5)
            self.assertEqual(page["knownAt"], datetime.fromisoformat(day + "T15:01:00+08:00"))
            self.assertEqual(page["items"], [])
        self.assertEqual(ids(operator(frameworkId="turtle",ruleVersion="auto-rule",signalKind="turtleExit")["items"]), {original})
        with store._write() as conn:
            conn.execute(update(tasks).where(tasks.c.id==original).values(created_at=None))
        with self.assertRaises(HTTPException):
            search()
        store.db.dispose()
