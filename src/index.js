// ============================================================
//  ربات بازی جورچین Bale
//  + هوش مصنوعی DeepSeek
//  + پنل ادمین کامل با صفحه‌بندی
//  + Cron انقضای خودکار بازی‌ها
//  + امنیت Webhook با Secret Token
//  + پشتیبانی کیف پول و پرداخت بله (با BALE_PROVIDER_TOKEN اختیاری)
//  Cloudflare Workers + D1
// ============================================================

const BALE_API_DEFAULT = "https://tapi.bale.ai";
const DEEPSEEK_API_DEFAULT = "https://api.deepseek.com";

// ---------- تنظیمات ثابت ----------
const GAME_DURATION_MS = 5 * 60 * 1000;      // ۵ دقیقه
const PURCHASE_AMOUNT_IRR = 3000000;         // ۳,۰۰۰,۰۰۰ ریال
const PURCHASE_TOKENS = 1000;                // توکن دریافتی
const REWARD_TOKENS_WIN = 10;                // توکن پاداش برد
const REWARD_SCORE_WIN = 100;                // امتیاز برد
const MIN_WITHDRAW_TOKENS = 100;             // حداقل برداشت
const TOKEN_TO_IRR = 30000;                  // هر توکن = ۳۰,۰۰۰ ریال
const USERS_PAGE_SIZE = 10;                  // اندازه صفحه کاربران

// ============================================================
//  ابزارهای Bale API
// ============================================================
async function baleRequest(env, method, payload = {}) {
  const base = env.BALE_API_BASE || BALE_API_DEFAULT;
  const token = env.BALE_TOKEN;
  if (!token) {
    console.error("BALE_TOKEN is missing in env!");
    return { ok: false, description: "BALE_TOKEN missing" };
  }
  const url = `${base}/bot${token}/${method}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!data.ok) {
      console.warn(`Bale API ${method} failed:`, data.error_code, data.description);
    }
    return data;
  } catch (e) {
    console.error(`baleRequest(${method}) network error:`, e?.message || e);
    return { ok: false, error: e?.message || "network" };
  }
}

async function sendMessage(env, chatId, text, replyMarkup = null) {
  if (!chatId) return { ok: false };
  const payload = { chat_id: chatId, text, parse_mode: "HTML" };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return baleRequest(env, "sendMessage", payload);
}

async function safeEditMessage(env, chatId, messageId, text, replyMarkup = null) {
  if (!chatId || !messageId) return { ok: false };
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const res = await baleRequest(env, "editMessageText", payload);
  if (res && res.ok === false) {
    const desc = String(res.description || "");
    if (!desc.includes("message is not modified")) {
      console.warn("editMessageText failed:", desc);
    }
  }
  return res;
}

async function answerCallback(env, callbackId, text = "") {
  if (!callbackId) return { ok: false };
  return baleRequest(env, "answerCallbackQuery", {
    callback_query_id: callbackId,
    text,
  });
}

// ============================================================
//  DeepSeek AI
// ============================================================
async function askDeepSeek(env, prompt, systemPrompt) {
  try {
    const base = env.DEEPSEEK_API_BASE || DEEPSEEK_API_DEFAULT;
    if (!env.DEEPSEEK_KEY) {
      console.error("DEEPSEEK_KEY is missing!");
      return "کلید هوش مصنوعی تنظیم نشده است.";
    }
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.DEEPSEEK_KEY}`,
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        messages: [
          {
            role: "system",
            content:
              systemPrompt ||
              "تو یک دستیار بازی جورچین هستی. راهنمایی‌های کوتاه و مفید به فارسی بده.",
          },
          { role: "user", content: prompt },
        ],
        max_tokens: 400,
        temperature: 0.7,
      }),
    });
    if (!res.ok) {
      console.error("DeepSeek HTTP error:", res.status);
      return "خطا در ارتباط با هوش مصنوعی.";
    }
    const data = await res.json();
    return (
      data?.choices?.[0]?.message?.content ||
      "متاسفانه الان نمی‌تونم جواب بدم."
    );
  } catch (e) {
    console.error("DeepSeek error:", e?.message || e);
    return "خطا در ارتباط با هوش مصنوعی.";
  }
}

// ============================================================
//  دیتابیس
// ============================================================
async function getUser(db, userId) {
  try {
    return await db
      .prepare("SELECT * FROM users WHERE bale_user_id = ?")
      .bind(userId)
      .first();
  } catch (e) {
    console.error("getUser DB error:", e?.message || e);
    return null;
  }
}

async function registerUser(db, userId, firstName, lastName, phone) {
  await db
    .prepare(
      `INSERT INTO users (bale_user_id, first_name, last_name, phone)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bale_user_id) DO UPDATE SET
         first_name = excluded.first_name,
         last_name = excluded.last_name,
         phone = excluded.phone,
         updated_at = datetime('now')`
    )
    .bind(userId, firstName, lastName, phone)
    .run();
}

async function addTokens(db, userId, tokens) {
  await db
    .prepare(
      "UPDATE users SET tokens = tokens + ?, updated_at = datetime('now') WHERE bale_user_id = ?"
    )
    .bind(tokens, userId)
    .run();
}

async function setUserState(db, userId, state, data = null) {
  try {
    await db
      .prepare(
        `INSERT INTO users (bale_user_id, first_name, last_name, phone, state, state_data)
         VALUES (?, '', '', '', ?, ?)
         ON CONFLICT(bale_user_id) DO UPDATE SET
           state = excluded.state,
           state_data = excluded.state_data,
           updated_at = datetime('now')`
      )
      .bind(userId, state, data)
      .run();
  } catch (e) {
    console.error("setUserState error:", e?.message || e);
  }
}

// ============================================================
//  منطق جورچین
// ============================================================
function createInitialBoard() {
  return [1, 2, 3, 4, 5, 6, 7, 8, 0];
}

function getNeighbors() {
  return {
    0: [1, 3], 1: [0, 2, 4], 2: [1, 5],
    3: [0, 4, 6], 4: [1, 3, 5, 7], 5: [2, 4, 8],
    6: [3, 7], 7: [4, 6, 8], 8: [5, 7],
  };
}

function shuffleBoard(board, moves = 120) {
  const b = [...board];
  const neighbors = getNeighbors();
  for (let i = 0; i < moves; i++) {
    const idx = b.indexOf(0);
    const opts = neighbors[idx];
    if (!opts || !opts.length) break;
    const swapIdx = opts[Math.floor(Math.random() * opts.length)];
    [b[idx], b[swapIdx]] = [b[swapIdx], b[idx]];
  }
  return b;
}

function renderBoard(board) {
  const cell = (v) => (v === 0 ? "⬜" : `${v}️⃣`);
  return (
    `${cell(board[0])} ${cell(board[1])} ${cell(board[2])}\n` +
    `${cell(board[3])} ${cell(board[4])} ${cell(board[5])}\n` +
    `${cell(board[6])} ${cell(board[7])} ${cell(board[8])}`
  );
}

