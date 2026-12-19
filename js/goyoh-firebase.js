import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";

export const firebaseConfig = {
  apiKey: "AIzaSyC_XBD7D-zPJPhqHq4fbEWgiZGMjKF_Arg",
  authDomain: "goyoh-prepaid-ops.firebaseapp.com",
  projectId: "goyoh-prepaid-ops",
  storageBucket: "goyoh-prepaid-ops.firebasestorage.app",
  messagingSenderId: "632865984620",
  appId: "1:632865984620:web:89c94f7b65e51bf3790849",
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

const REF_STORAGE_KEY = "goyoh_ref";

/**
 * 1. Referral Code Capture (?ref=CODE)
 * Captures ?ref= on load, uppercases it, and persists in localStorage("goyoh_ref").
 */
export function captureReferralCode() {
  try {
    const params = new URLSearchParams(window.location.search);
    const rawRef = params.get("ref");
    if (rawRef && rawRef.trim()) {
      const cleaned = rawRef.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
      if (cleaned) {
        localStorage.setItem(REF_STORAGE_KEY, cleaned);
        return cleaned;
      }
    }
    return getReferralCode();
  } catch {
    return "DIRECT";
  }
}

export function getReferralCode() {
  try {
    const saved = localStorage.getItem(REF_STORAGE_KEY);
    return saved && saved.trim() ? saved.trim().toUpperCase() : "DIRECT";
  } catch {
    return "DIRECT";
  }
}

const PASS_ID_REGEX = /^(GYH-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}|GYH-BTM-[A-Z0-9-]+)$/i;
const INDIAN_MOBILE_REGEX = /^[6-9][0-9]{9}$/;

export function normalizeIndianPhone(rawPhone) {
  return String(rawPhone || "")
    .replace(/\D/g, "")
    .slice(-10);
}

function isMemberExpired(memberData) {
  const nowMs = Date.now();
  if (memberData.expiresAt && typeof memberData.expiresAt.toMillis === "function") {
    return memberData.expiresAt.toMillis() < nowMs;
  }
  if (typeof memberData.expiryDate === "string" && memberData.expiryDate) {
    const expMs = new Date(`${memberData.expiryDate}T23:59:59`).getTime();
    return !Number.isNaN(expMs) && expMs < nowMs;
  }
  return false;
}

function doesMemberMatchPhone(memberData, cleanPhone) {
  if (Array.isArray(memberData.memberPhones) && memberData.memberPhones.length > 0) {
    return memberData.memberPhones
      .map((p) => normalizeIndianPhone(p))
      .includes(cleanPhone);
  }
  const legacyPhone = normalizeIndianPhone(memberData.phone);
  return Boolean(legacyPhone && legacyPhone === cleanPhone);
}

/**
 * 2. Reception / Clinic Visit Redemption (Firestore Transaction)
 * Verifies Clinic PIN via `clinic_pins/{pin}`, runs transaction on `members/{passId}`,
 * verifies `registeredPhone` matches `memberPhones` (or legacy `phone`),
 * checks separate GP / Specialist balance (blocking Specialist if 0 even when GP remains),
 * increments used count, and creates `visit_logs` record (₹180, unpaid).
 */
