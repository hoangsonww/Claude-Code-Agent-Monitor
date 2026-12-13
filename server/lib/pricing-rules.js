/**
 * @file The provider rate-card reads shared by the main connection and the read-only worker.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const PRICING_SQL = {
  rules: "SELECT * FROM model_pricing ORDER BY display_name ASC",
  gptRules: "SELECT * FROM gpt_model_pricing ORDER BY display_name ASC",
  cursorRules: "SELECT * FROM cursor_model_pricing ORDER BY display_name ASC",
};

/** Every provider's rate card, read on the caller's snapshot. */
function readPricingRules(db) {
  return {
    rules: db.prepare(PRICING_SQL.rules).all(),
    gptRules: db.prepare(PRICING_SQL.gptRules).all(),
    cursorRules: db.prepare(PRICING_SQL.cursorRules).all(),
  };
}

module.exports = { PRICING_SQL, readPricingRules };
