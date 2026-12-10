#!/usr/bin/env node
/**
 * zylos-wecom - WeCom Bot Service (WebSocket Long Connection)
 *
 * Connects to WeCom via WebSocket using the Intelligent Robot (智能机器人)
 * long connection protocol. No public IP or SSL required.
 *
 * Protocol: wss://openws.work.weixin.qq.com
 * Auth: botId + secret via aibot_subscribe frame
 * Heartbeat: ping every 30s
 */

import dotenv from 'dotenv';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import net from 'node:net';
import path from 'path';
import WebSocket from 'ws';

// Load .env from ~/zylos/.env (absolute path, not cwd-dependent)
dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });

import { getConfig, watchConfig, saveConfig, DATA_DIR, getCredentials, stopWatching } from './lib/config.js';
import { recordOwnerReplyEndpoint } from './lib/wecom-cli-auth.js';
import { fetchAndSaveWecomDocMcpConfig } from './lib/mcp-config.js';
import {
  createMessageDeliveryOutbox,
  DEFAULT_MESSAGE_DELIVERY_TTL_MS
} from './lib/message-delivery-outbox.js';
import { t } from './lib/i18n/cli-messages.js';
import { resolveRuntimeLocale, resolveWelcomeMessage } from './lib/i18n/runtime.js';
import { resolveQuote } from './lib/quote-media.js';
import { redactJson } from './lib/redact.js';
import {
  applyAccessGate,
  bindOwnerIfUnbound,
  isOwner as isConfigOwner
} from './lib/access-notice.js';
import { GENERIC_REJECT_REPLY, UNCERTAIN_REPLY, sendToC4, withWatchdog } from './lib/c4.js';
import { INTERNAL_SOCKET_NAME, isStagedPath, openAttachment, validAttachments } from './lib/c4-attachments.js';

// C4 receive interface path
const C4_RECEIVE = path.join(process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos'),
  '.claude/skills/comm-bridge/scripts/c4-receive.js');

// State
let isShuttingDown = false;
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let internalServer = null;
let internalSocketServer = null;
let reconnectDelay = 1000;
let authenticated = false;
let subscribeReqId = null; // Track subscribe req_id for auth response matching
let callbackQueue = Promise.resolve();

function runtimeLocale() {
  return resolveRuntimeLocale(config);
}

function localizedRuntimeMessage(key, params = {}) {
  return t(runtimeLocale(), key, params);
}

// Initialize
let config = getConfig();
const INTERNAL_SECRET = crypto.randomUUID();
const TOKEN_FILE = path.join(DATA_DIR, '.internal-token');
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, INTERNAL_SECRET, { mode: 0o600 });
  // Enforce restrictive perms even if token file already existed.
  fs.chmodSync(TOKEN_FILE, 0o600);
} catch (err) {
  console.error(`[wecom] Failed to write internal token file: ${err.message}`);
}
console.log(`[wecom] ${localizedRuntimeMessage('runtime_starting')}`);
console.log(`[wecom] ${localizedRuntimeMessage('runtime_data_dir', { dir: DATA_DIR })}`);

// Ensure directories
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const HISTORY_DIR = path.join(DATA_DIR, 'history');
const DELIVERY_JOURNAL_PATH = path.join(DATA_DIR, 'message-delivery.jsonl');
fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(HISTORY_DIR, { recursive: true });

// State files
const USER_CACHE_PATH = path.join(DATA_DIR, 'user-cache.json');
const BOT_NAME_CACHE_PATH = path.join(DATA_DIR, 'bot-name.json');

if (!config.enabled) {
  console.log(`[wecom] ${localizedRuntimeMessage('runtime_disabled_exit')}`);
  process.exit(0);
}

// Verify required credentials
const creds = getCredentials();
if (!creds.bot_id || !creds.secret) {
  console.error(`[wecom] ${localizedRuntimeMessage('runtime_missing_creds')}`);
  process.exit(1);
}

// Watch for config changes
watchConfig((newConfig) => {
  console.log(`[wecom] ${localizedRuntimeMessage('runtime_config_reloaded')}`);
  config = newConfig;
  if (!newConfig.enabled) {
    console.log(`[wecom] ${localizedRuntimeMessage('runtime_disabled_stopping')}`);
    shutdown();
  }
});

// ============================================================
// Message deduplication
// ============================================================
const DEDUP_TTL = DEFAULT_MESSAGE_DELIVERY_TTL_MS; // Exceeds the ~6 minute WeCom retry window.
const messageDeliveryOutbox = createMessageDeliveryOutbox({
  journalPath: DELIVERY_JOURNAL_PATH,
  ttlMs: DEDUP_TTL,
  onDuplicate: (msgId) => {
    console.log(`[wecom] ${localizedRuntimeMessage('runtime_duplicate_msg', { msgId })}`);
  },
  onError: (message) => {
    console.error(`[wecom] Message delivery journal load failed: ${message}`);
  },
  onAmbiguousDelivery: (msgId, error) => {
    console.error(`[wecom] C4 may have accepted ${msgId}, but delivered state was not persisted: ${error.message}. It will not be forwarded again.`);
  }
});
const processingMessages = new Map();
const forwardingMessages = new Set();
const deliveryQueues = new Map(); // conversation -> tail of its delivery chain

const dedupCleanupInterval = setInterval(() => {
  const now = Date.now();
  messageDeliveryOutbox.prune(now);
  for (const [msgId, startedAt] of processingMessages) {
    if (now - startedAt > DEDUP_TTL) processingMessages.delete(msgId);
  }
}, DEDUP_TTL);

// ============================================================
// Request ID tracking (for reply vs proactive send)
// ============================================================
const REQ_ID_TTL = 5 * 60 * 1000; // 5 minutes (WeCom stream timeout is 6 min)
const pendingRequests = new Map(); // msgId -> { reqId, chatId, userId, chatType, receivedAt }

function trackRequest(msgId, reqId, chatId, userId, chatType) {
  pendingRequests.set(String(msgId), {
    reqId,
    chatId,
    userId,
    chatType,
    receivedAt: Date.now(),
  });
}

function getRequest(msgId) {
  const entry = pendingRequests.get(String(msgId));
  if (!entry) return null;
  if (Date.now() - entry.receivedAt > REQ_ID_TTL) {
    pendingRequests.delete(String(msgId));
    return null;
  }
  return entry;
}

// Also track by target for proactive sends (with TTL to prevent memory leak)
const ACTIVATED_TARGET_TTL = 24 * 60 * 60 * 1000; // 24 hours
const activatedTargets = new Map(); // target -> { chatId, updatedAt }

const reqCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of pendingRequests) {
    if (now - entry.receivedAt > REQ_ID_TTL) pendingRequests.delete(id);
  }
  // Clean up stale activated targets
  for (const [target, entry] of activatedTargets) {
    if (now - entry.updatedAt > ACTIVATED_TARGET_TTL) activatedTargets.delete(target);
  }
}, 60 * 1000);

// ============================================================
// Outbound send tracking (Promise-based delivery confirmation)
// ============================================================
const SEND_TIMEOUT = 10000; // 10 seconds
const pendingSends = new Map(); // reqId -> { resolve, timer }
const pendingRequestsByReqId = new Map(); // reqId -> { resolve, timer }
const MARKDOWN_MAX_BYTES = 2000;
const INTERNAL_BODY_MAX_BYTES = 1024 * 1024;

function resolvePendingSend(reqId, ok, errorMsg) {
  const pending = pendingSends.get(reqId);
  if (pending) {
    clearTimeout(pending.timer);
    pendingSends.delete(reqId);
    pending.resolve({ ok, error: errorMsg || null });
  }
}

function resolvePendingRequest(reqId, payload) {
  const pending = pendingRequestsByReqId.get(reqId);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingRequestsByReqId.delete(reqId);
  pending.resolve(payload);
  return true;
}

// ============================================================
// User name cache with TTL
// ============================================================
const SENDER_NAME_TTL = 24 * 60 * 60 * 1000; // 24 hours (longer since we can't query API)
const userCacheMemory = new Map();
let _userCacheDirty = false;