function getBoardKeyboard(board, gameId) {
  const btn = (v, i) => ({
    text: v === 0 ? "⬜" : `${v}`,
    callback_data: `mv_${gameId}_${i}`,
  });
  return {
    inline_keyboard: [
      [btn(board[0], 0), btn(board[1], 1), btn(board[2], 2)],
      [btn(board[3], 3), btn(board[4], 4), btn(board[5], 5)],
      [btn(board[6], 6), btn(board[7], 7), btn(board[8], 8)],
      [{ text: "🔙 بازگشت به منو", callback_data: "menu" }],
    ],
  };
}

function isSolved(board) {
  return board.every((v, i) => (i === 8 ? v === 0 : v === i + 1));
}

async function startGame(db, userId) {
  const existing = await db
    .prepare("SELECT * FROM games WHERE bale_user_id = ? AND status = 'active'")
    .bind(userId)
    .first();

  if (existing) {
    const stillActive = new Date(existing.expires_at) > new Date();
    if (stillActive) {
      return {
        error:
          "شما یک بازی فعال دارید. ابتدا آن را تمام کنید یا صبر کنید تا منقضی شود.",
      };
    }
    await db
      .prepare("UPDATE games SET status = 'expired' WHERE id = ?")
      .bind(existing.id)
      .run();
  }

  const board = shuffleBoard(createInitialBoard());
  const expiresAt = new Date(Date.now() + GAME_DURATION_MS).toISOString();

  const result = await db
    .prepare(
      "INSERT INTO games (bale_user_id, board_state, expires_at) VALUES (?, ?, ?)"
    )
    .bind(userId, JSON.stringify(board), expiresAt)
    .run();

  return {
    gameId: result?.meta?.last_row_id ?? 0,
    board,
    expiresAt,
  };
}

// ============================================================
//  منوی اصلی
// ============================================================
async function showMainMenu(env, chatId, user) {
  await sendMessage(
    env,
    chatId,
    `سلام ${user.first_name || "کاربر"}! 👋\n\n` +
      `💰 توکن: <b>${user.tokens}</b>\n` +
      `🏆 امتیاز کل: <b>${user.total_score}</b>\n\n` +
      `چه کاری انجام دهیم؟`,
    {
      keyboard: [
        [{ text: "🎮 بازی جدید" }, { text: "💰 کیف پول" }],
        [{ text: "🛒 خرید امتیاز" }, { text: "📤 برداشت" }],
        [{ text: "❓ راهنما" }, { text: "🤖 پرسش از AI" }],
      ],
      resize_keyboard: true,
    }
  );
}

