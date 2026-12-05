import { createHash, randomBytes } from "node:crypto";
import { inTransaction, pool } from "./db.js";

const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export class WorkflowError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function assertTime(value, label) {
  if (typeof value !== "string" || !timePattern.test(value)) {
    throw new WorkflowError(400, `${label} must be a valid time.`);
  }
}

function codeHash(code) {
  return createHash("sha256").update(code.trim().toUpperCase()).digest("hex");
}

async function getSchedule(client, outletId, lock = false) {
  const { rows } = await client.query(
    `WITH clock AS (
       SELECT now() AS instant, (now() AT TIME ZONE 'Asia/Kolkata')::date AS service_date
     )
     SELECT o.id AS outlet_id, o.name AS outlet_name, o.active, c.instant, c.service_date,
            COALESCE(d.closed, false) AS closed,
            COALESCE(d.posting_start, s.posting_start) AS posting_start,
            COALESCE(d.reservation_cutoff, s.reservation_cutoff) AS reservation_cutoff,
            COALESCE(d.latest_pickup, s.latest_pickup) AS latest_pickup,
            COALESCE(d.closing_time, s.closing_time) AS closing_time,
            (c.service_date + COALESCE(d.posting_start, s.posting_start)) AT TIME ZONE 'Asia/Kolkata' AS posting_start_at,
            (c.service_date + COALESCE(d.reservation_cutoff, s.reservation_cutoff)) AT TIME ZONE 'Asia/Kolkata' AS reservation_cutoff_at,
            (c.service_date + COALESCE(d.latest_pickup, s.latest_pickup)) AT TIME ZONE 'Asia/Kolkata' AS latest_pickup_at,
            (c.service_date + COALESCE(d.closing_time, s.closing_time)) AT TIME ZONE 'Asia/Kolkata' AS closing_time_at
     FROM public.outlets o
     JOIN public.outlet_settings s ON s.outlet_id = o.id
     CROSS JOIN clock c
     LEFT JOIN public.outlet_date_overrides d
       ON d.outlet_id = o.id AND d.service_date = c.service_date
     WHERE o.id = $1
     ${lock ? "FOR UPDATE OF o, s" : ""}`,
    [outletId]
  );
  return rows[0] || null;
}

async function expireForListing(client, listingId) {
  const { rows } = await client.query(
    `UPDATE public.reservations
     SET status = 'expired'
     WHERE listing_id = $1 AND status = 'confirmed' AND pickup_deadline <= now()
     RETURNING quantity`,
    [listingId]
  );
  const released = rows.reduce((total, row) => total + row.quantity, 0);
  if (released > 0) {
    await client.query(
      "UPDATE public.food_listings SET available_quantity = available_quantity + $2 WHERE id = $1",
      [listingId, released]
    );
  }
}

