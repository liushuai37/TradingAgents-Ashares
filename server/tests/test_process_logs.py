"""A real subprocess may write normal text, very long lines or more than a full pipe."""
import subprocess
import sys
import unittest
from unittest.mock import Mock

from server.process_logs import MAX_LINE_BYTES, MAX_LINES, process_stderr


class StderrBridgeTest(unittest.TestCase):
    def test_raw_stderr_is_drained_without_mixing_in_stdout_or_partial_lines(self):
        logs = Mock()
        program = ("import sys\n"
                   "print('only-stdout')\n"
                   "print('plain process warning', file=sys.stderr)\n"
                   f"print('not-a-partial-secret' * {MAX_LINE_BYTES}, file=sys.stderr)\n"
                   f"for i in range({MAX_LINES + 10}): print('line', i, file=sys.stderr)\n")
        with process_stderr(logs, "research.engine", "example-task") as stderr:
            result = subprocess.run([sys.executable, "-c", program], stderr=stderr, stdout=subprocess.PIPE,
                                    check=True, timeout=10)
        self.assertEqual(result.stdout.strip(), b"only-stdout")
        calls = logs.emit_log.call_args_list
        self.assertEqual(len(calls), MAX_LINES + 1)
        self.assertEqual(calls[0].args, ("WARNING", "engine", "research.engine", "plain process warning"))
        self.assertEqual(calls[0].kwargs["task_id"], "example-task")
        self.assertIn("超长", calls[1].args[3])
        self.assertIn("条数上限", calls[-1].args[3])
        self.assertNotIn("partial-secret", str(calls))
        self.assertNotIn("only-stdout", str(calls))
