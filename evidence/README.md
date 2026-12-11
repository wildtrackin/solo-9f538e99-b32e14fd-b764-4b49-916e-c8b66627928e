# 验证证据清单（Verification Evidence）

所有证据均在交付环境中实际运行生成（2026-12-11，Debian 12 + g++ 12.2 + Node v22.23.4）。

## 关键结果（与题面容差对照）

| 场景 | 题面期望 | 实测（N=80 细档） | 容差 | 结论 |
|---|---|---|---|---|
| 复位 0.1，2C→SOC0.8 总时长 | 0.446 h | **0.44627 h** | ±0.002 | PASS |
| 同上 转保持时刻 | 0.271 h | **0.27094 h** | ±0.002 | PASS |
| 同上 末倍率 | 0.50 C | **0.5014 C** | ±0.01 | PASS |
| 复位 0.4，2C→0.8 总时长 | 0.282 h | **0.28213 h** | ±0.002 | PASS |
| 复位 0.1→2C×0.15h 接受→试算 | 0.296 h | **0.29627 h** | ±0.002 | PASS |
| 2C×0.15h 电量守恒 | ≤1e-9 | **5.8e-15** | 1e-9 | PASS |
| 3C×0.2h（复位 0.1） | 拒收 | 表面 max **1.0736**，t≈**0.1484 h** 越 0.9，拒收且状态不变 | — | PASS |
| 40/80 双档并列 | 均返回、细档为准 | N40/N80 数值差 < 5e-4 h | — | PASS |
| C++ 核心内存 | ≤32 MiB | 峰值 RSS **≈10.2 MiB**；`ulimit -v 32768` 通过 | 32 MiB | PASS |

## 文件说明

- `core_selftest.txt` — `core/build/solver --selftest` 完整输出：N=40/80 两档对全部题面算例的 PASS/FAIL 判定与退出码 0。
- `core_memory.txt` — 峰值 RSS（wait4 rusage）、`/proc` 采样、32 MiB 虚拟内存硬限测试、动态依赖（仅 libc）。
- `acceptance_http/` — 对运行中的 Node 服务走真实 HTTP API 的验收：
  - `acceptance_report.json`（7 项检查，`all_pass: true`）、`acceptance.log`；
  - 控制台镜像见 `../acceptance_http.console.txt`。
- `acceptance_core/` — 不经过 HTTP、直接驱动 C++ 二进制 JSON 协议的验收（6 项，`all_pass: true`），
  控制台镜像 `../acceptance_core.console.txt`。
- `restart_persistence.log` — 重启持久化实测：复位 0.1 + 接受 2C×0.15h（SOC=0.4，非均匀场），
  记录 `state.json` 中 80 壳层 profile 的 SHA-256；杀死并重启服务（同一 DATA_DIR）后指纹完全一致，
  且从恢复状态试算复现 0.2963 h。
- `server_final.log` / `server_final_restart.log` — 最终服务两次启动日志（含核心路径、网格、数据目录）。
- `api_reset_0.1.json`、`api_plan_c1_summary.json`、`api_segment_reject_3C02.json` — 典型 API 响应归档。
- `ui-smoke/` — 真实无头 Chromium（Playwright，Chromium 131）浏览器冒烟：
  - `ui_smoke_report.json`：`pass: true`，`consoleErrors: []`、`pageErrors: []`；
  - `01-landing.png` 首页、`02-acceptance.png` 页内“运行全部”4/4 PASS、
    `03-rejection.png` 3C×0.2h 拒收横幅与调度/曲线；
  - `../ui_smoke.log` 为运行文本记录。
  - 说明：截图中的中文字形由测试环境临时安装的文泉驿字体提供（仅影响截图字体，不影响页面文本与判定；
    评审浏览器/容器若有 CJK 字体即正常显示）。

## 复现方式

```bash
# 1) C++ 核心自检 + 内存
make -C /workspace/core && /workspace/core/build/solver --selftest

# 2) 启动服务（Docker Compose 或本地）
cd /workspace && docker compose up --build        # 然后访问 http://localhost:8080
# 或：make -C core && DATA_DIR=./data PORT=8080 node server/server.js

# 3) 验收脚本（HTTP 全链路；服务未启动时 --mode auto 会回退到核心直连）
python3 -I /workspace/test/acceptance.py --mode http --url http://127.0.0.1:8080 \
  --output /tmp/acceptance_http
python3 -I /workspace/test/acceptance.py --mode core \
  --core /workspace/core/build/solver --output /tmp/acceptance_core

# 4) 浏览器冒烟（可选，需自行安装 playwright + chromium）
PLAYWRIGHT_PKG=/path/to/node_modules/playwright \
  node /workspace/test/ui_smoke.mjs --base http://127.0.0.1:8080 --out /tmp/ui-smoke
```

> 本交付容器内没有 docker CLI / daemon，因此未在本机执行 `docker compose build`；
> `docker-compose.yml` 已用 YAML 解析器校验，Dockerfile 的编译命令与本地 `make`（同一 g++ 版本、
> 同一 C++17  flags 与静态运行时链接）一致，运行时仅依赖 Node 内置模块与 libc。