// ============================================================
//  پردازش پیام متنی
// ============================================================
async function handleMessage(env, db, msg) {
  const userId = String(msg.from.id);
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  const isAdmin = env.ADMIN_USER_ID && userId === String(env.ADMIN_USER_ID);

  if (isAdmin && text.startsWith("/admin")) {
    await handleAdmin(env, db, chatId, text);
    return;
  }

  if (text === "/start") {
    const user = await getUser(db, userId);
    if (!user || !user.phone) {
      await setUserState(db, userId, "awaiting_registration");
      await sendMessage(
        env,
        chatId,
        "سلام! 👋\nبه ربات بازی جورچین خوش آمدید.\n\n" +
          "برای شروع، لطفاً <b>نام، نام خانوادگی و شماره تماس</b> خود را در یک پیام بفرستید.\n\n" +
          "مثال:\n<code>علی محمدی 09123456789</code>"
      );
      return;
    }
    if (user.is_banned) {
      await sendMessage(env, chatId, "⛔️ حساب شما مسدود شده است.");
      return;
    }
    await setUserState(db, userId, null, null);
    await showMainMenu(env, chatId, user);
    return;
  }

  if (text === "/cancel") {
    await setUserState(db, userId, null, null);
    await sendMessage(env, chatId, "✅ عملیات لغو شد.");
    const user = await getUser(db, userId);
    if (user && user.phone) await showMainMenu(env, chatId, user);
    return;
  }

  const user = await getUser(db, userId);
  if (!user || !user.phone) {
    const parts = text.split(/\s+/).filter(Boolean);
    if (parts.length >= 3) {
      const phone = parts[parts.length - 1];
      const lastName = parts[parts.length - 2];
      const firstName = parts.slice(0, parts.length - 2).join(" ");
      if (/^09\d{9}$/.test(phone)) {
        await registerUser(db, userId, firstName, lastName, phone);
        await setUserState(db, userId, null, null);
        await sendMessage(
          env,
          chatId,
          `✅ ثبت‌نام با موفقیت انجام شد!\n\n` +
            `👤 نام: ${firstName} ${lastName}\n` +
            `📞 شماره: ${phone}\n\n` +
            `حالا می‌توانید بازی کنید.`,
          {
            keyboard: [
              [{ text: "🎮 بازی جدید" }, { text: "💰 کیف پول" }],
            ],
            resize_keyboard: true,
          }
        );
        return;
      }
    }
    await sendMessage(
      env,
      chatId,
      "لطفاً فرمت صحیح را وارد کنید:\n<code>نام فامیل شماره</code>\nمثال: <code>علی محمدی 09123456789</code>"
    );
    return;
  }

  if (user.is_banned) {
    await sendMessage(env, chatId, "⛔️ حساب شما مسدود شده است.");
    return;
  }

  if (user.state === "awaiting_iban") {
    const iban = text.replace(/\s+/g, "").toUpperCase();
    if (!/^IR\d{24}$/.test(iban)) {
      await sendMessage(
        env,
        chatId,
        "❌ شماره شبا نامعتبر است. باید با IR شروع شده و ۲۴ رقم داشته باشد.\nبرای لغو /cancel را بزنید."
      );
      return;
    }
    const tokensToWithdraw = user.tokens;
    if (tokensToWithdraw < MIN_WITHDRAW_TOKENS) {
      await setUserState(db, userId, null, null);
      await sendMessage(env, chatId, "⚠️ موجودی توکن شما برای برداشت کافی نیست.");
      return;
    }
    const amount = tokensToWithdraw * TOKEN_TO_IRR;
    await db
      .prepare(
        "INSERT INTO withdrawals (bale_user_id, tokens, amount, iban) VALUES (?, ?, ?, ?)"
      )
      .bind(userId, tokensToWithdraw, amount, iban)
      .run();
    await db
      .prepare(
        "UPDATE users SET tokens = 0, state = NULL, state_data = NULL, updated_at = datetime('now') WHERE bale_user_id = ?"
      )
      .bind(userId)
      .run();

    await sendMessage(
      env,
      chatId,
      `✅ درخواست برداشت ثبت شد!\n\n` +
        `🪙 توکن: ${tokensToWithdraw}\n` +
        `💵 مبلغ: ${amount.toLocaleString()} ریال\n` +
        `🏦 شبا: ${iban}\n\n` +
        `درخواست شما در صف بررسی ادمین قرار گرفت.`
    );

    try {
      if (env.ADMIN_USER_ID) {
        await sendMessage(
          env,
          env.ADMIN_USER_ID,
          `🔔 <b>درخواست برداشت جدید</b>\n\n` +
            `👤 کاربر: ${user.first_name} ${user.last_name}\n` +
            `🆔 آیدی: <code>${userId}</code>\n` +
            `📞 شماره: ${user.phone}\n` +
            `🪙 توکن: ${tokensToWithdraw}\n` +
            `💵 مبلغ: ${amount.toLocaleString()} ریال\n` +
            `🏦 شبا: <code>${iban}</code>`
        );
      }
    } catch {}
    return;
  }

  if (user.state === "awaiting_ai_question") {
    await setUserState(db, userId, null, null);
    await sendMessage(env, chatId, "🤖 در حال فکر کردن...");
    const answer = await askDeepSeek(
      env,
      text,
      "تو یک دستیار بازی جورچین (پازل ۳x۳) هستی. کاربر سوال پرسیده. پاسخ کوتاه، دقیق و به فارسی بده."
    );
    await sendMessage(env, chatId, `🤖 <b>پاسخ هوش مصنوعی:</b>\n\n${answer}`);
    return;
  }

  if (text === "/help" || text === "❓ راهنما") {
    await sendMessage(
      env,
      chatId,
      `📖 <b>راهنما</b>\n\n` +
        `<b>دستورات:</b>\n` +
        `/start - منوی اصلی\n` +
        `/play - شروع بازی جدید\n` +
        `/wallet - کیف پول\n` +
        `/buy - خرید امتیاز\n` +
        `/withdraw - برداشت\n` +
        `/cancel - لغو عملیات جاری\n` +
        `/help - راهنما\n\n` +
        `<b>قوانین بازی:</b>\n` +
        `• جورچین ۳x۳ با ۵ دقیقه زمان\n` +
        `• اعداد ۱ تا ۸ را به ترتیب بچینید\n` +
        `• خانه خالی با خانه‌های مجاور جابجا می‌شود\n` +
        `• برنده شدن: ${REWARD_SCORE_WIN} امتیاز و ${REWARD_TOKENS_WIN} توکن\n\n` +
        `<b>💡 نکته:</b> در حین بازی می‌توانید هر سوالی بپرسید تا هوش مصنوعی راهنمایی‌تان کند.`
    );
    return;
  }

  if (text === "/wallet" || text === "💰 کیف پول") {
    const freshUser = await getUser(db, userId);
    const worth = freshUser.tokens * TOKEN_TO_IRR;
    await sendMessage(
      env,
      chatId,
      `💰 <b>کیف پول شما</b>\n\n` +
        `🪙 توکن: <b>${freshUser.tokens}</b>\n` +
        `💵 ارزش تقریبی: ${worth.toLocaleString()} ریال\n` +
        `🏆 امتیاز کل: <b>${freshUser.total_score}</b>\n\n` +
        `🛒 خرید: /buy\n` +
        `📤 برداشت: /withdraw`
    );
    return;
  }

  if (text === "/play" || text === "🎮 بازی جدید") {
    const result = await startGame(db, userId);
    if (result.error) {
      await sendMessage(env, chatId, `⚠️ ${result.error}`);
      return;
    }
    await sendMessage(
      env,
      chatId,
      `🎮 <b>بازی جورچین شروع شد!</b>\n\n` +
        `⏱ زمان: ۵ دقیقه\n` +
        `🎯 اعداد را به ترتیب ۱ تا ۸ بچینید.\n\n` +
        `${renderBoard(result.board)}\n\n` +
        `روی خانه‌ای که می‌خواهید با ⬜ جابجا شود کلیک کنید.\n` +
        `💡 هر زمان سوال داشتید، بپرسید تا AI راهنمایی‌تان کند.`,
      getBoardKeyboard(result.board, result.gameId)
    );
    return;
  }

  if (text === "/buy" || text === "🛒 خرید امتیاز") {
    // provider_token: اگر BALE_PROVIDER_TOKEN ست شده باشد، از آن استفاده می‌کند؛
    // در غیر این صورت خالی می‌ماند (سازگار با کیف پول داخلی بله)
    const providerToken = env.BALE_PROVIDER_TOKEN || "";
    await baleRequest(env, "sendInvoice", {
      chat_id: chatId,
      title: `خرید ${PURCHASE_TOKENS} توکن`,
      description: `با خرید این بسته، ${PURCHASE_TOKENS} توکن به کیف پول شما اضافه می‌شود.`,
      payload: JSON.stringify({
        userId,
        type: "token_purchase",
        tokens: PURCHASE_TOKENS,
      }),
      provider_token: providerToken,
      currency: "IRR",
      prices: [
        { label: `${PURCHASE_TOKENS} توکن`, amount: PURCHASE_AMOUNT_IRR },
      ],
    });
    return;
  }

  if (text === "/withdraw" || text === "📤 برداشت") {
    const freshUser = await getUser(db, userId);
    if (freshUser.tokens < MIN_WITHDRAW_TOKENS) {
      await sendMessage(
        env,
        chatId,
        `⚠️ حداقل توکن برای برداشت ${MIN_WITHDRAW_TOKENS} توکن است.\nموجودی شما: ${freshUser.tokens}`
      );
      return;
    }
    const amount = freshUser.tokens * TOKEN_TO_IRR;
    await setUserState(db, userId, "awaiting_iban");
    await sendMessage(
      env,
      chatId,
      `📤 <b>درخواست برداشت</b>\n\n` +
        `🪙 توکن قابل برداشت: ${freshUser.tokens}\n` +
        `💵 مبلغ: ${amount.toLocaleString()} ریال\n\n` +
        `لطفاً شماره شبا (IBAN) خود را وارد کنید:\n` +
        `مثال: <code>IR123456789012345678901234</code>\n\n` +
        `برای لغو /cancel را بزنید.`
    );
    return;
  }

  if (text === "🤖 پرسش از AI") {
    await setUserState(db, userId, "awaiting_ai_question");
    await sendMessage(
      env,
      chatId,
      "🤖 سوال خود را بنویسید:\nبرای لغو /cancel را بزنید."
    );
    return;
  }

  const activeGame = await db
    .prepare(
      "SELECT * FROM games WHERE bale_user_id = ? AND status = 'active'"
    )
    .bind(userId)
    .first();

  if (activeGame) {
    if (new Date(activeGame.expires_at) < new Date()) {
      await db
        .prepare("UPDATE games SET status = 'expired' WHERE id = ?")
        .bind(activeGame.id)
        .run();
      await sendMessage(env, chatId, "⏰ زمان بازی تمام شد! برای شروع مجدد /play را بزنید.");
      return;
    }
    const board = JSON.parse(activeGame.board_state);
    await sendMessage(env, chatId, "🤖 در حال تحلیل وضعیت...");
    const answer = await askDeepSeek(
      env,
      `وضعیت فعلی صفحه جورچین (0=خانه خالی): ${JSON.stringify(board)}\n` +
        `کاربر می‌پرسد: ${text}\n` +
        `راهنمایی کوتاه و عملی برای حل جورچین بده.`,
      "تو یک مربی جورچین ۳x۳ هستی. با دقت به وضعیت صفحه نگاه کن و راهنمایی کوتاه و دقیق به فارسی بده."
    );
    await sendMessage(env, chatId, `🤖 <b>راهنمایی:</b>\n\n${answer}`);
    return;
  }

  await showMainMenu(env, chatId, user);
}

