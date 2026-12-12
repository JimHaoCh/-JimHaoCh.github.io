"""Power management tests use controlled clocks and a simulated Windows API."""
import ctypes
import sys
import unittest
from unittest.mock import Mock, call, patch

from power_guard import ES_CONTINUOUS, ES_SYSTEM_REQUIRED, PowerGuard


class PowerGuardTests(unittest.TestCase):
    def setUp(self):
        self.kernel = Mock()
        self.kernel.SetThreadExecutionState.return_value = ES_CONTINUOUS
        self.kernel.QueryUnbiasedInterruptTime.side_effect = self.query_awake
        self.elapsed = self.wall = self.awake = 100.0
        self.guard = PowerGuard()
        for item in (
            patch("power_guard.sys.platform", "win32"),
            patch("power_guard.ctypes.WinDLL", create=True, return_value=self.kernel),
            patch("power_guard.time.monotonic", side_effect=lambda: self.elapsed),
            patch("power_guard.time.time", side_effect=lambda: self.wall),
        ):
            item.start()
            self.addCleanup(item.stop)
        self.addCleanup(self.guard.close)

    def query_awake(self, pointer):
        counter = ctypes.cast(pointer, ctypes.POINTER(ctypes.c_uint64))
        counter.contents.value = round(self.awake * 10_000_000)
        return True

    def test_lease_is_idempotent_and_restores_prior_worker_flags(self):
        prior_flags = ES_CONTINUOUS | 0x2
        self.kernel.SetThreadExecutionState.return_value = prior_flags
        self.assertTrue(self.guard.start())
        self.assertTrue(self.guard.start())
        for interval in (0.06, 0.5, 0.75, 1.5, 3):
            self.elapsed += interval
            self.wall += interval
            self.awake += interval
            self.guard.check()
        self.guard.close()
        self.guard.close()
        self.assertEqual(self.kernel.SetThreadExecutionState.call_args_list, [
            call(ES_CONTINUOUS | ES_SYSTEM_REQUIRED), call(prior_flags)])

    def test_sub_five_second_suspend_is_detected_by_awake_clock(self):
        self.guard.start()
        self.elapsed += 1.5
        self.wall += 1.5
        self.awake += 0.2
        with self.assertRaisesRegex(RuntimeError, "timing interruption"):
            self.guard.check()

    def test_stalled_worker_or_clock_jump_is_rejected(self):
        self.guard.start()
        for elapsed, wall, awake in ((6, 6, 6), (0.1, 30, 0.1), (0.1, -10, 0.1), (-1, -1, -1)):
            with self.subTest(elapsed=elapsed, wall=wall):
                self.elapsed, self.wall, self.awake = 100 + elapsed, 100 + wall, 100 + awake
                with self.assertRaisesRegex(RuntimeError, "timing interruption"):
                    self.guard.check()

    def test_non_windows_uses_timing_checks_without_requesting_a_lease(self):
        with patch("power_guard.sys.platform", "linux"):
            self.assertFalse(self.guard.start())
            self.guard.check()
            self.elapsed += 8
            with self.assertRaisesRegex(RuntimeError, "timing interruption"):
                self.guard.check()
            self.guard.close()
        self.kernel.SetThreadExecutionState.assert_not_called()

    def test_acquisition_failure_is_reported(self):
        self.kernel.SetThreadExecutionState.return_value = 0
        with self.assertRaisesRegex(RuntimeError, "could not be enabled"):
            self.guard.start()
        self.guard.close()
        self.kernel.SetThreadExecutionState.assert_called_once()

    def test_initial_monitor_failure_releases_the_lease(self):
        self.kernel.QueryUnbiasedInterruptTime.side_effect = None
        self.kernel.QueryUnbiasedInterruptTime.return_value = False
        with self.assertRaisesRegex(RuntimeError, "monitoring failed"):
            self.guard.start()
        self.kernel.SetThreadExecutionState.assert_called_with(ES_CONTINUOUS)

    def test_monitor_failure_during_run_raises_and_allows_cleanup(self):
        self.guard.start()
        self.kernel.QueryUnbiasedInterruptTime.side_effect = OSError()
        with self.assertRaisesRegex(RuntimeError, "monitoring failed"):
            self.guard.check()
        self.guard.close()
        self.kernel.SetThreadExecutionState.assert_called_with(ES_CONTINUOUS)

    def test_release_failure_is_reported(self):
        self.guard.start()
        self.kernel.SetThreadExecutionState.return_value = 0
        with self.assertRaisesRegex(RuntimeError, "could not be released"):
            self.guard.close()
        self.kernel.SetThreadExecutionState.return_value = ES_CONTINUOUS
        self.guard.close()


@unittest.skipUnless(sys.platform == "win32", "Windows API only")
class WindowsPowerTests(unittest.TestCase):
    def test_native_request_sample_and_restore(self):
        guard = PowerGuard()
        try:
            self.assertTrue(guard.start())
            guard.check()
        finally:
            guard.close()


if __name__ == "__main__":
    unittest.main()
