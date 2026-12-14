"""Join the two deployed histories without renumbering either upgrade path."""

revision = 'merge_sync_game'
down_revision = ('game_savings', 'sync_project_lookup')
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
