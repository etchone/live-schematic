# Live Schematic 交接记录

## 当前状态

后端已验收启动索引、按需解析、`-f`/`-v` 文件列表、mtime 过期、rescan 清理、信号分析、参数变体、generate 层级、函数/task 访问、逻辑块、模块变体布局、同步复位和使能，以及 HTTP 大布局文档请求上限。VS Code 扩展通过离线回归和隔离桌面自动化验收。人工体验验收待做。

Release 严格告警构建通过 18/18 组 CTest，输入检查通过 1/1 组测试，前端离线回归通过 91/91。后端使用 Slang C++ 12.2.0，只读 RTL、头文件和 v list，写入 SQLite。

详细需求、架构和设计记录见 [docs/README.md](<docs/README.md>)。扩展安装和使用见 [frontend/README.md](<frontend/README.md>)。

## 接手时需要知道的约束

- 服务默认监听 `127.0.0.1:8080`，`--port 0` 时输出实际端口。
- 启动只扫描普通源码的模块声明，不解析模块。首次请求 `GET /api/modules/<name>` 时以该模块为 top 解析依赖闭包。
- `-v` 文件只在闭包触达时解析并补录索引。未触达的 `-v` 文件不入库。
- 变体依赖文件 mtime 变化或删除时重新解析。`+incdir+`、`+define+` 或文件列表变化会使所有变体在下次请求时重算。
- 解析发布在单个事务内完成。解析或写库失败时保留上一次成功提交的数据。
- 参数覆盖只选择已经发布的变体。未知参数返回 `400`，模块或未发布组合返回 `404`，读取或 elaboration 失败返回 `422`，写库失败返回 `500`。
- 布局按模块变体保存为完整 JSON 文档，与分析结果解耦。重解析不改写布局，暂时消失的变体恢复后保留原文档。
- 逻辑块只由 REST 定义并由 SQLite 保存，后端不读取或写回 RTL 注释。

路由、状态码、表结构和分析语义以 [docs/BACKEND_ARCHITECTURE.md](<docs/BACKEND_ARCHITECTURE.md>) 为准。

## 验收命令

在工作区根目录执行。默认构建不需要任何 `-D` 参数，也不需要预先安装或指向 Slang、SQLite、Pistache、nlohmann-json：configure 时按固定版本下载进 `backend/build/_deps`，之后离线复用。

```bash
cmake -S backend -B backend/build
cmake --build backend/build --parallel 4
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build --output-on-failure
```

CoralNPU 固定样例是测试输入，不是构建依赖：构建系统不认识它。`ctest` 先运行 `backend_coralnpu_checkout` fixture setup，由 [prepare_coralnpu.py](<backend/tests/prepare_coralnpu.py>) 按固定提交下载到 `backend/build/fixtures/coralnpu`（约 30 MB）；下载失败时该步骤打印 `SKIP` 并以 0 退出，依赖它的两个用例各自跳过。本机需要代理时导出 `ALL_PROXY` 或 `https_proxy` 后重新运行。

重点回归包括 [test_on_demand.py](<backend/tests/test_on_demand.py>)、[test_rescan.py](<backend/tests/test_rescan.py>)、[test_struct_types.py](<backend/tests/test_struct_types.py>)、[test_module_layouts.py](<backend/tests/test_module_layouts.py>) 和前端 [README.md](<frontend/README.md>) 中的 `npm test`。

## 已知待确认事项

- `packed struct` 的成员级定义、成员路径和查询视图暂缓，设计入口为 [docs/STRUCT_TYPES_DESIGN.md](<docs/STRUCT_TYPES_DESIGN.md>)。
- Slang 顶层 API 不支持合成未出现的顶层参数组合。
- 额外编译选项、无默认值顶层参数和同步复位有效极性仍待确认。
- 布局并发写入、版本检查、孤儿对象清理和子模块展开上下文仍待确认。
- 普通源码 `package` 中类型变化的依赖过期范围已独立复现，恢复结构化类型节点时一并处理。

