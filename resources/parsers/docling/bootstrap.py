"""Explicit developer installation; never call while processing a user source."""
import argparse
import platform
import subprocess
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--destination', required=True, type=Path)
    parser.add_argument('--offline', action='store_true', help='Require a populated uv cache')
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ('Darwin', 'arm64'):
        parser.error('Only the macOS arm64 development lock has been exercised')
    destination = args.destination.resolve()
    if destination.exists():
        parser.error('Destination must not exist; do not mutate a running runtime')
    offline = ['--offline'] if args.offline else []
    subprocess.run(['uv', 'venv', *offline, '--python', '3.12.13', str(destination)], check=True)
    subprocess.run([
        'uv', 'pip', 'sync', *offline, '--python', str(destination / 'bin/python'),
        '--require-hashes', '--only-binary', ':all:', '--index-url', 'https://pypi.org/simple',
        str(Path(__file__).with_name('requirements-macos-arm64.lock')),
    ], check=True)


if __name__ == '__main__':
    main()
