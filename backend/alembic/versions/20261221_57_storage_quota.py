"""Quota settings only. Usage is derived from existing encrypted data."""
from alembic import op
import sqlalchemy as sa

revision = 'storage_quota'
down_revision = 'work_positions'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('global_limits', sa.Column('storage_quota_bytes', sa.BigInteger(),
                                            nullable=False, server_default=sa.text('26214400')))
    op.create_check_constraint('ck_global_limits_storage_quota', 'global_limits',
                               'storage_quota_bytes BETWEEN 0 AND 9007199254740991')
    op.add_column('user_limit_overrides', sa.Column('storage_quota_bytes_override', sa.BigInteger()))
    op.create_check_constraint('ck_user_limit_overrides_storage_quota', 'user_limit_overrides',
                               'storage_quota_bytes_override BETWEEN 0 AND 9007199254740991')


def downgrade() -> None:
    op.execute('LOCK TABLE global_limits, user_limit_overrides IN ACCESS EXCLUSIVE MODE NOWAIT')
    if op.get_bind().scalar(sa.text("""
        SELECT EXISTS (SELECT 1 FROM global_limits WHERE storage_quota_bytes <> 26214400)
            OR EXISTS (SELECT 1 FROM user_limit_overrides WHERE storage_quota_bytes_override IS NOT NULL)
    """)):
        raise RuntimeError('Downgrade would lose custom storage quotas')
    op.drop_constraint('ck_user_limit_overrides_storage_quota', 'user_limit_overrides')
    op.drop_column('user_limit_overrides', 'storage_quota_bytes_override')
    op.drop_constraint('ck_global_limits_storage_quota', 'global_limits')
    op.drop_column('global_limits', 'storage_quota_bytes')
