package migrate

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// ErrNotEmpty is returned by CheckEmpty when a full revert left something
// behind: a recorded version above zero, or an object of the migrations.
var ErrNotEmpty = errors.New("the database is not empty after reverting every migration")

// objectsLeftQuery lists what lives in the schemas the migrations write to,
// except the version table of goose itself (goose_db_version, with its
// sequence, index and row type) and anything an extension owns. The
// migrations only create objects in schema public (none of them creates a
// schema or an extension), but a schema that is neither public nor a system
// schema counts as a leftover too. Roles and grants are not looked at.
const objectsLeftQuery = `
SELECT kind || ' ' || name FROM (
	SELECT CASE c.relkind
	         WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'f' THEN 'table'
	         WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view'
	         WHEN 'c' THEN 'composite type' ELSE 'relation (' || c.relkind::text || ')' END AS kind,
	       n.nspname || '.' || c.relname AS name
	FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = 'public'
	  AND c.relkind IN ('r', 'p', 'f', 'S', 'v', 'm', 'c')
	  AND c.relname NOT IN ('goose_db_version', 'goose_db_version_id_seq')
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
	UNION ALL
	SELECT CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' ELSE 'function' END,
	       n.nspname || '.' || p.proname
	FROM pg_catalog.pg_proc p
	JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
	WHERE n.nspname = 'public'
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
	UNION ALL
	SELECT CASE t.typtype WHEN 'e' THEN 'enum type' WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range type' WHEN 'm' THEN 'multirange type' ELSE 'type' END,
	       n.nspname || '.' || t.typname
	FROM pg_catalog.pg_type t
	JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
	WHERE n.nspname = 'public'
	  AND t.typtype IN ('e', 'd', 'r', 'm')
	  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
	UNION ALL
	SELECT 'schema', n.nspname
	FROM pg_catalog.pg_namespace n
	WHERE n.nspname NOT IN ('public', 'information_schema')
	  AND n.nspname NOT LIKE 'pg\_%'
) AS found
ORDER BY 1`

// objectsLeft returns the objects the migrations would have made that still
// exist, one "kind name" each.
func objectsLeft(ctx context.Context, db *sql.DB) ([]string, error) {
	rows, err := db.QueryContext(ctx, objectsLeftQuery)
	if err != nil {
		return nil, fmt.Errorf("list the objects left: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var left []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, fmt.Errorf("read an object left: %w", err)
		}
		left = append(left, s)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list the objects left: %w", err)
	}
	return left, nil
}