export async function redeemVisitWithPin({
  passId,
  registeredPhone,
  clinicPin,
  visitType = "GP",
}) {
  const cleanPassId = String(passId || "").trim().toUpperCase();
  const cleanPhone = normalizeIndianPhone(registeredPhone);
  const cleanPin = String(clinicPin || "").trim();
  const cleanVisitType = visitType === "Specialist" ? "Specialist" : "GP";

  if (!PASS_ID_REGEX.test(cleanPassId)) {
    throw new Error("Enter a valid Pass ID (e.g., GYH-8K4P9M).");
  }
  if (!INDIAN_MOBILE_REGEX.test(cleanPhone)) {
    throw new Error("Enter a valid registered 10-digit Indian mobile number.");
  }
  if (!cleanPin || cleanPin.length < 4) {
    throw new Error("Enter a valid Clinic PIN / code.");
  }

  const pinRef = doc(db, "clinic_pins", cleanPin);
  const pinSnap = await getDoc(pinRef);
  if (!pinSnap.exists() || pinSnap.data().active !== true) {
    throw new Error("Invalid or inactive Clinic PIN. Check with GOYOH Ops.");
  }

  const clinicInfo = pinSnap.data();
  const memberRef = doc(db, "members", cleanPassId);
  const visitLogRef = doc(collection(db, "visit_logs"));

  const result = await runTransaction(db, async (tx) => {
    const memberSnap = await tx.get(memberRef);
    if (!memberSnap.exists()) {
      throw new Error(`Pass ID "${cleanPassId}" not found.`);
    }

    const m = memberSnap.data();
    if (m.active === false) {
      throw new Error(`Pass ${cleanPassId} is inactive.`);
    }

    if (isMemberExpired(m)) {
      throw new Error(`Pass ${cleanPassId} has expired.`);
    }

    if (!doesMemberMatchPhone(m, cleanPhone)) {
      throw new Error("Registered mobile number does not match this Pass ID.");
    }

    const hasSplitQuotas =
      typeof m.gpVisitsTotal === "number" ||
      typeof m.specialistVisitsTotal === "number";

    const gpTotal = Number(m.gpVisitsTotal ?? m.visitsTotal ?? m.clinicVisitsTotal ?? 0);
    const gpUsed = Number(m.gpVisitsUsed ?? (hasSplitQuotas ? 0 : m.visitsUsed ?? 0));
    const gpRemaining = Math.max(0, gpTotal - gpUsed);

    const specTotal = Number(m.specialistVisitsTotal ?? 0);
    const specUsed = Number(m.specialistVisitsUsed ?? 0);
    const specRemaining = Math.max(0, specTotal - specUsed);

    const currentUsedTotal = Number(m.visitsUsed ?? m.clinicVisitsUsed ?? gpUsed + specUsed);
    const currentRemaining = Number(m.visitsRemaining ?? gpRemaining + specRemaining);

    let nextGpUsed = gpUsed;
    let nextSpecUsed = specUsed;
    let nextRemaining = Math.max(0, currentRemaining - 1);

    if (cleanVisitType === "Specialist") {
      if (specTotal <= 0 || specRemaining <= 0) {
        throw new Error(
          `Pass ${cleanPassId} has 0 Specialist visits remaining (even if GP visits remain).`
        );
      }
      nextSpecUsed = specUsed + 1;
    } else {
      if (gpRemaining <= 0) {
        throw new Error(`Pass ${cleanPassId} has 0 GP clinic visits remaining.`);
      }
      nextGpUsed = gpUsed + 1;
    }

    const nextUsed = currentUsedTotal + 1;
    const memberUpdatePayload = {
      visitsRemaining: nextRemaining,
      visitsUsed: nextUsed,
      updatedAt: serverTimestamp(),
    };
    if (cleanVisitType === "Specialist") {
      memberUpdatePayload.specialistVisitsUsed = nextSpecUsed;
    } else if (typeof m.gpVisitsTotal === "number" || typeof m.gpVisitsUsed === "number") {
      memberUpdatePayload.gpVisitsUsed = nextGpUsed;
    }

    tx.update(memberRef, memberUpdatePayload);

    tx.set(visitLogRef, {
      passId: cleanPassId,
      registeredPhone: cleanPhone,
      visitType: cleanVisitType,
      clinicId: String(clinicInfo.clinicId || ""),
      clinicName: String(clinicInfo.clinicName || ""),
      area: String(clinicInfo.area || ""),
      payoutAmount: 180,
      status: "unpaid",
      redeemedAt: serverTimestamp(),
      clinicPin: cleanPin,
    });

    const nextGpRemaining = Math.max(0, gpTotal - nextGpUsed);
    const nextSpecRemaining = Math.max(0, specTotal - nextSpecUsed);

    return {
      passId: cleanPassId,
      visitLogId: visitLogRef.id,
      visitType: cleanVisitType,
      memberName: String(m.name || m.primaryName || "Member"),
      planLabel: String(m.planLabel || m.planTier || "GOYOH Pass"),
      clinicName: String(clinicInfo.clinicName || ""),
      area: String(clinicInfo.area || ""),
      visitsRemaining: nextRemaining,
      visitsTotal: Number(
        m.visitsTotal ??
          (hasSplitQuotas ? gpTotal + specTotal : gpTotal)
      ),
      gpRemaining: nextGpRemaining,
      gpTotal,
      specialistRemaining: nextSpecRemaining,
      specialistTotal: specTotal,
    };
  });

  return result;
}

/**
 * 2b. Member Video Consult Request
 * Verifies Pass ID & registered 10-digit Indian mobile number against `members/{passId}`,
 * then logs a `pending` document in `consult_requests`.
 */
