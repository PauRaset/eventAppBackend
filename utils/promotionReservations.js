// utils/promotionReservations.js
// Premios reservados de promociones (rewardReserved en UserClubPromotionProgress).
const UserClubPromotionProgress = require("../models/UserClubPromotionProgress");
const { isMinorToday } = require("./eventAge");

/**
 * Tras guardar la fecha de nacimiento de una cuenta que no la tenía: sus premios
 * reservados por 'no_birthdate' se recalculan.
 *  - menor hoy -> siguen reservados, motivo 'minor_no_reward' (se podrán canjear
 *    cuando el club añada premio para menores o cumpla 18)
 *  - adulto    -> siguen marcados como reservados (así se pueden canjear desde
 *    cualquier nivel con levelNumber) y sin motivo: la API ya los da como
 *    canjeables (rewardReserved false, canRedeemReward true)
 * Solo toca niveles sin canjear. Nunca lanza. -> nº de documentos cambiados.
 */
async function recalcReservedRewardsAfterBirthDate(user) {
  try {
    if (!user || !user._id || !user.birthDate) return 0;
    const reason = isMinorToday(user) === true ? "minor_no_reward" : null;
    const match = { rewardReserved: true, rewardReservedReason: "no_birthdate", rewardRedeemed: { $ne: true } };
    const r = await UserClubPromotionProgress.updateMany(
      { user: user._id, levels: { $elemMatch: match } },
      { $set: { "levels.$[l].rewardReservedReason": reason } },
      {
        arrayFilters: [{ "l.rewardReserved": true, "l.rewardReservedReason": "no_birthdate", "l.rewardRedeemed": { $ne: true } }],
      }
    );
    return r.nModified ?? r.modifiedCount ?? 0;
  } catch (e) {
    console.warn("[promotions] recalcReservedRewardsAfterBirthDate failed:", e?.message || e);
    return 0;
  }
}

module.exports = { recalcReservedRewardsAfterBirthDate };
