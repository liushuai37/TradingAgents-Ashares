from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib import error, parse, request
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from sqlalchemy import delete, event, func, select, update
import uvicorn

from server import research_materials as materials
from server.store import Store


class LocalClient:
    def __init__(self, address):
        self.origin = f"http://127.0.0.1:{address}"

    def call(self, req):
        try:
            response = request.urlopen(req, timeout=10)
        except error.HTTPError as exc:
            response = exc
        with response:
            text = response.read().decode()
            return SimpleNamespace(status_code=response.status, text=text, json=lambda: json.loads(text))

    def put(self, path, *, headers=None, json=None):
        from json import dumps
        return self.call(request.Request(self.origin+path, data=dumps(json).encode(),
                         headers={"Content-Type":"application/json", **(headers or {})}, method="PUT"))

    def get(self, path, params=None):
        suffix = "?" + parse.urlencode(params) if params else ""
        return self.call(request.Request(self.origin+path+suffix))


class MaterialTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.home = self.directory / "library"
        env = patch.dict(os.environ, RESEARCH_MATERIALS_DIR=str(self.home))
        env.start()
        self.addCleanup(env.stop)
        self.url = "sqlite:///" + (self.directory / "console.db").as_posix()
        self.store = Store(self.url)
        self.addCleanup(self.store.db.dispose)
        app = FastAPI()
        app.include_router(materials.router)
        app.state.store = self.store
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        self.client = LocalClient(listener.getsockname()[1])
        server = uvicorn.Server(uvicorn.Config(app,log_level="error"))
        thread = threading.Thread(target=server.run,kwargs={"sockets":[listener]})
        thread.start()
        def stop():
            server.should_exit = True
            thread.join(10)
        self.addCleanup(stop)
        for _ in range(200):
            if server.started:
                break
            time.sleep(.01)
        self.assertTrue(server.started)
        self.base = "/api/research/materials"
        self.key = "skill.price-evidence-review"
        self.route = self.base + "/" + self.key
        self.data = {"symbol":"601398.SH","mode":"offline","date":"2026-12-02",
                     "workflowId":"price-review","question":"核对收盘价"}
        self.ack = {"X-Research-Decision":"user"}

    def current(self):
        response = self.client.get(self.route)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def edit(self, old, content, **kwargs):
        return self.client.put(self.route, json={"expectedVersion":old,"content":content},
                               headers={**self.ack, **kwargs})

    def captured(self, run):
        return self.client.get(f"/api/research/sessions/{run['sessionId']}/runs/{run['id']}/materials").json()

    def test_empty_catalog_is_initialized_once_and_warm_listing_only_reads_metadata(self):
        with ThreadPoolExecutor(2) as pool:
            cold = list(pool.map(lambda _: self.client.get(self.base).json(), range(2)))
        self.assertEqual(cold[0], cold[1])
        registered = list(materials.catalog())
        self.assertEqual([item["id"] for item in cold[0]["materials"]], registered)
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(materials.editions)), len(registered))
        statements = []
        def track(conn, cursor, statement, parameters, context, executemany):
            statements.append(statement)
        event.listen(self.store.db, "before_cursor_execute", track)
        try:
            with patch.object(self.store, "_write", side_effect=AssertionError("unexpected write lock")), \
                    patch.object(materials, "_write_file", side_effect=AssertionError("unexpected filesystem read")):
                warm = self.client.get(self.base)
        finally:
            event.remove(self.store.db, "before_cursor_execute", track)
        self.assertEqual(warm.json(), cold[0])
        self.assertEqual(len(statements), 1, statements)
        self.assertTrue(statements[0].lstrip().upper().startswith("SELECT"))
        self.assertNotIn(".content", statements[0])

    def test_partial_catalog_seeds_only_missing_items_and_keeps_the_edited_head(self):
        original = self.current()
        changed = self.edit(original["version"],"本机已编辑").json()
        with patch.object(materials, "_initial", wraps=materials._initial) as initial:
            listed = self.client.get(self.base).json()["materials"]
        self.assertEqual({c.args[0]["id"] for c in initial.call_args_list}, materials.catalog().keys()-{self.key})
        head = next(item for item in listed if item["id"]==self.key)
        self.assertEqual(head["version"],changed["version"])

    def test_listing_reports_broken_history_without_reseeding_a_formerly_published_item(self):
        first = self.current()
        with self.store._write() as conn:
            conn.execute(delete(materials.editions).where(materials.editions.c.material==self.key))
        self.assertEqual(self.client.get(self.base).status_code, 409)
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(materials.editions)),0)
            self.assertEqual(conn.scalar(select(materials.texts.c.version).where(materials.texts.c.material==self.key)),
                             first["version"])

    def test_normal_entry_versions_and_rollback_recovery(self):
        first = self.current()
        self.assertEqual(first["version"], sha256(first["content"].encode()).hexdigest())
        self.assertNotIn("metadata:", first["content"])
        self.assertEqual((self.home/self.key/(first["version"]+".md")).read_bytes(), first["content"].encode())
        paused = self.store.enqueue(self.data,{})
        new_text = "工行：先核对报价单位。\n保留原始版本。\r\n"
        with self.assertRaises(RuntimeError), self.store._write() as conn:
            materials.edit_material(conn, self.key, first["version"],new_text)
            raise RuntimeError("interrupt after fsync, before database commit")
        self.assertEqual(self.current(), first)
        changed = self.edit(first["version"], new_text)
        self.assertEqual(changed.status_code,200,changed.text)
        second = changed.json()
        self.assertEqual(second["version"], sha256(new_text.encode()).hexdigest())
        self.assertEqual(second["content"],new_text)
        self.assertEqual(self.edit(first["version"], "stale").status_code,409)
        meta = self.client.get(self.base).json()["materials"]
        self.assertTrue(all("content" not in row for row in meta))
        versions = self.client.get(self.route+"/versions?limit=1").json()
        self.assertEqual((versions["versions"][0]["version"],versions["nextOffset"]), (second["version"],1))
        self.assertEqual(self.client.get(self.route,params={"version":first["version"]}).json(),first)
        newer = self.store.enqueue(self.data,{})
        self.store.cancel(paused["id"])
        retry = self.store.enqueue(self.data,{},retry_of=paused["id"])
        def pinned(run):
            return {r["id"]:r for r in self.captured(run)["materials"]}
        frozen = pinned(paused)
        self.assertEqual(frozen[self.key],first)
        self.assertEqual(frozen, pinned(retry))
        self.assertEqual(pinned(newer)[self.key],second)
        self.assertIn("reference.price-evidence-review.coverage",frozen)
        self.assertNotIn("skill.chan-theory",frozen)
        bad = self.client.get(f"/api/research/sessions/{newer['sessionId']}/runs/{paused['id']}/materials")
        self.assertEqual(bad.status_code,404)
        reopened = Store(self.url)
        self.addCleanup(reopened.db.dispose)
        self.assertEqual(materials.read_run_materials(reopened,paused["sessionId"],paused["id"]), self.captured(paused))
        location = self.home/self.key/(second["version"]+".md")
        location.unlink()
        self.assertEqual(self.current(),second)
        self.assertEqual(location.read_bytes(),new_text.encode())

    def test_legacy_retry_unknown_and_empty_selection(self):
        old = self.store.enqueue(self.data,{})
        with self.store._write() as conn:
            conn.execute(delete(materials.bindings).where(materials.bindings.c.task==old["id"]))
            conn.execute(delete(materials.captures).where(materials.captures.c.task==old["id"]))
        self.store.cancel(old["id"])
        retry = self.store.enqueue(self.data,{},retry_of=old["id"])
        self.assertEqual(self.captured(retry)["coverage"],"unrecorded")
        # A new, independently recorded run with an empty material selection is distinguishable.
        with patch.object(materials, "_selection", return_value=[]):
            run = self.store.enqueue(self.data,{})
        self.assertEqual((self.captured(run)["coverage"],self.captured(run)["materials"]),("captured",[]))

    def test_find_distinct_sessions_using_exact_revision_with_stable_pages(self):
        version = self.current()["version"]
        original = self.store.enqueue(self.data,{})
        second = self.store.enqueue({**self.data,"question":"继续核对","symbol":"000001.SZ"},{})
        def page(v, **params):
            return self.client.get(self.route+"/runs",{"version":v,"limit":1,**params})
        first_page = page(version).json()
        self.assertEqual(first_page["runs"][0]["sessionId"],second["sessionId"])
        self.assertEqual(first_page["nextOffset"],1)
        newest = self.store.enqueue(self.data,{})
        last_page = page(version,offset=1,until=first_page["until"]).json()
        self.assertIsNone(last_page["nextOffset"])
        self.assertEqual(last_page["runs"][0]["runId"],original["id"])
        self.assertNotEqual(original["sessionId"],second["sessionId"])
        self.assertEqual(page(version).json()["runs"][0]["runId"],newest["id"])
        next_version = self.edit(version,"新版本").json()["version"]
        self.assertEqual(page(next_version).json()["runs"],[])
        final = self.store.enqueue(self.data,{})
        self.assertEqual(page(next_version).json()["runs"][0]["runId"], final["id"])
        self.assertEqual(page("a"*64).status_code,404)

    def test_compare_and_swap_concurrent_process_stores(self):
        base = self.current()
        other = Store(self.url)
        self.addCleanup(other.db.dispose)
        def change(pair):
            store, content = pair
            try:
                with store._write() as conn:
                    materials.edit_material(conn,self.key,base["version"],content)
                return 200
            except HTTPException as error:
                return error.status_code
        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(change,[(self.store,"一"),(other,"二")]),[200,409])
        self.assertEqual(len(self.client.get(self.route+"/versions").json()["versions"]),2)

    def test_operator_boundary_ids_and_disk_integrity(self):
        first = self.current()
        body = {"expectedVersion":first["version"],"content":"test"}
        self.assertNotEqual(self.client.put(self.route,json=body).status_code,200)
        self.assertEqual(self.edit(first["version"],"test",**{"Sec-Fetch-Site":"cross-site"}).status_code,403)
        self.assertEqual(self.client.put(self.route,headers=self.ack,json={**body,"sourcePath":"README.md"}).status_code,422)
        self.assertEqual(self.client.put(self.base+"/tool.create_order",headers=self.ack,json=body).status_code,404)
        self.assertEqual(self.edit(first["version"],"交易"*8192).status_code,422)
        self.assertEqual(self.edit(first["version"],"a\0b").status_code,422)
        path=self.home/self.key/(first["version"]+".md")
        path.write_text("tampered",encoding="utf-8")
        self.assertEqual(self.client.get(self.route).status_code,409)
        path.unlink()
        target=self.directory/"independent.md"
        target.write_bytes(first["content"].encode())
        os.link(target,path)
        self.assertEqual(self.client.get(self.route).status_code,409)
        self.assertEqual(target.read_bytes(),first["content"].encode())
        path.unlink()
        self.current()
        with self.store._write() as conn:
            conn.execute(update(materials.texts).where(materials.texts.c.material==self.key).values(content="damaged"))
        self.assertEqual(self.client.get(self.route).status_code,409)
