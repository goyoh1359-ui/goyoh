const crypto = require("crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

admin.initializeApp();
const db = admin.firestore();

// Set this secret before deploying:
// firebase functions:secrets:set RAZORPAY_WEBHOOK_SECRET --project goyoh-prepaid-ops
const RAZORPAY_WEBHOOK_SECRET = defineSecret("RAZORPAY_WEBHOOK_SECRET");

const PLAN_CONFIG = {
  "1P": {
    planTier: "1P",
    planLabel: "Individual Pack (1 Member)",
    priceInr: 1799,
    visitsTotal: 3,
    gpVisitsTotal: 3,
    specialistVisitsTotal: 1,
    videoLimit: 12,
    checkupsIncluded: 1,
    checkupsTotal: 1,
  },
  "3P": {
    planTier: "3P",
    planLabel: "Family Care Pack (3 Members)",
    priceInr: 2999,
    visitsTotal: 6,
    gpVisitsTotal: 6,
    specialistVisitsTotal: 1,
    videoLimit: 20,
    checkupsIncluded: 2,
    checkupsTotal: 2,
  },
  "4P": {
    planTier: "4P",
    planLabel: "Family Plus Pack (4 Members)",
    priceInr: 3999,
    visitsTotal: 8,
    gpVisitsTotal: 8,
    specialistVisitsTotal: 2,
    videoLimit: 24,
    checkupsIncluded: 3,
    checkupsTotal: 3,
  },
};

function resolvePlanFromNotes(notes = {}, amountInr = 0) {
  const rawPlan = String(notes.planTier || notes.plan || "").toUpperCase();
  if (rawPlan.includes("4P") || rawPlan.includes("4 MEMBER") || amountInr === 3999) {
    return PLAN_CONFIG["4P"];
  }
  if (rawPlan.includes("3P") || rawPlan.includes("3 MEMBER") || amountInr === 2999) {
    return PLAN_CONFIG["3P"];
  }
  return PLAN_CONFIG["1P"];
}

const PASS_ID_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function generateRandomPassId() {
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += PASS_ID_ALPHABET[crypto.randomInt(0, PASS_ID_ALPHABET.length)];
  }
  return `GYH-${code}`;
}

function buildMemberPhones(primaryPhone, notes = {}, extraMembers = "") {
  const phones = new Set();
  const addNormalized = (raw) => {
    const clean = String(raw || "").replace(/\D/g, "").slice(-10);
    if (clean.length === 10) phones.add(clean);
  };
  addNormalized(primaryPhone);

  const rawList = notes.memberPhones ?? notes.extraPhones ?? notes.phones;
  if (Array.isArray(rawList)) {
    rawList.forEach(addNormalized);
  } else if (typeof rawList === "string") {
    rawList.split(/[\s,;]+/).forEach(addNormalized);
  }

  const embedded = String(extraMembers || "").match(/(?:\+91[\s-]?)?[6-9]\d{9}/g);
  if (embedded) {
    embedded.forEach(addNormalized);
  }
  return Array.from(phones).slice(0, 50);
}

