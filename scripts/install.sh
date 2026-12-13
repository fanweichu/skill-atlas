#!/usr/bin/env sh
# Register this skill with every AI agent found on this machine (Linux or macOS).
# Safe to run again; existing links are refreshed, real folders are never overwritten.
set -eu
SRC="$(cd "$(dirname "$0")/.." && pwd -P)"
NAME="skill-atlas"

link() { # $1 = skills folder
  dir="$1"
  mkdir -p "$dir"
  target="$dir/$NAME"
  if [ -L "$target" ]; then
    ln -sfn "$SRC" "$target"
    echo "  refreshed $target"
  elif [ -e "$target" ]; then
    if [ "$(cd "$target" && pwd -P)" = "$SRC" ]; then
      echo "  already here: $target"
    else
      echo "  skipped $target (a different folder already exists there)"
    fi
  else
    ln -s "$SRC" "$target"
    echo "  linked $target"
  fi
}

echo "[skill-atlas] source: $SRC"
command -v python3 >/dev/null 2>&1 || { echo "python3 is required (3.9+)"; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || { echo "python3 3.9+ is required"; exit 1; }

# ~/.agents/skills is read by Codex and Gemini CLI; Claude Code reads ~/.claude/skills.
link "$HOME/.agents/skills"
if [ -d "$HOME/.claude" ]; then link "$HOME/.claude/skills"; fi

if ! python3 -c 'import compression.zstd' 2>/dev/null && ! python3 -c 'import zstandard' 2>/dev/null && ! command -v zstd >/dev/null 2>&1; then
  if ls "$HOME"/.codex/sessions/*/*/*/*.zst >/dev/null 2>&1; then
    echo "  note: Codex history is zstd-compressed; install the 'zstd' package to count Codex usage"
  fi
fi
# smoke test: the CLI loads and can see its data folder
python3 -B "$SRC/scripts/atlas.py" status >/dev/null 2>&1 || { echo "  warning: 'atlas.py status' failed; run it by hand to see why"; exit 1; }
echo "[skill-atlas] installed. First run: ask your AI to \"更新技能星图\" (or follow SKILL.md: scan -> AI analysis -> build -> serve)."