function loadUserCacheFromFile() {
  try {
    if (fs.existsSync(USER_CACHE_PATH)) {
      const data = JSON.parse(fs.readFileSync(USER_CACHE_PATH, 'utf-8'));
      const now = Date.now();
      for (const [userId, name] of Object.entries(data)) {
        if (typeof name === 'string') {
          userCacheMemory.set(userId, { name, expireAt: now + SENDER_NAME_TTL });
        }
      }
      console.log(`[wecom] Loaded ${userCacheMemory.size} names from file cache`);
    }
  } catch (err) {
    console.log(`[wecom] Failed to load user cache file: ${err.message}`);
  }
}

function cacheUserName(userId, name) {
  if (!userId || !name) return;
  userCacheMemory.set(userId, { name, expireAt: Date.now() + SENDER_NAME_TTL });
  _userCacheDirty = true;
}

function getCachedUserName(userId) {
  if (!userId) return userId || 'unknown';
  const cached = userCacheMemory.get(userId);
  if (cached && Date.now() < cached.expireAt) {
    return cached.name;
  }
  return userId; // Fallback to userId
}

function persistUserCache() {
  if (!_userCacheDirty) return;
  _userCacheDirty = false;
  const obj = {};
  for (const [userId, entry] of userCacheMemory) {
    obj[userId] = entry.name;
  }
  const tmpPath = USER_CACHE_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2));
    fs.renameSync(tmpPath, USER_CACHE_PATH);
  } catch (err) {
    console.log(`[wecom] Failed to persist user cache: ${err.message}`);
    try { fs.unlinkSync(tmpPath); } catch {}
    _userCacheDirty = true;
  }
}

const userCachePersistInterval = setInterval(persistUserCache, 5 * 60 * 1000);
loadUserCacheFromFile();

// ============================================================
// Media download helpers (WeCom WS encrypted file/image URLs)
// ============================================================
function sanitizeFilename(name, fallback = 'file.bin') {
  const candidate = String(name || '').trim();
  const base = path.basename(candidate || fallback);
  const sanitized = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  return sanitized || fallback;
}

function buildUniqueMediaFilename(name, suffix) {
  const sanitized = sanitizeFilename(name);
  const ext = path.extname(sanitized);
  const stem = ext ? sanitized.slice(0, -ext.length) : sanitized;
  const normalizedSuffix = String(suffix || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${stem}_${normalizedSuffix}${ext}`;
}

function parseFilenameFromHeaders(headers, fallback) {
  const contentDisposition = headers.get('content-disposition') || '';
  const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;\s]+)/i);
  if (utf8Match) {
    try {
      return sanitizeFilename(decodeURIComponent(utf8Match[1]), fallback);
    } catch {}
  }

  const plainMatch = contentDisposition.match(/filename="?([^";\s]+)"?/i);
  if (plainMatch) {
    try {
      return sanitizeFilename(decodeURIComponent(plainMatch[1]), fallback);
    } catch {}
  }

  return sanitizeFilename(fallback, fallback);
}

function decryptMediaBuffer(encryptedBuffer, aesKey) {
  if (!Buffer.isBuffer(encryptedBuffer) || encryptedBuffer.length === 0) {
    throw new Error('Encrypted media payload is empty');
  }
  if (!aesKey) return encryptedBuffer;

  const key = Buffer.from(aesKey, 'base64');
  const iv = key.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);

  // WeCom uses PKCS#7 padding to 32-byte boundaries, so strip manually.
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(encryptedBuffer), decipher.final()]);
  const padLen = decrypted[decrypted.length - 1];

  if (padLen < 1 || padLen > 32 || padLen > decrypted.length) {
    throw new Error(`Invalid PKCS#7 padding: ${padLen}`);
  }
  for (let i = decrypted.length - padLen; i < decrypted.length; i++) {
    if (decrypted[i] !== padLen) {
      throw new Error('Invalid PKCS#7 padding bytes');
    }
  }

  return decrypted.subarray(0, decrypted.length - padLen);
}

