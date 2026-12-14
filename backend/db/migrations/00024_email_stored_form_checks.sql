-- +goose Up
-- Every stored email is in its stored form (service.StoredEmail): 00023, in
-- Go, put the existing rows in it. These checks refuse what a writer that
-- skipped that form would store. They do not compute the form: Go is the
-- only authority on it, and no check here depends on the database's locale.
--
--   - email IS NFKC NORMALIZED: the compatibility fold, which makes
--     "ｋｉｍ" and "kim", or a composed and a decomposed "é", one address.
--   - No domain label (after the last @) that starts with "xn--": a domain
--     is stored in its Unicode spelling, never in punycode.
--
-- The lower-case checks of 00003, 00005 and 00008 stay.
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.credentials
    ADD CONSTRAINT credentials_email_nfkc CHECK (email IS NFKC NORMALIZED),
    ADD CONSTRAINT credentials_email_unicode_domain CHECK (email !~ '@([^@.]*\.)*xn--[^@]*$');

ALTER TABLE public.invites
    ADD CONSTRAINT invites_email_nfkc CHECK (email IS NFKC NORMALIZED),
    ADD CONSTRAINT invites_email_unicode_domain CHECK (email !~ '@([^@.]*\.)*xn--[^@]*$');

ALTER TABLE public.pending_household_confirmations
    ADD CONSTRAINT pending_household_confirmations_email_nfkc CHECK (email IS NFKC NORMALIZED),
    ADD CONSTRAINT pending_household_confirmations_email_unicode_domain CHECK (email !~ '@([^@.]*\.)*xn--[^@]*$');

SET LOCAL search_path TO DEFAULT;

-- +goose Down
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.pending_household_confirmations
    DROP CONSTRAINT pending_household_confirmations_email_unicode_domain,
    DROP CONSTRAINT pending_household_confirmations_email_nfkc;

ALTER TABLE public.invites
    DROP CONSTRAINT invites_email_unicode_domain,
    DROP CONSTRAINT invites_email_nfkc;

ALTER TABLE public.credentials
    DROP CONSTRAINT credentials_email_unicode_domain,
    DROP CONSTRAINT credentials_email_nfkc;

SET LOCAL search_path TO DEFAULT;