export async function expireReservationHolds() {
  return inTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT l.id
       FROM public.food_listings l
       WHERE EXISTS (
         SELECT 1 FROM public.reservations r
         WHERE r.listing_id = l.id AND r.status = 'confirmed' AND r.pickup_deadline <= now()
       )
       ORDER BY l.id
       FOR UPDATE OF l`
    );
    for (const row of rows) await expireForListing(client, row.id);
  });
}

export async function getOutletAdminData() {
  const [outlets, menuItems, coordinators, assignments] = await Promise.all([
    pool.query(
      `SELECT o.id, o.name, o.active, s.posting_start, s.reservation_cutoff,
              s.latest_pickup, s.closing_time
       FROM public.outlets o
       JOIN public.outlet_settings s ON s.outlet_id = o.id
       ORDER BY o.name`
    ),
    pool.query(
      `SELECT id, outlet_id, name, normal_price_paise, food_use_by_time, active
       FROM public.menu_items
       ORDER BY outlet_id, name`
    ),
    pool.query(
      `SELECT id, display_name, email
       FROM public.profiles
       WHERE role = 'coordinator' AND status = 'active'
       ORDER BY display_name`
    ),
    pool.query("SELECT profile_id, outlet_id FROM public.coordinator_outlets")
  ]);
  return {
    outlets: outlets.rows.map((outlet) => ({
      ...outlet,
      menuItems: menuItems.rows.filter((item) => item.outlet_id === outlet.id),
      coordinatorIds: assignments.rows
        .filter((assignment) => assignment.outlet_id === outlet.id)
        .map((assignment) => assignment.profile_id)
    })),
    coordinators: coordinators.rows
  };
}

export async function updateOutletSchedule(outletId, schedule) {
  for (const [field, label] of [
    ["postingStart", "Posting start"],
    ["reservationCutoff", "Reservation cutoff"],
    ["latestPickup", "Latest pickup"],
    ["closingTime", "Closing time"]
  ]) assertTime(schedule[field], label);

  const { rowCount } = await pool.query(
    `UPDATE public.outlet_settings
     SET posting_start = $2::time, reservation_cutoff = $3::time,
         latest_pickup = $4::time, closing_time = $5::time
     WHERE outlet_id = $1`,
    [outletId, schedule.postingStart, schedule.reservationCutoff, schedule.latestPickup, schedule.closingTime]
  );
  if (!rowCount) throw new WorkflowError(404, "Outlet not found.");
}

export async function saveMenuItem(outletId, item) {
  assertTime(item.foodUseByTime, "Food use-by time");
  if (!Number.isSafeInteger(item.normalPricePaise) || item.normalPricePaise <= 0 || item.normalPricePaise > 2_147_483_647) {
    throw new WorkflowError(400, "Enter a valid normal price.");
  }
  try {
    const result = item.id
      ? await pool.query(
        `UPDATE public.menu_items
         SET name = $3, normal_price_paise = $4, food_use_by_time = $5::time, active = $6
         WHERE id = $1 AND outlet_id = $2
         RETURNING id`,
        [item.id, outletId, item.name.trim(), item.normalPricePaise, item.foodUseByTime, item.active]
      )
      : await pool.query(
        `INSERT INTO public.menu_items
           (outlet_id, name, normal_price_paise, food_use_by_time, active)
         VALUES ($1, $2, $3, $4::time, true)
         RETURNING id`,
        [outletId, item.name.trim(), item.normalPricePaise, item.foodUseByTime]
      );
    if (!result.rowCount) throw new WorkflowError(404, "Menu item not found for this outlet.");
    return result.rows[0].id;
  } catch (error) {
    if (error.code === "23505") throw new WorkflowError(409, "That menu item already exists for this outlet.");
    throw error;
  }
}

export async function assignOutletCoordinators(outletId, profileIds) {
  return inTransaction(async (client) => {
    const outlet = await client.query("SELECT 1 FROM public.outlets WHERE id = $1 FOR UPDATE", [outletId]);
    if (!outlet.rowCount) throw new WorkflowError(404, "Outlet not found.");
    const { rows } = await client.query(
      `SELECT id FROM public.profiles
       WHERE id = ANY($1::uuid[]) AND role = 'coordinator' AND status = 'active'
       ORDER BY id`,
      [profileIds]
    );
    if (rows.length !== profileIds.length) throw new WorkflowError(400, "Choose active coordinator accounts only.");
    await client.query("DELETE FROM public.coordinator_outlets WHERE outlet_id = $1", [outletId]);
    if (profileIds.length) {
      await client.query(
        `INSERT INTO public.coordinator_outlets (profile_id, outlet_id)
         SELECT unnest($1::uuid[]), $2`,
        [profileIds, outletId]
      );
    }
  });
}

export async function getCoordinatorOutlets(profileId) {
  await expireReservationHolds();
  const { rows } = await pool.query(
    `WITH clock AS (
       SELECT now() AS instant, (now() AT TIME ZONE 'Asia/Kolkata')::date AS service_date
     )
     SELECT o.id AS outlet_id, o.name AS outlet_name, c.service_date, c.instant,
            COALESCE(d.closed, false) AS closed,
            COALESCE(d.posting_start, s.posting_start) AS posting_start,
            COALESCE(d.reservation_cutoff, s.reservation_cutoff) AS reservation_cutoff,
            COALESCE(d.latest_pickup, s.latest_pickup) AS latest_pickup,
            COALESCE(d.closing_time, s.closing_time) AS closing_time,
            (c.service_date + COALESCE(d.posting_start, s.posting_start)) AT TIME ZONE 'Asia/Kolkata' AS posting_start_at,
            (c.service_date + COALESCE(d.reservation_cutoff, s.reservation_cutoff)) AT TIME ZONE 'Asia/Kolkata' AS reservation_cutoff_at,
            (c.service_date + COALESCE(d.latest_pickup, s.latest_pickup)) AT TIME ZONE 'Asia/Kolkata' AS latest_pickup_at,
            (c.service_date + COALESCE(d.closing_time, s.closing_time)) AT TIME ZONE 'Asia/Kolkata' AS closing_time_at
     FROM public.coordinator_outlets co
     JOIN public.outlets o ON o.id = co.outlet_id AND o.active
     JOIN public.outlet_settings s ON s.outlet_id = o.id
     CROSS JOIN clock c
     LEFT JOIN public.outlet_date_overrides d
       ON d.outlet_id = o.id AND d.service_date = c.service_date
     WHERE co.profile_id = $1
     ORDER BY o.name`,
    [profileId]
  );
  if (!rows.length) return [];
  const ids = rows.map((row) => row.outlet_id);
  const [menuItems, listings] = await Promise.all([
    pool.query(
      `SELECT id, outlet_id, name, normal_price_paise, food_use_by_time
       FROM public.menu_items WHERE outlet_id = ANY($1::uuid[]) AND active
       ORDER BY name`,
      [ids]
    ),
    pool.query(
      `SELECT l.id, l.outlet_id, l.item_name, l.initial_quantity, l.available_quantity,
              l.normal_price_paise, l.markdown_price_paise, l.reservation_cutoff_at,
              l.collect_by, l.food_use_by_at, COALESCE(r.reserved_quantity, 0)::integer AS "reservedQuantity"
       FROM public.food_listings l
       LEFT JOIN LATERAL (
         SELECT sum(quantity) AS reserved_quantity
         FROM public.reservations
         WHERE listing_id = l.id AND status = 'confirmed'
       ) r ON true
       WHERE l.outlet_id = ANY($1::uuid[])
         AND l.service_date = (now() AT TIME ZONE 'Asia/Kolkata')::date
       ORDER BY l.created_at DESC`,
      [ids]
    )
  ]);
  return rows.map((outlet) => ({
    ...outlet,
    menuItems: menuItems.rows.filter((item) => item.outlet_id === outlet.outlet_id),
    listings: listings.rows.filter((listing) => listing.outlet_id === outlet.outlet_id)
  }));
}

export async function getStudentMenu() {
  await expireReservationHolds();
  const { rows } = await pool.query(
    `SELECT l.id, l.outlet_id, o.name AS outlet_name, l.item_name,
            l.initial_quantity, l.available_quantity, l.normal_price_paise,
            COALESCE(l.markdown_price_paise, l.normal_price_paise) AS current_price_paise,
            l.collect_by, l.food_use_by_at
     FROM public.food_listings l
     JOIN public.outlets o ON o.id = l.outlet_id AND o.active
     WHERE l.service_date = (now() AT TIME ZONE 'Asia/Kolkata')::date
       AND l.reservation_cutoff_at > now()
     ORDER BY o.name, l.item_name`
  );
  return rows;
}

export async function postFoodListing({ profileId, outletId, itemId, quantity, collectBy }) {
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2_147_483_647) {
    throw new WorkflowError(400, "Initial quantity must be a whole number greater than zero.");
  }
  assertTime(collectBy, "Collect by");
  return inTransaction(async (client) => {
    const assigned = await client.query(
      "SELECT 1 FROM public.coordinator_outlets WHERE profile_id = $1 AND outlet_id = $2",
      [profileId, outletId]
    );
    if (!assigned.rowCount) throw new WorkflowError(403, "You are not assigned to this outlet.");
    const schedule = await getSchedule(client, outletId, true);
    if (!schedule || !schedule.active) throw new WorkflowError(404, "Outlet not found.");
    if (schedule.closed) throw new WorkflowError(409, "This outlet is closed today.");
    if (schedule.instant < schedule.posting_start_at || schedule.instant >= schedule.reservation_cutoff_at) {
      throw new WorkflowError(409, "Posting is outside this outlet's posting window.");
    }
    const itemResult = await client.query(
      `SELECT id, name, normal_price_paise, food_use_by_time
       FROM public.menu_items
       WHERE id = $1 AND outlet_id = $2 AND active
       FOR SHARE`,
      [itemId, outletId]
    );
    const item = itemResult.rows[0];
    if (!item) throw new WorkflowError(400, "Choose an active menu item for this outlet.");
    const times = await client.query(
      `SELECT ($1::date + $2::time) AT TIME ZONE 'Asia/Kolkata' AS collect_by_at,
              ($1::date + $3::time) AT TIME ZONE 'Asia/Kolkata' AS food_use_by_at`,
      [schedule.service_date, collectBy, item.food_use_by_time]
    );
    const collectByAt = times.rows[0].collect_by_at;
    const foodUseByAt = times.rows[0].food_use_by_at;
    if (
      collectByAt <= schedule.instant ||
      collectByAt <= schedule.reservation_cutoff_at ||
      collectByAt > schedule.latest_pickup_at ||
      collectByAt > foodUseByAt ||
      foodUseByAt <= schedule.instant
    ) {
      throw new WorkflowError(400, "Collect by must be in the future and no later than the outlet pickup and verified food use-by times.");
    }
    try {
      const { rows } = await client.query(
        `INSERT INTO public.food_listings
           (outlet_id, menu_item_id, coordinator_profile_id, service_date, item_name,
            normal_price_paise, initial_quantity, available_quantity,
            reservation_cutoff_at, collect_by, food_use_by_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10)
         RETURNING id`,
        [
          outletId, item.id, profileId, schedule.service_date, item.name,
          item.normal_price_paise, quantity, schedule.reservation_cutoff_at,
          collectByAt, foodUseByAt
        ]
      );
      return rows[0].id;
    } catch (error) {
      if (error.code === "23505") throw new WorkflowError(409, "This menu item has already been posted today.");
      throw error;
    }
  });
}

export async function setListingMarkdown({ profileId, outletId, listingId, pricePaise }) {
  if (!Number.isSafeInteger(pricePaise) || pricePaise < 0 || pricePaise > 2_147_483_647) {
    throw new WorkflowError(400, "Enter a valid markdown price.");
  }
  return inTransaction(async (client) => {
    const listing = await client.query(
      `SELECT l.id, l.normal_price_paise, l.reservation_cutoff_at,
              EXISTS (SELECT 1 FROM public.coordinator_outlets co
                      WHERE co.profile_id = $2 AND co.outlet_id = l.outlet_id) AS assigned
       FROM public.food_listings l
       WHERE l.id = $1 AND l.outlet_id = $3
       FOR UPDATE`,
      [listingId, profileId, outletId]
    );
    const row = listing.rows[0];
    if (!row || !row.assigned) throw new WorkflowError(404, "Listing not found for an assigned outlet.");
    await expireForListing(client, row.id);
    const { rows: stateRows } = await client.query(
      `SELECT normal_price_paise, available_quantity,
              reservation_cutoff_at <= now() AS cutoff_passed
       FROM public.food_listings WHERE id = $1`,
      [row.id]
    );
    const state = stateRows[0];
    if (state.cutoff_passed) throw new WorkflowError(409, "The reservation window has closed.");
    if (state.available_quantity < 1) throw new WorkflowError(409, "There are no unreserved portions to markdown.");
    if (pricePaise >= state.normal_price_paise) throw new WorkflowError(400, "Markdown must be below the normal price.");
    await client.query("UPDATE public.food_listings SET markdown_price_paise = $2 WHERE id = $1", [listingId, pricePaise]);
  });
}

export async function reserveFood({ profileId, listingId, quantity }) {
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 2_147_483_647) {
    throw new WorkflowError(400, "Choose a whole number of portions.");
  }
  const pickupCode = randomBytes(8).toString("hex").toUpperCase();
  const hashedCode = codeHash(pickupCode);
  const receipt = await inTransaction(async (client) => {
    const listingResult = await client.query(
      `SELECT l.*, o.name AS outlet_name
       FROM public.food_listings l
       JOIN public.outlets o ON o.id = l.outlet_id AND o.active
       WHERE l.id = $1
       FOR UPDATE OF l`,
      [listingId]
    );
    const listing = listingResult.rows[0];
    if (!listing) throw new WorkflowError(404, "This menu item is no longer available.");
    await expireForListing(client, listing.id);
    const { rows: stateRows } = await client.query(
      `SELECT available_quantity, normal_price_paise, markdown_price_paise,
              reservation_cutoff_at <= now() AS cutoff_passed
       FROM public.food_listings WHERE id = $1`,
      [listing.id]
    );
    const state = stateRows[0];
    if (state.cutoff_passed) {
      throw new WorkflowError(409, "Reservations have closed.");
    }
    const { rows: profileRows } = await client.query(
      "SELECT 1 FROM public.profiles WHERE id = $1 AND role = 'student_faculty' AND status = 'active'",
      [profileId]
    );
    if (!profileRows.length) throw new WorkflowError(403, "Only active student and faculty accounts can reserve.");
    if (state.available_quantity < quantity) throw new WorkflowError(409, "There are not enough portions available.");
    const pricePaise = state.markdown_price_paise ?? state.normal_price_paise;
    if (!Number.isSafeInteger(pricePaise * quantity)) {
      throw new WorkflowError(400, "The total reservation price is too large.");
    }
    const { rows } = await client.query(
      `INSERT INTO public.reservations
         (listing_id, student_profile_id, quantity, unit_price_paise, pickup_code_hash, pickup_deadline)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [listing.id, profileId, quantity, pricePaise, hashedCode, listing.collect_by]
    );
    await client.query(
      "UPDATE public.food_listings SET available_quantity = available_quantity - $2 WHERE id = $1",
      [listing.id, quantity]
    );
    return {
      reservationId: rows[0].id,
      pickupCode,
      itemName: listing.item_name,
      outletName: listing.outlet_name,
      quantity,
      unitPricePaise: pricePaise,
      totalPricePaise: pricePaise * quantity,
      pickupDeadline: listing.collect_by
    };
  });
  return receipt;
}

