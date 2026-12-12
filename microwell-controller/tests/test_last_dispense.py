"""Route state requires a verified discharge, not just a valve selection."""
import unittest

from test_executor import ACK, ClockRunner, FakeClock, FakeDriver, project
from test_prime_executor import PRIME_ACK, priming


class LastDispenseTests(unittest.TestCase):
    def setUp(self):
        clock = FakeClock()
        self.driver = FakeDriver(clock)
        self.runner = ClockRunner(lambda _: self.driver, clock)
        self.addCleanup(self.runner.shutdown)

    def finish(self, job, ack=ACK):
        result = self.runner.start(job, ack)
        self.assertIsNone(result["lastDispense"])
        self.runner.thread.join(3)
        self.assertFalse(self.runner.thread.is_alive())
        return self.runner.snapshot()

    def test_prime_then_protocol_never_inherit_previous_source(self):
        result = self.finish(priming(), PRIME_ACK)
        self.assertEqual(result['lastDispense'], dict(stepId='prime-1', phase='prime', sourcePort=2, portId=8))
        observed = []
        self.driver.on_move = lambda target, rate, d: observed.append(self.runner.snapshot()['lastDispense'])
        job = project()
        job['steps'][0].update(flowUlMin=120, conditioningUl=4, conditioningCycles=1)
        job['steps'].append(dict(id='flush', type='wash', washPort=7, wastePort=8, volumeUl=12,
                                 flowUlMin=60, aspirateFlowUlMin=120, cycles=2))
        job['steps'].append(dict(id='hold', type='wait', durationSec=2))
        result = self.finish(job)
        self.assertEqual(result['state'], 'completed')
        condition = dict(stepId='infuse-1', phase='conditioning', sourcePort=2, portId=8)
        dose = dict(stepId='infuse-1', phase='delivery', sourcePort=2, portId=1)
        flush = dict(stepId='flush', phase='wash', sourcePort=7, portId=8)
        self.assertEqual(observed, [None, None, condition, condition, dose, dose, flush, flush])
        self.assertEqual(result['lastDispense'], flush)

    def test_failed_discharge_is_never_presented_as_complete(self):
        def fail_on_return(target, rate, driver):
            if target == 0:
                raise OSError('No position acknowledgement')
        self.driver.on_move = fail_on_return
        result = self.finish(priming(), PRIME_ACK)
        self.assertEqual(result['state'], 'fault')
        self.assertIsNone(result['lastDispense'])
        self.assertEqual(result['primeDischargedUl'], 0)
