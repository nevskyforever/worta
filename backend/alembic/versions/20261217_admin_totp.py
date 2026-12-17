"""Require a second factor for existing and newly appointed administrators."""
import sqlalchemy as sa
from alembic import op

revision = 'admin_totp'
down_revision = 'merge_sync_game'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'admin_totp',
        sa.Column('user_id', sa.Uuid(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('encrypted_seed', sa.LargeBinary(), nullable=False),
        sa.Column('confirmed_at', sa.DateTime(timezone=True)),
        sa.Column('last_step', sa.BigInteger()),
        sa.Column('challenge_hash', sa.String(64), unique=True),
        sa.Column('purpose', sa.String(64)),
        sa.Column('expires_at', sa.DateTime(timezone=True)),
        sa.Column('failures', sa.Integer(), nullable=False, server_default=sa.text('0')),
        sa.Column('retry_at', sa.DateTime(timezone=True)),
    )
    op.add_column('auth_sessions', sa.Column('totp_verified', sa.Boolean(), nullable=False,
                                            server_default=sa.false()))
    op.execute("""UPDATE auth_sessions SET revoked_at = CURRENT_TIMESTAMP
                  WHERE revoked_at IS NULL AND (admin_mode OR user_id IN
                    (SELECT id FROM users WHERE role = 'admin'))""")


def downgrade() -> None:
    if op.get_bind().scalar(sa.text('SELECT 1 FROM admin_totp WHERE confirmed_at IS NOT NULL LIMIT 1')):
        raise RuntimeError('Cannot discard enrolled administrator authenticators')
    op.drop_column('auth_sessions', 'totp_verified')
    op.drop_table('admin_totp')
