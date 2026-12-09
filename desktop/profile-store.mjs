import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { PROFILE_STORAGE_ERROR, validateProfileState } from "../scripts/tuning-ai-server.mjs";

const emptyState = () => ({ profiles: [], activeProfileId: null });
const MAX_ENCRYPTED_BYTES = 512 * 1024;

/**
 * 宿主在 app.whenReady 后注入 safeStorage，并在监听前 await load()。
 * load 返回 {profiles, activeProfileId}；save 成功才允许宿主提交内存。
 * 不缓存明文、不降级明文；load 失败后本实例永久拒绝覆盖原文件。
 */
export function createProfileStore({ filePath, safeStorage, io = fs }) {
  let initialized = false, busy = false, persistence = "unavailable", storageError;
  const failure = () => { storageError = PROFILE_STORAGE_ERROR; return new Error(PROFILE_STORAGE_ERROR); };
  return {
    get persistence() { return persistence; },
    get storageError() { return storageError; },
    async load() {
      if (initialized || busy) throw failure();
      busy = true;
      try {
        if (!await safeStorage.isAsyncEncryptionAvailable() ||
            process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") throw failure();
        let encrypted;
        try {
          if ((await io.stat(filePath)).size > MAX_ENCRYPTED_BYTES) throw failure();
          encrypted = await io.readFile(filePath);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        let state = emptyState();
        if (encrypted !== undefined) {
          const { result } = await safeStorage.decryptStringAsync(encrypted);
          const value = JSON.parse(result);
          if (!value || value.schema !== 1 || Object.keys(value).sort().join(",") !== "activeProfileId,profiles,schema") throw failure();
          state = { profiles: value.profiles, activeProfileId: value.activeProfileId };
          if (!validateProfileState(state)) throw failure();
        }
        persistence = "encrypted";
        return state;
      } catch {
        failure();
        return emptyState();
      } finally { initialized = true; busy = false; }
    },
    async save(state) {
      if (!initialized || busy || persistence !== "encrypted" || !validateProfileState(state)) throw failure();
      busy = true;
      let temporary;
      try {
        const encrypted = await safeStorage.encryptStringAsync(JSON.stringify({ schema: 1, ...state }));
        if (!Buffer.isBuffer(encrypted) || encrypted.length === 0 || encrypted.length > MAX_ENCRYPTED_BYTES) throw failure();
        await io.mkdir(dirname(filePath), { recursive: true });
        temporary = `${filePath}.${randomBytes(16).toString("hex")}.tmp`;
        await io.writeFile(temporary, encrypted, { flag: "wx", mode: 0o600, flush: true });
        await io.rename(temporary, filePath);
        temporary = undefined;
        storageError = undefined;
      } catch { throw failure(); }
      finally {
        if (temporary) await io.unlink(temporary).catch(() => {});
        busy = false;
      }
    },
  };
}
