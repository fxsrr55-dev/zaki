"""Summarize tracked files or changes without reading source or contacting a remote."""
import argparse
import os
from collections import defaultdict
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
APP = "opencode-app/"
PKG = APP + "packages/"
DESKTOP = PKG + "desktop/"


def area(path):
    if path.startswith(DESKTOP):
        part = path.removeprefix(DESKTOP).split("/")
        return "desktop/" + "/".join(part[:2] if part[0] in ("apps", "features") else part[:1])
    if path.startswith((PKG, APP + "crates/")):
        return "/".join(path.split("/")[1:3])
    if path.startswith(APP):
        return "app/" + (path.split("/")[1] if path.count("/") > 1 else "workspace")
    if path in ("OpenCode Infinite.bat", "opencode-infinite.sh"):
        return "launchers"
    if path in ("SHA256SUMS", "latest.yml", "latest-linux.yml", "latest-rune.yml"):
        return "release"
    if path == ".gitlab-ci.yml":
        return "ci"
    return path.split("/")[0] if "/" in path else "root"


def paths(*args):
    raw = subprocess.check_output(["git", *args, "-z"], cwd=ROOT)
    return {os.fsdecode(p) for p in raw.split(b"\0") if p}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--since", metavar="REF", help="compare a commit to the working tree")
    parser.add_argument("--area", help="show only groups under this prefix")
    parser.add_argument("--files", action="store_true", help="list every matching path")
    args = parser.parse_args()
    if args.since:
        base = subprocess.check_output(
            ["git", "rev-parse", "--verify", "--end-of-options", args.since + "^{commit}"],
            cwd=ROOT, text=True,
        ).strip()
        files = paths("diff", "--no-renames", "--name-only", base)
        files |= paths("ls-files", "--others", "--exclude-standard")
    else:
        files = paths("ls-files")
    groups = defaultdict(list)
    for path in sorted(files):
        key = area(path)
        if not args.area or key == args.area or key.startswith(args.area + "/"):
            groups[key].append(path)
    print(f"{sum(map(len, groups.values()))} paths across {len(groups)} groups")
    for key, items in sorted(groups.items(), key=lambda pair: (-len(pair[1]), pair[0])):
        if args.files:
            print(key, len(items))
            for item in items:
                print(" ", ascii(item))
        elif args.since:
            print(key, len(items), *map(ascii, items[:3]), "..." if len(items) > 3 else "")
        else:
            print(key, len(items))


if __name__ == "__main__":
    main()
