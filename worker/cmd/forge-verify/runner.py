"""Executed only inside the sandbox. Never trust a test's console summary."""
import os
import sys
import types
import unittest

receipt = os.dup(1)
os.dup2(2, 1)
challenge = sys.stdin.buffer.read()
filename = os.path.abspath(sys.argv[1])
# -I omits the project. Expose only the read-only snapshot, after the
# standard library, without inheriting the caller's PYTHONPATH.
sys.path.append(os.getcwd())
sys.argv = [filename]
module = types.ModuleType("__main__")
module.__file__ = filename
sys.modules["__main__"] = module
completed = False


class CheckedProgram(unittest.TestProgram):
    def runTests(self):
        global completed
        if completed or self.testRunner is not None:
            raise SystemExit(1)
        should_exit = self.exit
        self.exit = False
        super().runTests()
        result = self.result
        if not result.wasSuccessful() or result.testsRun <= len(result.skipped):
            raise SystemExit(1)
        completed = True
        if should_exit:
            raise SystemExit(0)


# Honour normal main guards. Modules that only declare TestCases (including
# deploy/linux/test_units.py) also need an explicit run.
unittest.main = CheckedProgram
with open(filename, "rb") as source:
    code = compile(source.read(), filename, "exec")
try:
    exec(code, vars(module))
    if not completed:
        CheckedProgram(exit=False)
except SystemExit as exc:
    if exc.code not in (0, None):
        raise
if not completed:
    raise SystemExit(1)
os.write(receipt, challenge)
