"""Install this checkout into its own .venv using the selected Python."""
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
ENV = ROOT / ".venv"
PYTHON = ENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


INVALID_ENV = {
    "en-US": "Invalid .venv. Move it aside and retry with Python 3.11 or newer.",
    "zh-CN": ".venv 无效，请将其移至备份目录后，用 Python 3.11 或更高版本重试。",
}


def main():
    if sys.version_info < (3, 11):
        raise SystemExit("Python >= 3.11")
    if not os.path.lexists(ENV):
        subprocess.run([sys.executable, "-I", "-m", "venv", "--without-pip", ENV],
                       cwd=ROOT, check=True)
    probe = (
        "import os, sys; "
        "valid = (sys.prefix != sys.base_prefix and sys.version_info >= (3, 11) "
        "and os.path.samefile(sys.prefix, sys.argv[1])); sys.exit(not valid)"
    )
    if (ENV.resolve() != ENV or not (ENV / "pyvenv.cfg").is_file() or not PYTHON.is_file()
            or subprocess.run([PYTHON, "-I", "-c", probe, ENV]).returncode):
        raise SystemExit(" / ".join(INVALID_ENV.values()))
    pip = [PYTHON, "-I", "-m", "pip"]
    if subprocess.run([*pip, "--version"], stderr=subprocess.DEVNULL).returncode:
        bootstrap = subprocess.run([PYTHON, "-I", "-m", "ensurepip", "--upgrade", "--default-pip"])
        if bootstrap.returncode:
            subprocess.run([sys.executable, "-I", "-m", "pip", "--python", PYTHON,
                            "install", "pip"], check=True)
        subprocess.run([*pip, "--version"], check=True)
    subprocess.run([*pip, "install", "-v", "-e", "."], cwd=ROOT, check=True)
    subprocess.run([*pip, "check"], cwd=ROOT, check=True)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from None
