# 负极颗粒快充试验台（Fast-Charge Bench）

按电芯当前内部浓度场排充放电段、试算最快充到目标 SOC 时长的网页台架。
求解核心为 **C++17**（无第三方依赖，进程峰值 RSS ≈ 10 MiB，满足 ≤ 32 MiB），
外层是 **Node.js 零依赖 HTTP 服务 + 原生 Canvas 仪表盘**，可用 **Docker Compose** 一键启动。

## 题目数值约定

- 颗粒取无量纲球 `r ∈ [0,1]`，浓度 `x(r,t)`：

  \[
  x_t = \tfrac12\, r^{-2}(r^2 x_r)_r,\qquad
  \tfrac12\, x_r(1,t) = \frac{I}{3}
  \]

  `I` 为倍率（C，充电为正、放电为负；时间单位 h，故 `I·τ` 即 SOC 增量），
  球心由正则条件 `r² x_r → 0` 封闭。
- SOC 为体积平均：`SOC = 3∫₀¹ x(r,t) r² dr`。离散守恒保证
  `SOC − (x₀ + Σ I·τ)` 误差在机器精度（实测 ~1e-15，要求 ≤ 1e-9）。
- 表面安全窗口 `x(1,t) ∈ [0.02, 0.9]`：提交段 `(I,τ)` 途中一旦越界即**拒收且状态不变**。
- 电芯可复位为均匀场 `x ≡ x₀`；接受的段存为新状态，写入 `data/state.json`，**重启仍在**。
- 试算策略（只读，不改状态）：从当前状态以不超过上限 `Imax` 的倍率恒流充电，
  表面达到 `0.9` 后切换为**表面定浓度控制**、反解电流并降流，直到 SOC 达目标；
  返回 `总时长 / 转保持时刻 / 末倍率`。
- **40 与 80 壳层结果并列展示，以细档 N=80 为准。**

## 题面参考算例（本实现实测，N=80）

| 算例 | 题面期望（容差） | 本实现 N=80 | 判定 |
|---|---|---|---|
| 复位 x₀=0.1，Imax=2C，目标 0.8：总时长 | 0.446 h（±0.002） | 0.44627 h | ✅ |
| 同上：转保持时刻 | 0.271 h（±0.002） | 0.27094 h | ✅ |
| 同上：末倍率 | 0.50 C（±0.01） | 0.5014 C | ✅ |
| 复位 x₀=0.4，2C→0.8：总时长 | 0.282 h（±0.002） | 0.28213 h | ✅ |
| 复位 0.1 → 先充 2C×0.15 h（接受，SOC=0.4）→ 从该状态试算 | 0.296 h（±0.002） | 0.29627 h | ✅ |
| 复位 0.1 → 提交 3C×0.2 h | 拒收 | 表面 max=1.0736，t≈0.1484 h 越 0.9，拒收且状态不变 | ✅ |

N=40 与 N=80 差异 < 5e-4 h（双档均返回、页面并列）。

## 目录结构

```
/workspace
├── Dockerfile                # 多阶段：gcc 编译 C++ 核心 → node:22-slim 运行
├── docker-compose.yml        # 一键启动，8080 端口，./data 持久化
├── package.json              # 仅脚本，无运行时依赖
├── core/
│   ├── solver.cpp            # C++17 求解核心（FV + 向后欧拉 + Thomas + 保持控制）
│   └── Makefile              # make / make selftest
├── server/
│   └── server.js             # Node HTTP API、静态托管、状态持久化、双档编排
├── web/
│   ├── index.html            # 仪表盘（中文）
│   ├── app.js                # API 调用 + Canvas 图表 + 验收回归面板
│   ├── styles.css
│   └── favicon.svg
├── test/
│   ├── acceptance.py         # 验收脚本（HTTP 或直连 C++ 核心，stdlib）
│   └── ui_smoke.mjs          # 可选 Playwright 浏览器冒烟（需自行安装 playwright）
├── data/                     # compose 绑定挂载的状态目录（运行后生成 state.json）
└── evidence/                  # 本次验证证据（自测输出、验收报告、截图、重启记录）
```

## 方式一：Docker Compose（推荐）

```bash
cd /workspace
docker compose up --build
# 浏览器打开 http://localhost:8080
```

- 容器内服务监听 `0.0.0.0:8080`，compose 映射宿主 `8080`。
- 状态持久化在宿主 `./data/state.json`（绑定挂载到容器 `/app/data`）。
  `docker compose restart`、`docker compose down && docker compose up` 后状态保留。
- 镜像多阶段构建：构建期用 `gcc:12-bookworm` 编译并 strip 核心；
  运行期基于 `node:22-bookworm-slim`，以非 root 用户 `node` 运行。
- 健康检查：`GET /api/health`。

> 若 8080 端口被占用，可改 `docker-compose.yml` 的端口映射（如 `"18080:8080"`）。

## 方式二：本地直接运行（无需 Docker）

需要 `g++`（C++17）与 Node.js ≥ 18。

