# Live Schematic 交接记录

## 当前节点

后端已完成「启动与查询」「信号分析」「重解析与持久化」「预处理与头文件快照」「参数变体查询」「复杂层级与 generate 展开」「函数体内读写依赖」「逻辑块归属」「实例与线网的布局写入」「布局按参数独立」「布局改为模块变体级文档」「同步复位与使能」与「文件列表 `-f`/`-v` 和模块声明索引」验收。服务端默认使用 Slang C++ 12.2.0 分析 RTL，只读源文件；Release 严格告警构建通过 15/15 组 CTest，离线输入构建通过 1/1 组测试。[规格](<SPEC.md>) · [架构](<BACKEND_ARCHITECTURE.md>) · [路线图](<ROADMAP.md>)

## 后端接口

服务默认监听 `127.0.0.1:8080`。指定 `--port 0` 后，启动输出给出实际端口。模块图包含端口、实例、线网、布局、参数映射、功能块读写关系和时钟域。源码定位返回文件路径与包含首尾的行号。[REST 实现](<backend/src/http/server.cpp>)

| 请求 | 行为 |
| --- | --- |
| `GET /api/modules/<name>` | 查询模块图；可附加参数覆盖选择变体。 |
| `GET /api/modules/<name>/source` | 查询模块所在的文件与行范围。 |
| `GET /api/modules/<name>/instances/<instance>/source` | 查询实例所在的文件与行范围；实例名可为展开后的层级名（如 `g[0].u`）。 |
| `GET /api/modules/<name>/logic-blocks` | 查询逻辑块及其成员归属。 |
| `POST /api/modules/<name>/logic-blocks` | 新建逻辑块，接受 `{"name","parent"?,"layout"?}`，返回 `201` 与新 id。 |
| `PATCH /api/modules/<name>/logic-blocks/<block>` | 改名、改父级（`null` 为顶层）或设置/清空布局。 |
| `DELETE /api/modules/<name>/logic-blocks/<block>` | 删除逻辑块，其子块上移到被删块的父级。 |
| `PUT /api/modules/<name>/logic-blocks/<block>/members` | 以 `{"members":[{"kind","name"}]}` 整体替换成员集合。 |
| `GET /api/modules/<name>/layout` | 查询该模块变体的布局文档；无文档时返回 `null` 与 `200`。 |
| `PUT /api/modules/<name>/layout` | 整体写入该模块变体的布局文档，请求体即文档对象，`null` 表示清除，成功返回 `200`。 |

模块查询可附加参数覆盖，如 `GET /api/modules/Aligner?N=4`。分析阶段发布默认参数 body 与设计中出现的每个不同参数组合 body，按参数映射去重；查询只在这些已发布变体中选择。给出的参数名必须存在于该模块的已发布变体（否则 `400`），取值按接口返回文本精确匹配，不做数值归一化；省略的参数不约束，命中多个变体返回 `400`，无命中返回 `404`。模块与实例响应都携带参数映射，实例的参数可直接用于查询其目标模块。

模块图展开该模块自身的 generate `for`/`if`/`case`（含嵌套与无名块）和实例数组，生成作用域内的局部线网、子实例、`always`/`assign` 与时钟域一并发布，名称使用相对模块 body 的层级路径，如 `g[0].u`、`g[1].tmp`、`outer[0].inner[1].nested`、`arr[0]`。同一 generate 迭代的实例共享源码行，层级实例名可用于源码定位。子模块内部仍作为独立模块图，不并入父图。

时钟域按「时钟信号、时钟边沿、复位信号、复位方式」划分，同步与异步复位作用在同一信号上也属于不同时钟域，`id` 分别为 `clk:posedge:rst_n:sync` 与 `clk:posedge:rst_n:negedge`。异步复位由敏感列表的两个事件与过程体首个守卫共同确定；同步复位要求敏感列表只有时钟、过程体首个条件语句的条件是单个信号或其逻辑非、该信号是模块输入端口，且 `if` 分支内每一条赋值都是常量，任一不满足即不判为复位。同步复位不输出有效极性，`reset_edge` 为 `null`。使能取自复位 `else` 分支的首个条件语句，或在无复位的时钟块里取过程体首个条件语句，可沿嵌套 `if` 链累计；使能列在功能块的 `enables` 中，不参与时钟域划分。复位与使能信号不再计入功能块的读写访问。全部判定只依据语法结构，不按信号名猜测。

