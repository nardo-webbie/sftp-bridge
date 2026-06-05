require("dotenv").config();
const SftpClient = require("ssh2-sftp-client");
const fetch      = require("node-fetch");
const express    = require("express");

const app = express();
app.use(express.json());

// ============================================================
// CONFIGURATIE (via environment variables op Render)
// ============================================================
const CONFIG = {
  // SFTP
  SFTP_HOST:       process.env.SFTP_HOST,
  SFTP_PORT:       parseInt(process.env.SFTP_PORT || "22"),
  SFTP_USER:       process.env.SFTP_USER,
  SFTP_PASSWORD:   process.env.SFTP_PASSWORD,
  SFTP_PRIVATE_KEY:process.env.SFTP_PRIVATE_KEY || null,  // optioneel: SSH key als string
  SFTP_INBOX:      process.env.SFTP_INBOX      || "/inbox",       // map met nieuwe JSON's
  SFTP_PROCESSED:  process.env.SFTP_PROCESSED  || "/processed",   // map na verwerking

  // GAS webhook
  GAS_WEBHOOK_URL: process.env.GAS_WEBHOOK_URL,

  // Polling interval als fallback (ms) — normaal triggert de SFTP zelf
  POLL_INTERVAL_MS: parseInt(process.env.POLL_INTERVAL_MS || "60000"),

  // Optionele auth token om de bridge zelf te beveiligen
  BRIDGE_SECRET:   process.env.BRIDGE_SECRET || null,
};

// ============================================================
// SFTP → GAS verwerking
// ============================================================
async function processInbox() {
  const sftp = new SftpClient();
  const results = { processed: [], errors: [] };

  try {
    // Verbinding maken
    const connectOptions = {
      host:     CONFIG.SFTP_HOST,
      port:     CONFIG.SFTP_PORT,
      username: CONFIG.SFTP_USER,
    };

    if (CONFIG.SFTP_PRIVATE_KEY) {
      connectOptions.privateKey = CONFIG.SFTP_PRIVATE_KEY;
    } else {
      connectOptions.password = CONFIG.SFTP_PASSWORD;
    }

    await sftp.connect(connectOptions);
    console.log(`[${now()}] ✅ SFTP verbonden met ${CONFIG.SFTP_HOST}`);

    // Zorg dat /processed map bestaat
    const processedExists = await sftp.exists(CONFIG.SFTP_PROCESSED);
    if (!processedExists) {
      await sftp.mkdir(CONFIG.SFTP_PROCESSED, true);
      console.log(`[${now()}] 📁 Map aangemaakt: ${CONFIG.SFTP_PROCESSED}`);
    }

    // Lijst alle JSON-bestanden in inbox
    const files = await sftp.list(CONFIG.SFTP_INBOX);
    const jsonFiles = files.filter(f => f.type === "-" && f.name.endsWith(".json"));

    if (jsonFiles.length === 0) {
      console.log(`[${now()}] 📭 Geen nieuwe JSON-bestanden in ${CONFIG.SFTP_INBOX}`);
      await sftp.end();
      return results;
    }

    console.log(`[${now()}] 📬 ${jsonFiles.length} bestand(en) gevonden`);

    // Verwerk elk bestand
    for (const file of jsonFiles) {
      const inboxPath     = `${CONFIG.SFTP_INBOX}/${file.name}`;
      const processedPath = `${CONFIG.SFTP_PROCESSED}/${file.name}`;

      try {
        console.log(`[${now()}] 📄 Verwerken: ${file.name}`);

        // Lees bestand als buffer en zet om naar string
        const buffer  = await sftp.get(inboxPath);
        const content = buffer.toString("utf-8");

        // Valideer JSON
        let payload;
        try {
          payload = JSON.parse(content);
        } catch (parseErr) {
          throw new Error(`Ongeldige JSON in ${file.name}: ${parseErr.message}`);
        }

        // Stuur naar GAS webhook
        const gasResponse = await sendToGas(payload, file.name);

        if (!gasResponse.success) {
          throw new Error(`GAS fout: ${gasResponse.error || JSON.stringify(gasResponse)}`);
        }

        // Verplaats naar /processed
        await sftp.rename(inboxPath, processedPath);
        console.log(`[${now()}] ✅ Verplaatst naar ${processedPath}`);
        console.log(`[${now()}]    PDF: ${gasResponse.pdfUrl}`);
        console.log(`[${now()}]    XML: ${gasResponse.xmlUrl}`);

        results.processed.push({
          file:    file.name,
          pdfUrl:  gasResponse.pdfUrl,
          xmlUrl:  gasResponse.xmlUrl,
          msgId:   gasResponse.messageId,
        });

      } catch (fileErr) {
        console.error(`[${now()}] ❌ Fout bij ${file.name}: ${fileErr.message}`);
        results.errors.push({ file: file.name, error: fileErr.message });
      }
    }

    await sftp.end();

  } catch (connErr) {
    console.error(`[${now()}] ❌ SFTP verbindingsfout: ${connErr.message}`);
    try { await sftp.end(); } catch(_) {}
    results.errors.push({ file: "CONNECTION", error: connErr.message });
  }

  return results;
}

