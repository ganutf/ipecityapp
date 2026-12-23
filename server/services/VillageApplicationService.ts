import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { eq, desc, inArray, and, sql } from "drizzle-orm";
import {
  villageApplications,
  stripeWebhookEvents,
  members,
  type VillageApplication,
  type Member,
} from "@shared/schema";
import { db } from "../db";
import { storage } from "../storage";
import { sendEmailDetailed } from "../lib/email";
import logger from "../logger";

export const VILLAGE_MEMBERSHIP_CENTS = 60000;
export const VILLAGE_BED_DAY_CENTS = 2500;
export const VILLAGE_BED_DAYS = 30;
export const VILLAGE_DAY_PASS_CENTS = 4000;
// Match ipecity-website PR #15: April passes and accommodation stay paused until Village dates are confirmed.
export const isVillageAprilBookingsOpen = () => process.env.VILLAGE_APRIL_BOOKINGS_OPEN === "true";
const VILLAGE_SOCIALS = ["twitter", "linkedin", "instagram", "tiktok", "youtube"] as const;
const STAFF_MEMBER_TYPES = new Set(["admin", "core_team", "org_team"]);

const VILLAGE_FROM = "Ipê City <noreply@updates.ipe.city>";
const VILLAGE_ADMIN_FROM = "Ipê Village <noreply@updates.ipe.city>";
const VILLAGE_REPLY_TO = "jean@ipe.city";
const VILLAGE_ADMIN_EMAIL = "jean.hhansen@gmail.com";

export interface VillageApplicationInput {
  name: string;
  email: string;
  whatsapp: string;
  profiles: string;
  twitter: string | null;
  linkedin: string | null;
  instagram: string | null;
  tiktok: string | null;
  youtube: string | null;
  bio: string;
  workUrl: string;
  workPitch: string;
  city: string;
  country: string;
  discountCode: string | null;
  bedDays: number;
  residency: string | null;
  residencyPitch: string | null;
}

export interface VillageApplicationPatch {
  memberId?: number | null;
  status?: string;
  approvedBedDays?: number | null;
  reviewedAt?: Date | null;
  paidAt?: Date | null;
  stripeSessionId?: string | null;
  peerbaseContactId?: number | null;
}

export interface VillageStore {
  ensureTables(): Promise<void>;
  findActiveApplicationByEmail(email: string): Promise<VillageApplication | undefined>;
  createApplication(id: string, memberId: number | null, data: VillageApplicationInput): Promise<VillageApplication>;
  getApplication(id: string): Promise<VillageApplication | undefined>;
  updateApplication(id: string, patch: VillageApplicationPatch): Promise<VillageApplication | undefined>;
  claimStripeWebhookEvent(eventId: string): Promise<boolean>;
  upsertMemberFromApplication(data: VillageApplicationInput): Promise<Member>;
  updateMemberOnReview(memberId: number, action: "approve" | "reject"): Promise<void>;
  activateMemberOnPayment(params: {
    memberId: number | null;
    email: string;
    name: string;
    paidAt: Date;
  }): Promise<Member | undefined>;
}

let tablesReadyPromise: Promise<void> | null = null;

async function ensureVillageTablesSql(): Promise<void> {
  if (!tablesReadyPromise) {
    tablesReadyPromise = (async () => {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS village_applications (
        id varchar(64) PRIMARY KEY,
        member_id integer REFERENCES members(id) ON DELETE SET NULL,
        name text NOT NULL,
        email text NOT NULL,
        whatsapp text NOT NULL,
        profiles text NOT NULL,
        twitter text,
        linkedin text,
        instagram text,
        tiktok text,
        youtube text,
        bio text NOT NULL,
        work_url text NOT NULL,
        work_pitch text NOT NULL,
        city text NOT NULL,
        country text NOT NULL,
        discount_code text,
        bed_days integer NOT NULL DEFAULT 0,
        residency text,
        residency_pitch text,
        status text NOT NULL DEFAULT 'pending',
        approved_bed_days integer,
        reviewed_at timestamp,
        paid_at timestamp,
        stripe_session_id text,
        peerbase_contact_id integer,
        submitted_at timestamp NOT NULL DEFAULT now()
      )`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_village_applications_email ON village_applications (email)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_village_applications_member_id ON village_applications (member_id)`);
      await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_village_applications_status ON village_applications (status)`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS stripe_webhook_events (
        id text PRIMARY KEY,
        processed_at timestamp NOT NULL DEFAULT now()
      )`);
    })().catch((err) => {
      tablesReadyPromise = null;
      throw err;
    });
  }
  await tablesReadyPromise;
}

export class DbVillageStore implements VillageStore {
  async ensureTables(): Promise<void> {
    await ensureVillageTablesSql();
  }

  async findActiveApplicationByEmail(email: string): Promise<VillageApplication | undefined> {
    await this.ensureTables();
    const [row] = await db
      .select()
      .from(villageApplications)
      .where(and(
        sql`LOWER(${villageApplications.email}) = ${email.trim().toLowerCase()}`,
        inArray(villageApplications.status, ["pending", "approved", "paid"]),
      ))
      .orderBy(desc(villageApplications.submittedAt))
      .limit(1);
    return row;
  }

