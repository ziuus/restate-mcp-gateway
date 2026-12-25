#!/usr/bin/env python3
"""Opt-in actual local Restate + gateway + stdio fixture smoke test.

Requires a checksum-verified Restate server binary (v1.8.2 tested) and npm build.
No server, credential or network destination from the user's environment is used.
The only ledger is a disposable local fixture. This does not prove exactly-once.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
import urllib.error


def ports(count):
    sockets=[]
    try:
        for _ in range(count):
            s=socket.socket()
            s.bind(("127.0.0.1",0))
            sockets.append(s)
        return [s.getsockname()[1] for s in sockets]
    finally:
        for s in sockets:
            s.close()


def request(url,data=None,timeout=15,headers=None):
    req=urllib.request.Request(url,data=json.dumps(data).encode() if data is not None else None,
                              headers={"Content-Type":"application/json","Accept":"application/json",**(headers or {})})
    # Explicitly no inherited HTTP proxy for these loopback-only requests.
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=timeout) as resp:
        raw=resp.read()
        if not raw:return {}
        try:return json.loads(raw)
        except json.JSONDecodeError:return raw.decode()


def expect_http_error(url,data,status,headers=None):
    try:request(url,data,headers=headers)
    except urllib.error.HTTPError as exc:
        assert exc.code==status,(exc.code,status)
        return
    raise AssertionError(f"Expected HTTP {status}")


def ready(url,seconds):
    until=time.monotonic()+seconds
    last=None
    while time.monotonic()<until:
        try:return request(url,timeout=2)
        except Exception as exc:
            last=exc
            time.sleep(.25)
    raise RuntimeError(f"Loopback readiness failed: {url}: {last}")


def stop(proc):
    if proc.poll() is None:
        proc.terminate()
        try:proc.wait(12)
        except subprocess.TimeoutExpired:
            proc.kill();proc.wait(5)


def smoke(engine,repo,dirpath):
    node=shutil.which("node")
    if not node or not (repo/"dist/index.js").is_file():
        raise RuntimeError("Build with npm ci and npm run build first")
    fabric,admin,ingress,service,gateway=ports(5)
    dirpath=Path(dirpath)
    ledger_path=dirpath/"ledger.txt"
    ledger_path.write_text("")
    cfg=dirpath/"gateway.json"
    client_key="fixture-client-only"
    admin_key="fixture-admin-only"
    client_header={"x-api-key":client_key}
    admin_header={"x-admin-key":admin_key}
    settings={"server":{"authMode":"api-key","host":"127.0.0.1","port":gateway},
              "restate":{"serviceHost":"127.0.0.1","servicePort":service,
                         "ingressUrl":f"http://127.0.0.1:{ingress}"},
              "policy":{"rules":[{"toolPattern":"write_ledger","requiresApproval":True},
                                 {"toolPattern":"read_ledger","requiresApproval":False},
                                 {"toolPattern":"target_error","requiresApproval":False}]},
              "targetServers":[{"id":"fixture","command":node,
                 "args":[str(repo/"tests/fixtures/local-engine-ledger.mjs"),str(ledger_path)],
                 "autoRestart":False}]}
    cfg.write_text(json.dumps(settings))
    rcfg=dirpath/"restate.toml"
    rcfg.write_text(f'''
bind-address = "127.0.0.1:{fabric}"
advertised-address = "http://127.0.0.1:{fabric}/"
node-name = "fixture-node"
cluster-name = "fixture-local"
base-dir = {json.dumps(str(dirpath/"state"))}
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
    env={"PATH":str(Path(node).parent)+":/usr/bin:/bin","HOME":str(dirpath),
         "GATEWAY_CONFIG_PATH":str(cfg),"NO_PROXY":"127.0.0.1,localhost",
         "GATEWAY_API_KEY":client_key,"ADMIN_API_KEY":admin_key}
    procs=[]
    base=f"http://127.0.0.1:{gateway}"
    control=f"http://127.0.0.1:{admin}"
    def start(cmd,cwd,log):
        with (dirpath/log).open("ab") as file:
            p=subprocess.Popen(cmd,cwd=cwd,env=env,stdout=file,stderr=file)
        procs.append(p)
        return p
    def start_engine():
        p=start([str(engine),"--config-file",str(rcfg),"--listen-mode","tcp","--no-logo"],
                dirpath,"engine.log")
        ready(control+"/health",45)
        if p.poll() is not None: raise RuntimeError("Fixture engine exited at readiness")
        return p
    def start_gateway():
        p=start([node,"dist/index.js"],repo,"gateway.log")
        health=ready(base+"/health",60)
        if p.poll() is not None: raise RuntimeError("Fixture gateway exited at readiness")
        assert health["discoveredToolsCount"]==3,health
        return p
    def call(tool,session,requires=None,value="fixture"):
        data={"sessionId":session,"toolName":tool,"args":{"value":value}}
        if requires is not None:data["requiresApproval"]=requires
        return request(base+"/mcp/v1/call",data,timeout=150,headers=client_header)
    def audit(session):return request(base+"/mcp/v1/audit/"+session,timeout=8,headers=client_header)
    def approve(awake,decision):
        return request(base+"/mcp/v1/approve",{"awakeableId":awake,"approve":decision},headers=admin_header)
    def next_awake(previous):
        until=time.monotonic()+20
        while time.monotonic()<until:
            ids=re.findall(r"Awakeable ID: (\S+)",(dirpath/"gateway.log").read_text())
            for awake in reversed(ids):
                if awake not in previous:
                    previous.add(awake)
                    return awake
            time.sleep(.1)
        raise RuntimeError("No new fixture awakeable")
    def ledger():return ledger_path.read_text().splitlines()
    def wait_audit(session):
        until=time.monotonic()+60
        while time.monotonic()<until:
            try:
                a=audit(session)
                if a.get("executions"):return a
            except Exception:pass
            time.sleep(.25)
        raise RuntimeError("Suspended fixture did not complete after restart")
    try:
        # Missing independent admin secret fails actual process startup before
        # it registers even the harmless fixture target.
        invalid_env={k:v for k,v in env.items() if k!="ADMIN_API_KEY"}
        invalid=subprocess.run([node,"dist/index.js"],cwd=repo,env=invalid_env,
                               capture_output=True,text=True,timeout=8)
        assert invalid.returncode!=0 and "Set a separate admin API key" in invalid.stderr
        assert "Registering target MCP" not in invalid.stdout
        print("PASS missing admin role key blocks process startup before target registration",flush=True)
        eng=start_engine()
        gw=start_gateway()
        request(control+"/deployments",{"uri":f"http://127.0.0.1:{service}/","force":False})
        seen=set()
        expect_http_error(base+"/mcp/v1/call",{"toolName":"write_ledger"},401)
        expect_http_error(base+"/mcp/v1/tools",None,401)
        expect_http_error(base+"/mcp/v1/audit/unknown",None,401)
        expect_http_error(base+"/mcp/v1/tools",None,403,{"authorization":"Bearer "+admin_key})
        assert not ledger()
        print("PASS unauthenticated protected routes and wrong role denied before target execution",flush=True)
        with ThreadPoolExecutor(max_workers=2) as pool:
            assert call("unknown_tool","unknown",False)["status"]=="FAILED"
            assert audit("unknown")["executions"][0]["status"]=="FAILED" and not ledger()
            print("PASS unknown target audited FAILED",flush=True)
            assert call("target_error","error")["status"]=="FAILED" and not ledger()
            print("PASS actual target MCP isError FAILED",flush=True)
            fut=pool.submit(call,"write_ledger","reject",False,"rejected")
            aid=next_awake(seen)
            assert not ledger() and not fut.done()
            body={"awakeableId":aid,"approve":True}
            expect_http_error(base+"/mcp/v1/approve",body,403,{"authorization":"Bearer "+client_key})
            expect_http_error(base+"/mcp/v1/approve",body,403,{"x-admin-key":client_key})
            expect_http_error(base+"/mcp/v1/approve",body,401)
            assert not ledger() and not fut.done()
            print("PASS ordinary client key cannot resolve pending gated action; no append",flush=True)
            approve(aid,False)
            assert fut.result()["status"]=="REJECTED" and not ledger()
            print("PASS mandatory false request waits; rejection causes no writes",flush=True)
            fut=pool.submit(call,"write_ledger","approve",False,"approved")
            aid=next_awake(seen)
            assert not ledger()
            approve(aid,True)
            assert fut.result()["status"]=="COMPLETED" and ledger()==["approved"]
            print("PASS explicit approval produces one observed fixture append",flush=True)
            fut=pool.submit(call,"write_ledger","restart",False,"restart")
            aid=next_awake(seen)
            assert ledger()==["approved"]
            stop(gw);stop(eng)
            # Existing invocation keeps original journaled policy even if the
            # config is reloaded weaker. This is not a new production policy.
            settings["policy"]["rules"][0]["requiresApproval"]=False
            cfg.write_text(json.dumps(settings))
            eng=start_engine();gw=start_gateway()
            time.sleep(.5)
            assert ledger()==["approved"]
            approve(aid,True)
            a=wait_audit("restart")
            assert a["executions"][0]["status"]=="COMPLETED" and len(a["executions"])==1
            assert ledger()==["approved","restart"]
            print("PASS pending mandatory invocation retains gate across engine/gateway restart and weaker fixture config",flush=True)
            try:fut.result(timeout=2)
            except Exception:pass  # original transport was interrupted; audit is authoritative
            stop(gw);stop(eng);eng=start_engine();gw=start_gateway()
            assert audit("restart")["executions"][0]["status"]=="COMPLETED"
            assert ledger()==["approved","restart"]
            read=call("read_ledger","read")
            assert read["status"]=="COMPLETED" and read["result"]["content"][0]["text"]=="approved\nrestart\n"
            print("PASS completed audit and actual target ledger preserved after second restart; no extra observed write",flush=True)
        print("PASS local engine smoke (orderly restarts, not arbitrary crash/exactly-once)",flush=True)
    except BaseException:
        # Print only these dummy fixture logs, bounded, for local test diagnosis.
        for name in ("gateway.log","engine.log"):
            p=dirpath/name
            if p.exists(): print(f"\n--- {name} (tail) ---\n"+p.read_text(errors="replace")[-5000:])
        raise
    finally:
        for p in reversed(procs):stop(p)


if __name__=="__main__":
    if not __debug__: raise SystemExit("Run without Python optimization; checks must remain enabled")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restate-server",required=True,type=Path,help="Verified local executable (v1.8.2 tested)")
    args=parser.parse_args()
    engine=args.restate_server.resolve(strict=True)
    if not engine.is_file() or not os.access(engine,os.X_OK):
        parser.error("Provide executable Restate server binary")
    repo=Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix="gateway-engine-fixture-") as d:
        smoke(engine,repo,d)