功能块的读写访问包含被调用 function/task 体内对模块或生成线网的访问，按调用传递闭包；形参与局部变量不进入模块线网。函数/task 声明本身不发布为功能块或实例。

逻辑块与归属只由 REST 定义，SQLite 是唯一权威来源；后端不读取、也不写回 RTL 中的任何注释。逻辑块属于某个模块的参数变体，可嵌套，成员可为实例（含层级名）、功能块或子逻辑块。重解析按模块变体与逻辑块名重新绑定，逻辑块和布局保留，消失的成员从归属中移除。模块图响应同时返回 `logic_blocks`。

布局以模块变体为单位保存为一份完整文档，用 `PUT /api/modules/<name>/layout` 写入：请求体就是该文档本身，必须为 JSON 对象，`null` 表示清除该变体的布局。成功返回 `200` 及 `{"status":"ok"}`，整体替换而非合并。非对象且非 `null` 的请求体、未知参数名返回 `400`；模块或参数变体不存在返回 `404`（请求体为 `null` 时同样先校验模块），参数无法唯一匹配变体返回 `404`。读取有两个入口：`GET /api/modules/<name>` 的顶层 `layout` 字段，以及独立的 `GET /api/modules/<name>/layout`；没有文档时都返回 `null` 且状态码为 `200`。查询串的参数覆盖与模块图查询同源，`?W=4` 读写 W=4 变体的文档，默认查询读写默认变体的文档。文档对后端完全不透明，只校验是 JSON 对象，内部结构（是否含 `version`、如何标识实例与线网）由前端与数据库约定。写入不改变任何解析字段，也不触碰源码。[布局文档](<backend/src/storage/storage.cpp>) · [路由](<backend/src/http/server.cpp>)

v list 除源码路径外支持 `+incdir+` 与 `+define+`，可写多处及 `NAME=VALUE` 形式。相对路径以启动目录为基准，错误带清单行号，启动失败时不创建数据库。Slang 实际读取的头文件会作为源码快照发布；未被引用的头文件不入库。[清单解析](<backend/src/project/filelist.cpp>) · [Slang 适配](<backend/src/analysis/slang_project.cpp>)

重解析成功后共同更新数据库内容与内存快照。格式无效返回 `400`，文件不在项目中返回 `404`，读取或分析失败返回 `422`，写入失败返回 `500`。失败后继续提供上一次的已提交结果。单文件重解析会重读指定文件与已登记头文件，其余源码使用已发布快照，并接纳新发现的可达头文件，使结果与同盘洁净启动一致。[项目服务](<backend/src/app/project_service.cpp>)

## 数据与验证

SQLite 使用 `user_version=9`。`modules` 按模块名与参数映射区分变体，`is_default` 标记默认视图；`instances.target_parameters` 记录目标 body 的参数映射，用于绑定目标变体。`logic_blocks` 按模块变体与名称保存逻辑块，`logic_block_members` 记录实例、功能块和子逻辑块的归属；逻辑块的父级就是成员表中指向它的 `logic_block` 行，只有这一份真相，部分唯一索引限制至多一个父级。二者都由 REST 写入并在重解析时按名称重绑。端口和线网的 `bit_width` 表示已求值的整数或 packed 类型位宽，unpacked 数组返回 `null`。布局单独存放在 `module_layouts(module_name, parameters, layout_json, updated_at)`，主键为 `(模块名, 规范化参数映射文本)`。**该表不设任何指向 `modules` 或 `source_files` 的外键**，因此与分析结果的生命周期完全解耦：重解析既不读取也不改写它，实例与线网的新增、改名、删除都不影响布局；参数变体在重解析中消失时其文档保留，变体重现时原样恢复。`instances`、`nets`、`logic_blocks` 上原有的 `layout_json` 列已删除，避免同一份数据存在两处真相。`clock_domains.reset_kind` 保存复位方式（`sync`/`async`），同步复位不存 `reset_edge`，由三条 CHECK 约束保证三者一致；`block_enables(block_id, net_id, ordinal)` 按 `ordinal` 保存功能块的使能顺序。`module_declarations(file_id, module_name, from_library)` 记录启动扫描得到的「文件 → 模块声明」索引，随 `source_files` 级联删除；`-v` 文件暂不入索引（补录属下一批）。schema 版本不匹配时拒绝启动并提示删除数据库重建，不提供历史迁移；分析发布在单个事务内提交。无名功能块标识由语法词元与同内容块的出现顺序生成，插入注释或空行后保持一致。[存储](<backend/src/storage/storage.cpp>) · [信号分析](<backend/src/analysis/slang_blocks.cpp>)

