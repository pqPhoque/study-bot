const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const DEBOUNCE_SECONDS = 25;
const MAX_FILE_BYTES = 3500000;
const MAX_ATTACHMENTS_PER_BATCH = 3;
const TIME_ZONE = "Europe/Minsk";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/setup") {
      if (!env.WEBHOOK_SECRET || url.searchParams.get("secret") !== env.WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const webhookUrl = `${url.origin}/webhook`;
      const result = await tg(env, "setWebhook", {
        url: webhookUrl,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
      });
      return jsonResponse({ ok: Boolean(result?.ok), webhookUrl, result });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!env.WEBHOOK_SECRET || secretHeader !== env.WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      ctx.waitUntil(handleUpdate(update, env));
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    if (event.cron === "0 6 * * *") {
      ctx.waitUntil(sendMorningDigest(env));
    } else if (event.cron === "0 15 * * SUN") {
      ctx.waitUntil(sendWeeklyDigest(env));
    } else {
      ctx.waitUntil(processInbox(env));
    }
  },
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getTodayIso() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function formatNowLocal() {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());
}

function isoToUtcMs(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function diffDays(fromIso, toIso) {
  return Math.round((isoToUtcMs(toIso) - isoToUtcMs(fromIso)) / 86400000);
}

function formatDeadlineBadge(task, todayIso) {
  const mark = task.deadline_uncertain ? "?" : "";
  if (task.deadline_iso) {
    const [y, m, d] = task.deadline_iso.split("-");
    const todayYear = todayIso.slice(0, 4);
    const shortDate = y === todayYear ? `${d}.${m}` : `${d}.${m}.${y}`;
    return `${shortDate}${mark}`;
  }
  if (task.deadline_text) {
    return `${task.deadline_text}${mark}`;
  }
  return task.deadline_uncertain ? "без даты?" : "без даты";
}

function getGroupSlug(env) {
  if (!env.GROUP_CHAT_ID) return null;
  const raw = String(env.GROUP_CHAT_ID).trim();
  if (raw.startsWith("-100")) return raw.slice(4);
  if (raw.startsWith("-")) return raw.slice(1);
  return raw;
}

function makeMessageLink(env, topicId, msgId) {
  const slug = getGroupSlug(env);
  if (!slug || !topicId) return null;
  if (msgId) return `https://t.me/c/${slug}/${topicId}/${msgId}`;
  return `https://t.me/c/${slug}/${topicId}`;
}

function truncateText(text, maxLen = 4000) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 20)}\n…(обрезано)`;
}

async function tg(env, method, payload) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!data.ok) {
      console.error(`Telegram ${method} failed:`, data.description || data);
    }
    return data;
  } catch (err) {
    console.error(`Telegram ${method} error:`, err);
    return { ok: false, description: String(err) };
  }
}

async function getMeta(env, key) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first();
  return row?.value ?? null;
}

async function setMeta(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(key, String(value))
    .run();
}

async function getDeadlinesTopicId(env) {
  if (env.DEADLINES_TOPIC_ID) {
    const num = Number(env.DEADLINES_TOPIC_ID);
    if (Number.isFinite(num) && num > 0) return num;
  }
  const stored = await getMeta(env, "deadlines_topic_id");
  const num = Number(stored);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function parseCommand(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const firstToken = trimmed.split(/\s+/)[0];
  return firstToken.split("@")[0].toLowerCase();
}

async function handleUpdate(update, env) {
  const msg = update.message;
  const cb = update.callback_query;

  if (msg) {
    const cmd = parseCommand(msg.text);
    // /id is intentionally allowed for anyone (read-only)
    if (cmd === "/id") {
      const userId = msg.from?.id ?? "unknown";
      const chatId = msg.chat?.id ?? "unknown";
      const threadId = msg.message_thread_id ?? "none";
      const reply = [
        `user_id: <code>${escapeHtml(userId)}</code>`,
        `chat_id: <code>${escapeHtml(chatId)}</code>`,
        `message_thread_id: <code>${escapeHtml(threadId)}</code>`,
      ].join("\n");
      const payload = {
        chat_id: msg.chat.id,
        text: reply,
        parse_mode: "HTML",
        reply_to_message_id: msg.message_id,
      };
      if (msg.message_thread_id) {
        payload.message_thread_id = msg.message_thread_id;
      }
      await tg(env, "sendMessage", payload);
      return;
    }

    if (msg.from?.id !== Number(env.ALLOWED_USER_ID)) return;
    if (msg.chat?.type !== "private") return;

    if (cmd === "/deadlines") {
      await sendDeadlinesView(env, msg.chat.id);
      return;
    }

    if (cmd === "/subjects") {
      await sendSubjectsView(env, msg.chat.id);
      return;
    }

    if (cmd === "/undo") {
      await handleUndoCommand(env, msg.chat.id);
      return;
    }

    if (cmd === "/find") {
      const query = (msg.text || "").trim().replace(/^\/find(?:@\S+)?\s*/i, "").trim();
      await handleFindCommand(env, msg.chat.id, query);
      return;
    }

    if (cmd === "/alias") {
      const args = (msg.text || "").trim().replace(/^\/alias(?:@\S+)?\s*/i, "").trim();
      await handleAliasCommand(env, msg.chat.id, args);
      return;
    }

    if (cmd === "/session") {
      const args = (msg.text || "").trim().replace(/^\/session(?:@\S+)?\s*/i, "").trim().toLowerCase();
      if (args === "clear") {
        await tg(env, "sendMessage", {
          chat_id: msg.chat.id,
          text: "Очистить все активные задачи ветки «Сессия» и удалить сам топик?",
          reply_markup: {
            inline_keyboard: [
              [{ text: "Очистить и удалить ветку", callback_data: "sess:clear_yes" }],
              [{ text: "Отмена", callback_data: "sess:clear_no" }],
            ],
          },
        });
      } else {
        await tg(env, "sendMessage", {
          chat_id: msg.chat.id,
          text: "Использование: <code>/session clear</code>",
          parse_mode: "HTML",
        });
      }
      return;
    }

    const rawText = (msg.text || "").trim();
    if (cmd === "/ask") {
      const question = rawText.replace(/^\/ask(?:@\S+)?\s*/i, "").trim();
      await handleAskCommand(env, msg.chat.id, question);
      return;
    }
    if (rawText.startsWith("?") && rawText.length > 1) {
      await handleAskCommand(env, msg.chat.id, rawText.slice(1).trim());
      return;
    }

    await saveToInbox(env, msg);
    return;
  }

  if (cb) {
    if (cb.from?.id !== Number(env.ALLOWED_USER_ID)) return;
    await handleCallback(cb, env);
  }
}

function extractMessageInfo(msg) {
  let kind = "text";
  let fileId = null;
  let mimeType = null;
  let fileSize = null;

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    kind = "photo";
    const largest = msg.photo[msg.photo.length - 1];
    fileId = largest.file_id;
    mimeType = "image/jpeg";
    fileSize = largest.file_size ?? null;
  } else if (msg.voice) {
    kind = "voice";
    fileId = msg.voice.file_id;
    mimeType = msg.voice.mime_type || "audio/ogg";
    fileSize = msg.voice.file_size ?? null;
  } else if (msg.audio) {
    kind = "audio";
    fileId = msg.audio.file_id;
    mimeType = msg.audio.mime_type || "audio/mpeg";
    fileSize = msg.audio.file_size ?? null;
  } else if (msg.document) {
    kind = "document";
    fileId = msg.document.file_id;
    mimeType = msg.document.mime_type || "application/octet-stream";
    fileSize = msg.document.file_size ?? null;
  } else if (msg.forward_origin || msg.forward_from || msg.forward_from_chat) {
    kind = "forward";
  }

  const baseText = msg.text || msg.caption || "";
  const entities = msg.entities || msg.caption_entities || [];
  const hiddenLinks = [];
  for (const ent of entities) {
    if (ent.type === "text_link" && ent.url && !baseText.includes(ent.url)) {
      hiddenLinks.push(ent.url);
    }
  }

  let text = baseText;
  if (hiddenLinks.length > 0) {
    text += `\nСсылки: ${hiddenLinks.join(" , ")}`;
  }

  if (msg.forward_origin) {
    if (msg.forward_origin.type === "user" && msg.forward_origin.sender_user) {
      const u = msg.forward_origin.sender_user;
      const name = [u.first_name, u.last_name].filter(Boolean).join(" ");
      text = `[Переслано от ${name}]\n${text}`;
    } else if (msg.forward_origin.type === "chat" && msg.forward_origin.sender_chat) {
      text = `[Переслано из ${msg.forward_origin.sender_chat.title || "чата"}]\n${text}`;
    } else if (msg.forward_origin.type === "channel" && msg.forward_origin.chat) {
      text = `[Переслано из канала ${msg.forward_origin.chat.title || ""}]\n${text}`;
    } else if (msg.forward_origin.type === "hidden_user") {
      text = `[Переслано от ${msg.forward_origin.sender_user_name || "пользователя"}]\n${text}`;
    }
  }

  if (msg.document?.file_name) {
    text = `${text ? `${text}\n` : ""}[Файл: ${msg.document.file_name}]`;
  }

  return { kind, text: text.trim(), fileId, mimeType, fileSize };
}

async function setReaction(env, chatId, messageId, emoji) {
  try {
    await tg(env, "setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: "emoji", emoji }],
    });
  } catch (err) {
    console.error("setMessageReaction error:", err);
  }
}

async function saveToInbox(env, msg) {
  const info = extractMessageInfo(msg);
  const nowSec = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO inbox (chat_id, message_id, kind, text, file_id, mime_type, file_size, received_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
  )
    .bind(
      String(msg.chat.id),
      msg.message_id,
      info.kind,
      info.text,
      info.fileId,
      info.mimeType,
      info.fileSize,
      nowSec
    )
    .run();
  await setReaction(env, msg.chat.id, msg.message_id, "👀");
}

async function getActiveTasks(env) {
  const { results } = await env.DB.prepare(
    `SELECT t.*, s.name AS subject_name, s.topic_id AS subject_topic_id
     FROM tasks t
     LEFT JOIN subjects s ON s.id = t.subject_id
     WHERE t.status = 'active'
     ORDER BY
       CASE WHEN t.deadline_iso IS NULL THEN 1 ELSE 0 END ASC,
       t.deadline_iso ASC,
       t.priority DESC,
       t.id ASC`
  ).all();
  return results || [];
}

function buildDeadlinesPayload(tasks, todayIso) {
  if (!tasks.length) {
    return { text: "🎉 Активных задач нет.", reply_markup: undefined };
  }

  const lines = ["<b>📋 Активные дедлайны</b>\n"];
  const keyboard = [];

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const prio = t.priority ? "❗ " : "";
    const deadline = formatDeadlineBadge(t, todayIso);
    const overdue = t.deadline_iso && t.deadline_iso < todayIso ? " [ПРОСРОЧЕНО]" : "";
    const subj = t.subject_name || "Без предмета";
    const line = `${i + 1}. ${prio}<b>${escapeHtml(subj)}</b> — ${escapeHtml(t.title)} <i>(${escapeHtml(deadline)}${overdue})</i>`;
    lines.push(line);

    if (keyboard.length < 30) {
      keyboard.push([
        { text: `${i + 1} ℹ️`, callback_data: `det:${t.id}` },
        { text: `${i + 1} ✅`, callback_data: `done:${t.id}` },
        { text: `${i + 1} ⏭`, callback_data: `skip:${t.id}` },
      ]);
    }
  }

  return {
    text: truncateText(lines.join("\n"), 4000),
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function sendDeadlinesView(env, chatId) {
  const tasks = await getActiveTasks(env);
  const todayIso = getTodayIso();
  const payload = buildDeadlinesPayload(tasks, todayIso);
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: payload.text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: payload.reply_markup,
  });
}

async function sendSubjectsView(env, chatId) {
  const { results } = await env.DB.prepare(
    "SELECT id, name, topic_id FROM subjects ORDER BY name ASC"
  ).all();
  const subjects = results || [];
  if (!subjects.length) {
    await tg(env, "sendMessage", { chat_id: chatId, text: "Предметов пока нет." });
    return;
  }

  const lines = ["<b>📚 Предметы</b>\n"];
  for (const s of subjects) {
    const link = makeMessageLink(env, s.topic_id, null);
    if (link) {
      lines.push(`• <a href="${escapeHtml(link)}">${escapeHtml(s.name)}</a>`);
    } else {
      lines.push(`• ${escapeHtml(s.name)} <i>(топик не создан)</i>`);
    }
  }

  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: truncateText(lines.join("\n"), 4000),
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

async function handleCallback(cb, env) {
  const data = cb.data || "";
  if (data === "dash:refresh") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Обновлено" });
    await refreshDashboard(env);
    return;
  }
  if (data === "sess:refresh") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Обновлено" });
    await refreshSessionDashboard(env);
    return;
  }
  if (data === "sess:clear_no") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
    if (cb.message) {
      await tg(env, "editMessageText", {
        chat_id: cb.message.chat.id,
        message_id: cb.message.message_id,
        text: "Отменено.",
      });
    }
    return;
  }
  if (data === "sess:clear_yes") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Очищено" });
    const sessionSubj = await env.DB.prepare(
      "SELECT id, topic_id FROM subjects WHERE LOWER(name) = 'сессия'"
    ).first();
    if (sessionSubj) {
      if (sessionSubj.topic_id && env.GROUP_CHAT_ID) {
        try {
          await tg(env, "deleteForumTopic", {
            chat_id: env.GROUP_CHAT_ID,
            message_thread_id: sessionSubj.topic_id,
          });
        } catch (err) {
          console.error("deleteForumTopic error:", err);
        }
      }
      await env.DB.prepare("UPDATE tasks SET status = 'done' WHERE subject_id = ? AND status = 'active'")
        .bind(sessionSubj.id)
        .run();
      await env.DB.prepare("UPDATE subjects SET topic_id = NULL WHERE id = ?")
        .bind(sessionSubj.id)
        .run();
    }
    await env.DB.prepare("DELETE FROM meta WHERE key = 'session_dashboard_msg_id'").run();
    await refreshDashboard(env);
    if (cb.message) {
      await tg(env, "editMessageText", {
        chat_id: cb.message.chat.id,
        message_id: cb.message.message_id,
        text: "Ветка «Сессия» очищена и удалена.",
      });
    }
    return;
  }
  const [action, rawId] = data.split(":");
  const taskId = Number(rawId);

  if (!Number.isInteger(taskId) || taskId <= 0) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
    return;
  }

  if (action === "det") {
    const task = await env.DB.prepare(
      `SELECT t.*, s.name AS subject_name, s.topic_id AS subject_topic_id
       FROM tasks t
       LEFT JOIN subjects s ON s.id = t.subject_id
       WHERE t.id = ?`
    )
      .bind(taskId)
      .first();

    if (!task) {
      await tg(env, "answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "Задача не найдена",
      });
      return;
    }

    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });

    const todayIso = getTodayIso();
    const deadline = formatDeadlineBadge(task, todayIso);
    const topicId = task.topic_id || task.subject_topic_id;
    const msgLink = makeMessageLink(env, topicId, task.source_msg_id);
    const prio = task.priority ? "❗ " : "";

    const parts = [
      `${prio}<b>${escapeHtml(task.subject_name || "Без предмета")}</b> — <b>${escapeHtml(task.title)}</b>`,
      `Срок: <i>${escapeHtml(deadline)}</i>${task.task_type ? ` • Тип: ${escapeHtml(task.task_type)}` : ""}`,
      `Статус: <code>${escapeHtml(task.status)}</code>`,
    ];
    if (task.details) {
      parts.push("", escapeHtml(task.details));
    }
    if (msgLink) {
      parts.push("", `<a href="${escapeHtml(msgLink)}">Исходное сообщение в топике</a>`);
    }

    const replyMarkup =
      task.status === "active"
        ? {
            inline_keyboard: [
              [
                { text: "✅ Готово", callback_data: `done:${task.id}` },
                { text: "⏭ Скип", callback_data: `skip:${task.id}` },
              ],
            ],
          }
        : undefined;

    await tg(env, "sendMessage", {
      chat_id: cb.message.chat.id,
      text: truncateText(parts.join("\n"), 4000),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: replyMarkup,
    });
    return;
  }

  if (action === "done" || action === "skip") {
    const newStatus = action === "done" ? "done" : "skipped";
    await env.DB.prepare("UPDATE tasks SET status = ? WHERE id = ?")
      .bind(newStatus, taskId)
      .run();

    const label = newStatus === "done" ? "✅ Выполнено" : "⏭ Пропущено";
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: label });

    // Edit source message (either refresh the /deadlines list or mark single detail card)
    const msg = cb.message;
    if (msg) {
      const isListMessage =
        typeof msg.text === "string" && msg.text.includes("Активные дедлайны");
      if (isListMessage) {
        const tasks = await getActiveTasks(env);
        const payload = buildDeadlinesPayload(tasks, getTodayIso());
        await tg(env, "editMessageText", {
          chat_id: msg.chat.id,
          message_id: msg.message_id,
          text: payload.text,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          reply_markup: payload.reply_markup,
        });
      } else {
        const existingRows = msg.reply_markup?.inline_keyboard || [];
        const remainingRows = existingRows.filter(
          (row) => !row.some((btn) => btn.callback_data === `done:${taskId}` || btn.callback_data === `skip:${taskId}`)
        );
        if (existingRows.length > 1) {
          await tg(env, "editMessageReplyMarkup", {
            chat_id: msg.chat.id,
            message_id: msg.message_id,
            reply_markup: remainingRows.length ? { inline_keyboard: remainingRows } : undefined,
          });
        } else {
          const updatedText = `${msg.text || ""}\n\n${label}`;
          await tg(env, "editMessageText", {
            chat_id: msg.chat.id,
            message_id: msg.message_id,
            text: truncateText(updatedText, 4000),
          });
        }
      }
    }

    await refreshDashboard(env);
    await refreshSessionDashboard(env);
    return;
  }

  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

async function handleUndoCommand(env, chatId) {
  const task = await env.DB.prepare(
    `SELECT t.id, t.title, t.status, s.name AS subject_name
     FROM tasks t
     LEFT JOIN subjects s ON s.id = t.subject_id
     WHERE t.status IN ('done', 'skipped')
     ORDER BY t.id DESC
     LIMIT 1`
  ).first();

  if (!task) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "Нет закрытых задач для восстановления.",
    });
    return;
  }

  await env.DB.prepare("UPDATE tasks SET status = 'active' WHERE id = ?").bind(task.id).run();
  await refreshDashboard(env);
  await refreshSessionDashboard(env);

  const subj = task.subject_name || "Без предмета";
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: `↩️ Восстановлена задача: <b>${escapeHtml(subj)}</b> — ${escapeHtml(task.title)}`,
    parse_mode: "HTML",
  });
}

async function handleFindCommand(env, chatId, query) {
  if (!query) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "Использование: <code>/find &lt;запрос&gt;</code>",
      parse_mode: "HTML",
    });
    return;
  }

  const pattern = `%${query.toLowerCase()}%`;
  const { results } = await env.DB.prepare(
    `SELECT t.*, s.name AS subject_name, s.topic_id AS subject_topic_id
     FROM tasks t
     LEFT JOIN subjects s ON s.id = t.subject_id
     WHERE LOWER(COALESCE(t.title, '')) LIKE ?
        OR LOWER(COALESCE(t.details, '')) LIKE ?
        OR LOWER(COALESCE(s.name, '')) LIKE ?
     ORDER BY
       CASE WHEN t.status = 'active' THEN 0 ELSE 1 END ASC,
       t.id DESC
     LIMIT 10`
  )
    .bind(pattern, pattern, pattern)
    .all();

  const matches = results || [];
  if (!matches.length) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `По запросу «${escapeHtml(query)}» ничего не найдено.`,
      parse_mode: "HTML",
    });
    return;
  }

  const todayIso = getTodayIso();
  const lines = [`<b>🔎 Результаты по «${escapeHtml(query)}»</b>\n`];
  for (const t of matches) {
    const statusEmoji = t.status === "done" ? "✅" : t.status === "skipped" ? "⏭" : "🟢";
    const prio = t.priority ? "❗ " : "";
    const dl = escapeHtml(formatDeadlineBadge(t, todayIso));
    const subj = escapeHtml(t.subject_name || "Без предмета");
    const title = escapeHtml(t.title);
    const link = makeMessageLink(env, t.topic_id || t.subject_topic_id, t.source_msg_id);
    const titlePart = link ? `<a href="${escapeHtml(link)}">${title}</a>` : title;
    lines.push(`${statusEmoji} ${prio}<b>${subj}</b>: ${titlePart} <i>(${dl})</i>`);
  }

  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: truncateText(lines.join("\n"), 4000),
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

async function handleAliasCommand(env, chatId, args) {
  const { results } = await env.DB.prepare(
    "SELECT id, name, aliases FROM subjects ORDER BY name ASC"
  ).all();
  const subjects = results || [];

  if (!args) {
    if (!subjects.length) {
      await tg(env, "sendMessage", { chat_id: chatId, text: "Предметов пока нет." });
      return;
    }
    const lines = ["<b>🏷 Алиасы предметов</b>\n"];
    for (const s of subjects) {
      lines.push(`• <b>${escapeHtml(s.name)}</b>: <code>${escapeHtml(s.aliases || "")}</code>`);
    }
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: truncateText(lines.join("\n"), 4000),
      parse_mode: "HTML",
    });
    return;
  }

  const match = args.match(/^(.+?)\s+(add|del)\s+(.+)$/i);
  if (!match) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "Формат:\n<code>/alias</code>\n<code>/alias &lt;предмет&gt; add &lt;синоним&gt;</code>\n<code>/alias &lt;предмет&gt; del &lt;синоним&gt;</code>",
      parse_mode: "HTML",
    });
    return;
  }

  const [, rawSubject, actionRaw, rawSynonym] = match;
  const action = actionRaw.toLowerCase();
  const synonym = rawSynonym.trim().toLowerCase();
  const subject = findMatchingSubject(subjects, rawSubject);

  if (!subject) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `Предмет «${escapeHtml(rawSubject.trim())}» не найден.`,
      parse_mode: "HTML",
    });
    return;
  }

  const list = (subject.aliases || "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);

  if (action === "add") {
    if (!list.includes(synonym)) {
      list.push(synonym);
    }
  } else {
    const idx = list.indexOf(synonym);
    if (idx !== -1) list.splice(idx, 1);
  }

  const updated = list.join(",");
  await env.DB.prepare("UPDATE subjects SET aliases = ? WHERE id = ?")
    .bind(updated, subject.id)
    .run();

  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: `<b>${escapeHtml(subject.name)}</b>: <code>${escapeHtml(updated || "(пусто)")}</code>`,
    parse_mode: "HTML",
  });
}

async function handleAskCommand(env, chatId, question) {
  if (!question) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "Использование: /ask <вопрос> или ?<вопрос>",
    });
    return;
  }

  const tasks = await getActiveTasks(env);
  const todayIso = getTodayIso();
  const taskLines = tasks.length
    ? tasks.map(
        (t) =>
          `[${t.id}] ${t.subject_name || "Без предмета"} | ${t.task_type || "другое"} | ${
            t.deadline_iso || t.deadline_text || "без даты"
          } | ${t.priority ? "ВАЖНО" : ""} | ${t.title} | ${t.details || ""}`
      )
    : ["(нет активных задач)"];

  const prompt = [
    `Ты личный учебный ассистент. Текущая дата: ${todayIso} (${TIME_ZONE}). Отвечай коротко, по делу и без эмодзи, опираясь ТОЛЬКО на список активных задач ниже. Если спрашивают 'что тяжёлого на неделю' — выдели экзамены, зачёты, приоритетные и ближайшие по дате задачи.`,
    ``,
    `Активные задачи:`,
    ...taskLines,
    ``,
    `Вопрос: ${question}`,
  ].join("\n");

  try {
    const gemRes = await fetch(GEMINI_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      }),
    });

    if (!gemRes.ok) {
      console.error("handleAskCommand Gemini error:", gemRes.status, await gemRes.text());
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "Не удалось получить ответ от Gemini.",
      });
      return;
    }

    const gemData = await gemRes.json();
    const answer = gemData?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: truncateText(answer || "Не удалось получить ответ от Gemini.", 4000),
    });
  } catch (err) {
    console.error("handleAskCommand error:", err);
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "Не удалось получить ответ от Gemini.",
    });
  }
}

async function downloadTelegramFileBase64(env, fileId) {
  const fileInfo = await tg(env, "getFile", { file_id: fileId });
  const filePath = fileInfo?.result?.file_path;
  if (!filePath) return null;

  const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`);
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_FILE_BYTES) return null;
  return arrayBufferToBase64(buf);
}

