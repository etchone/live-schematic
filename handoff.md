# Live Schematic 交接记录

## 当前状态

后端已支持启动索引、按需解析、嵌套 `-f`/`-v` 文件列表、v list 整行 `//` 注释与 `+undefine+`、VCS 单编译单元宏语义与 incdir 优先的 include 查找、mtime 过期、rescan 清理、信号分析、参数变体、generate 层级、函数/task 访问、逻辑块单归属与稳定 id、首次发布自动创建逻辑块（相邻 assign/always、generate/for 层级、作用域路径+行区间命名）、模块变体布局、同步复位、使能、文件列表热重载、宏展开源码映射、重复 RTL 输入诊断，以及端口/线网的可空源码范围和按参数变体查询的模块/实例/端口/线网/功能块源码端点。VS Code 扩展支持模块预览、多选与多选拖动、逻辑块创建/重命名/移出成员、展开框/折叠卡片与边界引脚、拖动布局保存、刷新恢复、托管后端和源码定位；预览支持双击端口、实例、功能块和线网跳转 RTL；自动排版在放置阶段把逻辑块层级作为硬约束（展开框/折叠卡片/空块占位避让，固定坐标保持，布线避让折叠按钮与空块占位），初始渲染使用块约束和布线感知后的实例摆放；已移除图例、端口方向标签、功能块副标题、未解析说明文字、正常布局徽标和 Ready 汇总，拖动不打开属性面板也不触发文本选择，属性面板改为不挤压画布的右侧浮层。

最近记录：后端单编译单元、v list 注释、incdir 优先与 `+undefine+` 节点验收通过，执行代理 `backend/build/single-unit-exec` 与主代理全新目录 `backend/build/single-unit-lead` 均 Release 离线配置/构建通过，后端全量 CTest 各 **20 通过 / 0 失败 / 3 跳过**（CoralNPU 三例因本机无网络跳过）。前端离线回归 **244/244**、隔离桌面自动化 `verify-desktop`/`verify-routes-local`（`desktop-block-lead-20261222-004749`、`routes-block-lead-20261222-004812`）与真实 `cvfpu.f` 排版指标（`fpnew_top` 13 自动块、1668×3524；`fpnew_fma` 14 组、10092×4196；路由不变量零违规）保持 auto-logic 节点结果，本节点未重跑前端。真实 golden vlst 验证待在能访问 CoralNPU 的主机补做。设计与验收见 [docs/AUTO_LOGIC_BLOCKS_DESIGN.md](<docs/AUTO_LOGIC_BLOCKS_DESIGN.md>)、[docs/BLOCK_AWARE_LAYOUT_DESIGN.md](<docs/BLOCK_AWARE_LAYOUT_DESIGN.md>)、[docs/BACKEND_ARCHITECTURE.md](<docs/BACKEND_ARCHITECTURE.md>)。人工体验验收仍需补做。详细需求和架构见 [docs/README.md](<docs/README.md>)，扩展安装和前端测试见 [frontend/README.md](<frontend/README.md>)。

## 接手约束

