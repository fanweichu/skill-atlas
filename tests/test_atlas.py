"""End-to-end test on a fake home folder: discovery, history mining, merge and overrides."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ATLAS = Path(__file__).resolve().parents[1] / "scripts" / "atlas.py"


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def skill(root: Path, name: str, desc: str, body: str = "") -> Path:
    d = root / name
    write(d / "SKILL.md", f"---\nname: {name}\ndescription: {desc}\n---\n\n# {name}\n\n## Steps\n{body}\n")
    return d


class AtlasTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.data = self.home / "data"
        h = self.home
        (h / ".claude").mkdir()
        (h / ".codex").mkdir()
        agents = h / ".agents" / "skills"
        skill(agents, "flow-master", "Runs the whole pipeline.", "Then use step-one for the first part.")
        skill(agents, "step-one", "Does step one.")
        skill(agents, "lonely-skill", "Never used anywhere.")
        (h / ".claude" / "skills").mkdir(parents=True)
        os.symlink(agents / "flow-master", h / ".claude" / "skills" / "flow-master")
        skill(h / ".agents" / "skills-retired", "old-thing", "Retired skill.")
        proj = h / "work" / "proj"
        skill(proj / ".claude" / "skills", "proj-skill", "A project skill.")
        # Claude transcript: Skill tool for flow-master, then step-one, in project cwd
        lines = [
            {"type": "user", "cwd": str(proj), "timestamp": "2026-12-01T10:00:00Z", "message": {"role": "user", "content": "do the pipeline"}},
            {"type": "assistant", "cwd": str(proj), "timestamp": "2026-12-01T10:00:05Z", "message": {"content": [
                {"type": "tool_use", "name": "Skill", "input": {"skill": "flow-master"}}]}},
            {"type": "assistant", "cwd": str(proj), "timestamp": "2026-12-01T10:01:00Z", "message": {"content": [
                {"type": "tool_use", "name": "Skill", "input": {"skill": "step-one"}}]}},
            {"type": "api-request-blob", "message": {"content": [{"type": "tool_use", "name": "Skill", "input": {"skill": "lonely-skill"}}]}},
            {"type": "custom-title", "customTitle": "Pipeline run", "sessionId": "s1"},
        ]
        write(h / ".claude" / "projects" / "p" / "s1.jsonl", "\n".join(json.dumps(x) for x in lines))
        # Claude maintenance session: edits step-one (must not count as use)
        lines = [{"type": "assistant", "timestamp": "2026-12-05T10:00:00Z", "message": {"content": [
            {"type": "tool_use", "name": "Edit", "input": {"file_path": str(agents / "step-one" / "SKILL.md")}}]}}]
        write(h / ".claude" / "projects" / "p" / "s2.jsonl", "\n".join(json.dumps(x) for x in lines))
        # Codex session: reads step-one's SKILL.md (use) and a bulk scan of three skills (ignored)
        cx = [
            {"timestamp": "2026-11-01T09:00:00Z", "type": "session_meta", "payload": {"id": "x1", "cwd": str(h)}},
            {"timestamp": "2026-11-01T09:00:01Z", "type": "response_item", "payload": {"type": "function_call", "name": "shell",
             "arguments": json.dumps({"command": ["bash", "-lc", f"sed -n 1,200p {agents}/step-one/SKILL.md"]})}},
            {"timestamp": "2026-11-01T09:00:02Z", "type": "response_item", "payload": {"type": "function_call", "name": "shell",
             "arguments": json.dumps({"command": ["bash", "-lc", f"head {agents}/flow-master/SKILL.md {agents}/step-one/SKILL.md {agents}/lonely-skill/SKILL.md"]})}},
        ]
        write(h / ".codex" / "sessions" / "2026" / "11" / "01" / "rollout-x1.jsonl", "\n".join(json.dumps(x) for x in cx))
        self.env = {**os.environ, "HOME": str(h), "SKILL_ATLAS_HOME": str(self.data), "PATH": "/usr/bin:/bin"}

    def tearDown(self):
        self.tmp.cleanup()

    def run_atlas(self, *args):
        r = subprocess.run([sys.executable, "-B", str(ATLAS), *args], env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout

    def test_end_to_end(self):
        self.run_atlas("scan")
        inv = json.loads((self.data / "inventory.json").read_text())
        sk = {s["id"]: s for s in inv["skills"]}
        self.assertEqual(set(sk), {"flow-master", "step-one", "lonely-skill", "old-thing", "proj-skill"})
        self.assertEqual(sk["flow-master"]["agents"], ["Claude", "Codex"])  # no ~/.gemini here
        self.assertEqual(sk["old-thing"]["layer"], "archived")
        self.assertEqual(sk["proj-skill"]["layer"], "project")
        self.assertEqual(sk["flow-master"]["usage"]["sessions"], 1)
        self.assertEqual(sk["step-one"]["usage"]["sessions"], 2)  # Claude Skill tool + Codex read
        self.assertEqual(sk["step-one"]["usage"]["last_used"], "2026-12-01T10:01:00Z")
        self.assertEqual(sk["step-one"]["usage"]["last_maintained"], "2026-12-05T10:00:00Z")
        self.assertEqual(sk["lonely-skill"]["usage"]["sessions"], 0)  # blob copies and bulk reads ignored
        self.assertIn({"from": "flow-master", "to": "step-one"}, [{"from": r["from"], "to": r["to"]} for r in inv["explicit_refs"]])
        self.assertEqual(inv["co_use"][0]["from"], "flow-master")
        self.assertIn("Pipeline run", inv["co_use"][0]["titles"])

        ev = json.loads((self.data / "evidence.json").read_text())
        self.assertEqual(len(ev["skills"]), 5)

        sem = {"categories": [{"id": "c", "name": "Cat"}],
               "skills": {s["id"]: {"fingerprint": s["fingerprint"], "title": s["id"].upper(), "category": "c", "what": "x", "how": []}
                          for s in ev["skills"]},
               "relations": [{"from": "flow-master", "to": "step-one", "type": "calls", "basis": "explicit"}]}
        (self.data / "semantic.json").write_text(json.dumps(sem))
        self.run_atlas("validate")
        self.run_atlas("scan")
        ev = json.loads((self.data / "evidence.json").read_text())
        self.assertEqual(ev["skills"], [])  # nothing changed -> nothing to analyse

        # manual correction wins over AI result and survives a rescan
        sys.path.insert(0, str(ATLAS.parent))
        os.environ["SKILL_ATLAS_HOME"] = str(self.data)
        import importlib
        import atlas  # noqa: E402
        importlib.reload(atlas)
        atlas.apply_override({"op": "remove_relation", "from": "flow-master", "to": "step-one", "type": "calls"})
        atlas.apply_override({"op": "set_skill", "id": "lonely-skill", "fields": {"hidden": True, "title": "Alone"}})
        self.run_atlas("scan")
        self.run_atlas("build")
        merged = atlas.merge_data()
        nodes = {n["id"]: n for n in merged["skills"]}
        self.assertEqual(nodes["lonely-skill"]["title"], "Alone")
        self.assertTrue(nodes["lonely-skill"]["hidden"])
        self.assertFalse([r for r in merged["relations"] if r["type"] == "calls"])
        html = (self.data / "atlas.html").read_text()
        self.assertNotIn("__DATA__", html)
        self.assertIn("const LIVE = false", html)


if __name__ == "__main__":
    unittest.main()
