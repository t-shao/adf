"""Portable checks for verifier diagnostics. No generated program is executed here."""
import json
from pathlib import Path
from struct import pack
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE / "native-compiler"), str(HERE / "autonomous-runs")]
import repair
import verify as native


class Counterexamples(unittest.TestCase):
    def test_tokenizer(self):
        self.assertEqual(repair.counterexample(repair.BROKEN), ("[", False, True))
        self.assertEqual(repair.verify(repair.LETTERS),
                         (False, "Counterexample: token='aé' expected=False observed=True"))
        self.assertTrue(repair.verify(repair.FIXED)[0])
        self.assertNotIn("Counterexample:", repair.verify("unknown")[1])

    def test_bytecode(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "tests").write_text("256")
            (root / "reference").write_text("x x *")
            for program, passed, example in [
                ("x", False, "Counterexample: x=2 expected=4 observed=2"),
                ("x x *", True, None), ("invalid", False, None)
            ]:
                (root / "candidate").write_text(program)
                subprocess.run([sys.executable, "-I", str(HERE / "autonomous-runs/verify.py"),
                                "candidate", "tests", "reference", "report"], cwd=root, check=True)
                report = json.loads((root / "report").read_text())
                self.assertEqual(report["hardGatePassed"], passed)
                detail = (root / "equivalence.txt").read_text()
                if example:
                    self.assertEqual(report["summary"], example)
                    self.assertTrue(detail.startswith(example + "\n"))
                else:
                    self.assertNotIn("Counterexample:", report["summary"] + detail)

    def test_native_requires_a_reproducible_numeric_difference(self):
        case = dict(family="matmul", size=1, rows=32, width=64)

        def output(side, samples, *, diagnostic):
            self.assertTrue(diagnostic)
            # The fixture loses the high bits only on the all-255 input.
            data = bytearray()
            for rows, width, pattern in samples:
                value = width * 255 * 255 if pattern == 1 else 0
                data.extend(pack("=I", value if side == "reference" else value % 65536) * rows)
            return subprocess.CompletedProcess([], 0, stdout=bytes(data))

        suite = [(3, 17, 1)]
        reference = output("reference", suite, diagnostic=True)
        candidate = output("proposal", suite, diagnostic=True)
        difference = native.smallest_difference(case, suite, reference, candidate)
        args = case, "reference", "proposal", difference
        with patch.object(native, "check", side_effect=output) as check:
            example = native.counterexample(*args)
            self.assertEqual(example, "matmul size=1 rows=1 width=2 pattern=255 "
                                      "output[0,0] expected=130050 observed=64514")
            check.assert_called_with("proposal", [(1, 2, 1)], diagnostic=True)
        with patch.object(native, "check", return_value=reference):
            self.assertIsNone(native.counterexample(*args))
        with patch.object(native, "check", side_effect=subprocess.TimeoutExpired("probe", 2)):
            self.assertIsNone(native.counterexample(*args))
        candidate.returncode = 1
        self.assertIsNone(native.smallest_difference(case, suite, reference, candidate))
        truncated = subprocess.CompletedProcess([], 0, stdout=b"\x01")
        incomplete = subprocess.CompletedProcess([], 0, stdout=b"\x02")
        self.assertIsNone(native.smallest_difference(case, suite, truncated, incomplete))

    def test_native_reports_all_checks_separately_from_timings(self):
        case = dict(family="boxfilter", size=5, rows=32, width=64, repeats=1)
        ok = subprocess.CompletedProcess([], 0, stdout=b"123\n")
        with patch.object(native, "build", side_effect=[("control", ok), ("proposal", ok)]), \
                patch.object(native, "check", return_value=ok), \
                patch.object(native, "timed", return_value=(ok, 1.0)), \
                patch.object(native, "features", return_value={}):
            report, detail = native.compare({"version": "fixture"}, case, b"", b"", [])
        self.assertEqual(report["metrics"]["checks"], 40)
        self.assertTrue(detail.startswith("40/40"))
        self.assertNotIn("Counterexample:", detail)


if __name__ == "__main__":
    unittest.main()
