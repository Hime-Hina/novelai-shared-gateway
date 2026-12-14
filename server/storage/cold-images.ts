import { createHash } from 'node:crypto';
import { lstat, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { R2Storage, MAX_STORED_IMAGE_BYTES, storedImagePath } from './r2-storage.ts';
import type { PikPakStorage } from './pikpak-storage.ts';
import type { JsonStore, StoreItem } from './sqlite-store.ts';
import { recordDomainEvent } from '../events/domain-events.ts';

// 错误对象可能持有凭据、请求地址、正文或用户数据。只输出固定阶段和允许的状态码。
function logTransferFailure(stage: string, started: number, error: unknown) {
  const failure = error as {
    status?: number;
    statusCode?: number;
    code?: string;
    name?: string;
    cause?: { code?: string };
  };
  const status = failure?.status ?? failure?.statusCode;
  const code = failure?.code ?? failure?.cause?.code ?? failure?.name;
  console.error(
    '[storage]',
    JSON.stringify({
      stage,
      httpStatus:
        status && Number.isInteger(status) && status >= 400 && status <= 599 ? status : null,
      errorCode:
        typeof code === 'string' &&
        /^(EPIPE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|AbortError|TimeoutError|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/.test(
          code,
        )
          ? code
          : null,
      durationMs: Math.round(performance.now() - started),
    }),
  );
}

export function createColdImageArchiver(
  store: JsonStore,
  remote: R2Storage,
  pikpak: PikPakStorage | null,
  idle: () => boolean,
) {
  // 单图的一小时重试挡不住其他候选。转存链路故障时让本地归档继续独立推进。
  let retryPikPakAt = 0;
  const defer = () => {
    retryPikPakAt = Date.now() + 15 * 60_000;
  };
  return async () => {
    const now = Date.now();
    if (
      pikpak &&
      now >= retryPikPakAt &&
      (await archivePikPakImage(store, remote, pikpak, idle, now, defer))
    ) {
      return true;
    }
    return idle() && archiveColdImage(store, remote, idle);
  };
}

function storageFact(
  db: object,
  image: StoreItem,
  phase: 'reserved' | 'verified' | 'local_removed' | 'failed',
  at: number,
) {
  recordDomainEvent(db, {
    eventType: 'ArtifactStorageChanged',
    streamId: `artifact:${image.id}`,
    occurredAt: at,
    payload: {
      artifactId: image.id,
      phase,
      r2: image.r2 || null,
      lastAttemptAt: image.r2LastAttemptAt || null,
      error: image.r2Error || null,
      sha256: image.sha256,
      byteLength: image.byteLength,
    },
  });
}

export async function archiveColdImage(
  store: JsonStore,
  remote: R2Storage,
  idle = () => true,
  now = Date.now(),
) {
  const candidate = await store.update(() => (idle() ? store.nextColdImage(now) : null), {
    persist: false,
  });
  if (!candidate) {
    return false;
  }
  const started = performance.now();
  try {
    const file = storedImagePath(store.dataDir, candidate.file!);
    if (path.dirname(file) !== path.resolve(store.dataDir, 'images')) {
      throw new Error('Unsafe image path');
    }
    const directory = await lstat(path.join(store.dataDir, 'images'));
    if (!directory.isDirectory() || directory.isSymbolicLink()) {
      throw new Error('Unsafe image directory');
    }
    const info = await lstat(file).catch((error) => {
      if (error.code === 'ENOENT' && candidate.r2?.verifiedAt) {
        return null;
      }
      throw error;
    });
    if (
      info &&
      (!info.isFile() ||
        info.isSymbolicLink() ||
        info.size < 1 ||
        info.size > MAX_STORED_IMAGE_BYTES)
    ) {
      throw new Error('Invalid local image file');
    }
    const handle = info ? await open(file, 'r') : null;
    let buffer: Buffer;
    try {
      buffer = handle ? await handle.readFile() : await remote.get(candidate.r2!);
    } finally {
      await handle?.close();
    }
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    if (
      (candidate.sha256 !== undefined && candidate.sha256 !== sha256) ||
      (candidate.byteLength !== undefined && candidate.byteLength !== buffer.length)
    ) {
      throw new Error('Local image checksum mismatch');
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(candidate.id)) {
      throw new Error('Invalid image identity');
    }
    const reserved = await store.update(
      (db) => {
        const current = store.loadItemForUpdate('images', candidate.id);
        if (!current || current.file !== candidate.file || !idle()) {
          return null;
        }
        if (!current.r2) {
          current.r2 = {
            bucket: remote.config.bucket,
            key: `images/${current.id}/${sha256}`,
            sha256,
            byteLength: buffer.length,
          };
        }
        if (current.r2.sha256 !== sha256 || current.r2.byteLength !== buffer.length) {
          throw new Error('R2 reservation checksum mismatch');
        }
        current.sha256 = sha256;
        current.byteLength = buffer.length;
        current.r2LastAttemptAt = new Date(now).toISOString();
        delete current.r2Error;
        storageFact(db, current, 'reserved', now);
        return current.r2;
      },
      { immediate: true, dirtyRows: { images: [candidate.id] }, shouldPersist: Boolean },
    );
    if (!reserved) {
      return false;
    }
    if (!reserved.verifiedAt) {
      await remote.put(reserved, buffer, candidate.mimeType!);
    }
    const downloaded = await remote.get(reserved);
    if (!downloaded.equals(buffer)) {
      throw new Error('R2 round-trip mismatch');
    }
    await store.update(
      (db) => {
        const current = store.loadItemForUpdate('images', candidate.id);
        if (!current?.r2 || current.r2.key !== reserved.key) {
          throw new Error('R2 reservation changed');
        }
        current.r2.verifiedAt = new Date().toISOString();
        storageFact(db, current, 'verified', Date.now());
      },
      { immediate: true, dirtyRows: { images: [candidate.id] } },
    );
    // Only release an identical local copy after the remote bytes and durable receipt are verified.
    if (info) {
      const current = await lstat(file);
      if (
        current.ino !== info.ino ||
        current.size !== info.size ||
        current.mtimeMs !== info.mtimeMs
      ) {
        throw new Error('Local image changed during archival');
      }
      await unlink(file);
      if (process.platform !== 'win32') {
        const directoryHandle = await open(path.dirname(file), 'r');
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
      }
    }
    await store.update(
      (db) => {
        const current = store.loadItemForUpdate('images', candidate.id);
        if (current?.r2?.key === reserved.key) {
          current.r2.localRemovedAt = new Date().toISOString();
          delete current.r2Error;
        }
        if (current) {
          storageFact(db, current, 'local_removed', Date.now());
        }
      },
      { immediate: true, dirtyRows: { images: [candidate.id] } },
    );
    return true;
  } catch (error) {
    logTransferFailure('local_to_r2', started, error);
    await store.update(
      (db) => {
        const current: StoreItem | null = store.loadItemForUpdate('images', candidate.id);
        if (current) {
          current.r2LastAttemptAt = new Date(now).toISOString();
          current.r2Error = '转存校验或写入失败，保留现有副本并稍后重试';
          storageFact(db, current, 'failed', now);
        }
      },
      { immediate: true, dirtyRows: { images: [candidate.id] } },
    );
    throw error;
  }
}

function pikpakFact(
  db: object,
  image: StoreItem,
  phase: 'pikpak_uploaded' | 'r2_removed' | 'pikpak_failed',
  at: number,
) {
  recordDomainEvent(db, {
    eventType: 'ArtifactStorageChanged',
    streamId: `artifact:${image.id}`,
    occurredAt: at,
    payload: {
      artifactId: image.id,
      phase,
      r2: image.r2!,
      pikpakLastAttemptAt: image.pikpakLastAttemptAt || null,
      pikpakError: image.pikpakError || null,
    },
  });
}

export async function archivePikPakImage(
  store: JsonStore,
  remote: R2Storage,
  pikpak: PikPakStorage,
  idle = () => true,
  now = Date.now(),
  deferTransfer?: () => void,
) {
  const candidate = await store.update(() => (idle() ? store.nextPikPakImage(now) : null), {
    persist: false,
  });
  if (!candidate) {
    return false;
  }
  const object = candidate.r2!;
  const attemptedAt = new Date(now).toISOString();
  const persistence = { immediate: true, dirtyRows: { images: [candidate.id] } };
  let stage: 'r2_get' | 'pikpak_put' | 'r2_delete' | undefined;
  let started = performance.now();
  try {
    if (object.pikpak && object.pikpak.url !== pikpak.config.url) {
      throw new Error('PikPak archive directory changed');
    }
    let uploaded = object;
    if (!object.pikpak?.uploadedAt) {
      stage = 'r2_get';
      const bytes = await remote.get(object);
      stage = 'pikpak_put';
      started = performance.now();
      await pikpak.put(object, bytes);
      stage = undefined;
      uploaded = await store.update((db) => {
        const current = store.loadItemForUpdate('images', candidate.id);
        if (!current?.r2 || current.r2.key !== object.key || current.r2.removedAt) {
          throw new Error('R2 image changed during PikPak archival');
        }
        current.r2.pikpak = { url: pikpak.config.url, uploadedAt: attemptedAt };
        current.pikpakLastAttemptAt = attemptedAt;
        delete current.pikpakError;
        pikpakFact(db, current, 'pikpak_uploaded', now);
        return current.r2;
      }, persistence);
    }
    if (!idle()) {
      return true;
    }
    // 只有上传确认的事实与投影均已提交，才允许移除 R2 副本。
    stage = 'r2_delete';
    started = performance.now();
    await remote.removeImage(uploaded);
    stage = undefined;
    await store.update((db) => {
      const current = store.loadItemForUpdate('images', candidate.id);
      if (!current?.r2 || current.r2.key !== uploaded.key) {
        throw new Error('R2 image changed during removal');
      }
      current.r2.removedAt = attemptedAt;
      current.pikpakLastAttemptAt = attemptedAt;
      delete current.pikpakError;
      pikpakFact(db, current, 'r2_removed', now);
    }, persistence);
    return true;
  } catch (error) {
    if (stage) {
      logTransferFailure(stage, started, error);
    }
    await store.update((db) => {
      const current = store.loadItemForUpdate('images', candidate.id);
      if (current?.r2 && current.r2.key === object.key && !current.r2.removedAt) {
        current.pikpakLastAttemptAt = attemptedAt;
        current.pikpakError = 'PikPak 转存或删除源副本失败，稍后重试';
        pikpakFact(db, current, 'pikpak_failed', now);
      }
    }, persistence);
    // 仅在远端失败已记账后允许继续。配置、事务和回执失败必须中止本轮。
    if (stage && deferTransfer) {
      deferTransfer();
      return false;
    }
    throw error;
  }
}
