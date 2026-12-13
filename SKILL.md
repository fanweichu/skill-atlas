---
name: skill-atlas
description: 把这台电脑上各个 AI（Claude Code、Codex、Gemini CLI 及插件、项目内、系统自带）的 skill 画成一张可交互的本地星图：按任务分星系，显示工作流与调用关系、哪个 AI 能用、多久没用，并支持在网页里手动修正。用户说“打开技能星图”“看看我有哪些 skill”“更新 skill 地图”“哪些 skill 很久没用”“这些 skill 之间什么关系”，或要求修正星图里的分类和关系时使用。不用于创建或修改某个具体 skill。
---

# 技能星图

脚本负责扫描、统计和画图；AI 只负责读 `evidence.json` 里新增或变化的 skill，写分类、中文说明和关系判断。不要把 skill 全文、历史对话或 `inventory.json` 读进上下文。

- 脚本：`scripts/atlas.py`（只用 Python 标准库，3.9+）。下文的 `$SKILL_DIR` 是本文件所在目录。
- 数据目录：`~/.local/share/skill-atlas`（可用环境变量 `SKILL_ATLAS_HOME` 改）。里面的 `semantic.json` 是 AI 分析结果，`overrides.json` 是用户的手动修正。
- 页面：`serve` 打开的本地网页可以保存修正；`atlas.html` 是离线快照，只能看。

## 只打开看看

数据目录里已有分析结果，用户只是要看时，不重新扫描：

```bash
python3 -B "$SKILL_DIR/scripts/atlas.py" build
python3 -B "$SKILL_DIR/scripts/atlas.py" serve --detach --open
```

`serve --detach` 在后台启动本地服务并返回；已经在运行时只打开浏览器。浏览器默认用 Chrome，`SKILL_ATLAS_BROWSER` 可指定其他浏览器。

## 刷新（用户说“更新”“重新扫描”，或第一次使用）

1. 扫描。第一次会读完所有历史对话，可能要一两分钟，之后走缓存：

   ```bash
   python3 -B "$SKILL_DIR/scripts/atlas.py" scan
   ```

2. 报告里 `needs AI analysis` 为 0 时直接跳到第 4 步。否则读 `references/semantic-guide.md`，再读数据目录里的 `evidence.json`。它只包含新增、变化或从没分析过的 skill，每条都附有描述、目录结构、明确的文件引用、历史对话里的共现记录，以及上一次的分析结果。
3. 按指南更新 `semantic.json`：
   - 只改 evidence 里列出的 skill，以及和它们有关的关系。
   - 对没变的 skill，不要为了统一文风去重写。
   - `removed` 里列出的 skill 已经不在磁盘上，删掉它们的条目和关系。
   - 每个写入的条目都要带上 evidence 里给的 `fingerprint`。
4. 校验并构建，再打开：

   ```bash
   python3 -B "$SKILL_DIR/scripts/atlas.py" validate
   python3 -B "$SKILL_DIR/scripts/atlas.py" build
   python3 -B "$SKILL_DIR/scripts/atlas.py" serve --detach --open
   ```

5. 告诉用户：
   - 扫到多少 skill、新增或变化了哪些、新发现了哪些关系；
   - 有哪些 AI 推测的关系把握不大；
   - 如果脚本报告某类历史记录读不了（例如 Codex 的 zstd 记录没有解码器），说明影响：那部分使用次数会偏少。

用户要求“全部重新分析”时，用 `scan --deep`。

## 修正

- 用户在 `serve` 打开的网页里修正，会直接写入 `overrides.json`。
- 用户在对话里说“把 A 归到 B 类”“A 不调用 B”“隐藏 X”时，按 `references/semantic-guide.md` 里的格式编辑 `overrides.json`，然后运行 `build`。如果服务在运行，刷新页面即可看到。
- 手动修正永远优先于 AI 结果；以后重新扫描、重新分析都不会覆盖它。只有用户明确要求时才删改 `overrides.json`。

## 边界

- 只读各 AI 的 skill 目录和历史记录，不修改任何 skill、配置或对话。
- 历史对话只在本机统计，不外传。evidence 里的会话标题只用来判断关系，不要抄进回复。
- 使用次数和“上次使用”是按启发式规则统计的，规则见 `references/semantic-guide.md`；向用户转述时不要说成精确值。

## 命令

| 命令 | 作用 |
|---|---|
| `scan [--deep] [--full-history]` | 发现 skill、统计历史、生成 evidence |
| `build` | 合并分析结果与修正，生成 `atlas.html` |
| `refresh` | `scan` 后接 `build` |
| `serve [--detach] [--open] [--port N]` | 启动本地网页，可保存修正 |
| `stop` | 停止后台服务 |
| `status` / `validate` | 查看状态 / 校验 JSON |
