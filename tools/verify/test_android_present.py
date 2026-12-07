import unittest
from pathlib import Path
from runpy import run_path

cadence = run_path(str(Path(__file__).with_name('android-present.py')))['cadence']
SECOND = 1_000_000_000


class AndroidPresentationTests(unittest.TestCase):
    def test_repeated_tokens_and_frames_outside_the_game_window(self):
        inside = [i * 10_000_000 for i in range(1, 1001)]
        data = [0, *inside, *inside, 11 * SECOND]
        stats = cadence(data, 0, 10 * SECOND)
        self.assertEqual((stats['frames'], stats['fps'], stats['slowestWindowFps']), (1000, 100, 100))

    def test_empty_window_tail_must_not_be_trimmed(self):
        stats = cadence((i * 5_000_000 for i in range(1, 1001)), 0, 10 * SECOND)
        self.assertEqual(stats['fps'], 100)
        self.assertEqual((stats['slowestWindowFps'], stats['slowestWindowStartMs']), (0, 5000))

    def test_slow_interval_crosses_reporting_buckets(self):
        t = list(range(5_000_000, 3 * SECOND + 1, 5_000_000))
        t.extend(range(3 * SECOND + 20_000_000, 8 * SECOND + 1, 20_000_000))
        t.extend(range(8 * SECOND + 5_000_000, 12 * SECOND + 1, 5_000_000))
        stats = cadence(t, 0, 12 * SECOND)
        self.assertGreater(stats['fps'], 90)
        self.assertEqual(stats['slowestWindowFps'], 50)

    def test_missing_frame_evidence_fails(self):
        with self.assertRaises(ValueError):
            cadence([1, 1, 1], 0, 8 * SECOND)
        with self.assertRaises(ValueError):
            cadence([1, 2], 0, SECOND)


if __name__ == '__main__':
    unittest.main()