  async createApplication(id: string, memberId: number | null, data: VillageApplicationInput): Promise<VillageApplication> {
    await this.ensureTables();
    const [row] = await db
      .insert(villageApplications)
      .values({
        id,
        memberId,
        name: data.name,
        email: data.email,
        whatsapp: data.whatsapp,
        profiles: data.profiles,
        twitter: data.twitter,
        linkedin: data.linkedin,
        instagram: data.instagram,
        tiktok: data.tiktok,
        youtube: data.youtube,
        bio: data.bio,
        workUrl: data.workUrl,
        workPitch: data.workPitch,
        city: data.city,
        country: data.country,
        discountCode: data.discountCode,
        bedDays: data.bedDays,
        residency: data.residency,
        residencyPitch: data.residencyPitch,
        status: "pending",
      })
      .returning();
    return row;
  }

  async getApplication(id: string): Promise<VillageApplication | undefined> {
    await this.ensureTables();
    const [row] = await db.select().from(villageApplications).where(eq(villageApplications.id, id));
    return row;
  }

  async updateApplication(id: string, patch: VillageApplicationPatch): Promise<VillageApplication | undefined> {
    await this.ensureTables();
    const values: Partial<typeof villageApplications.$inferInsert> = {};
    if (patch.memberId !== undefined) values.memberId = patch.memberId;
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.approvedBedDays !== undefined) values.approvedBedDays = patch.approvedBedDays;
    if (patch.reviewedAt !== undefined) values.reviewedAt = patch.reviewedAt;
    if (patch.paidAt !== undefined) values.paidAt = patch.paidAt;
    if (patch.stripeSessionId !== undefined) values.stripeSessionId = patch.stripeSessionId;
    if (patch.peerbaseContactId !== undefined) values.peerbaseContactId = patch.peerbaseContactId;
    if (Object.keys(values).length === 0) return this.getApplication(id);
    const [row] = await db.update(villageApplications).set(values).where(eq(villageApplications.id, id)).returning();
    return row;
  }

  async claimStripeWebhookEvent(eventId: string): Promise<boolean> {
    await this.ensureTables();
    const inserted = await db
      .insert(stripeWebhookEvents)
      .values({ id: eventId })
      .onConflictDoNothing()
      .returning({ id: stripeWebhookEvents.id });
    return inserted.length > 0;
  }

  async upsertMemberFromApplication(data: VillageApplicationInput): Promise<Member> {
    const existing = await storage.getMemberByEmail(data.email);
    const displayName = data.name.slice(0, 100);
    const twitter = data.twitter ? data.twitter.slice(0, 100) : null;
    const linkedin = data.linkedin ? data.linkedin.slice(0, 100) : null;
    const instagram = data.instagram ? data.instagram.slice(0, 100) : null;

    if (existing) {
      const updates: Partial<typeof members.$inferInsert> = {};
      if (!existing.displayName) updates.displayName = displayName;
      if (!existing.bio) updates.bio = data.bio;
      if (!existing.twitter && twitter) updates.twitter = twitter;
      if (!existing.linkedin && linkedin) updates.linkedin = linkedin;
      if (!existing.instagram && instagram) updates.instagram = instagram;
      if (existing.status === "pending_id_verification" || existing.status === "denied_application") {
        updates.status = "pending_application_review";
      }
      if (Object.keys(updates).length === 0) return existing;
      return storage.updateMember(existing.id, updates);
    }

    return storage.createMember({
      email: data.email,
      displayName,
      bio: data.bio,
      twitter,
      linkedin,
      instagram,
      status: "pending_application_review",
      memberType: "pending",
      emailVerified: false,
      passportVerified: false,
    });
  }

  async updateMemberOnReview(memberId: number, action: "approve" | "reject"): Promise<void> {
    const existing = await storage.getMember(memberId);
    if (!existing) return;
    if (existing.status === "active_member") return;
    if (action === "approve") {
      await storage.updateMember(memberId, { status: "approved_application" });
    } else if (existing.status === "pending_application_review" || existing.status === "pending_id_verification") {
      await storage.updateMember(memberId, { status: "denied_application" });
    }
  }

  async activateMemberOnPayment(params: {
    memberId: number | null;
    email: string;
    name: string;
    paidAt: Date;
  }): Promise<Member | undefined> {
    let existing = params.memberId ? await storage.getMember(params.memberId) : undefined;
    if (!existing && params.email) {
      existing = await storage.getMemberByEmail(params.email);
    }

    const expiresAt = new Date(params.paidAt.getTime());
    expiresAt.setFullYear(expiresAt.getFullYear() + 1);

    if (existing) {
      const nextMemberType = STAFF_MEMBER_TYPES.has(existing.memberType) ? existing.memberType : "architect";
      const nextStatus = existing.status === "active_member" ? "active_member" : "approved_application";
      return storage.updateMember(existing.id, {
        memberType: nextMemberType,
        status: nextStatus,
        emailVerified: true,
        membershipExpiresAt: expiresAt,
      });
    }

    if (!params.email) return undefined;
    return storage.createMember({
      email: params.email,
      displayName: params.name.slice(0, 100),
      status: "approved_application",
      memberType: "architect",
      emailVerified: true,
      passportVerified: false,
      membershipExpiresAt: expiresAt,
    });
  }
}