## 自动布局节点

用户已确认采用分层布局方案。首节点已用 Tarjan SCC 缩点真实环路，再在缩点 DAG 上按最长依赖路径分层；普通数据边参与层级，时钟和复位仅作控制连线。当前列内按名称稳定排序，固定坐标作为硬约束占位，自动节点避让固定和自动矩形。环内反馈网标记为 `feedback` 并路由至低于符号的底部通道；普通正交主干做非端点符号穿越检测。用户逻辑块分组暂不纳入。

首个实现节点保持 `buildScene(graph, { targets, fixed })`、`routes(scene)` 和 `liveSchematic.preview` v1 兼容，不改后端 REST、SQLite schema 或布局文档结构。自动坐标不写回布局文档，已保存坐标保持绝对位置，新节点自动放置。`routes(scene)` 会按当前节点和线路边界扩展 scene 尺寸，保证拖动后的 viewBox 不裁切；尺寸只增不减。

本节点验收覆盖以下不变量

- 普通数据边 driver 层级低于 consumer；SCC 内反馈边明确标记并走底部通道。
- 自动节点不与固定节点或其他自动节点重叠；固定节点坐标保持不变。
- 正交连线不穿过非端点符号，反馈通道低于所有符号底边。
- 输入端口在左、输出端口在右，语义相同的输入产生确定布局。
前端离线回归 **72/72 通过**（本节点当时；托管后端进程加入后共 91/91）。分轨按已占用线段选择主干和底部通道，优先保留 8 px 间距。同一线网可以共用主干，异网的正交交叉仍可能出现。拖动时连线和箭头跟随引脚实时更新。固定坐标堵住引脚或超出有限搜索范围时，仍可能出现重叠或穿箱。

隔离 VS Code 桌面自动化已直接检查 `demo` 的 SVG，初次打开、拖动保存和刷新恢复三个状态均无异网共线重叠。参见 [分轨后的全宽预览](<frontend/test/desktop/assets/screens/routes-release-20261209-222024/05-full-width-page.png>)。复跑时使用新标签保留之前的产物。

```bash
cd frontend
node test/desktop/verify-routes-local.cjs --label routes-local-$(date +%Y%m%d-%H%M%S)
```

## 桌面验收脚本

脚本在 `frontend/test/desktop/`，随仓库跟踪；重型资产（VS Code 1.149.0、Xvfb、npm 依赖）不入库，由 `setup.cjs` 一键下载重建。新环境先执行一次 `node test/desktop/setup.cjs`，已就绪时它是空操作。

`verify-desktop.cjs` 在隔离 Xvfb + 真实 VS Code 中安装 VSIX 并操作真实 webview，覆盖打包保真、网格、端口、正交连线、拖动保存、刷新恢复、源码定位和错误面板。两种模式：

```bash
cd frontend

# 外接已运行的后端（默认），脚本自己拉起被测后端
node test/desktop/verify-desktop.cjs --label desktop-ext-$(date +%Y%m%d-%H%M%S)

# 扩展托管：由扩展按 backendExecutable/filelist/database 自己拉起后端
node test/desktop/verify-desktop.cjs --hosted --label desktop-hosted-$(date +%Y%m%d-%H%M%S)
```

默认后端指向 `backend/build/http-limit-verify-20261209`（可用 `--backend` 覆盖）。运行时在 `assets/` 下生成临时工作目录、`live-schematic-<label>.vsix` 和 `screens/<label>/` 截图。`--hosted` 额外断言扩展启动的进程命令行、工作目录、自动建库、布局写入该后端，以及关闭编辑器后进程被回收；参照后端用独立 `ref.db`，不与托管后端共享 SQLite 文件。用法和资产准备见 [frontend/test/desktop/README.md](<frontend/test/desktop/README.md>)。

后续再评估层内重心排序、端口按连接位置排序和有限局部优化。用户逻辑块容器、重复名称稳定身份、布局版本检查、并发写入和负坐标语义仍列为独立待确认事项。

