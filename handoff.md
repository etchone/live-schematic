# Live Schematic 交接记录

## 当前节点

后端已通过「启动与查询」「信号分析」和「重解析与持久化」验收。本轮将服务端默认解析路径切换到 Slang C++ 12.2.0。Debug 和 Release 严格告警构建各通过 6/6 组 CTest，离线输入构建通过 1/1 组测试。Debug 服务链接 Release 版 Slang 时，构建配置按已安装库选择源码位置 ABI。[规格](<SPEC.md>) · [架构](<BACKEND_ARCHITECTURE.md>) · [路线图](<ROADMAP.md>) · [Debug 日志](<backend/build/slang-query/debug-fixed/ctest.log>) · [Release 日志](<backend/build/slang-query/release/ctest.log>) · [离线日志](<backend/build/slang-query/offline/ctest.log>)

## 后端接口

服务默认监听 `127.0.0.1:8080`。指定 `--port 0` 后，启动输出会给出实际端口。模块图包含端口、实例、线网、布局、功能块读写关系和时钟域。源码定位返回文件路径与包含首尾的行号。[REST 实现](<backend/src/http/server.cpp>)

| 请求 | 行为 |
| --- | --- |
| `GET /api/modules/<name>` | 查询模块图。 |
| `GET /api/modules/<name>/source` | 查询模块所在的文件与行范围。 |
| `GET /api/modules/<name>/instances/<instance>/source` | 查询实例所在的文件与行范围。 |
| `POST /api/reparse` | 接受空请求体，重读 v list 与其中的全部源码。 |
| `POST /api/reparse/file` | 接受 `{"path":"rtl/leaf.sv"}`，从磁盘读取指定文件，结合其他文件的已发布快照重新分析及绑定。相对路径以启动目录为基准。 |

重解析成功后共同更新数据库内容与内存快照。格式无效返回 `400`，文件不在已发布项目中返回 `404`，输入读取或分析失败返回 `422`，写入失败返回 `500`。失败后服务继续提供上一次的已提交结果。子模块定义移除时，实例保留目标名和源码位置，端点在定义恢复后重新绑定。[项目服务](<backend/src/app/project_service.cpp>) · [重解析测试](<backend/tests/test_reparse.py>)

SQLite 使用 `user_version=3`。端口和线网的 `bit_width` 表示已求值的整数或 packed 类型位宽，unpacked 数组及无法表示的位宽返回 `null`。迁移与分析发布共用事务。实例和线网按模块名与局部名称保留布局。无名功能块的标识由语法词元与相同内容的出现顺序生成，插入注释或空行后可保持一致。[Slang 适配](<backend/src/analysis/slang_project.cpp>) · [信号分析](<backend/src/analysis/slang_blocks.cpp>) · [存储](<backend/src/storage/storage.cpp>)

## 复现验证

在工作区根目录运行。服务端需要 C++20 和已安装的 Slang 12.2.0（提交 `1130e4d42f799d2915b3253dfa9ff429f8cd3e14`）。下列命令使用本地安装，其他依赖也已解包到构建目录。CoralNPU 样例固定于提交 `a53eaab1f191544d3a7e5052b0aeb4722d29aaee`。`BUILD_SERVER=OFF` 可独立构建输入检查工具。

```bash
backend_deps="$PWD/backend/build/deps/usr"
slang_prefix="$PWD/backend/build/third-party/slang-install"
cmake -S backend -B backend/build/slang-query/release \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_STANDARD=20 -DCMAKE_CXX_STANDARD_REQUIRED=ON \
  '-DCMAKE_CXX_FLAGS=-Wall -Wextra -Wpedantic -Werror' \
  -DBUILD_TESTING=ON -DBUILD_SERVER=ON \
  -DCORALNPU_ROOT="$PWD/backend/build/fixtures/coralnpu" \
  -DCMAKE_INCLUDE_PATH="$backend_deps/include" \
  -DCMAKE_LIBRARY_PATH="$backend_deps/lib/x86_64-linux-gnu" \
  -DCMAKE_PREFIX_PATH="$slang_prefix;$backend_deps"
cmake --build backend/build/slang-query/release --parallel 4
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build/slang-query/release --output-on-failure
```

## 下一节点与提交

CoralNPU 的 83 个设计文件通过清单校验，其中 `Aligner`、`MultiFifo`、`handshake_ff`、`edff`、`cdffr` 已通过选定的 RTL 语义验收。当前按模块名查询，优先返回默认参数视图。完整 RVV 工程导入还需要将头文件和编译选项纳入源码快照，并扩展实例参数变体和复杂层级的图映射。[语义回归](<backend/tests/test_coralnpu_graph.py>) · [样例清单](<backend/tests/fixtures/coralnpu/rvv_design.f>)

本阶段代码和测试已提交至后端子模块 `118b999`。每个验收节点先提交后端，再在主仓库提交子模块引用与交接记录。
