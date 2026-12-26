"""Go to symbol: the line-pattern parser for Python, JavaScript/TypeScript, Go and Java (the same results as the frontend's,
which parses the open file), and the repository index: built lazily, cached per commit, masked, ranked."""

import json
import subprocess
from pathlib import Path

import pytest
from ai_helpers import build_world
from conftest import sign_in

from app import symbols

ROOT = Path(__file__).resolve().parents[2]
SECRET = "ghp_" + "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2"

SAMPLES = {
    "svc/orders.py": "class Orders:\n    def total(self):\n        return 1\n\n    async def refresh(self):\n        pass\n\ndef helper():\n    pass\n",
    "web/cart.ts": (
        "export interface Item { price: number }\nexport type Id = string;\nexport enum Kind { A }\n"
        "export class Cart {\n  private items: Item[] = [];\n  add(item: Item): void {\n    if (item) {\n    }\n  }\n}\n"
        "export function sum(a: number) {\n  return a;\n}\nexport const double = (x: number) => x * 2;\n"
    ),
    "api/server.go": "package api\n\ntype Server struct {\n}\n\ntype Store interface {\n}\n\nfunc (s *Server) Start() error {\n\treturn nil\n}\n\nfunc New() *Server {\n\treturn nil\n}\n",
    "app/Main.java": "public class Main {\n    public static void main(String[] args) {\n        if (args.length > 0) {\n        }\n    }\n    private int count() {\n        return 0;\n    }\n}\n",
}


def test_each_language_is_parsed_with_kinds_lines_and_containers():
    names = {p: [(s["name"], s["kind"], s["line"], s["container"]) for s in symbols.parse(p, t)] for p, t in SAMPLES.items()}
    assert names["svc/orders.py"] == [("Orders", "class", 1, None), ("total", "method", 2, "Orders"), ("refresh", "method", 5, "Orders"), ("helper", "function", 8, None)]
    assert names["web/cart.ts"] == [
        ("Item", "interface", 1, None), ("Id", "type", 2, None), ("Kind", "enum", 3, None), ("Cart", "class", 4, None),
        ("add", "method", 6, "Cart"), ("sum", "function", 11, None), ("double", "function", 14, None),
    ]
    assert names["api/server.go"] == [("Server", "struct", 3, None), ("Store", "interface", 6, None), ("Start", "method", 9, "Server"), ("New", "function", 13, None)]
    assert names["app/Main.java"] == [("Main", "class", 1, None), ("main", "method", 2, "Main"), ("count", "method", 6, "Main")]
    assert symbols.parse("README.md", "# Title\n") == []  # no parser: honestly nothing


def test_the_api_parser_gives_the_same_symbols_as_the_frontend_parser():
    script = "import { parseSymbols } from './src/lib/symbols.ts'; const s = JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(s).map(([p, t]) => [p, parseSymbols(p, t)]))));"
    out = subprocess.run(
        ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", script, json.dumps(SAMPLES)],
        cwd=ROOT / "frontend", capture_output=True, text=True, encoding="utf-8", check=True,
    ).stdout
    assert json.loads(out) == {p: symbols.parse(p, t) for p, t in SAMPLES.items()}


@pytest.fixture
def world(client, tmp_path):
    w = build_world(client, tmp_path, who="symbols")
    for path, text in SAMPLES.items():
        (w.root / path).parent.mkdir(parents=True, exist_ok=True)
        (w.root / path).write_text(text)
    (w.root / "svc" / "keys.py").write_text(f'def {SECRET}():\n    pass\nTOKEN = "{SECRET}"\n')
    (w.root / "node_modules" / "x").mkdir(parents=True)
    (w.root / "node_modules" / "x" / "index.js").write_text("function vendored() {}\n")
    symbols._index.clear()
    return w


def test_the_index_is_ranked_masked_and_built_once_per_commit(client, world, monkeypatch):
    builds = []
    real = symbols.build
    monkeypatch.setattr(symbols, "build", lambda root: builds.append(root) or real(root))
    out = client.get(f"/repos/{world.repo_id}/symbols", params={"q": "ser"}).json()
    assert (out["branch"], out["commit"]) == ("main", "abc1234")
    assert [s["name"] for s in out["symbols"]][:1] == ["Server"]  # a prefix match before a longer one
    assert {s["path"] for s in out["symbols"]} >= {"api/server.go"}
    every = client.get(f"/repos/{world.repo_id}/symbols").json()
    assert "vendored" not in json.dumps(every) and SECRET not in json.dumps(every) and SECRET[4:12] not in json.dumps(every)
    assert every["total"] >= 18 and every["truncated"] is False
    assert len(builds) == 1  # the second request used the commit's cached index
    exact = client.get(f"/repos/{world.repo_id}/symbols", params={"q": "add"}).json()["symbols"][0]
    assert (exact["name"], exact["path"], exact["line"], exact["column"], exact["container"]) == ("add", "web/cart.ts", 6, 3, "Cart")


def test_someone_elses_repository_is_not_found(client, world):
    client.cookies.clear()
    sign_in(client, "symbols-intruder")
    assert client.get(f"/repos/{world.repo_id}/symbols").status_code == 404
