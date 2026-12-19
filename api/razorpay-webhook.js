const crypto = require("crypto");
const admin = require("firebase-admin");

// Disable Vercel's default body parser so we can verify Razorpay's rawBody HMAC signature
module.exports.config = {
  api: {
    bodyParser: false,
  },
};

function getDb() {
  if (!admin.apps.length) {
    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!rawJson) {
      throw new Error("Missing FIREBASE_SERVICE_ACCOUNT_JSON env variable.");
    }
    const serviceAccount = JSON.parse(rawJson);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
  }
  return admin.firestore();
}

const PLAN_CONFIG = {
  "1P": {
    planTier: "1P",
    planLabel: "Individual Pack (1 Member)",
    priceInr: 1799,
    visitsTotal: 4,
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
    gpVisitsTotal: 4,
    specialistVisitsTotal: 2,
    videoLimit: 20,
    checkupsIncluded: 2,
    checkupsTotal: 2,
  },
  "4P": {
    planTier: "4P",
    planLabel: "Family Plus Pack (4 Members)",
    priceInr: 3999,
    visitsTotal: 8,
    gpVisitsTotal: 5,
    specialistVisitsTotal: 3,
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

  // Also capture any 10-digit numbers included in extraMembers notes
  const embedded = String(extraMembers || "").match(/(?:\+91[\s-]?)?[6-9]\d{9}/g);
  if (embedded) {
    embedded.forEach(addNormalized);
  }
  return Array.from(phones).slice(0, 50);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function verifyRazorpaySignature(rawBuf, signature, secret) {
  if (!rawBuf || !signature || !secret) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBuf)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const receivedBuf = Buffer.from(String(signature), "utf8");
  if (expectedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Placeholder hook for WhatsApp Cloud API / Interakt / Wati.
 */
async function sendWhatsAppPassKit(payload) {
  console.log("PLACEHOLDER sendWhatsAppPassKit:", JSON.stringify(payload));
  // TODO: Call Interakt / Wati / WhatsApp Cloud API endpoint using process.env.WHATSAPP_API_TOKEN
  return { queued: true, provider: "placeholder", passId: payload.passId };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method Not Allowed" });
    return;
  }

  let rawBuf;
  try {
    rawBuf = await readRawBody(req);
  } catch (err) {
    res.status(400).json({ error: "Unable to read request body" });
    return;
  }

  const signature = req.headers["x-razorpay-signature"];
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!verifyRazorpaySignature(rawBuf, signature, secret)) {
    res.status(401).json({ error: "Invalid Razorpay signature" });
    return;
  }

  let body;
  try {
    body = JSON.parse(rawBuf.toString("utf8"));
  } catch {
    res.status(400).json({ error: "Invalid JSON payload" });
    return;
  }

  if (body?.event !== "payment.captured") {
    res.status(200).json({ ignored: true, event: body?.event });
    return;
  }

  const payment = body?.payload?.payment?.entity;
  if (!payment || !payment.id) {
    res.status(400).json({ error: "Missing payment entity" });
    return;
  }

  const db = getDb();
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
  const referralCode =
    String(notes.ref || notes.referralCode || "DIRECT")
      .trim()
      .toUpperCase() || "DIRECT";

  const memberPhones = buildMemberPhones(customerPhone, notes, extraMembers);

  const paymentLockRef = db.collection("razorpay_payments").doc(paymentId);

  let provisioned;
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
      const expiresAt = admin.firestore.Timestamp.fromMillis(
        now.toMillis() + 365 * 24 * 60 * 60 * 1000
      );

      tx.set(db.collection("members").doc(passId), {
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
    console.error("Failed to provision pass:", err);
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
};