function isSupportedInlineMime(kind, mimeType) {
  if (!mimeType) return false;
  if (kind === "photo") return mimeType.startsWith("image/");
  if (kind === "voice" || kind === "audio") return mimeType.startsWith("audio/");
  if (kind === "document") {
    return mimeType === "application/pdf" || mimeType.startsWith("image/");
  }
  return false;
}

async function processInbox(env) {
  const { results: pending } = await env.DB.prepare(
    "SELECT * FROM inbox WHERE status = 'pending' ORDER BY id ASC"
  ).all();

  if (!pending || pending.length === 0) return;

  const nowSec = Math.floor(Date.now() / 1000);
  const newestReceivedAt = pending.reduce((max, row) => Math.max(max, Number(row.received_at || 0)), 0);
  if (nowSec - newestReceivedAt < DEBOUNCE_SECONDS) {
    return;
  }

  const pendingIds = pending.map((r) => r.id);
  const placeholders = pendingIds.map(() => "?").join(",");

  // Claim rows so overlapping cron ticks won't double-process
  await env.DB.prepare(
    `UPDATE inbox SET status = 'processing' WHERE id IN (${placeholders}) AND status = 'pending'`
  )
    .bind(...pendingIds)
    .run();

  try {
    const { results: subjectsRaw } = await env.DB.prepare(
      "SELECT id, name, aliases, topic_id FROM subjects ORDER BY id ASC"
    ).all();
    const subjects = subjectsRaw || [];
    const activeTasks = await getActiveTasks(env);
    const todayIso = getTodayIso();

    const parts = [];
    const promptLines = [
      `Ты ассистент студента. Разбери пачку входящих сообщений и извлеки учебные задачи, заметки и команды закрытия/скипа задач.`,
      `Текущая дата (ISO): ${todayIso}`,
      ``,
      `Существующие предметы (формат: название | алиасы через запятую):`,
      ...subjects.map((s) => `- ${s.name} | ${s.aliases || ""}`),
      ``,
      `Правила по предметам:`,
      `- Сопоставляй опечатки, сокращения и синонимы с существующими названиями из списка выше (например "физикаа" -> "Физика", "матан" -> "Математика").`,
      `- Создавай новое название предмета ТОЛЬКО если ни один существующий предмет не подходит.`,
      ``,
      `Текущие активные задачи (id | предмет | название):`,
      ...(activeTasks.length
        ? activeTasks.map((t) => `- [${t.id}] ${t.subject_name || "?"} | ${t.title}`)
        : ["- (нет активных задач)"]),
      ``,
      `Правила по датам и действиям:`,
      `- Если указаны месяц/день без года и эта дата раньше текущей даты (${todayIso}) более чем на 14 дней (например "8 фев" в конце декабря), относи её к СЛЕДУЮЩЕМУ календарному году (например 2027-02-08).`,
      `- Ставь "deadline_uncertain": true для пометок "?", примерных или предположительных дат.`,
      `- Ставь "priority": 1 если есть срочность, "!!!", "срочно", "важно", иначе 0.`,
      `- НЕ создавай задачи из заметок вида "математика скип" или "физика сдал" — вместо этого верни ID соответствующих активных задач в "mark_skipped" или "mark_done" (либо проигнорируй, если подходящей задачи нет).`,
      `- Сохраняй ВСЕ нюансы, ограничения, таймеры, имена напарников, URL (t.me, keep.google.com и др.), инструкции по Moodle/email в поле "details".`,
      ``,
      `Верни СТРОГО валидный JSON без пояснений и без markdown-обёрток:`,
      `{`,
      `  "items": [`,
      `    {`,
      `      "subject": "Название предмета",`,
      `      "summary": "краткая заметка по материалу",`,
      `      "tasks": [`,
      `        {`,
      `          "title": "короткое действие",`,
      `          "details": "все нюансы, ограничения, таймеры, напарники, URL, Moodle/email",`,
      `          "deadline_iso": "YYYY-MM-DD or null",`,
      `          "deadline_text": "например 'дек 2026' or null",`,
      `          "deadline_uncertain": false,`,
      `          "priority": 0,`,
      `          "task_type": "экзамен|зачёт|кр|уср|доклад|реферат|эссе|тест|перепроверить|другое",`,
      `        }`,
      `      ]`,
      `    }`,
      `  ],`,
      `  "mark_done": [123],`,
      `  "mark_skipped": [456],`,
      `  "update_tasks": [`,
      `    {`,
      `      "id": 789,`,
      `      "title": "новое название (только если изменилось)",`,
      `      "details": "обновлённые детали (только если изменились)",`,
      `      "deadline_iso": "YYYY-MM-DD or null",`,
      `      "deadline_text": "строка (только если изменилось)",`,
      `      "deadline_uncertain": false,`,
      `      "priority": 0`,
      `    }`,
      `  ],`,
      `  "delete_topics": ["название предмета — ТОЛЬКО если пользователь явно просил удалить всю ветку/топик"]`,
      `}`,
      ``,
      `Правило для сессии: всё, что касается сессии (экзамены, зачёты, билеты, вопросы к экзамену, консультации, допуски, пересдачи), всегда отправляй в "subject": "Сессия". В "title" задачи обязательно указывай предмет в начале (например: "Математика: экзамен", "Физика: зачёт"). Обычные пары, КР, уср, доклады оставляй в ветках их предметов.`,
      `Используй "update_tasks" только с изменёнными полями, когда пользователь пишет "перенеси X на ...", "добавь к X ...", "сделай X срочным".`,
      `Используй "delete_topics" только при явной просьбе удалить всю ветку/топик.`,
      ``,
      `Входящие сообщения:`,
    ];

    parts.push({ text: promptLines.join("\n") });

    let attachedCount = 0;
    for (let i = 0; i < pending.length; i++) {
      const row = pending[i];
      const header = `\n--- Сообщение #${i + 1} (msg_id=${row.message_id}, kind=${row.kind}) ---`;
      let metaNote = "";
      let inlinePart = null;

      if (row.file_id && isSupportedInlineMime(row.kind, row.mime_type)) {
        const withinSize = row.file_size != null && row.file_size <= MAX_FILE_BYTES;
        if (withinSize && attachedCount < MAX_ATTACHMENTS_PER_BATCH) {
          const b64 = await downloadTelegramFileBase64(env, row.file_id);
          if (b64) {
            inlinePart = { inline_data: { mime_type: row.mime_type, data: b64 } };
            attachedCount++;
          } else {
            metaNote = ` [Вложение не скачалось: ${row.kind}, ${row.mime_type}, ${row.file_size ?? "?"} байт]`;
          }
        } else {
          metaNote = ` [Вложение передано только метаданными: ${row.kind}, ${row.mime_type}, ${row.file_size ?? "?"} байт]`;
        }
      }

      parts.push({ text: `${header}${metaNote}\n${row.text || "(без текста)"}` });
      if (inlinePart) {
        parts.push(inlinePart);
      }
    }

    const gemRes = await fetch(GEMINI_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
        },
      }),
    });

    if (!gemRes.ok) {
      const errText = await gemRes.text();
      console.error("Gemini API error:", gemRes.status, errText);
      await revertInboxRows(env, pendingIds);
      return;
    }

    const gemData = await gemRes.json();
    const rawJson = gemData?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawJson) {
      console.error("Gemini returned empty response:", JSON.stringify(gemData));
      await revertInboxRows(env, pendingIds);
      return;
    }

    const cleaned = rawJson.trim().replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(cleaned);

    await applyGeminiResult(env, parsed, pending, subjects, todayIso);

    await env.DB.prepare(`UPDATE inbox SET status = 'done' WHERE id IN (${placeholders})`)
      .bind(...pendingIds)
      .run();

    await refreshDashboard(env);
    await refreshSessionDashboard(env);
  } catch (err) {
    console.error("processInbox error:", err);
    await revertInboxRows(env, pendingIds);
  }
}

