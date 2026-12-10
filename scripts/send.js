#!/usr/bin/env node
/**
 * C4 Communication Bridge Interface for zylos-wecom (WebSocket mode)
 *
 * Sends messages to WeCom via the internal HTTP API of the main process,
 * which forwards them over the WebSocket connection.
 *
 * Usage:
 *   ./send.js <endpoint_id> "message text"
 *
 * Endpoint format:
 *   userId|type:p2p|msg:msgId
 *   chatId|type:group|msg:msgId
 *
 * Exit codes:
 *   0 - Success
 *   1 - Error
 */

import dotenv from 'dotenv';
import fs from 'fs';
import http from 'node:http';
import path from 'path';
dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });

import { getConfig, DATA_DIR } from '../src/lib/config.js';
import { t } from '../src/lib/i18n/cli-messages.js';
import { parseLocaleArg, resolveLocale, stripLocaleArg } from '../src/lib/i18n/locale.js';
import { INTERNAL_SOCKET_NAME, validAttachments } from '../src/lib/c4-attachments.js';

// Parse arguments
const rawArgs = process.argv.slice(2);
const config = getConfig();
const locale = resolveLocale({
  cliLocale: parseLocaleArg(rawArgs),
  configLocale: config?.message?.locale,
  envLocale: process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG
});
const args = stripLocaleArg(rawArgs);
let packet;
if (rawArgs.length === 0 && !process.stdin.isTTY) {
  try {
    packet = JSON.parse(fs.readFileSync(0, 'utf8'));
    const id = packet?.c4_id;
    const validId = typeof id === 'number'
      ? Number.isSafeInteger(id) && id > 0
      : typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
    const fields = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content', 'attachments'];
    if (packet?.version !== 1 || Object.keys(packet).some(key => !fields.includes(key)) ||
        packet.channel !== 'wecom' || !validId ||
        typeof packet.endpoint_id !== 'string' || !packet.endpoint_id ||
        typeof packet.session_group !== 'string' || typeof packet.content !== 'string' ||
        (Object.hasOwn(packet, 'attachments') && !validAttachments(packet.attachments))) {
      throw new Error('Invalid WeCom C4 delivery packet');
    }
  } catch {
    console.error(t(locale, 'send_error', { message: 'Invalid WeCom C4 delivery packet' }));
    process.exit(1);
  }
} else if (args.length < 2) {
  console.error(t(locale, 'send_usage'));
  process.exit(1);
}

const rawEndpoint = packet?.endpoint_id ?? args[0];
const message = packet?.content ?? args.slice(1).join(' ');
const attachments = packet?.attachments;

/**
 * Parse structured endpoint string.
 */
const ENDPOINT_KEYS = new Set(['type', 'msg']);

function parseEndpoint(endpoint) {
  const parts = endpoint.split('|');
  const result = { userId: parts[0] };
  for (const part of parts.slice(1)) {
    const colonIdx = part.indexOf(':');
    if (colonIdx > 0) {
      const key = part.substring(0, colonIdx);
      if (!ENDPOINT_KEYS.has(key)) continue;
      const value = part.substring(colonIdx + 1);
      result[key] = value;
    }
  }
  return result;
}

const parsedEndpoint = parseEndpoint(rawEndpoint);
const targetUser = parsedEndpoint.userId;
const msgId = parsedEndpoint.msg || '';

if (!attachments && message.trim() === '[SKIP]') {
  if (!msgId) {
    process.exit(0);
  }
}

// Check if component is enabled
if (!config.enabled) {
  console.error(t(locale, 'send_disabled'));
  process.exit(1);
}

/**
 * Read internal token for authenticating with the main process.
 */
function getInternalToken() {
  try {
    return fs.readFileSync(path.join(DATA_DIR, '.internal-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Send a request to the internal API.
 */
async function internalSend(target, msgId, content, skip = false, media = null) {
  return requestSend('/internal/send', {
    target, msgId, content, skip,
    ...(media ? { mediaPath: media.path, mediaType: media.type } : {})
  }, 15000);
}

async function requestSend(endpoint, payload, timeoutMs) {
  const token = getInternalToken();
  if (!token) {
    throw new Error('Internal token not available — is the main process running?');
  }

  const port = config.internal_port || 4459;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const address = DATA_DIR === '/zylos/data'
      ? { socketPath: path.join(DATA_DIR, INTERNAL_SOCKET_NAME) }
      : { host: '127.0.0.1', port };
    const result = await new Promise((resolve, reject) => {
      const request = http.request({
        ...address, path: endpoint, method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-Internal-Token': token }
      }, async response => {
        try {
          response.setEncoding('utf8');
          let content = '';
          for await (const chunk of response) content += chunk;
          resolve(JSON.parse(content));
        } catch (error) {
          reject(error);
        }
      });
      request.on('error', reject);
      request.end(JSON.stringify(payload));
    });
    if (!result.ok) {
      throw new Error(result.error || 'Internal send returned not ok');
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Record outgoing message to history.
 */
async function recordOutgoing(text) {
  try {
    await requestSend('/internal/record-outgoing', {
      chatId: targetUser, text: String(text || '').slice(0, 4000)
    }, 5000);
  } catch { /* non-critical */ }
}

/**
 * Parse the C4 media convention: "[MEDIA:image]<path>" / "[MEDIA:file]<path>".
 * Returns { type, path } or null for plain text.
 */
function parseMediaMessage(msg) {
  for (const type of ['image', 'file']) {
    const prefix = `[MEDIA:${type}]`;
    if (msg.startsWith(prefix)) {
      return { type, path: msg.substring(prefix.length).trim() };
    }
  }
  return null;
}

async function send() {
  try {
    if (attachments) {
      // Allow for the media upload handshake and worst-case chunk ACKs per file.
      await requestSend('/internal/send-attachments', {
        target: targetUser, msgId, content: message, attachments
      }, (attachments.length * 22 + 2) * 60 * 1000);
    } else {
      const skip = message.trim() === '[SKIP]';
      const media = skip ? null : parseMediaMessage(message);
      await internalSend(targetUser, msgId, skip || media ? '' : message, skip, media);
      if (!skip) {
        if (media) {
          const label = media.type === 'image' ? 'an image' : 'a file';
          await recordOutgoing(`[sent ${label}: ${path.basename(media.path)}]`);
        } else {
          await recordOutgoing(message);
        }
      }
    }
    console.log(t(locale, 'send_success'));
    process.exit(0);
  } catch (err) {
    console.error(t(locale, 'send_error', { message: err.message }));
    process.exit(1);
  }
}

send();
