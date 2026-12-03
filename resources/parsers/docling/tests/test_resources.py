import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_resources import ResourceMissing, verify_resources


class ResourceGateTests(unittest.TestCase):
    def test_bundle_hash_and_tampering(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'weights').write_bytes(b'model')
            manifest = {'pipelines': {'pdf': {'status': 'admitted', 'resources': [
                {'path': 'weights', 'sha256': hashlib.sha256(b'model').hexdigest()}
            ]}}}
            self.assertEqual(verify_resources(root, manifest, 'pdf'), [(root / 'weights').resolve()])
            (root / 'weights').write_bytes(b'tampered')
            with self.assertRaises(ResourceMissing):
                verify_resources(root, manifest, 'pdf')

    def test_missing_unadmitted_and_empty_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            for manifest in [{}, {'pipelines': {'pdf': {'status': 'pending'}}},
                             {'pipelines': {'pdf': {'status': 'admitted', 'resources': []}}}]:
                with self.assertRaises(ResourceMissing):
                    verify_resources(Path(directory), manifest, 'pdf')

    def test_path_traversal_and_symlink_escape(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            root = parent / 'bundle'; root.mkdir()
            outside = parent / 'outside'; outside.write_bytes(b'model')
            (root / 'link').symlink_to(outside)
            for path in ['../outside', str(outside), 'link', 'missing']:
                manifest = {'pipelines': {'pdf': {'status': 'admitted', 'resources': [
                    {'path': path, 'sha256': hashlib.sha256(b'model').hexdigest()}
                ]}}}
                with self.assertRaises(ResourceMissing):
                    verify_resources(root, manifest, 'pdf')


if __name__ == '__main__':
    unittest.main()
