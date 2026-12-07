"""Portable analysis fallback, verified against committed report artifacts."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from backend import config
from backend.analyze import pipeline


class BundledExampleTests(unittest.TestCase):
    def test_saved_example_has_eight_real_reference_frames(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(config, 'TUTORIAL_DIR', Path(temp)):
            tutorial = pipeline.load_cached('b29eyGD81LQ')
            self.assertEqual(len(tutorial.steps), 8)
            self.assertEqual(tutorial.created_by, 'manual')
            self.assertEqual(tutorial.steps[2].start, 86)
            self.assertNotIn('PLACEHOLDER', tutorial.model_dump_json())
            for step in tutorial.steps:
                self.assertTrue((config.ROOT / step.ref_frames[-1].lstrip('/')).is_file())

    def test_local_analysis_takes_priority_over_bundled_example(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(config, 'TUTORIAL_DIR', Path(temp)):
            original = pipeline.load_cached('b29eyGD81LQ').model_dump()
            original['source']['title'] = 'New local analysis'
            folder = Path(temp) / original['id']
            folder.mkdir()
            (folder / 'tutorial.json').write_text(json.dumps(original))
            self.assertEqual(pipeline.load_cached(original['id']).source.title, 'New local analysis')
            self.assertIsNone(pipeline.load_cached('unknown'))


if __name__ == '__main__':
    unittest.main()