export function villageText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function villageDayPassDates(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const valid = value.filter((date): date is string => typeof date === "string" && /^2027-04-(0[1-9]|[12]\d|30)$/.test(date));
  return Array.from(new Set(valid)).sort();
}

export function villageDateLabel(date: string): string {
  return `April ${Number(date.slice(8))}`;
}

export function parseVillageApplication(body: any): { data?: VillageApplicationInput; error?: string } {
  const profiles = Array.isArray(body?.profiles)
    ? body.profiles.map((profile: unknown) => villageText(profile, 40)).filter(Boolean).slice(0, 20).join(", ")
    : villageText(body?.profiles, 400);
  const data: VillageApplicationInput = {
    name: villageText(body?.name, 120),
    email: villageText(body?.email, 200).toLowerCase(),
    whatsapp: villageText(body?.whatsapp, 40),
    profiles,
    twitter: villageText(body?.twitter, 200) || null,
    linkedin: villageText(body?.linkedin, 200) || null,
    instagram: villageText(body?.instagram, 200) || null,
    tiktok: villageText(body?.tiktok, 200) || null,
    youtube: villageText(body?.youtube, 200) || null,
    bio: villageText(body?.bio, 300),
    workUrl: villageText(body?.workUrl, 300),
    workPitch: villageText(body?.workPitch, 280),
    city: villageText(body?.city, 120),
    country: villageText(body?.country, 120),
    discountCode: villageText(body?.discountCode, 60) || null,
    bedDays: body?.accommodation === true ? VILLAGE_BED_DAYS : 0,
    residency: villageText(body?.residency, 60) || null,
    residencyPitch: villageText(body?.residencyPitch, 600) || null,
  };
  if (!data.name) return { error: "Full name is required." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) return { error: "A valid email is required." };
  if (data.whatsapp.replace(/\D/g, "").length < 8) return { error: "A WhatsApp number is required." };
  if (!data.profiles) return { error: "Choose at least one profile." };
  if (!VILLAGE_SOCIALS.some((key) => data[key])) return { error: "Add at least one social media profile." };
  if (!data.bio) return { error: "A short bio is required." };
  if (!data.workUrl) return { error: "A link to your best work is required." };
  if (!data.workPitch) return { error: "Explain your work in one tweet." };
  if (!data.city || !data.country) return { error: "City and country are required." };
  if (data.residency && !data.residencyPitch) return { error: "Tell us why we should select you for a residency." };
  if (!data.residency) data.residencyPitch = null;
  return { data };
}

export function verifySyncSecret(authHeader: string | undefined, secret = process.env.PEERBASE_SYNC_SECRET): boolean {
  if (!secret || !authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = Buffer.from(authHeader.slice(7), "utf8");
  const expected = Buffer.from(secret, "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function verifyStripeSignature(
  rawBody: Buffer | string | undefined,
  signatureHeader: string | undefined,
  secret = process.env.STRIPE_WEBHOOK_SECRET,
): boolean {
  if (!rawBody || !signatureHeader || !secret) return false;
  const payload = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  if (!payload) return false;
  const parts = signatureHeader.split(",").map((part) => part.trim().split("=", 2));
  const timestamp = parts.find(([key]) => key === "t")?.[1];
  const signatures = parts.filter(([key]) => key === "v1").map(([, val]) => val).filter(Boolean);
  if (!timestamp || signatures.length === 0) return false;
  const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > 300) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
  });
}

function escapeHtml(value: string | null): string {
  if (!value) return "—";
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\n/g, "<br>");
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || "there";
}

function emailLayout(paragraphs: string[]): string {
  return `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.55;color:#1a1a1a;max-width:580px;">${paragraphs
    .map((p) => `<p style="margin:0 0 14px;">${p}</p>`)
    .join("")}</div>`;
}

export function publicSiteOrigin(): string {
  return (process.env.PUBLIC_SITE_URL || "https://www.ipe.city").replace(/\/+$/, "");
}

export function platformOrigin(): string {
  return (process.env.FRONTEND_URL || "https://app.ipe.city").replace(/\/+$/, "");
}

export type VillageCheckoutOptions = {
  product: "membership" | "daypass";
  origin: string;
  applicationId?: string;
  email?: string;
  discountCode?: string | null;
  accommodation?: boolean;
  dates?: string[];
};

