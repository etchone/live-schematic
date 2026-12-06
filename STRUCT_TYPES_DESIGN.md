# 结构化类型的成员级视图：设计方案（暂缓）

本文件记录 `packed struct` 成员级视图的调研结论与实现方案。**该节点当前暂缓**，因为现阶段不需要成员级视图。恢复该节点时以本文为起点，不必重新调研。

记录日期：2026-12-06。对应规格待确认项见 [SPEC.md](<SPEC.md>) 第 7 节与 [BACKEND_ARCHITECTURE.md](<BACKEND_ARCHITECTURE.md>) 第 7 节「待定设计」。

## 1. 结论先行

**`packed struct` 的整体级支持已经存在，且正确。** 调研时的实测（`pkg::payload_t` 含 `logic [7:0] data` 与 `logic valid`）结果如下：

| 项目 | 实测结果 |
| --- | --- |
| 类型名 | `wire pkg::payload_t`，含包限定名 |
| 位宽 | `9`（8 + 1 自动求出），不是空值 |
| 端口 | `in_pkt`、`out_pkt` 均正确发布，位宽 9 |
| 内部变量 | `mid` 正确发布为线网 |
| 跨模块连接 | `assign dout = in_pkt.data` 记为 `in_pkt` → `dout` |

原因是 [slang_project.cpp](<backend/src/analysis/slang_project.cpp>) 的 `bit_width()` 用 `type.isIntegral()` 判定，而 Slang 把 packed struct 视为 integral，`getBitWidth()` 直接给出总位宽。因此**不需要补齐大块基础能力**。

**缺的是成员级视图**，共三类，本质相同：

1. **成员读写被压平成整体。** `reg_pkt.data <= din` 与 `reg_pkt.valid <= vin` 都记为 `reg_pkt` 的写入，原理图上分不出两个字段。
2. **成员选择不进入连接查询。** `assign dout = in_pkt.data` 记为 `in_pkt` → `dout`，看不出取的是 `.data` 位段。
3. **结构体定义本身不发布。** 没有接口能查某个 struct 有哪些成员、各占多少位，前端无法展开渲染。

这三条都是「信息被压平」而非「能力缺失」。

**重要提醒：上述结论来自手工探测，`backend/tests/` 中没有任何 struct 相关用例，即整体级支持目前没有回归测试守护。** 恢复该节点时，建议先补一条最小的整体级回归（类型名、位宽、读写关系），再动成员级视图，否则成员级改动可能悄悄破坏整体行为而无人察觉。

## 2. 已裁定的设计取舍

调研时拟定的四个取舍点，恢复该节点时可直接沿用：

| # | 问题 | 结论 |
| --- | --- | --- |
| 1 | 成员信息放哪里：访问记录加成员路径，还是成员发布为独立线网 | **访问记录加成员路径**。不把成员发布为独立线网：后者会让网表行数按成员数膨胀，且与 `nets` 表 `UNIQUE(module_id, name)` 的「一个对象一行」语义冲突。网表保持简洁，成员信息挂在访问边与类型定义上，前端展开时用类型定义渲染。 |
| 2 | 结构体定义是否跨模块共享 | **每个模块各存一份，随 `module_id` 级联删除**。不引入全局类型表。 |
| 3 | unpacked struct 是否支持 | **不支持，只做 packed**。unpacked 没有固定位布局，语义与 packed 完全不同。但须在类型表里**如实标记它是 unpacked**，不能让它静默表现为位宽为空——否则前端无法区分「位宽未知」与「unpacked」。 |
| 4 | union 是否一起做 | **不做**。union 的成员共享同一段位，与 struct 的成员各占独立偏移的模型不一致。 |

## 3. 实现方案（三层）

### 3.1 第一层：发布结构体定义

