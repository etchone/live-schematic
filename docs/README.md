# 文档索引

本目录保存产品需求、交付范围和后端设计。根目录只保留协作规则 [AGENTS.md](<../AGENTS.md>) 与当前节点交接 [handoff.md](<../handoff.md>)。扩展的安装、使用和前端测试说明继续放在 [frontend/README.md](<../frontend/README.md>)。

## 文档职责

| 文档 | 状态 | 内容 | 更新时机 |
| --- | --- | --- | --- |
| [SPEC.md](<SPEC.md>) | 现行 | 产品需求、外部接口、质量要求和待确认事项。 | 产品语义或验收条件改变时。 |
| [ROADMAP.md](<ROADMAP.md>) | 现行 | 已交付范围、验收状态和后续范围。 | 验收节点完成或交付范围改变时。 |
| [BACKEND_ARCHITECTURE.md](<BACKEND_ARCHITECTURE.md>) | 现行 | 运行边界、REST 行为、按需解析、发布、存储和待定设计。 | 后端实现或持久化语义改变时。 |
| [ON_DEMAND_ANALYSIS_DESIGN.md](<ON_DEMAND_ANALYSIS_DESIGN.md>) | 已实施 | 按需解析、v list、`-v` 索引、mtime 过期和 rescan 的决策与验收入口。 | 该节点的实现语义改变时。 |
| [STRUCT_TYPES_DESIGN.md](<STRUCT_TYPES_DESIGN.md>) | 暂缓 | `packed struct` 成员级视图的调研结论和候选方案。 | 恢复该节点或裁定方案时。 |
| [AUTO_LOGIC_BLOCKS_DESIGN.md](<AUTO_LOGIC_BLOCKS_DESIGN.md>) | 已实施 | 首次解析自动逻辑块的分组规则、命名、发布语义和验收要求。 | 实现语义改变时。 |
| [BLOCK_AWARE_LAYOUT_DESIGN.md](<BLOCK_AWARE_LAYOUT_DESIGN.md>) | 已实施 | 逻辑块感知自动排版的目标、约束、实现边界和验收要求。 | 实现语义改变时。 |

## 事实归属

- 需求条款和产品验收条件只写在 `SPEC.md`。
- 路由、状态码、表结构、发布和重解析规则只写在 `BACKEND_ARCHITECTURE.md`。
- 版本范围和节点状态只写在 `ROADMAP.md`。
- 节点决策和实施偏差只写在对应设计文档。
- 当前工作树、复现命令、提交状态和下一步只写在根目录 `handoff.md`。
- 前端安装、使用、布局文档格式和前端测试只写在 `frontend/README.md`。

文档只记录用户确认或已验证的内容。未裁定事项集中列在对应文档的待确认章节。代码和测试是实现事实的最终依据，文档中的接口和 schema 描述需要与它们同步。