// ============================================================
//  پردازش Callback
// ============================================================
async function handleCallback(env, db, cb) {
  const userId = String(cb.from.id);
  const chatId = cb.message?.chat?.id;
  const messageId = cb.message?.message_id;
  const data = cb.data || "";

  await answerCallback(env, cb.id);

  if (!chatId) return;

  if (data === "menu") {
    const user = await getUser(db, userId);
    if (user && user.phone) {
      await safeEditMessage(
        env,
        chatId,
        messageId,
        "🏠 در حال بازگشت به منوی اصلی..."
      );
      await showMainMenu(env, chatId, user);
    } else {
      await sendMessage(env, chatId, "لطفاً ابتدا /start را بزنید.");
    }
    return;
  }

  if (data.startsWith("mv_")) {
    const parts = data.split("_");
    const gameId = parseInt(parts[1]);
    const cellIdx = parseInt(parts[2]);

    if (isNaN(gameId) || isNaN(cellIdx) || cellIdx < 0 || cellIdx > 8) {
      return;
    }

    const game = await db
      .prepare(
        "SELECT * FROM games WHERE id = ? AND bale_user_id = ? AND status = 'active'"
      )
      .bind(gameId, userId)
      .first();

    if (!game) {
      await sendMessage(env, chatId, "⚠️ بازی فعالی یافت نشد.");
      return;
    }

    if (new Date(game.expires_at) < new Date()) {
      await db
        .prepare("UPDATE games SET status = 'expired' WHERE id = ?")
        .bind(gameId)
        .run();
      await safeEditMessage(
        env,
        chatId,
        messageId,
        "⏰ زمان بازی تمام شد! برای شروع مجدد /play را بزنید."
      );
      return;
    }

    const board = JSON.parse(game.board_state);
    const emptyIdx = board.indexOf(0);
    const neighbors = getNeighbors();

    if (!neighbors[emptyIdx] || !neighbors[emptyIdx].includes(cellIdx)) {
      return;
    }

    [board[emptyIdx], board[cellIdx]] = [board[cellIdx], board[emptyIdx]];

    if (isSolved(board)) {
      await db
        .prepare(
          "UPDATE games SET status = 'completed', board_state = ?, score = ?, completed_at = datetime('now') WHERE id = ?"
        )
        .bind(JSON.stringify(board), REWARD_SCORE_WIN, gameId)
        .run();

      await db
        .prepare(
          "UPDATE users SET tokens = tokens + ?, total_score = total_score + ?, updated_at = datetime('now') WHERE bale_user_id = ?"
        )
        .bind(REWARD_TOKENS_WIN, REWARD_SCORE_WIN, userId)
        .run();

      await db
        .prepare(
          "INSERT INTO transactions (bale_user_id, type, amount, tokens, status) VALUES (?, 'reward', 0, ?, 'completed')"
        )
        .bind(userId, REWARD_TOKENS_WIN)
        .run();

      const freshUser = await getUser(db, userId);
      await safeEditMessage(
        env,
        chatId,
        messageId,
        `🎉 <b>تبریک! جورچین را حل کردید!</b>\n\n` +
          `${renderBoard(board)}\n\n` +
          `🏆 امتیاز: ${REWARD_SCORE_WIN}\n` +
          `🪙 توکن دریافتی: ${REWARD_TOKENS_WIN}\n` +
          `💰 موجودی توکن: ${freshUser?.tokens ?? 0}\n\n` +
          `برای بازی جدید /play را بزنید.`
      );
      return;
    }

    await db
      .prepare("UPDATE games SET board_state = ? WHERE id = ?")
      .bind(JSON.stringify(board), gameId)
      .run();

    const remainingMs = new Date(game.expires_at) - Date.now();
    const remainingSec = Math.max(0, Math.floor(remainingMs / 1000));
    const min = Math.floor(remainingSec / 60);
    const sec = remainingSec % 60;

    await safeEditMessage(
      env,
      chatId,
      messageId,
      `🎮 <b>بازی جورچین</b>\n` +
        `⏱ زمان باقی‌مانده: ${min}:${sec.toString().padStart(2, "0")}\n\n` +
        `${renderBoard(board)}`,
      getBoardKeyboard(board, gameId)
    );
    return;
  }

  if (data.startsWith("adm_")) {
    if (!env.ADMIN_USER_ID || userId !== String(env.ADMIN_USER_ID)) {
      return;
    }
    await handleAdminCallback(env, db, chatId, messageId, data);
    return;
  }
}

// ============================================================
//  پردازش پیش‌پرداخت (pre_checkout_query) — الزامی برای Bale
// ============================================================
async function handlePreCheckoutQuery(env, db, q) {
  const userId = String(q.from.id);
  console.log(`Pre-checkout from ${userId}, amount=${q.total_amount}, currency=${q.currency}`);
  try {
    let payload = {};
    try {
      payload = JSON.parse(q.invoice_payload || "{}");
    } catch {}

    const expectedTokens = Number(payload.tokens) || PURCHASE_TOKENS;
    if (
      q.currency !== "IRR" ||
      Number(q.total_amount) !== PURCHASE_AMOUNT_IRR ||
      expectedTokens !== PURCHASE_TOKENS
    ) {
      await baleRequest(env, "answerPreCheckoutQuery", {
        pre_checkout_query_id: q.id,
        ok: false,
        error_message: "مبلغ یا ارز پرداخت نامعتبر است.",
      });
      return;
    }
    await baleRequest(env, "answerPreCheckoutQuery", {
      pre_checkout_query_id: q.id,
      ok: true,
    });
  } catch (e) {
    console.error("pre_checkout error:", e?.message || e);
    await baleRequest(env, "answerPreCheckoutQuery", {
      pre_checkout_query_id: q.id,
      ok: false,
      error_message: "خطای موقت. لطفاً دوباره تلاش کنید.",
    });
  }
}