async function readResponseBufferWithinLimit(response, maxBytes) {
  if (!response.body) {
    return Buffer.from(await response.arrayBuffer());
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      throw new Error(`Media download exceeded ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks, total);
}

async function downloadIncomingMedia(url, aesKey, preferredName, fallbackPrefix, msgId) {
  if (!url) return null;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const maxDownloadBytes = Math.max(1, Number(config.media?.max_download_size_mb || 50)) * 1024 * 1024;
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > maxDownloadBytes) {
    throw new Error(`Media download exceeded ${maxDownloadBytes} bytes`);
  }

  const encryptedBuffer = await readResponseBufferWithinLimit(response, maxDownloadBytes);
  const buffer = decryptMediaBuffer(encryptedBuffer, aesKey);
  const fallbackName = `${fallbackPrefix}_${String(msgId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const filename = buildUniqueMediaFilename(
    parseFilenameFromHeaders(response.headers, preferredName || fallbackName),
    msgId || Date.now()
  );
  const savePath = path.join(MEDIA_DIR, filename);

  fs.writeFileSync(savePath, buffer);
  return { path: savePath, filename, size: buffer.length };
}

function utf8ByteLength(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

function sliceWithinUtf8Bytes(text, maxBytes) {
  const input = String(text || '');
  if (utf8ByteLength(input) <= maxBytes) return input;

  let low = 0;
  let high = input.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(input.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return input.slice(0, low);
}

function splitMessage(text, maxBytes) {
  const input = String(text || '').trim();
  if (!input) return [];
  if (utf8ByteLength(input) <= maxBytes) return [input];

  const chunks = [];
  let remaining = input;

  while (remaining.length > 0) {
    if (utf8ByteLength(remaining) <= maxBytes) {
      chunks.push(remaining);
      break;
    }

    let candidate = sliceWithinUtf8Bytes(remaining, maxBytes);
    if (!candidate) break;

    let breakAt = candidate.length;
    const fenceMatches = candidate.match(/```/g);
    const insideCodeBlock = fenceMatches && fenceMatches.length % 2 !== 0;

    if (insideCodeBlock) {
      const lastFenceStart = candidate.lastIndexOf('```');
      const lineBeforeFence = remaining.lastIndexOf('\n', lastFenceStart - 1);
      if (lineBeforeFence > candidate.length * 0.2) {
        breakAt = lineBeforeFence;
      }
    } else {
      const lastParaBreak = candidate.lastIndexOf('\n\n');
      if (lastParaBreak > candidate.length * 0.3) {
        breakAt = lastParaBreak + 1;
      } else {
        const lastNewline = candidate.lastIndexOf('\n');
        if (lastNewline > candidate.length * 0.3) {
          breakAt = lastNewline;
        } else {
          const lastSpace = candidate.lastIndexOf(' ');
          if (lastSpace > candidate.length * 0.3) {
            breakAt = lastSpace;
          }
        }
      }
    }

    const nextChunk = remaining.slice(0, breakAt).trim();
    if (!nextChunk) {
      const hardChunk = candidate.trim();
      if (!hardChunk) break;
      chunks.push(hardChunk);
      remaining = remaining.slice(candidate.length).trim();
      continue;
    }

    chunks.push(nextChunk);
    remaining = remaining.slice(breakAt).trim();
  }

  return chunks;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================
// Chat history for context: in-memory + per-chat JSONL dual-write
// (telegram pattern — memory is the hot path, the JSONL file is an
// append-only audit log whose tail is replayed after a restart)
// ============================================================
const DEFAULT_HISTORY_LIMIT = 5;
const DEFAULT_CONTEXT_IDLE_MINUTES = 30;
const chatHistories = new Map();
const replayedChats = new Set();

function historyLogFile(chatId) {
  return path.join(HISTORY_DIR, `${String(chatId).replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`);
}

function recordHistoryEntry(chatId, entry) {
  if (!chatHistories.has(chatId)) {
    chatHistories.set(chatId, []);
  }
  const history = chatHistories.get(chatId);
  if (entry.msgId && history.some(m => m.msgId === entry.msgId)) {
    return;
  }
  history.push(entry);
  const limit = config.message?.context_messages || DEFAULT_HISTORY_LIMIT;
  if (history.length > limit * 2) {
    chatHistories.set(chatId, history.slice(-limit));
  }
}

// On first access after a restart, repopulate memory from the tail of the
// chat's JSONL file (only the tail is read so large logs stay cheap).
function ensureHistoryReplay(chatId) {
  chatId = String(chatId);
  if (replayedChats.has(chatId)) return;
  const logFile = historyLogFile(chatId);
  if (!fs.existsSync(logFile)) {
    replayedChats.add(chatId);
    return;
  }
  const limit = config.message?.context_messages || DEFAULT_HISTORY_LIMIT;
  try {
    const stat = fs.statSync(logFile);
    const BYTES_PER_ENTRY = 512;
    const readSize = Math.min(stat.size, limit * BYTES_PER_ENTRY * 2);
    let content;
    if (readSize < stat.size) {
      const buf = Buffer.alloc(readSize);
      const fd = fs.openSync(logFile, 'r');
      try {
        fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      } finally {
        fs.closeSync(fd);
      }
      // Drop the first (potentially partial) line
      const text = buf.toString('utf8');
      const firstNewline = text.indexOf('\n');
      content = firstNewline !== -1 ? text.slice(firstNewline + 1) : text;
    } else {
      content = fs.readFileSync(logFile, 'utf8');
    }
    const tail = content.trim().split('\n').filter(Boolean).slice(-limit);
    for (const line of tail) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      recordHistoryEntry(chatId, entry);
    }
    replayedChats.add(chatId);
    if (tail.length > 0) {
      console.log(`[wecom] Replayed ${tail.length} history entries for ${chatId}`);
    }
  } catch (err) {
    // Not marked as replayed — retried on the next message
    console.error(`[wecom] History replay failed for ${chatId}: ${err.message}`);
  }
}

function historyLogContainsMsgId(chatId, msgId) {
  const logFile = historyLogFile(chatId);
  if (!fs.existsSync(logFile)) return false;
  try {
    const lines = fs.readFileSync(logFile, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        if (String(JSON.parse(line)?.msgId) === String(msgId)) return true;
      } catch {
        // Existing replay behavior also skips malformed individual lines.
      }
    }
    return false;
  } catch (err) {
    console.error(`[wecom] History duplicate check failed for ${chatId}: ${err.message}`);
    return null;
  }
}

function logAndRecordHistory(chatId, entry, { checkDisk = false } = {}) {
  chatId = String(chatId);
  ensureHistoryReplay(chatId);
  const existing = chatHistories.get(chatId) || [];
  if (entry.msgId && existing.some(message => message.msgId === entry.msgId)) {
    return true;
  }
  if (checkDisk && entry.msgId) {
    const persisted = historyLogContainsMsgId(chatId, entry.msgId);
    if (persisted === null) return false;
    if (persisted) {
      recordHistoryEntry(chatId, entry);
      return true;
    }
  }
  try {
    fs.appendFileSync(historyLogFile(chatId), JSON.stringify(entry) + '\n');
  } catch (err) {
    console.error(`[wecom] History write failed for ${chatId}: ${err.message}`);
    return false;
  }
  recordHistoryEntry(chatId, entry);
  return true;
}

// The bot's display name, used to label its own replies inside
// <group-context>. The protocol never provides it (body.from carries userid
// only, and there is no bot-name field), but the server only pushes group
// messages that mention the bot — so a message containing exactly one
// distinct "@name" token necessarily names the bot, wherever the mention
// sits in the text. config.message.bot_name overrides the learned value;
// last resort is the literal 'bot'. Persisted to bot-name.json so a
// restart does not have to wait for the next single-mention message.
let learnedBotName = '';
try {
  if (fs.existsSync(BOT_NAME_CACHE_PATH)) {
    const cached = JSON.parse(fs.readFileSync(BOT_NAME_CACHE_PATH, 'utf8'));
    if (typeof cached?.name === 'string' && cached.name) {
      learnedBotName = cached.name;
      console.log(`[wecom] Loaded bot display name from cache: ${learnedBotName}`);
    }
  }
} catch (err) {
  console.log(`[wecom] Failed to load bot-name cache: ${err.message}`);
}

function learnBotNameFromMention(text) {
  const raw = String(text || '');
  // Collect distinct @tokens (terminated by whitespace \u2014 \s covers U+2005,
  // the WeChat-family mention terminator \u2014 or another @). Exactly one
  // distinct token = it names the bot; multi-mention messages are skipped
  // as ambiguous. Runs on every group message (not learn-once) so a rename
  // of the bot in WeCom is picked up from the next single-mention message.
  // Names containing spaces get truncated at the first space \u2014 set
  // config.message.bot_name to override in that case.
  const tokens = new Set();
  const tokenRe = /@([^\s@]{1,64})/g;
  let match;
  while ((match = tokenRe.exec(raw)) !== null) {
    tokens.add(match[1]);
  }
  if (tokens.size !== 1) return;
  const name = [...tokens][0].trim();
  if (!name || name === learnedBotName) return;
  const renamed = Boolean(learnedBotName);
  learnedBotName = name;
  console.log(`[wecom] ${renamed ? 'Updated' : 'Learned'} bot display name from mention: ${name}`);
  try {
    fs.writeFileSync(BOT_NAME_CACHE_PATH, JSON.stringify({ name, learnedAt: new Date().toISOString() }) + '\n');
  } catch (err) {
    console.log(`[wecom] Failed to persist bot-name cache: ${err.message}`);
  }
}

function botDisplayName() {
  return config.message?.bot_name || learnedBotName || 'bot';
}

function getContextMessages(chatId, currentMsgId) {
  const history = chatHistories.get(chatId);
  if (!history || history.length === 0) return [];
  const limit = config.message?.context_messages || DEFAULT_HISTORY_LIMIT;
  const filtered = history.filter(m => m.msgId !== currentMsgId);
  if (filtered.length === 0) return [];

  // Context is only worth attaching after an idle gap: every entry was
  // already forwarded to the agent when it arrived, so mid-conversation the
  // block is pure duplication. After a long gap the agent's session has
  // likely rotated, and the recap restores the thread. 0 disables the gate.
  const idleMinutes = config.message?.context_idle_minutes ?? DEFAULT_CONTEXT_IDLE_MINUTES;
  if (idleMinutes > 0) {
    const lastTs = Date.parse(filtered[filtered.length - 1].timestamp);
    if (Number.isFinite(lastTs) && Date.now() - lastTs < idleMinutes * 60 * 1000) {
      return [];
    }
  }

  const count = Math.min(limit, filtered.length);
  return filtered.slice(-count);
}

// Escape only what protects the C4 tag structure (<current-message> etc.)
// from being broken or spoofed by user text. Quotes are element content
// here, not attribute values — escaping them adds no protection and makes
// the agent-visible text noisy (&quot;...&quot;).
function escapeXml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatC4Message(chatType, senderName, text, contextMessages = [], mediaPath = null, groupName = null, quotedContent = '') {
  const prefix = chatType === 'group'
    ? `[WeCom GROUP:${escapeXml(groupName || 'unknown')}]`
    : '[WeCom DM]';
  // The sender belongs to <current-message>, not the envelope: with the
  // context block in between, "X said: <group-context>..." read as if X had
  // said the context.
  const parts = [`${prefix} `];

  if (contextMessages.length > 0) {
    const contextLines = contextMessages
      .map((message) => {
        // Bot entries resolve their label at read time, so a name learned
        // (or configured) after the entry was recorded still applies.
        const label = message.userId === 'bot'
          ? botDisplayName()
          : (message.userName || message.userId || 'unknown');
        return `[${escapeXml(label)}]: ${escapeXml(message.text)}`;
      })
      .join('\n');
    parts.push(`<group-context>\n${contextLines}\n</group-context>\n\n`);
  }

  if (quotedContent) {
    parts.push(`<replying-to>\n${escapeXml(quotedContent)}\n</replying-to>\n\n`);
  }

  parts.push(`<current-message>\n${escapeXml(senderName)} said: ${escapeXml(text)}\n</current-message>`);

  let message = parts.join('');
  if (mediaPath) {
    message += ` ---- file: ${escapeXml(mediaPath)}`;
  }

  return message;
}

// ============================================================
// Helper: forward message to C4
// ============================================================
async function deliverOutboxRecord(record) {
  if (forwardingMessages.has(record.msgId)) return false;
  forwardingMessages.add(record.msgId);
  try {
    const result = await messageDeliveryOutbox.deliver(record, {
      forward: (entry) => withWatchdog(
        sendToC4({ scriptPath: C4_RECEIVE, endpoint: entry.endpoint, content: entry.content }),
        { label: entry.msgId }
      ),
      recordHistory: (entry) => logAndRecordHistory(entry.historyChatId, entry.historyEntry, { checkDisk: false }),
      onHistoryFailure: (msgId) => {
        console.error(`[wecom] C4 accepted ${msgId} but channel history was not written; it is not forwarded again.`);
      }
    });
    if (!result.delivered) {
      console.warn(`[wecom] Message ${record.msgId} not delivered (${result.outcome}); it will not be forwarded again.`);
      if (result.notice) await sendNotice(record.endpoint, record.msgId, result.notice);
    }
    return result.delivered;
  } catch (error) {
    if (error.forwarded === false) {
      console.error(`[wecom] Message ${record.msgId} was not forwarded: its forwarding state could not be recorded: ${error.message}`);
      await sendNotice(record.endpoint, record.msgId, GENERIC_REJECT_REPLY);
    } else {
      console.error(`[wecom] Delivery state for ${record.msgId} could not be recorded: ${error.message}. It will not be forwarded again.`);
    }
    return false;
  } finally {
    processingMessages.delete(record.msgId);
    forwardingMessages.delete(record.msgId);
  }
}

async function sendNotice(endpoint, msgId, text) {
  const target = String(endpoint).split('|')[0];
  try {
    const result = await sendMessage(target, msgId, text);
    if (!result.ok) console.warn(`[wecom] Notice for ${msgId} failed: ${result.error || 'unknown error'}`);
  } catch (error) {
    console.warn(`[wecom] Notice for ${msgId} failed: ${error.message}`);
  }
}

function conversationKey(endpoint) {
  const [id, ...parts] = String(endpoint).split('|');
  return `${id}|${parts.find((part) => part.startsWith('type:')) || ''}`;
}

/**
 * Deliveries run in receive order within a conversation and independently
 * across conversations, so one c4-receive call that hangs (bounded by the
 * watchdog) never holds up other chats or the callback queue.
 */
function scheduleOutboxDelivery(record) {
  const key = conversationKey(record.endpoint);
  const scheduled = (deliveryQueues.get(key) || Promise.resolve()).then(() => deliverOutboxRecord(record));
  const tail = scheduled.catch(() => false);
  deliveryQueues.set(key, tail);
  void tail.then(() => {
    if (deliveryQueues.get(key) === tail) deliveryQueues.delete(key);
  });
  return scheduled;
}

/**
 * Records still pending at startup. A record queued by this version without
 * the forwarding marker never reached c4-receive, so Core cannot have it and
 * it is forwarded now. With the marker, or written by v0.4.0 (no `queued`
 * mark: it may have been forwarded or have failed before), Core may already
 * have stored it and has no inbound idempotency key, so it is finished as
 * failed and the user is told it may not have arrived. Runs once, after the
 * first authentication, so notices can be sent.
 */
let startupRecoveryDone = false;
async function recoverInterruptedDeliveries() {
  if (startupRecoveryDone) return;
  startupRecoveryDone = true;
  for (const record of messageDeliveryOutbox.pendingRecords()) {
    const state = messageDeliveryOutbox.lookup(record.msgId);
    if (state?.queued && !state.forwarding) {
      console.warn(`[wecom] Forwarding message ${record.msgId}, queued but not started before the restart`);
      void scheduleOutboxDelivery(record);
      continue;
    }
    try {
      messageDeliveryOutbox.markFailed(record.msgId, 'interrupted');
    } catch (error) {
      console.error(`[wecom] Could not finish interrupted message ${record.msgId}: ${error.message}`);
    }
    console.warn(`[wecom] Message ${record.msgId} was interrupted while being forwarded; not forwarding it again`);
    await sendNotice(record.endpoint, record.msgId, UNCERTAIN_REPLY);
  }
}

// ============================================================
// Permission checking
// ============================================================
function isOwner(userId) {
  return isConfigOwner(config, userId);
}

// ============================================================
// Owner auto-binding
// ============================================================
function tryBindOwner(userId, userName) {
  const bound = bindOwnerIfUnbound(config, userId, userName, saveConfig);
  if (bound) {
    console.log(`[wecom] ${t(runtimeLocale(), 'runtime_owner_bound', { userName, userId })}`);
  }
  return bound;
}

// ============================================================
// WebSocket frame builders
// ============================================================
function buildSubscribe() {
  subscribeReqId = crypto.randomUUID();
  return JSON.stringify({
    cmd: 'aibot_subscribe',
    headers: { req_id: subscribeReqId },
    body: {
      bot_id: creds.bot_id,
      secret: creds.secret
    }
  });
}

function buildPing() {
  return JSON.stringify({
    cmd: 'ping',
    headers: { req_id: crypto.randomUUID() }
  });
}

function buildRespondMsg(reqId, msgtype, body) {
  return JSON.stringify({
    cmd: 'aibot_respond_msg',
    headers: { req_id: reqId },
    body: { msgtype, ...body }
  });
}

function buildSendMsg(chatId, msgtype, body) {
  const reqId = crypto.randomUUID();
  return {
    reqId,
    data: JSON.stringify({
      cmd: 'aibot_send_msg',
      headers: { req_id: reqId },
      body: { chatid: chatId, msgtype, ...body }
    })
  };
}

function buildCommand(cmd, body, reqId = crypto.randomUUID()) {
  return {
    reqId,
    data: JSON.stringify({
      cmd,
      headers: { req_id: reqId },
      body
    })
  };
}

// ============================================================
// WebSocket message sending
// ============================================================

/**
 * Log an outbound frame with all sensitive fields (aeskey, secret, tokens,
 * signed-URL params) redacted. Every ws.send of an application frame passes
 * through here so no plaintext secret is ever written to the logs. `data` is
 * the already-serialized JSON string we are about to put on the wire; heartbeat
 * pings are skipped to avoid log noise.
 */
function logSend(data) {
  try {
    const frame = JSON.parse(data);
    if (frame?.cmd === 'ping' || frame?.cmd === 'pong') return;
    console.log(`[wecom][send] ${redactJson(frame)}`);
  } catch {
    // Never log the raw string on parse failure — it may contain a secret.
    console.log('[wecom][send] [unparseable frame]');
  }
}

/**
 * Low-level send without delivery tracking (for ping, subscribe, welcome).
 */
function wsSendRaw(data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    console.error(`[wecom] ${localizedRuntimeMessage('runtime_ws_not_connected')}`);
    return false;
  }
  try {
    logSend(data);
    ws.send(data);
    return true;
  } catch (err) {
    console.error(`[wecom] ${localizedRuntimeMessage('runtime_ws_send_error', { message: err.message })}`);
    return false;
  }
}

/**
 * Send a frame and wait for server ack/nack. Returns Promise<{ok, error}>.
 * Tracks the outbound req_id and resolves when server responds.
 */
function wsSend(data, reqId) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !authenticated) {
    return Promise.resolve({ ok: false, error: 'WebSocket not ready' });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingSends.delete(reqId);
      resolve({ ok: false, error: 'Send acknowledgement timeout', timeout: true });
    }, SEND_TIMEOUT);

    pendingSends.set(reqId, { resolve, timer });

    try {
      logSend(data);
      ws.send(data);
    } catch (err) {
      clearTimeout(timer);
      pendingSends.delete(reqId);
      resolve({ ok: false, error: err.message });
    }
  });
}