export async function createVillageCheckout(options: VillageCheckoutOptions): Promise<string | null> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" };

  let promotionCodeId: string | null = null;
  if (options.discountCode) {
    const lookup = await fetch(`https://api.stripe.com/v1/promotion_codes?active=true&limit=1&code=${encodeURIComponent(options.discountCode)}`, { headers });
    if (lookup.ok) promotionCodeId = ((await lookup.json()) as { data?: { id: string }[] }).data?.[0]?.id ?? null;
  }

  const membership = options.product === "membership";
  const body = new URLSearchParams({
    mode: "payment",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(membership ? VILLAGE_MEMBERSHIP_CENTS : VILLAGE_DAY_PASS_CENTS),
    "line_items[0][price_data][product_data][name]": membership
      ? "Ipê Architect membership, 12 months · includes Ipê Village 2027"
      : "Ipê Village 2027 · Day pass",
    "metadata[product]": options.product,
    success_url: `${options.origin}/village2027?checkout=success&pass=${options.product}#apply`,
    cancel_url: `${options.origin}/village2027?checkout=cancelled&pass=${options.product}#apply`,
  });
  if (options.email) body.set("customer_email", options.email);
  if (options.applicationId) body.set("client_reference_id", options.applicationId);
  if (membership && options.accommodation) {
    body.set("line_items[1][quantity]", "1");
    body.set("line_items[1][price_data][currency]", "usd");
    body.set("line_items[1][price_data][unit_amount]", String(VILLAGE_BED_DAY_CENTS * VILLAGE_BED_DAYS));
    body.set(
      "line_items[1][price_data][product_data][name]",
      `Accommodation during Ipê Village, April 1 to 30: shared room in an Airbnb with other members (${VILLAGE_BED_DAYS} days x USD ${VILLAGE_BED_DAY_CENTS / 100})`,
    );
    body.set("metadata[accommodation]", "shared airbnb room, April 1 to 30");
  }
  if (!membership) {
    const dates = options.dates ?? [];
    body.set("line_items[0][quantity]", String(dates.length));
    body.set("line_items[0][price_data][product_data][description]", `Dates: ${dates.map(villageDateLabel).join(", ")}`);
    body.set("metadata[dates]", dates.join(","));
  }
  if (promotionCodeId) body.set("discounts[0][promotion_code]", promotionCodeId);
  else body.set("allow_promotion_codes", "true");

  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", { method: "POST", headers, body });
  if (!response.ok) {
    logger.error("[village-checkout] Stripe error", { status: response.status, body: await response.text() });
    return null;
  }
  return ((await response.json()) as { url?: string }).url ?? null;
}

