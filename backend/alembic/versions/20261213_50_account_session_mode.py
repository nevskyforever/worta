"""Restrict workspace sessions to user operations even for administrator accounts."""
import sqlalchemy as sa
from alembic import op

revision = 'account_session_mode'
down_revision = 'project_pause'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('auth_sessions', sa.Column('admin_mode', sa.Boolean(), nullable=False,
                                            server_default=sa.false()))


def downgrade() -> None:
    # Old servers infer admin access solely from the user role. Invalidate those
    # sessions before dropping the distinction so a user token cannot escalate.
    op.execute("""UPDATE auth_sessions SET revoked_at = CURRENT_TIMESTAMP
                  WHERE revoked_at IS NULL AND (admin_mode OR user_id IN
                    (SELECT id FROM users WHERE role = 'admin'))""")
    op.drop_column('auth_sessions', 'admin_mode')