```sql
CREATE TABLE struct_types (
    id INTEGER PRIMARY KEY,
    module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
    name TEXT NOT NULL,              -- 如 payload_t 或 pkg::payload_t
    package_name TEXT,               -- 来自哪个 package；模块内定义时为 NULL
    is_packed INTEGER NOT NULL CHECK (is_packed IN (0, 1)),
    bit_width INTEGER,               -- unpacked 时为 NULL
    UNIQUE(module_id, name)
);
CREATE TABLE struct_members (
    struct_id INTEGER NOT NULL REFERENCES struct_types(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('field', 'struct')),
    bit_offset INTEGER,              -- unpacked 或嵌套时为 NULL
    bit_width INTEGER,
    nested_struct_id INTEGER REFERENCES struct_types(id) ON DELETE SET NULL,
    ordinal INTEGER NOT NULL,        -- 声明顺序
    PRIMARY KEY (struct_id, name)
);
```

要点：

- **保存 `bit_offset` 与 `bit_width`**，前端才能画位段图。
- **嵌套 struct 用 `nested_struct_id` 递归表达**，不复制定义。
- Slang 侧用 `Type::getStruct()` 取 `StructType`，遍历其 `fields` 与每个字段的偏移。
- 随 `module_id` 级联删除，重解析时与其余分析结果一同重建。

### 3.2 第二层：成员选择进入读写记录

现状：`AccessVisitor::write_target` 遇到 `MemberAccessExpression` 只记录 `member->value()`，即压平成整体符号。

改动：同时记录**成员路径**，例如 `"data"`、`"nested.valid"`。可选实现是给访问记录增加一列 `member_path TEXT`（默认 `NULL` 表示整体访问），而不是新建表——因为路径与访问一一对应。

需要注意的展开位置不止 `write_target`，还有读路径（`handle(ValueExpressionBase)` 一类）中对 `ElementSelectExpression`、`RangeSelectExpression`、`MemberAccessExpression` 的处理，需一并覆盖，否则读出来仍是整体。

### 3.3 第三层：查询接口

`GET /api/modules/<name>` 响应增加 `struct_types` 数组，每项含成员列表（名称、类别、偏移、位宽、嵌套类型 id）。前端一次请求即可拿全，无需二次查询。

## 4. 验收要点

新增 CTest `backend_struct_types`，至少覆盖：

1. packed struct 的类型名、总位宽、成员名称与位偏移正确（含 `pkg::` 限定名）。
2. 嵌套 struct：外层成员指向内层类型，内层字段偏移相对于内层自身。
3. `assign reg_pkt.data = din` 与 `reg_pkt.valid = vin` 分别记为**不同成员**的读写，不再合并成整体。
4. 时序块中的成员写入与读取同样带路径。
5. 跨模块端口上的 struct 类型一致。
6. unpacked struct：类型表如实标记 `is_packed = 0` 且位宽为空，**不**伪造位宽。
7. 重解析后结构体定义与成员与其余分析结果同步重建；结构体成员改名或删除后旧记录不残留。
8. 断言必须能失败：不得只断言字段存在，须比较名称、偏移与位宽的实际取值。

预期 schema 版本由 8 升到 9，旧库按既定策略拒绝启动、不迁移。

## 5. 风险与待确认

- **unpacked struct 的静默降级**：当前 `bit_width()` 对非 integral 类型返回 0，存储层把 0 转成 `NULL`。若用户写了 unpacked struct，现在会得到一个位宽为空的线网，且没有任何提示。恢复该节点时应顺带处理，至少让类型表如实标记，避免前端把「packed 且位宽未知」和「unpacked」混为一谈。
- **成员路径与 `bit_width` 的关系**：位段选择（如 `reg_pkt.data[3:0]`）是否要记录为额外路径段，需要在前端形态明确后决定。本期方案只记录成员路径，不记录位段区间。
- **是否需要在 `nets` 上也输出成员展开**：本方案明确不输出。若将来前端需要「成员作为独立线网」的语义，属于另一项结构改动，不应在本节点内顺带引入。
