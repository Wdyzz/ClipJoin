"""Install the optional non-commercial GPU backend outside the project sources."""
import hashlib
from pathlib import Path
import subprocess
import sys
import venv

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "tools"
PROJECT = TOOLS / "ProPainter"
ENV = TOOLS / "propainter-env"
PYTHON = ENV / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
REV = "326782529a63d997cab80ab21439b92ed422b3d3"
REPO = "https://github.com/sczhou/ProPainter"
ASSETS = {
    "raft-things.pth": "fcfa4125d6418f4de95d84aec20a3c5f4e205101715a79f193243c186ac9a7e1",
    "recurrent_flow_completion.pth": "22939a1a7900da878dbe1ccd011d646b1bfb30b8290039d8ff0e0c2fefbfd283",
    "ProPainter.pth": "12c070c4b48f374c91d8a2a17851140b85c159621080989f9e191bbc18bd6591",
}


def run(*cmd):
    subprocess.run(cmd, check=True, cwd=ROOT)


def valid(path, digest):
    if not path.is_file():
        return False
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest() == digest


def main():
    if not (3, 11) <= sys.version_info[:2] <= (3, 13):
        raise SystemExit("Please use 64-bit Python 3.11 to 3.13")
    print(REPO, "S-Lab License 1.0 / Non-commercial use only", flush=True)
    run("nvidia-smi", "--query-gpu=name,memory.free", "--format=csv")
    TOOLS.mkdir(exist_ok=True)
    if not PROJECT.exists():
        run("git", "clone", "--no-checkout", REPO + ".git", PROJECT)
        run("git", "-C", PROJECT, "checkout", "--detach", REV)
    if subprocess.check_output(["git", "-C", PROJECT, "rev-parse", "HEAD"]).decode().strip() != REV:
        raise SystemExit("Unexpected tools/ProPainter revision. Preserve your changes before installing.")
    for name, digest in ASSETS.items():
        path = PROJECT / "weights" / name
        if valid(path, digest):
            continue
        temp = path.with_suffix(".part")
        run("curl", "-fL", "--retry", "3", "-o", temp, REPO + "/releases/download/v0.1.0/" + name)
        if not valid(temp, digest):
            raise SystemExit("Checksum failed: " + name)
        temp.replace(path)
    if not PYTHON.exists():
        venv.create(ENV, with_pip=True)
    pip = (PYTHON, "-m", "pip", "install", "--timeout", "90", "--only-binary=:all:")
    run(*pip, "--index-url", "https://download.pytorch.org/whl/cu128",
        "torch==2.9.1+cu128", "torchvision==0.24.1+cu128")
    run(*pip, "numpy==2.4.4", "scipy==1.17.1", "opencv-python-headless==4.13.0.92", "einops==0.8.1")
    run(PYTHON, "-B", ROOT / "server" / "ai_repair.py")
    run(PYTHON, "-B", ROOT / "tests" / "ai_smoke.py")


if __name__ == "__main__":
    main()
