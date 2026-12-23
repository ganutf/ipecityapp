import { describe, it, expect, beforeEach, vi } from "vitest";
import { createHmac } from "node:crypto";
import type { Member, VillageApplication } from "@shared/schema";
import {
  VillageApplicationService,
  type VillageApplicationInput,
  type VillageApplicationPatch,
  type VillageStore,
  verifyStripeSignature,
  verifySyncSecret,
} from "../VillageApplicationService";

class InMemoryVillageStore implements VillageStore {
  apps = new Map<string, VillageApplication>();
  members = new Map<number, Member>();
  events = new Set<string>();
  nextMemberId = 1;

  async ensureTables(): Promise<void> {}

  async findActiveApplicationByEmail(email: string): Promise<VillageApplication | undefined> {
    const target = email.toLowerCase();
    return Array.from(this.apps.values()).find(
      (a) => a.email.toLowerCase() === target && ["pending", "approved", "paid"].includes(a.status),
    );
  }

  async createApplication(id: string, memberId: number | null, data: VillageApplicationInput): Promise<VillageApplication> {
    const row: VillageApplication = {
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
      approvedBedDays: null,
      reviewedAt: null,
      paidAt: null,
      stripeSessionId: null,
      peerbaseContactId: null,
      submittedAt: new Date(),
    };
    this.apps.set(id, row);
    return row;
  }

  async getApplication(id: string): Promise<VillageApplication | undefined> {
    return this.apps.get(id);
  }

  async updateApplication(id: string, patch: VillageApplicationPatch): Promise<VillageApplication | undefined> {
    const row = this.apps.get(id);
    if (!row) return undefined;
    Object.assign(row, patch);
    return row;
  }

  async claimStripeWebhookEvent(eventId: string): Promise<boolean> {
    if (this.events.has(eventId)) return false;
    this.events.add(eventId);
    return true;
  }

  async upsertMemberFromApplication(data: VillageApplicationInput): Promise<Member> {
    const existing = Array.from(this.members.values()).find((m) => m.email?.toLowerCase() === data.email);
    if (existing) return existing;
    const member: Member = {
      id: this.nextMemberId++,
      privyId: null,
      userId: null,
      farcasterFid: null,
      walletAddress: null,
      status: "pending_application_review",
      memberType: "pending",
      emailVerified: false,
      passportVerified: false,
      email: data.email,
      ipeUsername: null,
      ipePassport: null,
      displayName: data.name,
      profileImageUrl: null,
      bio: data.bio,
      twitter: data.twitter,
      linkedin: data.linkedin,
      instagram: data.instagram,
      profileTags: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      membershipExpiresAt: null,
      passportRevokedAt: null,
    };
    this.members.set(member.id, member);
    return member;
  }

  async updateMemberOnReview(memberId: number, action: "approve" | "reject"): Promise<void> {
    const m = this.members.get(memberId);
    if (!m || m.status === "active_member") return;
    m.status = action === "approve" ? "approved_application" : "denied_application";
  }

  async activateMemberOnPayment(params: { memberId: number | null; email: string; name: string; paidAt: Date }): Promise<Member | undefined> {
    const m = params.memberId ? this.members.get(params.memberId) : Array.from(this.members.values()).find((x) => x.email === params.email);
    if (!m) return undefined;
    const expires = new Date(params.paidAt.getTime());
    expires.setFullYear(expires.getFullYear() + 1);
    m.memberType = "architect";
    m.status = m.status === "active_member" ? "active_member" : "approved_application";
    m.emailVerified = true;
    m.membershipExpiresAt = expires;
    return m;
  }
}