async function syncVillageToPeerbase(payload: Record<string, unknown>): Promise<{ contactId?: number } | null> {
  const baseUrl = process.env.PEERBASE_CRM_URL?.replace(/\/+$/, "");
  const secret = process.env.PEERBASE_SYNC_SECRET;
  if (!baseUrl || !secret) return null;
  try {
    const response = await fetch(`${baseUrl}/api/integrations/village-applications`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const body = (await response.json().catch(() => ({}))) as { contactId?: number; error?: string };
    if (!response.ok) {
      logger.error("[peerbase-sync] Peerbase rejected sync", { status: response.status, body });
      return null;
    }
    return body;
  } catch (err) {
    logger.error("[peerbase-sync] Failed to reach Peerbase", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

export class VillageApplicationService {
  constructor(private readonly store: VillageStore = new DbVillageStore()) {}

  async submitApplication(rawBody: any): Promise<{ status: number; body: Record<string, unknown> }> {
    if (villageText(rawBody?.company, 200)) {
      return { status: 200, body: { success: true } };
    }

    if (!isVillageAprilBookingsOpen() && rawBody?.accommodation === true) {
      return { status: 409, body: { error: "Village accommodation is paused. Refresh this page to apply without it." } };
    }

    const { data, error } = parseVillageApplication(rawBody);
    if (!data) return { status: 400, body: { error } };

    const existing = await this.store.findActiveApplicationByEmail(data.email);
    if (existing) {
      const message = existing.status === "paid"
        ? "You already have an active Ipê Architect membership with this email. Write to jean@ipe.city if you need help."
        : "We already have an application on file for this email. Write to jean@ipe.city if you need to update anything.";
      return { status: 409, body: { error: message } };
    }

    const member = await this.store.upsertMemberFromApplication(data);
    const id = randomUUID();
    await this.store.createApplication(id, member.id, data);

    const origin = publicSiteOrigin();
    const payLink = `${origin}/api/village-pay?id=${encodeURIComponent(id)}&bed=${data.bedDays ? 1 : 0}`;

    const peerbaseResult = await syncVillageToPeerbase({
      event: "submitted",
      applicationId: id,
      memberId: member.id,
      ...data,
      payLink,
      submittedAt: new Date().toISOString(),
    });
    if (peerbaseResult?.contactId) {
      await this.store.updateApplication(id, { peerbaseContactId: peerbaseResult.contactId }).catch((err) =>
        logger.warn("[village-apply] Could not save peerbaseContactId", { err }),
      );
    }

    await Promise.all([
      this.sendApplicantConfirmationEmail(data),
      this.sendAdminApplicationEmail(data, id, payLink, peerbaseResult?.contactId),
    ]);

    return { status: 200, body: { success: true } };
  }

  async reviewApplication(rawBody: any): Promise<{ status: number; body: Record<string, unknown> }> {
    const applicationId = villageText(rawBody?.applicationId, 64);
    const action = rawBody?.action;
    if (!/^[0-9a-f-]{36}$/i.test(applicationId)) {
      return { status: 400, body: { error: "Valid applicationId is required." } };
    }
    if (action !== "approve" && action !== "reject") {
      return { status: 400, body: { error: "action must be 'approve' or 'reject'." } };
    }

    const application = await this.store.getApplication(applicationId);
    if (!application) return { status: 404, body: { error: "Application not found." } };
    if (application.status === "paid") {
      return { status: 409, body: { error: "This application is already paid." } };
    }

    const sendEmailFlag = rawBody?.sendEmail !== false;
    const origin = publicSiteOrigin();

    if (action === "approve") {
      const accommodation = typeof rawBody?.accommodation === "boolean"
        ? rawBody.accommodation
        : (application.approvedBedDays !== null ? application.approvedBedDays > 0 : application.bedDays > 0);
      if (!isVillageAprilBookingsOpen() && accommodation) {
        return {
          status: 409,
          body: { error: "Village accommodation is paused until the Village dates are confirmed. Uncheck accommodation to approve membership only." },
        };
      }
      const updated = await this.store.updateApplication(applicationId, {
        status: "approved",
        approvedBedDays: accommodation ? VILLAGE_BED_DAYS : 0,
        reviewedAt: new Date(),
      });
      if (!updated) return { status: 500, body: { error: "Could not update application." } };
      if (updated.memberId) {
        await this.store.updateMemberOnReview(updated.memberId, "approve").catch((err) =>
          logger.warn("[village-review] Member status update failed", { err }),
        );
      }

      const payLink = `${origin}/api/village-pay?id=${encodeURIComponent(applicationId)}&bed=${accommodation ? 1 : 0}`;
      const emailResult = sendEmailFlag
        ? await this.sendApprovalEmail({
            name: updated.name,
            email: updated.email,
            payLink,
            accommodation,
            discountCode: updated.discountCode,
          })
        : { ok: false, skipped: true };

      return {
        status: 200,
        body: {
          ok: true,
          status: "approved",
          accommodation,
          payLink,
          emailSent: emailResult.ok,
          emailError: emailResult.ok || emailResult.skipped ? null : (emailResult.error ?? "Email failed"),
        },
      };
    }

    const updated = await this.store.updateApplication(applicationId, {
      status: "rejected",
      reviewedAt: new Date(),
    });
    if (!updated) return { status: 500, body: { error: "Could not update application." } };
    if (updated.memberId) {
      await this.store.updateMemberOnReview(updated.memberId, "reject").catch((err) =>
        logger.warn("[village-review] Member status update failed", { err }),
      );
    }

    const emailResult = sendEmailFlag
      ? await this.sendRejectionEmail({ name: updated.name, email: updated.email })
      : { ok: false, skipped: true };

    return {
      status: 200,
      body: {
        ok: true,
        status: "rejected",
        emailSent: emailResult.ok,
        emailError: emailResult.ok || emailResult.skipped ? null : (emailResult.error ?? "Email failed"),
      },
    };
  }

  async resolvePaymentRedirect(idInput: unknown, bedQuery: unknown): Promise<string> {
    const origin = publicSiteOrigin();
    const back = (state: string) => `${origin}/village2027?checkout=${state}&pass=membership#apply`;
    const id = villageText(idInput, 64);
    if (!/^[0-9a-f-]{36}$/i.test(id)) return back("invalid");

    const application = await this.store.getApplication(id);
    if (!application) return back("invalid");
    if (application.status === "paid") return back("paid");
    if (application.status === "rejected") return back("invalid");
    if (application.status !== "approved") return back("pending");

    const accommodation = application.approvedBedDays !== null
      ? application.approvedBedDays > 0
      : bedQuery !== undefined
        ? bedQuery === "1"
        : application.bedDays > 0;
    if (!isVillageAprilBookingsOpen() && accommodation) return back("accommodation-paused");

    const checkoutUrl = await createVillageCheckout({
      product: "membership",
      applicationId: id,
      email: application.email,
      discountCode: application.discountCode,
      accommodation,
      origin,
    });
    return checkoutUrl ?? back("unavailable");
  }

  async createDayPassCheckout(datesInput: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!isVillageAprilBookingsOpen()) {
      return { status: 409, body: { error: "Day passes will reopen once the Village dates are confirmed." } };
    }
    const dates = villageDayPassDates(datesInput);
    if (dates.length === 0) {
      return { status: 400, body: { error: "Choose at least one day in April." } };
    }
    const checkoutUrl = await createVillageCheckout({
      product: "daypass",
      dates,
      origin: publicSiteOrigin(),
    });
    if (!checkoutUrl) {
      return { status: 503, body: { error: "Payment is not available right now. Please try again later or write to jean@ipe.city." } };
    }
    return { status: 200, body: { checkoutUrl } };
  }

  async handleStripeWebhook(rawBody: Buffer | string | undefined, signatureHeader: string | undefined): Promise<{ status: number; body: Record<string, unknown> }> {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      logger.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET is not set.");
      return { status: 503, body: { error: "Webhook secret not configured." } };
    }
    if (!verifyStripeSignature(rawBody, signatureHeader, secret)) {
      return { status: 400, body: { error: "Invalid Stripe signature." } };
    }

    const payloadText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : (rawBody ?? "");
    let event: { id?: string; type?: string; data?: { object?: any } };
    try {
      event = JSON.parse(payloadText);
    } catch {
      return { status: 400, body: { error: "Invalid JSON payload." } };
    }
    if (!event?.id || !event?.type) {
      return { status: 400, body: { error: "Malformed Stripe event." } };
    }
    if (event.type !== "checkout.session.completed") {
      return { status: 200, body: { received: true, ignored: event.type } };
    }

    const session = event.data?.object;
    if (!session || session.payment_status !== "paid") {
      return { status: 200, body: { received: true, ignored: "unpaid" } };
    }

    const claimed = await this.store.claimStripeWebhookEvent(event.id);
    if (!claimed) {
      return { status: 200, body: { received: true, duplicate: true } };
    }

    const product = session.metadata?.product;
    const paidAt = new Date();

    if (product === "membership") {
      const applicationId = villageText(session.client_reference_id, 64);
      const application = /^[0-9a-f-]{36}$/i.test(applicationId)
        ? await this.store.getApplication(applicationId)
        : undefined;

      if (application && application.status === "paid") {
        return { status: 200, body: { received: true, duplicate: true } };
      }

      const accommodation = Boolean(session.metadata?.accommodation);
      const email = application?.email || villageText(session.customer_details?.email || session.customer_email, 200).toLowerCase();
      const name = application?.name || villageText(session.customer_details?.name, 120) || "New Architect";

      const member = await this.store.activateMemberOnPayment({
        memberId: application?.memberId ?? null,
        email,
        name,
        paidAt,
      });

      if (application) {
        await this.store.updateApplication(application.id, {
          memberId: member?.id ?? application.memberId,
          status: "paid",
          paidAt,
          stripeSessionId: String(session.id || ""),
        });
      }

      await Promise.all([
        email ? this.sendWelcomeEmail({ name, email, accommodation }) : Promise.resolve(),
        sendEmailDetailed({
          from: VILLAGE_ADMIN_FROM,
          to: VILLAGE_ADMIN_EMAIL,
          replyTo: email || VILLAGE_REPLY_TO,
          subject: `Ipê Architect paid: ${name}`,
          html: emailLayout([
            `${escapeHtml(name)} (${escapeHtml(email)}) completed payment for Ipê Architect membership.`,
            `Amount: USD ${((Number(session.amount_total) || 0) / 100).toLocaleString("en-US")}${accommodation ? " (includes accommodation)" : ""}.`,
            member ? `Member #${member.id} upgraded to Architect (12 months) on Ipê Platform.` : "",
          ].filter(Boolean)),
        }),
        syncVillageToPeerbase({
          event: "paid",
          applicationId: application?.id || applicationId || null,
          memberId: member?.id ?? null,
          email,
          name,
          stripeSessionId: String(session.id || ""),
          amountTotalCents: Number(session.amount_total) || 0,
          accommodation,
          paidAt: paidAt.toISOString(),
        }),
      ]);

      return { status: 200, body: { received: true, product: "membership", memberId: member?.id ?? null } };
    }

    if (product === "daypass") {
      const email = villageText(session.customer_details?.email || session.customer_email, 200).toLowerCase();
      const name = villageText(session.customer_details?.name, 120) || null;
      const dates = typeof session.metadata?.dates === "string"
        ? session.metadata.dates.split(",").map((d: string) => d.trim()).filter(Boolean)
        : [];

      await Promise.all([
        email ? this.sendDayPassEmail({ name, email, dates }) : Promise.resolve(),
        sendEmailDetailed({
          from: VILLAGE_ADMIN_FROM,
          to: VILLAGE_ADMIN_EMAIL,
          replyTo: email || VILLAGE_REPLY_TO,
          subject: `Ipê Village day pass paid: ${name || email || "Visitor"}`,
          html: emailLayout([
            `${escapeHtml(name || "Visitor")} (${escapeHtml(email || "no email")}) purchased a day pass.`,
            `Dates: ${escapeHtml(dates.map(villageDateLabel).join(", ") || "—")}. Amount: USD ${((Number(session.amount_total) || 0) / 100).toLocaleString("en-US")}.`,
          ]),
        }),
      ]);

      return { status: 200, body: { received: true, product: "daypass" } };
    }

    return { status: 200, body: { received: true, ignored: "unknown_product" } };
  }

  private async sendAdminApplicationEmail(data: VillageApplicationInput, id: string, payLink: string, peerbaseContactId?: number | null) {
    const peerbaseBase = process.env.PEERBASE_CRM_URL?.replace(/\/+$/, "");
    const peerbaseLink = peerbaseBase && peerbaseContactId ? `${peerbaseBase}/contacts/${peerbaseContactId}` : null;
    const rows: [string, string | null][] = [
      ["Name", data.name], ["Email", data.email], ["WhatsApp", data.whatsapp], ["Profile", data.profiles],
      ["X (Twitter)", data.twitter], ["LinkedIn", data.linkedin], ["Instagram", data.instagram], ["TikTok", data.tiktok], ["YouTube", data.youtube],
      ["Mini bio", data.bio], ["Best work", data.workUrl], ["In one tweet", data.workPitch],
      ["From", `${data.city}, ${data.country}`], ["Discount code", data.discountCode],
      ["Accommodation", data.bedDays ? `Requested: shared room in an Airbnb, April 1 to 30 (USD ${(VILLAGE_BED_DAYS * VILLAGE_BED_DAY_CENTS) / 100})` : "Not requested"],
      ["Residency", data.residency ? `Wants to be considered: ${data.residency}` : "Not requested"],
      ["Why select them", data.residencyPitch],
      ["Application ID", id],
      ...(peerbaseLink ? [["Review in Peerbase", peerbaseLink] as [string, string]] : []),
      ["Payment link", `Approve this applicant in Peerbase before sending. Payment link: ${payLink}`],
    ];
    const html = `<h2>New Ipê Village 2027 application</h2><table style="border-collapse:collapse;font-family:sans-serif;">${rows
      .map(([label, value]) => `<tr><td style="padding:6px 12px;font-weight:bold;vertical-align:top;">${label}</td><td style="padding:6px 12px;">${escapeHtml(value)}</td></tr>`)
      .join("")}</table>`;
    return sendEmailDetailed({
      from: VILLAGE_ADMIN_FROM,
      to: VILLAGE_ADMIN_EMAIL,
      replyTo: data.email,
      subject: `Ipê Village 2027 application: ${data.name}`,
      html,
    });
  }

  private async sendApplicantConfirmationEmail(data: VillageApplicationInput) {
    const first = firstName(data.name);
    const html = emailLayout([
      `Hi ${escapeHtml(first)},`,
      `We got your application for Ipê Architect membership and Ipê Village 2027.`,
      `We review every application manually and will email you as soon as we have an update. If you're approved, we'll send your personal payment link by email.`,
      `If you need to add anything or have a question, just reply to this email.`,
      `Jean<br>Ipê City`,
    ]);
    const text = `Hi ${first},\n\nWe got your application for Ipê Architect membership and Ipê Village 2027.\n\nWe review every application manually and will email you as soon as we have an update. If you're approved, we'll send your personal payment link by email.\n\nIf you need to add anything or have a question, just reply to this email.\n\nJean\nIpê City`;
    return sendEmailDetailed({
      from: VILLAGE_FROM,
      to: data.email,
      replyTo: VILLAGE_REPLY_TO,
      subject: "We received your Ipê Architect application",
      html,
      text,
    });
  }

  private async sendApprovalEmail(opts: {
    name: string;
    email: string;
    payLink: string;
    accommodation: boolean;
    discountCode: string | null;
  }) {
    const first = firstName(opts.name);
    const membershipUsd = VILLAGE_MEMBERSHIP_CENTS / 100;
    const bedUsd = (VILLAGE_BED_DAYS * VILLAGE_BED_DAY_CENTS) / 100;
    const totalUsd = membershipUsd + (opts.accommodation ? bedUsd : 0);
    const priceLine = opts.accommodation
      ? `Your link covers USD ${membershipUsd.toLocaleString("en-US")} for your 12-month Ipê Architect membership (Ipê Village 2027 included) plus USD ${bedUsd.toLocaleString("en-US")} for shared Airbnb accommodation during the Village, for USD ${totalUsd.toLocaleString("en-US")} total.`
      : `Your link covers USD ${membershipUsd.toLocaleString("en-US")} for your 12-month Ipê Architect membership, which includes Ipê Village 2027.`;
    const discountLine = opts.discountCode
      ? `Your discount code (${opts.discountCode}) will be applied automatically at checkout if it's active.`
      : null;
    const paragraphs = [
      `Hi ${escapeHtml(first)},`,
      `Good news. Your application for Ipê Architect membership is approved.`,
      escapeHtml(priceLine),
      ...(discountLine ? [escapeHtml(discountLine)] : []),
      `<a href="${escapeHtml(opts.payLink)}" style="display:inline-block;padding:10px 18px;background:#1d5c46;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">Complete your membership payment</a>`,
      `You can also open this link directly: <a href="${escapeHtml(opts.payLink)}">${escapeHtml(opts.payLink)}</a>. It opens a fresh Stripe checkout page whenever you click it, so it won't expire.`,
      `Reply to this email if you have any questions.`,
      `Jean<br>Ipê City`,
    ];
    const text = [
      `Hi ${first},`,
      `Good news. Your application for Ipê Architect membership is approved.`,
      priceLine,
      ...(discountLine ? [discountLine] : []),
      `Complete your membership payment: ${opts.payLink}`,
      `It opens a fresh Stripe checkout page whenever you click it, so it won't expire.`,
      `Reply to this email if you have any questions.`,
      `Jean\nIpê City`,
    ].join("\n\n");
    return sendEmailDetailed({
      from: VILLAGE_FROM,
      to: opts.email,
      replyTo: VILLAGE_REPLY_TO,
      subject: "You're approved for Ipê Architect membership",
      html: emailLayout(paragraphs),
      text,
    });
  }

  private async sendRejectionEmail(opts: { name: string; email: string }) {
    const first = firstName(opts.name);
    const paragraphs = [
      `Hi ${escapeHtml(first)},`,
      `Thanks for applying for Ipê Architect membership and sharing your work with us.`,
      `We won't be able to approve your membership for this round. Space in the Village is limited and we have to make hard calls on each batch.`,
      `You're still welcome to join public events in Florianópolis or visit Ipê Village with a day pass when we open dates.`,
      `Jean<br>Ipê City`,
    ];
    const text = [
      `Hi ${first},`,
      `Thanks for applying for Ipê Architect membership and sharing your work with us.`,
      `We won't be able to approve your membership for this round. Space in the Village is limited and we have to make hard calls on each batch.`,
      `You're still welcome to join public events in Florianópolis or visit Ipê Village with a day pass when we open dates.`,
      `Jean\nIpê City`,
    ].join("\n\n");
    return sendEmailDetailed({
      from: VILLAGE_FROM,
      to: opts.email,
      replyTo: VILLAGE_REPLY_TO,
      subject: "Update on your Ipê Architect application",
      html: emailLayout(paragraphs),
      text,
    });
  }

  private async sendWelcomeEmail(opts: { name: string; email: string; accommodation: boolean }) {
    const first = firstName(opts.name);
    const appUrl = platformOrigin();
    const paragraphs = [
      `Hi ${escapeHtml(first)},`,
      `Your payment went through. Welcome to Ipê.`,
      `Your 12-month Ipê Architect membership starts today, and Ipê Village 2027 is included.${opts.accommodation ? " Your shared Airbnb accommodation for the Village is confirmed as well." : ""}`,
      `Your Architect account is ready on the Ipê Platform. Sign in with this email at <a href="${escapeHtml(appUrl)}">${escapeHtml(appUrl)}</a> to set up your profile and claim your passport.`,
      `We'll follow up with onboarding details and the next steps for the Village. If you need anything in the meantime, just reply to this email.`,
      `Jean<br>Ipê City`,
    ];
    const text = [
      `Hi ${first},`,
      `Your payment went through. Welcome to Ipê.`,
      `Your 12-month Ipê Architect membership starts today, and Ipê Village 2027 is included.${opts.accommodation ? " Your shared Airbnb accommodation for the Village is confirmed as well." : ""}`,
      `Your Architect account is ready on the Ipê Platform. Sign in with this email at ${appUrl} to set up your profile and claim your passport.`,
      `We'll follow up with onboarding details and the next steps for the Village. If you need anything in the meantime, just reply to this email.`,
      `Jean\nIpê City`,
    ].join("\n\n");
    return sendEmailDetailed({
      from: VILLAGE_FROM,
      to: opts.email,
      replyTo: VILLAGE_REPLY_TO,
      subject: "Welcome to Ipê City",
      html: emailLayout(paragraphs),
      text,
    });
  }

  private async sendDayPassEmail(opts: { name: string | null; email: string; dates: string[] }) {
    const first = opts.name ? firstName(opts.name) : "there";
    const dateLabels = opts.dates.length > 0 ? opts.dates.map(villageDateLabel).join(", ") : "Confirmed on your Stripe receipt";
    const paragraphs = [
      `Hi ${escapeHtml(first)},`,
      `Your payment went through for your Ipê Village 2027 day pass.`,
      `Dates: ${escapeHtml(dateLabels)}. Your pass includes breakfast and that day's events and activities.`,
      `We'll send check-in details closer to your visit. Reply to this email if you have any questions.`,
      `Jean<br>Ipê City`,
    ];
    const text = [
      `Hi ${first},`,
      `Your payment went through for your Ipê Village 2027 day pass.`,
      `Dates: ${dateLabels}. Your pass includes breakfast and that day's events and activities.`,
      `We'll send check-in details closer to your visit. Reply to this email if you have any questions.`,
      `Jean\nIpê City`,
    ].join("\n\n");
    return sendEmailDetailed({
      from: VILLAGE_FROM,
      to: opts.email,
      replyTo: VILLAGE_REPLY_TO,
      subject: "Your Ipê Village 2027 day pass",
      html: emailLayout(paragraphs),
      text,
    });
  }
}