async function revertInboxRows(env, ids) {
  if (!ids.length) return;
  const placeholders = ids.map(() => "?").join(",");
  await env.DB.prepare(`UPDATE inbox SET status = 'pending' WHERE id IN (${placeholders})`)
    .bind(...ids)
    .run();
}

function findMatchingSubject(subjects, rawName) {
  if (!rawName) return null;
  const target = rawName.trim().toLowerCase();

  for (const s of subjects) {
    if (s.name && s.name.trim().toLowerCase() === target) return s;
  }
  for (const s of subjects) {
    if (!s.aliases) continue;
    const list = s.aliases
      .split(",")
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);
    if (list.includes(target)) return s;
  }
  return null;
}

function matchInboxRowsForItem(item, pending, subject) {
  if (pending.length <= 1) return pending;
  const keywords = new Set();
  if (subject?.name) keywords.add(subject.name.toLowerCase());
  if (item.subject) keywords.add(item.subject.toLowerCase());
  if (subject?.aliases) {
    for (const a of subject.aliases.split(",")) {
      const k = a.trim().toLowerCase();
      if (k) keywords.add(k);
    }
  }

  const matched = pending.filter((row) => {
    const txt = (row.text || "").toLowerCase();
    for (const kw of keywords) {
      if (kw && txt.includes(kw)) return true;
    }
    return false;
  });

  return matched.length > 0 ? matched : pending;
}

