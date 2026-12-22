/**
 * api/quiz_engine.js
 * @huquqmindBot uchun to'liq @QuizBot uslubidagi serverless Quiz moduli (Node.js 18+).
 *
 * - Tashqi kutubxonalarsiz ishlaydi (native fetch).
 * - Vercel serverless cheklovlariga mos: sleep()/while True yo'q, holat Supabase'da.
 * - Frontend va mavjud Supabase jadvallariga tegilmaydi.
 *
 * Kerakli Vercel Environment Variables:
 *   BOT_TOKEN      — Telegram bot tokeni
 *   BOT_USERNAME   — @ belgisiz (standart: huquqmindBot)
 *   SUPABASE_URL   — https://gmfvatnmwljdvhykztep.supabase.co
 *   SUPABASE_KEY   — Supabase service_role kaliti
 *   ADMIN_IDS      — Vergul bilan ajratilgan admin Telegram ID lari
 */

import { parseQuizTxt, formatParseErrors } from "./quiz_parser.js";

const DEFAULT_FOOTER_TEXT =
  "⚖️ Huquqshunoslik bo‘yicha bepul qo‘llanmalar, yangi testlar va muhim qonun tahlillari uchun kanalimizga obuna bo‘ling:\n" +
  "👉 @huququstoz — huquq yo‘lidagi do‘stingiz!";
const DEFAULT_FOOTER_URL = "https://t.me/huququstoz";
const BROADCAST_BATCH_SIZE = 60;
const BROADCAST_CONCURRENCY = 20;
const EFFECT_CONFETTI = "5046509860389126442"; // 🎉 Telegram confetti effekti (faqat private chat)
const EFFECT_FIRE = "5104841245755180586"; // 🔥 Olov effekti (100% natija uchun)

// =============================================================================
// ENV HELPERS
// =============================================================================

function env(name, fallback = "") {
  return String(process.env[name] || fallback).trim();
}


function buildShareUrl(quizId, title = "") {
  const link = `https://t.me/${botUsername()}?start=quiz_${quizId}`;
  const shareText = title
    ? `🎯 "${title}" testini yechib ko‘ring!`
    : "🎯 Yangi huquqiy testni yechib ko‘ring!";
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`;
}

function botUsername() {
  return env("BOT_USERNAME", "huquqmindBot").replace(/^@/, "");
}

function adminIds() {
  const raw = env("ADMIN_IDS", "");
  const set = new Set();
  for (const part of raw.split(",")) {
    const clean = part.trim();
    if (/^\d+$/.test(clean)) set.add(Number(clean));
  }
  return set;
}

function isAdmin(userId) {
  return adminIds().has(Number(userId));
}

// =============================================================================
// TELEGRAM API HELPERS
// =============================================================================

async function tgCall(method, payload) {
  const token = env("BOT_TOKEN");
  const url = `https://api.telegram.org/bot${token}/${method}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await res.json();
  } catch (err) {
    return { ok: false, description: String(err) };
  }
}

async function tgDownloadFile(fileId) {
  const info = await tgCall("getFile", { file_id: fileId });
  if (!info.ok || !info.result || !info.result.file_path) return null;
  const token = env("BOT_TOKEN");
  const url = `https://api.telegram.org/file/bot${token}/${info.result.file_path}`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

function tgSend(chatId, text, replyMarkup = null, messageEffectId = null) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  if (messageEffectId && Number(chatId) > 0) {
    payload.message_effect_id = messageEffectId;
  }
  return tgCall("sendMessage", payload);
}

function tgEdit(chatId, messageId, text, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgCall("editMessageText", payload);
}

function tgAnswerCb(callbackId, text = "", showAlert = false) {
  const payload = { callback_query_id: callbackId };
  if (text) {
    payload.text = text.slice(0, 200);
    payload.show_alert = showAlert;
  }
  return tgCall("answerCallbackQuery", payload);
}

// =============================================================================
// SUPABASE REST HELPERS
// =============================================================================