function wsRequest(cmd, body, options = {}) {
  const timeoutMs = options.timeoutMs || config.doc?.fetch_timeout_ms || 5000;
  const { reqId, data } = buildCommand(cmd, body);

  if (!ws || ws.readyState !== WebSocket.OPEN || !authenticated) {
    return Promise.reject(new Error('WebSocket not ready'));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequestsByReqId.delete(reqId);
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    pendingRequestsByReqId.set(reqId, { resolve, timer });

    try {
      logSend(data);
      ws.send(data);
    } catch (err) {
      clearTimeout(timer);
      pendingRequestsByReqId.delete(reqId);
      reject(err);
    }
  });
}

async function refreshDocMcpConfig() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !authenticated) {
    throw new Error('WebSocket not ready');
  }

  const refreshed = await fetchAndSaveWecomDocMcpConfig({
    accountId: 'default',
    request: (requestCmd, requestBody, options = {}) => wsRequest(requestCmd, requestBody, options),
    timeoutMs: config.doc?.fetch_timeout_ms || 5000,
    persistOpenClawCompat: config.doc?.persist_openclaw_compat !== false,
    log: (message) => console.log(message),
    error: (message) => console.error(message)
  });

  if (!refreshed) {
    throw new Error('Failed to refresh doc MCP config');
  }
  return refreshed;
}

