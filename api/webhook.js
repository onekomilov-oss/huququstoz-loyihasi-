import {
  handlePollClosed,
  handlePollAnswer,
  handleCallback,
  handleMessage,
  sendUserMenu,
} from "./quiz_engine.js";

export default async function handler(req, res) {
  // Brauzerdan kirib tekshirganda shu yozuv chiqadi
  if (req.method !== "POST") {
    return res.status(200).send("Huququstoz Boti Faol!");
  }

  // O'zgaruvchilarni olish (Token Vercel'dan avtomatik olinadi)
  const TOKEN = process.env.BOT_TOKEN;
  const CHANNEL_ID = "-1002606641183";
  const GITHUB_REPO = "onekomilov-oss/huququstoz-loyihasi-";

  if (!TOKEN) {
    return res.status(500).send("Token topilmadi");
  }

  const update = req.body || {};

  // Telegram API'ga so'rov yuborish funksiyasi
  async function api(method, params) {
    const url = `https://api.telegram.org/bot${TOKEN}/${method}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    return await response.json();
  }

  // Obunani tekshirish funksiyasi
  async function isSubscribed(userId) {
    try {
      const result = await api("getChatMember", { chat_id: CHANNEL_ID, user_id: userId });
      if (
        result.ok &&
        result.result &&
        ["creator", "administrator", "member"].includes(result.result.status)
      ) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  // Asosiy menyu (Mini App, QuizBot va Eslatma)
  function getMainMenu() {
    const repoParts = GITHUB_REPO.split("/");
    const webAppUrl = `https://${repoParts[0]}.github.io/${repoParts[1]}/`;
    return {
      keyboard: [
        [{ text: "🎓 Akademiyani ochish", web_app: { url: webAppUrl } }],
        [{ text: "🎯 QuizBot" }, { text: "🔔 Kunlik eslatma" }],
      ],
      resize_keyboard: true,
    };
  }

  // Majburiy obuna (SubGate) oynasi
  async function sendSubGate(chatId) {
    await api("sendMessage", {
      chat_id: chatId,
      text: "⚠️ <b>Botdan foydalanish uchun rasmiy kanalimizga a'zo bo'ling:</b>",
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "📢 Kanalga a'zo bo'lish", url: "https://t.me/huququstoz" }],
          [{ text: "✅ A'zolikni tekshirish", callback_data: "check_sub" }],
        ],
      },
    });
  }

  try {
    // 1. Quiz poll taymeri tugab yopilganda (guruhda avtomatik keyingi savol)
    if (update.poll && update.poll.is_closed) {
      await handlePollClosed(update);
      return res.status(200).send("OK");
    }

    // 1b. Quiz poll javobi kelganda
    if (update.poll_answer) {
      await handlePollAnswer(update);
      return res.status(200).send("OK");
    }

    // 2. Callback tugmalar
    if (update.callback_query) {
      const cb = update.callback_query;
      const userId = cb.from.id;
      const cbData = String(cb.data || "");

      // QuizBot tugmalari (quiz: bilan boshlanuvchilar)
      if (cbData.startsWith("quiz:")) {
        await handleCallback(update);
        return res.status(200).send("OK");
      }

      // Mavjud "A'zolikni tekshirish" tugmasi
      if (cbData === "check_sub") {
        const subbed = await isSubscribed(userId);
        if (subbed) {
          await api("answerCallbackQuery", {
            callback_query_id: cb.id,
            text: "A'zolik tasdiqlandi!",
          });
          await api("sendMessage", {
            chat_id: cb.message.chat.id,
            text: "<b>Xush kelibsiz!</b> Akademiyani ochish uchun quyidagi tugmani bosing.",
            parse_mode: "HTML",
            reply_markup: getMainMenu(),
          });
        } else {
          await api("answerCallbackQuery", {
            callback_query_id: cb.id,
            text: "Hali kanalga a'zo bo'lmadingiz!",
            show_alert: true,
          });
        }
      }

      return res.status(200).send("OK");
    }

    // 3. Matnli xabarlar va .txt hujjatlar kelganda
    if (update.message) {
      const msg = update.message;
      const chatId = msg.chat.id;
      const chatType = msg.chat.type || "private";
      const userId = msg.from.id;
      const text = msg.text || "";

      // Shaxsiy chatda majburiy obunani tekshirish (guruhlarda bloklamaydi)
      if (chatType === "private") {
        const subbed = await isSubscribed(userId);
        if (!subbed) {
          await sendSubGate(chatId);
          return res.status(200).send("OK");
        }
      }

      // "🎯 QuizBot" tugmasi
      if (text === "🎯 QuizBot") {
        await sendUserMenu(chatId, userId);
        return res.status(200).send("OK");
      }

      // QuizBot buyruqlari (/start quiz_<ID>, /newquiz, /myquizzes, /stopquiz, /admin), .txt fayl va FSM
      const handledByQuiz = await handleMessage(update);
      if (handledByQuiz) {
        return res.status(200).send("OK");
      }

      // Mavjud /start
      if (text === "/start") {
        await api("sendMessage", {
          chat_id: chatId,
          text: "<b>Xush kelibsiz!</b> Huququstoz akademiyasida test yechish uchun pastdagi tugmani bosing.",
          parse_mode: "HTML",
          reply_markup: getMainMenu(),
        });
        return res.status(200).send("OK");
      }

      // Mavjud Kunlik eslatma
      if (text === "🔔 Kunlik eslatma") {
        await api("sendMessage", {
          chat_id: chatId,
          text: "<b>🔔 Kunlik test va streak eslatmalari faollashtirildi!</b>",
          parse_mode: "HTML",
        });
        return res.status(200).send("OK");
      }
    }

    return res.status(200).send("OK");
  } catch (err) {
    return res.status(200).send("OK");
  }
}