async function applyGeminiResult(env, parsed, pending, subjects, todayIso) {
  const markDone = Array.isArray(parsed.mark_done) ? parsed.mark_done : [];
  const markSkipped = Array.isArray(parsed.mark_skipped) ? parsed.mark_skipped : [];
  const updateTasks = Array.isArray(parsed.update_tasks) ? parsed.update_tasks : [];
  const deleteTopics = Array.isArray(parsed.delete_topics) ? parsed.delete_topics : [];
  const items = Array.isArray(parsed.items) ? parsed.items : [];

  for (const id of markDone) {
    const taskId = Number(id);
    if (Number.isInteger(taskId) && taskId > 0) {
      await env.DB.prepare("UPDATE tasks SET status = 'done' WHERE id = ? AND status = 'active'")
        .bind(taskId)
        .run();
    }
  }

  for (const id of markSkipped) {
    const taskId = Number(id);
    if (Number.isInteger(taskId) && taskId > 0) {
      await env.DB.prepare("UPDATE tasks SET status = 'skipped' WHERE id = ? AND status = 'active'")
        .bind(taskId)
        .run();
    }
  }

  for (const upd of updateTasks) {
    const taskId = Number(upd?.id);
    if (!Number.isInteger(taskId) || taskId <= 0) continue;

    const sets = [];
    const vals = [];

    if (typeof upd.title === "string" && upd.title.trim()) {
      sets.push("title = ?");
      vals.push(upd.title.trim());
    }
    if (typeof upd.details === "string") {
      sets.push("details = ?");
      vals.push(upd.details);
    }
    if (Object.prototype.hasOwnProperty.call(upd, "deadline_iso")) {
      const validIso =
        typeof upd.deadline_iso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(upd.deadline_iso)
          ? upd.deadline_iso
          : null;
      sets.push("deadline_iso = ?");
      vals.push(validIso);
    }
    if (Object.prototype.hasOwnProperty.call(upd, "deadline_text")) {
      sets.push("deadline_text = ?");
      vals.push(upd.deadline_text ? String(upd.deadline_text) : null);
    }
    if (Object.prototype.hasOwnProperty.call(upd, "deadline_uncertain")) {
      sets.push("deadline_uncertain = ?");
      vals.push(upd.deadline_uncertain ? 1 : 0);
    }
    if (Object.prototype.hasOwnProperty.call(upd, "priority")) {
      sets.push("priority = ?");
      vals.push(Number(upd.priority) ? 1 : 0);
    }

    if (sets.length > 0) {
      vals.push(taskId);
      await env.DB.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`)
        .bind(...vals)
        .run();
    }
  }

  for (const rawName of deleteTopics) {
    if (typeof rawName !== "string" || !rawName.trim()) continue;
    const subject = findMatchingSubject(subjects, rawName);
    if (!subject) continue;

    if (subject.topic_id && env.GROUP_CHAT_ID) {
      try {
        await tg(env, "deleteForumTopic", {
          chat_id: env.GROUP_CHAT_ID,
          message_thread_id: subject.topic_id,
        });
      } catch (err) {
        console.error("deleteForumTopic error:", err);
      }
    }

    await env.DB.prepare("UPDATE tasks SET status = 'done' WHERE subject_id = ? AND status = 'active'")
      .bind(subject.id)
      .run();
    await env.DB.prepare("UPDATE subjects SET topic_id = NULL WHERE id = ?")
      .bind(subject.id)
      .run();
    subject.topic_id = null;
  }

  const nowSec = Math.floor(Date.now() / 1000);

  for (const item of items) {
    const subjName = (item.subject || "Разное").trim();
    let subject = findMatchingSubject(subjects, subjName);

    if (!subject) {
      const insertRes = await env.DB.prepare(
        "INSERT OR IGNORE INTO subjects (name, aliases, topic_id) VALUES (?, ?, NULL)"
      )
        .bind(subjName, subjName.toLowerCase())
        .run();

      subject = await env.DB.prepare("SELECT id, name, aliases, topic_id FROM subjects WHERE name = ?")
        .bind(subjName)
        .first();
      if (!subject && insertRes?.meta?.last_row_id) {
        subject = {
          id: insertRes.meta.last_row_id,
          name: subjName,
          aliases: subjName.toLowerCase(),
          topic_id: null,
        };
      }
      if (subject) subjects.push(subject);
    }

    if (!subject) continue;

    // Create forum topic if missing
    if (!subject.topic_id && env.GROUP_CHAT_ID) {
      const topicRes = await tg(env, "createForumTopic", {
        chat_id: env.GROUP_CHAT_ID,
        name: subject.name.slice(0, 128),
      });
      const newTopicId = topicRes?.result?.message_thread_id;
      if (newTopicId) {
        subject.topic_id = newTopicId;
        await env.DB.prepare("UPDATE subjects SET topic_id = ? WHERE id = ?")
          .bind(newTopicId, subject.id)
          .run();
      }
    }

    const relevantRows = matchInboxRowsForItem(item, pending, subject);
    let primarySourceMsgId = relevantRows[0]?.message_id ?? pending[0]?.message_id ?? null;

    // Copy relevant source messages to the subject topic
    if (env.GROUP_CHAT_ID && subject.topic_id) {
      let copiedFirst = null;
      for (const row of relevantRows) {
        const copyRes = await tg(env, "copyMessage", {
          chat_id: env.GROUP_CHAT_ID,
          from_chat_id: row.chat_id,
          message_id: row.message_id,
          message_thread_id: subject.topic_id,
        });
        if (copyRes?.ok && copyRes?.result?.message_id && copiedFirst == null) {
          copiedFirst = copyRes.result.message_id;
        }
      }
      if (copiedFirst != null) {
        primarySourceMsgId = copiedFirst;
      }
    }

    const itemTasks = Array.isArray(item.tasks) ? item.tasks : [];
    const createdTasks = [];

    // Insert tasks
    for (const t of itemTasks) {
      if (!t?.title) continue;
      const deadlineIso =
        typeof t.deadline_iso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t.deadline_iso)
          ? t.deadline_iso
          : null;
      const deadlineText = t.deadline_text ? String(t.deadline_text) : null;
      const uncertain = t.deadline_uncertain ? 1 : 0;
      const priority = Number(t.priority) ? 1 : 0;
      const taskType = t.task_type ? String(t.task_type) : "другое";

      const insertRes = await env.DB.prepare(
        `INSERT INTO tasks
         (subject_id, title, details, deadline_iso, deadline_text, deadline_uncertain, priority, task_type, source_msg_id, topic_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
      )
        .bind(
          subject.id,
          String(t.title),
          t.details ? String(t.details) : "",
          deadlineIso,
          deadlineText,
          uncertain,
          priority,
          taskType,
          primarySourceMsgId,
          subject.topic_id ?? null,
          nowSec
        )
        .run();

      const newTaskId = insertRes?.meta?.last_row_id;
      if (newTaskId) {
        createdTasks.push({ id: newTaskId, task: t, deadlineIso, deadlineText, uncertain, priority, taskType });
      }
    }

    // Post one compact AI summary card in the subject topic
    if (env.GROUP_CHAT_ID && subject.topic_id && (item.summary || createdTasks.length > 0)) {
      const cardLines = [`<b>📝 ${escapeHtml(subject.name)}</b>`];
      if (item.summary) {
        cardLines.push(escapeHtml(item.summary));
      }
      const cardKeyboard = [];
      if (createdTasks.length > 0) {
        cardLines.push("");
        for (let idx = 0; idx < createdTasks.length; idx++) {
          const { id: newTaskId, task: t, deadlineIso, deadlineText, uncertain, priority, taskType } = createdTasks[idx];
          const prio = priority ? "❗ " : "";
          const dl = formatDeadlineBadge(
            {
              deadline_iso: deadlineIso,
              deadline_text: deadlineText,
              deadline_uncertain: uncertain,
            },
            todayIso
          );
          const typeTag = taskType ? `[${escapeHtml(taskType)}] ` : "";
          const prefix = createdTasks.length > 1 ? `${idx + 1}. ` : "• ";
          cardLines.push(`${prefix}${prio}${typeTag}${escapeHtml(t.title)} — <i>${escapeHtml(dl)}</i>`);
          const btnPrefix = createdTasks.length > 1 ? `${idx + 1}. ` : "";
          cardKeyboard.push([
            { text: `✅ ${btnPrefix}Готово`, callback_data: `done:${newTaskId}` },
            { text: `⏭ ${btnPrefix}Скип`, callback_data: `skip:${newTaskId}` },
          ]);
        }
      }
      await tg(env, "sendMessage", {
        chat_id: env.GROUP_CHAT_ID,
        message_thread_id: subject.topic_id,
        text: truncateText(cardLines.join("\n"), 4000),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: cardKeyboard.length ? { inline_keyboard: cardKeyboard } : undefined,
      });
    }

    for (const row of relevantRows) {
      await setReaction(env, row.chat_id, row.message_id, "👍");
    }
  }
}

