# Live Schematic 交接记录

## 当前节点

后端已完成「启动与查询」「信号分析」「重解析与持久化」「预处理与头文件快照」「参数变体查询」「复杂层级与 generate 展开」「函数体内读写依赖」「逻辑块归属」「实例与线网的布局写入」与「布局按参数独立」验收。服务端默认使用 Slang C++ 12.2.0 分析 RTL，只读源文件；Release 严格告警构建通过 12/12 组 CTest，离线输入构建通过 1/1 组测试。[规格](<SPEC.md>) · [架构](<BACKEND_ARCHITECTURE.md>) · [路线图](<ROADMAP.md>)

## 后端接口

服务默认监听 `127.0.0.1:8080`。指定 `--port 0` 后，启动输出给出实际端口。模块图包含端口、实例、线网、布局、参数映射、功能块读写关系和时钟域。源码定位返回文件路径与包含首尾的行号。[REST 实现](<backend/src/http/server.cpp>)

| 请求 | 行为 |
| --- | --- |
| `GET /api/modules/<name>` | 查询模块图；可附加参数覆盖选择变体。 |
| `GET /api/modules/<name>/source` | 查询模块所在的文件与行范围。 |
| `GET /api/modules/<name>/instances/<instance>/source` | 查询实例所在的文件与行范围；实例名可为展开后的层级名（如 `g[0].u`）。 |
| `POST /api/reparse` | 接受空请求体，重读 v list、编译选项与其源码。 |
| `POST /api/reparse/file` | 接受 `{"path":"rtl/leaf.sv"}`，重读指定源码或已登记头文件，使用其余已发布快照重新分析。相对路径以启动目录为基准。 |
| `GET /api/modules/<name>/logic-blocks` | 查询逻辑块及其成员归属。 |
| `POST /api/modules/<name>/logic-blocks` | 新建逻辑块，接受 `{"name","parent"?,"layout"?}`，返回 `201` 与新 id。 |
| `PATCH /api/modules/<name>/logic-blocks/<block>` | 改名、改父级（`null` 为顶层）或设置/清空布局。 |
| `DELETE /api/modules/<name>/logic-blocks/<block>` | 删除逻辑块，其子块上移到被删块的父级。 |
| `PUT /api/modules/<name>/logic-blocks/<block>/members` | 以 `{"members":[{"kind","name"}]}` 整体替换成员集合。 |
| `PUT /api/modules/<name>/layout` | 写入实例与线网布局，接受 `{"instances":{名称:布局},"nets":{名称:布局}}`，成功返回 `200`。 |

模块查询可附加参数覆盖，如 `GET /api/modules/Aligner?N=4`。分析阶段发布默认参数 body 与设计中出现的每个不同参数组合 body，按参数映射去重；查询只在这些已发布变体中选择。给出的参数名必须存在于该模块的已发布变体（否则 `400`），取值按接口返回文本精确匹配，不做数值归一化；省略的参数不约束，命中多个变体返回 `400`，无命中返回 `404`。模块与实例响应都携带参数映射，实例的参数可直接用于查询其目标模块。

模块图展开该模块自身的 generate `for`/`if`/`case`（含嵌套与无名块）和实例数组，生成作用域内的局部线网、子实例、`always`/`assign` 与时钟域一并发布，名称使用相对模块 body 的层级路径，如 `g[0].u`、`g[1].tmp`、`outer[0].inner[1].nested`、`arr[0]`。同一 generate 迭代的实例共享源码行，层级实例名可用于源码定位。子模块内部仍作为独立模块图，不并入父图。

功能块的读写访问包含被调用 function/task 体内对模块或生成线网的访问，按调用传递闭包；形参与局部变量不进入模块线网。函数/task 声明本身不发布为功能块或实例。

逻辑块与归属只由 REST 定义，SQLite 是唯一权威来源；后端不读取、也不写回 RTL 中的任何注释。逻辑块属于某个模块的参数变体，可嵌套，成员可为实例（含层级名）、功能块或子逻辑块。重解析按模块变体与逻辑块名重新绑定，逻辑块和布局保留，消失的成员从归属中移除。模块图响应同时返回 `logic_blocks`。

