"""Outpost Drive extension shim for GNOME Nautilus (API 4.0 and Nautilus 49+ API 4.1).

IMPORTANT: Do not pin a specific Nautilus typelib version via `gi.require_version`
here — `nautilus-python` pre-loads whichever `Nautilus` typelib version (4.0 or 4.1)
matches the host Nautilus process before importing extension scripts.
"""

from __future__ import annotations

import os
import sys

from gi.repository import Nautilus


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

OutpostDriveNautilusExtension = _core.create_extension_class(
    Nautilus,
    fm_name="nautilus",
    class_name="OutpostDriveNautilusExtension",
    use_symbolic_emblems=True,
    preferred_gdk_version="4.0",
)