function verifyRazorpaySignature(rawBody, signature, secret) {
  if (!rawBody || !signature || !secret) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const receivedBuf = Buffer.from(String(signature), "utf8");
  if (expectedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Placeholder hook for WhatsApp Cloud API / Interakt / Wati.
 * Replace the body below with your template message API call.
 */
async function sendWhatsAppPassKit({
  passId,
  name,
  phone,
  planLabel,
  visitsTotal,
  videoLimit,
  expiresAtIso,
  referralCode,
}) {
  logger.info("PLACEHOLDER sendWhatsAppPassKit invoked", {
    passId,
    name,
    phone,
    planLabel,
    visitsTotal,
    videoLimit,
    expiresAtIso,
    referralCode,
  });
  // TODO: Integrate WhatsApp Cloud API / Interakt / Wati template dispatch here.
  return { queued: true, provider: "placeholder", passId };
}

/**
 * Placeholder hook for Sunday 5:45 PM IST settlement summary dispatch.
 * Replace the body below with WhatsApp/Email/Slack notification logic.
 */
async function sendSundaySettlementDigest({
  clinicPayouts,
  referralSummary,
  totalPayoutDue,
  totalUnpaidVisits,
  generatedAtIso,
}) {
  logger.info("PLACEHOLDER sendSundaySettlementDigest invoked", {
    totalPayoutDue,
    totalUnpaidVisits,
    clinicCount: clinicPayouts.length,
    referralPartnersCount: referralSummary.length,
    generatedAtIso,
    clinicPayouts,
    referralSummary,
  });
  // TODO: Send Sunday settlement summary via WhatsApp / Email / Admin alert.
  return { sent: true, provider: "placeholder" };
}

/**
 * HTTPS Webhook: Razorpay `payment.captured` -> Sequential Pass ID (`GYH-BTM-101+`) & Member Provisioning
 */
exports.razorpayWebhook = onRequest(
  { region: "asia-south1", secrets: [RAZORPAY_WEBHOOK_SECRET] },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    const signature = req.get("x-razorpay-signature");
    const secret = RAZORPAY_WEBHOOK_SECRET.value();

    if (!verifyRazorpaySignature(req.rawBody, signature, secret)) {
      logger.warn("Invalid Razorpay webhook signature");
      res.status(401).json({ error: "Invalid signature" });
      return;
    }

    const event = req.body?.event;
    if (event !== "payment.captured") {
      res.status(200).json({ ignored: true, event });
      return;
    }

    const payment = req.body?.payload?.payment?.entity;
    if (!payment || !payment.id) {
      res.status(400).json({ error: "Missing payment entity" });
      return;
    }

    const paymentId = String(payment.id);
    const notes = payment.notes || {};
    const amountInr = Math.round(Number(payment.amount || 0) / 100);
    const plan = resolvePlanFromNotes(notes, amountInr);

    const customerName = String(notes.name || notes.primaryName || "GOYOH Member").trim();
    const customerPhone = String(notes.phone || payment.contact || "")
      .replace(/\D/g, "")
      .slice(-10);
    const area = String(notes.area || "BTM 1st Stage").trim();
    const extraMembers = String(notes.extraMembers || "").trim();
    const referralCode = String(notes.ref || notes.referralCode || "DIRECT")
      .trim()
      .toUpperCase() || "DIRECT";

    const memberPhones = buildMemberPhones(customerPhone, notes, extraMembers);
    const paymentLockRef = db.collection("razorpay_payments").doc(paymentId);

    let provisioned = null;

    try {
      provisioned = await db.runTransaction(async (tx) => {
        const existingPayment = await tx.get(paymentLockRef);
        if (existingPayment.exists) {
          return {
            alreadyProvisioned: true,
            passId: existingPayment.data().passId,
          };
        }

        let passId = "";
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const candidate = generateRandomPassId();
          const existingMember = await tx.get(db.collection("members").doc(candidate));
          if (!existingMember.exists) {
            passId = candidate;
            break;
          }
        }
        if (!passId) {
          throw new Error("Could not allocate a unique Pass ID.");
        }

        const now = admin.firestore.Timestamp.now();
        const expiresMs = now.toMillis() + 365 * 24 * 60 * 60 * 1000;
        const expiresAt = admin.firestore.Timestamp.fromMillis(expiresMs);

        const memberRef = db.collection("members").doc(passId);

        tx.set(memberRef, {
          passId,
          memberCode: passId,
          name: customerName,
          phone: customerPhone,
          memberPhones,
          area,
          extraMembers,
          planTier: plan.planTier,
          planLabel: plan.planLabel,
          amountPaid: amountInr || plan.priceInr,
          gpVisitsTotal: plan.gpVisitsTotal,
          gpVisitsUsed: 0,
          specialistVisitsTotal: plan.specialistVisitsTotal,
          specialistVisitsUsed: 0,
          checkupsTotal: plan.checkupsTotal,
          checkupsUsed: 0,
          visitsTotal: plan.visitsTotal,
          visitsRemaining: plan.visitsTotal,
          visitsUsed: 0,
          videoLimit: plan.videoLimit,
          videoUsed: 0,
          checkupsIncluded: plan.checkupsIncluded,
          checkupStatus: "pending",
          referralCode,
          active: true,
          razorpayPaymentId: paymentId,
          razorpayOrderId: payment.order_id ? String(payment.order_id) : null,
          createdAt: now,
          expiresAt,
          updatedAt: now,
        });

        tx.set(paymentLockRef, {
          paymentId,
          passId,
          amountInr: amountInr || plan.priceInr,
          referralCode,
          createdAt: now,
        });

        return {
          alreadyProvisioned: false,
          passId,
          expiresAtIso: expiresAt.toDate().toISOString(),
        };
      });
    } catch (err) {
      logger.error("Failed to provision member pass", err);
      res.status(500).json({ error: "Internal provisioning error" });
      return;
    }

    if (!provisioned.alreadyProvisioned) {
      await sendWhatsAppPassKit({
        passId: provisioned.passId,
        name: customerName,
        phone: customerPhone,
        planLabel: plan.planLabel,
        visitsTotal: plan.visitsTotal,
        videoLimit: plan.videoLimit,
        expiresAtIso: provisioned.expiresAtIso,
        referralCode,
      });
    }

    res.status(200).json({
      ok: true,
      passId: provisioned.passId,
      alreadyProvisioned: provisioned.alreadyProvisioned,
    });
  }
);