// ============================================================
// Outbound media: chunked upload over the long connection (issue #14)
// Protocol: aibot_upload_media_init/chunk/finish, then msgtype image/file/
// voice/video with the returned media_id. Chunks ≤512KB pre-base64, ≤100
// chunks, upload session valid 30 min, media_id valid 3 days.
// ============================================================
const MEDIA_CHUNK_BYTES = 512 * 1024;
const MEDIA_MAX_CHUNKS = 100;
const MEDIA_SIZE_LIMITS_MB = { image: 10, voice: 2, video: 10, file: 20 };
const MEDIA_UPLOAD_TIMEOUT_MS = 30000;

function readOpenedMedia(fd, size) {
  // Read one extra byte to notice growth without buffering an unbounded file.
  const data = Buffer.allocUnsafe(size + 1);
  let offset = 0;
  while (offset < data.length) {
    const bytes = fs.readSync(fd, data, offset, data.length - offset, null);
    if (bytes === 0) return data.subarray(0, offset);
    offset += bytes;
  }
  throw new Error('Attachment grew during upload');
}

function mediaResponseError(frame, stage) {
  if (typeof frame?.errcode === 'number' && frame.errcode !== 0) {
    return `${stage} failed: ${frame.errcode} ${frame.errmsg || ''}`.trim();
  }
  if (typeof frame?.body?.code === 'number' && frame.body.code !== 0) {
    return `${stage} failed: ${frame.body.code} ${frame.body.msg || ''}`.trim();
  }
  return null;
}

async function uploadMedia(filePath, type, attachment) {
  const source = attachment?.fd ?? filePath;
  const filename = attachment?.name ?? path.basename(filePath);
  const stat = attachment ? fs.fstatSync(source) : fs.statSync(source);
  const limitMb = MEDIA_SIZE_LIMITS_MB[type] || MEDIA_SIZE_LIMITS_MB.file;
  if (stat.size > limitMb * 1024 * 1024) {
    throw new Error(`${filename} exceeds the ${limitMb}MB ${type} limit`);
  }
  const data = attachment ? readOpenedMedia(source, stat.size) : fs.readFileSync(source);
  const totalChunks = Math.max(1, Math.ceil(data.length / MEDIA_CHUNK_BYTES));
  if (totalChunks > MEDIA_MAX_CHUNKS) {
    throw new Error(`${filename} needs ${totalChunks} chunks (max ${MEDIA_MAX_CHUNKS})`);
  }

  const initFrame = await wsRequest('aibot_upload_media_init', {
    type,
    filename,
    total_size: data.length,
    total_chunks: totalChunks,
    md5: crypto.createHash('md5').update(data).digest('hex')
  }, { timeoutMs: MEDIA_UPLOAD_TIMEOUT_MS });
  const initError = mediaResponseError(initFrame, 'media upload init');
  if (initError) throw new Error(initError);
  const uploadId = initFrame?.body?.upload_id;
  if (!uploadId) throw new Error('media upload init returned no upload_id');

  for (let i = 0; i < totalChunks; i++) {
    const chunk = data.subarray(i * MEDIA_CHUNK_BYTES, (i + 1) * MEDIA_CHUNK_BYTES);
    const chunkFrame = await wsRequest('aibot_upload_media_chunk', {
      upload_id: uploadId,
      chunk_index: i,
      base64_data: chunk.toString('base64')
    }, { timeoutMs: MEDIA_UPLOAD_TIMEOUT_MS });
    const chunkError = mediaResponseError(chunkFrame, `media upload chunk ${i}`);
    if (chunkError) throw new Error(chunkError);
  }

  const finishFrame = await wsRequest('aibot_upload_media_finish', {
    upload_id: uploadId
  }, { timeoutMs: MEDIA_UPLOAD_TIMEOUT_MS });
  const finishError = mediaResponseError(finishFrame, 'media upload finish');
  if (finishError) throw new Error(finishError);
  const mediaId = finishFrame?.body?.media_id;
  if (!mediaId) throw new Error('media upload finish returned no media_id');
  return mediaId;
}

/**
 * Send a media message: upload, then reply (high confidence per docs) with
 * proactive aibot_send_msg as the fallback path. No silent text fallback —
 * a failure is returned to the caller so the agent knows delivery failed.
 */
async function sendMediaMessage(target, msgId, filePath, type, attachment) {
  if (!attachment && !fs.existsSync(filePath)) {
    return { ok: false, error: `File not found: ${filePath}` };
  }
  let mediaId;
  try {
    mediaId = await uploadMedia(filePath, type, attachment);
  } catch (err) {
    console.error(`[wecom] Media upload failed for ${attachment?.name ?? filePath}: ${err.message}`);
    return { ok: false, error: err.message };
  }

  const payload = { [type]: { media_id: mediaId } };
  const req = msgId ? getRequest(msgId) : null;
  if (req) {
    console.log(`[wecom] Replying with ${type} via reqId ${req.reqId.substring(0, 8)}... to ${target}`);
    const replyResult = await wsSend(buildRespondMsg(req.reqId, type, payload), req.reqId);
    if (replyResult.ok) return { ok: true, mode: `reply-${type}` };
    console.log(`[wecom] Media reply failed, falling back to proactive: ${replyResult.error || 'unknown error'}`);
  }

  const chatId = resolveChatTarget(target);
  console.log(`[wecom] Sending proactive ${type} to chatId: ${chatId}`);
  const { data, reqId } = buildSendMsg(chatId, type, payload);
  const proactiveResult = await wsSend(data, reqId);
  return proactiveResult.ok
    ? { ok: true, mode: `proactive-${type}` }
    : { ok: false, error: proactiveResult.error || `proactive ${type} send failed` };
}

/**
 * Send a reply to a message callback (using original reqId).
 * WeCom 智能机器人 WebSocket only supports markdown msgtype for aibot_respond_msg.
 */
function sendReply(reqId, text) {
  const data = buildRespondMsg(reqId, 'markdown', { markdown: { content: text } });
  return wsSend(data, reqId);
}

/**
 * Send a proactive message to a chat.
 * WeCom 智能机器人 WebSocket only supports markdown msgtype for aibot_send_msg.
 */
function sendProactive(chatId, text) {
  const { data, reqId } = buildSendMsg(chatId, 'markdown', { markdown: { content: text } });
  return wsSend(data, reqId);
}

function resolveChatTarget(target) {
  const entry = activatedTargets.get(target);
  return entry?.chatId || target;
}

async function sendProactiveChunks(target, chunks) {
  const chatId = resolveChatTarget(target);
  for (let i = 0; i < chunks.length; i++) {
    const result = await sendProactive(chatId, chunks[i]);
    if (!result.ok) return result;
    if (i < chunks.length - 1) {
      await sleep(500);
    }
  }
  return { ok: true, mode: 'proactive', chunks: chunks.length };
}

async function sendReplyThenProactive(target, req, chunks) {
  if (chunks.length === 0) {
    return { ok: true, mode: 'noop', chunks: 0 };
  }

  const first = await sendReply(req.reqId, chunks[0]);
  if (!first.ok) {
    console.log(`[wecom] Reply send failed, falling back to proactive: ${first.error || 'unknown error'}`);
    return sendProactiveChunks(target, chunks);
  }

  if (chunks.length === 1) {
    return { ok: true, mode: 'reply', chunks: 1 };
  }

  const restResult = await sendProactiveChunks(target, chunks.slice(1));
  if (!restResult.ok) return restResult;
  return { ok: true, mode: 'reply+proactive', chunks: chunks.length };
}

/**
 * Send a message to target, using reply mode if possible, falling back to proactive.
 * Returns Promise<{ok, error}>.
 */
