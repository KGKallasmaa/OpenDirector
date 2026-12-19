#!python -I
"""Turn-scoped Windows launchers for native assistant media commands."""

from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import uuid4


@contextmanager
def turn_launchers(work, env):
    directory = work / f'.opendirector-media-{uuid4()}'
    directory.mkdir()
    try:
        configure(directory, env)
        yield directory
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def configure(directory, env):
    from distlib.scripts import ScriptMaker

    source = Path(__file__)
    maker = ScriptMaker(str(source.parent), str(directory))
    maker.force = True
    for tool in ('ffmpeg', 'ffprobe'):
        executable = shutil.which(tool + '.exe', path=env.get('PATH', ''))
        if not executable:
            continue
        launcher = Path(maker.make(source.name)[0])
        launcher.replace(directory / (tool + '.exe'))
        env['OPENDIRECTOR_' + tool.upper() + '_EXE'] = executable
    env['PATH'] = str(directory) + os.pathsep + env.get('PATH', '')


def run_tool(executable, args, marker, launch=subprocess.call):
    if not marker.exists():
        try:
            status = launch([executable, *args])
        except OSError as error:
            if getattr(error, 'winerror', None) not in {2, 3, 5, 126, 193, 1114}:
                raise
            reason = f'WinError {error.winerror}'
        else:
            code = status & 0xffffffff
            if code not in {0xc0000022, 0xc0000135, 0xc0000142, 0xc000007b}:
                return status
            reason = f'0x{code:08x}'
        try:
            marker.write_text(reason, encoding='utf-8')
        except OSError:
            pass
    else:
        reason = marker.read_text(encoding='utf-8')
    print(f'{Path(executable).name} failed to start ({reason}). '
          'Do not retry this turn. Use OpenDirector project commands or report the limitation.', file=sys.stderr)
    return 126


def main():
    import ctypes

    kernel = ctypes.windll.kernel32
    kernel.SetErrorMode(kernel.GetErrorMode() | 0x8001)
    launcher = Path(sys.argv[0])
    executable = os.environ['OPENDIRECTOR_' + launcher.stem.upper() + '_EXE']
    return run_tool(executable, sys.argv[1:], launcher.with_suffix('.failed'))


if __name__ == '__main__':
    sys.exit(main())