export async function cancelReservation({ profileId, reservationId }) {
  return inTransaction(async (client) => {
    const { rows: lookupRows } = await client.query(
      "SELECT listing_id FROM public.reservations WHERE id = $1 AND student_profile_id = $2",
      [reservationId, profileId]
    );
    const listingId = lookupRows[0]?.listing_id;
    if (!listingId) throw new WorkflowError(404, "Reservation not found.");
    await client.query("SELECT id FROM public.food_listings WHERE id = $1 FOR UPDATE", [listingId]);
    await expireForListing(client, listingId);
    const { rows } = await client.query(
      `SELECT id, quantity, status FROM public.reservations
       WHERE id = $1 AND student_profile_id = $2 FOR UPDATE`,
      [reservationId, profileId]
    );
    const reservation = rows[0];
    if (!reservation) throw new WorkflowError(404, "Reservation not found.");
    if (reservation.status === "expired") throw new WorkflowError(409, "This reservation has expired.");
    if (reservation.status !== "confirmed") throw new WorkflowError(409, "This reservation can no longer be cancelled.");
    await client.query("UPDATE public.reservations SET status = 'cancelled' WHERE id = $1", [reservationId]);
    await client.query(
      "UPDATE public.food_listings SET available_quantity = available_quantity + $2 WHERE id = $1",
      [listingId, reservation.quantity]
    );
  });
}