function sbHeaders(prefer = "return=representation") {
  const key = env("SUPABASE_KEY") || env("SUPABASE_SERVICE_ROLE_KEY");
  const headers = {
    "Content-Type": "application/json",
    apikey: key,
    Prefer: prefer,
  };
  // Yangi Supabase sb_secret_/sb_publishable_ kalitlari JWT emas — faqat apikey bilan yuboriladi.
  if (key && !key.startsWith("sb_")) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function sbBase() {
  return env("SUPABASE_URL").replace(/\/+$/, "");
}

async function sbSelect(table, query = "") {
  const url = `${sbBase()}/rest/v1/${table}${query ? `?${query}` : ""}`;
  try {
    const res = await fetch(url, { method: "GET", headers: sbHeaders("return=minimal") });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function sbInsert(table, body) {
  const url = `${sbBase()}/rest/v1/${table}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: sbHeaders("return=representation"),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`Supabase INSERT ${table} failed:`, res.status, errBody);
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

async function sbUpsert(table, body, onConflict) {
  const url = `${sbBase()}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: sbHeaders("resolution=merge-duplicates,return=representation"),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`Supabase INSERT ${table} failed:`, res.status, errBody);
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

async function sbUpdate(table, query, values) {
  const url = `${sbBase()}/rest/v1/${table}?${query}`;
  try {
    const res = await fetch(url, {
      method: "PATCH",
      headers: sbHeaders("return=representation"),
      body: JSON.stringify(values),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`Supabase INSERT ${table} failed:`, res.status, errBody);
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

async function sbDelete(table, query) {
  const url = `${sbBase()}/rest/v1/${table}?${query}`;
  try {
    const res = await fetch(url, { method: "DELETE", headers: sbHeaders("return=minimal") });
    return res.ok;
  } catch {
    return false;
  }
}

// =============================================================================
// SETTINGS & FSM (IN quiz_settings — STRICTLY 5 TABLES)
// =============================================================================

async function getSetting(key, fallback = "") {
  const rows = await sbSelect("quiz_settings", `key=eq.${encodeURIComponent(key)}&select=value`);
  return rows.length > 0 ? String(rows[0].value ?? fallback) : fallback;
}

async function setSetting(key, value) {
  await sbUpsert("quiz_settings", { key, value: String(value) }, "key");
}

async function getFsm(userId) {
  const raw = await getSetting(`fsm:${userId}`, "");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function setFsm(userId, state) {
  await setSetting(`fsm:${userId}`, JSON.stringify(state));
}

async function clearFsm(userId) {
  await sbDelete("quiz_settings", `key=eq.${encodeURIComponent(`fsm:${userId}`)}`);
}

// =============================================================================
// USER & MANDATORY CHANNEL CHECK
// =============================================================================

async function ensureUser(user) {
  const uid = Number(user.id);
  const fullName = [user.first_name || "", user.last_name || ""].filter(Boolean).join(" ").trim() || "Foydalanuvchi";
  const username = user.username || "";
  const existing = await sbSelect("quiz_users", `user_id=eq.${uid}`);
  if (existing.length > 0) return existing[0];
  const created = await sbUpsert(
    "quiz_users",
    { user_id: uid, full_name: fullName, username, is_banned: false },
    "user_id"
  );
  return Array.isArray(created) && created[0]
    ? created[0]
    : { user_id: uid, full_name: fullName, username, is_banned: false };
}

async function checkRequiredChannel(userId, chatId) {
  const channel = (await getSetting("required_channel", "")).trim();
  if (!channel || isAdmin(userId)) return true;
  const res = await tgCall("getChatMember", { chat_id: channel, user_id: userId });
  const status = res?.result?.status || "";
  if (["creator", "administrator", "member", "restricted"].includes(status)) return true;
  const clean = channel.replace(/^@/, "");
  await tgSend(chatId, `📢 Quizdan foydalanish uchun avval kanalimizga obuna bo‘ling:\n👉 ${channel}`, {
    inline_keyboard: [
      [{ text: "📢 Kanalga obuna bo‘lish", url: `https://t.me/${clean}` }],
      [{ text: "✅ Obunani tekshirish", callback_data: "quiz:menu" }],
    ],
  });
  return false;
}

// =============================================================================
// MENUS
// =============================================================================

async function sendUserMenu(chatId, userId, messageId = null) {
  const text =
    "🎯 <b>QuizBot bo‘limi</b>\n\n" +
    "Oddiy <code>.txt</code> fayl yuborib, bir necha soniyada o‘z testingizni yarating " +
    "yoki tayyor ommaviy testlarni yeching.";
  const rows = [
    [{ text: "➕ Yangi quiz yaratish", callback_data: "quiz:new" }],
    [{ text: "📂 Mening quizlarim", callback_data: "quiz:my:0" }],
    [{ text: "🌐 Ommaviy quizlar", callback_data: "quiz:public:0" }],
    [{ text: "🏆 Mening natijalarim", callback_data: "quiz:results" }],
  ];
  if (isAdmin(userId)) rows.push([{ text: "🛠 Admin panel", callback_data: "quiz:admin" }]);
  const kb = { inline_keyboard: rows };
  return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
}

async function sendAdminMenu(chatId, messageId = null) {
  const text = "🛠 <b>Admin panel (@huquqmindBot QuizBot)</b>\nKerakli bo‘limni tanlang:";
  const kb = {
    inline_keyboard: [
      [{ text: "📊 Statistika", callback_data: "quiz:admin_stats" }],
      [{ text: "✅ Ommaviy quizlar boshqaruvi", callback_data: "quiz:admin_public:0" }],
      [{ text: "📣 Reklama tarqatish", callback_data: "quiz:admin_broadcast" }],
      [{ text: "✏️ Yakuniy reklama matnini tahrirlash", callback_data: "quiz:admin_footer" }],
      [{ text: "👥 Foydalanuvchilar nazorati", callback_data: "quiz:admin_users:0" }],
      [{ text: "📢 Majburiy obuna sozlamasi", callback_data: "quiz:admin_channel" }],
      [{ text: "⬅️ Foydalanuvchi menyusi", callback_data: "quiz:menu" }],
    ],
  };
  return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
}

// =============================================================================
// QUIZ CREATION FLOW
// =============================================================================

async function promptNewQuiz(chatId, userId) {
  await clearFsm(userId);
  await setFsm(userId, { step: "await_txt" });
  const sample =
    "Savol: O‘zbekiston Respublikasining Konstitutsiyasi qachon qabul qilingan?\n" +
    "A) 1991-yil 1-sentabr\n" +
    "B) 1992-yil 8-dekabr *\n" +
    "C) 1993-yil 2-mart\n" +
    "D) 1990-yil 20-iyun\n" +
    "Izoh: Konstitutsiya 1992-yil 8-dekabrda qabul qilingan.";
  await tgSend(
    chatId,
    `📄 <b>Yangi quiz yaratish</b>\n\nSavollar yozilgan <code>.txt</code> faylni yuboring <b>yoki</b> matnini to‘g‘ridan-to‘g‘ri shu yerga tashlang.\n\n` +
      `<b>Namuna format:</b>\n<pre>${sample}</pre>\n` +
      `<i>To‘g‘ri javob oxiriga <b>*</b> yoki <b>+</b> qo‘ying. Izoh qatori ixtiyoriy.</i>`
  );
}

async function handleDocument(update) {
  const msg = update.message || {};
  const chatId = Number(msg.chat?.id || 0);
  const user = msg.from || {};
  const userId = Number(user.id || 0);
  const doc = msg.document || {};
  if (!chatId || !userId) return;

  const uRow = await ensureUser(user);
  if (uRow.is_banned) {
    await tgSend(chatId, "⛔ Sizning hisobingiz bloklangan.");
    return;
  }
  if (!(await checkRequiredChannel(userId, chatId))) return;

  const fileName = String(doc.file_name || "").toLowerCase();
  if (!fileName.endsWith(".txt")) {
    await tgSend(chatId, "⚠️ Iltimos, faqat <code>.txt</code> formatdagi fayl yuboring.");
    return;
  }

  const content = await tgDownloadFile(doc.file_id);
  if (content === null) {
    await tgSend(chatId, "❌ Faylni yuklab olishda xatolik yuz berdi. Qayta urinib ko‘ring.");
    return;
  }

  const { questions, errors } = parseQuizTxt(content);
  if (errors.length > 0) {
    await tgSend(chatId, formatParseErrors(errors));
    return;
  }

  await setFsm(userId, { step: "await_title", questions });
  await tgSend(
    chatId,
    `✅ <b>${questions.length} ta savol topildi!</b>\n\n1/3. Endi <b>quiz nomini</b> yuboring (masalan: <i>Konstitutsiyaviy huquq #1</i>):`
  );
}

async function saveQuizFromFsm(chatId, userId, shuffleMode, messageId = null) {
  const fsm = (await getFsm(userId)) || {};
  const questions = fsm.questions || [];
  const title = String(fsm.title || "Yangi quiz").trim().slice(0, 120);
  let timeLimit = Number(fsm.time_limit || 30);
  if (![15, 30, 45, 60].includes(timeLimit)) timeLimit = 30;

  if (questions.length === 0) {
    await tgSend(chatId, "⚠️ Savollar topilmadi. Iltimos, .txt faylni qaytadan yuboring.");
    await clearFsm(userId);
    return;
  }

  const created = await sbInsert("quiz_sets", {
    title,
    created_by: userId,
    time_limit: timeLimit,
    shuffle_questions: shuffleMode === "questions" || shuffleMode === "both",
    shuffle_options: shuffleMode === "options" || shuffleMode === "both",
    is_public: false,
    is_active: true,
  });

  if (!Array.isArray(created) || !created[0]) {
    await tgSend(chatId, "❌ Quizni bazaga saqlashda xatolik yuz berdi.");
    return;
  }

  const quizId = Number(created[0].id);
  const qRows = questions.map((q, idx) => ({
    quiz_id: quizId,
    order_num: idx + 1,
    question: q.question,
    options: q.options,
    correct_option_id: q.correct_option_id,
    explanation: q.explanation || null,
  }));
  await sbInsert("quiz_questions", qRows);
  await clearFsm(userId);

  const botU = botUsername();
  const shuffleLabel = { questions: "Savollar", options: "Variantlar", both: "Ikkalasi", none: "Yo‘q" }[shuffleMode] || "Yo‘q";
  const text =
    `🎉 <b>Quiz muvaffaqiyatli saqlandi!</b>\n\n` +
    `📌 <b>Nomi:</b> ${title}\n` +
    `❓ <b>Savollar:</b> ${questions.length} ta\n` +
    `⏱ <b>Vaqt limiti:</b> ${timeLimit} soniya\n` +
    `🔀 <b>Aralashtirish:</b> ${shuffleLabel}\n` +
    `🆔 <b>ID:</b> <code>${quizId}</code>`;
  const kbRows = [
    [{ text: "▶️ Shu yerda boshlash", callback_data: `quiz:start:${quizId}` }],
    [{ text: "👥 Guruhda boshlash", url: `https://t.me/${botU}?startgroup=quiz_${quizId}` }],
    [{ text: "🔗 Ulashish havolasi", url: buildShareUrl(quizId, title) }],
  ];
  if (isAdmin(userId)) {
    kbRows.push([{ text: "📢 Kanalga joylash", callback_data: `quiz:postch:${quizId}` }]);
  }
  kbRows.push([{ text: "📂 Mening quizlarim", callback_data: "quiz:my:0" }]);
  const kb = { inline_keyboard: kbRows };
  if (messageId) {
    await tgCall("deleteMessage", { chat_id: chatId, message_id: messageId });
  }
  return tgSend(chatId, text, kb, EFFECT_CONFETTI);
}

// =============================================================================
// QUIZ RUNNER (SOLO & GROUP)
// =============================================================================

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function prepareQuestions(quizSet, rawQuestions) {
  let ordered = [...rawQuestions].sort((a, b) => (a.order_num || 0) - (b.order_num || 0));
  if (quizSet.shuffle_questions) ordered = shuffleArray(ordered);
  return ordered.map((q) => {
    let options = [...(q.options || [])];
    let correctId = Number(q.correct_option_id || 0);
    if (quizSet.shuffle_options && correctId >= 0 && correctId < options.length) {
      const indexed = shuffleArray(options.map((text, idx) => ({ text, idx })));
      options = indexed.map((item) => item.text);
      correctId = indexed.findIndex((item) => item.idx === Number(q.correct_option_id || 0));
    }
    return {
      question: q.question,
      options,
      correct_option_id: correctId,
      explanation: q.explanation || "",
    };
  });
}

async function postQuizToChannel(chatId, userId, quizId) {
  if (!isAdmin(userId)) {
    await tgSend(chatId, "⛔ Kanalga joylash faqat adminlar uchun.");
    return;
  }
  const qSets = await sbSelect("quiz_sets", `id=eq.${quizId}&is_active=eq.true`);
  if (qSets.length === 0) {
    await tgSend(chatId, "❌ Quiz topilmadi.");
    return;
  }
  const q = qSets[0];
  const rawQuestions = await sbSelect("quiz_questions", `quiz_id=eq.${quizId}&select=id`);
  const botU = botUsername();
  const channel = (await getSetting("required_channel", "@huququstoz")).trim() || "@huququstoz";

  const postText =
    `🎯 <b>${q.title}</b>\n\n` +
    `❓ <b>Savollar soni:</b> ${rawQuestions.length} ta\n` +
    `⏱ <b>Vaqt limiti:</b> har bir savolga ${q.time_limit} soniya\n\n` +
    `Qanday boshlamoqchisiz?`;

  const res = await tgSend(channel, postText, {
    inline_keyboard: [
      [{ text: "▶️ O‘zi ishlash", url: `https://t.me/${botU}?start=quiz_${quizId}` }],
      [{ text: "👥 Guruhda boshlash", url: `https://t.me/${botU}?startgroup=quiz_${quizId}` }],
      [{ text: "🔗 Ulashish havolasi", url: buildShareUrl(quizId, q.title) }],
    ],
  });

  if (res.ok) {
    await tgSend(chatId, `✅ Test tugmalari bilan <b>${channel}</b> kanaliga joylandi!`);
  } else {
    await tgSend(
      chatId,
      `❌ Kanalga joylashda xatolik: <code>${res.description || "bot kanalda admin ekanini tekshiring"}</code>`
    );
  }
}

async function showQuizIntro(chatId, quizId, user = null) {
  if (user) {
    const uRow = await ensureUser(user);
    if (uRow.is_banned) {
      await tgSend(chatId, "⛔ Sizning hisobingiz bloklangan.");
      return;
    }
    if (!(await checkRequiredChannel(Number(user.id), chatId))) return;
  }

  const qSets = await sbSelect("quiz_sets", `id=eq.${quizId}&is_active=eq.true`);
  if (qSets.length === 0) {
    await tgSend(chatId, "❌ Quiz topilmadi yoki o‘chirilgan.");
    return;
  }
  const q = qSets[0];
  const rawQuestions = await sbSelect("quiz_questions", `quiz_id=eq.${quizId}&select=id`);
  const botU = botUsername();

  const text =
    `🎯 <b>${q.title}</b>\n\n` +
    `❓ <b>Savollar soni:</b> ${rawQuestions.length} ta\n` +
    `⏱ <b>Vaqt limiti:</b> har bir savolga ${q.time_limit} soniya\n\n` +
    `Qanday boshlamoqchisiz?`;

  await tgSend(chatId, text, {
    inline_keyboard: [
      [{ text: "▶️ O‘zi ishlash", callback_data: `quiz:start:${quizId}` }],
      [{ text: "👥 Guruhda boshlash", url: `https://t.me/${botU}?startgroup=quiz_${quizId}` }],
      [{ text: "🔗 Ulashish havolasi", url: buildShareUrl(quizId, q.title) }],
    ],
  });
}

async function startQuiz(chatId, quizId, chatType = "private", user = null) {
  if (user) {
    const uRow = await ensureUser(user);
    if (uRow.is_banned) {
      await tgSend(chatId, "⛔ Sizning hisobingiz bloklangan.");
      return;
    }
    if (chatType === "private" && !(await checkRequiredChannel(Number(user.id), chatId))) return;
  }

  const qSets = await sbSelect("quiz_sets", `id=eq.${quizId}&is_active=eq.true`);
  if (qSets.length === 0) {
    await tgSend(chatId, "❌ Quiz topilmadi yoki o‘chirilgan.");
    return;
  }
  const quizSet = qSets[0];

  const rawQuestions = await sbSelect("quiz_questions", `quiz_id=eq.${quizId}&order=order_num.asc`);
  if (rawQuestions.length === 0) {
    await tgSend(chatId, "⚠️ Bu quizda savollar mavjud emas.");
    return;
  }

  await sbUpdate("quiz_sessions", `chat_id=eq.${chatId}&status=in.(waiting,active)`, { status: "finished" });

  if (chatType === "group" || chatType === "supergroup") {
    const starterId = user?.id ? Number(user.id) : 0;
    const sess = await sbInsert("quiz_sessions", {
      quiz_id: quizId,
      chat_id: chatId,
      chat_type: chatType,
      current_index: 0,
      scores: starterId ? { _starter_id: starterId } : {},
      status: "waiting",
    });
    const sessId = Array.isArray(sess) && sess[0] ? Number(sess[0].id) : 0;
    await tgSend(
      chatId,
      `🎯 <b>${quizSet.title}</b>\n❓ Savollar: ${rawQuestions.length} ta | ⏱ Vaqt: ${quizSet.time_limit} s\n\n` +
        `Ishtirokchilar <b>«Men tayyorman»</b> tugmasini bosing — <b>2 kishi</b> qo‘shilsa avtomatik boshlanadi yoki testni yuborgan kishi <b>«Boshlash»</b> tugmasini bosib darhol boshlashi mumkin.`,
      {
        inline_keyboard: [
          [{ text: "🙋 Men tayyorman", callback_data: `quiz:ready:${sessId}` }],
          [{ text: "🚀 Boshlash", callback_data: `quiz:go:${sessId}` }],
        ],
      }
    );
    return;
  }

  const prepared = prepareQuestions(quizSet, rawQuestions);
  const sess = await sbInsert("quiz_sessions", {
    quiz_id: quizId,
    chat_id: chatId,
    chat_type: "private",
    current_index: 0,
    scores: { _order: prepared },
    status: "active",
    question_sent_at: new Date().toISOString(),
  });
  if (!Array.isArray(sess) || !sess[0]) {
    await tgSend(chatId, "❌ Sessiyani boshlashda xatolik.");
    return;
  }
  await sendQuestionPoll(sess[0], quizSet);
}

async function sendQuestionPoll(session, quizSet) {
  const sessId = Number(session.id);
  const chatId = Number(session.chat_id);
  const idx = Number(session.current_index || 0);
  const scores = session.scores || {};
  const questions = scores._order || [];

  if (idx >= questions.length) {
    await finishSession(session, quizSet);
    return;
  }

  const q = questions[idx];
  const total = questions.length;
  const timeLimit = Number(quizSet.time_limit || 30);
  const payload = {
    chat_id: chatId,
    question: `[${idx + 1}/${total}] ${q.question}`.slice(0, 300),
    options: (q.options || []).map((o) => String(o).slice(0, 100)),
    type: "quiz",
    correct_option_id: Number(q.correct_option_id),
    is_anonymous: false,
    open_period: timeLimit,
  };
  if (q.explanation) payload.explanation = String(q.explanation).slice(0, 200);

  const res = await tgCall("sendPoll", payload);
  if (!res.ok) {
    await tgSend(chatId, `⚠️ Savol yuborishda xatolik: ${res.description || "noma’lum"}`);
    return;
  }

  const pollId = res.result.poll.id;
  await sbUpdate("quiz_sessions", `id=eq.${sessId}`, {
    active_poll_id: pollId,
    question_sent_at: new Date().toISOString(),
    status: "active",
  });

  // Guruhda ham "Keyingi savol" tugmasi chiqmaydi — open_period tugaganda
  // Telegram update.poll (is_closed=true) yuboradi va handlePollClosed keyingi savolni avtomatik ochadi.
}

async function handlePollAnswer(update) {
  const pa = update.poll_answer || {};
  const pollId = pa.poll_id;
  const user = pa.user || {};
  const optionIds = pa.option_ids || [];
  if (!pollId || !user.id || optionIds.length === 0) return;

  const sessions = await sbSelect(
    "quiz_sessions",
    `active_poll_id=eq.${encodeURIComponent(pollId)}&status=eq.active`
  );
  if (sessions.length === 0) return;

  const session = sessions[0];
  const sessId = Number(session.id);
  const scores = { ...(session.scores || {}) };
  const questions = scores._order || [];
  const idx = Number(session.current_index || 0);
  if (idx >= questions.length) return;

  const q = questions[idx];
  const isCorrect = Number(optionIds[0]) === Number(q.correct_option_id);
  const uidStr = String(user.id);
  const fullName = user.username
    ? `@${user.username}`
    : [user.first_name || "", user.last_name || ""].filter(Boolean).join(" ").trim() || "Ishtirokchi";
  const entry = scores[uidStr] || { name: fullName, correct: 0, wrong: 0, total_time: 0 };
  entry.name = fullName;

  let elapsed = 0;
  if (session.question_sent_at) {
    elapsed = Math.max(0, (Date.now() - Date.parse(session.question_sent_at)) / 1000);
  }
  if (isCorrect) entry.correct = Number(entry.correct || 0) + 1;
  else entry.wrong = Number(entry.wrong || 0) + 1;
  entry.total_time = Number((Number(entry.total_time || 0) + elapsed).toFixed(2));
  scores[uidStr] = entry;

  if (session.chat_type === "private") {
    const nextIdx = idx + 1;
    await sbUpdate("quiz_sessions", `id=eq.${sessId}`, { scores, current_index: nextIdx });
    session.scores = scores;
    session.current_index = nextIdx;
    const qSets = await sbSelect("quiz_sets", `id=eq.${session.quiz_id}`);
    if (qSets[0]) await sendQuestionPoll(session, qSets[0]);
  } else {
    await sbUpdate("quiz_sessions", `id=eq.${sessId}`, { scores });
  }
}

function formatDurationUz(totalSeconds) {
  const sec = Math.max(0, Number(totalSeconds || 0));
  if (sec >= 60) {
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return rem > 0 ? `${mins} daqiqa ${rem} soniya` : `${mins} daqiqa`;
  }
  const rounded = Number.isInteger(sec) ? String(sec) : sec.toFixed(1).replace(/\.0$/, "");
  return `${rounded} soniya`;
}

async function handlePollClosed(update) {
  const poll = update.poll || {};
  if (!poll.id || !poll.is_closed) return;

  const sessions = await sbSelect(
    "quiz_sessions",
    `active_poll_id=eq.${encodeURIComponent(poll.id)}&status=eq.active`
  );
  if (sessions.length === 0) return;

  const session = sessions[0];
  // Shaxsiy chatda poll_answer allaqachon keyingi savolni yuboradi
  if (session.chat_type === "private") return;

  const sessId = Number(session.id);
  const nextIdx = Number(session.current_index || 0) + 1;
  await sbUpdate("quiz_sessions", `id=eq.${sessId}`, {
    current_index: nextIdx,
    active_poll_id: null,
  });
  session.current_index = nextIdx;
  session.active_poll_id = null;

  const qSets = await sbSelect("quiz_sets", `id=eq.${session.quiz_id}`);
  if (qSets[0]) await sendQuestionPoll(session, qSets[0]);
}

async function finishSession(session, quizSet = null) {
  const sessId = Number(session.id);
  const chatId = Number(session.chat_id);
  const quizId = Number(session.quiz_id);
  const scores = session.scores || {};

  await sbUpdate("quiz_sessions", `id=eq.${sessId}`, { status: "finished", active_poll_id: null });

  const title = quizSet ? quizSet.title : `Quiz #${quizId}`;
  const participants = Object.entries(scores)
    .filter(([k, v]) => !k.startsWith("_") && v && typeof v === "object")
    .map(([, v]) => v)
    .sort((a, b) => Number(b.correct || 0) - Number(a.correct || 0) || Number(a.total_time || 0) - Number(b.total_time || 0));

  const top10 = participants.slice(0, 10);
  const totalQuestions = Array.isArray(scores._order) ? scores._order.length : 0;
  const medals = ["🥇", "🥈", "🥉"];
  const lines = [
    `🏁 “${title}” testi yakunlandi!`,
    "",
    `${totalQuestions} ta savolga javob berildi`,
    "",
  ];

  if (top10.length === 0) {
    lines.push("Hali javoblar qayd etilmagan.");
  } else {
    top10.forEach((p, i) => {
      const badge = i < 3 ? medals[i] : `  ${i + 1}. `;
      const c = Number(p.correct || 0);
      const tStr = formatDurationUz(p.total_time || 0);
      lines.push(`${badge} ${p.name || "Foydalanuvchi"} – ${c} (${tStr})`);
    });
  }

  lines.push("", "🏆 Gʻoliblarni tabriklaymiz!");

  const footerText = (await getSetting("footer_promo_text", DEFAULT_FOOTER_TEXT)) || DEFAULT_FOOTER_TEXT;
  const footerUrl = (await getSetting("footer_promo_url", DEFAULT_FOOTER_URL)) || DEFAULT_FOOTER_URL;
  lines.push("", footerText);

  const isPrivate = session.chat_type === "private" || Number(chatId) > 0;
  const top = top10[0];
  const isPerfect = top && Number(top.correct || 0) > 0 && Number(top.wrong || 0) === 0;
  const finishEffect = isPrivate ? (isPerfect ? EFFECT_FIRE : EFFECT_CONFETTI) : null;

  await tgSend(
    chatId,
    lines.join("\n"),
    {
      inline_keyboard: [
        [{ text: "📢 @huququstoz kanaliga obuna bo‘lish", url: footerUrl }],
        [{ text: "🔄 Qayta yechish", callback_data: `quiz:start:${quizId}` }],
      ],
    },
    finishEffect
  );
}

async function stopQuizInChat(chatId) {
  const sessions = await sbSelect(
    "quiz_sessions",
    `chat_id=eq.${chatId}&status=in.(waiting,active)&order=id.desc&limit=1`
  );
  if (sessions.length === 0) {
    await tgSend(chatId, "ℹ️ Hozir bu chatda faol quiz yo‘q.");
    return;
  }
  const qSets = await sbSelect("quiz_sets", `id=eq.${sessions[0].quiz_id}`);
  await finishSession(sessions[0], qSets[0] || null);
}

// =============================================================================
// USER LISTS & RESULTS
// =============================================================================

async function showMyQuizzes(chatId, userId, page = 0, messageId = null) {
  const offset = Math.max(0, page) * 5;
  const rows = await sbSelect(
    "quiz_sets",
    `created_by=eq.${userId}&is_active=eq.true&order=id.desc&limit=5&offset=${offset}`
  );
  let text;
  let kb;
  if (rows.length === 0) {
    text = "📂 Sizda hali yaratilgan quizlar yo‘q.\nYangi quiz yaratish uchun <code>.txt</code> fayl yuboring.";
    kb = {
      inline_keyboard: [
        [{ text: "➕ Yangi quiz yaratish", callback_data: "quiz:new" }],
        [{ text: "⬅️ Menyu", callback_data: "quiz:menu" }],
      ],
    };
  } else {
    text = "📂 <b>Mening quizlarim:</b>\nBoshqarish uchun quizni tanlang:";
    const kbRows = rows.map((r) => [{ text: `📌 ${r.title} (${r.time_limit}s)`, callback_data: `quiz:view:${r.id}` }]);
    const nav = [];
    if (page > 0) nav.push({ text: "⬅️ Oldingi", callback_data: `quiz:my:${page - 1}` });
    if (rows.length === 5) nav.push({ text: "Keyingi ➡️", callback_data: `quiz:my:${page + 1}` });
    if (nav.length > 0) kbRows.push(nav);
    kbRows.push([{ text: "⬅️ Menyu", callback_data: "quiz:menu" }]);
    kb = { inline_keyboard: kbRows };
  }
  return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
}

async function showQuizDetail(chatId, userId, quizId, messageId = null) {
  const rows = await sbSelect("quiz_sets", `id=eq.${quizId}&is_active=eq.true`);
  if (rows.length === 0) {
    await tgSend(chatId, "❌ Quiz topilmadi.");
    return;
  }
  const q = rows[0];
  const botU = botUsername();
  const isOwner = Number(q.created_by) === userId || isAdmin(userId);
  const text =
    `📌 <b>${q.title}</b>\n` +
    `⏱ Vaqt limiti: ${q.time_limit} s\n` +
    `🌐 Holat: ${q.is_public ? "Ommaviy" : "Shaxsiy"}\n` +
    `🆔 ID: <code>${quizId}</code>`;
  const kbRows = [
    [{ text: "▶️ Shu yerda boshlash", callback_data: `quiz:start:${quizId}` }],
    [{ text: "👥 Guruhda boshlash", url: `https://t.me/${botU}?startgroup=quiz_${quizId}` }],
    [{ text: "🔗 Ulashish havolasi", url: buildShareUrl(quizId, q.title) }],
  ];
  if (isAdmin(userId)) {
    kbRows.push([{ text: "📢 Kanalga joylash", callback_data: `quiz:postch:${quizId}` }]);
  }
  if (isOwner) {
    kbRows.push([
      { text: "⏱ Vaqtni o‘zgartirish", callback_data: `quiz:edittime:${quizId}` },
      { text: "🗑 O‘chirish", callback_data: `quiz:del:${quizId}` },
    ]);
  }
  kbRows.push([{ text: "⬅️ Mening quizlarim", callback_data: "quiz:my:0" }]);
  return messageId
    ? tgEdit(chatId, messageId, text, { inline_keyboard: kbRows })
    : tgSend(chatId, text, { inline_keyboard: kbRows });
}

async function showPublicQuizzes(chatId, page = 0, messageId = null) {
  const offset = Math.max(0, page) * 5;
  const rows = await sbSelect(
    "quiz_sets",
    `is_public=eq.true&is_active=eq.true&order=id.desc&limit=5&offset=${offset}`
  );
  let text;
  let kb;
  if (rows.length === 0) {
    text = "🌐 Hozircha ommaviy katalogda quizlar yo‘q.";
    kb = { inline_keyboard: [[{ text: "⬅️ Menyu", callback_data: "quiz:menu" }]] };
  } else {
    text = "🌐 <b>Ommaviy quizlar katalogi:</b>";
    const kbRows = rows.map((r) => [{ text: `📝 ${r.title} (${r.time_limit}s)`, callback_data: `quiz:start:${r.id}` }]);
    const nav = [];
    if (page > 0) nav.push({ text: "⬅️ Oldingi", callback_data: `quiz:public:${page - 1}` });
    if (rows.length === 5) nav.push({ text: "Keyingi ➡️", callback_data: `quiz:public:${page + 1}` });
    if (nav.length > 0) kbRows.push(nav);
    kbRows.push([{ text: "⬅️ Menyu", callback_data: "quiz:menu" }]);
    kb = { inline_keyboard: kbRows };
  }
  return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
}

async function showUserResults(chatId, userId, messageId = null) {
  const sessions = await sbSelect("quiz_sessions", "status=eq.finished&order=id.desc&limit=50");
  const uidStr = String(userId);
  let totalTests = 0;
  let totalCorrect = 0;
  let totalWrong = 0;
  for (const s of sessions) {
    const entry = s.scores?.[uidStr];
    if (entry && typeof entry === "object") {
      totalTests += 1;
      totalCorrect += Number(entry.correct || 0);
      totalWrong += Number(entry.wrong || 0);
    }
  }
  const totalAns = totalCorrect + totalWrong;
  const acc = totalAns > 0 ? ((totalCorrect / totalAns) * 100).toFixed(1) : "0.0";
  const text =
    `🏆 <b>Mening natijalarim</b>\n\n` +
    `• Yechilgan testlar (oxirgi 50 tadan): <b>${totalTests}</b>\n` +
    `• To‘g‘ri javoblar: <b>${totalCorrect}</b>\n` +
    `• Noto‘g‘ri javoblar: <b>${totalWrong}</b>\n` +
    `• Aniqlik: <b>${acc}%</b>`;
  const kb = { inline_keyboard: [[{ text: "⬅️ Menyu", callback_data: "quiz:menu" }]] };
  return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
}

// =============================================================================
// ADMIN PANEL
// =============================================================================

async function showAdminStats(chatId, messageId = null) {
  const users = await sbSelect("quiz_users", "select=user_id");
  const quizzes = await sbSelect("quiz_sets", "is_active=eq.true&select=id");
  const todayIso = new Date().toISOString().slice(0, 10) + "T00:00:00Z";
  const todaySessions = await sbSelect("quiz_sessions", `started_at=gte.${todayIso}&select=id`);
  const text =
    `📊 <b>QuizBot statistikasi</b>\n\n` +
    `👥 Jami foydalanuvchilar: <b>${users.length}</b>\n` +
    `📚 Yaratilgan quizlar: <b>${quizzes.length}</b>\n` +
    `🔥 Bugungi sessiyalar: <b>${todaySessions.length}</b>`;
  const kb = { inline_keyboard: [[{ text: "⬅️ Admin panel", callback_data: "quiz:admin" }]] };
  return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
}

async function showAdminPublicMgmt(chatId, page = 0, messageId = null) {
  const offset = Math.max(0, page) * 5;
  const rows = await sbSelect("quiz_sets", `is_active=eq.true&order=id.desc&limit=5&offset=${offset}`);
  const kbRows = rows.map((r) => [
    { text: `${r.is_public ? "🌐" : "🔒"} ${String(r.title).slice(0, 28)}`, callback_data: `quiz:admin_pubtoggle:${r.id}:${page}` },
    { text: "🗑", callback_data: `quiz:admin_pubdel:${r.id}:${page}` },
  ]);
  const nav = [];
  if (page > 0) nav.push({ text: "⬅️", callback_data: `quiz:admin_public:${page - 1}` });
  if (rows.length === 5) nav.push({ text: "➡️", callback_data: `quiz:admin_public:${page + 1}` });
  if (nav.length > 0) kbRows.push(nav);
  kbRows.push([{ text: "⬅️ Admin panel", callback_data: "quiz:admin" }]);
  const text = "✅ <b>Ommaviy quizlarni boshqarish</b>\n🌐 — katalogda, 🔒 — shaxsiy. Bosib almashtiring:";
  return messageId
    ? tgEdit(chatId, messageId, text, { inline_keyboard: kbRows })
    : tgSend(chatId, text, { inline_keyboard: kbRows });
}

async function showAdminUsers(chatId, page = 0, messageId = null) {
  const offset = Math.max(0, page) * 10;
  const rows = await sbSelect("quiz_users", `order=created_at.desc&limit=10&offset=${offset}`);
  const kbRows = rows.map((u) => [
    {
      text: `${u.is_banned ? "🚫" : "✅"} ${String(u.full_name || u.user_id).slice(0, 22)} (${u.user_id})`,
      callback_data: `quiz:admin_ban:${u.user_id}:${page}`,
    },
  ]);
  kbRows.push([{ text: "⬅️ Admin panel", callback_data: "quiz:admin" }]);
  const text = "👥 <b>Foydalanuvchilar nazorati (TOP-10)</b>\nBosib bloklash / ochish:";
  return messageId
    ? tgEdit(chatId, messageId, text, { inline_keyboard: kbRows })
    : tgSend(chatId, text, { inline_keyboard: kbRows });
}

async function sendBroadcastBatch(chatId, userId, offset = 0, messageId = null) {
  const fsm = (await getFsm(userId)) || {};
  const fromChatId = fsm.from_chat_id;
  const srcMsgId = fsm.message_id;
  const target = fsm.target || "users";
  const replyMarkup = fsm.reply_markup || null;
  let sentOk = Number(fsm.sent_ok || 0);
  let sentFail = Number(fsm.sent_fail || 0);

  if (!fromChatId || !srcMsgId) {
    await tgSend(chatId, "⚠️ Reklama posti topilmadi.");
    await clearFsm(userId);
    return;
  }

  let batch = [];
  let hasMore = false;
  if (target === "groups") {
    const sessRows = await sbSelect("quiz_sessions", "chat_type=in.(group,supergroup)&select=chat_id");
    const uniqueIds = [...new Set(sessRows.map((r) => Number(r.chat_id)))].sort((a, b) => a - b);
    batch = uniqueIds.slice(offset, offset + BROADCAST_BATCH_SIZE);
    hasMore = uniqueIds.length > offset + BROADCAST_BATCH_SIZE;
  } else {
    const rows = await sbSelect(
      "quiz_users",
      `is_banned=eq.false&order=user_id.asc&limit=${BROADCAST_BATCH_SIZE}&offset=${offset}&select=user_id`
    );
    batch = rows.map((r) => Number(r.user_id));
    hasMore = batch.length === BROADCAST_BATCH_SIZE;
  }

  // Parallel sub-to'lqinlar (har biri 20 tadan) — ketma-ket yuborishga qaraganda 5–8x tezroq
  for (let i = 0; i < batch.length; i += BROADCAST_CONCURRENCY) {
    const chunk = batch.slice(i, i + BROADCAST_CONCURRENCY);
    const results = await Promise.allSettled(
      chunk.map((cid) => {
        const payload = { chat_id: cid, from_chat_id: fromChatId, message_id: srcMsgId };
        if (replyMarkup) payload.reply_markup = replyMarkup;
        return tgCall("copyMessage", payload);
      })
    );
    for (const r of results) {
      if (r.status === "fulfilled" && r.value?.ok) sentOk += 1;
      else sentFail += 1;
    }
  }

  if (hasMore) {
    const nextOffset = offset + BROADCAST_BATCH_SIZE;
    fsm.sent_ok = sentOk;
    fsm.sent_fail = sentFail;
    await setFsm(userId, fsm);
    const text =
      `📤 <b>Batch yuborildi (${offset + batch.length} ta ishlandi)</b>\n` +
      `✅ Yuborildi: <b>${sentOk}</b> | ❌ Bloklagan/Xato: <b>${sentFail}</b>\n\n` +
      `Vercel timeout bo‘lmasligi uchun keyingi qismni tugma bilan davom ettiring:`;
    const kb = {
      inline_keyboard: [
        [{ text: `➡️ Keyingi ${BROADCAST_BATCH_SIZE} ta yuborish`, callback_data: `quiz:admin_bc_send:${nextOffset}` }],
        [{ text: "❌ To‘xtatish", callback_data: "quiz:admin_bc_cancel" }],
      ],
    };
    return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
  }

  await clearFsm(userId);
  const text =
    `🏁 <b>Reklama tarqatish yakunlandi!</b>\n` +
    `✅ Yuborildi: <b>${sentOk}</b>\n` +
    `❌ Bloklagan/Xato: <b>${sentFail}</b>`;
  const kb = { inline_keyboard: [[{ text: "⬅️ Admin panel", callback_data: "quiz:admin" }]] };
  return messageId ? tgEdit(chatId, messageId, text, kb) : tgSend(chatId, text, kb);
}

// =============================================================================
// CALLBACK & MESSAGE ROUTERS
// =============================================================================

async function handleCallback(update) {
  const cb = update.callback_query || {};
  const data = String(cb.data || "");
  if (!data.startsWith("quiz:")) return;

  const user = cb.from || {};
  const msg = cb.message || {};
  const chatId = Number(msg.chat?.id || 0);
  const chatType = msg.chat?.type || "private";
  const messageId = Number(msg.message_id || 0);
  const userId = Number(user.id || 0);

  await ensureUser(user);
  const parts = data.split(":");
  const action = parts[1] || "menu";
  if (!["go", "next", "stop"].includes(action)) {
    await tgAnswerCb(cb.id);
  }

  if (action === "menu") return sendUserMenu(chatId, userId, messageId);
  if (action === "new") return promptNewQuiz(chatId, userId);
  if (action === "my") return showMyQuizzes(chatId, userId, Number(parts[2] || 0), messageId);
  if (action === "public") return showPublicQuizzes(chatId, Number(parts[2] || 0), messageId);
  if (action === "results") return showUserResults(chatId, userId, messageId);
  if (action === "view" && parts[2]) return showQuizDetail(chatId, userId, Number(parts[2]), messageId);

  if (action === "time" && parts[2]) {
    const fsm = (await getFsm(userId)) || {};
    fsm.time_limit = Number(parts[2]);
    fsm.step = "await_shuffle";
    await setFsm(userId, fsm);
    return tgEdit(chatId, messageId, `⏱ Vaqt limiti: <b>${parts[2]} soniya</b>\n\n3/3. Aralashtirish rejimini tanlang:`, {
      inline_keyboard: [
        [
          { text: "🔀 Savollar", callback_data: "quiz:shuffle:questions" },
          { text: "🔀 Variantlar", callback_data: "quiz:shuffle:options" },
        ],
        [
          { text: "🔀 Ikkalasi", callback_data: "quiz:shuffle:both" },
          { text: "➖ Yo‘q", callback_data: "quiz:shuffle:none" },
        ],
      ],
    });
  }

  if (action === "shuffle" && parts[2]) return saveQuizFromFsm(chatId, userId, parts[2], messageId);
  if (action === "start" && parts[2]) return startQuiz(chatId, Number(parts[2]), chatType, user);
  if (action === "postch" && parts[2]) return postQuizToChannel(chatId, userId, Number(parts[2]));

  if (action === "edittime" && parts[2]) {
    const qid = Number(parts[2]);
    return tgEdit(chatId, messageId, "⏱ Yangi vaqt limitini tanlang:", {
      inline_keyboard: [
        [
          { text: "15 s", callback_data: `quiz:settime:${qid}:15` },
          { text: "30 s", callback_data: `quiz:settime:${qid}:30` },
          { text: "45 s", callback_data: `quiz:settime:${qid}:45` },
          { text: "60 s", callback_data: `quiz:settime:${qid}:60` },
        ],
        [{ text: "⬅️ Orqaga", callback_data: `quiz:view:${qid}` }],
      ],
    });
  }

  if (action === "settime" && parts[3]) {
    const qid = Number(parts[2]);
    const rows = await sbSelect("quiz_sets", `id=eq.${qid}`);
    if (rows[0] && (Number(rows[0].created_by) === userId || isAdmin(userId))) {
      await sbUpdate("quiz_sets", `id=eq.${qid}`, { time_limit: Number(parts[3]) });
    }
    return showQuizDetail(chatId, userId, qid, messageId);
  }

  if (action === "del" && parts[2]) {
    const qid = Number(parts[2]);
    const rows = await sbSelect("quiz_sets", `id=eq.${qid}`);
    if (rows[0] && (Number(rows[0].created_by) === userId || isAdmin(userId))) {
      await sbUpdate("quiz_sets", `id=eq.${qid}`, { is_active: false });
    }
    return showMyQuizzes(chatId, userId, 0, messageId);
  }

  const isSessionOwner = (sess) => {
    const starterId = Number(sess?.scores?._starter_id || 0);
    return isAdmin(userId) || (starterId > 0 && starterId === userId);
  };

  if (action === "ready" && parts[2]) {
    const sessId = Number(parts[2]);
    const sessions = await sbSelect("quiz_sessions", `id=eq.${sessId}&status=eq.waiting`);
    if (sessions[0]) {
      const sess = sessions[0];
      const scores = { ...(sess.scores || {}) };
      const uidStr = String(userId);
      if (!scores[uidStr]) {
        const name = user.username
          ? `@${user.username}`
          : [user.first_name || "", user.last_name || ""].filter(Boolean).join(" ").trim() || "Ishtirokchi";
        scores[uidStr] = { name, correct: 0, wrong: 0, total_time: 0 };
        const readyCount = Object.keys(scores).filter((k) => !k.startsWith("_")).length;
        await sbUpdate("quiz_sessions", `id=eq.${sessId}`, { scores });
        await tgSend(chatId, `✅ <b>${name}</b> bellashuvga qo‘shildi! (${readyCount}/2)`);

        // 2 ta ishtirokchi tayyor bo‘lsa — avtomatik boshlash
        if (readyCount >= 2) {
          const qSets = await sbSelect("quiz_sets", `id=eq.${sess.quiz_id}`);
          const rawQs = await sbSelect("quiz_questions", `quiz_id=eq.${sess.quiz_id}&order=order_num.asc`);
          if (qSets[0] && rawQs.length > 0) {
            scores._order = prepareQuestions(qSets[0], rawQs);
            await sbUpdate("quiz_sessions", `id=eq.${sessId}`, { scores, status: "active", current_index: 0 });
            sess.scores = scores;
            sess.current_index = 0;
            await tgSend(chatId, "🚀 <b>2 kishi tayyor bo‘ldi — quiz avtomatik boshlandi!</b>");
            await sendQuestionPoll(sess, qSets[0]);
          }
        }
      }
    }
    return;
  }

  if (action === "go" && parts[2]) {
    const sessId = Number(parts[2]);
    const sessions = await sbSelect("quiz_sessions", `id=eq.${sessId}&status=eq.waiting`);
    if (!sessions[0]) {
      await tgAnswerCb(cb.id, "Bu quiz allaqachon boshlangan yoki tugagan.");
      return;
    }
    const sess = sessions[0];
    if (!isSessionOwner(sess)) {
      await tgAnswerCb(
        cb.id,
        "⚠️ Boshlash tugmasini faqat testni yuborgan kishi bosa oladi (yoki 2 kishi tayyor bo‘lsa avtomatik boshlanadi).",
        true
      );
      return;
    }
    await tgAnswerCb(cb.id, "Quiz boshlanmoqda!");
    const qSets = await sbSelect("quiz_sets", `id=eq.${sess.quiz_id}`);
    const rawQs = await sbSelect("quiz_questions", `quiz_id=eq.${sess.quiz_id}&order=order_num.asc`);
    if (qSets[0] && rawQs.length > 0) {
      const scores = { ...(sess.scores || {}), _order: prepareQuestions(qSets[0], rawQs) };
      await sbUpdate("quiz_sessions", `id=eq.${sessId}`, { scores, status: "active", current_index: 0 });
      sess.scores = scores;
      sess.current_index = 0;
      await sendQuestionPoll(sess, qSets[0]);
    }
    return;
  }

  if (action === "next" && parts[2]) {
    const sessId = Number(parts[2]);
    const sessions = await sbSelect("quiz_sessions", `id=eq.${sessId}&status=eq.active`);
    if (!sessions[0]) {
      await tgAnswerCb(cb.id, "Bu savol allaqachon yopilgan.");
      return;
    }
    const sess = sessions[0];
    if (!isSessionOwner(sess)) {
      await tgAnswerCb(cb.id, "⚠️ Keyingi savolga faqat testni yuborgan kishi o‘ta oladi.", true);
      return;
    }
    await tgAnswerCb(cb.id);
    const nextIdx = Number(sess.current_index || 0) + 1;
    await sbUpdate("quiz_sessions", `id=eq.${sessId}`, { current_index: nextIdx });
    sess.current_index = nextIdx;
    const qSets = await sbSelect("quiz_sets", `id=eq.${sess.quiz_id}`);
    if (qSets[0]) await sendQuestionPoll(sess, qSets[0]);
    return;
  }

  if (action === "stop" && parts[2]) {
    const sessId = Number(parts[2]);
    const sessions = await sbSelect("quiz_sessions", `id=eq.${sessId}&status=in.(waiting,active)`);
    if (!sessions[0]) {
      await tgAnswerCb(cb.id, "Bu quiz allaqachon tugagan.");
      return;
    }
    if (!isSessionOwner(sessions[0])) {
      await tgAnswerCb(cb.id, "⚠️ Testni faqat uni yuborgan kishi yakunlashi mumkin.", true);
      return;
    }
    await tgAnswerCb(cb.id);
    const qSets = await sbSelect("quiz_sets", `id=eq.${sessions[0].quiz_id}`);
    await finishSession(sessions[0], qSets[0] || null);
    return;
  }

  // ADMIN
  if (action.startsWith("admin")) {
    if (!isAdmin(userId)) return tgSend(chatId, "⛔ Bu bo‘lim faqat adminlar uchun.");
    if (action === "admin") return sendAdminMenu(chatId, messageId);
    if (action === "admin_stats") return showAdminStats(chatId, messageId);
    if (action === "admin_public") return showAdminPublicMgmt(chatId, Number(parts[2] || 0), messageId);
    if (action === "admin_pubtoggle" && parts[3]) {
      const qid = Number(parts[2]);
      const rows = await sbSelect("quiz_sets", `id=eq.${qid}`);
      if (rows[0]) await sbUpdate("quiz_sets", `id=eq.${qid}`, { is_public: !rows[0].is_public });
      return showAdminPublicMgmt(chatId, Number(parts[3]), messageId);
    }
    if (action === "admin_pubdel" && parts[3]) {
      await sbUpdate("quiz_sets", `id=eq.${Number(parts[2])}`, { is_active: false });
      return showAdminPublicMgmt(chatId, Number(parts[3]), messageId);
    }
    if (action === "admin_users") return showAdminUsers(chatId, Number(parts[2] || 0), messageId);
    if (action === "admin_ban" && parts[3]) {
      const tUid = Number(parts[2]);
      const rows = await sbSelect("quiz_users", `user_id=eq.${tUid}`);
      if (rows[0]) await sbUpdate("quiz_users", `user_id=eq.${tUid}`, { is_banned: !rows[0].is_banned });
      return showAdminUsers(chatId, Number(parts[3]), messageId);
    }
    if (action === "admin_footer") {
      await setFsm(userId, { step: "await_footer_text" });
      const cur = await getSetting("footer_promo_text", DEFAULT_FOOTER_TEXT);
      return tgSend(chatId, `✏️ <b>Hozirgi yakuniy reklama matni:</b>\n\n${cur}\n\nYangi matnni yuboring:`);
    }
    if (action === "admin_channel") {
      await setFsm(userId, { step: "await_channel" });
      const cur = (await getSetting("required_channel", "")) || "O‘chirilgan";
      return tgSend(
        chatId,
        `📢 Hozirgi majburiy obuna kanali: <b>${cur}</b>\n\nYangi kanal username yuboring (masalan: <code>@huququstoz</code>) yoki o‘chirish uchun <code>off</code> yuboring:`
      );
    }
    if (action === "admin_broadcast") {
      await setFsm(userId, { step: "bc_await_post" });
      return tgSend(chatId, "📣 <b>Reklama tarqatish</b>\n\nPostni (matn, rasm/video+caption yoki forward xabar) yuboring:");
    }
    if (action === "admin_bc_target" && parts[2]) {
      const fsm = (await getFsm(userId)) || {};
      fsm.target = parts[2];
      await setFsm(userId, fsm);
      return tgEdit(
        chatId,
        messageId,
        `🎯 Auditoriya: <b>${parts[2] === "users" ? "Barcha foydalanuvchilar" : "Guruhlar"}</b>\nTarqatishni tasdiqlaysizmi?`,
        {
          inline_keyboard: [
            [{ text: "✅ Hammaga yuborish", callback_data: "quiz:admin_bc_send:0" }],
            [{ text: "❌ Bekor qilish", callback_data: "quiz:admin_bc_cancel" }],
          ],
        }
      );
    }
    if (action === "admin_bc_send" && parts[2]) {
      return sendBroadcastBatch(chatId, userId, Number(parts[2]), messageId);
    }
    if (action === "admin_bc_cancel") {
      await clearFsm(userId);
      return tgEdit(chatId, messageId, "❌ Reklama tarqatish bekor qilindi.");
    }
  }
}

async function handleMessage(update) {
  const msg = update.message;
  if (!msg) return false;
  if (msg.document) {
    await handleDocument(update);
    return true;
  }

  const chatId = Number(msg.chat?.id || 0);
  const chatType = msg.chat?.type || "private";
  const user = msg.from || {};
  const userId = Number(user.id || 0);
  const text = String(msg.text || "").trim();
  if (!chatId || !userId) return false;

  if (text.startsWith("/start quiz_") || text.startsWith(`/start@${botUsername()} quiz_`)) {
    await ensureUser(user);
    const qidStr = text.split("quiz_")[1]?.trim() || "";
    if (/^\d+$/.test(qidStr)) {
      if (chatType === "private") {
        await showQuizIntro(chatId, Number(qidStr), user);
      } else {
        await startQuiz(chatId, Number(qidStr), chatType, user);
      }
      return true;
    }
  }

  const cmd = text.startsWith("/") ? text.split(/\s+/)[0].split("@")[0].toLowerCase() : "";
  if (cmd === "/newquiz") {
    await ensureUser(user);
    await promptNewQuiz(chatId, userId);
    return true;
  }
  if (cmd === "/myquizzes") {
    await ensureUser(user);
    await showMyQuizzes(chatId, userId, 0);
    return true;
  }
  if (cmd === "/stopquiz") {
    await stopQuizInChat(chatId);
    return true;
  }
  if (cmd === "/admin") {
    await ensureUser(user);
    if (isAdmin(userId)) await sendAdminMenu(chatId);
    else await tgSend(chatId, "⛔ Bu buyruq faqat adminlar uchun.");
    return true;
  }

  const fsm = await getFsm(userId);
  if (!fsm) return false;

  if (fsm.step === "await_txt" && text && !text.startsWith("/")) {
    const { questions, errors } = parseQuizTxt(text);
    if (errors.length > 0) {
      await tgSend(chatId, formatParseErrors(errors));
      return true;
    }
    await setFsm(userId, { step: "await_title", questions });
    await tgSend(
      chatId,
      `✅ <b>${questions.length} ta savol topildi!</b>\n\n1/3. Endi <b>quiz nomini</b> yuboring (masalan: <i>Konstitutsiyaviy huquq #1</i>):`
    );
    return true;
  }

  if (fsm.step === "await_title" && text) {
    fsm.title = text.slice(0, 120);
    fsm.step = "await_time";
    await setFsm(userId, fsm);
    await tgSend(chatId, `📌 Nomi: <b>${fsm.title}</b>\n\n2/3. Har bir savol uchun <b>vaqt limitini</b> tanlang:`, {
      inline_keyboard: [
        [
          { text: "15 s", callback_data: "quiz:time:15" },
          { text: "30 s", callback_data: "quiz:time:30" },
          { text: "45 s", callback_data: "quiz:time:45" },
          { text: "60 s", callback_data: "quiz:time:60" },
        ],
      ],
    });
    return true;
  }

  if (isAdmin(userId) && fsm.step === "await_footer_text" && text) {
    await setSetting("footer_promo_text", text);
    fsm.step = "await_footer_url";
    await setFsm(userId, fsm);
    await tgSend(chatId, "✅ Matn saqlandi. Endi tugma URL havolasini yuboring (masalan: <code>https://t.me/huququstoz</code>):");
    return true;
  }

  if (isAdmin(userId) && fsm.step === "await_footer_url" && text) {
    if (text.startsWith("http://") || text.startsWith("https://")) {
      await setSetting("footer_promo_url", text);
      await clearFsm(userId);
      await tgSend(chatId, "✅ Yakuniy reklama matni va havolasi yangilandi!");
    } else {
      await tgSend(chatId, "⚠️ URL <code>https://</code> bilan boshlanishi kerak.");
    }
    return true;
  }

  if (isAdmin(userId) && fsm.step === "await_channel" && text) {
    if (text.toLowerCase() === "off") {
      await setSetting("required_channel", "");
      await clearFsm(userId);
      await tgSend(chatId, "✅ Majburiy obuna o‘chirildi.");
    } else {
      const ch = text.startsWith("@") ? text : `@${text}`;
      await setSetting("required_channel", ch);
      await clearFsm(userId);
      await tgSend(chatId, `✅ Majburiy obuna kanali saqlandi: <b>${ch}</b>`);
    }
    return true;
  }

  if (isAdmin(userId) && fsm.step === "bc_await_post") {
    fsm.from_chat_id = chatId;
    fsm.message_id = Number(msg.message_id);
    fsm.step = "bc_await_button";
    await setFsm(userId, fsm);
    await tgSend(
      chatId,
      "🔗 Ixtiyoriy URL tugma qo‘shish uchun <code>Matn - https://...</code> formatida yuboring.\nTugma kerak bo‘lmasa <code>skip</code> deb yozing:"
    );
    return true;
  }

  if (isAdmin(userId) && fsm.step === "bc_await_button" && text) {
    let replyMarkup = null;
    if (text.toLowerCase() !== "skip" && text.includes(" - ")) {
      const [btnText, btnUrl] = text.split(" - ", 2);
      const url = (btnUrl || "").trim();
      if (url.startsWith("http://") || url.startsWith("https://")) {
        replyMarkup = { inline_keyboard: [[{ text: btnText.trim(), url }]] };
      }
    }
    fsm.reply_markup = replyMarkup;
    fsm.step = "bc_preview";
    await setFsm(userId, fsm);

    const previewPayload = { chat_id: chatId, from_chat_id: fsm.from_chat_id, message_id: fsm.message_id };
    if (replyMarkup) previewPayload.reply_markup = replyMarkup;
    await tgCall("copyMessage", previewPayload);
    await tgSend(chatId, "👀 Yuqorida reklama ko‘rinishi (Preview). Kimga yuborilsin?", {
      inline_keyboard: [
        [{ text: "👤 Barcha foydalanuvchilarga", callback_data: "quiz:admin_bc_target:users" }],
        [{ text: "👥 Guruhlarga", callback_data: "quiz:admin_bc_target:groups" }],
        [{ text: "❌ Bekor qilish", callback_data: "quiz:admin_bc_cancel" }],
      ],
    });
    return true;
  }

  return false;
}

export {
  handlePollClosed,
  handlePollAnswer,
  handleCallback,
  handleMessage,
  handleDocument,
  startQuiz,
  sendUserMenu,
  sendAdminMenu,
};
