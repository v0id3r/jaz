-- +goose Up
-- A child thread belongs to its parent's project. Children created before they
-- inherited it take the project of their nearest ancestor that has one.
WITH RECURSIVE inherited(id, space_id) AS (
  SELECT id, space_id FROM threads WHERE space_id IS NOT NULL
  UNION
  SELECT child.id, inherited.space_id FROM threads child
  JOIN inherited ON child.parent_id = inherited.id
  WHERE child.space_id IS NULL
)
UPDATE threads SET space_id = (SELECT space_id FROM inherited WHERE inherited.id = threads.id)
WHERE space_id IS NULL AND id IN (SELECT id FROM inherited);

-- +goose Down
SELECT 1;
