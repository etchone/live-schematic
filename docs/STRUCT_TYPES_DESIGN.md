# 结构化类型的成员级视图

本文记录 `packed struct` 成员级视图的调研结论和候选实现方案。该节点当前暂缓。恢复时以本文为起点，并先确认规格中的待确认事项。

对应需求见 [SPEC.md](<SPEC.md>)，后端总架构见 [BACKEND_ARCHITECTURE.md](<BACKEND_ARCHITECTURE.md>)。

## 1. 当前能力

`packed struct` 的整体级支持已经完成并有回归覆盖。当前行为包括

- 发布带 package 限定名的结构化类型名。
- 求出 packed struct 的总位宽。
- 正确发布 struct 类型的端口和内部线网。
- 保持整体连接和整体读写关系。
- include 内类型变化后能够随依赖过期重解析。

当前缺少成员级视图

1. `reg_pkt.data` 和 `reg_pkt.valid` 的读写会压平成 `reg_pkt` 的整体访问。
2. `assign dout = in_pkt.data` 的查询结果不保留成员选择路径。
3. 没有接口返回结构体成员、偏移和成员位宽。

这些内容属于信息粒度扩展，不应破坏现有整体级行为。现有整体级回归见 [test_struct_types.py](<../backend/tests/test_struct_types.py>)。

## 2. 已记录的设计取舍

| 问题 | 方案 |
| --- | --- |
| 成员信息放置位置 | 在访问记录上增加成员路径，不把成员拆成独立线网。 |
| 结构体定义作用域 | 每个模块变体保存一份，随模块变体级联删除。 |
| unpacked struct | 不作为本节点的 packed 成员视图实现，但类型信息应明确标记 unpacked。 |
| union | 不纳入本节点。union 成员共享位段，语义不同。 |

## 3. 候选实现

### 3.1 发布结构体定义

可以新增 `struct_types` 和 `struct_members`，保存类型名、package 名、是否 packed、总位宽、成员顺序、成员偏移、成员位宽和嵌套类型引用。结构体定义与模块变体绑定，重解析时随分析结果整体重建。

### 3.2 保存成员路径

访问记录增加可为空的 `member_path`。空值代表整体访问，`data` 和 `nested.valid` 分别代表成员路径。读路径和写路径都需要覆盖 `MemberAccessExpression`，并评估 `ElementSelectExpression` 与 `RangeSelectExpression` 的组合语义。

### 3.3 查询返回

模块查询增加 `struct_types` 数组，返回结构体成员名称、类别、偏移、位宽和嵌套类型引用。前端使用这些数据展开类型视图。

## 4. 验收要求

恢复本节点时至少覆盖

- package 限定名、总位宽、成员顺序、成员偏移和成员位宽。
- 嵌套 struct 的类型引用和相对偏移。
- 连续赋值与时序块中的成员读写路径。
- 跨模块 struct 端口类型。
- unpacked struct 的明确标记和空位宽。
- 重解析后的成员增删改和旧记录清理。
- 现有整体级类型名、位宽、连接和读写回归继续通过。

每个断言都应比较实际名称、偏移和位宽，不能只断言字段存在。

## 5. 待确认事项

- 位段选择是否需要记录为成员路径之外的区间信息。
- 是否需要让前端把成员显示为独立连接对象。当前候选方案不拆分 `nets`。
- unpacked struct 的查询形态和诊断方式。
- schema 版本变化时的重建策略。当前后端 schema 为 `user_version=10`，没有历史迁移。
