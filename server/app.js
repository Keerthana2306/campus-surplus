import express from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import nunjucks from "nunjucks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { env } from "./lib/env.js";
import { pool } from "./lib/db.js";
import { supabaseAdmin } from "./lib/supabase.js";
import { createStaffAccount, createFirstAdmin, registerStudent, signIn, confirmStudentSignup, confirmPasswordReset, updatePassword } from "./lib/auth.js";
import { ACCESS_COOKIE, REFRESH_COOKIE, clearSessionCookies, setSessionCookies } from "./lib/session.js";
import { attachUser, requireAuth, requireRole, requireOutletAccess, securityMiddleware } from "./middleware/security.js";
import {
  WorkflowError,
  assignOutletCoordinators,
  cancelReservation,
  getCoordinatorOutlets,
  getCoordinatorPickups,
  getOutletAdminData,
  getStudentMenu,
  getStudentReservations,
  postFoodListing,
  reserveFood,
  saveMenuItem,
  setListingMarkdown,
  updateOutletSchedule,
  verifyPickup
} from "./lib/outlet-workflow.js";
import {
  createDonationCentre,
  createDonationOffer,
  getAdminActivity,
  getAdminCentres,
  getCentreDonationData,
  getCoordinatorDonationData,
  recordDonationDisposition,
  respondToDonation,
  setDonationCentreApproval
} from "./lib/donations.js";
import {
  formatKilograms,
  formatLocalDateTime,
  formatMoney,
  formatTime,
  parseKilograms,
  parseRupees
} from "./lib/presentation.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.join(directory, "..", "public");
export const app = express();
app.set("trust proxy", 1);
nunjucks.configure(path.join(directory, "views"), { autoescape: true, express: app, noCache: env.NODE_ENV !== "production" });
app.set("view engine", "njk");
app.set("views", path.join(directory, "views"));
app.use(helmet({
  // Native form POSTs need a browser-supplied Origin for the CSRF check.
  // Send only the origin as the referrer, keeping setup tokens out of it.
  referrerPolicy: { policy: "strict-origin" },
  contentSecurityPolicy: { directives: { "script-src": ["'self'"], "style-src": ["'self'"] } }
}));
app.use(express.urlencoded({ extended: false, limit: "20kb" }));
app.use(express.json({ limit: "20kb" }));
app.use(cookieParser());
app.use(express.static(publicDirectory, { maxAge: env.NODE_ENV === "production" ? "1d" : 0 }));
app.use(securityMiddleware);
app.use(attachUser);

app.get("/", (_req, res) => res.render("home.njk", { title: "Campus Surplus" }));

const signinPages = [
  ["student", "student_faculty", "Student / faculty"],
  ["coordinator", "coordinator", "Coordinator"],
  ["admin", "admin", "Administrator"],
  ["centre", "centre", "Centre partner"]
];
for (const [slug, role, label] of signinPages) {
  app.get(`/signin/${slug}`, (_req, res) => res.render("signin.njk", { title: `Sign in · ${label}`, role, label }));
}

app.post("/signin/:role", async (req, res, next) => {
  try {
    const mapping = { student: "student_faculty", coordinator: "coordinator", admin: "admin", centre: "centre" };
    const expectedRole = mapping[req.params.role];
    if (!expectedRole) return res.status(404).render("errors/404.njk");
    const result = await signIn(req.body.email, req.body.password, expectedRole);
    if (result.error || result.role !== expectedRole) {
      if (result.session) await supabaseAdmin.auth.admin.signOut(result.session.access_token);
      clearSessionCookies(res);
      return res.status(401).render("signin.njk", { title: "Sign in", role: expectedRole, label: req.params.role, error: "Email or password is incorrect." });
    }
    setSessionCookies(res, result.session);
    res.redirect("/dashboard");
  } catch (error) {
    next(error);
  }
});

