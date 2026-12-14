/* pg_nibblepack @NIBBLEPACK_EXT_VERSION@ for PostgreSQL @PG_VERSION_SHORT@ */

/* width = the value column count.
 *   { key: [ values ] }  - width+1 columns: key + values
 *   [ values ]           - width columns
 * Any internal array or map unwinds into values.
 * Each width-size group produces a row. Trailing group is NULL-padded.
 * Broken blob: one all-NULL row. */
CREATE FUNCTION nibble_unpack(data bytea, width int4 DEFAULT 2)
RETURNS SETOF record
AS 'MODULE_PATHNAME', 'nibble_unpack_one'
LANGUAGE C IMMUTABLE STRICT@PARALLEL@;

CREATE FUNCTION nibble_unpack(data bytea[], width int4 DEFAULT 2)
RETURNS SETOF record
AS 'MODULE_PATHNAME', 'nibble_unpack_many'
LANGUAGE C IMMUTABLE STRICT@PARALLEL@;
