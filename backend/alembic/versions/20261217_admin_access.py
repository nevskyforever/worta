"""Scoped administrator privileges and recipient-chosen invitation names."""
from alembic import op
import sqlalchemy as sa

revision = 'admin_access'
down_revision = 'admin_totp'
branch_labels = None
depends_on = None

_CREATOR_FK = 'admin_invitations_created_by_id_fkey'


def upgrade() -> None:
    # Existing administrators without an assigned level get minimum privileges.
    # Ownership is pinned to one user UUID by the deployment, never inferred.
    op.add_column('users', sa.Column('admin_level', sa.Integer(), nullable=True))
    op.create_check_constraint('ck_users_admin_level', 'users',
        "admin_level IS NULL OR (role = 'admin' AND admin_level IN (1, 2, 3))")
    op.add_column('admin_invitations', sa.Column('admin_level', sa.Integer(), nullable=True))
    op.create_check_constraint('ck_admin_invitations_level', 'admin_invitations',
        'admin_level IS NULL OR admin_level IN (1, 2, 3)')
    op.add_column('admin_invitations', sa.Column('choose_username', sa.Boolean(),
        nullable=False, server_default=sa.false()))
    op.drop_constraint(_CREATOR_FK, 'admin_invitations', type_='foreignkey')
    op.alter_column('admin_invitations', 'created_by_id', nullable=True)
    op.create_foreign_key(_CREATOR_FK, 'admin_invitations', 'users', ['created_by_id'],
        ['id'], ondelete='SET NULL')


def downgrade() -> None:
    db = op.get_bind()
    if db.scalar(sa.text('SELECT EXISTS(SELECT 1 FROM users WHERE admin_level IS NOT NULL) '
            'OR EXISTS(SELECT 1 FROM admin_invitations WHERE choose_username '
            'OR admin_level IS NOT NULL OR created_by_id IS NULL)')):
        raise RuntimeError('Cannot discard administrator permissions or invitation details.')
    op.drop_constraint(_CREATOR_FK, 'admin_invitations', type_='foreignkey')
    op.alter_column('admin_invitations', 'created_by_id', nullable=False)
    op.create_foreign_key(_CREATOR_FK, 'admin_invitations', 'users', ['created_by_id'], ['id'])
    op.drop_column('admin_invitations', 'choose_username')
    op.drop_constraint('ck_admin_invitations_level', 'admin_invitations', type_='check')
    op.drop_column('admin_invitations', 'admin_level')
    op.drop_constraint('ck_users_admin_level', 'users', type_='check')
    op.drop_column('users', 'admin_level')
