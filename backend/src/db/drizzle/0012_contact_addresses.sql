-- One contact ↔ many on-chain addresses. The original `contacts.address`
-- column is kept as the contact's *primary* address (still UNIQUE per
-- user) so existing lookup-by-address code paths keep working without a
-- backfill. Additional addresses for the same contact go into
-- `contact_addresses`.

CREATE TABLE IF NOT EXISTS "contact_addresses" (
  "id"         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "contact_id" uuid NOT NULL REFERENCES "contacts"("id") ON DELETE CASCADE,
  "address"    text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);

-- Uniqueness per contact: a single address can't appear twice under the
-- same contact. Cross-contact uniqueness within a user is enforced at
-- the application layer (routes/contacts.ts) — same as the lookup is
-- already structured against `contacts.address`.
CREATE UNIQUE INDEX IF NOT EXISTS "contact_addresses_contact_address_key"
  ON "contact_addresses" ("contact_id", "address");

-- Hot index for counterparty resolution: given a raw on-chain address,
-- find the contact (if any) without a sequential scan of all contacts.
CREATE INDEX IF NOT EXISTS "idx_contact_addresses_address"
  ON "contact_addresses" ("address");