```bash
make -C core                 # 生成 core/build/solver
make -C core selftest        # 核心内置题面算例自检（退出码 0 = 全通过）

DATA_DIR=./data PORT=8080 node server/server.js
# 打开 http://localhost:8080
```

`CORE_BIN` 环境变量可指定核心二进制路径（默认依次找 `core/solver`、`core/build/solver`）。

## HTTP API

所有请求/响应均为 JSON。业务级拒收返回 **HTTP 200 + `{"ok":false,"rejected":true,...}`**，
便于脚本直接读取；参数错误返回 400。

### `GET /api/health`
服务与核心状态、双档网格、默认参数。

### `GET /api/state`
当前持久化状态：`{state:{N:80, x0, profile:[80], soc, surface, log:[...]}}`。

### `POST /api/reset`
```json
{"x0": 0.1}
```
替换为均匀场并持久化。`x0 ∈ [0,1]`。

### `POST /api/segment`
```json
{"I": 2, "tau": 0.15}      // I: C 倍率（负=放电），tau: 小时
```
- 接受：`{ok:true, accepted:true, state:{...新状态...}, grid40:{...}, grid80:{...}, balanceErr}`
- 越界拒收：`{ok:false, rejected:true, reason:"surface_above_upper|surface_below_lower",
  grid40, grid80, state:{...原状态...}}`，服务端不写盘。

### `POST /api/plan`
```json
{"Imax": 2, "target": 0.8}                 // 从当前持久化状态试算（默认，不改状态）
{"x0": 0.1, "Imax": 2, "target": 0.8}      // 或从均匀场试算
{"profile": [ ...80 floats... ], ...}       // 或给定浓度场
```
响应关键字段：
```json
{
  "ok": true, "authoritative": "80",
  "result": {"total_h": 0.44627, "switch_h": 0.27094, "final_rate_c": 0.5014,
             "soc_end": 0.8, "traj": [[t,soc,xs,I,phase], ...]},
  "grid40": {"N":40, "total": ..., "switchTime": ..., "finalI": ..., "traj":[...]},
  "grid80": {"N":80, ...},
  "state": {...当前持久化状态（未改变）...}
}
```
也支持 GET：`GET /api/plan?x0=0.4&Imax=2&target=0.8`。
别名路由：`/api/reset-cell`、`/api/submit-segment`、`/api/charge-plan` 等。

## 验收脚本

```bash
# 对运行中的服务（HTTP 全链路，含拒收后状态不变、双档、守恒）
python3 -I test/acceptance.py --mode http --url http://127.0.0.1:8080 \
  --output "$SOLO_CHECK_OUTPUT_DIR/acceptance_http"

# 不依赖服务，直接驱动 C++ 核心二进制
python3 -I test/acceptance.py --mode core \
  --core /workspace/core/build/solver \
  --output "$SOLO_CHECK_OUTPUT_DIR/acceptance_core"

# 核心内置自检（含容差判定与退出码）
/workspace/core/build/solver --selftest
```

脚本输出 `acceptance_report.json` 与 `acceptance.log`，全部通过时退出码 0。
网页内“题目验收算例（真实 API 回归）”面板的“运行全部”按钮执行同一组场景并显示 PASS/FAIL。

## 数值方法要点

1. **有限体积壳层离散**：N 个等厚球壳，面半径 `r_j=j/N`，壳权重 `w_i = r_{i+1}³ − r_i³`；
   内面 `r=0` 通量项自动消失，外面用给定梯度 `g_N=2I/3`（由 `½x_r=I/3`）。
2. **守恒性**：`Σ w_i dx_i/dt = I`，故后向欧拉每步精确满足
   `SOC^{n+1} − SOC^n = I·Δt`（实测误差 ~1e-15）。
3. **时间推进**：后向欧拉 + 三对角 Thomas 求解，无条件稳定；段积分步长上限 2e-4 h，
   越界时刻用步内线性插值 + 根精化。
4. **切换时刻/终点精化**：定位到跨限步后做 44 次二分（单步 BE 求值），
   因此 `socEnd` 精确落在目标、切换时刻误差远小于容差。
5. **保持段控制**：把表面外推值 `x_s = x_{N-1} + I/(3N)` 钉在 0.9，
   与 BE 线性系统联立解出标量控制电流 `I(t)`（即“保持该值降流”），
   末步对 SOC=目标 做二分得到末倍率。
6. **双档**：同一请求分别以 N=40/80 求解；状态规范档为 N=80，N=40 通过
   体积加权重叠投影得到（保持 SOC），页面并列、以细档判定。

## 内存

核心为单进程短生命周期 CLI（每次请求由 Node 拉起，处理完即退出）。
`rusage` 实测峰值 RSS ≈ **10.4 MiB**（含动态链接器与 libstdc++），远低于 32 MiB 上限；
单次求解 N=80、约数千步，耗时毫秒级。

## 验证证据

见 `evidence/`：核心自检输出、HTTP/Core 验收 JSON 报告、重启持久化指纹记录、
Playwright 浏览器冒烟截图与控制台记录。
