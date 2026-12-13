#!/usr/bin/env python3
"""Skill Atlas: scan local AI agent skills, mine chat history, build an interactive star map.

Commands
  scan            discover skills + parse history -> inventory.json, evidence.json
  build           merge inventory + semantic + overrides -> atlas.html
  refresh         scan, then build
  serve           local server with live correction saving (use --detach --open)
  status          show data location and what still needs AI analysis
  validate        check semantic.json / overrides.json against the inventory

Only the Python standard library is required. Codex history is zstd-compressed:
the script uses compression.zstd (Python 3.14+), the `zstandard` module, or the
`zstd` command line tool, whichever exists.
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import hashlib
import http.server
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

HOME = Path.home()
SKILL_DIR = Path(__file__).resolve().parents[1]
ASSETS = SKILL_DIR / "assets"
DATA_DIR = Path(os.environ.get("SKILL_ATLAS_HOME") or (HOME / ".local" / "share" / "skill-atlas")).expanduser()
DEFAULT_PORT = 8765
SCHEMA = 1
PARSER_VERSION = 2  # bump when history parsing changes, to invalidate history-cache.json

LAYER_RANK = {"personal": 0, "project": 1, "plugin": 2, "scheduled": 3, "system": 4, "archived": 5}
TEXT_EXT = {".md", ".txt", ".yaml", ".yml", ".json", ".py", ".sh", ".js", ".ts", ".toml"}
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", ".cache"}


# --------------------------------------------------------------------------- utils

def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def read_json(path: Path, default: Any) -> Any:
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default
    except json.JSONDecodeError as exc:
        sys.exit(f"[skill-atlas] {path} is not valid JSON: {exc}")


def write_json(path: Path, data: Any, indent: Optional[int] = 1) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=indent)
        fh.write("\n")
    os.replace(tmp, path)


def short(text: str, n: int) -> str:
    text = re.sub(r"\s+", " ", text or "").strip()
    return text if len(text) <= n else text[: n - 1] + "…"


def tilde(path: str) -> str:
    h = str(HOME)
    return "~" + path[len(h):] if path.startswith(h) else path


def parse_ts(value: Any) -> Optional[str]:
    """Normalise timestamps (ISO strings or epoch numbers) to ISO-8601 Z."""
    if value is None:
        return None
    try:
        if isinstance(value, (int, float)):
            secs = value / 1000 if value > 1e11 else value
            return dt.datetime.fromtimestamp(secs, dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        s = str(value)
        if re.match(r"^\d{4}-\d{2}-\d{2}T", s):
            return s[:19] + "Z"
    except (ValueError, OverflowError, OSError):
        return None
    return None


# --------------------------------------------------------------------------- frontmatter

def parse_frontmatter(text: str) -> Tuple[Dict[str, str], str]:
    if not text.startswith("---"):
        return {}, text
    end = re.search(r"^---\s*$", text[3:], re.M)
    if not end:
        return {}, text
    block = text[3: 3 + end.start()]
    body = text[3 + end.end():]
    meta: Dict[str, str] = {}
    lines = block.splitlines()
    i = 0
    while i < len(lines):
        m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", lines[i])
        if not m:
            i += 1
            continue
        key, val = m.group(1), m.group(2).strip()
        if val in ("|", ">", "|-", ">-", "|+", ">+"):
            parts = []
            i += 1
            while i < len(lines) and (lines[i].startswith(" ") or not lines[i].strip()):
                parts.append(lines[i].strip())
                i += 1
            meta[key] = (" " if val.startswith(">") else "\n").join(p for p in parts if p)
            continue
        if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
            val = val[1:-1]
            if m.group(2).strip().startswith('"'):
                val = val.replace('\\"', '"')
        meta[key] = val
        i += 1
    return meta, body


# --------------------------------------------------------------------------- discovery

class Root:
    def __init__(self, path: Path, agents: List[str], layer: str, source: str, project: Optional[str] = None,
                 plugin: Optional[str] = None):
        self.path, self.agents, self.layer, self.source = path, agents, layer, source
        self.project, self.plugin = project, plugin


def newest_versions(pattern: str, depth_of_version: int) -> List[Path]:
    """For plugin caches laid out .../<plugin>/<version>/skills/<name>/SKILL.md keep the newest version."""
    best: Dict[str, Tuple[float, Path]] = {}
    for p in glob.glob(pattern):
        path = Path(p)
        parts = path.parts
        version_dir = Path(*parts[: len(parts) - depth_of_version])
        key = str(version_dir.parent) + "::" + path.parent.name
        mt = version_dir.stat().st_mtime if version_dir.exists() else 0
        if key not in best or mt > best[key][0]:
            best[key] = (mt, path)
    return [v[1] for v in best.values()]


def project_roots_from_history(config: Dict[str, Any]) -> List[Path]:
    roots: set = set()
    cache = read_json(DATA_DIR / "history-cache.json", {}).get("files", {})
    for entry in cache.values():
        for c in entry.get("cwds", []):
            roots.add(c)
    state = HOME / ".codex" / ".codex-global-state.json"
    if state.exists():
        try:
            data = json.loads(state.read_text(encoding="utf-8", errors="replace"))
            for key, val in data.items():
                if any(k in key for k in ("workspace-roots", "local-projects", "project-order")):
                    for s in re.findall(r'"(/[^"]+)"', json.dumps(val, ensure_ascii=False)):
                        roots.add(s)
        except (json.JSONDecodeError, OSError):
            pass
    for extra in config.get("project_roots", []):
        roots.add(str(Path(extra).expanduser()))
    out: set = set()
    home = str(HOME)
    for r in roots:
        p = Path(r)
        # walk up from the working directory to (excluding) home: skills may live in a parent project
        while str(p).startswith(home) and str(p) != home and len(p.parts) > 2:
            out.add(p)
            p = p.parent
    return sorted(out)


AGENT_HOMES = {"Claude": ".claude", "Codex": ".codex", "Gemini": ".gemini"}
AGENT_BIN = {"Claude": "claude", "Codex": "codex", "Gemini": "gemini"}


def agent_present(agent: str) -> bool:
    """Only claim a skill is usable by an agent that is actually installed or has been used here."""
    if agent not in AGENT_HOMES:
        return True
    return (HOME / AGENT_HOMES[agent]).is_dir() or shutil.which(AGENT_BIN[agent]) is not None


def discovery_roots(config: Dict[str, Any]) -> List[Root]:
    roots: List[Root] = [
        Root(HOME / ".agents" / "skills", ["Codex", "Gemini"], "personal", "~/.agents/skills"),
        Root(HOME / ".claude" / "skills", ["Claude"], "personal", "~/.claude/skills"),
        Root(HOME / ".codex" / "skills", ["Codex"], "personal", "~/.codex/skills"),
        Root(HOME / ".codex" / "skills" / ".system", ["Codex"], "system", "Codex 内置"),
        Root(HOME / ".gemini" / "skills", ["Gemini"], "personal", "~/.gemini/skills"),
        Root(HOME / ".agents" / "skills-retired", [], "archived", "已退役"),
        Root(HOME / ".claude" / "skills-retired", [], "archived", "已退役"),
        Root(HOME / ".claude" / "scheduled-tasks", ["Claude"], "scheduled", "Claude 定时任务"),
    ]
    for proj in project_roots_from_history(config):
        for sub, agents in ((".agents/skills", ["Codex", "Gemini"]), (".claude/skills", ["Claude"]),
                            (".codex/skills", ["Codex"]), (".gemini/skills", ["Gemini"])):
            d = proj / sub
            if d.is_dir():
                roots.append(Root(d, agents, "project", tilde(str(proj)), project=tilde(str(proj))))
    for extra in config.get("extra_roots", []):
        roots.append(Root(Path(extra["path"]).expanduser(), extra.get("agents", []), extra.get("layer", "personal"),
                          extra.get("label", extra["path"])))
    return roots


def plugin_skill_files() -> List[Tuple[Path, List[str], str, str]]:
    """(SKILL.md, agents, layer, plugin label) for plugin-provided skills."""
    out: List[Tuple[Path, List[str], str, str]] = []
    seen: set = set()
    installed = read_json(HOME / ".claude" / "plugins" / "installed_plugins.json", {})
    for pname, entries in (installed.get("plugins") or {}).items():
        for e in entries if isinstance(entries, list) else []:
            ip = Path(e.get("installPath", ""))
            for f in glob.glob(str(ip / "skills" / "*" / "SKILL.md")):
                out.append((Path(f), ["Claude"], "plugin", pname.split("@")[0]))
                seen.add(str(Path(f).resolve()))
    for f in newest_versions(str(HOME / ".claude/plugins/cache/*/*/*/skills/*/SKILL.md"), 4):
        if str(f.resolve()) not in seen:
            out.append((f, ["Claude"], "plugin", f.parts[-5]))
    for f in newest_versions(str(HOME / ".codex/plugins/cache/*/*/*/skills/*/SKILL.md"), 4):
        market = f.parts[-6]
        layer = "system" if market.startswith("openai") else "plugin"
        out.append((f, ["Codex"], layer, f.parts[-5]))
    for f in glob.glob(str(HOME / ".gemini/extensions/*/skills/*/SKILL.md")):
        out.append((Path(f), ["Gemini"], "plugin", Path(f).parts[-4]))
    for base in (".vscode", ".vscode-server", ".cursor", ".windsurf"):
        for f in newest_versions(str(HOME / base / "extensions/*/skills/*/SKILL.md"), 3):
            ext = re.sub(r"-\d[\w.]*$", "", f.parts[-4])
            out.append((f, ["VS Code"], "system", ext))
    return out


def skill_files(skill_dir: Path) -> List[Path]:
    files: List[Path] = []
    for dirpath, dirnames, filenames in os.walk(skill_dir, followlinks=False):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
        for fn in filenames:
            if fn.startswith(".") or fn.endswith((".pyc", ".tmp")):
                continue
            files.append(Path(dirpath) / fn)
        if len(files) > 400:
            break
    return files


def describe_skill(skill_md: Path) -> Dict[str, Any]:
    text = skill_md.read_text(encoding="utf-8", errors="replace")
    meta, body = parse_frontmatter(text)
    sdir = skill_md.parent
    files = skill_files(sdir)
    groups: Dict[str, int] = {}
    h = hashlib.sha1(text.encode("utf-8", "replace"))
    latest = skill_md.stat().st_mtime
    for f in sorted(files):
        rel = f.relative_to(sdir)
        top = rel.parts[0] if len(rel.parts) > 1 else "(root)"
        groups[top] = groups.get(top, 0) + 1
        try:
            st = f.stat()
            h.update(f"{rel}:{st.st_size}".encode())
            latest = max(latest, st.st_mtime)
        except OSError:
            pass
    headings = [re.sub(r"^#+\s*", "", ln).strip() for ln in body.splitlines() if re.match(r"^#{1,3}\s", ln)]
    return {
        "name": (meta.get("name") or sdir.name).strip(),
        "dir_name": sdir.name,
        "description": meta.get("description", "").strip(),
        "body": body,
        "outline": headings[:16],
        "file_groups": groups,
        "lines": text.count("\n") + 1,
        "fingerprint": h.hexdigest()[:16],
        "modified": dt.datetime.fromtimestamp(latest, dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }


def discover(config: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    candidates: List[Tuple[Path, List[str], str, str, Optional[str], Optional[str]]] = []
    for root in discovery_roots(config):
        if not root.path.is_dir():
            continue
        for child in sorted(root.path.iterdir()):
            if child.name.startswith(".") and root.layer != "system":
                continue
            md = child / "SKILL.md"
            if md.is_file():
                candidates.append((md, root.agents, root.layer, root.source, root.project, None))
    for md, agents, layer, plugin in plugin_skill_files():
        candidates.append((md, agents, layer, "插件 " + plugin, None, plugin))

    by_real: Dict[str, Dict[str, Any]] = {}
    for md, agents, layer, source, project, plugin in candidates:
        real = str(md.parent.resolve())
        entry = by_real.setdefault(real, {"real": real, "places": []})
        entry["places"].append({"path": tilde(str(md.parent)), "agents": agents, "layer": layer,
                                "source": source, "project": project, "plugin": plugin})

    skills: Dict[str, Dict[str, Any]] = {}
    for real, entry in by_real.items():
        try:
            info = describe_skill(Path(real) / "SKILL.md")
        except OSError:
            continue
        sid = info["name"]
        places = entry["places"]
        layer = min((p["layer"] for p in places), key=lambda l: LAYER_RANK.get(l, 9))
        agents = sorted({a for p in places for a in p["agents"] if agent_present(a)})
        project = next((p["project"] for p in places if p["project"]), None)
        plugin = next((p["plugin"] for p in places if p["plugin"]), None)
        rec = skills.get(sid)
        if rec is None:
            rec = skills[sid] = {"id": sid, **info, "layer": layer, "agents": agents, "project": project,
                                 "plugin": plugin, "home": tilde(real), "locations": [], "copies_differ": False,
                                 "aliases": sorted({info["dir_name"], sid})}
        else:  # same skill name in several real folders (copies, plugin versions)
            if LAYER_RANK.get(layer, 9) < LAYER_RANK.get(rec["layer"], 9):
                rec.update({k: info[k] for k in ("description", "body", "outline", "file_groups", "lines", "modified")})
                rec["layer"], rec["home"] = layer, tilde(real)
            if info["fingerprint"] != rec["fingerprint"] and rec["layer"] not in ("system",):
                rec["copies_differ"] = True
            rec["agents"] = sorted(set(rec["agents"]) | set(agents))
            rec["project"] = rec["project"] or project
            rec["plugin"] = rec["plugin"] or plugin
            rec["aliases"] = sorted(set(rec["aliases"]) | {info["dir_name"]})
        rec["locations"].extend(places)
    # Retired copies of active skills are not separate stars.
    return skills


# --------------------------------------------------------------------------- explicit references

def distinctive(name: str) -> bool:
    return ("-" in name or ":" in name or "_" in name) and len(name) >= 6 or len(name) >= 12


def explicit_refs(skills: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
    names: Dict[str, str] = {}
    for sid, s in skills.items():
        for alias in s["aliases"]:
            if distinctive(alias):
                names[alias] = sid
    if not names:
        return []
    pattern = re.compile(r"(?<![\w-])(" + "|".join(sorted(map(re.escape, names), key=len, reverse=True)) + r")(?![\w-])")
    refs: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for sid, s in skills.items():
        if s["layer"] == "system":
            continue
        sdir = Path(s["home"].replace("~", str(HOME), 1))
        for f in skill_files(sdir):
            if f.suffix.lower() not in TEXT_EXT:
                continue
            try:
                if f.stat().st_size > 300_000:
                    continue
                text = f.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            for line in text.splitlines():
                for m in pattern.finditer(line):
                    target = names[m.group(1)]
                    if target == sid:
                        continue
                    key = (sid, target)
                    rel = str(f.relative_to(sdir))
                    r = refs.setdefault(key, {"from": sid, "to": target, "files": [], "snippets": []})
                    if rel not in r["files"]:
                        r["files"].append(rel)
                    if len(r["snippets"]) < 3:
                        r["snippets"].append(f"{rel}: {short(line, 180)}")
    return list(refs.values())


# --------------------------------------------------------------------------- history mining

WRITE_RE = re.compile(r"(\*\*\* (Update|Add|Delete) File:|\bsed -i\b|\btee\b|(?<![<>-])>{1,2}\s*[\"']?[~/$\w.-]*skills|"
                      r"\bmv\b|\bcp\b|\brm\b|\bln -s|write_text\(|cat\s*>)")


class Matcher:
    """Map paths / names found in tool calls to skill ids.

    With skills=None it runs in raw mode: every candidate name is kept as written. History is cached in raw
    form, so adding or renaming a skill does not force re-reading every transcript.
    """

    def __init__(self, skills: Optional[Dict[str, Dict[str, Any]]] = None):
        self.raw = skills is None
        self.by_name: Dict[str, str] = {}
        for sid, s in (skills or {}).items():
            for alias in s["aliases"]:
                self.by_name[alias] = sid
            self.by_name[sid] = sid
        self.path_re = re.compile(r"skills(?:-retired)?/([A-Za-z0-9_.:+-]+)(/|\b)")
        self.md_re = re.compile(r"/([A-Za-z0-9_.+-]+)/SKILL\.md")

    def name(self, raw: str) -> Optional[str]:
        raw = (raw or "").strip().lstrip("/$")
        if self.raw:
            return raw or None
        if raw in self.by_name:
            return self.by_name[raw]
        if ":" in raw and raw.split(":")[-1] in self.by_name:
            return self.by_name[raw.split(":")[-1]]
        return None

    def in_text(self, text: str) -> List[str]:
        found: List[str] = []
        for rx in (self.md_re, self.path_re):
            for m in rx.finditer(text):
                sid = m.group(1) if self.raw else self.by_name.get(m.group(1))
                if sid and sid not in found and not sid.startswith("."):
                    found.append(sid)
        return found


def classify_command(text: str, sid_count: int) -> str:
    if sid_count >= 3:
        return "bulk"
    if WRITE_RE.search(text):
        return "maint"
    if "/scripts/" in text or re.search(r"python3?\s+[^\n]*skills/", text):
        return "invoke"
    if "SKILL.md" in text:
        return "read"
    return "inspect"


def zstd_lines(path: Path) -> Iterable[bytes]:
    try:
        from compression import zstd  # type: ignore  # Python 3.14+
        with zstd.open(path, "rb") as fh:
            yield from fh
        return
    except ImportError:
        pass
    try:
        import zstandard  # type: ignore
        with open(path, "rb") as raw:
            with zstandard.ZstdDecompressor().stream_reader(raw) as reader:
                buf = b""
                while True:
                    chunk = reader.read(1 << 20)
                    if not chunk:
                        break
                    buf += chunk
                    *lines, buf = buf.split(b"\n")
                    yield from lines
                if buf:
                    yield buf
        return
    except ImportError:
        pass
    exe = shutil.which("zstd")
    if not exe:
        raise RuntimeError("no zstd decoder")
    out = subprocess.run([exe, "-dcq", str(path)], capture_output=True).stdout
    yield from out.split(b"\n")


def ev(ts: Optional[str], sid: str, kind: str) -> Dict[str, Any]:
    return {"ts": ts, "skill": sid, "kind": kind}


def parse_claude(path: Path, m: Matcher) -> Dict[str, Any]:
    events: List[Dict[str, Any]] = []
    titles: Dict[str, str] = {}
    first_prompt = ""
    cwds: set = set()
    keys = (b'"Skill"', b"SKILL.md", b"/skills/", b"<command-name>", b"-title", b"agent-name", b'"cwd"')
    with open(path, "rb") as fh:
        for line in fh:
            if not any(k in line for k in keys):
                continue
            try:
                d = json.loads(line)
            except json.JSONDecodeError:
                continue
            t = d.get("type")
            if t == "custom-title":
                titles["custom"] = d.get("customTitle", "")
                continue
            if t == "ai-title":
                titles["ai"] = d.get("aiTitle", "")
                continue
            if t == "agent-name":
                titles["agent"] = d.get("agentName", "")
                continue
            if t not in ("assistant", "user"):
                continue
            if d.get("cwd") and len(cwds) < 5:
                cwds.add(d["cwd"])
            ts = parse_ts(d.get("timestamp"))
            content = (d.get("message") or {}).get("content")
            if isinstance(content, str):
                if t == "user" and not first_prompt and not content.startswith("<"):
                    first_prompt = content
                for cmd in re.findall(r"<command-name>/?([^<\s]+)</command-name>", content):
                    sid = m.name(cmd)
                    if sid:
                        events.append(ev(ts, sid, "invoke"))
                continue
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "text" and t == "user" and not first_prompt:
                    txt = b.get("text", "")
                    if not txt.startswith("<"):
                        first_prompt = txt
                if b.get("type") != "tool_use":
                    continue
                name, inp = b.get("name", ""), b.get("input") or {}
                if name == "Skill":
                    sid = m.name(str(inp.get("skill", "")))
                    if sid:
                        events.append(ev(ts, sid, "invoke"))
                    continue
                blob = json.dumps(inp, ensure_ascii=False)
                sids = m.in_text(blob)
                if not sids:
                    continue
                if name in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
                    kind = "maint"
                elif name == "Read":
                    kind = "read" if len(sids) < 3 else "bulk"
                else:
                    kind = classify_command(blob, len(sids))
                for sid in sids:
                    events.append(ev(ts, sid, kind))
    title = titles.get("custom") or titles.get("ai") or titles.get("agent") or short(first_prompt, 60)
    # Claude Code loads skills through the Skill tool; a bare Read is someone looking at the file.
    for e in events:
        if e["kind"] == "read":
            e["kind"] = "inspect"
    return {"agent": "Claude", "session": path.stem, "title": title, "events": events, "cwds": sorted(cwds)}


def parse_codex(path: Path, m: Matcher, titles: Dict[str, str]) -> Dict[str, Any]:
    events: List[Dict[str, Any]] = []
    session = re.sub(r"\.jsonl(\.zst)?$", "", path.name)
    sid_match = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", path.name)
    session_id = sid_match.group(1) if sid_match else session
    cwds: set = set()
    first_prompt = ""
    lines = zstd_lines(path) if path.suffix == ".zst" else open(path, "rb")
    for line in lines:
        if b"session_meta" in line[:120]:
            try:
                d = json.loads(line)
                p = d.get("payload") or {}
                if p.get("cwd"):
                    cwds.add(p["cwd"])
            except json.JSONDecodeError:
                pass
            continue
        if not (b"SKILL.md" in line or b"skills/" in line or b"$" in line):
            continue
        if b'"response_item"' not in line[:200]:
            continue
        try:
            d = json.loads(line)
        except json.JSONDecodeError:
            continue
        p = d.get("payload") or {}
        ts = parse_ts(d.get("timestamp"))
        ptype = p.get("type")
        if ptype == "message" and p.get("role") == "user":
            for c in p.get("content") or []:
                txt = c.get("text", "") if isinstance(c, dict) else ""
                if not txt or txt.lstrip().startswith(("<", "[")):
                    continue
                if not first_prompt:
                    first_prompt = txt
                for name in re.findall(r"(?<![\w$])\$([A-Za-z0-9][A-Za-z0-9_.:-]{2,})", txt[:4000]):
                    sid = m.name(name)
                    if sid:
                        events.append(ev(ts, sid, "invoke"))
            continue
        if ptype in ("function_call", "custom_tool_call", "local_shell_call"):
            blob = p.get("arguments") or p.get("input") or json.dumps(p.get("action") or {}, ensure_ascii=False)
            if not isinstance(blob, str):
                blob = json.dumps(blob, ensure_ascii=False)
            # one exec call may batch several commands; classify each command separately
            chunks = re.split(r"tools\.\w+\(", blob) if "tools." in blob else [blob]
            for chunk in chunks:
                sids = m.in_text(chunk)
                if not sids:
                    continue
                kind = classify_command(chunk, len(sids))
                # Codex loads a skill by reading its SKILL.md ("read" counts as use unless the session edits it)
                for sid in sids:
                    events.append(ev(ts, sid, kind))
    if hasattr(lines, "close"):
        lines.close()  # type: ignore[union-attr]
    title = titles.get(session_id) or short(first_prompt, 60)
    return {"agent": "Codex", "session": session_id, "title": title, "events": events, "cwds": sorted(cwds)}


def parse_gemini(path: Path, m: Matcher) -> Dict[str, Any]:
    """Gemini CLI keeps chats as JSON under ~/.gemini/tmp/<project>/chats/. Format not verified on every version."""
    events: List[Dict[str, Any]] = []
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
        docs = [json.loads(raw)] if path.suffix == ".json" else [json.loads(l) for l in raw.splitlines() if l.strip()]
    except (OSError, json.JSONDecodeError):
        return {"agent": "Gemini", "session": path.stem, "title": "", "events": [], "cwds": []}
    first_prompt = ""

    def walk(node: Any, ts: Optional[str]) -> None:
        nonlocal first_prompt
        if isinstance(node, dict):
            ts = parse_ts(node.get("timestamp")) or ts
            name = str(node.get("name", ""))
            args = node.get("args") if isinstance(node.get("args"), dict) else None
            if args is not None:
                if "skill" in name.lower():
                    sid = m.name(str(args.get("name") or args.get("skill") or ""))
                    if sid:
                        events.append(ev(ts, sid, "invoke"))
                else:
                    blob = json.dumps(args, ensure_ascii=False)
                    sids = m.in_text(blob)
                    kind = classify_command(blob, len(sids))
                    for sid in sids:
                        events.append(ev(ts, sid, kind))
            if node.get("type") == "user" and not first_prompt and isinstance(node.get("content"), str):
                first_prompt = node["content"]
            for v in node.values():
                walk(v, ts)
        elif isinstance(node, list):
            for v in node:
                walk(v, ts)

    for d in docs:
        walk(d, None)
    return {"agent": "Gemini", "session": path.stem, "title": short(first_prompt, 60), "events": events, "cwds": []}


def history_files() -> List[Tuple[str, Path]]:
    out: List[Tuple[str, Path]] = []
    for f in glob.glob(str(HOME / ".claude/projects/**/*.jsonl"), recursive=True):
        out.append(("claude", Path(f)))
    for base in ("sessions", "archived_sessions"):
        for pat in ("**/*.jsonl", "**/*.jsonl.zst"):
            for f in glob.glob(str(HOME / ".codex" / base / pat), recursive=True):
                out.append(("codex", Path(f)))
    for pat in ("tmp/*/chats/*.json", "tmp/*/chats/*.jsonl", "tmp/*/logs.json"):
        for f in glob.glob(str(HOME / ".gemini" / pat)):
            out.append(("gemini", Path(f)))
    return out


def mine_history(skills: Dict[str, Dict[str, Any]], full: bool = False) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    m = Matcher(None)  # raw names in the cache; resolved to skill ids below
    resolve = Matcher(skills)
    cache_path = DATA_DIR / "history-cache.json"
    cache = {} if full else read_json(cache_path, {})
    files_cache: Dict[str, Any] = cache.get("files", {}) if cache.get("parser") == PARSER_VERSION else {}
    codex_titles: Dict[str, str] = {}
    idx = HOME / ".codex" / "session_index.jsonl"
    if idx.exists():
        for line in idx.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                d = json.loads(line)
                codex_titles[d.get("id", "")] = d.get("thread_name", "")
            except json.JSONDecodeError:
                pass
    stats = {"Claude": 0, "Codex": 0, "Gemini": 0, "parsed_now": 0, "skipped": 0}
    new_cache: Dict[str, Any] = {}
    sessions: List[Dict[str, Any]] = []
    files = history_files()
    t0 = time.time()
    for i, (kind, path) in enumerate(files):
        try:
            st = path.stat()
        except OSError:
            continue
        key = str(path)
        stamp = [st.st_size, int(st.st_mtime)]
        hit = files_cache.get(key)
        if hit and hit.get("stamp") == stamp:
            rec = hit
        else:
            try:
                if kind == "claude":
                    rec = parse_claude(path, m)
                elif kind == "codex":
                    rec = parse_codex(path, m, codex_titles)
                else:
                    rec = parse_gemini(path, m)
            except RuntimeError:
                stats["skipped"] += 1
                continue
            except OSError:
                continue
            rec["stamp"] = stamp
            stats["parsed_now"] += 1
            if stats["parsed_now"] % 100 == 0:
                print(f"  …history {i + 1}/{len(files)} files, {time.time() - t0:.0f}s", flush=True)
        if kind == "codex" and not rec.get("title"):
            rec["title"] = codex_titles.get(rec.get("session", ""), "")
        new_cache[key] = rec
        stats[rec["agent"]] += 1
        events = []
        for e in rec["events"]:
            sid = resolve.name(e["skill"])
            if sid:
                events.append({**e, "skill": sid})
        if events:
            sessions.append({**rec, "events": events})
    write_json(cache_path, {"parser": PARSER_VERSION, "files": new_cache}, indent=None)
    return sessions, stats


def summarise_usage(skills: Dict[str, Dict[str, Any]], sessions: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    usage: Dict[str, Dict[str, Any]] = {sid: {"sessions": 0, "last_used": None, "first_used": None, "by_agent": {},
                                             "last_maintained": None, "maint_sessions": 0, "recent_titles": []}
                                       for sid in skills}
    pairs: Dict[Tuple[str, str], Dict[str, Any]] = {}
    # Merge Claude subagent transcripts into their parent session.
    merged: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for s in sessions:
        key = (s["agent"], s["session"])
        if key in merged:
            merged[key]["events"] += s["events"]
        else:
            merged[key] = {**s, "events": list(s["events"])}
    for s in merged.values():
        per: Dict[str, Dict[str, Any]] = {}
        for e in s["events"]:
            if e["kind"] == "bulk":
                continue
            p = per.setdefault(e["skill"], {"kinds": set(), "first": None, "last": None})
            p["kinds"].add(e["kind"])
            if e["ts"]:
                p["first"] = min(p["first"] or e["ts"], e["ts"])
                p["last"] = max(p["last"] or e["ts"], e["ts"])
        used: List[Tuple[str, str]] = []
        for sid, p in per.items():
            if sid not in usage:
                continue
            u = usage[sid]
            maint = "maint" in p["kinds"]
            # explicit invocation always counts; merely reading a skill counts only when the session did not edit it
            is_use = "invoke" in p["kinds"] or ("read" in p["kinds"] and not maint)
            if maint:
                u["maint_sessions"] += 1
                u["last_maintained"] = max(u["last_maintained"] or "", p["last"] or "") or None
            if is_use:
                u["sessions"] += 1
                u["last_used"] = max(u["last_used"] or "", p["last"] or "") or None
                if p["first"]:
                    u["first_used"] = min(u["first_used"] or p["first"], p["first"])
                a = u["by_agent"].setdefault(s["agent"], {"sessions": 0, "last": None})
                a["sessions"] += 1
                a["last"] = max(a["last"] or "", p["last"] or "") or None
                if s.get("title"):
                    u["recent_titles"].append((p["last"] or "", s["title"]))
                used.append((p["first"] or "", sid))
        used.sort()
        if 2 <= len(used) <= 8:
            for i in range(len(used)):
                for j in range(i + 1, len(used)):
                    a, b = used[i][1], used[j][1]
                    pr = pairs.setdefault((a, b), {"from": a, "to": b, "sessions": 0, "titles": []})
                    pr["sessions"] += 1
                    if s.get("title") and len(pr["titles"]) < 4:
                        pr["titles"].append(short(s["title"], 60))
    for sid, u in usage.items():
        u["recent_titles"] = [short(t, 60) for _, t in sorted(u["recent_titles"], reverse=True)[:4]]
        skills[sid]["usage"] = u
    return sorted(pairs.values(), key=lambda p: -p["sessions"])


# --------------------------------------------------------------------------- scan / evidence

def load_config() -> Dict[str, Any]:
    return read_json(DATA_DIR / "config.json", {})


def cmd_scan(args: argparse.Namespace) -> Dict[str, Any]:
    config = load_config()
    print(f"[skill-atlas] data: {DATA_DIR}")
    skills = discover(config)
    print(f"  found {len(skills)} skills")
    sessions, stats = mine_history(skills, full=args.full_history)
    # Project roots learned from history may reveal more project-level skills: rediscover once.
    again = discover(config)
    if set(again) != set(skills):
        skills = again
        sessions, stats = mine_history(skills, full=False)
        print(f"  found {len(skills)} skills after reading project folders from history")
    co_use = summarise_usage(skills, sessions)
    refs = explicit_refs(skills)
    for s in skills.values():
        s["excerpt"] = short(re.sub(r"```.*?```", " ", s.pop("body"), flags=re.S), 1400)
    inventory = {
        "schema": SCHEMA, "generated_at": now_iso(), "host": platform.node(), "platform": platform.system(),
        "history": stats, "skills": sorted(skills.values(), key=lambda s: s["id"]),
        "explicit_refs": refs, "co_use": co_use,
    }
    write_json(DATA_DIR / "inventory.json", inventory)
    evidence = make_evidence(inventory, deep=args.deep)
    write_json(DATA_DIR / "evidence.json", evidence)
    print(f"  history sessions: Claude {stats['Claude']}, Codex {stats['Codex']}, Gemini {stats['Gemini']}"
          f" (parsed now {stats['parsed_now']}, undecodable {stats['skipped']})")
    print(f"  explicit references: {len(refs)}, co-used pairs: {len(co_use)}")
    n = len(evidence["skills"])
    print(f"  needs AI analysis: {n} skill(s){' (deep)' if args.deep else ''} -> {DATA_DIR / 'evidence.json'}")
    if evidence["removed"]:
        print(f"  gone from disk since last analysis: {', '.join(evidence['removed'])}")
    return inventory


def make_evidence(inventory: Dict[str, Any], deep: bool = False) -> Dict[str, Any]:
    semantic = read_json(DATA_DIR / "semantic.json", {})
    known = semantic.get("skills", {})
    pending = []
    for s in inventory["skills"]:
        k = known.get(s["id"])
        if not deep and k and k.get("fingerprint") == s["fingerprint"]:
            continue
        rel_refs = [r for r in inventory["explicit_refs"] if s["id"] in (r["from"], r["to"])][:6]
        rel_pairs = [p for p in inventory["co_use"] if s["id"] in (p["from"], p["to"])][:6]
        light = s["layer"] == "system"
        pending.append({
            "id": s["id"], "fingerprint": s["fingerprint"], "layer": s["layer"], "agents": s["agents"],
            "project": s["project"], "plugin": s["plugin"],
            "description": short(s["description"], 700),
            "outline": [] if light else s["outline"][:12],
            "excerpt": "" if light else short(s["excerpt"], 1100),
            "files": s["file_groups"],
            "used_in": s.get("usage", {}).get("recent_titles", []),
            "explicit_refs": rel_refs, "co_used": rel_pairs,
            "previous": k or None,
        })
    ids = {s["id"] for s in inventory["skills"]}
    return {
        "generated_at": inventory["generated_at"],
        "instructions": "Read references/semantic-guide.md, then update semantic.json for every item in skills.",
        "categories": semantic.get("categories", []),
        "skills": pending,
        "removed": sorted(set(known) - ids),
        "all_skill_ids": sorted(ids),
    }


# --------------------------------------------------------------------------- build

REL_TYPES = ("calls", "feeds", "overlaps", "mentions")
# In semantic.json an AI may also write type "none" to say an explicit mention is not a real relation.


def merge_data() -> Dict[str, Any]:
    inventory = read_json(DATA_DIR / "inventory.json", None)
    if inventory is None:
        sys.exit("[skill-atlas] no inventory yet; run `atlas.py scan` first")
    semantic = read_json(DATA_DIR / "semantic.json", {})
    overrides = read_json(DATA_DIR / "overrides.json", {})
    sem_sk = semantic.get("skills", {})
    ov_sk = overrides.get("skills", {})

    categories = {c["id"]: dict(c) for c in semantic.get("categories", []) if c.get("id")}
    for cid, c in (overrides.get("categories") or {}).items():
        categories.setdefault(cid, {"id": cid, "name": cid, "blurb": ""}).update(c)
    categories.setdefault("uncategorized", {"id": "uncategorized", "name": "待分析", "blurb": "还没有 AI 分析结果的 skill"})

    ids = {s["id"] for s in inventory["skills"]}
    nodes = []
    for s in inventory["skills"]:
        sem = sem_sk.get(s["id"], {})
        ov = ov_sk.get(s["id"], {})
        node = {
            "id": s["id"], "layer": s["layer"], "agents": s["agents"], "project": s["project"], "plugin": s["plugin"],
            "description": s["description"], "files": s["file_groups"], "lines": s["lines"], "modified": s["modified"],
            "copies_differ": s.get("copies_differ", False), "usage": s.get("usage", {}),
            "title": sem.get("title") or s["id"], "category": sem.get("category") or "uncategorized",
            "role": sem.get("role"), "what": sem.get("what") or short(s["description"], 160),
            "how": sem.get("how") or [], "analyzed": bool(sem),
            "stale": bool(sem) and sem.get("fingerprint") != s["fingerprint"],
            "hidden": False, "manual": sorted(ov.keys()),
        }
        for k in ("title", "category", "role", "what", "how", "hidden"):
            if k in ov:
                node[k] = ov[k]
        if node["category"] not in categories:
            categories[node["category"]] = {"id": node["category"], "name": node["category"], "blurb": ""}
        nodes.append(node)

    rels: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
    rejected = set()
    for r in semantic.get("relations", []):
        if r.get("type") == "none":
            rejected |= {(r.get("from"), r.get("to")), (r.get("to"), r.get("from"))}
        elif r.get("from") in ids and r.get("to") in ids and r.get("type") in REL_TYPES:
            rels[(r["from"], r["to"], r["type"])] = {**r, "basis": r.get("basis", "inferred")}
    covered = {(a, b) for a, b, _ in rels} | {(b, a) for a, b, _ in rels} | rejected
    for r in inventory.get("explicit_refs", []):
        if (r["from"], r["to"]) not in covered:
            rels[(r["from"], r["to"], "mentions")] = {"from": r["from"], "to": r["to"], "type": "mentions",
                                                      "basis": "explicit", "note": "文件里提到了它",
                                                      "evidence": r["snippets"][:2]}
    for r in overrides.get("relations_remove", []):
        for key in [k for k in rels if k[0] == r.get("from") and k[1] == r.get("to") and (not r.get("type") or k[2] == r["type"])]:
            rels.pop(key)
    for r in overrides.get("relations_add", []):
        if r.get("from") in ids and r.get("to") in ids and r.get("type") in REL_TYPES:
            rels[(r["from"], r["to"], r["type"])] = {**r, "basis": "manual"}

    co = {(p["from"], p["to"]): p for p in inventory.get("co_use", [])}
    for (a, b, _), r in rels.items():
        p = co.get((a, b)) or co.get((b, a))
        if p:
            r["co_sessions"] = p["sessions"]

    used_cats = {n["category"] for n in nodes}
    return {
        "schema": SCHEMA, "generated_at": inventory["generated_at"], "built_at": now_iso(),
        "host": inventory.get("host"), "history": inventory.get("history", {}),
        "categories": [c for cid, c in categories.items() if cid in used_cats],
        "all_categories": list(categories.values()),
        "skills": nodes, "relations": list(rels.values()),
    }


def render_html(data: Dict[str, Any], live: bool) -> str:
    tpl = (ASSETS / "atlas.html").read_text(encoding="utf-8")
    css = (ASSETS / "atlas.css").read_text(encoding="utf-8")
    js = (ASSETS / "atlas.js").read_text(encoding="utf-8")
    payload = json.dumps(data, ensure_ascii=False).replace("</", "<\\/")
    # data and flags first, code last, so nothing inside the data or code is mistaken for a placeholder
    head, rest = tpl.split("__DATA__", 1)
    rest = rest.replace("__LIVE__", "true" if live else "false", 1)
    head = head.replace("/*__CSS__*/", css, 1)
    rest = rest.replace("/*__JS__*/", js, 1)
    return head + payload + rest


def cmd_build(args: argparse.Namespace) -> Path:
    data = merge_data()
    out = DATA_DIR / "atlas.html"
    out.write_text(render_html(data, live=False), encoding="utf-8")
    pending = [n["id"] for n in data["skills"] if not n["analyzed"] or n["stale"]]
    print(f"[skill-atlas] built {out}  ({len(data['skills'])} skills, {len(data['relations'])} relations)")
    if pending:
        print(f"  not yet analysed or changed since analysis: {', '.join(pending)}")
    return out


# --------------------------------------------------------------------------- validate

def cmd_validate(args: argparse.Namespace) -> int:
    inventory = read_json(DATA_DIR / "inventory.json", {"skills": []})
    semantic = read_json(DATA_DIR / "semantic.json", {})
    overrides = read_json(DATA_DIR / "overrides.json", {})
    ids = {s["id"] for s in inventory["skills"]}
    cats = {c.get("id") for c in semantic.get("categories", [])} | set((overrides.get("categories") or {}).keys())
    problems = []
    for sid, s in semantic.get("skills", {}).items():
        if sid not in ids:
            problems.append(f"semantic skill not on disk: {sid}")
        if s.get("category") not in cats:
            problems.append(f"{sid}: unknown category {s.get('category')}")
        if s.get("role") not in (None, "workflow", "step", "standalone"):
            problems.append(f"{sid}: bad role {s.get('role')}")
        if not isinstance(s.get("how", []), list):
            problems.append(f"{sid}: how must be a list")
    for r in semantic.get("relations", []) + overrides.get("relations_add", []):
        if r.get("from") not in ids or r.get("to") not in ids:
            problems.append(f"relation with unknown skill: {r.get('from')} -> {r.get('to')}")
        if r.get("type") not in REL_TYPES + ("none",):
            problems.append(f"relation {r.get('from')} -> {r.get('to')}: bad type {r.get('type')}")
    missing = sorted(ids - set(semantic.get("skills", {})))
    for p in problems:
        print("  ✗", p)
    if missing:
        print(f"  … {len(missing)} skill(s) without analysis: {', '.join(missing)}")
    print("[skill-atlas] validate:", "ok" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


# --------------------------------------------------------------------------- overrides (shared by server)

def apply_override(op: Dict[str, Any]) -> None:
    path = DATA_DIR / "overrides.json"
    ov = read_json(path, {})
    ov.setdefault("skills", {})
    ov.setdefault("relations_add", [])
    ov.setdefault("relations_remove", [])
    ov.setdefault("categories", {})
    kind = op.get("op")
    if kind == "set_skill":
        cur = ov["skills"].setdefault(op["id"], {})
        for k, v in (op.get("fields") or {}).items():
            if k not in ("title", "category", "role", "what", "how", "hidden"):
                continue
            if v is None or v == "":
                cur.pop(k, None)
            else:
                cur[k] = v
        if not cur:
            ov["skills"].pop(op["id"], None)
    elif kind == "reset_skill":
        ov["skills"].pop(op["id"], None)
    elif kind == "add_category":
        ov["categories"][op["id"]] = {"id": op["id"], "name": op.get("name") or op["id"], "blurb": op.get("blurb", "")}
    elif kind == "add_relation":
        r = {"from": op["from"], "to": op["to"], "type": op["type"], "note": op.get("note", "")}
        ov["relations_remove"] = [x for x in ov["relations_remove"]
                                  if not (x.get("from") == r["from"] and x.get("to") == r["to"] and x.get("type") in (None, r["type"]))]
        ov["relations_add"] = [x for x in ov["relations_add"]
                               if not (x["from"] == r["from"] and x["to"] == r["to"] and x["type"] == r["type"])] + [r]
    elif kind == "remove_relation":
        before = len(ov["relations_add"])
        ov["relations_add"] = [x for x in ov["relations_add"]
                               if not (x["from"] == op["from"] and x["to"] == op["to"] and x["type"] == op["type"])]
        if len(ov["relations_add"]) == before:
            ov["relations_remove"].append({"from": op["from"], "to": op["to"], "type": op["type"]})
    else:
        raise ValueError(f"unknown op {kind}")
    ov["updated_at"] = now_iso()
    write_json(path, ov)


# --------------------------------------------------------------------------- serve

class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "skill-atlas"

    def log_message(self, fmt: str, *a: Any) -> None:  # quiet
        pass

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        try:
            if self.path in ("/", "/index.html"):
                self._send(200, render_html(merge_data(), live=True).encode(), "text/html; charset=utf-8")
            elif self.path == "/api/data":
                self._send(200, json.dumps(merge_data(), ensure_ascii=False).encode(), "application/json")
            elif self.path == "/api/ping":
                self._send(200, b'{"app":"skill-atlas"}', "application/json")
            else:
                self._send(404, b"not found", "text/plain")
        except SystemExit as exc:
            self._send(500, str(exc).encode(), "text/plain; charset=utf-8")

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/api/override":
            self._send(404, b"not found", "text/plain")
            return
        origin = self.headers.get("Origin")
        if origin and not re.match(r"^http://(127\.0\.0\.1|localhost):\d+$", origin):
            self._send(403, b"forbidden", "text/plain")
            return
        try:
            n = int(self.headers.get("Content-Length", "0"))
            op = json.loads(self.rfile.read(n) or b"{}")
            with LOCK:
                apply_override(op)
                data = merge_data()
                (DATA_DIR / "atlas.html").write_text(render_html(data, live=False), encoding="utf-8")
            self._send(200, json.dumps(data, ensure_ascii=False).encode(), "application/json")
        except (ValueError, KeyError, json.JSONDecodeError) as exc:
            self._send(400, str(exc).encode(), "text/plain; charset=utf-8")


LOCK = threading.Lock()


def port_is_ours(port: int) -> bool:
    try:
        import urllib.request
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/ping", timeout=1) as r:
            return b"skill-atlas" in r.read()
    except Exception:  # noqa: BLE001
        return False


def port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("127.0.0.1", port)) != 0


def open_browser(url: str) -> None:
    custom = os.environ.get("SKILL_ATLAS_BROWSER")
    try:
        if custom:
            subprocess.Popen([custom, url])
            return
        if sys.platform == "darwin":
            if Path("/Applications/Google Chrome.app").exists():
                subprocess.Popen(["open", "-a", "Google Chrome", url])
            else:
                subprocess.Popen(["open", url])
            return
        if sys.platform.startswith("linux") and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
            port = url.rsplit(":", 1)[-1].strip("/")
            print(f"[skill-atlas] no desktop session here; open {url} on a machine with a browser,\n"
                  f"  e.g. from your laptop: ssh -L {port}:127.0.0.1:{port} <this-host>  then visit {url}")
            return
        for exe in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
            if shutil.which(exe):
                subprocess.Popen([exe, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return
        if shutil.which("xdg-open"):
            subprocess.Popen(["xdg-open", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
    except OSError:
        pass
    webbrowser.open(url)


def cmd_serve(args: argparse.Namespace) -> None:
    port = args.port
    while not port_free(port):
        if port_is_ours(port):
            url = f"http://127.0.0.1:{port}/"
            print(f"[skill-atlas] already running at {url}")
            if args.open:
                open_browser(url)
            return
        port += 1
    url = f"http://127.0.0.1:{port}/"
    if args.detach:
        log = DATA_DIR / "server.log"
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        with open(log, "a") as fh:
            subprocess.Popen([sys.executable, "-B", str(Path(__file__).resolve()), "serve", "--port", str(port)],
                             stdout=fh, stderr=fh, stdin=subprocess.DEVNULL, start_new_session=True)
        for _ in range(50):
            if port_is_ours(port):
                break
            time.sleep(0.1)
        print(f"[skill-atlas] serving in background at {url}  (log: {log})")
        if args.open:
            open_browser(url)
        return
    merge_data()  # fail early when there is nothing to show
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    (DATA_DIR / "server.pid").write_text(f"{os.getpid()} {port}\n")
    print(f"[skill-atlas] serving at {url}  (Ctrl+C to stop)", flush=True)
    if args.open:
        threading.Timer(0.4, open_browser, args=(url,)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


def cmd_stop(args: argparse.Namespace) -> None:
    pid_file = DATA_DIR / "server.pid"
    try:
        pid, port = (int(x) for x in pid_file.read_text().split())
    except (OSError, ValueError):
        print("[skill-atlas] no server recorded")
        return
    if port_is_ours(port):
        try:
            os.kill(pid, 15)
            print(f"[skill-atlas] stopped server on {port}")
        except ProcessLookupError:
            pass
    pid_file.unlink(missing_ok=True)


def cmd_status(args: argparse.Namespace) -> None:
    inv = read_json(DATA_DIR / "inventory.json", None)
    print(f"[skill-atlas] data dir: {DATA_DIR}")
    if not inv:
        print("  no scan yet")
        return
    ev = make_evidence(inv)
    print(f"  last scan: {inv['generated_at']}  skills: {len(inv['skills'])}")
    print(f"  needing AI analysis: {len(ev['skills'])}  removed: {len(ev['removed'])}")
    print(f"  page: {DATA_DIR / 'atlas.html'}")


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(prog="atlas.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("scan", "refresh"):
        p = sub.add_parser(name)
        p.add_argument("--deep", action="store_true", help="put every skill into evidence.json, not only changed ones")
        p.add_argument("--full-history", action="store_true", help="ignore the history cache")
    sub.add_parser("build")
    sub.add_parser("validate")
    sub.add_parser("status")
    p = sub.add_parser("serve")
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    p.add_argument("--open", action="store_true")
    p.add_argument("--detach", action="store_true", help="run the server in the background and return")
    sub.add_parser("stop")
    args = ap.parse_args(argv)
    if args.cmd == "scan":
        cmd_scan(args)
    elif args.cmd == "refresh":
        cmd_scan(args)
        cmd_build(args)
    elif args.cmd == "build":
        cmd_build(args)
    elif args.cmd == "validate":
        return cmd_validate(args)
    elif args.cmd == "status":
        cmd_status(args)
    elif args.cmd == "serve":
        cmd_serve(args)
    elif args.cmd == "stop":
        cmd_stop(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