app.get("/signup", (_req, res) => res.render("signup.njk", { title: "Create student account", enabled: env.AUTH_EMAIL_ENABLED === "true" }));
app.post("/signup", async (req, res, next) => {
  if (env.AUTH_EMAIL_ENABLED !== "true") return res.status(403).render("signup.njk", { title: "Sign up", enabled: false });
  try {
    const password = req.body.password || "";
    if (password.length < 12) {
      return res.status(400).render("signup.njk", { title: "Sign up", enabled: true, error: "Password must be at least 12 characters." });
    }
    const result = await registerStudent(req.body.email, password);
    if (result.error) {
      return res.status(400).render("signup.njk", { title: "Sign up", enabled: true, error: "Unable to create account. Check your email and try again." });
    }
    res.render("signup-pending.njk", { title: "Check your email" });
  } catch (error) {
    next(error);
  }
});

app.get("/auth/confirm", async (req, res, next) => {
  try {
    if (req.query.type === "recovery") {
      const recovery = await confirmPasswordReset(req.query.token_hash, req.query.type);
      if (recovery.error) return res.status(400).render("auth-result.njk", { title: "Link unavailable", message: "This password link is invalid or expired. Request a new one." });
      setSessionCookies(res, recovery.session);
      return res.render("set-password.njk", { title: "Set a new password" });
    }
    const result = await confirmStudentSignup(req.query.token_hash, req.query.type);
    if (result.error) return res.status(400).render("auth-result.njk", { title: "Link unavailable", message: "This confirmation link is invalid or expired. Request a new one." });
    setSessionCookies(res, result.session);
    res.redirect("/dashboard");
  } catch (error) {
    next(error);
  }
});

app.post("/auth/update-password", async (req, res, next) => {
  try {
    await updatePassword(req.cookies[ACCESS_COOKIE], req.cookies[REFRESH_COOKIE], req.body.password);
    clearSessionCookies(res);
    res.render("auth-result.njk", { title: "Password updated", message: "Your password has been updated. You can now sign in." });
  } catch (error) {
    if (error.message === "Password must be at least 12 characters.") {
      return res.status(400).render("set-password.njk", { title: "Set a new password", error: error.message });
    }
    next(error);
  }
});

app.get("/forgot-password", (_req, res) => res.render("forgot-password.njk", { title: "Reset password" }));
app.post("/forgot-password", async (req, res, next) => {
  try {
    const { error } = await supabaseAdmin.auth.resetPasswordForEmail(String(req.body.email || "").trim().toLowerCase(), {
      redirectTo: `${env.PUBLIC_ORIGIN}/auth/confirm`
    });
    if (error) throw error;
    res.render("auth-result.njk", { title: "Check your email", message: "If an account exists for that email, a reset link has been sent." });
  } catch (error) {
    next(error);
  }
});

app.post("/logout", async (req, res, next) => {
  try {
    if (req.cookies[ACCESS_COOKIE]) {
      const { error } = await supabaseAdmin.auth.admin.signOut(req.cookies[ACCESS_COOKIE]);
      if (error) throw error;
    }
    clearSessionCookies(res);
    res.redirect("/");
  } catch (error) {
    next(error);
  }
});

app.get("/dashboard", requireAuth, (req, res) => {
  const routes = {
    student_faculty: { label: "Student / faculty", items: [{ id: "surplus", label: "Browse surplus", href: "/menu" }, { id: "reservations", label: "My reservations", href: "/reservations" }] },
    coordinator: { label: "Coordinator", items: [{ id: "listings", label: "Manage listings", href: "/coordinator/outlets" }, { id: "pickup", label: "Verify pickups", href: "/coordinator/pickups" }, { id: "donations", label: "Donation and closeout", href: "/coordinator/donations" }] },
    admin: { label: "Administrator", items: [{ id: "people", label: "People & access", href: "/admin/users/new" }, { id: "outlets", label: "Outlets", href: "/admin/outlets" }, { id: "centres", label: "Donation Centres", href: "/admin/centres" }, { id: "activity", label: "Activity", href: "/admin/activity" }] },
    centre: { label: "Centre partner", items: [{ id: "donations", label: "Incoming donations", href: "/centre/donations" }] }
  };
  const dashboard = routes[req.profile.role];
  if (!dashboard) return res.status(403).render("errors/403.njk");
  res.render("dashboard.njk", { title: dashboard.label, dashboard });
});
app.get("/dashboard/admin", requireRole("admin"), (_req, res) => res.redirect("/dashboard"));