- 后端默认监听 `127.0.0.1:8080`，`--port 0` 输出实际端口。
- 当前 schema 版本为 12；旧数据库拒绝启动，需删除重建（无历史迁移）。
- 启动只扫描普通源码的模块声明；首次请求模块时按需解析依赖闭包。`-v` 文件在闭包触达时解析并补录索引。
- 变体依赖文件 mtime、文件列表、`+incdir+`/`-I`、`+define+`/`-D` 或 `+undefine+` 变化后，在下次请求时重新计算。
- v list 整行 `//` 注释和 C/C++ 扩展名条目（DPI 源）被忽略；`+define+`/`+undefine+` 按宏名归一为最终状态（最后一个操作生效，未知名无操作）。`` `include`` 先查 `+incdir+`/`-I` 目录，再回退到包含文件所在目录（VCS 语义）。普通源码按清单顺序为一个编译单元：文件内 `` `define``/`` `undef`` 对其后文件可见，`$unit` 声明跨文件可见，`+define+`/`-D` 预定义优先于同名文件内 `` `define``；`-v` 文件位于普通源码之后，include 文件不单独成单元（模块体内的片段头文件照常解析）。
- 变体依赖包含 v list 中排在自身源码之前的全部设计源文件（头文件声明的模块依赖全部）；前序文件变化后直接请求其非默认变体会按默认参数重解析，无法复现时 `404`，行与布局保留至 rescan 清理。
- 构建盘用户配额约 300–400 MB：新构建目录只能 `-DCMAKE_BUILD_TYPE=Release`（RelWithDebInfo 需约 2 GB），并用 `-DFETCHCONTENT_FULLY_DISCONNECTED=ON` 与 `-DFETCHCONTENT_SOURCE_DIR_<NAME>=backend/build/_deps/<name>-src`（slang、sqlite、pistache、nlohmann_json、fmt、boost_regex、mimalloc、tomlplusplus）离线配置；无网络时 CoralNPU 三例 SKIP。
- 解析发布在单个事务内完成；解析或写库失败时保留上一次成功提交的数据。
- 参数覆盖只选择已发布变体；错误状态码和接口语义以 [docs/BACKEND_ARCHITECTURE.md](<docs/BACKEND_ARCHITECTURE.md>) 为准。
- 端口和线网的 `source` 可为 `null`；源码端点接受与模块图相同的参数变体查询。无定位时前端显示 warning，不打开文档；无定位不伪造行号。
- 布局按模块变体保存为完整 JSON 文档，与分析结果解耦；重解析不改写布局，自动坐标不写回文档。前端在 `liveSchematic.preview` 的 `nodes` 保存对象位置，在可选 `logicBlocks`（以稳定整数 id 的十进制字符串为键）保存逻辑块 `collapsed` 与折叠卡片/空块位置 `x`/`y`；`version` 保持 1，未知/非法条目忽略，foreign 文档只读。
- 逻辑块可由 REST 创建、修改、删除和设置成员，由 SQLite 保存；后端不读取或写回 RTL 注释。模块变体首次发布时自动创建初始逻辑块：模块顶层相邻连续 `assign`（允许空行/注释分隔）与源码行紧邻的同类型 `always*`（不允许空行/注释分隔）在至少 2 个元素时成块；展开的 generate 分支/循环/迭代作用域自底向上合并，成员不少于 2 个成块、1 个提升给父作用域，`for` 产生外层块 + 迭代子块（单元素迭代聚合进外层块）；不按注释分区，端口和线网不入组。自动块名称为 `<作用域路径> @ <文件基名>:<起始行>-<结束行>`，重名追加 ` #2`。自动块只对发布前不存在的 `(module name, parameters)` 变体创建；重新解析/重发布不重建，保留 id、名称和用户修改。自动块与手工块等价，每个实例、功能块或逻辑块最多属于一个逻辑块，逻辑块可嵌套；逻辑块整数 id 在重新解析、重新发布和重启后不变且删除后不复用。创建只允许选择同属一个逻辑块或均无归属的集合（可单选），父级自动为共同所属块；`PUT members` 的省略成员提升到当前块父级，`DELETE` 将全部直接成员提升到被删块父级。前端第一版通过头部按钮提供创建、重命名和移出成员；删除逻辑块界面、右键菜单和加入已有同级逻辑块未实现。
- 逻辑块前端行为：仅折叠按钮切换；折叠态隐藏内部对象/内部连线并按穿越网络方向生成左输入/右输出边界引脚，展开框自动包围成员；空块显示为可拖动的占位框；`Ctrl/Meta` 点击实例/功能块/逻辑块多选，端口和线网保持单选，多选/逻辑块整体拖动合并为一次 `layout` 消息；初始自动排版在放置阶段把逻辑块层级作为硬约束：展开框/折叠卡片/空块占位互不相交且不包含非成员与端口行、嵌套框包围子块，固定坐标仍是硬约束，自动对象/框避让固定对象，固定坐标本身导致冲突时保留固定坐标；`buildLayout` 候选移动后校验 `blockConstraintsHold`，失败回滚；无折叠/空块布局条目且无显式 `blocks` 时复用已算线路。布线避让非端点符号、端口行、折叠卡片、空块占位框和展开逻辑块右上角 16×16 折叠按钮区域（整条标题带不作为障碍，否则真实 fpnew_fma 会无路可走）；框外轮廓变大时（展开、结构变化、成员拖大）同级元素（含顶层端口行）仍由 `resolveOverlaps` 只改 y 做网格最小位移避让并递归传播、写回布局，收缩不回填、纯平移和普通刷新不避让；双击逻辑块无操作，双击成员/端口/线网跳转源码。
- 布局固定使用统一网格：GRID=8，框左上角 `4+8n`，框宽高为 8 的倍数，引脚/端口中心落在 `8n`；自动层列间距 312、节点最低间距 16，PIN_TOP=44、PIN_ROW=16、ROW_HEIGHT=24。固定坐标是硬约束；展开框内边距 `FRAME_PAD=8`、标题带 `FRAME_TITLE=24`，空块占位 `176×32`，折叠卡片宽 176。布局与拖动坐标允许负值。当前没有列高平衡逻辑；块约束排版会使画布高度和线长增加，属已知后续优化点。

