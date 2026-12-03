"""Explicit preparation only. Never imported/called by a source processing job.
Copies an already reviewed runtime/model inventory; does not download or execute it.
The app installer independently verifies its pinned inventory before activation.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import tarfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--python-archive', required=True, type=Path)
    parser.add_argument('--notices', required=True, type=Path)
    parser.add_argument('--site-packages', required=True, type=Path)
    parser.add_argument('--models', required=True, type=Path)
    parser.add_argument('--inventory', required=True, type=Path)
    parser.add_argument('--destination', required=True, type=Path)
    args = parser.parse_args()
    profile = json.loads(Path(__file__).with_name('host-profile.json').read_text())
    raw = args.inventory.read_bytes()
    if hashlib.sha256(raw).hexdigest() != profile['inventoryHash']:
        raise SystemExit('RESOURCE_INVENTORY_MISMATCH')
    entries = json.loads(raw)
    if len(entries) != profile['files'] or sum(e['bytes'] for e in entries) != profile['bytes']:
        raise SystemExit('RESOURCE_INVENTORY_MISMATCH')
    archive_bytes = args.python_archive.read_bytes()
    if hashlib.sha256(archive_bytes).hexdigest() != profile['runtimeSource']['sha256']:
        raise SystemExit('RESOURCE_RUNTIME_ARCHIVE_MISMATCH')
    archive = tarfile.open(args.python_archive, 'r:gz')
    members = {member.name: member for member in archive.getmembers()}
    destination = args.destination.resolve()
    destination.mkdir(parents=True, exist_ok=False)
    for entry in entries:
        relative = Path(entry['path'])
        if relative.is_absolute() or '..' in relative.parts:
            raise SystemExit('RESOURCE_PATH_INVALID')
        data = None
        executable = False
        if str(relative).startswith('runtime/lib/python3.12/site-packages/'):
            source = args.site_packages / relative.relative_to('runtime/lib/python3.12/site-packages')
        elif relative.parts[0] == 'runtime':
            runtime_path = str(relative.relative_to('runtime'))
            if runtime_path == 'BUILD':
                data = b'20260807\n'
            elif runtime_path == 'lib/python3.12/EXTERNALLY-MANAGED':
                data = b'[externally-managed]\nError=This runtime is an immutable Jiwei component. Use explicit component preparation.\n'
            else:
                member = members['python/' + runtime_path]
                # Resolve links inside the verified archive; do not extract paths.
                data = archive.extractfile(member).read()
                executable = bool(member.mode & 0o111)
        elif relative.parts[0] == 'models':
            source = args.models / relative.relative_to('models')
        elif relative.parts[0] == 'notices':
            source = args.notices / relative.relative_to('notices')
        else:
            raise SystemExit('RESOURCE_PATH_INVALID')
        if data is None:
            if not source.is_file():
                raise SystemExit('RESOURCE_MISSING')
            data = source.read_bytes()
            executable = os.access(source, os.X_OK)
        if len(data) != entry['bytes'] or hashlib.sha256(data).hexdigest() != entry['sha256']:
            raise SystemExit('RESOURCE_HASH_MISMATCH')
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as handle:
            handle.write(data)
        target.chmod(0o555 if relative == Path('runtime/bin/python3.12') or executable else 0o444)
    (destination / 'inventory.json').write_bytes(raw)
    (destination / 'inventory.json').chmod(0o444)
    print(json.dumps({'status': 'prepared-not-activated', 'inventoryHash': profile['inventoryHash'], 'files': len(entries)}))


if __name__ == '__main__':
    main()