## HTTP 请求体上限节点

Pistache HTTP handler 的请求解析上限设置为 16 MiB。该限制按完整请求缓冲计数（请求行和头部也占用额度），所以实际请求体可用空间略小于 16 MiB。超限在 parser 层返回 413 和非空纯文本诊断，发生在路由与服务调用之前；超限写入不会改变数据库。没有为此引入自定义 parser 或 HTTP 错误栈。

新增布局文档尺寸回归：大于 1 MiB 的 JSON 文档经 `PUT /api/modules/<name>/layout` 后，通过专用 GET、模块图 GET 和 SQLite 原文均一致；超过请求限制的 PUT 返回 413，完整数据库快照和布局行保持不变。Release 严格告警独立构建通过，全量 CTest **18/18**；`backend_module_layouts` 覆盖上述场景。

本节点改动已提交。后端子模块修改为 `src/http/server.cpp` 与 `tests/test_module_layouts.py`；主仓库另有自动布局节点的前端和交接记录改动。独立构建目录为 `backend/build/http-limit-verify-20261209`。

## VSIX 重新打包

`frontend/live-schematic-0.1.0.vsix` 按当前源码重新生成（13 个运行时文件，产物与工作树逐字节一致，`src/process.js` 已入包，`test/` 被 `.vscodeignore` 排除）。VSIX 由 `frontend/.gitignore` 的 `*.vsix` 忽略，不入库，需要时用 `test/desktop/node_modules/.bin/vsce` 重新打包。打包时 `README.md` 内指向仓库的相对链接会让 vsce 报错，已改为纯文本路径。人工体验验收仍待做。

## 全新工作区无参数构建（验收进行中）

本节点把依赖获取移入 configure：`FetchContent` 固定 Slang v12.2（附注 tag 剥离到提交 `1130e4d42f799d2915b3253dfa9ff429f8cd3e14`，与旧本地前缀同一提交）、SQLite 3.46.1 amalgamation、Pistache 0.4.26 和 nlohmann-json 3.12.0；URL 依赖带 SHA256 和 `DOWNLOAD_EXTRACT_TIMESTAMP`，Slang 自己的 fmt、boost::regex、tomlplusplus、mimalloc 由它的 `external/CMakeLists.txt` 获取。工程加入 C 语言以编译 sqlite3 amalgamation；`CMAKE_POLICY_VERSION_MINIMUM=3.5` 只为放行 Pistache 内置 rapidjson 的旧版本要求。旧 CMake 中针对单 ABI 安装包修正 `SLANG_DEBUG` 的代码删除，Slang 与本工程现在在同一构建树内编译。

CoralNPU 由测试时的 fixture setup 准备，见「验收命令」一节。CTest 当前注册 20 项：18 组后端回归、`backend_coralnpu_checkout` fixture 和 `backend_coralnpu_skip_contract`。

端到端验收尚未完成。此前干净副本里无参数 configure 和构建成功过，但当时测试脚本仍是旧的 fixture 逻辑，之后加入的 fixture 改动和 `DOWNLOAD_EXTRACT_TIMESTAMP` 尚未经过一次完整构建与全量 CTest。下一步用 `git clone` 加 `git submodule update --init` 得到全新工作区，按「验收命令」复跑，把退出码、CTest 汇总和实际用例数补进本节。

## 2026-12-19 回归修复与审查

前端拖动现在在稳定画布节点捕获指针；丢失释放状态、`pointercancel` 或 capture 丢失时回滚临时坐标，不发送布局写入。`frontend/test/page.test.js` 覆盖捕获释放、丢失 `pointerup` 和取消路径。前端离线回归 **93/93** 通过。

