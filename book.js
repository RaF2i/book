import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Strip // and /* */ comments so .txt files can contain comments
function readJsonWithComments(filePath) {
  let text = fs.readFileSync(filePath, "utf-8");
  text = text.replace(/\/\*[\s\S]*?\*\//g, "");  // remove /* ... */
  text = text.replace(/\/\/.*$/gm, "");             // remove // ...
  return JSON.parse(text);
}

const CONFIG = readJsonWithComments(path.join(__dirname, "config.txt"));
const PORT_CODES = readJsonWithComments(path.join(__dirname, "port_codes.txt"));

const BASE_URL = "https://oga.fasah.sa";
const CREATE_URL = `${BASE_URL}/api/zatca-tas/v2/appointment/transit/create`;
const PURPOSE_TRANSIT = "6";

// Returns the appointment date as a string.
// If appt.DATE is set (non-empty YYYY-MM-DD), uses that.
// Otherwise falls back to tomorrow.
function resolveDate(appt) {
  if (appt.DATE && appt.DATE.trim()) {
    // Expect YYYY-MM-DD from config
    const parts = appt.DATE.trim().split("-");
    if (parts.length === 3) {
      return { dash: appt.DATE.trim(), slash: parts.join("/") };
    }
  }
  // Fallback: tomorrow
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return { dash: `${y}-${m}-${day}`, slash: `${y}/${m}/${day}` };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let rateLimitUntil = 0;
let rateLimitLevel = 0;
const RATE_LIMIT_DELAYS = [2000, 2700, 3200];

async function waitForRateLimit(log) {
  while (Date.now() < rateLimitUntil) {
    const remaining = Math.ceil((rateLimitUntil - Date.now()) / 1000);
    log(`${C.yellow}⏳ Global rate-limit cooldown active — waiting ${remaining}s...${C.reset}`);
    await sleep(Math.min(remaining * 1000, 5000));
  }
}

function handleRateLimit(errMsg, log, prefix) {
  const level = Math.min(rateLimitLevel, RATE_LIMIT_DELAYS.length - 1);
  const delay = RATE_LIMIT_DELAYS[level];
  rateLimitLevel = Math.min(rateLimitLevel + 1, RATE_LIMIT_DELAYS.length - 1);
  rateLimitUntil = Date.now() + delay;
  log(`${C.red}🚫 ${prefix} Rate limit engaged — cooling down for ${Math.round(delay / 1000)}s (level ${level + 1}/${RATE_LIMIT_DELAYS.length})${C.reset}`);
}

function onSuccessAfterRateLimit() {
  if (rateLimitLevel > 0) rateLimitLevel--;
}

const C = {
  green: "\x1b[32m",
  blue: "\x1b[34m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  reset: "\x1b[0m",
};

function ts() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function extractErrorMessage(data, fallback) {
  if (!data) return fallback;
  if (typeof data === "string") return data;
  if (data.message) return data.message;
  if (data.error) return data.error;
  if (Array.isArray(data.errors) && data.errors.length) {
    return data.errors[0]?.message || data.errors[0];
  }
  return fallback;
}

// ====== Fetch zone schedule (zone_schedule_id) with retry ======
async function fetchZoneSchedule(portCode, appt, cookieHeader, log) {
  const url = `${BASE_URL}/api/zatca-tas/v2/zone/schedule/land?departure=AGF&arrival=${portCode}&type=TRANSIT&economicOperator=`;

  const targetDate = resolveDate(appt).dash;
  const targetTime = appt.APPOINTMENT_TIME;
  const targetFrom = `${targetDate} ${targetTime}`;

  const headers = {
    accept: "application/json",
    "content-type": "application/json; charset=utf-8",
    cookie: cookieHeader,
    referer: `${BASE_URL}/en/transporter/2.0/`,
    token: appt._token,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
    "accept-language": "en",
  };

  let attempt = 0;
  while (true) {
    attempt += 1;
    await waitForRateLimit(log);
    log(`${C.yellow}→ [getting schedule #${attempt}]${C.reset} GET ${url}`);

    let res;
    let data = null;
    try {
      res = await fetch(url, { headers });
      const text = await res.text();
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    } catch (err) {
      log(`${C.red}✗ ${C.yellow}[getting schedule #${attempt}]${C.red} Schedule API: ${err.message}${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    if (!res.ok) {
      const errMsg = extractErrorMessage(data, `HTTP ${res.status}`);
      if (/rate\s*limit/i.test(errMsg)) {
        handleRateLimit(errMsg, log, `${C.yellow}[schedule #${attempt}]${C.red}`);
        continue;
      }
      log(`${C.red}✗ ${C.yellow}[getting schedule #${attempt}]${C.red} Schedule API: ${errMsg}${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    if (data && data.success === false) {
      const errMsg = extractErrorMessage(data, "API returned success=false");
      if (/rate\s*limit/i.test(errMsg)) {
        handleRateLimit(errMsg, log, `${C.yellow}[schedule #${attempt}]${C.red}`);
        continue;
      }
      log(`${C.red}✗ ${C.yellow}[getting schedule #${attempt}]${C.red} Schedule API: ${errMsg}${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    const schedules = data?.schedules;
    if (!schedules || schedules.length === 0) {
      onSuccessAfterRateLimit();
      log(`${C.blue}✗ ${C.yellow}[getting schedule #${attempt}]${C.blue} No schedules available${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    const slot = schedules.find((s) => s.schedule_from === targetFrom);
    if (!slot) {
      onSuccessAfterRateLimit();
      const from = schedules[0]?.schedule_from;
      const to = schedules[schedules.length - 1]?.schedule_from;
      log(`${C.blue}✗ ${C.yellow}[getting schedule #${attempt}]${C.blue} No slot matching "${targetFrom}" (available: ${from} → ${to})${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    onSuccessAfterRateLimit();
    log(`${C.green}✓ Matched slot: ${slot.schedule_from} -> ${slot.schedule_to} (id=${slot.zone_schedule_id})${C.reset}`);
    return slot.zone_schedule_id;
  }
}

// ====== Fetch truck info ======
async function fetchTruckInfo(portCode, appt, cookieHeader, log) {
  const appointmentTime = resolveDate(appt).slash;
  const url = `${BASE_URL}/api/zatca-fleet/v2/truck/verified/all/forAdd?port=${portCode}&appointmentTime=${appointmentTime}&page=1&size=10&order=desc&sortby=plateNumberEn&q=${appt.PLATE_NUMBER}`;

  log(`→ GET ${url}`);

  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "content-type": "application/json; charset=utf-8",
      cookie: cookieHeader,
      referer: `${BASE_URL}/en/transporter/2.0/`,
      token: appt._token,
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
      "accept-language": "en",
    },
  });

  if (!res.ok) throw new Error(`Fleet API returned HTTP ${res.status}`);

  const data = await res.json();
  const trucks = data.content;
  log(`← Fleet API content:`);
  if (trucks && trucks.length > 0) {
    trucks.forEach((t, i) => log(`   [${i}] plate=${t.plateNumberEn}, chassis=${t.chassisNo}, vehicleSeq=${t.vehicleSequenceNumber}`));
  } else {
    log(`   (empty)`);
  }
  if (!trucks || trucks.length === 0) {
    throw new Error(`No truck found for plate "${appt.PLATE_NUMBER}".`);
  }

  // If VEHICLE_SEQUENCE_NUMBER is set, match by it; otherwise take the first
  let truck;
  if (appt.VEHICLE_SEQUENCE_NUMBER && String(appt.VEHICLE_SEQUENCE_NUMBER).trim()) {
    const targetSeq = String(appt.VEHICLE_SEQUENCE_NUMBER).trim();
    truck = trucks.find((t) => String(t.vehicleSequenceNumber) === targetSeq);
    if (!truck) {
      throw new Error(
        `No truck matching plate "${appt.PLATE_NUMBER}" AND vehicleSequenceNumber "${targetSeq}". ` +
        `Available: ${trucks.map((t) => t.vehicleSequenceNumber).join(", ")}`
      );
    }
    log(`→ Matched by vehicleSequenceNumber: ${targetSeq}`);
  } else {
    truck = trucks[0];
    if (trucks.length > 1) {
      log(`   ⚠ ${trucks.length} trucks matched (no VEHICLE_SEQUENCE_NUMBER in config) — first selected.`);
    }
  }

  log(`→ Using truck: plate=${truck.plateNumberEn}, chassis=${truck.chassisNo}, vehicleSeq=${truck.vehicleSequenceNumber}, country=${truck.plateCountry}`);
  return truck;
}

// ====== Load cookies + extract JWT (shared across all appointments) ======
function loadAuth() {
  const raw = JSON.parse(
    fs.readFileSync(path.join(__dirname, "cookies.txt"), "utf-8"),
  );

  const cookieHeader = raw.map((c) => `${c.name}=${c.value}`).join("; ");
  const fsession = raw.find((c) => c.name === "fsession");
  if (!fsession) throw new Error("fsession cookie not found in cookies.txt");
  const token = decodeURIComponent(fsession.value);

  return { cookieHeader, token };
}

// ====== Build payload ======
function buildPayload(portCode, zoneScheduleId, truckInfo, appt) {
  return {
    port_code: portCode,
    zone_schedule_id: zoneScheduleId,
    purpose: PURPOSE_TRANSIT,
    cargo_type: "",
    declaration_number: appt.DECLARATION_NUMBER,
    bayan_appointment: {},
    fleet_info: [
      {
        licenseNo: appt.LICENSE_NUMBER,
        plateCountry: truckInfo.plateCountry,
        residentCountry: appt.RESIDENT_COUNTRY,
        vehicleSequenceNumber: truckInfo.vehicleSequenceNumber,
        chassisNo: truckInfo.chassisNo,
      },
    ],
  };
}

// ====== Book a single appointment ======
async function bookAppointment(appt, index, cookieHeader, token) {
  // Tag all logs with appointment index
  const tag = `[${appt.LABEL || `Appointment ${index + 1}`}]`;
  const log = (...args) => console.log(`[${ts()}] ${tag}`, ...args);

  // Attach token to appt for inner functions
  appt._token = token;

  const portCode = PORT_CODES[String(appt.ARRIVAL_PORT)];
  if (!portCode) {
    throw new Error(`Unknown port_code for ARRIVAL_PORT=${appt.ARRIVAL_PORT}. Update port_codes.txt.`);
  }

  log(`Starting: port=${appt.ARRIVAL_PORT}, decl=${appt.DECLARATION_NUMBER}, time=${appt.APPOINTMENT_TIME}, plate=${appt.PLATE_NUMBER}`);

  // 1. Fetch zone schedule
  const zoneScheduleId = await fetchZoneSchedule(portCode, appt, cookieHeader, log);

  // 2. Fetch truck details
  const truckInfo = await fetchTruckInfo(portCode, appt, cookieHeader, log);

  const payload = buildPayload(portCode, zoneScheduleId, truckInfo, appt);

  const postHeaders = {
    accept: "application/json",
    "content-type": "application/json",
    cookie: cookieHeader,
    origin: BASE_URL,
    referer: `${BASE_URL}/en/transporter/2.0/`,
    token,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
    "accept-language": "en",
  };

  // 3. POST create — retry forever with adaptive backoff
  rateLimitLevel = 0;
  let attempt = 0;
  while (true) {
    attempt += 1;
    await waitForRateLimit(log);
    log(`${C.yellow}→ [submitting #${attempt}]${C.reset} POST ${CREATE_URL}`);
    log(`${C.cyan}→ Payload: ${JSON.stringify(payload)}${C.reset}`);

    let res;
    let text = "";
    try {
      res = await fetch(CREATE_URL, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify(payload),
      });
      text = await res.text();
    } catch (err) {
      log(`${C.red}✗ ${C.yellow}[submitting #${attempt}]${C.red} ${err.message}${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    log(`← Status: ${res.status}`);

    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }

    if (body !== null) {
      log(`← Response: ${JSON.stringify(body)}`);
    } else {
      log(`← Response: ${text}`);
    }

    if (!res.ok) {
      const errMsg = extractErrorMessage(body, `HTTP ${res.status}`);
      if (/rate\s*limit/i.test(errMsg)) {
        handleRateLimit(errMsg, log, `${C.yellow}[submitting #${attempt}]${C.red}`);
        continue;
      }
      log(`${C.red}✗ ${C.yellow}[submitting #${attempt}]${C.red} ${errMsg}${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    if (body && body.success === false) {
      const errMsg = extractErrorMessage(body, "API returned success=false");
      if (/rate\s*limit/i.test(errMsg)) {
        handleRateLimit(errMsg, log, `${C.yellow}[submitting #${attempt}]${C.red}`);
        continue;
      }
      log(`${C.red}✗ ${C.yellow}[submitting #${attempt}]${C.red} ${errMsg}${C.reset}`);
      log(`   Retrying in 2s...`);
      await sleep(2000);
      continue;
    }

    onSuccessAfterRateLimit();
    log(`${C.green}\n✓ Created OK${C.reset}`);
    return body;
  }
}

// ====== Run all appointments in parallel ======
const appointments = CONFIG.APPOINTMENTS;
if (!appointments || appointments.length === 0) {
  console.error("No APPOINTMENTS found in config.txt");
  process.exit(1);
}

console.log(`[${ts()}] ═══════════════════════════════════════════`);
console.log(`[${ts()}] Booking ${appointments.length} appointment(s) in parallel`);
console.log(`[${ts()}] ═══════════════════════════════════════════\n`);

const { cookieHeader, token } = loadAuth();

const results = await Promise.allSettled(
  appointments.map((appt, i) => bookAppointment(appt, i, cookieHeader, token))
);

console.log(`\n[${ts()}] ═══════════════════════════════════════════`);
console.log(`[${ts()}] RESULTS:`);
results.forEach((r, i) => {
  const label = appointments[i].LABEL || `Appointment ${i + 1}`;
  if (r.status === "fulfilled") {
    console.log(`  ✓ ${label} — success`);
  } else {
    console.log(`  ✗ ${label} — failed: ${r.reason?.message || r.reason}`);
  }
});
console.log(`[${ts()}] ═══════════════════════════════════════════`);

const failures = results.filter((r) => r.status === "rejected");
if (failures.length > 0) {
  process.exit(1);
}
