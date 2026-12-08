# carries: workflows/_shared/scripts/pfstep/heavy.py, workflows/_shared/scripts/tests/test_heavy.py
"""pfstep.heavy: machine-wide slots for heavy test commands.

The expectations are the ticket's acceptance: with N slots and N+2 heavy
tasks at once no more than N run together, and the lanes never take the
slot kept for the integration class; a holder killed with SIGKILL frees
its slot; waiting is never a failure.
"""

import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from typing import Dict, List, Optional

from pfstep import heavy

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(SCRIPTS, "pfstep", "heavy.py")


def no_load() -> float:
    return 0.0


class SlotCase(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.mkdtemp(prefix="pf-heavy-test-")
        self.addCleanup(shutil.rmtree, self.dir, True)

    def acquire(self, cls: str, slots: int, deadline: float = 0.0) -> Optional[heavy.Slot]:
        return heavy.acquire(cls, directory=self.dir, slots=slots, max_load=1.0, deadline=deadline or None,
                             load=no_load, poll=0.02)


class SlotCountTest(unittest.TestCase):
    def test_the_count_follows_the_cpus_with_one_kept_for_integration(self) -> None:
        self.assertEqual(heavy.default_slots(32), 5, "four lane slots and the integration one on 32 CPUs")
        self.assertEqual(heavy.default_slots(4), 2, "never fewer than one lane slot and the integration one")
        self.assertEqual(heavy.default_slots(1), 2)

    def test_the_load_ceiling_follows_the_cpus(self) -> None:
        self.assertEqual(heavy.default_max_load(32), 40.0)

    def test_the_environment_overrides_both(self) -> None:
        self.assertEqual(heavy.settings({"PF_HEAVY_SLOTS": "7", "PF_HEAVY_MAX_LOAD": "12"}, 32), (7, 12.0))
        self.assertEqual(heavy.settings({}, 32), (5, 40.0))
        self.assertEqual(heavy.settings({"PF_HEAVY_SLOTS": "1"}, 32)[0], 2, "the integration slot needs a lane beside it")
        self.assertEqual(heavy.settings({"PF_HEAVY_SLOTS": "x", "PF_HEAVY_MAX_LOAD": "-3"}, 32), (5, 40.0))


class ConcurrencyTest(SlotCase):
    def run_many(self, cls: str, slots: int, tasks: int) -> int:
        lock = threading.Lock()
        state = {"now": 0, "max": 0, "done": 0}
        errors: List[str] = []

        def task() -> None:
            s = self.acquire(cls, slots)
            if s is None:
                errors.append("a task without a deadline gave up waiting")
                return
            with s:
                with lock:
                    state["now"] += 1
                    state["max"] = max(state["max"], state["now"])
                time.sleep(0.15)
                with lock:
                    state["now"] -= 1
                    state["done"] += 1

        threads = [threading.Thread(target=task) for _ in range(tasks)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)
        self.assertEqual(errors, [])
        self.assertEqual(state["done"], tasks, "every waiting task ran in the end: waiting is no failure")
        return state["max"]

    def test_n_plus_two_lane_tasks_never_run_more_than_the_lane_slots(self) -> None:
        n = 4
        top = self.run_many("lane", n, n + 2)
        self.assertLessEqual(top, n - 1, "a lane never takes the integration slot")
        self.assertEqual(top, n - 1, "the lane slots are all used")

    def test_n_plus_two_integration_tasks_never_run_more_than_n(self) -> None:
        n = 3
        self.assertEqual(self.run_many("integrate", n, n + 2), n)


class ReservedSlotTest(SlotCase):
    def test_lanes_holding_every_lane_slot_leave_the_integration_slot_free(self) -> None:
        n = 3
        held = [self.acquire("lane", n) for _ in range(n - 1)]
        for s in held:
            self.assertIsNotNone(s)
        self.assertIsNone(self.acquire("lane", n, deadline=time.time() + 0.3),
                          "a third lane task waits: the last slot is the integration one")
        s = self.acquire("integrate", n, deadline=time.time() + 0.3)
        self.assertIsNotNone(s)
        assert s is not None
        self.assertEqual(s.index, 0)
        for h in held + [s]:
            assert h is not None
            h.release()

    def test_integration_prefers_its_own_slot(self) -> None:
        s = self.acquire("integrate", 3)
        assert s is not None
        self.assertEqual(s.index, 0)
        t = self.acquire("integrate", 3)
        assert t is not None
        self.assertNotEqual(t.index, 0, "a second integration task may use a free lane slot")
        s.release()
        t.release()

    def test_an_unknown_class_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            self.acquire("release", 3)


class LoadTest(SlotCase):
    def test_a_slot_holder_starts_once_the_load_drops(self) -> None:
        loads = [50.0, 50.0, 10.0]
        waits: List[str] = []
        s = heavy.acquire("lane", directory=self.dir, slots=2, max_load=40.0,
                          load=lambda: loads.pop(0) if len(loads) > 1 else loads[0], poll=0.01, say=waits.append)
        self.assertIsNotNone(s)
        assert s is not None
        s.release()
        self.assertTrue(any("load" in w for w in waits), waits)

    def test_the_deadline_under_a_high_load_frees_the_slot(self) -> None:
        s = heavy.acquire("lane", directory=self.dir, slots=2, max_load=40.0, load=lambda: 99.0, poll=0.01,
                          deadline=time.time() + 0.2)
        self.assertIsNone(s)
        t = self.acquire("lane", 2, deadline=time.time() + 0.2)
        self.assertIsNotNone(t, "the slot given up at the deadline is free again")
        assert t is not None
        t.release()


class HoldTest(SlotCase):
    def test_an_unusable_slot_directory_runs_without_a_slot(self) -> None:
        blocker = os.path.join(self.dir, "file")
        with open(blocker, "w"):
            pass
        notes: List[str] = []
        env = {"PF_HEAVY_DIR": os.path.join(blocker, "slots")}
        with heavy.hold(True, "lane", env, time.time() + 5, notes.append) as s:
            self.assertIsNone(s)
        self.assertTrue(any("running without one" in n for n in notes), notes)

    def test_off_takes_nothing(self) -> None:
        with heavy.hold(False, "lane", {"PF_HEAVY_DIR": self.dir}, time.time() + 5) as s:
            self.assertIsNone(s)
        self.assertEqual(os.listdir(self.dir), [])


class CommandLineTest(SlotCase):
    def env(self) -> Dict[str, str]:
        return {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PF_HEAVY_DIR": self.dir,
                "PF_HEAVY_MAX_LOAD": "100000", "LANG": "C.UTF-8"}

    def test_the_exit_status_is_the_commands(self) -> None:
        c = subprocess.run([sys.executable, "-I", CLI, "--slots", "2", "--", "sh", "-c", "exit 7"], env=self.env(),
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(c.returncode, 7, c.stderr)

    def test_a_usage_error_is_two(self) -> None:
        c = subprocess.run([sys.executable, "-I", CLI], env=self.env(), capture_output=True, text=True, timeout=30)
        self.assertEqual(c.returncode, 2)

    def test_status_names_the_holder(self) -> None:
        s = self.acquire("integrate", 2)
        assert s is not None
        c = subprocess.run([sys.executable, "-I", CLI, "status", "--slots", "2"], env=self.env(),
                           capture_output=True, text=True, timeout=30)
        s.release()
        self.assertEqual(c.returncode, 0, c.stderr)
        self.assertIn("slot 0 (integrate): busy", c.stdout)
        self.assertIn("slot 1 (lane): free", c.stdout)

    def test_a_holder_killed_with_sigkill_frees_its_slot(self) -> None:
        marker = os.path.join(self.dir, "started")
        p = subprocess.Popen([sys.executable, "-I", CLI, "--slots", "2", "--class", "integrate", "--",
                              "sh", "-c", 'touch "$1"; exec sleep 60', "sh", marker],
                             env=self.env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)
        try:
            end = time.time() + 20
            while not os.path.exists(marker) and time.time() < end:
                time.sleep(0.02)
            self.assertTrue(os.path.exists(marker), "the held command started")
            busy = heavy.acquire("lane", directory=self.dir, slots=2, max_load=1.0, load=no_load, poll=0.02,
                                 deadline=time.time() + 0.1)
            # the lane slot is free; the integration slot is the held one
            self.assertIsNotNone(busy)
            assert busy is not None
            busy.release()
            os.killpg(p.pid, signal.SIGKILL)
            p.wait(timeout=10)
            s = heavy.acquire("integrate", directory=self.dir, slots=2, max_load=1.0, load=no_load, poll=0.02,
                              deadline=time.time() + 5)
            self.assertIsNotNone(s)
            assert s is not None
            self.assertEqual(s.index, 0, "the killed holder's slot is free again")
            s.release()
        finally:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGKILL)
                p.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