// ============================================================
//  پرداخت موفق (successful_payment)
// ============================================================
async function handleSuccessfulPayment(env, db, msg) {
  const payment = msg.successful_payment;
  const userId = String(msg.from.id);
  const chatId = msg.chat.id;

  let payload = {};
  try {
    payload = JSON.parse(payment.invoice_payload || "{}");
  } catch {}

  const tokensToAdd = Number(payload.tokens) || PURCHASE_TOKENS;
  const totalAmount = Number(payment.total_amount) || 0;

  const chargeId =
    payment.telegram_payment_charge_id ||
    payment.provider_payment_charge_id ||
    null;

  if (chargeId) {
    const dup = await db
      .prepare("SELECT id FROM transactions WHERE reference_id = ? LIMIT 1")
      .bind(chargeId)
      .first();
    if (dup) {
      console.warn("Duplicate successful_payment ignored:", chargeId);
      return;
    }
  }

  await addTokens(db, userId, tokensToAdd);
  await db
    .prepare(
      `INSERT INTO transactions (bale_user_id, type, amount, tokens, status, reference_id)
       VALUES (?, 'purchase', ?, ?, 'completed', ?)`
    )
    .bind(userId, totalAmount, tokensToAdd, chargeId)
    .run();

  const freshUser = await getUser(db, userId);
  await sendMessage(
    env,
    chatId,
    `✅ <b>پرداخت با موفقیت انجام شد!</b>\n\n` +
      `💵 مبلغ: ${totalAmount.toLocaleString()} ریال\n` +
      `🪙 توکن اضافه شده: ${tokensToAdd}\n` +
      `💰 موجودی جدید: ${freshUser?.tokens ?? tokensToAdd}`
  );

  try {
    if (env.ADMIN_USER_ID) {
      await sendMessage(
        env,
        env.ADMIN_USER_ID,
        `💳 <b>پرداخت جدید</b>\n\n` +
          `👤 ${freshUser?.first_name || ""} ${freshUser?.last_name || ""}\n` +
          `🆔 <code>${userId}</code>\n` +
          `💵 ${totalAmount.toLocaleString()} ریال\n` +
          `🪙 +${tokensToAdd} توکن`
      );
    }
  } catch {}
}