app.get("/admin/outlets", requireRole("admin"), async (_req, res, next) => {
  try {
    const data = await getOutletAdminData();
    res.render("admin-outlets.njk", {
      title: "Outlet setup",
      ...data,
      outlets: data.outlets.map((outlet) => ({
        ...outlet,
        postingStartText: formatTime(outlet.posting_start),
        reservationCutoffText: formatTime(outlet.reservation_cutoff),
        latestPickupText: formatTime(outlet.latest_pickup),
        closingTimeText: formatTime(outlet.closing_time),
        menuItems: outlet.menuItems.map((item) => ({
          ...item,
          normalPriceText: formatMoney(item.normal_price_paise),
          normalPriceInput: (item.normal_price_paise / 100).toFixed(2),
          foodUseByText: formatTime(item.food_use_by_time)
        }))
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post("/admin/outlets/:outletId/schedule", requireRole("admin"), async (req, res, next) => {
  const input = z.object({
    postingStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    reservationCutoff: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    latestPickup: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    closingTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  }).safeParse(req.body);
  if (
    !input.success ||
    !(input.data.postingStart < input.data.reservationCutoff
      && input.data.reservationCutoff < input.data.latestPickup
      && input.data.latestPickup <= input.data.closingTime)
  ) {
    return res.status(400).render("auth-result.njk", {
      title: "Check outlet times",
      message: "Enter 24-hour IST times in order: posting start, reservation cutoff, latest pickup, and closing."
    });
  }
  try {
    await updateOutletSchedule(req.params.outletId, input.data);
    res.redirect("/admin/outlets");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not update schedule", message: error.message });
    }
    next(error);
  }
});

app.post("/admin/outlets/:outletId/menu", requireRole("admin"), async (req, res, next) => {
  const pricePaise = parseRupees(String(req.body.normalPrice || ""));
  const input = z.object({
    id: z.union([z.string().uuid(), z.literal("")]).optional(),
    name: z.string().trim().min(1).max(100),
    foodUseByTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    active: z.enum(["on"]).optional()
  }).safeParse(req.body);
  if (!input.success || pricePaise === null) {
    return res.status(400).render("auth-result.njk", { title: "Check menu item", message: "Enter an item name, a valid price, and a verified food use-by time." });
  }
  try {
    await saveMenuItem(req.params.outletId, {
      id: input.data.id || null,
      name: input.data.name,
      normalPricePaise: pricePaise,
      foodUseByTime: input.data.foodUseByTime,
      active: input.data.active === "on"
    });
    res.redirect("/admin/outlets");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not save menu item", message: error.message });
    }
    next(error);
  }
});

app.post("/admin/outlets/:outletId/coordinators", requireRole("admin"), async (req, res, next) => {
  const rawIds = req.body.coordinatorIds === undefined ? [] :
    Array.isArray(req.body.coordinatorIds) ? req.body.coordinatorIds : [req.body.coordinatorIds];
  const parsedIds = z.array(z.string().uuid()).safeParse(rawIds);
  if (!parsedIds.success) return res.status(400).render("auth-result.njk", { title: "Check assignments", message: "Choose valid coordinator accounts." });
  try {
    await assignOutletCoordinators(req.params.outletId, [...new Set(parsedIds.data)]);
    res.redirect("/admin/outlets");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not update assignments", message: error.message });
    }
    next(error);
  }
});

app.get("/admin/centres", requireRole("admin"), async (_req, res, next) => {
  try {
    const centres = await getAdminCentres();
    res.render("admin-centres.njk", { title: "Donation Centres", centres });
  } catch (error) {
    next(error);
  }
});

app.post("/admin/centres", requireRole("admin"), async (req, res, next) => {
  const input = z.object({ name: z.string().trim().min(2).max(120), approved: z.enum(["on"]).optional() }).safeParse(req.body);
  if (!input.success) return res.status(400).render("auth-result.njk", { title: "Check Donation Centre", message: "Enter a centre name." });
  try {
    await createDonationCentre(input.data.name, input.data.approved === "on");
    res.redirect("/admin/centres");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not add Donation Centre", message: error.message });
    }
    next(error);
  }
});

app.post("/admin/centres/:centreId/approval", requireRole("admin"), async (req, res, next) => {
  const input = z.object({ approved: z.enum(["true", "false"]) }).safeParse(req.body);
  if (!input.success) return res.status(400).render("auth-result.njk", { title: "Check approval", message: "Choose an approval state." });
  try {
    await setDonationCentreApproval(req.params.centreId, input.data.approved === "true");
    res.redirect("/admin/centres");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not update approval", message: error.message });
    }
    next(error);
  }
});

app.get("/admin/activity", requireRole("admin"), async (_req, res, next) => {
  try {
    const activity = await getAdminActivity();
    res.render("admin-activity.njk", {
      title: "Outlet activity",
      activity: activity.map((row) => ({
        ...row,
        handedOverText: formatKilograms(Number(row.handed_over_grams)),
        discardedText: formatKilograms(Number(row.discarded_grams)),
        unresolvedWeightText: formatKilograms(Number(row.unresolved_grams))
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.get("/coordinator/outlets", requireRole("coordinator"), async (req, res, next) => {
  try {
    const outlets = await getCoordinatorOutlets(req.profile.id);
    res.render("coordinator-outlets.njk", {
      title: "Today's outlet listings",
      outlets: outlets.map((outlet) => ({
        ...outlet,
        canPost: !outlet.closed
          && new Date(outlet.instant) >= new Date(outlet.posting_start_at)
          && new Date(outlet.instant) < new Date(outlet.reservation_cutoff_at),
        postingStartText: formatTime(outlet.posting_start),
        reservationCutoffText: formatTime(outlet.reservation_cutoff),
        latestPickupText: formatTime(outlet.latest_pickup),
        menus: outlet.menuItems.map((item) => ({
          ...item,
          normalPriceText: formatMoney(item.normal_price_paise),
          foodUseByText: formatTime(item.food_use_by_time)
        })),
        listings: outlet.listings.map((listing) => ({
          ...listing,
          currentPriceText: formatMoney(listing.markdown_price_paise ?? listing.normal_price_paise),
          markdownPriceInput: listing.markdown_price_paise == null
            ? ""
            : (listing.markdown_price_paise / 100).toFixed(2),
          canMarkdown: listing.available_quantity > 0
            && new Date(outlet.instant) < new Date(listing.reservation_cutoff_at),
          collectByText: formatLocalDateTime(listing.collect_by),
          foodUseByText: formatLocalDateTime(listing.food_use_by_at)
        }))
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post("/coordinator/outlets/:outletId/listings", requireRole("coordinator"), requireOutletAccess("outletId"), async (req, res, next) => {
  const input = z.object({
    itemId: z.string().uuid(),
    initialQuantity: z.coerce.number().int().positive().safe(),
    collectBy: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  }).safeParse(req.body);
  if (!input.success) return res.status(400).render("auth-result.njk", { title: "Check listing", message: "Choose a menu item, enter a whole quantity, and set a valid collect-by time." });
  try {
    await postFoodListing({
      profileId: req.profile.id,
      outletId: req.params.outletId,
      itemId: input.data.itemId,
      quantity: input.data.initialQuantity,
      collectBy: input.data.collectBy
    });
    res.redirect("/coordinator/outlets");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not post listing", message: error.message });
    }
    next(error);
  }
});

app.post("/coordinator/outlets/:outletId/listings/:listingId/markdown", requireRole("coordinator"), requireOutletAccess("outletId"), async (req, res, next) => {
  const pricePaise = parseRupees(String(req.body.markdownPrice || ""));
  if (pricePaise === null) return res.status(400).render("auth-result.njk", { title: "Check markdown", message: "Enter a valid price in rupees." });
  try {
    await setListingMarkdown({
      profileId: req.profile.id,
      outletId: req.params.outletId,
      listingId: req.params.listingId,
      pricePaise
    });
    res.redirect("/coordinator/outlets");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not update markdown", message: error.message });
    }
    next(error);
  }
});

app.get("/menu", requireRole("student_faculty"), async (_req, res, next) => {
  try {
    const listings = await getStudentMenu();
    res.render("student-menu.njk", {
      title: "Today's surplus menu",
      listings: listings.map((listing) => ({
        ...listing,
        originalPriceText: formatMoney(listing.normal_price_paise),
        currentPriceText: formatMoney(listing.current_price_paise),
        collectByText: formatLocalDateTime(listing.collect_by)
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post("/reservations", requireRole("student_faculty"), async (req, res, next) => {
  const input = z.object({
    listingId: z.string().uuid(),
    quantity: z.coerce.number().int().positive().safe()
  }).safeParse(req.body);
  if (!input.success) return res.status(400).render("auth-result.njk", { title: "Check reservation", message: "Choose a listing and a whole number of portions." });
  try {
    const receipt = await reserveFood({
      profileId: req.profile.id,
      listingId: input.data.listingId,
      quantity: input.data.quantity
    });
    res.render("reservation-receipt.njk", {
      title: "Pickup receipt",
      receipt: {
        ...receipt,
        unitPriceText: formatMoney(receipt.unitPricePaise),
        totalPriceText: formatMoney(receipt.totalPricePaise),
        pickupDeadlineText: formatLocalDateTime(receipt.pickupDeadline)
      }
    });
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not reserve portions", message: error.message });
    }
    next(error);
  }
});

app.get("/reservations", requireRole("student_faculty"), async (req, res, next) => {
  try {
    const reservations = await getStudentReservations(req.profile.id);
    res.render("student-reservations.njk", {
      title: "My reservations",
      reservations: reservations.map((reservation) => ({
        ...reservation,
        unitPriceText: formatMoney(reservation.unit_price_paise),
        pickupDeadlineText: formatLocalDateTime(reservation.pickup_deadline)
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post("/reservations/:reservationId/cancel", requireRole("student_faculty"), async (req, res, next) => {
  try {
    await cancelReservation({ profileId: req.profile.id, reservationId: req.params.reservationId });
    res.redirect("/reservations");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not cancel reservation", message: error.message });
    }
    next(error);
  }
});

app.get("/coordinator/pickups", requireRole("coordinator"), async (req, res, next) => {
  try {
    const reservations = await getCoordinatorPickups(req.profile.id);
    res.render("coordinator-pickups.njk", {
      title: "Verify pickups",
      reservations: reservations.map((reservation) => ({
        ...reservation,
        pickupDeadlineText: formatLocalDateTime(reservation.pickup_deadline)
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post("/coordinator/outlets/:outletId/pickups/verify", requireRole("coordinator"), requireOutletAccess("outletId"), async (req, res, next) => {
  const input = z.object({ pickupCode: z.string().trim().min(1).max(40) }).safeParse(req.body);
  if (!input.success) return res.status(400).render("auth-result.njk", { title: "Check pickup code", message: "Enter the code shown on the student's pickup receipt." });
  try {
    await verifyPickup({
      coordinatorProfileId: req.profile.id,
      outletId: req.params.outletId,
      pickupCode: input.data.pickupCode
    });
    res.render("auth-result.njk", { title: "Pickup verified", message: "This reservation has been collected and its code can no longer be used." });
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Pickup not verified", message: error.message });
    }
    next(error);
  }
});

app.get("/coordinator/donations", requireRole("coordinator"), async (req, res, next) => {
  try {
    const listings = await getCoordinatorDonationData(req.profile.id);
    res.render("coordinator-donations.njk", {
      title: "Donation and closeout",
      listings: listings.map((listing) => ({
        ...listing,
        measuredText: formatKilograms(listing.measured_grams || 0),
        handedOverText: formatKilograms(listing.handed_over_grams),
        discardedText: formatKilograms(listing.discarded_grams),
        remainingText: formatKilograms(listing.remaining_grams),
        remainingKilogramsInput: (listing.remaining_grams / 1000).toFixed(3),
        foodUseByText: formatLocalDateTime(listing.food_use_by_at),
        canHandover: listing.offer_status === "accepted" && listing.remaining_grams > 0,
        canDiscard: listing.remaining_grams > 0 && (
          listing.offer_status === "offered" ||
          (listing.offer_status === "accepted" && new Date(listing.food_use_by_at) <= new Date(listing.instant))
        )
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post("/coordinator/outlets/:outletId/donations", requireRole("coordinator"), requireOutletAccess("outletId"), async (req, res, next) => {
  const measuredGrams = parseKilograms(String(req.body.measuredKilograms || ""));
  const input = z.object({ listingId: z.string().uuid() }).safeParse(req.body);
  if (!input.success || measuredGrams === null) {
    return res.status(400).render("auth-result.njk", { title: "Check donation weight", message: "Choose a listing and enter a positive measured weight in kilograms, to three decimal places." });
  }
  try {
    await createDonationOffer({
      coordinatorProfileId: req.profile.id,
      outletId: req.params.outletId,
      listingId: input.data.listingId,
      measuredGrams
    });
    res.redirect("/coordinator/donations");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not offer food", message: error.message });
    }
    next(error);
  }
});

app.post("/coordinator/outlets/:outletId/donations/:offerId/disposition", requireRole("coordinator"), requireOutletAccess("outletId"), async (req, res, next) => {
  const quantityGrams = parseKilograms(String(req.body.actualKilograms || ""));
  const input = z.object({ outcome: z.enum(["handed_over", "discarded"]) }).safeParse(req.body);
  if (!input.success || quantityGrams === null) {
    return res.status(400).render("auth-result.njk", { title: "Check recorded weight", message: "Enter a positive actual weight in kilograms, to three decimal places." });
  }
  try {
    await recordDonationDisposition({
      coordinatorProfileId: req.profile.id,
      outletId: req.params.outletId,
      offerId: req.params.offerId,
      outcome: input.data.outcome,
      quantityGrams
    });
    res.redirect("/coordinator/donations");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not record outcome", message: error.message });
    }
    next(error);
  }
});

app.get("/centre/donations", requireRole("centre"), async (req, res, next) => {
  try {
    const data = await getCentreDonationData(req.profile.id);
    res.render("centre-donations.njk", {
      title: "Donation offers",
      centre: data.centre,
      offers: data.offers.map((offer) => ({
        ...offer,
        measuredText: formatKilograms(offer.measured_grams),
        remainingText: formatKilograms(offer.remaining_grams),
        remainingKilogramsInput: (offer.remaining_grams / 1000).toFixed(3),
        foodUseByText: formatLocalDateTime(offer.food_use_by_at)
      }))
    });
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("errors/403.njk");
    }
    next(error);
  }
});

app.post("/centre/donations/:offerId/respond", requireRole("centre"), async (req, res, next) => {
  const input = z.object({ decision: z.enum(["accepted", "declined"]) }).safeParse(req.body);
  if (!input.success) return res.status(400).render("auth-result.njk", { title: "Check response", message: "Choose accept or decline." });
  try {
    await respondToDonation({
      profileId: req.profile.id,
      offerId: req.params.offerId,
      decision: input.data.decision
    });
    res.redirect("/centre/donations");
  } catch (error) {
    if (error instanceof WorkflowError) {
      return res.status(error.status).render("auth-result.njk", { title: "Could not respond to offer", message: error.message });
    }
    next(error);
  }
});
app.get("/admin/users/new", requireRole("admin"), async (_req, res, next) => {
  try {
    const [outlets, centres] = await Promise.all([
      pool.query("SELECT id, name FROM public.outlets WHERE active = true ORDER BY name"),
      pool.query("SELECT id, name FROM public.centres WHERE approved = true ORDER BY name")
    ]);
    res.render("provision.njk", {
      title: "Provision an account",
      outlets: outlets.rows,
      centres: centres.rows
    });
  } catch (error) {
    next(error);
  }
});
app.post("/admin/provision", requireRole("admin"), async (req, res, next) => {
  try {
    const input = z.object({
      email: z.string().trim().email().transform((value) => value.toLowerCase()),
      displayName: z.string().trim().min(1).max(100),
      role: z.enum(["coordinator", "admin", "centre"]),
      centreId: z.string().uuid().optional().or(z.literal("")),
      outletIds: z.union([z.string().uuid(), z.array(z.string().uuid())]).optional()
    }).safeParse(req.body);
    if (!input.success) {
      return res.status(400).render("auth-result.njk", { title: "Check account details", message: "Enter a valid email, display name, account type and assignment." });
    }
    const { email, displayName, role, centreId } = input.data;
    const outletIds = Array.isArray(input.data.outletIds) ? input.data.outletIds : input.data.outletIds ? [input.data.outletIds] : [];
    if (role === "coordinator" && outletIds.length === 0) {
      return res.status(400).render("auth-result.njk", { title: "Assignment required", message: "Choose at least one outlet for a coordinator." });
    }
    if (role === "centre" && !centreId) {
      return res.status(400).render("auth-result.njk", { title: "Assignment required", message: "Choose an approved centre." });
    }
    const account = await createStaffAccount({ email, displayName, role, outletIds, centreId: centreId || null });
    const confirmUrl = `${env.PUBLIC_ORIGIN}/auth/confirm?token_hash=${encodeURIComponent(account.hashedToken)}&type=recovery`;
    res.render("provisioned.njk", { title: "Account created", email, confirmUrl });
  } catch (error) {
    next(error);
  }
});

app.get("/setup", async (req, res, next) => {
  try {
    if (req.query.token !== env.SETUP_TOKEN || await hasAdmin()) return res.status(404).render("errors/404.njk");
    res.render("setup.njk", { title: "Initial administrator setup", setupToken: env.SETUP_TOKEN });
  } catch (error) {
    next(error);
  }
});
app.post("/setup", async (req, res, next) => {
  try {
    if (req.body.setupToken !== env.SETUP_TOKEN || await hasAdmin()) return res.status(404).render("errors/404.njk");
    if (String(req.body.password || "").length < 12) {
      return res.status(400).render("setup.njk", { title: "Initial administrator setup", setupToken: env.SETUP_TOKEN, error: "Password must be at least 12 characters." });
    }
    await createFirstAdmin({
      email: req.body.email,
      displayName: req.body.displayName,
      password: req.body.password
    });
    res.render("auth-result.njk", { title: "Administrator created", message: "The administrator account is ready. Sign in with the password you just set." });
  } catch (error) {
    next(error);
  }
});

app.get("/healthz", async (_req, res, next) => {
  try {
    await pool.query("SELECT 1");
    const { rows } = await pool.query("SELECT max(version)::text AS version FROM public.schema_migrations");
    res.json({ status: "ok", database: "ok", migrationVersion: rows[0]?.version || null });
  } catch (error) {
    next(error);
  }
});

async function hasAdmin() {
  const { rows } = await pool.query("SELECT 1 FROM public.profiles WHERE role = 'admin' LIMIT 1");
  return rows.length > 0;
}

app.use((_req, res) => res.status(404).render("errors/404.njk"));
app.use((error, _req, res, _next) => {
  console.error("Request failed", { name: error.name, code: error.code || "UNEXPECTED" });
  res.status(500).render("errors/500.njk");
});
