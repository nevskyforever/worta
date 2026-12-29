"""One revisioned encrypted quick-note inbox per account."""
from alembic import op
import sqlalchemy as sa

revision = 'quick_notes'
down_revision = 'work_positions'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'quick_notes',
        sa.Column('user_id', sa.Uuid(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('revision', sa.Integer(), nullable=False),
        sa.Column('nonce', sa.LargeBinary(), nullable=False),
        sa.Column('ciphertext', sa.LargeBinary(), nullable=False),
        sa.CheckConstraint('revision > 0 AND octet_length(nonce) = 24 '
                           'AND octet_length(ciphertext) BETWEEN 4112 AND 524304 '
                           'AND mod(octet_length(ciphertext) - 16, 4096) = 0',
                           name='ck_quick_notes_envelope'),
    )


def downgrade() -> None:
    # Prevent a concurrent first PUT between the emptiness check and DROP.
    op.execute('LOCK TABLE quick_notes IN ACCESS EXCLUSIVE MODE NOWAIT')
    if op.get_bind().scalar(sa.text('SELECT EXISTS (SELECT 1 FROM quick_notes)')):
        raise RuntimeError('Downgrade would lose encrypted quick notes')
    op.drop_table('quick_notes')
