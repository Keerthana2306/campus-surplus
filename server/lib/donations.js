import { inTransaction, pool } from "./db.js";
import { expireReservationHolds, WorkflowError } from "./outlet-workflow.js";

const integerLimit = 2_147_483_647;

export async function getCoordinatorDonationData(profileId) {
  await expireReservationHolds();
  const { rows } = await pool.query(
    `SELECT l.id AS listing_id, l.outlet_id, o.name AS outlet_name, l.item_name,
            l.initial_quantity, l.available_quantity, l.reservation_cutoff_at,
            l.food_use_by_at, now() AS instant,
            d.id AS offer_id, d.portions_offered, d.measured_grams,
            d.status AS offer_status, d.accepted_centre_id, c.name AS centre_name,
            COALESCE(a.handed_over_grams, 0)::integer AS handed_over_grams,
            COALESCE(a.discarded_grams, 0)::integer AS discarded_grams,
            COALESCE(a.disposed_grams, 0)::integer AS disposed_grams,
            COALESCE(d.measured_grams - a.disposed_grams, d.measured_grams, 0)::integer AS remaining_grams,
            (
              l.reservation_cutoff_at <= now()
              AND l.available_quantity > 0
              AND NOT EXISTS (
                SELECT 1 FROM public.donation_offers active_offer
                WHERE active_offer.listing_id = l.id
                  AND active_offer.status IN ('offered', 'accepted')
              )
            ) AS can_offer
     FROM public.coordinator_outlets co
     JOIN public.food_listings l ON l.outlet_id = co.outlet_id
     JOIN public.outlets o ON o.id = l.outlet_id
     LEFT JOIN LATERAL (
       SELECT *
       FROM public.donation_offers
       WHERE listing_id = l.id
       ORDER BY offered_at DESC
       LIMIT 1
     ) d ON true
     LEFT JOIN public.centres c ON c.id = d.accepted_centre_id
     LEFT JOIN LATERAL (
       SELECT sum(quantity_grams) AS disposed_grams,
              sum(quantity_grams) FILTER (WHERE outcome = 'handed_over') AS handed_over_grams,
              sum(quantity_grams) FILTER (WHERE outcome = 'discarded') AS discarded_grams
       FROM public.donation_dispositions
       WHERE offer_id = d.id
     ) a ON true
     WHERE co.profile_id = $1
       AND (l.reservation_cutoff_at <= now() OR d.id IS NOT NULL)
     ORDER BY o.name, l.item_name, l.service_date DESC`,
    [profileId]
  );
  return rows;
}

export async function createDonationOffer({ coordinatorProfileId, outletId, listingId, measuredGrams }) {
  if (!Number.isSafeInteger(measuredGrams) || measuredGrams <= 0 || measuredGrams > integerLimit) {
    throw new WorkflowError(400, "Enter a positive measured weight in whole grams.");
  }
  await expireReservationHolds();
  return inTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT l.id, l.available_quantity, l.reservation_cutoff_at,
              EXISTS (SELECT 1 FROM public.coordinator_outlets co
                      WHERE co.profile_id = $2 AND co.outlet_id = l.outlet_id) AS assigned,
              l.reservation_cutoff_at <= now() AS cutoff_passed
       FROM public.food_listings l
       WHERE l.id = $1 AND l.outlet_id = $3
       FOR UPDATE`,
      [listingId, coordinatorProfileId, outletId]
    );
    const listing = rows[0];
    if (!listing || !listing.assigned) throw new WorkflowError(404, "Listing not found for an assigned outlet.");
    if (!listing.cutoff_passed) throw new WorkflowError(409, "Donation offers open after the reservation cutoff.");
    if (listing.available_quantity < 1) throw new WorkflowError(409, "There are no unreserved portions to offer.");
    const { rows: activeRows } = await client.query(
      "SELECT 1 FROM public.donation_offers WHERE listing_id = $1 AND status IN ('offered', 'accepted') LIMIT 1",
      [listingId]
    );
    if (activeRows.length) throw new WorkflowError(409, "Resolve the current donation offer before creating another offer for this listing.");
    try {
      const { rows: offerRows } = await client.query(
        `INSERT INTO public.donation_offers
           (listing_id, coordinator_profile_id, portions_offered, measured_grams)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [listingId, coordinatorProfileId, listing.available_quantity, measuredGrams]
      );
      await client.query("UPDATE public.food_listings SET available_quantity = 0 WHERE id = $1", [listingId]);
      return offerRows[0].id;
    } catch (error) {
      if (error.code === "23505") throw new WorkflowError(409, "A donation offer already exists for this listing.");
      throw error;
    }
  });
}

async function getApprovedCentre(client, profileId, lock = false) {
  const { rows } = await client.query(
    `SELECT c.id, c.name
     FROM public.centre_users cu
     JOIN public.centres c ON c.id = cu.centre_id AND c.approved
     WHERE cu.profile_id = $1
     ${lock ? "FOR SHARE OF c" : ""}`,
    [profileId]
  );
  return rows[0] || null;
}

