-- What's published and served moved to files (src/files.ts): bundles, a log of versions per component, and
-- one catalog per environment with its components, theme, instructions, workflows and revision.
-- The database keeps accounts and access. Nothing is carried over: publish again.
DROP TABLE deployments;
DROP TABLE versions;
DROP TABLE components;
DROP TABLE workflows;
ALTER TABLE environments DROP COLUMN theme;
ALTER TABLE environments DROP COLUMN instructions;
ALTER TABLE environments DROP COLUMN revision;
ALTER TABLE environments DROP COLUMN built_ins;
