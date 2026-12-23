"""Tests for Nautilus 4.0, Nautilus 4.1 (Nautilus 49), Nemo 3.0, and Caja 2.0 shims.

Verifies:
- Zero hardcoded `gi.require_version('Nautilus', '4.0')` across the extension codebase.
- Nautilus shim loads cleanly under BOTH API 4.0 and Nautilus 49 API 4.1 (where requiring
  4.0 raises `ValueError`).
- Nemo 3.0 and Caja 2.0 shims load cleanly and expose GObject InfoProvider + MenuProvider.
- `*args` signatures on `get_file_items` and `get_background_items` work for both 1-arg
  (Nautilus 4.0/4.1) and 2-arg `(window, ...)` (Nautilus 3 / Nemo 3.0 / Caja 2.0) calls.
- Extension source contains zero shell-interpolation primitives (`shell=True`, `os.system`,
  `os.popen`).
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

from conftest import (
    EXTENSION_DIR,
    FakeFileInfo,
    find_extension_class,
    load_shim_module,
)


def test_no_hardcoded_nautilus_4_0_require_version_and_no_shell_interpolation() -> None:
    py_files = sorted(EXTENSION_DIR.glob("*.py"))
    assert len(py_files) >= 4, "Expected shared core + nautilus/nemo/caja shims"

    forbidden_require_re = re.compile(
        r"""gi\.require_version\s*\(\s*['"]Nautilus['"]\s*,\s*['"]4\.0['"]\s*\)"""
    )

    for path in py_files:
        text = path.read_text(encoding="utf-8")
        assert not forbidden_require_re.search(
            text
        ), f"{path.name} must never hardcode gi.require_version('Nautilus', '4.0')"

        tree = ast.parse(text, filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                for kw in node.keywords:
                    if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                        raise AssertionError(f"{path.name} uses forbidden shell=True")
                if isinstance(node.func, ast.Attribute) and node.func.attr in ("system", "popen"):
                    if isinstance(node.func.value, ast.Name) and node.func.value.id == "os":
                        raise AssertionError(f"{path.name} uses forbidden os.{node.func.attr}")


@pytest.mark.parametrize(
    ("shim_file", "namespace", "version", "reject_versions", "two_arg_menus"),
    [
        ("outpost_drive_nautilus.py", "Nautilus", "4.0", set(), False),
        ("outpost_drive_nautilus.py", "Nautilus", "4.1", {"4.0"}, False),
        ("outpost_drive_nemo.py", "Nemo", "3.0", set(), True),
        ("outpost_drive_caja.py", "Caja", "2.0", set(), True),
    ],
)
def test_all_four_shims_load_and_accept_args_signatures(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    shim_file: str,
    namespace: str,
    version: str,
    reject_versions: set[str],
    two_arg_menus: bool,
) -> None:
    # Point socket at a nonexistent path so no stray host daemon interferes.
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(tmp_path / "missing.sock"))

    mod, fake_ns = load_shim_module(
        monkeypatch,
        shim_file,
        namespace,
        version,
        reject_versions=reject_versions,
    )
    ext_cls = find_extension_class(mod, fake_ns)
    ext = ext_cls()
    try:
        outside = FakeFileInfo("/tmp/not-outpost/doc.txt")
        res = ext.update_file_info(outside)
        assert res == fake_ns.OperationResult.COMPLETE
        assert outside.emblems == []

        # Both 1-arg (Nautilus 4.0/4.1) and 2-arg (window, ...) (Nemo/Caja/Nautilus 3) must work.
        dummy_window = object()
        assert ext.get_file_items([outside]) == []
        assert ext.get_file_items(dummy_window, [outside]) == []
        assert ext.get_background_items(outside) == []
        assert ext.get_background_items(dummy_window, outside) == []

        if two_arg_menus:
            assert ext.get_file_items(dummy_window, []) == []
        else:
            assert ext.get_file_items([]) == []
    finally:
        ext.close()