function formatDashboardTaskLine(env, t, todayIso, showDelta = false) {
  const subj = escapeHtml(t.subject_name || "Без предмета");
  const title = escapeHtml(t.title);
  const dl = formatDeadlineBadge(t, todayIso);
  let dateCell = dl;
  if (showDelta && t.deadline_iso) {
    const delta = diffDays(todayIso, t.deadline_iso);
    const deltaText = delta < 0 ? `проср. ${Math.abs(delta)}д` : delta === 0 ? "сегодня" : `+${delta}д`;
    dateCell = `${dl}  ${deltaText}`;
  }
  const prio = t.priority ? " <code>!</code>" : "";
  const link = makeMessageLink(env, t.topic_id || t.subject_topic_id, t.source_msg_id);
  const titlePart = link ? `<a href="${escapeHtml(link)}">${title}</a>` : title;
  return `<code>${escapeHtml(dateCell)}</code>${prio} <b>${subj}</b> — ${titlePart}`;
}

async function refreshDashboard(env) {
  const deadlinesTopicId = await getDeadlinesTopicId(env);
  if (!env.GROUP_CHAT_ID || !deadlinesTopicId) return;

  const todayIso = getTodayIso();
  const tasks = await getActiveTasks(env);

  const overdue = [];
  const next7 = [];
  const later = [];
  const undated = [];

  for (const t of tasks) {
    if (!t.deadline_iso) {
      undated.push(t);
      continue;
    }
    const delta = diffDays(todayIso, t.deadline_iso);
    if (delta < 0) overdue.push(t);
    else if (delta <= 7) next7.push(t);
    else later.push(t);
  }

  const sections = [
    "<b>ДЕДЛАЙНЫ</b>",
    `<code>${overdue.length} просрочено · ${next7.length} на неделе · ${tasks.length} всего</code>`,
  ];

  if (!tasks.length) {
    sections.push("\nАктивных задач нет.");
  } else {
    if (overdue.length) {
      const body = overdue.map((t) => formatDashboardTaskLine(env, t, todayIso, true)).join("\n");
      sections.push(`\n<b>ПРОСРОЧЕНО</b>\n<blockquote>${body}</blockquote>`);
    }
    if (next7.length) {
      const body = next7.map((t) => formatDashboardTaskLine(env, t, todayIso, true)).join("\n");
      sections.push(`\n<b>БЛИЖАЙШИЕ 7 ДНЕЙ</b>\n<blockquote>${body}</blockquote>`);
    }
    if (later.length) {
      const body = later.map((t) => formatDashboardTaskLine(env, t, todayIso, false)).join("\n");
      sections.push(`\n<b>ПОЗЖЕ</b>\n<blockquote expandable>${body}</blockquote>`);
    }
    if (undated.length) {
      const body = undated.map((t) => formatDashboardTaskLine(env, t, todayIso, false)).join("\n");
      sections.push(`\n<b>БЕЗ ДАТЫ</b>\n<blockquote expandable>${body}</blockquote>`);
    }
  }

  const nowParts = formatNowLocal().split(", ");
  const updatedStr = nowParts.length === 2 ? `${nowParts[0]} в ${nowParts[1]}` : formatNowLocal();
  sections.push(`\n<i>Обновлено ${escapeHtml(updatedStr)}</i>`);
  const text = truncateText(sections.join("\n"), 4000);
  const replyMarkup = {
    inline_keyboard: [[{ text: "Обновить", callback_data: "dash:refresh" }]],
  };

  const existingMsgId = await getMeta(env, "dashboard_msg_id");
  if (existingMsgId) {
    const editRes = await tg(env, "editMessageText", {
      chat_id: env.GROUP_CHAT_ID,
      message_id: Number(existingMsgId),
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: replyMarkup,
    });
    if (editRes?.ok) return;
    if (String(editRes?.description || "").toLowerCase().includes("message is not modified")) {
      return;
    }
  }

  const sendRes = await tg(env, "sendMessage", {
    chat_id: env.GROUP_CHAT_ID,
    message_thread_id: deadlinesTopicId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });

  const newMsgId = sendRes?.result?.message_id;
  if (newMsgId) {
    await setMeta(env, "dashboard_msg_id", newMsgId);
    await tg(env, "pinChatMessage", {
      chat_id: env.GROUP_CHAT_ID,
      message_id: newMsgId,
      disable_notification: true,
    });
  }
}

