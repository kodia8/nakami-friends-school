
const express = require("express");
const admin = require("firebase-admin");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

// Allow requests from the public school website
const allowedOrigins = [
  "https://nakami-friends-school.onrender.com"
];

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// Firebase Admin connection using a private environment variable
try {
  const serviceAccount = JSON.parse(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  );

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
} catch (error) {
  console.error("Firebase configuration error:", error.message);
  process.exit(1);
}

const db = admin.firestore();

// Basic request limit
const requests = new Map();

function limitRequests(req, res, next) {
  const ip = req.ip;
  const now = Date.now();
  const record = requests.get(ip);

  if (!record || now - record.start > 10 * 60 * 1000) {
    requests.set(ip, { start: now, count: 1 });
  } else {
    record.count++;

    if (record.count > 20) {
      return res.status(429).json({
        error: "Too many requests. Please try again later."
      });
    }
  }

  next();
}

app.get("/", (req, res) => {
  res.send("Nakami Friends School admission service is running.");
});

app.get("/api/admission/:reference", limitRequests, async (req, res) => {
  try {
    const reference = String(req.params.reference)
      .trim()
      .toUpperCase();

    if (!/^[A-Z0-9]{8}$/.test(reference)) {
      return res.status(400).json({
        error: "Enter a valid 8-character reference number."
      });
    }

    const document = await db
      .collection("admissions")
      .doc(reference)
      .get();

    if (!document.exists) {
      return res.status(404).json({
        error: "No application was found. Check your reference number."
      });
    }

    const data = document.data();

    return res.json({
      studentName: data.studentName || "",
      status: data.status || "PENDING",
      adminMessage: data.adminMessage || "",
      reportingDate: data.reportingDate || ""
    });

  } catch (error) {
    console.error("Admission lookup error:", error);

    return res.status(500).json({
      error: "Unable to check admission status. Please try again."
    });
  }
});

app.listen(PORT, () => {
  console.log(`Admission service running on port ${PORT}`);
});
