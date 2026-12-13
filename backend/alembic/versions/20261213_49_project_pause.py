"""Retain each web device's project pause without removing its registry entry."""
from alembic import op
import sqlalchemy as sa

revision = 'project_pause'
down_revision = 'game_route_token'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('cloud_projects', sa.Column('web_paused_devices', sa.JSON(),
                                              nullable=False, server_default=sa.text("'[]'")))


def downgrade() -> None:
    if op.get_bind().scalar(sa.text('SELECT EXISTS(SELECT 1 FROM cloud_projects WHERE json_array_length(web_paused_devices)>0)')):
        raise RuntimeError('Resume paused web projects before removing pause support')
    op.drop_column('cloud_projects', 'web_paused_devices')
