import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Samba 4.17 的 PASSWD_FD 讀取緩衝區為 128 bytes，其中一個 byte 保留給結尾。
export const rpcPasswordMaxBytes = 127;
export const SAMBA_ERROR_STATUS_RE = /\b(?:NT_STATUS_(?!OK\b)[A-Z0-9_]+|WERR_(?!OK\b)[A-Z0-9_]+)\b/;

export const AD_NAME_PATTERN = /^[a-z0-9_.-]+$/i;
export const AD_SHORT_ACCOUNT_PATTERN = /^[a-z0-9_.-]{1,64}$/i;

export interface SambaCredentials {
  readonly domain: string;
  readonly username: string;
  readonly password: string;
}

export function assertSambaCredentials(config: SambaCredentials): void {
  if (!AD_NAME_PATTERN.test(config.domain) ||
      !AD_SHORT_ACCOUNT_PATTERN.test(config.username) ||
      !config.password ||
      Buffer.byteLength(config.password) > rpcPasswordMaxBytes ||
      /[\r\n\0]/.test(config.password)) {
    throw new Error('INVALID_RPC_CREDENTIALS');
  }
}

export function assertSambaAddress(address: string): void {
  if (!isIPv4(address)) throw new Error('INVALID_RPC_ADDRESS');
}

export interface SambaExecOptions {
  readonly binary: 'rpcclient' | 'net';
  readonly credentials: SambaCredentials;
  readonly address: string;
  readonly args: readonly string[];
  readonly timeout: number;
  readonly maxBuffer: number;
}

/**
 * 透過 `PASSWD_FD=0`（stdin pipe）執行 Samba RPC 命令，確保密碼不出現在程序參數、環境變數或暫存檔。
 */
export function runSambaCommand(options: SambaExecOptions): Promise<{ stdout: string; stderr: string }> {
  assertSambaAddress(options.address);
  const pending = exec(options.binary, [
    '--use-kerberos=off',
    '--client-protection=sign',
    '-U', `${options.credentials.domain}/${options.credentials.username}`,
    '-I', options.address,
    ...options.args,
  ], {
    timeout: options.timeout,
    killSignal: 'SIGKILL',
    maxBuffer: options.maxBuffer,
    env: { PATH: process.env.PATH, LC_ALL: 'C', PASSWD_FD: '0' },
  });
  pending.child.stdin?.on('error', () => {});
  pending.child.stdin?.end(options.credentials.password + '\n');
  return pending;
}
