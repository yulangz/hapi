"""Exercise the two-step installer in a temporary prefix, without sudo or a real token."""
import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import install


class SystemRunnerTest(unittest.TestCase):
    def test_install_and_launch(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            prefix = root / 'bin'
            prefix.mkdir()
            home = root / '.local/share/hamlet-runner'
            home.mkdir(parents=True)
            settings = home / 'settings.json'
            settings.write_text('{"machineId":"keep-me"}')
            proxy = 'http://127.0.0.1:1080'
            env = dict(PATH=os.environ['PATH'], HOME=temp, CLI_API_TOKEN='test-token',
                       HAMLET_PROXY=proxy, HTTPS_PROXY=proxy, http_proxy=proxy, ALL_PROXY=proxy)
            asset = gzip.compress(b"""#!/bin/sh
if [ "$1" = --version ]; then exit 0; fi
echo "$@" >> "$HOME/calls"
env > "$HOME/environment"
""")

            def download(req, timeout):
                self.assertEqual(req.get_header('Authorization'), 'Bearer test-jwt')
                if req.full_url.endswith('.sha256'):
                    return io.BytesIO(hashlib.sha256(asset).hexdigest().encode())
                return io.BytesIO(asset)

            with patch.dict(os.environ, env, clear=True), patch.object(install, 'SYSTEM_BIN', prefix), \
                    patch.object(sys, 'argv', ['install.py', '--hub', 'https://hub.example', '--system']), \
                    patch.object(install, 'api', return_value={'token': 'test-jwt'}), \
                    patch.object(install, 'http'), patch.object(install, 'build_opener') as opener:
                opener.return_value.open.side_effect = download
                install.install()
                self.assertEqual(opener.call_args.args[0].proxies, {'https': proxy})

            self.assertFalse((root / 'calls').exists())
            self.assertEqual(settings.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(settings.read_text()), {
                'machineId': 'keep-me', 'cliApiToken': 'test-token', 'apiUrl': 'https://hub.example',
            })
            for args in [['start'], ['runner', 'status'], ['stop']]:
                subprocess.run([str(prefix / 'hamlet-runner'), *args], env=env, check=True)
            self.assertEqual((root / 'calls').read_text().splitlines(), ['runner start', 'runner status', 'runner stop'])
            child = dict(line.split('=', 1) for line in (root / 'environment').read_text().splitlines())
            self.assertEqual(child['HAMLET_HOME'], str(home))
            self.assertEqual(child['HAMLET_PROXY'], proxy)
            self.assertFalse({'HTTPS_PROXY', 'http_proxy', 'ALL_PROXY', 'CLI_API_TOKEN'} & child.keys())


if __name__ == '__main__':
    unittest.main()
