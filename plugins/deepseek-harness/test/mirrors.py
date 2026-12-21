from contextlib import chdir
from pathlib import Path
from subprocess import CalledProcessError
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import install


class MirrorTests(unittest.TestCase):
    def test_sources(self):
        core = install.DEFAULTS.parents[2] / 'packages/core/src/opendirector/domain'
        self.assertEqual(install.DEFAULTS.read_bytes(), (core / install.DEFAULTS.name).read_bytes())

    def test_ranking(self):
        first, second = 'https://a.test/', 'https://b.test/'
        with TemporaryDirectory() as directory:
            policy = install.policy_for(Path(directory))
        delays = {first: 3, second: 1, install.ORIGIN: 2}
        with patch.object(install, 'probe', lambda url, timeout: delays[url]):
            self.assertEqual(install.ranked(policy, [first, second], ''), [second, install.ORIGIN, first])

    def test_offline_official_index_uses_one_mirror_and_installs_only_the_locked_wheels(self):
        with TemporaryDirectory() as directory, chdir(directory):
            root = Path(directory)
            indexes = [install.ORIGINS['pip'], 'https://mirror.test/simple']
            requests = []
            wheel = 'https://mirror.test/packages/opendirector.whl'

            def run(args, **kwargs):
                if 'compile' in args:
                    index = args[args.index('--index-url') + 1]
                    requests.append(index)
                    if index == indexes[0]:
                        raise CalledProcessError(1, args)
                    Path(args[-1]).write_text('[[packages]]\nname="opendirector"\nwheels=[{url="' +
                                             wheel + '", hashes={sha256="abc"}}]')
                else:
                    self.assertIn('--require-hashes', args)
                    self.assertIn('--no-index', args)
                    lock = install.tomllib.loads(Path(args[-1]).read_text())
                    requests.append(lock['packages'][0]['wheels'][0]['url'])

            with patch.object(install.subprocess, 'run', run):
                install.install('1.2.3', root, root, indexes=indexes)
            self.assertEqual(requests, [*indexes, wheel])

    def test_blocked_official_wheels_retry_the_next_index(self):
        with TemporaryDirectory() as directory, chdir(directory):
            root = Path(directory)
            mirror = 'https://mirror.test/simple'
            (root / install.DEFAULTS.name).write_text(
                '[policy]\nmode="custom"\n[sources.pip]\nmirrors=["https://mirror.test/simple"]')
            attempts = []

            def run(args, **kwargs):
                if 'compile' in args:
                    index = args[args.index('--index-url') + 1]
                    prefix = install.ORIGIN if index == install.ORIGINS['pip'] else mirror + '/'
                    Path(args[-1]).write_text('[[packages]]\nname="opendirector"\nwheels=[{url="' +
                                             prefix + 'test.whl", hashes={sha256="abc"}}]')
                elif '--require-hashes' in args:
                    attempts.append(install.tomllib.loads(Path(args[-1]).read_text())['packages'][0]['wheels'][0]['url'])
                else:
                    attempts.append(args[-2])
                    raise CalledProcessError(1, args)

            with patch.object(install.subprocess, 'run', run):
                install.install('1.2.3', root, root, indexes=[install.ORIGINS['pip'], mirror])
            self.assertEqual(attempts, [install.ORIGINS['pip'], mirror + '/test.whl'])

    def test_pinned_fallback_and_cooldown(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / install.DEFAULTS.name
            config.write_text('[policy]\nmode="custom"\n[sources.pypi]\nmirrors=["https://a.test/"]')
            urls = []

            def run(args, **kwargs):
                self.assertEqual(args[0], str(root / 'private uv.exe'))
                if 'compile' in args:
                    self.assertEqual(kwargs['input'], b'opendirector==1.2.3')
                    Path(args[-1]).write_text('[[packages]]\nname="opendirector"\nwheels=[{url="' +
                                             install.ORIGIN + 'test.whl", hashes={sha256="abc"}}]')
                elif '--no-index' in args:
                    self.assertIn('--require-hashes', args)
                    lock = install.tomllib.loads(Path(args[-1]).read_text())
                    wheel = lock['packages'][0]['wheels'][0]
                    self.assertEqual(wheel['hashes']['sha256'], 'abc')
                    urls.append(wheel['url'])
                    raise CalledProcessError(1, args)
                else:
                    self.assertEqual(args[-1], 'opendirector==1.2.3')
                    urls.append(args[-2])

            with chdir(root), patch.object(install.subprocess, 'run', run), patch.object(install, 'probe', return_value=1):
                install.install('1.2.3', root, root, str(root / 'private uv.exe'))
                install.install('1.2.3', root, root, str(root / 'private uv.exe'))
                config.write_text('[policy]\nmode="official-only"')
                install.install('1.2.3', root, root, str(root / 'private uv.exe'))
            self.assertEqual(urls, ['https://a.test/test.whl'] + ['https://pypi.org/simple'] * 3)


if __name__ == '__main__':
    unittest.main()
