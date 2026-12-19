# Live Schematic 路线图

完整需求见 [SPEC.md](<SPEC.md>)。当前节点和复现命令见根目录的 [handoff.md](<../handoff.md>)。

## 已交付

- 通过 v list 导入 SystemVerilog 项目，支持嵌套 `-f`、`+incdir+`/`-I`、`+define+`/`-D` 和 `-v`；预览 Refresh 可热重载清单，不重启后端。
- 启动建立普通源码的模块声明索引。模块图在查询时按 top 按需解析并增量发布。
- 按依赖文件 mtime 检测变体过期，支持头文件和子模块传递依赖。
- 通过 `POST /api/rescan` 重扫普通源码并清理失去声明的模块分析数据。
- 发布模块端口、实例、线网、端点、generate 层级、功能块、函数和 task 传递访问及时钟域。
- 发布参数变体并支持按已发布参数映射查询。
- 通过 REST 管理逻辑块、成员归属和模块变体布局。
- 布局保存为与分析结果解耦的模块变体级完整文档。
- 提供模块和实例的 RTL 源码定位。
- 提供 VS Code 原理图预览、刷新、拖动布局保存和源码跳转。
- `packed struct` 整体级类型、位宽、连接和读写行为已覆盖回归。

## 当前验收状态

- 后端 Release 严格告警构建通过 18/18 组 CTest。
- 离线输入检查通过 1/1 组测试。
- 前端离线回归通过 91/91（托管后端进程前为 72/72）。
- 升级到当前源码后复跑隔离桌面自动化，两种模式各约 10 秒全绿：打包产物 13 个文件与 `frontend/` 逐字节一致（含 `src/process.js`），模块预览、拖动保存、刷新恢复、复位分域、源码定位和错误提示均通过。脚本支持两种后端来源：默认外接 `backendUrl`；`--hosted` 由扩展自己按 `backendExecutable` + `filelist` + `database` 拉起后端。`--hosted` 另断言扩展启动的命令行、工作目录、自动建库、布局写入该后端以及关闭后进程被回收。截图见 `frontend/test/desktop/assets/screens/done-ext-235041` 与 `done-hosted-235101`。人工体验验收待做。

## 后续范围

- `packed struct` 成员级定义、成员路径和查询视图，当前暂缓。设计见 [STRUCT_TYPES_DESIGN.md](<STRUCT_TYPES_DESIGN.md>)。
- 评估额外编译选项、无默认值顶层参数、同步复位有效极性和布局并发写入。
- 根据前端形态决定是否需要布局版本检查、孤儿对象检查和子模块展开上下文。
