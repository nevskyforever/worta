"""Keep a bounded history for distinct active users without recording their work."""
from alembic import op
import sqlalchemy as sa

revision = 'admin_activity'
down_revision = 'admin_access'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'user_activity',
        sa.Column('minute', sa.BigInteger(), primary_key=True),
        sa.Column('user_id', sa.Uuid(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('seen_at', sa.BigInteger(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table('user_activity')
