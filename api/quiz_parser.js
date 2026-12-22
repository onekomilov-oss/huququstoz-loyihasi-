/**
 * api/quiz_parser.js
 * @huquqmindBot QuizBot moduli uchun .txt fayl parseri (Node.js, tashqi kutubxonasiz).
 *
 * Format:
 *   Savol: O‘zbekiston Respublikasining Konstitutsiyasi qachon qabul qilingan?
 *   A) 1991-yil 1-sentabr
 *   B) 1992-yil 8-dekabr *
 *   C) 1993-yil 2-mart
 *   D) 1990-yil 20-iyun
 *   Izoh: Konstitutsiya 1992-yil 8-dekabrda qabul qilingan.
 */

const MAX_QUESTION_LEN = 300;
const MAX_OPTION_LEN = 100;
const MAX_EXPLANATION_LEN = 200;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 10;

const STRICT_QUESTION_RE = /^(?:savol|question)\s*:\s*(.+)$/i;
const QUESTION_RE = /^(?:savol|question|\d+\s*[.)])\s*[:.-]?\s*(.+)$/i;
const EXPLANATION_RE = /^(?:izoh|explanation|tushuntirish)\s*:\s*(.*)$/i;
const OPTION_RE = /^\s*([*+]?)\s*([A-Ja-j]|[1-9]|10)\s*[).-]\s*(.+?)\s*$/;

function stripCorrectMarker(text) {
  const cleaned = text.trim();
  if (cleaned.endsWith("*") || cleaned.endsWith("+")) {
    return { text: cleaned.slice(0, -1).trim(), isCorrect: true };
  }
  return { text: cleaned, isCorrect: false };
}

function finalizeBlock(blockIndex, questionLines, rawOptions, explanationLines) {
  const errors = [];
  const prefix = `${blockIndex}-savol`;

  const question = questionLines.map((p) => p.trim()).filter(Boolean).join(" ").trim();
  if (!question) {
    errors.push(`${prefix}: savol matni bo‘sh.`);
  } else if (question.length > MAX_QUESTION_LEN) {
    errors.push(
      `${prefix}: savol matni ${MAX_QUESTION_LEN} belgidan oshmasligi kerak (hozir: ${question.length} belgi).`
    );
  }

  const options = [];
  const correctIndices = [];
  rawOptions.forEach((opt, idx) => {
    const cleaned = opt.text.trim();
    if (!cleaned) {
      errors.push(`${prefix}: ${idx + 1}-variant bo‘sh.`);
      return;
    }
    if (cleaned.length > MAX_OPTION_LEN) {
      errors.push(
        `${prefix}: ${idx + 1}-variant ${MAX_OPTION_LEN} belgidan oshmasligi kerak (hozir: ${cleaned.length} belgi).`
      );
    }
    options.push(cleaned);
    if (opt.isCorrect) {
      correctIndices.push(options.length - 1);
    }
  });

  if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
    errors.push(
      `${prefix}: variantlar soni ${MIN_OPTIONS} dan ${MAX_OPTIONS} gacha bo‘lishi kerak (hozir: ${options.length} ta).`
    );
  }

  if (correctIndices.length === 0) {
    errors.push(`${prefix}: to‘g‘ri javob belgilanmagan (* yoki + qo‘ying).`);
  } else if (correctIndices.length > 1) {
    errors.push(
      `${prefix}: faqat bitta to‘g‘ri javob belgilanishi kerak (hozir: ${correctIndices.length} ta).`
    );
  }

  const explanation = explanationLines.map((p) => p.trim()).filter(Boolean).join(" ").trim();
  if (explanation.length > MAX_EXPLANATION_LEN) {
    errors.push(
      `${prefix}: izoh matni ${MAX_EXPLANATION_LEN} belgidan oshmasligi kerak (hozir: ${explanation.length} belgi).`
    );
  }

  if (errors.length > 0) {
    return { item: null, errors };
  }

  return {
    item: {
      order_num: blockIndex,
      question,
      options,
      correct_option_id: correctIndices[0],
      explanation: explanation || null,
    },
    errors: [],
  };
}

function parseQuizTxt(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = text.split("\n");

  const questions = [];
  const allErrors = [];

  let currentQ = [];
  let currentOpts = [];
  let currentExp = [];
  let state = "idle";
  let blockNum = 0;

  function flush() {
    if (currentQ.length === 0 && currentOpts.length === 0 && currentExp.length === 0) {
      return;
    }
    blockNum += 1;
    const { item, errors } = finalizeBlock(blockNum, currentQ, currentOpts, currentExp);
    if (errors.length > 0) {
      allErrors.push(...errors);
    } else if (item) {
      questions.push(item);
    }
    currentQ = [];
    currentOpts = [];
    currentExp = [];
    state = "idle";
  }

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (currentOpts.length > 0) flush();
      continue;
    }

    const mStrict = line.match(STRICT_QUESTION_RE);
    if (mStrict) {
      if (currentQ.length > 0 || currentOpts.length > 0) flush();
      currentQ = [mStrict[1].trim()];
      state = "question";
      continue;
    }

    const mExp = line.match(EXPLANATION_RE);
    if (mExp && (currentQ.length > 0 || currentOpts.length > 0)) {
      currentExp = [mExp[1].trim()];
      state = "explanation";
      continue;
    }

    const mOpt = rawLine.match(OPTION_RE);
    if (mOpt && (currentQ.length > 0 || state === "question" || state === "option")) {
      const leadMark = mOpt[1];
      const body = mOpt[3];
      const { text: cleanedBody, isCorrect: trailMark } = stripCorrectMarker(body);
      currentOpts.push({ text: cleanedBody, isCorrect: Boolean(leadMark) || trailMark });
      state = "option";
      continue;
    }

    if (state === "question") {
      currentQ.push(line);
    } else if (state === "explanation") {
      currentExp.push(line);
    } else if (state === "idle") {
      const mQ = line.match(QUESTION_RE);
      currentQ = [mQ ? mQ[1].trim() : line];
      state = "question";
    }
  }

  flush();

  if (questions.length === 0 && allErrors.length === 0) {
    allErrors.push("Faylda birorta ham savol topilmadi. Format: 'Savol: ...' va 'A) ... B) ... *'.");
  }

  return { questions, errors: allErrors };
}

function formatParseErrors(errors, limit = 10) {
  const shown = errors.slice(0, limit);
  let msg = "⚠️ Faylda xatoliklar topildi:\n" + shown.map((e) => `• ${e}`).join("\n");
  if (errors.length > limit) {
    msg += `\n... va yana ${errors.length - limit} ta xatolik.`;
  }
  return msg;
}

export {
  parseQuizTxt,
  formatParseErrors,
};