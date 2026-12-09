import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

export type SecretName = 'anthropicApiKey' | 'googleRefreshToken' | 'googleClientSecret' | 'obsPassword' | 'mongoUrl';

/** The bit of Electron's safeStorage this needs (Windows: DPAPI). */
export interface Cipher {
  isEncryptionAvailable(): boolean;
  encryptString(s: string): Buffer;
  decryptString(b: Buffer): string;
}

/**
 * Secrets encrypted with Electron safeStorage (Windows DPAPI, tied to the
 * Windows user), stored as base64 in one JSON file under %APPDATA%\Clipper.
 */
export class Secrets {
  private data: Partial<Record<SecretName, string>> = {};
  constructor(private file: string, private cipher: Cipher) {
    if (existsSync(file)) {
      try { this.data = JSON.parse(readFileSync(file, 'utf8')); } catch { this.data = {}; }
    }
  }
  has(name: SecretName) { return !!this.data[name]; }
  get(name: SecretName): string | null {
    const v = this.data[name];
    if (!v) return null;
    try { return this.cipher.decryptString(Buffer.from(v, 'base64')); } catch { return null; }
  }
  set(name: SecretName, value: string) {
    if (!this.cipher.isEncryptionAvailable()) throw new Error('Windows secure storage is not available, so the secret was not saved.');
    this.data[name] = this.cipher.encryptString(value).toString('base64');
    this.save();
  }
  delete(name: SecretName) { delete this.data[name]; this.save(); }
  private save() {
    mkdirSync(dirname(this.file), { recursive: true });
    if (!Object.keys(this.data).length) { rmSync(this.file, { force: true }); return; }
    writeFileSync(this.file, JSON.stringify(this.data));
  }
}
