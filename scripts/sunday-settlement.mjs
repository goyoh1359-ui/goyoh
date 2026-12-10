const fs = require("fs");
const admin = require("firebase-admin");

const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
if (!rawJson) {
  console.error("Missing FIREBASE_SERVICE_ACCOUNT_JSON secret.");
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(rawJson)),
});

const db = admin.firestore();

/**
 * Placeholder hook for WhatsApp / Email / Slack digest dispatch.
 */
async function sendSundaySettlementDigest(digest) {
  console.log("PLACEHOLDER sendSundaySettlementDigest:", JSON.stringify(digest, null, 2));
  // TODO: Post digest to WhatsApp Cloud API / Interakt / Wati / Slack webhook
}

async function run() {
  const unpaidSnap = await db
    .collection("visit_logs")
    .where("status", "==", "unpaid")
    .get();

  const clinicMap = new Map();
  let totalPayoutDue = 0;

  unpaidSnap.forEach((docSnap) => {
    const d = docSnap.data();
    const key = d.clinicName || "Unknown Clinic";
    const amt = Number(d.payoutAmount ?? 180);
    totalPayoutDue += amt;

    const entry = clinicMap.get(key) || {
      clinicName: key,
      area: d.area || "",
      visitCount: 0,
      amountDue: 0,
    };
    entry.visitCount += 1;
    entry.amountDue += amt;
    clinicMap.set(key, entry);
  });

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
    const entry = refMap.get(code) || {
      referralCode: code,
      enrollments: 0,
      grossRevenue: 0,
    };
    entry.enrollments += 1;
    entry.grossRevenue += Number(m.amountPaid || 0);
    refMap.set(code, entry);
  });

  const digest = {
    generatedAtIso: new Date().toISOString(),
    totalUnpaidVisits: unpaidSnap.size,
    totalPayoutDue,
    clinicPayouts: Array.from(clinicMap.values()),
    referralSummary: Array.from(refMap.values()),
  };

  await sendSundaySettlementDigest(digest);

  // Write readable summary to GitHub Actions Summary tab if running in CI
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      "## GOYOH Sunday Settlement Digest",
      `- **Generated:** ${digest.generatedAtIso}`,
      `- **Unpaid Clinic Visits:** ${digest.totalUnpaidVisits}`,
      `- **Total Doctor Payout Due:** ₹${digest.totalPayoutDue}`,
      "",
      "### Partner Clinic Payouts",
      ...(digest.clinicPayouts.length
        ? digest.clinicPayouts.map(
            (c) => `- **${c.clinicName}** (${c.area}): ${c.visitCount} visits → **₹${c.amountDue}**`
          )
        : ["- None pending"]),
      "",
      "### Weekly `?ref=` Enrollments",
      ...(digest.referralSummary.length
        ? digest.referralSummary.map(
            (r) => `- **${r.referralCode}**: ${r.enrollments} passes (₹${r.grossRevenue})`
          )
        : ["- No referral enrollments this week"]),
    ];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Sunday settlement digest failed:", err);
    process.exit(1);
  });
