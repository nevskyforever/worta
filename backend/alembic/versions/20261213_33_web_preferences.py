"""One fixed-size opaque Web preferences record per account."""
from alembic import op
import sqlalchemy as sa

revision = 'web_preferences'
down_revision = 'notification_reads'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'web_preferences',
        sa.Column('user_id', sa.Uuid(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('revision', sa.Integer(), nullable=False),
        sa.Column('nonce', sa.LargeBinary(), nullable=False),
        sa.Column('ciphertext', sa.LargeBinary(), nullable=False),
        sa.CheckConstraint('revision > 0 AND octet_length(nonce) = 24 AND octet_length(ciphertext) = 1040',
                           name='ck_web_preferences_envelope'),
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text('SELECT EXISTS (SELECT 1 FROM web_preferences)')):
        raise RuntimeError('Downgrade would lose encrypted Web preferences')
    op.drop_table('web_preferences')
