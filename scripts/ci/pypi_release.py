import argparse
import http.client
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from scripts.ci.release_wheel_hashes import wheel_hashes


INDEXES = {
    "testpypi": ("https://test.pypi.org", "https://test.pypi.org/legacy/"),
    "pypi": ("https://pypi.org", "https://upload.pypi.org/legacy/"),
}
PLATFORMS = ("macosx_15_0_arm64", "manylinux_2_35_x86_64", "win_amd64")
METADATA_REQUEST_TIMEOUT_SECONDS = 15
VERIFY_TIMEOUT_SECONDS = 480
VERIFY_INITIAL_DELAY_SECONDS = 2
VERIFY_MAX_DELAY_SECONDS = 20


def checked_wheels(directory, version):
    expected = {f"opendirector-{version}-py3-none-{platform}.whl" for platform in PLATFORMS}
    checksums = wheel_hashes(directory)
    if checksums.keys() != expected:
        raise ValueError(f"Expected the three release wheels. Found: {', '.join(checksums)}")
    for filename, digest in checksums.items():
        if (directory / f"{filename}.sha256").read_text().split() != [digest, f"*{filename}"]:
            raise ValueError(f"Wheel checksum mismatch: {filename}")
    return checksums


def missing_wheels(index, version, checksums):
    url = f"{index}/pypi/opendirector/{version}/json"
    request = urllib.request.Request(url, headers={"Cache-Control": "no-cache"})
    try:
        with urllib.request.urlopen(request, timeout=METADATA_REQUEST_TIMEOUT_SECONDS) as response:
            published = {entry["filename"]: entry for entry in json.load(response)["urls"]}
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return list(checksums)
        raise

    for filename, digest in checksums.items():
        entry = published.get(filename)
        if entry and (entry["digests"]["sha256"] != digest or entry.get("yanked")):
            raise ValueError(f"{filename} already exists on {index} with different bytes or was yanked")
    return [name for name in checksums if name not in published]


def wait_for_published_wheels(index, version, checksums):
    deadline = time.monotonic() + VERIFY_TIMEOUT_SECONDS
    delay = VERIFY_INITIAL_DELAY_SECONDS
    missing = list(checksums)
    while True:
        try:
            published_missing = missing_wheels(index, version, checksums)
        except urllib.error.HTTPError:
            raise
        except urllib.error.URLError as error:
            if not isinstance(error.reason, TimeoutError):
                raise
        except (TimeoutError, http.client.IncompleteRead, json.JSONDecodeError, UnicodeDecodeError):
            pass
        else:
            missing = published_missing
            if not missing:
                return []
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return missing
        time.sleep(min(delay, remaining))
        delay = min(delay * 2, VERIFY_MAX_DELAY_SECONDS)


def publish(index_name, version, directory, *, verified_hashes=None):
    checksums = checked_wheels(directory, version)
    if index_name == "pypi" and checksums != verified_hashes:
        raise ValueError("Wheel files do not match the verified TestPyPI hashes")
    index, upload_url = INDEXES[index_name]
    missing = missing_wheels(index, version, checksums)
    if missing:
        subprocess.run(
            [sys.executable, "-m", "twine", "upload", "--non-interactive",
             "--repository-url", upload_url, *(str(directory / name) for name in missing)],
            check=True,
        )
    missing = wait_for_published_wheels(index, version, checksums)
    if missing:
        raise ValueError(
            f"Timed out verifying the release wheels on {index}; missing: {', '.join(missing)}"
        )
    print(f"Verified all {len(checksums)} wheel hashes at {index}/project/opendirector/{version}/")
    return checksums


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("index", choices=INDEXES)
    parser.add_argument("version")
    parser.add_argument("directory", type=Path)
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--github-output", type=Path)
    args = parser.parse_args()
    if args.verify_only:
        index, _ = INDEXES[args.index]
        checksums = checked_wheels(args.directory, args.version)
        missing = wait_for_published_wheels(index, args.version, checksums)
        if missing:
            parser.error(f"Missing wheels on {index}: {', '.join(missing)}")
        print(f"Verified all {len(checksums)} wheel hashes at {index}/project/opendirector/{args.version}/")
    else:
        verified_hashes = json.loads(os.environ["VERIFIED_WHEEL_HASHES"]) if args.index == "pypi" else None
        checksums = publish(args.index, args.version, args.directory, verified_hashes=verified_hashes)
    if args.github_output:
        with args.github_output.open("a", encoding="utf-8") as output:
            output.write(f"wheel-hashes={json.dumps(checksums)}\n")
