-- Default category for a contact: every transfer whose counterparty
-- matches the contact's address (primary or any additional) gets this
-- category auto-assigned via category_assignments. Set at sync time +
-- whenever the user changes the contact's category in Settings.
--
-- ON DELETE SET NULL — if the category itself is deleted, the contact
-- forgets its default but the contact row stays put. ON UPDATE CASCADE
-- is N/A (UUIDs aren't expected to change).

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS category_id uuid
    REFERENCES categories(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_category ON contacts(category_id)
  WHERE category_id IS NOT NULL;
