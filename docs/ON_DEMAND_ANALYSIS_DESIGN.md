# 按需解析与 `-f` / `-v` 支持

本文记录按需解析节点的已确认决策、实现语义和验收重点。该方案已实施。当前节点汇总见根目录的 [handoff.md](<../handoff.md>)，现行后端总架构见 [BACKEND_ARCHITECTURE.md](<BACKEND_ARCHITECTURE.md>)。

## 1. 已确认决策

- 首次请求未发布的 top 时解析其闭包。已成功解析的 top 请求一个未发布的参数组合时返回 `404`，不合成 wrapper，也不重试解析。Slang 顶层 API 不支持参数覆盖。
- 启动不做 elaboration，只扫描普通源码中的模块声明并建立索引。
- `-v` 文件可被解析和直接请求为 top，但跳过启动索引扫描。闭包触达后补录索引并标记 `from_library=1`。
- 数据库可以累积多个 top 的模块图，发布只影响本次解析涉及的模块变体。
- 过期判断只使用依赖文件 mtime，不保存内容 hash。
- 依赖文件包含自身源码、include 头文件、v list 中排在自身源码之前的全部设计源文件（头文件声明的模块依赖全部设计源文件）和子模块传递闭包。依赖文件删除同样视为过期。
- 删除旧的 `POST /api/reparse` 和 `POST /api/reparse/file` 路由。查询触发的过期重解析和 `POST /api/rescan` 承担现有重解析与清理职责。

## 2. v list 处理

启动先递归展开 v list 内部的 `-f`。相对路径以进程启动目录为基准，检测循环并报告所在清单和行号。`+incdir+` 与 `-I path`/`-Ipath`、`+define+` 与 `-D NAME[=value]`/`-DNAME[=value]` 分别归一到同一配置；目录、宏和文件列表保留原始顺序。整行 `//` 注释和 C/C++ 扩展名条目被忽略；`+undefine+` 与 `+define+` 按宏名归一为最终状态（最后一个操作生效）后交给 Slang。`` `include`` 先查 `+incdir+`/`-I` 目录，再回退到包含文件所在目录。普通源码按清单顺序作为一个编译单元交给 Slang：文件内 `` `define``/`` `undef`` 对其后文件可见，`+define+`/`-D` 预定义优先于同名文件内 `` `define``；`-v` 文件位于普通源码之后，include 文件不单独成单元。

`-v` 文件仍作为普通源文件交给 Slang 使用。它不参与启动声明扫描，也不进入未触达模块的数据库快照。文件被解析闭包触达后，其中的模块声明才写入 `module_declarations`。

普通源码声明扫描器只识别模块声明，忽略注释和字符串中的伪匹配，并支持同一文件中的多个模块。扫描不解析 package、typedef 或 elaboration。

## 3. 启动、请求和清理

启动流程如下

1. 解析 v list，收集普通源码、`-v` 文件和编译选项。
2. 读取普通源码并重建模块声明索引。
3. 保存解析环境原文。
4. 打开 HTTP 服务，等待模块请求。

模块请求先检查已发布变体及其 `module_inputs`。依赖全部新鲜时直接读库，不写库。需要解析时按声明索引、已载入的 `-v` 文本和已发布源文件记录定位目标，解析目标闭包并在一个事务内发布。

`POST /api/rescan` 重读已载入清单中的普通源码，重建声明索引并删除已确认失去普通声明的模块及级联分析数据。它不执行 elaboration，不清理布局文档。文件不可读返回 `422`，写入失败返回 `500` 并回滚。

`POST /api/reload` 重读根及嵌套清单。有效配置未变化时返回 `changed:false` 且不访问数据库；变化时以候选快照和单个 SQLite 事务更新清单配置、普通声明索引、已接纳的 `-v` 声明及依赖过期状态，再切换内存状态。失去清单声明证据的模块分析数据被级联删除，布局保留；未接纳的 `-v` 文件仍不会进入声明索引。请求不 elaborate，之后的 graph 查询按需分析。

## 4. 过期配置

每个已发布变体在 `module_inputs` 中记录依赖文件和当时的 mtime。请求时任意记录不匹配或文件不存在都会触发该变体的重解析。

`analysis_config` 保存归一后的 include 目录、宏定义、普通源码和 `-v` 文件列表。配置变化会清空 `module_inputs`，模块行保留，由后续请求分别重算；`+incdir+`/`-I` 和 `+define+`/`-D` 的等效写法产生相同配置。

这一策略明确接受内容变化但 mtime 恢复时无法检测的取舍。验证覆盖了 mtime 变化、依赖文件变化、依赖文件删除、配置变化和 stale 非默认变体不返回旧图。

## 5. 验收入口

- [test_on_demand.py](<../backend/tests/test_on_demand.py>) 覆盖启动只建索引、请求即 top、重复请求快路径、`-v` 补录、依赖过期、参数组合和定位状态码。
- [test_rescan.py](<../backend/tests/test_rescan.py>) 覆盖索引重建、模块清理、同名声明移动、失败回滚和布局保留。
- [test_preprocess.py](<../backend/tests/test_preprocess.py>) 覆盖 `POST /api/reload`、嵌套清单、`-I`/`-D` 等价语法、原子失败回滚及未接纳 `-v` 声明清理。
- [test_macro_source_ranges.py](<../backend/tests/test_macro_source_ranges.py>) 覆盖宏生成 always block 的源码调用位置。
- [test_module_declarations.py](<../backend/tests/test_module_declarations.py>) 覆盖声明扫描和 v list 语义。

详细构建命令和当前测试统计见 [handoff.md](<../handoff.md>)。

## 6. 当前实现边界

宏展开生成的 `always`/`always_ff` 源码范围映射到实际宏调用点；普通 RTL 与 include 文件的范围仍使用 Slang 原始文件位置。该行为由 `test_macro_source_ranges.py` 回归。

- 普通源码仍全部作为一个编译单元提交给 Slang，只 elaborate 请求的 top。若普通源码规模成为瓶颈，再评估按闭包裁剪。
- `-v` 模块按闭包增量加入。未被请求闭包触达的模块不发布。
- 未默认参数的 top 请求返回 `422`。
- 头文件不进入模块声明索引，依靠已发布模块关联的源文件记录参与定位和过期检测。
