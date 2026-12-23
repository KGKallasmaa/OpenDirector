from contextlib import chdir, redirect_stdout
from io import StringIO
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

    def test_index_error_stops_resolution(self):
        with TemporaryDirectory() as directory, chdir(directory):
            root = Path(directory)
            index = install.CONFIG['sources']['pip']['mirrors'][0]
            with patch.object(install.subprocess, 'run', side_effect=CalledProcessError(1, [])) as run:
                with self.assertRaises(CalledProcessError):
                    install.install('1.2.3', root, index=index)
                run.assert_called_once()
                self.assertIn(index, run.call_args.args[0])

    def test_locked_wheel_failure_keeps_selected_mirror_and_hash(self):
        with TemporaryDirectory() as directory, chdir(directory):
            root = Path(directory)
            config = root / install.DEFAULTS.name
            config.write_text('[policy]\nmode="custom"\n[sources.pypi]\nmirrors=["https://a.test/","https://b.test/"]')
            urls = []

            def run(args, **kwargs):
                if 'compile' in args:
                    self.assertEqual(kwargs['input'], b'opendirector==1.2.3')
                    Path(args[-1]).write_text('[[packages]]\nname="opendirector"\nwheels=[{url="' +
                                             install.ORIGIN + 'test.whl", hashes={sha256="abc"}}]')
                    return
                self.assertIn('--require-hashes', args)
                self.assertIn('--no-index', args)
                lock = install.tomllib.loads(Path(args[-1]).read_text())
                wheel = lock['packages'][0]['wheels'][0]
                self.assertEqual(wheel['hashes']['sha256'], 'abc')
                urls.append(wheel['url'])
                raise CalledProcessError(1, args)

            with patch.object(install.subprocess, 'run', run), patch.object(install, 'probe', return_value=1):
                candidates = ['https://a.test/', 'https://b.test/']
                for _ in range(2):
                    receipt = StringIO()
                    with redirect_stdout(receipt), self.assertRaises(CalledProcessError):
                        install.install('1.2.3', root, candidates=candidates)
                    candidates.remove(receipt.getvalue().strip())
            self.assertEqual(urls, ['https://a.test/test.whl', 'https://b.test/test.whl'])


if __name__ == '__main__':
    unittest.main()
