"""Resolve the inference account's model cache before isolating worker environments."""
from pathlib import Path

from opendirector.installation import folders


def huggingface_paths() -> tuple[Path, Path]:
    snapshot = folders()
    if 'HF_HOME' in snapshot.unavailable:
        raise NotADirectoryError(snapshot.file('HF_HOME'))
    return snapshot.active.home.path, snapshot.active.hub.path