## 验收命令

```bash
cmake -S backend -B backend/build
cmake --build backend/build --parallel 4
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build --output-on-failure

cd frontend
npm test
```

默认构建在 configure 时按固定版本获取依赖并缓存到 `backend/build/_deps`。CoralNPU 是测试输入，不是构建依赖；下载失败时相关用例应标为 `Skipped`。本次验收的构建目录为 `backend/build/single-unit-exec` 与 `backend/build/single-unit-lead`（Release，离线配置，见接手约束）；桌面回归使用最近验证过的后端二进制：

```bash
cd frontend
node test/desktop/setup.cjs
node test/desktop/verify-desktop.cjs --backend ../backend/build/auto-logic-lead/live-schematic-backend --label desktop-$(date +%Y%m%d-%H%M%S)
node test/desktop/verify-routes-local.cjs --backend ../backend/build/auto-logic-lead/live-schematic-backend --label routes-$(date +%Y%m%d-%H%M%S)
```

## 自动布局与布线

- 普通数据边构成依赖图（时钟/复位仅作控制连线）；Tarjan SCC 缩点形成 DAG，再按最长依赖路径分层。环内网络标记 `feedback`。
- 层内使用双向重心扫描、span-score 列内局部搜索（每层自动符号单点插入，评分按每条网络全部端点的纵向跨度、共享树只计一次、最多 100 步、确定键序）和自动端口行按连接引脚中位 y 对齐。固定节点/端口保持硬约束，自动节点避让固定框和其他节点。
- `buildScene(graph, { targets, fixed, logicBlocks })`、`routes(scene)` 和 `liveSchematic.preview` v1 保持兼容。`buildScene` 在自动放置前复用 `parseLogicBlocks` 建立逻辑块层级，`placeLogicBlocks` 把逻辑块作为硬约束：无固定后代的块在帧内按数据流层内顺序排版后整块放入全局空位，含固定后代的块保留固定坐标并安排自动成员；固定符号、端口行和保存的卡片/空块位置是初始障碍。普通连线使用正交 A* 共享树布线，避让非端点符号、端口行、外来引脚、异网共线、折叠卡片、空块占位框和展开块右上角折叠按钮区域；拖动后只重算引脚和画布边界。
- `buildLayout(graph, options) -> { scene, routes, updates }`，页面 `rebuild()` 使用它；`options.blocks` 显式指定需要避让的逻辑块时才调用 `resolveOverlaps` 并返回调整后的 `updates`。折叠视图只隐藏成员并重算边界引脚/布线，不改变基础展开布局位置；拖动仍只移动被拖项并调用 `routes(scene)`。候选基于基线路由的实际几何：按每条网络水平段长度加权取中位 y 作为主干高度，再以路由长度为权重求自动 symbol/row 的目标 y；自动节点只改 y，保持列 x、层级、宽高、左右侧；候选移动后需通过 `blockConstraintsHold`（含潜在折叠卡片高度）校验。无折叠/空块布局条目且无显式 `blocks` 时复用已有 routes，避免重复路由。
- 候选最多再调用一次 `routes`（总路由次数最多两次）；无候选、布局校验失败、路由抛错、违反布线不变量、底部通道使用量超过基线，或实际评分 `[wireLength, bends, visualSegments]` 未严格优于基线时回滚。禁止按模块名、网络名或坐标写特例。
- 确定性：顶层 `nets`/`ports` 按名称和内容规范化，`instances`/`blocks` 同名时按内容稳定排序；未解析 instance 的 pins 使用按端口名降序的通用确定顺序（升序会使 `fpnew_top` 的 `opgrp_outputs` 无法布通）。顶层全部数组反转后 scene/routes 一致。
- 当前真实结果（含自动逻辑块；严格异网共线冲突、节点重叠、非端点穿框、底部绕线和同网重复/正长度共享均为 0）：
  - `fpnew_top`：13 个自动块，`buildLayout` 画布 1668×3524、75632 px / 517 原始段、42 routes、约 1.2s；块框同级重叠/包含非成员/与非成员相交均为 0。
  - `fpnew_fma`：14 个自动块，`buildLayout` 画布 10092×4196、318164 px / 803 原始段、135 routes、约 6.5–11s（随环境负载）；块框同级重叠/包含非成员/与非成员相交均为 0。
  - 无逻辑块的图保持旧几何与路由（`frontend/test/fixtures/no-logic-geometry.json` 快照回归）。块约束排版增加的画布高度/线长是当前已知代价，列高平衡尚未实现。
