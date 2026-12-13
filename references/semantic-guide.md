# 分析指南：semantic.json 与 overrides.json

## 1. 输入：evidence.json

| 字段 | 内容 |
|---|---|
| `skills[]` | 需要分析的 skill：`id`、`fingerprint`、`layer`（personal/project/plugin/system/scheduled/archived）、`agents`、`description`、`outline`（标题）、`excerpt`（正文开头）、`files`（各子目录文件数）、`used_in`（最近用过它的会话标题）、`explicit_refs`、`co_used`、`previous`（上次的分析结果） |
| `categories` | 现有分类，优先沿用 |
| `removed` | 已从磁盘消失的 skill |
| `all_skill_ids` | 全部 skill 的 id，写关系时只能用这些 id |

`explicit_refs` 是脚本在 skill 文件里找到的、对另一个 skill 名字的字面提及，附带出处片段。`co_used` 是历史对话里同一会话先后用到两个 skill 的次数，附带会话标题。两者都只是线索，需要你来判断。

## 2. 输出：semantic.json

```json
{
  "version": 1,
  "categories": [{"id": "fitness", "name": "健身训练", "blurb": "一句话说明这个星系放什么"}],
  "skills": {
    "daily-coach": {
      "fingerprint": "照抄 evidence 里的值",
      "title": "每日教练",
      "category": "fitness",
      "role": "workflow",
      "what": "一两句话：它替用户完成什么事。",
      "how": ["3–5 步，每步一行", "写它怎么做，不写注意事项"]
    }
  },
  "relations": [
    {"from": "daily-coach", "to": "video-check", "type": "calls",
     "basis": "explicit", "confidence": 0.9, "note": "一句话说明怎么关联"}
  ]
}
```

### 分类

- 按**用户要完成的任务**分，不按技术或来源分。比如“人物生图”“酒馆 RP”“财务与投资”。
- 一般 6–12 个分类。新 skill 能放进已有分类就不新建。分类 `id` 一旦确定就不要改，改名只改 `name`。
- 系统自带的 skill 也要分类。和个人 skill 做同类事的，放进同一个分类。

### 每个 skill

- `title`：中文短名，8 字左右，让人一眼认出是干什么的；已退役或定时任务在括号里注明。
- `what`：从用户视角写结果，60 字以内；不写“本 skill”“用于”这类套话。
- `how`：3–5 步的简略流程，每步 25 字以内。系统自带的 skill 可以只写 `what`，`how` 留空数组。
- `role`：
  - `workflow`：把别的 skill 当作步骤来编排；
  - `step`：主要被别的 skill 调用；
  - `standalone`：独立使用。
  - 拿不准时省略，脚本会按 `calls` 关系自动判断。

### 关系类型

| type | 含义 | 判断标准 |
|---|---|---|
| `calls` | A 把 B 当作自己的一个步骤 | A 的说明或脚本明确把某步交给 B，或直接引用 B 的文件、脚本 |
| `feeds` | A 的产出通常接着交给 B | 文件证据，或多次在同一会话里先 A 后 B、且能说出交接的是什么 |
| `overlaps` | 做的事情相近、容易混淆或可以互相替代 | 用途描述明显重叠 |
| `mentions` | 只是文件里提到，例如参考它的写法 | 有字面提及，但不构成调用或交接 |
| `none` | 否掉一条字面提及：它不是关系 | 例如“不要改 X”、示例清单、碰巧同名的普通单词 |

- `basis`：`explicit`（文件里写明）、`history`（主要依据历史共现）、`inferred`（根据用途推测）。
- `confidence`：0–1。0.5 以下的关系不要写。
- 方向：`calls` 和 `feeds` 从发起方指向被调用方或接收方；`overlaps` 的方向没有意义。
- 共现不等于关系：创建 skill、查官方文档这类通用工具，常和维护 skill 的会话同时出现，不能因此就连线。
- 每个 `explicit_refs` 都要有个交代：要么写成一条真实关系，要么写一条 `none` 否掉。没交代的提及会在星图里显示成浅色的“文件提及”线。

## 3. 用户修正：overrides.json

手动修正永远优先，重新扫描或重新分析都不会覆盖它。用户在对话里提出修正时，按下面的格式编辑：

```json
{
  "skills": {
    "some-skill": {"category": "fitness", "title": "新名字", "role": "step", "hidden": true, "what": "…", "how": ["…"]}
  },
  "categories": {"c-xxx": {"id": "c-xxx", "name": "新分类", "blurb": ""}},
  "relations_add": [{"from": "a", "to": "b", "type": "calls", "note": "用户说明"}],
  "relations_remove": [{"from": "a", "to": "b", "type": "feeds"}]
}
```

只写用户要改的字段。`relations_remove` 不写 `type` 时，删除这两个 skill 之间的所有关系。

## 4. 使用统计规则（向用户解释时参考）

- **算作一次使用**：
  - Claude 调用 Skill 工具，或用户输入 `/skill名`；
  - Codex 用户消息里出现 `$skill名`；
  - 任何 AI 运行了 skill 目录下的脚本；
  - Codex / Gemini 读取了 `SKILL.md`，且同一会话没有修改这个 skill。
- **算作维护，不算使用**：同一会话里编辑过这个 skill 的文件。
- **忽略**：
  - 一条命令同时涉及 3 个以上 skill 的（视为批量扫描）；
  - Claude 单纯读取 `SKILL.md` 的（多半是在查看或修改它）。
- 同一会话只计一次。“距上次使用”以扫描当天为准。
- **读不到的记录**：网页版 Claude / ChatGPT 的对话不在本机，统计不到；已被 AI 工具清理的旧会话也统计不到。