| 测试 | 覆盖 |
| --- | --- |
| `backend_input_contract`、`backend_coralnpu_manifest` | v list 输入约定与固定 CoralNPU 清单。 |
| `backend_startup_query` | 启动入库、REST 查询、布局保留、失败回滚与 schema 版本不匹配拒绝启动。 |
| `backend_signal_analysis` | 功能块读写、时钟域、当前 schema 上的发布失败回滚与布局保留。 |
| `backend_sync_reset` | 单目标与多目标同步复位、异步复位保持不变、同一复位信号的同步与异步分属不同域、复位后使能与无复位使能、使能去重与顺序；反例覆盖内部信号做条件、分支含非常量赋值、形似复位的数据选择与双信号条件，均须同时确认未误判且信号仍在读取集合中。 |
| `backend_reparse` | 以重启驱动的重新发布：覆盖变化、模块从源文件消失、新模块出现、文件列表增删与磁盘内容不合法。 |
| `backend_incremental_publish` | 幂等（同输入连发两次逐字节一致）、按模块整体替换且只属于先前发布的模块保留、无残留子行、逻辑块跨模块重绑、布局文档不受影响、发布失败整体回滚、外键与唯一键完整性、两条 reparse 路由已移除。 |
| `backend_coralnpu_graph` | CoralNPU 实际模块的参数位宽、信号流和跨文件绑定。 |
| `backend_preprocess` | 编译选项、嵌套与重复 include、头文件快照和部分重解析一致性。 |
| `backend_parameter_variants` | 参数变体发布与查询、派生与类型参数、`400`/`404`、布局按参数变体隔离与重解析后各自保持、重解析替换。 |
| `backend_generate_hierarchy` | generate for/if/无名/嵌套、实例数组、局部线网与块、层级命名与源码定位、布局保留与迭代删除。 |
| `backend_function_access` | 被调 function/task 体的传递读写、嵌套与递归、system call 实参、形参/局部变量排除与去重。 |
| `backend_logic_blocks` | 逻辑块的增删改查、嵌套与成环拒绝、成员归属、参数变体隔离、重解析重绑，以及源文件只读。 |
| `backend_module_declarations` | 模块声明扫描（注释、字符串、转义引号、部分匹配标识符均不误判，含字符串内含注释标记的同场景）、索引落库与重启保持；`-f` 单层/嵌套/选项作用域/循环/深度超限/文件缺失，`-v` 正常与缺失。 |
| `backend_module_layouts` | 布局文档的读写往返与不透明性（数值、Unicode、空容器、无键序变化）、整体替换、`null` 清除与行删除、各参数变体独立、重解析不改写文档、**变体消失后文档保留且重现时原样恢复**、`400`/`404` 与数据库不变、源码不变。 |

## 复现验证

在工作区根目录运行。服务端需要 C++20 和已安装的 Slang 12.2.0（提交 `1130e4d42f799d2915b3253dfa9ff429f8cd3e14`）。CoralNPU 样例固定于提交 `a53eaab1f191544d3a7e5052b0aeb4722d29aaee`。`BUILD_SERVER=OFF` 可独立构建输入检查工具。

