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

    def test_pinned_fallback_and_cooldown(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / install.DEFAULTS.name
            config.write_text('[policy]\nmode="custom"\n[sources.pypi]\nmirrors=["https://a.test/"]')
            urls = []

            def run(args, **kwargs):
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
                install.install('1.2.3', root, root)
                install.install('1.2.3', root, root)
                config.write_text('[policy]\nmode="official-only"')
                install.install('1.2.3', root, root)
            self.assertEqual(urls, ['https://a.test/test.whl'] + ['https://pypi.org/simple'] * 3)


if __name__ == '__main__':
    unittest.main()
