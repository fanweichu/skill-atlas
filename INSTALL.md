# 安装说明（写给 AI）

用户把这个仓库地址交给你、让你“安装技能星图”时，按下面的步骤做完，不需要再问用户。适用于 Linux 和 macOS。

## 1. 检查环境

```bash
python3 -c 'import sys; print(sys.version)'   # 需要 3.9 或更高
command -v git
command -v zstd || echo "没有 zstd"           # 只影响 Codex 使用次数的统计
```

- 没有 Python 3.9+：停下，告诉用户需要先装 Python。
- 没有 `zstd`，而 `~/.codex/sessions` 里有 `.zst` 文件：用系统包管理器装 `zstd`（如 `sudo apt install zstd`、`sudo dnf install zstd`、`brew install zstd`）。需要 sudo 密码时请用户自己运行这条命令；用户不方便装也可以跳过，其他功能照常可用。

## 2. 下载

```bash
git clone https://github.com/fanweichu/skill-atlas.git ~/.agents/skills/skill-atlas
```

- 仓库是私有的：clone 失败、提示要登录时，先看 `gh auth status`。已登录就用 `gh repo clone fanweichu/skill-atlas ~/.agents/skills/skill-atlas`；没登录就请用户运行 `gh auth login`，或者配置好能访问这个仓库的 SSH key，再改用 `git@github.com:fanweichu/skill-atlas.git`。
- 目标目录已经存在时，进去执行 `git pull`，不要删掉重下。

## 3. 注册到各个 AI

```bash
sh ~/.agents/skills/skill-atlas/scripts/install.sh
```

这个脚本会做三件事：

- 把 skill 链接到 `~/.agents/skills`（Codex、Gemini CLI 读这里）；
- 如果 `~/.claude` 存在，再链接到 `~/.claude/skills`（Claude Code 读这里）；
- 运行一次自检。

已经存在的同名真实文件夹不会被覆盖。脚本最后打印 `installed` 才算成功。

## 4. 第一次刷新

按 [SKILL.md](SKILL.md) 的“刷新”一节做：

1. `scan` 扫描 skill 和历史对话；
2. 读 `references/semantic-guide.md` 和 `evidence.json`；
3. 为每个 skill 写分类、说明和关系，存进 `semantic.json`；
4. `validate`、`build`、`serve --detach --open`。

第一次刷新时所有 skill 都要分析，比以后的增量刷新慢。

## 5. 交给用户

- 给用户网址 `http://127.0.0.1:8765/`（端口被占用时以 `serve` 打印的为准）。
- 机器没有图形界面时，`serve --open` 会打印一条 `ssh -L` 端口转发命令，照抄给用户即可。
- 简短汇报：扫到多少个 skill、几个工作流，以及哪些部分没统计到（比如缺少 `zstd`）。

## 以后更新

```bash
git -C ~/.agents/skills/skill-atlas pull
```

更新后让 AI “更新技能星图”。用户的数据在 `~/.local/share/skill-atlas`，代码更新不会碰它们。
