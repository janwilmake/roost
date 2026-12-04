-- Roost Team billing, one subscription per circle. A circle is free until trial_ends_at; plan_status mirrors Stripe's
-- subscription status. The circles made before billing get 14 days from the day it shipped.
ALTER TABLE circles ADD COLUMN trial_ends_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE circles ADD COLUMN plan_status TEXT;
ALTER TABLE circles ADD COLUMN plan_interval TEXT;
ALTER TABLE circles ADD COLUMN stripe_customer TEXT;
ALTER TABLE circles ADD COLUMN stripe_subscription TEXT;
UPDATE circles SET trial_ends_at = 1797626604017;
