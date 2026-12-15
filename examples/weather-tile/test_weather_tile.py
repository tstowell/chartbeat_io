"""Offline tests: run weather-tile.py against the made-up responses in test_fixtures/.

  python3 -m unittest test_weather_tile.py
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "weather-tile.py")
FIX = os.path.join(HERE, "test_fixtures")


def run(fixtures=FIX, now="2026-12-14T15:20:00-06:00", extra=()):
    cmd = [sys.executable, "-I", SCRIPT, "--config", os.devnull, "--fixtures", fixtures, "--now", now,
           "--lat", "39.7456", "--lon", "-97.0892", "--timezone", "America/Chicago", *extra]
    return subprocess.run(cmd, capture_output=True, text=True)


class WeatherTile(unittest.TestCase):
    def test_full_tile(self):
        r = run()
        self.assertEqual(r.returncode, 0, r.stderr)
        h = r.stdout
        self.assertIn(">24°<", h)                                   # observation, -4.4 °C
        self.assertIn("Feels 13° · Wind WNW 15 mph", h)
        self.assertIn("Winter Weather Advisory until midnight", h)
        self.assertNotIn("Hazardous Weather Outlook", h)
        self.assertNotIn("Wind Chill Advisory", h)                  # ended this morning
        self.assertIn('Snow showers 70% 1-3"', h)
        self.assertIn("Tue night", h)
        self.assertIn(">4p<", h)                                    # strip starts at the next hour
        self.assertIn("65% mix", h)
        self.assertNotIn("px", h)                                   # em units only

    def test_no_station_or_alerts(self):
        d = tempfile.mkdtemp()
        try:
            for f in os.listdir(FIX):
                if not f.startswith("obs-") and f != "alerts.json":
                    shutil.copy(os.path.join(FIX, f), d)
            r = run(d)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("forecast 3:00 PM Mon", r.stdout)         # big number from the hourly forecast
            self.assertIn("<div></div>", r.stdout)                  # no hazard pill
        finally:
            shutil.rmtree(d)

    def test_nothing_readable_prints_nothing(self):
        d = tempfile.mkdtemp()
        try:
            shutil.copy(os.path.join(FIX, "points.json"), d)
            r = run(d)
            self.assertEqual(r.returncode, 1)
            self.assertEqual(r.stdout, "")
        finally:
            shutil.rmtree(d)

    def test_stale_copy_is_not_shown(self):
        r = run(now="2026-12-17T12:00:00-06:00")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, "")

    def test_needs_a_location(self):
        r = subprocess.run([sys.executable, "-I", SCRIPT, "--config", os.devnull, "--fixtures", FIX],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main()