// ============================================================
// POST naar GAS webhook
// ============================================================
async function sendToGas(payload, filename) {
  const body = JSON.stringify(payload);

  const response = await fetch(CONFIG.GAS_WEBHOOK_URL, {
    method:  "POST",
    headers: {
      "Content-Type":   "application/json",
      "Content-Length": Buffer.byteLength(body).toString(),
      "X-Source-File":  filename,
    },
    body,
    redirect: "follow",
  });

  if (!response.ok) {
    throw new Error(`GAS HTTP ${response.status}`);
  }

  return response.json();
}

// ============================================================
// EXPRESS ENDPOINTS
// ============================================================

// Health check — Render vereist dit om de service actief te houden
app.get("/", (req, res) => {
  res.json({ status: "ok", service: "sftp-bridge", time: now() });
});

// Trigger endpoint — SFTP-server roept dit aan bij nieuw bestand
// Beveilig dit met BRIDGE_SECRET in de Authorization header
app.post("/trigger", async (req, res) => {
  // Optionele authenticatie
  if (CONFIG.BRIDGE_SECRET) {
    const auth = req.headers["authorization"];
    if (auth !== `Bearer ${CONFIG.BRIDGE_SECRET}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }

  console.log(`[${now()}] 🔔 Trigger ontvangen`);

  try {
    const results = await processInbox();
    res.json({ success: true, ...results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Handmatige poll endpoint (handig voor testen)
app.get("/poll", async (req, res) => {
  if (CONFIG.BRIDGE_SECRET) {
    const auth = req.headers["authorization"];
    if (auth !== `Bearer ${CONFIG.BRIDGE_SECRET}`) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }

  try {
    const results = await processInbox();
    res.json({ success: true, ...results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[${now()}] 🚀 SFTP Bridge gestart op poort ${PORT}`);
  console.log(`[${now()}] 📂 Inbox:     ${CONFIG.SFTP_INBOX}`);
  console.log(`[${now()}] 📦 Processed: ${CONFIG.SFTP_PROCESSED}`);
  console.log(`[${now()}] 🔗 GAS URL:   ${CONFIG.GAS_WEBHOOK_URL}`);
});

// Fallback polling als de SFTP-server geen trigger kan sturen
if (process.env.ENABLE_POLLING === "true") {
  console.log(`[${now()}] ⏱️  Polling actief elke ${CONFIG.POLL_INTERVAL_MS / 1000}s`);
  setInterval(async () => {
    await processInbox();
  }, CONFIG.POLL_INTERVAL_MS);
}

function now() {
  return new Date().toISOString();
}