CoralNPU fixture 下载失败和依赖用例找不到固定 checkout 时统一返回 77，CTest 将 setup、manifest 与 graph 测试标为 `Skipped`；新增 `backend_coralnpu_skip_contract` 检查返回码和 CTest 注册属性，避免离线时把未执行的覆盖误报成 Passed。独立 `BUILD_SERVER=OFF` 构建中，使用 `env PATH=/nonexistent PYTHONDONTWRITEBYTECODE=1 /usr/bin/ctest --test-dir backend/build/review-inputs-dEFTgr -R 'backend_(coralnpu|input_contract)' --output-on-failure` 验证 checkout 与 manifest 为 Skipped，输入契约和跳过契约通过。另在既有 Release 构建跳过 CoralNPU 后端用例 **16/16** 通过；新 CTest 注册尚未在完整 `BUILD_SERVER=ON` 构建中全量验收。

审查发现 `project_service.cpp` 对未命中的模块重复扫描 `-v` 文本声明，属于未量化的纯性能问题，当前无已知正确性影响。本节点不改生产代码；后续若评估，应惰性按库快照缓存并在 `admit()` 刷新时失效，同时保留 rescan 的 `gone` 保护，另补运行中 `-v` 文本变化回归和独立基准。人工体验验收及全新工作区完整构建验收仍待做。

## 2026-12-19 Filelist 热重载与兼容语法

filelist 支持 `-I path`、`-Ipath` 和 `-D NAME[=value]`、`-DNAME[=value]`，分别归一到 `+incdir+` 与 `+define+` 的同一有序配置；等价改写不使分析缓存失效。VS Code 预览 Refresh 和 Refresh 命令先调用 `POST /api/reload`，成功后只重取当前面板的模块图；首次打开、子模块读取和设置变更不触发 reload。

`POST /api/reload` 重读启动时的根与嵌套清单。有效配置未变时返回 `{"changed":false}` 且不访问数据库；变化时在单个事务中更新声明索引、清理失去清单证据的分析模块、失效依赖记录并保留布局，不执行 elaboration。候选状态读取或数据库提交失败时保留旧状态（分别返回 422/500）。当前 SQLite 连接的临时 `reload_proof` 记录尚未接纳 `-v` 声明的既有模块证明，避免连续刷新丢失清理证据；未接纳的库文件仍不进入声明索引。

真实 `fpu-tune` 工程只在 `backend/build/reload-exec/real/fpu-tune` 临时副本上验收，原始 `cvfpu.f` SHA256 前后相同。临时清单移除了 21 个 common_cells 测试平台条目和 2 个独立 `.svh` 条目，并在刷新时添加 `-I third_party/cvfpu/src/common_cells/include`。实测最初 `GET /api/modules/fpnew_top` 返回缺失 `registers.svh` 的 422；同一后端进程接受 reload（changed=true）后 graph 返回 200，包含 22 个端口、5 个实例、42 个 net、30 个 block。无改动 reload 返回 changed=false；无效清单返回 422 后旧 graph 仍可查询，PID 和监听端口全过程不变。

宏展开生成的语法节点源码位置映射到宏调用点，避免 Slang 虚拟宏 buffer 的空路径导致发布失败；`backend_macro_source_ranges` 对此回归。独立 Release 离线构建成功，全量 CTest **21/21** 通过，前端离线测试 **108/108** 通过。构建、CTest 和真实工程详细记录位于 `backend/build/reload-exec/exec/logs/`。

## 2026-12-19 SourceManager 重复输入诊断

解析阶段现在会在 Slang `SourceManager` 之前识别两类重复 RTL 输入：同一路径在 filelist 中重复列出，以及某个文件已由 `` `include `` 加载后又作为 filelist source 列出。两类错误均返回 **422**，诊断包含规范化冲突路径、`duplicate RTL source buffer` 和移除重复 filelist 条目的建议；显式头文件位于包含它的源文件之前或之后都能给出相同诊断。未知异常仍保持原有 500 行为。

`backend_preprocess` 新增回归覆盖普通头文件、纯宏头文件、两种列表顺序、重复普通源、正常共享 include、数据库快照不变，以及同一进程 reload 修复后继续查询。后端 `.build/` 已加入 `backend/.gitignore`。独立构建成功，定向回归 **1/1**，全量 CTest **21/21** 通过。