// ============================================================
//  ============== پنل ادمین ==============
// ============================================================
async function handleAdmin(env, db, chatId, text) {
  const cmd = text.replace("/admin", "").trim();
  const parts = cmd ? cmd.split(/\s+/) : [];
  const action = parts[0] || "";

  if (action === "" || action === "help") {
    await sendMessage(
      env,
      chatId,
      `🛠 <b>پنل مدیریت</b>\n\n` +
        `/admin stats - آمار کلی\n` +
        `/admin users [صفحه] - لیست کاربران با صفحه‌بندی\n` +
        `/admin user &lt;id&gt; - اطلاعات کاربر\n` +
        `/admin addtoken &lt;id&gt; &lt;amount&gt; - افزودن توکن\n` +
        `/admin ban &lt;id&gt; - مسدود کردن\n` +
        `/admin unban &lt;id&gt; - رفع مسدودی\n` +
        `/admin withdrawals - لیست برداشت‌های در انتظار\n` +
        `/admin approve &lt;id&gt; - تأیید برداشت\n` +
        `/admin reject &lt;id&gt; - رد برداشت\n` +
        `/admin broadcast &lt;message&gt; - ارسال پیام همگانی\n` +
        `/admin panel - پنل دکمه‌ای`
    );
    return;
  }

  if (action === "panel") {
    await sendMessage(env, chatId, `🛠 <b>پنل مدیریت</b>`, {
      inline_keyboard: [
        [
          { text: "📊 آمار", callback_data: "adm_stats" },
          { text: "👥 کاربران", callback_data: "adm_users" },
        ],
        [
          { text: "📤 برداشت‌ها", callback_data: "adm_withdrawals" },
          { text: "🔔 اطلاع‌رسانی", callback_data: "adm_broadcast_help" },
        ],
      ],
    });
    return;
  }

  if (action === "stats") {
    const users = await db.prepare("SELECT COUNT(*) as c FROM users WHERE phone != ''").first();
    const banned = await db
      .prepare("SELECT COUNT(*) as c FROM users WHERE is_banned = 1")
      .first();
    const completedGames = await db
      .prepare("SELECT COUNT(*) as c FROM games WHERE status = 'completed'")
      .first();
    const totalGames = await db
      .prepare("SELECT COUNT(*) as c FROM games")
      .first();
    const activeGames = await db
      .prepare("SELECT COUNT(*) as c FROM games WHERE status = 'active'")
      .first();
    const tokens = await db
      .prepare("SELECT COALESCE(SUM(tokens), 0) as s FROM users")
      .first();
    const scores = await db
      .prepare("SELECT COALESCE(SUM(total_score), 0) as s FROM users")
      .first();
    const purchaseSum = await db
      .prepare(
        "SELECT COALESCE(SUM(amount), 0) as s FROM transactions WHERE type = 'purchase' AND status = 'completed'"
      )
      .first();
    const pendingWithdrawals = await db
      .prepare("SELECT COUNT(*) as c FROM withdrawals WHERE status = 'pending'")
      .first();

    await sendMessage(
      env,
      chatId,
      `📊 <b>آمار کلی</b>\n\n` +
        `👥 کل کاربران: ${users.c}\n` +
        `⛔️ مسدود شده: ${banned.c}\n\n` +
        `🎮 کل بازی‌ها: ${totalGames.c}\n` +
        `🏆 بازی‌های برده: ${completedGames.c}\n` +
        `⏳ بازی‌های فعال: ${activeGames.c}\n\n` +
        `🪙 کل توکن‌های در گردش: ${tokens.s}\n` +
        `🏆 کل امتیازات: ${scores.s}\n\n` +
        `💵 مجموع پرداختی‌ها: ${purchaseSum.s.toLocaleString()} ریال\n` +
        `📤 برداشت‌های در انتظار: ${pendingWithdrawals.c}`
    );
    return;
  }

  if (action === "users") {
    const page = Math.max(1, parseInt(parts[1]) || 1);
    const offset = (page - 1) * USERS_PAGE_SIZE;

    const total = await db
      .prepare("SELECT COUNT(*) as c FROM users WHERE phone != ''")
      .first();
    const totalPages = Math.max(1, Math.ceil(total.c / USERS_PAGE_SIZE));

    const result = await db
      .prepare(
        "SELECT bale_user_id, first_name, last_name, phone, tokens, is_banned " +
          "FROM users WHERE phone != '' ORDER BY updated_at DESC LIMIT ? OFFSET ?"
      )
      .bind(USERS_PAGE_SIZE, offset)
      .all();

    if (!result.results.length) {
      await sendMessage(env, chatId, "کاربری یافت نشد.");
      return;
    }

    let txt =
      `👥 <b>کاربران — صفحه ${page} از ${totalPages}</b>\n` +
      `(کل: ${total.c} کاربر)\n\n`;
    for (const u of result.results) {
      txt +=
        `${u.is_banned ? "⛔️" : "✅"} ${u.first_name} ${u.last_name} | ` +
        `<code>${u.bale_user_id}</code> | 🪙 ${u.tokens}\n`;
    }

    const navButtons = [];
    if (page > 1) {
      navButtons.push({
        text: "⬅️ قبلی",
        callback_data: `adm_users_page_${page - 1}`,
      });
    }
    if (page < totalPages) {
      navButtons.push({
        text: "بعدی ➡️",
        callback_data: `adm_users_page_${page + 1}`,
      });
    }

    const inlineKeyboard = [];
    if (navButtons.length) inlineKeyboard.push(navButtons);
    inlineKeyboard.push([{ text: "🔙 بازگشت", callback_data: "adm_back" }]);

    await sendMessage(env, chatId, txt, { inline_keyboard: inlineKeyboard });
    return;
  }

  if (action === "user") {
    const targetId = parts[1];
    if (!targetId) {
      await sendMessage(env, chatId, "استفاده: /admin user &lt;id&gt;");
      return;
    }
    const u = await getUser(db, targetId);
    if (!u || !u.phone) {
      await sendMessage(env, chatId, "کاربر یافت نشد.");
      return;
    }
    const gamesCount = await db
      .prepare(
        "SELECT COUNT(*) as c FROM games WHERE bale_user_id = ? AND status = 'completed'"
      )
      .bind(targetId)
      .first();
    await sendMessage(
      env,
      chatId,
      `👤 <b>اطلاعات کاربر</b>\n\n` +
        `🆔: <code>${u.bale_user_id}</code>\n` +
        `👤 نام: ${u.first_name} ${u.last_name}\n` +
        `📞 تلفن: ${u.phone}\n` +
        `🪙 توکن: ${u.tokens}\n` +
        `🏆 امتیاز: ${u.total_score}\n` +
        `🎮 بردها: ${gamesCount.c}\n` +
        `⛔️ مسدود: ${u.is_banned ? "بله" : "خیر"}\n` +
        `📅 عضویت: ${u.created_at}`
    );
    return;
  }

  if (action === "addtoken") {
    const targetId = parts[1];
    const amount = parseInt(parts[2]);
    if (!targetId || isNaN(amount) || amount === 0) {
      await sendMessage(
        env,
        chatId,
        "استفاده: /admin addtoken &lt;id&gt; &lt;amount&gt;"
      );
      return;
    }
    const u = await getUser(db, targetId);
    if (!u || !u.phone) {
      await sendMessage(env, chatId, "کاربر یافت نشد.");
      return;
    }
    await addTokens(db, targetId, amount);
    await sendMessage(
      env,
      chatId,
      `✅ ${amount} توکن به کاربر <code>${targetId}</code> اضافه شد.`
    );

    try {
      await sendMessage(
        env,
        targetId,
        `🎁 <b>هدیه از طرف مدیریت!</b>\n\n${amount} توکن به حساب شما اضافه شد.`
      );
    } catch {}
    return;
  }

  if (action === "ban" || action === "unban") {
    const targetId = parts[1];
    if (!targetId) {
      await sendMessage(env, chatId, `استفاده: /admin ${action} &lt;id&gt;`);
      return;
    }
    const flag = action === "ban" ? 1 : 0;
    await db
      .prepare(
        "UPDATE users SET is_banned = ?, updated_at = datetime('now') WHERE bale_user_id = ?"
      )
      .bind(flag, targetId)
      .run();
    await sendMessage(
      env,
      chatId,
      `✅ کاربر <code>${targetId}</code> ${action === "ban" ? "مسدود" : "رفع مسدودی"} شد.`
    );
    return;
  }

  if (action === "withdrawals") {
    const result = await db
      .prepare(
        "SELECT * FROM withdrawals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20"
      )
      .all();
    if (!result.results.length) {
      await sendMessage(
        env,
        chatId,
        "هیچ درخواست برداشت در انتظاری وجود ندارد."
      );
      return;
    }
    let txt = `📤 <b>برداشت‌های در انتظار</b>\n\n`;
    for (const w of result.results) {
      txt += `#${w.id} | ${w.bale_user_id} | 🪙 ${w.tokens} | 💵 ${w.amount.toLocaleString()} ریال\n🏦 <code>${w.iban}</code>\n\n`;
    }
    txt += `\nتأیید: /admin approve &lt;id&gt;\nرد: /admin reject &lt;id&gt;`;
    await sendMessage(env, chatId, txt);
    return;
  }

  if (action === "approve" || action === "reject") {
    const wid = parseInt(parts[1]);
    if (isNaN(wid)) {
      await sendMessage(env, chatId, `استفاده: /admin ${action} &lt;id&gt;`);
      return;
    }
    const w = await db
      .prepare("SELECT * FROM withdrawals WHERE id = ?")
      .bind(wid)
      .first();
    if (!w) {
      await sendMessage(env, chatId, "درخواست یافت نشد.");
      return;
    }
    if (w.status !== "pending") {
      await sendMessage(env, chatId, "این درخواست قبلاً پردازش شده است.");
      return;
    }

    if (action === "approve") {
      await db
        .prepare(
          "UPDATE withdrawals SET status = 'approved', processed_at = datetime('now') WHERE id = ?"
        )
        .bind(wid)
        .run();
      await db
        .prepare(
          "INSERT INTO transactions (bale_user_id, type, amount, tokens, status) VALUES (?, 'withdraw', ?, ?, 'completed')"
        )
        .bind(w.bale_user_id, w.amount, w.tokens)
        .run();

      await sendMessage(env, chatId, `✅ برداشت #${wid} تأیید شد.`);
      try {
        await sendMessage(
          env,
          w.bale_user_id,
          `✅ <b>درخواست برداشت شما تأیید شد!</b>\n\n` +
            `🪙 توکن: ${w.tokens}\n` +
            `💵 مبلغ: ${w.amount.toLocaleString()} ریال\n` +
            `🏦 شبا: <code>${w.iban}</code>\n\n` +
            `مبلغ طی ۲۴ ساعت آینده به حساب شما واریز می‌شود.`
        );
      } catch {}
    } else {
      await db
        .prepare(
          "UPDATE withdrawals SET status = 'rejected', processed_at = datetime('now') WHERE id = ?"
        )
        .bind(wid)
        .run();
      await addTokens(db, w.bale_user_id, w.tokens);
      await sendMessage(
        env,
        chatId,
        `❌ برداشت #${wid} رد شد و توکن‌ها برگردانده شد.`
      );
      try {
        await sendMessage(
          env,
          w.bale_user_id,
          `❌ <b>درخواست برداشت شما رد شد</b>\n\nتوکن‌های شما به کیف پول بازگردانده شدند.`
        );
      } catch {}
    }
    return;
  }

  if (action === "broadcast") {
    const message = cmd.replace(/^broadcast\s*/i, "").trim();
    if (!message) {
      await sendMessage(
        env,
        chatId,
        "استفاده: /admin broadcast &lt;متن پیام&gt;"
      );
      return;
    }
    const users = await db
      .prepare("SELECT bale_user_id FROM users WHERE is_banned = 0 AND phone != ''")
      .all();
    let sent = 0,
      failed = 0;
    for (const u of users.results) {
      try {
        const r = await sendMessage(
          env,
          u.bale_user_id,
          `📢 <b>اطلاعیه</b>\n\n${message}`
        );
        if (r && r.ok) sent++;
        else failed++;
      } catch {
        failed++;
      }
    }
    await sendMessage(
      env,
      chatId,
      `📢 ارسال شد.\n✅ موفق: ${sent}\n❌ ناموفق: ${failed}`
    );
    return;
  }

  await sendMessage(
    env,
    chatId,
    "دستور ناشناخته. /admin help را امتحان کنید."
  );
}

