# Live Schematic 交接记录

## 当前状态

后端已支持启动索引、按需解析、嵌套 `-f`/`-v` 文件列表、mtime 过期、rescan 清理、信号分析、参数变体、generate 层级、函数/task 访问、逻辑块 REST、模块变体布局、同步复位、使能、文件列表热重载、宏展开源码映射、重复 RTL 输入诊断，以及端口/线网的可空源码范围和按参数变体查询的模块/实例/端口/线网/功能块源码端点。VS Code 扩展支持模块预览、拖动布局保存、刷新恢复、托管后端和源码定位；预览支持双击端口、实例、功能块和线网跳转 RTL；已移除图例、端口方向标签、功能块副标题、未解析说明文字、正常布局徽标和 Ready 汇总，拖动不打开属性面板也不触发文本选择，属性面板改为不挤压画布的右侧浮层；预览初始渲染使用布线后的实例摆放更新。

最近记录：全新构建目录 `backend/build/preview-sources` 配置与构建通过（全新 `_deps`），后端全量 CTest **22/22**；前端离线回归 **175/175**；隔离桌面自动化 `verify-desktop` 与 `verify-routes-local` 均全绿（截图标签 `desktop-ui-20261220-2315`、`routes-ui-20261220-2315`），覆盖拖动无文本选择、浮层不挤压画布、单击只选择、真实双击实例与线网跳转源码。人工体验验收仍需补做。详细需求和架构见 [docs/README.md](<docs/README.md>)，扩展安装和前端测试见 [frontend/README.md](<frontend/README.md>)。

## 接手约束

- 后端默认监听 `127.0.0.1:8080`，`--port 0` 输出实际端口。
- 启动只扫描普通源码的模块声明；首次请求模块时按需解析依赖闭包。`-v` 文件在闭包触达时解析并补录索引。
- 变体依赖文件 mtime、文件列表、`+incdir+`/`-I` 或 `+define+`/`-D` 变化后，在下次请求时重新计算。
- 解析发布在单个事务内完成；解析或写库失败时保留上一次成功提交的数据。
- 参数覆盖只选择已发布变体；错误状态码和接口语义以 [docs/BACKEND_ARCHITECTURE.md](<docs/BACKEND_ARCHITECTURE.md>) 为准。
- 端口和线网的 `source` 可为 `null`；源码端点接受与模块图相同的参数变体查询。无定位时前端显示 warning，不打开文档；无定位不伪造行号。
- 布局按模块变体保存为完整 JSON 文档，与分析结果解耦；重解析不改写布局，自动坐标不写回文档。
- 逻辑块由 REST 创建、修改、删除和设置成员，由 SQLite 保存；后端不读取或写回 RTL 注释。前端尚无逻辑块新建、成员编辑或分组展示界面。
- 布局固定使用统一网格：GRID=8，框左上角 `4+8n`，框宽高为 8 的倍数，引脚/端口中心落在 `8n`；自动层列间距 312、节点最低间距 16，PIN_TOP=44、PIN_ROW=16、ROW_HEIGHT=24。固定坐标是硬约束。

## 验收命令

```bash
cmake -S backend -B backend/build
cmake --build backend/build --parallel 4
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build --output-on-failure

cd frontend
npm test
```

默认构建在 configure 时按固定版本获取依赖并缓存到 `backend/build/_deps`。CoralNPU 是测试输入，不是构建依赖；下载失败时相关用例应标为 `Skipped`。桌面回归：

```bash
cd frontend
node test/desktop/setup.cjs
node test/desktop/verify-desktop.cjs --backend ../backend/build/preview-sources/live-schematic-backend --label desktop-$(date +%Y%m%d-%H%M%S)
node test/desktop/verify-routes-local.cjs --backend ../backend/build/preview-sources/live-schematic-backend --label routes-$(date +%Y%m%d-%H%M%S)
```

## 自动布局与布线

- 普通数据边构成依赖图（时钟/复位仅作控制连线）；Tarjan SCC 缩点形成 DAG，再按最长依赖路径分层。环内网络标记 `feedback`。
- 层内使用双向重心扫描、span-score 列内局部搜索（每层自动符号单点插入，评分按每条网络全部端点的纵向跨度、共享树只计一次、最多 100 步、确定键序）和自动端口行按连接引脚中位 y 对齐。固定节点/端口保持硬约束，自动节点避让固定框和其他节点。
- `buildScene(graph, { targets, fixed })`、`routes(scene)` 和 `liveSchematic.preview` v1 保持兼容。普通连线使用正交 A* 共享树布线，避让非端点符号、端口行、外来引脚和异网共线；拖动后只重算引脚和画布边界。
- 新增 `buildLayout(graph, options) -> { scene, routes }`，页面 `rebuild()` 使用它；拖动仍只移动被拖项并调用 `routes(scene)`。候选基于基线路由的实际几何：按每条网络水平段长度加权取中位 y 作为主干高度，再以路由长度为权重求自动 symbol/row 的目标 y；自动节点只改 y，保持列 x、层级、宽高、左右侧。
- 候选最多再调用一次 `routes`（总路由次数最多两次）；无候选、布局校验失败、路由抛错、违反布线不变量、底部通道使用量超过基线，或实际评分 `[wireLength, bends, visualSegments]` 未严格优于基线时回滚。禁止按模块名、网络名或坐标写特例。
- 确定性：顶层 `nets`/`ports` 按名称和内容规范化，`instances`/`blocks` 同名时按内容稳定排序；未解析 instance 的 pins 使用按端口名降序的通用确定顺序（升序会使 `fpnew_top` 的 `opgrp_outputs` 无法布通）。顶层全部数组反转后 scene/routes 一致。
- 当前真实结果（严格异网共线冲突、节点重叠、非端点穿框、底部绕线和同网重复/正长度共享均为 0）：
  - `fpnew_top`：基线 60424 px / 501 段 / 459 拐点 / 原始段 539，画布 1668×2180；`buildLayout` 60336 px / 503 段 / 461 拐点 / 原始段 539，画布 1668×2228，移动 32 个自动节点。线长 -88 px，但拐点/段数 +2、画布高度 +48。
  - `fpnew_fma`：基线与 `buildLayout` 均为 195700 px / 705 段 / 570 拐点 / 原始段 783，画布 10092×1884；候选未改善而回滚，移动 0。
- 页面截图与指标可用 `node backend/build/layout-review/review.js --scene frontend/media/scene.js --graph backend/build/layout-metrics/fpnew-graph.json --label <label>`（fma 用 `backend/build/layout-review/fpnew_fma-graph.json`）。该本地脚本的 JSON 度量仍走 `buildScene`+`routes` 基线，PNG/SVG 才是页面实际 `buildLayout` 渲染结果。

## 已知待确认事项

- 用户逻辑块分组的前端界面与交互（后端 REST 已可用）；端口排序、布局版本检查、并发写入、孤儿对象清理、负坐标语义和子模块展开上下文仍未裁定。
- `packed struct` 成员级定义、成员路径和查询视图暂缓，设计入口为 [docs/STRUCT_TYPES_DESIGN.md](<docs/STRUCT_TYPES_DESIGN.md>)。
- Slang 顶层 API 不支持合成未出现的顶层参数组合；额外编译选项、无默认值顶层参数和同步复位有效极性仍待确认。
- 普通源码 `package` 中类型变化的依赖过期范围待在结构化类型节点一并处理。

## 下一步候选

- 人工体验验收（真实项目导入、预览与逻辑块界面仍待补做）。
- 前端导出 PNG 和 SVG（复用当前预览图形与样式）。
