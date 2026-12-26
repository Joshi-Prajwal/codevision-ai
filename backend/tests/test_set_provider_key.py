"""scripts/set-provider-key.ps1, always on a temporary file with a fake value: never on backend/.env.local."""

import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "set-provider-key.ps1"
FAKE = "zz-fake-value-0123456789"
pytestmark = pytest.mark.skipif(not shutil.which("powershell"), reason="the script is for Windows PowerShell")


def run(path: Path, name: str = "LLM_DEMO_KEYS", value: str = FAKE) -> subprocess.CompletedProcess:
    command = f"& '{SCRIPT}' -Name {name} -EnvFile '{path}' -Secret (ConvertTo-SecureString '{value}' -AsPlainText -Force)"
    return subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", command], capture_output=True, text=True, timeout=60)


def test_it_creates_the_file_without_a_byte_order_mark_and_never_prints_the_value(tmp_path):
    path = tmp_path / ".env.local"
    done = run(path)
    assert done.returncode == 0, done.stderr
    assert path.read_bytes() == f"LLM_DEMO_KEYS={FAKE}\n".encode()
    assert FAKE not in done.stdout + done.stderr


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_it_replaces_exactly_one_line_and_keeps_the_files_line_endings(tmp_path, newline):
    path = tmp_path / ".env.local"
    before = newline.join(["# a comment = kept", "OTHER=keep$1", "LLM_DEMO_KEYS=old", "LAST=1", ""])
    path.write_bytes(before.encode())
    assert run(path).returncode == 0
    assert path.read_bytes().decode() == before.replace("LLM_DEMO_KEYS=old", f"LLM_DEMO_KEYS={FAKE}")


def test_it_appends_a_new_setting_and_drops_a_byte_order_mark(tmp_path):
    path = tmp_path / ".env.local"
    path.write_bytes(b"\xef\xbb\xbfOTHER=1\r\n")
    assert run(path).returncode == 0
    assert path.read_bytes() == f"OTHER=1\r\nLLM_DEMO_KEYS={FAKE}\r\n".encode()


def test_it_leaves_no_other_file_behind(tmp_path):
    run(tmp_path / ".env.local")
    assert [p.name for p in tmp_path.iterdir()] == [".env.local"]


def test_it_refuses_a_file_with_another_name_and_warns_about_a_txt_twin(tmp_path):
    wrong = tmp_path / ".env.local.txt"
    assert run(wrong).returncode == 1
    assert not wrong.exists()
    wrong.write_text("x")
    done = run(tmp_path / ".env.local")
    assert done.returncode == 0 and ".env.local.txt" in done.stdout


def test_it_refuses_a_bad_setting_name(tmp_path):
    assert run(tmp_path / ".env.local", name="lower-case").returncode == 1
    assert not (tmp_path / ".env.local").exists()


def test_from_the_clipboard_it_saves_the_value_clears_the_clipboard_and_prints_nothing_of_it(tmp_path):
    """A stand-in clipboard: the real one is never read or changed."""
    path, cleared = tmp_path / ".env.local", tmp_path / "cleared.txt"
    stubs = f"function Get-Clipboard {{ param([switch]$Raw) '{FAKE}' + [char]13 + [char]10 }}; function Set-Clipboard {{ param($Value) Set-Content -LiteralPath '{cleared}' -Value 'yes' }}"
    command = f"{stubs}; & '{SCRIPT}' -Name LLM_DEMO_KEYS -EnvFile '{path}' -FromClipboard"
    done = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", command], input="\n", capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    assert path.read_bytes() == f"LLM_DEMO_KEYS={FAKE}\n".encode()
    assert cleared.exists() and FAKE not in done.stdout + done.stderr


def test_it_refuses_a_key_with_spaces_such_as_a_copied_command_and_keeps_the_clipboard(tmp_path):
    path, cleared = tmp_path / ".env.local", tmp_path / "cleared.txt"
    stubs = f"function Get-Clipboard {{ param([switch]$Raw) 'a copied command line' }}; function Set-Clipboard {{ param($Value) Set-Content -LiteralPath '{cleared}' -Value 'yes' }}"
    command = f"{stubs}; & '{SCRIPT}' -Name LLM_DEMO_KEYS -EnvFile '{path}' -FromClipboard"
    done = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", command], input="\n", capture_output=True, text=True, timeout=60)
    assert done.returncode == 1 and not path.exists() and not cleared.exists()