async function sendMessage(target, msgId, text) {
  const content = String(text || '').trim();
  if (!content) return { ok: true, mode: 'noop', chunks: 0 };

  const req = msgId ? getRequest(msgId) : null;
  const chunks = splitMessage(content, MARKDOWN_MAX_BYTES);
  if (req) {
    console.log(`[wecom] Replying via markdown reqId ${req.reqId.substring(0, 8)}... to ${target}`);
    return sendReplyThenProactive(target, req, chunks);
  }

  console.log(`[wecom] Sending proactive to chatId: ${resolveChatTarget(target)}`);
  return sendProactiveChunks(target, chunks);
}

async function skipMessage(target, msgId) {
  void target;
  void msgId;
  return { ok: true, mode: 'skip' };
}

function recordOutgoing(chatId, text) {
  logAndRecordHistory(chatId, {
    msgId: `out_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    userId: 'bot',
    userName: botDisplayName(),
    text: String(text).slice(0, 4000),
    timestamp: new Date().toISOString()
  });
}

async function sendAttachmentBatch(target, msgId, content, attachments) {
  const files = [];
  try {
    for (const attachment of attachments) {
      try {
        const maxBytes = MEDIA_SIZE_LIMITS_MB[attachment.kind] * 1024 * 1024;
        const fd = openAttachment(attachment, DATA_DIR, maxBytes);
        files.push({ fd, name: attachment.name, kind: attachment.kind });
      } catch {
        return { ok: false, error: `Attachment ${files.length + 1}/${attachments.length} (${attachment.name}) is unreadable, forbidden, or too large. Nothing sent.` };
      }
    }
    let replyMsgId = msgId;
    if (content.trim()) {
      const result = await sendMessage(target, replyMsgId, content);
      if (!result.ok) return { ok: false, error: `Body send failed: ${result.error}. No attachments attempted.` };
      if (result.mode === 'proactive') replyMsgId = '';
      recordOutgoing(target, content);
    }
    for (const [index, file] of files.entries()) {
      const result = await sendMediaMessage(target, replyMsgId, null, file.kind, file);
      if (!result.ok) {
        return { ok: false, error: `Attachment ${index + 1}/${files.length} (${file.name}) failed: ${result.error}. ${index} attachments sent. Remaining attachments skipped.` };
      }
      if (result.mode.startsWith('proactive-')) replyMsgId = '';
      const label = file.kind === 'image' ? 'an image' : 'a file';
      recordOutgoing(target, `[sent ${label}: ${file.name}]`);
    }
    return { ok: true };
  } finally {
    for (const file of files) fs.closeSync(file.fd);
  }
}

// ============================================================
// Process incoming WebSocket message
// ============================================================
async function processCallback(frame) {
  const { cmd, headers, body } = frame;

  if (cmd === 'aibot_msg_callback') {
    const reqId = headers?.req_id;
    const msgId = body?.msgid;
    const chatId = body?.chatid;
    const chatType = body?.chattype; // 'single' or 'group'
    const fromUser = body?.from?.userid;
    const fromName = body?.from?.name;
    const msgType = body?.msgtype;

    if (!fromUser) {
      console.log(`[wecom] ${t(runtimeLocale(), 'runtime_ignore_no_sender')}`);
      return;
    }

    if (!msgId) {
      console.error('[wecom] Ignoring inbound message without stable body.msgid; restart-safe delivery requires the provider message id');
      return;
    }

    // A msgid that is known in any state is a duplicate: it was delivered,
    // finished without delivery, or is being forwarded right now. Core has no
    // inbound idempotency key, so a message is forwarded at most once.
    const deliveryState = messageDeliveryOutbox.lookup(msgId);
    if (deliveryState?.state === 'pending') {
      console.log(`[wecom] ${localizedRuntimeMessage('runtime_duplicate_msg', { msgId })}`);
      return;
    }
    if (deliveryState) {
      messageDeliveryOutbox.enqueue({ msgId });
      return;
    }
    if (processingMessages.has(msgId)) {
      console.log(`[wecom] ${localizedRuntimeMessage('runtime_duplicate_msg', { msgId })}`);
      return;
    }
    if (msgId) processingMessages.set(msgId, Date.now());

    // Track reqId for later reply
    trackRequest(msgId, reqId, chatId, fromUser, chatType);

    // Cache user name if available
    if (fromName) {
      cacheUserName(fromUser, fromName);
    }

    const senderName = fromName || getCachedUserName(fromUser);
    const isGroup = chatType === 'group';

    // Track activated target for proactive sends (store actual chatId)
    const now = Date.now();
    if (isGroup && chatId) {
      activatedTargets.set(chatId, { chatId, updatedAt: now });
    } else if (chatId) {
      activatedTargets.set(fromUser, { chatId, updatedAt: now });
    } else {
      activatedTargets.set(fromUser, { chatId: fromUser, updatedAt: now });
    }

    // Permission check
    const mixedItems = body?.mixed?.msg_item || body?.mixed?.items;
    const gate = applyAccessGate(
      { config, isGroup, chatId, userId: fromUser, userName: senderName, reqId },
      {
        sendReply,
        sendProactive: (userId, text) => sendProactive(resolveChatTarget(userId), text),
        bindOwner: tryBindOwner
      }
    );
    if (!gate.allowed) {
      if (isGroup) {
        console.log(`[wecom] ${t(runtimeLocale(), 'runtime_group_blocked', { senderName, chatId })}`);
      } else {
        console.log(`[wecom] ${t(runtimeLocale(), 'runtime_dm_blocked', {
          senderName,
          userId: fromUser
        })}`);
      }
      return;
    }

    // Extract message content
    let textContent = '';
    let filePath = '';

    switch (msgType) {
      case 'text':
        textContent = body?.text?.content || '';
        break;
      case 'image':
        try {
          const imageDownload = await downloadIncomingMedia(
            body?.image?.url,
            body?.image?.aeskey,
            body?.image?.filename,
            'wecom-image',
            msgId
          );
          if (imageDownload) {
            filePath = imageDownload.path;
            textContent = `[image: ${imageDownload.filename}]`;
          } else {
            textContent = `[image]`;
          }
        } catch (err) {
          console.error(`[wecom] Failed to download image ${msgId}: ${err.message}`);
          textContent = `[image]`;
        }
        break;
      case 'voice':
        textContent = body?.voice?.transcription || `[voice message]`;
        break;
      case 'video':
        textContent = `[video message]`;
        break;
      case 'file':
        try {
          const fileDownload = await downloadIncomingMedia(
            body?.file?.url,
            body?.file?.aeskey,
            body?.file?.filename,
            'wecom-file',
            msgId
          );
          if (fileDownload) {
            filePath = fileDownload.path;
            textContent = `[file: ${fileDownload.filename}]`;
          } else {
            textContent = `[file: ${body?.file?.filename || 'unknown'}]`;
          }
        } catch (err) {
          console.error(`[wecom] Failed to download file ${msgId}: ${err.message}`);
          textContent = `[file: ${body?.file?.filename || 'unknown'}]`;
        }
        break;
      case 'mixed': {
        const parts = [];
        for (const item of (mixedItems || [])) {
          if (item.msgtype === 'text') {
            parts.push(item.text?.content || '');
          } else if (item.msgtype === 'image') {
            try {
              const imgDl = await downloadIncomingMedia(
                item.image?.url,
                item.image?.aeskey,
                item.image?.filename,
                'wecom-image',
                msgId
              );
              if (imgDl) {
                if (!filePath) filePath = imgDl.path;
                parts.push(`[image: ${imgDl.filename}]`);
              } else {
                parts.push('[image]');
              }
            } catch (err) {
              console.error(`[wecom] Failed to download mixed image ${msgId}: ${err.message}`);
              parts.push('[image]');
            }
          }
        }
        textContent = parts.join(' ') || '[mixed message]';
        break;
      }
      default:
        textContent = `[${msgType} message]`;
        break;
    }

    // Extract quoted/replied message if present (forwarded as a <replying-to> block).
    //
    // In a GROUP, WeCom never pushes a direct file/image message to the bot
    // ("single-chat only"); the only way a group file reaches us is when a
    // user replies-to that file/image AND @-mentions the bot, in which case
    // the real downloadable handle (url + aeskey) rides along on body.quote.
    // parseQuote decides whether the quote is downloadable; if so we fetch and
    // decrypt it with the same helper used for direct media and forward it as
    // this message's media (best-effort: on failure we keep the placeholder).
    let quotedContent = '';
    if (body?.quote) {
      const resolvedQuote = await resolveQuote(body.quote, {
        ownMediaPath: filePath,
        download: (media) => downloadIncomingMedia(
          media.url,
          media.aesKey,
          media.filename,
          media.type === 'image' ? 'wecom-image' : 'wecom-file',
          msgId
        ),
        onError: (media, err) =>
          console.error(`[wecom] Failed to download quoted ${media.type} ${msgId}: ${err.message}`)
      });
      quotedContent = resolvedQuote.quotedContent;
      if (resolvedQuote.mediaPath) filePath = resolvedQuote.mediaPath;
    }

    if (!textContent && !quotedContent) return;

    // Mentions are forwarded verbatim ("@<display name>" plain text), same as
    // the lark and telegram components. Stripping is not attempted: the bot's
    // display name is not available in this protocol mode (body.from has no
    // name, there is no bot-name field), so any heuristic risks eating a
    // leading mention of someone else, and the prefix carries real
    // information (who was addressed).
    textContent = textContent.trim();

    if (isGroup) {
      learnBotNameFromMention(textContent);
    }

    const historyChatId = isGroup ? chatId : fromUser;
    ensureHistoryReplay(historyChatId);
    const historyEntry = {
      msgId,
      userId: fromUser,
      userName: senderName,
      text: textContent || `[replying to: "${quotedContent}"]`,
      timestamp: new Date().toISOString()
    };

    let formattedMessage;
    let endpoint;
    if (isGroup) {
      const groupName = config.groups?.[chatId]?.name || chatId;
      const context = getContextMessages(chatId, msgId);
      formattedMessage = formatC4Message('group', senderName, textContent, context, filePath, groupName, quotedContent);
      endpoint = `${chatId}|type:group|msg:${msgId}`;
    } else {
      const context = getContextMessages(fromUser, msgId);
      formattedMessage = formatC4Message('p2p', senderName, textContent, context, filePath, null, quotedContent);
      endpoint = `${fromUser}|type:p2p|msg:${msgId}`;
      if (isOwner(fromUser)) {
        try {
          recordOwnerReplyEndpoint(endpoint, config);
        } catch (error) {
          console.error(`[wecom] Failed to record owner reply endpoint: ${error.message}`);
        }
      }
    }

    let queued;
    try {
      queued = messageDeliveryOutbox.enqueue({
        msgId,
        receivedAt: historyEntry.timestamp,
        content: formattedMessage,
        endpoint,
        historyChatId,
        historyEntry
      });
    } catch (error) {
      processingMessages.delete(msgId);
      console.error(`[wecom] Message ${msgId} was not forwarded because pending state could not be persisted: ${error.message}`);
      return;
    }
    // Not awaited: a slow delivery must not hold up other callbacks.
    void scheduleOutboxDelivery(queued.record);

    console.log(`[wecom] ${localizedRuntimeMessage('runtime_message_summary', {
      kind: localizedRuntimeMessage(isGroup ? 'runtime_kind_group' : 'runtime_kind_dm'),
      senderName,
      content: textContent.slice(0, 100)
    })}`);

  } else if (cmd === 'aibot_event_callback') {
    const eventType = body?.event?.eventtype || body?.msgtype;
    console.log(`[wecom] ${t(runtimeLocale(), 'runtime_event_received', { eventType })}`);

    // Handle enter_chat event
    if (eventType === 'enter_chat') {
      const reqId = headers?.req_id;
      if (reqId) {
        const welcome = resolveWelcomeMessage(config);
        const welcomeText = welcome.text;
        if (welcomeText) {
          // Auto-reply with configured welcome message
          wsSendRaw(JSON.stringify({
            cmd: 'aibot_respond_welcome_msg',
            headers: { req_id: reqId },
            body: { msgtype: 'text', text: { content: welcomeText } }
          }));
          console.log(`[wecom] ${localizedRuntimeMessage(
            welcome.source === 'localized' ? 'runtime_welcome_locale' : 'runtime_welcome_fallback'
          )}`);
        }
        // If welcome_text is empty, the event is silently ignored
        // (Claude handles greetings via normal message flow)
      }
    }
  }
}

// ============================================================
// WebSocket connection management
// ============================================================
function startHeartbeat() {
  stopHeartbeat();
  const interval = config.ws?.heartbeat_interval || 30000;
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      wsSendRaw(buildPing());
    }
  }, interval);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function connect() {
  if (isShuttingDown) return;

  const wsUrl = config.ws?.url || 'wss://openws.work.weixin.qq.com';
  console.log(`[wecom] ${localizedRuntimeMessage('runtime_connecting', { url: wsUrl })}`);

  ws = new WebSocket(wsUrl);

  ws.on('open', () => {
    console.log(`[wecom] ${localizedRuntimeMessage('runtime_ws_authenticating')}`);
    wsSendRaw(buildSubscribe());
  });

  ws.on('message', (data) => {
    try {
      const frame = JSON.parse(data.toString());
      const cmd = frame.cmd;
      const frameReqId = frame.headers?.req_id;

      // Log every inbound frame with sensitive fields (secret/aeskey/token,
      // signed-URL params) redacted, skipping heartbeat noise, so received
      // messages stay visible in the logs without leaking secrets.
      if (cmd !== 'ping' && cmd !== 'pong') {
        console.log(`[wecom][recv] ${redactJson(frame)}`);
      }

      // Handle authentication response (match by saved subscribeReqId)
      if (cmd === 'aibot_subscribe' || (!cmd && frameReqId === subscribeReqId && !authenticated)) {
        if (frame.errcode === 0 || frame.body?.code === 0) {
          authenticated = true;
          subscribeReqId = null;
          reconnectDelay = config.ws?.reconnect_initial_delay || 1000;
          console.log(`[wecom] ${t(runtimeLocale(), 'runtime_authenticated')}`);
          startHeartbeat();
          void recoverInterruptedDeliveries().catch((error) => {
            console.error(`[wecom] Startup delivery recovery failed: ${error.message}`);
          });
          void refreshDocMcpConfig().catch(() => {});
        } else {
          console.error(`[wecom] ${t(runtimeLocale(), 'runtime_auth_failed', {
            frame: redactJson(frame)
          })}`);
          subscribeReqId = null;
          ws.close();
        }
        return;
      }

      // Handle pong
      if (cmd === 'pong' || cmd === 'ping') {
        return;
      }

      // Handle message/event callbacks
      if (cmd === 'aibot_msg_callback' || cmd === 'aibot_event_callback') {
        callbackQueue = callbackQueue.then(() => processCallback(frame)).catch(err => {
          console.error(`[wecom] ${localizedRuntimeMessage('runtime_callback_error', { message: err.message })}`);
        });
        return;
      }

      // Handle send/respond acknowledgements (resolve pending send promises)
      if (cmd === 'aibot_respond_msg' || cmd === 'aibot_send_msg') {
        const ok = !frame.body?.code || frame.body.code === 0;
        if (!ok) {
          console.error(`[wecom] ${localizedRuntimeMessage('runtime_send_error_body', {
            cmd,
            body: redactJson(frame.body)
          })}`);
        }
        if (frameReqId) resolvePendingSend(frameReqId, ok, ok ? null : frame.body?.msg);
        return;
      }

      // Handle generic responses without cmd (e.g., error frames)
      if (!cmd && frame.errcode !== undefined && frameReqId) {
        if (resolvePendingRequest(frameReqId, frame)) {
          return;
        }
        const ok = frame.errcode === 0;
        if (!ok) {
          console.error(`[wecom] ${localizedRuntimeMessage('runtime_send_error_frame', {
            frame: redactJson(frame)
          })}`);
        }
        resolvePendingSend(frameReqId, ok, ok ? null : frame.errmsg);
        return;
      }

      // Handle request/response style commands such as aibot_get_mcp_config.
      if (frameReqId && resolvePendingRequest(frameReqId, frame)) {
        return;
      }

      // Log unknown frames with full content for debugging
      console.log(`[wecom] ${localizedRuntimeMessage('runtime_unknown_frame', {
        frame: redactJson(frame).substring(0, 500)
      })}`);
    } catch (err) {
      console.error(`[wecom] ${localizedRuntimeMessage('runtime_parse_failed', { message: err.message })}`);
    }
  });

  ws.on('close', (code, reason) => {
    authenticated = false;
    subscribeReqId = null;
    stopHeartbeat();
    // Reject all pending sends
    for (const [reqId, pending] of pendingSends) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: 'WebSocket closed' });
    }
    pendingSends.clear();
    for (const [reqId, pending] of pendingRequestsByReqId) {
      clearTimeout(pending.timer);
      pending.resolve({ errcode: -1, errmsg: 'WebSocket closed' });
    }
    pendingRequestsByReqId.clear();
    const reasonStr = reason?.toString() || 'unknown';
    console.log(`[wecom] ${localizedRuntimeMessage('runtime_ws_closed', { code, reason: reasonStr })}`);
    scheduleReconnect();
  });

  ws.on('error', (err) => {
    // Suppress expected close errors
    if (err.message?.includes('WebSocket was closed') || isShuttingDown) return;
    console.error(`[wecom] ${localizedRuntimeMessage('runtime_ws_error', { message: err.message })}`);
  });
}

function scheduleReconnect() {
  if (isShuttingDown) return;
  if (reconnectTimer) return;

  const maxDelay = config.ws?.reconnect_max_delay || 30000;
  const delay = Math.min(reconnectDelay, maxDelay);

  // Add jitter (±25%)
  const jitter = delay * (0.75 + Math.random() * 0.5);
  const actualDelay = Math.round(jitter);

  console.log(`[wecom] ${localizedRuntimeMessage('runtime_reconnecting', {
    seconds: Math.round(actualDelay / 1000)
  })}`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelay = Math.min(reconnectDelay * 2, maxDelay);
    connect();
  }, actualDelay);
}

// ============================================================
// Internal HTTP API (for send.js communication)
// ============================================================
function listenInternalSocket(server, socketPath) {
  let checkedStaleSocket = false;
  server.on('error', error => {
    if (error.code === 'EADDRINUSE' && !checkedStaleSocket) {
      checkedStaleSocket = true;
      const existing = fs.lstatSync(socketPath, { throwIfNoEntry: false });
      if (existing?.isSocket()) {
        const probe = net.createConnection(socketPath);
        probe.once('connect', () => probe.destroy());
        probe.once('error', failure => {
          if (failure.code !== 'ECONNREFUSED') return;
          const current = fs.lstatSync(socketPath, { throwIfNoEntry: false });
          if (current?.isSocket() && current.dev === existing.dev && current.ino === existing.ino) {
            fs.unlinkSync(socketPath);
            server.listen(socketPath);
          }
        });
        return;
      }
    }
    console.error(`[wecom] Internal send socket unavailable: ${error.code || error.message}`);
  });
  server.on('listening', () => fs.chmodSync(socketPath, 0o600));
  server.listen(socketPath);
}

function startInternalServer() {
  const port = config.internal_port || 4459;

  const handle = (req, res, sandbox = false) => {
    // Auth check
    if (req.headers['x-internal-token'] !== INTERNAL_SECRET) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid internal token' }));
      return;
    }

    const chunks = [];
    let bodySize = 0;
    req.on('data', chunk => {
      bodySize += chunk.length;
      if (bodySize > INTERNAL_BODY_MAX_BYTES) {
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Request body too large' }));
        }
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (res.headersSent) return;
      try {
        const data = JSON.parse(Buffer.concat(chunks, bodySize).toString('utf8'));
        await handleInternalRequest(req.url, data, res, sandbox);
      } catch (err) {
        if (!res.headersSent) {
          const status = err instanceof SyntaxError ? 400 : 500;
          const error = err instanceof SyntaxError ? 'Invalid JSON' : 'Internal server error';
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error }));
        }
        if (!(err instanceof SyntaxError)) {
          console.error(`[wecom] ${localizedRuntimeMessage('runtime_internal_request_failed', {
            message: err.message
          })}`);
        }
      }
    });
  };

  internalServer = http.createServer(handle);
  internalServer.listen(port, '127.0.0.1', () => {
    console.log(`[wecom] ${localizedRuntimeMessage('runtime_internal_api', { port })}`);
  });
  if (process.platform === 'linux') {
    internalSocketServer = http.createServer((req, res) => handle(req, res, true));
    listenInternalSocket(internalSocketServer, path.join(DATA_DIR, INTERNAL_SOCKET_NAME));
  }
}

async function handleInternalRequest(url, data, res, sandbox) {
  if (url === '/internal/send-attachments') {
    const { target, msgId, content, attachments } = data;
    if (typeof target !== 'string' || !target || typeof content !== 'string' ||
        typeof msgId !== 'string' || !validAttachments(attachments) ||
        (sandbox && attachments.some(attachment => !isStagedPath(attachment.path)))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid WeCom attachment batch' }));
      return;
    }
    const result = await sendAttachmentBatch(target, msgId, content, attachments);
    res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (url === '/internal/send') {
    const { target, msgId, content, skip, mediaPath, mediaType } = data;
    if (!target || (!skip && !content && !mediaPath) ||
        (sandbox && mediaPath && !isStagedPath(mediaPath))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing target or content' }));
      return;
    }

    let result;
    if (skip) {
      result = await skipMessage(target, msgId);
    } else if (mediaPath) {
      const type = MEDIA_SIZE_LIMITS_MB[mediaType] ? mediaType : 'file';
      if (isStagedPath(mediaPath)) {
        const name = path.basename(mediaPath);
        let fd;
        try {
          fd = openAttachment({ path: mediaPath, name }, DATA_DIR, MEDIA_SIZE_LIMITS_MB[type] * 1024 * 1024);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Staged media is unreadable or forbidden' }));
          return;
        }
        try {
          result = await sendMediaMessage(target, msgId, null, type, { fd, name });
        } finally {
          fs.closeSync(fd);
        }
      } else {
        result = await sendMediaMessage(target, msgId, mediaPath, type);
      }
    } else {
      result = await sendMessage(target, msgId, content);
    }
    res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));

  } else if (url === '/internal/record-outgoing') {
    const { chatId, text } = data;
    if (!chatId || !text) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing chatId or text' }));
      return;
    }

    recordOutgoing(String(chatId), text);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));

  } else if (!sandbox && url === '/internal/refresh-doc-mcp') {
    try {
      const refreshed = await refreshDocMcpConfig();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, config: refreshed }));
    } catch (err) {
      const status = err.message === 'WebSocket not ready' ? 503 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }

  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }
}

// ============================================================
// Startup
// ============================================================
startInternalServer();
connect();

console.log(`[wecom] ${localizedRuntimeMessage('runtime_bot_id', { botId: `${creds.bot_id.substring(0, 8)}...` })}`);

// ============================================================
// Graceful shutdown
// ============================================================
async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[wecom] ${localizedRuntimeMessage('runtime_shutting_down')}`);

  // Stop config watcher
  stopWatching();

  // Clear intervals
  clearInterval(dedupCleanupInterval);
  clearInterval(reqCleanupInterval);
  clearInterval(userCachePersistInterval);
  stopHeartbeat();

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  // Persist user cache
  persistUserCache();

  // Close WebSocket
  if (ws) {
    try { ws.close(1000, 'shutdown'); } catch {}
  }

  // Close internal server
  if (internalServer) {
    internalServer.close(() => {
      console.log(`[wecom] ${localizedRuntimeMessage('runtime_internal_server_closed')}`);
    });
  }
  internalSocketServer?.close();

  // Force exit after timeout
  setTimeout(() => {
    console.log(`[wecom] ${localizedRuntimeMessage('runtime_force_exit')}`);
    process.exit(0);
  }, 5000);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.on('uncaughtException', (err) => {
  console.error(`[wecom] ${localizedRuntimeMessage('runtime_uncaught_exception', { message: err.message })}`);
  console.error(err.stack);
});

process.on('unhandledRejection', (reason) => {
  const reasonText = reason instanceof Error ? reason.message : String(reason);
  console.error(`[wecom] ${localizedRuntimeMessage('runtime_unhandled_rejection', { reason: reasonText })}`);
});
