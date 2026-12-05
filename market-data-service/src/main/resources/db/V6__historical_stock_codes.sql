-- Upstream can use a distinct T-prefixed Shanghai code for a historical listing.
-- Keep every formerly valid V1 route and never strip T or recompute an existing bucket.
ALTER TABLE md.instrument_route DROP CONSTRAINT instrument_route_route_symbol_check,
    ADD CONSTRAINT instrument_route_route_symbol_check CHECK (
        route_symbol COLLATE "C" ~ '^([0-9]{6}[.][A-Z]+|T[0-9]{6}[.]SH)$'
    );