export async function getCentreDonationData(profileId) {
  await expireReservationHolds();
  const centre = await getApprovedCentre(pool, profileId);
  if (!centre) throw new WorkflowError(403, "This account is not assigned to an approved Donation Centre.");
  const { rows } = await pool.query(
    `SELECT d.id AS offer_id, d.portions_offered, d.measured_grams,
            d.status, d.accepted_centre_id, l.item_name, l.food_use_by_at,
            o.name AS outlet_name,
            COALESCE(a.disposed_grams, 0)::integer AS disposed_grams,
            (d.measured_grams - COALESCE(a.disposed_grams, 0))::integer AS remaining_grams,
            (SELECT dr.decision FROM public.donation_responses dr
             WHERE dr.offer_id = d.id AND dr.centre_id = $1) AS response_decision,
            EXISTS (
              SELECT 1 FROM public.donation_responses dr
              WHERE dr.offer_id = d.id AND dr.centre_id = $1
            ) AS already_responded
     FROM public.donation_offers d
     JOIN public.food_listings l ON l.id = d.listing_id
     JOIN public.outlets o ON o.id = l.outlet_id
     LEFT JOIN LATERAL (
       SELECT sum(quantity_grams) AS disposed_grams
       FROM public.donation_dispositions WHERE offer_id = d.id
     ) a ON true
     WHERE l.food_use_by_at > now()
       AND d.status <> 'resolved'
       AND (
         (d.status = 'offered' AND d.accepted_centre_id IS NULL)
         OR d.accepted_centre_id = $1
       )
     ORDER BY d.offered_at, o.name, l.item_name`,
    [centre.id]
  );
  return { centre, offers: rows };
}

export async function respondToDonation({ profileId, offerId, decision }) {
  if (!["accepted", "declined"].includes(decision)) throw new WorkflowError(400, "Choose accept or decline.");
  return inTransaction(async (client) => {
    const centre = await getApprovedCentre(client, profileId, true);
    if (!centre) throw new WorkflowError(403, "This account is not assigned to an approved Donation Centre.");
    const { rows } = await client.query(
      `SELECT d.id, d.status, d.measured_grams, d.accepted_centre_id,
              l.food_use_by_at <= now() AS use_by_passed,
              COALESCE(a.disposed_grams, 0)::integer AS disposed_grams
       FROM public.donation_offers d
       JOIN public.food_listings l ON l.id = d.listing_id
       LEFT JOIN LATERAL (
         SELECT sum(quantity_grams) AS disposed_grams
         FROM public.donation_dispositions WHERE offer_id = d.id
       ) a ON true
       WHERE d.id = $1
       FOR UPDATE OF d`,
      [offerId]
    );
    const offer = rows[0];
    if (!offer || offer.status !== "offered" || offer.use_by_passed) {
      throw new WorkflowError(409, "This offer is no longer available to accept or decline.");
    }
    if (offer.measured_grams <= offer.disposed_grams) throw new WorkflowError(409, "This offer has already been resolved.");
    try {
      await client.query(
        `INSERT INTO public.donation_responses (offer_id, centre_id, profile_id, decision)
         VALUES ($1, $2, $3, $4)`,
        [offerId, centre.id, profileId, decision]
      );
    } catch (error) {
      if (error.code === "23505") throw new WorkflowError(409, "This Centre has already responded to this offer.");
      throw error;
    }
    if (decision === "accepted") {
      await client.query(
        `UPDATE public.donation_offers
         SET status = 'accepted', accepted_centre_id = $2, accepted_at = now()
         WHERE id = $1 AND status = 'offered'`,
        [offerId, centre.id]
      );
    }
  });
}

