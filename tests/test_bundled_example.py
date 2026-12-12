"""Portable analysis fallback, verified against committed report artifacts."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from backend import config
from backend.analyze import pipeline


class BundledExampleTests(unittest.TestCase):
    def test_bundled_examples_have_real_reference_frames(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(config, 'TUTORIAL_DIR', Path(temp)):
            for video_id in ('Vlb2udqPx-M', 'Ff52KRmW3SU', 'dV0JzvrYRNM', 'FSijU52XJ7w'):
                tutorial = pipeline.load_cached(video_id)
                self.assertIsNotNone(tutorial, video_id)
                self.assertGreater(len(tutorial.steps), 0)
                self.assertNotIn('PLACEHOLDER', tutorial.model_dump_json())
                starts = [step.start for step in tutorial.steps]
                self.assertEqual(starts, sorted(starts))
                for step in tutorial.steps:
                    self.assertLess(step.start, step.end)
                    self.assertTrue((config.ROOT / step.ref_frames[-1].lstrip('/')).is_file())

    def test_local_analysis_takes_priority_over_bundled_example(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(config, 'TUTORIAL_DIR', Path(temp)):
            original = pipeline.load_cached('Vlb2udqPx-M').model_dump()
            original['source']['title'] = 'New local analysis'
            folder = Path(temp) / original['id']
            folder.mkdir()
            (folder / 'tutorial.json').write_text(json.dumps(original))
            self.assertEqual(pipeline.load_cached(original['id']).source.title, 'New local analysis')
            self.assertIsNone(pipeline.load_cached('unknown'))


if __name__ == '__main__':
    unittest.main()


def test_tricky_steps_on_the_test_videos():
    from backend.analyze import pipeline as P
    marked = {v: [s.index for s in P.load_cached(v).steps if s.tricky] for v in ("Vlb2udqPx-M", "Ff52KRmW3SU")}
    assert marked == {"Vlb2udqPx-M": [4, 5], "Ff52KRmW3SU": [6, 9, 14]}
