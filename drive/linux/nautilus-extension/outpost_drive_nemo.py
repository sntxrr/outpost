"""Outpost Drive extension shim for Cinnamon Nemo (`nemo-python`, Nemo 3.0)."""

from __future__ import annotations

import os
import sys

from gi.repository import Nemo


def _import_core():
    try:
        import outpost_drive_fm

        return outpost_drive_fm
    except ImportError:
        candidates = [
            os.path.dirname(os.path.abspath(__file__)),
            os.environ.get("OUTPOST_DRIVE_FM_LIB_DIR", ""),
            "/usr/share/outpost-drive/python",
            "/usr/local/share/outpost-drive/python",
        ]
        for directory in candidates:
            if directory and os.path.isfile(os.path.join(directory, "outpost_drive_fm.py")):
                if directory not in sys.path:
                    sys.path.insert(0, directory)
                import outpost_drive_fm

                return outpost_drive_fm
        raise


_core = _import_core()

OutpostDriveNemoExtension = _core.create_extension_class(
    Nemo,
    fm_name="nemo",
    class_name="OutpostDriveNemoExtension",
    use_symbolic_emblems=True,
    preferred_gdk_version="3.0",
)
