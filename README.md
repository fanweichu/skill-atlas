# Skill Atlas · 技能星图

把一台电脑上各个 AI（Claude Code、Codex、Gemini CLI，以及插件、项目内和系统自带）的 skill 画成一张可交互的本地星图：

- **星图**：按任务分成星系。星星越大说明用得越多，越暗说明越久没用；空心圈是从没用过的，带轨道环的是工作流。
- **流程**：工作流 skill 调用了哪些步骤 skill，以及 skill 之间的衔接，从左到右排成流水线。
- **时间线**：按上次使用的时间排开，一眼看出哪些 skill 被遗忘了。
- 点一颗星可以看它干什么、怎么干、哪些 AI 能用、上次什么时候用、和谁有关系；也可以在页面里修正分类和关系。

工作分两步：脚本扫描 skill 目录和本机的历史对话，然后让 AI 只分析新增或变化的 skill，写出分类、说明和关系。手动修正保存在单独的文件里，重新扫描不会覆盖。

## 安装

把下面这句话发给你在用的 AI（Claude Code、Codex、Gemini CLI 都可以）：

> 请按 https://github.com/fanweichu/skill-atlas 仓库里的 INSTALL.md 安装技能星图，装好后做第一次刷新并打开它。

AI 会按 [INSTALL.md](INSTALL.md) 完成全部步骤：检查环境、clone、注册到各个 AI、首次分析、打开页面。需要 Python 3.9+，不依赖第三方包；统计 Codex 使用次数还需要 `zstd`。

手动安装也只要两条命令：

```bash
git clone https://github.com/fanweichu/skill-atlas.git ~/.agents/skills/skill-atlas
sh ~/.agents/skills/skill-atlas/scripts/install.sh
```

装好后对 AI 说“打开技能星图”或“更新 skill 地图”即可，具体流程见 [SKILL.md](SKILL.md)。

**隐私**：扫描和统计由本地脚本完成，不联网。分类和关系由你自己的 AI 来分析：它会读取每个 skill 的简介、SKILL.md 开头一段、目录结构，以及历史对话的统计摘要（只有会话标题和次数，没有对话正文），这些内容会像平时对话一样发给该 AI 的服务商。页面服务只监听 `127.0.0.1`。所有结果都存放在下面的数据目录里，不会写进这个仓库。

## 数据放在哪

运行数据放在 `~/.local/share/skill-atlas`（可用 `SKILL_ATLAS_HOME` 改），不在仓库里：

| 文件 | 内容 |
|---|---|
| `inventory.json` | 扫描结果：skill、使用统计、明确引用、历史共现 |
| `evidence.json` | 交给 AI 分析的增量材料 |
| `semantic.json` | AI 分析结果 |
| `overrides.json` | 手动修正，优先级最高 |
| `history-cache.json` | 历史对话解析缓存 |
| `atlas.html` | 离线快照（只读） |

## 会扫描哪些位置

| 位置 | 对应 AI | 显示为 |
|---|---|---|
| `~/.agents/skills` | Codex、Gemini CLI | 个人 |
| `~/.claude/skills` | Claude Code | 个人 |
| `~/.codex/skills`、`~/.gemini/skills` | Codex、Gemini CLI | 个人 |
| 项目内的 `.agents/skills`、`.claude/skills`、`.codex/skills`、`.gemini/skills` | 对应 AI | 项目 |
| Claude、Codex、Gemini 的插件缓存 | 对应 AI | 插件或系统自带 |
| `~/.codex/skills/.system`，VS Code、Cursor 扩展自带的 skill | — | 系统自带（灰色，可隐藏） |
| `~/.claude/scheduled-tasks` | Claude Code | 定时任务（默认隐藏） |
| `~/.agents/skills-retired` | — | 已退役 |

- 项目文件夹的来源：历史对话里出现过的工作目录，加上 Codex 登记的项目。
- 想多扫一个目录，在数据目录里写 `config.json`：

  ```json
  {"extra_roots": [{"path": "~/work/skills", "agents": ["Claude"], "layer": "personal", "label": "工作 skill"}]}
  ```

## 历史记录

| AI | 读取位置 |
|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` |
| Codex | `~/.codex/sessions`（含 `.jsonl.zst`） |
| Gemini CLI | `~/.gemini/tmp/*/chats` |

- Gemini 的格式按公开资料解析，作者手上没有真实记录，没有实测。
- 统计规则见 [references/semantic-guide.md](references/semantic-guide.md#4-使用统计规则向用户解释时参考)。

## 开发

```bash
python3 -B -m unittest discover -s tests
```
