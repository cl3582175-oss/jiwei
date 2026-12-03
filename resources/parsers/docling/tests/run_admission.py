"""Run the local macOS sandbox/component probe with synthetic input only.
Usage: <isolated-python> tests/run_admission.py
"""
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def main():
    if (platform.system(), platform.machine()) != ('Darwin', 'arm64'):
        raise SystemExit('unverified platform')
    if sys.prefix == sys.base_prefix:
        raise SystemExit('Run from the isolated locked venv')
    runtime = Path(sys.prefix).resolve()
    # uv uses an intermediate symlink next to the concrete interpreter directory.
    python_base = Path(sys.base_prefix).resolve().parent
    profile = Path(__file__).resolve().parents[1] / 'macos-worker.sb'
    probe = Path(__file__).with_name('admission_probe.py').resolve()
    with tempfile.TemporaryDirectory(prefix='jiwei-component-admission-') as directory:
        base = Path(directory).resolve()
        source = base / 'input'; source.mkdir()
        scratch = base / 'scratch'; scratch.mkdir()
        (source / 'probe.md').write_text('# 设备验收\n\n尾部例外：设备编号 42。\n')
        forbidden = base / 'forbidden'; forbidden.write_text('synthetic sentinel')
        # Executed code is trusted; this scratch copy contains no user data.
        copied_probe = scratch / 'probe.py'; shutil.copyfile(probe, copied_probe)
        args = ['/usr/bin/sandbox-exec', '-D', 'RUNTIME=' + str(runtime),
                '-D', 'PYTHON_BASE=' + str(python_base), '-D', 'INPUT=' + str(source),
                '-D', 'SCRATCH=' + str(scratch), '-f', str(profile), sys.executable,
                str(copied_probe), '--input', str(source), '--scratch', str(scratch),
                '--forbidden', str(forbidden)]
        environment = {'PATH': '/usr/bin:/bin', 'HOME': str(scratch), 'TMPDIR': str(scratch),
                       'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1',
                       'HF_HOME': str(scratch / 'hf'), 'PYTHONDONTWRITEBYTECODE': '1',
                       'OMP_NUM_THREADS': '2'}
        result = subprocess.run(args, cwd=scratch, env=environment, capture_output=True,
                                text=True, timeout=180)
        print(result.stdout, end='')
        print(result.stderr, end='', file=sys.stderr)
        raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
