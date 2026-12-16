import fcntl
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts.maintenance import build_cache

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/maintenance/build_cache.py'


class BuildCacheTests(unittest.TestCase):
    def test_idle_limit_on_failed_command_preserves_active_unmanaged_and_protected_entries(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp).resolve()
            subprocess.run(['git', 'init', '-q', str(repo)], check=True)
            base = repo / 'cache'
            targets = base / 'targets'
            targets.mkdir(parents=True)
            (targets / '.DS_Store').touch()
            (base / 'locks').mkdir()
            for name in ('active', 'protected', 'old', 'unmanaged', 'other.name'):
                path = targets / name
                path.mkdir()
                if name != 'unmanaged':
                    (path / '.worta-cache').touch()
                    os.utime(path / '.worta-cache', (1, 1))
            (targets / 'protected/keep.DMG').touch()
            (targets / 'old/output.o').write_bytes(os.urandom(600_000))
            (targets / 'link').symlink_to(targets / 'old')
            (targets / 'unmanaged/.worta-cache').symlink_to(targets / 'protected/.worta-cache')
            env = dict(os.environ, WORTA_BUILD_CACHE_DIR=str(base), WORTA_CARGO_CACHE_MAX_MB='1',
                       NFPROGRESS_TAURI_TARGET_MAX_MB='2')
            with (base / 'locks/active.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = subprocess.run([
                    sys.executable, SCRIPT, 'run', '--', sys.executable, '-c',
                    'import os, sys; from pathlib import Path; '
                    'target = Path(os.environ["CARGO_TARGET_DIR"]); '
                    '(target / "new.o").write_bytes(os.urandom(600_000)); sys.exit(23)'
                ], env=env, cwd=repo, capture_output=True, text=True)
                self.assertEqual(result.returncode, 23, result.stderr)
                self.assertIn('Removing idle Cargo cache over budget', result.stderr)
                self.assertFalse((targets / 'old').exists())
                self.assertEqual(len(list(targets.glob('*/new.o'))), 1)
                # The same guards must hold for explicit age-based cleanup.
                result = subprocess.run([sys.executable, SCRIPT, 'clean', '--days', '1', '--apply'],
                                        env=env, cwd=repo, capture_output=True, text=True, check=True)
                self.assertIn('ACTIVE', result.stdout)
            for name in ('active', 'protected/keep.DMG', 'other.name', '.DS_Store'):
                self.assertTrue((targets / name).exists())
            self.assertTrue((targets / 'link').is_symlink())
            self.assertTrue((targets / 'unmanaged/.worta-cache').is_symlink())

    def test_external_cache_requires_enrolled_mounted_writable_volume(self):
        volume = '12345678-CAFE-1234-ABCD-123456789012'
        info = dict(VolumeUUID=volume, WritableVolume=True, MountPoint='/Volumes/Files')
        config = subprocess.CompletedProcess([], 0, stdout=volume)
        with patch.dict(os.environ, WORTA_BUILD_CACHE_DIR=''), patch.object(sys, 'platform', 'darwin'), \
                patch.object(subprocess, 'run', return_value=config), \
                patch.object(subprocess, 'check_output') as diskutil, \
                patch.object(Path, 'is_mount', return_value=True) as mounted, \
                patch.object(Path, 'stat', return_value=os.stat('/')), \
                patch.object(Path, 'is_dir', return_value=True), patch.object(os, 'access', return_value=True):
            local = build_cache.root()
            for change in ({'VolumeUUID': 'other'}, {'WritableVolume': False}, {'MountPoint': ''}):
                diskutil.return_value = plistlib.dumps(info | change)
                self.assertEqual(build_cache.cargo_root(), local)
            diskutil.return_value = plistlib.dumps(info)
            self.assertEqual(build_cache.cargo_root(), Path('/Volumes/Files/worta-build-cache'))
            mounted.return_value = False
            self.assertEqual(build_cache.cargo_root(), local)
            diskutil.side_effect = subprocess.CalledProcessError(1, 'diskutil')
            self.assertEqual(build_cache.cargo_root(), local)
            with patch.dict(os.environ, WORTA_BUILD_CACHE_DIR=str(local / 'explicit')):
                self.assertEqual(build_cache.cargo_root(), local / 'explicit')

    def test_two_worktrees_reuse_and_cleanup(self):
        with tempfile.TemporaryDirectory(prefix='worta-cache-test-') as temp:
            base = Path(temp).resolve()
            env = dict(os.environ, HOME=str(base / 'home'),
                       WORTA_BUILD_CACHE_DIR=str(base / 'home/cache'), WORTA_CARGO_CACHE_MAX_MB='4096',
                       NFPROGRESS_TAURI_TARGET_MAX_MB='2048',
                       CARGO_HOME=os.environ.get('CARGO_HOME', str(Path.home()/'.cargo')),
                       RUSTUP_HOME=os.environ.get('RUSTUP_HOME', str(Path.home()/'.rustup')))
            repo = base / 'repo'
            repo.mkdir()
            subprocess.run(['git', 'init', '-q', str(repo)], check=True)
            (repo/'Cargo.toml').write_text('[package]\nname="cache_probe"\nversion="0.1.0"\nedition="2021"\n')
            (repo/'src').mkdir()
            (repo/'src/main.rs').write_text('fn main() { println!("cache intact"); }')
            subprocess.run(['git', '-C', str(repo), 'add', '.'], check=True)
            subprocess.run(['git', '-C', str(repo), '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'], check=True)
            other = base/'other'
            subprocess.run(['git', '-C', str(repo), 'worktree', 'add', '-q', '--detach', str(other)], check=True)
            def run(*args, cwd=repo):
                return subprocess.run([sys.executable, str(SCRIPT), *args], cwd=cwd, env=env, text=True, capture_output=True, check=True)
            reports = [run('report', cwd=tree).stdout.splitlines()[1:3] for tree in (repo, other)]
            self.assertEqual([line.split(' bytes:')[0] for line in reports[0]], [line.split(' bytes:')[0] for line in reports[1]])
            for tree in (repo, other):
                run('run', '--target', 'probe', '--', 'cargo', 'build', '--offline', cwd=tree)
            cached = run('run', '--target', 'probe', '--', 'cargo', 'build', '--offline', '-v', cwd=other)
            self.assertIn('Fresh cache_probe', cached.stderr)
            targets = list((base/'home').rglob('targets/probe-*'))
            self.assertEqual(len(targets), 2)
            import hashlib
            key = 'probe-' + env.get('NFPROGRESS_BUILD_PROFILE', 'development') + '-' + hashlib.sha256(str(other.resolve()).encode()).hexdigest()[:16]
            target = next(p for p in targets if p.name == key)
            self.assertEqual(subprocess.check_output([str(target/'debug/cache_probe')], text=True).strip(), 'cache intact')
            (other/'src/main.rs').write_text('fn main() { println!("other revision"); }')
            run('run', '--target', 'probe', '--', 'cargo', 'build', '--offline', cwd=other)
            self.assertEqual(subprocess.check_output([str(target/'debug/cache_probe')], text=True).strip(), 'other revision')
            run('run', '--target', 'probe', '--', 'cargo', 'build', '--offline', cwd=repo)
            original = next(p for p in targets if p != target)
            self.assertEqual(subprocess.check_output([str(original/'debug/cache_probe')], text=True).strip(), 'cache intact')
            self.assertEqual(subprocess.check_output([str(target/'debug/cache_probe')], text=True).strip(), 'other revision')
            run('run', '--target', 'probe', '--', 'cargo', 'build', '--offline', '--release', cwd=other)
            self.assertTrue((target/'release/cache_probe').is_file())
            report = run('clean', '--days', '1', '--apply')
            self.assertTrue(target.exists())
            os.utime(target/'.worta-cache', (1, 1))
            with (target.parent.parent/('locks/' + key + '.lock')).open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.assertIn('ACTIVE', run('clean', '--days', '1', '--apply').stdout)
                self.assertTrue(target.exists())
            (target/'keep.dmg').write_text('installer fixture')
            with self.assertRaises(subprocess.CalledProcessError):
                run('clean-current', '--target', 'probe', '--apply', cwd=other)
            self.assertTrue((target/'keep.dmg').is_file())
            run('clean', '--days', '1', '--apply')
            self.assertTrue(target.exists())
            (target/'keep.dmg').unlink()
            self.assertIn('CLEANABLE', run('clean', '--days', '1').stdout)
            self.assertTrue(target.exists())
            run('clean', '--days', '1', '--apply')
            self.assertFalse(target.exists())
            self.assertTrue(other.exists())
            self.assertIn('CLEANABLE', run('clean-current', '--target', 'probe').stdout)
            self.assertTrue(original.exists())
            run('clean-current', '--target', 'probe', '--apply')
            self.assertFalse(original.exists())
            env['NFPROGRESS_TAURI_TARGET_MAX_MB'] = '1'
            run('run', '--target', 'probe', '--', sys.executable, '-c',
                'import os; from pathlib import Path; '
                '(Path(os.environ["CARGO_TARGET_DIR"])/"large.o").write_bytes(bytes(2**21))',
                cwd=other)
            self.assertFalse(target.exists())


if __name__ == '__main__':
    unittest.main()
