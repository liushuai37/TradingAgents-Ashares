"""Run the opt-in Java/PostgreSQL minute benchmark against a new loopback-only cluster."""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing

import psycopg


ROOT = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", type=Path, required=True, help="PostgreSQL 17 bin directory")
    parser.add_argument("--maven", default="mvn.cmd" if os.name == "nt" else "mvn")
    parser.add_argument("--maven-repo", type=Path, help="populated local repository for an offline Maven build")
    parser.add_argument("--maven-settings", type=Path, help="settings matching the offline repository mirror")
    parser.add_argument("--sizes", default="128,1024,5582")
    parser.add_argument("--feed", action="store_true",
                        help="replay two consecutive market minutes through the real polling scheduler for 5,582 stocks")
    parser.add_argument("--feed-group-rpm", type=int, default=120,
                        help="simulated requests/minute shared by the two replay accounts")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    sizes = [int(v) for v in args.sizes.split(",")]
    if not sizes or len(sizes) > 7 or len(set(sizes)) != len(sizes) or not all(2 <= n <= 10000 for n in sizes):
        parser.error("supply 1–7 distinct stock counts in the range 2–10000")
    if not 1 <= args.feed_group_rpm <= 10000:
        parser.error("--feed-group-rpm must be between 1 and 10000")
    pg_bin = args.pg_bin.resolve()
    if not subprocess.check_output([pg_bin / "pg_ctl", "--version"], text=True).split()[-1].startswith("17."):
        parser.error("PostgreSQL 17 is required")
    maven = shutil.which(args.maven)
    if not maven:
        parser.error("Maven is unavailable")
    pg_port = port()
    http_port = port()
    while http_port == pg_port:
        http_port = port()
    env = {**os.environ, "CAPACITY_PG_PORT":str(pg_port), "CAPACITY_HTTP_PORT":str(http_port),
           "CAPACITY_SIZES":args.sizes, "CAPACITY_PYTHON":sys.executable, "CAPACITY_ROOT":str(ROOT),
           "CAPACITY_FEED_GROUP_RPM":str(args.feed_group_rpm)}
    for k in ("PGHOST", "PGPORT", "PGSERVICE", "PGOPTIONS", "PGPASSWORD", "PGUSER", "PGDATABASE",
              "MARKET_READ_TOKEN","MARKET_DATA_URL","TUSHARE_TOKEN","TUSHARE_BASE_URL"):
        env.pop(k, None)
    with tempfile.TemporaryDirectory(prefix="market-capacity-") as work:
        data = Path(work) / "pg"
        result = Path(work) / "report.json"
        env["CAPACITY_REPORT"] = str(result)
        subprocess.run([pg_bin/"initdb","-D",data,"-U","capacity","-A","trust","--encoding=UTF8","--locale=C"],
                       env=env, check=True, stdout=subprocess.DEVNULL)
        ctl = [pg_bin/"pg_ctl","-D",data,"-w"]
        subprocess.run([*ctl,"-l",Path(work)/"pg.log","-o",f"-h 127.0.0.1 -p {pg_port}","start"], env=env, check=True)
        try:
            with psycopg.connect(host="127.0.0.1",port=pg_port,user="capacity",dbname="postgres",autocommit=True) as conn:
                conn.execute("CREATE DATABASE capacity_benchmark")
            test = "MinuteFeedCapacityBenchmark" if args.feed else "MarketCapacityBenchmark"
            cmd=[maven,"--offline","--batch-mode","-f",str(ROOT/"market-data-service/pom.xml"),"-Dtest="+test]
            if args.maven_repo:
                cmd.append("-Dmaven.repo.local="+str(args.maven_repo.resolve()))
            if args.maven_settings:
                settings = str(args.maven_settings.resolve())
                cmd.extend(["--settings",settings,"--global-settings",settings])
            subprocess.run([*cmd,"test"],cwd=ROOT,env=env,check=True)
            report=json.loads(result.read_text("utf-8"))
            if not args.feed:
                with closing(sqlite3.connect((Path(work)/"consumer.db").as_uri()+"?mode=ro",uri=True)) as journal:
                    operations=dict(journal.execute("SELECT operation, count(*) FROM minute_evidence GROUP BY operation"))
                    closes=[float(json.loads(row[0])["bar"]["close"]) for row in journal.execute(
                        "SELECT payload FROM minute_latest ORDER BY minute_end_at")]
                if operations != {"snapshot":1,"insert":2,"correct":1,"retract":1} or closes != [12,10]:
                    raise ValueError("incorrect durable evidence or final marks after a duplicate consumer poll")
                report["singleStockJournal"]={"operations":operations,"finalCloses":closes}
            report.update(platform=platform.platform(),cpu=platform.processor(),logicalCpus=os.cpu_count())
            args.output.parent.mkdir(parents=True,exist_ok=True)
            args.output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n","utf-8")
            print(args.output.resolve())
        finally:
            subprocess.run([*ctl,"-m","fast","stop"],env=env,check=True)


if __name__ == "__main__":
    main()
