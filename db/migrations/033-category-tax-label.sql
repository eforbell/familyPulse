-- 033-category-tax-label.sql — let a parent group categories for tax time.
--
-- A free-text label such as Medical or Charitable. Only a parent sets it: Pulse
-- never guesses, and a label says nothing about what is taxable or deductible.
-- Several categories can share one label.

ALTER TABLE categories
ADD COLUMN IF NOT EXISTS tax_label TEXT
  CHECK (char_length(btrim(tax_label)) BETWEEN 1 AND 60);
