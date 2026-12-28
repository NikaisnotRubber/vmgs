import { randomBytes } from 'node:crypto';

export const sessionTtlSeconds = 24 * 60 * 60;
const maxSessions = 100;

export type Credentials = Readonly<{ username: string; password: string }>;
export type Session = Readonly<{ id: string; credentials: Credentials }>;
type Entry = { session: Session; expiresAt: number; timer: NodeJS.Timeout };

/** 工作階段只存在記憶體。排程授權綁定發出操作的工作階段。 */
export class Sessions {
  readonly #entries = new Map<string, Entry>();
  #scheduleId?: string;

  get(id: string | undefined) {
    if (!id) return;
    const entry = this.#entries.get(id);
    if (!entry) return;
    if (Date.now() < entry.expiresAt) return entry.session;
    this.remove(id);
  }

  create(credentials: Credentials, previousId?: string): Session | undefined {
    this.remove(previousId);
    for (const id of this.#entries.keys()) this.get(id);
    if (this.#entries.size >= maxSessions) return;

    const id = randomBytes(32).toString('base64url');
    const session = { id, credentials };
    const ttl = sessionTtlSeconds * 1000;
    const timer = setTimeout(() => this.remove(id), ttl);
    timer.unref();
    this.#entries.set(id, { session, expiresAt: Date.now() + ttl, timer });
    return session;
  }

  remove(id: string | undefined) {
    if (!id) return;
    const entry = this.#entries.get(id);
    if (entry) clearTimeout(entry.timer);
    this.#entries.delete(id);
    if (this.#scheduleId === id) this.#scheduleId = undefined;
  }

  revokeAccount(username: string) {
    for (const [id, entry] of this.#entries) {
      if (entry.session.credentials.username.toLowerCase() === username.toLowerCase()) this.remove(id);
    }
  }

  schedule() {
    return this.get(this.#scheduleId);
  }

  assignSchedule(id: string) {
    const owner = this.schedule();
    if (owner) return owner.id === id;
    if (!this.get(id)) return false;
    this.#scheduleId = id;
    return true;
  }
}
