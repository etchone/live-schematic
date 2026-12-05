# Live Schematic 交接记录

## 当前节点

首版后端已完成「启动与查询」和「信号分析」。模块、端口、实例连接、功能块、信号读写和时钟域随启动导入写入 SQLite，通过 Pistache REST API 查询。Linux 上 GCC 15.2 C++17 严格告警构建及四组 CTest 通过。[软件需求规格](<SPEC.md>) · [后端架构](<BACKEND_ARCHITECTURE.md>) · [路线图](<ROADMAP.md>) · [CTest 日志](<backend/build/signal-query/ctest.log>)

## 接口与分析范围

服务默认监听 `127.0.0.1:8080`。指定 `--port 0` 后，从启动输出取得实际端口。`GET /api/modules/<name>` 返回模块图，`GET /api/modules/<name>/source` 和 `GET /api/modules/<name>/instances/<instance>/source` 返回源码文件及包含首尾的行号。[启动入口](<backend/src/app/backend.cpp>) · [REST 服务](<backend/src/http/server.cpp>)

模块图新增 `blocks` 和 `domains`。每个功能块返回源码范围、可空的 `domain_id` 和以线网为粒度的 `accesses`。时钟域按时钟、边沿、可选的异步复位和复位边沿区分。支持块首 `if (rst)` 或 `if (!rst_n)` 与双边沿事件极性匹配的异步复位，同步复位条件和使能作为普通读依赖。组合逻辑的 `domain_id` 为 `null`。[解析实现](<backend/src/analysis/project.cpp>) · [模块图序列化](<backend/src/storage/storage.cpp>)

解析范围包括 ANSI 端口、`wire`、`reg`、`logic`、简单子模块实例和受限语法的 `assign`、`always`、`always_ff`。参数、预处理、函数调用和复杂语句仍待支持。当前功能块名称由种类和源码行范围生成，移动源码行会改变标识。CoralNPU 固定提交 `a53eaab1f191544d3a7e5052b0aeb4722d29aaee` 的 83 个文件已覆盖清单、路径和顺序校验，RTL 语义验收使用小型夹具。[CoralNPU 清单](<backend/tests/fixtures/coralnpu/rvv_design.f>) · [信号分析夹具](<backend/tests/fixtures/signal_flow.sv>)

## SQLite 与验证

数据库现使用 `user_version=2`。迁移新增 `clock_domains`、`functional_blocks`、`block_accesses`，与本次启动导入在同一个事务中提交。旧库的实例与线网布局按模块名和局部对象名保留。回归覆盖正常升级、布局跨重启保留、写入失败后的 v1 schema 和数据回滚、语法错误后的已提交图保留，以及原有查询接口。[存储实现](<backend/src/storage/storage.cpp>) · [信号与迁移用例](<backend/tests/test_signal_analysis.py>) · [启动与查询用例](<backend/tests/test_startup_query.py>)

独立执行和复核均通过四组 CTest。C++20 离线输入构建和测试也通过。`gcov` 记录到解析器 309/356 行（86.8%）。集成用例直接终止服务进程，成功请求路径的计数未能写回，HTTP 和存储覆盖率统计不完整。[C++20 日志](<backend/build/signal-query/cxx20/ctest.log>)

在工作区根目录执行。SQLite、Pistache 和 nlohmann-json 已解包到本地构建目录，CoralNPU 样例已签出。

```bash
backend_deps="$PWD/backend/build/deps/usr"
cmake -S backend -B backend/build/signal-query \
  -DCMAKE_BUILD_TYPE=Debug \
  -DCMAKE_CXX_STANDARD=17 -DCMAKE_CXX_STANDARD_REQUIRED=ON \
  '-DCMAKE_CXX_FLAGS=-Wall -Wextra -Wpedantic -Werror' \
  -DBUILD_TESTING=ON -DBUILD_SERVER=ON \
  -DCORALNPU_ROOT="$PWD/backend/build/fixtures/coralnpu" \
  -DCMAKE_INCLUDE_PATH="$backend_deps/include" \
  -DCMAKE_LIBRARY_PATH="$backend_deps/lib/x86_64-linux-gnu" \
  -DCMAKE_PREFIX_PATH="$backend_deps"
cmake --build backend/build/signal-query --parallel 4
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build/signal-query --output-on-failure
```

## 下一节点与工作区

下一节点是「重解析与持久化」，包括全量和指定文件重解析、跨文件依赖更新、稳定标识及无名块的布局匹配。CoralNPU 实际 RTL 语义支持仍依赖后续解析器选型和语法覆盖。[后端架构](<BACKEND_ARCHITECTURE.md>) · [路线图](<ROADMAP.md>)

本阶段后端源码、构建配置和测试已提交到子模块 `2f881a4`。后续每个验收节点先提交后端子模块，再在主仓库提交更新后的子模块引用和交接记录。