export async function getStudentReservations(profileId) {
  await expireReservationHolds();
  const { rows } = await pool.query(
    `SELECT r.id, r.quantity, r.unit_price_paise, r.status, r.pickup_deadline,
            l.item_name, o.name AS outlet_name
     FROM public.reservations r
     JOIN public.food_listings l ON l.id = r.listing_id
     JOIN public.outlets o ON o.id = l.outlet_id
     WHERE r.student_profile_id = $1
     ORDER BY r.created_at DESC
     LIMIT 50`,
    [profileId]
  );
  return rows;
}

export async function verifyPickup({ coordinatorProfileId, outletId, pickupCode }) {
  const throttleKey = `pickup:${coordinatorProfileId}:${outletId}`;
  const { rows: lockRows } = await pool.query("SELECT public.throttle_locked($1) AS locked", [throttleKey]);
  if (lockRows[0].locked) throw new WorkflowError(429, "Pickup verification is temporarily locked. Try again in 15 minutes.");
  const result = await inTransaction(async (client) => {
    const hash = codeHash(pickupCode);
    const { rows } = await client.query(
      `SELECT r.id, r.listing_id, r.status, r.pickup_deadline
       FROM public.reservations r
       JOIN public.food_listings l ON l.id = r.listing_id AND l.outlet_id = $2
       WHERE r.pickup_code_hash = $1
       FOR UPDATE OF l, r`,
      [hash, outletId]
    );
    const reservation = rows[0];
    if (!reservation) return { error: "Pickup code is not valid for this outlet." };
    const { rows: assignments } = await client.query(
      "SELECT 1 FROM public.coordinator_outlets WHERE profile_id = $1 AND outlet_id = $2",
      [coordinatorProfileId, outletId]
    );
    if (!assignments.length) throw new WorkflowError(403, "You are not assigned to this outlet.");
    await expireForListing(client, reservation.listing_id);
    const { rows: stateRows } = await client.query(
      "SELECT status, pickup_deadline FROM public.reservations WHERE id = $1",
      [reservation.id]
    );
    const state = stateRows[0];
    if (state.status === "expired") return { error: "This reservation has expired." };
    if (state.status !== "confirmed") return { error: "This pickup code has already been used or cancelled." };
    const { rows: updated } = await client.query(
      `UPDATE public.reservations
       SET status = 'collected', pickup_verified_at = now()
       WHERE id = $1 AND status = 'confirmed' AND pickup_deadline > now()
       RETURNING id`,
      [reservation.id]
    );
    if (!updated.length) {
      await expireForListing(client, reservation.listing_id);
      return { error: "This reservation has expired." };
    }
    return { reservationId: reservation.id };
  });
  if (result.error) {
    const { rows } = await pool.query("SELECT public.throttle_hit($1, 5, 900) AS allowed", [throttleKey]);
    if (!rows[0].allowed) throw new WorkflowError(429, "Pickup verification is temporarily locked. Try again in 15 minutes.");
    throw new WorkflowError(400, result.error);
  }
  await pool.query("DELETE FROM public.auth_throttle WHERE throttle_key = $1", [throttleKey]);
  return result.reservationId;
}

export async function getCoordinatorPickups(profileId) {
  await expireReservationHolds();
  const { rows } = await pool.query(
    `SELECT l.id AS listing_id, l.outlet_id, o.name AS outlet_name, l.item_name,
            r.id AS reservation_id, r.quantity, r.status, r.pickup_deadline, p.display_name
     FROM public.coordinator_outlets co
     JOIN public.food_listings l ON l.outlet_id = co.outlet_id
     JOIN public.outlets o ON o.id = l.outlet_id
     JOIN public.reservations r ON r.listing_id = l.id AND r.status = 'confirmed'
     JOIN public.profiles p ON p.id = r.student_profile_id
     WHERE co.profile_id = $1
       AND r.pickup_deadline > now()
     ORDER BY r.pickup_deadline, o.name, l.item_name`,
    [profileId]
  );
  return rows;
}
