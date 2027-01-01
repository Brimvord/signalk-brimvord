import fs from 'node:fs';
import path from 'node:path';
import type { ConfigResponse, Dropped } from './contract';
import type { NotificationKey } from './notifications';
import * as validate from './validators';

/** Writes via a temporary file and rename, so a power cut leaves the old or the new file. */
export function writeFileAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    // The mode above only applies to new files, not to a leftover temporary file.
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  syncDirectory(path.dirname(file));
}

function syncDirectory(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Not supported on every platform. The rename itself is still atomic.
  }
}

export interface State {
  revoked?: boolean;
  apiUrl?: string;
  dropped?: Dropped;
  droppedNotifications?: Dropped;
  /** The notifications Brimvord has been told are active. */
  activeNotifications?: NotificationKey[];
  /** Last configuration, so that collection continues after a restart without contact. */
  config?: ConfigResponse;
}

/** The device token and the small state file in the plugin's data directory. */
export class Storage {
  private readonly tokenFile: string;
  private readonly stateFile: string;
  private state: State;

  constructor(
    private readonly dir: string,
    private readonly logError: (msg: string) => void,
  ) {
    this.tokenFile = path.join(dir, 'token');
    this.stateFile = path.join(dir, 'state.json');
    this.state = this.readState();
  }

  /** Creates a directory for buffered data if needed, and returns its path. */
  makeDir(name: string): string {
    const dir = path.join(this.dir, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  readToken(): string | undefined {
    try {
      return fs.readFileSync(this.tokenFile, 'utf8').trim() || undefined;
    } catch {
      return undefined;
    }
  }

  writeToken(token: string): void {
    writeFileAtomic(this.tokenFile, token);
  }

  deleteToken(): void {
    fs.rmSync(this.tokenFile, { force: true });
  }

  get<K extends keyof State>(key: K): State[K] {
    return this.state[key];
  }

  set(changes: State): void {
    const next = { ...this.state, ...changes };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    try {
      writeFileAtomic(this.stateFile, JSON.stringify(next));
    } catch (err) {
      this.logError(`Could not save state: ${(err as NodeJS.ErrnoException).code}`);
    }
  }

  private readState(): State {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as State;
      if (typeof state !== 'object' || state === null) return {};
      if (!validate.configResponse(state.config)) delete state.config;
      return state;
    } catch {
      return {};
    }
  }
}