// ---------- Callback های پنل ادمین ----------
async function handleAdminCallback(env, db, chatId, messageId, data) {
  if (data === "adm_stats") {
    const users = await db
      .prepare("SELECT COUNT(*) as c FROM users WHERE phone != ''")
      .first();
    const games = await db
      .prepare("SELECT COUNT(*) as c FROM games WHERE status = 'completed'")
      .first();
    const tokens = await db
      .prepare("SELECT COALESCE(SUM(tokens), 0) as s FROM users")
      .first();
    await safeEditMessage(
      env,
      chatId,
      messageId,
      `📊 <b>آمار سریع</b>\n\n` +
        `👥 کاربران: ${users.c}\n` +
        `🏆 بردها: ${games.c}\n` +
        `🪙 کل توکن: ${tokens.s}`,
      {
        inline_keyboard: [
          [
            { text: "📊 آمار کامل", callback_data: "adm_stats_full" },
            { text: "🔙 بازگشت", callback_data: "adm_back" },
          ],
        ],
      }
    );
    return;
  }

  if (data === "adm_stats_full") {
    const users = await db
      .prepare("SELECT COUNT(*) as c FROM users WHERE phone != ''")
      .first();
    const banned = await db
      .prepare("SELECT COUNT(*) as c FROM users WHERE is_banned = 1")
      .first();
    const completedGames = await db
      .prepare("SELECT COUNT(*) as c FROM games WHERE status = 'completed'")
      .first();
    const totalGames = await db
      .prepare("SELECT COUNT(*) as c FROM games")
      .first();
    const purchaseSum = await db
      .prepare(
        "SELECT COALESCE(SUM(amount), 0) as s FROM transactions WHERE type = 'purchase' AND status = 'completed'"
      )
      .first();
    await safeEditMessage(
      env,
      chatId,
      messageId,
      `📊 <b>آمار کامل</b>\n\n` +
        `👥 کل کاربران: ${users.c}\n` +
        `⛔️ مسدود: ${banned.c}\n` +
        `🎮 کل بازی‌ها: ${totalGames.c}\n` +
        `🏆 بردها: ${completedGames.c}\n` +
        `💵 مجموع پرداخت: ${purchaseSum.s.toLocaleString()} ریال`,
      { inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "adm_back" }]] }
    );
    return;
  }

  if (data === "adm_users") {
    await handleAdminCallback(env, db, chatId, messageId, "adm_users_page_1");
    return;
  }

  if (data.startsWith("adm_users_page_")) {
    const page = Math.max(1, parseInt(data.split("_")[3]) || 1);
    const offset = (page - 1) * USERS_PAGE_SIZE;

    const total = await db
      .prepare("SELECT COUNT(*) as c FROM users WHERE phone != ''")
      .first();
    const totalPages = Math.max(1, Math.ceil(total.c / USERS_PAGE_SIZE));

    const result = await db
      .prepare(
        "SELECT bale_user_id, first_name, last_name, tokens, is_banned " +
          "FROM users WHERE phone != '' ORDER BY updated_at DESC LIMIT ? OFFSET ?"
      )
      .bind(USERS_PAGE_SIZE, offset)
      .all();

    let txt =
      `👥 <b>کاربران — صفحه ${page} از ${totalPages}</b>\n` +
      `(کل: ${total.c} کاربر)\n\n`;
    for (const u of result.results) {
      txt +=
        `${u.is_banned ? "⛔️" : "✅"} ${u.first_name} ${u.last_name} | ` +
        `<code>${u.bale_user_id}</code> | 🪙 ${u.tokens}\n`;
    }

    const navButtons = [];
    if (page > 1) {
      navButtons.push({
        text: "⬅️ قبلی",
        callback_data: `adm_users_page_${page - 1}`,
      });
    }
    if (page < totalPages) {
      navButtons.push({
        text: "بعدی ➡️",
        callback_data: `adm_users_page_${page + 1}`,
      });
    }

    const inlineKeyboard = [];
    if (navButtons.length) inlineKeyboard.push(navButtons);
    inlineKeyboard.push([
      { text: "🔍 جستجو با ID", callback_data: "adm_users_search_help" },
      { text: "🔙 بازگشت", callback_data: "adm_back" },
    ]);

    await safeEditMessage(env, chatId, messageId, txt, {
      inline_keyboard: inlineKeyboard,
    });
    return;
  }

  if (data === "adm_users_search_help") {
    await safeEditMessage(
      env,
      chatId,
      messageId,
      `🔍 <b>جستجوی کاربر</b>\n\n` +
        `برای دیدن اطلاعات یک کاربر، دستور زیر را بفرستید:\n` +
        `<code>/admin user &lt;bale_user_id&gt;</code>\n\n` +
        `مثال:\n<code>/admin user 123456789</code>`,
      {
        inline_keyboard: [
          [{ text: "🔙 بازگشت", callback_data: "adm_users_page_1" }],
        ],
      }
    );
    return;
  }

  if (data === "adm_withdrawals") {
    const result = await db
      .prepare(
        "SELECT * FROM withdrawals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 10"
      )
      .all();
    if (!result.results.length) {
      await safeEditMessage(
        env,
        chatId,
        messageId,
        "📤 هیچ درخواست برداشتی در انتظار نیست.",
        {
          inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "adm_back" }]],
        }
      );
      return;
    }
    let txt = `📤 <b>برداشت‌های در انتظار</b>\n\n`;
    const buttons = [];
    for (const w of result.results) {
      txt += `#${w.id} | <code>${w.bale_user_id}</code> | 🪙 ${w.tokens} | 💵 ${w.amount.toLocaleString()} ریال\n🏦 <code>${w.iban}</code>\n\n`;
      buttons.push([
        { text: `✅ تأیید #${w.id}`, callback_data: `adm_approve_${w.id}` },
        { text: `❌ رد #${w.id}`, callback_data: `adm_reject_${w.id}` },
      ]);
    }
    buttons.push([{ text: "🔙 بازگشت", callback_data: "adm_back" }]);
    await safeEditMessage(env, chatId, messageId, txt, {
      inline_keyboard: buttons,
    });
    return;
  }

  if (data.startsWith("adm_approve_") || data.startsWith("adm_reject_")) {
    const isApprove = data.startsWith("adm_approve_");
    const wid = parseInt(data.split("_")[2]);
    if (isNaN(wid)) return;
    const w = await db
      .prepare("SELECT * FROM withdrawals WHERE id = ?")
      .bind(wid)
      .first();
    if (!w || w.status !== "pending") {
      await safeEditMessage(
        env,
        chatId,
        messageId,
        "⚠️ درخواست یافت نشد یا پردازش شده."
      );
      return;
    }
    if (isApprove) {
      await db
        .prepare(
          "UPDATE withdrawals SET status = 'approved', processed_at = datetime('now') WHERE id = ?"
        )
        .bind(wid)
        .run();
      await db
        .prepare(
          "INSERT INTO transactions (bale_user_id, type, amount, tokens, status) VALUES (?, 'withdraw', ?, ?, 'completed')"
        )
        .bind(w.bale_user_id, w.amount, w.tokens)
        .run();
      await safeEditMessage(
        env,
        chatId,
        messageId,
        `✅ برداشت #${wid} تأیید شد.\n\n🪙 ${w.tokens}\n💵 ${w.amount.toLocaleString()} ریال\n🏦 <code>${w.iban}</code>`
      );
      try {
        await sendMessage(
          env,
          w.bale_user_id,
          `✅ <b>برداشت شما تأیید شد!</b>\n\n🪙 ${w.tokens} توکن\n💵 ${w.amount.toLocaleString()} ریال\n🏦 <code>${w.iban}</code>`
        );
      } catch {}
    } else {
      await db
        .prepare(
          "UPDATE withdrawals SET status = 'rejected', processed_at = datetime('now') WHERE id = ?"
        )
        .bind(wid)
        .run();
      await addTokens(db, w.bale_user_id, w.tokens);
      await safeEditMessage(
        env,
        chatId,
        messageId,
        `❌ برداشت #${wid} رد شد و توکن‌ها برگشت.`
      );
      try {
        await sendMessage(
          env,
          w.bale_user_id,
          `❌ <b>درخواست برداشت شما رد شد.</b>\nتوکن‌ها به کیف پول بازگشتند.`
        );
      } catch {}
    }
    return;
  }

  if (data === "adm_broadcast_help") {
    await safeEditMessage(
      env,
      chatId,
      messageId,
      `📢 <b>ارسال همگانی</b>\n\nبرای ارسال پیام به همه کاربران دستور زیر را بفرستید:\n<code>/admin broadcast متن پیام</code>`,
      { inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "adm_back" }]] }
    );
    return;
  }

  if (data === "adm_back") {
    await safeEditMessage(env, chatId, messageId, `🛠 <b>پنل مدیریت</b>`, {
      inline_keyboard: [
        [
          { text: "📊 آمار", callback_data: "adm_stats" },
          { text: "👥 کاربران", callback_data: "adm_users" },
        ],
        [
          { text: "📤 برداشت‌ها", callback_data: "adm_withdrawals" },
          { text: "🔔 اطلاع‌رسانی", callback_data: "adm_broadcast_help" },
        ],
      ],
    });
  }
}