export async function recordDonationDisposition({ coordinatorProfileId, outletId, offerId, outcome, quantityGrams }) {
  if (!["handed_over", "discarded"].includes(outcome)) throw new WorkflowError(400, "Choose a valid donation outcome.");
  if (!Number.isSafeInteger(quantityGrams) || quantityGrams <= 0 || quantityGrams > integerLimit) {
    throw new WorkflowError(400, "Enter a positive actual weight in whole grams.");
  }
  return inTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT d.id, d.status, d.measured_grams, d.accepted_centre_id,
              l.food_use_by_at, l.food_use_by_at <= now() AS use_by_passed,
              EXISTS (SELECT 1 FROM public.coordinator_outlets co
                      WHERE co.profile_id = $2 AND co.outlet_id = l.outlet_id) AS assigned
       FROM public.donation_offers d
       JOIN public.food_listings l ON l.id = d.listing_id
       WHERE d.id = $1 AND l.outlet_id = $3
       FOR UPDATE OF d`,
      [offerId, coordinatorProfileId, outletId]
    );
    const offer = rows[0];
    if (!offer || !offer.assigned) throw new WorkflowError(404, "Donation offer not found for an assigned outlet.");
    if (offer.status === "resolved") throw new WorkflowError(409, "This donation offer is already resolved.");
    if (outcome === "handed_over" && offer.status !== "accepted") {
      throw new WorkflowError(409, "A Donation Centre must accept before a handoff can be recorded.");
    }
    if (outcome === "discarded" && offer.status === "accepted" && !offer.use_by_passed) {
      throw new WorkflowError(409, "The Centre has accepted this offer; record handoff, or record disposal after the verified use-by time.");
    }
    const { rows: totals } = await client.query(
      "SELECT COALESCE(sum(quantity_grams), 0)::integer AS disposed_grams FROM public.donation_dispositions WHERE offer_id = $1",
      [offerId]
    );
    const remaining = offer.measured_grams - totals[0].disposed_grams;
    if (quantityGrams > remaining) throw new WorkflowError(400, "The actual weight cannot exceed the remaining measured amount.");
    await client.query(
      `INSERT INTO public.donation_dispositions
         (offer_id, actor_profile_id, centre_id, outcome, quantity_grams)
       VALUES ($1, $2, $3, $4, $5)`,
      [offerId, coordinatorProfileId, outcome === "handed_over" ? offer.accepted_centre_id : null, outcome, quantityGrams]
    );
    if (quantityGrams === remaining) {
      await client.query(
        "UPDATE public.donation_offers SET status = 'resolved', resolved_at = now() WHERE id = $1",
        [offerId]
      );
    }
  });
}

export async function getAdminActivity() {
  const { rows } = await pool.query(
    `WITH reservation_totals AS (
       SELECT listing_id,
              sum(quantity) FILTER (WHERE status = 'confirmed') AS reserved_portions,
              sum(quantity) FILTER (WHERE status = 'collected') AS collected_portions
       FROM public.reservations
       GROUP BY listing_id
     ),
     disposition_totals AS (
       SELECT offer_id,
              sum(quantity_grams) AS disposed_grams,
              sum(quantity_grams) FILTER (WHERE outcome = 'handed_over') AS handed_over_grams,
              sum(quantity_grams) FILTER (WHERE outcome = 'discarded') AS discarded_grams
       FROM public.donation_dispositions
       GROUP BY offer_id
     ),
     donation_totals AS (
       SELECT d.listing_id,
              sum(d.portions_offered) AS portions_offered,
              sum(COALESCE(dt.handed_over_grams, 0)) AS handed_over_grams,
              sum(COALESCE(dt.discarded_grams, 0)) AS discarded_grams,
              sum(CASE
                    WHEN d.status IN ('offered', 'accepted')
                      THEN d.measured_grams - COALESCE(dt.disposed_grams, 0)
                    ELSE 0
                  END) AS unresolved_grams
       FROM public.donation_offers d
       LEFT JOIN disposition_totals dt ON dt.offer_id = d.id
       GROUP BY d.listing_id
     )
     SELECT o.id AS outlet_id, o.name AS outlet_name, l.item_name,
            sum(l.initial_quantity)::bigint AS posted_portions,
            sum(COALESCE(r.reserved_portions, 0))::bigint AS reserved_portions,
            sum(COALESCE(r.collected_portions, 0))::bigint AS collected_portions,
            sum(COALESCE(d.portions_offered, 0))::bigint AS offered_portions,
            sum(l.available_quantity + COALESCE(r.reserved_portions, 0))::bigint AS unresolved_portions,
            sum(COALESCE(d.handed_over_grams, 0))::bigint AS handed_over_grams,
            sum(COALESCE(d.discarded_grams, 0))::bigint AS discarded_grams,
            sum(COALESCE(d.unresolved_grams, 0))::bigint AS unresolved_grams
     FROM public.food_listings l
     JOIN public.outlets o ON o.id = l.outlet_id
     LEFT JOIN reservation_totals r ON r.listing_id = l.id
     LEFT JOIN donation_totals d ON d.listing_id = l.id
     GROUP BY o.id, o.name, l.item_name
     ORDER BY o.name, l.item_name`
  );
  return rows;
}

export async function getAdminCentres() {
  const { rows } = await pool.query(
    "SELECT id, name, approved, created_at FROM public.centres ORDER BY name"
  );
  return rows;
}

export async function createDonationCentre(name, approved) {
  try {
    const { rows } = await pool.query(
      "INSERT INTO public.centres (name, approved) VALUES ($1, $2) RETURNING id",
      [name.trim(), approved]
    );
    return rows[0].id;
  } catch (error) {
    if (error.code === "23505") throw new WorkflowError(409, "A Donation Centre with this name already exists.");
    throw error;
  }
}

export async function setDonationCentreApproval(centreId, approved) {
  const { rowCount } = await pool.query(
    "UPDATE public.centres SET approved = $2 WHERE id = $1",
    [centreId, approved]
  );
  if (!rowCount) throw new WorkflowError(404, "Donation Centre not found.");
}