function formatSessionTaskLine(env, t, todayIso) {
  const title = escapeHtml(t.title);
  const dl = formatDeadlineBadge(t, todayIso);
  let dateCell = dl;
  if (t.deadline_iso) {
    const delta = diffDays(todayIso, t.deadline_iso);
    const deltaText = delta < 0 ? `проср. ${Math.abs(delta)}д` : delta === 0 ? "сегодня" : `+${delta}д`;
    dateCell = `${dl}  ${deltaText}`;
  }
  const prio = t.priority ? " <code>!</code>" : "";
  const link = makeMessageLink(env, t.topic_id || t.subject_topic_id, t.source_msg_id);
  const titlePart = link ? `<a href="${escapeHtml(link)}">${title}</a>` : title;
  return `<code>${escapeHtml(dateCell)}</code>${prio} ${titlePart}`;
}

async function refreshSessionDashboard(env) {
  if (!env.GROUP_CHAT_ID) return;
  const sessionSubj = await env.DB.prepare(
    "SELECT id, topic_id FROM subjects WHERE LOWER(name) = 'сессия'"
  ).first();
  if (!sessionSubj?.topic_id) return;

  const { results } = await env.DB.prepare(
    `SELECT t.*, s.topic_id AS subject_topic_id
     FROM tasks t
     LEFT JOIN subjects s ON s.id = t.subject_id
     WHERE t.subject_id = ? AND t.status = 'active'
     ORDER BY
       CASE WHEN t.deadline_iso IS NULL THEN 1 ELSE 0 END ASC,
       t.deadline_iso ASC,
       t.priority DESC,
       t.id ASC`
  )
    .bind(sessionSubj.id)
    .all();

  const tasks = results || [];
  if (!tasks.length) return;

  const todayIso = getTodayIso();
  const exams = [];
  const credits = [];
  const other = [];

  for (const t of tasks) {
    const tt = (t.task_type || "").toLowerCase();
    if (tt === "экзамен") exams.push(t);
    else if (tt === "зачёт" || tt === "зачет") credits.push(t);
    else other.push(t);
  }

  const sections = [
    "<b>СЕССИЯ</b>",
    `<code>${exams.length} экз · ${credits.length} зач · ${other.length} прочее</code>`,
  ];

  if (exams.length) {
    const body = exams.map((t) => formatSessionTaskLine(env, t, todayIso)).join("\n");
    sections.push(`\n<b>ЭКЗАМЕНЫ</b>\n<blockquote>${body}</blockquote>`);
  }
  if (credits.length) {
    const body = credits.map((t) => formatSessionTaskLine(env, t, todayIso)).join("\n");
    sections.push(`\n<b>ЗАЧЁТЫ</b>\n<blockquote>${body}</blockquote>`);
  }
  if (other.length) {
    const body = other.map((t) => formatSessionTaskLine(env, t, todayIso)).join("\n");
    sections.push(`\n<b>ДОПУСКИ И МАТЕРИАЛЫ</b>\n<blockquote expandable>${body}</blockquote>`);
  }

  const nowParts = formatNowLocal().split(", ");
  const updatedStr = nowParts.length === 2 ? `${nowParts[0]} в ${nowParts[1]}` : formatNowLocal();
  sections.push(`\n<i>Обновлено ${escapeHtml(updatedStr)}</i>`);
  const text = truncateText(sections.join("\n"), 4000);
  const replyMarkup = {
    inline_keyboard: [[{ text: "Обновить", callback_data: "sess:refresh" }]],
  };

  const existingMsgId = await getMeta(env, "session_dashboard_msg_id");
  if (existingMsgId) {
    const editRes = await tg(env, "editMessageText", {
      chat_id: env.GROUP_CHAT_ID,
      message_id: Number(existingMsgId),
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: replyMarkup,
    });
    if (editRes?.ok) return;
    if (String(editRes?.description || "").toLowerCase().includes("message is not modified")) {
      return;
    }
  }

  const sendRes = await tg(env, "sendMessage", {
    chat_id: env.GROUP_CHAT_ID,
    message_thread_id: sessionSubj.topic_id,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });

  const newMsgId = sendRes?.result?.message_id;
  if (newMsgId) {
    await setMeta(env, "session_dashboard_msg_id", newMsgId);
    await tg(env, "pinChatMessage", {
      chat_id: env.GROUP_CHAT_ID,
      message_id: newMsgId,
      disable_notification: true,
    });
  }
}

