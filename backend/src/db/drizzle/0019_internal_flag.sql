ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "internal" boolean DEFAULT true NOT NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='contacts' AND column_name='is_me') THEN
    ALTER TABLE "contacts" RENAME COLUMN "is_me" TO "internal";
  END IF;
END $$;
