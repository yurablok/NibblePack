--   blob1: map {17: [1000,1.5], [1010,2.25], [1020,-3.75],
--               18: [1000,0.125], [1010,0.25]}  (two series, one second)
--   blob2: map {17: [2000,4.5]}                 (the next second)
--   blob3: map {"II": [1000,1.5]}               (a text data_id key)
--   blob4: map {"a": [1000,1.5]} stamped with version 0  (a Tag::Version root)

SELECT * FROM nibble_unpack(
    decode('295E19F86D887FFF33BF95D0550D980037FBFE4E1889F40DFF7C75BF94DB7FEFFF', 'hex')
) AS u(data_id int4, time_ms int8, value float8);

SELECT * FROM nibble_unpack(ARRAY[
    decode('295E19F86D887FFF33BF95D0550D980037FBFE4E1889F40DFF7C75BF94DB7FEFFF', 'hex'),
    decode('295E1889F2ED8C009F31FF', 'hex')
]) AS u(data_id int4, time_ms int8, value float8);

-- The record columns are adapted to the caller's types.
SELECT * FROM nibble_unpack(
    decode('295E19F86D887FFF33BF95D0550D980037FBFE4E1889F40DFF7C75BF94DB7FEFFF', 'hex')
) AS u(data_id text, time_ms int8, value float4);

-- A text data_id key decodes the same way (one row: II).
SELECT * FROM nibble_unpack(
    decode('2E30494900E19FD0D887FFF33FFF', 'hex')
) AS u(data_id text, time_ms int8, value float8);

-- Integer and text keys share one result set (expect 17 and II).
SELECT * FROM nibble_unpack(ARRAY[
    decode('295E19F86D887FFF33BF95D0550D980037FBFE4E1889F40DFF7C75BF94DB7FEFFF', 'hex'),
    decode('2E30494900E19FD0D887FFF33FFF', 'hex')
]) AS u(data_id text, time_ms int8, value float8);

-- A version-stamped root decodes the same way (one row: "a", 1000, 1.5).
SELECT * FROM nibble_unpack(
    decode('E02E306100E19FD0D887FFF33FFF', 'hex')
) AS u(data_id text, time_ms int8, value float8);