实例与线网的布局经 `PUT /api/modules/<name>/layout` 写入，键是展平后的层级名（如 `g[0].u`、`arr[0]`）。写入是合并语义：只写请求体出现的名称，值为 JSON 对象则原样存储，`null` 则清空；`instances` 或 `nets` 为 `null` 表示不改动该类。整个请求在一个事务内提交，任一名称不存在于当前模块图即返回 `404` 且不写入任何数据。布局值对后端不透明，只校验为对象或 `null`，内部字段由前端与数据库约定。写入只改 `layout_json`，不改变任何解析字段也不触碰源码。查询串的参数覆盖与 `GET /api/modules/<name>` 同源：`PUT ?W=4` 写 W=4 那一行，`GET ?W=4` 读同一行；默认 `GET` 读默认行。布局按参数变体独立，各变体互不影响，发布期也不跨变体复制。[布局写入](<backend/src/storage/storage.cpp>) · [路由](<backend/src/http/server.cpp>)

v list 除源码路径外支持 `+incdir+` 与 `+define+`，可写多处及 `NAME=VALUE` 形式。相对路径以启动目录为基准，错误带清单行号，启动失败时不创建数据库。Slang 实际读取的头文件会作为源码快照发布；未被引用的头文件不入库。[清单解析](<backend/src/project/filelist.cpp>) · [Slang 适配](<backend/src/analysis/slang_project.cpp>)

重解析成功后共同更新数据库内容与内存快照。格式无效返回 `400`，文件不在项目中返回 `404`，读取或分析失败返回 `422`，写入失败返回 `500`。失败后继续提供上一次的已提交结果。单文件重解析会重读指定文件与已登记头文件，其余源码使用已发布快照，并接纳新发现的可达头文件，使结果与同盘洁净启动一致。[项目服务](<backend/src/app/project_service.cpp>)

## 数据与验证

SQLite 使用 `user_version=6`。`modules` 按模块名与参数映射区分变体，`is_default` 标记默认视图；`instances.target_parameters` 记录目标 body 的参数映射，用于绑定目标变体。`logic_blocks` 按模块变体与名称保存逻辑块，`logic_block_members` 记录实例、功能块和子逻辑块的归属；逻辑块的父级就是成员表中指向它的 `logic_block` 行，只有这一份真相，部分唯一索引限制至多一个父级。二者都由 REST 写入并在重解析时按名称重绑。端口和线网的 `bit_width` 表示已求值的整数或 packed 类型位宽，unpacked 数组返回 `null`。实例与线网的布局保存在各自的 `layout_json` 列，写入接口只在单个事务内更新该列，不新增表或列。布局 JSON 是对象原文或 `NULL`，读取侧只认对象，因此写入侧只接受对象或 `null`，不会产生写得进却读不出的值。schema 版本不匹配时拒绝启动并提示删除数据库重建，不提供历史迁移；分析发布在单个事务内提交，实例与线网按所属变体与局部名称保留布局，布局键为 `(模块名, 参数映射, 层级名)`，层级名（含数组下标）就是布局身份，不同参数变体之间互不共享。无名功能块标识由语法词元与同内容块的出现顺序生成，插入注释或空行后保持一致。[存储](<backend/src/storage/storage.cpp>) · [信号分析](<backend/src/analysis/slang_blocks.cpp>)

