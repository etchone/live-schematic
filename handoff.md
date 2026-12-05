# Live Schematic 交接记录

## 当前节点

后端已通过「启动与查询」「信号分析」和「重解析与持久化」验收。C++17 严格告警构建通过 5/5 组 CTest，含固定版本 CoralNPU 清单、SQLite 迁移、信号流与重解析。C++20 的 `BUILD_SERVER=OFF` 构建通过 1/1 组默认测试。[规格](<SPEC.md>) · [架构](<BACKEND_ARCHITECTURE.md>) · [路线图](<ROADMAP.md>) · [C++17 测试日志](<backend/build/reparse-query/ctest.log>) · [C++20 测试日志](<backend/build/reparse-query/cxx20/ctest.log>)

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

SQLite 使用 `user_version=2`。实例与线网按模块名与局部名称保留布局。无名功能块的标识基于词元内容和同类内容的出现顺序，注释及空白变化后可保留标识。内容改变或相同块的相对顺序改变时，标识匹配可能改变。[解析](<backend/src/analysis/project.cpp>) · [存储](<backend/src/storage/storage.cpp>)

## 复现验证

在工作区根目录运行。依赖已解包至本地构建目录，CoralNPU 样例固定于提交 `a53eaab1f191544d3a7e5052b0aeb4722d29aaee`。

```bash
backend_deps="$PWD/backend/build/deps/usr"
cmake -S backend -B backend/build/reparse-query \
  -DCMAKE_BUILD_TYPE=Debug \
  -DCMAKE_CXX_STANDARD=17 -DCMAKE_CXX_STANDARD_REQUIRED=ON \
  '-DCMAKE_CXX_FLAGS=-Wall -Wextra -Wpedantic -Werror' \
  -DBUILD_TESTING=ON -DBUILD_SERVER=ON \
  -DCORALNPU_ROOT="$PWD/backend/build/fixtures/coralnpu" \
  -DCMAKE_INCLUDE_PATH="$backend_deps/include" \
  -DCMAKE_LIBRARY_PATH="$backend_deps/lib/x86_64-linux-gnu" \
  -DCMAKE_PREFIX_PATH="$backend_deps"
cmake --build backend/build/reparse-query --parallel 4
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build/reparse-query --output-on-failure
```

## 下一节点与提交

CoralNPU 的 83 个 RTL 文件已有路径和清单顺序校验。现有语义验收覆盖 ANSI 端口、基础线网与实例、受限 `assign`、`always` 和 `always_ff`。解析 CoralNPU 实际设计还需要处理预处理、参数和复杂语法，解析器选型仍待确认。[样例清单](<backend/tests/fixtures/coralnpu/rvv_design.f>) · [架构](<BACKEND_ARCHITECTURE.md>)

本阶段代码和测试已提交至后端子模块 `a9dad0b`。每个验收节点先提交后端，再在主仓库提交子模块引用与交接记录。
