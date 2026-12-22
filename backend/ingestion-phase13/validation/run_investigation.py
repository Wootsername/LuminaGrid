"""Run a fixed Windows experiment and retain only allowlisted diagnostics."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import json
import os
import re
import statistics
import subprocess
import sys
import time

here = Path(__file__).resolve().parent
root = here.parents[2]
node = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node.exe"
pin = json.loads((root / "backend/ingestion-phase11/runtime-pin.json").read_text())
assert sha256(node.read_bytes()).hexdigest() == pin["windows_x64"]["sha256"]
test = root / "backend/ingestion-phase7/test/unit.test.cjs"
worker_probe = here / "admission-probe.cjs"
base_env = os.environ.copy()
for key in ["NODE_OPTIONS", "NODE_PATH", "DEBUG", "FIREBASE_DATABASE_URL",
            "FIREBASE_SERVICE_ACCOUNT", "FIREBASE_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS", "PHASE13_BUSY_FIRST"]:
    base_env.pop(key, None)
base_env["NODE_DISABLE_COMPILE_CACHE"] = "1"
env = {**base_env, "NODE_OPTIONS": '--require "' + worker_probe.as_posix() + '"'}
marker = "PHASE13_ADMISSION "
title = "two actual processes atomically accept one durable request and nonce"
runtime_command = ("const s=require('node:sqlite');const o=require('node:os');"
                   "const db=new s.DatabaseSync(':memory:');"
                   "console.log(JSON.stringify({node:process.version,os:o.platform(),arch:o.arch(),"
                   "logicalCpus:o.cpus().length,tempOnDriveLetter:/^[A-Z]:/i.test(o.tmpdir()),"
                   "memoryGiB:Math.round(o.totalmem()/2**30),sqlite:db.prepare('select sqlite_version() v').get().v}));"
                   "db.close()")
runtime = json.loads(subprocess.check_output([str(node), "-e", runtime_command], text=True, env=base_env))

def trial(mode, index, instrumented=True):
    began = time.perf_counter()
    command = [str(node), "--test", "--test-reporter=tap", "--test-name-pattern", title, str(test)]
    try:
        result = subprocess.run(command, cwd=here, env=env if instrumented else base_env,
                                capture_output=True, text=True, timeout=20)
    except subprocess.TimeoutExpired:
        return {"mode": mode, "index": index, "kind": "observer_timeout", "pass": False,
                "ms": round((time.perf_counter()-began)*1000, 3)}
    taps = result.stdout.splitlines()
    children = []
    for line in taps:
        if line.startswith("# " + marker):
            children.append(json.loads(line.split(marker, 1)[1]))
    passes = re.findall(r"^# pass (\d+)$", result.stdout, flags=re.M)
    fails = re.findall(r"^# fail (\d+)$", result.stdout, flags=re.M)
    totals = re.findall(r"^# tests (\d+)$", result.stdout, flags=re.M)
    passed = result.returncode == 0 and totals == ["1"] and passes == ["1"] and fails == ["0"]
    return {"mode": mode, "index": index, "pass": passed, "testExit": result.returncode,
            "ms": round((time.perf_counter()-began)*1000, 3),
            "originalParentChildFailed": "error: 'child failed'" in result.stdout,
            "children": children}

groups = [
    ("original_uninstrumented", 12, 1, False),
    ("instrumented_serial", 24, 1, True),
    ("instrumented_three_parallel", 36, 3, True),
]
control_only = sys.argv[1:] == ["--busy-first-control"]
if control_only:
    env["PHASE13_BUSY_FIRST"] = "1"
    groups = [("busy_first_same_5000ms_three_parallel", 36, 3, True)]

trials = []
summaries = []
for mode, count, concurrency, instrumented in groups:
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        selected = list(pool.map(lambda index: trial(mode, index, instrumented), range(1, count+1)))
    trials.extend(selected)
    children = [event for trial_result in selected for event in trial_result.get("children", [])
                if event["type"] == "close"]
    summary = {"mode": mode, "planned": count, "overlap_cap": concurrency,
               "passed": sum(t["pass"] for t in selected), "failed": sum(not t["pass"] for t in selected),
               "child_closes": len(children), "child_nonzero_exit": sum(c["code"] != 0 for c in children),
               "median_ms": round(statistics.median(t["ms"] for t in selected), 2),
               "max_ms": max(t["ms"] for t in selected)}
    summaries.append(summary)
    print(json.dumps(summary), flush=True)
control = None if control_only else subprocess.run([str(node), str(here / "lock-control.cjs")], cwd=here, env=env,
                         capture_output=True, text=True, timeout=25, check=True)
control_result = json.loads(control.stdout) if control else None
evidence = {"scope": "Windows pinned runtime, existing Phase7 test and test-only databases",
            "runtime": runtime, "groups": summaries, "lockControl": control_result, "trials": trials}
(here / ("busy-first-control.json" if control_only else "investigation-results.json")).write_text(json.dumps(evidence, indent=2) + "\n")
print(json.dumps(control_result), flush=True)
