"""Fail-closed local resource checks; this module has no download code."""
import hashlib
from pathlib import Path


class ResourceMissing(RuntimeError):
    """The selected pipeline cannot run using verified local resources."""


def verify_resources(root: Path, manifest: dict, pipeline: str) -> list[Path]:
    try:
        root = root.resolve(strict=True)
    except OSError as exc:
        raise ResourceMissing('resource_missing: bundle root is absent') from exc
    profile = manifest.get('pipelines', {}).get(pipeline)
    if not isinstance(profile, dict) or profile.get('status') != 'admitted':
        raise ResourceMissing('resource_missing: pipeline is not admitted')
    entries = profile.get('resources')
    if not isinstance(entries, list) or not entries:
        raise ResourceMissing('resource_missing: resource inventory is empty')
    verified = []
    for entry in entries:
        try:
            relative = Path(entry['path'])
            digest = entry['sha256']
            if relative.is_absolute() or '..' in relative.parts:
                raise ValueError('invalid relative resource path')
            if not isinstance(digest, str) or len(digest) != 64 or any(c not in '0123456789abcdef' for c in digest):
                raise ValueError('invalid sha256')
            path = (root / relative).resolve(strict=True)
            if not path.is_relative_to(root) or not path.is_file():
                raise ValueError('resource escapes bundle')
            sha = hashlib.sha256()
            with path.open('rb') as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    sha.update(block)
            if sha.hexdigest() != digest:
                raise ValueError('resource hash mismatch')
            verified.append(path)
        except (KeyError, TypeError, ValueError, OSError) as exc:
            raise ResourceMissing('resource_missing: invalid local resource') from exc
    return verified