export async function submitVideoConsultRequest({
  passId,
  registeredPhone,
  patientName,
  symptoms,
}) {
  const cleanPassId = String(passId || "").trim().toUpperCase();
  const cleanPhone = normalizeIndianPhone(registeredPhone);
  const cleanPatientName = String(patientName || "").trim();
  const cleanSymptoms = String(symptoms || "").trim();

  if (!PASS_ID_REGEX.test(cleanPassId)) {
    throw new Error("Enter a valid Pass ID (e.g., GYH-8K4P9M).");
  }
  if (!INDIAN_MOBILE_REGEX.test(cleanPhone)) {
    throw new Error("Enter a valid registered 10-digit Indian mobile number.");
  }
  if (cleanPatientName.length < 2) {
    throw new Error("Enter the patient's name & age.");
  }
  if (cleanSymptoms.length < 2) {
    throw new Error("Describe symptoms, temperature, or report review needed.");
  }

  const memberSnap = await getDoc(doc(db, "members", cleanPassId));
  if (!memberSnap.exists()) {
    throw new Error(`Pass ID "${cleanPassId}" not found.`);
  }

  const m = memberSnap.data();
  if (m.active === false) {
    throw new Error(`Pass ${cleanPassId} is inactive.`);
  }
  if (isMemberExpired(m)) {
    throw new Error(`Pass ${cleanPassId} has expired.`);
  }
  if (!doesMemberMatchPhone(m, cleanPhone)) {
    throw new Error("Registered mobile number does not match this Pass ID.");
  }

  const requestRef = await addDoc(collection(db, "consult_requests"), {
    passId: cleanPassId,
    registeredPhone: cleanPhone,
    patientName: cleanPatientName,
    symptoms: cleanSymptoms,
    status: "pending",
    createdAt: serverTimestamp(),
  });

  return {
    requestId: requestRef.id,
    passId: cleanPassId,
    registeredPhone: cleanPhone,
    patientName: cleanPatientName,
    symptoms: cleanSymptoms,
  };
}

/**
 * 3. Live Clinics Subscription & Firebase Admin Clinic Manager
 */
export function subscribeClinics(onData, onError) {
  const q = query(collection(db, "clinics"), orderBy("clinicName", "asc"));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((c) => c.active !== false);
      onData(list);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}

export function watchAdminAuth(callback) {
  return onAuthStateChanged(auth, async (user) => {
    if (!user) {
      callback({ user: null, isAdmin: false });
      return;
    }
    try {
      const adminSnap = await getDoc(doc(db, "admins", user.uid));
      const isAdmin = Boolean(adminSnap.exists() && adminSnap.data().active === true);
      callback({ user, isAdmin });
    } catch {
      callback({ user, isAdmin: false });
    }
  });
}

export async function adminSignIn(email, password) {
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  const adminSnap = await getDoc(doc(db, "admins", cred.user.uid));
  if (!adminSnap.exists() || adminSnap.data().active !== true) {
    await signOut(auth);
    throw new Error("Signed in, but this account is not listed in admins/{uid}.");
  }
  return cred.user;
}

export async function adminSignOut() {
  await signOut(auth);
}

export async function addClinicToFirestore({
  clinicName,
  doctorName,
  specialty,
  area,
  lat,
  lng,
  landmark,
  timings,
  clinicPin,
}) {
  const cleanPin = String(clinicPin || "").trim();
  if (cleanPin.length < 4) {
    throw new Error("Reception Clinic PIN must be at least 4 characters.");
  }

  const clinicRef = doc(collection(db, "clinics"));
  const pinRef = doc(db, "clinic_pins", cleanPin);

  const batch = writeBatch(db);
  batch.set(clinicRef, {
    clinicName: clinicName.trim(),
    doctorName: doctorName.trim(),
    specialty: specialty.trim(),
    area,
    lat: Number(lat),
    lng: Number(lng),
    landmark: landmark.trim(),
    timings: timings.trim(),
    active: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  batch.set(pinRef, {
    clinicId: clinicRef.id,
    clinicName: clinicName.trim(),
    area,
    active: true,
    updatedAt: serverTimestamp(),
  });

  await batch.commit();
  return clinicRef.id;
}

export async function removeClinicFromFirestore(clinicId) {
  await deleteDoc(doc(db, "clinics", String(clinicId)));
}

export async function seedDefaultClinicsToFirestore(defaultClinics) {
  const batch = writeBatch(db);
  let addedCount = 0;
  for (const c of defaultClinics) {
    const docId = `seed-${c.id}`;
    const ref = doc(db, "clinics", docId);
    const existing = await getDoc(ref);
    if (existing.exists()) continue;
    batch.set(ref, {
      clinicName: c.clinicName,
      doctorName: c.doctorName,
      specialty: c.specialty,
      area: c.area,
      lat: Number(c.lat),
      lng: Number(c.lng),
      landmark: c.landmark,
      timings: c.timings,
      active: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    addedCount += 1;
  }
  if (addedCount > 0) {
    await batch.commit();
  }
  return addedCount;
}