- 页面截图与指标可用 `node backend/build/layout-review/review.js --scene frontend/media/scene.js --graph backend/build/layout-metrics/fpnew-graph.json --label <label>`（fma 用 `backend/build/layout-review/fpnew_fma-graph.json`）。该本地脚本的 JSON 度量仍走 `buildScene`+`routes` 基线，PNG/SVG 才是页面实际 `buildLayout` 渲染结果。

## 已知待确认事项

- 端口排序、布局版本检查、并发写入、孤儿对象清理和子模块展开上下文仍未裁定。
- 直接请求过期非默认变体时是否从实例化父模块重试。
- 真实 golden vlst（`rvv_backend_mul_unit_mul8` 等依赖跨文件宏的文件）验证待在能访问 CoralNPU 的主机补做。
- 逻辑块删除界面、右键菜单和“加入已有同级逻辑块”尚未实现；自由拖动使框重叠到其他引脚/端口时，路由仍可能报 `net ... has no clear route`（既有通用限制，新增折叠卡片/自由拖动可能触发），待单独处理。
- 列高平衡或更紧凑的块约束带宽分配尚未实现（当前块约束排版使大型模块画布高度/线长增加）；是否另立任务待确认。
- `packed struct` 成员级定义、成员路径和查询视图暂缓，设计入口为 [docs/STRUCT_TYPES_DESIGN.md](<docs/STRUCT_TYPES_DESIGN.md>)。
- Slang 顶层 API 不支持合成未出现的顶层参数组合；额外编译选项、无默认值顶层参数和同步复位有效极性仍待确认。
- 普通源码 `package` 中类型变化的依赖过期范围待在结构化类型节点一并处理。

## 下一步候选

- 人工体验验收（真实项目导入、预览与逻辑块/自动逻辑块界面仍待补做）。
- 评估列高平衡/更紧凑的块约束排版，降低大型模块画布高度和线长。
- 前端导出 PNG 和 SVG（复用当前预览图形与样式）。
- 逻辑块删除按钮、右键菜单、加入已有同级逻辑块，以及重叠固定对象时的路由健壮性。