describe("VillageApplicationService", () => {
  let store: InMemoryVillageStore;
  let service: VillageApplicationService;
  let peerbaseCalls: any[];
  let stripeCalls: Record<string, string>[];

  beforeEach(() => {
    store = new InMemoryVillageStore();
    service = new VillageApplicationService(store);
    peerbaseCalls = [];
    stripeCalls = [];
    process.env.EMAIL_TEST_MODE = "true";
    process.env.VILLAGE_APRIL_BOOKINGS_OPEN = "true";
    process.env.STRIPE_SECRET_KEY = "sk_test_123";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_123";
    process.env.PEERBASE_SYNC_SECRET = "sync_secret_123";
    process.env.PEERBASE_CRM_URL = "https://peerbase.test";
    process.env.PUBLIC_SITE_URL = "https://www.ipe.city";

    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://peerbase.test/api/integrations/village-applications")) {
        peerbaseCalls.push(JSON.parse(String(init?.body || "{}")));
        return new Response(JSON.stringify({ ok: true, contactId: 99 }), { status: 200 });
      }
      if (url.startsWith("https://api.stripe.com/v1/checkout/sessions")) {
        stripeCalls.push(Object.fromEntries(new URLSearchParams(String(init?.body || "")).entries()));
        return new Response(JSON.stringify({ id: "cs_test_1", url: "https://checkout.stripe.test/cs_test_1" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));
  });

  it("verifies bearer secrets and Stripe HMAC signatures", () => {
    expect(verifySyncSecret("Bearer sync_secret_123", "sync_secret_123")).toBe(true);
    expect(verifySyncSecret("Bearer wrong", "sync_secret_123")).toBe(false);

    const payload = JSON.stringify({ id: "evt_1" });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test_123").update(`${ts}.${payload}`).digest("hex");
    expect(verifyStripeSignature(payload, `t=${ts},v1=${sig}`, "whsec_test_123")).toBe(true);
    expect(verifyStripeSignature(payload, `t=${ts},v1=0000`, "whsec_test_123")).toBe(false);
  });

  it("handles full submit -> review -> pay -> Stripe webhook -> Architect member upgrade flow", async () => {
    const submitRes = await service.submitApplication({
      name: "Maria Silva",
      email: "Maria@Example.com",
      whatsapp: "+55 48 99999-1111",
      profiles: ["Engineer", "Founder"],
      twitter: "https://x.com/mariabuilds",
      bio: "Building open-source robotics.",
      workUrl: "https://github.com/mariabuilds",
      workPitch: "Autonomous coastal drones.",
      city: "Florianópolis",
      country: "Brazil",
      accommodation: true,
    });
    expect(submitRes.status).toBe(200);
    expect(store.members.size).toBe(1);
    const member = store.members.get(1)!;
    expect(member.status).toBe("pending_application_review");
    expect(member.memberType).toBe("pending");
    expect(peerbaseCalls.length).toBe(1);

    const appId = peerbaseCalls[0].applicationId as string;

    // Duplicate email rejected
    const dup = await service.submitApplication({
      name: "Maria Silva",
      email: "maria@example.com",
      whatsapp: "+55 48 99999-1111",
      profiles: ["Engineer"],
      twitter: "https://x.com/mariabuilds",
      bio: "Dup",
      workUrl: "https://github.com/mariabuilds",
      workPitch: "Dup",
      city: "Florianópolis",
      country: "Brazil",
    });
    expect(dup.status).toBe(409);

    // Payment link blocked while pending
    const pendingUrl = await service.resolvePaymentRedirect(appId, "1");
    expect(pendingUrl).toContain("checkout=pending");

    // Approve without accommodation (override requested accommodation)
    const approveRes = await service.reviewApplication({
      applicationId: appId,
      action: "approve",
      accommodation: false,
      sendEmail: true,
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe("approved");
    expect(member.status).toBe("approved_application");

    // Payment link uses server-stored approvedBedDays (0), ignoring bed=1 tampering
    const checkoutRedirect = await service.resolvePaymentRedirect(appId, "1");
    expect(checkoutRedirect).toBe("https://checkout.stripe.test/cs_test_1");
    expect(stripeCalls[0]["line_items[0][price_data][unit_amount]"]).toBe("60000");
    expect(stripeCalls[0]["line_items[1][price_data][unit_amount]"]).toBeUndefined();

    // Stripe webhook upgrades member to Architect with 12-month expiry and notifies Peerbase
    const eventBody = JSON.stringify({
      id: "evt_membership_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_1",
          payment_status: "paid",
          client_reference_id: appId,
          amount_total: 60000,
          customer_email: "maria@example.com",
          metadata: { product: "membership" },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test_123").update(`${ts}.${eventBody}`).digest("hex");

    const whRes = await service.handleStripeWebhook(eventBody, `t=${ts},v1=${sig}`);
    expect(whRes.status).toBe(200);
    expect(member.memberType).toBe("architect");
    expect(member.emailVerified).toBe(true);
    expect(member.membershipExpiresAt).toBeInstanceOf(Date);
    expect(peerbaseCalls.length).toBe(2);
    expect(peerbaseCalls[1].event).toBe("paid");

    // Replay is idempotent
    const replay = await service.handleStripeWebhook(eventBody, `t=${ts},v1=${sig}`);
    expect(replay.body.duplicate).toBe(true);
    expect(peerbaseCalls.length).toBe(2);

    // Paid link redirects to checkout=paid
    const paidRedirect = await service.resolvePaymentRedirect(appId, "0");
    expect(paidRedirect).toContain("checkout=paid");
  });

  it("blocks accommodation and day passes while April bookings are paused", async () => {
    delete process.env.VILLAGE_APRIL_BOOKINGS_OPEN;

    const submitWithBed = await service.submitApplication({
      name: "Maria Silva",
      email: "paused@example.com",
      whatsapp: "+55 48 99999-1111",
      profiles: ["Engineer"],
      twitter: "https://x.com/mariabuilds",
      bio: "Bio",
      workUrl: "https://github.com/mariabuilds",
      workPitch: "Pitch",
      city: "Florianópolis",
      country: "Brazil",
      accommodation: true,
    });
    expect(submitWithBed.status).toBe(409);

    const dayPass = await service.createDayPassCheckout(["2027-04-05"]);
    expect(dayPass.status).toBe(409);
  });
});