```bash
backend_deps="$PWD/backend/build/deps/usr"
slang_prefix="$PWD/backend/build/third-party/slang-install"
cmake -S backend -B backend/build/current \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_STANDARD=20 -DCMAKE_CXX_STANDARD_REQUIRED=ON \
  '-DCMAKE_CXX_FLAGS=-Wall -Wextra -Wpedantic -Werror' \
  -DBUILD_TESTING=ON -DBUILD_SERVER=ON \
  -DCORALNPU_ROOT="$PWD/backend/build/fixtures/coralnpu" \
  -DCMAKE_INCLUDE_PATH="$backend_deps/include" \
  -DCMAKE_LIBRARY_PATH="$backend_deps/lib/x86_64-linux-gnu" \
  -DCMAKE_PREFIX_PATH="$slang_prefix;$backend_deps"
cmake --build backend/build/current --parallel 4
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build/current --output-on-failure
```

## 下一节点与提交

记录中的三个后续节点（参数变体、generate/数组层级展开、函数体读写依赖）、逻辑块归属、布局写入、布局按参数独立、布局改为模块变体级文档、以及同步复位与使能均已完成并提交。CoralNPU 的 83 个设计文件已通过清单校验，`Aligner`、`MultiFifo`、`handshake_ff`、`edff`、`cdffr` 已通过 RTL 语义验收。`packed struct` 的整体级建模已可用（类型名、总位宽、端口与线网发布、读写关系均经手工探测确认正确，但**尚无回归测试覆盖**），成员级视图经用户裁定**暂缓**，调研结论与实现方案已存档于 [STRUCT_TYPES_DESIGN.md](<STRUCT_TYPES_DESIGN.md>)，恢复时不必重新调研。按需解析改造已完成前两半：第一批（`-f`/`-v`、模块声明索引）与 2a（删除两条重解析路由、`publish` 改为按模块整体替换、模块与变体累积不剪枝）。整体方案与十七条决策见 [ON_DEMAND_ANALYSIS_DESIGN.md](<ON_DEMAND_ANALYSIS_DESIGN.md>)；2b（启动只扫描声明、请求即 top、按需解析、`module_inputs` 表与 mtime 过期检测、`-v` 模块补录索引、rescan 清理）尚未开始。其余按路线图推进：VS Code 前端；规格待确认项（其余编译选项范围、顶层参数缺省处理、同步复位的有效极性）仍需用户裁定。

### 布局的已定语义与待确认项

1. **布局是模块变体级的完整文档，与分析结果完全解耦。** 存于 `module_layouts`，键为 `(模块名, 规范化参数映射)`，不设任何外键。重解析既不读取也不改写它。
2. **变体消失后其布局保留，重现时原样恢复。** 实测：`top` 同时实例化 `leaf` 的 W=8 与 W=4，两变体各有文档；删掉 W=4 的实例后重解析，`GET ?W=4` 返回 `404` 但表中该行仍在；把实例加回后重解析，`?W=4` 恢复 `200` 且文档逐字节相同。`backend_module_layouts` 用这条路径作为核心断言。
3. **布局作用域是所属模块图，单层坐标。** 不是相对父元素的多层嵌套：`instances.parent_instance_id` 未由分析结果填充，实例间没有父子关系，子模块内部作为独立模块图不并入父图。若前端需要层层展开子模块，由前端在文档内部自行区分展开上下文，后端不参与。
4. **文档对后端不透明。** 后端只校验是 JSON 对象，不解释 `version` 或任何内部字段。文档内如何标识实例与线网、对象被删除或改名后如何清理孤儿条目，都属前端职责。

仍未裁定的布局事项：文档的并发写入（当前整体替换、后写者为准，前端落地后再决定是否引入版本号与条件写入），以及是否需要提供文档内容的一致性检查。

后端只读 RTL 源文件、头文件与 v list，所有持久化都写入 SQLite。[语义回归](<backend/tests/test_coralnpu_graph.py>) · [预处理回归](<backend/tests/test_preprocess.py>) · [变体回归](<backend/tests/test_parameter_variants.py>) · [层级回归](<backend/tests/test_generate_hierarchy.py>) · [函数回归](<backend/tests/test_function_access.py>) · [逻辑块回归](<backend/tests/test_logic_blocks.py>) · [布局回归](<backend/tests/test_module_layouts.py>)

本阶段代码和测试已提交至后端子模块。每个验收节点先提交后端，再在主仓库提交子模块引用与交接记录。