/**
 * Scheduled Job: Every Sunday at 5:45 PM IST (17:45 Asia/Kolkata)
 * Summarizes unpaid `visit_logs` (₹180/visit) & `?ref=` partner commissions.
 */
exports.sundaySettlementDigest = onSchedule(
  {
    schedule: "45 17 * * 0",
    timeZone: "Asia/Kolkata",
    region: "asia-south1",
  },
  async () => {
    const unpaidSnap = await db
      .collection("visit_logs")
      .where("status", "==", "unpaid")
      .get();

    const clinicMap = new Map();
    let totalPayoutDue = 0;

    unpaidSnap.forEach((docSnap) => {
      const data = docSnap.data();
      const clinicKey = data.clinicName || "Unknown Clinic";
      const payout = Number(data.payoutAmount ?? 180);
      totalPayoutDue += payout;

      const existing = clinicMap.get(clinicKey) || {
        clinicName: clinicKey,
        area: data.area || "",
        visitCount: 0,
        amountDue: 0,
        visitLogIds: [],
      };
      existing.visitCount += 1;
      existing.amountDue += payout;
      existing.visitLogIds.push(docSnap.id);
      clinicMap.set(clinicKey, existing);
    });

    // Summarize `?ref=` referrals from the last 7 days
    const sevenDaysAgo = admin.firestore.Timestamp.fromMillis(
      Date.now() - 7 * 24 * 60 * 60 * 1000
    );
    const recentMembersSnap = await db
      .collection("members")
      .where("createdAt", ">=", sevenDaysAgo)
      .get();

    const refMap = new Map();
    recentMembersSnap.forEach((docSnap) => {
      const m = docSnap.data();
      const code = String(m.referralCode || "DIRECT").toUpperCase();
      if (code === "DIRECT") return;
      const existing = refMap.get(code) || {
        referralCode: code,
        enrollments: 0,
        grossRevenue: 0,
      };
      existing.enrollments += 1;
      existing.grossRevenue += Number(m.amountPaid || 0);
      refMap.set(code, existing);
    });

    await sendSundaySettlementDigest({
      clinicPayouts: Array.from(clinicMap.values()),
      referralSummary: Array.from(refMap.values()),
      totalPayoutDue,
      totalUnpaidVisits: unpaidSnap.size,
      generatedAtIso: new Date().toISOString(),
    });
  }
);
