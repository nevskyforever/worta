-- Unassigned desktop notes have no project owner or project sync identity.
-- Assignment creates the regular note and consumes this row in one transaction.
CREATE TABLE quick_notes (
    id TEXT NOT NULL PRIMARY KEY CHECK(length(id) = 36),
    content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 16000 AND instr(content, char(0)) = 0),
    created_at TEXT NOT NULL CHECK(length(created_at) = 24)
);

CREATE TRIGGER quick_notes_immutable BEFORE UPDATE ON quick_notes
BEGIN
    SELECT RAISE(ABORT, 'immutable quick note');
END;
