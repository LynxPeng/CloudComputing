import subprocess
import sys
import unittest
from importlib.util import find_spec


class ControllerShutdownTest(unittest.TestCase):
    @unittest.skipUnless(find_spec("kubernetes"), "Kubernetes client is installed in the control plane")
    def test_sigterm_finishes_current_tick_without_claiming_more_work(self):
        result = subprocess.run([sys.executable, "-c", """
import signal
from traincloud.controller import reconcile_until_stopped

class TestController:
    def tick(self, should_stop):
        assert not should_stop()
        print("began")
        signal.raise_signal(signal.SIGTERM)
        assert should_stop()
        print("finished")

reconcile_until_stopped(TestController())
"""], capture_output=True, text=True, timeout=8)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ["began", "finished"])
