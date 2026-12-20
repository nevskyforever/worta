"""Server-side emergency administration. It never starts an HTTP server."""
from __future__ import annotations

import argparse
import getpass
from uuid import UUID

from sqlalchemy import create_engine, delete, func, select, text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from .cloud.deleted_blobs import cleanup_deleted_blobs
from .cloud.models import User, UserActivity
from .cloud.pending_cleanup import MAX_BATCH, cleanup_pending
from .cloud.repositories import UserRepository, normalize_username
from .cloud.services import AccountService
from .config import RuntimeConfig


def _create(_args: argparse.Namespace) -> int:
    username = input('Username: ').strip()
    email = input('Email: ').strip()
    password = getpass.getpass('Password: ')
    confirmation = getpass.getpass('Confirm password: ')
    if password != confirmation:
        print('Passwords do not match.')
        return 2
    engine = create_engine(RuntimeConfig.from_env().require_database_url())
    try:
        with Session(engine) as session:
            with session.begin():
                session.execute(text('SELECT pg_advisory_xact_lock(641258)'))
                if session.scalar(select(func.count()).select_from(User).where(User.role == 'admin')):
                    print('An administrator already exists; initial creation is unavailable.')
                    return 2
                AccountService().create_user(session, username=username, email=email, password=password,
                    role='admin', status='active').email_verified = True
        print(f'Created active administrator {username}.')
        return 0
    except ValueError as error:
        print(f'Cannot create administrator: {error}')
        return 2
    except IntegrityError:
        print('Cannot create administrator: username or email already exists.')
        return 2
    finally:
        engine.dispose()


def _find(session: Session, username: str) -> User | None:
    return UserRepository().get_by_normalized_username(session, normalize_username(username))


def _promote(args: argparse.Namespace) -> int:
    engine = create_engine(RuntimeConfig.from_env().require_database_url())
    try:
        with Session(engine) as session:
            user = _find(session, args.username)
            if user is None:
                print('User was not found.')
                return 2
            user.role = 'admin'
            session.commit()
        print(f'Administrator role confirmed for {args.username}.')
        return 0
    finally:
        engine.dispose()


def _restore(args: argparse.Namespace) -> int:
    engine = create_engine(RuntimeConfig.from_env().require_database_url())
    try:
        with Session(engine) as session:
            user = _find(session, args.username)
            if user is None:
                print('User was not found.')
                return 2
            if user.role != 'admin':
                print('Only administrator accounts can be restored.')
                return 2
            user.status = 'active'
            session.commit()
        print(f'Administrator account restored for {args.username}.')
        return 0
    finally:
        engine.dispose()


def _cleanup_pending(args: argparse.Namespace) -> int:
    if not 1 <= args.limit <= MAX_BATCH:
        print(f'Batch size must be between 1 and {MAX_BATCH}.')
        return 2
    try:
        engine = create_engine(RuntimeConfig.from_env().require_database_url(), hide_parameters=True)
        try:
            count = cleanup_pending(engine, apply=args.apply, limit=args.limit)
        finally:
            engine.dispose()
    except (ValueError, RuntimeError, SQLAlchemyError):
        # Never print a connection URL, query parameters, identifiers or addresses.
        print('Pending cleanup failed. Check configuration, permissions, schema and locks before retrying.')
        return 2
    print(f'apply deleted={count}' if args.apply else f'dry-run candidates={count}')
    return 0


def _cleanup_activity(args: argparse.Namespace) -> int:
    """Apply the same retention window even when nobody opts in again."""
    try:
        engine = create_engine(RuntimeConfig.from_env().require_database_url(), hide_parameters=True)
        try:
            with engine.begin() as db:
                if not args.apply:
                    db.execute(text('SET TRANSACTION READ ONLY'))
                db.execute(text('SET LOCAL row_security = off'))
                db.execute(text("SET LOCAL statement_timeout = '30s'"))
                minute = int(db.scalar(select(func.extract('epoch', func.now())))) // 60
                stale = UserActivity.minute < minute - 30 * 1440
                if args.apply:
                    count = db.execute(delete(UserActivity).where(stale)).rowcount
                else:
                    count = db.scalar(select(func.count()).select_from(UserActivity).where(stale))
        finally:
            engine.dispose()
    except (ValueError, RuntimeError, SQLAlchemyError):
        print('Activity cleanup failed. Check configuration, permissions and locks before retrying.')
        return 2
    print(f'apply deleted={count}' if args.apply else f'dry-run candidates={count}')
    return 0


def _cleanup_deleted_blobs(args: argparse.Namespace) -> int:
    try:
        raw_id, = args.user_id
        user_id = UUID(raw_id)
        if str(user_id) != raw_id or not user_id.int:
            raise ValueError('Non-canonical UUID.')
    except ValueError:
        print('Specify exactly one nonzero canonical lowercase user UUID.')
        return 2
    try:
        config = RuntimeConfig.from_env()
        engine = create_engine(config.require_database_url(), hide_parameters=True)
        try:
            count = cleanup_deleted_blobs(engine, config.cloud_blob_dir, user_id, apply=args.apply)
        finally:
            engine.dispose()
    except (ValueError, RuntimeError, OSError, SQLAlchemyError):
        print('Blob cleanup stopped. Verify deletion, primary database, directory, permissions and locks. '
              'After an interrupted apply, preview again before retrying.')
        return 2
    print(f'apply deleted={count}' if args.apply else f'dry-run candidates={count}')
    return 0


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description='Server-side nfprogress administrator management.')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('create').set_defaults(handler=_create)
    cleanup = commands.add_parser('cleanup-pending', allow_abbrev=False,
                                  help='Preview or remove stale, never-activated accounts.')
    cleanup.add_argument('--limit', type=int, default=100, help=f'Batch size, 1–{MAX_BATCH} (default 100).')
    mode = cleanup.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='Preview only (default).')
    mode.add_argument('--apply', action='store_true', help='Delete one verified batch.')
    cleanup.set_defaults(handler=_cleanup_pending)
    activity = commands.add_parser('cleanup-activity', allow_abbrev=False,
                                   help='Preview or remove web activity older than 30 days.')
    mode = activity.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='Preview only (default).')
    mode.add_argument('--apply', action='store_true', help='Remove expired activity records.')
    activity.set_defaults(handler=_cleanup_activity)
    blobs = commands.add_parser('cleanup-deleted-blobs', allow_abbrev=False,
                                help='Inspect files of one confirmed account deletion (offline maintenance).')
    blobs.add_argument('--user-id', required=True, action='append', metavar='UUID',
                       help='One deleted account UUID verified against the deletion log.')
    mode = blobs.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='Preview only (default).')
    mode.add_argument('--apply', action='store_true', help='Remove verified files and the empty account directory.')
    blobs.set_defaults(handler=_cleanup_deleted_blobs)
    for name, handler in (('promote', _promote), ('restore', _restore)):
        command = commands.add_parser(name)
        command.add_argument('username')
        command.set_defaults(handler=handler)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    return args.handler(args)


if __name__ == '__main__':
    raise SystemExit(main())
