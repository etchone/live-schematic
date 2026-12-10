# AGENTS.md

本文件记录 Live Schematic 的协作工作流，供后续代理和开发者接手时遵循。产品需求、架构和进度分别见规格与计划文档。

## 1. 仓库与文档

| 路径 | 作用 |
| --- | --- |
| `docs/README.md` | 文档索引、职责、状态和事实归属。 |
| `docs/SPEC.md` | 软件需求规格，含接口要求与待确认事项。 |
| `docs/ROADMAP.md` | 已交付范围、验收状态和后续范围。 |
| `docs/BACKEND_ARCHITECTURE.md` | 后端运行边界、接口、发布、存储和待定设计。 |
| `docs/ON_DEMAND_ANALYSIS_DESIGN.md` | 已实施的按需解析、`-f`/`-v` 与 mtime 过期决策。 |
| `docs/STRUCT_TYPES_DESIGN.md` | 结构化类型成员级视图方案，当前暂缓。 |
| `handoff.md` | 当前节点、已验收范围、复现命令和下一步。每个验收节点结尾更新。 |
| `frontend/README.md` | VS Code 扩展的安装、使用和前端测试说明。 |
| `backend/` | 后端 Git 子模块，代码、测试和构建配置都在这里。 |

项目设计、需求和交接文档使用中文。`frontend/README.md` 面向扩展用户和 VS Code 打包工具，保留英文。文档只写用户确认或已验证的内容，未定事项放入待确认列表，不擅自补全实现细节。

## 2. 角色分工

一个验收节点拆成四类互不重叠的写入范围：

| 角色 | 职责 | 可见产物 |
| --- | --- | --- |
| 设计代理 | 生产代码：分析、服务、存储、构建配置。 | `backend/src/`、`backend/CMakeLists.txt` |
| 验证代理 | 测试用例和 CTest 注册，不碰生产代码。 | `backend/tests/` |
| 执行代理 | 独立构建、运行、覆盖率与日志。 | `backend/build/<node>/` |
| 主代理 | 拆分任务、审查、独立复核与提交。 | 文档、提交 |

规则：

- 软件任务（包括后端、前端、测试和构建验收）统一通过 `dispatch_subagent` 派发，`agent_preset` 选 `standard`。在任务描述中明确承担的角色、写入范围和验收标准。
- 每个共享任务在任务板登记，写明目标、写入范围和验收标准；依赖用任务依赖表达。
- 跨范围修改通过消息或共享契约文件协调，不直接修改他人文件。
- 依赖按模块命名；并行设计时不共享可变全局状态。
- 主代理审查后独立复跑测试；执行代理的结论不能替代主代理验收。
- 主代理负责分派、审查、独立运行验收、维护交接和提交。生产代码、测试及验收脚本的编写和修改交给对应代理。

## 3. 单节点流程

1. **核对现状。** 读 `handoff.md`，检查 `git status`，看主仓库与 `backend/` 子模块是否有未提交改动；有改动先审查而不是重做。
2. **定义验收。** 用可复现命令和断言描述「这个节点怎样算完成」，例如某个 REST 响应字段、某段源码行号或某个错误状态码。
3. **分派。** 设计、验证并行开工；执行代理等待两者交付后运行。
4. **审查。** 主代理读全部差异，重点看断言是否恒真、失败路径是否真的回滚、配置是否影响既有行为。
5. **独立验收。** 主代理在全新构建目录复跑；对关键缺陷可以要求验证代理写能暴露该缺陷的用例。
6. **收尾。** 更新 `handoff.md`；先提交后端子模块，再在主仓库提交子模块引用和交接记录。

## 4. 提交约定

只在验收通过后提交，两级提交都要维护：

```bash
# 1) 后端
cd backend
git add -A && git commit -m '<变更摘要>'

# 2) 主仓库：子模块引用 + 文档
cd ..
git add backend handoff.md docs AGENTS.md frontend/README.md
git commit -m 'Record <节点> validation'
```

提交后检查：`git rev-parse HEAD:backend` 等于 `git -C backend rev-parse HEAD`，两个工作树都干净。提交信息用祈使句英文，说明做了什么，不写「更新」「修改」这类空泛描述。

## 5. 测试规范

- 默认回归全部离线，不访问网络；真实样例使用固定提交的本地 checkout。唯一例外是 CoralNPU checkout 缺失时的首次拉取：用例运行时按固定提交下载到 `backend/build/fixtures/`，离线环境下自动降级为 `SKIP` 而非失败。
- 断言要能失败：避免恒真表达式、避免只断言 `require(result)` 而不比较内容；每个错误场景同时断言状态码、诊断信息和数据库快照不变。
- 覆盖正常路径、边界输入、解析失败、写入失败回滚、重启与重解析一致性。
- CTest 命名 `backend_<领域>`；服务类用例使用临时目录和 `--port 0`，退出时可靠清理进程。
- 运行命令：

```bash
PYTHONDONTWRITEBYTECODE=1 ctest --test-dir backend/build/<node> --output-on-failure
```

## 6. 构建与依赖

后端服务端需要 C++20。默认的 `cmake -S backend -B backend/build` 不需要任何 `-D` 参数：依赖在 configure 时按固定版本下载到 `backend/build/_deps`，之后复用已下载的源码，不再访问网络。固定版本：

- Slang v12.2（附注 tag 剥离到提交 `1130e4d42f799d2915b3253dfa9ff429f8cd3e14`）。
- SQLite 3.46.1 amalgamation（URL + SHA256）。
- Pistache v0.4.26、nlohmann-json 3.12.0（URL + SHA256）。

Slang 与本工程在同一构建树里编译，消费端链接 `slang::slang`；`SLANG_DEBUG` 由构建配置统一决定，不要在消费端手工定义。工作区里旧的本地前缀（`backend/build/third-party/slang-install`、`backend/build/deps/usr`）不再是构建前提。

CoralNPU 固定样例（提交 `a53eaab1f191544d3a7e5052b0aeb4722d29aaee`）是测试输入，不是构建依赖，不出现在 CMake 配置项里。`ctest` 先运行 `backend_coralnpu_checkout` 这个 fixture setup 步骤，由 `tests/prepare_coralnpu.py` 把它下载到 `backend/build/fixtures/coralnpu`；下载失败时该步骤打印 SKIP 并以 0 退出，依赖它的两个用例各自跳过。

网络下载慢或超时时，先导出代理（`ALL_PROXY`/`https_proxy`，本机可用 `http://localhost:7890`），删除下载失败的对应目录后重新 configure；依赖会留在 `backend/build/_deps`。

## 7. 代码与测试原则

用户确立的两条原则，适用于所有节点：

- **代码极致精简。** 只写当前需求确实需要的东西。删除不再成立的代码属于工作的一部分，不留给「以后可能有用」。新节点的设计先问「能不能少写一半」，再动手。
- **验证用例尽可能完全覆盖。** 用例覆盖面优先于编写速度。正常路径、边界输入、错误路径、失败回滚、重启与重解析一致性都要覆盖；断言必须能失败，不能恒真。

## 8. 待确认与决策

影响产品语义的选择由用户决定并记录：例如单文件重解析是否接纳新发现的头文件（已定：接纳并发布）。发现的设计缺口不扩大范围，先在消息中报告，由主代理决定是否另立任务，并写入 `handoff.md` 的下一节点。