async function sendMorningDigest(env) {
  const todayIso = getTodayIso();
  const tasks = await getActiveTasks(env);

  const overdue = [];
  const soon = [];

  for (const t of tasks) {
    if (!t.deadline_iso) continue;
    const delta = diffDays(todayIso, t.deadline_iso);
    if (delta < 0) overdue.push(t);
    else if (delta <= 3) soon.push(t);
  }

  if (!overdue.length && !soon.length) return;

  const lines = ["<b>🌅 Утренний дайджест дедлайнов</b>"];
  if (overdue.length) {
    lines.push("\n<b>🔴 Просрочено</b>");
    lines.push(...overdue.map((t) => formatDashboardTaskLine(env, t, todayIso)));
  }
  if (soon.length) {
    lines.push("\n<b>🟡 Ближайшие 3 дня</b>");
    lines.push(...soon.map((t) => formatDashboardTaskLine(env, t, todayIso)));
  }

  await tg(env, "sendMessage", {
    chat_id: env.ALLOWED_USER_ID,
    text: truncateText(lines.join("\n"), 4000),
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

async function sendWeeklyDigest(env) {
  const todayIso = getTodayIso();
  const tasks = await getActiveTasks(env);
  if (!tasks.length) return;

  let overdueCount = 0;
  let undatedCount = 0;
  const byDay = new Map();

  for (const t of tasks) {
    if (!t.deadline_iso) {
      undatedCount++;
      continue;
    }
    const delta = diffDays(todayIso, t.deadline_iso);
    if (delta < 0) {
      overdueCount++;
    } else if (delta <= 7) {
      if (!byDay.has(t.deadline_iso)) byDay.set(t.deadline_iso, []);
      byDay.get(t.deadline_iso).push(t);
    }
  }

  const lines = [
    "<b>📅 Еженедельный дайджест</b>",
    `Просрочено: <b>${overdueCount}</b> • Без даты: <b>${undatedCount}</b>`,
  ];

  if (byDay.size > 0) {
    lines.push("\n<b>На ближайшие 7 дней:</b>");
    const sortedDays = Array.from(byDay.keys()).sort();
    for (const day of sortedDays) {
      const [, m, d] = day.split("-");
      lines.push(`\n<u>${d}.${m}</u>`);
      for (const t of byDay.get(day)) {
        const prio = t.priority ? "❗ " : "";
        const subj = escapeHtml(t.subject_name || "Без предмета");
        lines.push(`• ${prio}<b>${subj}</b>: ${escapeHtml(t.title)}`);
      }
    }
  } else {
    lines.push("\nНа ближайшие 7 дней задач с датой нет.");
  }

  await tg(env, "sendMessage", {
    chat_id: env.ALLOWED_USER_ID,
    text: truncateText(lines.join("\n"), 4000),
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}
