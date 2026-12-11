#!/usr/bin/env python3
"""
Acceptance / regression checks for the fast-charge bench.

Runs the exact scenarios from the task statement:

  1. reset uniform x0=0.1, Imax=2C, target SOC=0.8
       -> total 0.446 h (+-0.002), switch 0.271 h (+-0.002), final I 0.50 C (+-0.01)
  2. reset uniform x0=0.4 -> total 0.282 h (+-0.002)
  3. reset 0.1 -> accept segment 2C * 0.15 h -> trial from stored state
       -> total 0.296 h (+-0.002); SOC - (x0 + sum I*tau) <= 1e-9
  4. reset 0.1 -> submit 3C * 0.2 h -> rejected, state unchanged
  Plus: N=40 and N=80 results are both present; N=80 is authoritative.

Modes:
  --url http://127.0.0.1:8080   drive the running Docker/Node bench over HTTP
  --core /path/to/solver        drive the C++ core binary directly over JSON
  --output DIR                  write acceptance_report.json + .log (default:
                                $SOLO_CHECK_OUTPUT_DIR or /tmp/solo-check.<pid>)

Stdlib only; safe to run with `python3 -I`.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

T_TOL = 0.002
I_TOL = 0.01
BAL_TOL = 1e-9
EXPECT = {
    "c1": {"total": 0.446, "switch": 0.271, "finalI": 0.50},
    "c2": {"total": 0.282},
    "c3": {"total": 0.296},
}


class Reporter:
    def __init__(self, out_dir):
        self.out_dir = out_dir
        os.makedirs(out_dir, exist_ok=True)
        self.lines = []
        self.results = []
        self.t0 = time.time()

    def log(self, msg=""):
        print(msg)
        self.lines.append(msg)

    def record(self, cid, name, ok, detail, measured=None):
        row = {"case": cid, "name": name, "pass": bool(ok), "detail": detail,
               "measured": measured, "elapsed_s": round(time.time() - self.t0, 3)}
        self.results.append(row)
        self.log(f"[{'PASS' if ok else 'FAIL'}] {cid} {name} :: {detail}")
        return ok

    def write(self, mode, target):
        report = {
            "mode": mode, "target": target,
            "all_pass": all(r["pass"] for r in self.results) and bool(self.results),
            "checks": self.results,
            "tolerances": {"time_h": T_TOL, "rate_c": I_TOL, "balance": BAL_TOL},
        }
        with open(os.path.join(self.out_dir, "acceptance_report.json"), "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
        with open(os.path.join(self.out_dir, "acceptance.log"), "w", encoding="utf-8") as f:
            f.write("\n".join(self.lines) + "\n")
        return report


# ---------------------------------------------------------------------------
# HTTP driver
# ---------------------------------------------------------------------------
class HttpDriver:
    def __init__(self, base):
        self.base = base.rstrip("/")

    def _req(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            try:
                return json.loads(raw)
            except Exception:
                return {"ok": False, "error": f"HTTP {e.code}: {raw[:300]}"}

    def health(self):
        return self._req("GET", "/api/health")

    def state(self):
        return self._req("GET", "/api/state")["state"]

    def reset(self, x0):
        return self._req("POST", "/api/reset", {"x0": x0})["state"]

    def segment(self, I, tau):
        return self._req("POST", "/api/segment", {"I": I, "tau": tau})

    def plan(self, **kw):
        return self._req("POST", "/api/plan", kw)


# ---------------------------------------------------------------------------
# Direct C++ core driver (same JSON protocol the server uses)
# ---------------------------------------------------------------------------
class CoreDriver:
    def __init__(self, bin_path):
        self.bin = bin_path

    def call(self, req):
        p = subprocess.run([self.bin], input=json.dumps(req), capture_output=True,
                          text=True, timeout=60)
        if p.returncode not in (0, 1) or not p.stdout.strip():
            raise RuntimeError(f"core exited {p.returncode}: {p.stderr[:300]}")
        return json.loads(p.stdout)

    def health(self):
        return {"ok": True, "core": {"available": os.path.exists(self.bin), "language": "C++17"}}

    def reset(self, x0):
        r = self.call({"cmd": "reset", "N": 80, "x0": x0})
        return {"profile": r["profile"], "soc": r["soc"], "x0": x0, "N": 80}

    def segment(self, I, tau, state):
        return self.call({"cmd": "segment", "N": 80, "profile": state["profile"],
                          "I": I, "tau": tau})

    def plan(self, state=None, x0=None, Imax=2.0, target=0.8):
        req = {"cmd": "plan", "Imax": Imax, "target": target}
        if x0 is not None:
            req["x0"] = x0
        else:
            req["N"] = 80
            req["profile"] = state["profile"]
        r80 = self.call(dict(req, N=80))
        r40 = self.call(dict(req, N=40))
        return {"ok": True, "grid80": r80, "grid40": r40}

    def state(self):
        # core mode keeps state inside the script
        return self._state


# ---------------------------------------------------------------------------
# Shared scenario checks
# ---------------------------------------------------------------------------
def check_dual_grids(rep, plan_resp, cid):
    g40, g80 = plan_resp.get("grid40"), plan_resp.get("grid80")
    ok = bool(g40 and g40.get("ok") and g80 and g80.get("ok") and
              g40.get("N") == 40 and g80.get("N") == 80)
    rep.record(cid + "-grids", "40/80 双档并列且均成功（细档 N=80）", ok,
               f"N40 total={g40 and g40.get('total'):.4f} / N80 total={g80 and g80.get('total'):.4f}",
               {"n40": g40 and g40.get("total"), "n80": g80 and g80.get("total")})
    return ok


def run_http(rep, url):
    drv = HttpDriver(url)
    h = drv.health()
    rep.log(f"health: {json.dumps(h, ensure_ascii=False)[:240]}")
    if not h.get("ok"):
        rep.record("health", "服务健康检查", False, str(h))
        return False

    # Case 1
    drv.reset(0.1)
    p1 = drv.plan(Imax=2, target=0.8)
    check_dual_grids(rep, p1, "c1")
    g = p1["grid80"]
    m1 = {"total": g["total"], "switch": g["switchTime"], "finalI": g["finalI"]}
    ok1 = (abs(m1["total"] - EXPECT["c1"]["total"]) <= T_TOL and
           abs(m1["switch"] - EXPECT["c1"]["switch"]) <= T_TOL and
           abs(m1["finalI"] - EXPECT["c1"]["finalI"]) <= I_TOL)
    rep.record("c1", "复位0.1 + 2C上限 + 目标0.8", ok1,
               f"total={m1['total']:.4f} (期望0.446±{T_TOL})  "
               f"switch={m1['switch']:.4f} (期望0.271±{T_TOL})  "
               f"Ifinal={m1['finalI']:.4f} (期望0.50±{I_TOL})", m1)

    # Case 2
    drv.reset(0.4)
    p2 = drv.plan(Imax=2, target=0.8)
    g2 = p2["grid80"]
    ok2 = abs(g2["total"] - EXPECT["c2"]["total"]) <= T_TOL
    rep.record("c2", "复位0.4 + 2C -> 0.8", ok2,
               f"total={g2['total']:.4f} (期望0.282±{T_TOL})  switch={g2['switchTime']:.4f} "
               f"Ifinal={g2['finalI']:.4f}", {"total": g2["total"]})

    # Case 3
    st0 = drv.reset(0.1)
    seg = drv.segment(2.0, 0.15)
    seg_ok = bool(seg.get("ok") and seg.get("accepted"))
    bal = abs(seg.get("balanceErr", 1.0))
    soc_gain_ok = abs(seg["grid80"]["socAfter"] - 0.4) < 1e-9 if seg_ok else False
    rep.record("c3-seg", "2C×0.15h 段被接受", seg_ok and soc_gain_ok,
               f"accepted={seg.get('accepted')} socAfter={seg.get('grid80',{}).get('socAfter')} "
               f"balanceErr={seg.get('balanceErr'):.2e}", {"balanceErr": seg.get("balanceErr")})
    bal_ok = bal <= BAL_TOL
    rep.record("c3-balance", "SOC = x0 + 累计电量 (≤1e-9)", bal_ok,
               f"|SOC_after - (x0 + I*tau)| = {bal:.3e}", {"err": bal})
    p3 = drv.plan(Imax=2, target=0.8)  # from persisted state
    g3 = p3["grid80"]
    ok3 = abs(g3["total"] - EXPECT["c3"]["total"]) <= T_TOL
    rep.record("c3", "预充 2C×0.15h 后从当前状态试算", ok3,
               f"total={g3['total']:.4f} (期望0.296±{T_TOL}) switch={g3['switchTime']:.4f} "
               f"Ifinal={g3['finalI']:.4f}", {"total": g3["total"]})

    # Case 4: rejection + unchanged state
    before = drv.reset(0.1)
    before_prof = json.dumps(drv.state()["profile"])
    rej = drv.segment(3.0, 0.2)
    after = drv.state()
    after_prof = json.dumps(after["profile"])
    rejected = rej.get("ok") is False and rej.get("rejected") is True
    unchanged = before_prof == after_prof and abs(after["soc"] - 0.1) < 1e-12
    g4 = rej.get("grid80", {})
    rep.record("c4", "3C×0.2h 被拒且状态不变", rejected and unchanged,
               f"rejected={rej.get('rejected')} reason={rej.get('reason')} "
               f"surfaceMax={g4.get('surfaceMax'):.4f} cross={g4.get('crossTime')} "
               f"stateUnchanged={unchanged}",
               {"surfaceMax": g4.get("surfaceMax"), "crossTime": g4.get("crossTime")})

    # Persistence file sanity (state endpoint carries file path)
    rep.log(f"state file on server: {h.get('stateFile')}")
    return True


def run_core(rep, bin_path):
    drv = CoreDriver(bin_path)
    h = drv.health()
    rep.log(f"core: {bin_path} available={h['core']['available']}")
    if not h["core"]["available"]:
        rep.record("core", "C++ binary exists", False, bin_path)
        return False

    # Case 1 via explicit x0 (uniform)
    p1 = drv.plan(x0=0.1)
    check_dual_grids(rep, p1, "c1")
    g = p1["grid80"]
    m1 = {"total": g["total"], "switch": g["switchTime"], "finalI": g["finalI"]}
    ok1 = (abs(m1["total"] - EXPECT["c1"]["total"]) <= T_TOL and
           abs(m1["switch"] - EXPECT["c1"]["switch"]) <= T_TOL and
           abs(m1["finalI"] - EXPECT["c1"]["finalI"]) <= I_TOL)
    rep.record("c1", "core: 复位0.1 试算", ok1,
               f"total={m1['total']:.4f} switch={m1['switch']:.4f} Ifinal={m1['finalI']:.4f}", m1)

    # Case 2
    p2 = drv.plan(x0=0.4)
    ok2 = abs(p2["grid80"]["total"] - EXPECT["c2"]["total"]) <= T_TOL
    rep.record("c2", "core: 复位0.4 试算", ok2,
               f"total={p2['grid80']['total']:.4f}", {"total": p2["grid80"]["total"]})

    # Case 3: stateful segment then plan from returned profile
    st = drv.reset(0.1)
    seg = drv.segment(2.0, 0.15, st)
    bal = abs(seg["balanceErr"])
    seg_ok = seg["accepted"] and bal <= BAL_TOL and abs(seg["socAfter"] - 0.4) < 1e-9
    rep.record("c3-seg", "core: 2C×0.15h 接受 + 守恒", seg_ok,
               f"accepted={seg['accepted']} socAfter={seg['socAfter']:.6f} err={bal:.2e}",
               {"balanceErr": bal})
    st["profile"] = seg["profile"]
    p3 = drv.plan(state=st)
    ok3 = abs(p3["grid80"]["total"] - EXPECT["c3"]["total"]) <= T_TOL
    rep.record("c3", "core: 预充后试算 0.296", ok3,
               f"total={p3['grid80']['total']:.4f}", {"total": p3["grid80"]["total"]})

    # Case 4
    st4 = drv.reset(0.1)
    prof_before = json.dumps(st4["profile"])
    rej = drv.segment(3.0, 0.2, st4)
    rep.record("c4", "core: 3C×0.2h 拒收", (not rej["accepted"]) and rej["surfaceMax"] > 0.9,
               f"accepted={rej['accepted']} max={rej['surfaceMax']:.4f} cross={rej['crossTime']:.4f}",
               {"surfaceMax": rej["surfaceMax"]})
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=os.environ.get("BENCH_URL", "http://127.0.0.1:8080"))
    ap.add_argument("--core", default=os.environ.get("SOLVER_BIN", "/workspace/core/build/solver"))
    ap.add_argument("--mode", choices=["auto", "http", "core"], default="auto")
    default_out = os.environ.get("SOLO_CHECK_OUTPUT_DIR") or tempfile.mkdtemp(prefix="solo-check.")
    ap.add_argument("--output", default=default_out)
    args = ap.parse_args()

    rep = Reporter(args.output)
    rep.log(f"acceptance run at {time.strftime('%Y-%m-%d %H:%M:%S')} output={args.output}")

    mode = args.mode
    if mode == "auto":
        try:
            with urllib.request.urlopen(args.url + "/api/health", timeout=3) as r:
                if r.status == 200:
                    mode = "http"
        except Exception:
            mode = "core"
    rep.log(f"mode={mode} target={args.url if mode == 'http' else args.core}")

    try:
        if mode == "http":
            run_http(rep, args.url)
        else:
            run_core(rep, args.core)
    except Exception as e:
        rep.record("fatal", "runner exception", False, repr(e))
        raise

    report = rep.write(mode, args.url if mode == "http" else args.core)
    rep.log("\n" + ("ALL ACCEPTANCE CHECKS PASSED" if report["all_pass"] else "SOME CHECKS FAILED"))
    return 0 if report["all_pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
