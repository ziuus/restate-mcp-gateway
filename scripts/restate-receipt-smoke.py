#!/usr/bin/env python3
"""Opt-in experimental receipt-v1 test, actual local engine and stdio target.
The only simulated effect is an atomic receipt file. No external services.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile
import time

util=importlib.util.spec_from_file_location("smoke_helpers",Path(__file__).with_name("restate-engine-smoke.py"))
helpers=importlib.util.module_from_spec(util)
util.loader.exec_module(helpers)
request,ready,stop=helpers.request,helpers.ready,helpers.stop

def smoke(engine,repo,root):
    node=shutil.which("node")
    assert node and (repo/"dist/index.js").is_file(),"Build the project first"
    fabric,admin,ingress,service,gateway=helpers.ports(5)
    root=Path(root); receipts=root/"receipts";receipts.mkdir()
    cfg=root/"gateway.json"
    settings={"server":{"authMode":"api-key","host":"127.0.0.1","port":gateway},
              "restate":{"serviceHost":"127.0.0.1","servicePort":service,"ingressUrl":f"http://127.0.0.1:{ingress}"},
              "policy":{"rules":[]}, # opt-in receipt writes still require approval
              "targetServers":[{"id":"receipt-fixture","command":node,
                 "args":[str(repo/"tests/fixtures/local-receipt-target.mjs"),str(receipts)],
                 "autoRestart":False,"receiptTools":["write_receipt","unsupported"]}]}
    cfg.write_text(json.dumps(settings))
    rcfg=root/"restate.toml";rcfg.write_text(f'''
bind-address = "127.0.0.1:{fabric}"
advertised-address = "http://127.0.0.1:{fabric}/"
node-name = "receipt-fixture"
cluster-name = "receipt-local"
base-dir = {json.dumps(str(root/"state"))}
default-num-partitions = 2
rocksdb-total-memory-size = "256 MiB"
disable-telemetry = true
disable-prometheus = true
log-disable-ansi-codes = true
shutdown-timeout = "5s"
[admin]
bind-address = "127.0.0.1:{admin}"
[ingress]
bind-address = "127.0.0.1:{ingress}"
''')
    env={"PATH":str(Path(node).parent)+":/usr/bin:/bin","HOME":str(root),
         "GATEWAY_CONFIG_PATH":str(cfg),"NO_PROXY":"127.0.0.1,localhost",
         "GATEWAY_API_KEY":"fixture-client-only","ADMIN_API_KEY":"fixture-admin-only"}
    client={"x-api-key":"fixture-client-only"};admin_header={"x-admin-key":"fixture-admin-only"}
    base=f"http://127.0.0.1:{gateway}";control=f"http://127.0.0.1:{admin}"
    procs=[];seen=set()
    def start(cmd,cwd,log):
        with (root/log).open("ab") as f:
            p=subprocess.Popen(cmd,cwd=cwd,env=env,stdout=f,stderr=f,start_new_session=True)
        procs.append(p);return p
    def start_gateway():
        p=start([node,"dist/index.js"],repo,"gateway.log")
        r=ready(base+"/health",60)
        assert p.poll() is None and r["discoveredToolsCount"]==3,r
        return p
    def call(value,reqid,tool="write_receipt"):
        body={"sessionId":"receipt-session","toolName":tool,"args":{"value":value},"requiresApproval":False}
        if reqid is not None:body["requestId"]=reqid
        return request(base+"/mcp/v1/call",body,timeout=150,headers=client)
    def approve(id,decision=True):
        return request(base+"/mcp/v1/approve",{"awakeableId":id,"approve":decision},headers=admin_header)
    def awake():
        until=time.monotonic()+30
        while time.monotonic()<until:
            for a in reversed(re.findall(r"Awakeable ID: (\S+)",(root/"gateway.log").read_text())):
                if a not in seen:seen.add(a);return a
            time.sleep(.1)
        raise RuntimeError("No new receipt fixture approval gate")
    def records():
        return [json.loads(p.read_text()) for p in receipts.glob("*.json")]
    def audit():
        return request(base+"/mcp/v1/audit/receipt-session",timeout=8,headers=client)
    try:
        eng=start([str(engine),"--config-file",str(rcfg),"--listen-mode","tcp","--no-logo"],root,"engine.log")
        ready(control+"/health",45);gw=start_gateway()
        request(control+"/deployments",{"uri":f"http://127.0.0.1:{service}/","force":False})
        with ThreadPoolExecutor(max_workers=2) as pool:
            assert call("none",None)["status"]=="FAILED"
            assert call("none","fixture-unverified-001","unsupported")["status"]=="FAILED"
            assert not records() and not seen
            print("PASS missing caller identity and unverified opt-in fail before dispatch",flush=True)
            def authorized(value,reqid,decision=True):
                f=pool.submit(call,value,reqid)
                a=awake();assert not f.done()
                approve(a,decision)
                return f.result()
            first=authorized("normal","fixture-normal-0001")
            assert first["status"]=="COMPLETED" and not first["receipt"]["replayed"] and len(records())==1
            rejected=authorized("normal","fixture-normal-0001",False)
            assert rejected["status"]=="REJECTED" and len(records())==1
            duplicate=authorized("normal","fixture-normal-0001")
            assert duplicate["receipt"]["replayed"] and duplicate["operationId"]==first["operationId"] and len(records())==1
            conflict=authorized("changed","fixture-normal-0001")
            assert conflict["status"]=="FAILED" and conflict["receipt"]["status"]=="CONFLICT" and len(records())==1
            print("PASS actual stdio metadata and committed receipt, duplicate reapproved/replayed, conflict rejected",flush=True)
            missing=authorized("malformed","fixture-malformed-001")
            assert missing["status"]=="UNKNOWN" and len(records())==2
            fixed=authorized("malformed","fixture-malformed-001")
            assert fixed["status"]=="COMPLETED" and fixed["receipt"]["replayed"] and len(records())==2
            print("PASS mismatched post-commit receipt UNKNOWN; same ID reconciled without new target record",flush=True)
            unknown=authorized("disconnect","fixture-disconnect-01")
            assert unknown["status"]=="UNKNOWN" and len(records())==3
            stop(gw);gw=start_gateway()
            reconciled=authorized("disconnect","fixture-disconnect-01")
            assert reconciled["status"]=="COMPLETED" and reconciled["receipt"]["replayed"] and len(records())==3
            print("PASS target process disconnect after atomic commit UNKNOWN; restart + reapproved same ID reconciles",flush=True)
            f=pool.submit(call,"hang","fixture-crash-gap-01")
            a=awake();approve(a)
            until=time.monotonic()+30
            while time.monotonic()<until:
                if any(r["value"]=="hang" for r in records()):break
                time.sleep(.1)
            else:raise RuntimeError("fixture commit before response not observed")
            assert not f.done() and len(records())==4
            # Kill ONLY the gateway/target fixture process group before any
            # target response. The real Restate engine and journal stay alive.
            os.killpg(gw.pid,signal.SIGKILL);gw.wait(10)
            gw=start_gateway()
            until=time.monotonic()+60
            while time.monotonic()<until:
                try:
                    entries=audit()["executions"]
                    last=entries[-1] if entries else {}
                    if last.get("requestId")=="fixture-crash-gap-01":break
                except Exception:pass
                time.sleep(.2)
            else:raise RuntimeError("real engine did not replay unjournaled target response")
            assert last["status"]=="COMPLETED" and last["receipt"]["replayed"] and len(records())==4,last
            print("PASS gateway killed after target record before response; real replay returned same receipt, no duplicate record",flush=True)
            try:f.result(timeout=2)
            except Exception:pass
        print("PASS receipt prototype (atomic local record only; not general exactly-once)",flush=True)
    except BaseException:
        for name in ("gateway.log","engine.log"):
            p=root/name
            if p.exists():print(f"\n--- {name} (tail) ---\n"+p.read_text(errors="replace")[-4000:])
        raise
    finally:
        for p in reversed(procs):stop(p)

if __name__=="__main__":
    if not __debug__:raise SystemExit("Assertions must remain enabled")
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--restate-server",required=True,type=Path)
    a=p.parse_args();engine=a.restate_server.resolve(strict=True)
    if not engine.is_file() or not os.access(engine,os.X_OK):p.error("verified executable required")
    with tempfile.TemporaryDirectory(prefix="gateway-receipt-fixture-") as d:
        smoke(engine,Path(__file__).resolve().parents[1],d)
