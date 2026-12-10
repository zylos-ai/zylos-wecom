import fs from 'node:fs';
import path from 'node:path';

const STAGED_PATH = /^\/zylos\/data\/\.c4-outbound\/([a-f0-9]{32})\/([^/]+)$/;
const SANDBOX_DATA = '/zylos/data';
export const INTERNAL_SOCKET_NAME = '.send.sock';

export function validAttachments(attachments) {
  return Array.isArray(attachments) && attachments.length >= 1 && attachments.length <= 10 &&
    attachments.every(item => item && Object.keys(item).length === 3 &&
      ['image', 'file'].includes(item.kind) && typeof item.path === 'string' &&
      item.path.startsWith('/') && !/[\0\r\n]/.test(item.path) &&
      path.posix.normalize(item.path) === item.path && !item.path.endsWith('/') &&
      typeof item.name === 'string' && !/[/\0\r\n]/.test(item.name) &&
      item.name !== '' && item.name !== '.' && item.name !== '..');
}

export function isStagedPath(file) {
  if (typeof file !== 'string') return false;
  const normalized = path.posix.normalize(file);
  return file === SANDBOX_DATA || file.startsWith(SANDBOX_DATA + '/') ||
    normalized === SANDBOX_DATA || normalized.startsWith(SANDBOX_DATA + '/');
}

// Open in the service's namespace and read from this same descriptor.
export function openAttachment(attachment, dataDir, maxBytes) {
  const { path: suppliedPath, name } = attachment;
  let candidate = suppliedPath;
  const staged = isStagedPath(suppliedPath);
  if (staged) {
    const match = STAGED_PATH.exec(suppliedPath);
    if (!match || path.posix.normalize(suppliedPath) !== suppliedPath || match[2] !== name ||
        /[\0\r\n]/.test(name)) {
      throw new Error('Invalid staged attachment path');
    }
    candidate = path.join(fs.realpathSync(dataDir), '.c4-outbound', match[1], name);
  }
  const canonical = fs.realpathSync(candidate);
  if (staged && canonical !== candidate) {
    throw new Error('Staged attachment must not traverse symbolic links');
  }
  const fd = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    const openedPath = process.platform === 'linux' ? fs.readlinkSync(`/proc/self/fd/${fd}`) : canonical;
    if (openedPath !== canonical || !stat.isFile() || (staged && stat.nlink !== 1)) {
      throw new Error('Attachment must be a regular file');
    }
    if (stat.size > maxBytes) throw new Error('Attachment exceeds the WeCom size limit');
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}
