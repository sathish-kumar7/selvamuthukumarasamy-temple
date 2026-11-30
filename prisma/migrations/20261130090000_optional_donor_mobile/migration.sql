-- Donor mobile is optional (walk-in donors may not share a number).
ALTER TABLE "Donor" ALTER COLUMN "mobile" DROP NOT NULL;
