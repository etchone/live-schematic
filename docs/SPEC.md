# Live Schematic 软件需求规格说明书

## 1. 产品范围

Live Schematic 读取 SystemVerilog 项目，分析模块、端口、实例、线网、功能块和信号流向，为 VS Code 原理图预览提供数据。后端独立运行并通过 REST API 提供模块图、源码定位、逻辑块和布局操作。前端与后端解耦。

首版范围与交付状态见 [ROADMAP.md](<ROADMAP.md>)。后端实现约束见 [BACKEND_ARCHITECTURE.md](<BACKEND_ARCHITECTURE.md>)。

## 2. 输入与命令行

- 通过 `-f <vlist> <db-path>` 启动后端。
- v list 可以递归包含内部 `-f` 文件列表。
- v list 支持 `+incdir+`、`-I path`、`-Ipath`、`+define+`、`-D NAME[=value]`、`-DNAME[=value]` 和 `-v`。`-I` 与 `+incdir+`、`-D` 与 `+define+` 分别等价；每行一个 `-I` 或 `-D` 项，选项按出现顺序参与分析配置。
- `-v` 文件作为可解析的普通源文件使用。启动时跳过这些文件的声明索引扫描，依赖闭包触达后补录索引并标记来源。
- 相对路径以进程启动目录为基准。数据库中的相对源文件路径以数据库所在目录为基准。
- v list 或其引用的输入文件不可读时启动失败，且不创建数据库。
- 后端只读 RTL、头文件和 v list，不修改源文件。

## 3. 分析与查询

系统应按模块名提供以下信息

- 模块端口、内部线网、实例、连接端点和源码范围。
- `always`、`assign`、function/task 传递访问、generate 层级和实例数组。
- 参数变体、已求值位宽和实例目标参数映射。
- 时钟域、同步或异步复位和使能。
- 逻辑块及其实例、功能块和子逻辑块成员归属。

模块查询以请求的模块作为 top。启动只扫描普通源码的模块声明，不做 elaboration。首次请求或依赖过期时解析目标闭包并增量发布。模块变体的依赖文件 mtime 变化或文件删除会使其过期。解析配置按原始顺序保存并参与过期判断。

模块图发布端口和线网的源码范围（文件与起止行）；没有可验证定位信息时该字段为 `null`。

参数覆盖只选择已经发布的变体。未知参数名或覆盖无法唯一选择变体返回 `400`。模块或变体不存在返回 `404`。已定位但读取或 elaboration 失败返回 `422`。写库失败返回 `500`。失败时保留上一次成功提交的数据。

## 4. REST API

| 操作 | 用途 |
| --- | --- |
| `GET /api/modules/<name>` | 查询模块图，可用查询参数选择已发布的参数变体。响应包含布局和逻辑块。 |
| `GET /api/modules/<name>/source` | 查询模块定义的文件和起止行号，支持参数变体查询。 |
| `GET /api/modules/<name>/instances/<instance>/source` | 查询实例定义的文件和起止行号，支持展开后的层级实例名和参数变体查询。 |
| `GET /api/modules/<name>/ports/<port>/source` | 查询端口声明的文件和起止行号，支持参数变体查询。 |
| `GET /api/modules/<name>/nets/<net>/source` | 查询线网声明的文件和起止行号，支持参数变体查询。 |
| `GET /api/modules/<name>/blocks/<block>/source` | 查询功能块的文件和起止行号，支持参数变体查询。 |
| `GET /api/modules/<name>/logic-blocks` | 查询逻辑块和成员归属。 |
| `POST /api/modules/<name>/logic-blocks` | 新建逻辑块。请求体包含 `name`，可选 `parent`。 |
| `PATCH /api/modules/<name>/logic-blocks/<block>` | 修改逻辑块名称或父级。`null` 表示顶层。 |
| `DELETE /api/modules/<name>/logic-blocks/<block>` | 删除逻辑块并提升其子块。 |
| `PUT /api/modules/<name>/logic-blocks/<block>/members` | 整体替换成员集合。 |
| `GET /api/modules/<name>/layout` | 读取模块变体的布局文档。 |
| `PUT /api/modules/<name>/layout` | 整体替换或清除模块变体的布局文档。 |
| `POST /api/rescan` | 重扫普通源码声明索引并清理已确认失效的分析数据。 |
| `POST /api/reload` | 重读根及嵌套 v list；有效配置变化时原子更新声明索引并使分析结果过期，不执行 elaboration、不清理布局。返回 `{"changed": boolean}`。 |

逻辑块只由 REST 定义并由 SQLite 保存。后端不读取或写回 RTL 注释。

源码端点使用与模块图相同的参数变体查询；对象不存在或没有源码范围时返回 `404`。

## 5. 布局与持久化

布局按模块名和规范化参数映射保存为一份完整 JSON 文档。后端只校验请求体为 JSON 对象或 `null`，不解释文档内部字段。布局不引用分析结果行，因此重解析不读取、不改写布局。参数变体暂时消失时文档保留，变体重新出现时原样恢复。

分析发布按模块变体在单个 SQLite 事务内整体替换。发布失败时回滚，已提交的其他模块和变体保持可读。`rescan` 清理分析结果时保留布局文档。

## 6. 质量要求

- 后端使用 C++20、Pistache、SQLite 和 Slang 12.2.0。
- 在 Linux 上验收，默认回归不访问网络。
- 分析结果与源码定位必须来自可验证的 RTL 语义和源码范围。
- 数据库 schema 版本不匹配时拒绝启动并提示删除数据库重建，当前不提供历史迁移。

## 7. 待确认事项

- 除 `+incdir+`、`-I`、`+define+`、`-D`、`-f` 和 `-v` 外的编译选项范围。
- 无默认值的顶层参数的产品处理方式。
- 同步复位有效极性的展示方式。
- 布局并发写入、版本检查和前端一致性检查。
- `packed struct` 成员级视图。整体级支持已完成，成员级方案见 [STRUCT_TYPES_DESIGN.md](<STRUCT_TYPES_DESIGN.md>)。
