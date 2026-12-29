import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import path from "node:path";
import { OAuth2Client } from "google-auth-library";

const { GEMINI_API_KEY, GOOGLE_CLIENT_ID, JWT_SECRET, PORT = 3000,
  GEMINI_MODEL = "gemini-3.5-flash-lite" } = process.env;
if (!GEMINI_API_KEY || !GOOGLE_CLIENT_ID || !JWT_SECRET) throw new Error("Fill all values in .env");

const web = import.meta.dirname;
const google = new OAuth2Client(GOOGLE_CLIENT_ID);
const app = express();
app.use(express.json({ limit: "8mb" }), cookieParser());

const userOf = (req) => { try { return jwt.verify(req.cookies.session, JWT_SECRET); } catch { return null; } };

app.get("/", (req, res) => userOf(req) ? res.redirect("/chat") : res.sendFile(path.join(web, "index.html")));
app.get("/chat", (req, res) => userOf(req) ? res.sendFile(path.join(web, "chat.html")) : res.redirect("/"));
app.get("/style.css", (req, res) => res.sendFile(path.join(web, "style.css")));
app.get("/privacy", (req, res) => res.sendFile(path.join(web, "privacy.html")));
app.get("/config", (req, res) => res.json({ clientId: GOOGLE_CLIENT_ID }));

app.post("/auth/google", async (req, res) => {
  try {
    const ticket = await google.verifyIdToken({ idToken: req.body.credential, audience: GOOGLE_CLIENT_ID });
    const { sub, name } = ticket.getPayload();
    res.cookie("session", jwt.sign({ sub, name }, JWT_SECRET, { expiresIn: "7d" }), {
      httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 7 * 864e5,
    });
    res.json({ ok: true });
  } catch { res.status(401).json({ error: "Google sign-in failed. Please try again." }); }
});

app.post("/logout", (req, res) => res.clearCookie("session").json({ ok: true }));

const hits = new Map(); // 10 messages per minute per user
app.post("/api/chat", async (req, res) => {
  const user = userOf(req);
  if (!user) return res.status(401).json({ error: "Please sign in again." });

  const recent = (hits.get(user.sub) || []).filter((t) => Date.now() - t < 60000);
  if (recent.length >= 10) return res.status(429).json({ error: "Too many messages. Wait a minute." });
  hits.set(user.sub, [...recent, Date.now()]);

  const history = Array.isArray(req.body.history) ? req.body.history.slice(-11) : [];
  const contents = history.map((m) => ({
    role: m.role === "model" ? "model" : "user",
    parts: [{ text: String(m.text).slice(0, 4000) }],
  }));
    const f = req.body.file;
  if (f && contents.length) contents.at(-1).parts.push({ inlineData: { mimeType: String(f.type), data: String(f.data) } });
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: "You are NOODLE, a friendly, helpful AI assistant. Reply in the user's language. Use plain text without markdown.." }] },
        contents,
      }),
    });
    if (!r.ok) {
      console.error(await r.text());
      return res.status(r.status).json({ error: r.status === 429 ? "Free limit reached. Try again later." : "NOODLE could not reply." });
    }
    res.type("text/plain; charset=utf-8");
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of r.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines.filter((l) => l.startsWith("data: "))) {
        const parts = JSON.parse(line.slice(6)).candidates?.[0]?.content?.parts || [];
        res.write(parts.map((p) => p.text || "").join(""));
      }
    }
    res.end();
  } catch (e) {
    console.error(e);
    if (res.headersSent) return res.end();
    res.status(502).json({ error: "Network problem. Try again." });
  }
});

const images = new Map(); // 5 images per user per day
app.post("/api/image", async (req, res) => {
  const user = userOf(req);
  if (!user) return res.status(401).json({ error: "Please sign in again." });
  const { CF_ACCOUNT_ID, CF_API_TOKEN } = process.env;
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) return res.status(503).json({ error: "Image service is not set up." });
  const key = user.sub + new Date().toISOString().slice(0, 10);
  const used = images.get(key) || 0;
  if (used >= 5) return res.status(429).json({ error: "You used today's 5 images." });
  images.set(key, used + 1);
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`, {
      method: "POST",
      headers: { Authorization: `Bearer ${CF_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: String(req.body.prompt || "").slice(0, 2000), steps: 4 }),
    });
    const data = await r.json();
    if (!data.success) throw new Error(JSON.stringify(data.errors));
    res.json({ image: "data:image/jpeg;base64," + data.result.image });
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: "Could not create the image." });
  }
});

app.listen(PORT, () => console.log(`NOODLE running: http://localhost:${PORT}`));
