# Live Schematic 交接记录

## 当前状态

后端已验收启动索引、按需解析、`-f`/`-v` 文件列表、mtime 过期、rescan 清理、信号分析、参数变体、generate 层级、函数/task 访问、逻辑块、模块变体布局、同步复位和使能。VS Code 扩展已验收模块预览、复位分域、拖动布局保存、刷新恢复和源码定位。

Release 严格告警构建通过 18/18 组 CTest，输入检查通过 1/1 组测试，前端离线回归通过 61/61。后端使用 Slang C++ 12.2.0，只读 RTL、头文件和 v list，写入 SQLite。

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

在工作区根目录执行。工作区内已有 Slang、SQLite、Pistache、nlohmann-json 和 CoralNPU 固定样例。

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

重点回归包括 [test_on_demand.py](<backend/tests/test_on_demand.py>)、[test_rescan.py](<backend/tests/test_rescan.py>)、[test_struct_types.py](<backend/tests/test_struct_types.py>)、[test_module_layouts.py](<backend/tests/test_module_layouts.py>) 和前端 [README.md](<frontend/README.md>) 中的 `npm test`。

## 已知待确认事项

- `packed struct` 的成员级定义、成员路径和查询视图暂缓，设计入口为 [docs/STRUCT_TYPES_DESIGN.md](<docs/STRUCT_TYPES_DESIGN.md>)。
- Slang 顶层 API 不支持合成未出现的顶层参数组合。
- 额外编译选项、无默认值顶层参数和同步复位有效极性仍待确认。
- 布局并发写入、版本检查、孤儿对象清理和子模块展开上下文仍待确认。
- 普通源码 `package` 中类型变化的依赖过期范围已独立复现，恢复结构化类型节点时一并处理。

## 本次文档整理

本次变更把根目录项目文档移到 `docs/`，根目录保留 `AGENTS.md` 和本文件。迁移后的链接和文档职责已整理，但尚未提交。提交时按 [AGENTS.md](<AGENTS.md>) 的主仓库和后端子模块流程检查工作树。
