"""Safety checks for explicit generated-output cleanup, using disposable repos."""
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/maintenance/clean_generated.py'
spec = importlib.util.spec_from_file_location('clean_generated', SCRIPT)
clean = importlib.util.module_from_spec(spec)
spec.loader.exec_module(clean)


class CleanupSafetyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        (self.root / '.gitignore').write_text('frontend/src-tauri/target/\nfrontend/dist/\n')
        self.target = self.root / 'frontend/src-tauri/target'
        self.target.mkdir(parents=True)
        (self.target / 'object.o').write_bytes(b'generated')

    def track(self, path):
        subprocess.run(['git', '-C', str(self.root), 'add', '-f', path], check=True)

    def test_default_retains_outputs_apply_removes_only_allowlisted(self):
        source = self.root / 'frontend/src-tauri/Cargo.lock'
        source.write_text('lockfile')
        protected = self.root / '__pycache__/engine.cpython-312.pyc'
        protected.parent.mkdir()
        protected.write_bytes(b'protected')
        with patch.object(clean, 'repository_root', return_value=self.root), patch.object(clean, 'worktree_report'), patch.object(sys, 'argv', ['clean_generated.py']):
            self.assertEqual(clean.main(), 0)
        self.assertTrue(self.target.exists())
        with patch.object(clean, 'repository_root', return_value=self.root), patch.object(clean, 'worktree_report'), patch.object(sys, 'argv', ['clean_generated.py', '--apply']):
            self.assertEqual(clean.main(), 0)
        self.assertFalse(self.target.exists())
        self.assertEqual(source.read_text(), 'lockfile')
        self.assertEqual(protected.read_bytes(), b'protected')

    def test_tracked_output_blocks_whole_apply(self):
        dist = self.root / 'frontend/dist'
        dist.mkdir()
        (dist / 'user.txt').write_text('keep')
        self.track('frontend/dist/user.txt')
        with patch.object(clean, 'repository_root', return_value=self.root), patch.object(clean, 'worktree_report'), patch.object(sys, 'argv', ['clean_generated.py', '--apply']):
            self.assertEqual(clean.main(), 1)
        self.assertTrue((self.target / 'object.o').exists())
        self.assertTrue((dist / 'user.txt').exists())

    def test_unignored_output_refused(self):
        (self.root / '.gitignore').write_text('')
        with self.assertRaisesRegex(ValueError, 'not ignored'):
            clean.validate(self.root, 'frontend/src-tauri/target')

    def test_unallowlisted_and_tracked_ancestor_refused(self):
        with self.assertRaisesRegex(ValueError, 'Not allowlisted'):
            clean.validate(self.root, '../outside')
        self.track('frontend/src-tauri/target/object.o')
        with self.assertRaisesRegex(ValueError, 'Tracked content'):
            clean.validate(self.root, 'frontend/src-tauri/target')

    def test_symlinks_escaping_root_and_internal_alias_refused(self):
        with tempfile.TemporaryDirectory() as outside:
            (self.target / 'link').symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, 'Symlink escapes'):
                clean.validate(self.root, 'frontend/src-tauri/target')
            (self.target / 'link').unlink()
            (self.root / 'frontend/dist').symlink_to(self.target, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, 'Symlinked'):
                clean.validate(self.root, 'frontend/dist')

    def test_protected_content_and_nested_git_refused(self):
        for name in ('engine.cpython-312.pyc', '__pycache__', '.git'):
            entry = self.target / name
            entry.write_text('keep')
            with self.assertRaisesRegex(ValueError, 'Protected/nested'):
                clean.validate(self.root, 'frontend/src-tauri/target')
            entry.unlink()

    def test_nested_installer_blocks_entire_apply(self):
        installer = self.root / 'frontend/dist/deep/Release/Worta-SETUP.ExE'
        installer.parent.mkdir(parents=True)
        installer.write_bytes(b'keep')
        with patch.object(clean, 'repository_root', return_value=self.root), patch.object(clean, 'worktree_report'), patch.object(sys, 'argv', ['clean_generated.py', '--apply']):
            self.assertEqual(clean.main(), 1)
        self.assertEqual(installer.read_bytes(), b'keep')
        self.assertTrue((self.target / 'object.o').exists())

    def test_refuses_nested_release_data_document_and_backup_names(self):
        nested = self.target / 'arm/release'
        nested.mkdir(parents=True)
        for name in ('BundLe', 'worta.APP', 'ProFiLes', 'Test_Data', 'My Book.SCRIV', 'Backups'):
            with self.subTest(name=name):
                entry = nested / name
                entry.mkdir()
                with self.assertRaisesRegex(ValueError, 'Protected'):
                    clean.validate(self.root, 'frontend/src-tauri/target')
                entry.rmdir()
        for name in ('a.DmG', 'b.zIp', 'c.MSI', 'd.APP.tar.GZ', 'e.SIG', 'f.APK',
                     'a.Db', 'b.SQLite3-WAL', 'c.SqLiTe-ShM', 'd.db-JOURNAL',
                     'data.PkL', 'Documents.JSON', 'work.DocX', 'work.scrivX', 'a.BAK', 'a.Backup'):
            with self.subTest(name=name):
                entry = nested / name
                entry.touch()
                with self.assertRaisesRegex(ValueError, 'Protected'):
                    clean.validate(self.root, 'frontend/src-tauri/target')
                entry.unlink()

    def test_configured_profile_protected_even_with_arbitrary_name(self):
        profile = self.target / 'tmp/abc'
        profile.mkdir(parents=True)
        with patch.dict(os.environ, {'NFPROGRESS_DATA_DIR': str(profile)}):
            with self.assertRaisesRegex(ValueError, 'NFPROGRESS_DATA_DIR'):
                clean.validate(self.root, 'frontend/src-tauri/target')

    def test_release_workspace_allows_known_dependency_assets_only(self):
        relative = '.tauri-build-workspaces/arm/frontend/node_modules'
        (self.root / '.gitignore').write_text('.tauri-build-workspaces/\n')
        deps = self.root / relative
        for name in ('mammoth/test/test-data/comments.docx', 'mammoth/test/test-data/hello.zip',
                     '@capacitor/cli/assets/android-template.tar.gz', 'css-tree/data/index.js'):
            asset = deps / name
            asset.parent.mkdir(parents=True, exist_ok=True)
            asset.touch()
        self.assertEqual(clean.validate(self.root, relative), deps)
        for name in ('css-tree/data/backup.docx', 'mammoth/test/test-data/book.docx',
                     '@capacitor/cli/assets/backup.tar.gz'):
            with self.subTest(name=name):
                entry = deps / name
                entry.touch()
                with self.assertRaisesRegex(ValueError, 'Protected'):
                    clean.validate(self.root, relative)
                entry.unlink()

    def test_report_lists_local_sizes_without_following_symlinks_or_deleting(self):
        modules = self.root / 'frontend/node_modules'
        modules.mkdir()
        (modules / 'dependency.js').write_bytes(b'dependency')
        other = self.root / 'other'
        (other / 'frontend').mkdir(parents=True)
        (other / 'frontend/node_modules').symlink_to(modules, target_is_directory=True)
        listing = f'worktree {self.root}\n\nworktree {other}\n'
        stdout = io.StringIO()
        with patch.object(clean, 'git', side_effect=[listing, '', 'abc', 'main', '', 'def', '']), patch.object(sys, 'stdout', stdout):
            clean.worktree_report(self.root)
        report = stdout.getvalue()
        self.assertRegex(report, r'frontend/src-tauri/target: allocated=\d+ bytes')
        self.assertRegex(report, r'frontend/node_modules: allocated=\d+ bytes')
        self.assertIn('frontend/src-tauri/target: absent', report)
        self.assertIn('frontend/node_modules: symlinked, skipped', report)
        self.assertTrue((self.target / 'object.o').exists())
        self.assertTrue((modules / 'dependency.js').exists())
        self.assertTrue((other / 'frontend/node_modules').is_symlink())

    def test_size_does_not_follow_links_or_double_count_hardlinks(self):
        os.link(self.target / 'object.o', self.target / 'hardlink.o')
        (self.target / 'symlink.o').symlink_to(self.target / 'object.o')
        self.assertEqual(clean.size(self.target)[0], len(b'generated'))


if __name__ == '__main__':
    unittest.main()