// ============================================================
//  نقطه ورود Worker
// ============================================================
export default {
  async fetch(request, env) {
    const reqId = Math.random().toString(36).slice(2, 8);

    if (env.WEBHOOK_SECRET) {
      const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secretHeader !== env.WEBHOOK_SECRET) {
        console.warn(
          `[${reqId}] Unauthorized webhook. Header present: ${!!secretHeader}, Header length: ${secretHeader?.length || 0}, Expected length: ${env.WEBHOOK_SECRET.length}`
        );
        return new Response("Unauthorized", { status: 401 });
      }
    }

    if (request.method !== "POST") {
      return new Response("🚀 Bale Puzzle Bot is running.", { status: 200 });
    }

    if (!env.ADMIN_USER_ID) {
      console.warn("ADMIN_USER_ID is not set — admin panel is disabled");
    }
    if (!env.BALE_TOKEN) {
      console.error("BALE_TOKEN is missing — bot cannot send replies");
    }

    try {
      const update = await request.json();
      console.log(
        `[${reqId}] Incoming update:`,
        update.update_id || "no-id",
        update.message
          ? "message"
          : update.callback_query
          ? "callback"
          : update.pre_checkout_query
          ? "pre_checkout"
          : "other"
      );

      const db = env.DB;

      if (update.pre_checkout_query) {
        await handlePreCheckoutQuery(env, db, update.pre_checkout_query);
        return new Response("OK", { status: 200 });
      }

      if (update.message) {
        const msg = update.message;

        if (msg.successful_payment) {
          await handleSuccessfulPayment(env, db, msg);
          return new Response("OK", { status: 200 });
        }

        await handleMessage(env, db, msg);
      } else if (update.callback_query) {
        await handleCallback(env, db, update.callback_query);
      }

      return new Response("OK", { status: 200 });
    } catch (err) {
      console.error(`[${reqId}] Handler error:`, err?.stack || err);
      return new Response("Error", { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    try {
      const db = env.DB;
      const now = new Date().toISOString();

      const expired = await db
        .prepare(
          "SELECT id, bale_user_id FROM games WHERE status = 'active' AND expires_at < ?"
        )
        .bind(now)
        .all();

      if (!expired.results.length) {
        console.log("Cron: no expired games");
        return;
      }

      for (const g of expired.results) {
        try {
          await db
            .prepare("UPDATE games SET status = 'expired' WHERE id = ?")
            .bind(g.id)
            .run();

          if (g.bale_user_id) {
            await sendMessage(
              env,
              g.bale_user_id,
              `⏰ <b>زمان بازی شما تمام شد!</b>\n\n` +
                `برای شروع بازی جدید /play را بزنید.`
            );
          }
        } catch (innerErr) {
          console.error(
            `Cron error for game ${g.id}:`,
            innerErr?.message || innerErr
          );
        }
      }

      console.log(`Cron: expired ${expired.results.length} games`);
    } catch (err) {
      console.error("Cron error:", err?.stack || err);
    }
  },
};