| 测试 | 覆盖 |
| --- | --- |
| `backend_input_contract`、`backend_coralnpu_manifest` | v list 输入约定与固定 CoralNPU 清单。 |
| `backend_startup_query` | 启动入库、REST 查询、布局保留、失败回滚与 schema 版本不匹配拒绝启动。 |
| `backend_signal_analysis` | 功能块读写、时钟域、当前 schema 上的发布失败回滚与布局保留。 |
| `backend_reparse` | 全量与单文件重解析、跨文件更新和布局。 |
| `backend_coralnpu_graph` | CoralNPU 实际模块的参数位宽、信号流和跨文件绑定。 |
| `backend_preprocess` | 编译选项、嵌套与重复 include、头文件快照和部分重解析一致性。 |
| `backend_parameter_variants` | 参数变体发布与查询、派生与类型参数、`400`/`404`、布局按参数变体隔离与重解析后各自保持、重解析替换。 |
| `backend_generate_hierarchy` | generate for/if/无名/嵌套、实例数组、局部线网与块、层级命名与源码定位、布局保留与迭代删除。 |
| `backend_function_access` | 被调 function/task 体的传递读写、嵌套与递归、system call 实参、形参/局部变量排除与去重。 |
| `backend_logic_blocks` | 逻辑块的增删改查、嵌套与成环拒绝、成员归属、参数变体隔离、重解析重绑，以及源文件只读。 |
| `backend_layout_api` | 实例与线网布局的写入与读回（含 `g[0].u` 层级名）、合并语义、`null` 清空、任意 JSON 原样往返、`400`/`404` 与不写入任何数据、解析字段与源码不变、重解析后保留与对象消失后移除、各参数变体按行独立读写并在重解析后互不影响、空操作。 |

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

记录中的三个后续节点（参数变体、generate/数组层级展开、函数体读写依赖）、逻辑块归属、实例与线网布局写入、以及布局按参数独立均已完成并提交。CoralNPU 的 83 个设计文件已通过清单校验，`Aligner`、`MultiFifo`、`handshake_ff`、`edff`、`cdffr` 已通过 RTL 语义验收。后续按路线图推进：同步复位与使能、结构化类型、VS Code 前端；规格待确认项（常用编译选项范围、顶层参数缺省处理、是否将使能纳入时钟域）仍需用户裁定。

### 布局相关的已定语义与待确认项

1. **布局按参数独立。** 布局键为 `(模块名, 参数映射, 对象名)`，每个参数变体持有自己的布局。发布期不再按名称收敛或跨变体复制：重解析只在本变体内按名称重绑。改动前的行为是按 `MAX(layout_json)` 文本序把各变体压成一份，实测（W=8 写 `{"v":"AAA"}`、W=4 写 `{"v":"ZZZ"}`，重解析后）W=8 会变成 `{"v":"ZZZ"}`；现在两者保持独立。schema 因此由 5 升到 6，旧库按既定策略拒绝启动并要求删除重建。
2. **布局作用域是所属模块图，单层坐标。** 不是相对父元素的多层嵌套：`instances.parent_instance_id` 未由分析结果填充，实例间没有父子关系，子模块内部作为独立模块图不并入父图。若前端需要层层展开子模块，需启用该列并把展开上下文加入布局键。
3. **参数变体在重解析中消失时，其布局一并丢失且不会恢复。** 实测：`top` 同时实例化 `leaf` 的 W=8 与 W=4，两变体各有布局；删掉 W=4 的实例后重解析，W=4 变体及其布局消失；再把实例加回来重解析，W=4 变体重新出现但布局为空。这是「变体消失则布局随行消失」的必然后果，但意味着**修改参数默认值、增删实例等看似无关的改动会丢掉对应变体的布局**。是否要长期保留已消失变体的布局（例如保留最后一次已知布局，待变体重现时恢复），需要用户裁定；当前实现与测试按「不保留」锁定。

布局是否按参数独立一项已按用户裁定完成。子模块展开与「对象存在但本变体无布局时是否给出候选并由前端确认」仍待确认，后者是否实现取决于前端交互需要。

后端只读 RTL 源文件、头文件与 v list，所有持久化都写入 SQLite。[语义回归](<backend/tests/test_coralnpu_graph.py>) · [预处理回归](<backend/tests/test_preprocess.py>) · [变体回归](<backend/tests/test_parameter_variants.py>) · [层级回归](<backend/tests/test_generate_hierarchy.py>) · [函数回归](<backend/tests/test_function_access.py>) · [逻辑块回归](<backend/tests/test_logic_blocks.py>) · [布局回归](<backend/tests/test_layout_api.py>)

本阶段代码和测试已提交至后端子模块 `fcac2f9`。每个验收节点先提交后端，再在主仓库提交子模块引用与交接记录。
